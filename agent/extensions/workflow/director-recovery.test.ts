/**
 * Workflow Extension — Director recovery tests.
 *
 * Restore is fail-closed, a live run is interrupted after reload, and the
 * `/director` verbs are pure transitions over the run record.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  beginPlanner,
  bindMilestones,
  closeDirectorMilestone,
  createDirectorRun,
  directorCommandTransition,
  interruptRun,
  restoreDirectorRun,
  type DirectorRunCaps,
} from "./director-run.ts";

const caps: DirectorRunCaps = {
  maxMilestones: 3,
  maxPlannerAttempts: 2,
  maxOrchestratorAttempts: 2,
  maxQuestionsPerMilestone: 4,
  maxPlanFeedbackRounds: 2,
};

function bound(two = true) {
  const result = bindMilestones(
    createDirectorRun({
      runId: "run-recovery",
      roadmapPath: "/work/.pi/plans/roadmap-director.md",
      roadmapHash: "h",
      gate: "roadmap",
      createdAt: 1,
    }),
    two ? [{ text: "Storage" }, { text: "API" }] : [{ text: "Storage" }],
    caps,
  );
  if (!result.ok) throw new Error(result.reason);
  return result.value;
}

test("restore is fail-closed for an unreadable record", () => {
  const run = bound();
  assert.equal(restoreDirectorRun(run).ok, true);
  assert.equal(restoreDirectorRun({ ...run, version: 99 }).ok, false);
  assert.equal(restoreDirectorRun({ ...run, phase: "someday" }).ok, false);
  assert.equal(
    restoreDirectorRun({
      ...run,
      rows: [{ ...run.rows[0], status: "someday" }],
    }).ok,
    false,
  );
});

test("exact artifact provenance round-trips and malformed-present proof grants nothing", () => {
  const run = bound();
  const withArtifacts = {
    ...run,
    roadmapArtifact: { path: "/work/.pi/plans/roadmap-director.md", sha256: "a".repeat(64) },
    rows: run.rows.map((row, index) =>
      index === 0
        ? {
            ...row,
            reviewedPlanArtifact: {
              path: "/work/.pi/plans/plan.md",
              sha256: "b".repeat(64),
              bodySha256: "c".repeat(64),
            },
          }
        : row,
    ),
  };
  const restored = restoreDirectorRun(withArtifacts);
  assert.equal(restored.ok, true);
  if (!restored.ok) return;
  assert.equal(restored.value.roadmapArtifact?.sha256, "a".repeat(64));
  assert.equal(
    restored.value.rows[0]?.reviewedPlanArtifact?.bodySha256,
    "c".repeat(64),
  );

  // Malformed-present authority is dropped, never reinterpreted as absent-with-
  // authority; the row stays readable history.
  const malformed = restoreDirectorRun({
    ...withArtifacts,
    rows: [
      {
        ...withArtifacts.rows[0],
        reviewedPlanArtifact: { path: "/x", sha256: "not-a-sha" },
      },
    ],
  });
  assert.equal(malformed.ok, true);
  if (!malformed.ok) return;
  assert.equal(malformed.value.rows[0]?.reviewedPlanArtifact, undefined);
});

test("a live run is interrupted on restore and resumes to pending", () => {
  const run = bound();
  const begun = beginPlanner(run, "1", { maxPlannerAttempts: 3 }, {
    attemptId: "a1",
  });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const interrupted = interruptRun(begun.value);
  assert.equal(interrupted.phase, "interrupted");
  assert.equal(interrupted.rows[0]?.status, "interrupted");

  const resumed = directorCommandTransition(interrupted, "resume", 10);
  assert.equal(resumed.ok, true);
  if (!resumed.ok) return;
  assert.equal(resumed.value.phase, "running");
  assert.equal(resumed.value.rows[0]?.status, "pending");
});

test("abort closes open milestones but preserves accepted work", () => {
  const run = bound();
  const accepted = closeDirectorMilestone(run, "1", {
    status: "accepted",
    now: 10,
  });
  const aborted = directorCommandTransition(accepted, "abort", 20);
  assert.equal(aborted.ok, true);
  if (!aborted.ok) return;
  assert.equal(aborted.value.phase, "interrupted");
  assert.equal(aborted.value.rows[0]?.status, "accepted");
  assert.equal(aborted.value.rows[1]?.status, "interrupted");
});
