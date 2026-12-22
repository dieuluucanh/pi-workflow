/**
 * Host-side client for the packaged `AppPilot.Helper.exe --reservation-watchdog`
 * mode and the production `ReservationDriver` built on top of it.
 *
 * The watchdog spoke only a closed framed JSON protocol:
 * `version`, `owner`, `sequence`, `command`, `leaseId`, `actionDigest`,
 * `deadlineMonoMs`, `target`, `surfaceSet`, `disableTarget`. It owns the
 * reversible per-window exclusion (EnableWindow) and restores that state on
 * release/fence/expiry/pipe-close. This module adds the matching host client,
 * translation of the watchdog restore codes, intent persistence and
 * emergency-control preflight. Construction is passive: no process is spawned
 * and no filesystem write happens until a reservation operation runs.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import path from "node:path";

import { validateNativeBundle } from "./native-assets.ts";
import {
  createFileCrossProcessOwnerPort,
  type CrossProcessOwnerPort,
  type OwnedChangeDescriptor,
  type ReservationAck,
  type ReservationDescriptor,
  type ReservationDriver,
  type ReservationReason,
  type ReservationRouteMode,
} from "./target-reservation.ts";

export { createFileCrossProcessOwnerPort } from "./target-reservation.ts";

export const RESERVATION_WATCHDOG_PROTOCOL_VERSION = 1 as const;
export const RESERVATION_WATCHDOG_ARG = "--reservation-watchdog" as const;
export const RESERVATION_WATCHDOG_MAX_FRAME_BYTES = 16 * 1024;
export const RESERVATION_WATCHDOG_MAX_RESPONSE_BYTES = 64 * 1024;
export const RESERVATION_WATCHDOG_COMMANDS = Object.freeze(["reserve", "heartbeat", "release", "fence", "status"] as const);
export const RESERVATION_WATCHDOG_EXCLUSION_METHOD = "provider-preserving-shield" as const;
export const RESERVATION_WATCHDOG_MAX_TTL_MS = 60_000;
export type ReservationWatchdogCommand = (typeof RESERVATION_WATCHDOG_COMMANDS)[number];

export type ReservationWatchdogTarget = Readonly<{
  app: string;
  processId: number;
  processStartUtcTicks: string;
  windowHandle: string;
}>;

export type ReservationWatchdogBinding = Readonly<{
  taskId: string;
  attemptId: string;
  generation: string;
  routeRef: string;
  routeMode: ReservationRouteMode;
  environmentId: string;
}>;

export type ReservationWatchdogRequest = Readonly<{
  version: typeof RESERVATION_WATCHDOG_PROTOCOL_VERSION;
  owner: string;
  sequence: number;
  command: ReservationWatchdogCommand;
  leaseId: string;
  actionDigest: string;
  deadlineMonoMs: number;
  ttlMs: number;
  target: ReservationWatchdogTarget;
  binding: ReservationWatchdogBinding;
  surfaceSet: readonly string[];
  disableTarget: boolean;
}>;

export type ReservationWatchdogResponse = Readonly<{
  version: typeof RESERVATION_WATCHDOG_PROTOCOL_VERSION;
  status: "ok" | "denied" | "error";
  code: string;
  sequence: number;
  command: string;
  payload?: Readonly<Record<string, unknown>>;
}>;

export class ReservationWatchdogError extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.name = "ReservationWatchdogError";
    this.code = code;
  }
}

export type ReservationWatchdogSpawnPort = (
  executable: string,
  args: readonly string[],
  options: Readonly<{ stdio: readonly ["pipe", "pipe", "pipe"]; windowsHide: true; shell: false }>,
) => unknown;

type WatchdogInbound = {
  write(chunk: Buffer, callback?: (error?: Error | null) => void): boolean;
  destroy?: () => void;
};
type WatchdogOutbound = {
  on(event: "data", listener: (chunk: Buffer) => void): void;
  once(event: string, listener: (...args: never[]) => void): void;
  off?(event: string, listener: (...args: never[]) => void): void;
  destroy?: () => void;
};
type WatchdogChild = {
  pid?: number;
  stdin: WatchdogInbound;
  stdout: WatchdogOutbound;
  stderr: WatchdogOutbound;
  once(event: string, listener: (...args: never[]) => void): void;
  off?(event: string, listener: (...args: never[]) => void): void;
  kill?: () => boolean;
  unref?: () => void;
};

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const HEX32 = /^[a-f0-9]{32}$/u;
const HEX64 = /^[a-f0-9]{64}$/u;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const PRINTABLE = /^[^\u0000-\u001f\u007f]+$/u;
const isHex32 = (value: unknown): value is string => typeof value === "string" && HEX32.test(value);
const isHex64 = (value: unknown): value is string => typeof value === "string" && HEX64.test(value);
const isCode = (value: unknown): value is string => typeof value === "string" && CODE.test(value);
const boundedText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max && PRINTABLE.test(value);
const positiveInt = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max;
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => Object.hasOwn(value, key));
const canonicalDecimal = (value: unknown, max: bigint): value is string => {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,19}$/u.test(value)) return false;
  try { return BigInt(value) <= max; } catch { return false; }
};
const canonicalTargetTicks = (value: unknown): value is string => canonicalDecimal(value, 0x7fffffffffffffffn);
const canonicalWindowHandle = (value: unknown): value is string => canonicalDecimal(value, 0xffffffffffffffffn);

export function reservationWatchdogTargetIdentity(target: ReservationWatchdogTarget): string {
  return createHash("sha256").update(JSON.stringify([target.app.toUpperCase(), target.processId, target.processStartUtcTicks, target.windowHandle])).digest("hex");
}

export function validateReservationWatchdogTarget(input: unknown): { ok: true; target: ReservationWatchdogTarget } | { ok: false; code: string } {
  if (!isObject(input) || !exactKeys(input, ["app", "processId", "processStartUtcTicks", "windowHandle"])) return { ok: false, code: "TARGET_INVALID" };
  if (!boundedText(input.app, 256) || !positiveInt(input.processId, 0x7fffffff) || !canonicalTargetTicks(input.processStartUtcTicks) || !canonicalWindowHandle(input.windowHandle)) return { ok: false, code: "TARGET_INVALID" };
  return { ok: true, target: Object.freeze({ app: input.app, processId: input.processId, processStartUtcTicks: input.processStartUtcTicks, windowHandle: input.windowHandle }) };
}

/** Parse the structured host target reference `${app}:${processId}:${processStartUtcTicks}:${windowHandle}`. */
export function parseReservationWatchdogTargetRef(targetRef: unknown): ReservationWatchdogTarget | undefined {
  if (typeof targetRef !== "string" || targetRef.length === 0 || targetRef.length > 320) return undefined;
  const parts = targetRef.split(":");
  if (parts.length < 4) return undefined;
  const windowHandle = parts.pop();
  const processStartUtcTicks = parts.pop();
  const processIdText = parts.pop();
  const app = parts.join(":");
  if (!processIdText || !/^[1-9][0-9]{0,9}$/u.test(processIdText)) return undefined;
  const validated = validateReservationWatchdogTarget({ app, processId: Number(processIdText), processStartUtcTicks, windowHandle });
  return validated.ok ? validated.target : undefined;
}

export function validateReservationWatchdogBinding(input: unknown): { ok: true; binding: ReservationWatchdogBinding } | { ok: false; code: string } {
  if (!isObject(input) || !exactKeys(input, ["taskId", "attemptId", "generation", "routeRef", "routeMode", "environmentId"])) return { ok: false, code: "BINDING_INVALID" };
  if (![input.taskId, input.attemptId, input.generation, input.routeRef, input.environmentId].every((value) => boundedText(value, 160))) return { ok: false, code: "BINDING_INVALID" };
  if (input.routeMode !== "background-uia" && input.routeMode !== "foreground-takeover") return { ok: false, code: "BINDING_INVALID" };
  return { ok: true, binding: Object.freeze({ taskId: input.taskId as string, attemptId: input.attemptId as string, generation: input.generation as string, routeRef: input.routeRef as string, routeMode: input.routeMode, environmentId: input.environmentId as string }) };
}

function parseSurfaces(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > 32) return undefined;
  const surfaces: string[] = [];
  for (const item of value) {
    if (!boundedText(item, 64) || surfaces.includes(item)) return undefined;
    surfaces.push(item);
  }
  return Object.freeze(surfaces);
}

function uniqueBoundedKeys(source: string): boolean {
  const stack: (Set<string> | null)[] = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? new Set() : null);
      if (stack.length > 16) return false;
    } else if (ch === "}" || ch === "]") stack.pop();
    else if (ch === '"') {
      const start = i;
      let end = i;
      do {
        end = source.indexOf('"', end + 1);
        if (end < 0) return false;
        let before = end - 1;
        while (source[before] === "\\") before--;
        if ((end - before) % 2 !== 0) break;
      } while (end >= 0);
      i = end;
      let next = end + 1;
      while (source[next] === " " || source[next] === "\t" || source[next] === "\n" || source[next] === "\r") next++;
      if (source[next] !== ":") continue;
      const keys = stack[stack.length - 1];
      if (!keys) return false;
      const key = JSON.parse(source.slice(start, end + 1)) as string;
      if (keys.has(key)) return false;
      keys.add(key);
    }
  }
  return true;
}

/** Validate the closed request envelope before it can reach the helper. */
export function validateReservationWatchdogRequest(input: unknown): { ok: true; request: ReservationWatchdogRequest } | { ok: false; code: string } {
  if (!isObject(input) || !exactKeys(input, ["version", "owner", "sequence", "command", "leaseId", "actionDigest", "deadlineMonoMs", "ttlMs", "target", "binding", "surfaceSet", "disableTarget"])) return { ok: false, code: "REQUEST_INVALID" };
  if (input.version !== RESERVATION_WATCHDOG_PROTOCOL_VERSION) return { ok: false, code: "PROTOCOL_VERSION_MISMATCH" };
  if (!isHex32(input.owner) || !positiveInt(input.sequence, 0x7fffffff)) return { ok: false, code: "SEQUENCE_INVALID" };
  if (typeof input.command !== "string" || !(RESERVATION_WATCHDOG_COMMANDS as readonly string[]).includes(input.command)) return { ok: false, code: "UNKNOWN_COMMAND" };
  if (!isHex64(input.leaseId) || !isHex64(input.actionDigest)) return { ok: false, code: "LEASE_BINDING_REQUIRED" };
  if (!positiveInt(input.deadlineMonoMs)) return { ok: false, code: "DEADLINE_INVALID" };
  if (!positiveInt(input.ttlMs, RESERVATION_WATCHDOG_MAX_TTL_MS)) return { ok: false, code: "DEADLINE_INVALID" };
  const target = validateReservationWatchdogTarget(input.target);
  if (!target.ok) return { ok: false, code: target.code };
  const binding = validateReservationWatchdogBinding(input.binding);
  if (!binding.ok) return { ok: false, code: binding.code };
  const surfaces = parseSurfaces(input.surfaceSet);
  if (!surfaces || surfaces.length === 0 || typeof input.disableTarget !== "boolean") return { ok: false, code: "REQUEST_INVALID" };
  return {
    ok: true,
    request: Object.freeze({
      version: RESERVATION_WATCHDOG_PROTOCOL_VERSION,
      owner: input.owner,
      sequence: input.sequence,
      command: input.command as ReservationWatchdogCommand,
      leaseId: input.leaseId,
      actionDigest: input.actionDigest,
      deadlineMonoMs: input.deadlineMonoMs,
      ttlMs: input.ttlMs,
      target: target.target,
      binding: binding.binding,
      surfaceSet: surfaces,
      disableTarget: input.disableTarget,
    }),
  };
}

export function encodeReservationWatchdogFrame(value: unknown, maximum = RESERVATION_WATCHDOG_MAX_FRAME_BYTES): Buffer {
  let body: Buffer;
  try { body = Buffer.from(JSON.stringify(value), "utf8"); } catch { throw new ReservationWatchdogError("RESERVATION_WATCHDOG_REQUEST_INVALID"); }
  if (body.length === 0 || body.length > maximum) throw new ReservationWatchdogError("RESERVATION_WATCHDOG_REQUEST_INVALID");
  const frame = Buffer.allocUnsafe(body.length + 4);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

export class ReservationWatchdogFrameDecoder {
  #buffer = Buffer.alloc(0);
  readonly #maximum: number;
  constructor(maximum = RESERVATION_WATCHDOG_MAX_RESPONSE_BYTES) { this.#maximum = maximum; }
  push(chunk: Buffer): Buffer[] {
    if (!Buffer.isBuffer(chunk) || chunk.length > this.#maximum + 4 || this.#buffer.length + chunk.length > this.#maximum + 4) {
      this.#buffer = Buffer.alloc(0);
      throw new ReservationWatchdogError("RESERVATION_WATCHDOG_OUTPUT_INVALID");
    }
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    const frames: Buffer[] = [];
    while (this.#buffer.length >= 4) {
      const length = this.#buffer.readUInt32BE(0);
      if (length === 0 || length > this.#maximum) {
        this.#buffer = Buffer.alloc(0);
        throw new ReservationWatchdogError("RESERVATION_WATCHDOG_OUTPUT_INVALID");
      }
      if (this.#buffer.length < length + 4) break;
      frames.push(this.#buffer.subarray(4, length + 4));
      this.#buffer = this.#buffer.subarray(length + 4);
    }
    return frames;
  }
  finish(): void {
    if (this.#buffer.length !== 0) {
      this.#buffer = Buffer.alloc(0);
      throw new ReservationWatchdogError("RESERVATION_WATCHDOG_OUTPUT_INVALID");
    }
  }
}

/** Validate one watchdog response body (without the 4-byte frame header). */
export function decodeReservationWatchdogResponse(bytes: Buffer, expected: Readonly<{ sequence: number; command: string }>): ReservationWatchdogResponse {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > RESERVATION_WATCHDOG_MAX_RESPONSE_BYTES) throw new ReservationWatchdogError("RESERVATION_WATCHDOG_RESPONSE_INVALID");
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new ReservationWatchdogError("RESERVATION_WATCHDOG_RESPONSE_INVALID"); }
  let parsed: unknown;
  try { parsed = JSON.parse(source); } catch { throw new ReservationWatchdogError("RESERVATION_WATCHDOG_RESPONSE_INVALID"); }
  if (!isObject(parsed) || !uniqueBoundedKeys(source)) throw new ReservationWatchdogError("RESERVATION_WATCHDOG_RESPONSE_INVALID");
  if (!exactKeys(parsed, ["version", "status", "code", "sequence", "command", "payload"]) && !exactKeys(parsed, ["version", "status", "code", "sequence", "command"])) throw new ReservationWatchdogError("RESERVATION_WATCHDOG_RESPONSE_INVALID");
  if (parsed.version !== RESERVATION_WATCHDOG_PROTOCOL_VERSION || !["ok", "denied", "error"].includes(parsed.status as string)) throw new ReservationWatchdogError("RESERVATION_WATCHDOG_RESPONSE_INVALID");
  if (!isCode(parsed.code) || parsed.sequence !== expected.sequence || parsed.command !== expected.command) throw new ReservationWatchdogError("RESERVATION_WATCHDOG_RESPONSE_INVALID");
  let payload: Readonly<Record<string, unknown>> | undefined;
  if (Object.hasOwn(parsed, "payload")) {
    if (!isObject(parsed.payload)) throw new ReservationWatchdogError("RESERVATION_WATCHDOG_RESPONSE_INVALID");
    if (Buffer.byteLength(JSON.stringify(parsed.payload), "utf8") > RESERVATION_WATCHDOG_MAX_RESPONSE_BYTES) throw new ReservationWatchdogError("RESERVATION_WATCHDOG_RESPONSE_INVALID");
    payload = parsed.payload;
  }
  return Object.freeze({
    version: RESERVATION_WATCHDOG_PROTOCOL_VERSION,
    status: parsed.status as "ok" | "denied" | "error",
    code: parsed.code,
    sequence: parsed.sequence as number,
    command: parsed.command as string,
    ...(payload ? { payload } : {}),
  });
}

export type ReservationWatchdogClientOptions = Readonly<{
  executable: string;
  owner?: string;
  spawnProcess?: ReservationWatchdogSpawnPort;
  now?: () => number;
  timeoutMs?: number;
}>;

export type ReservationWatchdogRequestInput = Readonly<{
  leaseId: string;
  actionDigest: string;
  deadlineMonoMs: number;
  ttlMs: number;
  target: ReservationWatchdogTarget;
  binding: ReservationWatchdogBinding;
  surfaceSet?: readonly string[];
  disableTarget?: boolean;
}>;

/** Closed framed JSON client over `AppPilot.Helper.exe --reservation-watchdog` stdio. */
export class ReservationWatchdogClient {
  readonly #executable: string;
  readonly #owner: string;
  readonly #spawnProcess: ReservationWatchdogSpawnPort;
  readonly #verifyAssets: boolean;
  readonly #timeoutMs: number;
  #proc: WatchdogChild | undefined;
  #sequence = 0;
  #busy = false;
  #closed = false;
  #broken = false;

  constructor(options: ReservationWatchdogClientOptions) {
    if (!options || !boundedText(options.executable, 1024)) throw new TypeError("reservation watchdog requires a bounded executable path");
    if (options.owner !== undefined && !isHex32(options.owner)) throw new TypeError("reservation watchdog owner must be 32 lowercase hex characters");
    // SAFETY: the default spawn port is Node's child_process.spawn; the client parses the returned object at its own stdio boundary.
    const defaultSpawn = spawn as unknown as ReservationWatchdogSpawnPort;
    if (options.timeoutMs !== undefined && !positiveInt(options.timeoutMs, 60_000)) throw new TypeError("reservation watchdog timeout must be 1..60000ms");
    this.#executable = path.resolve(options.executable);
    this.#owner = options.owner ?? randomBytes(16).toString("hex");
    this.#spawnProcess = options.spawnProcess ?? defaultSpawn;
    this.#verifyAssets = options.spawnProcess === undefined || options.spawnProcess === defaultSpawn;
    this.#timeoutMs = options.timeoutMs ?? 5_000;
  }

  get owner(): string { return this.#owner; }
  get sequence(): number { return this.#sequence; }
  isUnavailable(): boolean { return this.#closed || this.#broken; }

  async #ensureProcess(): Promise<WatchdogChild> {
    if (this.#closed || this.#broken) throw new ReservationWatchdogError("RESERVATION_WATCHDOG_UNAVAILABLE");
    if (this.#proc) return this.#proc;
    let executable: string;
    if (this.#verifyAssets) {
      try { executable = (await validateNativeBundle(this.#executable)).executable; }
      catch { this.#broken = true; throw new ReservationWatchdogError("RESERVATION_WATCHDOG_ASSET_UNAVAILABLE"); }
    } else {
      executable = this.#executable;
    }
    let proc: WatchdogChild;
    try {
      const spawned = this.#spawnProcess(executable, [RESERVATION_WATCHDOG_ARG], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
      if (!spawned || typeof spawned !== "object") throw new Error("missing watchdog process");
      proc = spawned as WatchdogChild;
      if (!proc.stdin || !proc.stdout || !proc.stderr) throw new Error("missing watchdog stdio");
    } catch {
      this.#broken = true;
      throw new ReservationWatchdogError("RESERVATION_WATCHDOG_SPAWN_FAILED");
    }
    this.#proc = proc;
    try { proc.stderr.on("data", () => { /* never surface untrusted helper diagnostics */ }); } catch { /* bounded protocol only */ }
    try { proc.unref?.(); } catch { /* optional parent exit decoupling */ }
    const forget = () => { if (this.#proc === proc) this.#proc = undefined; };
    try { proc.once("exit", forget); proc.once("error", forget); } catch { /* process listeners are best effort */ }
    return proc;
  }

  #dispose(): void {
    const proc = this.#proc;
    this.#proc = undefined;
    if (!proc) return;
    try {
      proc.stdin.destroy?.();
      proc.stdout.destroy?.();
      proc.stderr.destroy?.();
      proc.kill?.();
    } catch { /* pipe-close restoration is owned by the watchdog */ }
  }

  async request(command: ReservationWatchdogCommand, input: ReservationWatchdogRequestInput): Promise<ReservationWatchdogResponse> {
    if (this.#closed || this.#broken) throw new ReservationWatchdogError("RESERVATION_WATCHDOG_UNAVAILABLE");
    if (this.#busy) throw new ReservationWatchdogError("RESERVATION_WATCHDOG_BUSY");
    const sequence = this.#sequence + 1;
    if (!positiveInt(sequence, 0x7fffffff)) {
      this.#broken = true;
      throw new ReservationWatchdogError("RESERVATION_WATCHDOG_SEQUENCE_EXHAUSTED");
    }
    const surfaces = input.surfaceSet ?? ["window"];
    const validated = validateReservationWatchdogRequest({
      version: RESERVATION_WATCHDOG_PROTOCOL_VERSION,
      owner: this.#owner,
      sequence,
      command,
      leaseId: input.leaseId,
      actionDigest: input.actionDigest,
      deadlineMonoMs: input.deadlineMonoMs,
      ttlMs: input.ttlMs,
      target: input.target,
      binding: input.binding,
      surfaceSet: surfaces,
      disableTarget: input.disableTarget === true,
    });
    if (!validated.ok) throw new ReservationWatchdogError(validated.code);
    const frame = encodeReservationWatchdogFrame(validated.request);
    this.#busy = true;
    try {
      const proc = await this.#ensureProcess();
      const raw = await new Promise<Buffer>((resolve, reject) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const decoder = new ReservationWatchdogFrameDecoder(RESERVATION_WATCHDOG_MAX_RESPONSE_BYTES);
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          proc.stdout.off?.("data", onData);
          proc.stdout.off?.("end", onEnd);
          proc.stdout.off?.("error", onError);
          proc.off?.("exit", onExit);
          proc.off?.("error", onProcessError);
        };
        const finish = (error: Error | undefined, value?: Buffer) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (error) reject(error); else resolve(value!);
        };
        const onData = (chunk: Buffer) => {
          try {
            const frames = decoder.push(chunk);
            if (frames.length > 1) throw new ReservationWatchdogError("RESERVATION_WATCHDOG_UNSOLICITED_OUTPUT");
            if (frames.length === 1) {
              decoder.finish();
              finish(undefined, frames[0]!);
            }
          } catch (error) {
            finish(error instanceof ReservationWatchdogError ? error : new ReservationWatchdogError("RESERVATION_WATCHDOG_RESPONSE_INVALID"));
          }
        };
        const onEnd = () => finish(new ReservationWatchdogError("RESERVATION_WATCHDOG_EOF"));
        const onError = () => finish(new ReservationWatchdogError("RESERVATION_WATCHDOG_STREAM_ERROR"));
        const onExit = () => finish(new ReservationWatchdogError("RESERVATION_WATCHDOG_EXITED"));
        const onProcessError = () => finish(new ReservationWatchdogError("RESERVATION_WATCHDOG_SPAWN_FAILED"));
        timer = setTimeout(() => finish(new ReservationWatchdogError("RESERVATION_WATCHDOG_TIMEOUT")), this.#timeoutMs);
        timer.unref?.();
        proc.stdout.on("data", onData);
        proc.stdout.once("end", onEnd);
        proc.stdout.once("error", onError);
        proc.once("exit", onExit);
        proc.once("error", onProcessError);
        try {
          proc.stdin.write(frame, (error) => { if (error) finish(new ReservationWatchdogError("RESERVATION_WATCHDOG_WRITE_FAILED")); });
        } catch {
          finish(new ReservationWatchdogError("RESERVATION_WATCHDOG_WRITE_FAILED"));
        }
      });
      const response = decodeReservationWatchdogResponse(raw, { sequence: validated.request.sequence, command: validated.request.command });
      this.#sequence = validated.request.sequence;
      return response;
    } catch (error) {
      // Transport/protocol uncertainty terminates the watchdog so pipe-close restoration runs; never replay.
      this.#broken = true;
      this.#dispose();
      if (error instanceof ReservationWatchdogError) throw error;
      throw new ReservationWatchdogError("RESERVATION_WATCHDOG_UNAVAILABLE");
    } finally {
      this.#busy = false;
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#dispose();
  }
}

/** Deterministic action binding for a descriptor and the live lease token. */
export function reservationWatchdogActionDigest(descriptor: ReservationDescriptor, leaseId: string): string {
  if (!descriptor || typeof descriptor !== "object" || typeof descriptor.targetRef !== "string" || !isHex64(leaseId)) {
    throw new ReservationWatchdogError("RESERVATION_LEASE_BINDING_INVALID");
  }
  if (descriptor.routeMode !== "background-uia" && descriptor.routeMode !== "foreground-takeover") throw new ReservationWatchdogError("RESERVATION_LEASE_BINDING_INVALID");
  return createHash("sha256").update(JSON.stringify([
    descriptor.contract, descriptor.descriptorId, descriptor.taskId, descriptor.attemptId, descriptor.generation,
    descriptor.routeRef, descriptor.method, descriptor.routeMode, descriptor.environmentId, descriptor.targetRef,
    descriptor.documentRef ?? null, descriptor.controlRef ?? null, leaseId,
  ]), "utf8").digest("hex");
}

export type ReservationWatchdogRestorePayload = Readonly<{ released: boolean; verified: boolean; targetUsable: boolean; heldInput: boolean }>;
export type ReservationWatchdogStatusResult =
  | Readonly<{ ok: true; reserved: boolean; restore?: "restored" }>
  | Readonly<{ ok: false; code: string; restore?: "uncertain" }>;
export type ReservationWatchdogHeartbeatResult =
  | Readonly<{ ok: true; expiresAtMonoMs: number }>
  | Readonly<{ ok: false; code: string; expired?: true; restore?: "uncertain" }>;
export type ReservationWatchdogRestoreResult =
  | Readonly<{ ok: true; targetUsable: boolean }>
  | Readonly<{ ok: false; code: string; uncertain: true }>;

function parseStatusPayload(value: unknown): boolean | undefined {
  if (!isObject(value) || !exactKeys(value, ["reserved"]) || typeof value.reserved !== "boolean") return undefined;
  return value.reserved;
}

function parseHeartbeatPayload(value: unknown): number | undefined {
  if (!isObject(value) || !exactKeys(value, ["reserved", "expiresAtMonoMs"]) || value.reserved !== true || !positiveInt(value.expiresAtMonoMs)) return undefined;
  return value.expiresAtMonoMs;
}

export function parseReservationWatchdogRestorePayload(value: unknown): ReservationWatchdogRestorePayload | undefined {
  if (!isObject(value) || !exactKeys(value, ["released", "verified", "targetUsable", "heldInput"])) return undefined;
  if (typeof value.released !== "boolean" || typeof value.verified !== "boolean" || typeof value.targetUsable !== "boolean" || typeof value.heldInput !== "boolean") return undefined;
  return Object.freeze({ released: value.released, verified: value.verified, targetUsable: value.targetUsable, heldInput: value.heldInput });
}

function translateStatusResponse(response: ReservationWatchdogResponse): ReservationWatchdogStatusResult {
  if (response.status !== "ok") {
    if (response.code === "RESTORE_UNCERTAIN") return { ok: false, code: "RESTORE_UNCERTAIN", restore: "uncertain" };
    return { ok: false, code: response.code };
  }
  const reserved = parseStatusPayload(response.payload);
  if (reserved === undefined) return { ok: false, code: "RESERVATION_WATCHDOG_RESPONSE_INVALID" };
  if (response.code === "IDLE") return reserved === false ? { ok: true, reserved: false } : { ok: false, code: "RESERVATION_WATCHDOG_RESPONSE_INVALID" };
  if (response.code === "RESERVED") return reserved === true ? { ok: true, reserved: true } : { ok: false, code: "RESERVATION_WATCHDOG_RESPONSE_INVALID" };
  if (response.code === "EXPIRED_RESTORED" || response.code === "TARGET_LOST_RESTORED") return reserved === false ? { ok: true, reserved: false, restore: "restored" } : { ok: false, code: "RESERVATION_WATCHDOG_RESPONSE_INVALID" };
  if (response.code === "EXPIRY_RESTORE_UNCERTAIN") return reserved === false ? { ok: false, code: "EXPIRY_RESTORE_UNCERTAIN", restore: "uncertain" } : { ok: false, code: "RESERVATION_WATCHDOG_RESPONSE_INVALID" };
  return { ok: false, code: response.code };
}

function translateFenceResponse(response: ReservationWatchdogResponse): ReservationWatchdogRestoreResult {
  if (response.status === "ok" && response.code === "FENCED_RESTORED") {
    const payload = parseReservationWatchdogRestorePayload(response.payload);
    if (!payload || payload.released !== true || payload.verified !== true || payload.heldInput !== false) return { ok: false, code: "RESERVATION_WATCHDOG_RESPONSE_INVALID", uncertain: true };
    return { ok: true, targetUsable: payload.targetUsable };
  }
  if (response.code === "FENCE_RESTORE_UNCERTAIN") return { ok: false, code: "FENCE_RESTORE_UNCERTAIN", uncertain: true };
  if (response.status === "ok" && response.code === "FENCED_RESTORED") return { ok: false, code: "RESERVATION_WATCHDOG_RESPONSE_INVALID", uncertain: true };
  return { ok: false, code: response.code, uncertain: true };
}

function translateReleaseResponse(response: ReservationWatchdogResponse): ReservationWatchdogRestoreResult {
  if (response.status === "ok" && response.code === "RELEASED_RESTORED") {
    const payload = parseReservationWatchdogRestorePayload(response.payload);
    if (!payload || payload.released !== true || payload.verified !== true || payload.heldInput !== false) return { ok: false, code: "RESERVATION_WATCHDOG_RESPONSE_INVALID", uncertain: true };
    return { ok: true, targetUsable: payload.targetUsable };
  }
  if (response.code === "RELEASED_TARGET_REPLACED") return { ok: false, code: "RESERVATION_RELEASE_TARGET_REPLACED", uncertain: true };
  if (response.code === "RELEASE_UNCERTAIN") return { ok: false, code: "RELEASE_UNCERTAIN", uncertain: true };
  return { ok: false, code: response.code, uncertain: true };
}

function parseOwnedChanges(value: unknown): readonly OwnedChangeDescriptor[] | undefined {
  if (!Array.isArray(value) || value.length > 8) return undefined;
  const changes: OwnedChangeDescriptor[] = [];
  for (const item of value) {
    if (!isObject(item) || !exactKeys(item, ["kind", "ref", "previousState", "surfaces", "digest"])) return undefined;
    if (item.kind !== "window-disable" && item.kind !== "target-shield" && item.kind !== "worker-fence" && item.kind !== "none") return undefined;
    if (!boundedText(item.ref, 160) || !boundedText(item.previousState, 64) || !isHex64(item.digest)) return undefined;
    const surfaces = parseSurfaces(item.surfaces);
    if (!surfaces) return undefined;
    changes.push(Object.freeze({ kind: item.kind, ref: item.ref, previousState: item.previousState, surfaces, digest: item.digest }));
  }
  return Object.freeze(changes);
}

function parseReserveAck(response: ReservationWatchdogResponse, descriptor: ReservationDescriptor, leaseId: string, target: ReservationWatchdogTarget, surfaces: readonly string[]): ReservationAck | undefined {
  const payload = response.payload;
  if (!isObject(payload) || !exactKeys(payload, [
    "leaseId", "targetIdentity", "targetRef", "generation", "taskId", "attemptId", "routeRef", "routeMode", "environmentId",
    "expiresAtMonoMs", "ttlMs", "surfaces", "previousState", "ownedChanges", "exclusionMethod", "enableWindowUsed",
  ])) return undefined;
  if (payload.leaseId !== leaseId || !isHex64(payload.targetIdentity) || !positiveInt(payload.expiresAtMonoMs) || !positiveInt(payload.ttlMs, RESERVATION_WATCHDOG_MAX_TTL_MS)) return undefined;
  if (payload.targetIdentity !== reservationWatchdogTargetIdentity(target)) return undefined;
  if (payload.targetRef !== descriptor.targetRef || payload.generation !== descriptor.generation || payload.taskId !== descriptor.taskId ||
    payload.attemptId !== descriptor.attemptId || payload.routeRef !== descriptor.routeRef || payload.routeMode !== descriptor.routeMode ||
    payload.environmentId !== descriptor.environmentId) return undefined;
  if (payload.exclusionMethod !== RESERVATION_WATCHDOG_EXCLUSION_METHOD || payload.enableWindowUsed !== false) return undefined;
  const returnedSurfaces = parseSurfaces(payload.surfaces);
  if (!returnedSurfaces || JSON.stringify(returnedSurfaces) !== JSON.stringify(surfaces)) return undefined;
  if (payload.previousState !== "enabled" && payload.previousState !== "disabled") return undefined;
  const ownedChanges = parseOwnedChanges(payload.ownedChanges);
  if (!ownedChanges || ownedChanges.length === 0 || ownedChanges.some((change) => change.kind !== "target-shield")) return undefined;
  return Object.freeze({
    leaseId,
    generation: descriptor.generation,
    taskId: descriptor.taskId,
    attemptId: descriptor.attemptId,
    routeRef: descriptor.routeRef,
    routeMode: descriptor.routeMode,
    targetIdentity: descriptor.targetRef,
    environmentId: descriptor.environmentId,
    coveredSurfaces: returnedSurfaces,
    previousState: payload.previousState,
    ownedChanges,
    expiresAtMonoMs: payload.expiresAtMonoMs,
  });
}

function surfacesForDescriptor(descriptor: ReservationDescriptor): readonly string[] {
  const surfaces: string[] = [];
  for (const change of descriptor.ownedChanges ?? []) {
    for (const surface of change.surfaces) {
      if (boundedText(surface, 64) && !surfaces.includes(surface) && surfaces.length < 32) surfaces.push(surface);
    }
  }
  return surfaces.length ? Object.freeze(surfaces) : Object.freeze(["window"]);
}

function watchdogErrorCode(error: unknown, fallback: string): string {
  if (error instanceof ReservationWatchdogError && isCode(error.code)) return error.code;
  if (error instanceof Error && isCode(error.message)) return error.message;
  return isCode(fallback) ? fallback : "RESERVATION_WATCHDOG_UNAVAILABLE";
}

export type ReservationWatchdogDriverOptions = Readonly<{
  executable: string;
  /** Root for the cross-process owner lock files and persisted intent records. */
  root?: string;
  crossProcess?: CrossProcessOwnerPort;
  owner?: string;
  spawnProcess?: ReservationWatchdogSpawnPort;
  now?: () => number;
  timeoutMs?: number;
  /** Legacy option; EnableWindow is refused. Kept so callers get an explicit refusal instead of a silent switch. */
  disableTarget?: boolean;
  resolveTarget?: (descriptor: ReservationDescriptor) => ReservationWatchdogTarget | undefined;
  /** Test/host override for emergency-control availability; default is a live watchdog status preflight. */
  emergencyControl?: () => boolean | Promise<boolean>;
}>;

export type ReservationWatchdogDriver = ReservationDriver & Readonly<{
  exclusionMethod: typeof RESERVATION_WATCHDOG_EXCLUSION_METHOD;
  watchdog: ReservationWatchdogClient;
  heartbeat(leaseId: string, descriptor: ReservationDescriptor, deadlineMonoMs?: number): Promise<ReservationWatchdogHeartbeatResult>;
  status(input?: Readonly<{ descriptor?: ReservationDescriptor; leaseId?: string }>): Promise<ReservationWatchdogStatusResult>;
  close(): Promise<void>;
}>;

type TrackedLease = {
  descriptor: ReservationDescriptor;
  leaseId: string;
  actionDigest: string;
  target?: ReservationWatchdogTarget;
  surfaces: readonly string[];
  state: "denied" | "attempted" | "owned" | "fenced" | "released" | "uncertain";
  restore?: { readonly ok: boolean; readonly targetUsable?: boolean; readonly code?: string };
};

const PREFLIGHT_TARGET: ReservationWatchdogTarget = Object.freeze({ app: "preflight", processId: 1, processStartUtcTicks: "1", windowHandle: "1" });
const PREFLIGHT_BINDING: ReservationWatchdogBinding = Object.freeze({ taskId: "preflight", attemptId: "preflight", generation: "preflight", routeRef: "preflight", routeMode: "background-uia", environmentId: "preflight" });
const ZERO_DIGEST = "0".repeat(64);

function bindingForDescriptor(descriptor: ReservationDescriptor): ReservationWatchdogBinding | undefined {
  if (!descriptor || typeof descriptor !== "object") return undefined;
  const validated = validateReservationWatchdogBinding({
    taskId: descriptor.taskId, attemptId: descriptor.attemptId, generation: descriptor.generation,
    routeRef: descriptor.routeRef, routeMode: descriptor.routeMode, environmentId: descriptor.environmentId,
  });
  return validated.ok ? validated.binding : undefined;
}

function leaseTtlMs(now: () => number, deadlineMonoMs: number | undefined, fallback: number): number | undefined {
  const deadline = deadlineMonoMs ?? now() + fallback;
  const ttl = deadline - now();
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > RESERVATION_WATCHDOG_MAX_TTL_MS) return undefined;
  return ttl;
}

function descriptorMatchesTrack(descriptor: ReservationDescriptor, track: TrackedLease): boolean {
  return descriptor.descriptorId === track.descriptor.descriptorId && descriptor.generation === track.descriptor.generation &&
    descriptor.taskId === track.descriptor.taskId && descriptor.attemptId === track.descriptor.attemptId &&
    descriptor.routeRef === track.descriptor.routeRef && descriptor.routeMode === track.descriptor.routeMode &&
    descriptor.environmentId === track.descriptor.environmentId && descriptor.targetRef === track.descriptor.targetRef;
}

/**
 * Production ReservationDriver: file lock for cross-process ownership, closed
 * watchdog stdio client for reversible per-window exclusion, persisted intent,
 * restore translation and emergency-control preflight.
 */
export function createReservationWatchdogDriver(options: ReservationWatchdogDriverOptions): ReservationWatchdogDriver {
  if (!options || typeof options !== "object") throw new TypeError("reservation watchdog driver requires options");
  const root = typeof options.root === "string" && options.root.length > 0 ? path.resolve(options.root) : undefined;
  const crossProcess = options.crossProcess ?? (root ? createFileCrossProcessOwnerPort(root) : undefined);
  if (!crossProcess) throw new TypeError("reservation watchdog driver requires root or crossProcess");
  const intentsDir = root ? path.join(root, "intents") : undefined;
  const now = options.now ?? (() => Date.now());
  const client = new ReservationWatchdogClient({
    executable: options.executable,
    ...(options.owner !== undefined ? { owner: options.owner } : {}),
    ...(options.spawnProcess !== undefined ? { spawnProcess: options.spawnProcess } : {}),
    now,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  const leases = new Map<string, TrackedLease>();
  const descriptorLeases = new Map<string, string>();
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = queue.then(operation, operation);
    queue = run.then(() => undefined, () => undefined);
    return run;
  };
  const resolveTarget = (descriptor: ReservationDescriptor): ReservationWatchdogTarget | undefined => {
    if (options.resolveTarget) {
      try {
        const supplied = options.resolveTarget(descriptor);
        if (supplied !== undefined) {
          const validated = validateReservationWatchdogTarget(supplied);
          if (validated.ok) return validated.target;
          return undefined;
        }
      } catch { return undefined; }
    }
    return parseReservationWatchdogTargetRef(descriptor?.targetRef);
  };
  const leaseTimeoutMs = Math.min(60_000, Math.max(1_000, options.timeoutMs ?? 5_000));

  async function fenceInternal(leaseId: string, descriptor: ReservationDescriptor, _reason: ReservationReason): Promise<ReservationWatchdogRestoreResult> {
    if (!isHex64(leaseId)) return { ok: false, code: "LEASE_BINDING_REQUIRED", uncertain: true };
    const track = leases.get(leaseId);
    if (track && !descriptorMatchesTrack(descriptor, track)) return { ok: false, code: "RESERVATION_LEASE_SCOPE_MISMATCH", uncertain: true };
    if (track && track.state === "denied") return { ok: true, targetUsable: true };
    if (track && (track.state === "fenced" || track.state === "released")) {
      if (track.restore?.ok === true) return { ok: true, targetUsable: track.restore.targetUsable !== false };
      return { ok: false, code: track.restore?.code ?? "RESERVATION_FENCE_UNCERTAIN", uncertain: true };
    }
    const target = track?.target ?? resolveTarget(descriptor);
    if (!target) return { ok: false, code: "RESERVATION_TARGET_BINDING_MISSING", uncertain: true };
    const binding = bindingForDescriptor(track?.descriptor ?? descriptor);
    if (!binding) return { ok: false, code: "RESERVATION_LEASE_BINDING_INVALID", uncertain: true };
    const ttlMs = leaseTtlMs(now, undefined, leaseTimeoutMs);
    if (ttlMs === undefined) return { ok: false, code: "DEADLINE_INVALID", uncertain: true };
    let actionDigest: string;
    try { actionDigest = track?.actionDigest ?? reservationWatchdogActionDigest(descriptor, leaseId); }
    catch { return { ok: false, code: "RESERVATION_LEASE_BINDING_INVALID", uncertain: true }; }
    const surfaces = track?.surfaces.length ? track.surfaces : surfacesForDescriptor(descriptor);
    let response: ReservationWatchdogResponse;
    try {
      response = await client.request("fence", { leaseId, actionDigest, deadlineMonoMs: now() + ttlMs, ttlMs, target, binding, surfaceSet: surfaces, disableTarget: false });
    } catch (error) {
      const code = watchdogErrorCode(error, "RESERVATION_WATCHDOG_UNAVAILABLE");
      if (track) { track.state = "uncertain"; track.restore = { ok: false, code }; }
      return { ok: false, code, uncertain: true };
    }
    const translated = translateFenceResponse(response);
    if (track) {
      if (translated.ok) { track.state = "fenced"; track.restore = { ok: true, targetUsable: translated.targetUsable }; }
      else { track.state = "uncertain"; track.restore = { ok: false, code: translated.code }; }
    }
    return translated;
  }

  const driver: ReservationWatchdogDriver = {
    now,
    exclusionMethod: RESERVATION_WATCHDOG_EXCLUSION_METHOD,
    watchdog: client,
    crossProcess,
    async emergencyControlAvailable() {
      if (options.emergencyControl) {
        try { return (await options.emergencyControl()) === true; } catch { return false; }
      }
      const preflight = await driver.status();
      return preflight.ok === true;
    },
    async persistIntent(descriptor) {
      if (!intentsDir) return false;
      if (!descriptor || typeof descriptor !== "object" || typeof descriptor.descriptorId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/u.test(descriptor.descriptorId)) return false;
      try {
        await mkdir(intentsDir, { recursive: true });
        const body = JSON.stringify({ version: 1, descriptor });
        if (Buffer.byteLength(body, "utf8") > 64 * 1024) return false;
        const handle = await open(path.join(intentsDir, `${descriptor.descriptorId}.json`), "w", 0o600);
        try {
          await handle.writeFile(body, "utf8");
          await handle.sync().catch(() => undefined);
        } finally {
          await handle.close();
        }
        return true;
      } catch { return false; }
    },
    reserve(input) {
      return serial(async () => {
        if (options.disableTarget === true) return { ok: false as const, code: "ENABLEWINDOW_EXCLUSION_FORBIDDEN" };
        if (!isHex64(input.leaseId)) return { ok: false as const, code: "RESERVATION_LEASE_BINDING_INVALID" };
        const binding = bindingForDescriptor(input.descriptor);
        if (!binding) return { ok: false as const, code: "RESERVATION_LEASE_BINDING_INVALID" };
        let actionDigest: string;
        try { actionDigest = reservationWatchdogActionDigest(input.descriptor, input.leaseId); }
        catch { return { ok: false as const, code: "RESERVATION_LEASE_BINDING_INVALID" }; }
        const track: TrackedLease = {
          descriptor: input.descriptor,
          leaseId: input.leaseId,
          actionDigest,
          surfaces: Object.freeze(["window"]),
          state: "denied",
        };
        leases.set(input.leaseId, track);
        descriptorLeases.set(input.descriptor.descriptorId, input.leaseId);
        const target = resolveTarget(input.descriptor);
        if (!target) return { ok: false as const, code: "RESERVATION_TARGET_BINDING_MISSING" };
        const surfaces = parseSurfaces(input.surfaces);
        if (!surfaces || surfaces.length === 0) return { ok: false as const, code: "RESERVATION_SURFACES_INVALID" };
        if (!positiveInt(input.deadlineMonoMs)) return { ok: false as const, code: "DEADLINE_INVALID" };
        const ttlMs = leaseTtlMs(now, input.deadlineMonoMs, leaseTimeoutMs);
        if (ttlMs === undefined) return { ok: false as const, code: "DEADLINE_INVALID" };
        track.target = target;
        track.surfaces = surfaces;
        track.state = "attempted";
        let response: ReservationWatchdogResponse;
        try {
          response = await client.request("reserve", {
            leaseId: input.leaseId,
            actionDigest,
            deadlineMonoMs: input.deadlineMonoMs,
            ttlMs,
            target,
            binding,
            surfaceSet: surfaces,
            disableTarget: false,
          });
        } catch (error) {
          track.state = "uncertain";
          return { ok: false as const, code: watchdogErrorCode(error, "RESERVATION_WATCHDOG_UNAVAILABLE") };
        }
        if (response.status !== "ok") {
          track.state = "denied";
          return { ok: false as const, code: response.code };
        }
        if (response.code !== "RESERVATION_RESERVED") {
          track.state = "uncertain";
          return { ok: false as const, code: response.code === "RESERVATION_RESERVED" ? "RESERVATION_WATCHDOG_RESPONSE_INVALID" : response.code };
        }
        const ack = parseReserveAck(response, input.descriptor, input.leaseId, target, surfaces);
        if (!ack) {
          track.state = "uncertain";
          return { ok: false as const, code: "RESERVATION_WATCHDOG_RESPONSE_INVALID" };
        }
        track.state = "owned";
        return { ok: true as const, ack };
      });
    },
    async heartbeat(leaseId, descriptor, deadlineMonoMs) {
      return serial(async (): Promise<ReservationWatchdogHeartbeatResult> => {
        if (!isHex64(leaseId)) return { ok: false, code: "LEASE_BINDING_REQUIRED" };
        const track = leases.get(leaseId);
        if (track && !descriptorMatchesTrack(descriptor, track)) return { ok: false, code: "RESERVATION_LEASE_SCOPE_MISMATCH" };
        const target = track?.target ?? resolveTarget(descriptor);
        if (!target) return { ok: false, code: "RESERVATION_TARGET_BINDING_MISSING" };
        const binding = bindingForDescriptor(track?.descriptor ?? descriptor);
        if (!binding) return { ok: false, code: "RESERVATION_LEASE_BINDING_INVALID" };
        let actionDigest: string;
        try { actionDigest = track?.actionDigest ?? reservationWatchdogActionDigest(descriptor, leaseId); }
        catch { return { ok: false, code: "RESERVATION_LEASE_BINDING_INVALID" }; }
        const deadline = deadlineMonoMs ?? now() + leaseTimeoutMs;
        if (!positiveInt(deadline)) return { ok: false, code: "DEADLINE_INVALID" };
        const ttlMs = leaseTtlMs(now, deadline, leaseTimeoutMs);
        if (ttlMs === undefined) return { ok: false, code: "DEADLINE_INVALID" };
        const surfaces = track?.surfaces.length ? track.surfaces : surfacesForDescriptor(descriptor);
        let response: ReservationWatchdogResponse;
        try {
          response = await client.request("heartbeat", { leaseId, actionDigest, deadlineMonoMs: deadline, ttlMs, target, binding, surfaceSet: surfaces, disableTarget: false });
        } catch (error) {
          if (track && track.state === "owned") track.state = "uncertain";
          return { ok: false, code: watchdogErrorCode(error, "RESERVATION_WATCHDOG_UNAVAILABLE") };
        }
        if (response.status === "ok" && response.code === "HEARTBEAT_ACCEPTED") {
          const expiresAtMonoMs = parseHeartbeatPayload(response.payload);
          if (expiresAtMonoMs === undefined) {
            if (track) track.state = "uncertain";
            return { ok: false, code: "RESERVATION_WATCHDOG_RESPONSE_INVALID", restore: "uncertain" };
          }
          if (track) track.state = "owned";
          return { ok: true, expiresAtMonoMs };
        }
        if (response.code === "LEASE_EXPIRED") {
          if (track) track.state = "uncertain";
          return { ok: false, code: "LEASE_EXPIRED", expired: true, restore: "uncertain" };
        }
        return { ok: false, code: response.code };
      });
    },
    fence(leaseId, descriptor, reason) {
      return serial(async () => { await fenceInternal(leaseId, descriptor, reason); });
    },
    quiesce(leaseId, descriptor, reason) {
      return serial(async () => {
        if (!isHex64(leaseId)) return { ok: false, code: "LEASE_BINDING_REQUIRED", uncertain: true };
        const track = leases.get(leaseId);
        if (track && track.state === "denied") return { ok: true };
        if (track && (track.state === "fenced" || track.state === "released")) {
          if (track.restore?.ok === true) return { ok: true };
          return { ok: false, code: "RESERVATION_QUIESCE_UNCERTAIN", uncertain: true };
        }
        const fenced = await fenceInternal(leaseId, descriptor, reason);
        if (fenced.ok) return { ok: true };
        return { ok: false, code: "RESERVATION_QUIESCE_UNCERTAIN", uncertain: true };
      });
    },
    release(input) {
      return serial(async () => {
        const { leaseId, descriptor } = input;
        if (!isHex64(leaseId)) return { ok: false as const, code: "LEASE_BINDING_REQUIRED", uncertain: true as const };
        const track = leases.get(leaseId);
        if (!track) return { ok: false as const, code: "RESERVATION_LEASE_UNKNOWN", uncertain: true as const };
        if (!descriptorMatchesTrack(descriptor, track)) return { ok: false as const, code: "RESERVATION_LEASE_SCOPE_MISMATCH", uncertain: true as const };
        if (track.state === "denied") return { ok: true as const, targetUsable: true as const, heldInput: false as const, verified: true as const };
        if (track.state === "fenced" || track.state === "released") {
          if (track.restore?.ok === true && track.restore.targetUsable === true) return { ok: true as const, targetUsable: true as const, heldInput: false as const, verified: true as const };
          return { ok: false as const, code: track.restore?.code ?? "RESERVATION_RELEASE_UNCERTAIN", uncertain: true as const };
        }
        const target = track.target ?? resolveTarget(descriptor);
        if (!target) return { ok: false as const, code: "RESERVATION_TARGET_BINDING_MISSING", uncertain: true as const };
        const binding = bindingForDescriptor(track.descriptor);
        if (!binding) return { ok: false as const, code: "RESERVATION_LEASE_BINDING_INVALID", uncertain: true as const };
        const ttlMs = leaseTtlMs(now, undefined, leaseTimeoutMs);
        if (ttlMs === undefined) return { ok: false as const, code: "DEADLINE_INVALID", uncertain: true as const };
        const surfaces = track.surfaces.length ? track.surfaces : surfacesForDescriptor(descriptor);
        let response: ReservationWatchdogResponse;
        try {
          response = await client.request("release", { leaseId, actionDigest: track.actionDigest, deadlineMonoMs: now() + ttlMs, ttlMs, target, binding, surfaceSet: surfaces, disableTarget: false });
        } catch (error) {
          track.state = "uncertain";
          track.restore = { ok: false, code: watchdogErrorCode(error, "RESERVATION_WATCHDOG_UNAVAILABLE") };
          return { ok: false as const, code: "RESERVATION_RELEASE_UNCERTAIN", uncertain: true as const };
        }
        const translated = translateReleaseResponse(response);
        if (translated.ok) {
          track.state = "released";
          track.restore = { ok: true, targetUsable: translated.targetUsable };
          return { ok: true as const, targetUsable: translated.targetUsable, heldInput: false as const, verified: true as const };
        }
        track.state = "uncertain";
        track.restore = { ok: false, code: translated.code };
        return { ok: false as const, code: translated.code === "RELEASE_UNCERTAIN" ? "RESERVATION_RELEASE_UNCERTAIN" : translated.code, uncertain: true as const };
      });
    },
    async recover(descriptor, leaseToken) {
      return serial(async () => {
        const trackedId = descriptorLeases.get(descriptor.descriptorId);
        const track = trackedId ? leases.get(trackedId) : undefined;
        if (track && track.state === "denied") return { recovered: true as const };
        if (track && (track.state === "fenced" || track.state === "released")) {
          if (track.restore?.ok === true) return { recovered: true as const };
          return { recovered: false as const, code: track.restore?.code ?? "RESERVATION_RECOVERY_UNVERIFIED", unknownFacts: Object.freeze(["watchdog-restore"]) };
        }
        const effectiveLease = isHex64(leaseToken) ? leaseToken : track?.leaseId;
        if (!effectiveLease) return { recovered: false as const, code: "RESERVATION_RECOVERY_UNVERIFIED", unknownFacts: Object.freeze(["watchdog-restore"]) };
        const effectiveTrack = leases.get(effectiveLease);
        if (effectiveTrack && !descriptorMatchesTrack(descriptor, effectiveTrack)) return { recovered: false as const, code: "RESERVATION_LEASE_SCOPE_MISMATCH", unknownFacts: Object.freeze(["watchdog-restore"]) };
        const target = effectiveTrack?.target ?? track?.target ?? resolveTarget(descriptor);
        if (!target) return { recovered: false as const, code: "RESERVATION_TARGET_BINDING_MISSING", unknownFacts: Object.freeze(["watchdog-restore"]) };
        const binding = bindingForDescriptor(effectiveTrack?.descriptor ?? track?.descriptor ?? descriptor);
        if (!binding) return { recovered: false as const, code: "RESERVATION_LEASE_BINDING_INVALID", unknownFacts: Object.freeze(["watchdog-restore"]) };
        const ttlMs = leaseTtlMs(now, undefined, leaseTimeoutMs);
        if (ttlMs === undefined) return { recovered: false as const, code: "DEADLINE_INVALID", unknownFacts: Object.freeze(["watchdog-restore"]) };
        let actionDigest: string;
        try { actionDigest = effectiveTrack?.actionDigest ?? reservationWatchdogActionDigest(descriptor, effectiveLease); }
        catch { return { recovered: false as const, code: "RESERVATION_LEASE_BINDING_INVALID", unknownFacts: Object.freeze(["watchdog-restore"]) }; }
        const surfaces = effectiveTrack?.surfaces.length ? effectiveTrack.surfaces : surfacesForDescriptor(descriptor);
        let response: ReservationWatchdogResponse;
        try {
          response = await client.request("fence", { leaseId: effectiveLease, actionDigest, deadlineMonoMs: now() + ttlMs, ttlMs, target, binding, surfaceSet: surfaces, disableTarget: false });
        } catch (error) {
          return { recovered: false as const, code: watchdogErrorCode(error, "RESERVATION_WATCHDOG_UNAVAILABLE"), unknownFacts: Object.freeze(["watchdog-restore"]) };
        }
        const translated = translateFenceResponse(response);
        if (translated.ok) {
          if (effectiveTrack) { effectiveTrack.state = "fenced"; effectiveTrack.restore = { ok: true, targetUsable: translated.targetUsable }; }
          else if (track) { track.state = "fenced"; track.restore = { ok: true, targetUsable: translated.targetUsable }; }
          return { recovered: true as const };
        }
        if (effectiveTrack) { effectiveTrack.state = "uncertain"; effectiveTrack.restore = { ok: false, code: translated.code }; }
        else if (track) { track.state = "uncertain"; track.restore = { ok: false, code: translated.code }; }
        return { recovered: false as const, code: translated.code, unknownFacts: Object.freeze(["watchdog-restore"]) };
      });
    },
    async status(input) {
      return serial(async (): Promise<ReservationWatchdogStatusResult> => {
        const descriptor = input?.descriptor;
        const direct = input?.leaseId ? leases.get(input.leaseId) : undefined;
        const byDescriptorId = descriptor ? descriptorLeases.get(descriptor.descriptorId) : undefined;
        const track = direct ?? (byDescriptorId ? leases.get(byDescriptorId) : undefined);
        const leaseId = input?.leaseId && isHex64(input.leaseId) ? input.leaseId : track?.leaseId ?? ZERO_DIGEST;
        const target = track?.target ?? (descriptor ? resolveTarget(descriptor) : undefined) ?? PREFLIGHT_TARGET;
        let actionDigest = track?.actionDigest;
        if (!actionDigest) {
          if (descriptor) {
            try { actionDigest = reservationWatchdogActionDigest(descriptor, leaseId); }
            catch { actionDigest = ZERO_DIGEST; }
          } else {
            actionDigest = ZERO_DIGEST;
          }
        }
        const surfaces = track?.surfaces.length ? track.surfaces : Object.freeze(["window"]);
        const binding = (track ? bindingForDescriptor(track.descriptor) : descriptor ? bindingForDescriptor(descriptor) : undefined) ?? PREFLIGHT_BINDING;
        const ttlMs = leaseTtlMs(now, undefined, leaseTimeoutMs);
        if (ttlMs === undefined) return { ok: false, code: "DEADLINE_INVALID" };
        let response: ReservationWatchdogResponse;
        try {
          response = await client.request("status", { leaseId, actionDigest, deadlineMonoMs: now() + ttlMs, ttlMs, target, binding, surfaceSet: surfaces, disableTarget: false });
        } catch (error) {
          return { ok: false, code: watchdogErrorCode(error, "RESERVATION_WATCHDOG_UNAVAILABLE") };
        }
        const translated = translateStatusResponse(response);
        if (track && translated.restore === "restored") {
          track.state = "fenced";
          track.restore = { ok: true, targetUsable: true };
        } else if (track && translated.restore === "uncertain") {
          track.state = "uncertain";
          track.restore = { ok: false, code: translated.ok ? "EXPIRY_RESTORE_UNCERTAIN" : translated.code };
        }
        return translated;
      });
    },
    async close() {
      await serial(async () => { await client.close(); });
    },
  };
  return driver;
}
