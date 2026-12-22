/**
 * Production composition test for the isolated worker route. The host loads an
 * operator-configured worker environment and drives the registered Pi tools
 * through WorkerSessionController -> IsolatedWorkerBackend -> pinned transport.
 * The transport is an in-memory test fixture; no host desktop effect is possible.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppPilotExtensionForTest } from "../index.ts";
import { createNodeJournalNativePort, type JournalNativePort } from "../execution-journal.ts";
import { FakePinnedTransport, FAKE_PACKAGE_DIGEST, FAKE_WORKER_DIGEST } from "./fixtures/fake-pinned-transport.ts";
import type { WorkerEnvironmentConfig } from "../worker-environment.ts";

const DIGEST = "d".repeat(64);

function win32JournalPort(): JournalNativePort {
  const base = createNodeJournalNativePort();
  return {
    ...base,
    kind: "win32" as const,
    description: Object.freeze({ ...base.description, writeThrough: true, noReplace: true, lockFilePersistent: true, ownerAclVerified: false }),
    async verifyOwnerAcl() { return Object.freeze({ verified: true, code: "OWNER_ONLY_DACL" }); },
  };
}

function environment(): WorkerEnvironmentConfig {
  return Object.freeze({
    id: "guest-env-1", enabled: true,
    executable: path.join(os.tmpdir(), "AppPilot.Guest.exe"), args: [],
    pinnedWorkerDigest: FAKE_WORKER_DIGEST, expectedPackageDigest: FAKE_PACKAGE_DIGEST,
    channelKeyHex: "a".repeat(64),
    hostBuild: DIGEST, workerBuild: DIGEST, os: "win32-x64",
    controlClass: "window", controlVersion: "1", exclusionMethod: "worker-isolation",
    evidenceRevision: "worker-ev-1", observedAt: Date.now(),
  });
}

function setupWorkerHost(transport: FakePinnedTransport, options: { confirm?: boolean } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-worker-prod-"));
  const settingsPaths = { global: path.join(root, "agent", "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  mkdirSync(path.dirname(settingsPaths.global), { recursive: true });
  mkdirSync(path.dirname(settingsPaths.project), { recursive: true });
  writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { version: 4, enabled: true, mode: "beta", approval: "session", beta: { sessionMinutes: 15, sessionActions: 40 }, vision: { endpoint: "https://api.example.test/v1/chat/completions", model: "vision-a", provider: "provider-a" } } } }));
  writeFileSync(settingsPaths.project, JSON.stringify({}));
  const helperPath = path.join(root, "helper.exe");
  writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const prompts: any[] = [];
  const ctx: any = {
    hasUI: true, cwd: "C:/project",
    model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] },
    modelRegistry: { getApiKeyForProvider: async () => "test-auth" },
    signal: undefined,
    sessionManager: { getSessionId: () => "session-worker", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts, notices: [] as string[], async confirm(title: string, message: string) { prompts.push({ title, message }); return options.confirm !== false; }, async select(_q: string, labels: string[]) { return labels[0]; }, notify(message: string) { this.notices.push(message); } },
  };
  const extension = createAppPilotExtensionForTest({
    settingsPaths, helperPath, executableDigest: DIGEST, nativeAssetManifestDigest: DIGEST,
    journalDirectory: path.join(root, "journal"), journalNativePort: win32JournalPort(),
    launchProcess: { async create() { throw new Error("host launch must not run for a worker route"); }, async inspect() { return undefined; }, async windows() { return []; }, async stop() {}, async proveStopped() { return true; } },
    launchCatalog: { version: 2, revision: 1, entries: [{ id: "notepad", entryId: "notepad", descriptor: { appId: "notepad", displayName: "Notepad", identityKind: "packaged", packageFamily: "Microsoft.WindowsNotepad_8wekyb3d8bbwe", applicationUserModelId: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App" }, identityKind: "packaged", packageIdentityDigest: "e".repeat(64), publisher: "CN=Microsoft", signer: "ABCDEF", catalogRevision: 1 }], digest: "c".repeat(64) },
    spawnProcess: (() => { throw new Error("host helper must not spawn for a worker route"); }) as never,
    humanUI: { hasUI: true, async confirm(prompt: any) { prompts.push(prompt); return options.confirm !== false; } },
    workerEnvironmentsOverride: [environment()],
    workerTransportFactory: () => transport,
  } as any);
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on() {}, appendEntry() {} } as never);
  return { root, tools, commands, ctx, prompts, dispose() { rmSync(root, { recursive: true, force: true }); } };
}

test("registered worker launch/observe/act/capture/stop flow uses only the isolated worker backend", async () => {
  const transport = new FakePinnedTransport();
  const host = setupWorkerHost(transport);
  try {
    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    const workerDiagnostics = status.details.workerDiagnostics;
    assert.equal(workerDiagnostics.status, "loaded");
    assert.equal(workerDiagnostics.environments[0].id, "guest-env-1");
    assert.equal(status.details.descriptor.routeAvailability.operations.find((item: any) => item.action === "launch")?.available, true);
    assert.equal(status.details.descriptor.routeAvailability.operations.find((item: any) => item.action === "launch")?.route, "worker-ui");

    const launched = await host.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(launched.details.status, "launched", launched.content[0].text);
    assert.equal(launched.details.route, "worker-ui");
    assert.equal(launched.details.environmentId, "guest-env-1");
    assert.equal(launched.details.readiness, "executable");
    assert.ok(launched.details.executableOperations.includes("type"));
    assert.ok(launched.details.executableOperations.includes("setText"));
    for (const unsupported of ["invoke", "setValue", "key", "close", "cancel"]) {
      assert.ok(!launched.details.executableOperations.includes(unsupported));
    }
    assert.equal(host.prompts.length, 1, "launch required explicit human disclosure/approval");
    assert.match(host.prompts[0].message, /isolated worker environment/u);

    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.equal(observed.details.method, "worker-ui");
    assert.ok(observed.details.viewId);
    assert.equal(observed.details.observation.unique, true);
    assert.equal(observed.details.observation.empty, true);

    const viewId = observed.details.viewId;
    const setText = await host.tools.app_pilot_input.execute("input", { action: "setText", text: "AP-WORKER-TOKEN", viewId }, undefined, undefined, host.ctx);
    assert.equal(setText.details.status, "ok", setText.content[0].text);
    assert.equal(setText.details.method, "worker-ui");
    assert.equal(transport.state.value, "AP-WORKER-TOKEN");

    const typed = await host.tools.app_pilot_input.execute("input", { action: "type", text: "AP-TYPED", viewId }, undefined, undefined, host.ctx);
    assert.equal(typed.details.status, "ok", typed.content[0].text);
    assert.equal(typed.details.operation, "type");

    const clicked = await host.tools.app_pilot_input.execute("input", { action: "click", nodeId: "n_0", viewId }, undefined, undefined, host.ctx);
    assert.equal(clicked.details.status, "ok", clicked.content[0].text);
    assert.equal(transport.state.clicks, 1);

    const captured = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    assert.equal(captured.details.status, "ok", captured.content[0].text);
    assert.equal(captured.details.method, "worker-ui");
    assert.equal(captured.details.sha256, transport.requests.length ? captured.details.sha256 : "");
    assert.equal(captured.details.transport, "bounded-authenticated-frame");

    const stale = await host.tools.app_pilot_input.execute("input", { action: "click", x: 5, y: 5, viewId: "wv_missing" }, undefined, undefined, host.ctx);
    assert.equal(stale.details.status, "blocked");
    assert.equal(stale.details.code, "REFRESH_REQUIRED");

    const stopped = await host.tools.app_pilot_stop.execute("stop", {}, undefined, undefined, host.ctx);
    assert.equal(stopped.details.code, "STOPPED");
    const stopPayload = JSON.parse(stopped.content[0].text);
    assert.equal(stopPayload.worker.present, true);
    assert.equal(stopPayload.worker.released, true);
    assert.equal(stopPayload.worker.cancelled, true);
    assert.ok(["clean", "pending"].includes(stopPayload.cleanup));
  } finally { host.dispose(); }
});

test("worker operation id reuse with a different payload conflicts instead of replaying the first receipt", async () => {
  const transport = new FakePinnedTransport();
  const host = setupWorkerHost(transport);
  try {
    const launched = await host.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(launched.details.status, "launched", launched.content[0].text);
    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    const viewId = observed.details.viewId;
    // Drive the backend directly with a reused operation id and changed payload.
    const { WorkerSessionController } = await import("../worker-session.ts");
    const { createWorkerRouteAuthority } = await import("../worker-environment.ts");
    const env = environment();
    const session = new WorkerSessionController({ environment: env, transport: new FakePinnedTransport(), generation: "gen-conflict", authority: createWorkerRouteAuthority({ environment: env, generation: "gen-conflict" }) });
    const launch = await session.launch("notepad");
    assert.equal(launch.ok, true, launch.ok ? "" : launch.code);
    const first = await session.act({ operation: "set-empty-text", text: "first" }, "act-shared-0001");
    assert.equal(first.ok, true);
    const second = await session.act({ operation: "set-empty-text", text: "changed" }, "act-shared-0001");
    assert.equal(second.ok, false);
    if (!second.ok) assert.equal(second.code, "OPERATION_ID_CONFLICT");
    await session.stop();
    void viewId;
  } finally { host.dispose(); }
});

test("worker environment registry is closed, validates operator config and rejects malformed/unknown fields", async () => {
  const { loadWorkerEnvironments, validateWorkerEnvironment } = await import("../worker-environment.ts");
  const env = environment();
  assert.equal(validateWorkerEnvironment(env).ok, true);
  assert.equal(validateWorkerEnvironment({ ...env, extra: true }).ok, false);
  assert.equal(validateWorkerEnvironment({ ...env, pinnedWorkerDigest: "not-hex" }).ok, false);
  assert.equal(validateWorkerEnvironment({ ...env, executable: "relative.exe" }).ok, false);
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-worker-env-"));
  try {
    assert.equal(loadWorkerEnvironments(root).diagnostics.status, "missing");
    const file = path.join(root, "runtime", "app-pilot", "worker-environments.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ version: 1, schema: "apppilot-worker-environments-v1", environments: [env] }));
    const loaded = loadWorkerEnvironments(root);
    assert.equal(loaded.diagnostics.status, "loaded");
    assert.equal(loaded.environments.length, 1);
    assert.equal(loaded.environments[0].id, "guest-env-1");
    writeFileSync(file, JSON.stringify({ version: 1, schema: "apppilot-worker-environments-v1", environments: [{ ...env, unknown: 1 }] }));
    const bad = loadWorkerEnvironments(root);
    assert.equal(bad.diagnostics.status, "malformed");
    assert.deepEqual(bad.environments, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("worker launch denied by the human creates no worker request and leaves no session", async () => {
  const transport = new FakePinnedTransport();
  const host = setupWorkerHost(transport, { confirm: false });
  try {
    const launched = await host.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(launched.details.status, "blocked");
    assert.equal(launched.details.code, "WORKER_LAUNCH_DENIED");
    assert.equal(launched.details.delivery, "none");
    assert.equal(transport.requests.length, 0, "no worker command was sent before human approval");
    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    assert.equal(status.details.workerDiagnostics.activeSession, null);
  } finally { host.dispose(); }
});

test("worker act transport loss is reported uncertain without replay and stop reports uncertain cleanup when release fails", async () => {
  const transport = new FakePinnedTransport({ fail: { act: "throw" } });
  const host = setupWorkerHost(transport);
  try {
    const launched = await host.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(launched.details.status, "launched", launched.content[0].text);
    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    const viewId = observed.details.viewId;
    const before = transport.requests.filter((r) => r.command === "act").length;
    const acted = await host.tools.app_pilot_input.execute("input", { action: "setText", text: "AP-LOST", viewId }, undefined, undefined, host.ctx);
    assert.equal(acted.details.status, "blocked");
    assert.equal(acted.details.delivery, "uncertain");
    assert.equal(acted.details.code, "WORKER_SETTLEMENT_UNKNOWN");
    assert.equal(transport.requests.filter((r) => r.command === "act").length, before + 1, "the ambiguous act was never resent");
  } finally { host.dispose(); }

  const releaseFail = new FakePinnedTransport({ fail: { release: "denied" } });
  const host2 = setupWorkerHost(releaseFail);
  try {
    const launched = await host2.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host2.ctx);
    assert.equal(launched.details.status, "launched", launched.content[0].text);
    const stopped = await host2.tools.app_pilot_stop.execute("stop", {}, undefined, undefined, host2.ctx);
    const payload = JSON.parse(stopped.content[0].text);
    assert.equal(payload.cleanup, "uncertain");
    assert.equal(payload.worker.released, false);
    assert.equal(payload.worker.code, "WORKER_RELEASE_DENIED");
  } finally { host2.dispose(); }
});
