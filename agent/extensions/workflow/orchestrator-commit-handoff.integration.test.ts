/**
 * Regression suite for the 2026-12-05 Orchestrator commit-handoff incident.
 *
 * Two independent defects are pinned here:
 *  1. a child could create merge state (`git merge --no-commit`) and the parent
 *     had no guided, no-round way to take custody of the worktree;
 *  2. an accepted row under `ask`/`never` silently skipped the parent commit
 *     instead of asking or recording an uncommitted outcome.
 *
 * The pure cases run everywhere. The real-factory cases below exercise the
 * registered tool/runtime/accept wiring with deterministic doubles; they are
 * NOT live-provider or human evidence (see the incident document).
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  childGitHistoryHit,
  orchestratorParentMergeHit,
} from "./permissions.ts";
import { parentMutationRefusal } from "./parent-exclusion.ts";
import { decideAcceptedRowCommit } from "./commit-policy.ts";
import {
  evaluateRowAcceptance,
  type ChildTodoSummary,
} from "./orchestrator-report.ts";
import { acceptanceReviewsInputError } from "./orchestrator-tool-runtime.ts";
import { normalizeAcceptanceReviews } from "./orchestrator-run.ts";

test("child git gate blocks merge and the other index/history writers", () => {
  const blocked = [
    "git merge --no-ff --no-commit dev",
    "git -C . merge --no-commit dev",
    "env git merge dev",
    "git rebase dev",
    "git cherry-pick abc123",
    "git revert abc123",
    "git am patch.mbox",
    "git update-ref refs/heads/x abc",
    "git update-index --add src/a.ts",
    "git filter-branch --all",
    "git replace abc def",
    "git apply --index patch.diff",
    "git apply --cached patch.diff",
    "git symbolic-ref HEAD refs/heads/x",
    "git branch -f feature abc",
    "git tag -f v1 abc",
  ];
  for (const command of blocked) {
    assert.ok(childGitHistoryHit(command), `${command} must be refused`);
  }
});

test("child git gate keeps provably read-only forms and worktree edits", () => {
  const allowed = [
    "git status",
    "git merge-base HEAD dev",
    "git log --oneline -5",
    "git apply patch.diff",
    "git symbolic-ref HEAD",
    "git branch",
    "git branch -a",
    "git tag",
    "git tag -l",
    "git stash list",
  ];
  for (const command of allowed) {
    assert.equal(childGitHistoryHit(command), null, `${command} must stay allowed`);
  }
});

test("parent Orchestrator merge is refused; merge-base is not a merge", () => {
  assert.equal(orchestratorParentMergeHit("git merge --no-ff --no-commit dev"), "merge");
  assert.equal(orchestratorParentMergeHit("git -C repo merge --continue"), "merge");
  assert.equal(orchestratorParentMergeHit("git merge --abort"), "merge");
  assert.equal(orchestratorParentMergeHit("git merge-base HEAD dev"), null);
  assert.equal(orchestratorParentMergeHit("git status"), null);
});

test("a report-ready child still blocks parent mutations", () => {
  const decision = parentMutationRefusal({
    parent: true,
    hasRun: true,
    childPhase: "reported",
    toolName: "write",
  });
  assert.equal(decision.refuse, true);
});

test("accepted-row commit: allow commits, ask asks, never advances", () => {
  assert.deepEqual(
    decideAcceptedRowCommit({ policy: "allow", hasUI: false }),
    { action: "commit" },
  );
  assert.deepEqual(
    decideAcceptedRowCommit({ policy: "ask", hasUI: true }),
    { action: "ask" },
  );
  assert.deepEqual(
    decideAcceptedRowCommit({ policy: "ask", hasUI: false }),
    { action: "skip", skipReason: "no_ui" },
  );
  assert.deepEqual(
    decideAcceptedRowCommit({ policy: "never", hasUI: true }),
    { action: "skip", skipReason: "policy_never" },
  );
  assert.deepEqual(
    decideAcceptedRowCommit({ policy: "allow", hasUI: true, rowPolicy: "never" }),
    { action: "skip", skipReason: "row_policy_never" },
  );
});

test("accepted-row commit refuses an active merge or unmerged index before staging", () => {
  assert.deepEqual(
    decideAcceptedRowCommit({
      policy: "allow",
      hasUI: true,
      mergeInProgress: true,
    }),
    { action: "skip", skipReason: "merge_in_progress" },
  );
  assert.deepEqual(
    decideAcceptedRowCommit({
      policy: "allow",
      hasUI: true,
      unmergedIndex: true,
    }),
    { action: "skip", skipReason: "unmerged_index" },
  );
});

function todos(overrides: Partial<ChildTodoSummary> = {}): ChildTodoSummary {
  return {
    total: 2,
    completed: 1,
    cancelled: 0,
    open: 0,
    cancelledItems: [],
    openItems: [],
    ...overrides,
  };
}

test("an optional cancelled step blocks until reviewed as a diagnostic", () => {
  const evidence = {
    baseline: { kind: "git" as const, root: "/repo", head: "abc" },
    changedPaths: ["src/a.ts"],
    commands: [],
    mutations: [],
    skipped: [],
    coverage: {
      complete: true,
      truncated: false,
      reasons: [],
    } as never,
  };
  const base = {
    outcome: "settled" as const,
    todoList: todos({
      cancelled: 1,
      cancelledItems: [{ step: 5, text: "Optional regression" }],
    }),
    checklist: [],
    evidence,
    policyRefusals: [],
  };
  const unreviewed = evaluateRowAcceptance({
    ...base,
    todos: base.todoList,
  });
  assert.equal(unreviewed.status, "not_evaluated");
  assert.ok(unreviewed.reasons.some((reason) => /cancelled/.test(reason)));

  const reviewed = evaluateRowAcceptance({
    ...base,
    todos: base.todoList,
    reviewedDiagnostics: ["todo:5"],
  });
  assert.equal(reviewed.status, "review_required");
});

test("a diagnostic review must be an exact, bounded id", () => {
  assert.equal(
    acceptanceReviewsInputError([{ diagnosticId: "todo:5", rationale: "optional" }]),
    undefined,
  );
  assert.match(
    acceptanceReviewsInputError([{ diagnosticId: "", rationale: "x" }]) ?? "",
    /non-empty/,
  );
  assert.match(
    acceptanceReviewsInputError([
      { diagnosticId: "todo:5", itemId: "A", rationale: "x" },
    ]) ?? "",
    /exactly one/,
  );
  assert.deepEqual(
    normalizeAcceptanceReviews([{ diagnosticId: "command:2", rationale: "probe" }]),
    [{ itemId: "", diagnosticId: "command:2", rationale: "probe" }],
  );
});

// ── Real-factory gate cases (deterministic doubles, not live evidence) ──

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

function git(cwd: string, args: string[]): string {
  const res = execFileSync("git", args, { cwd, encoding: "utf8" });
  return String(res ?? "").trim();
}

async function bootOrchestratorParent(
  commitPolicy: "allow" | "ask" | "never",
): Promise<{
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  cwd: string;
  cleanup(): Promise<void>;
}> {
  const { root, cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    `${JSON.stringify({ workflow: { commitPolicy: { mode: commitPolicy } } }, null, 2)}\n`,
    "utf8",
  );
  git(cwd, ["init", "-q"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  git(cwd, ["add", "seed.txt"]);
  git(cwd, ["commit", "-qm", "seed"]);
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: gate") });
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: true, branch: [] });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  return {
    pi,
    ctx: made.ctx,
    cwd,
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

test("parent shell merge is refused under allow/ask/never with no merge state", async () => {
  for (const policy of ["never", "ask", "allow"] as const) {
    const b = await bootOrchestratorParent(policy);
    try {
      const head = git(b.cwd, ["rev-parse", "HEAD"]);
      const results = await b.pi.emit(
        "tool_call",
        { toolName: "bash", input: { command: "git merge --no-ff --no-commit HEAD" } },
        b.ctx,
      );
      assert.equal(
        results.some(
          (entry: any) =>
            entry?.block === true &&
            String(entry.reason ?? "").includes("orchestrator_git_handoff"),
        ),
        true,
        `policy ${policy}: the merge must be refused with handoff guidance`,
      );
      assert.equal(git(b.cwd, ["rev-parse", "HEAD"]), head);
      assert.throws(() => git(b.cwd, ["rev-parse", "--verify", "MERGE_HEAD"]));
    } finally {
      await b.cleanup();
    }
  }
});

test("a carried policy-refusal cancellation is external, not fresh in-scope work", () => {
  const evidence = {
    baseline: { kind: "git" as const, root: "/repo", head: "abc" },
    changedPaths: ["src/a.ts"],
    commands: [],
    mutations: [],
    skipped: [],
    coverage: { complete: true, truncated: false, reasons: [] } as never,
  };
  const todos = {
    total: 2,
    completed: 1,
    cancelled: 1,
    open: 0,
    cancelledItems: [{ step: 3, text: "Stage the merge" }],
    openItems: [],
  };
  const withoutFact = evaluateRowAcceptance({
    outcome: "settled",
    todos,
    checklist: [],
    evidence,
  });
  assert.equal(withoutFact.status, "not_evaluated");

  const withFact = evaluateRowAcceptance({
    outcome: "settled",
    todos,
    checklist: [],
    evidence,
    priorPolicyFacts: [
      {
        attemptId: "a1",
        refusals: ["Commit policy is 'never': blocked"],
        cancelled: [{ step: 3, text: "Stage the merge" }],
      },
    ],
  });
  assert.equal(withFact.status, "review_required");
  assert.ok(withFact.diagnostics.some((line) => /external-policy/.test(line)));

  // A different cancellation is not covered by the prior fact.
  const mismatch = evaluateRowAcceptance({
    outcome: "settled",
    todos: {
      ...todos,
      cancelledItems: [{ step: 3, text: "Write the docs" }],
    },
    checklist: [],
    evidence,
    priorPolicyFacts: [
      {
        attemptId: "a1",
        refusals: ["Commit policy is 'never': blocked"],
        cancelled: [{ step: 3, text: "Stage the merge" }],
      },
    ],
  });
  assert.equal(mismatch.status, "not_evaluated");
});
