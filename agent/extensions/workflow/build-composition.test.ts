/**
 * Host Build-composition port + in-process wiring.
 *
 * Covers the pure contract (version/capability/trust refusal) and the child
 * bootstrap: the host loader is used, host tools/narrowing/custom tools reach
 * `createAgentSession`, the trust decision reaches the settings manager, and a
 * loader failure fails closed instead of falling back to a Workflow-only child.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  BUILD_COMPOSITION_VERSION,
  validateBuildCompositionPlan,
  validateBuildCompositionPort,
  type BuildCompositionPlan,
} from "./build-composition.ts";
import { createInProcessChildSession } from "./in-process-child.ts";
import { supportedBuildCompositionPort } from "./test-support.ts";

const HOST = { persistentSession: true };
const CAPS = {
  persistentSession: true,
  interactivePermissionUi: true,
  perRootTrust: true,
  toolVerification: true,
} as const;

function plan(over: Partial<BuildCompositionPlan> = {}): BuildCompositionPlan {
  return {
    version: BUILD_COMPOSITION_VERSION,
    generation: "gen-1",
    capabilities: { ...CAPS },
    projectTrusted: true,
    createResourceLoader: () => ({ reload: async () => undefined }),
    ...over,
  };
}

test("the port must attest every required capability and a version", () => {
  assert.equal(
    validateBuildCompositionPort(undefined, HOST).ok,
    false,
    "stock host refused",
  );
  const missing = validateBuildCompositionPort(
    {
      ...supportedBuildCompositionPort(),
      version: 99,
    },
    HOST,
  );
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "build_composition_incompatible");

  const partial = validateBuildCompositionPort(
    {
      version: 1,
      describe: () => ({
        host: "h",
        capabilities: { ...CAPS, perRootTrust: false },
      }),
      resolve: () => plan(),
    },
    HOST,
  );
  assert.equal(partial.ok, false);
  if (!partial.ok) assert.equal(partial.code, "build_composition_unsupported_host");
});

test("a one-shot host is refused even with a valid port", () => {
  const gate = validateBuildCompositionPort(supportedBuildCompositionPort(), {
    persistentSession: false,
  });
  assert.equal(gate.ok, false);
  if (!gate.ok) assert.equal(gate.code, "build_composition_unsupported_host");
});

test("an unresolved trust decision or loader factory refuses the plan", () => {
  const noTrust = validateBuildCompositionPlan({
    ...plan(),
    projectTrusted: "yes",
  });
  assert.equal(noTrust.ok, false);
  if (!noTrust.ok) assert.equal(noTrust.code, "build_composition_trust_unresolved");

  const noLoader = validateBuildCompositionPlan({
    ...plan(),
    createResourceLoader: undefined,
  });
  assert.equal(noLoader.ok, false);
  if (!noLoader.ok) assert.equal(noLoader.code, "build_composition_incomplete");
});

interface CapturedCreate {
  options: Record<string, unknown> | undefined;
  loaderOptions: Record<string, unknown> | undefined;
  settingsOptions: Record<string, unknown> | undefined;
  loaderReloads: number;
}

function compositionSdk(input: {
  capture: CapturedCreate;
  activeTools?: string[];
  callableTools?: string[];
  loaderThrows?: boolean;
}): unknown {
  class Loader {
    constructor(options: Record<string, unknown>) {
      input.capture.loaderOptions = options;
    }
    async reload() {
      if (input.loaderThrows) throw new Error("loader exploded");
      input.capture.loaderReloads += 1;
    }
  }
  return {
    ModelRuntime: { create: async () => ({}) },
    DefaultResourceLoader: Loader,
    SessionManager: { inMemory: () => ({}) },
    SettingsManager: {
      create: (...args: unknown[]) => {
        input.capture.settingsOptions = args[2] as Record<string, unknown>;
        return {};
      },
    },
    createAgentSession: async (options: Record<string, unknown>) => {
      input.capture.options = options;
      return {
        session: {
          getActiveToolNames: () => input.activeTools,
          getCallableToolNames: () => input.callableTools,
          subscribe: () => () => undefined,
          prompt: async () => undefined,
          followUp: async () => undefined,
          abort: async () => undefined,
          isStreaming: false,
          dispose: () => undefined,
        },
        extensionsResult: { extensions: [] },
      };
    },
  };
}

test("the child uses the host loader, tools, custom tools and trust", async () => {
  const capture: CapturedCreate = {
    options: undefined,
    loaderOptions: undefined,
    settingsOptions: undefined,
    loaderReloads: 0,
  };
  const sdk = compositionSdk({
    capture,
    activeTools: ["read", "lens_diagnostics", "workflow_todo"],
    callableTools: ["read", "lens_diagnostics", "workflow_todo", "mcp__x"],
  });
  const customTool = { name: "host_custom", execute: async () => ({}) };
  const result = await createInProcessChildSession({
    cwd: "/repo",
    agentDir: "/cfg",
    modelRef: { provider: "p", id: "m" },
    findModel: () => ({}),
    composition: plan({
      projectTrusted: false,
      initialTools: ["read", "lens_diagnostics", "workflow_todo"],
      excludeTools: ["bash"],
      customTools: [customTool],
      createResourceLoader: () => ({
        reload: async () => {
          capture.loaderReloads += 1;
        },
      }),
    }),
    sessionManager: () => ({}),
    requiredTools: ["workflow_todo"],
    loadSdk: async () => sdk,
  });
  assert.equal(result.ok, true);
  assert.equal(capture.loaderReloads, 1, "the host loader was used and reloaded");
  assert.deepEqual(capture.options?.tools, [
    "read",
    "lens_diagnostics",
    "workflow_todo",
  ]);
  assert.deepEqual(capture.options?.excludeTools, ["bash"]);
  assert.deepEqual(capture.options?.customTools, [customTool]);
  assert.deepEqual(capture.settingsOptions, { projectTrusted: false });
  assert.equal(result.activeTools?.includes("lens_diagnostics"), true);
});

test("a composition without initialTools keeps the host Build defaults", async () => {
  const capture: CapturedCreate = {
    options: undefined,
    loaderOptions: undefined,
    settingsOptions: undefined,
    loaderReloads: 0,
  };
  const sdk = compositionSdk({ capture, activeTools: ["bash"] });
  const result = await createInProcessChildSession({
    cwd: "/repo",
    agentDir: "/cfg",
    modelRef: { provider: "p", id: "m" },
    findModel: () => ({}),
    composition: plan(),
    sessionManager: () => ({}),
    loadSdk: async () => sdk,
  });
  assert.equal(result.ok, true);
  assert.equal("tools" in (capture.options ?? {}), false);
});

test("a loader failure is a composition failure, never a fallback child", async () => {
  const capture: CapturedCreate = {
    options: undefined,
    loaderOptions: undefined,
    settingsOptions: undefined,
    loaderReloads: 0,
  };
  const sdk = compositionSdk({ capture, loaderThrows: true });
  const result = await createInProcessChildSession({
    cwd: "/repo",
    agentDir: "/cfg",
    modelRef: { provider: "p", id: "m" },
    findModel: () => ({}),
    composition: plan({
      createResourceLoader: () => ({
        reload: async () => {
          throw new Error("loader exploded");
        },
      }),
    }),
    sessionManager: () => ({}),
    loadSdk: async () => sdk,
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /host Build composition/);
  assert.equal(capture.options, undefined, "no session was created");
});

test("the host runtime disposer owns child shutdown", async () => {
  const capture: CapturedCreate = {
    options: undefined,
    loaderOptions: undefined,
    settingsOptions: undefined,
    loaderReloads: 0,
  };
  const sdk = compositionSdk({ capture, activeTools: ["workflow_todo"] });
  const disposed: unknown[] = [];
  const result = await createInProcessChildSession({
    cwd: "/repo",
    agentDir: "/cfg",
    modelRef: { provider: "p", id: "m" },
    findModel: () => ({}),
    composition: plan({
      disposeSession: (session) => {
        disposed.push(session);
      },
    }),
    sessionManager: () => ({}),
    loadSdk: async () => sdk,
  });
  assert.equal(result.ok, true);
  result.session?.dispose();
  assert.equal(disposed.length, 1, "the host runtime disposer ran");
});

test("a failed composition bootstrap is disposed through the host runtime", async () => {
  const capture: CapturedCreate = {
    options: undefined,
    loaderOptions: undefined,
    settingsOptions: undefined,
    loaderReloads: 0,
  };
  const sdk = compositionSdk({
    capture,
    activeTools: [],
    callableTools: [],
  });
  const disposed: unknown[] = [];
  const result = await createInProcessChildSession({
    cwd: "/repo",
    agentDir: "/cfg",
    modelRef: { provider: "p", id: "m" },
    findModel: () => ({}),
    composition: plan({
      disposeSession: (session) => {
        disposed.push(session);
      },
    }),
    sessionManager: () => ({}),
    requiredTools: ["workflow_todo"],
    loadSdk: async () => sdk,
  });
  assert.equal(result.ok, false);
  assert.equal(disposed.length, 1, "the unverified child was disposed");
});
