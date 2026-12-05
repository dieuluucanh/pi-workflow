/**
 * Workflow Extension — Direct Build continuation policy (pure).
 *
 * Direct Build used to end whenever the model produced a normal final answer,
 * even with open TODO rows: every reminder was display-only. This module owns
 * the decision for *one* bounded continuation of the same run:
 *
 *   - a conservative natural-language "resume the current work" classifier,
 *   - the progress / budget accounting,
 *   - the settlement decision (complete, pause, or nothing to say),
 *   - the short mission and continuation text the model receives.
 *
 * Everything here is host-free and side-effect free: no Pi/TUI imports, no
 * filesystem, no timers and no mutable module state. `index.ts` owns the live
 * facts and performs the effects; the controller below is created per
 * extension factory instance, never shared between sessions.
 *
 * The module is deliberately NOT an execution engine: it never creates rows,
 * never marks a row done, never grants an approval and never schedules a step.
 * The model still owns the mutable TODO list; this only decides whether Pi
 * should offer it one more in-run turn.
 */

/** `customType` of the continuation instruction the boundary appends. */
export const BUILD_CONTINUE_CUSTOM_TYPE = "workflow-build-continue";

/** `customType` of the approved-plan kickoff (unchanged surface). */
export const BUILD_START_CUSTOM_TYPE = "workflow-plan-execute";

/** Message type of the Build mission injected at `before_agent_start`. */
export const BUILD_MISSION_CUSTOM_TYPE = "workflow-build-mission";

/**
 * Request-local guidance for the one initial TODO batch. Filtered out of every
 * request once the batch is published, so the kickoff run cannot later see
 * "create the list" next to "use the existing list".
 */
export const BUILD_SETUP_CUSTOM_TYPE = "workflow-build-setup";

/** Request-local notice for an approved kickoff that could not be verified. */
export const BUILD_SETUP_BLOCKED_CUSTOM_TYPE = "workflow-build-setup-blocked";

/**
 * Bounded limits. These only ever *stop* autonomous work; a human prompt is
 * always still accepted. A single already-running tool is never interrupted.
 */
export const BUILD_CONTINUATION_LIMITS = Object.freeze({
  /** Hard cap on boundary continuations in one armed run. */
  maxContinuations: 32,
  /** Wall-clock budget for one armed run (checked at boundaries only). */
  maxElapsedMs: 90 * 60_000,
  /** Consecutive no-progress boundaries tolerated before pausing. */
  maxNoProgressContinuations: 2,
  /**
   * Tokens kept free for the next request. Cached input still occupies the
   * window, so it counts. When usage is unknown we treat it as inadequate.
   */
  reserveTokens: 16_384,
} as const);

export type BuildContinuationIntent = "resume" | "one-step" | null;

const CONTINUE_VERB =
  /\b(continue|resume|carry on|keep going|pick up|proceed)\b/i;
const FINISH_VERB = /\b(finish|complete|close out|wrap up)\b/i;
const EXECUTION_NOUN =
  /\b(build|build mode|direct build|todo|todos|todo list|remaining|steps?|rows?|plan|execution|implementation|work)\b/i;
const LEFT_OFF = /\b(continue|resume|pick (it )?up|carry on)\b[^.?!]{0,24}\bwhere\b[^.?!]{0,24}\b(left off|stopped|are|got to)\b/i;
const ONE_STEP_ONLY =
  /\b(just|only|exactly|single)\b[^.!?]{0,24}\b(step|row|item)\b/i;
const NEGATED =
  /\b(don'?t|do not|never|stop|no need to|without)\s+(continue|continuing|resume|resuming|finish|finishing|complete|completing|proceed)\b/i;
const QUESTION_START =
  /^(what|why|how|when|where|which|who|is|are|can|could|should|would|does|did|do)\b/i;
const QUOTED = /(^["'`“”‘’])|(["'`“”])(continue|resume|finish|complete|carry on)\b/i;

/**
 * Classify a human input as consent to keep the *current* Build list going.
 *
 * Conservative by construction: a bare "continue", a question, quoted or
 * negated text, and a request scoped to one step all return `null`/`one-step`
 * instead of arming the remainder of the list. Callers still drop
 * extension-authored, steering and follow-up inputs before asking.
 */
export function detectBuildContinuationIntent(text: string): BuildContinuationIntent {
  const raw = typeof text === "string" ? text.trim() : "";
  if (raw.length === 0) return null;
  if (raw.startsWith("/")) return null;
  if (QUOTED.test(raw)) return null;
  if (NEGATED.test(raw)) return null;
  if (/\?/.test(raw)) return null;
  if (QUESTION_START.test(raw)) return null;
  if (ONE_STEP_ONLY.test(raw)) {
    // "only the next step" is explicit scope narrowing, not list consent.
    return "one-step";
  }
  if (LEFT_OFF.test(raw)) return "resume";
  const hasVerb = CONTINUE_VERB.test(raw) || FINISH_VERB.test(raw);
  if (!hasVerb) return null;
  if (!EXECUTION_NOUN.test(raw)) return null;
  return "resume";
}

/** True only for the explicit "continue the current TODO list" phrasing. */
export function isExplicitTodoListRequest(text: string): boolean {
  return /\b(todo list|todos|remaining (steps|rows|work))\b/i.test(text) &&
    detectBuildContinuationIntent(text) === "resume";
}

/** Live TODO state the controller is bound to. */
export interface BuildScopeSnapshot {
  /** Workflow mode at observation time (`"build"` for a live scope). */
  mode: string | null;
  /** Todo store owner (`ordinary` for a top-level session). */
  owner: string;
  /** Authorized plan, when the scope came from an approved handoff. */
  planPath: string | null;
  totalRows: number;
  remainingRows: number;
  /** First open row ref, or null when nothing is open. */
  firstOpenRef: string | null;
  /** Stable identity of the DONE set (ref + text), for progress detection. */
  doneSignature: string;
  /** Everything that marks the scope as belonging to this run. */
  sessionRef: string;
  generation: number;
}

export interface BoundaryFacts {
  outcome: "completed" | "aborted" | "error";
  /** Final assistant stop reason at this boundary, when known. */
  stopReason: string | null;
  /** Host already has queued human/host work for the next turn. */
  hasPendingMessages: boolean;
  /** A previous handler already requested continuation. */
  continueAlreadyRequested: boolean;
  /** Effective context usage in tokens, or null when the host cannot say. */
  usageTokens: number | null;
  /** Model context window in tokens, or null when unknown. */
  contextLimitTokens: number | null;
  nowMs: number;
  /** A genuine blocker the model reported through `workflow_todo pause`. */
  pausedReason: string | null;
}

export type BuildStopReason =
  | "not-armed"
  | "mode-left-build"
  | "foreign-owner"
  | "no-open-work"
  | "user-work-pending"
  | "already-continuing"
  | "aborted"
  | "error"
  | "length"
  | "paused-by-model"
  | "no-progress-cap"
  | "continuation-cap"
  | "elapsed-budget"
  | "context-budget"
  | "scope-changed";

export type BoundaryDecision =
  | {
      action: "continue";
      reason: "work-remains" | "recover";
      /** Whether the previous boundary produced progress. */
      progressed: boolean;
      remaining: number;
      firstOpenRef: string | null;
    }
  | { action: "stop"; reason: BuildStopReason; remaining: number }
  | { action: "yield"; reason: BuildStopReason };

export interface CompletionDecision {
  settled: boolean;
  reason:
    | "completed"
    | "aborted"
    | "error"
    | "open-work"
    | "empty-list"
    | "not-armed"
    | "not-settled";
  done: number;
  remaining: number;
  cancelled: number;
}

interface ControllerState {
  armed: boolean;
  scope: BuildScopeSnapshot | null;
  startedAt: number;
  continuations: number;
  noProgress: number;
  lastDoneSignature: string;
  lastRemaining: number;
  lastPlanPath: string | null;
  pausedReason: string | null;
  lastStopReason: BuildStopReason | null;
  lastProgressed: boolean;
}

/**
 * One armed Direct Build scope per extension factory instance.
 *
 * `arm()` is called only from an actual work start (an approved kickoff or a
 * human resume request), never from mode entry, restore or a reload. The state
 * is intentionally in-memory: a restart cannot replay autonomous turns.
 */
export function createBuildContinuationController(
  limits: {
    maxContinuations: number;
    maxElapsedMs: number;
    maxNoProgressContinuations: number;
    reserveTokens: number;
  } = BUILD_CONTINUATION_LIMITS,
) {
  const state: ControllerState = {
    armed: false,
    scope: null,
    startedAt: 0,
    continuations: 0,
    noProgress: 0,
    lastDoneSignature: "",
    lastRemaining: 0,
    lastPlanPath: null,
    pausedReason: null,
    lastStopReason: null,
    lastProgressed: false,
  };

  function reset(): void {
    state.armed = false;
    state.scope = null;
    state.startedAt = 0;
    state.continuations = 0;
    state.noProgress = 0;
    state.lastDoneSignature = "";
    state.lastRemaining = 0;
    state.lastPlanPath = null;
    state.pausedReason = null;
    state.lastStopReason = null;
    state.lastProgressed = false;
  }

  return {
    limits,

    arm(scope: BuildScopeSnapshot, nowMs: number): void {
      reset();
      state.armed = true;
      state.scope = { ...scope };
      state.startedAt = nowMs;
      state.lastDoneSignature = scope.doneSignature;
      state.lastRemaining = scope.remainingRows;
      state.lastPlanPath = scope.planPath;
    },

    disarm(reason: BuildStopReason | null = null): void {
      if (reason !== null) state.lastStopReason = reason;
      reset();
    },

    isArmed(): boolean {
      return state.armed;
    },

    /** The scope the controller was armed for (identity check only). */
    scope(): BuildScopeSnapshot | null {
      return state.scope === null ? null : { ...state.scope };
    },

    /** Record a genuine blocker reported by the model. */
    notePause(reason: string): void {
      state.pausedReason = reason.trim().slice(0, 500);
    },

    pausedReason(): string | null {
      return state.pausedReason;
    },

    lastStopReason(): BuildStopReason | null {
      return state.lastStopReason;
    },

    /** Accounting only: never mutates the TODO list or the mode. */
    counters(): { continuations: number; noProgress: number; progressed: boolean } {
      return {
        continuations: state.continuations,
        noProgress: state.noProgress,
        progressed: state.lastProgressed,
      };
    },

    /**
     * Decide one boundary. Callers pass freshly observed live facts; the
     * controller never re-reads state it was not given.
     */
    decide(scope: BuildScopeSnapshot, facts: BoundaryFacts): BoundaryDecision {
      const remaining = scope.remainingRows;
      if (!state.armed) return { action: "yield", reason: "not-armed" };
      // The Orchestrator parent is a Builder too: its ordinary TODO list may
      // drive the same continuation loop. Child turns never reach this scope.
      if (scope.mode !== "build" && scope.mode !== "orchestrator") {
        state.lastStopReason = "mode-left-build";
        return { action: "stop", reason: "mode-left-build", remaining };
      }
      if (scope.owner !== "ordinary") {
        state.lastStopReason = "foreign-owner";
        return { action: "stop", reason: "foreign-owner", remaining };
      }
      if (state.scope !== null) {
        const armed = state.scope;
        const sameScope =
          armed.sessionRef === scope.sessionRef &&
          armed.generation === scope.generation &&
          (armed.planPath ?? null) === (scope.planPath ?? null);
        if (!sameScope) {
          state.lastStopReason = "scope-changed";
          return { action: "stop", reason: "scope-changed", remaining };
        }
      }
      if (facts.outcome === "aborted" || facts.stopReason === "aborted") {
        state.lastStopReason = "aborted";
        return { action: "stop", reason: "aborted", remaining };
      }
      if (facts.outcome === "error" || facts.stopReason === "error") {
        state.lastStopReason = "error";
        return { action: "stop", reason: "error", remaining };
      }
      if (facts.stopReason === "length") {
        state.lastStopReason = "length";
        return { action: "stop", reason: "length", remaining };
      }
      if (facts.pausedReason !== null || state.pausedReason !== null) {
        state.lastStopReason = "paused-by-model";
        return { action: "stop", reason: "paused-by-model", remaining };
      }
      if (remaining <= 0) {
        state.lastStopReason = "no-open-work";
        return { action: "yield", reason: "no-open-work" };
      }
      if (facts.hasPendingMessages) {
        // Human/host work owns the next turn: never compete with it.
        state.lastStopReason = "user-work-pending";
        return { action: "stop", reason: "user-work-pending", remaining };
      }
      if (facts.continueAlreadyRequested) {
        state.lastStopReason = "already-continuing";
        return { action: "yield", reason: "already-continuing" };
      }

      const progressed =
        scope.doneSignature !== state.lastDoneSignature ||
        remaining < state.lastRemaining;
      state.lastProgressed = progressed;
      if (progressed) {
        state.lastDoneSignature = scope.doneSignature;
        state.lastRemaining = remaining;
        state.noProgress = 0;
      } else {
        state.noProgress += 1;
      }

      if (state.noProgress > limits.maxNoProgressContinuations) {
        state.lastStopReason = "no-progress-cap";
        return { action: "stop", reason: "no-progress-cap", remaining };
      }
      if (state.continuations >= limits.maxContinuations) {
        state.lastStopReason = "continuation-cap";
        return { action: "stop", reason: "continuation-cap", remaining };
      }
      if (facts.nowMs - state.startedAt >= limits.maxElapsedMs) {
        state.lastStopReason = "elapsed-budget";
        return { action: "stop", reason: "elapsed-budget", remaining };
      }
      if (
        facts.usageTokens === null ||
        facts.contextLimitTokens === null ||
        !Number.isFinite(facts.usageTokens) ||
        !Number.isFinite(facts.contextLimitTokens) ||
        facts.usageTokens + limits.reserveTokens >= facts.contextLimitTokens
      ) {
        state.lastStopReason = "context-budget";
        return { action: "stop", reason: "context-budget", remaining };
      }

      state.continuations += 1;
      return {
        action: "continue",
        reason: progressed ? "work-remains" : "recover",
        progressed,
        remaining,
        firstOpenRef: scope.firstOpenRef,
      };
    },

    /**
     * Final settlement. Completion is only claimed at real settlement with no
     * open work; the caller decides when that moment is.
     */
    completion(
      scope: BuildScopeSnapshot,
      facts: { aborted: boolean; outcome: "completed" | "aborted" | "error" },
    ): CompletionDecision {
      const done = Math.max(0, scope.totalRows - scope.remainingRows);
      if (facts.aborted || facts.outcome === "aborted") {
        return { settled: false, reason: "aborted", done, remaining: scope.remainingRows, cancelled: 0 };
      }
      if (facts.outcome === "error") {
        return { settled: false, reason: "error", done, remaining: scope.remainingRows, cancelled: 0 };
      }
      if (scope.totalRows === 0) {
        return { settled: false, reason: "empty-list", done: 0, remaining: 0, cancelled: 0 };
      }
      if (scope.remainingRows > 0) {
        return { settled: false, reason: "open-work", done, remaining: scope.remainingRows, cancelled: 0 };
      }
      return { settled: true, reason: "completed", done, remaining: 0, cancelled: 0 };
    },
  };
}

export type BuildContinuationController = ReturnType<
  typeof createBuildContinuationController
>;

/** Short mission block for an armed Build run (injected per run). */
export function buildMissionBlock(scope: {
  planPath: string | null;
  remainingRows: number;
  firstOpenRef: string | null;
}): string {
  const plan = scope.planPath ? `Plan: ${scope.planPath}` : "Plan: (none attached)";
  const first = scope.firstOpenRef ? `First open row: ${scope.firstOpenRef}.` : "";
  return [
    "[BUILD MODE — authorized execution]",
    plan,
    `Open rows: ${scope.remainingRows}. ${first}`.trim(),
    "Use the existing TODO list; do not recreate or reorder it. Mark a row done only after its work and checks are complete.",
    "Work the next open row, then the next one, without a routine summary between rows.",
    "If a required action is refused or a real external blocker exists, record it with `workflow_todo pause` instead of repeating it.",
    "Run the plan's `## Verification` with ordinary tools before closing the last substantive row, or say why it cannot run.",
  ].join("\n");
}

/** The display-hidden instruction appended by the continuation boundary. */
export function buildContinuationDraft(input: {
  planPath: string | null;
  remainingRows: number;
  firstOpenRef: string | null;
  recover: boolean;
  lastReason: string | null;
}): string {
  return [
    "[DIRECT BUILD CONTINUATION — SAME RUN]",
    input.planPath ? `Plan: ${input.planPath}` : "Plan: (none attached)",
    `Still open: ${input.remainingRows} row(s).${input.firstOpenRef ? ` Next: ${input.firstOpenRef}.` : ""}`,
    "Continue the existing TODO list; do not recreate, reorder or re-approve anything.",
    ...(input.recover
      ? [
          "The previous boundary produced no new completed row.",
          "Take a smaller step: make one guarded edit or run one focused check, verify it, then record the row only if it is genuinely finished.",
          "Do not repeat a path, command or approach the session already refused.",
        ]
      : []),
    ...(input.lastReason ? [`Reason: ${input.lastReason}`] : []),
  ].join("\n");
}

/** Human-facing pause notice. Never starts a turn. */
export function buildPauseNotice(input: {
  reason: BuildStopReason;
  done: number;
  remaining: number;
  firstOpenRef: string | null;
  detail: string | null;
}): string {
  const first = input.firstOpenRef ? ` Next: ${input.firstOpenRef}.` : "";
  const detail = input.detail ? ` ${input.detail}` : "";
  const head = `Direct Build paused — ${input.reason}. ${input.done} done, ${input.remaining} open.${first}${detail}`;
  if (input.reason === "context-budget") {
    return `${head} Compact the session (/compact) or continue with a new Build prompt.`;
  }
  if (input.reason === "no-progress-cap" || input.reason === "continuation-cap" || input.reason === "elapsed-budget") {
    return `${head} Send a new Build prompt to resume.`;
  }
  if (input.reason === "mode-left-build") {
    return `${head} Execution stopped when the mode changed.`;
  }
  return `${head} Send a new Build prompt to resume.`;
}

/** Host-capability notices (shown at most once per run). */
export const BUILD_CONTINUATION_UNSUPPORTED_NOTICE =
  "Automatic Build continuation unavailable on this host; use a new Build prompt to continue.";
export const BUILD_CONTINUATION_COMPAT_NOTICE =
  "Automatic Build continuation requires Pi 1.5.0 or later with settlement hooks; if Build stops early, send another Build prompt.";
