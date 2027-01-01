/**
 * Review idle clock — the pass must be bounded by ACTIVITY, not wall clock.
 *
 * It fires only after `windowMs` with no child event and no in-flight tool;
 * every `note`/tool event re-arms it. A long `review_bash` never counts as
 * silence, and an unmatched tool end can never pin the watch open.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { createReviewIdleWatch } from "./review-idle-watch.ts";
import { makeFakeClock } from "./test-support.ts";

function makeWatch(windowMs: number) {
  const clock = makeFakeClock();
  const fired: string[] = [];
  const watch = createReviewIdleWatch({
    windowMs,
    now: clock.now,
    setTimer: clock.setTimer,
    onIdle: (last) => fired.push(last),
  });
  return { clock, fired, watch };
}

test("events inside the window keep the pass alive indefinitely", () => {
  const { clock, fired, watch } = makeWatch(100);
  for (let i = 0; i < 10; i += 1) {
    clock.advance(60);
    watch.note("message_update");
  }
  assert.deepEqual(fired, []);
});

test("true silence fires once and reports the last event", () => {
  const { clock, fired, watch } = makeWatch(100);
  watch.note("message_update");
  clock.advance(99);
  assert.deepEqual(fired, []);
  clock.advance(1);
  assert.deepEqual(fired, ["message_update"]);
  clock.advance(1_000);
  assert.equal(fired.length, 1);
});

test("in-flight tools suppress expiry; ends re-arm; unmatched ends clamp", () => {
  const { clock, fired, watch } = makeWatch(100);
  watch.note("tool_execution_start");
  watch.toolStarted("a");
  watch.toolStarted("b");
  assert.equal(watch.inFlight(), 2);
  clock.advance(150);
  assert.deepEqual(fired, []);
  watch.toolEnded("a");
  clock.advance(150);
  assert.deepEqual(fired, []);
  watch.toolEnded("b");
  assert.equal(watch.inFlight(), 0);
  clock.advance(100);
  assert.deepEqual(fired, ["tool_execution_start"]);
  // After firing, duplicates are inert.
  watch.toolEnded("b");
  assert.equal(watch.inFlight(), 0);
});

test("an out-of-order end never decrements below zero", () => {
  const { clock, fired, watch } = makeWatch(100);
  watch.note("message_update");
  watch.toolEnded("ghost");
  assert.equal(watch.inFlight(), 0);
  watch.toolStarted("x");
  watch.toolEnded("x");
  watch.toolEnded("x");
  assert.equal(watch.inFlight(), 0);
  clock.advance(100);
  assert.deepEqual(fired, ["message_update"]);
});

test("window 0 disables the watch", () => {
  const { clock, fired } = makeWatch(0);
  clock.advance(1_000_000);
  assert.deepEqual(fired, []);
});

test("cancel is terminal and preserves lastEvent", () => {
  const { clock, fired, watch } = makeWatch(100);
  watch.note("message_update");
  watch.cancel();
  clock.advance(1_000);
  assert.deepEqual(fired, []);
  assert.equal(watch.lastEvent(), "message_update");
});
