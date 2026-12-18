/**
 * Workflow Extension — durable Director delegation.
 *
 * ONE record for the authority a human delegated for a run: the principal,
 * the run/goal it belongs to, the operation classes it covers, its
 * restrictions, expiration, revocation and remaining budget. It is durable
 * (versioned, validated, digest-bound) and it never grants a privilege the
 * approval did not: narrowing can only remove or clamp, never widen.
 *
 * Runtime dispatch identities are separate from the durable record: each
 * permitted effect reserves a fresh single-use id, and a reload retains the
 * spent budget but clears the in-flight ids (nothing replays).
 */
import { createHash } from "node:crypto";

export const DIRECTOR_DELEGATION_VERSION = 1 as const;

/** Operation classes a delegation can cover. */
export const DIRECTOR_OPERATION_CLASSES = [
  "workspace-write",
  "workspace-read",
  "shell-local",
  "provider-call",
  "child-dispatch",
  "research-retrieval",
  "git-commit",
  "release",
] as const;

export type DirectorOperationClass = (typeof DIRECTOR_OPERATION_CLASSES)[number];

export interface DirectorDelegationOperation {
  operation: DirectorOperationClass;
  /** Hard aggregate limit for this operation, when one was approved. */
  maxCount?: number;
  /** Hard aggregate spend limit in USD, when the host can enforce it. */
  maxCostUsd?: number;
}

export interface DirectorDelegation {
  version: typeof DIRECTOR_DELEGATION_VERSION;
  id: string;
  /** Who delegated (the human/approval principal). */
  principal: string;
  /** The run this delegation is bound to. */
  runId: string;
  /** Canonical digest of the approved goal/roadmap. */
  goalDigest: string;
  operations: DirectorDelegationOperation[];
  /** Restrictions that always win over an operation grant. */
  restrictions: string[];
  /** Absolute expiry (epoch ms); a delegation with no expiry is invalid. */
  expiresAt: number;
  /** Set once revoked; a revoked delegation authorizes nothing. */
  revokedAt?: number;
  revokedReason?: string;
  /** Branch it applies to, when scoped. */
  branchFrom?: string;
  /** Canonical material digest rechecked before every effect. */
  materialDigest: string;
  createdAt: number;
}

export interface DirectorDelegationBudgetEntry {
  reserved: number;
  spent: number;
  count: number;
}

export interface DirectorDelegationDurableState {
  version: typeof DIRECTOR_DELEGATION_VERSION;
  delegation: DirectorDelegation;
  /** Aggregate usage, persisted so a reload never resets a cap. */
  budget: Partial<Record<DirectorOperationClass, DirectorDelegationBudgetEntry>>;
  /** Monotonic dispatch sequence; survives reconstruction/reload. */
  dispatchSequence?: number;
  updatedAt: number;
}

export type DirectorDelegationRefusal =
  | "invalid"
  | "unreadable"
  | "expired"
  | "revoked"
  | "operation-not-delegated"
  | "restricted"
  | "material-changed"
  | "budget-exhausted"
  | "cost-unknown"
  | "unknown-dispatch"
  | "duplicate-dispatch";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function canonicalMaterial(
  delegation: Omit<DirectorDelegation, "materialDigest" | "revokedAt" | "revokedReason">,
): string {
  return JSON.stringify([
    delegation.id,
    delegation.principal,
    delegation.runId,
    delegation.goalDigest,
    delegation.operations
      .map((operation) => [
        operation.operation,
        operation.maxCount ?? null,
        operation.maxCostUsd ?? null,
      ])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    [...delegation.restrictions].sort(),
    delegation.expiresAt,
    delegation.branchFrom ?? null,
    delegation.createdAt,
  ]);
}

export function delegationMaterialDigest(
  delegation: Omit<DirectorDelegation, "materialDigest" | "revokedAt" | "revokedReason">,
): string {
  return sha256(canonicalMaterial(delegation));
}

function isOperationClass(value: unknown): value is DirectorOperationClass {
  return (
    typeof value === "string" &&
    (DIRECTOR_OPERATION_CLASSES as readonly string[]).includes(value)
  );
}

export type CreateDelegationResult =
  | { ok: true; delegation: DirectorDelegation }
  | { ok: false; code: DirectorDelegationRefusal; reason: string };

export function createDirectorDelegation(input: {
  id: string;
  principal: string;
  runId: string;
  goalDigest: string;
  operations: DirectorDelegationOperation[];
  restrictions?: string[];
  expiresAt: number;
  branchFrom?: string;
  now: number;
}): CreateDelegationResult {
  const id = String(input.id ?? "").trim();
  const principal = String(input.principal ?? "").trim();
  const runId = String(input.runId ?? "").trim();
  const goalDigest = String(input.goalDigest ?? "").trim();
  if (!id || !principal || !runId || !goalDigest) {
    return {
      ok: false,
      code: "invalid",
      reason: "a delegation needs an id, principal, run and goal digest",
    };
  }
  if (!Number.isFinite(input.expiresAt) || input.expiresAt <= input.now) {
    return {
      ok: false,
      code: "invalid",
      reason: "a delegation needs a future absolute expiry",
    };
  }
  if (!Array.isArray(input.operations) || input.operations.length === 0) {
    return {
      ok: false,
      code: "invalid",
      reason: "a delegation needs at least one operation class",
    };
  }
  const seen = new Set<string>();
  const operations: DirectorDelegationOperation[] = [];
  for (const operation of input.operations) {
    if (!isOperationClass(operation.operation)) {
      return {
        ok: false,
        code: "invalid",
        reason: `unknown operation class ${String(operation.operation)}`,
      };
    }
    if (seen.has(operation.operation)) {
      return {
        ok: false,
        code: "invalid",
        reason: `duplicate operation class ${operation.operation}`,
      };
    }
    seen.add(operation.operation);
    for (const limit of [operation.maxCount, operation.maxCostUsd]) {
      if (limit !== undefined && (!Number.isFinite(limit) || limit < 0)) {
        return {
          ok: false,
          code: "invalid",
          reason: `invalid limit for ${operation.operation}`,
        };
      }
    }
    operations.push({
      operation: operation.operation,
      ...(operation.maxCount === undefined ? {} : { maxCount: operation.maxCount }),
      ...(operation.maxCostUsd === undefined ? {} : { maxCostUsd: operation.maxCostUsd }),
    });
  }
  const restrictions = (input.restrictions ?? [])
    .map((restriction) => String(restriction).trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, 16);
  const base = {
    version: DIRECTOR_DELEGATION_VERSION,
    id,
    principal,
    runId,
    goalDigest,
    operations,
    restrictions,
    expiresAt: input.expiresAt,
    ...(input.branchFrom ? { branchFrom: input.branchFrom } : {}),
    createdAt: input.now,
  };
  return {
    ok: true,
    delegation: { ...base, materialDigest: delegationMaterialDigest(base) },
  };
}

/**
 * Narrow a delegation. Every limit can only be lowered, an operation can only
 * be removed, and a restriction can only be added. A widening request is
 * refused instead of silently applied.
 */
export function narrowDirectorDelegation(
  delegation: DirectorDelegation,
  patch: {
    removeOperations?: DirectorOperationClass[];
    lowerLimits?: Partial<
      Record<DirectorOperationClass, { maxCount?: number; maxCostUsd?: number }>
    >;
    addRestrictions?: string[];
    expiresAt?: number;
  },
):
  | { ok: true; delegation: DirectorDelegation }
  | { ok: false; code: DirectorDelegationRefusal; reason: string } {
  const remove = new Set(patch.removeOperations ?? []);
  const operations: DirectorDelegationOperation[] = [];
  for (const operation of delegation.operations) {
    if (remove.has(operation.operation)) continue;
    const lower = patch.lowerLimits?.[operation.operation];
    if (!lower) {
      operations.push(operation);
      continue;
    }
    if (
      lower.maxCount !== undefined &&
      operation.maxCount !== undefined &&
      lower.maxCount > operation.maxCount
    ) {
      return { ok: false, code: "invalid", reason: "narrowing cannot raise maxCount" };
    }
    if (
      lower.maxCostUsd !== undefined &&
      operation.maxCostUsd !== undefined &&
      lower.maxCostUsd > operation.maxCostUsd
    ) {
      return { ok: false, code: "invalid", reason: "narrowing cannot raise maxCostUsd" };
    }
    const maxCount =
      lower.maxCount === undefined
        ? operation.maxCount
        : operation.maxCount === undefined
          ? lower.maxCount
          : Math.min(operation.maxCount, lower.maxCount);
    const maxCostUsd =
      lower.maxCostUsd === undefined
        ? operation.maxCostUsd
        : operation.maxCostUsd === undefined
          ? lower.maxCostUsd
          : Math.min(operation.maxCostUsd, lower.maxCostUsd);
    operations.push({
      operation: operation.operation,
      ...(maxCount === undefined ? {} : { maxCount }),
      ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
    });
  }
  if (operations.length === 0) {
    return { ok: false, code: "invalid", reason: "narrowing must keep at least one operation" };
  }
  if (patch.expiresAt !== undefined && patch.expiresAt > delegation.expiresAt) {
    return { ok: false, code: "invalid", reason: "narrowing cannot extend the expiry" };
  }
  const restrictions = [
    ...new Set([...delegation.restrictions, ...(patch.addRestrictions ?? [])]),
  ].slice(0, 16);
  const { materialDigest: _drop, revokedAt: _revoked, revokedReason: _why, ...rest } =
    delegation;
  void _drop;
  void _revoked;
  void _why;
  const base = {
    ...rest,
    operations,
    restrictions,
    ...(patch.expiresAt === undefined ? {} : { expiresAt: patch.expiresAt }),
  };
  return {
    ok: true,
    delegation: {
      ...base,
      materialDigest: delegationMaterialDigest(base),
    },
  };
}

export function revokeDirectorDelegation(
  delegation: DirectorDelegation,
  reason: string,
  now: number,
): DirectorDelegation {
  return {
    ...delegation,
    revokedAt: now,
    revokedReason: String(reason ?? "").slice(0, 200) || "revoked",
  };
}

/**
 * Assess one intended operation against the current delegation. A restriction
 * always wins; an expired/revoked/material-changed delegation refuses; a
 * missing operation grant refuses; a known exhausted budget refuses. The
 * caller must still perform its own permission check and dispatch.
 */
export function assessDelegationOperation(
  state: DirectorDelegationDurableState,
  input: {
    operation: DirectorOperationClass;
    now: number;
    branchId?: string;
    costUsd?: number;
    requiresHardCost?: boolean;
  },
): { ok: true } | { ok: false; code: DirectorDelegationRefusal; reason: string } {
  const delegation = state.delegation;
  if (delegation.revokedAt !== undefined) {
    return {
      ok: false,
      code: "revoked",
      reason: delegation.revokedReason ?? "delegation revoked",
    };
  }
  if (input.now >= delegation.expiresAt) {
    return { ok: false, code: "expired", reason: "the delegation has expired" };
  }
  if (
    delegation.branchFrom !== undefined &&
    input.branchId !== undefined &&
    input.branchId !== delegation.branchFrom
  ) {
    return {
      ok: false,
      code: "material-changed",
      reason: "the delegation belongs to another branch",
    };
  }
  if (delegationMaterialDigest(delegation) !== delegation.materialDigest) {
    return {
      ok: false,
      code: "material-changed",
      reason: "the delegation record was changed",
    };
  }
  const grant = delegation.operations.find(
    (operation) => operation.operation === input.operation,
  );
  if (!grant) {
    return {
      ok: false,
      code: "operation-not-delegated",
      reason: `${input.operation} is not delegated`,
    };
  }
  if (delegation.restrictions.length > 0) {
    return {
      ok: false,
      code: "restricted",
      reason: `restrictions apply: ${delegation.restrictions.slice(0, 4).join("; ")}`,
    };
  }
  const used = state.budget[input.operation] ?? {
    reserved: 0,
    spent: 0,
    count: 0,
  };
  if (grant.maxCount !== undefined && used.count >= grant.maxCount) {
    return {
      ok: false,
      code: "budget-exhausted",
      reason: "the delegated operation count is exhausted",
    };
  }
  const cost = input.costUsd ?? 0;
  if (grant.maxCostUsd !== undefined) {
    if (input.requiresHardCost === true && input.costUsd === undefined) {
      return {
        ok: false,
        code: "cost-unknown",
        reason: "the operation needs a hard cost cap but the cost is unknown",
      };
    }
    if (used.spent + used.reserved + cost > grant.maxCostUsd) {
      return {
        ok: false,
        code: "budget-exhausted",
        reason: "the delegated spend is exhausted",
      };
    }
  }
  return { ok: true };
}

export interface DelegationDispatcher {
  /** Reserve one fresh dispatch id; the id is single-use. */
  reserve(input: {
    operation: DirectorOperationClass;
    costUsd?: number;
    now: number;
    branchId?: string;
    requiresHardCost?: boolean;
  }):
    | { ok: true; dispatchId: string }
    | { ok: false; code: DirectorDelegationRefusal; reason: string };
  /** Commit actual usage for a reserved id exactly once. */
  commit(
    dispatchId: string,
    actual: {
      costUsd?: number;
      outcome: "launched" | "failed" | "unknown";
    },
  ): { ok: boolean; status: string };
  /** Release a reservation that never ran. */
  release(dispatchId: string): { ok: boolean; status: string };
  /** Reconcile an uncertain launch before any retry. */
  reconcile(
    dispatchId: string,
    resolved: "launched" | "failed",
  ): { ok: boolean; status: string };
  /** Durable state for persistence (in-flight ids are NOT persisted). */
  durable(): DirectorDelegationDurableState;
}

/**
 * One runtime dispatcher per delegation. A reload reconstructs it from the
 * durable state: spent budget is kept, in-flight reservations are gone, so an
 * unknown id is refused rather than replayed.
 */
export function createDelegationDispatcher(
  state: DirectorDelegationDurableState,
): DelegationDispatcher {
  const durableState: DirectorDelegationDurableState = {
    ...state,
    budget: JSON.parse(JSON.stringify(state.budget ?? {})),
  };
  interface InFlight {
    operation: DirectorOperationClass;
    reservedCost: number;
    dispatch: "reserved" | "unknown";
  }
  const inFlight = new Map<string, InFlight>();
  let counter =
    typeof durableState.dispatchSequence === "number" &&
    Number.isFinite(durableState.dispatchSequence)
      ? Math.max(0, Math.floor(durableState.dispatchSequence))
      : Object.values(durableState.budget).reduce(
          (max, entry) => Math.max(max, entry?.count ?? 0),
          0,
        );
  const entry = (
    operation: DirectorOperationClass,
  ): DirectorDelegationBudgetEntry => {
    const existing = durableState.budget[operation];
    if (existing) return existing;
    const created = { reserved: 0, spent: 0, count: 0 };
    durableState.budget[operation] = created;
    return created;
  };
  return {
    reserve(input) {
      const assessed = assessDelegationOperation(durableState, {
        operation: input.operation,
        now: input.now,
        ...(input.branchId === undefined ? {} : { branchId: input.branchId }),
        ...(input.costUsd === undefined ? {} : { costUsd: input.costUsd }),
        requiresHardCost: input.requiresHardCost ?? true,
      });
      if (!assessed.ok) return assessed;
      counter += 1;
      durableState.dispatchSequence = counter;
      const dispatchId = `${durableState.delegation.id}-d${counter}`;
      const cost = input.costUsd ?? 0;
      const used = entry(input.operation);
      used.reserved += cost;
      inFlight.set(dispatchId, {
        operation: input.operation,
        reservedCost: cost,
        dispatch: "reserved",
      });
      return { ok: true, dispatchId };
    },
    commit(dispatchId, actual) {
      const held = inFlight.get(dispatchId);
      if (!held) return { ok: false, status: "unknown-dispatch" };
      if (held.dispatch === "unknown") {
        return { ok: false, status: "reconcile-required" };
      }
      const used = entry(held.operation);
      used.reserved = Math.max(0, used.reserved - held.reservedCost);
      if (actual.outcome === "unknown") {
        held.dispatch = "unknown";
        return { ok: true, status: "reconcile-required" };
      }
      if (actual.outcome === "launched") {
        used.spent += actual.costUsd ?? held.reservedCost;
        used.count += 1;
      }
      inFlight.delete(dispatchId);
      return { ok: true, status: actual.outcome };
    },
    release(dispatchId) {
      const held = inFlight.get(dispatchId);
      if (!held) return { ok: false, status: "unknown-dispatch" };
      if (held.dispatch === "unknown") {
        return { ok: false, status: "reconcile-required" };
      }
      const used = entry(held.operation);
      used.reserved = Math.max(0, used.reserved - held.reservedCost);
      inFlight.delete(dispatchId);
      return { ok: true, status: "released" };
    },
    reconcile(dispatchId, resolved) {
      const held = inFlight.get(dispatchId);
      if (!held) return { ok: false, status: "unknown-dispatch" };
      if (held.dispatch !== "unknown") {
        return { ok: false, status: "not-uncertain" };
      }
      const used = entry(held.operation);
      used.reserved = Math.max(0, used.reserved - held.reservedCost);
      if (resolved === "launched") {
        used.spent += held.reservedCost;
        used.count += 1;
      }
      inFlight.delete(dispatchId);
      return {
        ok: true,
        status:
          resolved === "launched" ? "reconciled-launched" : "reconciled-failed",
      };
    },
    durable() {
      return { ...durableState, updatedAt: Date.now() };
    },
  };
}

/** Restore a persisted delegation state fail-closed. */
export function restoreDelegationState(
  raw: unknown,
):
  | { ok: true; state: DirectorDelegationDurableState }
  | { ok: false; code: DirectorDelegationRefusal; reason: string } {
  if (!raw || typeof raw !== "object") {
    return {
      ok: false,
      code: "unreadable",
      reason: "the delegation state is not an object",
    };
  }
  const value = raw as Record<string, unknown>;
  if (value.version !== DIRECTOR_DELEGATION_VERSION) {
    return {
      ok: false,
      code: "unreadable",
      reason: `unsupported delegation version ${String(value.version)}`,
    };
  }
  const delegation = value.delegation as DirectorDelegation | undefined;
  if (
    !delegation ||
    delegation.version !== DIRECTOR_DELEGATION_VERSION ||
    typeof delegation.id !== "string" ||
    typeof delegation.materialDigest !== "string"
  ) {
    return {
      ok: false,
      code: "unreadable",
      reason: "the delegation record is incomplete",
    };
  }
  if (delegationMaterialDigest(delegation) !== delegation.materialDigest) {
    return {
      ok: false,
      code: "material-changed",
      reason: "the delegation record does not match its digest",
    };
  }
  const budget =
    value.budget && typeof value.budget === "object" ? value.budget : {};
  return {
    ok: true,
    state: {
      version: DIRECTOR_DELEGATION_VERSION,
      delegation,
      budget,
      updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    },
  };
}
