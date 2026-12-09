/**
 * Workflow Extension — host-owned nested run-state port.
 *
 * A Director root holds a retained Orchestrator child that is a SECOND real
 * Workflow factory call in the same process. Each factory call owns its own
 * closure, so the ROOT can never read the child's `orchestratorRun`: doing so
 * (the pre-fix bug) either misses a live nested run or matches an unrelated
 * root run.
 *
 * This module is the narrow seam between them. A child registration is keyed by
 * its SDK session id and guarded by an opaque per-handle lease token. The lease
 * is minted by `createWorkflowChild`/`createInProcessChildSession` before the
 * child binds, stamped on the child's live session manager so the child
 * extension can attach its reader on its own `session_start`, and closed over
 * by the parent handle. Reads reject an absent/mismatched lease or manager, and
 * revocation is compare-and-delete so a late teardown can never remove a
 * successor's registration.
 *
 * The port carries ONLY a sampled, read-only projection. It never exposes the
 * child's raw manager, transcript, or setters.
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

export interface DirectorNestedTerminalProof {
  rows: Array<{ ref: string; status: string }>;
  /** True when every native row settled by authority as accepted. */
  allAccepted: boolean;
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
  /** Live/retained Build children the child still owns. */
  activeChildren: number;
  /** True while a bounded child continuity wake is registered. */
  pendingWake: boolean;
  terminal?: DirectorNestedTerminalProof;
  identity: DirectorNestedOwnerIdentity;
}

export type DirectorNestedRunReader = () =>
  | DirectorNestedRunState
  | undefined;

export interface NestedRunPortLease {
  readonly sessionId: string;
  readonly token: string;
  /**
   * Stamped on the child's live session manager so the child extension can
   * attach its reader without a global lookup by session id alone.
   */
  readonly marker: symbol;
}

/** Symbol key used to stamp the child manager with its lease. */
export const NESTED_RUN_LEASE_KEY = Symbol.for(
  "pi.workflow.director.nestedRunLease",
);

interface NestedRunPortEntry {
  token: string;
  reader?: DirectorNestedRunReader;
  at: number;
}

const entries = new Map<string, NestedRunPortEntry>();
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
  entries.set(sessionId, { token, at: Date.now() });
  return {
    sessionId,
    token,
    marker: NESTED_RUN_LEASE_KEY,
  };
}

/**
 * Attach the child's live reader. Refuses when the reservation is absent,
 * already attached, or belongs to another lease.
 */
export function attachNestedRunReader(
  sessionId: string,
  token: string,
  reader: DirectorNestedRunReader,
): boolean {
  const entry = entries.get(sessionId);
  if (!entry || entry.token !== token || typeof reader !== "function") {
    return false;
  }
  entry.reader = reader;
  entry.at = Date.now();
  return true;
}

/**
 * Read the child's current state. Any lease/registration mismatch (for example
 * a reused session id with a newer reservation) is a miss, never another
 * child's state.
 */
export function readNestedRunState(
  sessionId: string,
  token: string,
): DirectorNestedRunState | undefined {
  const entry = entries.get(sessionId);
  if (!entry || entry.token !== token || !entry.reader) return undefined;
  try {
    const state = entry.reader();
    if (!state || typeof state !== "object") return undefined;
    return state;
  } catch {
    return undefined;
  }
}

/**
 * Invalidate this exact registration. Returns false when the session id now
 * holds a newer reservation; a late teardown never deletes a successor.
 */
export function revokeNestedRunPort(sessionId: string, token: string): boolean {
  const entry = entries.get(sessionId);
  if (!entry || entry.token !== token) return false;
  entries.delete(sessionId);
  return true;
}

/** True when this exact lease is still registered (tests/diagnostics). */
export function hasNestedRunPort(sessionId: string, token: string): boolean {
  return entries.get(sessionId)?.token === token;
}

/** Test-only reset. */
export function resetNestedRunPortsForTests(): void {
  entries.clear();
  counter = 0;
}

/** Stamp a child manager with its in-process lease (memory only). */
export function stampNestedRunLease(
  manager: unknown,
  lease: NestedRunPortLease,
): void {
  if (!manager || (typeof manager !== "object" && typeof manager !== "function")) {
    return;
  }
  try {
    (manager as Record<symbol, NestedRunPortLease>)[NESTED_RUN_LEASE_KEY] = lease;
  } catch {
    /* a frozen manager cannot carry the lease; the child simply never attaches */
  }
}

/** Read the lease a child manager was stamped with, if any. */
export function readNestedRunLease(
  manager: unknown,
): NestedRunPortLease | undefined {
  if (!manager || (typeof manager !== "object" && typeof manager !== "function")) {
    return undefined;
  }
  const lease = (manager as Record<symbol, NestedRunPortLease | undefined>)[
    NESTED_RUN_LEASE_KEY
  ];
  return lease && typeof lease.token === "string" ? lease : undefined;
}
