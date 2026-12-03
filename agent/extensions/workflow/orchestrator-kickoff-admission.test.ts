/**
 * Production admission for exact kickoff delivery (row 4).
 *
 * This suite loads the REAL extension factory and the fake in-process child, so
 * it exercises dispatch ordering rather than a disconnected DTO or a pure
 * mock. It is deliberately the last line of proof for:
 *
 *   - an assembled kickoff overflow is refused as `instruction_too_long`
 *     before a child is created or the run/attempt/report/TODO state changes;
 *   - an instruction above the advisory threshold but inside the 12000-char
 *     kickoff budget is delivered unchanged, with the warning only in the
 *     tool-result diagnostics;
 *   - orchestrator_retry shares the same admission and preserves the prior
 *     report when its amended instruction overflows.
 *
 * NOT RUN in an environment without the local `@earendil-works/*` packages:
 * importing `index.ts` fails at module resolution there. A pass here is
 * hermetic host coverage, not live-provider acceptance.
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
  type FakeOrchestratorChildOptions,
  supportedBuildCompositionPort,
} from "./test-support.ts";

interface Boot {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  fake: ReturnType<typeof makeFakeOrchestratorChildFactory>;
  prompts: string[];
  cleanup(): Promise<void>;
}

async function boot(options: FakeOrchestratorChildOptions = {}): Promise<Boot> {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const prompts: string[] = [];
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory({
    ...options,
    onPrompt: (text, session) => {
      prompts.push(text);
      return options.onPrompt?.(text, session);
    },
  });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: admission") });
  await workflowExtension(pi as never, {
    buildComposition: supportedBuildCompositionPort(),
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
    prompts,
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

async function withBoot<T>(
  options: FakeOrchestratorChildOptions,
  fn: (boot: Boot) => Promise<T>,
): Promise<T> {
  const running = await boot(options);
  try {
    return await fn(running);
  } finally {
    await running.cleanup();
  }
}

interface ToolResult {
  text: string;
  details: Record<string, unknown>;
}

async function callTool(
  b: Boot,
  name: string,
  params: Record<string, unknown>,
): Promise<ToolResult> {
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

interface PersistedRun {
  runId: string;
  phase: string;
  currentRef?: string;
  rows: Array<{
    ref: string;
    revision: number;
    instruction?: string;
    lastReport?: string;
    attempts: Array<{ attemptId: string; kind: string }>;
  }>;
}

function lastRun(b: Boot): PersistedRun {
  const entry = [...b.pi.entries]
    .reverse()
    .find((item) => item.type === "workflow");
  const run = (entry?.data as { orchestratorRun?: unknown } | undefined)
    ?.orchestratorRun;
  assert.ok(run, "a workflow entry must carry the run record");
  return run as PersistedRun;
}

function lastTodos(b: Boot): Array<{ step?: number; status?: string; completed?: boolean }> {
  const entry = [...b.pi.entries]
    .reverse()
    .find((item) => item.type === "workflow");
  const todos = (entry?.data as { todos?: unknown } | undefined)?.todos;
  assert.ok(Array.isArray(todos), "a workflow entry must carry the todo list");
  return todos as never;
}

async function settleTicks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function startOneRow(b: Boot): Promise<void> {
  const started = await callTool(b, "orchestrator_start", {
    title: "Exact kickoff admission",
    steps: ["Implement row one"],
  });
  assert.match(started.text, /created with 1 row/);
}

test("dispatch refuses an oversized assembled kickoff before any child or state mutation", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await startOneRow(b);
    const before = lastRun(b);
    assert.equal(before.rows[0]?.revision, 0);
    assert.deepEqual(before.rows[0]?.attempts, []);
    const todosBefore = lastTodos(b);

    const refused = await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "x".repeat(12_500),
    });
    assert.equal(refused.details.code, "instruction_too_long");
    assert.match(
      refused.text,
      /^Assembled kickoff is \d+ characters; maximum is 12000\. Section sizes: .*Shorten instructions\/repair or split future work; nothing was dispatched\.$/,
    );
    assert.doesNotMatch(refused.text, /instructionFile/);
    assert.equal(b.fake.startCount, 0, "no child session was created");
    assert.equal(b.fake.created.length, 0);
    assert.equal(b.prompts.length, 0, "no prompt was submitted");

    const after = lastRun(b);
    assert.equal(after.rows[0]?.revision, before.rows[0]?.revision);
    assert.deepEqual(after.rows[0]?.attempts, [], "no attempt was consumed");
    assert.equal(after.rows[0]?.lastReport, undefined);
    assert.equal(after.currentRef, before.currentRef);
    assert.deepEqual(lastTodos(b), todosBefore, "the TODO row was not marked in progress");
    assert.equal(
      b.pi.sent.some(
        (item) =>
          (item.content as { customType?: string } | undefined)?.customType ===
          "workflow-orchestrator-report",
      ),
      false,
      "no report was produced",
    );
  });
});

test("an above-threshold instruction is delivered unchanged with an advisory-only warning", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await startOneRow(b);
    const instruction = `BEGIN\n${"i".repeat(8_100)}\nEND`;
    const dispatched = await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: instruction,
    });
    assert.match(dispatched.text, /Dispatched row 1\/1/);
    assert.match(
      dispatched.text,
      /Advisory: Instruction length 8110 exceeds advisory threshold 8000; delivery is decided by the full 12000-character kickoff budget\./,
    );
    assert.equal(
      dispatched.details.instructionWarning,
      "Instruction length 8110 exceeds advisory threshold 8000; delivery is decided by the full 12000-character kickoff budget.",
    );
    assert.equal(dispatched.details.instructionChars, instruction.length);
    const kickoffChars = Number(dispatched.details.kickoffChars);
    assert.ok(kickoffChars > instruction.length);
    assert.ok(kickoffChars <= 12_000);
    assert.equal(b.fake.created.length, 1);
    assert.equal(b.prompts.length, 1);
    assert.equal(b.prompts[0]?.length, kickoffChars);
    assert.ok(b.prompts[0]?.includes(instruction), "the full instruction was delivered");
    assert.doesNotMatch(b.prompts[0] ?? "", /advisory threshold/i);
    const run = lastRun(b);
    assert.equal(run.rows[0]?.instruction, instruction);
    assert.equal(run.rows[0]?.attempts.length, 1);
  });
});

test("retry shares the admission gate and preserves the prior report on overflow", async () => {
  await withBoot(
    { holdPrompt: true, summary: "previous report", todos: [{ text: "work", completed: true }] },
    async (b) => {
      await startOneRow(b);
      const first = await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Initial instruction.",
      });
      assert.match(first.text, /Dispatched row 1\/1/);
      b.fake.created[0]?.settle("previous report");
      await settleTicks();
      const reported = lastRun(b);
      const report = reported.rows[0]?.lastReport;
      assert.ok(report);
      assert.equal(reported.rows[0]?.attempts.length, 1);
      const revision = reported.rows[0]?.revision;

      const refused = await callTool(b, "orchestrator_retry", {
        rowRef: "1",
        instructions: "r".repeat(12_500),
      });
      assert.equal(refused.details.code, "instruction_too_long");
      assert.match(refused.text, /nothing was dispatched/);
      assert.equal(b.fake.created.length, 1, "no replacement child was created");
      assert.equal(b.prompts.length, 1, "the held child received no new prompt");

      const after = lastRun(b);
      assert.equal(after.rows[0]?.lastReport, report, "the held report survives");
      assert.equal(after.rows[0]?.revision, revision, "no revision was consumed");
      assert.equal(after.rows[0]?.attempts.length, 1, "no attempt was consumed");
    },
  );
});
