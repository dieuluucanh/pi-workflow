/**
 * M4 foreground takeover driver and unified action routing.
 * Everything is synthetic: injected fake native transport, fake cleanup guardian,
 * fake local semantic port and fake launch ports. No live desktop, helper process,
 * hook, focus or SendInput is executed. Live fixtures remain opt-in elsewhere.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createAppPilotExtensionForTest } from "../index.ts";
import { encodeFrame, FrameDecoder, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, parseRequest } from "../protocol.ts";
import { NativeGrantWireVerifier, type NativeGrantWire } from "../native-grant-wire.ts";
import { NATIVE_PROTOCOL_VERSION, type AdmissionOutcome, type AdmissionReceipt, type GrantInitialization, type GuardianArm } from "../native-wire.ts";
import { currentNativeTicks, fakeObservationPayload } from "./sdk-native-fixture.ts";
import { selectRouteMode } from "../local-route-mapping.ts";
import { selectExecutionActionMode } from "../execution-route.ts";
import { createProductionRouteAuthority, createRuntimeLocalRouteSupport, routeFactsForGrant } from "../route-qualification.ts";
import { WINDOWS_X64_PLATFORM } from "../native-platforms.ts";
import { resolveInstalledAppLaunch } from "../launch-candidates.ts";
import { APP_PILOT_CONTRACT_VERSION } from "../contracts.ts";
import { AppPilotStandaloneTaskService, type AppPilotStandaloneHostFacts } from "../standalone-task.ts";
import { targetIdentityOf, type LocalSemanticTarget } from "../local-protocol.ts";
import type { LocalSemanticObservation, LocalUiaExecutionPort, LocalUiaPortRequest } from "../local-uia-backend.ts";
import type { ReservationDriver } from "../target-reservation.ts";

const DIGEST = "a".repeat(64);
const OS = `${process.platform}-${process.arch}`;
const TICKS = "639323863735457172";
const DOC_REF = "d".repeat(64);
const CONTROL_REF = "e".repeat(64);
const BUTTON_REF = "b".repeat(64);
const TARGET_LOCAL: LocalSemanticTarget = { app: "notepad", processId: 4242, processStartUtcTicks: TICKS, windowHandle: "77" };
const PROBE_FRAME = createHash("sha256").update("77|probe").digest("hex");

function semanticObservation(): LocalSemanticObservation {
  const base = {
    documentRef: DOC_REF, enabled: true, focused: false, password: false, editable: false, readOnly: true, patterns: [] as string[],
    modal: false, ownedDialog: false, ancestryDigest: "f".repeat(64), valueLength: 0, valueDigest: createHash("sha256").update("").digest("hex"),
    valueAccessible: false,
  };
  return {
    targetIdentity: targetIdentityOf(TARGET_LOCAL), documentRef: DOC_REF, controlRef: CONTROL_REF, controlType: "ControlType.Window",
    unique: true, writable: true, empty: true, password: false, modal: false, valueLength: 0,
    valueDigest: createHash("sha256").update("").digest("hex"), ancestryDigest: "f".repeat(64),
    observedAtMonoMs: Date.now(), expiresAtMonoMs: Date.now() + 60_000, sceneRevision: "scene-1", nodeCount: 2, truncated: false,
    nodes: [
      { nodeRef: CONTROL_REF, controlType: "ControlType.Window", role: "window", name: "", bounds: { x: 0, y: 0, width: 100, height: 80 }, offscreen: false, depth: 0, ...base },
      { nodeRef: BUTTON_REF, controlType: "ControlType.Button", role: "button", name: "OK", bounds: { x: 10, y: 10, width: 20, height: 10 }, offscreen: false, depth: 1, ...base, documentRef: DOC_REF },
    ],
  };
}

function semanticPort() {
  const state = { calls: [] as string[][], value: "" };
  const observed = (): LocalSemanticObservation => {
    const valueDigest = createHash("sha256").update(state.value, "utf8").digest("hex");
    return { ...semanticObservation(), empty: state.value.length === 0, valueLength: [...state.value].length, valueDigest };
  };
  const port: LocalUiaExecutionPort = {
    async hello() { return { method: "local-uia", version: 1, capabilities: { inspect: true, setEmptyText: true, keyboardFidelity: false, pointer: false, foreground: false, clipboard: false, screenshots: false }, zeroGrant: true as const }; },
    async status() { return { grants: 0 as const, method: "local-uia", supportedOperations: [] as readonly string[] }; },
    async reserve(input: LocalUiaPortRequest) { state.calls.push(["reserve", String(input.leaseId ?? "")]); return { ack: { leaseId: input.leaseId ?? "", leaseGeneration: input.leaseGeneration ?? 0, targetIdentity: targetIdentityOf(TARGET_LOCAL), documentRef: DOC_REF, controlRef: CONTROL_REF, expiresAtMonoMs: Date.now() + 10_000, surfaces: ["window", "editor"], previousState: "enabled" } }; },
    async inspect() { state.calls.push(["inspect"]); return observed(); },
    async actSetEmptyText(input) { state.calls.push(["act-set-empty-text"]); state.value = input.text ?? ""; return { dispatched: true, verified: true, valueDigest: createHash("sha256").update(state.value, "utf8").digest("hex"), length: [...state.value].length, postcondition: "verified" as const }; },
    async compare(input) { state.calls.push(["compare"]); return { matches: state.value === input.compareValue, empty: state.value.length === 0, valueDigest: createHash("sha256").update(state.value, "utf8").digest("hex"), length: [...state.value].length, documentRef: DOC_REF, controlRef: CONTROL_REF }; },
    async verify(input) { state.calls.push(["verify"]); return { verified: state.value === input.expectedValue, matches: state.value === input.expectedValue, empty: state.value.length === 0, valueDigest: createHash("sha256").update(state.value, "utf8").digest("hex"), length: [...state.value].length }; },
    async cancel() { state.calls.push(["cancel"]); return { cancelled: true }; },
    async release() { state.calls.push(["release"]); return { released: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async close() { state.calls.push(["close"]); },
  };
  return { port, state };
}

function mockDriver(events: string[] = []): ReservationDriver {
  let owned = "";
  return {
    exclusionMethod: "provider-preserving-shield",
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
    async release() { events.push("native-release"); return { ok: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async recover() { return { recovered: true as const }; },
  };
}

class M4Transport extends EventEmitter {
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough(); pid = 7654; killed = false;
  verifier: NativeGrantWireVerifier | undefined; grants: NativeGrantWire[] = []; lastGrant: NativeGrantWire | undefined;
  inputOutcome: "delivered" | "uncertain" | "refused" | "no-input" = "delivered";
  pendingAdmission: (() => void) | undefined; holdInput = false;
  constructor() {
    super();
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
      const kind = wire.purpose === "input" ? "input" : "observation";
      const send = () => {
        const accepted = this.verifier?.accept(wire, signature) ?? false;
        const receipt = (outcome: AdmissionOutcome): AdmissionReceipt => ({ kind, outcome, consumedSequence: accepted ? wire.sequence : null, stagedGuardianSequence: accepted ? guardianArm?.sequence ?? null : null });
        if (!accepted) { reply("denied", "AUTHENTICATED_GRANT_REJECTED", undefined, receipt("refused")); return; }
        if (wire.purpose === "discovery" && wire.operation === "probe") {
          const target = { windowHandle: "77", frameId: PROBE_FRAME, x: 0, y: 0, width: 100, height: 80, dpiX: 96, dpiY: 96, capturedAtUtcTicks: currentNativeTicks() };
          reply("ok", "NATIVE_INPUT_FRAME_READY", { target, foreground: true }, receipt("observed")); return;
        }
        if (wire.purpose === "discovery" && wire.operation === "observe") {
          const target = { windowHandle: "77", frameId: PROBE_FRAME, x: 0, y: 0, width: 100, height: 80, dpiX: 96, dpiY: 96, capturedAtUtcTicks: currentNativeTicks() };
          const base = fakeObservationPayload(wire, target);
          const payload = { ...base, observation: { ...base.observation, nodes: [
            { depth: 0, controlType: "ControlType.Window", name: "[REDACTED]", isPassword: false, isOffscreen: false, bounds: { x: 0, y: 0, width: 100, height: 80 } },
            { depth: 1, controlType: "ControlType.Button", name: "[REDACTED]", isPassword: false, isOffscreen: false, bounds: { x: 10, y: 10, width: 20, height: 10 } },
          ] } };
          reply("ok", "NATIVE_OBSERVATION_COMPLETED", payload, receipt("observed")); return;
        }
        if (kind === "input") {
          if (this.inputOutcome === "uncertain") { reply("error", "NATIVE_INPUT_UNCERTAIN", undefined, receipt("uncertain")); return; }
          if (this.inputOutcome === "no-input") { reply("ok", "WAITED", undefined, receipt("no-input")); return; }
          if (this.inputOutcome === "refused") { reply("denied", "NATIVE_INPUT_BLOCKED", undefined, receipt("refused")); return; }
          reply("ok", "INPUT_DELIVERED", undefined, { kind: "input", outcome: "delivered", consumedSequence: wire.sequence, stagedGuardianSequence: guardianArm?.sequence ?? null, postcondition: "verified" });
          return;
        }
        reply("denied", "NATIVE_OBSERVATION_BLOCKED", undefined, receipt("refused"));
      };
      if (this.holdInput && kind === "input") this.pendingAdmission = send; else send();
    });
  }
  releaseAdmission() { this.pendingAdmission?.(); this.pendingAdmission = undefined; }
  kill() { this.killed = true; this.emit("exit", 0); return true; }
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

function setupM4(options: Readonly<{ confirm?: (prompt: any) => boolean | Promise<boolean>; now?: () => number; transportOutcome?: () => M4Transport["inputOutcome"] }> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-m4-"));
  const agentDir = path.join(root, "agent");
  const settingsPaths = { global: path.join(agentDir, "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  const helperPath = path.join(root, "helper.exe");
  writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const executable = path.join(root, "notepad.exe");
  writeFileSync(executable, "MZ notepad fixture");
  const target = { processId: 4242, processStartTime: TICKS, processStartIso: new Date(Number(BigInt(TICKS) / 10_000n - 11644473600000n)).toISOString(), executable, elevated: false, windows: [{ windowHandle: "77", x: 0, y: 0, width: 100, height: 80, dpiX: 96, dpiY: 96 }] };
  const tools: Record<string, any> = {}, commands: Record<string, any> = {}, events: Record<string, Function> = {};
  const prompts: any[] = []; const transports: M4Transport[] = []; let spawns = 0;
  const port = semanticPort(); const driverEvents: string[] = []; const guardian = testGuardian();
  const ctx: any = {
    hasUI: true, cwd: "C:/project", model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] },
    modelRegistry: { getApiKeyForProvider: async () => "test-auth" }, signal: undefined,
    sessionManager: { getSessionId: () => "session-m4", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts, notices: [] as string[], async confirm() { return true; }, notify(message: string) { this.notices.push(message); } },
  };
  const extension = createAppPilotExtensionForTest({
    settingsPaths, helperPath, executableDigest: DIGEST,
    nativeAssetManifestDigest: DIGEST, nativeAssetCapabilities: ["observe", "capture", "input"],
    reservationDriver: mockDriver(driverEvents),
    localSemanticPort: () => port.port,
    spawnProcess: (() => { spawns += 1; const t = new M4Transport(); t.inputOutcome = options.transportOutcome ? options.transportOutcome() : "delivered"; transports.push(t); return t; }) as never,
    cleanupGuardian: guardian as never,
    humanUI: { hasUI: true, async confirm(prompt: any) { prompts.push(prompt); return options.confirm ? options.confirm(prompt) : true; } },
    attachProbe: async () => [target], targetProbe: async () => [target],
    ...(options.now ? { now: options.now } : {}),
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on(name: string, callback: Function) { events[name] = callback; }, appendEntry() {} } as never);
  return { root, tools, commands, events, ctx, prompts, transports, guardian, port, driverEvents, get spawns() { return spawns; }, executable, dispose() { rmSync(root, { recursive: true, force: true }); } };
}

test("M4 foreground approval discloses target/app/input/budget/busy/stop, records the lease and drives real native path via typed actions", async () => {
  const host = setupM4();
  try {
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    assert.ok(selected.details.foregroundOperations.includes("type"));
    assert.ok(selected.details.foregroundOperations.includes("click"));
    assert.equal(selected.details.routes["foreground-takeover"].needsForegroundApproval, true);
    assert.equal(host.spawns, 0, "selection starts no helper");
    assert.equal(host.prompts.length, 1);
    const disclosure = host.prompts[0].message as string;
    assert.match(disclosure, /real foreground Windows keyboard and mouse/u);
    assert.match(disclosure, /Target app: notepad/u);
    assert.match(disclosure, /Target window: HWND 77/u);
    assert.match(disclosure, /Approximate duration \/ budget: up to 5 minute\(s\) and 20 foreground action\(s\)/u);
    assert.match(disclosure, /visible tray indicator/u);
    assert.match(disclosure, /app_pilot_stop/u);
    assert.match(disclosure, /\/app-pilot stop/u);
    assert.match(disclosure, /Ctrl\+Alt\+Pause/u);

    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.equal(observed.details.mode, "background-uia");
    assert.equal(host.spawns, 0, "background observation never starts the foreground helper");
    const viewId = observed.details.viewId as string;

    const typed = await host.tools.app_pilot_input.execute("input", { action: "type", viewId, text: "M4-TOKEN" }, undefined, undefined, host.ctx);
    assert.equal(typed.details.allowed, true, typed.content[0].text);
    assert.equal(typed.details.mode, "foreground-takeover");
    assert.equal(typed.details.delivery, "delivered");
    assert.equal(host.spawns, 1, "one foreground helper spawn for the typed action");
    assert.deepEqual(host.transports[0]!.grants.map((g) => [g.purpose, g.operation]), [["discovery", "probe"], ["discovery", "probe"], ["input", "input"]]);
    assert.equal(host.guardian.arms.length, 1, "typed action armed the independent guardian");
    assert.equal(JSON.parse(host.transports[0]!.lastGrant!.payload).operation, "type");
    assert.equal(JSON.parse(host.transports[0]!.lastGrant!.payload).text, "M4-TOKEN");

    // The model-seen view is one-use: replaying the same stale view never dispatches input.
    const before = host.transports[0]!.grants.length;
    const stale = await host.tools.app_pilot_input.execute("input", { action: "type", viewId, text: "M4-TOKEN" }, undefined, undefined, host.ctx);
    assert.equal(stale.details.status, "blocked");
    assert.equal(stale.details.code, "REFRESH_REQUIRED");
    assert.equal(host.transports[0]!.grants.length, before, "stale view dispatched no input");

    // Fresh view with node-addressed click binds to the fresh target bounds/identity.
    const observed2 = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    const clicked = await host.tools.app_pilot_input.execute("input", { action: "click", viewId: observed2.details.viewId, nodeId: BUTTON_REF }, undefined, undefined, host.ctx);
    assert.equal(clicked.details.allowed, true, clicked.content[0].text);
    assert.equal(clicked.details.mode, "foreground-takeover");
    const payload = JSON.parse(host.transports[0]!.lastGrant!.payload);
    assert.equal(payload.operation, "click");
    assert.deepEqual([payload.x, payload.y], [20, 15]);
  } finally { host.dispose(); }
});

test("M4 foreground decline/expiry/timeout refuses with zero focus/input; background actions never enter the foreground path", async () => {
  // Grant confirmed, but the foreground lease has expired; the explicit re-confirmation is declined.
  let hostNow = Date.now();
  const host = setupM4({ now: () => hostNow, confirm: (prompt) => {
    if (/foreground takeover approval/u.test(prompt.title)) return false;
    return true;
  } });
  try {
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.equal(host.spawns, 0);
    const background = await host.tools.app_pilot_input.execute("input", { action: "setText", text: "BACKGROUND-ONLY" }, undefined, undefined, host.ctx);
    assert.equal(background.details.status, "ok", background.content[0].text);
    assert.equal(background.details.mode, "background-uia");
    assert.equal(background.details.needsForegroundApproval, false);
    assert.equal(host.spawns, 0, "background setText never spawned the foreground helper");
    // Expire the 5-minute foreground lease while the 15-minute grant is still live.
    hostNow += 6 * 60_000;
    const observed2 = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed2.details.status, "ok", observed2.content[0].text);
    const declined = await host.tools.app_pilot_input.execute("input", { action: "type", viewId: observed2.details.viewId, text: "DENIED" }, undefined, undefined, host.ctx);
    assert.equal(declined.details.status, "blocked");
    assert.equal(declined.details.code, "FOREGROUND_APPROVAL_DENIED");
    assert.equal(declined.details.delivery, "none");
    assert.equal(host.spawns, 0, "declined foreground takeover performed zero helper spawn/focus/input");
    assert.equal(host.transports.length, 0, "no native transport was created for a declined takeover");
    assert.ok(host.prompts.some((prompt) => /foreground takeover approval/u.test(prompt.title)));
  } finally { host.dispose(); }
});

test("M4 unified mode router: background probe first, foreground approval on unavailability, no silent background-only upgrade", () => {
  const background = selectRouteMode({ operation: "observe", backgroundProbe: { available: true } });
  assert.equal(background.mode, "background-uia");
  assert.equal(background.allowed, true);
  assert.equal(background.needsForegroundApproval, false);

  const fallback = selectRouteMode({ operation: "setText", backgroundProbe: { available: false, reason: "BACKGROUND_UIA_SURFACE_UNAVAILABLE" } });
  assert.equal(fallback.mode, "foreground-takeover");
  assert.equal(fallback.allowed, true);
  assert.equal(fallback.needsForegroundApproval, true);
  assert.equal(fallback.reason, "BACKGROUND_UIA_SURFACE_UNAVAILABLE");

  const backgroundOnly = selectRouteMode({ operation: "setText", backgroundProbe: { available: false }, backgroundOnly: true });
  assert.equal(backgroundOnly.allowed, false);
  assert.equal(backgroundOnly.mode, "background-uia");
  assert.equal(backgroundOnly.reason, "BACKGROUND_ONLY_REFUSED");
  assert.equal(backgroundOnly.needsForegroundApproval, false);

  const foregroundOnly = selectRouteMode({ operation: "type", foregroundApproval: false });
  assert.equal(foregroundOnly.mode, "foreground-takeover");
  assert.equal(foregroundOnly.allowed, false);
  assert.equal(foregroundOnly.needsForegroundApproval, true);
  assert.equal(foregroundOnly.reason, "FOREGROUND_APPROVAL_REQUIRED");

  const unknown = selectRouteMode({ operation: "not-a-real-action" });
  assert.equal(unknown.allowed, false);
  assert.equal(unknown.reason, "EXECUTION_ROUTE_NEED_INVALID");

  const support = createRuntimeLocalRouteSupport({ manifestDigest: DIGEST, capabilities: WINDOWS_X64_PLATFORM.capabilities, os: OS });
  const authority = createProductionRouteAuthority({ generation: "gen-m4-mode", manifestDigest: DIGEST, os: OS, ledger: support.ledger, reservationDriver: { exclusionMethod: "preserving-fixture" } as never, environmentId: "env-m4", liveAuthority: true });
  authority.updateFacts(routeFactsForGrant({ appId: "notepad", processId: 4242, processStartTime: TICKS, windowHandle: "77", liveAuthority: true }));
  const context = authority.facts();
  const need = { place: "existing-local" as const, environmentId: "env-m4", targetRef: `notepad:4242:${TICKS}:77`, generation: "gen-m4-mode" };
  const semantic = selectExecutionActionMode({ need: { ...need, operation: "observe", semantics: "inspect" }, context, ledger: support.ledger, backgroundProbe: { available: true } });
  assert.equal(semantic.mode, "background-uia");
  assert.equal(semantic.allowed, true);
  const unavailable = selectExecutionActionMode({ need: { ...need, operation: "setText", semantics: "set-empty-text" }, context, ledger: support.ledger, backgroundProbe: { available: false, reason: "BACKGROUND_UIA_UNAVAILABLE" } });
  assert.equal(unavailable.mode, "foreground-takeover");
  assert.equal(unavailable.needsForegroundApproval, true);
  const refusedOnly = selectExecutionActionMode({ need: { ...need, operation: "observe", semantics: "inspect" }, context, ledger: support.ledger, backgroundProbe: { available: false, reason: "BACKGROUND_UIA_UNAVAILABLE" }, backgroundOnly: true });
  assert.equal(refusedOnly.allowed, false);
  assert.equal(refusedOnly.reason, "BACKGROUND_ONLY_REFUSED");
});

test("M4 planned step foreground gate refuses without a live foreground lease and records the selected mode", async () => {
  let leaseLive = false;
  const prompts: any[] = [];
  const target = Object.freeze({
    target: Object.freeze({ appId: "erp", targetId: "erp-main", executable: "C:/Apps/erp.exe", processId: 1234, processStartTime: "638000000000000000" }),
    executableDigest: DIGEST,
  });
  const host: AppPilotStandaloneHostFacts = {
    identity: { rootId: "root-1", taskId: "task-1", attemptId: "attempt-1", sessionId: "session-1", environmentId: "env-1" },
    branchId: "branch-1", generation: "gen-1",
    config: { contractVersion: APP_PILOT_CONTRACT_VERSION, enabled: true, maxActionsPerSession: 100, evidenceRetentionDays: 7, evidenceMaxMiB: 100 },
    role: "standalone", destination: { provider: "provider-a", model: "vision-a", origin: null },
    target: () => target, targetLive: () => true, foregroundTakeover: () => leaseLive,
  };
  const service = new AppPilotStandaloneTaskService(host, async (prompt) => { prompts.push(prompt); return true; }, () => 1000);
  const proposed = service.propose({
    contractVersion: APP_PILOT_CONTRACT_VERSION, planId: "plan-m4", revision: 1,
    target: { appId: "erp", targetId: "erp-main", executableDigest: DIGEST, intent: "Type an approved token." },
    destination: { provider: "provider-a", model: "vision-a", origin: null },
    steps: [{ stepId: "step-type", targetIntent: "Type the token", expectedPostconditions: ["Token visible"], actionCeiling: ["observe", "type"], effectCeiling: ["capture", "native-action"], timeCeilingMs: 30_000 }],
    timeCeilingMs: 60_000,
  });
  assert.equal(proposed.ok, true);
  assert.equal((await service.approve({ kind: "scope" })).ok, true);
  assert.equal((await service.approve({ kind: "plan" })).ok, true);
  assert.equal(service.startStep("step-type").ok, true);
  const denied = service.gateEffect({ effect: "native-action", operation: "type", mode: "foreground-takeover", input: { action: "type", text: "token" } });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.code, "FOREGROUND_APPROVAL_REQUIRED");
  leaseLive = true;
  const allowedLease = service.gateEffect({ effect: "native-action", operation: "type", mode: "foreground-takeover", input: { action: "type", text: "token" } });
  assert.equal(allowedLease.ok, false);
  if (!allowedLease.ok) assert.equal(allowedLease.code, "APPROVAL_REQUIRED", "with a live lease the gate advances to the exact one-use human approval requirement, not a background denial");
});

test("M4 zero-setup launch resolver verifies identity trust anchors, refuses ambiguity/untrusted signer and binds unique window after creation", async () => {
  const packaged = (id: string, digestChar: string) => Object.freeze({
    id, entryId: id, appId: id, displayName: "Notepad", identityKind: "packaged" as const,
    packageFullName: `Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe`, packageFamily: "Microsoft.WindowsNotepad_8wekyb3d8bbwe",
    applicationUserModelId: `Microsoft.WindowsNotepad_8wekyb3d8bbwe!${id}`, packagePublisher: "CN=Microsoft Corporation",
    packageIdentityDigest: digestChar.repeat(64), publisher: "CN=Microsoft Corporation", signer: "THUMB",
  });
  const win32 = Object.freeze({ id: "notepad-win32", entryId: "notepad-win32", appId: "notepad", displayName: "Notepad (classic)", identityKind: "win32" as const, executable: "C:\\Windows\\System32\\notepad.exe" });

  const okPackaged = await resolveInstalledAppLaunch({ app: "notepad", packagedCandidates: [packaged("notepad", "c")] });
  assert.equal(okPackaged.ok, true);
  if (okPackaged.ok) {
    assert.equal(okPackaged.trustAnchor.kind, "packaged-identity");
    assert.equal(okPackaged.candidate.packageFamily, "Microsoft.WindowsNotepad_8wekyb3d8bbwe");
  }
  // Duplicate identical package identity dedupes; two distinct identities are ambiguous.
  const deduped = await resolveInstalledAppLaunch({ app: "notepad", packagedCandidates: [packaged("notepad", "c")], namedCandidates: [packaged("notepad-dup", "c")] });
  assert.equal(deduped.ok, true);
  const ambiguous = await resolveInstalledAppLaunch({ app: "notepad", packagedCandidates: [packaged("notepad", "c"), packaged("notepad2", "d")] });
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) assert.equal(ambiguous.code, "LAUNCH_APP_AMBIGUOUS");
  // A duplicate logical app present in both packaged and classic inventories is two distinct identities.
  const mixed = await resolveInstalledAppLaunch({
    app: "notepad", packagedCandidates: [packaged("notepad", "c")], namedCandidates: [win32],
    probeFile: async () => ({ fileDigest: "e".repeat(64), publisher: "CN=Microsoft Corporation", signer: "THUMB" }),
  });
  assert.equal(mixed.ok, false);
  if (!mixed.ok) assert.equal(mixed.code, "LAUNCH_APP_AMBIGUOUS");

  const classic = await resolveInstalledAppLaunch({
    app: "Notepad", namedCandidates: [win32],
    probeFile: async () => ({ fileDigest: "e".repeat(64), publisher: "CN=Microsoft Corporation", signer: "THUMB" }),
  });
  assert.equal(classic.ok, true);
  if (classic.ok) assert.equal(classic.trustAnchor.kind, "win32-authenticode");
  const untrusted = await resolveInstalledAppLaunch({
    app: "notepad", namedCandidates: [win32],
    probeFile: async () => ({ fileDigest: "e".repeat(64), publisher: "CN=Untrusted Publisher", signer: "EVIL" }),
  });
  assert.equal(untrusted.ok, false);
  if (!untrusted.ok) assert.equal(untrusted.code, "LAUNCH_PUBLISHER_UNTRUSTED");
  const needsRepair = await resolveInstalledAppLaunch({ app: "notepad", namedCandidates: [win32], probeFile: async () => { throw new Error("LAUNCH_SIGNATURE_INVALID"); } });
  assert.equal(needsRepair.ok, false);
  if (!needsRepair.ok) assert.equal(needsRepair.code, "LAUNCH_ENTRY_NEEDS_REPAIR");

  // Production extension launch composition: auto-resolution creates once, verifies identity + unique window,
  // and refuses ambiguous names with zero process creation.
  let created = 0;
  const executable = "C:\\Windows\\System32\\notepad.exe";
  const launchIdentity = {
    async openIdentity(entry: any) { return { descriptor: entry.descriptor, executable: entry.executable, fileDigest: "e".repeat(64), authenticode: { valid: true, publisher: "CN=Microsoft Corporation", signer: "THUMB" }, elevated: false, sessionId: "console" }; },
    async holdExclusion() { return { proof: "file-hold", async release() {} }; },
  };
  const launchProcess = {
    async create(_request: any) { created += 1; return { processId: 9001, processStartUtcTicks: TICKS }; },
    async inspect(pid: number) { return { processId: pid, processStartUtcTicks: TICKS, imagePath: executable, fileDigest: "e".repeat(64), authenticode: { valid: true, publisher: "CN=Microsoft Corporation", signer: "THUMB" }, sessionId: "console", contained: true, elevated: false }; },
    async windows(pid: number) { return [{ windowHandle: "77", visible: true, processId: pid, processStartUtcTicks: TICKS, executable }]; },
    async stop() {}, async proveStopped() { return true; },
  };
  const makeHost = (launchCandidates: readonly any[]) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-m4-launch-"));
    const agentDir = path.join(root, "agent");
    const settingsPaths = { global: path.join(agentDir, "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
    mkdirSync(path.dirname(settingsPaths.global), { recursive: true });
    const helperPath = path.join(root, "helper.exe"); writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
    const record = { processId: 9001, processStartTime: TICKS, processStartIso: new Date(Number(BigInt(TICKS) / 10_000n - 11644473600000n)).toISOString(), executable, elevated: false, windows: [{ windowHandle: "77", x: 0, y: 0, width: 100, height: 80, dpiX: 96, dpiY: 96 }] };
    const tools: Record<string, any> = {};
    const prompts: any[] = [];
    const ctx: any = {
      hasUI: true, cwd: "C:/project", model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] },
      modelRegistry: { getApiKeyForProvider: async () => "test-auth" }, signal: undefined,
      sessionManager: { getSessionId: () => "session-m4-launch", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
      ui: { prompts, notices: [] as string[], async confirm() { return true; }, notify() {} },
    };
    const extension = createAppPilotExtensionForTest({
      settingsPaths, helperPath, executableDigest: DIGEST, nativeAssetManifestDigest: DIGEST, nativeAssetCapabilities: ["observe", "capture", "input", "launch"],
      reservationDriver: mockDriver(),
      localSemanticPort: () => semanticPort().port,
      spawnProcess: (() => { throw new Error("launch must not spawn helper"); }) as never,
      humanUI: { hasUI: true, async confirm(prompt: any) { prompts.push(prompt); return true; } },
      attachProbe: async () => [record], targetProbe: async () => [record],
      launchCandidates, launchProbe: async () => ({ fileDigest: "e".repeat(64), publisher: "CN=Microsoft Corporation", signer: "THUMB" }),
      launchIdentity: launchIdentity as never, launchProcess: launchProcess as never,
    });
    extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand() {}, on() {}, appendEntry() {} } as never);
    return { tools, ctx, prompts, dispose() { rmSync(root, { recursive: true, force: true }); } };
  };
  const launchedHost = makeHost([win32]);
  try {
    const launched = await launchedHost.tools.app_pilot_launch.execute("launch", { app: "Notepad" }, undefined, undefined, launchedHost.ctx);
    assert.equal(launched.details.status, "ok", launched.content[0].text);
    assert.equal(created, 1);
    assert.equal(launched.details.appId, "notepad");
    assert.ok(Array.isArray(launched.details.foregroundOperations) && launched.details.foregroundOperations.includes("type"));
  } finally { launchedHost.dispose(); }

  created = 0;
  const ambiguousHost = makeHost([
    { id: "notepad-a", appId: "notepad", entryId: "notepad-a", displayName: "Notepad", identityKind: "win32", executable: "C:\\Apps\\notepad-a.exe" },
    { id: "notepad-b", appId: "notepad", entryId: "notepad-b", displayName: "Notepad", identityKind: "win32", executable: "C:\\Apps\\notepad-b.exe" },
  ]);
  try {
    const refused = await ambiguousHost.tools.app_pilot_launch.execute("launch", { app: "Notepad" }, undefined, undefined, ambiguousHost.ctx);
    assert.equal(refused.details.status, "blocked");
    assert.equal(refused.details.code, "LAUNCH_APP_AMBIGUOUS");
    assert.equal(created, 0, "ambiguous auto-resolution creates no process");
  } finally { ambiguousHost.dispose(); }
});

test("M4 foreground helper crash/uncertain delivery and emergency stop clear the lease/views and never replay", async () => {
  let nextOutcome: "delivered" | "uncertain" = "delivered";
  const host = setupM4({ transportOutcome: () => nextOutcome });
  try {
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    const typed = await host.tools.app_pilot_input.execute("input", { action: "type", viewId: observed.details.viewId, text: "STOP-ME" }, undefined, undefined, host.ctx);
    assert.equal(typed.details.allowed, true, typed.content[0].text);
    const transport = host.transports[0]!;
    // Emergency stop: revoke runtime/grant, clear views/lease; a later action needs a fresh selection.
    const stopped = await host.tools.app_pilot_stop.execute("stop", {}, undefined, undefined, host.ctx);
    assert.equal(JSON.parse(stopped.content[0].text).stopped, true);
    const afterStop = await host.tools.app_pilot_input.execute("input", { action: "type", viewId: observed.details.viewId, text: "AFTER" }, undefined, undefined, host.ctx);
    assert.equal(afterStop.details.status, "blocked");
    assert.equal(transport.grants.filter((g) => g.purpose === "input").length, 1, "no input dispatched after stop");

    host.guardian.setReady(true);
    nextOutcome = "uncertain";
    const selected2 = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected2.details.status, "ok", selected2.content[0].text);
    const observed2 = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    const uncertain = await host.tools.app_pilot_input.execute("input", { action: "click", viewId: observed2.details.viewId, nodeId: BUTTON_REF }, undefined, undefined, host.ctx);
    assert.equal(uncertain.details.delivery, "uncertain", uncertain.content[0].text);
    const transport2 = host.transports.at(-1)!;
    const inputsBefore = transport2.grants.filter((g) => g.purpose === "input").length;
    assert.equal(inputsBefore, 1, "uncertain delivery submitted exactly once");
    // The runtime was fenced; a replay cannot dispatch.
    const replay = await host.tools.app_pilot_input.execute("input", { action: "click", viewId: observed2.details.viewId, nodeId: BUTTON_REF }, undefined, undefined, host.ctx);
    assert.equal(replay.details.status, "blocked");
    assert.equal(transport2.grants.filter((g) => g.purpose === "input").length, 1, "uncertain delivery was never replayed");
  } finally { host.dispose(); }
});
