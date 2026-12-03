/**
 * Same-session restore: the saved run keeps accepted receipts, spent rounds,
 * the latest report and the interrupted phase. No provider is involved.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { resolveRowRoundBudget } from "./orchestrator-admission.ts";
import {
  acceptRow,
  createOrchestratorRun,
  latestAttempt,
  markRunInterrupted,
  recordDispatch,
  recordReport,
  restoreOrchestratorRun,
} from "./orchestrator-run.ts";

test("a restored run keeps accepted receipts, spent rounds and a reported pending row", () => {
  const run = createOrchestratorRun({
    title: "restore",
    steps: ["one", "two"],
    now: 1,
  });
  const first = recordDispatch(run, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    now: 2,
  });
  const reported = recordReport(first, {
    rowRef: "1",
    report: "done",
    attemptId: "a1",
    now: 3,
  });
  const accepted = acceptRow(reported, {
    rowRef: "1",
    expectedRevision: 2,
    attemptId: "a1",
    evidence: ["done"],
    now: 4,
  });
  assert.equal(accepted.accepted, true);

  const second = recordDispatch(accepted.run, {
    rowRef: "2",
    instruction: "go 2",
    attemptId: "a2",
    now: 5,
  });
  const secondReport = recordReport(second, {
    rowRef: "2",
    report: "done 2",
    attemptId: "a2",
    now: 6,
  });
  const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(secondReport)));
  assert.ok(restored);
  assert.equal(restored.rows[0]?.acceptance.status, "accepted");
  assert.equal(restored.rows[1]?.attempts?.length, 1);
  assert.equal(latestAttempt(restored.rows[1]!)?.report?.attemptId, "a2");
  assert.equal(resolveRowRoundBudget(restored.rows[1], 5).used, 1);

  const interrupted = markRunInterrupted(restored, { reason: "reload" });
  assert.equal(interrupted.phase, "interrupted");
  assert.equal(interrupted.rows[0]?.acceptance.status, "accepted");
});
