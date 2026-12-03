/**
 * Workflow Extension — Orchestrator child git-history policy.
 *
 * The incident: a child completed its own task-local TODO, and the legacy
 * per-step executor ran `git add -A` + commit, sweeping the parent's staged
 * index. These tests pin the two independent guards and the classifier that
 * blocks the child from mutating the index/history at all.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import {
  childGitHistoryHit,
} from "./permissions.ts";
import {
  ORCHESTRATOR_CHILD_ENTRY,
  ORCHESTRATOR_CHILD_VERSION,
} from "./orchestrator-child-contract.ts";
import { makeFakeCtx, makeFakePi, tmpProject } from "./test-support.ts";

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
  return String(res.stdout ?? "").trim();
}

function initRepo(cwd: string): void {
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  git(cwd, ["add", "seed.txt"]);
  git(cwd, ["commit", "-qm", "seed"]);
}

function childMarker() {
  return {
    type: "custom",
    customType: ORCHESTRATOR_CHILD_ENTRY,
    data: {
      version: ORCHESTRATOR_CHILD_VERSION,
      hardConstraints: [],
      forbiddenTools: [],
      shellQuarantine: false,
      commitPolicy: "inherit",
      runId: "run-child-policy",
      taskId: "task-child-policy",
      attemptId: "attempt-child-policy",
      ref: "1",
      total: 1,
      parentSessionRef: "parent-session",
      mode: "build",
      mayOrchestrate: false,
      createdAt: 1,
    },
  };
}

async function boot(options: {
  child?: boolean;
  orchestrator?: boolean;
}): Promise<{
  cwd: string;
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  cleanup: () => Promise<void>;
}> {
  const { root, cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  initRepo(cwd);
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    `${JSON.stringify({ workflow: { commitPolicy: { mode: "allow" } } }, null, 2)}\n`,
    "utf8",
  );
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash", "workflow_todo"] });
  // Loaded after the env is bound: production `getAgentDir()` reads the env.
  const workflowExtension = (await import("./index.ts")).default;
  await workflowExtension(pi as never, {
    loadSdk: async () => ({}) as never,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: true,
    projectTrusted: true,
    branch: options.child ? [childMarker()] : [],
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  if (options.orchestrator) {
    await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  }
  return {
    cwd,
    pi,
    ctx: made.ctx,
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* best effort */
      }
      fs.rmSync(root, { recursive: true, force: true });
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    },
  };
}

async function completeTodo(
  b: Awaited<ReturnType<typeof boot>>,
): Promise<void> {
  const tool = b.pi.tools.workflow_todo;
  assert.ok(tool);
  await tool.execute("todo-add", { action: "add", text: "child step" }, undefined, undefined, b.ctx);
  await tool.execute("todo-done", { action: "done", step: 1 }, undefined, undefined, b.ctx);
  // The production trigger is the awaited tool_result boundary.
  await b.pi.emit(
    "tool_result",
    { toolName: "workflow_todo", input: { action: "done" }, details: { action: "done" } },
    b.ctx,
  );
}

test("child auto-commit never moves HEAD or sweeps a pre-existing staged path", async () => {
  const b = await boot({ child: true });
  try {
    const head = git(b.cwd, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(b.cwd, "parent-staged.txt"), "parent\n");
    git(b.cwd, ["add", "parent-staged.txt"]);
    fs.writeFileSync(path.join(b.cwd, "child-work.txt"), "child\n");

    await completeTodo(b);

    assert.equal(git(b.cwd, ["rev-parse", "HEAD"]), head, "HEAD is unchanged");
    assert.match(
      git(b.cwd, ["diff", "--cached", "--name-only"]),
      /parent-staged\.txt/,
      "the parent's staged path is still staged, not committed",
    );
    assert.match(
      git(b.cwd, ["status", "--porcelain"]),
      /\?\? child-work\.txt/,
      "the child's work remains in the worktree",
    );
  } finally {
    await b.cleanup();
  }
});

test("parent Orchestrator auto-commit never moves HEAD", async () => {
  const b = await boot({ orchestrator: true });
  try {
    const head = git(b.cwd, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(b.cwd, "parent-work.txt"), "parent\n");
    await completeTodo(b);
    assert.equal(git(b.cwd, ["rev-parse", "HEAD"]), head, "HEAD is unchanged");
  } finally {
    await b.cleanup();
  }
});

test("child git gate blocks index/history mutation but allows read-only git", async () => {
  const b = await boot({ child: true });
  try {
    const blocked = async (command: string) => {
      const results = await b.pi.emit(
        "tool_call",
        { toolName: "bash", input: { command } },
        b.ctx,
      );
      return results.some(
        (entry: any) =>
          entry?.block === true &&
          String(entry.reason ?? "").includes("parent owns the index"),
      );
    };
    assert.equal(await blocked("git add -A"), true);
    assert.equal(await blocked("git commit -m x"), true);
    assert.equal(await blocked("git reset --hard"), true);
    assert.equal(await blocked("git restore --staged seed.txt"), true);
    assert.equal(await blocked("git checkout -- ."), true);
    assert.equal(await blocked("git stash pop"), true);
    assert.equal(await blocked("git clean -fd"), true);
    assert.equal(await blocked("env git commit -m x"), true);
    assert.equal(await blocked("git status --short"), false);
    assert.equal(await blocked("git stash list"), false);
  } finally {
    await b.cleanup();
  }
});

test("child git classifier resolves wrappers and -C forms", () => {
  assert.equal(childGitHistoryHit("git add -A"), "add");
  assert.equal(childGitHistoryHit("git -C repo commit -m x"), "commit");
  assert.equal(childGitHistoryHit("env git reset --hard"), "reset");
  assert.equal(childGitHistoryHit("nice -n 5 git stash pop"), "stash");
  assert.equal(childGitHistoryHit("git stash list"), null);
  assert.equal(childGitHistoryHit("git status --short"), null);
  assert.equal(childGitHistoryHit("env -S 'git commit -m x'"), "unverified");
});
