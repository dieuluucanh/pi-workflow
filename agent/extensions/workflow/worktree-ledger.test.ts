/**
 * Workflow Extension — worktree identity entry tests.
 *
 * Run with: npm test   (node --test, type-stripping — no build step)
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  WORKTREE_NODE_ENTRY,
  readWorktreeIdentity,
  writeNodeEntry,
  type WorktreeNodeIdentity,
} from "./worktree-ledger.ts";
import { WORKTREE_SCHEMA_VERSION } from "./worktree-model.ts";

function identity(
  overrides: Partial<WorktreeNodeIdentity> = {},
): WorktreeNodeIdentity {
  return {
    version: WORKTREE_SCHEMA_VERSION,
    rootId: "root-1",
    nodeId: "reviewer-abc123",
    parentNodeId: "root",
    role: "reviewer",
    title: "[wt] reviewer plan",
    task: "review the plan",
    cwd: "/work",
    sessionId: "s-reviewer",
    createdAt: 2,
    ...overrides,
  };
}

function entry(data: unknown): unknown {
  return { type: "custom", customType: WORKTREE_NODE_ENTRY, data };
}

test("writeNodeEntry appends the validated identity with the worktree type", () => {
  const writes: Array<{ customType: string; data: unknown }> = [];
  const writer = {
    appendCustomEntry(customType: string, data?: unknown): string {
      writes.push({ customType, data });
      return `entry-${writes.length}`;
    },
  };
  writeNodeEntry(writer, identity());
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.customType, WORKTREE_NODE_ENTRY);
  assert.deepEqual(writes[0]?.data, identity());
});

test("readWorktreeIdentity returns the newest valid entry", () => {
  const older = identity({ sessionId: "s-older" });
  const newer = identity({
    nodeId: "builder-def456",
    role: "builder",
    sessionId: "s-newer",
    title: "[wt] builder",
    task: "build a row",
  });
  const read = readWorktreeIdentity([entry(older), entry(newer)]);
  assert.equal(read?.ok, true);
  if (read?.ok) {
    assert.equal(read.identity.nodeId, "builder-def456");
    assert.equal(read.identity.sessionId, "s-newer");
  }
});

test("a malformed newest entry never falls back to an older identity", () => {
  const read = readWorktreeIdentity([
    entry(identity()),
    entry({ version: WORKTREE_SCHEMA_VERSION }),
  ]);
  assert.equal(read?.ok, false);
});

test("absent and legacy markers are not worktree identities", () => {
  assert.equal(readWorktreeIdentity([]), undefined);
  assert.equal(
    readWorktreeIdentity([
      { type: "custom", customType: "workflow-managed-session", data: {} },
      { type: "custom", customType: "workflow-orchestrator-child", data: {} },
    ]),
    undefined,
  );
});

test("identity validation refuses root/parent and role/prefix mismatches", () => {
  assert.equal(
    readWorktreeIdentity([entry(identity({ nodeId: "root", role: "root" }))])?.ok,
    false,
  );
  assert.equal(
    readWorktreeIdentity([
      entry(identity({ parentNodeId: undefined })),
    ])?.ok,
    false,
  );
  assert.equal(
    readWorktreeIdentity([
      entry(identity({ nodeId: "builder-abc123", role: "reviewer" })),
    ])?.ok,
    false,
  );
  assert.equal(
    readWorktreeIdentity([
      entry(identity({ title: "bad\u0000title" })),
    ])?.ok,
    false,
  );
});

test("writeNodeEntry refuses an invalid identity before writing", () => {
  const writes: unknown[] = [];
  const writer = {
    appendCustomEntry(customType: string, data?: unknown): string {
      writes.push({ customType, data });
      return "entry";
    },
  };
  assert.throws(
    () => writeNodeEntry(writer, identity({ task: "x".repeat(2_001) })),
    /invalid task/,
  );
  assert.equal(writes.length, 0);
});
