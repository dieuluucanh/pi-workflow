/**
 * Row 3 (testable standalone + Workflow): the missing standalone surfaces around the
 * effect/approval path. Everything here is synthetic: no helper process, provider
 * connection, GUI, capture or native input is created, and nothing is released.
 *
 * Covered:
 *   - `app_pilot_plan approve:false` -> APPROVAL_REQUIRED, plus the approve/resume path
 *     for an already sealed plan (no re-seal, no second plan approval replay);
 *   - `app_pilot_propose` forwards the canonical `exactAction` only (the service compares it);
 *   - `/app-pilot authorize` applies the image-model/API-key gate to capture/observe only;
 *   - `app_pilot_apps` authoring fields (processStartTime/data/origins/capturePolicy bounds);
 *   - passive diagnostics journal port/qualification state.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { APP_PILOT_CONTRACT_VERSION } from "../contracts.ts";
import { createAppPilotExtensionForTest, resolveClickPoint } from "../index.ts";
import { AppPilotExecutionJournal, createNodeJournalNativePort, type JournalNativePort } from "../execution-journal.ts";
import { AppPilotSessionRuntime } from "../runtime.ts";
import { AppPilotStandaloneTaskService, canonicalEffectAction, type AppPilotStandaloneHostFacts } from "../standalone-task.ts";
import { canonicalWindowsInputPayload } from "../windows-backend.ts";
import { buildLaunchCatalogEntry, resolveLaunchCandidates, type LaunchCandidate, type LaunchFileIdentity, type PackagedDiscoveryResult } from "../launch-candidates.ts";
import { startupRefusalGuidance } from "../protocol.ts";
import { LaunchCreateUncertain } from "../launch-flow.ts";
import { resolveAppPilotLaunchCatalog } from "../launch-catalog.ts";
import { packageIdentityDigest } from "../target-identity.ts";
import { targetIdentityOf } from "../local-protocol.ts";

const DIGEST = "b".repeat(64);
const VISUAL_SCOPE = Object.freeze({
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
const PLAN_ONLY_SCOPE = Object.freeze({ ...VISUAL_SCOPE, capturePolicy: undefined, operations: Object.freeze(["click"] as const) });

function win32JournalPort(): JournalNativePort {
  const base = createNodeJournalNativePort();
  return {
    ...base,
    kind: "win32" as const,
    description: Object.freeze({ ...base.description, writeThrough: true, noReplace: true, lockFilePersistent: true, ownerAclVerified: false }),
    async verifyOwnerAcl() { return Object.freeze({ verified: true, code: "OWNER_ONLY_DACL" }); },
  };
}

function planInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contractVersion: APP_PILOT_CONTRACT_VERSION,
    planId: "plan-fixture",
    revision: 1,
    target: { appId: "fixture", targetId: "fixture", executableDigest: DIGEST, intent: "Click the approved fixture control." },
    destination: { provider: "provider-a", model: "vision-a", origin: null },
    steps: [
      { stepId: "step-open", targetIntent: "Open the fixture control.", expectedPostconditions: ["Control is visible"], actionCeiling: ["observe", "click"], effectCeiling: ["capture", "native-action"], timeCeilingMs: 30_000 },
      { stepId: "step-confirm", targetIntent: "Read the fixture total.", expectedPostconditions: ["Total is visible"], actionCeiling: ["observe"], effectCeiling: ["capture"], timeCeilingMs: 20_000 },
    ],
    timeCeilingMs: 60_000,
    ...overrides,
  };
}

type Model = { provider: string; id: string; input: string[] };

function setupExtension(options: Readonly<{ model?: Model; apiKey?: () => Promise<string | undefined>; attachProbe?: any; targetProbe?: any; select?: (question: string, labels: string[]) => string | undefined; vision?: { endpoint: string; model: string; provider: string }; enabled?: boolean; mode?: "beta" | "off"; hasUI?: boolean; journal?: boolean; journalNativePort?: JournalNativePort; launchCandidates?: readonly LaunchCandidate[]; launchProbe?: (executable: string) => Promise<LaunchFileIdentity>; launchPackagedProbe?: (alias: any) => Promise<LaunchCandidate | undefined>; packagedDiscovery?: () => Promise<PackagedDiscoveryResult>; launchCatalog?: any; launchIdentity?: any; launchProcess?: any; launchPackaged?: any; launchAliasProbe?: (executable: string) => Promise<any>; productionRoute?: boolean; localSemanticPort?: any; reservationDriver?: any }> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-row3-fixture-"));
  const settingsPaths = { global: path.join(root, "agent", "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  mkdirSync(path.dirname(settingsPaths.global), { recursive: true });
  mkdirSync(path.dirname(settingsPaths.project), { recursive: true });
  writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { version: 4, enabled: options.enabled ?? true, ...(options.mode ? { mode: options.mode } : {}), ...(options.vision ? { vision: options.vision } : {}) } } }));
  writeFileSync(settingsPaths.project, JSON.stringify({ workflow: { appPilot: { enabled: options.enabled ?? true } } }));
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const events: Record<string, Function> = {};
  const model = options.model ?? { provider: "provider-a", id: "vision-a", input: ["text", "image"] };
  let branch = "branch-a";
  const ctx: any = {
    hasUI: options.hasUI ?? true,
    cwd: "C:/project",
    model,
    modelRegistry: { getApiKeyForProvider: options.apiKey ?? (async () => "test-auth") },
    signal: undefined,
    sessionManager: { getSessionId: () => "session-row3", getCwd: () => "C:/project", getBranchId: () => branch, getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts: [] as any[], notices: [] as string[], async confirm(title: string, message: string) { this.prompts.push({ title, message }); return true; }, async select(question: string, labels: string[]) { return options.select ? options.select(question, labels) : labels[0]; }, notify(message: string) { this.notices.push(message); } },
  };
  const journalDirectory = options.journal || options.journalNativePort ? path.join(root, "journal") : undefined;
  const journalNativePort = options.journalNativePort ?? (options.journal ? createNodeJournalNativePort() : undefined);
  const helperPath = path.join(root, "helper.exe");
  const extension = createAppPilotExtensionForTest({
    settingsPaths,
    helperPath,
    ...(options.productionRoute ? { nativeAssetManifestDigest: DIGEST } : { experimentalRoute: true }),
    executableDigest: DIGEST,
    ...(options.localSemanticPort ? { localSemanticPort: options.localSemanticPort } : {}),
    ...(options.reservationDriver ? { reservationDriver: options.reservationDriver } : {}),
    spawnProcess: (() => { throw new Error("fixture helper unavailable"); }) as never,
    humanUI: { hasUI: options.hasUI ?? true, async confirm(prompt: any) { return ctx.ui.confirm(prompt.title, prompt.message); } },
    ...(options.attachProbe ? { attachProbe: options.attachProbe } : {}),
    ...(options.targetProbe ? { targetProbe: options.targetProbe } : {}),
    ...(journalDirectory ? { journalDirectory } : {}),
    ...(journalNativePort ? { journalNativePort } : {}),
    ...(options.launchCandidates ? { launchCandidates: options.launchCandidates } : {}),
    ...(options.launchProbe ? { launchProbe: options.launchProbe } : {}),
    ...(options.launchPackagedProbe ? { launchPackagedProbe: options.launchPackagedProbe } : {}),
    ...(options.packagedDiscovery ? { packagedDiscovery: options.packagedDiscovery } : {}),
    ...(options.launchCatalog ? { launchCatalog: options.launchCatalog } : {}),
    ...(options.launchIdentity ? { launchIdentity: options.launchIdentity } : {}),
    ...(options.launchProcess ? { launchProcess: options.launchProcess } : {}),
    ...(options.launchPackaged ? { launchPackaged: options.launchPackaged } : {}),
    ...(options.launchAliasProbe ? { launchAliasProbe: options.launchAliasProbe } : {}),
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on(name: string, callback: Function) { events[name] = callback; }, appendEntry() {} } as never);
  return { root, tools, commands, events, ctx, setBranch(value: string) { branch = value; }, dispose() { rmSync(root, { recursive: true, force: true }); } };
}

const authorize = (scope: unknown) => `authorize ${JSON.stringify(scope)}`;

test("app_pilot_plan approve:false is APPROVAL_REQUIRED and approve-only resumes the sealed plan without resealing", async () => {
  const host = setupExtension();
  try {
    await host.commands["app-pilot"].handler(authorize(VISUAL_SCOPE), host.ctx);
    assert.equal(host.ctx.ui.prompts.length, 1, "authorization is the only human dialog so far");

    const sealed = await host.tools.app_pilot_plan.execute("seal", { plan: planInput(), approve: false }, undefined, undefined, host.ctx);
    assert.equal(sealed.details.code, "APPROVAL_REQUIRED");
    const sealedPayload = JSON.parse(sealed.content[0].text);
    assert.equal(sealedPayload.requiresApproval, true);
    assert.equal(sealedPayload.plan.planId, "plan-fixture");
    assert.equal(sealedPayload.plan.revision, 1);
    assert.equal(host.ctx.ui.prompts.length, 1, "approve:false takes no plan/scope approval");

    const resumed = await host.tools.app_pilot_plan.execute("resume", { approve: true }, undefined, undefined, host.ctx);
    assert.equal(resumed.details.code, "running");
    const resumedPayload = JSON.parse(resumed.content[0].text);
    assert.equal(resumedPayload.resumed, true);
    assert.equal(resumedPayload.report.plan.planId, "plan-fixture");
    assert.equal(resumedPayload.report.plan.revision, 1, "the sealed plan is reused, not recreated");
    assert.equal(resumedPayload.report.plan.status, "running");
    assert.equal(host.ctx.ui.prompts.length, 3, "exactly the missing scope and plan decisions were requested");

    // The model string is forwarded by app_pilot_propose and must bind the concrete arguments.
    const revisionKey = sealedPayload.plan.revisionKey as string;
    const digestOf = (intent: any) => createHash("sha256").update(canonicalWindowsInputPayload(intent), "utf8").digest("hex");
    const clicksA = { action: "click" as const, point: { x: 10, y: 20 } };
    const clicksB = { action: "click" as const, point: { x: 11, y: 20 } };
    const canonicalA = `native-input ${revisionKey} step-open sha256:${digestOf(clicksA)}`;
    const canonicalB = `native-input ${revisionKey} step-open sha256:${digestOf(clicksB)}`;
    const wrong = await host.tools.app_pilot_propose.execute("propose-wrong", { effect: "native-action", operation: "click", x: 10, y: 20, exactAction: canonicalB }, undefined, undefined, host.ctx);
    assert.equal(wrong.details.code, "APPROVAL_ACTION_MISMATCH");
    const proposed = await host.tools.app_pilot_propose.execute("propose", { effect: "native-action", operation: "click", x: 10, y: 20, exactAction: canonicalA }, undefined, undefined, host.ctx);
    assert.equal(proposed.details.code, "EFFECT_PROPOSED");
    const proposedPayload = JSON.parse(proposed.content[0].text);
    assert.equal(proposedPayload.receipt.exactAction, canonicalA);
    assert.match(host.ctx.ui.prompts.at(-1).message, new RegExp(`Exact action: ${canonicalA.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

    // Production native input now requires a fresh model-seen view bound to the active step.
    // Without one it refuses before any canonical comparison or native dispatch.
    const wrongDelivery = await host.tools.app_pilot_input.execute("input-b", { action: "click", x: 11, y: 20 }, undefined, undefined, host.ctx);
    assert.equal(wrongDelivery.details.status, "blocked");
    assert.equal(wrongDelivery.details.code, "REFRESH_REQUIRED");
    const approvedDelivery = await host.tools.app_pilot_input.execute("input-a", { action: "click", x: 10, y: 20 }, undefined, undefined, host.ctx);
    assert.equal(approvedDelivery.details.status, "blocked");
    assert.equal(approvedDelivery.details.code, "REFRESH_REQUIRED");
  } finally { host.dispose(); }
});

test("/app-pilot authorize applies the image-model and provider-key gate only to capture/observe", async () => {
  const textModel = setupExtension({ model: { provider: "provider-a", id: "text-a", input: ["text"] }, apiKey: async () => undefined });
  try {
    await textModel.commands["app-pilot"].handler(authorize(PLAN_ONLY_SCOPE), textModel.ctx);
    assert.equal(textModel.ctx.ui.prompts.length, 1, "a plan-only scope prompts the human even with a text model and no key");
    assert.match(textModel.ctx.ui.notices.at(-1), /Human authorization recorded/);
  } finally { textModel.dispose(); }

  const noVision = setupExtension({ model: { provider: "provider-a", id: "text-a", input: ["text"] } });
  try {
    await noVision.commands["app-pilot"].handler(authorize(VISUAL_SCOPE), noVision.ctx);
    assert.equal(noVision.ctx.ui.prompts.length, 0);
    assert.match(noVision.ctx.ui.notices.at(-1), /does not advertise image input/);
  } finally { noVision.dispose(); }

  const noAuth = setupExtension({ apiKey: async () => undefined });
  try {
    await noAuth.commands["app-pilot"].handler(authorize(VISUAL_SCOPE), noAuth.ctx);
    assert.equal(noAuth.ctx.ui.prompts.length, 0);
    assert.match(noAuth.ctx.ui.notices.at(-1), /authentication is unavailable/);
  } finally { noAuth.dispose(); }

  const brokenAuth = setupExtension({ apiKey: async () => { throw new Error("registry unavailable"); } });
  try {
    await brokenAuth.commands["app-pilot"].handler(authorize(VISUAL_SCOPE), brokenAuth.ctx);
    assert.equal(brokenAuth.ctx.ui.prompts.length, 0);
    assert.match(brokenAuth.ctx.ui.notices.at(-1), /authentication could not be verified/);
  } finally { brokenAuth.dispose(); }
});

test("app_pilot_apps exposes only the missing authoring fields for the human-authorized target", async () => {
  const host = setupExtension();
  try {
    await host.commands["app-pilot"].handler(authorize(VISUAL_SCOPE), host.ctx);
    const apps = await host.tools.app_pilot_apps.execute("apps", {}, undefined, undefined, host.ctx);
    assert.equal(apps.details.status, "ok");
    const parsed = JSON.parse(apps.content[0].text);
    assert.equal(parsed.source, "human-authorized-scope-not-os-observation");
    assert.deepEqual(parsed.targets, [{
      appId: "fixture",
      executable: "C:/Apps/fixture.exe",
      processId: 42,
      processStartTime: "1234",
      data: ["fixture-data"],
      origins: ["https://fixture.test"],
      operations: ["observe", "capture", "click"],
      capturePolicy: { bounds: { x: -10, y: 20, width: 100, height: 80, dpiX: 144, dpiY: 120 } },
    }]);
    assert.doesNotMatch(apps.content[0].text, /windowHandle|observed/i, "the authorization JSON exposes bounds only, never a window handle or an OS scan");
  } finally { host.dispose(); }
});

test("passive diagnostics report journal qualification without claiming an effect and keep the host/model split", () => {
  const journalRoot = path.join(os.tmpdir(), "app-pilot-row3-journal-fixture");
  const journal = new AppPilotExecutionJournal(journalRoot);
  assert.deepEqual(journal.describe(), { port: "portable", qualified: false, writeThrough: false, noReplace: true, lockFilePersistent: false, ownerAclVerified: false });

  const host = {
    sessionManager: { getSessionId: () => "session-row3", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    cwd: "C:/project",
    model: { provider: "provider-a", id: "vision-a" },
    journalDirectory: journalRoot,
  };
  const runtime = new AppPilotSessionRuntime(host as never, async () => true, undefined, undefined, { enabled: true, maxActionsPerSession: 10, evidenceRetentionDays: 1, evidenceMaxMiB: 1, mode: "off", approval: "per-action", beta: { sessionMinutes: 15, sessionActions: 10 } });
  const status = runtime.journalStatus();
  assert.equal(status.supplied, true);
  assert.equal(status.port, "portable");
  assert.equal(status.qualified, false);
  assert.equal(status.blocker, "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY");
  assert.equal("qualification" in (status as Record<string, unknown>), false, "the proof record is never projected into diagnostics");

  const facts: AppPilotStandaloneHostFacts = {
    identity: { rootId: "root", taskId: "task", attemptId: "attempt", sessionId: "session-row3", environmentId: "env" },
    branchId: "branch-a",
    generation: "gen",
    config: { contractVersion: APP_PILOT_CONTRACT_VERSION, enabled: true, maxActionsPerSession: 10, evidenceRetentionDays: 1, evidenceMaxMiB: 1 },
    role: "standalone",
    destination: { provider: "provider-a", model: "vision-a", origin: null },
    target: () => ({ target: { appId: "fixture", targetId: "fixture", executable: "C:/Apps/fixture.exe", processId: 42, processStartTime: "1234" }, executableDigest: DIGEST }),
  };
  const service = new AppPilotStandaloneTaskService(facts, async () => true);
  const diagnostics = service.diagnostics({ journal: { supplied: true, port: "portable", qualified: false, blocker: "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY", detail: status.blocker ?? "unqualified portable journal" } });
  assert.equal(diagnostics.journal.qualified, false);
  assert.ok(diagnostics.actionable.some((line) => line.startsWith("journal:")), "an unqualified journal is an actionable passive blocker");
  const notSupplied = service.diagnostics({ journal: { supplied: false, port: "none", qualified: false, blocker: "JOURNAL_NOT_SUPPLIED", detail: "no execution journal was supplied" } });
  assert.equal(notSupplied.journal.supplied, false);
});

test("canonicalEffectAction is the one persisted action for capture and input", () => {
  const plan = {
    revisionKey: `plan-fixture@r1#sha256:${"c".repeat(64)}`,
    destination: { provider: "provider-a", model: "vision-a", origin: null },
  } as never;
  assert.equal(canonicalEffectAction(plan, "capture", "observe", "step-open"), undefined, "non-pixel observe is approval-only");
  assert.equal(canonicalEffectAction(plan, "capture", "capture", "step-open"), "capture:provider-a/vision-a");
  assert.equal(canonicalEffectAction(plan, "native-action", "click", "step-open"), undefined, "no generic operation-only input approval");
  assert.equal(canonicalEffectAction(plan, "native-action", "click", "step-open", { action: "click", nodeId: "node-a" }), undefined, "a node-addressed click is resolved by the host and has no click canonical");
  const coordinateClick = canonicalEffectAction(plan, "native-action", "click", "step-open", { action: "click", point: { x: 1, y: 2 } })!;
  assert.match(coordinateClick, /^native-input plan-fixture@r1#sha256:[a-f0-9]{64} step-open sha256:[a-f0-9]{64}$/, "a coordinate click keeps the native-input canonical");
  const invoke = canonicalEffectAction(plan, "native-action", "invoke", "step-open", { action: "invoke", nodeId: "node-a" })!;
  const expand = canonicalEffectAction(plan, "native-action", "expand", "step-open", { action: "expand", nodeId: "node-a" })!;
  assert.notEqual(invoke, expand, "an invoke approval cannot authorize an expand resolution");
  assert.notEqual(coordinateClick, invoke, "a coordinate-click approval cannot authorize a node click");
});

function attachFixture(name = "fixture.exe") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "app-pilot-attach-fixture-"));
  const executable = path.join(dir, name);
  writeFileSync(executable, "MZ attach fixture");
  return { dir, record: { processId: 4242, processStartTime: "639323863735457172", processStartIso: new Date("2026-12-09T04:12:53.545Z").toISOString(), executable, elevated: false, windows: [{ windowHandle: "77", x: -10, y: 20, width: 100, height: 80, dpiX: 96, dpiY: 96 }] } };
}

test("/app-pilot attach selects one bounded target through launch-flow and mints the single human grant", async () => {
  const f = attachFixture();
  const host = setupExtension({ attachProbe: async () => [f.record], targetProbe: async () => [f.record] });
  try {
    await host.commands["app-pilot"].handler("attach 4242", host.ctx);
    assert.match(host.ctx.ui.notices.at(-1), /Attached fixture pid 4242/);
    assert.equal(host.ctx.ui.prompts.length, 1, "the exact human target grant was confirmed once");
    assert.equal(host.tools.app_pilot_apps ? true : true, true);
    const apps = await host.tools.app_pilot_apps.execute("apps", {}, undefined, undefined, host.ctx);
    assert.equal(apps.details.status, "ok");
    assert.match(apps.content[0].text, /fixture/);
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("/app-pilot attach refuses cancelled selection, elevated targets and unverified elevation", async () => {
  const c = attachFixture();
  const cancelled = setupExtension({ attachProbe: async () => [c.record], targetProbe: async () => [c.record], select: () => undefined });
  try {
    await cancelled.commands["app-pilot"].handler("attach 4242", cancelled.ctx);
    assert.match(cancelled.ctx.ui.notices.at(-1), /ATTACH_CANCELLED/);
    assert.equal(cancelled.ctx.ui.prompts.length, 0, "no human grant is requested after cancellation");
  } finally { cancelled.dispose(); rmSync(c.dir, { recursive: true, force: true }); }
  const e = attachFixture();
  const elevated = setupExtension({ attachProbe: async () => [{ ...e.record, elevated: true }], targetProbe: async () => [e.record] });
  try {
    await elevated.commands["app-pilot"].handler("attach 4242", elevated.ctx);
    assert.match(elevated.ctx.ui.notices.at(-1), /TARGET_ELEVATION_UNVERIFIED|ATTACH_ELEVATION_REFUSED/);
    assert.equal(elevated.ctx.ui.prompts.length, 0);
  } finally { elevated.dispose(); rmSync(e.dir, { recursive: true, force: true }); }
});

test("/app-pilot attach accepts a text-only main model when a vision broker is configured", async () => {
  const f = attachFixture();
  const vision = { endpoint: "https://broker.example.test/v1/chat/completions", model: "vision-1", provider: "provider-v" };
  const host = setupExtension({ model: { provider: "provider-a", id: "text-a", input: ["text"] }, vision, attachProbe: async () => [f.record], targetProbe: async () => [f.record] });
  try {
    await host.commands["app-pilot"].handler("attach 4242", host.ctx);
    assert.match(host.ctx.ui.notices.at(-1), /Attached fixture/);
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("text-only attach without a broker attaches the window; capture keeps its own gate", async () => {
  const f = attachFixture();
  const host = setupExtension({ model: { provider: "provider-a", id: "text-a", input: ["text"] }, attachProbe: async () => [f.record], targetProbe: async () => [f.record] });
  try {
    await host.commands["app-pilot"].handler("attach 4242", host.ctx);
    assert.match(host.ctx.ui.notices.at(-1), /Attached fixture/);
    assert.equal(host.ctx.ui.prompts.length, 1, "the exact human target grant is still requested");
    // Pixel capture remains separately gated: a text-only profile has no capture route.
    const capture = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    assert.equal(capture.details.code, "VISION_MODEL_TEXT_ONLY");
    assert.match(capture.content[0].text, /does not advertise image input|semantic UIA observe\/actions remain available/);
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("local default status is explicit, bounded, and never claims durability", async () => {
  const host = setupExtension();
  try {
    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    const beta = status.details.diagnostics.beta;
    assert.equal(beta.mode, "local");
    assert.equal(beta.approval, "per-action");
    assert.equal(beta.label, "local");
    assert.equal(beta.lastRefusal, null);
    assert.equal(JSON.stringify(beta).includes("durable:true"), false);
    assert.equal(status.details.diagnostics.journal.qualified, false);
  } finally { host.dispose(); }
});

test("app_pilot_select_target preflight builds only the passive runtime and mints no grant", async () => {
  const host = setupExtension({
    vision: { endpoint: "https://broker.example.test/v1/chat/completions", model: "vision-1", provider: "provider-v" },
    attachProbe: async () => [{ processId: 4242, processStartTime: "638000000000000000", processStartIso: "2026-12-07T00:00:00.000Z", executable: "C:/Apps/fixture.exe", elevated: false, windows: [{ windowHandle: "42", x: 0, y: 0, width: 100, height: 100, dpiX: 96, dpiY: 96 }] }],
    select: () => undefined,
  });
  try {
    const result = await host.tools.app_pilot_select_target.execute("select", {}, undefined, undefined, host.ctx);
    assert.equal(result.details.status, "blocked");
    assert.equal(result.details.code, "ATTACH_CANCELLED");
    assert.equal(host.ctx.ui.prompts.length, 0, "the preflight must not open a consent dialog");
    const apps = await host.tools.app_pilot_apps.execute("apps", {}, undefined, undefined, host.ctx);
    assert.equal(apps.details.code, "NO_ACTIVE_TARGET_GRANT");
  } finally { host.dispose(); }
});

test("status builds only the passive runtime and reports the real backend and the journal next action", async () => {
  const host = setupExtension({ mode: "beta", vision: { endpoint: "https://broker.example.test/v1/chat/completions", model: "vision-1", provider: "provider-v" } });
  try {
    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    assert.equal(status.details.diagnostics.platform.supported, true);
    assert.equal(status.details.diagnostics.assets.present, true);
    assert.equal(status.details.diagnostics.journal.supplied, false);
    assert.equal(status.details.diagnostics.journal.blocker, "JOURNAL_NOT_SUPPLIED");
    assert.match(status.details.nextAction, /local native routes are unavailable \(NATIVE_ASSET_UNVERIFIED\)|call app_pilot_select_target/u);
    assert.equal(host.ctx.ui.prompts.length, 0, "a read-only status call must not open a consent dialog");
    const apps = await host.tools.app_pilot_apps.execute("apps", {}, undefined, undefined, host.ctx);
    assert.equal(apps.details.code, "NO_ACTIVE_TARGET_GRANT");
  } finally { host.dispose(); }
});

test("status with a journal reports the beta journal and the next catalog step", async () => {
  const portable = setupExtension({ mode: "beta", vision: { endpoint: "https://broker.example.test/v1/chat/completions", model: "vision-1", provider: "provider-v" }, journal: true });
  try {
    const status = await portable.tools.app_pilot_status.execute("status", {}, undefined, undefined, portable.ctx);
    assert.equal(status.details.diagnostics.journal.supplied, true);
    assert.equal(status.details.diagnostics.journal.port, "portable");
    assert.equal(status.details.diagnostics.journal.blocker, "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY");
    assert.match(status.details.nextAction, /local native routes are unavailable|call app_pilot_select_target/u);
    assert.equal(portable.ctx.ui.prompts.length, 0);
  } finally { portable.dispose(); }
  const host = setupExtension({ mode: "beta", vision: { endpoint: "https://broker.example.test/v1/chat/completions", model: "vision-1", provider: "provider-v" }, journal: true, journalNativePort: win32JournalPort(), launchCatalog: { version: 1, revision: 1, entries: [{ id: "notepad", descriptor: { appId: "notepad" } }], digest: "a".repeat(64) } });
  try {
    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    assert.equal(status.details.diagnostics.journal.supplied, true);
    assert.equal(status.details.diagnostics.journal.port, "win32");
    assert.equal(status.details.diagnostics.journal.blocker, null);
    assert.match(status.details.nextAction, /local native routes are unavailable|call app_pilot_select_target/u);
    assert.equal(host.ctx.ui.prompts.length, 0);
  } finally { host.dispose(); }
});

test("a read-only status call with a drifted session does not retire the grant or the sealed plan", async () => {
  const host = setupExtension({ mode: "beta", vision: { endpoint: "https://broker.example.test/v1/chat/completions", model: "vision-1", provider: "provider-v" }, journal: true });
  try {
    await host.commands["app-pilot"].handler(authorize(VISUAL_SCOPE), host.ctx);
    const appsBefore = await host.tools.app_pilot_apps.execute("apps", {}, undefined, undefined, host.ctx);
    assert.equal(appsBefore.details.status, "ok", "the pre-drift grant must be visible");
    const sealed = await host.tools.app_pilot_plan.execute("seal", { plan: planInput(), approve: false }, undefined, undefined, host.ctx);
    assert.equal(sealed.details.code, "APPROVAL_REQUIRED");
    host.setBranch("branch-b");
    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    assert.equal(status.details.diagnostics.platform.supported, true);
    assert.equal(status.details.diagnostics.assets.present, true);
    const report = await host.tools.app_pilot_report.execute("report", {}, undefined, undefined, host.ctx);
    const payload = JSON.parse(report.content[0].text);
    assert.equal(payload.report.plan.planId, "plan-fixture", "the sealed plan survives a read-only status call");
    assert.equal(payload.report.plan.status, "awaiting-approval");
  } finally { host.dispose(); }
});

test("next action ordering distinguishes configuration, session surface and backend", async () => {
  const headless = setupExtension({ mode: "beta", vision: { endpoint: "https://broker.example.test/v1/chat/completions", model: "vision-1", provider: "provider-v" }, hasUI: false });
  try {
    const status = await headless.tools.app_pilot_status.execute("status", {}, undefined, undefined, headless.ctx);
    assert.match(status.details.nextAction, /run AppPilot in an interactive terminal/);
  } finally { headless.dispose(); }
  const disabled = setupExtension({ enabled: false, mode: "beta", vision: { endpoint: "https://broker.example.test/v1/chat/completions", model: "vision-1", provider: "provider-v" }, hasUI: false });
  try {
    const status = await disabled.tools.app_pilot_status.execute("status", {}, undefined, undefined, disabled.ctx);
    assert.match(status.details.nextAction, /enable AppPilot/);
  } finally { disabled.dispose(); }
  const noVision = setupExtension({ mode: "beta" });
  try {
    const status = await noVision.tools.app_pilot_status.execute("status", {}, undefined, undefined, noVision.ctx);
    // Attaching and non-pixel observation no longer require a broker; the separate
    // capture/describe gates report that requirement at their own tool.
    assert.doesNotMatch(status.details.nextAction, /configure workflow\.appPilot\.vision/);
    assert.ok(status.details.nextAction.length > 0, "passive guidance still names the next non-vision step");
  } finally { noVision.dispose(); }
});

test("beta win32 journal status is truthful and admits an effect after the ACL proof", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-row3-beta-journal-"));
  try {
    const port = win32JournalPort();
    const journal = new AppPilotExecutionJournal(root, { nativePort: port, betaUnqualifiedEffects: true });
    const host = {
      sessionManager: { getSessionId: () => "session-row3", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
      cwd: "C:/project",
      model: { provider: "provider-a", id: "vision-a" },
      journalDirectory: root,
      journalNativePort: port,
    };
    const runtime = new AppPilotSessionRuntime(host as never, async () => true, undefined, undefined, { enabled: true, maxActionsPerSession: 10, evidenceRetentionDays: 1, evidenceMaxMiB: 1, mode: "beta", approval: "session", beta: { sessionMinutes: 15, sessionActions: 10 } });
    const status = runtime.journalStatus();
    assert.equal(status.supplied, true);
    assert.equal(status.port, "win32");
    assert.equal(status.qualified, false);
    assert.equal(status.betaEffects, true);
    assert.equal(status.hostPrimitives, true);
    assert.equal(status.blocker, null);
    assert.match(status.detail, /beta non-durable/);

    const receipt = await journal.admitIntent({ run: "run-beta", attempt: "attempt-beta", binding: { session: "session-row3", task: "task", generation: "generation-1", target: "C:/project", route: "provider-a/vision-a", branch: "branch-a", descriptor: "fixture" } });
    assert.equal(receipt.qualified, false);
    assert.deepEqual(journal.effectDecision(receipt), { allowed: true, reason: "JOURNAL_BETA_UNQUALIFIED_EFFECT" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("app_pilot_plan hydrates the simple goal/steps intent and still rejects a full contract's goal", async () => {
  const host = setupExtension();
  try {
    await host.commands["app-pilot"].handler(authorize(VISUAL_SCOPE), host.ctx);
    const simple = { goal: "Type a demo line", steps: [{ description: "Type the line", actions: ["observe", "capture", "type"], postcondition: "The line is visible" }] };
    const sealed = await host.tools.app_pilot_plan.execute("simple", { plan: simple, approve: false }, undefined, undefined, host.ctx);
    assert.equal(sealed.details.code, "APPROVAL_REQUIRED");
    const payload = JSON.parse(sealed.content[0].text);
    assert.equal(payload.plan.target.appId, "fixture");
    assert.equal(payload.plan.target.targetId, "fixture");
    assert.equal(payload.plan.target.executableDigest, DIGEST);
    assert.equal(payload.plan.target.intent, "Type a demo line");
    assert.equal(payload.plan.destination.provider, "provider-a");
    assert.equal(payload.plan.destination.model, "vision-a");
    assert.equal(payload.plan.steps[0].stepId, "step-1");
    assert.deepEqual(payload.plan.steps[0].actionCeiling, ["observe", "capture", "type"]);
    assert.deepEqual(payload.plan.steps[0].effectCeiling, ["capture", "native-action"]);
    assert.equal(payload.plan.steps[0].timeCeilingMs, 30_000);
    assert.equal(payload.plan.timeCeilingMs, 30_000);
    assert.equal(payload.requiresApproval, true);

    const badAction = await host.tools.app_pilot_plan.execute("bad", { plan: { goal: "x", steps: [{ description: "x", actions: ["shell"] }] }, approve: false }, undefined, undefined, host.ctx);
    assert.equal(badAction.details.code, "PLAN_ACTION_INVALID");
    const fullWithGoal = await host.tools.app_pilot_plan.execute("full", { plan: { ...planInput(), goal: "not a contract field" }, approve: false }, undefined, undefined, host.ctx);
    assert.equal(fullWithGoal.details.code, "PLAN_FIELD_UNKNOWN");
  } finally { host.dispose(); }
});

test("app_pilot_select_target({app}) resolves one running app without the picker", async () => {
  const f = attachFixture("Code.exe");
  const vision = { endpoint: "https://broker.example.test/v1/chat/completions", model: "vision-1", provider: "provider-v" };
  let selectCalls = 0;
  const host = setupExtension({ vision, attachProbe: async () => [f.record], targetProbe: async () => [f.record], select: () => { selectCalls += 1; return undefined; } });
  try {
    const result = await host.tools.app_pilot_select_target.execute("select", { app: "vs code" }, undefined, undefined, host.ctx);
    assert.equal(result.details.status, "ok");
    assert.equal(result.details.appId, "code");
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.planTemplate.target.appId, "code");
    assert.equal(payload.planTemplate.target.targetId, "code");
    assert.equal(payload.planTemplate.destination.provider, "provider-a");
    assert.equal(payload.planTemplate.destination.model, "vision-a");
    assert.equal(selectCalls, 0, "the PID picker must not open");
    assert.equal(host.ctx.ui.prompts.length, 1, "one exact target confirmation");
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("app_pilot_select_target({app}) refuses unknown and ambiguous apps without a picker", async () => {
  const f = attachFixture("notepad.exe");
  const vision = { endpoint: "https://broker.example.test/v1/chat/completions", model: "vision-1", provider: "provider-v" };
  let selectCalls = 0;
  const select = () => { selectCalls += 1; return undefined; };
  const host = setupExtension({ vision, attachProbe: async () => [f.record], targetProbe: async () => [f.record], select });
  try {
    const missing = await host.tools.app_pilot_select_target.execute("missing", { app: "paint" }, undefined, undefined, host.ctx);
    assert.equal(missing.details.code, "TARGET_NOT_RUNNING");
    assert.equal(host.ctx.ui.prompts.length, 0);
    const ambiguousHost = setupExtension({
      vision,
      attachProbe: async () => [f.record, { ...f.record, processId: 4243, windows: [{ ...f.record.windows[0], windowHandle: "78" }] }],
      targetProbe: async () => [f.record],
      select,
    });
    try {
      const ambiguous = await ambiguousHost.tools.app_pilot_select_target.execute("ambiguous", { app: "notepad" }, undefined, undefined, ambiguousHost.ctx);
      assert.equal(ambiguous.details.code, "TARGET_AMBIGUOUS");
      assert.equal(ambiguousHost.ctx.ui.prompts.length, 0);
    } finally { ambiguousHost.dispose(); }
    assert.equal(selectCalls, 0, "neither refusal may open the picker");
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

function launchCandidateFixture(name = "notepad.exe") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "app-pilot-launch-candidate-"));
  const executable = path.join(dir, name);
  writeFileSync(executable, "MZ launch fixture");
  return { dir, candidate: { id: name.replace(/\.exe$/iu, "").toLowerCase(), displayName: "Notepad", executable } as LaunchCandidate };
}

test("named launch candidates resolve Notepad, Paint and VS Code only when present", () => {
  const candidates = resolveLaunchCandidates({
    env: { SystemRoot: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", ProgramFiles: "C:\\Program Files" },
    exists: (file) => file.endsWith("notepad.exe") || file.endsWith("Code.exe"),
  });
  assert.deepEqual(candidates.map((candidate) => candidate.entryId), ["notepad-win32", "code"]);
  assert.match(candidates[1]!.executable!, /Microsoft VS Code[\\/]Code\.exe$/);
});

test("a registered packaged Notepad replaces the classic alias without a duplicate", () => {
  const packaged = {
    id: "notepad",
    displayName: "Notepad",
    identityKind: "packaged" as const,
    packageFullName: "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe",
    packageFamily: "Microsoft.WindowsNotepad_8wekyb3d8bbwe",
    applicationUserModelId: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
    packagePublisher: "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
    packageIdentityDigest: "b".repeat(64),
    publisher: "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
    signer: "0123456789ABCDEF",
  };
  const candidates = resolveLaunchCandidates({
    env: { SystemRoot: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", ProgramFiles: "C:\\Program Files" },
    exists: () => true,
    packages: [packaged],
  });
  assert.deepEqual(candidates.map((candidate) => candidate.entryId), ["notepad", "mspaint-win32", "code"]);
  assert.equal(candidates.filter((candidate) => candidate.appId === "notepad").length, 1, "the packaged Notepad replaces the classic forwarder");
  assert.equal(candidates[0]!.identityKind, "packaged");
  assert.equal(candidates[0]!.executable, undefined);
});

test("/app-pilot apps add writes the exact catalog entry and undo restores it", async () => {
  const f = launchCandidateFixture();
  const host = setupExtension({
    launchCandidates: [f.candidate],
    launchProbe: async () => ({ fileDigest: "a".repeat(64), publisher: "CN=Test", signer: "THUMB" }),
    select: () => `Notepad — ${f.candidate.executable}`,
  });
  try {
    await host.commands["app-pilot"].handler("apps add", host.ctx);
    const file = path.join(host.root, "agent", "settings.json");
    const settings = JSON.parse(readFileSync(file, "utf8"));
    const catalog = settings.workflow.appPilot.launchCatalog;
    assert.equal(catalog.version, 2);
    assert.equal(catalog.revision, 1);
    assert.equal(catalog.entries.length, 1);
    assert.equal(catalog.entries[0].id, "notepad");
    assert.equal(catalog.entries[0].fileDigest, "a".repeat(64));
    assert.deepEqual(catalog.entries[0].signature, { mode: "authenticode", publisher: "CN=Test", signer: "THUMB" });
    assert.deepEqual(catalog.entries[0].descriptor, { appId: "notepad", kind: "registered-app", executable: f.candidate.executable, args: [] });
    await host.commands["app-pilot"].handler("apps undo", host.ctx);
    const restored = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(restored.workflow.appPilot.launchCatalog.entries, []);
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("/app-pilot apps add replaces a duplicate logical app and refuses unverified and supervisor entries without writing", async () => {
  const f = launchCandidateFixture();
  const probe = async () => ({ fileDigest: "a".repeat(64), publisher: "CN=Test", signer: "THUMB" });
  const duplicate = setupExtension({ launchCandidates: [f.candidate], launchProbe: probe, select: () => `Notepad — ${f.candidate.executable}` });
  try {
    await duplicate.commands["app-pilot"].handler("apps add", duplicate.ctx);
    await duplicate.commands["app-pilot"].handler("apps add", duplicate.ctx);
    const settings = JSON.parse(readFileSync(path.join(duplicate.root, "agent", "settings.json"), "utf8"));
    assert.equal(settings.workflow.appPilot.launchCatalog.entries.length, 1, "one approved entry per logical app");
    assert.match(duplicate.ctx.ui.notices.at(-1), /approved Notepad/u);
  } finally { duplicate.dispose(); }

  const unsigned = setupExtension({ launchCandidates: [f.candidate], launchProbe: async () => { throw new Error("LAUNCH_SIGNATURE_INVALID"); }, select: () => `Notepad — ${f.candidate.executable}` });
  try {
    await unsigned.commands["app-pilot"].handler("apps add", unsigned.ctx);
    const settings = JSON.parse(readFileSync(path.join(unsigned.root, "agent", "settings.json"), "utf8"));
    assert.equal(settings.workflow.appPilot.launchCatalog, undefined);
    assert.match(unsigned.ctx.ui.notices.at(-1), /LAUNCH_SIGNATURE_INVALID/);
  } finally { unsigned.dispose(); }

  const supervisor = setupExtension({ launchCandidates: [{ ...f.candidate, id: "pi", displayName: "Pi" }], launchProbe: probe, select: () => `Pi — ${f.candidate.executable}` });
  try {
    await supervisor.commands["app-pilot"].handler("apps add", supervisor.ctx);
    const settings = JSON.parse(readFileSync(path.join(supervisor.root, "agent", "settings.json"), "utf8"));
    assert.equal(settings.workflow.appPilot.launchCatalog, undefined);
    assert.match(supervisor.ctx.ui.notices.at(-1), /LAUNCH_CATALOG_SUPERVISOR_TARGET/);
  } finally { supervisor.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("app_pilot_launch binds a catalog app with one post-binding confirmation and registers the handle", async () => {
  const f = attachFixture("notepad.exe");
  const entry = { id: "notepad", revision: 1, descriptor: { appId: "notepad", kind: "registered-app", executable: f.record.executable, args: [] }, executable: f.record.executable, fileDigest: "a".repeat(64), signature: { mode: "authenticode", publisher: "CN=Test", signer: "THUMB" } };
  const resolvedCatalog = resolveAppPilotLaunchCatalog({ version: 1, revision: 1, entries: [entry] });
  assert.equal(resolvedCatalog.ok, true);
  const catalog = resolvedCatalog.value;
  const launchIdentity = {
    async openIdentity(e: any) { return { descriptor: e.descriptor, executable: e.executable, fileDigest: e.fileDigest, authenticode: { valid: true, publisher: "CN=Test", signer: "THUMB" }, elevated: false, sessionId: "console" }; },
    async holdExclusion() { return { proof: "test-hold", async release() {} }; },
  };
  const launchProcess = {
    async create() { return { processId: 4242, processStartUtcTicks: f.record.processStartTime }; },
    async inspect(pid: number) { return { processId: pid, processStartUtcTicks: f.record.processStartTime, imagePath: f.record.executable, fileDigest: "a".repeat(64), authenticode: { valid: true, publisher: "CN=Test", signer: "THUMB" }, sessionId: "console", contained: true, elevated: false }; },
    async windows() { return [{ windowHandle: f.record.windows[0].windowHandle, visible: true, processId: 4242, processStartUtcTicks: f.record.processStartTime }]; },
    async stop() {},
    async proveStopped() { return true; },
  };
  let selectCalls = 0;
  const host = setupExtension({ attachProbe: async () => [f.record], targetProbe: async () => [f.record], launchCatalog: catalog, launchIdentity, launchProcess, select: () => { selectCalls += 1; return undefined; } });
  try {
    const result = await host.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(result.details.status, "ok");
    assert.equal(result.details.appId, "notepad");
    assert.equal(selectCalls, 0);
    assert.equal(host.ctx.ui.prompts.length, 1);
    const prompt = host.ctx.ui.prompts[0];
    assert.match(prompt.message, /Human-defined privacy policy: exact HWND 77/);
    assert.match(prompt.message, /Launch catalog: notepad/);
    assert.match(prompt.message, /Launch SHA-256: a{64}/);
    assert.match(prompt.message, /Launch publisher\/signer: CN=Test \/ THUMB/);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.planTemplate.target.appId, "notepad");
    const plan = await host.tools.app_pilot_plan.execute("plan", { plan: { goal: "Type a demo line", steps: [{ description: "Type the line", actions: ["observe", "type"] }] }, approve: false }, undefined, undefined, host.ctx);
    assert.equal(plan.details.code, "APPROVAL_REQUIRED");
    const capture = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    assert.equal(capture.content[0].text.includes("UNKNOWN_RUNTIME_HANDLE"), false);
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("launch text distinguishes a stopped launcher from the delegated window, including unknown handoff", async () => {
  const f = attachFixture("notepad.exe");
  try {
    const entry = { id: "notepad-win32", revision: 1, descriptor: { appId: "notepad", kind: "registered-app", executable: f.record.executable, args: [] }, executable: f.record.executable, fileDigest: "a".repeat(64), signature: { mode: "authenticode", publisher: "CN=Test", signer: "THUMB" } };
    const catalog = resolveAppPilotLaunchCatalog({ version: 1, revision: 1, entries: [entry] });
    assert.equal(catalog.ok, true);
    const launchIdentity = {
      async openIdentity(e: any) { return { descriptor: e.descriptor, executable: e.executable, fileDigest: e.fileDigest, authenticode: { valid: true, publisher: "CN=Test", signer: "THUMB" }, elevated: false, sessionId: "console" }; },
      async holdExclusion() { return { proof: "test-hold", async release() {} }; },
    };
    for (const handoff of [false, true]) {
      let creations = 0;
      const launchProcess = {
        async create() { creations++; throw new LaunchCreateUncertain("created-and-stopped"); },
        async running() { return handoff && creations ? { processId: 4242, processStartUtcTicks: f.record.processStartTime, windowCount: 1 } : undefined; },
        async stop() { assert.fail("a handed-off process is never owned"); },
      };
      const host = setupExtension({ launchIdentity, launchProcess, launchCatalog: catalog.value, attachProbe: async () => [f.record], targetProbe: async () => [f.record] });
      try {
        const tool = host.tools.app_pilot_launch;
        assert.doesNotMatch(tool.promptGuidelines.join(" "), /say nothing was launched/i);
        const result = await tool.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
        assert.equal(result.details.code, handoff ? "LAUNCH_HANDOFF_REQUIRES_ATTACH" : "LAUNCH_CREATE_UNCERTAIN");
        assert.equal(result.details.launchDelivery, "created-and-stopped");
        assert.match(result.content[0].text, /process was created.*Do not relaunch.*app_pilot_select_target/i);
        assert.equal(creations, 1);
        assert.equal(host.ctx.ui.prompts.length, 0);
      } finally { host.dispose(); }
    }
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("a failed single-instance launch refuses and app-directed selection attaches the existing window", async () => {
  const f = attachFixture("notepad.exe");
  const entry = { id: "notepad", revision: 1, descriptor: { appId: "notepad", kind: "registered-app", executable: f.record.executable, args: [] }, executable: f.record.executable, fileDigest: "a".repeat(64), signature: { mode: "authenticode", publisher: "CN=Test", signer: "THUMB" } };
  const resolvedCatalog = resolveAppPilotLaunchCatalog({ version: 1, revision: 1, entries: [entry] });
  assert.equal(resolvedCatalog.ok, true);
  const launchIdentity = {
    async openIdentity(e: any) { return { descriptor: e.descriptor, executable: e.executable, fileDigest: e.fileDigest, authenticode: { valid: true, publisher: "CN=Test", signer: "THUMB" }, elevated: false, sessionId: "console" }; },
    async holdExclusion() { return { proof: "test-hold", async release() {} }; },
  };
  const launchProcess = {
    async create() { return { processId: 4242, processStartUtcTicks: f.record.processStartTime }; },
    async inspect(pid: number) { return { processId: pid, processStartUtcTicks: f.record.processStartTime, imagePath: f.record.executable, fileDigest: "a".repeat(64), authenticode: { valid: true, publisher: "CN=Test", signer: "THUMB" }, sessionId: "console", contained: true, elevated: false }; },
    async windows() { return []; },
    async stop() {},
    async proveStopped() { return true; },
  };
  const vision = { endpoint: "https://broker.example.test/v1/chat/completions", model: "vision-1", provider: "provider-v" };
  let selectCalls = 0;
  const host = setupExtension({ vision, attachProbe: async () => [f.record], targetProbe: async () => [f.record], launchCatalog: resolvedCatalog.value, launchIdentity, launchProcess, select: () => { selectCalls += 1; return undefined; } });
  try {
    const launched = await host.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(launched.details.status, "blocked");
    assert.match(launched.content[0].text, /LAUNCH_WINDOW_NOT_FOUND/);
    assert.equal(launched.details.delivery, "created-and-stopped", "post-create failure preserves proved stop delivery instead of none");
    assert.equal(launched.details.cleanupProved, true);
    assert.equal(host.ctx.ui.prompts.length, 0, "no post-binding confirmation is shown without a unique window");
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok");
    assert.equal(selected.details.appId, "notepad");
    assert.equal(selectCalls, 0);
    assert.equal(host.ctx.ui.prompts.length, 1, "the existing-window target confirmation is the only dialog");
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("a post-launch failure with unproved stop preserves created-cleanup-uncertain delivery", async () => {
  const f = attachFixture("notepad.exe");
  const entry = { id: "notepad", revision: 1, descriptor: { appId: "notepad", kind: "registered-app", executable: f.record.executable, args: [] }, executable: f.record.executable, fileDigest: "a".repeat(64), signature: { mode: "authenticode", publisher: "CN=Test", signer: "THUMB" } };
  const catalog = resolveAppPilotLaunchCatalog({ version: 1, revision: 1, entries: [entry] });
  assert.equal(catalog.ok, true);
  const launchIdentity = {
    async openIdentity(e: any) { return { descriptor: e.descriptor, executable: e.executable, fileDigest: e.fileDigest, authenticode: { valid: true, publisher: "CN=Test", signer: "THUMB" }, elevated: false, sessionId: "console" }; },
    async holdExclusion() { return { proof: "test-hold", async release() {} }; },
  };
  let stops = 0;
  const launchProcess = {
    async create() { return { processId: 4242, processStartUtcTicks: f.record.processStartTime }; },
    async inspect(pid: number) { return { processId: pid, processStartUtcTicks: f.record.processStartTime, imagePath: f.record.executable, fileDigest: "a".repeat(64), authenticode: { valid: true, publisher: "CN=Test", signer: "THUMB" }, sessionId: "console", contained: true, elevated: false }; },
    async windows() { return []; },
    async stop() { stops += 1; },
    async proveStopped() { return false; },
  };
  const host = setupExtension({ attachProbe: async () => [f.record], targetProbe: async () => [f.record], launchCatalog: catalog.ok ? catalog.value : undefined, launchIdentity, launchProcess });
  try {
    const launched = await host.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(launched.details.status, "blocked");
    assert.match(launched.content[0].text, /LAUNCH_WINDOW_NOT_FOUND/);
    assert.equal(launched.details.delivery, "created-cleanup-uncertain");
    assert.equal(launched.details.launchDelivery, "created-cleanup-uncertain");
    assert.equal(launched.details.cleanupProved, false);
    assert.equal(stops, 1);
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("a baseline input conflict names the held-input remedy and other codes stay silent", () => {
  assert.match(startupRefusalGuidance("BASELINE_INPUT_CONFLICT") ?? "", /release every held keyboard key and mouse button/u);
  assert.match(startupRefusalGuidance("GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT_11_12") ?? "", /release every held keyboard key and mouse button/u);
  assert.equal(startupRefusalGuidance("GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT_COLON_INVALID"), undefined, "malformed non-hex suffix stays silent");
  assert.equal(startupRefusalGuidance("GUARDIAN_EXITED"), undefined);
});

test("apps add offers a running packaged app as a packaged candidate with no executable path", async () => {
  const record = {
    processId: 600, processStartTime: "638000000000000000", processStartIso: "2026-12-07T00:00:00.000Z",
    executable: "C:/Program Files/WindowsApps/Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe/Notepad.exe",
    elevated: false, identityKind: "packaged",
    packageFullName: "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe",
    packageFamily: "Microsoft.WindowsNotepad_8wekyb3d8bbwe",
    applicationUserModelId: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
    packagePublisher: "CN=Microsoft Corporation",
    windows: [{ windowHandle: "4001", x: 10, y: 10, width: 300, height: 200, dpiX: 96, dpiY: 96 }],
  };
  const packagedCandidate: LaunchCandidate = {
    id: "notepad", entryId: "notepad", appId: "notepad", displayName: "Notepad", identityKind: "packaged",
    packageFullName: record.packageFullName, packageFamily: record.packageFamily,
    applicationUserModelId: record.applicationUserModelId, packagePublisher: record.packagePublisher,
    packageIdentityDigest: "c".repeat(64), publisher: "CN=Microsoft Corporation", signer: "THUMB",
  };
  const host = setupExtension({ attachProbe: async () => [record], targetProbe: async () => [record], launchPackagedProbe: async () => packagedCandidate, select: (_question, labels) => labels[0] });
  try {
    await host.commands["app-pilot"].handler("apps add", host.ctx);
    const settings = JSON.parse(readFileSync(path.join(host.root, "agent", "settings.json"), "utf8"));
    const entry = settings.workflow.appPilot.launchCatalog.entries[0];
    assert.equal(entry.identityKind, "packaged");
    assert.equal(entry.executable, undefined);
    assert.equal(JSON.stringify(entry).includes("WindowsApps"), false, "no install path is stored or shown");
  } finally { host.dispose(); }
});

test("connect refuses a catalog entry whose executable is missing before any consent", async () => {
  const missing = "C:\\NoSuchDir\\missing.exe";
  const entry = {
    id: "missing-app", revision: 1, identityKind: "win32" as const,
    descriptor: { appId: "missing-app", kind: "registered-app" as const, executable: missing, args: [] },
    executable: missing, fileDigest: "a".repeat(64),
    signature: { mode: "authenticode" as const, publisher: "CN=Test", signer: "ABCDEF" },
  };
  const catalog = { version: 2, revision: 1, entries: [entry] };
  const host = setupExtension();
  try {
    writeFileSync(path.join(host.root, "helper.exe"), "MZ");
    writeFileSync(path.join(host.root, "agent", "settings.json"), JSON.stringify({ workflow: { appPilot: { version: 4, enabled: true, mode: "beta", launchCatalog: catalog } } }));
    await host.commands["app-pilot"].handler("connect", host.ctx);
    assert.equal(host.ctx.ui.prompts.length, 0, "no consent dialog is shown");
    assert.match(host.ctx.ui.notices.at(-1), /CONNECT_CATALOG_ENTRY_INVALID/u);
  } finally { host.dispose(); }
});

test("apps add reports packaged discovery timeout, truncation and rejection", async () => {
  const cases: ReadonlyArray<readonly [PackagedDiscoveryResult, RegExp]> = [
    [{ candidates: [], truncated: true, rejected: 0, timedOut: true, status: "timeout" }, /timed out/u],
    [{ candidates: [], truncated: true, rejected: 0, timedOut: false, status: "truncated" }, /truncated/u],
    [{ candidates: [], truncated: false, rejected: 3, timedOut: false, status: "complete" }, /3 installed app/u],
  ];
  for (const [result, expected] of cases) {
    const host = setupExtension({ packagedDiscovery: async () => result });
    try {
      await host.commands["app-pilot"].handler("apps add", host.ctx);
      assert.match(host.ctx.ui.notices.join("\n"), expected);
    } finally { host.dispose(); }
  }
});

test("connect survives stop: the token is re-registered and the stale target clears", async () => {
  const f = launchCandidateFixture();
  const digest = createHash("sha256").update(readFileSync(f.candidate.executable!)).digest("hex");
  const entry = buildLaunchCatalogEntry(f.candidate, { fileDigest: digest, publisher: "CN=Test", signer: "THUMB" }, 1);
  const record = {
    processId: 700, processStartTime: "638000000000000000", processStartIso: "2026-12-07T00:00:00.000Z",
    executable: f.candidate.executable, elevated: false,
    windows: [{ windowHandle: "5001", x: 10, y: 10, width: 300, height: 200, dpiX: 96, dpiY: 96 }],
  };
  const host = setupExtension({ attachProbe: async () => [record], targetProbe: async () => [record] });
  try {
    writeFileSync(path.join(host.root, "helper.exe"), "MZ");
    writeFileSync(path.join(host.root, "agent", "settings.json"), JSON.stringify({ workflow: { appPilot: { version: 4, enabled: true, mode: "beta", launchCatalog: { version: 2, revision: 1, entries: [entry] } } } }));
    await host.commands["app-pilot"].handler("connect", host.ctx);
    const first = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(first.details.status, "ok", first.content[0].text);
    const promptsAfterConnect = host.ctx.ui.prompts.length;
    const planned = await host.tools.app_pilot_plan.execute("plan", { plan: { goal: "type demo text", steps: [{ description: "observe then type", actions: ["observe", "type"], postcondition: "text entered" }] } }, undefined, undefined, host.ctx);
    assert.equal(host.ctx.ui.prompts.length, promptsAfterConnect, "the connected session does not re-prompt for the plan");
    assert.equal(JSON.parse(planned.content[0].text).approvals.includes("plan"), true);
    await host.tools.app_pilot_stop.execute("stop", {}, undefined, undefined, host.ctx);
    const apps = await host.tools.app_pilot_apps.execute("apps", {}, undefined, undefined, host.ctx);
    assert.equal(JSON.parse(apps.content[0].text).activeTarget, null);
    const second = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(second.details.status, "ok", second.content[0].text);
    await host.events.session_shutdown({ reason: "quit" }, host.ctx);
    assert.equal(host.ctx.ui.prompts.length, promptsAfterConnect, "shutdown adds no dialog");
    assert.deepEqual(readdirSync(path.join(host.root, "agent", "runtime", "app-pilot", "connect-undo")), []);
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("refusals are self-describing: bounded code, no delivery, one next action", async () => {
  const record = {
    processId: 700, processStartTime: "638000000000000000", processStartIso: "2026-12-07T00:00:00.000Z",
    executable: "C:\\Apps\\other.exe", elevated: false,
    windows: [{ windowHandle: "5001", x: 10, y: 10, width: 300, height: 200, dpiX: 96, dpiY: 96 }],
  };
  const packagedCalls: Record<string, number> = { running: 0, activate: 0, inspect: 0, windows: 0, stop: 0, proveStopped: 0 };
  const packaging = (method: keyof typeof packagedCalls) => async () => { packagedCalls[method]! += 1; assert.fail(`packaged port ${method} must not be called`); };
  const host = setupExtension({
    attachProbe: async () => [record],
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
  });
  try {
    const select = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(select.details.status, "blocked");
    assert.equal(select.details.code, "TARGET_NOT_RUNNING");
    assert.equal(select.details.delivery, "none");
    assert.match(String(select.details.nextAction), /select_target|open the app/u);
    const launch = await host.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(launch.details.status, "blocked");
    assert.equal(launch.details.delivery, "none");
    assert.equal(typeof launch.details.nextAction, "string");
    assert.equal(packagedCalls.running, 0, "no packaged running probe");
    assert.equal(packagedCalls.activate, 0, "no packaged activation");
    assert.equal(packagedCalls.inspect, 0, "no packaged inspection");
    assert.equal(packagedCalls.windows, 0, "no packaged window probe");
    assert.equal(packagedCalls.stop, 0, "no packaged stop");
    assert.equal(packagedCalls.proveStopped, 0, "no packaged stop proof");
  } finally { host.dispose(); }
});

test("connect refuses a classic catalog entry that is really an execution alias", async () => {
  const f = launchCandidateFixture();
  const digest = createHash("sha256").update(readFileSync(f.candidate.executable!)).digest("hex");
  const entry = buildLaunchCatalogEntry(f.candidate, { fileDigest: digest, publisher: "CN=Test", signer: "THUMB" }, 1);
  const host = setupExtension({ launchAliasProbe: async () => ({ alias: "notepad.exe", packageFullName: "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe", packageFamily: "Microsoft.WindowsNotepad_8wekyb3d8bbwe", applicationUserModelId: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App" }) });
  try {
    writeFileSync(path.join(host.root, "helper.exe"), "MZ");
    writeFileSync(path.join(host.root, "agent", "settings.json"), JSON.stringify({ workflow: { appPilot: { version: 4, enabled: true, mode: "beta", launchCatalog: { version: 2, revision: 1, entries: [entry] } } } }));
    await host.commands["app-pilot"].handler("connect", host.ctx);
    assert.match(host.ctx.ui.notices.at(-1), /CONNECT_CATALOG_ENTRY_INVALID/u);
    assert.equal(host.ctx.ui.prompts.length, 0, "no consent is shown for an invalid catalog entry");
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("apps repair prefers the logical app over the first discovered package", async () => {
  const f = launchCandidateFixture();
  const digest = createHash("sha256").update(readFileSync(f.candidate.executable!)).digest("hex");
  const entry = buildLaunchCatalogEntry(f.candidate, { fileDigest: digest, publisher: "CN=Test", signer: "THUMB" }, 1);
  const other: LaunchCandidate = { id: "other", entryId: "other", appId: "other", displayName: "Other", identityKind: "packaged", packageFullName: "Other_1.0.0.0_x64__abc", packageFamily: "Other_abc", applicationUserModelId: "Other_abc!App", packagePublisher: "CN=Other", packageIdentityDigest: "d".repeat(64), publisher: "CN=Other", signer: "T" };
  const notepad: LaunchCandidate = { id: "notepad", entryId: "notepad", appId: "notepad", displayName: "Notepad", identityKind: "packaged", packageFullName: "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe", packageFamily: "Microsoft.WindowsNotepad_8wekyb3d8bbwe", applicationUserModelId: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App", packagePublisher: "CN=Microsoft", packageIdentityDigest: "e".repeat(64), publisher: "CN=Microsoft", signer: "T" };
  const host = setupExtension({ attachProbe: async () => [], launchProbe: async () => { throw new Error("classic probe failed"); }, launchCandidates: [other, notepad] });
  try {
    writeFileSync(path.join(host.root, "helper.exe"), "MZ");
    const settingsPath = path.join(host.root, "agent", "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ workflow: { appPilot: { version: 4, enabled: true, mode: "beta", launchCatalog: { version: 2, revision: 1, entries: [entry] } } } }));
    await host.commands["app-pilot"].handler("apps repair notepad", host.ctx);
    assert.match(host.ctx.ui.notices.at(-1), /repaired catalog entry notepad/u);
    const written = JSON.parse(readFileSync(settingsPath, "utf8"));
    assert.equal(written.workflow.appPilot.launchCatalog.entries[0].descriptor.packageFamily, notepad.packageFamily, "the logical app wins over the first discovered package");
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("a click resolves from a validated node or bounded coordinates", () => {
  const view = { contentRect: { x: 100, y: 100, width: 200, height: 100 } };
  const nodes = new Map<string, any>([
    ["n1", { depth: 0, controlType: "Button", bounds: { x: 110, y: 110, width: 20, height: 10 }, password: false, offscreen: false }],
    ["n2", { depth: 0, controlType: "Edit", bounds: null, password: true, offscreen: false }],
  ]);
  const byNode = resolveClickPoint(view, nodes, { nodeId: "n1" });
  assert.equal(byNode.ok, true);
  if (byNode.ok) assert.deepEqual(byNode.point, { x: 120, y: 115 });
  const password = resolveClickPoint(view, nodes, { nodeId: "n2" });
  assert.equal(password.ok, false);
  if (!password.ok) assert.equal(password.code, "NODE_UNUSABLE");
  assert.equal(resolveClickPoint(view, nodes, { x: 150, y: 150 }).ok, true);
  assert.equal(resolveClickPoint(view, nodes, { x: 50, y: 150 }).ok, false);
  const none = resolveClickPoint(view, nodes, {});
  assert.equal(none.ok, false);
  if (!none.ok) assert.equal(none.code, "NODE_REQUIRED");
});

test("M1 zero-setup standalone order: truthful status, launch refusal, mode split on selection and background observe", async () => {
  const f = attachFixture("notepad.exe");
  const docRef = "d".repeat(64);
  const controlRef = "e".repeat(64);
  const targetIdentity = targetIdentityOf({ app: "notepad", processId: 4242, processStartUtcTicks: "639323863735457172", windowHandle: "77" });
  const family = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
  const aumid = `${family}!App`;
  const fullName = "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe";
  const catalogEntry = buildLaunchCatalogEntry(
    { id: "notepad", entryId: "notepad", appId: "notepad", displayName: "Notepad", identityKind: "packaged", packageFamily: family, applicationUserModelId: aumid },
    { packageFullName: fullName, packageFamily: family, applicationUserModelId: aumid, packagePublisher: "CN=Microsoft", packageIdentityDigest: packageIdentityDigest(fullName, family, aumid, "CN=Microsoft"), publisher: "CN=Microsoft", signer: "ABCDEF" },
    1,
  );
  const catalog = { version: 2, revision: 1, entries: [catalogEntry], digest: "c".repeat(64) };
  let created = 0;
  const launchProcess = {
    async create() { created += 1; throw new Error("unqualified launch must create no process"); },
    async inspect() { return undefined; },
    async windows() { return []; },
    async stop() {},
    async proveStopped() { return true; },
  };
  let factories = 0;
  const portCalls: string[] = [];
  const port = {
    async hello() { return { method: "local-uia", version: 1, capabilities: {}, zeroGrant: true as const }; },
    async status() { return { grants: 0 as const, method: "local-uia", supportedOperations: [] as readonly string[] }; },
    async inspect() {
      portCalls.push("inspect");
      return { targetIdentity, documentRef: docRef, controlRef, controlType: "ControlType.Edit", unique: true, writable: true, empty: true, password: false, modal: false, valueLength: 0, valueDigest: createHash("sha256").update("").digest("hex"), ancestryDigest: "f".repeat(64), observedAtMonoMs: Date.now(), expiresAtMonoMs: Date.now() + 60_000 };
    },
    async reserve() { portCalls.push("reserve"); throw new Error("unqualified route must not reserve"); },
    async actSetEmptyText() { portCalls.push("act-set-empty-text"); throw new Error("unqualified route must not act"); },
    async compare() { portCalls.push("compare"); throw new Error("unqualified route must not compare"); },
    async verify() { portCalls.push("verify"); throw new Error("unqualified route must not verify"); },
    async cancel() { portCalls.push("cancel"); throw new Error("unqualified route must not cancel"); },
    async release() { portCalls.push("release"); throw new Error("unqualified route must not release"); },
    async close() { portCalls.push("close"); },
  };
  const events: string[] = [];
  const driver = {
    exclusionMethod: "cooperative-fixture" as const,
    crossProcess: {
      async acquire() { events.push("owner-acquire"); return { ok: false as const, code: "RESERVATION_BUSY" }; },
      async renew() { return true; },
      async release() { events.push("owner-release"); return { ok: true as const, verified: true as const }; },
      async inspect() { return { owned: false }; },
    },
    emergencyControlAvailable: async () => true,
    async persistIntent() { events.push("persist-intent"); return true; },
    async reserve() { events.push("native-reserve"); throw new Error("unqualified route must not reserve"); },
    async fence() { events.push("fence"); },
    async quiesce() { events.push("quiesce"); return { ok: true as const }; },
    async release() { events.push("native-release"); return { ok: false as const, code: "UNEXPECTED_RELEASE", uncertain: true as const }; },
    async recover() { events.push("recover"); return { recovered: false as const }; },
  };
  const host = setupExtension({
    productionRoute: true,
    mode: "beta",
    attachProbe: async () => [f.record],
    targetProbe: async () => [f.record],
    launchCatalog: catalog,
    launchProcess,
    launchPackaged: {
      async running() { return { processId: 9100, processStartUtcTicks: "638000000000000000" }; },
      async activate() { throw new Error("already-running fixture must not activate"); },
      async inspect() { return undefined; },
      async windows() { return []; },
      async stop() {},
      async proveStopped() { return true; },
    },
    localSemanticPort: () => { factories += 1; return port; },
    reservationDriver: driver,
  });
  try {
    writeFileSync(path.join(host.root, "helper.exe"), Buffer.from([0x4d, 0x5a, 0x00, 0x00]));

    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    const descriptor = status.details.descriptor;
    assert.equal(status.details.diagnostics.localRouteSupport.status, "available");
    for (const id of ["desktop.observe", "desktop.capture", "desktop.native-action"]) {
      const capability = descriptor.capabilities.find((item: any) => item.id === id);
      assert.equal(capability?.state, "unavailable", `${id} is unavailable before a live target grant`);
      assert.match(capability?.reason ?? "", /EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED/u);
    }
    assert.equal(descriptor.routeAvailability.firstCause?.action, "observe");
    assert.equal(descriptor.routeAvailability.firstCause?.code, "EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED");
    assert.equal(descriptor.routeAvailability.operations.find((item: any) => item.action === "observe")?.available, false);

    const apps = await host.tools.app_pilot_apps.execute("apps", {}, undefined, undefined, host.ctx);
    assert.equal(apps.details.status, "unavailable");
    assert.equal(apps.details.code, "NO_ACTIVE_TARGET_GRANT");

    const launched = await host.tools.app_pilot_launch.execute("launch", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(launched.details.status, "blocked");
    assert.equal(launched.details.code, "LAUNCH_HANDOFF_REQUIRES_ATTACH");
    assert.equal(launched.details.delivery, "none");
    assert.match(launched.content[0].text, /already running|select_target/u);
    assert.equal(created, 0, "an already-running app creates no process");
    assert.equal(factories, 0, "launch starts no semantic worker");
    assert.deepEqual(portCalls, []);
    assert.deepEqual(events, []);

    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    assert.ok(Array.isArray(selected.details.grantedOperations) && selected.details.grantedOperations.includes("observe"));
    assert.ok(selected.details.backgroundOperations.includes("observe"));
    assert.ok(selected.details.backgroundOperations.includes("setText"));
    assert.ok(selected.details.foregroundOperations.includes("type"));
    assert.ok(selected.details.foregroundOperations.includes("click"));
    assert.equal(selected.details.routes["background-uia"].available, true);
    assert.equal(selected.details.routes["foreground-takeover"].needsForegroundApproval, true);
    assert.equal(selected.details.route, "local-uia");
    assert.equal(selected.details.readiness, "executable");
    const statusAfterLaunch = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    assert.equal(statusAfterLaunch.details.descriptor.routeAvailability.firstCause?.action, "launch", "earliest refused call is launch");
    const planned = await host.tools.app_pilot_plan.execute("plan", { plan: { goal: "Observe the editor", steps: [{ description: "Observe the editor", actions: ["observe"], postcondition: "the editor is observed" }] } }, undefined, undefined, host.ctx);
    assert.equal(planned.details.code, "approved", planned.content[0].text);

    const promptsBeforeStart = host.ctx.ui.prompts.length;
    const started = await host.tools.app_pilot_step.execute("start", { action: "start" }, undefined, undefined, host.ctx);
    assert.equal(started.details.code, "running", "starting an approved step is not route-gated");
    assert.equal(host.ctx.ui.prompts.length, promptsBeforeStart);
    assert.equal(factories, 0);
    assert.deepEqual(portCalls, []);
    assert.deepEqual(events, []);
    assert.equal(created, 0);

    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.equal(observed.details.method, "local-uia");
    assert.equal(observed.details.mode, "background-uia");
    assert.equal(factories, 1, "the local semantic worker starts lazily only on observe");
    assert.deepEqual(portCalls, ["inspect"]);
    assert.deepEqual(events, [], "background observe takes no target reservation or foreground input");
  } finally {
    host.dispose();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
