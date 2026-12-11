/**
 * Shared inactivity watchdog — pure clock/timer tests.
 *
 * The watch is the ONE activity bound used by Director and Build turns. These
 * tests pin the window rule, one-shot firing, renewal and cancellation.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createStallWatch,
  DEFAULT_STALL_TIMEOUT_MS,
  effectiveStallTimeoutMs,
  MAX_STALL_TIMEOUT_MS,
  MIN_STALL_TIMEOUT_MS,
  STALL_WINDOW_MARGIN_MS,
} from "./stall-watch.ts";

function clock() {
  let t = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const advance = (ms: number): void => {
    const target = t + ms;
    for (let guard = 0; guard < 100; guard += 1) {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, timer] = due;
      timers.delete(id);
      t = timer.at;
      timer.run();
    }
    t = target;
  };
  return {
    now: () => t,
    advance,
    setTimer(run: () => void, ms: number) {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(1, ms), run });
      return { cancel: () => timers.delete(id) };
    },
    pending: () => timers.size,
  };
}

test("the default window is 20 minutes and is raised to the shell cap + margin", () => {
  assert.equal(
    effectiveStallTimeoutMs(DEFAULT_STALL_TIMEOUT_MS, 900),
    DEFAULT_STALL_TIMEOUT_MS,
  );
  assert.equal(
    effectiveStallTimeoutMs(MIN_STALL_TIMEOUT_MS, 900),
    900_000 + STALL_WINDOW_MARGIN_MS,
  );
  assert.equal(
    effectiveStallTimeoutMs(MAX_STALL_TIMEOUT_MS * 10, 900),
    MAX_STALL_TIMEOUT_MS,
  );
});

test("silence fires onStall exactly once", () => {
  const c = clock();
  let stalls = 0;
  const watch = createStallWatch({
    timeoutMs: 61_000,
    shellMaxTimeoutSeconds: 1,
    now: c.now,
    setTimer: c.setTimer,
    onStall: () => {
      stalls += 1;
    },
  });
  c.advance(60_999);
  assert.equal(stalls, 0);
  c.advance(1);
  assert.equal(stalls, 1);
  c.advance(600_000);
  assert.equal(stalls, 1, "a fired watch never fires again");
  watch.cancel();
});

test("a note renews the full window", () => {
  const c = clock();
  let stalls = 0;
  const watch = createStallWatch({
    timeoutMs: 61_000,
    shellMaxTimeoutSeconds: 1,
    now: c.now,
    setTimer: c.setTimer,
    onStall: () => {
      stalls += 1;
    },
  });
  c.advance(30_000);
  watch.note();
  c.advance(30_000);
  assert.equal(stalls, 0, "the second 30 s starts from the note, not the start");
  c.advance(31_000);
  assert.equal(stalls, 1);
  watch.cancel();
});

test("cancel prevents a pending stall", () => {
  const c = clock();
  let stalls = 0;
  const watch = createStallWatch({
    timeoutMs: 61_000,
    shellMaxTimeoutSeconds: 1,
    now: c.now,
    setTimer: c.setTimer,
    onStall: () => {
      stalls += 1;
    },
  });
  c.advance(30_000);
  watch.cancel();
  c.advance(600_000);
  assert.equal(stalls, 0);
  assert.equal(c.pending(), 0);
});

test("the warning fires once before the stall and does not renew the window", () => {
  const c = clock();
  let warnings = 0;
  let stalls = 0;
  createStallWatch({
    timeoutMs: 61_000,
    shellMaxTimeoutSeconds: 1,
    now: c.now,
    setTimer: c.setTimer,
    warnAtFraction: 0.75,
    onWarning: () => {
      warnings += 1;
    },
    onStall: () => {
      stalls += 1;
    },
  });
  c.advance(45_750);
  assert.equal(warnings, 1);
  assert.equal(stalls, 0);
  c.advance(15_250);
  assert.equal(warnings, 1);
  assert.equal(stalls, 1);
});
