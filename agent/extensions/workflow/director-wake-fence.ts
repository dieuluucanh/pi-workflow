/**
 * Workflow Extension — Director wake fence identity.
 *
 * A wake or an exhaustion callback is legal only for the EXACT decision it
 * was minted for. Presence of a handle, a message or a row with the same ref
 * is not evidence that the callback is current: a successor attempt, run,
 * branch or decision must never be paused, released or advanced by a stale
 * one.
 */

export interface DirectorWakeFence {
  ref: string;
  runId: string;
  attempt?: string;
  turn?: string;
  /** Stable identity of the exact decision this wake belongs to. */
  decisionId: string;
  rowStatus: string;
  epoch: number;
}

export interface DirectorWakeObservation {
  epoch: number;
  runId?: string;
  rowRef?: string;
  rowStatus?: string;
  attempt?: string;
  turn?: string;
  /** Recomputed from the CURRENT row/child state, never from the fence. */
  decisionId: string;
}

/**
 * True only when the observation still describes the fenced decision. Every
 * field must match: an omitted observation field never acts as a wildcard.
 */
export function directorWakeFenceMatches(
  fence: DirectorWakeFence,
  observation: DirectorWakeObservation,
): boolean {
  return (
    fence.epoch === observation.epoch &&
    fence.runId === observation.runId &&
    fence.ref === observation.rowRef &&
    fence.rowStatus === observation.rowStatus &&
    fence.attempt === observation.attempt &&
    fence.turn === observation.turn &&
    fence.decisionId === observation.decisionId
  );
}
