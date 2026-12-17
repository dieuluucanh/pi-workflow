/**
 * False-settlement characterization (plan row 17).
 *
 * Reproduces, deterministically, a child that produces a NORMAL final while its
 * own task-local TODO list still has open work, with no external or policy
 * blocker and demonstrated progress. The Orchestrator records the report and
 * hands the round-trip back to the parent; nothing accepts the row.
 *
 * This is the trace row 18's attempt-scoped continuation gate refers to.
 */

import assert from "node:assert/strict";
import test from "node:test";

import workflowExtension from "./index.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakeOrchestratorChildFactory,
  makeFakePi,
  submitThenFinish,
  supportedParentToolSurface,
  tmpProject,
} from "./test-support.ts";

async function boot() {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory({
    holdPrompt: true,
    todos: [
      { text: "finished item", status: "completed" },
      { text: "still open item", status: "in_progress" },
    ],
  });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: false settle") });
  await workflowExtension(pi as never, {
    parentToolSurface: supportedParentToolSurface(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: fake.factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: false, branch: [] });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  return {
    pi,
    ctx: made.ctx,
    fake,
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* best effort */
      }
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    },
  };
}

async function callTool(
  seam: Awaited<ReturnType<typeof boot>>,
  name: string,
  params: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> & { code?: string } }> {
  const tool = seam.pi.tools[name];
  assert.ok(tool, `${name} must be registered`);
  const result = (await tool.execute(
    `call-${name}`,
    params,
    undefined,
    undefined,
    seam.ctx,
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

test("a normal final with open local work hands a repair round-trip back to the parent", async () => {
  const seam = await boot();
  try {
    const started = await callTool(seam, "orchestrator_start", {
      steps: [{ text: "Row with open local work" }],
    });
    assert.match(started.text, /created with 1 row/);
    const dispatched = await callTool(seam, "orchestrator_dispatch", {
      instructions: "Implement the row",
    });
    assert.equal(dispatched.details.code, undefined, dispatched.text);

    const child = seam.fake.created[seam.fake.created.length - 1];
    assert.ok(child);
    // Demonstrated progress: a real edit happened before the final answer.
    child.emit({
      type: "tool_execution_end",
      toolCallId: "edit-1",
      toolName: "edit",
      args: { path: "src/row-work.ts" },
      durationMs: 2,
      isError: false,
    });
    // A NORMAL final: no failure, no policy refusal, no abort.
    child.settle("normal final while local work remains");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 25));

    const status = await callTool(seam, "orchestrator_status", {});
    // The report reached the parent, and the open local work is visible.
    assert.match(status.text, /report: Status: settled/);
    assert.match(status.text, /1 open/, "the open local TODO is visible");
    assert.match(status.text, /Row acceptance: /);
    assert.doesNotMatch(
      status.text,
      /policy refusal|blocked by policy|external blocker/i,
      "the reproduction has no external/policy blocker",
    );
    // The parent must decide: this is the avoidable round-trip.
    assert.match(
      status.text,
      /orchestrator_continue|orchestrator_retry|repair/i,
      "the parent is handed a repair decision",
    );

    const workflowEntry = [...seam.pi.entries]
      .reverse()
      .find((entry) => entry.type === "workflow");
    const run = (
      workflowEntry?.data as { orchestratorRun?: { rows?: Array<any> } }
    )?.orchestratorRun;
    const row = run?.rows?.[0];
    assert.ok(row);
    assert.notEqual(
      row.acceptance?.status,
      "accepted",
      "a normal final never accepts the row",
    );
  } finally {
    await seam.cleanup();
  }
});
