/**
 * Workflow Extension — session-worktree store tests.
 *
 * Run with: npm test   (node --test, type-stripping — no build step)
 *
 * Temp directories only: no live agent dir, settings or session is touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  ensureWorktreeRoot,
  findNodeBySessionId,
  listNodes,
  readNode,
  readWorktreeRootMeta,
  worktreeStorePaths,
  writeNode,
  writeWorktreeRootNode,
} from "./worktree-store.ts";
import {
  WORKTREE_SCHEMA_VERSION,
  type WorktreeNodeRecord,
} from "./worktree-model.ts";

interface Layout {
  root: string;
  agentDir: string;
  cwd: string;
}

function layout(): Layout {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktree-store-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd, { recursive: true });
  return { root, agentDir, cwd };
}

function child(
  cwd: string,
  overrides: Partial<WorktreeNodeRecord> = {},
): WorktreeNodeRecord {
  return {
    version: WORKTREE_SCHEMA_VERSION,
    rootId: "root-1",
    nodeId: "builder-abc123",
    parentNodeId: "root",
    role: "builder",
    title: "[wt] builder",
    task: "build one row",
    cwd,
    sessionId: "s-builder",
    status: "running",
    createdAt: 2,
    updatedAt: 2,
    ...overrides,
  };
}

test("ensureWorktreeRoot writes root.json and nodes/root.json", () => {
  const tmp = layout();
  try {
    const rootSessionFile = path.join(tmp.root, "root-session.jsonl");
    const { paths, root } = ensureWorktreeRoot({
      agentDir: tmp.agentDir,
      rootId: "root-1",
      cwd: tmp.cwd,
      rootTitle: "planner",
      rootSessionFile,
    });
    assert.equal(root.role, "root");
    assert.equal(root.nodeId, "root");
    assert.equal(root.sessionId, "root-1");
    assert.equal(root.title, "planner");
    assert.equal(root.sessionFile, rootSessionFile);
    assert.equal(root.status, "running");
    assert.equal(fs.existsSync(paths.rootFile), true);
    assert.equal(fs.existsSync(paths.rootNodeFile), true);
    assert.equal(fs.existsSync(paths.sessionsDir), true);

    const meta = readWorktreeRootMeta(tmp.agentDir, "root-1");
    assert.equal(meta?.rootId, "root-1");
    assert.equal(meta?.rootNodeId, "root");
    assert.equal(meta?.cwd, tmp.cwd);

    const listed = listNodes(tmp.agentDir, "root-1");
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.nodeId, "root");
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("a --no-session root omits sessionFile", () => {
  const tmp = layout();
  try {
    const { root } = ensureWorktreeRoot({
      agentDir: tmp.agentDir,
      rootId: "root-2",
      cwd: tmp.cwd,
    });
    assert.equal(root.sessionFile, undefined);
    assert.equal(JSON.stringify(listNodes(tmp.agentDir, "root-2")[0]).includes("sessionFile"), false);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("ensureWorktreeRoot is idempotent and keeps the first createdAt", () => {
  const tmp = layout();
  try {
    const first = ensureWorktreeRoot({
      agentDir: tmp.agentDir,
      rootId: "root-1",
      cwd: tmp.cwd,
      now: 100,
    });
    const second = ensureWorktreeRoot({
      agentDir: tmp.agentDir,
      rootId: "root-1",
      cwd: tmp.cwd,
      now: 200,
    });
    assert.equal(second.root.createdAt, first.root.createdAt);
    assert.equal(listNodes(tmp.agentDir, "root-1").length, 1);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("writeNode/readNode round-trips and findNodeBySessionId is unique", () => {
  const tmp = layout();
  try {
    ensureWorktreeRoot({ agentDir: tmp.agentDir, rootId: "root-1", cwd: tmp.cwd });
    const node = child(tmp.cwd, {
      failure: { kind: "provider", reason: "quota exhausted", at: 9 },
    });
    writeNode(tmp.agentDir, "root-1", node);
    const restored = readNode(tmp.agentDir, "root-1", node.nodeId);
    assert.deepEqual(restored, node);
    assert.deepEqual(restored?.failure, {
      kind: "provider",
      reason: "quota exhausted",
      at: 9,
    });
    assert.deepEqual(
      findNodeBySessionId(tmp.agentDir, "root-1", node.sessionId),
      node,
    );
    assert.equal(listNodes(tmp.agentDir, "root-1").length, 2);

    assert.throws(
      () =>
        writeNode(
          tmp.agentDir,
          "root-1",
          child(tmp.cwd, { nodeId: "builder-def456" }),
        ),
      /already owned by node builder-abc123/,
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("missing stores are empty; corrupt node files are skipped by listNodes", () => {
  const tmp = layout();
  try {
    assert.deepEqual(listNodes(tmp.agentDir, "root-1"), []);
    assert.equal(readNode(tmp.agentDir, "root-1", "root"), undefined);
    assert.equal(readWorktreeRootMeta(tmp.agentDir, "root-1"), undefined);

    ensureWorktreeRoot({ agentDir: tmp.agentDir, rootId: "root-1", cwd: tmp.cwd });
    const paths = worktreeStorePaths(tmp.agentDir, "root-1");
    fs.writeFileSync(
      path.join(paths.nodesDir, "builder-bad.json"),
      JSON.stringify({ version: 1, nodeId: "builder-bad" }),
      "utf8",
    );
    assert.equal(listNodes(tmp.agentDir, "root-1").length, 1);
    assert.throws(
      () => readNode(tmp.agentDir, "root-1", "builder-bad"),
      /invalid worktree node/,
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("writeWorktreeRootNode updates the root title and activity", () => {
  const tmp = layout();
  try {
    const { root } = ensureWorktreeRoot({
      agentDir: tmp.agentDir,
      rootId: "root-1",
      cwd: tmp.cwd,
    });
    writeWorktreeRootNode(tmp.agentDir, "root-1", {
      ...root,
      title: "[wt] director roadmap",
      activity: {
        step: "milestone 1/3",
        todos: { done: 1, total: 3 },
        lastAt: 50,
      },
      updatedAt: 50,
    });
    const updated = readNode(tmp.agentDir, "root-1", "root");
    assert.equal(updated?.title, "[wt] director roadmap");
    assert.equal(updated?.activity?.step, "milestone 1/3");
    assert.equal(updated?.activity?.todos?.done, 1);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("a child whose parent is another child is stored and listed", () => {
  const tmp = layout();
  try {
    ensureWorktreeRoot({ agentDir: tmp.agentDir, rootId: "root-1", cwd: tmp.cwd });
    const planner = child(tmp.cwd, {
      nodeId: "planner-abc123",
      role: "planner",
      parentNodeId: "root",
      sessionId: "s-planner",
      title: "[wt] planner",
      task: "plan milestone 1",
    });
    writeNode(tmp.agentDir, "root-1", planner);
    const reviewer = child(tmp.cwd, {
      nodeId: "reviewer-abc123",
      role: "reviewer",
      parentNodeId: "planner-abc123",
      sessionId: "s-reviewer",
      title: "[wt] reviewer",
      task: "review plan 1",
      refs: { planHash: "h1", verdict: "approved", milestoneRef: "1" },
    });
    writeNode(tmp.agentDir, "root-1", reviewer);
    const nodes = listNodes(tmp.agentDir, "root-1");
    assert.equal(nodes.length, 3);
    assert.equal(
      nodes.find((node) => node.nodeId === "reviewer-abc123")?.parentNodeId,
      "planner-abc123",
    );
    assert.equal(
      nodes.find((node) => node.nodeId === "reviewer-abc123")?.refs?.verdict,
      "approved",
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("a complete v1 node record still reads and normalizes to v2", () => {
  const tmp = layout();
  try {
    ensureWorktreeRoot({ agentDir: tmp.agentDir, rootId: "root-1", cwd: tmp.cwd });
    const v1 = {
      ...child(tmp.cwd, {
        nodeId: "reviewer-abc123",
        role: "reviewer",
        parentNodeId: "root",
        sessionId: "s-reviewer",
      }),
      version: 1,
    };
    writeNode(tmp.agentDir, "root-1", v1 as never);
    const read = readNode(tmp.agentDir, "root-1", "reviewer-abc123");
    assert.equal(read?.version, 2);
    assert.equal(read?.role, "reviewer");
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("a later write atomically replaces the same node", () => {
  const tmp = layout();
  try {
    ensureWorktreeRoot({ agentDir: tmp.agentDir, rootId: "root-1", cwd: tmp.cwd });
    writeNode(tmp.agentDir, "root-1", child(tmp.cwd, { status: "reported" }));
    assert.equal(readNode(tmp.agentDir, "root-1", "builder-abc123")?.status, "reported");
    writeNode(tmp.agentDir, "root-1", child(tmp.cwd, { status: "accepted" }));
    assert.equal(readNode(tmp.agentDir, "root-1", "builder-abc123")?.status, "accepted");
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("invalid ids and traversal are refused", () => {
  const tmp = layout();
  try {
    assert.throws(() => worktreeStorePaths(tmp.agentDir, "../evil"), /invalid worktree root id/);
    assert.throws(() => readNode(tmp.agentDir, "root-1", "../evil"), /invalid worktree node id/);
    ensureWorktreeRoot({ agentDir: tmp.agentDir, rootId: "root-1", cwd: tmp.cwd });
    assert.throws(
      () => writeNode(tmp.agentDir, "root-1", child(tmp.cwd, { title: "bad\u0000title" })),
      /invalid title/,
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});
