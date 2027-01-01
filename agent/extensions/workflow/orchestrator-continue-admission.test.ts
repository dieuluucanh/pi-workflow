/**
 * Production continuation admission (row 8 repair).
 *
 * This suite loads the REAL extension factory, the real controller and the fake
 * in-process child, so the fast-continuation races are exercised through the
 * production path rather than a mock:
 *
 *   - a continue whose `child.prompt` emits `agent_settled` SYNCHRONOUSLY must
 *     end as attempt a2 `reported` with a2's report/evidence, never `running`
 *     and never a stale refusal of the (already recorded) a2 round;
 *   - a continue whose prompt rejects immediately must record exactly one
 *     failed a2 round (one failure wake), never leave a `running` a2 with a
 *     disposed child and never rewrite the a1 report;
 *   - the row revision/attempt history is consumed exactly once per admitted
 *     round (no duplicate startAttempt).
 *
 * NOT RUN in an environment without the local `@earendil-works/*` packages:
 * importing `index.ts` fails at module resolution there. A pass here is
 * hermetic host coverage, not live-provider acceptance.
 */

import assert from "node:assert/strict";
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
  type FakeOrchestratorChildOptions,
  supportedParentToolSurface,
} from "./test-support.ts";

interface Boot {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  fake: ReturnType<typeof makeFakeOrchestratorChildFactory>;
  prompts: string[];
  cwd: string;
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
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: continue admission") });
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
    prompts,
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

interface PersistedAttempt {
  attemptId: string;
  kind: string;
  outcome: string;
  sessionId?: string;
  report?: unknown;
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
    attempts: PersistedAttempt[];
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

/** Every parent wake that carried a child report, in order. */
function reportWakes(b: Boot): string[] {
  return b.pi.sent
    .map(
      (item) =>
        (item.content as { customType?: string; content?: string } | undefined),
    )
    .filter(
      (content) =>
        content?.customType === "workflow-orchestrator-report" &&
        typeof content.content === "string",
    )
    .map((content) => content!.content as string);
}

async function settleTicks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 25));
}

async function startOneRow(b: Boot): Promise<void> {
  const started = await callTool(b, "orchestrator_start", {
    title: "Continuation admission",
    steps: ["Implement row one"],
  });
  assert.match(started.text, /created with 1 row/);
}

/** Dispatch row 1, let its held child settle, and confirm the warm retention. */
async function dispatchThenReport(b: Boot): Promise<PersistedRun> {
  await startOneRow(b);
  const dispatched = await callTool(b, "orchestrator_dispatch", {
    rowRef: "1",
    instructions: "Initial instruction for the row.",
  });
  assert.match(dispatched.text, /Dispatched row 1\/1/);
  b.fake.created[0]?.settle("first recorded report");
  await settleTicks();
  const run = lastRun(b);
  assert.equal(run.rows[0]?.attempts.length, 1);
  assert.equal(run.rows[0]?.attempts[0]?.outcome, "reported");
  const status = await callTool(b, "orchestrator_status", {});
  assert.match(
    status.text,
    /retained/,
    "the reported child must still be retained warm before the continue",
  );
  return run;
}

test("continue: a synchronous settle inside the new prompt reports a2, never a stale a1", async () => {
  let promptIndex = 0;
  await withBoot(
    {
      holdPrompt: true,
      onPrompt: (_text, session) => {
        promptIndex += 1;
        // The SECOND prompt is the continuation: settle while the controller
        // is still inside child.prompt(), before admission could return.
        if (promptIndex === 2) session.settle("second recorded report");
      },
    },
    async (b) => {
      const before = await dispatchThenReport(b);
      const revisionBefore = before.rows[0]?.revision ?? 0;
      assert.equal(reportWakes(b).length, 1, "the first report woke the parent once");

      const continued = await callTool(b, "orchestrator_continue", {
        rowRef: "1",
        repair: "finish the remaining bounded check",
      });
      assert.match(continued.text, /Continued row 1/);
      await settleTicks();

      const after = lastRun(b);
      const row = after.rows[0]!;
      assert.equal(b.prompts.length, 2, "the same retained child was re-prompted once");
      assert.equal(row.attempts.length, 2, "exactly one new work round was recorded");
      const second = row.attempts[1]!;
      assert.equal(second.kind, "continue");
      assert.equal(
        second.sessionId,
        row.attempts[0]?.sessionId,
        "the continue reuses the retained session",
      );
      assert.equal(
        second.outcome,
        "reported",
        "the fast settlement belongs to a2, not a stale a1 running round",
      );
      assert.notEqual(second.attemptId, row.attempts[0]?.attemptId);
      assert.equal(
        row.revision,
        revisionBefore + 2,
        "the admitted attempt and its recorded report each bump the row revision exactly once",
      );
      assert.match(row.lastReport ?? "", /second recorded report/);
      assert.equal(
        reportWakes(b).length,
        2,
        "one wake for the first report and exactly one for the continuation",
      );
      assert.match(reportWakes(b)[1] ?? "", /attempt=\S+/);
      const runs = b.pi.entries.filter((item) => item.type === "workflow");
      assert.ok(runs.length >= 1);
      assert.equal(
        b.pi.sent.some(
          (item) =>
            (item.content as { customType?: string } | undefined)?.customType ===
            "workflow-orchestrator-report",
        ),
        true,
      );
    },
  );
});

test("continue: an immediately rejected prompt records one failed a2, not a running ghost", async () => {
  let promptIndex = 0;
  await withBoot(
    {
      holdPrompt: true,
      onPrompt: () => {
        promptIndex += 1;
        if (promptIndex === 2) throw new Error("provider exploded on continue");
      },
    },
    async (b) => {
      const before = await dispatchThenReport(b);
      const revisionBefore = before.rows[0]?.revision ?? 0;
      const firstReport =
        before.rows[0]?.lastReport ?? "";

      const continued = await callTool(b, "orchestrator_continue", {
        rowRef: "1",
        repair: "retry the remaining bounded check",
      });
      // Admission returns promptly; the rejection is reported for a2.
      assert.equal(typeof continued.text, "string");
      await settleTicks();

      const after = lastRun(b);
      const row = after.rows[0]!;
      assert.equal(row.attempts.length, 2, "no duplicate or lost work round");
      const second = row.attempts[1]!;
      assert.equal(second.kind, "continue");
      assert.equal(
        second.outcome,
        "failed",
        "an immediately rejected prompt is a recorded failure, never a running ghost",
      );
      assert.equal(
        row.revision,
        revisionBefore + 2,
        "the admitted attempt and its recorded failure each bump the row revision exactly once",
      );
      assert.match(row.lastReport ?? "", /provider exploded on continue/);
      assert.notEqual(row.lastReport, firstReport);
      assert.equal(
        row.attempts[0]?.outcome,
        "reported",
        "the earlier recorded report is preserved",
      );
      const wakes = reportWakes(b);
      assert.equal(wakes.length, 2, "one settle wake and exactly one failure wake");
      assert.match(wakes[1] ?? "", /failed|failed/i);
      assert.match(wakes[1] ?? "", /orchestrator_retry \(fresh\)|orchestrator_retry/);
    },
  );
});

test("continue: a released child refuses without consuming a round or a revision", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    // Real production expiry: a 60ms warm window, exactly as configured.
    fs.mkdirSync(path.join(b.cwd, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(b.cwd, ".pi", "settings.json"),
      JSON.stringify({ workflow: { orchestrator: { continueGraceMs: 60 } } }),
      "utf8",
    );
    const before = await dispatchThenReport(b);
    const revisionBefore = before.rows[0]?.revision ?? 0;

    // Wait for the unref'ed grace timer to release the retained child once.
    await new Promise((resolve) => setTimeout(resolve, 120));
    const released = await callTool(b, "orchestrator_status", {});
    assert.doesNotMatch(
      released.text,
      /retained warm for a bounded repair round/,
      "the warm window expired before the continue",
    );

    const refused = await callTool(b, "orchestrator_continue", {
      rowRef: "1",
      repair: "finish the remaining bounded check",
    });
    assert.equal(refused.details.code, "released");
    assert.match(
      refused.text,
      /child released — use orchestrator_retry \(fresh\)/,
    );

    const after = lastRun(b);
    const row = after.rows[0]!;
    assert.equal(row.attempts.length, 1, "no attempt was consumed");
    assert.equal(row.revision, revisionBefore, "no revision was consumed");
    assert.equal(row.attempts[0]?.outcome, "reported");
    assert.equal(b.prompts.length, 1, "the released child was never re-prompted");
    assert.equal(
      reportWakes(b).length,
      1,
      "expiry never rewrites or re-wakes the recorded report",
    );
  });
});

function builderNodes(b: Boot): Array<{
  nodeId: string;
  status: string;
  sessionId: string;
  refs?: { runId?: string; rowRef?: string; attemptId?: string };
}> {
  const agentDir = path.join(path.dirname(b.cwd), "agent");
  const base = path.join(agentDir, "worktrees");
  if (!fs.existsSync(base)) return [];
  const out: Array<any> = [];
  for (const root of fs.readdirSync(base)) {
    const nodesDir = path.join(base, root, "nodes");
    if (!fs.existsSync(nodesDir)) continue;
    for (const file of fs.readdirSync(nodesDir)) {
      if (!file.endsWith(".json")) continue;
      const node = JSON.parse(fs.readFileSync(path.join(nodesDir, file), "utf8"));
      if (node.role === "builder") out.push(node);
    }
  }
  return out;
}

test("continue: warm continuation advances the single node attempt and keeps handle guards live", async () => {
  let promptIndex = 0;
  await withBoot(
    {
      holdPrompt: true,
      onPrompt: (_text, session) => {
        promptIndex += 1;
        if (promptIndex === 2) session.settle("second recorded report");
      },
    },
    async (b) => {
      await dispatchThenReport(b);
      const beforeNodes = builderNodes(b);
      assert.equal(beforeNodes.length, 1);
      assert.equal(beforeNodes[0]?.status, "reported");
      assert.equal(beforeNodes[0]?.refs?.attemptId, lastRun(b).rows[0]?.attempts[0]?.attemptId);
      const continued = await callTool(b, "orchestrator_continue", {
        rowRef: "1",
        repair: "finish the continued check",
      });
      assert.match(continued.text, /Continued row 1/);
      await settleTicks();
      const after = lastRun(b);
      const second = after.rows[0]?.attempts[1];
      assert.ok(second && second.kind === "continue");
      const nodes = builderNodes(b);
      assert.equal(nodes.length, 1, "no second worktree node for the warm continuation");
      assert.equal(nodes[0]?.refs?.attemptId, second.attemptId);
      assert.equal(nodes[0]?.status, "reported", "continued attempt still updates status");
      assert.equal(after.rows[0]?.attempts[0]?.outcome, "reported", "earlier attempt remains in native ledger");
    },
  );
});

test("continue: a rejected continuation leaves the node current attempt and status unchanged", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await dispatchThenReport(b);
    const before = builderNodes(b);
    assert.equal(before.length, 1);
    const beforeAttempt = before[0]?.refs?.attemptId;
    const beforeStatus = before[0]?.status;
    const refused = await callTool(b, "orchestrator_continue", {
      rowRef: "1",
      repair: "x".repeat(4_001),
    });
    assert.equal(refused.details.code, "invalid");
    assert.match(refused.text, /bounded|4000|too long/i);
    const after = builderNodes(b);
    assert.equal(after.length, 1);
    assert.equal(after[0]?.refs?.attemptId, beforeAttempt);
    assert.equal(after[0]?.status, beforeStatus);
  });
});
