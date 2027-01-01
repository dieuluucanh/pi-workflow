/**
 * Workflow Extension — Director turn adapters.
 *
 * Director dispatch/approve/answer/feedback/resume share one short-admission
 * shape with the Orchestrator → Build path:
 *
 *   1. reserve and persist the attempt BEFORE the prompt,
 *   2. launch the turn and return to the parent immediately,
 *   3. settle once, fenced by attempt + turn token, from the turn outcome.
 *
 * A turn is bounded by ACTIVITY, not by a total attempt budget. The launch
 * watch stops a child that has emitted no event for the silence window; the
 * retained observer keeps sampling while a nested descendant is genuinely
 * working. Neither path invents a wall-clock failure for a productive child.
 *
 * The adapter owns only that wiring. The Director ledger and the wake channel
 * stay in the caller, so no acceptance/evidence semantics leak in here.
 */

import {
  startChildTurn,
  type ChildTurnAttempt,
  type ChildTurnHandle,
  type ChildTurnOutcome,
} from "./child-turn.ts";
import type { ChildTurnHandleSource } from "./child-turn.ts";
import type { DirectorTurnBinding } from "./session-lineage.ts";
import { createStallWatch } from "./stall-watch.ts";

export interface DirectorTurnAdmission {
  /** Milestone ref this turn belongs to. */
  ref: string;
  role: "planner" | "orchestrator";
  attemptId: string;
  turnToken: string;
  /** True for a warm reply inside the same attempt (answer/feedback/resume). */
  warm: boolean;
}

export interface DirectorTurnRuntime {
  /** Persist/observe the admission. Runs before the prompt is sent. */
  onAdmitted(admission: DirectorTurnAdmission): void;
  /**
   * Settle the turn. Called at most once per handle, with the attempt/turn the
   * caller can fence on. Never called twice for the same outcome.
   */
  onOutcome(
    outcome: ChildTurnOutcome,
    admission: DirectorTurnAdmission,
  ): Promise<void> | void;
  /**
   * A control-plane exception thrown by `onOutcome`. It is never swallowed:
   * the caller records a typed failure and an actionable disposition.
   */
  onOutcomeError?(
    error: unknown,
    admission: DirectorTurnAdmission,
  ): Promise<void> | void;
}

export interface LaunchDirectorTurnInput {
  child: ChildTurnHandleSource;
  text: string;
  admission: DirectorTurnAdmission;
  /** The host-owned binding written to the child BEFORE the prompt. */
  binding: DirectorTurnBinding;
  /** Silence bound for the first turn; never a total attempt deadline. */
  stallTimeoutMs: number;
  /** The session's effective shell cap; the window never undercuts it. */
  shellMaxTimeoutSeconds?: number;
  runtime: DirectorTurnRuntime;
}

/**
 * Reserve, launch and return. The caller must treat a `false` result as a
 * refusal to start (nothing was prompted) and a `true` result as "admitted".
 *
 * The turn binding is written first: a child that cannot record it (a
 * pre-change child with no writable manager) is refused before any prompt, so
 * a report it later produced could never be mistaken for a current settlement.
 */
export function launchDirectorTurn(
  input: LaunchDirectorTurnInput,
): { ok: true; handle: ChildTurnHandle } | { ok: false; error: string } {
  const { admission, binding } = input;
  if (!admission.attemptId || !admission.turnToken) {
    return { ok: false, error: "an attempt id and turn token are required" };
  }
  if (
    binding.attemptId !== admission.attemptId ||
    binding.turnToken !== admission.turnToken ||
    binding.role !== admission.role ||
    (binding.milestoneRef !== undefined && binding.milestoneRef !== admission.ref)
  ) {
    return {
      ok: false,
      error: "the turn binding does not match the admission (attempt, turn, role or milestone)",
    };
  }
  if (typeof input.child.appendTurnBinding !== "function") {
    return {
      ok: false,
      error:
        "the live child cannot record a turn binding; this attempt was admitted by an older runtime and cannot produce a current settlement. Start a fresh child.",
    };
  }
  try {
    if (!input.child.appendTurnBinding(binding)) {
      return {
        ok: false,
        error:
          "the turn binding could not be written to the child branch; nothing was prompted. Start a fresh child.",
      };
    }
  } catch (error: unknown) {
    return {
      ok: false,
      error: `the turn binding could not be written: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  try {
    input.runtime.onAdmitted(admission);
  } catch (error: unknown) {
    return {
      ok: false,
      error: `the admission could not be recorded: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const attempt: ChildTurnAttempt = {
    attemptId: admission.attemptId,
    turnToken: admission.turnToken,
  };
  const handle = startChildTurn({
    child: input.child,
    text: input.text,
    attempt,
    stallTimeoutMs: input.stallTimeoutMs,
    ...(input.shellMaxTimeoutSeconds === undefined
      ? {}
      : { shellMaxTimeoutSeconds: input.shellMaxTimeoutSeconds }),
  });
  void handle.outcome.then(async (outcome) => {
    try {
      await input.runtime.onOutcome(outcome, admission);
    } catch (error: unknown) {
      // A swallowed control-plane exception leaves a silent wait. Surface it
      // to the caller's typed failure path instead of crashing the launch.
      try {
        await input.runtime.onOutcomeError?.(error, admission);
      } catch {
        /* the caller owns failure reporting; never crash the launch path */
      }
    }
  });
  return { ok: true, handle };
}

/** The typed result of re-checking a retained nested turn. */
export interface DirectorContinuationCheck {
  /** True while the child is still legitimately working. */
  waiting: boolean;
  /** Final text for the parent when `waiting` is false. */
  text: string;
  /** Terminal reason; a stall is an activity outcome, not a wall clock. */
  outcome?: "stalled" | "error" | "superseded";
}

/**
 * A nudge budget is not authority to pause. An exhausted decision is obsolete
 * when the child is still executing, still owns forward motion, or already
 * produced the terminal report the decision was waiting for.
 */
export function exhaustedDecisionIsObsolete(input: {
  activeDescendants: boolean;
  forwardMotion: boolean;
  terminalReport: boolean;
}): boolean {
  return (
    input.activeDescendants || input.forwardMotion || input.terminalReport
  );
}

export interface ObserveDirectorSettlementInput {
  child: ChildTurnHandleSource;
  attempt: ChildTurnAttempt;
  /** Configured silence window; the shared watch applies the shell-cap floor. */
  stallTimeoutMs: number;
  /** The session's effective shell cap; the window never undercuts it. */
  shellMaxTimeoutSeconds?: number;
  /**
   * Forward motion owned by a DESCENDANT of the retained child: true only for
   * a depth>=1 node in starting/running/settling. Never the retained self and
   * never a settled/reported/paused node; those are the waiting shape itself.
   */
  isProgressing: () => boolean;
  /** Re-check the child branch; returns `waiting: true` while work continues. */
  check: () => DirectorContinuationCheck;
  /** Called exactly once with the terminal check (or a stall check). */
  onSettled: (result: DirectorContinuationCheck) => void;
  now?: () => number;
  /** How often descendant progress is sampled; default 30 s. */
  sampleMs?: number;
  setTimer?: (
    run: () => void,
    ms: number,
  ) => { cancel(): void };
}

/**
 * Keep observing a retained child across its internal turns. The first turn's
 * one-shot outcome is not the end of a nested Orchestrator: it later wakes for
 * its own Build work and writes its terminal report. This observer re-checks on
 * every settled event and samples descendant progress; it finishes `stalled`
 * only after a full silence window with no descendant in an active phase.
 * Stale events for an older attempt are ignored by the caller's fence.
 *
 * Progress is deliberately NOT "any owner reports itself live": the retained
 * Orchestrator is `running` between rows and the nested projection reports
 * `pendingWork` for an open run, i.e. both are true in the exact stuck shape.
 * Only a nested (depth>=1) node that is actually working suspends the clock.
 */
export function observeDirectorSettlement(
  input: ObserveDirectorSettlementInput,
): { cancel(): void } {
  const now = input.now ?? Date.now;
  const setTimer =
    input.setTimer ??
    ((run: () => void, ms: number) => {
      const timer = setTimeout(run, Math.max(1, ms));
      (timer as { unref?: () => void }).unref?.();
      return { cancel: () => clearTimeout(timer) };
    });
  const sampleMs = Math.max(100, input.sampleMs ?? 30_000);
  let finished = false;
  let checking = false;
  let sampling: { cancel(): void } | undefined;
  let unsubscribe: (() => void) | undefined;

  const cleanup = (): void => {
    try {
      unsubscribe?.();
    } catch {
      /* ignore */
    }
    unsubscribe = undefined;
    sampling?.cancel();
    sampling = undefined;
  };

  const finish = (result: DirectorContinuationCheck): void => {
    if (finished) return;
    finished = true;
    cleanup();
    try {
      input.onSettled(result);
    } catch {
      /* the caller owns failure reporting */
    }
  };

  const runCheck = (): void => {
    if (finished || checking) return;
    checking = true;
    let result: DirectorContinuationCheck;
    try {
      result = input.check();
    } catch (error: unknown) {
      result = {
        waiting: false,
        outcome: "error",
        text: `the ${input.attempt.attemptId} settlement check failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    } finally {
      checking = false;
    }
    if (!result.waiting) finish(result);
  };

  // One shared activity watch: any direct-child event notes activity; a sample
  // notes activity only while a nested descendant is actively working. When
  // neither happens for the full window, the child is stalled.
  const watch = createStallWatch({
    timeoutMs: input.stallTimeoutMs,
    ...(input.shellMaxTimeoutSeconds === undefined
      ? {}
      : { shellMaxTimeoutSeconds: input.shellMaxTimeoutSeconds }),
    now,
    setTimer,
    onStall: () => {
      finish({
        waiting: false,
        outcome: "stalled",
        text: `no forward motion for ${Math.round(
          input.stallTimeoutMs / 60_000,
        )} minutes; the retained child has no active descendant`,
      });
    },
  });

  // Re-check on every settled event: the nested orchestrator wakes once per
  // Build report, so this is the only reliable "it may be done now" signal.
  const subscribe = input.child.subscribe;
  if (typeof subscribe === "function") {
    try {
      unsubscribe = subscribe((event: unknown) => {
        watch.note();
        const record =
          event && typeof event === "object"
            ? (event as Record<string, unknown>)
            : undefined;
        if (record?.type === "agent_settled") runCheck();
      });
    } catch {
      unsubscribe = undefined;
    }
  }

  const sample = (): void => {
    if (finished) return;
    let progressing = false;
    try {
      progressing = input.isProgressing() === true;
    } catch {
      progressing = false;
    }
    if (progressing) watch.note();
    // A lost settle event must not lose a durable receipt: re-read the child
    // branch on every bounded sample, not only when a descendant LOOKS active.
    // The check is idempotent and the caller's attempt/turn fence rejects a
    // stale result, so this can never settle a newer turn.
    runCheck();
    if (!finished) sampling = setTimer(sample, sampleMs);
  };
  sampling = setTimer(sample, sampleMs);

  // A report may already be present when the continuation is installed.
  runCheck();
  return { cancel: () => {
    finished = true;
    watch.cancel();
    cleanup();
  } };
}
