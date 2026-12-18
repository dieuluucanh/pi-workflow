import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { validateNativeBundle } from "./native-assets.ts";
import { selectNativePlatform } from "./native-platforms.ts";
import { encodeFrame, FrameDecoder, markStartupFailure, startupCodeOf } from "./protocol.ts";
import { decodeGuardianReply, NATIVE_PROTOCOL_VERSION, nativeTicksString, ProtocolError, safePositive, type GuardianIdentity, type GuardianReply } from "./native-wire.ts";

type StopReason = "cancel" | "deadline" | "worker-error" | "owner-close";

/** Map a guardian startup failure to one bounded code and a retryable pre-effect fact. */
function guardianStartupFailure(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const explicit = message.match(/native guardian startup failed: ([A-Z][A-Z0-9_]{0,63})/u)?.[1];
  const diagnostic = message.match(/GUARDIAN_REPLY_[A-Z_]+/u)?.[0];
  const code = explicit ?? diagnostic ?? (/deadline|timeout/u.test(message) ? "GUARDIAN_ACK_TIMEOUT" : /identity|mismatch/u.test(message) ? "GUARDIAN_IDENTITY_MISMATCH" : /exited|EOF|closed/u.test(message) ? "GUARDIAN_EXITED" : startupCodeOf(error, "GUARDIAN_START_FAILED"));
  return markStartupFailure(error, "unproven", code, /deadline|timeout|exited|EOF|lease|hotkey|hook/iu.test(message));
}

/**
 * Private stdio controller for the known helper's closed --input-guardian mode.
 *
 * One continuous framed reader owns stdout. Normal requests are serialized through
 * a queue; an unsolicited stop frame is terminal even between commands, while a
 * busy channel is reported distinctly from a lost guardian. Deadline and emergency
 * cancellation still bound every acknowledgement and prepareStop.
 */
export class NativeGuardianClient {
  readonly #proc: ChildProcessWithoutNullStreams;
  readonly #identity: GuardianIdentity;
  #ready = false;
  #closed = false;
  #stopping: Promise<boolean> | undefined;
  #tag: string | undefined;
  #guardianStartUtcTicks = "";
  #lostHandler: (() => void) | undefined;
  #lostNotified = false;
  #heartbeatTimer: NodeJS.Timeout | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #pending: { resolve: (value: GuardianReply) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; command: string } | undefined;
  #controlBusy = false;
  #decoder = new FrameDecoder(4096);
  #terminalStop: GuardianReply | undefined;
  #lastFailureCode: string | undefined;
  #exitPromise: Promise<void>;
  #exited = false;

  private constructor(proc: ChildProcessWithoutNullStreams, identity: GuardianIdentity) {
    this.#proc = proc;
    this.#identity = identity;
    this.#exitPromise = new Promise<void>((resolve) => proc.once("exit", () => { this.#exited = true; resolve(); }));
    const onGone = (code: string) => {
      const wasReady = this.#ready;
      this.#ready = false;
      this.#closed = true;
      this.#rejectPending(code);
      if (wasReady) this.#notifyLost(code);
    };
    proc.once("exit", () => onGone("GUARDIAN_EXITED"));
    proc.once("close", () => onGone("GUARDIAN_EXITED"));
    proc.stdout.on("data", (chunk: Buffer) => this.#onData(chunk));
    proc.stdout.once("end", () => { this.#ready = false; this.#rejectPending("GUARDIAN_EOF"); this.#notifyLost("GUARDIAN_EOF"); });
    proc.stdout.once("error", () => { this.#ready = false; this.#rejectPending("GUARDIAN_STREAM_ERROR"); this.#notifyLost("GUARDIAN_STREAM_ERROR"); });
    proc.once("error", () => { this.#ready = false; this.#closed = true; this.#rejectPending("GUARDIAN_SPAWN_ERROR"); this.#notifyLost("GUARDIAN_SPAWN_ERROR"); });
  }

  static async start(executable: string, session: string, owner: string, workerPid: number, workerStartUtcTicks: string, generation: number, deadlineMs = 3000, spawnProcess: typeof spawn = spawn, platform: NodeJS.Platform = process.platform, arch = process.arch): Promise<NativeGuardianClient> {
    if (!selectNativePlatform({ platform, arch }).available) throw markStartupFailure(new ProtocolError("native input guardian requires Windows x64"), "no-spawn", "GUARDIAN_PLATFORM_UNSUPPORTED");
    if (!/^[a-f0-9]{64}$/.test(owner) || !session || session.length > 128 || !safePositive(workerPid, 0x7fffffff) || !nativeTicksString(workerStartUtcTicks) || !safePositive(generation)) throw markStartupFailure(new ProtocolError("invalid private guardian identity"), "no-spawn", "GUARDIAN_IDENTITY_INVALID");
    const identity: GuardianIdentity = { version: NATIVE_PROTOCOL_VERSION, owner, session, generation, ownerPid: process.pid, ownerStartUtcTicks: "0", workerPid, workerStartUtcTicks };
    const trustedExecutable = spawnProcess === spawn ? (await validateNativeBundle(executable)).executable : path.resolve(executable);
    const proc = spawnProcess(trustedExecutable, ["--input-guardian"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false }) as ChildProcessWithoutNullStreams;
    const client = new NativeGuardianClient(proc, identity);
    try {
      const reply = await client.#exchangeNow({ ...identity, command: "arm" }, deadlineMs, { force: true, command: "arm" });
      if (reply.status === "error") throw new ProtocolError(`native guardian startup failed: ${reply.code}`);
      if (reply.status !== "ready") throw new ProtocolError("GUARDIAN_REPLY_STATUS_INVALID");
      if (reply.guardianPid !== proc.pid) throw new ProtocolError("GUARDIAN_REPLY_PID_MISMATCH");
      identity.ownerStartUtcTicks = reply.ownerStartUtcTicks!;
      client.#tag = reply.tag;
      client.#guardianStartUtcTicks = reply.guardianStartUtcTicks!;
      client.#ready = true;
      client.#startHeartbeat();
      return client;
    } catch (error) {
      client.#dispose();
      throw guardianStartupFailure(error);
    }
  }

  isReady(): boolean { return this.#ready && !this.#closed && !this.#terminalStop; }
  onLost(handler: () => void): void { this.#lostHandler = handler; if (this.#closed || this.#terminalStop) this.#notifyLost("GUARDIAN_LOST"); }
  get generation(): number { return this.#identity.generation; }
  get owner(): string { return this.#identity.owner; }
  get session(): string { return this.#identity.session; }
  get processId(): number { return this.#proc.pid!; }
  get processStartUtcTicks(): string { if (!this.#guardianStartUtcTicks) throw new ProtocolError("guardian process identity unavailable"); return this.#guardianStartUtcTicks; }
  /** Private injection tag is exposed only to the internal native request binder. */
  get injectionTag(): string { if (!this.isReady() || !this.#tag) throw new ProtocolError("guardian tag unavailable"); return this.#tag; }
  /** True while a normal control request is on the wire; distinct from lost/closed state. */
  controlBusy(): boolean { return this.#controlBusy; }
  lastFailureCode(): string | undefined { return this.#lastFailureCode; }
  terminalStopReceived(): boolean { return this.#terminalStop !== undefined; }

  #onData(chunk: Buffer): void {
    let frames: Buffer[];
    try { frames = this.#decoder.push(chunk); }
    catch (error) { this.#failGuardian("GUARDIAN_REPLY_INVALID", error instanceof Error ? error : new ProtocolError("invalid guardian reply")); return; }
    for (const frame of frames) {
      let reply: GuardianReply;
      try { reply = decodeGuardianReply(frame, this.#identity); }
      catch (error) { this.#failGuardian("GUARDIAN_REPLY_INVALID", error instanceof Error ? error : new ProtocolError("invalid guardian reply")); return; }
      if (this.#pending) {
        // A stop reply is terminal for later commands even when it answers an in-flight request.
        if (reply.status === "stopped") this.#terminalStop = reply;
        const pending = this.#pending;
        this.#pending = undefined;
        clearTimeout(pending.timer);
        pending.resolve(reply);
        continue;
      }
      // Unsolicited stop is terminal even between commands.
      if (reply.status === "stopped") {
        this.#terminalStop = reply;
        this.#failGuardian("GUARDIAN_UNSOLICITED_STOP", new ProtocolError("guardian sent terminal stop"));
        return;
      }
      // Any other unsolicited frame is a protocol violation, not a new command reply.
      this.#failGuardian("GUARDIAN_UNSOLICITED_REPLY", new ProtocolError("unexpected guardian reply"));
      return;
    }
  }

  #failGuardian(code: string, error: Error): void {
    this.#lastFailureCode = code;
    this.#ready = false;
    const pendingCode = error instanceof ProtocolError && /^GUARDIAN_[A-Z0-9_]+$/u.test(error.message) ? error.message : code;
    this.#rejectPending(pendingCode);
    this.#clearHeartbeat();
    this.#notifyLost(code);
    if (error instanceof ProtocolError) { /* protocol error surfaced through pending/lost state */ }
  }

  #notifyLost(code: string): void {
    this.#lastFailureCode ??= code;
    if (this.#lostNotified) return;
    this.#lostNotified = true;
    this.#lostHandler?.();
  }

  #rejectPending(code: string): void {
    const pending = this.#pending;
    if (!pending) return;
    this.#pending = undefined;
    clearTimeout(pending.timer);
    pending.reject(new ProtocolError(code));
  }

  #exchangeNow(message: Record<string, unknown>, timeoutMs: number, options: Readonly<{ force?: boolean; command: string }>): Promise<GuardianReply> {
    if (this.#closed) return Promise.reject(new ProtocolError("guardian is closed"));
    if (this.#terminalStop && options.command !== "stop") return Promise.reject(new ProtocolError("guardian stopped"));
    if (!this.#ready && !options.force) return Promise.reject(new ProtocolError("guardian is not ready"));
    if (this.#pending) { this.#lastFailureCode = "GUARDIAN_CONTROL_BUSY"; return Promise.reject(new ProtocolError("guardian control channel is busy")); }
    this.#controlBusy = true;
    return new Promise<GuardianReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending?.timer === timer) {
          const pending = this.#pending;
          this.#pending = undefined;
          this.#controlBusy = false;
          this.#lastFailureCode = "GUARDIAN_ACK_TIMEOUT";
          pending.reject(new ProtocolError("guardian acknowledgement deadline"));
        }
      }, timeoutMs);
      timer.unref?.();
      this.#pending = {
        command: options.command,
        timer,
        resolve: (value) => { this.#controlBusy = false; resolve(value); },
        reject: (error) => { this.#controlBusy = false; reject(error); },
      };
      try { this.#proc.stdin.write(encodeFrame(message, 4096), (error) => { if (error) this.#rejectPending("GUARDIAN_WRITE_FAILED"); }); }
      catch { this.#rejectPending("GUARDIAN_WRITE_FAILED"); }
    });
  }

  #sendSerialized(message: Record<string, unknown>, timeoutMs: number, command: string, force = false): Promise<GuardianReply> {
    const run = this.#queue.then(() => this.#exchangeNow(message, timeoutMs, { command, ...(force ? { force: true } : {}) }));
    this.#queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async armShield(windowHandle: string, processId: number, processStartUtcTicks: string, timeoutMs = 1000): Promise<boolean> {
    if (!this.isReady() || !/^[1-9][0-9]{0,19}$/.test(windowHandle) || !safePositive(processId, 0x7fffffff) || !nativeTicksString(processStartUtcTicks)) return false;
    if (this.#controlBusy) { this.#lastFailureCode = "GUARDIAN_CONTROL_BUSY"; return false; }
    try {
      const reply = await this.#sendSerialized({ ...this.#identity, command: "shield-arm", targetWindowHandle: windowHandle, targetProcessId: processId, targetProcessStartUtcTicks: processStartUtcTicks }, timeoutMs, "shield-arm");
      const accepted = this.isReady() && reply.status === "shielded" && reply.code === "SHIELD_ARMED";
      if (!accepted) this.#failHeartbeat("SHIELD_ARM_REJECTED");
      return accepted;
    } catch { this.#failHeartbeat(this.#lastFailureCode ?? "GUARDIAN_SHIELD_ARM_FAILED"); return false; }
  }

  async disarmShield(timeoutMs = 1000): Promise<boolean> {
    if (!this.isReady()) return false;
    if (this.#controlBusy) { this.#lastFailureCode = "GUARDIAN_CONTROL_BUSY"; return false; }
    try {
      const reply = await this.#sendSerialized({ ...this.#identity, command: "shield-disarm" }, timeoutMs, "shield-disarm");
      return this.isReady() && reply.status === "shielded" && reply.code === "SHIELD_DISARMED";
    } catch { this.#failHeartbeat(this.#lastFailureCode ?? "GUARDIAN_SHIELD_DISARM_FAILED"); return false; }
  }

  async armSequence(sequence: number, action: string, frameId: string, payloadDigest: string, grantSequence: number, timeoutMs = 1000): Promise<boolean> {
    if (!this.isReady() || !Number.isSafeInteger(sequence) || sequence < 1 || !/^[a-zA-Z]{1,32}$/.test(action) || !frameId || frameId.length > 256 || !/^[a-f0-9]{64}$/.test(payloadDigest) || !Number.isSafeInteger(grantSequence) || grantSequence < 1) return false;
    if (this.#controlBusy) { this.#lastFailureCode = "GUARDIAN_CONTROL_BUSY"; return false; }
    try {
      const reply = await this.#sendSerialized({ ...this.#identity, command: "arm-sequence", sequence, action, frameId, payloadDigest, grantSequence }, timeoutMs, "arm-sequence");
      const accepted = this.isReady() && reply.status === "armed" && reply.consumedSequence === sequence && reply.action === action && reply.frameId === frameId && reply.payloadDigest === payloadDigest && reply.grantSequence === grantSequence;
      if (!accepted) this.#failHeartbeat("GUARDIAN_ARM_REJECTED");
      return accepted;
    } catch { this.#failHeartbeat(this.#lastFailureCode ?? "GUARDIAN_ARM_FAILED"); return false; }
  }

  prepareStop(_reason: StopReason, timeoutMs: number): Promise<boolean> {
    if (this.#stopping) return this.#stopping;
    this.#ready = false;
    this.#clearHeartbeat();
    this.#stopping = (async () => {
      try {
        const deadline = Date.now() + timeoutMs;
        if (this.#terminalStop) {
          const stoppedReply = this.#terminalStop;
          const ok = stoppedReply.status === "stopped" && stoppedReply.code === "CLEANUP_COMPLETE" && stoppedReply.held === 0;
          this.#dispose();
          const exited = await Promise.race([this.#exitPromise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs))]);
          return ok && exited;
        }
        while (this.#pending && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
        if (this.#pending) { this.#lastFailureCode = "GUARDIAN_CONTROL_BUSY"; return false; }
        const remaining = Math.max(1, deadline - Date.now());
        const reply = await this.#sendSerialized({ ...this.#identity, command: "stop" }, remaining, "stop", true);
        const ok = reply.status === "stopped" && reply.code === "CLEANUP_COMPLETE" && reply.held === 0;
        this.#dispose();
        const exited = await Promise.race([this.#exitPromise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs))]);
        return ok && exited;
      } catch { this.#dispose(); return false; }
    })();
    return this.#stopping;
  }

  #startHeartbeat(): void {
    this.#heartbeatTimer = setInterval(() => {
      if (!this.isReady() || this.#closed || this.#controlBusy || this.#pending || this.#terminalStop) return;
      void this.#sendSerialized({ ...this.#identity, command: "heartbeat" }, 3000, "heartbeat").then((reply) => {
        if (reply.status !== "alive") this.#failHeartbeat("GUARDIAN_HEARTBEAT_INVALID");
      }).catch(() => { this.#failHeartbeat(this.#lastFailureCode ?? "GUARDIAN_HEARTBEAT_FAILED"); });
    }, 2000);
    this.#heartbeatTimer.unref();
  }
  #clearHeartbeat(): void { if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer); this.#heartbeatTimer = undefined; }
  #failHeartbeat(code = "GUARDIAN_LOST"): void {
    this.#lastFailureCode ??= code;
    if (!this.#ready && this.#closed) return;
    const wasReady = this.#ready || this.#terminalStop === undefined && !this.#closed;
    this.#ready = false;
    this.#clearHeartbeat();
    this.#rejectPending(code);
    if (wasReady) this.#notifyLost(code);
  }
  #dispose(): void {
    if (this.#closed && this.#exited) return;
    this.#closed = true;
    this.#ready = false;
    this.#clearHeartbeat();
    this.#rejectPending("GUARDIAN_DISPOSED");
    try { this.#proc.stdin.destroy(); this.#proc.stdout.destroy(); this.#proc.kill(); } catch { /* guardian already gone */ }
  }
}
