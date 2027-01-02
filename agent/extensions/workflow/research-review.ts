/** Typed Director review of one untrusted research receipt. */
import {
  assessResearchReport,
  directorResearchDecision,
  type ResearchAssessment,
  type ResearchAssessmentDecision,
  type ResearchBudget,
  type ResearchIssue,
} from "./research-quality.ts";
import {
  validateResearchCitation,
  type ResearchRegistry,
} from "./research-evidence.ts";
import type { ResearcherReport } from "./researcher-leaf.ts";
import type { ResearchReturnAction } from "./research-return.ts";
import {
  ingestReviewedDomainReport,
  type DomainEvidenceRecord,
  type DomainApplicability,
} from "./research-domain.ts";

export const RESEARCH_REVIEW_VERSION = 1 as const;

export interface ResearchOwnerIdentity {
  runId: string;
  attemptId: string;
  turnToken?: string;
  sessionId?: string;
  nodeId?: string;
}

export interface ResearchDependencyIdentity {
  questionId?: string;
  rowRef?: string;
  milestoneRef?: string;
  attemptId?: string;
  draftHash?: string;
  planHash?: string;
}

export interface ResearchReviewBasis {
  goalRevision: number;
  draftGeneration?: number;
  draftHash?: string;
  planHash?: string;
  rowStatus?: string;
  owner?: ResearchOwnerIdentity;
  dependency?: ResearchDependencyIdentity;
}

export interface ResearchDirectorReview {
  decision: ResearchAssessmentDecision;
  rationale: string;
  acceptedScope?: readonly string[];
  partialCoverageRationale?: string;
  unresolved?: readonly string[];
  /** Additional host-owned facts for the independent assessment/domain review. */
  context?: ResearchReviewInput["reviewContext"];
}

export interface ResearchReviewRecord {
  version: typeof RESEARCH_REVIEW_VERSION;
  operationId: string;
  reportDigest: string;
  basis: ResearchReviewBasis;
  assessment: ResearchAssessment;
  decision: ResearchAssessmentDecision;
  rationale: string;
  acceptedScope: string[];
  remainingBudget: ResearchBudget;
  unresolved: string[];
  reviewedAt: number;
  reviewer: "director";
  domain?: DomainEvidenceRecord;
  pendingReturn?: ResearchReturnAction;
}

export interface ResearchReviewInput {
  operationId: string;
  report: ResearcherReport;
  reportDigest: string;
  registry: ResearchRegistry;
  budget: ResearchBudget;
  used?: Partial<ResearchBudget>;
  basis: ResearchReviewBasis;
  director: ResearchDirectorReview;
  now?: number;
  /** Zero-based refinement round and the durable ceiling shared across reload. */
  round?: number;
  maxRounds?: number;
  currentSdkVersion?: string;
  requiredValidation?: string[];
  /** Additional host facts used by the independent review, never by the leaf. */
  reviewContext?: {
    now?: number;
    maxSourceAgeMs?: number;
    applicability?: DomainApplicability;
    contradictions?: readonly string[];
    requireAlternatives?: boolean;
    requireEntailmentProof?: boolean;
    criticalUnresolved?: readonly string[];
    criticalFindingIndexes?: readonly number[];
    ownerRequirements?: readonly string[];
    externalConstraints?: boolean;
    counterexamples?: Readonly<Record<string, string>>;
    outcomeIds?: readonly string[];
  };
  pendingReturn?: ResearchReturnAction;
  includeDomain?: boolean;
  existingDomain?: DomainEvidenceRecord;
}

export type ResearchReviewResult =
  | { ok: true; value: ResearchReviewRecord }
  | { ok: false; code: string; reason: string };

function bounded(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function normalized(value: string): string {
  return bounded(value.toLowerCase(), 500).replace(/[^a-z0-9]+/g, " ").trim();
}

function additionalIssues(input: ResearchReviewInput): ResearchIssue[] {
  const issues: ResearchIssue[] = [];
  const context = input.reviewContext;
  const now = context?.now ?? input.now ?? Date.now();
  if (context?.maxSourceAgeMs !== undefined) {
    for (const source of input.registry.sources) {
      if (now - source.retrievedAt > context.maxSourceAgeMs) {
        issues.push({
          code: "stale-source",
          detail: `${source.sourceId} was retrieved outside the freshness window`,
          critical: true,
        });
      }
    }
  }
  for (const [index, finding] of input.report.findings.entries()) {
    for (const evidence of finding.evidence) {
      const value = bounded(evidence, 500);
      if (/^src-[0-9a-f]{12}(?:\s|$)/.test(value)) {
        const validated = validateResearchCitation(input.registry, { sourceId: value.split(/\s+/)[0] });
        if (!validated.ok) {
          issues.push({ code: "fabricated-citation", detail: `${finding.claim}: ${validated.reason}`, critical: true });
        }
      }
    }
    if (context?.requireEntailmentProof === true) {
      const hasTraceableEvidence = finding.evidence.some((entry) =>
        /^src-[0-9a-f]{12}(?:\s|$)/.test(entry) || /^https?:\/\//i.test(entry) || /:\d+/.test(entry)
      );
      if (!hasTraceableEvidence) {
        issues.push({
          code: "entailment-unverified",
          detail: `The evidence does not trace to a source or exact local locator for finding ${index + 1}`,
          critical: true,
        });
      }
    }
    if (context?.criticalFindingIndexes?.includes(index)) {
      issues.push({ code: "critical-unresolved", detail: finding.claim, critical: true });
    }
  }
  if (context?.requireAlternatives === true && input.report.alternatives.length === 0) {
    issues.push({ code: "alternatives-missing", detail: "no alternative interpretation was supplied", critical: false });
  }
  for (const contradiction of context?.contradictions ?? []) {
    issues.push({ code: "contradiction", detail: bounded(contradiction, 300), critical: true });
  }
  for (const unresolved of context?.criticalUnresolved ?? []) {
    issues.push({ code: "critical-unresolved", detail: bounded(unresolved, 300), critical: true });
  }
  return issues;
}

/**
 * Convert a receipt into a persisted review decision. The mechanical helper is
 * intentionally permissive in a few legacy cases; this boundary is stricter:
 * critical material cannot be accepted, partial acceptance needs a rationale,
 * and refinement cannot exceed its round/budget ceiling.
 */
export function reviewResearchReport(input: ResearchReviewInput): ResearchReviewResult {
  const mechanical = assessResearchReport({
    report: input.report,
    registry: input.registry,
    budget: input.budget,
    ...(input.used === undefined ? {} : { used: input.used }),
    ...(input.currentSdkVersion === undefined ? {} : { currentSdkVersion: input.currentSdkVersion }),
    ...(input.requiredValidation === undefined ? {} : { requiredValidation: input.requiredValidation }),
  });
  const assessment: ResearchAssessment = {
    ...mechanical,
    issues: [...mechanical.issues, ...additionalIssues(input)],
  };
  const critical = assessment.issues.filter((issue) => issue.critical);
  const roundsExhausted =
    input.maxRounds !== undefined && (input.round ?? 0) >= input.maxRounds;
  const hasBudget =
    !roundsExhausted &&
    assessment.budgetRemaining.calls > 0 &&
    assessment.budgetRemaining.ms > 0;
  let decision: ResearchAssessmentDecision = input.director.decision;
  let rationale = bounded(input.director.rationale, 500) || "Director review recorded";
  if (
    critical.length > 0 &&
    (decision === "accept" || decision === "accept-partial")
  ) {
    decision = hasBudget ? "refine" : "reject";
    rationale = `critical review issues prevent adoption: ${critical.map((issue) => issue.code).join(", ")}`;
  }
  if ((decision === "accept" || decision === "accept-partial") && assessment.decision === "reject") {
    decision = hasBudget ? "refine" : "reject";
    rationale = "the mechanical assessment rejected the report; confident prose cannot override it";
  }
  if (decision === "accept-partial" && !input.director.partialCoverageRationale?.trim()) {
    decision = hasBudget ? "refine" : "reject";
    rationale = "partial acceptance requires an explicit coverage rationale and retained unknowns";
  }
  if (decision === "refine" && !hasBudget) {
    decision = "reject";
    rationale = "refinement was requested but no bounded research budget remains";
  }
  if (decision === "reject") {
    return {
      ok: true,
      value: {
        version: RESEARCH_REVIEW_VERSION,
        operationId: input.operationId,
        reportDigest: input.reportDigest,
        basis: input.basis,
        assessment,
        decision,
        rationale,
        acceptedScope: [],
        remainingBudget: assessment.budgetRemaining,
        unresolved: [...assessment.unresolved, ...(input.director.unresolved ?? [])],
        reviewedAt: input.now ?? Date.now(),
        reviewer: "director",
        ...(input.pendingReturn ? { pendingReturn: input.pendingReturn } : {}),
      },
    };
  }
  if (decision === "refine") {
    return {
      ok: true,
      value: {
        version: RESEARCH_REVIEW_VERSION,
        operationId: input.operationId,
        reportDigest: input.reportDigest,
        basis: input.basis,
        assessment,
        decision,
        rationale,
        acceptedScope: [],
        remainingBudget: assessment.budgetRemaining,
        unresolved: [...assessment.unresolved, ...(input.director.unresolved ?? [])],
        reviewedAt: input.now ?? Date.now(),
        reviewer: "director",
        ...(input.pendingReturn ? { pendingReturn: input.pendingReturn } : {}),
      },
    };
  }
  const criticalIndexes = new Set(input.reviewContext?.criticalFindingIndexes ?? []);
  const acceptedScope = (input.director.acceptedScope ?? input.report.findings
    .filter((_finding, index) => !criticalIndexes.has(index))
    .map((finding) => finding.claim))
    .map((claim) => bounded(claim, 500))
    .filter(Boolean);
  const unresolved = uniqueStrings([
    ...assessment.unresolved,
    ...(input.director.unresolved ?? []),
    ...(input.reviewContext?.criticalUnresolved ?? []),
  ]);
  let domain: DomainEvidenceRecord | undefined;
  if (input.includeDomain !== false) {
    const ingested = ingestReviewedDomainReport({
      ...(input.existingDomain ? { record: input.existingDomain } : {}),
      report: input.report,
      registry: input.registry,
      review: {
        decision,
        rationale,
        ...(input.director.partialCoverageRationale === undefined
          ? {}
          : { partialCoverageRationale: input.director.partialCoverageRationale }),
        acceptedScope,
        unresolved,
      },
      operationId: input.operationId,
      reportDigest: input.reportDigest,
      ...(input.reviewContext?.outcomeIds ? { outcomeIds: input.reviewContext.outcomeIds } : {}),
      ...(input.reviewContext?.applicability ? { applicability: input.reviewContext.applicability } : {}),
      ...(input.reviewContext?.ownerRequirements ? { ownerRequirements: input.reviewContext.ownerRequirements } : {}),
      ...(input.reviewContext?.externalConstraints === undefined ? {} : { externalConstraints: input.reviewContext.externalConstraints }),
      ...(input.reviewContext?.counterexamples ? { counterexamples: input.reviewContext.counterexamples } : {}),
      now: input.now,
    });
    if (!ingested.ok) {
      // A provenance/domain refusal is itself a persisted Director rejection;
      // it must not disappear into a transport or helper error.
      return {
        ok: true,
        value: {
          version: RESEARCH_REVIEW_VERSION,
          operationId: input.operationId,
          reportDigest: input.reportDigest,
          basis: input.basis,
          assessment,
          decision: "reject",
          rationale: `domain evidence refused: ${ingested.reason ?? ingested.code ?? "invalid provenance"}`,
          acceptedScope: [],
          remainingBudget: assessment.budgetRemaining,
          unresolved: uniqueStrings([...assessment.unresolved, ...(input.director.unresolved ?? [])]),
          reviewedAt: input.now ?? Date.now(),
          reviewer: "director",
          ...(input.pendingReturn ? { pendingReturn: input.pendingReturn } : {}),
        },
      };
    }
    domain = ingested.record;
  }
  return {
    ok: true,
    value: {
      version: RESEARCH_REVIEW_VERSION,
      operationId: input.operationId,
      reportDigest: input.reportDigest,
      basis: input.basis,
      assessment,
      decision,
      rationale,
      acceptedScope,
      remainingBudget: assessment.budgetRemaining,
      unresolved,
      reviewedAt: input.now ?? Date.now(),
      reviewer: "director",
      ...(domain ? { domain } : {}),
      ...(input.pendingReturn ? { pendingReturn: input.pendingReturn } : {}),
    },
  };
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => bounded(value, 300)).filter(Boolean))];
}

/** The Director decision adapter used by the host's typed review seam. */
export function decideResearchReview(
  assessment: ResearchAssessment,
  director: {
    accept?: boolean;
    requestRefinement?: string;
    reject?: boolean;
    partialCoverageRationale?: string;
  },
): ResearchDirectorReview {
  const decided = directorResearchDecision({ assessment, director });
  return {
    decision: decided.decision,
    rationale: decided.rationale,
    ...(director.partialCoverageRationale ? { partialCoverageRationale: director.partialCoverageRationale } : {}),
  };
}
