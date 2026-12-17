/**
 * Exact durable snapshot equality (plan row 20).
 *
 * The equality base is the canonical payload string plus the branch identity;
 * it is advanced only after a successful append. These tests pin the pure
 * decision, including the retry-after-failed-append rule (the caller leaves the
 * base stale, so `shouldAppendSnapshot` returns true again).
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  branchIdentity,
  shouldAppendSnapshot,
  snapshotKey,
} from "./orchestrator-snapshot.ts";

const payload = { todos: [{ ref: "1", text: "row" }], run: null };

test("first persist appends", () => {
  assert.equal(shouldAppendSnapshot(undefined, "3:e3", snapshotKey(payload)), true);
});

test("identical payload on the same branch is skipped", () => {
  const key = snapshotKey(payload);
  assert.equal(
    shouldAppendSnapshot({ key, identity: "3:e3" }, "3:e3", key),
    false,
  );
});

test("a changed payload appends", () => {
  const key = snapshotKey(payload);
  const changed = snapshotKey({ ...payload, todos: [] });
  assert.equal(
    shouldAppendSnapshot({ key, identity: "3:e3" }, "3:e3", changed),
    true,
  );
});

test("a branch change appends even for an identical payload", () => {
  const key = snapshotKey(payload);
  assert.equal(
    shouldAppendSnapshot({ key, identity: "3:e3" }, "4:e4", key),
    true,
  );
});

test("a failed append never advances the base, so the retry appends", () => {
  const key = snapshotKey(payload);
  const base = { key, identity: "3:e3" };
  // The caller only assigns `base` after `appendEntry` returns. Simulate a
  // throw: the old base (or none) is still in place, so the next call appends.
  assert.equal(shouldAppendSnapshot(undefined, "3:e3", key), true);
  assert.equal(shouldAppendSnapshot(base, "3:e3", snapshotKey(payload)), false);
});

test("the canonical key is deterministic and byte-identical", () => {
  assert.equal(snapshotKey(payload), snapshotKey(payload));
  assert.notEqual(snapshotKey(payload), snapshotKey({ ...payload, run: 1 }));
});

test("branch identity includes workflow payloads so workflow-only branches differ", () => {
  const branch = [
    { type: "message", id: "e1" },
    { type: "workflow", customType: "workflow", id: "w1", data: { state: "a" } },
    { type: "message", id: "e2" },
  ];
  const rewind = [
    { type: "message", id: "e1" },
    { type: "workflow", customType: "workflow", id: "w0", data: { state: "b" } },
    { type: "message", id: "e2" },
  ];
  assert.notEqual(branchIdentity(branch), branchIdentity(rewind));
  // Volatile host ids/timestamps do not change the durable identity.
  assert.equal(
    branchIdentity([
      { type: "message", id: "e1" },
      { type: "workflow", customType: "workflow", id: "w9", data: { state: "a" }, at: 99 },
      { type: "message", id: "e2" },
    ]),
    branchIdentity(branch),
  );
  // A real branch change does.
  assert.notEqual(
    branchIdentity([...branch, { type: "message", id: "e3" }]),
    branchIdentity(branch),
  );
  assert.equal(branchIdentity(undefined), "unknown");
});
