/**
 * Standalone AppPilot task service.
 *
 * This module is the shared, host-agnostic task/plan service that `index.ts` keeps thin over.
 * It deliberately imports only the public contract primitives and `node:crypto`; it has no
 * Workflow import, no filesystem/process/network access and no ambient global. Construction is
 * passive: zero grants, zero dialogs, zero helper startup and zero native dispatch.
 *
 * The model may propose a plan or an effect. Only the exact host checks in this module plus a
 * new human approval (through the injected confirmation port) can authorize one. An effect
 * proposal returns a receipt; native dispatch stays in the caller's already-guarded capability
 * path, so a refusal here always means no effect was attempted.
 */
import { createHash, randomBytes } from "node:crypto";
import { inputExactAction, AppPilotInputBinding, APP_PILOT_WINDOWS_INPUT_POLICY, type AppPilotInputProposal, type AppPilotTargetView } from "./input-binding.ts";
import type { InputIntent } from "./input.ts";
import { canonicalWindowsInputPayload } from "./windows-backend.ts";
import {
  APP_PILOT_CONTRACT_VERSION,
  APP_PILOT_PLAN_ACTIONS,
  APP_PILOT_PLAN_MAX_TEXT,
  APP_PILOT_UNSUPPORTED_PLAN_ACTIONS,
  APP_PILOT_MODEL_GUIDANCE,
  AppPilotApprovalAuthority,
  completeAppPilotPlanStep,
  createAppPilotEffectReceipt,
  createAppPilotPlanProgress,
  captureAppPilotLiveBinding,
  isAppPilotLiveBinding,
  isSealedAppPilotPlan,
  requiredAppPilotApproval,
  reviseAppPilotPlan,
  sealAppPilotPlan,
  transitionAppPilotPlanStatus,
  type AppPilotApprovalHandle,
  type AppPilotApprovalKind,
  type AppPilotApprovalPrompt,
  type AppPilotBindingConfig,
  type AppPilotBindingTarget,
  type AppPilotEffect,
  type AppPilotEffectReceipt,
  type AppPilotLiveBinding,
  type AppPilotPlanAction,
  type AppPilotPlanProposal,
  type AppPilotPlanStep,
  type AppPilotPlanProgress,
  type AppPilotPlanStatus,
  type AppPilotSealedPlan,
  type AppPilotTaskIdentity,
} from "./contracts.ts";

export const APP_PILOT_STANDALONE_SERVICE_VERSION = 1 as const;
/** A refused/uncertain attempt cools down before another proposal may dispatch. */
export const APP_PILOT_UNCERTAIN_COOLDOWN_MS = 30_000;
export const APP_PILOT_STANDALONE_MAX_RECEIPTS = 64;
export const APP_PILOT_STANDALONE_GUIDANCE = APP_PILOT_MODEL_GUIDANCE;

/** Exact model-facing tools this service backs. The legacy effect tools remain separately guarded. */
export const APP_PILOT_STANDALONE_TASK_TOOLS = Object.freeze([
  "app_pilot_plan",
  "app_pilot_propose",
  "app_pilot_step",
  "app_pilot_report",
  "app_pilot_stop",
] as const);
export type AppPilotStandaloneTaskTool = (typeof APP_PILOT_STANDALONE_TASK_TOOLS)[number];

export type AppPilotStandaloneTarget = Readonly<{
  /** Exact human-approved attach target. Never derived from rendered app content. */
  target: AppPilotBindingTarget;
  /** SHA-256 of the exact approved executable image; a verified host fact. */
  executableDigest: string;
}>;

// SAFETY: this module-private sentinel is only compared by identity inside this service; it is
// never returned to a caller, serialized, or accepted from model/tool input.
const SESSION_APPROVAL_HANDLE = Object.freeze({ betaSessionApproval: true }) as unknown as AppPilotApprovalHandle;

export type AppPilotStandaloneHostFacts = Readonly<{
  identity: AppPilotTaskIdentity;
  branchId: string | null;
  generation: string;
  config: AppPilotBindingConfig;
  role: string;
  /** Approval posture from the standalone composition; never a host-handoff field. */
  beta?: Readonly<{ mode: "off" | "local" | "beta"; approval: "session" | "per-action"; sessionMinutes: number; sessionActions: number }>;
  destination: Readonly<{ provider: string; model: string; origin: string | null }>;
  /** Resolves the currently human-approved target, or undefined when no human target grant exists. */
  target(): AppPilotStandaloneTarget | undefined;
  /** Live check: the exact target grant and runtime that grounded this plan are still current. */
  targetLive?(): boolean;
  /** Live check: an explicit task-scoped foreground-takeover lease is recorded for the grant. */
  foregroundTakeover?(): boolean;
}>;

export type AppPilotSimplePlanStep = Readonly<{ description: string; actions: readonly string[]; postcondition?: string }>;
export type AppPilotSimplePlan = Readonly<{ goal: string; planId?: string; steps: readonly AppPilotSimplePlanStep[] }>;

const SIMPLE_PLAN_MAX_STEPS = 32;
const SIMPLE_PLAN_STEP_MS = 30_000;
function simpleText(value: unknown, max: number): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > max) return false;
  for (const character of value) {
    const point = character.codePointAt(0) ?? 0;
    if (point < 0x20 || point === 0x7f) return false;
  }
  return true;
}

/** One bounded human-readable cleanup sentence for a passive diagnostics snapshot. */
function cleanupDetail(state: "clean" | "pending" | "uncertain"): string {
  if (state === "uncertain") return "an uncertain outcome was recorded; do not replay and inspect cleanup before retrying";
  if (state === "pending") return "cleanup is pending until the host drains the attempt";
  return "no uncertain cleanup is recorded";
}

/**
 * Hydrate the bounded model-facing goal/steps shape into the existing sealed contract. The target,
 * executable digest, destination and ceilings are host facts; a full contract is never accepted here.
 */
export function hydrateAppPilotSimplePlan(
  input: unknown,
  target: AppPilotStandaloneTarget | undefined,
  destination: AppPilotStandaloneHostFacts["destination"],
  previous?: AppPilotSealedPlan,
): AppPilotStandaloneResult<AppPilotPlanProposal> {
  if (!target) return refusal("TARGET_NOT_APPROVED", "no human-approved target/scope exists; select and confirm an exact target first");
  if (!input || typeof input !== "object" || Array.isArray(input)) return refusal("PLAN_INVALID", "simple plan must be an object");
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some((key) => !["goal", "planId", "steps"].includes(key))) return refusal("PLAN_FIELD_UNKNOWN", "simple plan supports only goal/planId/steps");
  const goal = value.goal;
  if (!simpleText(goal, 512)) return refusal("PLAN_INVALID", "goal must be 1..512 printable characters");
  if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > SIMPLE_PLAN_MAX_STEPS) return refusal("PLAN_STEP_INVALID", `simple plan requires 1..${SIMPLE_PLAN_MAX_STEPS} steps`);
  const steps: AppPilotPlanStep[] = [];
  for (let index = 0; index < value.steps.length; index += 1) {
    const rawStep = value.steps[index];
    if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) return refusal("PLAN_STEP_INVALID", `step ${index + 1} must be an object`);
    const step = rawStep as Record<string, unknown>;
    if (Object.keys(step).some((key) => !["description", "actions", "postcondition"].includes(key))) return refusal("PLAN_FIELD_UNKNOWN", `step ${index + 1} supports only description/actions/postcondition`);
    const description = step.description;
    if (!simpleText(description, 512)) return refusal("PLAN_STEP_INVALID", `step ${index + 1} description must be 1..512 printable characters`);
    if (!Array.isArray(step.actions) || step.actions.length < 1 || step.actions.length > 8) return refusal("PLAN_ACTION_INVALID", `step ${index + 1} requires 1..8 actions`);
    const actions: AppPilotPlanAction[] = [];
    for (const candidate of step.actions) {
      if (typeof candidate !== "string" || !(APP_PILOT_PLAN_ACTIONS as readonly string[]).includes(candidate)) return refusal("PLAN_ACTION_INVALID", `step ${index + 1} names an action outside the bounded plan vocabulary`);
      if (!actions.includes(candidate as AppPilotPlanAction)) actions.push(candidate as AppPilotPlanAction);
    }
    const unsupported = actions.find((action) => (APP_PILOT_UNSUPPORTED_PLAN_ACTIONS as readonly string[]).includes(action));
    if (unsupported) return refusal("PLAN_ACTION_UNSUPPORTED", `step ${index + 1} names ${unsupported}, which the native helper does not implement`);
    const postcondition = step.postcondition === undefined ? "the described effect is visible" : step.postcondition;
    if (!simpleText(postcondition, 256)) return refusal("PLAN_STEP_INVALID", `step ${index + 1} postcondition must be 1..256 printable characters`);
    const effects: AppPilotEffect[] = [];
    if (actions.some((action) => action === "observe" || action === "capture")) effects.push("capture");
    if (actions.some((action) => action !== "observe" && action !== "capture")) effects.push("native-action");
    const inputActions = actions.some((action) => action !== "observe" && action !== "capture");
    if (!actions.some((action) => action === "observe" || action === "capture" || action === "click" || action === "type" || action === "setText" || action === "invoke" || action === "toggle" || action === "select" || action === "expand" || action === "collapse" || action === "setValue")) return refusal("PLAN_STEP_NOT_VERIFIABLE", `step ${index + 1} has no host-verifiable effect; combine wait/chord/close/detach with observe/capture/click/type/setText/invoke/toggle/select/expand/collapse/setValue`);
    if (inputActions && !actions.includes("observe")) return refusal("PLAN_STEP_VIEW_SOURCE_MISSING", `step ${index + 1} has a native input action without observe; add observe to the same step (for example observe + type, observe + setText or observe + invoke)`);
    steps.push(Object.freeze({ stepId: `step-${index + 1}`, targetIntent: description, expectedPostconditions: Object.freeze([postcondition]), actionCeiling: Object.freeze(actions), effectCeiling: Object.freeze(effects), timeCeilingMs: SIMPLE_PLAN_STEP_MS }));
  }
  const planId = value.planId === undefined ? `plan-${randomBytes(4).toString("hex")}` : value.planId;
  if (typeof planId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(planId)) return refusal("PLAN_INVALID", "planId is invalid");
  return {
    ok: true as const,
    value: Object.freeze({
      contractVersion: APP_PILOT_CONTRACT_VERSION,
      planId,
      revision: previous ? previous.revision + 1 : 1,
      target: Object.freeze({ appId: target.target.appId, targetId: target.target.targetId, executableDigest: target.executableDigest, intent: goal }),
      destination: Object.freeze({ provider: destination.provider, model: destination.model, origin: destination.origin }),
      steps: Object.freeze(steps),
      timeCeilingMs: steps.length * SIMPLE_PLAN_STEP_MS,
    }),
  };
}

export type AppPilotStandaloneApprovalInput = Readonly<{
  kind: "plan" | "scope" | "revision";
  lifetimeMs?: number;
}>;

export type AppPilotStandaloneEffectProposal = Readonly<{
  effect: AppPilotEffect;
  operation: string;
  stepId?: string;
  exactAction?: string;
  /** Selected host route mode recorded on receipts; never a model authority claim. */
  mode?: "background-uia" | "foreground-takeover";
  /** Concrete native-input arguments; required for a native input one-use confirmation. */
  input?: InputIntent;
}>;

export type AppPilotStandaloneDiagnosticsInput = Readonly<{
  platform?: Readonly<{ os: string; arch: string; supported: boolean; detail: string }>;
  assets?: Readonly<{ present: boolean; verified: boolean; helper: string | null; detail: string }>;
  route?: Readonly<{ provider: string; model: string; origin: string | null; verified: boolean; detail: string }>;
  /** Host-derived journal port/qualification state; never model-supplied and never an effect grant. */
  journal?: Readonly<{ supplied: boolean; port: "win32" | "portable" | "none"; qualified: boolean; betaEffects?: boolean; hostPrimitives?: boolean; blocker: string | null; detail: string }>;
  cleanup?: Readonly<{ state: "clean" | "pending" | "uncertain"; detail: string }>;
}>;

export type AppPilotStandaloneDiagnostics = Readonly<{
  version: typeof APP_PILOT_STANDALONE_SERVICE_VERSION;
  status: Readonly<{ phase: string; reason: string; planStatus: AppPilotPlanStatus | "none" }>;
  platform: Readonly<{ os: string; arch: string; supported: boolean; detail: string }>;
  assets: Readonly<{ present: boolean; verified: boolean; helper: string | null; detail: string }>;
  route: Readonly<{ provider: string; model: string; origin: string | null; verified: boolean; detail: string }>;
  journal: Readonly<{ supplied: boolean; port: "win32" | "portable" | "none"; qualified: boolean; betaEffects?: boolean; hostPrimitives?: boolean; blocker: string | null; detail: string }>;
  approval: Readonly<{
    plan: boolean;
    scope: boolean;
    revisionPending: boolean;
    sensitivePending: readonly AppPilotApprovalKind[];
    expiresInMs: number | null;
    detail: string;
  }>;
  cooldown: Readonly<{ active: boolean; until: number | null; remainingMs: number; reason: string }>;
  cleanup: Readonly<{ state: "clean" | "pending" | "uncertain"; detail: string }>;
  actionable: readonly string[];
}>;

export type AppPilotStandalonePostcondition = Readonly<{ stepId: string; receiptId: string; state: "verified" | "failed" | "unverified" | "delivered" }>;

export const APP_PILOT_DIRECT_RECORD_VERSION = 1 as const;
export const APP_PILOT_DIRECT_RECORD_MAX = 32 as const;
export type AppPilotDirectAttempt = Readonly<{
  version: typeof APP_PILOT_DIRECT_RECORD_VERSION;
  sequence: number;
  action: string;
  operation: string;
  /** Selected execution route mode recorded for this direct attempt. */
  mode?: "background-uia" | "foreground-takeover";
  /** Whether anything was sent; an uncertain delivery is never reported as delivered. */
  dispatch: "not-dispatched" | "delivered" | "uncertain";
  /** A hit is only recorded when the host's own click read-back proved the target hit. */
  targetHit: "hit" | "not-delivered" | "unknown";
  effect: "verified" | "failed" | "unverified" | "not-applicable";
  /** A direct run has no sealed goal; delivery never projects a verified goal. */
  goal: "unknown";
  code: string;
  at: number;
}>;
export type AppPilotDirectRecord = Readonly<{
  version: typeof APP_PILOT_DIRECT_RECORD_VERSION;
  attempts: readonly AppPilotDirectAttempt[];
  goal: Readonly<{ outcome: "unknown" | "partial"; detail: string }>;
}>;

export type AppPilotRunRecord = Readonly<{
  version: 1;
  requestId: string;
  attemptId: string;
  route: Readonly<{ provider: string; model: string; origin: string | null; verified: boolean }>;
  targetAlias: string | null;
  expectedPredicates: readonly string[];
  budgets: Readonly<{ maxActions: number; planTimeCeilingMs: number | null; cooldownRemainingMs: number }>;
  actionReceipts: readonly Readonly<{ receiptId: string; effect: string; operation: string; status: string; code: string; stepId: string | null; mode?: "background-uia" | "foreground-takeover" }>[];
  postconditions: readonly AppPilotStandalonePostcondition[];
  finalState: Readonly<{ phase: string; planStatus: string; goalOutcome: string; goalVerified: boolean; completedSteps: number; verifiedSteps: number; deliveredUnverifiedSteps: number; totalSteps: number | null }>;
  evidenceExpiry: Readonly<{ approvalExpiresAt: number | null; observedAt: number }>;
  cleanup: Readonly<{ state: "clean" | "pending" | "uncertain"; detail: string }>;
  lastOutcome: string;
  stopped: boolean;
}>;

export type AppPilotStandaloneReport = Readonly<{
  version: typeof APP_PILOT_STANDALONE_SERVICE_VERSION;
  status: string;
  plan: Readonly<{
    planId: string;
    revision: number;
    revisionKey: string;
    digest: string;
    status: AppPilotPlanStatus;
    activeStepId: string | null;
    completedStepIds: readonly string[];
    remainingStepIds: readonly string[];
  }> | null;
  approvals: readonly AppPilotApprovalKind[];
  receipts: readonly AppPilotEffectReceipt[];
  postconditions: readonly AppPilotStandalonePostcondition[];
  postcondition: AppPilotStandalonePostcondition | null;
  /** Goal outcome is never inferred from delivery alone; capture/delivered steps stay partial. */
  goal: Readonly<{ outcome: "verified" | "partial" | "failed" | "unknown"; verifiedSteps: number; deliveredUnverifiedSteps: number; detail: string }>;
  /** Host-owned record for the planless/direct path, which has no sealed goal to project. */
  direct: AppPilotDirectRecord;
  /** Bounded sanitized run record for direct and planned work; never computes a verified goal from step count alone. */
  runRecord: AppPilotRunRecord;
  outcome: string;
  remainingSteps: readonly string[];
}>;

export type AppPilotStandaloneResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; code: string; message: string }>;

const refusal = (code: string, message: string) => Object.freeze({ ok: false as const, code, message });
const ok = <T>(value: T) => Object.freeze({ ok: true as const, value });
const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const CAPTURE_ACTIONS = new Set(["observe", "capture"]);

/**
 * The one canonical exact-action string a one-use effect confirmation must use.
 *
 * Capture/disclosure is pinned to the approved provider/model only, so the same
 * disclosure cannot be re-presented for another destination. Native input reuses
 * the established input-binding canonical form `native-input <revisionKey> <stepId>
 * sha256:<payloadDigest>`, where the digest is over the canonical Windows input
 * payload built from the concrete text/coordinates/chord/etc. arguments. A
 * generic operation-only approval would let one consent cover different text or
 * coordinates, so missing or invalid concrete arguments yield no canonical action.
 *
 * `proposeEffect` persists this value, the human prompt displays it verbatim and
 * `gateEffect` recomputes the same value from the concrete effect arguments before
 * consuming it; the model-supplied string must equal it exactly (strict equality
 * in `contracts.ts`).
 */
/**
 * Canonical literal-text payload for the local semantic path. It is deliberately
 * separate from canonicalWindowsInputPayload: setText never enters native input
 * framing, decideInput or the Windows human-input payload, and stays bounded to
 * the same 512-character text bound as the model-facing surface.
 */
function canonicalSetTextPayload(input: InputIntent): string {
  if (input.action !== "setText" || typeof input.text !== "string" || input.text.length < 1 || input.text.length > APP_PILOT_PLAN_MAX_TEXT || input.text.includes("\u0000")) {
    throw new TypeError("invalid bounded setText payload");
  }
  return JSON.stringify({ operation: "setText", text: input.text });
}

// A node-addressed click is a semantic intent, not a canonical operation: the host
// resolves it to one closed UIA pattern before canonicalization. A coordinate click is
// ordinary native input, so `click` is deliberately absent from this set.
const SEMANTIC_NODE_ACTIONS = new Set(["invoke", "toggle", "select", "expand", "collapse", "setValue"]);
function canonicalSemanticPayload(input: InputIntent): string {
  if (!SEMANTIC_NODE_ACTIONS.has(input.action) && input.action !== "scroll") throw new TypeError("invalid semantic action");
  if (typeof input.nodeId !== "string" || input.nodeId.length < 1 || input.nodeId.length > 160 || /[\u0000-\u001f\u007f]/u.test(input.nodeId)) throw new TypeError("semantic action requires a bounded nodeId");
  const bounded = (value: unknown, max: number): string | undefined => typeof value === "string" && value.length <= max && !/[\u0000]/u.test(value) ? value : undefined;
  const payload: Record<string, unknown> = { operation: input.action, nodeId: input.nodeId };
  if (input.value !== undefined) { const value = bounded(input.value, APP_PILOT_PLAN_MAX_TEXT); if (value === undefined) throw new TypeError("invalid value"); payload.value = value; }
  if (input.option !== undefined) { const option = bounded(input.option, 256); if (option === undefined || option.length === 0) throw new TypeError("invalid option"); payload.option = option; }
  if (input.amount !== undefined) { if (!Number.isSafeInteger(input.amount) || input.amount === 0 || Math.abs(input.amount) > 10_000) throw new TypeError("invalid amount"); payload.amount = input.amount; }
  return JSON.stringify(payload);
}

export function canonicalEffectAction(plan: AppPilotSealedPlan, effect: AppPilotEffect, operation: string, stepId: string, input?: InputIntent): string | undefined {
  if (effect === "capture" && operation === "capture") return `capture:${plan.destination.provider}/${plan.destination.model}`;
  if (!input || input.action !== operation) return undefined;
  // The host resolves the click intent; the canonicalizer only ever sees the concrete
  // operation. A node-addressed click has no canonical action of its own.
  if (operation === "click" && input.nodeId !== undefined) return undefined;
  try {
    const semantic = SEMANTIC_NODE_ACTIONS.has(operation) || (operation === "scroll" && typeof input.nodeId === "string");
    const payloadDigest = sha256(semantic ? canonicalSemanticPayload(input) : operation === "setText" ? canonicalSetTextPayload(input) : canonicalWindowsInputPayload(input));
    return inputExactAction({ planRevisionKey: plan.revisionKey, stepId, payloadDigest });
  } catch { return undefined; }
}

/**
 * One standalone plan/effect attempt. The class is in-memory only: approvals are opaque
 * capabilities in the shared `AppPilotApprovalAuthority`, never serialized, logged or returned.
 */
export class AppPilotStandaloneTaskService {
  readonly #host: AppPilotStandaloneHostFacts;
  readonly #approval: AppPilotApprovalAuthority;
  readonly #now: () => number;
  #plan: AppPilotSealedPlan | undefined;
  #progress: AppPilotPlanProgress | undefined;
  #binding: AppPilotLiveBinding | undefined;
  #scopeDigest: string | undefined;
  #phase: "idle" | "awaiting-approval" | "approved" | "running" | "completed" | "cancelled" | "stopped" | "blocked" | "failed" = "idle";
  #reason = "no AppPilot task has been proposed; no grant exists";
  #revisionPending = false;
  #planApproved = false;
  #scopeApproved = false;
  /** Earliest standing plan/scope approval expiry; re-checked before any step or effect. */
  #approvalExpiresAt: number | undefined;
  /** One-use confirmations bind the human handle and the exact canonical action consumed later. */
  readonly #sensitive = new Map<AppPilotApprovalKind, Readonly<{ handle: AppPilotApprovalHandle; exactAction: string; operation: string }>>();
  /** Host-recorded postconditions bound to one exact receipt/step; a model claim is never accepted. */
  readonly #postconditions = new Map<string, AppPilotStandalonePostcondition>();
  #lastPostcondition: AppPilotStandalonePostcondition | null = null;
  /** Per-step completion provenance; delivery-only completion is never counted as verified. */
  #verifiedStepCount = 0;
  #deliveredStepCount = 0;
  /** Bounded host-owned record of the direct path; never mints a goal or authority. */
  readonly #directAttempts: AppPilotDirectAttempt[] = [];
  #directSequence = 0;
  readonly #receipts: AppPilotEffectReceipt[] = [];
  #cooldownUntil = 0;
  #cooldownReason = "";
  #cleanup: "clean" | "pending" | "uncertain" = "clean";
  #lastOutcome = "none";
  #approvalEpoch = 0;
  /** Bounded loop accounting: plan/step clocks and authorized effects per run. */
  #planStartedAt: number | undefined;
  #stepStartedAt = 0;
  #startedStepId: string | undefined;
  #authorizedEffectCount = 0;
  readonly #requestId = `req-${randomBytes(8).toString("hex")}`;
  /** Session-scoped approval for per-effect exact actions; never plan/scope/revision or broker consent. */
  #session: { bindingDigest: string; scopeDigest: string; planRevisionKey: string; stepId: string; destination: string; expiresAt: number; maxActions: number; used: number; consumed: Set<string> } | undefined;

  constructor(host: AppPilotStandaloneHostFacts, confirm: (prompt: AppPilotApprovalPrompt) => Promise<boolean>, now: () => number = Date.now) {
    if (!host || ![host.identity.rootId, host.identity.taskId, host.identity.attemptId, host.identity.sessionId, host.identity.environmentId].every((value) => typeof value === "string" && value.length > 0 && value.length <= 128)) throw new TypeError("standalone AppPilot requires a bounded trusted task identity");
    if (typeof confirm !== "function") throw new TypeError("standalone AppPilot requires a human confirmation port");
    this.#host = host;
    this.#now = now;
    this.#approval = new AppPilotApprovalAuthority(confirm, now);
  }

  #invalidateSession(): void { this.#session = undefined; this.#approvalEpoch += 1; }
  #destinationKey(): string { return `${this.#host.destination.provider}/${this.#host.destination.model}/${this.#host.destination.origin ?? ""}`; }
  #armSession(): void {
    if (!this.#host.beta || this.#host.beta.mode === "off" || this.#host.beta.approval !== "session") return;
    if (!this.#plan || !this.#binding || !this.#scopeDigest || !this.#progress) return;
    const maxActions = Math.min(this.#host.beta.sessionActions, this.#host.config.maxActionsPerSession);
    if (!Number.isSafeInteger(maxActions) || maxActions < 1) { this.#session = undefined; return; }
    this.#session = { bindingDigest: this.#binding.digest, scopeDigest: this.#scopeDigest, planRevisionKey: this.#plan.revisionKey, stepId: this.#progress.activeStepId ?? "", destination: this.#destinationKey(), expiresAt: this.#now() + this.#host.beta.sessionMinutes * 60_000, maxActions, used: 0, consumed: new Set() };
  }
  #sessionValid(stepId: string, canonical: string, operation: string): boolean {
    const session = this.#session;
    if (!session || !this.#plan || !this.#binding || !this.#scopeDigest) return false;
    const key = `${operation}\u0000${canonical}`;
    return session.bindingDigest === this.#binding.digest && session.scopeDigest === this.#scopeDigest && session.planRevisionKey === this.#plan.revisionKey && session.stepId === stepId && session.destination === this.#destinationKey() && this.#now() < session.expiresAt && session.used < session.maxActions && !session.consumed.has(key);
  }
  /** Passive session-approval counters; never mints authority. */
  sessionApprovalStatus(): Readonly<{ active: boolean; used: number; max: number; remaining: number; expiresInMs: number }> {
    const session = this.#session;
    if (!session) return Object.freeze({ active: false, used: 0, max: 0, remaining: 0, expiresInMs: 0 });
    const active = this.#plan !== undefined && this.#binding !== undefined && this.#scopeDigest !== undefined && session.bindingDigest === this.#binding.digest && session.scopeDigest === this.#scopeDigest && session.planRevisionKey === this.#plan.revisionKey && this.#now() < session.expiresAt && session.used < session.maxActions;
    return Object.freeze({ active, used: session.used, max: session.maxActions, remaining: Math.max(0, session.maxActions - session.used), expiresInMs: Math.max(0, session.expiresAt - this.#now()) });
  }

  /** Passive summary. Never prompts, starts a helper or takes a grant. */
  status(): Readonly<{ phase: string; reason: string; planStatus: AppPilotPlanStatus | "none"; revisionKey: string | null }> {
    return Object.freeze({ phase: this.#phase, reason: this.#reason, planStatus: this.#progress?.status ?? "none", revisionKey: this.#plan?.revisionKey ?? null });
  }

  get plan(): AppPilotSealedPlan | undefined { return this.#plan; }
  get progress(): AppPilotPlanProgress | undefined { return this.#progress; }
  get binding(): AppPilotLiveBinding | undefined { return this.#binding; }

  /** Seal a model proposal. A proposal is never an approval and takes no grant. */
  propose(raw: unknown): AppPilotStandaloneResult<Readonly<{ plan: AppPilotSealedPlan; progress: AppPilotPlanProgress; requiresApproval: true }>> {
    this.#invalidateSession();
    if (this.#phase === "running") return refusal("PLAN_RUNNING", "a plan is already running; cancel or complete it before proposing another");
    const sealed = sealAppPilotPlan(raw);
    if (!sealed.ok) return refusal(sealed.code, sealed.message);
    const checked = this.#checkPlanAgainstHost(sealed.plan);
    if (checked) return checked;
    if (this.#plan?.planId === sealed.plan.planId) return refusal("PLAN_ID_EXISTS", "an existing plan ID can only advance through an explicit revision");
    this.#replacePlan(sealed.plan);
    this.#revisionPending = false;
    this.#phase = "awaiting-approval";
    this.#reason = "plan sealed; target/scope and plan approval are required from the human";
    if (this.#plan && this.#progress) { const awaiting = transitionAppPilotPlanStatus(this.#progress, this.#plan, "awaiting-approval", this.#now()); if (awaiting.ok) this.#progress = awaiting.progress; }
    return ok(Object.freeze({ plan: sealed.plan, progress: this.#progress!, requiresApproval: true as const }));
  }

  /** Hydrate a bounded goal/steps proposal into the sealed contract and seal it. */
  proposeSimple(raw: unknown): AppPilotStandaloneResult<Readonly<{ plan: AppPilotSealedPlan; progress: AppPilotPlanProgress; requiresApproval: true }>> {
    const built = hydrateAppPilotSimplePlan(raw, this.#host.target(), this.#host.destination);
    if (!built.ok) return refusal(built.code, built.message);
    return this.propose(built.value);
  }

  /** Explicit ordered revision of the current plan. Old approvals are revoked; a new one is required. */
  revise(raw: unknown): AppPilotStandaloneResult<Readonly<{ plan: AppPilotSealedPlan; progress: AppPilotPlanProgress; change: unknown; requiresApproval: true }>> {
    this.#invalidateSession();
    if (!this.#plan) return refusal("PLAN_MISSING", "no sealed plan exists to revise");
    if (this.#phase === "running") return refusal("PLAN_RUNNING", "a running plan cannot be revised; cancel it first");
    const revised = reviseAppPilotPlan(this.#plan, raw);
    if (!revised.ok) return refusal(revised.code, revised.message);
    const checked = this.#checkPlanAgainstHost(revised.plan);
    if (checked) return checked;
    this.#approval.revoke();
    this.#replacePlan(revised.plan);
    this.#revisionPending = true;
    this.#planApproved = false;
    this.#scopeApproved = false;
    this.#phase = "awaiting-approval";
    this.#reason = "material revision sealed; previous approvals are revoked and a new human approval is required";
    if (this.#plan && this.#progress) { const awaiting = transitionAppPilotPlanStatus(this.#progress, this.#plan, "awaiting-approval", this.#now()); if (awaiting.ok) this.#progress = awaiting.progress; }
    return ok(Object.freeze({ plan: revised.plan, progress: this.#progress!, change: revised.change, requiresApproval: true as const }));
  }

  /** Hydrate a bounded goal/steps revision using the current plan id and the next revision. */
  reviseSimple(raw: unknown): AppPilotStandaloneResult<Readonly<{ plan: AppPilotSealedPlan; progress: AppPilotPlanProgress; change: unknown; requiresApproval: true }>> {
    if (!this.#plan) return refusal("PLAN_MISSING", "no sealed plan exists to revise");
    const built = hydrateAppPilotSimplePlan(raw, this.#host.target(), this.#host.destination, this.#plan);
    if (!built.ok) return refusal(built.code, built.message);
    return this.revise(built.value);
  }

  /** Trusted-host activation plus the exact human plan/scope/revision decision(s). */
  async approve(input: AppPilotStandaloneApprovalInput): Promise<AppPilotStandaloneResult<Readonly<{ kind: AppPilotApprovalKind; progress: AppPilotPlanProgress }>>> {
    if (!this.#plan || !this.#progress) return refusal("PLAN_MISSING", "no sealed plan is awaiting approval");
    if (!["plan", "scope", "revision"].includes(input.kind)) return refusal("APPROVAL_INVALID", "standalone approval kind must be plan, scope or revision");
    if (input.kind === "revision" && !this.#revisionPending) return refusal("APPROVAL_INVALID", "no material revision is pending approval");
    this.#invalidateSession();
    const target = this.#host.target();
    if (!target) return refusal("TARGET_NOT_APPROVED", "no human-approved target/scope exists; select and confirm an exact target first (in a connected session, use app_pilot_launch or app_pilot_select_target)");
    const built = this.#buildBinding(target);
    if (!built.ok) return built;
    const activated = this.#approval.activate(built.value, this.#plan, this.#scopeDigest!);
    if (!activated.ok) return refusal(activated.code, activated.message);
    const approvalEpoch = this.#approvalEpoch;
    const approvalPlan = this.#plan;
    const approvalBinding = built.value;
    const decision = await this.#approval.requestHumanApproval({ kind: input.kind, binding: built.value, plan: this.#plan, scopeDigest: this.#scopeDigest!, ...(input.lifetimeMs ? { lifetimeMs: input.lifetimeMs } : {}) });
    if (!decision.approved) return refusal(decision.reason, "the actual human did not approve this exact plan/scope; no grant was taken");
    // Recheck the plan, binding, approval epoch and target/route after every awaited prompt.
    if (this.#approvalEpoch !== approvalEpoch || this.#plan !== approvalPlan || this.#binding !== approvalBinding || !this.#targetLive() || !this.#approvalLive()) {
      if (decision.handle) this.#approval.revoke(decision.handle);
      return refusal("APPROVAL_STALE", "the plan, binding, target or approval context changed while the human prompt was pending; the approval was discarded");
    }
    const recordExpiry = this.#now() + (input.lifetimeMs ?? 15 * 60_000);
    this.#approvalExpiresAt = this.#approvalExpiresAt === undefined ? recordExpiry : Math.min(this.#approvalExpiresAt, recordExpiry);
    if (input.kind === "scope") this.#scopeApproved = true;
    if (input.kind === "plan") this.#planApproved = true;
    if (input.kind === "revision") { this.#revisionPending = false; this.#planApproved = true; this.#scopeApproved = true; }
    if (this.#planApproved && this.#scopeApproved) {
      const next = transitionAppPilotPlanStatus(this.#progress, this.#plan, "approved", this.#now());
      if (!next.ok) return refusal(next.code, next.message);
      this.#progress = next.progress;
      this.#phase = "approved";
      this.#reason = "exact human plan/scope approval recorded; no native effect has run";
      this.#armSession();
    }
    return ok(Object.freeze({ kind: input.kind, progress: this.#progress! }));
  }

  /** Begin the approved next step (or verify the active one). No native effect occurs here. */
  startStep(stepId?: string): AppPilotStandaloneResult<AppPilotPlanProgress> {
    if (!this.#plan || !this.#progress) return refusal("PLAN_MISSING", "no sealed plan exists");
    if (!this.#planApproved || !this.#scopeApproved) return refusal("APPROVAL_REQUIRED", "plan and scope approval are required before a step can start");
    if (!this.#approvalLive()) return refusal("APPROVAL_EXPIRED", "the plan/scope approval expired; approve the sealed plan again");
    if (!this.#targetLive()) return refusal("TARGET_APPROVAL_STALE", "the target grant or runtime changed; select the exact target again");
    if (this.#progress.status === "approved") {
      const next = transitionAppPilotPlanStatus(this.#progress, this.#plan, "running", this.#now());
      if (!next.ok) return refusal(next.code, next.message);
      this.#progress = next.progress;
      this.#phase = "running";
      this.#reason = "approved plan is running one step at a time";
      this.#planStartedAt = this.#now();
      this.#stepStartedAt = this.#now();
      this.#startedStepId = this.#progress.activeStepId ?? undefined;
      this.#authorizedEffectCount = 0;
      this.#armSession();
    } else if (this.#progress.status !== "running") {
      return refusal("PLAN_STATUS_OUT_OF_ORDER", `plan is ${this.#progress.status}, not approved/running`);
    } else {
      const active = this.#progress.activeStepId ?? undefined;
      if (active && this.#startedStepId !== active) {
        this.#stepStartedAt = this.#now();
        this.#startedStepId = active;
      } else {
        const loopRefusal = this.#loopCeilingRefusal();
        if (loopRefusal) return loopRefusal;
      }
    }
    if (stepId !== undefined && stepId !== this.#progress.activeStepId) return refusal("PLAN_STEP_OUT_OF_ORDER", `active step is ${this.#progress.activeStepId ?? "none"}`);
    return ok(this.#progress);
  }

  /** Host read-back records the only postcondition a step may complete on. */
  notePostcondition(receiptId: string, stepId: string, state: "verified" | "failed" | "unverified" | "delivered"): void {
    if (typeof receiptId !== "string" || !receiptId || typeof stepId !== "string" || !stepId) return;
    if (!this.#receipts.some((receipt) => receipt.receiptId === receiptId)) return;
    const recorded = Object.freeze({ stepId, receiptId, state });
    this.#postconditions.set(stepId, recorded);
    this.#lastPostcondition = recorded;
  }

  /**
   * Record one direct (planless) attempt. Dispatch, target hit and effect stay
   * separate, the record is bounded, and the goal is always `unknown`: a direct
   * run has no sealed goal, so neither delivery nor a target hit can verify one.
   */
  noteDirectAttempt(input: Readonly<{ action: string; operation?: string; mode?: "background-uia" | "foreground-takeover"; delivery: "not-delivered" | "no-input" | "delivered" | "uncertain"; postcondition?: "verified" | "failed" | "unverified" | "not-applicable"; code?: string }>): AppPilotDirectAttempt {
    const bounded = (value: unknown, fallback: string): string => typeof value === "string" && value.length > 0 && value.length <= 64 ? value.replace(/[^A-Za-z0-9_.:-]/gu, "_") : fallback;
    const dispatch: AppPilotDirectAttempt["dispatch"] = input.delivery === "delivered" ? "delivered" : input.delivery === "uncertain" ? "uncertain" : "not-dispatched";
    const effect: AppPilotDirectAttempt["effect"] = input.postcondition ?? "not-applicable";
    const action = bounded(input.action, "unknown");
    const attempt: AppPilotDirectAttempt = Object.freeze({
      version: APP_PILOT_DIRECT_RECORD_VERSION,
      sequence: ++this.#directSequence,
      action,
      operation: bounded(input.operation ?? input.action, "unknown"),
      ...(input.mode === "background-uia" || input.mode === "foreground-takeover" ? { mode: input.mode } : {}),
      dispatch,
      targetHit: dispatch === "delivered" ? (action === "click" && effect === "verified" ? "hit" : "unknown") : "not-delivered",
      effect,
      goal: "unknown",
      code: bounded(input.code, dispatch === "delivered" ? "DELIVERED" : "INPUT_BLOCKED"),
      at: this.#now(),
    });
    this.#directAttempts.push(attempt);
    if (this.#directAttempts.length > APP_PILOT_DIRECT_RECORD_MAX) this.#directAttempts.splice(0, this.#directAttempts.length - APP_PILOT_DIRECT_RECORD_MAX);
    return attempt;
  }

  #directRecord(): AppPilotDirectRecord {
    const attempts = Object.freeze([...this.#directAttempts]);
    const anyVerified = attempts.some((attempt) => attempt.effect === "verified");
    return Object.freeze({
      version: APP_PILOT_DIRECT_RECORD_VERSION,
      attempts,
      goal: Object.freeze({
        outcome: anyVerified ? "partial" as const : "unknown" as const,
        detail: anyVerified
          ? "a direct attempt verified its own effect; a direct run has no sealed goal, so the goal stays unverified"
          : "a direct run has no sealed goal; delivery and target hit never project a verified goal",
      }),
    });
  }

  /** Complete only on verified, or delivered for a capture-only observe/capture step. */
  completeStep(stepId: string): AppPilotStandaloneResult<AppPilotPlanProgress> {
    if (!this.#plan || !this.#progress) return refusal("PLAN_MISSING", "no sealed plan exists");
    const recorded = this.#postconditions.get(stepId);
    const receipt = recorded ? this.#receipts.find((candidate) => candidate.receiptId === recorded.receiptId) : undefined;
    const step = this.#plan.steps.find((candidate) => candidate.stepId === stepId);
    const captureOnly = !!step && step.effectCeiling.length === 1 && step.effectCeiling[0] === "capture" && step.actionCeiling.every((action) => action === "observe" || action === "capture");
    // Text entry cannot always be read back (custom-drawn controls). A delivered keystroke
    // batch may complete a type/chord/wait-only step as unverified; a click or a mixed step
    // still needs the host-verified postcondition.
    const inputOnly = !!step && step.actionCeiling.every((action) => action === "type" || action === "chord" || action === "wait" || action === "observe");
    // A delivered observe receipt can never stand in for a typing step: only the receipt's
    // own effect/operation may justify delivery-only completion.
    const deliveryBacksStep = !!receipt && (captureOnly
      ? receipt.effect === "capture"
      : inputOnly && receipt.effect === "native-action" && (receipt.operation === "type" || receipt.operation === "chord" || receipt.operation === "wait"));
    const accepted = !!recorded && recorded.stepId === stepId && !!receipt && (recorded.state === "verified" || (recorded.state === "delivered" && deliveryBacksStep));
    if (!accepted) return refusal("POSTCONDITION_UNVERIFIED", captureOnly || inputOnly ? "this step needs a host-recorded delivered or verified postcondition from the step's own action; receipt and postcondition stay separate" : "a step is never completed without a host-recorded verified postcondition; receipt and postcondition stay separate");
    if (recorded.state === "verified") this.#verifiedStepCount += 1; else this.#deliveredStepCount += 1;
    this.#postconditions.delete(stepId);
    this.#invalidateSession();
    const completed = completeAppPilotPlanStep(this.#progress, this.#plan, stepId, this.#now());
    if (!completed.ok) return refusal(completed.code, completed.message);
    this.#progress = completed.progress;
    if (this.#progress.remainingStepIds.length === 0) {
      const done = transitionAppPilotPlanStatus(this.#progress, this.#plan, "completed", this.#now());
      if (!done.ok) return refusal(done.code, done.message);
      this.#progress = done.progress;
      this.#phase = "completed";
      this.#reason = "all approved steps completed with verified or delivered host postconditions";
    } else {
      // Completing a step is forward progress; the next step's window starts on startStep.
      this.#startedStepId = undefined;
    }
    return ok(this.#progress);
  }

  /**
   * Host-side effect gate. With no plan this reports `legacy: true` and leaves the existing
   * human-scope grant in force. Once a plan exists, the effect must be inside the active step
   * and any one-use input confirmation is consumed here. Never dispatches.
   */
  gateEffect(input: AppPilotStandaloneEffectProposal): AppPilotStandaloneResult<Readonly<{ receipt: AppPilotEffectReceipt | null; legacy: boolean }>> {
    if (!this.#plan) return ok(Object.freeze({ receipt: null, legacy: true }));
    if (!this.#approvalLive()) return refusal("APPROVAL_EXPIRED", "the plan/scope approval expired; approve the sealed plan again");
    if (!this.#targetLive()) return refusal("TARGET_APPROVAL_STALE", "the target grant or runtime changed; select the exact target again");
    if (!this.#progress || this.#phase !== "running" && this.#progress.status !== "running") return refusal("PLAN_NOT_RUNNING", "a plan exists but is not running; the effect is blocked");
    const loopRefusal = this.#loopCeilingRefusal();
    if (loopRefusal) return loopRefusal;
    if (this.#authorizedEffectCount >= this.#host.config.maxActionsPerSession) return refusal("SESSION_ACTION_CAP", "the bounded per-run effect budget is exhausted; stop and start a new approved plan");
    const checked = this.#checkEffectInsideStep(input);
    if (checked) return checked;
    // No silent mode flip: a foreground-takeover effect requires a live foreground lease;
    // an approved background step must stop and request explicit foreground approval/budget.
    if (input.mode === "foreground-takeover" && this.#host.foregroundTakeover?.() !== true) {
      return refusal("FOREGROUND_APPROVAL_REQUIRED", "the approved step/background authority has no live foreground-takeover lease; stop and request explicit foreground approval/budget instead of stealing focus");
    }
    const kind = requiredAppPilotApproval(input.effect, input.operation);
    if (!kind) {
      const receipt = this.#receipt("allowed", "EFFECT_AUTHORIZED", input);
      if (!receipt.ok) return receipt;
      this.#authorizedEffectCount += 1;
      return ok(Object.freeze({ receipt: receipt.value, legacy: false }));
    }
    const sensitive = this.#sensitive.get(kind);
    if (kind === "input" || kind === "disclosure") {
      if (!sensitive) return refusal("APPROVAL_REQUIRED", `one-use ${kind} approval is required before this effect`);
      // Recompute the canonical action from this call's concrete arguments. The persisted
      // action is the only value consumed; different text/coordinates can never reuse it.
      const stepId = input.stepId ?? this.#progress.activeStepId;
      const canonical = stepId ? canonicalEffectAction(this.#plan, input.effect, input.operation, stepId, input.input) : undefined;
      if (!canonical) return refusal("APPROVAL_ACTION_REQUIRED", `the concrete ${kind} arguments are required to match the approved one-use action`);
      if (canonical !== sensitive.exactAction) return refusal("APPROVAL_ACTION_MISMATCH", `the effect arguments do not match the canonical approved action "${sensitive.exactAction}"`);
      if (sensitive.operation !== input.operation) return refusal("APPROVAL_ACTION_MISMATCH", `the approved one-use action is bound to operation ${sensitive.operation}, not ${input.operation}`);
      if (input.exactAction !== undefined && input.exactAction !== sensitive.exactAction) return refusal("APPROVAL_ACTION_MISMATCH", `the effect action must match the canonical approved action "${sensitive.exactAction}"`);
      if (sensitive.handle === SESSION_APPROVAL_HANDLE) {
        if (!stepId) return refusal("STEP_NOT_ACTIVE", "no active step exists for the session approval");
        if (!this.#sessionValid(stepId, sensitive.exactAction, sensitive.operation)) return refusal("APPROVAL_REQUIRED", "the beta session approval is expired, consumed, or no longer bound to this exact plan/step/target/route/operation");
        this.#session!.consumed.add(`${sensitive.operation}\u0000${sensitive.exactAction}`);
        this.#session!.used += 1;
        this.#sensitive.delete(kind);
      } else {
        const decision = this.#approval.consumeEffect(sensitive.handle, { binding: this.#binding!, plan: this.#plan, scopeDigest: this.#scopeDigest!, effect: input.effect, operation: input.operation, exactAction: sensitive.exactAction });
        if (!decision.allowed) return refusal(decision.reason, "one-use confirmation was absent, stale, consumed or mismatched");
        this.#sensitive.delete(kind);
      }
    }
    const receipt = this.#receipt("allowed", "EFFECT_AUTHORIZED", input);
    if (!receipt.ok) return receipt;
    this.#authorizedEffectCount += 1;
    return ok(Object.freeze({ receipt: receipt.value, legacy: false }));
  }

  /** Request the exact one-use confirmation for a sensitive effect. Never dispatches. */
  async proposeEffect(input: AppPilotStandaloneEffectProposal): Promise<AppPilotStandaloneResult<Readonly<{ receipt: AppPilotEffectReceipt }>>> {
    if (!this.#plan || !this.#progress || !this.#binding) return refusal("PLAN_MISSING", "no approved plan/binding exists");
    if (this.#progress.status !== "running") return refusal("PLAN_NOT_RUNNING", "the plan must be running before an effect can be proposed");
    const checked = this.#checkEffectInsideStep(input);
    if (checked) return checked;
    // No silent mode flip: a foreground-takeover effect requires a live foreground lease;
    // an approved background step must stop and request explicit foreground approval/budget.
    if (input.mode === "foreground-takeover" && this.#host.foregroundTakeover?.() !== true) {
      return refusal("FOREGROUND_APPROVAL_REQUIRED", "the approved step/background authority has no live foreground-takeover lease; stop and request explicit foreground approval/budget instead of stealing focus");
    }
    const kind = requiredAppPilotApproval(input.effect, input.operation);
    if (kind === "input" || kind === "disclosure") {
      if (!input.exactAction) return refusal("APPROVAL_ACTION_REQUIRED", `exact ${kind} action is required for a one-use confirmation`);
      const stepId = input.stepId ?? this.#progress.activeStepId;
      if (!stepId) return refusal("STEP_NOT_ACTIVE", "no active step exists for this one-use effect");
      const canonical = canonicalEffectAction(this.#plan, input.effect, input.operation, stepId, input.input);
      if (!canonical) return refusal("APPROVAL_ACTION_REQUIRED", `the concrete ${kind} arguments are required to build the canonical one-use action`);
      if (input.exactAction !== canonical) return refusal("APPROVAL_ACTION_MISMATCH", `the model-supplied ${kind} action must equal the canonical form "${canonical}"`);
      if (this.#sensitive.has(kind)) return refusal("APPROVAL_PENDING", `a one-use ${kind} confirmation is already outstanding`);
      const operation = input.operation;
      if (this.#sessionValid(stepId, canonical, operation)) {
        this.#sensitive.set(kind, Object.freeze({ handle: SESSION_APPROVAL_HANDLE, exactAction: canonical, operation }));
      } else {
        const approvalEpoch = this.#approvalEpoch;
        const approvalPlan = this.#plan;
        const approvalBinding = this.#binding;
        const approvalStep = this.#progress.activeStepId;
        const approvalScope = this.#scopeDigest;
        const decision = await this.#approval.requestHumanApproval({ kind, binding: approvalBinding, plan: approvalPlan, scopeDigest: approvalScope!, exactAction: canonical });
        if (!decision.approved) return refusal(decision.reason, "the actual human did not approve this exact effect");
        if (this.#approvalEpoch !== approvalEpoch || this.#plan !== approvalPlan || this.#binding !== approvalBinding || this.#progress?.activeStepId !== approvalStep || this.#scopeDigest !== approvalScope || !this.#targetLive() || !this.#approvalLive()) {
          if (decision.handle) this.#approval.revoke(decision.handle);
          return refusal("APPROVAL_STALE", "the plan, binding, route, active step or target changed while the one-use confirmation was pending; the approval was discarded");
        }
        if (this.canonicalAction(input) !== canonical) { if (decision.handle) this.#approval.revoke(decision.handle); return refusal("APPROVAL_ACTION_MISMATCH", "the canonical action changed while the confirmation was pending; no approval was stored"); }
        this.#sensitive.set(kind, Object.freeze({ handle: decision.handle, exactAction: canonical, operation }));
      }
    }
    const receipt = this.#receipt("allowed", "EFFECT_PROPOSED", input);
    if (!receipt.ok) return receipt;
    return ok(Object.freeze({ receipt: receipt.value }));
  }

  /** Exact provider route boundary; checked before any live provider path. Never connects. */
  /**
   * Canonical one-use action for the current sealed plan/active step, computed from the
   * concrete effect arguments. It never persists or approves anything; callers use it to
   * display/forward the same string that `gateEffect` will recompute and validate.
   */
  canonicalAction(input: AppPilotStandaloneEffectProposal): string | undefined {
    if (!this.#plan || !this.#progress) return undefined;
    const stepId = input.stepId ?? this.#progress.activeStepId;
    if (!stepId) return undefined;
    return canonicalEffectAction(this.#plan, input.effect, input.operation, stepId, input.input);
  }

  /**
   * Bind one concrete click/type intent to the active approved step and the exact view the
   * model saw. Returns the canonical one-use action; it never dispatches or approves.
   */
  bindNativeInput(input: Readonly<{ view: AppPilotTargetView; intent: InputIntent; payload: string; now?: number }>): AppPilotStandaloneResult<Readonly<{ proposal: AppPilotInputProposal }>> {
    if (!this.#plan || !this.#binding || !this.#scopeDigest) return refusal("PLAN_MISSING", "no approved plan/binding exists");
    if (!this.#progress || this.#progress.status !== "running") return refusal("PLAN_NOT_RUNNING", "the plan must be running before a native input can be bound");
    if (!this.#progress.activeStepId || input.view.stepId !== this.#progress.activeStepId) return refusal("STEP_NOT_ACTIVE", "the model-seen view is not the active approved step");
    try {
      const binder = new AppPilotInputBinding({ plan: this.#plan, binding: this.#binding, scopeDigest: this.#scopeDigest, policy: APP_PILOT_WINDOWS_INPUT_POLICY, view: input.view });
      const proposed = binder.propose(input.intent, input.payload, input.now ?? this.#now());
      if (!proposed.ok) return refusal(proposed.code, proposed.message);
      return ok(Object.freeze({ proposal: proposed.proposal }));
    } catch {
      return refusal("INPUT_PROPOSAL_INVALID", "the target view or input proposal is invalid");
    }
  }

  /** Exact provider route boundary; checked before any live provider path. Never connects. */
  routeBoundary(provider: string, model: string, origin: string | null = null): AppPilotStandaloneResult<true> {
    const destination = this.#binding?.destination ?? this.#host.destination;
    if (destination.provider !== provider || destination.model !== model || destination.origin !== origin) return refusal("DESTINATION_MISMATCH", "the active provider/model/origin is not the approved route; no provider path was entered");
    if (!this.#binding) return refusal("APPROVAL_REQUIRED", "no activated plan binding exists for this route");
    if (this.#plan && (this.#plan.destination.provider !== provider || this.#plan.destination.model !== model || (this.#plan.destination.origin ?? null) !== origin)) return refusal("DESTINATION_MISMATCH", "the plan destination differs from the live route");
    return ok(true as const);
  }

  noteOutcome(receiptId: string | null, status: "delivered" | "refused" | "uncertain" | "blocked", code: string): void {
    this.#lastOutcome = `${status}:${code}`;
    if (receiptId) {
      const index = this.#receipts.findIndex((receipt) => receipt.receiptId === receiptId);
      if (index >= 0) {
        const previous = this.#receipts[index]!;
        this.#receipts[index] = Object.freeze({ ...previous, status, code });
      }
    }
    if (status === "uncertain") {
      this.#invalidateSession();
      this.#cleanup = "uncertain";
      this.#cooldownUntil = this.#now() + APP_PILOT_UNCERTAIN_COOLDOWN_MS;
      this.#cooldownReason = "a native delivery or cleanup outcome was uncertain; do not replay";
      if (this.#plan && this.#progress?.status === "running") {
        const blocked = transitionAppPilotPlanStatus(this.#progress, this.#plan, "blocked", this.#now());
        if (blocked.ok) { this.#progress = blocked.progress; this.#phase = "blocked"; this.#reason = this.#cooldownReason; }
      }
    }
    if (status === "delivered") this.#cleanup = "pending";
    if (status === "refused" || status === "blocked") this.#cleanup = "clean";
  }

  /** Ordinary cancellation: terminal, releases in-memory authority. */
  cancel(reason = "cancelled by the human or host"): AppPilotStandaloneResult<AppPilotPlanProgress | null> {
    this.#invalidateSession();
    this.#approvalEpoch += 1;
    this.#approval.revoke();
    this.#sensitive.clear();
    this.#cleanup = "pending";
    this.#lastOutcome = "cancelled";
    if (this.#plan && this.#progress && (this.#progress.status === "proposed" || this.#progress.status === "awaiting-approval" || this.#progress.status === "approved" || this.#progress.status === "running" || this.#progress.status === "blocked")) {
      const cancelled = transitionAppPilotPlanStatus(this.#progress, this.#plan, "cancelled", this.#now());
      if (cancelled.ok) this.#progress = cancelled.progress;
    }
    this.#phase = "cancelled";
    this.#reason = reason;
    return ok(this.#progress ?? null);
  }

  /** Emergency stop: immediate authority revocation, independent of the model. A recorded
   *  effect outcome/cleanup stays the report's evidence; stopping never rewrites it into a
   *  generic stopped/pending claim. */
  stop(reason = "emergency stop requested by the human or host"): Readonly<{ stopped: true; reason: string; cleanup: "clean" | "pending" | "uncertain" }> {
    this.#invalidateSession();
    this.#approvalEpoch += 1;
    this.#approval.revoke();
    this.#sensitive.clear();
    if (this.#lastOutcome === "none" || this.#lastOutcome === "stopped") {
      this.#lastOutcome = "stopped";
      if (this.#cleanup !== "uncertain") this.#cleanup = "pending";
    } else if (this.#lastOutcome.startsWith("blocked:") || this.#lastOutcome.startsWith("refused:")) {
      if (this.#cleanup !== "uncertain") this.#cleanup = "clean";
    } else if (this.#cleanup !== "uncertain") {
      this.#cleanup = "pending";
    }
    this.#phase = "stopped";
    this.#reason = reason;
    return Object.freeze({ stopped: true as const, reason, cleanup: this.#cleanup });
  }

  /** Bounded sanitized run record: expected predicates, route, ids, budgets, receipts, final state, expiry and cleanup. */
  runRecord(): AppPilotRunRecord {
    const plan = this.#plan;
    const target = this.#host.target();
    const goalVerified = !!plan && this.#progress?.status === "completed" && this.#deliveredStepCount === 0 && this.#verifiedStepCount === plan.steps.length && plan.steps.length > 0;
    return Object.freeze({
      version: 1 as const,
      requestId: this.#requestId,
      attemptId: this.#host.identity.attemptId,
      route: Object.freeze({ provider: this.#host.destination.provider, model: this.#host.destination.model, origin: this.#host.destination.origin, verified: !!this.#binding }),
      targetAlias: target ? `${target.target.appId}`.slice(0, 128) : null,
      expectedPredicates: Object.freeze((plan?.steps ?? []).map((step) => ((step.expectedPostconditions && step.expectedPostconditions.length ? step.expectedPostconditions.join("; ") : step.targetIntent ?? step.stepId) as string).slice(0, 256))),
      budgets: Object.freeze({ maxActions: this.#host.config.maxActionsPerSession, planTimeCeilingMs: plan?.timeCeilingMs ?? null, cooldownRemainingMs: Math.max(0, this.#cooldownUntil - this.#now()) }),
      actionReceipts: Object.freeze(this.#receipts.map((receipt) => Object.freeze({ receiptId: receipt.receiptId, effect: receipt.effect, operation: receipt.operation, status: receipt.status, code: receipt.code, stepId: receipt.stepId, ...(receipt.mode ? { mode: receipt.mode } : {}) }))),
      postconditions: Object.freeze([...this.#postconditions.values()]),
      finalState: Object.freeze({
        phase: this.#phase, planStatus: this.#progress?.status ?? "none",
        goalOutcome: !plan ? "unknown" : this.#progress?.status === "completed" ? (this.#deliveredStepCount > 0 ? "partial" : "verified") : this.#progress?.status === "failed" ? "failed" : "unknown",
        goalVerified, completedSteps: this.#progress?.completedStepIds.length ?? 0,
        verifiedSteps: this.#verifiedStepCount, deliveredUnverifiedSteps: this.#deliveredStepCount, totalSteps: plan ? plan.steps.length : null,
      }),
      evidenceExpiry: Object.freeze({ approvalExpiresAt: this.#approvalExpiry(), observedAt: this.#now() }),
      cleanup: Object.freeze({ state: this.#cleanup, detail: cleanupDetail(this.#cleanup) }),
      lastOutcome: this.#lastOutcome,
      stopped: this.#phase === "stopped",
    });
  }

  report(): AppPilotStandaloneReport {
    const plan = this.#plan;
    const goalOutcome: "verified" | "partial" | "failed" | "unknown" = !plan ? "unknown"
      : this.#progress?.status === "completed" ? (this.#deliveredStepCount > 0 ? "partial" : "verified")
        : this.#progress?.status === "failed" ? "failed"
          : this.#progress?.status === "cancelled" ? (this.#verifiedStepCount + this.#deliveredStepCount > 0 ? "partial" : "unknown")
            : "unknown";
    const goalDetail = goalOutcome === "verified" ? "every completed step had a host-verified postcondition"
      : goalOutcome === "partial" ? "some steps completed on delivery only; their effects remain unverified"
        : goalOutcome === "failed" ? "the plan failed; delivered effects may still be unverified"
          : plan ? "the plan has not reached a conclusive goal state" : "no sealed plan exists";
    return Object.freeze({
      version: APP_PILOT_STANDALONE_SERVICE_VERSION,
      status: this.#phase,
      plan: plan && this.#progress ? Object.freeze({
        planId: plan.planId, revision: plan.revision, revisionKey: plan.revisionKey, digest: plan.digest,
        status: this.#progress.status, activeStepId: this.#progress.activeStepId,
        completedStepIds: this.#progress.completedStepIds, remainingStepIds: this.#progress.remainingStepIds,
      }) : null,
      approvals: Object.freeze([
        ...(this.#planApproved ? ["plan" as const] : []),
        ...(this.#scopeApproved ? ["scope" as const] : []),
        ...this.#sensitive.keys(),
      ]),
      receipts: Object.freeze([...this.#receipts]),
      postconditions: Object.freeze([...this.#postconditions.values()]),
      postcondition: this.#lastPostcondition,
      goal: Object.freeze({ outcome: goalOutcome, verifiedSteps: this.#verifiedStepCount, deliveredUnverifiedSteps: this.#deliveredStepCount, detail: goalDetail }),
      direct: this.#directRecord(),
      runRecord: this.runRecord(),
      outcome: this.#lastOutcome,
      remainingSteps: Object.freeze(this.#progress?.remainingStepIds ?? []),
    });
  }

  diagnostics(input: AppPilotStandaloneDiagnosticsInput = {}): AppPilotStandaloneDiagnostics {
    const now = this.#now();
    const cooldownActive = now < this.#cooldownUntil;
    const platform = input.platform ?? { os: "unknown", arch: "unknown", supported: false, detail: "no verified platform backend was resolved" };
    const assets = input.assets ?? { present: false, verified: false, helper: null, detail: "no verified native asset bundle was resolved" };
    const route = input.route ?? { provider: this.#host.destination.provider, model: this.#host.destination.model, origin: this.#host.destination.origin, verified: false, detail: "route has not been checked against an activated binding" };
    const journal = input.journal ?? { supplied: false, port: "none" as const, qualified: false, blocker: "JOURNAL_NOT_SUPPLIED", detail: "no execution journal was supplied to this runtime; capture/native input remain blocked" };
    const cleanup = input.cleanup ?? { state: this.#cleanup, detail: cleanupDetail(this.#cleanup) };
    const actionable: string[] = [];
    if (!platform.supported) actionable.push(`platform: ${platform.detail}`);
    if (!assets.verified) actionable.push(`assets: ${assets.detail}`);
    if (!route.verified) actionable.push(`route: ${route.detail}`);
    if (!journal.qualified && journal.blocker !== null) actionable.push(`journal: ${journal.detail}`);
    if (!this.#planApproved || !this.#scopeApproved) actionable.push("approval: propose a plan, then obtain human plan and scope approval");
    if (this.#revisionPending) actionable.push("approval: a material revision is pending; a new human revision approval is required");
    if (cooldownActive) actionable.push(`cooldown: ${this.#cooldownReason}; retry in ${this.#cooldownUntil - now} ms`);
    if (cleanup.state === "uncertain") actionable.push(`cleanup: ${cleanup.detail}`);
    if (actionable.length === 0) actionable.push("no passive blockers detected; no effect is authorized until the human approves an exact plan/scope");
    const expiresAt = this.#binding ? this.#approvalExpiry() : null;
    return Object.freeze({
      version: APP_PILOT_STANDALONE_SERVICE_VERSION,
      status: Object.freeze({ phase: this.#phase, reason: this.#reason, planStatus: this.#progress?.status ?? "none" }),
      platform: Object.freeze({ ...platform }),
      assets: Object.freeze({ ...assets }),
      route: Object.freeze({ ...route }),
      journal: Object.freeze({ ...journal }),
      approval: Object.freeze({ plan: this.#planApproved, scope: this.#scopeApproved, revisionPending: this.#revisionPending, sensitivePending: Object.freeze([...this.#sensitive.keys()]), expiresInMs: expiresAt === null ? null : Math.max(0, expiresAt - now), detail: this.#planApproved && this.#scopeApproved ? "exact human plan/scope approval is active" : "no complete human plan/scope approval" }),
      cooldown: Object.freeze({ active: cooldownActive, until: cooldownActive ? this.#cooldownUntil : null, remainingMs: cooldownActive ? this.#cooldownUntil - now : 0, reason: this.#cooldownReason }),
      cleanup: Object.freeze({ ...cleanup }),
      actionable: Object.freeze(actionable),
    });
  }

  #targetLive(): boolean { return this.#host.targetLive ? this.#host.targetLive() : true; }

  /** Bounded loop refusal: plan/step time ceilings are checked on active effect authorization. */
  #loopCeilingRefusal(): Readonly<{ ok: false; code: string; message: string }> | undefined {
    if (!this.#plan || !this.#progress || this.#progress.status !== "running") return undefined;
    const now = this.#now();
    const endLoop = (code: string, message: string): Readonly<{ ok: false; code: string; message: string }> => {
      const failed = transitionAppPilotPlanStatus(this.#progress!, this.#plan!, "failed", now);
      if (failed.ok) this.#progress = failed.progress;
      this.#phase = "failed";
      this.#reason = message;
      return refusal(code, message);
    };
    if (this.#planStartedAt !== undefined && now - this.#planStartedAt > this.#plan.timeCeilingMs) {
      return endLoop("PLAN_TIME_CEILING_EXCEEDED", "the bounded plan duration expired; the plan failed without replaying any effect");
    }
    const active = this.#plan.steps.find((step) => step.stepId === this.#progress!.activeStepId);
    if (active && this.#startedStepId === active.stepId && this.#stepStartedAt > 0 && now - this.#stepStartedAt > active.timeCeilingMs) {
      return endLoop("PLAN_NO_PROGRESS", "the active step made no progress within its bounded step time ceiling; the plan failed without replaying any effect");
    }
    return undefined;
  }

  #approvalExpiry(): number | null { return this.#approvalExpiresAt ?? null; }

  /** A standing approval past its recorded expiry is no longer authority; clear it once. */
  #approvalLive(): boolean {
    if (this.#approvalExpiresAt === undefined || this.#now() < this.#approvalExpiresAt) return true;
    this.#planApproved = false;
    this.#scopeApproved = false;
    this.#approvalExpiresAt = undefined;
    return false;
  }

  #replacePlan(plan: AppPilotSealedPlan): void {
    this.#approvalEpoch += 1;
    this.#planStartedAt = undefined;
    this.#stepStartedAt = 0;
    this.#startedStepId = undefined;
    this.#authorizedEffectCount = 0;
    this.#plan = plan;
    const created = createAppPilotPlanProgress(plan, this.#now());
    this.#progress = created.ok ? created.progress : undefined;
    this.#phase = "awaiting-approval";
  }

  #checkPlanAgainstHost(plan: AppPilotSealedPlan): Readonly<{ ok: false; code: string; message: string }> | undefined {
    const target = this.#host.target();
    if (!target) return refusal("TARGET_NOT_APPROVED", "no human-approved target/scope exists; the plan cannot bind a model-chosen target");
    if (plan.target.appId !== target.target.appId || plan.target.targetId !== target.target.targetId || plan.target.executableDigest !== target.executableDigest) return refusal("TARGET_OUTSIDE_SCOPE", "the plan target is not the exact human-approved target identity");
    if (plan.destination.provider !== this.#host.destination.provider || plan.destination.model !== this.#host.destination.model || (plan.destination.origin ?? null) !== this.#host.destination.origin) return refusal("DESTINATION_MISMATCH", "the plan destination is not the approved provider/model/origin");
    return undefined;
  }

  #checkEffectInsideStep(input: AppPilotStandaloneEffectProposal): Readonly<{ ok: false; code: string; message: string }> | undefined {
    if (!this.#plan || !this.#progress) return refusal("PLAN_MISSING", "no sealed plan exists");
    const stepId = input.stepId ?? this.#progress.activeStepId;
    if (!stepId || stepId !== this.#progress.activeStepId) return refusal("STEP_NOT_ACTIVE", `active step is ${this.#progress.activeStepId ?? "none"}`);
    const step = this.#plan.steps.find((candidate) => candidate.stepId === stepId);
    if (!step) return refusal("STEP_NOT_ACTIVE", "the named step is not part of the approved plan");
    if (!step.effectCeiling.includes(input.effect)) return refusal("EFFECT_OUTSIDE_STEP", `step ${stepId} does not authorize effect ${input.effect}`);
    if (!step.actionCeiling.includes(input.operation as never)) return refusal("OPERATION_OUTSIDE_STEP", `step ${stepId} does not authorize operation ${input.operation}`);
    if (input.effect === "native-action" && CAPTURE_ACTIONS.has(input.operation)) return refusal("OPERATION_OUTSIDE_STEP", "a capture action cannot be delivered as native input");
    if (input.effect === "capture" && !CAPTURE_ACTIONS.has(input.operation)) return refusal("OPERATION_OUTSIDE_STEP", "a native action cannot be delivered as capture");
    return undefined;
  }

  #buildBinding(target: AppPilotStandaloneTarget): AppPilotStandaloneResult<AppPilotLiveBinding> {
    const proposal = {
      contractVersion: APP_PILOT_CONTRACT_VERSION,
      ownerId: `standalone:${this.#host.identity.taskId}`,
      task: { ...this.#host.identity },
      branchId: this.#host.branchId,
      generation: this.#host.generation,
      config: { ...this.#host.config },
      role: this.#host.role,
      target: { ...target.target },
      destination: { ...this.#host.destination },
    } as const;
    // The shared contract verifies canonical fields and hashes the exact live binding.
    const captured = captureBinding(proposal);
    if (!captured.ok) return captured;
    this.#binding = captured.value;
    this.#scopeDigest = sha256(captured.value.canonical);
    return ok(captured.value);
  }

  #receipt(status: "allowed" | "refused" | "delivered" | "uncertain" | "blocked", code: string, input: AppPilotStandaloneEffectProposal): AppPilotStandaloneResult<AppPilotEffectReceipt> {
    if (!this.#plan || !this.#binding || !this.#scopeDigest) return refusal("PLAN_MISSING", "no activated plan/binding exists");
    if (this.#receipts.length >= APP_PILOT_STANDALONE_MAX_RECEIPTS) return refusal("RECEIPT_LIMIT", "bounded receipt list is full");
    const created = createAppPilotEffectReceipt({
      status, code, effect: input.effect, operation: input.operation,
      plan: this.#plan, binding: this.#binding, scopeDigest: this.#scopeDigest,
      ...(input.stepId ? { stepId: input.stepId } : {}),
      ...(input.exactAction ? { exactAction: input.exactAction } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
    });
    if (!created.ok) return refusal(created.code, created.message);
    this.#receipts.push(created.receipt);
    if (this.#receipts.length > APP_PILOT_STANDALONE_MAX_RECEIPTS) this.#receipts.splice(0, this.#receipts.length - APP_PILOT_STANDALONE_MAX_RECEIPTS);
    return ok(created.receipt);
  }
}

/** Local structural use of the shared verifier so this module keeps one import surface. */
function captureBinding(proposal: unknown): AppPilotStandaloneResult<AppPilotLiveBinding> {
  if (isAppPilotLiveBinding(proposal)) return ok(proposal);
  const captured = captureAppPilotLiveBinding(proposal);
  return captured.ok ? ok(captured.binding) : refusal(captured.code, captured.message);
}

// Keep the shared plan/approval primitives explicit for downstream parity imports.
export { isSealedAppPilotPlan, requiredAppPilotApproval };
