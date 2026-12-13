/**
 * Workflow Extension — Director review provenance and recovery (pure).
 *
 * One bounded record is the single durable provenance shape for both a
 * Planner-handoff review and a root-owned exact-artifact re-review. The row's
 * `reviewVerdict` remains the execution authority; this record carries the
 * typed failure, model/source and bounded findings used for diagnosis and the
 * legal next action.
 */

import type { DirectorMilestone } from "./director-run.ts";
import { exactArtifactHash, planHash } from "./utils.ts";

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

/** The only /director review target: the run roadmap, else the authoring plan. */
export function roadmapReviewPath(
  run: { roadmapPath?: string } | undefined,
  currentPlanFile: string | undefined,
): string | undefined {
  return run?.roadmapPath ?? currentPlanFile;
}

/**
 * True when the round left a NEW pause for the roadmap. `markReviewPaused`
 * stores no path, so a paused roadmap review must keep currentPlanFile /
 * lastPlanWritePath pointed at the roadmap for /review resume; only a pause on
 * a different plan (or no pause) restores the previous target.
 */
export function roadmapReviewPausedForRoadmap(
  pauseAfter: unknown,
  savedPause: unknown,
): boolean {
  return pauseAfter !== undefined && pauseAfter !== savedPause;
}

/**
 * Any successful review_submit appends a Reviewer Revisions section, and
 * planHash does not strip it, so even an approve changes the roadmap identity.
 */
export function roadmapReviewChanged(
  beforeText: string,
  afterText: string,
): boolean {
  return (
    exactArtifactHash(afterText) !== exactArtifactHash(beforeText) ||
    planHash(afterText) !== planHash(beforeText)
  );
}

/**
 * The bound-run consequence of a completed roadmap review. The approved
 * `roadmapHash`/`roadmapArtifact` are never rewritten here: a changed roadmap
 * (which every completed review produces, even an approve) returns the
 * existing roadmap_changed blocker and the fresh-session recovery.
 */
export function roadmapReviewRunOutcome(input: {
  runBound: boolean;
  changed: boolean;
  planPath: string;
}): { ok: boolean; code?: string; text: string } {
  if (!input.runBound) {
    return {
      ok: true,
      text: input.changed
        ? `Roadmap review completed: Reviewer Revisions were appended to ${input.planPath}. Approve the revised roadmap to start the run.`
        : `Roadmap review completed; ${input.planPath} was unchanged.`,
    };
  }
  if (input.changed) {
    return {
      ok: false,
      code: "roadmap_changed",
      text: `Roadmap review wrote revisions to ${input.planPath}. The bound roadmap changed, so dispatch/approve are refused; start a new session to re-approve and re-bind the revised roadmap.`,
    };
  }
  return {
    ok: true,
    text: `Roadmap review completed; the approved roadmap ${input.planPath} is unchanged.`,
  };
}

/** One bounded next-action line for status and wakes. */
export function directorReviewNextAction(
  row: DirectorMilestone | undefined,
): string {
  if (!row) return "director_retry (no open milestone)";
  if (row.reviewVerdict === "approved" || row.reviewVerdict === "off") {
    return "director_approve";
  }
  if (row.reviewVerdict === "failed") {
    return "director_delegate_review (retained Planner) or director_retry";
  }
  if (row.reviewVerdict === "rejected") {
    return "director_feedback (retained Planner) or director_retry";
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
    }. Run director_delegate_review for the exact plan, director_retry for a fresh Planner (it discards the reviewed plan identity, kept as previousPlan), or director_skip to close it UNDONE.`;
  }
  return "Plan ready with review changes. Call director_feedback (retained Planner) or director_retry.";
}

/** Bounded status line: at most 3 findings / ~400 chars plus the counts. */
export function directorReviewStatusLine(
  row: DirectorMilestone,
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
    `attempts ${row.reviewAttempts ?? 0}`,
    `retries ${row.reviewRetries ?? 0}`,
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
    `next ${directorReviewNextAction(row)}`,
  ]
    .join(" · ")
    .slice(0, 600);
}

/**
 * Cap a findings list to the durable summary (id/severity/summary). The full
 * plan appendix remains the artifact; this is the bounded diagnostic copy.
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
