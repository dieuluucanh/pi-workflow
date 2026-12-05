import assert from "node:assert/strict";
import test from "node:test";

import {
  EXCLUSIVE_CHILD_PHASES,
  PARENT_CUSTODY_REFUSAL,
  custodyScope,
  createParentCustodyFence,
  PARENT_MUTATION_REFUSAL,
  parentMutationRefusal,
  shellCommandMayMutate,
} from "./parent-exclusion.ts";

const LIVE = { parent: true, hasRun: true } as const;

test("exclusion: a managed child is exempt and no run means no exclusion", () => {
  assert.deepEqual(
    parentMutationRefusal({
      parent: false,
      hasRun: true,
      childPhase: "running",
      toolName: "edit",
    }),
    { refuse: false },
  );
  assert.deepEqual(
    parentMutationRefusal({
      parent: true,
      hasRun: false,
      childPhase: "running",
      toolName: "edit",
    }),
    { refuse: false },
  );
});

test("exclusion: a live child refuses parent file and shell mutations", () => {
  for (const childPhase of EXCLUSIVE_CHILD_PHASES) {
    for (const toolName of ["edit", "write", "powershell"]) {
      const decision = parentMutationRefusal({
        ...LIVE,
        childPhase,
        toolName,
      });
      assert.equal(decision.refuse, true, `${toolName}/${childPhase}`);
      if (decision.refuse) assert.equal(decision.reason, PARENT_MUTATION_REFUSAL);
    }
    const bash = parentMutationRefusal({
      ...LIVE,
      childPhase,
      toolName: "bash",
      command: "echo hi > out.txt",
    });
    assert.equal(bash.refuse, true, `bash/${childPhase}`);
  }
});

test("exclusion: read-only commands and reads stay allowed", () => {
  for (const childPhase of EXCLUSIVE_CHILD_PHASES) {
    for (const toolName of ["read", "grep", "find", "ls", "workflow_todo"]) {
      assert.deepEqual(
        parentMutationRefusal({ ...LIVE, childPhase, toolName }),
        { refuse: false },
        `${toolName}/${childPhase}`,
      );
    }
    for (const command of ["git status --short", "ls agent", "rg TODO index.ts"]) {
      assert.deepEqual(
        parentMutationRefusal({ ...LIVE, childPhase, toolName: "bash", command }),
        { refuse: false },
        `${command}/${childPhase}`,
      );
    }
  }
});

test("exclusion: a paused, idle or disposed child releases the parent", () => {
  for (const childPhase of ["idle", "paused", "disposed"] as const) {
    assert.deepEqual(
      parentMutationRefusal({ ...LIVE, childPhase, toolName: "write" }),
      { refuse: false },
      childPhase,
    );
  }
  assert.deepEqual(
    parentMutationRefusal({ parent: true, hasRun: true, toolName: "edit" }),
    { refuse: false },
    "no child at all",
  );
});

test("exclusion: uncertain shell commands are refused, including git commits", () => {
  for (const command of [
    "git commit -m 'x'",
    "git add .",
    "npm run build",
    "some-unknown-binary --flag",
    "cp a b",
    "",
  ]) {
    assert.equal(shellCommandMayMutate(command), true, command || "(empty)");
  }
  assert.equal(parentMutationRefusal({ ...LIVE, childPhase: "running", toolName: "bash" }).refuse, true);
});

test("exclusion: a report-ready (reported) warm child still owns the worktree", () => {
  assert.equal(
    parentMutationRefusal({ ...LIVE, childPhase: "reported", toolName: "edit" })
      .refuse,
    true,
    "a retained warm child must be released before the parent edits",
  );
  assert.equal(
    parentMutationRefusal({ ...LIVE, childPhase: "reported", toolName: "bash" })
      .refuse,
    true,
  );
  // Read-only work stays available while the report is warm.
  assert.deepEqual(
    parentMutationRefusal({ ...LIVE, childPhase: "reported", toolName: "read" }),
    { refuse: false },
  );
});

test("custody fence: overlapping reservations are refused and released exactly", () => {
  const fence = createParentCustodyFence(() => 7);
  const first = fence.reserve({ toolCallId: "a", toolName: "bash", scope: "C:/Repo" });
  assert.equal(first.ok, true);
  assert.equal(fence.held("c:/repo/"), true);
  const second = fence.reserve({ toolCallId: "b", toolName: "edit", scope: "c:/repo" });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.reason, PARENT_CUSTODY_REFUSAL);
  // A different worktree is independent.
  const other = fence.reserve({ toolCallId: "c", toolName: "edit", scope: "D:/Other" });
  assert.equal(other.ok, true);
  fence.release("a");
  assert.equal(fence.held("C:/Repo"), false);
  assert.equal(fence.held("D:/Other"), true);
  fence.release("c");
  assert.equal(fence.held(), false);
  assert.deepEqual(fence.reservations(), []);
});

test("custody fence: an ambiguous target reserves the whole session", () => {
  const fence = createParentCustodyFence();
  const wildcard = fence.reserve({ toolCallId: "w", toolName: "bash" });
  assert.equal(wildcard.ok, true);
  assert.equal(fence.held("C:/anything"), true);
  assert.equal(
    fence.reserve({ toolCallId: "x", toolName: "edit", scope: "C:/repo" }).ok,
    false,
  );
  fence.release("w");
  assert.equal(fence.held("C:/anything"), false);
});

test("custody fence: invalidate drops reservations and refuses a stale generation", () => {
  const fence = createParentCustodyFence();
  const gen = fence.generation();
  assert.equal(fence.reserve({ toolCallId: "a", toolName: "bash" }).ok, true);
  fence.invalidate();
  assert.equal(fence.generation(), gen + 1);
  assert.deepEqual(fence.reservations(), []);
  assert.equal(
    fence.reserve({ toolCallId: "a", toolName: "bash", generation: gen }).ok,
    false,
    "a late reservation from the old generation is refused",
  );
  assert.equal(
    fence.reserve({ toolCallId: "b", toolName: "bash", generation: gen + 1 }).ok,
    true,
  );
});

test("custodyScope normalizes separators, trailing slashes and case", () => {
  assert.equal(custodyScope("C:\\Repo\\"), "c:/repo");
  assert.equal(custodyScope(""), "*");
  assert.equal(custodyScope(undefined), "*");
});
