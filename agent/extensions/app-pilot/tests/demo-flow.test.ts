/**
 * Registered-tool acceptance for the observed failure path. Everything here is synthetic:
 * no helper process, provider connection, GUI, capture or native input is created.
 *
 * The cases assert the general invariants (bounded stage/code, no effect after refusal,
 * preserved report) rather than transcript wording or incident ids:
 *   - a launch refusal is bounded and creates no process;
 *   - an approved capture that fails at native startup reports the failing stage and keeps
 *     the sealed plan/receipt/refusal snapshot readable through app_pilot_report;
 *   - a retained undrained journal refuses the next attempt at journal admission;
 *   - passive status/report never start a helper.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { APP_PILOT_CONTRACT_VERSION, APP_PILOT_ADVERTISED_PLAN_ACTIONS } from "../contracts.ts";
import { createAppPilotExtensionForTest } from "../index.ts";
import { createNodeJournalNativePort, type JournalNativePort } from "../execution-journal.ts";
import { buildLaunchCatalogEntry } from "../launch-candidates.ts";
import { LAUNCH_NEXT_ACTIONS, launchRefusalFacts } from "../launch-flow.ts";
import { FakeNativeCaptureProcess } from "./sdk-native-fixture.ts";
import { projectUiObservation } from "../observation.ts";

const DIGEST = "b".repeat(64);
const SCOPE = Object.freeze({
  appId: "fixture",
  executable: "C:/Apps/fixture.exe",
  processId: 42,
  processStartTime: 1234,
  data: Object.freeze(["fixture-data"]),
  capturePolicy: Object.freeze({ windowHandle: "42", bounds: Object.freeze({ x: -10, y: 20, width: 100, height: 80, dpiX: 144, dpiY: 120 }), regions: Object.freeze([Object.freeze({ x: 0, y: 20, width: 1, height: 1 })]), coverage: "human-defined-app-regions" as const }),
  origins: Object.freeze(["https://fixture.test"]),
  operations: Object.freeze(["observe", "capture", "click"] as const),
  lifetimeMs: 60_000,
});

function win32JournalPort(): JournalNativePort {
  const base = createNodeJournalNativePort();
  return {
    ...base,
    kind: "win32" as const,
    description: Object.freeze({ ...base.description, writeThrough: true, noReplace: true, lockFilePersistent: true, ownerAclVerified: false }),
    async verifyOwnerAcl() { return Object.freeze({ verified: true, code: "OWNER_ONLY_DACL" }); },
  };
}

function capturePlanInput(appId = "fixture"): Record<string, unknown> {
  return {
    contractVersion: APP_PILOT_CONTRACT_VERSION,
    planId: "plan-fixture",
    revision: 1,
    target: { appId, targetId: appId, executableDigest: DIGEST, intent: "Observe the approved fixture window." },
    destination: { provider: "provider-a", model: "vision-a", origin: null },
    steps: [
      { stepId: "step-observe", targetIntent: "Read the fixture window.", expectedPostconditions: ["The approved fixture is observed"], actionCeiling: ["observe", "capture"], effectCeiling: ["capture"], timeCeilingMs: 30_000 },
    ],
    timeCeilingMs: 60_000,
  };
}

type SpawnCalls = { count: number };

/** A spawned worker that closes without an exit proof: ownership stays unproven and custody is held. */
function ambiguousChild() {
  const proc: any = new EventEmitter();
  // Keep the pid live (the test process) so the worker close cannot be proved and the
  // journal attempt remains held, matching an ambiguous spawn rather than a clean close.
  proc.pid = process.pid;
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => true;
  setTimeout(() => { proc.stdout.emit("close"); }, 5);
  return proc;
}

function setupExtension(options: Readonly<{ journal?: boolean; journalDir?: string; spawn?: (calls: SpawnCalls) => never; spawnChild?: () => any; launchCatalog?: any; launchProcess?: any; packagedDiscovery?: () => Promise<any>; launchPackaged?: any; model?: { provider: string; id: string; input: string[] }; vision?: any | false; attachProbe?: any; targetProbe?: any; uiInput?: (prompt: string) => string | Promise<string>; mode?: "off" | "beta"; enabled?: boolean }> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-demo-"));
  const settingsPaths = { global: path.join(root, "agent", "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  mkdirSync(path.dirname(settingsPaths.global), { recursive: true });
  mkdirSync(path.dirname(settingsPaths.project), { recursive: true });
  const vision = options.vision === undefined ? { endpoint: "https://broker.test/v1/chat/completions", provider: "provider-v", model: "vision-v" } : options.vision;
  const mode = options.mode ?? "beta";
  const appPilot = mode === "beta"
    ? { version: 4, enabled: options.enabled ?? true, mode, approval: "session", beta: { sessionMinutes: 15, sessionActions: 40 }, ...(vision ? { vision } : {}) }
    : { version: 4, enabled: options.enabled ?? true, mode, ...(vision ? { vision } : {}) };
  writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot } }));
  writeFileSync(settingsPaths.project, JSON.stringify({}));
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const spawns: SpawnCalls = { count: 0 };
  const ctx: any = {
    hasUI: true,
    cwd: "C:/project",
    model: options.model ?? { provider: "provider-a", id: "vision-a", input: ["text", "image"] },
    modelRegistry: { getApiKeyForProvider: async () => "test-auth" },
    signal: undefined,
    sessionManager: { getSessionId: () => "session-demo", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts: [] as any[], notices: [] as string[], async confirm(title: string, message: string) { this.prompts.push({ title, message }); return true; }, async select(_question: string, labels: string[]) { return labels[0]; }, notify(message: string) { this.notices.push(message); }, ...(options.uiInput ? { input: options.uiInput } : {}) },
  };
  const journalDirectory = options.journalDir ?? (options.journal ? path.join(root, "journal") : undefined);
  const spawnProcess = ((_executable: string, _args: string[]) => {
    spawns.count += 1;
    if (options.spawnChild) return options.spawnChild();
    if (options.spawn) options.spawn(spawns);
    throw new Error("fixture helper unavailable");
  }) as never;
  // A minimal MZ image so the native startup path reaches the injected spawn port
  // (production requires the real packaged helper here).
  const helperPath = path.join(root, "helper.exe");
  writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const extension = createAppPilotExtensionForTest({
    settingsPaths,
    helperPath,
    experimentalRoute: true,
    executableDigest: DIGEST,
    spawnProcess,
    humanUI: { hasUI: true, async confirm(prompt: any) { return ctx.ui.confirm(prompt.title, prompt.message); } },
    ...(journalDirectory ? { journalDirectory, journalNativePort: win32JournalPort() } : {}),
    ...(options.launchCatalog ? { launchCatalog: options.launchCatalog } : {}),
    ...(options.launchProcess ? { launchProcess: options.launchProcess } : {}),
    ...(options.packagedDiscovery ? { packagedDiscovery: options.packagedDiscovery } : {}),
    ...(options.launchPackaged ? { launchPackaged: options.launchPackaged } : {}),
    ...(options.attachProbe ? { attachProbe: options.attachProbe } : {}),
    ...(options.targetProbe ? { targetProbe: options.targetProbe } : {}),
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on() {}, appendEntry() {} } as never);
  return { root, tools, commands, ctx, spawns, dispose() { rmSync(root, { recursive: true, force: true }); } };
}

async function authorizeAndPlan(host: ReturnType<typeof setupExtension>, appId = "fixture", proposeCapture = true) {
  const scope = { ...SCOPE, appId, executable: `C:/Apps/${appId}.exe` };
  await host.commands["app-pilot"].handler(`authorize ${JSON.stringify(scope)}`, host.ctx);
  const sealed = await host.tools.app_pilot_plan.execute("seal", { plan: capturePlanInput(appId) }, undefined, undefined, host.ctx);
  assert.equal(sealed.details.code, "approved", "the plan is approved without a native effect");
  const started = await host.tools.app_pilot_step.execute("start", { action: "start", stepId: "step-observe" }, undefined, undefined, host.ctx);
  assert.equal(started.details.code, "running", "the approved step starts without a native effect");
  if (!proposeCapture) return;
  const proposed = await host.tools.app_pilot_propose.execute("propose", { effect: "capture", operation: "capture", stepId: "step-observe", exactAction: "capture:provider-a/vision-a" }, undefined, undefined, host.ctx);
  assert.equal(proposed.details.code, "EFFECT_PROPOSED", "the exact disclosure action is proposed before capture");
}

test("connect asks once, creates no helper, stop keeps the connection, disconnect restores settings", async () => {
  const host = setupExtension();
  try {
    const entry = buildLaunchCatalogEntry(
      { id: "notepad", displayName: "Notepad", executable: "C:\\Windows\\System32\\notepad.exe" },
      { fileDigest: DIGEST, publisher: "CN=Test Publisher", signer: "ABCDEF" },
      1,
    );
    const settingsPath = path.join(host.root, "agent", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    const prior = { ...settings.workflow.appPilot, launchCatalog: { version: 1, revision: 1, entries: [entry] } };
    settings.workflow.appPilot = prior;
    writeFileSync(settingsPath, JSON.stringify(settings));
    const prompts = host.ctx.ui.prompts.length;
    await host.commands["app-pilot"].handler("connect", host.ctx);
    assert.equal(host.ctx.ui.prompts.length, prompts + 1, "connect asks exactly once");
    assert.equal(host.spawns.count, 0, "connect starts no helper");
    assert.match(host.ctx.ui.notices.at(-1), /connected/u);
    await host.commands["app-pilot"].handler("stop", host.ctx);
    assert.match(host.ctx.ui.notices.at(-1), /connection remains/u);
    await host.commands["app-pilot"].handler("disconnect", host.ctx);
    assert.equal(host.spawns.count, 0, "disconnect starts no helper");
    assert.match(host.ctx.ui.notices.at(-1), /disconnected/u);
    const restored = JSON.parse(readFileSync(settingsPath, "utf8"));
    assert.deepEqual(restored.workflow.appPilot, prior, "disconnect restores the exact pre-connect section");
  } finally { host.dispose(); }
});

test("a launch refusal is bounded and creates no process", async () => {
  let created = 0;
  const packagedCalls: Record<string, number> = { running: 0, activate: 0, inspect: 0, windows: 0, stop: 0, proveStopped: 0 };
  const packaging = (method: keyof typeof packagedCalls) => async () => { packagedCalls[method]! += 1; assert.fail(`packaged port ${method} must not be called`); };
  const host = setupExtension({
    // Hermetic auto-resolution: the production discovery shape for an empty inventory.
    packagedDiscovery: async () => ({ candidates: [], truncated: false, rejected: 0, timedOut: false, status: "complete" as const }),
    launchPackaged: {
      running: packaging("running"),
      activate: packaging("activate"),
      inspect: packaging("inspect"),
      windows: packaging("windows"),
      stop: packaging("stop"),
      proveStopped: packaging("proveStopped"),
    },
    launchProcess: {
      async create() { created += 1; throw new Error("must not create"); },
      async inspect() { return undefined; },
      async windows() { return Object.freeze([]); },
      async stop() {},
      async proveStopped() { return true; },
    },
  });
  try {
    const result = await host.tools.app_pilot_launch.execute("launch", { app: "Notepad" }, undefined, undefined, host.ctx);
    assert.equal(result.details.status, "blocked");
    assert.equal(result.details.code, "LAUNCH_ENTRY_UNKNOWN");
    assert.match(result.content[0].text, /no installed app matches|select_target/u);
    const facts = launchRefusalFacts("LAUNCH_ENTRY_UNKNOWN", "not-created");
    assert.ok(facts);
    assert.equal(result.details.stage, facts.stage, "a configuration refusal is preflight; no helper stage ran");
    assert.equal(result.details.stage, "preflight");
    assert.ok(Object.values(LAUNCH_NEXT_ACTIONS).includes(result.details.nextAction), "the tool next action is a value of the closed table");
    assert.equal(result.details.nextAction, facts.nextAction);
    assert.doesNotMatch(result.content[0].text, /pid\s*\d+/iu, "the refusal text names no process id");
    assert.doesNotMatch(JSON.stringify(result.details), /\d{17,20}/u, "the refusal details carry no start ticks");
    assert.equal(created, 0, "no process port call is made");
    assert.equal(packagedCalls.running, 0, "no packaged running probe");
    assert.equal(packagedCalls.activate, 0, "no packaged activation");
    assert.equal(packagedCalls.inspect, 0, "no packaged inspection");
    assert.equal(packagedCalls.windows, 0, "no packaged window probe");
    assert.equal(packagedCalls.stop, 0, "no packaged stop");
    assert.equal(packagedCalls.proveStopped, 0, "no packaged stop proof");
  } finally { host.dispose(); }
});

test("a created launch with no window names the target after a proved stop and the no-retry inspection when cleanup is uncertain", async () => {
  const family = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
  const aumid = `${family}!App`;
  const fullName = "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe";
  const catalogEntry = buildLaunchCatalogEntry(
    { id: "notepad", entryId: "notepad", appId: "notepad", displayName: "Notepad", identityKind: "packaged", packageFamily: family, applicationUserModelId: aumid },
    { packageFullName: fullName, packageFamily: family, applicationUserModelId: aumid, packagePublisher: "CN=Microsoft", packageIdentityDigest: "a".repeat(64), publisher: "CN=Microsoft", signer: "ABCDEF" },
    1,
  );
  const catalog = { version: 2, revision: 1, entries: [catalogEntry], digest: "c".repeat(64) };
  const ticks = "638000000000000000";
  for (const proved of [true, false]) {
    let stops = 0;
    const launchPackaged = {
      async running() { return undefined; },
      async activate() { return { processId: 4242, processStartUtcTicks: ticks }; },
      async inspect() { return { processId: 4242, processStartUtcTicks: ticks, packageFullName: fullName, packageFamily: family, packagePublisher: "CN=Microsoft", authenticode: { valid: true, publisher: "CN=Microsoft", signer: "ABCDEF" }, sessionId: "console", contained: true, elevated: false }; },
      async windows() { return []; },
      async stop() { stops += 1; },
      async proveStopped() { return proved; },
    };
    const host = setupExtension({ launchCatalog: catalog, launchPackaged });
    try {
      const result = await host.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
      assert.equal(result.details.status, "blocked");
      assert.equal(result.details.code, "LAUNCH_WINDOW_NOT_FOUND");
      const delivery = proved ? "created-and-stopped" : "created-cleanup-uncertain";
      assert.equal(result.details.launchDelivery, delivery);
      const facts = launchRefusalFacts("LAUNCH_WINDOW_NOT_FOUND", delivery);
      assert.ok(facts);
      assert.equal(result.details.stage, facts.stage);
      assert.ok(Object.values(LAUNCH_NEXT_ACTIONS).includes(result.details.nextAction));
      assert.equal(result.details.nextAction, facts.nextAction);
      const text = result.content[0].text;
      if (proved) {
        assert.match(text, /app_pilot_select_target/u);
        assert.match(text, /Do not relaunch/u);
      } else {
        assert.match(text, /Do not retry launch/u);
        assert.match(text, /Inspect app_pilot_report/u);
      }
      assert.doesNotMatch(text, /pid\s*\d+/iu, "the refusal text names no process id");
      assert.doesNotMatch(text, /\d{17,20}/u, "the refusal text carries no start ticks");
      assert.equal(stops, 1);
    } finally { host.dispose(); }
  }
});

test("a failed native capture reports the bounded stage and preserves the sealed plan for app_pilot_report", async () => {
  const host = setupExtension();
  try {
    await authorizeAndPlan(host);
    const before = host.spawns.count;
    const capture = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    assert.equal(capture.details.status, "blocked");
    assert.equal(capture.details.code, "HELPER_START_FAILED");
    assert.equal(capture.details.stage, "worker-spawn", "the bounded stage names the startup boundary that failed");
    assert.equal(capture.details.startupOwnership, "no-spawn");
    assert.equal(capture.details.retryable, true);
    assert.equal(host.spawns.count, before + 1, "exactly one owned spawn attempt");

    const report = await host.tools.app_pilot_report.execute("report", {}, undefined, undefined, host.ctx);
    const payload = JSON.parse(report.content[0].text);
    assert.ok(payload.report, "the plan snapshot survives the failed capture");
    assert.equal(payload.report.plan.planId, "plan-fixture");
    assert.equal(payload.report.plan.activeStepId, "step-observe");
    assert.equal(payload.diagnostics.beta.lastRefusal, "HELPER_START_FAILED");
    assert.equal(payload.diagnostics.beta.lastRefusalStage, "worker-spawn");
    assert.equal(payload.diagnostics.beta.lastStartupOwnership, "no-spawn");
    assert.equal(payload.diagnostics.beta.startupOwnershipUncertain, false, "a proved no-spawn failure has no orphan to clean up");
    assert.equal(payload.diagnostics.cleanup.state, "pending", "the fresh retry lifecycle has no running attempt yet");
    assert.match(report.content[0].text, /HELPER_START_FAILED/);
  } finally { host.dispose(); }
});

function closedStartChild() {
  const proc: any = new EventEmitter();
  proc.pid = 5001; proc.stdin = new PassThrough(); proc.stdout = new PassThrough(); proc.stderr = new PassThrough();
  proc.kill = () => { proc.emit("exit", 0); return true; };
  setTimeout(() => proc.stdout.end(), 5);
  return proc;
}

test("a proved closed helper-start failure keeps the grant/plan and retries", async () => {
  let spawns = 0;
  const host = setupExtension({ spawnChild: () => { spawns += 1; return spawns === 1 ? closedStartChild() : new FakeNativeCaptureProcess(); } });
  try {
    await authorizeAndPlan(host, "fixture", false);
    const first = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(first.details.status, "blocked", first.content[0].text);
    assert.equal(first.details.startupOwnership, "closed");
    assert.equal(first.details.retryable, true);
    assert.match(first.content[0].text, /unchanged|retry/i);
    const report = await host.tools.app_pilot_report.execute("report", {}, undefined, undefined, host.ctx);
    const payload = JSON.parse(report.content[0].text);
    assert.ok(payload.report?.plan, "the approved plan survives a proved pre-dispatch startup failure");
    assert.equal(payload.report.plan.activeStepId, "step-observe");
    const second = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(second.details.status, "ok", second.content[0].text);
    assert.equal(spawns, 2, "the retry uses a fresh lifecycle/worker");
  } finally { host.dispose(); }
});

test("a passive status/report after a failed capture starts no further helper", async () => {
  const host = setupExtension();
  try {
    await authorizeAndPlan(host);
    await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    const spawnsAfterCapture = host.spawns.count;
    await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    await host.tools.app_pilot_report.execute("report", {}, undefined, undefined, host.ctx);
    assert.equal(host.spawns.count, spawnsAfterCapture, "passive diagnostics never start a helper");
  } finally { host.dispose(); }
});

test("a proved no-spawn startup failure drains custody so the next attempt may start", async () => {
  const shared = mkdtempSync(path.join(os.tmpdir(), "app-pilot-demo-nospawn-"));
  const first = setupExtension({ journal: true, journalDir: shared });
  try {
    await authorizeAndPlan(first);
    const firstCapture = await first.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, first.ctx);
    assert.equal(firstCapture.details.stage, "worker-spawn");
    assert.equal(firstCapture.details.status, "blocked");
    assert.equal(firstCapture.details.code, "HELPER_START_FAILED");
  } finally { first.dispose(); }

  const second = setupExtension({ journal: true, journalDir: shared });
  try {
    await authorizeAndPlan(second);
    const before = second.spawns.count;
    const secondCapture = await second.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, second.ctx);
    assert.equal(secondCapture.details.stage, "worker-spawn", "a proved no-spawn failure does not retain custody");
    assert.equal(secondCapture.details.status, "blocked");
    assert.equal(secondCapture.details.code, "HELPER_START_FAILED");
    assert.equal(second.spawns.count, before + 1, "the next admitted attempt reaches the spawn boundary");
  } finally { second.dispose(); rmSync(shared, { recursive: true, force: true }); }
});

test("a held journal blocks both app-shaped observe paths before any worker", async () => {
  const shared = mkdtempSync(path.join(os.tmpdir(), "app-pilot-demo-observe-held-"));
  const first = setupExtension({ journal: true, journalDir: shared, spawnChild: ambiguousChild });
  try {
    await authorizeAndPlan(first);
    const firstCapture = await first.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, first.ctx);
    assert.equal(firstCapture.details.code, "CAPTURE_BLOCKED");
    assert.equal(firstCapture.details.stage, "handshake");
  } finally { first.dispose(); }

  // The 2026-12-10 incident shape: both apps opened/attached, the plan was approved,
  // and the first non-pixel observe was refused before the worker. This test uses only
  // synthetic targets and never copies window text or pixels.
  const assertHeld = async (appId: string) => {
    const host = setupExtension({ journal: true, journalDir: shared });
    try {
      await authorizeAndPlan(host, appId, false);
      const proposed = await host.tools.app_pilot_propose.execute("propose", { effect: "capture", operation: "observe", stepId: "step-observe" }, undefined, undefined, host.ctx);
      assert.equal(proposed.details.code, "EFFECT_PROPOSED");
      const before = host.spawns.count;
      const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
      assert.equal(observed.details.status, "blocked");
      assert.equal(observed.details.code, "JOURNAL_CUSTODY_HELD");
      assert.equal(observed.details.stage, "journal-admission");
      assert.equal(host.spawns.count, before, "no worker is spawned while custody is held");
      const report = await host.tools.app_pilot_report.execute("report", {}, undefined, undefined, host.ctx);
      const payload = JSON.parse(report.content[0].text);
      assert.equal(payload.report.plan.planId, "plan-fixture");
      assert.equal(payload.report.outcome, "blocked:JOURNAL_CUSTODY_HELD", "the report keeps the real refusal, not a generic stopped outcome");
      assert.equal(payload.diagnostics.cooldown.active, false, "a pre-dispatch refusal starts no replay cooldown");
      assert.equal(payload.diagnostics.beta.lastRefusal, "JOURNAL_CUSTODY_HELD");
    } finally { host.dispose(); }
  };
  try {
    await assertHeld("fixture");
    await assertHeld("fixture-b");
  } finally { rmSync(shared, { recursive: true, force: true }); }
});
test("a retained undrained journal refuses the next attempt at journal admission", async () => {
  const shared = mkdtempSync(path.join(os.tmpdir(), "app-pilot-demo-journal-"));
  const first = setupExtension({ journal: true, journalDir: shared, spawnChild: ambiguousChild });
  try {
    await authorizeAndPlan(first);
    const firstCapture = await first.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, first.ctx);
    assert.equal(firstCapture.details.code, "CAPTURE_BLOCKED");
    assert.equal(firstCapture.details.stage, "handshake", "the spawned worker never completed its handshake");
    assert.equal(firstCapture.details.status, "unavailable");
  } finally { first.dispose(); }

  // A new extension over the same journal root: admission must refuse at the barrier
  // instead of spawning another worker or silently acknowledging the old attempt.
  const second = setupExtension({ journal: true, journalDir: shared });
  try {
    await authorizeAndPlan(second);
    const before = second.spawns.count;
    const secondCapture = await second.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, second.ctx);
    // A pre-spawn admission refusal is a known, bounded refusal: it names the journal code
    // and stage instead of being flattened into an uncertain delivery/cooldown.
    assert.equal(secondCapture.details.status, "blocked");
    assert.equal(secondCapture.details.code, "JOURNAL_CUSTODY_HELD");
    assert.equal(secondCapture.details.stage, "journal-admission", "the unproved custody is reported before any spawn");
    assert.equal(second.spawns.count, before, "no worker is spawned while custody is held");
    const report = await second.tools.app_pilot_report.execute("report", {}, undefined, undefined, second.ctx);
    const payload = JSON.parse(report.content[0].text);
    assert.ok(payload.report, "the second attempt keeps its own plan snapshot");
    assert.equal(payload.diagnostics.beta.lastRefusal, "JOURNAL_CUSTODY_HELD", "the real admission result is what the operator sees");
  } finally { second.dispose(); rmSync(shared, { recursive: true, force: true }); }
});

test("a capture proposal derives the host canonical disclosure action", async () => {
  const host = setupExtension();
  try {
    await host.commands["app-pilot"].handler(`authorize ${JSON.stringify(SCOPE)}`, host.ctx);
    await host.tools.app_pilot_plan.execute("seal", { plan: capturePlanInput() }, undefined, undefined, host.ctx);
    await host.tools.app_pilot_step.execute("start", { action: "start", stepId: "step-observe" }, undefined, undefined, host.ctx);

    // The model supplies no exactAction: the host derives it from the plan destination.
    const proposed = await host.tools.app_pilot_propose.execute("propose", { effect: "capture", operation: "capture", stepId: "step-observe" }, undefined, undefined, host.ctx);
    assert.equal(proposed.details.code, "EFFECT_PROPOSED");
    const receipt = JSON.parse(proposed.content[0].text).receipt;
    assert.equal(receipt.exactAction, "capture:provider-a/vision-a");

    // A model-supplied value that differs is refused and never changes the destination.
    const wrong = await host.tools.app_pilot_propose.execute("propose", { effect: "capture", operation: "capture", stepId: "step-observe", exactAction: "capture:other/model" }, undefined, undefined, host.ctx);
    assert.equal(wrong.details.code, "APPROVAL_ACTION_MISMATCH");
    assert.match(wrong.content[0].text, /capture:provider-a\/vision-a/);
  } finally { host.dispose(); }
});

test("a capture-only step refuses app_pilot_observe before any admission", async () => {
  const host = setupExtension();
  try {
    await host.commands["app-pilot"].handler(`authorize ${JSON.stringify(SCOPE)}`, host.ctx);
    const captureOnly = { ...capturePlanInput(), steps: [{ stepId: "step-observe", targetIntent: "Read the fixture window.", expectedPostconditions: ["The approved fixture is captured"], actionCeiling: ["capture"], effectCeiling: ["capture"], timeCeilingMs: 30_000 }] };
    await host.tools.app_pilot_plan.execute("seal", { plan: captureOnly }, undefined, undefined, host.ctx);
    await host.tools.app_pilot_step.execute("start", { action: "start", stepId: "step-observe" }, undefined, undefined, host.ctx);
    const before = host.spawns.count;
    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.code, "OPERATION_OUTSIDE_STEP");
    assert.equal(observed.details.status, "blocked");
    assert.match(observed.content[0].text, /app_pilot_capture|revised plan/);
    assert.equal(host.spawns.count, before, "no helper or desktop access precedes the refusal");
  } finally { host.dispose(); }
});

function attachRecord(name = "fixture") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "app-pilot-demo-attach-"));
  const executable = path.join(dir, `${name}.exe`);
  writeFileSync(executable, "MZ attach fixture");
  const digest = createHash("sha256").update("MZ attach fixture").digest("hex");
  return { dir, digest, record: { processId: 4242, processStartTime: "639323863735457172", processStartIso: new Date("2026-12-09T04:12:53.545Z").toISOString(), executable, elevated: false, windows: [{ windowHandle: "77", x: 0, y: 0, width: 100, height: 80, dpiX: 96, dpiY: 96 }] } };
}

test("connected target selection and planning create no prompt after connect", async () => {
  const f = attachRecord();
  const host = setupExtension({ attachProbe: async () => [f.record], targetProbe: async () => [f.record] });
  try {
    const entry = buildLaunchCatalogEntry({ id: "fixture", displayName: "fixture", executable: f.record.executable }, { fileDigest: f.digest, publisher: "CN=Test Publisher", signer: "ABCDEF" }, 1);
    const settingsPath = path.join(host.root, "agent", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    settings.workflow.appPilot.launchCatalog = { version: 1, revision: 1, entries: [entry] };
    writeFileSync(settingsPath, JSON.stringify(settings));
    await host.commands["app-pilot"].handler("connect", host.ctx);
    assert.match(host.ctx.ui.notices.at(-1), /connected/u, host.ctx.ui.notices.at(-1));
    const afterConnect = host.ctx.ui.prompts.length;
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "fixture" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    assert.equal(host.ctx.ui.prompts.length, afterConnect, "select after connect asks nothing");
    const plan = { ...capturePlanInput("fixture"), target: { appId: "fixture", targetId: "fixture", executableDigest: DIGEST, intent: "Observe fixture" } };
    const sealed = await host.tools.app_pilot_plan.execute("seal", { plan }, undefined, undefined, host.ctx);
    assert.equal(sealed.details.code, "approved");
    assert.equal(host.ctx.ui.prompts.length, afterConnect, "plan after connect asks nothing");
    const started = await host.tools.app_pilot_step.execute("start", { action: "start", stepId: "step-observe" }, undefined, undefined, host.ctx);
    assert.equal(started.details.code, "running");
    const proposed = await host.tools.app_pilot_propose.execute("propose", { effect: "capture", operation: "capture", stepId: "step-observe", exactAction: "capture:provider-a/vision-a" }, undefined, undefined, host.ctx);
    assert.equal(proposed.details.code, "EFFECT_PROPOSED");
    assert.equal(host.ctx.ui.prompts.length, afterConnect, "capture proposal after connect asks nothing");
    const report = await host.tools.app_pilot_report.execute("report", {}, undefined, undefined, host.ctx);
    const summary = JSON.parse(report.content[0].text);
    assert.equal(summary.session.state, "connected");
    assert.equal(summary.session.apps[0].id, "fixture");
    assert.equal(JSON.stringify(summary).includes(f.record.executable), false, "session summary omits executable paths");
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("a text-only broker-off profile can select/attach a window without a vision gate", async () => {
  const f = attachRecord();
  const host = setupExtension({ model: { provider: "provider-a", id: "text-a", input: ["text"] }, vision: false, attachProbe: async () => [f.record], targetProbe: async () => [f.record] });
  try {
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "fixture" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok");
    assert.equal(selected.details.appId, "fixture");
    assert.equal(host.ctx.ui.prompts.length, 1, "the exact human target grant is requested once");
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("app_pilot_observe uses the signed non-pixel discovery path on a broker-off profile", async () => {
  const fake = new FakeNativeCaptureProcess();
  const f = attachRecord();
  const host = setupExtension({ model: { provider: "provider-a", id: "text-a", input: ["text"] }, vision: false, attachProbe: async () => [f.record], targetProbe: async () => [f.record], spawnChild: () => fake });
  try {
    // A broker-off text-only profile can attach, then plan/observe; the legacy raw
    // /app-pilot authorize command keeps its image-model gate and is not this path.
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "fixture" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok");
    await host.tools.app_pilot_plan.execute("seal", { plan: capturePlanInput() }, undefined, undefined, host.ctx);
    await host.tools.app_pilot_step.execute("start", { action: "start", stepId: "step-observe" }, undefined, undefined, host.ctx);
    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok");
    assert.equal(observed.details.code, undefined);
    assert.equal(observed.details.observation.coverage, "non-text-uia");
    assert.deepEqual(observed.details.observation.nodes, [], "no names, titles or element references are projected");
    assert.doesNotMatch(observed.content[0].text, /png|screenshot bytes|captureId/i);
    assert.equal(fake.admissions.length, 1);
    assert.equal(fake.admissions[0].purpose, "discovery", "observe sends the signed discovery purpose only");
    assert.equal(fake.admissions[0].operation, "observe");
    assert.equal(fake.requests.filter((request) => request.operation === "grant-admission").length, 1);

    // Capture and describe keep their separate gates in the same broker-off profile.
    const capture = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    assert.equal(capture.details.code, "VISION_MODEL_TEXT_ONLY");
    assert.match(capture.content[0].text, /does not advertise image input|semantic UIA observe\/actions remain available/);
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("a pending human confirmation that loses its runtime never returns EFFECT_PROPOSED", async () => {
  const host = setupExtension({ mode: "off" });
  try {
    await host.commands["app-pilot"].handler(`authorize ${JSON.stringify(SCOPE)}`, host.ctx);
    const sealed = await host.tools.app_pilot_plan.execute("seal", { plan: capturePlanInput() }, undefined, undefined, host.ctx);
    assert.equal(sealed.details.code, "approved");
    const started = await host.tools.app_pilot_step.execute("start", { action: "start", stepId: "step-observe" }, undefined, undefined, host.ctx);
    assert.equal(started.details.code, "running");
    const original = host.ctx.ui.confirm.bind(host.ctx.ui);
    let stopped = false;
    host.ctx.ui.confirm = async (title: string, message: string) => {
      if (!stopped && message.includes("one-use disclosure confirmation")) {
        stopped = true;
        await host.tools.app_pilot_stop.execute("stop", {}, undefined, undefined, host.ctx);
      }
      return original(title, message);
    };
    const proposed = await host.tools.app_pilot_propose.execute("propose", { effect: "capture", operation: "capture", stepId: "step-observe" }, undefined, undefined, host.ctx);
    assert.equal(stopped, true, "the confirmation prompt was actually displayed");
    assert.notEqual(proposed.details.code, "EFFECT_PROPOSED", "a proposal must not be presented as live after the runtime/grant was lost");
    assert.match(proposed.details.code, /^(?:TARGET_APPROVAL_STALE|STALE_RUNTIME_IDENTITY|HUMAN_APPROVAL_DENIED|HUMAN_APPROVAL_UNAVAILABLE|APPROVAL_STALE)$/u);
    assert.match(proposed.content[0].text, /refused \[/u);
  } finally { host.dispose(); }
});

test("stop reports runtime cleanup and journal read state separately instead of assuming a clean task", async () => {
  const host = setupExtension({ mode: "off" });
  try {
    await host.commands["app-pilot"].handler(`authorize ${JSON.stringify(SCOPE)}`, host.ctx);
    const stopped = await host.tools.app_pilot_stop.execute("stop", {}, undefined, undefined, host.ctx);
    assert.equal(stopped.details.code, "STOPPED");
    const payload = JSON.parse(stopped.content[0].text);
    assert.ok(["clean", "pending", "uncertain"].includes(payload.cleanup));
    assert.ok(payload.runtime, "runtime lifecycle facts are reported separately");
    assert.ok(payload.journalRead, "journal status read is reported explicitly, including skipped/unavailable states");
    assert.ok(["read", "skipped", "unavailable", "busy", "timeout", "acl"].includes(payload.journalRead.status));
  } finally { host.dispose(); }
});

test("planless input is not blocked by PLAN_REQUIRED and a planless proposal is refused", async () => {
  const host = setupExtension();
  try {
    await host.commands["app-pilot"].handler(`authorize ${JSON.stringify(SCOPE)}`, host.ctx);
    const proposed = await host.tools.app_pilot_propose.execute("propose", { effect: "capture", operation: "observe" }, undefined, undefined, host.ctx);
    assert.equal(proposed.details.code, "PLAN_NOT_REQUIRED");
    const input = await host.tools.app_pilot_input.execute("input", { action: "click", x: 1, y: 1 }, undefined, undefined, host.ctx);
    assert.equal(input.details.status, "blocked");
    assert.equal(input.details.code, "REFRESH_REQUIRED");
    assert.notEqual(input.details.code, "PLAN_REQUIRED", "a live grant no longer demands an AppPilot sealed plan");
  } finally { host.dispose(); }
});

test("a truncated UIA snapshot yields a partial view and keeps capture strict", async () => {
  const fake = new FakeNativeCaptureProcess();
  fake.truncatedDiscovery = true;
  const host = setupExtension({ spawnChild: () => fake });
  try {
    await authorizeAndPlan(host, "fixture", false);
    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.equal(observed.details.complete, false);
    assert.equal(observed.details.observation.truncated, true);
    assert.equal(typeof observed.details.viewId, "string");
    assert.match(observed.content[0].text, /truncated=true/);
    assert.equal(fake.admissions[0].purpose, "discovery");
  } finally { host.dispose(); }
});

test("observe is approval-only and cannot authorize the capture operation", async () => {
  const host = setupExtension();
  try {
    await host.commands["app-pilot"].handler(`authorize ${JSON.stringify(SCOPE)}`, host.ctx);
    await host.tools.app_pilot_plan.execute("seal", { plan: capturePlanInput() }, undefined, undefined, host.ctx);
    await host.tools.app_pilot_step.execute("start", { action: "start", stepId: "step-observe" }, undefined, undefined, host.ctx);
    const proposed = await host.tools.app_pilot_propose.execute("propose", { effect: "capture", operation: "observe", stepId: "step-observe" }, undefined, undefined, host.ctx);
    assert.equal(proposed.details.code, "EFFECT_PROPOSED");
    const before = host.spawns.count;
    const capture = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    assert.equal(capture.details.code, "APPROVAL_REQUIRED");
    assert.match(capture.content[0].text, /one-use disclosure approval is required/);
    assert.equal(host.spawns.count, before, "no dispatch occurs on an operation mismatch");
  } finally { host.dispose(); }
});

test("the non-text UIA projector never copies names, titles, values, paths or extra fields", () => {
  const discovery = {
    observation: {
      window: {
        identity: { processId: 42, processStartUtcTicks: "1", windowHandle: "7", app: { kind: "win32", canonicalId: "C:/SECRET/PATH/APP.EXE", verified: true } },
        title: "SECRET TITLE",
        visible: true, minimized: false, foreground: true, cloaked: false,
        bounds: { x: 0, y: 0, width: 100, height: 80 },
        monitor: { device: "\\\\.\\DISPLAY-SECRET", bounds: { x: 0, y: 0, width: 100, height: 80 }, dpiX: 96, dpiY: 96 },
        extra: "SECRET EXTRA",
      },
      nodes: [
        { depth: 1, controlType: "Edit", name: "SECRET NAME", isPassword: true, isOffscreen: false, bounds: { x: 1, y: 1, width: 10, height: 10 }, value: "SECRET VALUE", path: "C:/SECRET" },
        { depth: 2, controlType: "Button<script>", name: "SECRET BUTTON", isPassword: false, isOffscreen: false },
        { depth: 1, controlType: "Button", name: "SECRET OUTSIDE", isPassword: false, isOffscreen: false, bounds: { x: 5000, y: 5000, width: 1, height: 1 } },
      ],
      truncated: false,
      blockedReason: null,
    },
    target: { windowHandle: "7" },
  };
  const projected = projectUiObservation(discovery);
  assert.ok(projected);
  assert.equal(projected!.nodes.length, 1, "the injectable control type and out-of-scope node are dropped");
  assert.deepEqual(Object.keys(projected!.window).sort(), ["bounds", "cloaked", "dpiX", "dpiY", "foreground", "minimized", "visible"]);
  assert.deepEqual(Object.keys(projected!.nodes[0]!).sort(), ["bounds", "controlType", "depth", "offscreen", "password"]);
  const text = JSON.stringify(projected);
  for (const secret of ["SECRET TITLE", "SECRET NAME", "SECRET VALUE", "SECRET BUTTON", "SECRET EXTRA", "SECRET OUTSIDE", "C:/SECRET", "DISPLAY-SECRET"]) {
    assert.equal(text.includes(secret), false, `the projection leaked ${secret}`);
  }
});

test("the registered simple plan schema advertises only the sealed-plan action vocabulary", async () => {
  const host = setupExtension();
  try {
    const parameters = host.tools.app_pilot_plan.parameters as any;
    const simple = parameters.properties.plan.anyOf[0];
    const actionUnion = simple.properties.steps.items.properties.actions.items;
    const literals: string[] = (actionUnion.anyOf ?? []).map((entry: any) => String(entry.const));
    assert.deepEqual(literals, [...APP_PILOT_ADVERTISED_PLAN_ACTIONS], "the advertised vocabulary is derived from APP_PILOT_ADVERTISED_PLAN_ACTIONS");
    assert.equal(JSON.stringify(literals).includes("describe"), false, "app_pilot_describe is a separate tool, never a plan action");
    await host.commands["app-pilot"].handler(`authorize ${JSON.stringify(SCOPE)}`, host.ctx);
    // A full-plan ceiling outside the vocabulary is still refused by the sealed contract.
    const plan = { ...capturePlanInput(), steps: [{ stepId: "s1", targetIntent: "x", expectedPostconditions: ["y"], actionCeiling: ["describe"], effectCeiling: ["capture"], timeCeilingMs: 1000 }] };
    const sealed: any = await host.tools.app_pilot_plan.execute("seal", { plan }, undefined, undefined, host.ctx);
    assert.equal(sealed.details.code, "PLAN_ACTION_INVALID");
    assert.match(sealed.content[0].text, /outside the bounded plan vocabulary/);
  } finally { host.dispose(); }
});

test("journal abandon acknowledges a retained hold in mode beta and clears admission", async () => {
  const shared = mkdtempSync(path.join(os.tmpdir(), "app-pilot-demo-journal-abandon-"));
  const first = setupExtension({ journal: true, journalDir: shared, spawnChild: ambiguousChild });
  try {
    await authorizeAndPlan(first);
    const held = await first.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, first.ctx);
    assert.equal(held.details.code, "CAPTURE_BLOCKED");
  } finally { first.dispose(); }
  const second = setupExtension({ journal: true, journalDir: shared, uiInput: async (prompt: string) => prompt.replace(/^Type exactly: /u, "") });
  try {
    await second.commands["app-pilot"].handler("journal abandon latest", second.ctx);
    assert.match(second.ctx.ui.notices.at(-1), /Custody abandoned as an unknown outcome/u);
    await second.commands["app-pilot"].handler("journal", second.ctx);
    const payload = JSON.parse(second.ctx.ui.notices.at(-1));
    assert.equal(payload.store.admission.blocked, false, "the acknowledged attempt is no longer an admission barrier");
  } finally { second.dispose(); rmSync(shared, { recursive: true, force: true }); }
});

test("journal abandon works with mode off through the command parser", async () => {
  const shared = mkdtempSync(path.join(os.tmpdir(), "app-pilot-demo-journal-off-"));
  const first = setupExtension({ journal: true, journalDir: shared, spawnChild: ambiguousChild });
  try {
    await authorizeAndPlan(first);
    const held = await first.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, first.ctx);
    assert.equal(held.details.code, "CAPTURE_BLOCKED");
  } finally { first.dispose(); }
  const second = setupExtension({ journal: true, journalDir: shared, mode: "off", enabled: false, uiInput: async (prompt: string) => `  ${prompt.replace(/^Type exactly: /u, "")}  ` });
  try {
    await second.commands["app-pilot"].handler("journal abandon latest", second.ctx);
    assert.match(second.ctx.ui.notices.at(-1), /Custody abandoned as an unknown outcome/u);
    await second.commands["app-pilot"].handler("journal", second.ctx);
    const payload = JSON.parse(second.ctx.ui.notices.at(-1));
    assert.equal(payload.store.admission.blocked, false);
    const status = await second.tools.app_pilot_status.execute("status", {}, undefined, undefined, second.ctx);
    const statusPayload = JSON.parse(status.content[0].text);
    assert.match(statusPayload.nextAction, /enable AppPilot/u, "custody no longer blocks; the disabled profile is reported")
  } finally { second.dispose(); rmSync(shared, { recursive: true, force: true }); }
});

test("journal recovery lists a hold but never clears it without the typed confirmation", async () => {
  const shared = mkdtempSync(path.join(os.tmpdir(), "app-pilot-demo-journal-noauto-"));
  const first = setupExtension({ journal: true, journalDir: shared, spawnChild: ambiguousChild });
  try {
    await authorizeAndPlan(first);
    await first.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, first.ctx);
  } finally { first.dispose(); }
  const second = setupExtension({ journal: true, journalDir: shared, uiInput: async () => "WRONG" });
  try {
    await second.commands["app-pilot"].handler("journal recover", second.ctx);
    const listed = JSON.parse(second.ctx.ui.notices.at(-1));
    assert.ok(listed.holds.length >= 1);
    assert.equal(listed.holds[0].state, "blocking");
    assert.equal(listed.holds[0].blocking, true);
    assert.match(String(listed.holds[0].abandonCommand), /^\/app-pilot journal abandon /u);
    await second.commands["app-pilot"].handler("journal abandon latest", second.ctx);
    assert.match(second.ctx.ui.notices.at(-1), /cancelled; the typed phrase did not match/u);
    await second.commands["app-pilot"].handler("journal", second.ctx);
    const payload = JSON.parse(second.ctx.ui.notices.at(-1));
    assert.equal(payload.store.admission.blocked, true, "recovery never clears a hold automatically");
  } finally { second.dispose(); rmSync(shared, { recursive: true, force: true }); }
});

test("the recovery journal status reports effectsAllowed false while AppPilot is disabled", async () => {
  const host = setupExtension({ journal: true, mode: "off", enabled: false });
  try {
    await host.commands["app-pilot"].handler("journal", host.ctx);
    const payload = JSON.parse(host.ctx.ui.notices.at(-1));
    assert.equal(payload.store.effectsAllowed, false);
    assert.equal(payload.store.admission.blocked, false);
  } finally { host.dispose(); }
});

test("the operator journal command inspects the store without any live runtime", async () => {
  const shared = mkdtempSync(path.join(os.tmpdir(), "app-pilot-demo-journal-admin-"));
  const host = setupExtension({ journal: true, journalDir: shared });
  try {
    await host.commands["app-pilot"].handler("journal", host.ctx);
    assert.equal(host.ctx.ui.notices.length, 1);
    const payload = JSON.parse(host.ctx.ui.notices[0]);
    assert.equal(payload.store.custody, "clear");
    assert.equal(payload.status, null, "the operator command starts no runtime");

    // A mistyped acknowledgement is refused before any marker is written.
    await host.commands["app-pilot"].handler("journal acknowledge r-deadbeef a-cafebabe WRONG PHRASE", host.ctx);
    assert.match(host.ctx.ui.notices[1], /refused \(JOURNAL_INVALID_RECORD\)/);
  } finally { host.dispose(); rmSync(shared, { recursive: true, force: true }); }
});
