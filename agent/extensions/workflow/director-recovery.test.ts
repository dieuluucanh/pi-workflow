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
  planDelivered,
  restoreDirectorRun,
  retryDirectorRow,
  type DirectorRunCaps,
} from "./director-run.ts";
import { buildWorkflowReport } from "./director-protocol.ts";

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

test("planDelivered records one review record and clears it on a new artifact", () => {
  const run = bound(false);
  const begun = beginPlanner(run, "1", { maxPlannerAttempts: 3 }, {
    attemptId: "a1",
  });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const report = buildWorkflowReport({
    id: "r-1",
    rootSessionId: "root",
    childKey: "planner-1",
    role: "planner",
    kind: "plan_ready",
    planPath: "/work/.pi/plans/f0.md",
    planHash: "h1",
    planHashBody: "b1",
    reviewVerdict: "failed",
    reviewFailure: {
      kind: "provider",
      reason: "429",
      providerError: "GoUsageLimitError",
      at: 5,
    },
    reviewModel: { label: "command-code/deepseek", source: "profile:openAI" },
    summary: "ready",
    createdAt: 5,
  });
  const delivered = planDelivered(begun.value, "1", {
    planPath: "/work/.pi/plans/f0.md",
    planHash: "h1",
    planHashBody: "b1",
    reviewVerdict: "failed",
    report,
  });
  assert.equal(delivered.ok, true);
  if (!delivered.ok) return;
  const row = delivered.value.rows[0]!;
  assert.equal(row.review?.verdict, "failed");
  assert.equal(row.review?.failure?.kind, "provider");
  assert.equal(row.review?.modelSource, "profile:openAI");
  assert.equal(row.reviewAttempts, 0);
  assert.equal(row.reviewRetries, 0);

  // A new body identity gets a fresh review budget and an unbound artifact.
  const withState = {
    ...delivered.value,
    rows: delivered.value.rows.map((candidate) =>
      candidate.ref === "1"
        ? {
            ...candidate,
            reviewedPlanArtifact: {
              path: "/work/.pi/plans/f0.md",
              sha256: "a".repeat(64),
              bodySha256: "b".repeat(64),
            },
            reviewAttempts: 1,
            reviewRetries: 1,
          }
        : candidate,
    ),
  };
  const retried = retryDirectorRow(withState, "1", { role: "planner" });
  assert.equal(retried.ok, true);
  if (!retried.ok) return;
  const begun2 = beginPlanner(retried.value, "1", { maxPlannerAttempts: 3 }, {
    attemptId: "a2",
  });
  assert.equal(begun2.ok, true);
  if (!begun2.ok) return;
  const report2 = buildWorkflowReport({
    id: "r-2",
    rootSessionId: "root",
    childKey: "planner-1",
    role: "planner",
    kind: "plan_ready",
    planPath: "/work/.pi/plans/f0-2.md",
    planHash: "h2",
    planHashBody: "b2",
    reviewVerdict: "approved",
    summary: "ready",
    createdAt: 6,
  });
  const delivered2 = planDelivered(begun2.value, "1", {
    planPath: "/work/.pi/plans/f0-2.md",
    planHash: "h2",
    planHashBody: "b2",
    reviewVerdict: "approved",
    report: report2,
  });
  assert.equal(delivered2.ok, true);
  if (!delivered2.ok) return;
  const row2 = delivered2.value.rows[0]!;
  assert.equal(row2.reviewedPlanArtifact, undefined);
  assert.equal(row2.reviewAttempts, 0);
  assert.equal(row2.reviewRetries, 0);
  assert.equal(row2.review?.verdict, "approved");
});
