/**
 * Pure, human-facing classification of one durable journal hold.
 *
 * The journal never lets a model acknowledge custody. This module only decides whether the
 * human can use `/app-pilot journal acknowledge` for a hold, whether it is still an admission
 * barrier, and whether the terminal record is provably pre-effect; it never reads or mutates
 * the store.
 */
import type { JournalAttemptState, JournalHold, JournalStoreState } from "./execution-journal.ts";

export type JournalHoldState = "blocking" | "acknowledged" | "corrupt";

export type JournalHoldRecovery = Readonly<{
  hold: JournalHold;
  /** Blocking admission barrier, already-acknowledged evidence, or unclassifiable metadata. */
  state: JournalHoldState;
  blocking: boolean;
  acknowledged: boolean;
  corrupt: boolean;
  recoverable: boolean;
  /** The attempt's last published record digest, never a marker digest from `hold.ref`. */
  recordDigest?: string;
  /** True only for a terminal record that is LIFECYCLE_START_FAILED with delivery "none". */
  preEffect: boolean;
  command?: string;
  message: string;
}>;

const HEX64 = /^[a-f0-9]{64}$/u;
const ACKNOWLEDGED_CODE = "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN";

function holdKey(hold: JournalHold): string {
  return `${hold.code}\u0000${hold.run ?? ""}\u0000${hold.attempt ?? ""}\u0000${hold.ref}`;
}

export function describeJournalHold(
  hold: JournalHold,
  attempts: readonly JournalAttemptState[],
  classification: Readonly<{ blocking?: boolean; acknowledged?: boolean }> = {},
): JournalHoldRecovery {
  const attempt = hold.run && hold.attempt ? attempts.find((candidate) => candidate.run === hold.run && candidate.attempt === hold.attempt) : undefined;
  const acknowledged = classification.acknowledged === true || hold.code === ACKNOWLEDGED_CODE;
  const corrupt = !acknowledged && hold.code !== "JOURNAL_CUSTODY_HELD";
  const blocking = classification.blocking ?? (!acknowledged && !corrupt);
  const recordDigest = attempt?.records.at(-1)?.digest;
  const recoverable = !acknowledged && !corrupt
    && typeof hold.run === "string" && hold.run.length > 0
    && typeof hold.attempt === "string" && hold.attempt.length > 0
    && typeof recordDigest === "string" && HEX64.test(recordDigest);
  const terminal = attempt?.terminal;
  const preEffect = !acknowledged && terminal != null && terminal.code === "LIFECYCLE_START_FAILED" && terminal.delivery === "none";
  const state: JournalHoldState = acknowledged ? "acknowledged" : corrupt ? "corrupt" : "blocking";
  if (acknowledged) {
    return Object.freeze({
      hold,
      state,
      blocking: false,
      acknowledged: true,
      corrupt: false,
      recoverable: false,
      preEffect: false,
      message: "previously acknowledged as unknown; start a fresh plan/grant",
    });
  }
  if (!recoverable) {
    return Object.freeze({
      hold,
      state,
      blocking,
      acknowledged: false,
      corrupt,
      recoverable: false,
      preEffect: false,
      message: corrupt
        ? "not recoverable: torn or unclassifiable journal metadata; inspect the store and repair it manually"
        : "not recoverable: the held attempt has no matching durable record",
    });
  }
  const command = `/app-pilot journal acknowledge ${hold.run} ${hold.attempt} ${recordDigest} ACKNOWLEDGE UNKNOWN ${hold.run}/${hold.attempt}`;
  return Object.freeze({
    hold,
    state,
    blocking,
    acknowledged: false,
    corrupt: false,
    recoverable: true,
    recordDigest,
    preEffect,
    command,
    message: preEffect
      ? "provably pre-effect startup failure"
      : "legacy or uncertain outcome; the typed acknowledgement is required",
  });
}

/**
 * Classify every reported hold, not only the admission barrier. `state.holds` also carries
 * acknowledged evidence and unclassifiable metadata; `state.admission.holds` identifies the
 * subset that actually blocks a new attempt.
 */
export function describeJournalHolds(state: Pick<JournalStoreState, "holds" | "admission" | "attempts">): readonly JournalHoldRecovery[] {
  const blocking = new Set(state.admission.holds.map(holdKey));
  const holds = state.holds.length ? state.holds : state.admission.holds;
  const seen = new Set<string>();
  const described: JournalHoldRecovery[] = [];
  for (const hold of holds) {
    const key = holdKey(hold);
    if (seen.has(key)) continue;
    seen.add(key);
    described.push(describeJournalHold(hold, state.attempts, { blocking: blocking.has(key), acknowledged: hold.code === ACKNOWLEDGED_CODE }));
  }
  return Object.freeze(described);
}
