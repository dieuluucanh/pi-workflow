/**
 * Director nested-run port — lease-carried state (pure).
 *
 * The port must never depend on a module-local map: the installed loader can
 * evaluate this file twice. State therefore lives on the lease object stamped
 * on the live session manager. These tests pin the compare-token behaviour, the
 * retained (non-destructive) cleanup claim, and successor isolation.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  NESTED_RUN_LEASE_KEY,
  attachNestedRunReader,
  claimNestedRunCleanup,
  hasNestedRunCleanup,
  publishNestedRunCleanup,
  readNestedRunLease,
  readNestedRunState,
  reserveNestedRunPort,
  revokeNestedRunPort,
  stampNestedRunLease,
  publishNestedRunTopology,
  readNestedRunTopologyTree,
  publishNestedRunControl,
  claimNestedRunControl,
  hasNestedRunControl,
  nestedResumeBlocker,
  projectNestedSelfPhase,
} from "./director-nested-run-port.ts";

test("a retained/paused child does not block resume; active work, a wake or a receipt does", () => {
  const base = {
    sampledAt: 1,
    pendingWork: true,
    pendingWake: false,
    identity: {},
  };
  assert.equal(nestedResumeBlocker(undefined), undefined);
  assert.equal(
    nestedResumeBlocker({ ...base, activeWork: false, owesReceipt: false }),
    undefined,
  );
  assert.equal(nestedResumeBlocker({ ...base, activeWork: true }), "active child");
  assert.equal(
    nestedResumeBlocker({ ...base, pendingWake: true }),
    "registered wake",
  );
  assert.equal(
    nestedResumeBlocker({ ...base, owesReceipt: true }),
    "owed receipt",
  );
});

test("the projector publishes a busy Planner and hides a genuinely idle one", () => {
  assert.deepEqual(
    projectNestedSelfPhase({
      role: "planner",
      paused: false,
      idle: false,
    }),
    { phase: "running", active: true, paused: false },
  );
  assert.deepEqual(
    projectNestedSelfPhase({
      role: "planner",
      paused: false,
      activeReview: true,
      idle: true,
    }),
    { phase: "running", active: true, paused: false },
  );
  assert.deepEqual(
    projectNestedSelfPhase({
      role: "planner",
      paused: false,
      idle: true,
    }),
    { phase: "idle", active: false, paused: false },
  );
  assert.deepEqual(
    projectNestedSelfPhase({
      role: "planner",
      paused: true,
      idle: false,
    }),
    { phase: "paused", active: false, paused: true },
  );
});

test("the projector keeps the Orchestrator native run phase between rows", () => {
  assert.deepEqual(
    projectNestedSelfPhase({
      role: "orchestrator",
      paused: false,
      idle: false,
      childPhase: "running",
      runPhase: "running",
    }),
    { phase: "running", active: true, paused: false },
  );
  assert.deepEqual(
    projectNestedSelfPhase({
      role: "orchestrator",
      paused: false,
      idle: false,
      runPhase: "running",
    }),
    { phase: "running", active: true, paused: false },
  );
  assert.deepEqual(
    projectNestedSelfPhase({
      role: "orchestrator",
      paused: false,
      idle: false,
      childPhase: "reported",
      runPhase: "running",
    }),
    { phase: "reported", active: false, paused: false },
  );
  assert.deepEqual(
    projectNestedSelfPhase({
      role: "orchestrator",
      paused: true,
      idle: false,
      childPhase: "running",
      runPhase: "running",
    }),
    { phase: "paused", active: false, paused: true },
  );
});

function manager(): Record<string, unknown> {
  return {};
}

test("the lease round-trips through the live manager under the versioned key", () => {
  const m = manager();
  const lease = reserveNestedRunPort("child-1");
  assert.equal(stampNestedRunLease(m, lease), true);
  assert.equal(readNestedRunLease(m), lease);
  assert.equal((m as Record<symbol, unknown>)[NESTED_RUN_LEASE_KEY], lease);
});

test("a frozen manager refuses the lease so creation fails closed", () => {
  const lease = reserveNestedRunPort("child-1");
  assert.equal(stampNestedRunLease(Object.freeze({}), lease), false);
});

test("attach and read require the same usable lease", () => {
  const lease = reserveNestedRunPort("child-1");
  assert.equal(
    attachNestedRunReader(lease, () => ({
      sampledAt: 1,
      pendingWork: true,
      pendingWake: false,
      identity: {},
    })),
    true,
  );
  assert.equal(readNestedRunState(lease)?.pendingWork, true);
  assert.equal(revokeNestedRunPort(lease), true);
  assert.equal(readNestedRunState(lease), undefined);
  assert.equal(
    attachNestedRunReader(lease, () => undefined),
    false,
    "a revoked lease can never re-attach",
  );
});

test("cleanup is retained across a failed drain and re-observed on retry", async () => {
  const lease = reserveNestedRunPort("child-1");
  let drains = 0;
  assert.equal(
    publishNestedRunCleanup(lease, {
      drain: async () => {
        drains += 1;
        throw new Error("still running");
      },
    }),
    true,
  );
  assert.equal(hasNestedRunCleanup(lease), true);
  const first = claimNestedRunCleanup(lease);
  assert.ok(first?.drain);
  await assert.rejects(first.drain());
  // Still reachable: a failed release is never reported as success.
  assert.equal(hasNestedRunCleanup(lease), true);
  const second = claimNestedRunCleanup(lease);
  assert.ok(second?.drain);
  await assert.rejects(second.drain());
  assert.equal(drains, 1, "the drain is single-flight; a retry re-observes it");
});

test("a replacement lease is isolated from the revoked one", () => {
  const oldLease = reserveNestedRunPort("child-1");
  attachNestedRunReader(oldLease, () => ({
    sampledAt: 1,
    pendingWork: true,
    pendingWake: false,
    identity: {},
  }));
  assert.equal(revokeNestedRunPort(oldLease), true);

  const next = reserveNestedRunPort("child-1");
  const m = manager();
  stampNestedRunLease(m, next);
  attachNestedRunReader(readNestedRunLease(m), () => ({
    sampledAt: 2,
    pendingWork: true,
    pendingWake: false,
    identity: {},
  }));
  assert.equal(revokeNestedRunPort(oldLease), false);
  assert.equal(readNestedRunState(next)?.sampledAt, 2);
});

test("owner topology round-trips and flattens hop by hop", () => {
  const top = reserveNestedRunPort("orch-1");
  const build = reserveNestedRunPort("build-1");
  const reviewer = reserveNestedRunPort("rev-1");

  publishNestedRunTopology(top, () => ({
    sampledAt: 1,
    self: {
      sessionId: "orch-1",
      nodeId: "node-orch",
      role: "orchestrator",
      depth: 0,
      phase: "running",
      active: true,
      sampledAt: 1,
    },
    children: [
      {
        key: "build-1",
        sessionId: "build-1",
        nodeId: "builder-node",
        role: "builder",
        phase: "running",
        active: true,
      },
    ],
  }));
  // Build is a leaf, but it may still publish its own (empty) topology.
  publishNestedRunTopology(build, () => ({
    sampledAt: 1,
    self: {
      sessionId: "build-1",
      role: "builder",
      depth: 0,
      phase: "running",
      active: true,
      sampledAt: 1,
    },
    children: [],
  }));
  publishNestedRunTopology(reviewer, () => undefined);

  const tree = readNestedRunTopologyTree(top);
  assert.deepEqual(
    tree.map((node) => [node.sessionId, node.role, node.depth]),
    [
      ["orch-1", "orchestrator", 0],
      ["build-1", "builder", 1],
    ],
  );
  assert.equal(tree[1]?.parentSessionId, "orch-1");
  assert.equal(tree[1]?.nodeId, "builder-node");
  assert.equal(tree[1]?.key, "builder-node");
  // A revoked lease is a miss, never another child's state.
  assert.equal(revokeNestedRunPort(top), true);
  assert.deepEqual(readNestedRunTopologyTree(top), []);
});

test("topology is bounded by depth and never cycles", () => {
  const a = reserveNestedRunPort("a");
  const b = reserveNestedRunPort("b");
  const topologyOf = (id: string, child?: string) => () => ({
    sampledAt: 1,
    self: {
      sessionId: id,
      role: "orchestrator" as const,
      depth: 0,
      phase: "running",
      active: true,
      sampledAt: 1,
    },
    children: child
      ? [
          {
            key: child,
            sessionId: child,
            role: "builder" as const,
            phase: "running",
            active: true,
            children: [
              {
                key: id,
                sessionId: id,
                role: "orchestrator" as const,
                phase: "running",
                active: true,
              },
            ],
          },
        ]
      : [],
  });
  publishNestedRunTopology(a, topologyOf("a", "b"));
  publishNestedRunTopology(b, topologyOf("b", "a"));
  const tree = readNestedRunTopologyTree(a, 3);
  assert.equal(new Set(tree.map((node) => node.sessionId)).size, tree.length);
  assert.ok(tree.length <= 4);
});

test("control is claimed only while the exact lease is usable", () => {
  const lease = reserveNestedRunPort("child-1");
  const control = {
    pause: async () => ({ ok: true as const, status: "settled" as const }),
    abort: async () => ({ ok: true as const, status: "aborted" as const }),
  };
  assert.equal(publishNestedRunControl(lease, control), true);
  assert.equal(claimNestedRunControl(lease), control);
  assert.equal(hasNestedRunControl(lease), true);
  revokeNestedRunPort(lease);
  assert.equal(claimNestedRunControl(lease), undefined);
  assert.equal(publishNestedRunControl(lease, control), false);
});

test("a leaf abort stops only the leaf; the root keeps its custody", async () => {
  const root = reserveNestedRunPort("root-1");
  const leafLease = reserveNestedRunPort("leaf-1");
  let leafAborts = 0;
  let rootAborts = 0;
  publishNestedRunControl(root, {
    abort: async () => {
      rootAborts += 1;
      return { ok: true as const, status: "aborted" as const };
    },
  });
  publishNestedRunControl(leafLease, {
    abort: async () => {
      leafAborts += 1;
      return { ok: true as const, status: "aborted" as const };
    },
  });
  const leaf = claimNestedRunControl(leafLease);
  assert.ok(leaf?.abort);
  const result = await leaf.abort!();
  assert.deepEqual(result, { ok: true, status: "aborted" });
  assert.equal(leafAborts, 1, "the leaf stopped exactly once");
  assert.equal(rootAborts, 0, "the leaf abort never aborts the root");
  assert.equal(hasNestedRunControl(root), true, "the root keeps its custody");
  revokeNestedRunPort(leafLease);
  revokeNestedRunPort(root);
});
