/**
 * Workflow Extension — Director stall recovery decision.
 *
 * A stalled child is not automatically accepted and its recovery is bounded:
 * at most one automatic retry per row, and only when the attempt left
 * forward progress (an accepted nested row). Everything else is a truthful
 * stop that names the operator verb. This module is the pure decision; the
 * caller owns custody, the ledger and the wake.
 *
 * Free of Pi/TUI imports so the matrix can be tested without a session.
 */

import type { DirectorChildSettlementRecord } from "./director-protocol.ts";

/**
 * Did the child's terminal record leave accepted nested work? This is the only
 * progress signal used by the recovery: the retained-run projection reports
 * `pendingWork` for the waiting shape, so it can never distinguish a stall.
 */
export function settlementHasAcceptedRows(
  record: DirectorChildSettlementRecord | undefined,
): boolean {
  if (record?.kind !== "report") return false;
  return (record.report.rows ?? []).some((row) => row.status === "accepted");
}

export interface DirectorStallDecisionInput {
  /** The attempt left at least one accepted nested row. */
  progress: boolean;
  /** This row already spent its one automatic recovery. */
  recovered: boolean;
  /** The stalled row is still the first unresolved row in the run. */
  firstUnresolved: boolean;
  /** Custody release was verified after the abort. */
  custodyReleased: boolean;
  /** The typed stall reason, used in the operator-facing text. */
  reason: string;
  /** Diagnostic detail when the custody release did not verify. */
  custodyText?: string;
}

export type DirectorStallDecision =
  | { action: "retry"; reason: string }
  | { action: "stop"; reason: string };

/**
 * Decide whether the runtime may recover automatically. A refusal is never
 * silent: every `stop` carries the reason the caller puts in the one wake.
 */
export function decideDirectorStall(
  input: DirectorStallDecisionInput,
): DirectorStallDecision {
  if (!input.custodyReleased) {
    return {
      action: "stop",
      reason: `${input.reason}; custody release is unverified${
        input.custodyText ? ` (${input.custodyText})` : ""
      }`,
    };
  }
  if (!input.firstUnresolved) {
    return {
      action: "stop",
      reason: `${input.reason}; this milestone is not the first unresolved row`,
    };
  }
  if (!input.progress) {
    return {
      action: "stop",
      reason: `${input.reason}; the attempt produced no accepted nested work`,
    };
  }
  if (input.recovered) {
    return {
      action: "stop",
      reason: `${input.reason}; the one automatic recovery for this row was already used`,
    };
  }
  return {
    action: "retry",
    reason: `${input.reason}; one automatic recovery is authorized because the attempt made accepted progress`,
  };
}
