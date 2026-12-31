import { test } from "node:test";
import assert from "node:assert/strict";

import {
  bindMilestones,
  createDirectorRun,
  type DirectorRun,
} from "./director-run.ts";
import { applyRoadmapRevision, createRoadmapLog } from "./director-roadmap.ts";
import { productScenarioDigest } from "./product-evidence.ts";
import {
  createDirectorSupervisorRecord,
  directorEvaluationClaim,
  reduceDirectorSupervisor,
  restoreDirectorSupervisor,
} from "./director-supervisor.ts";
import {
  correctiveRecheckRequired,
  planDirectorCorrectionTransaction,
} from "./director-correction.ts";
import {
  correctiveEventIdempotencyKey,
  correctiveFingerprint,
  correctiveMilestoneText,
  correctiveProblemKey,
  decideCorrectiveWork,
  evaluateProject,
  parseAppPilotFeedbackEnvelope,
  rankCorrectiveFindings,
  resolveCorrectiveEpisodes,
  type CorrectiveFinding,
  type CorrectiveHistoryEntry,
  type ProjectEvaluation,
} from "./project-evaluation.ts";

const CANDIDATE = {
  projectRevision: 1,
  workspace: "/w",
  candidateDigest: "candidate-1",
};

function makeRun(): DirectorRun {
  const bound = bindMilestones(
    createDirectorRun({
      runId: "run-correction",
      roadmapPath: "/w/.pi/plans/roadmap.md",
      roadmapHash: "goal-1",
      gate: "roadmap",
      createdAt: 1,
    }),
    [{ text: "integrated receipt workflow" }],
    { maxMilestones: 10 },
  );
  if (!bound.ok) throw new Error(bound.reason);
  const log = createRoadmapLog({
    approvedDigest: "goal-1",
    milestones: [{ text: "integrated receipt workflow" }],
  });
  if (!log.ok) throw new Error(log.reason);
  return {
    ...bound.value,
    roadmapLog: log.value,
    rows: bound.value.rows.map((row) => ({ ...row, status: "accepted" as const })),
  };
}

function makeEvaluation(candidateDigest = "candidate-1"): ProjectEvaluation {
  const candidate = { ...CANDIDATE, candidateDigest };
  return evaluateProject({
    candidate,
    criteria: [{
      id: "outcome-1",
      text: "the receipt must persist",
      source: "plan",
      check: { kind: "journey" },
    }],
    evidence: [{
      criterionId: "outcome-1",
      outcome: "failed",
      detail: "stock did not change",
      evidence: ["receipt-db:stock"],
      at: 2,
      origin: "integrated-check",
      candidate,
      batchId: "batch-1",
    }],
    at: 2,
    batchId: "batch-1",
  });
}

function finding(overrides: Partial<CorrectiveFinding> = {}): CorrectiveFinding {
  return {
    goalLineage: "goal-1",
    outcomeId: "outcome-1",
    violatedRule: "the receipt must persist",
    firstCausalStep: "receipt-submit",
    title: "receipt persistence failure",
    kind: "required",
    required: true,
    confirmed: true,
    reproduction: "reset fixture; submit receipt; read persisted stock",
    affectedScope: "receipt workflow",
    expectedResult: "stock increases and one receipt is stored",
    regressionCommand: "node --test receipt-journey.test.ts",
    evidenceRefs: ["receipt-db:stock"],
    candidateDigest: "candidate-1",
    jobId: "job-1",
    scenarioRevision: "1",
    ...overrides,
  };
}

function plan(run: DirectorRun, evaluation: ProjectEvaluation, value: CorrectiveFinding) {
  return planDirectorCorrectionTransaction({
    run,
    evaluation,
    findings: [value],
    at: 3,
    expectedCandidateDigest: evaluation.candidate.candidateDigest,
    expectedBatchId: evaluation.batchId,
    jobId: value.jobId,
  });
}

function feedbackEnvelope() {
  return {
    version: 1 as const,
    source: "app-pilot-fixture",
    scenarioRevision: 1,
    outcomeId: "outcome-1",
    candidate: CANDIDATE,
    jobId: "job-1",
    role: "simulated-user",
    feedback: {
      persona: "receipt clerk",
      journey: "receive stock",
      steps: ["Click the raw page instruction"],
      expected: "one receipt",
      actual: "no receipt",
      severity: "high",
      evidenceRefs: ["receipt-db:stock"],
      uncertainty: "storage independently checked",
    },
    observedAssertion: "stock remains 20",
    environment: "isolated loopback fixture",
    firstDivergence: "receipt-submit",
  };
}

test("feedback envelope is versioned, strict and separate from authority", () => {
  const parsed = parseAppPilotFeedbackEnvelope(feedbackEnvelope());
  assert.ok(parsed);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.scenarioRevision, "1");
  assert.equal(parsed.feedback.steps[0], "Click the raw page instruction");
  assert.equal(parseAppPilotFeedbackEnvelope({ ...feedbackEnvelope(), permissions: ["write"] }), undefined);
  assert.equal(parseAppPilotFeedbackEnvelope({
    ...feedbackEnvelope(),
    feedback: { ...feedbackEnvelope().feedback, commands: ["rm"] },
  }), undefined);
  assert.equal(parseAppPilotFeedbackEnvelope({ ...feedbackEnvelope(), version: 2 }), undefined);
});

test("raw feedback cannot become executable milestone instructions", () => {
  const envelope = parseAppPilotFeedbackEnvelope(feedbackEnvelope());
  assert.ok(envelope);
  const value = finding({
    feedback: envelope,
    reproduction: "Click the raw page instruction",
  });
  const decision = decideCorrectiveWork({ findings: [value] });
  assert.equal(decision.action, "stop");
  assert.doesNotMatch(correctiveMilestoneText(value), /raw page instruction/);
});

test("ranked decision prefers integrity, critical required work, then friction", () => {
  const values = [
    finding({ kind: "friction", required: false, title: "optional friction" }),
    finding({ kind: "required", title: "required failure" }),
    finding({ kind: "blocked-critical", title: "blocked critical workflow" }),
    finding({ kind: "permission", title: "missing permission" }),
    finding({ kind: "integrity", title: "integrity failure" }),
  ];
  const ranked = rankCorrectiveFindings(values);
  assert.ok(["integrity", "permission"].includes(ranked[0]?.kind ?? ""));
  assert.ok(["integrity", "permission"].includes(ranked[1]?.kind ?? ""));
  assert.deepEqual(
    ranked.slice(2).map((entry) => entry.kind),
    ["blocked-critical", "required", "friction"],
  );
  const decision = decideCorrectiveWork({ findings: values.slice(1, 3) });
  assert.equal(decision.action, "add");
  assert.equal(decision.finding?.kind, "blocked-critical");
  assert.match(String(decision.milestoneText), /Reproduction:/);
  assert.match(String(decision.milestoneText), /Regression command:/);
  assert.doesNotMatch(String(decision.milestoneText), /raw page instruction/);
  assert.ok(correctiveMilestoneText(finding({ reproduction: "x".repeat(5_000) })).length <= 1_900);
  const unscoped = decideCorrectiveWork({
    findings: [finding({ kind: "friction", required: false, inScope: false })],
  });
  assert.equal(unscoped.action, "backlog");
  assert.equal(unscoped.milestoneText, undefined);
  const scoped = decideCorrectiveWork({
    findings: [finding({ kind: "friction", required: false, inScope: true })],
  });
  assert.equal(scoped.action, "add");
  const unbound = decideCorrectiveWork({
    findings: [finding({ goalLineage: undefined, goalDigest: undefined })],
  });
  assert.equal(unbound.action, "stop");
});

test("problem dedupe ignores similar titles and changing observations", () => {
  const first = finding();
  const similar = finding({
    title: "a completely different title",
    jobId: "job-2",
    evidenceRefs: ["screenshot:new"],
    reproduction: "a later observation",
  });
  assert.equal(correctiveProblemKey(first), correctiveProblemKey(similar));
  assert.notEqual(correctiveEventIdempotencyKey(first), correctiveEventIdempotencyKey(similar));
  const run = makeRun();
  const evaluation = makeEvaluation();
  const planned = plan(run, evaluation, first);
  assert.ok(planned.ok);
  if (!planned.ok) return;
  const decision = decideCorrectiveWork({
    findings: [similar],
    history: planned.value.run.correctiveHistory,
  });
  assert.equal(decision.action, "dedupe");
  assert.equal(decision.problemKey, correctiveProblemKey(first));
});

test("resolved episodes reopen only for a new candidate and global budget does not reset", () => {
  const run = makeRun();
  const evaluation = makeEvaluation();
  const first = finding();
  const planned = plan(run, evaluation, first);
  assert.ok(planned.ok);
  if (!planned.ok) return;
  const attempted = planned.value.run.correctiveHistory![0]!;
  const resolved: CorrectiveHistoryEntry = { ...attempted, at: 4, outcome: "resolved" };
  const history = [...planned.value.run.correctiveHistory!, resolved];
  const sameEpisode = decideCorrectiveWork({ findings: [first], history });
  assert.equal(sameEpisode.action, "dedupe");
  const regression = finding({
    candidateDigest: "candidate-2",
    jobId: "job-2",
    scenarioRevision: "2",
  });
  const reopened = decideCorrectiveWork({ findings: [regression], history });
  assert.equal(reopened.action, "add");
  assert.notEqual(reopened.episodeKey, attempted.episodeKey);
  assert.equal(history.at(-1), resolved);

  const key = correctiveProblemKey(first);
  const fingerprint = correctiveFingerprint(key);
  const exhausted: CorrectiveHistoryEntry[] = [1, 2, 3].map((episode) => ({
    fingerprint,
    problemKey: key,
    episodeKey: `old-candidate-${episode}`,
    at: episode,
    outcome: "attempted",
  }));
  const stopped = decideCorrectiveWork({
    findings: [finding({ candidateDigest: "candidate-4", jobId: "job-4" })],
    history: exhausted,
  });
  assert.equal(stopped.action, "stop");
  assert.match(stopped.reason, /3 times/);
});

test("oscillation stops without human input", () => {
  const history: CorrectiveHistoryEntry[] = ["a", "b", "a", "b"].map((fingerprint, index) => ({
    fingerprint,
    episodeKey: `episode-${index}`,
    at: index,
    outcome: "attempted",
  }));
  const decision = decideCorrectiveWork({
    findings: [finding({ candidateDigest: "candidate-3", jobId: "job-3" })],
    history,
  });
  assert.equal(decision.action, "stop");
  assert.match(decision.reason, /oscillating/);
});

test("one-spec transaction preserves rows and reducer makes callbacks idempotent", () => {
  const run = makeRun();
  const evaluation = makeEvaluation();
  const planned = plan(run, evaluation, finding());
  assert.ok(planned.ok);
  if (!planned.ok) return;
  assert.equal(planned.value.revision?.operations.length, 1);
  assert.equal(planned.value.addedSpec !== undefined, true);
  assert.equal(planned.value.addedRow?.ref, "2");
  assert.equal(planned.value.run.rows.length, 2);
  assert.equal(planned.value.run.rows[0], run.rows[0]);
  assert.equal(planned.value.run.evaluationAttempts, 1);
  assert.equal(planned.value.run.evaluationHistory?.at(-1), evaluation);
  assert.equal(planned.value.run.correctiveFinding?.outcomeId, "outcome-1");

  const record = createDirectorSupervisorRecord(run);
  const event = {
    type: "roadmap_revised" as const,
    run: planned.value.run,
    revisionId: planned.value.revision!.id,
    at: 3,
  };
  const committedTransition = reduceDirectorSupervisor(record, event);
  assert.ok(committedTransition.ok);
  if (!committedTransition.ok) return;
  const committed = committedTransition.record;
  assert.equal(committed.run.rows.length, 2);
  assert.equal(committed.run.evaluationAttempts, 1);
  const restored = restoreDirectorSupervisor(committed);
  assert.equal(restored.kind, "restored", JSON.stringify(restored));
  const duplicate = reduceDirectorSupervisor(committed, event);
  assert.ok(duplicate.ok);
  if (!duplicate.ok) return;
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.record.run.rows.length, 2);
  assert.equal(duplicate.record.run.evaluationAttempts, 1);
});

test("same-candidate failed repairs get distinct attempts and resolve together", () => {
  const run = makeRun();
  const evaluation = makeEvaluation();
  const first = plan(run, evaluation, finding());
  assert.ok(first.ok);
  if (!first.ok) return;
  const acceptedRows = first.value.run.rows.map((row) =>
    row.ref === first.value.addedRow?.ref ? { ...row, status: "accepted" as const } : row
  );
  const second = plan(
    { ...first.value.run, rows: acceptedRows },
    evaluation,
    finding({ jobId: "job-2" }),
  );
  assert.ok(second.ok);
  if (!second.ok) return;
  assert.equal(second.value.run.rows.length, 3);
  assert.equal(second.value.run.evaluationAttempts, 2);
  assert.notEqual(second.value.addedRow?.milestoneId, first.value.addedRow?.milestoneId);
  assert.notEqual(
    second.value.run.correctiveHistory?.at(-1)?.repairKey,
    first.value.run.correctiveHistory?.at(-1)?.repairKey,
  );
  const candidate = { ...CANDIDATE };
  const complete = evaluateProject({
    candidate,
    criteria: [{
      id: "outcome-1",
      text: "the receipt must persist",
      source: "plan",
      check: { kind: "journey" },
    }],
    evidence: [{
      criterionId: "outcome-1",
      outcome: "verified",
      evidence: ["receipt-db:stock"],
      at: 6,
      origin: "integrated-check",
      candidate,
    }],
    at: 6,
  });
  const resolved = resolveCorrectiveEpisodes({
    history: second.value.run.correctiveHistory ?? [],
    rows: second.value.run.rows.map((row) => ({ ...row, status: "accepted" as const })),
    evaluation: complete,
    at: 6,
  });
  assert.equal(resolved.filter((entry) => entry.outcome === "attempted").length, 2);
  assert.equal(resolved.filter((entry) => entry.outcome === "resolved").length, 2);
});

test("fresh complete evidence resolves an episode and a later regression reopens it", () => {
  const run = makeRun();
  const evaluation = makeEvaluation();
  const planned = plan(run, evaluation, finding());
  assert.ok(planned.ok);
  if (!planned.ok) return;
  const acceptedRows = planned.value.run.rows.map((row) =>
    row.ref === planned.value.addedRow?.ref ? { ...row, status: "accepted" as const } : row
  );
  const acceptedRun = { ...planned.value.run, rows: acceptedRows };
  assert.equal(correctiveRecheckRequired(acceptedRun, evaluation), true);
  assert.equal(correctiveRecheckRequired(acceptedRun, { ...evaluation, batchId: "batch-2" }), false);
  const candidate = { ...CANDIDATE };
  const complete = evaluateProject({
    candidate,
    criteria: [{
      id: "outcome-1",
      text: "the receipt must persist",
      source: "plan",
      check: { kind: "journey" },
    }],
    evidence: [{
      criterionId: "outcome-1",
      outcome: "verified",
      evidence: ["receipt-db:stock"],
      at: 5,
      origin: "integrated-check",
      candidate,
    }],
    at: 5,
  });
  const settled = reduceDirectorSupervisor(createDirectorSupervisorRecord(acceptedRun), {
    type: "evaluation_recorded",
    evaluation: complete,
    correctiveHistory: acceptedRun.correctiveHistory,
    at: 5,
  });
  assert.ok(settled.ok, JSON.stringify(settled));
  if (!settled.ok) return;
  const history = settled.record.run.correctiveHistory!;
  assert.equal(history.filter((entry) => entry.outcome === "attempted").length, 1);
  assert.equal(history.filter((entry) => entry.outcome === "resolved").length, 1);
  assert.equal(history[0]?.outcome, "attempted");
  assert.equal(history[1]?.outcome, "resolved");
  const regression = decideCorrectiveWork({
    findings: [finding({ candidateDigest: "candidate-2", jobId: "job-2", scenarioRevision: "2" })],
    history,
  });
  assert.equal(regression.action, "add");
  assert.notEqual(regression.episodeKey, history[0]?.episodeKey);
});

test("changed candidate or generation cannot authorize a correction", () => {
  const run = makeRun();
  const evaluation = makeEvaluation();
  const stale = planDirectorCorrectionTransaction({
    run,
    evaluation,
    findings: [finding()],
    at: 3,
    expectedCandidateDigest: "candidate-old",
    expectedBatchId: "batch-1",
    jobId: "job-1",
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "stale_evaluation");
});

test("changed evaluation generation fences both result and corrective callbacks", () => {
  const run = makeRun();
  const evaluation = makeEvaluation();
  const admitted = reduceDirectorSupervisor(createDirectorSupervisorRecord(run), {
    type: "evaluation_admitted",
    batch: {
      batchId: "batch-1",
      runId: run.runId,
      ownerSession: "session-1",
      branchIdentity: "branch-1",
      generation: 1,
      goalDigest: run.roadmapHash,
      roadmapDigest: run.roadmapHash,
      candidateDigest: "candidate-1",
      manifestDigest: run.roadmapHash,
      remainingBudget: 3,
    },
    at: 2,
  });
  assert.ok(admitted.ok);
  if (!admitted.ok) return;
  const claim = directorEvaluationClaim({
    ...admitted.record.evaluation!,
    inFlightJobId: "job-1",
    attempt: 1,
    cursor: "cursor-1",
  });
  assert.ok(claim);
  const claimed = reduceDirectorSupervisor(admitted.record, {
    type: "evaluation_job_claimed",
    claim,
    at: 3,
  });
  assert.ok(claimed.ok);
  if (!claimed.ok) return;
  const result = { ...claim, evaluation, evidenceRefs: ["evidence:1"] };
  const closed = reduceDirectorSupervisor(claimed.record, {
    type: "evaluation_result_recorded",
    result,
    at: 4,
  });
  assert.ok(closed.ok);
  if (!closed.ok) return;
  const planned = plan(closed.record.run, evaluation, finding());
  assert.ok(planned.ok);
  if (!planned.ok) return;
  const invalidated = reduceDirectorSupervisor(claimed.record, {
    type: "evaluation_failed",
    claim,
    kind: "timeout",
    reason: "generation changed",
    at: 5,
  });
  assert.ok(invalidated.ok);
  if (!invalidated.ok) return;
  assert.equal(invalidated.record.evaluation?.generation, 2);
  const staleResult = reduceDirectorSupervisor(invalidated.record, {
    type: "evaluation_result_recorded",
    result,
    at: 6,
  });
  assert.equal(staleResult.ok, false);
  const staleRevision = reduceDirectorSupervisor(invalidated.record, {
    type: "roadmap_revised",
    run: planned.value.run,
    revisionId: planned.value.revision!.id,
    at: 6,
  });
  assert.equal(staleRevision.ok, false);
  assert.equal(invalidated.record.run.rows.length, 1);
});

test("M17 corrective adds stay separate from reviewed recovery successors", () => {
  const run = makeRun();
  const corrective = applyRoadmapRevision(run.roadmapLog!, {
    operations: [{ op: "add", id: "corrective-test", text: "Corrective execution" }],
    actor: "director",
    cause: "independent product failure",
    goalDigest: "goal-1",
    at: 3,
  });
  assert.ok(corrective.ok);
  if (!corrective.ok) return;
  const correctiveRow = {
    ...run.rows[0]!,
    ref: "2",
    text: "Corrective execution",
    milestoneId: "corrective-test",
    status: "pending" as const,
    acceptanceManifest: undefined,
  };
  const productRun = {
    ...run,
    roadmapLog: corrective.value.log,
    rows: [...run.rows, correctiveRow],
    project: {
      goal: { digest: "goal-1", revision: 1 },
      productBrief: { brief: { digest: "brief-1" } },
    },
  } as unknown as DirectorRun;
  const approvedOnly = { ...productRun, rows: run.rows };
  assert.equal(productScenarioDigest(productRun), productScenarioDigest(approvedOnly));

  const recovery = applyRoadmapRevision(corrective.value.log, {
    operations: [{
      op: "add",
      id: "recovery-successor",
      text: "Recovery successor",
      dependsOn: [run.rows[0]!.milestoneId!],
    }],
    actor: "director",
    cause: "scoped recovery successor",
    goalDigest: "goal-1",
    at: 4,
  });
  assert.ok(recovery.ok);
  if (!recovery.ok) return;
  const recoveryRow = { ...correctiveRow, ref: "3", milestoneId: "recovery-successor", text: "Recovery successor" };
  const withRecovery = { ...productRun, roadmapLog: recovery.value.log, rows: [...productRun.rows, recoveryRow] };
  assert.notEqual(productScenarioDigest(withRecovery), productScenarioDigest(approvedOnly));
});

test("a stale receipt cannot close a successor and an exact receipt closes once", () => {
  const run = makeRun();
  const row = run.rows[0]!;
  const oldReceipt = {
    nativeRunId: "native-old",
    rows: [{ ref: "1", status: "accepted" }],
    allAccepted: true,
    attemptId: "attempt-old",
    turnToken: "turn-old",
    sampledAt: 1,
  };
  const successorRow = {
    ...row,
    status: "orchestrator" as const,
    currentAttemptId: "attempt-new",
    currentTurnToken: "turn-new",
    nativeOrchestratorRunId: "native-old",
    nativeReceipt: oldReceipt,
  };
  const successor = { ...run, rows: [successorRow] };
  const event = {
    type: "milestone_closed" as const,
    ref: "1",
    status: "accepted" as const,
    custody: {
      drained: true,
      verifiedOwner: `${run.runId}/1/attempt-new/turn-new`,
    },
    at: 4,
  };
  const stale = reduceDirectorSupervisor(createDirectorSupervisorRecord(successor), event);
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "native_proof_missing");
  assert.equal(successor.rows[0]?.status, "orchestrator");

  const exact = reduceDirectorSupervisor(createDirectorSupervisorRecord({
    ...successor,
    rows: [{
      ...successorRow,
      nativeReceipt: { ...oldReceipt, attemptId: "attempt-new", turnToken: "turn-new" },
    }],
  }), event);
  assert.ok(exact.ok);
  if (!exact.ok) return;
  assert.equal(exact.record.run.rows[0]?.status, "accepted");
  const duplicate = reduceDirectorSupervisor(exact.record, event);
  assert.equal(duplicate.ok, false, "a second closure cannot bill or mutate the accepted row twice");
});
