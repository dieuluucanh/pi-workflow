/**
 * Workflow Extension — session worktree model tests.
 *
 * Run with: npm test   (node --test, type-stripping — no build step)
 *
 * Pure validation, id/text bounds and the read-only tree projection. No file,
 * session or host is created.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  WORKTREE_CHILD_ROLES,
  WORKTREE_LIMITS,
  WORKTREE_MAX_DEPTH,
  WORKTREE_SCHEMA_VERSION,
  depthOf,
  isLiveStatus,
  isTerminalStatus,
  normalizeWorktreeText,
  projectWorktreeTree,
  roleLabel,
  sanitizeWorktreeId,
  statusGlyph,
  validateNodeRecord,
  type WorktreeNodeRecord,
} from "./worktree-model.ts";

function node(overrides: Partial<WorktreeNodeRecord> = {}): WorktreeNodeRecord {
  return {
    version: WORKTREE_SCHEMA_VERSION,
    rootId: "root-1",
    nodeId: "root",
    role: "root",
    title: "[wt] root",
    task: "root session",
    cwd: "/work",
    sessionId: "root-1",
    status: "running",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

test("validateNodeRecord accepts a root, a reviewer and a builder", () => {
  assert.equal(validateNodeRecord(node()).ok, true);
  assert.equal(
    validateNodeRecord(
      node({
        nodeId: "reviewer-abc123",
        role: "reviewer",
        parentNodeId: "root",
        sessionId: "s-reviewer",
      }),
    ).ok,
    true,
  );
  assert.equal(
    validateNodeRecord(
      node({
        nodeId: "builder-def456",
        role: "builder",
        parentNodeId: "root",
        sessionId: "s-builder",
      }),
    ).ok,
    true,
  );
});

test("v2 accepts planner and orchestrator; a v1 record still reads as v2", () => {
  const planner = validateNodeRecord(
    node({
      nodeId: "planner-abc123",
      role: "planner",
      parentNodeId: "root",
      sessionId: "s-planner",
    }),
  );
  assert.equal(planner.ok, true);
  if (planner.ok) assert.equal(planner.value.version, 2);

  const orchestrator = validateNodeRecord(
    node({
      nodeId: "orchestrator-abc123",
      role: "orchestrator",
      parentNodeId: "root",
      sessionId: "s-orchestrator",
    }),
  );
  assert.equal(orchestrator.ok, true);
  if (orchestrator.ok) assert.equal(orchestrator.value.version, 2);

  const v1 = validateNodeRecord({
    ...node({
      nodeId: "reviewer-abc123",
      role: "reviewer",
      parentNodeId: "root",
      sessionId: "s-reviewer",
    }),
    version: 1,
  });
  assert.equal(v1.ok, true);
  if (v1.ok) {
    assert.equal(v1.value.version, 2);
    assert.equal(v1.value.role, "reviewer");
  }

  const v1NewRole = validateNodeRecord({
    ...node({
      nodeId: "planner-abc123",
      role: "planner",
      parentNodeId: "root",
      sessionId: "s-planner",
    }),
    version: 1,
  });
  assert.equal(v1NewRole.ok, false);
});

test("refs round-trip the Director-era fields", () => {
  const result = validateNodeRecord(
    node({
      refs: {
        planHash: "abc123",
        verdict: "approved",
        questionId: "q-1",
        milestoneRef: "2",
      },
    }),
  );
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.value.refs, {
      planHash: "abc123",
      verdict: "approved",
      questionId: "q-1",
      milestoneRef: "2",
    });
  }
  assert.equal(
    validateNodeRecord(node({ refs: { verdict: "maybe" as never } })).ok,
    false,
  );
});

test("depthOf walks the chain and bounds the shipped topology", () => {
  const root = node({ createdAt: 1, updatedAt: 1 });
  const planner = node({
    nodeId: "planner-aaaaaa",
    role: "planner",
    parentNodeId: "root",
    sessionId: "s-planner",
    createdAt: 2,
    updatedAt: 2,
  });
  const reviewer = node({
    nodeId: "reviewer-bbbbbb",
    role: "reviewer",
    parentNodeId: "planner-aaaaaa",
    sessionId: "s-reviewer",
    createdAt: 3,
    updatedAt: 3,
  });
  const nodes = [root, planner, reviewer];
  assert.equal(depthOf(nodes, "root"), 0);
  assert.equal(depthOf(nodes, "planner-aaaaaa"), 1);
  assert.equal(depthOf(nodes, "reviewer-bbbbbb"), 2);
  assert.equal(WORKTREE_MAX_DEPTH, 2);
  assert.deepEqual(WORKTREE_CHILD_ROLES.root, [
    "planner",
    "orchestrator",
    "reviewer",
    "builder",
    "researcher",
  ]);
  assert.deepEqual(WORKTREE_CHILD_ROLES.planner, ["reviewer"]);
  assert.deepEqual(WORKTREE_CHILD_ROLES.orchestrator, ["builder"]);
});

test("validateNodeRecord rejects schema and identity errors", () => {
  assert.equal(
    validateNodeRecord({ ...node(), version: 3 }).ok,
    false,
  );
  assert.equal(validateNodeRecord(node({ rootId: "bad id" })).ok, false);
  assert.equal(validateNodeRecord(node({ nodeId: "builder-abc123" })).ok, false);
  assert.equal(
    validateNodeRecord(node({ parentNodeId: "root" })).ok,
    false,
  );
  assert.equal(
    validateNodeRecord(
      node({
        nodeId: "builder-abc123",
        role: "builder",
        parentNodeId: undefined,
      }),
    ).ok,
    false,
  );
  assert.equal(
    validateNodeRecord(
      node({
        nodeId: "builder-abc123",
        role: "builder",
        parentNodeId: "root",
      }),
    ).ok,
    true,
  );
  assert.equal(
    validateNodeRecord(
      node({
        nodeId: "builder-abc123",
        role: "reviewer",
        parentNodeId: "root",
      }),
    ).ok,
    false,
  );
});

test("validateNodeRecord bounds title, task, paths and activity", () => {
  assert.equal(
    validateNodeRecord(node({ title: `a${"x".repeat(WORKTREE_LIMITS.maxTitleChars)}` }))
      .ok,
    false,
  );
  assert.equal(
    validateNodeRecord(node({ task: "x".repeat(WORKTREE_LIMITS.maxTaskChars + 1) })).ok,
    false,
  );
  assert.equal(validateNodeRecord(node({ title: "bad\u0000title" })).ok, false);
  assert.equal(validateNodeRecord(node({ cwd: "relative/path" })).ok, false);
  assert.equal(validateNodeRecord(node({ sessionId: "bad id" })).ok, false);
  assert.equal(validateNodeRecord(node({ status: "done" as never })).ok, false);
  assert.equal(validateNodeRecord(node({ createdAt: Number.NaN })).ok, false);
  assert.equal(
    validateNodeRecord(
      node({
        activity: { lastAt: 1, todos: { done: 3, total: 2 } },
      }),
    ).ok,
    false,
  );
  assert.equal(
    validateNodeRecord(node({ refs: { round: 0 } })).ok,
    false,
  );
  // Recent activity is bounded and never persists control sequences.
  assert.equal(
    validateNodeRecord(node({ activity: { lastAt: 1, recent: ["read file.ts ok"] } })).ok,
    true,
  );
  assert.equal(
    validateNodeRecord(
      node({ activity: { lastAt: 1, recent: ["\u001b[31mred\u001b[0m"] } }),
    ).ok,
    false,
  );
  assert.equal(
    validateNodeRecord(
      node({
        activity: {
          lastAt: 1,
          recent: Array.from(
            { length: WORKTREE_LIMITS.maxActivityRecentLines + 1 },
            (_, index) => `line ${index}`,
          ),
        },
      }),
    ).ok,
    false,
  );
  assert.equal(
    validateNodeRecord(
      node({
        activity: {
          lastAt: 1,
          recent: ["x".repeat(WORKTREE_LIMITS.maxActivityRecentChars + 1)],
        },
      }),
    ).ok,
    false,
  );
});

test("sanitizeWorktreeId keeps the SDK-compatible alphabet and bound", () => {
  assert.equal(sanitizeWorktreeId("wt-root1-builder-abc123"), "wt-root1-builder-abc123");
  assert.equal(sanitizeWorktreeId("a"), "a");
  assert.equal(sanitizeWorktreeId(" a-b "), "a-b");
  assert.equal(sanitizeWorktreeId("a b"), undefined);
  assert.equal(sanitizeWorktreeId("-a"), undefined);
  assert.equal(sanitizeWorktreeId("a-"), undefined);
  assert.equal(sanitizeWorktreeId(""), undefined);
  assert.equal(
    sanitizeWorktreeId("a".repeat(WORKTREE_LIMITS.maxIdChars + 1)),
    undefined,
  );
});

test("normalizeWorktreeText collapses whitespace and rejects controls", () => {
  assert.equal(normalizeWorktreeText("a\nb\tc", 20), "a b c");
  assert.equal(normalizeWorktreeText("  a   b  ", 20), "a b");
  assert.equal(normalizeWorktreeText("a\u0001b", 20), undefined);
  assert.equal(normalizeWorktreeText("", 20), undefined);
  assert.equal(normalizeWorktreeText("abcdef", 3), undefined);
});

test("projectWorktreeTree orders root, children and a deeper synthetic node", () => {
  const root = node({ createdAt: 1, updatedAt: 1 });
  const reviewer = node({
    nodeId: "reviewer-aaaaaa",
    role: "reviewer",
    parentNodeId: "root",
    sessionId: "s-reviewer",
    createdAt: 2,
    updatedAt: 2,
  });
  const deeper = node({
    nodeId: "reviewer-bbbbbb",
    role: "reviewer",
    parentNodeId: "reviewer-aaaaaa",
    sessionId: "s-deeper",
    createdAt: 3,
    updatedAt: 3,
  });
  const builder = node({
    nodeId: "builder-cccccc",
    role: "builder",
    parentNodeId: "root",
    sessionId: "s-builder",
    createdAt: 4,
    updatedAt: 4,
  });
  const nodes = [builder, deeper, root, reviewer];

  const full = projectWorktreeTree(nodes);
  assert.deepEqual(
    full.rows.map((row) => [row.node.nodeId, row.depth]),
    [
      ["root", 0],
      ["reviewer-aaaaaa", 1],
      ["reviewer-bbbbbb", 2],
      ["builder-cccccc", 1],
    ],
  );
  assert.equal(full.total, 4);
  assert.equal(full.hidden, 0);
  assert.equal(full.root?.nodeId, "root");

  const leaf = projectWorktreeTree(nodes, { viewNodeId: "reviewer-bbbbbb" });
  assert.deepEqual(
    leaf.rows.map((row) => [row.node.nodeId, row.depth]),
    [
      ["root", 0],
      ["reviewer-aaaaaa", 1],
      ["reviewer-bbbbbb", 2],
    ],
  );

  const subtree = projectWorktreeTree(nodes, { viewNodeId: "reviewer-aaaaaa" });
  assert.deepEqual(
    subtree.rows.map((row) => row.node.nodeId),
    ["root", "reviewer-aaaaaa", "reviewer-bbbbbb"],
  );

  const capped = projectWorktreeTree(nodes, { maxRows: 2 });
  assert.equal(capped.rows.length, 2);
  assert.equal(capped.total, 4);
  assert.equal(capped.hidden, 2);

  const orphan = node({
    nodeId: "builder-ffffff",
    role: "builder",
    parentNodeId: "missing",
    sessionId: "s-orphan",
    createdAt: 5,
    updatedAt: 5,
  });
  assert.equal(projectWorktreeTree([...nodes, orphan]).total, 4);
});

test("status helpers expose stable glyphs and terminal/live classification", () => {
  for (const status of [
    "starting",
    "running",
    "paused",
    "reported",
    "accepted",
    "failed",
    "cancelled",
  ] as const) {
    assert.equal(statusGlyph(status).length > 0, true);
  }
  assert.equal(isTerminalStatus("accepted"), true);
  assert.equal(isTerminalStatus("failed"), true);
  assert.equal(isTerminalStatus("cancelled"), true);
  assert.equal(isTerminalStatus("reported"), false);
  assert.equal(isTerminalStatus("paused"), false);
  assert.equal(isLiveStatus("running"), true);
  assert.equal(isLiveStatus("paused"), true);
  assert.equal(isLiveStatus("reported"), true);
  assert.equal(isLiveStatus("accepted"), false);
  assert.equal(roleLabel("builder"), "builder");
});
