/**
 * End-to-end parent-owned acceptance integration (real extension factory, fake host).
 *
 * This is the index/start/TODO source for the parent-decision contract: a
 * normal start→report→orchestrator_accept→owned TODO completion path works
 * WITHOUT any user confirmation, machine checks are proved from host-observed
 * evidence, review-only criteria take the parent's own `reviews`, a rejected
 * report can be repaired on the warm child, and every generic TODO
 * completion/rebinding route is refused for a bound run row.
 *
 * The fake child transport is a deterministic component of the REAL factory,
 * controller, parent tool runtime, persisted run and TODO gate. It is not
 * live-provider or human evidence; those remain separately NOT RUN.
 *
 * NOTE: this file imports `index.ts`, which imports the installed Pi SDK and
 * `typebox`. In a checkout without those peer dependencies it cannot load; that
 * is a NOT RUN environment gap, not a passing test. The dependency-light
 * production rules live in orchestrator-accept.test.ts and
 * orchestrator-todo-guard.test.ts and DO run.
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
  supportedParentToolSurface,
} from "./test-support.ts";

interface BootOptions {
  confirmAnswer?: boolean;
  hasUI?: boolean;
  gitRepo?: boolean;
  settleOnPrompt?: boolean;
  commitPolicy?: "allow" | "ask" | "never";
  selectAnswer?: string;
  gitSetup?: (cwd: string) => void;
  todos?: FakeOrchestratorChildOptions["todos"];
}

interface Boot {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  confirms: ReturnType<typeof makeFakeCtx>["confirms"];
  fake: ReturnType<typeof makeFakeOrchestratorChildFactory>;
  cwd: string;
  cleanup(): Promise<void>;
}

function initGitRepo(cwd: string): void {
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test"], { cwd });
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  execFileSync("git", ["add", "seed.txt"], { cwd });
  execFileSync("git", ["commit", "-qm", "seed"], { cwd });
}

async function boot(options: BootOptions = {}): Promise<Boot> {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  if (options.commitPolicy) {
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      `${JSON.stringify({ workflow: { commitPolicy: { mode: options.commitPolicy } } }, null, 2)}\n`,
      "utf8",
    );
  }
  if (options.gitRepo) initGitRepo(cwd);
  options.gitSetup?.(cwd);
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory({
    settleOnPrompt: options.settleOnPrompt ?? false,
    todos: options.todos ?? [{ text: "row work", status: "completed" }],
    summary: "The authored slice is complete.",
  });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: accept") });
  await workflowExtension(pi as never, {
    parentToolSurface: supportedParentToolSurface(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: fake.factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: options.hasUI ?? true,
    confirmAnswer: options.confirmAnswer ?? true,
    ...(options.selectAnswer !== undefined ? { selectAnswer: options.selectAnswer } : {}),
    branch: [],
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  return {
    pi,
    ctx: made.ctx,
    confirms: made.confirms,
    fake,
    cwd,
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
  await new Promise((resolve) => setTimeout(resolve, 25));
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
    acceptance: { status: string; acceptedRevision?: number; decision?: { kind: string } };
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

function lastDelegatedStatus(b: Boot, ref: string): string | undefined {
  const entry = [...b.pi.entries]
    .reverse()
    .find((item) => item.type === "workflow");
  const items = (
    entry?.data as {
      todoScopes?: { delegated?: { items?: Array<{ ref?: string; status?: string }> } };
    } | undefined
  )?.todoScopes?.delegated?.items;
  return items?.find((item) => String(item.ref) === ref)?.status;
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

function currentChild(b: Boot) {
  const child = b.fake.created[b.fake.created.length - 1];
  assert.ok(child, "a fake child exists");
  return child;
}

/** Emit a successful edit, optionally mutate the worktree, then settle. */
async function settleWithEdit(
  b: Boot,
  summary: string,
  mutate?: () => void,
  afterEdit?: () => void,
): Promise<void> {
  const child = currentChild(b);
  mutate?.();
  child.emit({
    type: "tool_execution_end",
    toolCallId: `edit-${b.fake.created.length}`,
    toolName: "edit",
    args: { path: "src/row-work.ts" },
    durationMs: 1,
    isError: false,
  });
  // Evidence ordering is deterministic only when a passing command is
  // observed after the final edit of the round.
  afterEdit?.();
  child.settle(summary);
  await settleTicks();
}

/** Emit one completed bash call with its structured exit status. */
function emitCommand(b: Boot, callId: string, exitCode: number): void {
  const child = currentChild(b);
  child.emit({
    type: "tool_execution_start",
    toolCallId: callId,
    toolName: "bash",
    args: { command: "npm test" },
  });
  child.emit({
    type: "tool_execution_end",
    toolCallId: callId,
    toolName: "bash",
    args: { command: "npm test" },
    result: { structuredContent: { exit_code: exitCode } },
    durationMs: 5,
    isError: exitCode !== 0,
  });
}

async function startRows(
  b: Boot,
  steps: Array<string | Record<string, unknown>>,
): Promise<void> {
  const started = await callTool(b, "orchestrator_start", {
    title: "Acceptance",
    steps,
  });
  assert.match(started.text, new RegExp(`created with ${steps.length} row`));
}

async function acceptRow(b: Boot, ref: string, extra: Record<string, unknown> = {}) {
  const run = lastRun(b);
  const row = run.rows.find((candidate) => candidate.ref === ref);
  assert.ok(row, `row ${ref} exists`);
  const attempt = row.attempts[row.attempts.length - 1];
  assert.ok(attempt, `row ${ref} has an attempt`);
  return callTool(b, "orchestrator_accept", {
    rowRef: ref,
    expectedRunId: run.runId,
    expectedAttemptId: attempt.attemptId,
    expectedRevision: row.revision,
    evidenceSummary: "read the report and the retained attempt evidence",
    ...extra,
  });
}

test("accept: normal start→report→gate→owned TODO completion, with every bypass refused", async () => {
  const b = await boot({ confirmAnswer: true, gitRepo: true });
  try {
    await startRows(b, [
      {
        text: "Row one",
        acceptance: [{ id: "manual", text: "the parent reviewed the manual evidence" }],
      },
    ]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleWithEdit(b, "The authored slice is complete.");

    const run = lastRun(b);
    const row = run.rows[0]!;
    assert.match(
      (await callTool(b, "orchestrator_status", {})).text,
      new RegExp(`row revision ${row.revision}`),
      "status reports the row revision and attempt identity",
    );

    // Run rows live in the delegation list now: the parent TODO tool cannot
    // see, complete or rewrite them.
    const done = await callTool(b, "workflow_todo", { action: "done", step: 1 });
    assert.match(done.text, /not found/i);
    const toggled = await callTool(b, "workflow_todo", { action: "toggle", step: 1 });
    assert.match(toggled.text, /not found/i);
    const updated = await callTool(b, "workflow_todo", {
      action: "update",
      todos: [{ ref: "1", text: "Row one", status: "completed" }],
    });
    assert.doesNotMatch(updated.text, /Accepted row/);
    assert.notEqual(lastDelegatedStatus(b, "1"), "completed");

    // The parent list is independent: clearing it must succeed and must not
    // touch the sealed delegation rows.
    const cleared = await callTool(b, "workflow_todo", { action: "clear" });
    assert.match(cleared.text, /Cleared|already empty/i);
    assert.notEqual(lastDelegatedStatus(b, "1"), "completed");

    assert.notEqual(lastTodoStatus(b, "1"), "completed");
    assert.equal(lastRun(b).rows[0]?.acceptance.status, "pending");

    // A review-only criterion is decided by the parent's own rationale. This
    // is NOT a human exception: the host must not open a confirmation dialog.
    const accepted = await acceptRow(b, "1", {
      reviews: [
        {
          itemId: "manual",
          rationale: "I read the report and the retained attempt evidence myself.",
        },
      ],
    });
    assert.match(accepted.text, /Accepted row 1/);
    assert.equal(b.confirms.length, 0, "routine acceptance must not ask the user");
    assert.equal(lastDelegatedStatus(b, "1"), "completed");
    assert.equal(lastRun(b).rows[0]?.acceptance.status, "accepted");
    assert.equal(lastRun(b).rows[0]?.acceptance.decision?.kind, "parent_review");
    assert.equal(lastRun(b).phase, "completed");

    const duplicate = await acceptRow(b, "1", {
      reviews: [{ itemId: "manual", rationale: "duplicate" }],
    });
    assert.match(duplicate.text, /already_accepted|stale_revision/);
  } finally {
    await b.cleanup();
  }
});

test("accept: a two-row chain is closed by the parent with ZERO user prompts", async () => {
  const b = await boot({ hasUI: true, gitRepo: true });
  try {
    await startRows(b, ["Row one", "Row two"]);
    for (const ref of ["1", "2"]) {
      await callTool(b, "orchestrator_dispatch", {
        rowRef: ref,
        instructions: `Do row ${ref}.`,
      });
      await settleWithEdit(b, `report for row ${ref}`);
      const accepted = await acceptRow(b, ref);
      assert.match(accepted.text, new RegExp(`Accepted row ${ref}`));
    }
    assert.equal(b.confirms.length, 0, "a routine row chain never asks the user");
    assert.equal(lastRun(b).phase, "completed");
    assert.equal(lastRun(b).rows[0]?.acceptance.decision?.kind, "parent_review");
    assert.equal(lastRun(b).rows[1]?.acceptance.decision?.kind, "parent_review");
  } finally {
    await b.cleanup();
  }
});

test("accept: a rejected machine check is repaired on the warm child, then accepted", async () => {
  const b = await boot({ settleOnPrompt: false, gitRepo: true });
  try {
    await startRows(b, [
      {
        text: "Row one",
        acceptance: [
          {
            id: "tests",
            text: "the focused test command passes",
            check: { kind: "command", match: "npm test", exitCode: 0 },
          },
        ],
      },
    ]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    emitCommand(b, "c1", 1);
    await settleWithEdit(b, "first report: the test failed");
    const firstChild = currentChild(b);
    const rejected = await acceptRow(b, "1");
    assert.match(rejected.text, /evidence_not_evaluated/);
    assert.equal(lastRun(b).rows[0]?.acceptance.status, "pending");
    assert.equal(b.confirms.length, 0, "a machine failure is not a user question");

    const continued = await callTool(b, "orchestrator_continue", {
      rowRef: "1",
      repair: "Fix the failing focused test and settle again.",
    });
    assert.match(continued.text, /Continued row 1/);
    assert.equal(currentChild(b), firstChild, "the SAME warm session is reused");
    await settleWithEdit(b, "second report: the test now passes", undefined, () =>
      emitCommand(b, "c2", 0),
    );
    const accepted = await acceptRow(b, "1");
    assert.match(accepted.text, /Accepted row 1/);
    assert.equal(b.confirms.length, 0);
    assert.equal(lastRun(b).rows[0]?.acceptance.status, "accepted");
    assert.equal(lastRun(b).rows[0]?.attempts.length, 2);
  } finally {
    await b.cleanup();
  }
});

test("accept: a required check failure refuses without releasing the warm child", async () => {
  const b = await boot({ settleOnPrompt: false, gitRepo: true });
  try {
    await startRows(b, [
      {
        text: "Row one",
        acceptance: [
          {
            id: "tests",
            text: "npm test passes",
            check: { kind: "command", match: "npm test", exitCode: 0 },
          },
        ],
      },
    ]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    emitCommand(b, "c1", 2);
    await settleWithEdit(b, "the test is still red");
    const child = currentChild(b);
    const disposeBefore = child.disposeCalls;
    const refused = await acceptRow(b, "1");
    assert.match(refused.text, /evidence_not_evaluated/);
    assert.equal(b.confirms.length, 0);
    assert.equal(child.disposeCalls, disposeBefore, "the warm child was not released");
    assert.equal(lastRun(b).rows[0]?.acceptance.status, "pending");
  } finally {
    await b.cleanup();
  }
});

test("accept: a >200-path dirty tree is attributed beyond the old window", async () => {
  const b = await boot({ settleOnPrompt: false, gitRepo: true });
  try {
    const dirtyDir = path.join(b.cwd, "dirty");
    fs.mkdirSync(dirtyDir, { recursive: true });
    for (let index = 0; index < 220; index += 1) {
      fs.writeFileSync(
        path.join(dirtyDir, `p${String(index).padStart(3, "0")}.ts`),
        `export const n${index} = ${index};\n`,
      );
    }
    await startRows(b, ["Row one"]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    // Change a pre-existing untracked path beyond the old 200-entry window and
    // add one genuinely new path.
    await settleWithEdit(b, "report after the change", () => {
      fs.writeFileSync(
        path.join(dirtyDir, "p219.ts"),
        "export const n219 = 'changed';\n",
      );
      fs.writeFileSync(path.join(b.cwd, "src-new-after-window.ts"), "export {};\n");
    });
    const accepted = await acceptRow(b, "1");
    assert.match(accepted.text, /Accepted row 1/);
    const report = (
      await callTool(b, "orchestrator_status", { rowRef: "1" })
    ).text;
    assert.match(report, /dirty\/p219\.ts/);
    assert.match(report, /coverage complete/i);
    assert.equal(b.confirms.length, 0);
  } finally {
    await b.cleanup();
  }
});

test("accept: a source-only row is accepted as source authoring, never as executed tests", async () => {
  const b = await boot({ gitRepo: true });
  try {
    await startRows(b, [
      "Source-only: author the test module. Execution is NOT RUN; do not claim a pass.",
    ]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Author the source only; do not run it.",
    });
    await settleWithEdit(b, "Authored the source; nothing was executed.");
    const accepted = await acceptRow(b, "1", {
      evidenceSummary:
        "Reviewed the authored source. No command was executed and no pass is claimed; final verification remains NOT RUN.",
    });
    assert.match(accepted.text, /Accepted row 1/);
    assert.equal(b.confirms.length, 0);
    const status = (await callTool(b, "orchestrator_status", { rowRef: "1" })).text;
    assert.match(status, /commands 0/);
    assert.doesNotMatch(status, /all tests passed/i);
  } finally {
    await b.cleanup();
  }
});

test("accept: no-UI sessions still close an ordinary row by parent decision", async () => {
  const b = await boot({ hasUI: false, gitRepo: true });
  try {
    await startRows(b, ["Row one"]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleWithEdit(b, "done");
    const accepted = await acceptRow(b, "1");
    assert.match(accepted.text, /Accepted row 1/);
    assert.equal(b.confirms.length, 0);
    assert.equal(lastRun(b).rows[0]?.acceptance.status, "accepted");
  } finally {
    await b.cleanup();
  }
});

test("accept: a denied human exception leaves the row unaccepted", async () => {
  const b = await boot({ confirmAnswer: false, settleOnPrompt: false, gitRepo: true });
  try {
    await startRows(b, [
      {
        text: "Row one",
        acceptance: [
          {
            id: "tests",
            text: "npm test passes",
            check: { kind: "command", match: "npm test", exitCode: 0 },
          },
        ],
      },
    ]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    emitCommand(b, "c1", 1);
    await settleWithEdit(b, "red");
    const refused = await acceptRow(b, "1", {
      overrideReason: "please accept the red check",
    });
    assert.match(refused.text, /authorization_denied/);
    assert.equal(b.confirms.length, 1, "an actual exception does ask the host user");
    assert.notEqual(lastTodoStatus(b, "1"), "completed");
    assert.equal(lastRun(b).rows[0]?.acceptance.status, "pending");
  } finally {
    await b.cleanup();
  }
});

test("cancel stays cancellation: it never completes the run as accepted work", async () => {
  const b = await boot({ confirmAnswer: true });
  try {
    await startRows(b, ["Row one"]);
    const cancelled = await callTool(b, "orchestrator_skip", {
      rowRef: "1",
      expectedRunId: lastRun(b).runId,
      expectedAttemptId: null,
      expectedRevision: lastRun(b).rows[0]!.revision,
      kind: "unresolved",
      reason: "cancelled by the user",
    });
    assert.match(cancelled.text, /unresolved|NOT accepted/i);
    assert.equal(lastDelegatedStatus(b, "1"), "cancelled");
    // An authoritative unresolved disposition seals the run `incomplete`;
    // `cancelled` is reserved for an actual stop.
    assert.equal(lastRun(b).phase, "incomplete");
    assert.notEqual(lastRun(b).rows[0]?.acceptance.status, "accepted");
  } finally {
    await b.cleanup();
  }
});

test("accept: allow-mode parent commits only the accepted row's delta paths", async () => {
  const b = await boot({ gitRepo: true, commitPolicy: "allow" });
  try {
    fs.writeFileSync(path.join(b.cwd, "parent-staged.txt"), "parent\n");
    execFileSync("git", ["add", "parent-staged.txt"], { cwd: b.cwd });
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: b.cwd,
      encoding: "utf8",
    }).trim();

    await startRows(b, ["Row one"]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleWithEdit(b, "row one done", () => {
      fs.mkdirSync(path.join(b.cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(b.cwd, "src", "row-work.ts"), "export const row = 1;\n");
    });

    const accepted = await acceptRow(b, "1");
    assert.match(accepted.text, /Committed accepted row 1/);

    const after = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: b.cwd,
      encoding: "utf8",
    }).trim();
    assert.notEqual(after, head, "the parent created the acceptance commit");
    const committed = execFileSync(
      "git",
      ["show", "--name-only", "--format=", "HEAD"],
      { cwd: b.cwd, encoding: "utf8" },
    );
    assert.match(committed, /src[\/]row-work\.ts/);
    assert.doesNotMatch(committed, /parent-staged\.txt/);

    const staged = execFileSync("git", ["diff", "--cached", "--name-only"], {
      cwd: b.cwd,
      encoding: "utf8",
    });
    assert.match(staged, /parent-staged\.txt/, "unrelated staged path is untouched");
  } finally {
    await b.cleanup();
  }
});

test("accept: a row commitPolicy never skips the parent commit", async () => {
  const b = await boot({ gitRepo: true, commitPolicy: "allow" });
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: b.cwd,
      encoding: "utf8",
    }).trim();
    await startRows(b, [{ text: "Row one", commitPolicy: "never" }]);
    assert.equal(
      (lastRun(b).rows[0] as unknown as { contract?: { commitPolicy?: string } }).contract?.commitPolicy,
      "never",
      "the start tool persisted the row opt-out",
    );
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleWithEdit(b, "row one done", () => {
      fs.mkdirSync(path.join(b.cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(b.cwd, "src", "row-work.ts"), "export const row = 1;\n");
    });
    const accepted = await acceptRow(b, "1");
    assert.match(accepted.text, /Accepted row 1/);
    assert.doesNotMatch(accepted.text, /Committed accepted row/);
    assert.equal(
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: b.cwd, encoding: "utf8" }).trim(),
      head,
      "the row opt-out prevented the automatic commit",
    );
  } finally {
    await b.cleanup();
  }
});

test("accept: moved HEAD skips the automatic commit but keeps acceptance", async () => {
  const b = await boot({ gitRepo: true, commitPolicy: "allow" });
  try {
    await startRows(b, ["Row one"]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleWithEdit(b, "row one done", () => {
      fs.writeFileSync(path.join(b.cwd, "child-commit.txt"), "child\n");
    });
    // Simulate the incident: the child moved HEAD before the parent accepted.
    execFileSync("git", ["add", "child-commit.txt"], { cwd: b.cwd });
    execFileSync("git", ["commit", "-qm", "child commit"], { cwd: b.cwd });
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: b.cwd,
      encoding: "utf8",
    }).trim();

    const accepted = await acceptRow(b, "1");
    assert.match(accepted.text, /Accepted row 1/);
    assert.match(accepted.text, /No automatic commit: HEAD moved/);
    assert.equal(
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: b.cwd, encoding: "utf8" }).trim(),
      head,
      "the helper did not create a second commit",
    );
  } finally {
    await b.cleanup();
  }
});

test("accept: a sensitive candidate aborts the whole automatic commit", async () => {
  const b = await boot({ gitRepo: true, commitPolicy: "allow" });
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: b.cwd,
      encoding: "utf8",
    }).trim();
    await startRows(b, ["Row one"]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleWithEdit(b, "row one done", () => {
      fs.writeFileSync(path.join(b.cwd, ".env"), "SECRET=1\n");
    });
    const accepted = await acceptRow(b, "1");
    assert.match(accepted.text, /Aborted|aborted|sensitive/);
    assert.equal(
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: b.cwd, encoding: "utf8" }).trim(),
      head,
      "no subset was committed",
    );
  } finally {
    await b.cleanup();
  }
});

test("accept: ask-mode approves one prompt and commits the accepted row", async () => {
  const b = await boot({
    gitRepo: true,
    commitPolicy: "ask",
    selectAnswer: "Allow once",
  });
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: b.cwd,
      encoding: "utf8",
    }).trim();
    await startRows(b, ["Row one"]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleWithEdit(b, "row one done", () => {
      fs.mkdirSync(path.join(b.cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(b.cwd, "src", "row-work.ts"), "export const row = 1;\n");
    });
    const accepted = await acceptRow(b, "1");
    assert.match(accepted.text, /Accepted row 1/);
    assert.match(accepted.text, /Committed accepted row 1/);
    assert.notEqual(
      execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: b.cwd,
        encoding: "utf8",
      }).trim(),
      head,
      "the approved ask commit moved HEAD",
    );
  } finally {
    await b.cleanup();
  }
});

test("accept: ask-mode denial leaves the accepted row uncommitted", async () => {
  const b = await boot({
    gitRepo: true,
    commitPolicy: "ask",
    selectAnswer: "Deny",
  });
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: b.cwd,
      encoding: "utf8",
    }).trim();
    await startRows(b, ["Row one"]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleWithEdit(b, "row one done", () => {
      fs.mkdirSync(path.join(b.cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(b.cwd, "src", "row-work.ts"), "export const row = 1;\n");
    });
    const accepted = await acceptRow(b, "1");
    assert.match(accepted.text, /Accepted row 1/);
    assert.match(accepted.text, /not approved|left uncommitted/);
    assert.equal(
      execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: b.cwd,
        encoding: "utf8",
      }).trim(),
      head,
      "a denial writes no commit",
    );
  } finally {
    await b.cleanup();
  }
});

test("accept: never-mode advances and records the changes as uncommitted", async () => {
  const b = await boot({ gitRepo: true, commitPolicy: "never" });
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: b.cwd,
      encoding: "utf8",
    }).trim();
    await startRows(b, ["Row one"]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleWithEdit(b, "row one done", () => {
      fs.mkdirSync(path.join(b.cwd, "src"), { recursive: true });
      fs.writeFileSync(path.join(b.cwd, "src", "row-work.ts"), "export const row = 1;\n");
    });
    const accepted = await acceptRow(b, "1");
    assert.match(accepted.text, /Accepted row 1/);
    assert.match(accepted.text, /policy is never/);
    assert.equal(
      execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: b.cwd,
        encoding: "utf8",
      }).trim(),
      head,
      "never writes no commit",
    );
    const portabled = JSON.stringify(lastRun(b));
    assert.match(portabled, /uncommitted/);
  } finally {
    await b.cleanup();
  }
});

test("accept: an ordinary never-mode row advances and leaves row 2 eligible", async () => {
  const b = await boot({ gitRepo: true, commitPolicy: "never" });
  try {
    await startRows(b, ["Row one", "Row two"]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    await settleWithEdit(b, "row one done", () => {
      fs.writeFileSync(path.join(b.cwd, "one.txt"), "one\n");
    });
    const accepted = await acceptRow(b, "1");
    assert.match(accepted.text, /policy is never/);
    assert.equal(lastDelegatedStatus(b, "1"), "completed");
    assert.equal(lastDelegatedStatus(b, "2"), "pending");
    const dispatched = await callTool(b, "orchestrator_dispatch", {
      rowRef: "2",
      instructions: "Do row two.",
    });
    assert.match(dispatched.text, /Dispatched row 2/);
  } finally {
    await b.cleanup();
  }
});

test("bridge: a settled child policy refusal becomes one bounded parent recovery entry", async () => {
  const b = await boot({ gitRepo: true });
  try {
    await startRows(b, [{ text: "Row one" }]);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    const child = currentChild(b);
    child.emit({
      type: "tool_execution_end",
      toolCallId: "refusal-1",
      toolName: "bash",
      durationMs: 1,
      isError: true,
      result: {
        content: [{ type: "text", text: "Commit policy is 'never': blocked" }],
      },
    });
    child.settle("The authored slice is complete.");
    await settleTicks();
    const entries = b.pi.entries.filter(
      (entry) => entry.type === "workflow-child-recovery",
    );
    assert.equal(entries.length, 1, "one bounded entry per recorded report");
    const data = entries[0]!.data as any;
    assert.equal(data.rowRef, "1");
    assert.equal(data.failureRefs.length, 1);
    assert.match(data.failureRefs[0].assertion, /Commit policy/);
    assert.ok(data.failureRefs[0].assertion.length <= 180);
    assert.deepEqual(data.unresolvedDecisions, []);
  } finally {
    await b.cleanup();
  }
});
