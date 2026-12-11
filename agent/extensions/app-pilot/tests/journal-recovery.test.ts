import test from "node:test";
import assert from "node:assert/strict";
import type { JournalAttemptState, JournalHold } from "../execution-journal.ts";
import { describeJournalHold, describeJournalHolds } from "../journal-recovery.ts";

const ref = "a".repeat(64);
const terminal = (delivery: "none" | "uncertain"): JournalAttemptState["terminal"] => Object.freeze({ code: "LIFECYCLE_START_FAILED", outcome: delivery === "none" ? "failed" as const : "uncertain" as const, delivery });

function attempt(overrides: Partial<JournalAttemptState> = {}): JournalAttemptState {
  return {
    run: "run-1",
    attempt: "attempt-1",
    status: "undrained",
    records: [],
    terminal: terminal("none"),
    bytes: 0,
    reservationBytes: 0,
    released: false,
    codes: ["JOURNAL_CUSTODY_HELD"],
    ...overrides,
  };
}

test("a pre-effect custody hold is recoverable with the exact acknowledgement command", () => {
  const hold: JournalHold = { code: "JOURNAL_CUSTODY_HELD", run: "run-1", attempt: "attempt-1", ref };
  const described = describeJournalHold(hold, [attempt()]);
  assert.equal(described.recoverable, true);
  assert.equal(described.preEffect, true);
  assert.equal(described.command, `/app-pilot journal acknowledge run-1 attempt-1 ${ref} ACKNOWLEDGE UNKNOWN run-1/attempt-1`);
});

test("the legacy incident delivery=uncertain is recoverable but not provably pre-effect", () => {
  const hold: JournalHold = { code: "JOURNAL_CUSTODY_HELD", run: "run-1", attempt: "attempt-1", ref };
  const described = describeJournalHold(hold, [attempt({ terminal: terminal("uncertain") })]);
  assert.equal(described.recoverable, true);
  assert.equal(described.preEffect, false);
  assert.match(described.message, /legacy or uncertain/u);
});

test("torn, unclassifiable, unknown-attempt and malformed-digest holds are not recoverable", () => {
  const cases: Array<[JournalHold, readonly JournalAttemptState[]]> = [
    [{ code: "JOURNAL_TORN_WRITE", run: "run-1", attempt: "attempt-1", ref }, [attempt()]],
    [{ code: "JOURNAL_UNCLASSIFIABLE_METADATA", run: null, attempt: null, ref }, [attempt()]],
    [{ code: "JOURNAL_CUSTODY_HELD", run: "run-1", attempt: "missing", ref }, [attempt()]],
    [{ code: "JOURNAL_CUSTODY_HELD", run: "run-1", attempt: "attempt-1", ref: "z".repeat(64) }, [attempt()]],
  ];
  for (const [hold, attempts] of cases) {
    const described = describeJournalHold(hold, attempts);
    assert.equal(described.recoverable, false);
    assert.equal(described.command, undefined);
  }
});

test("describeJournalHolds maps only the admission barrier holds", () => {
  const state = { admission: { blocked: true, holds: [{ code: "JOURNAL_CUSTODY_HELD" as const, run: "run-1", attempt: "attempt-1", ref }] }, attempts: [attempt()] };
  const described = describeJournalHolds(state);
  assert.equal(described.length, 1);
  assert.equal(described[0]!.recoverable, true);
});
