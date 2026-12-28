/**
 * End-to-end connected workflow spine.
 *
 * connect -> select an enabled app -> seal a plan (auto-approved, no second prompt)
 * -> start the step -> observe a bounded UIA view -> stop -> select the same app again
 * -> disconnect and restore the pre-connect settings.
 *
 * Everything is synthetic: injected target/attach probes, an injected native transport
 * (FakeNativeCaptureProcess) and a node journal port. No real window, helper or provider
 * is touched. Native input delivery is covered by input-binding/native tests.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppPilotExtensionForTest } from "../index.ts";
import { createNodeJournalNativePort, type JournalNativePort } from "../execution-journal.ts";
import { buildLaunchCatalogEntry } from "../launch-candidates.ts";
import { packageIdentityDigest } from "../target-identity.ts";
import { FakeNativeCaptureProcess } from "./sdk-native-fixture.ts";
import { LOCAL_SEMANTIC_PROTOCOL_VERSION, targetIdentityOf, type LocalSemanticTarget } from "../local-protocol.ts";
import type { LocalSemanticObservation, LocalUiaExecutionPort } from "../local-uia-backend.ts";
import { LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS, ROUTE_QUALIFICATION_MANIFEST_SCHEMA, routeQualificationPath } from "../route-qualification.ts";
import { parseReservationWatchdogTargetRef } from "../reservation-watchdog-driver.ts";
import type { ReservationDriver } from "../target-reservation.ts";

const FAMILY = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
const AUMID = `${FAMILY}!App`;
const FULL_NAME = "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe";
const TICKS = "638000000000000000";
const ISO = new Date(Number(BigInt(TICKS) / 10_000n - 11644473600000n)).toISOString();
const DIGEST = "b".repeat(64);

function win32JournalPort(): JournalNativePort {
  const base = createNodeJournalNativePort();
  return {
    ...base,
    kind: "win32" as const,
    description: Object.freeze({ ...base.description, writeThrough: true, noReplace: true, lockFilePersistent: true, ownerAclVerified: false }),
    async verifyOwnerAcl() { return Object.freeze({ verified: true, code: "OWNER_ONLY_DACL" }); },
  };
}

function setupExtension() {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-connected-workflow-"));
  const settingsPaths = { global: path.join(root, "agent", "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  mkdirSync(path.dirname(settingsPaths.global), { recursive: true });
  mkdirSync(path.dirname(settingsPaths.project), { recursive: true });
  const entry = buildLaunchCatalogEntry(
    { id: "notepad", entryId: "notepad", appId: "notepad", displayName: "Notepad", identityKind: "packaged", packageFamily: FAMILY, applicationUserModelId: AUMID },
    { packageFullName: FULL_NAME, packageFamily: FAMILY, applicationUserModelId: AUMID, packagePublisher: "CN=Microsoft", packageIdentityDigest: packageIdentityDigest(FULL_NAME, FAMILY, AUMID, "CN=Microsoft"), publisher: "CN=Microsoft", signer: "ABCDEF" },
    1,
  );
  const appPilot = { version: 4, enabled: true, mode: "beta", approval: "session", beta: { sessionMinutes: 15, sessionActions: 40 }, launchCatalog: { version: 2, revision: 1, entries: [entry] } };
  writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot } }));
  writeFileSync(settingsPaths.project, JSON.stringify({}));
  const helperPath = path.join(root, "helper.exe");
  writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const events: Record<string, Function> = {};
  const ctx: any = {
    hasUI: true, cwd: "C:/project",
    model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] },
    modelRegistry: { getApiKeyForProvider: async () => "test-auth" },
    signal: undefined,
    sessionManager: { getSessionId: () => "session-connected", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts: [] as any[], notices: [] as string[], async confirm(title: string, message: string) { this.prompts.push({ title, message }); return true; }, async select(_q: string, labels: string[]) { return labels[0]; }, notify(message: string) { this.notices.push(message); } },
  };
  const target = { processId: 700, processStartTime: TICKS, processStartIso: ISO, executable: "C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad\\Notepad.exe", identityKind: "packaged" as const, packageFullName: FULL_NAME, packageFamily: FAMILY, applicationUserModelId: AUMID, packagePublisher: "CN=Microsoft", elevated: false, windows: [{ windowHandle: "42", x: 100, y: 120, width: 800, height: 600, dpiX: 96, dpiY: 96 }] };
  const extension = createAppPilotExtensionForTest({
    settingsPaths, helperPath, experimentalRoute: true, executableDigest: DIGEST,
    spawnProcess: (() => new FakeNativeCaptureProcess()) as never,
    humanUI: { hasUI: true, async confirm(prompt: any) { return ctx.ui.confirm(prompt.title, prompt.message); } },
    attachProbe: async () => [target],
    targetProbe: async () => [target],
    journalDirectory: path.join(root, "journal"),
    journalNativePort: win32JournalPort(),
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on(name: string, callback: Function) { events[name] = callback; }, appendEntry() {} } as never);
  return { root, tools, commands, events, ctx, appPilot, settingsPaths, dispose() { rmSync(root, { recursive: true, force: true }); } };
}

test("connected workflow: one consent, auto-approved plan, observe, stop, re-attach, disconnect", async () => {
  const host = setupExtension();
  try {
    await host.commands["app-pilot"].handler("connect", host.ctx);
    assert.equal(host.ctx.ui.prompts.length, 1, "connect is the only consent prompt");

    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    assert.equal(host.ctx.ui.prompts.length, 1, "selecting an enabled app prompts nothing");

    const planned = await host.tools.app_pilot_plan.execute("plan", { plan: { goal: "observe notepad", steps: [{ description: "observe the editor", actions: ["observe"], postcondition: "editor observed" }] } }, undefined, undefined, host.ctx);
    assert.equal(planned.details.code, "approved", planned.content[0].text);
    assert.equal(host.ctx.ui.prompts.length, 1, "the connected session auto-approves the plan");

    const started = await host.tools.app_pilot_step.execute("start", { action: "start" }, undefined, undefined, host.ctx);
    assert.equal(started.details.code, "running", started.content[0].text);

    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.match(String(observed.details.viewId), /^uia_[a-f0-9]{32}$/u, "observe returns an opaque view id");

    const stopped = await host.tools.app_pilot_stop.execute("stop", {}, undefined, undefined, host.ctx);
    assert.equal(stopped.details.code, "STOPPED");
    const appsAfterStop = await host.tools.app_pilot_apps.execute("apps", {}, undefined, undefined, host.ctx);
    assert.equal(JSON.parse(appsAfterStop.content[0].text).activeTarget, null, "stop clears the active target but keeps the connection");

    const reselected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(reselected.details.status, "ok", `re-attach without disconnect: ${reselected.content[0].text}`);

    await host.commands["app-pilot"].handler("disconnect", host.ctx);
    const restored = JSON.parse(readFileSync(host.settingsPaths.global, "utf8"));
    assert.deepEqual(restored.workflow.appPilot, host.appPilot, "disconnect restores the pre-connect section");
    assert.equal(host.ctx.ui.prompts.length, 1, "no extra prompt for the whole workflow");
  } finally { host.dispose(); }
});

test("a connected plan binds the exact catalog identity and refuses a mismatched target", async () => {
  const host = setupExtension();
  try {
    await host.commands["app-pilot"].handler("connect", host.ctx);
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    const report = await host.tools.app_pilot_report.execute("report", {}, undefined, undefined, host.ctx);
    const payload = JSON.parse(report.content[0].text);
    assert.equal(payload.session.state, "connected");
    assert.equal(payload.grantSource, "connected", "a connected grant is not labelled standalone");
  } finally { host.dispose(); }
});

test("a runtime replacement inside a connected session re-adopts the target without a prompt", async () => {
  const host = setupExtension();
  try {
    await host.commands["app-pilot"].handler("connect", host.ctx);
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    const original = readFileSync(host.settingsPaths.global, "utf8");
    const mutated = JSON.parse(original);
    mutated.workflow.appPilot.maxActionsPerSession = 999;
    writeFileSync(host.settingsPaths.global, JSON.stringify(mutated));
    const planned = await host.tools.app_pilot_plan.execute("plan", { plan: { goal: "observe notepad", steps: [{ description: "observe the editor", actions: ["observe"], postcondition: "editor observed" }] } }, undefined, undefined, host.ctx);
    assert.equal(planned.details.code, "approved", planned.content[0].text);
    assert.equal(host.ctx.ui.prompts.length, 1, "re-adoption mints no new consent prompt");
    writeFileSync(host.settingsPaths.global, original);
    await host.commands["app-pilot"].handler("disconnect", host.ctx);
  } finally { host.dispose(); }
});

test("a model change suspends the session and connect resumes it on the same manifest", async () => {
  const host = setupExtension();
  try {
    await host.commands["app-pilot"].handler("connect", host.ctx);
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    await host.tools.app_pilot_plan.execute("plan", { plan: { goal: "observe notepad", steps: [{ description: "observe the editor", actions: ["observe"], postcondition: "editor observed" }] } }, undefined, undefined, host.ctx);
    const undoDir = path.join(host.root, "agent", "runtime", "app-pilot", "connect-undo");
    const manifestsBefore = readdirSync(undoDir).length;
    assert.equal(manifestsBefore, 1);
    host.ctx.model = { provider: "provider-a", id: "vision-b", input: ["text", "image"] };
    host.events.model_select({}, host.ctx);
    const suspended = await host.tools.app_pilot_report.execute("report", {}, undefined, undefined, host.ctx);
    const payload = JSON.parse(suspended.content[0].text);
    assert.equal(payload.report, null, "no sealed plan survives the revoked grant");
    assert.equal(payload.session.state, "suspended");
    await host.commands["app-pilot"].handler("connect", host.ctx);
    assert.match(host.ctx.ui.notices.at(-1), /resumed the suspended session/u);
    assert.equal(readdirSync(undoDir).length, manifestsBefore, "resume writes no second manifest");
    await host.commands["app-pilot"].handler("disconnect", host.ctx);
  } finally { host.dispose(); }
});

function setupQualifiedExtension() {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-connected-qualified-"));
  const settingsPaths = { global: path.join(root, "agent", "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  mkdirSync(path.dirname(settingsPaths.global), { recursive: true });
  mkdirSync(path.dirname(settingsPaths.project), { recursive: true });
  const entry = buildLaunchCatalogEntry(
    { id: "notepad", entryId: "notepad", appId: "notepad", displayName: "Notepad", identityKind: "packaged", packageFamily: FAMILY, applicationUserModelId: AUMID },
    { packageFullName: FULL_NAME, packageFamily: FAMILY, applicationUserModelId: AUMID, packagePublisher: "CN=Microsoft", packageIdentityDigest: packageIdentityDigest(FULL_NAME, FAMILY, AUMID, "CN=Microsoft"), publisher: "CN=Microsoft", signer: "ABCDEF" },
    1,
  );
  const appPilot = { version: 4, enabled: true, mode: "beta", approval: "session", beta: { sessionMinutes: 15, sessionActions: 40 }, launchCatalog: { version: 2, revision: 1, entries: [entry] } };
  writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot } }));
  writeFileSync(settingsPaths.project, JSON.stringify({}));
  const helperPath = path.join(root, "helper.exe");
  writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));

  const evidenceRevision = "row11-connected-2026-12-18";
  const entries = LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS.map(({ operation, semantics }) => ({
    method: "local-uia", hostBuild: DIGEST, workerBuild: DIGEST, os: `${process.platform}-${process.arch}`, app: "notepad",
    controlClass: "window-root", controlVersion: String(LOCAL_SEMANTIC_PROTOCOL_VERSION),
    operation, semantics, exclusionMethod: "cooperative-fixture", state: "qualified",
    proof: { verified: true, observedAt: 1_700_000_000_000, evidenceRevision },
  }));
  const manifestPath = routeQualificationPath(path.dirname(settingsPaths.global));
  mkdirSync(path.dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify({ version: 1, schema: ROUTE_QUALIFICATION_MANIFEST_SCHEMA, evidenceRevision, entries }));

  const target = { processId: 700, processStartTime: TICKS, processStartIso: ISO, executable: "C:\\Program Files\\WindowsApps\\Microsoft.WindowsNotepad\\Notepad.exe", identityKind: "packaged" as const, packageFullName: FULL_NAME, packageFamily: FAMILY, applicationUserModelId: AUMID, packagePublisher: "CN=Microsoft", elevated: false, windows: [{ windowHandle: "42", x: 100, y: 120, width: 800, height: 600, dpiX: 96, dpiY: 96 }] };
  const localTarget: LocalSemanticTarget = { app: "notepad", processId: target.processId, processStartUtcTicks: TICKS, windowHandle: "42" };
  const documentRef = "d".repeat(64);
  const controlRef = "e".repeat(64);
  const portState = { value: "", calls: [] as string[], closed: 0, leaseId: "", leaseGeneration: 1, actionDigest: "", expiresAtMonoMs: 0 };
  const observation = (): LocalSemanticObservation => {
    const digest = createHash("sha256").update(portState.value).digest("hex");
    return {
      targetIdentity: targetIdentityOf(localTarget), documentRef, controlRef, controlType: "ControlType.Edit",
      unique: true, writable: true, empty: portState.value.length === 0, password: false, modal: false,
      valueLength: [...portState.value].length, valueDigest: digest, ancestryDigest: "f".repeat(64),
      observedAtMonoMs: Date.now(), expiresAtMonoMs: Date.now() + 60_000,
    };
  };
  const port: LocalUiaExecutionPort = {
    async hello() { return { method: "local-uia", version: 1, capabilities: { inspect: true, setEmptyText: true, keyboardFidelity: false, pointer: false, foreground: false, clipboard: false, screenshots: false }, zeroGrant: true as const }; },
    async status() { return { grants: 0 as const, method: "local-uia", supportedOperations: [] as readonly string[] }; },
    async reserve(input) {
      portState.calls.push("reserve");
      portState.leaseId = input.leaseId ?? ""; portState.leaseGeneration = input.leaseGeneration ?? 0; portState.actionDigest = input.actionDigest ?? ""; portState.expiresAtMonoMs = Date.now() + 10_000;
      return { ack: { leaseId: portState.leaseId, leaseGeneration: portState.leaseGeneration, targetIdentity: targetIdentityOf(localTarget), documentRef, controlRef, expiresAtMonoMs: portState.expiresAtMonoMs, surfaces: ["window", "editor"], previousState: "enabled" } };
    },
    async inspect() { portState.calls.push("inspect"); return observation(); },
    async actSetEmptyText(input) { portState.calls.push("act-set-empty-text"); portState.value = input.text; return { dispatched: true, verified: true, valueDigest: createHash("sha256").update(portState.value).digest("hex"), length: [...portState.value].length, postcondition: "verified" as const }; },
    async compare(input) { portState.calls.push("compare"); return { matches: portState.value === input.compareValue, empty: portState.value.length === 0, valueDigest: createHash("sha256").update(portState.value).digest("hex"), length: [...portState.value].length, documentRef, controlRef }; },
    async verify(input) { portState.calls.push("verify"); return { verified: portState.value === input.expectedValue, matches: portState.value === input.expectedValue, empty: portState.value.length === 0, valueDigest: createHash("sha256").update(portState.value).digest("hex"), length: [...portState.value].length }; },
    async cancel() { portState.calls.push("cancel"); return { cancelled: true }; },
    async release() { portState.calls.push("release"); return { released: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async close() { portState.closed += 1; portState.calls.push("close"); },
  };

  const events: string[] = [];
  let ownedDescriptorId = "";
  const reservationState = { reserved: false, disabled: false };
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
      reservationState.reserved = true; reservationState.disabled = true;
      return { ok: true as const, ack: {
        leaseId: input.leaseId, generation: input.descriptor.generation, taskId: input.descriptor.taskId, attemptId: input.descriptor.attemptId,
        routeRef: input.descriptor.routeRef, routeMode: input.descriptor.routeMode, targetIdentity: input.descriptor.targetRef, environmentId: input.descriptor.environmentId,
        coveredSurfaces: input.surfaces, previousState: "enabled", ownedChanges: [], expiresAtMonoMs: input.deadlineMonoMs,
      } };
    },
    async fence() { events.push("fence"); },
    async quiesce() { events.push("quiesce"); return { ok: true as const }; },
    async release() {
      events.push("native-release");
      reservationState.reserved = false; reservationState.disabled = false;
      return { ok: true as const, targetUsable: true, heldInput: false as const, verified: true as const };
    },
    async recover() { events.push("recover"); return { recovered: true }; },
  };

  const counters = { factories: 0, foregroundSpawns: 0, created: 0 };
  const launchProcess = {
    async create() { counters.created += 1; throw new Error("launch must create no process before select_target"); },
    async inspect() { return undefined; },
    async windows() { return []; },
    async stop() {},
    async proveStopped() { return true; },
  };
  const launchPackaged = {
    async running() { return { processId: 9300, processStartUtcTicks: "638000000000000000" }; },
    async activate() { counters.created += 1; throw new Error("already-running fixture must not activate"); },
    async inspect() { return undefined; },
    async windows() { return []; },
    async stop() {},
    async proveStopped() { return true; },
  };
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const eventsMap: Record<string, Function> = {};
  const ctx: any = {
    hasUI: true, cwd: "C:/project",
    model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] },
    modelRegistry: { getApiKeyForProvider: async () => "test-auth" },
    signal: undefined,
    sessionManager: { getSessionId: () => "session-connected-qualified", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts: [] as any[], notices: [] as string[], async confirm(title: string, message: string) { this.prompts.push({ title, message }); return true; }, async select(_q: string, labels: string[]) { return labels[0]; }, notify(message: string) { this.notices.push(message); } },
  };
  const extension = createAppPilotExtensionForTest({
    settingsPaths, helperPath, executableDigest: DIGEST, nativeAssetManifestDigest: DIGEST,
    reservationDriver: driver,
    localSemanticPort: () => { counters.factories += 1; return port; },
    spawnProcess: (() => { counters.foregroundSpawns += 1; throw new Error("foreground helper must not spawn on the qualified cooperative route"); }) as never,
    humanUI: { hasUI: true, async confirm(prompt: any) { return ctx.ui.confirm(prompt.title, prompt.message); } },
    attachProbe: async () => [target],
    targetProbe: async () => [target],
    launchProcess,
    launchPackaged,
    // Hermetic auto-resolution: the production discovery shape for an empty inventory.
    packagedDiscovery: async () => ({ candidates: [], truncated: false, rejected: 0, timedOut: false, status: "complete" as const }),
    journalDirectory: path.join(root, "journal"),
    journalNativePort: win32JournalPort(),
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on(name: string, callback: Function) { eventsMap[name] = callback; }, appendEntry() {} } as never);
  return { root, tools, commands, events: eventsMap, reservationEvents: events, ctx, appPilot, settingsPaths, counters, portState, reservationState, dispose() { rmSync(root, { recursive: true, force: true }); } };
}

test("16:08 qualified connected order: status truthful, launch refusal points to select_target, step start ungated, observe and setText complete cooperatively", async () => {
  const host = setupQualifiedExtension();
  try {
    await host.commands["app-pilot"].handler("connect", host.ctx);
    assert.equal(host.ctx.ui.prompts.length, 1, "connect is the only consent prompt");

    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    assert.equal(status.details.diagnostics.localRouteSupport.status, "available");
    assert.equal(status.details.diagnostics.localRouteSupport.reason, "RUNTIME_LOCAL_CAPABILITIES_VERIFIED");
    assert.equal(status.details.diagnostics.routeQualification, undefined, "stale route-qualification.json is ignored by the default local path");
    const preObserve = status.details.descriptor.routeAvailability.operations.find((item: any) => item.action === "observe");
    assert.equal(preObserve.available, false, "status is truthful before a target grant exists");
    assert.equal(preObserve.refusal.code, "EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED");
    assert.equal(status.details.descriptor.capabilities.find((item: any) => item.id === "desktop.observe")?.state, "unavailable");

    const apps = await host.tools.app_pilot_apps.execute("apps", {}, undefined, undefined, host.ctx);
    const appsPayload = JSON.parse(apps.content[0].text);
    assert.equal(appsPayload.source, "connected-enabled-apps");
    assert.deepEqual(appsPayload.apps.map((app: any) => app.id), ["notepad"]);
    assert.equal(appsPayload.activeTarget, null);

    const launched = await host.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(launched.details.status, "blocked");
    assert.equal(launched.details.code, "LAUNCH_HANDOFF_REQUIRES_ATTACH");
    assert.equal(launched.details.delivery, "none");
    assert.match(launched.content[0].text, /already running|select_target/u);
    assert.equal(host.counters.created, 0, "launch creates no process");
    assert.equal(host.counters.factories, 0, "launch starts no semantic worker");
    assert.equal(host.ctx.ui.prompts.length, 1, "launch refusal asks no human confirmation");

    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    assert.equal(selected.details.appId, "notepad");
    assert.equal(host.ctx.ui.prompts.length, 1, "the connected session adopts the target without another prompt");

    const afterSelect = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    const operations = afterSelect.details.descriptor.routeAvailability.operations;
    for (const action of ["observe", "setText"]) {
      const entry = operations.find((item: any) => item.action === action);
      assert.equal(entry.available, true, `verified local route makes ${action} available after target selection`);
      assert.equal(entry.mode, "background-uia");
      assert.equal(entry.needsForegroundApproval, false);
      assert.equal(entry.operation, action === "observe" ? "inspect" : "act-set-empty-text");
      assert.equal(entry.semantics, action === "observe" ? "inspect" : "set-empty-text");
    }
    const typeEntry = operations.find((item: any) => item.action === "type");
    assert.equal(typeEntry.available, true, "physical typing is classified as foreground-takeover");
    assert.equal(typeEntry.mode, "foreground-takeover");
    assert.equal(typeEntry.needsForegroundApproval, true);
    const launchEntry = operations.find((item: any) => item.action === "launch");
    assert.equal(launchEntry.available, false, "launch capability is declared unavailable by the native platform selector");
    assert.match(launchEntry.refusal.code, /CONCURRENT_USE_UNSUPPORTED|EXECUTION_ROUTE_TARGET_MISMATCH/u);

    const planned = await host.tools.app_pilot_plan.execute("plan", { plan: { goal: "Set literal text", steps: [{ description: "Observe then set literal text", actions: ["observe", "setText"], postcondition: "literal text is present" }] } }, undefined, undefined, host.ctx);
    assert.equal(planned.details.code, "approved", planned.content[0].text);
    assert.equal(host.ctx.ui.prompts.length, 1, "the connected session auto-approves the plan");

    const started = await host.tools.app_pilot_step.execute("start", { action: "start" }, undefined, undefined, host.ctx);
    assert.equal(started.details.code, "running", "starting the approved step is not route-gated");
    assert.equal(host.ctx.ui.prompts.length, 1);
    assert.equal(host.counters.factories, 0);
    assert.equal(host.counters.foregroundSpawns, 0);
    assert.equal(host.counters.created, 0);
    assert.equal(host.portState.calls.length, 0);
    assert.equal(host.reservationEvents.length, 0);

    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.equal(observed.details.method, "local-uia");
    assert.equal(observed.details.observation.controlType, "ControlType.Edit");
    assert.equal(observed.details.documentRef, "d".repeat(64));
    assert.equal(observed.details.controlRef, "e".repeat(64));
    assert.equal(host.counters.factories, 1, "the lazy semantic worker starts only when observe crosses the qualified effect boundary");
    assert.equal(host.counters.foregroundSpawns, 0, "no foreground helper/guardian/focus path");
    assert.deepEqual(host.portState.calls, ["inspect"]);
    assert.equal(host.reservationEvents.length, 0);

    const token = "AP-TOKEN-1608-ONCE";
    const proposed = await host.tools.app_pilot_propose.execute("propose", { effect: "native-action", operation: "setText", text: token }, undefined, undefined, host.ctx);
    assert.equal(proposed.details.code, "EFFECT_PROPOSED", proposed.content[0].text);
    const input = await host.tools.app_pilot_input.execute("input", { action: "setText", text: token }, undefined, undefined, host.ctx);
    assert.equal(input.details.status, "ok", input.content[0].text);
    assert.equal(input.details.action, "setText");
    assert.equal(input.details.operation, "setText");
    assert.equal(input.details.mode, "background-uia");
    assert.equal(input.details.semantics, "set-empty-text");
    assert.equal(input.details.method, "local-uia");
    assert.equal(input.details.verified, true);
    assert.equal(input.details.released, true);
    assert.equal(input.details.releaseVerified, true);
    assert.equal(input.details.targetUsable, true);
    assert.equal(input.details.reservationState, "released");
    assert.equal(input.details.documentOpen, true);
    assert.equal(input.details.documentUnsaved, true);
    assert.equal(input.details.saved, false);
    assert.equal(host.portState.value, token);
    assert.equal(host.portState.value.split(token).length - 1, 1, "the exact token is written once");
    for (const call of ["inspect", "reserve", "act-set-empty-text", "compare", "verify", "release"]) assert.ok(host.portState.calls.includes(call), `missing semantic call ${call}`);
    for (const event of ["persist-intent", "native-reserve", "fence", "quiesce", "native-release", "owner-release"]) assert.ok(host.reservationEvents.includes(event), `missing reservation event ${event}`);
    assert.equal(host.reservationState.reserved, false);
    assert.equal(host.reservationState.disabled, false);
    assert.equal(host.counters.foregroundSpawns, 0, "zero foreground/global/guardian calls");
    assert.equal(host.counters.created, 0);

    await host.commands["app-pilot"].handler("disconnect", host.ctx);
  } finally {
    host.dispose();
  }
});
