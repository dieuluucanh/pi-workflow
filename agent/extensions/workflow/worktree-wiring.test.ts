/**
 * Workflow Extension — session-worktree wiring seam.
 *
 * The real `session_start` reads the identity and the store, mounts the widget
 * only when `workflow.worktree.enabled` is true, and never writes on start. The
 * root record is lazy: the first `prepareWorktreeNode` creates it. These tests
 * pin that behavior at the module boundaries that `index.ts` composes.
 *
 * Run with: npm test   (node --test, type-stripping — no build step)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { readWorktreeEnabled } from "./worktree-config.ts";
import { prepareWorktreeNode } from "./worktree-session.ts";
import { listNodes, worktreeStorePaths } from "./worktree-store.ts";
import { readWorktreeIdentity } from "./worktree-ledger.ts";
import {
  buildWorktreeView,
  renderWorktreeTree,
  renderWorktreeWidget,
} from "./worktree-view.ts";
import { setWorkflowWidget } from "./workflow-status.ts";
import { WORKTREE_SCHEMA_VERSION } from "./worktree-model.ts";

interface Layout {
  root: string;
  cwd: string;
  agentDir: string;
  globalPath: string;
}

function layout(): Layout {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktree-wiring-"));
  const cwd = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  return {
    root,
    cwd,
    agentDir,
    globalPath: path.join(agentDir, "settings.json"),
  };
}

function enable(layout: Layout): void {
  fs.writeFileSync(
    layout.globalPath,
    JSON.stringify({ workflow: { worktree: { enabled: true } } }),
    "utf8",
  );
}

test("default enabled: nothing is written on start", () => {
  const tmp = layout();
  try {
    assert.equal(readWorktreeEnabled(tmp.cwd, tmp.agentDir).enabled, true);
    assert.deepEqual(listNodes(tmp.agentDir, "root-1"), []);
    assert.equal(fs.existsSync(path.join(tmp.agentDir, "worktrees")), false);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("enabled without a child writes nothing on start", () => {
  const tmp = layout();
  try {
    enable(tmp);
    assert.equal(readWorktreeEnabled(tmp.cwd, tmp.agentDir).enabled, true);
    const paths = worktreeStorePaths(tmp.agentDir, "root-1");
    assert.equal(fs.existsSync(paths.rootFile), false);
    assert.equal(fs.existsSync(paths.rootNodeFile), false);
    assert.deepEqual(listNodes(tmp.agentDir, "root-1"), []);
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("the first prepare writes root+child and the identity is readable", () => {
  const tmp = layout();
  try {
    enable(tmp);
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: tmp.agentDir,
      rootId: "root-1",
      cwd: tmp.cwd,
      role: "reviewer",
      title: "[wt] reviewer plan",
      task: "Review the plan",
      rootSessionFile: path.join(tmp.root, "root.jsonl"),
    });
    const nodes = listNodes(tmp.agentDir, "root-1");
    assert.equal(nodes.length, 2);
    assert.equal(nodes.find((node) => node.nodeId === "root")?.role, "root");

    const identity = readWorktreeIdentity([
      {
        type: "custom",
        customType: "worktree-node",
        data: {
          version: WORKTREE_SCHEMA_VERSION,
          rootId: prepared.node.rootId,
          nodeId: prepared.node.nodeId,
          parentNodeId: "root",
          role: "reviewer",
          title: prepared.node.title,
          task: prepared.node.task,
          cwd: prepared.node.cwd,
          sessionId: prepared.node.sessionId,
          createdAt: prepared.node.createdAt,
        },
      },
    ]);
    assert.equal(identity?.ok, true);

    const view = buildWorktreeView(nodes, {
      now: Date.now(),
      viewNodeId: prepared.node.nodeId,
    });
    assert.equal(view.rows[0]?.node.nodeId, "root");
    assert.match(renderWorktreeWidget(view).join("\n"), /\[wt\] root/);
    assert.match(renderWorktreeWidget(view).join("\n"), new RegExp(prepared.node.nodeId));
    assert.match(renderWorktreeTree(view).join("\n"), new RegExp(prepared.node.nodeId));
  } finally {
    fs.rmSync(tmp.root, { recursive: true, force: true });
  }
});

test("the widget clears with [] on shutdown", () => {
  const calls: Array<{ key: string; lines: string[] | undefined }> = [];
  const ui = {
    setWidget(
      key: string,
      lines: string[] | undefined,
    ): void {
      calls.push({ key, lines });
    },
  };
  setWorkflowWidget(ui, "workflow-worktree", []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.key, "workflow-worktree");
  assert.equal(calls[0]?.lines, undefined);
});
