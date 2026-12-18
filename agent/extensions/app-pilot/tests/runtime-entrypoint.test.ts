import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { createAppPilotExtensionForTest } from "../index.ts";
import { APP_PILOT_RUNTIME_VERSION, AppPilotSessionRuntime, createAppPilotNodeCapabilityFactory, createTrustedAppPilotTaskRuntime, focusRefusalCode } from "../runtime.ts";
import { AppPilotSupportTrace } from "../support-trace.ts";
import { createExperimentalTestRouteAuthority } from "../execution-route.ts";
import type { RuntimeHost } from "../runtime.ts";
import type { AppPilotOperation } from "../consent.ts";
import { encodeFrame, FrameDecoder, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, parseRequest } from "../protocol.ts";
import { NativeGrantWireVerifier, type NativeGrantWire } from "../native-grant-wire.ts";
import { currentNativeTicks, FakeNativeCaptureProcess, fakeObservationPayload, syntheticPng } from "./sdk-native-fixture.ts";
import { NATIVE_PROTOCOL_VERSION, type AdmissionOutcome, type AdmissionReceipt, type GrantInitialization, type GuardianArm } from "../native-wire.ts";
import { APP_PILOT_WINDOWS_INPUT_POLICY } from "../input-binding.ts";
import { canonicalWindowsInputPayload, canonicalWireApp } from "../windows-backend.ts";
import { windowsProcessStartTicks } from "../windows-launch.ts";

const scope = { appId: "fixture", executable: "C:/Apps/fixture.exe", processId: 42, processStartTime: 1234, data: ["fixture-data"], capturePolicy: { windowHandle: "18446744073709551615", bounds: { x: -10, y: 20, width: 100, height: 80, dpiX: 144, dpiY: 120 }, regions: [{ x: 0, y: 20, width: 1, height: 1 }], coverage: "human-defined-app-regions" as const }, origins: ["https://fixture.test"], operations: ["observe", "capture", "click"] as const, lifetimeMs: 60_000 };
const fakeObservedFrameId = createHash("sha256").update("18446744073709551615|9223372036854775807|-10|20|100|80|144|120").digest("hex");
const setupRoots = new Set<string>();
process.once("exit", () => { for (const root of setupRoots) rmSync(root, { recursive: true, force: true }); });
function setup(hasUI = true) {
  const tools: Record<string, any> = {}, commands: Record<string, any> = {}, events: Record<string, Function> = {};
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-entry-fixture-")); setupRoots.add(root);
  const settingsPaths = { global: path.join(root, "agent", "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  mkdirSync(path.dirname(settingsPaths.global), { recursive: true }); mkdirSync(path.dirname(settingsPaths.project), { recursive: true });
  writeFileSync(settingsPaths.project, JSON.stringify({ workflow: { appPilot: { enabled: true } } }));
  writeFileSync(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { enabled: true, vision: { endpoint: "https://broker.test/v1/chat/completions", provider: "provider-b", model: "vision-b" } } } }));
  let session = "session-a", cwd = "C:/project", branch: string | null = "branch-a";
  const ctx: any = { hasUI, cwd, model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] }, modelRegistry: { async getApiKeyForProvider() { return "test-auth"; } }, signal: undefined, sessionManager: { getSessionId: () => session, getCwd: () => cwd, getBranchId: () => branch, getEntries: () => [], getBranch: () => [] }, ui: { prompts: [] as any[], notices: [] as string[], async confirm(title: string, message: string) { this.prompts.push({ title, message }); return true; }, notify(message: string) { this.notices.push(message); } } };
  const extension = createAppPilotExtensionForTest({ settingsPaths, helperPath: path.join(root, "helper.exe"), experimentalRoute: true, spawnProcess: (() => { throw new Error("fixture helper unavailable"); }) as any, humanUI: { hasUI, async confirm(prompt: any) { return ctx.ui.confirm(prompt.title, prompt.message); } } as any });
  extension({ registerTool(t: any) { tools[t.name] = t; }, registerCommand(n: string, c: any) { commands[n] = c; }, on(n: string, cb: Function) { events[n] = cb; } } as never);
  return { tools, commands, events, ctx, root, settingsPaths, setSession(v: string) { session = v; }, setCwd(v: string) { cwd = v; }, setBranch(v: string) { branch = v; } };
}
const cmd = (scopeValue: unknown = scope) => `authorize ${JSON.stringify(scopeValue)}`;

test("session shutdown silently restores an orphan connect manifest owned by this process", async () => {
  const host = setup();
  const manifestDir = path.join(host.root, "agent", "runtime", "app-pilot", "connect-undo");
  mkdirSync(manifestDir, { recursive: true });
  const written = { enabled: true, marker: "written" };
  writeFileSync(host.settingsPaths.global, JSON.stringify({ workflow: { appPilot: written } }));
  const ownerTicks = await windowsProcessStartTicks(process.pid);
  const manifestPath = path.join(manifestDir, "session-a.json");
  writeFileSync(manifestPath, JSON.stringify({ version: 1, sessionId: "session-a", settingsPath: host.settingsPaths.global, prior: { enabled: true, marker: "prior" }, written, writtenDigest: createHash("sha256").update(JSON.stringify(written)).digest("hex"), createdAt: Date.now(), ownerPid: process.pid, ownerStartUtcTicks: ownerTicks }));
  const prompts = host.ctx.ui.prompts.length, notices = host.ctx.ui.notices.length;
  await host.events.session_shutdown({ reason: "quit" }, host.ctx);
  assert.equal(host.ctx.ui.prompts.length, prompts, "no confirmation dialog during shutdown");
  assert.equal(host.ctx.ui.notices.length, notices, "no notification during shutdown");
  assert.equal(JSON.parse(readFileSync(host.settingsPaths.global, "utf8")).workflow.appPilot.marker, "prior");
  assert.equal(existsSync(manifestPath), false);
  await host.events.session_shutdown({ reason: "quit" }, host.ctx);
  assert.equal(host.ctx.ui.prompts.length, prompts, "a second shutdown is a no-op");
});

test("persisted enabled=false blocks authorization and native factory launch", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-disabled-"));
  try {
    const settingsPaths = { global: path.join(root, "agent", "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
    await import("node:fs/promises").then(({ mkdir }) => Promise.all([mkdir(path.dirname(settingsPaths.global), { recursive: true }), mkdir(path.dirname(settingsPaths.project), { recursive: true })]));
    await writeFile(settingsPaths.project, JSON.stringify({ workflow: { appPilot: { enabled: false } } }));
    let spawned = 0;
    const native = FakeNativeCaptureProcess as any;
    const tools: Record<string, any> = {}, commands: Record<string, any> = {};
    const extension = createAppPilotExtensionForTest({ settingsPaths, helperPath: path.join(root, "unused.exe"), experimentalRoute: true, spawnProcess: (() => { spawned++; return new native(); }) as any, humanUI: { hasUI: true, async confirm() { throw new Error("must not prompt"); } } });
    extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on() {} } as never);
    const host = setup();
    await commands["app-pilot"].handler(cmd(), host.ctx);
    assert.match(host.ctx.ui.notices.at(-1), /disabled/);
    const capture = await tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
    assert.equal(capture.details.status, "blocked");
    assert.equal(spawned, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("actual /app-pilot entrypoint displays the proposed scope and obtains approval only from Pi UI", async () => {
  const host = setup(); await host.commands["app-pilot"].handler(cmd(), host.ctx);
  assert.equal(host.ctx.ui.prompts.length, 1);
  const prompt = host.ctx.ui.prompts[0];
  for (const expected of ["fixture", "C:/Apps/fixture.exe", "fixture-data", "observe, capture, click", "provider-a / vision-a", "1 minute"]) assert.match(prompt.message, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(prompt.message, /session-a/); assert.match(prompt.message, /Human-defined privacy policy: exact HWND 18446744073709551615/); assert.match(prompt.message, /physical screen-pixel regions \(0,20,1,1\)/); assert.match(prompt.message, /automatic helper password\/protected rectangles/); assert.match(prompt.message, /non-HWND overlay\/custom canvas/); assert.match(host.ctx.ui.notices[0], /Human authorization recorded/); assert.doesNotMatch(host.ctx.ui.notices[0], /grant id|handle/i);
});
test("registered tools use scoped grant state, truthful evidence, and real helper preflight rather than placeholders", async () => {
  const host = setup();
  const apps = await host.tools.app_pilot_apps.execute("apps", {}, undefined, undefined, host.ctx);
  assert.match(apps.content[0].text, /no current authorized target scope/);
  const capture = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
  assert.match(capture.content[0].text, /no live human grant/);
  assert.notEqual(capture.details?.code, "OPERATION_NOT_IMPLEMENTED");
  const evidence = await host.tools.app_pilot_evidence.execute("evidence", {}, undefined, undefined, host.ctx);
  assert.match(evidence.content[0].text, /no current scoped authority/);
  assert.equal(evidence.details?.status, "blocked");
  await host.commands["app-pilot"].handler(cmd(), host.ctx);
  const scoped = await host.tools.app_pilot_apps.execute("apps", {}, undefined, undefined, host.ctx);
  const parsed = JSON.parse(scoped.content[0].text);
  assert.equal(parsed.source, "human-authorized-scope-not-os-observation");
  assert.equal(parsed.targets[0].appId, "fixture");
  assert.doesNotMatch(scoped.content[0].text, /observed|windowHandle/i);
  const unavailable = await host.tools.app_pilot_capture.execute("capture", {}, undefined, undefined, host.ctx);
  assert.match(unavailable.content[0].text, /helper failed to start before any native effect|trusted packaged native helper is unavailable|native capture is unavailable/);
  assert.notEqual(unavailable.details?.code, "OPERATION_NOT_IMPLEMENTED");
});
test("forged identity/approval fields and noninteractive UI cannot enter grant issuance", async () => {
  const forged = setup(); await forged.commands["app-pilot"].handler(cmd({ ...scope, approved: true, task: { rootId: "forged" } }), forged.ctx);
  assert.equal(forged.ctx.ui.prompts.length, 0); assert.match(forged.ctx.ui.notices.at(-1), /denied/);
  const headless = setup(false); await headless.commands["app-pilot"].handler(cmd(), headless.ctx); assert.equal(headless.ctx.ui.prompts.length, 0); assert.match(headless.ctx.ui.notices.at(-1), /denied/);
});
test("authorization preflight rejects non-vision and unauthenticated active providers without fallback", async () => {
  const noVision = setup(); noVision.ctx.model.input = ["text"];
  await noVision.commands["app-pilot"].handler(cmd(), noVision.ctx);
  assert.equal(noVision.ctx.ui.prompts.length, 0); assert.match(noVision.ctx.ui.notices.at(-1), /does not advertise image input/);
  const noAuth = setup(); noAuth.ctx.modelRegistry.getApiKeyForProvider = async () => undefined;
  await noAuth.commands["app-pilot"].handler(cmd(), noAuth.ctx);
  assert.equal(noAuth.ctx.ui.prompts.length, 0); assert.match(noAuth.ctx.ui.notices.at(-1), /authentication is unavailable/);
});
test("session lifecycle retires private state and a later authorization uses a fresh runtime dialog", async () => {
  const host = setup(); await host.commands["app-pilot"].handler(cmd(), host.ctx); host.events.session_start(); await host.commands["app-pilot"].handler(cmd(), host.ctx);
  assert.equal(host.ctx.ui.prompts.length, 2); assert.match(host.ctx.ui.notices.at(-1), /Human authorization recorded/);
});
test("session, branch, cwd, provider, and model drift while the genuine dialog is pending denies issuance", async () => {
  for (const mutate of [(h: ReturnType<typeof setup>) => h.setSession("session-b"), (h: ReturnType<typeof setup>) => h.setBranch("branch-b"), (h: ReturnType<typeof setup>) => h.setCwd("C:/other"), (h: ReturnType<typeof setup>) => { h.ctx.model = { provider: "provider-b", id: "vision-a" }; }, (h: ReturnType<typeof setup>) => { h.ctx.model = { provider: "provider-a", id: "vision-b" }; }]) {
    const host = setup(); let finish!: (ok: boolean) => void;
    host.ctx.ui.confirm = async function (title: string, message: string) { this.prompts.push({ title, message }); return await new Promise<boolean>(resolve => { finish = resolve; }); };
    const pending = host.commands["app-pilot"].handler(cmd(), host.ctx); await new Promise(resolve => setImmediate(resolve)); mutate(host); finish(true); await pending;
    assert.match(host.ctx.ui.notices.at(-1), /denied/);
  }
});
test("actual registered capture/evidence tools keep redacted bytes in owned evidence and never project pixels into tool output", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-registered-evidence-")), helperPath = path.join(dir, "helper.exe");
  const tempBefore = new Set((await readdir(os.tmpdir())).filter(name => name.startsWith("app-pilot-evidence-")));
  const native = new FakeNativeCaptureProcess(), tools: Record<string, any> = {}, commands: Record<string, any> = {}, entries: any[] = [];
  try {
    await writeFile(helperPath, "MZ fixture");
    const settingsPaths = { global: path.join(dir, "agent", "settings.json"), project: path.join(dir, ".pi", "settings.json") };
    await import("node:fs/promises").then(({ mkdir }) => Promise.all([mkdir(path.dirname(settingsPaths.global), { recursive: true }), mkdir(path.dirname(settingsPaths.project), { recursive: true })]));
    await writeFile(settingsPaths.project, JSON.stringify({ workflow: { appPilot: { enabled: true, evidenceRetentionDays: 1, evidenceMaxMiB: 1 } } }));
    await writeFile(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { enabled: true, vision: { endpoint: "https://broker.test/v1/chat/completions", provider: "provider-b", model: "vision-b" } } } }));
    const extension = createAppPilotExtensionForTest({ settingsPaths, helperPath, experimentalRoute: true, spawnProcess: (() => native) as any, humanUI: { hasUI: true, async confirm() { return true; } } });
    extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on() {}, appendEntry(type: string, data: unknown) { entries.push({ type: "custom", customType: type, data }); } } as never);
    const ctx: any = { hasUI: true, cwd: dir, model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] }, modelRegistry: { async getApiKeyForProvider() { return "test-auth"; } }, sessionManager: { getSessionId: () => "registered-session", getCwd: () => dir, getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => entries }, ui: { async confirm() { return true; }, notify() {} } };
    await commands["app-pilot"].handler(cmd({ ...scope, capturePolicy: { windowHandle: "42", bounds: { x: -1, y: 2, width: 2, height: 2, dpiX: 96, dpiY: 96 }, regions: [{ x: 0, y: 2, width: 1, height: 1 }], coverage: "human-defined-app-regions" } }), ctx);
    const captured = await tools.app_pilot_capture.execute("capture", {}, undefined, undefined, ctx);
    assert.equal(captured.details.status, "ok");
    const nativeBytes = syntheticPng();
    assert.equal(captured.content.some((part: any) => part.type === "image"), false, "owned pixels are never a tool-output image block");
    assert.match(captured.content[0].text, /not projected into tool output/);
    assert.notEqual(captured.details.sha256, createHash("sha256").update(Buffer.from(nativeBytes, "base64")).digest("hex"), "stored bytes are the redacted encoding, never the native source pixels");
    const evidenceId = captured.details.captureId;
    assert.match(evidenceId, /^ev_[a-f0-9]{32}$/);
    assert.ok(entries.some(entry => entry.data.captureId === evidenceId && entry.data.sha256 === captured.details.sha256));
    const fetched = await tools.app_pilot_evidence.execute("evidence", { captureId: evidenceId }, undefined, undefined, ctx);
    assert.equal(fetched.details.status, "ok");
    assert.equal(fetched.content.some((part: any) => part.type === "image"), false, "evidence lookup is metadata-only so no hook or history can forward owned pixels");
    assert.match(fetched.content[0].text, /Metadata only/);
    assert.equal(fetched.details.metadata.captureId, evidenceId);
    assert.equal(fetched.details.metadata.sha256, captured.details.sha256);
    assert.equal(fetched.details.metadata.observedFrameId, captured.details.observedFrameId);
    assert.doesNotMatch(JSON.stringify(fetched.details), /outside\.png|file:\/\//i);
    const traversal = await tools.app_pilot_evidence.execute("evidence", { captureId: "../outside.png" }, undefined, undefined, ctx);
    assert.equal(traversal.details.status, "blocked");
    await commands["app-pilot"].handler("revoke", ctx);
    let tempEntries = await readdir(os.tmpdir());
    for (let i = 0; i < 100 && tempEntries.some(name => name.startsWith("app-pilot-evidence-") && !tempBefore.has(name)); i++) { await new Promise(resolve => setTimeout(resolve, 5)); tempEntries = await readdir(os.tmpdir()); }
    assert.equal(tempEntries.some(name => name.startsWith("app-pilot-evidence-") && !tempBefore.has(name)), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

function runtimeHost(): { host: RuntimeHost; append(): void; setBranch(value: string): void } {
  let session = "s", cwd = "C:/work", branch: string | null = "b", leaf = "tip-1";
  const host: RuntimeHost = { sessionManager: { getSessionId: () => session, getCwd: () => cwd, getBranchId: () => branch, getLeafId: () => leaf } as any, cwd: "C:/work", model: { provider: "p", id: "m" }, executionRoute: (generation) => createExperimentalTestRouteAuthority({ generation }).authority };
  return { host, append() { leaf = `tip-${Number(leaf.slice(4)) + 1}`; }, setBranch(value) { branch = value; } };
}

test("runtime adapter scopes byte lookup and cleanup removes run files without exposing media to parent references", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "app-pilot-runtime-evidence-"));
  try {
    const pair = runtimeHost(); pair.host.evidenceDirectory = base;
    const runtime = new AppPilotSessionRuntime(pair.host, async () => true, undefined, undefined, { enabled: true, maxActionsPerSession: 1, evidenceRetentionDays: 1, evidenceMaxMiB: 1, mode: "off", approval: "per-action", beta: { sessionMinutes: 15, sessionActions: 1 } });
    const grant = await runtime.requestHumanGrant({ ...scope }); assert.equal(grant.granted, true);
    const sourceBytes = syntheticPng(2, 2);
    const imageBounds = { x: -1, y: 2, width: 2, height: 2, dpiX: 96, dpiY: 96 };
    const prepared = await runtime.prepareRedactedCapture({ mimeType: "image/png", bytes: sourceBytes, frameId: "b".repeat(64), capturedAtUtcTicks: "1234", width: 2, height: 2, bounds: imageBounds, privacyMap: { version: 1, frameId: "b".repeat(64), capturedAtUtcTicks: "1234", bounds: imageBounds, regions: [{ x: -1, y: 2, width: 1, height: 1 }], coverage: "uia-only", uncertainty: "non-hwnd-overlay-and-custom-canvas-coverage-unknown" } }, fakeObservedFrameId, undefined, undefined, { windowHandle: "42", bounds: imageBounds, regions: [{ x: 0, y: 2, width: 1, height: 1 }], coverage: "human-defined-app-regions" });
    assert.notEqual(prepared.image.bytes, sourceBytes);
    assert.equal(prepared.evidence.expiresAt - prepared.evidence.createdAt, 24 * 60 * 60 * 1000, "configured retention is applied by the actual evidence store");
    const target = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: scope.origins[0], data: scope.data };
    const cap = createAppPilotNodeCapabilityFactory(runtime), loaded = await cap.lookupEvidence(grant.handle!, prepared.evidence.captureId, target);
    assert.equal(loaded.metadata.sha256, prepared.evidence.sha256);
    assert.equal(loaded.bytes.toString("base64"), prepared.image.bytes); loaded.bytes.fill(0);
    const parentRef = cap.parentSafeReference(prepared.evidence);
    assert.equal(JSON.stringify(parentRef).includes(prepared.image.bytes), false);
    assert.deepEqual(Object.keys(parentRef).sort(), ["actionId", "bounds", "captureId", "createdAt", "frameId", "height", "observedFrameId", "outcome", "sha256", "width"].sort());
    runtime.revoke(grant.handle);
    for (let i = 0; i < 100 && (await readdir(base)).length; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal((await readdir(base)).length, 0, "revoke asynchronously removes managed evidence directory and files");
    assert.throws(() => runtime.listEvidence(), /closed/);
  } finally { await rm(base, { recursive: true, force: true }); }
});
test("selective sanitizer blocks missing, forged/stale, DPI-mismatched and out-of-frame native privacy maps before storage", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "app-pilot-privacy-map-"));
  try {
    const pair = runtimeHost(); pair.host.evidenceDirectory = base; const runtime = new AppPilotSessionRuntime(pair.host, async () => true);
    const bounds = { x: -1, y: 2, width: 2, height: 2, dpiX: 96, dpiY: 96 }, frameId = "c".repeat(64);
    const baseImage: any = { mimeType: "image/png", bytes: syntheticPng(), frameId, capturedAtUtcTicks: "1234", width: 2, height: 2, bounds };
    const policy = { windowHandle: "42", bounds, regions: [{ x: 0, y: 2, width: 1, height: 1 }], coverage: "human-defined-app-regions" as const };
    for (const privacyMap of [undefined, { version: 1, frameId: "d".repeat(64), capturedAtUtcTicks: "1234", bounds, regions: [] }, { version: 1, frameId, capturedAtUtcTicks: "1234", bounds: { ...bounds, dpiX: 120 }, regions: [] }, { version: 1, frameId, capturedAtUtcTicks: "1234", bounds, regions: [{ x: -2, y: 2, width: 1, height: 1 }] }, { version: 1, frameId, capturedAtUtcTicks: "1234", bounds, regions: [], coverage: "unknown", uncertainty: "overlay" }]) {
      await assert.rejects(runtime.prepareRedactedCapture({ ...baseImage, privacyMap }, fakeObservedFrameId, undefined, undefined, policy), /UNSAFE_CAPTURE_BLOCKED/);
      assert.equal((await readdir(base)).length, 0, "invalid required mask context blocks before managed persistence");
    }
    const knownUiaOnly = { ...baseImage, privacyMap: { version: 1 as const, frameId, capturedAtUtcTicks: "1234", bounds, regions: [], coverage: "uia-only" as const, uncertainty: "non-hwnd-overlay-and-custom-canvas-coverage-unknown" as const } };
    await assert.rejects(runtime.prepareRedactedCapture(knownUiaOnly, fakeObservedFrameId), /PRIVACY_COVERAGE_BLOCKED/);
    assert.equal((await readdir(base)).length, 0, "unknown app-specific/overlay coverage blocks before storage");
    // Missing/unknown native coverage is refused even when a fresh human mask exists: the
    // required UIA declaration is not inferred from the human regions.
    for (const incomplete of [{ ...knownUiaOnly.privacyMap, coverage: undefined }, { ...knownUiaOnly.privacyMap, uncertainty: undefined }]) {
      await assert.rejects(runtime.prepareRedactedCapture({ ...baseImage, privacyMap: incomplete }, fakeObservedFrameId, undefined, undefined, policy), /UNSAFE_CAPTURE_BLOCKED/);
      assert.equal((await readdir(base)).length, 0);
    }
    runtime.invalidate();
  } finally { await rm(base, { recursive: true, force: true }); }
});
test("capture cancellation before and during evidence write leaves no owned temporary files", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "app-pilot-cancel-evidence-"));
  try {
    const pair = runtimeHost(); pair.host.evidenceDirectory = base; const runtime = new AppPilotSessionRuntime(pair.host, async () => true);
    const imageBounds = { x: -1, y: 2, width: 2, height: 2, dpiX: 96, dpiY: 96 };
    const image = { mimeType: "image/png", bytes: syntheticPng(2, 2), frameId: "b".repeat(64), capturedAtUtcTicks: "1234", width: 2, height: 2, bounds: imageBounds, privacyMap: { version: 1 as const, frameId: "b".repeat(64), capturedAtUtcTicks: "1234", bounds: imageBounds, regions: [{ x: -1, y: 2, width: 1, height: 1 }], coverage: "uia-only" as const, uncertainty: "non-hwnd-overlay-and-custom-canvas-coverage-unknown" as const } };
    const before = new AbortController(); before.abort();
    await assert.rejects(runtime.prepareRedactedCapture(image, fakeObservedFrameId, undefined, before.signal, { windowHandle: "42", bounds: imageBounds, regions: [{ x: 0, y: 2, width: 1, height: 1 }], coverage: "human-defined-app-regions" }), /UNSAFE_CAPTURE_BLOCKED/);
    assert.equal((await readdir(base)).length, 0);
    const during = new AbortController(), pending = runtime.prepareRedactedCapture(image, fakeObservedFrameId, undefined, during.signal, { windowHandle: "42", bounds: imageBounds, regions: [{ x: 0, y: 2, width: 1, height: 1 }], coverage: "human-defined-app-regions" });
    setImmediate(() => during.abort());
    await assert.rejects(pending, /CAPTURE_CANCELLED/);
    // Cancellation never awaits its own drain from inside a tracked operation; the owning lifecycle drain still
    // has to finish before the managed evidence directory can be observed as cleaned.
    await runtime.stopAndDrain();
    assert.equal((await readdir(base)).length, 0, "post-write abort cleans its evidence directory");
    runtime.invalidate();
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("standalone runtime owns a unique trusted task identity and guards every effect across prep/chunks", async () => {
  const { host } = runtimeHost(); const runtime = new AppPilotSessionRuntime(host, async () => true);
  const another = createTrustedAppPilotTaskRuntime(APP_PILOT_RUNTIME_VERSION, host, { rootId: "workflow-root", taskId: "build-6", attemptId: "attempt-1", sessionId: "s", environmentId: "test-env" }, async () => true, () => true);
  assert.notEqual(runtime.identity.rootId, another.identity.rootId); assert.equal(runtime.identity.taskId, "standalone-app-pilot"); assert.equal(another.identity.taskId, "build-6");
  const grant = await runtime.requestHumanGrant({ ...scope }); assert.equal(grant.granted, true); const capabilities = createAppPilotNodeCapabilityFactory(runtime); let effects = 0;
  const target = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: "https://fixture.test", data: scope.data };
  assert.equal((await capabilities.observe(grant.handle!, target, async () => "frame", async () => { effects++; })).allowed, true);
  assert.equal((await capabilities.disclose(grant.handle!, target, async () => "image", async () => { effects++; })).allowed, true);
  const result = await capabilities.act(grant.handle!, "click", target, async () => "prepared", async (_p, i) => { effects++; if (i === 0) runtime.revoke(grant.handle); }, 3);
  assert.equal(result.allowed, false); assert.equal(effects, 3);
});
test("host identity invalidation and stop/revoke hooks fence stale work; role callback denial blocks effects", async () => {
  const pair = runtimeHost(); let confirm!: (ok: boolean) => void;
  const pendingRuntime = new AppPilotSessionRuntime(pair.host, async () => await new Promise<boolean>(resolve => { confirm = resolve; }));
  const pending = pendingRuntime.requestHumanGrant({ ...scope }); await new Promise(resolve => setImmediate(resolve)); pendingRuntime.invalidate(); confirm(true); assert.equal((await pending).granted, false);
  const denied = new AppPilotSessionRuntime(pair.host, async () => true, () => false); const grant = await denied.requestHumanGrant({ ...scope }); assert.equal(grant.granted, true);
  const context = { effect: "capture" as const, operation: "capture" as const, appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, data: scope.data };
  assert.equal((await denied.adapter.authorize(context, grant.handle!)).reason, "ROLE_CEILING_DENIED"); let stopped = 0; denied.registerStopHook(() => { stopped++; }); denied.revoke(); await denied.stopAndDrain(); assert.equal(stopped, 1); assert.equal((await denied.adapter.authorize(context, grant.handle!)).allowed, false);
});

class RuntimeTransport extends EventEmitter {
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough(); pid = 7654; killed = false; verifier: NativeGrantWireVerifier | undefined; lastGrant: NativeGrantWire | undefined; grants: NativeGrantWire[] = []; holdAdmission = false; holdInput = false; pendingAdmission: (() => void) | undefined; holdHandshake = false; pendingHandshake: (() => void) | undefined; exactObservation = false; badGeometry = false; denyCode: string | undefined; denyPurpose: string | undefined; malformedPurpose: string | undefined; inputCode = "CLICKED";
  constructor(holdAdmission = false, holdHandshake = false) { super(); this.holdAdmission = holdAdmission; this.holdHandshake = holdHandshake; this.stdin.on("data", (chunk: Buffer) => {
    const decoder = new FrameDecoder(MAX_REQUEST_BYTES), message = parseRequest(decoder.push(chunk)[0]);
    const reply = (status: string, code: string, payload?: unknown, admission?: AdmissionReceipt) => this.stdout.write(encodeFrame({ version: NATIVE_PROTOCOL_VERSION, id: message.id, status, code, owner: message.owner, sessionId: message.sessionId, ...(payload === undefined ? {} : { payload }), ...(admission ? { admission } : {}) }, MAX_RESPONSE_BYTES));
    if (message.operation === "handshake") {
      const send = () => reply("ok", "HANDSHAKE_OK", { workerStartUtcTicks: "9223372036854775807" });
      if (this.holdHandshake) this.pendingHandshake = send; else send();
    } else if (message.operation === "grant-init") {
      const init = message.payload as GrantInitialization, key = Buffer.from(init.key, "hex");
      this.verifier = new NativeGrantWireVerifier(key, init); key.fill(0); reply("ok", "GRANT_CHANNEL_READY");
    } else if (message.operation === "grant-admission") {
      const { message: wire, signature, guardianArm } = message.payload as { message: NativeGrantWire; signature: string; guardianArm?: GuardianArm };
      this.lastGrant = wire; this.grants.push(wire);
      const kind = wire.purpose === "input" ? "input" : "observation";
      const send = () => {
        const accepted = this.verifier?.accept(wire, signature) ?? false;
        const receipt = (outcome: AdmissionOutcome): AdmissionReceipt => ({ kind, outcome, consumedSequence: accepted ? wire.sequence : null, stagedGuardianSequence: accepted ? guardianArm?.sequence ?? null : null });
        if (!accepted) return reply("denied", "AUTHENTICATED_GRANT_REJECTED", undefined, receipt("refused"));
        if (this.denyPurpose === wire.purpose || (this.denyPurpose === undefined && this.denyCode !== undefined)) return reply("denied", this.denyCode ?? "NATIVE_OBSERVATION_BLOCKED", undefined, receipt("refused"));
        if (wire.purpose === "discovery" && wire.operation === "probe") {
          const target = { windowHandle: "18446744073709551615", frameId: fakeObservedFrameId, x: -10, y: 20, width: 100, height: 80, dpiX: 144, dpiY: 120, capturedAtUtcTicks: currentNativeTicks() };
          return reply("ok", "NATIVE_INPUT_FRAME_READY", { target, foreground: true }, receipt("observed"));
        }
        if (kind === "input") {
          if (this.inputCode.endsWith("UNCERTAIN")) return reply("error", this.inputCode, undefined, receipt("uncertain"));
          if (this.inputCode === "NO_INPUT") return reply("ok", this.inputCode, undefined, receipt("no-input"));
          if (this.inputCode !== "CLICKED") return reply("denied", this.inputCode, undefined, receipt("refused"));
          return reply("ok", this.inputCode, undefined, receipt("delivered"));
        }
        const target = { windowHandle: "18446744073709551615", frameId: fakeObservedFrameId, x: -10, y: 20, width: 100, height: 80, dpiX: 144, dpiY: 120, capturedAtUtcTicks: currentNativeTicks() };
        const payload = this.malformedPurpose === wire.purpose ? {} : this.exactObservation || wire.purpose === "observed-target" ? fakeObservationPayload(wire, target, this.badGeometry) : { observation: { nodes: [] } };
        return reply("ok", "NATIVE_OBSERVATION_COMPLETED", payload, receipt("observed"));
      };
      if (this.holdAdmission || (this.holdInput && kind === "input")) this.pendingAdmission = send; else send();
    } else reply("not-implemented", "OPERATION_NOT_IMPLEMENTED");
  }); }
  releaseAdmission() { this.pendingAdmission?.(); this.pendingAdmission = undefined; }
  releaseHandshake() { this.pendingHandshake?.(); this.pendingHandshake = undefined; }
  kill() { this.killed = true; this.emit("exit", 0); return true; }
}
test("runtime issues/verifies large lossless process identity across append, then invalidates on branch replacement", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-runtime-")), executable = path.join(dir, "helper.exe");
  try {
    await writeFile(executable, "MZ test transport"); const pair = runtimeHost(), child = new RuntimeTransport(); child.exactObservation = true; const runtime = new AppPilotSessionRuntime(pair.host, async () => true);
    const processStartTime = "9223372036854775806", humanGrant = await runtime.requestHumanGrant({ ...scope, processStartTime }); assert.equal(humanGrant.granted, true);
    await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any });
    const context = { effect: "capture" as const, operation: "capture" as const, appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime, origin: "https://fixture.test", data: scope.data };
    pair.append(); assert.equal((await runtime.adapter.authorize(context, humanGrant.handle!)).allowed, true, "append changes only moving leaf, not active branch");
    let delivered: unknown;
    const admitted = await createAppPilotNodeCapabilityFactory(runtime).observeNative(humanGrant.handle!, context, "frame-1", async observation => { delivered = observation; });
    assert.equal(admitted.allowed, true); assert.equal(admitted.reason, "GUARDED_VISUAL_DELIVERY_COMPLETED"); assert.equal((delivered as any).mimeType, "image/png"); assert.equal(child.lastGrant?.sequence, 2); assert.ok(child.verifier, "runtime issuer HMAC passed fake receiving verifier; this is transport fixture coverage, not native execution");
    assert.doesNotMatch(JSON.stringify(admitted), /9223372036854775806|[a-f0-9]{64}/iu, "private key and process identity are not returned model-visibly");
    pair.setBranch("replacement-branch"); assert.equal((await runtime.adapter.authorize(context, humanGrant.handle!)).reason, "STALE_RUNTIME_IDENTITY");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("signed wire app is the native canonical id and a blocked identity fails closed", () => {
  assert.deepEqual(canonicalWireApp("C:/Apps/fixture.exe"), { ok: true, app: "C:\\APPS\\FIXTURE.EXE" });
  const blocked = canonicalWireApp("relative.exe");
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.reason, "WIN32_EXECUTABLE_IDENTITY_UNVERIFIABLE");
});

test("native capability refuses unsigned operation substitution before helper admission", async () => {
  const pair = runtimeHost(), runtime = new AppPilotSessionRuntime(pair.host, async () => true);
  const grant = await runtime.requestHumanGrant({ ...scope }); assert.equal(grant.granted, true);
  const result = await runtime.admitNativeGrant(grant.handle!, {
    effect: "capture", operation: "delete", appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime,
  }, "frame-unsigned-side-field");
  assert.deepEqual(result, { allowed: false, reason: "NATIVE_CHANNEL_UNAVAILABLE" });
});

test("production runtime signs exact observed HWND/frame geometry, DPI, time, operation, and bounded payload", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-frame-contract-")), executable = path.join(dir, "helper.exe");
  try {
    await writeFile(executable, "MZ test transport"); const pair = runtimeHost(), child = new RuntimeTransport(), runtime = new AppPilotSessionRuntime(pair.host, async () => true);
    const grant = await runtime.requestHumanGrant({ ...scope, processStartTime: "9223372036854775806" }); assert.equal(grant.granted, true);
    await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any });
    const target = { windowHandle: "18446744073709551615", frameId: "frame-from-native-discovery", x: -10, y: 20, width: 800, height: 600, dpiX: 144, dpiY: 120, capturedAtUtcTicks: "9223372036854775807" };
    const result = await runtime.admitNativeGrant(grant.handle!, { effect: "capture", operation: "capture", appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: "9223372036854775806", origin: "https://fixture.test", data: scope.data }, "capture", target);
    assert.equal(result.allowed, true);
    const signed = child.lastGrant!; assert.equal(signed.version, 2); assert.equal(signed.purpose, "observed-target"); assert.equal(signed.operation, "capture");
    assert.equal(signed.windowHandle, target.windowHandle); assert.equal(signed.processStartUtcTicks, "9223372036854775806"); assert.equal(signed.frameId, target.frameId);
    assert.deepEqual([signed.x, signed.y, signed.width, signed.height, signed.dpiX, signed.dpiY, signed.capturedAtUtcTicks], [-10, 20, 800, 600, 144, 120, target.capturedAtUtcTicks]);
    assert.equal(signed.payloadDigest, createHash("sha256").update(signed.payload).digest("hex"));
    assert.deepEqual(JSON.parse(signed.payload), { operation: "capture", app: "C:\\APPS\\FIXTURE.EXE", processId: scope.processId, ...target });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("runtime startup context drift after handshake prevents init binding and terminates the helper", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-start-drift-")), executable = path.join(dir, "helper.exe");
  try {
    await writeFile(executable, "MZ test transport"); const pair = runtimeHost(), child = new RuntimeTransport(false, true), runtime = new AppPilotSessionRuntime(pair.host, async () => true);
    const pending = runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any });
    for (let i = 0; i < 200 && !child.pendingHandshake; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(typeof child.pendingHandshake, "function", "helper reached delayed handshake"); pair.setBranch("changed-during-startup"); child.releaseHandshake(); await assert.rejects(pending, /identity changed during helper startup/); assert.equal(child.killed, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("runtime revoke during asynchronous native work discards the late result and never discloses", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-revoke-")), executable = path.join(dir, "helper.exe");
  try {
    await writeFile(executable, "MZ test transport"); const pair = runtimeHost(), child = new RuntimeTransport(true), runtime = new AppPilotSessionRuntime(pair.host, async () => true);
    const grant = await runtime.requestHumanGrant({ ...scope }); assert.equal(grant.granted, true);
    await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any });
    const context = { effect: "capture" as const, operation: "capture" as const, appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: "https://fixture.test", data: scope.data };
    let deliveries = 0;
    const pending = createAppPilotNodeCapabilityFactory(runtime).observeNative(grant.handle!, context, "frame-2", async () => { deliveries++; }); await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof child.pendingAdmission, "function", "request reached actual fake helper verifier"); runtime.revoke(grant.handle);
    assert.deepEqual(await pending, { allowed: false, reason: "AUTHORITY_REVOKED_DURING_NATIVE_ADMISSION" }); assert.equal(deliveries, 0); assert.equal(child.killed, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("production capability factory performs signed discovery then helper-issued exact capture before delivery", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-discovery-capture-")), executable = path.join(dir, "helper.exe");
  try {
    await writeFile(executable, "MZ test transport"); const pair = runtimeHost(), child = new RuntimeTransport(), runtime = new AppPilotSessionRuntime(pair.host, async () => true);
    child.exactObservation = true;
    const grant = await runtime.requestHumanGrant({ ...scope }); assert.equal(grant.granted, true);
    await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any });
    const context = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: "https://fixture.test", data: scope.data };
    const delivered: unknown[] = [];
    const result = await createAppPilotNodeCapabilityFactory(runtime).observeNative(grant.handle!, context, "approved-target-intent", async value => { delivered.push(value); return "provider-accepted"; });
    assert.equal(result.allowed, true, result.reason); assert.equal(result.delivered, "provider-accepted"); assert.equal(delivered.length, 1);
    assert.equal((delivered[0] as any).mimeType, "image/png");
    assert.notEqual((delivered[0] as any).bytes, syntheticPng(100, 80));
    assert.equal((delivered[0] as any).evidence.observedFrameId, fakeObservedFrameId);
    assert.equal((delivered[0] as any).evidence.sha256, createHash("sha256").update(Buffer.from((delivered[0] as any).bytes, "base64")).digest("hex"));
    assert.equal(child.lastGrant?.purpose, "observed-target"); assert.equal(child.lastGrant?.operation, "capture");
    assert.deepEqual([child.lastGrant?.windowHandle, child.lastGrant?.frameId, child.lastGrant?.x, child.lastGrant?.dpiX], ["18446744073709551615", fakeObservedFrameId, -10, 144]);
    assert.equal(child.lastGrant?.sequence, 2, "discovery and capture consume consecutive signed protocol sequences");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("capture geometry/image dimension mismatch blocks before persistence or disclosure", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-geometry-block-")), executable = path.join(dir, "helper.exe");
  try {
    await writeFile(executable, "MZ test transport"); const pair = runtimeHost(), child = new RuntimeTransport(), runtime = new AppPilotSessionRuntime(pair.host, async () => true); child.exactObservation = true; child.badGeometry = true;
    const grant = await runtime.requestHumanGrant({ ...scope }); assert.equal(grant.granted, true); await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any });
    const context = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: "https://fixture.test", data: scope.data }; let deliveries = 0;
    const result = await createAppPilotNodeCapabilityFactory(runtime).observeNative(grant.handle!, context, "intent", async value => { deliveries++; return value; });
    assert.equal(result.allowed, false); assert.equal(deliveries, 0); assert.equal(runtime.isCurrent(), false, "uncertain mismatched native frame invalidates before persistence/disclosure");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test("fresh human mask policy with changed DPI/target binding blocks before storage and disclosure", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-policy-drift-")), executable = path.join(dir, "helper.exe"), evidenceDirectory = path.join(dir, "evidence");
  try {
    await writeFile(executable, "MZ test transport"); const pair = runtimeHost(); pair.host.evidenceDirectory = evidenceDirectory; const child = new RuntimeTransport(); child.exactObservation = true; const runtime = new AppPilotSessionRuntime(pair.host, async () => true);
    const changedPolicy = { ...scope.capturePolicy, bounds: { ...scope.capturePolicy.bounds, dpiX: 120 } };
    const grant = await runtime.requestHumanGrant({ ...scope, capturePolicy: changedPolicy }); assert.equal(grant.granted, true);
    await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any });
    const context = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: "https://fixture.test", data: scope.data }; let deliveries = 0;
    const result = await createAppPilotNodeCapabilityFactory(runtime).observeNative(grant.handle!, context, "intent", async value => { deliveries++; return value; });
    assert.equal(result.allowed, false); assert.match(result.reason, /PRIVACY_COVERAGE_BLOCKED/); assert.equal(deliveries, 0);
    assert.equal((await readdir(evidenceDirectory).catch(() => [])).length, 0, "geometry/DPI drift blocks before evidence bytes or manifest are written");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("revocation during awaited visual delivery fails the post-await authority recheck", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-delivery-revoke-")), executable = path.join(dir, "helper.exe");
  try {
    await writeFile(executable, "MZ test transport"); const pair = runtimeHost(), child = new RuntimeTransport(), runtime = new AppPilotSessionRuntime(pair.host, async () => true);
    child.exactObservation = true;
    const grant = await runtime.requestHumanGrant({ ...scope }); assert.equal(grant.granted, true);
    await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any });
    const context = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: "https://fixture.test", data: scope.data };
    let finish!: () => void;
    const pending = createAppPilotNodeCapabilityFactory(runtime).observeNative(grant.handle!, context, "intent", async image => { await new Promise<void>(resolve => { finish = resolve; }); return image; });
    for (let i = 0; i < 200 && !finish; i++) await new Promise(resolve => setTimeout(resolve, 1));
    assert.equal(typeof finish, "function", "capture reached the awaited delivery boundary"); runtime.revoke(grant.handle); finish();
    assert.deepEqual(await pending, { allowed: false, reason: "NO_LIVE_GRANT" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("denied discovery/capture and malformed replies deliver zero images and invalidate uncertain workers", async () => {
  for (const failure of ["discovery-denied", "capture-denied", "malformed-discovery", "malformed-capture"]) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-observation-denial-")), executable = path.join(dir, "helper.exe");
    try {
      await writeFile(executable, "MZ test transport"); const pair = runtimeHost(), child = new RuntimeTransport(), runtime = new AppPilotSessionRuntime(pair.host, async () => true);
      child.exactObservation = true;
      const grant = await runtime.requestHumanGrant({ ...scope }); assert.equal(grant.granted, true);
      await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any });
      const context = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: "https://fixture.test", data: scope.data };
      let delivered = 0;
      if (failure === "discovery-denied" || failure === "capture-denied") { child.denyPurpose = failure === "discovery-denied" ? "discovery" : "observed-target"; child.denyCode = "NATIVE_OBSERVATION_BLOCKED"; }
      if (failure === "malformed-discovery") child.malformedPurpose = "discovery";
      if (failure === "malformed-capture") child.malformedPurpose = "observed-target";
      const result = await createAppPilotNodeCapabilityFactory(runtime).observeNative(grant.handle!, context, "intent", async () => { delivered++; });
      assert.equal(delivered, 0, failure);
      if (failure === "malformed-discovery" || failure === "malformed-capture") assert.equal(result.allowed, false, failure);
      assert.ok(child.killed || !runtime.isCurrent(), "denial/uncertainty invalidates native session rather than retrying a possibly consumed command");
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test("provider/branch/environment drift during discovery prevents capture and visual delivery", async () => {
  for (const change of ["provider", "branch", "environment"]) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-context-drift-")), executable = path.join(dir, "helper.exe");
    try {
      await writeFile(executable, "MZ test transport"); const pair = runtimeHost(), child = new RuntimeTransport(true), runtime = new AppPilotSessionRuntime(pair.host, async () => true);
      const grant = await runtime.requestHumanGrant({ ...scope }); assert.equal(grant.granted, true);
      await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any });
      const context = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: "https://fixture.test", data: scope.data };
      let deliveries = 0; const pending = createAppPilotNodeCapabilityFactory(runtime).observeNative(grant.handle!, context, "intent", async () => { deliveries++; });
      for (let i = 0; i < 100 && !child.pendingAdmission; i++) await new Promise(resolve => setTimeout(resolve, 2));
      assert.equal(typeof child.pendingAdmission, "function", "discovery reached authenticated fake native route");
      if (change === "provider") pair.host.model = { provider: "provider-changed", id: "m" };
      if (change === "branch") pair.setBranch("branch-changed");
      if (change === "environment") (pair.host.sessionManager as any).getRuntimeEpoch = () => "new-environment-generation";
      child.releaseAdmission(); const result = await pending;
      assert.equal(result.allowed, false, change); assert.equal(deliveries, 0, change); assert.equal(child.killed, true, change);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test("verified fake native result reaches visual caller only through live guarded disclosure", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-native-delivery-")), executable = path.join(dir, "helper.exe");
  try {
    await writeFile(executable, "MZ test transport"); const pair = runtimeHost(), child = new RuntimeTransport(), runtime = new AppPilotSessionRuntime(pair.host, async () => true);
    child.exactObservation = true;
    const grant = await runtime.requestHumanGrant({ ...scope }); assert.equal(grant.granted, true);
    await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any });
    const context = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: "https://fixture.test", data: scope.data };
    let received: unknown;
    const result = await createAppPilotNodeCapabilityFactory(runtime).observeNative(grant.handle!, context, "frame-verified-by-transport", async value => { received = value; return "visual-provider-accepted"; });
    assert.equal(result.allowed, true); assert.equal(result.delivered, "visual-provider-accepted");
    assert.equal((received as any).mimeType, "image/png"); assert.equal((received as any).width, 100);
    assert.ok(child.verifier, "fake receiving endpoint verified the runtime HMAC");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

function testGuardian() {
  let ready = true; const arms: any[] = []; const shields: any[] = [];
  return { arms, shields, setReady(value: boolean) { ready = value; }, isReady() { return ready; }, generation: 17, injectionTag: "0123456789abcdef", processId: 7655, processStartUtcTicks: "9223372036854775000", async armSequence(sequence: number, action: string, frameId: string, payloadDigest: string, grantSequence: number) { arms.push({ sequence, action, frameId, payloadDigest, grantSequence }); return ready; }, async armShield(windowHandle: string, processId: number, processStartUtcTicks: string) { shields.push({ windowHandle, processId, processStartUtcTicks }); return ready; }, async disarmShield() { shields.push({ disarm: true }); return ready; }, async prepareStop() { ready = false; return true; } };
}
async function nativeActionFixture(options: { operations?: readonly AppPilotOperation[]; holdAdmission?: boolean; holdInput?: boolean; inputCode?: string } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-native-action-")), executable = path.join(dir, "helper.exe");
  await writeFile(executable, "MZ test transport");
  const pair = runtimeHost(), child = new RuntimeTransport(options.holdAdmission ?? false), guardian = testGuardian(); child.holdInput = options.holdInput ?? false; child.exactObservation = true; if (options.inputCode) child.inputCode = options.inputCode;
  const runtime = new AppPilotSessionRuntime(pair.host, async () => true); const cap = createAppPilotNodeCapabilityFactory(runtime);
  const humanGrant = await runtime.requestHumanGrant({ ...scope, operations: options.operations ?? ["observe", "capture", "click"] });
  await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any, cleanupGuardian: guardian });
  const target = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: "https://fixture.test", data: scope.data };
  return { dir, pair, child, guardian, runtime, cap, target, grant: humanGrant };
}

test("actual runtime capability factory obtains exact observed frame then signs and guardian-arms one typed action", async () => {
  const f = await nativeActionFixture();
  try {
    const result = await f.cap.actNative(f.grant.handle!, f.target, "model-frame-claim-is-ignored", { action: "click", point: { x: 20, y: 30 } });
    assert.deepEqual(result, { allowed: true, reason: "CLICKED", delivery: "delivered", postcondition: "unverified" });
    assert.deepEqual(f.child.grants.map(g => [g.purpose, g.operation]), [["discovery", "probe"], ["input", "input"]]);
    const input = f.child.lastGrant!; assert.equal(input.frameId, fakeObservedFrameId); assert.equal(input.windowHandle, "18446744073709551615");
    assert.deepEqual(JSON.parse(input.payload), { operation: "click", x: 20, y: 30, endX: 0, endY: 0, amount: 0, text: null, chord: null, waitMs: 0 });
    assert.equal(input.payloadDigest, createHash("sha256").update(input.payload).digest("hex"));
    assert.deepEqual(f.guardian.arms.map(a => [a.action, a.frameId, a.grantSequence]), [["click", fakeObservedFrameId, 2]]);
    assert.equal(f.child.grants.length, 2, "exact action was submitted once; no retries");
  } finally { f.runtime.invalidate(); await rm(f.dir, { recursive: true, force: true }); }
});

test("host-injected support trace records bounded refusal/invalidation events without model exposure", async () => {
  const trace = new AppPilotSupportTrace({ enabled: true, runId: "run-integration", attemptId: "attempt-1", buildId: "build-a", expectedBuildId: "build-a", now: () => 1_700_000_000_000, monotonicNow: () => 0 });
  const pair = runtimeHost();
  pair.host.supportTrace = trace;
  const runtime = new AppPilotSessionRuntime(pair.host, async () => true);
  const grant = await runtime.requestHumanGrant({ ...scope, ...{ capturePolicy: { windowHandle: "81985529216486895", bounds: { x: -10, y: 20, width: 100, height: 80, dpiX: 144, dpiY: 120 }, regions: [{ x: 0, y: 20, width: 1, height: 1 }], coverage: "human-defined-app-regions" as const } } });
  assert.equal(grant.granted, true);
  runtime.logRefusal("FOCUS_NOT_AUTHORIZED", "operation");
  runtime.invalidate();
  await runtime.stopAndDrain();
  const report = runtime.supportTraceReport(["RUNTIME_CREATED", "REFUSAL_RECORDED", "RUNTIME_INVALIDATED"]);
  assert.ok(report);
  assert.equal(report.enabled, true);
  assert.equal(report.localOnly, true);
  assert.equal(report.ok, true, report.issues.join(","));
  assert.equal(report.firstFailure?.code, "FOCUS_NOT_AUTHORIZED");
  assert.ok(report.earliestInvalidationCause);
  assert.ok(report.events.some(event => event.kind === "DRAIN_STARTED" || event.kind === "DRAIN_SETTLED"));
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, /81985529216486895|C:\/|uia_SECRET/u);
  // The diagnostic report is runtime-host state, not part of any model-facing tool result.
  assert.equal(Object.hasOwn(runtime, "supportTraceReport"), false);
  assert.equal(typeof runtime.supportTraceReport, "function");
});

test("target shield arms for the approved target and fails closed after guardian loss", async () => {
  const f = await nativeActionFixture();
  try {
    const target = { windowHandle: scope.capturePolicy.windowHandle, processId: scope.processId, processStartUtcTicks: String(scope.processStartTime) };
    assert.equal(await f.runtime.armTargetShield(target), true);
    assert.deepEqual(f.guardian.shields.at(-1), target);
    assert.equal(await f.runtime.disarmTargetShield(), true);
    assert.deepEqual(f.guardian.shields.at(-1), { disarm: true });
    f.guardian.setReady(false);
    assert.equal(await f.runtime.armTargetShield(target), false, "lost guardian cannot report a successful shield arm");
  } finally { f.runtime.invalidate(); await rm(f.dir, { recursive: true, force: true }); }
});

test("focus refusal preserves the bounded probe cause and only permission failures become FOCUS_NOT_AUTHORIZED", async () => {
  assert.equal(focusRefusalCode("NO_LIVE_GRANT"), "FOCUS_NOT_AUTHORIZED");
  assert.equal(focusRefusalCode("GRANT_EXPIRED"), "FOCUS_NOT_AUTHORIZED");
  assert.equal(focusRefusalCode("ROLE_CEILING_DENIED"), "FOCUS_NOT_AUTHORIZED");
  assert.equal(focusRefusalCode("FOCUS_NOT_CONFIRMED"), "FOCUS_NOT_CONFIRMED");
  assert.equal(focusRefusalCode("APPROVED_TARGET_WINDOW_NOT_FOUND"), "APPROVED_TARGET_WINDOW_NOT_FOUND");
  assert.equal(focusRefusalCode("AMBIGUOUS_APPROVED_TARGET_WINDOW"), "AMBIGUOUS_APPROVED_TARGET_WINDOW");
  assert.equal(focusRefusalCode("UNAPPROVED_MODAL_OR_WINDOW"), "UNAPPROVED_MODAL_OR_WINDOW");
  assert.equal(focusRefusalCode("some raw message with spaces"), "FOCUS_FAILED");
  const f = await nativeActionFixture();
  try {
    f.child.denyPurpose = "discovery";
    f.child.denyCode = "APPROVED_TARGET_WINDOW_NOT_FOUND";
    const focused = await f.runtime.focusTarget(f.grant.handle!, f.target);
    assert.deepEqual(focused, { ok: false, reason: "APPROVED_TARGET_WINDOW_NOT_FOUND" });
    assert.equal(f.runtime.isCurrent(), true, "pre-effect probe refusal must not retire the live grant");
    assert.equal(f.child.grants.filter(g => g.purpose === "input").length, 0);
  } finally { f.runtime.invalidate(); await rm(f.dir, { recursive: true, force: true }); }
});

test("a native input bound to a different model-seen scene refuses with REFRESH_REQUIRED and sends no input", async () => {
  const f = await nativeActionFixture();
  try {
    const intent = { action: "click" as const, point: { x: 20, y: 30 } };
    const expected = {
      view: { viewId: `ev_${"a".repeat(32)}`, surface: "win32-window" as const, surfaceId: String(scope.processId), surfaceGeneration: String(scope.processStartTime),
        stepId: "step-open", frameId: "f".repeat(64), capturedAt: Date.now(), appId: scope.appId, targetId: scope.appId,
        processId: scope.processId, processStartTime: String(scope.processStartTime), origin: "https://fixture.test",
        contentRect: { x: -10, y: 20, width: 100, height: 80 }, dpiX: 144, dpiY: 120, complete: true as const, containment: "unproven" as const },
      policy: APP_PILOT_WINDOWS_INPUT_POLICY,
      payloadDigest: createHash("sha256").update(canonicalWindowsInputPayload(intent)).digest("hex"),
    };
    const result = await f.cap.actNative(f.grant.handle!, f.target, "frame", intent, expected);
    assert.equal(result.allowed, false);
    assert.equal(result.reason, "REFRESH_REQUIRED");
    assert.equal(result.delivery, "not-delivered");
    assert.equal(f.child.grants.filter(g => g.purpose === "input").length, 0, "no input was dispatched for a drifted scene");
  } finally { f.runtime.invalidate(); await rm(f.dir, { recursive: true, force: true }); }
});

test("native action factory blocks missing/revoked grants, wrong app/origin and unapproved action parameters before input", async () => {
  const f = await nativeActionFixture({ operations: ["observe", "capture"] });
  try {
    const denied = await f.cap.actNative(f.grant.handle!, f.target, "frame", { action: "click", point: { x: 20, y: 30 } });
    assert.equal(denied.allowed, false); assert.equal(denied.reason, "ACTION_NOT_APPROVED"); assert.equal(f.child.grants.length, 0);
    const forged = await f.cap.actNative(f.grant.handle!, { ...f.target, appId: "other-app" }, "frame", { action: "click", point: { x: 20, y: 30 } });
    assert.equal(forged.allowed, false); assert.equal(forged.reason, "TARGET_LIFETIME_MISMATCH");
    const grant = await f.runtime.requestHumanGrant({ ...scope, operations: ["observe", "capture", "click"] }); assert.equal(grant.granted, true);
    const badPoint = await f.cap.actNative(grant.handle!, f.target, "frame", { action: "click", point: { x: 100000, y: 30 } });
    assert.equal(badPoint.allowed, false); // native helper owns final geometry enforcement; payload remains bounded and exact
    f.runtime.revoke(grant.handle);
    const revoked = await f.cap.actNative(grant.handle!, f.target, "frame", { action: "click", point: { x: 20, y: 30 } });
    assert.equal(revoked.allowed, false); assert.equal(revoked.reason, "NO_LIVE_GRANT");
  } finally { f.runtime.invalidate(); await rm(f.dir, { recursive: true, force: true }); }
});

test("native action is denied without a grant and when exact-action human confirmation is cancelled", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-no-grant-action-")), executable = path.join(dir, "helper.exe");
  try {
    await writeFile(executable, "MZ fixture"); const pair = runtimeHost(), child = new RuntimeTransport(), guardian = testGuardian(), runtime = new AppPilotSessionRuntime(pair.host, async () => false);
    await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any, cleanupGuardian: guardian });
    const cap = createAppPilotNodeCapabilityFactory(runtime), target = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: "https://fixture.test", data: scope.data };
    const denied = await cap.actNative(Object.freeze({}), target, "frame", { action: "click", point: { x: 20, y: 30 } }); assert.equal(denied.allowed, false); assert.equal(child.grants.length, 0);
    const cancelled = await runtime.requestHumanGrant({ ...scope, exactAction: "click" }); assert.equal(cancelled.granted, false); assert.equal(cancelled.reason, "HUMAN_CONFIRMATION_REQUIRED");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("guardian loss, helper admission uncertainty, and runtime context drift never retry or report delivery", async () => {
  for (const fault of ["guardian", "transport", "branch"]) {
    const f = await nativeActionFixture({ holdInput: fault !== "guardian" });
    try {
      if (fault === "guardian") f.guardian.setReady(false);
      if (fault === "transport") f.child.inputCode = "NATIVE_INPUT_UNCERTAIN";
      const pending = f.cap.actNative(f.grant.handle!, f.target, "frame", { action: "click", point: { x: 20, y: 30 } });
      if (fault !== "guardian") {
        for (let i = 0; i < 100 && !f.child.pendingAdmission; i++) await new Promise(resolve => setTimeout(resolve, 2));
        assert.equal(typeof f.child.pendingAdmission, "function");
        if (fault === "branch") f.pair.setBranch("replacement");
        f.child.releaseAdmission();
      }
      const result = await pending;
      assert.notEqual(result.delivery, "delivered", fault);
      assert.equal(f.child.grants.filter(g => g.purpose === "input").length, fault === "guardian" ? 0 : 1, fault);
    } finally { f.runtime.invalidate(); await rm(f.dir, { recursive: true, force: true }); }
  }
});

test("expired native grant cannot enter discovery or input admission", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-expired-action-")), executable = path.join(dir, "helper.exe");
  try {
    await writeFile(executable, "MZ fixture"); const pair = runtimeHost(), child = new RuntimeTransport(), guardian = testGuardian(), runtime = new AppPilotSessionRuntime(pair.host, async () => true);
    const grant = await runtime.requestHumanGrant({ ...scope, operations: ["observe", "capture", "click"], lifetimeMs: 1000 }); assert.equal(grant.granted, true);
    await runtime.startNativeHelper(executable, { platform: "win32", arch: "x64", spawnProcess: (() => child) as any, cleanupGuardian: guardian });
    await new Promise(resolve => setTimeout(resolve, 1050));
    const target = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: "https://fixture.test", data: scope.data };
    const result = await createAppPilotNodeCapabilityFactory(runtime).actNative(grant.handle!, target, "frame", { action: "click", point: { x: 20, y: 30 } });
    assert.equal(result.allowed, false); assert.equal(result.reason, "NO_LIVE_GRANT"); assert.equal(child.grants.length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("revocation during awaited native input invalidates late work and joins independent cleanup", async () => {
  const f = await nativeActionFixture({ holdInput: true }); let cleaned = 0; f.runtime.registerStopHook(() => { cleaned++; });
  try {
    const pending = f.cap.actNative(f.grant.handle!, f.target, "frame", { action: "click", point: { x: 20, y: 30 } });
    for (let i = 0; i < 100 && !f.child.pendingAdmission; i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(typeof f.child.pendingAdmission, "function"); f.runtime.revoke(f.grant.handle); f.child.releaseAdmission();
    const result = await pending;
    // Revoke starts the lifecycle drain, but the owned pipeline is not allowed to await its own cleanup.
    await f.runtime.stopAndDrain();
    assert.notEqual(result.delivery, "delivered"); assert.equal(cleaned, 1);
    assert.equal(f.child.grants.filter(g => g.purpose === "input").length, 1, "already submitted admission is reported uncertain, never replayed");
  } finally { f.runtime.invalidate(); await rm(f.dir, { recursive: true, force: true }); }
});

test("partial/uncertain native delivery is typed uncertain and never automatically retried", async () => {
  const f = await nativeActionFixture({ operations: ["observe", "capture", "type"], inputCode: "PARTIAL_INPUT_UNCERTAIN" });
  try {
    const result = await f.cap.actNative(f.grant.handle!, f.target, "frame", { action: "type", text: "bounded text" });
    assert.equal(result.allowed, false); assert.equal(result.delivery, "uncertain");
    assert.equal(f.child.grants.filter(g => g.purpose === "input").length, 1);
    assert.equal(f.guardian.arms.length, 1);
    for (let i = 0; i < 100 && !f.child.killed; i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(f.child.killed, true, "ambiguous helper admission invalidates the worker");
  } finally { f.runtime.invalidate(); await rm(f.dir, { recursive: true, force: true }); }
});

test("node capability factory classifies observation as capture and live role denial blocks preparation", async () => {
  const pair = runtimeHost(), effects: string[] = []; const runtime = new AppPilotSessionRuntime(pair.host, async () => true, request => { effects.push(`${request.effect}:${request.operation}`); return request.effect !== "capture"; });
  const grant = await runtime.requestHumanGrant({ ...scope }); assert.equal(grant.granted, true); const capabilities = createAppPilotNodeCapabilityFactory(runtime); let prepared = false, delivered = false;
  const result = await capabilities.observe(grant.handle!, { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime }, async () => { prepared = true; return "sensitive frame"; }, async () => { delivered = true; });
  assert.equal(result.reason, "ROLE_CEILING_DENIED"); assert.equal(prepared || delivered, false); assert.ok(effects.includes("capture:observe"), "observation is not mislabeled safe-control");
});

test("production entrypoint always supplies the protected journal directory", () => {
  // The durability gate is only real while production composition supplies journalDirectory.
  // A test-only runtime may omit it (the row-4 smoke does so explicitly); production may not,
  // so this source assertion fails if the host branch is silently dropped.
  const source = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  const host = /const host = \{[\s\S]*?\} as RuntimeHost;/u.exec(source)?.[0] ?? "";
  assert.ok(host.length > 0, "production host construction was not found");
  assert.match(host, /testDependencies \? \{\} : \{ journalDirectory: path\.join\(getAgentDir\(\), "runtime", "app-pilot", "journal"\)/u);
  assert.match(host, /journalHostPath: JOURNAL_HOST_PATH/u);
  assert.doesNotMatch(host, /journalDirectory:\s*undefined/u);
  assert.match(source, /new AppPilotSessionRuntime\(host, /u);
});

test("a beta runtime refuses a host handoff before minting or widening any grant", async () => {
  const pair = runtimeHost();
  const runtime = new AppPilotSessionRuntime(pair.host, async () => true, undefined, undefined, {
    enabled: true, maxActionsPerSession: 10, evidenceRetentionDays: 1, evidenceMaxMiB: 1,
    mode: "beta", approval: "session", beta: { sessionMinutes: 15, sessionActions: 10 },
  });
  try {
    const result = await runtime.adoptHostGrant({} as never);
    assert.equal(result.granted, false);
    assert.equal(result.reason, "BETA_HOST_HANDOFF_REFUSED");
  } finally { runtime.invalidate(); }
});
