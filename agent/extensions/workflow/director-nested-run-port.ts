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
  identity: DirectorNestedOwnerIdentity;
}

export type DirectorNestedRunReader = () =>
  | DirectorNestedRunState
  | undefined;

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
  /** Single-flight drain: a retry re-observes the same promise. */
  drainPromise?: Promise<void>;
  at: number;
  revoked?: boolean;
}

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
  return true;
}

/** True when this exact lease is still registered (tests/diagnostics). */
export function hasNestedRunPort(
  lease: NestedRunPortLease | undefined,
): boolean {
  return usable(lease) && lease.state.reader !== undefined;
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
