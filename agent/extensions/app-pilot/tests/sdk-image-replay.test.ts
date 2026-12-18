import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import appPilotExtension, { createAppPilotExtensionForTest } from "../index.ts";
import { FakeNativeCaptureProcess, syntheticPng } from "./sdk-native-fixture.ts";
import { redactPngRegions, APP_PILOT_EVIDENCE_TERMS } from "../evidence-store.ts";

function png(): string { return syntheticPng(); }
function redactedPng(): string { return redactPngRegions(Buffer.from(png(), "base64"), 2, 2, [{ x: 0, y: 0, width: 1, height: 1 }, { x: 1, y: 0, width: 1, height: 1 }]).toString("base64"); }
const modelSpec = (id: string) => ({ id, name: id, reasoning: false, input: ["text", "image"] as ("text" | "image")[], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 512 });

/** Real SDK session and tool dispatcher; all network and OS boundaries are deterministic fakes. */
test("SDK registered AppPilot capture stays in owned evidence: tool output/history never carries pixels, and revoke suppresses warm replay", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-sdk-capture-")), originalFetch = globalThis.fetch;
  // The extension reads its user-owned enable flag from settings; keep this SDK replay hermetic instead of
  // inheriting whatever the machine's ambient agent settings happen to contain.
  const settingsPaths = { global: path.join(dir, "agent", "settings.json"), project: path.join(dir, ".pi", "settings.json") };
  // Test-owned evidence base: os.tmpdir() is shared with the parallel suites, so ownership of a run-local
  // evidence directory can only be asserted inside a base this test alone controls.
  const evidenceDirectory = path.join(dir, "evidence");
  await mkdir(path.dirname(settingsPaths.project), { recursive: true });
  await writeFile(settingsPaths.project, JSON.stringify({ workflow: { appPilot: { enabled: true } } }));
  await mkdir(path.dirname(settingsPaths.global), { recursive: true });
  await writeFile(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { enabled: true, vision: { endpoint: "https://recording.invalid/v1/chat/completions", provider: "recording", model: "vision" } } } }));
  const sent: any[] = [], native = new FakeNativeCaptureProcess(); let providerCall = 0;
  try {
    const runtime = await ModelRuntime.create({ authPath: path.join(dir, "isolated-auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
    runtime.registerProvider("recording", { baseUrl: "https://recording.invalid/v1", apiKey: "test-only", api: "openai-completions", models: [modelSpec("vision")] });
    runtime.registerProvider("recording-switched", { baseUrl: "https://recording-switched.invalid/v1", apiKey: "test-only", api: "openai-completions", models: [modelSpec("vision-2")] });
    const model = runtime.getModel("recording", "vision"), switchedModel = runtime.getModel("recording-switched", "vision-2"); assert.ok(model); assert.ok(switchedModel);
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")); sent.push(body); providerCall++;
      if (providerCall === 1) return new Response([
        'data: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"vision","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"capture-call","type":"function","function":{"name":"test_capture","arguments":"{}"}}]},"finish_reason":null}]}\n\n',
        'data: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"vision","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n', "data: [DONE]\n\n",
      ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
      return new Response(['data: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"vision","choices":[{"index":0,"delta":{"content":"safe"},"finish_reason":null}]}\n\n', 'data: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"vision","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n', "data: [DONE]\n\n"].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const settings = () => SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: path.join(dir, "isolated-agent"), settingsManager: settings(), extensionFactories: [
      createAppPilotExtensionForTest({ settingsPaths, evidenceDirectory, experimentalRoute: true, helperPath: path.join(dir, "fake-helper.exe"), spawnProcess: (() => native) as any, humanUI: { hasUI: true, async confirm() { return true; } } }),
      (pi: any) => pi.registerTool({ name: "test_capture", label: "test capture", description: "test-only nested dispatcher", parameters: Type.Object({}, { additionalProperties: false }), async execute(_id: string, _args: unknown, _signal: AbortSignal, _update: unknown, ctx: any) { const outcome = await ctx.executeTool("app_pilot_capture", {}); return outcome.result; } }),
    ] });
    await writeFile(path.join(dir, "fake-helper.exe"), "MZ fake helper"); await loader.reload();
    const manager = SessionManager.create(dir, path.join(dir, "sessions"));
    const { session } = await createAgentSession({ cwd: dir, modelRuntime: runtime, model, resourceLoader: loader, sessionManager: manager, settingsManager: settings(), tools: ["test_capture", "app_pilot_capture"] });
    try {
      assert.deepEqual(session.getAllTools().map((tool: any) => tool.name).filter((name: string) => name.includes("app_pilot") || name === "test_capture"), ["app_pilot_capture", "test_capture"]);
      session.setActiveToolsByName(["test_capture", "app_pilot_capture"]);
      const scope = { appId: "fixture", executable: "C:/Apps/fixture.exe", processId: 42, processStartTime: 1234, data: ["fixture-data"], capturePolicy: { windowHandle: "42", bounds: { x: -1, y: 2, width: 2, height: 2, dpiX: 96, dpiY: 96 }, regions: [{ x: 0, y: 2, width: 1, height: 1 }], coverage: "human-defined-app-regions" }, origins: ["https://fixture.test"], operations: ["observe", "capture"], lifetimeMs: 60_000 };
      await session.prompt(`/app-pilot authorize ${JSON.stringify(scope)}`);
      await session.prompt("Capture the approved fixture");
      assert.ok(manager.getEntries().some((entry: any) => entry.type === "custom" && entry.customType === "app-pilot-screenshot-v1"), `capture provenance custom entry persisted in SDK history; entries=${JSON.stringify(manager.getEntries())}`);
      assert.deepEqual(native.requests.map((request: any) => request.operation), ["handshake", "grant-init", "grant-admission", "grant-admission"], "real helper startup/issuer protocol and discovery-before-capture order");
      assert.equal(sent.some(body => JSON.stringify(body).includes(png())), false, "raw native pixels never reach any provider payload");
      assert.equal(sent.some(body => JSON.stringify(body).includes(redactedPng())), false, "owned pixels are not projected into tool output, hooks or provider history");
      assert.equal(native.admissions.map(item => item.purpose).join(","), "discovery,observed-target");
      assert.equal(native.admissions[0].operation, "observe"); assert.equal(native.admissions[1].operation, "capture");
      assert.equal(native.admissions[0].session, manager.getSessionId()); assert.equal(native.admissions[1].session, manager.getSessionId());
      assert.equal(native.admissions[0].task, "standalone-app-pilot"); assert.equal(native.admissions[1].task, "standalone-app-pilot");
      assert.equal(native.admissions[0].app, "C:\\APPS\\FIXTURE.EXE"); assert.equal(native.admissions[1].app, "C:\\APPS\\FIXTURE.EXE");
      assert.equal(native.admissions[0].processId, 42); assert.equal(native.admissions[1].processId, 42);
      assert.equal(native.admissions[1].provider, "recording"); assert.equal(native.admissions[1].model, "vision");
      assert.deepEqual([native.admissions[1].windowHandle, native.admissions[1].x, native.admissions[1].y, native.admissions[1].width, native.admissions[1].height, native.admissions[1].dpiX, native.admissions[1].dpiY], ["42", -1, 2, 2, 2, 96, 96]);
      const resultEntry = manager.getEntries().find((entry: any) => entry.type === "message" && entry.message?.role === "toolResult" && entry.message?.toolName === "test_capture");
      assert.ok(resultEntry, "actual SDK dispatched tool result retained");
      assert.equal(JSON.stringify(resultEntry).includes(redactedPng()), false, "nested registered AppPilot result never carries the redacted pixels");
      assert.equal(JSON.stringify(resultEntry).includes(png()), false, "SDK result never stores the native source pixels");
      assert.match(JSON.stringify(resultEntry), /Pixels are retained only in run-scoped redacted evidence and are not projected into tool output/);
      assert.match(JSON.stringify(resultEntry), /ev_[a-f0-9]{32}/);
      assert.ok(JSON.stringify(manager.getEntries()).includes(APP_PILOT_EVIDENCE_TERMS), "capture provenance retains the current privacy terms reference");
      const ownedEvidenceDirs = (await readdir(evidenceDirectory).catch(() => [] as string[])).filter((name) => name.startsWith("app-pilot-evidence-"));
      assert.ok(ownedEvidenceDirs.length > 0, "actual registered capture created a run-local managed evidence directory");
      const evidenceRoot = path.join(evidenceDirectory, ownedEvidenceDirs[0]);
      const evidenceFile = (await readdir(evidenceRoot)).find((name) => name.startsWith("ev_") && name.endsWith(".png"));
      assert.ok(evidenceFile, "the only owned pixel copy is the run-scoped redacted evidence file");
      const storedBytes = await readFile(path.join(evidenceRoot, evidenceFile!));
      const provenanceEntry = manager.getEntries().find((entry: any) => entry.type === "custom" && entry.customType === "app-pilot-screenshot-v1") as any;
      assert.equal(createHash("sha256").update(storedBytes).digest("hex"), provenanceEntry.data.sha256, "provenance hash binds the stored redacted bytes");
      assert.notEqual(storedBytes.toString("base64"), png(), "the owned store never holds the native source pixels");
      await session.prompt("/app-pilot revoke");
      let tempEntries = await readdir(evidenceDirectory).catch(() => [] as string[]);
      for (let i = 0; i < 400 && ownedEvidenceDirs.some((name) => tempEntries.includes(name)); i++) { await new Promise(resolve => setTimeout(resolve, 25)); tempEntries = await readdir(evidenceDirectory).catch(() => [] as string[]); }
      assert.equal(ownedEvidenceDirs.some((name) => tempEntries.includes(name)), false, "revoke removes actual AppPilot-owned evidence files while SDK JSONL remains");
      await session.prompt("Continue after revoke");
      const subsequent = sent.at(-1), serialized = JSON.stringify(subsequent);
      assert.equal(serialized.includes(redactedPng()), false, "same warm session's actual next provider payload cannot replay owned pixels");
      assert.ok(subsequent.messages.some((message: any) => message.role === "system"));
      const pairedCall = subsequent.messages.find((message: any) => message.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.some((call: any) => call.id === "capture-call"));
      const pairedResult = subsequent.messages.find((message: any) => message.role === "tool" && message.tool_call_id === "capture-call");
      assert.ok(pairedCall, "revoke projection keeps the actual assistant tool call paired"); assert.ok(pairedResult, "revoke projection keeps the actual tool result paired");
      assert.match(JSON.stringify(pairedResult), /Authorized redacted screenshot/); assert.match(JSON.stringify(pairedResult), /not projected into tool output/);
      await session.setModel(switchedModel!); await session.prompt("After provider and model switch");
      assert.equal(JSON.stringify(sent.at(-1)).includes(redactedPng()), false, "different provider/model receives no previous capture");
      assert.match(JSON.stringify(sent.at(-1)), /Authorized redacted screenshot/); assert.equal(sent.at(-1).model, "vision-2");
      await session.setModel(model!); await session.prompt("Switch back after revoke");
      assert.equal(JSON.stringify(sent.at(-1)).includes(redactedPng()), false, "switching back cannot revive revoked grant"); assert.equal(sent.at(-1).model, "vision");
      assert.equal(manager.getEntries().some((entry: any) => entry.type === "custom" && entry.customType === "app-pilot-screenshot-v1"), true, "revoke suppresses projection without erasing legitimate provenance JSONL");
      const persistedFile = manager.getSessionFile(); assert.ok(persistedFile); const persisted = await readFile(persistedFile!, "utf8");
      assert.match(persisted, /app-pilot-screenshot-v1/); assert.equal(persisted.includes(png()), false, "raw source pixels are never persisted in the SDK transcript"); assert.equal(persisted.includes(redactedPng()), false, "owned redacted pixels are never persisted in the SDK transcript");
      assert.doesNotMatch(persisted, /"apiKey"\s*:/i); assert.doesNotMatch(persisted, /"grantKey"\s*:/i);
      const restoredManager = SessionManager.open(persistedFile!, path.join(dir, "sessions"));
      assert.ok(restoredManager.getBranch().some((entry: any) => entry.type === "message" && entry.message?.role === "toolResult" && /Authorized redacted screenshot/.test(JSON.stringify(entry.message))), "real SDK restore keeps the bounded metadata result, not pixels");
      assert.equal(JSON.stringify(restoredManager.getBranch()).includes(redactedPng()), false, "restored history never contains owned pixels");
      const restoredLoader = new DefaultResourceLoader({ cwd: dir, agentDir: path.join(dir, "restored-agent"), settingsManager: settings(), extensionFactories: [appPilotExtension] }); await restoredLoader.reload();
      const restored = await createAgentSession({ cwd: dir, modelRuntime: runtime, model, resourceLoader: restoredLoader, sessionManager: restoredManager, settingsManager: settings(), noTools: "all" });
      try {
        await restored.session.reload();
        await restored.session.prompt("After persisted session reload");
        assert.equal(JSON.stringify(sent.at(-1)).includes(redactedPng()), false, "fresh runtime restore never turns retained screenshot into outbound authority");
        assert.match(JSON.stringify(sent.at(-1)), /Authorized redacted screenshot/);
        const forkCwd = path.join(dir, "forked-workspace"), forkManager = SessionManager.forkFrom(persistedFile!, forkCwd, path.join(dir, "forked-sessions"));
        assert.ok(forkManager.getBranch().some((entry: any) => entry.type === "message" && entry.message?.role === "toolResult" && /Authorized redacted screenshot/.test(JSON.stringify(entry.message))), "SDK fork retains the bounded metadata history only");
        assert.equal(JSON.stringify(forkManager.getBranch()).includes(redactedPng()), false, "forked history never inherits owned pixels");
        const forkLoader = new DefaultResourceLoader({ cwd: forkCwd, agentDir: path.join(dir, "forked-agent"), settingsManager: settings(), extensionFactories: [appPilotExtension] }); await forkLoader.reload();
        const forked = await createAgentSession({ cwd: forkCwd, modelRuntime: runtime, model, resourceLoader: forkLoader, sessionManager: forkManager, settingsManager: settings(), noTools: "all" });
        try {
          await forked.session.prompt("After actual SDK fork");
          assert.equal(JSON.stringify(sent.at(-1)).includes(redactedPng()), false, "forked session cannot inherit source disclosure authority");
        } finally { forked.session.dispose(); }
        const captureUser = restoredManager.getBranch().find((entry: any) => entry.type === "message" && entry.message?.role === "user"); assert.ok(captureUser?.id);
        await restored.session.navigateTree(captureUser.id);
        await restored.session.prompt("After actual SDK branch navigation");
        assert.equal(JSON.stringify(sent.at(-1)).includes(redactedPng()), false, "actual tree navigation cannot replay restored screenshot bytes");
      } finally { restored.session.dispose(); }
      await session.prompt("Deterministic compaction fixture. ".repeat(40000));
      const beforeCompact = sent.length; await session.compact("Summarize safe retained context");
      assert.ok(sent.length > beforeCompact, "real SDK manual compaction issued an observable summarization request");
      assert.equal(JSON.stringify(sent.slice(beforeCompact)).includes(redactedPng()), false, "real SDK compaction summarization request cannot replay revoked AppPilot pixels");
    } finally { session.dispose(); }
  } finally { globalThis.fetch = originalFetch; await rm(dir, { recursive: true, force: true }); }
});

// The independent restored-history regression intentionally starts with durable bytes but no grant.
test("real SDK warm request projects restored AppPilot image out while preserving tool pairing and records actual outbound payload", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-sdk-"));
  const originalFetch = globalThis.fetch;
  const sent: unknown[] = [];
  const observedContexts: unknown[] = [];
  try {
    const runtime = await ModelRuntime.create({ authPath: path.join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
    runtime.registerProvider("recording", { baseUrl: "https://recording.invalid/v1", apiKey: "test-only", api: "openai-completions", models: [modelSpec("vision")] });
    runtime.registerProvider("recording-switched", { baseUrl: "https://recording-switched.invalid/v1", apiKey: "test-only", api: "openai-completions", models: [modelSpec("vision-2")] });
    const model = runtime.getModel("recording", "vision"), switchedModel = runtime.getModel("recording-switched", "vision-2"); assert.ok(model); assert.ok(switchedModel);
    globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")); sent.push(body);
      return new Response(['data: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"vision","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n', 'data: {"id":"fixture","object":"chat.completion.chunk","created":1,"model":"vision","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n', "data: [DONE]\n\n"].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const manager = SessionManager.inMemory(), encoded = png();
    manager.appendCustomEntry("app-pilot-screenshot-v1", { version: 1, captureId: "persisted-capture", sha256: requireHash(encoded), owner: "standalone-app-pilot", sessionId: manager.getSessionId(), provider: "recording", model: "vision", termsRef: "terms-v1", createdAt: Date.now() });
    manager.appendMessage({ role: "user", content: "Inspect the prior capture", timestamp: Date.now() } as any);
    manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "capture-call", name: "app_pilot_capture", arguments: {} }], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: Date.now() } as any);
    manager.appendMessage({ role: "toolResult", toolCallId: "capture-call", toolName: "app_pilot_capture", content: [{ type: "text", text: "capture available in earlier authorized run" }, { type: "image", data: encoded, mimeType: "image/png" }], isError: false, timestamp: Date.now() } as any);
    const settings = () => SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: path.join(dir, "agent"), settingsManager: settings(), extensionFactories: [appPilotExtension, (pi: any) => pi.on("context", (event: any) => { observedContexts.push(event.messages.map((message: any) => ({ role: message.role, contentTypes: Array.isArray(message.content) ? message.content.map((part: any) => part.type) : "string" }))); })] });
    await loader.reload();
    const { session } = await createAgentSession({ cwd: dir, modelRuntime: runtime, model, resourceLoader: loader, sessionManager: manager, settingsManager: settings(), tools: [] });
    try {
      await session.prompt("Continue safely"); await session.prompt("/app-pilot revoke"); await session.setModel(switchedModel!); await session.prompt("Continue after provider switch");
      assert.equal(sent.length, 2); assert.ok(observedContexts.length > 0);
      for (const raw of sent) {
        const payload = raw as any, serialized = JSON.stringify(payload); assert.equal(serialized.includes(encoded), false); assert.match(serialized, /withheld 1 screenshot/);
        const assistant = payload.messages.find((m: any) => m.role === "assistant" && Array.isArray(m.tool_calls)); assert.ok(assistant, "paired assistant tool call remains in outbound context");
        const result = payload.messages.find((m: any) => m.role === "tool" && m.tool_call_id === "capture-call"); assert.ok(result, "paired tool result remains in outbound context");
        assert.match(JSON.stringify(result), /capture available in earlier authorized run/); assert.match(JSON.stringify(result), /withheld 1 screenshot/); assert.doesNotMatch(JSON.stringify(payload), /image_url|Attached image/); assert.ok(payload.messages.some((message: any) => message.role === "system"));
      }
      assert.equal((sent[0] as any).model, "vision"); assert.equal((sent[1] as any).model, "vision-2", "explicit provider/model switch used no fallback");
    } finally { session.dispose(); }
  } finally { globalThis.fetch = originalFetch; await rm(dir, { recursive: true, force: true }); }
});
function requireHash(encoded: string): string { return createHash("sha256").update(Buffer.from(encoded, "base64")).digest("hex"); }
