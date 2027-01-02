/**
 * Workflow Extension — research operation lifecycle.
 *
 * ONE typed research operation at a time, owned by the Director root. A
 * research job is a knowledge request, never execution: it cannot produce a
 * plan_ready, a run_end, an execution TODO completion or a milestone acceptance.
 *
 * Admission is persisted before launch, settlement persists exactly one
 * receipt and delivers exactly one semantic wake through the existing decision
 * path, and a reload never silently restarts a cancelled or interrupted job.
 */
import { createHash } from "node:crypto";

import type { ResearcherReport, ResearcherRequestIdentity } from "./researcher-leaf.ts";
import type { ResearchBudget } from "./research-quality.ts";
import type { ResearchReviewBasis, ResearchReviewRecord } from "./research-review.ts";
import {
  consumeResearchReturnActionOnce,
  revalidateResearchReturnAction,
  type ResearchReturnAction,
  type ResearchReturnConsumption,
  type ResearchReturnDependency,
  type ResearchReturnOwner,
} from "./research-return.ts";

export const RESEARCH_RUNTIME_VERSION = 1 as const;
export const RESEARCH_OPERATION_ENTRY = "workflow-research-operation";

export type ResearchPhase =
  | "queued"
  | "running"
  | "reported"
  | "failed"
  | "cancelled";

export type ResearchOutcome = "reported" | "failed" | "cancelled";

export interface ResearchOperation {
  version: typeof RESEARCH_RUNTIME_VERSION;
  id: string;
  kind: "authoring" | "execution";
  phase: ResearchPhase;
  /** Bounded knowledge request. */
  question: string;
  identity: ResearcherRequestIdentity;
  dependency: {
    questionId?: string;
    rowRef?: string;
    milestoneRef?: string;
    attemptId?: string;
    draftHash?: string;
    planHash?: string;
  };
  owner: "root";
  generation: number;
  budget: { rounds: number; maxRounds: number };
  /** Immutable ceiling and cumulative use for refinements across reload. */
  budgetCeiling?: ResearchBudget;
  usedBudget?: Partial<ResearchBudget>;
  createdAt: number;
  updatedAt: number;
  /** A safe action linked to the original question, for a parked request. */
  returnAction?: string;
  receipt?: {
    at: number;
    outcome: ResearchOutcome;
    reportDigest: string | null;
    wakeId: string;
    deliveredAt?: number;
  };
  result?: ResearcherReport;
  /** Exact goal/plan/owner/dependency basis captured at admission. */
  basis?: ResearchReviewBasis;
  /** Raw receipt first; only a later Director review can adopt a conclusion. */
  review?: ResearchReviewRecord;
  pendingReturn?: ResearchReturnAction;
  consumption?: ResearchReturnConsumption;
  invalidatedReturn?: { action: ResearchReturnAction; reason: string; at: number };
  failure?: { kind: string; reason: string };
}

export interface ResearchSnapshot {
  version: typeof RESEARCH_RUNTIME_VERSION;
  generation: number;
  operations: ResearchOperation[];
  activeId?: string;
  paused: boolean;
  aborted?: string;
  revoked?: string;
  custody?: { heldBy: string; since: number };
  updatedAt: number;
}

export type ResearchRefusal = {
  ok: false;
  code:
    | "busy"
    | "unknown"
    | "phase"
    | "duplicate"
    | "paused"
    | "aborted"
    | "revoked"
    | "custody"
    | "invalid"
    | "goal-changed"
    | "plan-obsolete"
    | "row-settled"
    | "owner-changed"
    | "dependency-changed"
    | "unreviewed";
  reason: string;
};

export type ResearchResult<T> = { ok: true; value: T } | ResearchRefusal;

export interface ResearchRuntimeOptions {
  appendEntry?: (type: string, data: unknown) => void;
  now?: () => number;
  generation?: () => number;
  /** Deliver one semantic wake through the existing decision path. */
  wake?: (input: { operation: ResearchOperation; wakeId: string }) => void;
  /** Launch exactly one durably admitted operation, including custody release. */
  onAdmitted?: (operation: ResearchOperation) => void;
  /** Read back durable entries so a silently lost append cannot admit/settle. */
  readback?: () => readonly unknown[];
  maxRounds?: number;
}

export interface ResearchRuntime {
  enqueue(input: {
    kind: "authoring" | "execution";
    question: string;
    identity: ResearcherRequestIdentity;
    dependency?: ResearchOperation["dependency"];
    basis?: ResearchReviewBasis;
    rounds?: number;
    budgetCeiling?: ResearchBudget;
    usedBudget?: Partial<ResearchBudget>;
    returnAction?: string;
  }): ResearchResult<ResearchOperation>;
  admit(id: string): ResearchResult<ResearchOperation>;
  settle(
    id: string,
    input: {
      outcome: ResearchOutcome;
      report?: ResearcherReport;
      failure?: { kind: string; reason: string };
    },
  ): ResearchResult<ResearchOperation>;
  pause(): void;
  resume(): ResearchResult<ResearchOperation | undefined>;
  abort(reason: string): number;
  revoke(reason: string): number;
  noteCustody(heldBy: string): void;
  releaseCustody(verified: boolean, heldBy?: string): ResearchResult<ResearchOperation | undefined>;
  /** Cancel only the current live operation; later requests remain possible. */
  cancelActive(reason: string): number;
  proposeReturn(
    id: string,
    action: ResearchReturnAction,
    current: Parameters<typeof revalidateResearchReturnAction>[1],
  ): ResearchResult<ResearchOperation>;
  review(id: string, review: ResearchReviewRecord): ResearchResult<ResearchOperation>;
  consumeReturn(
    id: string,
    input: {
      action: ResearchReturnAction;
      current: Parameters<typeof revalidateResearchReturnAction>[1];
      consumedBy: string;
    },
  ): ResearchResult<ResearchOperation>;
  invalidateReturn(id: string, reason: string): ResearchResult<ResearchOperation>;
  describe(id?: string): {
    phase: ResearchPhase | "idle";
    budget: { rounds: number; maxRounds: number };
    dependency: ResearchOperation["dependency"] | null;
    nextAction: string;
  };
  snapshot(): ResearchSnapshot;
  restore(
    entries: readonly unknown[],
    context: { generation: number },
  ): { restored: number; refused: number };
}

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g;
const MAX_QUESTION = 1_000;
const MAX_OPERATIONS = 100;

function bounded(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function digestResearchReport(report: ResearcherReport | undefined): string | null {
  if (!report) return null;
  const canonical = JSON.stringify([
    report.question,
    report.findings.map((finding) => [
      finding.claim,
      [...finding.evidence].sort(),
      finding.confidence,
    ]),
    [...report.alternatives].sort(),
    [...report.uncertainties].sort(),
    [...report.citations].sort(),
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

function isPhase(value: unknown): value is ResearchPhase {
  return (
    value === "queued" ||
    value === "running" ||
    value === "reported" ||
    value === "failed" ||
    value === "cancelled"
  );
}

function validRestoredOperation(operation: ResearchOperation): boolean {
  if (
    typeof operation.id !== "string" ||
    !Number.isSafeInteger(operation.generation) ||
    !isPhase(operation.phase)
  ) return false;
  if (operation.result) {
    if (!operation.receipt || operation.receipt.reportDigest !== digestResearchReport(operation.result)) {
      return false;
    }
  }
  if (operation.phase === "reported" && operation.receipt?.outcome !== "reported") return false;
  if (operation.phase === "failed" && operation.receipt && operation.receipt.outcome !== "failed") return false;
  if (operation.review) {
    const accepted = operation.review.decision === "accept" || operation.review.decision === "accept-partial";
    const pendingMatches = JSON.stringify(operation.pendingReturn) === JSON.stringify(operation.review.pendingReturn);
    const invalidatedMatches = !accepted &&
      operation.pendingReturn === undefined &&
      JSON.stringify(operation.invalidatedReturn?.action) === JSON.stringify(operation.review.pendingReturn);
    if (
      !operation.result ||
      !operation.receipt ||
      operation.review.operationId !== operation.id ||
      operation.review.reportDigest !== operation.receipt.reportDigest ||
      operation.review.reviewer !== "director" ||
      (!pendingMatches && !invalidatedMatches)
    ) return false;
    if (
      accepted &&
      (!Array.isArray(operation.review.acceptedScope) || operation.review.acceptedScope.length === 0)
    ) return false;
  }
  if (operation.consumption) {
    if (
      !operation.review ||
      !operation.receipt ||
      (operation.review.decision !== "accept" && operation.review.decision !== "accept-partial") ||
      operation.consumption.operationId !== operation.id ||
      operation.consumption.reportDigest !== operation.receipt.reportDigest
    ) return false;
  }
  return true;
}

export function createResearchRuntime(
  options: ResearchRuntimeOptions = {},
): ResearchRuntime {
  const now = options.now ?? (() => Date.now());
  const generation = () => {
    const value = options.generation?.();
    return typeof value === "number" && Number.isFinite(value)
      ? Math.max(0, Math.trunc(value))
      : 0;
  };
  const maxRounds = options.maxRounds ?? 3;
  let state: ResearchSnapshot = {
    version: RESEARCH_RUNTIME_VERSION,
    generation: generation(),
    operations: [],
    paused: false,
    updatedAt: now(),
  };
  let counter = 0;

  const append = (operation: ResearchOperation): boolean => {
    if (typeof options.appendEntry !== "function") return false;
    const data = {
      version: RESEARCH_RUNTIME_VERSION,
      operation,
    };
    try {
      options.appendEntry(RESEARCH_OPERATION_ENTRY, data);
    } catch {
      return false;
    }
    if (typeof options.readback !== "function") return true;
    try {
      const entries = options.readback();
      if (!Array.isArray(entries)) return false;
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index] as {
          type?: string;
          customType?: string;
          data?: { version?: unknown; operation?: ResearchOperation };
        };
        if (!entry) continue;
        const isCustom =
          entry.customType === RESEARCH_OPERATION_ENTRY ||
          (entry.type === "custom" && entry.customType === RESEARCH_OPERATION_ENTRY);
        if (!isCustom) continue;
        const op = entry.data?.operation;
        if (
          entry.data?.version === RESEARCH_RUNTIME_VERSION &&
          op?.id === operation.id &&
          op.phase === operation.phase &&
          op.updatedAt === operation.updatedAt
        ) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  };
  const update = (
    operation: ResearchOperation,
    patch: Partial<ResearchOperation>,
  ): ResearchOperation => {
    const next: ResearchOperation = {
      ...operation,
      ...patch,
      updatedAt: now(),
    };
    state = {
      ...state,
      operations: state.operations.map((entry) =>
        entry.id === next.id ? next : entry,
      ),
      updatedAt: next.updatedAt,
    };
    append(next);
    return next;
  };
  /** Append a review/return transition before changing the in-memory projection. */
  const updateDurable = (
    operation: ResearchOperation,
    patch: Partial<ResearchOperation>,
  ): ResearchOperation | undefined => {
    const next: ResearchOperation = {
      ...operation,
      ...patch,
      updatedAt: now(),
    };
    if (!append(next)) return undefined;
    state = {
      ...state,
      operations: state.operations.map((entry) =>
        entry.id === next.id ? next : entry,
      ),
      updatedAt: next.updatedAt,
    };
    return next;
  };
  const active = (): ResearchOperation | undefined =>
    state.operations.find(
      (operation) =>
        operation.generation === state.generation &&
        (operation.phase === "queued" || operation.phase === "running"),
    );
  const find = (id: string): ResearchOperation | undefined =>
    state.operations.find((operation) => operation.id === id);
  const deliverWake = (operation: ResearchOperation): void => {
    if (!operation.receipt || operation.receipt.deliveredAt !== undefined) return;
    if (state.paused) return;
    if (state.aborted || state.revoked) return;
    try {
      options.wake?.({ operation, wakeId: operation.receipt.wakeId });
    } catch {
      /* a wake is best effort; the receipt stays undelivered for a retry */
      return;
    }
    // The wake may have persisted a review or return transition. Never
    // overwrite those newer fields with the pre-wake receipt object.
    const current = find(operation.id);
    if (!current?.receipt || current.receipt.deliveredAt !== undefined) return;
    update(current, {
      receipt: { ...current.receipt, deliveredAt: now() },
    });
  };
  const admitOperation = (id: string): ResearchResult<ResearchOperation> => {
    const operation = find(id);
    if (!operation) return { ok: false, code: "unknown", reason: `${id} is not recorded` };
    if (operation.phase !== "queued") {
      return { ok: false, code: "phase", reason: `${id} is ${operation.phase}` };
    }
    const liveGeneration = generation();
    if (operation.generation !== liveGeneration || state.generation !== liveGeneration) {
      state = { ...state, generation: liveGeneration, activeId: undefined, updatedAt: now() };
      return { ok: false, code: "invalid", reason: "a stale generation cannot be admitted" };
    }
    if (state.paused) return { ok: false, code: "paused", reason: "research is paused" };
    if (state.aborted || state.revoked) {
      return {
        ok: false,
        code: state.aborted ? "aborted" : "revoked",
        reason: "research authority is closed",
      };
    }
    if (state.custody) {
      return {
        ok: false,
        code: "custody",
        reason: `${state.custody.heldBy} still owns custody; the request waits for a verified release`,
      };
    }
    const other = active();
    if (other && other.id !== id) {
      return { ok: false, code: "busy", reason: `${other.id} is already live` };
    }
    const running: ResearchOperation = {
      ...operation,
      phase: "running",
      updatedAt: now(),
    };
    if (!append(running)) {
      return {
        ok: false,
        code: "invalid",
        reason: `research ${id} could not be durably admitted; no effect was launched`,
      };
    }
    state = {
      ...state,
      activeId: id,
      operations: state.operations.map((entry) =>
        entry.id === id ? running : entry,
      ),
      updatedAt: running.updatedAt,
    };
    // A custody release or resume can race a newer generation. The exact
    // generation and active id are the launch fence; never launch a stale op.
    if (state.generation !== running.generation || generation() !== running.generation || state.activeId !== id) {
      return {
        ok: false,
        code: "invalid",
        reason: `research ${id} generation changed before launch; no effect was launched`,
      };
    }
    try {
      options.onAdmitted?.(running);
    } catch {
      return {
        ok: false,
        code: "invalid",
        reason: `research ${id} launch callback failed; the admitted operation remains fenced`,
      };
    }
    return { ok: true, value: running };
  };

  return {
    enqueue(input) {
      const liveGeneration = generation();
      if (liveGeneration !== state.generation) {
        state = { ...state, generation: liveGeneration, activeId: undefined, updatedAt: now() };
      }
      if (state.revoked) {
        return { ok: false, code: "revoked", reason: `research was revoked: ${state.revoked}` };
      }
      if (state.aborted) {
        return { ok: false, code: "aborted", reason: `research was aborted: ${state.aborted}` };
      }
      if (active()) {
        return {
          ok: false,
          code: "busy",
          reason: "one research operation is already live; wait for its receipt",
        };
      }
      const question = bounded(input.question, MAX_QUESTION);
      if (!question) {
        return { ok: false, code: "invalid", reason: "a research request needs a question" };
      }
      if (state.operations.length >= MAX_OPERATIONS) {
        return { ok: false, code: "invalid", reason: "the research log is full" };
      }
      counter += 1;
      const id = `research-${counter}`;
      const at = now();
      const operation: ResearchOperation = {
        version: RESEARCH_RUNTIME_VERSION,
        id,
        kind: input.kind,
        phase: "queued",
        question,
        identity: input.identity,
        dependency: input.dependency ?? {},
        owner: "root",
        generation: generation(),
        budget: { rounds: input.rounds ?? 0, maxRounds },
        ...(input.budgetCeiling === undefined ? {} : { budgetCeiling: input.budgetCeiling }),
        ...(input.usedBudget === undefined ? {} : { usedBudget: input.usedBudget }),
        createdAt: at,
        updatedAt: at,
        ...(input.basis === undefined ? {} : { basis: input.basis }),
        ...(input.returnAction === undefined
          ? {}
          : { returnAction: bounded(input.returnAction, 300) }),
      };
      if (!append(operation)) {
        return {
          ok: false,
          code: "invalid",
          reason: "the research operation could not be durably recorded; nothing was queued or launched",
        };
      }
      state = {
        ...state,
        generation: generation(),
        operations: [...state.operations, operation],
        updatedAt: at,
      };
      return { ok: true, value: operation };
    },

    admit: admitOperation,

    settle(id, input) {
      const operation = find(id);
      if (!operation) return { ok: false, code: "unknown", reason: `${id} is not recorded` };
      if (operation.receipt) {
        return { ok: false, code: "duplicate", reason: `${id} already settled` };
      }
      if (operation.phase !== "running") {
        return { ok: false, code: "phase", reason: `${id} is ${operation.phase}` };
      }
      const liveGeneration = generation();
      if (state.generation !== liveGeneration || operation.generation !== liveGeneration) {
        state = { ...state, generation: liveGeneration, activeId: undefined, updatedAt: now() };
        return { ok: false, code: "invalid", reason: "a stale generation cannot settle" };
      }
      if (input.outcome === "reported" && !input.report) {
        return {
          ok: false,
          code: "invalid",
          reason: "a reported outcome needs the typed report",
        };
      }
      const at = now();
      const wakeId = `wake-${id}-${operation.generation}`;
      let settledPhase: ResearchPhase = "cancelled";
      if (input.outcome === "reported") settledPhase = "reported";
      else if (input.outcome === "failed") settledPhase = "failed";
      const settled: ResearchOperation = {
        ...operation,
        phase: settledPhase,
        ...(input.report === undefined ? {} : { result: input.report }),
        ...(input.failure === undefined ? {} : { failure: input.failure }),
        receipt: {
          at,
          outcome: input.outcome,
          reportDigest: digestResearchReport(input.report),
          wakeId,
        },
        updatedAt: at,
      };
      if (!append(settled)) {
        return {
          ok: false,
          code: "invalid",
          reason: `research ${id} could not durably settle; no receipt or wake was published`,
        };
      }
      state = {
        ...state,
        activeId: undefined,
        operations: state.operations.map((entry) =>
          entry.id === id ? settled : entry,
        ),
        updatedAt: at,
      };
      deliverWake(settled);
      return { ok: true, value: find(id)! };
    },

    pause() {
      state = { ...state, paused: true, updatedAt: now() };
    },

    resume() {
      state = { ...state, paused: false, updatedAt: now() };
      const undelivered = state.operations.find(
        (operation) =>
          operation.receipt !== undefined &&
          operation.receipt.deliveredAt === undefined,
      );
      if (undelivered) deliverWake(undelivered);
      // A request queued solely because research was paused resumes through
      // the same durable admission path. Custody still requires verified
      // release, and a paused Planner question never mints a turn here.
      const queued = state.operations.find(
        (operation) =>
          operation.generation === state.generation &&
          operation.phase === "queued" &&
          !state.custody,
      );
      if (queued) {
        const admitted = admitOperation(queued.id);
        if (admitted.ok) return { ok: true, value: admitted.value };
        return admitted;
      }
      return { ok: true, value: undelivered };
    },

    abort(reason) {
      const text = bounded(reason, 200) || "aborted";
      state = { ...state, aborted: text, updatedAt: now() };
      let cancelled = 0;
      for (const operation of state.operations) {
        if (
          operation.generation === state.generation &&
          (operation.phase === "queued" || operation.phase === "running")
        ) {
          update(operation, {
            phase: "cancelled",
            failure: { kind: "aborted", reason: text },
          });
          cancelled += 1;
        }
      }
      state = { ...state, activeId: undefined };
      return cancelled;
    },

    revoke(reason) {
      const text = bounded(reason, 200) || "revoked";
      state = { ...state, revoked: text, updatedAt: now() };
      let cancelled = 0;
      for (const operation of state.operations) {
        if (
          operation.generation === state.generation &&
          (operation.phase === "queued" || operation.phase === "running")
        ) {
          update(operation, {
            phase: "cancelled",
            failure: { kind: "revoked", reason: text },
          });
          cancelled += 1;
        }
      }
      state = { ...state, activeId: undefined };
      return cancelled;
    },

    noteCustody(heldBy) {
      const owner = bounded(heldBy, 120) || "a child";
      // Do not let a stale owner overwrite a different live custody fence.
      if (state.custody && state.custody.heldBy !== owner) return;
      if (state.custody?.heldBy === owner) return;
      state = {
        ...state,
        custody: { heldBy: owner, since: now() },
        updatedAt: now(),
      };
    },

    releaseCustody(verified, heldBy) {
      if (!state.custody && !verified) return { ok: true, value: undefined };
      if (state.custody && heldBy !== undefined && state.custody.heldBy !== heldBy) {
        return {
          ok: false,
          code: "custody",
          reason: `custody is held by ${state.custody.heldBy}, not ${heldBy}`,
        };
      }
      if (!verified) {
        return {
          ok: false,
          code: "custody",
          reason: "custody release is not verified; a pause alone is insufficient",
        };
      }
      if (state.paused) {
        return {
          ok: false,
          code: "paused",
          reason: "custody remains held while research is paused; resume and release again",
        };
      }
      state = { ...state, custody: undefined, updatedAt: now() };
      const queued = state.operations.find(
        (operation) =>
          operation.generation === state.generation && operation.phase === "queued",
      );
      if (!queued) return { ok: true, value: undefined };
      const admitted = admitOperation(queued.id);
      return admitted.ok
        ? { ok: true, value: admitted.value }
        : admitted;
    },

    cancelActive(reason) {
      const text = bounded(reason, 200) || "cancelled";
      let cancelled = 0;
      for (const operation of [...state.operations]) {
        if (
          operation.generation === state.generation &&
          (operation.phase === "queued" || operation.phase === "running")
        ) {
          const next = updateDurable(operation, {
            phase: "cancelled",
            failure: { kind: "cancelled", reason: text },
          });
          if (next) cancelled += 1;
        }
      }
      if (cancelled > 0) state = { ...state, activeId: undefined, updatedAt: now() };
      return cancelled;
    },

    proposeReturn(id, action, current) {
      const operation = find(id);
      if (!operation) return { ok: false, code: "unknown", reason: `${id} is not recorded` };
      if (operation.phase !== "reported" || !operation.receipt) {
        return { ok: false, code: "phase", reason: `${id} has no reported receipt to return` };
      }
      if (operation.generation !== state.generation) {
        return { ok: false, code: "invalid", reason: "a stale generation cannot propose a return" };
      }
      const valid = revalidateResearchReturnAction(action, { ...current, exact: true });
      if (!valid.ok) return { ok: false, code: valid.reason, reason: valid.reason };
      if (operation.pendingReturn) {
        if (JSON.stringify(operation.pendingReturn) === JSON.stringify(action)) {
          return { ok: true, value: operation };
        }
        return { ok: false, code: "duplicate", reason: `${id} already has a different pending return` };
      }
      const next = updateDurable(operation, { pendingReturn: action });
      return next
        ? { ok: true, value: next }
        : { ok: false, code: "invalid", reason: `research ${id} return could not be persisted` };
    },

    review(id, review) {
      const operation = find(id);
      if (!operation) return { ok: false, code: "unknown", reason: `${id} is not recorded` };
      if (operation.phase !== "reported" || !operation.receipt || !operation.result) {
        return { ok: false, code: "phase", reason: `${id} has no reported receipt to review` };
      }
      if (operation.generation !== state.generation) {
        return { ok: false, code: "invalid", reason: "a stale generation cannot be reviewed" };
      }
      const expectedDigest = digestResearchReport(operation.result);
      if (
        review.operationId !== id ||
        !expectedDigest ||
        review.reportDigest !== expectedDigest ||
        review.reportDigest !== operation.receipt.reportDigest ||
        review.reviewer !== "director" ||
        (operation.basis !== undefined &&
          JSON.stringify(review.basis) !== JSON.stringify(operation.basis))
      ) {
        return { ok: false, code: "invalid", reason: "the review does not match the operation receipt and exact basis" };
      }
      if (operation.review) {
        if (JSON.stringify(operation.review) === JSON.stringify(review)) {
          return { ok: true, value: operation };
        }
        return { ok: false, code: "duplicate", reason: `${id} already has a different Director review` };
      }
      const accepted = review.decision === "accept" || review.decision === "accept-partial";
      if (
        (accepted && (!Array.isArray(review.acceptedScope) || review.acceptedScope.length === 0)) ||
        JSON.stringify(operation.pendingReturn) !== JSON.stringify(review.pendingReturn)
      ) {
        return { ok: false, code: "invalid", reason: "the review scope or pending return does not match the operation" };
      }
      const patch: Partial<ResearchOperation> = { review };
      if (!accepted) {
        patch.pendingReturn = undefined;
        if (operation.pendingReturn) {
          patch.invalidatedReturn = {
            action: operation.pendingReturn,
            reason: `Director review ${review.decision}; no conclusion or return was adopted`,
            at: now(),
          };
        }
      }
      const next = updateDurable(operation, patch);
      return next
        ? { ok: true, value: next }
        : { ok: false, code: "invalid", reason: `research ${id} review could not be persisted` };
    },

    consumeReturn(id, input) {
      const operation = find(id);
      if (!operation) return { ok: false, code: "unknown", reason: `${id} is not recorded` };
      if (operation.generation !== state.generation) {
        return { ok: false, code: "invalid", reason: "a stale generation cannot consume a return" };
      }
      if (!operation.review || !operation.pendingReturn) {
        return { ok: false, code: "phase", reason: `${id} has no reviewed pending return` };
      }
      if (
        operation.review.decision !== "accept" &&
        operation.review.decision !== "accept-partial"
      ) {
        return { ok: false, code: "unreviewed", reason: `${id} has not been accepted by the Director` };
      }
      if (JSON.stringify(operation.pendingReturn) !== JSON.stringify(input.action)) {
        return { ok: false, code: "duplicate", reason: `${id} pending return changed` };
      }
      const digest = operation.receipt?.reportDigest;
      if (!digest) return { ok: false, code: "invalid", reason: `${id} has no report digest` };
      const consumed = consumeResearchReturnActionOnce({
        action: input.action,
        operationId: id,
        reportDigest: digest,
        current: input.current,
        ...(operation.consumption ? { consumed: operation.consumption } : {}),
        at: now(),
        consumedBy: input.consumedBy,
      });
      if (!consumed.ok) return { ok: false, code: consumed.code, reason: consumed.reason };
      if (consumed.value.alreadyConsumed) return { ok: true, value: operation };
      const next = updateDurable(operation, { consumption: consumed.value.consumption });
      return next
        ? { ok: true, value: next }
        : { ok: false, code: "invalid", reason: `research ${id} consumption could not be persisted` };
    },

    invalidateReturn(id, reason) {
      const operation = find(id);
      if (!operation) return { ok: false, code: "unknown", reason: `${id} is not recorded` };
      if (!operation.pendingReturn) return { ok: true, value: operation };
      const next = updateDurable(operation, {
        pendingReturn: undefined,
        invalidatedReturn: {
          action: operation.pendingReturn,
          reason: bounded(reason, 300) || "return invalidated",
          at: now(),
        },
      });
      return next
        ? { ok: true, value: next }
        : { ok: false, code: "invalid", reason: `research ${id} return could not be invalidated` };
    },

    describe(id) {
      const operation = id === undefined ? active() : find(id);
      if (!operation) {
        return {
          phase: "idle",
          budget: { rounds: 0, maxRounds },
          dependency: null,
          nextAction: "no research operation is live",
        };
      }
      let nextAction: string;
      if (operation.phase === "queued") {
        nextAction = state.custody
          ? `wait for verified custody release from ${state.custody.heldBy}, then admit ${operation.id}`
          : `admit ${operation.id}`;
      } else if (operation.phase === "running") {
        nextAction = `wait for the ${operation.id} receipt`;
      } else if (operation.phase === "reported") {
        nextAction = `read the report for ${operation.id}`;
      } else if (operation.phase === "failed") {
        nextAction = `decide whether to retry ${operation.id} or answer the question without research`;
      } else {
        nextAction = `${operation.id} was cancelled; nothing restarts automatically`;
      }
      return {
        phase: operation.phase,
        budget: operation.budget,
        dependency: operation.dependency,
        nextAction,
      };
    },

    snapshot() {
      return JSON.parse(JSON.stringify(state));
    },

    restore(entries, context) {
      let restored = 0;
      let refused = 0;
      for (const entry of entries) {
        const record = entry as {
          type?: string;
          customType?: string;
          data?: { version?: unknown; operation?: unknown };
        };
        if (record?.type !== "custom" || record.customType !== RESEARCH_OPERATION_ENTRY) {
          continue;
        }
        const data = record.data;
        const operation = data?.operation as ResearchOperation | undefined;
        if (
          data?.version !== RESEARCH_RUNTIME_VERSION ||
          !operation ||
          !validRestoredOperation(operation)
        ) {
          refused += 1;
          continue;
        }
        if (operation.generation !== context.generation) {
          refused += 1;
          continue;
        }
        restored += 1;
        const existingIndex = state.operations.findIndex(
          (candidate) => candidate.id === operation.id,
        );
        const operations = [...state.operations];
        if (existingIndex >= 0) operations[existingIndex] = operation;
        else operations.push(operation);
        state = { ...state, operations };
      }
      state = { ...state, generation: context.generation, updatedAt: now() };
      // A reload never silently restarts: an operation that was live becomes a
      // failed, wake-less record the operator must explicitly retry.
      for (const operation of [...state.operations]) {
        if (operation.phase !== "running" && operation.phase !== "queued") continue;
        const interrupted: ResearchOperation = {
          ...operation,
          phase: "failed",
          failure: {
            kind: "interrupted",
            reason: "the session reloaded; research does not restart automatically",
          },
          updatedAt: now(),
        };
        // Preserve the interrupted transition as evidence when the host can
        // append it. In-memory fencing is mandatory even if that write fails.
        append(interrupted);
        state = {
          ...state,
          operations: state.operations.map((entry) =>
            entry.id === interrupted.id ? interrupted : entry,
          ),
          activeId: undefined,
          updatedAt: interrupted.updatedAt,
        };
      }
      state = { ...state, activeId: undefined };
      return { restored, refused };
    },
  };
}
