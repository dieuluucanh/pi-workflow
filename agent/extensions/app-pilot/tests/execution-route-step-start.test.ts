/**
 * Row 1 regression for the 2026-12-18 16:08 session: starting an approved step is
 * bookkeeping and must not ask the execution-route authority or perform a side effect.
 * Only real effect boundaries (observe/capture/input/launch/disclosure) ask the route,
 * and an unqualified effect must still fail closed before any spawn/focus/UIA call.
 *
 * Everything here is synthetic: no helper process, provider connection, GUI, capture
 * or native input is created.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_PILOT_CONTRACT_VERSION } from "../contracts.ts";
import { createExperimentalTestRouteAuthority } from "../execution-route.ts";
import { createAppPilotExtensionForTest } from "../index.ts";
import { FakeNativeCaptureProcess } from "./sdk-native-fixture.ts";

const DIGEST = "b".repeat(64);

function fixtureScope(appId = "fixture", executable = "C:/Apps/fixture.exe") {
  return {
    appId,
    executable,
    processId: 42,
    processStartTime: 1234,
    data: ["fixture-data"],
    capturePolicy: { windowHandle: "42", bounds: { x: -10, y: 20, width: 100, height: 80, dpiX: 144, dpiY: 120 }, regions: [{ x: 0, y: 20, width: 1, height: 1 }], coverage: "human-defined-app-regions" as const },
    origins: ["https://fixture.test"],
    operations: ["observe", "capture", "type", "click"] as const,
    lifetimeMs: 60_000,
  };
}

function planInput(appId = "fixture") {
  return {
    contractVersion: APP_PILOT_CONTRACT_VERSION,
    planId: "plan-1608",
    revision: 1,
    target: { appId, targetId: appId, executableDigest: DIGEST, intent: "Observe the approved fixture and type the literal token." },
    destination: { provider: "provider-a", model: "vision-a", origin: null },
    steps: [
      { stepId: "step-run", targetIntent: "Observe then type the token.", expectedPostconditions: ["The approved fixture is observed"], actionCeiling: ["observe", "type"], effectCeiling: ["capture", "native-action"], timeCeilingMs: 30_000 },
    ],
    timeCeilingMs: 60_000,
  };
}

function createHost(options: Readonly<{
  experimentalRoute?: boolean;
  attachProbe?: () => Promise<any[]>;
  targetProbe?: () => Promise<any[]>;
  spawnProcess?: (executable: string, args: string[]) => any;
}> = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-row1-route-"));
  const settingsPaths = { global: path.join(root, "agent", "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  mkdirSync(path.dirname(settingsPaths.global), { recursive: true });
  mkdirSync(path.dirname(settingsPaths.project), { recursive: true });
  writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { version: 4, enabled: true, mode: "beta", approval: "session", beta: { sessionMinutes: 15, sessionActions: 40 } } } }));
  writeFileSync(settingsPaths.project, JSON.stringify({}));
  const helperPath = path.join(root, "helper.exe");
  writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const spawns = { count: 0 };
  const ctx: any = {
    hasUI: true,
    cwd: "C:/project",
    model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] },
    modelRegistry: { getApiKeyForProvider: async () => "test-auth" },
    signal: undefined,
    sessionManager: { getSessionId: () => "session-1608", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts: [] as any[], notices: [] as string[], async confirm(title: string, message: string) { this.prompts.push({ title, message }); return true; }, async select(_question: string, labels: string[]) { return labels[0]; }, notify(message: string) { this.notices.push(message); } },
  };
  const spawnProcess = ((executable: string, args: string[]) => {
    spawns.count += 1;
    if (options.spawnProcess) return options.spawnProcess(executable, args);
    throw new Error("fixture helper must not spawn for an unqualified route");
  }) as never;
  const extension = createAppPilotExtensionForTest({
    settingsPaths,
    helperPath,
    executableDigest: DIGEST,
    spawnProcess,
    humanUI: { hasUI: true, async confirm(prompt: any) { return ctx.ui.confirm(prompt.title, prompt.message); } },
    ...(options.experimentalRoute ? {
      executionRoute: (generation: string) => createExperimentalTestRouteAuthority({ generation, operations: ["inspect"], semantics: ["inspect"] }).authority,
    } : {}),
    ...(options.attachProbe ? { attachProbe: options.attachProbe } : {}),
    ...(options.targetProbe ? { targetProbe: options.targetProbe } : {}),
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on() {}, appendEntry() {} } as never);
  return { root, tools, commands, ctx, spawns, dispose() { rmSync(root, { recursive: true, force: true }); } };
}

function attachFixture(root: string) {
  const executable = path.join(root, "fixture.exe");
  writeFileSync(executable, "MZ attach fixture");
  const digest = createHash("sha256").update("MZ attach fixture").digest("hex");
  const record = { processId: 4242, processStartTime: "639323863735457172", processStartIso: new Date("2026-12-09T04:12:53.545Z").toISOString(), executable, elevated: false, windows: [{ windowHandle: "77", x: 0, y: 0, width: 100, height: 80, dpiX: 96, dpiY: 96 }] };
  return { executable, digest, record };
}

test("16:08 regression: select target, approved plan and step start succeed with no route decision or side effect; unqualified observe/input fail closed", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-row1-attach-"));
  const attach = attachFixture(root);
  const host = createHost({ attachProbe: async () => [attach.record], targetProbe: async () => [attach.record] });
  try {
    const selected = await host.tools.app_pilot_select_target.execute("select", { app: "fixture" }, undefined, undefined, host.ctx);
    assert.equal(selected.details.status, "ok", selected.content[0].text);
    assert.equal(selected.details.appId, "fixture");

    const plan = planInput("fixture");
    const sealed = await host.tools.app_pilot_plan.execute("seal", { plan }, undefined, undefined, host.ctx);
    assert.equal(sealed.details.code, "approved", sealed.content[0].text);

    const promptsBeforeStart = host.ctx.ui.prompts.length;
    const started = await host.tools.app_pilot_step.execute("start", { action: "start", stepId: "step-run" }, undefined, undefined, host.ctx);
    assert.equal(started.details.code, "running", "starting an approved step must not be route-gated");
    const startedPayload = JSON.parse(started.content[0].text);
    assert.equal(startedPayload.status.phase, "running");
    assert.equal(startedPayload.progress.activeStepId, "step-run");
    assert.equal(host.spawns.count, 0, "step start performs no spawn");
    assert.equal(host.ctx.ui.prompts.length, promptsBeforeStart, "step start asks no human confirmation");

    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "blocked");
    assert.equal(observed.details.code, "CONCURRENT_USE_UNSUPPORTED");
    assert.equal(observed.details.delivery, "none");
    assert.equal(host.spawns.count, 0, "unqualified observe refuses before any helper spawn/UIA call");

    // M4 zero-setup foreground typing still needs a fresh model-seen view; without one the
    // input refuses before any helper spawn, focus, lease prompt or native admission.
    const input = await host.tools.app_pilot_input.execute("input", { action: "type", text: "token" }, undefined, undefined, host.ctx);
    assert.equal(input.details.status, "blocked");
    assert.equal(input.details.code, "REFRESH_REQUIRED", "typed input requires a fresh model-seen view before foreground dispatch");
    assert.equal(input.details.delivery, "none");
    assert.equal(host.spawns.count, 0, "unqualified input refuses before any helper spawn/focus call");
    assert.equal(host.ctx.ui.prompts.length, promptsBeforeStart, "unqualified effects ask no human confirmation");

    const report = await host.tools.app_pilot_report.execute("report", {}, undefined, undefined, host.ctx);
    const payload = JSON.parse(report.content[0].text);
    assert.equal(payload.report.plan.activeStepId, "step-run", "the approved active step is preserved after the refused effects");
    assert.equal(payload.diagnostics.beta.lastRefusal, "CONCURRENT_USE_UNSUPPORTED", "the unqualified observe refusal remains the last logged refusal");
  } finally {
    host.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unqualified typed input still refuses at its route boundary after a qualified observe created a view", async () => {
  let process: FakeNativeCaptureProcess | undefined;
  const host = createHost({
    experimentalRoute: true,
    spawnProcess: () => {
      process = new FakeNativeCaptureProcess();
      return process;
    },
  });
  try {
    await host.commands["app-pilot"].handler(`authorize ${JSON.stringify(fixtureScope())}`, host.ctx);
    const sealed = await host.tools.app_pilot_plan.execute("seal", { plan: planInput() }, undefined, undefined, host.ctx);
    assert.equal(sealed.details.code, "approved", sealed.content[0].text);
    const started = await host.tools.app_pilot_step.execute("start", { action: "start", stepId: "step-run" }, undefined, undefined, host.ctx);
    assert.equal(started.details.code, "running");
    assert.equal(host.spawns.count, 0, "step start alone neither asks the route nor spawns");

    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    assert.equal(typeof observed.details.viewId, "string");
    assert.equal(host.spawns.count, 1, "only observe crossed the spawn boundary");
    const admissionsAfterObserve = process?.admissions.length ?? 0;

    const proposed = await host.tools.app_pilot_propose.execute("propose", { effect: "native-action", operation: "type", stepId: "step-run", text: "token" }, undefined, undefined, host.ctx);
    assert.equal(proposed.details.code, "EFFECT_PROPOSED", proposed.content[0].text);
    const input = await host.tools.app_pilot_input.execute("input", { action: "type", text: "token", viewId: observed.details.viewId }, undefined, undefined, host.ctx);
    assert.equal(input.details.status, "blocked");
    assert.equal(input.details.code, "CONCURRENT_USE_UNSUPPORTED", "the unqualified foreground route refuses typed input at its route boundary");
    assert.equal(input.details.delivery, "none");
    assert.equal(host.spawns.count, 1, "typed input does not spawn a second helper or reach focus");
    assert.equal(process?.admissions.length ?? 0, admissionsAfterObserve, "no native input admission was dispatched");
  } finally {
    host.dispose();
  }
});
