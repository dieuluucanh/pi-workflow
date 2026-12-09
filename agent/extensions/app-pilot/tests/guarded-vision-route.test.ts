import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { APP_PILOT_VISION_PROVIDER, registerAppPilotGuardedVision, type GuardedVisionRoute } from "../guarded-vision-route.ts";

const BASE = "https://offline-vision.invalid/v1";
const DESTINATION = `${BASE}/chat/completions`;
const UNSUPPORTED_BASE = "https://unsupported-vision.invalid/v1";
const MODEL = "offline-model";
const KEY = "synthetic-key";
const CAPTURE = "ev_0123456789abcdef0123456789abcdef";
const UNKNOWN = "ev_00000000000000000000000000000000";
// Fixed synthetic PNG vectors, not captures, approvals or human receipts.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRZkAAAAASUVORK5CYII=";
const OTHER_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const SSE = [
  `data: ${JSON.stringify({ id: "offline", object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n`,
  `data: ${JSON.stringify({ id: "offline", object: "chat.completion.chunk", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
  "data: [DONE]\n\n",
].join("");

function offlineBoundary(t: TestContext) {
  const sends: { url: string; body: string; authorization: string }[] = [];
  const attempts: string[] = [];
  let onConnect = () => {};
  let respond = (): { status: number; location?: string } => ({ status: 200 });
  const request = (url: URL, options: https.RequestOptions, callback: (incoming: Readable) => void) => {
    assert.equal(url.href, DESTINATION, "actual socket URL, not SDK model labels");
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, true);
    attempts.push(url.href);
    const socket = Object.assign(new EventEmitter(), { authorized: true });
    const req = Object.assign(new EventEmitter(), {
      setTimeout() {},
      destroy(error: Error) { req.emit("error", error); },
      end(body: string) {
        assert.equal(typeof body, "string");
        const headers = options.headers as Record<string, string>;
        sends.push({ url: url.href, body, authorization: headers.authorization });
        const response = respond();
        callback(Object.assign(Readable.from([Buffer.from(response.status === 200 ? SSE : '{"error":{"message":"offline retry"}}')]), {
          statusCode: response.status,
          headers: { "content-type": response.status === 200 ? "text/event-stream" : "application/json", "retry-after-ms": "1", ...(response.location ? { location: response.location } : {}) },
        }));
      },
    });
    queueMicrotask(() => { req.emit("socket", socket); onConnect(); socket.emit("secureConnect"); });
    return req;
  };
  t.mock.method(https, "request", request);
  const unsupported: { url: string; body: string }[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | string, init?: RequestInit) => {
    const url = String(input);
    assert.equal(url, `${UNSUPPORTED_BASE}/chat/completions`, "any other unguarded fetch (including a redirect) is unexpected");
    unsupported.push({ url, body: String(init?.body) });
    return new Response(SSE, { headers: { "content-type": "text/event-stream" } });
  });
  return { sends, unsupported, attempts, beforeConnect(cb: () => void) { onConnect = cb; }, respond(cb: typeof respond) { respond = cb; } };
}

async function harness(t: TestContext, desktop: boolean) {
  const dir = await mkdtemp(path.join(tmpdir(), "row2-guarded-vision-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "cwd");
  const agentDir = path.join(dir, "agent");
  await Promise.all([mkdir(cwd), mkdir(agentDir)]);
  const modelRuntime = await ModelRuntime.create({ authPath: path.join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  const boundary = offlineBoundary(t);
  const state = { authorized: false, brokenPolicy: false, rewriteModel: false, throwHook: false, replaceMarker: false, hookErrors: 0 };
  const reads: string[] = [];
  const hooks: string[] = [];
  const route: GuardedVisionRoute = { baseUrl: BASE, model: MODEL, apiKey: KEY, readAuthorizedPng(id, destination) {
    assert.deepEqual(destination, { requestUrl: DESTINATION, model: MODEL });
    reads.push(id);
    if (state.brokenPolicy) throw new Error("synthetic policy read failure");
    return state.authorized && id === CAPTURE ? PNG : undefined;
  } };
  modelRuntime.registerProvider("unsupported", { api: "openai-completions", apiKey: KEY, baseUrl: UNSUPPORTED_BASE,
    models: [{ id: MODEL, name: MODEL, input: ["text", "image"], reasoning: false, contextWindow: 8192, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  });
  const observer: InlineExtension = (pi) => {
    pi.on("before_provider_request", (event) => {
      const payload = JSON.stringify(event.payload);
      assert.ok(!payload.includes(PNG), "AppPilot media must not enter hooks");
      hooks.push(payload);
      if (state.throwHook) throw new Error("synthetic hook failure");
      if (state.rewriteModel) return { ...(event.payload as object), model: "drifted-wire-model" };
      if (state.replaceMarker) return JSON.parse(payload.replaceAll(UNKNOWN, CAPTURE));
    });
  };
  const factory: InlineExtension = (pi) => registerAppPilotGuardedVision(pi, route);
  // The public registration API is the same in stock file extensions and Desktop builtin factories.
  // Terminal's file-loader test below also drives this implementation through a regular file
  // entry. The recording boundary never implements the authorization or the retry.
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false, provider: { maxRetries: 1, maxRetryDelayMs: 1000 } } });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [desktop ? { name: "app-pilot-vision-test", builtin: true, factory } : factory, observer],
  });
  await resourceLoader.reload();
  const { session, extensionsResult } = await createAgentSession({ cwd, agentDir, resourceLoader, settingsManager,
    sessionManager: SessionManager.inMemory(cwd), modelRuntime, noTools: "all" });
  t.after(() => session.dispose());
  assert.deepEqual(extensionsResult.errors, []);
  await session.bindExtensions({ onError: (error) => {
    if (error.event === "before_provider_request" && error.error.includes("synthetic hook failure")) state.hookErrors++;
    else assert.fail(error.error);
  } });
  const selected = modelRuntime.getModel(APP_PILOT_VISION_PROVIDER, MODEL);
  assert.ok(selected);
  await session.setModel(selected);
  return { ...boundary, state, reads, hooks, session, modelRuntime, selected };
}

const images = [{ type: "image" as const, mimeType: "image/png", data: OTHER_PNG }];
function promptCapture(session: Awaited<ReturnType<typeof createAgentSession>>["session"], captureId = CAPTURE) {
  return session.prompt(`app-pilot-media:${captureId}`, { images });
}

for (const desktop of [false, true]) {
  const host = desktop ? "synthetic Desktop builtin" : "stock public Terminal SDK";
  test(`${host}: only the authorized current capture reaches the exact direct provider request`, async (t) => {
    const fx = await harness(t, desktop);
    fx.state.authorized = true;
    await fx.session.prompt("inspect the synthetic fixture", { images });
    assert.ok(!fx.sends.at(-1)?.body.includes(PNG), "the same destination is not capture authorization");
    await promptCapture(fx.session);
    assert.deepEqual(fx.reads, [CAPTURE]);
    assert.equal(fx.sends.length, 2);
    const sent = fx.sends[1];
    assert.equal(sent.url, DESTINATION);
    assert.equal(JSON.parse(sent.body).model, MODEL);
    assert.equal(sent.authorization, `Bearer ${KEY}`);
    assert.ok(sent.body.includes(PNG));
    assert.ok(sent.body.includes(OTHER_PNG));
    assert.ok(!sent.body.includes(`app-pilot-media:${CAPTURE}`));
    assert.ok(sent.body.includes("inspect the synthetic fixture"));
    assert.equal(fx.session.messages.at(-1)?.role, "assistant");
    assert.ok(!JSON.stringify(fx.session.sessionManager.getEntries()).includes(PNG), "owned bytes are never stored with the transcript");

    // On a fresh turn, revoke after HTTPS setup but before its first req.end.
    fx.beforeConnect(() => { fx.state.authorized = false; });
    await promptCapture(fx.session);
    assert.equal(fx.sends.length, 3);
    assert.deepEqual(fx.reads, [CAPTURE, CAPTURE]);
    assert.ok(!fx.sends[2].body.includes(PNG));
    assert.ok(fx.sends[2].body.includes(OTHER_PNG));

    // Even when capture policy would allow the nominated route, another route
    // never gains the vault read. Unrelated image content still sends.
    const unsupported = fx.modelRuntime.getModel("unsupported", MODEL);
    assert.ok(unsupported);
    await fx.session.setModel(unsupported);
    fx.state.authorized = true;
    await promptCapture(fx.session);
    assert.equal(fx.sends.length, 3);
    assert.deepEqual(fx.reads, [CAPTURE, CAPTURE]);
    assert.equal(fx.unsupported.length, 1);
    assert.ok(!fx.unsupported[0].body.includes(PNG));
    assert.ok(fx.unsupported[0].body.includes(OTHER_PNG));
  });

  test(`${host}: retries revalidate at write; revocation during transport setup prevents disclosure`, async (t) => {
    const fx = await harness(t, desktop);
    fx.state.authorized = true;
    fx.respond(() => {
      if (fx.sends.length === 1) return { status: 503 };
      return { status: 200 };
    });
    fx.beforeConnect(() => { if (fx.attempts.length === 2) fx.state.authorized = false; });
    await promptCapture(fx.session);
    assert.equal(fx.sends.length, 2, "Pi AI's provider-level HTTP retry actually reached the socket boundary");
    assert.equal(fx.hooks.length, 1, "Pi's payload hook did not run again for that provider retry");
    assert.deepEqual(fx.reads, [CAPTURE, CAPTURE]);
    assert.ok(fx.sends[0].body.includes(PNG));
    assert.ok(!fx.sends[1].body.includes(PNG));
    assert.ok(fx.sends[1].body.includes(OTHER_PNG));
  });
}

test("unknown or revoked reference, thrown policy/hook, rewritten marker and unsupported provider never see AppPilot media", async (t) => {
  const fx = await harness(t, false);
  await promptCapture(fx.session);
  fx.state.authorized = true;
  await promptCapture(fx.session, UNKNOWN);
  fx.state.replaceMarker = true;
  await promptCapture(fx.session, UNKNOWN);
  fx.state.replaceMarker = false;
  fx.state.brokenPolicy = true;
  await promptCapture(fx.session);
  fx.state.brokenPolicy = false;
  fx.state.throwHook = true;
  fx.state.authorized = false;
  await promptCapture(fx.session);
  assert.equal(fx.state.hookErrors, 1);
  assert.deepEqual(fx.reads, [CAPTURE, UNKNOWN, CAPTURE, CAPTURE]);
  assert.equal(fx.sends.length, 5);
  assert.ok(fx.sends.every((request) => !request.body.includes(PNG) && request.body.includes(OTHER_PNG)));

  const unsupported = fx.modelRuntime.getModel("unsupported", MODEL);
  assert.ok(unsupported);
  await fx.session.setModel(unsupported);
  fx.state.authorized = true;
  await promptCapture(fx.session);
  assert.equal(fx.state.hookErrors, 2, "a throwing stock payload hook does not abort the ordinary provider send");
  assert.equal(fx.unsupported.length, 1);
  assert.ok(fx.unsupported[0].body.includes(OTHER_PNG));
  assert.ok(!fx.unsupported[0].body.includes(PNG));
  assert.equal(fx.reads.length, 4);
});

test("wire model drift, endpoint drift with same provider/model, and redirect do not open another destination", async (t) => {
  const fx = await harness(t, false);
  fx.state.authorized = true;
  fx.state.rewriteModel = true;
  await promptCapture(fx.session);
  assert.deepEqual(fx.attempts, []);
  assert.deepEqual(fx.reads, []);
  fx.state.rewriteModel = false;
  await fx.session.setModel({ ...fx.selected, baseUrl: UNSUPPORTED_BASE });
  await promptCapture(fx.session);
  assert.deepEqual(fx.attempts, []);
  assert.deepEqual(fx.reads, []);
  await fx.session.setModel(fx.selected);
  await fx.modelRuntime.setRuntimeApiKey(APP_PILOT_VISION_PROVIDER, "changed-account-key");
  await promptCapture(fx.session);
  assert.deepEqual(fx.attempts, []);
  assert.deepEqual(fx.reads, []);
  await fx.modelRuntime.removeRuntimeApiKey(APP_PILOT_VISION_PROVIDER);
  fx.respond(() => ({ status: 307, location: `${UNSUPPORTED_BASE}/chat/completions` }));
  await promptCapture(fx.session);
  assert.deepEqual(fx.attempts, [DESTINATION]);
  assert.deepEqual(fx.reads, [CAPTURE]);
  assert.equal(fx.sends.length, 1);
  assert.ok(fx.sends[0].body.includes(PNG), "the one approved direct request was sent, not recalled");
  assert.deepEqual(fx.unsupported, []);
});

test("stock file loader: public route sends once and revalidates on retry", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "row2-stock-vision-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const boundary = offlineBoundary(t);
  const file = path.join(dir, "route.ts");
  const helper = import.meta.resolve("@dieulc/app-pilot/guarded-vision-route");
  const fixtureState = path.join(dir, "synthetic-state");
  await writeFile(fixtureState, PNG);
  await writeFile(file, `import { readFileSync } from "node:fs";
import { registerAppPilotGuardedVision } from ${JSON.stringify(helper)};
export default function(pi) { registerAppPilotGuardedVision(pi, {
 baseUrl: ${JSON.stringify(BASE)}, model: ${JSON.stringify(MODEL)}, apiKey: ${JSON.stringify(KEY)},
 readAuthorizedPng: (id, {requestUrl}) => id === ${JSON.stringify(CAPTURE)} && requestUrl === ${JSON.stringify(DESTINATION)}
   ? readFileSync(${JSON.stringify(fixtureState)}, "utf8") : undefined
}); }`);
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false, provider: { maxRetries: 1, maxRetryDelayMs: 1000 } } });
  const modelRuntime = await ModelRuntime.create({ authPath: path.join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, additionalExtensionPaths: [file] });
  await loader.reload();
  const { session, extensionsResult } = await createAgentSession({ cwd: dir, agentDir: dir, settingsManager, modelRuntime, resourceLoader: loader, sessionManager: SessionManager.inMemory(dir), noTools: "all" });
  t.after(() => session.dispose());
  assert.deepEqual(extensionsResult.errors, []);
  await session.bindExtensions({});
  const selected = modelRuntime.getModel(APP_PILOT_VISION_PROVIDER, MODEL);
  assert.ok(selected);
  await session.setModel(selected);
  boundary.respond(() => ({ status: boundary.sends.length === 1 ? 503 : 200 }));
  boundary.beforeConnect(() => { if (boundary.attempts.length === 2) writeFileSync(fixtureState, ""); });
  await promptCapture(session);
  assert.equal(boundary.sends.length, 2);
  assert.ok(boundary.sends[0].body.includes(PNG));
  assert.ok(!boundary.sends[1].body.includes(PNG));
});
