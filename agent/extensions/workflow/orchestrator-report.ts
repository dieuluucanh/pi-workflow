/**
 * Workflow Extension — Orchestrator child settle report (pure).
 *
 * The child's final assistant message is prose, so the parent cannot reliably
 * distinguish a completed row, a policy-blocked last step, and a child that
 * gave up mid-row. This module turns the child's task-local TODO list, the
 * persisted ROW acceptance checklist and the evidence the trusted host observed
 * into a deterministic, bounded report.
 *
 * The report has a structured front block that is never truncated:
 *
 *   Status: settled
 *   Identity: run=run-… row=2 attempt=row-2-attempt-… revision=7
 *   Row acceptance: not evaluated — no row acceptance checklist is configured
 *   Checklist: not configured
 *   Hard constraints: No shell.
 *   Todos: 7/7 completed · 0 cancelled · 0 open
 *   Cancelled: —
 *   Open: —
 *   Evidence: changed 2 files · commands 3 (2 exit0, 1 failed, 0 unknown) · skipped 1 (policy 0) · mutations 4
 *   Evidence coverage: complete
 *
 *   ## Attempt evidence
 *   Changed files since the attempt baseline (2): …
 *   Commands executed: …
 *   Skipped/blocked checks: …
 *
 *   ## Child summary
 *   <bounded child summary>
 *
 * A 100 % child TODO list is NOT row acceptance. `Row acceptance: evaluated`
 * requires a configured all-machine checklist whose every item is satisfied by
 * observed current-attempt evidence with an available attempt baseline and
 * COMPLETE baseline/retention coverage, and no failed, unknown or in-scope
 * skipped check. A checklist item without a machine `check` is REVIEW-ONLY: it
 * is reported as `review required` until the Orchestrator parent records its
 * own bounded rationale on `orchestrator_accept`. A row with no checklist at
 * all is likewise `review required` against its own text. Neither is a machine
 * failure, and neither asks the human for routine approval.
 * Omitted command/skip/mutation records are a coverage gap, not a presentation
 * detail. `Suggested: Complete` is emitted only for an evaluated, fully
 * satisfied row with no external blocker; every other clean row says that the
 * parent must review it or repair it, and an evidence/policy problem says so
 * with the concrete reason.
 *
 * Pure and dependency-free apart from the shared `TodoItem` type/status helper
 * and type-only evidence shapes, so the whole table is unit-tested without a
 * child session.
 */

import {
  itemStatus,
  type TodoItem,
} from "./utils.ts";
import { classifyCommandMatch } from "./orchestrator-command-match.ts";
import type {
  BaselineCoverage,
  EvidenceRetention,
  ObservedCommand,
  ObservedMutation,
  SkippedCheck,
} from "./orchestrator-evidence.ts";

export const MAX_REPORT_SUMMARY_CHARS = 6_000;
export const MAX_REPORT_ITEM_CHARS = 120;
export const MAX_REPORT_ITEMS = 20;
export const MAX_REPORT_LISTED_ITEMS = 12;
export const MAX_REPORT_CHECKLIST_ITEMS = 12;
export const MAX_REPORT_CONSTRAINTS = 12;
export const MAX_REPORT_POLICY_REFUSALS = 3;
export const MAX_REPORT_POLICY_CHARS = 300;
export const MAX_REPORT_CHANGED_PATHS = 20;
export const MAX_REPORT_COMMANDS = 12;
export const MAX_REPORT_SKIPPED = 8;
export const MAX_REPORT_DELIVERY_CHARS = 12_000;

/** The exact guidance the plan wants when acceptance was not evaluated. */
export const NOT_EVALUATED_GUIDANCE =
  "Child slice finished; row acceptance NOT evaluated — parent must review evidence before marking done";

/** The clean-row guidance when the remaining step is parent judgment. */
export const REVIEW_REQUIRED_GUIDANCE =
  "Child slice finished; row acceptance awaits the PARENT's review — decide and accept with orchestrator_accept (no routine user approval needed) or repair the row";

export type ChildOutcome = "settled" | "failed" | "aborted";

export interface ChildReportTodoItem {
  step: number;
  text: string;
}

export interface ChildTodoSummary {
  total: number;
  completed: number;
  cancelled: number;
  /** Pending + in-progress: work the child did not finish. */
  open: number;
  cancelledItems: ChildReportTodoItem[];
  openItems: ChildReportTodoItem[];
}

export interface ChildChecklistItem {
  id: string;
  text: string;
  state: "pending" | "satisfied" | "waived";
  /** True when the item carries a machine-checkable requirement. */
  machine?: boolean;
  /** Structural copy of the row acceptance check (used for scoping). */
  check?: {
    kind: "command" | "path" | "coverage";
    match?: string;
    argv?: string[];
    exitCode?: number;
    path?: string;
  };
}

/** Report identity, including the revision the report was RECORDED against. */
export interface ChildReportIdentity {
  runId: string;
  rowRef: string;
  attemptId: string;
  revision: number;
}

/** Host-observed evidence for the current attempt. */
export interface ChildReportEvidence {
  baseline: {
    kind: "git" | "plain" | "unavailable";
    root?: string;
    head?: string;
    reason?: string;
  };
  changedPaths: readonly string[];
  changedPathsTruncated?: boolean;
  preExistingDirty?: number;
  /** Explicit baseline-comparison completeness; absent legacy evidence is not proof. */
  coverage?: BaselineCoverage;
  commands: readonly ObservedCommand[];
  commandRetention?: EvidenceRetention;
  mutations: readonly ObservedMutation[];
  mutationRetention?: EvidenceRetention;
  skipped: readonly SkippedCheck[];
  skippedRetention?: EvidenceRetention;
  notes?: readonly string[];
}

/**
 * Only the extension's own policy gates produce these prefixes. A failed test,
 * a missing file or a provider error must never be classified as "policy", or
 * the parent would accept a row whose work is genuinely unfinished.
 */
const POLICY_REFUSAL_PATTERN =
  /^(?:Commit|Folder|Write|Read|Permission) policy\b|^Shell guard\b/i;

function cleanText(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Count and label the child's final list, bounded for a prompt-sized block. */
export function summarizeChildTodos(
  todos: readonly TodoItem[] | undefined,
): ChildTodoSummary {
  const items = Array.isArray(todos) ? todos : [];
  let completed = 0;
  let cancelled = 0;
  let open = 0;
  const cancelledItems: ChildReportTodoItem[] = [];
  const openItems: ChildReportTodoItem[] = [];
  items.forEach((item, index) => {
    if (!item || typeof item.text !== "string") return;
    const status = itemStatus(item);
    const entry: ChildReportTodoItem = {
      step:
        typeof item.step === "number" && Number.isFinite(item.step)
          ? item.step
          : index + 1,
      text: cleanText(item.text, MAX_REPORT_ITEM_CHARS),
    };
    if (!entry.text) return;
    if (status === "completed") {
      completed += 1;
      return;
    }
    if (status === "cancelled") {
      cancelled += 1;
      if (cancelledItems.length < MAX_REPORT_ITEMS) cancelledItems.push(entry);
      return;
    }
    open += 1;
    if (openItems.length < MAX_REPORT_ITEMS) openItems.push(entry);
  });
  return {
    total: items.length,
    completed,
    cancelled,
    open,
    cancelledItems,
    openItems,
  };
}

/** True only for a refusal emitted by one of the Workflow policy gates. */
export function isPolicyRefusal(text: unknown): boolean {
  if (typeof text !== "string") return false;
  return POLICY_REFUSAL_PATTERN.test(text.trim());
}

/** Deduplicate, bound and normalise the refusals the controller observed. */
export function normalizePolicyRefusals(
  refusals: readonly string[] | undefined,
  max = MAX_REPORT_POLICY_REFUSALS,
): string[] {
  if (!Array.isArray(refusals)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of refusals) {
    const text = cleanText(raw, MAX_REPORT_POLICY_CHARS);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  // Keep the most recent refusals: an early, already-fixed denial is noise.
  return out.slice(-Math.max(1, max));
}

function formatItems(items: readonly ChildReportTodoItem[]): string {
  if (items.length === 0) return "—";
  const shown = items.slice(0, MAX_REPORT_LISTED_ITEMS);
  const text = shown.map((item) => `${item.step}. ${item.text}`).join(" | ");
  return items.length > shown.length
    ? `${text} | … ${items.length - shown.length} more`
    : text;
}

function statusLine(
  outcome: ChildOutcome,
  todos: ChildTodoSummary,
  reason: string | undefined,
): string {
  if (outcome === "failed") {
    return `failed${reason ? ` — ${cleanText(reason, 300)}` : ""}`;
  }
  if (outcome === "aborted") {
    return `aborted${reason ? ` — ${cleanText(reason, 300)}` : ""}`;
  }
  return todos.open > 0
    ? `settled with ${plural(todos.open, "open step", "open steps")}`
    : "settled";
}

function normalizeChecklist(
  items: readonly ChildChecklistItem[] | undefined,
): ChildChecklistItem[] {
  if (!Array.isArray(items)) return [];
  const out: ChildChecklistItem[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const id = cleanText((raw as { id?: unknown }).id, 60);
    const text = cleanText((raw as { text?: unknown }).text, MAX_REPORT_ITEM_CHARS);
    const state = (raw as { state?: unknown }).state;
    const machine = (raw as { machine?: unknown }).machine;
    if (!id || !text || seen.has(id)) continue;
    seen.add(id);
    const check = (raw as { check?: unknown }).check;
    out.push({
      id,
      text,
      state:
        state === "satisfied" || state === "waived" || state === "pending"
          ? state
          : "pending",
      ...(machine === true ? { machine: true } : {}),
      ...(check && typeof check === "object"
        ? { check: check as ChildChecklistItem["check"] }
        : {}),
    });
  }
  return out;
}

export interface RowAcceptanceEvaluation {
  /**
   * `evaluated` = every machine check is satisfied (and no review-only items
   * remain). `review_required` = the row is clean but needs the parent's own
   * recorded judgment. `not_evaluated` = evidence/check/open-work blocker.
   */
  status: "evaluated" | "review_required" | "not_evaluated";
  /** Concrete, bounded reasons the row is not evaluated (empty when clean). */
  reasons: string[];
  checklistConfigured: boolean;
  required: number;
  satisfied: number;
  waived: number;
  pending: number;
  /** Machine-checkable items and their pending count. */
  machineRequired: number;
  machinePending: number;
  /** Review-only items the parent must decide. */
  reviewRequired: number;
  reviewPending: ChildChecklistItem[];
  unsatisfied: ChildChecklistItem[];
  evidenceAvailable: boolean;
  commandsPassed: number;
  commandsFailed: number;
  commandsUnknown: number;
  skipped: number;
  policySkipped: number;
  /** Background comparison/retention coverage, independent of check outcomes. */
  coverageComplete: boolean;
  coverageReasons: string[];
  commandsObserved: number;
  commandsRetained: number;
  commandsOmitted: number;
  skippedObserved: number;
  skippedRetained: number;
  skippedOmitted: number;
  /** An external (policy/user) gate blocks something; never re-dispatched. */
  externalBlocker: boolean;
  /** In-scope unfinished work: retry with an amended instruction. */
  inScopeBlocker: boolean;
  /**
   * Bounded, non-blocking observations the parent may acknowledge
   * (`todo:<step>` / `command:<n>`). They never satisfy a machine check and
   * never hide required work; they only stop optional diagnostics from
   * forcing `not_evaluated`.
   */
  diagnostics: string[];
}

/**
 * One PRIOR warm attempt's external-policy facts. A canonical child TODO that
 * survives a warm reenter is not fresh in-scope work when the same item was
 * cancelled under this recorded refusal.
 */
export interface PriorPolicyFact {
  attemptId: string;
  refusals: readonly string[];
  cancelled: ReadonlyArray<{ step: number; text: string }>;
}

export interface EvaluateRowAcceptanceInput {
  outcome: ChildOutcome;
  todos: ChildTodoSummary;
  checklist?: readonly ChildChecklistItem[];
  evidence?: ChildReportEvidence;
  policyRefusals?: readonly string[];
  priorPolicyFacts?: readonly PriorPolicyFact[];
  /**
   * Diagnostic ids the parent acknowledged with a rationale on this exact
   * report (`todo:<step>` for an optional cancelled child step, `command:<n>`
   * for a known incidental command). Unknown/required ids stay blocking; this
   * never satisfies a machine check.
   */
  reviewedDiagnostics?: readonly string[];
}

function commandPassed(command: ObservedCommand): boolean {
  return command.status === "exit" && command.exitCode === 0;
}

function commandFailureScopes(
  checklist: readonly ChildChecklistItem[],
): Array<{ match?: string; argv?: string[] }> | undefined {
  const checks = checklist
    .map((item) => item.check)
    .filter(
      (check): check is NonNullable<ChildChecklistItem["check"]> =>
        check?.kind === "command",
    );
  return checks.length > 0 ? checks : undefined;
}

function latestInvocationFor(
  commands: readonly ObservedCommand[],
  check: { match?: string; argv?: string[] },
): ObservedCommand | undefined {
  let latest: ObservedCommand | undefined;
  for (const command of commands) {
    if (classifyCommandMatch(command.command, check).kind === "none") continue;
    if (!latest) {
      latest = command;
      continue;
    }
    const left = command.seq ?? command.observedAt;
    const right = latest.seq ?? latest.observedAt;
    if (left >= right) latest = command;
  }
  return latest;
}

function baselineKindOf(
  evidence: ChildReportEvidence | undefined,
): ChildReportEvidence["baseline"]["kind"] | undefined {
  return evidence?.baseline?.kind;
}

/**
 * Decide whether the current attempt's evidence supports the parent's row
 * checklist. The child's task-local TODOs are informational only: they can
 * block (open work) but can never satisfy a row check.
 */
const HOST_FAILURE_LABEL: Record<string, string> = {
  bootstrap: "child bootstrap/session creation",
  provider: "provider/auth or retry exhaustion",
  execution_timeout: "child execution deadline",
  stalled: "child stalled with no activity",
  tool_budget: "child tool-call budget",
  report_timeout: "report persistence deadline",
};

/** Guidance for a host/infrastructure failure, or undefined for a code cause. */
export function describeHostFailure(
  kind: string | undefined,
): string | undefined {
  if (!kind) return undefined;
  const label = HOST_FAILURE_LABEL[kind];
  if (!label) return undefined;
  return `Host/infrastructure failure (${label}). Remediate the host/provider; amending the row instruction cannot fix it, so do not start another autonomous repair round for the same blocker.`;
}

export function evaluateRowAcceptance(
  input: EvaluateRowAcceptanceInput,
): RowAcceptanceEvaluation {
  const checklist = normalizeChecklist(input.checklist);
  const todos = input.todos;
  const refusals = normalizePolicyRefusals(input.policyRefusals);
  const evidence = input.evidence;
  const commands = Array.isArray(evidence?.commands) ? evidence.commands : [];
  const mutations = Array.isArray(evidence?.mutations) ? evidence.mutations : [];
  const reviewedDiagnostics = new Set(
    (Array.isArray(input.reviewedDiagnostics) ? input.reviewedDiagnostics : []).map(
      (entry) => String(entry ?? "").trim(),
    ),
  );
  const changedPaths = Array.isArray(evidence?.changedPaths)
    ? evidence.changedPaths
    : [];
  const skipped = Array.isArray(evidence?.skipped) ? evidence.skipped : [];
  let commandsPassed = 0;
  let commandsFailed = 0;
  let commandsUnknown = 0;
  let residualFailed = 0;
  let residualUnknown = 0;
  const diagnostics: string[] = [];
  const scopedChecks = commandFailureScopes(checklist);
  if (scopedChecks) {
    // Criterion-aware: only the latest invocation of a DECLARED command check
    // can block. An unrelated probe (a grep miss, a baseline comparison, an
    // earlier failed run replaced by a valid rerun) stays visible as residual
    // and does not veto a different proven requirement.
    for (const check of scopedChecks) {
      const latest = latestInvocationFor(commands, check);
      if (!latest) continue;
      if (latest.status === "exit" && latest.exitCode !== 0) commandsFailed += 1;
      else if (latest.status !== "exit" && latest.status !== "not_run") {
        commandsUnknown += 1;
      }
    }
    for (const command of commands) {
      if (commandPassed(command)) {
        commandsPassed += 1;
        continue;
      }
      const relevant = scopedChecks.some(
        (check) => classifyCommandMatch(command.command, check).kind !== "none",
      );
      if (relevant) continue;
      if (command.status === "exit") residualFailed += 1;
      else if (command.status !== "not_run") residualUnknown += 1;
    }
  } else {
    commands.forEach((command, index) => {
      if (commandPassed(command)) {
        commandsPassed += 1;
        return;
      }
      if (command.status === "exit" && command.exitCode !== 0) {
        const id = `command:${index + 1}`;
        if (reviewedDiagnostics.has(id)) {
          diagnostics.push(`${id} acknowledged as an incidental non-required command`);
          return;
        }
        commandsFailed += 1;
        return;
      }
      // A `not_run` call is a skipped check, classified below by the reason it
      // carries: a policy refusal is external, anything else is in scope.
      if (command.status !== "not_run") commandsUnknown += 1;
    });
  }
  const policySkipped = skipped.filter((entry) => entry.policy).length;
  const nonPolicySkipped = skipped.length - policySkipped;
  const coverage = evidence?.coverage;
  const coverageReasons: string[] = [];
  if (evidence && baselineKindOf(evidence) === "git" && !coverage) {
    coverageReasons.push(
      "the attempt baseline comparison coverage was not recorded, so a complete delta cannot be proved",
    );
  } else if (coverage) {
    if (!coverage.complete) {
      const reasons =
        coverage.reasons.length > 0
          ? coverage.reasons
          : ["the baseline-to-final comparison did not establish complete coverage"];
      for (const reason of reasons) coverageReasons.push(reason);
    }
    if (coverage.truncated && !coverage.reasons.some((entry) => /truncat/i.test(entry))) {
      coverageReasons.push("the baseline comparison was truncated");
    }
  }
  const commandRetention = evidence?.commandRetention;
  if (commandRetention && commandRetention.omitted > 0) {
    coverageReasons.push(
      `${commandRetention.omitted} observed command outcome(s) were omitted from the retained evidence`,
    );
  }
  const skippedRetention = evidence?.skippedRetention;
  if (skippedRetention && skippedRetention.omitted > 0) {
    coverageReasons.push(
      `${skippedRetention.omitted} skipped-check outcome(s) were omitted from the retained evidence`,
    );
  }
  const mutationRetention = evidence?.mutationRetention;
  if (mutationRetention && mutationRetention.omitted > 0) {
    coverageReasons.push(
      `${mutationRetention.omitted} mutation record(s) were omitted from the retained evidence`,
    );
  }
  const coverageComplete = Boolean(
    evidence &&
      baselineKindOf(evidence) === "git" &&
      coverage?.complete &&
      !commandRetention?.truncated &&
      !skippedRetention?.truncated &&
      !mutationRetention?.truncated,
  );
  const satisfied = checklist.filter((item) => item.state === "satisfied").length;
  const waived = checklist.filter((item) => item.state === "waived").length;
  const unsatisfied = checklist.filter((item) => item.state === "pending");
  const machineChecklist = checklist.filter((item) => item.machine === true);
  const reviewChecklist = checklist.filter((item) => item.machine !== true);
  const machinePendingItems = machineChecklist.filter(
    (item) => item.state === "pending",
  );
  const reviewPending = reviewChecklist.filter((item) => item.state === "pending");
  const pending = unsatisfied.length;
  const reasons: string[] = [];
  const externalBlocker = refusals.length > 0 || policySkipped > 0;
  let inScopeBlocker = false;
  const add = (text: string, inScope: boolean): void => {
    reasons.push(text);
    if (inScope) inScopeBlocker = true;
  };

  if (input.outcome !== "settled") {
    add("the child did not settle", false);
  }
  if (todos.total === 0) {
    add("no child TODO list was reported", false);
  }
  if (machinePendingItems.length > 0) {
    add(
      `${machinePendingItems.length} of ${machineChecklist.length} machine-checkable row ${
        machinePendingItems.length === 1 ? "check is" : "checks are"
      } pending`,
      true,
    );
  }
  if (todos.open > 0) {
    add(`${plural(todos.open, "child step is", "child steps are")} still open`, true);
  }
  if (todos.cancelled > 0 && !externalBlocker) {
    const cancelledItems = Array.isArray(todos.cancelledItems)
      ? todos.cancelledItems
      : [];
    const allKnown = cancelledItems.length === todos.cancelled;
    const priorFacts: readonly PriorPolicyFact[] = Array.isArray(
      input.priorPolicyFacts,
    )
      ? input.priorPolicyFacts
      : [];
    const coveredByPriorPolicy = (item: { step: number; text: string }): boolean =>
      priorFacts.some(
        (fact) =>
          fact.refusals.length > 0 &&
          fact.cancelled.some(
            (cancelled) =>
              cancelled.step === item.step && cancelled.text === item.text,
          ),
      );
    const allReviewed =
      allKnown &&
      cancelledItems.every(
        (item) =>
          reviewedDiagnostics.has(`todo:${item.step}`) ||
          coveredByPriorPolicy(item),
      );
    if (allReviewed) {
      diagnostics.push(
        `${plural(todos.cancelled, "cancelled child step was", "cancelled child steps were")} acknowledged as optional or external-policy work`,
      );
    } else {
      add(
        `${plural(todos.cancelled, "child step was", "child steps were")} cancelled without an external policy reason`,
        true,
      );
    }
  }
  const baselineKind = evidence?.baseline?.kind;
  if (!evidence || baselineKind === undefined) {
    add("no current-attempt evidence was collected", false);
  } else if (baselineKind === "plain") {
    add(
      "the row root is a plain (non-git) workspace, so changed-file evidence is unavailable",
      false,
    );
  } else if (baselineKind !== "git") {
    add(
      `the attempt baseline is unavailable${evidence.baseline.reason ? ` (${cleanText(evidence.baseline.reason, 160)})` : ""}`,
      false,
    );
  }
  if (evidence && changedPaths.length === 0 && commands.length === 0 && mutations.length === 0) {
    add("no current-attempt evidence was observed", false);
  }
  if (coverageReasons.length > 0) {
    add(
      `attempt evidence coverage is incomplete (${coverageReasons.join("; ")})`,
      false,
    );
  }
  if (commandsUnknown > 0) {
    add(
      `${plural(commandsUnknown, "observed check has", "observed checks have")} an unknown, cancelled or errored result`,
      true,
    );
  }
  if (commandsFailed > 0) {
    add(
      scopedChecks
        ? `${plural(commandsFailed, "required command failed", "required commands failed")}`
        : `${plural(commandsFailed, "observed command failed", "observed commands failed")}`,
      true,
    );
  }
  if (residualFailed > 0 || residualUnknown > 0) {
    // Visible, not blocking: these did not match any declared check, so the
    // parent reviews them against the row text. They are never promoted into a
    // pass or silently removed from the report.
    diagnostics.push(
      `${plural(
        residualFailed + residualUnknown,
        "incidental command did not exit 0",
        "incidental commands did not exit 0",
      )} (not a declared check; shown for review)`,
    );
  }
  if (nonPolicySkipped > 0) {
    add(
      `${plural(nonPolicySkipped, "check was", "checks were")} skipped for a non-policy reason`,
      true,
    );
  }
  const evidenceAvailable = baselineKind === "git";
  let status: RowAcceptanceEvaluation["status"];
  if (reasons.length > 0) {
    status = "not_evaluated";
  } else if (checklist.length === 0 || reviewPending.length > 0) {
    status = "review_required";
  } else {
    status = "evaluated";
  }
  return {
    status,
    reasons,
    checklistConfigured: checklist.length > 0,
    required: checklist.length,
    satisfied,
    waived,
    pending,
    machineRequired: machineChecklist.length,
    machinePending: machinePendingItems.length,
    reviewRequired: reviewChecklist.length,
    reviewPending,
    unsatisfied,
    evidenceAvailable,
    commandsPassed,
    commandsFailed,
    commandsUnknown,
    skipped: skipped.length,
    policySkipped,
    coverageComplete,
    coverageReasons,
    commandsObserved: commandRetention?.observed ?? commands.length,
    commandsRetained: commandRetention?.retained ?? commands.length,
    commandsOmitted: commandRetention?.omitted ?? 0,
    skippedObserved: skippedRetention?.observed ?? skipped.length,
    skippedRetained: skippedRetention?.retained ?? skipped.length,
    skippedOmitted: skippedRetention?.omitted ?? 0,
    externalBlocker,
    inScopeBlocker,
    diagnostics,
  };
}

/**
 * The deterministic action the parent should take next.
 *
 * This is the two-branch contract: a policy refusal with no open work is an
 * external blocker (never re-dispatch), while in-scope unfinished work is
 * retried with an amended instruction. `Complete` exists only for an evaluated,
 * fully satisfied row: a 100 % child TODO list is never enough.
 */
export function suggestChildAction(
  outcome: ChildOutcome,
  todos: ChildTodoSummary,
  policyRefusals: readonly string[],
  evaluation: RowAcceptanceEvaluation,
): string {
  if (outcome !== "settled") {
    return "The child did not complete. The parent may repair the row with orchestrator_continue/orchestrator_retry when the blocker is resolved, or report it blocked; never accept it as finished.";
  }
  const external = policyRefusals.length > 0 || evaluation.policySkipped > 0;
  if (evaluation.status === "not_evaluated") {
    const detail =
      evaluation.reasons.length > 0 ? ` (${evaluation.reasons.join("; ")}).` : "";
    if (evaluation.inScopeBlocker) {
      return `${NOT_EVALUATED_GUIDANCE}${detail} Unfinished in-scope work remains: repair the row with an amended instruction naming the blocker${
        external ? "; record the policy refusal as an external deviation" : ""
      }.`;
    }
    return `${NOT_EVALUATED_GUIDANCE}${detail}${
      external
        ? " A policy refusal is external: record it as a deviation; do not claim the blocked step passed, and do not ask the user for routine row approval."
        : ""
    }`;
  }
  if (evaluation.status === "review_required") {
    if (!evaluation.checklistConfigured) {
      return `${REVIEW_REQUIRED_GUIDANCE}: no machine checklist is configured, so review the changed files, command exits and skipped checks against the row text. Record your decision in evidenceSummary.${external ? " A policy refusal is external: record it as a deviation, never as a pass." : ""}`;
    }
    const pendingIds = evaluation.reviewPending
      .map((item) => `\`${item.id}\``)
      .join(", ");
    const criterionWord =
      evaluation.reviewPending.length === 1 ? "criterion is" : "criteria are";
    const externalNote = external
      ? " A policy refusal is external: record it as a deviation, never as a pass."
      : "";
    return `${REVIEW_REQUIRED_GUIDANCE}: ${evaluation.reviewPending.length} review-only ${criterionWord} pending (${pendingIds}). Call orchestrator_accept with the \`reviews\` array (one bounded rationale per item) plus evidenceSummary; machine checks are already satisfied.${externalNote}`;
  }
  if (todos.total === 0) {
    return "No child TODO list was reported. Read the summary before accepting; the parent still owns the decision.";
  }
  if (external) {
    return "External blocker (policy). Do not re-dispatch. Record the deviation, then accept the row with your evidenceSummary only if the blocked step is genuinely outside the row and every machine check is satisfied; never claim it passed or ask the user for routine approval.";
  }
  return "Complete. Run the plan's verification for this row if it applies, then call orchestrator_accept with the report's run/attempt ids and ROW revision. No routine user approval is needed.";
}

export interface ChildReportInput {
  outcome: ChildOutcome;
  /** Typed host/infrastructure failure cause, when the controller knows it. */
  failureKind?: string;
  reason?: string;
  summary: string;
  todos: readonly TodoItem[] | undefined;
  policyRefusals?: readonly string[];
  /** Effective row-contract restrictions, echoed so the parent sees them. */
  hardConstraints?: readonly string[];
  /** The persisted row acceptance checklist (the parent's row contract). */
  checklist?: readonly ChildChecklistItem[];
  /** Host-observed evidence for the current attempt. */
  evidence?: ChildReportEvidence;
  /**
   * Report identity including the revision the recording transition produced.
   * Omitted only for a legacy/unrecorded render, which is then labelled.
   */
  identity?: ChildReportIdentity;
}

function normalizeHardConstraints(
  values: readonly string[] | undefined,
): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const text = cleanText(raw, MAX_REPORT_ITEM_CHARS);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= MAX_REPORT_CONSTRAINTS) break;
  }
  return out;
}

function identityLine(identity: ChildReportIdentity | undefined): string {
  if (!identity) {
    return "Identity: run=unknown row=unknown attempt=unknown revision=unrecorded";
  }
  return `Identity: run=${cleanText(identity.runId, 120)} row=${cleanText(identity.rowRef, 20)} attempt=${cleanText(identity.attemptId, 120)} revision=${identity.revision}`;
}

function checklistLine(checklist: readonly ChildChecklistItem[]): string {
  if (checklist.length === 0) {
    return "Checklist: not configured (no row acceptance items)";
  }
  const ordered = [
    ...checklist.filter((item) => item.state === "pending"),
    ...checklist.filter((item) => item.state === "waived"),
    ...checklist.filter((item) => item.state === "satisfied"),
  ];
  const shown = ordered.slice(0, MAX_REPORT_CHECKLIST_ITEMS);
  const parts = shown.map(
    (item) => `${cleanText(item.id, 40)}=${item.state} ${cleanText(item.text, 100)}`,
  );
  if (ordered.length > shown.length) {
    parts.push(`… ${ordered.length - shown.length} more checks (states retained in the run record)`);
  }
  return `Checklist: ${parts.join(" | ")}`;
}

function retentionLabel(
  retention: EvidenceRetention | undefined,
  count: number,
): string {
  if (!retention || retention.omitted === 0) return `${count}`;
  return `${retention.retained}/${retention.observed} retained, ${retention.omitted} omitted`;
}

function evidenceCountsLine(evidence: ChildReportEvidence | undefined): string {
  if (!evidence) return "Evidence: unavailable (no host observation was collected)";
  const changed = evidence.changedPaths.length;
  const commands = evidence.commands;
  let passed = 0;
  let failed = 0;
  let unknown = 0;
  for (const command of commands) {
    if (commandPassed(command)) passed += 1;
    else if (command.status === "exit" && command.exitCode !== 0) failed += 1;
    else unknown += 1;
  }
  const policySkipped = evidence.skipped.filter((entry) => entry.policy).length;
  const changedLabel =
    evidence.baseline.kind === "git"
      ? `${changed} file${changed === 1 ? "" : "s"}${evidence.changedPathsTruncated ? " (truncated)" : ""}`
      : `unavailable (${evidence.baseline.kind})`;
  return `Evidence: changed ${changedLabel} · commands ${retentionLabel(evidence.commandRetention, commands.length)} (${passed} exit0, ${failed} failed, ${unknown} not passing) · skipped ${retentionLabel(evidence.skippedRetention, evidence.skipped.length)} (policy ${policySkipped}) · mutations ${retentionLabel(evidence.mutationRetention, evidence.mutations.length)}`;
}

/**
 * The never-truncated coverage truth line. Missing legacy coverage is
 * explicitly incomplete, never silently treated as a complete comparison.
 */
function coverageLine(evidence: ChildReportEvidence | undefined): string {
  if (!evidence) return "Evidence coverage: unavailable (no host observation was collected)";
  const coverage = evidence.coverage;
  if (evidence.baseline.kind !== "git") {
    return `Evidence coverage: incomplete — changed-file comparison is unavailable for a ${evidence.baseline.kind} root`;
  }
  if (!coverage) {
    return "Evidence coverage: incomplete — the attempt baseline comparison coverage was not recorded";
  }
  if (coverage.complete) {
    const omitted =
      (evidence.commandRetention?.omitted ?? 0) +
      (evidence.skippedRetention?.omitted ?? 0) +
      (evidence.mutationRetention?.omitted ?? 0);
    return omitted > 0
      ? `Evidence coverage: incomplete — ${omitted} structured outcome(s) omitted from the retained record`
      : "Evidence coverage: complete";
  }
  const reasons =
    coverage.reasons.length > 0
      ? coverage.reasons.join("; ")
      : "the baseline-to-final comparison did not establish complete coverage";
  return `Evidence coverage: incomplete — ${cleanText(reasons, 600)}`;
}

/** Display selection: never let later successes evict a non-passing result. */
function commandsForDisplay(
  commands: readonly ObservedCommand[],
  max: number,
): ObservedCommand[] {
  if (commands.length <= max) return [...commands];
  const keep = new Set<number>();
  for (let index = 0; index < commands.length && keep.size < max; index += 1) {
    if (!commandPassed(commands[index]!)) keep.add(index);
  }
  for (let index = commands.length - 1; index >= 0 && keep.size < max; index -= 1) {
    keep.add(index);
  }
  return commands.filter((_command, index) => keep.has(index));
}

function acceptanceLine(evaluation: RowAcceptanceEvaluation): string {
  if (evaluation.status === "evaluated") {
    const waived =
      evaluation.waived > 0 ? `, ${evaluation.waived} waived` : "";
    return `Row acceptance: evaluated — ${evaluation.satisfied}/${evaluation.required} required row checks satisfied${waived}`;
  }
  if (evaluation.status === "review_required") {
    const detail = evaluation.checklistConfigured
      ? `${evaluation.reviewPending.length} review-only criterion(s) need the parent's rationale (${evaluation.reviewPending
          .map((item) => item.id)
          .join(", ")})`
      : "no machine checklist is configured; review the row text against the attempt evidence";
    return `Row acceptance: review required — ${detail}`;
  }
  const reason = evaluation.reasons
    .map((entry) => cleanText(entry, 160))
    .join("; ");
  return `Row acceptance: not evaluated${reason ? ` — ${reason}` : ""}`;
}

/** Bounded evidence excerpt lines. Counts stay in the front block. */
function evidenceExcerptLines(evidence: ChildReportEvidence | undefined): string[] {
  if (!evidence) return [];
  const lines: string[] = [];
  const changed = evidence.changedPaths.slice(0, MAX_REPORT_CHANGED_PATHS);
  if (changed.length > 0) {
    lines.push(
      `Changed files since the attempt baseline (${evidence.changedPaths.length}):`,
    );
    for (const path of changed) lines.push(`- ${cleanText(path, 240)}`);
    if (evidence.changedPaths.length > changed.length) {
      lines.push(
        `- … ${evidence.changedPaths.length - changed.length} more changed files (retained in the run record)`,
      );
    }
  } else if (evidence.baseline.kind !== "git") {
    lines.push(
      `Changed files: unavailable — ${cleanText(evidence.baseline.reason ?? evidence.baseline.kind, 200)}`,
    );
  }
  const commands = commandsForDisplay(evidence.commands, MAX_REPORT_COMMANDS);
  if (commands.length > 0) {
    lines.push(
      `Commands executed (${retentionLabel(evidence.commandRetention, evidence.commands.length)}):`,
    );
    for (const command of commands) {
      const label = `${command.tool} \`${cleanText(command.command, 200)}\`${command.redacted ? " [command redacted]" : ""}${command.commandTruncated ? " [truncated]" : ""}`;
      if (command.status === "exit") {
        const ms =
          command.durationMs === undefined ? "" : ` (${command.durationMs}ms)`;
        lines.push(`- ${label} → exit ${command.exitCode ?? "?"}${ms}`);
      } else {
        const detail = command.detail ? `: ${cleanText(command.detail, 200)}` : "";
        lines.push(`- ${label} → ${command.status}${detail}`);
      }
    }
    if (evidence.commands.length > commands.length) {
      lines.push(
        `- … ${evidence.commands.length - commands.length} more commands (display bounded; the structured record is retained in the run record)`,
      );
    }
    if (evidence.commandRetention?.omitted) {
      lines.push(
        `- … ${evidence.commandRetention.omitted} command outcome(s) were NOT retained; coverage is incomplete and the row is NOT evaluated`,
      );
    }
  }
  if (evidence.skipped.length > 0) {
    lines.push(
      `Skipped/blocked checks (${retentionLabel(evidence.skippedRetention, evidence.skipped.length)}):`,
    );
    for (const entry of evidence.skipped.slice(0, MAX_REPORT_SKIPPED)) {
      lines.push(
        `- ${cleanText(entry.check, 200)} → ${entry.policy ? "policy" : "not run"}: ${cleanText(entry.reason, 200)}`,
      );
    }
    if (evidence.skipped.length > MAX_REPORT_SKIPPED) {
      lines.push(
        `- … ${evidence.skipped.length - MAX_REPORT_SKIPPED} more skipped checks (display bounded; the structured record is retained in the run record)`,
      );
    }
    if (evidence.skippedRetention?.omitted) {
      lines.push(
        `- … ${evidence.skippedRetention.omitted} skipped-check outcome(s) were NOT retained; coverage is incomplete and the row is NOT evaluated`,
      );
    }
  }
  const mutations = evidence.mutations.slice(-MAX_REPORT_LISTED_ITEMS);
  if (mutations.length > 0) {
    lines.push(
      `Mutations recorded by the child tools (${retentionLabel(evidence.mutationRetention, evidence.mutations.length)}): ${mutations
        .map((mutation) => cleanText(mutation.path, 160))
        .join(" | ")}`,
    );
  }
  for (const note of (evidence.notes ?? []).slice(0, 4)) {
    const text = cleanText(note, 200);
    if (text) lines.push(`Note: ${text}`);
  }
  return lines;
}

const SUMMARY_HEADER = "## Child summary";
const EVIDENCE_HEADER = "## Attempt evidence";
const TRUNCATED_EVIDENCE_MARKER =
  "[report bounded: evidence excerpts omitted to stay inside the 12,000-character delivery budget; the counts above and the full attempt evidence (retained in the run record's attempt evidence, persisted under `orchestratorRun`; the status-detail surface is deferred to the status row) are authoritative]";

/**
 * Keep `text` within `budget`, appending a visible marker when characters were
 * omitted. The returned string never exceeds the budget.
 */
function fitText(
  text: string,
  budget: number,
  marker: (omitted: number) => string,
): string {
  if (budget <= 0) return "";
  if (text.length <= budget) return text;
  const probe = marker(text.length);
  if (probe.length >= budget) return `${text.slice(0, Math.max(0, budget - 1))}…`;
  const keep = Math.max(0, budget - probe.length);
  const omitted = text.length - keep;
  return `${text.slice(0, keep)}${marker(omitted)}`;
}

/**
 * Assemble the front block (never truncated), the bounded evidence excerpts and
 * the bounded prose summary inside the delivery budget.
 */
function assembleReport(input: {
  front: string[];
  evidence: string[];
  summary: string;
}): string {
  const cap = MAX_REPORT_DELIVERY_CHARS;
  const frontText = input.front.join("\n");
  const summaryHeader = SUMMARY_HEADER;
  const evidenceHeader = EVIDENCE_HEADER;
  const separators = 8;
  const reserveSummary = 900;
  let excerpts = [...input.evidence];
  let excerptText =
    excerpts.length > 0
      ? `${evidenceHeader}\n${excerpts.join("\n")}`
      : "";
  while (
    excerpts.length > 0 &&
    frontText.length + excerptText.length + reserveSummary + separators > cap
  ) {
    excerpts = [];
  }
  if (excerpts.length === 0 && input.evidence.length > 0) {
    excerptText = `${evidenceHeader}\n${TRUNCATED_EVIDENCE_MARKER}`;
    if (
      frontText.length + excerptText.length + reserveSummary + separators > cap
    ) {
      excerptText = TRUNCATED_EVIDENCE_MARKER;
    }
  }
  const used =
    frontText.length + excerptText.length + summaryHeader.length + separators;
  const summaryBudget = Math.min(
    MAX_REPORT_SUMMARY_CHARS,
    Math.max(0, cap - used),
  );
  const rawSummary = input.summary.trim() || "(no final summary)";
  const summaryText = fitText(
    rawSummary,
    summaryBudget,
    (omitted) =>
      `\n… [truncated: ${omitted} of ${rawSummary.length} summary characters omitted; the full child summary is retained in the run record]`,
  );
  const parts = [frontText];
  if (excerptText) parts.push(excerptText);
  parts.push(`${summaryHeader}\n${summaryText}`);
  return parts.join("\n\n");
}

/**
 * Defensive delivery bound for `wakeParentWithReport`. The structured front
 * block (identity/acceptance/constraints/Todos/counts) is never sliced: over
 * budget, the evidence excerpts are dropped first and only the prose summary is
 * shortened, with a visible marker.
 */
export function boundReportForDelivery(
  report: string,
  cap = MAX_REPORT_DELIVERY_CHARS,
): string {
  if (report.length <= cap) return report;
  const summaryMarker = `\n\n${SUMMARY_HEADER}\n`;
  const evidenceMarker = `\n\n${EVIDENCE_HEADER}\n`;
  const summaryAt = report.indexOf(summaryMarker);
  const evidenceAt = report.indexOf(evidenceMarker);
  const cutCandidates = [summaryAt, evidenceAt].filter((index) => index >= 0);
  const frontEnd =
    cutCandidates.length > 0 ? Math.min(...cutCandidates) : report.length;
  const front = report.slice(0, frontEnd);
  const budget = cap - front.length - summaryMarker.length;
  if (budget <= 0) {
    // A structured block over the whole budget is a builder defect: keep it
    // whole and say so rather than cutting identity or acceptance.
    return report;
  }
  const marker =
    "\n[truncated: report exceeded the 12,000-character delivery budget; the structured identity/acceptance block above is intact, the evidence excerpts were omitted and the full attempt evidence is retained in the run record — retrieve it read-only with `orchestrator_status` and the rowRef/attemptId from the identity block above]";
  const droppedEvidence = evidenceAt >= 0 && (summaryAt < 0 || evidenceAt < summaryAt);
  const summary =
    summaryAt >= 0
      ? report.slice(summaryAt + summaryMarker.length)
      : "";
  const available = Math.max(0, budget - marker.length);
  if (!droppedEvidence && summary.length <= budget) {
    return `${front}${summaryMarker}${summary}`;
  }
  const body = fitText(summary, available, () => marker);
  return `${front}${summaryMarker}${body}${marker}`;
}

/** Build the report that is stored in the run record and wakes the parent. */
/**
 * Bounded ids the parent may acknowledge as optional: cancelled child steps
 * and failed commands that are not declared checks. Never a machine check.
 */
function reviewableDiagnostics(
  todos: ChildTodoSummary,
  evidence: ChildReportEvidence | undefined,
  checklist: readonly ChildChecklistItem[],
): string[] {
  const ids: string[] = [...todos.cancelledItems].map((item) => `todo:${item.step}`);
  const commands = Array.isArray(evidence?.commands) ? evidence.commands : [];
  const declared = checklist.some((item) => item.check?.kind === "command");
  commands.forEach((command, index) => {
    if (command.status === "exit" && command.exitCode !== 0) {
      if (!declared) ids.push(`command:${index + 1}`);
    }
  });
  return [...new Set(ids)].slice(0, 8);
}

export function buildChildReport(input: ChildReportInput): string {
  const todos = summarizeChildTodos(input.todos);
  const refusals = normalizePolicyRefusals(input.policyRefusals);
  const hardConstraints = normalizeHardConstraints(input.hardConstraints);
  const checklist = normalizeChecklist(input.checklist);
  const evaluation = evaluateRowAcceptance({
    outcome: input.outcome,
    todos,
    checklist,
    ...(input.evidence ? { evidence: input.evidence } : {}),
    policyRefusals: refusals,
  });
  const front = [
    `Status: ${statusLine(input.outcome, todos, input.reason)}`,
    identityLine(input.identity),
    acceptanceLine(evaluation),
    checklistLine(checklist),
    ...(hardConstraints.length > 0
      ? [`Hard constraints: ${hardConstraints.join(" | ")}`]
      : []),
    `Todos: ${todos.completed}/${todos.total} completed · ${todos.cancelled} cancelled · ${todos.open} open`,
    `Cancelled: ${formatItems(todos.cancelledItems)}`,
    `Open: ${formatItems(todos.openItems)}`,
    evidenceCountsLine(input.evidence),
    coverageLine(input.evidence),
    ...(reviewableDiagnostics(todos, input.evidence, checklist).length > 0
      ? [
          `Diagnostics (optional; review with orchestrator_accept \`reviews: [{diagnosticId, rationale}]\` if not required): ${reviewableDiagnostics(
            todos,
            input.evidence,
            checklist,
          ).join(", ")}`,
        ]
      : []),
    ...(evaluation.diagnostics.length > 0
      ? [`Diagnostics: ${evaluation.diagnostics.join(" | ")}`]
      : []),
    ...(refusals.length > 0
      ? [`Policy refusals: ${refusals.join(" | ")}`]
      : []),
    `Suggested: ${
      describeHostFailure(input.failureKind) ??
      suggestChildAction(input.outcome, todos, refusals, evaluation)
    }`,
  ];
  return assembleReport({
    front,
    evidence: evidenceExcerptLines(input.evidence),
    summary: String(input.summary ?? ""),
  });
}
