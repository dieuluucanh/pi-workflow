/**
 * Workflow Extension — the ONE per-row work-round budget authority.
 *
 * Every route that can start child work (a fresh `orchestrator_dispatch`, an
 * explicit fresh `orchestrator_retry`, a post-report `orchestrator_continue`,
 * `/orchestrator retry`, `/orchestrator resume` of a reported child and the
 * operator's released-child fresh fallback) delegates the COUNT and the
 * recording of the round to `admitWorkRound`. The tool adapters and the
 * operator never increment, reset or re-derive a budget themselves, so
 * switching routes cannot buy an extra round and a reload cannot forget the
 * history (it is persisted in `OrchestratorRunRow.attempts`).
 *
 * Semantics:
 *   - `maxAttemptsPerRow = 5` means five TOTAL started rounds per row,
 *     including the initial fresh dispatch.
 *   - a fresh retry and a post-report continue draw from the same history;
 *   - an ordinary pause/resume INSIDE an unfinished invocation starts no new
 *     round and is not charged here (the controller's `resume` path never
 *     calls this module);
 *   - a validation/preflight refusal never reaches this module, so it consumes
 *     nothing; a provider failure after launch is already a recorded round and
 *     is never rolled back or double-counted;
 *   - a migrated row whose pre-v2 history is unknown stays unknown: this module
 *     refuses to treat it as "0 used" and never invents historical attempts.
 *
 * The module is pure: it reads a run snapshot, returns the run to persist and
 * never touches the child controller, the clock or the filesystem.
 */

import type {
  OrchestratorAttempt,
  OrchestratorAttemptKind,
  OrchestratorAttemptOutcome,
  OrchestratorRun,
  OrchestratorRunRow,
} from "./orchestrator-run.ts";
import { runRow, startAttempt } from "./orchestrator-run.ts";

/** The one refusal code every capped route returns. */
export const ATTEMPT_CAP_CODE = "attempt_cap" as const;

export type AttemptCapCode = typeof ATTEMPT_CAP_CODE;

/** Why a row cannot be given another round. */
export type RoundAdmissionState = "ok" | "at_cap" | "unknown_history";

/**
 * A trusted, pre-charge feasibility refusal. It names the affected row/action
 * and a stable code, so status/inspect and the disposition path can act on the
 * same fact instead of re-parsing report prose.
 */
export type RoundFeasibilitySource =
  | "declared_contract"
  | "legacy_restriction"
  | "host_policy"
  | "shell_guard"
  | "capability"
  | "unknown";

export const ROUND_FEASIBILITY_CODES = {
  noShellRequiredCommand: "no_shell_required_command",
  requiredCommitForbidden: "required_commit_forbidden",
  missingCapability: "missing_capability",
  unknownCapability: "unknown_capability",
  declaredPolicyRefusal: "declared_policy_refusal",
} as const;

export interface RoundFeasibilityRefusal {
  source: RoundFeasibilitySource;
  code: string;
  text: string;
  remediation: string;
  tool?: string;
  action?: string;
  criterionId?: string;
  contractKey?: string;
}

/**
 * The one machine-identifiable contradiction this module can prove without
 * guessing row intent: a declared shell-free row whose acceptance requires a
 * command, while the child's effective policy exposes no shell runner.
 */
export function rowFeasibilityRefusal(input: {
  rowRef: string;
  shellQuarantine: boolean;
  forbiddenTools: readonly string[];
  tools: readonly string[];
  checks?: readonly { id?: string; check?: { kind?: string } }[];
}): RoundFeasibilityRefusal | undefined {
  const noShell =
    input.shellQuarantine === true ||
    input.forbiddenTools.some((tool) =>
      ["bash", "powershell"].includes(tool.toLowerCase()),
    );
  if (!noShell) return undefined;
  const hasShellRunner = input.tools.some((tool) =>
    ["bash", "powershell"].includes(tool.toLowerCase()),
  );
  if (hasShellRunner) return undefined;
  const commandCheck = (input.checks ?? []).find(
    (item) => item.check?.kind === "command",
  );
  if (!commandCheck) return undefined;
  return {
    source: "declared_contract",
    code: ROUND_FEASIBILITY_CODES.noShellRequiredCommand,
    ...(commandCheck.id ? { criterionId: commandCheck.id } : {}),
    action: "run a required command check",
    text: `Row ${input.rowRef} declares a shell-free contract but its acceptance requires a command check${
      commandCheck.id ? ` (${commandCheck.id})` : ""
    }; the child has no permitted shell runner. Nothing was dispatched and no round was charged.`,
    remediation:
      "Either declare a row without shell (shellQuarantine: false) if the command is intended, add a permitted non-shell check that proves the same item, or close the row undone through the disposition path after the run binds.",
  };
}

/** One persisted round, summarised for refusal/status text. */
export interface RoundHistoryEntry {
  attemptId: string;
  kind: OrchestratorAttemptKind;
  outcome: OrchestratorAttemptOutcome;
  startedAt: number;
  endedAt?: number;
  /** True once this round produced a recorded report. */
  reported: boolean;
}

export interface RowRoundBudget {
  rowRef: string;
  /** Rounds actually observed in the persisted history. 0 when unknown. */
  used: number;
  /** Effective ceiling for this admission (already validated/clamped). */
  max: number;
  /** `max - used`, never negative. */
  remaining: number;
  /** True for a migrated pre-v2 row whose historical count is unknowable. */
  unknown: boolean;
  state: RoundAdmissionState;
  fresh: number;
  continue: number;
  rounds: RoundHistoryEntry[];
  lastKind?: OrchestratorAttemptKind;
  lastOutcome?: OrchestratorAttemptOutcome;
}

/** Read-only audit guidance that is true without knowing the session path. */
export const ATTEMPT_CAP_AUDIT_HINT =
  "Read-only audit: `node scripts/audit-orchestrator-loops.mjs <session.jsonl> [--until <ISO>]` prints this session's dispatches/retries/reports; orchestrator_status is read-only too.";

function safeAttempts(
  row: OrchestratorRunRow | undefined,
): readonly OrchestratorAttempt[] {
  return row && Array.isArray(row.attempts) ? row.attempts : [];
}

function normalizeMax(maxAttemptsPerRow: number | undefined): number {
  if (
    typeof maxAttemptsPerRow !== "number" ||
    !Number.isFinite(maxAttemptsPerRow) ||
    maxAttemptsPerRow < 1
  ) {
    // Fail closed to a single round rather than pretending the cap is off.
    return 1;
  }
  return Math.floor(maxAttemptsPerRow);
}

/**
 * The budget decision for one row. `unknown` rows keep their history UNKNOWN:
 * `used` is 0 only because nothing was observed, and `state` is
 * `unknown_history` so no caller can render it as "zero rounds used".
 */
export function resolveRowRoundBudget(
  row: OrchestratorRunRow | undefined,
  maxAttemptsPerRow: number | undefined,
): RowRoundBudget {
  const max = normalizeMax(maxAttemptsPerRow);
  const rounds: RoundHistoryEntry[] = safeAttempts(row).map((attempt) => ({
    attemptId: attempt.attemptId,
    kind: attempt.kind === "continue" ? "continue" : "fresh",
    outcome: attempt.outcome,
    startedAt: attempt.startedAt,
    ...(typeof attempt.endedAt === "number" ? { endedAt: attempt.endedAt } : {}),
    reported: attempt.outcome === "reported" || attempt.report !== undefined,
  }));
  // A linked recovery row inherits every round already spent by its
  // predecessors: a new row ref is never a fresh budget.
  const inheritedRounds = row?.lineage?.observedRounds ?? 0;
  const used = rounds.length + (Number.isFinite(inheritedRounds) ? inheritedRounds : 0);
  const unknown =
    row?.attemptsUnknown === true || row?.lineage?.unknownHistory === true;
  const last = rounds[rounds.length - 1];
  let state: RoundAdmissionState;
  if (unknown) state = "unknown_history";
  else if (used >= max) state = "at_cap";
  else state = "ok";
  return {
    rowRef: row?.ref ?? "",
    used,
    max,
    remaining: Math.max(0, max - used),
    unknown,
    state,
    fresh: rounds.filter((round) => round.kind === "fresh").length,
    continue: rounds.filter((round) => round.kind === "continue").length,
    rounds,
    ...(last ? { lastKind: last.kind, lastOutcome: last.outcome } : {}),
  };
}

/** `4/5 used (fresh 2, continue 2); last: continue reported`. */
export function describeRoundHistory(budget: RowRoundBudget): string {
  if (budget.unknown) {
    return `history UNKNOWN (migrated pre-v2 row; ${budget.used} recorded round${
      budget.used === 1 ? "" : "s"
    } observed, historical count unknowable)`;
  }
  const parts = [`${budget.used}/${budget.max} used`];
  if (budget.used > 0) {
    parts.push(`fresh ${budget.fresh}, continue ${budget.continue}`);
    if (budget.lastKind) {
      parts.push(
        `last: ${budget.lastKind}${budget.lastOutcome ? ` ${budget.lastOutcome}` : ""}`,
      );
    }
  }
  return parts.join("; ");
}

/**
 * Remaining acceptance items, rendered for the cap refusal. It never changes
 * them and never claims a report is accepted.
 */
export function describeRemainingAcceptance(
  row: OrchestratorRunRow | undefined,
  limit = 5,
): string {
  const items = row?.acceptance?.items ?? [];
  if (items.length === 0) {
    return "no machine acceptance checklist is configured; this row is a whole-row PARENT review (accept with evidenceSummary) unless the evidence is incomplete";
  }
  const open = items.filter(
    (item) => item.state !== "satisfied" && item.state !== "waived",
  );
  if (open.length === 0) {
    return `every acceptance item is satisfied on the current record (status ${row?.acceptance?.status ?? "unknown"}), so accept with evidence instead of another round`;
  }
  const named = open.slice(0, limit).map((item) => {
    const text = (item.text || item.id).replace(/\s+/g, " ").trim();
    return `${item.id || "item"}: ${text}`;
  });
  const extra = open.length > named.length ? ` (+${open.length - named.length} more)` : "";
  return `${open.length} of ${items.length} acceptance items are not satisfied — ${named.join("; ")}${extra}`;
}

/** The `blockedReason` recorded when the cap pauses a run. */
export function attemptCapBlockedReason(
  rowRef: string,
  budget: RowRoundBudget,
): string {
  return budget.unknown
    ? `row ${rowRef} attempt history is unknown (migrated pre-v2 row); the ${budget.max}-round cap cannot be verified, so no further round was started`
    : `row ${rowRef} reached the ${budget.max}-round attempt cap (${describeRoundHistory(budget)}); no further round was started`;
}

/** The user-facing refusal. It names the row, the numbers and the choices. */
export function attemptCapRefusalText(input: {
  run: OrchestratorRun;
  row: OrchestratorRunRow | undefined;
  budget: RowRoundBudget;
}): string {
  const { run, row, budget } = input;
  const ref = row?.ref ?? (budget.rowRef || "?");
  const head = budget.unknown
    ? `Row ${ref} has no verifiable work-round history (migrated pre-v2 row; ${budget.used} round${
        budget.used === 1 ? "" : "s"
      } observed, historical count unknown) and the effective cap is ${budget.max} per row. No further round was started: the row's history is never presented as 0 used and no historical attempt was invented.`
    : `Row ${ref} reached its work-round cap: ${describeRoundHistory(budget)}. The effective limit is maxAttemptsPerRow=${budget.max}, and every route (dispatch/retry/continue/operator resume) draws from the SAME persisted history. No further round was started.`;
  const untouched = `The row is unchanged (revision ${row?.revision ?? 0}, its report and history preserved${
    row?.lastReport ? ", report retained" : ""
  }); run ${run.runId} is paused and no row/TODO/acceptance state was rewritten.`;
  const choices = budget.unknown
    ? "Next permitted action: accept the row through orchestrator_accept only if its current report is genuinely complete with real evidence; otherwise call orchestrator_skip with kind \"unresolved\" and the remaining checks, then continue eligible rows. No user approval is required for a routine cap; raising the setting cannot bypass an unknown history by itself."
    : "Next permitted action: accept the row through orchestrator_accept only if its current report is genuinely complete with evidence; otherwise call orchestrator_skip with kind \"unresolved\" and the remaining checks, then continue eligible rows. A raised workflow.orchestrator.maxAttemptsPerRow is read at the next admission; no round is added silently and nothing is auto-accepted.";
  return [
    head,
    `Remaining acceptance: ${describeRemainingAcceptance(row)}.`,
    untouched,
    ATTEMPT_CAP_AUDIT_HINT,
    choices,
  ].join(" ");
}

/** The run phase/reason a cap refusal must persist (no row mutation). */
export function pauseRunAtAttemptCap(
  run: OrchestratorRun,
  row: OrchestratorRunRow | undefined,
  budget: RowRoundBudget,
  now: number = Date.now(),
): OrchestratorRun {
  const ref = row?.ref ?? (budget.rowRef || "?");
  return {
    ...run,
    phase: "paused",
    blockedReason: attemptCapBlockedReason(ref, budget),
    updatedAt: now,
  };
}

/** A caller-supplied identity/phase guard, evaluated before the charge. */
export type RoundAdmissionGuard =
  | { ok: true }
  | {
      ok: false;
      code?: string;
      text: string;
      /** Same typed fact status/inspect can read; never guessed from prose. */
      refusal?: RoundFeasibilityRefusal;
    };

export interface AdmitWorkRoundInput {
  /** The CURRENT run snapshot: the budget is re-read from it at commit time. */
  run: OrchestratorRun;
  rowRef: string;
  kind: OrchestratorAttemptKind;
  /** Effective limit, already resolved from settings at the commit point. */
  maxAttemptsPerRow: number | undefined;
  instruction: string;
  attemptId?: string;
  sessionId?: string;
  workspaceId?: string;
  cwd?: string;
  /** Fresh dispatches store the instruction; continues keep the stored one. */
  updateInstruction?: boolean;
  now?: number;
  /**
   * Re-validated immediately BEFORE the charge, after the budget read. A
   * refusal consumes no round. Used by the portals for identity/phase fences
   * that must hold even after an await.
   */
  guard?: () => RoundAdmissionGuard;
}

export type AdmitWorkRoundResult =
  | {
      ok: true;
      run: OrchestratorRun;
      attempt: OrchestratorAttempt;
      budget: RowRoundBudget;
    }
  | {
      ok: false;
      /** `attempt_cap` for both an exhausted budget and unknown legacy history. */
      code: string;
      text: string;
      /** True when this refusal was the attempt cap (the run must be paused). */
      cap: boolean;
      /** Typed pre-charge blocker, when the refusal came from one. */
      refusal?: RoundFeasibilityRefusal;
      /** The run to persist; only a cap refusal changes it (phase/reason). */
      run: OrchestratorRun;
      budget: RowRoundBudget;
    };

/**
 * The single work-round admission for every route.
 *
 * Order (deliberate): resolve the row from the CURRENT run → read its persisted
 * budget → refuse at the cap/unknown history WITHOUT touching the row → run the
 * caller's identity guard → only then delegate the one authoritative
 * `startAttempt`. Callers perform their expensive kickoff/contract validation
 * before calling this, so a validation refusal never consumes a round.
 */
export function admitWorkRound(input: AdmitWorkRoundInput): AdmitWorkRoundResult {
  const run = input.run;
  const row = runRow(run, input.rowRef);
  if (!row) {
    const budget = resolveRowRoundBudget(undefined, input.maxAttemptsPerRow);
    return {
      ok: false,
      code: "invalid",
      text: `Unknown row ${input.rowRef}; no work round was started.`,
      cap: false,
      run,
      budget,
    };
  }
  const budget = resolveRowRoundBudget(row, input.maxAttemptsPerRow);
  if (budget.state !== "ok") {
    const paused = pauseRunAtAttemptCap(run, row, budget);
    return {
      ok: false,
      code: ATTEMPT_CAP_CODE,
      text: attemptCapRefusalText({ run: paused, row, budget }),
      cap: true,
      run: paused,
      budget,
    };
  }
  if (input.guard) {
    let guard: RoundAdmissionGuard;
    try {
      guard = input.guard();
    } catch (error: unknown) {
      return {
        ok: false,
        code: "state",
        text: `The round was not started because its identity check failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        cap: false,
        run,
        budget,
      };
    }
    if (!guard.ok) {
      return {
        ok: false,
        code: guard.code ?? "state",
        text: guard.text,
        ...(guard.refusal ? { refusal: guard.refusal } : {}),
        cap: false,
        run,
        budget,
      };
    }
  }
  let started: ReturnType<typeof startAttempt>;
  try {
    started = startAttempt(run, {
      rowRef: row.ref,
      instruction: input.instruction,
      ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      kind: input.kind,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.updateInstruction === undefined
        ? {}
        : { updateInstruction: input.updateInstruction }),
      ...(input.now === undefined ? {} : { now: input.now }),
    });
  } catch (error: unknown) {
    // A rejected identity (duplicate attempt id, a continue with no retained
    // session) records nothing and consumes no round.
    return {
      ok: false,
      code: "record_failed",
      text: `Row ${row.ref}'s work round could not be recorded: ${
        error instanceof Error ? error.message : String(error)
      }. No round was consumed.`,
      cap: false,
      run,
      budget,
    };
  }
  const chargedRow = runRow(started.run, row.ref);
  return {
    ok: true,
    run: started.run,
    attempt: started.attempt,
    budget: resolveRowRoundBudget(chargedRow, budget.max),
  };
}
