/**
 * Director recovery admission table.
 *
 * One pure authority per row state: every verb is either admitted or refused
 * with a code and a legal alternative, and no open row state has zero legal
 * actions (the incident was exactly that deadlock).
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createDirectorRun,
  type DirectorMilestone,
  type DirectorRun,
} from "./director-run.ts";
import {
  directorRecoveryAdmission,
  type DirectorRecoveryAdmission,
} from "./director-recovery-admission.ts";

function run(rows: Array<Partial<DirectorMilestone>>): DirectorRun {
  const base = createDirectorRun({
    runId: "run-1",
    roadmapPath: "/work/.pi/plans/roadmap-director.md",
    roadmapHash: "hash",
    gate: "roadmap",
    createdAt: 1,
  });
  return {
    ...base,
    rows: rows.map((entry, index) => ({
      ref: String(index + 1),
      text: `milestone ${index + 1}`,
      status: "pending",
      plannerAttempts: 0,
      orchestratorAttempts: 0,
      feedbackRounds: 0,
      questions: 0,
      attempts: [],
      ...entry,
    })),
  };
}

function admission(
  rows: Array<Partial<DirectorMilestone>>,
  input: Parameters<typeof directorRecoveryAdmission>[2] = {
    maxRevisions: 3,
  },
): DirectorRecoveryAdmission {
  return directorRecoveryAdmission(run(rows), "1", input);
}

function refusedText(table: DirectorRecoveryAdmission, verb: string): string {
  return table.refused
    .filter((entry) => entry.verb === verb)
    .map((entry) => `${entry.code}: ${entry.reason}`)
    .join(" ");
}

test("a pending row may dispatch, skip or abort; review is roadmap-only", () => {
  const table = admission([{ status: "pending" }]);
  assert.deepEqual(table.admitted, ["dispatch", "skip", "abort"]);
  assert.match(refusedText(table, "review"), /roadmap_only/);
});

test("the incident shape admits resume for an in-place re-review", () => {
  // plan_ready + persisted failed verdict + no retained Planner + a newest
  // attempt that only recorded nodeId (resolved through the durable store).
  const table = admission(
    [
      {
        status: "plan_ready",
        reviewVerdict: "failed",
        planPath: "/work/.pi/plans/f0.md",
        planHash: "whole",
        planHashBody: "body",
        reviewRetries: 0,
        attempts: [
          {
            attemptId: "1-planner-1",
            role: "planner",
            turnToken: "1-planner-1.1",
            revision: 0,
            nodeId: "planner-4ef194",
            at: 1,
          },
        ],
      },
    ],
    { maxRevisions: 3, hasSession: true },
  );
  assert.ok(table.admitted.includes("resume"));
  // No retained Planner: delegate-review and feedback name the resume route.
  assert.match(refusedText(table, "delegate-review"), /director_resume/);
  assert.match(refusedText(table, "feedback"), /director_resume/);
  // Approve is never legal for a failed verdict.
  assert.match(refusedText(table, "approve"), /review_failed/);
  assert.match(refusedText(table, "dispatch"), /not_pending/);
});

test("a retained Planner admits delegate-review and feedback", () => {
  const table = admission(
    [
      {
        status: "plan_ready",
        reviewVerdict: "failed",
        reviewRetries: 0,
        feedbackRounds: 1,
      },
    ],
    { maxRevisions: 3, childPhase: "plan_ready" },
  );
  assert.ok(table.admitted.includes("delegate-review"));
  assert.ok(table.admitted.includes("feedback"));
});

test("the re-review budget is the existing revision cap and names skip/abort", () => {
  const table = admission(
    [
      {
        status: "plan_ready",
        reviewVerdict: "failed",
        reviewRetries: 3,
      },
    ],
    { maxRevisions: 3 },
  );
  assert.equal(table.admitted.includes("resume"), false);
  assert.match(refusedText(table, "resume"), /review_budget_spent/);
  assert.match(refusedText(table, "resume"), /skip, abort/);
  assert.ok(table.admitted.includes("retry"));
  assert.ok(table.admitted.includes("skip"));
});

test("an approved plan admits approve; a rejected one does not", () => {
  const approved = admission([{ status: "plan_ready", reviewVerdict: "approved" }]);
  assert.ok(approved.admitted.includes("approve"));
  const rejected = admission([{ status: "plan_ready", reviewVerdict: "rejected" }]);
  assert.equal(rejected.admitted.includes("approve"), false);
  assert.match(refusedText(rejected, "approve"), /review_missing/);
  assert.ok(rejected.admitted.includes("retry"));
});

test("a failed row with no recorded session is told to retry, not resume", () => {
  const table = admission([{ status: "failed" }]);
  assert.equal(table.admitted.includes("resume"), false);
  assert.match(refusedText(table, "resume"), /no_recorded_session/);
  assert.match(refusedText(table, "resume"), /retry/);
  assert.ok(table.admitted.includes("retry"));

  const withSession = admission([{ status: "failed" }], {
    maxRevisions: 3,
    hasSession: true,
  });
  assert.ok(withSession.admitted.includes("resume"));
});

test("a paused run lists only runnable verbs", () => {
  const table = admission([{ status: "failed" }], {
    maxRevisions: 3,
    paused: true,
  });
  assert.deepEqual(table.admitted, ["resume", "skip", "abort"]);
  for (const verb of ["retry", "feedback", "delegate-review", "dispatch", "approve"]) {
    assert.match(refusedText(table, verb), /run_paused/);
  }
});

test("an exhausted quota refuses recovery and names the profile switch", () => {
  const table = admission(
    [{ status: "plan_ready", reviewVerdict: "failed" }],
    { maxRevisions: 3, quotaExhausted: true },
  );
  assert.equal(table.admitted.includes("resume"), false);
  assert.match(refusedText(table, "resume"), /operator_recovery_required/);
  assert.match(refusedText(table, "resume"), /\/profile/);
});

test("no open row state has zero legal actions", () => {
  const statuses: Array<DirectorMilestone["status"]> = [
    "pending",
    "planner",
    "plan_ready",
    "approved",
    "orchestrator",
    "failed",
    "interrupted",
  ];
  const verdicts: Array<DirectorMilestone["reviewVerdict"]> = [
    undefined,
    "approved",
    "off",
    "rejected",
    "failed",
  ];
  for (const status of statuses) {
    for (const reviewVerdict of verdicts) {
      for (const childPhase of [undefined, "plan_ready"]) {
        for (const hasSession of [false, true]) {
          const table = admission([{ status, reviewVerdict }], {
            maxRevisions: 3,
            ...(childPhase === undefined ? {} : { childPhase }),
            hasSession,
          });
          assert.ok(
            table.admitted.length > 0,
            `${status}/${reviewVerdict ?? "none"}/child=${childPhase ?? "none"}/session=${hasSession}: no legal action; refused ${JSON.stringify(
              table.refused.map((entry) => entry.code),
            )}`,
          );
        }
      }
    }
  }
});

test("a closed row has no recovery verb", () => {
  const table = admission([{ status: "accepted" }]);
  assert.deepEqual(table.admitted, []);
  assert.match(refusedText(table, "retry"), /row_closed/);
});
