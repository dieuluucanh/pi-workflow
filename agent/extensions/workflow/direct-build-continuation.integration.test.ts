/**
 * Direct Build continuation — live extension (fake host).
 *
 * Proves the production wiring: mode entry starts nothing, a human resume
 * request arms exactly one bounded scope, the `agent_before_settle` boundary
 * proposes one continuation while open rows remain, and preserve/stop rules
 * (abort, length, no-progress, context, pause) hold.
 *
 * The boot is hermetic: `PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR`
 * point at the fixture's temporary agent/session trees BEFORE the production
 * module is loaded, so a real user profile can never be read.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  BUILD_CONTINUE_CUSTOM_TYPE,
  BUILD_MISSION_CUSTOM_TYPE,
} from "./direct-build-continuation.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakePi,
  runBoundary,
  submitThenFinish,
  tmpProject,
} from "./test-support.ts";

interface BootOptions {
  idle?: boolean;
  hasUI?: boolean;
  settings?: Record<string, unknown>;
  appendEntryFault?: (type: string, data: unknown, index: number) => any;
  contextTokens?: number;
  contextWindow?: number;
  branch?: unknown[];
  tree?: unknown;
  sessionId?: string;
}

async function boot(over: BootOptions = {}) {
  const { cwd, agentDir, root } = tmpProject();
  const sessionDir = path.join(root, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

  const pi = makeFakePi({
    activeTools: ["read", "write", "edit", "bash"],
    settings: over.settings,
    appendEntryFault: over.appendEntryFault,
  });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: synthetic") });
  // Loaded AFTER the env is bound: production `getAgentDir()` reads the env.
  const workflowExtension = (
    await import("./index.ts")
  ).default;
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: over.hasUI ?? false,
    branch: over.branch ?? [],
    tree: over.tree,
    sessionId: over.sessionId,
    idle: over.idle ?? true,
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);

  const ctx = made.ctx as any;
  // A capable host reports effective usage and the model window; the boundary
  // treats unknown headroom as a stop, so tests must model a real host here.
  ctx.getContextUsage = () => ({
    tokens: over.contextTokens ?? 1_000,
    contextWindow: over.contextWindow ?? 200_000,
    percent: 1,
  });
  ctx.model = {
    provider: "fixture",
    id: "fixture",
    contextWindow: over.contextWindow ?? 200_000,
    maxTokens: 16_384,
  };
  return {
    cwd,
    pi,
    ctx,
    notifies: made.notifies,
    entriesOf(type: string) {
      return pi.entries.filter((entry) => entry.type === type);
    },
    async seedTodos(rows: Array<{ text: string; status?: string }>) {
      await pi.tools.workflow_todo!.execute(
        "seed",
        {
          action: "update",
          todos: rows.map((row, index) => ({
            ref: String(index + 1),
            text: row.text,
            ...(row.status ? { status: row.status } : {}),
          })),
        },
        undefined,
        undefined,
        ctx,
      );
    },
    async markDone(ref: string) {
      await pi.tools.workflow_todo!.execute(
        "done",
        { action: "done", step: Number(ref) },
        undefined,
        undefined,
        ctx,
      );
    },
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* shutdown is best effort in the fake host */
      }
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousSessions === undefined)
        delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessions;
    },
  };
}

function stopTurn(over: Record<string, unknown> = {}) {
  return {
    outcome: "completed" as const,
    contextMessages: [{ role: "assistant", stopReason: "stop" }],
    ...over,
  };
}

test("Direct Build: /build entry starts nothing and arms nothing", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.seedTodos([
      { text: "row one", status: "completed" },
      { text: "row two", status: "completed" },
      { text: "row three" },
    ]);

    const starts = booted.pi.sent.filter(
      (entry: any) => entry.content?.customType === "workflow-plan-execute",
    );
    assert.equal(starts.length, 0, "mode entry must not start work");

    const boundary = await runBoundary(booted.pi, booted.ctx, stopTurn());
    assert.equal(boundary.continue, false, "unarmed entry never continues");
    assert.equal(boundary.entries.length, 0);
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: a human resume arms one bounded scope", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.seedTodos([
      { text: "row one", status: "completed" },
      { text: "row two", status: "completed" },
      { text: "row three" },
      { text: "row four" },
    ]);

    // Extension-authored text must never arm, even with matching words.
    await booted.pi.emit(
      "input",
      { text: "continue working in direct build mode", source: "extension" },
      booted.ctx,
    );
    assert.equal(
      (await runBoundary(booted.pi, booted.ctx, stopTurn())).continue,
      false,
      "extension input does not arm",
    );

    // A real human request does.
    await booted.pi.emit(
      "input",
      {
        text: "pls continue working in direct build mode",
        source: "interactive",
      },
      booted.ctx,
    );
    assert.equal(
      booted
        .entriesOf("workflow-build-continuation")
        .length,
      1,
      "the human resume is recorded",
    );

    const first = await runBoundary(booted.pi, booted.ctx, stopTurn());
    assert.equal(first.continue, true, "open work continues the same run");
    const draft = first.entries.find(
      (entry: any) => entry.customType === BUILD_CONTINUE_CUSTOM_TYPE,
    ) as any;
    assert.ok(draft, "the boundary returns a continuation draft");
    assert.match(draft.content, /DIRECT BUILD CONTINUATION/);

    // Progress resets the barren counter.
    await booted.markDone("3");
    const second = await runBoundary(booted.pi, booted.ctx, stopTurn());
    assert.equal(second.continue, true);

    // Three barren boundaries pause: no more autonomous turns.
    const barren = [
      await runBoundary(booted.pi, booted.ctx, stopTurn()),
      await runBoundary(booted.pi, booted.ctx, stopTurn()),
      await runBoundary(booted.pi, booted.ctx, stopTurn()),
    ];
    assert.deepEqual(
      barren.map((turn) => turn.continue),
      [true, true, false],
    );
    assert.ok(
      booted.notifies.some((note) =>
        note.message.includes("Direct Build paused — no-progress-cap"),
      ),
      "the pause is visible once",
    );
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: abort, length and pending input never continue", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.seedTodos([{ text: "row one" }, { text: "row two" }]);
    await booted.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      booted.ctx,
    );

    const aborted = await runBoundary(
      booted.pi,
      booted.ctx,
      stopTurn({ outcome: "aborted" }),
    );
    assert.equal(aborted.continue, false);

    // Re-arm, then a length stop must not be treated as completion.
    await booted.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      booted.ctx,
    );
    const length = await runBoundary(
      booted.pi,
      booted.ctx,
      stopTurn({
        contextMessages: [{ role: "assistant", stopReason: "length" }],
      }),
    );
    assert.equal(length.continue, false);
  } finally {
    await booted.cleanup();
  }
});

function syntheticLengthMessage(responseId: string, timestamp: number) {
  return {
    role: "assistant",
    content: [{ type: "text", text: "synthetic progress" }],
    usage: {
      input: 0,
      output: 16_384,
      cacheRead: 502_964,
      cacheWrite: 0,
      reasoning: 5_119,
      totalTokens: 519_348,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "length",
    rawStopReason: "length",
    responseId,
    timestamp,
  };
}

async function emitTerminal(booted: any, message: any) {
  await booted.pi.emit("agent_start", {}, booted.ctx);
  await booted.pi.emit("message_end", { message }, booted.ctx);
}

test("Direct Build: one guarded length recovery, then an actionable exhausted pause", async () => {
  const booted = await boot({
    hasUI: true,
    contextTokens: 519_348,
    contextWindow: 1_048_576,
  });
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.seedTodos([{ text: "row one" }, { text: "row two" }]);
    await booted.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      booted.ctx,
    );

    const firstMessage = syntheticLengthMessage("synthetic-length-1", 1);
    await emitTerminal(booted, firstMessage);
    const first = await runBoundary(booted.pi, booted.ctx, {
      contextMessages: [firstMessage],
    });
    assert.equal(first.continue, true);
    const drafts = first.entries.filter(
      (entry: any) => entry.customType === BUILD_CONTINUE_CUSTOM_TYPE,
    ) as any[];
    assert.equal(drafts.length, 1);
    assert.match(drafts[0].content, /previous response reached its output limit/);
    assert.equal(booted.entriesOf("workflow-length-recovery").length, 1);
    const boundary = booted.entriesOf("workflow-build-boundary").at(-1) as any;
    assert.equal(boundary?.data?.terminal?.outputTokens, 16_384);
    assert.equal(boundary?.data?.terminal?.toolCallCount, 0);
    assert.equal(boundary?.data?.decision, "continue");
    assert.equal(boundary?.data?.reason, "length-recovery");

    const secondMessage = syntheticLengthMessage("synthetic-length-2", 2);
    await emitTerminal(booted, secondMessage);
    const second = await runBoundary(booted.pi, booted.ctx, {
      contextMessages: [secondMessage],
    });
    assert.equal(second.continue, false);
    assert.equal(
      second.entries.filter(
        (entry: any) => entry.customType === BUILD_CONTINUE_CUSTOM_TYPE,
      ).length,
      0,
    );
    assert.ok(
      booted.notifies.some((note) =>
        /automatic length recovery is exhausted/i.test(note.message),
      ),
    );
    assert.equal(
      booted.entriesOf("workflow-build-boundary").some(
        (entry: any) => entry.data?.phase === "recovery-attempt" && entry.data?.charged,
      ),
      false,
      "length recovery is not charged as shell recovery",
    );

    await booted.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      booted.ctx,
    );
    const resumed = (await booted.pi.emit(
      "before_agent_start",
      { messageType: "user", prompt: "continue the current TODO list" },
      booted.ctx,
    )) as any[];
    const mission = resumed.find(
      (result) => result?.message?.customType === BUILD_MISSION_CUSTOM_TYPE,
    )?.message;
    assert.match(mission?.content ?? "", /previous response reached its output limit/);
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: recovery projection survives reads and retires on normal stop", async () => {
  const booted = await boot({ contextTokens: 519_348, contextWindow: 1_048_576 });
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.seedTodos([{ text: "row one" }, { text: "row two" }]);
    await booted.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      booted.ctx,
    );
    const lengthMessage = syntheticLengthMessage("synthetic-projection-length", 8);
    await emitTerminal(booted, lengthMessage);
    const recovered = await runBoundary(booted.pi, booted.ctx, {
      contextMessages: [lengthMessage],
    });
    const draft = recovered.entries.find(
      (entry: any) => entry.customType === BUILD_CONTINUE_CUSTOM_TYPE,
    ) as any;
    assert.ok(draft);
    const recoveryEntry = {
      role: "custom",
      customType: BUILD_CONTINUE_CUSTOM_TYPE,
      content: draft.content,
      details: draft.details,
    };
    const duringRead = (await booted.pi.emit(
      "context",
      { messages: [recoveryEntry] },
      booted.ctx,
    )) as any[];
    const duringMessages = duringRead.find((result) => Array.isArray(result?.messages))?.messages ?? [];
    assert.equal(
      JSON.stringify(duringMessages).match(/previous response reached its output limit/g)?.length ?? 0,
      1,
    );

    const normalMessage = {
      role: "assistant",
      content: [{ type: "text", text: "small edit complete" }],
      usage: { output: 10, totalTokens: 10 },
      stopReason: "stop",
      responseId: "synthetic-normal-after-recovery",
      timestamp: 9,
    };
    await emitTerminal(booted, normalMessage);
    const normal = await runBoundary(booted.pi, booted.ctx, {
      contextMessages: [normalMessage],
    });
    assert.equal(normal.continue, true);
    const afterStop = (await booted.pi.emit(
      "context",
      { messages: [recoveryEntry] },
      booted.ctx,
    )) as any[];
    const afterMessages = afterStop.find((result) => Array.isArray(result?.messages))?.messages ?? [];
    assert.doesNotMatch(
      JSON.stringify(afterMessages),
      /previous response reached its output limit/,
    );
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: truncated tool calls never receive an automatic recovery proposal", async () => {
  const booted = await boot({ contextTokens: 519_348, contextWindow: 1_048_576 });
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.seedTodos([{ text: "row one" }]);
    await booted.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      booted.ctx,
    );
    const message = {
      ...syntheticLengthMessage("synthetic-truncated-call", 3),
      content: [
        {
          type: "toolCall",
          id: "synthetic-call",
          name: "write",
          arguments: { path: "synthetic.txt", content: "must not execute" },
        },
      ],
    };
    await emitTerminal(booted, message);
    const boundary = await runBoundary(booted.pi, booted.ctx, {
      contextMessages: [message],
    });
    assert.equal(boundary.continue, false);
    assert.equal(booted.entriesOf("workflow-length-recovery").length, 0);
    assert.equal(
      boundary.entries.some(
        (entry: any) => entry.customType === BUILD_CONTINUE_CUSTOM_TYPE,
      ),
      false,
    );
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: pause records a blocker and leaves the list untouched", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.seedTodos([{ text: "row one" }, { text: "row two" }]);
    await booted.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      booted.ctx,
    );

    const before = JSON.stringify(booted.ctx);
    void before;
    const result: any = await booted.pi.tools.workflow_todo!.execute(
      "pause",
      { action: "pause", text: "waiting for the CI credential", step: 2, nextAction: "Configure CI access locally and reply Ready." },
      undefined,
      undefined,
      booted.ctx,
    );
    assert.equal(result.details?.action, "pause");
    assert.equal(result.details?.reason, "waiting for the CI credential");
    assert.equal(result.details?.ref, "2");
    assert.equal(
      result.details?.todos?.filter((item: any) => item.completed).length,
      0,
      "pause never completes or mutates a row",
    );

    const boundary = await runBoundary(booted.pi, booted.ctx, stopTurn());
    assert.equal(boundary.continue, false, "a reported blocker stops the loop");
    assert.ok(booted.notifies.some(({ message }) =>
      message.includes("Row 2") && message.includes("Configure CI access locally and reply Ready.") &&
      message.includes("Reply in Build"),
    ));
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: unknown context headroom pauses instead of guessing", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.seedTodos([{ text: "row one" }, { text: "row two" }]);
    await booted.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      booted.ctx,
    );
    // A host that cannot report usage is not safe to continue into.
    const boundary = await runBoundary(
      booted.pi,
      { ...booted.ctx, getContextUsage: () => undefined, model: undefined },
      stopTurn(),
    );
    assert.equal(boundary.continue, false);
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: the armed mission is anchored once and stale context is dropped", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.seedTodos([{ text: "row one" }, { text: "row two" }]);
    await booted.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      booted.ctx,
    );
    // The resume run emits the one anchored mission at its original position.
    const resumed = (await booted.pi.emit(
      "before_agent_start",
      { messageType: "user", prompt: "continue the current TODO list" },
      booted.ctx,
    )) as any[];
    const liveMission = resumed.find((result) => result?.message?.customType === BUILD_MISSION_CUSTOM_TYPE)
      ?.message;
    assert.ok(liveMission, "the resume run emits the live mission");
    const messages = [
      { role: "custom", customType: BUILD_MISSION_CUSTOM_TYPE, content: "old" },
      { role: "custom", customType: "workflow-build-context", content: "legacy" },
      { role: "user", content: "keep going" },
      { role: "custom", ...liveMission },
    ];
    const out = ((await booted.pi.emit(
      "context",
      { messages },
      booted.ctx,
    )) as any[]).find((result) => Array.isArray(result?.messages));
    assert.ok(out, "the workflow context handler ran");
    const kept = out.messages as any[];
    assert.equal(
      kept.filter((m) => m.customType === BUILD_MISSION_CUSTOM_TYPE).length,
      1,
      "exactly one live mission",
    );
    assert.equal(
      kept.some((m) => m.customType === "workflow-build-context"),
      false,
      "stale Build context is dropped",
    );
    assert.equal(
      kept.filter((m) => m.customType === BUILD_MISSION_CUSTOM_TYPE)[0],
      messages[3],
      "the live mission stays at its emitted position (identity preserved)",
    );
    assert.match(
      kept.find((m) => m.customType === BUILD_MISSION_CUSTOM_TYPE).content,
      /BUILD MODE — authorized execution/,
    );
    // Reading the same state again yields an identical projection.
    const second = ((await booted.pi.emit(
      "context",
      { messages: [...messages] },
      booted.ctx,
    )) as any[]).find((result) => Array.isArray(result?.messages));
    assert.deepEqual(
      (second?.messages ?? []).map((m: any) => m.customType ?? m.role),
      kept.map((m: any) => m.customType ?? m.role),
    );
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: an unmatched kickoff is blocked, not armed", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.seedTodos([{ text: "row one" }, { text: "row two" }]);

    // A persisted-lookalike with the same customType but no live ticket id.
    await booted.pi.emit(
      "before_agent_start",
      {
        messageType: "custom",
        message: { customType: "workflow-plan-execute", content: "lookalike" },
      },
      booted.ctx,
    );
    assert.equal(
      (await runBoundary(booted.pi, booted.ctx, stopTurn())).continue,
      false,
      "a message without the live ticket never arms",
    );

    // A fabricated ticket id that this factory never issued is rejected: the
    // previous rows must not become the new kickoff's execution scope.
    await booted.pi.emit(
      "before_agent_start",
      {
        messageType: "custom",
        message: {
          customType: "workflow-plan-execute",
          content: "approved",
          details: { ticketId: "kickoff-test-1", buildGeneration: 1 },
        },
      },
      booted.ctx,
    );
    const first = await runBoundary(booted.pi, booted.ctx, stopTurn());
    assert.equal(first.continue, false, "an unissued ticket never arms");

    // The run is blocked: prior rows cannot be mutated or treated as a list.
    const refused = (await booted.pi.tools.workflow_todo!.execute(
      "blocked-add",
      { action: "add", text: "should not land" },
      undefined,
      undefined,
      booted.ctx,
    )) as any;
    assert.equal(refused.isError, true);
    assert.equal(refused.details?.error, "build-kickoff-unverified");
    assert.ok(
      booted.notifies.some((note) =>
        note.message.includes("Build kickoff could not be verified"),
      ),
      "the blocked state is visible once",
    );
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: an empty list + same-run publication arms with the named plan", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    const planPath = path.join(booted.cwd, ".pi", "plans", "fixture-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, "# Plan: fixture\n\n## Steps\n\n1. alpha\n2. beta\n");
    await booted.pi.emit(
      "input",
      {
        text: `${planPath}\npls continue working on this plan`,
        source: "interactive",
      },
      booted.ctx,
    );
    await booted.seedTodos([{ text: "row one" }, { text: "row two" }]);
    const boundary = await runBoundary(booted.pi, booted.ctx, stopTurn());
    assert.equal(boundary.continue, true, "same-run publication arms");
    const entry = booted
      .entriesOf("workflow-build-continuation")
      .at(-1) as any;
    assert.equal(entry?.data?.planPath, planPath, "the arm records the named plan");
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: implementation-complete verification recovery names the open check", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    const planPath = path.join(booted.cwd, ".pi", "plans", "verify-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(
      planPath,
      "# Plan: fixture\n\n## Verification\n\n```bash\nnode check.mjs\n```\n",
    );
    await booted.seedTodos([{ text: "row one", status: "completed" }]);
    await booted.pi.emit(
      "input",
      {
        text: `${planPath}\npls continue working on this plan`,
        source: "interactive",
      },
      booted.ctx,
    );
    const outcomes = [
      await runBoundary(booted.pi, booted.ctx, stopTurn()),
      await runBoundary(booted.pi, booted.ctx, stopTurn()),
      await runBoundary(booted.pi, booted.ctx, stopTurn()),
    ];
    assert.deepEqual(
      outcomes.map((turn) => turn.continue),
      [true, true, false],
    );
    assert.ok(
      booted.notifies.some(
        (note) =>
          note.message.includes("verification-stalled") &&
          note.message.includes("node check.mjs") &&
          note.message.includes("Implementation is complete"),
      ),
      "the recovery stop names the open check and distinguishes implementation completion",
    );
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: the bound plan is immutable during Build; other plan files stay writable", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    const planPath = path.join(booted.cwd, ".pi", "plans", "bound-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, "# Plan: fixture\n\n## Steps\n\n1. alpha\n");
    await booted.seedTodos([{ text: "row one" }]);
    await booted.pi.emit(
      "input",
      { text: `${planPath}\npls continue working on this plan`, source: "interactive" },
      booted.ctx,
    );
    const boundResults = (await booted.pi.emit(
      "tool_call",
      { toolName: "write", input: { path: planPath, content: "changed" } },
      booted.ctx,
    )) as any[];
    assert.ok(
      boundResults.some((result) => result?.block === true),
      "a Builder write to the bound plan is refused",
    );
    const otherPath = path.join(booted.cwd, ".pi", "plans", "other-plan.md");
    const otherResults = (await booted.pi.emit(
      "tool_call",
      { toolName: "write", input: { path: otherPath, content: "other" } },
      booted.ctx,
    )) as any[];
    assert.ok(
      !otherResults.some((result) => result?.block === true),
      "other plan files are not blocked by the bound-plan guard",
    );
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: uncertain marker delivery withholds the recovery proposal", async () => {
  for (const fault of ["before", "after", "silent"] as const) {
    const booted = await boot({
      contextTokens: 519_348,
      contextWindow: 1_048_576,
      appendEntryFault: (type) =>
        type === "workflow-length-recovery" ? fault : undefined,
    });
    try {
      await booted.pi.commands.build!.handler("", booted.ctx);
      await booted.seedTodos([{ text: "row one" }]);
      await booted.pi.emit(
        "input",
        { text: "continue the current TODO list", source: "interactive" },
        booted.ctx,
      );
      const message = syntheticLengthMessage(`synthetic-uncertain-${fault}`, 10);
      await emitTerminal(booted, message);
      const result = await runBoundary(booted.pi, booted.ctx, {
        contextMessages: [message],
      });
      assert.equal(result.continue, false, fault);
      assert.equal(
        result.entries.some(
          (entry: any) => entry.customType === BUILD_CONTINUE_CUSTOM_TYPE,
        ),
        false,
        fault,
      );
      const diagnostic = booted.entriesOf("workflow-build-boundary").at(-1) as any;
      assert.equal(
        diagnostic?.data?.denial,
        "length-recovery-marker-unconfirmed",
        fault,
      );
    } finally {
      await booted.cleanup();
    }
  }
});

test("Direct Build: reload restores the latch and rewind blocks stale replay", async () => {
  const root = {
    id: "root-entry",
    type: "message",
    message: { role: "user", content: "synthetic branch" },
  };
  const first = await boot({
    branch: [root],
    contextTokens: 519_348,
    contextWindow: 1_048_576,
  });
  let markerData: any;
  let boundaryData: any;
  try {
    await first.pi.commands.build!.handler("", first.ctx);
    await first.seedTodos([{ text: "row one" }]);
    await first.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      first.ctx,
    );
    const message = syntheticLengthMessage("synthetic-reload-1", 5);
    await emitTerminal(first, message);
    const result = await runBoundary(first.pi, first.ctx, {
      contextMessages: [message],
    });
    assert.equal(result.continue, true);
    markerData = (first.entriesOf("workflow-length-recovery").at(-1) as any)?.data;
    boundaryData = (first.entriesOf("workflow-build-boundary").at(-1) as any)?.data;
    assert.ok(markerData?.key);
    assert.equal(boundaryData?.terminalKey, "response:synthetic-reload-1");
  } finally {
    await first.cleanup();
  }

  const markerEntry = {
    id: "marker-entry",
    type: "custom",
    customType: "workflow-length-recovery",
    data: markerData,
  };
  const boundaryEntry = {
    id: "boundary-entry",
    type: "custom",
    customType: "workflow-build-boundary",
    data: boundaryData,
  };
  const reloaded = await boot({
    branch: [root, markerEntry, boundaryEntry],
    contextTokens: 519_348,
    contextWindow: 1_048_576,
  });
  try {
    await reloaded.pi.commands.build!.handler("", reloaded.ctx);
    await reloaded.seedTodos([{ text: "row one" }]);
    await reloaded.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      reloaded.ctx,
    );
    const message = syntheticLengthMessage("synthetic-reload-2", 6);
    await emitTerminal(reloaded, message);
    const result = await runBoundary(reloaded.pi, reloaded.ctx, {
      contextMessages: [message],
    });
    assert.equal(result.continue, false, "active-branch marker survives reload");
    assert.equal(reloaded.entriesOf("workflow-length-recovery").length, 0);
  } finally {
    await reloaded.cleanup();
  }

  const rewound = await boot({
    branch: [root],
    tree: [{
      entry: root,
      children: [{
        entry: markerEntry,
        children: [{ entry: boundaryEntry, children: [] }],
      }],
    }],
    contextTokens: 519_348,
    contextWindow: 1_048_576,
  });
  try {
    await rewound.pi.commands.build!.handler("", rewound.ctx);
    await rewound.seedTodos([{ text: "row one" }]);
    await rewound.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      rewound.ctx,
    );
    const message = syntheticLengthMessage("synthetic-reload-3", 7);
    await emitTerminal(rewound, message);
    const result = await runBoundary(rewound.pi, rewound.ctx, {
      contextMessages: [message],
    });
    const diagnostic = rewound.entriesOf("workflow-build-boundary").at(-1) as any;
    assert.equal(
      result.continue,
      false,
      `inactive marker is only a tombstone: ${JSON.stringify({ markerData, diagnostic: diagnostic?.data })}`,
    );
    assert.equal(rewound.entriesOf("workflow-length-recovery").length, 0);
    assert.equal(diagnostic?.data?.lengthRecovery?.branchInvalidated, true);
  } finally {
    await rewound.cleanup();
  }
});

test("Direct Build: policy disable retains diagnostics and manual length guidance", async () => {
  const booted = await boot({
    contextTokens: 519_348,
    contextWindow: 1_048_576,
    settings: { workflow: { lengthRecovery: { automatic: false } } },
  });
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.seedTodos([{ text: "row one" }]);
    await booted.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      booted.ctx,
    );
    const message = syntheticLengthMessage("synthetic-disabled-length", 4);
    await emitTerminal(booted, message);
    const boundary = await runBoundary(booted.pi, booted.ctx, {
      contextMessages: [message],
    });
    assert.equal(boundary.continue, false);
    assert.equal(booted.entriesOf("workflow-length-recovery").length, 0);
    const diagnostic = booted.entriesOf("workflow-build-boundary").at(-1) as any;
    assert.equal(diagnostic?.data?.lengthRecovery?.disabled, true);
    assert.ok(
      booted.notifies.some((note) => /disabled by policy/i.test(note.message)),
    );

    await booted.pi.emit(
      "input",
      { text: "continue the current TODO list", source: "interactive" },
      booted.ctx,
    );
    const resumed = (await booted.pi.emit(
      "before_agent_start",
      { messageType: "user", prompt: "continue the current TODO list" },
      booted.ctx,
    )) as any[];
    const mission = resumed.find(
      (result) => result?.message?.customType === BUILD_MISSION_CUSTOM_TYPE,
    )?.message;
    assert.match(mission?.content ?? "", /previous response reached its output limit/);
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: an ambiguous plan prompt does not authorize execution", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    const planA = path.join(booted.cwd, ".pi", "plans", "a.md");
    const planB = path.join(booted.cwd, ".pi", "plans", "b.md");
    fs.mkdirSync(path.dirname(planA), { recursive: true });
    fs.writeFileSync(planA, "# A\n");
    fs.writeFileSync(planB, "# B\n");
    await booted.seedTodos([{ text: "row one" }]);
    await booted.pi.emit(
      "input",
      { text: `continue ${planA} and ${planB}`, source: "interactive" },
      booted.ctx,
    );
    assert.equal(
      booted.entriesOf("workflow-build-continuation").length,
      0,
      "an ambiguous plan binding is not recorded as authorization",
    );
    const boundary = await runBoundary(booted.pi, booted.ctx, stopTurn());
    assert.equal(boundary.continue, false);
  } finally {
    await booted.cleanup();
  }
});
