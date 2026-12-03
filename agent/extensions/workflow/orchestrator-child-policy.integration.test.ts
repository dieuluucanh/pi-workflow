/**
 * End-to-end child-side policy boundary (real extension factory, fake host).
 *
 * Complements `orchestrator-child-policy.test.ts`: the acceptance commit is
 * tested in `orchestrator-accept-integration.test.ts`, while this file pins
 * the child's user-facing `/commit` refusal and its host-level git gate.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

import {
  ORCHESTRATOR_CHILD_ENTRY,
  ORCHESTRATOR_CHILD_VERSION,
} from "./orchestrator-child-contract.ts";
import { makeFakeCtx, makeFakePi, tmpProject } from "./test-support.ts";

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(res.status, 0, `git ${args.join(" ")}: ${res.stderr}`);
  return String(res.stdout ?? "").trim();
}

async function bootChild() {
  const { root, cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  git(cwd, ["add", "seed.txt"]);
  git(cwd, ["commit", "-qm", "seed"]);
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    `${JSON.stringify({ workflow: { commitPolicy: { mode: "allow" } } }, null, 2)}\n`,
    "utf8",
  );
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash", "workflow_todo"] });
  const workflowExtension = (await import("./index.ts")).default;
  await workflowExtension(pi as never, { loadSdk: async () => ({}) as never });
  const made = makeFakeCtx({
    cwd,
    hasUI: true,
    projectTrusted: true,
    branch: [
      {
        type: "custom",
        customType: ORCHESTRATOR_CHILD_ENTRY,
        data: {
          version: ORCHESTRATOR_CHILD_VERSION,
          hardConstraints: [],
          forbiddenTools: [],
          shellQuarantine: false,
          commitPolicy: "inherit",
          runId: "run-child-integration",
          taskId: "task-child-integration",
          attemptId: "attempt-child-integration",
          ref: "1",
          total: 1,
          parentSessionRef: "parent-session",
          mode: "build",
          mayOrchestrate: false,
          createdAt: 1,
        },
      },
    ],
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  return {
    cwd,
    pi,
    ctx: made.ctx,
    notifies: made.notifies,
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

test("child /commit is refused and leaves HEAD unchanged", async () => {
  const b = await bootChild();
  try {
    const head = git(b.cwd, ["rev-parse", "HEAD"]);
    await (b.pi.commands.commit.handler("", b.ctx) as Promise<void>);
    assert.equal(git(b.cwd, ["rev-parse", "HEAD"]), head);
    assert.equal(
      b.notifies.some((entry) => /parent owns the index/.test(entry.message)),
      true,
    );
  } finally {
    await b.cleanup();
  }
});

test("child host gate refuses index/history mutation before policy evaluation", async () => {
  const b = await bootChild();
  try {
    const results = await b.pi.emit(
      "tool_call",
      { toolName: "bash", input: { command: "git commit -m x" } },
      b.ctx,
    );
    assert.equal(
      results.some(
        (entry: any) =>
          entry?.block === true &&
          String(entry.reason ?? "").includes("parent owns the index"),
      ),
      true,
    );
  } finally {
    await b.cleanup();
  }
});
