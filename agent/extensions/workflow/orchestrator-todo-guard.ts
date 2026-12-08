/**
 * Workflow Extension — exclusive acceptance path for bound Orchestrator rows.
 *
 * A row that belongs to a live `OrchestratorRun` may not be completed or
 * rebound through the generic `workflow_todo` surface. This module holds the
 * pure rules so they can be tested without a host/SDK; `index.ts` applies them
 * to `done`, `toggle`, `update` and list-replacement paths. Ordinary
 * (non-orchestrator or unbound) TODO lists return `undefined` from every rule
 * and keep their existing behaviour.
 */

import { itemStatus, type TodoItem } from "./utils.ts";
import { latestAttempt, type OrchestratorRunRow } from "./orchestrator-run.ts";
import type { DirectorMilestone, DirectorRun } from "./director-run.ts";

/**
 * True only when the recorded acceptance covers the row's LATEST attempt and
 * report. An acceptance recorded before a retry/continue is stale and never
 * reopens the generic completion routes.
 */
export function rowAcceptanceCoversLatestAttempt(
  row: OrchestratorRunRow,
): boolean {
  if (row.acceptance.status !== "accepted") return false;
  if (row.acceptance.acceptedAt === undefined) return false;
  if (row.acceptance.acceptedRevision === undefined) return false;
  const latest = latestAttempt(row);
  if (latest) {
    return (
      row.acceptance.acceptedAttemptId === latest.attemptId &&
      latest.report?.revision === row.acceptance.acceptedRevision
    );
  }
  return (
    row.acceptance.legacy === true &&
    row.acceptance.acceptedAttemptId === undefined
  );
}

/** True when a generic TODO mutation may complete this bound row. */
export function boundRowMayBeCompleted(row: OrchestratorRunRow): boolean {
  return rowAcceptanceCoversLatestAttempt(row);
}

/**
 * Guidance shared by `done`/`toggle`/`update` refusals. It names the exact
 * identities the model needs, so it can retry acceptance rather than guessing.
 */
export function boundRowCompletionRefusalText(input: {
  action: string;
  row: OrchestratorRunRow;
  runId: string;
}): string {
  const latest = latestAttempt(input.row);
  return (
    `Row ${input.row.ref} belongs to the bound Orchestrator run and can only be completed through orchestrator_accept. ` +
    `Call orchestrator_accept with expectedRunId ${input.runId}, ` +
    `expectedAttemptId ${latest?.attemptId ?? "null"}, expectedRevision ${input.row.revision} ` +
    `(the ROW revision, not the TODO-list revision), and an evidence summary. ` +
    `workflow_todo ${input.action} cannot complete it; cancellation stays available for a genuine stop.`
  );
}

/**
 * Validate a wholesale `update` preview BEFORE it is applied.
 *
 * It refuses (a) removing/renumbering a bound row, (b) newly completing a bound
 * row without a current acceptance, and (c) changing a bound row's text or
 * stable id (which would replace the binding acceptance validated). It never
 * mutates the store.
 */
export function boundRunUpdateRefusal(input: {
  runId: string;
  rows: readonly OrchestratorRunRow[];
  currentItems: readonly TodoItem[];
  nextItems: readonly TodoItem[];
}): string | undefined {
  for (const row of input.rows) {
    const before = input.currentItems.find((item) => todoRefOf(item) === row.ref);
    if (!before) continue;
    const after = input.nextItems.find((item) => todoRefOf(item) === row.ref);
    if (!after) {
      return `Update refused: row ${row.ref} is bound to run ${input.runId} and cannot be removed or renumbered by workflow_todo. Finish or cancel the run first.`;
    }
    const beforeStatus = itemStatus(before);
    const afterStatus = itemStatus(after);
    if (
      beforeStatus !== "completed" &&
      afterStatus === "completed" &&
      !boundRowMayBeCompleted(row)
    ) {
      return `Update refused: row ${row.ref} is a bound Orchestrator row and closes only through orchestrator_accept (expectedRunId ${input.runId}, expectedRevision ${row.revision}). A completed status in the update cannot bypass acceptance.`;
    }
    if (
      after.text !== before.text ||
      (before.id !== undefined && after.id !== undefined && after.id !== before.id)
    ) {
      return `Update refused: row ${row.ref} is bound to the run; changing its text or stable id would replace the binding that acceptance validated. Use orchestrator_retry or cancel the run instead.`;
    }
  }
  return undefined;
}

function todoRefOf(item: TodoItem): string {
  return String(item.ref ?? item.step ?? "");
}

/** A bound list cannot be cleared/replaced: that would drop the run's binding. */
export function boundRunClearRefusal(runId: string): string {
  return (
    `Clear refused: run ${runId} is bound to this list. ` +
    "Finish each row through orchestrator_accept, or cancel the run, before clearing/replacing the list. " +
    "Ordinary non-orchestrator TODOs are unaffected."
  );
}

/**
 * `[DONE:ref]` prose tags are a completion route too. A bound row may only be
 * marked complete this way when the acceptance gate already covers its latest
 * attempt (in practice the acceptance commit did it).
 */
export function rowTagCompletionAllowed(
  row: OrchestratorRunRow,
  beforeStatus: string | undefined,
  afterStatus: string,
): boolean {
  if (beforeStatus === "completed" || afterStatus !== "completed") return true;
  return boundRowMayBeCompleted(row);
}

// ── Director milestone rows ──────────────────────────────────────────

/** A Director milestone closes only through director_accept/director_skip. */
export function directorMilestoneMayBeCompleted(
  milestone: DirectorMilestone,
): boolean {
  return milestone.status === "accepted" || milestone.status === "skipped";
}

export function directorCompletionRefusalText(input: {
  action: string;
  runId: string;
  milestone: DirectorMilestone;
}): string {
  return (
    `Milestone ${input.milestone.ref} belongs to the bound Director run and can only be closed through director_accept (accepted) or director_skip (undone). ` +
    `workflow_todo ${input.action} cannot complete it; call director_accept or director_skip for run ${input.runId}.`
  );
}

/** Refuse removing/renumbering/retexting or prematurely completing a bound row. */
export function directorUpdateRefusal(input: {
  runId: string;
  run: DirectorRun;
  currentItems: readonly TodoItem[];
  nextItems: readonly TodoItem[];
}): string | undefined {
  for (const milestone of input.run.rows) {
    const before = input.currentItems.find(
      (item) => todoRefOf(item) === milestone.ref,
    );
    if (!before) continue;
    const after = input.nextItems.find(
      (item) => todoRefOf(item) === milestone.ref,
    );
    if (!after) {
      return `Update refused: milestone ${milestone.ref} is bound to Director run ${input.runId} and cannot be removed or renumbered by workflow_todo. Finish or abort the run first.`;
    }
    const beforeStatus = itemStatus(before);
    const afterStatus = itemStatus(after);
    if (
      beforeStatus !== "completed" &&
      afterStatus === "completed" &&
      !directorMilestoneMayBeCompleted(milestone)
    ) {
      return `Update refused: milestone ${milestone.ref} is bound to Director run ${input.runId} and closes only through director_accept/director_skip. A completed status in the update cannot bypass that decision.`;
    }
    if (
      after.text !== before.text ||
      (before.id !== undefined &&
        after.id !== undefined &&
        after.id !== before.id)
    ) {
      return `Update refused: milestone ${milestone.ref} is bound to the Director run; changing its text or stable id would replace the binding that acceptance validated. Use director_retry/director_skip or abort the run instead.`;
    }
  }
  return undefined;
}

export function directorClearRefusal(runId: string): string {
  return (
    `Clear refused: Director run ${runId} is bound to this list. ` +
    "Finish each milestone through director_accept/director_skip, or abort the run, before clearing/replacing the list. " +
    "Ordinary non-Director TODOs are unaffected."
  );
}

/** `[DONE:ref]` prose tags cannot close a bound milestone either. */
export function directorTagCompletionAllowed(
  milestone: DirectorMilestone,
  beforeStatus: string | undefined,
  afterStatus: string,
): boolean {
  if (beforeStatus === "completed" || afterStatus !== "completed") return true;
  return directorMilestoneMayBeCompleted(milestone);
}
