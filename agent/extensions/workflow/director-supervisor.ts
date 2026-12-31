/**
 * Workflow Extension — Director supervisor core.
 *
 * ONE pure, versioned owner for the Director's logical coordination facts:
 * the approved run ledger, at most one admitted operation, at most one pending
 * semantic decision and the current hold. The runtime in `index.ts` executes
 * the returned effects; it never invents a transition of its own.
 *
 * The record is deliberately small. It does not duplicate native Planner,
 * Reviewer, Orchestrator or Builder state: those engines keep their own rows
 * and receipts, and the Director consumes only their validated terminal proof.
 * Live handles, timers and SDK sessions are NOT part of this record.
 */

import {
  validateNativeRunProof,
  type WorkflowQuestion,
  type WorkflowReport,
} from "./director-protocol.ts";
import { canonicalProjectJson } from "./director-project.ts";
import type { DirectorProjectRecord } from "./director-project.ts";
import {
  correctiveEventIdempotencyKey,
  correctiveFingerprint,
  correctiveProblemKey,
  parseCorrectiveFinding,
  resolveCorrectiveEpisodes,
  restoreProjectEvaluation,
  type CorrectiveHistoryEntry,
  type ProjectEvaluation,
} from "./project-evaluation.ts";
import {
  approveMilestone,
  beginOrchestrator,
  beginPlanner,
  chargeReReviewRound,
  closeDirectorMilestone,
  directorCommandTransition,
  failMilestone,
  interruptRun,
  pauseMilestone,
  planDelivered,
  readmitForReview,
  recordAttemptIdentity,
  recordAttemptOutcome,
  releaseProvisionalAttempt,
  restoreDirectorRunProjectEvaluation,
  retryDirectorRow,
  runEnded,
  restoreDirectorRunOutcome,
  type DirectorMilestone,
  type DirectorRun,
} from "./director-run.ts";
import {
  productScenarioDigest,
  validateProductEvaluationForRun,
} from "./product-evidence.ts";

export const DIRECTOR_SUPERVISOR_VERSION = 1 as const;

/** Correlation identity for one executable Director operation. */
export interface DirectorOperationKey {
  runId: string;
  milestoneRef: string;
  role: "planner" | "orchestrator";
  attemptId: string;
  turnToken: string;
  operationId: string;
}

export function sameOperationKey(
  left: DirectorOperationKey | undefined,
  right: DirectorOperationKey | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.runId === right.runId &&
    left.milestoneRef === right.milestoneRef &&
    left.role === right.role &&
    left.attemptId === right.attemptId &&
    left.turnToken === right.turnToken &&
    left.operationId === right.operationId
  );
}

export interface DirectorActiveOperation {
  key: DirectorOperationKey;
  /** How far the admitted effect has actually been observed. */
  stage: "admitted" | "prompted" | "observed";
  admittedAt: number;
  updatedAt: number;
}

export const DIRECTOR_EVALUATION_VERSION = 2 as const;

/**
 * Immutable identity of one evaluation batch. Every field is required on a
 * worker callback: an omitted field is never a wildcard. These are durable
 * IDs/digests only; live handles, callbacks and credentials never enter the
 * Supervisor record.
 */
export interface DirectorEvaluationIdentity {
  batchId: string;
  runId: string;
  ownerSession: string;
  branchIdentity: string;
  generation: number;
  goalDigest: string;
  roadmapDigest: string;
  candidateDigest: string;
  manifestDigest: string;
}

export interface DirectorEvaluationAdmission extends DirectorEvaluationIdentity {
  deadline?: number;
  remainingBudget: number;
}

export type DirectorEvaluationState =
  | "admitted"
  | "running"
  | "recovering"
  | "paused"
  | "cancelled"
  | "failed"
  | "closed";

/** A sibling of the Planner/Orchestrator operation ownership record. */
export interface DirectorEvaluationRecord extends DirectorEvaluationIdentity {
  version: typeof DIRECTOR_EVALUATION_VERSION;
  state: DirectorEvaluationState;
  /** Exact worker cursor settled by the last claim/result. */
  cursor: string;
  /** Last claimed job; retained after settlement for stale-callback fencing. */
  inFlightJobId?: string;
  attempt: number;
  deadline?: number;
  remainingBudget: number;
  evidenceRefs: string[];
  /** Prior durable claim retained only to make reconciliation idempotent. */
  previousClaim?: DirectorEvaluationClaim;
}

export interface DirectorEvaluationClaim extends DirectorEvaluationIdentity {
  jobId: string;
  attempt: number;
  cursor: string;
}

export interface DirectorEvaluationResult extends DirectorEvaluationClaim {
  evaluation: ProjectEvaluation;
  evidenceRefs: string[];
  correctiveHistory?: CorrectiveHistoryEntry[];
}

export function directorEvaluationClaim(
  evaluation: DirectorEvaluationRecord,
): DirectorEvaluationClaim | undefined {
  if (!evaluation.inFlightJobId) return undefined;
  return {
    batchId: evaluation.batchId,
    runId: evaluation.runId,
    ownerSession: evaluation.ownerSession,
    branchIdentity: evaluation.branchIdentity,
    generation: evaluation.generation,
    goalDigest: evaluation.goalDigest,
    roadmapDigest: evaluation.roadmapDigest,
    candidateDigest: evaluation.candidateDigest,
    manifestDigest: evaluation.manifestDigest,
    jobId: evaluation.inFlightJobId,
    attempt: evaluation.attempt,
    cursor: evaluation.cursor,
  };
}

export function sameDirectorEvaluationIdentity(
  left: DirectorEvaluationIdentity,
  right: DirectorEvaluationIdentity,
): boolean {
  return (
    left.batchId === right.batchId &&
    left.runId === right.runId &&
    left.ownerSession === right.ownerSession &&
    left.branchIdentity === right.branchIdentity &&
    left.generation === right.generation &&
    left.goalDigest === right.goalDigest &&
    left.roadmapDigest === right.roadmapDigest &&
    left.candidateDigest === right.candidateDigest &&
    left.manifestDigest === right.manifestDigest
  );
}

export function directorEvaluationOwnsRun(
  record: DirectorSupervisorRecord,
): boolean {
  const state = record.evaluation?.state;
  return state === "admitted" || state === "running" || state === "recovering";
}

export type DirectorDecisionKind =
  | "question"
  | "plan_assessment"
  | "result_assessment"
  | "review_failure"
  | "ambiguous_failure"
  | "human_gate";

export interface DirectorPendingDecision {
  id: string;
  ref: string;
  kind: DirectorDecisionKind;
  attemptId?: string;
  turnToken?: string;
  createdAt: number;
  /** Exact legal responses for this decision; a response outside it is refused. */
  responses?: string[];
  /** Identity of the evidence/artifact revision the decision was minted for. */
  evidenceRevision?: string;
  delivery: {
    attempts: number;
    state: "pending" | "sent" | "exhausted" | "consumed";
    /** Durable identity of the last delivery attempt (idempotent retries). */
    lastAttemptId?: string;
  };
}

/**
 * A hold is a reason progression is not running. It never grants authority and
 * never releases mutation custody by itself.
 */
export type DirectorHold =
  | { kind: "operator_pause"; reason: string; ref?: string }
  | { kind: "model_decision"; decisionId: string }
  | { kind: "human_gate"; decisionId: string }
  | {
      kind: "recoverable_failure";
      failureKind: string;
      reason: string;
      ref?: string;
      attemptId?: string;
    }
  | { kind: "operator_blocked"; reason: string; ref?: string }
  | { kind: "interrupted"; reason: string; aborted?: true };

/** The one canonical logical record for a Director root. */
export interface DirectorSupervisorRecord {
  version: typeof DIRECTOR_SUPERVISOR_VERSION;
  /** Monotonic transition counter; never a timestamp or attempts length. */
  revision: number;
  run: DirectorRun;
  activeOperation?: DirectorActiveOperation;
  /** Optional, versioned evaluation ownership; absent on legacy runs. */
  evaluation?: DirectorEvaluationRecord;
  pendingDecision?: DirectorPendingDecision;
  hold?: DirectorHold;
}

export type DirectorDisposition =
  | "active"
  | "succeeded"
  | "incomplete"
  | "interrupted"
  | "aborted";

/**
 * Derived, never stored. A recoverable interruption is NOT an abort: the run
 * keeps its authority and can be resumed; only an explicit abort is final.
 */
export function directorDisposition(
  record: DirectorSupervisorRecord,
): DirectorDisposition {
  if (record.run.phase === "complete") return "succeeded";
  if (record.run.phase === "incomplete") return "incomplete";
  if (record.run.phase === "interrupted") return "interrupted";
  if (record.hold?.kind === "interrupted") return "interrupted";
  return "active";
}

/** Terminal run phases are absorbing: no event may mutate them in place. */
function terminalPhase(phase: DirectorRun["phase"]): boolean {
  return phase === "complete" || phase === "incomplete" || phase === "interrupted";
}

export interface DirectorSupervisorEffect {
  kind:
    | "persist"
    | "start_operation"
    | "prepare_evaluation"
    | "start_evaluation"
    | "cancel_evaluation"
    | "deliver_decision"
    | "wake_operator";
  operationId?: string;
  decisionId?: string;
  /** Immutable durable identity for an evaluation effect, never a handle. */
  evaluation?: DirectorEvaluationRecord;
  reason?: string;
}

export type DirectorSupervisorEvent =
  | { type: "run_replaced"; run: DirectorRun; at: number }
  | {
      type: "operation_admitted";
      key: DirectorOperationKey;
      at: number;
    }
  | {
      type: "operation_advanced";
      operationId: string;
      stage: "prompted" | "observed";
      at: number;
    }
  | { type: "operation_settled"; operationId: string; at: number }
  | {
      type: "decision_recorded";
      decision: Omit<DirectorPendingDecision, "delivery" | "responses"> & {
        responses?: string[];
      };
      at: number;
    }
  | {
      type: "decision_delivered";
      decisionId: string;
      /** Durable identity of this delivery attempt (not a timestamp). */
      attemptId: string;
      at: number;
    }
  | { type: "decision_exhausted"; decisionId: string; at: number }
  | {
      type: "decision_consumed";
      decisionId: string;
      /** Actor that produced the committed response. */
      actor: "model" | "operator";
      /** The exact response; refused when it is not one of the recorded ones. */
      response?: string;
      at: number;
    }
  | {
      type: "decision_rearmed";
      decisionId: string;
      /** Only an explicit operator recovery may reset spent deliveries. */
      authorizedBy: "operator";
      reason: string;
      at: number;
    }
  | { type: "hold_set"; hold: DirectorHold; at: number }
  | { type: "hold_cleared"; expected: DirectorHold["kind"]; at: number }
  | {
      type: "plan_approved";
      ref: string;
      /** The exact pending decision, consumed atomically with the approval. */
      decisionId?: string;
      response?: string;
      decisionActor?: "model" | "operator";
      at: number;
    }
  | {
      type: "provisional_attempt_released";
      ref: string;
      attemptId: string;
      role: "planner" | "orchestrator";
      turnToken: string;
      at: number;
    }
  | {
      type: "planner_turn_begun";
      ref: string;
      input: {
        nodeId?: string;
        attemptId?: string;
        turnToken?: string;
        sessionId?: string;
        sessionFile?: string;
        model?: string;
      };
      at: number;
    }
  | {
      type: "orchestrator_turn_begun";
      ref: string;
      input: {
        nodeId?: string;
        runId?: string;
        attemptId?: string;
        turnToken?: string;
        nativeRunId?: string;
        sessionId?: string;
        sessionFile?: string;
        model?: string;
      };
      at: number;
    }
  | {
      type: "roster_bound";
      run: DirectorRun;
      roadmapArtifact: { path: string; sha256: string };
      at: number;
    }
  | {
      /**
       * One append-only roadmap revision projected onto the run. The caller
       * builds the projection with director-roadmap.ts; the reducer re-checks
       * the ledger it owns (base revision, replay, accepted outcomes).
       */
      type: "roadmap_revised";
      run: DirectorRun;
      revisionId: string;
      at: number;
    }
  | {
      /**
       * One append-only goal revision (root steering). The record must extend
       * the stored chain; a restrictive change fences every open row.
       */
      type: "goal_revised";
      project: DirectorProjectRecord;
      fence?: boolean;
      at: number;
    }
  | {
      type: "reviewed_artifact_bound";
      ref: string;
      artifact: { path: string; sha256: string; bodySha256: string };
      at: number;
    }
  | {
      type: "custody_blocker_updated";
      ref: string;
      blocker: NonNullable<DirectorMilestone["custodyBlocker"]>;
      /** The ACTIVE fence this write replaces, when one exists. */
      expected?: {
        attemptId: string;
        turnToken: string;
        childSessionId: string;
        nodeId?: string;
      };
      at: number;
    }
  | {
      type: "custody_blocker_released";
      ref: string;
      expected: {
        attemptId: string;
        turnToken: string;
        childSessionId: string;
        nodeId?: string;
      };
      confirmedBy?: string;
      reason?: string;
      at: number;
    }
  | {
      type: "re_review_round_charged";
      ref: string;
      at: number;
    }
  | {
      /** Supervisor-owned exact-plan re-review readmission (no field clearing). */
      type: "plan_re_review_readmitted";
      ref: string;
      decisionId?: string;
      response?: string;
      decisionActor?: "model" | "operator";
      at: number;
    }
  | {
      type: "attempt_outcome_recorded";
      ref: string;
      attemptId: string;
      outcome: "reported" | "failed" | "aborted" | "timeout" | "waiting";
      at: number;
    }
  | {
      /** An explicit operator/model retry of one row through the ledger. */
      type: "attempt_reset";
      ref: string;
      role: "planner" | "orchestrator";
      preservePlan: boolean;
      previousPlan?: { path: string; hash: string };
      notes?: string;
      recoveryBrief?: string;
      recoveryBriefTarget?: "planner" | "orchestrator";
      recoveryBriefAttemptId?: string;
      recoveryBriefPlanHash?: string;
      /** Exact pending decision consumed atomically with the reset. */
      decisionId?: string;
      response?: string;
      decisionActor?: "model" | "operator";
      at: number;
    }
  | {
      type: "repo_baseline_recorded";
      ref: string;
      baseline: { root: string; head: string; indexFingerprint: string };
      at: number;
    }
  | {
      type: "attempt_identity_recorded";
      ref: string;
      attemptId: string;
      sessionId?: string;
      sessionFile?: string;
      nodeId?: string;
      model?: string;
      at: number;
    }
  | {
      type: "milestone_paused";
      ref: string;
      attemptId: string;
      reason: string;
      failureKind: string;
      report?: WorkflowReport;
      turnToken?: string;
      sessionId?: string;
      sessionFile?: string;
      nodeId?: string;
      at: number;
    }
  | {
      /** A pause that is not a failure (host precondition, stall stop). */
      type: "milestone_pause_recorded";
      ref: string;
      attemptId: string;
      reason: string;
      failureKind: string;
      turnToken?: string;
      sessionId?: string;
      sessionFile?: string;
      nodeId?: string;
      at: number;
    }
  | {
      /** The exact entry/turn already observed for this attempt. */
      type: "settlement_cursor_recorded";
      ref: string;
      cursor?: string;
      consumedTurnToken?: string;
      at: number;
    }
  | {
      /**
       * A validated Planner question settlement. It opens the exact question
       * on the row and ends the operation that produced it in ONE transition,
       * so the row and the operation can never disagree.
       */
      type: "question_opened";
      ref: string;
      question: WorkflowQuestion;
      cursor?: string;
      at: number;
    }
  | {
      /** The independently validated native terminal receipt for a row. */
      type: "native_receipt_recorded";
      ref: string;
      receipt: NonNullable<DirectorMilestone["nativeReceipt"]>;
      /** The validated terminal report recorded on the row. */
      report?: WorkflowReport;
      attemptId?: string;
      consumedTurnToken?: string;
      cursor?: string;
      at: number;
    }
  | {
      /**
       * A predecessor Orchestrator's terminal report was recovered from its
       * saved session after the row had already been failed. The receipt is
       * independently validated; this transition re-binds the exact attempt
       * and consumes the report instead of discarding it on a retry.
       */
      type: "predecessor_report_reconciled";
      ref: string;
      attemptId: string;
      turnToken: string;
      nativeRunId: string;
      receipt: NonNullable<DirectorMilestone["nativeReceipt"]>;
      report: WorkflowReport;
      cursor?: string;
      at: number;
    }
  | {
      /** A predecessor's verified failed report, persisted without a receipt. */
      type: "predecessor_failure_reconciled";
      ref: string;
      attemptId: string;
      turnToken: string;
      reason: string;
      report: WorkflowReport;
      cursor?: string;
      at: number;
    }
  | {
      /** A predecessor Planner's verified plan_ready handoff. */
      type: "predecessor_plan_reconciled";
      ref: string;
      attemptId: string;
      turnToken: string;
      input: {
        planPath: string;
        planHash: string;
        planHashBody?: string;
        reviewVerdict: NonNullable<DirectorMilestone["reviewVerdict"]>;
        report?: WorkflowReport;
      };
      cursor?: string;
      at: number;
    }
  | {
      /** A retained Orchestrator still owns nested work for this row. */
      type: "waiting_observed";
      ref: string;
      waitingFor: string;
      nativeRunId?: string;
      attemptId?: string;
      /** Start of a bounded reconciliation window; absent clears it. */
      waitingSince?: number;
      at: number;
    }
  | {
      /** A failed native turn that does not pause the run by itself. */
      type: "milestone_failed";
      ref: string;
      reason: string;
      report?: WorkflowReport;
      attemptId?: string;
      turnToken?: string;
      cursor?: string;
      at: number;
    }
  | {
      type: "output_limit_recovery_reserved";
      ref: string;
      attemptId: string;
      turnToken: string;
      at: number;
    }
  | {
      /** A native Planner plan_ready report delivered for this attempt. */
      type: "plan_delivered";
      ref: string;
      input: {
        planPath: string;
        planHash: string;
        planHashBody?: string;
        reviewVerdict: NonNullable<DirectorMilestone["reviewVerdict"]>;
        report?: WorkflowReport;
      };
      attemptId?: string;
      consumedTurnToken?: string;
      cursor?: string;
      at: number;
    }
  | {
      /**
       * Record the interruption of a passively restored live run. Explicit
       * operator recovery only; it keeps the operation, decision, evidence
       * and custody intact so resume can reconcile them.
       */
      type: "run_interruption_recorded";
      reason: string;
      at: number;
    }
  | {
      /** One admitted feedback round: row reset + exact decision consume. */
      type: "plan_feedback_applied";
      ref: string;
      decisionId?: string;
      response?: string;
      decisionActor?: "model" | "operator";
      consumedTurnToken?: string;
      at: number;
    }
  | {
      type: "run_resumed";
      /** Only an explicit operator recovery may lift an interruption. */
      authorizedBy: "operator";
      reason: string;
      at: number;
    }
  | {
      /** Phase-only warm pause; rows, operation and pending decision stay. */
      type: "run_paused";
      at: number;
    }
  | {
      /** Phase-only warm resume after every suspended owner resumed. */
      type: "run_phase_resumed";
      at: number;
    }
  | {
      type: "run_aborted";
      reason: string;
      at: number;
    }
  | {
      type: "run_finalized";
      /** Derived from the ledger; a skipped milestone can never be complete. */
      outcome: "complete" | "incomplete";
      at: number;
    }
  | {
      /** Durable integrated evaluation outcome for the current candidate. */
      type: "evaluation_recorded";
      evaluation: ProjectEvaluation;
      correctiveHistory?: CorrectiveHistoryEntry[];
      at: number;
    }
  | { type: "evaluation_admitted"; batch: DirectorEvaluationAdmission; at: number }
  | {
      type: "evaluation_preparation_failed";
      identity: DirectorEvaluationIdentity;
      kind: "silent" | "timeout" | "quota";
      reason: string;
      at: number;
    }
  | { type: "evaluation_job_claimed"; claim: DirectorEvaluationClaim; at: number }
  | { type: "evaluation_result_recorded"; result: DirectorEvaluationResult; at: number }
  | { type: "evaluation_recovered"; claim: DirectorEvaluationClaim; at: number }
  | {
      type: "evaluation_reconciled";
      claim: DirectorEvaluationClaim;
      /** False records an expired/abandoned job instead of preparing a retry. */
      retry: boolean;
      reason: string;
      at: number;
    }
  | {
      type: "evaluation_failed";
      claim: DirectorEvaluationClaim;
      kind: "silent" | "timeout" | "quota" | "cancelled";
      reason: string;
      at: number;
    }
  | {
      type: "milestone_closed";
      ref: string;
      status: "accepted" | "skipped";
      report?: WorkflowReport;
      notes?: string;
      /**
       * Host-observed closure facts. They are inputs from the runtime gates
       * (`directorAcceptanceGate`, `directorCustodyReleaseGate`), never a
       * caller's opinion: the reducer re-checks the ledger it owns.
       */
      custody: {
        drained: boolean;
        /** Owner that was verified released; must match run/ref/attempt. */
        verifiedOwner?: string;
      };
      /** The semantic decision that authorized this closure, when required. */
      decisionId?: string;
      /** The exact advertised response, consumed atomically with the close. */
      response?: string;
      /** Who produced the response; a human gate is operator-only. */
      decisionActor?: "model" | "operator";
      at: number;
    };

export type DirectorSupervisorTransition =
  | {
      ok: true;
      record: DirectorSupervisorRecord;
      effects: DirectorSupervisorEffect[];
      /** False for an idempotent duplicate or a semantic no-op. */
      changed: boolean;
    }
  | { ok: false; code: string; reason: string };

/**
 * Every accepted mutation is persisted FIRST. The `persist` effect is
 * structural, not a convention: a changed transition always begins with it,
 * so no runnable effect can precede the durable commit.
 */
function changed(
  record: DirectorSupervisorRecord,
  effects: Array<Omit<DirectorSupervisorEffect, "kind"> & { kind: DirectorSupervisorEffect["kind"] }> = [],
): DirectorSupervisorTransition {
  return {
    ok: true,
    record: { ...record, revision: record.revision + 1 },
    effects: [{ kind: "persist" }, ...effects],
    changed: true,
  };
}

function unchanged(
  record: DirectorSupervisorRecord,
): DirectorSupervisorTransition {
  return { ok: true, record, effects: [], changed: false };
}

function refusal(
  code: string,
  reason: string,
): DirectorSupervisorTransition {
  return { ok: false, code, reason };
}

/** Pure run/identity binding shared by admission, settlement and finalization. */
export function directorEvaluationIdentityMatchesRun(
  run: DirectorRun,
  identity: DirectorEvaluationIdentity,
): boolean {
  const goalDigest = run.project?.goal.digest ?? run.roadmapHash;
  const manifestDigest = run.project?.productBrief
    ? productScenarioDigest(run)
    : run.roadmapHash;
  return (
    identity.runId === run.runId &&
    identity.goalDigest === goalDigest &&
    identity.roadmapDigest === run.roadmapHash &&
    identity.manifestDigest === manifestDigest
  );
}

export function directorEvaluationResultMatchesRun(
  run: DirectorRun,
  evaluation: DirectorEvaluationRecord,
  projectEvaluation: ProjectEvaluation,
): boolean {
  if (
    !directorEvaluationIdentityMatchesRun(run, evaluation) ||
    projectEvaluation.candidate.candidateDigest !== evaluation.candidateDigest
  ) {
    return false;
  }
  // A batch-owned result never inherits a wildcard identity from the legacy
  // evaluation_recorded path. Product proof additionally has to carry the
  // versioned candidate companion and the exact reviewed scenario binding.
  if (projectEvaluation.batchId !== evaluation.batchId) return false;
  if (run.project?.productBrief) {
    const companion = projectEvaluation.product;
    return (
      companion !== undefined &&
      companion.candidateDigest === evaluation.candidateDigest &&
      companion.metadata.goalDigest === evaluation.goalDigest &&
      companion.metadata.scenarioDigest === evaluation.manifestDigest &&
      validateProductEvaluationForRun(run, projectEvaluation).ok
    );
  }
  return true;
}

/** Validate the durable batch binding without requiring a candidate result yet. */
export function directorEvaluationRecordMatchesRun(
  run: DirectorRun,
  evaluation: DirectorEvaluationRecord,
): boolean {
  if (!directorEvaluationIdentityMatchesRun(run, evaluation)) return false;
  if (evaluation.state !== "closed") return true;
  const recorded = run.projectEvaluation;
  return recorded !== undefined &&
    directorEvaluationResultMatchesRun(run, evaluation, recorded);
}

function validEvaluationEvidenceRefs(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 1_000 &&
    value.every(
      (entry) =>
        typeof entry === "string" &&
        entry.trim().length > 0 &&
        entry.length <= 500,
    ) &&
    new Set(value).size === value.length
  );
}

function sameEvaluationAdmission(
  evaluation: DirectorEvaluationRecord,
  batch: DirectorEvaluationAdmission,
): boolean {
  return (
    sameDirectorEvaluationIdentity(evaluation, batch) &&
    evaluation.deadline === batch.deadline &&
    // Claims debit remainingBudget, while attempt records how many were
    // debited. Their sum is the immutable original reservation, so a duplicate
    // admission after a claim remains idempotent instead of conflicting.
    evaluation.remainingBudget + evaluation.attempt === batch.remainingBudget
  );
}

function claimMatches(
  evaluation: DirectorEvaluationRecord,
  claim: DirectorEvaluationClaim,
): boolean {
  return (
    sameDirectorEvaluationIdentity(evaluation, claim) &&
    evaluation.inFlightJobId === claim.jobId &&
    evaluation.attempt === claim.attempt &&
    evaluation.cursor === claim.cursor
  );
}

function reconciliationClaimMatches(
  evaluation: DirectorEvaluationRecord,
  claim: DirectorEvaluationClaim,
): boolean {
  if (evaluation.state === "failed" || evaluation.state === "paused" || evaluation.state === "cancelled") {
    // Invalidation has already advanced the generation. Reconciliation names
    // the claim from the immediately preceding, invalidated generation.
    return evaluation.generation > 1 && claimMatches(
      { ...evaluation, generation: evaluation.generation - 1 },
      claim,
    );
  }
  return claimMatches(evaluation, claim);
}

function invalidateEvaluation(
  evaluation: DirectorEvaluationRecord,
  state: "paused" | "cancelled" | "failed",
): { evaluation: DirectorEvaluationRecord; effect: DirectorSupervisorEffect } {
  return {
    evaluation: { ...evaluation, state, generation: evaluation.generation + 1 },
    effect: { kind: "cancel_evaluation", evaluation },
  };
}

export function createDirectorSupervisorRecord(
  run: DirectorRun,
): DirectorSupervisorRecord {
  return { version: DIRECTOR_SUPERVISOR_VERSION, revision: 0, run };
}

/**
 * The ONE pure transition. It is total over the event union: every accepted
 * event either produces a validated record plus effects or a typed refusal;
 * there is no implicit "absence of refusal means admitted".
 */
const EVALUATION_COEXISTING_EVENTS: ReadonlySet<string> = new Set([
  "evaluation_admitted",
  "evaluation_preparation_failed",
  "evaluation_job_claimed",
  "evaluation_result_recorded",
  "evaluation_recovered",
  "evaluation_reconciled",
  "evaluation_failed",
  "run_paused",
  "run_phase_resumed",
  "run_resumed",
  "run_aborted",
  "run_finalized",
  "hold_set",
  "hold_cleared",
]);

export function reduceDirectorSupervisor(
  record: DirectorSupervisorRecord,
  event: DirectorSupervisorEvent,
): DirectorSupervisorTransition {
  // An evaluation is a sibling owner, not a Builder operation. While it owns
  // the run, no Planner/Orchestrator/decision/ledger mutation can slip in.
  if (
    directorEvaluationOwnsRun(record) &&
    !EVALUATION_COEXISTING_EVENTS.has(event.type)
  ) {
    return refusal(
      "evaluation_active",
      `evaluation ${record.evaluation?.batchId ?? "unknown"} still owns the run`,
    );
  }
  // Terminal success, incomplete and abort are absorbing for EVERY mutating
  // event. History is never rewritten in place; a new run is a new record.
  // A recoverable interruption is the one exception: an explicit operator
  // resume is a typed transition that lifts it without replaying side effects.
  if (
    terminalPhase(record.run.phase) &&
    event.type !== "run_resumed" &&
    // An explicit abort is the one event that may still finalize an
    // interrupted run: it clears the stranded operation/decision and keeps
    // the interruption hold truthful. It never resurrects the run.
    event.type !== "run_aborted"
  ) {
    return refusal(
      "run_terminal",
      `the run is ${record.run.phase}; no mutation is admitted on a terminal run`,
    );
  }
  switch (event.type) {
    case "plan_approved": {
      if (record.activeOperation) {
        return refusal(
          "operation_active",
          `operation ${record.activeOperation.key.operationId} is still active`,
        );
      }
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (row.status === "accepted" || row.status === "skipped") {
        return refusal(
          "milestone_closed",
          `milestone ${row.ref} is already ${row.status}`,
        );
      }
      const pending = record.pendingDecision;
      if (pending !== undefined) {
        if (event.decisionId !== pending.id) {
          return refusal(
            "decision_mismatch",
            `decision ${pending.id} is pending; ${String(event.decisionId)} cannot authorize this approval`,
          );
        }
        if (pending.kind !== "plan_assessment") {
          return refusal(
            "decision_mismatch",
            `approval requires a plan assessment, not ${pending.kind}`,
          );
        }
        const responses = pending.responses ?? [];
        if (responses.length > 0 && event.response === undefined) {
          return refusal(
            "response_required",
            `decision ${pending.id} requires one of: ${responses.join(", ")}`,
          );
        }
        if (
          event.response !== undefined &&
          !responses.includes(event.response)
        ) {
          return refusal(
            "invalid_response",
            `response ${event.response} is not one of the recorded responses for decision ${pending.id}`,
          );
        }
      }
      const approved = approveMilestone(record.run, event.ref);
      if (!approved.ok) return refusal("state", approved.reason);
      if (pending === undefined) {
        return changed({ ...record, run: approved.value });
      }
      const { pendingDecision: _pending, hold: _hold, ...base } = record;
      void _pending;
      void _hold;
      return changed({ ...base, run: approved.value });
    }
    case "provisional_attempt_released": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (row.currentAttemptId !== event.attemptId) {
        return refusal(
          "stale_attempt",
          `milestone ${row.ref} is bound to attempt ${row.currentAttemptId ?? "-"}`,
        );
      }
      return changed({
        ...record,
        run: releaseProvisionalAttempt(record.run, event.ref, {
          attemptId: event.attemptId,
          role: event.role,
          turnToken: event.turnToken,
        }),
      });
    }
    case "planner_turn_begun": {
      if (record.activeOperation) {
        return refusal(
          "operation_active",
          `operation ${record.activeOperation.key.operationId} is still active`,
        );
      }
      const begun = beginPlanner(record.run, event.ref, event.input);
      if (!begun.ok) return refusal("state", begun.reason);
      // Admitting a turn is live execution: a restored `interrupted` run must
      // not keep claiming it is stopped while a child owns the row. The
      // operator resume is the only way an interrupted record gets here.
      return changed({
        ...record,
        run: { ...begun.value, phase: "running", updatedAt: event.at },
      });
    }
    case "orchestrator_turn_begun": {
      if (record.activeOperation) {
        return refusal(
          "operation_active",
          `operation ${record.activeOperation.key.operationId} is still active`,
        );
      }
      const begun = beginOrchestrator(record.run, event.ref, event.input);
      if (!begun.ok) return refusal("state", begun.reason);
      return changed({
        ...record,
        run: { ...begun.value, phase: "running", updatedAt: event.at },
      });
    }
    case "roster_bound": {
      if (record.activeOperation || record.pendingDecision) {
        return refusal(
          "run_owned",
          "an operation or decision owns the run; the roster cannot be rebound",
        );
      }
      if (record.run.rows.length > 0) {
        return refusal(
          "roster_already_bound",
          "the run already has a milestone roster",
        );
      }
      if (event.run.runId !== record.run.runId) {
        return refusal("stale_run", "the roster belongs to another run");
      }
      if (event.run.rows.length === 0) {
        return refusal("empty_roster", "an approved roster is never empty");
      }
      if (event.roadmapArtifact.path !== record.run.roadmapPath) {
        return refusal(
          "artifact_mismatch",
          "the artifact path is not this run's approved roadmap",
        );
      }
      return changed({
        ...record,
        run: {
          ...event.run,
          roadmapArtifact: event.roadmapArtifact,
          updatedAt: event.at,
        },
      });
    }
    case "roadmap_revised": {
      if (event.run.runId !== record.run.runId) {
        return refusal("stale_run", "the roadmap revision belongs to another run");
      }
      const log = record.run.roadmapLog;
      if (!log) {
        return refusal(
          "no_roadmap_log",
          "the run has no approved roadmap log; a revision cannot be applied to it",
        );
      }
      const nextLog = event.run.roadmapLog;
      if (!nextLog) {
        return refusal(
          "invalid_revision",
          "the projected run dropped the roadmap log",
        );
      }
      const revisionAlreadyApplied = log.revisions.some(
        (revision) => revision.id === event.revisionId,
      );
      if (event.run.correctiveFinding !== undefined && !revisionAlreadyApplied) {
        const finding = parseCorrectiveFinding(event.run.correctiveFinding);
        if (!finding || canonicalProjectJson(finding) !== canonicalProjectJson(event.run.correctiveFinding)) {
          return refusal("invalid_finding", "the corrective finding is malformed");
        }
        if (record.evaluation && record.evaluation.state !== "closed") {
          return refusal("evaluation_owns_run", "a corrective revision requires a settled evaluation batch");
        }
        const previousSpecIds = new Set(log.specs.map((spec) => spec.id));
        const addedSpecs = nextLog.specs.filter((spec) => !previousSpecIds.has(spec.id));
        if (
          nextLog.specs.length !== log.specs.length + 1 || addedSpecs.length !== 1 ||
          event.run.rows.length !== record.run.rows.length + 1
        ) {
          return refusal("invalid_revision", "a corrective revision must add exactly one spec and one row");
        }
        for (const [index, row] of record.run.rows.entries()) {
          const nextRow = event.run.rows[index];
          if (!nextRow || canonicalProjectJson(nextRow) !== canonicalProjectJson(row)) {
            return refusal("invalid_revision", "a corrective revision rewrote a prior row");
          }
        }
        const addedRow = event.run.rows[event.run.rows.length - 1];
        if (
          !addedRow || addedRow.status !== "pending" ||
          addedRow.milestoneId !== addedSpecs[0]?.id ||
          event.run.evaluationAttempts !== (record.run.evaluationAttempts ?? 0) + 1
        ) {
          return refusal("invalid_revision", "the corrective row or failed-repair attempt is invalid");
        }
        const projectedEvaluation = event.run.projectEvaluation;
        const restoredEvaluation = projectedEvaluation
          ? restoreDirectorRunProjectEvaluation(
              projectedEvaluation,
              record.run.project?.productBrief !== undefined,
            )
          : undefined;
        if (!restoredEvaluation) {
          return refusal("invalid_evaluation", "a corrective revision requires its validated evaluation");
        }
        const projectedHistory = event.run.evaluationHistory ?? [];
        const previousEvaluation = record.run.projectEvaluation;
        const hasEvaluation = (entry: ProjectEvaluation | undefined): boolean =>
          entry !== undefined && projectedHistory.some((candidate) =>
            canonicalProjectJson(candidate) === canonicalProjectJson(entry)
          );
        if (!hasEvaluation(restoredEvaluation) ||
            (previousEvaluation !== undefined && !hasEvaluation(previousEvaluation))) {
          return refusal("invalid_revision", "the corrective revision did not preserve evaluation history");
        }
        const problemKey = correctiveProblemKey(finding);
        const attempt = event.run.correctiveHistory?.find((entry) =>
          entry.milestoneRef === addedRow.ref && entry.outcome === "attempted"
        );
        if (
          !attempt || attempt.problemKey !== problemKey ||
          attempt.fingerprint !== correctiveFingerprint(problemKey) ||
          attempt.eventIdempotencyKey !== correctiveEventIdempotencyKey(finding)
        ) {
          return refusal("invalid_revision", "the corrective finding attempt is not preserved exactly");
        }
        if (record.evaluation) {
          if (!directorEvaluationResultMatchesRun(record.run, record.evaluation, restoredEvaluation)) {
            return refusal("evaluation_stale", "the corrective revision does not match the settled evaluation fence");
          }
        } else if (!validateProductEvaluationForRun(record.run, restoredEvaluation).ok) {
          return refusal("evaluation_stale", "the corrective revision does not match the current run");
        }
      }
      // Replay: the revision is already applied. The same head is a no-op; a
      // different projection of an applied revision is a conflict.
      if (log.revisions.some((revision) => revision.id === event.revisionId)) {
        return nextLog.headDigest === log.headDigest
          ? unchanged(record)
          : refusal(
              "revision_conflict",
              `revision ${event.revisionId} was already applied with a different result`,
            );
      }
      // A safe boundary: no outstanding prompt or report may straddle a
      // revision. The caller reconciles the operation/decision first.
      if (record.activeOperation || record.pendingDecision) {
        return refusal(
          "run_owned",
          "an operation or decision owns the run; revise the roadmap at a safe boundary",
        );
      }
      // The projection must extend the CURRENT log by exactly this revision.
      if (nextLog.revisions.length !== log.revisions.length + 1) {
        return refusal(
          "obsolete_base",
          "the revision does not apply to the current roadmap head",
        );
      }
      const last = nextLog.revisions[nextLog.revisions.length - 1];
      if (last?.id !== event.revisionId || last.previousDigest !== log.headDigest) {
        return refusal(
          "obsolete_base",
          "the revision was authored against an obsolete roadmap base",
        );
      }
      // Past evidence is inspectable forever: an accepted or skipped outcome
      // is never rewritten by a revision.
      for (const row of record.run.rows) {
        if (row.status !== "accepted" && row.status !== "skipped") continue;
        const nextRow = event.run.rows.find(
          (candidate) => candidate.ref === row.ref,
        );
        if (
          nextRow === undefined ||
          canonicalProjectJson(nextRow) !== canonicalProjectJson(row)
        ) {
          return refusal(
            "accepted_row_rewritten",
            `milestone ${row.ref} (${row.status}) would be rewritten`,
          );
        }
      }
      const refs = new Set(event.run.rows.map((row) => row.ref));
      if (refs.size !== event.run.rows.length) {
        return refusal("invalid_revision", "the projection has duplicate row refs");
      }
      const ids = event.run.rows
        .map((row) => row.milestoneId)
        .filter((id): id is string => id !== undefined);
      if (new Set(ids).size !== ids.length) {
        return refusal("invalid_revision", "the projection has duplicate milestone ids");
      }
      return changed({
        ...record,
        run: { ...event.run, updatedAt: event.at },
      });
    }
    case "goal_revised": {
      const current = record.run.project;
      if (current === undefined) {
        return refusal(
          "no_project",
          "the run has no versioned goal record; a goal change cannot be applied",
        );
      }
      const goal = event.project.goal;
      // Replay: the same revision with the same digest is a no-op; a different
      // body at an existing revision is a conflict, never a rewrite.
      const existing = current.goalHistory.find(
        (entry) => entry.revision === goal.revision,
      );
      if (existing !== undefined) {
        return existing.digest === goal.digest
          ? unchanged(record)
          : refusal(
              "revision_conflict",
              `goal revision ${goal.revision} was already recorded with different content`,
            );
      }
      if (goal.revision !== current.goal.revision + 1) {
        return refusal(
          "revision_gap",
          `goal revision ${goal.revision} does not follow ${current.goal.revision}`,
        );
      }
      if (goal.previous !== current.goal.digest) {
        return refusal(
          "obsolete_base",
          "the goal revision does not link the current goal",
        );
      }
      // The chain is append-only: every prior revision is preserved exactly.
      if (
        event.project.goalHistory.length !==
          current.goalHistory.length + 1 ||
        current.goalHistory.some(
          (entry, index) =>
            canonicalProjectJson(event.project.goalHistory[index]) !==
            canonicalProjectJson(entry),
        )
      ) {
        return refusal(
          "revision_conflict",
          "the goal history is not the stored history plus one revision",
        );
      }
      return changed({
        ...record,
        run: {
          ...record.run,
          project: event.project,
          rows: event.fence
            ? record.run.rows.map((row) =>
                row.status === "accepted" || row.status === "skipped"
                  ? row
                  : {
                      ...row,
                      needsRevalidation: {
                        revisionId: goal.id,
                        at: event.at,
                      },
                    },
              )
            : record.run.rows,
          updatedAt: event.at,
        },
      });
    }
    case "reviewed_artifact_bound": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (row.reviewedPlanArtifact !== undefined) {
        if (
          row.reviewedPlanArtifact.sha256 === event.artifact.sha256 &&
          row.reviewedPlanArtifact.bodySha256 === event.artifact.bodySha256
        ) {
          return unchanged(record);
        }
        return refusal(
          "artifact_already_bound",
          `milestone ${row.ref} is already bound to a different reviewed artifact`,
        );
      }
      return changed({
        ...record,
        run: {
          ...record.run,
          rows: record.run.rows.map((candidate) =>
            candidate.ref === event.ref
              ? { ...candidate, reviewedPlanArtifact: event.artifact }
              : candidate,
          ),
          updatedAt: event.at,
        },
      });
    }
    case "custody_blocker_updated": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      const existing = row.custodyBlocker;
      const existingActive =
        existing !== undefined && existing.phase !== "released";
      // A different ACTIVE fence is never overwritten: only its exact owner
      // may move it, and a stale caller is refused instead of silently lost.
      if (existingActive) {
        if (
          event.expected === undefined ||
          existing.attemptId !== event.expected.attemptId ||
          existing.turnToken !== event.expected.turnToken ||
          existing.childSessionId !== event.expected.childSessionId ||
          existing.nodeId !== event.expected.nodeId
        ) {
          return refusal(
            "custody_owner_mismatch",
            `the custody fence of milestone ${event.ref} is owned by another attempt/turn/child`,
          );
        }
      } else if (event.expected !== undefined) {
        return refusal(
          "custody_owner_mismatch",
          `milestone ${event.ref} has no active custody fence to replace`,
        );
      }
      return changed({
        ...record,
        run: {
          ...record.run,
          rows: record.run.rows.map((candidate) =>
            candidate.ref === event.ref
              ? { ...candidate, custodyBlocker: event.blocker }
              : candidate,
          ),
          updatedAt: event.at,
        },
      });
    }
    case "custody_blocker_released": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      const blocker = row?.custodyBlocker;
      if (!row || !blocker) {
        return refusal(
          "no_custody_blocker",
          `milestone ${event.ref} has no custody blocker to release`,
        );
      }
      // Compare-and-set over the COMPLETE owner binding. A partial expectation
      // (notably `{}`) never matches: an omitted field is not a wildcard.
      if (
        blocker.attemptId !== event.expected.attemptId ||
        blocker.turnToken !== event.expected.turnToken ||
        blocker.childSessionId !== event.expected.childSessionId ||
        blocker.nodeId !== event.expected.nodeId
      ) {
        return refusal(
          "custody_owner_mismatch",
          `the custody blocker of milestone ${event.ref} is owned by another attempt/turn/child`,
        );
      }
      if (blocker.phase === "released") return unchanged(record);
      return changed({
        ...record,
        run: {
          ...record.run,
          rows: record.run.rows.map((candidate) =>
            candidate.ref === event.ref && candidate.custodyBlocker
              ? {
                  ...candidate,
                  custodyBlocker: {
                    ...candidate.custodyBlocker,
                    phase: "released" as const,
                    reason: (
                      event.reason ?? candidate.custodyBlocker.reason
                    ).slice(0, 500),
                    ...(event.confirmedBy === undefined
                      ? {}
                      : { confirmedBy: event.confirmedBy.slice(0, 200) }),
                  },
                }
              : candidate,
          ),
          updatedAt: event.at,
        },
      });
    }
    case "re_review_round_charged": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      return changed({
        ...record,
        run: chargeReReviewRound(record.run, event.ref),
      });
    }
    case "plan_re_review_readmitted": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (row.status === "accepted" || row.status === "skipped") {
        return refusal(
          "milestone_closed",
          `milestone ${row.ref} is already ${row.status}`,
        );
      }
      const pending = record.pendingDecision;
      if (pending !== undefined) {
        if (event.decisionId !== pending.id) {
          return refusal(
            "decision_mismatch",
            `decision ${pending.id} is pending; ${String(event.decisionId)} cannot authorize re-review`,
          );
        }
        if (pending.ref !== event.ref) {
          return refusal(
            "decision_mismatch",
            `decision ${pending.id} belongs to milestone ${pending.ref}, not ${event.ref}`,
          );
        }
        if (
          pending.kind !== "plan_assessment" &&
          pending.kind !== "review_failure"
        ) {
          return refusal(
            "decision_mismatch",
            `re-review requires a plan or review-failure assessment, not ${pending.kind}`,
          );
        }
        const responses = pending.responses ?? [];
        if (
          responses.length > 0 &&
          (event.response === undefined || !responses.includes(event.response))
        ) {
          return refusal(
            "invalid_response",
            `response ${String(event.response)} is not one of: ${responses.join(", ")}`,
          );
        }
        if (
          event.decisionActor !== "model" &&
          event.decisionActor !== "operator"
        ) {
          return refusal(
            "actor_not_authorized",
            "a re-review response requires the model or operator actor",
          );
        }
      }
      const readmitted = readmitForReview(record.run, event.ref);
      if (!readmitted.ok) return refusal("state", readmitted.reason);
      const { pendingDecision: _pending, ...withoutDecision } = record;
      void _pending;
      const holdOwned =
        pending !== undefined &&
        (record.hold?.kind === "model_decision" ||
          record.hold?.kind === "human_gate") &&
        record.hold.decisionId === pending.id;
      const base = holdOwned
        ? (() => {
            const { hold: _hold, ...rest } = withoutDecision;
            void _hold;
            return rest;
          })()
        : withoutDecision;
      return changed({ ...base, run: readmitted.value });
    }
    case "attempt_reset": {
      // The pending semantic decision is consumed ATOMICALLY with the reset:
      // a retry response is the decision's answer, so a failed row must never
      // be reset while its result_assessment (and model_decision hold) stays
      // pending forever. A stale or unauthorized response is refused before
      // any mutation, leaving the decision untouched.
      const pending = record.pendingDecision;
      if (pending !== undefined) {
        const retryableKinds = new Set([
          "result_assessment",
          "review_failure",
          "ambiguous_failure",
        ]);
        if (event.decisionId !== pending.id) {
          return refusal(
            "decision_mismatch",
            `decision ${pending.id} is pending; ${String(event.decisionId)} cannot authorize this retry`,
          );
        }
        if (pending.ref !== event.ref) {
          return refusal(
            "decision_mismatch",
            `decision ${pending.id} belongs to milestone ${pending.ref}, not ${event.ref}`,
          );
        }
        if (!retryableKinds.has(pending.kind)) {
          return refusal(
            "decision_mismatch",
            `a retry requires an assessment decision, not ${pending.kind}`,
          );
        }
        if (
          event.decisionActor !== "model" &&
          event.decisionActor !== "operator"
        ) {
          return refusal(
            "actor_not_authorized",
            "a retry response requires the model or operator actor",
          );
        }
        const responses = pending.responses ?? [];
        if (
          event.response === undefined ||
          event.response !== "retry" ||
          (responses.length > 0 && !responses.includes(event.response))
        ) {
          return refusal(
            "invalid_response",
            `response ${String(event.response)} is not one of the recorded responses for decision ${pending.id}`,
          );
        }
      } else if (event.decisionId !== undefined) {
        return refusal(
          "stale_decision",
          `decision ${String(event.decisionId)} is no longer pending`,
        );
      }
      const retried = retryDirectorRow(record.run, event.ref, {
        role: event.role,
        preservePlan: event.preservePlan,
      });
      if (!retried.ok) return refusal("state", retried.reason);
      // A retry ends whatever operation the dead child left behind, and the
      // exact decision (with the hold it owns) leaves in the same transition.
      const {
        activeOperation: _operation,
        pendingDecision: _pending,
        hold: _hold,
        ...withoutOperation
      } = record;
      void _operation;
      void _pending;
      void _hold;
      const holdOwnedByPending =
        pending !== undefined &&
        (record.hold?.kind === "model_decision" ||
          record.hold?.kind === "human_gate") &&
        record.hold.decisionId === pending.id;
      const base =
        pending !== undefined && !holdOwnedByPending
          ? {
              ...withoutOperation,
              ...(record.hold === undefined ? {} : { hold: record.hold }),
            }
          : withoutOperation;
      const run: DirectorRun = {
        ...retried.value,
        rows: retried.value.rows.map((candidate) =>
          candidate.ref === event.ref
            ? {
                ...candidate,
                ...(event.previousPlan === undefined
                  ? {}
                  : { previousPlan: event.previousPlan }),
                ...(event.notes === undefined
                  ? {}
                  : { notes: event.notes }),
                ...(event.recoveryBrief === undefined
                  ? {}
                  : {
                      recoveryBrief: event.recoveryBrief,
                      ...(event.recoveryBriefTarget ? { recoveryBriefTarget: event.recoveryBriefTarget } : {}),
                      ...(event.recoveryBriefAttemptId ? { recoveryBriefAttemptId: event.recoveryBriefAttemptId } : {}),
                      ...(event.recoveryBriefPlanHash ? { recoveryBriefPlanHash: event.recoveryBriefPlanHash } : {}),
                    }),
              }
            : candidate,
        ),
        updatedAt: event.at,
      };
      return changed({ ...base, run });
    }
    case "attempt_outcome_recorded": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (
        !row.attempts.some((attempt) => attempt.attemptId === event.attemptId)
      ) {
        return refusal(
          "stale_attempt",
          `attempt ${event.attemptId} does not belong to milestone ${event.ref}`,
        );
      }
      return changed({
        ...record,
        run: recordAttemptOutcome(record.run, event.ref, {
          attemptId: event.attemptId,
          outcome: event.outcome,
          at: event.at,
        }),
      });
    }
    case "repo_baseline_recorded": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      return changed({
        ...record,
        run: {
          ...record.run,
          rows: record.run.rows.map((candidate) =>
            candidate.ref === event.ref
              ? { ...candidate, repoBaselines: [event.baseline] }
              : candidate,
          ),
          updatedAt: event.at,
        },
      });
    }
    case "attempt_identity_recorded": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (row.currentAttemptId !== event.attemptId) {
        return refusal(
          "stale_attempt",
          `milestone ${row.ref} is bound to attempt ${row.currentAttemptId ?? "-"}, not ${event.attemptId}`,
        );
      }
      return changed({
        ...record,
        run: recordAttemptIdentity(record.run, event.ref, {
          attemptId: event.attemptId,
          ...(event.sessionId === undefined
            ? {}
            : { sessionId: event.sessionId }),
          ...(event.sessionFile === undefined
            ? {}
            : { sessionFile: event.sessionFile }),
          ...(event.nodeId === undefined ? {} : { nodeId: event.nodeId }),
          ...(event.model === undefined ? {} : { model: event.model }),
        }),
      });
    }
    case "milestone_paused": {
      const active = record.activeOperation;
      if (active && active.key.milestoneRef !== event.ref) {
        return refusal(
          "operation_active",
          `operation ${active.key.operationId} owns another milestone`,
        );
      }
      // A failed turn ends its own operation in the same transition.
      const base =
        active === undefined
          ? record
          : (() => {
              const { activeOperation: _operation, ...rest } = record;
              void _operation;
              return rest;
            })();
      const failed = failMilestone(
        base.run,
        event.ref,
        event.reason,
        event.report,
      );
      if (!failed.ok) return refusal("state", failed.reason);
      const recorded = recordAttemptOutcome(failed.value, event.ref, {
        attemptId: event.attemptId,
        outcome: "failed",
      });
      const paused = pauseMilestone(recorded, event.ref, {
        source: "failure",
        kind: event.failureKind,
        reason: event.reason,
        attemptId: event.attemptId,
        ...(event.turnToken === undefined
          ? {}
          : { turnToken: event.turnToken }),
        ...(event.sessionId === undefined
          ? {}
          : { sessionId: event.sessionId }),
        ...(event.sessionFile === undefined
          ? {}
          : { sessionFile: event.sessionFile }),
        ...(event.nodeId === undefined ? {} : { nodeId: event.nodeId }),
        at: event.at,
      });
      if (!paused.ok) return refusal("state", paused.reason);
      return changed({ ...base, run: paused.value });
    }
    case "native_receipt_recorded": {
      let base = record.run;
      if (event.report !== undefined) {
        const ended = runEnded(base, event.ref, event.report);
        if (!ended.ok) return refusal("state", ended.reason);
        base = ended.value;
      }
      const row = base.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (row.status === "accepted" || row.status === "skipped") {
        return refusal(
          "milestone_closed",
          `milestone ${row.ref} is already ${row.status}`,
        );
      }
      const patched: DirectorRun = {
        ...base,
        rows: base.rows.map((candidate) =>
          candidate.ref === event.ref
            ? {
                ...candidate,
                waitingFor: undefined,
                nativeReceipt: event.receipt,
                ...(event.cursor === undefined
                  ? {}
                  : { settlementCursor: event.cursor }),
                ...(event.consumedTurnToken === undefined
                  ? {}
                  : { consumedTurnToken: event.consumedTurnToken }),
              }
            : candidate,
        ),
        updatedAt: event.at,
      };
      const run =
        event.attemptId === undefined
          ? patched
          : recordAttemptOutcome(patched, event.ref, {
              attemptId: event.attemptId,
              outcome: "reported",
            });
      return changed({ ...record, run });
    }
    case "predecessor_report_reconciled": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (row.status === "accepted" || row.status === "skipped") {
        return refusal(
          "milestone_closed",
          `milestone ${row.ref} is already ${row.status}`,
        );
      }
      if (
        row.currentAttemptId !== undefined &&
        row.currentAttemptId !== event.attemptId
      ) {
        return refusal(
          "stale_attempt",
          `the row is bound to ${row.currentAttemptId}, not ${event.attemptId}`,
        );
      }
      const {
        pause: _pause,
        waitingFor: _waiting,
        waitingSince: _waitingSince,
        endedAt: _ended,
        ...rowRest
      } = row;
      void _pause;
      void _waiting;
      void _waitingSince;
      void _ended;
      const patched: DirectorRun = {
        ...record.run,
        // The recovered proof resolves the failure pause for this row.
        phase: record.run.phase === "paused" ? "running" : record.run.phase,
        rows: record.run.rows.map((candidate) =>
          candidate.ref === event.ref
            ? {
                ...rowRest,
                status: "orchestrator" as const,
                lastReport: event.report,
                nativeReceipt: event.receipt,
                nativeOrchestratorRunId: event.nativeRunId,
                currentAttemptId: event.attemptId,
                currentTurnToken: event.turnToken,
                consumedTurnToken: event.turnToken,
                ...(event.cursor === undefined
                  ? {}
                  : { settlementCursor: event.cursor }),
              }
            : candidate,
        ),
        updatedAt: event.at,
      };
      const run = recordAttemptOutcome(patched, event.ref, {
        attemptId: event.attemptId,
        outcome: "reported",
      });
      const hold =
        record.hold?.kind === "recoverable_failure" &&
        record.hold.ref === event.ref
          ? undefined
          : record.hold;
      return changed({ ...record, run, hold });
    }
    case "predecessor_failure_reconciled": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (row.status === "accepted" || row.status === "skipped") {
        return refusal(
          "milestone_closed",
          `milestone ${row.ref} is already ${row.status}`,
        );
      }
      if (
        row.currentAttemptId !== undefined &&
        row.currentAttemptId !== event.attemptId
      ) {
        return refusal(
          "stale_attempt",
          `the row is bound to ${row.currentAttemptId}, not ${event.attemptId}`,
        );
      }
      const run: DirectorRun = {
        ...record.run,
        phase: record.run.phase === "paused" ? "running" : record.run.phase,
        rows: record.run.rows.map((candidate) => {
          if (candidate.ref !== event.ref) return candidate;
          const {
            pause: _pause,
            waitingFor: _waiting,
            waitingSince: _waitingSince,
            endedAt: _ended,
            ...rest
          } = candidate;
          void _pause;
          void _waiting;
          void _waitingSince;
          void _ended;
          return {
            ...rest,
            status: "failed" as const,
            notes: event.reason,
            lastReport: event.report,
            lastFailure: {
              kind: "predecessor_failed",
              reason: event.reason.slice(0, 500),
              at: event.at,
            },
            attempts: rest.attempts.map((entry) =>
              entry.attemptId === event.attemptId
                ? { ...entry, outcome: "failed" as const, at: event.at }
                : entry,
            ),
            consumedTurnToken: event.turnToken,
            ...(event.cursor === undefined
              ? {}
              : { settlementCursor: event.cursor }),
          };
        }),
        updatedAt: event.at,
      };
      const hold =
        record.hold?.kind === "recoverable_failure" &&
        record.hold.ref === event.ref
          ? undefined
          : record.hold;
      return changed({ ...record, run, hold });
    }
    case "waiting_observed": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      const currentAttempt =
        event.attemptId === undefined
          ? undefined
          : row.attempts.find(
              (attempt) => attempt.attemptId === event.attemptId,
            );
      const latestAttemptId =
        row.currentAttemptId ?? row.attempts.at(-1)?.attemptId;
      if (
        event.attemptId !== undefined &&
        latestAttemptId !== undefined &&
        event.attemptId !== latestAttemptId
      ) {
        return refusal(
          "stale_attempt",
          `waiting observation for attempt ${event.attemptId} is superseded by ${latestAttemptId}`,
        );
      }
      if (
        event.nativeRunId !== undefined &&
        row.nativeOrchestratorRunId !== undefined &&
        event.nativeRunId !== row.nativeOrchestratorRunId
      ) {
        return refusal(
          "stale_native_run",
          `waiting observation for native run ${event.nativeRunId} cannot overwrite ${row.nativeOrchestratorRunId}`,
        );
      }
      const sameWait =
        row.waitingFor === event.waitingFor &&
        row.waitingSince === event.waitingSince &&
        (event.nativeRunId === undefined ||
          row.nativeOrchestratorRunId === event.nativeRunId) &&
        (event.attemptId === undefined ||
          currentAttempt?.outcome === "waiting");
      if (sameWait) return unchanged(record);
      const patched: DirectorRun = {
        ...record.run,
        rows: record.run.rows.map((candidate) =>
          candidate.ref === event.ref
            ? {
                ...candidate,
                waitingFor: event.waitingFor,
              waitingSince: event.waitingSince,
                ...(event.nativeRunId === undefined
                  ? {}
                  : { nativeOrchestratorRunId: event.nativeRunId }),
              }
            : candidate,
        ),
        updatedAt: event.at,
      };
      const run =
        event.attemptId === undefined
          ? patched
          : recordAttemptOutcome(patched, event.ref, {
              attemptId: event.attemptId,
              outcome: "waiting",
            });
      return changed({ ...record, run });
    }
    case "milestone_failed": {
      const active = record.activeOperation;
      if (active && active.key.milestoneRef !== event.ref) {
        return refusal(
          "operation_active",
          `operation ${active.key.operationId} owns another milestone`,
        );
      }
      // A failed turn ends its own operation in the same transition.
      const base =
        active === undefined
          ? record
          : (() => {
              const { activeOperation: _operation, ...rest } = record;
              void _operation;
              return rest;
            })();
      const failed = failMilestone(
        base.run,
        event.ref,
        event.reason,
        event.report,
        {
          ...(event.attemptId === undefined
            ? {}
            : { attemptId: event.attemptId }),
          ...(event.turnToken === undefined ? {} : { turnToken: event.turnToken }),
          ...(event.cursor === undefined ? {} : { cursor: event.cursor }),
        },
      );
      if (!failed.ok) return refusal("state", failed.reason);
      const run =
        event.attemptId === undefined
          ? failed.value
          : recordAttemptOutcome(failed.value, event.ref, {
              attemptId: event.attemptId,
              outcome: "failed",
            });
      return changed({ ...base, run });
    }
    case "output_limit_recovery_reserved": {
      const row = record.run.rows.find((candidate) => candidate.ref === event.ref);
      if (!row) return refusal("unknown_milestone", `milestone ${event.ref} does not exist`);
      if (
        (row.currentAttemptId !== undefined && row.currentAttemptId !== event.attemptId) ||
        (row.outputLimitRecovery?.attemptId === event.attemptId)
      ) {
        return refusal(
          "output_limit_recovery_exhausted",
          `milestone ${event.ref} already used its one bounded output-limit recovery for this attempt`,
        );
      }
      const run: DirectorRun = {
        ...record.run,
        rows: record.run.rows.map((candidate) =>
          candidate.ref === event.ref
            ? {
                ...candidate,
                outputLimitRecovery: {
                  attemptId: event.attemptId,
                  turnToken: event.turnToken,
                  at: event.at,
                },
              }
            : candidate,
        ),
        updatedAt: event.at,
      };
      return changed({ ...record, run });
    }
    case "predecessor_plan_reconciled": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (row.status === "accepted" || row.status === "skipped") {
        return refusal(
          "milestone_closed",
          `milestone ${row.ref} is already ${row.status}`,
        );
      }
      if (
        row.currentAttemptId !== undefined &&
        row.currentAttemptId !== event.attemptId
      ) {
        return refusal(
          "stale_attempt",
          `the row is bound to ${row.currentAttemptId}, not ${event.attemptId}`,
        );
      }
      const {
        pause: _pause,
        waitingFor: _waiting,
        waitingSince: _waitingSince,
        endedAt: _ended,
        ...rowRest
      } = row;
      void _pause;
      void _waiting;
      void _waitingSince;
      void _ended;
      const prepared: DirectorRun = {
        ...record.run,
        rows: record.run.rows.map((candidate) =>
          candidate.ref === event.ref
            ? { ...rowRest, status: "planner" as const }
            : candidate,
        ),
      };
      const delivered = planDelivered(prepared, event.ref, event.input);
      if (!delivered.ok) return refusal("state", delivered.reason);
      const patched: DirectorRun = {
        ...delivered.value,
        rows: delivered.value.rows.map((candidate) =>
          candidate.ref === event.ref
            ? {
                ...candidate,
                currentAttemptId: event.attemptId,
                currentTurnToken: event.turnToken,
                consumedTurnToken: event.turnToken,
                ...(event.cursor === undefined
                  ? {}
                  : { settlementCursor: event.cursor }),
              }
            : candidate,
        ),
        updatedAt: event.at,
      };
      const run = recordAttemptOutcome(patched, event.ref, {
        attemptId: event.attemptId,
        outcome: "reported",
      });
      return changed({ ...record, run });
    }
    case "plan_delivered": {
      const delivered = planDelivered(record.run, event.ref, event.input);
      if (!delivered.ok) return refusal("state", delivered.reason);
      const patched: DirectorRun = {
        ...delivered.value,
        rows: delivered.value.rows.map((candidate) =>
          candidate.ref === event.ref
            ? {
                ...candidate,
                waitingFor: undefined,
                ...(event.cursor === undefined
                  ? {}
                  : { settlementCursor: event.cursor }),
                ...(event.consumedTurnToken === undefined
                  ? {}
                  : { consumedTurnToken: event.consumedTurnToken }),
              }
            : candidate,
        ),
        updatedAt: event.at,
      };
      const run =
        event.attemptId === undefined
          ? patched
          : recordAttemptOutcome(patched, event.ref, {
              attemptId: event.attemptId,
              outcome: "reported",
            });
      return changed({ ...record, run });
    }
    case "settlement_cursor_recorded": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      const cursor = event.cursor ?? row.settlementCursor;
      const consumed = event.consumedTurnToken ?? row.consumedTurnToken;
      if (
        cursor === row.settlementCursor &&
        consumed === row.consumedTurnToken
      ) {
        return unchanged(record);
      }
      return changed({
        ...record,
        run: {
          ...record.run,
          rows: record.run.rows.map((candidate) =>
            candidate.ref === event.ref
              ? {
                  ...candidate,
                  ...(cursor === undefined
                    ? {}
                    : { settlementCursor: cursor }),
                  ...(consumed === undefined
                    ? {}
                    : { consumedTurnToken: consumed }),
                }
              : candidate,
          ),
          updatedAt: event.at,
        },
      });
    }
    case "question_opened": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (row.status === "accepted" || row.status === "skipped") {
        return refusal(
          "milestone_closed",
          `milestone ${row.ref} is already ${row.status}`,
        );
      }
      const operation = record.activeOperation;
      if (operation && operation.key.milestoneRef !== event.ref) {
        return refusal(
          "operation_active",
          `operation ${operation.key.operationId} owns another milestone`,
        );
      }
      if (record.pendingDecision) {
        return refusal(
          "decision_pending",
          `decision ${record.pendingDecision.id} is still pending`,
        );
      }
      // Opening the question ends the operation that produced it: the next
      // host step is the semantic question decision, not a second settlement.
      const { activeOperation: _operation, ...rest } = record;
      void _operation;
      return changed({
        ...rest,
        run: {
          ...record.run,
          rows: record.run.rows.map((candidate) =>
            candidate.ref === event.ref
              ? {
                  ...candidate,
                  status: "planner" as const,
                  questions: candidate.questions + 1,
                  openQuestion: event.question,
                  waitingFor: undefined,
                  ...(event.cursor === undefined
                    ? {}
                    : { settlementCursor: event.cursor }),
                }
              : candidate,
          ),
          currentRef: event.ref,
          phase: "running" as const,
          updatedAt: event.at,
        },
      });
    }
    case "milestone_pause_recorded": {
      const active = record.activeOperation;
      if (active && active.key.milestoneRef !== event.ref) {
        return refusal(
          "operation_active",
          `operation ${active.key.operationId} owns another milestone`,
        );
      }
      // A pause is not a failure: the row keeps its status and no attempt
      // outcome is invented. The operation this pause interrupts is ended.
      const base =
        active === undefined
          ? record
          : (() => {
              const { activeOperation: _operation, ...rest } = record;
              void _operation;
              return rest;
            })();
      const paused = pauseMilestone(base.run, event.ref, {
        source: "failure",
        kind: event.failureKind,
        reason: event.reason,
        attemptId: event.attemptId,
        ...(event.turnToken === undefined
          ? {}
          : { turnToken: event.turnToken }),
        ...(event.sessionId === undefined
          ? {}
          : { sessionId: event.sessionId }),
        ...(event.sessionFile === undefined
          ? {}
          : { sessionFile: event.sessionFile }),
        ...(event.nodeId === undefined ? {} : { nodeId: event.nodeId }),
        at: event.at,
      });
      if (!paused.ok) return refusal("state", paused.reason);
      return changed({ ...base, run: paused.value });
    }
    case "run_interruption_recorded": {
      if (record.run.phase !== "running" && record.run.phase !== "paused") {
        return refusal(
          "not_live",
          "the run is not live; there is nothing to interrupt",
        );
      }
      // Never clear the operation, the pending decision or custody: resume
      // reconciles them, and an interruption is not an abort. No hold is set:
      // an active operation may not coexist with a hold (restore invariant),
      // and the interrupted PHASE already marks the run as recoverable.
      return changed({
        ...record,
        run: interruptRun(record.run),
      });
    }
    case "plan_feedback_applied": {
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (row.status === "accepted" || row.status === "skipped") {
        return refusal(
          "milestone_closed",
          `milestone ${row.ref} is already ${row.status}`,
        );
      }
      const pending = record.pendingDecision;
      if (pending !== undefined) {
        if (event.decisionId !== pending.id) {
          return refusal(
            "decision_mismatch",
            `decision ${pending.id} is pending; ${String(event.decisionId)} cannot authorize feedback`,
          );
        }
        if (pending.kind !== "plan_assessment") {
          return refusal(
            "decision_mismatch",
            `feedback requires a plan assessment, not ${pending.kind}`,
          );
        }
        const responses = pending.responses ?? [];
        if (
          responses.length > 0 &&
          (event.response === undefined || !responses.includes(event.response))
        ) {
          return refusal(
            "invalid_response",
            `response ${String(event.response)} is not one of: ${responses.join(", ")}`,
          );
        }
      }
      // The decision is consumed in the SAME transition as the reset.
      const { pendingDecision: _decision, ...withoutDecision } = record;
      void _decision;
      const holdOwned =
        pending !== undefined &&
        (record.hold?.kind === "model_decision" ||
          record.hold?.kind === "human_gate") &&
        record.hold.decisionId === pending.id;
      const base = holdOwned
        ? (() => {
            const { hold: _hold, ...rest } = withoutDecision;
            void _hold;
            return rest;
          })()
        : withoutDecision;
      return changed({
        ...base,
        run: {
          ...base.run,
          rows: base.run.rows.map((candidate) =>
            candidate.ref === event.ref
              ? {
                  ...candidate,
                  status: "planner" as const,
                  feedbackRounds: candidate.feedbackRounds + 1,
                  planPath: undefined,
                  planHash: undefined,
                  planHashBody: undefined,
                  reviewVerdict: undefined,
                  reviewedPlanArtifact: undefined,
                  review: undefined,
                  lastReport: undefined,
                  waitingFor: undefined,
                  ...(event.consumedTurnToken === undefined
                    ? {}
                    : { consumedTurnToken: event.consumedTurnToken }),
                }
              : candidate,
          ),
          updatedAt: event.at,
        },
      });
    }
    case "run_resumed": {
      if (event.authorizedBy !== "operator" || event.reason.trim().length === 0) {
        return refusal(
          "actor_not_authorized",
          "lifting an interruption requires an explicit operator reason",
        );
      }
      // An abort is a terminal decision: resume is for a recoverable
      // interruption (a reload), never for bringing an aborted run back.
      if (record.hold?.kind === "interrupted" && record.hold.aborted === true) {
        return refusal(
          "run_aborted",
          "the run was aborted; start a separately authorized new run instead of resuming it",
        );
      }
      const interruptedPhase = record.run.phase === "interrupted";
      const interruptedHold = record.hold?.kind === "interrupted";
      if (!interruptedPhase && !interruptedHold) {
        return refusal(
          "not_interrupted",
          "the run is not interrupted; there is nothing to resume",
        );
      }
      const { hold: _hold, ...withoutHold } = record;
      void _hold;
      return changed(
        {
          ...(interruptedHold ? withoutHold : record),
          run: { ...record.run, phase: "running", updatedAt: event.at },
        },
        [
          ...(record.pendingDecision === undefined
            ? []
            : [
                {
                  kind: "deliver_decision" as const,
                  decisionId: record.pendingDecision.id,
                },
              ]),
        ],
      );
    }
    case "run_paused": {
      const transition = directorCommandTransition(record.run, "pause", event.at);
      if (!transition.ok) return refusal("state", transition.reason);
      const invalidated =
        directorEvaluationOwnsRun(record) && record.evaluation
          ? invalidateEvaluation(record.evaluation, "paused")
          : undefined;
      if (transition.value === record.run && !invalidated) return unchanged(record);
      return changed(
        {
          ...record,
          ...(invalidated ? { evaluation: invalidated.evaluation } : {}),
          run: transition.value,
        },
        invalidated ? [invalidated.effect] : [],
      );
    }
    case "run_phase_resumed": {
      const transition = directorCommandTransition(
        record.run,
        "resume-phase",
        event.at,
      );
      if (!transition.ok) return refusal("state", transition.reason);
      if (transition.value === record.run) return unchanged(record);
      return changed({ ...record, run: transition.value });
    }
    case "run_replaced": {
      if (record.activeOperation) {
        return refusal(
          "operation_active",
          "an active operation owns this run; it must settle before replacement",
        );
      }
      if (record.pendingDecision) {
        return refusal(
          "decision_pending",
          "a pending decision must be consumed or cancelled before replacement",
        );
      }
      if (event.run.runId === record.run.runId) {
        if (event.run === record.run) return unchanged(record);
        return refusal(
          "same_run",
          "the same run is already bound; use a typed transition, not a snapshot replacement",
        );
      }
      // A different roadmap/run is a fresh authorization, never a silent
      // replacement of work that already has evidence or progress.
      const hasProgress = record.run.rows.some(
        (row) =>
          row.status === "accepted" ||
          row.status === "skipped" ||
          (row.attempts?.length ?? 0) > 0,
      );
      if (hasProgress) {
        return refusal(
          "run_has_progress",
          "the bound run has attempts or closed rows; start a fresh authorized run instead",
        );
      }
      const { evaluation: _evaluation, ...withoutEvaluation } = record;
      void _evaluation;
      return changed({ ...withoutEvaluation, run: event.run });
    }
    case "operation_admitted": {
      if (record.hold) {
        return refusal(
          "held",
          `progression is held by ${record.hold.kind}`,
        );
      }
      if (record.activeOperation) {
        if (sameOperationKey(record.activeOperation.key, event.key)) {
          return unchanged(record);
        }
        return refusal(
          "operation_active",
          `operation ${record.activeOperation.key.operationId} is still active`,
        );
      }
      if (event.key.runId !== record.run.runId) {
        return refusal("stale_run", "the operation belongs to another run");
      }
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.key.milestoneRef,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.key.milestoneRef} does not exist`,
        );
      }
      if (
        row.currentAttemptId !== undefined &&
        row.currentAttemptId !== event.key.attemptId
      ) {
        return refusal(
          "stale_attempt",
          `milestone ${row.ref} is bound to attempt ${row.currentAttemptId}`,
        );
      }
      if (
        row.currentTurnToken !== undefined &&
        row.currentTurnToken !== event.key.turnToken
      ) {
        // A warm successor on the SAME attempt is admitted only after the
        // previous turn was explicitly consumed: the fence then moves to the
        // new turn instead of refusing it as stale. Any other mismatch is
        // still a stale turn.
        const warmSuccessor =
          row.currentAttemptId === event.key.attemptId &&
          row.consumedTurnToken !== undefined &&
          row.consumedTurnToken === row.currentTurnToken;
        if (!warmSuccessor) {
          return refusal(
            "stale_turn",
            `milestone ${row.ref} is bound to turn ${row.currentTurnToken}`,
          );
        }
      }
      if (row.status === "accepted" || row.status === "skipped") {
        return refusal(
          "milestone_closed",
          `milestone ${row.ref} is already ${row.status}`,
        );
      }
      return changed(
        {
          ...record,
          // The record owns the operation identity: the embedded ledger is
          // stamped from the exact admitted key, never by a second writer.
          run: {
            ...record.run,
            rows: record.run.rows.map((candidate) =>
              candidate.ref === row.ref
                ? {
                    ...candidate,
                    currentAttemptId: event.key.attemptId,
                    currentTurnToken: event.key.turnToken,
                    waitingFor: undefined,
                  }
                : candidate,
            ),
            updatedAt: event.at,
          },
          activeOperation: {
            key: event.key,
            stage: "admitted",
            admittedAt: event.at,
            updatedAt: event.at,
          },
        },
        [{ kind: "start_operation", operationId: event.key.operationId }],
      );
    }
    case "operation_advanced": {
      const operation = record.activeOperation;
      if (!operation || operation.key.operationId !== event.operationId) {
        return refusal("stale_operation", "no matching active operation");
      }
      const rank = { admitted: 0, prompted: 1, observed: 2 } as const;
      if (rank[event.stage] <= rank[operation.stage]) return unchanged(record);
      return changed({
        ...record,
        activeOperation: {
          ...operation,
          stage: event.stage,
          updatedAt: event.at,
        },
      });
    }
    case "operation_settled": {
      const operation = record.activeOperation;
      if (!operation) return unchanged(record);
      if (operation.key.operationId !== event.operationId) {
        return refusal("stale_operation", "no matching active operation");
      }
      const { activeOperation: _operation, ...rest } = record;
      void _operation;
      return changed(rest);
    }
    case "decision_recorded": {
      // One owner at a time: a decision may not be recorded while ANY
      // operation is active (admitted, prompted or observed), because the
      // restore validator refuses an operation coexisting with a decision.
      // A reachable record must always be restorable.
      if (record.activeOperation) {
        return refusal(
          "operation_active",
          `operation ${record.activeOperation.key.operationId} is still active`,
        );
      }
      const existing = record.pendingDecision;
      if (existing) {
        if (existing.id === event.decision.id) return unchanged(record);
        return refusal(
          "decision_pending",
          `decision ${existing.id} is still pending`,
        );
      }
      if (
        record.hold !== undefined &&
        record.hold.kind !== "model_decision" &&
        record.hold.kind !== "human_gate"
      ) {
        return refusal("held", `progression is held by ${record.hold.kind}`);
      }
      if (
        !record.run.rows.some((row) => row.ref === event.decision.ref)
      ) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.decision.ref} does not exist`,
        );
      }
      const responses = event.decision.responses ?? [];
      if (
        responses.length > 20 ||
        responses.some(
          (response) => typeof response !== "string" || response.length === 0,
        ) ||
        new Set(responses).size !== responses.length
      ) {
        return refusal(
          "invalid_responses",
          "the legal responses must be distinct, nonempty and bounded",
        );
      }
      const decision: DirectorPendingDecision = {
        ...event.decision,
        responses,
        delivery: { attempts: 0, state: "pending" },
      };
      return changed(
        {
          ...record,
          pendingDecision: decision,
          hold: {
            kind:
              decision.kind === "human_gate"
                ? "human_gate"
                : "model_decision",
            decisionId: decision.id,
          },
        },
        [{ kind: "deliver_decision", decisionId: decision.id }],
      );
    }
    case "decision_delivered": {
      const decision = record.pendingDecision;
      if (!decision || decision.id !== event.decisionId) {
        return refusal("stale_decision", "no matching pending decision");
      }
      if (decision.delivery.state === "exhausted") {
        return refusal(
          "delivery_exhausted",
          `decision ${decision.id} exhausted its bounded deliveries; an explicit rearm is required`,
        );
      }
      if (decision.delivery.lastAttemptId === event.attemptId) {
        return unchanged(record);
      }
      return changed({
        ...record,
        pendingDecision: {
          ...decision,
          delivery: {
            attempts: decision.delivery.attempts + 1,
            state: "sent",
            lastAttemptId: event.attemptId,
          },
        },
      });
    }
    case "decision_exhausted": {
      const decision = record.pendingDecision;
      if (!decision || decision.id !== event.decisionId) {
        return refusal("stale_decision", "no matching pending decision");
      }
      if (decision.delivery.state === "exhausted") return unchanged(record);
      return changed(
        {
          ...record,
          pendingDecision: {
            ...decision,
            delivery: { ...decision.delivery, state: "exhausted" },
          },
          hold: {
            kind: "recoverable_failure",
            failureKind: "decision_delivery_exhausted",
            reason: `decision ${decision.id} was not acted on after ${decision.delivery.attempts} bounded delivery attempt(s)`,
            ref: decision.ref,
            ...(decision.attemptId === undefined
              ? {}
              : { attemptId: decision.attemptId }),
          },
        },
        [{ kind: "wake_operator", reason: "decision_delivery_exhausted" }],
      );
    }
    case "decision_consumed": {
      const decision = record.pendingDecision;
      if (!decision) return unchanged(record);
      if (decision.id !== event.decisionId) {
        return refusal("stale_decision", "no matching pending decision");
      }
      if (decision.kind === "human_gate" && event.actor !== "operator") {
        return refusal(
          "actor_not_authorized",
          "a human gate is answered by the operator, not the model",
        );
      }
      if (decision.delivery.state === "consumed") return unchanged(record);
      const recordedResponses = decision.responses ?? [];
      if (
        event.response !== undefined &&
        !recordedResponses.includes(event.response)
      ) {
        return refusal(
          "invalid_response",
          `response ${event.response} is not one of the recorded responses for decision ${decision.id}`,
        );
      }
      if (
        recordedResponses.length > 0 &&
        event.response === undefined &&
        event.actor === "model"
      ) {
        return refusal(
          "response_required",
          `decision ${decision.id} requires one of: ${recordedResponses.join(", ")}`,
        );
      }
      const { pendingDecision: _decision, ...rest } = record;
      void _decision;
      // Only the hold OWNED by this exact decision is cleared. An independent
      // operator/scope hold survives, and a mismatched hold is never cleared.
      const ownedHold =
        rest.hold?.kind === "model_decision" ||
        rest.hold?.kind === "human_gate"
          ? rest.hold.decisionId === decision.id
          : false;
      const { hold: _hold, ...withoutHold } = rest;
      void _hold;
      const base = ownedHold ? withoutHold : rest;
      if (decision.kind !== "question") return changed(base);
      // Consuming a question decision closes that exact question on its row:
      // a stale open question must never be re-presented after the answer.
      return changed({
        ...base,
        run: {
          ...base.run,
          rows: base.run.rows.map((candidate) => {
            if (candidate.ref !== decision.ref) return candidate;
            const { openQuestion: _open, ...row } = candidate;
            void _open;
            return row;
          }),
          updatedAt: event.at,
        },
      });
    }
    case "decision_rearmed": {
      const decision = record.pendingDecision;
      if (!decision || decision.id !== event.decisionId) {
        return refusal("stale_decision", "no matching pending decision");
      }
      if (event.authorizedBy !== "operator" || event.reason.trim().length === 0) {
        return refusal(
          "actor_not_authorized",
          "rearming spent deliveries requires an explicit operator reason",
        );
      }
      if (decision.delivery.state !== "exhausted") {
        return refusal(
          "not_exhausted",
          "only an exhausted decision can be rearmed",
        );
      }
      return changed(
        {
          ...record,
          pendingDecision: {
            ...decision,
            delivery: {
              attempts: decision.delivery.attempts,
              state: "pending",
            },
          },
          hold: {
            kind:
              decision.kind === "human_gate" ? "human_gate" : "model_decision",
            decisionId: decision.id,
          },
        },
        // A rearm is only useful if it actually schedules one more delivery;
        // the spent budget history is preserved, never reset.
        [{ kind: "deliver_decision", decisionId: decision.id }],
      );
    }
    case "hold_set": {
      if (
        record.hold !== undefined &&
        record.hold.kind !== event.hold.kind &&
        record.hold.kind !== "model_decision" &&
        record.hold.kind !== "human_gate"
      ) {
        return refusal(
          "held",
          `progression is already held by ${record.hold.kind}`,
        );
      }
      if (directorEvaluationOwnsRun(record) && event.hold.kind !== "operator_pause") {
        return refusal(
          "evaluation_active",
          "only an operator pause may interrupt an active evaluation",
        );
      }
      const invalidated =
        directorEvaluationOwnsRun(record) &&
        record.evaluation &&
        event.hold.kind === "operator_pause"
          ? invalidateEvaluation(record.evaluation, "paused")
          : undefined;
      return changed(
        {
          ...record,
          ...(invalidated ? { evaluation: invalidated.evaluation } : {}),
          hold: event.hold,
        },
        invalidated ? [invalidated.effect] : [],
      );
    }
    case "hold_cleared": {
      if (!record.hold) return unchanged(record);
      if (record.hold.kind !== event.expected) {
        return refusal(
          "hold_mismatch",
          `the current hold is ${record.hold.kind}, not ${event.expected}`,
        );
      }
      if (record.pendingDecision) {
        return refusal(
          "decision_pending",
          "the hold owns a pending decision; consume it first",
        );
      }
      const { hold: _hold, ...rest } = record;
      void _hold;
      return changed(rest);
    }
    case "run_aborted": {
      // Abort is a terminal transition owned by the same record: open rows
      // become interrupted UNDONE, the operation and decision channel end,
      // and the hold records why. It is not a run replacement.
      const transition = directorCommandTransition(record.run, "abort");
      if (!transition.ok && record.run.phase !== "interrupted") {
        return refusal("state", transition.reason);
      }
      const invalidated =
        directorEvaluationOwnsRun(record) && record.evaluation
          ? invalidateEvaluation(record.evaluation, "cancelled")
          : undefined;
      const { activeOperation: _operation, pendingDecision: _decision, ...rest } =
        record;
      void _operation;
      void _decision;
      return changed(
        {
          ...rest,
          ...(invalidated ? { evaluation: invalidated.evaluation } : {}),
          run: transition.ok ? transition.value : record.run,
          hold: {
            kind: "interrupted",
            reason: event.reason.trim() || "aborted by the operator",
            aborted: true,
          },
        },
        invalidated ? [invalidated.effect] : [],
      );
    }
    case "evaluation_admitted": {
      const batch = event.batch;
      const requiredText = [
        batch.batchId,
        batch.runId,
        batch.ownerSession,
        batch.branchIdentity,
        batch.goalDigest,
        batch.roadmapDigest,
        batch.candidateDigest,
        batch.manifestDigest,
      ];
      if (
        requiredText.some(
          (entry) => typeof entry !== "string" || entry.trim().length === 0,
        ) ||
        !Number.isSafeInteger(batch.generation) ||
        batch.generation < 1 ||
        !Number.isSafeInteger(batch.remainingBudget) ||
        batch.remainingBudget < 0 ||
        (batch.deadline !== undefined &&
          (typeof batch.deadline !== "number" ||
            !Number.isFinite(batch.deadline) ||
            batch.deadline < 0))
      ) {
        return refusal("invalid_evaluation", "the evaluation admission identity is malformed");
      }
      if (!directorEvaluationIdentityMatchesRun(record.run, batch)) {
        return refusal(
          "evaluation_stale",
          "the evaluation admission does not match the current run, goal or reviewed manifests",
        );
      }
      if (record.activeOperation || record.pendingDecision || record.hold) {
        return refusal(
          "run_owned",
          "an operation, decision or hold must settle before evaluation admission",
        );
      }
      if (record.run.phase === "paused" || record.run.phase === "interrupted") {
        return refusal(
          "evaluation_state",
          "a paused or interrupted run cannot admit a new evaluation",
        );
      }
      const current = record.evaluation;
      if (current) {
        if (sameEvaluationAdmission(current, batch)) {
          if (
            current.state === "admitted" ||
            current.state === "running" ||
            current.state === "recovering" ||
            current.state === "closed"
          ) {
            return unchanged(record);
          }
          return refusal(
            "stale_evaluation",
            "a paused, cancelled or failed batch requires a fresh generation",
          );
        }
        if (directorEvaluationOwnsRun(record)) {
          return refusal(
            "evaluation_active",
            `evaluation ${current.batchId} is still active`,
          );
        }
        if (batch.generation <= current.generation) {
          return refusal(
            "stale_evaluation",
            "a replacement evaluation must advance the persisted generation",
          );
        }
      }
      if (batch.deadline !== undefined && event.at >= batch.deadline) {
        return refusal("evaluation_deadline", "the evaluation deadline has already passed");
      }
      const evaluation: DirectorEvaluationRecord = {
        version: DIRECTOR_EVALUATION_VERSION,
        ...batch,
        state: "admitted",
        cursor: "",
        attempt: 0,
        evidenceRefs: [],
      };
      return changed(
        { ...record, evaluation },
        [{ kind: "prepare_evaluation", evaluation }],
      );
    }
    case "evaluation_preparation_failed": {
      const current = record.evaluation;
      if (
        !current ||
        current.state !== "admitted" ||
        !sameDirectorEvaluationIdentity(current, event.identity) ||
        !directorEvaluationIdentityMatchesRun(record.run, current)
      ) {
        return refusal("stale_evaluation", "preparation failure does not match the admitted generation");
      }
      const invalidated = invalidateEvaluation(current, "failed");
      return changed(
        { ...record, evaluation: invalidated.evaluation },
        [
          invalidated.effect,
          { kind: "wake_operator", reason: `${event.kind}: ${event.reason}` },
        ],
      );
    }
    case "evaluation_job_claimed": {
      const current = record.evaluation;
      const claim = event.claim;
      if (
        !current ||
        typeof claim.jobId !== "string" ||
        claim.jobId.length === 0 ||
        typeof claim.cursor !== "string" ||
        claim.cursor.length === 0 ||
        !Number.isSafeInteger(claim.attempt) ||
        claim.attempt < 1 ||
        !sameDirectorEvaluationIdentity(current, claim) ||
        !directorEvaluationIdentityMatchesRun(record.run, current)
      ) {
        return refusal("stale_evaluation", "the claim does not match the durable evaluation identity");
      }
      if (
        claimMatches(current, claim) &&
        (current.state === "running" ||
          current.state === "recovering" ||
          current.state === "closed")
      ) {
        return unchanged(record);
      }
      if (current.state !== "admitted") {
        return refusal(
          "evaluation_state",
          `evaluation ${current.batchId} is ${current.state}, not admitted`,
        );
      }
      if (claim.attempt !== current.attempt + 1) {
        return refusal(
          "evaluation_attempt",
          "the job claim must debit exactly the next attempt",
        );
      }
      if (current.remainingBudget <= 0) {
        return refusal("evaluation_budget", "the evaluation reservation budget is exhausted");
      }
      if (current.deadline !== undefined && event.at >= current.deadline) {
        return refusal("evaluation_deadline", "the evaluation deadline has passed");
      }
      const claimed: DirectorEvaluationRecord = {
        ...current,
        state: "running",
        inFlightJobId: claim.jobId,
        attempt: claim.attempt,
        cursor: claim.cursor,
        remainingBudget: current.remainingBudget - 1,
        previousClaim: undefined,
      };
      return changed(
        { ...record, evaluation: claimed },
        [{ kind: "start_evaluation", evaluation: claimed }],
      );
    }
    case "evaluation_result_recorded": {
      const current = record.evaluation;
      const result = event.result;
      const evaluation = restoreDirectorRunProjectEvaluation(
        result.evaluation,
        record.run.project?.productBrief !== undefined,
      );
      if (
        !current ||
        !evaluation ||
        !validEvaluationEvidenceRefs(result.evidenceRefs) ||
        !claimMatches(current, result) ||
        !directorEvaluationIdentityMatchesRun(record.run, current)
      ) {
        return refusal(
          "stale_evaluation",
          "the result does not match the exact run/session/branch/generation/job/attempt/cursor",
        );
      }
      if (current.state === "closed") {
        const prior = record.run.projectEvaluation;
        const sameResult =
          prior !== undefined &&
          canonicalProjectJson(prior) === canonicalProjectJson(evaluation) &&
          canonicalProjectJson(current.evidenceRefs) ===
            canonicalProjectJson(result.evidenceRefs) &&
          (result.correctiveHistory === undefined ||
            canonicalProjectJson(
              (record.run.correctiveHistory ?? []).slice(0, result.correctiveHistory.length),
            ) === canonicalProjectJson(result.correctiveHistory));
        return sameResult
          ? unchanged(record)
          : refusal("evaluation_conflict", "a closed evaluation result cannot be rewritten");
      }
      if (current.state !== "running" && current.state !== "recovering") {
        return refusal(
          "stale_evaluation",
          `evaluation ${current.batchId} is ${current.state}; its callback is stale`,
        );
      }
      if (evaluation.state === "evaluating") {
        return refusal("evaluation_state", "an evaluating result is not terminal and cannot close the batch");
      }
      if (
        (current.deadline !== undefined && event.at >= current.deadline) ||
        !directorEvaluationResultMatchesRun(record.run, current, evaluation)
      ) {
        return refusal(
          "evaluation_stale",
          "the worker result is late or is not bound to the current candidate and reviewed run",
        );
      }
      const alreadyRecorded =
        record.run.projectEvaluation !== undefined &&
        canonicalProjectJson(record.run.projectEvaluation) ===
          canonicalProjectJson(evaluation);
      const history = alreadyRecorded
        ? record.run.evaluationHistory
        : [...(record.run.evaluationHistory ?? []), evaluation].slice(-20);
      const correctiveHistory = resolveCorrectiveEpisodes({
        history: record.run.correctiveHistory ?? result.correctiveHistory ?? [],
        rows: record.run.rows,
        evaluation,
        at: event.at,
      });
      const closed: DirectorEvaluationRecord = {
        ...current,
        state: "closed",
        cursor: result.cursor,
        evidenceRefs: [...result.evidenceRefs],
      };
      return changed(
        {
          ...record,
          evaluation: closed,
          run: {
            ...record.run,
            projectEvaluation: evaluation,
            ...(history === undefined ? {} : { evaluationHistory: history }),
            ...((record.run.correctiveHistory !== undefined ||
                event.result.correctiveHistory !== undefined || correctiveHistory.length > 0)
              ? { correctiveHistory }
              : {}),
            evaluationAttempts: record.run.project?.productBrief !== undefined || alreadyRecorded
              ? record.run.evaluationAttempts
              : (record.run.evaluationAttempts ?? 0) + 1,
            updatedAt: event.at,
          },
        },
        [
          {
            kind: "wake_operator",
            reason: `evaluation ${current.batchId} settled`,
          },
        ],
      );
    }
    case "evaluation_recovered": {
      const current = record.evaluation;
      if (
        !current ||
        !claimMatches(current, event.claim) ||
        !directorEvaluationIdentityMatchesRun(record.run, current)
      ) {
        return refusal("stale_evaluation", "recovery does not match the recorded job");
      }
      if (current.state === "recovering") return unchanged(record);
      if (current.state === "closed") {
        const recorded = record.run.projectEvaluation;
        return recorded && directorEvaluationResultMatchesRun(record.run, current, recorded)
          ? unchanged(record)
          : refusal("evaluation_conflict", "a closed evaluation cannot be recovered to a different result");
      }
      if (current.state !== "running") {
        return refusal("stale_evaluation", "recovery does not match the recorded job");
      }
      const recorded = record.run.projectEvaluation;
      if (recorded && directorEvaluationResultMatchesRun(record.run, current, recorded)) {
        const refs = current.evidenceRefs.length > 0
          ? current.evidenceRefs
          : [...new Set(recorded.evidence.flatMap((entry) => entry.evidence))].slice(0, 1_000);
        return changed(
          {
            ...record,
            evaluation: { ...current, state: "closed", evidenceRefs: refs },
          },
          [{ kind: "wake_operator", reason: `evaluation ${current.batchId} evidence recovered` }],
        );
      }
      return changed(
        { ...record, evaluation: { ...current, state: "recovering" } },
        [{ kind: "wake_operator", reason: `evaluation ${current.batchId} needs reconciliation` }],
      );
    }
    case "evaluation_reconciled": {
      const current = record.evaluation;
      if (
        current?.state === "admitted" &&
        event.retry &&
        current.previousClaim &&
        current.generation === event.claim.generation + 1 &&
        canonicalProjectJson(current.previousClaim) === canonicalProjectJson(event.claim)
      ) {
        return unchanged(record);
      }
      if (
        !current ||
        !reconciliationClaimMatches(current, event.claim) ||
        (current.state !== "recovering" &&
          current.state !== "failed" &&
          current.state !== "paused") ||
        (event.retry && (record.run.phase === "paused" || record.hold !== undefined))
      ) {
        return refusal(
          "stale_evaluation",
          "reconciliation does not match the recoverable evaluation job",
        );
      }
      if (!event.retry) {
        const invalidated = invalidateEvaluation(current, "failed");
        return changed(
          { ...record, evaluation: invalidated.evaluation },
          [invalidated.effect, { kind: "wake_operator", reason: event.reason }],
        );
      }
      const invalidated = current.state === "failed" || current.state === "paused";
      const admitted: DirectorEvaluationRecord = {
        ...current,
        state: "admitted",
        // Invalidation already advanced the generation. A retry uses that
        // fresh generation, but starts a new attempt/cursor/evidence sequence.
        generation: invalidated ? current.generation : current.generation + 1,
        inFlightJobId: undefined,
        attempt: 0,
        cursor: "",
        evidenceRefs: [],
        previousClaim: event.claim,
      };
      return changed(
        { ...record, evaluation: admitted },
        [{ kind: "prepare_evaluation", evaluation: admitted }],
      );
    }
    case "evaluation_failed": {
      const current = record.evaluation;
      if (
        !current ||
        (current.state !== "running" && current.state !== "recovering") ||
        !claimMatches(current, event.claim) ||
        !directorEvaluationIdentityMatchesRun(record.run, current)
      ) {
        return refusal("stale_evaluation", "failure does not match the active evaluation job");
      }
      const invalidated = invalidateEvaluation(
        current,
        event.kind === "cancelled" ? "cancelled" : "failed",
      );
      return changed(
        { ...record, evaluation: invalidated.evaluation },
        [
          invalidated.effect,
          { kind: "wake_operator", reason: `${event.kind}: ${event.reason}` },
        ],
      );
    }
    case "run_finalized": {
      if (record.activeOperation) {
        return refusal(
          "operation_active",
          "the operation must settle before the run can be finalized",
        );
      }
      if (record.pendingDecision) {
        return refusal(
          "decision_pending",
          "the pending decision must be consumed before the run can be finalized",
        );
      }
      const evaluation = record.evaluation;
      if (evaluation && evaluation.state !== "closed") {
        return refusal(
          "evaluation_incomplete",
          `evaluation ${evaluation.batchId} is ${evaluation.state}; finalization is fenced`,
        );
      }
      const productMode = record.run.project?.productBrief !== undefined;
      if (productMode && !evaluation) {
        return refusal(
          "evaluation_required",
          "product mode requires a durable evaluation batch before finalization",
        );
      }
      if (evaluation) {
        const recorded = record.run.projectEvaluation;
        if (!recorded) {
          return refusal(
            "evaluation_required",
            "the closed evaluation batch has no persisted project evaluation",
          );
        }
        if (!directorEvaluationResultMatchesRun(record.run, evaluation, recorded)) {
          return refusal(
            "evaluation_stale",
            "the closed evaluation batch no longer matches the current candidate or reviewed run",
          );
        }
      }
      const open = record.run.rows.filter(
        (row) => row.status !== "accepted" && row.status !== "skipped",
      );
      if (open.length > 0) {
        return refusal(
          "milestones_open",
          `milestone ${open[0]?.ref ?? "?"} is still unresolved`,
        );
      }
      const allAccepted = record.run.rows.every(
        (row) => row.status === "accepted",
      );
      const needsEvaluation =
        record.run.projectEvaluation !== undefined ||
        record.run.project?.productBrief !== undefined ||
        (record.run.project?.goal.successCriteria?.length ?? 0) > 0;
      if (record.run.projectEvaluation &&
          !validateProductEvaluationForRun(record.run, record.run.projectEvaluation).ok) {
        return refusal(
          "evaluation_stale",
          "the recorded product evaluation no longer matches the reviewed manifests or goal",
        );
      }
      if (allAccepted && needsEvaluation) {
        if (record.run.projectEvaluation === undefined) {
          return refusal(
            "evaluation_required",
            "integrated project evaluation has not been recorded",
          );
        }
        if (record.run.projectEvaluation.state !== "complete") {
          return refusal(
            "evaluation_incomplete",
            "the current integrated evaluation is incomplete; corrective work or an explicit decision is required",
          );
        }
      }
      const derived = allAccepted ? "complete" : "incomplete";
      if (event.outcome !== derived) {
        return refusal(
          "outcome_mismatch",
          `the ledger derives ${derived}, not ${event.outcome}`,
        );
      }
      if (record.run.phase === derived) return unchanged(record);
      return changed({
        ...record,
        run: {
          ...record.run,
          phase: derived,
          currentRef: undefined,
          updatedAt: event.at,
        },
      });
    }
    case "evaluation_recorded": {
      if (record.evaluation) {
        return refusal(
          "evaluation_fence_required",
          "use evaluation_result_recorded with the exact durable job fence",
        );
      }
      const evaluation = restoreProjectEvaluation(event.evaluation);
      if (!evaluation) return refusal("invalid", "the evaluation record is malformed");
      if (!validateProductEvaluationForRun(record.run, evaluation).ok) {
        return refusal("evaluation_stale", "the product evaluation does not match the current reviewed run");
      }
      const history = [...(record.run.evaluationHistory ?? []), evaluation].slice(-20);
      const correctiveHistory = resolveCorrectiveEpisodes({
        history: event.correctiveHistory ?? record.run.correctiveHistory ?? [],
        rows: record.run.rows,
        evaluation,
        at: event.at,
      });
      return changed({
        ...record,
        run: {
          ...record.run,
          projectEvaluation: evaluation,
          evaluationHistory: history,
          ...((event.correctiveHistory !== undefined ||
              record.run.correctiveHistory !== undefined || correctiveHistory.length > 0)
            ? { correctiveHistory }
            : {}),
          evaluationAttempts: record.run.project?.productBrief !== undefined
            ? record.run.evaluationAttempts
            : (record.run.evaluationAttempts ?? 0) + 1,
          updatedAt: event.at,
        },
      });
    }
    case "milestone_closed": {
      if (record.activeOperation) {
        return refusal(
          "operation_active",
          "the operation must settle before the milestone can close",
        );
      }
      // A pending semantic decision is consumed ATOMICALLY with the close:
      // the exact decision id, an advertised response and an authorized actor
      // are required, and a failed close never loses the decision.
      const pending = record.pendingDecision;
      if (pending !== undefined) {
        if (event.decisionId !== pending.id) {
          return refusal(
            "decision_mismatch",
            `decision ${pending.id} is pending; ${String(event.decisionId)} cannot authorize this close`,
          );
        }
        if (
          event.status === "accepted" &&
          pending.kind !== "result_assessment"
        ) {
          return refusal(
            "decision_mismatch",
            `acceptance requires a result assessment, not ${pending.kind}`,
          );
        }
        if (pending.ref !== event.ref) {
          return refusal(
            "decision_mismatch",
            `decision ${pending.id} belongs to milestone ${pending.ref}, not ${event.ref}`,
          );
        }
        if (
          event.status === "skipped" &&
          pending.kind !== "result_assessment" &&
          pending.kind !== "plan_assessment" &&
          pending.kind !== "review_failure" &&
          pending.kind !== "ambiguous_failure"
        ) {
          return refusal(
            "decision_mismatch",
            `a skip requires a plan or result assessment, not ${pending.kind}`,
          );
        }
        if (pending.kind === "human_gate" && event.decisionActor !== "operator") {
          return refusal(
            "actor_not_authorized",
            "a human gate is answered by the operator, not the model",
          );
        }
        const responses = pending.responses ?? [];
        if (responses.length > 0 && event.response === undefined) {
          return refusal(
            "response_required",
            `decision ${pending.id} requires one of: ${responses.join(", ")}`,
          );
        }
        if (
          event.response !== undefined &&
          !responses.includes(event.response)
        ) {
          return refusal(
            "invalid_response",
            `response ${event.response} is not one of the recorded responses for decision ${pending.id}`,
          );
        }
      }
      const holdOwnedByPending =
        pending !== undefined &&
        (record.hold?.kind === "model_decision" ||
          record.hold?.kind === "human_gate") &&
        record.hold.decisionId === pending.id;
      if (
        record.hold !== undefined &&
        record.hold.kind !== "operator_pause" &&
        !holdOwnedByPending
      ) {
        return refusal("held", `progression is held by ${record.hold.kind}`);
      }
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      if (row.status === "accepted" || row.status === "skipped") {
        return refusal(
          "milestone_closed",
          `milestone ${row.ref} is already ${row.status}; a closed row is never rewritten`,
        );
      }
      // Out-of-order closure: an earlier unresolved milestone is never
      // bypassed by closing a later one.
      const index = record.run.rows.findIndex((candidate) => candidate.ref === row.ref);
      const earlier = record.run.rows
        .slice(0, index)
        .find(
          (candidate) =>
            candidate.status !== "accepted" && candidate.status !== "skipped",
        );
      if (earlier) {
        return refusal(
          "out_of_order",
          `milestone ${earlier.ref} is still unresolved before ${row.ref}`,
        );
      }
      // Verified custody is a fact the runtime gate must supply; a missing or
      // unverified release never closes a milestone.
      if (!event.custody.drained) {
        return refusal(
          "custody_unconfirmed",
          "the mutation custody of this milestone is not verified released",
        );
      }
      const expectedOwner = `${record.run.runId}/${row.ref}/${row.currentAttemptId ?? "-"}/${row.currentTurnToken ?? "-"}`;
      if (event.custody.verifiedOwner !== expectedOwner) {
        return refusal(
          "custody_owner_mismatch",
          `the verified release ${String(event.custody.verifiedOwner)} is not the current owner ${expectedOwner}`,
        );
      }
      if (event.status === "accepted") {
        // Acceptance requires the exact native evidence, not a settled
        // operation and not the model's claim.
        const receipt = row.nativeReceipt;
        if (
          receipt === undefined ||
          !receipt.allAccepted ||
          receipt.attemptId !== row.currentAttemptId ||
          receipt.turnToken !== row.currentTurnToken ||
          (row.nativeOrchestratorRunId !== undefined &&
            row.nativeOrchestratorRunId !== receipt.nativeRunId) ||
          receipt.rows.length === 0 ||
          receipt.rows.some((entry) => entry.status !== "accepted")
        ) {
          return refusal(
            "native_proof_missing",
            `milestone ${row.ref} has no exact, fully accepted native receipt for the current attempt/turn`,
          );
        }
        if (row.status !== "orchestrator") {
          return refusal(
            "not_eligible",
            `milestone ${row.ref} is ${row.status}, not an eligible stage`,
          );
        }
        if (
          event.decisionId !== undefined &&
          record.run.rows.find((candidate) => candidate.ref === row.ref) ===
            undefined
        ) {
          return refusal("unknown_milestone", "no decision subject");
        }
      } else if (event.status === "skipped" && event.decisionId === undefined) {
        return refusal(
          "skip_not_authorized",
          "a skip is an explicit decision, never an implicit close",
        );
      }
      const closed = closeDirectorMilestone(record.run, event.ref, {
        status: event.status,
        ...(event.report === undefined ? {} : { report: event.report }),
        ...(event.notes === undefined ? {} : { notes: event.notes }),
        now: event.at,
      });
      if (pending === undefined) return changed({ ...record, run: closed });
      // The decision and the hold it owns leave in the SAME transition as the
      // close: no partial failure can consume one without the other.
      const { pendingDecision: _pending, hold: _hold, ...base } = record;
      void _pending;
      void _hold;
      return changed({ ...base, run: closed });
    }
    default: {
      const exhaustive: never = event;
      return refusal("unknown_event", String(exhaustive));
    }
  }
}

export type DirectorSupervisorRestoreOutcome =
  | { kind: "none" }
  | { kind: "restored"; record: DirectorSupervisorRecord; legacy: boolean }
  | { kind: "unreadable"; reason: string; version?: number };

/** Strict, bounded decoder for the optional evaluation sibling. */
function restoreEvaluationClaim(raw: unknown): DirectorEvaluationClaim | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const allowed = new Set([
    "batchId", "runId", "ownerSession", "branchIdentity", "generation",
    "goalDigest", "roadmapDigest", "candidateDigest", "manifestDigest",
    "jobId", "attempt", "cursor",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) return undefined;
  const text = (entry: unknown, max = 500): entry is string =>
    typeof entry === "string" && entry.trim().length > 0 && entry.length <= max;
  if (
    !text(value.batchId, 200) || !text(value.runId, 200) ||
    !text(value.ownerSession) || !text(value.branchIdentity) ||
    !Number.isSafeInteger(value.generation) || (value.generation as number) < 1 ||
    !text(value.goalDigest) || !text(value.roadmapDigest) ||
    !text(value.candidateDigest) || !text(value.manifestDigest) ||
    !text(value.jobId, 200) ||
    !Number.isSafeInteger(value.attempt) || (value.attempt as number) < 1 ||
    !text(value.cursor)
  ) return undefined;
  return {
    batchId: value.batchId as string,
    runId: value.runId as string,
    ownerSession: value.ownerSession as string,
    branchIdentity: value.branchIdentity as string,
    generation: value.generation as number,
    goalDigest: value.goalDigest as string,
    roadmapDigest: value.roadmapDigest as string,
    candidateDigest: value.candidateDigest as string,
    manifestDigest: value.manifestDigest as string,
    jobId: value.jobId as string,
    attempt: value.attempt as number,
    cursor: value.cursor as string,
  };
}

export function restoreDirectorEvaluation(
  raw: unknown,
): DirectorEvaluationRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const allowed = new Set([
    "version",
    "batchId",
    "runId",
    "ownerSession",
    "branchIdentity",
    "generation",
    "goalDigest",
    "roadmapDigest",
    "candidateDigest",
    "manifestDigest",
    "state",
    "cursor",
    "inFlightJobId",
    "attempt",
    "deadline",
    "remainingBudget",
    "evidenceRefs",
    "previousClaim",
  ]);
  if (
    (value.version !== 1 && value.version !== DIRECTOR_EVALUATION_VERSION) ||
    (value.version === 1 && value.previousClaim !== undefined) ||
    Object.keys(value).some((key) => !allowed.has(key))
  ) {
    return undefined;
  }
  const text = (entry: unknown, max = 500): entry is string =>
    typeof entry === "string" &&
    entry.trim().length > 0 &&
    entry.length <= max;
  const count = (entry: unknown, minimum = 0): entry is number =>
    typeof entry === "number" &&
    Number.isSafeInteger(entry) &&
    entry >= minimum;
  const states = new Set<DirectorEvaluationState>([
    "admitted",
    "running",
    "recovering",
    "paused",
    "cancelled",
    "failed",
    "closed",
  ]);
  if (
    !text(value.batchId, 200) ||
    !text(value.runId, 200) ||
    !text(value.ownerSession) ||
    !text(value.branchIdentity) ||
    !count(value.generation, 1) ||
    !text(value.goalDigest) ||
    !text(value.roadmapDigest) ||
    !text(value.candidateDigest) ||
    !text(value.manifestDigest) ||
    typeof value.state !== "string" ||
    !states.has(value.state as DirectorEvaluationState) ||
    typeof value.cursor !== "string" ||
    value.cursor.length > 500 ||
    !count(value.attempt) ||
    !count(value.remainingBudget) ||
    (value.deadline !== undefined &&
      (typeof value.deadline !== "number" ||
        !Number.isFinite(value.deadline) ||
        value.deadline < 0)) ||
    (value.inFlightJobId !== undefined && !text(value.inFlightJobId, 200)) ||
    !validEvaluationEvidenceRefs(value.evidenceRefs)
  ) {
    return undefined;
  }
  const previousClaim = value.version === 2 && value.previousClaim !== undefined
    ? restoreEvaluationClaim(value.previousClaim)
    : undefined;
  if (value.previousClaim !== undefined && !previousClaim) return undefined;
  if (previousClaim) {
    if (
      value.state !== "admitted" ||
      previousClaim.generation + 1 !== value.generation ||
      !sameDirectorEvaluationIdentity(
        { ...value, generation: previousClaim.generation } as DirectorEvaluationRecord,
        previousClaim,
      )
    ) return undefined;
  }
  const state = value.state as DirectorEvaluationState;
  if (
    (state === "admitted" &&
      (value.attempt !== 0 || value.inFlightJobId !== undefined)) ||
    ((state === "running" || state === "recovering" || state === "closed") &&
      (typeof value.inFlightJobId !== "string" || value.attempt < 1 ||
        value.cursor.length === 0))
  ) {
    return undefined;
  }
  return {
    version: DIRECTOR_EVALUATION_VERSION,
    batchId: value.batchId,
    runId: value.runId,
    ownerSession: value.ownerSession,
    branchIdentity: value.branchIdentity,
    generation: value.generation,
    goalDigest: value.goalDigest,
    roadmapDigest: value.roadmapDigest,
    candidateDigest: value.candidateDigest,
    manifestDigest: value.manifestDigest,
    state,
    cursor: value.cursor,
    ...(value.inFlightJobId === undefined
      ? {}
      : { inFlightJobId: value.inFlightJobId }),
    attempt: value.attempt,
    ...(value.deadline === undefined ? {} : { deadline: value.deadline }),
    remainingBudget: value.remainingBudget,
    evidenceRefs: [...value.evidenceRefs],
    ...(previousClaim ? { previousClaim } : {}),
  };
}

/**
 * Fail-closed decoder for the persisted supervisor record. A malformed
 * optional sub-record is dropped; a malformed run is unreadable (the caller
 * preserves the persisted bytes and refuses to start over them).
 */
export function restoreDirectorSupervisor(
  raw: unknown,
): DirectorSupervisorRestoreOutcome {
  if (raw === undefined || raw === null) return { kind: "none" };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "unreadable", reason: "supervisor record is not an object" };
  }
  const value = raw as Record<string, unknown>;
  const version =
    typeof value.version === "number" ? value.version : undefined;
  if (version !== DIRECTOR_SUPERVISOR_VERSION) {
    return {
      kind: "unreadable",
      reason: `unsupported supervisor version ${String(value.version)}`,
      ...(version === undefined ? {} : { version }),
    };
  }
  const revision =
    typeof value.revision === "number" &&
    Number.isInteger(value.revision) &&
    value.revision >= 0
      ? value.revision
      : undefined;
  if (revision === undefined) {
    return { kind: "unreadable", reason: "invalid supervisor revision" };
  }
  const restoredRun = restoreDirectorRunOutcome(value.run);
  if (restoredRun.kind !== "restored") {
    return {
      kind: "unreadable",
      reason:
        restoredRun.kind === "unreadable"
          ? restoredRun.reason
          : "supervisor has no run",
      ...(restoredRun.kind === "unreadable" && restoredRun.version !== undefined
        ? { version: restoredRun.version }
        : {}),
    };
  }
  const record: DirectorSupervisorRecord = {
    version: DIRECTOR_SUPERVISOR_VERSION,
    revision,
    run: restoredRun.run,
  };
  const unreadable = (reason: string): DirectorSupervisorRestoreOutcome => ({
    kind: "unreadable",
    reason,
  });
  const isFiniteCount = (candidate: unknown): candidate is number =>
    typeof candidate === "number" &&
    Number.isInteger(candidate) &&
    candidate >= 0;

  const evaluation = value.evaluation;
  if (evaluation !== undefined) {
    const decoded = restoreDirectorEvaluation(evaluation);
    if (!decoded) return unreadable("evaluation is malformed or unsupported");
    if (
      decoded.runId !== restoredRun.run.runId ||
      !directorEvaluationIdentityMatchesRun(restoredRun.run, decoded)
    ) {
      return unreadable("evaluation belongs to another run, goal or reviewed manifest");
    }
    record.evaluation = decoded;
  }

  const operation = value.activeOperation;
  if (operation !== undefined) {
    if (!operation || typeof operation !== "object" || Array.isArray(operation)) {
      return unreadable("activeOperation is present but not an object");
    }
    const candidate = operation as Record<string, unknown>;
    const key = candidate.key as Record<string, unknown> | undefined;
    const stage = candidate.stage;
    if (
      !key ||
      typeof key.runId !== "string" ||
      key.runId.length === 0 ||
      typeof key.milestoneRef !== "string" ||
      key.milestoneRef.length === 0 ||
      (key.role !== "planner" && key.role !== "orchestrator") ||
      typeof key.attemptId !== "string" ||
      key.attemptId.length === 0 ||
      typeof key.turnToken !== "string" ||
      key.turnToken.length === 0 ||
      typeof key.operationId !== "string" ||
      key.operationId.length === 0 ||
      (stage !== "admitted" && stage !== "prompted" && stage !== "observed") ||
      !isFiniteCount(candidate.admittedAt) ||
      !isFiniteCount(candidate.updatedAt)
    ) {
      return unreadable("activeOperation is malformed");
    }
    if (key.runId !== restoredRun.run.runId) {
      return unreadable("activeOperation belongs to another run");
    }
    const row = restoredRun.run.rows.find(
      (entry) => entry.ref === key.milestoneRef,
    );
    if (!row) {
      return unreadable("activeOperation names an unknown milestone");
    }
    if (
      (row.currentAttemptId !== undefined &&
        row.currentAttemptId !== key.attemptId) ||
      (row.currentTurnToken !== undefined &&
        row.currentTurnToken !== key.turnToken)
    ) {
      return unreadable("activeOperation is not bound to the row attempt/turn");
    }
    record.activeOperation = {
      key: {
        runId: key.runId as string,
        milestoneRef: key.milestoneRef as string,
        role: key.role as "planner" | "orchestrator",
        attemptId: key.attemptId as string,
        turnToken: key.turnToken as string,
        operationId: key.operationId as string,
      },
      stage,
      admittedAt: candidate.admittedAt,
      updatedAt: candidate.updatedAt,
    };
  }

  const decision = value.pendingDecision;
  if (decision !== undefined) {
    if (!decision || typeof decision !== "object" || Array.isArray(decision)) {
      return unreadable("pendingDecision is present but not an object");
    }
    const candidate = decision as Record<string, unknown>;
    const delivery = candidate.delivery as Record<string, unknown> | undefined;
    const kinds: readonly DirectorDecisionKind[] = [
      "question",
      "plan_assessment",
      "result_assessment",
      "review_failure",
      "ambiguous_failure",
      "human_gate",
    ];
    if (
      typeof candidate.id !== "string" ||
      candidate.id.length === 0 ||
      typeof candidate.ref !== "string" ||
      candidate.ref.length === 0 ||
      !(kinds as readonly unknown[]).includes(candidate.kind) ||
      !isFiniteCount(candidate.createdAt) ||
      (candidate.attemptId !== undefined &&
        typeof candidate.attemptId !== "string") ||
      (candidate.turnToken !== undefined &&
        typeof candidate.turnToken !== "string") ||
      !delivery ||
      !isFiniteCount(delivery.attempts) ||
      (delivery.lastAttemptId !== undefined &&
        typeof delivery.lastAttemptId !== "string") ||
      (delivery.state !== "pending" &&
        delivery.state !== "sent" &&
        delivery.state !== "exhausted" &&
        delivery.state !== "consumed")
    ) {
      return unreadable("pendingDecision is malformed");
    }
    const row = restoredRun.run.rows.find(
      (entry) => entry.ref === candidate.ref,
    );
    if (!row) return unreadable("pendingDecision names an unknown milestone");
    if (
      (row.currentAttemptId !== undefined &&
        candidate.attemptId !== undefined &&
        row.currentAttemptId !== candidate.attemptId) ||
      (row.currentTurnToken !== undefined &&
        candidate.turnToken !== undefined &&
        row.currentTurnToken !== candidate.turnToken)
    ) {
      return unreadable("pendingDecision is not bound to the row attempt/turn");
    }
    if (
      delivery.state === "sent" &&
      delivery.attempts === 0
    ) {
      return unreadable("a sent decision has no delivery attempt");
    }
    const responses = candidate.responses;
    if (
      responses !== undefined &&
      (!Array.isArray(responses) ||
        responses.length > 20 ||
        responses.some(
          (entry) => typeof entry !== "string" || entry.length === 0,
        ) ||
        new Set(responses).size !== responses.length)
    ) {
      return unreadable("pendingDecision responses are malformed");
    }
    if (
      candidate.evidenceRevision !== undefined &&
      typeof candidate.evidenceRevision !== "string"
    ) {
      return unreadable("pendingDecision evidenceRevision is malformed");
    }
    record.pendingDecision = {
      id: candidate.id,
      ref: candidate.ref,
      kind: candidate.kind as DirectorDecisionKind,
      createdAt: candidate.createdAt,
      responses: Array.isArray(responses) ? (responses as string[]) : [],
      ...(typeof candidate.evidenceRevision === "string"
        ? { evidenceRevision: candidate.evidenceRevision }
        : {}),
      ...(typeof candidate.attemptId === "string"
        ? { attemptId: candidate.attemptId }
        : {}),
      ...(typeof candidate.turnToken === "string"
        ? { turnToken: candidate.turnToken }
        : {}),
      delivery: {
        attempts: delivery.attempts as number,
        state: delivery.state as "pending" | "sent" | "exhausted" | "consumed",
        ...(typeof delivery.lastAttemptId === "string"
          ? { lastAttemptId: delivery.lastAttemptId }
          : {}),
      },
    };
  }

  const hold = value.hold;
  if (hold !== undefined) {
    if (!hold || typeof hold !== "object" || Array.isArray(hold)) {
      return unreadable("hold is present but not an object");
    }
    const candidate = hold as Record<string, unknown>;
    const kind = candidate.kind;
    if (kind === "operator_pause" && typeof candidate.reason === "string") {
      record.hold = {
        kind,
        reason: candidate.reason,
        ...(typeof candidate.ref === "string" ? { ref: candidate.ref } : {}),
      };
    } else if (
      (kind === "model_decision" || kind === "human_gate") &&
      typeof candidate.decisionId === "string"
    ) {
      record.hold = { kind, decisionId: candidate.decisionId };
    } else if (
      kind === "recoverable_failure" &&
      typeof candidate.failureKind === "string" &&
      typeof candidate.reason === "string"
    ) {
      record.hold = {
        kind,
        failureKind: candidate.failureKind,
        reason: candidate.reason,
        ...(typeof candidate.ref === "string" ? { ref: candidate.ref } : {}),
        ...(typeof candidate.attemptId === "string"
          ? { attemptId: candidate.attemptId }
          : {}),
      };
    } else if (kind === "operator_blocked" && typeof candidate.reason === "string") {
      record.hold = {
        kind,
        reason: candidate.reason,
        ...(typeof candidate.ref === "string" ? { ref: candidate.ref } : {}),
      };
    } else if (kind === "interrupted" && typeof candidate.reason === "string") {
      record.hold = {
        kind,
        reason: candidate.reason,
        ...(candidate.aborted === true ? { aborted: true as const } : {}),
      };
    } else {
      return unreadable("hold is malformed");
    }
  }

  // Cross-field invariants: a decision and the hold it owns move together,
  // and a record never restores two competing owners.
  if (record.hold?.kind === "model_decision" || record.hold?.kind === "human_gate") {
    const owned = record.hold.decisionId;
    if (!record.pendingDecision || record.pendingDecision.id !== owned) {
      return unreadable("a decision hold has no matching pending decision");
    }
    if (
      record.pendingDecision.delivery.state === "consumed" ||
      record.pendingDecision.delivery.state === "exhausted"
    ) {
      return unreadable("a decision hold owns a consumed/exhausted decision");
    }
  }
  if (record.pendingDecision && record.hold === undefined) {
    return unreadable("a pending decision has no owning hold");
  }
  if (
    record.activeOperation &&
    (record.hold !== undefined || record.pendingDecision !== undefined)
  ) {
    return unreadable("an active operation coexists with a hold or decision");
  }
  if (
    directorEvaluationOwnsRun(record) &&
    (record.activeOperation || record.pendingDecision || record.hold)
  ) {
    return unreadable("an active evaluation coexists with another run owner");
  }
  if (record.evaluation?.state === "closed" && !record.run.projectEvaluation) {
    return unreadable("a closed evaluation has no persisted project evaluation");
  }
  if (record.evaluation && !directorEvaluationRecordMatchesRun(record.run, record.evaluation)) {
    return unreadable("the evaluation record is stale for the restored run");
  }
  // An incomplete evaluation can never leave a derived success behind. Product
  // opt-in additionally requires a closed exact batch/result; older records
  // are downgraded for explicit reconciliation, never silently certified.
  if (record.run.phase === "complete" && record.evaluation && record.evaluation.state !== "closed") {
    record.run.phase = "running";
  }
  if (record.run.project?.productBrief && record.run.phase === "complete") {
    const batch = record.evaluation;
    const recorded = record.run.projectEvaluation;
    if (
      !batch ||
      batch.state !== "closed" ||
      !recorded ||
      !directorEvaluationResultMatchesRun(record.run, batch, recorded)
    ) {
      record.run.phase = "running";
    }
  }
  return { kind: "restored", record, legacy: restoredRun.legacy };
}

/**
 * The ONE acceptance gate for a Director milestone.
 *
 * It requires exact host-observed native proof bound to the current
 * attempt/turn/run. A self-attested subset, a legacy report without a receipt
 * or a foreign run never authorizes success.
 */
export function directorAcceptanceGate(input: {
  row: DirectorMilestone;
  report: WorkflowReport;
  /** Live child key, when a child handle is still bound. */
  liveChildKey?: string | number;
}): { ok: true } | { ok: false; code: string; reason: string } {
  const { row, report } = input;
  if (report.kind !== "run_end") {
    return { ok: false, code: "not_ready", reason: "the report is not a run_end" };
  }
  if (report.role !== "orchestrator") {
    return {
      ok: false,
      code: "not_ready",
      reason: `the recorded settlement is a ${report.role} report`,
    };
  }
  if (report.milestoneRef !== row.ref) {
    return {
      ok: false,
      code: "not_ready",
      reason: `the report does not name milestone ${row.ref}`,
    };
  }
  if (
    report.attemptId === undefined ||
    report.attemptId !== row.currentAttemptId ||
    report.turnToken === undefined ||
    report.turnToken !== row.currentTurnToken
  ) {
    return {
      ok: false,
      code: "not_ready",
      reason: `the report is not bound to the current attempt/turn for milestone ${row.ref}`,
    };
  }
  if (
    input.liveChildKey !== undefined &&
    report.childKey !== input.liveChildKey
  ) {
    return {
      ok: false,
      code: "not_ready",
      reason: `the report belongs to child ${report.childKey}, not the bound child ${input.liveChildKey}`,
    };
  }
  const receipt = row.nativeReceipt;
  if (receipt === undefined) {
    return {
      ok: false,
      code: "native_proof_missing",
      reason: `milestone ${row.ref} has no host-observed native receipt; a legacy report is history and cannot be accepted`,
    };
  }
  if (
    receipt.attemptId !== row.currentAttemptId ||
    receipt.turnToken !== row.currentTurnToken ||
    (row.nativeOrchestratorRunId !== undefined &&
      row.nativeOrchestratorRunId !== receipt.nativeRunId)
  ) {
    return {
      ok: false,
      code: "not_ready",
      reason: `the native receipt for milestone ${row.ref} is not bound to the current attempt/turn/run`,
    };
  }
  // The receipt is the persisted product of the independent observation made
  // when it was minted (index.ts joins the native run and roster). Re-validate
  // its integrity here, and demand that the report carries the SAME complete
  // roster: comparing the report to a receipt built from that same report is
  // not independent evidence, so a receipt-less report never reaches here.
  const receiptRefs = new Set(receipt.rows.map((entry) => entry.ref));
  if (
    receipt.rows.length === 0 ||
    receiptRefs.size !== receipt.rows.length ||
    !receipt.allAccepted ||
    receipt.rows.some((entry) => entry.status !== "accepted")
  ) {
    return {
      ok: false,
      code: "native_proof_invalid",
      reason: `the native receipt for milestone ${row.ref} is not a complete accepted roster`,
    };
  }
  if (report.rows === undefined) {
    return {
      ok: false,
      code: "not_ready",
      reason: `the terminal report for milestone ${row.ref} carries no row roster to compare with the receipt`,
    };
  }
  const exact = validateNativeRunProof({
    proof: report.nativeProof,
    expectedRunId: receipt.nativeRunId,
    observed: {
      nativeRunId: receipt.nativeRunId,
      rows: receipt.rows,
      allAccepted: receipt.allAccepted,
    },
    reportRows: report.rows,
  });
  if (!exact.ok) {
    return {
      ok: false,
      code: "not_ready",
      reason: `the terminal proof for milestone ${row.ref} is not exact (${exact.reason})`,
    };
  }
  const rows = report.rows ?? [];
  if (rows.length === 0 || rows.some((entry) => entry.status !== "accepted")) {
    return {
      ok: false,
      code: "not_ready",
      reason:
        "the nested run is not fully accepted: a disposed/open row cannot settle this milestone as complete",
    };
  }
  return { ok: true };
}

/**
 * The ONE custody gate before a milestone may close or a successor may start.
 * A failed drain is `unconfirmed`, never success; an identity change while
 * awaiting means the release belonged to an older owner.
 */
export function directorCustodyReleaseGate(input: {
  drained: boolean;
  text: string;
  before: { runId: string; attemptId?: string; turnToken?: string };
  after?: { runId: string; attemptId?: string; turnToken?: string };
}):
  | { ok: true }
  | { ok: false; code: "custody_release_unconfirmed" | "state_changed"; reason: string } {
  if (!input.drained) {
    return {
      ok: false,
      code: "custody_release_unconfirmed",
      reason: input.text,
    };
  }
  if (input.after === undefined) {
    return {
      ok: false,
      code: "state_changed",
      reason: "the Director run disappeared while custody was releasing",
    };
  }
  if (
    input.after.runId !== input.before.runId ||
    input.after.attemptId !== input.before.attemptId ||
    input.after.turnToken !== input.before.turnToken
  ) {
    return {
      ok: false,
      code: "state_changed",
      reason: "the Director run changed while custody was releasing",
    };
  }
  return { ok: true };
}
