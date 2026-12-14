/**
 * Build-parity loop: one legal correctness repair, then acceptance.
 *
 * A required command failing is a code/correctness reason to continue. An
 * unrelated probe failure is residual and does not veto the declared check.
 * The loop therefore spends its work rounds on real work, not on harness noise.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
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

interface Boot {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  fake: ReturnType<typeof makeFakeOrchestratorChildFactory>;
  cleanup(): Promise<void>;
}

async function boot(): Promise<Boot> {
  const { cwd, agentDir } = tmpProject();
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test"], { cwd });
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  execFileSync("git", ["add", "seed.txt"], { cwd });
  execFileSync("git", ["commit", "-qm", "seed"], { cwd });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory({
    holdPrompt: true,
    todos: [{ text: "row work", status: "completed" }],
  });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: parity loop") });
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

async function ticks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 25));
}

function emitCommand(
  b: Boot,
  callId: string,
  command: string,
  exitCode: number,
): void {
  const child = b.fake.created[b.fake.created.length - 1];
  assert.ok(child);
  child.emit({
    type: "tool_execution_start",
    toolCallId: callId,
    toolName: "bash",
    args: { command },
  });
  child.emit({
    type: "tool_execution_end",
    toolCallId: callId,
    toolName: "bash",
    args: { command },
    result: { structuredContent: { exit_code: exitCode } },
    durationMs: 5,
    isError: exitCode !== 0,
  });
}

function settle(b: Boot, summary: string, afterEdit?: () => void): void {
  const child = b.fake.created[b.fake.created.length - 1];
  assert.ok(child);
  child.emit({
    type: "tool_execution_end",
    toolCallId: "edit-1",
    toolName: "edit",
    args: { path: "src/row-work.ts" },
    durationMs: 1,
    isError: false,
  });
  // A passing command must be observed after the round's final edit.
  afterEdit?.();
  child.settle(summary);
}

test("a required failure repairs once, passes, and the row is accepted", async () => {
  const b = await boot();
  try {
    const started = await callTool(b, "orchestrator_start", {
      title: "Parity loop",
      steps: [
        {
          text: "Implement row one",
          acceptance: [
            {
              id: "tests",
              text: "npm test passes",
              check: { kind: "command", match: "npm test", exitCode: 0 },
            },
          ],
        },
      ],
    });
    assert.match(started.text, /created with 1 row/);
    const dispatched = await callTool(b, "orchestrator_dispatch", {
      instructions: "Implement row one",
    });
    assert.equal(dispatched.details.code, undefined);

    // Round 1: an incidental grep miss AND the required test failing. The
    // required check (not the probe) is the reason the row is not acceptable.
    emitCommand(b, "c1", "grep -n missing src/a.ts", 1);
    emitCommand(b, "c2", "npm test", 1);
    settle(b, "first attempt");
    await ticks();

    const status = await callTool(b, "orchestrator_status", {});
    assert.match(status.text, /required command failed/);
    assert.doesNotMatch(status.text, /incidental command did not exit 0.*required/);

    const continued = await callTool(b, "orchestrator_continue", {
      rowRef: "1",
      repair: "Fix the failing assertion and rerun the required test.",
    });
    assert.equal(continued.details.code, undefined);

    // Round 2 on the SAME child: the required test now passes.
    settle(b, "second attempt", () => emitCommand(b, "c3", "npm test", 0));
    await ticks();

    const after = await callTool(b, "orchestrator_status", {});
    assert.match(after.text, /Row acceptance: evaluated/);
    const runEntry = [...b.pi.entries]
      .reverse()
      .find((entry) => entry.type === "workflow");
    const run = (runEntry?.data as { orchestratorRun?: any })?.orchestratorRun;
    const row = run?.rows.find((candidate: any) => candidate.ref === "1");
    const attempt = row?.attempts?.[row.attempts.length - 1];
    const accepted = await callTool(b, "orchestrator_accept", {
      rowRef: "1",
      expectedRunId: run?.runId,
      expectedAttemptId: attempt?.attemptId,
      expectedRevision: row?.revision,
      evidenceSummary: "the required test passed on the latest attempt",
      reviews: [],
    });
    assert.equal(accepted.details.code, undefined);
    assert.match(accepted.text, /accepted/i);
    // The accepted-and-commit result carries the bounded next action, and the
    // accept never launches a child itself.
    assert.match(accepted.text, /Next: /);
    assert.equal(typeof accepted.details.next, "string");
    const createdBefore = b.fake.created.length;
    const stale = await callTool(b, "orchestrator_accept", {
      rowRef: "1",
      expectedRunId: run?.runId,
      expectedAttemptId: attempt?.attemptId,
      expectedRevision: row?.revision,
      evidenceSummary: "a second accept must be refused",
      reviews: [],
    });
    assert.ok(stale.details.code, "a stale/repeated accept returns a refusal");
    assert.equal(
      b.fake.created.length,
      createdBefore,
      "accept never launches a child",
    );
  } finally {
    await b.cleanup();
  }
});
