// Workflow Extension - integrated project evaluation and corrective work.
//
// Green local rows are not delivery. The explicit evaluation state maps the
// goal criteria to evidence on the INTEGRATED candidate, keeps unknown,
// unsupported, waived, failed and verified outcomes apart, and turns a
// confirmed gap into bounded corrective work with deduplication, a recovery
// budget and oscillation detection. A skipped milestone, a research report or
// a helper-only pass is never proof.
import { createHash } from "node:crypto";
import type { AcceptanceManifestVerification } from "./acceptance-manifest.ts";

export const PROJECT_EVALUATION_VERSION = 1 as const;
export const PRODUCT_EVALUATION_COMPANION_VERSION = 1 as const;
export const PRODUCT_OUTCOME_INDEX_VERSION = 1 as const;

export type EvaluationOutcome =
  | "verified"
  | "failed"
  | "unknown"
  | "unsupported"
  | "waived";

export interface EvaluationCandidate {
  projectRevision: number;
  workspace: string;
  candidateDigest: string;
}

/** A bounded, opaque reference to an artifact stored outside session entries. */
export interface ProductArtifactReference {
  ref: string;
  size: number;
  sha256: string;
  expiresAt?: number;
  summary?: string;
}

/** Identity of the exact product candidate, kept beside the legacy candidate. */
export interface ProductCandidateMetadata {
  sourceRevision: string;
  contentManifestDigest: string;
  dependencyLockIdentity: string;
  buildSpecificationDigest: string;
  runtimeTarget: string;
  artifactDigest: string;
  goalRevision: number;
  goalDigest: string;
  scenarioDigest: string;
  checkerRevision: string;
  outcomeIndexDigest: string;
  fixtureRevision: string;
  policyDigest: string;
  runnerRegistryDigest: string;
}

/**
 * A reviewed requirement projection. The manifest remains authoritative;
 * these fields are checked against it again whenever evidence is restored.
 */
export interface ProductRequirementBinding {
  milestoneId: string;
  planSha256: string;
  manifestDigest: string;
  requirementId: string;
  stepRef: string;
  stepText: string;
  sourceSpan?: string;
  dependsOn?: string[];
  verification?: AcceptanceManifestVerification;
  exceptions?: string[];
  artifactDigest?: string;
}

export interface ProductOutcomeCheckBinding {
  checkId: string;
  requirement: ProductRequirementBinding;
}

export interface ProductOutcomeBinding {
  outcomeId: string;
  text: string;
  required: boolean;
  aggregation: "all-required";
  checks: ProductOutcomeCheckBinding[];
}

export interface ProductOutcomeIndex {
  version: typeof PRODUCT_OUTCOME_INDEX_VERSION;
  outcomes: ProductOutcomeBinding[];
  digest: string;
}

/** Versioned product companion; EvaluationCandidate itself stays compatible. */
export interface ProductCandidateCompanion {
  version: typeof PRODUCT_EVALUATION_COMPANION_VERSION;
  candidateDigest: string;
  metadata: ProductCandidateMetadata;
  outcomeIndex: ProductOutcomeIndex;
  artifact?: ProductArtifactReference;
}

export interface EvaluationCriterion {
  id: string;
  text: string;
  source: "user" | "host" | "plan";
  check?: { kind: "command" | "path" | "coverage" | "journey"; detail?: string };
  /** Product outcomes require every listed integrated check in one batch. */
  checkIds?: string[];
  aggregation?: "all-required";
}

export type EvidenceOrigin =
  | "integrated-check"
  | "row-check"
  | "director-judgment"
  | "research-report"
  | "helper-test"
  | "milestone-skip"
  | "user-feedback";

export type ProductObservationKind =
  | "verified"
  | "assertion-failed"
  | "runner-failed"
  | "unsupported"
  | "unknown"
  | "user-feedback";

export interface EvaluationEvidence {
  criterionId: string;
  outcome: EvaluationOutcome;
  detail?: string;
  evidence: string[];
  at: number;
  origin: EvidenceOrigin;
  candidate: EvaluationCandidate;
  waiver?: { reason: string; by: string };
  /** Product-only routing fields; absent on legacy evidence. */
  checkId?: string;
  batchId?: string;
  observation?: ProductObservationKind;
  artifact?: ProductArtifactReference;
}

export interface ProjectEvaluation {
  version: typeof PROJECT_EVALUATION_VERSION;
  candidate: EvaluationCandidate;
  at: number;
  state: "evaluating" | "complete" | "incomplete" | "blocked";
  criteria: EvaluationCriterion[];
  evidence: EvaluationEvidence[];
  outcomes: Record<string, EvaluationOutcome>;
  summary: {
    verified: number;
    failed: number;
    unknown: number;
    unsupported: number;
    waived: number;
  };
  gaps: Array<{ criterionId: string; outcome: EvaluationOutcome; text: string }>;
  /** Present only for evaluations using the versioned product companion. */
  product?: ProductCandidateCompanion;
  batchId?: string;
}

function bounded(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) =>
    `${JSON.stringify(key)}:${canonicalJson(record[key])}`,
  ).join(",")}}`;
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function productRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function productOnly(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function productText(value: unknown, max = 2_000): string | undefined {
  if (typeof value !== "string") return undefined;
  const result = value.trim();
  if (!result || result.length > max) return undefined;
  for (let index = 0; index < result.length; index += 1) {
    const code = result.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return undefined;
  }
  return result;
}

function productDigest(value: unknown): string | undefined {
  const result = productText(value, 64);
  return result && /^[a-f0-9]{64}$/.test(result) ? result : undefined;
}

function productCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function parseProductArtifactReference(
  raw: unknown,
): ProductArtifactReference | undefined {
  const value = productRecord(raw);
  if (!value || !productOnly(value, ["ref", "size", "sha256", "expiresAt", "summary"])) {
    return undefined;
  }
  const ref = productText(value.ref, 200);
  const size = productCount(value.size);
  const sha256 = productDigest(value.sha256);
  const expiresAt = value.expiresAt === undefined ? undefined : productCount(value.expiresAt);
  const summary = value.summary === undefined ? undefined : productText(value.summary, 500);
  if (!ref || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(ref) || size === undefined || !sha256 ||
      (value.expiresAt !== undefined && expiresAt === undefined) ||
      (value.summary !== undefined && summary === undefined)) return undefined;
  return {
    ref,
    size,
    sha256,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(summary === undefined ? {} : { summary }),
  };
}

function productVerification(
  raw: unknown,
): AcceptanceManifestVerification | undefined | null {
  if (raw === undefined) return undefined;
  const value = productRecord(raw);
  if (!value) return null;
  if (value.kind === "command") {
    if (!productOnly(value, ["kind", "cwd", "argv", "exitCode"])) return null;
    const cwd = productText(value.cwd, 1_000);
    const exitCode = value.exitCode;
    if (!cwd || !Array.isArray(value.argv) || value.argv.length === 0 || value.argv.length > 100 ||
        typeof exitCode !== "number" || !Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255) {
      return null;
    }
    const argv: string[] = [];
    for (const entry of value.argv) {
      const word = productText(entry, 300);
      if (!word) return null;
      argv.push(word);
    }
    return { kind: "command", cwd, argv, exitCode };
  }
  if (value.kind === "path") {
    if (!productOnly(value, ["kind", "path"])) return null;
    const path = productText(value.path, 500);
    return path ? { kind: "path", path } : null;
  }
  if (value.kind === "coverage") {
    return productOnly(value, ["kind"]) ? { kind: "coverage" } : null;
  }
  if (value.kind === "review") {
    if (!productOnly(value, ["kind", "reviewId"])) return null;
    const reviewId = productText(value.reviewId, 200);
    return reviewId ? { kind: "review", reviewId } : null;
  }
  return null;
}

function productRequirement(
  raw: unknown,
): ProductRequirementBinding | undefined {
  const value = productRecord(raw);
  if (!value || !productOnly(value, [
    "milestoneId", "planSha256", "manifestDigest", "requirementId", "stepRef",
    "stepText", "sourceSpan", "dependsOn", "verification", "exceptions", "artifactDigest",
  ])) return undefined;
  const milestoneId = productText(value.milestoneId, 200);
  const planSha256 = productDigest(value.planSha256);
  const manifestDigest = productDigest(value.manifestDigest);
  const requirementId = productText(value.requirementId, 100);
  const stepRef = productText(value.stepRef, 20);
  const stepText = productText(value.stepText);
  if (!milestoneId || !planSha256 || !manifestDigest || !requirementId || !stepRef ||
      !/^\d+$/.test(stepRef) || Number(stepRef) < 1 || !stepText) return undefined;
  const sourceSpan = value.sourceSpan === undefined ? undefined : productText(value.sourceSpan, 500);
  if (value.sourceSpan !== undefined && !sourceSpan) return undefined;
  let dependsOn: string[] | undefined;
  if (value.dependsOn !== undefined) {
    if (!Array.isArray(value.dependsOn) || value.dependsOn.length > 50) return undefined;
    const seen = new Set<string>();
    dependsOn = [];
    for (const entry of value.dependsOn) {
      const dependency = productText(entry, 20);
      if (!dependency || !/^\d+$/.test(dependency) || Number(dependency) >= Number(stepRef) ||
          Number(dependency) < 1 || seen.has(dependency)) return undefined;
      seen.add(dependency);
      dependsOn.push(dependency);
    }
    dependsOn.sort((a, b) => Number(a) - Number(b));
  }
  const verification = productVerification(value.verification);
  if (verification === null) return undefined;
  let exceptions: string[] | undefined;
  if (value.exceptions !== undefined) {
    if (!Array.isArray(value.exceptions) || value.exceptions.length > 20) return undefined;
    const seen = new Set<string>();
    exceptions = [];
    for (const entry of value.exceptions) {
      const exception = productText(entry, 500);
      if (!exception || seen.has(exception)) return undefined;
      seen.add(exception);
      exceptions.push(exception);
    }
    exceptions.sort();
  }
  const artifactDigest = value.artifactDigest === undefined ? undefined : productDigest(value.artifactDigest);
  if (value.artifactDigest !== undefined && !artifactDigest) return undefined;
  return {
    milestoneId,
    planSha256,
    manifestDigest,
    requirementId,
    stepRef,
    stepText,
    ...(sourceSpan === undefined ? {} : { sourceSpan }),
    ...(dependsOn === undefined ? {} : { dependsOn }),
    ...(verification === undefined ? {} : { verification }),
    ...(exceptions === undefined ? {} : { exceptions }),
    ...(artifactDigest === undefined ? {} : { artifactDigest }),
  };
}

function normalizedOutcomeIndex(
  value: Omit<ProductOutcomeIndex, "digest">,
): ProductOutcomeIndex {
  const outcomes = value.outcomes.map((outcome) => ({
    outcomeId: outcome.outcomeId,
    text: outcome.text,
    required: outcome.required,
    aggregation: "all-required" as const,
    checks: [...outcome.checks]
      .map((check) => ({ checkId: check.checkId, requirement: { ...check.requirement } }))
      .sort((a, b) => a.checkId.localeCompare(b.checkId) ||
        a.requirement.milestoneId.localeCompare(b.requirement.milestoneId) ||
        a.requirement.requirementId.localeCompare(b.requirement.requirementId)),
  })).sort((a, b) => a.outcomeId.localeCompare(b.outcomeId));
  const body = { version: PRODUCT_OUTCOME_INDEX_VERSION, outcomes };
  return { ...body, digest: sha256Text(canonicalJson(body)) };
}

export function productOutcomeIndexDigest(
  value: Omit<ProductOutcomeIndex, "digest">,
): string {
  return normalizedOutcomeIndex(value).digest;
}

/** Strict decoder for the persisted outcome index, including its digest. */
export function parseProductOutcomeIndex(raw: unknown): ProductOutcomeIndex | undefined {
  const value = productRecord(raw);
  if (!value || !productOnly(value, ["version", "outcomes", "digest"]) ||
      value.version !== PRODUCT_OUTCOME_INDEX_VERSION ||
      !Array.isArray(value.outcomes) || value.outcomes.length === 0 || value.outcomes.length > 100) {
    return undefined;
  }
  const digest = productDigest(value.digest);
  if (!digest) return undefined;
  const outcomes: ProductOutcomeBinding[] = [];
  const outcomeIds = new Set<string>();
  const checkIds = new Set<string>();
  for (const entry of value.outcomes) {
    const outcome = productRecord(entry);
    if (!outcome || !productOnly(outcome, ["outcomeId", "text", "required", "aggregation", "checks"]) ||
        typeof outcome.required !== "boolean" || outcome.aggregation !== "all-required" ||
        !Array.isArray(outcome.checks)) return undefined;
    const outcomeId = productText(outcome.outcomeId, 100);
    const text = productText(outcome.text);
    if (!outcomeId || !text || outcomeIds.has(outcomeId) ||
        (outcome.required && (outcome.checks.length === 0 || outcome.checks.length > 100)) ||
        (!outcome.required && outcome.checks.length !== 0)) return undefined;
    outcomeIds.add(outcomeId);
    const checks: ProductOutcomeCheckBinding[] = [];
    for (const rawCheck of outcome.checks) {
      const check = productRecord(rawCheck);
      if (!check || !productOnly(check, ["checkId", "requirement"])) return undefined;
      const checkId = productText(check.checkId, 200);
      const requirement = productRequirement(check.requirement);
      if (!checkId || !requirement || checkIds.has(checkId)) return undefined;
      checkIds.add(checkId);
      checks.push({ checkId, requirement });
    }
    outcomes.push({ outcomeId, text, required: outcome.required, aggregation: "all-required", checks });
  }
  const normalized = normalizedOutcomeIndex({ version: PRODUCT_OUTCOME_INDEX_VERSION, outcomes });
  return normalized.digest === digest ? normalized : undefined;
}

function productMetadata(raw: unknown): ProductCandidateMetadata | undefined {
  const value = productRecord(raw);
  if (!value || !productOnly(value, [
    "sourceRevision", "contentManifestDigest", "dependencyLockIdentity",
    "buildSpecificationDigest", "runtimeTarget", "artifactDigest", "goalRevision",
    "goalDigest", "scenarioDigest", "checkerRevision", "outcomeIndexDigest",
    "fixtureRevision", "policyDigest", "runnerRegistryDigest",
  ])) return undefined;
  const sourceRevision = productText(value.sourceRevision, 200);
  const contentManifestDigest = productDigest(value.contentManifestDigest);
  const dependencyLockIdentity = productText(value.dependencyLockIdentity, 200);
  const buildSpecificationDigest = productDigest(value.buildSpecificationDigest);
  const runtimeTarget = productText(value.runtimeTarget, 200);
  const artifactDigest = productDigest(value.artifactDigest);
  const goalRevision = value.goalRevision;
  const goalDigest = productDigest(value.goalDigest);
  const scenarioDigest = productDigest(value.scenarioDigest);
  const checkerRevision = productText(value.checkerRevision, 200);
  const outcomeIndexDigest = productDigest(value.outcomeIndexDigest);
  const fixtureRevision = productText(value.fixtureRevision, 200);
  const policyDigest = productDigest(value.policyDigest);
  const runnerRegistryDigest = productDigest(value.runnerRegistryDigest);
  if (!sourceRevision || !contentManifestDigest || !dependencyLockIdentity ||
      !buildSpecificationDigest || !runtimeTarget || !artifactDigest ||
      typeof goalRevision !== "number" || !Number.isSafeInteger(goalRevision) || goalRevision < 1 ||
      !goalDigest || !scenarioDigest || !checkerRevision || !outcomeIndexDigest ||
      !fixtureRevision || !policyDigest || !runnerRegistryDigest) return undefined;
  return {
    sourceRevision,
    contentManifestDigest,
    dependencyLockIdentity,
    buildSpecificationDigest,
    runtimeTarget,
    artifactDigest,
    goalRevision,
    goalDigest,
    scenarioDigest,
    checkerRevision,
    outcomeIndexDigest,
    fixtureRevision,
    policyDigest,
    runnerRegistryDigest,
  };
}

export function deriveProductCandidateDigest(
  goalRevision: number,
  metadata: ProductCandidateMetadata,
): string {
  return sha256Text(canonicalJson({
    version: PRODUCT_EVALUATION_COMPANION_VERSION,
    goalRevision,
    metadata,
  }));
}

/** Decode and authenticate the versioned product companion. */
export function parseProductCandidateCompanion(
  raw: unknown,
): ProductCandidateCompanion | undefined {
  const value = productRecord(raw);
  if (!value || !productOnly(value, ["version", "candidateDigest", "metadata", "outcomeIndex", "artifact"]) ||
      value.version !== PRODUCT_EVALUATION_COMPANION_VERSION) return undefined;
  const candidateDigest = productDigest(value.candidateDigest);
  const metadata = productMetadata(value.metadata);
  const outcomeIndex = parseProductOutcomeIndex(value.outcomeIndex);
  const artifact = value.artifact === undefined ? undefined : parseProductArtifactReference(value.artifact);
  if (!candidateDigest || !metadata || !outcomeIndex ||
      (value.artifact !== undefined && !artifact) ||
      metadata.outcomeIndexDigest !== outcomeIndex.digest ||
      candidateDigest !== deriveProductCandidateDigest(metadata.goalRevision, metadata)) return undefined;
  return {
    version: PRODUCT_EVALUATION_COMPANION_VERSION,
    candidateDigest,
    metadata,
    outcomeIndex,
    ...(artifact === undefined ? {} : { artifact }),
  };
}

function sameCandidate(a: EvaluationCandidate, b: EvaluationCandidate): boolean {
  return (
    a.projectRevision === b.projectRevision &&
    a.workspace === b.workspace &&
    a.candidateDigest === b.candidateDigest
  );
}

// Proof-like origins only: a skipped milestone, a research report or a
// helper-only pass can never establish a criterion.
function originCanProve(
  origin: EvidenceOrigin,
  criterion: EvaluationCriterion,
): boolean {
  if (origin === "research-report" || origin === "milestone-skip" || origin === "user-feedback") return false;
  if (origin === "helper-test") return false;
  if (criterion.check !== undefined) {
    // An integrated journey check is proved only by host-observed integrated
    // evidence on the same candidate; a green component row cannot satisfy it.
    if (criterion.check.kind === "journey") {
      return origin === "integrated-check";
    }
    return origin === "integrated-check" || origin === "row-check";
  }
  return origin === "integrated-check" || origin === "director-judgment";
}

const WORST: readonly EvaluationOutcome[] = [
  "failed",
  "unknown",
  "unsupported",
  "waived",
  "verified",
];

export function evaluateProject(input: {
  candidate: EvaluationCandidate;
  criteria: readonly EvaluationCriterion[];
  evidence: readonly EvaluationEvidence[];
  at?: number;
  /** Strict product batches require exact check IDs and one matching batch. */
  strict?: boolean;
  batchId?: string;
  product?: ProductCandidateCompanion;
}): ProjectEvaluation {
  const at = input.at ?? Date.now();
  const strict = input.strict === true || input.product !== undefined ||
    input.criteria.some((criterion) => criterion.checkIds !== undefined);
  const outcomes: Record<string, EvaluationOutcome> = {};
  const gaps: ProjectEvaluation["gaps"] = [];
  const criterionIds = new Set<string>();
  let batchInvalid = false;
  for (const criterion of input.criteria) {
    if (criterionIds.has(criterion.id)) batchInvalid = true;
    criterionIds.add(criterion.id);
  }
  for (const entry of input.evidence) {
    const criterion = input.criteria.find((candidate) => candidate.id === entry.criterionId);
    if (strict && !criterion) {
      batchInvalid = true;
      continue;
    }
    if (strict && criterion?.checkIds !== undefined &&
        (!entry.checkId || !criterion.checkIds.includes(entry.checkId))) {
      batchInvalid = true;
    }
  }
  for (const criterion of input.criteria) {
    let current: EvaluationEvidence[];
    let invalidChecks = false;
    if (criterion.checkIds !== undefined) {
      const checkIds = criterion.checkIds;
      if (checkIds.length === 0 || new Set(checkIds).size !== checkIds.length ||
          criterion.aggregation !== "all-required") {
        invalidChecks = true;
        current = [];
      } else {
        const selected: EvaluationEvidence[] = [];
        for (const checkId of checkIds) {
          const matches = input.evidence.filter((entry) =>
            entry.criterionId === criterion.id &&
            entry.checkId === checkId &&
            sameCandidate(entry.candidate, input.candidate) &&
            originCanProve(entry.origin, criterion) &&
            entry.observation !== "user-feedback" &&
            (!strict || entry.batchId === input.batchId),
          );
          // A missing or duplicated subcheck is unknown, never a pass by
          // virtue of a sibling or by choosing the best observation.
          if (matches.length !== 1) invalidChecks = true;
          selected.push(...matches);
        }
        current = selected;
      }
    } else {
      current = input.evidence.filter((entry) =>
        entry.criterionId === criterion.id &&
        sameCandidate(entry.candidate, input.candidate) &&
        originCanProve(entry.origin, criterion) &&
        entry.observation !== "user-feedback" &&
        (!strict || entry.batchId === input.batchId),
      );
    }
    let outcome: EvaluationOutcome;
    if (invalidChecks || current.length === 0) {
      outcome = "unknown";
    } else {
      outcome = WORST.find((candidate) =>
        current.some((entry) => entry.outcome === candidate),
      )!;
      const waived = current.find((entry) => entry.outcome === "waived");
      if (outcome === "waived" && !waived?.waiver?.reason) {
        outcome = "unknown";
      }
    }
    outcomes[criterion.id] = outcome;
    if (outcome === "failed" || outcome === "unknown" || outcome === "unsupported" ||
        (strict && outcome === "waived")) {
      gaps.push({ criterionId: criterion.id, outcome, text: criterion.text });
    }
  }
  if (input.criteria.length === 0) {
    gaps.push({
      criterionId: "criteria",
      outcome: "unknown",
      text: "no acceptance criteria were declared; delivery cannot be proved",
    });
  }
  if (strict && input.product === undefined) {
    gaps.push({
      criterionId: "product-companion",
      outcome: "unknown",
      text: "product proof requires its versioned candidate companion",
    });
  }
  if (batchInvalid) {
    gaps.push({
      criterionId: "product-batch",
      outcome: "unknown",
      text: "orphaned, duplicated or mismatched product evidence invalidates the batch",
    });
  }
  const summary = {
    verified: 0,
    failed: 0,
    unknown: 0,
    unsupported: 0,
    waived: 0,
  };
  for (const outcome of Object.values(outcomes)) summary[outcome] += 1;
  const complete = gaps.length === 0 && !batchInvalid &&
    (!strict || (input.product !== undefined &&
      Object.values(outcomes).every((outcome) => outcome === "verified")));
  return {
    version: PROJECT_EVALUATION_VERSION,
    candidate: input.candidate,
    at,
    state: complete ? "complete" : "incomplete",
    criteria: [...input.criteria],
    evidence: [...input.evidence],
    outcomes,
    summary,
    gaps,
    ...(input.product === undefined ? {} : { product: input.product }),
    ...(input.batchId === undefined ? {} : { batchId: input.batchId }),
  };
}

// ── Corrective work ───────────────────────────────────────────────

export interface CorrectiveHistoryEntry {
  fingerprint: string;
  milestoneRef?: string;
  at: number;
  outcome: "attempted" | "resolved";
}

export function correctiveFingerprint(text: string): string {
  return createHash("sha256")
    .update(bounded(text, 500).toLowerCase())
    .digest("hex")
    .slice(0, 16);
}

// Decide what one gap becomes. It never expands the product silently: the
// milestone text is the gap itself, and repeated or oscillating findings stop
// with an explanation instead of an infinite roadmap.
export function planCorrectiveWork(input: {
  gapText: string;
  history: readonly CorrectiveHistoryEntry[];
  recoveryBudget?: number;
}): {
  action: "add" | "dedupe" | "stop";
  fingerprint: string;
  milestoneText?: string;
  reason: string;
} {
  const budget = Math.max(1, input.recoveryBudget ?? 3);
  const fingerprint = correctiveFingerprint(input.gapText);
  const matching = input.history.filter(
    (entry) => entry.fingerprint === fingerprint,
  );
  if (matching.some((entry) => entry.outcome === "resolved")) {
    return {
      action: "dedupe",
      fingerprint,
      reason: "this finding was already resolved; no new milestone is added",
    };
  }
  if (matching.length >= budget) {
    return {
      action: "stop",
      fingerprint,
      reason: `the same finding was attempted ${matching.length} times without resolving; a human decision or a different approach is required`,
    };
  }
  const recent = input.history.slice(-4).map((entry) => entry.fingerprint);
  if (
    recent.length === 4 &&
    recent[0] === recent[2] &&
    recent[1] === recent[3] &&
    recent[0] !== recent[1]
  ) {
    return {
      action: "stop",
      fingerprint,
      reason:
        "corrective work is oscillating between two findings; stop and explain instead of looping",
    };
  }
  return {
    action: "add",
    fingerprint,
    milestoneText: `Corrective: ${bounded(input.gapText, 300)}`,
    reason:
      "a confirmed gap becomes one bounded corrective milestone rechecked through the native loop",
  };
}

// ── Integrated journey ───────────────────────────────────────────

export interface JourneyCheck {
  name: string;
  kind: "frontend" | "backend" | "integrated" | "compatibility" | "policy" | "performance";
  passed: boolean;
  evidence?: string[];
}

// A journey passes only when every integrated check passes: separate green
// component tests cannot mask a failing integrated journey.
export function evaluateJourney(
  checks: readonly JourneyCheck[],
): { verdict: "pass" | "fail"; failing: string[]; reason: string } {
  const failing = checks
    .filter((check) => !check.passed)
    .map((check) => `${check.kind}:${check.name}`);
  const hasIntegrated = checks.some((check) => check.kind === "integrated");
  if (!hasIntegrated) {
    return {
      verdict: "fail",
      failing,
      reason: "no integrated journey check exists; component tests alone prove nothing",
    };
  }
  if (failing.length > 0) {
    return {
      verdict: "fail",
      failing,
      reason: `the integrated candidate fails: ${failing.join(", ")}`,
    };
  }
  return { verdict: "pass", failing: [], reason: "every integrated check passed" };
}

// ── Delivery report ──────────────────────────────────────────────

export function deliveryReport(evaluation: ProjectEvaluation): string {
  const lines = [
    `Project evaluation (${evaluation.state}) for candidate ${evaluation.candidate.candidateDigest.slice(0, 12)} at project revision ${evaluation.candidate.projectRevision}:`,
    `${evaluation.summary.verified} verified, ${evaluation.summary.failed} failed, ${evaluation.summary.unknown} unknown, ${evaluation.summary.unsupported} unsupported, ${evaluation.summary.waived} waived.`,
  ];
  if (evaluation.gaps.length > 0) {
    lines.push(
      "Remaining gaps:",
      ...evaluation.gaps
        .slice(0, 12)
        .map((gap) => `- [${gap.outcome}] ${gap.criterionId}: ${gap.text}`),
    );
  }
  lines.push(
    evaluation.state === "complete"
      ? "Delivery is supported by current integrated evidence."
      : "Delivery is NOT established: the gaps above need corrective work or an explicit human decision.",
  );
  return lines.join("\n");
}

// ── Future AppPilot feedback contract ────────────────────────────

export const APP_PILOT_FEEDBACK_CONTRACT = {
  version: 1 as const,
  future: true as const,
  direction: "AppPilot -> Director",
  fields: [
    "persona",
    "journey",
    "steps",
    "expected",
    "actual",
    "severity",
    "evidenceRefs",
    "uncertainty",
  ] as const,
  authority:
    "feedback only: it is never an approval, a permission or a substitute for deterministic checks",
} as const;

export function appPilotFeedbackContract(): typeof APP_PILOT_FEEDBACK_CONTRACT {
  return APP_PILOT_FEEDBACK_CONTRACT;
}


function restoreCandidate(raw: unknown): EvaluationCandidate | undefined {
  const value = productRecord(raw);
  if (!value || !productOnly(value, ["projectRevision", "workspace", "candidateDigest"])) {
    return undefined;
  }
  const projectRevision = value.projectRevision;
  const workspace = productText(value.workspace, 2_000);
  const candidateDigest = productText(value.candidateDigest, 200);
  if (typeof projectRevision !== "number" || !Number.isSafeInteger(projectRevision) ||
      projectRevision < 0 || !workspace || !candidateDigest) return undefined;
  return { projectRevision, workspace, candidateDigest };
}

function restoreCriterion(raw: unknown): EvaluationCriterion | undefined {
  const value = productRecord(raw);
  if (!value || !productOnly(value, ["id", "text", "source", "check", "checkIds", "aggregation"])) {
    return undefined;
  }
  const id = productText(value.id, 200);
  const text = productText(value.text);
  if (!id || !text || (value.source !== "user" && value.source !== "host" && value.source !== "plan")) {
    return undefined;
  }
  let check: EvaluationCriterion["check"];
  if (value.check !== undefined) {
    const rawCheck = productRecord(value.check);
    if (!rawCheck || !productOnly(rawCheck, ["kind", "detail"]) ||
        (rawCheck.kind !== "command" && rawCheck.kind !== "path" &&
          rawCheck.kind !== "coverage" && rawCheck.kind !== "journey")) return undefined;
    const detail = rawCheck.detail === undefined ? undefined : productText(rawCheck.detail, 500);
    if (rawCheck.detail !== undefined && !detail) return undefined;
    check = { kind: rawCheck.kind, ...(detail === undefined ? {} : { detail }) };
  }
  let checkIds: string[] | undefined;
  if (value.checkIds !== undefined) {
    if (!Array.isArray(value.checkIds) || value.checkIds.length === 0 || value.checkIds.length > 100) {
      return undefined;
    }
    const seen = new Set<string>();
    checkIds = [];
    for (const entry of value.checkIds) {
      const checkId = productText(entry, 200);
      if (!checkId || seen.has(checkId)) return undefined;
      seen.add(checkId);
      checkIds.push(checkId);
    }
    if (value.aggregation !== "all-required") return undefined;
  } else if (value.aggregation !== undefined) {
    return undefined;
  }
  return {
    id,
    text,
    source: value.source,
    ...(check === undefined ? {} : { check }),
    ...(checkIds === undefined ? {} : { checkIds }),
    ...(checkIds === undefined ? {} : { aggregation: "all-required" as const }),
  };
}

const EVALUATION_OUTCOMES = new Set<EvaluationOutcome>([
  "verified", "failed", "unknown", "unsupported", "waived",
]);
const EVIDENCE_ORIGINS = new Set<EvidenceOrigin>([
  "integrated-check", "row-check", "director-judgment", "research-report", "helper-test", "milestone-skip", "user-feedback",
]);
const OBSERVATION_KINDS = new Set<ProductObservationKind>([
  "verified", "assertion-failed", "runner-failed", "unsupported", "unknown", "user-feedback",
]);

function restoreEvidence(raw: unknown): EvaluationEvidence | undefined {
  const value = productRecord(raw);
  if (!value || !productOnly(value, [
    "criterionId", "outcome", "detail", "evidence", "at", "origin", "candidate",
    "waiver", "checkId", "batchId", "observation", "artifact",
  ])) return undefined;
  const criterionId = productText(value.criterionId, 200);
  const at = productCount(value.at);
  const candidate = restoreCandidate(value.candidate);
  if (!criterionId || at === undefined || !candidate ||
      typeof value.outcome !== "string" || !EVALUATION_OUTCOMES.has(value.outcome as EvaluationOutcome) ||
      typeof value.origin !== "string" || !EVIDENCE_ORIGINS.has(value.origin as EvidenceOrigin) ||
      !Array.isArray(value.evidence) || value.evidence.length > 100) return undefined;
  const refs: string[] = [];
  for (const entry of value.evidence) {
    const ref = productText(entry, 500);
    if (!ref) return undefined;
    refs.push(ref);
  }
  const detail = value.detail === undefined ? undefined : productText(value.detail, 500);
  if (value.detail !== undefined && !detail) return undefined;
  let waiver: { reason: string; by: string } | undefined;
  if (value.waiver !== undefined) {
    const rawWaiver = productRecord(value.waiver);
    if (!rawWaiver || !productOnly(rawWaiver, ["reason", "by"])) return undefined;
    const reason = productText(rawWaiver.reason, 500);
    const by = productText(rawWaiver.by, 200);
    if (!reason || !by) return undefined;
    waiver = { reason, by };
  }
  const checkId = value.checkId === undefined ? undefined : productText(value.checkId, 200);
  const batchId = value.batchId === undefined ? undefined : productText(value.batchId, 200);
  if ((value.checkId !== undefined && !checkId) || (value.batchId !== undefined && !batchId)) {
    return undefined;
  }
  const observation = value.observation === undefined ? undefined : value.observation;
  if (observation !== undefined &&
      (typeof observation !== "string" || !OBSERVATION_KINDS.has(observation as ProductObservationKind))) {
    return undefined;
  }
  const artifact = value.artifact === undefined ? undefined : parseProductArtifactReference(value.artifact);
  if (value.artifact !== undefined && !artifact) return undefined;
  return {
    criterionId,
    outcome: value.outcome as EvaluationOutcome,
    ...(detail === undefined ? {} : { detail }),
    evidence: refs,
    at,
    origin: value.origin as EvidenceOrigin,
    candidate,
    ...(waiver === undefined ? {} : { waiver }),
    ...(checkId === undefined ? {} : { checkId }),
    ...(batchId === undefined ? {} : { batchId }),
    ...(observation === undefined ? {} : { observation: observation as ProductObservationKind }),
    ...(artifact === undefined ? {} : { artifact }),
  };
}

function restoreSummary(raw: unknown): ProjectEvaluation["summary"] | undefined {
  const value = productRecord(raw);
  if (!value || !productOnly(value, ["verified", "failed", "unknown", "unsupported", "waived"])) {
    return undefined;
  }
  const summary = {} as ProjectEvaluation["summary"];
  for (const key of ["verified", "failed", "unknown", "unsupported", "waived"] as const) {
    const count = productCount(value[key]);
    if (count === undefined) return undefined;
    summary[key] = count;
  }
  return summary;
}

function restoreOutcomes(raw: unknown): Record<string, EvaluationOutcome> | undefined {
  const value = productRecord(raw);
  if (!value || Object.keys(value).length > 100) return undefined;
  const outcomes: Record<string, EvaluationOutcome> = {};
  for (const [key, entry] of Object.entries(value)) {
    const id = productText(key, 200);
    if (!id || typeof entry !== "string" || !EVALUATION_OUTCOMES.has(entry as EvaluationOutcome)) {
      return undefined;
    }
    outcomes[id] = entry as EvaluationOutcome;
  }
  return outcomes;
}

function restoreGaps(raw: unknown): ProjectEvaluation["gaps"] | undefined {
  if (!Array.isArray(raw) || raw.length > 100) return undefined;
  const gaps: ProjectEvaluation["gaps"] = [];
  for (const entry of raw) {
    const value = productRecord(entry);
    if (!value || !productOnly(value, ["criterionId", "outcome", "text"])) return undefined;
    const criterionId = productText(value.criterionId, 200);
    const text = productText(value.text);
    if (!criterionId || !text || typeof value.outcome !== "string" ||
        !EVALUATION_OUTCOMES.has(value.outcome as EvaluationOutcome)) return undefined;
    gaps.push({ criterionId, outcome: value.outcome as EvaluationOutcome, text });
  }
  return gaps;
}

function sameSummary(a: ProjectEvaluation["summary"], b: ProjectEvaluation["summary"]): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function legacySummaryMatches(
  outcomes: Record<string, EvaluationOutcome>,
  summary: ProjectEvaluation["summary"],
): boolean {
  const expected = { verified: 0, failed: 0, unknown: 0, unsupported: 0, waived: 0 };
  for (const outcome of Object.values(outcomes)) expected[outcome] += 1;
  return sameSummary(expected, summary);
}

/**
 * Restore one persisted project evaluation fail-closed. Product records are
 * recomputed from their validated evidence and companion; legacy records keep
 * their historical no-evidence compatibility while still rejecting malformed
 * nested values and altered summaries.
 */
export function restoreProjectEvaluation(raw: unknown): ProjectEvaluation | undefined {
  const value = productRecord(raw);
  if (!value || !productOnly(value, [
    "version", "candidate", "at", "state", "criteria", "evidence", "outcomes",
    "summary", "gaps", "product", "batchId",
  ]) || value.version !== PROJECT_EVALUATION_VERSION) return undefined;
  const candidate = restoreCandidate(value.candidate);
  const at = productCount(value.at);
  if (!candidate || at === undefined ||
      (value.state !== "evaluating" && value.state !== "complete" &&
        value.state !== "incomplete" && value.state !== "blocked") ||
      !Array.isArray(value.criteria) || value.criteria.length > 100 ||
      !Array.isArray(value.evidence) || value.evidence.length > 1_000) return undefined;
  const criteria: EvaluationCriterion[] = [];
  const criterionIds = new Set<string>();
  for (const entry of value.criteria) {
    const criterion = restoreCriterion(entry);
    if (!criterion || criterionIds.has(criterion.id)) return undefined;
    criterionIds.add(criterion.id);
    criteria.push(criterion);
  }
  const evidence: EvaluationEvidence[] = [];
  for (const entry of value.evidence) {
    const decoded = restoreEvidence(entry);
    if (!decoded) return undefined;
    evidence.push(decoded);
  }
  const outcomes = restoreOutcomes(value.outcomes);
  const summary = restoreSummary(value.summary);
  const gaps = restoreGaps(value.gaps);
  const product = value.product === undefined ? undefined : parseProductCandidateCompanion(value.product);
  const batchId = value.batchId === undefined ? undefined : productText(value.batchId, 200);
  if (!outcomes || !summary || !gaps || (value.product !== undefined && !product) ||
      (value.batchId !== undefined && !batchId)) return undefined;
  const productMode = product !== undefined || batchId !== undefined ||
    criteria.some((criterion) => criterion.checkIds !== undefined);
  if (product && (product.candidateDigest !== candidate.candidateDigest ||
      product.metadata.goalRevision !== candidate.projectRevision)) return undefined;
  if (productMode) {
    if (product) {
      const required = product.outcomeIndex.outcomes.filter((outcome) => outcome.required);
      if (criteria.length !== required.length) return undefined;
      for (const outcome of required) {
        const criterion = criteria.find((entry) => entry.id === outcome.outcomeId);
        if (!criterion || criterion.aggregation !== "all-required" ||
            canonicalJson(criterion.checkIds) !== canonicalJson(outcome.checks.map((check) => check.checkId))) {
          return undefined;
        }
      }
    }
    const recomputed = evaluateProject({
      candidate,
      criteria,
      evidence,
      at,
      strict: true,
      ...(batchId === undefined ? {} : { batchId }),
      ...(product === undefined ? {} : { product }),
    });
    if (recomputed.state !== value.state || canonicalJson(recomputed.outcomes) !== canonicalJson(outcomes) ||
        !sameSummary(recomputed.summary, summary) || canonicalJson(recomputed.gaps) !== canonicalJson(gaps)) {
      return undefined;
    }
    return recomputed;
  }
  // Legacy evaluations without evidence remain readable history. A complete
  // legacy record must at least be internally coherent; product records never
  // take this compatibility branch.
  if (!legacySummaryMatches(outcomes, summary)) return undefined;
  if (value.state === "complete" &&
      (gaps.length !== 0 || Object.values(outcomes).some((outcome) => outcome !== "verified"))) {
    return undefined;
  }
  if (evidence.length > 0) {
    const recomputed = evaluateProject({ candidate, criteria, evidence, at });
    if (recomputed.state !== value.state || canonicalJson(recomputed.outcomes) !== canonicalJson(outcomes) ||
        !sameSummary(recomputed.summary, summary) || canonicalJson(recomputed.gaps) !== canonicalJson(gaps)) {
      return undefined;
    }
    return recomputed;
  }
  return {
    version: PROJECT_EVALUATION_VERSION,
    candidate,
    at,
    state: value.state,
    criteria,
    evidence,
    outcomes,
    summary,
    gaps,
  };
}
