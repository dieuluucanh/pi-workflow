/**
 * Pure Director corrective-work transaction.
 *
 * This module combines the ranked finding decision with the append-only
 * roadmap revision and its exact ID projection. It does not admit a Planner,
 * Orchestrator or Builder: the Supervisor reducer remains the atomic commit
 * boundary and the normal native admission path remains authoritative.
 */

import { canonicalProjectJson } from "./director-project.ts";
import type { DirectorMilestone, DirectorRun } from "./director-run.ts";
import {
  applyRoadmapRevision,
  projectRoadmapRevision,
  type DirectorMilestoneSpec,
  type DirectorRoadmapRevision,
} from "./director-roadmap.ts";
import {
  correctiveFingerprint,
  decideCorrectiveWork,
  type CorrectiveDecision,
  type CorrectiveFinding,
  type CorrectiveHistoryEntry,
  type ProjectEvaluation,
} from "./project-evaluation.ts";

export interface DirectorCorrectionTransaction {
  /** Unchanged when the pure decision is dedupe/stop/host-only. */
  run: DirectorRun;
  decision: CorrectiveDecision;
  revision?: DirectorRoadmapRevision;
  addedSpec?: DirectorMilestoneSpec;
  addedRow?: DirectorMilestone;
}

export type DirectorCorrectionTransactionResult =
  | { ok: true; value: DirectorCorrectionTransaction }
  | { ok: false; code: string; reason: string; decision?: CorrectiveDecision };

function sameEvaluation(left: ProjectEvaluation | undefined, right: ProjectEvaluation): boolean {
  return left !== undefined && canonicalProjectJson(left) === canonicalProjectJson(right);
}

/** True when an accepted corrective row belongs to the evaluation that is
 * still current and therefore owes a fresh integrated evaluation batch. */
export function correctiveRecheckRequired(
  run: DirectorRun,
  evaluation: ProjectEvaluation,
): boolean {
  if (evaluation.batchId === undefined) return false;
  return (run.correctiveHistory ?? []).some((entry) =>
    entry.outcome === "attempted" &&
    entry.evaluationBatchId === evaluation.batchId &&
    entry.milestoneRef !== undefined &&
    run.rows.some((row) => row.ref === entry.milestoneRef && row.status === "accepted")
  );
}

function newPendingRow(spec: DirectorMilestoneSpec, ref: string): DirectorMilestone {
  return {
    ref,
    text: spec.text,
    milestoneId: spec.id,
    status: "pending",
    plannerAttempts: 0,
    orchestratorAttempts: 0,
    feedbackRounds: 0,
    questions: 0,
    attempts: [],
  };
}

/**
 * Plan one bounded correction without side effects. The returned run contains
 * the roadmap, rows, previous/current evaluations, finding, attempt and
 * history together; the caller must still pass that run through
 * `roadmap_revised` so the reducer can fence and persist it atomically.
 */
export function planDirectorCorrectionTransaction(input: {
  run: DirectorRun;
  evaluation: ProjectEvaluation;
  findings: readonly CorrectiveFinding[];
  at: number;
  /** Optional exact fences supplied by the evaluation callback host. */
  expectedCandidateDigest?: string;
  expectedBatchId?: string;
  jobId?: string;
  goalDigest?: string;
}): DirectorCorrectionTransactionResult {
  const { run, evaluation, at } = input;
  if (evaluation.state === "evaluating") {
    return { ok: false, code: "evaluation_not_settled", reason: "an evaluating result is not a finding" };
  }
  if (
    (input.expectedCandidateDigest !== undefined &&
      evaluation.candidate.candidateDigest !== input.expectedCandidateDigest) ||
    (input.expectedBatchId !== undefined && evaluation.batchId !== input.expectedBatchId)
  ) {
    return { ok: false, code: "stale_evaluation", reason: "the finding belongs to a different candidate or evaluation generation" };
  }
  const activeEpisodeKeys = (run.correctiveHistory ?? []).flatMap((entry) => {
    if (entry.outcome !== "attempted" || !entry.episodeKey || !entry.milestoneRef) return [];
    const row = run.rows.find((candidate) => candidate.ref === entry.milestoneRef);
    return row && ["pending", "planner", "plan_ready", "approved", "orchestrator"].includes(row.status)
      ? [entry.episodeKey]
      : [];
  });
  const decision = decideCorrectiveWork({
    findings: input.findings,
    history: run.correctiveHistory ?? [],
    recoveryBudget: 3,
    evaluationAttempts: run.evaluationAttempts ?? 0,
    activeEpisodeKeys,
  });
  if (decision.action !== "add") {
    return { ok: true, value: { run, decision } };
  }
  const finding = decision.finding;
  if (!finding || !decision.milestoneText || !decision.problemKey ||
      !decision.fingerprint || !decision.eventIdempotencyKey || !decision.episodeKey ||
      !decision.repairKey) {
    return { ok: false, code: "invalid_decision", reason: "the corrective decision is incomplete", decision };
  }
  if (
    finding.candidateDigest !== evaluation.candidate.candidateDigest ||
    (input.jobId !== undefined && finding.jobId !== input.jobId)
  ) {
    return { ok: false, code: "stale_finding", reason: "the selected finding is not bound to the current candidate/job", decision };
  }
  const goalDigest = input.goalDigest ?? run.project?.goal.digest ?? run.roadmapHash;
  if ((finding.goalLineage ?? finding.goalDigest) !== goalDigest) {
    return { ok: false, code: "stale_finding", reason: "the selected finding belongs to another goal lineage", decision };
  }
  const log = run.roadmapLog;
  if (!log) {
    return { ok: false, code: "no_roadmap", reason: "correction requires an approved roadmap log", decision };
  }
  const lockedIds = run.rows
    .filter((row) =>
      row.status === "accepted" || row.status === "skipped" ||
      row.status === "planner" || row.status === "plan_ready" ||
      row.status === "approved" || row.status === "orchestrator"
    )
    .map((row) => row.milestoneId)
    .filter((id): id is string => id !== undefined);
  const correctiveId = `corrective-${decision.fingerprint}-${correctiveFingerprint(decision.repairKey)}`;
  const revised = applyRoadmapRevision(log, {
    operations: [{ op: "add", id: correctiveId, text: decision.milestoneText }],
    actor: "director",
    cause: `independently confirmed ${finding.outcomeId}: ${decision.reason}`,
    goalDigest,
    evidence: (finding.evidenceRefs ?? []).slice(0, 20),
    lockedIds,
    baseRevision: log.revisions.length,
    at,
  });
  if (!revised.ok) {
    return { ok: false, code: revised.code, reason: revised.reason, decision };
  }
  if (!revised.value.applied) {
    return { ok: true, value: { run, decision: { ...decision, action: "dedupe", reason: "the roadmap revision was already applied" } } };
  }
  const nextLog = revised.value.log;
  const revision = revised.value.revision;
  const previousIds = new Set(log.specs.map((spec) => spec.id));
  const addedSpecs = nextLog.specs.filter((spec) => !previousIds.has(spec.id));
  if (
    nextLog.specs.length !== log.specs.length + 1 || addedSpecs.length !== 1 ||
    revision.operations.length !== 1 || revision.operations[0]?.op !== "add" ||
    !revision.affectedIds.includes(addedSpecs[0]!.id)
  ) {
    return { ok: false, code: "invalid_projection", reason: "a correction revision must add exactly one spec", decision };
  }
  const addedSpec = addedSpecs[0]!;
  const previousRows = run.rows;
  const previousRefs = new Set(previousRows.map((row) => row.ref));
  const projected = projectRoadmapRevision<DirectorMilestone>({
    rows: previousRows,
    log: nextLog,
    revision,
    at,
    createRow: newPendingRow,
    retireRow: (row) => row,
  });
  const addedRows = projected.filter((row) => !previousRefs.has(row.ref));
  if (
    projected.length !== previousRows.length + 1 || addedRows.length !== 1 ||
    addedRows[0]!.milestoneId !== addedSpec.id ||
    projected.slice(0, previousRows.length).some((row, index) => row !== previousRows[index])
  ) {
    return { ok: false, code: "invalid_projection", reason: "the roadmap projection must preserve every prior row and add exactly one row", decision };
  }
  const addedRow = addedRows[0]!;
  const historyEntry: CorrectiveHistoryEntry = {
    fingerprint: decision.fingerprint,
    problemKey: decision.problemKey,
    episodeKey: decision.episodeKey,
    repairKey: decision.repairKey,
    candidateDigest: finding.candidateDigest,
    ...(evaluation.batchId === undefined ? {} : { evaluationBatchId: evaluation.batchId }),
    eventIdempotencyKey: decision.eventIdempotencyKey,
    milestoneRef: addedRow.ref,
    at,
    outcome: "attempted",
  };
  const evaluationHistory = [...(run.evaluationHistory ?? [])];
  const previousEvaluation = run.projectEvaluation;
  if (previousEvaluation && !sameEvaluation(evaluationHistory[evaluationHistory.length - 1], previousEvaluation)) {
    evaluationHistory.push(previousEvaluation);
  }
  if (!sameEvaluation(evaluationHistory[evaluationHistory.length - 1], evaluation)) {
    evaluationHistory.push(evaluation);
  }
  const nextRun: DirectorRun = {
    ...run,
    roadmapLog: nextLog,
    rows: projected,
    projectEvaluation: evaluation,
    evaluationHistory: evaluationHistory.slice(-20),
    correctiveHistory: [...(run.correctiveHistory ?? []), historyEntry].slice(-100),
    correctiveFinding: finding,
    evaluationAttempts: (run.evaluationAttempts ?? 0) + 1,
  };
  return {
    ok: true,
    value: { run: nextRun, decision, revision, addedSpec, addedRow },
  };
}
