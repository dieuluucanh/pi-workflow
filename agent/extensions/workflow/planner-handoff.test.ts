/**
 * Workflow Extension — Planner plan_ready report tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  WORKFLOW_REPORT_ENTRY,
  buildWorkflowReport,
} from "./director-protocol.ts";

test("a plan_ready report carries the whole-file and body hashes", () => {
  const report = buildWorkflowReport({
    id: "p1",
    rootSessionId: "root-1",
    childKey: "planner-abc123",
    role: "planner",
    kind: "plan_ready",
    milestoneRef: "2",
    planPath: "/work/.pi/plans/p.md",
    planHash: "whole",
    planHashBody: "body",
    reviewVerdict: "approved",
    summary: "Plan ready (approved).",
    createdAt: 1,
  });
  assert.equal(report.kind, "plan_ready");
  assert.equal(report.reviewVerdict, "approved");
  assert.equal(report.planHash, "whole");
  assert.equal(report.planHashBody, "body");
  assert.equal(WORKFLOW_REPORT_ENTRY, "workflow-child-report");
});

test("an invalid verdict is refused before it can be recorded", () => {
  assert.throws(
    () =>
      buildWorkflowReport({
        id: "p1",
        rootSessionId: "root-1",
        childKey: "planner-abc123",
        role: "planner",
        kind: "plan_ready",
        reviewVerdict: "maybe" as never,
        summary: "x",
        createdAt: 1,
      }),
    /invalid reviewVerdict/,
  );
});
