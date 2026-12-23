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
  advanceWorktreeAttempt,
  prepareChildSession,
  prepareResumedChildSession,
  prepareWorktreeNode,
  recordWorktreeActivity,
  setWorktreeNodeStatus,
  updateWorktreeNode,
  WorktreeResumeError,
} from "./worktree-session.ts";
import { listNodes, readNode, writeNode, worktreeStorePaths } from "./worktree-store.ts";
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

test("recursive prepare: planner->reviewer and orchestrator->builder chains", () => {
  const tmp = layout();
  try {
    fs.mkdirSync(tmp.cwd, { recursive: true });
    const rootSessionFile = path.join(tmp.root, "root.jsonl");
    const planner = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-rec",
      cwd: tmp.cwd,
      role: "planner",
      title: "[wt] planner 1",
      task: "plan milestone 1",
      refs: { milestoneRef: "1" },
      rootSessionFile,
      parentSessionFile: rootSessionFile,
    });
    const plannerSession = path.join(tmp.root, "planner.jsonl");
    planner.finalize(plannerSession);
    const reviewer = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-rec",
      cwd: tmp.cwd,
      role: "reviewer",
      parentNodeId: planner.node.nodeId,
      title: "[wt] reviewer plan 1",
      task: "review plan 1",
      parentSessionFile: plannerSession,
    });
    assert.equal(reviewer.node.parentNodeId, planner.node.nodeId);
    assert.equal(reviewer.node.role, "reviewer");

    const orchestrator = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-rec",
      cwd: tmp.cwd,
      role: "orchestrator",
      title: "[wt] orchestrator 1",
      task: "execute plan 1",
      refs: { milestoneRef: "1" },
      rootSessionFile,
      parentSessionFile: rootSessionFile,
    });
    const orchestratorSession = path.join(tmp.root, "orchestrator.jsonl");
    orchestrator.finalize(orchestratorSession);
    const builder = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-rec",
      cwd: tmp.cwd,
      role: "builder",
      parentNodeId: orchestrator.node.nodeId,
      title: "[wt] builder 1",
      task: "build row 1",
      parentSessionFile: orchestratorSession,
    });
    assert.equal(builder.node.parentNodeId, orchestrator.node.nodeId);

    const { sdk, capture } = fakeSdk({});
    const manager = builder.sessionManager(sdk, builder.node.sessionId);
    assert.equal(typeof manager.getSessionFile, "function");
    const identity = capture.customEntries[0]?.data as {
      parentNodeId?: string;
      role?: string;
    };
    assert.equal(identity.parentNodeId, orchestrator.node.nodeId);
    assert.equal(identity.role, "builder");

    const nodes = listNodes(tmp.agentDir, "root-rec");
    assert.equal(nodes.length, 5);
    assert.equal(
      nodes.find((n) => n.nodeId === reviewer.node.nodeId)?.parentNodeId,
      planner.node.nodeId,
    );
    assert.equal(
      nodes.find((n) => n.nodeId === builder.node.nodeId)?.parentNodeId,
      orchestrator.node.nodeId,
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("prepare refuses a parent role it cannot own and a third level", () => {
  const tmp = layout();
  try {
    fs.mkdirSync(tmp.cwd, { recursive: true });
    const builder = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-own",
      cwd: tmp.cwd,
      role: "builder",
      title: "[wt] builder",
      task: "build",
    });
    assert.throws(
      () =>
        prepareWorktreeNode({
          enabled: true,
          agentDir: tmp.agentDir,
          rootId: "root-own",
          cwd: tmp.cwd,
          role: "reviewer",
          parentNodeId: builder.node.nodeId,
          title: "[wt] reviewer",
          task: "review",
        }),
      /cannot own/,
    );
    const planner = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-own",
      cwd: tmp.cwd,
      role: "planner",
      title: "[wt] planner",
      task: "plan",
    });
    const reviewer = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-own",
      cwd: tmp.cwd,
      role: "reviewer",
      parentNodeId: planner.node.nodeId,
      title: "[wt] reviewer",
      task: "review",
    });
    assert.throws(
      () =>
        prepareWorktreeNode({
          enabled: true,
          agentDir: tmp.agentDir,
          rootId: "root-own",
          cwd: tmp.cwd,
          role: "reviewer",
          parentNodeId: reviewer.node.nodeId,
          title: "[wt] deeper",
          task: "deeper",
        }),
      /cannot own|exceeds the maximum/,
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("a duplicate session id is refused by the store", () => {
  const tmp = layout();
  try {
    fs.mkdirSync(tmp.cwd, { recursive: true });
    const planner = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-dup",
      cwd: tmp.cwd,
      role: "planner",
      title: "[wt] planner",
      task: "plan",
    });
    assert.throws(
      () =>
        writeNode(tmp.agentDir, "root-dup", {
          ...planner.node,
          nodeId: "builder-zzzzzz",
          parentNodeId: "root",
          role: "builder",
          sessionId: planner.node.sessionId,
        }),
      /already owned/,
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("prepareChildSession without persistNode writes no store record", () => {
  const tmp = layout();
  try {
    fs.mkdirSync(tmp.cwd, { recursive: true });
    const { sdk } = fakeSdk({});
    const prepared = prepareChildSession({
      agentDir: tmp.agentDir,
      rootId: "root-nostore",
      cwd: tmp.cwd,
      role: "planner",
      title: "[wt] planner",
      task: "plan",
      persistNode: false,
    });
    assert.equal(prepared.node, undefined);
    assert.equal(prepared.nodeId, undefined);
    const manager = prepared.sessionManager(sdk, prepared.sessionId);
    const paths = worktreeStorePaths(tmp.agentDir, "root-nostore");
    assert.equal(typeof manager.getSessionFile?.(), "string");
    assert.equal(fs.existsSync(paths.rootFile), false);
    assert.equal(fs.existsSync(paths.rootNodeFile), false);
    assert.deepEqual(listNodes(tmp.agentDir, "root-nostore"), []);
    prepared.finalize("ignored.jsonl");
    prepared.release("failed");
    assert.deepEqual(listNodes(tmp.agentDir, "root-nostore"), []);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("prepareChildSession persists the node when asked and skips the parent check when not", () => {
  const tmp = layout();
  try {
    fs.mkdirSync(tmp.cwd, { recursive: true });
    const prepared = prepareChildSession({
      agentDir: tmp.agentDir,
      rootId: "root-store",
      cwd: tmp.cwd,
      role: "planner",
      title: "[wt] planner",
      task: "plan",
      parentNodeId: "root",
      persistNode: true,
    });
    assert.equal(prepared.node?.status, "starting");
    assert.equal(prepared.nodeId, prepared.node?.nodeId);
    assert.equal(listNodes(tmp.agentDir, "root-store").length, 2);
    prepared.finalize("/tmp/child.jsonl");
    assert.equal(
      readNode(tmp.agentDir, "root-store", prepared.nodeId as string)?.status,
      "running",
    );
    prepared.release("failed");
    assert.equal(
      readNode(tmp.agentDir, "root-store", prepared.nodeId as string)?.status,
      "failed",
    );

    const disabled = prepareChildSession({
      agentDir: tmp.agentDir,
      rootId: "root-store",
      cwd: tmp.cwd,
      role: "planner",
      title: "[wt] planner",
      task: "plan",
      parentNodeId: "planner-missing",
      persistNode: false,
    });
    assert.equal(disabled.node, undefined);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("prepareResumedChildSession reopens the existing file and revives a terminal node explicitly", () => {
  const tmp = layout();
  try {
    fs.mkdirSync(tmp.cwd, { recursive: true });
    const rootId = "root-resume";
    const prepared = prepareChildSession({
      agentDir: tmp.agentDir,
      rootId,
      cwd: tmp.cwd,
      role: "planner",
      title: "[wt] planner",
      task: "plan",
      parentNodeId: "root",
      persistNode: true,
    });
    const paths = worktreeStorePaths(tmp.agentDir, rootId);
    const file = path.join(paths.sessionsDir, `${prepared.sessionId}.jsonl`);
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: "session", id: prepared.sessionId })}\n`,
    );
    prepared.finalize(file);
    prepared.release("failed");
    assert.equal(
      readNode(tmp.agentDir, rootId, prepared.nodeId as string)?.status,
      "failed",
    );

    const provenance: Array<[string, unknown]> = [];
    const resumeSdk = {
      SessionManager: {
        open: (opened: string) => ({
          getSessionFile: () => opened,
          getSessionId: () => prepared.sessionId,
          appendCustomEntry: (customType: string, data?: unknown) => {
            provenance.push([customType, data]);
            return "entry";
          },
        }),
      },
    };
    const resumed = prepareResumedChildSession({
      agentDir: tmp.agentDir,
      rootId,
      cwd: tmp.cwd,
      nodeId: prepared.nodeId as string,
      sessionFile: file,
      reviveTerminal: true,
    });
    const manager = resumed.sessionManager(resumeSdk, prepared.sessionId);
    assert.equal(manager.getSessionFile?.(), file);
    resumed.finalize();
    assert.equal(
      readNode(tmp.agentDir, rootId, prepared.nodeId as string)?.status,
      "running",
    );
    assert.equal(provenance[0]?.[0], "worktree-resume");
    assert.equal(
      (provenance[0]?.[1] as { from?: string } | undefined)?.from,
      "failed",
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("prepareResumedChildSession refuses a terminal node, a foreign path and a wrong owner", () => {
  const tmp = layout();
  try {
    fs.mkdirSync(tmp.cwd, { recursive: true });
    const rootId = "root-resume-refuse";
    const prepared = prepareChildSession({
      agentDir: tmp.agentDir,
      rootId,
      cwd: tmp.cwd,
      role: "planner",
      title: "[wt] planner",
      task: "plan",
      parentNodeId: "root",
      persistNode: true,
    });
    const paths = worktreeStorePaths(tmp.agentDir, rootId);
    const file = path.join(paths.sessionsDir, `${prepared.sessionId}.jsonl`);
    fs.writeFileSync(file, "\n");
    prepared.finalize(file);
    prepared.release("failed");
    assert.throws(
      () =>
        prepareResumedChildSession({
          agentDir: tmp.agentDir,
          rootId,
          cwd: tmp.cwd,
          nodeId: prepared.nodeId as string,
          sessionFile: file,
        }),
      (error: unknown) =>
        error instanceof WorktreeResumeError &&
        error.code === "worktree_resume_terminal",
    );

    // A fresh non-terminal node for the path/identity refusals.
    const live = prepareChildSession({
      agentDir: tmp.agentDir,
      rootId,
      cwd: tmp.cwd,
      role: "planner",
      title: "[wt] planner 2",
      task: "plan",
      parentNodeId: "root",
      persistNode: true,
    });
    const liveFile = path.join(paths.sessionsDir, `${live.sessionId}.jsonl`);
    fs.writeFileSync(liveFile, "\n");
    live.finalize(liveFile);
    const outside = path.join(tmp.root, "outside.jsonl");
    fs.writeFileSync(outside, "\n");
    const resumed = prepareResumedChildSession({
      agentDir: tmp.agentDir,
      rootId,
      cwd: tmp.cwd,
      nodeId: live.nodeId as string,
      sessionFile: outside,
    });
    const anySdk = {
      SessionManager: {
        open: (opened: string) => ({
          getSessionFile: () => opened,
          getSessionId: () => "someone-else",
        }),
      },
    };
    assert.throws(
      () => resumed.sessionManager(anySdk, live.sessionId),
      (error: unknown) =>
        error instanceof WorktreeResumeError &&
        error.code === "worktree_resume_path",
    );
    const owned = prepareResumedChildSession({
      agentDir: tmp.agentDir,
      rootId,
      cwd: tmp.cwd,
      nodeId: live.nodeId as string,
      sessionFile: liveFile,
    });
    assert.throws(
      () => owned.sessionManager(anySdk, live.sessionId),
      (error: unknown) =>
        error instanceof WorktreeResumeError &&
        error.code === "worktree_resume_identity",
    );
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("advanceWorktreeAttempt updates one current attempt identity and is fenced/first-wins", () => {
  const tmp = layout();
  try {
    fs.mkdirSync(tmp.cwd, { recursive: true });
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-adv",
      cwd: tmp.cwd,
      role: "builder",
      title: "[wt] builder",
      task: "build",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    const nodeId = prepared.node.nodeId;
    const advanced = advanceWorktreeAttempt({
      agentDir: tmp.agentDir,
      rootId: "root-adv",
      nodeId,
      runId: "run-1",
      rowRef: "1",
      sessionId: prepared.node.sessionId,
      previousAttemptId: "a1",
      attemptId: "a2",
      status: "running",
      now: 10,
    });
    assert.equal(advanced?.refs?.attemptId, "a2");
    assert.equal(advanced?.sessionId, prepared.node.sessionId);
    // Idempotent when current attempt already equals the target.
    const same = advanceWorktreeAttempt({
      agentDir: tmp.agentDir,
      rootId: "root-adv",
      nodeId,
      runId: "run-1",
      rowRef: "1",
      sessionId: prepared.node.sessionId,
      previousAttemptId: "a1",
      attemptId: "a2",
    });
    assert.equal(same?.refs?.attemptId, "a2");
    assert.equal(same?.updatedAt, advanced?.updatedAt);
    // Identity mismatches and stale previous attempt are refused (no write).
    for (const bad of [
      { runId: "run-2" },
      { rowRef: "2" },
      { sessionId: "foreign-session" },
      { previousAttemptId: "a1", attemptId: "a3" },
    ]) {
      const res = advanceWorktreeAttempt({
        agentDir: tmp.agentDir,
        rootId: "root-adv",
        nodeId,
        runId: "run-1",
        rowRef: "1",
        sessionId: prepared.node.sessionId,
        previousAttemptId: "a2",
        attemptId: "a3",
        ...bad,
      });
      assert.equal(res, undefined, JSON.stringify(bad));
    }
    assert.equal(readNode(tmp.agentDir, "root-adv", nodeId)?.refs?.attemptId, "a2");
    // Terminal first-wins.
    prepared.release("cancelled");
    const terminal = advanceWorktreeAttempt({
      agentDir: tmp.agentDir,
      rootId: "root-adv",
      nodeId,
      runId: "run-1",
      rowRef: "1",
      attemptId: "a3",
    });
    assert.equal(terminal?.status, "cancelled");
    assert.equal(terminal?.refs?.attemptId, "a2");
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});
