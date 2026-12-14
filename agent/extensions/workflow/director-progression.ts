/**
 * Workflow Extension — host-driven Director progression.
 *
 * The Supervisor record is the only authority for what may happen next. This
 * pure decision replaces model-driven mechanical verbs: when nothing owns the
 * run, the host reads the record and admits the next operation itself. It
 * never invents authorization: a hold, a pending decision, an active
 * operation, a terminal phase or a non-pending row all stop progression.
 */

import type { DirectorSupervisorRecord } from "./director-supervisor.ts";
import type { DirectorMilestone } from "./director-run.ts";

export type DirectorProgression =
  | { kind: "none"; reason: string }
  | { kind: "admit_planner"; ref: string }
  | { kind: "admit_orchestrator"; ref: string }
  | { kind: "await_human_gate"; ref: string }
  | { kind: "request_plan_decision"; ref: string }
  | { kind: "request_result_decision"; ref: string }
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
    phase === "interrupted"
  ) {
    return { kind: "none", reason: `the run is ${phase}` };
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
    // Every milestone is settled but the run was never finalized (for example
    // a restored record whose last closure was not persisted as terminal).
    // Finalization is explicit, and its outcome is derived from the ledger:
    // any skipped milestone makes the run incomplete, never complete.
    const outcome = record.run.rows.every((entry) => entry.status === "accepted")
      ? "complete"
      : "incomplete";
    return { kind: "finalize", outcome };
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
  // A live Planner/Orchestrator row is owned by its operation; anything else
  // is not a mechanical step.
  return { kind: "none", reason: `milestone ${row.ref} is ${row.status}` };
}
