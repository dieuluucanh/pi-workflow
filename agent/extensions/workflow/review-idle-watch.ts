/**
 * Workflow Extension — review idle clock.
 *
 * The reviewer pass is bounded by ACTIVITY, not by a wall-clock pass deadline.
 * A productive reviewer may take as long as it needs, while a reviewer whose
 * provider has gone silent is stopped after `windowMs` without a child event.
 *
 * This is deliberately separate from `createStallWatch()`: the review pass has
 * a short user-facing window (default 180 s), does not clamp to the shell cap,
 * and must ignore a long `review_bash` tool that is legitimately running (the
 * tool's own shell timeout is that bound). `toolStarted`/`toolEnded` pair by
 * `toolCallId`, so overlapping or out-of-order events cannot pin the watch open
 * or decrement below zero.
 *
 * Pure apart from the injected clock/timer, so tests drive it deterministically.
 */

import {
  defaultStallTimer,
  type StallTimer,
  type StallTimerFactory,
} from "./stall-watch.ts";

export interface ReviewIdleWatchInput {
  /** Silence window; `<= 0` disables the watch (never fires). */
  windowMs: number;
  now?: () => number;
  setTimer?: StallTimerFactory;
  /** Fired once with the last observed event type after true silence. */
  onIdle: (lastEvent: string) => void;
}

export interface ReviewIdleWatch {
  /** Record one child event and re-arm the window. */
  note(type: string, at?: number): void;
  /** Record a tool start; the watch does not expire while tools are in flight. */
  toolStarted(toolCallId: string, toolName?: string): void;
  /** Record a tool end. An unmatched/duplicate id is clamped, never negative. */
  toolEnded(toolCallId: string): void;
  /** Stop watching permanently and clear the in-flight set. */
  cancel(): void;
  /** The last event type observed ("" before any event). */
  lastEvent(): string;
  /** The effective window this watch uses. */
  windowMs(): number;
  /** How many tool executions are currently in flight (test visibility). */
  inFlight(): number;
}

/**
 * One review-pass inactivity watch. `note()` is cheap and idempotent; it fires
 * `onIdle` exactly once after `windowMs` with no event and no in-flight tool.
 */
export function createReviewIdleWatch(
  input: ReviewIdleWatchInput,
): ReviewIdleWatch {
  const setTimer = input.setTimer ?? defaultStallTimer;
  const windowMs = Number.isFinite(input.windowMs)
    ? Math.max(0, Math.floor(input.windowMs))
    : 0;
  const inFlight = new Set<string>();
  let closed = false;
  let fired = false;
  let last = "";
  let timer: StallTimer | undefined;

  const clear = (): void => {
    timer?.cancel();
    timer = undefined;
  };

  const arm = (): void => {
    clear();
    if (closed || fired || windowMs <= 0) return;
    timer = setTimer(() => {
      if (closed || fired) return;
      // A tool owns the bound while it runs: its own shell timeout is finite,
      // and a long test/build must never look like a silent provider.
      if (inFlight.size > 0) {
        arm();
        return;
      }
      fired = true;
      clear();
      try {
        input.onIdle(last);
      } catch {
        /* the caller owns failure reporting; never crash the pass */
      }
    }, windowMs);
  };

  arm();
  return {
    note(type: string) {
      if (closed) return;
      if (type) last = type;
      arm();
    },
    toolStarted(toolCallId: string) {
      if (closed || !toolCallId) return;
      inFlight.add(toolCallId);
      arm();
    },
    toolEnded(toolCallId: string) {
      if (closed) return;
      // Clamp: an end without a matching start (or a duplicate) is a no-op and
      // must never make the set size negative or suppress expiry forever.
      if (toolCallId) inFlight.delete(toolCallId);
      arm();
    },
    cancel() {
      closed = true;
      clear();
      inFlight.clear();
    },
    lastEvent: () => last,
    windowMs: () => windowMs,
    inFlight: () => inFlight.size,
  };
}
