/**
 * Workflow Extension — Director failure semantics.
 *
 * A dispatch no longer refuses on a per-row counter; a phase timeout settles
 * the child and is retryable. No SDK session, provider or terminal is touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createDirectorChildController,
  dispatchOrchestratorChild,
  dispatchPlannerChild,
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
    create: async () => created,
    ...overrides,
  } as Parameters<typeof dispatchOrchestratorChild>[0];
}

test("large observed counts never refuse a dispatch", async () => {
  let calls = 0;
  const create = async () => {
    calls += 1;
    return created;
  };
  const plannerResult = await dispatchPlannerChild(
    planner({ questionsAsked: 40, create }),
  );
  assert.equal(plannerResult.ok, true);
  const orchestratorResult = await dispatchOrchestratorChild(
    orchestrator({ create }),
  );
  assert.equal(orchestratorResult.ok, true);
  assert.equal(calls, 2);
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
