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
export const OPERATOR_SCHEMA_VERSION = 6 as const;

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
  now?: () => number;
  /** The live in-process child, when one exists. */
  child?: () => OperatorChildSnapshot | undefined;
  pauseChild?: () => Promise<boolean>;
  resumeChild?: (note?: string) => Promise<boolean>;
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
      const next = terminal
        ? undefined
        : run.rows.find((row) => !settledRefs.has(row.ref));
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
                    "report ready · /orchestrator resume continues the warm session (new round) · /orchestrator retry starts a fresh child · parent accepts with orchestrator_accept",
                  ]
                : []),
              ...(run.blockedReason ? [`blocked: ${run.blockedReason}`] : []),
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
                  : ["every row is done"]),
            ].join("\n"),
          };
        }

        case "pause": {
          if (run.phase === "completed" || run.phase === "cancelled") {
            return fail(verb, `The run is ${run.phase}; it cannot be paused.`);
          }
          if (child?.phase === "paused") {
            return fail(verb, "The run is already paused.");
          }
          if (child?.phase === "reported") {
            return fail(
              verb,
              "The child is report-ready, not running; there is nothing to pause. /orchestrator resume continues it, /orchestrator retry starts a fresh child.",
            );
          }
          if (!child || (child.phase !== "running" && child.phase !== "starting")) {
            return fail(verb, "No live child to pause; the run is already idle.");
          }
          const paused = await ports.pauseChild?.();
          if (!paused) {
            return fail(
              verb,
              "The child could not be paused; the run was left unchanged.",
            );
          }
          ports.setPhase?.("paused");
          return {
            ok: true,
            verb,
            text: "Run paused. The warm child can be resumed; no new row is dispatched.",
          };
        }

        case "resume": {
          if (isTerminalRunPhase(run.phase)) {
            return fail(verb, terminalRunRefusalText(run, "resume"));
          }
          // A held row is waiting, not paused: resume rechecks the hold and
          // returns the legal next action. It never starts a child by itself.
          const heldRows = run.rows.filter((row) => row.hold);
          if (heldRows.length > 0) {
            const held = heldRows.length === 1 ? heldRows[0]! : undefined;
            if (!held) {
              return fail(
                verb,
                `Several rows are held (${heldRows
                  .map((row) => row.ref)
                  .join(", ")}); name the row to recheck.`,
              );
            }
            const resumed = await ports.resumeRow?.({
              rowRef: held.ref,
              expectedRevision: held.revision,
            });
            if (!resumed) {
              return fail(
                verb,
                `Row ${held.ref} is held but no hold recheck is bound; nothing changed.`,
              );
            }
            return resumed.ok
              ? { ok: true, verb, text: resumed.text }
              : fail(verb, resumed.text);
          }
          // A REPORTED child is warm but its settled invocation is over: resume
          // must start a NEW work round through the same continuation admission
          // the parent tool uses. It keeps the stored row instruction and adds
          // only a short continuation note (never the whole instruction in the
          // bounded repair field).
          if (child && child.phase === "reported") {
            const continued = await ports.continueChild?.({});
            if (!continued) {
              return fail(
                verb,
                "No continuation admission is bound; the retained child was left untouched. Use /orchestrator retry for a fresh child.",
              );
            }
            if (!continued.ok) {
              return fail(verb, `Could not continue the warm child: ${continued.text}`);
            }
            // A fast settle/failure can finish the new round before the
            // admission returns. Never repaint the run as `running` then: the
            // run record already carries the round's real outcome.
            const roundOutcome = continued.details?.attemptOutcome;
            if (roundOutcome === undefined || roundOutcome === "running") {
              ports.setPhase?.("running");
            }
            return {
              ok: true,
              verb,
              text: `Continuation admitted on the warm child (new work round).\n${continued.text}`,
            };
          }
          // Only a warm PAUSED child can be resumed in the same invocation; it
          // does not consume a work round and does not start a new report cycle.
          if (child && child.phase === "paused") {
            const resumed = await ports.resumeChild?.();
            if (!resumed) {
              return fail(
                verb,
                "The child could not be resumed; /orchestrator retry starts a fresh one.",
              );
            }
            ports.setPhase?.("running");
            return { ok: true, verb, text: "Child resumed." };
          }
          // A child that is still working or still recording its report cannot
          // be resumed; a fresh child would race that live work.
          if (child && (child.phase === "starting" || child.phase === "running")) {
            return fail(
              verb,
              `The child is still ${child.phase}; wait for its report before resuming or retrying.`,
            );
          }
          if (child && child.phase === "settling") {
            return fail(
              verb,
              "The child settled and its report is still being recorded; wait for report-ready, then /orchestrator resume continues it.",
            );
          }
          const rowRef = target();
          if (!rowRef) {
            return fail(verb, `The run is ${run.phase} and every row is done.`);
          }
          const retried = await ports.retry?.(rowRef);
          if (retried?.ok) {
            return {
              ok: true,
              verb,
              text: `Fresh child started for row ${rowRef} (no warm child was retained).\n${retried.text}`,
            };
          }
          return fail(
            verb,
            retried
              ? `Could not start row ${rowRef}: ${retried.text}`
              : `No child dispatcher is bound; row ${rowRef} stays pending.`,
          );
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
              ...(childLine(child) ? [childLine(child)!] : []),
              ...(child && child.todos.length > 0
                ? [
                    `child todos: ${child.todos
                      .slice(0, 20)
                      .map((item) => `${item.completed ? "✓" : "○"} ${item.text.slice(0, 80)}`)
                      .join(" | ")}`,
                  ]
                : []),
              ...(child?.lastError ? [`child error: ${child.lastError.slice(0, 300)}`] : []),
            ].join("\n"),
          };
        }

        case "say": {
          // The parser already refuses empty and over-long messages, so this
          // text is delivered byte-for-byte and never sliced.
          const text = parsed.text ?? "";
          if (!text) {
            return fail(verb, "Usage: /orchestrator say <message for the child>");
          }
          if (text.length > MAX_SAY_CHARS) {
            return fail(
              verb,
              `The message is ${text.length} characters; the limit is ${MAX_SAY_CHARS}. Nothing was delivered.`,
            );
          }
          if (!child) {
            return fail(
              verb,
              "No Orchestrator child is active; /orchestrator say needs a running or paused child.",
            );
          }
          if (child.phase === "reported") {
            return fail(
              verb,
              "The child's report is ready and its session is retained warm. /orchestrator resume continues it with a new round, or /orchestrator retry starts a fresh child; a plain message is not delivered in that phase.",
            );
          }
          const delivery = await ports.deliver?.(text);
          if (!delivery) return fail(verb, "No child is bound; the message was not sent.");
          if (!delivery.ok) {
            return fail(
              verb,
              `The child could not receive the message: ${delivery.error ?? "unknown"}`,
            );
          }
          return {
            ok: true,
            verb,
            text: delivery.queued
              ? `Message queued for the paused child: ${text}`
              : `Message delivered to the child: ${text}`,
          };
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
  text: string,
  state: OrchestratorInputState,
): OrchestratorInputDecision {
  const value = typeof text === "string" ? text.trim() : "";
  if (value.length === 0) return { action: "allow" };
  if (value.startsWith("/")) return { action: "allow" };
  if (state.childPhase === "running") {
    return { action: "forward" };
  }
  if (state.childPhase === "paused") return { action: "queue" };
  if (state.childPhase === "reported") {
    return {
      action: "refuse",
      notice:
        "The child's report is ready and its session is retained warm for a repair. Use orchestrator_continue (or /orchestrator resume) with a short repair for a new round, /orchestrator retry for a fresh child, or accept the row; a plain message is not delivered in this phase.",
    };
  }
  if (state.childPhase === "starting") {
    // The controller cannot deliver into a session that is still being
    // created; saying "forwarded" would be a lie and drop the prompt.
    return {
      action: "refuse",
      notice:
        "The Build child is starting. Wait until the composer shows Working, then send the note again.",
    };
  }
  if (state.childPhase === "settling") {
    // The report is being recorded right now; abort only applies to
    // starting|running|paused, so offering it here would refuse.
    return {
      action: "refuse",
      notice:
        "The Build child settled and its report is still being recorded. Wait a moment and send the note again, or read /orchestrator status.",
    };
  }
  if (executionOwnsSession({ runPhase: state.runPhase })) {
    return {
      action: "refuse",
      notice:
        "The Orchestrator run is executing between rows, so it still owns this turn. Wait for the next row to start, or read /orchestrator status.",
    };
  }
  return { action: "allow" };
}
