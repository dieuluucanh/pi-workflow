/**
 * Workflow Extension — Planner child caps and failure reports.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  dispatchPlannerChild,
  failedPlannerReport,
  plannerFeedbackAllowed,
} from "./director-child-controller.ts";

const base = {
  cwd: "/work",
  agentDir: "/agent",
  modelRef: { provider: "p", id: "m" },
  findModel: () => ({ provider: "p", id: "m" }),
  selfExtensionPath: "/test/workflow/index.ts",
  rootSessionId: "root-1",
  parentSessionId: "root-1",
  milestoneRef: "2",
  milestoneText: "Plan milestone 2",
  roadmapPath: "/work/.pi/plans/roadmap.md",
  reviewRequired: true,
  questionsAsked: 0,
  maxQuestions: 4,
  plannerAttempts: 3,
  maxPlannerAttempts: 3,
  create: async () => {
    throw new Error("must not create");
  },
};

test("the planner attempt cap refuses before a child is created", async () => {
  const result = await dispatchPlannerChild(base);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "planner_cap");
});

test("the feedback cap refuses a re-prompt", () => {
  const result = plannerFeedbackAllowed({
    milestoneRef: "2",
    feedbackRounds: 5,
    maxFeedbackRounds: 5,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "feedback_cap");
});

test("a failed planner report is a failed record", () => {
  const report = failedPlannerReport({
    milestoneRef: "2",
    rootSessionId: "root-1",
    childKey: "planner-abc123",
    reason: "no plan written",
    createdAt: 1,
  });
  assert.equal(report.kind, "failed");
  assert.equal(report.role, "planner");
  assert.match(report.summary, /no plan written/);
});
