/**
 * Closed, versioned (v2) protocol for the local semantic UIA worker.
 *
 * This channel can only reserve an exact target, inspect a bounded semantic
 * UIA tree of an approved window, perform closed background UIA pattern actions
 * on an exact observed node reference bound to a fresh scene/target, compare or
 * read back the result, wait on a bounded condition and release. It deliberately
 * has no foreground input, key injection, pointer, clipboard, screenshot or
 * arbitrary window-message command. Every request is authenticated with a
 * per-connection key and bound to method, environment, target identity,
 * document/control/node references, scene revision, lease generation, action
 * digest, sequence and deadline.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const LOCAL_SEMANTIC_PROTOCOL_VERSION = 2 as const;
export const LOCAL_SEMANTIC_METHOD = "local-uia" as const;
export const LOCAL_SEMANTIC_MAX_FRAME_BYTES = 64 * 1024;
export const LOCAL_SEMANTIC_MAX_RESPONSE_BYTES = 256 * 1024;
export const LOCAL_SEMANTIC_MAX_TEXT_BYTES = 4096;
export const LOCAL_SEMANTIC_MAX_LABEL_CHARS = 80;
export const LOCAL_SEMANTIC_MAX_NODES = 256;
export const LOCAL_SEMANTIC_MAX_DEPTH = 12;
export const LOCAL_SEMANTIC_BACKGROUND_ACTIONS = Object.freeze([
  "invoke", "toggle", "select", "expand-collapse", "set-value", "scroll", "read", "wait",
] as const);
export type LocalSemanticBackgroundAction = (typeof LOCAL_SEMANTIC_BACKGROUND_ACTIONS)[number];
export const LOCAL_SEMANTIC_COMMANDS = Object.freeze([
  "hello", "status", "reserve", "inspect", "act-set-empty-text", "compare", "verify", "release", "cancel",
  ...LOCAL_SEMANTIC_BACKGROUND_ACTIONS,
] as const);
export const LOCAL_SEMANTIC_FOREGROUND_COMMANDS = Object.freeze([
  "input", "type", "key", "chord", "click", "doubleClick", "rightClick", "drag", "move", "focus", "pointer",
  "clipboard", "screenshot", "SetForegroundWindow", "window-message", "pointer-scroll", "wheelScroll",
] as const);
export type LocalSemanticCommand = (typeof LOCAL_SEMANTIC_COMMANDS)[number];
export type LocalSemanticMethod = typeof LOCAL_SEMANTIC_METHOD;

export type LocalSemanticTarget = Readonly<{
  app: string;
  processId: number;
  processStartUtcTicks: string;
  windowHandle: string;
}>;

export type LocalSemanticPayload = Readonly<{
  text?: string;
  expectedValue?: string;
  compareValue?: string;
  action?: string;
  value?: string;
  option?: string;
  amount?: number;
}>;

export type LocalSemanticRequest = Readonly<{
  version: 2;
  session: string;
  owner: string;
  sequence: number;
  command: LocalSemanticCommand;
  method: "local-uia";
  environment: string;
  operation: string;
  target: LocalSemanticTarget;
  documentRef: string;
  controlRef: string;
  sceneRevision?: string;
  nodeRef?: string;
  targetIdentity?: string;
  leaseId?: string;
  leaseGeneration?: number;
  actionDigest?: string;
  deadlineMonoMs: number;
  payload?: LocalSemanticPayload;
}>;

export type LocalSemanticEnvelope = Readonly<{ request: LocalSemanticRequest; signature?: string; channelKey?: string }>;

export type LocalSemanticReceipt = Readonly<{
  method: "local-uia";
  command: LocalSemanticCommand;
  sequence: number;
  targetIdentity: string;
  environment: string;
  leaseId?: string;
  leaseGeneration?: number;
  actionDigest?: string;
}>;

export type LocalSemanticResponse = Readonly<{
  version: 2;
  session: string;
  owner: string;
  sequence: number;
  command: LocalSemanticCommand;
  method: "local-uia";
  status: "ok" | "denied" | "error";
  code: string;
  receipt?: LocalSemanticReceipt;
  payload?: Record<string, unknown>;
}>;

const REQUEST_FIELDS = ["version", "session", "owner", "sequence", "command", "method", "environment", "operation", "target", "documentRef", "controlRef", "sceneRevision", "nodeRef", "targetIdentity", "leaseId", "leaseGeneration", "actionDigest", "deadlineMonoMs", "payload"] as const;
const REQUIRED_REQUEST_FIELDS = ["version", "session", "owner", "sequence", "command", "method", "environment", "operation", "target", "documentRef", "controlRef", "deadlineMonoMs"] as const;
const TARGET_FIELDS = ["app", "processId", "processStartUtcTicks", "windowHandle"] as const;
const PAYLOAD_FIELDS = ["text", "expectedValue", "compareValue", "action", "value", "option", "amount"] as const;
const RESPONSE_FIELDS = ["version", "session", "owner", "sequence", "command", "method", "status", "code", "receipt", "payload"] as const;
const RECEIPT_FIELDS = ["method", "command", "sequence", "targetIdentity", "environment", "leaseId", "leaseGeneration", "actionDigest"] as const;
const TEXT = /^[^\u0000-\u001f\u007f]{1,256}$/u;
const HEX64 = /^[a-f0-9]{64}$/u;
const HEX32 = /^[a-f0-9]{32}$/u;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const METHOD_TEXT = /^[A-Za-z0-9_.:-]{1,64}$/u;
const ACTION_TEXT = /^[A-Za-z0-9_.:-]{1,32}$/u;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const hasOnly = (obj: Record<string, unknown>, allowed: readonly string[], required?: readonly string[]): boolean => {
  const keys = Object.keys(obj);
  if (keys.some((key) => !allowed.includes(key))) return false;
  if (required && required.some((key) => !Object.hasOwn(obj, key))) return false;
  return true;
};
const text = (value: unknown, max = 256): value is string => typeof value === "string" && value.length > 0 && value.length <= max && TEXT.test(value) && wellFormed(value);
function wellFormed(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}
const positive = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max;
const integer = (value: unknown, min: number, max: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const handle = (value: unknown): value is string => typeof value === "string" && /^(?:0|[1-9][0-9]{0,19})$/u.test(value) && value !== "0" && BigInt(value) <= 0xffffffffffffffffn;
const ticks = (value: unknown): value is string => typeof value === "string" && /^(?:0|[1-9][0-9]{0,19})$/u.test(value) && value !== "0" && BigInt(value) <= 0x7fffffffffffffffn;
const byteLength = (value: string): number => Buffer.byteLength(value, "utf8");

function validateTarget(value: unknown): value is LocalSemanticTarget {
  if (!isObject(value) || !hasOnly(value, TARGET_FIELDS, TARGET_FIELDS)) return false;
  return text(value.app, 256) && positive(value.processId, 0x7fffffff) && ticks(value.processStartUtcTicks) && handle(value.windowHandle);
}
function validatePayload(value: unknown): value is LocalSemanticPayload {
  if (!isObject(value) || !hasOnly(value, PAYLOAD_FIELDS)) return false;
  if (!Object.keys(value).length) return false;
  for (const key of PAYLOAD_FIELDS) {
    if (value[key] === undefined) continue;
    if (key === "amount") {
      if (!integer(value.amount, -30_000, 30_000)) return false;
      continue;
    }
    if (typeof value[key] !== "string" || value[key].length > LOCAL_SEMANTIC_MAX_TEXT_BYTES || byteLength(value[key]) > LOCAL_SEMANTIC_MAX_TEXT_BYTES || !wellFormed(value[key])) return false;
  }
  return true;
}

export const LOCAL_SEMANTIC_LEASE_COMMANDS: readonly LocalSemanticCommand[] = Object.freeze([
  "act-set-empty-text", "compare", "verify", "release", "cancel",
  ...LOCAL_SEMANTIC_BACKGROUND_ACTIONS,
]);

/** Validate a request's closed shape before any dispatch. */
export function validateLocalSemanticRequest(input: unknown): { ok: true; request: LocalSemanticRequest } | { ok: false; code: string } {
  if (!isObject(input)) return { ok: false, code: "REQUEST_INVALID" };
  if (!hasOnly(input, REQUEST_FIELDS)) return { ok: false, code: "EXTRA_FIELD" };
  if (!hasOnly(input, REQUEST_FIELDS, REQUIRED_REQUEST_FIELDS)) return { ok: false, code: "MISSING_FIELD" };
  if (input.version !== LOCAL_SEMANTIC_PROTOCOL_VERSION) return { ok: false, code: "PROTOCOL_VERSION_MISMATCH" };
  if (typeof input.command !== "string" || !(LOCAL_SEMANTIC_COMMANDS as readonly string[]).includes(input.command)) return { ok: false, code: "UNKNOWN_COMMAND" };
  if ((LOCAL_SEMANTIC_FOREGROUND_COMMANDS as readonly string[]).includes(input.command)) return { ok: false, code: "FOREGROUND_INPUT_NOT_ALLOWED" };
  if (input.method !== LOCAL_SEMANTIC_METHOD) return { ok: false, code: "METHOD_MISMATCH" };
  if (!text(input.session, 128) || !text(input.owner, 128) || !positive(input.sequence, 0x7fffffff)) return { ok: false, code: "IDENTITY_INVALID" };
  if (!HEX32.test(input.owner)) return { ok: false, code: "IDENTITY_INVALID" };
  if (!text(input.environment, 128) || !text(input.operation, 64) || !METHOD_TEXT.test(input.operation)) return { ok: false, code: "BINDING_INVALID" };
  if (!validateTarget(input.target)) return { ok: false, code: "TARGET_INVALID" };
  if (!text(input.documentRef, 160) || !text(input.controlRef, 160)) return { ok: false, code: "REFERENCE_INVALID" };
  if (input.sceneRevision !== undefined && !text(input.sceneRevision, 160)) return { ok: false, code: "REFERENCE_INVALID" };
  if (input.nodeRef !== undefined && !text(input.nodeRef, 160)) return { ok: false, code: "REFERENCE_INVALID" };
  if (input.targetIdentity !== undefined && (typeof input.targetIdentity !== "string" || !HEX64.test(input.targetIdentity))) return { ok: false, code: "TARGET_INVALID" };
  if (input.leaseId !== undefined && (typeof input.leaseId !== "string" || !HEX64.test(input.leaseId))) return { ok: false, code: "LEASE_INVALID" };
  if (input.leaseGeneration !== undefined && !positive(input.leaseGeneration, 0x7fffffff)) return { ok: false, code: "LEASE_INVALID" };
  if (input.actionDigest !== undefined && (typeof input.actionDigest !== "string" || !HEX64.test(input.actionDigest))) return { ok: false, code: "ACTION_DIGEST_INVALID" };
  if (!positive(input.deadlineMonoMs)) return { ok: false, code: "DEADLINE_INVALID" };
  if (input.payload !== undefined && !validatePayload(input.payload)) return { ok: false, code: "PAYLOAD_INVALID" };
  const request = input as LocalSemanticRequest;
  const payloadError = validateCommandPayload(request);
  if (payloadError) return { ok: false, code: payloadError };
  return { ok: true, request };
}

/** Validate envelope shape and split the connection key from the signed request. */
export function validateLocalSemanticEnvelope(input: unknown): { ok: true; envelope: { request: LocalSemanticRequest; signature?: string; channelKey?: string } } | { ok: false; code: string } {
  if (!isObject(input) || !hasOnly(input, ["request", "signature", "channelKey"])) return { ok: false, code: "ENVELOPE_EXTRA_FIELD" };
  if (!Object.hasOwn(input, "request")) return { ok: false, code: "ENVELOPE_INVALID" };
  const request = validateLocalSemanticRequest(input.request);
  if (!request.ok) return request;
  const signature = input.signature;
  const channelKey = input.channelKey;
  if (signature !== undefined && (typeof signature !== "string" || !HEX64.test(signature))) return { ok: false, code: "SIGNATURE_INVALID" };
  if (channelKey !== undefined && (typeof channelKey !== "string" || !HEX64.test(channelKey))) return { ok: false, code: "KEY_INVALID" };
  return { ok: true, envelope: { request: request.request, ...(signature === undefined ? {} : { signature }), ...(channelKey === undefined ? {} : { channelKey }) } };
}

/** Canonical signed representation: fixed field order, no whitespace. */
export function canonicalLocalSemanticRequest(request: LocalSemanticRequest): string {
  return JSON.stringify([
    request.version, request.session, request.owner, request.sequence, request.command, request.method,
    request.environment, request.operation,
    [request.target.app, request.target.processId, request.target.processStartUtcTicks, request.target.windowHandle],
    request.documentRef, request.controlRef,
    request.sceneRevision ?? null, request.nodeRef ?? null, request.targetIdentity ?? null,
    request.leaseId ?? null, request.leaseGeneration ?? null,
    request.actionDigest ?? null, request.deadlineMonoMs,
    request.payload === undefined ? null : [
      request.payload.text ?? null, request.payload.expectedValue ?? null, request.payload.compareValue ?? null,
      request.payload.action ?? null, request.payload.value ?? null, request.payload.option ?? null, request.payload.amount ?? null,
    ],
  ]);
}
export function signLocalSemanticRequest(request: LocalSemanticRequest, key: Uint8Array): string {
  const validated = validateLocalSemanticRequest(request);
  if (!validated.ok) throw new TypeError(validated.code);
  if (key.byteLength !== 32) throw new TypeError("local semantic key must be 32 bytes");
  return createHmac("sha256", key).update(canonicalLocalSemanticRequest(request), "utf8").digest("hex");
}
export function verifyLocalSemanticRequest(request: LocalSemanticRequest, signature: string, key: Uint8Array): boolean {
  try {
    if (typeof signature !== "string" || !HEX64.test(signature) || key.byteLength !== 32) return false;
    const validated = validateLocalSemanticRequest(request);
    if (!validated.ok) return false;
    const expected = Buffer.from(signLocalSemanticRequest(request, key), "hex");
    return timingSafeEqual(expected, Buffer.from(signature, "hex"));
  } catch { return false; }
}

const payloadText = (value: unknown): value is string => typeof value === "string" && byteLength(value) <= LOCAL_SEMANTIC_MAX_TEXT_BYTES && wellFormed(value);
function validateCommandPayload(request: LocalSemanticRequest): string | undefined {
  const payload = request.payload;
  switch (request.command) {
    case "act-set-empty-text":
      if (!payload?.text || typeof payload.text !== "string" || byteLength(payload.text) > LOCAL_SEMANTIC_MAX_TEXT_BYTES) return "PAYLOAD_INVALID";
      if (payload.expectedValue !== "") return "SET_TEXT_REQUIRES_CONFIRMED_EMPTY";
      return undefined;
    case "set-value":
      if (!payload || !payloadText(payload.value) || !payloadText(payload.expectedValue)) return "PAYLOAD_INVALID";
      return undefined;
    case "scroll":
      if (!payload || typeof payload.amount !== "number" || !Number.isSafeInteger(payload.amount) || payload.amount === 0 || Math.abs(payload.amount) > 10_000) return "PAYLOAD_INVALID";
      if (payload.action !== undefined && payload.action !== "vertical" && payload.action !== "horizontal") return "PAYLOAD_INVALID";
      return undefined;
    case "wait":
      if (payload?.amount !== undefined && (typeof payload.amount !== "number" || !Number.isSafeInteger(payload.amount) || payload.amount < 0 || payload.amount > 30_000)) return "PAYLOAD_INVALID";
      if (payload?.action !== undefined && (typeof payload.action !== "string" || !ACTION_TEXT.test(payload.action))) return "PAYLOAD_INVALID";
      return undefined;
    case "expand-collapse":
      if (payload?.action !== undefined && payload.action !== "expand" && payload.action !== "collapse" && payload.action !== "toggle") return "PAYLOAD_INVALID";
      return undefined;
    case "select":
      if (payload?.option !== undefined && (!payloadText(payload.option) || payload.option.length === 0)) return "PAYLOAD_INVALID";
      if (payload?.value !== undefined && !payloadText(payload.value)) return "PAYLOAD_INVALID";
      if (payload?.action !== undefined && (typeof payload.action !== "string" || !ACTION_TEXT.test(payload.action))) return "PAYLOAD_INVALID";
      return undefined;
    case "invoke":
    case "toggle":
    case "read":
      if (payload?.action !== undefined && (typeof payload.action !== "string" || !ACTION_TEXT.test(payload.action))) return "PAYLOAD_INVALID";
      return undefined;
    default:
      return undefined;
  }
}

/** Per-connection replay/expiry guard. hello/status are zero-grant control frames. */
export class LocalSemanticVerifier {
  #sequence = 0;
  #key: Uint8Array;
  readonly #session: string;
  readonly #owner: string;
  readonly #method: LocalSemanticMethod;
  readonly #now: () => number;
  readonly #maxLifetimeMs: number;
  constructor(options: Readonly<{ key: Uint8Array; session: string; owner: string; method?: LocalSemanticMethod; now?: () => number; maxLifetimeMs?: number }>) {
    if (!options || options.key.byteLength !== 32 || !text(options.session, 128) || !HEX32.test(options.owner)) throw new TypeError("invalid local semantic verifier options");
    if ((options.method ?? LOCAL_SEMANTIC_METHOD) !== LOCAL_SEMANTIC_METHOD) throw new TypeError("local semantic verifier accepts only local-uia");
    this.#key = Uint8Array.from(options.key);
    this.#session = options.session;
    this.#owner = options.owner;
    this.#method = options.method ?? LOCAL_SEMANTIC_METHOD;
    this.#now = options.now ?? (() => Date.now());
    this.#maxLifetimeMs = options.maxLifetimeMs ?? 30_000;
  }
  accept(envelope: unknown): { ok: true; request: LocalSemanticRequest } | { ok: false; code: string } {
    const parsed = validateLocalSemanticEnvelope(envelope);
    if (!parsed.ok) return parsed;
    const request = parsed.envelope.request;
    if (request.method !== this.#method) return { ok: false, code: "METHOD_MISMATCH" };
    if (request.session !== this.#session) return { ok: false, code: "SESSION_MISMATCH" };
    if (request.owner !== this.#owner) return { ok: false, code: "OWNER_MISMATCH" };
    if (request.sequence !== this.#sequence + 1) return { ok: false, code: request.sequence <= this.#sequence ? "REPLAY_REJECTED" : "SEQUENCE_MISMATCH" };
    const now = this.#now();
    if (request.deadlineMonoMs <= now) return { ok: false, code: "DEADLINE_EXPIRED" };
    if (request.deadlineMonoMs - now > this.#maxLifetimeMs) return { ok: false, code: "DEADLINE_TOO_FAR" };
    if (request.command === "hello" || request.command === "status") {
      this.#sequence = request.sequence;
      return { ok: true, request };
    }
    if (!parsed.envelope.signature || !verifyLocalSemanticRequest(request, parsed.envelope.signature, this.#key)) return { ok: false, code: "AUTHENTICATION_FAILED" };
    if (request.command === "reserve" && (!request.leaseId || !request.leaseGeneration || !request.actionDigest)) return { ok: false, code: "LEASE_BINDING_REQUIRED" };
    if (LOCAL_SEMANTIC_LEASE_COMMANDS.includes(request.command) && (!request.leaseId || !request.leaseGeneration)) return { ok: false, code: "LEASE_BINDING_REQUIRED" };
    const payloadError = validateCommandPayload(request);
    if (payloadError) return { ok: false, code: payloadError };
    const nodeBound = ["invoke", "toggle", "select", "expand-collapse", "set-value", "scroll", "read", "wait"].includes(request.command);
    if (nodeBound && !request.nodeRef && request.command !== "wait" && request.command !== "read") return { ok: false, code: "NODE_REFERENCE_REQUIRED" };
    if (nodeBound && (!request.sceneRevision || !request.targetIdentity) && request.command !== "wait") return { ok: false, code: "SCENE_BINDING_REQUIRED" };
    this.#sequence = request.sequence;
    return { ok: true, request };
  }
  close(): void { this.#key.fill(0); }
  get lastSequence(): number { return this.#sequence; }
}

export function targetIdentityOf(target: LocalSemanticTarget): string {
  return createHash("sha256").update(canonicalTarget(target)).digest("hex");
}
export function canonicalTarget(target: LocalSemanticTarget): string {
  return JSON.stringify([target.app.toUpperCase(), target.processId, target.processStartUtcTicks, target.windowHandle]);
}
export function receiptFor(request: LocalSemanticRequest): LocalSemanticReceipt {
  return Object.freeze({
    method: request.method, command: request.command, sequence: request.sequence,
    targetIdentity: targetIdentityOf(request.target), environment: request.environment,
    ...(request.leaseId ? { leaseId: request.leaseId } : {}),
    ...(request.leaseGeneration !== undefined ? { leaseGeneration: request.leaseGeneration } : {}),
    ...(request.actionDigest ? { actionDigest: request.actionDigest } : {}),
  });
}

/** Closed validation of a worker response; rejects unsolicited, extra-field and cross-route receipts. */
export function validateLocalSemanticResponse(input: unknown, request: LocalSemanticRequest): { ok: true; response: LocalSemanticResponse } | { ok: false; code: string } {
  if (!isObject(input) || !hasOnly(input, RESPONSE_FIELDS, ["version", "session", "owner", "sequence", "command", "method", "status", "code"])) return { ok: false, code: "RESPONSE_INVALID" };
  if (input.version !== LOCAL_SEMANTIC_PROTOCOL_VERSION) return { ok: false, code: "PROTOCOL_VERSION_MISMATCH" };
  if (input.method !== LOCAL_SEMANTIC_METHOD || input.command !== request.command || input.sequence !== request.sequence || input.session !== request.session || input.owner !== request.owner) return { ok: false, code: "RESPONSE_BINDING_MISMATCH" };
  if (!["ok", "denied", "error"].includes(input.status as string) || typeof input.code !== "string" || !CODE.test(input.code)) return { ok: false, code: "RESPONSE_INVALID" };
  if (input.payload !== undefined && (!isObject(input.payload) || Buffer.byteLength(JSON.stringify(input.payload), "utf8") > LOCAL_SEMANTIC_MAX_RESPONSE_BYTES)) return { ok: false, code: "RESPONSE_TOO_LARGE" };
  if (input.status === "ok" && input.receipt === undefined) return { ok: false, code: "RECEIPT_INVALID" };
  if (input.receipt !== undefined) {
    if (!isObject(input.receipt) || !hasOnly(input.receipt, RECEIPT_FIELDS, ["method", "command", "sequence", "targetIdentity", "environment"])) return { ok: false, code: "RECEIPT_INVALID" };
    const receipt = input.receipt;
    if (receipt.method !== request.method || receipt.command !== request.command || receipt.sequence !== request.sequence || receipt.environment !== request.environment || receipt.targetIdentity !== targetIdentityOf(request.target)) return { ok: false, code: "CROSS_ROUTE_RECEIPT" };
    if (receipt.leaseId !== request.leaseId || receipt.leaseGeneration !== request.leaseGeneration ||
        receipt.actionDigest !== request.actionDigest) return { ok: false, code: "CROSS_ROUTE_RECEIPT" };
  }
  return { ok: true, response: input as LocalSemanticResponse };
}

/** Framed transport without allowing unsolicited or oversized worker output. */
export function encodeLocalSemanticFrame(value: unknown, maximum = LOCAL_SEMANTIC_MAX_FRAME_BYTES): Buffer {
  let body: Buffer;
  try { body = Buffer.from(JSON.stringify(value), "utf8"); } catch { throw new TypeError("local semantic frame is not serializable"); }
  if (body.length === 0 || body.length > maximum) throw new TypeError(`local semantic frame size must be 1..${maximum} bytes`);
  const frame = Buffer.allocUnsafe(body.length + 4);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}
export type LocalSemanticFrameValue = Record<string, unknown>;
export function decodeLocalSemanticFrame(bytes: Buffer, maximum = LOCAL_SEMANTIC_MAX_RESPONSE_BYTES): LocalSemanticFrameValue {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) throw new TypeError("local semantic frame is truncated");
  const length = bytes.readUInt32BE(0);
  if (length === 0 || length > maximum || bytes.length !== length + 4) throw new TypeError("local semantic frame length is invalid");
  return parseLocalSemanticBody(bytes.subarray(4));
}
/** The streaming decoder already consumed and checked the length prefix. */
export function parseLocalSemanticBody(body: Buffer): LocalSemanticFrameValue {
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body)); }
  catch { throw new TypeError("local semantic frame is malformed JSON"); }
  if (!isObject(parsed)) throw new TypeError("local semantic frame must be a JSON object");
  return parsed;
}
export class LocalSemanticFrameDecoder {
  #buffer = Buffer.alloc(0);
  readonly #maximum: number;
  constructor(maximum = LOCAL_SEMANTIC_MAX_FRAME_BYTES) { this.#maximum = maximum; }
  push(chunk: Buffer): Buffer[] {
    if (chunk.length > this.#maximum + 4 || this.#buffer.length + chunk.length > this.#maximum + 4) { this.#buffer = Buffer.alloc(0); throw new TypeError("local semantic output exceeds frame limit"); }
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const frames: Buffer[] = [];
    while (this.#buffer.length >= 4) {
      const length = this.#buffer.readUInt32BE(0);
      if (length === 0 || length > this.#maximum) { this.#buffer = Buffer.alloc(0); throw new TypeError("local semantic frame length is invalid"); }
      if (this.#buffer.length < length + 4) break;
      frames.push(this.#buffer.subarray(4, length + 4));
      this.#buffer = this.#buffer.subarray(length + 4);
    }
    return frames;
  }
  finish(): void { if (this.#buffer.length !== 0) throw new TypeError("local semantic truncated frame at EOF"); }
}
