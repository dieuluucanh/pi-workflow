/**
 * M5 visual observation, active-model vision disclosure and screenshot-driven action loop.
 * Everything is synthetic: injected fake native transport, fake guardian/driver/local
 * semantic port, deterministic offline HTTPS boundary and in-memory models. No live
 * desktop trial, real capture, real input or real provider request is performed.
 */
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import https from "node:https";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { deflateSync } from "node:zlib";
import { createAppPilotExtensionForTest } from "../index.ts";
import { encodeFrame, FrameDecoder, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, parseRequest } from "../protocol.ts";
import { NativeGrantWireVerifier, type NativeGrantWire } from "../native-grant-wire.ts";
import { NATIVE_PROTOCOL_VERSION, type AdmissionOutcome, type AdmissionReceipt, type GrantInitialization, type GuardianArm } from "../native-wire.ts";
import { currentNativeTicks } from "./sdk-native-fixture.ts";
import { resolveActiveVision } from "../connected-vision.ts";
import { verifyVisualChange, visualPointMasked, type VisualCaptureIdentity } from "../visual-grounding.ts";
import { AppPilotEvidenceStore, redactPngRegions, type EvidenceScope } from "../evidence-store.ts";
import { targetIdentityOf, type LocalSemanticTarget } from "../local-protocol.ts";
import type { LocalSemanticObservation, LocalUiaExecutionPort, LocalUiaPortRequest } from "../local-uia-backend.ts";
import type { ReservationDriver } from "../target-reservation.ts";

const DIGEST = "a".repeat(64);
const TICKS = "638000000000000000";
const BOUNDS = Object.freeze({ x: 0, y: 0, width: 100, height: 80, dpiX: 96, dpiY: 96 });
const MASK_REGION = Object.freeze({ x: 0, y: 0, width: 100, height: 20 });
const SCOPE = Object.freeze({
  appId: "fixture", executable: "C:/Apps/fixture.exe", processId: 42, processStartTime: 1234,
  data: ["fixture-data"],
  capturePolicy: { windowHandle: "77", bounds: BOUNDS, regions: [MASK_REGION], coverage: "human-defined-app-regions" },
  origins: ["https://fixture.test"],
  operations: ["observe", "capture", "focus", "click", "move", "drag", "scroll", "type"],
  lifetimeMs: 60_000,
});

function makePng(width: number, height: number, seed: number, overrides: Record<string, readonly [number, number, number, number]> = {}): Buffer {
  const crc32 = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; } return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => { const name = Buffer.from(type), length = Buffer.alloc(4), crc = Buffer.alloc(4); length.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([name, data]))); return Buffer.concat([length, name, data, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1); raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const i = row + 1 + x * 4;
      const special = overrides[`${x},${y}`];
      raw[i] = special ? special[0] : (seed * 31 + x * 17 + y * 13) & 255;
      raw[i + 1] = special ? special[1] : ((seed + 7) * 13 + x * 5 + y * 29) & 255;
      raw[i + 2] = special ? special[2] : ((seed + 3) * 19 + x * 11 + y * 7) & 255;
      raw[i + 3] = special ? special[3] : 255;
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

function mockDriver(events: string[] = []): ReservationDriver {
  let owned = "";
  return {
    exclusionMethod: "cooperative-fixture",
    crossProcess: {
      async acquire() { events.push("owner-acquire"); return { ok: true as const }; },
      async renew() { return true; },
      async release() { events.push("owner-release"); return { ok: true as const, verified: true as const }; },
      async inspect() { return owned ? { owned: true, descriptorId: owned } : { owned: false }; },
    },
    emergencyControlAvailable: () => true,
    async persistIntent(descriptor) { owned = descriptor.descriptorId; events.push("persist-intent"); return true; },
    async reserve(input) { events.push("native-reserve"); return { ok: true as const, ack: { leaseId: input.leaseId, generation: input.descriptor.generation, taskId: input.descriptor.taskId, attemptId: input.descriptor.attemptId, routeRef: input.descriptor.routeRef, routeMode: input.descriptor.routeMode, targetIdentity: input.descriptor.targetRef, environmentId: input.descriptor.environmentId, coveredSurfaces: input.surfaces, previousState: "enabled", ownedChanges: [], expiresAtMonoMs: input.deadlineMonoMs } }; },
    async fence() { events.push("fence"); },
    async quiesce() { return { ok: true as const }; },
    async release() { events.push("release"); return { ok: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async recover() { return { recovered: true as const }; },
  };
}

function testGuardian() {
  let ready = true; const arms: any[] = [];
  return {
    arms, lost: undefined as undefined | (() => void), setReady(v: boolean) { ready = v; },
    isReady: () => ready, generation: 17, injectionTag: "0123456789abcdef", processId: 7655, processStartUtcTicks: "9223372036854775000",
    async armSequence(sequence: number, action: string, frameId: string, payloadDigest: string, grantSequence: number) { arms.push({ sequence, action, frameId, payloadDigest, grantSequence }); return ready; },
    async armShield() { return ready; }, async disarmShield() { return ready; }, async prepareStop() { ready = false; return true; },
    onLost(handler: () => void) { this.lost = handler; },
  };
}

type TransportState = {
  foreground: boolean;
  bounds: { x: number; y: number; width: number; height: number; dpiX: number; dpiY: number };
  sceneVersion: number;
  captureCount: number;
  protectedRegions: { x: number; y: number; width: number; height: number }[];
};

class M5Transport extends EventEmitter {
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough(); pid = 7654; killed = false;
  verifier: NativeGrantWireVerifier | undefined; grants: NativeGrantWire[] = []; lastGrant: NativeGrantWire | undefined;
  inputs: { operation: string; x: number; y: number; text: string | null; frameId: string }[] = [];
  readonly state: TransportState;
  constructor(state: TransportState) {
    super(); this.state = state;
    this.stdin.on("data", (chunk: Buffer) => {
      const decoder = new FrameDecoder(MAX_REQUEST_BYTES);
      const message = parseRequest(decoder.push(chunk)[0]!);
      const reply = (status: string, code: string, payload?: unknown, admission?: AdmissionReceipt) =>
        this.stdout.write(encodeFrame({ version: NATIVE_PROTOCOL_VERSION, id: message.id, status, code, owner: message.owner, sessionId: message.sessionId, ...(payload === undefined ? {} : { payload }), ...(admission ? { admission } : {}) }, MAX_RESPONSE_BYTES));
      if (message.operation === "handshake") { reply("ok", "HANDSHAKE_OK", { workerStartUtcTicks: "9223372036854775807" }); return; }
      if (message.operation === "grant-init") {
        const init = message.payload as GrantInitialization, key = Buffer.from(init.key, "hex");
        this.verifier = new NativeGrantWireVerifier(key, init); key.fill(0); reply("ok", "GRANT_CHANNEL_READY"); return;
      }
      if (message.operation !== "grant-admission") { reply("not-implemented", "OPERATION_NOT_IMPLEMENTED"); return; }
      const { message: wire, signature, guardianArm } = message.payload as { message: NativeGrantWire; signature: string; guardianArm?: GuardianArm };
      this.lastGrant = wire; this.grants.push(wire);
      const accepted = this.verifier?.accept(wire, signature) ?? false;
      const kind = wire.purpose === "input" ? "input" : "observation";
      const receipt = (outcome: AdmissionOutcome): AdmissionReceipt => ({ kind, outcome, consumedSequence: accepted ? wire.sequence : null, stagedGuardianSequence: accepted ? guardianArm?.sequence ?? null : null });
      if (!accepted) { reply("denied", "AUTHENTICATED_GRANT_REJECTED", undefined, receipt("refused")); return; }
      const target = () => {
        const b = this.state.bounds;
        return Object.freeze({ windowHandle: "77", frameId: createHash("sha256").update(`target:${b.width}x${b.height}:${b.dpiX}x${b.dpiY}:${this.state.sceneVersion}`).digest("hex"),
          x: b.x, y: b.y, width: b.width, height: b.height, dpiX: b.dpiX, dpiY: b.dpiY, capturedAtUtcTicks: currentNativeTicks() });
      };
      const monitor = () => { const b = this.state.bounds; return { device: "m5-fake", bounds: { x: b.x, y: b.y, width: b.width, height: b.height }, dpiX: b.dpiX, dpiY: b.dpiY }; };
      if (wire.purpose === "discovery" && wire.operation === "probe") {
        reply("ok", "NATIVE_INPUT_FRAME_READY", { target: target(), foreground: this.state.foreground }, receipt("observed")); return;
      }
      if (wire.purpose === "discovery" && wire.operation === "observe") {
        const t = target(), b = this.state.bounds;
        const observation = {
          window: { identity: { processId: wire.processId, processStartUtcTicks: wire.processStartUtcTicks, windowHandle: "77", app: { kind: "win32", canonicalId: wire.app, verified: true } },
            title: "[REDACTED]", visible: true, minimized: false, foreground: this.state.foreground, cloaked: false, bounds: { x: b.x, y: b.y, width: b.width, height: b.height }, monitor: monitor() },
          nodes: [], truncated: false,
        };
        reply("ok", "NATIVE_OBSERVATION_COMPLETED", { observation, target: t }, receipt("observed")); return;
      }
      if (wire.purpose === "observed-target" && wire.operation === "capture") {
        const b = this.state.bounds;
        const bytes = makePng(b.width, b.height, this.state.sceneVersion).toString("base64");
        const frameId = createHash("sha256").update(`capture:${this.state.sceneVersion}:${this.state.captureCount++}`).digest("hex");
        reply("ok", "NATIVE_OBSERVATION_COMPLETED", { frameId, capturedAtUtcTicks: currentNativeTicks(), bounds: { x: b.x, y: b.y, width: b.width, height: b.height }, monitor: monitor(),
          width: b.width, height: b.height, mimeType: "image/png", bytes, privacyMapVersion: 1,
          protectedRegions: this.state.protectedRegions, privacyCoverage: "uia-only; non-hwnd-overlay-and-custom-canvas-coverage-unknown" }, receipt("observed")); return;
      }
      if (kind === "input") {
        const parsed = JSON.parse(wire.payload) as { operation: string; x?: number; y?: number; text?: string | null };
        this.inputs.push({ operation: parsed.operation, x: parsed.x ?? 0, y: parsed.y ?? 0, text: parsed.text ?? null, frameId: wire.frameId });
        if (parsed.operation === "focus") this.state.foreground = true;
        if (["click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord"].includes(parsed.operation)) {
          this.state.foreground = true;
          this.state.sceneVersion += 1;
        }
        reply("ok", "INPUT_DELIVERED", undefined, { kind: "input", outcome: "delivered", consumedSequence: wire.sequence, stagedGuardianSequence: guardianArm?.sequence ?? null, postcondition: "unverified" });
        return;
      }
      reply("denied", "NATIVE_OBSERVATION_BLOCKED", undefined, receipt("refused"));
    });
  }
  kill() { this.killed = true; this.emit("exit", 0); return true; }
}

function setupImageHost(options: Readonly<{ model?: any; confirm?: (prompt: any) => boolean; state?: Partial<TransportState>; now?: () => number }> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-m5-"));
  const agentDir = path.join(root, "agent");
  const settingsPaths = { global: path.join(agentDir, "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  mkdirSync(path.dirname(settingsPaths.global), { recursive: true }); mkdirSync(path.dirname(settingsPaths.project), { recursive: true });
  writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { enabled: true } } })); // no workflow.appPilot.vision
  writeFileSync(settingsPaths.project, JSON.stringify({}));
  const helperPath = path.join(root, "helper.exe"); writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const state: TransportState = { foreground: true, bounds: { ...BOUNDS }, sceneVersion: 0, captureCount: 0, protectedRegions: [{ x: 0, y: 0, width: 1, height: 1 }], ...options.state };
  const transports: M5Transport[] = [], prompts: any[] = [], entries: any[] = [], keyCalls: string[] = [];
  let spawns = 0;
  const tools: Record<string, any> = {}, commands: Record<string, any> = {}, events: Record<string, Function> = {};
  const model = options.model ?? { provider: "vision-provider", id: "vision-model", input: ["text", "image"], api: "openai-completions", baseUrl: "https://vision.example.test/v1" };
  const ctx: any = {
    hasUI: true, cwd: root, model, signal: undefined,
    modelRegistry: { async getApiKeyForProvider(provider: string) { keyCalls.push(provider); return provider === "vision-provider" ? "host-secret-key" : provider === "other-provider" ? "other-secret-key" : undefined; } },
    sessionManager: { getSessionId: () => "session-m5", getCwd: () => root, getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => entries },
    ui: { prompts, notices: [] as string[], async confirm(title: string, message: string) { prompts.push({ title, message }); return options.confirm ? options.confirm({ title, message }) : true; }, notify(message: string) { this.notices.push(message); } },
  };
  const evidenceDirectory = path.join(root, "evidence");
  const extension = createAppPilotExtensionForTest({
    settingsPaths, helperPath, executableDigest: DIGEST, evidenceDirectory,
    ...(options.now ? { now: options.now } : {}),
    nativeAssetManifestDigest: DIGEST, nativeAssetCapabilities: ["observe", "capture", "input"],
    reservationDriver: mockDriver(),
    spawnProcess: (() => { spawns += 1; const t = new M5Transport(state); transports.push(t); return t; }) as never,
    cleanupGuardian: testGuardian() as never,
    humanUI: { hasUI: true, async confirm(prompt: any) { prompts.push(prompt); return options.confirm ? options.confirm(prompt) : true; } },
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on(name: string, callback: Function) { events[name] = callback; }, appendEntry(type: string, data: unknown) { entries.push({ type: "custom", customType: type, data }); } } as never);
  return {
    root, ctx, tools, commands, events, state, transports, prompts, entries, keyCalls, evidenceDirectory,
    get spawns() { return spawns; },
    async authorize(scope: any = SCOPE) { await commands["app-pilot"].handler(`authorize ${JSON.stringify(scope)}`, ctx); },
    dispose() { rmSync(root, { recursive: true, force: true }); },
  };
}

function offlineVisionBoundary(t: TestContext, replyText = "Canvas point (50,40)") {
  const sends: { url: string; body: string; authorization: string }[] = [];
  const request = (url: URL, options: https.RequestOptions, callback: (incoming: Readable) => void) => {
    const socket = Object.assign(new EventEmitter(), { authorized: true });
    const req = Object.assign(new EventEmitter(), {
      setTimeout() {},
      destroy(error: Error) { req.emit("error", error); },
      end(body: string) {
        const headers = options.headers as Record<string, string>;
        sends.push({ url: url.href, body, authorization: headers.authorization });
        const responseBody = JSON.stringify({ choices: [{ message: { role: "assistant", content: replyText } }] });
        callback(Object.assign(Readable.from([Buffer.from(responseBody)]), { statusCode: 200, headers: { "content-type": "application/json" } }));
      },
    });
    queueMicrotask(() => { req.emit("socket", socket); socket.emit("secureConnect"); });
    return req;
  };
  t.mock.method(https, "request", request);
  return { sends };
}

// Text-only semantic port for production composition checks.
function semanticPort() {
  const state = { value: "", calls: [] as string[] };
  const target: LocalSemanticTarget = { app: "notepad", processId: 4242, processStartUtcTicks: TICKS, windowHandle: "77" };
  const observed = (): LocalSemanticObservation => {
    const valueDigest = createHash("sha256").update(state.value, "utf8").digest("hex");
    return { targetIdentity: targetIdentityOf(target), documentRef: "d".repeat(64), controlRef: "e".repeat(64), controlType: "ControlType.Edit",
      unique: true, writable: true, empty: state.value.length === 0, password: false, modal: false,
      valueLength: [...state.value].length, valueDigest, ancestryDigest: "f".repeat(64),
      observedAtMonoMs: Date.now(), expiresAtMonoMs: Date.now() + 60_000, sceneRevision: "scene-1", nodeCount: 0, truncated: false };
  };
  const port: LocalUiaExecutionPort = {
    async hello() { return { method: "local-uia", version: 1, capabilities: { inspect: true, setEmptyText: true, keyboardFidelity: false, pointer: false, foreground: false, clipboard: false, screenshots: false }, zeroGrant: true as const }; },
    async status() { return { grants: 0 as const, method: "local-uia", supportedOperations: [] as readonly string[] }; },
    async reserve(input: LocalUiaPortRequest) { state.calls.push("reserve"); return { ack: { leaseId: input.leaseId ?? "", leaseGeneration: input.leaseGeneration ?? 0, targetIdentity: targetIdentityOf(target), documentRef: "d".repeat(64), controlRef: "e".repeat(64), expiresAtMonoMs: Date.now() + 10_000, surfaces: ["window", "editor"], previousState: "enabled" } }; },
    async inspect() { state.calls.push("inspect"); return observed(); },
    async actSetEmptyText(input) { state.calls.push("act-set-empty-text"); state.value = input.text ?? ""; return { dispatched: true, verified: true, valueDigest: createHash("sha256").update(state.value, "utf8").digest("hex"), length: [...state.value].length, postcondition: "verified" as const }; },
    async compare(input) { state.calls.push("compare"); return { matches: state.value === input.compareValue, empty: state.value.length === 0, valueDigest: createHash("sha256").update(state.value, "utf8").digest("hex"), length: [...state.value].length, documentRef: "d".repeat(64), controlRef: "e".repeat(64) }; },
    async verify(input) { state.calls.push("verify"); return { verified: state.value === input.expectedValue, matches: state.value === input.expectedValue, empty: state.value.length === 0, valueDigest: createHash("sha256").update(state.value, "utf8").digest("hex"), length: [...state.value].length }; },
    async cancel() { state.calls.push("cancel"); return { cancelled: true }; },
    async release() { state.calls.push("release"); return { released: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async close() { state.calls.push("close"); },
  };
  return { port, state };
}

function setupTextOnlyHost() {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-m5-text-"));
  const agentDir = path.join(root, "agent");
  const settingsPaths = { global: path.join(agentDir, "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  mkdirSync(path.dirname(settingsPaths.global), { recursive: true }); mkdirSync(path.dirname(settingsPaths.project), { recursive: true });
  writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { enabled: true } } })); writeFileSync(settingsPaths.project, JSON.stringify({}));
  const helperPath = path.join(root, "helper.exe"); writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const executable = path.join(root, "notepad.exe"); writeFileSync(executable, "MZ notepad fixture");
  const target = { processId: 4242, processStartTime: TICKS, processStartIso: new Date(Number(BigInt(TICKS) / 10_000n - 11644473600000n)).toISOString(), executable, elevated: false, windows: [{ windowHandle: "77", x: 0, y: 0, width: 100, height: 80, dpiX: 96, dpiY: 96 }] };
  const port = semanticPort(); const prompts: any[] = []; let spawns = 0;
  const tools: Record<string, any> = {}, commands: Record<string, any> = {}, events: Record<string, Function> = {};
  const ctx: any = {
    hasUI: true, cwd: root, model: { provider: "provider-a", id: "text-a", input: ["text"] }, signal: undefined,
    modelRegistry: { async getApiKeyForProvider() { return "test-auth"; } },
    sessionManager: { getSessionId: () => "session-m5-text", getCwd: () => root, getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts, notices: [] as string[], async confirm(title: string, message: string) { prompts.push({ title, message }); return true; }, async select(_q: string, labels: string[]) { return labels[0]; }, notify(message: string) { this.notices.push(message); } },
  };
  const extension = createAppPilotExtensionForTest({
    settingsPaths, helperPath, executableDigest: DIGEST, evidenceDirectory: path.join(root, "evidence"),
    nativeAssetManifestDigest: DIGEST, nativeAssetCapabilities: ["observe", "capture", "input"],
    reservationDriver: mockDriver(), localSemanticPort: () => port.port,
    spawnProcess: (() => { spawns += 1; throw new Error("foreground helper must not spawn for text-only visual refusals"); }) as never,
    humanUI: { hasUI: true, async confirm(prompt: any) { prompts.push(prompt); return true; } },
    attachProbe: async () => [target], targetProbe: async () => [target],
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on(name: string, callback: Function) { events[name] = callback; }, appendEntry() {} } as never);
  return { root, ctx, tools, commands, prompts, port, get spawns() { return spawns; }, dispose() { rmSync(root, { recursive: true, force: true }); } };
}

test("active-model vision derivation is zero-config, pins the active destination and refuses text-only clearly", async () => {
  const image = { provider: "provider-v", id: "vision-1", input: ["text", "image"], api: "openai-completions", baseUrl: "https://api.example.test/v1" };
  const keys = new Map([["provider-v", "host-secret-key"], ["provider-v2", "other-key"], ["configured", "config-key"]]);
  const getKey = async (provider: string) => keys.get(provider);
  const active = await resolveActiveVision({ model: image, getApiKeyForProvider: getKey });
  assert.equal(active.ok, true);
  if (active.ok) {
    assert.equal(active.source, "active-model");
    assert.deepEqual(active.vision, { endpoint: "https://api.example.test/v1/chat/completions", provider: "provider-v", model: "vision-1" });
  }
  assert.doesNotMatch(JSON.stringify(active), /host-secret-key/);
  const switched = await resolveActiveVision({ model: { ...image, provider: "provider-v2", id: "vision-2", baseUrl: "https://api2.example.test/v1" }, getApiKeyForProvider: getKey });
  assert.equal(switched.ok, true);
  if (switched.ok) assert.deepEqual(switched.vision, { endpoint: "https://api2.example.test/v1/chat/completions", provider: "provider-v2", model: "vision-2" });
  const configured = await resolveActiveVision({ configured: { endpoint: "https://configured.example.test/v1/chat/completions", provider: "configured", model: "vision-cfg" }, connected: { endpoint: "https://connected.example.test/v1/chat/completions", provider: "provider-v", model: "vision-1" }, model: image, getApiKeyForProvider: getKey });
  assert.equal(configured.ok, true);
  if (configured.ok) { assert.equal(configured.source, "configured"); assert.equal(configured.vision.endpoint, "https://configured.example.test/v1/chat/completions"); }
  const connected = await resolveActiveVision({ connected: { endpoint: "https://connected.example.test/v1/chat/completions", provider: "provider-v", model: "vision-1" }, model: image, getApiKeyForProvider: getKey });
  assert.equal(connected.ok, true);
  if (connected.ok) assert.equal(connected.source, "connected");
  const textOnly = await resolveActiveVision({ model: { ...image, input: ["text"] }, getApiKeyForProvider: getKey });
  assert.deepEqual([textOnly.ok, textOnly.ok ? "" : textOnly.code], [false, "VISION_MODEL_TEXT_ONLY"]);
  const api = await resolveActiveVision({ model: { ...image, api: "openai-responses" }, getApiKeyForProvider: getKey });
  assert.deepEqual([api.ok, api.ok ? "" : api.code], [false, "VISION_API_UNSUPPORTED"]);
  const endpoint = await resolveActiveVision({ model: { ...image, baseUrl: "http://api.example.test/v1" }, getApiKeyForProvider: getKey });
  assert.deepEqual([endpoint.ok, endpoint.ok ? "" : endpoint.code], [false, "VISION_ENDPOINT_UNSUPPORTED"]);
  const credential = await resolveActiveVision({ model: image, getApiKeyForProvider: async () => undefined });
  assert.deepEqual([credential.ok, credential.ok ? "" : credential.code], [false, "VISION_CREDENTIAL_UNAVAILABLE"]);
  const configuredMissingKey = await resolveActiveVision({ configured: { endpoint: "https://configured.example.test/v1/chat/completions", provider: "missing", model: "vision-cfg" }, model: image, getApiKeyForProvider: getKey });
  assert.deepEqual([configuredMissingKey.ok, configuredMissingKey.ok ? "" : configuredMissingKey.code], [false, "VISION_CREDENTIAL_UNAVAILABLE"]);
});

test("visual point mask and visible-change verification fail closed on stale, changed geometry and unchanged frames", () => {
  const base: VisualCaptureIdentity = { captureId: "ev_" + "1".repeat(32), frameId: "a".repeat(64), sceneDigest: "b".repeat(64), maskedSceneDigest: "c".repeat(64), bounds: { x: -10, y: 20, width: 100, height: 80, dpiX: 144, dpiY: 144 }, capturedAt: 1_000 };
  assert.equal(visualPointMasked({ x: -10, y: 20 }, [{ x: -10, y: 20, width: 5, height: 5 }]), true);
  assert.equal(visualPointMasked({ x: -5, y: 20 }, [{ x: -10, y: 20, width: 5, height: 5 }]), false);
  assert.equal(visualPointMasked({ x: 1, y: 1 }, [{ x: -10, y: 20, width: 0, height: 5 }]), true, "malformed mask fails closed");
  const fresh = { ...base, captureId: "ev_" + "2".repeat(32), sceneDigest: "d".repeat(64), maskedSceneDigest: "e".repeat(64), capturedAt: 2_000 };
  assert.equal(verifyVisualChange(base, fresh, 2_500).ok, true);
  const same = verifyVisualChange(base, { ...fresh, maskedSceneDigest: base.maskedSceneDigest }, 2_500);
  assert.deepEqual([same.ok, same.ok ? "" : same.code], [false, "VISIBLE_CHANGE_UNCONFIRMED"]);
  const stale = verifyVisualChange(base, fresh, 1_000 + 60_001 + 2_000);
  assert.deepEqual([stale.ok, stale.ok ? "" : stale.code], [false, "VISUAL_VERIFY_STALE"]);
  const geometry = verifyVisualChange(base, { ...fresh, bounds: { ...fresh.bounds, dpiX: 120 } }, 2_500);
  assert.deepEqual([geometry.ok, geometry.ok ? "" : geometry.code], [false, "VISUAL_VERIFY_GEOMETRY_CHANGED"]);
  const malformed = verifyVisualChange(base, { ...fresh, maskedSceneDigest: "not-a-digest" }, 2_500);
  assert.deepEqual([malformed.ok, malformed.ok ? "" : malformed.code], [false, "VISUAL_VERIFY_MALFORMED"]);
});

test("masking removes password/title/secret pixel canaries before evidence storage and cleanup owns the files", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "app-pilot-m5-mask-"));
  const scope: EvidenceScope = { owner: "task-a", sessionId: "session-a", attemptId: "attempt-a" };
  try {
    const regions = [
      { x: 0, y: 0, width: 4, height: 1 }, // title strip
      { x: 1, y: 1, width: 1, height: 1 }, // password field
      { x: 3, y: 3, width: 1, height: 1 }, // human-approved secret region
    ];
    const sourceA = makePng(4, 4, 1, { "1,1": [250, 10, 10, 255], "3,3": [10, 250, 10, 255], "0,0": [11, 22, 33, 255] });
    const sourceB = makePng(4, 4, 1, { "1,1": [99, 200, 5, 255], "3,3": [5, 99, 200, 255], "0,0": [200, 11, 9, 255] });
    const sourceC = makePng(4, 4, 1, { "1,1": [250, 10, 10, 255], "3,3": [10, 250, 10, 255], "0,0": [11, 22, 33, 255], "2,2": [200, 200, 200, 255] });
    const redactedA = redactPngRegions(sourceA, 4, 4, regions), redactedB = redactPngRegions(sourceB, 4, 4, regions), redactedC = redactPngRegions(sourceC, 4, 4, regions);
    assert.deepEqual(redactedA, redactedB, "canary changes inside password/title/secret regions never reach stored pixels");
    assert.notDeepEqual(redactedA, redactedC, "unmasked pixel content is preserved");
    assert.notDeepEqual(redactedA, redactPngRegions(sourceA, 4, 4, []));
    const store = new AppPilotEvidenceStore(scope, { baseDirectory: path.join(base, "evidence") });
    try {
      const frame = "b".repeat(64), bounds = { x: 0, y: 0, width: 4, height: 4, dpiX: 96, dpiY: 96 };
      const saved = await store.putRedacted({ bytes: sourceA, width: 4, height: 4, frameId: frame, observedFrameId: frame, bounds, regions });
      const loaded = await store.get(saved.captureId, scope);
      assert.deepEqual(loaded.bytes, redactedA, "store returns only the masked sanitized bytes");
      assert.equal(JSON.stringify(saved).includes(sourceA.toString("base64")), false);
      loaded.bytes.fill(0);
      await store.cleanup();
      assert.equal(store.stats.rootCreated, false);
    } finally { await store.cleanup().catch(() => {}); }
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("zero-config active image model drives capture + out-of-band guarded-vision describe with bounded text, replay refusal and cleanup", async (t) => {
  const boundary = offlineVisionBoundary(t, "Canvas inspector at (50,40).");
  const host = setupImageHost();
  try {
    assert.equal(Object.hasOwn(host.ctx, "vision"), false);
    await host.authorize();
    assert.match(host.prompts[0].message, /fixture/);
    assert.equal(host.spawns, 0, "authorization starts no helper");
    const captured = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    assert.equal(captured.details.status, "ok", `${captured.content[0].text} ${JSON.stringify(captured.details)}`);
    assert.match(captured.details.viewId, /^vis_[a-f0-9]{24}$/);
    assert.match(captured.details.captureId, /^ev_[a-f0-9]{32}$/);
    assert.match(captured.details.sceneDigest, /^[a-f0-9]{64}$/);
    assert.match(captured.details.maskedSceneDigest, /^[a-f0-9]{64}$/);
    assert.match(captured.details.maskTag, /^pm_[a-f0-9]{16}$/);
    assert.equal(captured.details.mode, "background-uia");
    assert.equal(captured.details.foreground, false);
    assert.equal(host.transports[0]!.inputs.length, 0, "background capture never focuses or sends input");
    const rawPng = makePng(100, 80, 0).toString("base64");
    assert.equal(JSON.stringify(captured).includes(rawPng), false, "raw source pixels never enter tool output");
    assert.equal(captured.content.some((part: any) => part.type === "image"), false);
    const evidenceDirs = (await readdir(host.evidenceDirectory)).filter((name) => name.startsWith("app-pilot-evidence-"));
    assert.equal(evidenceDirs.length, 1);
    const evidenceRoot = path.join(host.evidenceDirectory, evidenceDirs[0]!);
    const evidenceFile = (await readdir(evidenceRoot)).find((name) => name.startsWith("ev_") && name.endsWith(".png"))!;
    const storedBytes = await readFile(path.join(evidenceRoot, evidenceFile));
    assert.notDeepEqual(storedBytes, makePng(100, 80, 0));
    const promoted = await host.tools.app_pilot_describe.execute("describe", { captureId: captured.details.captureId, question: "Locate the canvas target." }, undefined, undefined, host.ctx);
    assert.equal(promoted.details.status, "ok", promoted.content[0].text);
    assert.equal(promoted.details.source, "active-model-vision");
    assert.equal(promoted.details.visionSource, "active-model");
    assert.equal(promoted.details.viewId, captured.details.viewId);
    assert.equal(promoted.content.some((part: any) => part.type === "image"), false);
    assert.match(promoted.content[0].text, /Canvas inspector at \(50,40\)/);
    assert.match(promoted.content[0].text, /Advisory grounding for ev_[a-f0-9]{32}/);
    assert.match(promoted.content[0].text, new RegExp(`viewId=${captured.details.viewId}`));
    assert.equal(boundary.sends.length, 1);
    const sent = boundary.sends[0]!;
    assert.equal(sent.url, "https://vision.example.test/v1/chat/completions");
    assert.equal(sent.authorization, "Bearer host-secret-key");
    const body = JSON.parse(sent.body);
    assert.equal(body.model, "vision-model");
    assert.equal(sent.body.includes(storedBytes.toString("base64")), true, "only the masked stored bytes reach the approved out-of-band destination");
    assert.equal(sent.body.includes(rawPng), false, "raw source pixels never leave AppPilot custody");
    assert.equal(JSON.stringify(promoted).includes("host-secret-key"), false, "credentials never enter tool output/details");
    assert.equal(promoted.details.grounding.advisory, true);
    assert.deepEqual(promoted.details.grounding.points[0].physical, { x: 50, y: 40 });
    const disclosurePrompt = host.prompts.find((prompt) => /vision broker disclosure/u.test(prompt.title));
    assert.ok(disclosurePrompt, "standalone active-model disclosure asks human consent");
    assert.match(disclosurePrompt.message, /vision-provider\/vision-model/);
    assert.match(disclosurePrompt.message, /https:\/\/vision\.example\.test\/v1\/chat\/completions/);
    assert.equal(disclosurePrompt.message.includes("host-secret-key"), false);

    // One capture has one disclosure lease; replay is refused without another request.
    const replay = await host.tools.app_pilot_describe.execute("describe", { captureId: captured.details.captureId }, undefined, undefined, host.ctx);
    assert.equal(replay.details.status, "blocked");
    assert.equal(replay.details.code, "LEASE_CONSUMED");
    assert.equal(boundary.sends.length, 1);

    // Revoke clears in-memory visual views and owned evidence; a later describe has no authority.
    await host.commands["app-pilot"].handler("revoke", host.ctx);
    let names = await readdir(host.evidenceDirectory).catch(() => [] as string[]);
    for (let i = 0; i < 400 && names.some((name) => name.startsWith("app-pilot-evidence-")); i++) { await new Promise((resolve) => setTimeout(resolve, 25)); names = await readdir(host.evidenceDirectory).catch(() => [] as string[]); }
    assert.equal(names.some((name) => name.startsWith("app-pilot-evidence-")), false, "revoke removes the run-scoped evidence directory");
    const afterRevoke = await host.tools.app_pilot_describe.execute("describe", { captureId: captured.details.captureId }, undefined, undefined, host.ctx);
    assert.equal(afterRevoke.details.status, "blocked");
    assert.equal(boundary.sends.length, 1, "revoked runtime opens no vision socket");
    const oldView = await host.tools.app_pilot_input.execute("input", { action: "click", viewId: captured.details.viewId, x: 50, y: 40 }, undefined, undefined, host.ctx);
    assert.equal(oldView.details.status, "blocked");
  } finally { host.dispose(); }
});

test("text-only active model refuses visual-only capture/describe with VISION_MODEL_TEXT_ONLY while semantic UIA observe and setText still work", async () => {
  const host = setupTextOnlyHost();
  try {
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.equal(observed.details.method, "local-uia");
    assert.equal(observed.details.mode, "background-uia");
    const input = await host.tools.app_pilot_input.execute("input", { action: "setText", text: "TEXT-ONLY-OK" }, undefined, undefined, host.ctx);
    assert.equal(input.details.status, "ok", input.content[0].text);
    assert.equal(host.port.state.value, "TEXT-ONLY-OK");
    assert.equal(host.spawns, 0, "background semantic actions never require vision or the foreground helper");
    const promptsBefore = host.prompts.length;
    const capture = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    assert.equal(capture.details.status, "blocked");
    assert.equal(capture.details.code, "VISION_MODEL_TEXT_ONLY");
    assert.match(capture.content[0].text, /does not advertise image input/);
    const describe = await host.tools.app_pilot_describe.execute("describe", { captureId: "ev_" + "0".repeat(32) }, undefined, undefined, host.ctx);
    assert.equal(describe.details.status, "blocked");
    assert.equal(describe.details.code, "VISION_MODEL_TEXT_ONLY");
    assert.equal(host.prompts.length, promptsBefore, "text-only visual refusal prompts for nothing");
    assert.equal(host.spawns, 0);
  } finally { host.dispose(); }
});

test("visual capture→grounded foreground click→fresh capture verifies change; masked point, replay, stale scene and DPI changes refuse", async (t) => {
  const boundary = offlineVisionBoundary(t, "Target at (50,40).");
  const host = setupImageHost();
  try {
    await host.authorize();
    const initial = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    assert.equal(initial.details.status, "ok");
    const view0 = initial.details.viewId as string;
    const describe = await host.tools.app_pilot_describe.execute("describe", { captureId: initial.details.captureId }, undefined, undefined, host.ctx);
    assert.equal(describe.details.status, "ok");
    assert.equal(describe.details.viewId, view0);
    assert.equal(host.transports[0]!.inputs.length, 0, "background capture did not focus the target");

    // A point inside the human-approved title/content mask is refused before dispatch.
    const masked = await host.tools.app_pilot_input.execute("input", { action: "click", viewId: view0, x: 50, y: 10 }, undefined, undefined, host.ctx);
    assert.equal(masked.details.status, "blocked");
    assert.equal(masked.details.code, "GROUNDING_POINT_MASKED");
    assert.equal(host.transports[0]!.inputs.filter((entry) => entry.operation === "click").length, 0);
    assert.match(host.prompts[0].message, /Foreground takeover disclosure/u, "authorization disclosed the derived foreground lease");
    assert.equal(host.prompts.some((prompt) => /foreground takeover approval/u.test(prompt.title)), false, "the approved derived lease needs no second foreground prompt");

    // Valid unmasked point: foreground lease approved (reused), fresh capture converges, click delivered.
    const clicked = await host.tools.app_pilot_input.execute("input", { action: "click", viewId: view0, x: 50, y: 40 }, undefined, undefined, host.ctx);
    assert.equal(clicked.details.allowed, true, clicked.content[0].text);
    assert.equal(clicked.details.mode, "foreground-takeover");
    assert.equal(clicked.details.delivery, "delivered");
    const clickInputs = host.transports[0]!.inputs.filter((entry) => entry.operation === "click");
    assert.equal(clickInputs.length, 1);
    assert.deepEqual([clickInputs[0]!.x, clickInputs[0]!.y], [50, 40]);

    // The one-use visual view cannot be replayed.
    const replayed = await host.tools.app_pilot_input.execute("input", { action: "click", viewId: view0, x: 50, y: 40 }, undefined, undefined, host.ctx);
    assert.equal(replayed.details.status, "blocked");
    assert.equal(replayed.details.code, "REFRESH_REQUIRED");
    assert.equal(host.transports[0]!.inputs.filter((entry) => entry.operation === "click").length, 1);

    // Fresh capture after the action verifies a visible change using masked-pixel digest.
    const fresh = await host.tools.app_pilot_capture.execute("capture", { previousViewId: view0 }, undefined, undefined, host.ctx);
    assert.equal(fresh.details.status, "ok", fresh.content[0].text);
    assert.equal(fresh.details.visibleChange.ok, true);
    assert.equal(fresh.details.visibleChange.changed, true);
    assert.equal(fresh.details.visibleChange.verifiedBy, "masked-scene-digest");
    assert.notEqual(fresh.details.maskedSceneDigest, initial.details.maskedSceneDigest);
    const view1 = fresh.details.viewId as string;
    assert.notEqual(view1, view0);

    // Capturing again with no visible change is refused, never reported as verified success.
    const unchanged = await host.tools.app_pilot_capture.execute("capture", { previousViewId: view1 }, undefined, undefined, host.ctx);
    assert.equal(unchanged.details.status, "blocked");
    assert.equal(unchanged.details.code, "VISIBLE_CHANGE_UNCONFIRMED");
    assert.equal(unchanged.details.verified, false);
    const view2 = unchanged.details.viewId as string;

    // Scene changed after capture: dispatch converges on a fresh capture and refuses.
    host.state.sceneVersion += 1;
    const stale = await host.tools.app_pilot_input.execute("input", { action: "click", viewId: view2, x: 50, y: 40 }, undefined, undefined, host.ctx);
    assert.equal(stale.details.status, "blocked");
    assert.equal(stale.details.code, "REFRESH_REQUIRED");
    assert.equal(host.transports[0]!.inputs.filter((entry) => entry.operation === "click").length, 1);

    // Fresh view at the new scene, then DPI changes before dispatch: refuse.
    const currentScene = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    assert.equal(currentScene.details.status, "ok");
    const view3 = currentScene.details.viewId as string;
    host.state.bounds = { ...host.state.bounds, dpiX: 120, dpiY: 120 };
    const dpi = await host.tools.app_pilot_input.execute("input", { action: "click", viewId: view3, x: 50, y: 40 }, undefined, undefined, host.ctx);
    assert.equal(dpi.details.status, "blocked");
    assert.equal(dpi.details.code, "REFRESH_REQUIRED");
    assert.equal(host.transports[0]!.inputs.filter((entry) => entry.operation === "click").length, 1);
    assert.equal(boundary.sends.length, 1, "no additional vision request occurred after the initial describe");
  } finally { host.dispose(); }
});

test("foreground capture follows the M4 lease lifecycle: decline performs zero spawn/focus/capture; approval focuses under lease", async () => {
  let allowForeground = false;
  let currentNow = Date.now();
  const host = setupImageHost({ state: { foreground: false }, now: () => currentNow, confirm: (prompt) => (/foreground takeover approval/u.test(prompt.title) ? allowForeground : true) });
  try {
    await host.authorize({ ...SCOPE, lifetimeMs: 15 * 60_000 });
    currentNow += 6 * 60_000; // expire the derived 5-minute lease while the 15-minute grant stays live
    const denied = await host.tools.app_pilot_capture.execute("capture", { foreground: true }, undefined, undefined, host.ctx);
    assert.equal(denied.details.status, "blocked");
    assert.equal(denied.details.code, "FOREGROUND_APPROVAL_DENIED");
    assert.equal(denied.details.mode, "foreground-takeover");
    assert.equal(host.spawns, 0, "declined foreground capture spawns no helper");
    assert.equal(host.transports.length, 0);
    allowForeground = true;
    const approved = await host.tools.app_pilot_capture.execute("capture", { foreground: true }, undefined, undefined, host.ctx);
    assert.equal(approved.details.status, "ok", approved.content[0].text);
    assert.equal(approved.details.mode, "foreground-takeover");
    assert.equal(approved.details.foreground, true);
    assert.equal(host.spawns, 1);
    const transport = host.transports[0]!;
    assert.equal(transport.inputs.some((entry) => entry.operation === "focus"), true, "approved foreground capture uses the host-owned focus action under the lease");
    assert.equal(transport.grants.some((grant) => grant.purpose === "observed-target" && grant.operation === "capture"), true);
    assert.ok(host.prompts.some((prompt) => /foreground takeover approval/u.test(prompt.title)));
    // Background capture in the same host never adds focus/input.
    const focusInputsBefore = transport.inputs.filter((entry) => entry.operation === "focus").length;
    const background = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    assert.equal(background.details.status, "ok", background.content[0].text);
    assert.equal(background.details.mode, "background-uia");
    assert.equal(transport.inputs.filter((entry) => entry.operation === "focus").length, focusInputsBefore, "background capture never focuses");
  } finally { host.dispose(); }
});
