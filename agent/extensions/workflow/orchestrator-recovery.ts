/**
 * Workflow Extension — pure Orchestrator recovery/current-work selector.
 *
 * One selector answers "which owner/work is current, and what is the best
 * permitted recovery route?" from the durable run, exact attempt/report identity,
 * live child snapshot, contract, hold and budget facts. It never reads text
 * fields as proof of an attempt match and never mutates state.
 */

import {
  latestAttempt,
  runRow,
  type OrchestratorAttempt,
  type OrchestratorRun,
  type OrchestratorRunRow,
} from "./orchestrator-run.ts";
import {
  resolveRowRoundBudget,
  type RowRoundBudget,
} from "./orchestrator-admission.ts";
import {
  orchestratorChildOwned,
  type OrchestratorChildState,
} from "./orchestrator-child-controller.ts";
import { childContractKey } from "./orchestrator-child-contract.ts";

export type OrchestratorRecoveryKind =
  | "terminal"
  | "stopping"
  | "user_pause"
  | "wait_child"
  | "warm_paused"
  | "report_review"
  | "identity_mismatch"
  | "released_abort"
  | "released_failure"
  | "lost_owner"
  | "held_row"
  | "hold_only"
  | "budget_cap"
  | "dispatch"
  | "finished";

export interface OrchestratorRecoveryInput {
  run: OrchestratorRun;
  child?: Pick<
    OrchestratorChildState,
    | "phase"
    | "ref"
    | "attemptId"
    | "sessionId"
    | "contractKey"
    | "pausePending"
    | "todos"
  >;
  maxAttemptsPerRow: number;
  now?: number;
  /** True when a live controller object exists (not only a historical id). */
  liveController?: boolean;
  todo?: (ref: string) =>
    | { status?: string; completed?: boolean; cancelled?: boolean }
    | undefined;
}

export interface OrchestratorRecovery {
  kind: OrchestratorRecoveryKind;
  rowRef?: string;
  /** Latest recorded attempt id for the selected row. */
  attemptId?: string;
  /** Attempt id that actually owns the report text, when one matches. */
  reportAttemptId?: string;
  /** True only when the report text belongs to the exact latest attempt. */
  reportMatches: boolean;
  canWarmResume: boolean;
  canRetry: boolean;
  budget?: RowRoundBudget;
  remainingRounds?: number;
  reason?: string;
}

export function reportIdentityMatches(
  row: OrchestratorRunRow | undefined,
  attempt: OrchestratorAttempt | undefined = row
    ? latestAttempt(row)
    : undefined,
  runId?: string,
): boolean {
  if (!row || !attempt) return false;
  if (row.lastReport === undefined) return false;
  if (attempt.outcome !== "reported") return false;
  const identity = attempt.report;
  if (!identity) return false;
  if (identity.rowRef !== row.ref) return false;
  if (identity.attemptId !== attempt.attemptId) return false;
  if (runId !== undefined && identity.runId !== runId) return false;
  return true;
}

/** True only for a current completion report on the exact latest attempt. */
export function rowHasCurrentReport(row: OrchestratorRunRow): boolean {
  return reportIdentityMatches(row);
}

function settledByTodo(
  input: OrchestratorRecoveryInput,
  row: OrchestratorRunRow,
): boolean {
  const state = input.todo?.(row.ref);
  return state?.completed === true || state?.cancelled === true;
}

function rowClosed(
  input: OrchestratorRecoveryInput,
  row: OrchestratorRunRow,
): boolean {
  return Boolean(
    row.disposition ||
      row.acceptance.status === "accepted" ||
      row.hold ||
      settledByTodo(input, row),
  );
}

function earliestEligibleRow(
  input: OrchestratorRecoveryInput,
): OrchestratorRunRow | undefined {
  return input.run.rows.find((row) => !rowClosed(input, row));
}

function withBudget(
  input: OrchestratorRecoveryInput,
  row: OrchestratorRunRow | undefined,
): Pick<OrchestratorRecovery, "budget" | "remainingRounds"> {
  if (!row) return {};
  const budget = resolveRowRoundBudget(row, input.maxAttemptsPerRow);
  return {
    budget,
    remainingRounds: budget.unknown ? undefined : budget.remaining,
  };
}

/**
 * Resolve the current work once. Precedence:
 * terminal/stopping → user pause → exact live owner (running/paused/reported)
 * → released abort/failure/lost owner → current report → holds → cap → dispatch.
 */
export function selectOrchestratorRecovery(
  input: OrchestratorRecoveryInput,
): OrchestratorRecovery {
  const { run, child } = input;
  if (
    run.phase === "completed" ||
    run.phase === "cancelled" ||
    run.phase === "incomplete"
  ) {
    return {
      kind: "terminal",
      reportMatches: false,
      canWarmResume: false,
      canRetry: false,
      reason: `run ${run.phase}`,
    };
  }
  if (
    run.phase === "stopping" ||
    run.phaseUnsupported !== undefined ||
    (run.phase === "interrupted" &&
      run.stopIntent?.state === "reconciliation_required")
  ) {
    return {
      kind: "stopping",
      ...(run.currentRef ? { rowRef: run.currentRef } : {}),
      reportMatches: false,
      canWarmResume: false,
      canRetry: false,
      reason: run.phaseUnsupported !== undefined
        ? `unrecognized phase ${run.phaseUnsupported}`
        : `stop intent ${run.stopIntent?.intentId ?? "unknown"} unproven`,
    };
  }

  const owned = child && orchestratorChildOwned(child.phase) ? child : undefined;
  const childRef = owned?.ref;
  const childRow = childRef ? runRow(run, childRef) : undefined;
  const currentRow = childRow ??
    (run.currentRef ? runRow(run, run.currentRef) : undefined);
  const latest = currentRow ? latestAttempt(currentRow) : undefined;
  const budgetFields = withBudget(input, currentRow);

  if (run.userPause) {
    const pause = run.userPause;
    const contractChanged =
      owned?.phase === "paused" &&
      childRow !== undefined &&
      owned.contractKey !== undefined &&
      owned.contractKey !== childContractKey(childRow.contract);
    const canWarmResume =
      owned?.phase === "paused" &&
      owned.pausePending !== true &&
      childRow !== undefined &&
      !childRow.hold &&
      !rowClosed(input, childRow) &&
      !contractChanged &&
      (!owned.ref || owned.ref === childRow.ref);
    return {
      kind: "user_pause",
      ...(childRow?.ref ? { rowRef: childRow.ref } : {}),
      ...(latest?.attemptId ? { attemptId: latest.attemptId } : {}),
      reportMatches: childRow ? reportIdentityMatches(childRow, latest, run.runId) : false,
      canWarmResume,
      canRetry: !contractChanged && !childRow?.hold,
      ...budgetFields,
      reason: contractChanged
        ? "contract_changed"
        : owned?.phase === "running" || owned?.phase === "starting"
          ? "pause_settling"
          : owned?.phase === "settling"
            ? "report_settling"
            : pause.state,
    };
  }

  if (owned) {
    if (owned.phase === "paused") {
      const contractChanged =
        childRow !== undefined &&
        owned.contractKey !== undefined &&
        owned.contractKey !== childContractKey(childRow.contract);
      if (contractChanged) {
        return {
          kind: "identity_mismatch",
          ...(childRow?.ref ? { rowRef: childRow.ref } : {}),
          ...(latest?.attemptId ? { attemptId: latest.attemptId } : {}),
          reportMatches: false,
          canWarmResume: false,
          canRetry: true,
          ...budgetFields,
          reason: "contract_changed",
        };
      }
      return {
        kind: "warm_paused",
        ...(childRow?.ref ? { rowRef: childRow.ref } : {}),
        ...(owned.attemptId
          ? { attemptId: owned.attemptId }
          : latest?.attemptId
            ? { attemptId: latest.attemptId }
            : {}),
        reportMatches: childRow ? reportIdentityMatches(childRow, latest, run.runId) : false,
        canWarmResume: owned.pausePending !== true && Boolean(childRow) && !childRow?.hold,
        canRetry: true,
        ...budgetFields,
        ...(owned.pausePending ? { reason: "pause_settling" } : {}),
      };
    }
    if (owned.phase === "reported") {
      const matches =
        childRow !== undefined &&
        latest !== undefined &&
        latest.attemptId === owned.attemptId &&
        reportIdentityMatches(childRow, latest, run.runId);
      if (!matches) {
        return {
          kind: "identity_mismatch",
          ...(childRow?.ref ? { rowRef: childRow.ref } : {}),
          ...(owned.attemptId
            ? { attemptId: owned.attemptId }
            : latest?.attemptId
              ? { attemptId: latest.attemptId }
              : {}),
          ...(latest?.report?.attemptId
            ? { reportAttemptId: latest.report.attemptId }
            : {}),
          reportMatches: false,
          canWarmResume: false,
          canRetry: true,
          ...budgetFields,
          reason: "report_identity_mismatch",
        };
      }
      return {
        kind: "report_review",
        rowRef: childRow!.ref,
        attemptId: latest!.attemptId,
        reportAttemptId: latest!.attemptId,
        reportMatches: true,
        canWarmResume: true,
        canRetry: true,
        ...budgetFields,
      };
    }
    return {
      kind: "wait_child",
      ...(childRow?.ref ? { rowRef: childRow.ref } : owned.ref ? { rowRef: owned.ref } : {}),
      ...(owned.attemptId
        ? { attemptId: owned.attemptId }
        : latest?.attemptId
          ? { attemptId: latest.attemptId }
          : {}),
      reportMatches: false,
      canWarmResume: false,
      canRetry: false,
      ...budgetFields,
      reason: owned.pausePending ? `${owned.phase}:pause_pending` : owned.phase,
    };
  }

  // No live owner: classify the latest recorded attempt without trusting an
  // older `lastReport` text as belonging to it.
  if (currentRow && latest) {
    if (latest.outcome === "aborted") {
      return {
        kind: "released_abort",
        rowRef: currentRow.ref,
        attemptId: latest.attemptId,
        ...(latest.report?.attemptId ? { reportAttemptId: latest.report.attemptId } : {}),
        reportMatches: false,
        canWarmResume: false,
        canRetry: budgetFields.budget?.state === "ok",
        ...budgetFields,
        ...(run.blockedReason ? { reason: run.blockedReason } : {}),
      };
    }
    if (latest.outcome === "failed") {
      return {
        kind: "released_failure",
        rowRef: currentRow.ref,
        attemptId: latest.attemptId,
        ...(latest.report?.attemptId ? { reportAttemptId: latest.report.attemptId } : {}),
        reportMatches: false,
        canWarmResume: false,
        canRetry: budgetFields.budget?.state === "ok",
        ...budgetFields,
        ...(run.blockedReason ? { reason: run.blockedReason } : {}),
      };
    }
    if (latest.outcome === "running") {
      return {
        kind: "lost_owner",
        rowRef: currentRow.ref,
        attemptId: latest.attemptId,
        reportMatches: false,
        canWarmResume: false,
        canRetry: budgetFields.budget?.state === "ok",
        ...budgetFields,
        reason: "reload/interruption: latest attempt is running with no owning controller",
      };
    }
  }

  // A completion report is valid only when its exact attempt identity matches.
  if (currentRow && rowHasCurrentReport(currentRow)) {
    return {
      kind: "report_review",
      rowRef: currentRow.ref,
      attemptId: latest?.attemptId,
      reportAttemptId: latest?.report?.attemptId,
      reportMatches: true,
      canWarmResume: false,
      canRetry: budgetFields.budget?.state === "ok",
      ...budgetFields,
    };
  }
  const reportedOther = run.rows.find(
    (row) =>
      row.ref !== currentRow?.ref &&
      !row.disposition &&
      row.acceptance.status !== "accepted" &&
      rowHasCurrentReport(row),
  );
  if (reportedOther) {
    const rowLatest = latestAttempt(reportedOther);
    return {
      kind: "report_review",
      rowRef: reportedOther.ref,
      attemptId: rowLatest?.attemptId,
      reportAttemptId: rowLatest?.report?.attemptId,
      reportMatches: true,
      canWarmResume: false,
      canRetry: true,
      ...withBudget(input, reportedOther),
    };
  }
  if (
    currentRow?.lastReport !== undefined &&
    !rowHasCurrentReport(currentRow) &&
    latest !== undefined
  ) {
    return {
      kind: "identity_mismatch",
      rowRef: currentRow.ref,
      attemptId: latest.attemptId,
      ...(latest.report?.attemptId
        ? { reportAttemptId: latest.report.attemptId }
        : {}),
      reportMatches: false,
      canWarmResume: false,
      canRetry: budgetFields.budget?.state === "ok",
      ...budgetFields,
      reason: `latest attempt ${latest.attemptId} is ${latest.outcome} and does not own the displayed report`,
    };
  }

  if (currentRow?.hold) {
    return {
      kind: "held_row",
      rowRef: currentRow.ref,
      ...(latest?.attemptId ? { attemptId: latest.attemptId } : {}),
      reportMatches: false,
      canWarmResume: false,
      canRetry: false,
      ...budgetFields,
      reason: currentRow.hold.cause,
    };
  }
  const heldRows = run.rows.filter((row) => row.hold);
  const eligible = earliestEligibleRow(input);
  if (eligible) {
    const eBudget = withBudget(input, eligible);
    if (eBudget.budget?.state !== "ok") {
      return {
        kind: "budget_cap",
        rowRef: eligible.ref,
        ...(latestAttempt(eligible)?.attemptId
          ? { attemptId: latestAttempt(eligible)!.attemptId }
          : {}),
        reportMatches: false,
        canWarmResume: false,
        canRetry: false,
        ...eBudget,
      };
    }
    return {
      kind: "dispatch",
      rowRef: eligible.ref,
      reportMatches: false,
      canWarmResume: false,
      canRetry: true,
      ...eBudget,
    };
  }
  if (heldRows.length > 0) {
    return {
      kind: "hold_only",
      ...(heldRows[0]?.ref ? { rowRef: heldRows[0].ref } : {}),
      reportMatches: false,
      canWarmResume: false,
      canRetry: false,
      reason: heldRows.map((row) => `${row.ref}:${row.hold!.cause}`).join(","),
    };
  }
  return {
    kind: "finished",
    reportMatches: false,
    canWarmResume: false,
    canRetry: false,
  };
}
