/**
 * Workflow Extension — in-process Build child lifecycle.
 *
 * One child at a time. The controller owns start, settle, pause, resume, abort,
 * timeout and user steering. It never verifies or accepts a row; the parent
 * orchestration service does that from `onSettled`.
 */

import {
  isOrchestratorKickoffOverflow,
} from "./orchestrator-child-contract.ts";
import { formatActionLabel } from "./review.ts";
import type { ReviewLineKind } from "./review.ts";
import type { InProcessChildSession } from "./in-process-child.ts";
import type { ChildModelRef, ChildRuntimeStats } from "./child-stats.ts";
import {
  isPolicyRefusal,
  normalizePolicyRefusals,
} from "./orchestrator-report.ts";
import {
  commandFromEnd,
  commandFromStart,
  isCommandTool,
  mutationFromEnd,
  retainObservedCommands,
  retainSkippedChecks,
  unfinishedCommand,
  type EvidenceRetention,
  type HostRefusalFact,
  type ObservedCommand,
  type ObservedMutation,
  type PendingCommand,
  type SkippedCheck,
} from "./orchestrator-evidence.ts";
import type { TodoItem } from "./utils.ts";
import type { OrchestratorFailureKind } from "./orchestrator-run.ts";
import type { NestedRunPortLease } from "./director-nested-run-port.ts";
import { requestChildStop } from "./child-session-control.ts";
import {
  createStallWatch,
  DEFAULT_STALL_TIMEOUT_MS,
  type StallTimerFactory,
  type StallWatch,
} from "./stall-watch.ts";
import type { PerfRecorder, PerfSpan } from "./orchestrator-perf.ts";

/**
 * The one deadline-nudge text. It names the observed progress and the row's
 * outstanding checks, and it explicitly does NOT treat a quiet model or a
 * running check as failure. Pure so a test can assert the composition without
 * waiting on a timer.
 */
export function formatDeadlineNudge(input: {
  leftSeconds: number;
  activeSeconds: number;
  progressAgeSeconds?: number;
  advisory?: string;
}): string {
  const progress =
    input.progressAgeSeconds === undefined
      ? "no progress observed yet"
      : `last observed progress ${input.progressAgeSeconds}s ago`;
  return [
    `[deadline] About ${input.leftSeconds}s remain in this work round (active ${input.activeSeconds}s; ${progress}).`,
    input.advisory ? input.advisory : "",
    "A quiet model or a check that is still running is NOT a failure.",
    "Do not start another broad suite and do not replace a broad required check with a narrower one; prefer recording your report with the evidence you already have, or run one targeted check, then settle.",
  ]
    .filter(Boolean)
    .join(" ");
}

export type OrchestratorChildPhase =
  | "idle"
  | "starting"
  | "running"
  | "paused"
  | "settling"
  | "reported"
  | "disposed";

/**
 * One authority for "does a child still own this session?".
 *
 * `reported` is owned: the child/session is retained warm for a continuation,
 * so completion, acceptance and worktree-mutation gates must all treat it like
 * any other owned phase. `idle`/`disposed` own nothing. Every phase list in the
 * extension (dispatch, completion, input, operator, activity, exclusion) reads
 * these predicates instead of hard-coding a union that can drift.
 */
export const ORCHESTRATOR_CHILD_OWNED_PHASES: readonly OrchestratorChildPhase[] = [
  "starting",
  "running",
  "paused",
  "settling",
  "reported",
];

/** Phases in which the child is actually executing (a report is not ready yet). */
export const ORCHESTRATOR_CHILD_LIVE_PHASES: readonly OrchestratorChildPhase[] = [
  "starting",
  "running",
  "paused",
  "settling",
];

export function orchestratorChildOwned(
  phase: OrchestratorChildPhase | undefined,
): boolean {
  return phase !== undefined && ORCHESTRATOR_CHILD_OWNED_PHASES.includes(phase);
}

export function orchestratorChildLive(
  phase: OrchestratorChildPhase | undefined,
): boolean {
  return phase !== undefined && ORCHESTRATOR_CHILD_LIVE_PHASES.includes(phase);
}

export function orchestratorChildReported(
  phase: OrchestratorChildPhase | undefined,
): boolean {
  return phase === "reported";
}

export interface OrchestratorChildState {
  phase: OrchestratorChildPhase;
  taskId?: string;
  attemptId?: string;
  sessionId?: string;
  /**
   * Effective row-contract identity the child was created with. A continuation
   * must revalidate it; a toolset-changing amendment requires a fresh child.
   */
  contractKey?: string;
  /** The model the child ACTUALLY runs (follows a live switch). */
  modelLabel?: string;
  /** Thinking level of the live child, when the session reports one. */
  thinking?: string;
  /** Context window usage and cumulative tokens, when observable. */
  stats?: ChildRuntimeStats;
  ref?: string;
  total?: number;
  startedAt?: number;
  /** Set while paused, so elapsed time freezes instead of draining. */
  pausedAt?: number;
  /** A pause request is still settling; the child is warm but not idle yet. */
  pausePending?: boolean;
  /** A provider retry/backoff is active; the run has not failed. */
  retrying?: boolean;
  lastTool?: string;
  todos: TodoItem[];
  lastError?: string;
  /** When the current settle started; the report has a bounded window. */
  settlingAt?: number;
  /** Bounded policy refusals the child hit (commit/folder/write/read/shell). */
  policyRefusals?: string[];
  /** When the post-report warm retention started (phase `reported`). */
  reportedAt?: number;
  /** When the warm retention expires and the child is released. */
  continueUntil?: number;
  /** Why the last owned child was released, so copy cannot imply "always". */
  lastRelease?: {
    attemptId?: string;
    reason:
      | "grace_expired"
      | "accept"
      | "fresh_retry"
      | "abort"
      | "stop"
      | "handoff"
      | "parent_work"
      | "dispose";
    at: number;
  };
}

/** The outcome of one re-prompt attempt on a held child. */
export type ChildReenterResult =
  | { ok: true; attemptId: string }
  | {
      ok: false;
      code:
        | "phase"
        | "instruction_too_long"
        | "superseded"
        | "record_failed"
        | "prompt_failed"
        /** The shared per-row work-round cap refused the round (row 9). */
        | "attempt_cap";
      text: string;
    };

export interface ChildStartOptions {
  /**
   * Authoritative fresh-round admission, invoked by the controller AFTER the
   * child was created/adopted and every pause/model preflight succeeded but
   * BEFORE `running` is published, the event subscription is installed or the
   * prompt is sent.
   *
   * That is the same commit slot `ChildReenterOptions.admit` uses for a
   * continue round, so both routes record the one work round at the moment it
   * actually starts and a preflight refusal consumes nothing. A refusal
   * releases the unlaunched child and returns without prompting; the round
   * budget/history is the admission callback's responsibility.
   */
  admit?: (input: {
    attemptId: string;
    kind: "fresh";
  }) => { ok: true } | { ok: false; code?: string; text: string };
}

export interface ChildReenterOptions {
  /**
   * New unique work-round identity. Required for a reported child (a continue
   * round is new even though the session is retained); a paused in-invocation
   * repair keeps the current attempt and consumes no round.
   */
  attemptId?: string;
  /**
   * Authoritative round admission for a reported continue, invoked by the
   * controller AFTER every validation await and BEFORE it advances the round
   * fence, publishes `running`, subscribes or prompts.
   *
   * That ordering is the fix for the lost fast-continue settlement: a child
   * whose prompt emits `agent_settled` (or rejects) synchronously can only do so
   * once the new work round is already recorded, so the report/failure belongs
   * to the new attempt instead of being refused as stale. A refusal or throw
   * consumes nothing, leaves the retained child/report/timer untouched and no
   * prompt is sent. Ignored for a paused in-invocation repair (no new round).
   */
  admit?: (input: {
    attemptId: string;
    kind: "continue" | "repair";
  }) => { ok: true } | { ok: false; code?: string; text: string };
}

export interface OrchestratorChildOp {
  op: "new";
  kind: ReviewLineKind;
  text: string;
}

export interface CreateChildInput {
  sessionId: string;
  taskId: string;
  attemptId: string;
  ref: string;
  total: number;
  /** The effective row-contract identity the child's tools were filtered by. */
  contractKey?: string;
  /** Absolute root this row targets; defaults to the session root. */
  cwd?: string;
  /** The declared workspace behind `cwd`, for the prompt only. */
  workspace?: { id: string; root: string };
}

export interface StartChildInput extends CreateChildInput {
  repair?: string;
}

export interface ChildSettledInput {
  taskId: string;
  attemptId: string;
  summary: string;
  toolCalls: number;
  durationMs: number;
  /** The child's final task-local list, snapshotted for the report. */
  todos: TodoItem[];
  /** Policy refusals observed while the child ran (bounded). */
  policyRefusals: string[];
  /** Host-observed commands/mutations/skipped checks for THIS attempt. */
  evidence: ChildAttemptEvidence;
  /**
   * Bounded external-policy facts from PRIOR warm rounds: origin attempt,
   * refusals, and the child steps it cancelled. Kept separate from this
   * attempt's evidence so a carried cancellation is not mistaken for fresh
   * in-scope work (or for a current refusal).
   */
  priorPolicyFacts?: OrchestratorPriorPolicyFact[];
}

/** One prior attempt's external-policy facts, carried across a warm reenter. */
export interface OrchestratorPriorPolicyFact {
  attemptId: string;
  refusals: string[];
  cancelled: Array<{ step: number; text: string }>;
}

/**
 * The evidence a single attempt produced, keyed by its attempt id. A stale
 * callback can never borrow a newer round's observations.
 */
export interface ChildAttemptEvidence {
  attemptId: string;
  commands: ObservedCommand[];
  /** Exact retention accounting when the finite bound omitted records. */
  commandRetention?: EvidenceRetention;
  mutations: ObservedMutation[];
  mutationRetention?: EvidenceRetention;
  skipped: SkippedCheck[];
  skippedRetention?: EvidenceRetention;
}

export interface OrchestratorChildPorts {
  create: (input: CreateChildInput) => Promise<{
    ok: boolean;
    child?: InProcessChildSession;
    modelLabel?: string;
    error?: string;
  }>;  buildPrompt: (input: {
    taskId: string;
    attemptId: string;
    ref: string;
    total: number;
    cwd?: string;
    workspace?: { id: string; root: string };
    repair?: string;
    /** A warm re-prompt keeps the child's task-local TODO list. */
    warm?: boolean;
  }) => string;
  onOps?: (ops: OrchestratorChildOp[]) => void;
  onState?: (state: OrchestratorChildState) => void;
  onSettled?: (input: ChildSettledInput) => void | Promise<void>;
  /**
   * Called only after the report was persisted AND the controller entered
   * `reported` (or settled idle) for the same generation. Parent wake
   * delivery belongs here so a fast listener never observes `settling`.
   */
  onReported?: (input: ChildSettledInput) => void | Promise<void>;
  onError?: (input: {
    taskId: string;
    attemptId: string;
    error: string;
    /** Host/infrastructure vs code cause, when known. */
    failureKind?: OrchestratorFailureKind;
    todos: TodoItem[];
    policyRefusals: string[];
    evidence: ChildAttemptEvidence;
  }) => void | Promise<void>;
  onAborted?: (input: {
    taskId: string;
    attemptId: string;
    reason: string;
    /** False for a parent-tool abort: the tool result is the notification. */
    notify: boolean;
    todos: TodoItem[];
    policyRefusals: string[];
    evidence: ChildAttemptEvidence;
  }) => void | Promise<void>;
  /**
   * The model the parent currently wants this child to run (the effective
   * Builder role, profile overlay applied). Read at start/resume so a profile
   * switch that raced child creation is still honoured.
   */
  desiredModel?: () => { provider: string; id: string; thinking?: string } | undefined;
  now?: () => number;
  /** Test seam; production uses a real unref'ed Timeout. */
  setTimer?: StallTimerFactory;
  /** Silence bound for one Build turn; never a total-turn deadline. */
  stallTimeoutMs?: number;
  /** The session's effective shell cap; the window never undercuts it. */
  shellMaxTimeoutSeconds?: number;
  /** Legacy total-turn budget: accepted for compatibility, inert under the stall watch. */
  timeoutMs?: number;
  /**
   * Bounded, read-only text naming the row's OUTSTANDING required checks. The
   * controller composes it with its own progress/elapsed facts; it never
   * classifies a check itself and never fails a running or quiet child.
   */
  deadlineAdvisory?: () => string | undefined;
  /**
   * Optional, default-off performance recorder. The controller only calls it;
   * it never constructs one and never depends on the eval harness.
   */
  perf?: PerfRecorder;
  maxToolCalls?: number;
  /** Bound on recording a settle report before the child is failed/released. */
  settleReportTimeoutMs?: number;
  /** Warm retention window after a recorded report (default 15 minutes). */
  continueGraceMs?: number;
}

export interface OrchestratorChildController {
  state(): OrchestratorChildState;
  /**
   * The live/prepared Build session's nested-run lease, when it has one. The
   * owning Orchestrator instance uses it to publish this Build child in its
   * own topology and to route a scoped pause/resume hop by hop.
   */
  nestedRunLease?(): NestedRunPortLease | undefined;
  /**
   * Read-only evidence for a stop recheck. It describes what this controller
   * still owns for the exact persisted intent; it never mutates the run,
   * accepts a row or spends a round.
   */
  collectStopEvidence(intent: {
    runId: string;
    childSessionId?: string;
  }): { result: "no_child" | "drained" | "uncertain"; detail?: string };
  /**
   * Create the child session before any durable transition, so a missing
   * Builder model/provider auth fails closed without marking the row running.
   * A successful preparation is consumed by the next `start`.
   */
  prepare(input: CreateChildInput): Promise<{
    ok: boolean;
    modelLabel?: string;
    error?: string;
  }>;
  /** Dispose a prepared-but-never-started child (e.g. the journal failed). */
  discardPrepared(): void;
  start(
    input: StartChildInput,
    opts?: ChildStartOptions,
  ): Promise<{ ok: boolean; error?: string; code?: string }>;
  /**
   * Switch the live (or prepared) child to `ref` WITHOUT aborting it.
   * Serialized with resume so a prompt never runs on a half-switched session.
   * Never fails the row: a refusal is reported to the caller for display only.
   */
  applyModel(ref: {
    provider: string;
    id: string;
    thinking?: string;
  }): Promise<{
    ok: boolean;
    changed?: boolean;
    model?: ChildModelRef;
    error?: string;
  }>;
  /**
   * Re-prompt the held warm child for a new post-report work round (or an
   * in-invocation repair while paused). A reported child requires a new
   * `attemptId` and an `admit` hook so the round is recorded before the prompt
   * can emit any event; the session/context/todos are retained. Returns promptly
   * after admission; a prompt failure is reported exactly once through `onError`
   * for the admitted attempt.
   */
  reenter(
    repair: string | undefined,
    opts?: ChildReenterOptions,
  ): Promise<ChildReenterResult>;
  pause(): Promise<boolean>;
  resume(note?: string): Promise<boolean>;
  /**
   * True while this controller owns a child session that could still work or
   * report. `idle`/`disposed` own nothing. Row 8 extends this for `reported`.
   */
  ownsChild(): boolean;
  /**
   * Release a retained `reported` child through the same generation/attempt
   * fenced path the grace timer uses. Idempotent: false when no owned child is
   * held. Fresh retry/accept call this before creating or closing anything.
   */
  releaseReported(
    reason?: "accept" | "fresh_retry" | "stop" | "abort" | "handoff" | "parent_work",
  ): boolean;
  /**
   * Idempotent release-for-acceptance seam. Row 7 accepts only when no owned
   * child remains; a `reported` child is released here and the exact attempt is
   * verified. A child whose work/report is still in flight is refused.
   */
  releaseForAcceptance(attemptId: string | null): Promise<
    | { ok: true; released: boolean }
    | { ok: false; code: string; text: string }
  >;
  /** Abort the live child. `notify:false` suppresses the parent wake. */
  abort(reason: string, opts?: { notify?: boolean }): Promise<void>;
  dispose(): Promise<void>;
  deliver(text: string): Promise<{ ok: boolean; queued?: boolean; error?: string }>;
  /** Record a trusted host refusal (blocked tool/absent tool/latch) for THIS
   * attempt's evidence. Never parsed from model prose. */
  recordRefusal(fact: HostRefusalFact): void;
}

export const DEFAULT_CHILD_TIMEOUT_MS = 45 * 60_000;
export const DEFAULT_SETTLE_REPORT_TIMEOUT_MS = 15_000;
/**
 * Fallback warm-retention window; the effective value is
 * `workflow.orchestrator.continueGraceMs` (default 900000), passed by the
 * composition root. Kept here so a partially wired host still retains a
 * reported child briefly instead of disposing it immediately.
 */
export const DEFAULT_CONTINUE_GRACE_MS = 900_000;
export const MAX_CHILD_TOOL_CALLS = 300;
/** Refusals kept for the report; the last few are the relevant ones. */
const MAX_CHILD_POLICY_REFUSALS = 3;
const MAX_TOOL_ERROR_CHARS = 2_000;

function assistantText(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as
      | { role?: string; content?: unknown }
      | undefined;
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    const text = message.content
      .filter(
        (block): block is { type: "text"; text: string } =>
          !!block &&
          typeof block === "object" &&
          (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string",
      )
      .map((block) => block.text)
      .join("\n")
      .trim();
    if (text) return text.slice(0, 8_000);
  }
  return "";
}

/**
 * Bounded text for a failed tool result. Pi's blocked-tool result carries the
 * refusal in `content[].text`; shells may use `output`; anything else is
 * stringified defensively so a policy refusal is never silently dropped.
 */
function toolErrorText(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const record = result as { content?: unknown; output?: unknown; text?: unknown };
  if (Array.isArray(record.content)) {
    const text = record.content
      .map((block) =>
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
          ? (block as { text: string }).text
          : "",
      )
      .join("\n")
      .trim();
    if (text) return text.slice(0, MAX_TOOL_ERROR_CHARS);
  }
  if (typeof record.output === "string" && record.output.trim()) {
    return record.output.trim().slice(0, MAX_TOOL_ERROR_CHARS);
  }
  if (typeof record.text === "string" && record.text.trim()) {
    return record.text.trim().slice(0, MAX_TOOL_ERROR_CHARS);
  }
  try {
    return JSON.stringify(result).slice(0, MAX_TOOL_ERROR_CHARS);
  } catch {
    return "";
  }
}

function asTodoItems(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) return [];
  const out: TodoItem[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!text) continue;
    const status =
      item.status === "in_progress" ||
      item.status === "completed" ||
      item.status === "cancelled"
        ? item.status
        : item.completed === true
          ? "completed"
          : "pending";
    out.push({
      step: typeof item.step === "number" ? item.step : out.length + 1,
      text,
      completed: status === "completed",
      status,
      ...(typeof item.id === "string" ? { id: item.id } : {}),
      ...(typeof item.ref === "string" ? { ref: item.ref } : {}),
      ...(typeof item.label === "string" ? { label: item.label } : {}),
      ...(typeof item.group === "string" ? { group: item.group } : {}),
    });
    if (out.length >= 100) break;
  }
  return out;
}

/** Create the controller. It is inert until `start` is called. */
export function createOrchestratorChildController(
  ports: OrchestratorChildPorts,
): OrchestratorChildController {
  const now = ports.now ?? (() => Date.now());
  const perf = ports.perf;
  const stallTimeoutMs = ports.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const maxToolCalls = ports.maxToolCalls ?? MAX_CHILD_TOOL_CALLS;
  const settleReportTimeoutMs =
    typeof ports.settleReportTimeoutMs === "number" &&
    ports.settleReportTimeoutMs > 0
      ? Math.max(1, Math.floor(ports.settleReportTimeoutMs))
      : DEFAULT_SETTLE_REPORT_TIMEOUT_MS;
  const continueGraceMs =
    typeof ports.continueGraceMs === "number" && ports.continueGraceMs > 0
      ? Math.max(1, Math.floor(ports.continueGraceMs))
      : DEFAULT_CONTINUE_GRACE_MS;

  let state: OrchestratorChildState = { phase: "idle", todos: [] };
  let child: InProcessChildSession | undefined;
  let unsubscribe: (() => void) | undefined;
  let generation = 0;
  let expectedAbort: "abort" | "stop" | undefined;
  let settledOnce = false;
  /** A failure/report was already emitted for this attempt. */
  let failedOnce = false;
  /** Bounded policy refusals observed through failed tool results. */
  let policyRefusals: string[] = [];
  /** Prior warm rounds' external-policy facts (bounded, newest last). */
  let priorPolicyFacts: OrchestratorPriorPolicyFact[] = [];
  /** Trusted structured refusals the host observed for THIS attempt. */
  let policyRefusalFacts: HostRefusalFact[] = [];
  /** Commands started but not yet finalised, keyed by real call identity. */
  let pendingCommands: Array<{ key: string; pending: PendingCommand }> = [];
  /** Commands this attempt actually executed (or was refused before running). */
  let observedCommands: ObservedCommand[] = [];
  /** Successful write/edit calls, so a plain root still has audited mutations. */
  let observedMutations: ObservedMutation[] = [];
  /** All observed mutation outcomes, including ones omitted by retention. */
  let observedMutationTotal = 0;
  /** Started write/edit calls, keyed by host call identity. */
  let pendingMutations: Array<{ key: string; tool: string; path: string }> = [];
  /** Duplicate end events for a real call identity never double-count. */
  const seenMutationEnds = new Set<string>();
  /** Monotonic fallback identity for an event without a toolCallId. */
  let commandSequence = 0;
  let mutationSequence = 0;
  const MAX_RETAINED_MUTATIONS = 100;
  let toolCalls = 0;
  let summary = "";
  /** Final assistant error observed without a following retry event. */
  let terminalProviderError: string | undefined;
  let startedAt = 0;
  /** Activity watch for the current round; canceled on pause/settle. */
  let stallWatch: StallWatch | undefined;
  /** Open recorded tool spans, keyed by the host's real call identity. */
  const openToolSpans = new Map<string, PerfSpan>();
  /** The provider retry span for the CURRENT backoff, if one was recorded. */
  let retryPerfSpan: PerfSpan | undefined;
  /** Last observed child progress (a finished tool or a completed turn). */
  let lastProgressAt: number | undefined;
  /**
   * Post-report warm-retention timer. Captures the generation AND the attempt
   * id, so a stale callback can never release a newer continue round.
   */
  let continueTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Pause ownership for the current invocation. It deliberately survives the
   * SDK's `agent_settled` event and the awaited prompt's catch, so an
   * intentional pause can never be misclassified as a child failure.
   */
  let pauseState: "none" | "requested" | "settled" = "none";
  let pauseWaiters: Array<(settled: boolean) => void> = [];

  let queuedNote: string | undefined;
  /** The last row input, so a re-prompt targets the same root. */
  let lastInput: CreateChildInput | undefined;
  let prepared:
    | {
        attemptId: string;
        child: InProcessChildSession;
        modelLabel?: string;
      }
    | undefined;
  /** Deduplicates stats publication so a render loop cannot churn the UI. */
  let lastStatsKey = "";
  /** Serializes model switches with resume; never held across a prompt. */
  let modelLane: Promise<unknown> = Promise.resolve();

  const runInModelLane = <T>(work: () => Promise<T>): Promise<T> => {
    const next = modelLane.then(work, work);
    modelLane = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  /**
   * Republish the child's stats when they actually changed.
   *
   * `getSessionStats()` is O(entries), and every `entry_appended` would ask for
   * it: the dedupe key is what keeps a busy child from repainting on each event.
   */
  const refreshStats = (): void => {
    const target = child ?? prepared?.child;
    const read = target?.stats;
    if (!read) return;
    const statReadStartedAt = perf?.enabled ? now() : 0;
    let stats: ChildRuntimeStats | undefined;
    try {
      stats = read.call(target);
    } catch {
      perf?.record("stats.read", { durationMs: 0, reason: "unsupported" });
      return;
    }
    if (perf?.enabled) {
      perf.record("stats.read", {
        durationMs: Math.max(0, now() - statReadStartedAt),
        count: 1,
      });
    }
    if (!stats) return;
    const key = JSON.stringify(stats);
    if (key === lastStatsKey) return;
    lastStatsKey = key;
    publish({
      stats,
      ...(stats.model?.thinking ? { thinking: stats.model.thinking } : {}),
    });
  };

  /** Apply `ref` to one session, updating state/prepared/transcript. */
  const applyToSession = async (
    target: InProcessChildSession,
    ref: { provider: string; id: string; thinking?: string },
  ): Promise<{ ok: boolean; changed?: boolean; model?: ChildModelRef; error?: string }> => {
    const current = target.currentModel?.();
    const sameModel =
      current?.provider === ref.provider && current.id === ref.id;
    // An absent request keeps the current level; an unknown CURRENT level is
    // never proof that the requested one is already applied. Comparing both
    // explicitly is what lets a thinking-only profile change reach the child.
    const sameThinking =
      !ref.thinking || (!!current?.thinking && ref.thinking === current.thinking);
    if (sameModel && sameThinking) {
      return { ok: true, changed: false, ...(current ? { model: current } : {}) };
    }
    if (typeof target.setModel !== "function") {
      return {
        ok: false,
        error: "this child cannot switch models (unsupported SDK)",
      };
    }
    const result = await target.setModel(
      ref.provider,
      ref.id,
      ref.thinking,
    );
    if (!result.ok) {
      if (target === child) {
        const kept = current
          ? `${current.provider}/${current.id}${current.thinking ? ` (${current.thinking})` : ""}`
          : target.modelLabel;
        const wanted = `${ref.provider}/${ref.id}${ref.thinking ? ` (${ref.thinking})` : ""}`;
        ops([
          {
            op: "new",
            kind: "error",
            text: `model switch refused: keeping ${kept} — ${wanted} failed${result.error ? ` (${result.error})` : ""}`,
          },
        ]);
      }
      return { ok: false, error: result.error };
    }
    const model = result.model;
    const label = `${model.provider}/${model.id}`;
    if (target === child) {
      publish({
        modelLabel: label,
        ...(model.thinking ? { thinking: model.thinking } : {}),
      });
      ops([
        {
          op: "new",
          kind: "notice",
          text: `model → ${label}${model.thinking ? ` (${model.thinking})` : ""}`,
        },
      ]);
      refreshStats();
    } else if (prepared && prepared.child === target) {
      prepared.modelLabel = label;
    }
    return { ok: true, changed: true, model };
  };

  /**
   * Bring a session to the parent's desired model. A mismatch is switched; a
   * refusal is reported so the caller can decide (a prepared child is replaced,
   * a running one is left alone).
   */
  const ensureDesiredModel = async (
    target: InProcessChildSession,
  ): Promise<{ ok: boolean; error?: string }> => {
    const desired = ports.desiredModel?.();
    if (!desired) return { ok: true };
    const current = target.currentModel?.();
    if (
      current &&
      current.provider === desired.provider &&
      current.id === desired.id &&
      (!desired.thinking ||
        (!!current.thinking && desired.thinking === current.thinking))
    ) {
      return { ok: true };
    }
    // A session that cannot report/switch a model is accepted as-is: the
    // launch model was already resolved from the same effective role.
    if (typeof target.setModel !== "function") return { ok: true };
    const applied = await applyToSession(target, desired);
    return applied.ok
      ? { ok: true }
      : { ok: false, error: applied.error ?? "the model switch failed" };
  };

  const publish = (patch: Partial<OrchestratorChildState>): void => {
    state = { ...state, ...patch };
    try {
      ports.onState?.({ ...state, todos: [...state.todos] });
    } catch {
      /* display-only */
    }
  };

  const ops = (list: OrchestratorChildOp[]): void => {
    if (list.length === 0) return;
    try {
      ports.onOps?.(list);
    } catch {
      /* display-only */
    }
  };

  /** A copy of the final list; the report owns its snapshot. */
  const snapshotTodos = (): TodoItem[] =>
    state.todos.map((item) => ({ ...item }));

  const snapshotPolicyRefusals = (): string[] =>
    normalizePolicyRefusals(policyRefusals);

  /**
   * Snapshot this attempt's evidence. A command whose end was never observed is
   * finalised honestly: an expected abort/pause is `cancelled`, anything else is
   * `unknown`, never a passing check.
   */
  const snapshotEvidence = (
    expected: "cancelled" | "unknown" = "unknown",
  ): ChildAttemptEvidence => {
    const commands = [...observedCommands];
    for (const entry of pendingCommands.splice(0)) {
      commands.push(unfinishedCommand(entry.pending, now(), expected));
    }
    const retained = retainObservedCommands(commands);
    // Derive skips from the full pre-retention list so the skip accounting is
    // not silently narrowed by the command retention bound.
    const retainedSkipped = retainSkippedChecks(
      commands,
      undefined,
      policyRefusalFacts,
    );
    const mutations = [...observedMutations];
    return {
      attemptId: state.attemptId ?? "",
      commands: retained.commands,
      commandRetention: {
        observed: retained.observed,
        retained: retained.retained,
        omitted: retained.omitted,
        truncated: retained.truncated,
      },
      mutations,
      mutationRetention: {
        observed: observedMutationTotal,
        retained: mutations.length,
        omitted: Math.max(0, observedMutationTotal - mutations.length),
        truncated: observedMutationTotal > mutations.length,
      },
      skipped: retainedSkipped.checks,
      skippedRetention: {
        observed: retainedSkipped.observed,
        retained: retainedSkipped.retained,
        omitted: retainedSkipped.omitted,
        truncated: retainedSkipped.truncated,
      },
    };
  };

  const clearAttemptEvidence = (): void => {
    pendingCommands = [];
    observedCommands = [];
    observedMutations = [];
    observedMutationTotal = 0;
    pendingMutations = [];
    seenMutationEnds.clear();
    policyRefusalFacts = [];
    terminalProviderError = undefined;
    commandSequence = 0;
    mutationSequence = 0;
  };

  const mutationPathFromArgs = (rawArgs: unknown): string => {
    if (!rawArgs || typeof rawArgs !== "object") return "";
    const args = rawArgs as Record<string, unknown>;
    const raw = args.path ?? args.file ?? args.filePath ?? args.file_path;
    return typeof raw === "string" ? raw.trim() : "";
  };

  /** Remember a started write/edit call; its end may omit arguments. */
  const noteMutationStart = (event: Record<string, unknown>): void => {
    const tool = typeof event.toolName === "string" ? event.toolName : "";
    if (tool !== "write" && tool !== "edit") return;
    const path = mutationPathFromArgs(event.args);
    if (!path) return;
    const callId = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
    mutationSequence += 1;
    const key = callId || `${tool}@${mutationSequence}`;
    pendingMutations.push({ key, tool, path });
  };

  /** Remember a started shell call so its end can be matched by identity. */
  const noteCommandStart = (event: Record<string, unknown>): void => {
    const pending = commandFromStart(event, now());
    if (!pending) return;
    commandSequence += 1;
    const key = pending.id
      ? pending.id
      : `${pending.tool}@${commandSequence}`;
    pendingCommands.push({
      key,
      pending: { ...pending, id: pending.id || key },
    });
  };

  /** Finalise the matching start. A stray end (no start) is not evidence. */
  const noteCommandEnd = (event: Record<string, unknown>): void => {
    const tool = typeof event.toolName === "string" ? event.toolName : "";
    if (isCommandTool(tool)) {
      const callId =
        typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
      let index = -1;
      if (callId) {
        index = pendingCommands.findIndex((entry) => entry.key === callId);
      }
      if (index < 0) {
        // A host without toolCallId on one side: match the newest unclosed call
        // of the same tool rather than attaching a result to the wrong round.
        for (let cursor = pendingCommands.length - 1; cursor >= 0; cursor -= 1) {
          if (pendingCommands[cursor]?.pending.tool === tool) {
            index = cursor;
            break;
          }
        }
      }
      if (index < 0) return;
      const [entry] = pendingCommands.splice(index, 1);
      if (!entry) return;
      observedCommands.push(commandFromEnd(entry.pending, event, now()));
      return;
    }
    if (tool !== "write" && tool !== "edit") return;
    const callId = typeof event.toolCallId === "string" ? event.toolCallId.trim() : "";
    if (callId && seenMutationEnds.has(callId)) return;
    let index = -1;
    if (callId) {
      index = pendingMutations.findIndex((entry) => entry.key === callId);
    }
    if (index < 0) {
      for (let cursor = pendingMutations.length - 1; cursor >= 0; cursor -= 1) {
        if (pendingMutations[cursor]?.tool === tool) {
          index = cursor;
          break;
        }
      }
    }
    const pending = index >= 0 ? pendingMutations.splice(index, 1)[0] : undefined;
    const endPath = mutationPathFromArgs(event.args);
    const path = endPath || pending?.path || "";
    if (callId) seenMutationEnds.add(callId);
    // A blocked/errored/cancelled call is not a successful mutation. A path
    // from neither end arguments nor a matching start stays unproved unknown.
    const mutation = mutationFromEnd(
      { ...event, ...(path ? { args: { path } } : {}) },
      now(),
    );
    if (!mutation) return;
    observedMutations.push(mutation);
    observedMutationTotal += 1;
    if (observedMutations.length > MAX_RETAINED_MUTATIONS) {
      observedMutations.splice(0, observedMutations.length - MAX_RETAINED_MUTATIONS);
    }
  };

  /** Remember a refusal without letting a retry loop unbounded the list. */
  const notePolicyRefusal = (text: string): void => {
    const value = text.trim();
    if (!value || policyRefusals.includes(value)) return;
    policyRefusals.push(value.slice(0, MAX_TOOL_ERROR_CHARS));
    if (policyRefusals.length > MAX_CHILD_POLICY_REFUSALS) {
      policyRefusals.shift();
    }
  };

  const clearTimer = (): void => {
    stallWatch?.cancel();
    stallWatch = undefined;
  };

  /** Cancel the warm-retention timer; never touches the held child. */
  const clearContinueTimer = (): void => {
    if (continueTimer !== undefined) {
      clearTimeout(continueTimer);
      continueTimer = undefined;
    }
  };

  /** Release a warm resume waiting for the pause to finish settling. */
  const resolvePause = (): void => {
    const waiters = pauseWaiters.splice(0);
    for (const waiter of waiters) {
      try {
        waiter(true);
      } catch {
        /* ignore */
      }
    }
  };

  const failWaiters = (): void => {
    const waiters = pauseWaiters.splice(0);
    for (const waiter of waiters) {
      try {
        waiter(false);
      } catch {
        /* ignore */
      }
    }
  };

  const PAUSE_SETTLE_TIMEOUT_MS = 5_000;

  /**
   * Wait (bounded) for an in-flight pause to finish. Resume must never prompt a
   * session that is still aborting: that would be steered into the dying run.
   */
  const waitForPauseSettlement = async (): Promise<boolean> => {
    if (pauseState === "none" || pauseState === "settled") return true;
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (value: boolean): void => {
        if (done) return;
        done = true;
        resolve(value);
      };
      pauseWaiters.push((settled) => finish(settled));
      const timeout = setTimeout(() => finish(false), PAUSE_SETTLE_TIMEOUT_MS);
      // SAFETY: Node's Timeout exposes `unref()`; a DOM-style numeric handle
      // from a non-Node host does not, so the call is optional.
      (timeout as unknown as { unref?: () => void }).unref?.();
    });
  };

  /**
   * Arm the activity watch for the current round.
   *
   * The watch fires only after a full silence window with no child event. It is
   * not a total-turn deadline: a productive child may run for as long as it
   * keeps working. A pause cancels the watch; resume re-arms it with a fresh
   * window, so paused wall time never accumulates.
   */
  const armStallWatch = (gen: number): void => {
    clearTimer();
    stallWatch = createStallWatch({
      timeoutMs: stallTimeoutMs,
      ...(ports.shellMaxTimeoutSeconds === undefined
        ? {}
        : { shellMaxTimeoutSeconds: ports.shellMaxTimeoutSeconds }),
      now,
      ...(ports.setTimer === undefined ? {} : { setTimer: ports.setTimer }),
      warnAtFraction: 0.75,
      onWarning: () => {
        if (gen !== generation || settledOnce) return;
        if (state.phase !== "running") return;
        const minutes = Math.round(stallTimeoutMs / 60_000);
        const progressAge =
          lastProgressAt === undefined
            ? undefined
            : Math.max(0, Math.round((now() - lastProgressAt) / 1000));
        const advisory = ports.deadlineAdvisory?.();
        ops([
          {
            op: "new",
            kind: "notice",
            text: `no activity for most of the ${minutes}m window${advisory ? `; ${advisory}` : ""}; prefer a report or one targeted check`,
          },
        ]);
        void child
          ?.prompt(
            `[stall] No child activity has been observed for most of the ${minutes}-minute silence window${progressAge === undefined ? "" : ` (last observed progress ${progressAge}s ago)`}.${advisory ? ` ${advisory}` : ""} Do not start another broad suite. Prefer recording your report with the evidence you already have, or run one narrow targeted check, then settle.`,
          )
          .catch(() => undefined);
      },
      onStall: () => {
        if (gen !== generation || settledOnce) return;
        if (state.phase === "paused") return;
        expectedAbort = "abort";
        void child?.abort();
        release();
        perf?.record("run.outcome", { count: 1, reason: "timeout" });
        fail(
          `the child produced no activity for ${Math.round(
            stallTimeoutMs / 60_000,
          )} minutes`,
          { kind: "stalled" },
        );
      },
    });
  };

  /** Unsubscribe the current listener; the session may stay warm. */
  const unsubscribeEvents = (): void => {
    try {
      unsubscribe?.();
    } catch {
      /* ignore */
    }
    unsubscribe = undefined;
  };

  /** Dispose only the current child; a prepared child is left for `start`. */
  const disposeCurrentChild = (): void => {
    unsubscribeEvents();
    try {
      child?.dispose();
    } catch {
      /* ignore */
    }
    child = undefined;
  };

  const release = (): void => {
    clearContinueTimer();
    clearTimer();
    disposeCurrentChild();
    if (prepared) {
      try {
        prepared.child.dispose();
      } catch {
        /* ignore */
      }
      prepared = undefined;
    }
  };

  /**
   * The ONE idempotent, generation/attempt-fenced release path.
   *
   * Refuses to act for a stale generation or a different attempt, clears every
   * timer/subscription, disposes the held session exactly once and publishes
   * `idle` with the release reason. A recorded report lives in the run record,
   * never in this controller, so releasing can never rewrite it.
   */
  const releaseHeldChild = (
    reason: NonNullable<OrchestratorChildState["lastRelease"]>["reason"],
    expected?: { gen?: number; attemptId?: string },
  ): boolean => {
    if (expected?.gen !== undefined && expected.gen !== generation) return false;
    if (
      expected?.attemptId !== undefined &&
      state.attemptId !== expected.attemptId
    ) {
      return false;
    }
    const attemptId = state.attemptId;
    clearContinueTimer();
    clearTimer();
    unsubscribeEvents();
    const target = child;
    child = undefined;
    if (prepared) {
      const stale = prepared.child;
      prepared = undefined;
      try {
        stale.dispose();
      } catch {
        /* ignore */
      }
    }
    if (target) {
      try {
        target.dispose();
      } catch {
        /* ignore */
      }
    }
    publish({
      phase: "idle",
      reportedAt: undefined,
      continueUntil: undefined,
      settlingAt: undefined,
      pausePending: false,
      retrying: false,
      lastRelease: {
        ...(attemptId ? { attemptId } : {}),
        reason,
        at: now(),
      },
    });
    return true;
  };

  /** Arm the bounded warm retention; `unref` so it never holds the process. */
  const armContinueTimer = (gen: number, attemptId: string): void => {
    clearContinueTimer();
    continueTimer = setTimeout(() => {
      continueTimer = undefined;
      if (gen !== generation) return;
      if (state.phase !== "reported") return;
      if (state.attemptId !== attemptId) return;
      releaseHeldChild("grace_expired", { gen, attemptId });
    }, continueGraceMs);
    // SAFETY: Node's Timeout carries `unref()`; a DOM-style numeric handle from
    // a non-Node host does not, and the optional call keeps it harmless. The
    // cast is structural only — no phase, generation or attempt state is
    // widened here.
    const handle = continueTimer as unknown as { unref?: () => void };
    try {
      handle.unref?.();
    } catch {
      /* an unref refusal must not break retention */
    }
  };

  /**
   * Report a failure once, release the session and wake the parent with the
   * child's final facts. Centralised so no call site can leak a live session.
   *
   * A settle owns its round's terminal transition: once `finish()` has been
   * entered, a late prompt rejection or an old round callback must never
   * rewrite the recorded/recording report. Only the settle-report failure path
   * may still fail the round after that point.
   */
  const fail = (
    reason: string,
    opts?: { settleFailure?: boolean; kind?: OrchestratorFailureKind },
  ): void => {
    if (failedOnce) return;
    if (settledOnce && opts?.settleFailure !== true) return;
    const taskId = state.taskId;
    const attemptId = state.attemptId;
    if (!taskId || !attemptId) return;
    failedOnce = true;
    settledOnce = true;
    expectedAbort = "abort";
    const todos = snapshotTodos();
    const refusals = snapshotPolicyRefusals();
    const evidence = snapshotEvidence("unknown");
    release();
    publish({
      phase: "disposed",
      lastError: reason,
      pausePending: false,
      retrying: false,
      reportedAt: undefined,
      continueUntil: undefined,
    });
    void Promise.resolve(
      ports.onError?.({
        taskId,
        attemptId,
        error: reason,
        ...(opts?.kind ? { failureKind: opts.kind } : {}),
        todos,
        policyRefusals: refusals,
        evidence,
      }),
    ).catch(() => undefined);
  };

  /**
   * Publish the post-report warm state and retain the session.
   *
   * The report was recorded successfully, so the child enters `reported` (not
   * `idle`): the session/context/todos stay available for one bounded
   * continuation. Events are unsubscribed so a late old-round event can never
   * mutate the held state or the next round. The unref'ed timer is the only
   * thing that ends retention; generation/attempt fencing makes it a no-op for
   * any newer round.
   */
  const settleReported = (gen: number): boolean => {
    if (gen !== generation) return false;
    const attemptId = state.attemptId;
    unsubscribeEvents();
    if (!child) {
      publish({
        phase: "idle",
        settlingAt: undefined,
        pausePending: false,
        retrying: false,
      });
      return true;
    }
    const at = now();
    perf?.record("child.report", {
      count: 1,
      refs: {
        ...(attemptId ? { attemptId } : {}),
        ...(state.ref ? { rowRef: state.ref } : {}),
      },
    });
    publish({
      phase: "reported",
      settlingAt: undefined,
      pausePending: false,
      retrying: false,
      reportedAt: at,
      continueUntil: at + continueGraceMs,
      lastRelease: undefined,
    });
    if (attemptId) armContinueTimer(gen, attemptId);
    return true;
  };

  const finish = (): void => {
    if (settledOnce || failedOnce) return;
    settledOnce = true;
    perf?.record("run.outcome", {
      count: 1,
      ...(state.ref ? { refs: { rowRef: state.ref } } : {}),
    });
    clearTimer();
    const gen = generation;
    publish({
      phase: "settling",
      settlingAt: now(),
      pausePending: false,
      retrying: false,
    });
    const taskId = state.taskId ?? "";
    const attemptId = state.attemptId ?? "";
    const todos = snapshotTodos();
    const refusals = snapshotPolicyRefusals();
    const evidence = snapshotEvidence("unknown");
    const settledInput: ChildSettledInput = {
      taskId,
      attemptId,
      summary: summary || "(no final summary)",
      toolCalls,
      durationMs: Math.max(0, now() - startedAt),
      todos,
      policyRefusals: refusals,
      evidence,
      ...(priorPolicyFacts.length > 0
        ? { priorPolicyFacts: [...priorPolicyFacts] }
        : {}),
    };
    const settleReport = Promise.resolve(ports.onSettled?.(settledInput));
    // A stuck persistence/UI port must never wedge the run in `settling`: the
    // dispatch guard would refuse the next row forever. Bound the report and
    // fail honestly if it cannot be recorded.
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const reportDeadline = new Promise<never>((_resolve, reject) => {
      settleTimer = setTimeout(() => {
        reject(
          new Error(
            `the child settled but its report was not recorded within ${Math.round(
              settleReportTimeoutMs / 1000,
            )}s`,
          ),
        );
      }, settleReportTimeoutMs);
      // SAFETY: Node's Timeout carries `unref()`; a DOM-style numeric handle
      // from a non-Node host does not, so the call is optional.
      (settleTimer as unknown as { unref?: () => void }).unref?.();
    });
    void Promise.race([settleReport, reportDeadline])
      .then(() => {
        // Persist first, then publish `reported`, and only then let the parent
        // observe the report. A generation change during persistence fences
        // both the state transition and the parent wake.
        if (!settleReported(gen)) return;
        try {
          const delivered = Promise.resolve(ports.onReported?.(settledInput));
          void delivered.catch(() => undefined);
        } catch {
          /* wake delivery must never rewrite a recorded report */
        }
      })
      .catch((error: unknown) => {
        if (gen !== generation) return;
        fail(error instanceof Error ? error.message : String(error), {
          settleFailure: true,
          kind: "report_timeout",
        });
      })
      .finally(() => {
        if (settleTimer !== undefined) clearTimeout(settleTimer);
      });
  };

  const onEvent = (raw: unknown, gen: number): void => {
    if (!child || gen !== generation) return;
    const event =
      raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const type = typeof event.type === "string" ? event.type : "";
    // Every child event is forward motion: renew the silence window before any
    // handler can settle/abort the round.
    stallWatch?.note();
    if (type === "tool_execution_start") {
      const name = typeof event.toolName === "string" ? event.toolName : "tool";
      const label = formatActionLabel(name, event.args);
      publish({ lastTool: label });
      ops([{ op: "new", kind: "tool", text: `▸ ${label}` }]);
      toolCalls += 1;
      if (perf?.enabled) {
        const toolCallId =
          typeof event.toolCallId === "string" ? event.toolCallId : "";
        if (toolCallId) {
          openToolSpans.set(
            toolCallId,
            perf.begin("tool.call", {
              refs: {
                ...(state.ref ? { rowRef: state.ref } : {}),
                ...(state.attemptId ? { attemptId: state.attemptId } : {}),
              },
            }),
          );
        }
      }
      noteCommandStart(event);
      noteMutationStart(event);
      if (toolCalls > maxToolCalls) {
        expectedAbort = "abort";
        void child.abort();
        release();
        fail(`the child exceeded the ${maxToolCalls}-tool-call budget`, {
          kind: "tool_budget",
        });
      }
      return;
    }
    if (type === "tool_execution_end") {
      const name = typeof event.toolName === "string" ? event.toolName : "tool";
      const failed = event.isError === true;
      if (perf?.enabled) {
        const toolCallId =
          typeof event.toolCallId === "string" ? event.toolCallId : "";
        const span = toolCallId ? openToolSpans.get(toolCallId) : undefined;
        if (span && toolCallId) {
          openToolSpans.delete(toolCallId);
          span.end(failed ? "failed" : "ok");
        }
      }
      lastProgressAt = now();
      noteCommandEnd(event);
      ops([
        {
          op: "new",
          kind: "tool",
          text: `▸ ${name} ${failed ? "failed" : "ok"}`,
        },
      ]);
      if (name === "workflow_todo") {
        const result = event.result as { details?: { todos?: unknown } } | undefined;
        const rawTodos = result?.details?.todos;
        // Omitted or malformed snapshots must not clear the list; an explicit
        // validated array (including []) is authoritative.
        const validSnapshot =
          Array.isArray(rawTodos) &&
          rawTodos.length <= 100 &&
          rawTodos.every(
            (item) =>
              item &&
              typeof item === "object" &&
              !Array.isArray(item) &&
              typeof (item as { text?: unknown }).text === "string" &&
              String((item as { text?: unknown }).text).trim().length > 0,
          );
        if (validSnapshot) {
          publish({ todos: asTodoItems(rawTodos) });
        }
      } else if (failed) {
        const text = toolErrorText(event.result);
        if (text && isPolicyRefusal(text)) notePolicyRefusal(text);
      }
      return;
    }
    if (type === "agent_start") {
      publish({ retrying: false });
      // The SDK resets an abort requested before its run became active. A
      // pause that landed in that window is reapplied here, once, so the warm
      // child stops instead of running the whole row after looking paused.
      if (state.phase === "paused") {
        void child.abort();
      }
      return;
    }
    if (type === "message_end") {
      const message = event.message as Record<string, unknown> | undefined;
      if (message?.role === "assistant") {
        const stopReason = typeof message.stopReason === "string" ? message.stopReason : "";
        if (stopReason === "error") {
          terminalProviderError =
            typeof message.errorMessage === "string" && message.errorMessage.trim()
              ? message.errorMessage
              : "provider error";
        } else if (stopReason === "stop" || stopReason === "toolUse" || stopReason === "length") {
          terminalProviderError = undefined;
        }
      }
      return;
    }
    if (type === "agent_end") {
      const messages = Array.isArray(event.messages)
        ? (event.messages as Array<Record<string, unknown>>)
        : [];
      const lastAssistant = [...messages].reverse().find((m) => m?.role === "assistant");
      const stopReason = typeof lastAssistant?.stopReason === "string" ? lastAssistant.stopReason : "";
      if (stopReason === "error") {
        terminalProviderError =
          typeof lastAssistant?.errorMessage === "string" && lastAssistant.errorMessage.trim()
            ? lastAssistant.errorMessage
            : terminalProviderError ?? "provider error";
      } else if (stopReason === "stop" || stopReason === "toolUse" || stopReason === "length") {
        terminalProviderError = undefined;
      }
      const text = assistantText(event.messages);
      if (text) summary = text;
      lastProgressAt = now();
      refreshStats();
      return;
    }
    // `message_end` / `entry_appended` are NOT a stats boundary: `getSessionStats`
    // is O(entries), so a busy child used to probe it on every entry. Reads are
    // bounded to model change, a completed turn, settlement and an explicit
    // caller; the publish dedupe below still prevents redundant repaints.
    if (type === "agent_settled") {
      refreshStats();
      if (pauseState !== "none") {
        // A requested pause owns settlement: keep the warm child, do not settle
        // the row, and release resume exactly once. This also covers a settle
        // that arrives before the awaited `abort()` resolves.
        pauseState = "settled";
        publish({ pausePending: false, retrying: false });
        resolvePause();
        return;
      }
      if (expectedAbort !== undefined) {
        expectedAbort = undefined;
        return;
      }
      // An error-only assistant message followed by settlement (hosts without
      // auto_retry_end, or a non-retryable error) must fail exactly once, not
      // become a settled completion report.
      if (terminalProviderError) {
        expectedAbort = "abort";
        release();
        fail(`provider error: ${terminalProviderError.slice(0, 400)}`, {
          kind: "provider",
        });
        return;
      }
      finish();
      return;
    }
    if (type === "auto_retry_start") {
      const message = typeof event.errorMessage === "string" ? event.errorMessage : "";
      retryPerfSpan = perf?.begin("provider.retry", {
        reason: "provider-error",
      });
      if (
        perf?.enabled &&
        typeof event.delayMs === "number" &&
        Number.isFinite(event.delayMs)
      ) {
        perf.record("provider.backoff", {
          durationMs: Math.max(0, event.delayMs),
        });
      }
      publish({ retrying: true });
      ops([
        {
          op: "new",
          kind: "notice",
          text: message
            ? `retrying after a provider error: ${message.slice(0, 300)}`
            : "retrying after a provider error",
        },
      ]);
      return;
    }
    if (type === "auto_retry_end") {
      const retrySpan = retryPerfSpan;
      retryPerfSpan = undefined;
      if (event.success === false) {
        retrySpan?.end("failed", { reason: "provider-error" });
      } else {
        retrySpan?.end("ok");
      }
      publish({ retrying: false });
      if (event.success !== false) {
        terminalProviderError = undefined;
        // The retry event itself is activity; the watch already renewed above.
        return;
      }
      const detail =
        typeof event.finalError === "string" ? event.finalError : "";
      if (!settledOnce) {
        expectedAbort = "abort";
        release();
        fail(
          detail
            ? `provider retry budget exhausted: ${detail.slice(0, 400)}`
            : "provider retry budget exhausted",
          { kind: "provider" },
        );
      }
    }
  };

  return {
    state() {
      return { ...state, todos: [...state.todos] };
    },

    nestedRunLease() {
      return (child ?? prepared?.child)?.nestedRunLease;
    },

    collectStopEvidence(intent) {
      if (
        intent.childSessionId &&
        child?.sessionId !== undefined &&
        child.sessionId !== intent.childSessionId
      ) {
        return {
          result: "uncertain" as const,
          detail: `the owned child session ${child.sessionId} does not match the stop intent`,
        };
      }
      if (state.phase === "idle") return { result: "no_child" as const };
      if (state.phase === "disposed") return { result: "drained" as const };
      return {
        result: "uncertain" as const,
        detail: `the child is still ${state.phase}`,
      };
    },

    async prepare(input) {
      if (prepared && prepared.attemptId !== input.attemptId) {
        try {
          prepared.child.dispose();
        } catch {
          /* ignore */
        }
        prepared = undefined;
      }
      if (prepared) {
        return {
          ok: true,
          ...(prepared.modelLabel ? { modelLabel: prepared.modelLabel } : {}),
        };
      }
      const created = await ports.create(input);
      if (!created.ok || !created.child) {
        return { ok: false, error: created.error ?? "child creation failed" };
      }
      prepared = {
        attemptId: input.attemptId,
        child: created.child,
        ...(created.modelLabel ? { modelLabel: created.modelLabel } : {}),
      };
      return {
        ok: true,
        ...(created.modelLabel ? { modelLabel: created.modelLabel } : {}),
      };
    },

    discardPrepared() {
      if (!prepared) return;
      try {
        prepared.child.dispose();
      } catch {
        /* ignore */
      }
      prepared = undefined;
    },

    async applyModel(ref) {
      // A finishing/disposed child must not be switched: its session is about
      // to be released and the next row resolves the profile fresh anyway.
      if (state.phase === "settling" || state.phase === "disposed") {
        return { ok: false, error: "the child is finishing" };
      }
      const target = child ?? prepared?.child;
      if (!target) {
        return { ok: false, error: "no child is active" };
      }
      return runInModelLane(async () => {
        const at = child ?? prepared?.child;
        if (!at) {
          return { ok: false, error: "no child is active" };
        }
        try {
          return await applyToSession(at, ref);
        } catch (error: unknown) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      });
    },

    async start(input, opts) {
      const perfStartedAt = perf?.enabled ? now() : 0;
      // Build (and therefore size-check) the exact prompt BEFORE any controller
      // state changes, child adoption/creation, or prompt submission. Overflow
      // must leave the current child/report untouched and nothing consumed.
      let prompt: string;
      try {
        prompt = ports.buildPrompt({
          taskId: input.taskId,
          attemptId: input.attemptId,
          ref: input.ref,
          total: input.total,
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.workspace ? { workspace: input.workspace } : {}),
          ...(input.repair ? { repair: input.repair } : {}),
        });
      } catch (error: unknown) {
        if (isOrchestratorKickoffOverflow(error)) {
          return { ok: false, error: error.message, code: error.code };
        }
        throw error;
      }
      if (state.phase === "starting" || state.phase === "running") {
        return { ok: false, error: "a child is already active" };
      }
      // A fresh start never silently inherits a held child. A reported child is
      // released through the same fenced path (a fresh retry replaces warm
      // reuse); any other leftover session is disposed defensively.
      if (state.phase === "reported") {
        releaseHeldChild("fresh_retry", { gen: generation, attemptId: state.attemptId });
      } else {
        disposeCurrentChild();
      }
      generation += 1;
      const gen = generation;
      settledOnce = false;
      failedOnce = false;
      policyRefusals = [];
      clearAttemptEvidence();
      expectedAbort = undefined;
      pauseState = "none";
      resolvePause();
      toolCalls = 0;
      summary = "";
      queuedNote = undefined;
      startedAt = now();
      lastInput = input;
      publish({
        phase: "starting",
        taskId: input.taskId,
        attemptId: input.attemptId,
        sessionId: input.sessionId,
        contractKey: input.contractKey,
        ref: input.ref,
        total: input.total,
        startedAt,
        settlingAt: undefined,
        reportedAt: undefined,
        continueUntil: undefined,
        lastRelease: undefined,
        lastTool: undefined,
        lastError: undefined,
        policyRefusals: [],
        todos: [],
      });

      let modelLabel: string | undefined;
      let adopted: InProcessChildSession | undefined;
      if (prepared && prepared.attemptId === input.attemptId) {
        modelLabel = prepared.modelLabel;
        adopted = prepared.child;
        prepared = undefined;
        // A `/profile` or `/role` switch can land between `prepare()` (which
        // created this session) and `start()`. Bring it to the parent's current
        // Builder model BEFORE the first prompt; a refusal replaces it with a
        // fresh child created from the same current plan.
        const reconciled = await ensureDesiredModel(adopted);
        if (gen !== generation) {
          try {
            adopted.dispose();
          } catch {
            /* ignore */
          }
          return { ok: false, error: "superseded" };
        }
        if (!reconciled.ok) {
          try {
            adopted.dispose();
          } catch {
            /* ignore */
          }
          adopted = undefined;
          modelLabel = undefined;
        }
      }
      if (!adopted) {
        const created = await ports.create({
          sessionId: input.sessionId,
          taskId: input.taskId,
          attemptId: input.attemptId,
          ref: input.ref,
          total: input.total,
        });
        if (gen !== generation) {
          // A newer start/abort/dispose happened while the session was being
          // created. Dispose the half-created child instead of leaking a live
          // session nobody owns (stale launch, reload or host failure).
          try {
            created.child?.dispose();
          } catch {
            /* ignore */
          }
          return { ok: false, error: "superseded" };
        }
        if (!created.ok || !created.child) {
          fail(created.error ?? "the child session could not be created", {
            kind: "bootstrap",
          });
          return { ok: false, error: created.error ?? "child creation failed" };
        }
        adopted = created.child;
        modelLabel = created.modelLabel;
        // Correct a silently substituted launch model; a refusal is not fatal.
        await ensureDesiredModel(adopted);
      }
      child = adopted;
      // Report the model the session ACTUALLY resolved, not the request.
      const actual = child.currentModel?.();
      const actualLabel = actual
        ? `${actual.provider}/${actual.id}`
        : modelLabel;
      if (pauseState !== "none") {
        // Pause landed while the session was being created/adopted. Keep the
        // warm child, never prompt, and never arm a deadline.
        publish({
          phase: "paused",
          pausedAt: now(),
          pausePending: false,
          ...(actualLabel ? { modelLabel: actualLabel } : {}),
          ...(actual?.thinking ? { thinking: actual.thinking } : {}),
          sessionId: child.sessionId,
        });
        pauseState = "settled";
        resolvePause();
        return { ok: true };
      }
      // Admission fence: the caller records THIS fresh work round now, while no
      // listener or prompt can produce an event. A refusal (attempt cap, unknown
      // legacy history, stale run) consumes nothing, releases the unlaunched
      // child and never sends a prompt.
      if (opts?.admit) {
        let admitted: { ok: true } | { ok: false; code?: string; text: string };
        try {
          admitted = opts.admit({ attemptId: input.attemptId, kind: "fresh" });
        } catch (error: unknown) {
          admitted = {
            ok: false,
            code: "record_failed",
            text: `The dispatch could not be recorded before it was started: ${
              error instanceof Error ? error.message : String(error)
            }. Nothing was prompted.`,
          };
        }
        if (!admitted.ok) {
          const unlaunched = child;
          child = undefined;
          unsubscribeEvents();
          clearTimer();
          try {
            unlaunched?.dispose();
          } catch {
            /* ignore */
          }
          publish({
            phase: "idle",
            taskId: undefined,
            attemptId: undefined,
            sessionId: undefined,
            ref: undefined,
            total: undefined,
            contractKey: undefined,
            startedAt: undefined,
            pausedAt: undefined,
            pausePending: false,
            retrying: false,
            lastError: admitted.text,
          });
          return {
            ok: false,
            error: admitted.text,
            code: admitted.code ?? "admission_refused",
          };
        }
      }
      publish({
        phase: "running",
        ...(actualLabel ? { modelLabel: actualLabel } : {}),
        ...(actual?.thinking ? { thinking: actual.thinking } : {}),
        sessionId: child.sessionId,
        pausedAt: undefined,
        pausePending: false,
        retrying: false,
      });
      refreshStats();
      if (perf?.enabled) {
        perf.record("child.initial", {
          durationMs: Math.max(0, now() - perfStartedAt),
          count: 1,
          refs: {
            ...(input.ref ? { rowRef: input.ref } : {}),
            ...(input.attemptId ? { attemptId: input.attemptId } : {}),
          },
        });
      }
      unsubscribe = child.subscribe((event) => onEvent(event, gen));
      armStallWatch(gen);
      // Short admission: the parent must regain control immediately. The run's
      // completion arrives through `agent_settled`; a rejection is handled
      // exactly like `resume()` so a real failure is still reported once.
      let launched: Promise<void>;
      try {
        launched = child.prompt(prompt);
      } catch (error: unknown) {
        // The round IS admitted and recorded; a synchronous provider throw is
        // that round's failure, recorded exactly once and never rolled back.
        const text = error instanceof Error ? error.message : String(error);
        fail(`the child prompt failed: ${text}`, { kind: "provider" });
        return { ok: false, code: "prompt_failed", error: text };
      }
      void launched.catch((error: unknown) => {
        if (gen !== generation) return;
        // An intentional pause aborts the SDK run; its prompt rejection is not
        // a child failure and must not dispose the warm session.
        if (pauseState !== "none") return;
        if (expectedAbort !== undefined) return;
        const text = error instanceof Error ? error.message : String(error);
        fail(`the child prompt failed: ${text}`, { kind: "provider" });
      });
      return { ok: true };
    },

    async pause() {
      // Idempotent by contract: a second Esc can never issue a second abort or
      // escalate into a destructive stop.
      if (pauseState !== "none") return false;
      if (state.phase !== "starting" && state.phase !== "running") return false;
      if (!child && state.phase === "running") return false;
      const gen = generation;
      pauseState = "requested";
      clearTimer();
      // Freeze elapsed on pause: a warm child must not accumulate wall time.
      publish({
        phase: "paused",
        pausedAt: now(),
        pausePending: true,
        retrying: false,
      });
      const target = child;
      if (target) {
        // Cooperative, bounded: subscribe BEFORE the request, never await the
        // raw abort unbounded, and report typed evidence instead of assuming
        // the stop landed. A timeout keeps `requested`; the existing
        // `agent_settled` handler upgrades it, and resume stays refused.
        const stop = requestChildStop(target, {
          timeoutMs: PAUSE_SETTLE_TIMEOUT_MS,
          pendingToolCalls: () => target.pendingToolCalls?.() ?? [],
          isCurrent: () => gen === generation,
        });
        const evidence = await stop.evidence;
        if (gen !== generation) return true;
        if (evidence.status === "settled") {
          pauseState = "settled";
          publish({ pausePending: false });
          resolvePause();
        } else {
          // Still `requested`: keep the warm session, report the blocking
          // tools, and let the settle upgrade (or a later recheck) finish it.
          publish({
            pausePending: true,
            ...(evidence.status === "pausing" && evidence.blocking.length > 0
              ? { lastError: undefined }
              : {}),
          });
          void stop.settledLater.then((settled) => {
            if (!settled || gen !== generation) return;
            if (pauseState === "requested") {
              pauseState = "settled";
              publish({ pausePending: false });
              resolvePause();
            }
          });
        }
        return true;
      }
      if (gen !== generation) return true;
      // A starting child with no handle yet: the pause is recorded and the
      // `agent_start` re-abort in the event handler applies it.
      pauseState = "settled";
      publish({ pausePending: false });
      resolvePause();
      return true;
    },

    async reenter(repair, opts?) {
      const perfStartedAt = perf?.enabled ? now() : 0;
      const phaseAtStart = state.phase;
      if (
        !child ||
        (phaseAtStart !== "paused" && phaseAtStart !== "reported")
      ) {
        return {
          ok: false,
          code: "phase",
          text: `The child is ${phaseAtStart}; it cannot be re-prompted in that phase.`,
        };
      }
      const taskId = state.taskId;
      const heldAttemptId = state.attemptId;
      const contractKey = state.contractKey;
      const ref = state.ref;
      const total = state.total;
      const entryGen = generation;
      if (!taskId || !heldAttemptId || !ref || total === undefined) {
        return {
          ok: false,
          code: "phase",
          text: "The held child has no attempt identity, so it cannot be re-prompted.",
        };
      }
      // A continue round is a NEW work round on the SAME session. A paused
      // in-invocation repair keeps the current attempt and consumes no round.
      const isContinue = phaseAtStart === "reported";
      const nextAttemptId = isContinue ? opts?.attemptId?.trim() : undefined;
      if (isContinue && !nextAttemptId) {
        return {
          ok: false,
          code: "phase",
          text: "Continuing a reported child needs a new attempt id for the new work round.",
        };
      }
      if (isContinue && nextAttemptId === heldAttemptId) {
        return {
          ok: false,
          code: "phase",
          text: "Continuing a reported child needs a NEW attempt id; the reported round's identity cannot be reused.",
        };
      }
      const attemptForPrompt = nextAttemptId ?? heldAttemptId;
      // Size-check the complete repair before changing phase, cancelling the
      // retention timer or touching the held child. A refusal keeps the child,
      // its report and the original retention window available; an oversized
      // repair is never sliced and consumes no work round.
      let prompt: string;
      try {
        prompt = ports.buildPrompt({
          taskId,
          attemptId: attemptForPrompt,
          ref,
          total,
          warm: true,
          ...(repair?.trim() ? { repair } : {}),
          ...(lastInput?.cwd ? { cwd: lastInput.cwd } : {}),
          ...(lastInput?.workspace ? { workspace: lastInput.workspace } : {}),
        });
      } catch (error: unknown) {
        if (isOrchestratorKickoffOverflow(error)) {
          return { ok: false, code: "instruction_too_long", text: error.message };
        }
        throw error;
      }
      /**
       * True while the exact held child this re-prompt was admitted for is
       * still the current one. Every await in this function is followed by a
       * check: an accept/retry/expiry/abort may have released or replaced it.
       */
      const stillCurrent = (): boolean =>
        generation === entryGen &&
        child !== undefined &&
        state.phase === phaseAtStart &&
        state.attemptId === heldAttemptId &&
        state.contractKey === contractKey &&
        state.ref === ref &&
        state.taskId === taskId &&
        state.total === total;
      const superseded = (): ChildReenterResult => ({
        ok: false,
        code: "superseded",
        text: "The held child changed while the continuation was being admitted; nothing was re-prompted.",
      });
      if (!(await waitForPauseSettlement())) {
        return {
          ok: false,
          code: "phase",
          text: "The child is still pausing; wait for the pause to settle, then continue.",
        };
      }
      // Re-check after the await: a concurrent accept/retry/expiry may have
      // released or replaced the held child.
      if (!stillCurrent()) return superseded();
      // Never prompt on a half-switched session, and never continue on a model
      // the parent has moved away from: wait through the SAME model lane that
      // paused resume/start use, then re-validate the whole identity. A refusal
      // keeps the current model (already reported explicitly by the lane) and
      // does not block the round, exactly like resume.
      await runInModelLane(async () => {
        const target = child;
        if (!target || !stillCurrent()) return;
        await ensureDesiredModel(target);
      });
      if (!stillCurrent()) return superseded();
      // Admission fence: the caller records this work round NOW, synchronously,
      // while no prompt/listener can produce an event. A refusal consumes no
      // round and leaves the retained child/report/retention window untouched.
      if (isContinue && opts?.admit) {
        let admitted: { ok: true } | { ok: false; code?: string; text: string };
        try {
          admitted = opts.admit({ attemptId: attemptForPrompt, kind: "continue" });
        } catch (error: unknown) {
          return {
            ok: false,
            code: "record_failed",
            text: `The continuation could not be recorded before it was started: ${
              error instanceof Error ? error.message : String(error)
            }. Nothing was re-prompted and the retained child/report are unchanged.`,
          };
        }
        if (!admitted.ok) {
          return {
            ok: false,
            code: (admitted.code ?? "record_failed") as Extract<
              ChildReenterResult,
              { ok: false }
            >["code"],
            text: admitted.text,
          };
        }
      }
      // Advance the per-work-round fence: the retained physical session gets a
      // new generation, so a captured old listener, an old prompt's late
      // rejection, the dead retention timer and an in-flight old report can
      // never touch this round (even if SDK work was already queued).
      generation += 1;
      const gen = generation;
      // The new round starts from a clean per-round baseline: the old round's
      // summary/tool/deadline/evidence can never leak into it.
      clearContinueTimer();
      pauseState = "none";
      expectedAbort = undefined;
      settledOnce = false;
      failedOnce = false;
      // Carry bounded external-policy facts from the round that just settled:
      // the retained TODO list survives the reenter, so a cancellation the
      // policy caused must not be re-read as fresh in-scope work.
      if (policyRefusals.length > 0) {
        const cancelledNow = (state.todos ?? [])
          .filter(
            (item) =>
              (item.status ?? (item.completed ? "completed" : "pending")) ===
              "cancelled",
          )
          .map((item) => ({ step: item.step, text: item.text.slice(0, 200) }));
        priorPolicyFacts = [
          ...priorPolicyFacts,
          {
            attemptId: state.attemptId ?? "",
            refusals: [...policyRefusals],
            cancelled: cancelledNow,
          },
        ].slice(-4);
      }
      policyRefusals = [];
      clearAttemptEvidence();
      toolCalls = 0;
      summary = "";
      queuedNote = undefined;
      startedAt = now();
      unsubscribeEvents();
      publish({
        phase: "running",
        attemptId: attemptForPrompt,
        startedAt,
        pausedAt: undefined,
        pausePending: false,
        retrying: false,
        settlingAt: undefined,
        reportedAt: undefined,
        continueUntil: undefined,
        lastTool: undefined,
        lastError: undefined,
      });
      unsubscribe = child.subscribe((event) => onEvent(event, gen));
      armStallWatch(gen);
      if (perf?.enabled) {
        perf.record("child.repair", {
          durationMs: Math.max(0, now() - perfStartedAt),
          count: 1,
          refs: {
            ...(ref ? { rowRef: ref } : {}),
            ...(attemptForPrompt ? { attemptId: attemptForPrompt } : {}),
          },
        });
      }
      // Revalidate the retained context under the same generation fence with
      // the public proof port. Diagnostic only: the full kickoff above is still
      // the message, so an unproved context changes no behaviour today.
      const contextProof = child.contextProof?.();
      if (perf?.enabled) {
        perf.record("parent.action", {
          count: 1,
          metrics: { context_proof: contextProof?.proved === true ? 1 : 0 },
          ...(contextProof?.proved === false
            ? { reason: "unsupported" as const }
            : {}),
        });
      }
      // Short admission: return as soon as the child accepts the prompt. The
      // round's completion still arrives through `agent_settled`, and a prompt
      // rejection is reported exactly once for THIS attempt. A synchronous
      // throw is the same failure, reported before returning so the caller can
      // tell the admitted-but-failed round apart from a preflight refusal.
      let launched: Promise<void>;
      try {
        launched = child.prompt(prompt);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        fail(`the child could not be re-prompted: ${message}`, {
          kind: "provider",
        });
        return {
          ok: false,
          code: "prompt_failed",
          text: `The continuation was admitted for attempt ${attemptForPrompt} but the prompt failed: ${message}. The failed round was recorded once; the retained report is unchanged.`,
        };
      }
      void Promise.resolve(launched).catch((error: unknown) => {
        if (gen !== generation) return;
        if (pauseState !== "none") return;
        if (expectedAbort !== undefined) return;
        const message = error instanceof Error ? error.message : String(error);
        fail(`the child could not be re-prompted: ${message}`, {
          kind: "provider",
        });
      });
      return { ok: true, attemptId: attemptForPrompt };
    },

    async resume(note?: string) {
      if (state.phase !== "paused" || !child) return false;
      // Never prompt a session that is still aborting: that would steer the
      // continuation into the dying run instead of starting a real one.
      if (!(await waitForPauseSettlement())) return false;
      if (state.phase !== "paused" || !child) return false;
      const text =
        note?.trim() ||
        queuedNote ||
        "Continue the assigned row from where you stopped. Keep your task-local TODO list current, then finish with a short summary.";
      queuedNote = undefined;
      // Never prompt on a half-switched session: finish any in-flight switch
      // and apply the current desired model first. A refusal keeps the old
      // model (still resumable) and never blocks the resume.
      await runInModelLane(async () => {
        if (!child) return;
        await ensureDesiredModel(child);
      });
      if (state.phase !== "paused" || !child) return false;
      const gen = generation;
      const pausedForMs =
        perf?.enabled && typeof state.pausedAt === "number"
          ? Math.max(0, now() - state.pausedAt)
          : 0;
      pauseState = "none";
      expectedAbort = undefined;
      settledOnce = false;
      summary = "";
      publish({ phase: "running", pausedAt: undefined, pausePending: false, retrying: false });
      perf?.record("operator.wait", {
        durationMs: pausedForMs,
        count: 1,
        reason: "paused",
      });
      armStallWatch(gen);
      // Resume is a SHORT admission: controls (including a new pause) must not
      // wait for the whole run to finish. Completion/failure still arrives via
      // the event stream and the attempt-scoped rejection handler below.
      const launched = child.prompt(text);
      void launched.catch((error: unknown) => {
        if (gen !== generation) return;
        if (pauseState !== "none") return;
        if (expectedAbort !== undefined) return;
        const message = error instanceof Error ? error.message : String(error);
        fail(`the child could not resume: ${message}`, {
          kind: "provider",
        });
      });
      return true;
    },

    async abort(reason, opts) {
      const taskId = state.taskId ?? "";
      const attemptId = state.attemptId ?? "";
      const notify = opts?.notify !== false;
      const live =
        state.phase === "starting" ||
        state.phase === "running" ||
        state.phase === "paused";
      // A settled (or already stopped) child has no live work: release only and
      // never rewrite the report that already landed.
      if (!live || settledOnce) {
        generation += 1;
        expectedAbort = "abort";
        pauseState = "none";
        clearTimer();
        failWaiters();
        release();
        publish({
          phase: "disposed",
          pausePending: false,
          retrying: false,
          reportedAt: undefined,
          continueUntil: undefined,
        });
        return;
      }
      const todos = snapshotTodos();
      const refusals = snapshotPolicyRefusals();
      const evidence = snapshotEvidence("cancelled");
      generation += 1;
      expectedAbort = "abort";
      pauseState = "none";
      clearTimer();
      failWaiters();
      try {
        await child?.abort();
      } catch {
        /* ignore */
      }
      release();
      publish({
        phase: "disposed",
        pausePending: false,
        retrying: false,
        reportedAt: undefined,
        continueUntil: undefined,
      });
      if (taskId && attemptId) {
        try {
          await ports.onAborted?.({
            taskId,
            attemptId,
            reason,
            notify,
            todos,
            policyRefusals: refusals,
            evidence,
          });
        } catch {
          /* ignore */
        }
      }
    },

    async dispose() {
      const attemptId = state.attemptId;
      generation += 1;
      expectedAbort = "abort";
      pauseState = "none";
      clearTimer();
      failWaiters();
      release();
      publish({
        phase: "disposed",
        pausePending: false,
        retrying: false,
        reportedAt: undefined,
        continueUntil: undefined,
        ...(attemptId
          ? { lastRelease: { attemptId, reason: "dispose" as const, at: now() } }
          : {}),
      });
    },

    ownsChild() {
      return orchestratorChildOwned(state.phase);
    },

    releaseReported(reason) {
      if (state.phase !== "reported") return false;
      return releaseHeldChild(reason ?? "fresh_retry", {
        gen: generation,
        attemptId: state.attemptId,
      });
    },

    async releaseForAcceptance(attemptId) {
      const currentAttemptId = state.attemptId;
      if (
        attemptId !== null &&
        currentAttemptId !== undefined &&
        currentAttemptId !== attemptId
      ) {
        return {
          ok: false,
          code: "stale_attempt",
          text: `The owned child belongs to attempt ${currentAttemptId}, not ${attemptId}.`,
        };
      }
      // A report-ready child is released through the SAME fenced path the grace
      // timer uses, so acceptance can only commit with no owned child left.
      if (state.phase === "reported") {
        const released = releaseHeldChild("accept", {
          gen: generation,
          ...(currentAttemptId ? { attemptId: currentAttemptId } : {}),
        });
        return released
          ? { ok: true, released: true }
          : {
              ok: false,
              code: "stale_attempt",
              text: "The report-ready child changed while it was being released; nothing was accepted.",
            };
      }
      // A child that is starting, working, paused or still recording its report
      // is never released for acceptance: the row could close mid-flight.
      if (state.phase !== "idle" && state.phase !== "disposed") {
        return {
          ok: false,
          code: "child_busy",
          text: `The child is ${state.phase}${
            state.phase === "settling"
              ? " (its report is still being recorded)"
              : ""
          }; wait for it to finish, then release it for acceptance.`,
        };
      }
      return { ok: true, released: false };
    },

    recordRefusal(fact) {
      const check = fact.check.trim();
      const reason = fact.reason.trim();
      if (!check || !reason) return;
      const signature = `${fact.code ?? ""}|${fact.tool ?? ""}|${check}`;
      if (
        policyRefusalFacts.some(
          (entry) =>
            `${entry.code ?? ""}|${entry.tool ?? ""}|${entry.check}` ===
            signature,
        )
      ) {
        return;
      }
      policyRefusalFacts.push({
        ...fact,
        check: check.slice(0, 240),
        reason: reason.slice(0, 400),
      });
      if (policyRefusalFacts.length > MAX_CHILD_POLICY_REFUSALS * 4) {
        policyRefusalFacts.shift();
      }
    },

    async deliver(text) {
      const value = text.trim();
      if (!value) return { ok: false, error: "empty message" };
      if (state.phase === "paused") {
        queuedNote = value.slice(0, 2_000);
        return { ok: true, queued: true };
      }
      if (state.phase === "reported") {
        return {
          ok: false,
          error:
            "the child's report is ready; continue it with a repair (orchestrator_continue / /orchestrator resume) or start a fresh retry — a plain message is not queued in that phase",
        };
      }
      if (state.phase !== "running" || !child) {
        return { ok: false, error: "no running child" };
      }
      try {
        await child.prompt(value);
        return { ok: true };
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
