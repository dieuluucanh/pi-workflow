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
    records: [{ record: "terminal" as const, sequence: 2, digest: ref, issuedAt: 1, code: "LIFECYCLE_START_FAILED" }],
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

test("a marker-derived hold uses the attempt record digest, not the marker digest", () => {
  const markerDigest = "b".repeat(64);
  const hold: JournalHold = { code: "JOURNAL_CUSTODY_HELD", run: "run-1", attempt: "attempt-1", ref: markerDigest };
  const described = describeJournalHold(hold, [attempt()]);
  assert.equal(described.recoverable, true);
  assert.equal(described.recordDigest, ref);
  assert.equal(described.command, `/app-pilot journal acknowledge run-1 attempt-1 ${ref} ACKNOWLEDGE UNKNOWN run-1/attempt-1`);
  assert.equal(described.command?.includes(markerDigest), false);
});

test("the legacy incident delivery=uncertain is recoverable but not provably pre-effect", () => {
  const hold: JournalHold = { code: "JOURNAL_CUSTODY_HELD", run: "run-1", attempt: "attempt-1", ref };
  const described = describeJournalHold(hold, [attempt({ terminal: terminal("uncertain") })]);
  assert.equal(described.recoverable, true);
  assert.equal(described.preEffect, false);
  assert.match(described.message, /legacy or uncertain/u);
});

test("torn, unclassifiable, unknown-attempt and recordless holds are not recoverable", () => {
  const cases: Array<[JournalHold, readonly JournalAttemptState[]]> = [
    [{ code: "JOURNAL_TORN_WRITE", run: "run-1", attempt: "attempt-1", ref }, [attempt()]],
    [{ code: "JOURNAL_UNCLASSIFIABLE_METADATA", run: null, attempt: null, ref }, [attempt()]],
    [{ code: "JOURNAL_CUSTODY_HELD", run: "run-1", attempt: "missing", ref }, [attempt()]],
    [{ code: "JOURNAL_CUSTODY_HELD", run: "run-1", attempt: "attempt-1", ref: "z".repeat(64) }, [attempt({ records: [] })]],
  ];
  for (const [hold, attempts] of cases) {
    const described = describeJournalHold(hold, attempts);
    assert.equal(described.recoverable, false);
    assert.equal(described.command, undefined);
  }
});

test("describeJournalHolds separates blocking, acknowledged and corrupt holds", () => {
  const blockingHold: JournalHold = { code: "JOURNAL_CUSTODY_HELD", run: "run-1", attempt: "attempt-1", ref };
  const acknowledgedHold: JournalHold = { code: "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN", run: "run-1", attempt: "attempt-1", ref };
  const corruptHold: JournalHold = { code: "JOURNAL_TORN_WRITE", run: "run-2", attempt: "attempt-2", ref };
  const state = {
    holds: [blockingHold, acknowledgedHold, corruptHold],
    admission: { blocked: true, holds: [blockingHold, corruptHold] },
    attempts: [attempt(), attempt({ run: "run-2", attempt: "attempt-2", status: "torn", terminal: null })],
  };
  const described = describeJournalHolds(state);
  assert.deepEqual(described.map((entry) => entry.state), ["blocking", "acknowledged", "corrupt"]);
  assert.deepEqual(described.map((entry) => entry.blocking), [true, false, true]);
  assert.equal(described[0]!.recoverable, true);
  assert.equal(described[1]!.recoverable, false);
  assert.match(described[1]!.message, /previously acknowledged/u);
  assert.equal(described[2]!.recoverable, false);
  assert.match(described[2]!.message, /unclassifiable|not recoverable/u);
});

test("an acknowledged hold is never offered as a recoverable admission barrier", () => {
  const hold: JournalHold = { code: "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN", run: "run-1", attempt: "attempt-1", ref };
  const described = describeJournalHold(hold, [attempt()], { acknowledged: true });
  assert.equal(described.state, "acknowledged");
  assert.equal(described.blocking, false);
  assert.equal(described.recoverable, false);
  assert.equal(described.command, undefined);
});
