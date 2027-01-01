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
  /** Custody drain is unconfirmed: no verb may start a successor writer. */
  custodyUnconfirmed?: boolean;
  /** Who is asking. The model never gains operator-only authority. */
  actor?: "model" | "operator" | "host";
  /** Bound coordination engine; Supervisor keeps delegate-review fenced. */
  engine?: "legacy" | "supervisor";
}

/** Every verb the table must classify; missing is never admission. */
export const DIRECTOR_RECOVERY_VERBS: readonly DirectorRecoveryVerb[] = [
  "resume",
  "retry",
  "feedback",
  "delegate-review",
  "dispatch",
  "approve",
  "skip",
  "abort",
  "review",
] as const;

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
  const decision = decideDirectorRecoveryAdmission(run, ref, input);
  // TOTality: classify every verb exactly once. A verb the table forgot is a
  // typed refusal, never an implicit admission.
  const admitted = [...new Set(decision.admitted)];
  const refused = [...decision.refused];
  for (const verb of DIRECTOR_RECOVERY_VERBS) {
    if (admitted.includes(verb)) continue;
    if (refused.some((entry) => entry.verb === verb)) continue;
    refused.push({
      verb,
      code: "not_admitted",
      reason: `No current admission rule admits ${verb} for milestone ${ref}; it is refused by default.`,
    });
  }
  // A verb can never be both admitted and refused.
  const admittedFinal = admitted.filter(
    (verb) => !refused.some((entry) => entry.verb === verb),
  );
  for (const verb of admitted) {
    if (admittedFinal.includes(verb)) continue;
    // The refusal wins; never advertise a contradictory action.
  }
  return { ref, admitted: admittedFinal, refused };
}

function decideDirectorRecoveryAdmission(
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
  // Actor authority is consumed, not decorative: an unspecified actor gets no
  // verb, and a skip under unresolved custody is operator-only.
  const actor = input.actor;
  if (actor !== "model" && actor !== "operator" && actor !== "host") {
    return {
      ref,
      admitted: [],
      refused: DIRECTOR_RECOVERY_VERBS.map((verb) => ({
        verb,
        code: "actor_required",
        reason: `No explicit actor was supplied for ${verb} on milestone ${ref}; authority is never assumed.`,
      })),
    };
  }
  // Custody is a precondition, not a verb: no successor writer or closure may
  // run while a drain is unconfirmed. Requesting a stop (abort) stays
  // available; a skip is an explicit operator decision only.
  const custody = input.custodyUnconfirmed === true;
  const custodyRefuses = (verb: DirectorRecoveryVerb): boolean => {
    if (!custody) return false;
    if (verb === "abort") return false;
    if (verb === "skip") return actor !== "operator";
    return true;
  };
  const custodyRefusalText = (verb: DirectorRecoveryVerb): DirectorRecoveryRefusal => ({
    verb,
    code: "custody_unconfirmed",
    reason: `Custody for milestone ${ref} is unconfirmed; drain or record a verified release before ${verb}.`,
  });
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
    if (custodyRefuses(verb)) {
      refused.push(custodyRefusalText(verb));
      return;
    }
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
    // and abort close it. Resume is still subject to quota/custody.
    chargeable("resume");
    for (const verb of ["skip", "abort"] as const) {
      if (custodyRefuses(verb)) refused.push(custodyRefusalText(verb));
      else admitted.push(verb);
    }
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
      if (reReviews >= cap) {
        refused.push({
          verb: "delegate-review",
          code: "review_budget_spent",
          reason: `Milestone ${ref} already used ${reReviews}/${cap} re-review rounds; use director_retry for a fresh Planner, director_skip or director_abort.`,
        });
      } else if (input.engine === "supervisor") {
        refused.push({
          verb: "delegate-review",
          code: "supervisor_lifecycle_unavailable",
          reason: `The Supervisor engine does not expose delegate-review; use director_resume to re-review the exact plan through the Supervisor-owned transition, or director_retry for a fresh Planner.`,
        });
      } else {
        chargeable("delegate-review");
      }
      if (row.feedbackRounds < cap) chargeable("feedback");
      else {
        refused.push({
          verb: "feedback",
          code: "feedback_budget_spent",
          reason: `Milestone ${ref} used ${row.feedbackRounds}/${cap} feedback rounds; use director_resume for the exact plan, director_retry or director_skip.`,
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
      reason: `Milestone ${ref} has a failed review; nothing is dispatched until a review approves the exact plan. Use director_resume (exact-plan re-review), director_retry (fresh Planner), or director_skip.`,
    });
    refused.push({
      verb: "dispatch",
      code: "not_pending",
      reason: `Milestone ${ref} is plan_ready; use resume (re-review) or approve when the verdict allows it.`,
    });
    return { ref, admitted, refused };
  }

  if (row.status === "plan_ready" && row.reviewVerdict === "rejected") {
    // A genuine content rejection needs bounded content feedback to the
    // correct retained Planner, or a fresh Planner retry. It is never an
    // infrastructure re-review and never an executable approval.
    chargeable("retry");
    if (childReady) {
      if (row.feedbackRounds < cap) chargeable("feedback");
      else {
        refused.push({
          verb: "feedback",
          code: "feedback_budget_spent",
          reason: `Milestone ${ref} used ${row.feedbackRounds}/${cap} feedback rounds; use director_retry for a fresh Planner, director_skip or director_abort.`,
        });
      }
      refused.push({
        verb: "delegate-review",
        code: "review_rejected",
        reason: `Milestone ${ref} was rejected for content changes; use director_feedback for the retained Planner or director_retry for a fresh Planner.`,
      });
    } else {
      refused.push({
        verb: "feedback",
        code: "no_retained_child",
        reason: `No retained Planner is bound for ${ref}; use director_retry for a fresh Planner or director_skip.`,
      });
      refused.push({
        verb: "delegate-review",
        code: "review_rejected",
        reason: `Milestone ${ref} was rejected for content changes; use director_feedback for the retained Planner or director_retry for a fresh Planner.`,
      });
    }
    if (reReviews < cap) chargeable("resume");
    else {
      refused.push({
        verb: "resume",
        code: "review_budget_spent",
        reason: `Milestone ${ref} already used ${reReviews}/${cap} re-review rounds; skip, abort or a fresh Planner remain.`,
      });
    }
    admitted.push("skip", "abort");
    refused.push({
      verb: "approve",
      code: "review_rejected",
      reason: `Milestone ${ref} has review changes; nothing is dispatched. Use director_feedback (retained Planner) or director_retry.`,
    });
    refused.push({
      verb: "dispatch",
      code: "not_pending",
      reason: `Milestone ${ref} is plan_ready; use feedback, retry or skip.`,
    });
    return { ref, admitted, refused };
  }

  if (row.status === "plan_ready" || row.status === "approved") {
    if (row.reviewVerdict === "approved" || row.reviewVerdict === "off") {
      chargeable("approve");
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
    if (custodyRefuses("dispatch")) {
      refused.push(custodyRefusalText("dispatch"));
    } else {
      admitted.push("dispatch");
    }
    for (const verb of ["skip", "abort"] as const) {
      if (custodyRefuses(verb)) refused.push(custodyRefusalText(verb));
      else admitted.push(verb);
    }
    return { ref, admitted, refused };
  }

  if (row.status === "planner" || row.status === "orchestrator") {
    if (input.hasSession === true) chargeable("resume");
    else {
      refused.push({
        verb: "resume",
        code: "no_recorded_session",
        reason: `Milestone ${ref} has no recorded child session to resume; retry starts a fresh one.`,
      });
    }
    refused.push({
      verb: "dispatch",
      code: "state",
      reason: `Milestone ${ref} is ${row.status}; it is not dispatchable. Use director_retry or director_status.`,
    });
    chargeable("retry");
    for (const verb of ["skip", "abort"] as const) {
      if (custodyRefuses(verb)) refused.push(custodyRefusalText(verb));
      else admitted.push(verb);
    }
    return { ref, admitted, refused };
  }

  if (row.status === "failed" || row.status === "interrupted") {
    if (input.hasSession === true) chargeable("resume");
    else {
      refused.push({
        verb: "resume",
        code: "no_recorded_session",
        reason: `Milestone ${ref} has no recorded child session to resume; retry starts a fresh one.`,
      });
    }
    refused.push({
      verb: "dispatch",
      code: "retry_required",
      reason: `Milestone ${ref} is ${row.status}; director_dispatch no longer resets it implicitly. Use director_retry (or the operator's /director retry) to reset it under the normal preflight, or /director skip to close it UNDONE.`,
    });
    chargeable("retry");
    for (const verb of ["skip", "abort"] as const) {
      if (custodyRefuses(verb)) refused.push(custodyRefusalText(verb));
      else admitted.push(verb);
    }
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
