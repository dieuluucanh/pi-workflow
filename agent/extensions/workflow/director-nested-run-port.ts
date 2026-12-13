/**
 * Workflow Extension — host-owned nested run-state port.
 *
 * A Director root holds a retained Orchestrator child that is a SECOND real
 * Workflow factory call in the same process. Each factory call owns its own
 * closure, so the ROOT can never read the child's `orchestratorRun`: doing so
 * (the pre-fix bug) either misses a live nested run or matches an unrelated
 * root run.
 *
 * This module is the narrow seam between them. State lives on the LEASE object
 * that is stamped on the child's live SDK session manager, not in a
 * module-local map. That matters because the installed Pi extension loader can
 * evaluate this same file twice (for example a Windows junction plus its real
 * path): a module-local map then splits into two registries, the parent's
 * reader lookup misses, and a healthy nested Build turn looks like a missing
 * report. A plain object hung off the shared session manager is reachable from
 * both evaluations.
 *
 * A child registration is keyed by its SDK session id and guarded by an opaque
 * per-handle lease token. The lease is minted by
 * `createWorkflowChild`/`createInProcessChildSession` before the child binds,
 * stamped on the child's live session manager so the child extension can
 * attach its reader on its own `session_start`, and closed over by the parent
 * handle. Reads reject an absent/mismatched lease or manager, and revocation is
 * compare-token so a late teardown can never remove a successor's
 * registration.
 *
 * The port carries ONLY a sampled, read-only projection plus opaque cleanup
 * closures. It never exposes the child's raw manager, transcript, or setters.
 */

/** Stable owner identity the parent admitted for this attempt. */
export interface DirectorNestedOwnerIdentity {
  rootSessionId?: string;
  /** The parent Director run id. */
  runId?: string;
  rowRef?: string;
  milestoneRef?: string;
  attemptId?: string;
  turnToken?: string;
  /** `nodeId ?? sessionId` of the child. */
  childKey?: string;
}

/**
 * One sampled view of the retained child's native orchestrator state.
 * `pendingWork` is positive evidence of owned progress or a registered wake —
 * never a claim made from silence.
 */
export interface DirectorNestedRunState {
  sampledAt: number;
  /** The native run id minted by the child's own `orchestrator_start`. */
  nativeRunId?: string;
  phase?: string;
  /** True while the child owns work that is still progressing. */
  pendingWork: boolean;
  /** True while a bounded child continuity wake is registered. */
  pendingWake: boolean;
  /** The Orchestrator's own Build child phase, when one is bound. */
  childPhase?: string;
  /**
   * True while an owned descendant is actually executing
   * (`starting`/`running`/`settling`). A paused descendant is false.
   */
  activeWork?: boolean;
  /** True while a reported/accepted row still owes the parent a receipt. */
  owesReceipt?: boolean;
  /**
   * Host-observed native roster projection (bounded). Present only when the
   * child owns an Orchestrator run; the parent uses it to cross-check the
   * child's terminal proof instead of trusting a self-attested subset.
   */
  rows?: Array<{ ref: string; status: string }>;
  /** True only when every native row is accepted by the child's own record. */
  allAccepted?: boolean;
  identity: DirectorNestedOwnerIdentity;
}

/**
 * Why resuming an Orchestrator must still wait, if at all.
 *
 * `pendingWork` alone cannot answer this: it also counts a retained/paused
 * child, which is exactly what a resume continues. Only genuinely active work,
 * a registered continuity wake or an owed receipt block the resume.
 */
export function nestedResumeBlocker(
  state: DirectorNestedRunState | undefined,
): "active child" | "registered wake" | "owed receipt" | undefined {
  if (!state) return undefined;
  if (state.activeWork === true) return "active child";
  if (state.pendingWake === true) return "registered wake";
  if (state.owesReceipt === true) return "owed receipt";
  return undefined;
}

export type DirectorNestedRunReader = () =>
  | DirectorNestedRunState
  | undefined;

/** Managed Workflow roles the Director tree may own. */
export type NestedRunRole = "planner" | "orchestrator" | "builder" | "reviewer";

export interface NestedRunFailure {
  kind: string;
  reason: string;
  at: number;
}

/**
 * One node's owner-published phase. Disk status is history; this is the only
 * liveness claim, and it belongs to the instance that actually owns the
 * session. `phase` is the owner's own vocabulary (`running`, `paused`,
 * `settling`, `pausing`, `reported`, `idle`, ...).
 */
export interface NestedRunNodeSnapshot {
  sessionId: string;
  /** Stable node identity when the parent minted one (`nodeId ?? sessionId`). */
  nodeId?: string;
  role: NestedRunRole;
  /** 0 = direct Director child, 1 = its child, ... */
  depth: number;
  parentSessionId?: string;
  phase: string;
  /** True while the node owes active work (starting/running/pausing/settling). */
  active: boolean;
  /** True while this node's own pause owned by the control layer is in force. */
  paused?: boolean;
  /** Owning pause scope id, when this node is suspended by one. */
  pauseScope?: string;
  /** Bounded failure summary the owner published for its parent. */
  failure?: NestedRunFailure;
  sampledAt: number;
}

/**
 * The sampled owner graph's phase vocabulary. Pure so the projection is
 * testable outside `index.ts`'s closure and never becomes a second authority.
 */
export interface NestedSelfPhaseInput {
  role: "planner" | "orchestrator";
  /** The Orchestrator's current Build child phase, when it owns one. */
  childPhase?: string;
  /** The Orchestrator's native run phase. */
  runPhase?: string;
  /** True while the child/run/owner is paused. */
  paused: boolean;
  /** Planner: a Review round is active. */
  activeReview?: boolean;
  /** Planner: the Review runtime reports an active round. */
  roundActive?: boolean;
  /** Planner: the Review turn phase. */
  reviewTurn?: string;
  /** Planner: the session itself reports idle. */
  idle: boolean;
}

/** Project the owner's own phase without inventing a second authority. */
export function projectNestedSelfPhase(
  input: NestedSelfPhaseInput,
): { phase: string; active: boolean; paused: boolean } {
  if (input.paused) return { phase: "paused", active: false, paused: true };
  if (input.role === "planner") {
    const active =
      input.activeReview === true ||
      input.roundActive === true ||
      input.reviewTurn === "running" ||
      input.idle === false;
    return {
      phase: active ? "running" : "idle",
      active,
      paused: false,
    };
  }
  const childPhase = input.childPhase;
  // Preserve the existing `childPhase ?? runPhase ?? "idle"` fallback. A
  // running native run with no bound child is active between rows.
  const phase = childPhase ?? input.runPhase ?? "idle";
  const childActive =
    phase === "starting" || phase === "running" || phase === "settling";
  return {
    phase,
    active: phase === "running" ? true : childActive,
    paused: false,
  };
}

export type NestedRunControlResult =
  | { ok: true; status: "settled" }
  | { ok: true; status: "pausing"; blocking?: readonly string[] }
  | { ok: true; status: "resumed" }
  | { ok: true; status: "aborted" }
  | { ok: true; status: "delivered"; queued?: boolean }
  | { ok: true; status: "noop"; reason: string }
  | { ok: false; code: NestedRunControlCode; reason: string; blocking?: string };

export type NestedRunControlCode =
  | "ineligible"
  | "stale"
  | "unconfirmed"
  | "busy"
  | "not_owner";

/**
 * Owner-published control. Every method revalidates the owner's own lease and
 * admission identity before touching a session, so a stale closure can never
 * act on a successor child.
 */
export interface NestedRunOwnerControl {
  /** Pause this node (and, for a coordinator, its owned subtree). */
  pause?(scopeId: string): Promise<NestedRunControlResult>;
  /** Resume only work this exact scope suspended. */
  resume?(scopeId: string): Promise<NestedRunControlResult>;
  /** Stop this node (and, for a coordinator, its owned subtree). */
  abort?(): Promise<NestedRunControlResult>;
  /** Deliver a bounded note through the owning parent's normal rules. */
  deliver?(text: string): Promise<NestedRunControlResult>;
}

/** One direct child as its owner sees it, with a revalidating control handle. */
export interface NestedRunChildHandle {
  /** `nodeId ?? sessionId` of the child. */
  key: string;
  sessionId: string;
  /** The child's real store node id, when the owner knows it. */
  nodeId?: string;
  role: NestedRunRole;
  phase: string;
  active: boolean;
  paused?: boolean;
  pauseScope?: string;
  control?: NestedRunOwnerControl;
  /** The child's own sampled descendants, when it owns any. */
  children?: NestedRunChildHandle[];
}

/**
 * The owner's read-only view of itself plus its direct children. A child
 * handle carries a control closure owned by the parent that minted it, so the
 * Director never receives another instance's raw session.
 */
export interface NestedRunTopology {
  sampledAt: number;
  self: NestedRunNodeSnapshot;
  children: NestedRunChildHandle[];
}

/** Opaque cleanup a child publishes for its parent to claim. */
export interface NestedRunCleanup {
  /** Awaitable descendant drain, run BEFORE the parent disposes the child. */
  drain?: () => Promise<void>;
  /** Idempotent local teardown. */
  teardown?: () => void;
}

/** A claimed cleanup: the same drain promise is reused on every recheck. */
export interface ClaimedNestedRunCleanup extends NestedRunCleanup {}

/** Mutable, lease-owned state. Never exported as a setter surface. */
interface NestedRunLeaseState {
  reader?: DirectorNestedRunReader;
  cleanup?: NestedRunCleanup;
  control?: NestedRunOwnerControl;
  topology?: NestedRunTopologyReader;
  /** Single-flight drain: a retry re-observes the same promise. */
  drainPromise?: Promise<void>;
  at: number;
  revoked?: boolean;
}

/** A sampled, read-only topology projection published by the owning instance. */
export type NestedRunTopologyReader = () => NestedRunTopology | undefined;

export interface NestedRunPortLease {
  readonly sessionId: string;
  readonly token: string;
  readonly marker: symbol;
  readonly state: NestedRunLeaseState;
}

/** Symbol key used to stamp the child manager with its lease. */
export const NESTED_RUN_LEASE_KEY = Symbol.for(
  "pi.workflow.director.nestedRunLease.v2",
);

let counter = 0;

function nextToken(): string {
  counter += 1;
  return `nested-${Date.now().toString(36)}-${counter.toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

/** Reserve a lease for one child session id. Compare-token operations only. */
export function reserveNestedRunPort(sessionId: string): NestedRunPortLease {
  const token = nextToken();
  return {
    sessionId,
    token,
    marker: NESTED_RUN_LEASE_KEY,
    state: { at: Date.now() },
  };
}

/** True while this exact lease is attachable (not revoked). */
function usable(lease: NestedRunPortLease | undefined): lease is NestedRunPortLease {
  return (
    lease !== undefined &&
    typeof lease.token === "string" &&
    lease.state !== undefined &&
    lease.state.revoked !== true
  );
}

/**
 * Attach the child's live reader. Refuses when the lease is absent, revoked,
 * or belongs to another handle.
 */
export function attachNestedRunReader(
  lease: NestedRunPortLease | undefined,
  reader: DirectorNestedRunReader,
): boolean {
  if (!usable(lease) || typeof reader !== "function") return false;
  lease.state.reader = reader;
  lease.state.at = Date.now();
  return true;
}

/**
 * Read the child's current state. Any lease/registration mismatch (for example
 * a reused session id with a newer reservation) is a miss, never another
 * child's state.
 */
export function readNestedRunState(
  lease: NestedRunPortLease | undefined,
): DirectorNestedRunState | undefined {
  if (!usable(lease) || !lease.state.reader) return undefined;
  try {
    const state = lease.state.reader();
    if (!state || typeof state !== "object") return undefined;
    return state;
  } catch {
    return undefined;
  }
}

/**
 * Publish this child's cleanup on the same lease. Refuses a revoked/mismatched
 * lease so a late teardown cannot install cleanup on a successor.
 */
export function publishNestedRunCleanup(
  lease: NestedRunPortLease | undefined,
  cleanup: NestedRunCleanup,
): boolean {
  if (!usable(lease)) return false;
  if (typeof cleanup.drain !== "function" && typeof cleanup.teardown !== "function") {
    return false;
  }
  lease.state.cleanup = cleanup;
  lease.state.at = Date.now();
  return true;
}

/** True when this exact lease still holds published cleanup. */
export function hasNestedRunCleanup(
  lease: NestedRunPortLease | undefined,
): boolean {
  return usable(lease) && lease.state.cleanup !== undefined;
}

/**
 * Publish this child's owner-side control. Refuses a revoked/mismatched lease
 * so a late teardown can never install control on a successor.
 */
export function publishNestedRunControl(
  lease: NestedRunPortLease | undefined,
  control: NestedRunOwnerControl,
): boolean {
  if (!usable(lease)) return false;
  if (
    typeof control.pause !== "function" &&
    typeof control.resume !== "function" &&
    typeof control.abort !== "function" &&
    typeof control.deliver !== "function"
  ) {
    return false;
  }
  lease.state.control = control;
  lease.state.at = Date.now();
  return true;
}

/** Read this child's published control, if it still holds a usable lease. */
export function claimNestedRunControl(
  lease: NestedRunPortLease | undefined,
): NestedRunOwnerControl | undefined {
  if (!usable(lease)) return undefined;
  return lease.state.control;
}

/** True when this exact lease still holds published control. */
export function hasNestedRunControl(
  lease: NestedRunPortLease | undefined,
): boolean {
  return usable(lease) && lease.state.control !== undefined;
}

/**
 * Publish this child's owner-published topology (itself + direct children).
 * A late teardown cannot install topology on a successor lease.
 */
export function publishNestedRunTopology(
  lease: NestedRunPortLease | undefined,
  reader: NestedRunTopologyReader,
): boolean {
  if (!usable(lease) || typeof reader !== "function") return false;
  lease.state.topology = reader;
  lease.state.at = Date.now();
  return true;
}

/** Read the sampled topology. A revoked/mismatched lease is a miss. */
export function readNestedRunTopology(
  lease: NestedRunPortLease | undefined,
): NestedRunTopology | undefined {
  if (!usable(lease) || !lease.state.topology) return undefined;
  try {
    const topology = lease.state.topology();
    if (!topology || typeof topology !== "object") return undefined;
    if (!topology.self || !Array.isArray(topology.children)) return undefined;
    return topology;
  } catch {
    return undefined;
  }
}

/**
 * Claim this child's cleanup WITHOUT destroying it. The claim is retained so a
 * failed or timed-out drain stays reachable for a later recheck; the drain
 * itself is single-flight, so a retry never double-stops or double-tears-down.
 */
export function claimNestedRunCleanup(
  lease: NestedRunPortLease | undefined,
): ClaimedNestedRunCleanup | undefined {
  if (!usable(lease)) return undefined;
  const cleanup = lease.state.cleanup;
  if (!cleanup) return undefined;
  return {
    ...(typeof cleanup.teardown === "function"
      ? {
          teardown: () => {
            if (!usable(lease)) return;
            try {
              cleanup.teardown?.();
            } catch {
              /* teardown is best-effort */
            }
          },
        }
      : {}),
    ...(typeof cleanup.drain === "function"
      ? {
          drain: (): Promise<void> => {
            if (!usable(lease)) return Promise.resolve();
            if (lease.state.drainPromise === undefined) {
              lease.state.drainPromise = (async () => {
                try {
                  await cleanup.drain?.();
                } catch (error: unknown) {
                  // Keep the claim reachable after a failure: a later recheck
                  // re-observes the same rejected promise rather than silently
                  // reporting a successful release.
                  throw error;
                }
              })();
              // Avoid an unhandled rejection when nobody awaits the first run.
              lease.state.drainPromise.catch(() => undefined);
            }
            return lease.state.drainPromise;
          },
        }
      : {}),
  };
}

/**
 * Invalidate this exact registration. Returns false when the handle no longer
 * holds a usable lease; a late teardown never deletes a successor.
 */
export function revokeNestedRunPort(
  lease: NestedRunPortLease | undefined,
): boolean {
  if (!usable(lease)) return false;
  lease.state.revoked = true;
  lease.state.reader = undefined;
  lease.state.cleanup = undefined;
  lease.state.control = undefined;
  lease.state.topology = undefined;
  return true;
}

/** True when this exact lease is still registered (tests/diagnostics). */
export function hasNestedRunPort(
  lease: NestedRunPortLease | undefined,
): boolean {
  return usable(lease) && lease.state.reader !== undefined;
}

/**
 * One recursive walk over the published owner graph. Depth is bounded so a
 * corrupt/cyclic registration can never hang the UI. `path` is the chain of
 * child keys from the direct child down to this node.
 */
export interface NestedRunTopologyNode {
  key: string;
  sessionId: string;
  role: NestedRunRole;
  depth: number;
  phase: string;
  active: boolean;
  paused?: boolean;
  pauseScope?: string;
  parentSessionId?: string;
  path: readonly string[];
  nodeId?: string;
  failure?: NestedRunFailure;
  control?: NestedRunOwnerControl;
}

/**
 * Flatten an owner graph top-down. The caller passes the top lease it already
 * owns; each child handle carries the control minted by its parent, so an
 * action can be routed hop by hop through the current owner.
 */
export function readNestedRunTopologyTree(
  lease: NestedRunPortLease | undefined,
  maxDepth = 4,
): NestedRunTopologyNode[] {
  const visited = new Set<string>();
  const out: NestedRunTopologyNode[] = [];
  const topology = readNestedRunTopology(lease);
  if (!topology) return out;

  const push = (
    node: {
      sessionId: string;
      nodeId?: string;
      role: NestedRunRole;
      phase: string;
      active: boolean;
      paused?: boolean;
      pauseScope?: string;
      parentSessionId?: string;
      failure?: NestedRunFailure;
    },
    depth: number,
    path: readonly string[],
    control: NestedRunOwnerControl | undefined,
    parentSessionId: string | undefined,
  ): void => {
    if (visited.has(node.sessionId)) return;
    visited.add(node.sessionId);
    const parent = node.parentSessionId ?? parentSessionId;
    out.push({
      key: node.nodeId ?? node.sessionId,
      sessionId: node.sessionId,
      role: node.role,
      depth,
      phase: node.phase,
      active: node.active,
      ...(node.paused === true ? { paused: true } : {}),
      ...(node.pauseScope === undefined ? {} : { pauseScope: node.pauseScope }),
      ...(node.failure === undefined ? {} : { failure: node.failure }),
      ...(parent === undefined ? {} : { parentSessionId: parent }),
      ...(node.nodeId === undefined ? {} : { nodeId: node.nodeId }),
      path: [...path],
      ...(control === undefined ? {} : { control }),
    });
  };

  // Iterative breadth-first walk: bounded depth, no recursion.
  let level: Array<{
    self: NestedRunNodeSnapshot;
    children: readonly NestedRunChildHandle[];
    depth: number;
    path: readonly string[];
    control: NestedRunOwnerControl | undefined;
  }> = [
    { self: topology.self, children: topology.children, depth: 0, path: [], control: undefined },
  ];
  while (level.length > 0) {
    const next: typeof level = [];
    for (const entry of level) {
      push(entry.self, entry.depth, entry.path, entry.control, undefined);
      if (entry.depth >= maxDepth) continue;
      for (const child of entry.children) {
        if (visited.has(child.sessionId)) continue;
        push(
          {
            sessionId: child.sessionId,
            ...(child.nodeId === undefined ? {} : { nodeId: child.nodeId }),
            role: child.role,
            phase: child.phase,
            active: child.active,
            ...(child.paused === true ? { paused: true } : {}),
            ...(child.pauseScope === undefined
              ? {}
              : { pauseScope: child.pauseScope }),
          },
          entry.depth + 1,
          [...entry.path, child.key],
          child.control,
          entry.self.sessionId,
        );
        if (child.children && child.children.length > 0) {
          next.push({
            self: {
              sessionId: child.sessionId,
              ...(child.nodeId === undefined ? {} : { nodeId: child.nodeId }),
              role: child.role,
              depth: entry.depth + 1,
              phase: child.phase,
              active: child.active,
              ...(child.paused === true ? { paused: true } : {}),
              ...(child.pauseScope === undefined
                ? {}
                : { pauseScope: child.pauseScope }),
              sampledAt: topology.sampledAt,
            },
            children: child.children,
            depth: entry.depth + 1,
            path: [...entry.path, child.key],
            control: child.control,
          });
        }
      }
    }
    level = next;
  }
  return out;
}

/**
 * Stamp a child manager with its in-process lease (memory only). Returns false
 * when the manager cannot carry the slot, so creation can refuse instead of
 * silently producing a child the parent can never observe.
 */
export function stampNestedRunLease(
  manager: unknown,
  lease: NestedRunPortLease,
): boolean {
  if (!manager || (typeof manager !== "object" && typeof manager !== "function")) {
    return false;
  }
  try {
    Object.defineProperty(manager, NESTED_RUN_LEASE_KEY, {
      value: lease,
      configurable: true,
      enumerable: false,
      writable: true,
    });
    const stored = (manager as Record<symbol, unknown>)[NESTED_RUN_LEASE_KEY];
    return stored === lease;
  } catch {
    return false;
  }
}

/** Read the lease a child manager was stamped with, if any. */
export function readNestedRunLease(
  manager: unknown,
): NestedRunPortLease | undefined {
  if (!manager || (typeof manager !== "object" && typeof manager !== "function")) {
    return undefined;
  }
  let lease: unknown;
  try {
    lease = (manager as Record<symbol, unknown>)[NESTED_RUN_LEASE_KEY];
  } catch {
    return undefined;
  }
  if (!lease || typeof lease !== "object") return undefined;
  const candidate = lease as Partial<NestedRunPortLease>;
  if (typeof candidate.token !== "string") return undefined;
  if (typeof candidate.sessionId !== "string") return undefined;
  if (!candidate.state || typeof candidate.state !== "object") return undefined;
  return candidate as NestedRunPortLease;
}
