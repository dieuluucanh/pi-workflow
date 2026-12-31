/**
 * Workflow Extension — host-driven Director progression.
 *
 * The Supervisor record is the only authority for what may happen next. This
 * pure decision replaces model-driven mechanical verbs: when nothing owns the
 * run, the host reads the record and admits the next operation itself. It
 * never invents authorization: a hold, a pending decision, an active
 * operation, a terminal phase or a non-pending row all stop progression.
 */

import {
  directorEvaluationOwnsRun,
  directorEvaluationResultMatchesRun,
  type DirectorSupervisorRecord,
} from "./director-supervisor.ts";
import type { DirectorMilestone } from "./director-run.ts";
import { validateProductEvaluationForRun } from "./product-evidence.ts";

export type DirectorProgression =
  | { kind: "none"; reason: string }
  | { kind: "blocked"; reason: string }
  | { kind: "admit_planner"; ref: string }
  | { kind: "admit_orchestrator"; ref: string }
  | { kind: "await_human_gate"; ref: string }
  | { kind: "request_plan_decision"; ref: string }
  | { kind: "request_result_decision"; ref: string }
  | { kind: "evaluate_project" }
  | { kind: "finalize"; outcome: "complete" | "incomplete" };

/** The first milestone that is neither accepted nor skipped. */
export function firstUnresolvedMilestone(
  record: DirectorSupervisorRecord,
): DirectorMilestone | undefined {
  return record.run.rows.find(
    (row) => row.status !== "accepted" && row.status !== "skipped",
  );
}

export function nextDirectorProgression(
  record: DirectorSupervisorRecord,
): DirectorProgression {
  const phase = record.run.phase;
  if (
    phase === "complete" ||
    phase === "incomplete" ||
    phase === "interrupted" ||
    // A pause is not a drain and not an invitation to admit new work.
    phase === "paused"
  ) {
    return { kind: "none", reason: `the run is ${phase}` };
  }
  if (directorEvaluationOwnsRun(record)) {
    return {
      kind: "none",
      reason: `evaluation ${record.evaluation?.batchId ?? "unknown"} is ${record.evaluation?.state}`,
    };
  }
  if (
    record.evaluation &&
    (record.evaluation.state === "failed" || record.evaluation.state === "cancelled")
  ) {
    // Failed and aborted batches are durable recovery states, not permission
    // to silently launch a replacement. Paused batches may resume only at an
    // idle settled checkpoint after the run phase is explicitly lifted.
    return {
      kind: "none",
      reason: `evaluation ${record.evaluation.batchId} is ${record.evaluation.state}; reconciliation is required`,
    };
  }
  if (record.activeOperation) {
    return {
      kind: "none",
      reason: `operation ${record.activeOperation.key.operationId} is active`,
    };
  }
  if (record.pendingDecision) {
    return {
      kind: "none",
      reason: `decision ${record.pendingDecision.id} is pending`,
    };
  }
  if (record.hold) {
    return { kind: "none", reason: `progression is held by ${record.hold.kind}` };
  }
  const row = firstUnresolvedMilestone(record);
  if (!row) {
    // An empty roster is never a successful run: the approved milestones were
    // not bound (an older preview record or a lost binding). It is a typed
    // blocker the host surfaces, not an idle state and not `complete`.
    if (record.run.rows.length === 0) {
      return { kind: "blocked", reason: "no milestone roster is bound" };
    }
    if (record.evaluation?.state === "paused") {
      // The pause was lifted explicitly; a new generation is required because
      // the old generation was invalidated before worker cancellation.
      return { kind: "evaluate_project" };
    }
    // Every milestone is settled but the run was never finalized (for example
    // a restored record whose last closure was not persisted as terminal).
    // Finalization is explicit, and its outcome is derived from the ledger:
    // any skipped milestone makes the run incomplete, never complete.
    const allAccepted = record.run.rows.every(
      (entry) => entry.status === "accepted",
    );
    if (!allAccepted) return { kind: "finalize", outcome: "incomplete" };
    // Integrated evaluation is a durable stage before successful delivery:
    // accepted local milestones alone never establish the product. Runs with
    // explicitly declared goal criteria (or a recorded evaluation stage) must
    // complete a fresh integrated evaluation first.
    const needsEvaluation =
      record.run.projectEvaluation !== undefined ||
      record.run.project?.productBrief !== undefined ||
      (record.run.project?.goal.successCriteria?.length ?? 0) > 0;
    if (needsEvaluation) {
      const evaluation = record.run.projectEvaluation;
      const batch = record.evaluation;
      if (evaluation?.state === "complete") {
        // A complete flag is not enough after restore: product bindings and,
        // when a batch owns this evaluation, its exact identity must match.
        if (!validateProductEvaluationForRun(record.run, evaluation).ok) {
          return { kind: "evaluate_project" };
        }
        if (
          batch &&
          !directorEvaluationResultMatchesRun(record.run, batch, evaluation)
        ) {
          return { kind: "evaluate_project" };
        }
        if (record.run.project?.productBrief && !batch) {
          return { kind: "evaluate_project" };
        }
        return { kind: "finalize", outcome: "complete" };
      }
      return { kind: "evaluate_project" };
    }
    return { kind: "finalize", outcome: "complete" };
  }

  if (row.status === "pending") {
    return { kind: "admit_planner", ref: row.ref };
  }
  if (row.status === "plan_ready" || row.status === "approved") {
    if (row.reviewVerdict === "approved" || row.reviewVerdict === "off") {
      // A per-milestone human gate is a HUMAN decision: the host presents it
      // and waits. With the roadmap gate the human already approved the whole
      // roadmap, so the host admits the Orchestrator itself.
      return record.run.gate === "milestone"
        ? { kind: "await_human_gate", ref: row.ref }
        : { kind: "admit_orchestrator", ref: row.ref };
    }
    return { kind: "request_plan_decision", ref: row.ref };
  }
  if (row.status === "failed" || row.status === "interrupted") {
    return { kind: "request_result_decision", ref: row.ref };
  }
  if (row.status === "orchestrator") {
    // The native child turn is over (no active operation owns it). A settled
    // Orchestrator row owes a semantic result assessment before anything can
    // close or succeed it: a model turn ending is not native completion, and
    // a dropped outer settle/wake must still reconcile to exactly one.
    const receipt = row.nativeReceipt;
    if (receipt !== undefined) {
      return { kind: "request_result_decision", ref: row.ref };
    }
    return {
      kind: "blocked",
      reason: `milestone ${row.ref} is orchestrated but has no recorded native receipt`,
    };
  }
  // A live Planner/Orchestrator row is owned by its operation; anything else
  // is not a mechanical step.
  return { kind: "none", reason: `milestone ${row.ref} is ${row.status}` };
}
