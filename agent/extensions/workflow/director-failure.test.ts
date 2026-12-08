/**
 * Workflow Extension — Director failure semantics and caps.
 *
 * Caps refuse before a child is created; a phase timeout settles the child and
 * is retryable. No SDK session, provider or terminal is touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createDirectorChildController,
  dispatchOrchestratorChild,
  dispatchPlannerChild,
  plannerFeedbackAllowed,
} from "./director-child-controller.ts";
import type { CreateOrchestratorChildResult } from "./orchestrator-child-session.ts";

const created: CreateOrchestratorChildResult = {
  ok: true,
  child: { sessionFile: "/tmp/child.jsonl" } as never,
  generation: "g",
  composition: { generation: "g" } as never,
};

function common() {
  return {
    cwd: "/work",
    agentDir: "/agent",
    modelRef: { provider: "p", id: "m" },
    findModel: () => ({ provider: "p", id: "m" }),
    selfExtensionPath: "/test/workflow/index.ts",
    rootSessionId: "root-1",
    parentSessionId: "root-1",
  };
}

function planner(overrides: Record<string, unknown> = {}) {
  return {
    ...common(),
    milestoneRef: "2",
    milestoneText: "Plan milestone 2",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    reviewRequired: true,
    questionsAsked: 0,
    maxQuestions: 4,
    plannerAttempts: 0,
    maxPlannerAttempts: 3,
    create: async () => created,
    ...overrides,
  } as Parameters<typeof dispatchPlannerChild>[0];
}

function orchestrator(overrides: Record<string, unknown> = {}) {
  return {
    ...common(),
    milestoneRef: "2",
    milestoneText: "Plan milestone 2",
    planPath: "/p.md",
    planHash: "h",
    orchestratorAttempts: 0,
    maxOrchestratorAttempts: 2,
    create: async () => created,
    ...overrides,
  } as Parameters<typeof dispatchOrchestratorChild>[0];
}

test("planner question and attempt caps refuse before creating a child", async () => {
  let calls = 0;
  const create = async () => {
    calls += 1;
    return created;
  };
  const question = await dispatchPlannerChild(
    planner({ questionsAsked: 4, maxQuestions: 4, create }),
  );
  assert.equal(question.ok, false);
  if (!question.ok) assert.equal(question.code, "question_cap");

  const attempt = await dispatchPlannerChild(
    planner({ plannerAttempts: 3, maxPlannerAttempts: 3, create }),
  );
  assert.equal(attempt.ok, false);
  if (!attempt.ok) assert.equal(attempt.code, "planner_cap");
  assert.equal(calls, 0);
});

test("the orchestrator attempt cap refuses before creating a child", async () => {
  let calls = 0;
  const result = await dispatchOrchestratorChild(
    orchestrator({
      orchestratorAttempts: 2,
      maxOrchestratorAttempts: 2,
      create: async () => {
        calls += 1;
        return created;
      },
    }),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "orchestrator_cap");
  assert.equal(calls, 0);
});

test("the feedback cap refuses another round", () => {
  assert.equal(
    plannerFeedbackAllowed({
      milestoneRef: "2",
      feedbackRounds: 1,
      maxFeedbackRounds: 5,
    }).ok,
    true,
  );
  const capped = plannerFeedbackAllowed({
    milestoneRef: "2",
    feedbackRounds: 5,
    maxFeedbackRounds: 5,
  });
  assert.equal(capped.ok, false);
  if (!capped.ok) assert.equal(capped.code, "feedback_cap");
});

test("a phase timeout settles the child and retry is one more attempt", () => {
  let clock = 0;
  const controller = createDirectorChildController({
    now: () => clock,
    retentionMs: 100,
    timeouts: { starting: 10, running: 20, question_pending: 30 },
  });
  controller.begin("planner", "2");
  controller.markStarted();
  clock = 21;
  assert.equal(controller.timeoutAt(), 20);
  assert.equal(controller.markTimeout().ok, true);
  assert.equal(controller.state().settlement, "timeout");
  assert.equal(controller.retained(120), true);
  assert.equal(controller.retained(122), false);

  assert.equal(controller.retry().ok, true);
  assert.equal(controller.state().phase, "starting");
  assert.equal(controller.state().attempts, 1);
  assert.equal(controller.state().settlement, "none");
});
