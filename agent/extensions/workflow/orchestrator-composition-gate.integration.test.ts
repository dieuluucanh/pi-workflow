/**
 * Parent tool-surface gate integration.
 *
 * The default Workflow extension has no host composition port. An ordinary
 * Orchestrator child is built from the parent's captured callable tool surface;
 * without that surface, execution refuses before a run/child/round exists.
 */

import assert from "node:assert/strict";
import test from "node:test";

import workflowExtension from "./index.ts";
import type { ParentToolSurface } from "./parent-tool-composition.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakeOrchestratorChildFactory,
  makeFakePi,
  submitThenFinish,
  supportedParentToolSurface,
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
  parentToolSurface?: ParentToolSurface;
  mode?: "tui" | "rpc" | "print" | "json";
  hasUI?: boolean;
}): Promise<Boot> {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory();
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: parent tools") });
  await workflowExtension(pi as never, {
    ...(input.parentToolSurface
      ? { parentToolSurface: input.parentToolSurface }
      : {}),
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

test("a host with no captured parent surface refuses to start a run", async () => {
  const b = await boot({});
  try {
    const started = await callTool(b, "orchestrator_start", {
      title: "No surface",
      steps: ["Implement row one"],
    });
    assert.equal(started.details.code, "build_tools_unavailable");
    assert.match(started.text, /parent callable tool surface/);
    assert.equal(b.fake.startCount, 0, "no child was created");
  } finally {
    await b.cleanup();
  }
});

test("an unsupported one-shot host is refused before a run exists", async () => {
  const b = await boot({
    parentToolSurface: supportedParentToolSurface(),
    mode: "print",
    hasUI: false,
  });
  try {
    const started = await callTool(b, "orchestrator_start", {
      title: "One shot",
      steps: ["Implement row one"],
    });
    assert.equal(started.details.code, "build_tools_unsupported_host");
    assert.equal(b.fake.startCount, 0);
  } finally {
    await b.cleanup();
  }
});

test("a supported parent surface starts and dispatches one real Build child", async () => {
  const b = await boot({ parentToolSurface: supportedParentToolSurface() });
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
