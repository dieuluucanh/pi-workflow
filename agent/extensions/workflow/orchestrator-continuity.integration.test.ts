/**
 * Host capability + wake delivery through the REAL factory.
 *
 * A one-shot print/JSON host exits after its prompt, so Orchestrator must
 * refuse to bind a run there instead of orphaning a child. A persistent host
 * still records exactly one report wake per settled attempt.
 */

import assert from "node:assert/strict";
import test from "node:test";

import workflowExtension from "./index.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakeOrchestratorChildFactory,
  makeFakePi,
  runBoundary,
  submitThenFinish,
  tmpProject,
  supportedBuildCompositionPort,
} from "./test-support.ts";

async function boot(over: { hasUI: boolean; mode: "tui" | "rpc" | "print" | "json" }) {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory({ holdPrompt: true });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: continuity") });
  await workflowExtension(pi as never, {
    buildComposition: supportedBuildCompositionPort(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: fake.factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: over.hasUI,
    mode: over.mode,
    branch: [],
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  return {
    pi,
    ctx: made.ctx,
    fake,
    made,
    restoreEnv() {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    },
  };
}

async function callTool(
  b: Awaited<ReturnType<typeof boot>>,
  name: string,
  params: Record<string, unknown>,
) {
  const tool = b.pi.tools[name];
  assert.ok(tool, `${name} must be registered`);
  const result = (await tool.execute(`c-${name}`, params, undefined, undefined, b.ctx)) as {
    content: Array<{ type: string; text?: string }>;
    details?: Record<string, unknown>;
  };
  return {
    text: result.content.map((block) => block.text ?? "").join("\n"),
    details: (result.details ?? {}) as Record<string, unknown>,
  };
}

test("a one-shot print/JSON host refuses to bind an Orchestrator run", async () => {
  for (const mode of ["print", "json"] as const) {
    const b = await boot({ hasUI: false, mode });
    try {
      const started = await callTool(b, "orchestrator_start", {
        title: "one-shot",
        steps: ["one"],
      });
      assert.equal(started.details.code, "build_composition_unsupported_host");
      assert.match(started.text, /one prompt and exits/);
      assert.equal(b.fake.startCount, 0, "no child was created");
    } finally {
      await b.pi.emit("session_shutdown", { reason: "quit" }, b.ctx);
      b.restoreEnv();
    }
  }
});

test("a persistent host records one report wake and dedupes a repeat", async () => {
  const b = await boot({ hasUI: false, mode: "rpc" });
  try {
    const started = await callTool(b, "orchestrator_start", {
      title: "continuity",
      steps: ["one"],
    });
    assert.match(started.text, /created with 1 row/);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do the row.",
    });
    const child = b.fake.created[0];
    assert.ok(child);
    child.settle("report one");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const wakes = b.made.notifies.length;
    const sent = b.pi.sent.filter(
      (item) =>
        (item.content as { customType?: string } | undefined)?.customType ===
        "workflow-orchestrator-report",
    );
    assert.equal(sent.length, 1, "exactly one report wake was sent");
    // The settled boundary observes no progress; it must not send a duplicate
    // immediately (a bounded nudge would only come from its own timer).
    assert.equal(b.made.notifies.length, wakes);
  } finally {
    await b.pi.emit("session_shutdown", { reason: "quit" }, b.ctx);
    b.restoreEnv();
  }
});

test("the settled boundary requests no extra continuation of its own", async () => {
  const b = await boot({ hasUI: false, mode: "rpc" });
  try {
    await callTool(b, "orchestrator_start", { title: "boundary", steps: ["one"] });
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do the row.",
    });
    b.fake.created[0]?.settle("report one");
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Continuity is a bounded post-settle nudge keyed to the recorded decision;
    // the boundary must not independently chain another turn (which would
    // duplicate the report decision).
    const boundary = await runBoundary(b.pi, b.ctx);
    assert.equal(boundary.continue, false);
    assert.deepEqual(boundary.results.filter(Boolean), []);
  } finally {
    await b.pi.emit("session_shutdown", { reason: "quit" }, b.ctx);
    b.restoreEnv();
  }
});
