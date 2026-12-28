/**
 * Director review engine — pure admission, record lifetime and renderers.
 * No session, child, file or provider is created.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DIRECTOR_REVIEW_LIMITS,
  directorPlanReadyWake,
  directorReviewNextAction,
  directorReviewStatusLine,
  restoreDirectorReviewRecord,
  roadmapReviewChanged,
  roadmapReviewPath,
  roadmapReviewPausedForRoadmap,
  roadmapReviewRunOutcome,
} from "./director-review.ts";
import {
  createDirectorRun,
  type DirectorMilestone,
  type DirectorRun,
} from "./director-run.ts";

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

test("renderers: wake/action/status are verdict-shaped and bounded", () => {
  assert.match(directorPlanReadyWake("approved"), /director_approve/);
  assert.match(
    directorPlanReadyWake("failed", { kind: "provider", reason: "429", at: 1 }),
    /director_delegate_review/,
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
    /director_delegate_review/,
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

test("roadmap review: target, pause-safe restore and appendix invalidation", () => {
  assert.equal(
    roadmapReviewPath(
      { roadmapPath: "/repo/.pi/plans/roadmap.md" },
      "/repo/.pi/plans/current.md",
    ),
    "/repo/.pi/plans/roadmap.md",
  );
  assert.equal(
    roadmapReviewPath(undefined, "/repo/.pi/plans/current.md"),
    "/repo/.pi/plans/current.md",
  );
  assert.equal(roadmapReviewPath({}, undefined), undefined);

  const savedPause = { planHash: "old" };
  assert.equal(roadmapReviewPausedForRoadmap(undefined, savedPause), false);
  assert.equal(roadmapReviewPausedForRoadmap(savedPause, savedPause), false);
  assert.equal(
    roadmapReviewPausedForRoadmap({ planHash: "new" }, savedPause),
    true,
  );

  assert.equal(roadmapReviewChanged("# Plan\n", "# Plan\n"), false);
  assert.equal(
    roadmapReviewChanged(
      "# Plan\n",
      "# Plan\n\n## Reviewer Revisions (round 1)\nNo findings — the plan was submitted unchanged.\n",
    ),
    true,
  );
});

test("roadmap review outcome: a bound run refuses every completed review", () => {
  const reviewed =
    "# Plan\n\n## Reviewer Revisions (round 1)\nNo findings — the plan was submitted unchanged.\n";
  const changed = roadmapReviewChanged("# Plan\n", reviewed);
  assert.equal(changed, true);
  const bound = roadmapReviewRunOutcome({
    runBound: true,
    changed,
    planPath: "/repo/.pi/plans/roadmap.md",
  });
  assert.equal(bound.ok, false);
  assert.equal(bound.code, "roadmap_changed");
  assert.match(bound.text, /start a new session/);
  const authoring = roadmapReviewRunOutcome({
    runBound: false,
    changed,
    planPath: "/repo/.pi/plans/roadmap.md",
  });
  assert.equal(authoring.ok, true);
  assert.match(authoring.text, /appended/);
  const unchangedBound = roadmapReviewRunOutcome({
    runBound: true,
    changed: false,
    planPath: "/repo/.pi/plans/roadmap.md",
  });
  assert.equal(unchangedBound.ok, true);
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


test("wake and status suggestions follow the effective admitted actions and separate routes", () => {
  assert.match(
    directorPlanReadyWake("rejected", undefined, {
      actions: ["director_retry", "director_skip"],
    }),
    /Legal actions: director_retry, director_skip/,
  );
  assert.doesNotMatch(
    directorPlanReadyWake("rejected", undefined, {
      actions: ["director_retry", "director_skip"],
    }),
    /director_feedback/,
  );
  const wake = directorPlanReadyWake(
    "failed",
    { kind: "bootstrap", reason: "not in model registry", at: 1 },
    {
      actions: ["director_resume", "director_retry"],
      failureRoute: "command-code/deepseek",
      selectedRoute: "opencode-go/subq",
    },
  );
  assert.match(wake, /director_resume/);
  assert.match(wake, /Failing route: command-code\/deepseek/);
  assert.match(wake, /currently selected replacement: opencode-go\/subq/);
  const line = directorReviewStatusLine(
    runWith({
      reviewVerdict: "failed",
      review: {
        verdict: "failed",
        source: "handoff",
        at: 1,
        modelLabel: "command-code/deepseek",
        failure: { kind: "bootstrap", reason: "not in registry", at: 1 },
      },
    }).rows[0]!,
    { actions: ["director_resume", "director_retry"], reviewRoute: "opencode-go/subq" },
  );
  assert.match(line, /failing model command-code\/deepseek/);
  assert.match(line, /selected reviewer opencode-go\/subq/);
  assert.match(line, /next director_resume, director_retry/);
});
