/**
 * Row 7: production existing-local semantic dispatch.
 *
 * Proves LocalUiaBackend + the lazy --semantic-worker port are wired into the
 * registered observe path and runtime dispatch for inspect/set-empty-text only
 * through the host-owned qualification manifest and reservation driver, with
 * no foreground helper, cleanup guardian/shield, focus change or fallback.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppPilotExtensionForTest } from "../index.ts";
import { AppPilotSessionRuntime } from "../runtime.ts";
import { buildLaunchCatalogEntry } from "../launch-candidates.ts";
import { LOCAL_SEMANTIC_PROTOCOL_VERSION, targetIdentityOf, type LocalSemanticTarget } from "../local-protocol.ts";
import type { LocalSemanticObservation, LocalUiaExecutionPort, LocalUiaPortRequest } from "../local-uia-backend.ts";
import { LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS, ROUTE_QUALIFICATION_MANIFEST_SCHEMA, loadRouteQualificationLedger, routeFactsForGrant, routeQualificationPath } from "../route-qualification.ts";
import { parseReservationWatchdogTargetRef } from "../reservation-watchdog-driver.ts";
import type { ReservationDriver } from "../target-reservation.ts";
import { packageIdentityDigest } from "../target-identity.ts";

const DIGEST = "a".repeat(64);
const OS = `${process.platform}-${process.arch}`;
const TICKS = "639323863735457172";
const TARGET: LocalSemanticTarget = { app: "notepad", processId: 4242, processStartUtcTicks: TICKS, windowHandle: "77" };
const DOC_REF = "d".repeat(64);
const CONTROL_REF = "e".repeat(64);

function writeManifest(agentDir: string, exclusionMethod: "cooperative-fixture" | "per-window-enablewindow"): void {
  const entries = LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS.map(({ operation, semantics }) => ({
    method: "local-uia",
    hostBuild: DIGEST,
    workerBuild: DIGEST,
    os: OS,
    app: "notepad",
    controlClass: "window-root",
    controlVersion: String(LOCAL_SEMANTIC_PROTOCOL_VERSION),
    operation,
    semantics,
    exclusionMethod,
    state: "qualified",
    proof: { verified: true, observedAt: 1_700_000_000_000, evidenceRevision: "row7-trial-2026-12-18" },
  }));
  const file = routeQualificationPath(agentDir);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, schema: ROUTE_QUALIFICATION_MANIFEST_SCHEMA, evidenceRevision: "row7-trial-2026-12-18", entries }));
}

type CooperativePortOptions = Readonly<{
  value?: string;
  otherEditorValue?: string;
  unique?: boolean;
  writable?: boolean;
  password?: boolean;
  modal?: boolean;
  expiresInMs?: number;
  revertAfterWrite?: boolean;
  releaseTargetUsable?: boolean;
}>;

function cooperativePort(onClose?: () => void, options: CooperativePortOptions = {}) {
  const state = {
    value: options.value ?? "", calls: [] as string[], closed: 0, leaseId: "", leaseGeneration: 1, actionDigest: "", expiresAtMonoMs: 0,
    otherEditorValue: options.otherEditorValue ?? "UNRELATED-EDITOR-CONTENT", open: true, unsaved: false, saved: false, saves: 0,
    actCalls: 0, unrelatedAppEvents: 0, unique: options.unique ?? true, writable: options.writable ?? true,
    password: options.password ?? false, modal: options.modal ?? false, expiresInMs: options.expiresInMs ?? 60_000,
    revertAfterWrite: options.revertAfterWrite ?? false, releaseTargetUsable: options.releaseTargetUsable ?? true,
  };
  const observation = (): LocalSemanticObservation => {
    const digest = createHash("sha256").update(state.value).digest("hex");
    return {
      targetIdentity: targetIdentityOf(TARGET), documentRef: DOC_REF, controlRef: CONTROL_REF, controlType: "ControlType.Edit",
      unique: state.unique, writable: state.writable, empty: state.value.length === 0, password: state.password, modal: state.modal,
      valueLength: [...state.value].length, valueDigest: digest, ancestryDigest: "f".repeat(64),
      observedAtMonoMs: Date.now(), expiresAtMonoMs: Date.now() + state.expiresInMs,
    };
  };
  const port: LocalUiaExecutionPort = {
    async hello() { return { method: "local-uia", version: 1, capabilities: { inspect: true, setEmptyText: true, keyboardFidelity: false, pointer: false, foreground: false, clipboard: false, screenshots: false }, zeroGrant: true as const }; },
    async status() { return { grants: 0 as const, method: "local-uia", supportedOperations: [] as readonly string[] }; },
    async reserve(input: LocalUiaPortRequest) {
      state.calls.push("reserve");
      state.leaseId = input.leaseId ?? ""; state.leaseGeneration = input.leaseGeneration ?? 0; state.actionDigest = input.actionDigest ?? ""; state.expiresAtMonoMs = Date.now() + 10_000;
      return { ack: { leaseId: state.leaseId, leaseGeneration: state.leaseGeneration, targetIdentity: targetIdentityOf(TARGET), documentRef: DOC_REF, controlRef: CONTROL_REF, expiresAtMonoMs: state.expiresAtMonoMs, surfaces: ["window", "editor"], previousState: "enabled" } };
    },
    async inspect() { state.calls.push("inspect"); return observation(); },
    async actSetEmptyText(input) {
      state.calls.push("act-set-empty-text");
      state.actCalls += 1;
      state.value = input.text;
      state.unsaved = true;
      state.saved = false;
      if (state.revertAfterWrite) { state.value = ""; state.unsaved = false; }
      return { dispatched: true, verified: true, valueDigest: createHash("sha256").update(input.text).digest("hex"), length: [...input.text].length, postcondition: "verified" as const };
    },
    async compare(input) {
      state.calls.push("compare");
      const digest = createHash("sha256").update(state.value).digest("hex");
      return { matches: state.value === input.compareValue, empty: state.value.length === 0, valueDigest: digest, length: [...state.value].length, documentRef: DOC_REF, controlRef: CONTROL_REF };
    },
    async verify(input) {
      state.calls.push("verify");
      const digest = createHash("sha256").update(state.value).digest("hex");
      return { verified: state.value === input.expectedValue, matches: state.value === input.expectedValue, empty: state.value.length === 0, valueDigest: digest, length: [...state.value].length };
    },
    async cancel() { state.calls.push("cancel"); return { cancelled: true }; },
    async release() { state.calls.push("release"); return { released: true as const, targetUsable: state.releaseTargetUsable, heldInput: false as const, verified: true as const }; },
    async close() { state.closed += 1; onClose?.(); },
  };
  return { port, state };
}

type CooperativeDriverOptions = Readonly<{ releaseFails?: boolean; quiesceFails?: boolean }>;

function cooperativeDriver(events: string[] = [], options: CooperativeDriverOptions = {}) {
  let ownedDescriptorId = "";
  const state = { reserved: false, disabled: false, releaseFails: options.releaseFails ?? false, quiesceFails: options.quiesceFails ?? false, releaseCalls: 0, quiesceCalls: 0 };
  const driver: ReservationDriver = {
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
      if (!parseReservationWatchdogTargetRef(input.descriptor.targetRef)) return { ok: false as const, code: "RESERVATION_TARGET_BINDING_MISSING" };
      state.reserved = true; state.disabled = true;
      return { ok: true as const, ack: {
        leaseId: input.leaseId, generation: input.descriptor.generation, taskId: input.descriptor.taskId, attemptId: input.descriptor.attemptId,
        routeRef: input.descriptor.routeRef, routeMode: input.descriptor.routeMode, targetIdentity: input.descriptor.targetRef, environmentId: input.descriptor.environmentId,
        coveredSurfaces: input.surfaces, previousState: "enabled", ownedChanges: [], expiresAtMonoMs: input.deadlineMonoMs,
      } };
    },
    async fence() { events.push("fence"); },
    async quiesce() { state.quiesceCalls += 1; events.push("quiesce"); if (state.quiesceFails) return { ok: false, code: "RESERVATION_QUIESCE_UNCERTAIN", uncertain: true }; return { ok: true }; },
    async release() {
      state.releaseCalls += 1; events.push("native-release");
      if (state.releaseFails) return { ok: false as const, code: "RESERVATION_RELEASE_UNCERTAIN", uncertain: true as const };
      state.reserved = false; state.disabled = false;
      return { ok: true as const, targetUsable: true, heldInput: false as const, verified: true as const };
    },
    async recover() { events.push("recover"); return { recovered: true }; },
  };
  return { driver, events, state };
}

function setupToolHost(options: Readonly<{ qualified?: boolean; launchCatalog?: any; launchProcess?: any; launchPackaged?: any; port?: CooperativePortOptions; driver?: CooperativeDriverOptions }> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-row7-dispatch-"));
  const agentDir = path.join(root, "agent");
  const settingsPaths = { global: path.join(agentDir, "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  mkdirSync(path.dirname(settingsPaths.global), { recursive: true });
  mkdirSync(path.dirname(settingsPaths.project), { recursive: true });
  writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { version: 4, enabled: true, mode: "beta", approval: "session", beta: { sessionMinutes: 15, sessionActions: 40 } } } }));
  writeFileSync(settingsPaths.project, JSON.stringify({}));
  if (options.qualified) writeManifest(agentDir, "cooperative-fixture");
  const helperPath = path.join(root, "helper.exe");
  writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const executable = path.join(root, "notepad.exe");
  writeFileSync(executable, "MZ notepad cooperative fixture");
  const target = {
    processId: 4242, processStartTime: TICKS, processStartIso: new Date(Number(BigInt(TICKS) / 10_000n - 11644473600000n)).toISOString(),
    executable, elevated: false, windows: [{ windowHandle: "77", x: 0, y: 0, width: 100, height: 80, dpiX: 96, dpiY: 96 }],
  };
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const events: Record<string, Function> = {};
  const counters = { foregroundSpawns: 0, portFactories: 0, processesCreated: 0 };
  const fake = cooperativePort(undefined, options.port);
  const reservation = cooperativeDriver([], options.driver);
  const ctx: any = {
    hasUI: true, cwd: "C:/project",
    model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] },
    modelRegistry: { getApiKeyForProvider: async () => "test-auth" },
    signal: undefined,
    sessionManager: { getSessionId: () => "session-row7", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts: [] as any[], notices: [] as string[], async confirm(title: string, message: string) { this.prompts.push({ title, message }); return true; }, async select(_q: string, labels: string[]) { return labels[0]; }, notify(message: string) { this.notices.push(message); } },
  };
  const extension = createAppPilotExtensionForTest({
    settingsPaths,
    helperPath,
    executableDigest: DIGEST,
    ...(options.qualified === false ? {} : { nativeAssetManifestDigest: DIGEST }),
    reservationDriver: reservation.driver,
    localSemanticPort: () => { counters.portFactories += 1; return fake.port; },
    spawnProcess: (() => { counters.foregroundSpawns += 1; throw new Error("foreground helper must not spawn on the local semantic route"); }) as never,
    humanUI: { hasUI: true, async confirm(prompt: any) { return ctx.ui.confirm(prompt.title, prompt.message); } },
    attachProbe: async () => [target],
    targetProbe: async () => [target],
    ...(options.launchCatalog ? { launchCatalog: options.launchCatalog } : {}),
    ...(options.launchProcess ? { launchProcess: options.launchProcess } : {}),
    ...(options.launchPackaged ? { launchPackaged: options.launchPackaged } : {}),
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on(name: string, callback: Function) { events[name] = callback; }, appendEntry() {} } as never);
  return { root, agentDir, tools, commands, events, ctx, counters, port: fake, reservation, dispose() { rmSync(root, { recursive: true, force: true }); } };
}

test("qualified existing-local observe uses the lazy local semantic worker with zero foreground helper, shield or focus", async () => {
  const host = setupToolHost({ qualified: true });
  try {
    // Passive status/report/attach must never construct or spawn the semantic worker.
    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    assert.equal(status.details.diagnostics.localRouteSupport.status, "available");
    assert.equal(status.details.diagnostics.routeQualification, undefined, "default path ignores qualification manifests");
    await host.tools.app_pilot_report.execute("report", {}, undefined, undefined, host.ctx);
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    assert.equal(host.counters.portFactories, 0, "status/report/select_target never start the semantic worker");
    assert.equal(host.counters.foregroundSpawns, 0);

    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.equal(observed.details.method, "local-uia");
    assert.equal(observed.details.observation.controlType, "ControlType.Edit");
    assert.equal(observed.details.documentRef, DOC_REF);
    assert.equal(observed.details.controlRef, CONTROL_REF);
    assert.equal("pixels" in observed.details.observation, false);
    assert.equal(host.counters.portFactories, 1, "the worker starts lazily on the qualified observed effect path");
    assert.equal(host.counters.foregroundSpawns, 0, "no foreground helper/cleanup guardian spawn");
    assert.deepEqual(host.port.state.calls, ["inspect"], "only semantic inspect crosses the worker port");
    assert.match(observed.content[0].text, /local semantic inspection/u);
    assert.doesNotMatch(observed.content[0].text, /screenshot bytes|captureId/u);

    await host.tools.app_pilot_stop.execute("stop", {}, undefined, undefined, host.ctx);
    for (let i = 0; i < 100 && host.port.state.closed === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(host.port.state.closed, 1, "the lifecycle stop hook closes the semantic worker port");
    assert.equal(host.counters.foregroundSpawns, 0);
  } finally { host.dispose(); }
});

test("qualified cooperative inspect-reserve-set-empty-text-compare-verify-release runs through runtime dispatch and closes on lifecycle stop", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-row7-runtime-"));
  const events: string[] = [];
  const fake = cooperativePort(() => events.push("semantic-worker-close"));
  const { driver } = cooperativeDriver(events);
  let factories = 0;
  try {
    writeManifest(path.join(root, "agent"), "cooperative-fixture");
    const loaded = loadRouteQualificationLedger(path.join(root, "agent"));
    assert.equal(loaded.diagnostics.status, "loaded");
    const runtime = new AppPilotSessionRuntime({
      sessionManager: { getSessionId: () => "session-row7-runtime", getCwd: () => "C:/work" },
      cwd: "C:/work",
      model: { provider: "provider-a", id: "vision-a" },
      routeLedger: loaded.ledger,
      routeQualification: loaded.diagnostics,
      nativeAssetManifestDigest: DIGEST,
      reservationDriver: driver,
      localSemanticPort: () => { factories += 1; return fake.port; },
    }, async () => true);
    runtime.updateExecutionRouteFacts(routeFactsForGrant({ appId: "notepad", processId: 4242, processStartTime: TICKS, windowHandle: "77", liveAuthority: true }));

    // No lease and a passive transport check must not spawn the worker.
    assert.equal(runtime.localSemanticTransportAvailable(), true);
    const noLease = await runtime.localSemanticSetEmptyText({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, text: "AP-TOKEN-7Q3" });
    assert.equal(noLease.ok, false);
    if (!noLease.ok) assert.equal(noLease.code, "LOCAL_SEMANTIC_LEASE_REQUIRED");
    assert.equal(factories, 0, "set-empty-text without a lease never spawns a semantic worker");

    const inspected = await runtime.localSemanticInspect(TARGET);
    assert.equal(inspected.ok, true, inspected.ok ? "" : inspected.code);
    if (inspected.ok) assert.equal(inspected.value.controlType, "ControlType.Edit");
    assert.equal(factories, 1);
    assert.equal(runtime.executionRouteFacts().documentRef, DOC_REF);
    assert.equal(runtime.executionRouteFacts().controlRef, CONTROL_REF);

    const reserved = await runtime.localSemanticReserve({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, text: "AP-TOKEN-7Q3" });
    assert.equal(reserved.ok, true, reserved.ok ? "" : reserved.code);
    assert.equal(runtime.reservationStatus().state, "reserved");
    assert.equal(runtime.reservationStatus().descriptor?.targetRef, "notepad:4242:639323863735457172:77", "reservation binds the structured route targetRef, not the wire identity hash");
    assert.ok(events.includes("persist-intent"));
    assert.ok(events.includes("native-reserve"));

    const acted = await runtime.localSemanticSetEmptyText({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, text: "AP-TOKEN-7Q3", expectedValue: "" });
    assert.equal(acted.ok, true, acted.ok ? "" : acted.code);
    if (acted.ok) assert.equal(acted.value.verified, true);
    assert.equal(fake.state.value, "AP-TOKEN-7Q3");
    const compared = await runtime.localSemanticCompare(TARGET, DOC_REF, CONTROL_REF, "AP-TOKEN-7Q3");
    assert.equal(compared.ok, true);
    if (compared.ok) assert.equal(compared.value.matches, true);
    const verified = await runtime.localSemanticVerify(TARGET, DOC_REF, CONTROL_REF, "AP-TOKEN-7Q3");
    assert.equal(verified.ok, true);
    if (verified.ok) assert.equal(verified.value.verified, true);
    for (const call of ["inspect", "reserve", "act-set-empty-text", "compare", "verify"]) assert.ok(fake.state.calls.includes(call), `missing semantic call ${call}`);
    assert.equal(runtime.hasNativeClient(), false, "no foreground native helper/guardian/shield exists on this path");

    const released = await runtime.localSemanticRelease();
    assert.equal(released.ok, true);
    assert.ok(fake.state.calls.includes("release"));

    await runtime.stopAndDrain();
    assert.equal(fake.state.closed, 1, "the lifecycle stop hook closes the semantic worker port");
    assert.ok(events.indexOf("native-release") >= 0, "existing reservation cleanup ran");
    assert.ok(events.indexOf("native-release") < events.indexOf("semantic-worker-close"), "existing reservation cleanup ordering is preserved before the semantic worker close hook");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unqualified runtime and stock Notepad with no live manifest spawn no semantic worker and reserve nothing", async () => {
  const fake = cooperativePort();
  const { driver, events } = cooperativeDriver();
  let factories = 0;
  const runtime = new AppPilotSessionRuntime({
    sessionManager: { getSessionId: () => "session-row7-unqualified", getCwd: () => "C:/work" },
    cwd: "C:/work",
    model: { provider: "provider-a", id: "vision-a" },
    reservationDriver: driver,
    localSemanticPort: () => { factories += 1; return fake.port; },
  }, async () => true);
  runtime.updateExecutionRouteFacts(routeFactsForGrant({ appId: "notepad", processId: 4242, processStartTime: TICKS, windowHandle: "77", liveAuthority: true }));

  const inspected = await runtime.localSemanticInspect(TARGET);
  assert.equal(inspected.ok, false);
  if (!inspected.ok) assert.equal(inspected.code, "CONCURRENT_USE_UNSUPPORTED", "stock Notepad remains unqualified absent a live manifest");
  const acted = await runtime.localSemanticSetEmptyText({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, text: "AP-TOKEN" });
  assert.equal(acted.ok, false);
  assert.equal(factories, 0, "unqualified inspect/set-empty-text never creates a semantic worker");
  assert.deepEqual(fake.state.calls, []);
  assert.deepEqual(events, [], "no reservation driver activity for an unqualified route");
  assert.equal(runtime.reservationStatus().state, "idle");
});

test("zero-setup app_pilot_launch resolves the catalog, refuses an already-running packaged instance with zero creation and points to select_target", async () => {
  const FAMILY = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
  const AUMID = `${FAMILY}!App`;
  const FULL_NAME = "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe";
  const entry = buildLaunchCatalogEntry(
    { id: "notepad", entryId: "notepad", appId: "notepad", displayName: "Notepad", identityKind: "packaged", packageFamily: FAMILY, applicationUserModelId: AUMID },
    { packageFullName: FULL_NAME, packageFamily: FAMILY, applicationUserModelId: AUMID, packagePublisher: "CN=Microsoft", packageIdentityDigest: packageIdentityDigest(FULL_NAME, FAMILY, AUMID, "CN=Microsoft"), publisher: "CN=Microsoft", signer: "ABCDEF" },
    1,
  );
  const catalog = { version: 2, revision: 1, entries: [entry], digest: "c".repeat(64) };
  const launchProcess = {
    async create() { created += 1; throw new Error("launch must create no process when the route is unqualified"); },
    async inspect() { return undefined; },
    async windows() { return []; },
    async stop() {},
    async proveStopped() { return true; },
  };
  let created = 0;
  const launchPackaged = {
    async running() { return { processId: 9200, processStartUtcTicks: "638000000000000000" }; },
    async activate() { created += 1; throw new Error("already-running fixture must not activate"); },
    async inspect() { return undefined; },
    async windows() { return []; },
    async stop() {},
    async proveStopped() { return true; },
  };
  const host = setupToolHost({ launchCatalog: catalog, launchProcess, launchPackaged });
  try {
    const launched = await host.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(launched.details.status, "blocked");
    assert.equal(launched.details.code, "LAUNCH_HANDOFF_REQUIRES_ATTACH");
    assert.equal(launched.details.delivery, "none");
    assert.match(launched.content[0].text, /already running|select_target/u);
    assert.equal(created, 0, "launch creates no process");
    assert.equal(host.counters.foregroundSpawns, 0, "launch activates/spawns nothing");
    assert.equal(host.counters.portFactories, 0, "launch starts no semantic worker");
    assert.equal(host.ctx.ui.prompts.length, 0, "no post-binding/literal confirmation is requested");
  } finally { host.dispose(); }
});

test("unqualified registered observe returns the exact missing qualification code with zero spawns, reservations, UIA attempts or focus changes", async () => {
  const host = setupToolHost({ qualified: false });
  try {
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "blocked");
    assert.equal(observed.details.code, "CONCURRENT_USE_UNSUPPORTED");
    assert.equal(observed.details.delivery, "none");
    assert.match(observed.content[0].text, /CONCURRENT_USE_UNSUPPORTED/u);
    assert.equal(host.counters.portFactories, 0, "no semantic worker spawn");
    assert.equal(host.counters.foregroundSpawns, 0, "no foreground helper/guardian/focus path");
    assert.deepEqual(host.port.state.calls, [], "no UIA/semantic port attempt");
    assert.deepEqual(host.reservation.events, [], "no reservation driver activity");
  } finally { host.dispose(); }
});

test("registered observe + setText routes literal text through the local semantic path and physical typing refuses without mutation", async () => {
  const host = setupToolHost({ qualified: true });
  try {
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    const planned = await host.tools.app_pilot_plan.execute("plan", { plan: { goal: "Set literal text", steps: [{ description: "Observe then set literal text", actions: ["observe", "setText"], postcondition: "literal text is present" }] } }, undefined, undefined, host.ctx);
    assert.equal(planned.details.code, "approved", planned.content[0].text);
    const started = await host.tools.app_pilot_step.execute("start", { action: "start" }, undefined, undefined, host.ctx);
    assert.equal(started.details.code, "running", started.content[0].text);
    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.equal(observed.details.method, "local-uia");
    const proposed = await host.tools.app_pilot_propose.execute("propose", { effect: "native-action", operation: "setText", text: "AP-TOKEN-9Q2" }, undefined, undefined, host.ctx);
    assert.equal(proposed.details.code, "EFFECT_PROPOSED", proposed.content[0].text);
    const input = await host.tools.app_pilot_input.execute("input", { action: "setText", text: "AP-TOKEN-9Q2" }, undefined, undefined, host.ctx);
    assert.equal(input.details.status, "ok", input.content[0].text);
    assert.equal(input.details.action, "setText");
    assert.equal(input.details.operation, "setText");
    assert.equal(input.details.semantics, "set-empty-text");
    assert.equal(input.details.method, "local-uia");
    assert.equal(input.details.verified, true);
    assert.equal(input.details.documentOpen, true);
    assert.equal(input.details.documentUnsaved, true);
    assert.equal(input.details.saved, false);
    assert.equal(input.details.unsavedIndicator, "unavailable", "the worker provides no unsaved indicator; it is reported separately");
    assert.equal(input.details.unsavedIndicatorCode, "UNSAVED_INDICATOR_UNAVAILABLE");
    assert.deepEqual(input.details.missingEvidence, ["UNSAVED_INDICATOR"]);
    assert.equal(input.details.released, true, "semantic and target reservation releases are verified before success");
    assert.equal(input.details.releaseVerified, true);
    assert.equal(input.details.targetUsable, true);
    assert.equal(input.details.reservationState, "released");
    assert.match(input.content[0].text, /UNSAVED_INDICATOR_UNAVAILABLE/u);
    assert.equal(host.port.state.value, "AP-TOKEN-9Q2");
    assert.equal(host.port.state.value.split("AP-TOKEN-9Q2").length - 1, 1, "the exact token appears once");
    assert.equal(host.port.state.actCalls, 1);
    assert.equal(host.port.state.otherEditorValue, "UNRELATED-EDITOR-CONTENT");
    assert.equal(host.port.state.open, true);
    assert.equal(host.port.state.unsaved, true);
    assert.equal(host.port.state.saves, 0, "no save is performed");
    assert.equal(host.port.state.unrelatedAppEvents, 0);
    for (const call of ["inspect", "reserve", "act-set-empty-text", "compare", "verify", "release"]) assert.ok(host.port.state.calls.includes(call), `missing semantic call ${call}`);
    assert.equal(host.counters.foregroundSpawns, 0, "setText uses no foreground helper/guardian/focus path");
    assert.equal(host.reservation.events.includes("native-reserve"), true);
    for (const event of ["fence", "quiesce", "native-release", "owner-release"]) assert.ok(host.reservation.events.includes(event), `missing verified release event ${event}`);
    assert.equal(host.reservation.state.disabled, false, "the target window is re-enabled after setText");
    assert.equal(host.reservation.state.reserved, false);
    const completed = await host.tools.app_pilot_step.execute("complete", { action: "complete", stepId: "step-1" }, undefined, undefined, host.ctx);
    assert.equal(completed.details.code, "completed", completed.content[0].text);

    const before = host.port.state.value;
    const callsBeforeTyping = host.port.state.calls.length;
    // Physical typing/chords are foreground-takeover actions: without an active step authorizing
    // that foreground action they refuse before any helper/focus/input and never substitute setText.
    const typed = await host.tools.app_pilot_input.execute("input", { action: "type", text: "must-not-appear" }, undefined, undefined, host.ctx);
    assert.equal(typed.details.status, "blocked");
    assert.equal(typed.details.code, "FOREGROUND_APPROVAL_REQUIRED");
    assert.equal(typed.details.delivery, "none");
    assert.match(typed.content[0].text, /foreground/u);
    assert.equal(host.port.state.value, before, "physical typing refusal leaves the document untouched");
    const chorded = await host.tools.app_pilot_input.execute("input", { action: "chord", chord: ["CTRL", "A"] }, undefined, undefined, host.ctx);
    assert.equal(chorded.details.status, "blocked");
    assert.equal(chorded.details.code, "FOREGROUND_APPROVAL_REQUIRED");
    assert.equal(chorded.details.delivery, "none");
    assert.equal(host.port.state.value, before);
    assert.equal(host.port.state.calls.length, callsBeforeTyping, "physical type/chord dispatch no semantic work");
    assert.equal(host.port.state.calls.filter((call) => call === "act-set-empty-text").length, 1, "no substituted value assignment for physical typing");
    assert.equal(host.counters.foregroundSpawns, 0);
    assert.doesNotMatch(host.tools.app_pilot_status.promptGuidelines.join("\n"), /Never ask the human to pre-open it/u);
    assert.match(host.tools.app_pilot_launch.promptGuidelines.join("\n"), /auto-resolve|select_target/u);
    assert.doesNotMatch(host.tools.app_pilot_status.promptGuidelines.join("\n"), /apps add|route qualify|worker environment active|worker-environments\.json|route-qualification\.json|profile-setup/u);
    assert.match(host.tools.app_pilot_status.promptGuidelines.join("\n"), /Zero setup|no configuration, manifest, worker or environment flag/u);
    await host.tools.app_pilot_stop.execute("stop", {}, undefined, undefined, host.ctx);
    for (let i = 0; i < 100 && host.port.state.closed === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(host.port.state.closed, 1, "worker cleanup closes the semantic port");
    assert.equal(host.counters.foregroundSpawns, 0);
  } finally { host.dispose(); }
});

test("simple blank-Notepad setText task verifies exact token once, open/unsaved state, unchanged other editor and clean verified release", async () => {
  const host = setupToolHost({ qualified: true });
  try {
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.equal(observed.details.observation.empty, true);
    assert.equal(observed.details.observation.unique, true);
    assert.equal(observed.details.observation.password, false);
    assert.equal(observed.details.observation.modal, false);
    const token = "AP-BLANK-NOTEPAD-ONCE";
    const latest = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(latest.details.status, "ok");
    for (const stale of [{ viewId: observed.details.viewId }, { viewId: latest.details.viewId, nodeId: "other-editor" }]) {
      const blocked = await host.tools.app_pilot_input.execute("input", { action: "setText", text: token, ...stale }, undefined, undefined, host.ctx);
      assert.equal(blocked.details.code, "REFRESH_REQUIRED");
      assert.equal(host.port.state.actCalls, 0);
    }
    const input = await host.tools.app_pilot_input.execute("input", { action: "setText", text: token }, undefined, undefined, host.ctx);
    assert.equal(input.details.status, "ok", input.content[0].text);
    assert.equal(input.details.verified, true);
    assert.equal(input.details.released, true);
    assert.equal(input.details.reservationState, "released");
    assert.equal(input.details.documentOpen, true);
    assert.equal(input.details.documentUnsaved, true);
    assert.equal(input.details.saved, false);
    assert.equal(input.details.unsavedIndicator, "unavailable");
    assert.equal(input.details.unsavedIndicatorCode, "UNSAVED_INDICATOR_UNAVAILABLE");
    assert.deepEqual(input.details.missingEvidence, ["UNSAVED_INDICATOR"]);
    assert.equal(host.port.state.value, token);
    assert.equal(host.port.state.value.split(token).length - 1, 1);
    assert.equal(host.port.state.actCalls, 1);
    assert.equal(host.port.state.otherEditorValue, "UNRELATED-EDITOR-CONTENT");
    assert.equal(host.port.state.open, true);
    assert.equal(host.port.state.unsaved, true);
    assert.equal(host.port.state.saves, 0);
    assert.equal(host.port.state.unrelatedAppEvents, 0);
    assert.equal(host.reservation.state.disabled, false);
    assert.equal(host.reservation.state.reserved, false);
    assert.ok(host.reservation.events.includes("owner-release"));
    assert.equal(host.counters.foregroundSpawns, 0, "no foreground/global/guardian call");

    // Duplicate/replay refusal: no stale observation is reused, and a fresh observe
    // confirms the document is no longer empty, so the token is never written twice.
    const duplicateWithoutObserve = await host.tools.app_pilot_input.execute("input", { action: "setText", text: token }, undefined, undefined, host.ctx);
    assert.equal(duplicateWithoutObserve.details.status, "blocked");
    assert.equal(duplicateWithoutObserve.details.code, "LOCAL_SEMANTIC_OBSERVATION_REQUIRED");
    const reobserved = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(reobserved.details.status, "ok", reobserved.content[0].text);
    assert.equal(reobserved.details.observation.empty, false);
    const duplicateWithObserve = await host.tools.app_pilot_input.execute("input", { action: "setText", text: token }, undefined, undefined, host.ctx);
    assert.equal(duplicateWithObserve.details.status, "blocked");
    assert.equal(duplicateWithObserve.details.code, "SET_TEXT_REQUIRES_CONFIRMED_EMPTY");
    assert.equal(host.port.state.value, token);
    assert.equal(host.port.state.actCalls, 1, "duplicate action never replays the write");
    assert.equal(host.port.state.saves, 0);

    const callsBeforeTyping = host.port.state.calls.length;
    const typed = await host.tools.app_pilot_input.execute("input", { action: "type", text: token }, undefined, undefined, host.ctx);
    const chorded = await host.tools.app_pilot_input.execute("input", { action: "chord", chord: ["CTRL", "S"] }, undefined, undefined, host.ctx);
    assert.equal(typed.details.code, "REFRESH_REQUIRED");
    assert.equal(chorded.details.code, "REFRESH_REQUIRED");
    assert.equal(host.port.state.value, token);
    assert.equal(host.port.state.calls.length, callsBeforeTyping, "physical typing refusal performs no semantic work");
    assert.equal(host.port.state.saves, 0);
  } finally { host.dispose(); }
});

test("blank-Notepad setText refuses non-empty, ambiguous, stale and reverted editors without mutation or replay", async () => {
  // Non-empty editor: refuse before any reservation or write dispatch.
  {
    const host = setupToolHost({ qualified: true, port: { value: "EXISTING-CONTENT" } });
    try {
      assert.equal((await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx)).details.status, "ok");
      assert.equal((await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx)).details.status, "ok");
      const refused = await host.tools.app_pilot_input.execute("input", { action: "setText", text: "MUST-NOT-WRITE" }, undefined, undefined, host.ctx);
      assert.equal(refused.details.status, "blocked");
      assert.equal(refused.details.code, "SET_TEXT_REQUIRES_CONFIRMED_EMPTY");
      assert.equal(refused.details.delivery, "none");
      assert.equal(host.port.state.value, "EXISTING-CONTENT");
      assert.equal(host.port.state.actCalls, 0);
      assert.equal(host.reservation.events.length, 0, "no reservation activity for a non-empty editor");
    } finally { host.dispose(); }
  }
  // Ambiguous editor: refuse before any reservation or write dispatch.
  {
    const host = setupToolHost({ qualified: true, port: { unique: false } });
    try {
      assert.equal((await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx)).details.status, "ok");
      assert.equal((await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx)).details.status, "ok");
      const refused = await host.tools.app_pilot_input.execute("input", { action: "setText", text: "MUST-NOT-WRITE" }, undefined, undefined, host.ctx);
      assert.equal(refused.details.status, "blocked");
      assert.equal(refused.details.code, "LOCAL_EDITOR_AMBIGUOUS");
      assert.equal(host.port.state.value, "");
      assert.equal(host.port.state.actCalls, 0);
      assert.equal(host.reservation.events.length, 0);
    } finally { host.dispose(); }
  }
  // Stale observation: refuse after expiry before reserve or mutation.
  {
    const host = setupToolHost({ qualified: true, port: { expiresInMs: 25 } });
    try {
      assert.equal((await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx)).details.status, "ok");
      assert.equal((await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx)).details.status, "ok");
      await new Promise((resolve) => setTimeout(resolve, 60));
      const refused = await host.tools.app_pilot_input.execute("input", { action: "setText", text: "MUST-NOT-WRITE" }, undefined, undefined, host.ctx);
      assert.equal(refused.details.status, "blocked");
      assert.equal(refused.details.code, "LOCAL_SEMANTIC_OBSERVATION_STALE");
      assert.equal(host.port.state.value, "");
      assert.equal(host.port.state.actCalls, 0);
      assert.equal(host.reservation.events.length, 0);
    } finally { host.dispose(); }
  }
  // Reverted write: verification fails, the reservation is still released and
  // the write is never replayed automatically.
  {
    const host = setupToolHost({ qualified: true, port: { revertAfterWrite: true } });
    try {
      assert.equal((await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx)).details.status, "ok");
      assert.equal((await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx)).details.status, "ok");
      const refused = await host.tools.app_pilot_input.execute("input", { action: "setText", text: "REVERTED-TOKEN" }, undefined, undefined, host.ctx);
      assert.equal(refused.details.status, "uncertain");
      assert.equal(refused.details.delivery, "uncertain");
      assert.match(refused.content[0].text, /Do not repeat the write/u);
      assert.equal(refused.details.code, "LOCAL_TEXT_VERIFICATION_FAILED");
      assert.equal(host.port.state.value, "", "the reverted document remains unchanged");
      assert.equal(host.port.state.actCalls, 1, "verification failure never replays the write");
      assert.equal(host.reservation.state.disabled, false);
      assert.equal(host.reservation.state.reserved, false);
      assert.ok(host.reservation.events.includes("native-release"));
      assert.ok(host.reservation.events.includes("owner-release"));
      assert.equal(host.counters.foregroundSpawns, 0);
    } finally { host.dispose(); }
  }
});

test("setText release uncertainty is surfaced as an uncertain refusal, never success", async () => {
  // Target reservation release fails: the verified text was applied, but the
  // action is not reported as success and the reservation stays preserved.
  {
    const host = setupToolHost({ qualified: true, driver: { releaseFails: true } });
    try {
      assert.equal((await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx)).details.status, "ok");
      assert.equal((await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx)).details.status, "ok");
      const refused = await host.tools.app_pilot_input.execute("input", { action: "setText", text: "RELEASE-UNCERTAIN" }, undefined, undefined, host.ctx);
      assert.equal(refused.details.status, "uncertain");
      assert.equal(refused.details.code, "RESERVATION_RELEASE_UNCERTAIN");
      assert.equal(refused.details.delivery, "uncertain");
      assert.equal(refused.details.verified, true);
      assert.equal(refused.details.released, false);
      assert.match(refused.content[0].text, /release is uncertain/u);
      assert.equal(host.port.state.value, "RELEASE-UNCERTAIN");
      assert.equal(host.port.state.actCalls, 1);
      assert.equal(host.reservation.state.disabled, true, "failed target release does not falsely report clean target state");
    } finally { host.dispose(); }
  }
  // Semantic worker release reports the target unusable: also uncertain, never success.
  {
    const host = setupToolHost({ qualified: true, port: { releaseTargetUsable: false } });
    try {
      assert.equal((await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx)).details.status, "ok");
      assert.equal((await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx)).details.status, "ok");
      const refused = await host.tools.app_pilot_input.execute("input", { action: "setText", text: "SEMANTIC-RELEASE-UNCERTAIN" }, undefined, undefined, host.ctx);
      assert.equal(refused.details.status, "uncertain");
      assert.equal(refused.details.code, "LOCAL_SEMANTIC_RELEASE_UNCERTAIN");
      assert.equal(refused.details.delivery, "uncertain");
      assert.equal(refused.details.verified, true);
      assert.equal(refused.details.released, false);
      assert.ok(host.reservation.events.includes("native-release"), "target reservation cleanup still runs after ambiguous semantic release");
      assert.ok(host.reservation.events.includes("owner-release"));
      assert.equal(host.reservation.state.disabled, false);
    } finally { host.dispose(); }
  }
});
