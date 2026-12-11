/**
 * Workflow Extension — role-neutral child turn boundary.
 *
 * A parent must not block for the whole child turn: it reserves the attempt,
 * subscribes BEFORE prompting, then lets completion arrive as a settled event.
 * A late or duplicate callback for an older attempt/turn must never win.
 *
 * A turn is bounded by ACTIVITY, never by a wall-clock attempt budget. The
 * shared stall watch stops a child that has emitted no event for the effective
 * silence window; a productive child may run as long as it keeps working.
 *
 * This module owns only that shared mechanics. It has no evidence, acceptance,
 * retention or Director milestone semantics: the callers keep their own ledgers
 * and decide what a settlement means.
 */

import {
  createStallWatch,
  type StallTimerFactory,
  type StallWatch,
} from "./stall-watch.ts";

/** One admitted turn: a fresh child attempt, or a warm reply within it. */
export interface ChildTurnAttempt {
  attemptId: string;
  /** Distinct per prompt/answer; a stale callback carries an older token. */
  turnToken: string;
}

export type ChildTurnOutcome =
  | { kind: "settled"; attemptId: string; turnToken: string }
  | { kind: "rejected"; attemptId: string; turnToken: string; error: string }
  | { kind: "aborted"; attemptId: string; turnToken: string }
  | {
      kind: "stalled";
      attemptId: string;
      turnToken: string;
      /** Milliseconds since the last observed child event. */
      silentMs: number;
      lastEventAt: number;
    };

export interface ChildTurnHandle {
  readonly attempt: ChildTurnAttempt;
  /** Resolves exactly once. Never rejects. */
  readonly outcome: Promise<ChildTurnOutcome>;
  /** Cancel the turn; resolves the outcome as `aborted` when still pending. */
  abort(): Promise<void>;
}

/**
 * The event kinds that end a turn. Shared with the Build controller so both
 * paths agree on when a prompt stopped being "running".
 */
export function childTurnEventKind(type: unknown): "settled" | undefined {
  return type === "agent_settled" ? "settled" : undefined;
}

/** The narrowest handle a turn needs; a test double may omit `subscribe`. */
export interface ChildTurnHandleSource {
  subscribe?: (listener: (event: unknown) => void) => () => void;
  prompt(text: string): Promise<void>;
  abort(): Promise<void>;
  /** Host-only: append the admitted turn binding before the prompt. */
  appendTurnBinding?(binding: unknown): boolean;
}

export interface StartChildTurnInput {
  child: ChildTurnHandleSource;
  text: string;
  attempt: ChildTurnAttempt;
  /**
   * Silence bound. A turn with no event for the effective window is aborted
   * and settles `stalled`; it is never a total-attempt deadline.
   */
  stallTimeoutMs: number;
  /** The session's effective shell cap; the silence window never undercuts it. */
  shellMaxTimeoutSeconds?: number;
  /** Optional one-shot warning before the abort (default 75% of the window). */
  warnAtFraction?: number;
  onWarning?: () => void;
  /** Diagnostic-only sink; never authority. */
  onEvent?: (event: unknown) => void;
  /** Test seam; production uses Date.now and a real Timeout. */
  now?: () => number;
  setTimer?: StallTimerFactory;
}

/**
 * Reserve-and-launch one turn and return immediately. The caller persists the
 * admission before calling this and decides what to do with the outcome.
 */
export function startChildTurn(input: StartChildTurnInput): ChildTurnHandle {
  const { attempt } = input;
  let finished = false;
  let aborting = false;
  let watch: StallWatch | undefined;
  let unsubscribe: (() => void) | undefined;
  let resolveOutcome: (value: ChildTurnOutcome) => void = () => {};

  const outcome = new Promise<ChildTurnOutcome>((resolve) => {
    resolveOutcome = resolve;
  });

  const finish = (value: ChildTurnOutcome): void => {
    if (finished) return;
    finished = true;
    watch?.cancel();
    watch = undefined;
    try {
      unsubscribe?.();
    } catch {
      /* ignore */
    }
    unsubscribe = undefined;
    resolveOutcome(value);
  };

  const handle: ChildTurnHandle = {
    attempt,
    outcome,
    async abort() {
      aborting = true;
      try {
        await input.child.abort();
      } catch {
        /* cancellation is best-effort */
      }
      finish({ kind: "aborted", ...attempt });
    },
  };

  // Subscribe BEFORE prompting: a child can settle synchronously inside
  // `prompt()`, and that settle must not be lost.
  const subscribe = input.child.subscribe;
  try {
    if (typeof subscribe !== "function") throw new Error("no subscribe");
    unsubscribe = subscribe((event: unknown) => {
      const record =
        event && typeof event === "object"
          ? (event as Record<string, unknown>)
          : undefined;
      if (!record) return;
      watch?.note();
      if (input.onEvent !== undefined) {
        try {
          input.onEvent(event);
        } catch {
          /* diagnostics are best-effort */
        }
      }
      if (childTurnEventKind(record.type) === "settled") {
        finish({ kind: "settled", ...attempt });
      }
    });
  } catch {
    unsubscribe = undefined;
  }

  const now = input.now ?? Date.now;
  watch = createStallWatch({
    timeoutMs: input.stallTimeoutMs,
    ...(input.shellMaxTimeoutSeconds === undefined
      ? {}
      : { shellMaxTimeoutSeconds: input.shellMaxTimeoutSeconds }),
    ...(input.warnAtFraction === undefined
      ? {}
      : { warnAtFraction: input.warnAtFraction }),
    ...(input.onWarning === undefined ? {} : { onWarning: input.onWarning }),
    now,
    ...(input.setTimer === undefined ? {} : { setTimer: input.setTimer }),
    onStall: () => {
      if (finished) return;
      const lastEventAt = watch?.lastActivityAt() ?? now();
      const silentMs = Math.max(0, now() - lastEventAt);
      aborting = true;
      void input.child.abort();
      finish({ kind: "stalled", ...attempt, silentMs, lastEventAt });
    },
  });

  let launched: Promise<void>;
  try {
    launched = input.child.prompt(input.text);
  } catch (error: unknown) {
    finish({
      kind: "rejected",
      ...attempt,
      error: error instanceof Error ? error.message : String(error),
    });
    return handle;
  }
  void launched.then(
    () => {
      // A prompt that resolves without `agent_settled` is still a finished
      // turn; the caller's settlement read decides whether it produced a
      // valid record. Do not invent one here.
      if (!finished && !aborting) finish({ kind: "settled", ...attempt });
    },
    (error: unknown) => {
      finish({
        kind: "rejected",
        ...attempt,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );

  return handle;
}
