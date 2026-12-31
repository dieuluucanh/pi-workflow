/**
 * Workflow Extension — Director run record.
 *
 * The approved roadmap is the source document; the model supplies the
 * milestones. This module owns the pure milestone state machine, the structural
 * bounds, the TODO projection and the fail-closed restore codec. It never
 * touches a session, a child or the filesystem.
 */

import {
  DIRECTOR_PROTOCOL_VERSION,
  parseWorkflowQuestion,
  parseWorkflowReport,
  type WorkflowQuestion,
  type WorkflowReport,
} from "./director-protocol.ts";
import {
  parseAcceptanceManifest,
  type AcceptanceManifest,
} from "./acceptance-manifest.ts";
import {
  restoreDirectorReviewRecord,
  type DirectorReviewRecord,
} from "./director-review.ts";
import {
  milestoneIdentity,
  restoreDirectorProject,
  type DirectorProjectRecord,
} from "./director-project.ts";
import {
  restoreRoadmapLog,
  type DirectorRoadmapLog,
} from "./director-roadmap.ts";
import {
  parseCorrectiveFinding,
  restoreProjectEvaluation,
  type CorrectiveFinding,
  type CorrectiveHistoryEntry,
  type ProjectEvaluation,
} from "./project-evaluation.ts";
import { validateProductEvaluationForRun } from "./product-evidence.ts";

/**
 * v2 adds per-attempt durable identity and turn tokens, and restores the
 * outcome fields the first version dropped. v1 records are decoded as HISTORY:
 * closed rows keep their recorded disposition, open rows become interrupted
 * and non-executable, and no old report/commit receipt is replayed.
 */
export const DIRECTOR_RUN_VERSION = 2 as const;
export const LEGACY_DIRECTOR_RUN_VERSION = 1 as const;
/** Upper bound on retained attempts per milestone. */
export const DIRECTOR_MAX_ATTEMPTS_PER_ROW = 32;

export type DirectorMilestoneStatus =
  | "pending"
  | "planner"
  | "plan_ready"
  | "approved"
  | "orchestrator"
  | "accepted"
  | "skipped"
  | "failed"
  | "interrupted";

export type DirectorRunPhase =
  | "ready"
  | "running"
  | "paused"
  | "complete"
  | "incomplete"
  | "interrupted";

export type DirectorGate = "roadmap" | "milestone";

export type DirectorRootStatus = "running" | "paused" | "reported";

/**
 * The root worktree row's status projection.
 *
 * The durable run phase marks the root paused only when no owned descendant is
 * still executing; a pause scoped to the direct child (or any nested session)
 * leaves the root running. `childPhase` is accepted because the caller already
 * has it, but it never promotes the root; a completed run with no bound child
 * is reported instead.
 */
export function directorRootStatus(input: {
  runPhase: DirectorRunPhase | string;
  childPresent: boolean;
  childPhase?: string;
  /** True while any owned descendant is executing or retained as work. */
  activeDescendants?: boolean;
}): DirectorRootStatus {
  // A durable pause is only shown when nothing below the root is executing.
  // Otherwise the root would claim a stop that the nested tree contradicts.
  if (input.runPhase === "paused") {
    return input.activeDescendants === true ? "running" : "paused";
  }
  // A terminal run is reported even with no live child. `incomplete` and
  // `interrupted` are terminal too: painting them `running` claims work that
  // does not exist.
  if (
    !input.childPresent &&
    (input.runPhase === "complete" ||
      input.runPhase === "incomplete" ||
      input.runPhase === "interrupted")
  ) {
    return "reported";
  }
  if (input.childPresent) return "running";
  return "running";
}

export interface DirectorCommitOutcome {
  state: "committed" | "uncommitted" | "skipped";
  reason?: string;
  at: number;
}

/** One durable child attempt (fresh dispatch or a warm turn within it). */
export interface DirectorAttempt {
  attemptId: string;
  role: "planner" | "orchestrator";
  turnToken: string;
  revision: number;
  outcome?: "reported" | "failed" | "aborted" | "timeout" | "waiting";
  /** The in-process child session this attempt ran in (bounded identity). */
  sessionId?: string;
  nodeId?: string;
  sessionFile?: string;
  /** provider/model label at admission, for diagnostics after a switch. */
  model?: string;
  /** Classified failure (`quota`, `host_bundle_stale`, ...). */
  failureKind?: string;
  /** Warm resumes spent on this attempt; one is the ceiling. */
  resumes?: number;
  at: number;
}

export interface DirectorMilestone {
  ref: string;
  text: string;
  /**
   * Stable milestone id (see director-project.ts). Optional on older rows:
   * absence is history, and a ref is never re-interpreted as an id.
   */
  milestoneId?: string;
  status: DirectorMilestoneStatus;
  planPath?: string;
  planHash?: string;
  planHashBody?: string;
  /**
   * P1 optional exact-provenance identity for the reviewed plan artifact.
   * Absent on older v2 rows (history only); never inferred or backfilled.
   */
  reviewedPlanArtifact?: {
    path: string;
    sha256: string;
    bodySha256?: string;
  };
  /** Exact reviewed requirements companion; absent on legacy rows. */
  acceptanceManifest?: AcceptanceManifest;
  /**
   * P1 optional frozen Git baselines for the admitted repositories. A later
   * HEAD/index identity change refuses replacement/acceptance; absence means
   * the older, weaker contract.
   */
  repoBaselines?: Array<{
    root: string;
    head: string;
    indexFingerprint: string;
  }>;
  plannerNodeId?: string;
  orchestratorNodeId?: string;
  /** Historical only: this field was populated with the DIRECTOR run id. */
  orchestratorRunId?: string;
  /**
   * The native run id minted by the retained Orchestrator child, set only when
   * the live child/native-start join matched. Never inferred from the parent.
   */
  nativeOrchestratorRunId?: string;
  reviewVerdict?: "approved" | "rejected" | "off" | "failed";
  /** Single durable review provenance (handoff or root re-review). */
  review?: DirectorReviewRecord;
  /** Completed content audits on the current artifact. */
  reviewAttempts?: number;
  /** Infrastructure retries on the current artifact. */
  reviewRetries?: number;
  /** Advisory pointer to a rejected artifact replaced by a retry. */
  previousPlan?: { path: string; hash: string };
  plannerAttempts: number;
  orchestratorAttempts: number;
  feedbackRounds: number;
  questions: number;
  /** Bounded durable attempt history (newest last). */
  attempts: DirectorAttempt[];
  currentAttemptId?: string;
  currentTurnToken?: string;
  /** Last child-branch entry the parent consumed. */
  settlementCursor?: string;
  /** Last turn token whose settlement was consumed (replay fence). */
  consumedTurnToken?: string;
  /**
   * Set by a roadmap revision that may invalidate this row's outcome. It is
   * advisory for revalidation, cleared by the next admitted attempt; it never
   * changes an accepted row and never authorizes anything by itself.
   */
  needsRevalidation?: { revisionId: string; at: number };
  /** Host-recorded waiting reason; never inferred from silence. */
  waitingFor?: string;
  /** When the current waiting/reconciliation window started (bounded). */
  waitingSince?: number;
  /**
   * Release state for a child whose custody could not be verified. Present
   * only while the milestone's owned descendant may still write; cleared by a
   * verified drain or the owning operator verb. Never inferred live.
   */
  custodyBlocker?: {
    attemptId: string;
    turnToken: string;
    childSessionId: string;
    nodeId?: string;
    /**
     * Active fences are `releasing`/`unconfirmed`. A verified drain or an
     * explicit operator confirmation resolves the SAME record to `released`:
     * it is retained as provenance, never re-read as an active blocker.
     */
    phase: "releasing" | "unconfirmed" | "released";
    reason: string;
    /** Operator identity/provenance when a human confirmed the release. */
    confirmedBy?: string;
    since: number;
  };
  /**
   * Host-observed native terminal receipt for the current plan attempt.
   *
   * Written only when the parent sampled the retained Orchestrator's own
   * roster and the child's terminal report agreed with it. Acceptance compares
   * the report against THIS record; a legacy row without it is history and
   * cannot be accepted as if it had proof.
   */
  nativeReceipt?: {
    nativeRunId: string;
    rows: Array<{ ref: string; status: string }>;
    allAccepted: boolean;
    attemptId: string;
    turnToken: string;
    sampledAt: number;
  };
  commitOutcome?: DirectorCommitOutcome;
  openQuestion?: WorkflowQuestion;
  lastReport?: WorkflowReport;
  /**
   * Durable recovery pause: the row stopped on a resumable failure (or the
   * operator paused it) while the run phase is `paused`. Cleared by resume;
   * `lastFailure` stays as provenance.
   */
  pause?: {
    source: "failure" | "operator";
    kind: string;
    reason: string;
    attemptId: string;
    turnToken?: string;
    sessionId?: string;
    sessionFile?: string;
    nodeId?: string;
    at: number;
  };
  lastFailure?: { kind: string; reason: string; at: number };
  /** Bounded advisory repair brief; target metadata prevents role leakage. */
  recoveryBrief?: string;
  recoveryBriefTarget?: "planner" | "orchestrator";
  recoveryBriefAttemptId?: string;
  recoveryBriefPlanHash?: string;
  /** Once-only reservation for same-owner recovery after a clean output limit. */
  outputLimitRecovery?: { attemptId: string; turnToken: string; at: number };
  notes?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface DirectorRun {
  version: typeof DIRECTOR_RUN_VERSION;
  runId: string;
  roadmapPath: string;
  roadmapHash: string;
  /**
   * The versioned project record (goal revision chain, delegated authority,
   * roadmap identity and stable milestone ids) captured at approval. Absent
   * on older runs: that is history, never an implicit new authority.
   */
  project?: DirectorProjectRecord;
  /**
   * Append-only roadmap revision log. Absent on older runs; a present but
   * unreadable log is unreadable authority, never "no log".
   */
  roadmapLog?: DirectorRoadmapLog;
  /** P1 optional exact whole-roadmap provenance bound at human handoff. */
  roadmapArtifact?: { path: string; sha256: string };
  gate: DirectorGate;
  phase: DirectorRunPhase;
  rows: DirectorMilestone[];
  currentRef?: string;
  /** Run-level review entitlement captured at start; never live-flipped. */
  reviewRequired?: boolean;
  /** Durable integrated project evaluation (F10). */
  projectEvaluation?: ProjectEvaluation;
  /** Bounded append-only evaluation history. */
  evaluationHistory?: ProjectEvaluation[];
  /** Bounded corrective-work history for gap dedupe/exhaustion. */
  correctiveHistory?: CorrectiveHistoryEntry[];
  /** The last host-confirmed finding, kept separate from integrated evidence. */
  correctiveFinding?: CorrectiveFinding;
  evaluationAttempts?: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Which provenance contract applies to a row's next admission.
 *
 * `samePlan` means the exact reviewed plan is being re-admitted after an
 * Orchestrator attempt (retry preservePlan / restored interrupted attempt). A
 * Planner retry that produced a NEW plan sets `previousPlan`, so it is a first
 * admission for that plan and keeps the capture path.
 */
export function directorPlanReuse(row: DirectorMilestone): {
  samePlan: boolean;
  newPlan: boolean;
} {
  const hadOrchestrator =
    row.orchestratorAttempts > 0 ||
    row.attempts.some((attempt) => attempt.role === "orchestrator");
  const newPlan =
    row.previousPlan !== undefined && row.previousPlan.path !== row.planPath;
  return {
    samePlan: hadOrchestrator && !newPlan && row.planPath !== undefined,
    newPlan,
  };
}

/** A same-plan re-admission that lacks exact plan/baseline provenance. */
export function directorSamePlanProvenanceMissing(row: DirectorMilestone): boolean {
  return (
    directorPlanReuse(row).samePlan &&
    (row.reviewedPlanArtifact === undefined ||
      row.repoBaselines === undefined ||
      row.repoBaselines.length === 0)
  );
}

export interface DirectorRunCaps {
  maxMilestones: number;
}

export type DirectorRunValidation<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string };

const FIELD_CAP = 2_000;

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function text(value: unknown, max = FIELD_CAP): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return undefined;
  if (hasControlChar(trimmed)) return undefined;
  return trimmed;
}

function id(value: unknown): string | undefined {
  const valueText = text(value, 96);
  if (!valueText) return undefined;
  return /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(valueText)
    ? valueText
    : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clampCount(value: unknown): number {
  const parsed = finite(value);
  return parsed === undefined || parsed < 0 ? 0 : Math.floor(parsed);
}

function terminal(status: DirectorMilestoneStatus): boolean {
  return status === "accepted" || status === "skipped" || status === "failed";
}

function update(
  run: DirectorRun,
  ref: string,
  patch: (row: DirectorMilestone) => DirectorMilestone,
): DirectorRun {
  return {
    ...run,
    rows: run.rows.map((row) => (row.ref === ref ? patch(row) : row)),
    updatedAt: Date.now(),
  };
}

export function createDirectorRun(input: {
  runId: string;
  roadmapPath: string;
  roadmapHash: string;
  gate: DirectorGate;
  project?: DirectorProjectRecord;
  createdAt?: number;
}): DirectorRun {
  const now = input.createdAt ?? Date.now();
  return {
    version: DIRECTOR_RUN_VERSION,
    runId: input.runId,
    roadmapPath: input.roadmapPath,
    roadmapHash: input.roadmapHash,
    ...(input.project === undefined ? {} : { project: input.project }),
    gate: input.gate,
    phase: "ready",
    rows: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function bindMilestones(
  run: DirectorRun,
  milestones: readonly { text: string; notes?: string }[],
  caps: Pick<DirectorRunCaps, "maxMilestones">,
): DirectorRunValidation<DirectorRun> {
  if (run.phase !== "ready") {
    return { ok: false, reason: `the run is ${run.phase}, not ready` };
  }
  if (milestones.length === 0) {
    return { ok: false, reason: "at least one milestone is required" };
  }
  if (milestones.length > caps.maxMilestones) {
    return {
      ok: false,
      reason: `at most ${caps.maxMilestones} milestones are allowed`,
    };
  }
  const rows: DirectorMilestone[] = [];
  for (const [index, milestone] of milestones.entries()) {
    const milestoneText = text(milestone.text);
    if (!milestoneText) {
      return { ok: false, reason: `milestone ${index + 1} has no valid text` };
    }
    rows.push({
      ref: String(index + 1),
      text: milestoneText,
      milestoneId: milestoneIdentity(milestoneText),
      status: "pending",
      plannerAttempts: 0,
      orchestratorAttempts: 0,
      feedbackRounds: 0,
      questions: 0,
      attempts: [],
      ...(milestone.notes === undefined ? {} : { notes: milestone.notes }),
    });
  }
  return {
    ok: true,
    value: {
      ...run,
      phase: "running",
      rows,
      updatedAt: Date.now(),
    },
  };
}

/**
 * Retry ONE milestone by role.
 *
 * - A milestone with an approved/orchestrator phase retries the Orchestrator
 *   on the SAME unchanged plan when the review verdict still authorizes it.
 * - Anything else restarts the Planner.
 * The attempt counters are observations only: they are never reset by a retry
 * and never gate a new admission.
 */
export function retryDirectorRow(
  run: DirectorRun,
  ref: string,
  input: { role: "planner" | "orchestrator"; preservePlan?: boolean },
): DirectorRunValidation<DirectorRun> {
  if (run.phase === "incomplete") {
    return {
      ok: false,
      reason:
        "director_run_incomplete: this run closed with UNDONE work and is terminal. Start a separately authorized new Director run with a fresh reviewed admission for the remaining work; the old proof/attempts are not reusable.",
    };
  }
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status === "accepted" || row.status === "skipped") {
    return { ok: false, reason: `milestone ${ref} is already ${row.status}` };
  }
  const canPreserve =
    input.role === "orchestrator" &&
    input.preservePlan === true &&
    typeof row.planPath === "string" &&
    typeof row.planHash === "string" &&
    (row.reviewVerdict === "approved" || row.reviewVerdict === "off");
  // Clear every settled/live-only field: a retried row must not inherit a
  // stale report, cursor, turn token or wait from the attempt that failed.
  const rest: DirectorMilestone = { ...row };
  delete rest.endedAt;
  delete rest.openQuestion;
  delete rest.waitingFor;
  delete rest.lastReport;
  delete rest.commitOutcome;
  delete rest.currentAttemptId;
  delete rest.currentTurnToken;
  delete rest.consumedTurnToken;
  delete rest.settlementCursor;
  delete rest.orchestratorRunId;
  delete rest.nativeOrchestratorRunId;
  delete rest.orchestratorNodeId;
  delete rest.nativeReceipt;
  delete rest.lastFailure;
  delete rest.pause;
  delete rest.waitingSince;
  // Released custody provenance belongs to the previous attempt; a new owner
  // gets its own node, session and start time rather than inheriting a mixed
  // legacy record.
  if (rest.custodyBlocker?.phase === "released") {
    delete rest.custodyBlocker;
  }
  return {
    ok: true,
    value: {
      ...update(run, ref, () => ({
        ...rest,
        status: canPreserve ? "approved" : "pending",
        ...(canPreserve
          ? {}
          : {
              planPath: undefined,
              planHash: undefined,
              planHashBody: undefined,
              reviewVerdict: undefined,
            }),
      })),
      currentRef: ref,
      phase: "running",
      updatedAt: Date.now(),
    },
  };
}

/**
 * Preflight a retry before any custody release or row mutation. A failed
 * verdict needs the exact-artifact re-review; the caller still owns the
 * custody, plan and baseline checks.
 */
export function retryDirectorPreflight(
  run: DirectorRun,
  ref: string,
  input: {
    role: "planner" | "orchestrator";
    preservePlan?: boolean;
    /** A retained plan_ready Planner can re-review the exact plan in place. */
    reReviewAvailable?: boolean;
  },
): DirectorRunValidation<{ role: "planner" | "orchestrator"; preservePlan: boolean }> {
  if (run.phase === "incomplete") {
    return {
      ok: false,
      reason:
        "director_run_incomplete: this run closed with UNDONE work and is terminal. Start a separately authorized new Director run; the old proof is not reusable.",
    };
  }
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status === "accepted" || row.status === "skipped") {
    return { ok: false, reason: `milestone ${ref} is already ${row.status}` };
  }
  if (row.status === "plan_ready" && row.reviewVerdict === "failed") {
    if (input.reReviewAvailable === true) {
      return {
        ok: false,
        reason: `review_re_review_available: milestone ${ref} can be re-reviewed in place with director_resume; a fresh Planner attempt would discard the reviewed plan`,
      };
    }
    // No retained Planner is bound, so no re-review route exists: the explicit
    // reset is the only escape. Never point at the roadmap-only review.
  }
  return {
    ok: true,
    value: { role: input.role, preservePlan: input.preservePlan === true },
  };
}

/**
 * Plan-preserving re-review. Keeps the exact plan identity, the failed verdict
 * and its review record as authoritative history, records `previousPlan` and
 * charges ONE re-review round. The attempt itself is appended by the Planner
 * admission (`beginPlanner`), never here.
 */
export function readmitForReview(
  run: DirectorRun,
  ref: string,
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status !== "plan_ready" || row.reviewVerdict !== "failed") {
    return {
      ok: false,
      reason: `milestone ${ref} is ${row.status} with review ${
        row.reviewVerdict ?? "missing"
      }, not a failed review`,
    };
  }
  const previousPlan =
    row.planPath !== undefined && row.planHash !== undefined
      ? { path: row.planPath, hash: row.planHash }
      : row.previousPlan;
  return {
    ok: true,
    value: {
      ...update(run, ref, (current) => {
        const {
          endedAt: _ended,
          waitingFor: _waiting,
          waitingSince: _waitingSince,
          openQuestion: _open,
          pause: _pause,
          ...rest
        } = current;
        void _ended;
        void _waiting;
        void _waitingSince;
        void _open;
        void _pause;
        return {
          ...rest,
          ...(previousPlan === undefined ? {} : { previousPlan }),
          currentAttemptId: undefined,
          currentTurnToken: undefined,
          consumedTurnToken: undefined,
          settlementCursor: undefined,
        };
      }),
      currentRef: ref,
      updatedAt: Date.now(),
    },
  };
}

/**
 * Enter the durable recovery pause after a resumable failure. The row keeps
 * its failure status/report; only the run phase changes, and the pause record
 * carries the exact attempt/session identity resume needs.
 */
export function pauseMilestone(
  run: DirectorRun,
  ref: string,
  pause: NonNullable<DirectorMilestone["pause"]>,
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (run.phase === "complete" || run.phase === "incomplete") {
    return { ok: false, reason: `the run is ${run.phase}` };
  }
  const kind = pause.kind.slice(0, 60);
  const reason = pause.reason.slice(0, 500);
  return {
    ok: true,
    value: {
      ...update(run, ref, (current) => ({
        ...current,
        pause: { ...pause, kind, reason },
        lastFailure: { kind, reason, at: pause.at },
      })),
      phase: "paused",
      updatedAt: Date.now(),
    },
  };
}

/**
 * Return one failed/paused row to its role after an operator resume. Clears
 * the live-only fields a retry clears so the resumed turn's report settles as
 * current, and mirrors the controller's fresh turn token when supplied.
 */
export function resumeMilestone(
  run: DirectorRun,
  ref: string,
  input: {
    role: "planner" | "orchestrator";
    attemptId?: string;
    turnToken?: string;
  },
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status === "accepted" || row.status === "skipped") {
    return { ok: false, reason: `milestone ${ref} is already ${row.status}` };
  }
  const resumedToken = input.turnToken;
  const resumedAttemptId = input.attemptId ?? row.currentAttemptId;
  const resumedAttempt = row.attempts.find(
    (attempt) => attempt.attemptId === resumedAttemptId,
  );
  if (resumedAttempt !== undefined && (resumedAttempt.resumes ?? 0) >= 1) {
    return {
      ok: false,
      reason: `resume_limit: milestone ${ref} already resumed attempt ${resumedAttemptId}; use /director retry for a fresh attempt`,
    };
  }
  return {
    ok: true,
    value: {
      ...update(run, ref, (current) => {
        const {
          endedAt: _ended,
          waitingFor: _waiting,
          openQuestion: _open,
          pause: _pause,
          ...rest
        } = current;
        void _ended;
        void _waiting;
        void _open;
        void _pause;
        const attemptId = input.attemptId ?? current.currentAttemptId;
        return {
          ...rest,
          status: input.role,
          ...(attemptId === undefined ? {} : { currentAttemptId: attemptId }),
          ...(resumedToken === undefined
            ? {}
            : { currentTurnToken: resumedToken }),
          attempts: current.attempts.map((attempt) =>
            attempt.attemptId === attemptId
              ? {
                  ...attempt,
                  resumes: (attempt.resumes ?? 0) + 1,
                  ...(resumedToken === undefined
                    ? {}
                    : { turnToken: resumedToken }),
                }
              : attempt,
          ),
          startedAt: current.startedAt ?? Date.now(),
        };
      }),
      currentRef: ref,
      phase: "running",
      updatedAt: Date.now(),
    },
  };
}

export function currentMilestone(
  run: DirectorRun,
): DirectorMilestone | undefined {
  return run.currentRef
    ? run.rows.find((row) => row.ref === run.currentRef)
    : undefined;
}

export function nextMilestone(
  run: DirectorRun,
): DirectorMilestone | undefined {
  return run.rows.find((row) => row.status === "pending");
}

/**
 * The first milestone that is not closed, in approved roadmap order. Every
 * picker uses THIS, so a later row can never be advanced past an earlier one
 * and a closed disposition is never revisited.
 */
export function firstUnresolvedRow(
  run: DirectorRun,
): DirectorMilestone | undefined {
  return run.rows.find(
    (row) => row.status !== "accepted" && row.status !== "skipped",
  );
}

/** True for a row whose status means a live child turn owns it. */
export function isLiveTurnStatus(status: DirectorMilestoneStatus): boolean {
  return status === "planner" || status === "orchestrator";
}

export function beginPlanner(
  run: DirectorRun,
  ref: string,
  input: {
    nodeId?: string;
    attemptId?: string;
    turnToken?: string;
    sessionId?: string;
    sessionFile?: string;
    model?: string;
  } = {},
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (terminal(row.status)) {
    return { ok: false, reason: `milestone ${ref} is already ${row.status}` };
  }
  const attemptId =
    input.attemptId ?? `${ref}-planner-${row.plannerAttempts + 1}`;
  return {
    ok: true,
    value: {
      ...update(run, ref, (current) => ({
        ...current,
        status: "planner",
        plannerAttempts: current.plannerAttempts + 1,
        attempts: appendAttempt(current.attempts, {
          attemptId,
          role: "planner",
          turnToken: input.turnToken ?? `${attemptId}.1`,
          revision: 0,
          ...(input.sessionId === undefined
            ? {}
            : { sessionId: input.sessionId }),
          ...(input.nodeId === undefined ? {} : { nodeId: input.nodeId }),
          ...(input.sessionFile === undefined
            ? {}
            : { sessionFile: input.sessionFile }),
          ...(input.model === undefined ? {} : { model: input.model }),
          at: Date.now(),
        }),
        currentAttemptId: attemptId,
        currentTurnToken: input.turnToken ?? `${attemptId}.1`,
        // A new attempt is a new child (and a new branch): the previous
        // child's settlement cursor and consumed turn identify entries that do
        // not exist here, and a colliding entry id would silently hide this
        // attempt's own report.
        settlementCursor: undefined,
        consumedTurnToken: undefined,
        needsRevalidation: undefined,
        ...(input.nodeId === undefined ? {} : { plannerNodeId: input.nodeId }),
        startedAt: current.startedAt ?? Date.now(),
      })),
      currentRef: ref,
    },
  };
}

/**
 * Charge one re-review round. Called only after the re-review child turn was
 * actually admitted: a refused admission never spends the budget (reviewer
 * revision R1). The count is monotonic across plan-body changes because
 * `planDelivered` preserves it while the row carries a failed verdict.
 */
export function chargeReReviewRound(run: DirectorRun, ref: string): DirectorRun {
  return update(run, ref, (row) => ({
    ...row,
    reviewRetries: (row.reviewRetries ?? 0) + 1,
  }));
}

/** Append one attempt to a bounded history. */
function appendAttempt(
  attempts: readonly DirectorAttempt[],
  attempt: DirectorAttempt,
): DirectorAttempt[] {
  const next = [...attempts, attempt];
  return next.length > DIRECTOR_MAX_ATTEMPTS_PER_ROW
    ? next.slice(next.length - DIRECTOR_MAX_ATTEMPTS_PER_ROW)
    : next;
}

/**
 * Record the outcome of the CURRENT attempt only. A stale attempt id or a
 * disposed/terminal row is a no-op: late callbacks never rewrite the ledger.
 */
export function recordAttemptOutcome(
  run: DirectorRun,
  ref: string,
  input: {
    attemptId: string;
    outcome: NonNullable<DirectorAttempt["outcome"]>;
    at?: number;
  },
): DirectorRun {
  let changed = false;
  const rows = run.rows.map((row) => {
    if (row.ref !== ref) return row;
    const index = row.attempts.findIndex(
      (attempt) => attempt.attemptId === input.attemptId,
    );
    if (index < 0) return row;
    if (row.currentAttemptId !== undefined && row.currentAttemptId !== input.attemptId) {
      return row;
    }
    const current = row.attempts[index];
    // Re-observing the same outcome is a no-op: no timestamp churn.
    if (current?.outcome === input.outcome) return row;
    changed = true;
    const attempts = row.attempts.map((attempt, at) =>
      at === index
        ? { ...attempt, outcome: input.outcome, at: input.at ?? Date.now() }
        : attempt,
    );
    return { ...row, attempts };
  });
  if (!changed) return run;
  return { ...run, rows, updatedAt: Date.now() };
}

/**
 * Fill a live attempt's recorded child identity without changing its outcome.
 * Admission records what it knows (node/session/model); the session file only
 * exists after the child boots. Never invents a value.
 */
export function recordAttemptIdentity(
  run: DirectorRun,
  ref: string,
  input: {
    attemptId: string;
    sessionId?: string;
    sessionFile?: string;
    nodeId?: string;
    model?: string;
  },
): DirectorRun {
  return update(run, ref, (row) => ({
    ...row,
    attempts: row.attempts.map((attempt) =>
      attempt.attemptId === input.attemptId
        ? {
            ...attempt,
            ...(input.sessionId === undefined
              ? {}
              : { sessionId: input.sessionId }),
            ...(input.sessionFile === undefined
              ? {}
              : { sessionFile: input.sessionFile }),
            ...(input.nodeId === undefined ? {} : { nodeId: input.nodeId }),
            ...(input.model === undefined ? {} : { model: input.model }),
          }
        : attempt,
    ),
  }));
}

export function planDelivered(
  run: DirectorRun,
  ref: string,
  input: {
    planPath: string;
    planHash: string;
    planHashBody?: string;
    reviewVerdict: "approved" | "rejected" | "off" | "failed";
    report?: WorkflowReport;
  },
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status !== "planner") {
    return {
      ok: false,
      reason: `milestone ${ref} is ${row.status}, not planner`,
    };
  }
  const deliveredManifest = input.report?.acceptanceManifest;
  if (deliveredManifest) {
    const artifact = input.report?.reviewedPlanArtifact;
    if (
      deliveredManifest.planPath !== input.planPath ||
      (artifact && deliveredManifest.planSha256 !== artifact.sha256) ||
      (input.planHash && deliveredManifest.planHash !== undefined && deliveredManifest.planHash !== input.planHash) ||
      (input.planHashBody && deliveredManifest.planHashBody !== undefined && deliveredManifest.planHashBody !== input.planHashBody)
    ) {
      return { ok: false, reason: "acceptance manifest does not match the reviewed plan identity" };
    }
  }
  if (
    (input.reviewVerdict === "approved" || input.reviewVerdict === "off") &&
    input.report?.reviewFailure !== undefined
  ) {
    return {
      ok: false,
      reason: `report verdict ${input.reviewVerdict} contradicts its reviewFailure`,
    };
  }
  return {
    ok: true,
    value: update(run, ref, (current) => {
      const currentBody = current.planHashBody ?? current.planHash;
      const nextBody = input.planHashBody ?? input.planHash;
      const currentArtifactBody = current.reviewedPlanArtifact?.bodySha256;
      const nextArtifactBody = input.report?.reviewedPlanArtifact?.bodySha256;
      const identityChanged =
        currentBody !== nextBody ||
        (currentArtifactBody !== undefined &&
          nextArtifactBody !== undefined &&
          currentArtifactBody !== nextArtifactBody);
      // A failed verdict means a re-review is in progress: its budget must not
      // refresh just because the Planner changed the plan body (reviewer
      // revision R1). A fresh retry clears the verdict first, so it still gets
      // a clean cycle.
      const keepReReviewBudget = current.reviewVerdict === "failed";
      const artifact = input.report?.reviewedPlanArtifact ??
        (identityChanged ? undefined : current.reviewedPlanArtifact);
      const acceptanceManifest = input.report?.acceptanceManifest ??
        (identityChanged ? undefined : current.acceptanceManifest);
      const completedContentAudit =
        input.reviewVerdict === "approved" || input.reviewVerdict === "rejected";
      const priorReviewAttempts =
        identityChanged && !keepReReviewBudget
          ? 0
          : (current.reviewAttempts ?? 0);
      const review: DirectorReviewRecord = {
        verdict: input.reviewVerdict,
        source: "handoff",
        at: input.report?.createdAt ?? Date.now(),
        modelLabel: input.report?.reviewModel?.label ?? "unknown",
        ...(input.report?.reviewModel?.source === undefined
          ? {}
          : { modelSource: input.report.reviewModel.source }),
        attempt: completedContentAudit
          ? priorReviewAttempts + 1
          : priorReviewAttempts,
        retry:
          identityChanged && !keepReReviewBudget
            ? 0
            : (current.reviewRetries ?? 0),
        ...(artifact === undefined
          ? {}
          : {
              artifactSha256: artifact.sha256,
              ...(artifact.bodySha256 === undefined
                ? {}
                : { bodySha256: artifact.bodySha256 }),
            }),
        ...(input.report?.reviewFailure === undefined
          ? {}
          : { failure: { ...input.report.reviewFailure } }),
      };
      let planHashBodyField: { planHashBody?: string } | undefined;
      if (input.planHashBody === undefined) {
        if (identityChanged) planHashBodyField = { planHashBody: undefined };
      } else {
        planHashBodyField = { planHashBody: input.planHashBody };
      }
      return {
        ...current,
        status: "plan_ready",
        planPath: input.planPath,
        planHash: input.planHash,
        ...(planHashBodyField ?? {}),
        reviewVerdict: input.reviewVerdict,
        reviewAttempts: completedContentAudit
          ? priorReviewAttempts + 1
          : identityChanged && !keepReReviewBudget
            ? 0
            : (current.reviewAttempts ?? 0),
        ...(identityChanged
          ? {
              reviewedPlanArtifact: undefined,
              acceptanceManifest: undefined,
              ...(keepReReviewBudget
                ? {}
                : { reviewAttempts: 0, reviewRetries: 0 }),
            }
          : {}),
        ...(artifact === undefined ? {} : { reviewedPlanArtifact: artifact }),
        ...(acceptanceManifest === undefined ? {} : { acceptanceManifest }),
        // A delivered plan consumes the Planner's recovery context. It must
        // never become an Orchestrator instruction on a later admission.
        recoveryBrief: undefined,
        recoveryBriefTarget: undefined,
        recoveryBriefAttemptId: undefined,
        recoveryBriefPlanHash: undefined,
        review,
        ...(input.report === undefined ? {} : { lastReport: input.report }),
      };
    }),
  };
}

export function approveMilestone(
  run: DirectorRun,
  ref: string,
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status !== "plan_ready") {
    return {
      ok: false,
      reason: `milestone ${ref} is ${row.status}, not plan_ready`,
    };
  }
  // Authority is the Reviewer's recorded decision for THIS plan, not just a
  // delivered plan. A missing, rejected or failed verdict is non-executable.
  if (row.reviewVerdict !== "approved" && row.reviewVerdict !== "off") {
    return {
      ok: false,
      reason: `milestone ${ref} has review verdict ${row.reviewVerdict ?? "missing"}, not an executable approval`,
    };
  }
  return {
    ok: true,
    value: update(run, ref, (current) => ({
      ...current,
      status: "approved",
    })),
  };
}

/**
 * Restore the row after a CONFIRMED pre-prompt non-start (a typed admission
 * refusal). This is a status restore, not a refund: the reservation and its
 * counter stay in the ledger so a retry obtains a fresh attempt id instead of
 * recycling this one. Nothing here is proof that a child was drained, and a
 * refused launch is not a settlement or an acceptance receipt.
 */
export function releaseProvisionalAttempt(
  run: DirectorRun,
  ref: string,
  input: {
    attemptId: string;
    role: "planner" | "orchestrator";
    /** The exact reserved turn; a mismatched token is never restored. */
    turnToken?: string;
  },
): DirectorRun {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return run;
  if (row.currentAttemptId !== input.attemptId) return run;
  if (
    input.turnToken !== undefined &&
    row.currentTurnToken !== input.turnToken
  ) {
    return run;
  }
  const reservation = row.attempts.find(
    (attempt) => attempt.attemptId === input.attemptId,
  );
  // Only restore the status of the reservation this role actually made.
  if (reservation !== undefined && reservation.role !== input.role) return run;
  return update(run, ref, (current) => ({
    ...current,
    status: input.role === "orchestrator" ? "approved" : "pending",
    currentAttemptId: undefined,
    currentTurnToken: undefined,
    waitingFor: undefined,
  }));
}

export function beginOrchestrator(
  run: DirectorRun,
  ref: string,
  input: {
    nodeId?: string;
    runId?: string;
    attemptId?: string;
    turnToken?: string;
    /** The joined native run id, when the host already observed it. */
    nativeRunId?: string;
    sessionId?: string;
    sessionFile?: string;
    model?: string;
  },
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status !== "approved") {
    return {
      ok: false,
      reason: `milestone ${ref} is ${row.status}, not approved`,
    };
  }
  const attemptId =
    input.attemptId ?? `${ref}-orchestrator-${row.orchestratorAttempts + 1}`;
  const turnToken = input.turnToken ?? `${attemptId}.1`;
  return {
    ok: true,
    value: {
      ...update(run, ref, (current) => ({
        ...current,
        status: "orchestrator",
        orchestratorAttempts: current.orchestratorAttempts + 1,
        attempts: appendAttempt(current.attempts, {
          attemptId,
          role: "orchestrator",
          turnToken,
          revision: 0,
          ...(input.sessionId === undefined
            ? {}
            : { sessionId: input.sessionId }),
          ...(input.nodeId === undefined ? {} : { nodeId: input.nodeId }),
          ...(input.sessionFile === undefined
            ? {}
            : { sessionFile: input.sessionFile }),
          ...(input.model === undefined ? {} : { model: input.model }),
          at: Date.now(),
        }),
        currentAttemptId: attemptId,
        currentTurnToken: turnToken,
        // New attempt, new child branch: never inherit the Planner's (or an
        // older Orchestrator's) settlement cursor.
        settlementCursor: undefined,
        consumedTurnToken: undefined,
        needsRevalidation: undefined,
        waitingFor: undefined,
        waitingSince: undefined,
        nativeReceipt: undefined,
        lastFailure: undefined,
        // A new attempt is a new child branch. An older node/native run id is
        // history, never a join target for this attempt's proof.
        orchestratorNodeId: input.nodeId,
        ...(input.runId === undefined ? {} : { orchestratorRunId: input.runId }),
        nativeOrchestratorRunId: input.nativeRunId,
      })),
      currentRef: ref,
      updatedAt: Date.now(),
    },
  };
}

export function runEnded(
  run: DirectorRun,
  ref: string,
  report: WorkflowReport,
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status !== "orchestrator") {
    return {
      ok: false,
      reason: `milestone ${ref} is ${row.status}, not orchestrator`,
    };
  }
  return {
    ok: true,
    value: update(run, ref, (current) => ({
      ...current,
      lastReport: report,
      waitingFor: undefined,
      waitingSince: undefined,
    })),
  };
}

export function acceptMilestone(
  run: DirectorRun,
  ref: string,
  input?: { commitOutcome?: DirectorCommitOutcome; notes?: string },
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status !== "orchestrator" && row.status !== "approved") {
    return {
      ok: false,
      reason: `milestone ${ref} is ${row.status}, not ready to accept`,
    };
  }
  return {
    ok: true,
    value: {
      ...update(run, ref, (current) => ({
        ...current,
        status: "accepted",
        endedAt: Date.now(),
        ...(input?.commitOutcome === undefined
          ? {}
          : { commitOutcome: input.commitOutcome }),
        ...(input?.notes === undefined ? {} : { notes: input.notes }),
      })),
      currentRef: undefined,
    },
  };
}

export function skipMilestone(
  run: DirectorRun,
  ref: string,
  reason: string,
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (terminal(row.status)) {
    return { ok: false, reason: `milestone ${ref} is already ${row.status}` };
  }
  return {
    ok: true,
    value: {
      ...update(run, ref, (current) => ({
        ...current,
        status: "skipped",
        notes: reason,
        endedAt: Date.now(),
      })),
      currentRef: undefined,
    },
  };
}

export function failMilestone(
  run: DirectorRun,
  ref: string,
  reason: string,
  report?: WorkflowReport,
  options?: {
    /** Classified cause, recorded with the failure history. */
    kind?: string;
    /** The attempt this failure settles; its outcome is recorded atomically. */
    attemptId?: string;
    /** Attempt outcome recorded with the failure; defaults to `failed`. */
    outcome?: "failed" | "timeout";
    /** The turn token whose settlement was consumed (replay fence). */
    turnToken?: string;
    /** Last child-branch entry consumed by the parent. */
    cursor?: string;
    at?: number;
  },
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (terminal(row.status)) return { ok: true, value: run };
  const at = options?.at ?? Date.now();
  const kind = (options?.kind ?? "failed").slice(0, 60);
  const failureReason = reason.slice(0, 500);
  return {
    ok: true,
    value: {
      ...update(run, ref, (current) => {
        // A failed row has no live wait and no answerable question. Leaving
        // `waitingFor: "nested Build work"` makes the durable status claim
        // work that does not exist; the reason lives in `notes`.
        const {
          waitingFor: _waiting,
          waitingSince: _waitingSince,
          openQuestion: _open,
          ...rest
        } = current;
        void _waiting;
        void _waitingSince;
        void _open;
        // Atomic recording: failure, classified cause, attempt outcome,
        // consumed token, cursor, cleared wait and failure history land in
        // one transition, so a crash between steps never leaves a failed row
        // claiming a live wait or an unsettled attempt. `nativeReceipt` is
        // untouched — a failure never erases accepted history.
        const attempts =
          options?.attemptId === undefined
            ? current.attempts
            : current.attempts.map((attempt) => {
                const outcome = options.outcome ?? "failed";
                return attempt.attemptId === options.attemptId &&
                  (current.currentAttemptId === undefined ||
                    current.currentAttemptId === options.attemptId) &&
                  attempt.outcome !== outcome
                  ? { ...attempt, outcome, at }
                  : attempt;
              });
        return {
          ...rest,
          status: "failed",
          notes: reason,
          lastFailure: { kind, reason: failureReason, at },
          ...(report === undefined ? {} : { lastReport: report }),
          ...(options?.turnToken === undefined
            ? {}
            : { consumedTurnToken: options.turnToken }),
          ...(options?.cursor === undefined
            ? {}
            : { settlementCursor: options.cursor }),
          attempts,
          endedAt: at,
        };
      }),
      currentRef: undefined,
    },
  };
}

export function interruptRun(run: DirectorRun): DirectorRun {
  // Only a live child turn is interrupted. A closed disposition keeps its
  // record and a plan_ready/approved/pending row stays executable; the old
  // single-row version could rewrite an ACCEPTED milestone on reload.
  const rows = run.rows.map((row) =>
    isLiveTurnStatus(row.status)
      ? {
          ...row,
          status: "interrupted" as const,
          endedAt: Date.now(),
          openQuestion: undefined,
          waitingFor: undefined,
        }
      : row,
  );
  return {
    ...run,
    rows,
    currentRef: undefined,
    phase: "interrupted",
    updatedAt: Date.now(),
  };
}

/** Close one milestone after the Director's accept/skip decision. */
export function closeDirectorMilestone(
  run: DirectorRun,
  ref: string,
  input: {
    status: "accepted" | "skipped";
    report?: WorkflowReport;
    commitOutcome?: DirectorCommitOutcome;
    notes?: string;
    now?: number;
  },
): DirectorRun {
  const at = input.now ?? Date.now();
  const rows = run.rows.map((row) => {
    if (row.ref !== ref) return row;
    const { openQuestion: _open, waitingFor: _waiting, ...rest } = row;
    void _open;
    void _waiting;
    return {
      ...rest,
      status: input.status,
      endedAt: at,
      ...(input.report === undefined ? {} : { lastReport: input.report }),
      ...(input.commitOutcome === undefined
        ? {}
        : { commitOutcome: input.commitOutcome }),
      ...(input.notes === undefined ? {} : { notes: input.notes }),
    };
  });
  const settled = rows.every(
    (row) => row.status === "accepted" || row.status === "skipped",
  );
  const delivered = rows.every((row) => row.status === "accepted");
  const needsIntegratedEvaluation =
    run.projectEvaluation !== undefined ||
    run.project?.productBrief !== undefined ||
    (run.project?.goal.successCriteria?.length ?? 0) > 0;
  const productEvaluationMatches = !run.projectEvaluation?.product ||
    validateProductEvaluationForRun(run, run.projectEvaluation).ok;
  const assessedComplete =
    (!needsIntegratedEvaluation || run.projectEvaluation?.state === "complete") &&
    productEvaluationMatches;
  let phase: DirectorRun["phase"] = "running";
  if (settled) {
    if (!delivered) phase = "incomplete";
    else if (assessedComplete) phase = "complete";
    else phase = "running";
  }
  return {
    ...run,
    rows,
    // The closed row is never the current target again; the next picker takes
    // the first unresolved row in approved order.
    currentRef: undefined,
    // Terminal is not delivered: a skipped/aborted row keeps its UNDONE
    // history and the run closes `incomplete`, never `complete`. Accepted
    // local rows with pending/incomplete integrated evaluation stay running
    // until the durable evaluation stage completes.
    phase,
    updatedAt: at,
  };
}

export type DirectorCommandVerb =
  | "resume"
  | "retry"
  | "abort"
  | "skip"
  /** Phase-only warm pause: preserve every milestone row. */
  | "pause"
  /** Phase-only warm resume: restore the prior legal phase, keep rows. */
  | "resume-phase";

/** Pure `/director <verb>` transition. The caller owns child disposal. */
export function directorCommandTransition(
  run: DirectorRun,
  verb: DirectorCommandVerb,
  now = Date.now(),
): DirectorRunValidation<DirectorRun> {
  // Warm pause/resume are PHASE-ONLY: they never reset an open row (the legacy
  // `resume` case does) and never discard attempt/report history. They are the
  // durable projection of the in-memory tree-control scope.
  if (verb === "pause") {
    if (run.phase === "complete" || run.phase === "incomplete") {
      return { ok: false, reason: `the run is ${run.phase}` };
    }
    if (run.phase === "paused") return { ok: true, value: run };
    return {
      ok: true,
      value: { ...run, phase: "paused", updatedAt: now },
    };
  }
  if (verb === "resume-phase") {
    if (run.phase !== "paused") return { ok: true, value: run };
    const hasOpenRow = run.rows.some(
      (row) =>
        row.status !== "accepted" &&
        row.status !== "skipped" &&
        row.status !== "failed" &&
        row.status !== "interrupted",
    );
    return {
      ok: true,
      value: {
        ...run,
        phase: hasOpenRow ? "running" : "ready",
        updatedAt: now,
      },
    };
  }
  if (verb === "skip") {
    const target = firstUnresolvedRow(run);
    if (!target) return { ok: false, reason: "no open milestone to skip" };
    return {
      ok: true,
      value: closeDirectorMilestone(run, target.ref, {
        status: "skipped",
        now,
        notes: "skipped by /director skip",
      }),
    };
  }
  if (verb === "abort") {
    const rows = run.rows.map((row) => {
      if (row.status === "accepted" || row.status === "skipped") return row;
      const { openQuestion: _open, ...rest } = row;
      void _open;
      return { ...rest, status: "interrupted" as const, endedAt: now };
    });
    return {
      ok: true,
      value: {
        ...run,
        rows,
        currentRef: undefined,
        phase: "interrupted",
        updatedAt: now,
      },
    };
  }
  if (run.phase === "complete") {
    return { ok: false, reason: "the run is complete" };
  }
  if (run.phase === "incomplete") {
    return {
      ok: false,
      reason:
        "director_run_incomplete: this run closed with UNDONE work and is terminal. Start a separately authorized new Director run for the remaining work; it is never re-opened in place.",
    };
  }
  const target = firstUnresolvedRow(run);
  if (!target) return { ok: false, reason: "no open milestone" };
  const rows = run.rows.map((row) => {
    if (row.ref !== target.ref) return row;
    const {
      endedAt: _ended,
      openQuestion: _open,
      waitingFor: _waiting,
      lastReport: _report,
      currentAttemptId: _attempt,
      currentTurnToken: _turn,
      consumedTurnToken: _consumed,
      settlementCursor: _cursor,
      ...rest
    } = row;
    void _ended;
    void _open;
    void _waiting;
    void _report;
    void _attempt;
    void _turn;
    void _consumed;
    void _cursor;
    return { ...rest, status: "pending" as const };
  });
  return {
    ok: true,
    value: {
      ...run,
      rows,
      currentRef: target.ref,
      phase: "running",
      updatedAt: now,
    },
  };
}

/** The parent TODO projection: one row per milestone, stable order. */
export function directorTodoRows(
  run: DirectorRun,
): Array<{ ref: string; text: string; status: DirectorMilestoneStatus }> {
  return run.rows.map((row) => ({
    ref: row.ref,
    text: row.text,
    status: row.status,
  }));
}

const STATUSES: readonly DirectorMilestoneStatus[] = [
  "pending",
  "planner",
  "plan_ready",
  "approved",
  "orchestrator",
  "accepted",
  "skipped",
  "failed",
  "interrupted",
];

const PHASES: readonly DirectorRunPhase[] = [
  "ready",
  "running",
  "paused",
  "complete",
  "incomplete",
  "interrupted",
];

export type DirectorRunRestoreOutcome =
  | { kind: "none" }
  | { kind: "restored"; run: DirectorRun; legacy: boolean }
  | { kind: "unreadable"; reason: string; version?: number };

function isReviewVerdict(
  value: unknown,
): value is NonNullable<DirectorMilestone["reviewVerdict"]> {
  return (
    value === "approved" ||
    value === "rejected" ||
    value === "off" ||
    value === "failed"
  );
}

function restoreCustodyBlocker(
  raw: unknown,
): Pick<DirectorMilestone, "custodyBlocker"> | Record<string, never> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const value = raw as Record<string, unknown>;
  const attemptId = text(value.attemptId, 96);
  const turnToken = text(value.turnToken, 200);
  const childSessionId = text(value.childSessionId, 200);
  const reason = text(value.reason, 500);
  const phase =
    value.phase === "releasing" ||
    value.phase === "unconfirmed" ||
    value.phase === "released"
      ? value.phase
      : undefined;
  const since = finite(value.since);
  if (
    !attemptId ||
    !turnToken ||
    !childSessionId ||
    !reason ||
    phase === undefined ||
    since === undefined
  ) {
    return {};
  }
  const nodeId = text(value.nodeId, 200);
  const confirmedBy = text(value.confirmedBy, 200);
  return {
    custodyBlocker: {
      attemptId,
      turnToken,
      childSessionId,
      ...(nodeId === undefined ? {} : { nodeId }),
      phase,
      reason,
      ...(confirmedBy === undefined ? {} : { confirmedBy }),
      since,
    },
  };
}

function restoreRepoBaselines(
  raw: unknown,
): Pick<DirectorMilestone, "repoBaselines"> | Record<string, never> {
  if (!Array.isArray(raw)) return {};
  const out: NonNullable<DirectorMilestone["repoBaselines"]> = [];
  for (const entry of raw.slice(0, 8)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const value = entry as Record<string, unknown>;
    const root = text(value.root, 1_000);
    const head = text(value.head, 128);
    const indexFingerprint = text(value.indexFingerprint, 200);
    if (!root || !head || !indexFingerprint) continue;
    out.push({ root, head, indexFingerprint });
  }
  return out.length > 0 ? { repoBaselines: out } : {};
}

/** Validate an optional exact plan artifact; malformed-present fails closed. */
function restoreReviewedPlanArtifact(
  raw: unknown,
):
  | Pick<DirectorMilestone, "reviewedPlanArtifact">
  | { ok: false }
  | Record<string, never> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const value = raw as Record<string, unknown>;
  const artifactPath = text(value.path, 1_000);
  const sha256 = text(value.sha256, 128);
  if (!artifactPath || !sha256 || !/^[a-f0-9]{64}$/i.test(sha256)) {
    // Malformed-present authority grants nothing; the row stays readable but
    // is never executable from the missing proof.
    return {};
  }
  const bodySha256 = text(value.bodySha256, 128);
  return {
    reviewedPlanArtifact: {
      path: artifactPath,
      sha256,
      ...(bodySha256 === undefined ? {} : { bodySha256 }),
    },
  };
}

function restoreAcceptanceManifest(
  raw: unknown,
): Pick<DirectorMilestone, "acceptanceManifest"> | Record<string, never> {
  if (raw === undefined) return {};
  const parsed = parseAcceptanceManifest(raw);
  return parsed.ok ? { acceptanceManifest: parsed.value } : {};
}

function restoreNativeReceipt(
  raw: unknown,
): Pick<DirectorMilestone, "nativeReceipt"> | Record<string, never> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const value = raw as Record<string, unknown>;
  const nativeRunId = text(value.nativeRunId, 96);
  const attemptId = text(value.attemptId, 200);
  const turnToken = text(value.turnToken, 200);
  const sampledAt = finite(value.sampledAt);
  const allAccepted = value.allAccepted === true;
  if (!Array.isArray(value.rows)) return {};
  if (value.rows.length === 0 || value.rows.length > 200) return {};
  const rows: Array<{ ref: string; status: string }> = [];
  for (const entry of value.rows) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return {};
    const row = entry as Record<string, unknown>;
    const ref = text(row.ref, 200);
    const status = text(row.status, 40);
    if (!ref || !status) return {};
    rows.push({ ref, status });
  }
  if (
    !nativeRunId ||
    !attemptId ||
    !turnToken ||
    sampledAt === undefined ||
    !allAccepted
  ) {
    return {};
  }
  // A terminal receipt must be internally consistent: unique refs and every
  // row accepted. A tampered/incoherent receipt is dropped, so the row is
  // readable history but can never authorize acceptance after restore.
  const refs = new Set(rows.map((row) => row.ref));
  if (refs.size !== rows.length) return {};
  if (rows.some((row) => row.status !== "accepted")) return {};
  return {
    nativeReceipt: {
      nativeRunId,
      rows,
      allAccepted,
      attemptId,
      turnToken,
      sampledAt,
    },
  };
}

function restoreRow(
  row: Record<string, unknown>,
  legacy: boolean,
): { ok: true; row: DirectorMilestone } | { ok: false; reason: string } {
  const ref = text(row.ref, 20);
  if (!ref || !/^[1-9][0-9]*$/.test(ref)) {
    return { ok: false, reason: "invalid row ref" };
  }
  const rowText = text(row.text);
  if (!rowText) return { ok: false, reason: `row ${ref} has no text` };
  if (!STATUSES.includes(row.status as DirectorMilestoneStatus)) {
    return { ok: false, reason: `row ${ref} has an invalid status` };
  }
  const status = row.status as DirectorMilestoneStatus;
  // v1 dropped every outcome field and has no attempt history. A v1 OPEN row is
  // kept as interrupted and non-executable until fresh proof arrives; a closed
  // row keeps its recorded disposition as history.
  let open: DirectorMilestoneStatus = status;
  if (legacy) {
    const closed =
      status === "accepted" || status === "skipped" || status === "failed";
    open = closed ? status : "interrupted";
  } else if (isLiveTurnStatus(status)) {
    // A v2 row whose live turn cannot survive the restore is interrupted, never
    // left as a ghost the dispatcher skips. Plan-ready/approved rows keep their
    // executable state and closed dispositions are untouched.
    open = "interrupted";
  }
  // Restore the outcome fields the first codec dropped, with the SAME
  // validators the writers use. v1 never replays them as authority.
  const restoredReport = legacy
    ? undefined
    : (() => {
        const parsed = parseWorkflowReport(row.lastReport);
        return parsed.ok ? parsed.value : undefined;
      })();
  const restoredQuestion = legacy
    ? undefined
    : (() => {
        const parsed = parseWorkflowQuestion(row.openQuestion);
        return parsed.ok ? parsed.value : undefined;
      })();
  const restoredCommitOutcome = legacy
    ? undefined
    : (() => {
        if (!row.commitOutcome || typeof row.commitOutcome !== "object") {
          return undefined;
        }
        const candidate = row.commitOutcome as Record<string, unknown>;
        const state: DirectorCommitOutcome["state"] | undefined =
          candidate.state === "committed" ||
          candidate.state === "uncommitted" ||
          candidate.state === "skipped"
            ? candidate.state
            : undefined;
        const at = finite(candidate.at);
        if (!state || at === undefined) return undefined;
        return {
          state,
          at,
          ...(typeof candidate.reason === "string"
            ? { reason: candidate.reason }
            : {}),
        };
      })();
  const attempts: DirectorAttempt[] = [];
  if (!legacy && Array.isArray(row.attempts)) {
    for (const entry of row.attempts.slice(-DIRECTOR_MAX_ATTEMPTS_PER_ROW)) {
      if (!entry || typeof entry !== "object") continue;
      const candidate = entry as Record<string, unknown>;
      const attemptId = id(candidate.attemptId);
      const role =
        candidate.role === "planner" || candidate.role === "orchestrator"
          ? candidate.role
          : undefined;
      const turnToken = text(candidate.turnToken, 200);
      if (!attemptId || !role || !turnToken) continue;
      const sessionId = text(candidate.sessionId, 200);
      const nodeId = text(candidate.nodeId, 200);
      const sessionFile = text(candidate.sessionFile, 2_000);
      const model = text(candidate.model, 200);
      const failureKind = text(candidate.failureKind, 60);
      attempts.push({
        attemptId,
        role,
        turnToken,
        revision: clampCount(candidate.revision),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(nodeId === undefined ? {} : { nodeId }),
        ...(sessionFile === undefined ? {} : { sessionFile }),
        ...(model === undefined ? {} : { model }),
        ...(failureKind === undefined ? {} : { failureKind }),
        ...(candidate.outcome === "reported" ||
        candidate.outcome === "failed" ||
        candidate.outcome === "aborted" ||
        candidate.outcome === "timeout" ||
        candidate.outcome === "waiting"
          ? { outcome: candidate.outcome }
          : {}),
        ...(clampCount(candidate.resumes) === 0
          ? {}
          : { resumes: clampCount(candidate.resumes) }),
        at: finite(candidate.at) ?? 0,
      });
    }
  }
  const restoredReview = legacy
    ? undefined
    : restoreDirectorReviewRecord(row.review);
  const restoredPreviousPlan = (() => {
    if (legacy || !row.previousPlan || typeof row.previousPlan !== "object") {
      return undefined;
    }
    const value = row.previousPlan as Record<string, unknown>;
    const path = text(value.path, 1_000);
    const hash = text(value.hash, 200);
    return path && hash ? { path, hash } : undefined;
  })();
  const milestoneId =
    typeof row.milestoneId === "string" && row.milestoneId.trim()
      ? row.milestoneId.trim()
      : undefined;
  const needsRevalidation: DirectorMilestone["needsRevalidation"] =
    !legacy && row.needsRevalidation && typeof row.needsRevalidation === "object"
      ? (() => {
          const value = row.needsRevalidation as Record<string, unknown>;
          const revisionId = text(value.revisionId, 80);
          const at = finite(value.at);
          return revisionId && at !== undefined ? { revisionId, at } : undefined;
        })()
      : undefined;
  const restoredPause: DirectorMilestone["pause"] | undefined = legacy
    ? undefined
    : ((): DirectorMilestone["pause"] | undefined => {
        if (!row.pause || typeof row.pause !== "object") return undefined;
        const value = row.pause as Record<string, unknown>;
        const source =
          value.source === "failure" || value.source === "operator"
            ? value.source
            : undefined;
        const kind = text(value.kind, 60);
        const reason = text(value.reason, 500);
        const attemptId = id(value.attemptId) ?? text(value.attemptId, 200);
        const at = finite(value.at);
        if (!source || !kind || !reason || !attemptId || at === undefined) {
          return undefined;
        }
        const turnToken = text(value.turnToken, 200);
        const sessionId = text(value.sessionId, 200);
        const sessionFile = text(value.sessionFile, 2_000);
        const nodeId = text(value.nodeId, 200);
        return {
          source,
          kind,
          reason,
          attemptId,
          at,
          ...(turnToken === undefined ? {} : { turnToken }),
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(sessionFile === undefined ? {} : { sessionFile }),
          ...(nodeId === undefined ? {} : { nodeId }),
        };
      })();
  const restoredLastFailure = legacy
    ? undefined
    : (() => {
        if (!row.lastFailure || typeof row.lastFailure !== "object") {
          return undefined;
        }
        const value = row.lastFailure as Record<string, unknown>;
        const kind = text(value.kind, 60);
        const reason = text(value.reason, 500);
        const at = finite(value.at);
        return kind && reason && at !== undefined
          ? { kind, reason, at }
          : undefined;
      })();
  return {
    ok: true,
    row: {
      ref,
      text: rowText,
      ...(milestoneId === undefined ? {} : { milestoneId }),
      ...(needsRevalidation === undefined ? {} : { needsRevalidation }),
      status: open,
      ...(typeof row.planPath === "string" ? { planPath: row.planPath } : {}),
      ...(typeof row.planHash === "string" ? { planHash: row.planHash } : {}),
      ...(typeof row.planHashBody === "string"
        ? { planHashBody: row.planHashBody }
        : {}),
      ...(legacy ? {} : restoreReviewedPlanArtifact(row.reviewedPlanArtifact)),
      ...(legacy ? {} : restoreAcceptanceManifest(row.acceptanceManifest)),
      ...(typeof row.plannerNodeId === "string"
        ? { plannerNodeId: row.plannerNodeId }
        : {}),
      ...(typeof row.orchestratorNodeId === "string"
        ? { orchestratorNodeId: row.orchestratorNodeId }
        : {}),
      ...(typeof row.orchestratorRunId === "string"
        ? { orchestratorRunId: row.orchestratorRunId }
        : {}),
      ...(typeof row.nativeOrchestratorRunId === "string"
        ? { nativeOrchestratorRunId: row.nativeOrchestratorRunId }
        : {}),
      ...(!legacy && isReviewVerdict(row.reviewVerdict)
        ? { reviewVerdict: row.reviewVerdict }
        : {}),
      ...(restoredReview === undefined ? {} : { review: restoredReview }),
      reviewAttempts: clampCount(row.reviewAttempts),
      reviewRetries: clampCount(row.reviewRetries),
      ...(restoredPreviousPlan === undefined
        ? {}
        : { previousPlan: restoredPreviousPlan }),
      plannerAttempts: clampCount(row.plannerAttempts),
      orchestratorAttempts: clampCount(row.orchestratorAttempts),
      feedbackRounds: clampCount(row.feedbackRounds),
      questions: clampCount(row.questions),
      attempts,
      ...(!legacy && typeof row.currentAttemptId === "string"
        ? { currentAttemptId: row.currentAttemptId }
        : {}),
      ...(!legacy && typeof row.currentTurnToken === "string"
        ? { currentTurnToken: row.currentTurnToken }
        : {}),
      ...(!legacy && typeof row.settlementCursor === "string"
        ? { settlementCursor: row.settlementCursor }
        : {}),
      ...(!legacy && typeof row.consumedTurnToken === "string"
        ? { consumedTurnToken: row.consumedTurnToken }
        : {}),
      ...(!legacy && typeof row.waitingFor === "string"
        ? { waitingFor: row.waitingFor }
        : {}),
      ...(!legacy && finite(row.waitingSince) !== undefined
        ? { waitingSince: finite(row.waitingSince) }
        : {}),
      ...(legacy ? {} : restoreCustodyBlocker(row.custodyBlocker)),
      ...(legacy ? {} : restoreNativeReceipt(row.nativeReceipt)),
      ...(restoredPause === undefined ? {} : { pause: restoredPause }),
      ...(restoredLastFailure === undefined
        ? {}
        : { lastFailure: restoredLastFailure }),
      ...(!legacy && typeof row.recoveryBrief === "string" && row.recoveryBrief.trim()
        ? {
            recoveryBrief: row.recoveryBrief.trim().slice(0, 4_000),
            ...(row.recoveryBriefTarget === "planner" || row.recoveryBriefTarget === "orchestrator"
              ? { recoveryBriefTarget: row.recoveryBriefTarget }
              : {}),
            ...(typeof row.recoveryBriefAttemptId === "string"
              ? { recoveryBriefAttemptId: row.recoveryBriefAttemptId }
              : {}),
            ...(typeof row.recoveryBriefPlanHash === "string"
              ? { recoveryBriefPlanHash: row.recoveryBriefPlanHash }
              : {}),
          }
        : {}),
      ...(!legacy &&
      row.outputLimitRecovery &&
      typeof row.outputLimitRecovery === "object" &&
      typeof (row.outputLimitRecovery as Record<string, unknown>).attemptId === "string" &&
      typeof (row.outputLimitRecovery as Record<string, unknown>).turnToken === "string" &&
      typeof (row.outputLimitRecovery as Record<string, unknown>).at === "number"
        ? {
            outputLimitRecovery: {
              attemptId: String((row.outputLimitRecovery as Record<string, unknown>).attemptId),
              turnToken: String((row.outputLimitRecovery as Record<string, unknown>).turnToken),
              at: Number((row.outputLimitRecovery as Record<string, unknown>).at),
            },
          }
        : {}),
      ...(legacy ? {} : restoreRepoBaselines(row.repoBaselines)),
      ...(!legacy && restoredReport !== undefined
        ? { lastReport: restoredReport }
        : {}),
      ...(!legacy && restoredQuestion !== undefined
        ? { openQuestion: restoredQuestion }
        : {}),
      ...(!legacy && restoredCommitOutcome !== undefined
        ? { commitOutcome: restoredCommitOutcome }
        : {}),
      ...(typeof row.notes === "string" ? { notes: row.notes } : {}),
      ...(finite(row.startedAt) === undefined
        ? {}
        : { startedAt: finite(row.startedAt) }),
      ...(finite(row.endedAt) === undefined
        ? {}
        : { endedAt: finite(row.endedAt) }),
    },
  };
}

/**
 * Decode a persisted Director run. Unknown versions fail closed as
 * `unreadable` with the version, so the caller can surface a diagnostic and
 * refuse to start a fresh run over it.
 */
/**
 * Restore an evaluation without weakening product evidence. A batch id on an
 * ordinary (non-product) Supervisor evaluation is compatibility metadata, not
 * a request for the strict product companion schema. Product runs always use
 * the strict decoder, and a missing product companion can never become a pass.
 */
export function restoreDirectorRunProjectEvaluation(
  raw: unknown,
  productMode: boolean,
): ProjectEvaluation | undefined {
  if (!productMode && raw && typeof raw === "object" && !Array.isArray(raw)) {
    const value = raw as Record<string, unknown>;
    if (typeof value.batchId === "string" && value.product === undefined) {
      const evidence = value.evidence;
      if (Array.isArray(evidence) && evidence.some((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
        const batchId = (entry as Record<string, unknown>).batchId;
        return batchId !== undefined && batchId !== value.batchId;
      })) return undefined;
      const legacy = restoreProjectEvaluation({ ...value, batchId: undefined });
      if (legacy) return { ...legacy, batchId: value.batchId };
    }
  }
  return restoreProjectEvaluation(raw);
}

export function restoreDirectorRunOutcome(
  raw: unknown,
): DirectorRunRestoreOutcome {
  if (raw === undefined || raw === null) return { kind: "none" };
  if (typeof raw !== "object") {
    return { kind: "unreadable", reason: "director run is not an object" };
  }
  const record = raw as Record<string, unknown>;
  const version = finite(record.version);
  const legacy = version === LEGACY_DIRECTOR_RUN_VERSION;
  if (!legacy && version !== DIRECTOR_RUN_VERSION) {
    return {
      kind: "unreadable",
      reason: `unsupported director run version ${String(record.version)}`,
      ...(version === undefined ? {} : { version }),
    };
  }
  const runId = id(record.runId);
  if (!runId) return { kind: "unreadable", reason: "invalid runId" };
  const roadmapPath = text(record.roadmapPath, 1_000);
  if (!roadmapPath) {
    return { kind: "unreadable", reason: "invalid roadmapPath" };
  }
  const roadmapHash = text(record.roadmapHash, 200);
  if (!roadmapHash) {
    return { kind: "unreadable", reason: "invalid roadmapHash" };
  }
  if (record.gate !== "roadmap" && record.gate !== "milestone") {
    return { kind: "unreadable", reason: "invalid gate" };
  }
  if (!PHASES.includes(record.phase as DirectorRunPhase)) {
    return { kind: "unreadable", reason: "invalid phase" };
  }
  if (!Array.isArray(record.rows)) {
    return { kind: "unreadable", reason: "rows must be an array" };
  }
  if (record.rows.length > 50) {
    return { kind: "unreadable", reason: "too many rows" };
  }
  const rows: DirectorMilestone[] = [];
  const seen = new Set<string>();
  for (const entry of record.rows) {
    if (!entry || typeof entry !== "object") {
      return { kind: "unreadable", reason: "invalid row" };
    }
    const restored = restoreRow(entry as Record<string, unknown>, legacy);
    if (!restored.ok) return { kind: "unreadable", reason: restored.reason };
    if (seen.has(restored.row.ref)) {
      return { kind: "unreadable", reason: "invalid or duplicate row ref" };
    }
    seen.add(restored.row.ref);
    rows.push(restored.row);
  }
  const createdAt = finite(record.createdAt);
  const updatedAt = finite(record.updatedAt);
  if (createdAt === undefined || updatedAt === undefined) {
    return { kind: "unreadable", reason: "invalid timestamps" };
  }
  const currentRef =
    typeof record.currentRef === "string" &&
    rows.some((row) => row.ref === record.currentRef)
      ? record.currentRef
      : undefined;
  const phase =
    legacy && record.phase === "ready" ? "ready" : (record.phase as DirectorRunPhase);
  const roadmapArtifact = (() => {
    const raw = record.roadmapArtifact;
    if (!legacy && raw && typeof raw === "object" && !Array.isArray(raw)) {
      const value = raw as Record<string, unknown>;
      const artifactPath = text(value.path, 1_000);
      const sha256 = text(value.sha256, 128);
      if (
        artifactPath &&
        sha256 &&
        /^[a-f0-9]{64}$/i.test(sha256)
      ) {
        return { path: artifactPath, sha256 };
      }
    }
    return undefined;
  })();
  const reviewRequired =
    typeof record.reviewRequired === "boolean"
      ? record.reviewRequired
      : undefined;
  // The project record is authority-bearing: a present but unreadable record
  // never falls back to "no project" (that would reauthorize an older goal).
  const projectOutcome = restoreDirectorProject(record.project);
  if (projectOutcome.kind === "unreadable") {
    return { kind: "unreadable", reason: projectOutcome.reason };
  }
  const project =
    projectOutcome.kind === "restored" ? projectOutcome.project : undefined;
  const roadmapOutcome = restoreRoadmapLog(record.roadmapLog);
  if (roadmapOutcome.kind === "unreadable") {
    return { kind: "unreadable", reason: roadmapOutcome.reason };
  }
  const roadmapLog =
    roadmapOutcome.kind === "restored" ? roadmapOutcome.log : undefined;
  const projectEvaluation = restoreDirectorRunProjectEvaluation(
    record.projectEvaluation,
    project?.productBrief !== undefined,
  );
  const evaluationHistory = Array.isArray(record.evaluationHistory)
    ? record.evaluationHistory
        .map((entry) => restoreDirectorRunProjectEvaluation(
          entry,
          project?.productBrief !== undefined,
        ))
        .filter((entry): entry is ProjectEvaluation => entry !== undefined)
        .slice(-20)
    : undefined;
  const correctiveHistory = Array.isArray(record.correctiveHistory)
    ? (record.correctiveHistory as CorrectiveHistoryEntry[]).slice(-100)
    : undefined;
  let correctiveFinding: CorrectiveFinding | undefined;
  if (record.correctiveFinding !== undefined) {
    correctiveFinding = parseCorrectiveFinding(record.correctiveFinding);
    if (!correctiveFinding) {
      return { kind: "unreadable", reason: "invalid corrective finding" };
    }
  }
  const evaluationAttempts =
    typeof record.evaluationAttempts === "number" &&
    Number.isSafeInteger(record.evaluationAttempts) &&
    record.evaluationAttempts >= 0
      ? record.evaluationAttempts
      : undefined;
  const restoredRun: DirectorRun = {
    version: DIRECTOR_RUN_VERSION,
    runId,
    roadmapPath,
    roadmapHash,
    ...(roadmapArtifact === undefined ? {} : { roadmapArtifact }),
    ...(reviewRequired === undefined ? {} : { reviewRequired }),
    ...(project === undefined ? {} : { project }),
    ...(roadmapLog === undefined ? {} : { roadmapLog }),
    ...(projectEvaluation === undefined ? {} : { projectEvaluation }),
    ...(evaluationHistory === undefined ? {} : { evaluationHistory }),
    ...(correctiveHistory === undefined ? {} : { correctiveHistory }),
    ...(correctiveFinding === undefined ? {} : { correctiveFinding }),
    ...(evaluationAttempts === undefined ? {} : { evaluationAttempts }),
    gate: record.gate,
    phase,
    rows,
    ...(currentRef === undefined ? {} : { currentRef }),
    createdAt,
    updatedAt,
  };
  if (restoredRun.projectEvaluation?.product &&
      !validateProductEvaluationForRun(restoredRun, restoredRun.projectEvaluation).ok) {
    // Keep malformed/substituted product proof as history only. It cannot
    // remain the current complete evaluation after a manifest substitution.
    restoredRun.projectEvaluation = undefined;
    if (restoredRun.phase === "complete") restoredRun.phase = "running";
  }
  if (
    restoredRun.project?.productBrief &&
    restoredRun.phase === "complete" &&
    restoredRun.projectEvaluation?.state !== "complete"
  ) {
    // Product opt-in never downgrades to a legacy no-evaluation success,
    // including when an older record predates the evaluation requirement.
    restoredRun.phase = "running";
  }
  return { kind: "restored", legacy, run: restoredRun };
}

/** Compatibility wrapper: the outcome, narrowed to the validation shape. */
export function restoreDirectorRun(
  raw: unknown,
): DirectorRunValidation<DirectorRun> & { version?: number; legacy?: boolean } {
  const outcome = restoreDirectorRunOutcome(raw);
  if (outcome.kind === "none") {
    return { ok: false, reason: "director run is missing" };
  }
  if (outcome.kind === "unreadable") {
    return {
      ok: false,
      reason: outcome.reason,
      ...(outcome.version === undefined ? {} : { version: outcome.version }),
    };
  }
  return {
    ok: true,
    value: outcome.run,
    ...(outcome.legacy ? { legacy: true } : {}),
  };
}

export { DIRECTOR_PROTOCOL_VERSION };
