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

import type { ProgressRecord } from "./direct-build-progress.ts";

/** `customType` of the continuation instruction the boundary appends. */
export const BUILD_CONTINUE_CUSTOM_TYPE = "workflow-build-continue";
/** `customType` of the approved-plan kickoff (unchanged surface). */
export const BUILD_START_CUSTOM_TYPE = "workflow-plan-execute";

/** Message type of the Build mission injected at `before_agent_start`. */
export const BUILD_MISSION_CUSTOM_TYPE = "workflow-build-mission";

/** Message type of a short superseding Build status update. */
export const BUILD_STATUS_CUSTOM_TYPE = "workflow-build-status";

/** The single bounded instruction used after an output-limit cutoff. */
export const BUILD_LENGTH_RECOVERY_DIRECTIVE =
  "Your previous response reached its output limit. Check the last successful tool result and current file state. Continue the active row with one small, independently checkable edit. Use an anchored edit of one function or section, aiming for under 100 changed lines and under 2,000 generated argument tokens. Read only the necessary range if uncertain. Finish the tool call before planning the next chunk. Inspect the result and run a focused check when appropriate. Avoid whole-file replacements, repeated broad reads and long narration. If the change cannot be split safely, report the precise blocker.";

/** Conservative room for the recovery draft and its input metadata. */
export const LENGTH_RECOVERY_DRAFT_OVERHEAD_TOKENS = 4_096;

/**
 * Provenance metadata for workflow-injected guidance.
 *
 * Pi copies `details` onto the persisted custom message entry and restores it
 * on reload (`appendCustomMessageEntry` / `createCustomMessage`), so a
 * projection can tell live workflow guidance from arbitrary user text or from
 * an older authorization's revoked guidance. It is never sent to the model.
 */
export type WorkflowGuidanceKind =
  | "mission"
  | "status"
  | "setup"
  | "blocked"
  | "reminder"
  | "correction"
  | "continue"
  | "plan"
  | "director"
  | "orchestrator"
  | "btw";

export interface WorkflowGuidanceDetails {
  workflowGuidance: {
    v: 1;
    kind: WorkflowGuidanceKind;
    /** Per-authorization execution scope identity (never reused). */
    scopeId?: string | null;
    sessionRef?: string;
    generation?: number;
    owner?: string;
    planPath?: string | null;
    ticketId?: string | null;
    /** Finalized-turn key for one-shot reminder/correction delivery. */
    turnKey?: string;
    purpose?: string;
    /** True when the block is explicitly a point-in-time snapshot. */
    snapshot?: boolean;
    /** True for the bounded output-limit recovery instruction. */
    lengthRecovery?: boolean;
    /** Plan authoring kind for a plan-context message. */
    authoringKind?: "plan" | "director";
    /** Stable scope key for non-Build guidance (plan/orchestrator/director). */
    scopeKey?: string;
  };
}

export function guidanceDetails(
  guidance: WorkflowGuidanceDetails["workflowGuidance"],
): WorkflowGuidanceDetails {
  return { workflowGuidance: guidance };
}

/** Read proven workflow provenance from a message; null for user/foreign text. */
export function readGuidance(
  message: unknown,
): WorkflowGuidanceDetails["workflowGuidance"] | null {
  const raw = (message as any)?.details?.workflowGuidance;
  if (!raw || typeof raw !== "object") return null;
  if ((raw as any).v !== 1) return null;
  if (typeof (raw as any).kind !== "string") return null;
  return raw as WorkflowGuidanceDetails["workflowGuidance"];
}

export function isWorkflowGuidance(message: unknown): boolean {
  return readGuidance(message) !== null;
}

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
  /**
   * No default cap on productive boundaries. A finite value is an explicit
   * operator budget, enforced with `budget-exhausted`; healthy work is bounded
   * by the stagnation/failure policy below, not by an arbitrary turn count.
   */
  maxContinuations: Number.POSITIVE_INFINITY,
  /** No default wall-clock stop. A finite value is an explicit operator budget. */
  maxElapsedMs: Number.POSITIVE_INFINITY,
  /** Consecutive barren boundaries tolerated before pausing (two recoveries). */
  maxNoProgressContinuations: 2,
  /**
   * Bounded obligation-aware recovery: consecutive verification-only boundaries
   * without genuine implementation/diagnostic progress tolerated per obligation.
   */
  maxVerificationRecovery: 3,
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
/** Closed whole-utterance consent (after the quoted/negated/question filters). */
const APPROVAL_UTTERANCE =
  /^(?:pls |please )?(?:go ahead|proceed|carry on|keep going|do it)[.!]?$/i;
/** A request to propose/draft/show a list or plan is never execution consent. */
const PROPOSE_ONLY =
  /\b(propose|draft|suggest|show|display|write|create)\b[^.?!]{0,40}\b(todo|todos|todo list|plan)\b/i;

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
  const leadingToken = raw.split(/\s+/, 1)[0] ?? "";
  // A POSIX absolute plan path starts with "/" too. Only reject a
  // leading slash command, not an absolute path with additional segments.
  if (
    raw.startsWith("//") ||
    (raw.startsWith("/") && !leadingToken.slice(1).includes("/"))
  ) {
    return null;
  }
  if (QUOTED.test(raw)) return null;
  if (NEGATED.test(raw)) return null;
  if (/\?/.test(raw)) return null;
  if (APPROVAL_UTTERANCE.test(raw)) return "resume";
  if (QUESTION_START.test(raw)) return null;
  if (PROPOSE_ONLY.test(raw) && !CONTINUE_VERB.test(raw)) return null;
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
  /** Stable session branch root; never the changing leaf id. */
  branchId?: string;
  /** Stable identity of the active implementation row. */
  firstOpenId?: string | null;
  /** Content identity of the approved plan, when one is attached. */
  planHash?: string | null;
  /** True only for a directly authorized, non-child Build scope. */
  interactive?: boolean;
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
  /** Rows the operator cancelled: not open, but not verified work either. */
  cancelledRows?: number;
  /** Explicit plan checks still failed/blocked/not run at this revision. */
  outstandingVerification?: number;
  /** Ids of obligations whose current disposition is passed (optional). */
  passedObligationIds?: string[];
  /** Ids of non-passed obligations (optional). */
  openObligationIds?: string[];
  /** Stable identity of the DONE set (ref + text), for progress detection. */
  doneSignature: string;
  /** Stable ids of completed rows: set membership, not counts or captions. */
  doneIds?: string[];
  /** Everything that marks the scope as belonging to this run. */
  sessionRef: string;
  generation: number;
  /** Fresh identity allocated on every legitimate arm (never reused). */
  scopeId?: string | null;
}

export interface TerminalAssistantFacts {
  /** Host/provided terminal identity; null when it cannot be established. */
  identity: string | null;
  stopReason: string | null;
  rawStopReason: string | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  /** Catalog/request configuration, never a claim about the wire. */
  configuredMaxTokens: number | null;
  /** Explicit host-reported effective cap, or null when unknown. */
  effectiveMaxTokens: number | null;
  contextUsageTokens: number | null;
  contextLimitTokens: number | null;
  /** Whether context usage already includes the terminal output tokens. */
  usageIncludesOutput: boolean;
  toolCallCount: number | null;
  hasUnresolvedToolWork: boolean;
  fresh: boolean;
}

export interface LengthRecoveryPause {
  outputTokens: number | null;
  configuredMaxTokens: number | null;
  toolCallCount: number | null;
  recoveryExhausted: boolean;
  contextPressure: boolean;
  disabled: boolean;
  branchInvalidated?: boolean;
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
  /**
   * Bounded row-local evidence observed since the previous boundary. When the
   * caller supplies this, only independently observed work (or a newly
   * accepted stable row id) resets stagnation; a changed caption, a lower open
   * count from cancellation or a fresh checkpoint is never progress.
   */
  evidence?: ProgressRecord | null;
  /** Pure scoped-recovery directive from recovery-policy.ts (optional). */
  recovery?: {
    action: string;
    reason: string;
    nextObjective?: string | null;
    incidentId?: string | null;
    nonDiscriminatingAttempts?: number;
  } | null;
  /** Fresh terminal assistant evidence for the current run, when available. */
  terminalAssistant?: TerminalAssistantFacts | null;
  /** Recovery policy and overhead; unknown policy fails closed. */
  lengthRecovery?: {
    automaticEnabled: boolean;
    automaticDeniedReason?: "policy" | "branch" | null;
    draftOverheadTokens?: number;
  } | null;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function positiveFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/** A bounded identity derived only from host/provider metadata. */
export function terminalAssistantIdentity(message: unknown): string | null {
  const record = message as any;
  if (typeof record?.responseId === "string" && record.responseId.trim()) {
    return `response:${record.responseId.trim().slice(0, 200)}`;
  }
  if (typeof record?.timestamp === "number" && Number.isFinite(record.timestamp)) {
    return `timestamp:${record.timestamp}`;
  }
  return null;
}

function unresolvedToolWork(
  messages: unknown[] | undefined,
  terminal: any,
  identity: string | null,
): boolean {
  if (!Array.isArray(messages)) return true;
  let terminalIndex = messages.findIndex((message) => message === terminal);
  if (terminalIndex < 0 && identity) {
    terminalIndex = messages.findIndex(
      (message) => terminalAssistantIdentity(message) === identity,
    );
  }
  if (terminalIndex < 0) terminalIndex = messages.length - 1;
  const pending = new Set<string>();
  let unknownCall = false;
  for (let index = 0; index <= terminalIndex; index += 1) {
    const message: any = messages[index];
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type !== "toolCall") continue;
        if (typeof block.id === "string" && block.id) pending.add(block.id);
        else unknownCall = true;
      }
    } else if (message?.role === "toolResult") {
      if (typeof message.toolCallId === "string" && message.toolCallId) {
        pending.delete(message.toolCallId);
      } else {
        unknownCall = true;
      }
    }
  }
  return unknownCall || pending.size > 0;
}

/**
 * Extract bounded facts without retaining prompt, reasoning, tool bodies or
 * other message content. Missing metadata remains null and never becomes an
 * automatic-recovery eligibility claim.
 */
export function readTerminalAssistantFacts(
  message: unknown,
  options: {
    identity?: string | null;
    fresh?: boolean;
    configuredMaxTokens?: number | null;
    effectiveMaxTokens?: number | null;
    contextUsageTokens?: number | null;
    contextLimitTokens?: number | null;
    usageIncludesOutput?: boolean;
    hasUnresolvedToolWork?: boolean;
    messages?: unknown[];
    outputTokens?: number | null;
    reasoningTokens?: number | null;
    toolCallCount?: number | null;
  } = {},
): TerminalAssistantFacts | null {
  const record = message as any;
  if (!record || record.role !== "assistant") return null;
  const content = Array.isArray(record.content) ? record.content : null;
  const calls = content
    ? content.filter((block: any) => block?.type === "toolCall")
    : null;
  const usage = record.usage && typeof record.usage === "object" ? record.usage : {};
  const identity = options.identity !== undefined
    ? options.identity
    : terminalAssistantIdentity(record);
  const outputTokens = finiteNonNegative(
    options.outputTokens !== undefined ? options.outputTokens : usage.output,
  );
  const reasoningTokens = finiteNonNegative(
    options.reasoningTokens !== undefined
      ? options.reasoningTokens
      : usage.reasoning,
  );
  const toolCallCount = options.toolCallCount !== undefined
    ? finiteNonNegative(options.toolCallCount)
    : calls
      ? calls.length
      : null;
  const unresolved = options.hasUnresolvedToolWork !== undefined
    ? options.hasUnresolvedToolWork
    : unresolvedToolWork(options.messages, record, identity);
  return {
    identity: typeof identity === "string" && identity ? identity.slice(0, 240) : null,
    stopReason: typeof record.stopReason === "string" ? record.stopReason : null,
    rawStopReason:
      typeof record.rawStopReason === "string" ? record.rawStopReason : null,
    outputTokens,
    reasoningTokens,
    configuredMaxTokens: positiveFinite(options.configuredMaxTokens),
    effectiveMaxTokens: positiveFinite(options.effectiveMaxTokens),
    contextUsageTokens: finiteNonNegative(options.contextUsageTokens),
    contextLimitTokens: positiveFinite(options.contextLimitTokens),
    usageIncludesOutput: options.usageIncludesOutput === true,
    toolCallCount,
    hasUnresolvedToolWork:
      (toolCallCount ?? 0) > 0 && record.stopReason === "length"
        ? true
        : unresolved,
    fresh: options.fresh === true,
  };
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
  | "verification-stalled"
  | "recovery-required"
  | "budget-exhausted"
  | "context-budget"
  | "scope-changed";

export type BoundaryDecision =
  | {
      action: "continue";
      reason: "work-remains" | "recover" | "length-recovery";
      /** Whether the previous boundary produced progress. */
      progressed: boolean;
      remaining: number;
      firstOpenRef: string | null;
      /** One targeted recovery objective, only when an incident needs it. */
      recoveryContext?: string | null;
      /** True only for the guarded output-limit recovery proposal. */
      lengthRecovery?: boolean;
    }
  | {
      action: "stop";
      reason: BuildStopReason;
      remaining: number;
      lengthRecovery?: LengthRecoveryPause;
    }
  | { action: "yield"; reason: BuildStopReason };

export interface CompletionDecision {
  settled: boolean;
  reason:
    | "completed"
    | "aborted"
    | "error"
    | "open-work"
    | "empty-list"
    | "cancelled-work"
    | "verification-outstanding"
    | "not-armed"
    | "not-settled";
  done: number;
  remaining: number;
  cancelled: number;
  /** All rows are done (no open/cancelled rows); verification may still be open. */
  implementationComplete: boolean;
  /** Implementation complete and every required plan check passed/waived. */
  verified: boolean;
}

interface ControllerState {
  armed: boolean;
  scope: BuildScopeSnapshot | null;
  startedAt: number;
  continuations: number;
  noProgress: number;
  lastDoneSignature: string;
  lastDoneIds: Set<string>;
  lastRemaining: number;
  lastPlanPath: string | null;
  pausedReason: string | null;
  lastStopReason: BuildStopReason | null;
  /**
   * Terminal reason retained across `disarm()`: resetting the transient
   * counters must never erase why the run stopped (no silent idle state).
   */
  retainedStopReason: BuildStopReason | null;
  lastProgressed: boolean;
  /** Per-obligation bounded recovery state (cleared by reset). */
  verificationRecovery: Map<
    string,
    { used: number; everPassed: boolean; lastCreditEpoch: number }
  >;
  /** Genuine implementation epoch (incremented on non-doc work/row close). */
  workEpoch: number;
  /** Durable recovery reservations, independent of arm/reset lifetimes. */
  lengthRecovery: Map<
    string,
    { used: boolean; sourceTurnKey: string | null }
  >;
}

/**
 * One armed Direct Build scope per extension factory instance.
 *
 * `arm()` is called only from an actual work start (an approved kickoff or a
 * human resume request), never from mode entry, restore or a reload. The state
 * is intentionally in-memory: a restart cannot replay autonomous turns.
 */
function lengthRecoveryKey(scope: BuildScopeSnapshot): string | null {
  if (
    !scope.sessionRef ||
    !scope.branchId ||
    scope.branchId === "unknown" ||
    !scope.firstOpenId ||
    !scope.firstOpenRef ||
    (scope.planPath !== null && !scope.planHash)
  ) {
    return null;
  }
  return JSON.stringify([
    scope.sessionRef,
    scope.branchId,
    scope.planPath ?? null,
    scope.planHash ?? null,
    scope.firstOpenId,
  ]);
}

function lengthPause(
  terminal: TerminalAssistantFacts | null | undefined,
  over: Partial<LengthRecoveryPause> = {},
): LengthRecoveryPause {
  return {
    outputTokens: terminal?.outputTokens ?? null,
    configuredMaxTokens: terminal?.configuredMaxTokens ?? null,
    toolCallCount: terminal?.toolCallCount ?? null,
    recoveryExhausted: false,
    contextPressure: false,
    disabled: false,
    ...over,
  };
}

function knownOutputCapHit(terminal: TerminalAssistantFacts): boolean {
  return Boolean(
    terminal.fresh &&
      terminal.identity &&
      terminal.stopReason === "length" &&
      (terminal.rawStopReason === null || terminal.rawStopReason === "length") &&
      terminal.outputTokens !== null &&
      terminal.configuredMaxTokens !== null &&
      terminal.outputTokens === terminal.configuredMaxTokens &&
      (terminal.effectiveMaxTokens === null ||
        terminal.effectiveMaxTokens === terminal.outputTokens) &&
      terminal.toolCallCount === 0 &&
      !terminal.hasUnresolvedToolWork &&
      terminal.contextUsageTokens !== null &&
      terminal.contextLimitTokens !== null &&
      terminal.usageIncludesOutput,
  );
}

export function createBuildContinuationController(
  limits: {
    maxContinuations: number;
    maxElapsedMs: number;
    maxNoProgressContinuations: number;
    maxVerificationRecovery: number;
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
    lastDoneIds: new Set(),
    lastRemaining: 0,
    lastPlanPath: null,
    pausedReason: null,
    lastStopReason: null,
    retainedStopReason: null,
    lastProgressed: false,
    verificationRecovery: new Map(),
    workEpoch: 0,
    lengthRecovery: new Map(),
  };

  function reset(): void {
    state.armed = false;
    state.scope = null;
    state.startedAt = 0;
    state.continuations = 0;
    state.noProgress = 0;
    state.lastDoneSignature = "";
    state.lastDoneIds = new Set();
    state.lastRemaining = 0;
    state.lastPlanPath = null;
    state.pausedReason = null;
    state.lastStopReason = null;
    state.lastProgressed = false;
    state.verificationRecovery = new Map();
    state.workEpoch = 0;
  }

  return {
    limits,

    /** Restore only markers found on the active branch by the host. */
    restoreLengthRecovery(record: {
      key: string;
      sourceTurnKey?: string | null;
    }): void {
      if (!record.key) return;
      const existing = state.lengthRecovery.get(record.key);
      if (existing?.used) return;
      state.lengthRecovery.set(record.key, {
        used: true,
        sourceTurnKey: record.sourceTurnKey ?? null,
      });
    },

    /** Stable key used for the branch-local durable marker. */
    lengthRecoveryKey(scope: BuildScopeSnapshot): string | null {
      return lengthRecoveryKey(scope);
    },

    arm(scope: BuildScopeSnapshot, nowMs: number): void {
      reset();
      state.retainedStopReason = null;
      state.armed = true;
      state.scope = { ...scope };
      state.startedAt = nowMs;
      state.lastDoneSignature = scope.doneSignature;
      state.lastDoneIds = new Set(scope.doneIds ?? []);
      state.lastRemaining = scope.remainingRows;
      state.lastPlanPath = scope.planPath;
    },

    disarm(reason: BuildStopReason | null = null): void {
      if (reason !== null) state.retainedStopReason = reason;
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
      state.pausedReason = reason.trim().slice(0, 900);
    },

    pausedReason(): string | null {
      return state.pausedReason;
    },

    lastStopReason(): BuildStopReason | null {
      return state.retainedStopReason ?? state.lastStopReason;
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
          (armed.planPath ?? null) === (scope.planPath ?? null) &&
          (armed.branchId === undefined ||
            scope.branchId === undefined ||
            armed.branchId === scope.branchId) &&
          (armed.planHash === undefined ||
            scope.planHash === undefined ||
            armed.planHash === scope.planHash) &&
          (armed.scopeId ?? null) === (scope.scopeId ?? null);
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
      if (facts.pausedReason !== null || state.pausedReason !== null) {
        state.lastStopReason = "paused-by-model";
        return { action: "stop", reason: "paused-by-model", remaining };
      }
      if (facts.recovery?.action === "suppress-retry") {
        state.lastStopReason = "recovery-required";
        return { action: "stop", reason: "recovery-required", remaining };
      }
      if (remaining <= 0 && (scope.outstandingVerification ?? 0) === 0) {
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

      const doneIds = new Set(scope.doneIds ?? []);
      const newlyCompleted = [...doneIds].filter(
        (id) => !state.lastDoneIds.has(id),
      );
      const durableProgress = newlyCompleted.length > 0;
      const evidenceProgress = facts.evidence?.meaningful === true;
      // Legacy callers without an observer keep the old durable signal. The
      // production factory always supplies evidence, so a changed caption, a
      // cancelled row or a fresh checkpoint can never renew the run.
      const legacyProgress =
        facts.evidence === undefined &&
        (scope.doneSignature !== state.lastDoneSignature ||
          remaining < state.lastRemaining);
      const progressed = durableProgress || evidenceProgress || legacyProgress;
      state.lastProgressed = progressed;
      state.lastDoneIds = doneIds;
      state.lastDoneSignature = scope.doneSignature;
      state.lastRemaining = remaining;
      if (progressed) {
        state.noProgress = 0;
      } else {
        state.noProgress += 1;
      }

      // ── Obligation-aware bounded verification recovery ────────────────
      // Only evaluated when the implementation rows are complete. Genuine
      // implementation/diagnostic progress remains eligible; a stagnant
      // obligation advances its own recovery counter, and losing/regaining a
      // pass at the same work epoch does not reset it.
      const passedIds = new Set(scope.passedObligationIds ?? []);
      const openIds = (scope.openObligationIds ?? []).filter(
        (id) => !passedIds.has(id),
      );
      const reasons = new Set(facts.evidence?.reasons ?? []);
      const implementationProgress =
        durableProgress ||
        reasons.has("implementation") ||
        reasons.has("row-completed");
      const genuineProgress =
        implementationProgress || reasons.has("diagnosis");
      if (implementationProgress) state.workEpoch += 1;
      for (const id of passedIds) {
        const entry = state.verificationRecovery.get(id) ?? {
          used: 0,
          everPassed: false,
          lastCreditEpoch: -1,
        };
        if (!entry.everPassed || state.workEpoch > entry.lastCreditEpoch) {
          entry.used = 0;
          entry.everPassed = true;
          entry.lastCreditEpoch = state.workEpoch;
        }
        state.verificationRecovery.set(id, entry);
      }
      if (remaining <= 0 && openIds.length > 0) {
        const accepted = facts.evidence?.accepted ?? [];
        const genericRelevance =
          accepted.length === 0 && (implementationProgress || reasons.has("diagnosis"));
        for (const id of openIds) {
          const entry = state.verificationRecovery.get(id) ?? {
            used: 0,
            everPassed: false,
            lastCreditEpoch: -1,
          };
          const relevant =
            durableProgress ||
            genericRelevance ||
            accepted.some((item) => item.includes(id));
          if (relevant) entry.used = 0;
          else entry.used += 1;
          state.verificationRecovery.set(id, entry);
        }
        if (!genuineProgress) {
          const stalled = openIds.every((id) => {
            const entry = state.verificationRecovery.get(id);
            return (entry?.used ?? 0) >= limits.maxVerificationRecovery;
          });
          if (stalled) {
            state.lastStopReason = "verification-stalled";
            return { action: "stop", reason: "verification-stalled", remaining };
          }
        }
      }

      if (state.noProgress > limits.maxNoProgressContinuations) {
        state.lastStopReason = "no-progress-cap";
        return { action: "stop", reason: "no-progress-cap", remaining };
      }
      if (state.continuations >= limits.maxContinuations) {
        state.lastStopReason = "budget-exhausted";
        return { action: "stop", reason: "budget-exhausted", remaining };
      }
      if (facts.nowMs - state.startedAt >= limits.maxElapsedMs) {
        state.lastStopReason = "budget-exhausted";
        return { action: "stop", reason: "budget-exhausted", remaining };
      }
      if (facts.stopReason === "length") {
        state.lastStopReason = "length";
        const terminal = facts.terminalAssistant;
        const key = lengthRecoveryKey(scope);
        const reservation = key ? state.lengthRecovery.get(key) : undefined;
        const deniedReason = facts.lengthRecovery?.automaticDeniedReason;
        const automaticOff = facts.lengthRecovery?.automaticEnabled !== true;
        const branchInvalidated = deniedReason === "branch";
        const disabled = automaticOff && !branchInvalidated;
        const basePause = lengthPause(terminal, { disabled, branchInvalidated });
        if (reservation?.used) {
          return {
            action: "stop",
            reason: "length",
            remaining,
            lengthRecovery: lengthPause(terminal, {
              ...basePause,
              recoveryExhausted: true,
            }),
          };
        }
        if (
          !key ||
          scope.mode !== "build" ||
          scope.interactive !== true ||
          scope.remainingRows <= 0 ||
          automaticOff ||
          !terminal ||
          !knownOutputCapHit(terminal)
        ) {
          return {
            action: "stop",
            reason: "length",
            remaining,
            lengthRecovery: basePause,
          };
        }
        const expectedOutput =
          terminal.effectiveMaxTokens ?? terminal.configuredMaxTokens;
        const overhead = facts.lengthRecovery?.draftOverheadTokens;
        const draftOverhead =
          typeof overhead === "number" && Number.isFinite(overhead) && overhead >= 0
            ? overhead
            : LENGTH_RECOVERY_DRAFT_OVERHEAD_TOKENS;
        const reserve =
          Number.isFinite(limits.reserveTokens) && limits.reserveTokens > 0
            ? limits.reserveTokens
            : BUILD_CONTINUATION_LIMITS.reserveTokens;
        const priorOutput = terminal.usageIncludesOutput
          ? 0
          : terminal.outputTokens ?? 0;
        const projectedUsage =
          (terminal.contextUsageTokens ?? 0) +
          priorOutput +
          draftOverhead +
          Math.max(reserve, expectedOutput ?? 0);
        if (
          terminal.contextUsageTokens === null ||
          terminal.contextLimitTokens === null ||
          projectedUsage >= terminal.contextLimitTokens
        ) {
          return {
            action: "stop",
            reason: "context-budget",
            remaining,
            lengthRecovery: lengthPause(terminal, {
              ...basePause,
              contextPressure: true,
            }),
          };
        }
        // Reserve before returning the proposal. If the host cannot confirm
        // the durable marker, the caller withholds the proposal and this latch
        // prevents an automatic resend.
        state.lengthRecovery.set(key, {
          used: true,
          sourceTurnKey: terminal.identity,
        });
        state.continuations += 1;
        return {
          action: "continue",
          reason: "length-recovery",
          progressed,
          remaining,
          firstOpenRef: scope.firstOpenRef,
          lengthRecovery: true,
        };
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
      const recoveryContext =
        facts.recovery?.action === "request-diagnostic"
          ? facts.recovery.nextObjective ?? null
          : null;
      return {
        action: "continue",
        reason: progressed ? "work-remains" : "recover",
        progressed,
        remaining,
        firstOpenRef: scope.firstOpenRef,
        ...(recoveryContext ? { recoveryContext } : {}),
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
      const done = Math.max(
        0,
        scope.totalRows - scope.remainingRows - (scope.cancelledRows ?? 0),
      );
      const cancelled = scope.cancelledRows ?? 0;
      const verificationOutstanding = (scope.outstandingVerification ?? 0) > 0;
      const implementationComplete =
        scope.totalRows > 0 && scope.remainingRows <= 0 && cancelled === 0;
      const verified =
        implementationComplete &&
        !verificationOutstanding &&
        !facts.aborted &&
        facts.outcome === "completed";
      if (facts.aborted || facts.outcome === "aborted") {
        return {
          settled: false,
          reason: "aborted",
          done,
          remaining: scope.remainingRows,
          cancelled,
          implementationComplete,
          verified: false,
        };
      }
      if (facts.outcome === "error") {
        return {
          settled: false,
          reason: "error",
          done,
          remaining: scope.remainingRows,
          cancelled,
          implementationComplete,
          verified: false,
        };
      }
      if (scope.totalRows === 0) {
        return {
          settled: false,
          reason: "empty-list",
          done: 0,
          remaining: 0,
          cancelled,
          implementationComplete: false,
          verified: false,
        };
      }
      if (scope.remainingRows > 0) {
        return {
          settled: false,
          reason: "open-work",
          done,
          remaining: scope.remainingRows,
          cancelled,
          implementationComplete: false,
          verified: false,
        };
      }
      if ((scope.outstandingVerification ?? 0) > 0) {
        // All rows are recorded but a required check is not passed: incomplete.
        return {
          settled: false,
          reason: "verification-outstanding",
          done,
          remaining: 0,
          cancelled,
          implementationComplete,
          verified: false,
        };
      }
      if (cancelled > 0) {
        // Cancelled required work is incomplete, never a green completion.
        return {
          settled: false,
          reason: "cancelled-work",
          done,
          remaining: 0,
          cancelled,
          implementationComplete: false,
          verified: false,
        };
      }
      return {
        settled: true,
        reason: "completed",
        done,
        remaining: 0,
        cancelled: 0,
        implementationComplete,
        verified,
      };
    },
  };
}

export type BuildContinuationController = ReturnType<
  typeof createBuildContinuationController
>;

/**
 * Mission block for an armed Build run.
 *
 * The instruction is stable for the whole scope; the TODO counts are labelled
 * as a historical snapshot so a later status update supersedes them without
 * rewriting this message (keeping the conversation prefix intact).
 */
export function buildMissionBlock(scope: {
  planPath: string | null;
  remainingRows: number;
  firstOpenRef: string | null;
  lengthRecovery?: boolean;
}): string {
  const plan = scope.planPath ? `Plan: ${scope.planPath}` : "Plan: (none attached)";
  const first = scope.firstOpenRef
    ? ` First open row: ${scope.firstOpenRef}.`
    : "";
  return [
    "[BUILD MODE — authorized execution]",
    plan,
    `Open rows at authorization: ${scope.remainingRows} (historical snapshot; use the live TODO list for current state).${first}`,
    "Use the existing TODO list; do not recreate or reorder it. Mark a row done only after its work and checks are complete.",
    "A normal final answer is a checkpoint, not completion: continue the next concrete subtask of the open row.",
    "Work the next open row, then the next one, without a routine summary between rows; do not write progress reports.",
    "If a required action is refused or a real external blocker exists, record it with `workflow_todo pause` instead of repeating it.",
    "Run the plan's `## Verification` with ordinary tools before closing the last substantive row, or say why it cannot run.",
    ...(scope.lengthRecovery ? [BUILD_LENGTH_RECOVERY_DIRECTIVE] : []),
  ].join("\n");
}

/**
 * Short appended status for a Build scope whose row count, blocker or
 * verification state changed. The latest such message supersedes earlier
 * snapshots; it is never emitted merely because another tool ran.
 */
export function buildBuildStatusBlock(input: {
  remainingRows: number;
  firstOpenRef: string | null;
  outstandingVerification?: number;
  blocker?: string | null;
}): string {
  const first = input.firstOpenRef
    ? ` First open row: ${input.firstOpenRef}.`
    : "";
  return [
    "[BUILD STATUS — current state, supersedes earlier TODO snapshots]",
    `Open rows: ${input.remainingRows}.${first}`.trim(),
    ...(input.blocker ? [`Reported blocker: ${input.blocker}`] : []),
    ...(input.outstandingVerification && input.outstandingVerification > 0
      ? [`Outstanding plan verification: ${input.outstandingVerification}.`]
      : []),
  ].join("\n");
}

/** The display-hidden instruction appended by the continuation boundary. */
export function buildContinuationDraft(input: {
  planPath: string | null;
  remainingRows: number;
  firstOpenRef: string | null;
  recover: boolean;
  lastReason: string | null;
  /** Bounded explicit checks still outstanding at this revision. */
  verification?: string | null;
  /** Bounded shell reliability/exhaustion diagnostic (never commands/output). */
  reliability?: string | null;
  /** One targeted recovery objective/context (already redacted). */
  recoveryContext?: string | null;
  /** Previous response hit the output limit; use the bounded recovery directive. */
  lengthRecovery?: boolean;
}): string {
  return [
    "[DIRECT BUILD CONTINUATION — SAME RUN]",
    input.planPath ? `Plan: ${input.planPath}` : "Plan: (none attached)",
    `Still open: ${input.remainingRows} row(s).${input.firstOpenRef ? ` Next: ${input.firstOpenRef}.` : ""}`,
    "Continue the existing TODO list; do not recreate, reorder or re-approve anything.",
    ...(input.recover
      ? [
          "The previous boundary produced no independently verified progress.",
          "Take a smaller step: make one guarded edit or run one focused check, verify it, then record the row only if it is genuinely finished.",
          "Do not repeat a path, command or approach the session already refused.",
        ]
      : []),
    ...(input.verification
      ? [
          `Outstanding verification (exact commands): ${input.verification}`,
          "Run each check with ordinary tools, fix failures, and do not close a row it is bound to before it passes.",
        ]
      : []),
    ...(input.reliability ? [`Shell reliability: ${input.reliability}`] : []),
    ...(input.recoveryContext ? [input.recoveryContext] : []),
    ...(input.lengthRecovery ? [BUILD_LENGTH_RECOVERY_DIRECTIVE] : []),
    ...(input.lastReason ? [`Reason: ${input.lastReason}`] : []),
  ].join("\n");
}

export function buildPauseAction(reason: string): string {
  if (/\b(provider|model|spending|live acceptance)\b/i.test(reason)) {
    return "Reply with the provider, model and spending limit you authorize, or decline the live run. Include any other required approvals. Keep credentials out of chat.";
  }
  if (/\b(credentials?|api key|token|login)\b/i.test(reason)) {
    return "Configure access in the required environment, then reply “Access configured, retry the check.” Keep secrets out of chat.";
  }
  return "Reply with the missing decision or confirm what changed. To request more diagnosis, reply “Investigate this blocker using local checks only.”";
}

/** Human-facing pause notice. Never starts a turn. */
export function buildPauseNotice(input: {
  reason: BuildStopReason;
  done: number;
  remaining: number;
  firstOpenRef: string | null;
  detail: string | null;
  /** Bounded open-plan-check text; used for verification-stalled. */
  verification?: string | null;
  /** Confirmed output-limit facts; unknown values are rendered as unknown. */
  length?: LengthRecoveryPause | null;
}): string {
  if (
    (input.reason === "length" || input.reason === "context-budget") &&
    input.length
  ) {
    const count = (value: number | null) =>
      value === null ? "an unknown number of" : value.toLocaleString("en-US");
    const output = input.length.outputTokens === null
      ? "an unknown number of output tokens"
      : `${count(input.length.outputTokens)} output tokens`;
    const calls = input.length.toolCallCount === null
      ? "an unknown number of tool calls"
      : input.length.toolCallCount === 0
        ? "no tool call"
        : `${count(input.length.toolCallCount)} tool call(s)`;
    const exhausted = input.length.recoveryExhausted
      ? " Automatic length recovery is exhausted for this row and approved scope."
      : "";
    const disabled = input.length.branchInvalidated
      ? " Automatic length recovery is blocked on this branch; choose a new row or approved scope."
      : input.length.disabled
        ? " Automatic length recovery is disabled by policy; manual resume remains available."
        : "";
    const context = input.length.contextPressure
      ? " Insufficient context headroom remains; use /compact before another Build prompt."
      : "";
    return [
      `Build paused on row ${input.firstOpenRef ?? "unknown"} with ${input.remaining} tasks open.`,
      `The last response reached ${output} and returned ${calls}. Earlier edits may be present.`,
      "Resume with one small, anchored edit at a time. Check the diff first.",
      `${exhausted}${disabled}${context}`.trim(),
    ].filter(Boolean).join("\n");
  }
  if (input.reason === "paused-by-model") {
    return [
      `Direct Build paused — ${input.done} done, ${input.remaining} open.`,
      input.detail,
      "Reply in Build to continue or decline. A reply only authorizes what you explicitly allow.",
    ].filter(Boolean).join("\n");
  }
  const first = input.firstOpenRef ? ` Next: ${input.firstOpenRef}.` : "";
  const detail = input.detail ? ` ${input.detail}` : "";
  const head = `Direct Build paused — ${input.reason}. ${input.done} done, ${input.remaining} open.${first}${detail}`;
  if (input.reason === "verification-stalled") {
    const verification = input.verification
      ? ` Verification still open: ${input.verification}.`
      : "";
    return `${head}${verification} Implementation is complete, but verification is outstanding. Run each named check as ONE exact foreground command with an explicit finite timeout (a background launch, a polling sleep and a log tail are observations, never receipts); fix the environment, or add an approved WAIVED: line to the plan and re-approve; then send a new Build prompt.`;
  }
  if (input.reason === "context-budget") {
    return `${head} Compact the session (/compact) or continue with a new Build prompt.`;
  }
  if (input.reason === "no-progress-cap" || input.reason === "budget-exhausted") {
    return `${head} Send a new Build prompt to resume.`;
  }
  if (input.reason === "mode-left-build") {
    return `${head} Execution stopped when the mode changed.`;
  }
  if (input.reason === "recovery-required") {
    return `${head} The same failure recurred after repeated non-discriminating attempts. Choose a genuinely different approach, run bounded local diagnosis, or provide the specific external decision; send a new Build prompt to resume.`;
  }
  return `${head} Send a new Build prompt to resume.`;
}

/** Host-capability notices (shown at most once per run). */
export const BUILD_CONTINUATION_UNSUPPORTED_NOTICE =
  "Automatic Build continuation unavailable on this host; use a new Build prompt to continue.";
export const BUILD_CONTINUATION_COMPAT_NOTICE =
  "Automatic Build continuation requires Pi 1.5.0 or later with settlement hooks; if Build stops early, send another Build prompt.";
