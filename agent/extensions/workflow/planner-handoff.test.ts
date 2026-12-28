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


test("Planner handoff decision: required missing/failed review is failed, not rejected", async () => {
  const { decidePlannerReviewHandoff } = await import("./director-review.ts");
  const off = decidePlannerReviewHandoff({ reviewRequired: false });
  assert.equal(off.verdict, "off");
  const skipped = decidePlannerReviewHandoff({
    reviewRequired: true,
    result: { outcome: "skipped", reason: "review mode is off" },
  });
  assert.equal(skipped.verdict, "failed");
  assert.equal(skipped.failure?.kind, "bootstrap");
  assert.match(skipped.failure?.reason ?? "", /review mode is off/);
  const missing = decidePlannerReviewHandoff({ reviewRequired: true });
  assert.equal(missing.verdict, "failed");
  const failed = decidePlannerReviewHandoff({
    reviewRequired: true,
    result: {
      outcome: "fallback",
      reason: "reviewer startup failed: not in model registry",
      state: {
        phase: "failed",
        round: 1,
        pass: 1,
        planHash: "h",
        modelLabel: "command-code/deepseek",
        findings: [],
        passes: [],
        exploreUsed: 0,
        startedAt: 10,
        failure: {
          kind: "bootstrap",
          reason: "not in the model registry",
          at: 20,
        },
      },
    },
  });
  assert.equal(failed.verdict, "failed");
  assert.equal(failed.failure?.kind, "bootstrap");
  assert.equal(failed.model?.label, "command-code/deepseek");
});

test("Planner handoff decision: approve, rejected, dedupe reuse and contradictions", async () => {
  const { decidePlannerReviewHandoff } = await import("./director-review.ts");
  const state = (verdict: "approve" | "revise", phase: "done" | "failed" = "done") => ({
    phase,
    round: 1,
    pass: 1 as const,
    planHash: "h",
    modelLabel: "r/m",
    findings: [],
    passes: [],
    exploreUsed: 0,
    startedAt: 1,
    verdict,
  });
  assert.equal(
    decidePlannerReviewHandoff({
      reviewRequired: true,
      result: { outcome: "rewritten", state: state("approve") },
    }).verdict,
    "approved",
  );
  assert.equal(
    decidePlannerReviewHandoff({
      reviewRequired: true,
      result: { outcome: "rewritten", state: state("revise") },
    }).verdict,
    "rejected",
  );
  assert.equal(
    decidePlannerReviewHandoff({
      reviewRequired: true,
      result: { outcome: "skipped", reason: "already reviewed", state: state("approve") },
    }).verdict,
    "approved",
  );
  assert.equal(
    decidePlannerReviewHandoff({
      reviewRequired: true,
      result: { outcome: "skipped", reason: "already reviewed" },
    }).verdict,
    "failed",
  );
  // A usable verdict contradicted by a failure is never approved.
  assert.equal(
    decidePlannerReviewHandoff({
      reviewRequired: true,
      result: {
        outcome: "rewritten",
        state: {
          ...state("approve"),
          failure: { kind: "provider", reason: "boom", at: 2 },
        },
      },
    }).verdict,
    "failed",
  );
});
