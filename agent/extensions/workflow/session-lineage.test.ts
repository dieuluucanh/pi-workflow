/**
 * Workflow Extension — session lineage helper tests.
 *
 * Run with: npm test   (node --test, type-stripping — no build step)
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  SESSION_ROLES,
  WORKFLOW_CHILD_MAX_DEPTH,
  WORKFLOW_CHILD_VERSION,
  buildWorkflowChildSystemPrompt,
  childRoleToolRefusal,
  childCapabilities,
  isSessionRole,
  type WorkflowChildContext,
} from "./session-lineage.ts";

function context(
  overrides: Partial<WorkflowChildContext> = {},
): WorkflowChildContext {
  return {
    version: WORKFLOW_CHILD_VERSION,
    role: "planner",
    depth: 1,
    mode: "plan",
    mayReview: true,
    reviewRequired: true,
    mayOrchestrate: false,
    maySpawn: ["reviewer"],
    rootSessionId: "root-1",
    parentSessionId: "root-1",
    createdAt: 1,
    ...overrides,
  };
}

test("childCapabilities: planner reviews and spawns the reviewer", () => {
  const caps = childCapabilities("planner");
  assert.equal(caps.mode, "plan");
  assert.equal(caps.mayReview, true);
  assert.equal(caps.mayOrchestrate, false);
  assert.deepEqual(caps.maySpawn, ["reviewer"]);
});

test("childCapabilities: orchestrator orchestrates and spawns the builder", () => {
  const caps = childCapabilities("orchestrator");
  assert.equal(caps.mode, "orchestrator");
  assert.equal(caps.mayReview, false);
  assert.equal(caps.mayOrchestrate, true);
  assert.deepEqual(caps.maySpawn, ["builder"]);
});

test("childCapabilities: builder does neither", () => {
  const caps = childCapabilities("builder");
  assert.equal(caps.mode, "build");
  assert.equal(caps.mayReview, false);
  assert.equal(caps.mayOrchestrate, false);
  assert.deepEqual(caps.maySpawn, []);
});

test("buildWorkflowChildSystemPrompt names the role rules and stays bounded", () => {
  const planner = buildWorkflowChildSystemPrompt(
    context({ milestoneRef: "2", planPath: "/work/.pi/plans/p.md" }),
  );
  assert.match(planner, /planner child session/);
  assert.match(planner, /milestone=2/);
  assert.match(planner, /questionnaire/);
  assert.match(planner, /plan_ready/);
  assert.match(planner, /never commit/);

  const orchestrator = buildWorkflowChildSystemPrompt(
    context({
      role: "orchestrator",
      depth: 1,
      mode: "orchestrator",
      mayReview: false,
      mayOrchestrate: true,
      maySpawn: ["builder"],
      reviewRequired: undefined,
      runId: "run-1",
      planPath: "/work/.pi/plans/p.md",
    }),
  );
  assert.match(orchestrator, /orchestrator_start/);
  assert.match(orchestrator, /host emits the authoritative terminal report/);
  assert.match(orchestrator, /never commit/);
  assert.match(orchestrator, /requiredGit/);

  const builder = buildWorkflowChildSystemPrompt(
    context({
      role: "builder",
      depth: 2,
      mode: "build",
      mayReview: false,
      mayOrchestrate: false,
      maySpawn: [],
      reviewRequired: undefined,
      rowRef: "3",
    }),
  );
  assert.match(builder, /workflow_todo/);
  assert.match(builder, /not the coordinator/i);
  assert.match(builder, /Do not commit/);

  for (const prompt of [planner, orchestrator, builder]) {
    assert.equal(prompt.length < 8_000, true);
  }
});

test("isSessionRole only accepts the three workflow roles", () => {
  for (const role of SESSION_ROLES) assert.equal(isSessionRole(role), true);
  assert.equal(isSessionRole("reviewer"), false);
  assert.equal(isSessionRole("root"), false);
  assert.equal(isSessionRole(""), false);
  assert.equal(WORKFLOW_CHILD_VERSION, 1);
  assert.equal(WORKFLOW_CHILD_MAX_DEPTH, 2);
});

test("the role boundary refuses coordinator tools", () => {
  assert.match(
    childRoleToolRefusal("planner", "orchestrator_start") ?? "",
    /planner/,
  );
  assert.match(
    childRoleToolRefusal("planner", "director_start") ?? "",
    /planner/,
  );
  assert.match(
    childRoleToolRefusal("orchestrator", "plan_revision_done") ?? "",
    /orchestrator/,
  );
  assert.match(
    childRoleToolRefusal("builder", "orchestrator_accept") ?? "",
    /builder/,
  );
  assert.equal(childRoleToolRefusal("planner", "read"), undefined);
  assert.equal(childRoleToolRefusal("orchestrator", "workflow_todo"), undefined);
});
