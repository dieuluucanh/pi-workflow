/**
 * Host Build-composition gate integration.
 *
 * The production extension must not create a "looks like Build" child from a
 * fixed Workflow-only allowlist. A host either attests/resolves the same Build
 * composition direct execution uses, or ordinary Orchestrator execution refuses
 * before a run/child/round exists. Direct Build and every other mode are
 * unaffected.
 */

import assert from "node:assert/strict";
import test from "node:test";

import workflowExtension from "./index.ts";
import type { BuildCompositionPort } from "./build-composition.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakeOrchestratorChildFactory,
  makeFakePi,
  submitThenFinish,
  supportedBuildCompositionPort,
  tmpProject,
} from "./test-support.ts";

interface Boot {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  fake: ReturnType<typeof makeFakeOrchestratorChildFactory>;
  cwd: string;
  cleanup(): Promise<void>;
}

async function boot(input: {
  composition?: BuildCompositionPort;
  mode?: "tui" | "rpc" | "print" | "json";
  hasUI?: boolean;
}): Promise<Boot> {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory();
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: composition") });
  await workflowExtension(pi as never, {
    ...(input.composition ? { buildComposition: input.composition } : {}),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: fake.factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: input.hasUI ?? false,
    ...(input.mode ? { mode: input.mode } : {}),
    branch: [],
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  return {
    pi,
    ctx: made.ctx,
    fake,
    cwd,
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* shutdown is best-effort in the fake host */
      }
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    },
  };
}

async function callTool(
  b: Boot,
  name: string,
  params: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> & { code?: string } }> {
  const tool = b.pi.tools[name];
  assert.ok(tool, `${name} must be registered`);
  const result = (await tool.execute(
    `call-${name}`,
    params,
    undefined,
    undefined,
    b.ctx,
  )) as {
    content: Array<{ type: string; text?: string }>;
    details?: Record<string, unknown>;
  };
  return {
    text: result.content.map((block) => block.text ?? "").join("\n"),
    details: (result.details ?? {}) as Record<string, unknown> & {
      code?: string;
    },
  };
}

test("a stock host without the port refuses to start a run", async () => {
  const b = await boot({});
  try {
    const started = await callTool(b, "orchestrator_start", {
      title: "No port",
      steps: ["Implement row one"],
    });
    assert.equal(started.details.code, "build_composition_missing");
    assert.match(started.text, /createWorkflowHostExtension/);
    assert.equal(b.pi.tools.orchestrator_dispatch !== undefined, true);
    const dispatched = await callTool(b, "orchestrator_dispatch", {
      instructions: "Do the work",
    });
    assert.equal(dispatched.details.code, "unavailable");
    assert.equal(b.fake.startCount, 0, "no child was created");
  } finally {
    await b.cleanup();
  }
});

test("an incompatible or incomplete port is refused, not downgraded", async () => {
  const oldVersion = {
    ...supportedBuildCompositionPort(),
    version: 0,
  } as unknown as BuildCompositionPort;
  const b = await boot({ composition: oldVersion });
  try {
    const started = await callTool(b, "orchestrator_start", {
      title: "Old port",
      steps: ["Implement row one"],
    });
    assert.equal(started.details.code, "build_composition_incompatible");
    assert.equal(b.fake.startCount, 0);
  } finally {
    await b.cleanup();
  }
});

test("an unsupported one-shot host is refused before a run exists", async () => {
  const b = await boot({
    composition: supportedBuildCompositionPort(),
    mode: "print",
    hasUI: false,
  });
  try {
    const started = await callTool(b, "orchestrator_start", {
      title: "One shot",
      steps: ["Implement row one"],
    });
    assert.equal(started.details.code, "build_composition_unsupported_host");
    assert.equal(b.fake.startCount, 0);
  } finally {
    await b.cleanup();
  }
});

test("a resolution failure refuses the row before any round is charged", async () => {
  const b = await boot({
    composition: supportedBuildCompositionPort({
      resolveError: "provider profile could not be snapshotted",
    }),
  });
  try {
    const started = await callTool(b, "orchestrator_start", {
      title: "Unresolved",
      steps: ["Implement row one"],
    });
    assert.match(started.text, /created with 1 row/);
    const dispatched = await callTool(b, "orchestrator_dispatch", {
      instructions: "Do the work",
    });
    assert.equal(dispatched.details.code, "build_composition_unresolved");
    assert.match(dispatched.text, /provider profile could not be snapshotted/);
    assert.equal(b.fake.startCount, 0, "no child was created");
  } finally {
    await b.cleanup();
  }
});

test("a supported host starts one real Build child", async () => {
  const b = await boot({ composition: supportedBuildCompositionPort() });
  try {
    const started = await callTool(b, "orchestrator_start", {
      title: "Supported",
      steps: ["Implement row one"],
    });
    assert.match(started.text, /created with 1 row/);
    const dispatched = await callTool(b, "orchestrator_dispatch", {
      instructions: "Do the work",
    });
    assert.equal(dispatched.details.code, undefined);
    assert.equal(b.fake.startCount, 1);
  } finally {
    await b.cleanup();
  }
});

test("a warm child cannot be continued under a changed host composition", async () => {
  let generation = "generation-a";
  const port: BuildCompositionPort = {
    version: 1,
    describe: () => ({
      host: "test-mutable-host",
      capabilities: {
        persistentSession: true,
        interactivePermissionUi: true,
        perRootTrust: true,
        toolVerification: true,
      },
    }),
    resolve: () =>
      ({
        ok: true,
        plan: {
          version: 1,
          generation,
          capabilities: {
            persistentSession: true,
            interactivePermissionUi: true,
            perRootTrust: true,
            toolVerification: true,
          },
          projectTrusted: true,
          createResourceLoader: () => ({ reload: async () => undefined }),
        },
      }) as never,
  };
  const b = await boot({ composition: port });
  try {
    await callTool(b, "orchestrator_start", {
      title: "Composition identity",
      steps: ["Implement row one"],
    });
    const dispatched = await callTool(b, "orchestrator_dispatch", {
      instructions: "Do the work",
    });
    assert.equal(dispatched.details.code, undefined);
    const child = b.fake.created[0];
    assert.ok(child);
    // Settle so the child becomes report-ready and warm.
    await child.settle?.("report one");
    await new Promise((resolve) => setTimeout(resolve, 50));
    generation = "generation-b";
    const continued = await callTool(b, "orchestrator_continue", {
      rowRef: "1",
      repair: "Finish the remaining work.",
    });
    assert.equal(continued.details.code, "build_composition_changed");
    assert.match(continued.text, /generation-a/);
    assert.match(continued.text, /generation-b/);
  } finally {
    await b.cleanup();
  }
});
