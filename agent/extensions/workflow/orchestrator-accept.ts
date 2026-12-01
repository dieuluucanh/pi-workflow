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
  runRow,
  type AcceptRowRefusal,
  type OrchestratorAcceptanceAuthorization,
  type OrchestratorAcceptanceItem,
  type OrchestratorRun,
  type OrchestratorRunRow,
} from "./orchestrator-run.ts";
import type { OrchestratorAttemptEvidence } from "./orchestrator-evidence.ts";
import {
  evaluateRowAcceptance,
  type ChildReportEvidence,
  type ChildTodoSummary,
  type RowAcceptanceEvaluation,
} from "./orchestrator-report.ts";

export const ACCEPT_SCHEMA_VERSION = 1 as const;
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
  overrideReason?: string;
}

export interface AcceptanceItemEvaluation {
  item: OrchestratorAcceptanceItem;
  state: "satisfied" | "pending";
  evidence: string[];
  reason?: string;
}

export interface AcceptanceEvaluation {
  /** The only state that can pass a normal (non-override) acceptance. */
  evaluated: boolean;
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
    const attempted = evidence.commands.filter((command) =>
      command.command.includes(check.match),
    );
    const passed = attempted.find(
      (command) =>
        command.status === "exit" && command.exitCode === check.exitCode,
    );
    if (passed) {
      return {
        item: { ...item, state: "satisfied" },
        state: "satisfied",
        evidence: [
          `check ${item.id}: command \`${commandLabel(passed.command)}\` exited ${check.exitCode}`,
        ],
      };
    }
    const reason =
      attempted.length === 0
        ? `the required command \`${check.match}\` was not observed`
        : attempted.some(
              (command) =>
                command.status === "exit" && command.exitCode !== check.exitCode,
            )
          ? `the required command \`${check.match}\` did not exit ${check.exitCode}`
          : `the required command \`${check.match}\` has no recorded exit status`;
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
}): AcceptanceEvaluation {
  const reportEvidence = input.evidence
    ? evidenceForEvaluation(input.evidence)
    : undefined;
  const itemResults = input.items.map((item) =>
    reportEvidence
      ? evaluateItem(item, reportEvidence)
      : ({
          item: { ...item, state: "pending" },
          state: "pending",
          evidence: [],
          reason: "no current-attempt evidence was retained",
        } satisfies AcceptanceItemEvaluation),
  );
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
    checklist: items,
    ...(reportEvidence ? { evidence: reportEvidence } : {}),
    policyRefusals: [],
  });
  const reasons: string[] = [...report.reasons];
  for (const result of itemResults) {
    if (result.state !== "satisfied" && result.reason) {
      reasons.push(`check ${result.item.id}: ${result.reason}`);
    }
  }
  if (items.length === 0) {
    reasons.push("no row acceptance checklist is configured");
  }
  const evaluated =
    report.status === "evaluated" &&
    items.length > 0 &&
    itemResults.every((result) => result.state === "satisfied");
  const evidenceLines = itemResults
    .flatMap((result) => result.evidence)
    .slice(0, MAX_EVALUATION_EVIDENCE_LINES);
  return {
    evaluated,
    items,
    itemResults,
    reasons: [...new Set(reasons)].slice(0, 20),
    evidence: evidenceLines,
    report,
  };
}

/**
 * Derive the row's acceptance state from the LATEST attempt's retained
 * evidence. Every item without a machine-checkable requirement stays pending,
 * so a string-only row is explicitly `not evaluated` rather than a vacuous
 * success.
 */
export function evaluateRowAcceptanceFromEvidence(
  row: OrchestratorRunRow,
): AcceptanceEvaluation {
  const attempt = latestAttempt(row);
  return evaluateAcceptanceCriteria({
    items: row.acceptance.items,
    evidence: attempt?.evidence,
    todos: todoSummaryOf(row),
    outcome: attempt?.outcome === "reported" ? "settled" : "failed",
  });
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
   * block, after every await and the final re-check.
   */
  commit: (run: OrchestratorRun, acceptedRowRef: string) => void;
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
  evaluation: AcceptanceEvaluation;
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

  // A report-ready (warm) child must be released before the commit. Row 8
  // connects its `reported` lifecycle through this same idempotent port.
  let released = false;
  if (
    initialPhase &&
    initialPhase !== "idle" &&
    initialPhase !== "disposed" &&
    !ports.releaseForAcceptance
  ) {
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
  if (ports.releaseForAcceptance && initialPhase && initialPhase !== "idle" && initialPhase !== "disposed") {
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

  // The legacy identity-less path always needs a separately authorized
  // override; a normal override needs the same genuine host decision.
  const legacyIdentityLess =
    initialRow.acceptance.legacy === true && initialRow.attempts.length === 0;
  const overrideRequested = overrideReason.length > 0 || legacyIdentityLess;
  let authorization: OrchestratorAcceptanceAuthorization | undefined;
  if (overrideRequested) {
    if (!ports.requestUserAuthorization) {
      return {
        ok: false,
        code: "authorization_unavailable",
        text: refusalText(
          "authorization_unavailable",
          "This host has no user-decision port, so an override cannot be authorized. Obtain a new current report with evidence, or accept only what the evidence proves.",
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

  const evaluation = evaluateRowAcceptanceFromEvidence(currentRow);
  if (!authorization && !evaluation.evaluated) {
    return {
      ok: false,
      code: "evidence_not_evaluated",
      text: refusalText(
        "evidence_not_evaluated",
        `${evaluation.reasons.join("; ")}. Fix the evidence/checklist, obtain a new report, or ask the user to authorize an explicit override.`,
      ),
      rowRevision: currentRow.revision,
      ...(capturedAttemptId ? { attemptId: capturedAttemptId } : {}),
    };
  }

  const result = acceptRow(currentRun, {
    rowRef,
    expectedRevision: currentRow.revision,
    attemptId: capturedAttemptId,
    items: evaluation.items,
    evidence: [
      ...evaluation.evidence,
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

  // Exactly one caller commits: acceptance + owned TODO completion.
  ports.commit(result.run, rowRef);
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
        : `Row checks satisfied against the current attempt's evidence: ${evaluation.items.length}.`,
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
      ...(authorization ? { authorizationDecisionId: authorization.decisionId } : {}),
      checks: {
        required: evaluation.items.length,
        satisfied: evaluation.itemResults.filter((item) => item.state === "satisfied")
          .length,
        evaluated: evaluation.evaluated,
      },
      evidence: evaluation.evidence,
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
