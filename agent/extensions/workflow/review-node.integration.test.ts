/**
 * Workflow Extension — review-node integration.
 *
 * The reviewer path through the real `prepareWorktreeNode` -> persisted
 * `SessionManager` -> `createReviewSession` -> finalize/release chain. This is
 * the module-level proof that a review run leaves a durable, linked reviewer
 * node; `index.ts` supplies the same `prepare` closure in `ensureReviewRuntime`.
 *
 * Run with: npm test   (node --test, type-stripping — no build step)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { fakeSdk } from "./test-support.ts";
import { prepareWorktreeNode } from "./worktree-session.ts";
import { createReviewSession } from "./review.ts";
import { listNodes } from "./worktree-store.ts";
import {
  buildWorktreeView,
  renderWorktreeTree,
  renderWorktreeNodeDetail,
} from "./worktree-view.ts";

test("review node: prepare -> createReviewSession -> finalize -> accepted", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktree-review-"));
  try {
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "project");
    fs.mkdirSync(cwd, { recursive: true });
    const rootSessionFile = path.join(root, "root.jsonl");
    const { sdk } = fakeSdk({});
    const originalCreate = (sdk as { createAgentSession: (o: unknown) => Promise<unknown> })
      .createAgentSession;
    (sdk as { createAgentSession: (o: unknown) => Promise<unknown> })
      .createAgentSession = async (o: unknown) => {
      const created = (await originalCreate(o)) as {
        session: { getActiveToolNames?: () => string[] };
      };
      const tools = (o as { tools?: string[] }).tools ?? [];
      created.session.getActiveToolNames = () => [...tools];
      return created;
    };

    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir,
      rootId: "root-1",
      cwd,
      role: "reviewer",
      title: "[wt] reviewer plan",
      task: "Review the plan",
      refs: { planPath: path.join(root, "plan.md") },
      rootSessionFile,
      parentSessionFile: rootSessionFile,
    });

    const res = await createReviewSession({
      cwd,
      agentDir,
      modelRef: { provider: "p", id: "m", thinking: "high" },
      findModel: () => ({ provider: "p", id: "m" }),
      reviewPrompt: "REVIEW GUIDANCE",
      customTools: [{ name: "review_ask" }, { name: "review_submit" }],
      sessionManager: prepared.sessionManager,
      loadSdk: async () => sdk as never,
    });
    assert.equal(res.ok, true, res.error);
    assert.equal(typeof res.session?.sessionFile, "string");

    prepared.finalize(res.session?.sessionFile);
    prepared.release("accepted");
    prepared.release("cancelled");

    const nodes = listNodes(agentDir, "root-1");
    const reviewer = nodes.find((node) => node.nodeId === prepared.node.nodeId);
    assert.equal(reviewer?.status, "accepted");
    assert.equal(reviewer?.sessionFile, res.session?.sessionFile);
    assert.equal(reviewer?.parentNodeId, "root");
    assert.equal(
      nodes.find((node) => node.nodeId === "root")?.sessionFile,
      rootSessionFile,
    );

    const view = buildWorktreeView(nodes, { now: Date.now() });
    assert.match(renderWorktreeTree(view).join("\n"), new RegExp(reviewer?.nodeId ?? "reviewer"));
    assert.match(
      renderWorktreeNodeDetail(reviewer!).join("\n"),
      /Read-only view/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("review node: a planner -> reviewer chain nests under the planner", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktree-review-planner-"));
  try {
    const agentDir = path.join(root, "agent");
    const cwd = path.join(root, "project");
    fs.mkdirSync(cwd, { recursive: true });
    const rootSessionFile = path.join(root, "root.jsonl");
    const { sdk } = fakeSdk({});
    const originalCreate = (sdk as { createAgentSession: (o: unknown) => Promise<unknown> })
      .createAgentSession;
    (sdk as { createAgentSession: (o: unknown) => Promise<unknown> })
      .createAgentSession = async (o: unknown) => {
      const created = (await originalCreate(o)) as {
        session: { getActiveToolNames?: () => string[] };
      };
      const tools = (o as { tools?: string[] }).tools ?? [];
      created.session.getActiveToolNames = () => [...tools];
      return created;
    };

    const planner = prepareWorktreeNode({
      enabled: true,
      agentDir,
      rootId: "root-1",
      cwd,
      role: "planner",
      title: "[wt] planner milestone 1",
      task: "Plan milestone 1",
      rootSessionFile,
      parentSessionFile: rootSessionFile,
    });
    const plannerSession = path.join(root, "planner.jsonl");
    planner.finalize(plannerSession);

    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir,
      rootId: "root-1",
      cwd,
      role: "reviewer",
      parentNodeId: planner.node.nodeId,
      title: "[wt] reviewer plan 1",
      task: "Review plan 1",
      refs: { planPath: path.join(root, "plan-1.md") },
      rootSessionFile,
      parentSessionFile: plannerSession,
    });

    const res = await createReviewSession({
      cwd,
      agentDir,
      modelRef: { provider: "p", id: "m", thinking: "high" },
      findModel: () => ({ provider: "p", id: "m" }),
      reviewPrompt: "REVIEW GUIDANCE",
      customTools: [{ name: "review_submit" }],
      sessionManager: prepared.sessionManager,
      loadSdk: async () => sdk as never,
    });
    assert.equal(res.ok, true, res.error);
    prepared.finalize(res.session?.sessionFile);
    prepared.release("accepted");

    const nodes = listNodes(agentDir, "root-1");
    const reviewer = nodes.find((node) => node.nodeId === prepared.node.nodeId);
    assert.equal(reviewer?.parentNodeId, planner.node.nodeId);
    assert.equal(reviewer?.role, "reviewer");
    assert.equal(
      nodes.find((node) => node.nodeId === planner.node.nodeId)?.role,
      "planner",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
