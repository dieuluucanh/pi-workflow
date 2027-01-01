/**
 * Workflow Extension — bounded parent continuity.
 *
 * A child report is useful only if the parent actually takes the next permitted
 * action. Delivery itself is not proof: `pi.sendMessage()` is fire-and-forget in
 * the extension API, so a send that starts no turn, or a parent turn that reads
 * the report and stops without acting, must not leave the run silently idle.
 *
 * This module is pure and dependency-free. It owns ONE pending decision at a
 * time, keyed by the authoritative identity (session generation, run, row,
 * attempt, revision and action kind) plus a progress fingerprint. It:
 *
 *   - sends the wake, then arms at most `maxRetries` bounded nudges;
 *   - never nudges while the parent is busy;
 *   - treats a changed fingerprint or a consumed decision as progress and
 *     cancels the pending nudges;
 *   - ignores a stale timer/key (the run or attempt moved on);
 *   - reports exhaustion exactly once so the caller can leave an actionable
 *     terminal/interrupted record instead of waiting forever.
 */

export interface ContinuityKey {
  sessionGeneration: string;
  runId: string;
  rowRef: string;
  attemptId: string;
  revision: number;
  actionKind: string;
}

export interface ContinuityWakeInput {
  key: ContinuityKey;
  /** Meaningful state fingerprint; a change cancels the pending nudges. */
  fingerprint: string;
  send: () => void;
  /** Message text for a bounded nudge (never a fake user turn). */
  nudge: string;
}

export interface ContinuityTimer {
  cancel(): void;
}

/**
 * Why a decision is parked. `turn-active` means the owner is busy with its
 * own turn and will re-arm the decision; `owner-paused` means an operator or
 * owner pause suspended it, so it is not forward motion.
 */
export type OrchestratorParkReason = "turn-active" | "owner-paused";

export interface OrchestratorContinuityOptions {
  /** Send one custom message. It is void; delivery is not an ACK. */
  send: (text: string) => void;
  isIdle: () => boolean;
  now?: () => number;
  /** Bounded delay between nudges (unref'ed by the caller's scheduler). */
  delayMs?: number;
  maxRetries?: number;
  schedule?: (run: () => void, delayMs: number) => ContinuityTimer;
  onExhausted?: (key: ContinuityKey, attempts: number) => void;
}

export interface OrchestratorContinuity {
  /** Record a report/disposition decision and deliver the first wake. */
  wake(input: ContinuityWakeInput): void;
  /** Mark real progress; cancels pending nudges for the recorded key. */
  observeProgress(fingerprint: string): void;
  /** Cancel without progress (user stop, mode exit, run replacement, reload). */
  cancel(): void;
  /**
   * Current ACTIVE key/fingerprint, for tests and status. A parked/suspended
   * decision is deliberately reported as undefined so the parent's pendingWake
   * projection does not deadlock the resume that will re-arm it.
   */
  pending(): { key: ContinuityKey; fingerprint: string; attempts: number } | undefined;
  /** Suspend a pending decision without losing its key/fingerprint/nudge. */
  park(reason?: OrchestratorParkReason): void;
  /** The retained parked decision, for validation and re-arm diagnostics. */
  parked(): { key: ContinuityKey; fingerprint: string; attempts: number } | undefined;
  /** Why the retained decision is parked, when it is. */
  parkedReason(): OrchestratorParkReason | undefined;
  /**
   * Restore a parked decision to active and re-arm its timer once, without
   * re-sending the initial wake. Returns false when nothing was parked.
   */
  resumeParked(): boolean;
}

const DEFAULT_DELAY_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;

function sameKey(a: ContinuityKey, b: ContinuityKey): boolean {
  return (
    a.sessionGeneration === b.sessionGeneration &&
    a.runId === b.runId &&
    a.rowRef === b.rowRef &&
    a.attemptId === b.attemptId &&
    a.revision === b.revision &&
    a.actionKind === b.actionKind
  );
}

export function createOrchestratorContinuity(
  options: OrchestratorContinuityOptions,
): OrchestratorContinuity {
  const delayMs = Math.max(1, options.delayMs ?? DEFAULT_DELAY_MS);
  const maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? DEFAULT_MAX_RETRIES));
  const schedule =
    options.schedule ??
    ((run, ms) => {
      const timer = setTimeout(run, ms);
      (timer as { unref?: () => void }).unref?.();
      return { cancel: () => clearTimeout(timer) };
    });

  let pending:
    | {
        key: ContinuityKey;
        fingerprint: string;
        attempts: number;
        nudge: string;
        timer?: ContinuityTimer;
      }
    | undefined;
  let parked = false;
  let parkedReason: OrchestratorParkReason | undefined;

  const cancelTimer = (): void => {
    pending?.timer?.cancel();
    if (pending) pending.timer = undefined;
  };

  const arm = (): void => {
    if (!pending || parked) return;
    cancelTimer();
    // The callback must own the CURRENT timer: a scheduler whose cancelled
    // timer still fires (a fake clock, a race, or a host rearm) must never
    // deliver a superseded decision.
    let owner: ContinuityTimer | undefined;
    try {
      owner = schedule(() => {
        if (!pending || owner === undefined || pending.timer !== owner) return;
        pending.timer = undefined;
        // A stale decision is never re-sent. A busy parent is not a lost wake:
        // re-arm for the same decision without consuming a delivery attempt, so
        // the nudge lands at the next supported idle boundary.
        if (!options.isIdle()) {
          arm();
          return;
        }
        if (pending.attempts >= maxRetries) {
          const key = pending.key;
          const attempts = pending.attempts;
          pending = undefined;
          options.onExhausted?.(key, attempts);
          return;
        }
        pending.attempts += 1;
        // A throwing transport is one failed delivery, not a lost decision:
        // the retry budget still bounds it and exhaustion stays actionable.
        try {
          options.send(pending.nudge);
        } catch {
          /* counted as a failed delivery */
        }
        arm();
      }, delayMs);
    } catch {
      // The scheduler itself failed: surface the SAME actionable exhaustion
      // instead of leaving a pending decision with no timer.
      const key = pending.key;
      const attempts = pending.attempts;
      pending = undefined;
      options.onExhausted?.(key, attempts);
      return;
    }
    pending.timer = owner;
  };

  return {
    wake(input) {
      const nudge = input.nudge.trim();
      if (!nudge) return;
      // A new decision supersedes the previous one; a repeated wake for the
      // SAME key/fingerprint is deduped rather than spamming the parent.
      if (pending && sameKey(pending.key, input.key) && pending.fingerprint === input.fingerprint) {
        return;
      }
      cancelTimer();
      parked = false;
      parkedReason = undefined;
      pending = {
        key: input.key,
        fingerprint: input.fingerprint,
        attempts: 0,
        nudge,
      };
      // Record the pending decision BEFORE sending so a send failure still
      // leaves a recoverable state; deliver the real report, not the nudge.
      try {
        input.send();
      } catch {
        /* the pending decision and its bounded nudges remain */
      }
      arm();
    },

    observeProgress(fingerprint) {
      if (!pending) return;
      if (pending.fingerprint === fingerprint) return;
      cancelTimer();
      pending = undefined;
      parked = false;
      parkedReason = undefined;
    },

    cancel() {
      cancelTimer();
      pending = undefined;
      parked = false;
      parkedReason = undefined;
    },

    pending() {
      return pending && !parked
        ? {
            key: pending.key,
            fingerprint: pending.fingerprint,
            attempts: pending.attempts,
          }
        : undefined;
    },

    park(reason: OrchestratorParkReason = "owner-paused") {
      if (!pending || parked) return;
      cancelTimer();
      parked = true;
      parkedReason = reason;
    },

    parked() {
      return pending && parked
        ? {
            key: pending.key,
            fingerprint: pending.fingerprint,
            attempts: pending.attempts,
          }
        : undefined;
    },

    parkedReason() {
      return parked ? parkedReason : undefined;
    },

    resumeParked() {
      if (!pending || !parked) return false;
      parked = false;
      parkedReason = undefined;
      arm();
      return true;
    },
  };
}
