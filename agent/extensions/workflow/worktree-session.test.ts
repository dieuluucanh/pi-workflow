/**
 * Workflow Extension — prepare/finalize/release a durable worktree child.
 *
 * Run with: npm test   (node --test, type-stripping — no build step)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { fakeSdk } from "./test-support.ts";
import { createInProcessChildSession } from "./in-process-child.ts";
import {
  prepareWorktreeNode,
  recordWorktreeActivity,
  setWorktreeNodeStatus,
  updateWorktreeNode,
} from "./worktree-session.ts";
import { listNodes, readNode, worktreeStorePaths } from "./worktree-store.ts";
import { WORKTREE_NODE_ENTRY } from "./worktree-ledger.ts";

interface Layout {
  root: string;
  agentDir: string;
  cwd: string;
}

function layout(): Layout {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktree-session-"));
  return {
    root,
    agentDir: path.join(root, "agent"),
    cwd: path.join(root, "project"),
  };
}

test("prepare writes the root and starting child, then finalizes the session", () => {
  const tmp = layout();
  try {
    fs.mkdirSync(tmp.cwd, { recursive: true });
    const rootSessionFile = path.join(tmp.root, "root.jsonl");
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-1",
      cwd: tmp.cwd,
      role: "reviewer",
      title: "Review plan",
      task: "Review the plan",
      refs: { planPath: path.join(tmp.root, "plan.md") },
      rootSessionFile,
      parentSessionFile: rootSessionFile,
    });
    assert.equal(prepared.node.status, "starting");
    assert.equal(prepared.node.role, "reviewer");
    assert.equal(prepared.node.parentNodeId, "root");

    const stored = listNodes(tmp.agentDir, "root-1");
    assert.equal(stored.length, 2);
    const rootNode = stored.find((node) => node.nodeId === "root");
    assert.equal(rootNode?.sessionFile, rootSessionFile);
    assert.equal(
      stored.find((node) => node.nodeId === prepared.node.nodeId)?.status,
      "starting",
    );

    const { sdk, capture } = fakeSdk({});
    const manager = prepared.sessionManager(sdk, prepared.node.sessionId);
    assert.equal(typeof manager.getSessionFile, "function");
    const paths = worktreeStorePaths(tmp.agentDir, "root-1");
    assert.equal(capture.sessionManagerCreates.length, 1);
    assert.equal(
      capture.sessionManagerCreates[0]?.sessionDir,
      paths.sessionsDir,
    );
    assert.equal(
      capture.sessionManagerCreates[0]?.id,
      prepared.node.sessionId,
    );
    assert.equal(
      capture.sessionManagerCreates[0]?.parentSession,
      rootSessionFile,
    );
    assert.equal(capture.sessionInfo[0], "Review plan");
    assert.equal(capture.customEntries[0]?.customType, WORKTREE_NODE_ENTRY);
    const identity = capture.customEntries[0]?.data as {
      nodeId?: string;
      parentNodeId?: string;
      role?: string;
    };
    assert.equal(identity.nodeId, prepared.node.nodeId);
    assert.equal(identity.parentNodeId, "root");
    assert.equal(identity.role, "reviewer");

    const running = prepared.finalize();
    assert.equal(running.status, "running");
    assert.equal(running.sessionFile, capture.sessionFile);
    assert.equal(
      readNode(tmp.agentDir, "root-1", prepared.node.nodeId)?.sessionFile,
      capture.sessionFile,
    );

    prepared.release("accepted");
    prepared.release("cancelled");
    assert.equal(
      readNode(tmp.agentDir, "root-1", prepared.node.nodeId)?.status,
      "accepted",
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("a --no-session root omits sessionFile and disabled throws", () => {
  const tmp = layout();
  try {
    fs.mkdirSync(tmp.cwd, { recursive: true });
    prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-2",
      cwd: tmp.cwd,
      role: "builder",
      title: "Build row",
      task: "Build row 1",
    });
    const rootNode = listNodes(tmp.agentDir, "root-2").find(
      (node) => node.nodeId === "root",
    );
    assert.equal(rootNode?.sessionFile, undefined);

    assert.throws(
      () =>
        prepareWorktreeNode({
          enabled: false,
          agentDir: tmp.agentDir,
          rootId: "root-3",
          cwd: tmp.cwd,
          role: "builder",
          title: "Build row",
          task: "Build row 1",
        }),
      /worktree sessions are disabled/,
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("updateWorktreeNode mirrors activity and pause, and terminal is first-wins", () => {
  const tmp = layout();
  try {
    fs.mkdirSync(tmp.cwd, { recursive: true });
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-1",
      cwd: tmp.cwd,
      role: "builder",
      title: "Build row",
      task: "Build row 1",
    });
    prepared.finalize();
    const activity = updateWorktreeNode({
      agentDir: tmp.agentDir,
      rootId: "root-1",
      nodeId: prepared.node.nodeId,
      patch: { activity: { tool: "bash", lastAt: 0 } },
      now: 50,
    });
    assert.equal(activity?.activity?.tool, "bash");
    assert.equal(activity?.activity?.lastAt, 50);

    const paused = setWorktreeNodeStatus({
      agentDir: tmp.agentDir,
      rootId: "root-1",
      nodeId: prepared.node.nodeId,
      status: "paused",
      now: 60,
    });
    assert.equal(paused?.status, "paused");
    const running = setWorktreeNodeStatus({
      agentDir: tmp.agentDir,
      rootId: "root-1",
      nodeId: prepared.node.nodeId,
      status: "running",
      now: 70,
    });
    assert.equal(running?.status, "running");

    recordWorktreeActivity({
      agentDir: tmp.agentDir,
      rootId: "root-1",
      nodeId: prepared.node.nodeId,
      tool: "edit",
      now: 80,
    });
    assert.equal(
      readNode(tmp.agentDir, "root-1", prepared.node.nodeId)?.activity?.tool,
      "edit",
    );

    prepared.release("accepted");
    const afterRelease = setWorktreeNodeStatus({
      agentDir: tmp.agentDir,
      rootId: "root-1",
      nodeId: prepared.node.nodeId,
      status: "paused",
      now: 90,
    });
    assert.equal(afterRelease?.status, "accepted");

    const failed = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-1",
      cwd: tmp.cwd,
      role: "builder",
      title: "Build row 2",
      task: "Build row 2",
    });
    failed.release("failed");
    assert.equal(
      readNode(tmp.agentDir, "root-1", failed.node.nodeId)?.status,
      "failed",
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("builder node: the prepared manager creates a persisted child and finalize/release update one node", async () => {
  const tmp = layout();
  try {
    fs.mkdirSync(tmp.cwd, { recursive: true });
    const rootSessionFile = path.join(tmp.root, "root.jsonl");
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-builder-1",
      cwd: tmp.cwd,
      role: "builder",
      title: "[wt] builder row-1",
      task: "Build row 1",
      refs: { runId: "run-1", rowRef: "1", attemptId: "attempt-1" },
      rootSessionFile,
      parentSessionFile: rootSessionFile,
    });
    const { sdk, capture } = fakeSdk({});
    const created = await createInProcessChildSession({
      cwd: tmp.cwd,
      agentDir: tmp.agentDir,
      modelRef: { provider: "p", id: "m" },
      findModel: () => ({ provider: "p", id: "m" }),
      inMemorySettings: true,
      sessionManager: prepared.sessionManager,
      sessionId: prepared.node.sessionId,
      loadSdk: async () => sdk,
    });
    assert.equal(created.ok, true, created.error);
    assert.equal(created.session?.sessionFile, capture.sessionFile);
    prepared.finalize(created.session?.sessionFile);
    prepared.release("accepted");
    prepared.release("cancelled");
    const node = readNode(tmp.agentDir, "root-builder-1", prepared.node.nodeId);
    assert.equal(node?.status, "accepted");
    assert.equal(node?.sessionFile, capture.sessionFile);
    assert.equal(node?.parentNodeId, "root");
    assert.equal(node?.role, "builder");
    assert.equal(node?.refs?.runId, "run-1");
    assert.equal(
      readNode(tmp.agentDir, "root-builder-1", "root")?.sessionFile,
      rootSessionFile,
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});
