/**
 * Workflow Extension — row acceptance gate (`orchestrator_accept`).
 *
 * A row closes only through this module. It validates the exact run, row,
 * attempt and row revision, requires the latest attempt's own recorded report
 * and re-derives every checklist state from the HOST-OBSERVED evidence of that
 * attempt. A child's 100 % TODO list, the parent's summary, a model-supplied
 * `evidence` string or an `authorized: true` flag is never proof.
 *
 * A migrated legacy report alone is not evidence either: it needs a new current
 * report or a separately authorized override whose authorization was recorded
 * by a real host user-decision port and scoped to this run/row/revision.
 *
 * The module is dependency-light (no Pi/TUI imports) so the gate itself can be
 * unit-tested against in-memory ports. All awaits (child release, host user
 * authorization) happen BEFORE the final synchronous re-check and commit; a
 * racing dispatch, report or TODO mutation makes the acceptance fail closed.
 */

import {
  acceptRow,
  acceptanceAuthorizationMatches,
  isRowRevision,
  latestAttempt,
 normalizeAcceptanceReviews,
  runRow,
  stopIsUnproved,
  type AcceptRowRefusal,
  type OrchestratorAcceptanceAuthorization,
  type OrchestratorAcceptanceItem,
  type OrchestratorAcceptanceReview,
  type OrchestratorRun,
  type OrchestratorRunRow,
} from "./orchestrator-run.ts";
import type { OrchestratorAttemptEvidence } from "./orchestrator-evidence.ts";
import {
  evaluateRowAcceptance,
  type ChildReportEvidence,
  type ChildTodoSummary,
  type PriorPolicyFact,
  type RowAcceptanceEvaluation,
} from "./orchestrator-report.ts";

export const ACCEPT_SCHEMA_VERSION = 4 as const;
export const MAX_ACCEPT_EVIDENCE_SUMMARY_CHARS = 2_000;
export const MAX_ACCEPT_REASON_CHARS = 500;
const MAX_EVALUATION_EVIDENCE_LINES = 12;

/** The tool input, after the adapter's shape validation. */
export interface AcceptanceRequest {
  rowRef: string;
  expectedRunId: string;
  /** `null` is legal only for an identity-less migrated legacy row. */
  expectedAttemptId: string | null;
  /** Must equal `OrchestratorRunRow.revision` (NOT the TODO-list revision). */
  expectedRevision: number;
  /** Required audit summary. It is recorded, never used as proof. */
  evidenceSummary: string;
  /** Parent reviews for review-only (no machine `check`) criteria. */
  reviews?: readonly OrchestratorAcceptanceReview[];
  /**
   * Host-selected verification-only acceptance for a required-Git row: record
   * the verified report/evidence as a `verified_pending_git` checkpoint
   * WITHOUT minting a final receipt or completing the bound TODO. Only
   * `orchestrator_git_handoff` finalize may finish such a row.
   */
  verificationOnly?: boolean;
  /**
   * Optional HUMAN EXCEPTION request. It never waives a machine check or lost
   * evidence by itself; only a genuine host-recorded decision authorizes it.
   */
  overrideReason?: string;
}

export interface AcceptanceItemEvaluation {
  item: OrchestratorAcceptanceItem;
  state: "satisfied" | "pending";
  evidence: string[];
  reason?: string;
}

export interface AcceptanceEvaluation {
  /** Machine checks satisfied AND every review-only criterion reviewed. */
  evaluated: boolean;
  /** Ordinary (non-exception) acceptance can pass now. */
  eligible: boolean;
  /** The remaining step is the parent's own recorded judgment. */
  reviewRequired: boolean;
  /** Review-only criteria still missing a rationale. */
  reviewPending: OrchestratorAcceptanceItem[];
  /** True when no checklist exists and the whole row is the decision. */
  wholeRow: boolean;
  machineSatisfied: boolean;
  reviews: OrchestratorAcceptanceReview[];
  items: OrchestratorAcceptanceItem[];
  itemResults: AcceptanceItemEvaluation[];
  reasons: string[];
  /** Host-derived audit lines, never the model's summary. */
  evidence: string[];
  report: RowAcceptanceEvaluation;
}

/** Convert retained attempt evidence into the report/evaluator shape. */
export function evidenceForEvaluation(
  evidence: OrchestratorAttemptEvidence,
): ChildReportEvidence {
  return {
    baseline: {
      kind: evidence.baseline.kind,
      root: evidence.baseline.root,
      ...(evidence.baseline.head ? { head: evidence.baseline.head } : {}),
      ...(evidence.baseline.reason ? { reason: evidence.baseline.reason } : {}),
    },
    changedPaths: evidence.delta.changedPaths,
    changedPathsTruncated: evidence.delta.truncated,
    preExistingDirty: evidence.delta.preExistingDirtyCount,
    coverage: evidence.delta.coverage,
    commands: evidence.commands,
    ...(evidence.commandRetention
      ? { commandRetention: evidence.commandRetention }
      : {}),
    mutations: evidence.mutations,
    ...(evidence.mutationRetention
      ? { mutationRetention: evidence.mutationRetention }
      : {}),
    skipped: evidence.skipped,
    ...(evidence.skippedRetention
      ? { skippedRetention: evidence.skippedRetention }
      : {}),
    notes: evidence.notes,
  };
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "");
}

function pathMatches(changedPath: string, required: string): boolean {
  const left = normalizePath(changedPath);
  const right = normalizePath(required);
  const same = process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
  const under =
    left === right ||
    left.startsWith(`${right.replace(/\/+$/, "")}/`) ||
    (process.platform === "win32" &&
      left.toLowerCase().startsWith(`${right.replace(/\/+$/, "").toLowerCase()}/`));
  return same || under;
}

import { classifyCommandMatch } from "./orchestrator-command-match.ts";

/**
 * The latest observed invocation of a criterion, by attempt sequence, and
 * whether it is still valid after the last observed mutation. A pass that
 * predates a related mutation is stale: the code it verified has changed.
 */
function latestCriterionInvocation(
  commands: readonly {
    command: string;
    status: string;
    exitCode?: number;
    observedAt: number;
    seq?: number;
  }[],
  check: { match?: string; argv?: string[]; exitCode: number },
  lastMutationAt: number,
): {
  matched: boolean;
  masked: boolean;
  latest?: (typeof commands)[number];
  stale: boolean;
} {
  let latest: (typeof commands)[number] | undefined;
  let masked = false;
  let matched = false;
  for (const command of commands) {
    const result = classifyCommandMatch(command.command, check);
    if (result.kind === "masked") {
      masked = true;
      continue;
    }
    if (result.kind === "none") continue;
    matched = true;
    if (!latest) {
      latest = command;
      continue;
    }
    const left = command.seq ?? command.observedAt;
    const right = latest.seq ?? latest.observedAt;
    if (left >= right) latest = command;
  }
  const stale = Boolean(latest && latest.observedAt < lastMutationAt);
  return { matched, masked, ...(latest ? { latest } : {}), stale };
}

function commandLabel(command: string): string {
  return command.replace(/\s+/g, " ").trim().slice(0, 200);
}

function evaluateItem(
  item: OrchestratorAcceptanceItem,
  evidence: ChildReportEvidence,
): AcceptanceItemEvaluation {
  const check = item.check;
  if (!check) {
    return {
      item: { ...item, state: "pending" },
      state: "pending",
      evidence: [],
      reason: "no machine-checkable requirement is configured for this item",
    };
  }
  if (check.kind === "command") {
    const lastMutationAt = (evidence.mutations ?? []).reduce(
      (latest, mutation) => Math.max(latest, mutation.observedAt ?? 0),
      0,
    );
    const observed = latestCriterionInvocation(
      evidence.commands,
      check,
      lastMutationAt,
    );
    const latest = observed.latest;
    const passed =
      latest?.status === "exit" && latest.exitCode === check.exitCode;
    if (passed && !observed.stale) {
      return {
        item: { ...item, state: "satisfied" },
        state: "satisfied",
        evidence: [
          `check ${item.id}: command \`${commandLabel(latest.command)}\` exited ${check.exitCode}`,
        ],
      };
    }
    const wanted = check.argv?.join(" ") ?? check.match ?? "(command)";
    let reason: string;
    if (!observed.matched) {
      reason = observed.masked
        ? `the required command \`${wanted}\` was only observed inside a compound/pipelined invocation, whose exit status cannot be attributed`
        : `the required command \`${wanted}\` was not observed as a standalone invocation`;
    } else if (observed.stale) {
      reason = `the required command \`${wanted}\` passed before the last observed mutation, so it must be rerun`;
    } else if (latest?.status === "exit") {
      reason = `the required command \`${wanted}\` did not exit ${check.exitCode} on its latest invocation`;
    } else {
      reason = `the required command \`${wanted}\` has no recorded exit status on its latest invocation`;
    }
    if (!passed && item.unavailableReason) {
      reason = `${reason}; ${item.unavailableReason}`;
    }
    return {
      item: { ...item, state: "pending" },
      state: "pending",
      evidence: [],
      reason,
    };
  }
  if (check.kind === "path") {
    const matched = evidence.changedPaths.find((changed) =>
      pathMatches(changed, check.path),
    );
    if (matched) {
      return {
        item: { ...item, state: "satisfied" },
        state: "satisfied",
        evidence: [`check ${item.id}: changed path ${normalizePath(matched)}`],
      };
    }
    return {
      item: { ...item, state: "pending" },
      state: "pending",
      evidence: [],
      reason: `the required path \`${check.path}\` was not in the attempt's changed files`,
    };
  }
  if (evidence.coverage?.complete === true) {
    return {
      item: { ...item, state: "satisfied" },
      state: "satisfied",
      evidence: [`check ${item.id}: baseline-to-final coverage is complete`],
    };
  }
  return {
    item: { ...item, state: "pending" },
    state: "pending",
    evidence: [],
    reason: "the baseline-to-final evidence coverage is not complete",
  };
}

function todoSummaryOf(row: OrchestratorRunRow): ChildTodoSummary | undefined {
  const attempt = latestAttempt(row);
  const todos = attempt?.todos;
  if (!todos) return undefined;
  return {
    total: todos.total,
    completed: todos.completed,
    cancelled: todos.cancelled,
    open: todos.open,
    cancelledItems: todos.cancelledItems,
    openItems: todos.openItems,
  };
}

/** Evaluate criteria against one attempt's retained evidence + TODO summary. */
export function evaluateAcceptanceCriteria(input: {
  items: readonly OrchestratorAcceptanceItem[];
  evidence: OrchestratorAttemptEvidence | undefined;
  todos: ChildTodoSummary | undefined;
  outcome: "settled" | "failed" | "aborted";
  reviews?: readonly OrchestratorAcceptanceReview[];
  /** Bounded external-policy facts from prior warm rounds. */
  priorPolicyFacts?: readonly PriorPolicyFact[];
}): AcceptanceEvaluation {
  const reportEvidence = input.evidence
    ? evidenceForEvaluation(input.evidence)
    : undefined;
  const reviews = normalizeAcceptanceReviews(input.reviews);
  const criterionReviews = reviews.filter((review) => review.itemId);
  const reviewById = new Map(
    criterionReviews.map((review) => [review.itemId, review]),
  );
  const itemResults: AcceptanceItemEvaluation[] = input.items.map((item) => {
    if (item.check) {
      return reportEvidence
        ? evaluateItem(item, reportEvidence)
        : ({
            item: { ...item, state: "pending" },
            state: "pending",
            evidence: [],
            reason: "no current-attempt evidence was retained",
          } satisfies AcceptanceItemEvaluation);
    }
    const review = reviewById.get(item.id);
    if (!review) {
      return {
        item: { ...item, state: "pending" },
        state: "pending",
        evidence: [],
        reason: "awaiting the parent's own review rationale",
      };
    }
    return {
      item: { ...item, state: "satisfied" },
      state: "satisfied",
      evidence: [`review ${item.id}: ${review.rationale}`],
    };
  });
  const items = itemResults.map((result) => result.item);
  const report = evaluateRowAcceptance({
    outcome: input.outcome,
    todos:
      input.todos ?? {
        total: 0,
        completed: 0,
        cancelled: 0,
        open: 0,
        cancelledItems: [],
        openItems: [],
      },
    checklist: items.map((item) => ({
      id: item.id,
      text: item.text,
      state: item.state,
      ...(item.check ? { machine: true } : {}),
    })),
    ...(reportEvidence ? { evidence: reportEvidence } : {}),
    policyRefusals: [],
    ...(input.priorPolicyFacts && input.priorPolicyFacts.length > 0
      ? { priorPolicyFacts: input.priorPolicyFacts }
      : {}),
    reviewedDiagnostics: reviews
      .map((review) => review.diagnosticId)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  });
  const machineResults = itemResults.filter((result) => result.item.check);
  const machineSatisfied = machineResults.every(
    (result) => result.state === "satisfied",
  );
  const reviewPending = itemResults
    .filter((result) => !result.item.check && result.state !== "satisfied")
    .map((result) => result.item);
  const wholeRow = items.length === 0;
  const reviewRequired = report.status === "review_required";
  const evaluated = report.status === "evaluated" && machineSatisfied;
  const eligible = wholeRow ? reviewRequired : evaluated;
  const reasons: string[] = [...report.reasons];
  for (const result of machineResults) {
    if (result.state !== "satisfied" && result.reason) {
      reasons.push(`check ${result.item.id}: ${result.reason}`);
    }
  }
  if (!eligible && !reviewRequired && reviewPending.length > 0) {
    reasons.push(
      `awaiting parent review for ${reviewPending.map((item) => `\`${item.id}\``).join(", ")}`,
    );
  }
  const evidenceLines = itemResults
    .flatMap((result) => result.evidence)
    .slice(0, MAX_EVALUATION_EVIDENCE_LINES);
  return {
    evaluated,
    eligible,
    reviewRequired,
    reviewPending,
    wholeRow,
    machineSatisfied,
    reviews,
    items,
    itemResults,
    reasons: [...new Set(reasons)].slice(0, 20),
    evidence: evidenceLines,
    report,
  };
}

/**
 * Derive the row's acceptance state from the LATEST attempt's retained
 * evidence. A machine-only checklist can be `evaluated`; a qualitative or
 * absent checklist is `review_required` (the parent's decision), never a
 * machine failure.
 */
export function evaluateRowAcceptanceFromEvidence(
  row: OrchestratorRunRow,
  reviews?: readonly OrchestratorAcceptanceReview[],
): AcceptanceEvaluation {
  const attempt = latestAttempt(row);
  return evaluateAcceptanceCriteria({
    items: row.acceptance.items,
    evidence: attempt?.evidence,
    todos: todoSummaryOf(row),
    outcome: attempt?.outcome === "reported" ? "settled" : "failed",
    ...(reviews ? { reviews } : {}),
  });
}

interface ReportProblem {
  code: string;
  detail: string;
}

function rowReportProblem(
  runId: string,
  rowRef: string,
  row: OrchestratorRunRow,
  attemptId: string | null,
): ReportProblem | undefined {
  if (attemptId === null) {
    // An identity-less legacy row has no attempt report to validate; the
    // separately authorized exception path governs it.
    return undefined;
  }
  const latest = latestAttempt(row);
  if (!latest?.report) {
    return {
      code: "report_missing",
      detail: `The latest attempt (${attemptId}) has no recorded report. Wait for it or retry the row.`,
    };
  }
  if (
    latest.outcome !== "reported" ||
    latest.report.runId !== runId ||
    latest.report.rowRef !== rowRef ||
    latest.report.attemptId !== attemptId
  ) {
    return {
      code: "identity_mismatch",
      detail:
        "The latest report's identity does not match this run/row/attempt; nothing was accepted.",
    };
  }
  if (latest.report.revision !== row.revision) {
    return {
      code: "report_stale",
      detail:
        "The latest recorded report is not current for this row revision (it may have been invalidated by a checklist change). Obtain a new current report.",
    };
  }
  return undefined;
}

function rowAlreadyAccepted(
  row: OrchestratorRunRow,
  attemptId: string | null,
): boolean {
  if (
    row.acceptance.status !== "accepted" ||
    row.acceptance.acceptedAt === undefined ||
    row.acceptance.acceptedRevision === undefined
  ) {
    return false;
  }
  if (attemptId === null) {
    return row.acceptance.legacy === true && row.acceptance.acceptedAttemptId === undefined;
  }
  return (
    row.acceptance.acceptedAttemptId === attemptId &&
    latestAttempt(row)?.report?.revision === row.acceptance.acceptedRevision
  );
}

/** A non-destructive refusal that explains what the parent must decide. */
function refusalForEvaluation(
  evaluation: AcceptanceEvaluation,
  rowRef: string,
  revision: number,
  attemptId: string | null,
): AcceptanceFailure {
  const code = evaluation.reviewRequired ? "reviews_missing" : "evidence_not_evaluated";
  const detail = evaluation.reviewRequired
    ? `Row ${rowRef} is clean, but ${evaluation.reviewPending.length} review-only criterion(s) need the parent's own rationale: ${evaluation.reviewPending
        .map((item) => `\`${item.id}\``)
        .join(", ")}. Call orchestrator_accept with \`reviews\` and evidenceSummary; this is a parent decision, not a user approval.`
    : `${evaluation.reasons.join("; ") || "the latest attempt's evidence does not prove this row"}. The row stays unaccepted; repair the row or report it blocked. A parent rationale never waives a failed/unrun machine check or lost evidence; a genuine exception needs a host-recorded user decision.`;
  return {
    ok: false,
    code,
    text: refusalText(code, detail),
    rowRevision: revision,
    ...(attemptId ? { attemptId } : {}),
  };
}

/** A host-recorded user decision. Never constructed from model input. */
export interface AcceptanceUserDecision {
  authorized: boolean;
  decisionId?: string;
  authorizedAt?: number;
  reason?: string;
  reviewedItemIds?: string[];
}

export type AcceptanceReleaseOutcome =
  | { ok: true; released: boolean }
  | { ok: false; code: string; text: string };

export interface AcceptanceTodoBinding {
  /** The TODO-list revision (distinct from the row revision). */
  revision: number;
  /** The item's stable ref; undefined when the binding is gone. */
  rowRef: string | undefined;
  completed: boolean;
}

export interface AcceptancePorts {
  /** The live run record, read at each step (never a stale capture). */
  run: () => OrchestratorRun | undefined;
  /**
   * Apply the accepted run and the owned TODO completion in ONE synchronous
   * block, after every await and the final re-check. Returning false (or
   * throwing) means the durable commit was not confirmed; acceptance must not
   * be published in that case.
   */
  commit: (
    run: OrchestratorRun,
    acceptedRowRef: string,
  ) => boolean | { ok: boolean; error?: string } | void;
  now?: () => number;
  /** Live child phase, if a child is registered. */
  childPhase?: () => string | undefined;
  /**
   * Idempotent release of a report-ready child. Refuses a child whose report is
   * still being recorded (`starting|running|paused|settling`).
   */
  releaseForAcceptance?: (input: {
    runId: string;
    rowRef: string;
    attemptId: string | null;
  }) => Promise<AcceptanceReleaseOutcome>;
  /**
   * Host-side verification-only checkpoint for a required-Git row. It must NOT
   * accept the row or complete the TODO; it records the exact verified report
   * so `orchestrator_git_handoff` finalize can consume it after Git proof.
   */
  recordVerifiedForGit?: (input: {
    run: OrchestratorRun;
    rowRef: string;
    attemptId: string | null;
    revision: number;
    items: readonly OrchestratorAcceptanceItem[];
    reviews: readonly OrchestratorAcceptanceReview[];
    evidence: readonly string[];
    evidenceSummary: string;
  }) => void;
  /** The captured TODO-list binding and list revision for one row. */
  todoBinding?: (rowRef: string) => AcceptanceTodoBinding;
  /**
   * Genuine host user-decision port (confirmation UI or an authenticated
   * recorded user action). Absent/denied fails closed.
   */
  requestUserAuthorization?: (input: {
    runId: string;
    rowRef: string;
    attemptId: string | null;
    revision: number;
    reason: string;
    evidenceSummary: string;
  }) => Promise<AcceptanceUserDecision | undefined>;
}

export interface AcceptanceSuccess {
  ok: true;
  run: OrchestratorRun;
  row: OrchestratorRunRow;
  attemptId?: string;
  evaluation?: AcceptanceEvaluation;
  authorization?: OrchestratorAcceptanceAuthorization;
  released: boolean;
  text: string;
  details: Record<string, unknown>;
}

export interface AcceptanceFailure {
  ok: false;
  code: string;
  text: string;
  rowRevision?: number;
  attemptId?: string;
}

export type AcceptanceOutcome = AcceptanceSuccess | AcceptanceFailure;

const BUSY_PHASES = new Set(["starting", "running", "paused", "settling"]);

function clean(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function refusalText(code: string, detail: string): string {
  return `Acceptance refused (${code}): ${detail}`;
}

function attemptIdOf(row: OrchestratorRunRow): string | null {
  return latestAttempt(row)?.attemptId ?? null;
}

function bindingMatches(
  left: AcceptanceTodoBinding | undefined,
  right: AcceptanceTodoBinding | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.revision === right.revision &&
    left.rowRef === right.rowRef &&
    left.completed === right.completed
  );
}

function mapAcceptRefusal(refusal: AcceptRowRefusal): string {
  return refusal;
}

/**
 * Run the acceptance gate once. Callers use `createAcceptanceService` so
 * competing calls are serialized; this function itself is safe (it re-reads the
 * live run after every await) but concurrent calls could still both observe the
 * same pre-acceptance revision, so serialization is required for exactly-once
 * commit.
 */
export async function acceptOrchestratorRow(
  request: AcceptanceRequest,
  ports: AcceptancePorts,
): Promise<AcceptanceOutcome> {
  const rowRef = clean(request.rowRef, 20);
  const expectedRunId = clean(request.expectedRunId, 160);
  const evidenceSummary = clean(
    request.evidenceSummary,
    MAX_ACCEPT_EVIDENCE_SUMMARY_CHARS,
  );
  const overrideReason = clean(request.overrideReason, MAX_ACCEPT_REASON_CHARS);
  if (!rowRef) {
    return { ok: false, code: "invalid", text: refusalText("invalid", "`rowRef` is required.") };
  }
  if (!expectedRunId) {
    return {
      ok: false,
      code: "invalid",
      text: refusalText("invalid", "`expectedRunId` is required; read it from orchestrator_status."),
    };
  }
  if (!isRowRevision(request.expectedRevision)) {
    return {
      ok: false,
      code: "invalid",
      text: refusalText(
        "invalid",
        "`expectedRevision` must be the row revision (a non-negative integer) from orchestrator_status.",
      ),
    };
  }
  if (!evidenceSummary) {
    return {
      ok: false,
      code: "invalid",
      text: refusalText(
        "invalid",
        "`evidenceSummary` is required. Describe the evidence you actually reviewed; it is recorded but never used as proof by itself.",
      ),
    };
  }

  const initialRun = ports.run();
  if (!initialRun) {
    return {
      ok: false,
      code: "no_run",
      text: refusalText("no_run", "No Orchestrator run is bound to this session."),
    };
  }
  if (initialRun.runId !== expectedRunId) {
    return {
      ok: false,
      code: "stale_run",
      text: refusalText(
        "stale_run",
        `The live run is ${initialRun.runId}, not ${expectedRunId}. Re-read orchestrator_status.`,
      ),
    };
  }
  const initialRow = runRow(initialRun, rowRef);
  if (!initialRow) {
    return {
      ok: false,
      code: "unknown_row",
      text: refusalText("unknown_row", `Run ${initialRun.runId} has no row ${rowRef}.`),
    };
  }
  // Retired typed-Git rows stay archival: an unaccepted row that still carries
  // a requiredGit/gitHandoff record (or an unreconciled Git repair reason) is
  // held for operator review. It can never be accepted as ordinary work and no
  // override downgrades it.
  const legacyGitHold =
    initialRow.requiredGit !== undefined ||
    initialRow.gitHandoff !== undefined ||
    /git/i.test(initialRow.repairReason ?? "");
  if (legacyGitHold) {
    return {
      ok: false,
      code: "legacy_git_obligation",
      text: refusalText(
        "legacy_git_obligation",
        `Row ${rowRef} carries a retired typed Git obligation. It is preserved as history only: finish the work with ordinary Builder Git, then close the row with orchestrator_skip (unresolved) or start a new scope. Nothing was accepted.`,
      ),
      rowRevision: initialRow.revision,
      ...(attemptIdOf(initialRow) ? { attemptId: attemptIdOf(initialRow)! } : {}),
    };
  }
  const capturedRevision = initialRow.revision;
  const capturedAttemptId = attemptIdOf(initialRow);
  const capturedBinding = ports.todoBinding?.(rowRef);

  if (request.expectedRevision !== capturedRevision) {
    return {
      ok: false,
      code: "stale_revision",
      text: refusalText(
        "stale_revision",
        `Row ${rowRef} is at revision ${capturedRevision}, not ${request.expectedRevision}. Re-read orchestrator_status; the row changed since you looked.`,
      ),
      rowRevision: capturedRevision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }

  // A row that cannot be accepted at all is refused BEFORE any child release:
  // a hold is a wait, a repair reason needs reconciliation, and an unproven
  // stop blocks every transition on the run. The retained child is untouched.
  if (initialRow.hold) {
    return {
      ok: false,
      code: "row_held",
      text: refusalText(
        "row_held",
        `Row ${rowRef} is held (${initialRow.hold.cause}: ${
          initialRow.hold.outstanding.join(", ") || "waiting"
        }). Clear the hold with orchestrator_resume_row before accepting; nothing was released or accepted.`,
      ),
      rowRevision: capturedRevision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }
  if (initialRow.repairReason) {
    return {
      ok: false,
      code: "repair_required",
      text: refusalText(
        "repair_required",
        `Row ${rowRef} needs reconciliation before acceptance: ${initialRow.repairReason}. Nothing was released or accepted.`,
      ),
      rowRevision: capturedRevision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }
  if (stopIsUnproved(initialRun)) {
    return {
      ok: false,
      code: "stop_unproved",
      text: refusalText(
        "stop_unproved",
        `Run ${initialRun.runId} has an unproven stop intent. Reconcile it before accepting anything; nothing was released or accepted.`,
      ),
      rowRevision: capturedRevision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }

  const initialPhase = ports.childPhase?.();
  if (initialPhase && BUSY_PHASES.has(initialPhase)) {
    return {
      ok: false,
      code: "child_busy",
      text: refusalText(
        "child_busy",
        initialPhase === "settling"
          ? `The child's report is still being recorded (phase ${initialPhase}). Wait for it to finish, then accept.`
          : `The child is ${initialPhase}. Acceptance requires a recorded report and no owned child.`,
      ),
      rowRevision: capturedRevision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }

  const legacyIdentityLess =
    initialRow.acceptance.legacy === true && initialRow.attempts.length === 0;
  if (request.expectedAttemptId === null && !legacyIdentityLess) {
    return {
      ok: false,
      code: "missing_attempt_id",
      text: refusalText(
        "missing_attempt_id",
        "`expectedAttemptId: null` is legal only for an identity-less migrated legacy row.",
      ),
      rowRevision: capturedRevision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }
  if (
    request.expectedAttemptId !== null &&
    request.expectedAttemptId !== capturedAttemptId
  ) {
    return {
      ok: false,
      code: "stale_attempt",
      text: refusalText(
        "stale_attempt",
        `\`expectedAttemptId\` must be the latest attempt (${capturedAttemptId ?? "none"}).`,
      ),
      rowRevision: capturedRevision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }

  // Non-destructive validation: nothing is released or prompted until the
  // immutable request, the duplicate state, the recorded report and the
  // evidence/review eligibility have all passed.
  if (rowAlreadyAccepted(initialRow, capturedAttemptId)) {
    return {
      ok: false,
      code: "already_accepted",
      text: refusalText(
        "already_accepted",
        `Row ${rowRef} is already accepted for this attempt/report; nothing was mutated.`,
      ),
      rowRevision: capturedRevision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }
  const initialReportProblem = rowReportProblem(
    expectedRunId,
    rowRef,
    initialRow,
    capturedAttemptId,
  );
  if (initialReportProblem) {
    return {
      ok: false,
      code: initialReportProblem.code,
      text: refusalText(initialReportProblem.code, initialReportProblem.detail),
      rowRevision: capturedRevision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }

  const initialEvaluation =
    capturedAttemptId === null
      ? undefined
      : evaluateRowAcceptanceFromEvidence(initialRow, request.reviews);
  const overrideRequested = overrideReason.length > 0 || legacyIdentityLess;
  const normalQualifies =
    !legacyIdentityLess && initialEvaluation?.eligible === true;
  let authorization: OrchestratorAcceptanceAuthorization | undefined;
  if (overrideRequested && !normalQualifies) {
    if (!ports.requestUserAuthorization) {
      return {
        ok: false,
        code: "authorization_unavailable",
        text: refusalText(
          "authorization_unavailable",
          "This host has no user-decision port, so an exception cannot be authorized. Obtain a new current report whose evidence the row gate can prove; a parent rationale alone never waives a machine check or lost evidence.",
        ),
        rowRevision: capturedRevision,
        ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
      };
    }
    const scope = {
      runId: expectedRunId,
      rowRef,
      attemptId: capturedAttemptId,
      revision: capturedRevision,
    };
    const decision = await ports.requestUserAuthorization({
      runId: expectedRunId,
      rowRef,
      attemptId: capturedAttemptId,
      revision: capturedRevision,
      reason:
        overrideReason ||
        "the user explicitly authorized accepting an identity-less migrated legacy row",
      evidenceSummary,
    });
    if (!decision || decision.authorized !== true) {
      return {
        ok: false,
        code: "authorization_denied",
        text: refusalText(
          "authorization_denied",
          "The user did not authorize this override; the row stays unaccepted.",
        ),
        rowRevision: capturedRevision,
        ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
      };
    }
    const now = ports.now?.() ?? Date.now();
    authorization = {
      decisionId: clean(decision.decisionId, 160) || `host-user-decision-${now.toString(36)}`,
      authorizedAt:
        typeof decision.authorizedAt === "number" && Number.isFinite(decision.authorizedAt)
          ? decision.authorizedAt
          : now,
      reason:
        clean(decision.reason, MAX_ACCEPT_REASON_CHARS) ||
        overrideReason ||
        "the user authorized the override",
      scope,
      ...(decision.reviewedItemIds && decision.reviewedItemIds.length > 0
        ? {
            reviewedItemIds: decision.reviewedItemIds
              .map((entry) => clean(entry, 80))
              .filter(Boolean)
              .slice(0, 50),
          }
        : {}),
    };
    if (!acceptanceAuthorizationMatches(authorization, scope)) {
      return {
        ok: false,
        code: "authorization_invalid",
        text: refusalText(
          "authorization_invalid",
          "The recorded user decision was not scoped to this run/row/attempt/revision.",
        ),
        rowRevision: capturedRevision,
        ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
      };
    }
  } else if (
    !overrideRequested &&
    initialEvaluation &&
    !initialEvaluation.eligible
  ) {
    return refusalForEvaluation(
      initialEvaluation,
      rowRef,
      capturedRevision,
      capturedAttemptId,
    );
  }

  // Only now, after every rejectable validation and any genuine exception
  // authorization, release the report-ready child. A refusal above leaves the
  // retained child and its natural retention deadline untouched.
  let released = false;
  const ownsChild =
    initialPhase !== undefined &&
    initialPhase !== "idle" &&
    initialPhase !== "disposed";
  if (ownsChild && !ports.releaseForAcceptance) {
    return {
      ok: false,
      code: "child_owned",
      text: refusalText(
        "child_owned",
        `This host still owns a child in phase ${initialPhase} and has no release-for-acceptance port; nothing was accepted.`,
      ),
      rowRevision: capturedRevision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }
  if (ownsChild && ports.releaseForAcceptance) {
    const release = await ports.releaseForAcceptance({
      runId: expectedRunId,
      rowRef,
      attemptId: capturedAttemptId,
    });
    if (!release.ok) {
      return {
        ok: false,
        code: release.code,
        text: refusalText(release.code, release.text),
        rowRevision: capturedRevision,
        ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
      };
    }
    released = release.released;
  }

  // ── Final synchronous re-check (after every await) ─────────────────
  const currentRun = ports.run();
  if (!currentRun || currentRun.runId !== expectedRunId) {
    return {
      ok: false,
      code: "stale_run",
      text: refusalText(
        "stale_run",
        "The run changed while acceptance was being prepared; nothing was accepted.",
      ),
      rowRevision: capturedRevision,
    };
  }
  const currentRow = runRow(currentRun, rowRef);
  if (!currentRow) {
    return {
      ok: false,
      code: "unknown_row",
      text: refusalText("unknown_row", `Row ${rowRef} disappeared while acceptance was being prepared.`),
    };
  }
  if (currentRow.revision !== capturedRevision) {
    return {
      ok: false,
      code: "stale_revision",
      text: refusalText(
        "stale_revision",
        `Row ${rowRef} moved from revision ${capturedRevision} to ${currentRow.revision} while acceptance was being prepared; nothing was accepted.`,
      ),
      rowRevision: currentRow.revision,
      ...(attemptIdOf(currentRow) ? { attemptId: attemptIdOf(currentRow)! } : {}),
    };
  }
  if (attemptIdOf(currentRow) !== capturedAttemptId) {
    return {
      ok: false,
      code: "stale_attempt",
      text: refusalText(
        "stale_attempt",
        "A new work round started while acceptance was being prepared; nothing was accepted.",
      ),
      rowRevision: currentRow.revision,
      ...(attemptIdOf(currentRow) ? { attemptId: attemptIdOf(currentRow)! } : {}),
    };
  }
  if (request.expectedAttemptId !== capturedAttemptId) {
    return {
      ok: false,
      code:
        request.expectedAttemptId === null ? "missing_attempt_id" : "stale_attempt",
      text: refusalText(
        request.expectedAttemptId === null ? "missing_attempt_id" : "stale_attempt",
        `\`expectedAttemptId\` must be the latest attempt (${capturedAttemptId ?? "none"}). Use null only for an identity-less migrated legacy row.`,
      ),
      rowRevision: currentRow.revision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }
  const currentLatest = latestAttempt(currentRow);
  const alreadyAccepted =
    currentRow.acceptance.status === "accepted" &&
    currentRow.acceptance.acceptedAt !== undefined &&
    currentRow.acceptance.acceptedRevision !== undefined &&
    (capturedAttemptId === null
      ? currentRow.acceptance.legacy === true &&
        currentRow.acceptance.acceptedAttemptId === undefined
      : currentRow.acceptance.acceptedAttemptId === capturedAttemptId &&
        currentLatest?.report?.revision ===
          currentRow.acceptance.acceptedRevision);
  if (alreadyAccepted) {
    return {
      ok: false,
      code: "already_accepted",
      text: refusalText(
        "already_accepted",
        `Row ${rowRef} is already accepted for this attempt/report; nothing was mutated.`,
      ),
      rowRevision: currentRow.revision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }
  if (capturedAttemptId !== null) {
    if (!currentLatest?.report) {
      return {
        ok: false,
        code: "report_missing",
        text: refusalText(
          "report_missing",
          `The latest attempt (${capturedAttemptId}) has no recorded report. Wait for it or retry the row.`,
        ),
        rowRevision: currentRow.revision,
        attemptId: capturedAttemptId,
      };
    }
    if (
      currentLatest.outcome !== "reported" ||
      currentLatest.report.runId !== expectedRunId ||
      currentLatest.report.rowRef !== rowRef ||
      currentLatest.report.attemptId !== capturedAttemptId
    ) {
      return {
        ok: false,
        code: "identity_mismatch",
        text: refusalText(
          "identity_mismatch",
          "The latest report's identity does not match this run/row/attempt; nothing was accepted.",
        ),
        rowRevision: currentRow.revision,
        attemptId: capturedAttemptId,
      };
    }
    if (currentLatest.report.revision !== currentRow.revision) {
      return {
        ok: false,
        code: "report_stale",
        text: refusalText(
          "report_stale",
          "The latest recorded report is not current for this row revision (it may have been invalidated by a checklist change). Obtain a new current report.",
        ),
        rowRevision: currentRow.revision,
        attemptId: capturedAttemptId,
      };
    }
  }
  const currentBinding = ports.todoBinding?.(rowRef);
  if (!bindingMatches(capturedBinding, currentBinding)) {
    return {
      ok: false,
      code: "todo_changed",
      text: refusalText(
        "todo_changed",
        "The TODO list changed while acceptance was being prepared; nothing was accepted. Re-read the row and retry.",
      ),
      rowRevision: currentRow.revision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }
  const currentPhase = ports.childPhase?.();
  if (currentPhase && BUSY_PHASES.has(currentPhase)) {
    return {
      ok: false,
      code: "child_busy",
      text: refusalText(
        "child_busy",
        `A child is ${currentPhase}; acceptance requires no owned child.`,
      ),
      rowRevision: currentRow.revision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }
  if (currentPhase && currentPhase !== "idle" && currentPhase !== "disposed") {
    return {
      ok: false,
      code: "child_owned",
      text: refusalText(
        "child_owned",
        `A child in phase ${currentPhase} is still owned; release it for acceptance first.`,
      ),
      rowRevision: currentRow.revision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }

  const evaluation =
    capturedAttemptId === null
      ? undefined
      : evaluateRowAcceptanceFromEvidence(currentRow, request.reviews);
  if (!authorization && evaluation && !evaluation.eligible) {
    return refusalForEvaluation(
      evaluation,
      rowRef,
      currentRow.revision,
      capturedAttemptId,
    );
  }

  const acceptedItems = evaluation?.items ?? currentRow.acceptance.items;
  if (request.verificationOnly) {
    if (!ports.recordVerifiedForGit) {
      return {
        ok: false,
        code: "unavailable",
        text: refusalText(
          "unavailable",
          "This host cannot record a verification-only checkpoint; nothing was changed.",
        ),
        rowRevision: currentRow.revision,
        ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
      };
    }
    ports.recordVerifiedForGit({
      run: currentRun,
      rowRef,
      attemptId: capturedAttemptId,
      revision: currentRow.revision,
      items: acceptedItems,
      reviews: request.reviews ?? [],
      evidence: evaluation?.evidence ?? [],
      evidenceSummary,
    });
    return {
      ok: true,
      run: currentRun,
      row: currentRow,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
      ...(evaluation ? { evaluation } : {}),
      released,
      text: `Verified the child work for row ${rowRef} at revision ${currentRow.revision}${
        capturedAttemptId ? ` (attempt ${capturedAttemptId})` : ""
      }; the required Git artifact is still pending. The row is NOT accepted yet: report it complete only after orchestrator_git_handoff finalize proves the exact commit.`,
      details: {
        runId: currentRun.runId,
        rowRef,
        attemptId: capturedAttemptId,
        rowRevision: currentRow.revision,
        verificationOnly: true,
        released,
      },
    };
  }
  const result = acceptRow(currentRun, {
    rowRef,
    expectedRevision: currentRow.revision,
    attemptId: capturedAttemptId,
    items: acceptedItems,
    reviews: request.reviews,
    evidence: [
      ...(evaluation?.evidence ?? []),
      `parent summary (audit only): ${evidenceSummary}`,
    ],
    ...(overrideReason ? { overrideReason } : {}),
    ...(authorization ? { authorization } : {}),
    now: ports.now?.(),
  });
  if (!result.accepted) {
    const code = result.refusal ? mapAcceptRefusal(result.refusal) : "refused";
    return {
      ok: false,
      code,
      text: refusalText(code, "The row acceptance gate refused the request; nothing was accepted."),
      rowRevision: result.rowRevision,
      ...(result.attemptId ? { attemptId: result.attemptId } : {}),
    };
  }

  // Exactly one caller commits: acceptance + owned TODO completion. The
  // durable commit and readback must succeed before acceptance is published.
  let commitFailure: string | undefined;
  try {
    const committed = ports.commit(result.run, rowRef);
    if (committed === false) {
      commitFailure = "the durable commit returned failure";
    } else if (
      committed !== undefined &&
      typeof committed === "object" &&
      committed.ok === false
    ) {
      commitFailure = committed.error ?? "the durable commit failed";
    }
  } catch (error: unknown) {
    commitFailure = error instanceof Error ? error.message : String(error);
  }
  if (commitFailure !== undefined) {
    return {
      ok: false,
      code: "commit_failed",
      text: refusalText(
        "commit_failed",
        `The row decision could not be durably committed/read back (${commitFailure.slice(0, 240)}); nothing was accepted or published.`,
      ),
      rowRevision: currentRow.revision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }
  const acceptedRow = runRow(result.run, rowRef)!;
  const attemptId = result.attemptId;
  return {
    ok: true,
    run: result.run,
    row: acceptedRow,
    ...(attemptId ? { attemptId } : {}),
    evaluation,
    ...(authorization ? { authorization } : {}),
    released,
    text: [
      `Accepted row ${rowRef} at revision ${acceptedRow.revision} (validated revision ${currentRow.revision})${attemptId ? ` for attempt ${attemptId}` : " for an identity-less migrated legacy row"}.`,
      authorization
        ? `Override recorded with host user authorization ${authorization.decisionId}${overrideReason ? `: ${overrideReason}` : ""}.`
        : `Row decision recorded: ${acceptedItems.length === 0 ? "whole-row parent review" : `${acceptedItems.length} checklist item(s), machine checks evaluated from host evidence and parent reviews recorded`}.`,
      released
        ? "The report-ready child was released before the commit."
        : "No owned child remained.",
      "The row's owned TODO item was completed in the same commit. Report the acceptance to the user.",
    ].join(" "),
    details: {
      runId: result.run.runId,
      rowRef,
      attemptId: attemptId ?? null,
      rowRevision: acceptedRow.revision,
      validatedRevision: currentRow.revision,
      acceptedRevision: currentRow.revision,
      released,
      override: Boolean(authorization),
      decision: authorization ? "human_exception" : "parent_review",
      ...(authorization ? { authorizationDecisionId: authorization.decisionId } : {}),
      checks: {
        required: acceptedItems.length,
        satisfied: acceptedItems.filter((item) => item.state === "satisfied")
          .length,
        machineRequired: evaluation?.report.machineRequired ?? 0,
        reviewRequired: evaluation?.report.reviewRequired ?? 0,
        evaluated: evaluation?.evaluated ?? false,
      },
      evidence: evaluation?.evidence ?? [],
    },
  };
}

export interface AcceptanceService {
  /** Serialized acceptance: only one call can commit. */
  accept(request: AcceptanceRequest): Promise<AcceptanceOutcome>;
}

/**
 * Serialize competing acceptance calls. The run/ports are read at execution
 * time, so a queued call validates the state left by the previous one.
 */
export function createAcceptanceService(ports: AcceptancePorts): AcceptanceService {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    accept(request) {
      const run = tail.then(
        () => acceptOrchestratorRow(request, ports),
        () => acceptOrchestratorRow(request, ports),
      );
      tail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}

/**
 * A bounded, read-only line naming the row's OUTSTANDING required checks.
 *
 * Reuses the one evaluator (`evaluateAcceptanceCriteria`, and through it the
 * argv-boundary `classifyCommandMatch`): a masked/compound invocation never
 * satisfies a criterion, and a broad check is named as-is. Review-only items
 * are the parent's and are never described as a child check.
 */
export function describeOutstandingRequiredChecks(input: {
  items: readonly OrchestratorAcceptanceItem[];
  evidence: OrchestratorAttemptEvidence | undefined;
}): string | undefined {
  if (input.items.length === 0) return undefined;
  const evaluation = evaluateAcceptanceCriteria({
    items: input.items,
    outcome: "settled",
    todos: undefined,
    evidence: input.evidence,
  });
  const pending = evaluation.items.filter(
    (item) => item.check !== undefined && item.state !== "satisfied",
  );
  if (pending.length === 0) return undefined;
  return `Outstanding required check(s): ${pending
    .map((item) => `${item.id} (${item.check?.kind})`)
    .join(", ")}.`;
}
