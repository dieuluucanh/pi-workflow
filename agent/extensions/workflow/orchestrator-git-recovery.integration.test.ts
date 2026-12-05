/**
 * Terminal-run merge recovery — real-factory flow.
 *
 * The sealed run is restored from a session entry (terminal `incomplete`, a
 * plain row with 5/5 spent rounds), an approved merge is left open in a
 * disposable repository, and the parent then previews, adopts and finalizes it
 * through the registered tool. The run, its rows and its blocked dependents
 * must stay byte-for-byte identical.
 *
 * Deterministic doubles only: this is NOT live-provider or human evidence.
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
import { tryAcquireCommitLease } from "./orchestrator-git-recovery.ts";
import {
  createOrchestratorRun,
  recordDispatch,
  recordReport,
  setRowDisposition,
  setRunPhase,
} from "./orchestrator-run.ts";

function git(cwd: string, args: string[]): string {
  const res = execFileSync("git", args, { cwd, encoding: "utf8" });
  return String(res ?? "").trim();
}

function sealedRun(repoRoot: string): {
  entry: unknown;
  firstParent: string;
  source: string;
  runId: string;
} {
  git(repoRoot, ["config", "user.email", "test@example.com"]);
  git(repoRoot, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repoRoot, "seed.txt"), "seed\n");
  git(repoRoot, ["add", "seed.txt"]);
  git(repoRoot, ["commit", "-qm", "seed"]);
  const firstParent = git(repoRoot, ["rev-parse", "HEAD"]);
  git(repoRoot, ["checkout", "-qb", "source-branch"]);
  fs.writeFileSync(path.join(repoRoot, "feature.txt"), "feature\n");
  git(repoRoot, ["add", "feature.txt"]);
  git(repoRoot, ["commit", "-qm", "feature"]);
  const source = git(repoRoot, ["rev-parse", "HEAD"]);
  git(repoRoot, ["checkout", "-q", "main"]);
  // Leave the approved merge open, exactly as the incident did.
  try {
    git(repoRoot, ["merge", "--no-ff", "--no-commit", "source-branch"]);
  } catch {
    // A conflicted merge is still open; the test only needs MERGE_HEAD.
  }
  // Build the sealed run through the production helpers so the fixture is a
  // real persisted shape, not a hand-written approximation.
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
  return {
    entry: {
      type: "custom",
      customType: "workflow",
      data: { orchestratorRun: run },
    },
    firstParent,
    source,
    runId: run.runId,
  };
}

async function bootSealedParent(
  policy: "allow" | "ask" | "never",
  selectAnswer: string | undefined,
): Promise<{
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  repoRoot: string;
  firstParent: string;
  source: string;
  runId: string;
  cleanup(): Promise<void>;
}> {
  const { root, cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    `${JSON.stringify({ workflow: { commitPolicy: { mode: policy } } }, null, 2)}\n`,
    "utf8",
  );
  git(cwd, ["init", "-q", "-b", "main"]);
  const sealed = sealedRun(cwd);
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: recovery") });
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: true,
    branch: [sealed.entry],
    selectAnswer,
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  return {
    pi,
    ctx: made.ctx,
    repoRoot: cwd,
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

async function callTool(
  b: Awaited<ReturnType<typeof bootSealedParent>>,
  input: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> }> {
  const tool = b.pi.tools.orchestrator_git_recovery;
  assert.ok(tool, "orchestrator_git_recovery must be registered");
  const result = (await tool.execute("call", input)) as {
    content: Array<{ type: string; text: string }>;
    details: Record<string, unknown>;
  };
  return { text: result.content.map((entry) => entry.text).join("\n"), details: result.details };
}

test("the run-bound handoff still refuses a terminal run", async () => {
  const b = await bootSealedParent("ask", "Deny");
  try {
    const tool = b.pi.tools.orchestrator_git_handoff;
    assert.ok(tool, "orchestrator_git_handoff must be registered");
    const result = (await tool.execute("call", {
      action: "finalize",
      rowRef: "1",
      expectedRunId: b.runId,
      expectedAttemptId: "row-1-attempt-5",
      expectedRevision: 11,
    })) as { content: Array<{ text: string }>; details: Record<string, unknown> };
    assert.equal(result.details.ok, false);
    assert.match(result.content.map((entry) => entry.text).join("\n"), /terminal/i);
    // The approved merge is still open and untouched by the refusal.
    assert.ok(git(b.repoRoot, ["rev-parse", "--verify", "MERGE_HEAD"]).length > 0);
  } finally {
    await b.cleanup();
  }
});

test("preview is read-only and refuses a wrong approved identity", async () => {
  const b = await bootSealedParent("ask", "Deny");
  try {
    const headBefore = git(b.repoRoot, ["rev-parse", "HEAD"]);
    const statusBefore = git(b.repoRoot, ["status", "--porcelain"]);
    const ok = await callTool(b, {
      action: "preview",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    assert.equal(typeof ok.details.previewToken, "string", ok.text);
    assert.equal(git(b.repoRoot, ["rev-parse", "HEAD"]), headBefore);
    assert.equal(git(b.repoRoot, ["status", "--porcelain"]), statusBefore);

    const wrong = await callTool(b, {
      action: "preview",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: "f".repeat(40),
    });
    assert.equal(wrong.details.ok, false);
    assert.match(wrong.text, /approved source|MERGE_HEAD/i);
    assert.equal(git(b.repoRoot, ["rev-parse", "HEAD"]), headBefore);
  } finally {
    await b.cleanup();
  }
});

test("a stale preview token is refused without writing anything", async () => {
  const b = await bootSealedParent("ask", "Allow once");
  try {
    const headBefore = git(b.repoRoot, ["rev-parse", "HEAD"]);
    const statusBefore = git(b.repoRoot, ["status", "--porcelain"]);
    const adopted = await callTool(b, {
      action: "adopt",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
      previewToken: "stale-token",
    });
    assert.equal(adopted.details.ok, false);
    assert.match(adopted.text, /stale|changed/i);
    assert.equal(git(b.repoRoot, ["rev-parse", "HEAD"]), headBefore);
    assert.equal(git(b.repoRoot, ["status", "--porcelain"]), statusBefore);
  } finally {
    await b.cleanup();
  }
});

test("adopt + finalize commits exactly the reviewed merge and never reopens the run", async () => {
  const b = await bootSealedParent("ask", "Allow once");
  try {
    const headBefore = git(b.repoRoot, ["rev-parse", "HEAD"]);
    const workflowAppendsBefore = b.pi.entries.filter(
      (entry) => entry.type === "workflow",
    ).length;
    const preview = await callTool(b, {
      action: "preview",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    assert.equal(typeof preview.details.previewToken, "string", preview.text);
    const token = String(preview.details.previewToken);
    const adopted = await callTool(b, {
      action: "adopt",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
      previewToken: token,
    });
    assert.equal(adopted.details.phase, "reviewed", adopted.text);
    assert.equal(git(b.repoRoot, ["rev-parse", "HEAD"]), headBefore, "adopt never writes Git");

    const finalized = await callTool(b, {
      action: "finalize",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    assert.equal(typeof finalized.details.head, "string", finalized.text);
    const head = git(b.repoRoot, ["rev-parse", "HEAD"]);
    assert.notEqual(head, headBefore, "finalize creates exactly one merge commit");
    assert.equal(
      git(b.repoRoot, ["rev-list", "--count", "--first-parent", `${headBefore}..HEAD`]),
      "1",
    );
    assert.equal(git(b.repoRoot, ["rev-parse", "HEAD^1"]), b.firstParent);
    assert.equal(git(b.repoRoot, ["rev-parse", "HEAD^2"]), b.source);
    assert.throws(() => git(b.repoRoot, ["rev-parse", "--verify", "MERGE_HEAD"]));
    assert.equal(git(b.repoRoot, ["status", "--porcelain"]), "");

    // The sealed run is never rewritten: recovery is its own session entry and
    // no `workflow` (run) entry was appended by the recovery calls.
    const workflowAppends = b.pi.entries.filter(
      (entry) => entry.type === "workflow",
    );
    assert.equal(workflowAppends.length, workflowAppendsBefore);
    const recoveryAppends = b.pi.entries.filter(
      (entry) => entry.type === "workflow-git-recovery",
    );
    assert.ok(recoveryAppends.length >= 3);
    const last = recoveryAppends.at(-1)?.data as { phase?: string; proof?: { head?: string } };
    assert.equal(last.phase, "artifact_verified");
    assert.equal(last.proof?.head, head);

    // A second finalize returns the same receipt and creates no second commit.
    const again = await callTool(b, {
      action: "finalize",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    assert.equal(again.details.head, head);
    assert.equal(git(b.repoRoot, ["rev-parse", "HEAD"]), head);
  } finally {
    await b.cleanup();
  }
});

test("denying the host decision commits nothing", async () => {
  const b = await bootSealedParent("ask", "Deny");
  try {
    const headBefore = git(b.repoRoot, ["rev-parse", "HEAD"]);
    const statusBefore = git(b.repoRoot, ["status", "--porcelain"]);
    const preview = await callTool(b, {
      action: "preview",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    const adopted = await callTool(b, {
      action: "adopt",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
      previewToken: String(preview.details.previewToken),
    });
    assert.equal(adopted.details.ok, false, "adopt needs an affirmative decision");
    assert.match(adopted.text, /not adopted|denied/i);
    assert.equal(git(b.repoRoot, ["rev-parse", "HEAD"]), headBefore);
    assert.equal(git(b.repoRoot, ["status", "--porcelain"]), statusBefore);
  } finally {
    await b.cleanup();
  }
});

test("policy never refuses finalize and leaves the merge open", async () => {
  const b = await bootSealedParent("never", "Allow once");
  try {
    const headBefore = git(b.repoRoot, ["rev-parse", "HEAD"]);
    const preview = await callTool(b, {
      action: "preview",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    await callTool(b, {
      action: "adopt",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
      previewToken: String(preview.details.previewToken),
    });
    const finalized = await callTool(b, {
      action: "finalize",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    assert.equal(finalized.details.ok, false);
    assert.match(finalized.text, /never/i);
    assert.equal(git(b.repoRoot, ["rev-parse", "HEAD"]), headBefore);
    assert.equal(git(b.repoRoot, ["rev-parse", "--verify", "MERGE_HEAD"]).length > 0, true);
  } finally {
    await b.cleanup();
  }
});

test("a held commit lease blocks a second finalize before any Git write", async () => {
  const b = await bootSealedParent("ask", "Allow once");
  try {
    const preview = await callTool(b, {
      action: "preview",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    await callTool(b, {
      action: "adopt",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
      previewToken: String(preview.details.previewToken),
    });
    const headBefore = git(b.repoRoot, ["rev-parse", "HEAD"]);
    const release = tryAcquireCommitLease(b.repoRoot);
    assert.ok(release, "the test must hold the worktree lease");
    try {
      const blocked = await callTool(b, {
        action: "finalize",
        runId: b.runId,
        rowRef: "1",
        attemptId: "row-1-attempt-5",
        revision: 11,
        branch: "main",
        firstParent: b.firstParent,
        source: b.source,
      });
      assert.match(blocked.text, /in progress|write_in_flight/i, `TEXT=${blocked.text}`);
      assert.equal(blocked.details.ok, false);
      assert.equal(git(b.repoRoot, ["rev-parse", "HEAD"]), headBefore);
    } finally {
      release?.();
    }
    // A refused write attempt leaves a write intent, so the safe path is a
    // fresh review: preview + adopt again, then finalize once.
    const preview2 = await callTool(b, {
      action: "preview",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    await callTool(b, {
      action: "adopt",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
      previewToken: String(preview2.details.previewToken),
    });
    const finalized = await callTool(b, {
      action: "finalize",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    assert.equal(typeof finalized.details.head, "string", finalized.text);
    assert.equal(git(b.repoRoot, ["rev-parse", "HEAD^2"]), b.source);
  } finally {
    await b.cleanup();
  }
});

test("drift after adopt invalidates the reviewed candidate before any write", async () => {
  const b = await bootSealedParent("ask", "Allow once");
  try {
    const preview = await callTool(b, {
      action: "preview",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    await callTool(b, {
      action: "adopt",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
      previewToken: String(preview.details.previewToken),
    });
    const headBefore = git(b.repoRoot, ["rev-parse", "HEAD"]);
    // An unrelated change after adoption changes the candidate tree.
    fs.writeFileSync(path.join(b.repoRoot, "drift.txt"), "drift\n");
    git(b.repoRoot, ["add", "drift.txt"]);
    const finalized = await callTool(b, {
      action: "finalize",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    assert.equal(finalized.details.ok, false);
    assert.match(finalized.text, /stale|changed|unrelated/i);
    assert.equal(git(b.repoRoot, ["rev-parse", "HEAD"]), headBefore);
  } finally {
    await b.cleanup();
  }
});

test("the recovery record survives session tree navigation and stays bound", async () => {
  const b = await bootSealedParent("ask", "Allow once");
  try {
    const preview = await callTool(b, {
      action: "preview",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    await callTool(b, {
      action: "adopt",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
      previewToken: String(preview.details.previewToken),
    });
    const entries = b.pi.entries.filter(
      (entry) => entry.type === "workflow-git-recovery",
    );
    assert.ok(entries.length >= 1);
    // Re-select the same branch: the visible recovery entry is restored, so a
    // finalize still knows the adopted candidate instead of "not adopted".
    (b.ctx as any).sessionManager.getBranch = () => [
      { type: "custom", customType: "workflow", data: { orchestratorRun: undefined } },
      ...entries.map((entry) => ({
        type: "custom",
        customType: entry.type,
        data: entry.data,
      })),
    ];
    await b.pi.emit("session_tree", {}, b.ctx);
    const finalized = await callTool(b, {
      action: "finalize",
      runId: b.runId,
      rowRef: "1",
      attemptId: "row-1-attempt-5",
      revision: 11,
      branch: "main",
      firstParent: b.firstParent,
      source: b.source,
    });
    assert.equal(typeof finalized.details.head, "string", finalized.text);
  } finally {
    await b.cleanup();
  }
});
