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
} from "./director-nested-run-port.ts";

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
