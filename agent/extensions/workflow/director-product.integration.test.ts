/** Product brief progression through the existing Director chain. */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  bindDirectorProductBrief,
  startDirectorRun,
} from "./director-start.ts";
import {
  createDirectorProductBriefBinding,
  createDirectorProjectRecord,
  createGoalRevision,
  decodeDirectorProductBrief,
  directorProductBriefGoalContent,
  milestoneIdentity,
} from "./director-project.ts";
import {
  bindMilestones,
  closeDirectorMilestone,
  createDirectorRun,
} from "./director-run.ts";
import { createDirectorSupervisorRecord } from "./director-supervisor.ts";
import { nextDirectorProgression } from "./director-progression.ts";
import {
  approveHandoffPlan,
  createHandoffDecision,
  handoffRouteFor,
  selectHandoffDestination,
} from "./handoff-routing.ts";
import { planHash } from "./utils.ts";

const roadmap = "# Roadmap\n\n1. Storage\n2. API\n";

function productRun() {
  const roster = [{ text: "Storage" }, { text: "API" }];
  const decoded = decodeDirectorProductBrief({
    mission: "Ship storage and API",
    deliveryTarget: "workspace",
    outcomes: [
      { id: "storage", statement: "Storage works", milestoneIds: [milestoneIdentity("Storage")] },
      { id: "api", statement: "API works", dependsOn: ["storage"], milestoneIds: [milestoneIdentity("API")] },
    ],
  });
  assert.ok(decoded.ok, decoded.ok ? "" : decoded.reason);
  const binding = bindDirectorProductBrief({ brief: decoded.value, planText: roadmap, roster });
  assert.ok(binding.ok, binding.ok ? "" : binding.reason);
  const goal = createGoalRevision({
    revision: 1,
    content: directorProductBriefGoalContent(binding.value.brief),
    actor: "human",
    source: "handoff/product-1",
    at: 1,
  });
  assert.ok(goal.ok, goal.ok ? "" : goal.reason);
  const project = createDirectorProjectRecord({
    projectId: "project-product",
    goal: goal.value,
    roadmap: {
      path: "/p/roadmap.md",
      digest: planHash(roadmap),
      milestoneIds: roster.map((entry) => milestoneIdentity(entry.text)),
      dependencies: {},
    },
    approval: {
      decisionId: "product-1",
      planHash: planHash(roadmap),
      rosterSha256: binding.value.rosterSha256,
      approvedAt: 1,
      limits: { gate: "roadmap", engine: "supervisor", maxMilestones: 3 },
    },
    productBrief: binding.value,
  });
  assert.ok(project.ok, project.ok ? "" : project.reason);
  const run = createDirectorRun({
    runId: "run-product",
    roadmapPath: "/p/roadmap.md",
    roadmapHash: planHash(roadmap),
    gate: "roadmap",
    project: project.value,
    createdAt: 1,
  });
  const started = startDirectorRun({
    run,
    roadmapText: roadmap,
    milestones: roster,
    caps: { maxMilestones: 3 },
    productBrief: binding.value,
  });
  assert.ok(started.ok, started.ok ? "" : started.reason);
  return started.value;
}

test("a product run with no later owner message admits the next authorized Planner", () => {
  const started = productRun();
  const first = createDirectorSupervisorRecord(started);
  const closed = closeDirectorMilestone(first.run, "1", { status: "accepted", now: 2 });
  const next = nextDirectorProgression(createDirectorSupervisorRecord(closed));
  assert.deepEqual(next, { kind: "admit_planner", ref: "2" });
});

test("ordinary Direct Build routing and milestone human gates remain unchanged", () => {
  const created = createHandoffDecision({
    planPath: "/p/plan.md",
    planHash: "a".repeat(64),
    sessionRef: "session-1",
    reviewCycleId: 1,
    source: "manual",
    presenter: "native",
    reviewOwned: false,
    now: 1,
  });
  assert.ok(created.ok);
  const approved = approveHandoffPlan(created.decision, { now: 2, via: "native" });
  assert.ok(approved.ok);
  const selected = selectHandoffDestination(approved.decision, "build", 3);
  assert.ok(selected.ok);
  assert.equal(handoffRouteFor(selected.decision)?.kind, "direct-build");

  const ordinary = createDirectorRun({
    runId: "run-ordinary",
    roadmapPath: "/p/roadmap.md",
    roadmapHash: "b".repeat(64),
    gate: "milestone",
    createdAt: 1,
  });
  const bound = bindMilestones(ordinary, [{ text: "One" }], { maxMilestones: 2 });
  assert.ok(bound.ok);
  const gated = createDirectorSupervisorRecord({
    ...bound.value,
    rows: bound.value.rows.map((row) => ({ ...row, status: "approved" as const, reviewVerdict: "off" as const })),
  });
  assert.deepEqual(nextDirectorProgression(gated), { kind: "await_human_gate", ref: "1" });
});

// Keep the binding constructor exercised in this integration package as well
// as in the pure project tests.
test("the product binding constructor retains the selected delivery target", () => {
  const decoded = decodeDirectorProductBrief({
    mission: "Ship",
    deliveryTarget: "portable",
    outcomes: [{ id: "install", statement: "Install" }],
  });
  assert.ok(decoded.ok);
  const binding = createDirectorProductBriefBinding({
    brief: decoded.value,
    planHash: "a".repeat(64),
    rosterSha256: "b".repeat(64),
  });
  assert.ok(binding.ok);
  assert.equal(binding.value.deliveryTarget, "portable");
});
