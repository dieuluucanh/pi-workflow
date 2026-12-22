/**
 * M1 zero-setup local policy, route model and mode-selection regressions.
 * Everything is synthetic: no helper process, desktop window, provider, capture or real input.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppPilotExtensionForTest } from "../index.ts";
import { decideExecutionRoute, type Need } from "../execution-route.ts";
import { localRouteForOperation } from "../local-route-mapping.ts";
import {
  LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS,
  ROUTE_QUALIFICATION_MANIFEST_SCHEMA,
  createProductionRouteAuthority,
  createRuntimeLocalRouteSupport,
  routeFactsForGrant,
  routeQualificationPath,
} from "../route-qualification.ts";
import { LOCAL_SEMANTIC_PROTOCOL_VERSION, targetIdentityOf, type LocalSemanticTarget } from "../local-protocol.ts";
import type { LocalSemanticObservation, LocalUiaExecutionPort, LocalUiaPortRequest } from "../local-uia-backend.ts";
import type { ReservationDriver } from "../target-reservation.ts";
import { WINDOWS_X64_PLATFORM } from "../native-platforms.ts";
import { workerEnvironmentPath } from "../worker-environment.ts";

const DIGEST = "a".repeat(64);
const OS = `${process.platform}-${process.arch}`;
const TICKS = "639323863735457172";
const DOC_REF = "d".repeat(64);
const CONTROL_REF = "e".repeat(64);
const LOCAL_TARGET: LocalSemanticTarget = { app: "notepad", processId: 4242, processStartUtcTicks: TICKS, windowHandle: "77" };

function mockPort() {
  const state = { value: "", calls: [] as string[], closed: 0, leaseId: "", leaseGeneration: 1, actionDigest: "", expiresAtMonoMs: 0 };
  const observation = (): LocalSemanticObservation => {
    const digest = createHash("sha256").update(state.value).digest("hex");
    return {
      targetIdentity: targetIdentityOf(LOCAL_TARGET), documentRef: DOC_REF, controlRef: CONTROL_REF, controlType: "ControlType.Edit",
      unique: true, writable: true, empty: state.value.length === 0, password: false, modal: false,
      valueLength: [...state.value].length, valueDigest: digest, ancestryDigest: "f".repeat(64),
      observedAtMonoMs: Date.now(), expiresAtMonoMs: Date.now() + 60_000,
    };
  };
  const port: LocalUiaExecutionPort = {
    async hello() { return { method: "local-uia", version: 1, capabilities: { inspect: true, setEmptyText: true, keyboardFidelity: false, pointer: false, foreground: false, clipboard: false, screenshots: false }, zeroGrant: true as const }; },
    async status() { return { grants: 0 as const, method: "local-uia", supportedOperations: [] as readonly string[] }; },
    async reserve(input: LocalUiaPortRequest) {
      state.calls.push("reserve");
      state.leaseId = input.leaseId ?? ""; state.leaseGeneration = input.leaseGeneration ?? 0; state.actionDigest = input.actionDigest ?? ""; state.expiresAtMonoMs = Date.now() + 10_000;
      return { ack: { leaseId: state.leaseId, leaseGeneration: state.leaseGeneration, targetIdentity: targetIdentityOf(LOCAL_TARGET), documentRef: DOC_REF, controlRef: CONTROL_REF, expiresAtMonoMs: state.expiresAtMonoMs, surfaces: ["window", "editor"], previousState: "enabled" } };
    },
    async inspect() { state.calls.push("inspect"); return observation(); },
    async actSetEmptyText(input) { state.calls.push("act-set-empty-text"); state.value = input.text; return { dispatched: true, verified: true, valueDigest: createHash("sha256").update(state.value).digest("hex"), length: [...state.value].length, postcondition: "verified" as const }; },
    async compare(input) { state.calls.push("compare"); return { matches: state.value === input.compareValue, empty: state.value.length === 0, valueDigest: createHash("sha256").update(state.value).digest("hex"), length: [...state.value].length, documentRef: DOC_REF, controlRef: CONTROL_REF }; },
    async verify(input) { state.calls.push("verify"); return { verified: state.value === input.expectedValue, matches: state.value === input.expectedValue, empty: state.value.length === 0, valueDigest: createHash("sha256").update(state.value).digest("hex"), length: [...state.value].length }; },
    async cancel() { state.calls.push("cancel"); return { cancelled: true }; },
    async release() { state.calls.push("release"); return { released: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async close() { state.closed += 1; state.calls.push("close"); },
  };
  return { port, state };
}

function mockDriver(events: string[] = []): ReservationDriver {
  let ownedDescriptorId = "";
  return {
    exclusionMethod: "cooperative-fixture",
    crossProcess: {
      async acquire() { events.push("owner-acquire"); return { ok: true as const }; },
      async renew() { return true; },
      async release() { events.push("owner-release"); return { ok: true as const, verified: true as const }; },
      async inspect() { return ownedDescriptorId ? { owned: true, descriptorId: ownedDescriptorId } : { owned: false }; },
    },
    emergencyControlAvailable: () => true,
    async persistIntent(descriptor) { events.push("persist-intent"); ownedDescriptorId = descriptor.descriptorId; return true; },
    async reserve(input) {
      events.push("native-reserve");
      return { ok: true as const, ack: { leaseId: input.leaseId, generation: input.descriptor.generation, taskId: input.descriptor.taskId, attemptId: input.descriptor.attemptId, routeRef: input.descriptor.routeRef, routeMode: input.descriptor.routeMode, targetIdentity: input.descriptor.targetRef, environmentId: input.descriptor.environmentId, coveredSurfaces: input.surfaces, previousState: "enabled", ownedChanges: [], expiresAtMonoMs: input.deadlineMonoMs } };
    },
    async fence() { events.push("fence"); },
    async quiesce() { events.push("quiesce"); return { ok: true as const }; },
    async release() { events.push("native-release"); return { ok: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async recover() { events.push("recover"); return { recovered: true }; },
  };
}

function setup(options: Readonly<{ digest?: string | null; staleRuntimeFiles?: boolean; mutableTarget?: boolean }> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-m1-zero-setup-"));
  const agentDir = path.join(root, "agent");
  const settingsPaths = { global: path.join(agentDir, "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  const helperPath = path.join(root, "helper.exe");
  writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const executable = path.join(root, "notepad.exe");
  writeFileSync(executable, "MZ notepad fixture");
  const target = { processId: 4242, processStartTime: TICKS, processStartIso: new Date(Number(BigInt(TICKS) / 10_000n - 11644473600000n)).toISOString(), executable, elevated: false, windows: [{ windowHandle: "77", x: 0, y: 0, width: 100, height: 80, dpiX: 96, dpiY: 96 }] };
  const targetState = { current: target as typeof target };
  if (options.staleRuntimeFiles) {
    const manifestPath = routeQualificationPath(agentDir);
    mkdirSync(path.dirname(manifestPath), { recursive: true });
    const revision = "stale-manifest-trial";
    const entries = LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS.map(({ operation, semantics }) => ({
      method: "local-uia", hostBuild: "f".repeat(64), workerBuild: "f".repeat(64), os: OS, app: "notepad",
      controlClass: "window-root", controlVersion: String(LOCAL_SEMANTIC_PROTOCOL_VERSION),
      operation, semantics, exclusionMethod: "cooperative-fixture", state: "qualified",
      proof: { verified: true, observedAt: 1, evidenceRevision: revision },
    }));
    writeFileSync(manifestPath, JSON.stringify({ version: 1, schema: ROUTE_QUALIFICATION_MANIFEST_SCHEMA, evidenceRevision: revision, entries }));
    const workerPath = workerEnvironmentPath(agentDir);
    mkdirSync(path.dirname(workerPath), { recursive: true });
    writeFileSync(workerPath, JSON.stringify({ version: 1, schema: "apppilot-worker-environments-v1", environments: [{
      id: "stale-worker", enabled: true, executable: path.join(root, "worker.exe"), args: [], pinnedWorkerDigest: "b".repeat(64),
      channelKeyHex: "c".repeat(64), hostBuild: "f".repeat(64), workerBuild: "f".repeat(64), os: OS, controlClass: "window",
      controlVersion: "1", exclusionMethod: "worker-isolation", evidenceRevision: "stale-worker-evidence", observedAt: 1_700_000_000_000,
    }] }));
  }
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const events: Record<string, Function> = {};
  const counters = { portFactories: 0, spawns: 0 };
  const fakePort = mockPort();
  const driverEvents: string[] = [];
  const ctx: any = {
    hasUI: true, cwd: "C:/project",
    model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] },
    modelRegistry: { getApiKeyForProvider: async () => "test-auth" },
    signal: undefined,
    sessionManager: { getSessionId: () => "session-m1-zero-setup", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts: [] as any[], notices: [] as string[], async confirm(title: string, message: string) { this.prompts.push({ title, message }); return true; }, async select(_q: string, labels: string[]) { return labels[0]; }, notify(message: string) { this.notices.push(message); } },
  };
  const extension = createAppPilotExtensionForTest({
    settingsPaths, helperPath, executableDigest: DIGEST,
    ...(options.digest === null ? {} : { nativeAssetManifestDigest: options.digest ?? DIGEST }),
    reservationDriver: mockDriver(driverEvents),
    localSemanticPort: () => { counters.portFactories += 1; return fakePort.port; },
    spawnProcess: (() => { counters.spawns += 1; throw new Error("foreground helper must not spawn on the background local path"); }) as never,
    humanUI: { hasUI: true, async confirm(prompt: any) { return ctx.ui.confirm(prompt.title, prompt.message); } },
    attachProbe: async () => [targetState.current],
    targetProbe: async () => [targetState.current],
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on(name: string, callback: Function) { events[name] = callback; }, appendEntry() {} } as never);
  return { root, agentDir, settingsPaths, tools, commands, events, ctx, counters, port: fakePort, driverEvents, targetState, dispose() { rmSync(root, { recursive: true, force: true }); } };
}

test("M1(a) fresh profile with no settings/runtime files gets usable local routes and background observe/setText", async () => {
  const host = setup();
  try {
    assert.equal(existsSync(host.settingsPaths.global), false, "fresh profile has no global settings file");
    assert.equal(existsSync(host.settingsPaths.project), false, "fresh profile has no project settings file");
    assert.equal(existsSync(path.join(host.agentDir, "runtime", "app-pilot")), false, "fresh profile has no runtime/app-pilot files");

    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    assert.equal(status.details.diagnostics.beta.mode, "local");
    assert.equal(status.details.diagnostics.beta.label, "local");
    assert.equal(status.details.diagnostics.localRouteSupport.status, "available");
    assert.equal(status.details.diagnostics.localRouteSupport.reason, "RUNTIME_LOCAL_CAPABILITIES_VERIFIED");
    assert.ok(status.details.diagnostics.localRouteSupport.modes["background-uia"].includes("observe"));
    assert.ok(status.details.diagnostics.localRouteSupport.modes["background-uia"].includes("setText"));
    assert.ok(status.details.diagnostics.localRouteSupport.modes["foreground-takeover"].includes("type"));
    assert.equal(status.details.diagnostics.routeQualification, undefined);
    assert.equal(status.details.workerDiagnostics, undefined);

    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    assert.equal(selected.details.route, "local-uia");
    assert.equal(selected.details.readiness, "executable");
    assert.ok(selected.details.backgroundOperations.includes("observe"));
    assert.ok(selected.details.backgroundOperations.includes("setText"));
    assert.ok(selected.details.foregroundOperations.includes("type"));
    assert.ok(selected.details.foregroundOperations.includes("chord"));
    assert.ok(selected.details.foregroundOperations.includes("click"));
    assert.equal(selected.details.routes["foreground-takeover"].needsForegroundApproval, true);
    assert.equal(host.counters.portFactories, 0, "selection starts no semantic worker");
    assert.equal(host.counters.spawns, 0);

    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.equal(observed.details.method, "local-uia");
    assert.equal(observed.details.mode, "background-uia");
    assert.equal(host.counters.portFactories, 1);
    assert.equal(host.counters.spawns, 0);
    assert.deepEqual(host.port.state.calls, ["inspect"]);

    const input = await host.tools.app_pilot_input.execute("input", { action: "setText", text: "M1-ZERO-SETUP-TOKEN" }, undefined, undefined, host.ctx);
    assert.equal(input.details.status, "ok", input.content[0].text);
    assert.equal(input.details.mode, "background-uia");
    assert.equal(input.details.needsForegroundApproval, false);
    assert.equal(host.port.state.value, "M1-ZERO-SETUP-TOKEN");
    assert.equal(host.counters.spawns, 0);
    assert.equal(existsSync(path.join(host.agentDir, "runtime", "app-pilot")), false, "zero-setup local run created no runtime files");
  } finally { host.dispose(); }
});

test("M1(b) execution-route derives local capability and classifies background-uia vs foreground-takeover approval", () => {
  const support = createRuntimeLocalRouteSupport({ manifestDigest: DIGEST, capabilities: WINDOWS_X64_PLATFORM.capabilities, os: OS });
  assert.equal(support.diagnostics.status, "available");
  assert.ok(support.diagnostics.modes["background-uia"].includes("observe"));
  assert.ok(support.diagnostics.modes["foreground-takeover"].includes("type"));
  const authority = createProductionRouteAuthority({
    generation: "gen-m1-mode", manifestDigest: DIGEST, os: OS, ledger: support.ledger,
    reservationDriver: { exclusionMethod: "cooperative-fixture" }, environmentId: "env-m1", liveAuthority: true,
  });
  authority.updateFacts(routeFactsForGrant({ appId: "notepad", processId: 4242, processStartTime: TICKS, windowHandle: "77", liveAuthority: true }));
  const base = { place: "existing-local" as const, environmentId: "env-m1", generation: "gen-m1-mode", targetRef: `notepad:4242:${TICKS}:77` };
  const needFor = (operation: string): Need => {
    const mapped = localRouteForOperation(operation)!;
    return { ...base, operation: mapped.operation, semantics: mapped.semantics, mode: mapped.mode };
  };
  for (const operation of ["observe", "inspect", "setText", "act-set-empty-text", "capture", "compare", "verify", "reserve"]) {
    const decision = authority.decide(needFor(operation));
    assert.equal(decision.allowed, true, `${operation} background route must be allowed`);
    if (decision.allowed) {
      assert.equal(decision.mode, "background-uia", operation);
      assert.equal(decision.needsForegroundApproval, false, operation);
    }
  }
  for (const operation of ["type", "chord", "move", "click", "doubleClick", "rightClick", "drag", "scroll", "focus"]) {
    const decision = authority.decide(needFor(operation));
    assert.equal(decision.allowed, true, `${operation} foreground route must be classified`);
    if (decision.allowed) {
      assert.equal(decision.mode, "foreground-takeover", operation);
      assert.equal(decision.needsForegroundApproval, true, `${operation} requires foreground approval`);
    }
  }
  // A need whose explicit mode disagrees with the centralized mapping is refused before any effect.
  const mismatch = decideExecutionRoute(
    { ...base, operation: "type", semantics: "keystrokes", mode: "background-uia" },
    { ...authority.facts(), generation: "gen-m1-mode" },
    support.ledger,
  );
  assert.equal(mismatch.allowed, false);
  if (!mismatch.allowed) assert.equal(mismatch.code, "EXECUTION_ROUTE_MODE_MISMATCH");
  // Mode/target/grant facts changes invalidate a previously minted route handle.
  const minted = authority.mint(needFor("observe"));
  assert.equal(minted.decision.allowed, true);
  assert.ok(minted.handle);
  assert.equal(authority.assertHandle(minted.handle, needFor("observe")).allowed, true);
  authority.updateFacts({ liveAuthority: false });
  const stale = authority.assertHandle(minted.handle, needFor("observe"));
  assert.equal(stale.allowed, false);
  if (!stale.allowed) assert.match(stale.code, /EXECUTION_ROUTE_CHANGED|EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED/u);
});

test("M1(c) stale route-qualification.json and worker-environments.json are ignored and cannot unlock local or worker routes", async () => {
  // Verified assets: stale files neither conflict nor change derived readiness.
  const fresh = setup({ staleRuntimeFiles: true });
  try {
    const status = await fresh.tools.app_pilot_status.execute("status", {}, undefined, undefined, fresh.ctx);
    assert.equal(status.details.diagnostics.localRouteSupport.status, "available");
    assert.equal(status.details.diagnostics.localRouteSupport.source, "runtime-native-assets");
    assert.equal(status.details.diagnostics.routeQualification, undefined);
    assert.equal(status.details.workerDiagnostics, undefined);
    assert.doesNotMatch(JSON.stringify(status), /stale-worker|stale-manifest-trial|worker environment|route qualify|apps add/u);
    const selected = await fresh.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, fresh.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    assert.equal(selected.details.backgroundOperations.includes("observe"), true);
    assert.equal(selected.details.routes["background-uia"].available, true);
  } finally { fresh.dispose(); }
  // Missing/tampered native assets: a stale valid manifest cannot unlock a local route.
  const untrusted = setup({ digest: null, staleRuntimeFiles: true });
  try {
    const status = await untrusted.tools.app_pilot_status.execute("status", {}, undefined, undefined, untrusted.ctx);
    assert.equal(status.details.diagnostics.localRouteSupport.status, "unavailable");
    assert.equal(status.details.diagnostics.localRouteSupport.reason, "NATIVE_ASSET_UNVERIFIED");
    assert.equal(status.details.diagnostics.routeQualification, undefined);
    assert.equal(status.details.workerDiagnostics, undefined);
    const selected = await untrusted.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, untrusted.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    assert.deepEqual(selected.details.executableOperations, []);
    const observed = await untrusted.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, untrusted.ctx);
    assert.equal(observed.details.status, "blocked");
    assert.equal(observed.details.code, "CONCURRENT_USE_UNSUPPORTED");
    assert.equal(untrusted.counters.portFactories, 0);
    assert.equal(untrusted.counters.spawns, 0);
  } finally { untrusted.dispose(); }
});

test("M1(d) safety refusals keep zero spawn/focus/input calls: missing helper, stale target, missing model, no grant", async () => {
  // Tampered/missing native assets: zero worker/helper/port calls.
  const missing = setup({ digest: null });
  try {
    const selected = await missing.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, missing.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    const observed = await missing.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, missing.ctx);
    assert.equal(observed.details.status, "blocked");
    assert.equal(observed.details.code, "CONCURRENT_USE_UNSUPPORTED");
    assert.equal(missing.counters.portFactories, 0);
    assert.equal(missing.counters.spawns, 0);
  } finally { missing.dispose(); }

  // Stale target identity after selection refuses before any worker or helper.
  const stale = setup({ mutableTarget: true });
  try {
    const selected = await stale.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, stale.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    stale.targetState.current = { ...stale.targetState.current, processStartTime: "639323863735457999" };
    const observed = await stale.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, stale.ctx);
    assert.equal(observed.details.status, "blocked");
    assert.equal(observed.details.code, "REFRESH_REQUIRED");
    assert.equal(stale.counters.portFactories, 0);
    assert.equal(stale.counters.spawns, 0);
  } finally { stale.dispose(); }

  // Missing model/provider blocks target selection with zero side effects.
  const noModel = setup();
  try {
    noModel.ctx.model = undefined;
    const selected = await noModel.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, noModel.ctx);
    assert.equal(selected.details.status, "blocked");
    assert.equal(selected.details.code, "APP_PILOT_BACKEND_UNAVAILABLE");
    assert.equal(noModel.counters.portFactories, 0);
    assert.equal(noModel.counters.spawns, 0);
  } finally { noModel.dispose(); }

  // No live human grant: observe refuses without spawning or focusing anything.
  const noGrant = setup();
  try {
    const observed = await noGrant.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, noGrant.ctx);
    assert.equal(observed.details.status, "blocked");
    assert.match(observed.content[0].text, /no live human grant/u);
    assert.equal(noGrant.counters.portFactories, 0);
    assert.equal(noGrant.counters.spawns, 0);
  } finally { noGrant.dispose(); }
});

test("M1(e) default status/diagnostics contain no setup, manifest, worker or env-flag instructions", async () => {
  const host = setup();
  try {
    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    const text = JSON.stringify(status);
    assert.doesNotMatch(text, /apps add|route qualify|route-qualification|worker-environment|worker environment|worker provisioning|manifest instructions|APP_PILOT_LIVE_UI_CONSENT|profile-setup|app-pilot-launch\.mjs/u);
    assert.match(status.details.nextAction, /app_pilot_select_target/u);
    await host.commands["app-pilot"].handler("diagnostics last", host.ctx);
    const exported = JSON.parse(host.ctx.ui.notices.at(-1));
    assert.equal(exported.localRouteSupport.status, "available");
    assert.doesNotMatch(JSON.stringify(exported), /apps add|route qualify|worker environment|route-qualification|worker-environments/u);
    await host.commands["app-pilot"].handler("status", host.ctx);
    assert.match(host.ctx.ui.notices.at(-1), /mode=local/u);
    assert.doesNotMatch(host.ctx.ui.notices.at(-1), /beta/u);
  } finally { host.dispose(); }
});
