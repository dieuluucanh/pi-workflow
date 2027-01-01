/**
 * Workflow Extension — read-only Orchestrator status/detail projection.
 *
 * The parent model cannot see the run record directly, so this module is the
 * ONE place that turns the authoritative persisted state into text:
 *
 *   - `formatOrchestratorStatus` is the default, bounded status. It shows the
 *     per-row work-round count against the SHARED cap, the last attempt kind,
 *     the last report's classification, the run/attempt identity and row
 *     revision needed for acceptance, recomputed instruction/kickoff delivery
 *     sizes, remaining acceptance items, elapsed time, the retained child's
 *     real expiry and the next allowed action.
 *   - `formatOrchestratorStatusDetail` retrieves the ACTUAL retained evidence
 *     of one row/attempt (baseline, delta, commands, mutations, skipped checks,
 *     checklist and coverage/retention counts) with explicit validation and
 *     pagination. It never falls back to another row and never mutates state.
 *   - `selectNextAction` owns the next-action precedence so status text and
 *     operator copy cannot drift into an unsupported action.
 *
 * Everything here is pure apart from `Date` formatting: the clock, the child
 * snapshot, the TODO lookup and the delivery measurements are injected. That
 * keeps the read-only guarantee testable (a status call changes nothing) and
 * lets tests pin every phase/action combination without an SDK.
 *
 * The state predicates come from the child controller and the budget helpers
 * from the admission authority, so this module never re-derives "owned",
 * "reported" or "used/max" with a different rule than dispatch/accept.
 */

import { formatElapsed } from "./child-stats.ts";
import {
  ATTEMPT_CAP_AUDIT_HINT,
  describeRoundHistory,
  resolveRowRoundBudget,
  type RowRoundBudget,
} from "./orchestrator-admission.ts";
import {
  evaluateAcceptanceCriteria,
  evaluateRowAcceptanceFromEvidence,
  type AcceptanceEvaluation,
} from "./orchestrator-accept.ts";
import {
  classifyOrchestratorRun,
  isTerminalRunPhase,
  latestAttempt,
  runRow,
  type OrchestratorAttempt,
  type OrchestratorRun,
  type OrchestratorRunRow,
} from "./orchestrator-run.ts";
import {
  orchestratorChildReported,
  type OrchestratorChildState,
} from "./orchestrator-child-controller.ts";
import { MAX_KICKOFF_CHARS } from "./orchestrator-child-contract.ts";
import { childContractKey } from "./orchestrator-child-contract.ts";
import type { OrchestratorAttemptEvidence } from "./orchestrator-evidence.ts";
import { summarizeChildTodos } from "./orchestrator-report.ts";
import {
  rowHasCurrentReport,
  selectOrchestratorRecovery,
} from "./orchestrator-recovery.ts";

/** The default status stays readable; every line below is additionally bounded. */
export const STATUS_MAX_CHARS = 12_000;
/** Detail is paged on purpose; a caller can always ask for the next page. */
export const STATUS_DETAIL_DEFAULT_PAGE_SIZE = 20;
export const STATUS_DETAIL_MAX_PAGE_SIZE = 50;
export const STATUS_DETAIL_MAX_PAGE = 10_000;
export const STATUS_DETAIL_MAX_CHARS = 12_000;

/**
 * A recomputed delivery measurement for one attempt. The authoritative kickoff
 * builder refuses overflow instead of truncating, so a recorded attempt was
 * delivered exactly as assembled. A continue round's repair text is not
 * persisted, so its recomputation is a lower bound and `exact` is false.
 */
export interface AttemptDeliveryProjection {
  instructionChars: number;
  kickoffChars?: number;
  exact: boolean;
  note?: string;
}

export interface StatusTodoState {
  status: string;
  completed: boolean;
  cancelled: boolean;
}

export type StatusTodoLookup = (ref: string) => StatusTodoState | undefined;

export interface OrchestratorStatusInput {
  run: OrchestratorRun;
  child?: OrchestratorChildState;
  maxAttemptsPerRow: number;
  /** Injected clock: status must be deterministic and read-only. */
  now: number;
  todo?: StatusTodoLookup;
  delivery?: Readonly<Record<string, AttemptDeliveryProjection>>;
  maxChars?: number;
}

export type OrchestratorNextActionKind =
  | "wait"
  | "operator_resume"
  | "continue"
  | "retry"
  | "accept"
  | "escalate"
  | "dispatch"
  | "finished";

export interface OrchestratorNextAction {
  kind: OrchestratorNextActionKind;
  rowRef?: string;
  text: string;
}

const ACCEPTED = "accepted" as const;

function oneLine(value: unknown, max = 400): string {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function firstLine(value: string): string {
  const line = value.split(/\r?\n/).find((candidate) => candidate.trim()) ?? value;
  return oneLine(line, 160);
}

function iso(at: number | undefined): string {
  return at === undefined || !Number.isFinite(at)
    ? "unknown"
    : new Date(at).toISOString();
}

function formatSeconds(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "unknown";
  return `${Math.max(0, Math.round(ms / 1_000))}s`;
}

function budgetOf(
  row: OrchestratorRunRow,
  maxAttemptsPerRow: number,
): RowRoundBudget {
  return resolveRowRoundBudget(row, maxAttemptsPerRow);
}

function evaluationOf(row: OrchestratorRunRow): AcceptanceEvaluation {
  return evaluateRowAcceptanceFromEvidence(row);
}

function describeEvaluationRemaining(
  row: OrchestratorRunRow,
  evaluation: AcceptanceEvaluation,
): string {
  if (!evaluation.report.checklistConfigured) {
    return evaluation.report.status === "review_required"
      ? "no machine checklist is configured; this is a whole-row PARENT review — decide from the report/evidence and accept with evidenceSummary (no routine user approval)"
      : "no machine checklist is configured and the attempt evidence is incomplete; repair the row or report the blocker";
  }
  if (evaluation.reviewRequired) {
    return `machine checks are satisfied; ${evaluation.reviewPending.length} review-only ${
      evaluation.reviewPending.length === 1 ? "criterion needs" : "criteria need"
    } the parent's own rationale: ${evaluation.reviewPending
      .map((item) => `\`${item.id}\``)
      .join(", ")}`;
  }
  const open = evaluation.itemResults.filter(
    (result) => result.state !== "satisfied",
  );
  if (open.length === 0) {
    return `every acceptance item is satisfied by this attempt's evidence; accept with evidence instead of another round (stored row acceptance status ${row.acceptance.status})`;
  }
  const named = open
    .slice(0, 5)
    .map(
      (result) =>
        `${result.item.id || "item"}: ${oneLine(
          result.reason ?? result.item.text,
          120,
        )}`,
    );
  const extra =
    open.length > named.length ? ` (+${open.length - named.length} more)` : "";
  return `${open.length} of ${evaluation.items.length} acceptance items are not satisfied on this attempt's evidence — ${named.join("; ")}${extra}`;
}

function reportUnreviewed(row: OrchestratorRunRow): boolean {
  return (
    row.acceptance.status !== ACCEPTED &&
    (rowHasCurrentReport(row) ||
      (row.attemptsUnknown === true &&
        row.attempts.length === 0 &&
        row.lastReport !== undefined))
  );
}

function currentOwnerLabel(
  run: OrchestratorRun,
  child: OrchestratorChildState | undefined,
): string {
  if (
    child &&
    child.phase !== "idle" &&
    child.phase !== "disposed"
  ) {
    return `Builder ${child.phase} row ${child.ref ?? "?"}`;
  }
  return run.currentRef ? `parent (row ${run.currentRef})` : "parent";
}

/** The one-line classification of the latest retained report. */
export function describeReportClassification(row: OrchestratorRunRow): string {
  const evaluation = evaluationOf(row);
  const report = evaluation.report;
  const verdict =
    report.status === "evaluated"
      ? "evaluated"
      : report.status === "review_required"
        ? "parent review required"
        : "NOT evaluated";
  const checks = report.checklistConfigured
    ? `checklist ${report.satisfied} satisfied/${report.waived} waived/${report.pending} pending`
    : "no checklist configured";
  const commands = `commands ${report.commandsPassed} passed, ${report.commandsFailed} failed, ${report.commandsUnknown} unknown`;
  const skipped = `skipped ${report.skipped} (${report.policySkipped} policy)`;
  const coverage = `coverage ${report.coverageComplete ? "complete" : "INCOMPLETE"}`;
  const reasons = evaluation.reasons.slice(0, 2).map((reason) => oneLine(reason, 120));
  return `${verdict}; ${checks}; ${commands}; ${skipped}; ${coverage}${
    reasons.length > 0 ? ` — ${reasons.join("; ")}` : ""
  }`;
}

function describeDelivery(
  attempt: OrchestratorAttempt,
  delivery: AttemptDeliveryProjection | undefined,
): string {
  const instructionChars = delivery?.instructionChars ?? attempt.instruction.length;
  const instruction = `instruction ${instructionChars} chars`;
  if (!delivery || delivery.kickoffChars === undefined) {
    return `${instruction} · assembled kickoff length unavailable${
      delivery?.note ? ` (${oneLine(delivery.note, 180)})` : ""
    } · delivery is never truncated (an oversized assembly is refused)`;
  }
  const bound = delivery.exact ? "=" : "≥";
  const assembled = `assembled kickoff ${bound}${delivery.kickoffChars}/${MAX_KICKOFF_CHARS} chars`;
  const note = delivery.exact
    ? "exact at admission (overflow refuses; never truncated)"
    : oneLine(
        delivery.note ??
          "recomputed; the delivered text was at least this long",
        180,
      );
  return `${instruction} · ${assembled} · ${note}`;
}

/** One bounded line for the durable accepted-row commit outcome. */
function describeCommitOutcome(
  outcome: NonNullable<OrchestratorRunRow["commitOutcome"]>,
): string {
  switch (outcome.state) {
    case "committed":
      return `committed ${outcome.head.slice(0, 12)}${outcome.paths.length > 0 ? ` (${outcome.paths.length} path${outcome.paths.length === 1 ? "" : "s"})` : ""}`;
    case "no_change":
      return "no row-owned change to commit";
    case "uncommitted":
      return `uncommitted (${outcome.reason})`;
    case "failed":
      return `commit failed (${outcome.reason.slice(0, 120)})`;
    default:
      return "commit pending";
  }
}

function describeElapsed(row: OrchestratorRunRow, now: number): string {
  const attempt = latestAttempt(row);
  if (!attempt) return "round elapsed unknown (no recorded round)";
  const end = attempt.endedAt ?? (attempt.outcome === "running" ? now : undefined);
  if (end === undefined) return "round elapsed unknown (no end recorded)";
  const elapsed = formatElapsed(Math.max(0, end - attempt.startedAt));
  return attempt.endedAt === undefined
    ? `round elapsed ${elapsed} (running since ${iso(attempt.startedAt)})`
    : `round elapsed ${elapsed} (${iso(attempt.startedAt)} → ${iso(attempt.endedAt)})`;
}

function describeRetainedChild(
  child: OrchestratorChildState,
  now: number,
): string {
  const word =
    child.phase === "settling"
      ? "settling"
      : child.phase === "reported"
        ? "report ready (warm, retained)"
        : child.phase === "disposed"
          ? child.lastError
            ? "failed"
            : "disposed — no error recorded"
          : child.phase;
  const bits = [`Child: ${word}`];
  if (child.ref) {
    bits.push(`row ${child.ref}${child.total ? `/${child.total}` : ""}`);
  }
  const summary = summarizeChildTodos(child.todos);
  if (summary.total > 0) {
    bits.push(
      `todos ${summary.completed}/${summary.total} · ${summary.cancelled} cancelled · ${summary.open} open`,
    );
  }
  if (child.modelLabel) bits.push(child.modelLabel);
  if (
    (child.phase === "idle" || child.phase === "disposed") &&
    child.lastRelease
  ) {
    bits.push(
      `last release ${child.lastRelease.reason} at ${iso(child.lastRelease.at)}`,
    );
  }
  if (child.phase === "settling" && child.settlingAt !== undefined) {
    bits.push(
      `report pending for ${formatSeconds(Math.max(0, now - child.settlingAt))}`,
    );
  }
  if (child.phase === "reported") {
    // The timestamp is only an intention until the timer actually fires: say
    // "elapsed / pending", never "released", before the release happened.
    if (child.continueUntil === undefined) {
      bits.push("same session retained · retention expiry unknown");
    } else {
      const left = child.continueUntil - now;
      bits.push(
        left > 0
          ? `same session retained for another ${formatSeconds(left)} (until ${iso(child.continueUntil)})`
          : "retention window elapsed; release pending (not yet released)",
      );
    }
    bits.push(
      "orchestrator_continue repairs · orchestrator_retry starts fresh",
    );
  }
  return bits.join(" · ");
}

function acceptanceArgs(run: OrchestratorRun, row: OrchestratorRunRow): string {
  const attempt = latestAttempt(row);
  return `expectedRunId ${run.runId}${
    attempt
      ? `, expectedAttemptId ${attempt.attemptId}`
      : row.attemptsUnknown
        ? ", expectedAttemptId null only for an identity-less migrated legacy row"
        : ""
  }, expectedRevision ${row.revision} (the ROW revision, not the TODO-list revision)`;
}

function retryText(_row: OrchestratorRunRow, budget: RowRoundBudget): string {
  return `use orchestrator_retry for a FRESH child (${describeRoundHistory(budget)}; ${budget.remaining} round${
    budget.remaining === 1 ? "" : "s"
  } left)`;
}

/**
 * The next allowed action, by precedence:
 *
 *   terminal → finished/new work; executing → wait; paused invocation →
 *   operator resume (no charge); report-ready → accept/continue subject to
 *   evidence + cap; an unreviewed report with no warm child → accept/retry
 *   (never continue); cap/unknown history → escalate, never another repair;
 *   unbound/next → dispatch; all settled → finished.
 *
 * A row with a recorded report is ALWAYS handled before "dispatch next row",
 * even when `currentRef` points somewhere else (the stale-currentRef bug).
 */
export function selectNextAction(
  input: OrchestratorStatusInput,
): OrchestratorNextAction {
  const { run, child, now } = input;
  if (isTerminalRunPhase(run.phase)) {
    return {
      kind: "finished",
      text: `No further dispatch for this ${run.phase} run; report the run result to the user. When the user asks for new work, call orchestrator_start with the new steps — it replaces this run.`,
    };
  }
  const current = run.currentRef ? runRow(run, run.currentRef) : undefined;
  const recovery = selectOrchestratorRecovery(input);
  if (
    run.phase === "stopping" ||
    run.phaseUnsupported !== undefined ||
    (run.phase === "interrupted" &&
      run.stopIntent?.state === "reconciliation_required")
  ) {
    const reason =
      run.phaseUnsupported !== undefined
        ? `an unrecognized persisted phase "${run.phaseUnsupported}"`
        : `stop intent ${run.stopIntent?.intentId ?? "unknown"} is not proven`;
    return {
      kind: "wait",
      text: `Run ${run.runId} is stopping — reconciliation required (${reason}). Do not accept, retry, resume or start work. Recheck the SAME intent with orchestrator_abort {recheck:true, intentId} or /orchestrator stop; only proved evidence may seal it cancelled.`,
    };
  }
  if (run.userPause) {
    const currentRow = run.currentRef ? runRow(run, run.currentRef) : undefined;
    const boundary =
      currentRow &&
      currentRow.hold === undefined &&
      recovery.reportMatches &&
      reportUnreviewed(currentRow)
        ? ` A matching report is recorded on row ${currentRow.ref} (attempt ${latestAttempt(currentRow)?.attemptId ?? "none"}); resume reconciles and delivers its decision to the parent for review before any new round.`
        : recovery.kind === "released_abort"
          ? ` The released abort has no warm route; an explicit continuation may reconcile evidence and perform one capped fresh retry when authorized.`
          : "";
    return {
      kind: "operator_resume",
      ...(run.currentRef ? { rowRef: run.currentRef } : {}),
      text: `Run ${run.runId} is paused by the user (${run.userPause.state}, ${run.userPause.pauseId}). Release only on an explicit current user request via orchestrator_resume or /orchestrator resume; the shared operation resumes the exact suspended warm Builder in place with no new round, reconciles a boundary report first, never clears an unrelated row hold and keeps the pause on any refusal.${boundary}`,
    };
  }
  const isSettled = (row: OrchestratorRunRow): boolean => {
    if (row.disposition || row.acceptance.status === "accepted" || row.hold) {
      return true;
    }
    const state = input.todo?.(row.ref);
    return state?.completed === true || state?.cancelled === true;
  };
  // Closed rows are never a decision point: an old report on an accepted or
  // disposed row must not be advertised for acceptance or continuation.
  const unreviewed = run.rows.filter(
    (row) =>
      !row.disposition &&
      row.acceptance.status !== "accepted" &&
      reportUnreviewed(row),
  );
  const heldAction = (
    row: OrchestratorRunRow | undefined,
  ): OrchestratorNextAction | undefined => {
    if (!row?.hold) return undefined;
    return {
      kind: "operator_resume",
      rowRef: row.ref,
      text: `Row ${row.ref} is held (${row.hold.cause}: ${
        row.hold.outstanding.join(", ") || "waiting"
      }; hold ${row.hold.holdId}). A temporary blocker is a wait, never a skip or a fake completion: recheck it with orchestrator_resume_row or /orchestrator resume. No round was charged and no child should start until the hold clears.`,
    };
  };
  const pickReportRow = (): OrchestratorRunRow | undefined => {
    if (current && unreviewed.some((row) => row.ref === current.ref)) {
      return current;
    }
    // The currentRef can be stale (a reload, a replaced row or a report from a
    // row that is no longer current). Any recorded-but-unreviewed report is a
    // decision point; dispatching another row over it is never correct.
    return unreviewed[0];
  };

  if (child?.phase === "starting" || child?.phase === "running") {
    return {
      kind: "wait",
      ...(child.ref ? { rowRef: child.ref } : {}),
      text: "Wait for the report; it is steered into your next step. Do not poll while the child runs.",
    };
  }
  if (child?.phase === "settling") {
    const waited =
      child.settlingAt === undefined
        ? ""
        : ` The report has been pending for ${formatSeconds(
            Math.max(0, now - child.settlingAt),
          )}.`;
    return {
      kind: "wait",
      ...(child.ref ? { rowRef: child.ref } : {}),
      text: `The child settled and its report is still being recorded.${waited} Wait for report-ready; do not dispatch another row.`,
    };
  }
  if (child?.phase === "paused") {
    return {
      kind: "operator_resume",
      ...(child.ref ? { rowRef: child.ref } : {}),
      text: "The child is paused inside the current invocation. Resume it with /orchestrator resume: that continues the SAME invocation and consumes no new work round or attempt charge. A fresh child is a separate, capped orchestrator_retry.",
    };
  }
  if (child && orchestratorChildReported(child.phase)) {
    const row =
      (child.ref ? runRow(run, child.ref) : undefined) ??
      (current && reportUnreviewed(current) ? current : undefined) ??
      pickReportRow();
    if (!row) {
      return {
        kind: "wait",
        ...(child.ref ? { rowRef: child.ref } : {}),
        text: "A report-ready child is retained but no row report matches it. Read the row detail and reconcile the identity before continuing.",
      };
    }
    const heldReport = heldAction(row);
    if (heldReport) return heldReport;
    const latest = latestAttempt(row);
    if (!latest?.report || latest.outcome !== "reported") {
      return {
        kind: "escalate",
        rowRef: row.ref,
        text: `The child for row ${row.ref} says report-ready, but its latest recorded attempt is ${latest?.outcome ?? "missing"} and has no current settled report identity. A failed/aborted round cannot advertise a warm continue. Reconcile the child/run state before continuing or dispatching; nothing should start another round yet.`,
      };
    }
    if (
      child.contractKey !== undefined &&
      child.contractKey !== childContractKey(row.contract)
    ) {
      return {
        kind: "escalate",
        rowRef: row.ref,
        text: `Row ${row.ref}'s execution contract changed after its child was created (child contract ${child.contractKey}, row contract ${childContractKey(
          row.contract,
        )}). The warm child cannot be continued with stronger/older permissions; use orchestrator_retry for a fresh, newly filtered child. Nothing was started.`,
      };
    }
    const budget = budgetOf(row, input.maxAttemptsPerRow);
    const evaluation = evaluationOf(row);
    const args = acceptanceArgs(run, row);
    if (evaluation.eligible) {
      return {
        kind: "accept",
        rowRef: row.ref,
        text: `Row ${row.ref}'s report is recorded and its Build child is retained warm${budget.state !== "ok" ? ` at its ${budget.max}-round cap` : ""}. Every machine check is satisfied by this attempt's evidence. Close it with orchestrator_accept (${args}) — routine acceptance needs no user approval and is allowed on the last round. Acceptance releases the child first; never mark it done with workflow_todo.`,
      };
    }
    if (budget.state !== "ok") {
      return {
        kind: "escalate",
        rowRef: row.ref,
        text: `Row ${row.ref}'s report is recorded and its Build child is retained warm, but ${
          budget.unknown
            ? "its work-round history is UNKNOWN (migrated pre-v2 row)"
            : `it is at its ${budget.max}-round cap (${describeRoundHistory(budget)})`
        } and the report is not acceptable yet. Do NOT start another repair round: inspect the retained evidence (orchestrator_status with rowRef ${row.ref}${
          latest ? ` and attemptId ${latest.attemptId}` : ""
        }), then close the row with orchestrator_skip {kind:"unresolved", reason, remainingChecks} and continue eligible rows; the run ends terminal incomplete. No user approval is required. ${ATTEMPT_CAP_AUDIT_HINT}`,
      };
    }
    if (evaluation.eligible) {
      return {
        kind: "accept",
        rowRef: row.ref,
        text: `Row ${row.ref}'s report is recorded and its Build child is retained warm. ${evaluation.reviewRequired ? `Machine checks are satisfied; ${evaluation.reviewPending.length} review-only criterion(s) need YOUR rationale.` : "Every machine check is satisfied by this attempt's evidence."} You are the decision maker: read the report, then close it with orchestrator_accept (${args}) — routine row acceptance needs no user approval. Acceptance releases the child first; never mark it done with workflow_todo. A bounded in-scope repair is still available through orchestrator_continue if you find a real gap.`,
      };
    }
    return {
      kind: "continue",
      rowRef: row.ref,
      text: `Row ${row.ref}'s report is recorded and its Build child is retained warm for a bounded repair round. Read the report and its retained evidence first (orchestrator_status with rowRef ${row.ref}${
        latest ? ` and attemptId ${latest.attemptId}` : ""
      }). To repair in scope, call orchestrator_continue with rowRef ${row.ref} and a short bounded repair (same session, new attempt; no fresh child). To close the row, call orchestrator_accept with ${args} only if the remaining acceptance items are actually satisfied: ${describeEvaluationRemaining(
        row,
        evaluation,
      )}. For a fresh child instead, call orchestrator_retry. Never dispatch another row over this unreviewed report and never mark it done with workflow_todo.`,
    };
  }

  // No owned child from here on. Exact identity decides which attempt owns
  // the displayed report before any accept/continue/retry hint is produced.
  if (recovery.kind === "identity_mismatch") {
    const row = recovery.rowRef ? runRow(run, recovery.rowRef) : undefined;
    const identityBits = [
      recovery.reportAttemptId
        ? `report attempt ${recovery.reportAttemptId}`
        : "no matching report attempt",
      recovery.attemptId
        ? `latest attempt ${recovery.attemptId}`
        : "no latest attempt",
    ].join(", ");
    return {
      kind: "escalate",
      ...(row ? { rowRef: row.ref } : {}),
      text: `Row ${recovery.rowRef ?? "?"} has a displayed report that does not match the current attempt identity (${identityBits}). ${recovery.reason ? `Reason: ${oneLine(recovery.reason, 180)}. ` : ""}Do not accept or continue the old text as the latest attempt's report. Inspect orchestrator_status with the exact row/attempt ids, then reconcile or use a permitted fresh retry.`,
    };
  }
  if (recovery.kind === "lost_owner") {
    const row = recovery.rowRef ? runRow(run, recovery.rowRef) : undefined;
    const budget = row ? budgetOf(row, input.maxAttemptsPerRow) : undefined;
    if (row && budget?.state !== "ok") {
      return {
        kind: "escalate",
        rowRef: row.ref,
        text: `Row ${row.ref}'s latest attempt is recorded as running but no child owns the session (reload/interruption), and no further round can start (${budget?.unknown ? "UNKNOWN work-round history" : "work-round cap reached"}). Inspect the retained evidence and reconcile before acting; do not dispatch blindly.`,
      };
    }
    return {
      kind: "escalate",
      ...(recovery.rowRef ? { rowRef: recovery.rowRef } : {}),
      text: `Row ${recovery.rowRef ?? "?"}'s latest attempt is recorded as running but no child owns the session (reload/interruption). Reconcile the run record (orchestrator_status with rowRef ${recovery.rowRef ?? "?"}${recovery.attemptId ? ` and attemptId ${recovery.attemptId}` : ""}) or retry fresh if its budget allows; do not dispatch another row blindly.`,
    };
  }
  if (recovery.kind === "released_abort" || recovery.kind === "released_failure") {
    const row = recovery.rowRef ? runRow(run, recovery.rowRef) : current;
    if (row) {
      const latest = latestAttempt(row);
      const budget = budgetOf(row, input.maxAttemptsPerRow);
      if (budget.state !== "ok") {
        return {
          kind: "escalate",
          rowRef: row.ref,
          text: `Row ${row.ref}'s last round ${latest?.outcome ?? recovery.kind} and ${
            budget.unknown
              ? "its work-round history is UNKNOWN"
              : `it is at its ${budget.max}-round cap (${describeRoundHistory(budget)})`
          }. Inspect the failure/evidence (orchestrator_status with rowRef ${row.ref}${latest ? ` and attemptId ${latest.attemptId}` : ""}), then decide with the user instead of silently starting another round. ${ATTEMPT_CAP_AUDIT_HINT}`,
        };
      }
      return {
        kind: "retry",
        rowRef: row.ref,
        text: `Row ${row.ref}'s latest round ${latest?.outcome ?? recovery.kind}${
          latest?.reason ? ` (${oneLine(latest.reason, 180)})` : ""
        }. A failed/aborted round has no warm completion report to accept or continue; separate any older row report from this attempt, then ${retryText(
          row,
          budget,
        )} with an amended instruction when the remaining work is in scope.`,
      };
    }
  }
  const reportRow = pickReportRow();
  if (reportRow) {
    const heldReport = heldAction(reportRow);
    if (heldReport) return heldReport;
    const latest = latestAttempt(reportRow);
    const budget = budgetOf(reportRow, input.maxAttemptsPerRow);
    const evaluation = evaluationOf(reportRow);
    const args = acceptanceArgs(run, reportRow);
    const failedRound =
      latest?.outcome === "failed" || latest?.outcome === "aborted";
    const releaseNote =
      child?.lastRelease?.reason === "grace_expired"
        ? " Its warm retention window expired and the child was released, so orchestrator_continue is NOT available."
        : child?.lastRelease
          ? ` Its child was released (${child.lastRelease.reason}), so orchestrator_continue is NOT available.`
          : " No child is retained warm for it now, so orchestrator_continue is NOT available.";
    const evidencePointer = `orchestrator_status with rowRef ${reportRow.ref}${
      latest ? ` and attemptId ${latest.attemptId}` : ""
    }`;
    if (latest?.outcome === "running") {
      return {
        kind: "escalate",
        rowRef: reportRow.ref,
        text: `Row ${reportRow.ref}'s latest attempt is recorded as running but no child owns the session (reload/interruption), while an older report is still displayed. Those are different rounds: do not treat the old report as this attempt's report. Reconcile the run record (${evidencePointer}) or retry fresh if its budget allows; do not dispatch another row blindly.`,
      };
    }
    if (evaluation.eligible) {
      return {
        kind: "accept",
        rowRef: reportRow.ref,
        text: `Row ${reportRow.ref} has a recorded report whose latest attempt ${latest?.attemptId ?? "unknown"} (row revision ${reportRow.revision}) satisfies every machine check${budget.state !== "ok" ? ` even at the ${budget.max}-round cap` : ""}. Close it with orchestrator_accept: ${args}. Routine acceptance needs no user approval; never accept incomplete evidence and never mark it done with workflow_todo.${releaseNote}`,
      };
    }
    if (budget.state !== "ok") {
      return {
        kind: "escalate",
        rowRef: reportRow.ref,
        text: `Row ${reportRow.ref} has a recorded report (attempt ${
          latest?.attemptId ?? "unknown"
        }, row revision ${reportRow.revision}) but ${
          budget.unknown
            ? "its work-round history is UNKNOWN (migrated pre-v2 row)"
            : `the row is at its ${budget.max}-round cap (${describeRoundHistory(budget)})`
        }, and the report is not acceptable yet. Inspect the retained evidence (${evidencePointer}), then close the row with orchestrator_skip {kind:"unresolved", reason, remainingChecks} and continue eligible rows; the run ends terminal incomplete. No user approval is required.${releaseNote} ${ATTEMPT_CAP_AUDIT_HINT}`,
      };
    }
    if (failedRound) {
      return {
        kind: "retry",
        rowRef: reportRow.ref,
        text: `Row ${reportRow.ref}'s latest round ${latest?.outcome}${
          latest?.reason ? ` (${oneLine(latest.reason, 180)})` : ""
        } — a failure/abort note is not a completion report and cannot be accepted or continued warm. Read the retained evidence (${evidencePointer}), then ${
          retryText(reportRow, budget)
        } with an amended instruction if the remaining work is still in scope.${releaseNote}`,
      };
    }
    if (evaluation.eligible) {
      return {
        kind: "accept",
        rowRef: reportRow.ref,
        text: `Row ${reportRow.ref} has a recorded report whose latest attempt ${latest?.attemptId ?? "unknown"} (row revision ${reportRow.revision}) ${evaluation.reviewRequired ? `has satisfied machine checks and ${evaluation.reviewPending.length} review-only criterion(s) awaiting YOUR rationale` : "evaluates as satisfied"}. Read the report/evidence (${evidencePointer}), then close it with orchestrator_accept: ${args}. Routine row acceptance needs no user approval; never accept on an incomplete machine check/evidence and never mark it done with workflow_todo.${releaseNote}`,
      };
    }
    return {
      kind: "retry",
      rowRef: reportRow.ref,
      text: `Row ${reportRow.ref} has a recorded report (attempt ${
        latest?.attemptId ?? "unknown"
      }, row revision ${reportRow.revision}) whose row acceptance is NOT evaluated: ${describeEvaluationRemaining(
        reportRow,
        evaluation,
      )}. Read the report and its retained evidence (${evidencePointer}). Then accept only if the checklist/evidence is genuinely complete (${args}), or ${retryText(
        reportRow,
        budget,
      )} if in-scope work remains.${releaseNote} Do not dispatch another row over this report.`,
    };
  }

  // A hold belongs to its row: never let it preempt another eligible row or a
  // current pending decision. Held rows are filtered from implicit work via
  // isSettled; they are reported only when nothing else is eligible.
  if (current?.hold) {
    const heldCurrent = heldAction(current);
    if (heldCurrent) return heldCurrent;
  }

  if (run.phase === "paused" || run.phase === "interrupted") {
    const row = current ?? run.rows.find((candidate) => !isSettled(candidate));
    if (row) {
      const budget = budgetOf(row, input.maxAttemptsPerRow);
      const reason = run.blockedReason ? ` — ${oneLine(run.blockedReason, 220)}` : "";
      if (budget.state !== "ok") {
        return {
          kind: "escalate",
          rowRef: row.ref,
          text: `Run ${run.runId} is ${run.phase}${reason}. Row ${row.ref} ${
            budget.unknown
              ? "has UNKNOWN work-round history (migrated pre-v2 row)"
              : `is at its ${budget.max}-round cap (${describeRoundHistory(budget)})`
          }, so no further round can start. Inspect the report/evidence, then accept with real evidence, authorize re-scoping, or explicitly raise the cap. ${ATTEMPT_CAP_AUDIT_HINT}`,
        };
      }
      return {
        kind: "retry",
        rowRef: row.ref,
        text: `Run ${run.runId} is ${run.phase}${reason}. Retry row ${row.ref} with orchestrator_retry and an amended instruction, or use /orchestrator resume only if a warm paused child still exists. ${retryText(
          row,
          budget,
        )}.`,
      };
    }
  }

  if (current) {
    const latest = latestAttempt(current);
    if (latest?.outcome === "running") {
      return {
        kind: "escalate",
        rowRef: current.ref,
        text: `Row ${current.ref}'s latest attempt is recorded as running but no child owns the session (reload/interruption). Reconcile the run record or retry fresh if its budget allows; do not dispatch another row blindly.`,
      };
    }
    if (
      latest &&
      (latest.outcome === "failed" || latest.outcome === "aborted") &&
      current.lastReport === undefined
    ) {
      const budget = budgetOf(current, input.maxAttemptsPerRow);
      if (budget.state !== "ok") {
        return {
          kind: "escalate",
          rowRef: current.ref,
          text: `Row ${current.ref}'s last round ${latest.outcome} and ${
            budget.unknown
              ? "its work-round history is UNKNOWN"
              : `it is at its ${budget.max}-round cap (${describeRoundHistory(budget)})`
          }. Inspect the failure/evidence, then decide with the user instead of silently starting another round. ${ATTEMPT_CAP_AUDIT_HINT}`,
        };
      }
      return {
        kind: "retry",
        rowRef: current.ref,
        text: `Row ${current.ref}'s last round ${latest.outcome}${
          latest.reason ? ` (${oneLine(latest.reason, 180)})` : ""
        }. A failed/aborted round has no warm report to continue, so ${retryText(
          current,
          budget,
        )} with an amended instruction.`,
      };
    }
    if (isSettled(current)) {
      const pending = run.rows.find((row) => !isSettled(row));
      if (pending) {
        return {
          kind: "dispatch",
          rowRef: pending.ref,
          text: `Dispatch row ${pending.ref} with orchestrator_dispatch.`,
        };
      }
      const heldAfter = run.rows.filter((row) => row.hold);
      if (heldAfter.length > 0) {
        return {
          kind: "wait",
          text: `Outstanding waits remain (${heldAfter
            .map(
              (row) =>
                `row ${row.ref} ${row.hold!.cause}: ${row.hold!.outstanding.join(", ") || "waiting"}`,
            )
            .join("; ")}). This is NOT completion: no eligible row remains and no hold was cleared. Recheck one specific held row with orchestrator_resume_row only when its blocker is verified and evidenced.`,
        };
      }
      return {
        kind: "finished",
        text: "Every row is done; run the plan's final verification if it has one.",
      };
    }
    if (current.acceptance.status === ACCEPTED) {
      return {
        kind: "escalate",
        rowRef: current.ref,
        text: `Row ${current.ref} is accepted but its TODO item is not settled. Reconcile the TODO list instead of dispatching another row.`,
      };
    }
    if (latest) {
      const budget = budgetOf(current, input.maxAttemptsPerRow);
      if (budget.state !== "ok") {
        return {
          kind: "escalate",
          rowRef: current.ref,
          text: `Row ${current.ref} has no current report to review and ${
            budget.unknown
              ? "an UNKNOWN work-round history"
              : `is at its ${budget.max}-round cap`
          }. Inspect the record and ask the user to decide instead of starting another round. ${ATTEMPT_CAP_AUDIT_HINT}`,
        };
      }
      return {
        kind: "retry",
        rowRef: current.ref,
        text: `Row ${current.ref} has no current report to review. ${retryText(
          current,
          budget,
        )} with an amended instruction.`,
      };
    }
    return {
      kind: "dispatch",
      rowRef: current.ref,
      text: `Dispatch row ${current.ref} with orchestrator_dispatch.`,
    };
  }

  const pending = run.rows.find((row) => !isSettled(row));
  if (pending) {
    return {
      kind: "dispatch",
      rowRef: pending.ref,
      text: `Dispatch row ${pending.ref} with orchestrator_dispatch.`,
    };
  }
  const heldRows = run.rows.filter((row) => row.hold);
  if (heldRows.length > 0) {
    return {
      kind: "wait",
      text: `Outstanding waits remain (${heldRows
        .map((row) => `row ${row.ref} ${row.hold!.cause}: ${row.hold!.outstanding.join(", ") || "waiting"}`)
        .join("; ")}). This is NOT completion: no eligible row remains and no hold was cleared. Recheck one specific held row with orchestrator_resume_row only when its blocker is verified and evidenced.`,
    };
  }
  return {
    kind: "finished",
    text: "Every row is done; run the plan's final verification if it has one.",
  };
}

/** Format the bounded default status. Read-only and clock-injected. */
export function formatOrchestratorStatus(
  input: OrchestratorStatusInput,
): string {
  const { run, child, now } = input;
  const lines: string[] = [
    `Run ${run.runId} · ${run.phase} · ${run.title}`,
    ...(run.planPath ? [`Plan: ${run.planPath}`] : []),
  ];
  if (run.stopIntent) {
    lines.push(
      `Stop: ${run.stopIntent.state} (intent ${run.stopIntent.intentId}${
        run.stopIntent.lastRecheck
          ? ` · last recheck ${run.stopIntent.lastRecheck.result} at ${run.stopIntent.lastRecheck.at}`
          : ""
      }) — no work may start until it is proved or reconciled.`,
    );
  }
  if (run.phaseUnsupported !== undefined) {
    lines.push(
      `Phase: unrecognized persisted value "${run.phaseUnsupported}" — reconcile this run before starting anything new.`,
    );
  }
  if (run.userPause) {
    lines.push(
      `User pause: ${run.userPause.state} (${run.userPause.pauseId}, requested ${iso(run.userPause.requestedAt)}${run.userPause.settledAt === undefined ? "" : `, settled ${iso(run.userPause.settledAt)}`}) — advancement is fenced; release only via explicit /orchestrator resume or orchestrator_resume.`,
    );
  }
  const classification = classifyOrchestratorRun(run);
  const heldRefs = run.rows.filter((row) => row.hold).map((row) => row.ref);
  const openReportRefs = run.rows
    .filter(
      (row) =>
        !row.disposition &&
        row.acceptance.status !== "accepted" &&
        row.lastReport !== undefined,
    )
    .map((row) => row.ref);
  const eligibleRef = run.rows.find((row) => {
    if (
      row.disposition ||
      row.acceptance.status === "accepted" ||
      row.hold ||
      row.lastReport !== undefined
    ) {
      return false;
    }
    const state = input.todo?.(row.ref);
    return state?.completed !== true && state?.cancelled !== true;
  })?.ref;
  lines.push(
    `Summary: accepted ${classification.accepted} · disposed ${classification.disposed} · open ${classification.open} · reported ${classification.reported} · held ${classification.held} · current owner ${currentOwnerLabel(run, child)} · eligible dispatch ${eligibleRef ?? "none"} · open reports ${openReportRefs.length > 0 ? openReportRefs.join(",") : "none"} · outstanding waits ${heldRefs.length > 0 ? heldRefs.join(",") : "none"}`,
  );
  if (run.recoveredFrom) {
    lines.push(
      `Recovered from ${run.recoveredFrom.runId}/${run.recoveredFrom.ref} (logical ${run.recoveredFrom.logicalId}).`,
    );
  }
  for (const row of run.rows) {
    const state = input.todo?.(row.ref);
    const budget = budgetOf(row, input.maxAttemptsPerRow);
    const latest = latestAttempt(row);
    const evaluation = evaluationOf(row);
    lines.push(`${row.ref}. [${state?.status ?? "pending"}] ${row.text}`);
    if (row.hold) {
      lines.push(
        `   HELD: ${row.hold.cause} · ${
          row.hold.outstanding.join(", ") || "waiting"
        } · hold ${row.hold.holdId} — not done, no round charged; recheck with orchestrator_resume_row.`,
      );
    }
    if (row.lineage) {
      lines.push(
        `   lineage: logical ${row.lineage.logicalId}${
          row.lineage.source
            ? ` from ${row.lineage.source.runId}/${row.lineage.source.ref} (${row.lineage.source.kind})`
            : ""
        } · rounds carried ${row.lineage.observedRounds}${
          row.lineage.unknownHistory ? " · history UNKNOWN" : ""
        }.`,
      );
    }
    lines.push(
      `   row revision ${row.revision} · attempt ${
        latest?.attemptId ??
        (row.attemptsUnknown ? "unknown (migrated legacy row)" : "none")
      } · rounds ${describeRoundHistory(budget)}${
        budget.unknown ? ` · effective cap ${budget.max}` : ""
      }${latest ? ` · last attempt kind ${latest.kind}` : ""} · elapsed ${describeElapsed(
        row,
        now,
      )}`,
    );
    if (row.commitOutcome) {
      lines.push(`   commit: ${describeCommitOutcome(row.commitOutcome)}`);
    }
    if (row.lastReport !== undefined) {
      const stale = latest !== undefined && latest.report === undefined;
      const text =
        row.ref === run.currentRef
          ? row.lastReport.slice(0, 1_200)
          : firstLine(row.lastReport);
      lines.push(
        `   report${stale ? " (previous round, not the running attempt)" : ""}: ${text.replace(
          /\n/g,
          "\n   ",
        )}`,
      );
      lines.push(
        `   classification: ${oneLine(describeReportClassification(row), 700)}`,
      );
    }
    if (latest) {
      lines.push(
        `   delivery: ${oneLine(
          describeDelivery(latest, input.delivery?.[row.ref]),
          700,
        )}`,
      );
    }
    lines.push(
      `   acceptance: ${row.acceptance.status}${
        row.acceptance.acceptedRevision !== undefined
          ? ` (accepted at revision ${row.acceptance.acceptedRevision})`
          : ""
      }${row.acceptance.legacy ? " · legacy checks NOT evaluated" : ""} · remaining: ${oneLine(
        describeEvaluationRemaining(row, evaluation),
        600,
      )}`,
    );
  }
  const lastRelease = child?.lastRelease;
  if (child) {
    lines.push(describeRetainedChild(child, now));
    if (child.lastError && child.phase === "disposed") {
      lines.push(`  error: ${oneLine(child.lastError, 300)}`);
    }
    const summary = summarizeChildTodos(child.todos);
    if (summary.cancelledItems.length > 0) {
      lines.push(
        `  cancelled: ${summary.cancelledItems
          .map((item) => `${item.step}. ${oneLine(item.text, 80)}`)
          .join(" | ")}`,
      );
    }
    if (summary.openItems.length > 0) {
      lines.push(
        `  open: ${summary.openItems
          .map((item) => `${item.step}. ${oneLine(item.text, 80)}`)
          .join(" | ")}`,
      );
    }
    const refusals = child.policyRefusals ?? [];
    if (refusals.length > 0) {
      lines.push(`  policy refused: ${oneLine(refusals[refusals.length - 1], 300)}`);
    }
  } else {
    lines.push(
      lastRelease?.reason === "grace_expired"
        ? "Child: released after its warm retention window — continue is no longer available; a fresh retry is the only work path."
        : lastRelease
          ? `Child: released (${lastRelease.reason}) — continue is no longer available.`
          : "Child: idle",
    );
  }
  const action = selectNextAction(input);
  lines.push(
    `Next: ${action.text}${
      action.rowRef && action.kind !== "finished"
        ? ` [action ${action.kind}; row ${action.rowRef}]`
        : ""
    }`,
  );
  lines.push(
    "Status is read-only. Retained attempt evidence: orchestrator_status with rowRef (and optional attemptId/page/pageSize).",
  );
  const text = lines.join("\n");
  const max = input.maxChars ?? STATUS_MAX_CHARS;
  return text.length <= max
    ? text
    : `${text.slice(0, max - 1)}…\n[status truncated at ${max} characters; read a row's detail with rowRef instead]`;
}

// ── Paged attempt evidence ───────────────────────────────────────────

export interface OrchestratorStatusDetailRequest {
  rowRef: string;
  attemptId?: string;
  page?: number;
  pageSize?: number;
}

export interface OrchestratorStatusDetailInput {
  run: OrchestratorRun;
  child?: OrchestratorChildState;
  now: number;
  maxAttemptsPerRow: number;
  request: OrchestratorStatusDetailRequest;
  delivery?: Readonly<Record<string, AttemptDeliveryProjection>>;
  maxChars?: number;
}

export type OrchestratorStatusDetailResult =
  | { ok: true; text: string; details: Record<string, unknown> }
  | { ok: false; code: string; text: string };

interface PageView<T> {
  items: T[];
  total: number;
  pages: number;
  from: number;
  to: number;
}

function pageView<T>(
  items: readonly T[],
  page: number,
  pageSize: number,
): PageView<T> {
  const total = items.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const start = (page - 1) * pageSize;
  const slice = items.slice(start, start + pageSize);
  return {
    items: slice,
    total,
    pages,
    from: total === 0 ? 0 : start + 1,
    to: start + slice.length,
  };
}

function pageLine<T>(view: PageView<T>, page: number, label: string): string {
  return `${label} (page ${page}/${view.pages}, showing ${view.from}-${view.to} of ${view.total})`;
}

function retentionLine(
  label: string,
  retention: { observed: number; retained: number; omitted: number; truncated: boolean } | undefined,
  retained: number,
): string {
  if (!retention) return `${label}: ${retained} retained (no omission metadata recorded)`;
  return `${label}: ${retention.retained} retained of ${retention.observed} observed${
    retention.omitted > 0 ? `, ${retention.omitted} omitted by retention (truncated=${retention.truncated})` : ""
  }`;
}

function boundedDetail(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = `\n[detail text truncated at ${max} characters: request the next page or a smaller pageSize to see the remaining items; this cut does not mean the evidence is complete]`;
  return `${text.slice(0, Math.max(0, max - marker.length))}${marker}`;
}

function evidenceBlocks(
  _attempt: OrchestratorAttempt,
  evidence: OrchestratorAttemptEvidence,
  page: number,
  pageSize: number,
): string[] {
  const lines: string[] = [];
  const baseline = evidence.baseline;
  lines.push(
    `baseline: kind ${baseline.kind} · root ${baseline.root || "(unknown)"} · head ${
      baseline.head ?? "(none)"
    } · captured ${iso(baseline.capturedAt)}${
      baseline.reason ? ` · reason: ${oneLine(baseline.reason, 200)}` : ""
    }`,
  );
  if (baseline.fingerprints) {
    lines.push(
      `baseline fingerprints: ${baseline.fingerprints.total} total · ${baseline.fingerprints.hashed} hashed · ${baseline.fingerprints.missingState} missing-state · ${baseline.fingerprints.unreadable} unreadable · truncated=${baseline.fingerprints.truncated}`,
    );
  } else {
    lines.push(
      "baseline fingerprints: not recorded (legacy/unreadable baseline; comparison coverage is incomplete)",
    );
  }
  const baselinePaths = pageView(baseline.dirty, page, pageSize);
  lines.push(
    `baseline dirty paths (${baseline.dirtyTruncated ? "TRUNCATED at capture" : "complete"}): ${pageLine(
      baselinePaths,
      page,
      "entries",
    )}`,
  );
  for (const entry of baselinePaths.items) {
    lines.push(
      `- ${entry.code} ${entry.path} · ${entry.fingerprint ?? "no fingerprint"}${
        entry.fingerprintError ? ` · gap: ${oneLine(entry.fingerprintError, 160)}` : ""
      }`,
    );
  }
  const delta = evidence.delta;
  lines.push(
    `delta: ${delta.available ? "available" : "UNAVAILABLE"}${
      delta.reason ? ` (${oneLine(delta.reason, 220)})` : ""
    } · pre-existing dirty ${delta.preExistingDirtyCount} · truncated=${delta.truncated} · baseline head ${
      delta.baselineHead ?? "(none)"
    } → ${delta.head ?? "(none)"}`,
  );
  const coverage = delta.coverage;
  lines.push(
    `coverage: ${coverage.complete ? "COMPLETE" : "INCOMPLETE"} · baselineDirty ${coverage.baselineDirty} · fingerprinted ${coverage.fingerprinted} · unreadable ${coverage.unreadable} · unchangedDirty ${coverage.unchangedDirty} · sameStatusChanged ${coverage.sameStatusChanged} · restoredOrRemoved ${coverage.restoredOrRemoved} · unattributed ${coverage.unattributed} · truncated=${coverage.truncated}`,
  );
  if (coverage.reasons.length > 0) {
    lines.push(`coverage reasons: ${coverage.reasons.map((reason) => oneLine(reason, 160)).join("; ")}`);
  }
  const changed = pageView(delta.changedPaths, page, pageSize);
  lines.push(pageLine(changed, page, "changed paths"));
  for (const path of changed.items) lines.push(`- ${path}`);
  if (delta.committedPaths.length > 0) {
    const committed = pageView(delta.committedPaths, page, pageSize);
    lines.push(pageLine(committed, page, "committed paths"));
    for (const path of committed.items) lines.push(`- ${path}`);
  }
  lines.push(
    retentionLine("commands retained", evidence.commandRetention, evidence.commands.length),
  );
  const commands = pageView(evidence.commands, page, pageSize);
  lines.push(pageLine(commands, page, "commands"));
  for (const command of commands.items) {
    lines.push(
      `- [${command.status}${
        command.exitCode !== undefined ? ` ${command.exitCode}` : ""
      }] ${command.tool} \`${oneLine(command.command, 220)}\`${
        command.redacted ? " (redacted)" : ""
      }${
        command.commandTruncated ? " (command text truncated at capture)" : ""
      }${command.durationMs !== undefined ? ` · ${command.durationMs}ms` : ""}${
        command.detail ? ` · ${oneLine(command.detail, 160)}` : ""
      } · observed ${iso(command.observedAt)}`,
    );
  }
  lines.push(
    retentionLine("mutations retained", evidence.mutationRetention, evidence.mutations.length),
  );
  const mutations = pageView(evidence.mutations, page, pageSize);
  if (mutations.total > 0) {
    lines.push(pageLine(mutations, page, "mutations"));
    for (const mutation of mutations.items) {
      lines.push(`- ${mutation.tool} ${mutation.path} · ${iso(mutation.observedAt)}`);
    }
  } else {
    lines.push("mutations: none observed");
  }
  lines.push(
    retentionLine("skipped checks retained", evidence.skippedRetention, evidence.skipped.length),
  );
  const skipped = pageView(evidence.skipped, page, pageSize);
  lines.push(pageLine(skipped, page, "skipped checks"));
  for (const check of skipped.items) {
    const provenance =
      check.source && check.source !== "unknown"
        ? ` · ${check.source}`
        : " · legacy/unknown";
    const code = check.code ? ` [${check.code}]` : "";
    lines.push(
      `- [${check.policy ? "policy refusal" : "in-scope/unavailable"}] ${oneLine(
        check.check,
        200,
      )}${provenance}${code} — ${oneLine(check.reason, 240)}`,
    );
  }
  if (evidence.notes.length > 0) {
    const notes = pageView(evidence.notes, page, pageSize);
    lines.push(pageLine(notes, page, "evidence notes"));
    for (const note of notes.items) lines.push(`- ${oneLine(note, 240)}`);
  }
  return lines;
}

/**
 * Retrieve one attempt's actual retained evidence. Selectors are validated:
 * an unknown row/attempt is refused, an omitted attempt explicitly means the
 * latest one, and a page past the end is refused instead of silently selecting
 * different data. Nothing is mutated and no clock/timer is touched.
 */
export function formatOrchestratorStatusDetail(
  input: OrchestratorStatusDetailInput,
): OrchestratorStatusDetailResult {
  const { run } = input;
  const rowRef = String(input.request.rowRef ?? "").trim();
  if (!rowRef) {
    return {
      ok: false,
      code: "invalid",
      text: "A detail request needs an explicit `rowRef`; call orchestrator_status with no arguments for the bounded status. Nothing was selected and no state changed.",
    };
  }
  const row = runRow(run, rowRef);
  if (!row) {
    return {
      ok: false,
      code: "unknown_row",
      text: `Row ${rowRef} is not part of run ${run.runId}. Available rows: ${run.rows
        .map((candidate) => candidate.ref)
        .join(", ")}. Nothing was selected and no state changed.`,
    };
  }
  const requestedAttemptId = String(input.request.attemptId ?? "").trim();
  let attempt: OrchestratorAttempt | undefined;
  if (requestedAttemptId) {
    attempt = row.attempts.find(
      (candidate) => candidate.attemptId === requestedAttemptId,
    );
    if (!attempt) {
      return {
        ok: false,
        code: "unknown_attempt",
        text: `Attempt ${requestedAttemptId} is not recorded on row ${row.ref}. Available attempts: ${
          row.attempts.map((candidate) => candidate.attemptId).join(", ") || "(none)"
        }. Nothing was selected and no state changed.`,
      };
    }
  } else {
    attempt = latestAttempt(row);
  }
  if (!attempt) {
    return {
      ok: false,
      code: "no_attempt",
      text: `Row ${row.ref} has no recorded work round${
        row.attemptsUnknown
          ? " (migrated pre-v2 row; its historical count is unknown)"
          : ""
      }. Report state: ${row.lastReport !== undefined ? "a report is recorded" : "no report is recorded"}. Nothing was selected and no state changed.`,
    };
  }
  const page = input.request.page ?? 1;
  const pageSize = input.request.pageSize ?? STATUS_DETAIL_DEFAULT_PAGE_SIZE;
  if (!Number.isSafeInteger(page) || page < 1 || page > STATUS_DETAIL_MAX_PAGE) {
    return {
      ok: false,
      code: "invalid",
      text: `page must be an integer from 1 to ${STATUS_DETAIL_MAX_PAGE}; nothing was selected.`,
    };
  }
  if (
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > STATUS_DETAIL_MAX_PAGE_SIZE
  ) {
    return {
      ok: false,
      code: "invalid",
      text: `pageSize must be an integer from 1 to ${STATUS_DETAIL_MAX_PAGE_SIZE}; nothing was selected.`,
    };
  }
  const evidence = attempt.evidence;
  const pages = Math.max(
    1,
    Math.ceil((evidence?.commands.length ?? 0) / pageSize),
    Math.ceil((evidence?.skipped.length ?? 0) / pageSize),
    Math.ceil((evidence?.delta.changedPaths.length ?? 0) / pageSize),
    Math.ceil((evidence?.delta.committedPaths.length ?? 0) / pageSize),
    Math.ceil((evidence?.baseline.dirty.length ?? 0) / pageSize),
    Math.ceil((evidence?.mutations.length ?? 0) / pageSize),
    Math.ceil((evidence?.notes.length ?? 0) / pageSize),
    Math.ceil(row.acceptance.items.length / pageSize),
  );
  if (page > pages) {
    return {
      ok: false,
      code: "page_out_of_range",
      text: `Attempt ${attempt.attemptId} has ${pages} evidence page${
        pages === 1 ? "" : "s"
      } at pageSize ${pageSize}; page ${page} would be empty. Nothing was selected; re-request page 1..${pages}.`,
    };
  }
  const evaluation = evaluateAcceptanceCriteria({
    items: row.acceptance.items,
    evidence,
    todos: attempt.todos,
    outcome: attempt.outcome === "reported" ? "settled" : "failed",
  });
  const latest = latestAttempt(row);
  const isLatest = latest?.attemptId === attempt.attemptId;
  const lines: string[] = [
    `Run ${run.runId} · row ${row.ref}/${run.rows.length} · attempt ${attempt.attemptId}${
      isLatest ? " (latest)" : " (earlier round)"
    }`,
    `kind ${attempt.kind} · outcome ${attempt.outcome} · started ${iso(
      attempt.startedAt,
    )} · ended ${
      attempt.endedAt === undefined ? "not ended" : iso(attempt.endedAt)
    } · elapsed ${describeElapsed(row, input.now)}`,
    `row revision ${row.revision} · ${
      attempt.report
        ? `report identity run=${attempt.report.runId} row=${attempt.report.rowRef} attempt=${attempt.report.attemptId} revision=${attempt.report.revision} recorded=${iso(attempt.report.recordedAt)}`
        : "no report recorded for this attempt"
    }`,
    `delivery: ${describeDelivery(attempt, input.delivery?.[row.ref])}`,
    `row acceptance: ${row.acceptance.status}${
      row.acceptance.acceptedRevision !== undefined
        ? ` (accepted revision ${row.acceptance.acceptedRevision})`
        : ""
    }${row.acceptance.legacy ? " · legacy checks NOT evaluated" : ""} · remaining: ${oneLine(
      describeEvaluationRemaining(row, evaluation),
      600,
    )}`,
    `report classification: ${oneLine(
      (() => {
        const report = evaluation.report;
        return `${report.status === "evaluated" ? "evaluated" : "NOT evaluated"}; checklist ${
          report.checklistConfigured
            ? `${report.satisfied} satisfied/${report.waived} waived/${report.pending} pending`
            : "not configured"
        }; commands ${report.commandsPassed} passed, ${report.commandsFailed} failed, ${report.commandsUnknown} unknown; skipped ${report.skipped} (${report.policySkipped} policy); coverage ${
          report.coverageComplete ? "complete" : "INCOMPLETE"
        }`;
      })(),
      500,
    )}`,
  ];
  if (row.lastReport !== undefined) {
    lines.push(
      `report text: ${row.lastReport.length} characters stored (bounded delivery excerpt; the full raw child summary is not retained) · first line: ${firstLine(
        row.lastReport,
      )}`,
    );
  } else {
    lines.push("report text: none recorded");
  }

  const checklist = pageView(evaluation.items, page, pageSize);
  lines.push(
    row.acceptance.items.length > 0
      ? pageLine(checklist, page, "acceptance checklist")
      : "acceptance checklist: none configured (acceptance cannot be evaluated from the checklist)",
  );
  for (const item of checklist.items) {
    lines.push(`- [${item.state}] ${item.id}: ${oneLine(item.text, 220)}`);
  }
  if (evaluation.reasons.length > 0) {
    lines.push(
      `acceptance reasons: ${evaluation.reasons
        .map((reason) => oneLine(reason, 160))
        .join("; ")}`,
    );
  }

  if (!evidence) {
    lines.push(
      "evidence: NONE retained for this attempt. Acceptance cannot be evaluated from it; only the identity/report metadata above exists (migrated legacy rounds may have none).",
    );
  } else {
    lines.push(...evidenceBlocks(attempt, evidence, page, pageSize));
  }
  lines.push(
    `Evidence is read-only. Select another round with attemptId (${
      row.attempts.map((candidate) => candidate.attemptId).join(", ") || "none"
    }) and page/pageSize 1..${STATUS_DETAIL_MAX_PAGE_SIZE}. No attempt, report, revision, TODO, baseline, grace timer or child state was changed.`,
  );
  const text = boundedDetail(
    lines.join("\n"),
    input.maxChars ?? STATUS_DETAIL_MAX_CHARS,
  );
  return {
    ok: true,
    text,
    details: {
      rowRef: row.ref,
      attemptId: attempt.attemptId,
      latest: isLatest,
      page,
      pageSize,
      pages,
      ...(attempt.report ? { reportRevision: attempt.report.revision } : {}),
      rowRevision: row.revision,
      evidenceRetained: evidence !== undefined,
    },
  };
}
