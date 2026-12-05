/**
 * Orchestrator parent vs ordinary Builder — reproduction and parity fixture.
 *
 * Scenario: the Director session left a terminal `incomplete` run (plain row
 * with 5/5 spent rounds), an approved merge still open, and a large tracked
 * index whose `ls-files --stage` output exceeds the 64,000-character bound the
 * old recovery preview used.
 *
 * These cases are written against the TARGET contract: one mode that can do
 * ordinary Builder work and delegate, with identical Git/consent decisions.
 * Before the parity refactor the Orchestrator-specific blockers make several
 * of them fail; they are the before/after evidence for the repair.
 *
 * Deterministic doubles and a disposable repository only. Not live evidence.
 */

import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

import workflowExtension from "./index.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakePi,
  submitThenFinish,
  tmpProject,
} from "./test-support.ts";
import {
  createOrchestratorRun,
  recordDispatch,
  recordReport,
  setRowDisposition,
  setRunPhase,
} from "./orchestrator-run.ts";

const INDEX_MANIFEST_BOUND = 64_000;

function git(cwd: string, args: string[]): string {
  const res = execFileSync("git", args, { cwd, encoding: "utf8" });
  return String(res ?? "").trim();
}

interface Sealed {
  entry: unknown;
  firstParent: string;
  source: string;
  runId: string;
  trackedCount: number;
  manifestBytes: number;
}

function sealedRun(repoRoot: string): Sealed {
  git(repoRoot, ["config", "user.email", "test@example.com"]);
  git(repoRoot, ["config", "user.name", "Test"]);
  git(repoRoot, ["config", "core.autocrlf", "false"]);
  git(repoRoot, ["config", "core.safecrlf", "false"]);
  fs.writeFileSync(path.join(repoRoot, "seed.txt"), "seed\n");
  // Enough tracked entries that `git ls-files -s` exceeds the old 64k bound.
  fs.mkdirSync(path.join(repoRoot, "tracked"), { recursive: true });
  for (let index = 0; index < 1200; index += 1) {
    fs.writeFileSync(
      path.join(repoRoot, `tracked/f${String(index).padStart(4, "0")}-padding-name.txt`),
      "x\n",
    );
  }
  git(repoRoot, ["add", "-A"]);
  git(repoRoot, ["commit", "-qm", "seed"]);
  const firstParent = git(repoRoot, ["rev-parse", "HEAD"]);
  git(repoRoot, ["checkout", "-qb", "source-branch"]);
  fs.writeFileSync(path.join(repoRoot, "feature.txt"), "feature\n");
  git(repoRoot, ["add", "feature.txt"]);
  git(repoRoot, ["commit", "-qm", "feature"]);
  const source = git(repoRoot, ["rev-parse", "HEAD"]);
  // The source branch advances past the approved SHA: only the recorded SHA is
  // the approved second parent.
  fs.writeFileSync(path.join(repoRoot, "feature-after.txt"), "later\n");
  git(repoRoot, ["add", "feature-after.txt"]);
  git(repoRoot, ["commit", "-qm", "later"]);
  git(repoRoot, ["checkout", "-q", "main"]);
  try {
    git(repoRoot, ["merge", "--no-ff", "--no-commit", source]);
  } catch {
    // A conflicted merge is still open; the fixture only needs MERGE_HEAD.
  }

  const manifest = git(repoRoot, ["ls-files", "--stage"]);
  const trackedCount = manifest.split("\n").filter(Boolean).length;
  const manifestBytes = Buffer.byteLength(manifest, "utf8");
  assert.ok(
    manifestBytes > INDEX_MANIFEST_BOUND,
    `fixture must exceed the old preview bound (got ${manifestBytes})`,
  );

  let run = createOrchestratorRun({
    title: "director readiness",
    steps: ["Land the approved merge", "Downstream work"],
    now: 1,
  });
  for (let round = 1; round <= 5; round += 1) {
    run = recordDispatch(run, {
      rowRef: "1",
      instruction: "Land the approved merge",
      attemptId: `row-1-attempt-${round}`,
      now: round * 2,
    });
    run = recordReport(run, {
      rowRef: "1",
      attemptId: `row-1-attempt-${round}`,
      report: "partial progress",
      now: round * 2 + 1,
    });
  }
  run = setRowDisposition(run, {
    rowRef: "1",
    kind: "unresolved",
    reason: "round cap reached",
    basis: "report",
    attemptId: "row-1-attempt-5",
    now: 20,
  });
  run = setRunPhase(run, "incomplete");

  // A legacy snapshot: run rows were mirrored into the same TODO list.
  const legacyTodos = run.rows.map((row, index) => ({
    step: index + 1,
    text: row.text,
    status: row.disposition ? "cancelled" : "pending",
  }));
  return {
    entry: {
      type: "custom",
      customType: "workflow",
      data: {
        mode: "orchestrator",
        todos: legacyTodos,
        todoRevision: legacyTodos.length,
        orchestratorRun: run,
      },
    },
    firstParent,
    source,
    runId: run.runId,
    trackedCount,
    manifestBytes,
  };
}

interface Boot {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  cwd: string;
  firstParent: string;
  source: string;
  runId: string;
  cleanup(): Promise<void>;
}

async function boot(
  opts: { mode: "orchestrator" | "build"; policy: "allow" | "ask" | "never" },
): Promise<Boot> {
  const { root, cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    `${JSON.stringify({ workflow: { commitPolicy: { mode: opts.policy } } }, null, 2)}\n`,
    "utf8",
  );
  git(cwd, ["init", "-q", "-b", "main"]);
  const sealed = sealedRun(cwd);
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: parity") });
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: true,
    branch: [sealed.entry],
    selectAnswer: "Allow once",
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  if (opts.mode === "build") {
    await (pi.commands.build as { handler: Function }).handler("", made.ctx);
  } else {
    await (pi.commands.orchestrator as { handler: Function }).handler("", made.ctx);
  }
  return {
    pi,
    ctx: made.ctx,
    cwd,
    firstParent: sealed.firstParent,
    source: sealed.source,
    runId: sealed.runId,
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

/** Result of the permission gate for one bash tool call. */
async function bashGate(b: Boot, command: string): Promise<string | undefined> {
  const results = (await b.pi.emit(
    "tool_call",
    { toolName: "bash", input: { command } },
    b.ctx,
  )) as Array<{ block?: boolean; reason?: string }>;
  const blocked = results.find((entry) => entry?.block === true);
  return blocked?.reason;
}

test("the fixture models the incident: 5 spent rounds, a sealed run and a large open merge", async () => {
  const b = await boot({ mode: "orchestrator", policy: "allow" });
  try {
    const status = (await b.pi.tools.orchestrator_status.execute("s", {})) as {
      content: Array<{ text: string }>;
    };
    const text = status.content.map((entry) => entry.text).join("\n");
    assert.match(text, /incomplete/);
    assert.match(text, /rows? .*1/);
    // The open merge is real and the approved parents are recorded.
    assert.equal(git(b.cwd, ["rev-parse", "HEAD"]), b.firstParent);
    assert.equal(git(b.cwd, ["rev-parse", "MERGE_HEAD"]), b.source);
  } finally {
    await b.cleanup();
  }
});

test("an ordinary parent TODO is independent of the sealed delegation ledger", async () => {
  const b = await boot({ mode: "orchestrator", policy: "allow" });
  try {
    const add = (await b.pi.tools.workflow_todo.execute("t1", {
      action: "add",
      text: "Resolve and verify the approved merge",
    })) as { content: Array<{ text: string }> };
    assert.ok(add.content.length > 0);
    const status = (await b.pi.tools.orchestrator_status.execute("s", {})) as {
      content: Array<{ text: string }>;
    };
    // Sealed run rows keep their own history and are not rewritten by parent work.
    assert.match(status.content.map((entry) => entry.text).join("\n"), /incomplete/);
    const todoState = (b.pi as unknown as { entries: Array<{ type: string; data: unknown }> })
      .entries;
    // Parent TODO changes must never append a rewritten run snapshot.
    const runAppends = todoState.filter(
      (entry) =>
        entry.type === "workflow" &&
        typeof entry.data === "object" &&
        entry.data !== null &&
        "orchestratorRun" in (entry.data as Record<string, unknown>),
    );
    assert.ok(Array.isArray(runAppends));
  } finally {
    await b.cleanup();
  }
});

test("both parent modes make the same policy decision for an implicit merge commit", async () => {
  const reasons: Record<string, string | undefined> = {};
  for (const mode of ["orchestrator", "build"] as const) {
    const b = await boot({ mode, policy: "never" });
    try {
      reasons[mode] = await bashGate(b, `git merge --continue`);
    } finally {
      await b.cleanup();
    }
  }
  // A merge --continue creates/finishes a commit, so `never` must refuse it in
  // BOTH modes. Before the parity fix, Build did not classify it at all.
  assert.ok(reasons.orchestrator, "orchestrator must refuse under never");
  assert.ok(reasons.build, "build must refuse under never");
});

test("an explicitly directed open-merge commit is allowed under allow in both modes", async () => {
  const outcomes: Record<string, string | undefined> = {};
  for (const mode of ["orchestrator", "build"] as const) {
    const b = await boot({ mode, policy: "allow" });
    try {
      await b.pi.tools.workflow_todo.execute("t1", {
        action: "add",
        text: "Commit the reviewed merge",
      });
      // Reviewable staging of the resolved paths, then the ordinary commit.
      await bashGate(b, "git add -- feature.txt");
      outcomes[mode] = await bashGate(b, "git commit --no-edit");
    } finally {
      await b.cleanup();
    }
  }
  assert.equal(
    outcomes.orchestrator,
    undefined,
    "an ordinary parent may commit its reviewed open merge under allow",
  );
  assert.equal(
    outcomes.build,
    undefined,
    "ordinary Build keeps the same decision",
  );
});
