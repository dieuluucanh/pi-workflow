/**
 * Workflow Extension — read-only session-worktree view tests.
 *
 * Run with: npm test   (node --test, type-stripping — no build step)
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  ACTIVE_FRESHNESS_MS,
  ACTIVITY_PREVIEW_LIMITS,
  READ_ONLY_NOTE,
  boundedActivityPreview,
  buildCompactWorktreeRows,
  buildWorktreeView,
  formatWorktreeProgress,
  renderWorktreeNodeDetail,
  renderWorktreeStatus,
  renderWorktreeTree,
  renderWorktreeWidget,
  resolveActiveNodeId,
  sanitizeActivityLine,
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
      updatedAt: 31_000,
      status: "reported",
    }),
  ];
}

test("buildWorktreeView keeps the hierarchy, activity, progress and elapsed", () => {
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
  // Progress is the bar; the activity line no longer repeats done/total.
  assert.equal(reviewer?.activity, "reviewing · 1/3 steps");
  assert.deepEqual(reviewer?.progress, { done: 1, total: 3 });
  assert.equal(reviewer?.progressBar, "▓▓▓░░░░░ 1/3");
  assert.equal(reviewer?.elapsed, "01:00");
  assert.equal(reviewer?.status, "◐ running");
  assert.equal(view.root?.nodeId, "root");
});

test("a terminal node's elapsed freezes at its last update", () => {
  const nodes = tree().map((entry) =>
    entry.nodeId === "builder-cccccc"
      ? { ...entry, status: "accepted" as const }
      : entry,
  );
  const view = buildWorktreeView(nodes, { now: 10_000_000 });
  const builder = view.rows.find(
    (row) => row.node.nodeId === "builder-cccccc",
  );
  assert.equal(builder?.elapsed, "00:28");
});

test("progress formatting is bounded and honours the ASCII fallback", () => {
  assert.equal(formatWorktreeProgress(3, 7), "▓▓▓░░░░░ 3/7");
  assert.equal(formatWorktreeProgress(0, 4, 4, true), "---- 0/4");
  assert.equal(formatWorktreeProgress(9, 4), "▓▓▓▓▓▓▓▓ 4/4");
  assert.equal(formatWorktreeProgress(1, 0), undefined);
  assert.equal(formatWorktreeProgress(Number.NaN, 4), undefined);
});

test("the explicit active node wins over the freshness fallback", () => {
  const nodes = [
    node({ activity: { tool: "director", lastAt: 61_000 } }),
    node({
      nodeId: "planner-aaaaaa",
      role: "planner",
      parentNodeId: "root",
      sessionId: "s-planner",
      activity: { tool: "write", lastAt: 61_000 },
    }),
    node({
      nodeId: "builder-cccccc",
      role: "builder",
      parentNodeId: "root",
      sessionId: "s-builder",
      status: "accepted",
      activity: { tool: "done", lastAt: 62_000 },
    }),
  ];
  const explicit = buildWorktreeView(nodes, {
    now: 62_000,
    activeNodeId: "planner-aaaaaa",
  });
  assert.deepEqual(
    explicit.rows.filter((row) => row.active).map((row) => row.node.nodeId),
    ["planner-aaaaaa"],
  );

  // With no explicit id the freshest LIVE node wins; the terminal node with the
  // newest lastAt is never active.
  const fallback = buildWorktreeView(nodes, { now: 62_000 });
  assert.deepEqual(
    fallback.rows.filter((row) => row.active).map((row) => row.node.nodeId),
    ["root"],
  );

  // Stale activity is not evidence of a working session.
  const stale = buildWorktreeView(nodes, {
    now: 61_000 + ACTIVE_FRESHNESS_MS + 1,
  });
  assert.equal(stale.rows.some((row) => row.active), false);
});

test("resolveActiveNodeId ignores a terminal explicit id", () => {
  const nodes = [
    node({ nodeId: "root", status: "running" }),
    node({
      nodeId: "builder-accepted",
      role: "builder",
      parentNodeId: "root",
      sessionId: "s-a",
      status: "accepted",
      activity: { lastAt: 1_000 },
    }),
  ];
  assert.equal(
    resolveActiveNodeId(nodes, "builder-accepted", 1_000),
    undefined,
  );
});

test("the widget is compact while a child is live and expanded when idle", () => {
  const live = buildWorktreeView(tree(), {
    now: 1_000 + ACTIVE_FRESHNESS_MS - 1,
    activeNodeId: "reviewer-aaaaaa",
  });
  const widget = renderWorktreeWidget(live);
  assert.equal(widget.length <= 4, true);
  assert.match(widget[0] ?? "", /\[wt\] root/);
  assert.match(widget.join("\n"), /reviewer-aaaaaa/);
  // The compact path is root → reviewer; the deeper child is not shown.
  assert.doesNotMatch(widget.join("\n"), /reviewer-bbbbbb/);

  const idle = buildWorktreeView(tree(), { now: 1_000_000 });
  const expanded = renderWorktreeWidget(idle);
  assert.equal(expanded.length > 4, true);
  assert.match(expanded.join("\n"), /builder-cccccc/);
});

test("the widget header reads milestones from the root activity", () => {
  const nodes = tree();
  nodes[0] = node({
    activity: { tool: "director", todos: { done: 2, total: 7 }, lastAt: 61_000 },
  });
  const widget = renderWorktreeWidget(buildWorktreeView(nodes, { now: 61_000 }));
  assert.match(widget[0] ?? "", /▓▓░░░░░░ 2\/7/);
});

test("the widget caps its rows and reports overflow", () => {
  const nodes = [
    node({ status: "accepted", updatedAt: 1 }),
    ...Array.from({ length: 14 }, (_, index) =>
      node({
        nodeId: `builder-${String(index).padStart(6, "0")}`,
        role: "builder",
        parentNodeId: "root",
        sessionId: `s-builder-${index}`,
        status: "accepted",
        createdAt: 10 + index,
        updatedAt: 10 + index,
      }),
    ),
  ];
  const widget = renderWorktreeWidget(buildWorktreeView(nodes, { now: 100 }));
  assert.equal(widget.length <= 10, true);
  assert.match(widget.join("\n"), /more/);
});

test("the tree is indented, marks the active node and is read-only", () => {
  const view = buildWorktreeView(tree(), {
    now: 1_000 + ACTIVE_FRESHNESS_MS - 1,
    activeNodeId: "reviewer-aaaaaa",
  });
  const lines = renderWorktreeTree(view);
  assert.match(lines.join("\n"), /● ◐ running reviewer-aaaaaa/);
  assert.match(lines.join("\n"), / {4}⏸ paused reviewer-bbbbbb/);
  assert.equal(lines.at(-1), READ_ONLY_NOTE);

  const capped = renderWorktreeTree(
    buildWorktreeView(tree(), { now: 61_000, maxRows: 2 }),
  );
  assert.match(capped.join("\n"), /… 2 more/);
});

test("`status` is compact while live and full when idle", () => {
  const live = buildWorktreeView(tree(), {
    now: 1_000 + ACTIVE_FRESHNESS_MS - 1,
    activeNodeId: "reviewer-aaaaaa",
  });
  const compact = renderWorktreeStatus(live);
  assert.doesNotMatch(compact.join("\n"), /builder-cccccc/);
  assert.equal(compact.at(-1), READ_ONLY_NOTE);

  const idle = renderWorktreeStatus(buildWorktreeView(tree(), { now: 1_000_000 }));
  assert.match(idle.join("\n"), /builder-cccccc/);
});

test("node detail exposes session, refs, progress, activity and the note", () => {
  const reviewer = tree()[1];
  assert.ok(reviewer);
  const lines = renderWorktreeNodeDetail(reviewer);
  const text = lines.join("\n");
  assert.match(text, /\[wt\] reviewer plan/);
  assert.match(text, /reviewer-aaaaaa · running/);
  assert.match(text, /session: s-reviewer/);
  assert.match(text, /progress: ▓▓▓░░░░░ 1\/3/);
  assert.match(text, /refs: planPath=\/plans\/x\.md/);
  assert.match(text, /running: reviewing/);
  assert.match(text, /last action: bash · provider\/model/);
  assert.equal(lines.at(-1), READ_ONLY_NOTE);
});

test("an empty store renders nothing and no widget", () => {
  const view = buildWorktreeView([]);
  assert.deepEqual(view.rows, []);
  assert.equal(view.root, undefined);
  assert.deepEqual(renderWorktreeWidget(view), []);
  assert.deepEqual(renderWorktreeStatus(view), []);
});

function directorTopology(): WorktreeNodeRecord[] {
  return [
    node({ createdAt: 0, updatedAt: 0, title: "[wt] director roadmap" }),
    node({
      nodeId: "planner-aaaaaa",
      role: "planner",
      parentNodeId: "root",
      sessionId: "s-planner",
      title: "[wt] planner 1",
      createdAt: 1,
      updatedAt: 1,
      status: "running",
    }),
    node({
      nodeId: "reviewer-bbbbbb",
      role: "reviewer",
      parentNodeId: "planner-aaaaaa",
      sessionId: "s-reviewer",
      title: "[wt] reviewer 1",
      createdAt: 2,
      updatedAt: 2,
      status: "reported",
      refs: {
        planPath: "/plans/p1.md",
        planHash: "h1",
        verdict: "approved",
        milestoneRef: "1",
      },
    }),
    node({
      nodeId: "orchestrator-cccccc",
      role: "orchestrator",
      parentNodeId: "root",
      sessionId: "s-orchestrator",
      title: "[wt] orchestrator 1",
      createdAt: 3,
      updatedAt: 3,
      status: "running",
    }),
    node({
      nodeId: "builder-dddddd",
      role: "builder",
      parentNodeId: "orchestrator-cccccc",
      sessionId: "s-builder",
      title: "[wt] builder 1",
      createdAt: 4,
      updatedAt: 4,
      status: "running",
      refs: { milestoneRef: "1" },
    }),
  ];
}

test("the three-level Director topology projects and narrows", () => {
  const nodes = directorTopology();
  const view = buildWorktreeView(nodes, { now: 10_000 });
  assert.deepEqual(
    view.rows.map((row) => [row.node.nodeId, row.depth]),
    [
      ["root", 0],
      ["planner-aaaaaa", 1],
      ["reviewer-bbbbbb", 2],
      ["orchestrator-cccccc", 1],
      ["builder-dddddd", 2],
    ],
  );

  const plannerView = buildWorktreeView(nodes, {
    now: 10_000,
    viewNodeId: "planner-aaaaaa",
  });
  assert.deepEqual(
    plannerView.rows.map((row) => row.node.nodeId),
    ["root", "planner-aaaaaa", "reviewer-bbbbbb"],
  );

  const orchestratorView = buildWorktreeView(nodes, {
    now: 10_000,
    viewNodeId: "orchestrator-cccccc",
  });
  assert.deepEqual(
    orchestratorView.rows.map((row) => row.node.nodeId),
    ["root", "orchestrator-cccccc", "builder-dddddd"],
  );

  const reviewer = nodes.find((n) => n.nodeId === "reviewer-bbbbbb");
  const detail = renderWorktreeNodeDetail(reviewer!).join("\n");
  assert.match(detail, /planHash=h1/);
  assert.match(detail, /verdict=approved/);
  assert.match(detail, /milestoneRef=1/);
});

test("the projection caps the full Director tree at 40 rows", () => {
  const nodes = [
    node(),
    ...Array.from({ length: 45 }, (_, index) =>
      node({
        nodeId: `builder-${String(index).padStart(6, "0")}`,
        role: "builder",
        parentNodeId: "root",
        sessionId: `s-builder-${index}`,
        createdAt: 10 + index,
        updatedAt: 10 + index,
      }),
    ),
  ];
  const view = buildWorktreeView(nodes, { now: 100 });
  assert.equal(view.rows.length, 40);
  assert.equal(view.total, 46);
  assert.equal(view.hidden, 6);
  assert.match(renderWorktreeTree(view).join("\n"), /… 6 more/);
});

test("the Director widget/tree name the root and role refs render in detail", () => {
  const nodes = directorTopology();
  const view = buildWorktreeView(nodes, { now: 10_000 });
  assert.match(renderWorktreeWidget(view)[0] ?? "", /\[wt\] director roadmap/);
  assert.match(renderWorktreeTree(view)[0] ?? "", /\[wt\] director roadmap/);

  const reviewer = nodes.find((entry) => entry.nodeId === "reviewer-bbbbbb");
  const builder = nodes.find((entry) => entry.nodeId === "builder-dddddd");
  assert.ok(reviewer && builder);
  const reviewerDetail = renderWorktreeNodeDetail(reviewer).join("\n");
  const builderDetail = renderWorktreeNodeDetail(builder).join("\n");
  assert.match(reviewerDetail, /verdict=approved/);
  assert.match(reviewerDetail, /milestoneRef=1/);
  assert.match(builderDetail, /milestoneRef=1/);
});

test("compact rows keep the root + this instance's idle current direct child and drop finished siblings", () => {
  const nodes = [
    node({ nodeId: "root", role: "root", status: "running" }),
    node({
      nodeId: "orch-current",
      role: "orchestrator",
      parentNodeId: "root",
      status: "reported",
    }),
    node({
      nodeId: "orch-finished",
      role: "orchestrator",
      parentNodeId: "root",
      status: "accepted",
    }),
  ];
  const view = buildWorktreeView(nodes as never, { now: 1 });
  const compact = buildCompactWorktreeRows({
    view,
    runtime: [],
    keepNodeId: "orch-current",
  });
  assert.deepEqual(
    compact.rows.map((row) => row.node.nodeId),
    ["root", "orch-current"],
  );
});

test("a child instance with an empty runtime tree keeps its view row and active child", () => {
  const nodes = [
    node({ nodeId: "root", role: "root", status: "running" }),
    node({
      nodeId: "planner-view",
      role: "planner",
      parentNodeId: "root",
      sessionId: "s-planner",
      status: "running",
    }),
    node({
      nodeId: "reviewer-active",
      role: "reviewer",
      parentNodeId: "planner-view",
      sessionId: "s-reviewer",
      status: "reported",
    }),
  ];
  const view = buildWorktreeView(nodes as never, {
    now: 1,
    viewNodeId: "planner-view",
  });
  const compact = buildCompactWorktreeRows({
    view,
    runtime: [],
    keepNodeId: "reviewer-active",
  });
  assert.deepEqual(
    compact.rows.map((row) => row.node.nodeId),
    ["root", "planner-view", "reviewer-active"],
  );
});

test("a stale store-only nested row cannot survive without a runtime entry", () => {
  const nodes = [
    node({ nodeId: "root", role: "root", status: "running" }),
    node({
      nodeId: "orch-aaaaaa",
      role: "orchestrator",
      parentNodeId: "root",
      status: "running",
    }),
    node({
      nodeId: "build-stale",
      role: "builder",
      parentNodeId: "orch-aaaaaa",
      status: "running",
    }),
    node({
      nodeId: "reviewer-stale",
      role: "reviewer",
      parentNodeId: "orch-aaaaaa",
      status: "paused",
    }),
  ];
  const view = buildWorktreeView(nodes as never, { now: 1 });
  const compact = buildCompactWorktreeRows({ view, runtime: [] });
  assert.deepEqual(
    compact.rows.map((row) => row.node.nodeId),
    ["root"],
  );
});

test("compact runtime matches a store row by session id, not only by node id", () => {
  const nodes = [
    node({ nodeId: "root", role: "root", status: "running" }),
    node({
      nodeId: "orch-aaaaaa",
      role: "orchestrator",
      parentNodeId: "root",
      status: "running",
    }),
    node({
      nodeId: "build-live",
      role: "builder",
      parentNodeId: "orch-aaaaaa",
      sessionId: "s-build",
      status: "reported",
    }),
  ];
  const view = buildWorktreeView(nodes as never, { now: 1 });
  const compact = buildCompactWorktreeRows({
    view,
    runtime: [
      {
        key: "runtime-key",
        role: "builder",
        phase: "paused",
        active: false,
        paused: true,
        depth: 2,
        sessionId: "s-build",
      },
    ],
  });
  assert.ok(
    compact.rows.some((row) => row.node.nodeId === "build-live"),
    "the session-id join keeps the live builder",
  );
});

test("compact rows keep root + direct + live nested and drop history", () => {
  const nodes = [
    node({ nodeId: "root", role: "root", status: "running" }),
    node({ nodeId: "orch-aaaaaa", role: "orchestrator", parentNodeId: "root", status: "running" }),
    node({ nodeId: "build-cccccc", role: "builder", parentNodeId: "orch-aaaaaa", status: "running" }),
    node({ nodeId: "reviewer-bbbbbb", role: "reviewer", parentNodeId: "orch-aaaaaa", status: "reported" }),
  ];
  const view = buildWorktreeView(nodes as never, { now: 1 });
  const compact = buildCompactWorktreeRows({
    view,
    runtime: [
      { key: "root", role: "root", phase: "running", active: true, depth: 0 },
      {
        key: "orch-aaaaaa",
        role: "orchestrator",
        phase: "running",
        active: true,
        depth: 1,
      },
      {
        key: "build-cccccc",
        role: "builder",
        phase: "paused",
        active: false,
        paused: true,
        depth: 2,
      },
    ],
  });
  const ids = compact.rows.map((row) => row.node.nodeId);
  assert.ok(ids.includes("root"));
  assert.ok(ids.includes("orch-aaaaaa"));
  assert.ok(ids.includes("build-cccccc"), "a paused nested row stays visible");
  assert.ok(!ids.includes("reviewer-bbbbbb"), "history is excluded");
  assert.ok(compact.hidden >= 1);
});

test("a paused nested row can never be pushed out by history", () => {
  const nodes = [
    node({ nodeId: "root", role: "root", status: "running" }),
    ...Array.from({ length: 12 }, (_, index) =>
      node({
        nodeId: `old-${index}`,
        role: "builder",
        parentNodeId: "root",
        status: "reported",
      }),
    ),
    node({ nodeId: "build-live", role: "builder", parentNodeId: "root", status: "paused" }),
  ];
  const view = buildWorktreeView(nodes as never, { now: 1 });
  const compact = buildCompactWorktreeRows({
    view,
    runtime: [
      { key: "root", role: "root", phase: "running", active: true, depth: 0 },
      {
        key: "build-live",
        role: "builder",
        phase: "paused",
        active: false,
        paused: true,
        depth: 2,
      },
    ],
    maxRows: 6,
  });
  assert.ok(
    compact.rows.some((row) => row.node.nodeId === "build-live"),
    "the live nested row survives the cap",
  );
});

test("the widget renders the compact projection and reports hidden rows", () => {
  const nodes = [
    node({ nodeId: "root", role: "root", status: "running" }),
    node({ nodeId: "orch-aaaaaa", role: "orchestrator", parentNodeId: "root", status: "running" }),
    node({ nodeId: "build-live", role: "builder", parentNodeId: "orch-aaaaaa", status: "paused" }),
    node({ nodeId: "old-1", role: "builder", parentNodeId: "orch-aaaaaa", status: "reported" }),
  ];
  const view = buildWorktreeView(nodes as never, { now: 1 });
  const compact = buildCompactWorktreeRows({
    view,
    runtime: [
      { key: "root", role: "root", phase: "running", active: true, depth: 0 },
      {
        key: "build-live",
        role: "builder",
        phase: "paused",
        active: false,
        paused: true,
        depth: 2,
      },
    ],
  });
  const lines = renderWorktreeWidget(view, compact);
  assert.ok(lines.some((line) => line.includes("build-live")));
  assert.ok(!lines.some((line) => line.includes("old-1")));
});

test("activity lines are sanitized: controls stripped, secrets redacted", () => {
  assert.equal(
    sanitizeActivityLine("  \u001b[31mread\u001b[0m  file.ts\tok  "),
    "read file.ts ok",
  );
  // Credentials never reach the surface.
  for (const secret of [
    "sk-abcdefghijklmnop",
    "AKIAABCDEFGHIJKLMNOP",
    "ghp_abcdefghijklmnopqrst",
    "Bearer abc.def.ghi",
    "api_key=super-secret-value",
    "a".repeat(40),
  ]) {
    const line = sanitizeActivityLine(`tool output ${secret} end`);
    assert.ok(!line.includes(secret), `${secret} must be redacted: ${line}`);
    assert.match(line, /REDACTED/);
  }
  // Hidden reasoning is never a visible assistant message; only plain lines
  // arrive here. A long Unicode line is cut by whole code points.
  const long = sanitizeActivityLine("😀漢".repeat(200), 10);
  assert.equal(Array.from(long).length, 10);
  assert.ok(long.endsWith("…"));
  assert.equal(Array.from(long).slice(0, -1).every((ch) => ch === "😀" || ch === "漢"), true);
});

test("the activity preview is bounded by lines and bytes and says so", () => {
  const many = Array.from({ length: 50 }, (_, index) => `line ${index}`);
  const preview = boundedActivityPreview(many);
  assert.equal(preview.lines.length, ACTIVITY_PREVIEW_LIMITS.maxLines);
  assert.equal(preview.lines[preview.lines.length - 1], "line 49", "newest lines win");
  assert.equal(preview.truncated, true);
  assert.equal(preview.omitted, 50 - ACTIVITY_PREVIEW_LIMITS.maxLines);

  // A byte ceiling below the window keeps only what fits, newest first.
  const bytes = boundedActivityPreview(many, { maxLines: 10, maxBytes: 30 });
  assert.ok(bytes.bytes <= 30);
  assert.ok(bytes.truncated);
  assert.equal(bytes.lines[bytes.lines.length - 1], "line 49");

  // One over-long newest line is shortened rather than dropped, and the
  // ceiling still holds.
  const long = boundedActivityPreview(["x".repeat(1_000)], { maxBytes: 64 });
  assert.equal(long.lines.length, 1);
  assert.ok(Buffer.byteLength(long.lines[0] as string, "utf8") <= 64);

  // Empty input is honestly empty, not a fake line.
  assert.deepEqual(boundedActivityPreview([]), {
    lines: [],
    truncated: false,
    omitted: 0,
    bytes: 0,
  });
});

test("a recoverable provider wait renders as waiting, frozen and never active", () => {
  const nodes = [
    node({ nodeId: "root", role: "root", status: "waiting", activity: { lastAt: 100, step: "Provider unavailable (503) · Row 1 interrupted · No Builder running" } }),
    node({ nodeId: "builder-failed", role: "builder", parentNodeId: "root", status: "failed", failure: { kind: "provider", reason: "HTTP 503", at: 50 } }),
  ];
  const view = buildWorktreeView(nodes, { now: 10_000 });
  const root = view.rows.find((row) => row.node.nodeId === "root")!;
  assert.match(root.status, /◍ waiting/);
  assert.equal(root.active, false, "a provider wait is not an active busy clock");
  assert.equal(root.elapsed, view.rows.find((row) => row.node.nodeId === "root")?.elapsed);
  const at10 = root.elapsed;
  const later = buildWorktreeView(nodes, { now: 90_000 }).rows.find((r) => r.node.nodeId === "root")!;
  assert.equal(later.elapsed, at10, "waiting elapsed is frozen, not silently advancing");
  assert.match(buildWorktreeView(nodes, { now: 10_000 }).rows[0]?.activity ?? "", /Provider unavailable/);
});

test("the node detail renders a bounded recent activity window", () => {
  const recent = Array.from(
    { length: 30 },
    (_, index) => `line ${index} sk-abcdefghijklmnop`,
  );
  const lines = renderWorktreeNodeDetail(
    node({ activity: { lastAt: 1, tool: "read", recent } }),
  );
  const joined = lines.join("\n");
  assert.match(joined, /recent transcript line \(10 older omitted\):/);
  assert.ok(!joined.includes("sk-abcdefghijklmnop"), "secrets are redacted");
  assert.ok(joined.includes("line 29"), "the newest lines are kept");
  assert.ok(!joined.includes("line 9 sk-"), "the oldest lines are omitted");
});
