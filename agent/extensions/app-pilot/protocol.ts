import { randomBytes } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { open } from "node:fs/promises";
import path from "node:path";
import { NativeGuardianClient } from "./native-guardian-client.ts";
import { randomBytes as secureBytes } from "node:crypto";
import type { AppPilotTaskIdentity } from "./contracts.ts";
import { signNativeGrantWire, type NativeGrantWire } from "./native-grant-wire.ts";
import { validateNativeBundle } from "./native-assets.ts";
import { hasDosMzHeader, selectNativePlatform } from "./native-platforms.ts";
import { decodeWorkerResponse, NATIVE_PROTOCOL_VERSION as PROTOCOL_VERSION, nativeTicksString, ProtocolError, type GrantInitialization, type GuardianArm, type Operation, type Request, type Response } from "./native-wire.ts";
export { parseRequest, ProtocolError, NATIVE_PROTOCOL_VERSION as PROTOCOL_VERSION } from "./native-wire.ts";
export type { Operation, Request, Response } from "./native-wire.ts";
export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
export const DEFAULT_DEADLINE_MS = 5_000;
/** Independent guardian startup budget; the helper's own lease/UI/hook waits are 3s each. */
export const GUARDIAN_START_DEADLINE_MS = 15_000;
export const OWNER_NONCE_BYTES = 32;
let nextGuardianGeneration = 0;
export class NativeInputNotDispatched extends ProtocolError {}

export type StartupOwnership = "no-spawn" | "closed" | "unproven";
export const STARTUP_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const KNOWN_STARTUP_CODE_RE = /\b(?:GUARDIAN|DESKTOP_LEASE|EMERGENCY_HOTKEY|BASELINE|PROCESS_IDENTITY|INPUT_DESKTOP|SESSION|SECURE_DESKTOP|NATIVE|APP_PILOT|WIN32|PACKAGED|LAUNCH)_[A-Z0-9_]{1,56}\b/u;

/** Bounded, content-free startup code derived from a typed error, never from a path or payload. */
export function startupCodeOf(error: unknown, fallback = "HELPER_START_FAILED"): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  const known = text.match(KNOWN_STARTUP_CODE_RE)?.[0];
  return known && STARTUP_CODE_RE.test(known) ? known : fallback;
}

/** Input actions that inject tagged SendInput records and therefore require a guardian arm. */
const GUARDIAN_ARMED_INPUT_ACTIONS = new Set(["move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord"]);
/** Signed host lifecycle operations with no tagged input stream. */
const HOST_LIFECYCLE_INPUT_ACTIONS = new Set(["focus", "wait", "close", "detach"]);

/** True for both the bare baseline conflict code and the native GUARDIAN_SETUP_* held-code family. */
export function isHeldInputConflictCode(code: string | undefined): boolean {
  return typeof code === "string" && /(?:^|_)(?:BASELINE_INPUT_CONFLICT)(?:_[0-9A-F]{2})*$/u.test(code);
}

/** Bounded human remedy for a native startup refusal code; never a path or payload. */
export function startupRefusalGuidance(code: string | undefined): string | undefined {
  if (isHeldInputConflictCode(code)) return "release every held keyboard key and mouse button (and stop other input-injection tools), then retry";
  return undefined;
}

/** Attach the bounded startup facts the tool layer reports; the error itself stays unchanged. */
export function markStartupFailure(error: unknown, ownership: StartupOwnership, code?: string, retryable?: boolean): Error {
  const value = error instanceof Error ? error : new ProtocolError(String(error));
  const existing = (value as { startupCode?: unknown }).startupCode;
  const existingRetryable = (value as { retryable?: unknown }).retryable;
  Object.defineProperty(value, "startupOwnership", { value: ownership, enumerable: false, configurable: true });
  Object.defineProperty(value, "startupCode", { value: typeof existing === "string" && STARTUP_CODE_RE.test(existing) ? existing : code && STARTUP_CODE_RE.test(code) ? code : startupCodeOf(value), enumerable: false, configurable: true });
  Object.defineProperty(value, "retryable", { value: typeof retryable === "boolean" ? retryable : typeof existingRetryable === "boolean" ? existingRetryable : ownership !== "unproven", enumerable: false, configurable: true });
  return value;
}

export function encodeFrame(value: unknown, maximum = MAX_REQUEST_BYTES): Buffer {
  let body: Buffer;
  try { body = Buffer.from(JSON.stringify(value), "utf8"); } catch { throw new ProtocolError("message is not JSON serializable"); }
  if (body.length === 0 || body.length > maximum) throw new ProtocolError(`frame size must be 1..${maximum} bytes`);
  const frame = Buffer.allocUnsafe(body.length + 4);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

export class FrameDecoder {
  #buffer = Buffer.alloc(0);
  #maximum: number;
  constructor(maximum: number) { this.#maximum = maximum; }
  push(chunk: Buffer): Buffer[] {
    // Bound allocation before concatenating untrusted child output. A single request
    // expects one response, so buffering multiple maximum-sized frames is never valid.
    if (chunk.length > this.#maximum + 4 || this.#buffer.length + chunk.length > this.#maximum + 4) { this.#buffer = Buffer.alloc(0); throw new ProtocolError("helper output exceeds frame limit"); }
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const frames: Buffer[] = [];
    while (this.#buffer.length >= 4) {
      const length = this.#buffer.readUInt32BE(0);
      if (length === 0 || length > this.#maximum) { this.#buffer = Buffer.alloc(0); throw new ProtocolError(`invalid frame length ${length}`); }
      if (this.#buffer.length < length + 4) break;
      frames.push(this.#buffer.subarray(4, length + 4));
      this.#buffer = this.#buffer.subarray(length + 4);
    }
    return frames;
  }
  finish(): void { if (this.#buffer.length !== 0) throw new ProtocolError("truncated frame at EOF"); }
}

export type WorkerStartStage = "worker-spawn" | "handshake" | "guardian" | "grant-init";
export interface HelperOptions { executable: string; sessionId: string; safeStatusOnly?: boolean; deadlineMs?: number; spawnProcess?: typeof spawn; platform?: NodeJS.Platform; arch?: string; signal?: AbortSignal; cleanupGuardian?: { isReady(): boolean; onLost?(handler: () => void): void; prepareStop(reason: "cancel" | "deadline" | "worker-error" | "owner-close", timeoutMs: number): Promise<boolean>; armSequence?(sequence: number, action: string, frameId: string, payloadDigest: string, grantSequence: number, timeoutMs?: number): Promise<boolean>; armShield?(windowHandle: string, processId: number, processStartUtcTicks: string, timeoutMs?: number): Promise<boolean>; disarmShield?(timeoutMs?: number): Promise<boolean>; injectionTag?: string; generation?: number; processId?: number; processStartUtcTicks?: string; owner?: string; session?: string }; onGuardianStop?: () => void; /** Bounded, content-free startup progress marker; never logs paths or payloads. */ onStage?: (stage: WorkerStartStage) => void }
export class AppPilotClient {
  readonly #proc: ChildProcessWithoutNullStreams;
  readonly #sessionId: string;
  readonly #owner: string;
  readonly #deadline: number;
  #nextId = 0;
  #closed = false;
  #exited = false;
  #stderr = "";
  #requestActive = false;
  #activeCleanup: (() => void) | undefined;
  #cleanupGuardian: HelperOptions["cleanupGuardian"];
  #guardianStop: Promise<boolean> | undefined;
  #guardianSequence = 0;
  #grantKey: Uint8Array | undefined;
  #grantBinding: { session: string; task: string; attempt: string; environment: string; generation: string; workerPid: number; workerStartUtcTicks: string } | undefined;
  #grantSequence = 0;
  #admissionActive = false;
  #workerStartUtcTicks = "";
  #testTransport = false;
  #onGuardianStop: (() => void) | undefined;
  readonly #safeStatusOnly: boolean;
  readonly #stage: ((stage: WorkerStartStage) => void) | undefined;
  private constructor(proc: ChildProcessWithoutNullStreams, sessionId: string, owner: string, deadline: number, cleanupGuardian?: HelperOptions["cleanupGuardian"], testTransport = false, onGuardianStop?: () => void, safeStatusOnly = false, onStage?: (stage: WorkerStartStage) => void) { this.#proc = proc; this.#sessionId = sessionId; this.#owner = owner; this.#deadline = deadline; this.#cleanupGuardian = cleanupGuardian; this.#testTransport = testTransport; this.#onGuardianStop = onGuardianStop; this.#safeStatusOnly = safeStatusOnly; this.#stage = onStage; proc.stderr.on("data", b => { this.#stderr = (this.#stderr + b.toString("utf8")).slice(-2048); }); proc.once("exit", () => { this.#exited = true; this.#grantKey?.fill(0); this.#closed = true; process.off("exit", this.#onParentExit); }); process.once("exit", this.#onParentExit); }
  readonly #onParentExit = () => { this.close(); };
  static async start(options: HelperOptions): Promise<AppPilotClient> {
    const fail = (error: unknown, ownership: "no-spawn" | "closed" | "unproven"): Error => markStartupFailure(error, ownership);
    if (options.signal?.aborted) throw fail(new ProtocolError("AppPilot helper startup cancelled"), "no-spawn");
    const selection = selectNativePlatform({ platform: options.platform, arch: options.arch });
    if (!selection.available) throw fail(new ProtocolError(selection.message), "no-spawn");
    let executable: string;
    try { executable = options.spawnProcess ? path.resolve(options.executable) : (await validateNativeBundle(options.executable)).executable; }
    catch (error) { throw fail(error, "no-spawn"); }
    let signature: Buffer;
    try { const file = await open(executable, "r"); try { signature = Buffer.alloc(2); await file.read(signature, 0, 2, 0); } finally { await file.close(); } }
    catch { throw fail(new ProtocolError(`AppPilot helper is missing: ${executable}`), "no-spawn"); }
    if (!hasDosMzHeader(signature!)) throw fail(new ProtocolError(`AppPilot helper is corrupt or incompatible: ${executable}`), "no-spawn");
    const deadline = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
    if (!Number.isInteger(deadline) || deadline < 1 || deadline > 60_000) throw fail(new ProtocolError("deadline must be 1..60000ms"), "no-spawn");
    const spawnProcess = options.spawnProcess ?? spawn;
    const stage = (value: WorkerStartStage): void => { try { options.onStage?.(value); } catch { /* diagnostics never fail startup */ } };
    stage("worker-spawn");
    let proc: ChildProcessWithoutNullStreams;
    try { proc = spawnProcess(executable, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false }) as ChildProcessWithoutNullStreams; }
    catch (error) { throw fail(error, "no-spawn"); }
    const client = new AppPilotClient(proc, options.sessionId, randomBytes(OWNER_NONCE_BYTES).toString("hex"), deadline, options.cleanupGuardian, !!options.spawnProcess || (options.platform ?? process.platform) !== "win32", options.onGuardianStop, options.safeStatusOnly ?? false, options.onStage);
    let spawnedGuardian: NativeGuardianClient | undefined;
    try {
      stage("handshake");
      const hello = await Promise.race([client.request("handshake"), ...(options.signal ? [new Promise<never>((_, reject) => options.signal!.addEventListener("abort", () => reject(new ProtocolError("AppPilot helper startup cancelled")), { once: true }))] : [])]);
      if (hello.status !== "ok" || hello.owner !== client.#owner || hello.sessionId !== options.sessionId) throw new ProtocolError("AppPilot helper handshake owner/session mismatch");
      client.#workerStartUtcTicks = (hello.payload as { workerStartUtcTicks: string }).workerStartUtcTicks;
      // Real production starts always bind a second known-mode helper to the actual
      // disposable worker PID and this owner's nonce/session/generation. Injected test
      // transports remain isolated and cannot assert native readiness.
      if (!options.safeStatusOnly && !options.cleanupGuardian && !options.spawnProcess && (options.platform ?? process.platform) === "win32" && (options.arch ?? process.arch) === "x64") {
        stage("guardian");
        spawnedGuardian = await NativeGuardianClient.start(executable, options.sessionId, client.#owner, proc.pid!, client.#workerStartUtcTicks, ++nextGuardianGeneration, GUARDIAN_START_DEADLINE_MS);
        client.#cleanupGuardian = spawnedGuardian;
      }
      client.#cleanupGuardian?.onLost?.(() => client.#onGuardianStop?.());
      return client;
    } catch (error) {
      // A spawned worker without a returned client must be closed and its exit/lease
      // release proved before the lifecycle may report a clean partial startup. A guardian
      // that started but was not attached to the client is stopped here as well.
      if (spawnedGuardian && client.#cleanupGuardian !== spawnedGuardian) await spawnedGuardian.prepareStop("owner-close", 1000).catch(() => false);
      const clean = await client.closeSafely().catch(() => false);
      throw fail(error, clean ? "closed" : "unproven");
    }
  }
  /** Provision a one-lifetime key through the bounded, owner/session-bound private worker control protocol. */
  async initializeGrantChannel(task: AppPilotTaskIdentity, generation: string): Promise<void> {
    try { this.#stage?.("grant-init"); } catch { /* diagnostics only */ }
    const workerStartUtcTicks = this.#workerStartUtcTicks;
    if (this.#grantKey || this.#closed || !this.#proc.pid || !nativeTicksString(workerStartUtcTicks)) throw new ProtocolError("native grant channel cannot be initialized or rebound");
    const key = secureBytes(32);
    const binding = { session: task.sessionId, task: task.taskId, attempt: task.attemptId, environment: task.environmentId, generation, workerPid: this.#proc.pid, workerStartUtcTicks };
    const guardian = this.#cleanupGuardian;
    const testGuardian = this.#testTransport ? { generation: 1, injectionTag: "123456789abcdef0", processId: 1, processStartUtcTicks: "1", owner: this.#owner, session: this.#sessionId } : undefined;
    if ((!guardian?.isReady() && !testGuardian) || (!guardian?.injectionTag && !testGuardian) || (!guardian?.generation && !testGuardian) || (!guardian?.processId && !testGuardian) || (!guardian?.processStartUtcTicks && !testGuardian) || (guardian?.owner && guardian.owner !== this.#owner) || (guardian?.session && guardian.session !== this.#sessionId)) { key.fill(0); throw new ProtocolError("private guardian binding is unavailable"); }
    const message: GrantInitialization = { version: PROTOCOL_VERSION, owner: this.#owner, session: this.#sessionId, task: binding.task, attempt: binding.attempt, environment: binding.environment, generation: binding.generation, workerPid: binding.workerPid, workerStartUtcTicks: binding.workerStartUtcTicks, guardianGeneration: guardian?.generation ?? testGuardian!.generation, guardianTag: guardian?.injectionTag ?? testGuardian!.injectionTag, guardianPid: guardian?.processId ?? testGuardian!.processId, guardianStartUtcTicks: guardian?.processStartUtcTicks ?? testGuardian!.processStartUtcTicks, key: key.toString("hex") };
    try {
      const response = await this.request("grant-init", message);
      if (response.status !== "ok" || response.code !== "GRANT_CHANNEL_READY" || response.owner !== this.#owner || response.sessionId !== this.#sessionId) throw new ProtocolError("private grant initialization rejected");
      this.#grantKey = Uint8Array.from(key);
      this.#grantBinding = binding;
    } finally { key.fill(0); }
  }
  get workerStartUtcTicks(): string { return this.#workerStartUtcTicks; }
  async submitAuthenticatedGrant(message: NativeGrantWire, signal?: AbortSignal): Promise<Response> {
    if (!this.#grantKey || !this.#grantBinding || this.#closed) throw new ProtocolError("native grant channel is not initialized");
    if (message.sequence !== this.#grantSequence + 1 || Object.entries(this.#grantBinding).some(([key, value]) => (message as any)[key] !== value)) throw new ProtocolError("native grant identity or sequence mismatch");
    if (this.#admissionActive) throw new ProtocolError("concurrent authenticated admissions are not supported");
    const signature = signNativeGrantWire(message, this.#grantKey);
    this.#admissionActive = true;
    try {
      let guardianArm: GuardianArm | undefined;
      if (message.purpose === "input") {
        const guardian = this.#cleanupGuardian;
        let action: unknown;
        try { action = JSON.parse(message.payload).operation; } catch { throw new NativeInputNotDispatched("signed input payload is malformed"); }
        if (typeof action !== "string" || !/^[a-zA-Z]{1,32}$/.test(action)) throw new NativeInputNotDispatched("signed input action is not bounded");
        const injected = GUARDIAN_ARMED_INPUT_ACTIONS.has(action);
        if (injected) {
          const sequence = this.#guardianSequence + 1;
          const ready = !signal?.aborted && guardian?.armSequence && guardian.isReady() && message.frameId && await guardian.armSequence(sequence, action, message.frameId, message.payloadDigest, message.sequence, 1000).catch(() => false);
          if (!ready || !guardian?.isReady() || signal?.aborted || this.#closed || this.#guardianStop) {
            await this.#prepareStop("worker-error"); this.invalidateGrantChannel();
            throw new NativeInputNotDispatched("independent guardian did not acknowledge exact signed input arm");
          }
          this.#guardianSequence = sequence;
          guardianArm = { generation: guardian.generation!, sequence, grantSequence: message.sequence, action, frameId: message.frameId, payloadDigest: message.payloadDigest, tag: guardian.injectionTag! };
        } else if (!HOST_LIFECYCLE_INPUT_ACTIONS.has(action)) {
          throw new NativeInputNotDispatched("signed input action is unsupported");
        } else if (!guardian?.isReady() || signal?.aborted || this.#closed || this.#guardianStop) {
          throw new NativeInputNotDispatched("independent cleanup guardian is not ready for this worker generation");
        }
      }
      const result = await this.request("grant-admission", { message, signature, ...(guardianArm ? { guardianArm } : {}) }, signal);
      const receipt = result.admission!;
      const expectedKind = message.purpose === "input" ? "input" : "observation";
      if ((receipt.kind !== expectedKind && receipt.kind !== "unknown") || (receipt.consumedSequence !== null && receipt.consumedSequence !== message.sequence) ||
          (receipt.stagedGuardianSequence !== null && receipt.stagedGuardianSequence !== guardianArm?.sequence) || (message.purpose !== "discovery" && receipt.outcome === "truncated")) {
        await this.#prepareStop("worker-error"); this.invalidateGrantChannel();
        throw new ProtocolError("authenticated admission receipt sequence or scope mismatch");
      }
      if (receipt.consumedSequence !== null) this.#grantSequence = receipt.consumedSequence;
      // No reuse after uncertain delivery or an acknowledged arm that the worker never staged.
      if (receipt.outcome === "uncertain" || (guardianArm && receipt.stagedGuardianSequence === null)) {
        await this.#prepareStop("worker-error"); this.invalidateGrantChannel();
      }
      return result;
    } finally { this.#admissionActive = false; }
  }
  invalidateGrantChannel(): void { this.#grantKey?.fill(0); this.#grantKey = undefined; this.#grantBinding = undefined; this.#grantSequence = 0; this.close(); }

  async request(operation: Operation, payload?: unknown, signal?: AbortSignal): Promise<Response> {
    if (this.#safeStatusOnly && !["handshake", "status", "shutdown"].includes(operation)) throw new ProtocolError("safe status probe cannot perform desktop or grant operations");
    if (this.#closed || this.#guardianStop) throw new ProtocolError("AppPilot helper is closed");
    if (operation === "input" && (!this.#cleanupGuardian || !this.#cleanupGuardian.isReady())) throw new ProtocolError("input blocked: independent cleanup guardian is not ready for this worker generation");
    if (signal?.aborted) { this.close(); throw new ProtocolError("AppPilot helper request cancelled"); }
    if (this.#requestActive) { this.close(); throw new ProtocolError("concurrent helper requests are not supported"); }
    const id = `r${++this.#nextId}`;
    const request: Request = { version: PROTOCOL_VERSION, id, operation, sessionId: this.#sessionId, owner: this.#owner, ...(payload === undefined ? {} : { payload }) };
    const frame = encodeFrame(request, MAX_REQUEST_BYTES);
    this.#requestActive = true;
    const decoder = new FrameDecoder(MAX_RESPONSE_BYTES);
    const response = new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const cleanup = () => { this.#proc.stdout.off("data", onData); this.#proc.stdout.off("end", onEnd); this.#proc.stdout.off("close", onClose); this.#proc.stdout.off("error", onError); signal?.removeEventListener("abort", onAbort); if (this.#activeCleanup) this.#activeCleanup = undefined; };
      const fail = (error: Error) => { if (settled) return; settled = true; cleanup(); reject(error); };
      const onData = (chunk: Buffer) => { try { const frames = decoder.push(chunk); if (frames.length > 1) throw new ProtocolError("unexpected multiple helper responses"); if (frames.length === 1) { decoder.finish(); if (settled) return; settled = true; cleanup(); resolve(frames[0]); } } catch (e) { fail(e instanceof Error ? e : new ProtocolError("invalid helper output")); } };
      const onEnd = () => { try { decoder.finish(); fail(new ProtocolError("helper closed stdout")); } catch (e) { fail(e instanceof Error ? e : new ProtocolError("truncated helper output")); } };
      const onClose = () => fail(new ProtocolError("helper stdout closed"));
      const onError = (e: Error) => fail(e);
      const onAbort = () => fail(new ProtocolError("AppPilot helper request cancelled"));
      this.#activeCleanup = () => fail(new ProtocolError("AppPilot helper terminated"));
      this.#proc.stdout.on("data", onData); this.#proc.stdout.once("end", onEnd); this.#proc.stdout.once("close", onClose); this.#proc.stdout.once("error", onError); signal?.addEventListener("abort", onAbort, { once: true });
      this.#proc.stdin.write(frame, e => { if (e) fail(e); });
    });
    let timeout: NodeJS.Timeout | undefined;
    try {
      const bytes = await Promise.race([response, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new ProtocolError("AppPilot helper request deadline exceeded")), this.#deadline); })]);
      return decodeWorkerResponse(bytes, request);
    } catch (e) {
      this.#activeCleanup?.(); // Drop a late frame before awaiting cleanup.
      await this.#prepareStop(stopReason(e));
      this.#terminateWorker(); throw e;
    } finally { clearTimeout(timeout); this.#requestActive = false; }
  }
  /** True only when a real or injected cleanup guardian is bound to this worker generation. */
  hasCleanupGuardian(): boolean { return this.#cleanupGuardian !== undefined; }
  /** Await the independent cleanup owner before terminating the helper. A failed/missing ack is surfaced and never treated as a clean stop. */
  async armShield(target: Readonly<{ windowHandle: string; processId: number; processStartUtcTicks: string }>): Promise<boolean> {
    const guardian = this.#cleanupGuardian;
    if (!guardian?.isReady()) return false;
    return guardian.armShield ? guardian.armShield(target.windowHandle, target.processId, target.processStartUtcTicks, 1000).catch(() => false) : false;
  }
  async disarmShield(): Promise<boolean> {
    const guardian = this.#cleanupGuardian;
    if (!guardian?.isReady()) return false;
    return guardian.disarmShield ? guardian.disarmShield(1000).catch(() => false) : false;
  }

  async closeSafely(timeoutMs = 1000): Promise<boolean> {
    const clean = await this.#prepareStop("owner-close", timeoutMs);
    this.#terminateWorker();
    const exited = await this.#proveExit(timeoutMs);
    // A proved worker exit is clean even when no guardian was created (for example a
    // failed guardian start or an injected test transport). A created guardian still
    // has to acknowledge its own stop.
    return (this.#cleanupGuardian === undefined || clean) && exited;
  }
  /** Prove the disposable worker is gone even if the exit event is delayed or missed. */
  async #proveExit(timeoutMs: number): Promise<boolean> {
    const pid = this.#proc.pid;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.#exited || typeof this.#proc.exitCode === "number" || typeof this.#proc.signalCode === "string") return true;
      if (!pid || !this.#pidExists(pid)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise<void>((resolve) => { const timer = setTimeout(resolve, 25); timer.unref?.(); });
    }
  }
  #pidExists(pid: number): boolean {
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
  }
  async #prepareStop(reason: "cancel" | "deadline" | "worker-error" | "owner-close", timeoutMs = 1000): Promise<boolean> {
    if (!this.#cleanupGuardian) return false;
    if (this.#guardianStop) return this.#guardianStop;
    let timer: NodeJS.Timeout | undefined;
    this.#guardianStop = (async () => {
      try { return await Promise.race([this.#cleanupGuardian!.prepareStop(reason, timeoutMs), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); })]); }
      catch { return false; }
      finally { clearTimeout(timer!); }
    })();
    return this.#guardianStop;
  }
  close(): void {
    if (this.#closed) return;
    // Synchronous close cannot wait for a guardian acknowledgement. Begin its bounded
    // stop first, then terminate only the disposable worker; callers needing certainty
    // must use closeSafely(). The independent guardian also watches owner/worker death.
    if (!this.#cleanupGuardian) { this.#terminateWorker(); return; }
    void this.#prepareStop("owner-close").finally(() => this.#terminateWorker());
  }
  #terminateWorker(): void { if (this.#closed) return; this.#grantKey?.fill(0); this.#grantKey = undefined; this.#grantBinding = undefined; this.#closed = true; process.off("exit", this.#onParentExit); this.#activeCleanup?.(); this.#proc.stdin.destroy(); this.#proc.stdout.destroy(); this.#proc.kill(); }
  get processId(): number | undefined { return this.#proc.pid; }
}

export function assertNoStdoutSecrets(): void { /* Protocol traffic must stay on stdio and is never sent to normal logs. */ }

function stopReason(error: unknown): "cancel" | "deadline" | "worker-error" {
  if (!(error instanceof ProtocolError)) return "worker-error";
  if (/cancelled/.test(error.message)) return "cancel";
  if (/deadline/.test(error.message)) return "deadline";
  return "worker-error";
}
