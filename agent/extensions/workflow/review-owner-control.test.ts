/**
 * Review owner operations — pause/resume admissions shared by `/review` and
 * the Director adapter, plus the exact-artifact Director audit descriptor.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  directorReviewResumeAdmission,
  directorReviewResumeRoute,
  reviewPauseAdmission,
  reviewPauseKeepsPlannerTurn,
  reviewReadmission,
  type DirectorReviewOperation,
  type ReviewPausedSnapshot,
} from "./review-owner-control.ts";

function paused(over: Partial<ReviewPausedSnapshot> = {}): ReviewPausedSnapshot {
  return {
    planText: "plan",
    planHash: "hash-a",
    fileHashAtPause: "file-a",
    round: 2,
    cycleId: 1,
    ...over,
  };
}

test("pause is legal for an active round and idempotent when parked", () => {
  assert.deepEqual(
    reviewPauseAdmission({ activeRound: true, paused: false }),
    { ok: true, alreadyPaused: false },
  );
  assert.deepEqual(
    reviewPauseAdmission({ activeRound: true, paused: true }),
    { ok: true, alreadyPaused: true },
  );
  const refused = reviewPauseAdmission({ activeRound: false, paused: false });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "no_round");
});

test("a matching pause-time file hash resumes the warm round", () => {
  const decision = reviewReadmission({
    paused: paused(),
    roundActive: false,
    currentFileHash: "file-a",
  });
  assert.equal(decision.ok, true);
  if (decision.ok) assert.equal(decision.kind, "warm");
});

test("a plan edited after the pause starts fresh, not a stale warm round", () => {
  const decision = reviewReadmission({
    paused: paused(),
    roundActive: false,
    currentFileHash: "file-b",
  });
  assert.equal(decision.ok, true);
  if (decision.ok) assert.equal(decision.kind, "fresh");
});

test("a missing file keeps the paused text instead of restarting", () => {
  const decision = reviewReadmission({
    paused: paused(),
    roundActive: false,
    currentFileHash: undefined,
  });
  assert.equal(decision.ok, true);
  if (decision.ok) assert.equal(decision.kind, "warm");
});

test("resume is refused while a round is already active or nothing is paused", () => {
  const active = reviewReadmission({
    paused: paused(),
    roundActive: true,
    currentFileHash: "file-a",
  });
  assert.equal(active.ok, false);
  if (!active.ok) assert.equal(active.code, "round_active");

  const none = reviewReadmission({
    paused: undefined,
    roundActive: false,
    currentFileHash: "file-a",
  });
  assert.equal(none.ok, false);
  if (!none.ok) assert.equal(none.code, "not_paused");
});

function operation(
  over: Partial<DirectorReviewOperation> = {},
): DirectorReviewOperation {
  return {
    operationId: "op-1",
    runId: "run-1",
    ref: "2",
    planPath: "/repo/.pi/plans/plan.md",
    planHash: "plan-hash",
    artifactSha256: "artifact",
    bodySha256: "body",
    round: 1,
    ...over,
  };
}

const live = {
  runId: "run-1",
  ref: "2",
  usedPlanPath: "/repo/.pi/plans/plan.md",
  planHash: "plan-hash",
  artifactSha256: "artifact",
  bodySha256: "body",
};

test("the retained Director audit resumes only against the same exact bytes", () => {
  assert.deepEqual(directorReviewResumeAdmission(operation(), live), { ok: true });
  assert.deepEqual(directorReviewResumeRoute({ ok: true }), { kind: "same" });
});

test("a changed artifact, row or run makes the retained audit stale", () => {
  for (const change of [
    { artifactSha256: "changed" },
    { bodySha256: "changed" },
    { planHash: "changed" },
  ]) {
    const decision = directorReviewResumeAdmission(operation(), {
      ...live,
      ...change,
    });
    assert.equal(decision.ok, false);
    if (!decision.ok) {
      assert.equal(decision.code, "stale_snapshot");
      assert.equal(directorReviewResumeRoute(decision).kind, "fresh");
    }
  }
  const otherRun = directorReviewResumeAdmission(operation(), {
    ...live,
    runId: "run-2",
  });
  assert.equal(otherRun.ok, false);
});

test("a missing retained operation is a fresh admission, never a silent reuse", () => {
  const decision = directorReviewResumeAdmission(undefined, live);
  assert.equal(decision.ok, false);
  if (!decision.ok) {
    assert.equal(decision.code, "not_director_audit");
    assert.equal(directorReviewResumeRoute(decision).kind, "fresh");
  }
});

test("a parked automatic gate keeps the Planner turn, a manual pause does not", () => {
  assert.equal(
    reviewPauseKeepsPlannerTurn({
      gatePhase: "auditing",
      paused: true,
      automatic: true,
    }),
    true,
  );
  assert.equal(
    reviewPauseKeepsPlannerTurn({
      gatePhase: "idle",
      paused: true,
      automatic: true,
    }),
    false,
  );
  assert.equal(
    reviewPauseKeepsPlannerTurn({
      gatePhase: "auditing",
      paused: true,
      automatic: false,
    }),
    false,
  );
});
