/**
 * Bounded parent continuity (pure): a wake is not an acknowledgement.
 *
 * Injected scheduler/clock, so no real timer or provider is involved.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createOrchestratorContinuity,
  type ContinuityKey,
} from "./orchestrator-continuity.ts";

const KEY: ContinuityKey = {
  sessionGeneration: "g1",
  runId: "run-1",
  rowRef: "1",
  attemptId: "a1",
  revision: 3,
  actionKind: "settled",
};

function harness(options: { idle?: boolean; maxRetries?: number } = {}) {
  const sent: string[] = [];
  const timers: Array<{ run: () => void; cancelled: boolean }> = [];
  const exhausted: Array<{ key: ContinuityKey; attempts: number }> = [];
  let idle = options.idle ?? true;
  const continuity = createOrchestratorContinuity({
    send: (text) => sent.push(text),
    isIdle: () => idle,
    delayMs: 10,
    maxRetries: options.maxRetries ?? 2,
    schedule: (run) => {
      const entry = { run, cancelled: false };
      timers.push(entry);
      return {
        cancel: () => {
          entry.cancelled = true;
        },
      };
    },
    onExhausted: (key, attempts) => exhausted.push({ key, attempts }),
  });
  return {
    continuity,
    sent,
    timers,
    exhausted,
    setIdle: (value: boolean) => {
      idle = value;
    },
    fireLast() {
      const timer = timers[timers.length - 1];
      assert.ok(timer);
      if (!timer.cancelled) timer.run();
    },
  };
}

test("a wake sends once, then a bounded number of nudges, then exhausts once", () => {
  const h = harness({ maxRetries: 2 });
  h.continuity.wake({
    key: KEY,
    fingerprint: "f1",
    send: () => h.sent.push("wake"),
    nudge: "nudge",
  });
  assert.deepEqual(h.sent, ["wake"]);
  h.fireLast(); // nudge 1
  assert.deepEqual(h.sent, ["wake", "nudge"]);
  h.fireLast(); // nudge 2
  assert.deepEqual(h.sent, ["wake", "nudge", "nudge"]);
  h.fireLast(); // exhausted
  assert.equal(h.exhausted.length, 1);
  assert.equal(h.exhausted[0]?.attempts, 2);
  assert.equal(h.continuity.pending(), undefined);
});

test("no nudge while the parent is busy", () => {
  const h = harness();
  h.setIdle(false);
  h.continuity.wake({
    key: KEY,
    fingerprint: "f1",
    send: () => h.sent.push("wake"),
    nudge: "nudge",
  });
  h.fireLast();
  assert.deepEqual(h.sent, ["wake"]);
});

test("progress or cancellation clears the pending nudges", () => {
  const h = harness();
  h.continuity.wake({
    key: KEY,
    fingerprint: "f1",
    send: () => h.sent.push("wake"),
    nudge: "nudge",
  });
  h.continuity.observeProgress("f1");
  assert.ok(h.continuity.pending(), "unchanged progress keeps it armed");
  h.continuity.observeProgress("f2");
  assert.equal(h.continuity.pending(), undefined);
  h.fireLast();
  assert.deepEqual(h.sent, ["wake"], "a cleared nudge never fires");

  const other = harness();
  other.continuity.wake({
    key: KEY,
    fingerprint: "f1",
    send: () => other.sent.push("wake"),
    nudge: "nudge",
  });
  other.continuity.cancel();
  other.fireLast();
  assert.deepEqual(other.sent, ["wake"]);
});

test("a new decision supersedes the old key and the stale timer is cancelled", () => {
  const h = harness();
  h.continuity.wake({
    key: KEY,
    fingerprint: "f1",
    send: () => h.sent.push("first"),
    nudge: "old nudge",
  });
  const old = h.timers[0];
  h.continuity.wake({
    key: { ...KEY, attemptId: "a2", revision: 4 },
    fingerprint: "f2",
    send: () => h.sent.push("second"),
    nudge: "new nudge",
  });
  assert.equal(old?.cancelled, true, "the previous timer was cancelled");
  h.fireLast();
  assert.deepEqual(h.sent, ["first", "second", "new nudge"]);
});
