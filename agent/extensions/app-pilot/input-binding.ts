/**
 * Row 12 — bind one proposed native effect to the approved plan step and to the exact
 * target view the model actually saw, then recheck that view immediately before delivery.
 *
 * Everything in this module is pure: no OS, transport, provider, GUI or filesystem access.
 * The view is observation only. A rendered message, label or page text can never change a
 * target, add an operation, modify the plan or supply approval; only the sealed plan, the
 * immutable live binding, the current policy and a fresh one-use human confirmation can.
 */
import { createHash } from "node:crypto";

import {
  authorityInputRefusal,
  isAppPilotLiveBinding,
  isSealedAppPilotPlan,
  type AppPilotApprovalHandle,
  type AppPilotEffect,
  type AppPilotEffectDecision,
  type AppPilotLiveBinding,
  type AppPilotSealedPlan,
} from "./contracts.ts";
import type { HumanInputAction, InputIntent } from "./input.ts";
import type { Rect } from "./observation.ts";

export const APP_PILOT_INPUT_BINDING_VERSION = 1 as const;
/** The model-seen view must be at most this old when the proposal is bound. */
export const APP_PILOT_INPUT_VIEW_MAX_AGE_MS = 5_000;
/**
 * Bounded authorization age for the model-seen view. Human prompts, a model turn and
 * reading back a capture normally take longer than the native frame TTL, so the view
 * keeps a bounded authorization window while the fresh pre-dispatch frame is still
 * required to be at most `APP_PILOT_INPUT_VIEW_MAX_AGE_MS` old.
 */
export const APP_PILOT_INPUT_VIEW_AUTHORIZATION_MAX_AGE_MS = 60_000;
/** A proposal that sits unanswered longer than this is refused as late; it is not replayed. */
export const APP_PILOT_INPUT_PROPOSAL_MAX_AGE_MS = 60_000;
export const APP_PILOT_INPUT_MAX_PAYLOAD_BYTES = 900;

export const APP_PILOT_INPUT_SURFACE_WIN32 = "win32-window" as const;
export const APP_PILOT_INPUT_SURFACES = Object.freeze([APP_PILOT_INPUT_SURFACE_WIN32, "edge-browser"] as const);
export type AppPilotInputSurface = (typeof APP_PILOT_INPUT_SURFACES)[number];

/** The trusted v1 standalone policy for a plain Windows window; never model-supplied. */
export const APP_PILOT_WINDOWS_INPUT_POLICY = Object.freeze({
  allowedSurfaces: Object.freeze(["win32-window"] as AppPilotInputSurface[]),
  browserOrigin: null,
  backend: "windows-native",
  guardian: "windows-cleanup-guardian",
}) satisfies AppPilotInputBindingPolicy;

export type AppPilotInputBindingCode =
  | "INPUT_BINDING_OK"
  | "INPUT_PROPOSAL_INVALID"
  | "INPUT_PROPOSAL_FIELD_UNKNOWN"
  | "OBSERVATION_NOT_AUTHORITY"
  | "PLAN_INVALID"
  | "BINDING_INVALID"
  | "STEP_NOT_ACTIVE"
  | "EFFECT_OUTSIDE_STEP"
  | "OPERATION_OUTSIDE_STEP"
  | "TARGET_OUTSIDE_SCOPE"
  | "VIEW_OUTSIDE_SCOPE"
  | "PAYLOAD_DIGEST_MISMATCH"
  | "STALE_TARGET_VIEW"
  | "REFRESH_REQUIRED"
  | "SURFACE_NOT_APPROVED"
  | "ORIGIN_OUTSIDE_SCOPE"
  | "EDGE_CONTAINMENT_UNPROVEN"
  | "SURFACE_REUSED"
  | "TAB_DRIFT"
  | "FRAME_CHANGED"
  | "FOCUS_DRIFT"
  | "MODAL_STATE_CHANGED"
  | "GEOMETRY_DRIFT"
  | "DPI_DRIFT"
  | "BACKEND_MISMATCH"
  | "GUARDIAN_MISMATCH"
  | "PAYLOAD_RECHECK_MISMATCH"
  | "SENSITIVE_CONFIRMATION_REQUIRED"
  | "SENSITIVE_CONFIRMATION_REFUSED"
  | "POST_DIALOG_RECHECK_FAILED"
  | "PROPOSAL_UNKNOWN"
  | "DUPLICATE_DELIVERY"
  | "LATE_DELIVERY"
  | "UNCERTAIN_DELIVERY_LOCKED"
  | "POSTCONDITION_UNVERIFIED";

/** A refusal never retargets: a stale or drifted view can only be replaced by a fresh observation. */
export type AppPilotInputBindingRefusal = Readonly<{
  ok: false;
  code: AppPilotInputBindingCode;
  message: string;
  requiresFreshObservation: boolean;
  retarget: false;
}>;

const refusal = (code: AppPilotInputBindingCode, message: string, requiresFreshObservation = false): AppPilotInputBindingRefusal =>
  Object.freeze({ ok: false as const, code, message, requiresFreshObservation, retarget: false as const });

const HEX64 = /^[a-f0-9]{64}$/u;
const DECIMAL = /^(0|[1-9][0-9]{0,19})$/u;
const safeText = (value: unknown, max: number): value is string => {
  if (typeof value !== "string" || value.length === 0 || value.length > max) return false;
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
};
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const sameRect = (a: Rect, b: Rect): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

function validRect(value: unknown): value is Rect {
  if (!isRecord(value)) return false;
  const { x, y, width, height } = value;
  return [x, y, width, height].every((number) => typeof number === "number" && Number.isFinite(number)) && (width as number) > 0 && (height as number) > 0;
}

/** The exact target view the model was shown; it carries no authority of any kind. */
export interface AppPilotTargetView {
  readonly viewId: string;
  readonly surface: AppPilotInputSurface;
  /** HWND for a plain window, or the pinned browser tab identity. */
  readonly surfaceId: string;
  /** Immutable lifetime token; a reused handle can never reuse it. */
  readonly surfaceGeneration: string;
  readonly stepId: string;
  readonly frameId: string;
  readonly capturedAt: number;
  readonly appId: string;
  readonly targetId: string;
  readonly processId: number;
  readonly processStartTime: string;
  readonly origin: string | null;
  readonly contentRect: Rect;
  readonly dpiX: number;
  readonly dpiY: number;
  /** `uia` only for a win32 window view minted from non-pixel observation. */
  readonly grounding?: "uia";
  /** Selected host route mode for this view; never an authority claim. */
  readonly mode?: "background-uia" | "foreground-takeover";
  /** False when the UIA snapshot was truncated; pointer actions require a complete view. */
  readonly complete: boolean;
  /** `proven` only from the pinned Edge probe over a verified window lifetime. */
  readonly containment: "proven" | "unproven";
}

/** Current trusted policy for this attempt; never derived from the view or the model. */
export interface AppPilotInputBindingPolicy {
  readonly allowedSurfaces: readonly AppPilotInputSurface[];
  /** Exact dedicated loopback ERP origin required for the Edge surface. */
  readonly browserOrigin: string | null;
  /** Exact backend and guardian identities that must be live at delivery. */
  readonly backend: string;
  readonly guardian: string;
  readonly maxViewAgeMs?: number;
  /** Separate bound for the model-seen view; the native frame keeps `maxViewAgeMs`. */
  readonly maxViewAuthorizationAgeMs?: number;
}

export interface AppPilotInputProposal {
  readonly version: typeof APP_PILOT_INPUT_BINDING_VERSION;
  readonly proposalId: string;
  readonly viewId: string;
  readonly surface: AppPilotInputSurface;
  readonly stepId: string;
  readonly effect: "native-action";
  readonly operation: HumanInputAction;
  readonly payload: string;
  readonly payloadDigest: string;
  readonly exactAction: string;
  readonly proposedAt: number;
  readonly viewCapturedAt: number;
  readonly planRevisionKey: string;
  readonly bindingDigest: string;
  readonly scopeDigest: string;
}

export type AppPilotInputProposalResult = Readonly<{ ok: true; proposal: AppPilotInputProposal }> | AppPilotInputBindingRefusal;

export interface AppPilotInputBindRequest {
  readonly plan: AppPilotSealedPlan;
  readonly binding: AppPilotLiveBinding;
  readonly scopeDigest: string;
  /** The host-owned active step of the approved plan. */
  readonly activeStepId: string;
  readonly view: AppPilotTargetView;
  readonly intent: InputIntent;
  /** Canonical bounded native payload produced by the platform layer. */
  readonly payload: string;
  readonly policy: AppPilotInputBindingPolicy;
  readonly now: number;
  /** Test/host-owned proposal identity; never accepted from model text. */
  readonly proposalId?: string;
}

const PROPOSAL_REQUEST_KEYS = new Set(["plan", "binding", "scopeDigest", "activeStepId", "view", "intent", "payload", "policy", "now", "proposalId"]);
const VIEW_KEYS = new Set(["viewId", "surface", "surfaceId", "surfaceGeneration", "stepId", "frameId", "capturedAt", "appId", "targetId", "processId", "processStartTime", "origin", "contentRect", "dpiX", "dpiY", "containment", "grounding", "complete", "mode"]);
const POLICY_KEYS = new Set(["allowedSurfaces", "browserOrigin", "backend", "guardian", "maxViewAgeMs", "maxViewAuthorizationAgeMs"]);

const digestOf = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

/** The exact one-use input confirmation string for a proposal: step + payload digest, nothing else. */
export function inputExactAction(proposal: Pick<AppPilotInputProposal, "planRevisionKey" | "stepId" | "payloadDigest">): string {
  return `native-input ${proposal.planRevisionKey} ${proposal.stepId} sha256:${proposal.payloadDigest}`;
}

function validatePolicy(policy: unknown): AppPilotInputBindingRefusal | undefined {
  if (!isRecord(policy) || Object.keys(policy).some((key) => !POLICY_KEYS.has(key))) return refusal("INPUT_PROPOSAL_INVALID", "input policy has an unsupported shape");
  const surfaces = policy.allowedSurfaces;
  if (!Array.isArray(surfaces) || surfaces.length < 1 || surfaces.length > APP_PILOT_INPUT_SURFACES.length || surfaces.some((surface) => !(APP_PILOT_INPUT_SURFACES as readonly string[]).includes(surface as string)) || new Set(surfaces).size !== surfaces.length) return refusal("SURFACE_NOT_APPROVED", "input policy must name approved surfaces exactly once");
  if (surfaces.includes("edge-browser") && typeof policy.browserOrigin !== "string") return refusal("ORIGIN_OUTSIDE_SCOPE", "the Edge surface requires an exact approved loopback origin");
  if (!safeText(policy.backend, 128) || !safeText(policy.guardian, 128)) return refusal("INPUT_PROPOSAL_INVALID", "input policy requires exact backend and guardian identities");
  const maxViewAgeMs = policy.maxViewAgeMs;
  if (maxViewAgeMs !== undefined && (!Number.isSafeInteger(maxViewAgeMs) || (maxViewAgeMs as number) < 1 || (maxViewAgeMs as number) > APP_PILOT_INPUT_VIEW_MAX_AGE_MS)) return refusal("INPUT_PROPOSAL_INVALID", "input policy view age is out of range");
  const maxViewAuthorizationAgeMs = policy.maxViewAuthorizationAgeMs;
  if (maxViewAuthorizationAgeMs !== undefined && (!Number.isSafeInteger(maxViewAuthorizationAgeMs) || (maxViewAuthorizationAgeMs as number) < 1 || (maxViewAuthorizationAgeMs as number) > APP_PILOT_INPUT_VIEW_AUTHORIZATION_MAX_AGE_MS)) return refusal("INPUT_PROPOSAL_INVALID", "input policy view authorization age is out of range");
  return undefined;
}

function validateView(view: unknown): AppPilotInputBindingRefusal | undefined {
  if (!isRecord(view) || Object.keys(view).some((key) => !VIEW_KEYS.has(key))) return refusal("VIEW_OUTSIDE_SCOPE", "target view has an unsupported shape");
  if (!safeText(view.viewId, 128) || !safeText(view.surfaceId, 128) || !safeText(view.surfaceGeneration, 128) || !safeText(view.stepId, 64) || !safeText(view.frameId, 256)) return refusal("VIEW_OUTSIDE_SCOPE", "target view requires bounded identity and frame fields");
  if (!(APP_PILOT_INPUT_SURFACES as readonly string[]).includes(view.surface as string)) return refusal("SURFACE_NOT_APPROVED", "target view names an unsupported surface");
  if (!safeText(view.appId, 128) || !safeText(view.targetId, 128) || !Number.isSafeInteger(view.processId) || (view.processId as number) <= 0 || typeof view.processStartTime !== "string" || !DECIMAL.test(view.processStartTime) || BigInt(view.processStartTime) <= 0n) return refusal("VIEW_OUTSIDE_SCOPE", "target view requires a process lifetime identity");
  if (!Number.isSafeInteger(view.capturedAt) || (view.capturedAt as number) < 0 || !validRect(view.contentRect)) return refusal("VIEW_OUTSIDE_SCOPE", "target view requires a bounded capture time and content rectangle");
  if (typeof view.dpiX !== "number" || typeof view.dpiY !== "number" || !Number.isFinite(view.dpiX) || !Number.isFinite(view.dpiY) || view.dpiX < 48 || view.dpiX > 960 || view.dpiY < 48 || view.dpiY > 960) return refusal("VIEW_OUTSIDE_SCOPE", "target view requires bounded DPI");
  if (view.origin !== null && typeof view.origin !== "string") return refusal("ORIGIN_OUTSIDE_SCOPE", "target view origin must be an exact origin or null");
  if (view.containment !== "proven" && view.containment !== "unproven") return refusal("VIEW_OUTSIDE_SCOPE", "target view must declare its containment proof state");
  if (typeof view.complete !== "boolean") return refusal("VIEW_OUTSIDE_SCOPE", "target view must declare whether its snapshot is complete");
  if (view.grounding !== undefined && (view.grounding !== "uia" || view.surface !== "win32-window")) return refusal("VIEW_OUTSIDE_SCOPE", "uia grounding is valid only for a win32-window view");
  if (view.mode !== undefined && view.mode !== "background-uia" && view.mode !== "foreground-takeover") return refusal("VIEW_OUTSIDE_SCOPE", "target view mode must be the exact selected route mode");
  return undefined;
}

export function validateInputIntent(intent: unknown): AppPilotInputBindingRefusal | undefined {
  if (!isRecord(intent) || typeof intent.action !== "string") return refusal("INPUT_PROPOSAL_INVALID", "input intent requires a bounded action");
  if (intent.action === "setText") return refusal("INPUT_PROPOSAL_INVALID", "setText is handled by the target-addressed local semantic path, not the native input binding");
  if (!["focus", "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord", "wait", "close", "detach"].includes(intent.action)) {
    return refusal("INPUT_PROPOSAL_INVALID", "node-addressed semantic actions are handled by the local semantic path, not the native input binding");
  }
  const extra = Object.keys(intent).find((key) => !["action", "point", "end", "text", "chord", "amount", "waitMs"].includes(key));
  if (extra) return refusal("INPUT_PROPOSAL_FIELD_UNKNOWN", `unsupported input field: ${extra}`);
  return undefined;
}

/**
 * Freeze a proposal only when it matches the sealed plan step, the immutable target/scope,
 * the current policy and the fresh model-seen view. A stale view demands a new observation;
 * it is never silently retargeted to whatever window is current now.
 */
export function bindInputToApprovedStep(raw: AppPilotInputBindRequest): AppPilotInputProposalResult {
  // Observation material in any authority input is refused before field validation, so a
  // hostile rendered message can never be carried into a binding.
  const observation = authorityInputRefusal(raw);
  if (observation) return refusal("OBSERVATION_NOT_AUTHORITY", "rendered text, labels and target data are observations, never input authority");
  if (!isRecord(raw)) return refusal("INPUT_PROPOSAL_INVALID", "input binding request must be an object");
  const unknown = Object.keys(raw).find((key) => !PROPOSAL_REQUEST_KEYS.has(key));
  if (unknown) return refusal("INPUT_PROPOSAL_FIELD_UNKNOWN", `unsupported binding request field: ${unknown}`);
  if (!isSealedAppPilotPlan(raw.plan)) return refusal("PLAN_INVALID", "input binding requires a verified sealed plan");
  if (!isAppPilotLiveBinding(raw.binding)) return refusal("BINDING_INVALID", "input binding requires a verified live binding");
  if (typeof raw.scopeDigest !== "string" || !HEX64.test(raw.scopeDigest)) return refusal("INPUT_PROPOSAL_INVALID", "input binding requires a SHA-256 scope digest");
  if (!safeText(raw.payload, APP_PILOT_INPUT_MAX_PAYLOAD_BYTES) || Buffer.byteLength(raw.payload, "utf8") > APP_PILOT_INPUT_MAX_PAYLOAD_BYTES) return refusal("INPUT_PROPOSAL_INVALID", "input payload must be bounded canonical text");
  if (!Number.isSafeInteger(raw.now) || raw.now < 0) return refusal("INPUT_PROPOSAL_INVALID", "input binding requires a non-negative observation time");
  const intentError = validateInputIntent(raw.intent);
  if (intentError) return intentError;
  const viewError = validateView(raw.view);
  if (viewError) return viewError;
  const policyError = validatePolicy(raw.policy);
  if (policyError) return policyError;

  const step = raw.plan.steps.find((candidate) => candidate.stepId === raw.activeStepId);
  if (!step) return refusal("STEP_NOT_ACTIVE", "the requested step is not part of the approved plan");
  if (raw.view.stepId !== step.stepId) return refusal("STEP_NOT_ACTIVE", "the model-seen view belongs to a different plan step");
  if (!step.effectCeiling.includes("native-action")) return refusal("EFFECT_OUTSIDE_STEP", "the approved step does not allow a native action");
  const operation = raw.intent.action as HumanInputAction;
  if (!step.actionCeiling.includes(operation)) return refusal("OPERATION_OUTSIDE_STEP", `the approved step does not allow ${operation}`);

  // The immutable binding target is the only target this attempt can touch.
  if (raw.view.appId !== raw.binding.target.appId || raw.view.targetId !== raw.binding.target.targetId || raw.view.processId !== raw.binding.target.processId || raw.view.processStartTime !== raw.binding.target.processStartTime) {
    return refusal("TARGET_OUTSIDE_SCOPE", "the model-seen target is outside the immutable approved target");
  }
  if (!raw.policy.allowedSurfaces.includes(raw.view.surface)) return refusal("SURFACE_NOT_APPROVED", `surface ${raw.view.surface} is not approved by current policy`);
  if (raw.view.surface === "edge-browser") {
    if (raw.view.containment !== "proven") return refusal("EDGE_CONTAINMENT_UNPROVEN", "the Edge target view has no proven containment");
    if (!raw.view.origin || raw.view.origin !== raw.policy.browserOrigin) return refusal("ORIGIN_OUTSIDE_SCOPE", "the Edge target view origin is not the approved loopback ERP origin");
  }

  const maxAge = raw.policy.maxViewAuthorizationAgeMs ?? APP_PILOT_INPUT_VIEW_AUTHORIZATION_MAX_AGE_MS;
  const age = raw.now - raw.view.capturedAt;
  if (!Number.isFinite(age) || age < 0 || age > maxAge) return refusal("STALE_TARGET_VIEW", "the model-seen view is stale; take a fresh observation and bind again", true);

  const payloadDigest = digestOf(raw.payload);
  const planRevisionKey = raw.plan.revisionKey;
  const exactAction = inputExactAction({ planRevisionKey, stepId: step.stepId, payloadDigest });
  if (exactAction.length > 256) return refusal("INPUT_PROPOSAL_INVALID", "the exact confirmation string exceeds its bound");
  const proposalId = raw.proposalId ?? `ib_${payloadDigest.slice(0, 32)}`;
  if (!safeText(proposalId, 128)) return refusal("INPUT_PROPOSAL_INVALID", "proposal id must be bounded opaque text");

  const proposal: AppPilotInputProposal = Object.freeze({
    version: APP_PILOT_INPUT_BINDING_VERSION,
    proposalId,
    viewId: raw.view.viewId,
    surface: raw.view.surface,
    stepId: step.stepId,
    effect: "native-action" as const,
    operation,
    payload: raw.payload,
    payloadDigest,
    exactAction,
    proposedAt: raw.now,
    viewCapturedAt: raw.view.capturedAt,
    planRevisionKey,
    bindingDigest: raw.binding.digest,
    scopeDigest: raw.scopeDigest,
  });
  return Object.freeze({ ok: true as const, proposal });
}

/** The fresh read taken after the human dialog and immediately before delivery. */
export interface AppPilotInputDeliveryProbe {
  readonly observedAt: number;
  readonly surface: AppPilotInputSurface;
  readonly surfaceId: string;
  readonly surfaceGeneration: string;
  readonly tabId: string | null;
  readonly frameId: string;
  readonly frameCapturedAt: number;
  readonly targetId: string;
  readonly processId: number;
  readonly processStartTime: string;
  readonly origin: string | null;
  readonly contentRect: Rect;
  readonly dpiX: number;
  readonly dpiY: number;
  readonly foreground: boolean;
  readonly modal: "none" | "approved-target" | "unapproved" | "unknown";
  readonly backend: string;
  readonly guardian: string;
  readonly containment: "proven" | "unproven";
  readonly payloadDigest: string;
}

export interface AppPilotInputRecheckExpectation {
  readonly view: AppPilotTargetView;
  readonly operation: HumanInputAction;
  readonly policy: AppPilotInputBindingPolicy;
  readonly payloadDigest: string;
  readonly now: number;
}

/**
 * Immediate pre-delivery recheck. Every check is exact; a mismatch refuses and asks for a
 * fresh observation. Nothing here can substitute a different target ("no hidden retargeting").
 */
export function recheckInputDelivery(probe: unknown, expected: AppPilotInputRecheckExpectation): AppPilotInputBindingRefusal | undefined {
  if (!isRecord(probe)) return refusal("POST_DIALOG_RECHECK_FAILED", "a fresh observation is required before delivery", true);
  // SAFETY: the caller-supplied probe is the trusted host observation port's own typed value;
  // every field that influences the decision is compared exactly below, and a missing or
  // non-matching field can only refuse, never authorize. The cast adds no authority.
  const p = probe as unknown as AppPilotInputDeliveryProbe;
  if (p.surface !== expected.view.surface) return refusal("SURFACE_REUSED", "the delivery surface changed after the proposal", true);
  if (p.surfaceId !== expected.view.surfaceId) return refusal("SURFACE_REUSED", "the delivery surface handle was reused for another window/tab", true);
  if (p.surfaceGeneration !== expected.view.surfaceGeneration) return refusal("SURFACE_REUSED", "the delivery surface lifetime changed after the proposal", true);
  if (p.targetId !== expected.view.targetId || p.processId !== expected.view.processId || p.processStartTime !== expected.view.processStartTime) return refusal("TARGET_OUTSIDE_SCOPE", "the observed target is no longer the approved target", true);
  if (p.surface === "edge-browser" && p.tabId !== null && p.tabId !== expected.view.surfaceId) return refusal("TAB_DRIFT", "the observed browser tab changed after the proposal", true);
  if ((p.origin ?? null) !== (expected.view.origin ?? null)) return refusal("ORIGIN_OUTSIDE_SCOPE", "the observed origin changed after the proposal", true);
  if (p.surface === "edge-browser" && expected.policy.browserOrigin !== null && p.origin !== expected.policy.browserOrigin) return refusal("ORIGIN_OUTSIDE_SCOPE", "the observed origin is not the approved loopback ERP origin", true);
  if (p.surface === "edge-browser" && (p.containment !== "proven" || expected.view.containment !== "proven")) return refusal("EDGE_CONTAINMENT_UNPROVEN", "the Edge containment proof is absent at delivery", true);
  if (p.modal !== "none" && p.modal !== "approved-target") return refusal("MODAL_STATE_CHANGED", "an unapproved or unknown modal is present at delivery");
  if (!p.foreground && expected.operation !== "focus" && expected.operation !== "detach") return refusal("FOCUS_DRIFT", "the approved target lost foreground focus before delivery");
  if (!validRect(p.contentRect) || !sameRect(p.contentRect, expected.view.contentRect)) return refusal("GEOMETRY_DRIFT", "the target content rectangle changed after the proposal", true);
  if (p.dpiX !== expected.view.dpiX || p.dpiY !== expected.view.dpiY) return refusal("DPI_DRIFT", "the target DPI changed after the proposal", true);
  if (p.backend !== expected.policy.backend) return refusal("BACKEND_MISMATCH", "the delivery backend is not the approved backend");
  if (p.guardian !== expected.policy.guardian) return refusal("GUARDIAN_MISMATCH", "the cleanup guardian binding changed before delivery");
  if (p.payloadDigest !== expected.payloadDigest) return refusal("PAYLOAD_RECHECK_MISMATCH", "the payload read back at the delivery boundary differs from the approved payload");
  if (!(expected.view.surface === "win32-window" && expected.view.grounding === "uia") && p.frameId !== expected.view.frameId) return refusal("FRAME_CHANGED", "the target frame changed after the proposal", true);
  const age = expected.now - p.frameCapturedAt;
  const maxAge = expected.policy.maxViewAgeMs ?? APP_PILOT_INPUT_VIEW_MAX_AGE_MS;
  if (!Number.isFinite(age) || age < 0 || age > maxAge || p.frameCapturedAt > p.observedAt) return refusal("STALE_TARGET_VIEW", "the delivery frame is stale; take a fresh observation", true);
  return undefined;
}

export type AppPilotNativeDelivery = "not-delivered" | "no-input" | "delivered" | "uncertain";
export type AppPilotPostconditionState = "verified" | "failed" | "unverified" | "not-applicable";

export interface AppPilotInputDeliveryOutcome {
  readonly ok: boolean;
  readonly code: AppPilotInputBindingCode | string;
  readonly delivery: AppPilotNativeDelivery;
  /** The native receipt alone; it never implies a satisfied postcondition. */
  readonly nativeReceiptVerified: boolean;
  /** Independently evaluated; never inferred from, or conflated with, the native receipt. */
  readonly postcondition: AppPilotPostconditionState;
  readonly requiresFreshObservation: boolean;
  readonly retarget: false;
  readonly planStepAdvanced: false;
}

export interface AppPilotInputDeliveryPorts {
  /** Consume the exact one-use input confirmation issued after the proposal. */
  consume(handle: AppPilotApprovalHandle | undefined, request: Readonly<{ effect: AppPilotEffect; operation: string; exactAction: string; plan: AppPilotSealedPlan; binding: AppPilotLiveBinding; scopeDigest: string }>): AppPilotEffectDecision;
  /** A fresh observation taken after the dialog, immediately before delivery. */
  observe(): Promise<AppPilotInputDeliveryProbe> | AppPilotInputDeliveryProbe;
  /** Dispatch the already-approved canonical payload exactly once. */
  dispatch(proposal: AppPilotInputProposal): Promise<Readonly<{ delivery: AppPilotNativeDelivery; code: string }>>;
  /** Independent postcondition check, owned by the host and never derived from the receipt. */
  postcondition?(proposal: AppPilotInputProposal, receipt: Readonly<{ delivery: AppPilotNativeDelivery; code: string }>): Promise<Readonly<{ met: boolean; code: string }>> | Readonly<{ met: boolean; code: string }>;
}

/**
 * One attempt-scoped input binding. It is single-use per proposal: the exact sensitive
 * confirmation is consumed at the delivery boundary, the post-dialog view is rechecked,
 * and a duplicate, late or uncertain outcome can never be replayed.
 */
export class AppPilotInputBinding {
  readonly #plan: AppPilotSealedPlan;
  readonly #binding: AppPilotLiveBinding;
  readonly #scopeDigest: string;
  readonly #policy: AppPilotInputBindingPolicy;
  readonly #view: AppPilotTargetView;
  readonly #maxProposalAgeMs: number;
  readonly #inFlight = new Set<string>();
  readonly #settled = new Map<string, AppPilotInputDeliveryOutcome>();

  constructor(input: Readonly<{ plan: AppPilotSealedPlan; binding: AppPilotLiveBinding; scopeDigest: string; policy: AppPilotInputBindingPolicy; view: AppPilotTargetView; maxProposalAgeMs?: number }>) {
    if (!isSealedAppPilotPlan(input.plan)) throw new TypeError("input binding requires a verified sealed plan");
    if (!isAppPilotLiveBinding(input.binding)) throw new TypeError("input binding requires a verified live binding");
    if (typeof input.scopeDigest !== "string" || !HEX64.test(input.scopeDigest)) throw new TypeError("input binding requires a SHA-256 scope digest");
    const policyError = validatePolicy(input.policy);
    if (policyError) throw new TypeError(`input binding policy refused: ${policyError.code}`);
    const viewError = validateView(input.view);
    if (viewError) throw new TypeError(`input binding view refused: ${viewError.code}`);
    const maxProposalAgeMs = input.maxProposalAgeMs ?? APP_PILOT_INPUT_PROPOSAL_MAX_AGE_MS;
    if (!Number.isSafeInteger(maxProposalAgeMs) || maxProposalAgeMs < 1 || maxProposalAgeMs > 5 * 60_000) throw new TypeError("input binding proposal age is out of range");
    this.#plan = input.plan;
    this.#binding = input.binding;
    this.#scopeDigest = input.scopeDigest;
    this.#policy = Object.freeze({ ...input.policy, allowedSurfaces: Object.freeze([...input.policy.allowedSurfaces]) });
    this.#view = Object.freeze({ ...input.view, contentRect: Object.freeze({ ...input.view.contentRect }) });
    this.#maxProposalAgeMs = maxProposalAgeMs;
  }

  get policy(): AppPilotInputBindingPolicy { return this.#policy; }
  get view(): AppPilotTargetView { return this.#view; }

  /** The only filter built into the model-facing text: a proposal never carries authority. */
  propose(intent: InputIntent, payload: string, now = Date.now(), proposalId?: string): AppPilotInputProposalResult {
    const bound = bindInputToApprovedStep({
      plan: this.#plan,
      binding: this.#binding,
      scopeDigest: this.#scopeDigest,
      activeStepId: this.#view.stepId,
      view: this.#view,
      intent,
      payload,
      policy: this.#policy,
      now,
      ...(proposalId ? { proposalId } : {}),
    });
    if (bound.ok && (bound.proposal.planRevisionKey !== this.#plan.revisionKey || bound.proposal.bindingDigest !== this.#binding.digest || bound.proposal.scopeDigest !== this.#scopeDigest)) {
      return refusal("INPUT_PROPOSAL_INVALID", "proposal does not match this attempt's plan/binding/scope");
    }
    return bound;
  }

  /**
   * Consume the exact one-use confirmation, then recheck a fresh observation and dispatch
   * exactly once. Delivery, native receipt and postcondition are reported separately.
   */
  async deliver(handle: AppPilotApprovalHandle | undefined, proposal: AppPilotInputProposal, ports: AppPilotInputDeliveryPorts, now = Date.now()): Promise<AppPilotInputDeliveryOutcome> {
    const settled = this.#settled.get(proposal.proposalId);
    if (settled) {
      // A duplicate, late or uncertain result is never turned into a second native effect.
      return Object.freeze({ ...settled, ok: false, code: settled.delivery === "uncertain" ? "UNCERTAIN_DELIVERY_LOCKED" : "DUPLICATE_DELIVERY" });
    }
    if (this.#inFlight.has(proposal.proposalId)) return this.#outcome(false, "DUPLICATE_DELIVERY", "not-delivered");
    if (proposal.version !== APP_PILOT_INPUT_BINDING_VERSION || proposal.planRevisionKey !== this.#plan.revisionKey || proposal.bindingDigest !== this.#binding.digest || proposal.scopeDigest !== this.#scopeDigest || proposal.stepId !== this.#view.stepId || proposal.viewId !== this.#view.viewId) {
      return this.#outcome(false, "PROPOSAL_UNKNOWN", "not-delivered");
    }
    if (!Number.isSafeInteger(now) || now - proposal.proposedAt < 0 || now - proposal.proposedAt > this.#maxProposalAgeMs) {
      return this.#outcome(false, "LATE_DELIVERY", "not-delivered", false, "unverified");
    }
    if (!proposal.exactAction || proposal.exactAction !== inputExactAction(proposal)) return this.#outcome(false, "SENSITIVE_CONFIRMATION_REQUIRED", "not-delivered");
    // The proposal's own bytes must still hash to the digest that the exact confirmation names;
    // a tampered payload can never ride an approved digest into the native channel.
    if (digestOf(proposal.payload) !== proposal.payloadDigest) return this.#outcome(false, "PAYLOAD_DIGEST_MISMATCH", "not-delivered");

    // The confirmation is issued after the proposal and is spent at this boundary; a later
    // recheck failure (or any refusal below) therefore cannot be retried with the same handle.
    const decision = ports.consume(handle, { effect: "native-action", operation: proposal.operation, exactAction: proposal.exactAction, plan: this.#plan, binding: this.#binding, scopeDigest: this.#scopeDigest });
    if (!decision.allowed) {
      const outcome = this.#outcome(false, decision.reason === "NO_HUMAN_APPROVAL" ? "SENSITIVE_CONFIRMATION_REQUIRED" : "SENSITIVE_CONFIRMATION_REFUSED", "not-delivered");
      this.#settled.set(proposal.proposalId, outcome);
      return outcome;
    }

    this.#inFlight.add(proposal.proposalId);
    let probe: AppPilotInputDeliveryProbe;
    try {
      probe = await ports.observe();
    } catch {
      this.#inFlight.delete(proposal.proposalId);
      const outcome = this.#outcome(false, "POST_DIALOG_RECHECK_FAILED", "not-delivered", true);
      this.#settled.set(proposal.proposalId, outcome);
      return outcome;
    }
    const recheck = recheckInputDelivery(probe, { view: this.#view, operation: proposal.operation, policy: this.#policy, payloadDigest: proposal.payloadDigest, now });
    if (recheck) {
      this.#inFlight.delete(proposal.proposalId);
      const outcome = this.#outcome(false, recheck.code, "not-delivered", recheck.requiresFreshObservation);
      this.#settled.set(proposal.proposalId, outcome);
      return outcome;
    }

    let receipt: Readonly<{ delivery: AppPilotNativeDelivery; code: string }>;
    try {
      receipt = await ports.dispatch(proposal);
    } catch {
      this.#inFlight.delete(proposal.proposalId);
      const outcome = this.#outcome(false, "NATIVE_INPUT_UNCERTAIN", "uncertain");
      this.#settled.set(proposal.proposalId, outcome);
      return outcome;
    }
    this.#inFlight.delete(proposal.proposalId);

    if (receipt.delivery === "not-delivered") {
      const outcome = this.#outcome(false, receipt.code, "not-delivered");
      this.#settled.set(proposal.proposalId, outcome);
      return outcome;
    }
    if (receipt.delivery === "uncertain") {
      const outcome = this.#outcome(false, receipt.code, "uncertain");
      this.#settled.set(proposal.proposalId, outcome);
      return outcome;
    }
    if (receipt.delivery === "no-input") {
      // A known pre-effect no-input result is not a postcondition failure and must not advance a step.
      const outcome = this.#outcome(false, receipt.code, "no-input", false, "not-applicable");
      this.#settled.set(proposal.proposalId, outcome);
      return outcome;
    }

    // Delivered: the native receipt is its own fact. The postcondition is evaluated separately by
    // the host observer and never inferred from the receipt; a missing check stays unverified.
    let postcondition: AppPilotPostconditionState = "unverified";
    let code: AppPilotInputBindingCode | string = receipt.code;
    if (ports.postcondition) {
      try {
        const checked = await ports.postcondition(proposal, receipt);
        postcondition = checked.met ? "verified" : "failed";
        if (!checked.met) code = "POSTCONDITION_UNVERIFIED";
      } catch {
        postcondition = "unverified";
        code = "POSTCONDITION_UNVERIFIED";
      }
    }
    const outcome = this.#outcome(postcondition === "verified", code, "delivered", false, postcondition, true);
    this.#settled.set(proposal.proposalId, outcome);
    return outcome;
  }

  #outcome(ok: boolean, code: AppPilotInputBindingCode | string, delivery: AppPilotNativeDelivery, requiresFreshObservation = false, postcondition: AppPilotPostconditionState = "not-applicable", nativeReceiptVerified = false): AppPilotInputDeliveryOutcome {
    return Object.freeze({ ok, code, delivery, nativeReceiptVerified, postcondition, requiresFreshObservation, retarget: false as const, planStepAdvanced: false as const });
  }
}
