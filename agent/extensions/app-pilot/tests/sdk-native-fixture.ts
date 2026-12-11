import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { encodeFrame, FrameDecoder, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, parseRequest } from "../protocol.ts";
import { NativeGrantWireVerifier, type NativeGrantWire } from "../native-grant-wire.ts";
import { NATIVE_PROTOCOL_VERSION, type ExactObservedTarget } from "../native-wire.ts";

export function syntheticPng(width = 2, height = 2): string {
  const crc32 = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; } return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => { const name = Buffer.from(type), length = Buffer.alloc(4), crc = Buffer.alloc(4); length.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([name, data]))); return Buffer.concat([length, name, data, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) { const row = y * (width * 4 + 1); raw[row] = 0; for (let x = 0; x < width; x++) { const i = row + 1 + x * 4; raw[i] = 255; raw[i + 1] = (x * 17) & 255; raw[i + 2] = (y * 13) & 255; raw[i + 3] = 255; } }
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}
/** Current FILETIME ticks (100 ns since 1601) for fixtures that must look freshly captured. */
export const currentNativeTicks = (): string => ((BigInt(Date.now()) + 62135596800000n) * 10_000n).toString();

export function fakeObservationPayload(wire: NativeGrantWire, target: ExactObservedTarget, badGeometry = false) {
  if (wire.purpose === "discovery") {
    const { x, y, width, height, dpiX, dpiY } = target;
    const bounds = { x, y, width, height }, monitor = { device: "fake", bounds, dpiX, dpiY };
    const identity = { processId: wire.processId, processStartUtcTicks: wire.processStartUtcTicks, windowHandle: target.windowHandle, app: { kind: "win32", canonicalId: wire.app, verified: true } };
    return { observation: { window: { identity, title: "[REDACTED]", visible: true, minimized: false, foreground: true, cloaked: false, bounds, monitor }, nodes: [], truncated: false }, target };
  }
  const { x, y, width, height, dpiX, dpiY } = wire;
  const bounds = { x, y, width, height }, monitor = { device: "fake", bounds, dpiX, dpiY };
  return { frameId: "b".repeat(64), capturedAtUtcTicks: currentNativeTicks(), bounds, monitor, width: badGeometry ? width - 1 : width, height,
    mimeType: "image/png", bytes: syntheticPng(badGeometry ? width - 1 : width, height), privacyMapVersion: 1,
    privacyCoverage: "uia-only; non-hwnd-overlay-and-custom-canvas-coverage-unknown", protectedRegions: [{ x, y, width: 1, height: 1 }] };
}
/** Protocol-speaking mock OS process: authenticates the issuer's real admission messages and returns a bounded synthetic frame. */
export class FakeNativeCaptureProcess extends EventEmitter {
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough(); pid = 7654; killed = false;
  truncatedDiscovery = false;
  readonly requests: any[] = []; readonly admissions: any[] = []; private verifier?: NativeGrantWireVerifier;
  constructor() {
    super(); this.stdin.on("data", (chunk: Buffer) => {
      const decoder = new FrameDecoder(MAX_REQUEST_BYTES), message = parseRequest(decoder.push(chunk)[0]); this.requests.push(message);
      const reply = (status: string, code: string, payload?: unknown, admission?: object) => this.stdout.write(encodeFrame({ version: NATIVE_PROTOCOL_VERSION, id: message.id, status, code, owner: message.owner, sessionId: message.sessionId, ...(payload === undefined ? {} : { payload }), ...(admission ? { admission } : {}) }, MAX_RESPONSE_BYTES));
      if (message.operation === "handshake") { reply("ok", "HANDSHAKE_OK", { workerStartUtcTicks: "9223372036854775807" }); return; }
      if (message.operation === "grant-init") {
        const init = message.payload as import("../native-wire.ts").GrantInitialization, key = Buffer.from(init.key, "hex");
        this.verifier = new NativeGrantWireVerifier(key, init); key.fill(0); reply("ok", "GRANT_CHANNEL_READY"); return;
      }
      if (message.operation === "grant-admission") {
        const envelope = message.payload as any; this.admissions.push(envelope.message);
        const accepted = this.verifier?.accept(envelope.message, envelope.signature) ?? false;
        const target = { windowHandle: "42", frameId: createHash("sha256").update("42|ticks|-1|2|20|20|96|96").digest("hex"), x: -1, y: 2, width: 2, height: 2, dpiX: 96, dpiY: 96, capturedAtUtcTicks: currentNativeTicks() };
        const payload = accepted ? fakeObservationPayload(envelope.message, target) : undefined;
        if (accepted && this.truncatedDiscovery && envelope.message.purpose === "discovery") {
          const base = fakeObservationPayload(envelope.message, target).observation;
          reply("denied", "NATIVE_SNAPSHOT_TRUNCATED", { observation: { ...base, truncated: true, blockedReason: "UIA_SNAPSHOT_INCOMPLETE" } },
            { kind: "observation", outcome: "truncated", consumedSequence: envelope.message.sequence, stagedGuardianSequence: null }); return;
        }
        reply(accepted ? "ok" : "denied", accepted ? "NATIVE_OBSERVATION_COMPLETED" : "AUTHENTICATED_GRANT_REJECTED", payload,
          { kind: "observation", outcome: accepted ? "observed" : "refused", consumedSequence: accepted ? envelope.message.sequence : null, stagedGuardianSequence: null }); return;
      }
      reply("not-implemented", "OPERATION_NOT_IMPLEMENTED");
    });
  }
  kill() { this.killed = true; this.emit("exit", 0); return true; }
}
