/**
 * Workflow Extension - Director recovery admission table.
 *
 * One pure authority for "what may this layer do about this row right now".
 * The tool runtime, the slash verbs and the situation brief all read it, so no
 * handler keeps a private guard and no route is hardcoded in a refusal branch.
 * It never mutates a run and never invents a verdict.
 *
 * Budgets are the existing ones: the plan<>reviewer revision budget for
 * feedback and re-review, and the row attempt caps for Planner/Orchestrator
 * admissions. This table adds no cap of its own.
 */

import type { DirectorMilestone, DirectorRun } from "./director-run.ts";

export type DirectorRecoveryVerb =
  | "resume"
  | "retry"
  | "feedback"
  | "delegate-review"
  | "dispatch"
  | "approve"
  | "skip"
  | "abort"
  | "review";

export interface DirectorRecoveryRefusal {
  verb: DirectorRecoveryVerb;
  code: string;
  reason: string;
}

export interface DirectorRecoveryAdmission {
  ref: string;
  admitted: DirectorRecoveryVerb[];
  refused: DirectorRecoveryRefusal[];
}

export interface DirectorRecoveryAdmissionInput {
  /** Retained direct child phase, when one is bound. */
  childPhase?: string;
  /** Effective `reviewMode.maxRevisions`; omitted means unbounded. */
  maxRevisions?: number;
  /** The active model is still the one that reported an exhausted quota. */
  quotaExhausted?: boolean;
  /** The run itself is paused. */
  paused?: boolean;
  /** A recorded session/node id exists for the row. */
  hasSession?: boolean;
}

function rowOf(run: DirectorRun, ref: string): DirectorMilestone | undefined {
  return run.rows.find((candidate) => candidate.ref === ref);
}

/**
 * Admission for one row. Every verb is either admitted or refused with a code
 * and a reason; a caller must not widen one verb on its own.
 */
export function directorRecoveryAdmission(
  run: DirectorRun,
  ref: string,
  input: DirectorRecoveryAdmissionInput,
): DirectorRecoveryAdmission {
  const row = rowOf(run, ref);
  const admitted: DirectorRecoveryVerb[] = [];
  const refused: DirectorRecoveryRefusal[] = [];
  if (!row) {
    return {
      ref,
      admitted,
      refused: [
        { verb: "retry", code: "milestone_unknown", reason: `Milestone ${ref} does not exist.` },
      ],
    };
  }
  const childReady = input.childPhase === "plan_ready";
  // Roadmap review is never a child-plan recovery verb: no row state makes it
  // the legal action for a milestone.
  refused.push({
    verb: "review",
    code: "roadmap_only",
    reason: `director_review reviews the approved roadmap, never the child plan of milestone ${ref}; use resume or retry for this row.`,
  });
  const quota = input.quotaExhausted === true;
  const cap =
    input.maxRevisions === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.floor(input.maxRevisions));
  const reReviews = row.reviewRetries ?? 0;
  const chargeable = (verb: DirectorRecoveryVerb): void => {
    if (quota) {
      refused.push({
        verb,
        code: "operator_recovery_required",
        reason:
          "The provider quota for the active model is exhausted and the Director cannot switch profile. Ask the operator to run /profile, then resume.",
      });
      return;
    }
    admitted.push(verb);
  };

  if (input.paused === true) {
    // Only verbs that can actually run while paused: resume clears it, skip
    // and abort close it. Nothing else is offered.
    admitted.push("resume", "skip", "abort");
    for (const verb of ["retry", "feedback", "delegate-review", "dispatch", "approve"] as const) {
      refused.push({
        verb,
        code: "run_paused",
        reason: `The Director run is paused; ${verb} is fenced until resume (or skip/abort close it).`,
      });
    }
    return { ref, admitted, refused };
  }

  if (row.status === "plan_ready" && row.reviewVerdict === "failed") {
    if (reReviews < cap) chargeable("resume");
    else {
      refused.push({
        verb: "resume",
        code: "review_budget_spent",
        reason: `Milestone ${ref} already used ${reReviews}/${cap} re-review rounds; skip, abort or a fresh Planner remain.`,
      });
    }
    chargeable("retry");
    if (childReady) {
      chargeable("delegate-review");
      if (row.feedbackRounds < cap) chargeable("feedback");
      else {
        refused.push({
          verb: "feedback",
          code: "feedback_budget_spent",
          reason: `Milestone ${ref} used ${row.feedbackRounds}/${cap} feedback rounds.`,
        });
      }
    } else {
      refused.push({
        verb: "delegate-review",
        code: "no_retained_child",
        reason: `No retained Planner is bound for ${ref}; use director_resume to re-admit the Planner for the exact plan.`,
      });
      refused.push({
        verb: "feedback",
        code: "no_retained_child",
        reason: `No retained Planner is bound for ${ref}; use director_resume to re-admit the Planner for the exact plan.`,
      });
    }
    admitted.push("skip", "abort");
    refused.push({
      verb: "approve",
      code: "review_failed",
      reason: `Milestone ${ref} has a failed review; nothing is dispatched until a review approves the exact plan.`,
    });
    refused.push({
      verb: "dispatch",
      code: "not_pending",
      reason: `Milestone ${ref} is plan_ready; use resume (re-review) or approve when the verdict allows it.`,
    });
    return { ref, admitted, refused };
  }

  if (row.status === "plan_ready" || row.status === "approved") {
    if (row.reviewVerdict === "approved" || row.reviewVerdict === "off") {
      admitted.push("approve");
    } else {
      refused.push({
        verb: "approve",
        code: "review_missing",
        reason: `Milestone ${ref} has review ${row.reviewVerdict ?? "missing"}, not an executable approval.`,
      });
      chargeable("retry");
    }
    admitted.push("skip", "abort");
    return { ref, admitted, refused };
  }

  if (row.status === "pending") {
    admitted.push("dispatch", "skip", "abort");
    return { ref, admitted, refused };
  }

  if (row.status === "planner" || row.status === "orchestrator") {
    if (input.hasSession === true) admitted.push("resume");
    else {
      refused.push({
        verb: "resume",
        code: "no_recorded_session",
        reason: `Milestone ${ref} has no recorded child session to resume; retry starts a fresh one.`,
      });
    }
    admitted.push("retry", "skip", "abort");
    return { ref, admitted, refused };
  }

  if (row.status === "failed" || row.status === "interrupted") {
    if (input.hasSession === true) admitted.push("resume");
    else {
      refused.push({
        verb: "resume",
        code: "no_recorded_session",
        reason: `Milestone ${ref} has no recorded child session to resume; retry starts a fresh one.`,
      });
    }
    admitted.push("retry", "skip", "abort");
    return { ref, admitted, refused };
  }

  // accepted / skipped: no recovery verb.
  refused.push({
    verb: "retry",
    code: "row_closed",
    reason: `Milestone ${ref} is ${row.status}; only a later milestone can run.`,
  });
  return { ref, admitted, refused };
}
