/**
 * M09 - reusable approval templates through the registered pause boundary.
 *
 * The extension, the pause tool, the decision runtime and the input routing are
 * the production modules; only the SDK is the fake host. The approval flow is
 * real; the "operation" it authorizes is the test's fake, never executed by the
 * extension.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  fakeSdk,
  makeFakeCtx,
  makeFakePi,
  submitThenFinish,
  tmpProject,
} from "./test-support.ts";

async function boot(over: { branch?: unknown[]; cwd?: string; agentDir?: string; root?: string } = {}) {
  const project = over.cwd
    ? { cwd: over.cwd, agentDir: over.agentDir!, root: over.root! }
    : tmpProject();
  const { cwd, agentDir, root } = project;
  const sessionDir = path.join(root, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk, capture } = fakeSdk({ pass1: submitThenFinish("# Plan: synthetic") });
  await (await import("./index.ts")).default(pi as never, {
    loadSdk: async () => sdk as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: false,
    branch: over.branch ?? [],
    idle: true,
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  const ctx = made.ctx as any;
  ctx.getContextUsage = () => ({ tokens: 1_000, percent: 1 });
  ctx.model = { provider: "fixture", id: "fixture", contextWindow: 200_000 };
  return {
    pi,
    ctx,
    capture,
    notifies: made.notifies,
    cwd,
    agentDir,
    root,
    entriesOf(type: string) {
      return pi.entries.filter((entry) => entry.type === type);
    },
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, ctx);
      } catch {
        /* best effort */
      }
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousSessions === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessions;
    },
  };
}

type Booted = Awaited<ReturnType<typeof boot>>;

async function seedRows(booted: Booted): Promise<void> {
  await booted.pi.commands.build!.handler("", booted.ctx);
  await booted.pi.tools.workflow_todo!.execute(
    "seed",
    { action: "update", todos: [{ text: "row one" }, { text: "row two" }] },
    undefined,
    undefined,
    booted.ctx,
  );
}

function pauseWithTemplate(booted: Booted, template: unknown) {
  return booted.pi.tools.workflow_todo!.execute(
    "pause",
    { action: "pause", text: "live acceptance requires decisions", step: 2, template },
    undefined,
    undefined,
    booted.ctx,
  ) as Promise<any>;
}

test("template pause: one pending decision, no approval by consent, no provider request", async () => {
  const booted = await boot();
  try {
    await seedRows(booted);
    const result = await pauseWithTemplate(booted, "live-acceptance");
    const text = result.content.map((item: any) => item.text ?? "").join("\n");
    assert.match(text, /Approval package A1 \(live-acceptance\)/);
    assert.match(text, /Verified facts:/);
    assert.match(text, /Approval authorizes:/);
    assert.match(text, /Blockers:/);
    assert.match(text, /cannot enforce a spend cap/);
    assert.match(text, /rollback reference is unknown/);
    assert.match(text, /Reply with one exact action for request A1/);
    assert.equal(result.details?.requestId, "A1");
    assert.equal(result.details?.decisionPending, true);
    assert.equal(
      result.details?.todos?.filter((item: any) => item.completed).length,
      0,
      "pause never mutates rows",
    );
    assert.equal(booted.entriesOf("workflow-pending-decision").length, 1);
    assert.equal(booted.capture.prompts.length, 0);

    // Generic consent is not a decision reply and grants nothing.
    const generic = (await booted.pi.emit(
      "input",
      { text: "go ahead", source: "interactive" },
      booted.ctx,
    )) as any[];
    assert.notEqual(generic[0]?.action, "handled");
    // Conditional text never authorizes.
    const conditional = (await booted.pi.emit(
      "input",
      {
        text: "Approve request A1 costCapUsd=5 rollback=abc123 only if the model changes",
        source: "interactive",
      },
      booted.ctx,
    )) as any[];
    assert.notEqual(conditional[0]?.action, "handled");
    assert.ok(
      booted.notifies.some(({ message }) => /Decision A1: approved/.test(message)) === false,
      "no approval was recorded",
    );
    assert.equal(booted.capture.prompts.length, 0);
  } finally {
    await booted.cleanup();
  }
});

test("template pause: an exact host reply approves once and launches nothing automatically", async () => {
  const booted = await boot();
  try {
    await seedRows(booted);
    const paused = await pauseWithTemplate(booted, "live-acceptance");
    const pausedText = paused.content.map((item: any) => item.text ?? "").join("\n");
    const missing = /Still missing: ([^.\n]+)/.exec(pausedText)?.[1] ?? "";
    const values: Record<string, string> = {
      costCapUsd: "5",
      rollback: "abc123",
      model: "openai/gpt-x",
      operator: "operator-1",
    };
    const assignments = missing
      .split(",")
      .map((field) => field.trim())
      .filter((field) => field && field !== "nothing")
      .map((field) => `${field}=${values[field] ?? "provided"}`)
      .join(" ");
    const handled = (await booted.pi.emit(
      "input",
      { text: `Approve request A1${assignments ? ` ${assignments}` : ""}`, source: "interactive" },
      booted.ctx,
    )) as any[];
    assert.equal(handled[0]?.action, "handled");
    assert.ok(
      booted.notifies.some(({ message }) => /Decision A1: approved/.test(message)),
    );
    const records = booted
      .entriesOf("workflow-pending-decision")
      .map((entry) => entry.data as any);
    assert.equal(records[records.length - 1].status, "authorized");
    assert.equal(
      booted.capture.prompts.length,
      0,
      "approval is separate from execution: no provider request runs",
    );
    // A conflicting second proposal for the same request is never a launch.
    await booted.pi.emit(
      "input",
      { text: "Decline request A1", source: "interactive" },
      booted.ctx,
    );
    assert.equal(booted.capture.prompts.length, 0);
  } finally {
    await booted.cleanup();
  }
});

test("template pause: reload restores the pending UI without replay", async () => {
  const first = await boot();
  let branch: unknown[] = [];
  try {
    await seedRows(first);
    await pauseWithTemplate(first, "operator-identity");
    branch = first
      .entriesOf("workflow-pending-decision")
      .map((entry) => ({ type: "custom", customType: entry.type, data: entry.data, id: `e-${Math.random()}` }));
    assert.ok(branch.length >= 1);
  } finally {
    await first.cleanup();
  }
  const reloaded = await boot({
    branch,
    cwd: first.cwd,
    agentDir: first.agentDir,
    root: first.root,
  });
  try {
    assert.ok(
      reloaded.notifies.some(({ message }) => /Request A1 \[pending\]/.test(message)),
      "the pending decision is shown again after reload",
    );
    assert.ok(
      reloaded.notifies.some(({ message }) =>
        /reply with one exact action for request A1/.test(message),
      ),
      "the exact reply format is restored",
    );
    assert.equal(
      reloaded.capture.prompts.length,
      0,
      "restoring the UI replays no operation",
    );
  } finally {
    await reloaded.cleanup();
  }
});

test("negative control: an unknown template opens no decision", async () => {
  const booted = await boot();
  try {
    await seedRows(booted);
    const result = await pauseWithTemplate(booted, "not-a-template");
    assert.equal(booted.entriesOf("workflow-pending-decision").length, 0);
    assert.equal(result.details?.requestId, undefined);
    assert.equal(result.details?.action, "pause");
  } finally {
    await booted.cleanup();
  }
});

