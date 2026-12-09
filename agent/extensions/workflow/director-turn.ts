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
}

export interface LaunchDirectorTurnInput {
  child: ChildTurnHandleSource;
  text: string;
  admission: DirectorTurnAdmission;
  /** The host-owned binding written to the child BEFORE the prompt. */
  binding: DirectorTurnBinding;
  timeoutMs: number;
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
    timeoutMs: input.timeoutMs,
  });
  void handle.outcome.then(async (outcome) => {
    try {
      await input.runtime.onOutcome(outcome, admission);
    } catch {
      /* the caller owns failure reporting; never crash the launch path */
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
  /** Terminal reason; a deadline is a typed timeout, not a generic wake. */
  outcome?: "timeout" | "error";
}

export interface ObserveDirectorSettlementInput {
  child: ChildTurnHandleSource;
  attempt: ChildTurnAttempt;
  /** Absolute deadline for the whole attempt, not just the first turn. */
  deadlineAt: number;
  /** Re-check the child branch; returns `waiting: true` while work continues. */
  check: () => DirectorContinuationCheck;
  /** Called exactly once with the terminal check (or a timeout check). */
  onSettled: (result: DirectorContinuationCheck) => void;
  now?: () => number;
  setTimer?: (
    run: () => void,
    ms: number,
  ) => { cancel(): void };
}

/**
 * Keep observing a retained child across its internal turns. The first turn's
 * one-shot outcome is not the end of a nested Orchestrator: it later wakes for
 * its own Build work and writes its terminal report. This observer re-checks on
 * every settled event until the check stops waiting, or the attempt deadline
 * expires. Stale events for an older attempt are ignored by the caller's fence.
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
  let finished = false;
  let checking = false;
  let timer: { cancel(): void } | undefined;
  let unsubscribe: (() => void) | undefined;

  const cleanup = (): void => {
    try {
      unsubscribe?.();
    } catch {
      /* ignore */
    }
    unsubscribe = undefined;
    timer?.cancel();
    timer = undefined;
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

  // Re-check on every settled event: the nested orchestrator wakes once per
  // Build report, so this is the only reliable "it may be done now" signal.
  const subscribe = input.child.subscribe;
  if (typeof subscribe === "function") {
    try {
      unsubscribe = subscribe((event: unknown) => {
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

  const remaining = Math.max(1_000, input.deadlineAt - now());
  timer = setTimer(() => {
    finish({
      waiting: false,
      outcome: "timeout",
      text: "the retained child reached its attempt deadline without a terminal report",
    });
  }, remaining);

  // A report may already be present when the continuation is installed.
  runCheck();
  return { cancel: () => {
    finished = true;
    cleanup();
  } };
}
