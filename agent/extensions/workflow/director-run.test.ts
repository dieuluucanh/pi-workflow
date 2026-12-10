/**
 * Workflow Extension — Director run state machine tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  acceptMilestone,
  approveMilestone,
  beginOrchestrator,
  beginPlanner,
  bindMilestones,
  closeDirectorMilestone,
  createDirectorRun,
  directorCommandTransition,
  directorPlanReuse,
  directorSamePlanProvenanceMissing,
  retryDirectorRow,
  failMilestone,
  interruptRun,
  planDelivered,
  restoreDirectorRun,
  retryDirectorPreflight,
  type DirectorRunCaps,
} from "./director-run.ts";
import { buildWorkflowReport } from "./director-protocol.ts";

const caps: DirectorRunCaps = {
  maxMilestones: 3,
  maxPlannerAttempts: 2,
  maxOrchestratorAttempts: 2,
  maxQuestionsPerMilestone: 4,
  maxPlanFeedbackRounds: 2,
};

function run() {
  return createDirectorRun({
    runId: "run-1",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    roadmapHash: "hash",
    gate: "roadmap",
    createdAt: 1,
  });
}

test("a run binds, advances and accepts a milestone", () => {
  const bound = bindMilestones(run(), [{ text: "One" }, { text: "Two" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  assert.equal(bound.value.phase, "running");
  assert.deepEqual(bound.value.rows.map((row) => row.ref), ["1", "2"]);

  const planner = beginPlanner(bound.value, "1", caps);
  assert.equal(planner.ok, true);
  if (!planner.ok) return;
  assert.equal(planner.value.rows[0]?.status, "planner");
  assert.equal(planner.value.rows[0]?.plannerAttempts, 1);

  const delivered = planDelivered(planner.value, "1", {
    planPath: "/work/.pi/plans/plan-1.md",
    planHash: "h1",
    reviewVerdict: "approved",
  });
  assert.equal(delivered.ok, true);
  if (!delivered.ok) return;

  const approved = approveMilestone(delivered.value, "1");
  assert.equal(approved.ok, true);
  if (!approved.ok) return;

  const orchestrator = beginOrchestrator(approved.value, "1", {}, caps);
  assert.equal(orchestrator.ok, true);
  if (!orchestrator.ok) return;
  assert.equal(orchestrator.value.rows[0]?.status, "orchestrator");

  const accepted = acceptMilestone(orchestrator.value, "1");
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  assert.equal(accepted.value.rows[0]?.status, "accepted");
  assert.equal(accepted.value.currentRef, undefined);
});

test("the caps refuse before a transition", () => {
  const tooMany = bindMilestones(
    run(),
    Array.from({ length: 4 }, (_, index) => ({ text: `m${index}` })),
    caps,
  );
  assert.equal(tooMany.ok, false);

  const bound = bindMilestones(run(), [{ text: "One" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const first = beginPlanner(bound.value, "1", { maxPlannerAttempts: 1 });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const second = beginPlanner(first.value, "1", { maxPlannerAttempts: 1 });
  assert.equal(second.ok, false);
});

test("interrupt marks the current milestone and restore fails closed", () => {
  const bound = bindMilestones(run(), [{ text: "One" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const planner = beginPlanner(bound.value, "1", caps);
  assert.equal(planner.ok, true);
  if (!planner.ok) return;

  const interrupted = interruptRun(planner.value);
  assert.equal(interrupted.phase, "interrupted");
  assert.equal(interrupted.rows[0]?.status, "interrupted");

  const restored = restoreDirectorRun(interrupted);
  assert.equal(restored.ok, true);
  if (restored.ok) {
    assert.equal(restored.value.phase, "interrupted");
    assert.equal(restored.value.rows[0]?.status, "interrupted");
  }
  assert.equal(restoreDirectorRun({ ...interrupted, version: 99 }).ok, false);
  assert.equal(restoreDirectorRun({ ...interrupted, gate: "someday" }).ok, false);
});

test("closeDirectorMilestone accepts/skips and completes the run", () => {
  const bound = bindMilestones(
    createDirectorRun({
      runId: "run-close",
      roadmapPath: "/work/.pi/plans/roadmap-director.md",
      roadmapHash: "h",
      gate: "roadmap",
      createdAt: 1,
    }),
    [{ text: "Storage" }, { text: "API" }],
    caps,
  );
  assert.equal(bound.ok, true);
  if (!bound.ok) return;

  const accepted = closeDirectorMilestone(bound.value, "1", {
    status: "accepted",
    now: 10,
  });
  assert.equal(accepted.rows[0]?.status, "accepted");
  assert.equal(accepted.phase, "running");

  const skipped = closeDirectorMilestone(accepted, "2", {
    status: "skipped",
    notes: "not needed",
    now: 20,
  });
  assert.equal(skipped.rows[1]?.status, "skipped");
  assert.equal(skipped.rows[1]?.notes, "not needed");
  assert.equal(skipped.phase, "complete");
});

test("director command transitions resume/abort/skip", () => {
  const bound = bindMilestones(
    createDirectorRun({
      runId: "run-command",
      roadmapPath: "/work/.pi/plans/roadmap-director.md",
      roadmapHash: "h",
      gate: "roadmap",
      createdAt: 1,
    }),
    [{ text: "Storage" }, { text: "API" }],
    caps,
  );
  assert.equal(bound.ok, true);
  if (!bound.ok) return;

  const interrupted = interruptRun(bound.value);
  const resumed = directorCommandTransition(interrupted, "resume", 10);
  assert.equal(resumed.ok, true);
  if (!resumed.ok) return;
  assert.equal(resumed.value.phase, "running");
  assert.equal(resumed.value.rows[0]?.status, "pending");

  const skipped = directorCommandTransition(bound.value, "skip", 20);
  assert.equal(skipped.ok, true);
  if (!skipped.ok) return;
  assert.equal(skipped.value.rows[0]?.status, "skipped");

  const accepted = closeDirectorMilestone(bound.value, "1", {
    status: "accepted",
    now: 30,
  });
  const aborted = directorCommandTransition(accepted, "abort", 40);
  assert.equal(aborted.ok, true);
  if (!aborted.ok) return;
  assert.equal(aborted.value.phase, "interrupted");
  assert.equal(aborted.value.rows[0]?.status, "accepted");
  assert.equal(aborted.value.rows[1]?.status, "interrupted");

  const complete = closeDirectorMilestone(accepted, "2", {
    status: "skipped",
    now: 50,
  });
  assert.equal(directorCommandTransition(complete, "resume", 60).ok, false);
});

test("a run closed with UNDONE work is terminal and cannot be retried in place", () => {
  const bound = bindMilestones(
    createDirectorRun({
      runId: "run-incomplete",
      roadmapPath: "/work/.pi/plans/roadmap-director.md",
      roadmapHash: "h",
      gate: "roadmap",
      createdAt: 1,
    }),
    [{ text: "Storage" }],
    caps,
  );
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const incomplete = { ...bound.value, phase: "incomplete" as const };
  const retried = directorCommandTransition(incomplete, "retry", 1);
  assert.equal(retried.ok, false);
  if (retried.ok) return;
  assert.match(retried.reason, /director_run_incomplete/);
  // A nested failed attempt on an OPEN run still recovers, but the run phase
  // itself is never re-opened from `incomplete`.
  const open = { ...bound.value, phase: "running" as const };
  assert.equal(directorCommandTransition(open, "retry", 2).ok, true);
});

test("beginPlanner records the prepared node id", () => {
  const bound = bindMilestones(
    createDirectorRun({
      runId: "run-node",
      roadmapPath: "/r.md",
      roadmapHash: "h",
      gate: "roadmap",
      createdAt: 1,
    }),
    [{ text: "One" }],
    caps,
  );
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(
    bound.value,
    "1",
    { maxPlannerAttempts: 2 },
    { nodeId: "planner-abc123" },
  );
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  assert.equal(begun.value.rows[0]?.plannerNodeId, "planner-abc123");
});

test("failMilestone keeps the optional report on the row", () => {
  const bound = bindMilestones(
    createDirectorRun({
      runId: "run-fail",
      roadmapPath: "/r.md",
      roadmapHash: "h",
      gate: "roadmap",
      createdAt: 1,
    }),
    [{ text: "One" }],
    caps,
  );
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(
    bound.value,
    "1",
    { maxPlannerAttempts: 2 },
    { nodeId: "planner-abc123" },
  );
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const report = buildWorkflowReport({
    id: "failed-1",
    rootSessionId: "root",
    childKey: "planner-abc123",
    role: "planner",
    kind: "failed",
    milestoneRef: "1",
    summary: "the Planner did not report",
    createdAt: 2,
  });
  const failed = failMilestone(begun.value, "1", "did not report", report);
  assert.equal(failed.ok, true);
  if (!failed.ok) return;
  assert.equal(failed.value.rows[0]?.status, "failed");
  assert.equal(failed.value.rows[0]?.lastReport?.kind, "failed");
});

test("retry preflight refuses a failed review and an exhausted role cap", () => {
  const bound = bindMilestones(run(), [{ text: "F0" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(
    bound.value,
    "1",
    { maxPlannerAttempts: caps.maxPlannerAttempts },
    { attemptId: "a1" },
  );
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const failedReport = buildWorkflowReport({
    id: "failed-review",
    rootSessionId: "root",
    childKey: "planner-1",
    role: "planner",
    kind: "plan_ready",
    planPath: "/p",
    planHash: "h",
    reviewVerdict: "failed",
    summary: "ready",
    createdAt: 2,
  });
  const failed = planDelivered(begun.value, "1", {
    planPath: "/p",
    planHash: "h",
    reviewVerdict: "failed",
    report: failedReport,
  });
  assert.equal(failed.ok, true);
  if (!failed.ok) return;
  const refused = retryDirectorPreflight(failed.value, "1", { role: "planner" }, caps);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /review_retry_requires_review/);

  const rejectedReport = buildWorkflowReport({
    id: "rejected-review",
    rootSessionId: "root",
    childKey: "planner-1",
    role: "planner",
    kind: "plan_ready",
    planPath: "/p",
    planHash: "h",
    reviewVerdict: "rejected",
    summary: "ready",
    createdAt: 3,
  });
  const rejected = planDelivered(begun.value, "1", {
    planPath: "/p",
    planHash: "h",
    reviewVerdict: "rejected",
    report: rejectedReport,
  });
  assert.equal(rejected.ok, true);
  if (!rejected.ok) return;
  const exhausted = {
    ...rejected.value,
    rows: rejected.value.rows.map((row) =>
      row.ref === "1"
        ? { ...row, plannerAttempts: caps.maxPlannerAttempts }
        : row,
    ),
  };
  const capped = retryDirectorPreflight(exhausted, "1", { role: "planner" }, caps);
  assert.equal(capped.ok, false);
  assert.match(capped.reason, /planner_attempt_cap/);
  assert.equal(
    retryDirectorPreflight(rejected.value, "1", { role: "planner" }, caps).ok,
    true,
  );
});

// ── Exact-plan recovery provenance ─────────────────────────────────────

function approvedRow(over: Record<string, unknown> = {}) {
  const base = {
    ref: "1",
    text: "One",
    status: "failed" as const,
    planPath: "/work/.pi/plans/f0.md",
    planHash: "h",
    reviewVerdict: "approved" as const,
    reviewedPlanArtifact: {
      path: "/work/.pi/plans/f0.md",
      sha256: "abc",
      bodySha256: "def",
    },
    repoBaselines: [{ root: "/work", head: "head-1", indexFingerprint: "idx-1" }],
    plannerAttempts: 3,
    orchestratorAttempts: 1,
    feedbackRounds: 0,
    questions: 0,
    attempts: [
      {
        attemptId: "1-orchestrator-1",
        role: "orchestrator" as const,
        turnToken: "1-orchestrator-1.1",
        revision: 0,
        outcome: "failed" as const,
        at: 2,
      },
    ],
    ...over,
  };
  return base;
}

function runWithRow(row: ReturnType<typeof approvedRow>) {
  const bound = bindMilestones(run(), [{ text: "One" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) throw new Error("bind failed");
  return {
    ...bound.value,
    rows: bound.value.rows.map((candidate) =>
      candidate.ref === "1" ? { ...candidate, ...(row as object) } : candidate,
    ),
  } as never;
}

test("a failed Orchestrator row re-admits the SAME plan without a Planner", () => {
  const base = runWithRow(approvedRow());
  const reuse = directorPlanReuse((base as { rows: Array<{ ref: string }> }).rows[0] as never);
  assert.equal(reuse.samePlan, true);
  assert.equal(reuse.newPlan, false);
  assert.equal(
    directorSamePlanProvenanceMissing((base as { rows: Array<{ ref: string }> }).rows[0] as never),
    false,
  );
  const retried = retryDirectorRow(base, "1", {
    role: "orchestrator",
    preservePlan: true,
  });
  assert.equal(retried.ok, true);
  if (!retried.ok) return;
  const row = retried.value.rows[0];
  assert.equal(row?.status, "approved");
  assert.equal(row?.planPath, "/work/.pi/plans/f0.md");
  assert.equal(row?.reviewedPlanArtifact?.sha256, "abc");
  assert.equal(row?.repoBaselines?.[0]?.head, "head-1");
  assert.equal(row?.plannerAttempts, 3, "no Planner attempt is spent");
  assert.equal(row?.orchestratorAttempts, 1, "the counters are preserved");
});

test("a genuinely legacy same-plan row refuses in place", () => {
  const legacy = runWithRow(
    approvedRow({
      reviewedPlanArtifact: undefined,
      repoBaselines: undefined,
    }),
  );
  const row = (legacy as { rows: Array<{ ref: string }> }).rows[0] as never;
  assert.equal(directorPlanReuse(row).samePlan, true);
  assert.equal(directorSamePlanProvenanceMissing(row), true);
});

test("a Planner retry that produces a NEW plan is a first admission", () => {
  const refreshed = runWithRow(
    approvedRow({
      planPath: "/work/.pi/plans/f0-v2.md",
      planHash: "h2",
      reviewedPlanArtifact: undefined,
      repoBaselines: undefined,
      previousPlan: { path: "/work/.pi/plans/f0.md", hash: "h" },
    }),
  );
  const row = (refreshed as { rows: Array<{ ref: string }> }).rows[0] as never;
  const reuse = directorPlanReuse(row);
  assert.equal(reuse.newPlan, true);
  assert.equal(reuse.samePlan, false);
  assert.equal(directorSamePlanProvenanceMissing(row), false);
});
