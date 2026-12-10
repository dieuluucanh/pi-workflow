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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { APP_PILOT_CONTRACT_VERSION } from "../contracts.ts";
import { createAppPilotExtensionForTest } from "../index.ts";
import { AppPilotExecutionJournal } from "../execution-journal.ts";
import { AppPilotSessionRuntime } from "../runtime.ts";
import { AppPilotStandaloneTaskService, canonicalEffectAction, type AppPilotStandaloneHostFacts } from "../standalone-task.ts";
import { canonicalWindowsInputPayload } from "../windows-backend.ts";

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

function setupExtension(options: Readonly<{ model?: Model; apiKey?: () => Promise<string | undefined>; attachProbe?: any; targetProbe?: any; select?: (question: string, labels: string[]) => string | undefined; vision?: { endpoint: string; model: string; provider: string } }> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-row3-fixture-"));
  const settingsPaths = { global: path.join(root, "agent", "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  mkdirSync(path.dirname(settingsPaths.global), { recursive: true });
  mkdirSync(path.dirname(settingsPaths.project), { recursive: true });
  writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { version: 4, enabled: true, ...(options.vision ? { vision: options.vision } : {}) } } }));
  writeFileSync(settingsPaths.project, JSON.stringify({ workflow: { appPilot: { enabled: true } } }));
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const model = options.model ?? { provider: "provider-a", id: "vision-a", input: ["text", "image"] };
  const ctx: any = {
    hasUI: true,
    cwd: "C:/project",
    model,
    modelRegistry: { getApiKeyForProvider: options.apiKey ?? (async () => "test-auth") },
    signal: undefined,
    sessionManager: { getSessionId: () => "session-row3", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts: [] as any[], notices: [] as string[], async confirm(title: string, message: string) { this.prompts.push({ title, message }); return true; }, async select(question: string, labels: string[]) { return options.select ? options.select(question, labels) : labels[0]; }, notify(message: string) { this.notices.push(message); } },
  };
  const extension = createAppPilotExtensionForTest({
    settingsPaths,
    helperPath: path.join(root, "helper.exe"),
    executableDigest: DIGEST,
    spawnProcess: (() => { throw new Error("fixture helper unavailable"); }) as never,
    humanUI: { hasUI: true, async confirm(prompt: any) { return ctx.ui.confirm(prompt.title, prompt.message); } },
    ...(options.attachProbe ? { attachProbe: options.attachProbe } : {}),
    ...(options.targetProbe ? { targetProbe: options.targetProbe } : {}),
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on() {}, appendEntry() {} } as never);
  return { root, tools, commands, ctx, dispose() { rmSync(root, { recursive: true, force: true }); } };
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
    revisionKey: "plan-fixture@r1#sha256:" + "c".repeat(64),
    destination: { provider: "provider-a", model: "vision-a", origin: null },
  } as never;
  assert.equal(canonicalEffectAction(plan, "capture", "observe", "step-open"), "capture:provider-a/vision-a");
  assert.equal(canonicalEffectAction(plan, "capture", "capture", "step-open"), "capture:provider-a/vision-a");
  assert.equal(canonicalEffectAction(plan, "native-action", "click", "step-open"), undefined, "no generic operation-only input approval");
  assert.match(canonicalEffectAction(plan, "native-action", "click", "step-open", { action: "click", point: { x: 1, y: 2 } })!, /^native-input plan-fixture@r1#sha256:[a-f0-9]{64} step-open sha256:[a-f0-9]{64}$/);
});

function attachFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "app-pilot-attach-fixture-"));
  const executable = path.join(dir, "fixture.exe");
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

test("text-only attach without a configured broker refuses before any human grant", async () => {
  const f = attachFixture();
  const host = setupExtension({ model: { provider: "provider-a", id: "text-a", input: ["text"] }, attachProbe: async () => [f.record], targetProbe: async () => [f.record] });
  try {
    await host.commands["app-pilot"].handler("attach 4242", host.ctx);
    assert.match(host.ctx.ui.notices.at(-1), /capture needs an image-capable/);
    assert.equal(host.ctx.ui.prompts.length, 0);
  } finally { host.dispose(); rmSync(f.dir, { recursive: true, force: true }); }
});

test("beta status is explicit, bounded, and never claims durability", async () => {
  const host = setupExtension();
  try {
    const status = await host.tools.app_pilot_status.execute("status", {}, undefined, undefined, host.ctx);
    const beta = status.details.diagnostics.beta;
    assert.equal(beta.mode, "off");
    assert.equal(beta.approval, "per-action");
    assert.equal(beta.label, "off");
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
