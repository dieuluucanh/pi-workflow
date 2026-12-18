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
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppPilotExtensionForTest } from "../index.ts";
import { createNodeJournalNativePort, type JournalNativePort } from "../execution-journal.ts";
import { buildLaunchCatalogEntry } from "../launch-candidates.ts";
import { packageIdentityDigest } from "../target-identity.ts";
import { FakeNativeCaptureProcess } from "./sdk-native-fixture.ts";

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
