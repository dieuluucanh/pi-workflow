/**
 * Commit policy × plan lifecycle (live extension, fake host).
 *
 * The `allow` mode is supposed to commit completed steps itself and to stop
 * owning commit timing once the plan settles. These tests pin both halves
 * against a REAL temporary git repository:
 *
 *   - the per-step auto-commit must read the real worktree, not the shadow
 *     checkpoint repo (whose HEAD is refreshed every turn);
 *   - the tool gate must block manual git while a plan has open rows and free
 *     it once every row is completed or cancelled.
 *
 * The boot is hermetic: `PI_CODING_AGENT_DIR`/`PI_CODING_AGENT_SESSION_DIR`
 * point at the fixture's temporary trees before `index.ts` is loaded.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import { ensureShadow, gitShadow } from "./checkpoint.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakePi,
  submitThenFinish,
  tmpProject,
} from "./test-support.ts";

/** Run a real git command in the fixture repo and return its stdout. */
function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
  return String(res.stdout ?? "");
}

let callSeq = 0;

/** Invoke the extension's tool_call gate for one bash command. */
function commitCall(pi: any, ctx: any, command: string) {
  const handlers = pi.handlers.get("tool_call") ?? [];
  assert.ok(handlers.length > 0, "the extension registers a tool_call gate");
  return handlers[0](
    { toolName: "bash", toolCallId: `t${++callSeq}`, input: { command } },
    ctx,
  );
}

async function boot() {
  const { cwd, agentDir, root } = tmpProject();

  // A real repository with one tracked file.
  git(cwd, ["init"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
  git(cwd, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(cwd, "a.txt"), "a\n");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-qm", "init"]);

  const sessionDir = path.join(root, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, ".pi", "settings.json"),
    `${JSON.stringify(
      {
        workflow: {
          commitPolicy: { mode: "allow" },
          folderPolicy: { mode: "cwd", outside: "ask" },
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: synthetic") });
  // Loaded AFTER the env is bound: production `getAgentDir()` reads the env.
  const workflowExtension = ((await import("./index.ts")) as any).default;
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: true, branch: [], idle: true });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  const ctx = made.ctx as any;
  ctx.getContextUsage = () => ({ tokens: 1_000, percent: 1 });
  ctx.model = { provider: "fixture", id: "fixture", contextWindow: 200_000 };

  // Enter Build mode; the TODO list is seeded explicitly per test.
  await pi.commands.build!.handler("", ctx);

  return {
    cwd,
    pi,
    ctx,
    notifies: made.notifies,
    async todo(args: Record<string, unknown>) {
      await pi.tools.workflow_todo!.execute(
        "seed",
        args,
        undefined,
        undefined,
        ctx,
      );
    },
    entriesOf(type: string) {
      return pi.entries.filter((entry) => entry.type === type);
    },
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* shutdown is best effort in the fake host */
      }
      fs.rmSync(root, { recursive: true, force: true });
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousSessions === undefined)
        delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessions;
    },
  };
}

test("allow: a completed step commits against the real worktree, not the shadow", async () => {
  const booted = await boot();
  try {
    await booted.todo({
      action: "update",
      todos: [
        { ref: "1", text: "row one" },
        { ref: "2", text: "row two" },
      ],
    });
    // The first turn seeds the commit ledger while both rows are still open.
    await booted.pi.emit("turn_start", {}, booted.ctx);

    // Uncommitted work that predates this step. The shadow checkpoint then
    // captures it, so only the real repository is still dirty.
    fs.appendFileSync(path.join(booted.cwd, "a.txt"), "b\n");
    await ensureShadow(booted.pi as never, booted.cwd);
    const added = await gitShadow(booted.pi as never, booted.cwd, ["add", "-A"]);
    assert.equal(added.exitCode, 0, added.stderr);
    const snapshot = await gitShadow(booted.pi as never, booted.cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "snapshot",
    ]);
    assert.equal(snapshot.exitCode, 0, snapshot.stderr);
    const shadowStatus = await gitShadow(booted.pi as never, booted.cwd, [
      "status",
      "--porcelain",
    ]);
    assert.equal(shadowStatus.stdout.trim(), "", "precondition: shadow is clean");
    assert.match(
      git(booted.cwd, ["status", "--porcelain"]),
      /a\.txt/,
      "precondition: the real repo is dirty",
    );

    await booted.todo({ action: "done", step: 1 });
    // The tool's own execute does not emit tool_result; the extension's
    // auto-commit is driven by that event.
    await booted.pi.emit(
      "tool_result",
      { toolName: "workflow_todo", input: { action: "done" }, details: { action: "done" } },
      booted.ctx,
    );

    assert.match(
      git(booted.cwd, ["log", "-1", "--format=%s"]),
      /^step 1: row one/,
      "the step-boundary commit reached the real repository",
    );
    assert.equal(booted.entriesOf("workflow-step-commit").length, 1);
  } finally {
    await booted.cleanup();
  }
});

test("allow: an open plan blocks manual git and a settled plan frees it", async () => {
  const booted = await boot();
  try {
    await booted.todo({
      action: "update",
      todos: [{ ref: "1", text: "row one" }],
    });
    await booted.pi.emit("turn_start", {}, booted.ctx);

    const blocked = await commitCall(booted.pi, booted.ctx, "git add a.txt");
    assert.ok(blocked && (blocked as any).block);
    assert.match(
      String((blocked as any).reason),
      /Commit policy is 'allow' with an open plan/,
    );

    await booted.todo({ action: "done", step: 1 });
    const allowed = await commitCall(booted.pi, booted.ctx, "git add a.txt");
    assert.equal(allowed, undefined, "a settled list no longer owns commit timing");
  } finally {
    await booted.cleanup();
  }
});
