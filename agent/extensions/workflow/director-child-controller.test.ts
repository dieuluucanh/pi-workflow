/**
 * Workflow Extension — Director child dispatch tests.
 *
 * Pure lineage/kickoff assembly with an injected child factory. No SDK
 * session, provider or terminal is created.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createDirectorChildController,
  directorChildExclusivePhase,
  directorChildIsLive,
  dispatchOrchestratorChild,
  dispatchPlannerChild,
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

test("planner kickoff receives a planner-scoped recovery brief without becoming a plan_ready instruction for Orchestrator", async () => {
  const plannerResult = await dispatchPlannerChild(
    planner({ recoveryBrief: "Resume the planning task with the exact recovery direction." }),
  );
  assert.equal(plannerResult.ok, true);
  if (plannerResult.ok) {
    assert.match(plannerResult.kickoff, /Planner recovery context/);
    assert.match(plannerResult.kickoff, /exact recovery direction/);
  }
  const orchestratorResult = await dispatchOrchestratorChild(orchestrator());
  assert.equal(orchestratorResult.ok, true);
  if (orchestratorResult.ok) {
    assert.doesNotMatch(orchestratorResult.kickoff, /Planner recovery context/);
    assert.doesNotMatch(orchestratorResult.kickoff, /plan_ready/);
  }
});

test("paused question restores without minting a turn and output-limit continuation mints exactly one", () => {
  const c = createDirectorChildController({ now: () => 10 });
  c.begin("planner", "m1", { attemptId: "m1-planner-1", turnToken: "m1-planner-1.1" });
  c.markStarted();
  c.markQuestion("q1");
  c.markPaused();
  assert.equal(c.restorePausedQuestion("q1").ok, true);
  assert.equal(c.state().phase, "question_pending");
  assert.equal(c.state().turnToken, "m1-planner-1.1");
  const running = createDirectorChildController({ now: () => 20 });
  running.begin("planner", "m1", { attemptId: "m1-planner-1", turnToken: "m1-planner-1.1" });
  running.markStarted();
  assert.equal(running.continueAfterOutputLimit().ok, true);
  assert.equal(running.state().turnToken, "m1-planner-1.2");
});

test("a large question count never refuses a dispatch", async () => {
  let calls = 0;
  const result = await dispatchPlannerChild(
    planner({
      questionsAsked: 40,
      create: async () => {
        calls += 1;
        return created;
      },
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(calls, 1);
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

test("orchestrator dispatch admits a reserved increment", async () => {
  const result = await dispatchOrchestratorChild(orchestrator());
  assert.equal(result.ok, true);
});

test("controller: the full planner → plan_ready → feedback → run_end lifecycle", () => {
  let clock = 0;
  const c = createDirectorChildController({
    now: () => clock,
    retentionMs: 1_000,
  });
  assert.equal(c.begin("planner", "m1").ok, true);
  assert.equal(c.state().phase, "starting");
  clock = 10;
  assert.equal(c.markStarted().ok, true);
  clock = 20;
  assert.equal(c.markQuestion("q1").ok, true);
  const pending = c.state();
  assert.equal(pending.phase, "question_pending");
  assert.equal(pending.questionId, "q1");
  assert.equal(pending.questionsAsked, 1);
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

test("controller: a recovery pause keeps the failed child warm and resume mints a new token", () => {
  let clock = 0;
  const c = createDirectorChildController({ now: () => clock });
  assert.equal(c.begin("orchestrator", "m1", { attemptId: "a1", turnToken: "a1.1" }).ok, true);
  assert.equal(c.markStarted().ok, true);
  const first = c.state().turnToken;
  clock = 5;
  assert.equal(c.markRecoveryPaused("weekly usage limit").ok, true);
  assert.equal(c.state().phase, "paused");
  assert.equal(c.state().failure, "weekly usage limit");
  assert.equal(c.state().settlement, "none");
  clock = 6;
  assert.equal(c.markResumed().ok, true);
  assert.equal(c.state().phase, "running");
  assert.notEqual(c.state().turnToken, first);
  assert.match(String(c.state().turnToken), /^a1\.2$/);
});

test("controller: waiting resume preserves the exact attempt and turn token", () => {
  let clock = 0;
  const c = createDirectorChildController({ now: () => clock });
  assert.equal(
    c.begin("orchestrator", "m1", { attemptId: "1-orchestrator-1", turnToken: "1-orchestrator-1.1" }).ok,
    true,
  );
  assert.equal(c.markStarted().ok, true);
  clock = 5;
  assert.equal(c.markPaused().ok, true);
  clock = 6;
  assert.equal(c.markResumedWaiting().ok, true);
  assert.equal(c.state().phase, "running");
  assert.equal(c.state().attemptId, "1-orchestrator-1");
  assert.equal(
    c.state().turnToken,
    "1-orchestrator-1.1",
    "the existing admitted turn token is preserved",
  );
  const refused = createDirectorChildController().markResumedWaiting();
  assert.equal(refused.ok, false, "only a paused child can be waiting-resumed");
});

test("question batches and feedback rounds are unbounded observations", () => {
  let clock = 0;
  const c = createDirectorChildController({
    now: () => clock,
    retentionMs: 1_000,
  });
  assert.equal(c.begin("planner", "m1").ok, true);
  assert.equal(c.markStarted().ok, true);
  for (let index = 0; index < 41; index += 1) {
    clock += 1;
    assert.equal(c.markQuestion(`q-${index}`).ok, true);
    assert.equal(c.answer().ok, true);
  }
  assert.equal(c.state().questionsAsked, 41);
  for (let index = 0; index < 11; index += 1) {
    assert.equal(c.markPlanReady(`h-${index}`).ok, true);
    assert.equal(c.feedback().ok, true);
  }
  assert.equal(c.state().feedbackRounds, 11);
});

test("directorChildIsLive: only starting/running own an active turn", () => {
  for (const phase of ["starting", "running"] as const) {
    assert.equal(directorChildIsLive(phase), true, phase);
  }
  for (const phase of [
    "idle",
    "paused",
    "question_pending",
    "plan_ready",
    "run_end",
    "failed",
    "timeout",
    "disposed",
  ] as const) {
    assert.equal(directorChildIsLive(phase), false, phase);
  }
});
