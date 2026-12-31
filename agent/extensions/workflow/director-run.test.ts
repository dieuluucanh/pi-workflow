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
  chargeReReviewRound,
  closeDirectorMilestone,
  createDirectorRun,
  directorCommandTransition,
  directorPlanReuse,
  directorRootStatus,
  directorSamePlanProvenanceMissing,
  retryDirectorRow,
  failMilestone,
  interruptRun,
  pauseMilestone,
  resumeMilestone,
  planDelivered,
  readmitForReview,
  releaseProvisionalAttempt,
  restoreDirectorRun,
  restoreDirectorRunOutcome,
  retryDirectorPreflight,
  type DirectorRunCaps,
} from "./director-run.ts";
import { buildWorkflowReport } from "./director-protocol.ts";
import {
  createDirectorProductBriefBinding,
  createDirectorProjectRecord,
  createGoalRevision,
  decodeDirectorProductBrief,
  directorProductBriefGoalContent,
} from "./director-project.ts";

test("the root worktree status follows the run phase unless a descendant is active", () => {
  assert.equal(
    directorRootStatus({
      runPhase: "paused",
      childPresent: true,
      childPhase: "paused",
    }),
    "paused",
  );
  assert.equal(
    directorRootStatus({
      runPhase: "running",
      childPresent: true,
      childPhase: "paused",
    }),
    "running",
  );
  // A durable pause must never contradict a live nested Build.
  assert.equal(
    directorRootStatus({
      runPhase: "paused",
      childPresent: true,
      childPhase: "running",
      activeDescendants: true,
    }),
    "running",
  );
  assert.equal(
    directorRootStatus({ runPhase: "running", childPresent: false }),
    "running",
  );
  assert.equal(
    directorRootStatus({ runPhase: "complete", childPresent: false }),
    "reported",
  );
  assert.equal(
    directorRootStatus({ runPhase: "complete", childPresent: true }),
    "running",
  );
  // A skipped/aborted run is terminal too; it must not paint as running.
  assert.equal(
    directorRootStatus({ runPhase: "incomplete", childPresent: false }),
    "reported",
  );
  assert.equal(
    directorRootStatus({ runPhase: "interrupted", childPresent: false }),
    "reported",
  );
});

const caps: DirectorRunCaps = {
  maxMilestones: 3,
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

  const planner = beginPlanner(bound.value, "1");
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

  const orchestrator = beginOrchestrator(approved.value, "1", {});
  assert.equal(orchestrator.ok, true);
  if (!orchestrator.ok) return;
  assert.equal(orchestrator.value.rows[0]?.status, "orchestrator");

  const accepted = acceptMilestone(orchestrator.value, "1");
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  assert.equal(accepted.value.rows[0]?.status, "accepted");
  assert.equal(accepted.value.currentRef, undefined);
});

test("the milestone bound refuses; attempt counters never do", () => {
  const tooMany = bindMilestones(
    run(),
    Array.from({ length: 4 }, (_, index) => ({ text: `m${index}` })),
    caps,
  );
  assert.equal(tooMany.ok, false);

  const bound = bindMilestones(run(), [{ text: "One" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const first = beginPlanner(bound.value, "1");
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const second = beginPlanner(first.value, "1");
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.value.rows[0]?.plannerAttempts, 2);
});

test("interrupt marks the current milestone and restore fails closed", () => {
  const bound = bindMilestones(run(), [{ text: "One" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const planner = beginPlanner(bound.value, "1");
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

test("A12 closeDirectorMilestone: skipped work is terminal but never delivered", () => {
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
  // Terminal is not delivered: a skipped milestone keeps its UNDONE history
  // and the run closes incomplete, never complete.
  assert.equal(skipped.phase, "incomplete");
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
  const begun = beginPlanner(bound.value, "1", {
    nodeId: "planner-abc123",
  });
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
  const begun = beginPlanner(bound.value, "1", {
    nodeId: "planner-abc123",
  });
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
  // The incident's stale shape: a failed row that still claimed a live wait
  // and an answerable question. A failure owns neither.
  const staleWait = {
    ...begun.value,
    rows: begun.value.rows.map((row) => ({
      ...row,
      waitingFor: "nested Build work",
      openQuestion: { id: "q1" } as never,
    })),
  };
  const failed = failMilestone(staleWait, "1", "did not report", report);
  assert.equal(failed.ok, true);
  if (!failed.ok) return;
  assert.equal(failed.value.rows[0]?.status, "failed");
  assert.equal(failed.value.rows[0]?.lastReport?.kind, "failed");
  assert.equal(failed.value.rows[0]?.waitingFor, undefined);
  assert.equal(failed.value.rows[0]?.openQuestion, undefined);
  assert.equal(failed.value.rows[0]?.notes, "did not report");
});

test("releaseProvisionalAttempt restores status without refunding or erasing history", () => {
  const bound = bindMilestones(run(), [{ text: "One" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const first = beginPlanner(bound.value, "1", { attemptId: "a1" });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const released = releaseProvisionalAttempt(first.value, "1", {
    attemptId: "a1",
    role: "planner",
    turnToken: "a1.1",
  });
  assert.equal(released.rows[0]?.status, "pending");
  assert.equal(released.rows[0]?.plannerAttempts, 1);
  assert.equal(released.rows[0]?.attempts.length, 1);
  assert.equal(released.rows[0]?.currentAttemptId, undefined);

  const successor = beginPlanner(released, "1", { attemptId: "a2" });
  assert.equal(successor.ok, true);
  if (!successor.ok) return;
  const stale = releaseProvisionalAttempt(successor.value, "1", {
    attemptId: "a1",
    role: "planner",
    turnToken: "a1.1",
  });
  assert.equal(stale.rows[0]?.currentAttemptId, "a2");
  assert.equal(stale.rows[0]?.status, "planner");
  const wrongTurn = releaseProvisionalAttempt(successor.value, "1", {
    attemptId: "a2",
    role: "planner",
    turnToken: "a2.9",
  });
  assert.equal(wrongTurn.rows[0]?.currentAttemptId, "a2");
});

test("releaseProvisionalAttempt restores an Orchestrator reservation to approved", () => {
  const bound = bindMilestones(run(), [{ text: "One" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const planner = beginPlanner(bound.value, "1", { attemptId: "p1" });
  assert.equal(planner.ok, true);
  if (!planner.ok) return;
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
  const begun = beginOrchestrator(approved.value, "1", { attemptId: "o1" });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const released = releaseProvisionalAttempt(begun.value, "1", {
    attemptId: "o1",
    role: "orchestrator",
    turnToken: "o1.1",
  });
  assert.equal(released.rows[0]?.status, "approved");
  assert.equal(released.rows[0]?.orchestratorAttempts, 1);
  // The planner reservation and the orchestrator reservation both stay in the
  // ledger; only the orchestrator status is restored.
  assert.equal(released.rows[0]?.attempts.length, 2);
  // A role mismatch on the same attempt id never restores the row.
  const mismatch = releaseProvisionalAttempt(begun.value, "1", {
    attemptId: "o1",
    role: "planner",
    turnToken: "o1.1",
  });
  assert.equal(mismatch.rows[0]?.status, "orchestrator");
});
test("retry preflight refuses a failed review but never an observed count", () => {
  const bound = bindMilestones(run(), [{ text: "F0" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(bound.value, "1", { attemptId: "a1" });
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
  const refused = retryDirectorPreflight(failed.value, "1", {
    role: "planner",
    reReviewAvailable: true,
  });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /review_re_review_available/);
  // No retained Planner: the explicit reset is the only escape and is admitted.
  assert.equal(
    retryDirectorPreflight(failed.value, "1", { role: "planner" }).ok,
    true,
  );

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
  const highCounts = {
    ...rejected.value,
    rows: rejected.value.rows.map((row) =>
      row.ref === "1"
        ? { ...row, plannerAttempts: 40, orchestratorAttempts: 40 }
        : row,
    ),
  };
  assert.equal(
    retryDirectorPreflight(highCounts, "1", { role: "planner" }).ok,
    true,
  );
  assert.equal(
    retryDirectorPreflight(rejected.value, "1", { role: "planner" }).ok,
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

test("a retry never carries the predecessor's native run identity or report", () => {
  const base = runWithRow(
    approvedRow({
      nativeOrchestratorRunId: "run-old",
      orchestratorNodeId: "node-old",
      waitingSince: 5,
      lastFailure: { kind: "tracking_lost", reason: "lost", at: 4 },
      nativeReceipt: {
        nativeRunId: "run-old",
        rows: [{ ref: "1", status: "accepted" }],
        allAccepted: true,
        attemptId: "o1",
        turnToken: "o1.1",
        sampledAt: 4,
      },
    }),
  );
  const retried = retryDirectorRow(base, "1", {
    role: "orchestrator",
    preservePlan: true,
  });
  assert.equal(retried.ok, true);
  if (!retried.ok) return;
  const row = retried.value.rows[0]!;
  assert.equal(row.nativeOrchestratorRunId, undefined);
  assert.equal(row.orchestratorNodeId, undefined);
  assert.equal(row.waitingSince, undefined);
  assert.equal(row.lastFailure, undefined);
  assert.equal(row.nativeReceipt, undefined);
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

test("attempt identity and a recovery pause round-trip through restore", () => {
  const bound = bindMilestones(run(), [{ text: "One" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(bound.value, "1", {
    attemptId: "a1",
    turnToken: "a1.1",
    sessionId: "wt-root-planner-abc123",
    nodeId: "planner-abc123",
    sessionFile: "/agent/worktrees/root/sessions/child.jsonl",
    model: "p/m",
  });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const paused = pauseMilestone(begun.value, "1", {
    source: "failure",
    kind: "quota",
    reason: "weekly usage limit",
    attemptId: "a1",
    turnToken: "a1.1",
    sessionId: "wt-root-planner-abc123",
    sessionFile: "/agent/worktrees/root/sessions/child.jsonl",
    at: 42,
  });
  assert.equal(paused.ok, true);
  if (!paused.ok) return;
  assert.equal(paused.value.phase, "paused");
  assert.equal(paused.value.rows[0]?.status, "planner");
  assert.equal(paused.value.rows[0]?.pause?.kind, "quota");
  assert.equal(paused.value.rows[0]?.lastFailure?.at, 42);

  const restored = restoreDirectorRunOutcome(paused.value);
  assert.equal(restored.kind, "restored");
  if (restored.kind !== "restored") return;
  assert.equal(restored.run.phase, "paused");
  const row = restored.run.rows[0];
  assert.equal(row?.pause?.sessionId, "wt-root-planner-abc123");
  assert.equal(row?.attempts[0]?.sessionId, "wt-root-planner-abc123");
  assert.equal(row?.attempts[0]?.model, "p/m");
});

test("resumeMilestone clears live-only fields and mirrors the fresh turn token", () => {
  const bound = bindMilestones(run(), [{ text: "One" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(bound.value, "1", {
    attemptId: "a1",
    turnToken: "a1.1",
  });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const failed = failMilestone(begun.value, "1", "no report");
  assert.equal(failed.ok, true);
  if (!failed.ok) return;
  const paused = pauseMilestone(failed.value, "1", {
    source: "failure",
    kind: "protocol",
    reason: "no report",
    attemptId: "a1",
    at: 7,
  });
  assert.equal(paused.ok, true);
  if (!paused.ok) return;
  const resumed = resumeMilestone(paused.value, "1", {
    role: "planner",
    attemptId: "a1",
    turnToken: "a1.2",
  });
  assert.equal(resumed.ok, true);
  if (!resumed.ok) return;
  const row = resumed.value.rows[0];
  assert.equal(resumed.value.phase, "running");
  assert.equal(row?.status, "planner");
  assert.equal(row?.endedAt, undefined);
  assert.equal(row?.waitingFor, undefined);
  assert.equal(row?.openQuestion, undefined);
  assert.equal(row?.pause, undefined);
  assert.equal(row?.lastFailure?.kind, "protocol");
  assert.equal(row?.currentTurnToken, "a1.2");
  assert.equal(row?.attempts[0]?.turnToken, "a1.2");
  assert.equal(row?.attempts[0]?.resumes, 1);
  // One resume per attempt: a second resume of the same attempt is refused,
  // so failure -> wake -> resume -> failure cannot loop for free.
  const second = resumeMilestone(resumed.value, "1", {
    role: "planner",
    attemptId: "a1",
    turnToken: "a1.3",
  });
  assert.equal(second.ok, false);
  if (!second.ok) assert.match(second.reason, /resume_limit/);
});

test("restore drops over-long attempt identity instead of trusting it", () => {
  const bound = bindMilestones(run(), [{ text: "One" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(bound.value, "1", { attemptId: "a1" });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const raw = JSON.parse(JSON.stringify(begun.value)) as {
    rows: Array<{ attempts: Array<Record<string, unknown>> }>;
  };
  raw.rows[0]!.attempts[0]!.sessionFile = `/${'x'.repeat(3_000)}`;
  const restored = restoreDirectorRunOutcome(raw);
  assert.equal(restored.kind, "restored");
  if (restored.kind !== "restored") return;
  assert.equal(restored.run.rows[0]?.attempts[0]?.sessionFile, undefined);
});

test("readmitForReview keeps the exact plan identity and the failed history", () => {
  const bound = bindMilestones(run(), [{ text: "F0" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(bound.value, "1", { attemptId: "a1" });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const failed = planDelivered(begun.value, "1", {
    planPath: "/p",
    planHash: "whole",
    planHashBody: "body",
    reviewVerdict: "failed",
    report: buildWorkflowReport({
      id: "failed-1",
      rootSessionId: "root",
      childKey: "planner-1",
      role: "planner",
      kind: "plan_ready",
      planPath: "/p",
      planHash: "whole",
      reviewVerdict: "failed",
      summary: "ready",
      createdAt: 2,
    }),
  });
  assert.equal(failed.ok, true);
  if (!failed.ok) return;
  const readmitted = readmitForReview(failed.value, "1");
  assert.equal(readmitted.ok, true);
  if (!readmitted.ok) return;
  const row = readmitted.value.rows[0]!;
  assert.equal(row.status, "plan_ready");
  assert.equal(row.planPath, "/p");
  assert.equal(row.planHash, "whole");
  assert.equal(row.planHashBody, "body");
  assert.equal(row.reviewVerdict, "failed");
  assert.equal(row.review?.verdict, "failed");
  assert.deepEqual(row.previousPlan, { path: "/p", hash: "whole" });
  // The attempt is appended only by the Planner admission, never here.
  assert.equal(row.attempts.length, 1);
  // And no round is charged by the re-admission itself.
  assert.equal(row.reviewRetries, 0);
});

test("a re-review round is charged once and survives a plan body change", () => {
  const bound = bindMilestones(run(), [{ text: "F0" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(bound.value, "1", { attemptId: "a1" });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const failed = planDelivered(begun.value, "1", {
    planPath: "/p",
    planHash: "whole",
    planHashBody: "body",
    reviewVerdict: "failed",
  });
  assert.equal(failed.ok, true);
  if (!failed.ok) return;
  const readmitted = readmitForReview(failed.value, "1");
  assert.equal(readmitted.ok, true);
  if (!readmitted.ok) return;
  const charged = chargeReReviewRound(readmitted.value, "1");
  assert.equal(charged.rows[0]?.reviewRetries, 1);

  // The Planner changes the plan body and the review fails again: the budget
  // is monotonic and must not refresh with the new identity.
  const again = beginPlanner(charged, "1", { attemptId: "a2" });
  assert.equal(again.ok, true);
  if (!again.ok) return;
  const redelivered = planDelivered(again.value, "1", {
    planPath: "/p",
    planHash: "whole-2",
    planHashBody: "body-2",
    reviewVerdict: "failed",
  });
  assert.equal(redelivered.ok, true);
  if (!redelivered.ok) return;
  assert.equal(redelivered.value.rows[0]?.reviewRetries, 1);
  assert.equal(redelivered.value.rows[0]?.planHashBody, "body-2");

  // A fresh retry clears the failed verdict, so its next plan gets a clean
  // review cycle again (the explicit reset stays a separate choice).
  const reset = retryDirectorRow(redelivered.value, "1", { role: "planner" });
  assert.equal(reset.ok, true);
  if (!reset.ok) return;
  const fresh = beginPlanner(reset.value, "1", { attemptId: "a3" });
  assert.equal(fresh.ok, true);
  if (!fresh.ok) return;
  const freshDelivered = planDelivered(fresh.value, "1", {
    planPath: "/p",
    planHash: "whole-3",
    planHashBody: "body-3",
    reviewVerdict: "failed",
  });
  assert.equal(freshDelivered.ok, true);
  if (!freshDelivered.ok) return;
  assert.equal(freshDelivered.value.rows[0]?.reviewRetries, 0);
});

test("a successor attempt never inherits the previous child's settlement cursor", () => {
  // The cursor is a CHILD-BRANCH entry id. A new Planner/Orchestrator child has
  // its own branch, where the same id can name a different (or the very)
  // entry: reusing it silently hides this attempt's own report.
  const bound = bindMilestones(run(), [{ text: "One" }], caps);
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const planner = beginPlanner(bound.value, "1");
  assert.equal(planner.ok, true);
  if (!planner.ok) return;
  const withCursor: typeof planner.value = {
    ...planner.value,
    rows: planner.value.rows.map((row) => ({
      ...row,
      settlementCursor: "e-4",
      consumedTurnToken: "1-planner-1.1",
    })),
  };
  const delivered = planDelivered(withCursor, "1", {
    planPath: "/p",
    planHash: "h",
    reviewVerdict: "approved",
  });
  assert.equal(delivered.ok, true);
  if (!delivered.ok) return;
  const approved = approveMilestone(delivered.value, "1");
  assert.equal(approved.ok, true);
  if (!approved.ok) return;
  const orchestrator = beginOrchestrator(approved.value, "1", {});
  assert.equal(orchestrator.ok, true);
  if (!orchestrator.ok) return;
  assert.equal(
    orchestrator.value.rows[0]?.settlementCursor,
    undefined,
    "the Orchestrator starts at the beginning of its own branch",
  );
  assert.equal(orchestrator.value.rows[0]?.consumedTurnToken, undefined);
});

test("a successor Orchestrator admission clears the predecessor's native identity", () => {
  const base = runWithRow(
    approvedRow({
      status: "approved",
      nativeOrchestratorRunId: "run-old",
      orchestratorNodeId: "node-old",
      waitingFor: "nested reconciliation",
      waitingSince: 100,
      lastFailure: { kind: "tracking_lost", reason: "lost", at: 90 },
      nativeReceipt: {
        nativeRunId: "run-old",
        rows: [{ ref: "1", status: "accepted" }],
        allAccepted: true,
        attemptId: "o1",
        turnToken: "o1.1",
        sampledAt: 90,
      },
    }),
  );
  const next = beginOrchestrator(base, "1", {
    attemptId: "o2",
    turnToken: "o2.1",
  });
  assert.equal(next.ok, true, next.ok ? "" : next.reason);
  if (!next.ok) return;
  const row = next.value.rows[0]!;
  assert.equal(row.nativeOrchestratorRunId, undefined);
  assert.equal(row.orchestratorNodeId, undefined);
  assert.equal(row.waitingFor, undefined);
  assert.equal(row.waitingSince, undefined);
  assert.equal(row.nativeReceipt, undefined);
  assert.equal(row.lastFailure, undefined);
});

test("a product-bound run restores its validated brief and refuses edited restore bytes", () => {
  const digest = "c".repeat(64);
  const decoded = decodeDirectorProductBrief({
    mission: "Ship a product",
    deliveryTarget: "workspace",
    outcomes: [{ id: "install", statement: "Install", criticality: "required" }],
  });
  assert.ok(decoded.ok, decoded.ok ? "" : decoded.reason);
  const binding = createDirectorProductBriefBinding({
    brief: decoded.value,
    planHash: digest,
    rosterSha256: "d".repeat(64),
  });
  assert.ok(binding.ok, binding.ok ? "" : binding.reason);
  const goal = createGoalRevision({
    revision: 1,
    content: directorProductBriefGoalContent(binding.value.brief),
    actor: "human",
    source: "handoff/handoff-1",
    at: 1,
  });
  assert.ok(goal.ok, goal.ok ? "" : goal.reason);
  const project = createDirectorProjectRecord({
    projectId: "project-product",
    goal: goal.value,
    roadmap: { path: "/p/roadmap.md", digest, milestoneIds: ["m-1"], dependencies: {} },
    approval: {
      decisionId: "handoff-1",
      planHash: digest,
      rosterSha256: binding.value.rosterSha256,
      approvedAt: 2,
      limits: { gate: "roadmap", engine: "supervisor" },
    },
    productBrief: binding.value,
  });
  assert.ok(project.ok, project.ok ? "" : project.reason);
  const run = createDirectorRun({
    runId: "run-product",
    roadmapPath: "/p/roadmap.md",
    roadmapHash: digest,
    gate: "roadmap",
    project: project.value,
    createdAt: 1,
  });
  const restored = restoreDirectorRunOutcome(JSON.parse(JSON.stringify(run)));
  assert.equal(restored.kind, "restored");
  if (restored.kind === "restored") {
    assert.deepEqual(restored.run.project?.productBrief, binding.value);
  }
  const tampered = JSON.parse(JSON.stringify(run));
  tampered.project.productBrief.brief.requiredOutcomes[0].statement = "Edited";
  assert.equal(restoreDirectorRunOutcome(tampered).kind, "unreadable");
});

test("a project round-trips restore and a tampered one is unreadable, never dropped", () => {
  const goal = createGoalRevision({
    revision: 1,
    content: {
      statement: "Ship it.",
      constraints: ["no network"],
      successCriteria: ["tests pass"],
      exclusions: [],
      priorities: ["correctness"],
      unresolvedDecisions: [],
    },
    actor: "human",
    source: "handoff/handoff-1",
    at: 1,
  });
  assert.ok(goal.ok);
  const digest = "c".repeat(64);
  const project = createDirectorProjectRecord({
    projectId: "project-1",
    goal: goal.value,
    roadmap: { path: "/p/roadmap.md", digest, milestoneIds: ["m-1"], dependencies: {} },
    approval: { decisionId: "handoff-1", planHash: digest, approvedAt: 2 },
  });
  assert.ok(project.ok);
  const run = createDirectorRun({
    runId: "run-project",
    roadmapPath: "/p/roadmap.md",
    roadmapHash: digest,
    gate: "roadmap",
    project: project.value,
    createdAt: 1,
  });
  const restored = restoreDirectorRunOutcome(JSON.parse(JSON.stringify(run)));
  assert.equal(restored.kind, "restored");
  if (restored.kind === "restored") {
    assert.deepEqual(restored.run.project, project.value);
  }
  // A present-but-unreadable project never degrades to "no project": that
  // would silently reauthorize an older goal.
  const tampered = restoreDirectorRunOutcome({
    ...run,
    project: { ...project.value, version: 99 },
  });
  assert.equal(tampered.kind, "unreadable");
});
