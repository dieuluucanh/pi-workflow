/**
 * Host blockers are not code-quality repairs.
 *
 * A disposition is terminal, a stale skip cannot destroy a warm child, a host
 * failure is typed and tells the parent not to "fix the instructions", and
 * disabled capabilities are recorded as availability facts.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  acceptRow,
  createOrchestratorRun,
  recordAbortIfCurrent,
  recordFailureIfCurrent,
  recordReportIfCurrent,
  runRow,
  setRowDisposition,
} from "./orchestrator-run.ts";
import { buildChildReport } from "./orchestrator-report.ts";

function runWithRow() {
  return createOrchestratorRun({
    title: "host blockers",
    steps: ["one"],
    now: 10,
  });
}

test("a failed attempt stores its typed failure kind", () => {
  const run = createOrchestratorRun({
    title: "failure kind",
    steps: ["one"],
    now: 10,
  });
  const attemptId = "row-1-attempt-a";
  const dispatched = {
    ...run,
    rows: [
      {
        ...run.rows[0]!,
        attempts: [
          {
            attemptId,
            kind: "fresh" as const,
            instruction: "work",
            startedAt: 11,
            outcome: "running" as const,
          },
        ],
      },
    ],
  };
  const failed = recordFailureIfCurrent(dispatched, {
    rowRef: "1",
    reason: "the child did not finish within 45m",
    failureKind: "execution_timeout",
    attemptId,
    now: 12,
  });
  assert.equal(failed.recorded, true);
  assert.equal(
    runRow(failed.run, "1")?.attempts[0]?.failureKind,
    "execution_timeout",
  );
  const legacy = recordFailureIfCurrent(dispatched, {
    rowRef: "1",
    reason: "plain failure",
    attemptId,
    now: 12,
  });
  assert.equal("failureKind" in (runRow(legacy.run, "1")?.attempts[0] ?? {}), false);
});

test("a host failure tells the parent to remediate, not rewrite instructions", () => {
  const report = buildChildReport({
    outcome: "failed",
    failureKind: "provider",
    reason: "provider retry budget exhausted",
    summary: "",
    todos: [],
    checklist: [],
  });
  assert.match(report, /Host\/infrastructure failure/);
  assert.match(report, /do not start another autonomous repair round/);
});

test("a disposed row cannot be accepted or mutated by late callbacks", () => {
  const run = runWithRow();
  const attemptId = "row-1-attempt-a";
  const withAttempt = {
    ...run,
    rows: [
      {
        ...run.rows[0]!,
        attempts: [
          {
            attemptId,
            kind: "fresh" as const,
            instruction: "work",
            startedAt: 11,
            endedAt: 12,
            outcome: "reported" as const,
            report: { runId: run.runId, rowRef: "1", attemptId, revision: 2, recordedAt: 12 },
          },
        ],
        revision: 2,
      },
    ],
  };
  const disposed = setRowDisposition(withAttempt, {
    rowRef: "1",
    kind: "unresolved",
    reason: "host blocked",
    basis: "report",
    attemptId,
    now: 13,
  });
  const row = runRow(disposed, "1");
  assert.ok(row?.disposition);

  // A late report/failure/abort must not change the disposed row.
  for (const result of [
    recordReportIfCurrent(disposed, {
      rowRef: "1",
      attemptId,
      render: () => "late",
      now: 14,
    }),
    recordFailureIfCurrent(disposed, {
      rowRef: "1",
      reason: "late",
      attemptId,
      now: 14,
    }),
    recordAbortIfCurrent(disposed, {
      rowRef: "1",
      reason: "late",
      attemptId,
      now: 14,
    }),
  ]) {
    assert.equal(result.recorded, false);
    assert.equal(result.reason, "row_disposed");
    assert.equal(runRow(result.run, "1")?.revision, row?.revision);
  }

  // Accepting it with the current identity is refused as terminal.
  const accepted = acceptRow(disposed, {
    rowRef: "1",
    expectedRevision: row?.revision ?? 0,
    attemptId,
    evidence: ["late review"],
    reviews: [],
  });
  assert.equal(accepted.accepted, false);
  assert.equal(accepted.refusal, "row_disposed");
});
