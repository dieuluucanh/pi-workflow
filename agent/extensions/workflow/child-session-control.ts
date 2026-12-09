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
