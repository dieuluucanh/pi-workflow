/**
 * Pure, human-facing classification of one durable journal hold.
 *
 * The journal never lets a model acknowledge custody. This module only decides whether the
 * human can use `/app-pilot journal acknowledge` for a hold and whether the terminal record is
 * provably pre-effect; it never reads or mutates the store.
 */
import type { JournalAttemptState, JournalHold, JournalStoreState } from "./execution-journal.ts";

export type JournalHoldRecovery = Readonly<{
  hold: JournalHold;
  recoverable: boolean;
  /** True only for a terminal record that is LIFECYCLE_START_FAILED with delivery "none". */
  preEffect: boolean;
  command?: string;
  message: string;
}>;

const HEX64 = /^[a-f0-9]{64}$/u;

export function describeJournalHold(hold: JournalHold, attempts: readonly JournalAttemptState[]): JournalHoldRecovery {
  const attempt = hold.run && hold.attempt ? attempts.find((candidate) => candidate.run === hold.run && candidate.attempt === hold.attempt) : undefined;
  const recoverable = hold.code === "JOURNAL_CUSTODY_HELD"
    && typeof hold.run === "string" && hold.run.length > 0
    && typeof hold.attempt === "string" && hold.attempt.length > 0
    && HEX64.test(hold.ref)
    && attempt !== undefined;
  const terminal = attempt?.terminal;
  const preEffect = terminal != null && terminal.code === "LIFECYCLE_START_FAILED" && terminal.delivery === "none";
  if (!recoverable) {
    return Object.freeze({
      hold,
      recoverable: false,
      preEffect: false,
      message: "not recoverable: torn or unclassifiable journal metadata; inspect the store and repair it manually",
    });
  }
  const command = `/app-pilot journal acknowledge ${hold.run} ${hold.attempt} ${hold.ref} ACKNOWLEDGE UNKNOWN ${hold.run}/${hold.attempt}`;
  return Object.freeze({
    hold,
    recoverable: true,
    preEffect,
    command,
    message: preEffect
      ? "provably pre-effect startup failure"
      : "legacy or uncertain outcome; the typed acknowledgement is required",
  });
}

export function describeJournalHolds(state: Pick<JournalStoreState, "admission" | "attempts">): readonly JournalHoldRecovery[] {
  return Object.freeze(state.admission.holds.map((hold) => describeJournalHold(hold, state.attempts)));
}
