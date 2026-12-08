/**
 * Workflow Extension — read-only session-worktree view tests.
 *
 * Run with: npm test   (node --test, type-stripping — no build step)
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  READ_ONLY_NOTE,
  buildWorktreeView,
  renderWorktreeNodeDetail,
  renderWorktreeTree,
  renderWorktreeWidget,
} from "./worktree-view.ts";
import {
  WORKTREE_SCHEMA_VERSION,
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
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function tree(): WorktreeNodeRecord[] {
  return [
    node({ createdAt: 0, updatedAt: 0 }),
    node({
      nodeId: "reviewer-aaaaaa",
      role: "reviewer",
      parentNodeId: "root",
      sessionId: "s-reviewer",
      title: "[wt] reviewer plan",
      createdAt: 1_000,
      updatedAt: 1_000,
      activity: {
        tool: "bash",
        step: "reviewing",
        todos: { done: 1, total: 3 },
        model: "provider/model",
        lastAt: 1_000,
      },
      refs: { planPath: "/plans/x.md" },
    }),
    node({
      nodeId: "reviewer-bbbbbb",
      role: "reviewer",
      parentNodeId: "reviewer-aaaaaa",
      sessionId: "s-deeper",
      title: "[wt] deeper",
      createdAt: 2_000,
      updatedAt: 2_000,
      status: "paused",
    }),
    node({
      nodeId: "builder-cccccc",
      role: "builder",
      parentNodeId: "root",
      sessionId: "s-builder",
      title: "[wt] builder",
      sessionFile: "C:\\sessions\\builder.jsonl",
      createdAt: 3_000,
      updatedAt: 3_000,
      status: "reported",
    }),
  ];
}

test("buildWorktreeView includes the root, descendants, activity and elapsed", () => {
  const view = buildWorktreeView(tree(), { now: 61_000 });
  assert.deepEqual(
    view.rows.map((row) => [row.node.nodeId, row.depth]),
    [
      ["root", 0],
      ["reviewer-aaaaaa", 1],
      ["reviewer-bbbbbb", 2],
      ["builder-cccccc", 1],
    ],
  );
  const reviewer = view.rows.find(
    (row) => row.node.nodeId === "reviewer-aaaaaa",
  );
  assert.equal(reviewer?.activity, "bash · reviewing · 1/3 · provider/model");
  assert.equal(reviewer?.elapsed, "01:00");
  assert.equal(reviewer?.status, "◐ running");
  assert.equal(view.root?.nodeId, "root");
});

test("the widget shows direct children, a descendant roll-up and a parent line", () => {
  const view = buildWorktreeView(tree(), { now: 61_000 });
  const rootWidget = renderWorktreeWidget(view);
  assert.equal(rootWidget.length <= 3, true);
  assert.match(rootWidget[0] ?? "", /4 nodes/);
  assert.match(rootWidget[0] ?? "", /\+3 desc/);
  const rootText = rootWidget.join("\n");
  assert.match(rootText, /reviewer-aaaaaa/);
  assert.match(rootText, /builder-cccccc/);

  const childView = buildWorktreeView(tree(), {
    now: 61_000,
    viewNodeId: "reviewer-aaaaaa",
  });
  const childWidget = renderWorktreeWidget(childView);
  assert.match(childWidget[0] ?? "", /↑ root/);
  assert.match(childWidget.join("\n"), /reviewer-bbbbbb/);
});

test("the widget caps direct children and reports overflow", () => {
  const nodes = [
    node(),
    node({
      nodeId: "reviewer-aaaaaa",
      role: "reviewer",
      parentNodeId: "root",
      sessionId: "s-reviewer",
    }),
    ...Array.from({ length: 5 }, (_, index) =>
      node({
        nodeId: `builder-cccccc${index}`,
        role: "builder",
        parentNodeId: "root",
        sessionId: `s-builder-${index}`,
        createdAt: 10 + index,
        updatedAt: 10 + index,
      }),
    ),
  ];
  const widget = renderWorktreeWidget(buildWorktreeView(nodes, { now: 100 }));
  assert.equal(widget.length, 3);
  assert.match(widget.join("\n"), /\+5 more/);
});

test("the tree is indented, capped and read-only", () => {
  const view = buildWorktreeView(tree(), { now: 61_000 });
  const lines = renderWorktreeTree(view);
  assert.match(lines.join("\n"), /  ◐ running reviewer-aaaaaa/);
  assert.match(lines.join("\n"), /    ⏸ paused reviewer-bbbbbb/);
  assert.equal(lines.at(-1), READ_ONLY_NOTE);

  const capped = renderWorktreeTree(
    buildWorktreeView(tree(), { now: 61_000, maxRows: 2 }),
  );
  assert.match(capped.join("\n"), /… 2 more/);
});

test("node detail exposes session, refs, activity and the read-only note", () => {
  const reviewer = tree()[1];
  assert.ok(reviewer);
  const lines = renderWorktreeNodeDetail(reviewer);
  const text = lines.join("\n");
  assert.match(text, /\[wt\] reviewer plan/);
  assert.match(text, /reviewer-aaaaaa · running/);
  assert.match(text, /session: s-reviewer/);
  assert.match(text, /refs: planPath=\/plans\/x\.md/);
  assert.match(text, /activity: bash · reviewing · 1\/3 · provider\/model/);
  assert.equal(lines.at(-1), READ_ONLY_NOTE);
});

test("an empty store renders nothing and no widget", () => {
  const view = buildWorktreeView([]);
  assert.deepEqual(view.rows, []);
  assert.equal(view.root, undefined);
  assert.deepEqual(renderWorktreeWidget(view), []);
});
