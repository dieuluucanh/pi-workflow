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

test("a busy parent keeps the decision and it lands at the next idle boundary", () => {
  const h = harness({ idle: false });
  h.continuity.wake({
    key: KEY,
    fingerprint: "f1",
    send: () => h.sent.push("wake"),
    nudge: "review row 1",
  });
  h.fireLast();
  assert.deepEqual(h.sent, ["wake"], "no nudge while the parent is busy");
  assert.equal(h.exhausted.length, 0, "being busy does not consume the budget");
  // A new timer was armed for the same decision.
  assert.equal(h.timers.length, 2);
  h.setIdle(true);
  h.fireLast();
  assert.deepEqual(h.sent, ["wake", "review row 1"]);
});

test("park hides the decision from pending and resumeParked re-arms once without a duplicate send", () => {
  const h = harness({ maxRetries: 2 });
  h.continuity.wake({
    key: KEY,
    fingerprint: "f1",
    send: () => h.sent.push("wake"),
    nudge: "nudge",
  });
  assert.deepEqual(h.sent, ["wake"]);
  const record = h.continuity.pending();
  assert.ok(record);
  h.continuity.park();
  assert.equal(h.continuity.pending(), undefined, "parked is not an active wake");
  assert.deepEqual(h.continuity.parked(), record, "parked record is retained exactly");
  assert.equal(h.timers[0]?.cancelled, true, "the parked timer is cancelled");
  h.fireLast();
  assert.deepEqual(h.sent, ["wake"], "a parked decision never fires a nudge");

  assert.equal(h.continuity.resumeParked(), true);
  assert.deepEqual(h.continuity.pending(), record, "the exact decision is active again");
  assert.equal(h.continuity.parked(), undefined);
  assert.deepEqual(h.sent, ["wake"], "resume does not send the initial wake again");
  h.fireLast();
  assert.deepEqual(h.sent, ["wake", "nudge"], "the re-armed bounded nudge lands once");
});

test("parking is a no-op with no decision, and cancel drops a parked decision", () => {
  const h = harness();
  h.continuity.park();
  assert.equal(h.continuity.parked(), undefined);
  assert.equal(h.continuity.resumeParked(), false);

  h.continuity.wake({
    key: KEY,
    fingerprint: "f1",
    send: () => h.sent.push("wake"),
    nudge: "nudge",
  });
  h.continuity.park();
  h.continuity.cancel();
  assert.equal(h.continuity.pending(), undefined);
  assert.equal(h.continuity.parked(), undefined);
  assert.equal(h.continuity.resumeParked(), false);
  h.fireLast();
  assert.deepEqual(h.sent, ["wake"]);
});

// A05: a throwing transport is one FAILED delivery, not a lost decision and
// not a crashed timer callback. The bounded retries still run and exhaustion
// remains actionable exactly once.
test("a throwing send is bounded and still exhausts once", () => {
  const exhausted: Array<{ key: ContinuityKey; attempts: number }> = [];
  const timers: Array<{ run: () => void; cancelled: boolean }> = [];
  const continuity = createOrchestratorContinuity({
    send: () => {
      throw new Error("transport down");
    },
    isIdle: () => true,
    delayMs: 10,
    maxRetries: 1,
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
  assert.doesNotThrow(() =>
    continuity.wake({
      key: KEY,
      fingerprint: "f1",
      send: () => {
        throw new Error("wake transport down");
      },
      nudge: "nudge",
    }),
  );
  const fire = () => {
    const timer = timers[timers.length - 1];
    assert.ok(timer);
    if (!timer.cancelled) timer.run();
  };
  assert.doesNotThrow(fire); // nudge attempt throws, but is bounded
  assert.doesNotThrow(fire); // exhaustion
  assert.equal(exhausted.length, 1);
  assert.equal(exhausted[0]?.attempts, 1);
  assert.equal(continuity.pending(), undefined);
});
