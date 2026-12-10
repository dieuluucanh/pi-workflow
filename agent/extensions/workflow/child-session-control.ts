/**
 * Workflow Extension — raw child-session control calls.
 *
 * ONLY the raw calls live here. The phase policy (pause, queue, refuse) stays
 * with each caller: `orchestrator-child-controller.ts` keeps its `deliver`
 * behaviour and the Director path mirrors it. In particular there is no
 * `isStreaming ? prompt : followUp` "steer" branch: `child.prompt` already
 * auto-steers while streaming (`in-process-child.ts`), and `followUp` would
 * start or queue a turn while the controller is still `paused`.
 *
 * `waitForChildPauseSettlement` resolves immediately when the child is not
 * streaming — the normal case after a pause, because the awaited `prompt()`
 * already returned. Only a still-streaming child subscribes to
 * `agent_settled { aborted: true }`, bounded by an `unref()`ed timer. A `false`
 * result means the pause is still settling: the caller must not prompt.
 */

/** The narrow surface these calls need from an in-process child session. */
export interface ChildSessionControl {
  prompt(text: string): Promise<void>;
  followUp(text: string): Promise<void>;
  abort(): Promise<void>;
  /** Optional: a stub without it is treated as not streaming. */
  isStreaming?(): boolean;
  subscribe?(listener: (event: unknown) => void): () => void;
}

export const DEFAULT_CHILD_PAUSE_SETTLE_MS = 5_000;

/**
 * Typed evidence for a cooperative stop request. It is NOT a phase: the caller
 * maps it to a node label and decides whether a resume is legal.
 */
export type ChildStopEvidence =
  | { status: "settled" }
  | { status: "pausing"; blocking: readonly string[] }
  | { status: "unconfirmed" };

export interface RequestChildStopOptions {
  /** Bound on the acknowledgement wait (default 5s). */
  timeoutMs?: number;
  /** In-flight tool names, when the handle can report them. */
  pendingToolCalls?: () => readonly string[];
  /** False when a newer turn/attempt/lease already owns the child. */
  isCurrent?: () => boolean;
}

export interface ChildStopRequest {
  /** Resolves once settled, or once the bound expires with typed evidence. */
  evidence: Promise<ChildStopEvidence>;
  /**
   * Resolves true iff a late `agent_settled` eventually proves the stop. The
   * caller can upgrade a `pausing` display without re-requesting the stop.
   */
  settledLater: Promise<boolean>;
  /** Stop waiting for the late acknowledgement (idempotent). */
  dispose(): void;
}

/**
 * Request one cooperative stop and report typed evidence.
 *
 * Subscribe BEFORE the request so a sync settle cannot be missed. The raw
 * `abort()` is never awaited unbounded: some tools ignore the signal. A
 * timeout is reported as `pausing`/`unconfirmed`, never as success, and never
 * escalates into a dispose or a kill.
 */
export function requestChildStop(
  child: ChildSessionControl,
  opts: RequestChildStopOptions = {},
): ChildStopRequest {
  const streaming = (): boolean => child.isStreaming?.() === true;
  const current = (): boolean => opts.isCurrent?.() !== false;
  let dispose = (): void => {};

  const evidence = new Promise<ChildStopEvidence>((resolve) => {
    // A child that is already idle owns no run to acknowledge. Request the
    // stop and settle without touching the event stream: a subscription here
    // would displace an owner's own listener on a single-slot handle and is
    // never needed when there is nothing streaming.
    if (!streaming()) {
      void abortChildSession(child).catch(() => undefined);
      resolve({ status: "settled" });
      return;
    }
    let done = false;
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: ChildStopEvidence): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(value);
    };
    try {
      unsubscribe = child.subscribe?.((event) => {
        const record =
          event && typeof event === "object"
            ? (event as Record<string, unknown>)
            : undefined;
        if (record?.type !== "agent_settled") return;
        if (!current()) return finish({ status: "unconfirmed" });
        finish({ status: "settled" });
      });
    } catch {
      /* a handle without events still gets the bounded wait below */
    }
    const timeout =
      typeof opts.timeoutMs === "number" && opts.timeoutMs > 0
        ? Math.max(250, Math.trunc(opts.timeoutMs))
        : DEFAULT_CHILD_PAUSE_SETTLE_MS;
    timer = setTimeout(() => {
      if (!current()) return finish({ status: "unconfirmed" });
      if (!streaming()) return finish({ status: "settled" });
      let blocking: readonly string[] = [];
      try {
        blocking = [...(opts.pendingToolCalls?.() ?? [])];
      } catch {
        blocking = [];
      }
      finish({ status: "pausing", blocking });
      // A timeout is not final; keep one bounded late-ack listener so the
      // caller can upgrade its display without requesting a second stop.
      try {
        armLateAck?.();
      } catch {
        /* a handle without events simply never upgrades */
      }
    }, timeout);
    // SAFETY: Node's Timeout exposes `unref()`; a DOM-style numeric handle from
    // a non-Node host does not, so the optional call is guarded here.
    (timer as unknown as { unref?: () => void }).unref?.();
    dispose = (): void => {
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      try {
        unsubscribe?.();
      } catch {
        /* an unsubscribe refusal must not change the outcome */
      }
    };
    // Request the stop only after the subscription and timer are armed.
    //
    // The SDK's `AgentSession.abort()` resolves only after `waitForIdle()`, so
    // an acknowledged abort IS the verified idle boundary: in-flight tools are
    // awaited, not killed. That is why the acknowledgement settles here; a
    // host whose abort returns early still hits the bounded timer below, which
    // reports `pausing` (with the blocking tools) instead of success.
    void abortChildSession(child)
      .then(() => {
        if (!current()) return finish({ status: "unconfirmed" });
        finish({ status: "settled" });
      })
      .catch(() => undefined);
  });

  // One fenced late-acknowledgement subscription. It is armed ONLY when the
  // bounded wait timed out: subscribing eagerly would displace an owner's own
  // listener on a single-slot handle even for a stop that settled at once.
  let armLateAck: (() => void) | undefined;
  const settledLater = new Promise<boolean>((resolve) => {
    armLateAck = () => {
      const unsubscribe = child.subscribe?.((event) => {
        const record =
          event && typeof event === "object"
            ? (event as Record<string, unknown>)
            : undefined;
        if (record?.type !== "agent_settled") return;
        if (!current()) return resolve(false);
        try {
          unsubscribe?.();
        } catch {
          /* ignore */
        }
        resolve(true);
      });
      if (typeof unsubscribe !== "function") resolve(false);
    };
  });

  return {
    evidence,
    settledLater,
    dispose(): void {
      dispose();
    },
  };
}

/** Best-effort cancel. An aborted session may throw; cancellation still wins. */
export async function abortChildSession(
  child: ChildSessionControl,
): Promise<void> {
  try {
    await child.abort();
  } catch {
    /* cancellation is best-effort */
  }
}

/** Send a prompt. It already auto-steers while the child is streaming. */
export async function promptChildSession(
  child: ChildSessionControl,
  text: string,
): Promise<void> {
  await child.prompt(text);
}

/** Queue a prompt for after the current run stops. */
export async function followUpChildSession(
  child: ChildSessionControl,
  text: string,
): Promise<void> {
  await child.followUp(text);
}

/**
 * Wait for an in-flight pause to settle.
 *
 * Returns `true` immediately when the child is not streaming (no timer armed),
 * `true` when `agent_settled { aborted: true }` arrives, and `false` when the
 * bounded wait expires. The subscription is released in every terminal case.
 */
export async function waitForChildPauseSettlement(
  child: ChildSessionControl,
  timeoutMs: number = DEFAULT_CHILD_PAUSE_SETTLE_MS,
): Promise<boolean> {
  const streaming = (): boolean => child.isStreaming?.() === true;
  if (!streaming()) return true;
  const subscribe = child.subscribe;
  if (typeof subscribe !== "function") return !streaming();

  return new Promise<boolean>((resolve) => {
    let done = false;
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (value: boolean): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      try {
        unsubscribe?.();
      } catch {
        /* an unsubscribe refusal must not change the outcome */
      }
      resolve(value);
    };

    try {
      unsubscribe = subscribe((event) => {
        const record =
          event && typeof event === "object"
            ? (event as Record<string, unknown>)
            : undefined;
        if (record?.type !== "agent_settled") return;
        // Only OUR cancellation or a proven-idle child ends the pause. An
        // unrelated settle (a previous turn, a sibling wake) must not.
        const aborted = record.aborted === true || record.stopReason === "aborted";
        if (aborted || !streaming()) finish(true);
      });
    } catch {
      finish(!streaming());
      return;
    }

    timer = setTimeout(
      () => finish(false),
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.max(250, Math.trunc(timeoutMs))
        : DEFAULT_CHILD_PAUSE_SETTLE_MS,
    );
    // SAFETY: Node's Timeout exposes `unref()`; a DOM-style numeric handle from
    // a non-Node host does not, so the call is optional.
    (timer as unknown as { unref?: () => void }).unref?.();
  });
}
