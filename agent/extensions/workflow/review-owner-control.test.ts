/**
 * Review owner operations — pause/resume admissions shared by `/review` and
 * the Director adapter, plus the exact-artifact Director audit descriptor.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  reviewPauseAdmission,
  reviewPauseKeepsPlannerTurn,
  reviewReadmission,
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
