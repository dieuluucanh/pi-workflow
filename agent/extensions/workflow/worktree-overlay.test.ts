/**
 * `/worktree` overlay — pure rows, key matrix, serialized effects.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import type { WorktreeView } from "./worktree-view.ts";
import { acquireTreeScope, createTreeControlState, settleTreeScope } from "./director-tree-control.ts";
import {
  buildOverlayRows,
  createWorktreeOverlayController,
  overlayKeyAction,
  overlayPauseRoute,
  paintOverlayLine,
  renderOverlayLines,
  resolveOverlayAction,
  visibleSlice,
} from "./worktree-overlay.ts";

function view(rows: Array<{
  id: string;
  status: string;
  depth?: number;
  sessionId?: string;
  role?: "root" | "planner" | "orchestrator" | "reviewer" | "builder";
}>): WorktreeView {
  return {
    rows: rows.map((row) => ({
      node: {
        nodeId: row.id,
        rootId: "root",
        role: row.role ?? (row.depth === 0 ? "orchestrator" : "builder"),
        status: row.status,
        title: row.id,
        sessionId: row.sessionId ?? `s-${row.id}`,
        createdAt: 1,
        updatedAt: 1,
      },
      depth: row.depth ?? 0,
      label: row.id,
      title: row.id,
      status: row.status,
      active: false,
    })) as WorktreeView["rows"],
    total: rows.length,
    hidden: 0,
  } as WorktreeView;
}

const baseInput = () => ({
  view: view([
    { id: "orch-1", status: "running" },
    { id: "build-1", status: "running", depth: 1 },
  ]),
  runtime: [
    { key: "orch-1", role: "orchestrator" as const, phase: "running", active: true, depth: 0 },
    { key: "build-1", role: "builder" as const, phase: "running", active: true, depth: 1 },
  ],
  control: createTreeControlState(),
  ownedNodeIds: ["orch-1", "build-1"],
});

test("owning only the direct child still makes its builder child nested", () => {
  const rows = buildOverlayRows({
    ...baseInput(),
    ownedNodeIds: ["orch-1"],
    runtime: [
      {
        key: "orch-1",
        sessionId: "s-orch",
        role: "orchestrator" as const,
        phase: "running",
        active: true,
        depth: 0,
      },
      {
        key: "s-build",
        sessionId: "s-build",
        role: "builder" as const,
        phase: "running",
        active: true,
        depth: 1,
        parentSessionId: "s-orch",
      },
    ],
    view: view([
      { id: "orch-1", status: "running", sessionId: "s-orch" },
      { id: "build-1", status: "running", depth: 1, sessionId: "s-build" },
    ]),
  });
  const build = rows.find((row) => row.id === "build-1");
  assert.ok(build);
  assert.equal(build.kind, "nested");
  assert.equal(build.sessionId, "s-build");
  assert.equal(resolveOverlayAction("pause", build, createTreeControlState()).ok, true);
});

test("a reviewer is matched by its store node id even when the runtime key is a session id", () => {
  const rows = buildOverlayRows({
    view: view([
      { id: "root", status: "running", role: "root" },
      { id: "planner-1", status: "running", depth: 1, role: "planner", sessionId: "s-planner" },
      { id: "reviewer-1", status: "running", depth: 2, role: "reviewer", sessionId: "s-reviewer" },
    ]),
    runtime: [
      {
        key: "planner-1",
        sessionId: "s-planner",
        role: "planner" as const,
        phase: "running",
        active: true,
        depth: 0,
      },
      {
        key: "s-reviewer",
        sessionId: "s-reviewer",
        nodeId: "reviewer-1",
        role: "reviewer" as const,
        phase: "running",
        active: true,
        depth: 1,
        parentSessionId: "s-planner",
      },
    ],
    control: createTreeControlState(),
    ownedNodeIds: ["planner-1"],
    ownedRoles: ["planner"],
  });
  const reviewer = rows.find((row) => row.id === "reviewer-1");
  assert.ok(reviewer);
  assert.equal(reviewer.kind, "nested");
  assert.equal(rows.filter((row) => row.id === "reviewer-1").length, 1);
});

test("a runtime keyed by session id does not duplicate its store row", () => {
  const rows = buildOverlayRows({
    ...baseInput(),
    ownedNodeIds: ["orch-1"],
    runtime: [
      {
        key: "orch-1",
        sessionId: "s-orch",
        role: "orchestrator" as const,
        phase: "running",
        active: true,
        depth: 0,
      },
      {
        key: "s-build",
        sessionId: "s-build",
        nodeId: "build-1",
        role: "builder" as const,
        phase: "running",
        active: true,
        depth: 1,
        parentSessionId: "s-orch",
      },
    ],
    view: view([
      { id: "orch-1", status: "running", sessionId: "s-orch" },
      { id: "build-1", status: "running", depth: 1, sessionId: "s-build" },
    ]),
  });
  assert.deepEqual(rows.map((row) => row.id), ["orch-1", "build-1"]);
});

test("an unowned runtime tree stays foreign and a store-only row historical", () => {
  const runtimeOnly = buildOverlayRows({
    view: { rows: [], total: 0, hidden: 0 } as WorktreeView,
    runtime: [
      { key: "other", role: "orchestrator" as const, phase: "running", active: true, depth: 0 },
      { key: "other-child", role: "builder" as const, phase: "running", active: true, depth: 1, parentSessionId: "other" },
    ],
    control: createTreeControlState(),
  });
  assert.deepEqual(runtimeOnly.map((row) => row.kind), ["foreign", "foreign"]);

  const stored = buildOverlayRows({
    view: view([
      { id: "root", status: "running", role: "root" },
      { id: "planner-1", status: "running", depth: 1, role: "planner" },
    ]),
    runtime: [],
    control: createTreeControlState(),
  });
  const planner = stored.find((row) => row.id === "planner-1");
  assert.ok(planner);
  assert.equal(planner.kind, "historical");
  assert.equal(
    resolveOverlayAction("pause", planner, createTreeControlState()).ok,
    false,
  );
});

test("runtime liveness, not the stored status, decides the row kind", () => {
  const oriented = buildOverlayRows(baseInput());
  assert.deepEqual(
    oriented.map((row) => [row.id, row.kind, row.active]),
    [
      ["orch-1", "direct", true],
      ["build-1", "nested", true],
    ],
  );
  // A stored row with no runtime node is history, not a control target.
  const historical = buildOverlayRows({
    ...baseInput(),
    runtime: [],
  });
  assert.equal(historical[0]?.kind, "historical");
});

test("a live runtime node missing from the store is still reachable", () => {
  const rows = buildOverlayRows({
    ...baseInput(),
    view: view([{ id: "orch-1", status: "running" }]),
    runtime: [
      { key: "orch-1", role: "orchestrator" as const, phase: "running", active: true, depth: 0 },
      { key: "rev-9", role: "reviewer" as const, phase: "paused", active: false, paused: true, depth: 1 },
    ],
    ownedRoles: ["reviewer"],
  });
  assert.ok(rows.some((row) => row.id === "rev-9" && row.kind === "nested"));
});

test("pausing a nested row uses the shared matrix; nested abort is child-scoped", () => {
  const control = createTreeControlState();
  const rows = buildOverlayRows(baseInput());
  const build = rows.find((row) => row.id === "build-1");
  assert.ok(build);
  assert.equal(resolveOverlayAction("pause", build, control).ok, true);
  assert.equal(resolveOverlayAction("abort", build, control).ok, true);
  const direct = rows.find((row) => row.id === "orch-1");
  assert.ok(direct);
  assert.equal(resolveOverlayAction("abort", direct, control).ok, true);
});

test("a nested row held by the Director-wide pause cannot resume alone", () => {
  const control = createTreeControlState();
  const scope = acquireTreeScope(control, {
    kind: "global",
    anchor: "root",
    nodeKeys: ["orch-1", "build-1"],
  });
  if (scope.ok) settleTreeScope(control, scope.scope.scopeId, true);
  const rows = buildOverlayRows({ ...baseInput(), control });
  const build = rows.find((row) => row.id === "build-1");
  assert.ok(build);
  const decision = resolveOverlayAction("resume", build, control);
  assert.equal(decision.ok, false);
  assert.equal(decision.reason.includes("enclosing"), true);
  assert.deepEqual(build.heldBy, ["Director-wide pause"]);
});

test("a hold recorded on the session id is found on the store row", () => {
  const control = createTreeControlState();
  const scope = acquireTreeScope(control, {
    kind: "global",
    anchor: "root",
    nodeKeys: ["s-build-1"],
  });
  if (scope.ok) settleTreeScope(control, scope.scope.scopeId, true);
  const rows = buildOverlayRows({ ...baseInput(), control });
  const build = rows.find((row) => row.id === "build-1");
  assert.ok(build);
  assert.deepEqual(build.heldBy, ["Director-wide pause"]);
  const decision = resolveOverlayAction("resume", build, control);
  assert.equal(decision.ok, false);
  assert.equal(decision.reason.includes("enclosing"), true);
});

test("a subtree pause at the Orchestrator lets it resume while the Build stays enclosed", () => {
  const control = createTreeControlState();
  const scope = acquireTreeScope(control, {
    kind: "subtree",
    anchor: "orch-1",
    nodeKeys: ["orch-1", "build-1"],
  });
  if (scope.ok) settleTreeScope(control, scope.scope.scopeId, true);
  const rows = buildOverlayRows({ ...baseInput(), control });
  const orch = rows.find((row) => row.id === "orch-1");
  const build = rows.find((row) => row.id === "build-1");
  assert.ok(orch && build);
  assert.equal(resolveOverlayAction("resume", orch, control).ok, true);
  const refused = resolveOverlayAction("resume", build, control);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /enclosing/);
});

test("a scope anchored at a session id matches its node-id row", () => {
  const control = createTreeControlState();
  const scope = acquireTreeScope(control, {
    kind: "subtree",
    anchor: "s-orch",
    nodeKeys: ["s-orch", "build-1"],
  });
  if (scope.ok) settleTreeScope(control, scope.scope.scopeId, true);
  const rows = buildOverlayRows({
    ...baseInput(),
    control,
    view: view([
      { id: "orch-1", status: "running", sessionId: "s-orch" },
      { id: "build-1", status: "running", depth: 1 },
    ]),
    runtime: [
      { key: "orch-1", sessionId: "s-orch", role: "orchestrator" as const, phase: "running", active: true, depth: 0 },
      { key: "build-1", role: "builder" as const, phase: "running", active: true, depth: 1 },
    ],
  });
  const orch = rows.find((row) => row.id === "orch-1");
  assert.ok(orch);
  assert.equal(resolveOverlayAction("resume", orch, control).ok, true);
});

test("a nested coordinator pauses through its owner, never the direct child", () => {
  const rows = buildOverlayRows({
    view: view([
      { id: "orch-1", status: "running" },
      { id: "nested-orch", status: "running", depth: 1 },
      { id: "build-2", status: "running", depth: 2 },
    ]),
    runtime: [
      { key: "orch-1", sessionId: "s-orch", role: "orchestrator" as const, phase: "running", active: true, depth: 0 },
      { key: "nested-orch", sessionId: "s-nested", role: "orchestrator" as const, phase: "running", active: true, depth: 1, parentSessionId: "s-orch" },
      { key: "build-2", sessionId: "s-build", role: "builder" as const, phase: "running", active: true, depth: 2, parentSessionId: "s-nested" },
    ],
    control: createTreeControlState(),
    ownedNodeIds: ["orch-1"],
    ownedRoles: ["planner", "orchestrator"],
  });
  const nested = rows.find((row) => row.id === "nested-orch");
  assert.ok(nested);
  assert.equal(nested.kind, "nested");
  assert.equal(nested.coordinator, true);
  assert.equal(
    resolveOverlayAction("pause", nested, createTreeControlState()).scope,
    "subtree",
  );
  assert.equal(overlayPauseRoute(nested), "nested");
});

test("the root row is a control target only when the root session owns it", () => {
  const control = createTreeControlState();
  const rootView = view([{ id: "root", status: "running", role: "root" }]);
  const ownedRows = buildOverlayRows({
    view: rootView,
    runtime: [],
    control,
    ownsRoot: true,
  });
  const root = ownedRows[0];
  assert.ok(root);
  assert.equal(root.kind, "root");
  assert.equal(overlayPauseRoute(root), "global");
  assert.equal(resolveOverlayAction("pause", root, control).scope, "global");

  const childRows = buildOverlayRows({
    view: rootView,
    runtime: [],
    control,
    ownsRoot: false,
  });
  assert.equal(childRows[0]?.kind, "historical");
  assert.equal(resolveOverlayAction("pause", childRows[0]!, control).ok, false);
});

test("the key table maps navigation, controls and Esc", () => {
  assert.equal(overlayKeyAction("j"), "down");
  assert.equal(overlayKeyAction("k"), "up");
  assert.equal(overlayKeyAction("e"), "details");
  assert.equal(overlayKeyAction("p"), "pause");
  assert.equal(overlayKeyAction("r"), "resume");
  assert.equal(overlayKeyAction("a"), "abort");
  assert.equal(overlayKeyAction("s"), "steer");
  assert.equal(overlayKeyAction("\u001b"), "close");
  assert.equal(overlayKeyAction("x"), undefined);
});

test("a nested row is inspection-only: controls never reach the ports", async () => {
  const order: string[] = [];
  const notifies: string[] = [];
  const controller = createWorktreeOverlayController({
    actions: {
      pause: async (target) => {
        order.push(`pause:${target.id}`);
        return "paused";
      },
      resume: async (target) => {
        order.push(`resume:${target.id}`);
        return "resumed";
      },
      abort: async (target) => {
        order.push(`abort:${target.id}`);
        return "aborted";
      },
      steer: async (target) => {
        order.push(`steer:${target.id}`);
        return "steered";
      },
    },
    ui: {
      confirm: async () => true,
      editor: async () => "go",
      notify: (message) => notifies.push(message),
    },
  });
  controller.refresh({ rows: buildOverlayRows(baseInput()), control: createTreeControlState() });
  controller.handleInput("j");
  controller.handleInput("p");
  controller.handleInput("s");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, [], "pause/steer are refused on a nested row");
  assert.equal(
    notifies.filter((message) => /read-only/.test(message)).length,
    2,
    "each refused key explains why",
  );
  // Expanding is still allowed.
  controller.handleInput("e");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(controller.isDetailVisible(), true);
});

test("nested abort and steer are refused before any confirmation", async () => {
  const calls: string[] = [];
  const notifies: string[] = [];
  const controller = createWorktreeOverlayController({
    actions: {
      pause: async () => "paused",
      resume: async () => "resumed",
      abort: async (target) => {
        calls.push(`abort:${target.id}:${target.kind}`);
        return `Aborted ${target.id}.`;
      },
      steer: async (target, text) => {
        calls.push(`steer:${target.id}:${text}`);
        return "delivered";
      },
    },
    ui: {
      confirm: async (_title, message) => {
        calls.push(`confirm:${message.includes("only the selected")}`);
        return true;
      },
      editor: async () => "go",
      notify: (message) => notifies.push(message),
    },
  });
  controller.refresh({
    rows: buildOverlayRows(baseInput()),
    control: createTreeControlState(),
  });
  controller.handleInput("j");
  controller.handleInput("a");
  controller.handleInput("s");
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(calls, [], "no dialog, abort or steer on a nested row");
  assert.equal(notifies.filter((message) => /read-only/.test(message)).length, 2);
});

test("the Director root row keeps the controls", async () => {
  const pauses: Array<{ id: string; scope?: string }> = [];
  const controller = createWorktreeOverlayController({
    actions: {
      pause: async (target, scope) => {
        pauses.push({ id: target.id, ...(scope ? { scope } : {}) });
        return "paused";
      },
      resume: async () => "resumed",
      abort: async () => "aborted",
      steer: async () => "steered",
    },
    ui: {
      confirm: async () => true,
      editor: async () => "go",
      notify: () => undefined,
    },
  });
  controller.refresh({
    rows: buildOverlayRows({
      ...baseInput(),
      ownsRoot: true,
      view: view([
        { id: "root", status: "running", role: "root" },
        { id: "build-1", status: "running", depth: 1 },
      ]),
      runtime: [],
    }),
    control: createTreeControlState(),
  });
  controller.handleInput("p");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(pauses, [{ id: "root", scope: "global" }]);
});

test("renderOverlayLines keeps the left-aligned hint, yellow selection and detail", () => {
  const styles: Array<Record<string, unknown>> = [];
  const theme = {
    style: (text: string, opts: Record<string, unknown>) => {
      styles.push(opts);
      return text;
    },
  };
  const rows = buildOverlayRows(baseInput());
  const lines = renderOverlayLines({
    header: "◐ root",
    rows,
    selectedId: "build-1",
    control: createTreeControlState(),
    detailVisible: true,
    width: 80,
    theme,
  });
  const hint = lines.at(-1) ?? "";
  // A nested selection is inspection-only.
  assert.match(hint, /e expand · Esc close/);
  assert.ok(styles.some((opts) => opts.fg === "warning"));
  assert.ok(lines.some((line) => line.includes("─ detail ─")));
  assert.ok(lines.some((line) => line.includes("build-1")));
});

test("selection survives a refresh by node id", async () => {
  const controller = createWorktreeOverlayController({
    actions: {
      pause: async () => "",
      resume: async () => "",
      abort: async () => "",
      steer: async () => "",
    },
    ui: { confirm: async () => true, editor: async () => undefined, notify: () => undefined },
  });
  controller.refresh({ rows: buildOverlayRows(baseInput()), control: createTreeControlState() });
  controller.handleInput("j");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(controller.selected()?.id, "build-1");
  controller.refresh({
    rows: buildOverlayRows({
      ...baseInput(),
      view: view([
        { id: "orch-1", status: "running" },
        { id: "build-1", status: "paused", depth: 1 },
      ]),
    }),
    control: createTreeControlState(),
  });
  assert.equal(controller.selected()?.id, "build-1");
});

test("the panel is padded to the full width with a background", () => {
  const styled: string[] = [];
  const theme = {
    style: (text: string, opts: Record<string, unknown>) => {
      styled.push(JSON.stringify(opts));
      return text;
    },
  };
  const line = paintOverlayLine(theme, "orch-1 running", 20, { selected: true });
  assert.equal(line.length, 20);
  assert.ok(styled[0]?.includes("userMessageBg"));
});

test("the viewport keeps the selected row visible", () => {
  const rows = Array.from({ length: 20 }, (_, index) => index);
  const slice = visibleSlice(rows, 12, 5);
  assert.equal(slice.rows.length, 5);
  assert.ok(slice.rows.includes(12));
});

test("a late confirmation or editor cannot act on a changed tree", async () => {
  const calls: string[] = [];
  let releaseConfirm: ((value: boolean) => void) | undefined;
  let releaseEditor: ((value: string | undefined) => void) | undefined;
  const controller = createWorktreeOverlayController({
    actions: {
      pause: async () => "paused",
      resume: async () => "resumed",
      abort: async (target) => {
        calls.push(`abort:${target.id}`);
        return "aborted";
      },
      steer: async (target, text) => {
        calls.push(`steer:${target.id}:${text}`);
        return "steered";
      },
    },
    ui: {
      confirm: () =>
        new Promise<boolean>((resolve) => {
          releaseConfirm = resolve;
        }),
      editor: () =>
        new Promise<string | undefined>((resolve) => {
          releaseEditor = resolve;
        }),
      notify: (text) => calls.push(`notify:${text}`),
    },
  });
  const onlyRoot = () =>
    buildOverlayRows({
      ...baseInput(),
      view: view([{ id: "orch-1", status: "running" }]),
      runtime: [
        {
          key: "orch-1",
          role: "orchestrator" as const,
          phase: "running",
          active: true,
          depth: 0,
        },
      ],
      ownedNodeIds: ["orch-1"],
    });
  const withRoot = () =>
    buildOverlayRows({
      ...baseInput(),
      ownsRoot: true,
      view: view([
        { id: "root", status: "running", role: "root" },
        { id: "build-1", status: "running", depth: 1 },
      ]),
      runtime: [
        {
          key: "root",
          role: "orchestrator" as const,
          phase: "running",
          active: true,
          depth: 0,
        },
        {
          key: "build-1",
          role: "builder" as const,
          phase: "running",
          active: true,
          depth: 1,
        },
      ],
    });
  controller.refresh({
    rows: withRoot(),
    control: createTreeControlState(),
  });
  await new Promise((resolve) => setTimeout(resolve, 5));

  controller.handleInput("a"); // root abort waits on the confirmation
  await new Promise((resolve) => setTimeout(resolve, 5));
  // The nested session settles while the sheet is open.
  controller.refresh({ rows: onlyRoot(), control: createTreeControlState() });
  releaseConfirm?.(true);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(
    calls.some((call) => call.startsWith("abort:")),
    false,
    `a late confirmation aborted nothing: ${JSON.stringify(calls)}`,
  );
  assert.ok(
    calls.some((call) => call.startsWith("notify:") && /no longer live/.test(call)),
  );

  calls.length = 0;
  controller.refresh({
    rows: buildOverlayRows(baseInput()),
    control: createTreeControlState(),
  });
  controller.handleInput("j");
  await new Promise((resolve) => setTimeout(resolve, 5));
  controller.handleInput("s"); // steer waits on the editor
  await new Promise((resolve) => setTimeout(resolve, 5));
  controller.refresh({ rows: onlyRoot(), control: createTreeControlState() });
  releaseEditor?.("go");
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(
    calls.some((call) => call.startsWith("steer:")),
    false,
    "a late editor delivered nothing",
  );
});
