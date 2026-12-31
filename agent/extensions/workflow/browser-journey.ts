/**
 * Host-owned browser journey protocol and adapter.
 *
 * This module deliberately has no browser, Playwright, or child-process import.
 * A separately authorized host supplies a transport. The adapter is the only
 * place that assigns sequence numbers and binds replies to a job/observation.
 */
import { randomBytes } from "node:crypto";

export const BROWSER_JOURNEY_PROTOCOL_VERSION = 1 as const;
export interface BrowserJourneyLimits {
  maxFrameBytes: number;
  maxTotalBytes: number;
  maxSteps: number;
  maxCaptureBytes: number;
  maxElements: number;
  maxTextBytes: number;
}

export const BROWSER_JOURNEY_LIMITS: Readonly<BrowserJourneyLimits> = {
  maxFrameBytes: 64 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxSteps: 128,
  maxCaptureBytes: 64 * 1024,
  maxElements: 256,
  maxTextBytes: 16 * 1024,
};

export type BrowserJourneyOperation =
  | "prepare"
  | "observe"
  | "act"
  | "reset"
  | "stop"
  | "dispose";

export interface BrowserJourneyRequest {
  version: typeof BROWSER_JOURNEY_PROTOCOL_VERSION;
  jobId: string;
  sequence: number;
  observationToken: string;
  /** Absolute epoch milliseconds. The transport must not outlive it. */
  deadline: number;
  operation: BrowserJourneyOperation;
  payload: Readonly<Record<string, unknown>>;
}

export interface BrowserJourneyResponse {
  version: typeof BROWSER_JOURNEY_PROTOCOL_VERSION;
  jobId: string;
  sequence: number;
  observationToken: string;
  deadline: number;
  operation: BrowserJourneyOperation;
  ok: boolean;
  code?: string;
  value?: unknown;
  error?: string;
}

export interface BrowserJourneyTransport {
  request(request: BrowserJourneyRequest): Promise<unknown>;
  dispose?(): Promise<void>;
}

export interface BrowserJourneyElement {
  id: string;
  text: string;
  visible: true;
}

export interface BrowserJourneyObservation {
  url: string;
  text: string;
  elements: BrowserJourneyElement[];
  /** Optional base64 capture; never needed for persisted outcome checks. */
  capture?: string;
}

export interface BrowserJourneyPrepared {
  ready: true;
  build: string;
  origin: string;
}

export type BrowserJourneyResult<T = unknown> =
  | { ok: true; value: T; sequence: number; observationToken: string }
  | {
      ok: false;
      code: string;
      error: string;
      sequence: number;
      observationToken: string;
    };

export interface BrowserJourneyAdapterOptions {
  transport: BrowserJourneyTransport;
  jobId: string;
  observationToken?: string;
  now?: () => number;
  timeoutMs?: number;
  limits?: Partial<typeof BROWSER_JOURNEY_LIMITS>;
}

const OPERATIONS = new Set<BrowserJourneyOperation>([
  "prepare",
  "observe",
  "act",
  "reset",
  "stop",
  "dispose",
]);
const ACTIONS = new Set(["navigate", "click", "fill", "press", "wait"]);
const ID = /^[A-Za-z0-9](?:[A-Za-z0-9._:-]{0,158}[A-Za-z0-9])?$/;
const ELEMENT_ID = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const REQUEST_FIELDS = [
  "version",
  "jobId",
  "sequence",
  "observationToken",
  "deadline",
  "operation",
  "payload",
] as const;
const RESPONSE_FIELDS = [
  "version",
  "jobId",
  "sequence",
  "observationToken",
  "deadline",
  "operation",
  "ok",
  "code",
  "value",
  "error",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, maximum = 2_048): string | undefined {
  if (typeof value !== "string") return undefined;
  const result = value.trim();
  if (!result || result.length > maximum || /[\u0000-\u001f\u007f]/.test(result)) {
    return undefined;
  }
  return result;
}

function bytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function validOrigin(value: unknown): string | undefined {
  const origin = text(value, 2_048);
  if (!origin) return undefined;
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" || url.username || url.password) return undefined;
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)) {
      return undefined;
    }
    return url.origin;
  } catch {
    return undefined;
  }
}

function sameOrigin(value: unknown, approved: string): boolean {
  if (value === "about:blank") return true;
  const origin = validOrigin(value);
  if (!origin) return false;
  try {
    return new URL(String(value)).origin === new URL(approved).origin;
  } catch {
    return false;
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function invalidPayload(operation: BrowserJourneyOperation, payload: unknown): string | undefined {
  if (!isRecord(payload)) return "payload must be an object";
  const allowed: Record<BrowserJourneyOperation, readonly string[]> = {
    prepare: ["origin", "expectedBuild"],
    observe: ["capture"],
    act: ["action", "elementId", "value", "url"],
    reset: ["freshContext"],
    stop: [],
    dispose: [],
  };
  if (Object.keys(payload).some((key) => !allowed[operation].includes(key))) {
    return "unexpected payload field";
  }
  if (operation === "prepare") {
    if (!validOrigin(payload.origin)) return "origin must be an approved loopback URL";
    if (!text(payload.expectedBuild, 200)) return "expectedBuild is required";
  }
  if (operation === "observe" && payload.capture !== undefined && typeof payload.capture !== "boolean") {
    return "capture must be boolean";
  }
  if (operation === "reset" && payload.freshContext !== undefined && typeof payload.freshContext !== "boolean") {
    return "freshContext must be boolean";
  }
  if (operation === "act") {
    if (typeof payload.action !== "string" || !ACTIONS.has(payload.action)) {
      return "unknown browser action";
    }
    if (payload.elementId !== undefined &&
        (typeof payload.elementId !== "string" || !ELEMENT_ID.test(payload.elementId))) {
      return "invalid element id";
    }
    if (payload.value !== undefined && !text(payload.value, 4_096)) return "invalid action value";
    if (payload.action === "navigate" && payload.url !== "about:blank") {
      if (typeof payload.url !== "string") return "navigate requires a URL";
      try {
        const url = new URL(payload.url);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
          return "navigate requires an HTTP(S) URL without credentials";
        }
      } catch {
        return "navigate requires a valid URL";
      }
    }
    if (["click", "fill", "press"].includes(payload.action) && !payload.elementId) {
      return `${payload.action} requires an observed element id`;
    }
    if (payload.action === "fill" && typeof payload.value !== "string") {
      return "fill requires a value";
    }
  }
  if (bytes(payload) > BROWSER_JOURNEY_LIMITS.maxFrameBytes) return "payload is too large";
  return undefined;
}

/** Strict closed-envelope decoder used by both host and pinned runner. */
export function validateBrowserJourneyRequest(
  raw: unknown,
  maximumBytes = BROWSER_JOURNEY_LIMITS.maxFrameBytes,
): { ok: true; request: BrowserJourneyRequest } | { ok: false; code: string; error: string } {
  if (!isRecord(raw)) return { ok: false, code: "invalid_frame", error: "request must be an object" };
  if (Object.keys(raw).some((key) => !(REQUEST_FIELDS as readonly string[]).includes(key)) ||
      REQUEST_FIELDS.some((key) => !Object.hasOwn(raw, key))) {
    return { ok: false, code: "invalid_frame", error: "request fields are not closed" };
  }
  if (raw.version !== BROWSER_JOURNEY_PROTOCOL_VERSION) {
    return { ok: false, code: "protocol_version_mismatch", error: "unsupported protocol version" };
  }
  if (typeof raw.jobId !== "string" || !ID.test(raw.jobId) ||
      typeof raw.observationToken !== "string" || !ID.test(raw.observationToken)) {
    return { ok: false, code: "invalid_identity", error: "job id or observation token is invalid" };
  }
  if (!Number.isSafeInteger(raw.sequence) || (raw.sequence as number) < 1 ||
      !Number.isSafeInteger(raw.deadline) || (raw.deadline as number) <= 0) {
    return { ok: false, code: "invalid_sequence_or_deadline", error: "sequence/deadline is invalid" };
  }
  if (typeof raw.operation !== "string" || !OPERATIONS.has(raw.operation as BrowserJourneyOperation)) {
    return { ok: false, code: "unknown_operation", error: "unknown operation" };
  }
  const operation = raw.operation as BrowserJourneyOperation;
  const payloadError = invalidPayload(operation, raw.payload);
  if (payloadError) return { ok: false, code: "invalid_payload", error: payloadError };
  if (bytes(raw) > maximumBytes) {
    return { ok: false, code: "frame_too_large", error: "request frame exceeds its byte bound" };
  }
  return { ok: true, request: raw as unknown as BrowserJourneyRequest };
}

function captureBytes(value: unknown): number | undefined {
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  if (isRecord(value) && typeof value.data === "string") return Buffer.byteLength(value.data, "utf8");
  return undefined;
}

/** Validate a reply against the exact request, including stale observations. */
export function validateBrowserJourneyResponse(
  raw: unknown,
  request: BrowserJourneyRequest,
  maximumBytes = BROWSER_JOURNEY_LIMITS.maxFrameBytes,
  maximumCaptureBytes = BROWSER_JOURNEY_LIMITS.maxCaptureBytes,
): { ok: true; response: BrowserJourneyResponse } | { ok: false; code: string; error: string } {
  if (!isRecord(raw)) return { ok: false, code: "invalid_frame", error: "response must be an object" };
  if (Object.keys(raw).some((key) => !(RESPONSE_FIELDS as readonly string[]).includes(key)) ||
      ["version", "jobId", "sequence", "observationToken", "deadline", "operation", "ok"]
        .some((key) => !Object.hasOwn(raw, key))) {
    return { ok: false, code: "invalid_frame", error: "response fields are not closed" };
  }
  if (raw.version !== request.version || raw.jobId !== request.jobId ||
      raw.sequence !== request.sequence || raw.deadline !== request.deadline ||
      raw.operation !== request.operation) {
    return { ok: false, code: "response_binding_mismatch", error: "response is bound to another request" };
  }
  if (typeof raw.observationToken !== "string" || !ID.test(raw.observationToken)) {
    return { ok: false, code: "invalid_observation", error: "observation token is invalid" };
  }
  if (!["prepare", "reset"].includes(request.operation) && raw.observationToken !== request.observationToken) {
    return { ok: false, code: "stale_observation", error: "response observation token is stale" };
  }
  if (typeof raw.ok !== "boolean") return { ok: false, code: "invalid_frame", error: "ok must be boolean" };
  if (raw.code !== undefined && (typeof raw.code !== "string" || !CODE.test(raw.code))) {
    return { ok: false, code: "invalid_frame", error: "response code is invalid" };
  }
  if (raw.error !== undefined && typeof raw.error !== "string") {
    return { ok: false, code: "invalid_frame", error: "response error is invalid" };
  }
  if (bytes(raw) > maximumBytes) {
    return { ok: false, code: "frame_too_large", error: "response frame exceeds its byte bound" };
  }
  if (request.operation === "observe" && isRecord(raw.value)) {
    const capture = captureBytes(raw.value.capture);
    if (capture !== undefined && capture > maximumCaptureBytes) {
      return { ok: false, code: "capture_too_large", error: "capture exceeds its byte bound" };
    }
  }
  return { ok: true, response: raw as unknown as BrowserJourneyResponse };
}

/** Length-prefixed JSON framing keeps stdout protocol separate from stderr logs. */
export function encodeBrowserJourneyFrame(
  value: unknown,
  maximumBytes = BROWSER_JOURNEY_LIMITS.maxFrameBytes,
): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length === 0 || body.length > maximumBytes) {
    throw new Error("browser journey frame is empty or too large");
  }
  const frame = Buffer.allocUnsafe(body.length + 4);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

export class BrowserJourneyFrameDecoder {
  #buffer = Buffer.alloc(0);
  #total = 0;
  #frames = 0;
  #maximumFrameBytes: number;
  #maximumTotalBytes: number;
  #maximumFrames: number;
  constructor(
    maximumFrameBytes: number = BROWSER_JOURNEY_LIMITS.maxFrameBytes,
    maximumTotalBytes: number = BROWSER_JOURNEY_LIMITS.maxTotalBytes,
    maximumFrames: number = BROWSER_JOURNEY_LIMITS.maxSteps,
  ) {
    this.#maximumFrameBytes = maximumFrameBytes;
    this.#maximumTotalBytes = maximumTotalBytes;
    this.#maximumFrames = maximumFrames;
  }

  push(chunk: Buffer): Buffer[] {
    if (!Buffer.isBuffer(chunk) || chunk.length > this.#maximumFrameBytes + 4 ||
        this.#total + chunk.length > this.#maximumTotalBytes) {
      this.#buffer = Buffer.alloc(0);
      throw new Error("browser journey output exceeds its byte bound");
    }
    this.#total += chunk.length;
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const frames: Buffer[] = [];
    while (this.#buffer.length >= 4) {
      const length = this.#buffer.readUInt32BE(0);
      if (length === 0 || length > this.#maximumFrameBytes) {
        this.#buffer = Buffer.alloc(0);
        throw new Error("invalid browser journey frame length");
      }
      if (this.#buffer.length < length + 4) break;
      if (++this.#frames > this.#maximumFrames) {
        this.#buffer = Buffer.alloc(0);
        throw new Error("browser journey step bound exceeded");
      }
      frames.push(this.#buffer.subarray(4, length + 4));
      this.#buffer = this.#buffer.subarray(length + 4);
    }
    return frames;
  }

  finish(): void {
    if (this.#buffer.length !== 0) throw new Error("truncated browser journey frame");
  }
}

function parseObservation(
  value: unknown,
  maximumCaptureBytes = BROWSER_JOURNEY_LIMITS.maxCaptureBytes,
): BrowserJourneyObservation | undefined {
  if (!isRecord(value) || typeof value.url !== "string" || typeof value.text !== "string" ||
      !Array.isArray(value.elements) || value.elements.length > BROWSER_JOURNEY_LIMITS.maxElements) {
    return undefined;
  }
  if (bytes(value.text) > BROWSER_JOURNEY_LIMITS.maxTextBytes) return undefined;
  const elements: BrowserJourneyElement[] = [];
  const ids = new Set<string>();
  for (const raw of value.elements) {
    if (!isRecord(raw) || typeof raw.id !== "string" || !ELEMENT_ID.test(raw.id) ||
        raw.visible !== true || typeof raw.text !== "string" || ids.has(raw.id) ||
        bytes(raw.text) > BROWSER_JOURNEY_LIMITS.maxTextBytes) return undefined;
    ids.add(raw.id);
    elements.push({ id: raw.id, text: raw.text, visible: true });
  }
  const capture = captureBytes(value.capture);
  if (capture !== undefined && capture > maximumCaptureBytes) return undefined;
  return {
    url: value.url,
    text: value.text,
    elements,
    ...(typeof value.capture === "string" ? { capture: value.capture } : {}),
  };
}

function parsePrepared(value: unknown, origin: string, build: string): BrowserJourneyPrepared | undefined {
  if (!isRecord(value) || value.ready !== true || value.build !== build || value.origin !== origin) {
    return undefined;
  }
  return { ready: true, build, origin };
}

/**
 * One adapter owns one job. All six lifecycle operations use the same bounded
 * envelope; only the host transport can perform a real browser effect.
 */
export class BrowserJourneyAdapter {
  readonly jobId: string;
  #transport: BrowserJourneyTransport;
  #now: () => number;
  #timeoutMs: number;
  #limits: typeof BROWSER_JOURNEY_LIMITS;
  #sequence = 0;
  #steps = 0;
  #totalBytes = 0;
  #observationToken: string;
  #prepared = false;
  #stopped = false;
  #disposed = false;
  #disposeRequested = false;
  #failed = false;
  #origin: string | undefined;
  #expectedBuild: string | undefined;
  #elements = new Set<string>();
  #actions = new Set<string>();

  constructor(options: BrowserJourneyAdapterOptions) {
    if (typeof options.jobId !== "string" || !ID.test(options.jobId)) {
      throw new TypeError("jobId is invalid");
    }
    this.jobId = options.jobId;
    this.#transport = options.transport;
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = options.timeoutMs ?? 5_000;
    if (!Number.isSafeInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 60_000) {
      throw new TypeError("timeoutMs must be 1..60000");
    }
    this.#limits = { ...BROWSER_JOURNEY_LIMITS, ...options.limits };
    for (const [key, value] of Object.entries(this.#limits)) {
      if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`invalid limit ${key}`);
    }
    this.#observationToken = options.observationToken ?? randomBytes(16).toString("hex");
    if (!ID.test(this.#observationToken)) throw new TypeError("observationToken is invalid");
  }

  get sequence(): number { return this.#sequence; }
  get observationToken(): string { return this.#observationToken; }

  #failure(code: string, error: string): BrowserJourneyResult<never> {
    return {
      ok: false,
      code,
      error: error.slice(0, 300),
      sequence: this.#sequence,
      observationToken: this.#observationToken,
    };
  }

  async #request(
    operation: BrowserJourneyOperation,
    payload: Record<string, unknown>,
    timeoutMs = this.#timeoutMs,
  ): Promise<BrowserJourneyResult> {
    if (this.#disposed && operation !== "dispose") return this.#failure("disposed", "adapter is disposed");
    if (this.#stopped && operation !== "dispose") return this.#failure("stopped", "browser job is stopped");
    if (!this.#prepared && operation !== "prepare" && operation !== "dispose") {
      return this.#failure("not_prepared", "prepare must complete first");
    }
    if (this.#prepared && operation === "prepare") return this.#failure("already_prepared", "job is already prepared");
    if (this.#failed && !["stop", "dispose"].includes(operation)) {
      return this.#failure("adapter_failed", "adapter is in a failed state; dispose it");
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
      return this.#failure("invalid_deadline", "timeoutMs must be 1..60000");
    }
    if (this.#steps >= this.#limits.maxSteps) return this.#failure("step_limit", "browser journey step bound exceeded");
    const sequence = this.#sequence + 1;
    const deadline = this.#now() + timeoutMs;
    if (deadline <= this.#now()) return this.#failure("deadline_exceeded", "request deadline has already passed");
    const request: BrowserJourneyRequest = {
      version: BROWSER_JOURNEY_PROTOCOL_VERSION,
      jobId: this.jobId,
      sequence,
      observationToken: this.#observationToken,
      deadline,
      operation,
      payload,
    };
    const checked = validateBrowserJourneyRequest(request, this.#limits.maxFrameBytes);
    if (!checked.ok) return this.#failure(checked.code, checked.error);
    if (operation === "act") {
      if (payload.action === "navigate" && this.#origin &&
          (typeof payload.url !== "string" || !sameOrigin(payload.url, this.#origin))) {
        return this.#failure("origin_denied", "navigation origin is not approved");
      }
      if (payload.elementId &&
          (typeof payload.elementId !== "string" || !this.#elements.has(payload.elementId))) {
        return this.#failure("stale_element", "element id is stale or was not visibly observed");
      }
    }
    const requestBytes = bytes(request);
    if (this.#totalBytes + requestBytes > this.#limits.maxTotalBytes) {
      return this.#failure("byte_limit", "browser journey total byte bound exceeded");
    }
    this.#sequence = sequence;
    this.#steps += 1;
    this.#totalBytes += requestBytes;

    let responsePromise: Promise<unknown>;
    try {
      responsePromise = this.#transport.request(request);
    } catch (error) {
      this.#failed = true;
      return this.#failure("transport_error", error instanceof Error ? error.message : "transport failed");
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("deadline_exceeded")), Math.max(1, deadline - this.#now()));
    });
    let raw: unknown;
    try {
      raw = await Promise.race([responsePromise, timeout]);
      // A late rejection must not become an unhandled rejection after timeout.
      void responsePromise.catch(() => undefined);
    } catch (error) {
      if (timer) clearTimeout(timer);
      const message = error instanceof Error ? error.message : "transport failed";
      this.#failed = true;
      return this.#failure(message === "deadline_exceeded" ? "deadline_exceeded" : "transport_error", message);
    }
    if (timer) clearTimeout(timer);
    const responseBytes = bytes(raw);
    if (this.#totalBytes + responseBytes > this.#limits.maxTotalBytes) {
      this.#failed = true;
      return this.#failure("byte_limit", "browser journey total byte bound exceeded");
    }
    this.#totalBytes += responseBytes;
    const decoded = validateBrowserJourneyResponse(
      raw,
      request,
      this.#limits.maxFrameBytes,
      this.#limits.maxCaptureBytes,
    );
    if (!decoded.ok) {
      this.#failed = true;
      return this.#failure(decoded.code, decoded.error);
    }
    const response = decoded.response;
    if (!response.ok) {
      return this.#failure(response.code ?? "runner_error", response.error ?? "browser runner rejected the request");
    }

    if (operation === "prepare") {
      const origin = validOrigin(payload.origin);
      const build = text(payload.expectedBuild, 200);
      const prepared = origin && build ? parsePrepared(response.value, origin, build) : undefined;
      if (!prepared) {
        this.#failed = true;
        return this.#failure("readiness_mismatch", "runner readiness/build/origin did not match the request");
      }
      this.#origin = origin;
      this.#expectedBuild = build;
      this.#prepared = true;
    } else if (operation === "observe") {
      const observation = parseObservation(response.value, this.#limits.maxCaptureBytes);
      if (!observation || (this.#origin && !sameOrigin(observation.url, this.#origin))) {
        this.#failed = true;
        return this.#failure("invalid_observation", "observation is malformed or outside the approved origin");
      }
      this.#elements = new Set(observation.elements.map((element) => element.id));
      this.#observationToken = response.observationToken;
      return { ok: true, value: observation, sequence, observationToken: this.#observationToken };
    } else if (operation === "act") {
      if (isRecord(response.value) && response.value.accepted === false) {
        return this.#failure("action_rejected", "browser runner did not accept the action");
      }
    } else if (operation === "reset") {
      this.#elements.clear();
      this.#actions.clear();
    } else if (operation === "stop") {
      this.#stopped = true;
    }
    if (["prepare", "reset"].includes(operation)) this.#observationToken = response.observationToken;
    return { ok: true, value: response.value, sequence, observationToken: this.#observationToken };
  }

  prepare(input: { origin: string; expectedBuild: string; timeoutMs?: number }): Promise<BrowserJourneyResult<BrowserJourneyPrepared>> {
    return this.#request("prepare", { origin: input.origin, expectedBuild: input.expectedBuild }, input.timeoutMs) as Promise<BrowserJourneyResult<BrowserJourneyPrepared>>;
  }

  observe(input: { capture?: boolean; timeoutMs?: number } = {}): Promise<BrowserJourneyResult<BrowserJourneyObservation>> {
    const payload: Record<string, unknown> = {};
    if (input.capture !== undefined) payload.capture = input.capture;
    return this.#request("observe", payload, input.timeoutMs) as Promise<BrowserJourneyResult<BrowserJourneyObservation>>;
  }

  act(input: {
    action: "navigate" | "click" | "fill" | "press" | "wait";
    elementId?: string;
    value?: string;
    url?: string;
    timeoutMs?: number;
  }): Promise<BrowserJourneyResult> {
    const payload: Record<string, unknown> = { action: input.action };
    if (input.elementId !== undefined) payload.elementId = input.elementId;
    if (input.value !== undefined) payload.value = input.value;
    if (input.url !== undefined) payload.url = input.url;
    const key = canonical(payload);
    if (this.#actions.has(key)) return Promise.resolve(this.#failure("duplicate_action", "duplicate browser action"));
    this.#actions.add(key);
    return this.#request("act", payload, input.timeoutMs);
  }

  reset(input: { freshContext?: boolean; timeoutMs?: number } = {}): Promise<BrowserJourneyResult> {
    const payload: Record<string, unknown> = {};
    if (input.freshContext !== undefined) payload.freshContext = input.freshContext;
    return this.#request("reset", payload, input.timeoutMs);
  }

  async stop(timeoutMs?: number): Promise<BrowserJourneyResult> {
    const result = await this.#request("stop", {}, timeoutMs);
    this.#stopped = true;
    return result;
  }

  async dispose(): Promise<BrowserJourneyResult> {
    if (this.#disposed) return { ok: true, value: undefined, sequence: this.#sequence, observationToken: this.#observationToken };
    // Stop new actions immediately, but retain a retryable transport cleanup
    // if the host reports a failure. A repeated dispose never repeats an action.
    this.#stopped = true;
    let result: BrowserJourneyResult;
    if (this.#prepared && !this.#disposeRequested) {
      result = await this.#request("dispose", {});
      this.#disposeRequested = true;
    } else {
      result = { ok: true, value: undefined, sequence: this.#sequence, observationToken: this.#observationToken };
    }
    try {
      await this.#transport.dispose?.();
    } catch (error) {
      return this.#failure("cleanup_error", error instanceof Error ? error.message : "transport cleanup failed");
    }
    this.#disposed = true;
    return result;
  }
}

export function createBrowserJourneyAdapter(options: BrowserJourneyAdapterOptions): BrowserJourneyAdapter {
  return new BrowserJourneyAdapter(options);
}
