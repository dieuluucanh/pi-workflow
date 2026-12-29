/**
 * Workflow Extension — Director child dispatch.
 *
 * The Director dispatches ONE child per milestone: a Planner (depth 1, Plan
 * mode) or an Orchestrator (depth 1, Orchestrator mode). This module owns the
 * pure lineage/kickoff assembly, the pre-dispatch structural checks, and the
 * phase projection the custody gate reads. The stateful retention/answer loop
 * lives with the Director tools.
 */

import {
  buildDirectorOrchestratorKickoff,
  buildPlannerChildKickoff,
} from "./orchestrator-child-contract.ts";
import { buildWorkflowReport, type WorkflowReport } from "./director-protocol.ts";
import type { DirectorSelectionSnapshot } from "./director-selection.ts";
import {
  createWorkflowChild,
  type CreateOrchestratorChildResult,
  type CreateWorkflowChildInput,
} from "./orchestrator-child-session.ts";
import type { OrchestratorChildPhase } from "./orchestrator-child-controller.ts";
import type { ParentToolSurface } from "./parent-tool-composition.ts";
import {
  childCapabilities,
  type WorkflowChildContext,
} from "./session-lineage.ts";

export type DirectorChildKind = "planner" | "orchestrator";

export type DirectorChildPhase =
  | "idle"
  | "starting"
  | "running"
  | "paused"
  | "question_pending"
  | "plan_ready"
  | "run_end"
  | "failed"
  | "timeout"
  | "disposed";

/**
 * The custody projection. Only an active turn is exclusive; every settled
 * state maps to `paused` so a retained warm child never blocks the Director's
 * edit/write or `/commit`.
 */
export function directorChildExclusivePhase(
  phase: DirectorChildPhase,
): OrchestratorChildPhase {
  switch (phase) {
    case "idle":
      return "idle";
    case "starting":
      return "starting";
    case "running":
      return "running";
    case "disposed":
      return "disposed";
    default:
      return "paused";
  }
}

/**
 * True only for a phase that owns an active turn. Every settled/retained
 * phase (`plan_ready`, `run_end`, `question_pending`, `paused`) maps to
 * `paused` in the custody projection, so it must not block `/director review`,
 * `/director retry` or a dispatch that the row status already gates. A
 * genuinely `starting`/`running` child still blocks all three.
 */
export function directorChildIsLive(phase: DirectorChildPhase): boolean {
  const projected = directorChildExclusivePhase(phase);
  return projected === "starting" || projected === "running";
}

export interface DirectorChildSessionInput {
  cwd: string;
  agentDir: string;
  modelRef: { provider: string; id: string; thinking?: string };
  findModel: (provider: string, id: string) => unknown;
  parentProviders?: unknown;
  selfExtensionPath: string;
  parentToolSurface?: ParentToolSurface;
  uiContext?: unknown;
  sessionId?: string;
  sessionManager?: (sdk: unknown, sessionId: string) => unknown;
  onDispose?: () => void;
  loadSdk?: () => Promise<unknown>;
  /** SDK same-model retries for this child (0–2). */
  providerRetries?: number;
  /** Root model/role selection inherited at launch/resume. */
  selection?: DirectorSelectionSnapshot;
}

export interface DirectorRootRef {
  rootSessionId: string;
  parentSessionId: string;
  rootId?: string;
  nodeId?: string;
  /** Durable Director identity, when the caller knows it at creation. */
  runId?: string;
  rowRef?: string;
  attemptId?: string;
}

export type DirectorDispatchResult =
  | {
      ok: true;
      kickoff: string;
      lineage: WorkflowChildContext;
      child: CreateOrchestratorChildResult;
    }
  | { ok: false; code: string; error: string };

export interface PlannerDispatchInput
  extends DirectorChildSessionInput,
    DirectorRootRef {
  milestoneRef: string;
  milestoneText: string;
  roadmapPath: string;
  roadmapExcerpt?: string;
  workspace?: { id: string; root: string; primary: boolean };
  hardConstraints?: readonly string[];
  reviewRequired: boolean;
  /** Parent workflow profile to seed the child when it has no explicit choice. */
  profile?: string;
  planPathHint?: string;
  /** Bounded project-memory brief for this Planner turn. */
  memoryBrief?: string;
  /** Planner-scoped advisory recovery context, never Orchestrator guidance. */
  recoveryBrief?: string;
  /** Told to the Planner as context; not an admission limit. */
  questionsAsked: number;
  /** Test seam; the real factory is used when omitted. */
  create?: (input: CreateWorkflowChildInput) => Promise<CreateOrchestratorChildResult>;
}

export function plannerLineageFor(
  input: PlannerDispatchInput,
): WorkflowChildContext {
  const caps = childCapabilities("planner");
  return {
    version: 1,
    role: "planner",
    depth: 1,
    mode: caps.mode,
    mayReview: caps.mayReview,
    reviewRequired: input.reviewRequired,
    ...(input.profile === undefined ? {} : { profile: input.profile }),
    mayOrchestrate: caps.mayOrchestrate,
    maySpawn: caps.maySpawn,
    rootSessionId: input.rootSessionId,
    parentSessionId: input.parentSessionId,
    ...(input.rootId === undefined ? {} : { rootId: input.rootId }),
    ...(input.nodeId === undefined ? {} : { nodeId: input.nodeId }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.rowRef === undefined ? {} : { rowRef: input.rowRef }),
    ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
    milestoneRef: input.milestoneRef,
    ...(input.planPathHint === undefined ? {} : { planPath: input.planPathHint }),
    createdAt: Date.now(),
  };
}

export function plannerKickoffFor(input: PlannerDispatchInput): string {
  return buildPlannerChildKickoff({
    milestoneRef: input.milestoneRef,
    milestoneText: input.milestoneText,
    roadmapPath: input.roadmapPath,
    ...(input.roadmapExcerpt === undefined
      ? {}
      : { roadmapExcerpt: input.roadmapExcerpt }),
    ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
    ...(input.hardConstraints === undefined
      ? {}
      : { hardConstraints: input.hardConstraints }),
    reviewRequired: input.reviewRequired,
    ...(input.planPathHint === undefined
      ? {}
      : { planPathHint: input.planPathHint }),
    ...(input.memoryBrief === undefined
      ? {}
      : { memoryBrief: input.memoryBrief }),
    ...(input.recoveryBrief === undefined
      ? {}
      : { recoveryBrief: input.recoveryBrief }),
  });
}

function childInput(
  input: DirectorChildSessionInput,
  role: "planner" | "orchestrator",
  lineage: WorkflowChildContext,
): CreateWorkflowChildInput {
  return {
    role,
    lineage,
    cwd: input.cwd,
    agentDir: input.agentDir,
    modelRef: input.modelRef,
    findModel: input.findModel,
    ...(input.parentProviders === undefined
      ? {}
      : { parentProviders: input.parentProviders }),
    selfExtensionPath: input.selfExtensionPath,
    ...(input.parentToolSurface === undefined
      ? {}
      : { parentToolSurface: input.parentToolSurface }),
    ...(input.uiContext === undefined ? {} : { uiContext: input.uiContext }),
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    ...(input.sessionManager === undefined
      ? {}
      : { sessionManager: input.sessionManager }),
    ...(input.onDispose === undefined ? {} : { onDispose: input.onDispose }),
    ...(input.loadSdk === undefined ? {} : { loadSdk: input.loadSdk }),
    ...(input.providerRetries === undefined
      ? {}
      : { providerRetries: input.providerRetries }),
    ...(input.selection === undefined ? {} : { selection: input.selection }),
  };
}

/** Dispatch the Planner child. */
export async function dispatchPlannerChild(
  input: PlannerDispatchInput,
): Promise<DirectorDispatchResult> {
  const lineage = plannerLineageFor(input);
  const kickoff = plannerKickoffFor(input);
  const create = input.create ?? createWorkflowChild;
  const child = await create(childInput(input, "planner", lineage));
  if (!child.ok) {
    return {
      ok: false,
      code: child.code ?? "child_failed",
      error: child.error ?? "planner child creation failed",
    };
  }
  return { ok: true, kickoff, lineage, child };
}

export interface OrchestratorDispatchInput
  extends DirectorChildSessionInput,
    DirectorRootRef {
  milestoneRef: string;
  milestoneText: string;
  planPath: string;
  planHash: string;
  /** Exact reviewed requirements bound to this Orchestrator lineage. */
  acceptanceManifest?: import("./acceptance-manifest.ts").AcceptanceManifest;
  /** Bounded repair-scope brief from the Director's retry decision. */
  recoveryBrief?: string;
  /** Parent workflow profile to seed the child when it has no explicit choice. */
  profile?: string;
  create?: (input: CreateWorkflowChildInput) => Promise<CreateOrchestratorChildResult>;
}

export function orchestratorLineageFor(
  input: OrchestratorDispatchInput,
): WorkflowChildContext {
  const caps = childCapabilities("orchestrator");
  return {
    version: 1,
    role: "orchestrator",
    depth: 1,
    mode: caps.mode,
    mayReview: caps.mayReview,
    mayOrchestrate: caps.mayOrchestrate,
    maySpawn: caps.maySpawn,
    rootSessionId: input.rootSessionId,
    parentSessionId: input.parentSessionId,
    ...(input.rootId === undefined ? {} : { rootId: input.rootId }),
    ...(input.nodeId === undefined ? {} : { nodeId: input.nodeId }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.rowRef === undefined ? {} : { rowRef: input.rowRef }),
    ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
    milestoneRef: input.milestoneRef,
    planPath: input.planPath,
    planHash: input.planHash,
    ...(input.acceptanceManifest === undefined ? {} : { acceptanceManifest: input.acceptanceManifest }),
    ...(input.profile === undefined ? {} : { profile: input.profile }),
    createdAt: Date.now(),
  };
}

export function orchestratorKickoffFor(
  input: OrchestratorDispatchInput,
): string {
  return buildDirectorOrchestratorKickoff({
    planPath: input.planPath,
    planHash: input.planHash,
    milestoneRef: input.milestoneRef,
    milestoneText: input.milestoneText,
    ...(input.recoveryBrief === undefined
      ? {}
      : { recoveryBrief: input.recoveryBrief }),
  });
}

export async function dispatchOrchestratorChild(
  input: OrchestratorDispatchInput,
): Promise<DirectorDispatchResult> {
  const lineage = orchestratorLineageFor(input);
  const kickoff = orchestratorKickoffFor(input);
  const create = input.create ?? createWorkflowChild;
  const child = await create(childInput(input, "orchestrator", lineage));
  if (!child.ok) {
    return {
      ok: false,
      code: child.code ?? "child_failed",
      error: child.error ?? "orchestrator child creation failed",
    };
  }
  return { ok: true, kickoff, lineage, child };
}

/** The terminal record written when a Planner cannot deliver a plan. */
export function failedPlannerReport(input: {
  milestoneRef: string;
  rootSessionId: string;
  childKey: string;
  reason: string;
  createdAt?: number;
}): WorkflowReport {
  return buildWorkflowReport({
    id: `failed-${Date.now().toString(36)}`,
    rootSessionId: input.rootSessionId,
    childKey: input.childKey,
    role: "planner",
    kind: "failed",
    milestoneRef: input.milestoneRef,
    summary: `Planner failed: ${input.reason}`.slice(0, 8_192),
    createdAt: input.createdAt ?? Date.now(),
  });
}

// ── Stateful retention/answer controller ───────────────────────────────

/** How a settled child is classified for the milestone record. */
export type DirectorChildSettlement =
  | "none"
  | "plan"
  | "run_end"
  | "failed"
  | "timeout"
  | "cancelled";

export interface DirectorChildSnapshot {
  kind: DirectorChildKind;
  phase: DirectorChildPhase;
  milestoneRef: string;
  settlement: DirectorChildSettlement;
  startedAt?: number;
  settledAt?: number;
  retainedUntil?: number;
  questionId?: string;
  planHash?: string;
  report?: WorkflowReport;
  /** Durable attempt identity; a fresh dispatch mints a new one. */
  attemptId?: string;
  /** Per-turn token; an answer/feedback/retry mints a new one. */
  turnToken?: string;
  attempts: number;
  questionsAsked: number;
  feedbackRounds: number;
  /** Exact-plan infrastructure re-review rounds (independent of feedback). */
  reviewRetries?: number;
  failure?: string;
}

export interface DirectorChildControllerOptions {
  now?: () => number;
  retentionMs?: number;
}

export type DirectorTransition =
  | { ok: true; state: DirectorChildSnapshot }
  | { ok: false; error: string };

export interface DirectorChildController {
  state(): DirectorChildSnapshot;
  begin(
    kind: DirectorChildKind,
    milestoneRef: string,
    input?: { attemptId?: string; turnToken?: string },
  ): DirectorTransition;
  markStarted(): DirectorTransition;
  markPaused(): DirectorTransition;
  /**
   * A recovery pause after a resumable failure. Same legal phases as a user
   * pause, retains the failure text, and markResumed continues it with a fresh
   * turn token.
   */
  markRecoveryPaused(reason: string): DirectorTransition;
  markResumed(): DirectorTransition;
  /** Restore a paused waiting child to running without minting a new turn token. */
  markResumedWaiting(): DirectorTransition;
  markQuestion(questionId: string): DirectorTransition;
  markPlanReady(planHash: string): DirectorTransition;
  markRunEnd(report: WorkflowReport): DirectorTransition;
  markFailed(reason: string): DirectorTransition;
  markTimeout(): DirectorTransition;
  answer(): DirectorTransition;
  feedback(): DirectorTransition;
  /** paused-with-open-question -> question_pending without minting a turn. */
  restorePausedQuestion(questionId: string): DirectorTransition;
  /** One bounded same-owner continuation after a confirmed output limit. */
  continueAfterOutputLimit(): DirectorTransition;
  /** plan_ready -> running for an exact-plan re-review (no content feedback). */
  reviewRetry(): DirectorTransition;
  /**
   * Roll back a warm turn that was never admitted: restore the exact phase
   * without minting a token or incrementing a counter.
   */
  reopenQuestion(questionId: string): DirectorTransition;
  reopenPlan(planHash: string): DirectorTransition;
  retry(): DirectorTransition;
  dispose(): DirectorTransition;
  retained(now?: number): boolean;
  exclusivePhase(): OrchestratorChildPhase;
}

/** Active phases that can still time out or be disposed. */
const ACTIVE_PHASES: ReadonlySet<DirectorChildPhase> = new Set([
  "starting",
  "running",
  "question_pending",
  "plan_ready",
  "run_end",
]);

/**
 * Mint a fresh turn token for a warm reply. A stale callback carries the old
 * token and is ignored by the settlement fence.
 */
export function nextTurnToken(
  attemptId: string | undefined,
  previous: string | undefined,
): string {
  const match = previous?.match(/^(.*)\.(\d+)$/);
  const next = match ? Number(match[2]) + 1 : 1;
  const base = match && match[1] ? match[1] : (attemptId ?? "attempt");
  return `${base}.${next}`;
}

export function createDirectorChildController(
  options: DirectorChildControllerOptions = {},
): DirectorChildController {
  const now = options.now ?? Date.now;
  const retentionMs = options.retentionMs ?? 600_000;
  let state: DirectorChildSnapshot = {
    kind: "planner",
    phase: "idle",
    milestoneRef: "",
    settlement: "none",
    attempts: 0,
    questionsAsked: 0,
    feedbackRounds: 0,
  };

  const refuse = (error: string): DirectorTransition => ({ ok: false, error });
  const accept = (next: DirectorChildSnapshot): DirectorTransition => {
    state = next;
    return { ok: true, state };
  };
  const settle = (
    next: DirectorChildSnapshot,
    phase: DirectorChildPhase,
    settlement: DirectorChildSettlement,
    extra: Partial<DirectorChildSnapshot> = {},
  ): DirectorTransition => {
    const at = now();
    return accept({
      ...next,
      ...extra,
      phase,
      settlement,
      settledAt: at,
      retainedUntil: at + retentionMs,
    });
  };

  return {
    state: () => state,

    begin(kind, milestoneRef, input) {
      if (
        state.phase !== "idle" &&
        state.phase !== "disposed" &&
        state.phase !== "failed" &&
        state.phase !== "timeout"
      ) {
        return refuse(`the child is ${state.phase}, not idle`);
      }
      if (!milestoneRef.trim()) return refuse("a milestone ref is required");
      return accept({
        ...state,
        kind,
        milestoneRef,
        phase: "starting",
        settlement: "none",
        startedAt: now(),
        settledAt: undefined,
        retainedUntil: undefined,
        questionId: undefined,
        planHash: undefined,
        report: undefined,
        failure: undefined,
        ...(input?.attemptId === undefined
          ? {}
          : { attemptId: input.attemptId }),
        ...(input?.turnToken === undefined
          ? {}
          : { turnToken: input.turnToken }),
      });
    },

    markStarted() {
      if (state.phase !== "starting") {
        return refuse(`the child is ${state.phase}, not starting`);
      }
      return accept({ ...state, phase: "running", startedAt: now() });
    },

    /**
     * A user pause. Legal only while a turn can actually be stopped. The
     * activity watch is canceled by the caller, so paused wall time never
     * accumulates against the silence window.
     */
    markPaused() {
      if (
        state.phase !== "starting" &&
        state.phase !== "running" &&
        state.phase !== "question_pending"
      ) {
        return refuse(`the child is ${state.phase}, not running`);
      }
      return accept({ ...state, phase: "paused" });
    },

    /**
     * Keep a failed turn's child warm for an operator resume. It is a pause,
     * not a settlement: the failure text stays for diagnostics and markResumed
     * mints the next turn token exactly like a user pause.
     */
    markRecoveryPaused(reason) {
      if (
        state.phase !== "starting" &&
        state.phase !== "running" &&
        state.phase !== "question_pending"
      ) {
        return refuse(`the child is ${state.phase}, not running`);
      }
      return accept({
        ...state,
        phase: "paused",
        failure: reason.slice(0, 2_000),
      });
    },

    /** Resume must run before the awaited re-prompt so the timeout can fire. */
    markResumed() {
      if (state.phase !== "paused") {
        return refuse(`the child is ${state.phase}, not paused`);
      }
      // A resumed turn is a NEW turn: mint a fresh token so a report written
      // before the pause can never settle it as the current turn.
      const turnToken = nextTurnToken(state.attemptId, state.turnToken);
      return accept({
        ...state,
        phase: "running",
        turnToken,
        startedAt: now(),
      });
    },

    markResumedWaiting() {
      if (state.phase !== "paused") {
        return refuse(`the child is ${state.phase}, not paused`);
      }
      // The Orchestrator is still waiting on its retained nested work. No new
      // model turn is fabricated, so its admitted turn token stays exact and
      // the eventual report still classifies as current.
      return accept({
        ...state,
        phase: "running",
        startedAt: now(),
      });
    },

    continueAfterOutputLimit() {
      if (state.phase !== "running") {
        return refuse(`the child is ${state.phase}, not running`);
      }
      return accept({
        ...state,
        phase: "running",
        startedAt: now(),
        turnToken: nextTurnToken(state.attemptId, state.turnToken),
      });
    },

    restorePausedQuestion(questionId) {
      if (state.phase !== "paused") {
        return refuse(`the child is ${state.phase}, not paused`);
      }
      if (!questionId.trim() || state.questionId !== questionId) {
        return refuse("the paused child does not own that open question");
      }
      return accept({
        ...state,
        phase: "question_pending",
        startedAt: now(),
      });
    },

    markQuestion(questionId) {
      if (state.phase !== "running") {
        return refuse(`the child is ${state.phase}, not running`);
      }
      if (!questionId.trim()) return refuse("a question id is required");
      return accept({
        ...state,
        phase: "question_pending",
        questionId,
        questionsAsked: state.questionsAsked + 1,
        startedAt: now(),
      });
    },

    markPlanReady(planHash) {
      if (state.phase !== "running") {
        return refuse(`the child is ${state.phase}, not running`);
      }
      if (!planHash.trim()) return refuse("a plan hash is required");
      return settle({ ...state, planHash }, "plan_ready", "plan");
    },

    markRunEnd(report) {
      if (state.phase !== "running" && state.phase !== "plan_ready") {
        return refuse(`the child is ${state.phase}, not running`);
      }
      return settle({ ...state, report }, "run_end", "run_end");
    },

    markFailed(reason) {
      if (!ACTIVE_PHASES.has(state.phase)) {
        return refuse(`the child is ${state.phase}; nothing to fail`);
      }
      return settle(
        { ...state, failure: reason.slice(0, 2_000) },
        "failed",
        "failed",
      );
    },

    markTimeout() {
      if (!ACTIVE_PHASES.has(state.phase)) {
        return refuse(`the child is ${state.phase}; nothing to time out`);
      }
      return settle({ ...state }, "timeout", "timeout");
    },

    reopenQuestion(questionId) {
      if (state.phase !== "running") {
        return refuse(`the child is ${state.phase}, not running`);
      }
      if (!questionId.trim()) return refuse("a question id is required");
      return accept({
        ...state,
        phase: "question_pending",
        questionId,
        startedAt: now(),
      });
    },

    reopenPlan(planHash) {
      if (state.phase !== "running") {
        return refuse(`the child is ${state.phase}, not running`);
      }
      return settle({ ...state, planHash }, "plan_ready", "plan");
    },

    answer() {
      if (state.phase !== "question_pending") {
        return refuse(`the child is ${state.phase}, not awaiting an answer`);
      }
      return accept({
        ...state,
        phase: "running",
        questionId: undefined,
        startedAt: now(),
        turnToken: nextTurnToken(state.attemptId, state.turnToken),
      });
    },

    feedback() {
      if (state.phase !== "plan_ready") {
        return refuse(`the child is ${state.phase}, not plan_ready`);
      }
      return accept({
        ...state,
        phase: "running",
        planHash: undefined,
        settlement: "none",
        settledAt: undefined,
        retainedUntil: undefined,
        startedAt: now(),
        feedbackRounds: state.feedbackRounds + 1,
        turnToken: nextTurnToken(state.attemptId, state.turnToken),
      });
    },

    reviewRetry() {
      if (state.phase !== "plan_ready") {
        return refuse(`the child is ${state.phase}, not plan_ready`);
      }
      return accept({
        ...state,
        phase: "running",
        planHash: undefined,
        settlement: "none",
        settledAt: undefined,
        retainedUntil: undefined,
        startedAt: now(),
        reviewRetries: (state.reviewRetries ?? 0) + 1,
        turnToken: nextTurnToken(state.attemptId, state.turnToken),
      });
    },

    retry() {
      if (
        state.phase !== "failed" &&
        state.phase !== "timeout" &&
        state.phase !== "disposed"
      ) {
        return refuse(`the child is ${state.phase}; retry needs a settled child`);
      }
      return accept({
        ...state,
        phase: "starting",
        settlement: "none",
        startedAt: now(),
        settledAt: undefined,
        retainedUntil: undefined,
        questionId: undefined,
        planHash: undefined,
        report: undefined,
        failure: undefined,
        attempts: state.attempts + 1,
        ...(state.attemptId === undefined
          ? {}
          : { attemptId: `${state.attemptId}-r${state.attempts + 1}` }),
        turnToken: nextTurnToken(
          state.attemptId === undefined
            ? undefined
            : `${state.attemptId}-r${state.attempts + 1}`,
          undefined,
        ),
      });
    },

    dispose() {
      if (state.phase === "disposed" || state.phase === "idle") {
        return accept({ ...state, phase: "disposed" });
      }
      const kept =
        state.settlement === "plan" || state.settlement === "run_end"
          ? state.settlement
          : "cancelled";
      const at = now();
      return accept({
        ...state,
        phase: "disposed",
        settlement: kept,
        settledAt: state.settledAt ?? at,
        retainedUntil: state.retainedUntil ?? at + retentionMs,
      });
    },

    retained(at = now()) {
      return state.retainedUntil !== undefined && at <= state.retainedUntil;
    },

    exclusivePhase: () => directorChildExclusivePhase(state.phase),
  };
}
