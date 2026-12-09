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
  timeoutMs: number;
  runtime: DirectorTurnRuntime;
}

/**
 * Reserve, launch and return. The caller must treat a `false` result as a
 * refusal to start (nothing was prompted) and a `true` result as "admitted".
 */
export function launchDirectorTurn(
  input: LaunchDirectorTurnInput,
): { ok: true; handle: ChildTurnHandle } | { ok: false; error: string } {
  const { admission } = input;
  if (!admission.attemptId || !admission.turnToken) {
    return { ok: false, error: "an attempt id and turn token are required" };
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
