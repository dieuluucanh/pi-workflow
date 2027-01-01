/**
 * Workflow Extension — shared inactivity watchdog.
 *
 * A child turn is bounded by ACTIVITY, not by a wall-clock attempt budget: a
 * productive child may run as long as it keeps emitting events, while a child
 * that has gone silent is stopped. That is the difference between "this row is
 * big" and "this row is stuck", which a total deadline cannot tell apart.
 *
 * The window is never shorter than the effective shell cap plus one margin: a
 * legitimate long command (`workflow.shellGuard.maxTimeoutSeconds`, up to the
 * hard cap) must not be mistaken for silence. `effectiveStallTimeoutMs` is the
 * single rule; callers pass the session's effective shell cap and the watch
 * clamps up to it.
 *
 * Pure apart from the injected clock/timer, so tests drive it deterministically.
 */

import {
  DEFAULT_SHELL_MAX_TIMEOUT_SECONDS,
  HARD_MAX_SHELL_TIMEOUT_SECONDS,
} from "./shell-guard.ts";

/** Grace above the effective shell cap before silence is a stall. */
export const STALL_WINDOW_MARGIN_MS = 60_000;
/** Default silence window: 20 minutes. */
export const DEFAULT_STALL_TIMEOUT_MS = 20 * 60_000;
/** A shorter window is never meaningful: it would pre-empt normal thinking. */
export const MIN_STALL_TIMEOUT_MS = 60_000;
/** Upper bound keeps a misconfiguration from hiding a stall for a whole day. */
export const MAX_STALL_TIMEOUT_MS = 2 * 60 * 60_000;

/** A cancellable one-shot timer; the default uses an `unref()`ed Timeout. */
export interface StallTimer {
  cancel(): void;
}

export type StallTimerFactory = (run: () => void, ms: number) => StallTimer;

/**
 * The effective silence window. The configured value is clamped to the static
 * bounds, then raised when the session's shell cap (plus margin) is longer.
 * This is the ONE place the shell-cap rule lives.
 */
export function effectiveStallTimeoutMs(
  timeoutMs: number,
  shellMaxTimeoutSeconds: number = DEFAULT_SHELL_MAX_TIMEOUT_SECONDS,
): number {
  const configured = Number.isFinite(timeoutMs)
    ? Math.min(
        MAX_STALL_TIMEOUT_MS,
        Math.max(MIN_STALL_TIMEOUT_MS, Math.floor(timeoutMs)),
      )
    : DEFAULT_STALL_TIMEOUT_MS;
  const shellSeconds = Number.isFinite(shellMaxTimeoutSeconds)
    ? Math.min(
        HARD_MAX_SHELL_TIMEOUT_SECONDS,
        Math.max(1, Math.floor(shellMaxTimeoutSeconds)),
      )
    : DEFAULT_SHELL_MAX_TIMEOUT_SECONDS;
  const shellFloor = shellSeconds * 1_000 + STALL_WINDOW_MARGIN_MS;
  return Math.min(
    MAX_STALL_TIMEOUT_MS,
    Math.max(configured, shellFloor),
  );
}

export interface CreateStallWatchInput {
  /** Configured silence window; `effectiveStallTimeoutMs` is applied. */
  timeoutMs: number;
  /** The session's effective shell cap; the window is never shorter. */
  shellMaxTimeoutSeconds?: number;
  now?: () => number;
  setTimer?: StallTimerFactory;
  /**
   * Optional one-shot warning at this fraction of the window (0.1–0.95). The
   * warning itself is not activity; only a real child event renews the watch.
   */
  warnAtFraction?: number;
  onWarning?: () => void;
  onStall: () => void;
}

export interface StallWatch {
  /** Record one child event (or the turn start) and re-arm the timer. */
  note(at?: number): void;
  /** Stop watching permanently (turn settled, aborted or paused). */
  cancel(): void;
  /** The last observed activity timestamp. */
  lastActivityAt(): number;
  /** The effective window this watch uses. */
  windowMs(): number;
}

/** The default timer factory: one `unref()`ed timeout (never keeps the process alive). */
export const defaultStallTimer: StallTimerFactory = (run, ms) => {
  const timer = setTimeout(run, Math.max(1, ms));
  // SAFETY: Node's Timeout exposes `unref()`; a DOM-style numeric handle from
  // a non-Node host does not, and the optional call keeps it portable.
  (timer as unknown as { unref?: () => void }).unref?.();
  return { cancel: () => clearTimeout(timer) };
};

/**
 * Create one inactivity watch. `note()` is cheap and idempotent; the watch
 * fires `onStall` exactly once after `windowMs` without a note.
 */
export function createStallWatch(input: CreateStallWatchInput): StallWatch {
  const now = input.now ?? Date.now;
  const setTimer = input.setTimer ?? defaultStallTimer;
  const windowMs = effectiveStallTimeoutMs(
    input.timeoutMs,
    input.shellMaxTimeoutSeconds,
  );
  let finished = false;
  let timer: StallTimer | undefined;
  let warning: StallTimer | undefined;
  let last = now();

  const clearTimers = (): void => {
    timer?.cancel();
    timer = undefined;
    warning?.cancel();
    warning = undefined;
  };

  const arm = (): void => {
    clearTimers();
    if (finished) return;
    const fire = (): void => {
      if (finished) return;
      finished = true;
      clearTimers();
      try {
        input.onStall();
      } catch {
        /* the caller owns failure reporting; never crash the turn */
      }
    };
    const fraction = input.warnAtFraction;
    const warnMs =
      input.onWarning !== undefined &&
      typeof fraction === "number" &&
      Number.isFinite(fraction)
        ? Math.floor(windowMs * Math.min(0.95, Math.max(0.1, fraction)))
        : undefined;
    if (warnMs !== undefined) {
      warning = setTimer(() => {
        if (finished) return;
        try {
          input.onWarning?.();
        } catch {
          /* diagnostics are best-effort */
        }
      }, warnMs);
    }
    // Both timers start at the same instant: the warning is a one-shot
    // notification, never a renewal, so the stall still fires at `windowMs`.
    timer = setTimer(fire, windowMs);
  };

  arm();
  return {
    note(at?: number) {
      if (finished) return;
      last = at ?? now();
      arm();
    },
    cancel() {
      finished = true;
      clearTimers();
    },
    lastActivityAt: () => last,
    windowMs: () => windowMs,
  };
}
