/**
 * Undone dispositions advance a plain-string run without human input.
 *
 * Three plain-string rows (the incident run's own step shape): row 1 is
 * accepted, row 2 is closed `policy_undone` because a public policy forbids its
 * required commit, and row 3 still dispatches and is accepted. The run ends as
 * terminal `incomplete`, never `completed`, and no model/host confirmation is
 * requested on the policy route.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { listNodes } from "./worktree-store.ts";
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
  tmpProject,
  supportedParentToolSurface,
} from "./test-support.ts";

async function boot() {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory({
    holdPrompt: true,
    todos: [{ text: "do the row", completed: true }],
  });
  // Real git evidence so a no-checklist row can be accepted from its delta.
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test"], { cwd });
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  execFileSync("git", ["add", "seed.txt"], { cwd });
  execFileSync("git", ["commit", "-qm", "seed"], { cwd });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: dispositions") });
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
    made,
    ctx: made.ctx,
    fake,
    agentDir,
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
  b: Awaited<ReturnType<typeof boot>>,
  name: string,
  params: Record<string, unknown>,
) {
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
    details: (result.details ?? {}) as Record<string, unknown>,
  };
}

function lastRun(b: Awaited<ReturnType<typeof boot>>): any {
  const entry = [...b.pi.entries]
    .reverse()
    .find((item) => item.type === "workflow");
  const run = (entry?.data as { orchestratorRun?: unknown } | undefined)
    ?.orchestratorRun;
  assert.ok(run, "a workflow entry must carry the run record");
  return run;
}

async function settleCurrent(
  b: Awaited<ReturnType<typeof boot>>,
  summary: string,
): Promise<void> {
  const child = b.fake.created[b.fake.created.length - 1];
  assert.ok(child);
  child.emit({
    type: "tool_execution_end",
    toolCallId: `edit-${b.fake.created.length}`,
    toolName: "edit",
    args: { path: "src/row-work.ts" },
    durationMs: 1,
    isError: false,
  });
  child.settle(summary);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 25));
}

test("a policy-undone row does not block the next plain-string row, and the run ends incomplete", async () => {
  const b = await boot();
  try {
    const started = await callTool(b, "orchestrator_start", {
      title: "Disposition chain",
      steps: ["Row one", "Row two", "Row three"],
    });
    assert.match(started.text, /created with 3 row/);

    // Row 1: dispatch, report, accept.
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleCurrent(b, "row one done");
    let run = lastRun(b);
    const accept = await callTool(b, "orchestrator_accept", {
      rowRef: "1",
      expectedRunId: run.runId,
      expectedAttemptId: run.rows[0].attempts[0].attemptId,
      expectedRevision: run.rows[0].revision,
      evidenceSummary: "Reviewed row one's report and changed files.",
    });
    assert.match(accept.text, /Accepted row 1/);

    // Row 2: dispatch, report, then close policy-undone (no acceptance).
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "2",
      instructions: "Commit the migration and report.",
    });
    await settleCurrent(b, "row two blocked by commit policy");
    run = lastRun(b);
    const row2 = run.rows[1];
    const skipped = await callTool(b, "orchestrator_skip", {
      rowRef: "2",
      expectedRunId: run.runId,
      expectedAttemptId: row2.attempts[0].attemptId,
      expectedRevision: row2.revision,
      kind: "policy_undone",
      reason: "workflow.commitPolicy: never forbade the required commit",
      remainingChecks: ["git commit"],
    });
    assert.match(skipped.text, /policy_undone/);
    assert.match(skipped.text, /NOT accepted/);
    // The committed disposition projects onto the reported Builder node.
    const builderNodes: any[] = [];
    const roots = fs.existsSync(path.join(b.agentDir, "worktrees"))
      ? fs.readdirSync(path.join(b.agentDir, "worktrees"))
      : [];
    for (const root of roots) {
      for (const node of listNodes(b.agentDir, root)) {
        if (node.role === "builder" && node.refs?.rowRef === "2") builderNodes.push(node);
      }
    }
    assert.equal(builderNodes.length, 1, "row 2 has one Builder node");
    assert.equal(builderNodes[0]?.status, "cancelled", "UNDONE projects cancelled, never reported/accepted");
    assert.equal(builderNodes[0]?.refs?.attemptId, row2.attempts[0].attemptId);

    // Row 3 has no declared dependency: it still runs.
    const dispatched = await callTool(b, "orchestrator_dispatch", {
      rowRef: "3",
      instructions: "Do row three.",
    });
    assert.match(dispatched.text, /Dispatched row 3\/3/);
    await settleCurrent(b, "row three done");
    run = lastRun(b);
    const third = run.rows[2];
    const accepted = await callTool(b, "orchestrator_accept", {
      rowRef: "3",
      expectedRunId: run.runId,
      expectedAttemptId: third.attempts[0].attemptId,
      expectedRevision: third.revision,
      evidenceSummary: "Reviewed row three's report and changed files.",
    });
    assert.match(accepted.text, /Accepted row 3/);

    run = lastRun(b);
    assert.equal(run.phase, "incomplete", "the run never claims completion");
    assert.equal(run.rows[1].disposition.kind, "policy_undone");
    assert.equal(run.rows[2].attempts.length, 1, "the independent row still ran");
    assert.equal(run.rows[1].disposition.basis, "report");
    assert.equal(b.made.confirms.length, 0, "no model/host confirmation was requested");
  } finally {
    await b.cleanup();
  }
});
