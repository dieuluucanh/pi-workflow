/**
 * Workflow Extension — Director recovery projection and situation brief.
 *
 * "Blocked" is DERIVED, never stored: a durable failed/interrupted row plus no
 * live child (or an in-memory auto-stop) is enough. That matters after a
 * reload, where the incident's saved state is still `phase: "running"` with a
 * failed row and a released custody blocker and the memory-only stop is gone.
 *
 * The situation brief is the one parent-facing rendering of a stuck row. It is
 * assembled here, from the row's own durable records plus the published
 * nested-node summary, and is shared by the footer, the worktree summary, the
 * status tool and the Director's failure wake - never a second authority.
 *
 * Pure and free of Pi/TUI imports so every caller can share one wording.
 */

import { classifyDirectorFailure } from "./director-failure.ts";
import type { DirectorMilestone, DirectorRun } from "./director-run.ts";
import {
  directorRecoveryAdmission,
  type DirectorRecoveryAdmission,
  type DirectorRecoveryVerb,
} from "./director-recovery-admission.ts";

export type DirectorAutoStopAction =
  | "retry"
  | "review"
  | "delegate-review"
  | "feedback";

export interface DirectorAutoStopView {
  ref: string;
  action: DirectorAutoStopAction;
  reason: string;
}

export interface DirectorRecoveryInput {
  /** The live Director child's phase, when one is bound. */
  childPhase?: string;
  /** The memory-only automatic-repetition stop, when one applies. */
  autoStop?: DirectorAutoStopView;
  /** Effective `reviewMode.maxRevisions`, when the caller knows it. */
  maxRevisions?: number;
  /** The active model is still the one that reported an exhausted quota. */
  quotaExhausted?: boolean;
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

/** The action the Director cannot perform itself; only the operator can. */
export type DirectorOperatorOnly =
  | "profile_switch"
  | "credentials"
  | "restart"
  | "git"
  | "final_approval";

export interface DirectorLegalAction {
  /** Tool or slash verb, e.g. `director_resume` or `/director retry`. */
  verb: string;
  /** One short line: what running it does to the row. */
  effect: string;
}

export interface DirectorSituationBudget {
  plannerAttempts: number;
  orchestratorAttempts: number;
  feedbackRounds: number;
  reviewAttempts: number;
  reviewRetries: number;
}

export interface DirectorSituationBrief {
  ref: string;
  status: string;
  phase: string;
  outcome: "failed" | "waiting" | "plan_ready" | "running";
  attemptId?: string;
  turnToken?: string;
  sessionId?: string;
  nodeId?: string;
  model?: string;
  childPhase?: string;
  failureKind?: string;
  reason?: string;
  providerError?: string;
  retryable?: boolean;
  requiresRestart?: boolean;
  operatorOnly?: DirectorOperatorOnly;
  budget: DirectorSituationBudget;
  legalActions: DirectorLegalAction[];
  nextExpected: string;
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

function clip(value: string | undefined, max: number): string | undefined {
  const text = String(value ?? "").trim();
  if (!text) return undefined;
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The recorded session a resume/reopen verb can target, newest first. */
export function directorRecoverySessionId(
  row: DirectorMilestone | undefined,
): string | undefined {
  if (!row) return undefined;
  const newest = row.attempts[row.attempts.length - 1];
  const newestId = newest?.attemptId;
  // The newest attempt is the authority. A pause/blocker names the target
  // only when it belongs to THAT attempt; stale mixed provenance never
  // selects an older node or session.
  if (
    row.pause?.sessionId !== undefined &&
    (newestId === undefined || row.pause.attemptId === newestId)
  ) {
    return row.pause.sessionId;
  }
  if (
    row.custodyBlocker?.phase === "released" &&
    (newestId === undefined || row.custodyBlocker.attemptId === newestId)
  ) {
    return row.custodyBlocker.childSessionId;
  }
  return newest?.sessionId;
}

function operatorVerb(action: DirectorAutoStopAction, ref?: string): string {
  if (action === "review") return "/director review";
  if (action === "delegate-review") {
    return ref === undefined
      ? "/director delegate-review <ref>"
      : `/director delegate-review ${ref}`;
  }
  return "/director retry";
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
  const sessionId = directorRecoverySessionId(next);
  if (BLOCKED_ROW_STATUSES.has(next.status)) {
    return {
      blocked: true,
      ref: next.ref,
      reason:
        next.notes?.trim() ||
        "the last attempt did not produce a terminal report",
      ...(resumable && sessionId !== undefined ? { sessionId } : {}),
      nextAction: stop
        ? operatorVerb(stop.action, next.ref)
        : resumable
          ? `/director resume${sessionId === undefined ? "" : ` ${sessionId}`}`
          : "/director retry",
    };
  }
  // A paused root with an in-progress row/TODO must explain the hold rather
  // than look idle: no automatic wake starts work while the run is paused.
  if (run.phase === "paused") {
    return {
      blocked: true,
      ref: next.ref,
      reason:
        next.pause?.reason?.trim() ||
        next.notes?.trim() ||
        `the run is paused while milestone ${next.ref} is ${next.status}`,
      ...(resumable && sessionId !== undefined ? { sessionId } : {}),
      nextAction: stop
        ? operatorVerb(stop.action, next.ref)
        : resumable
          ? `/director resume${sessionId === undefined ? "" : ` ${sessionId}`}`
          : "/director resume",
    };
  }
  if (stop) {
    const specific =
      next.review?.failure?.reason ??
      next.lastFailure?.reason ??
      next.notes?.trim();
    return {
      blocked: true,
      ref: next.ref,
      reason:
        specific && specific !== stop.reason
          ? `${specific.slice(0, 300)} (auto-stop: ${stop.reason.slice(0, 180)})`
          : stop.reason,
      nextAction: operatorVerb(stop.action, next.ref),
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

/**
 * The model/operator decision surface for one row, in the order a parent
 * should read it. `paused` is a hard precondition: only verbs that can run
 * while the run is paused are listed (resume clears it; skip/abort close it).
 */
export function directorLegalActions(
  row: DirectorMilestone,
  input: {
    paused: boolean;
    childPhase?: string;
    hasSession: boolean;
  } = { paused: false, hasSession: false },
): DirectorLegalAction[] {
  const out: DirectorLegalAction[] = [];
  const childReady = input.childPhase === "plan_ready";
  if (input.paused) {
    out.push({
      verb: "director_resume",
      effect: "continue the recorded child session; clears the pause",
    });
    out.push({ verb: "director_skip", effect: "close the row UNDONE" });
    out.push({ verb: "director_abort", effect: "interrupt the run" });
    return out;
  }
  if (row.status === "plan_ready") {
    if (row.reviewVerdict === "failed") {
      if (childReady) {
        out.push({
          verb: "director_delegate_review",
          effect: "re-review the exact plan in the retained Planner",
        });
      }
      out.push({
        verb: "director_retry",
        effect: "reset the row and start a fresh Planner",
      });
      if (childReady) {
        out.push({
          verb: "director_feedback",
          effect: "send review notes to the retained Planner",
        });
      }
      out.push({ verb: "director_skip", effect: "close the row UNDONE" });
      out.push({ verb: "director_abort", effect: "interrupt the run" });
      return out;
    }
    if (row.reviewVerdict === "rejected") {
      if (childReady) {
        out.push({
          verb: "director_feedback",
          effect: "send the review notes back to the Planner",
        });
      }
      out.push({ verb: "director_retry", effect: "start a fresh Planner" });
      return out;
    }
    out.push({ verb: "director_approve", effect: "approve the reviewed plan" });
    return out;
  }
  if (row.status === "failed" || row.status === "interrupted") {
    if (input.hasSession) {
      out.push({
        verb: "director_resume",
        effect: "continue the recorded session",
      });
    }
    out.push({ verb: "director_retry", effect: "reset the row" });
    out.push({ verb: "director_skip", effect: "close the row UNDONE" });
    out.push({ verb: "director_abort", effect: "interrupt the run" });
    return out;
  }
  if (row.status === "planner") {
    if (row.openQuestion !== undefined) {
      out.push({ verb: "director_answer", effect: "answer the open question" });
    }
    out.push({ verb: "director_steer", effect: "queue guidance for the child" });
    return out;
  }
  if (row.status === "approved" || row.status === "orchestrator") {
    out.push({ verb: "director_accept", effect: "accept the settled run" });
    out.push({ verb: "director_skip", effect: "close the row UNDONE" });
    return out;
  }
  out.push({ verb: "director_dispatch", effect: "start the next child" });
  return out;
}

/** Tool name for one admission verb. */
function admissionToolName(verb: DirectorRecoveryVerb): string {
  return `director_${verb.replace(/-/g, "_")}`;
}

/** One short effect line per admitted verb. */
const ADMISSION_EFFECTS: Record<DirectorRecoveryVerb, string> = {
  resume: "re-admit or continue the recorded child for this row",
  retry: "reset the row and start a fresh Planner",
  feedback: "send notes to the retained Planner",
  "delegate-review": "re-review the exact plan in the retained Planner",
  dispatch: "start the next child",
  approve: "approve the reviewed plan",
  skip: "close the row UNDONE",
  abort: "interrupt the run",
  review: "roadmap review only (never a child plan)",
};

/**
 * Merge the admission table over the legacy verb list: a refused verb is
 * removed and an admitted recovery verb is added first, so the brief can never
 * recommend a verb the table refuses nor hide one it admits.
 */
function mergeAdmissionActions(
  base: readonly DirectorLegalAction[],
  admission: DirectorRecoveryAdmission,
): DirectorLegalAction[] {
  const refused = new Set(
    admission.refused.map((entry) => admissionToolName(entry.verb)),
  );
  const admitted = admission.admitted.map((verb) => ({
    verb: admissionToolName(verb),
    effect: ADMISSION_EFFECTS[verb],
  }));
  const kept = base.filter(
    (action) =>
      !refused.has(action.verb) &&
      !admitted.some((candidate) => candidate.verb === action.verb),
  );
  return [...admitted, ...kept];
}

/**
 * One bounded parent-facing brief for the first unresolved row. The cause is
 * read from the row's durable records (last failure, review provenance, pause)
 * and, when the failure is nested, from the published node summary; nothing is
 * inferred from silence.
 */
export function situationBrief(
  run: DirectorRun,
  input: DirectorRecoveryInput = {},
): DirectorSituationBrief | undefined {
  const row = run.rows.find(
    (candidate) =>
      candidate.status !== "accepted" && candidate.status !== "skipped",
  );
  if (!row) return undefined;
  const stop =
    input.autoStop !== undefined && input.autoStop.ref === row.ref
      ? input.autoStop
      : undefined;
  const failure = row.review?.failure;
  const kind = failure?.kind ?? row.lastFailure?.kind ?? row.pause?.kind;
  const specificReason = clip(
    failure?.reason ?? row.lastFailure?.reason ?? row.pause?.reason,
    400,
  );
  const stopReason = clip(stop?.reason, 400);
  const reason =
    specificReason !== undefined &&
    stopReason !== undefined &&
    stopReason !== specificReason
      ? clip(`${specificReason} (auto-stop: ${stopReason})`, 400)
      : (specificReason ?? stopReason);
  const classification = classifyDirectorFailure({
    ...(reason === undefined ? {} : { message: reason }),
    ...(kind === undefined ? {} : { code: kind }),
  });
  const operatorOnly: DirectorOperatorOnly | undefined =
    classification.kind === "quota"
      ? "profile_switch"
      : classification.kind === "auth"
        ? "credentials"
        : classification.kind === "host_bundle_stale"
          ? "restart"
          : undefined;
  const sessionId = directorRecoverySessionId(row);
  const paused = run.phase === "paused";
  const baseActions = directorLegalActions(row, {
    paused,
    ...(input.childPhase === undefined
      ? {}
      : { childPhase: input.childPhase }),
    hasSession: sessionId !== undefined,
  });
  const recoveryRelevant =
    paused ||
    row.status === "plan_ready" ||
    row.status === "failed" ||
    row.status === "interrupted";
  const admission = directorRecoveryAdmission(run, row.ref, {
    ...(input.childPhase === undefined
      ? {}
      : { childPhase: input.childPhase }),
    ...(input.maxRevisions === undefined
      ? {}
      : { maxRevisions: input.maxRevisions }),
    ...(input.quotaExhausted === undefined
      ? {}
      : { quotaExhausted: input.quotaExhausted }),
    paused,
    hasSession: sessionId !== undefined,
    // The brief is model-facing, and it must not advertise a verb the
    // runtime refuses under the same facts (C07): unresolved custody fences
    // every successor writer and a model skip.
    actor: "model",
    custodyUnconfirmed:
      row.custodyBlocker !== undefined &&
      row.custodyBlocker.phase !== "released",
  });
  const legalActions = recoveryRelevant
    ? mergeAdmissionActions(baseActions, admission)
    : baseActions;
  const outcome: DirectorSituationBrief["outcome"] = paused
    ? "failed"
    : BLOCKED_ROW_STATUSES.has(row.status)
      ? "failed"
      : row.status === "plan_ready"
        ? "plan_ready"
        : row.openQuestion !== undefined
          ? "waiting"
          : "running";
  return {
    ref: row.ref,
    status: row.status,
    phase: run.phase,
    outcome,
    ...(row.currentAttemptId === undefined
      ? {}
      : { attemptId: row.currentAttemptId }),
    ...(row.currentTurnToken === undefined
      ? {}
      : { turnToken: row.currentTurnToken }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(row.pause?.nodeId === undefined && row.custodyBlocker?.nodeId === undefined
      ? {}
      : { nodeId: row.pause?.nodeId ?? row.custodyBlocker?.nodeId }),
    ...(row.review?.modelLabel === undefined
      ? {}
      : { model: row.review.modelLabel }),
    ...(input.childPhase === undefined ? {} : { childPhase: input.childPhase }),
    ...(kind === undefined ? {} : { failureKind: kind }),
    ...(reason === undefined ? {} : { reason }),
    ...(failure?.providerError === undefined
      ? {}
      : { providerError: clip(failure.providerError, 300) }),
    retryable: classification.retryable,
    requiresRestart: classification.requiresRestart,
    ...(operatorOnly === undefined ? {} : { operatorOnly }),
    budget: {
      plannerAttempts: row.plannerAttempts,
      orchestratorAttempts: row.orchestratorAttempts,
      feedbackRounds: row.feedbackRounds,
      reviewAttempts: row.reviewAttempts ?? 0,
      reviewRetries: row.reviewRetries ?? 0,
    },
    legalActions,
    nextExpected:
      outcome === "failed"
        ? "The Director's recovery verb, then a fresh child report."
        : outcome === "plan_ready"
          ? "The Director's approve, feedback or recovery verb."
          : outcome === "waiting"
            ? "The Director's answer to the open question."
            : "The child's next report.",
  };
}

/** Compact multi-line rendering shared by status, footer and the wake. */
export function renderSituationBrief(brief: DirectorSituationBrief): string {
  const lines: string[] = [];
  lines.push(
    `milestone ${brief.ref} · ${brief.status} · run ${brief.phase}${
      brief.childPhase === undefined ? "" : ` · child ${brief.childPhase}`
    }`,
  );
  if (brief.failureKind !== undefined || brief.reason !== undefined) {
    lines.push(
      `cause: ${brief.failureKind ?? "unknown"}${
        brief.reason === undefined ? "" : ` - ${brief.reason}`
      }`,
    );
  }
  if (brief.model !== undefined) lines.push(`model: ${brief.model}`);
  if (brief.sessionId !== undefined) lines.push(`session: ${brief.sessionId}`);
  if (brief.nodeId !== undefined) lines.push(`node: ${brief.nodeId}`);
  const budget = brief.budget;
  lines.push(
    `budget: planner ${budget.plannerAttempts} · orchestrator ${budget.orchestratorAttempts} · feedback ${budget.feedbackRounds} · review ${budget.reviewAttempts}/${budget.reviewRetries}`,
  );
  if (brief.operatorOnly !== undefined) {
    lines.push(
      `operator only: ${brief.operatorOnly}${
        brief.operatorOnly === "profile_switch"
          ? " - switch profile, then resume"
          : brief.operatorOnly === "credentials"
            ? " - fix credentials or switch profile"
            : brief.operatorOnly === "restart"
              ? " - restart Pi"
              : ""
      }`,
    );
  }
  if (brief.legalActions.length > 0) {
    lines.push(
      `actions: ${brief.legalActions.map((action) => action.verb).join(", ")}`,
    );
  }
  lines.push(`next: ${brief.nextExpected}`);
  return lines.join("\n");
}
