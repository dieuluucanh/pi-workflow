/**
 * Workflow Extension — Director recovery projection.
 *
 * "Blocked" is DERIVED, never stored: a durable failed/interrupted row plus no
 * live child (or an in-memory auto-stop) is enough. That matters after a
 * reload, where the incident's saved state is still `phase: "running"` with a
 * failed row and a released custody blocker and the memory-only stop is gone.
 *
 * Pure and free of Pi/TUI imports so the footer, the worktree summary and the
 * status tool can share one wording without a second authority.
 */

import type { DirectorRun } from "./director-run.ts";

export interface DirectorAutoStopView {
  ref: string;
  action: "retry" | "review" | "feedback";
  reason: string;
}

export interface DirectorRecoveryInput {
  /** The live Director child's phase, when one is bound. */
  childPhase?: string;
  /** The memory-only automatic-repetition stop, when one applies. */
  autoStop?: DirectorAutoStopView;
}

export interface DirectorRecoveryState {
  blocked: boolean;
  /** The first unresolved row this state describes. */
  ref?: string;
  /** The durable failure reason or the auto-stop reason. */
  reason?: string;
  /** The exact operator verb, e.g. `/director resume <session-id>`. */
  nextAction?: string;
  /** The newest recorded child session the verb can target. */
  sessionId?: string;
}

/** Child phases that mean actual work is still in flight. */
const LIVE_CHILD_PHASES: ReadonlySet<string> = new Set([
  "starting",
  "running",
  "pausing",
  "settling",
]);

/** Row statuses that require an operator verb, not a model action. */
const BLOCKED_ROW_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "interrupted",
]);

function operatorVerb(action: DirectorAutoStopView["action"]): string {
  return action === "review" ? "/director review" : "/director retry";
}

/**
 * One read-time projection. A failed row with a live child is mid-settlement,
 * so it is not blocked yet; a paused run stays paused (the operator verb is
 * resume), not "blocked".
 */
export function directorRecoveryState(
  run: DirectorRun,
  input: DirectorRecoveryInput = {},
): DirectorRecoveryState {
  // A terminal run phase is the authority for the footer: a completed or
  // UNDONE run is not "blocked" and must not be relabelled interrupted.
  if (run.phase === "complete" || run.phase === "incomplete") {
    return { blocked: false };
  }
  const next = run.rows.find(
    (row) => row.status !== "accepted" && row.status !== "skipped",
  );
  if (!next) return { blocked: false };
  const live =
    input.childPhase !== undefined && LIVE_CHILD_PHASES.has(input.childPhase);
  const stop =
    input.autoStop !== undefined && input.autoStop.ref === next.ref
      ? input.autoStop
      : undefined;
  if (live) return { blocked: false, ref: next.ref };
  // A resumable record is any row-level pause, a released custody provenance,
  // or an attempt that recorded its child session. All are already on the row.
  const resumable =
    next.pause !== undefined ||
    next.custodyBlocker?.phase === "released" ||
    next.attempts.some((attempt) => attempt.sessionId !== undefined);
  const sessionId =
    next.pause?.sessionId ??
    (next.custodyBlocker?.phase === "released"
      ? next.custodyBlocker.childSessionId
      : undefined) ??
    [...next.attempts]
      .reverse()
      .find((attempt) => attempt.sessionId !== undefined)?.sessionId;
  if (BLOCKED_ROW_STATUSES.has(next.status)) {
    return {
      blocked: true,
      ref: next.ref,
      reason:
        next.notes?.trim() ||
        "the last attempt did not produce a terminal report",
      ...(resumable && sessionId !== undefined ? { sessionId } : {}),
      nextAction: stop
        ? operatorVerb(stop.action)
        : resumable
          ? `/director resume${sessionId === undefined ? "" : ` ${sessionId}`}`
          : "/director retry",
    };
  }
  if (stop) {
    return {
      blocked: true,
      ref: next.ref,
      reason: stop.reason,
      nextAction: operatorVerb(stop.action),
    };
  }
  return { blocked: false, ref: next.ref };
}

/** The short one-line suffix used by the footer and the worktree summary. */
export function directorRecoveryLine(
  state: DirectorRecoveryState,
): string | undefined {
  if (!state.blocked) return undefined;
  return state.nextAction ?? "/director retry";
}
