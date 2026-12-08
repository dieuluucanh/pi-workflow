/**
 * Workflow Extension — Director child dispatch tests.
 *
 * Pure lineage/kickoff/cap assembly with an injected child factory. No SDK
 * session, provider or terminal is created.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createDirectorChildController,
  directorChildExclusivePhase,
  dispatchOrchestratorChild,
  dispatchPlannerChild,
  plannerFeedbackAllowed,
  type OrchestratorDispatchInput,
  type PlannerDispatchInput,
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

function planner(
  overrides: Partial<PlannerDispatchInput> = {},
): PlannerDispatchInput {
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
  };
}

function orchestrator(
  overrides: Partial<OrchestratorDispatchInput> = {},
): OrchestratorDispatchInput {
  return {
    ...common(),
    milestoneRef: "2",
    milestoneText: "Execute plan 2",
    planPath: "/work/.pi/plans/plan-2.md",
    planHash: "abc",
    orchestratorAttempts: 0,
    maxOrchestratorAttempts: 2,
    create: async () => created,
    ...overrides,
  };
}

test("custody projection: active turns are exclusive, settled states are not", () => {
  assert.equal(directorChildExclusivePhase("running"), "running");
  assert.equal(directorChildExclusivePhase("starting"), "starting");
  assert.equal(directorChildExclusivePhase("question_pending"), "paused");
  assert.equal(directorChildExclusivePhase("plan_ready"), "paused");
  assert.equal(directorChildExclusivePhase("run_end"), "paused");
  assert.equal(directorChildExclusivePhase("failed"), "paused");
  assert.equal(directorChildExclusivePhase("timeout"), "paused");
  assert.equal(directorChildExclusivePhase("idle"), "idle");
  assert.equal(directorChildExclusivePhase("disposed"), "disposed");
});

test("planner dispatch builds a Plan lineage and the bounded kickoff", async () => {
  let seen: unknown;
  const result = await dispatchPlannerChild(
    planner({
      create: async (input) => {
        seen = input;
        return created;
      },
    }),
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.lineage.role, "planner");
  assert.equal(result.lineage.mode, "plan");
  assert.equal(result.lineage.mayReview, true);
  assert.equal(result.lineage.reviewRequired, true);
  assert.match(result.kickoff, /Director is your only interlocutor/);
  assert.match(result.kickoff, /plan_ready/);
  assert.equal((seen as { role?: string }).role, "planner");
  assert.equal(result.child.ok, true);
});

test("the question cap refuses before a child is created", async () => {
  let calls = 0;
  const result = await dispatchPlannerChild(
    planner({
      questionsAsked: 4,
      maxQuestions: 4,
      create: async () => {
        calls += 1;
        return created;
      },
    }),
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "question_cap");
  assert.equal(calls, 0);
});

test("orchestrator dispatch builds a full Orchestrator lineage and kickoff", async () => {
  const result = await dispatchOrchestratorChild(orchestrator());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.lineage.role, "orchestrator");
  assert.equal(result.lineage.mode, "orchestrator");
  assert.equal(result.lineage.mayOrchestrate, true);
  assert.equal(result.lineage.planHash, "abc");
  assert.match(result.kickoff, /orchestrator_start/);
  assert.match(result.kickoff, /run_end/);
});

test("the orchestrator attempt cap refuses before a child is created", async () => {
  const result = await dispatchOrchestratorChild(
    orchestrator({ orchestratorAttempts: 2, maxOrchestratorAttempts: 2 }),
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "orchestrator_cap");
});

test("controller: the full planner → plan_ready → feedback → run_end lifecycle", () => {
  let clock = 0;
  const c = createDirectorChildController({
    now: () => clock,
    retentionMs: 1_000,
    timeouts: { starting: 50, running: 100, question_pending: 200 },
  });
  assert.equal(c.begin("planner", "m1").ok, true);
  assert.equal(c.state().phase, "starting");
  assert.equal(c.timeoutAt(), 50);
  clock = 10;
  assert.equal(c.markStarted().ok, true);
  assert.equal(c.timeoutAt(), 110);
  clock = 20;
  assert.equal(c.markQuestion("q1").ok, true);
  const pending = c.state();
  assert.equal(pending.phase, "question_pending");
  assert.equal(pending.questionId, "q1");
  assert.equal(pending.questionsAsked, 1);
  assert.equal(c.timeoutAt(), 220);
  clock = 30;
  assert.equal(c.answer().ok, true);
  assert.equal(c.state().phase, "running");
  assert.equal(c.state().questionId, undefined);
  clock = 40;
  assert.equal(c.markPlanReady("hash").ok, true);
  assert.equal(c.state().settlement, "plan");
  assert.equal(c.retained(1_039), true);
  assert.equal(c.retained(1_041), false);
  clock = 50;
  assert.equal(c.feedback().ok, true);
  assert.equal(c.state().phase, "running");
  assert.equal(c.state().feedbackRounds, 1);
  assert.equal(c.state().settlement, "none");
  assert.equal(c.markPlanReady("hash-2").ok, true);
  assert.equal(c.markRunEnd({} as never).ok, true);
  assert.equal(c.state().phase, "run_end");
  assert.equal(c.state().settlement, "run_end");
  assert.equal(c.exclusivePhase(), "paused");
  assert.equal(c.dispose().ok, true);
  assert.equal(c.state().phase, "disposed");
  assert.equal(c.state().settlement, "run_end");
});

test("controller: refusals keep the previous state", () => {
  const c = createDirectorChildController({ now: () => 1 });
  assert.equal(c.begin("planner", "m1").ok, true);
  assert.equal(c.markQuestion("q").ok, false, "not running yet");
  assert.equal(c.markStarted().ok, true);
  assert.equal(c.markQuestion("q").ok, true);
  assert.equal(c.markQuestion("q2").ok, false, "only one open question");
  assert.equal(c.answer().ok, true);
  assert.equal(c.answer().ok, false, "nothing pending");
  assert.equal(c.feedback().ok, false, "not plan_ready");
  assert.equal(c.retry().ok, false, "retry needs a settled child");
  assert.equal(c.markPlanReady("h").ok, true);
  assert.equal(c.markRunEnd({} as never).ok, true);
  assert.equal(c.markRunEnd({} as never).ok, false, "already ended");
});

test("controller: timeout and retry settle for retention", () => {
  let clock = 0;
  const c = createDirectorChildController({
    now: () => clock,
    retentionMs: 500,
    timeouts: { starting: 25, running: 50, question_pending: 75 },
  });
  c.begin("orchestrator", "m2");
  clock = 26;
  assert.equal(c.markTimeout().ok, true);
  assert.equal(c.state().settlement, "timeout");
  assert.equal(c.retained(525), true);
  assert.equal(c.retained(527), false);
  assert.equal(c.retry().ok, true);
  assert.equal(c.state().phase, "starting");
  assert.equal(c.state().attempts, 1);
  assert.equal(c.state().settlement, "none");
  assert.equal(c.markStarted().ok, true);
  assert.equal(c.exclusivePhase(), "running");
  assert.equal(c.dispose().ok, true);
  assert.equal(c.state().settlement, "cancelled");
});

test("the feedback cap refuses another round", () => {
  assert.equal(
    plannerFeedbackAllowed({
      milestoneRef: "2",
      feedbackRounds: 1,
      maxFeedbackRounds: 2,
    }).ok,
    true,
  );
  const capped = plannerFeedbackAllowed({
    milestoneRef: "2",
    feedbackRounds: 2,
    maxFeedbackRounds: 2,
  });
  assert.equal(capped.ok, false);
  if (!capped.ok) assert.equal(capped.code, "feedback_cap");
});
