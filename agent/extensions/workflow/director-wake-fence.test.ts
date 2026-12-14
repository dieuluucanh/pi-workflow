/**
 * Director wake fence identity (pure).
 *
 * A stale callback must never pause, release or advance a successor. The
 * fence is exact: every identity field must match the CURRENT observation.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { directorWakeFenceMatches } from "./director-wake-fence.ts";

const fence = {
  ref: "1",
  runId: "run-1",
  attempt: "a-1",
  turn: "t-1",
  decisionId: "1:orchestrator:a-1:t-1",
  rowStatus: "orchestrator",
  epoch: 4,
};

const current = {
  epoch: 4,
  runId: "run-1",
  rowRef: "1",
  rowStatus: "orchestrator",
  attempt: "a-1",
  turn: "t-1",
  decisionId: "1:orchestrator:a-1:t-1",
};

test("the exact decision matches", () => {
  assert.equal(directorWakeFenceMatches(fence, current), true);
});

test("a successor attempt, run, branch or decision never matches", () => {
  for (const stale of [
    { epoch: 5 },
    { runId: "run-2" },
    { rowRef: "2" },
    { rowStatus: "failed" },
    { attempt: "a-2" },
    { turn: "t-2" },
    { decisionId: "1:failed:a-2:t-2" },
  ]) {
    assert.equal(
      directorWakeFenceMatches(fence, { ...current, ...stale }),
      false,
      `stale ${JSON.stringify(stale)} must not match`,
    );
  }
});

test("an omitted observation field is not a wildcard", () => {
  const { attempt: _attempt, ...withoutAttempt } = current;
  void _attempt;
  assert.equal(
    directorWakeFenceMatches(fence, withoutAttempt as typeof current),
    false,
  );
});
