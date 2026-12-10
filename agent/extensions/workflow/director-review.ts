/**
 * Workflow Extension — Director review provenance and recovery (pure).
 *
 * One bounded record is the single durable provenance shape for both a
 * Planner-handoff review and a root-owned exact-artifact re-review. The row's
 * `reviewVerdict` remains the execution authority; this record carries the
 * typed failure, model/source and bounded findings used for diagnosis and the
 * legal next action.
 */

import type { DirectorConfig } from "./director-config.ts";
import type {
  DirectorMilestone,
  DirectorRun,
  DirectorRunValidation,
} from "./director-run.ts";

export type DirectorReviewVerdict = "approved" | "rejected" | "failed" | "off";

export type DirectorReviewFailureKind =
  | "provider"
  | "timeout"
  | "stalled"
  | "bootstrap"
  | "aborted"
  | "shell_guard"
  | "unknown";

export interface DirectorReviewFailure {
  kind: DirectorReviewFailureKind;
  reason: string;
  providerError?: string;
  elapsedMs?: number;
  lastEvent?: string;
  at: number;
}

export interface DirectorReviewFinding {
  id: string;
  severity: string;
  summary: string;
}

export interface DirectorReviewRecord {
  verdict: DirectorReviewVerdict;
  source: "handoff" | "director";
  at: number;
  modelLabel: string;
  modelSource?: string;
  /** Completed content audits on the row's current artifact. */
  attempt?: number;
  /** Infrastructure retries on the row's current artifact. */
  retry?: number;
  artifactSha256?: string;
  bodySha256?: string;
  failure?: DirectorReviewFailure;
  /** Bounded findings summary; the full plan appendix remains the artifact. */
  findings?: DirectorReviewFinding[];
  findingCount?: number;
}

export const DIRECTOR_REVIEW_LIMITS = {
  maxFindings: 20,
  maxFindingSummaryChars: 300,
  maxFailureReasonChars: 2_000,
  maxProviderErrorChars: 2_000,
  maxModelLabelChars: 200,
  maxModelSourceChars: 200,
  maxLastEventChars: 120,
} as const;

const FAILURE_KINDS: readonly DirectorReviewFailureKind[] = [
  "provider",
  "timeout",
  "stalled",
  "bootstrap",
  "aborted",
  "shell_guard",
  "unknown",
];

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function kind(value: unknown): DirectorReviewFailureKind | undefined {
  return typeof value === "string" &&
    (FAILURE_KINDS as readonly string[]).includes(value)
    ? (value as DirectorReviewFailureKind)
    : undefined;
}

export function restoreDirectorReviewRecord(
  raw: unknown,
): DirectorReviewRecord | undefined {
  const value = record(raw);
  if (!value) return undefined;
  if (
    value.verdict !== "approved" &&
    value.verdict !== "rejected" &&
    value.verdict !== "failed" &&
    value.verdict !== "off"
  ) {
    return undefined;
  }
  if (value.source !== "handoff" && value.source !== "director") {
    return undefined;
  }
  const at = finite(value.at);
  const modelLabel = boundedText(
    value.modelLabel,
    DIRECTOR_REVIEW_LIMITS.maxModelLabelChars,
  );
  if (at === undefined || !modelLabel) return undefined;
  const modelSource = boundedText(
    value.modelSource,
    DIRECTOR_REVIEW_LIMITS.maxModelSourceChars,
  );
  let failure: DirectorReviewFailure | undefined;
  if (value.failure !== undefined) {
    const f = record(value.failure);
    const fkind = f ? kind(f.kind) : undefined;
    const reason = f
      ? boundedText(f.reason, DIRECTOR_REVIEW_LIMITS.maxFailureReasonChars)
      : undefined;
    const fat = f ? finite(f.at) : undefined;
    if (!f || !fkind || !reason || fat === undefined) return undefined;
    const providerError = f.providerError
      ? boundedText(
          f.providerError,
          DIRECTOR_REVIEW_LIMITS.maxProviderErrorChars,
        )
      : undefined;
    const elapsedMs = finite(f.elapsedMs);
    const lastEvent = f.lastEvent
      ? boundedText(f.lastEvent, DIRECTOR_REVIEW_LIMITS.maxLastEventChars)
      : undefined;
    failure = {
      kind: fkind,
      reason,
      at: fat,
      ...(providerError === undefined ? {} : { providerError }),
      ...(elapsedMs === undefined ? {} : { elapsedMs }),
      ...(lastEvent === undefined ? {} : { lastEvent }),
    };
  }
  let findings: DirectorReviewFinding[] | undefined;
  if (value.findings !== undefined) {
    if (!Array.isArray(value.findings)) return undefined;
    if (value.findings.length > DIRECTOR_REVIEW_LIMITS.maxFindings) {
      return undefined;
    }
    findings = [];
    for (const entry of value.findings) {
      const f = record(entry);
      const id = f ? boundedText(f.id, 96) : undefined;
      const severity = f ? boundedText(f.severity, 40) : undefined;
      const summary = f
        ? boundedText(
            f.summary,
            DIRECTOR_REVIEW_LIMITS.maxFindingSummaryChars,
          )
        : undefined;
      if (!id || !severity || !summary) return undefined;
      findings.push({ id, severity, summary });
    }
  }
  const attempt = finite(value.attempt);
  const retry = finite(value.retry);
  const artifactSha256 = boundedText(value.artifactSha256, 128);
  const bodySha256 = boundedText(value.bodySha256, 128);
  const findingCount = finite(value.findingCount);
  return {
    verdict: value.verdict,
    source: value.source,
    at,
    modelLabel,
    ...(modelSource === undefined ? {} : { modelSource }),
    ...(attempt === undefined ? {} : { attempt }),
    ...(retry === undefined ? {} : { retry }),
    ...(artifactSha256 === undefined ? {} : { artifactSha256 }),
    ...(bodySha256 === undefined ? {} : { bodySha256 }),
    ...(failure === undefined ? {} : { failure }),
    ...(findings === undefined ? {} : { findings }),
    ...(findingCount === undefined ? {} : { findingCount }),
  };
}

/** True for a failure that is not the Reviewer's content judgement. */
export function isInfrastructureReviewFailure(
  kindValue: DirectorReviewFailureKind | undefined,
): boolean {
  return kindValue !== undefined;
}

export type DirectorReviewAdmissionCode =
  | "no_run"
  | "not_plan_ready"
  | "live_child"
  | "review_active"
  | "custody_release_pending"
  | "review_attempt_cap"
  | "review_retry_cap"
  | "artifact_missing"
  | "artifact_unreadable"
  | "artifact_changed"
  | "already_approved";

export interface DirectorReviewAdmissionInput {
  liveChild: boolean;
  activeReview: boolean;
  custodyBlocker: boolean;
  config: Pick<DirectorConfig, "maxReviewAttempts" | "maxReviewRetries">;
}

export type DirectorReviewAdmission =
  | { ok: true }
  | { ok: false; code: DirectorReviewAdmissionCode; reason: string };

/** Pure admissibility gate for a root-owned exact-artifact re-review. */
export function directorReviewAdmission(
  run: DirectorRun | undefined,
  ref: string,
  input: DirectorReviewAdmissionInput,
): DirectorReviewAdmission {
  if (!run) return { ok: false, code: "no_run", reason: "No Director run is bound." };
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) {
    return {
      ok: false,
      code: "not_plan_ready",
      reason: `Milestone ${ref} does not exist.`,
    };
  }
  if (row.status !== "plan_ready") {
    return {
      ok: false,
      code: "not_plan_ready",
      reason: `Milestone ${ref} is ${row.status}, not plan_ready.`,
    };
  }
  if (input.liveChild) {
    return {
      ok: false,
      code: "live_child",
      reason: "A Director child is live; wait for its decision or abort it before re-reviewing.",
    };
  }
  if (input.activeReview) {
    return {
      ok: false,
      code: "review_active",
      reason: "A review round is already running.",
    };
  }
  if (input.custodyBlocker) {
    return {
      ok: false,
      code: "custody_release_pending",
      reason: "Director custody is unresolved; run /director abort to recheck release.",
    };
  }
  if (row.reviewVerdict === "approved") {
    return {
      ok: false,
      code: "already_approved",
      reason: `Milestone ${ref} already has an approved verdict.`,
    };
  }
  if (!row.planPath || !row.planHash) {
    return {
      ok: false,
      code: "artifact_missing",
      reason: `Milestone ${ref} has no bound plan artifact.`,
    };
  }
  const failed = row.reviewVerdict === "failed";
  if (failed && (row.reviewRetries ?? 0) >= input.config.maxReviewRetries) {
    return {
      ok: false,
      code: "review_retry_cap",
      reason: `Milestone ${ref} used ${row.reviewRetries ?? 0}/${input.config.maxReviewRetries} infrastructure retries. Close it UNDONE with /director skip or start a new Director run.`,
    };
  }
  if (!failed && (row.reviewAttempts ?? 0) >= input.config.maxReviewAttempts) {
    return {
      ok: false,
      code: "review_attempt_cap",
      reason: `Milestone ${ref} used ${row.reviewAttempts ?? 0}/${input.config.maxReviewAttempts} review audits. Close it UNDONE with /director skip or start a new Director run.`,
    };
  }
  return { ok: true };
}

/**
 * Apply one review record. The caller increments exactly one counter after the
 * round (content → attempts, infrastructure → retries); a stale round passes
 * `none`. The last record's attempt/retry fields are the counter snapshot.
 */
export function recordDirectorReview(
  run: DirectorRun,
  ref: string,
  input: {
    record: DirectorReviewRecord;
    increment: "attempts" | "retries" | "none";
  },
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status !== "plan_ready") {
    return { ok: false, reason: `milestone ${ref} is ${row.status}, not plan_ready` };
  }
  if (
    row.reviewedPlanArtifact !== undefined &&
    input.record.artifactSha256 !== undefined &&
    row.reviewedPlanArtifact.sha256 !== input.record.artifactSha256
  ) {
    return {
      ok: false,
      reason: `milestone ${ref} artifact identity changed during the review`,
    };
  }
  const reviewAttempts =
    (row.reviewAttempts ?? 0) + (input.increment === "attempts" ? 1 : 0);
  const reviewRetries =
    (row.reviewRetries ?? 0) + (input.increment === "retries" ? 1 : 0);
  const record: DirectorReviewRecord = {
    ...input.record,
    attempt: reviewAttempts,
    retry: reviewRetries,
  };
  return {
    ok: true,
    value: {
      ...run,
      rows: run.rows.map((candidate) =>
        candidate.ref === ref
          ? {
              ...candidate,
              reviewVerdict: record.verdict,
              review: record,
              reviewAttempts,
              reviewRetries,
            }
          : candidate,
      ),
      updatedAt: Date.now(),
    },
  };
}

/** One bounded next-action line for status and wakes. */
export function directorReviewNextAction(
  row: DirectorMilestone | undefined,
  config: Pick<DirectorConfig, "maxReviewAttempts" | "maxReviewRetries">,
): string {
  if (!row) return "director_retry (no open milestone)";
  if (row.reviewVerdict === "approved" || row.reviewVerdict === "off") {
    return "director_approve";
  }
  if (row.reviewVerdict === "failed") {
    return (row.reviewRetries ?? 0) < config.maxReviewRetries
      ? "director_review"
      : "review_retry_cap: /director skip or a new Director run";
  }
  if (row.reviewVerdict === "rejected") {
    return (row.reviewAttempts ?? 0) >= config.maxReviewAttempts
      ? "planner_attempt_cap: /director skip or a new Director run"
      : "director_feedback (retained Planner) or director_retry";
  }
  return "director_retry (no review verdict)";
}

/** Verdict-shaped wake text for a plan_ready report. */
export function directorPlanReadyWake(
  verdict: "approved" | "rejected" | "off" | "failed",
  failure?: DirectorReviewFailure,
): string {
  if (verdict === "approved" || verdict === "off") {
    return "Plan ready. Call director_approve.";
  }
  if (verdict === "failed") {
    return `Plan ready but the review failed${
      failure ? ` (${failure.kind}: ${failure.reason})` : ""
    }. Call director_review to re-audit the exact plan.`;
  }
  return "Plan ready with review changes. Call director_feedback (retained Planner) or director_retry.";
}

/** Bounded status line: at most 3 findings / ~400 chars plus the counts. */
export function directorReviewStatusLine(
  row: DirectorMilestone,
  config: Pick<DirectorConfig, "maxReviewAttempts" | "maxReviewRetries">,
): string {
  const findings = row.review?.findings ?? [];
  const preview = findings
    .slice(0, 3)
    .map((finding) => `${finding.id} ${finding.severity}: ${finding.summary}`)
    .join("; ")
    .slice(0, 400);
  return [
    `review ${row.reviewVerdict ?? "missing"}`,
    ...(row.review?.failure === undefined
      ? []
      : [`failure ${row.review.failure.kind}: ${row.review.failure.reason}`]),
    `attempts ${row.reviewAttempts ?? 0}/${config.maxReviewAttempts}`,
    `retries ${row.reviewRetries ?? 0}/${config.maxReviewRetries}`,
    ...(row.review?.modelLabel
      ? [
          `model ${row.review.modelLabel}${
            row.review.modelSource ? ` (${row.review.modelSource})` : ""
          }`,
        ]
      : []),
    ...(row.review?.findingCount === undefined
      ? []
      : [`findings ${row.review.findingCount}`]),
    ...(preview ? [preview] : []),
    `next ${directorReviewNextAction(row, config)}`,
  ]
    .join(" · ")
    .slice(0, 600);
}

/**
 * Cap a findings list to the durable summary (id/severity/summary). The full
 * plan appendix is the artifact; this is the bounded diagnostic copy.
 */
export function boundDirectorReviewFindings(
  findings: readonly {
    id?: unknown;
    severity?: unknown;
    summary?: unknown;
  }[],
): DirectorReviewFinding[] {
  const out: DirectorReviewFinding[] = [];
  for (const finding of findings) {
    if (out.length >= DIRECTOR_REVIEW_LIMITS.maxFindings) break;
    const id = boundedText(finding.id, 96);
    const severity = boundedText(finding.severity, 40);
    const summary = boundedText(
      finding.summary,
      DIRECTOR_REVIEW_LIMITS.maxFindingSummaryChars,
    );
    if (!id || !severity || !summary) continue;
    out.push({ id, severity, summary });
  }
  return out;
}
