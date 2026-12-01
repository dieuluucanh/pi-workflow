/**
 * End-to-end acceptance-path integration (real extension factory, fake host).
 *
 * This is the index/start/TODO source for row 7: it proves that a normal
 * start→stored criteria→settled report→orchestrator_accept→owned TODO
 * completion path works, that every generic TODO completion/rebinding route is
 * refused for a bound run row, and that a genuine cancellation stays a
 * cancellation rather than a completed run.
 *
 * NOTE: this file imports `index.ts`, which imports the installed Pi SDK and
 * `typebox`. In a checkout without those peer dependencies it cannot load; that
 * is a NOT RUN environment gap, not a passing test. The dependency-light
 * production rules live in orchestrator-accept.test.ts and
 * orchestrator-todo-guard.test.ts and DO run.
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
  tmpProject,
} from "./test-support.ts";

interface Boot {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  confirms: ReturnType<typeof makeFakeCtx>["confirms"];
  fake: ReturnType<typeof makeFakeOrchestratorChildFactory>;
  cleanup(): Promise<void>;
}

async function boot(confirmAnswer = true): Promise<Boot> {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory({
    settleOnPrompt: true,
    todos: [{ text: "row work", status: "completed" }],
    summary: "The authored slice is complete; row checks are not machine-proved.",
  });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: accept") });
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    createOrchestratorChild: fake.factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: true,
    confirmAnswer,
    branch: [],
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  return {
    pi,
    ctx: made.ctx,
    confirms: made.confirms,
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

async function settleTicks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function callTool(
  b: Boot,
  name: string,
  params: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> }> {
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
    details: result.details ?? {},
  };
}

interface RunRecord {
  runId: string;
  phase: string;
  rows: Array<{
    ref: string;
    revision: number;
    attempts: Array<{ attemptId: string; report?: { revision: number } }>;
    acceptance: { status: string; acceptedRevision?: number };
  }>;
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

function lastTodoStatus(b: Boot, ref: string): string | undefined {
  const entry = [...b.pi.entries]
    .reverse()
    .find((item) => item.type === "workflow");
  const items = (
    entry?.data as { todos?: Array<{ ref?: string; status?: string }> } | undefined
  )?.todos;
  return items?.find((item) => String(item.ref) === ref)?.status;
}

async function startOneRow(b: Boot): Promise<void> {
  const started = await callTool(b, "orchestrator_start", {
    title: "Acceptance",
    steps: [
      {
        text: "Row one",
        acceptance: [{ id: "manual", text: "the user reviewed the manual evidence" }],
      },
    ],
  });
  assert.match(started.text, /created with 1 row/);
}

test("accept: normal start→report→gate→owned TODO completion, with every bypass refused", async () => {
  const b = await boot(true);
  try {
    await startOneRow(b);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleTicks();

    const run = lastRun(b);
    const row = run.rows[0]!;
    const attemptId = row.attempts[row.attempts.length - 1]!.attemptId;
    assert.match(
      (await callTool(b, "orchestrator_status", {})).text,
      new RegExp(`row revision ${row.revision}`),
      "status reports the row revision and attempt identity",
    );

    const done = await callTool(b, "workflow_todo", { action: "done", step: 1 });
    assert.match(done.text, /orchestrator_accept/);
    assert.doesNotMatch(done.text, /^1\. Row one done/);

    const toggled = await callTool(b, "workflow_todo", { action: "toggle", step: 1 });
    assert.match(toggled.text, /orchestrator_accept/);

    const updated = await callTool(b, "workflow_todo", {
      action: "update",
      todos: [{ ref: "1", text: "Row one", status: "completed" }],
    });
    assert.match(updated.text, /cannot bypass acceptance/);

    const cleared = await callTool(b, "workflow_todo", { action: "clear" });
    assert.match(cleared.text, /Clear refused/);

    assert.notEqual(lastTodoStatus(b, "1"), "completed");
    assert.equal(lastRun(b).rows[0]?.acceptance.status, "pending");

    // The checklist has no machine-checkable requirement, so the override path
    // needs a genuine host user decision (the fake confirmation dialog).
    const accepted = await callTool(b, "orchestrator_accept", {
      rowRef: "1",
      expectedRunId: run.runId,
      expectedAttemptId: attemptId,
      expectedRevision: row.revision,
      evidenceSummary: "read the report and the retained attempt record",
      overrideReason: "the user reviewed the manual evidence",
    });
    assert.match(accepted.text, /Accepted row 1/);
    assert.equal(b.confirms.length, 1, "the host asked the user, not the model");
    assert.equal(lastTodoStatus(b, "1"), "completed");
    assert.equal(lastRun(b).rows[0]?.acceptance.status, "accepted");
    assert.equal(lastRun(b).phase, "completed");

    const duplicate = await callTool(b, "orchestrator_accept", {
      rowRef: "1",
      expectedRunId: run.runId,
      expectedAttemptId: attemptId,
      expectedRevision: lastRun(b).rows[0]!.revision,
      evidenceSummary: "duplicate",
      overrideReason: "duplicate",
    });
    assert.match(duplicate.text, /already_accepted|stale_revision/);
  } finally {
    await b.cleanup();
  }
});

test("accept: a denied user decision leaves the row unaccepted", async () => {
  const b = await boot(false);
  try {
    await startOneRow(b);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleTicks();
    const run = lastRun(b);
    const row = run.rows[0]!;
    const refused = await callTool(b, "orchestrator_accept", {
      rowRef: "1",
      expectedRunId: run.runId,
      expectedAttemptId: row.attempts[row.attempts.length - 1]!.attemptId,
      expectedRevision: row.revision,
      evidenceSummary: "reviewed",
      overrideReason: "please accept",
    });
    assert.match(refused.text, /authorization_denied/);
    assert.notEqual(lastTodoStatus(b, "1"), "completed");
    assert.equal(lastRun(b).rows[0]?.acceptance.status, "pending");
  } finally {
    await b.cleanup();
  }
});

test("cancel stays cancellation: it never completes the run as accepted work", async () => {
  const b = await boot(true);
  try {
    await startOneRow(b);
    const cancelled = await callTool(b, "workflow_todo", {
      action: "cancel",
      step: 1,
    });
    assert.match(cancelled.text, /cancelled/);
    assert.equal(lastTodoStatus(b, "1"), "cancelled");
    assert.equal(lastRun(b).phase, "cancelled");
    assert.notEqual(lastRun(b).rows[0]?.acceptance.status, "accepted");
  } finally {
    await b.cleanup();
  }
});
