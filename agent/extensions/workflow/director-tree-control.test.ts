/**
 * Director tree control — one capability matrix + one memory-only scope ledger.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  COMPACT_LIVE_PHASES,
  acquireTreeScope,
  availableTreeActions,
  createTreeControlState,
  isCompactLivePhase,
  nodeHeldBy,
  nodeHeldByAny,
  planTreeResume,
  reconcileTreeScope,
  recordTreePauseResult,
  releaseTreeScopes,
  resolveTreeAction,
  scopeAnchorMatches,
  scopeLabelsFor,
  scopeLabelsForAny,
  settleTreeScope,
  shouldDeliverAutomaticWake,
} from "./director-tree-control.ts";

test("the compact live-phase list is the one shared definition", () => {
  assert.deepEqual([...COMPACT_LIVE_PHASES], [
    "starting",
    "running",
    "pausing",
    "paused",
    "settling",
  ]);
  for (const phase of COMPACT_LIVE_PHASES) {
    assert.equal(isCompactLivePhase(phase), true, phase);
  }
  assert.equal(isCompactLivePhase("reported"), false);
  assert.equal(isCompactLivePhase("accepted"), false);
  assert.equal(isCompactLivePhase(undefined), false);
});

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

test("abort is whole-run on the direct child and child-scoped on a nested row", () => {
  const direct = resolveTreeAction({ action: "abort", rowKind: "direct" });
  assert.equal(direct.ok, true);
  const nested = resolveTreeAction({ action: "abort", rowKind: "nested" });
  assert.equal(nested.ok, true);
  if (nested.ok) assert.match(nested.reason, /nested session/i);
  const root = resolveTreeAction({ action: "abort", rowKind: "root" });
  assert.equal(root.ok, true, "the root aborts the whole run");
  if (root.ok) assert.match(root.reason, /whole Director run/i);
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
  assert.deepEqual(actions, ["pause", "abort", "steer"]);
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

test("a hold is found by any identity and prefers the enclosing scope", () => {
  const state = createTreeControlState();
  const global = acquireTreeScope(state, {
    kind: "global",
    anchor: "root",
    nodeKeys: ["s-build"],
  });
  const leaf = acquireTreeScope(state, {
    kind: "leaf",
    anchor: "build-node",
    nodeKeys: ["build-node"],
  });
  if (global.ok) settleTreeScope(state, global.scope.scopeId, true);
  if (leaf.ok) settleTreeScope(state, leaf.scope.scopeId, true);
  assert.equal(nodeHeldBy(state, "build-node"), leaf.ok ? leaf.scope : undefined);
  assert.equal(
    nodeHeldByAny(state, ["build-node", "s-build"])?.kind,
    "global",
  );
  assert.deepEqual(scopeLabelsForAny(state, ["build-node", "s-build"]), [
    "pause leaf:build-node",
    "Director-wide pause",
  ]);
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

test("a pause records only the nodes it actually suspended", () => {
  const state = createTreeControlState();
  const acq = acquireTreeScope(state, {
    kind: "subtree",
    anchor: "orch-1",
    nodeKeys: ["orch-1"],
  });
  assert.equal(acq.ok, true);
  if (!acq.ok) return;
  recordTreePauseResult(state, acq.scope.scopeId, "build-1", {
    ok: true,
    status: "settled",
  });
  recordTreePauseResult(state, acq.scope.scopeId, "build-2", {
    ok: true,
    status: "pausing",
    blocking: ["bash"],
  });
  recordTreePauseResult(state, acq.scope.scopeId, "build-3", {
    ok: false,
    reason: "refused",
  });
  recordTreePauseResult(state, acq.scope.scopeId, "build-4", {
    ok: true,
    status: "noop",
    reason: "already paused",
  });
  assert.deepEqual(acq.scope.suspendedKeys, ["build-1"]);
  assert.deepEqual([...acq.scope.blockingKeys].sort(), ["build-2", "build-3"]);
  assert.match(acq.scope.blockingDetail["build-2"] ?? "", /bash/);
  assert.equal(acq.scope.blockingDetail["build-4"], undefined);
});

test("a joined scope merges newly suspended keys and never drops old ones", () => {
  const state = createTreeControlState();
  const first = acquireTreeScope(state, {
    kind: "leaf",
    anchor: "a",
    nodeKeys: ["a"],
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  recordTreePauseResult(state, first.scope.scopeId, "a", {
    ok: true,
    status: "settled",
  });
  const second = acquireTreeScope(state, {
    kind: "leaf",
    anchor: "a",
    nodeKeys: ["b"],
    suspendedKeys: ["b"],
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.joined, true);
  assert.deepEqual(first.scope.suspendedKeys, ["a", "b"]);
});

test("a blocked scope is re-observed and settles only when proved", () => {
  const state = createTreeControlState();
  const acq = acquireTreeScope(state, {
    kind: "subtree",
    anchor: "orch",
    nodeKeys: ["orch"],
  });
  assert.equal(acq.ok, true);
  if (!acq.ok) return;
  recordTreePauseResult(state, acq.scope.scopeId, "build", {
    ok: true,
    status: "pausing",
    blocking: ["bash"],
  });
  assert.equal(acq.scope.state, "pausing");
  const before = planTreeResume(state, "orch");
  assert.equal(before.ok, false);
  assert.match(before.reason, /still pausing/);
  assert.equal(
    reconcileTreeScope(state, acq.scope.scopeId, {
      nodes: [{ key: "build", phase: "paused" }],
      directSettled: true,
    }),
    true,
  );
  assert.deepEqual(acq.scope.suspendedKeys, ["build"]);
  assert.deepEqual(acq.scope.blockingKeys, []);
  assert.equal(acq.scope.state, "paused");
});

test("a scope anchored at a session id matches its node-id row", () => {
  const state = createTreeControlState();
  const leaf = acquireTreeScope(state, {
    kind: "leaf",
    anchor: "s-build",
    nodeKeys: ["s-build"],
  });
  assert.equal(leaf.ok, true);
  if (leaf.ok) settleTreeScope(state, leaf.scope.scopeId, true);
  assert.equal(
    scopeAnchorMatches(leaf.ok ? leaf.scope : ({} as never), [
      "s-build",
      "build-node",
    ]),
    true,
  );
  const plan = planTreeResume(state, "build-node", ["s-build", "build-node"]);
  assert.equal(plan.ok, true);
  assert.equal(plan.scopes[0]?.anchor, "s-build");
});

test("a descendant target cannot release its enclosing subtree", () => {
  const state = createTreeControlState();
  const subtree = acquireTreeScope(state, {
    kind: "subtree",
    anchor: "s-orch",
    nodeKeys: ["s-orch", "build-1"],
  });
  const leaf = acquireTreeScope(state, {
    kind: "leaf",
    anchor: "build-1",
    nodeKeys: ["build-1"],
  });
  if (subtree.ok) settleTreeScope(state, subtree.scope.scopeId, true);
  if (leaf.ok) settleTreeScope(state, leaf.scope.scopeId, true);
  const plan = planTreeResume(state, "build-1");
  assert.equal(plan.ok, false);
  assert.deepEqual(plan.anchors, ["s-orch"]);
});

test("the Director-wide scope owns the root identity", () => {
  const state = createTreeControlState();
  const global = acquireTreeScope(state, {
    kind: "global",
    anchor: "root",
    nodeKeys: ["root", "orch-1"],
  });
  assert.equal(global.ok, true);
  if (global.ok) settleTreeScope(state, global.scope.scopeId, true);
  assert.deepEqual(scopeLabelsFor(state, "root"), ["Director-wide pause"]);
  assert.equal(nodeHeldByAny(state, ["root"])?.kind, "global");
});

test("a stale scope id from a released generation is refused and holds nothing", () => {
  const state = createTreeControlState();
  const first = acquireTreeScope(state, {
    kind: "leaf",
    anchor: "build-1",
    nodeKeys: ["build-1"],
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const staleId = first.scope.scopeId;
  assert.equal(nodeHeldBy(state, "build-1")?.scopeId, staleId);
  releaseTreeScopes(state, [first.scope]);
  // The released scope is gone; its old id reconciles nothing and holds no node.
  assert.equal(reconcileTreeScope(state, staleId, { nodes: [] }), false);
  assert.equal(nodeHeldBy(state, "build-1"), undefined);
  // A new pause gets a new generation id: it never aliases the released one.
  const second = acquireTreeScope(state, {
    kind: "leaf",
    anchor: "build-1",
    nodeKeys: ["build-1"],
  });
  assert.equal(second.ok, true);
  if (second.ok) assert.notEqual(second.scope.scopeId, staleId);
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
