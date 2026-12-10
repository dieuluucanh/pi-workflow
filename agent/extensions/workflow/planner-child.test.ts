/**
 * Workflow Extension — Planner child admission and failure reports.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  dispatchPlannerChild,
  failedPlannerReport,
} from "./director-child-controller.ts";
import type { CreateOrchestratorChildResult } from "./orchestrator-child-session.ts";

const created: CreateOrchestratorChildResult = {
  ok: true,
  child: { sessionFile: "/tmp/child.jsonl" } as never,
  generation: "g",
  composition: { generation: "g" } as never,
};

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
  questionsAsked: 40,
  create: async () => created,
};

test("a high observed question count never refuses a Planner dispatch", async () => {
  const result = await dispatchPlannerChild(base);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.lineage.role, "planner");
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
