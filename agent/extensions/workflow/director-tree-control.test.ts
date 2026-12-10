/**
 * Director tree control — one capability matrix + one memory-only scope ledger.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  acquireTreeScope,
  availableTreeActions,
  createTreeControlState,
  nodeHeldBy,
  planTreeResume,
  releaseTreeScopes,
  resolveTreeAction,
  scopeLabelsFor,
  settleTreeScope,
  shouldDeliverAutomaticWake,
} from "./director-tree-control.ts";

test("the matrix pauses a coordinator subtree and a leaf", () => {
  const subtree = resolveTreeAction({
    action: "pause",
    rowKind: "direct",
    phase: "running",
    coordinator: true,
  });
  assert.equal(subtree.ok, true);
  if (subtree.ok) assert.equal(subtree.scope, "subtree");

  const leaf = resolveTreeAction({
    action: "pause",
    rowKind: "nested",
    phase: "running",
  });
  assert.equal(leaf.ok, true);
  if (leaf.ok) assert.equal(leaf.scope, "leaf");
});

test("pause refuses a non-active phase and a historical row", () => {
  const reported = resolveTreeAction({
    action: "pause",
    rowKind: "nested",
    phase: "reported",
  });
  assert.equal(reported.ok, false);
  if (!reported.ok) assert.equal(reported.code, "ineligible_phase");

  const history = resolveTreeAction({ action: "pause", rowKind: "historical" });
  assert.equal(history.ok, false);
  if (!history.ok) assert.equal(history.code, "historical");
});

test("abort is direct-child only and never a nested run abort", () => {
  const direct = resolveTreeAction({ action: "abort", rowKind: "direct" });
  assert.equal(direct.ok, true);
  const nested = resolveTreeAction({ action: "abort", rowKind: "nested" });
  assert.equal(nested.ok, false);
  if (!nested.ok) assert.equal(nested.code, "not_owned");
});

test("resume refuses a settling pause and an enclosing hold", () => {
  const settling = resolveTreeAction({
    action: "resume",
    rowKind: "nested",
    independentHold: true,
    settling: true,
  });
  assert.equal(settling.ok, false);
  if (!settling.ok) assert.equal(settling.code, "settling");

  const enclosing = resolveTreeAction({
    action: "resume",
    rowKind: "nested",
    independentHold: true,
    enclosingHold: true,
  });
  assert.equal(enclosing.ok, false);
  if (!enclosing.ok) assert.equal(enclosing.code, "enclosing_hold");
});

test("steer routes only an active or paused session and never the root", () => {
  const root = resolveTreeAction({ action: "steer", rowKind: "root" });
  assert.equal(root.ok, false);
  const idle = resolveTreeAction({
    action: "steer",
    rowKind: "nested",
    phase: "reported",
  });
  assert.equal(idle.ok, false);
  const paused = resolveTreeAction({
    action: "steer",
    rowKind: "nested",
    phase: "paused",
  });
  assert.equal(paused.ok, true);
});

test("available actions are derived from the same matrix", () => {
  const actions = availableTreeActions({
    rowKind: "nested",
    phase: "running",
  });
  assert.deepEqual(actions, ["pause", "steer"]);
});

test("a duplicate pause joins the same scope instead of double-aborting", () => {
  const state = createTreeControlState();
  const first = acquireTreeScope(state, {
    kind: "subtree",
    anchor: "orch-1",
    nodeKeys: ["orch-1", "build-1"],
  });
  assert.equal(first.ok, true);
  const second = acquireTreeScope(state, {
    kind: "subtree",
    anchor: "orch-1",
    nodeKeys: ["build-1"],
  });
  assert.equal(second.ok, true);
  if (first.ok && second.ok) {
    assert.equal(second.joined, true);
    assert.equal(second.scope, first.scope);
    assert.deepEqual(first.scope.nodeKeys, ["orch-1", "build-1"]);
  }
});

test("bare resume releases the Director-wide scope first", () => {
  const state = createTreeControlState();
  const global = acquireTreeScope(state, {
    kind: "global",
    anchor: "root",
    nodeKeys: ["orch-1", "build-1"],
  });
  const leaf = acquireTreeScope(state, {
    kind: "leaf",
    anchor: "rev-1",
    nodeKeys: ["rev-1"],
  });
  assert.equal(global.ok && leaf.ok, true);
  if (global.ok) settleTreeScope(state, global.scope.scopeId, true);
  if (leaf.ok) settleTreeScope(state, leaf.scope.scopeId, true);
  const plan = planTreeResume(state);
  assert.equal(plan.ok, true);
  assert.equal(plan.scopes.length, 1);
  assert.equal(plan.scopes[0]?.kind, "global");
});

test("a single independent pause resumes; several are ambiguous with anchors", () => {
  const one = createTreeControlState();
  const leaf = acquireTreeScope(one, {
    kind: "leaf",
    anchor: "rev-1",
    nodeKeys: ["rev-1"],
  });
  if (leaf.ok) settleTreeScope(one, leaf.scope.scopeId, true);
  assert.equal(planTreeResume(one).ok, true);

  const many = createTreeControlState();
  for (const anchor of ["rev-1", "build-1"]) {
    const scope = acquireTreeScope(many, {
      kind: "leaf",
      anchor,
      nodeKeys: [anchor],
    });
    if (scope.ok) settleTreeScope(many, scope.scope.scopeId, true);
  }
  const ambiguous = planTreeResume(many);
  assert.equal(ambiguous.ok, false);
  assert.deepEqual(ambiguous.anchors?.sort(), ["build-1", "rev-1"]);
});

test("a targeted resume cannot bypass an enclosing global pause", () => {
  const state = createTreeControlState();
  const global = acquireTreeScope(state, {
    kind: "global",
    anchor: "root",
    nodeKeys: ["orch-1"],
  });
  const leaf = acquireTreeScope(state, {
    kind: "leaf",
    anchor: "orch-1",
    nodeKeys: ["orch-1"],
  });
  if (global.ok) settleTreeScope(state, global.scope.scopeId, true);
  if (leaf.ok) settleTreeScope(state, leaf.scope.scopeId, true);
  const plan = planTreeResume(state, "orch-1");
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.anchors, ["root"]);
});

test("released scopes disappear and ownership labels are display-only", () => {
  const state = createTreeControlState();
  const scope = acquireTreeScope(state, {
    kind: "subtree",
    anchor: "orch-1",
    nodeKeys: ["orch-1", "build-1"],
  });
  assert.equal(scope.ok, true);
  if (scope.ok) {
    settleTreeScope(state, scope.scope.scopeId, true);
    assert.deepEqual(scopeLabelsFor(state, "build-1"), [
      "pause subtree:orch-1",
    ]);
    assert.ok(nodeHeldBy(state, "build-1"));
    releaseTreeScopes(state, [scope.scope]);
    assert.equal(nodeHeldBy(state, "build-1"), undefined);
    assert.deepEqual(scopeLabelsFor(state, "build-1"), []);
  }
});

test("a failed acknowledgement never counts as a live pause", () => {
  const state = createTreeControlState();
  const scope = acquireTreeScope(state, {
    kind: "leaf",
    anchor: "rev-1",
    nodeKeys: ["rev-1"],
  });
  assert.equal(scope.ok, true);
  if (scope.ok) {
    settleTreeScope(state, scope.scope.scopeId, false);
    assert.equal(nodeHeldBy(state, "rev-1"), undefined);
    assert.equal(planTreeResume(state).ok, false);
  }
});

test("an automatic wake is withheld while paused or after a newer epoch", () => {
  assert.equal(
    shouldDeliverAutomaticWake({
      scheduledEpoch: 1,
      currentEpoch: 1,
      childPhase: "paused",
    }),
    false,
  );
  assert.equal(
    shouldDeliverAutomaticWake({
      scheduledEpoch: 1,
      currentEpoch: 1,
      runPhase: "paused",
    }),
    false,
  );
  // A callback scheduled before the fence reaches its send boundary after it.
  assert.equal(
    shouldDeliverAutomaticWake({
      scheduledEpoch: 0,
      currentEpoch: 1,
      childPhase: "running",
    }),
    false,
  );
  assert.equal(
    shouldDeliverAutomaticWake({
      scheduledEpoch: 2,
      currentEpoch: 2,
      childPhase: "running",
      runPhase: "running",
    }),
    true,
  );
});
