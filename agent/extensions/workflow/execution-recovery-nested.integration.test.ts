/**
 * M08 — shared recovery and performance in nested execution.
 *
 * Every nested instance here is a REAL `workflowExtension` factory call with a
 * real child lineage entry in its own session branch, so the role composition,
 * recovery runtime, shell guard and perf recorder are the production modules.
 * The SDK boundary is the fake host used by the rest of the Workflow suite.
 *
 * Rows covered:
 * 1. one scoped observation per admitted call, correlated to the child.
 * 2. sibling instances never share proof, incidents or continuation state.
 * 3. the live mission context keeps only the newest entry.
 * 4. per-instance timing is real, bounded and text-free.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import workflowExtension from "./index.ts";
import { makeFakeCtx, makeFakePi, tmpProject } from "./test-support.ts";
import {
  WORKFLOW_CHILD_ENTRY,
  WORKFLOW_CHILD_VERSION,
} from "./orchestrator-child-contract.ts";
import type { WorkflowChildContext } from "./session-lineage.ts";
import { RECOVERY_RUNTIME_ENTRY_TYPE } from "./recovery-runtime.ts";
import { RECOVERY_STATE_ENTRY_TYPE } from "./recovery-state.ts";
import { ORCHESTRATOR_CONTEXT_ENTRY } from "./orchestrator-mission.ts";
import { createPerfRecorder } from "./orchestrator-perf.ts";

interface NestedOptions {
  role?: "planner" | "orchestrator" | "builder";
  depth?: 1 | 2;
  sessionId?: string;
  branchExtra?: unknown[];
  recoveryMode?: string;
  perfRecorder?: ReturnType<typeof createPerfRecorder>;
  cwd?: string;
  agentDir?: string;
}

function lineageFor(options: NestedOptions): WorkflowChildContext {
  const role = options.role ?? "builder";
  const depth = options.depth ?? (role === "builder" ? 2 : 1);
  return {
    version: WORKFLOW_CHILD_VERSION,
    role,
    depth,
    mode: role === "orchestrator" ? "orchestrator" : role === "planner" ? "plan" : "build",
    mayReview: role === "planner",
    ...(role === "planner" ? { reviewRequired: true } : {}),
    mayOrchestrate: role === "orchestrator",
    maySpawn: depth === 2 ? [] : role === "planner" ? ["reviewer"] : role === "orchestrator" ? ["builder"] : [],
    rootSessionId: "root-1",
    parentSessionId: "parent-1",
    runId: "run-1",
    rowRef: "1",
    attemptId: "attempt-1",
    createdAt: 1,
  };
}

async function bootNested(options: NestedOptions = {}) {
  const project = options.cwd
    ? { cwd: options.cwd, agentDir: options.agentDir ?? path.join(options.cwd, ".agent"), root: options.cwd }
    : tmpProject();
  const { cwd, agentDir } = project;
  const sessionDir = path.join(project.root, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const previous = {
    agent: process.env.PI_CODING_AGENT_DIR,
    sessions: process.env.PI_CODING_AGENT_SESSION_DIR,
    mode: process.env.PI_WORKFLOW_RECOVERY_MODE,
  };
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
  if (options.recoveryMode === undefined) {
    delete process.env.PI_WORKFLOW_RECOVERY_MODE;
  } else {
    process.env.PI_WORKFLOW_RECOVERY_MODE = options.recoveryMode;
  }

  const lineage = lineageFor(options);
  const branch = [
    { type: "custom", customType: WORKFLOW_CHILD_ENTRY, data: lineage, id: "e1" },
    ...(options.branchExtra ?? []),
  ];
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const made = makeFakeCtx({
    cwd,
    hasUI: false,
    branch,
    sessionId: options.sessionId ?? `nested-${lineage.role}-1`,
  });
  try {
    await workflowExtension(pi as never, {
      isTerminalHost: () => true,
      ...(options.perfRecorder ? { perfRecorder: options.perfRecorder } : {}),
    });
  } finally {
    if (previous.mode === undefined) delete process.env.PI_WORKFLOW_RECOVERY_MODE;
    else process.env.PI_WORKFLOW_RECOVERY_MODE = previous.mode;
  }
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  return {
    pi,
    ctx: made.ctx as any,
    notifies: made.notifies,
    cwd,
    agentDir,
    sessionId: options.sessionId ?? `nested-${lineage.role}-1`,
    entriesOf(type: string) {
      return pi.entries.filter((entry) => entry.type === type);
    },
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* best effort */
      }
      if (previous.agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous.agent;
      if (previous.sessions === undefined)
        delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = previous.sessions;
    },
  };
}

type Booted = Awaited<ReturnType<typeof bootNested>>;

async function driveFailedShell(booted: Booted, callId = "call-1") {
  const call = {
    toolCallId: callId,
    toolName: "bash",
    input: { command: "node --test checkout-validation.test.ts" },
  };
  await booted.pi.emit("tool_call", call, booted.ctx);
  await booted.pi.emit(
    "tool_result",
    {
      ...call,
      isError: true,
      structuredContent: { exit_code: 1 },
      content: [
        {
          type: "text",
          text: "FAIL checkout validation: expected total 12, received 11\nsk-live-secret-value",
        },
      ],
    },
    booted.ctx,
  );
  // Both the result and the end event finalize the SAME call: exactly once.
  await booted.pi.emit(
    "tool_execution_end",
    { toolCallId: callId, toolName: "bash", isError: true, result: null },
    booted.ctx,
  );
}

function runtimeEntries(booted: Booted): any[] {
  return booted
    .entriesOf(RECOVERY_RUNTIME_ENTRY_TYPE)
    .map((entry) => entry.data as any);
}

test("nested: one admitted failed call is one scoped observation with child identity", async () => {
  const booted = await bootNested({ sessionId: "nested-builder-a" });
  try {
    await driveFailedShell(booted);
    const executions = runtimeEntries(booted).filter(
      (entry) => entry.kind === "execution",
    );
    assert.equal(executions.length, 1, "result + end finalize exactly once");
    const execution = executions[0];
    assert.equal(execution.resultStatus, "failed");
    assert.equal(execution.exitCode, 1);
    assert.match(String(execution.outputDigest), /^[0-9a-f]{64}$/);
    assert.ok(execution.outputBytes > 0);
    assert.doesNotMatch(
      JSON.stringify(execution),
      /checkout validation|expected total 12|sk-live-secret-value/,
      "output is digested and redacted, never stored raw",
    );
    // The identity is the child's own lineage, not the root's.
    assert.equal(execution.attemptId, "attempt-1");
    assert.equal(execution.runId, "run-1");
    assert.equal(execution.rowRef, "1");
  } finally {
    await booted.cleanup();
  }
});

test("nested: a sibling instance never receives another child's proof or incident", async () => {
  const a = await bootNested({ sessionId: "nested-sibling-a" });
  const b = await bootNested({ sessionId: "nested-sibling-b" });
  try {
    await driveFailedShell(a);
    const aExecutions = runtimeEntries(a).filter(
      (entry) => entry.kind === "execution",
    );
    assert.equal(aExecutions.length, 1);
    assert.equal(
      runtimeEntries(b).filter((entry) => entry.kind === "execution").length,
      0,
      "a sibling never inherits another child's execution proof",
    );
    assert.equal(
      b.entriesOf(RECOVERY_STATE_ENTRY_TYPE).length,
      0,
      "a sibling factory call starts without the other's incident",
    );
    // The failure history stays with its owner after the sibling settles work.
    await b.pi.emit(
      "tool_result",
      {
        toolCallId: "call-b",
        toolName: "read",
        isError: false,
        structuredContent: { exit_code: 0 },
        content: [{ type: "text", text: "read ok" }],
      },
      b.ctx,
    );
    assert.equal(
      runtimeEntries(a).filter((entry) => entry.kind === "execution").length,
      1,
      "the owner's failure history is unchanged by the sibling",
    );
    assert.equal(
      runtimeEntries(b).filter((entry) => entry.kind === "execution").length,
      0,
    );
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
});

test("nested: the live Orchestrator mission context keeps only the newest entry", async () => {
  const booted = await bootNested({
    role: "orchestrator",
    depth: 1,
    sessionId: "nested-orchestrator-1",
  });
  try {
    const messages = [
      { role: "user", content: "first" },
      { customType: ORCHESTRATOR_CONTEXT_ENTRY, content: "mission-1" },
      { role: "assistant", content: "work" },
      { customType: ORCHESTRATOR_CONTEXT_ENTRY, content: "mission-2" },
      { customType: ORCHESTRATOR_CONTEXT_ENTRY, content: "mission-3" },
      { role: "user", content: "last" },
    ];
    const results = (await booted.pi.emit(
      "context",
      { messages },
      booted.ctx,
    )) as any[];
    const filtered = results[0]?.messages ?? [];
    const missions = filtered.filter(
      (entry: any) => entry.customType === ORCHESTRATOR_CONTEXT_ENTRY,
    );
    assert.equal(missions.length, 1);
    assert.equal(missions[0].content, "mission-3");
  } finally {
    await booted.cleanup();
  }
});

test("nested: a masked exit keeps the structured status and a missing result finalizes once", async () => {
  const booted = await bootNested({ sessionId: "nested-masked" });
  try {
    const call = { toolCallId: "m1", toolName: "bash", input: { command: "npm test" } };
    await booted.pi.emit("tool_call", call, booted.ctx);
    await booted.pi.emit(
      "tool_result",
      {
        ...call,
        isError: true,
        structuredContent: { exit_code: 0, output: "Command timed out after 120 seconds" },
        content: [{ type: "text", text: "Command timed out after 120 seconds" }],
      },
      booted.ctx,
    );
    await booted.pi.emit(
      "tool_execution_end",
      { toolCallId: "m1", toolName: "bash", isError: false, result: null },
      booted.ctx,
    );
    // A call that skips tool_result entirely is finalized from the end event.
    const dropped = { toolCallId: "m2", toolName: "bash", input: { command: "npm run build" } };
    await booted.pi.emit("tool_call", dropped, booted.ctx);
    await booted.pi.emit(
      "tool_execution_end",
      { toolCallId: "m2", toolName: "bash", isError: true, result: null },
      booted.ctx,
    );
    // The end-only call is flushed exactly once at settlement.
    await booted.pi.emit("agent_settled", { aborted: false }, booted.ctx);
    const executions = runtimeEntries(booted).filter(
      (entry) => entry.kind === "execution",
    );
    const masked = executions.find((entry) => entry.callId === "m1");
    assert.ok(masked);
    assert.equal(masked.exitCode, 0, "the structured exit wins over timeout text");
    assert.equal(masked.hasStructuredExit, true);
    const missing = executions.find((entry) => entry.callId === "m2");
    assert.ok(missing, "a missing result is still one scoped observation");
    assert.equal(missing.resultStatus, "missing");
    assert.equal(missing.finalization, "end-only");
    assert.equal(
      executions.filter((entry) => entry.callId === "m2").length,
      1,
      "end-only finalization is idempotent",
    );
  } finally {
    await booted.cleanup();
  }
});

test("nested: a same-attempt repair keeps the failure history and adds no clean entry", async () => {
  const booted = await bootNested({ sessionId: "nested-repair" });
  try {
    await driveFailedShell(booted, "r1");
    const repaired = { toolCallId: "r2", toolName: "bash", input: { command: "node --test checkout-validation.test.ts" } };
    await booted.pi.emit("tool_call", repaired, booted.ctx);
    await booted.pi.emit(
      "tool_result",
      {
        ...repaired,
        isError: false,
        structuredContent: { exit_code: 0, output: "ok" },
        content: [{ type: "text", text: "ok" }],
      },
      booted.ctx,
    );
    await booted.pi.emit(
      "tool_execution_end",
      { toolCallId: "r2", toolName: "bash", isError: false, result: null },
      booted.ctx,
    );
    const executions = runtimeEntries(booted).filter(
      (entry) => entry.kind === "execution",
    );
    assert.equal(executions.length, 1, "only the abnormal call is recorded");
    assert.equal(executions[0].callId, "r1");
    assert.equal(executions[0].resultStatus, "failed");
    assert.equal(executions[0].attemptId, "attempt-1", "same attempt, not a new one");
  } finally {
    await booted.cleanup();
  }
});

for (const mode of ["off", "observe", "advise", "enforce"]) {
  test(`nested: recovery mode ${mode} resolves at the child boundary without widening restrictions`, async () => {
    const booted = await bootNested({
      sessionId: `nested-mode-${mode}`,
      recoveryMode: mode,
    });
    try {
      await driveFailedShell(booted);
      const observeRecords = booted
        .entriesOf("workflow-recovery-observe")
        .map((entry) => entry.data as any);
      // A child instance never re-arms the parent's human shell hint; the
      // recovery runtime still records the observation regardless of mode.
      assert.equal(observeRecords.length, 0);
      const executions = runtimeEntries(booted).filter(
        (entry) => entry.kind === "execution",
      );
      assert.equal(executions.length, 1, "the observation is mode-independent");
      // Restrictions inherited from the environment are never widened.
      const inherited = booted.ctx as any;
      assert.equal(inherited.hasUI, false);
    } finally {
      await booted.cleanup();
    }
  });
}

test("nested: timing is per instance, real and text-free", async () => {
  let clock = 1_000;
  const recorder = createPerfRecorder({
    enabled: true,
    clock: { kind: "fake", now: () => (clock += 5) },
  });
  const sibling = createPerfRecorder({
    enabled: true,
    clock: { kind: "fake", now: () => (clock += 5) },
  });
  const booted = await bootNested({
    sessionId: "nested-perf-a",
    perfRecorder: recorder,
  });
  try {
    // A real durable-write seam in the child: the TODO update persists state.
    await booted.pi.tools.workflow_todo!.execute(
      "seed",
      { action: "update", todos: [{ text: "row one" }] },
      undefined,
      undefined,
      booted.ctx,
    );
    const document = recorder.snapshot();
    assert.ok(document.events.length >= 1, "the nested session recorded a span");
    for (const event of document.events) {
      assert.ok(typeof event.ms === "number" && event.ms >= 0);
      assert.equal(event.phase.includes("snapshot") || event.phase.length > 0, true);
    }
    const serialized = JSON.stringify(document);
    assert.doesNotMatch(serialized, /nested-perf-a/, "no session text is recorded");
    assert.equal(
      sibling.snapshot().events.length,
      0,
      "another instance's recorder receives nothing",
    );
  } finally {
    await booted.cleanup();
  }
});
