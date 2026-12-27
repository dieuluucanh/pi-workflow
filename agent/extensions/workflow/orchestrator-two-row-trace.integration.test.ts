/**
 * Clean two-row factory trace (plan row 12).
 *
 * The REAL extension factory, a deterministic fake host and a scripted child
 * session. Row 1 carries a machine command plus a review-only criterion; the
 * child runs the command once for the unchanged state; the parent reviews it,
 * accepts, and the accept result names the next action. Stale and held cases
 * are explicit. No provider, no credentials, no live session.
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
  prompts: string[];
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
  const prompts: string[] = [];
  // Capture the exact packet the child receives without changing its behaviour.
  const factory = async (input: unknown) => {
    const result = await fake.factory(input as never);
    const child = (result as { child?: { prompt: (text: string) => Promise<void> } })
      .child;
    if (result.ok && child) {
      const original = child.prompt.bind(child);
      child.prompt = async (text: string) => {
        prompts.push(text);
        return original(text);
      };
    }
    return result;
  };
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: two rows") });
  await workflowExtension(pi as never, {
    parentToolSurface: supportedParentToolSurface(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: factory as never,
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
    prompts,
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

interface RunRecord {
  rows: Array<{
    ref: string;
    revision: number;
    hold?: { holdId: string };
    attempts: Array<{
      attemptId: string;
      instruction: string;
      evidence?: { commands?: Array<{ command: string; exitCode?: number }> };
    }>;
  }>;
  phase?: string;
}

function lastRun(b: Boot): RunRecord {
  const entry = [...b.pi.entries]
    .reverse()
    .find((item) => item.type === "workflow");
  const run = (entry?.data as { orchestratorRun?: unknown } | undefined)
    ?.orchestratorRun;
  assert.ok(run, "a workflow entry must carry the run record");
  return run as RunRecord;
}

async function ticks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 25));
}

function emitCheck(b: Boot, callId: string, command: string, exitCode: number): void {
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

function settleAfterEdit(b: Boot, summary: string): void {
  const child = b.fake.created[b.fake.created.length - 1];
  assert.ok(child);
  child.emit({
    type: "tool_execution_end",
    toolCallId: `edit-${summary}`,
    toolName: "edit",
    args: { path: "src/row-work.ts" },
    durationMs: 1,
    isError: false,
  });
  child.settle(summary);
}

test("two rows: one packet per row, one check per unchanged state, parent advance", async () => {
  const b = await boot();
  try {
    const started = await callTool(b, "orchestrator_start", {
      title: "Two-row trace",
      steps: [
        {
          text: "Row one",
          acceptance: [
            {
              id: "tests",
              text: "npm test passes",
              check: { kind: "command", match: "npm test", exitCode: 0 },
            },
            { id: "review", text: "Parent reviews the diff" },
          ],
        },
        { text: "Row two", dependsOn: ["1"] },
      ],
    });
    assert.match(started.text, /created with 2 row/);

    const afterStart = lastRun(b);
    const row2 = afterStart.rows.find((row) => row.ref === "2");
    assert.ok(row2);
    const held = await callTool(b, "orchestrator_hold", {
      rowRef: "2",
      cause: "prerequisite",
      outstanding: ["row one must be accepted"],
      expectedRevision: row2.revision,
    });
    assert.equal(held.details.code, undefined, held.text);

    const appendsBefore = b.pi.entries.filter(
      (entry) => entry.type === "workflow",
    ).length;
    const dispatched = await callTool(b, "orchestrator_dispatch", {
      instructions: "Implement row one",
    });
    assert.equal(dispatched.details.code, undefined, dispatched.text);

    // The child receives THIS ROW's exact bound acceptance items, and no
    // plan-wide verification command.
    assert.equal(b.prompts.length, 1);
    const packet = b.prompts[0];
    assert.match(packet, /## Row acceptance/);
    assert.match(packet, /- tests \(command\): npm test passes/);
    assert.match(packet, /- review \(parent review only\): Parent reviews the diff/);
    assert.match(packet, /THIS ROW's machine checks/);
    assert.doesNotMatch(packet, /^## Verification$/m);

    // One command invocation AFTER the last mutation, then the report.
    const firstChild = b.fake.created[b.fake.created.length - 1];
    assert.ok(firstChild);
    firstChild.emit({
      type: "tool_execution_end",
      toolCallId: "edit-1",
      toolName: "edit",
      args: { path: "src/row-work.ts" },
      durationMs: 1,
      isError: false,
    });
    emitCheck(b, "c1", "npm test", 0);
    firstChild.settle("row one done");
    await ticks();

    const afterReport = lastRun(b);
    const row1 = afterReport.rows.find((row) => row.ref === "1");
    assert.ok(row1);
    const attempt = row1.attempts[row1.attempts.length - 1];
    const checks = (attempt.evidence?.commands ?? []).filter((command) =>
      command.command.includes("npm test"),
    );
    assert.equal(checks.length, 1, "the check ran once in the unchanged state");

    const status = await callTool(b, "orchestrator_status", {});
    assert.match(
      status.text,
      /Row acceptance: (evaluated|review required)/,
    );

    const createdBeforeAccept = b.fake.created.length;
    const accepted = await callTool(b, "orchestrator_accept", {
      rowRef: "1",
      expectedRunId: (afterReport as { runId?: string }).runId,
      expectedAttemptId: attempt.attemptId,
      expectedRevision: row1.revision,
      evidenceSummary: "the required test passed on the latest attempt",
      reviews: [{ itemId: "review", rationale: "diff reviewed" }],
    });
    assert.equal(accepted.details.code, undefined, accepted.text);
    assert.match(accepted.text, /Next: /);
    assert.match(accepted.text, /Outstanding waits remain.*row 2 prerequisite/);
    assert.match(accepted.text, /orchestrator_resume_row/);
    assert.equal(
      b.fake.created.length,
      createdBeforeAccept,
      "accept never launches a child",
    );

    // Stale: a repeated accept against the same revision is refused.
    const stale = await callTool(b, "orchestrator_accept", {
      rowRef: "1",
      expectedRunId: (afterReport as { runId?: string }).runId,
      expectedAttemptId: attempt.attemptId,
      expectedRevision: row1.revision,
      evidenceSummary: "repeat",
      reviews: [],
    });
    assert.ok(stale.details.code, "a stale/repeated accept is refused");

    // Release the hold, dispatch row two, and let the parent advance.
    const heldRow = lastRun(b).rows.find((row) => row.ref === "2");
    assert.ok(heldRow?.hold);
    const resumed = await callTool(b, "orchestrator_resume_row", {
      rowRef: "2",
      expectedRevision: heldRow.revision,
      expectedHoldId: heldRow.hold.holdId,
      evidence: "row one accepted",
    });
    assert.equal(resumed.details.code, undefined, resumed.text);

    const dispatchedTwo = await callTool(b, "orchestrator_dispatch", {
      instructions: "Implement row two",
    });
    assert.equal(dispatchedTwo.details.code, undefined, dispatchedTwo.text);
    settleAfterEdit(b, "row two done");
    await ticks();

    const beforeTwo = lastRun(b);
    const rowTwo = beforeTwo.rows.find((row) => row.ref === "2");
    assert.ok(rowTwo);
    const attemptTwo = rowTwo.attempts[rowTwo.attempts.length - 1];
    const acceptedTwo = await callTool(b, "orchestrator_accept", {
      rowRef: "2",
      expectedRunId: (beforeTwo as { runId?: string }).runId,
      expectedAttemptId: attemptTwo.attemptId,
      expectedRevision: rowTwo.revision,
      evidenceSummary: "row two reviewed against its own text",
      reviews: [],
    });
    assert.equal(acceptedTwo.details.code, undefined, acceptedTwo.text);
    assert.match(acceptedTwo.text, /Next: /);
    assert.match(
      acceptedTwo.text,
      /final verification|the run is|none:/i,
      "the next action is the run-level one",
    );

    // One live mission, bounded, with the real next action.
    const missionResults = await b.pi.emit(
      "before_agent_start",
      { prompt: "next", messages: [] },
      b.ctx,
    );
    const injected = missionResults[0] as
      | { message?: { content?: string } }
      | undefined;
    const mission = injected?.message?.content ?? "";
    assert.match(mission, /Next action:/);
    assert.ok(mission.length < 20_000, "the mission stays bounded");

    const appendsAfter = b.pi.entries.filter(
      (entry) => entry.type === "workflow",
    ).length;
    assert.ok(
      appendsAfter > appendsBefore,
      "durable snapshot appends happened across the trace",
    );
  } finally {
    await b.cleanup();
  }
});
