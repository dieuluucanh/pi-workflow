/**
 * Workflow Extension — host-owned human decision contract, presentation,
 * reply routing and single-use authorization.
 *
 * This module is deliberately separate from commit authorization, plan
 * approval, native review, the model-facing questionnaire and Shell Guarantee
 * resets. It never applies an effect itself: the caller consumes a single-use
 * authorization token and reconciles uncertain dispatch outcomes. A display
 * record never carries executable authority.
 */
import { createHash } from "node:crypto";
import {
  CLARIFICATION_FREEFORM_LABEL,
  presentClarification,
  type ClarificationAnswer,
  type ClarificationOutcome,
  type ClarificationPresenterOptions,
} from "./clarification-presenter.ts";
import {
  sanitizeRecoveryText,
} from "./recovery-state.ts";

export const DECISION_ACTIONS = [
  "review",
  "edit",
  "approve",
  "local-only",
  "defer",
  "decline",
] as const;
export type DecisionAction = (typeof DECISION_ACTIONS)[number];

export const PENDING_DECISION_ENTRY_TYPE = "workflow-pending-decision";
export const PENDING_DECISION_VERSION = 1;
export const MAX_DECISION_TEXT_CHARS = 4000;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{6,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/i,
  /\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bghp_[A-Za-z0-9]{10,}\b/,
  /\bAKIA[0-9A-Z]{12,}\b/,
];

export function looksLikeSecret(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return SECRET_PATTERNS.some((pattern) => pattern.test(value));
}

function hasControlChars(value: string): boolean {
  return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
}

function boundedString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.length > max || hasControlChars(value)) return null;
  return trimmed;
}

// ── Request contract ─────────────────────────────────────────────────

export interface DecisionField {
  name: string;
  label: string;
  required: boolean;
  secret: boolean;
  choices?: string[];
}

export interface DecisionRequest {
  schemaVersion?: 1;
  /** Opaque identifier, e.g. R22. Never reused for a different scope. */
  id: string;
  scopeDigest: string;
  affectedWork: string;
  verifiedFacts: string[];
  outstandingFields: DecisionField[];
  allowedActions: DecisionAction[];
  recommendation: { action: DecisionAction; reason: string };
  effectOfApproval: string;
  denialPath: string;
  expiry: { kind: string; at?: number | null };
  /** Material settings rechecked before any privileged action. */
  material?: Record<string, string | number | boolean | null>;
}

export interface ValidatedDecisionRequest {
  schemaVersion: 1;
  id: string;
  scopeDigest: string;
  affectedWork: string;
  verifiedFacts: string[];
  outstandingFields: DecisionField[];
  allowedActions: DecisionAction[];
  recommendation: { action: DecisionAction; reason: string };
  effectOfApproval: string;
  denialPath: string;
  expiry: { kind: string; at: number | null };
  material: Record<string, string | number | boolean | null>;
}

export interface PauseFallback {
  reason: string;
  nextAction: string;
  correctionPath: string;
  request: null;
  legacy: true;
}

export type RequestValidation =
  | { ok: true; value: ValidatedDecisionRequest }
  | { ok: false; reason: string; fallback: PauseFallback };

const FIELD_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

function fallbackPause(reason: string, original?: unknown): PauseFallback {
  let sanitizedReason = sanitizeRecoveryText(reason, 220);
  void original;
  return {
    reason: sanitizedReason,
    nextAction:
      "A structured pause request was not accepted. Continue waiting for the user instead of repeating the action. Provide a request object with id, scopeDigest, affectedWork, verifiedFacts, outstandingFields, allowedActions, recommendation, effectOfApproval, denialPath and expiry, or record a plain pause reason.",
    correctionPath:
      "Correct the request fields and re-pause; do not include secret values or oversized transcripts.",
    request: null,
    legacy: true,
  };
}

export function validateDecisionRequest(input: unknown): RequestValidation {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: "request must be an object", fallback: fallbackPause("request must be an object") };
  }
  const raw = input as Record<string, unknown>;
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
    return { ok: false, reason: "unsupported request schemaVersion", fallback: fallbackPause("unsupported request schemaVersion") };
  }
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!REQUEST_ID_RE.test(id)) {
    return { ok: false, reason: "request id is missing or malformed", fallback: fallbackPause("request id is missing or malformed") };
  }
  const scopeDigest = typeof raw.scopeDigest === "string" ? raw.scopeDigest.trim() : "";
  if (!scopeDigest || scopeDigest.length > 128 || hasControlChars(scopeDigest)) {
    return { ok: false, reason: "scopeDigest is missing or malformed", fallback: fallbackPause("scopeDigest is missing or malformed") };
  }
  if (looksLikeSecret(scopeDigest)) {
    return { ok: false, reason: "scopeDigest looks like a secret", fallback: fallbackPause("request withheld: secret-like text") };
  }
  const affectedWork = boundedString(raw.affectedWork, 300);
  if (!affectedWork || looksLikeSecret(affectedWork)) {
    return { ok: false, reason: "affectedWork is missing or invalid", fallback: fallbackPause("affectedWork is missing or invalid") };
  }
  if (!Array.isArray(raw.verifiedFacts) || raw.verifiedFacts.length > 12) {
    return { ok: false, reason: "verifiedFacts must be a bounded array", fallback: fallbackPause("verifiedFacts must be a bounded array") };
  }
  const verifiedFacts: string[] = [];
  for (const fact of raw.verifiedFacts) {
    const value = boundedString(fact, 240);
    if (!value || looksLikeSecret(value)) {
      return { ok: false, reason: "verifiedFacts contains invalid or secret-like text", fallback: fallbackPause("request withheld: invalid verified fact") };
    }
    verifiedFacts.push(value);
  }
  if (!Array.isArray(raw.outstandingFields) || raw.outstandingFields.length > 12) {
    return { ok: false, reason: "outstandingFields must be a bounded array", fallback: fallbackPause("outstandingFields must be a bounded array") };
  }
  const names = new Set<string>();
  const outstandingFields: DecisionField[] = [];
  for (const field of raw.outstandingFields) {
    if (!field || typeof field !== "object") {
      return { ok: false, reason: "outstanding field must be an object", fallback: fallbackPause("outstanding field must be an object") };
    }
    const item = field as Record<string, unknown>;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!FIELD_NAME_RE.test(name) || names.has(name)) {
      return { ok: false, reason: "outstanding field name is invalid or duplicated", fallback: fallbackPause("outstanding field name is invalid or duplicated") };
    }
    const label = boundedString(item.label, 120);
    if (!label || looksLikeSecret(label)) {
      return { ok: false, reason: "outstanding field label is invalid", fallback: fallbackPause("outstanding field label is invalid") };
    }
    if (item.secret === true) {
      return { ok: false, reason: "secret fields cannot be collected through a decision", fallback: fallbackPause("secret fields must be configured outside chat") };
    }
    let choices: string[] | undefined;
    if (item.choices !== undefined) {
      if (!Array.isArray(item.choices) || item.choices.length === 0 || item.choices.length > 8) {
        return { ok: false, reason: "field choices must be bounded", fallback: fallbackPause("field choices must be bounded") };
      }
      choices = [];
      for (const choice of item.choices) {
        const value = boundedString(choice, 80);
        if (!value || looksLikeSecret(value)) {
          return { ok: false, reason: "field choice is invalid", fallback: fallbackPause("field choice is invalid") };
        }
        choices.push(value);
      }
    }
    names.add(name);
    outstandingFields.push({
      name,
      label,
      required: item.required !== false,
      secret: false,
      ...(choices ? { choices } : {}),
    });
  }
  if (!Array.isArray(raw.allowedActions) || raw.allowedActions.length === 0) {
    return { ok: false, reason: "allowedActions must be a non-empty array", fallback: fallbackPause("allowedActions must be a non-empty array") };
  }
  const allowedActions: DecisionAction[] = [];
  for (const action of raw.allowedActions) {
    if (typeof action !== "string" || !(DECISION_ACTIONS as readonly string[]).includes(action)) {
      return { ok: false, reason: "allowedActions contains an unknown action", fallback: fallbackPause("allowedActions contains an unknown action") };
    }
    if (!allowedActions.includes(action as DecisionAction)) allowedActions.push(action as DecisionAction);
  }
  if (!allowedActions.includes("decline") && !allowedActions.includes("defer")) {
    return { ok: false, reason: "allowedActions must include a decline or defer path", fallback: fallbackPause("allowedActions must include a decline or defer path") };
  }
  const rec = raw.recommendation as Record<string, unknown> | undefined;
  if (!rec || typeof rec !== "object") {
    return { ok: false, reason: "recommendation is required", fallback: fallbackPause("recommendation is required") };
  }
  if (typeof rec.action !== "string" || !(DECISION_ACTIONS as readonly string[]).includes(rec.action)) {
    return { ok: false, reason: "recommendation action is unknown", fallback: fallbackPause("recommendation action is unknown") };
  }
  const recReason = boundedString(rec.reason, 240);
  if (!recReason || looksLikeSecret(recReason)) {
    return { ok: false, reason: "recommendation reason is invalid", fallback: fallbackPause("recommendation reason is invalid") };
  }
  const effectOfApproval = boundedString(raw.effectOfApproval, 300);
  const denialPath = boundedString(raw.denialPath, 300);
  if (!effectOfApproval || !denialPath || looksLikeSecret(effectOfApproval) || looksLikeSecret(denialPath)) {
    return { ok: false, reason: "effectOfApproval and denialPath are required", fallback: fallbackPause("effectOfApproval and denialPath are required") };
  }
  const expiryRaw = raw.expiry as Record<string, unknown> | undefined;
  if (!expiryRaw || typeof expiryRaw !== "object") {
    return { ok: false, reason: "expiry conditions are required", fallback: fallbackPause("expiry conditions are required") };
  }
  const expiryKind = boundedString(expiryRaw.kind, 60);
  if (!expiryKind) {
    return { ok: false, reason: "expiry kind is required", fallback: fallbackPause("expiry kind is required") };
  }
  let expiryAt: number | null = null;
  if (expiryRaw.at !== undefined && expiryRaw.at !== null) {
    if (typeof expiryRaw.at !== "number" || !Number.isFinite(expiryRaw.at)) {
      return { ok: false, reason: "expiry.at must be a finite number", fallback: fallbackPause("expiry.at must be a finite number") };
    }
    expiryAt = Math.trunc(expiryRaw.at);
  }
  const material: Record<string, string | number | boolean | null> = {};
  if (raw.material !== undefined) {
    if (!raw.material || typeof raw.material !== "object" || Array.isArray(raw.material)) {
      return { ok: false, reason: "material must be an object", fallback: fallbackPause("material must be an object") };
    }
    const entries = Object.entries(raw.material as Record<string, unknown>);
    if (entries.length > 24) {
      return { ok: false, reason: "material has too many fields", fallback: fallbackPause("material has too many fields") };
    }
    for (const [key, value] of entries) {
      if (!FIELD_NAME_RE.test(key)) {
        return { ok: false, reason: "material key is invalid", fallback: fallbackPause("material key is invalid") };
      }
      if (
        value !== null &&
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean"
      ) {
        return { ok: false, reason: "material values must be primitive", fallback: fallbackPause("material values must be primitive") };
      }
      if (typeof value === "string" && (value.length > 240 || looksLikeSecret(value))) {
        return { ok: false, reason: "material value is invalid or secret-like", fallback: fallbackPause("material value is invalid or secret-like") };
      }
      if (typeof value === "number" && !Number.isFinite(value)) {
        return { ok: false, reason: "material number is not finite", fallback: fallbackPause("material number is not finite") };
      }
      if (key === "hardCostControl") {
        // Host-only capability. Older durable records may carry it; it is
        // dropped here and can never be re-supplied by a model or a reply.
        continue;
      }
      material[key] = value as string | number | boolean | null;
    }
  }
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      id,
      scopeDigest,
      affectedWork,
      verifiedFacts,
      outstandingFields,
      allowedActions,
      recommendation: { action: rec.action as DecisionAction, reason: recReason },
      effectOfApproval,
      denialPath,
      expiry: { kind: expiryKind, at: expiryAt },
      material,
    },
  };
}

/** Legacy text pauses remain valid, but keywords grant no authorization. */
export function legacyPauseSummary(reason: string, nextAction: string): PauseFallback {
  const boundedReason = sanitizeRecoveryText(reason, 500);
  const boundedNext = sanitizeRecoveryText(nextAction, 300);
  return {
    reason: boundedReason,
    nextAction: boundedNext,
    correctionPath:
      "Legacy text pause recorded without structured authority. Reply only after the real decision is explicit; keywords never authorize new spending, credentials, rollback or external effects.",
    request: null,
    legacy: true,
  };
}

export function materialDigest(
  material: Record<string, unknown>,
): string {
  const keys = Object.keys(material).sort();
  const canonical = keys.map((key) => [key, material[key]]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Host material is bounded, primitive and secret-free before it can join a
 * request. Invalid keys and values are dropped, never coerced.
 */
function boundedHostMaterial(
  input: Record<string, unknown>,
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(input).slice(0, 16)) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) continue;
    if (value === null || typeof value === "boolean") {
      out[key] = value;
      continue;
    }
    if (typeof value === "number") {
      if (Number.isFinite(value)) out[key] = value;
      continue;
    }
    if (typeof value === "string") {
      const bounded = value.slice(0, 200);
      if (hasControlChars(bounded) || looksLikeSecret(bounded)) continue;
      out[key] = bounded;
    }
  }
  return out;
}

// ── Answer contract ──────────────────────────────────────────────────

export interface DecisionAnswer {
  requestId: string;
  scopeDigest: string;
  action: DecisionAction | "free-text";
  userOrigin: "host-observed" | "model" | "extension" | "unknown";
  fields?: Record<string, string>;
  material?: Record<string, unknown>;
  text?: string;
  at?: number;
}

export interface DecisionContext {
  now?: number;
  material?: Record<string, unknown>;
  /**
   * Host capability evidence only. A request or model answer may never claim
   * a hard cost control; the extension supplies this from a real host limit.
   */
  hardCostControl?: boolean;
  /** True only when the host observed a real user input event. */
  userOrigin?: "host-observed" | "model" | "extension" | "unknown";
}

export interface AnswerValidationOk {
  ok: true;
  status: "valid"; // caller/Runtime decides next state transition
  action: DecisionAction | "free-text";
  fields: Record<string, string>;
  materialChanged: boolean;
  changedMaterialKeys: string[];
  missingFields: string[];
  costEnforcement: "enforced" | "advisory" | "unenforceable" | "not-applicable";
}

export interface AnswerValidationError {
  ok: false;
  status:
    | "rejected-untrusted-origin"
    | "rejected-malformed"
    | "rejected-stale"
    | "rejected-scope"
    | "expired"
    | "rejected-secret"
    | "re-review-required"
    | "blocked-unenforceable-cap"
    | "unsaved";
  reason: string;
  missingFields?: string[];
  changedMaterialKeys?: string[];
}

function changedMaterial(
  request: ValidatedDecisionRequest,
  answerMaterial: Record<string, unknown> | undefined,
  contextMaterial: Record<string, unknown> | undefined,
): string[] {
  const changed = new Set<string>();
  const base = request.material ?? {};
  const compare = (other: Record<string, unknown> | undefined) => {
    if (!other) return;
    for (const [key, value] of Object.entries(other)) {
      if (key in base && base[key] !== value) changed.add(key);
      else if (!(key in base) && value !== undefined) changed.add(key);
    }
  };
  compare(answerMaterial);
  compare(contextMaterial);
  return [...changed].sort();
}

export function validateDecisionAnswer(
  answer: unknown,
  request: ValidatedDecisionRequest,
  context: DecisionContext = {},
): AnswerValidationOk | AnswerValidationError {
  if (!answer || typeof answer !== "object") {
    return { ok: false, status: "rejected-malformed", reason: "answer must be an object" };
  }
  const raw = answer as Record<string, unknown>;
  const origin = raw.userOrigin;
  if (origin !== "host-observed" || (context.userOrigin && context.userOrigin !== "host-observed")) {
    return { ok: false, status: "rejected-untrusted-origin", reason: "only host-observed user input can resolve a decision" };
  }
  if (typeof raw.requestId !== "string" || raw.requestId !== request.id) {
    return { ok: false, status: "rejected-stale", reason: "request ID does not match the pending decision" };
  }
  if (typeof raw.scopeDigest !== "string" || raw.scopeDigest !== request.scopeDigest) {
    return { ok: false, status: "rejected-scope", reason: "scope digest does not match the pending decision" };
  }
  const now = context.now ?? Date.now();
  if (request.expiry.kind === "at" && request.expiry.at !== null && now > request.expiry.at) {
    return { ok: false, status: "expired", reason: "decision request has expired" };
  }
  if (typeof raw.action !== "string" || ![...DECISION_ACTIONS, "free-text"].includes(raw.action)) {
    return { ok: false, status: "rejected-malformed", reason: "unknown decision action" };
  }
  const action = raw.action as DecisionAction | "free-text";
  if (action === "free-text") {
    const text = typeof raw.text === "string" ? raw.text.trim() : "";
    if (!text || text.length > MAX_DECISION_TEXT_CHARS) {
      return { ok: false, status: "rejected-malformed", reason: "free-text reply is empty or oversized" };
    }
    if (looksLikeSecret(text)) {
      return { ok: false, status: "rejected-secret", reason: "free-text reply looks like a secret; never collect secrets in chat" };
    }
    return {
      ok: true,
      status: "valid",
      action,
      fields: {},
      materialChanged: false,
      changedMaterialKeys: [],
      missingFields: request.outstandingFields.filter((f) => f.required).map((f) => f.name),
      costEnforcement: "not-applicable",
    };
  }
  if (!request.allowedActions.includes(action)) {
    return { ok: false, status: "rejected-malformed", reason: "action is not allowed for this request" };
  }
  const fields: Record<string, string> = {};
  if (raw.fields !== undefined) {
    if (!raw.fields || typeof raw.fields !== "object" || Array.isArray(raw.fields)) {
      return { ok: false, status: "rejected-malformed", reason: "fields must be an object" };
    }
    const allowed = new Map(request.outstandingFields.map((field) => [field.name, field]));
    for (const [name, value] of Object.entries(raw.fields as Record<string, unknown>)) {
      const field = allowed.get(name);
      if (!field) {
        return { ok: false, status: "rejected-malformed", reason: `unknown field ${name}` };
      }
      if (typeof value !== "string") {
        return { ok: false, status: "rejected-malformed", reason: `field ${name} must be text` };
      }
      const bounded = boundFieldValue(value);
      if (bounded === null) {
        return { ok: false, status: "rejected-malformed", reason: `field ${name} is empty or oversized` };
      }
      if (looksLikeSecret(bounded)) {
        return { ok: false, status: "rejected-secret", reason: "field value looks like a secret; configure it outside chat" };
      }
      if (field.choices && !field.choices.includes(bounded)) {
        return { ok: false, status: "rejected-malformed", reason: `field ${name} is not one of the offered choices` };
      }
      fields[name] = bounded;
    }
  }
  const changed = changedMaterial(
    request,
    raw.material && typeof raw.material === "object" && !Array.isArray(raw.material)
      ? (raw.material as Record<string, unknown>)
      : undefined,
    context.material,
  );
  if (changed.length > 0) {
    return {
      ok: false,
      status: "re-review-required",
      reason: `material settings changed: ${changed.join(", ")}; review the exact scope again`,
      changedMaterialKeys: changed,
    };
  }
  const required = request.outstandingFields.filter((field) => field.required).map((field) => field.name);
  const missingFields = required.filter((name) => !fields[name]);
  const costCap = request.material?.costCapUsd;
  // Never read this from request material or the answer: only the host
  // context can attest a real pre-request hard cost control.
  const hardControl = context.hardCostControl === true;
  const costEnforcement: AnswerValidationOk["costEnforcement"] =
    costCap === undefined
      ? "not-applicable"
      : hardControl === true
        ? "enforced"
        : costCap === 0
          ? "unenforceable"
          : "advisory";
  if (
    action === "approve" &&
    costCap === 0 &&
    hardControl !== true
  ) {
    return {
      ok: false,
      status: "blocked-unenforceable-cap",
      reason:
        "a $0 maximum is not enforceable without a host pre-request hard cost control; provide a proven hard cap/configuration or choose a non-live action",
      missingFields,
      changedMaterialKeys: [],
    };
  }
  return {
    ok: true,
    status: "valid",
    action,
    fields,
    materialChanged: false,
    changedMaterialKeys: [],
    missingFields,
    costEnforcement,
  };
}

function boundFieldValue(value: string): string | null {
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.length > 240 || hasControlChars(value)) return null;
  return trimmed;
}

// ── Presentation (parent-owned, reuses clarification-presenter) ──────

export interface DecisionDurableRecord {
  type: typeof PENDING_DECISION_ENTRY_TYPE;
  version: typeof PENDING_DECISION_VERSION;
  request: ValidatedDecisionRequest;
  status: "pending" | "partial" | "authorized" | "declined" | "deferred" | "local-only" | "expired";
  fields: Record<string, string>;
  requiresFreshAuthorization: true;
  nonExecutable: true;
  updatedAt: number;
}

export function decisionSummaryText(request: ValidatedDecisionRequest): string {
  const missing = request.outstandingFields
    .filter((field) => field.required)
    .map((field) => field.label);
  const lines = [
    `Decision ${request.id} is waiting for your decision`,
    "",
    `Affected work: ${request.affectedWork}`,
    ...request.verifiedFacts.map((fact) => `Verified: ${fact}`),
    missing.length > 0 ? `Still needed: ${missing.join("; ")}` : "No fields are outstanding.",
    `Approval effect: ${request.effectOfApproval}`,
    `Denial path: ${request.denialPath}`,
    `Recommended: ${request.recommendation.action} — ${request.recommendation.reason}`,
    `Expires: ${request.expiry.kind}${request.expiry.at !== null ? ` at ${request.expiry.at}` : ""}`,
  ];
  return lines.join("\n");
}

/**
 * One-line status for an on-demand redisplay. It restates the exact current
 * request, what is still missing and the reply format; it never preselects
 * approval and never turns a display into authority.
 */
export function describePendingDecision(pending: PendingDecisionState): string {
  const missing = pending.request.outstandingFields
    .filter((field) => field.required && !pending.fields[field.name])
    .map((field) => field.name);
  return [
    `Request ${pending.request.id} [${pending.status}]`,
    pending.request.affectedWork,
    missing.length > 0
      ? `still needed: ${missing.join(", ")}`
      : "all required fields are present; review the exact scope",
    `reply with one exact action for request ${pending.request.id}: review, approve, edit, local-only, defer or decline`,
  ].join("; ");
}

export function decisionOptionLabels(request: ValidatedDecisionRequest): Array<{ action: DecisionAction; label: string }> {
  const labelFor: Record<DecisionAction, string> = {
    review: `Review request ${request.id}`,
    edit: `Edit settings for request ${request.id}`,
    approve: `Approve request ${request.id}`,
    "local-only": `Continue local checks only for request ${request.id}`,
    defer: `Defer request ${request.id}`,
    decline: `Decline request ${request.id}`,
  };
  // Approve is never the recommended/first option and never preselected.
  const order: DecisionAction[] = ["review", "edit", "approve", "local-only", "defer", "decline"];
  return order
    .filter((action) => request.allowedActions.includes(action))
    .map((action) => ({ action, label: labelFor[action] }));
}

export interface DecisionPresentationOptions extends ClarificationPresenterOptions {
  /** Parent-owned overlay slot; busy returns without touching the host. */
  overlayBusy?: () => boolean;
}

export type DecisionPresentationOutcome =
  | { kind: "finished"; action: DecisionAction; answerText?: string; wasCustom: boolean; index?: number }
  | { kind: "headless"; summary: string; durable: DecisionDurableRecord }
  | { kind: "busy"; reason: "overlay-busy" }
  | { kind: "skipped"; reason: "dismissed" }
  | { kind: "cancelled"; reason: "user" | "aborted" }
  | { kind: "unsupported"; capability: string; reason: string }
  | { kind: "invalid"; reason: string }
  | { kind: "failed"; reason: string };

function clarificationOutcomeToDecision(
  outcome: ClarificationOutcome,
  request: ValidatedDecisionRequest,
  options: DecisionPresentationOptions,
): DecisionPresentationOutcome {
  if (outcome.kind === "unsupported" && outcome.capability === "headless") {
    return {
      kind: "headless",
      summary: decisionSummaryText(request),
      durable: {
        type: PENDING_DECISION_ENTRY_TYPE,
        version: PENDING_DECISION_VERSION,
        request,
        status: "pending",
        fields: {},
        requiresFreshAuthorization: true,
        nonExecutable: true,
        updatedAt: (options.interactiveNow?.() ?? 0),
      },
    };
  }
  if (outcome.kind !== "finished") return outcome as DecisionPresentationOutcome;
  const answer: ClarificationAnswer | undefined = outcome.answers[0];
  const selected = answer?.answer ?? "";
  const labels = decisionOptionLabels(request);
  const direct = labels.find((item) => item.label === selected);
  if (direct) {
    return {
      kind: "finished",
      action: direct.action,
      ...(answer?.wasCustom ? { answerText: selected } : {}),
      wasCustom: answer?.wasCustom === true,
      ...(answer?.index === undefined ? {} : { index: answer.index }),
    };
  }
  if (selected === CLARIFICATION_FREEFORM_LABEL || answer?.wasCustom) {
    return {
      kind: "finished",
      action: "edit",
      answerText: selected,
      wasCustom: true,
    };
  }
  return { kind: "invalid", reason: "answer did not match an offered decision action" };
}

declare module "./clarification-presenter.ts" {
  interface ClarificationPresenterOptions {
    interactiveNow?: () => number;
  }
}

export async function presentDecisionSheet(
  request: ValidatedDecisionRequest,
  options: DecisionPresentationOptions,
): Promise<DecisionPresentationOutcome> {
  if (options.signal?.aborted) {
    return { kind: "cancelled", reason: "aborted" };
  }
  if (options.overlayBusy?.() === true) {
    return { kind: "busy", reason: "overlay-busy" };
  }
  if (!options.hasUI && !options.host.hasUI) {
    return {
      kind: "headless",
      summary: decisionSummaryText(request),
      durable: {
        type: PENDING_DECISION_ENTRY_TYPE,
        version: PENDING_DECISION_VERSION,
        request,
        status: "pending",
        fields: {},
        requiresFreshAuthorization: true,
        nonExecutable: true,
        updatedAt: options.interactiveNow?.() ?? 0,
      },
    };
  }
  const labels = decisionOptionLabels(request);
  const recommended = request.recommendation.action;
  const showRecommended = recommended !== "approve";
  const outcome = await presentClarification(
    [
      {
        questionId: request.id,
        header: `Decision ${request.id}`,
        prompt: `How should ${request.id} proceed?`,
        context: decisionSummaryText(request),
        options: labels.map((item) => ({
          label: item.label,
          ...(showRecommended && item.action === recommended ? { recommended: true } : {}),
        })),
      },
    ],
    {
      host: options.host,
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.hasUI === undefined ? {} : { hasUI: options.hasUI }),
      ...(options.surface ? { surface: options.surface } : {}),
      ...(options.acquireOverlay ? { acquireOverlay: options.acquireOverlay } : {}),
      ...(options.releaseOverlay ? { releaseOverlay: options.releaseOverlay } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      maxQuestions: 1,
      maxOptions: 8,
    },
  );
  return clarificationOutcomeToDecision(outcome, request, options);
}

// ── Reply routing ────────────────────────────────────────────────────

export interface RoutedReply {
  route: "decision" | "generic" | "none";
  reason: string;
  answer?: DecisionAnswer;
  genericIntent?: "continue" | "question" | "new-request";
}

/**
 * Route an explicit structured decision reply before child steering or generic
 * resume. Generic consent ("go ahead", "continue") never authorizes a pending
 * decision.
 */
export function routeDecisionReply(
  text: string,
  pending: ValidatedDecisionRequest | null,
  options: { userOrigin?: DecisionContext["userOrigin"]; now?: number; material?: Record<string, unknown> } = {},
): RoutedReply {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw) return { route: "none", reason: "empty-input" };
  if (!pending) {
    return {
      route: "generic",
      reason: /^(?:pls |please )?(?:go ahead|proceed|carry on|keep going|do it|continue|resume)[.!]?$/i.test(raw)
        ? "generic-continue"
        : raw.startsWith("/")
          ? "command"
          : "no-pending-decision",
    };
  }
  const normalized = raw.replace(/\s+/g, " ").trim();
  const generic = (reason: string): RoutedReply => ({ route: "generic", reason });
  const labels = decisionOptionLabels(pending);
  const exactLabel = labels.find(
    (item) => item.label.toLowerCase() === normalized.toLowerCase(),
  );
  const origin = options.userOrigin === "host-observed" ? "host-observed" : "unknown";
  if (!exactLabel) {
    if (/^(?:pls |please )?(?:go ahead|proceed|carry on|keep going|do it|continue|resume)[.!]?$/i.test(normalized)) {
      return generic("generic-consent-never-authorizes-decision");
    }
    if (raw.startsWith("/")) return generic("command");
    // A question, quote or conditional is never an authorization, even when
    // it contains the request ID and an action verb.
    if (/\?/.test(raw)) return generic("question");
    if (/["'`]/.test(raw)) return generic("quoted-instruction");
    const verb = normalized.match(
      /^(approve|decline|defer|review|edit(?: settings)?|continue local checks only)\b/i,
    );
    if (!verb) return generic("not-a-decision-reply");
    const escapedId = pending.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const afterVerb = normalized.slice(verb[0].length).trim();
    const target = afterVerb.match(
      new RegExp(`^(?:for\\s+)?(?:request\\s+)?${escapedId}\\b`, "i"),
    );
    if (!target) return generic("not-a-decision-reply");
    let rest = afterVerb.slice(target[0].length).trim();
    const fields: Record<string, string> = {};
    for (const field of pending.outstandingFields) {
      const pattern = new RegExp(
        `(?:^|[\\s,;]+)${field.name}\\s*[:=]\\s*("[^"]{1,240}"|'[^']{1,240}'|[^\\s,;]+)`,
        "i",
      );
      const match = rest.match(pattern);
      if (!match) continue;
      const value = match[1]!.replace(/^["']|["']$/g, "");
      if (looksLikeSecret(value)) return generic("secret-field");
      fields[field.name] = value;
      rest = rest.replace(match[0], " ").trim();
    }
    // Anything left over (a second target, a condition, a negation or prose)
    // is unparsed and therefore not an exact action.
    if (rest) return generic("unparsed-suffix");
    const verbText = verb[1]!.toLowerCase();
    const action: DecisionAction = verbText.startsWith("continue")
      ? "local-only"
      : verbText.startsWith("edit")
        ? "edit"
        : (verbText as DecisionAction);
    return {
      route: "decision",
      reason: "explicit-request-action",
      answer: {
        requestId: pending.id,
        scopeDigest: pending.scopeDigest,
        action,
        userOrigin: origin,
        ...(Object.keys(fields).length > 0 ? { fields } : {}),
        ...(options.material ? { material: options.material } : {}),
        ...(options.now === undefined ? {} : { at: options.now }),
      },
    };
  }
  return {
    route: "decision",
    reason: "exact-option-label",
    answer: {
      requestId: pending.id,
      scopeDigest: pending.scopeDigest,
      action: exactLabel.action,
      userOrigin: origin,
      ...(options.material ? { material: options.material } : {}),
      ...(options.now === undefined ? {} : { at: options.now }),
    },
  };
}

// ── Runtime / durable pending state ──────────────────────────────────

export interface PendingDecisionState {
  request: ValidatedDecisionRequest;
  status: "pending" | "partial" | "authorized" | "declined" | "deferred" | "local-only" | "expired";
  fields: Record<string, string>;
  createdAt: number;
  expiresAt: number | null;
  requireReview: boolean;
  materialChangedKeys: string[];
  /** True when the durable record could not be saved; never executable. */
  unsaved?: boolean;
  updatedAt: number;
}

export interface DecisionAuthorization {
  token: string;
  requestId: string;
  scopeDigest: string;
  materialDigest: string;
  consumed: boolean;
  dispatch: "not-dispatched" | "dispatched" | "unknown" | "reconciled-launched" | "reconciled-failed";
}

export interface DecisionRuntimeOptions {
  now?: () => number;
  appendEntry?: (type: string, data: unknown) => void;
  tokenPrefix?: string;
}

export type SubmitAnswerResult =
  | { ok: true; status: "partial"; missingFields: string[]; pending: PendingDecisionState }
  | { ok: true; status: "reviewed"; pending: PendingDecisionState }
  | { ok: true; status: "authorized"; token: string; pending: PendingDecisionState }
  | { ok: true; status: "declined" | "deferred" | "local-only" | "free-text-recorded"; pending: PendingDecisionState; summary?: string }
  | { ok: false; status: AnswerValidationError["status"] | "not-found"; reason: string; missingFields?: string[]; changedMaterialKeys?: string[] };

export function createDecisionRuntime(options: DecisionRuntimeOptions = {}) {
  const now = options.now ?? (() => Date.now());
  const tokenPrefix = options.tokenPrefix ?? "dec";
  const pendingByScope = new Map<string, PendingDecisionState>();
  const authorizations = new Map<string, DecisionAuthorization>();
  let tokenCounter = 0;
  let overlayBusy = false;
  const durable: DecisionDurableRecord[] = [];

  let appendFailed = false;
  function appendDurable(entry: DecisionDurableRecord): void {
    durable.push(entry);
    if (durable.length > 32) durable.shift();
    try {
      options.appendEntry?.(entry.type, entry);
    } catch {
      // A failed durable append leaves the decision unsaved. Display state
      // never becomes authority, and a privileged action stays withheld.
      appendFailed = true;
    }
  }

  function toDurable(state: PendingDecisionState): DecisionDurableRecord {
    return {
      type: PENDING_DECISION_ENTRY_TYPE,
      version: PENDING_DECISION_VERSION,
      request: state.request,
      status: state.status,
      fields: { ...state.fields },
      requiresFreshAuthorization: true,
      nonExecutable: true,
      updatedAt: state.updatedAt,
    };
  }

  function ensureNotExpired(state: PendingDecisionState): boolean {
    if (
      state.request.expiry.kind === "at" &&
      state.request.expiry.at !== null &&
      now() > state.request.expiry.at
    ) {
      state.status = "expired";
      state.updatedAt = now();
      appendDurable(toDurable(state));
      return false;
    }
    return true;
  }

  return {
    open(input: unknown, context: DecisionContext = {}): {
      ok: true;
      pending: PendingDecisionState;
      deduped: boolean;
      materialChangedKeys?: string[];
    } | { ok: false; reason: string; fallback: PauseFallback } {
      const validated = validateDecisionRequest(input);
      if (!validated.ok) return { ok: false, reason: validated.reason, fallback: validated.fallback };
      const request = validated.value;
      // Host-observed material is authoritative: it is merged over anything
      // the model supplied. The same request is revalidated on approval, so a
      // changed provider/model/plan/workspace/tools forces re-review.
      if (context.material) {
        request.material = {
          ...request.material,
          ...boundedHostMaterial(context.material),
        };
      }
      if (request.expiry.kind === "at" && request.expiry.at !== null && (context.now ?? now()) > request.expiry.at) {
        return { ok: false, reason: "request already expired", fallback: fallbackPause("request already expired") };
      }
      // One ID names one scope. Reusing it for different work is a conflict,
      // not a dedupe.
      for (const [scope, state] of pendingByScope) {
        if (state.request.id === request.id && scope !== request.scopeDigest) {
          return {
            ok: false,
            reason: `request ID ${request.id} is already bound to a different scope`,
            fallback: fallbackPause("request ID is already bound to a different scope"),
          };
        }
      }
      const existing = pendingByScope.get(request.scopeDigest);
      if (existing) {
        if (existing.request.id !== request.id) {
          return {
            ok: false,
            reason: `scope already has decision ${existing.request.id}; resolve it before opening ${request.id}`,
            fallback: fallbackPause("scope already has a pending decision"),
          };
        }
        if (existing.status !== "pending" && existing.status !== "partial") {
          return {
            ok: false,
            reason: `decision ${request.id} is already ${existing.status}; use a new request ID`,
            fallback: fallbackPause("decision is already resolved"),
          };
        }
        const keys = new Set([
          ...Object.keys(existing.request.material ?? {}),
          ...Object.keys(request.material ?? {}),
        ]);
        const changed = [...keys]
          .filter((key) => existing.request.material?.[key] !== request.material?.[key])
          .sort();
        if (changed.length > 0) {
          existing.requireReview = true;
          existing.materialChangedKeys = changed;
          existing.updatedAt = context.now ?? now();
          appendDurable(toDurable(existing));
          if (appendFailed) existing.unsaved = true;
          return { ok: true, pending: existing, deduped: true, materialChangedKeys: changed };
        }
        return { ok: true, pending: existing, deduped: true };
      }
      const state: PendingDecisionState = {
        request,
        status: "pending",
        fields: {},
        createdAt: context.now ?? now(),
        expiresAt: request.expiry.at,
        requireReview: false,
        materialChangedKeys: [],
        updatedAt: context.now ?? now(),
      };
      pendingByScope.set(request.scopeDigest, state);
      appendDurable(toDurable(state));
      if (appendFailed) state.unsaved = true;
      return { ok: true, pending: state, deduped: false };
    },
    get(requestId: string): PendingDecisionState | null {
      for (const state of pendingByScope.values()) {
        if (state.request.id === requestId) return state;
      }
      return null;
    },
    pending(): PendingDecisionState[] {
      return [...pendingByScope.values()].filter(
        (state) => state.status === "pending" || state.status === "partial",
      );
    },
    submitAnswer(answer: unknown, context: DecisionContext = {}): SubmitAnswerResult {
      if (!answer || typeof answer !== "object") {
        return { ok: false, status: "rejected-malformed", reason: "answer must be an object" };
      }
      const requestId = (answer as Record<string, unknown>).requestId;
      const state = typeof requestId === "string" ? this.get(requestId) : null;
      if (!state) return { ok: false, status: "not-found", reason: "no pending decision for that request ID" };
      if (!ensureNotExpired(state)) {
        return { ok: false, status: "expired", reason: "decision request has expired" };
      }
      if (state.status !== "pending" && state.status !== "partial") {
        return { ok: false, status: "rejected-stale", reason: `decision is already ${state.status}` };
      }
      const validation = validateDecisionAnswer(answer, state.request, {
        now: context.now ?? now(),
        ...(context.material ? { material: context.material } : {}),
        ...(context.hardCostControl !== undefined
          ? { hardCostControl: context.hardCostControl }
          : {}),
        ...(context.userOrigin ? { userOrigin: context.userOrigin } : {}),
      });
      if (!validation.ok) {
        if (validation.status === "re-review-required") {
          state.requireReview = true;
          state.materialChangedKeys = validation.changedMaterialKeys ?? [];
          state.status = "pending";
          state.updatedAt = now();
          appendDurable(toDurable(state));
        }
        return {
          ok: false,
          status: validation.status,
          reason: validation.reason,
          ...(validation.missingFields ? { missingFields: validation.missingFields } : {}),
          ...(validation.changedMaterialKeys
            ? { changedMaterialKeys: validation.changedMaterialKeys }
            : {}),
        };
      }
      if (validation.action === "free-text") {
        state.updatedAt = now();
        appendDurable(toDurable(state));
        return {
          ok: true,
          status: "free-text-recorded",
          pending: state,
          summary: "Free-text reply recorded; no action authorized. Re-present the structured choices.",
        };
      }
      const mergedFields = { ...state.fields, ...validation.fields };
      const previousMissing = state.request.outstandingFields
        .filter((field) => field.required && !state.fields[field.name])
        .map((field) => field.name);
      const missingFields = state.request.outstandingFields
        .filter((field) => field.required && !mergedFields[field.name])
        .map((field) => field.name);
      if (validation.action === "review") {
        state.requireReview = false;
        state.materialChangedKeys = [];
        state.status = "pending";
        state.updatedAt = now();
        appendDurable(toDurable(state));
        return { ok: true, status: "reviewed", pending: state };
      }
      if (validation.action === "edit") {
        state.fields = mergedFields;
        state.status = missingFields.length > 0 ? "partial" : "pending";
        state.updatedAt = now();
        appendDurable(toDurable(state));
        if (missingFields.length > 0) {
          return { ok: true, status: "partial", missingFields, pending: state };
        }
        return { ok: true, status: "reviewed", pending: state };
      }
      if (validation.action === "decline") {
        state.status = "declined";
        state.updatedAt = now();
        appendDurable(toDurable(state));
        return { ok: true, status: "declined", pending: state };
      }
      if (validation.action === "defer") {
        state.status = "deferred";
        state.updatedAt = now();
        appendDurable(toDurable(state));
        return { ok: true, status: "deferred", pending: state };
      }
      if (validation.action === "local-only") {
        state.status = "local-only";
        state.updatedAt = now();
        appendDurable(toDurable(state));
        return { ok: true, status: "local-only", pending: state };
      }
      // approve
      if (missingFields.length > 0) {
        state.fields = mergedFields;
        state.status = "partial";
        state.updatedAt = now();
        appendDurable(toDurable(state));
        return { ok: true, status: "partial", missingFields, pending: state };
      }
      if (state.requireReview) {
        return {
          ok: false,
          status: "re-review-required",
          reason: "review the changed scope before approving",
          changedMaterialKeys: state.materialChangedKeys,
        };
      }
      if (previousMissing.length > 0 && validation.fields && Object.keys(validation.fields).length > 0) {
        // A submitted answer that both supplies the final fields and approves
        // is an explicit approval of the exact reviewed values only when no
        // prior review flag is pending; it is legal here after validation.
      }
      if (appendFailed || state.unsaved) {
        return {
          ok: false,
          status: "unsaved",
          reason: "durable decision record was not saved; privileged action withheld",
        };
      }
      state.fields = mergedFields;
      state.status = "authorized";
      state.updatedAt = now();
      tokenCounter += 1;
      const token = `${tokenPrefix}-${state.request.id}-${tokenCounter}`;
      authorizations.set(token, {
        token,
        requestId: state.request.id,
        scopeDigest: state.request.scopeDigest,
        materialDigest: materialDigest({
          ...(state.request.material ?? {}),
          ...state.fields,
        }),
        consumed: false,
        dispatch: "not-dispatched",
      });
      appendDurable(toDurable(state));
      return { ok: true, status: "authorized", token, pending: state };
    },
    consumeAuthorization(
      token: string,
      context: DecisionContext = {},
    ):
      | { ok: true; requestId: string; scopeDigest: string }
      | { ok: false; status: "unknown-token" | "replay-rejected" | "reconcile-required" | "re-review-required"; reason: string } {
      const auth = authorizations.get(token);
      if (!auth) return { ok: false, status: "unknown-token", reason: "authorization token is unknown" };
      if (auth.consumed) return { ok: false, status: "replay-rejected", reason: "authorization was already consumed" };
      if (auth.dispatch === "unknown") {
        return { ok: false, status: "reconcile-required", reason: "reconcile the uncertain launch outcome before retrying" };
      }
      const state = this.get(auth.requestId);
      if (!state || state.status !== "authorized") {
        return { ok: false, status: "replay-rejected", reason: "authorization no longer matches a pending approval" };
      }
      const currentMaterial = context.material
        ? { ...(state.request.material ?? {}), ...state.fields, ...context.material }
        : { ...(state.request.material ?? {}), ...state.fields };
      if (context.material && materialDigest(currentMaterial) !== auth.materialDigest) {
        state.requireReview = true;
        state.status = "pending";
        state.updatedAt = now();
        appendDurable(toDurable(state));
        return { ok: false, status: "re-review-required", reason: "material settings changed before the effect; review again" };
      }
      auth.consumed = true;
      auth.dispatch = "dispatched";
      return { ok: true, requestId: auth.requestId, scopeDigest: auth.scopeDigest };
    },
    recordDispatchOutcome(token: string, outcome: "launched" | "failed" | "unknown"): { ok: boolean; status: string } {
      const auth = authorizations.get(token);
      if (!auth) return { ok: false, status: "unknown-token" };
      if (!auth.consumed) return { ok: false, status: "not-dispatched" };
      if (outcome === "unknown") {
        auth.dispatch = "unknown";
        return { ok: true, status: "reconcile-required" };
      }
      auth.dispatch = outcome === "launched" ? "reconciled-launched" : "reconciled-failed";
      return { ok: true, status: auth.dispatch };
    },
    reconcileUnknown(token: string, resolved: "launched" | "failed"): { ok: boolean; status: string } {
      const auth = authorizations.get(token);
      if (!auth) return { ok: false, status: "unknown-token" };
      if (auth.dispatch !== "unknown") return { ok: false, status: "not-uncertain" };
      auth.dispatch = resolved === "launched" ? "reconciled-launched" : "reconciled-failed";
      return { ok: true, status: auth.dispatch };
    },
    authorization(token: string): DecisionAuthorization | null {
      const auth = authorizations.get(token);
      return auth ? { ...auth } : null;
    },
    durableRecords(): DecisionDurableRecord[] {
      return durable.map((entry) => ({ ...entry, fields: { ...entry.fields } }));
    },
    status(): Array<{
      id: string;
      status: PendingDecisionState["status"];
      missingFields: string[];
      summary: string;
    }> {
      return [...pendingByScope.values()].map((state) => ({
        id: state.request.id,
        status: state.status,
        missingFields: state.request.outstandingFields
          .filter((field) => field.required && !state.fields[field.name])
          .map((field) => field.name),
        summary: `${state.request.id}: ${state.status} — ${state.request.affectedWork}`,
      }));
    },
    async present(
      request: ValidatedDecisionRequest,
      presentation: DecisionPresentationOptions,
    ): Promise<DecisionPresentationOutcome> {
      if (overlayBusy) return { kind: "busy", reason: "overlay-busy" };
      overlayBusy = true;
      try {
        return await presentDecisionSheet(request, {
          ...presentation,
          interactiveNow: () => now(),
          overlayBusy: () => false,
        });
      } finally {
        overlayBusy = false;
      }
    },
    /**
     * Restore display-only pending state from session entries. All
     * authorizations are cleared; a privileged request stays paused and waits
     * for fresh host-observed input.
     */
    restore(
      entries: ReadonlyArray<{ type?: string; customType?: string; data?: unknown }>,
      _context: { branchId?: string; generation?: number } = {},
    ): { restored: number; revalidated: number; status: "restored" | "revalidated" | "empty" } {
      let restored = 0;
      let revalidated = 0;
      const restoredScopes = new Set<string>();
      for (const entry of entries) {
        if (entry.customType !== PENDING_DECISION_ENTRY_TYPE) continue;
        const data = entry.data as Record<string, unknown> | undefined;
        if (!data || data.version !== PENDING_DECISION_VERSION || typeof data.request !== "object") {
          revalidated += 1;
          continue;
        }
        const validated = validateDecisionRequest(data.request);
        if (!validated.ok) {
          revalidated += 1;
          continue;
        }
        const request = validated.value;
        const existing = pendingByScope.get(request.scopeDigest);
        const pendingStatus =
          data.status === "declined" ||
          data.status === "deferred" ||
          data.status === "local-only" ||
          data.status === "expired"
            ? data.status
            : "pending";
        const fields: Record<string, string> = {};
        if (data.fields && typeof data.fields === "object") {
          for (const [key, value] of Object.entries(data.fields as Record<string, unknown>)) {
            if (typeof value === "string" && !looksLikeSecret(value)) fields[key] = value;
          }
        }
        void existing;
        if (!restoredScopes.has(request.scopeDigest)) {
          restoredScopes.add(request.scopeDigest);
          restored += 1;
        }
        pendingByScope.set(request.scopeDigest, {
          request,
          // A restored privileged decision is never authorized. Even an
          // authorized record requires fresh host-observed approval.
          status: pendingStatus === "declined" || pendingStatus === "deferred" || pendingStatus === "local-only" || pendingStatus === "expired"
            ? pendingStatus
            : "pending",
          fields,
          createdAt: now(),
          expiresAt: request.expiry.at,
          requireReview: data.status === "authorized",
          materialChangedKeys: [],
          updatedAt: now(),
        });
      }
      authorizations.clear();
      return {
        restored,
        revalidated,
        status: restored > 0 ? "restored" : revalidated > 0 ? "revalidated" : "empty",
      };
    },
    /** Route a user text reply; explicit decision replies beat generic resume. */
    handleUserText(
      text: string,
      options: { userOrigin?: DecisionContext["userOrigin"]; now?: number; material?: Record<string, unknown> } = {},
    ): RoutedReply & { submission?: SubmitAnswerResult } {
      const pending = this.pending();
      const target =
        pending.find((state) => new RegExp(`\\b${state.request.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text)) ??
        (pending.length === 1 ? pending[0]! : null);
      const routed = routeDecisionReply(text, target ? target.request : null, options);
      if (routed.route !== "decision" || !routed.answer) return routed;
      const submission = this.submitAnswer(routed.answer, {
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.material ? { material: options.material } : {}),
        userOrigin: options.userOrigin ?? routed.answer.userOrigin,
      });
      return { ...routed, submission };
    },
  };
}

export type DecisionRuntime = ReturnType<typeof createDecisionRuntime>;
