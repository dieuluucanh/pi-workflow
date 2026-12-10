/**
 * Director review engine — pure admission, record lifetime and renderers.
 * No session, child, file or provider is created.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DIRECTOR_REVIEW_LIMITS,
  directorPlanReadyWake,
  directorReviewAdmission,
  directorReviewNextAction,
  directorReviewStatusLine,
  recordDirectorReview,
  restoreDirectorReviewRecord,
  type DirectorReviewRecord,
} from "./director-review.ts";
import {
  createDirectorRun,
  type DirectorMilestone,
  type DirectorRun,
} from "./director-run.ts";

const config = undefined;
void config;

function runWith(
  overrides: Partial<DirectorMilestone> = {},
): DirectorRun {
  const run = createDirectorRun({
    runId: "run-review",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    roadmapHash: "roadmap-hash",
    gate: "roadmap",
    createdAt: 1,
  });
  run.rows.push({
    ref: "1",
    text: "F0",
    status: "plan_ready",
    planPath: "/work/.pi/plans/f0.md",
    planHash: "whole-hash",
    planHashBody: "body-hash",
    plannerAttempts: 1,
    orchestratorAttempts: 0,
    feedbackRounds: 0,
    questions: 0,
    attempts: [],
    ...overrides,
  });
  return run;
}

function admission(run: DirectorRun, over: Partial<Parameters<typeof directorReviewAdmission>[2]> = {}) {
  return directorReviewAdmission(run, "1", {
    liveChild: false,
    activeReview: false,
    custodyBlocker: false,
    origin: "model",
    ...over,
  });
}

test("admission: only a plan_ready row with a bound artifact and budget is allowed", () => {
  assert.equal(admission(runWith()).ok, true);
  assert.equal(
    (admission(runWith({ status: "pending" })) as { code?: string }).code,
    "not_plan_ready",
  );
  assert.equal(
    (admission(runWith(), { liveChild: true }) as { code?: string }).code,
    "live_child",
  );
  assert.equal(
    (admission(runWith(), { activeReview: true }) as { code?: string }).code,
    "review_active",
  );
  assert.equal(
    (admission(runWith(), { custodyBlocker: true }) as { code?: string }).code,
    "custody_release_pending",
  );
  assert.equal(
    (admission(runWith({ reviewVerdict: "approved" })) as { code?: string })
      .code,
    "already_approved",
  );
  assert.equal(
    (admission(runWith({ planPath: undefined })) as { code?: string }).code,
    "artifact_missing",
  );
  assert.equal(
    (
      admission(
        runWith({ reviewVerdict: "failed", reviewRetries: 40 }),
      ) as { code?: string }
    ).code,
    "model_review_requires_operator",
  );
  assert.equal(
    (
      admission(
        runWith({ reviewVerdict: "rejected", reviewAttempts: 40 }),
      ) as { code?: string }
    ).code,
    "model_review_requires_operator",
  );
  // The operator's host origin may retry the exact bound bytes at any
  // observed count.
  assert.equal(
    admission(runWith({ reviewVerdict: "failed", reviewRetries: 40 }), {
      origin: "host",
    }).ok,
    true,
  );
  assert.equal(
    admission(runWith({ reviewVerdict: "rejected", reviewAttempts: 40 }), {
      origin: "host",
    }).ok,
    true,
  );
  assert.equal(directorReviewAdmission(undefined, "1", {
    liveChild: false,
    activeReview: false,
    custodyBlocker: false,
    origin: "model",
  }).ok, false);
});

test("record: one counter and one row record, artifact mismatch refused", () => {
  const record: DirectorReviewRecord = {
    verdict: "failed",
    source: "director",
    at: 10,
    modelLabel: "command-code/deepseek",
    modelSource: "profile:openAI",
    artifactSha256: "a".repeat(64),
    bodySha256: "b".repeat(64),
    failure: { kind: "provider", reason: "429 quota", at: 10 },
    findings: [{ id: "F1", severity: "high", summary: "fix it" }],
    findingCount: 1,
  };
  const run = runWith({
    reviewedPlanArtifact: {
      path: "/work/.pi/plans/f0.md",
      sha256: "a".repeat(64),
      bodySha256: "b".repeat(64),
    },
  });
  const recorded = recordDirectorReview(run, "1", {
    record,
    increment: "retries",
  });
  assert.equal(recorded.ok, true);
  if (!recorded.ok) return;
  const row = recorded.value.rows[0]!;
  assert.equal(row.reviewVerdict, "failed");
  assert.equal(row.review?.failure?.kind, "provider");
  assert.equal(row.reviewAttempts, 0);
  assert.equal(row.reviewRetries, 1);
  assert.equal(row.review?.attempt, 0);
  assert.equal(row.review?.retry, 1);

  const mismatch = recordDirectorReview(run, "1", {
    record: { ...record, artifactSha256: "c".repeat(64) },
    increment: "none",
  });
  assert.equal(mismatch.ok, false);
});

test("renderers: wake/action/status are verdict-shaped and bounded", () => {
  assert.match(directorPlanReadyWake("approved"), /director_approve/);
  assert.match(
    directorPlanReadyWake("failed", { kind: "provider", reason: "429", at: 1 }),
    /\/director review/,
  );
  assert.match(directorPlanReadyWake("rejected"), /director_feedback/);
  assert.equal(
    directorReviewNextAction(runWith().rows[0]),
    "director_retry (no review verdict)",
  );
  assert.equal(
    directorReviewNextAction(runWith({ reviewVerdict: "approved" }).rows[0]),
    "director_approve",
  );
  assert.match(
    directorReviewNextAction(
      runWith({ reviewVerdict: "failed", reviewRetries: 1 }).rows[0],
    ),
    /director_review/,
  );
  const line = directorReviewStatusLine(
    runWith({
      reviewVerdict: "failed",
      reviewRetries: 1,
      review: {
        verdict: "failed",
        source: "director",
        at: 1,
        modelLabel: "m",
        findings: Array.from(
          { length: DIRECTOR_REVIEW_LIMITS.maxFindings },
          (_, index) => ({
            id: `F${index}`,
            severity: "high",
            summary: "x".repeat(300),
          }),
        ),
        findingCount: DIRECTOR_REVIEW_LIMITS.maxFindings,
      },
    }).rows[0]!,
  );
  assert.ok(line.length <= 600, `status line is ${line.length}`);
  assert.ok(line.includes("findings 20"));
  assert.doesNotMatch(line, /attempts \d+\/|retries \d+\//);
  assert.match(line, /attempts \d+|retries \d+/);
});

test("record: observed counters above the former maxima still increment", () => {
  const run = runWith({
    reviewedPlanArtifact: {
      path: "/work/.pi/plans/f0.md",
      sha256: "a".repeat(64),
      bodySha256: "b".repeat(64),
    },
    reviewAttempts: 40,
    reviewRetries: 40,
  });
  const record: DirectorReviewRecord = {
    verdict: "approved",
    source: "director",
    at: 10,
    modelLabel: "m",
    artifactSha256: "a".repeat(64),
    bodySha256: "b".repeat(64),
  };
  const noted = recordDirectorReview(run, "1", { record, increment: "attempts" });
  assert.equal(noted.ok, true);
  if (!noted.ok) return;
  assert.equal(noted.value.rows[0]?.reviewAttempts, 41);
  const retried = recordDirectorReview(run, "1", { record, increment: "retries" });
  assert.equal(retried.ok, true);
  if (!retried.ok) return;
  assert.equal(retried.value.rows[0]?.reviewRetries, 41);
});

test("restore: a malformed review record is dropped, not reinterpreted", () => {
  assert.equal(restoreDirectorReviewRecord({ verdict: "approved" }), undefined);
  assert.equal(
    restoreDirectorReviewRecord({
      verdict: "approved",
      source: "handoff",
      at: 1,
      modelLabel: "m",
    })?.verdict,
    "approved",
  );
});
