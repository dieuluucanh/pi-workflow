/**
 * Workflow Extension — `/worktree` command parser/help/completion tests.
 *
 * Run with: npm test   (node --test, type-stripping — no build step)
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  disabledWorktreeNotice,
  formatWorktreeHelp,
  parseWorktreeInvocation,
  worktreeCompletionItems,
} from "./worktree-command.ts";

test("defaults to status and parses the three read-only verbs", () => {
  assert.deepEqual(parseWorktreeInvocation(""), { ok: true, value: { verb: "status" } });
  assert.deepEqual(parseWorktreeInvocation("status"), {
    ok: true,
    value: { verb: "status" },
  });
  assert.deepEqual(parseWorktreeInvocation("tree"), {
    ok: true,
    value: { verb: "tree" },
  });
  assert.deepEqual(parseWorktreeInvocation("show reviewer-abc123"), {
    ok: true,
    value: { verb: "show", nodeId: "reviewer-abc123" },
  });
  assert.deepEqual(parseWorktreeInvocation("help"), {
    ok: true,
    value: { verb: "help" },
  });
  assert.deepEqual(parseWorktreeInvocation("--help"), {
    ok: true,
    value: { verb: "help" },
  });
});

test("refuses missing/extra/bad arguments and unknown verbs", () => {
  for (const args of ["show", "show a b", "show bad id", "bogus", "tree extra"]) {
    const parsed = parseWorktreeInvocation(args);
    assert.equal(parsed.ok, false, args);
  }
});

test("help names the verbs, the opt-in gate and the read-only rule", () => {
  const help = formatWorktreeHelp();
  assert.match(help, /\/worktree tree/);
  assert.match(help, /workflow\.worktree\.enabled=true/);
  assert.match(help, /read-only/);
});

test("the disabled notice names the exact setting", () => {
  const notice = disabledWorktreeNotice();
  assert.match(notice, /Session worktree is disabled/);
  assert.match(notice, /workflow\.worktree\.enabled=true/);
});

test("completions offer verbs first and node ids after show", () => {
  assert.deepEqual(
    worktreeCompletionItems("").map((item) => item.value),
    ["status", "tree", "show", "help"],
  );
  assert.deepEqual(
    worktreeCompletionItems("tr").map((item) => item.value),
    ["tree"],
  );
  assert.deepEqual(
    worktreeCompletionItems("show rev", [
      "root",
      "reviewer-abc123",
      "builder-def456",
    ]).map((item) => item.value),
    ["show reviewer-abc123"],
  );
  assert.deepEqual(worktreeCompletionItems("tree "), []);
});
