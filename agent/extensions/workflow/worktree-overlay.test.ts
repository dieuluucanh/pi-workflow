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
  paintOverlayLine,
  resolveOverlayAction,
  visibleSlice,
} from "./worktree-overlay.ts";

function view(rows: Array<{ id: string; status: string; depth?: number }>): WorktreeView {
  return {
    rows: rows.map((row) => ({
      node: {
        nodeId: row.id,
        rootId: "root",
        role: row.depth === 0 ? "orchestrator" : "builder",
        status: row.status,
        title: row.id,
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

test("pausing a nested row uses the shared matrix; abort is direct-only", () => {
  const control = createTreeControlState();
  const rows = buildOverlayRows(baseInput());
  const build = rows.find((row) => row.id === "build-1");
  assert.ok(build);
  assert.equal(resolveOverlayAction("pause", build, control).ok, true);
  assert.equal(resolveOverlayAction("abort", build, control).ok, false);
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

test("the key table maps navigation, controls and Esc", () => {
  assert.equal(overlayKeyAction("j"), "down");
  assert.equal(overlayKeyAction("k"), "up");
  assert.equal(overlayKeyAction("e"), "toggle");
  assert.equal(overlayKeyAction("p"), "pause");
  assert.equal(overlayKeyAction("r"), "resume");
  assert.equal(overlayKeyAction("a"), "abort");
  assert.equal(overlayKeyAction("s"), "steer");
  assert.equal(overlayKeyAction("\u001b"), "close");
  assert.equal(overlayKeyAction("x"), undefined);
});

test("effects are serialized and revalidate the selected id", async () => {
  const order: string[] = [];
  const controller = createWorktreeOverlayController({
    actions: {
      pause: async (id) => {
        order.push(`pause:${id}`);
        return "paused";
      },
      resume: async (id) => {
        order.push(`resume:${id}`);
        return "resumed";
      },
      abort: async () => "aborted",
      steer: async (id) => {
        order.push(`steer:${id}`);
        return "steered";
      },
    },
    ui: {
      confirm: async () => true,
      editor: async () => "go",
      notify: () => undefined,
    },
  });
  controller.refresh({ rows: buildOverlayRows(baseInput()), control: createTreeControlState() });
  controller.handleInput("j");
  controller.handleInput("p");
  controller.handleInput("s");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, ["pause:build-1", "steer:build-1"]);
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
