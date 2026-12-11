import { createHmac, timingSafeEqual } from "node:crypto";
import { nativeHandleString, nativeTicksString, safePositive } from "./native-wire.ts";

/** Versioned private-control wire. Process start identities are decimal strings to avoid JS/.NET precision loss. */
export const NATIVE_GRANT_WIRE_VERSION = 2 as const;
export type NativeGrantWire = Readonly<{
  version: 2; session: string; task: string; attempt: string; environment: string;
  generation: string; workerPid: number; workerStartUtcTicks: string;
  app: string; processId: number; processStartUtcTicks: string;
  provider: string; model: string; purpose: "discovery" | "observed-target" | "input"; operation: string;
  /** HWND is decimal text: never round a native pointer through JavaScript Number. */
  windowHandle: string; frameId: string; frame: string;
  x: number; y: number; width: number; height: number; dpiX: number; dpiY: number; capturedAtUtcTicks: string;
  payload: string; payloadDigest: string;
  nonce: string; sequence: number; issuedAtMs: number; expiresAtMs: number;
}>;

const fields = ["version", "session", "task", "attempt", "environment", "generation", "workerPid", "workerStartUtcTicks", "app", "processId", "processStartUtcTicks", "provider", "model", "purpose", "operation", "windowHandle", "frameId", "frame", "x", "y", "width", "height", "dpiX", "dpiY", "capturedAtUtcTicks", "payload", "payloadDigest", "nonce", "sequence", "issuedAtMs", "expiresAtMs"] as const;
const text = (value: unknown, max = 256): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f-\u009f]/u.test(value) && wellFormed(value);
/** Reject unpaired UTF-16 surrogates before signing: .NET's UTF-8 writer refuses them, so a
 * signature over such text could never admit natively and must never be treated as valid. */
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
const int32 = (v: number) => Number.isInteger(v) && v >= -0x80000000 && v <= 0x7fffffff;
const uint32 = (v: number) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff;

/** Stable field order and no whitespace form the lossless cross-language MAC input. */
export function canonicalNativeGrantWire(message: NativeGrantWire): string {
  return JSON.stringify(fields.map((key) => message[key]));
}
export function signNativeGrantWire(message: NativeGrantWire, key: Uint8Array): string {
  validate(message);
  if (key.byteLength !== 32) throw new TypeError("private channel key must be 32 bytes");
  return createHmac("sha256", key).update(canonicalNativeGrantWire(message), "utf8").digest("hex");
}
export function verifyNativeGrantWire(message: NativeGrantWire, signature: string, key: Uint8Array): boolean {
  try {
    if (!/^[a-f0-9]{64}$/u.test(signature) || key.byteLength !== 32) return false;
    const expected = Buffer.from(signNativeGrantWire(message, key), "hex");
    return timingSafeEqual(expected, Buffer.from(signature, "hex"));
  } catch { return false; }
}

/** Stateful per-worker replay/expiry guard. A new private channel starts at sequence 1. */
type NativeGrantBinding = Pick<NativeGrantWire, "session" | "task" | "attempt" | "environment" | "generation" | "workerPid" | "workerStartUtcTicks">;
export class NativeGrantWireVerifier {
  #sequence = 0;
  readonly #key: Uint8Array;
  readonly #binding: NativeGrantBinding;
  readonly #now: () => number;
  readonly #maxLifetimeMs: number;
  constructor(key: Uint8Array, binding: NativeGrantBinding, now: () => number = Date.now, maxLifetimeMs = 60_000) {
    if (key.byteLength !== 32 || !Number.isInteger(maxLifetimeMs) || maxLifetimeMs < 1 || maxLifetimeMs > 60_000) throw new TypeError("invalid private grant verifier configuration");
    this.#key = Uint8Array.from(key); this.#binding = binding; this.#now = now; this.#maxLifetimeMs = maxLifetimeMs;
  }
  accept(message: NativeGrantWire, signature: string): boolean {
    try {
      validate(message);
      if (!verifyNativeGrantWire(message, signature, this.#key)) return false;
      for (const key of ["session", "task", "attempt", "environment", "generation", "workerPid", "workerStartUtcTicks"] as const) if (message[key] !== this.#binding[key]) return false;
      const now = this.#now();
      if (message.sequence !== this.#sequence + 1 || message.issuedAtMs > now + 1000 || message.expiresAtMs <= now || message.expiresAtMs <= message.issuedAtMs || message.expiresAtMs - message.issuedAtMs > this.#maxLifetimeMs) return false;
      this.#sequence = message.sequence;
      return true;
    } catch { return false; }
  }
}

function validate(m: NativeGrantWire): void {
  if (!m || m.version !== NATIVE_GRANT_WIRE_VERSION || ![m.session, m.task, m.attempt, m.environment, m.generation, m.provider, m.model].every(v => text(v, 128)) || !text(m.app) || !text(m.frame) || !text(m.payload, 1024) ||
      !wellFormed(m.payload) ||
      !safePositive(m.workerPid, 0x7fffffff) || !safePositive(m.processId, 0x7fffffff) || !safePositive(m.sequence, 0x7fffffff) || !safePositive(m.issuedAtMs) || !safePositive(m.expiresAtMs) ||
      !nativeTicksString(m.workerStartUtcTicks) || !nativeTicksString(m.processStartUtcTicks) || !/^[a-f0-9]{64}$/u.test(m.payloadDigest) || !/^[a-f0-9]{32}$/u.test(m.nonce) || !validTarget(m)) throw new TypeError("invalid native grant wire");
}
function validTarget(m: NativeGrantWire): boolean {
  if (m.purpose === "discovery") return (m.operation === "observe" || m.operation === "probe") && (m.windowHandle === "0" || nativeHandleString(m.windowHandle)) && m.frameId === "" && m.capturedAtUtcTicks === "0" && [m.x, m.y, m.width, m.height, m.dpiX, m.dpiY].every(v => v === 0);
  return ((m.purpose === "observed-target" && m.operation === "capture") || (m.purpose === "input" && m.operation === "input")) && nativeHandleString(m.windowHandle) && nativeTicksString(m.capturedAtUtcTicks) && text(m.frameId) && [m.x, m.y, m.width, m.height].every(int32) && m.width > 0 && m.height > 0 && [m.dpiX, m.dpiY].every(v => uint32(v) && v > 0);
}
