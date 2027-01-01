/**
 * Workflow Extension — Director child protocol.
 *
 * The Planner posts a question (or a report) as a custom entry in its OWN
 * session; the Director controller reads the child branch and copies the
 * record onto the milestone. There is no on-disk mailbox and no pruning job.
 *
 * Both records are bounded and validated twice: by the child before it appends
 * and by the parent when it reads. A malformed record fails closed.
 */

import fs from "node:fs";
import {
  parseAcceptanceManifest,
  type AcceptanceManifest,
} from "./acceptance-manifest.ts";

/**
 * v2 adds attempt/turn binding so a settlement is authoritative only for the
 * attempt that produced it. v1 records remain readable as HISTORY ONLY: they
 * never grant progress, authority or a dispatch decision.
 */
export const DIRECTOR_PROTOCOL_VERSION = 2 as const;
export const LEGACY_DIRECTOR_PROTOCOL_VERSION = 1 as const;
export const WORKFLOW_QUESTION_ENTRY = "workflow-child-question";
export const WORKFLOW_REPORT_ENTRY = "workflow-child-report";

export const DIRECTOR_PROTOCOL_LIMITS = {
  /** Questions per questionnaire. */
  maxQuestions: 4,
  /** Options per question. */
  maxOptions: 4,
  maxLabelChars: 200,
  maxContextChars: 4_096,
  maxAnswerChars: 4_096,
  maxSummaryChars: 8_192,
  maxReportRows: 200,
  maxCommitRequests: 50,
  maxCommitPaths: 200,
} as const;

export interface WorkflowQuestionOption {
  label: string;
  description?: string;
}

export interface WorkflowQuestionItem {
  question: string;
  header?: string;
  context?: string;
  options: WorkflowQuestionOption[];
}

export interface WorkflowQuestion {
  version: typeof DIRECTOR_PROTOCOL_VERSION;
  id: string;
  rootSessionId: string;
  /** `nodeId ?? sessionId` of the child that asked. */
  childKey: string;
  role: "planner";
  milestoneRef?: string;
  questions: WorkflowQuestionItem[];
  status: "open" | "answered" | "cancelled" | "expired";
  createdAt: number;
  answeredAt?: number;
  answeredBy?: "director";
  /** v2: the attempt/turn this question belongs to. */
  attemptId?: string;
  turnToken?: string;
}

export interface DirectorCommitRequest {
  version: typeof DIRECTOR_PROTOCOL_VERSION;
  rowRef: string;
  attemptId: string;
  message: string;
  repoRoot: string;
  paths: string[];
  baselineHead: string;
  head: string;
  baselineDirty: string[];
  acceptedAt: number;
}

export type WorkflowReviewFailureKind =
  | "provider"
  | "timeout"
  | "stalled"
  | "bootstrap"
  | "aborted"
  | "shell_guard"
  | "unknown";

export interface WorkflowReviewFailure {
  kind: WorkflowReviewFailureKind;
  reason: string;
  providerError?: string;
  elapsedMs?: number;
  lastEvent?: string;
  at: number;
}

export interface WorkflowReviewModel {
  label: string;
  source?: string;
}

export interface WorkflowReport {
  version: typeof DIRECTOR_PROTOCOL_VERSION;
  id: string;
  rootSessionId: string;
  childKey: string;
  role: "planner" | "orchestrator";
  kind: "plan_ready" | "run_end" | "failed";
  milestoneRef?: string;
  planPath?: string;
  planHash?: string;
  planHashBody?: string;
  reviewVerdict?: "approved" | "rejected" | "off" | "failed";
  reviewFailure?: WorkflowReviewFailure;
  reviewModel?: WorkflowReviewModel;
  summary: string;
  rows?: Array<{ ref: string; status: string }>;
  commitRequests?: DirectorCommitRequest[];
  createdAt: number;
  /** v2: the attempt/turn/revision this report was produced for. */
  attemptId?: string;
  turnToken?: string;
  revision?: number;
  /**
   * Optional exact-provenance extension. Absent on older bound v2 reports,
   * which stay readable history but are not executable under the P1 gates.
   */
  reviewedPlanArtifact?: {
    path: string;
    sha256: string;
    bodySha256?: string;
  };
  /** Versioned reviewed requirements companion; absent means legacy/unverified. */
  acceptanceManifest?: AcceptanceManifest;
  /**
   * Optional terminal projection bound to the native Orchestrator run. Absent
   * on older bound v2 reports (readable history, not acceptance proof under
   * the P1 portal).
   */
  nativeProof?: NativeRunProof;
}

/**
 * One closed-undone row in a terminal native proof (failed reports only).
 *
 * Sourced from the authoritative run record, never from model prose. It is the
 * handoff evidence a Director assessment reads to choose the smallest safe
 * next step; it is never an acceptance claim and never erases accepted rows.
 */
export interface NativeRunDisposedRow {
  ref: string;
  kind: "policy_undone" | "dependency_blocked" | "unresolved";
  /** Where the decision came from: a recorded report or pre-charge facts. */
  basis: "report" | "preflight" | "manual";
  /** Single-line, redacted reason. */
  reason: string;
  remainingChecks?: string[];
  /** The row revision the disposition was decided against. */
  revision: number;
  /** The source attempt, or an explicit null for a preflight disposition. */
  attemptId?: string | null;
  dependsOn?: string[];
}

/**
 * Host-generated terminal projection of the native Orchestrator run.
 *
 * Written by the child host from its own run record, never from model prose.
 * The parent compares it with the roster sampled through the nested run port
 * and persists that comparison as the milestone row's `nativeReceipt`.
 */
export interface NativeRunProof {
  nativeRunId: string;
  rows: Array<{ ref: string; status: string }>;
  allAccepted: boolean;
  /**
   * Optional structured disposition detail for closed-undone rows. Present on
   * failed reports sourced from the authoritative run; absent on older bound
   * reports (readable history) and on success receipts. Explicit compatibility:
   * an old record without it stays valid, and its absence is reported as
   * unknown rather than inferred.
   */
  disposed?: NativeRunDisposedRow[];
}

export type DirectorProtocolValidation<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string };

const CONTROL = /[\u0000-\u001f\u007f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return undefined;
  if (CONTROL.test(trimmed)) return undefined;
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

/** Parse one bounded row roster; absent stays absent, malformed fails. */
function parseRoster(
  raw: unknown,
): DirectorProtocolValidation<Array<{ ref: string; status: string }>> | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return { ok: false, reason: "invalid rows" };
  if (raw.length > DIRECTOR_PROTOCOL_LIMITS.maxReportRows) {
    return { ok: false, reason: "too many report rows" };
  }
  const rows: Array<{ ref: string; status: string }> = [];
  for (const entry of raw) {
    if (!isRecord(entry)) return { ok: false, reason: "invalid row" };
    const ref = text(entry.ref, 200);
    const status = text(entry.status, 40);
    if (!ref || !status) return { ok: false, reason: "invalid row" };
    rows.push({ ref, status });
  }
  return { ok: true, value: rows };
}

/**
 * Parse one structured disposition row from a terminal native proof. Strict:
 * an unknown shape is rejected rather than coerced, and the reason must be a
 * single line (the writer redacts multi-line diagnostics before handoff).
 */
function parseNativeRunDisposedRow(
  raw: unknown,
): NativeRunDisposedRow | undefined {
  if (!isRecord(raw)) return undefined;
  const ref = text(raw.ref, 200);
  if (!ref) return undefined;
  const kinds: readonly string[] = [
    "policy_undone",
    "dependency_blocked",
    "unresolved",
  ];
  if (typeof raw.kind !== "string" || !kinds.includes(raw.kind)) {
    return undefined;
  }
  const basis = raw.basis;
  if (basis !== "report" && basis !== "preflight" && basis !== "manual") {
    return undefined;
  }
  const reason = text(raw.reason, 2_000);
  if (!reason || /[\n\r]/.test(reason)) return undefined;
  let remainingChecks: string[] | undefined;
  if (raw.remainingChecks !== undefined) {
    if (!Array.isArray(raw.remainingChecks)) return undefined;
    remainingChecks = [];
    for (const check of raw.remainingChecks) {
      const value = text(check, 500);
      if (!value) return undefined;
      remainingChecks.push(value);
    }
  }
  const revision = finite(raw.revision);
  if (revision === undefined || revision < 0) return undefined;
  let attemptId: string | null | undefined;
  if (raw.attemptId === null) {
    attemptId = null;
  } else if (raw.attemptId !== undefined) {
    attemptId = text(raw.attemptId, 200);
    if (!attemptId) return undefined;
  }
  let dependsOn: string[] | undefined;
  if (raw.dependsOn !== undefined) {
    if (!Array.isArray(raw.dependsOn)) return undefined;
    dependsOn = [];
    for (const dep of raw.dependsOn) {
      const value = text(dep, 200);
      if (!value) return undefined;
      dependsOn.push(value);
    }
  }
  return {
    ref,
    kind: raw.kind as NativeRunDisposedRow["kind"],
    basis,
    reason,
    ...(remainingChecks === undefined ? {} : { remainingChecks }),
    revision,
    ...(attemptId === undefined ? {} : { attemptId }),
    ...(dependsOn === undefined ? {} : { dependsOn }),
  };
}

function sameRoster(
  left: readonly { ref: string; status: string }[],
  right: readonly { ref: string; status: string }[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every(
    (row, index) =>
      row.ref === right[index]?.ref && row.status === right[index]?.status,
  );
}

function parseOptions(raw: unknown): WorkflowQuestionOption[] | undefined {
  if (!Array.isArray(raw) || raw.length < 2) return undefined;
  if (raw.length > DIRECTOR_PROTOCOL_LIMITS.maxOptions) return undefined;
  const options: WorkflowQuestionOption[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) return undefined;
    const label = text(entry.label, DIRECTOR_PROTOCOL_LIMITS.maxLabelChars);
    if (!label) return undefined;
    const description =
      entry.description === undefined
        ? undefined
        : text(entry.description, DIRECTOR_PROTOCOL_LIMITS.maxContextChars);
    if (entry.description !== undefined && !description) return undefined;
    options.push({
      label,
      ...(description === undefined ? {} : { description }),
    });
  }
  return options;
}

function parseQuestionItem(
  raw: unknown,
): WorkflowQuestionItem | undefined {
  if (!isRecord(raw)) return undefined;
  const question = text(raw.question, DIRECTOR_PROTOCOL_LIMITS.maxContextChars);
  if (!question) return undefined;
  const options = parseOptions(raw.options);
  if (!options) return undefined;
  const header =
    raw.header === undefined
      ? undefined
      : text(raw.header, DIRECTOR_PROTOCOL_LIMITS.maxLabelChars);
  if (raw.header !== undefined && !header) return undefined;
  const context =
    raw.context === undefined
      ? undefined
      : text(raw.context, DIRECTOR_PROTOCOL_LIMITS.maxContextChars);
  if (raw.context !== undefined && !context) return undefined;
  return {
    question,
    ...(header === undefined ? {} : { header }),
    ...(context === undefined ? {} : { context }),
    options,
  };
}

export function parseWorkflowQuestion(
  raw: unknown,
): DirectorProtocolValidation<WorkflowQuestion> {
  if (!isRecord(raw)) return { ok: false, reason: "question must be an object" };
  if (raw.version !== DIRECTOR_PROTOCOL_VERSION) {
    return {
      ok: false,
      reason:
        raw.version === LEGACY_DIRECTOR_PROTOCOL_VERSION
          ? "question version 1 is history only; it is not authoritative"
          : `unsupported question version ${String(raw.version)}`,
    };
  }
  const questionId = id(raw.id);
  if (!questionId) return { ok: false, reason: "invalid question id" };
  const rootSessionId = id(raw.rootSessionId);
  if (!rootSessionId) return { ok: false, reason: "invalid rootSessionId" };
  const childKey = id(raw.childKey);
  if (!childKey) return { ok: false, reason: "invalid childKey" };
  if (raw.role !== "planner") return { ok: false, reason: "invalid question role" };
  const milestoneRef =
    raw.milestoneRef === undefined ? undefined : text(raw.milestoneRef, 200);
  if (raw.milestoneRef !== undefined && !milestoneRef) {
    return { ok: false, reason: "invalid milestoneRef" };
  }
  if (!Array.isArray(raw.questions) || raw.questions.length === 0) {
    return { ok: false, reason: "questions must be a non-empty array" };
  }
  if (raw.questions.length > DIRECTOR_PROTOCOL_LIMITS.maxQuestions) {
    return {
      ok: false,
      reason: `at most ${DIRECTOR_PROTOCOL_LIMITS.maxQuestions} questions are allowed`,
    };
  }
  const questions: WorkflowQuestionItem[] = [];
  for (const entry of raw.questions) {
    const parsed = parseQuestionItem(entry);
    if (!parsed) return { ok: false, reason: "invalid question item" };
    questions.push(parsed);
  }
  const status = raw.status;
  if (
    status !== "open" &&
    status !== "answered" &&
    status !== "cancelled" &&
    status !== "expired"
  ) {
    return { ok: false, reason: "invalid question status" };
  }
  const createdAt = finite(raw.createdAt);
  if (createdAt === undefined) return { ok: false, reason: "invalid createdAt" };
  const answeredAt =
    raw.answeredAt === undefined ? undefined : finite(raw.answeredAt);
  if (raw.answeredAt !== undefined && answeredAt === undefined) {
    return { ok: false, reason: "invalid answeredAt" };
  }
  if (raw.answeredBy !== undefined && raw.answeredBy !== "director") {
    return { ok: false, reason: "invalid answeredBy" };
  }
  const attemptId =
    raw.attemptId === undefined ? undefined : id(raw.attemptId);
  if (raw.attemptId !== undefined && !attemptId) {
    return { ok: false, reason: "invalid attemptId" };
  }
  const turnToken =
    raw.turnToken === undefined ? undefined : text(raw.turnToken, 200);
  if (raw.turnToken !== undefined && !turnToken) {
    return { ok: false, reason: "invalid turnToken" };
  }
  return {
    ok: true,
    value: {
      version: DIRECTOR_PROTOCOL_VERSION,
      id: questionId,
      rootSessionId,
      childKey,
      role: "planner",
      ...(milestoneRef === undefined ? {} : { milestoneRef }),
      questions,
      status,
      createdAt,
      ...(answeredAt === undefined ? {} : { answeredAt }),
      ...(raw.answeredBy === "director" ? { answeredBy: "director" as const } : {}),
      ...(attemptId === undefined ? {} : { attemptId }),
      ...(turnToken === undefined ? {} : { turnToken }),
    },
  };
}

function parseCommitRequest(
  raw: unknown,
): DirectorCommitRequest | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.version !== DIRECTOR_PROTOCOL_VERSION) return undefined;
  const rowRef = text(raw.rowRef, 200);
  const attemptId = text(raw.attemptId, 200);
  const message = text(raw.message, 500);
  const repoRoot = text(raw.repoRoot, 1_000);
  const baselineHead = text(raw.baselineHead, 200);
  const head = text(raw.head, 200);
  if (!rowRef || !attemptId || !message || !repoRoot || !baselineHead || !head) {
    return undefined;
  }
  if (!Array.isArray(raw.paths) || raw.paths.length === 0) return undefined;
  if (raw.paths.length > DIRECTOR_PROTOCOL_LIMITS.maxCommitPaths) return undefined;
  const paths: string[] = [];
  for (const entry of raw.paths) {
    const value = text(entry, 1_000);
    if (!value) return undefined;
    paths.push(value);
  }
  const baselineDirtyRaw = raw.baselineDirty;
  if (baselineDirtyRaw !== undefined && !Array.isArray(baselineDirtyRaw)) {
    return undefined;
  }
  const baselineDirty: string[] = [];
  for (const entry of baselineDirtyRaw ?? []) {
    const value = text(entry, 1_000);
    if (!value) return undefined;
    if (baselineDirty.length >= DIRECTOR_PROTOCOL_LIMITS.maxCommitPaths) {
      return undefined;
    }
    baselineDirty.push(value);
  }
  const acceptedAt = finite(raw.acceptedAt);
  if (acceptedAt === undefined) return undefined;
  return {
    version: DIRECTOR_PROTOCOL_VERSION,
    rowRef,
    attemptId,
    message,
    repoRoot,
    paths,
    baselineHead,
    head,
    baselineDirty,
    acceptedAt,
  };
}

export function parseWorkflowReport(
  raw: unknown,
): DirectorProtocolValidation<WorkflowReport> {
  if (!isRecord(raw)) return { ok: false, reason: "report must be an object" };
  if (raw.version !== DIRECTOR_PROTOCOL_VERSION) {
    return {
      ok: false,
      reason:
        raw.version === LEGACY_DIRECTOR_PROTOCOL_VERSION
          ? "report version 1 is history only; it is not authoritative"
          : `unsupported report version ${String(raw.version)}`,
    };
  }
  const reportId = id(raw.id);
  if (!reportId) return { ok: false, reason: "invalid report id" };
  const rootSessionId = id(raw.rootSessionId);
  if (!rootSessionId) return { ok: false, reason: "invalid rootSessionId" };
  const childKey = id(raw.childKey);
  if (!childKey) return { ok: false, reason: "invalid childKey" };
  if (raw.role !== "planner" && raw.role !== "orchestrator") {
    return { ok: false, reason: "invalid report role" };
  }
  if (raw.kind !== "plan_ready" && raw.kind !== "run_end" && raw.kind !== "failed") {
    return { ok: false, reason: "invalid report kind" };
  }
  const summary = text(raw.summary, DIRECTOR_PROTOCOL_LIMITS.maxSummaryChars);
  if (!summary) return { ok: false, reason: "invalid summary" };
  const milestoneRef =
    raw.milestoneRef === undefined ? undefined : text(raw.milestoneRef, 200);
  if (raw.milestoneRef !== undefined && !milestoneRef) {
    return { ok: false, reason: "invalid milestoneRef" };
  }
  const planPath =
    raw.planPath === undefined ? undefined : text(raw.planPath, 1_000);
  if (raw.planPath !== undefined && !planPath) {
    return { ok: false, reason: "invalid planPath" };
  }
  const planHash =
    raw.planHash === undefined ? undefined : text(raw.planHash, 200);
  if (raw.planHash !== undefined && !planHash) {
    return { ok: false, reason: "invalid planHash" };
  }
  const planHashBody =
    raw.planHashBody === undefined ? undefined : text(raw.planHashBody, 200);
  if (raw.planHashBody !== undefined && !planHashBody) {
    return { ok: false, reason: "invalid planHashBody" };
  }
  const reviewVerdict = raw.reviewVerdict;
  if (
    reviewVerdict !== undefined &&
    reviewVerdict !== "approved" &&
    reviewVerdict !== "rejected" &&
    reviewVerdict !== "off" &&
    reviewVerdict !== "failed"
  ) {
    return { ok: false, reason: "invalid reviewVerdict" };
  }
  let reviewFailure: WorkflowReviewFailure | undefined;
  if (raw.reviewFailure !== undefined) {
    if (!isRecord(raw.reviewFailure)) {
      return { ok: false, reason: "invalid reviewFailure" };
    }
    const failure = raw.reviewFailure;
    const kinds: readonly WorkflowReviewFailureKind[] = [
      "provider",
      "timeout",
      "stalled",
      "bootstrap",
      "aborted",
      "shell_guard",
      "unknown",
    ];
    const kind =
      typeof failure.kind === "string" &&
      (kinds as readonly string[]).includes(failure.kind)
        ? (failure.kind as WorkflowReviewFailureKind)
        : undefined;
    const reason = text(failure.reason, 2_000);
    const at = finite(failure.at);
    if (!kind || !reason || at === undefined) {
      return { ok: false, reason: "invalid reviewFailure" };
    }
    const providerError =
      failure.providerError === undefined
        ? undefined
        : text(failure.providerError, 2_000);
    if (failure.providerError !== undefined && !providerError) {
      return { ok: false, reason: "invalid reviewFailure.providerError" };
    }
    const elapsedMs =
      failure.elapsedMs === undefined ? undefined : finite(failure.elapsedMs);
    if (failure.elapsedMs !== undefined && elapsedMs === undefined) {
      return { ok: false, reason: "invalid reviewFailure.elapsedMs" };
    }
    const lastEvent =
      failure.lastEvent === undefined
        ? undefined
        : text(failure.lastEvent, 120);
    if (failure.lastEvent !== undefined && !lastEvent) {
      return { ok: false, reason: "invalid reviewFailure.lastEvent" };
    }
    reviewFailure = {
      kind,
      reason,
      at,
      ...(providerError === undefined ? {} : { providerError }),
      ...(elapsedMs === undefined ? {} : { elapsedMs }),
      ...(lastEvent === undefined ? {} : { lastEvent }),
    };
  }
  let reviewModel: WorkflowReviewModel | undefined;
  if (raw.reviewModel !== undefined) {
    if (!isRecord(raw.reviewModel)) {
      return { ok: false, reason: "invalid reviewModel" };
    }
    const label = text(raw.reviewModel.label, 200);
    const source =
      raw.reviewModel.source === undefined
        ? undefined
        : text(raw.reviewModel.source, 200);
    if (!label || (raw.reviewModel.source !== undefined && !source)) {
      return { ok: false, reason: "invalid reviewModel" };
    }
    reviewModel = { label, ...(source === undefined ? {} : { source }) };
  }
  const rows = parseRoster(raw.rows);
  if (rows !== undefined && !rows.ok) return rows;
  let reviewedPlanArtifact: WorkflowReport["reviewedPlanArtifact"];
  if (raw.reviewedPlanArtifact !== undefined) {
    if (!isRecord(raw.reviewedPlanArtifact)) {
      return { ok: false, reason: "invalid reviewedPlanArtifact" };
    }
    const artifactPath = text(raw.reviewedPlanArtifact.path, 1_000);
    const sha256 = text(raw.reviewedPlanArtifact.sha256, 200);
    const bodySha256 =
      raw.reviewedPlanArtifact.bodySha256 === undefined
        ? undefined
        : text(raw.reviewedPlanArtifact.bodySha256, 200);
    if (
      !artifactPath ||
      !sha256 ||
      (raw.reviewedPlanArtifact.bodySha256 !== undefined && !bodySha256)
    ) {
      return { ok: false, reason: "invalid reviewedPlanArtifact" };
    }
    reviewedPlanArtifact = {
      path: artifactPath,
      sha256,
      ...(bodySha256 === undefined ? {} : { bodySha256 }),
    };
  }
  let acceptanceManifest: AcceptanceManifest | undefined;
  if (raw.acceptanceManifest !== undefined) {
    const parsedManifest = parseAcceptanceManifest(raw.acceptanceManifest);
    if (!parsedManifest.ok) return { ok: false, reason: parsedManifest.reason };
    acceptanceManifest = parsedManifest.value;
  }
  let nativeProof: NativeRunProof | undefined;
  if (raw.nativeProof !== undefined) {
    if (!isRecord(raw.nativeProof)) {
      return { ok: false, reason: "invalid nativeProof" };
    }
    const nativeRunId = id(raw.nativeProof.nativeRunId);
    const proofRows = parseRoster(raw.nativeProof.rows);
    if (!nativeRunId || proofRows === undefined) {
      return { ok: false, reason: "invalid nativeProof" };
    }
    if (!proofRows.ok) return proofRows;
    if (typeof raw.nativeProof.allAccepted !== "boolean") {
      return { ok: false, reason: "invalid nativeProof.allAccepted" };
    }
    let disposed: NativeRunDisposedRow[] | undefined;
    if (raw.nativeProof.disposed !== undefined) {
      if (!Array.isArray(raw.nativeProof.disposed)) {
        return { ok: false, reason: "invalid nativeProof.disposed" };
      }
      if (
        raw.nativeProof.disposed.length >
        DIRECTOR_PROTOCOL_LIMITS.maxReportRows
      ) {
        return { ok: false, reason: "too many nativeProof.disposed rows" };
      }
      disposed = [];
      for (const entry of raw.nativeProof.disposed) {
        const parsed = parseNativeRunDisposedRow(entry);
        if (!parsed) {
          return { ok: false, reason: "invalid nativeProof.disposed entry" };
        }
        disposed.push(parsed);
      }
    }
    nativeProof = {
      nativeRunId,
      rows: proofRows.value,
      allAccepted: raw.nativeProof.allAccepted,
      ...(disposed === undefined ? {} : { disposed }),
    };
  }
  let commitRequests: DirectorCommitRequest[] | undefined;
  if (raw.commitRequests !== undefined) {
    if (!Array.isArray(raw.commitRequests)) {
      return { ok: false, reason: "invalid commitRequests" };
    }
    if (raw.commitRequests.length > DIRECTOR_PROTOCOL_LIMITS.maxCommitRequests) {
      return { ok: false, reason: "too many commit requests" };
    }
    commitRequests = [];
    for (const entry of raw.commitRequests) {
      const parsed = parseCommitRequest(entry);
      if (!parsed) return { ok: false, reason: "invalid commit request" };
      commitRequests.push(parsed);
    }
  }
  const createdAt = finite(raw.createdAt);
  if (createdAt === undefined) return { ok: false, reason: "invalid createdAt" };
  const attemptId =
    raw.attemptId === undefined ? undefined : id(raw.attemptId);
  if (raw.attemptId !== undefined && !attemptId) {
    return { ok: false, reason: "invalid attemptId" };
  }
  const turnToken =
    raw.turnToken === undefined ? undefined : text(raw.turnToken, 200);
  if (raw.turnToken !== undefined && !turnToken) {
    return { ok: false, reason: "invalid turnToken" };
  }
  const revision =
    raw.revision === undefined ? undefined : finite(raw.revision);
  if (raw.revision !== undefined && (revision === undefined || revision < 0)) {
    return { ok: false, reason: "invalid revision" };
  }
  return {
    ok: true,
    value: {
      version: DIRECTOR_PROTOCOL_VERSION,
      id: reportId,
      rootSessionId,
      childKey,
      role: raw.role,
      kind: raw.kind,
      ...(milestoneRef === undefined ? {} : { milestoneRef }),
      ...(planPath === undefined ? {} : { planPath }),
      ...(planHash === undefined ? {} : { planHash }),
      ...(planHashBody === undefined ? {} : { planHashBody }),
      ...(reviewVerdict === undefined ? {} : { reviewVerdict }),
      ...(reviewFailure === undefined ? {} : { reviewFailure }),
      ...(reviewModel === undefined ? {} : { reviewModel }),
      summary,
      ...(rows === undefined ? {} : { rows: rows.value }),
      ...(commitRequests === undefined ? {} : { commitRequests }),
      createdAt,
      ...(attemptId === undefined ? {} : { attemptId }),
      ...(turnToken === undefined ? {} : { turnToken }),
      ...(revision === undefined ? {} : { revision }),
      ...(reviewedPlanArtifact === undefined ? {} : { reviewedPlanArtifact }),
      ...(acceptanceManifest === undefined ? {} : { acceptanceManifest }),
      ...(nativeProof === undefined ? {} : { nativeProof }),
    },
  };
}

/**
 * Validate one answer per question. An answer that exactly matches an offered
 * label is kept as that label; any other non-empty text is a deliberate free
 * text answer. The count must match; a short/extra list fails closed.
 */
export function validateQuestionAnswers(
  question: WorkflowQuestion,
  answers: readonly unknown[],
): DirectorProtocolValidation<string[]> {
  if (answers.length !== question.questions.length) {
    return {
      ok: false,
      reason: `expected ${question.questions.length} answer(s), got ${answers.length}`,
    };
  }
  const normalized: string[] = [];
  for (let index = 0; index < answers.length; index += 1) {
    const value = text(answers[index], DIRECTOR_PROTOCOL_LIMITS.maxAnswerChars);
    if (!value) return { ok: false, reason: `invalid answer ${index + 1}` };
    normalized.push(value);
  }
  return { ok: true, value: normalized };
}

/** Build and validate a new open question for the milestone record. */
export function buildWorkflowQuestion(input: {
  id: string;
  rootSessionId: string;
  childKey: string;
  milestoneRef?: string;
  questions: readonly WorkflowQuestionItem[];
  createdAt: number;
  attemptId?: string;
  turnToken?: string;
}): WorkflowQuestion {
  const parsed = parseWorkflowQuestion({
    version: DIRECTOR_PROTOCOL_VERSION,
    id: input.id,
    rootSessionId: input.rootSessionId,
    childKey: input.childKey,
    role: "planner",
    ...(input.milestoneRef === undefined ? {} : { milestoneRef: input.milestoneRef }),
    questions: input.questions,
    status: "open",
    createdAt: input.createdAt,
    ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
    ...(input.turnToken === undefined ? {} : { turnToken: input.turnToken }),
  });
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

/**
 * True only when a terminal report proves every nested row was ACCEPTED. An
 * undone/disposed row is closed but not accepted, so it cannot settle a
 * Director milestone as complete.
 */
export function reportRowsAllAccepted(report: WorkflowReport): boolean {
  if (report.kind !== "run_end") return false;
  const rows = report.rows ?? [];
  if (rows.length === 0) return false;
  return rows.every((row) => row.status === "accepted");
}

/**
 * Identity of one terminal report the Orchestrator writes for its native run.
 * Dedupe is by this exact identity, never by a run-id prefix: a prior
 * `failed` backstop must not hide a later valid recovered `run_end`, and a
 * late duplicate from an old turn is not mistaken for the current one.
 */
export interface TerminalReportIdentity {
  runId: string;
  kind: "run_end" | "failed";
  attemptId?: string;
  turnToken?: string;
  revision?: number;
}

/** True only when the exact same terminal receipt was already written. */
export function isDuplicateTerminalReport(
  existing: readonly TerminalReportIdentity[],
  next: TerminalReportIdentity,
): boolean {
  return existing.some(
    (entry) =>
      entry.runId === next.runId &&
      entry.attemptId === next.attemptId &&
      entry.turnToken === next.turnToken &&
      entry.revision === next.revision &&
      (entry.kind === "run_end" ||
        (entry.kind === "failed" && next.kind === "failed")),
  );
}

/**
 * Validate a terminal native proof against every authority the parent has:
 * the joined native run id, the roster it sampled through the nested port and
 * the report's own roster. Missing or mismatched proof is refused; it is never
 * inferred from prose or from a subset.
 */
export function validateNativeRunProof(input: {
  proof: NativeRunProof | undefined;
  /** Exact joined native run identity. Absence is a refusal, not a wildcard. */
  expectedRunId: string;
  /** Independently read native state. Absence is a tracking failure. */
  observed: {
    nativeRunId: string;
    rows: Array<{ ref: string; status: string }>;
    allAccepted: boolean;
  };
  reportRows: Array<{ ref: string; status: string }>;
}): DirectorProtocolValidation<NativeRunProof> {
  const proof = input.proof;
  if (!proof) return { ok: false, reason: "native proof is missing" };
  if (!input.expectedRunId) {
    return { ok: false, reason: "no joined native run identity" };
  }
  if (proof.nativeRunId !== input.expectedRunId) {
    return { ok: false, reason: "native proof belongs to another run" };
  }
  if (proof.nativeRunId !== input.observed.nativeRunId) {
    return { ok: false, reason: "native proof does not match the observed run" };
  }
  if (!sameRoster(proof.rows, input.observed.rows)) {
    return { ok: false, reason: "native proof does not match the observed roster" };
  }
  if (proof.allAccepted !== input.observed.allAccepted) {
    return { ok: false, reason: "native proof contradicts the observed outcome" };
  }
  if (input.observed.rows.length === 0) {
    return { ok: false, reason: "the observed native roster is empty" };
  }
  if (!sameRoster(proof.rows, input.reportRows)) {
    return { ok: false, reason: "native proof does not match the report roster" };
  }
  if (proof.rows.length === 0) {
    return { ok: false, reason: "native proof has no rows" };
  }
  const refs = new Set(proof.rows.map((row) => row.ref));
  if (refs.size !== proof.rows.length) {
    return { ok: false, reason: "native proof has duplicate rows" };
  }
  if (!proof.allAccepted) {
    return { ok: false, reason: "native proof is not fully accepted" };
  }
  const undone = proof.rows.find((row) => row.status !== "accepted");
  if (undone) {
    return {
      ok: false,
      reason: `native proof row ${undone.ref} is ${undone.status}, not accepted`,
    };
  }
  return { ok: true, value: proof };
}

/**
 * Validate the native evidence of a FAILED terminal report. Unlike the success
 * validator this never requires full acceptance: a closed incomplete outcome
 * must prove `allAccepted=false`, a terminal native run, unique refs and a
 * roster that agrees across the joined native id, the independently observed
 * roster and the report's own roster. A typed failed start without a roster has
 * no native run to prove; the caller records that case separately rather than
 * through this roster proof.
 */
export function validateNativeFailureProof(input: {
  proof: NativeRunProof | undefined;
  /** Exact joined native run identity. Absence is a refusal, not a wildcard. */
  expectedRunId: string;
  /** Independently read native state. Absence is a tracking failure. */
  observed: {
    nativeRunId: string;
    rows: Array<{ ref: string; status: string }>;
    allAccepted: boolean;
    /** The native run must be terminal for a delivered failure. */
    terminal: boolean;
  };
  reportRows: Array<{ ref: string; status: string }>;
}): DirectorProtocolValidation<NativeRunProof> {
  const proof = input.proof;
  if (!proof) return { ok: false, reason: "native proof is missing" };
  if (!input.expectedRunId) {
    return { ok: false, reason: "no joined native run identity" };
  }
  if (proof.nativeRunId !== input.expectedRunId) {
    return { ok: false, reason: "native proof belongs to another run" };
  }
  if (proof.nativeRunId !== input.observed.nativeRunId) {
    return { ok: false, reason: "native proof does not match the observed run" };
  }
  if (!sameRoster(proof.rows, input.observed.rows)) {
    return { ok: false, reason: "native proof does not match the observed roster" };
  }
  if (!sameRoster(proof.rows, input.reportRows)) {
    return { ok: false, reason: "native proof does not match the report roster" };
  }
  if (proof.rows.length === 0) {
    return { ok: false, reason: "native proof has no rows" };
  }
  const refs = new Set(proof.rows.map((row) => row.ref));
  if (refs.size !== proof.rows.length) {
    return { ok: false, reason: "native proof has duplicate rows" };
  }
  // A closed incomplete outcome is never a success receipt: the observed
  // roster is not fully accepted, the proof agrees, and the native run is
  // terminal (the report is a handoff, not a running claim).
  if (input.observed.allAccepted !== false) {
    return {
      ok: false,
      reason: "a failed report must observe a non-accepted roster",
    };
  }
  if (proof.allAccepted !== input.observed.allAccepted) {
    return {
      ok: false,
      reason: "native proof contradicts the observed outcome",
    };
  }
  if (!input.observed.terminal) {
    return {
      ok: false,
      reason: "the native run is not terminal for a failed report",
    };
  }
  return { ok: true, value: proof };
}

/** The newest open question for one child, if any. */
export function findOpenQuestion(
  entries: readonly unknown[],
  childKey: string,
): WorkflowQuestion | undefined {
  const closedIds = new Set<string>();
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    if (entry.type !== "custom" || entry.customType !== WORKFLOW_QUESTION_ENTRY) continue;
    const parsed = parseWorkflowQuestion(entry.data);
    if (parsed.ok && parsed.value.childKey === childKey && parsed.value.status !== "open") {
      closedIds.add(parsed.value.id);
    }
  }
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isRecord(entry)) continue;
    if (entry.type !== "custom" || entry.customType !== WORKFLOW_QUESTION_ENTRY) {
      continue;
    }
    const parsed = parseWorkflowQuestion(entry.data);
    if (
      parsed.ok &&
      parsed.value.childKey === childKey &&
      parsed.value.status === "open" &&
      !closedIds.has(parsed.value.id)
    ) {
      return parsed.value;
    }
  }
  return undefined;
}

/** Validate one bounded commit request (the nested orchestrator's handoff). */
export function parseDirectorCommitRequest(
  raw: unknown,
): DirectorProtocolValidation<DirectorCommitRequest> {
  const parsed = parseCommitRequest(raw);
  return parsed
    ? { ok: true, value: parsed }
    : { ok: false, reason: "invalid commit request" };
}
export function buildWorkflowReport(input: {
  id: string;
  rootSessionId: string;
  childKey: string;
  role: "planner" | "orchestrator";
  kind: "plan_ready" | "run_end" | "failed";
  milestoneRef?: string;
  planPath?: string;
  planHash?: string;
  planHashBody?: string;
  reviewVerdict?: "approved" | "rejected" | "off" | "failed";
  reviewFailure?: WorkflowReviewFailure;
  reviewModel?: WorkflowReviewModel;
  summary: string;
  rows?: Array<{ ref: string; status: string }>;
  commitRequests?: DirectorCommitRequest[];
  createdAt: number;
  attemptId?: string;
  turnToken?: string;
  revision?: number;
  reviewedPlanArtifact?: WorkflowReport["reviewedPlanArtifact"];
  acceptanceManifest?: WorkflowReport["acceptanceManifest"];
  nativeProof?: NativeRunProof;
}): WorkflowReport {
  const parsed = parseWorkflowReport({
    version: DIRECTOR_PROTOCOL_VERSION,
    ...input,
  });
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

export type DirectorChildSettlementRecord =
  | { kind: "question"; question: WorkflowQuestion; entryId?: string }
  | { kind: "report"; report: WorkflowReport; entryId?: string }
  /** A v1 record: readable history, never progress or authority. */
  | { kind: "legacy"; recordKind: "question" | "report"; version: number; entryId?: string }
  /** A recognized record whose version this runtime cannot read. */
  | { kind: "unsupported"; recordKind: "question" | "report"; version: number; entryId?: string }
  | { kind: "malformed"; recordKind: "question" | "report"; reason: string; entryId?: string };

function entryIdOf(entry: Record<string, unknown>): string | undefined {
  return typeof entry.id === "string" && entry.id.trim() ? entry.id : undefined;
}

function recordKindOf(
  entry: Record<string, unknown>,
): "question" | "report" | undefined {
  if (entry.customType === WORKFLOW_QUESTION_ENTRY) return "question";
  if (entry.customType === WORKFLOW_REPORT_ENTRY) return "report";
  return undefined;
}

function settlementFromEntry(
  entry: Record<string, unknown>,
): DirectorChildSettlementRecord | undefined {
  const recordKind = recordKindOf(entry);
  if (recordKind === undefined) return undefined;
  const entryId = entryIdOf(entry);
  const data = isRecord(entry.data) ? entry.data : undefined;
  const version = data ? finite(data.version) : undefined;
  if (recordKind === "question") {
    const parsed = parseWorkflowQuestion(entry.data);
    if (parsed.ok) {
      return { kind: "question", question: parsed.value, ...(entryId === undefined ? {} : { entryId }) };
    }
    if (version === LEGACY_DIRECTOR_PROTOCOL_VERSION) {
      return { kind: "legacy", recordKind, version, ...(entryId === undefined ? {} : { entryId }) };
    }
    if (version !== undefined && version !== DIRECTOR_PROTOCOL_VERSION) {
      return { kind: "unsupported", recordKind, version, ...(entryId === undefined ? {} : { entryId }) };
    }
    return { kind: "malformed", recordKind, reason: parsed.reason, ...(entryId === undefined ? {} : { entryId }) };
  }
  const parsed = parseWorkflowReport(entry.data);
  if (parsed.ok) {
    return { kind: "report", report: parsed.value, ...(entryId === undefined ? {} : { entryId }) };
  }
  if (version === LEGACY_DIRECTOR_PROTOCOL_VERSION) {
    return { kind: "legacy", recordKind, version, ...(entryId === undefined ? {} : { entryId }) };
  }
  if (version !== undefined && version !== DIRECTOR_PROTOCOL_VERSION) {
    return { kind: "unsupported", recordKind, version, ...(entryId === undefined ? {} : { entryId }) };
  }
  return { kind: "malformed", recordKind, reason: parsed.reason, ...(entryId === undefined ? {} : { entryId }) };
}

/**
 * Read the newest recognized settlement after a cursor.
 *
 * `entries` is the child's ACTIVE branch (captured through the live child
 * handle), not a whole-file scan. `afterEntryId` is the last entry the parent
 * already consumed, so an answered question or an earlier report is never
 * re-read as fresh progress. A malformed line is skipped; a record whose
 * version this runtime cannot read is surfaced as `unsupported`, never as
 * "no report".
 */
export function readDirectorChildSettlementFrom(
  entries: readonly unknown[],
  input?: { afterEntryId?: string },
): DirectorChildSettlementRecord | undefined {
  let start = 0;
  if (input?.afterEntryId) {
    const index = entries.findIndex(
      (entry) =>
        isRecord(entry) &&
        entryIdOf(entry) === input.afterEntryId,
    );
    if (index >= 0) start = index + 1;
  }
  // Answered/cancelled/expired tombstones close the matching open question
  // even when the original open entry is older than the tombstone. The newest
  // disposition for one question id wins.
  const closedQuestionIds = new Set<string>();
  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== WORKFLOW_QUESTION_ENTRY) {
      continue;
    }
    const parsed = parseWorkflowQuestion(entry.data);
    if (parsed.ok && parsed.value.status !== "open") {
      closedQuestionIds.add(parsed.value.id);
    }
  }
  for (let index = entries.length - 1; index >= start; index -= 1) {
    const entry = entries[index];
    if (!isRecord(entry)) continue;
    const settlement = settlementFromEntry(entry);
    if (!settlement) continue;
    if (settlement.kind === "question") {
      if (settlement.question.status !== "open") continue;
      if (closedQuestionIds.has(settlement.question.id)) continue;
    }
    return settlement;
  }
  return undefined;
}

/** The entry id a parent may pass as `afterEntryId` next time. */
export function settlementCursor(
  entries: readonly unknown[],
): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isRecord(entry)) continue;
    const id = entryIdOf(entry);
    if (id) return id;
  }
  return undefined;
}

export type DirectorSettlementClass =
  | "current"
  | "stale_attempt"
  | "duplicate_turn"
  | "wrong_role"
  | "wrong_child"
  | "wrong_milestone"
  | "wrong_kind"
  | "unbound"
  | "legacy"
  | "unsupported"
  | "malformed";

export interface DirectorSettlementExpectation {
  rootSessionId: string;
  milestoneRef?: string;
  /** The child this attempt is bound to (`nodeId ?? sessionId`). */
  childKey?: string;
  role: "planner" | "orchestrator";
  attemptId: string;
  turnToken: string;
  /** The last turn token already consumed for this attempt, if any. */
  consumedTurnToken?: string;
  /** Report kinds that may settle this phase. */
  kinds: ReadonlyArray<WorkflowReport["kind"]>;
}

/**
 * Decide whether a settlement belongs to the CURRENT attempt/turn. Pure: the
 * caller persists the admission and passes the expected identity. The same
 * stale/duplicate distinction Orchestrator rows use, without its evidence rules.
 */
export function classifyDirectorSettlement(
  record: DirectorChildSettlementRecord | undefined,
  expected: DirectorSettlementExpectation,
): DirectorSettlementClass | "none" {
  if (!record) return "none";
  if (record.kind === "legacy") return "legacy";
  if (record.kind === "unsupported") return "unsupported";
  if (record.kind === "malformed") return "malformed";
  const value = record.kind === "question" ? record.question : record.report;
  if (value.rootSessionId !== expected.rootSessionId) return "wrong_role";
  if (expected.childKey !== undefined && value.childKey !== expected.childKey) {
    return "wrong_child";
  }
  if (record.kind === "question") {
    if (record.question.role !== "planner") return "wrong_role";
  } else if (record.report.role !== expected.role) {
    return "wrong_role";
  }
  // A scoped expectation requires the record to name that milestone. An absent
  // milestone on a milestone-scoped settlement is not "current".
  if (expected.milestoneRef !== undefined) {
    if (value.milestoneRef !== expected.milestoneRef) return "wrong_milestone";
  }
  const attemptId = "attemptId" in value ? value.attemptId : undefined;
  const turnToken = "turnToken" in value ? value.turnToken : undefined;
  // v2 without attempt/turn binding is its own class: it is neither v1 history
  // nor a settlement for this attempt.
  if (!attemptId || !turnToken) return "unbound";
  if (attemptId !== expected.attemptId) return "stale_attempt";
  if (turnToken === expected.consumedTurnToken) return "duplicate_turn";
  if (turnToken !== expected.turnToken) return "stale_attempt";
  if (
    record.kind === "report" &&
    !expected.kinds.includes(record.report.kind)
  ) {
    return "wrong_kind";
  }
  return "current";
}

export type SelectedSessionBranch =
  | { kind: "ok"; entries: unknown[]; leafId?: string }
  | { kind: "missing" }
  | { kind: "unreadable"; reason: string }
  | { kind: "corrupt"; reason: string }
  | { kind: "ambiguous"; reason: string };

/**
 * ONE selected-branch reader for a saved session file. Entries carrying
 * `id`/`parentId` are reduced to the single leaf-to-root ancestry; multiple
 * leaves, a missing parent, a cycle, a malformed line or an unreadable file
 * fail closed instead of scanning unrelated JSONL tails for a convenient
 * outcome. Legacy files without entry ids keep their linear order.
 */
export function readSelectedSessionBranch(
  sessionFile: string,
  options?: { skipMalformedLines?: boolean },
): SelectedSessionBranch {
  let content: string;
  try {
    content = fs.readFileSync(sessionFile, "utf8");
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return { kind: "missing" };
    return {
      kind: "unreadable",
      reason:
        error instanceof Error ? error.message : "session file is unreadable",
    };
  }
  const entries: unknown[] = [];
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (options?.skipMalformedLines === true) continue;
      return {
        kind: "corrupt",
        reason: `malformed session line ${index + 1}`,
      };
    }
    if (!isRecord(parsed)) {
      return {
        kind: "corrupt",
        reason: `session line ${index + 1} is not an object`,
      };
    }
    entries.push(parsed);
  }
  // The Pi session header (`type: "session"`) is metadata, not a branch
  // entry. The SDK excludes it from its own entry index; include it only as
  // header metadata and refuse duplicate/conflicting or misplaced headers.
  let headerId: string | undefined;
  let sawHeader = false;
  const branchEntries: unknown[] = [];
  for (const entry of entries) {
    if (isRecord(entry) && entry.type === "session") {
      if (sawHeader || branchEntries.length > 0) {
        return {
          kind: "corrupt",
          reason: "session branch has conflicting or misplaced session headers",
        };
      }
      sawHeader = true;
      if (entry.id !== undefined) {
        if (typeof entry.id !== "string" || entry.id.length === 0) {
          return { kind: "corrupt", reason: "session header has an invalid id" };
        }
        headerId = entry.id;
      }
      continue;
    }
    branchEntries.push(entry);
  }
  const selectedEntries = branchEntries;
  const firstRecord = isRecord(selectedEntries[0])
    ? (selectedEntries[0] as Record<string, unknown>)
    : undefined;
  const firstId =
    firstRecord && typeof firstRecord.id === "string" && firstRecord.id.length > 0
      ? firstRecord.id
      : undefined;
  const withIds = selectedEntries.filter(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && typeof entry.id === "string" && entry.id.length > 0,
  );
  if (withIds.length === 0) {
    return { kind: "ok", entries: selectedEntries };
  }
  const byId = new Map<string, Record<string, unknown>>();
  for (const entry of withIds) {
    const entryId = entry.id as string;
    if (headerId !== undefined && entryId === headerId) {
      return {
        kind: "corrupt",
        reason: `session branch entry ${entryId} conflicts with the session header id`,
      };
    }
    if (byId.has(entryId)) {
      return {
        kind: "corrupt",
        reason: `session branch has duplicate entry id ${entryId}`,
      };
    }
    byId.set(entryId, entry);
  }
  const hasParents = withIds.some((entry) => "parentId" in entry);
  if (!hasParents) return { kind: "ok", entries: selectedEntries };
  const parentIds = new Set<string>();
  for (const entry of withIds) {
    const parentId = entry.parentId;
    if (typeof parentId === "string" && parentId.length > 0) {
      parentIds.add(parentId);
    } else if (parentId !== null && parentId !== undefined) {
      return { kind: "corrupt", reason: "invalid parentId in session branch" };
    }
  }
  const leaves = withIds.filter(
    (entry) => !parentIds.has(entry.id as string),
  );
  if (leaves.length === 0) {
    return { kind: "corrupt", reason: "session branch has no leaf (cycle)" };
  }
  if (leaves.length > 1) {
    return {
      kind: "ambiguous",
      reason: `session branch has ${leaves.length} leaves`,
    };
  }
  const leaf = leaves[0]!;
  const path: unknown[] = [];
  const seen = new Set<string>();
  let cursor: Record<string, unknown> | undefined = leaf;
  while (cursor !== undefined) {
    const id = cursor.id as string;
    if (seen.has(id)) {
      return { kind: "corrupt", reason: "session branch has a parent cycle" };
    }
    seen.add(id);
    path.push(cursor);
    const parentId = cursor.parentId;
    if (parentId === null || parentId === undefined) break;
    if (typeof parentId !== "string" || !parentId) {
      return { kind: "corrupt", reason: "session branch has an invalid parent" };
    }
    // Narrow compatibility exception: the historical header-linked variant
    // links only the FIRST branch entry to this file's unique header id.
    if (headerId !== undefined && parentId === headerId) {
      if (cursor === firstRecord && firstId !== undefined && id === firstId) {
        break;
      }
      return {
        kind: "corrupt",
        reason: `session branch links the session header from a non-first entry`,
      };
    }
    const parent = byId.get(parentId);
    if (!parent) {
      return {
        kind: "corrupt",
        reason: `session branch parent ${parentId} is missing`,
      };
    }
    cursor = parent;
  }
  path.reverse();
  if (path.length !== withIds.length) {
    return {
      kind: "corrupt",
      reason: "session branch has disconnected ancestry",
    };
  }
  return { kind: "ok", entries: path, leafId: leaf.id as string };
}

/**
 * Read the newest question/report custom entry from a child's session file.
 * The child appends the record to its own branch; the Director reads only the
 * selected ancestry after the cursor. A corrupt/ambiguous branch or record is
 * surfaced as malformed, never silently skipped into an older outcome.
 *
 * Prefer `readDirectorChildSettlementFrom` with the live branch + cursor; the
 * file form is kept for diagnostics and legacy callers.
 */
export function readDirectorChildSettlement(
  sessionFile: string | undefined,
  input?: { afterEntryId?: string },
): DirectorChildSettlementRecord | undefined {
  if (!sessionFile) return undefined;
  const branch = readSelectedSessionBranch(sessionFile, {
    skipMalformedLines: true,
  });
  if (branch.kind !== "ok") {
    if (branch.kind === "missing" || branch.kind === "unreadable") {
      return undefined;
    }
    return {
      kind: "malformed",
      recordKind: "report",
      reason: branch.reason,
    };
  }
  return readDirectorChildSettlementFrom(branch.entries, input);
}

/** How much of the child transcript tail the diagnostic reads. */
export const CHILD_TRANSCRIPT_TAIL_BYTES = 256 * 1024;

/** Collapse control characters and bound the text for a one-line diagnostic. */
function sanitizeAssistantText(text: string, maxChars: number): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 32 && code !== 9 && code !== 10 && code !== 13 ? " " : ch;
  }
  const collapsed = out.replace(/[ \t]+/g, " ").trim();
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars) : collapsed;
}

/**
 * Read the newest assistant text from a child's session JSONL. Bounded to the
 * tail of the file, so a long transcript is never fully loaded; malformed
 * lines are skipped and a missing/unreadable file yields `undefined`.
 */
/**
 * Bounded recent visible activity from already-authorized branch entries.
 *
 * Only what the operator may see is extracted: assistant text parts and tool
 * NAMES (never arguments, hidden reasoning or tool output). Control sequences
 * are stripped here; worktree-model validation refuses any that survive, and
 * the view applies the final redaction and byte ceiling.
 */
export function recentActivityLines(
  entries: readonly unknown[],
  limit = 20,
): string[] {
  const lines: string[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== "message") continue;
    const message = entry.message;
    if (!isRecord(message) || message.role !== "assistant") continue;
    const content = message.content;
    if (typeof content === "string") {
      lines.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!isRecord(part)) continue;
      if (part.type === "text" && typeof part.text === "string") {
        lines.push(part.text);
      } else if (part.type === "toolCall" && typeof part.name === "string") {
        lines.push(`tool ${part.name}`);
      }
    }
  }
  return lines
    .map((line) =>
      // Drop complete CSI sequences, not just the ESC byte, so no styling
      // fragment ("[31m") survives into the visible activity.
      sanitizeAssistantText(
        line.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, " "),
        240,
      ),
    )
    .filter((line) => line.length > 0)
    .slice(-Math.max(1, limit));
}

/**
 * The newest assistant message persisted by a child session. This is the raw
 * record (content, stopReason, errorMessage), not a display string: callers
 * decide whether they need text or failure facts.
 */
function readChildLastAssistantMessage(
  sessionFile: string | undefined,
): Record<string, unknown> | undefined {
  if (!sessionFile) return undefined;
  let fd: number | undefined;
  try {
    const size = fs.statSync(sessionFile).size;
    const start = Math.max(0, size - CHILD_TRANSCRIPT_TAIL_BYTES);
    const length = size - start;
    if (length <= 0) return undefined;
    const buffer = Buffer.alloc(length);
    fd = fs.openSync(sessionFile, "r");
    fs.readSync(fd, buffer, 0, length, start);
    const lines = buffer.toString("utf8").split(/\r?\n/);
    // A tail read can start mid-line; that fragment is not a JSON record.
    if (start > 0) lines.shift();
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]?.trim();
      if (!line) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(entry) || entry.type !== "message") continue;
      const message = entry.message;
      if (!isRecord(message) || message.role !== "assistant") continue;
      return message;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* close is best-effort */
      }
    }
  }
}

function assistantMessageText(
  message: Record<string, unknown>,
  maxChars: number,
): string {
  const content = message.content;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .filter(isRecord)
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => String(part.text))
      .join("\n");
  }
  return sanitizeAssistantText(text, maxChars);
}

export function readChildLastAssistant(
  sessionFile: string | undefined,
  maxChars = 2_000,
): string | undefined {
  const message = readChildLastAssistantMessage(sessionFile);
  if (!message) return undefined;
  const clean = assistantMessageText(message, maxChars);
  return clean || undefined;
}

/**
 * The child's last assistant turn ended in a provider error. This is a
 * resumable failure fact, not a lost child: the Director classifies it with
 * the shared failure vocabulary instead of inventing `tracking_lost`.
 */
export function readChildLastAssistantError(
  sessionFile: string | undefined,
): {
  message: string;
  stopReason?: string;
  at?: number;
  /** Bounded terminal facts for a clean output-limit stop. */
  toolCallCount?: number;
  hasUnresolvedToolWork?: boolean;
  outputTokens?: number;
  usageKnown?: boolean;
} | undefined {
  const message = readChildLastAssistantMessage(sessionFile);
  if (!message) return undefined;
  const stopReason =
    typeof message.stopReason === "string" ? message.stopReason : undefined;
  const errorMessage =
    typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
  const isLength = stopReason === "length" && !errorMessage;
  if (stopReason !== "error" && !errorMessage && !isLength) return undefined;
  const content = Array.isArray(message.content) ? message.content : [];
  const toolCallCount = content.filter(
    (part) =>
      isRecord(part) &&
      (part.type === "toolCall" ||
        part.type === "tool_use" ||
        part.type === "tool-call"),
  ).length;
  const text = isLength
    ? assistantMessageText(message, 2_000) || "output limit (length) with no assistant text"
    : errorMessage || assistantMessageText(message, 2_000) || "the provider returned an error";
  const at =
    typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
      ? message.timestamp
      : undefined;
  const usage = isRecord((message as Record<string, unknown>).usage)
    ? ((message as Record<string, unknown>).usage as Record<string, unknown>)
    : undefined;
  const outputTokens =
    usage && typeof usage.output === "number" && Number.isFinite(usage.output)
      ? usage.output
      : usage && typeof usage.outputTokens === "number" && Number.isFinite(usage.outputTokens)
        ? usage.outputTokens
        : undefined;
  return {
    message: text,
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(at === undefined ? {} : { at }),
    ...(isLength
      ? {
          toolCallCount,
          hasUnresolvedToolWork: toolCallCount > 0,
          ...(outputTokens === undefined ? {} : { outputTokens }),
          usageKnown: outputTokens !== undefined,
        }
      : {}),
  };
}

