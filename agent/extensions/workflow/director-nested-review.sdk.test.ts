/**
 * Real-SDK nested Reviewer startup and extension-only provider registration.
 *
 * A temporary agent dir contains models.json with ONLY a provider name, base
 * URL and API type — no model table. The model is registered on the root
 * runtime through the public provider API, matching an extension provider.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

function fixture() {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "wf-sdk-nested-review-")),
  );
  const cwd = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n");
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "root-only": {
          baseUrl: "http://127.0.0.1:9/v1",
          api: "openai-completions",
        },
      },
    }),
  );
  return { root, cwd, agentDir };
}

const REVIEW_TOOLS = [
  { name: "review_submit", parameters: {}, execute: async () => ({ content: [] }) },
  { name: "review_pass_done", parameters: {}, execute: async () => ({ content: [] }) },
];

test("real SDK: extension-only provider starts the nested Reviewer when parentProviders is forwarded", { timeout: 30_000 }, async (t) => {
  const { root, cwd, agentDir } = fixture();
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  const prevOffline = process.env.PI_OFFLINE;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_OFFLINE = "1";
  t.after(() => {
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    if (prevOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = prevOffline;
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Import only after the isolated agent dir/offline env is set.
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { createReviewSession } = await import("./review.ts");
  const { findParentProviderSurface, seedChildRuntimeProviders } = await import("./review-providers.ts");

  const rootRuntime = await ModelRuntime.create();
  rootRuntime.registerProvider("ext-prov", {
    baseUrl: "http://127.0.0.1:9/v1",
    api: "openai-completions",
    apiKey: "dummy-key",
    models: [
      { id: "planner-model", name: "Planner", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 4096, maxTokens: 512 },
      { id: "reviewer-model", name: "Reviewer", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 4096, maxTokens: 512 },
    ],
  });
  assert.equal(rootRuntime.getModel("ext-prov", "planner-model")?.provider, "ext-prov");
  assert.equal(rootRuntime.getModel("ext-prov", "reviewer-model")?.id, "reviewer-model");

  const base = {
    cwd,
    agentDir,
    modelRef: { provider: "ext-prov", id: "reviewer-model", thinking: "low" },
    findModel: (provider: string, id: string) => rootRuntime.getModel(provider, id),
    reviewPrompt: "Review the plan.",
    customTools: REVIEW_TOOLS,
  };

  // Control 1: no parent registrations forwarded → startup fails before a session.
  const control = await createReviewSession(base as never);
  assert.equal(control.ok, false);
  assert.equal(control.session, undefined);
  assert.match(control.error ?? "", /no usable auth|not in the model registry/);

  // Control 2: child-like lookup miss (the incident's registry miss) fails closed.
  const miss = await createReviewSession({
    ...base,
    findModel: () => undefined,
  } as never);
  assert.equal(miss.ok, false);
  assert.match(miss.error ?? "", /not in the model registry/);

  // Production path: the parent surface is seeded before the session exists.
  const surface = findParentProviderSurface({ modelRuntime: rootRuntime });
  assert.ok(surface, "the real root runtime exposes the provider surface");
  const started = await createReviewSession({
    ...base,
    parentProviders: surface,
  } as never);
  try {
    assert.equal(started.ok, true, started.error);
    assert.deepEqual(started.providerSeed?.seeded, ["ext-prov"]);
    assert.ok(started.activeTools?.includes("review_submit"));
    assert.ok(started.session, "the real Reviewer session exists");
  } finally {
    started.session?.dispose();
  }

  // A fresh child runtime receives both extension-only models, and a provider
  // the child already composes is skipped (present-probe, not a clobber).
  const childRuntime = await ModelRuntime.create();
  const seeded = seedChildRuntimeProviders(childRuntime, surface);
  assert.deepEqual(seeded.seeded, ["ext-prov"]);
  assert.equal(childRuntime.getModel("ext-prov", "planner-model")?.id, "planner-model");
  assert.equal(childRuntime.getModel("ext-prov", "reviewer-model")?.id, "reviewer-model");
  const again = seedChildRuntimeProviders(childRuntime, surface);
  assert.deepEqual(again.seeded, []);
  assert.deepEqual(again.skippedPresent, ["ext-prov"]);

  // Every provider mutation remained in memory: the static models.json was
  // never rewritten with a model table.
  const staticConfig = JSON.parse(
    fs.readFileSync(path.join(agentDir, "models.json"), "utf8"),
  );
  assert.deepEqual(Object.keys(staticConfig.providers), ["root-only"]);
});

test("real SDK: a native provider registration is copied to the child runtime natively", { timeout: 30_000 }, async (t) => {
  const { root, cwd, agentDir } = fixture();
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_OFFLINE = "1";
  t.after(() => {
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { fauxProvider } = await import("@earendil-works/pi-ai/compat");
  const { createReviewSession } = await import("./review.ts");
  const { findParentProviderSurface } = await import("./review-providers.ts");
  const rootRuntime = await ModelRuntime.create();
  const faux = fauxProvider();
  rootRuntime.registerNativeProvider(faux.provider);
  const surface = findParentProviderSurface({ modelRuntime: rootRuntime });
  const started = await createReviewSession({
    cwd,
    agentDir,
    modelRef: { provider: "faux", id: faux.getModel().id, thinking: "low" },
    findModel: (p: string, id: string) => rootRuntime.getModel(p, id),
    reviewPrompt: "Review.",
    customTools: REVIEW_TOOLS,
    parentProviders: surface,
  } as never);
  try {
    assert.equal(started.ok, true, started.error);
    assert.deepEqual(started.providerSeed?.seeded, ["faux"]);
    assert.ok(started.activeTools?.includes("review_submit"));
  } finally {
    started.session?.dispose();
  }
});
