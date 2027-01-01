/**
 * Workflow Extension — the `/orchestrator` operator (single dispatcher).
 *
 * The grammar lives in `orchestrator-command.ts` (verb table, parser, help and
 * completions, all pure). This module owns the EFFECTS:
 *
 *   /orchestrator <verb> [args]   (bare `/orchestrator` enters the mode)
 *
 * `run(args)` parses once and dispatches. Decision 3 guards are read from the
 * table (`requiresMode`, `run`) and applied generically here; each verb's
 * child/phase checks stay inside its own case so their refusal copy is
 * unchanged. There is no `cancel` verb (`stop` is the only cancel) and no
 * aliases — the parser already reports `cancel` as unknown with the `stop`
 * hint.
 *
 * The run is the session's `OrchestratorRun` record plus one in-process Build
 * child. There is no preview, approve, refine or acceptance verb: the plan
 * approval is the only decision. `start` is model-mediated: the port records
 * the plan and sends the kickoff; the model then calls `orchestrator_start`
 * with the rows.
 *
 * Notification-free: every method returns text and the caller notifies.
 */

import {
  formatChildStatusLine,
  modelRefFromLabel,
  sanitizeStatLine,
} from "./child-stats.ts";
import {
  formatOrchestratorHelp,
  MAX_SAY_CHARS,
  ORCHESTRATOR_VERBS,
  orchestratorVerb,
  parseOrchestratorInvocation,
  type OrchestratorVerbName,
} from "./orchestrator-command.ts";
import {
  isTerminalRunPhase,
  latestAttempt,
  runAcceptsNewStart,
  type OrchestratorRun,
  type OrchestratorRunPhase,
} from "./orchestrator-run.ts";
import {
  describeRemainingAcceptance,
  describeRoundHistory,
  resolveRowRoundBudget,
} from "./orchestrator-admission.ts";
import { DEFAULT_MAX_ATTEMPTS_PER_ROW } from "./orchestrator-config.ts";
import { executionOwnsSession } from "./review-policy.ts";
import type { WorkflowMode } from "./workflow-mode.ts";

/**
 * Bumped when the operator's public surface changes shape. 4 = schema-driven
 * grammar (no `cancel`, no aliases, `mode`/`start`/`abort` ports).
 * 5 = phase-based input state (`OrchestratorInputState.runPhase` replaces the
 * record-existence `hasRun`) and `OperatorTodoRow.settled`, so a cancelled row
 * counts as settled in the operator.
 * 6 = the retained `reported` child: `continueChild` continues the warm session
 * through the parent's continue admission, while `retry` stays a fresh child.
 */
export const OPERATOR_SCHEMA_VERSION = 7 as const;

export type OperatorVerb = OrchestratorVerbName | "mode-entry";

export interface OperatorChildSnapshot {
  phase: string;
  /** A pause request is still settling (the report says `pausing`). */
  pausePending?: boolean;
  /** Provider backoff is active (the report says `retrying`). */
  retrying?: boolean;
  ref?: string;
  total?: number;
  modelLabel?: string;
  /** Structured live model, when the child can report one. */
  modelRef?: { provider: string; id: string; thinking?: string };
  stats?: import("./child-stats.ts").ChildRuntimeStats;
  lastTool?: string;
  lastError?: string;
  /** Elapsed active time, already frozen by the caller when paused. */
  elapsedMs?: number;
  todos: Array<{ text: string; completed: boolean }>;
}

export type OperatorView = "auto" | "parent" | "child";

/** One row of the parent's plain TODO list, as the operator sees it. */
export interface OperatorTodoRow {
  ref: string;
  text: string;
  completed: boolean;
  /** The row is terminal (`completed` or `cancelled`), not merely checked. */
  settled?: boolean;
}

/**
 * The public contract between the composition root and the dispatcher.
 *
 * Every port except `run` is optional so a partially wired host still works.
 * `mode` returning `undefined` (unwired) is treated as permissive rather than
 * as "wrong mode"; a wired port is authoritative.
 */
export interface OperatorRuntimePorts {
  run: () => OrchestratorRun | undefined;
  /** The live workflow mode; a wired port gates the mode-required verbs. */
  mode?: () => WorkflowMode;
  /** The live TODO list; completion decides whether a row is done. */
  todos?: () => OperatorTodoRow[];
  /** The live per-row work-round limit, so the operator reads the SAME cap. */
  maxAttemptsPerRow?: () => number;
  /** Local provider/model/outage facts (zero network calls). */
  providerStatusLines?: () => string[];
  now?: () => number;
  /** The live in-process child, when one exists. */
  child?: () => OperatorChildSnapshot | undefined;
  pauseChild?: () => Promise<boolean>;
  resumeChild?: (note?: string) => Promise<boolean>;
  /** Parent run-level pause: fences advancement and quiesces a live child. */
  pauseRun?: (input?: { source?: "operator_pause" | "composer_escape" | "host_pause" | "overlay" }) =>
    Promise<{ ok: boolean; text: string; code?: string; details?: Record<string, unknown> }>;
  /** Parent run-level resume: the one checked over shared decision table. */
  resumeRun?: (input?: {
    source?: "operator_command" | "parent_tool" | "composer";
    note?: string;
    pauseId?: string;
  }) => Promise<{ ok: boolean; text: string; code?: string; details?: Record<string, unknown> }>;
  /**
   * Continue a REPORTED child through the same admission as
   * `orchestrator_continue`: a new work round on the retained session. Never a
   * fresh child and never an independent round/cap increment here.
   */
  continueChild?: (input?: { repair?: string }) => Promise<{
    ok: boolean;
    text: string;
    /** The admitted round's outcome, when it already resolved (fast settle). */
    details?: Record<string, unknown>;
  }>;
  /** Record the approved plan and send the start kickoff (`""` = bare start). */
  start?: (path: string) => Promise<{ ok: boolean; text: string }>;
  /** Abort the live child; `aborted` is false for an idempotent no-op. */
  abort?: (
    reason: string,
  ) => Promise<{ ok: boolean; text: string; aborted: boolean }>;
  stopChild?: () => Promise<void>;
  /** Root conversation submission for the compatibility `say` command. */
  say?: (text: string) => Promise<{ ok: boolean; text: string; code?: string }>;
  /** @deprecated child delivery is never a user-input route. */
  deliver?: (text: string) => Promise<{ ok: boolean; queued?: boolean; error?: string }>;
  view?: () => OperatorView;
  setView?: (view: OperatorView) => void;
  /** Record a run phase change (pause/resume/abort/stop). */
  setPhase?: (phase: OrchestratorRunPhase) => void;
  /**
   * Persist the stop intent before any awaited teardown. Returns the intent id
   * the caller must use for the matching proof-producing recheck.
   */
  beginStop?: (
    source: "operator_stop" | "shutdown" | "mode_exit" | "session_rebind",
  ) => string | undefined;
  /** Recheck the exact persisted stop intent; never starts or replays work. */
  recheckStop?: (intentId: string) => { cancelled: boolean; text: string };
  /** Re-dispatch the current or named row with its stored instruction. */
  retry?: (rowRef?: string) => Promise<{ ok: boolean; text: string }>;
  /** Recheck/clear a held row; starts no child and spends no round. */
  resumeRow?: (input: {
    rowRef: string;
    expectedRevision: number;
  }) => Promise<{ ok: boolean; text: string }>;
}

export interface OperatorResult {
  ok: boolean;
  /** `error` means the invocation never parsed as a verb. */
  verb: OperatorVerb | "error";
  text: string;
}

export interface OperatorRuntime {
  run(args: string): Promise<OperatorResult>;
}

/** Shared no-run guidance: read-only verbs report it, mutating verbs fail. */
const NO_RUN_TEXT =
  "No Orchestrator run is bound yet. Start one with /orchestrator start <path>, or call orchestrator_start with the approved steps. Nothing was launched.";

function modeRefusalText(verb: OrchestratorVerbName): string {
  return `/orchestrator ${verb} is available in Orchestrator mode only. Enter it with /orchestrator (bare) or Tab; no other switch is needed.`;
}

function boundRunRefusalText(run: OrchestratorRun): string {
  return `A run is already bound (${run.runId}); use /orchestrator status to read it, /orchestrator retry to dispatch a row, or /orchestrator stop to cancel it before starting another.`;
}

/** A completed/cancelled run is sealed; only a new run may replace it. */
function terminalRunRefusalText(
  run: OrchestratorRun,
  verb: "retry" | "resume",
): string {
  const action = verb === "resume" ? "resumed" : "retried";
  return `Run ${run.runId} is ${run.phase}; a terminal run cannot be ${action}. Call orchestrator_start with new rows to start a new run.`;
}

function childLine(child: OperatorChildSnapshot | undefined): string | undefined {
  if (!child) return undefined;
  const model =
    child.modelRef ??
    (child.modelLabel ? modelRefFromLabel(child.modelLabel) : undefined);
  // Unlike the one-row footer and the composer border, this is a multi-line
  // report: naming the row and the child's own todo progress is useful and
  // nothing is competing for the width.
  const line = formatChildStatusLine(
    {
      ...(child.ref ? { ref: child.ref } : {}),
      ...(child.total === undefined ? {} : { total: child.total }),
      phase: child.phase,
      ...(child.pausePending === undefined
        ? {}
        : { pausePending: child.pausePending }),
      ...(child.retrying === undefined ? {} : { retrying: child.retrying }),
      ...(model ? { model } : {}),
      ...(child.stats ? { stats: child.stats } : {}),
      ...(child.elapsedMs === undefined ? {} : { elapsedMs: child.elapsedMs }),
      todoDone: child.todos.filter((item) => item.completed).length,
      todoTotal: child.todos.length,
    },
    { showRow: true, showTodoCount: true },
  );
  const error = child.lastError
    ? ` · error: ${sanitizeStatLine(child.lastError).slice(0, 200)}`
    : "";
  return `${line}${error}`;
}

/**
 * Rows that need no further dispatch, keyed by run ref.
 *
 * `settled` (terminal: completed or cancelled) wins when the host supplies it;
 * `completed` is the backward-compatible fallback, so a host that predates the
 * field still counts checked rows. A cancelled row is terminal for row
 * selection, otherwise `next`/retry would pick it forever.
 */
function settledTodoRefs(rows: readonly OperatorTodoRow[]): Set<string> {
  return new Set(
    rows.filter((row) => row.settled ?? row.completed).map((row) => row.ref),
  );
}

export function createOperatorRuntime(ports: OperatorRuntimePorts): OperatorRuntime {
  return {
    async run(args: string): Promise<OperatorResult> {
      const parsed = parseOrchestratorInvocation(args);
      const fail = (verb: OperatorResult["verb"], text: string): OperatorResult => ({
        ok: false,
        verb,
        text,
      });

      // ── Parse errors, mode entry and help come first, before any state. ──
      if (parsed.kind === "error") {
        return { ok: false, verb: "error", text: parsed.text };
      }
      if (parsed.kind === "mode-entry") {
        return { ok: true, verb: "mode-entry", text: formatOrchestratorHelp() };
      }
      if (parsed.kind === "help") {
        return {
          ok: true,
          verb: "help",
          text: formatOrchestratorHelp(parsed.verb),
        };
      }

      const verb = parsed.verb;
      const spec = orchestratorVerb(verb);
      // The parser only yields table verbs; keep a defensive refusal instead of
      // trusting that invariant at runtime.
      if (!spec) {
        return fail(
          "error",
          `Unknown Orchestrator verb "${verb}". Run /orchestrator help for the verb list.`,
        );
      }

      const run = ports.run();
      const child = ports.child?.();
      // The TODO rows are read BEFORE the bound-run guard because `start` may
      // replace a terminal/settled run, and that decision needs them.
      const rows = ports.todos?.() ?? [];
      const settledRefs = settledTodoRefs(rows);

      // ── Decision 3 guards, read from the table (never inferred). ──────
      // A wired `mode` port is authoritative; an unwired one is permissive so
      // a partially wired host does not refuse everything.
      const mode = ports.mode?.();
      if (spec.requiresMode && mode !== undefined && mode !== "orchestrator") {
        return fail(verb, modeRefusalText(verb));
      }
      // `run: "forbidden"` stays the table schema flag for every verb that
      // needs a record; `start` is the documented exception, because it CREATES
      // the run. It may replace a terminal or fully settled run when no child is
      // live; an active run must still be stopped or retried first.
      const replacesBoundRun =
        verb === "start" &&
        !child &&
        run !== undefined &&
        runAcceptsNewStart(run, { childLive: false });
      if (spec.run === "forbidden" && run && !replacesBoundRun) {
        return fail(verb, boundRunRefusalText(run));
      }

      // ── `start` creates (or replaces) the run, so it never reads it. ────
      if (verb === "start") {
        if (!ports.start) {
          return fail(
            verb,
            "No Orchestrator start is bound in this session; nothing was launched.",
          );
        }
        const started = await ports.start(parsed.path ?? "");
        return { ok: started.ok, verb, text: started.text };
      }

      // ── `view` needs no run, so it also comes before the guard. ───────
      if (verb === "view") {
        if (parsed.view) ports.setView?.(parsed.view);
        const current = ports.view?.() ?? "auto";
        const line = childLine(child);
        return {
          ok: true,
          verb,
          text: `View: ${current}${line ? `\n${line}` : "\nNo child is active."}`,
        };
      }

      // ── No-run guard: `status` still answers, everything else refuses. ──
      if (!run) {
        return verb === "status"
          ? { ok: true, verb, text: NO_RUN_TEXT }
          : fail(verb, NO_RUN_TEXT);
      }

      const done = run.rows.filter((row) => settledRefs.has(row.ref)).length;
      const total = run.rows.length;
      // Settled rows (completed or cancelled) are never the next row, and never
      // the retry/resume fallback target. A terminal run has no next row at
      // all: it is sealed, and `orchestrator_start` is its replacement path.
      const terminal = isTerminalRunPhase(run.phase);
      const heldRows = run.rows.filter((row) => row.hold);
      const closedRow = (row: (typeof run.rows)[number]) =>
        Boolean(row.disposition) ||
        row.acceptance.status === "accepted" ||
        Boolean(row.hold) ||
        settledRefs.has(row.ref);
      const next = terminal
        ? undefined
        : run.rows.find((row) => !closedRow(row));
      const maxAttemptsPerRow =
        ports.maxAttemptsPerRow?.() ?? DEFAULT_MAX_ATTEMPTS_PER_ROW;
      // A recorded-but-unreviewed report is a decision point. It is never
      // replaced by "next row" just because currentRef points elsewhere.
      const unreviewed = terminal
        ? []
        : run.rows.filter(
            (row) =>
              row.lastReport !== undefined &&
              row.acceptance.status !== "accepted",
          );
      const reviewRow =
        unreviewed.find((row) => row.ref === run.currentRef) ?? unreviewed[0];
      const target = (): string | undefined =>
        parsed.rowRef || run.currentRef || next?.ref;

      switch (verb) {
        case "status": {
          const line = childLine(child);
          const currentRow = run.currentRef
            ? run.rows.find((row) => row.ref === run.currentRef)
            : undefined;
          return {
            ok: true,
            verb,
            text: [
              `run ${run.runId} · ${run.phase}`,
              run.planPath ? `plan ${run.planPath}` : `standalone: ${run.title}`,
              `${done}/${total} rows done${next ? ` · next ${next.ref}` : ""}`,
              ...(heldRows.length > 0
                ? [
                    `${heldRows.length} held row${heldRows.length === 1 ? "" : "s"}: ${heldRows
                      .map((row) => row.ref)
                      .join(", ")} — waits are not done; recheck a specific row with orchestrator_resume_row`,
                  ]
                : []),
              ...(run.workspaces && run.workspaces.length > 0
                ? [
                    `workspaces: ${run.workspaces
                      .map(
                        (workspace) =>
                          `${workspace.id}=${workspace.root}${workspace.primary ? " (primary)" : ""}`,
                      )
                      .join(" · ")}`,
                  ]
                : []),
              ...(line ? [line] : []),
              ...(child?.phase === "reported"
                ? [
                    "report ready · warm session retained · /orchestrator resume reconciles the boundary decision (no new round) · /orchestrator retry starts a fresh child · parent accepts with orchestrator_accept",
                  ]
                : []),
              ...(run.blockedReason ? [`blocked: ${run.blockedReason}`] : []),
              ...(ports.providerStatusLines?.() ?? []),
              ...(currentRow?.lastReport
                ? [
                    `report (row ${currentRow.ref}):`,
                    currentRow.lastReport.slice(0, 1_200),
                  ]
                : []),
              ...(currentRow
                ? [
                    `rounds: ${describeRoundHistory(
                      resolveRowRoundBudget(currentRow, maxAttemptsPerRow),
                    )} · acceptance: ${currentRow.acceptance.status} · remaining: ${describeRemainingAcceptance(currentRow)}`,
                  ]
                : []),
              ...(reviewRow && reviewRow.ref !== run.currentRef
                ? [
                    `unreviewed report: row ${reviewRow.ref} — read it and accept/continue/retry subject to evidence and cap; do not dispatch another row`,
                  ]
                : []),
              ...(reviewRow
                ? [`next action: review row ${reviewRow.ref}'s recorded report before dispatching new work`]
                : next
                ? [`next row: ${next.ref} — ${next.text.slice(0, 200)}`]
                : terminal
                  ? [
                      done === total
                        ? "every row is settled · no further dispatch · orchestrator_start replaces this run when the user asks for new work"
                        : "no further dispatch for this terminal run · orchestrator_start replaces it when the user asks for new work",
                    ]
                  : heldRows.length > 0
                    ? [`outstanding waits: row ${heldRows.map((row) => row.ref).join(", ")} held — no eligible dispatch; recheck a specific row with orchestrator_resume_row when its blocker is verified`]
                    : ["every row is done"]),
            ].join("\n"),
          };
        }

        case "pause": {
          if (!ports.pauseRun) {
            return fail(
              verb,
              "No parent run-pause operation is bound in this session; the run was left unchanged.",
            );
          }
          const paused = await ports.pauseRun({ source: "operator_pause" });
          return paused.ok
            ? { ok: true, verb, text: paused.text }
            : fail(verb, paused.text);
        }

        case "resume": {
          if (isTerminalRunPhase(run.phase)) {
            return fail(verb, terminalRunRefusalText(run, "resume"));
          }
          if (!ports.resumeRun) {
            return fail(
              verb,
              "No parent run-resume operation is bound in this session; the run was left unchanged.",
            );
          }
          const resumed = await ports.resumeRun({ source: "operator_command" });
          return resumed.ok
            ? { ok: true, verb, text: resumed.text }
            : fail(verb, resumed.text);
        }

        case "abort": {
          if (!child) return fail(verb, "No Orchestrator child is active.");
          if (!ports.abort) {
            return fail(
              verb,
              "No Orchestrator abort is bound in this session; the child was left running.",
            );
          }
          const aborted = await ports.abort("user abort");
          // Only a real abort pauses the run; an idempotent no-op leaves the
          // phase alone (the helper reports `aborted: false`).
          if (aborted.ok && aborted.aborted) ports.setPhase?.("paused");
          return { ok: aborted.ok, verb, text: aborted.text };
        }

        case "stop": {
          // A stop is proven, not assumed. A second stop request rechecks the
          // SAME persisted intent instead of relabelling the run.
          if (run?.stopIntent) {
            const rechecked = ports.recheckStop?.(run.stopIntent.intentId);
            if (!rechecked) {
              return fail(
                verb,
                `Stop intent ${run.stopIntent.intentId} is recorded but no recheck is bound; the run stays stopping.`,
              );
            }
            return { ok: rechecked.cancelled, verb, text: rechecked.text };
          }
          const intentId = ports.beginStop?.("operator_stop");
          await ports.stopChild?.();
          if (!intentId) {
            ports.setPhase?.("cancelled");
            return {
              ok: true,
              verb,
              text: "Run cancelled and the child disposed. Edits and history are preserved.",
            };
          }
          const rechecked = ports.recheckStop?.(intentId);
          if (rechecked?.cancelled) {
            return { ok: true, verb, text: rechecked.text };
          }
          return {
            ok: false,
            verb,
            text: `Stop intent ${intentId} is recorded but the stop is NOT proven: ${
              rechecked?.text ?? "no recheck port is bound"
            }. The run stays stopping; do not start new work.`,
          };
        }

        case "inspect": {
          const rowRef = target();
          if (!rowRef) return fail(verb, "No row is active; pass a row ref.");
          const row = run.rows.find((entry) => entry.ref === rowRef);
          if (!row) return fail(verb, `Unknown row ${rowRef}.`);
          const workspace = run.workspaces?.find(
            (entry) => entry.id === row.workspaceId,
          );
          return {
            ok: true,
            verb,
            text: [
              `row ${row.ref} · ${run.phase}`,
              `root: ${row.cwd ?? workspace?.root ?? "(session root)"}${workspace ? ` (id ${workspace.id}${workspace.primary ? ", primary" : ""})` : ""}`,
              `text: ${row.text.slice(0, 800)}`,
              `instruction: ${(row.instruction ?? "(not dispatched yet)").slice(0, 800)}`,
              `rounds: ${describeRoundHistory(
                resolveRowRoundBudget(row, maxAttemptsPerRow),
              )} · last attempt ${
                latestAttempt(row)?.kind ?? "none"
              } · acceptance: ${row.acceptance.status} · remaining: ${describeRemainingAcceptance(row)}`,
              `last report: ${(row.lastReport ?? "(none)").slice(0, 1_200)}`,
              `evidence: orchestrator_status with rowRef ${row.ref}${
                latestAttempt(row)
                  ? ` and attemptId ${latestAttempt(row)!.attemptId}`
                  : ""
              } (paged, read-only; never falls back to another row)`,
              ...(child && (!child.ref || child.ref === row.ref) && childLine(child)
                ? [childLine(child)!]
                : []),
              ...(child &&
              (!child.ref || child.ref === row.ref) &&
              child.todos.length > 0
                ? [
                    `child todos: ${child.todos
                      .slice(0, 20)
                      .map((item) => `${item.completed ? "✓" : "○"} ${item.text.slice(0, 80)}`)
                      .join(" | ")}`,
                  ]
                : []),
              ...(child && (!child.ref || child.ref === row.ref) && child?.lastError
                ? [`child error: ${child.lastError.slice(0, 300)}`]
                : []),
            ].join("\n"),
          };
        }

        case "say": {
          // Compatibility command for parent steering: the payload goes to the
          // root conversation once, never directly to a Builder and never as a
          // slash command. It is allowed while paused or without a live child.
          const text = parsed.text ?? "";
          if (!text) {
            return fail(verb, "Usage: /orchestrator say <message for the parent Orchestrator>");
          }
          if (text.length > MAX_SAY_CHARS) {
            return fail(
              verb,
              `The message is ${text.length} characters; the limit is ${MAX_SAY_CHARS}. Nothing was delivered.`,
            );
          }
          if (!ports.say) {
            return fail(
              verb,
              "No root-conversation submission is bound; the message was not sent.",
            );
          }
          const submitted = await ports.say(text);
          return submitted.ok
            ? { ok: true, verb, text: submitted.text }
            : fail(verb, submitted.text);
        }

        case "retry": {
          if (isTerminalRunPhase(run.phase)) {
            return fail(verb, terminalRunRefusalText(run, "retry"));
          }
          const rowRef = target();
          if (!rowRef) return fail(verb, "There is no row to retry.");
          // `/orchestrator retry` is ALWAYS the fresh-child path. A retained
          // reported child is released by the fresh-retry admission, never
          // silently reused. For warm repair use `/orchestrator resume`.
          const retried = await ports.retry?.(rowRef);
          return retried?.ok
            ? {
                ok: true,
                verb,
                text: `Fresh child started for row ${rowRef}.\n${retried.text}`,
              }
            : fail(
                verb,
                retried
                  ? `Could not start row ${rowRef}: ${retried.text}`
                  : `No child dispatcher is bound, so row ${rowRef} stays pending.`,
              );
        }

        default: {
          // Unreachable: `start`, `view` and `help` returned above and the
          // switch covers every remaining table verb. Kept so a future verb
          // added to the table fails loudly instead of silently doing nothing.
          const known = ORCHESTRATOR_VERBS.map((entry) => entry.name).join("|");
          return fail(
            verb,
            `Unsupported Orchestrator verb "${verb}". Known verbs: ${known}.`,
          );
        }
      }
    },
  };
}

// ── Input routing (prompt cascade) ───────────────────────────────────

export type OrchestratorChildInputPhase =
  | "idle"
  | "starting"
  | "running"
  | "paused"
  | "settling"
  | "reported"
  | "disposed";

export interface OrchestratorInputState {
  childPhase: OrchestratorChildInputPhase | undefined;
  /**
   * The bound run's phase. Ownership is execution-based: only a `running` run
   * owns prompts between children, so an idle, paused, interrupted, completed
   * or cancelled record never cages the session.
   */
  runPhase?: OrchestratorRunPhase;
}

export type OrchestratorInputDecision =
  | { action: "allow" }
  | { action: "forward" }
  | { action: "queue" }
  | { action: "refuse"; notice: string };

/**
 * Decide what a user prompt means while an Orchestrator run is bound.
 *
 * - a slash command always passes through (its own guard may still refuse it);
 * - prose while a child runs is forwarded to that child (steer);
 * - prose while the child is paused is queued for the next resume;
 * - prose while a report is ready on a retained warm child is refused: the
 *   next round only starts through the explicit continue admission (a short
 *   repair) or a fresh retry, never by talking past the decision;
 * - prose while the child starts or settles is refused with a short notice: the
 *   controller cannot accept a delivery in either phase;
 * - prose while the run still owns execution (`running` between rows) is
 *   refused with a short wait/status notice;
 * - every other run phase (idle, paused, interrupted, completed, cancelled)
 *   allows the prompt, because a dormant or terminal record never cages the
 *   session — the parent answers and may start a replacement run.
 *
 * Ownership is shared with mode switching and Reviewer admission through
 * `executionOwnsSession()`, so the three cannot drift.
 */
export function orchestratorInputDecision(
  _text: string,
  _state: OrchestratorInputState,
): OrchestratorInputDecision {
  // The user talks to ONE root session. Every ordinary prompt (question,
  // progress request, correction, steering, follow-up, RPC or attachment)
  // reaches the parent Orchestrator exactly once through the SDK's normal
  // prompt path. Nothing is forwarded to, queued for or refused on behalf of
  // the Builder here; only the parent's deliberate orchestrator_steer tool
  // sends a scoped instruction downstream. Slash commands keep their own
  // parsing/guards in the command layer.
  return { action: "allow" };
}
