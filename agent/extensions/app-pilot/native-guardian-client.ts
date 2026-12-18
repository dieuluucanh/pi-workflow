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

/** Private stdio controller for the known helper's closed --input-guardian mode. */
export class NativeGuardianClient {
  readonly #proc: ChildProcessWithoutNullStreams;
  readonly #identity: GuardianIdentity;
  #ready = false;
  #closed = false;
  #stopping: Promise<boolean> | undefined;
  #tag: string | undefined;
  #guardianStartUtcTicks = "";
  #lostHandler: (() => void) | undefined;
  #heartbeatTimer: NodeJS.Timeout | undefined;
  #controlBusy = false;
  #exitPromise: Promise<void>;
  private constructor(proc: ChildProcessWithoutNullStreams, identity: GuardianIdentity) { this.#proc = proc; this.#identity = identity; this.#exitPromise = new Promise<void>((resolve) => proc.once("exit", () => resolve())); proc.once("exit", () => { this.#ready = false; this.#closed = true; this.#lostHandler?.(); }); }

  static async start(executable: string, session: string, owner: string, workerPid: number, workerStartUtcTicks: string, generation: number, deadlineMs = 3000, spawnProcess: typeof spawn = spawn, platform: NodeJS.Platform = process.platform, arch = process.arch): Promise<NativeGuardianClient> {
    if (!selectNativePlatform({ platform, arch }).available) throw markStartupFailure(new ProtocolError("native input guardian requires Windows x64"), "no-spawn", "GUARDIAN_PLATFORM_UNSUPPORTED");
    if (!/^[a-f0-9]{64}$/.test(owner) || !session || session.length > 128 || !safePositive(workerPid, 0x7fffffff) || !nativeTicksString(workerStartUtcTicks) || !safePositive(generation)) throw markStartupFailure(new ProtocolError("invalid private guardian identity"), "no-spawn", "GUARDIAN_IDENTITY_INVALID");
    const identity: GuardianIdentity = { version: NATIVE_PROTOCOL_VERSION, owner, session, generation, ownerPid: process.pid, ownerStartUtcTicks: "0", workerPid, workerStartUtcTicks };
    const trustedExecutable = spawnProcess === spawn ? (await validateNativeBundle(executable)).executable : path.resolve(executable);
    const proc = spawnProcess(trustedExecutable, ["--input-guardian"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false }) as ChildProcessWithoutNullStreams;
    const client = new NativeGuardianClient(proc, identity);
    try {
      const ready = client.#readReply(deadlineMs);
      proc.stdin.write(encodeFrame({ ...identity, command: "arm" }, 4096));
      const reply = await ready;
      if (reply.status === "error") throw new ProtocolError(`native guardian startup failed: ${reply.code}`);
      if (reply.status !== "ready") throw new ProtocolError("GUARDIAN_REPLY_STATUS_INVALID");
      if (reply.guardianPid !== proc.pid) throw new ProtocolError("GUARDIAN_REPLY_PID_MISMATCH");
      identity.ownerStartUtcTicks = reply.ownerStartUtcTicks!;
      client.#tag = reply.tag; client.#guardianStartUtcTicks = reply.guardianStartUtcTicks!; client.#ready = true;
      client.#startHeartbeat();
      return client;
    } catch (error) { client.#dispose(); throw guardianStartupFailure(error); }
  }

  isReady(): boolean { return this.#ready && !this.#closed; }
  onLost(handler: () => void): void { this.#lostHandler = handler; if (this.#closed) handler(); }
  get generation(): number { return this.#identity.generation; }
  get owner(): string { return this.#identity.owner; }
  get session(): string { return this.#identity.session; }
  get processId(): number { return this.#proc.pid!; }
  get processStartUtcTicks(): string { if (!this.#guardianStartUtcTicks) throw new ProtocolError("guardian process identity unavailable"); return this.#guardianStartUtcTicks; }
  /** Private injection tag is exposed only to the internal native request binder. */
  get injectionTag(): string { if (!this.isReady() || !this.#tag) throw new ProtocolError("guardian tag unavailable"); return this.#tag; }

  async armShield(windowHandle: string, processId: number, processStartUtcTicks: string, timeoutMs = 1000): Promise<boolean> {
    if (!this.isReady() || !/^[1-9][0-9]{0,19}$/.test(windowHandle) || !safePositive(processId, 0x7fffffff) || !nativeTicksString(processStartUtcTicks) || this.#controlBusy) return false;
    this.#controlBusy = true;
    try {
      const replyPromise = this.#readReply(timeoutMs);
      this.#proc.stdin.write(encodeFrame({ ...this.#identity, command: "shield-arm", targetWindowHandle: windowHandle, targetProcessId: processId, targetProcessStartUtcTicks: processStartUtcTicks }, 4096));
      const reply = await replyPromise;
      const accepted = this.isReady() && reply.status === "shielded" && reply.code === "SHIELD_ARMED";
      if (!accepted) this.#failHeartbeat();
      return accepted;
    } catch { this.#failHeartbeat(); return false; }
    finally { this.#controlBusy = false; }
  }

  async disarmShield(timeoutMs = 1000): Promise<boolean> {
    if (!this.isReady() || this.#controlBusy) return false;
    this.#controlBusy = true;
    try {
      const replyPromise = this.#readReply(timeoutMs);
      this.#proc.stdin.write(encodeFrame({ ...this.#identity, command: "shield-disarm" }, 4096));
      const reply = await replyPromise;
      return this.isReady() && reply.status === "shielded" && reply.code === "SHIELD_DISARMED";
    } catch { this.#failHeartbeat(); return false; }
    finally { this.#controlBusy = false; }
  }

  async armSequence(sequence: number, action: string, frameId: string, payloadDigest: string, grantSequence: number, timeoutMs = 1000): Promise<boolean> {
    if (!this.isReady() || !Number.isSafeInteger(sequence) || sequence < 1 || !/^[a-zA-Z]{1,32}$/.test(action) || !frameId || frameId.length > 256 || !/^[a-f0-9]{64}$/.test(payloadDigest) || !Number.isSafeInteger(grantSequence) || grantSequence < 1) return false;
    if (this.#controlBusy) return false;
    this.#controlBusy = true;
    try {
      const replyPromise = this.#readReply(timeoutMs);
      this.#proc.stdin.write(encodeFrame({ ...this.#identity, command: "arm-sequence", sequence, action, frameId, payloadDigest, grantSequence }, 4096));
      const reply = await replyPromise;
      const accepted = this.isReady() && reply.status === "armed" && reply.consumedSequence === sequence && reply.action === action && reply.frameId === frameId && reply.payloadDigest === payloadDigest && reply.grantSequence === grantSequence;
      if (!accepted) this.#failHeartbeat();
      return accepted;
    } catch { this.#failHeartbeat(); return false; }
    finally { this.#controlBusy = false; }
  }

  prepareStop(_reason: StopReason, timeoutMs: number): Promise<boolean> {
    if (this.#stopping) return this.#stopping;
    this.#ready = false;
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = undefined;
    this.#stopping = (async () => {
      try {
        const busyDeadline = Date.now() + timeoutMs;
        while (this.#controlBusy && Date.now() < busyDeadline) await new Promise(resolve => setTimeout(resolve, 10));
        if (this.#controlBusy) return false;
        this.#controlBusy = true;
        const replyPromise = this.#readReply(timeoutMs);
        this.#proc.stdin.write(encodeFrame({ ...this.#identity, command: "stop" }, 4096));
        const reply = await replyPromise;
        const ok = reply.status === "stopped" && reply.code === "CLEANUP_COMPLETE" && reply.held === 0;
        this.#dispose();
        const exited = await Promise.race([this.#exitPromise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs))]);
        return ok && exited;
      } catch { this.#dispose(); return false; }
      finally { this.#controlBusy = false; }
    })();
    return this.#stopping;
  }

  #readReply(timeoutMs: number): Promise<GuardianReply> {
    const decoder = new FrameDecoder(4096);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, value?: GuardianReply) => {
        if (settled) return; settled = true; clearTimeout(timer); this.#proc.stdout.off("data", data); this.#proc.stdout.off("end", end); this.#proc.stdout.off("error", fail); this.#proc.off("close", exited);
        if (error) reject(error);
        else resolve(value!);
      };
      const data = (chunk: Buffer) => {
        try {
          const frames = decoder.push(chunk);
          if (frames.length > 1) throw new ProtocolError("multiple guardian replies");
          if (frames.length) { decoder.finish(); finish(undefined, decodeGuardianReply(frames[0], this.#identity)); }
        } catch (e) { finish(e instanceof Error ? e : new ProtocolError("invalid guardian reply")); }
      };
      const end = () => { try { decoder.finish(); finish(new ProtocolError("guardian EOF")); } catch (e) { finish(e instanceof Error ? e : new ProtocolError("guardian truncated reply")); } };
      const fail = (error: Error) => finish(error);
      const timer = setTimeout(() => finish(new ProtocolError("guardian acknowledgement deadline")), timeoutMs);
      this.#proc.stdout.on("data", data); this.#proc.stdout.once("end", end); this.#proc.stdout.once("error", fail);
      const exited = () => finish(new ProtocolError("guardian exited"));
      this.#proc.once("close", exited);
    });
  }
  #startHeartbeat(): void {
    this.#heartbeatTimer = setInterval(() => {
      if (!this.isReady() || this.#controlBusy) return;
      this.#controlBusy = true;
      void (async () => {
        try {
          const replyPromise = this.#readReply(3000);
          this.#proc.stdin.write(encodeFrame({ ...this.#identity, command: "heartbeat" }, 4096));
          const reply = await replyPromise;
          if (reply.status !== "alive") this.#failHeartbeat();
        } catch { this.#failHeartbeat(); }
        finally { this.#controlBusy = false; }
      })();
    }, 2000);
    this.#heartbeatTimer.unref();
  }
  #failHeartbeat(): void {
    if (!this.#ready) return;
    this.#ready = false;
    if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = undefined;
    this.#lostHandler?.();
  }
  #dispose(): void { if (this.#closed) return; this.#closed = true; this.#ready = false; if (this.#heartbeatTimer) clearInterval(this.#heartbeatTimer); this.#heartbeatTimer = undefined; this.#proc.stdin.destroy(); this.#proc.stdout.destroy(); this.#proc.kill(); }
}
