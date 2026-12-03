/**
 * New-session takeover: a fresh session binds a new run and never imports the
 * ancestor's run, receipts, attempts or TODO state.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createOrchestratorRun,
  recordDispatch,
  recordReport,
  restoreOrchestratorRun,
} from "./orchestrator-run.ts";

test("a new session binds a fresh run and leaves the ancestor run unchanged", () => {
  const ancestor = createOrchestratorRun({
    title: "ancestor",
    steps: ["1", "2", "3", "4", "5", "6", "7", "8"],
    now: 1,
  });
  const dispatched = recordDispatch(ancestor, {
    rowRef: "1",
    instruction: "row one",
    attemptId: "a1",
    now: 2,
  });
  const reported = recordReport(dispatched, {
    rowRef: "1",
    report: "first report",
    attemptId: "a1",
    now: 3,
  });
  const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(reported)));
  assert.ok(restored);
  const before = JSON.stringify(restored);

  const fresh = createOrchestratorRun({
    title: "new session",
    steps: ["step 9", "step 10"],
    now: 10,
  });

  assert.notEqual(fresh.runId, restored.runId);
  assert.equal(fresh.rows.length, 2);
  assert.equal(fresh.rows[0]?.attempts?.length ?? 0, 0);
  assert.equal(fresh.rows[0]?.acceptance.status, "pending");
  assert.equal(JSON.stringify(restored), before, "the ancestor run is not mutated");
});
