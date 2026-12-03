/**
 * Production per-row attempt-cap integration (row 9).
 *
 * Loads the REAL extension factory, the real controller and the fake in-process
 * child, so every public work route is exercised against the SAME shared
 * admission authority (`orchestrator-admission.ts`):
 *
 *   - orchestrator_dispatch, orchestrator_retry, orchestrator_continue;
 *   - `/orchestrator retry` and `/orchestrator resume` (reported continue and
 *     the released-child fresh fallback).
 *
 * It proves the budget is one persisted history (five TOTAL started rounds per
 * row, including the initial dispatch), that a paused→resume of the same
 * unfinished invocation is NOT charged, that busy/preflight refusals consume
 * nothing, that a cap refusal pauses the run without touching the row/report,
 * that a raised setting admits the next round only, and that a reload restores
 * the count.
 *
 * NOT RUN in an environment without the local `@earendil-works/*` packages:
 * importing `index.ts` fails at module resolution there. A pass here is
 * hermetic host coverage, not live-provider acceptance; the pure cap semantics
 * are separately covered by `orchestrator-admission.test.ts`.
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
  tmpProject,
  type FakeOrchestratorChildOptions,
  supportedBuildCompositionPort,
} from "./test-support.ts";

interface Boot {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  fake: ReturnType<typeof makeFakeOrchestratorChildFactory>;
  prompts: string[];
  cwd: string;
  agentDir: string;
  /** Session branch the boot restored (a reload has no new entry yet). */
  branch: unknown[];
  cleanup(): Promise<void>;
}

interface WorkflowEntry {
  mode?: string;
  todos?: unknown[];
  todoRevision?: number;
  orchestratorRun: PersistedRun;
  [key: string]: unknown;
}

async function boot(
  options: FakeOrchestratorChildOptions = {},
  branch: unknown[] = [],
): Promise<Boot> {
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
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: attempt cap") });
  await workflowExtension(pi as never, {
    buildComposition: supportedBuildCompositionPort(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: fake.factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: false, branch });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  return {
    pi,
    ctx: made.ctx,
    fake,
    prompts,
    cwd,
    agentDir,
    branch,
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
  branch: unknown[] = [],
): Promise<T> {
  const running = await boot(options, branch);
  try {
    return await fn(running);
  } finally {
    await running.cleanup();
  }
}

interface ToolResult {
  text: string;
  details: Record<string, unknown> & { code?: string };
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
    details: (result.details ?? {}) as ToolResult["details"],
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
  schemaVersion?: number;
  runId: string;
  phase: string;
  blockedReason?: string;
  currentRef?: string;
  title?: string;
  rows: Array<{
    ref: string;
    text?: string;
    instruction?: string;
    revision: number;
    lastReport?: string;
    lastReportAt?: number;
    attempts: PersistedAttempt[];
    acceptance?: { status: string; items: unknown[] };
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

function lastEntry(b: Boot): WorkflowEntry {
  const entry = [...b.pi.entries]
    .reverse()
    .find((item) => item.type === "workflow");
  const data = entry?.data as WorkflowEntry | undefined;
  if (data?.orchestratorRun) return data;
  // A fresh reload restores the durable record from the branch and has not
  // written a new workflow entry yet; that boot entry is still the run record.
  const restored = [...b.branch]
    .reverse()
    .find(
      (item) =>
        (item as { type?: string; customType?: string }).type === "custom" &&
        (item as { customType?: string }).customType === "workflow",
    ) as { data?: WorkflowEntry } | undefined;
  assert.ok(
    restored?.data?.orchestratorRun,
    "a workflow entry must carry the run record",
  );
  return restored.data;
}

function lastRun(b: Boot): PersistedRun {
  return lastEntry(b).orchestratorRun;
}

function branchOf(entry: WorkflowEntry): unknown[] {
  return [{ type: "custom", customType: "workflow", data: entry }];
}

async function settleTicks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 25));
}

async function startOneRow(b: Boot, title = "Attempt cap"): Promise<void> {
  const started = await callTool(b, "orchestrator_start", {
    title,
    steps: ["Implement row one"],
  });
  assert.match(started.text, /created with 1 row/);
}

/** Resolve the newest fake child, settle it and wait for the report. */
async function settleCurrent(b: Boot, summary: string): Promise<void> {
  const child = b.fake.created[b.fake.created.length - 1];
  assert.ok(child, "a fake child exists");
  // A real child edits files; emit one successful mutation so the report has
  // current-attempt evidence to evaluate (a plain empty delta is still honest,
  // but most cap tests also assert ordinary acceptance).
  child.emit({
    type: "tool_execution_end",
    toolCallId: `edit-${b.fake.created.length}`,
    toolName: "edit",
    args: { path: "src/row-work.ts" },
    durationMs: 1,
    isError: false,
  });
  child.settle(summary);
  await settleTicks();
}

/** Create a committed git repo in the temp project so git evidence is real. */
function initGitRepo(cwd: string): void {
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test"], { cwd });
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  execFileSync("git", ["add", "seed.txt"], { cwd });
  execFileSync("git", ["commit", "-qm", "seed"], { cwd });
}

/** One fresh dispatch followed by a recorded report. */
async function dispatchAndReport(b: Boot, label: string): Promise<void> {
  const dispatched = await callTool(b, "orchestrator_dispatch", {
    rowRef: "1",
    instructions: `Instruction ${label}`,
  });
  assert.match(dispatched.text, /Dispatched row 1\/1/);
  await settleCurrent(b, `report ${label}`);
}

/** One warm continue followed by a recorded report. */
async function continueAndReport(b: Boot, label: string): Promise<void> {
  const continued = await callTool(b, "orchestrator_continue", {
    rowRef: "1",
    repair: `repair ${label}`,
  });
  assert.match(continued.text, /Continued row 1/);
  await settleCurrent(b, `report ${label}`);
}

/** Charge exactly the five allowed mixed rounds through the public tools. */
async function chargeFiveMixedRounds(b: Boot): Promise<void> {
  await startOneRow(b);
  await dispatchAndReport(b, "one"); // round 1: initial fresh dispatch
  await continueAndReport(b, "two"); // round 2: post-report continue
  const third = await callTool(b, "orchestrator_retry", {
    rowRef: "1",
    instructions: "Amended instruction three",
  });
  assert.match(third.text, /Dispatched row 1\/1/);
  await settleCurrent(b, "report three"); // round 3: fresh retry
  await continueAndReport(b, "four"); // round 4: post-report continue
  const fifth = await callTool(b, "orchestrator_retry", { rowRef: "1" });
  assert.match(fifth.text, /Dispatched row 1\/1/);
  await settleCurrent(b, "report five"); // round 5: fresh retry
  assert.equal(lastRun(b).rows[0]?.attempts.length, 5);
}

test("cap: dispatch + four mixed rounds are allowed and every work route then refuses", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await chargeFiveMixedRounds(b);
    const before = lastRun(b);
    assert.equal(before.rows[0]?.attempts[0]?.kind, "fresh");
    assert.equal(before.rows[0]?.attempts[1]?.kind, "continue");
    const reportBefore = before.rows[0]?.lastReport;
    const revisionBefore = before.rows[0]?.revision;
    const retainedChild = b.fake.created[b.fake.created.length - 1];
    assert.ok(retainedChild, "a retained report-ready child exists");
    const disposeBefore = retainedChild.disposeCalls;

    const continued = await callTool(b, "orchestrator_continue", {
      rowRef: "1",
      repair: "one more round please",
    });
    assert.equal(continued.details.code, "attempt_cap");
    assert.match(continued.text, /5\/5 used/);
    assert.match(continued.text, /maxAttemptsPerRow=5/);
    assert.match(continued.text, /Remaining acceptance:/);
    assert.match(continued.text, /scripts\/audit-orchestrator-loops\.mjs/);
    const capped = lastRun(b);
    assert.equal(capped.phase, "paused");
    assert.match(capped.blockedReason ?? "", /row 1/);
    assert.equal(capped.rows[0]?.attempts.length, 5, "no silent sixth round");
    assert.equal(capped.rows[0]?.revision, revisionBefore, "the row is unchanged");
    assert.equal(capped.rows[0]?.lastReport, reportBefore);
    assert.equal(b.prompts.length, 5, "nothing was re-prompted at the cap");
    // The retained report-ready child keeps its original retention window.
    const status = await callTool(b, "orchestrator_status", {});
    assert.match(status.text, /retained/);
    assert.equal(
      retainedChild.disposeCalls,
      disposeBefore,
      "a cap refusal must not release the retained child or cancel its timer",
    );

    // /orchestrator resume of the reported child goes through the SAME cap.
    await b.pi.commands.orchestrator.handler("resume", b.ctx);
    assert.equal(lastRun(b).rows[0]?.attempts.length, 5);
    assert.equal(b.prompts.length, 5);
  });
});

test("cap: released-child dispatch, /orchestrator retry and the fresh fallback share the cap", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await chargeFiveMixedRounds(b);
    // Release the report-ready child (abort preserves the report) so dispatch
    // reaches admission instead of the "reported" routing refusal.
    await callTool(b, "orchestrator_abort", { reason: "release for cap test" });
    const createdBefore = b.fake.created.length;
    const explicit = await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "another attempt",
    });
    assert.equal(explicit.details.code, "attempt_cap");
    assert.equal(lastRun(b).phase, "paused");
    assert.equal(lastRun(b).rows[0]?.attempts.length, 5);

    await b.pi.commands.orchestrator.handler("retry", b.ctx);
    assert.equal(lastRun(b).rows[0]?.attempts.length, 5, "operator retry is capped too");
    await b.pi.commands.orchestrator.handler("resume", b.ctx);
    assert.equal(
      lastRun(b).rows[0]?.attempts.length,
      5,
      "the released-child fresh fallback is capped too",
    );
    assert.equal(
      b.fake.created.length,
      createdBefore,
      "no new child was created at the cap",
    );
  });
});

test("cap: an ordinary paused resume of the unfinished invocation consumes no round", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await startOneRow(b);
    const dispatched = await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "First instruction",
    });
    assert.match(dispatched.text, /Dispatched row 1\/1/);
    assert.equal(lastRun(b).rows[0]?.attempts.length, 1);
    await b.pi.commands.orchestrator.handler("pause", b.ctx);
    await b.pi.commands.orchestrator.handler("resume", b.ctx);
    await settleCurrent(b, "report after resume");
    const run = lastRun(b);
    assert.equal(run.rows[0]?.attempts.length, 1, "pause→resume starts no new round");
    assert.equal(run.rows[0]?.attempts[0]?.outcome, "reported");
  });
});

test("cap: a busy refusal charges nothing and never pauses the working run", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await startOneRow(b);
    const first = await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "First instruction",
    });
    assert.match(first.text, /Dispatched row 1\/1/);
    const busy = await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Should be refused",
    });
    assert.equal(busy.details.code, "busy");
    const run = lastRun(b);
    assert.equal(run.rows[0]?.attempts.length, 1);
    assert.equal(run.phase, "running", "busy must not pause a working run");
    assert.equal(run.blockedReason, undefined);
    await settleCurrent(b, "report");
  });
});

test("cap: a preflight kickoff overflow at 4/5 consumes no round", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await startOneRow(b);
    await dispatchAndReport(b, "one");
    for (const label of ["two", "three", "four"]) {
      const retried = await callTool(b, "orchestrator_retry", { rowRef: "1" });
      assert.match(retried.text, /Dispatched row 1\/1/);
      await settleCurrent(b, `report ${label}`);
    }
    assert.equal(lastRun(b).rows[0]?.attempts.length, 4);

    const overflow = await callTool(b, "orchestrator_retry", {
      rowRef: "1",
      instructions: "y".repeat(12_500),
    });
    assert.equal(overflow.details.code, "instruction_too_long");
    assert.equal(
      lastRun(b).rows[0]?.attempts.length,
      4,
      "an oversized retry is refused before the round is charged",
    );
    // The legitimate fifth round still fits.
    const fifth = await callTool(b, "orchestrator_retry", { rowRef: "1" });
    assert.match(fifth.text, /Dispatched row 1\/1/);
    await settleCurrent(b, "report five");
    assert.equal(lastRun(b).rows[0]?.attempts.length, 5);
  });
});

test("cap: an immediate prompt failure is charged exactly once", async () => {
  let prompts = 0;
  await withBoot(
    {
      holdPrompt: true,
      onPrompt: () => {
        prompts += 1;
        if (prompts === 1) throw new Error("provider exploded on launch");
      },
    },
    async (b) => {
      await startOneRow(b);
      const dispatched = await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "First instruction",
      });
      // Admission is short by contract: the dispatch returns before the child's
      // prompt settles, so a provider throw lands on the asynchronous failure
      // path. It is still ONE recorded failed round, never a rollback.
      assert.match(dispatched.text, /Dispatched row 1\/1/);
      await settleTicks();
      const run = lastRun(b);
      assert.equal(
        run.rows[0]?.attempts.length,
        1,
        "the launched-then-failed round is one honest round",
      );
      assert.equal(run.rows[0]?.attempts[0]?.outcome, "failed");
      // It is retryable under the same budget.
      const retried = await callTool(b, "orchestrator_retry", { rowRef: "1" });
      assert.match(retried.text, /Dispatched row 1\/1/);
      await settleCurrent(b, "report two");
      assert.equal(lastRun(b).rows[0]?.attempts.length, 2);
      assert.equal(lastRun(b).rows[0]?.attempts[1]?.kind, "fresh");
    },
  );
});

test("cap: the persisted count survives a reload and still refuses", async () => {
  let snapshot: WorkflowEntry | undefined;
  await withBoot({ holdPrompt: true }, async (b) => {
    await chargeFiveMixedRounds(b);
    snapshot = JSON.parse(JSON.stringify(lastEntry(b))) as WorkflowEntry;
  });
  assert.ok(snapshot);
  await withBoot(
    { holdPrompt: true },
    async (b) => {
      const reloaded = lastRun(b);
      assert.equal(
        reloaded.rows[0]?.attempts.length,
        5,
        "a reload never resets a row's budget",
      );
      assert.match(reloaded.phase, /paused|idle/);
      const continued = await callTool(b, "orchestrator_continue", {
        rowRef: "1",
        repair: "after reload",
      });
      // Either the retained child is gone after the reload (released/refused) or
      // the shared cap refuses; neither path may start a sixth round.
      assert.equal(
        ["attempt_cap", "no_child", "released", "phase"].includes(
          String(continued.details.code),
        ),
        true,
      );
      assert.equal(lastRun(b).rows[0]?.attempts.length, 5);
      const retried = await callTool(b, "orchestrator_retry", { rowRef: "1" });
      assert.equal(retried.details.code, "attempt_cap");
      assert.equal(lastRun(b).rows[0]?.attempts.length, 5);
    },
    branchOf(snapshot),
  );
});

test("cap: a raised project setting admits the next round and clears the cap reason", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await chargeFiveMixedRounds(b);
    const capped = await callTool(b, "orchestrator_retry", { rowRef: "1" });
    assert.equal(capped.details.code, "attempt_cap");
    assert.equal(lastRun(b).phase, "paused");
    assert.ok(lastRun(b).blockedReason);

    // The user explicitly raises the setting; the next admission reads it.
    const dir = path.join(b.cwd, ".pi");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "settings.json"),
      JSON.stringify({
        workflow: { orchestrator: { maxAttemptsPerRow: 6 } },
      }),
    );
    // The cap reason survives until a round is actually admitted.
    const status = await callTool(b, "orchestrator_status", {});
    assert.match(status.text, /paused/);
    const sixth = await callTool(b, "orchestrator_retry", { rowRef: "1" });
    assert.match(sixth.text, /Dispatched row 1\/1/);
    const run = lastRun(b);
    assert.equal(run.phase, "running", "a successful admission clears the cap pause");
    assert.equal(run.blockedReason, undefined);
    assert.equal(run.rows[0]?.attempts.length, 6);
    await settleCurrent(b, "report six");
  });
});

test("cap: concurrent near-cap admissions start at most one final round", async () => {
  await withBoot({ holdPrompt: true }, async (b) => {
    await startOneRow(b);
    await dispatchAndReport(b, "one");
    for (const label of ["two", "three", "four"]) {
      const retried = await callTool(b, "orchestrator_retry", { rowRef: "1" });
      assert.match(retried.text, /Dispatched row 1\/1/);
      await settleCurrent(b, `report ${label}`);
    }
    assert.equal(lastRun(b).rows[0]?.attempts.length, 4);
    // Both requests observe 4/5 used. Only one may commit the fifth round; the
    // other is refused (attempt_cap) or loses the child race (busy/stale).
    const results = await Promise.all([
      callTool(b, "orchestrator_retry", { rowRef: "1" }),
      callTool(b, "orchestrator_retry", { rowRef: "1" }),
    ]);
    const committed = results.filter((result) =>
      /Dispatched row 1\/1/.test(result.text),
    );
    assert.equal(committed.length, 1, "exactly one fifth round is committed");
    assert.equal(
      lastRun(b).rows[0]?.attempts.length,
      5,
      "no double charge and no sixth round",
    );
    // The fifth round is still running: a continue is refused for the phase
    // before the cap is even reached. Let its report land so the SHARED cap is
    // the authority that refuses the sixth round.
    await settleCurrent(b, "report five");
    const sixth = await callTool(b, "orchestrator_continue", {
      rowRef: "1",
      repair: "a sixth round must be refused",
    });
    assert.equal(sixth.details.code, "attempt_cap");
  });
});

test("cap: a migrated unknown history is refused instead of guessed", async () => {
  const legacyEntry: WorkflowEntry = {
    todos: [{ step: 1, text: "Implement row one", completed: false }],
    todoRevision: 1,
    orchestratorRun: {
      schemaVersion: 1,
      runId: "run-legacy-cap",
      title: "Legacy cap",
      phase: "idle",
      rows: [
        {
          ref: "1",
          text: "Implement row one",
          instruction: "Go",
          lastReport: "old report",
          revision: 0,
          attempts: [],
        },
      ],
      createdAt: 1,
      updatedAt: 2,
    },
  };
  await withBoot(
    { holdPrompt: true },
    async (b) => {
      const refused = await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "a fresh attempt",
      });
      assert.equal(refused.details.code, "attempt_cap");
      assert.match(refused.text, /unknown/i);
      const run = lastRun(b);
      assert.equal(run.rows[0]?.attempts.length, 0, "no historical attempt invented");
      assert.match(run.rows[0]?.lastReport ?? "", /old report/);
      assert.equal(b.fake.created.length, 0, "nothing was launched");
    },
    branchOf(legacyEntry),
  );
});

// ── Acceptance at the cap is a parent decision, not another round ─────────

test("cap: a complete fifth report is accepted by the parent with no dialog and no extra round", async () => {
  const b = await boot({
    holdPrompt: true,
    todos: [{ text: "row work", status: "completed" }],
  });
  try {
    initGitRepo(b.cwd);
    await chargeFiveMixedRounds(b);
    const before = lastRun(b);
    const row = before.rows[0]!;
    const lastAttempt = row.attempts[row.attempts.length - 1]!;
    assert.equal(lastAttempt.kind, "fresh");
    assert.equal(b.prompts.length, 5);

    const accepted = await callTool(b, "orchestrator_accept", {
      rowRef: "1",
      expectedRunId: before.runId,
      expectedAttemptId: lastAttempt.attemptId,
      expectedRevision: row.revision,
      evidenceSummary:
        "reviewed the fifth report, its changed files and the observed edit; the row has no machine checklist, so this is the parent's whole-row decision",
    });
    assert.match(accepted.text, /Accepted row 1/);
    assert.equal(accepted.details.decision, "parent_review");
    assert.equal(lastRun(b).rows[0]?.acceptance?.status, "accepted");
    assert.equal(lastRun(b).rows[0]?.attempts.length, 5, "acceptance charges no round");
    assert.equal(b.prompts.length, 5, "nothing was re-prompted by acceptance");
  } finally {
    await b.cleanup();
  }
});

test("cap: an incomplete fifth report stays unaccepted and cannot force a sixth round", async () => {
  const b = await boot({
    holdPrompt: true,
    todos: [{ text: "unfinished work", status: "in_progress" }],
  });
  try {
    initGitRepo(b.cwd);
    await chargeFiveMixedRounds(b);
    const before = lastRun(b);
    const row = before.rows[0]!;
    const lastAttempt = row.attempts[row.attempts.length - 1]!;
    const accepted = await callTool(b, "orchestrator_accept", {
      rowRef: "1",
      expectedRunId: before.runId,
      expectedAttemptId: lastAttempt.attemptId,
      expectedRevision: row.revision,
      evidenceSummary: "reviewed the fifth report; one child step is still open",
    });
    assert.equal(accepted.details.code, "evidence_not_evaluated");
    assert.notEqual(lastRun(b).rows[0]?.acceptance?.status, "accepted");
    assert.equal(lastRun(b).rows[0]?.attempts.length, 5);
    assert.equal(b.prompts.length, 5);
    const continued = await callTool(b, "orchestrator_continue", {
      rowRef: "1",
      repair: "one more round",
    });
    assert.equal(continued.details.code, "attempt_cap");
    assert.equal(lastRun(b).rows[0]?.attempts.length, 5);
    assert.equal(b.prompts.length, 5, "the cap still refuses a sixth round");
  } finally {
    await b.cleanup();
  }
});
