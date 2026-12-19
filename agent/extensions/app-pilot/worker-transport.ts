/**
 * Closed transport between the AppPilot host and an isolated worker process.
 *
 * The transport carries only bounded, closed commands. There is no arbitrary
 * shell, file access or general-purpose remote desktop surface. Every message
 * is authenticated with a per-run channel key and bound to sender/recipient,
 * session, sequence, operation id, attempt, command and deadline. Operation ids
 * make duplicate submission idempotent and settlement queryable after a lost
 * reply; an ambiguous action is never automatically resent.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export const WORKER_TRANSPORT_VERSION = 1 as const;
export const WORKER_MAX_FRAME_BYTES = 64 * 1024;
export const WORKER_MAX_PAYLOAD_BYTES = 32 * 1024;
/** Bounded visual observation replies travel separately from small control messages. */
export const WORKER_MAX_REPLY_FRAME_BYTES = 1024 * 1024;
export const WORKER_MAX_REPLY_PAYLOAD_BYTES = 512 * 1024;
export const WORKER_COMMANDS = Object.freeze(["hello", "capabilities", "reserve", "launch", "attach", "inspect", "capture", "act", "verify", "release", "cancel", "receipt", "heartbeat"] as const);
export type WorkerCommand = (typeof WORKER_COMMANDS)[number];
export type WorkerTransportKind = "loopback-simulated" | "pinned-guest";

export type WorkerRequest = Readonly<{
  version: 1;
  session: string;
  sender: string;
  recipient: string;
  sequence: number;
  operationId: string;
  attempt: string;
  command: WorkerCommand;
  payload: Readonly<Record<string, unknown>>;
  deadlineMonoMs: number;
}>;
export type WorkerReply = Readonly<{
  version: 1;
  session: string;
  sender: string;
  recipient: string;
  sequence: number;
  operationId: string;
  command: WorkerCommand;
  status: "ok" | "accepted" | "denied" | "error" | "unresolved";
  code: string;
  payload?: Readonly<Record<string, unknown>>;
  receipt?: Readonly<Record<string, unknown>>;
}>;
export type SignedWorkerRequest = Readonly<{ request: WorkerRequest; signature: string }>;
export type SignedWorkerReply = Readonly<{ reply: WorkerReply; signature: string }>;

export class WorkerTransportError extends Error {
  readonly code: string;
  readonly sessionLost: boolean;
  constructor(code: string, message = code, sessionLost = false) { super(`${code}: ${message}`); this.name = "WorkerTransportError"; this.code = code; this.sessionLost = sessionLost; }
}

const TEXT = /^[A-Za-z0-9_.:-]{1,160}$/u;
const OPID = /^[A-Za-z0-9_.:-]{8,128}$/u;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const HEX64 = /^[a-f0-9]{64}$/u;
const PAYLOAD_FIELDS: Readonly<Record<WorkerCommand, readonly string[]>> = Object.freeze({
  hello: [], capabilities: [],
  reserve: ["targetRef", "environmentId", "documentRef", "controlRef", "leaseGeneration"],
  launch: ["targetRef", "appId", "environmentId", "disposableData"],
  attach: ["targetRef", "environmentId"],
  inspect: ["targetRef", "documentRef", "controlRef"],
  capture: ["targetRef", "documentRef", "controlRef"],
  act: ["targetRef", "documentRef", "controlRef", "operation", "text", "x", "y", "endX", "endY", "amount", "chord", "leaseGeneration"],
  verify: ["targetRef", "documentRef", "controlRef", "expectedText", "predicate"],
  release: ["targetRef", "leaseGeneration"],
  cancel: ["targetRef", "leaseGeneration", "reason"],
  receipt: ["operationId"],
  heartbeat: ["leaseGeneration"],
});
/** Exhaustive closed act-operation -> semantics mapping; unknown operations never dispatch. */
export const WORKER_ACT_OPERATION_SEMANTICS: Readonly<Record<string, "inspect" | "set-empty-text" | "keystrokes" | "pointer" | "lifecycle">> = Object.freeze({
  "set-empty-text": "set-empty-text",
  type: "keystrokes", key: "keystrokes", chord: "keystrokes", keys: "keystrokes",
  click: "pointer", doubleClick: "pointer", rightClick: "pointer", drag: "pointer", scroll: "pointer", move: "pointer",
  focus: "lifecycle", wait: "lifecycle",
});
export function isWorkerActOperation(value: unknown): value is string {
  return typeof value === "string" && Object.hasOwn(WORKER_ACT_OPERATION_SEMANTICS, value);
}
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const has = (value: unknown, re: RegExp): value is string => typeof value === "string" && re.test(value);
const int = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const validatePayload = (command: WorkerCommand, payload: unknown): boolean => {
  if (!isObject(payload)) return false;
  const allowed = PAYLOAD_FIELDS[command];
  if (!allowed) return false;
  if (Object.keys(payload).some((key) => !allowed.includes(key))) return false;
  for (const [key, value] of Object.entries(payload)) {
    if (value === undefined) continue;
    if (key === "x" || key === "y" || key === "endX" || key === "endY" || key === "leaseGeneration") { if (!int(value) || Math.abs(value as number) > 100_000) return false; continue; }
    if (key === "amount") { if (!int(value) || value === 0 || Math.abs(value as number) > 1200) return false; continue; }
    if (key === "disposableData") { if (typeof value !== "boolean") return false; continue; }
    if (key === "text" || key === "expectedText" || key === "predicate" || key === "operation" || key === "reason" || key === "appId" || key === "targetRef" || key === "environmentId" || key === "documentRef" || key === "controlRef" || key === "operationId") {
      if (typeof value !== "string" || value.length === 0 || value.length > 4096) return false;
      if (key === "operation" && !isWorkerActOperation(value)) return false;
      continue;
    }
    if (key === "chord") { if (!Array.isArray(value) || value.length > 4 || value.some((item) => typeof item !== "string" || item.length > 32)) return false; continue; }
    return false;
  }
  try { if (Buffer.byteLength(JSON.stringify(payload), "utf8") > WORKER_MAX_PAYLOAD_BYTES) return false; } catch { return false; }
  return true;
};
const REQUEST_FIELDS = ["version", "session", "sender", "recipient", "sequence", "operationId", "attempt", "command", "payload", "deadlineMonoMs"] as const;
export function validateWorkerRequest(value: unknown): { ok: true; request: WorkerRequest } | { ok: false; code: string } {
  if (!isObject(value)) return { ok: false, code: "REQUEST_INVALID" };
  if (Object.keys(value).some((key) => !(REQUEST_FIELDS as readonly string[]).includes(key)) || REQUEST_FIELDS.some((key) => !Object.hasOwn(value, key))) return { ok: false, code: "REQUEST_FIELDS_INVALID" };
  if (value.version !== WORKER_TRANSPORT_VERSION) return { ok: false, code: "PROTOCOL_VERSION_MISMATCH" };
  if (!has(value.session, TEXT) || !has(value.sender, TEXT) || !has(value.recipient, TEXT) || !has(value.attempt, TEXT) || !has(value.operationId, OPID)) return { ok: false, code: "IDENTITY_INVALID" };
  if (!int(value.sequence) || (value.sequence as number) < 1 || !int(value.deadlineMonoMs) || (value.deadlineMonoMs as number) <= 0) return { ok: false, code: "SEQUENCE_OR_DEADLINE_INVALID" };
  if (typeof value.command !== "string" || !(WORKER_COMMANDS as readonly string[]).includes(value.command)) return { ok: false, code: "UNKNOWN_COMMAND" };
  if (!validatePayload(value.command as WorkerCommand, value.payload)) return { ok: false, code: "PAYLOAD_INVALID" };
  // SAFETY: every required field, closed key set, version, identity, command and payload were validated above.
  return { ok: true, request: value as unknown as WorkerRequest };
}
const REPLY_FIELDS = ["version", "session", "sender", "recipient", "sequence", "operationId", "command", "status", "code", "payload", "receipt"] as const;
export function validateWorkerReply(value: unknown, request?: Pick<WorkerRequest, "session" | "sender" | "recipient" | "sequence" | "operationId" | "command">): { ok: true; reply: WorkerReply } | { ok: false; code: string } {
  if (!isObject(value)) return { ok: false, code: "REPLY_INVALID" };
  if (Object.keys(value).some((key) => !(REPLY_FIELDS as readonly string[]).includes(key)) || ["version", "session", "sender", "recipient", "sequence", "operationId", "command", "status", "code"].some((key) => !Object.hasOwn(value, key))) return { ok: false, code: "REPLY_FIELDS_INVALID" };
  if (value.version !== WORKER_TRANSPORT_VERSION) return { ok: false, code: "PROTOCOL_VERSION_MISMATCH" };
  if (!has(value.session, TEXT) || !has(value.sender, TEXT) || !has(value.recipient, TEXT) || !has(value.operationId, OPID) || !int(value.sequence) || (value.sequence as number) < 1) return { ok: false, code: "REPLY_IDENTITY_INVALID" };
  if (!["ok", "accepted", "denied", "error", "unresolved"].includes(value.status as string) || !has(value.code, CODE)) return { ok: false, code: "REPLY_STATUS_INVALID" };
  if (typeof value.command !== "string" || !(WORKER_COMMANDS as readonly string[]).includes(value.command)) return { ok: false, code: "UNKNOWN_COMMAND" };
  if (value.payload !== undefined && (!isObject(value.payload) || Buffer.byteLength(JSON.stringify(value.payload), "utf8") > WORKER_MAX_REPLY_PAYLOAD_BYTES)) return { ok: false, code: "REPLY_PAYLOAD_INVALID" };
  if (value.command === "capture" && value.payload && typeof value.payload.imageBase64 === "string" && value.payload.imageBase64.length > 700_000) return { ok: false, code: "REPLY_PAYLOAD_INVALID" };
  if (value.receipt !== undefined && !isObject(value.receipt)) return { ok: false, code: "REPLY_RECEIPT_INVALID" };
  if (request) {
    if (value.session !== request.session || value.sender !== request.recipient || value.recipient !== request.sender || value.sequence !== request.sequence || value.operationId !== request.operationId || value.command !== request.command) return { ok: false, code: "REPLY_BINDING_MISMATCH" };
  }
  // SAFETY: the closed reply envelope, identity binding, status/code, command and payload were validated above.
  return { ok: true, reply: value as unknown as WorkerReply };
}
export function canonicalWorkerValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalWorkerValue).join(",")}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalWorkerValue(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export function canonicalWorkerRequest(request: WorkerRequest): string { return canonicalWorkerValue(request); }
export function signWorkerRequest(request: WorkerRequest, key: Uint8Array): string {
  if (key.byteLength !== 32) throw new TypeError("worker channel key must be 32 bytes");
  return createHmac("sha256", key).update(canonicalWorkerRequest(request), "utf8").digest("hex");
}
export function verifyWorkerRequest(request: WorkerRequest, signature: string, key: Uint8Array): boolean {
  try {
    if (key.byteLength !== 32 || !HEX64.test(signature)) return false;
    return timingSafeEqual(Buffer.from(signWorkerRequest(request, key), "hex"), Buffer.from(signature, "hex"));
  } catch { return false; }
}
export function canonicalWorkerReply(reply: WorkerReply): string { return canonicalWorkerValue(reply); }
export function signWorkerReply(reply: WorkerReply, key: Uint8Array): string {
  if (key.byteLength !== 32) throw new TypeError("worker channel key must be 32 bytes");
  return createHmac("sha256", key).update(canonicalWorkerReply(reply), "utf8").digest("hex");
}
export function verifyWorkerReply(reply: WorkerReply, signature: string, key: Uint8Array): boolean {
  try {
    if (key.byteLength !== 32 || !HEX64.test(signature)) return false;
    return timingSafeEqual(Buffer.from(signWorkerReply(reply, key), "hex"), Buffer.from(signature, "hex"));
  } catch { return false; }
}

export function encodeWorkerFrame(value: unknown, maximum = WORKER_MAX_FRAME_BYTES): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length === 0 || body.length > maximum) throw new WorkerTransportError("FRAME_TOO_LARGE");
  const frame = Buffer.allocUnsafe(body.length + 4);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}
export function decodeWorkerFrame(bytes: Buffer, maximum = WORKER_MAX_FRAME_BYTES): Record<string, unknown> {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) throw new WorkerTransportError("FRAME_TRUNCATED");
  const length = bytes.readUInt32BE(0);
  if (length === 0 || length > maximum || bytes.length !== length + 4) throw new WorkerTransportError("FRAME_LENGTH_INVALID");
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(4))); } catch { throw new WorkerTransportError("FRAME_JSON_INVALID"); }
  if (!isObject(parsed)) throw new WorkerTransportError("FRAME_INVALID");
  return parsed;
}
export class WorkerFrameDecoder {
  #buffer = Buffer.alloc(0);
  readonly #maximum: number;
  constructor(maximum = WORKER_MAX_REPLY_FRAME_BYTES) { this.#maximum = maximum; }
  push(chunk: Buffer): Buffer[] {
    if (chunk.length > this.#maximum + 4 || this.#buffer.length + chunk.length > this.#maximum + 4) { this.#buffer = Buffer.alloc(0); throw new WorkerTransportError("UNSOLICITED_OR_OVERSIZED_OUTPUT"); }
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const frames: Buffer[] = [];
    while (this.#buffer.length >= 4) {
      const length = this.#buffer.readUInt32BE(0);
      if (length === 0 || length > this.#maximum) { this.#buffer = Buffer.alloc(0); throw new WorkerTransportError("FRAME_LENGTH_INVALID"); }
      if (this.#buffer.length < length + 4) break;
      frames.push(this.#buffer.subarray(4, length + 4));
      this.#buffer = this.#buffer.subarray(length + 4);
    }
    return frames;
  }
  finish(): void { if (this.#buffer.length !== 0) throw new WorkerTransportError("FRAME_TRUNCATED_AT_EOF"); }
}

export interface WorkerTransport {
  readonly kind: WorkerTransportKind;
  readonly identity: Readonly<{ session: string; hostId: string; workerId: string; workerIdentityDigest?: string; packageDigest?: string; pinned: boolean }>;
  request(command: WorkerCommand, payload: Readonly<Record<string, unknown>>, operationId: string, attempt: string): Promise<{ reply: WorkerReply; raw: SignedWorkerReply }>;
  /** Optional automatic handshake trigger used by transports that perform hello before the first request. */
  ensureHandshake?(): Promise<void>;
  queryReceipt(operationId: string): Promise<{ reply: WorkerReply; raw: SignedWorkerReply }>;
  close(): Promise<void>;
  /** True only when the transport is a separately provisioned pinned guest. */
  isPinnedGuest(): boolean;
}

export type FramedWorkerTransportOptions = Readonly<{
  kind: WorkerTransportKind;
  executable: string;
  args?: readonly string[];
  spawnProcess?: typeof spawn;
  channelKey: Uint8Array;
  session: string;
  hostId: string;
  workerId: string;
  pinnedWorkerDigest?: string;
  expectedPackageDigest?: string;
  timeoutMs?: number;
  now?: () => number;
  env?: Readonly<Record<string, string>>;
}>;

/** Real second-process framed-pipe adapter. It never starts a desktop guardian or falls back locally. */
export class FramedWorkerTransport implements WorkerTransport {
  readonly kind: WorkerTransportKind;
  readonly #options: FramedWorkerTransportOptions;
  readonly #key: Uint8Array;
  #proc: ChildProcessWithoutNullStreams | undefined;
  #sequence = 0;
  #busy = false;
  #closed = false;
  #decoder = new WorkerFrameDecoder(WORKER_MAX_REPLY_FRAME_BYTES);
  #stderr = "";
  #workerIdentityDigest: string | undefined;
  #packageDigest: string | undefined;
  #helloDone = false;

  constructor(options: FramedWorkerTransportOptions) {
    if (!options || options.channelKey.byteLength !== 32 || !has(options.session, TEXT) || !has(options.hostId, TEXT) || !has(options.workerId, TEXT)) throw new TypeError("framed worker transport requires bounded identity and 32-byte key");
    if (options.pinnedWorkerDigest !== undefined && !HEX64.test(options.pinnedWorkerDigest)) throw new TypeError("pinned worker digest must be 64 lowercase hex");
    if (options.kind === "pinned-guest" && !options.pinnedWorkerDigest) throw new TypeError("pinned guest transport requires an operator-configured pinned worker digest");
    if (options.kind === "loopback-simulated" && options.pinnedWorkerDigest !== undefined) throw new TypeError("loopback transport cannot claim a pinned isolation identity");
    this.#options = options;
    this.kind = options.kind;
    this.#key = Uint8Array.from(options.channelKey);
  }

  get identity() {
    return Object.freeze({
      session: this.#options.session, hostId: this.#options.hostId, workerId: this.#options.workerId,
      ...(this.#workerIdentityDigest ? { workerIdentityDigest: this.#workerIdentityDigest } : {}),
      ...(this.#packageDigest ? { packageDigest: this.#packageDigest } : {}),
      pinned: this.kind === "pinned-guest" && this.#options.pinnedWorkerDigest !== undefined,
    });
  }
  isPinnedGuest(): boolean { return this.kind === "pinned-guest"; }

  #ensureStarted(): void {
    if (this.#proc || this.#closed) return;
    const spawnProcess = this.#options.spawnProcess ?? spawn;
    this.#proc = spawnProcess(this.#options.executable, [...(this.#options.args ?? [])], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false,
      env: { ...process.env, ...(this.#options.env ?? {}), APP_PILOT_GUEST_CHANNEL_KEY: Buffer.from(this.#key).toString("hex") },
    }) as ChildProcessWithoutNullStreams;
    this.#proc.once("exit", () => { this.#closed = true; });
    this.#proc.stderr.on("data", (chunk: Buffer) => { this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-512); });
  }

  async #rawRequest(command: WorkerCommand, payload: Readonly<Record<string, unknown>>, operationId: string, attempt: string): Promise<{ reply: WorkerReply; raw: SignedWorkerReply }> {
    if (this.#closed) throw new WorkerTransportError("WORKER_TRANSPORT_CLOSED", "worker transport is closed", true);
    if (this.#busy) throw new WorkerTransportError("WORKER_TRANSPORT_BUSY");
    this.#busy = true;
    try {
      this.#ensureStarted();
      const proc = this.#proc!;
      const now = this.#options.now ?? (() => Date.now());
      const request: WorkerRequest = Object.freeze({
        version: WORKER_TRANSPORT_VERSION, session: this.#options.session, sender: this.#options.hostId, recipient: this.#options.workerId,
        sequence: ++this.#sequence, operationId, attempt, command, payload,
        deadlineMonoMs: now() + (this.#options.timeoutMs ?? 5_000),
      });
      const validated = validateWorkerRequest(request);
      if (!validated.ok) throw new WorkerTransportError(validated.code);
      const signature = signWorkerRequest(request, this.#key);
      const frame = encodeWorkerFrame({ request, signature });
      const timeoutMs = this.#options.timeoutMs ?? 5_000;
      const rawBytes = await new Promise<Buffer>((resolve, reject) => {
        let settled = false;
        const cleanup = () => { clearTimeout(timer); proc.stdout.off("data", onData); proc.stdout.off("end", onEnd); proc.stdout.off("error", onError); proc.off("exit", onExit); };
        const finish = (error: Error | undefined, value?: Buffer) => { if (settled) return; settled = true; cleanup(); if (error) reject(error); else resolve(value!); };
        const onData = (chunk: Buffer) => {
          try {
            const frames = this.#decoder.push(chunk);
            if (frames.length > 1) throw new WorkerTransportError("UNSOLICITED_WORKER_OUTPUT");
            if (frames.length === 1) { this.#decoder.finish(); finish(undefined, frames[0]!); }
          } catch (error) { finish(error instanceof WorkerTransportError ? error : new WorkerTransportError("WORKER_OUTPUT_INVALID")); }
        };
        const onEnd = () => finish(new WorkerTransportError("WORKER_CONNECTION_LOST", "worker stdout ended", true));
        const onError = (error: Error) => finish(new WorkerTransportError("WORKER_CONNECTION_LOST", error.message, true));
        const onExit = () => finish(new WorkerTransportError("WORKER_CONNECTION_LOST", "worker exited", true));
        const timer = setTimeout(() => finish(new WorkerTransportError("WORKER_REPLY_TIMEOUT", "worker reply deadline exceeded", true)), timeoutMs);
        timer.unref?.();
        proc.stdout.on("data", onData); proc.stdout.once("end", onEnd); proc.stdout.once("error", onError); proc.once("exit", onExit);
        proc.stdin.write(frame, (error) => { if (error) finish(new WorkerTransportError("WORKER_CONNECTION_LOST", error.message, true)); });
      }).catch((error: unknown) => {
        // Any transport uncertainty terminates this worker session; no automatic resend.
        this.#dispose();
        throw error instanceof WorkerTransportError ? error : new WorkerTransportError("WORKER_CONNECTION_LOST", "worker transport failed", true);
      });
      let value: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes));
        if (!isObject(parsed)) throw new WorkerTransportError("REPLY_FRAME_INVALID");
        value = parsed;
      } catch (error) { throw error instanceof WorkerTransportError ? error : new WorkerTransportError("REPLY_FRAME_INVALID"); }
      const keys = Object.keys(value);
      if (keys.some((key) => key !== "reply" && key !== "signature") || !value.reply || typeof value.signature !== "string") throw new WorkerTransportError("REPLY_ENVELOPE_INVALID");
      const parsed = validateWorkerReply(value.reply, request);
      if (!parsed.ok) throw new WorkerTransportError(parsed.code);
      if (!verifyWorkerReply(parsed.reply, value.signature, this.#key)) throw new WorkerTransportError("REPLY_AUTHENTICATION_FAILED");
      const signed: SignedWorkerReply = Object.freeze({ reply: parsed.reply, signature: value.signature });
      return { reply: parsed.reply, raw: signed };
    } finally { this.#busy = false; }
  }

  async #handshake(): Promise<void> {
    if (this.#helloDone) return;
    const hello = await this.#rawRequest("hello", {}, `hello-${this.#options.hostId}-${this.#options.workerId}`, "hello-attempt");
    if (hello.reply.status !== "ok") throw new WorkerTransportError(hello.reply.code || "WORKER_HELLO_REFUSED");
    const payload = hello.reply.payload ?? {};
    if (payload.protocol !== WORKER_TRANSPORT_VERSION) throw new WorkerTransportError("PROTOCOL_VERSION_MISMATCH");
    if (payload.simulated === true && this.kind === "pinned-guest") throw new WorkerTransportError("PINNED_GUEST_CANNOT_BE_SIMULATED");
    if (typeof payload.workerIdentityDigest !== "string" || !HEX64.test(payload.workerIdentityDigest)) throw new WorkerTransportError("WORKER_IDENTITY_UNVERIFIED");
    if (typeof payload.packageDigest !== "string" || !HEX64.test(payload.packageDigest)) throw new WorkerTransportError("WORKER_PACKAGE_DIGEST_UNVERIFIED");
    this.#workerIdentityDigest = payload.workerIdentityDigest;
    this.#packageDigest = payload.packageDigest;
    if (this.kind === "pinned-guest") {
      if (payload.workerIdentityDigest !== this.#options.pinnedWorkerDigest) throw new WorkerTransportError("WORKER_PIN_MISMATCH");
      if (this.#options.expectedPackageDigest !== undefined && payload.packageDigest !== this.#options.expectedPackageDigest) throw new WorkerTransportError("WORKER_PACKAGE_DIGEST_MISMATCH");
      if (payload.isolationSelfDeclared === true && payload.independentEvidence !== true) throw new WorkerTransportError("WORKER_SELF_DECLARED_ISOLATION_REJECTED");
    }
    this.#helloDone = true;
  }

  async ensureHandshake(): Promise<void> { await this.#handshake(); }
  async request(command: WorkerCommand, payload: Readonly<Record<string, unknown>>, operationId: string, attempt: string): Promise<{ reply: WorkerReply; raw: SignedWorkerReply }> {
    if (command === "hello") throw new WorkerTransportError("HELLO_IS_AUTOMATIC");
    await this.#handshake();
    return this.#rawRequest(command, payload, operationId, attempt);
  }
  async queryReceipt(operationId: string): Promise<{ reply: WorkerReply; raw: SignedWorkerReply }> {
    if (!has(operationId, OPID)) throw new WorkerTransportError("OPERATION_ID_INVALID");
    await this.#handshake();
    return this.#rawRequest("receipt", { operationId }, `receipt-${operationId}`.slice(0, 128), "receipt-query");
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    // Best-effort cancel/stop is never sent automatically after an ambiguous request.
    this.#dispose();
  }
  #dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#key.fill(0);
    try { this.#proc?.stdin.destroy(); this.#proc?.stdout.destroy(); this.#proc?.kill(); } catch { /* disposable worker */ }
  }
  stderrSummary(): string { return this.#stderr; }
}

export type PinnedGuestConfig = Readonly<{
  session: string;
  hostId: string;
  workerId: string;
  endpoint: string;
  allowedEndpoints: readonly string[];
  pinnedWorkerDigest: string;
  expectedPackageDigest?: string;
  channelKey: Uint8Array;
  connect: (endpoint: string) => Promise<ChildProcessWithoutNullStreams>;
  timeoutMs?: number;
  now?: () => number;
}>;

/** Real guest adapter. Endpoint and identity come only from operator configuration; no arbitrary shell/file access. */
export function createPinnedGuestTransport(config: PinnedGuestConfig): WorkerTransport {
  if (!config || !has(config.endpoint, /^[A-Za-z0-9_.:/-]{1,256}$/u) || !Array.isArray(config.allowedEndpoints) || !config.allowedEndpoints.includes(config.endpoint)) throw new WorkerTransportError("GUEST_ENDPOINT_NOT_ALLOWED");
  if (!has(config.pinnedWorkerDigest, HEX64) || typeof config.connect !== "function") throw new WorkerTransportError("GUEST_TRANSPORT_CONFIG_INVALID");
  // The connect port is an operator-provided mutually-authenticated pinned channel; the
  // transport still verifies the worker handshake identity/package digest and HMAC frames.
  return new (class PinnedBridge implements WorkerTransport {
    readonly kind = "pinned-guest" as const;
    #inner: FramedWorkerTransport | undefined;
    // Configured identity is known before any connection; qualification must not
    // dereference an uninitialized inner transport.
    readonly #configuredIdentity = Object.freeze({
      session: config.session, hostId: config.hostId, workerId: config.workerId, pinned: true,
    });
    get identity() { return this.#inner ? this.#inner.identity : this.#configuredIdentity; }
    isPinnedGuest() { return true; }
    async #ensure() {
      if (this.#inner) return this.#inner;
      let proc: ChildProcessWithoutNullStreams;
      try { proc = await config.connect(config.endpoint); }
      catch (error) { throw new WorkerTransportError("WORKER_CONNECT_FAILED", error instanceof Error ? error.message : "configured guest connection failed", true); }
      if (!proc || !proc.stdin || !proc.stdout) throw new WorkerTransportError("WORKER_CONNECT_FAILED", "configured guest connection returned no framed streams", true);
      this.#inner = new FramedWorkerTransport({ kind: "pinned-guest", executable: config.endpoint, args: [], spawnProcess: (() => proc) as any, channelKey: config.channelKey, session: config.session, hostId: config.hostId, workerId: config.workerId, pinnedWorkerDigest: config.pinnedWorkerDigest, ...(config.expectedPackageDigest ? { expectedPackageDigest: config.expectedPackageDigest } : {}), ...(config.timeoutMs ? { timeoutMs: config.timeoutMs } : {}), ...(config.now ? { now: config.now } : {}) });
      return this.#inner;
    }
    async ensureHandshake() { await (await this.#ensure()).ensureHandshake(); }
    async request(command: WorkerCommand, payload: Readonly<Record<string, unknown>>, operationId: string, attempt: string) { return (await this.#ensure()).request(command, payload, operationId, attempt); }
    async queryReceipt(operationId: string) { return (await this.#ensure()).queryReceipt(operationId); }
    async close() { await this.#inner?.close(); }
  })();
}
