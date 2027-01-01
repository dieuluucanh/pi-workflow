/**
 * End-to-end Orchestrator parent/child lifecycle.
 *
 * This is the regression test the 2026-11-24 session needed: dispatch must be a
 * short admission, a settle must record a readable report and RETAIN the child
 * warmly (`reported`), the report must be steered (not left queued behind a
 * polling parent), and the next row can only dispatch after the report-ready
 * child is released (continue/retry/accept/abort).
 *
 * Everything runs against the real extension factory with a fake in-process
 * child (no provider, no terminal). The child session is the same fake the
 * controller tests use, so a settle emits the real event order
 * (`workflow_todo` → `agent_end` → `agent_settled`).
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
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
  /** Every `ctx.ui.notify` the extension published, in order. */
  notifies: ReturnType<typeof makeFakeCtx>["notifies"];
  cwd: string;
  cleanup(): Promise<void>;
}

async function boot(options: FakeOrchestratorChildOptions = {}): Promise<Boot> {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory(options);
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: lifecycle") });
  await workflowExtension(pi as never, {
    parentToolSurface: supportedParentToolSurface(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: fake.factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: true, branch: [] });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  return {
    pi,
    ctx: made.ctx,
    fake,
    notifies: made.notifies,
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

/** The durable run record as the session entry stores it. */
function lastRun(b: Boot): {
  phase: string;
  runId: string;
  title?: string;
  currentRef?: string;
  rows: Array<{
    ref: string;
    instruction?: string;
    lastReport?: string;
    lastReportAt?: number;
    revision: number;
    attempts: Array<{ attemptId: string }>;
  }>;
} {
  const entry = [...b.pi.entries]
    .reverse()
    .find((item) => item.type === "workflow");
  const run = (entry?.data as { orchestratorRun?: unknown } | undefined)
    ?.orchestratorRun;
  assert.ok(run, "a workflow entry must carry the run record");
  return run as never;
}

/** The persisted TODO list as the workflow entry stores it. */
function lastTodos(b: Boot): Array<{
  step?: number;
  text?: string;
  status?: string;
  completed?: boolean;
}> {
  const entry = [...b.pi.entries]
    .reverse()
    .find((item) => item.type === "workflow");
  const data = entry?.data as
    | { todos?: unknown; todoScopes?: { delegated?: { items?: unknown } } }
    | undefined;
  // Delegation rows are the run's TODOs now; the legacy field is only a
  // fallback for older snapshots.
  const todos = data?.todoScopes?.delegated?.items ?? data?.todos;
  assert.ok(Array.isArray(todos), "a workflow entry must carry the todo list");
  return todos as never;
}

/** Let the settle microtask and the deferred child dispose run. */
async function settleTicks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function startTwoRows(b: Boot): Promise<void> {
  const started = await callTool(b, "orchestrator_start", {
    title: "Lifecycle",
    steps: ["Row one", "Row two"],
  });
  assert.match(started.text, /created with 2 row/);
}

/**
 * Close a row through the REAL acceptance gate.
 *
 * A bound run row never completes through `workflow_todo`, so a run reaches
 * `completed` only by accepting every row. These hermetic plain-root tests have
 * no machine-checkable evidence, so the fake host user decision
 * (`ctx.ui.confirm`) is the authorized-override seam; that is host coverage of
 * the acceptance path, never live-human proof.
 */
async function acceptReportedRow(b: Boot, ref: string): Promise<void> {
  const run = lastRun(b);
  const row = run.rows.find((candidate) => candidate.ref === ref);
  assert.ok(row, `row ${ref} exists in the bound run`);
  const latest = row.attempts[row.attempts.length - 1];
  assert.ok(latest, `row ${ref} has a recorded attempt to accept`);
  const accepted = await callTool(b, "orchestrator_accept", {
    rowRef: ref,
    expectedRunId: run.runId,
    expectedAttemptId: latest.attemptId,
    expectedRevision: row.revision,
    evidenceSummary: "read the recorded report and its retained evidence",
    overrideReason: "the test host user reviewed the manual evidence",
  });
  assert.match(accepted.text, /accept/i);
}

/** Dispatch, settle and ACCEPT every row so the run completes on its own. */
async function completeRunByAcceptance(b: Boot): Promise<void> {
  for (const row of lastRun(b).rows) {
    await callTool(b, "orchestrator_dispatch", {
      rowRef: row.ref,
      instructions: `Do row ${row.ref}.`,
    });
    const child = b.fake.created[b.fake.created.length - 1];
    assert.ok(child, "a fake child exists for the dispatched row");
    child.settle(`row ${row.ref} reported`);
    await settleTicks();
    await acceptReportedRow(b, row.ref);
  }
  assert.equal(lastRun(b).phase, "completed");
}

test("dispatch is a short admission; settle reports, retains warm, then releases for the next row", async () => {
  await withBoot(
    {
      holdPrompt: true,
      todos: [{ text: "Write the change", status: "completed" }],
      summary: "The row is done. Not committed: the commit policy is 'never'.",
    },
    async (b) => {
      await startTwoRows(b);

      const dispatched = await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
      assert.match(dispatched.text, /Dispatched row 1\/2/);
      assert.equal(b.fake.created.length, 1, "one child was created");
      assert.equal(
        b.fake.created[0]?.promptCalls,
        1,
        "the child received the kickoff",
      );
      let run = lastRun(b);
      assert.equal(run.phase, "running");
      assert.equal(
        run.rows[0]?.lastReport,
        undefined,
        "the dispatch returned while the child is still running",
      );

      b.fake.created[0]?.settle("The row is done. Not committed: the commit policy is 'never'.");
      await settleTicks();

      run = lastRun(b);
      assert.equal(
        run.phase,
        "idle",
        "the run record is idle; the CHILD stays owned as reported/warm",
      );
      assert.match(run.rows[0]?.lastReport ?? "", /^Status: settled/m);
      assert.match(run.rows[0]?.lastReport ?? "", /## Child summary\nThe row is done/);
      assert.equal(
        b.fake.created[0]?.disposeCalls,
        0,
        "a recorded report retains the child instead of disposing it",
      );
      const status = await callTool(b, "orchestrator_status", {});
      assert.match(status.text, /report ready \(warm, retained\)/);
      assert.match(status.text, /orchestrator_continue/);

      // Dispatching another row while the report-ready child is retained is
      // refused; the parent must release it first (accept/retry/abort).
      const blocked = await callTool(b, "orchestrator_dispatch", {
        rowRef: "2",
        instructions: "Do row two.",
      });
      assert.match(blocked.text, /retained warm/);
      const released = await callTool(b, "orchestrator_abort", {
        reason: "report reviewed",
      });
      assert.match(released.text, /Released the report-ready Build child/);
      assert.equal(b.fake.created[0]?.disposeCalls, 1);

      const report = b.pi.sent.find(
        (item) =>
          (item.content as { customType?: string } | undefined)?.customType ===
          "workflow-orchestrator-report",
      );
      assert.ok(report, "the settle woke the parent");
      assert.equal(
        (report?.options as { deliverAs?: string } | undefined)?.deliverAs,
        "steer",
        "the report is steered into the parent's next step, not queued as a follow-up",
      );

      const next = await callTool(b, "orchestrator_dispatch", {
        rowRef: "2",
        instructions: "Do row two.",
      });
      assert.match(
        next.text,
        /Dispatched row 2\/2/,
        "row 2 dispatches with no manual abort",
      );
      assert.equal(b.fake.created.length, 2);
    },
  );
});

test("a child that settles inside prompt() cannot lose its report to the dispatch record", async () => {
  await withBoot(
    { settleOnPrompt: true, summary: "synchronous settle" },
    async (b) => {
      await startTwoRows(b);
      const dispatched = await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
      await settleTicks();

      const run = lastRun(b);
      assert.equal(
        run.phase,
        "idle",
        "the run record is idle while the reported child is still owned",
      );
      assert.match(run.rows[0]?.lastReport ?? "", /synchronous settle/);
      assert.match(
        dispatched.text,
        /settled before its dispatch was recorded|Dispatched row 1\/2/,
        "the tool result is honest either way",
      );
    },
  );
});

test("a cancelled run row is terminal and completion is refused while the child is live", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await startTwoRows(b);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });

    // Run rows live in the delegation list: the parent TODO tool cannot see
    // or complete them at all, so there is nothing to bypass.
    const refused = await callTool(b, "workflow_todo", {
      action: "done",
      step: 1,
    });
    assert.match(refused.text, /not found/i);

    // A live child blocks an authoritative disposition; stop it first.
    await callTool(b, "orchestrator_abort", { reason: "row one was cancelled" });
    const cancelled = await callTool(b, "orchestrator_skip", {
      rowRef: "1",
      expectedRunId: lastRun(b).runId,
      expectedAttemptId: lastRun(b).rows[0]!.attempts.at(-1)!.attemptId,
      expectedRevision: lastRun(b).rows[0]!.revision,
      kind: "unresolved",
      reason: "row one was cancelled",
    });
    assert.match(cancelled.text, /unresolved|NOT accepted/i);

    const next = await callTool(b, "orchestrator_dispatch", {
      instructions: "Do the next row.",
    });
    assert.match(
      next.text,
      /Dispatched row 2\/2/,
      "a cancelled row is not selected as the next pending row",
    );
  });
});

test("aborting a reported child releases it and preserves the report", async () => {
  await withBoot({ holdPrompt: true, summary: "the real report" }, async (b) => {
    await startTwoRows(b);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    b.fake.created[0]?.settle("the real report");
    await settleTicks();

    const before = lastRun(b).rows[0]?.lastReport;
    assert.match(before ?? "", /the real report/);

    const aborted = await callTool(b, "orchestrator_abort", {
      reason: "already finished",
    });
    assert.match(aborted.text, /Released the report-ready Build child/);
    assert.equal(aborted.details.released, true);

    const after = lastRun(b);
    assert.equal(after.phase, "idle", "the run record stays idle");
    assert.equal(after.rows[0]?.lastReport, before, "the recorded report survives");
  });
});

test("retry with amended instructions loops back to the same row and starts a fresh child", async () => {
  await withBoot(
    {
      holdPrompt: true,
      todos: [{ text: "Write the change", status: "in_progress" }],
      summary: "I ran out of time.",
    },
    async (b) => {
      await startTwoRows(b);
      await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Original instruction.",
      });
      b.fake.created[0]?.settle("I ran out of time.");
      await settleTicks();

      const report = lastRun(b).rows[0]?.lastReport ?? "";
      // The post-fix report contract never claims Complete for a row whose
      // acceptance was not evaluated; the open child step is named as in-scope
      // work to retry with an amended instruction.
      assert.match(
        report,
        /^Suggested: Child slice finished; row acceptance NOT evaluated/m,
      );
      assert.match(
        report,
        /Unfinished in-scope work remains: repair the row with an amended instruction/,
      );
      assert.doesNotMatch(report, /^Suggested: Complete/m);

      const retried = await callTool(b, "orchestrator_retry", {
        rowRef: "1",
        instructions:
          "The typecheck at src/a.ts still fails; fix it and rerun the check.",
      });
      assert.match(retried.text, /Dispatched row 1\/2/);
      const run = lastRun(b);
      assert.equal(run.rows[0]?.instruction, "The typecheck at src/a.ts still fails; fix it and rerun the check.");
      assert.equal(run.rows[0]?.lastReport, report, "the previous report is kept");
      assert.equal(b.fake.created.length, 2, "a fresh child started");
    },
  );
});

test("a policy refusal with no open work is classified as an external blocker", async () => {
  await withBoot(
    {
      holdPrompt: true,
      todos: [
        { text: "Write the change", status: "completed" },
        {
          text: "Commit (blocked: workflow.commitPolicy=never)",
          status: "cancelled",
        },
      ],
      summary: "Not committed: the commit policy is 'never'.",
    },
    async (b) => {
      await startTwoRows(b);
      await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one and commit it.",
      });
      b.fake.created[0]?.emit({
        type: "tool_execution_end",
        toolCallId: "bash-1",
        toolName: "bash",
        isError: true,
        result: {
          content: [
            {
              type: "text",
              text: "Commit policy is 'never' (workflow.commitPolicy): `git add` is blocked.",
            },
          ],
        },
      });
      b.fake.created[0]?.settle("Not committed: the commit policy is 'never'.");
      await settleTicks();

      const report = lastRun(b).rows[0]?.lastReport ?? "";
      assert.match(report, /^Status: settled$/m);
      assert.match(report, /^Cancelled: 2\. Commit/m);
      assert.match(report, /^Policy refusals: Commit policy is 'never'/m);
      // With no row acceptance checklist the row is NOT evaluated, so the
      // suggestion is the slice-finished notice, never Complete and never the
      // evaluated-row External blocker branch.
      assert.match(
        report,
        /^Suggested: Child slice finished; row acceptance NOT evaluated/m,
      );
      assert.doesNotMatch(report, /^Suggested: Complete/m);
      assert.doesNotMatch(report, /Work remains/);
    },
  );
});

test("status is self-sufficient after a settle: settled child, counters and next action", async () => {
  await withBoot(
    {
      holdPrompt: true,
      todos: [{ text: "Write the change", status: "completed" }],
      summary: "done",
    },
    async (b) => {
      await startTwoRows(b);
      await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
      b.fake.created[0]?.settle("done");
      await settleTicks();

      const status = await callTool(b, "orchestrator_status", {});
      assert.match(status.text, /Child: report ready \(warm, retained\) · row 1\/2/);
      assert.match(status.text, /todos 1\/1 · 0 cancelled · 0 open/);
      assert.match(status.text, /report is recorded and its Build child is retained warm/);
      assert.match(status.text, /report: Status: settled/);
    },
  );
});

// ── Auto-completion when every row is settled ─────────────────────

/**
 * Step 4 of the release fix: a run must end on its own once no row is left to
 * dispatch. These pin the transition and, more importantly, the precedence
 * rule — a live child, a failure and an abort all keep the run open/not
 * completed.
 */
test("a run auto-completes when every row is accepted and no child is live", async () => {
  await withBoot(
    {
      holdPrompt: true,
      todos: [{ text: "Write the change", status: "completed" }],
      summary: "row reported",
    },
    async (b) => {
      await startTwoRows(b);

      // A bound run row never completes through workflow_todo, so the run can
      // only auto-complete after a REAL acceptance. Accept row 1 first: the
      // still-pending row 2 must keep the run open.
      await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
      b.fake.created[0]?.settle("row one reported");
      await settleTicks();
      // The parent list never contains the delegation row, so generic
      // completion cannot stand in for acceptance.
      const refusedDone = await callTool(b, "workflow_todo", {
        action: "done",
        step: 1,
      });
      assert.match(refusedDone.text, /not found/i);
      await acceptReportedRow(b, "1");
      assert.equal(
        lastRun(b).phase,
        "idle",
        "one pending row keeps the run open",
      );

      // The last accepted row completes the run with no owned child left.
      await callTool(b, "orchestrator_dispatch", {
        rowRef: "2",
        instructions: "Do row two.",
      });
      b.fake.created[1]?.settle("row two reported");
      await settleTicks();
      await acceptReportedRow(b, "2");
      assert.equal(
        lastRun(b).phase,
        "completed",
        "the last accepted row completes the run without a child",
      );
      assert.equal(
        lastRun(b).rows.length,
        2,
        "completion keeps the run record's rows",
      );

      // Status must describe the sealed run, not advertise another dispatch.
      const status = await callTool(b, "orchestrator_status", {});
      assert.match(status.text, /No further dispatch for this completed run/);
      assert.match(status.text, /orchestrator_start/);
      assert.match(status.text, /replaces this run/);
      assert.doesNotMatch(status.text, /Next: Dispatch row/);
    },
  );
});

/**
 * Step 12 of the release fix: completion must not discard the settle report.
 * The last settled row closes the run, and the replaced-by-start path later
 * still reads the report off the sealed record.
 */
test("auto-completion keeps the settled report on the completed run", async () => {
  await withBoot(
    {
      holdPrompt: true,
      todos: [{ text: "Write the change", status: "completed" }],
      summary: "Row one landed.",
    },
    async (b) => {
      await startTwoRows(b);
      await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
      b.fake.created[0]?.settle("Row one landed.");
      await settleTicks();

      assert.equal(
        lastRun(b).phase,
        "idle",
        "the run record is idle while the retained child still blocks completion",
      );
      const report = lastRun(b).rows[0]?.lastReport ?? "";
      assert.match(report, /## Child summary\nRow one landed\./);

      // Completion is refused while the child is retained, and workflow_todo
      // can never complete the bounded row: acceptance releases the child and
      // commits the owned TODO completion.
      const blockedDone = await callTool(b, "workflow_todo", { action: "done", step: 1 });
      assert.match(blockedDone.text, /not found/i);
      await acceptReportedRow(b, "1");
      assert.equal(lastRun(b).phase, "idle", "row two is still pending");
      await callTool(b, "orchestrator_dispatch", {
        rowRef: "2",
        instructions: "Do row two.",
      });
      b.fake.created[1]?.settle("Row two landed.");
      await settleTicks();
      await acceptReportedRow(b, "2");

      const completed = lastRun(b);
      assert.equal(completed.phase, "completed");
      assert.equal(
        completed.rows[0]?.lastReport,
        report,
        "completion preserves the settle report verbatim",
      );
      assert.equal(
        typeof completed.rows[0]?.lastReportAt,
        "number",
        "the report timestamp survives completion",
      );

      const status = await callTool(b, "orchestrator_status", {});
      assert.match(status.text, /No further dispatch for this completed run/);
      assert.match(status.text, /report: Status: settled/);
    },
  );
});

test("a fully settled run whose child is aborted ends paused, never completed", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await startTwoRows(b);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });

    // Settle every row while the child still owns the session.
    await callTool(b, "workflow_todo", { action: "cancel", step: 1 });
    await callTool(b, "workflow_todo", { action: "cancel", step: 2 });
    assert.equal(
      lastRun(b).phase,
      "running",
      "never complete a run while a child is live",
    );

    const aborted = await callTool(b, "orchestrator_abort", {
      reason: "the rows were abandoned",
    });
    assert.match(aborted.text, /Aborted the Build child for row 1/);
    await settleTicks();

    assert.equal(
      lastRun(b).phase,
      "paused",
      "the recorded abort wins over auto-completion",
    );
  });
});

test("a child failure after every row settled leaves the run interrupted", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await startTwoRows(b);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await callTool(b, "workflow_todo", { action: "cancel", step: 1 });
    await callTool(b, "workflow_todo", { action: "cancel", step: 2 });

    const child = b.fake.created[0];
    assert.ok(child);
    // Exceeding the controller's tool-call budget is a failure, not a settle,
    // so it must reach `interrupted` and never `completed`.
    for (let i = 0; i <= 300; i += 1) {
      child.emit({
        type: "tool_execution_start",
        toolCallId: `budget-${i}`,
        toolName: "read",
        args: { path: "README.md" },
      });
    }
    await settleTicks();

    assert.equal(
      lastRun(b).phase,
      "interrupted",
      "the recorded failure wins over auto-completion",
    );
  });
});

// ── Input routing across the run lifecycle ─────────────────────────

/**
 * The 2026-11-26 regression: after a run finishes, every prompt was refused
 * because the input hook derived ownership from record existence (`hasRun`)
 * instead of the run phase. A dormant run must release the session in every
 * mode, while a running child keeps steering prose.
 */
test("a completed run releases the prompt in Orchestrator and Plan mode", async () => {
  await withBoot(
    {
      holdPrompt: true,
      todos: [{ text: "Write the change", status: "completed" }],
      summary: "Row one is done.",
    },
    async (b) => {
      const started = await callTool(b, "orchestrator_start", {
        title: "Input routing",
        steps: ["Row one"],
      });
      assert.match(started.text, /created with 1 row/);
      await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
      b.fake.created[0]?.settle("Row one is done.");
      await settleTicks();

      // The single row is still open, so the run is dormant but not terminal.
      assert.equal(
        lastRun(b).phase,
        "idle",
        "the run record is idle while the reported child is still owned",
      );
      // A reported child blocks completion; acceptance releases it, commits the
      // row and lets the one-row run auto-complete.
      await acceptReportedRow(b, "1");
      assert.equal(
        lastRun(b).phase,
        "completed",
        "settling the last row through acceptance auto-completes the one-row run",
      );
      const reportBefore = lastRun(b).rows[0]?.lastReport;
      assert.match(reportBefore ?? "", /Row one is done\./);

      const child = b.fake.created[0];
      assert.ok(child);
      assert.equal(child.disposeCalls, 1, "the completed run has no live child");
      const childrenBefore = b.fake.created.length;
      const warningsBefore = b.notifies.filter(
        (item) => item.level === "warning",
      ).length;

      const idle = await b.pi.emit(
        "input",
        { text: "What changed in this run?", source: "interactive" },
        b.ctx,
      );
      assert.deepEqual(idle, [{ action: "continue" }]);
      assert.equal(
        b.notifies.filter((item) => item.level === "warning").length,
        warningsBefore,
        "a completed run shows no ownership refusal",
      );

      await b.pi.commands.plan.handler("", b.ctx);
      const plan = await b.pi.emit(
        "input",
        { text: "What changed in this run?", source: "interactive" },
        b.ctx,
      );
      assert.deepEqual(plan, [{ action: "continue" }]);
      assert.equal(
        b.notifies.filter((item) => item.level === "warning").length,
        warningsBefore,
        "Plan mode admits the prompt for a completed run too",
      );

      // The prompt reached the parent: no child was started or prompted, and
      // the sealed record is untouched.
      assert.equal(b.fake.created.length, childrenBefore);
      assert.equal(
        child.promptCalls,
        1,
        "the prompt was never delivered to a child",
      );
      assert.equal(lastRun(b).phase, "completed");
      assert.equal(lastRun(b).rows[0]?.lastReport, reportBefore);
    },
  );
});

test("a running child never receives raw user prose; the parent receives it once", async () => {
  // No `holdPrompt`: the fake kickoff resolves, which leaves the controller
  // phase `running` without settling.
  await withBoot({}, async (b) => {
    await startTwoRows(b);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    const child = b.fake.created[0];
    assert.ok(child);
    assert.equal(child.promptCalls, 1, "the kickoff was the only prompt");
    const echoesBefore = b.pi.entries.filter(
      (entry) =>
        entry.type === "workflow-orchestrator-child-transcript" ||
        JSON.stringify(entry.data ?? {}).includes("you → child"),
    ).length;

    const routed = await b.pi.emit(
      "input",
      { text: "Also cover the cancelled row.", source: "interactive" },
      b.ctx,
    );
    assert.deepEqual(routed, [{ action: "continue" }]);
    assert.equal(
      child.promptCalls,
      1,
      "raw prose is never forwarded to the running child",
    );
    const echoesAfter = b.pi.entries.filter(
      (entry) =>
        entry.type === "workflow-orchestrator-child-transcript" ||
        JSON.stringify(entry.data ?? {}).includes("you → child"),
    ).length;
    assert.equal(echoesAfter, echoesBefore, "no misleading you->child echo");

    // A live child owns custody: an authoritative disposition is refused, so
    // "every row settled while the child is live" cannot happen by design.
    const liveRow = lastRun(b).rows.find((row) => row.ref === "1")!;
    const refusedSkip = await callTool(b, "orchestrator_skip", {
      rowRef: "1",
      expectedRunId: lastRun(b).runId,
      expectedAttemptId: liveRow.attempts.at(-1)?.attemptId ?? null,
      expectedRevision: liveRow.revision,
      kind: "unresolved",
      reason: "cannot settle mid-flight",
    });
    assert.match(refusedSkip.text, /child is running|Stop or wait/i);
    assert.equal(lastRun(b).phase, "running", "the live child still owns the run");
  });
});

// ── Replacing a finished run ───────────────────────────────────────

/**
 * Step 5 of the release fix: a settled/terminal run no longer owns the
 * session, so `orchestrator_start` must replace it. Only an active run (or a
 * live child) refuses, and a refused start must leave the old record intact.
 */
test("a completed run is replaced by orchestrator_start; an active run still refuses", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await startTwoRows(b);
    const firstRunId = lastRun(b).runId;
    assert.equal(lastRun(b).phase, "idle");
    assert.equal(lastTodos(b).length, 2);

    // Rows left to settle with no live child: the run is still the active
    // record, so a second start must refuse without touching it.
    const early = await callTool(b, "orchestrator_start", {
      title: "Too soon",
      steps: ["Nope"],
    });
    assert.match(early.text, /is still active \(idle\)/);
    assert.equal(early.details.code, "state");
    assert.equal(lastRun(b).runId, firstRunId, "the refused start kept the record");
    assert.equal(lastRun(b).rows.length, 2);
    assert.equal(lastTodos(b).length, 2, "the refused start kept the TODO list");

    // Cancelling every row seals the run as cancelled (a terminal phase), and
    // the remaining checks prove only a terminal run is replaced.
    for (const ref of ["1", "2"]) {
      const current = lastRun(b).rows.find((row) => row.ref === ref)!;
      await callTool(b, "orchestrator_skip", {
        rowRef: ref,
        expectedRunId: lastRun(b).runId,
        expectedAttemptId: current.attempts.at(-1)?.attemptId ?? null,
        expectedRevision: current.revision,
        kind: "unresolved",
        reason: "cancelled by the user",
      });
    }
    assert.equal(lastRun(b).phase, "incomplete");

    const restarted = await callTool(b, "orchestrator_start", {
      title: "Replacement",
      steps: ["Fresh row one", "Fresh row two", "Fresh row three"],
    });
    assert.doesNotMatch(restarted.text, /already active|is still active/);
    assert.match(restarted.text, /created with 3 row/);

    const replaced = lastRun(b);
    assert.notEqual(replaced.runId, firstRunId, "the replacement is a new run");
    assert.equal(replaced.phase, "idle");
    assert.equal(replaced.title, "Replacement");
    assert.deepEqual(
      replaced.rows.map((row) => row.ref),
      ["1", "2", "3"],
      "the new run carries only the new rows",
    );
    assert.equal(
      replaced.rows[0]?.lastReport,
      undefined,
      "the replaced record keeps no old report",
    );
    const fresh = lastTodos(b);
    assert.equal(fresh.length, 3, "the TODO list was replaced with the new rows");
    assert.match(fresh[0]?.text ?? "", /Fresh row one/);
    assert.ok(
      fresh.every((item) => (item.status ?? (item.completed ? "completed" : "pending")) === "pending"),
      "every replacement row starts pending",
    );

    // A live child owns the session again: start refuses and keeps the record.
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    assert.equal(lastRun(b).phase, "running");
    const live = await callTool(b, "orchestrator_start", {
      title: "Too soon again",
      steps: ["Nope"],
    });
    assert.match(live.text, /still owns a Build child \(running\)/);
    assert.equal(live.details.code, "state");
    assert.equal(lastRun(b).runId, replaced.runId);
    assert.equal(lastRun(b).rows.length, 3);
    assert.equal(lastTodos(b).length, 3);

    b.fake.created[0]?.settle("row one is done");
    await settleTicks();
    assert.equal(
      lastRun(b).phase,
      "idle",
      "the run record is idle; the retained child only blocks completion",
    );
  });
});

/**
 * Step 6 of the release fix: `/orchestrator start <plan>` records the plan for
 * the model-mediated run. On a completed run it must not answer with the old
 * "A run is already bound" refusal — the terminal record stays visible until
 * the model binds the replacement through `orchestrator_start`.
 */
test("the real /orchestrator start records a plan after completion without a bound-run refusal", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await startTwoRows(b);
    for (const ref of ["1", "2"]) {
      const current = lastRun(b).rows.find((row) => row.ref === ref)!;
      await callTool(b, "orchestrator_skip", {
        rowRef: ref,
        expectedRunId: lastRun(b).runId,
        expectedAttemptId: current.attempts.at(-1)?.attemptId ?? null,
        expectedRevision: current.revision,
        kind: "unresolved",
        reason: "cancelled by the user",
      });
    }
    assert.equal(lastRun(b).phase, "incomplete");
    const runId = lastRun(b).runId;

    const planPath = path.join(b.cwd, "plan.md");
    writeFileSync(planPath, "# Plan: replacement\n\n1. Fresh row\n", "utf8");
    const warningsBefore = b.notifies.filter(
      (item) => item.level === "warning",
    ).length;
    const sentBefore = b.pi.sent.length;

    await (b.pi.commands.orchestrator.handler(
      `start ${planPath}`,
      b.ctx,
    ) as Promise<void>);

    const texts = b.notifies.map((item) => item.message).join("\n");
    assert.doesNotMatch(texts, /A run is already bound/);
    assert.doesNotMatch(texts, /still active|live Build child|before recording another plan/);
    assert.match(texts, /Plan .* recorded/);
    assert.equal(
      b.notifies.filter((item) => item.level === "warning").length,
      warningsBefore,
      "recording the plan after completion warns about nothing",
    );

    const kickoff = b.pi.sent
      .slice(sentBefore)
      .find(
        (item) =>
          (item.content as { customType?: string } | undefined)?.customType ===
          "workflow-orchestrator-start",
      );
    assert.ok(kickoff, "the start kickoff was sent to the parent model");

    const entry = [...b.pi.entries]
      .reverse()
      .find((item) => item.type === "workflow");
    assert.equal(
      (entry?.data as { planFile?: string } | undefined)?.planFile,
      planPath,
      "the approved plan is recorded as the bound plan",
    );
    assert.equal(
      lastRun(b).runId,
      runId,
      "the terminal record stays visible until the model binds the replacement",
    );
    assert.equal(lastRun(b).phase, "incomplete");
  });
});

// ── Sealing a terminal run against dispatch/retry ─────────────────

/**
 * Step 8 of the release fix: a completed or cancelled run is sealed. A stale
 * `orchestrator_dispatch`/`orchestrator_retry` call must not revive it by
 * starting a child and recording a fresh dispatch; the replacement path is
 * `orchestrator_start` with new rows.
 */
test("a terminal run refuses dispatch and retry with new-run guidance", async () => {
  for (const phase of ["completed", "cancelled"] as const) {
    await withBoot({ holdPrompt: true }, async (b) => {
      await startTwoRows(b);
      if (phase === "completed") {
        // A completed run needs every row ACCEPTED; cancellation would seal the
        // record as cancelled instead.
        await completeRunByAcceptance(b);
      } else {
        await b.pi.commands.orchestrator.handler("stop", b.ctx);
      }
      assert.equal(lastRun(b).phase, phase);
      const runId = lastRun(b).runId;
      const createdBefore = b.fake.created.length;

      const explicit = await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Run row one again.",
      });
      assert.equal(explicit.details.ok, false);
      assert.equal(explicit.details.code, "state");
      assert.match(explicit.text, new RegExp(`terminal run.*${phase}|${phase}.*terminal run`, "i"));
      assert.match(explicit.text, /orchestrator_start/);
      assert.match(explicit.text, /new rows/);

      // The default next-row path is sealed too, even with pending TODO rows.
      const fallback = await callTool(b, "orchestrator_dispatch", {
        instructions: "Run the next row.",
      });
      assert.equal(fallback.details.ok, false);
      assert.equal(fallback.details.code, "state");
      assert.match(fallback.text, /orchestrator_start/);

      const retried = await callTool(b, "orchestrator_retry", { rowRef: "1" });
      assert.equal(retried.details.ok, false);
      assert.equal(retried.details.code, "state");
      assert.match(retried.text, /orchestrator_start/);

      assert.equal(
        lastRun(b).phase,
        phase,
        "a refused dispatch/retry never revives the terminal run",
      );
      assert.equal(lastRun(b).runId, runId);
      assert.equal(
        b.fake.created.length,
        createdBefore,
        "no child was started by a sealed run",
      );

      // The status text agrees with the sealed phase: no dispatch, no stale
      // next row, and the replacement path is named.
      const status = await callTool(b, "orchestrator_status", {});
      assert.match(
        status.text,
        new RegExp(`No further dispatch for this ${phase} run`),
      );
      assert.match(status.text, /orchestrator_start/);
      assert.match(status.text, /replaces this run/);
      assert.doesNotMatch(status.text, /Next: Dispatch row/);

      // The sealed phase is replaceable, not revivable: a fresh start works
      // and carries a new runId with pending rows.
      const restarted = await callTool(b, "orchestrator_start", {
        title: `After ${phase}`,
        steps: ["Fresh row"],
      });
      assert.doesNotMatch(restarted.text, /already active|is still active/);
      assert.match(restarted.text, /created with 1 row/);
      assert.notEqual(lastRun(b).runId, runId);
      assert.equal(lastRun(b).phase, "idle");
      assert.deepEqual(
        lastTodos(b).map(
          (item) => item.status ?? (item.completed ? "completed" : "pending"),
        ),
        ["pending"],
        "the replacement rows start pending",
      );
    });
  }
});

test("parent work and delegation alternate with an explicit no-round release", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await startTwoRows(b);
    // Parent work before delegating.
    const added = await callTool(b, "workflow_todo", {
      action: "add",
      text: "Parent reviewed the merge",
    });
    assert.match(added.text, /Parent reviewed the merge/);

    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    b.fake.created[0]?.settle("row one reported");
    await settleTicks();

    // A retained report-ready child owns the worktree.
    const blocked = await b.pi.emit(
      "tool_call",
      { toolName: "edit", input: { path: "parent.txt" } },
      b.ctx,
    );
    assert.ok(
      (blocked as Array<{ block?: boolean }>).some((entry) => entry?.block === true),
      "a retained child blocks a parent write",
    );

    const run = lastRun(b);
    const row = run.rows[0]!;
    const released = await callTool(b, "orchestrator_release", {
      rowRef: "1",
      expectedRunId: run.runId,
      expectedAttemptId: row.attempts.at(-1)!.attemptId,
      expectedRevision: row.revision,
    });
    assert.match(released.text, /Released the report-ready Build child/);
    assert.equal(
      lastRun(b).rows[0]!.attempts.length,
      1,
      "release spends no work round and keeps the report",
    );

    const allowed = await b.pi.emit(
      "tool_call",
      { toolName: "edit", input: { path: "parent.txt" } },
      b.ctx,
    );
    assert.equal(
      (allowed as Array<{ block?: boolean }>).some((entry) => entry?.block === true),
      false,
      "after the release the parent may edit",
    );

    // Delegating again starts a fresh round against the same run.
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Continue row one.",
    });
    assert.equal(lastRun(b).rows[0]!.attempts.length, 2);
    assert.equal(lastRun(b).runId, run.runId, "still the same delegation run");
  });
});
