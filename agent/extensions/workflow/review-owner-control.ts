/**
 * Workflow Extension — Review owner operations shared by `/review` and the
 * Director adapter.
 *
 * The Review runtime owns the reviewer session. A Director (or a Planner's
 * automatic gate) must not abort that session blindly: an aborted Planner turn
 * would hand off the *unreviewed* draft instead of parking the round. This
 * module holds the pure admissions and the exact-artifact descriptor those
 * callers share, so pause/resume semantics cannot drift between the two paths.
 *
 * Nothing here touches a session or the filesystem.
 */

import type { ReviewFinding } from "./utils.ts";

/** The paused-round snapshot the Review runtime already persists. */
export interface ReviewPausedSnapshot {
  planText: string;
  planHash: string;
  /** Plan-file hash captured when the pause was recorded. */
  fileHashAtPause?: string;
  round: number;
  previousFindings?: readonly ReviewFinding[];
  cycleId: number;
}

export type ReviewOwnerCode =
  | "no_round"
  | "already_paused"
  | "round_active"
  | "not_paused"
  | "stale_snapshot"
  | "not_director_audit";

export interface ReviewOwnerRefusal {
  ok: false;
  code: ReviewOwnerCode;
  reason: string;
}

export type ReviewPauseAdmission =
  | { ok: true; alreadyPaused: boolean }
  | ReviewOwnerRefusal;

/**
 * Pause is legal for an active round or an already-parked gate. A second pause
 * is an idempotent no-op, never a second abort.
 */
export function reviewPauseAdmission(input: {
  activeRound: boolean;
  paused: boolean;
}): ReviewPauseAdmission {
  if (input.paused) return { ok: true, alreadyPaused: true };
  if (input.activeRound) return { ok: true, alreadyPaused: false };
  return {
    ok: false,
    code: "no_round",
    reason: "No review round is running or parked.",
  };
}

export type ReviewReadmit =
  | { ok: true; kind: "warm"; snapshot: ReviewPausedSnapshot }
  | { ok: true; kind: "fresh" }
  | ReviewOwnerRefusal;

/**
 * Readmission decides whether the paused round can continue on the warm
 * reviewer or must start fresh. `warm` requires the paused snapshot to match
 * the plan currently on disk; a changed plan (or a missing snapshot) is fresh.
 *
 * The file hash is the pause-time witness: the reviewer appends its own
 * revisions to the same file, so comparing against `planHash` alone would
 * wrongly restart a paused pass 2.
 */
export function reviewReadmission(input: {
  paused: ReviewPausedSnapshot | undefined;
  roundActive: boolean;
  currentFileHash?: string;
}): ReviewReadmit {
  const paused = input.paused;
  if (!paused) {
    return {
      ok: false,
      code: "not_paused",
      reason: "No paused review is recorded.",
    };
  }
  if (input.roundActive) {
    return {
      ok: false,
      code: "round_active",
      reason: "A review round is already running.",
    };
  }
  const baseline = paused.fileHashAtPause ?? paused.planHash;
  if (
    input.currentFileHash !== undefined &&
    input.currentFileHash !== baseline
  ) {
    return { ok: true, kind: "fresh" };
  }
  return { ok: true, kind: "warm", snapshot: paused };
}

/**
 * The exact-artifact identity of a Director-owned re-review. It is retained
 * across a pause so a resume audits the SAME bytes with the SAME scope; a
 * changed artifact is refused rather than silently re-audited.
 */
export interface DirectorReviewOperation {
  /** Pause/resume generation this operation belongs to. */
  operationId: string;
  runId: string;
  ref: string;
  /** Canonical, containment-checked absolute plan path. */
  planPath: string;
  planHash: string;
  artifactSha256: string;
  bodySha256: string;
  round: number;
}

export interface DirectorReviewLiveIdentity {
  runId: string;
  ref: string;
  usedPlanPath?: string;
  planHash: string;
  artifactSha256: string;
  bodySha256: string;
}

export type DirectorReviewResumeAdmission =
  | { ok: true }
  | ReviewOwnerRefusal;

/**
 * A resumed Director audit must match the retained operation exactly. Any
 * mismatch is `stale_snapshot`: the operation is dropped and the caller starts
 * a fresh, separately admitted audit — never a silent re-audit of new bytes.
 */
export function directorReviewResumeAdmission(
  operation: DirectorReviewOperation | undefined,
  live: DirectorReviewLiveIdentity,
): DirectorReviewResumeAdmission {
  if (!operation) {
    return {
      ok: false,
      code: "not_director_audit",
      reason: "No Director audit operation is retained.",
    };
  }
  if (
    operation.runId !== live.runId ||
    operation.ref !== live.ref ||
    (live.usedPlanPath !== undefined &&
      operation.planPath !== live.usedPlanPath) ||
    operation.planHash !== live.planHash ||
    operation.artifactSha256 !== live.artifactSha256 ||
    operation.bodySha256 !== live.bodySha256
  ) {
    return {
      ok: false,
      code: "stale_snapshot",
      reason:
        "The bound plan artifact or Director row changed since the pause; the retained audit is stale.",
    };
  }
  return { ok: true };
}

/**
 * The next legal action after a paused Director audit resumes. A stale or
 * missing operation falls back to a fresh admission (the caller must not
 * silently reuse the pauses' scope).
 */
export function directorReviewResumeRoute(
  admission: DirectorReviewResumeAdmission,
): { kind: "same"; } | { kind: "fresh"; reason: string } {
  return admission.ok
    ? { kind: "same" }
    : { kind: "fresh", reason: admission.reason };
}

/**
 * True when this session's review turn may be parked without cancelling the
 * pending Planner turn: an automatic gate already owns the handoff and a
 * verified paused snapshot exists. An aborted Planner signal would instead
 * cancel the round and hand off the author's plan, which is why this is a
 * separate fact and not inferred from `activeRound`.
 */
export function reviewPauseKeepsPlannerTurn(input: {
  gatePhase: string;
  paused: boolean;
  automatic: boolean;
}): boolean {
  return (
    input.paused &&
    input.automatic &&
    (input.gatePhase === "auditing" || input.gatePhase === "paused")
  );
}
