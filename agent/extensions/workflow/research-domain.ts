/**
 * Pure domain interpretation of a REVIEWED research report.
 *
 * This module deliberately has no transport, model, filesystem or session
 * dependency. It turns an accepted Director review into versioned domain
 * facts and narrow role projections. A report receipt by itself never reaches
 * these functions: callers must supply an accept/accept-partial review.
 */
import { createHash } from "node:crypto";

import {
  validateResearchCitation,
  type ResearchRegistry,
  type ResearchSourceRecord,
} from "./research-evidence.ts";
import type { ResearcherReport } from "./researcher-leaf.ts";

export const DOMAIN_EVIDENCE_VERSION = 1 as const;

export type DomainFactStatus =
  | "owner-requirement"
  | "confirmed-external-constraint"
  | "reference-convention"
  | "hypothesis"
  | "conflict";

export type DomainSourceQuality = "owner" | "primary" | "secondary" | "unsupported";

export interface DomainSourceReference {
  sourceId: string;
  url?: string;
  locator?: string;
  version?: string;
  contentDigest?: string;
  retrievedAt?: number;
  quality: DomainSourceQuality;
}

export interface DomainApplicability {
  region?: string;
  policy?: string;
  goalRevision?: number;
  planHash?: string;
  milestoneRef?: string;
}

export interface DomainFact {
  id: string;
  outcomeIds: string[];
  claim: string;
  topic: string;
  source: DomainSourceReference;
  version: string;
  applicability: DomainApplicability;
  checkedAt: number;
  counterexample?: string;
  confidence: "low" | "medium" | "high";
  status: DomainFactStatus;
  revision: number;
  supersedes?: string;
}

export type DomainQuestionCategory =
  | "role"
  | "vocabulary"
  | "state-transition"
  | "exception"
  | "recovery"
  | "data-boundary"
  | "authoritative-reference";

export interface DomainQuestion {
  id: string;
  outcomeIds: string[];
  category: DomainQuestionCategory;
  text: string;
  dedupeKey: string;
  factIds?: string[];
  createdAt: number;
}

export interface DomainTransition {
  id: string;
  role: string;
  from: string;
  to: string;
  highImpact: boolean;
  normal?: string;
  exception?: string;
  recovery?: string;
  factIds: string[];
}

export interface DomainTransitionCase {
  transitionId: string;
  kind: "normal" | "exception" | "recovery";
  role: string;
  from: string;
  to: string;
  expectation: string;
  factIds: string[];
  independentlySupported: boolean;
}

export interface DomainConflict {
  id: string;
  factIds: string[];
  winningFactId?: string;
  applicability: string;
  sourceQuality: string;
  decisionImpact: string;
}

export interface DomainDependent {
  id: string;
  kind: "scenario" | "evidence" | "question" | "transition";
  factIds: string[];
}

export interface DomainInvalidation {
  revision: number;
  factId: string;
  dependentIds: string[];
  reason: string;
  at: number;
}

export interface DomainEvidenceRecord {
  version: typeof DOMAIN_EVIDENCE_VERSION;
  revision: number;
  facts: DomainFact[];
  questions: DomainQuestion[];
  transitions: DomainTransition[];
  conflicts: DomainConflict[];
  dependents: DomainDependent[];
  invalidations: DomainInvalidation[];
  updatedAt: number;
}

export interface DomainReview {
  decision: "accept" | "accept-partial";
  rationale: string;
  /** Required for partial adoption; unknowns remain attached to the record. */
  partialCoverageRationale?: string;
  acceptedScope?: readonly string[];
  unresolved?: readonly string[];
}

export interface DomainIngestInput {
  record?: DomainEvidenceRecord;
  report: ResearcherReport;
  registry: ResearchRegistry;
  review: DomainReview;
  operationId: string;
  reportDigest: string;
  outcomeIds?: readonly string[];
  applicability?: DomainApplicability;
  ownerRequirements?: readonly string[];
  externalConstraints?: boolean;
  counterexamples?: Readonly<Record<string, string>>;
  now?: number;
}

export interface DomainIngestResult {
  ok: boolean;
  record: DomainEvidenceRecord;
  facts: DomainFact[];
  code?: string;
  reason?: string;
}

function bounded(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalized(value: string): string {
  return bounded(value.toLowerCase(), 500).replace(/[^a-z0-9]+/g, " ").trim();
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => bounded(value, 200)).filter(Boolean))];
}

function sameApplicability(left: DomainApplicability, right: DomainApplicability): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function createDomainEvidenceRecord(input: { at?: number } = {}): DomainEvidenceRecord {
  return {
    version: DOMAIN_EVIDENCE_VERSION,
    revision: 0,
    facts: [],
    questions: [],
    transitions: [],
    conflicts: [],
    dependents: [],
    invalidations: [],
    updatedAt: input.at ?? Date.now(),
  };
}

/** A small, bounded question set; never an open-ended research loop. */
export function focusedDomainQuestions(input: {
  outcome: string;
  outcomeId?: string;
  existing?: readonly DomainQuestion[];
  facts?: readonly DomainFact[];
  maxQuestions?: number;
  now?: number;
}): DomainQuestion[] {
  const outcome = bounded(input.outcome, 500);
  const outcomeId = bounded(input.outcomeId, 100) || "outcome";
  const outcomeIds = [outcomeId];
  const known = new Set(
    (input.existing ?? []).map((question) => question.dedupeKey),
  );
  for (const fact of input.facts ?? []) {
    known.add(normalized(fact.claim));
    known.add(`${outcomeId}:${normalized(fact.topic)}`);
  }
  const candidates: Array<{ category: DomainQuestionCategory; text: string }> = [
    { category: "role", text: `Which role owns the ${outcome} outcome and may change its state?` },
    { category: "vocabulary", text: `Which exact vocabulary and persisted states define ${outcome}?` },
    { category: "state-transition", text: `Which normal state transitions produce ${outcome}?` },
    { category: "exception", text: `Which exception can prevent or partially complete ${outcome}?` },
    { category: "recovery", text: `What recovery is required after a failed or interrupted ${outcome}?` },
    { category: "data-boundary", text: `Which data and state must remain inside the ${outcome} boundary?` },
    { category: "authoritative-reference", text: `Which authoritative, versioned reference settles the remaining ${outcome} uncertainty?` },
  ];
  const max = Math.max(0, Math.min(7, Math.trunc(input.maxQuestions ?? 5)));
  const questions: DomainQuestion[] = [];
  const at = input.now ?? Date.now();
  for (const candidate of candidates) {
    if (questions.length >= max) break;
    const key = `${outcomeId}:${candidate.category}`;
    const claimKey = normalized(candidate.text);
    if (known.has(key) || known.has(claimKey)) continue;
    known.add(key);
    known.add(claimKey);
    questions.push({
      id: `dq-${hash(`${outcomeId}:${candidate.category}`).slice(0, 12)}`,
      outcomeIds,
      category: candidate.category,
      text: candidate.text,
      dedupeKey: key,
      createdAt: at,
    });
  }
  return questions;
}

/** Bound retrieval before any transport is called. */
export function domainRetrievalPlan(input: {
  questions: readonly DomainQuestion[];
  budget?: { calls?: number; retrievals?: number; ms?: number; maxBytes?: number };
  freshnessMs?: number;
}): {
  questions: DomainQuestion[];
  maxCalls: number;
  maxRetrievals: number;
  maxBytes: number;
  maxMs: number;
  freshnessMs: number;
} {
  const questions = input.questions.slice(0, 5);
  return {
    questions,
    maxCalls: Math.max(0, Math.min(5, Math.trunc(input.budget?.calls ?? 2))),
    maxRetrievals: Math.max(0, Math.min(4, Math.trunc(input.budget?.retrievals ?? 2))),
    maxBytes: Math.max(0, Math.min(100_000, Math.trunc(input.budget?.maxBytes ?? 20_000))),
    maxMs: Math.max(0, Math.min(60_000, Math.trunc(input.budget?.ms ?? 10_000))),
    freshnessMs: Math.max(1, Math.min(30 * 86_400_000, Math.trunc(input.freshnessMs ?? 7 * 86_400_000))),
  };
}

function sourceReference(source: ResearchSourceRecord, locator?: string): DomainSourceReference {
  return {
    sourceId: source.sourceId,
    url: source.url,
    ...(locator || source.locator ? { locator: bounded(locator || source.locator, 200) } : {}),
    ...(source.version ? { version: bounded(source.version, 100) } : {}),
    contentDigest: source.contentDigest,
    retrievedAt: source.retrievedAt,
    quality: source.host === "owner" ? "owner" : "primary",
  };
}

function citationTargets(report: ResearcherReport): Array<{ sourceId?: string; url?: string }> {
  const targets: Array<{ sourceId?: string; url?: string }> = [];
  const add = (entry: string): void => {
    const value = bounded(entry, 500);
    if (/^src-[0-9a-f]{12}(?:\s|$)/.test(value)) {
      targets.push({ sourceId: value.split(/\s+/)[0] });
    } else if (/^https?:\/\//i.test(value)) {
      targets.push({ url: value.split(/\s+/)[0] });
    }
  };
  report.citations.forEach(add);
  for (const finding of report.findings) finding.evidence.forEach(add);
  return targets;
}

/**
 * Ingest only a reviewed report. Unsupported claims remain hypotheses and can
 * never become Planner constraints or verifier expectations.
 */
export function ingestReviewedDomainReport(input: DomainIngestInput): DomainIngestResult {
  const record = input.record ?? createDomainEvidenceRecord({ at: input.now });
  if (input.review.decision !== "accept" && input.review.decision !== "accept-partial") {
    return { ok: false, record, facts: [], code: "unreviewed", reason: "a report receipt is not a reviewed conclusion" };
  }
  if (
    input.review.decision === "accept-partial" &&
    !input.review.partialCoverageRationale?.trim()
  ) {
    return {
      ok: false,
      record,
      facts: [],
      code: "partial-rationale-required",
      reason: "partial adoption requires an explicit coverage rationale and retained unknowns",
    };
  }
  const targets = citationTargets(input.report);
  const sources: ResearchSourceRecord[] = [];
  for (const target of targets) {
    const validated = validateResearchCitation(input.registry, target);
    if (!validated.ok) {
      return { ok: false, record, facts: [], code: validated.code, reason: validated.reason };
    }
    if (!sources.some((source) => source.sourceId === validated.source.sourceId)) {
      sources.push(validated.source);
    }
  }
  const at = input.now ?? Date.now();
  const outcomeIds = unique(input.outcomeIds ?? [input.operationId]);
  const applicability = input.applicability ?? {};
  const acceptedScope = new Set((input.review.acceptedScope ?? []).map(normalized));
  const facts: DomainFact[] = [];
  let next = record;
  for (const [index, finding] of input.report.findings.entries()) {
    if (acceptedScope.size > 0 && !acceptedScope.has(normalized(finding.claim))) continue;
    const findingTargets = citationTargets({
      ...input.report,
      citations: [],
      findings: [finding],
    });
    const validated = findingTargets.length > 0
      ? findingTargets.map((target) => validateResearchCitation(input.registry, target))
      : [];
    if (validated.some((result) => !result.ok)) {
      const failure = validated.find((result) => !result.ok);
      return { ok: false, record: next, facts, code: failure?.ok === false ? failure.code : "fabricated", reason: failure?.ok === false ? failure.reason : "invalid citation" };
    }
    const source = validated.find((result) => result.ok)?.ok === true
      ? validated.find((result) => result.ok)!.source
      : sources[0];
    const baseReference: DomainSourceReference = source
      ? sourceReference(source, finding.evidence[0])
      : {
          sourceId: `local-${hash(`${input.operationId}:${index}:${finding.claim}`).slice(0, 12)}`,
          quality: "unsupported",
        };
    const isOwnerRequirement = (input.ownerRequirements ?? []).some(
      (claim) => normalized(claim) === normalized(finding.claim),
    );
    const reference: DomainSourceReference = isOwnerRequirement
      ? { ...baseReference, quality: "owner" }
      : baseReference;
    const status: DomainFactStatus = isOwnerRequirement
      ? "owner-requirement"
      : input.externalConstraints === true && source && finding.confidence !== "low"
        ? "confirmed-external-constraint"
        : "hypothesis";
    const topic = bounded(finding.claim.split(/[:|]/)[0] || finding.claim, 120) || "domain";
    const id = `df-${hash(`${input.operationId}:${input.reportDigest}:${index}:${source?.sourceId ?? "local"}:${finding.claim}`).slice(0, 16)}`;
    const duplicate = next.facts.find((fact) =>
      fact.id === id ||
      (normalized(fact.claim) === normalized(finding.claim) &&
        fact.source.sourceId === reference.sourceId &&
        fact.version === (source?.version ?? "unversioned") &&
        sameApplicability(fact.applicability, applicability))
    );
    if (duplicate) continue;
    const fact: DomainFact = {
      id,
      outcomeIds,
      claim: bounded(finding.claim, 500),
      topic,
      source: reference,
      version: bounded(source?.version ?? "unversioned", 100),
      applicability,
      checkedAt: at,
      ...(input.counterexamples?.[finding.claim] === undefined
        ? {}
        : { counterexample: bounded(input.counterexamples[finding.claim], 300) }),
      confidence: finding.confidence,
      status,
      revision: next.revision + 1,
    };
    facts.push(fact);
    next = { ...next, revision: next.revision + 1, facts: [...next.facts, fact], updatedAt: at };
  }
  const resolved = resolveDomainConflicts(next);
  return { ok: true, record: resolved, facts };
}

/** Resolve conflicts without deleting either claim or its provenance. */
export function resolveDomainConflicts(record: DomainEvidenceRecord): DomainEvidenceRecord {
  const groups = new Map<string, DomainFact[]>();
  for (const fact of record.facts) {
    const key = `${[...fact.outcomeIds].sort().join(",")}|${normalized(fact.topic)}`;
    const group = groups.get(key) ?? [];
    group.push(fact);
    groups.set(key, group);
  }
  const conflicts: DomainConflict[] = [];
  const status = new Map<string, DomainFactStatus>();
  const quality = { owner: 4, primary: 3, secondary: 2, unsupported: 1 } as const;
  for (const group of groups.values()) {
    const claims = new Set(group.map((fact) => normalized(fact.claim)));
    if (claims.size < 2) continue;
    const applicable = [...group].sort((left, right) => {
      const scope = Object.keys(left.applicability).length - Object.keys(right.applicability).length;
      return scope !== 0 ? scope : quality[right.source.quality] - quality[left.source.quality];
    });
    const winner = applicable[0];
    const tied = applicable.filter((fact) =>
      fact.source.quality === winner.source.quality &&
      JSON.stringify(fact.applicability) === JSON.stringify(winner.applicability)
    );
    const decisive = tied.length === 1 ? winner : undefined;
    const id = `dc-${hash(group.map((fact) => fact.id).sort().join(":")).slice(0, 16)}`;
    conflicts.push({
      id,
      factIds: group.map((fact) => fact.id),
      ...(decisive ? { winningFactId: decisive.id } : {}),
      applicability: decisive ? "exact applicability and source quality" : "applicability/source quality tied",
      sourceQuality: decisive ? decisive.source.quality : "unresolved",
      decisionImpact: decisive
        ? `Use ${decisive.id} only for its stated scope; the other claim remains history.`
        : "A Director/owner decision is required before either claim can govern work.",
    });
    for (const fact of group) {
      if (decisive && fact.id === decisive.id) continue;
      status.set(fact.id, "conflict");
    }
  }
  const nextFacts = record.facts.map((fact) => {
    const nextStatus = status.get(fact.id);
    return nextStatus ? { ...fact, status: nextStatus } : fact;
  });
  const nextConflicts = [...record.conflicts];
  for (const conflict of conflicts) {
    if (!nextConflicts.some((entry) => entry.id === conflict.id)) nextConflicts.push(conflict);
  }
  const conflictedIds = new Set(status.keys());
  const invalidationKeys = new Set(
    record.invalidations.map((entry) => `${entry.factId}:${entry.dependentIds.join(",")}`),
  );
  const newInvalidations: DomainInvalidation[] = [];
  for (const dependent of record.dependents) {
    const factId = dependent.factIds.find((id) => conflictedIds.has(id));
    if (!factId) continue;
    const key = `${factId}:${dependent.id}`;
    if (invalidationKeys.has(key) || newInvalidations.some((entry) => entry.factId === factId && entry.dependentIds.includes(dependent.id))) continue;
    newInvalidations.push({
      revision: record.revision + 1,
      factId,
      dependentIds: [dependent.id],
      reason: "conflicting domain evidence invalidates the dependent scenario or evidence",
      at: record.updatedAt,
    });
  }
  const changed = nextFacts.some((fact, index) => fact.status !== record.facts[index]?.status) ||
    nextConflicts.length !== record.conflicts.length ||
    newInvalidations.length > 0;
  return {
    ...record,
    revision: record.revision + (changed ? 1 : 0),
    facts: nextFacts,
    conflicts: nextConflicts,
    invalidations: [...record.invalidations, ...newInvalidations],
    updatedAt: record.updatedAt,
  };
}

function invalidatedFactIds(record: DomainEvidenceRecord): Set<string> {
  return new Set(record.invalidations.map((invalidation) => invalidation.factId));
}

export function currentDomainFacts(record: DomainEvidenceRecord): DomainFact[] {
  const invalidated = invalidatedFactIds(record);
  const superseded = new Set(
    record.facts.filter((fact) => fact.supersedes !== undefined).map((fact) => fact.supersedes!),
  );
  return record.facts.filter((fact) =>
    !invalidated.has(fact.id) && !superseded.has(fact.id) && fact.status !== "conflict"
  );
}

/** Planner gets concise, source-backed constraints; hypotheses stay out. */
export function domainPlannerConstraints(
  record: DomainEvidenceRecord,
  input: { scope?: DomainApplicability; maxConstraints?: number } = {},
): string[] {
  const scope = input.scope ?? {};
  const constraints = currentDomainFacts(record)
    .filter((fact) =>
      fact.status === "owner-requirement" ||
      fact.status === "confirmed-external-constraint" ||
      fact.status === "reference-convention"
    )
    .filter((fact) =>
      Object.entries(scope).every(([key, value]) => {
        const actual = fact.applicability[key as keyof DomainApplicability];
        return actual === undefined || actual === value;
      })
    )
    .slice(0, Math.max(0, Math.min(12, input.maxConstraints ?? 8)))
    .map((fact) =>
      `${bounded(fact.claim, 240)} [${fact.source.sourceId}; version ${fact.version}; checked ${new Date(fact.checkedAt).toISOString().slice(0, 10)}; ${fact.status}]`
    );
  const conflicts = record.conflicts.filter((conflict) =>
    !conflict.winningFactId &&
    conflict.factIds.some((id) => record.facts.some((fact) => fact.id === id))
  );
  if (conflicts.length > 0) {
    constraints.push(`Conflict remains unresolved for ${conflicts.length} claim group(s); do not treat either claim as a requirement.`);
  }
  return constraints;
}

/** Blind actors receive only the business goal, never research internals. */
export function blindActorBusinessGoal(input: { businessGoal: string }): string {
  return bounded(input.businessGoal, 1_000);
}

/** Verifier expectations need an independent rule or approved external source. */
export function domainVerifierExpectations(
  record: DomainEvidenceRecord,
  input: {
    independentRules?: readonly { expectation: string; evidenceRefs: readonly string[] }[];
    outcomeIds?: readonly string[];
    mode?: "persisted-state" | "integrated-check";
  } = {},
): Array<{ expectation: string; evidenceRefs: string[]; factIds: string[]; mode: string }> {
  const outcomeIds = new Set(input.outcomeIds ?? []);
  const facts = currentDomainFacts(record).filter((fact) =>
    fact.status === "owner-requirement" ||
    fact.status === "confirmed-external-constraint" ||
    fact.status === "reference-convention"
  );
  const expectations: Array<{ expectation: string; evidenceRefs: string[]; factIds: string[]; mode: string }> = [];
  for (const rule of input.independentRules ?? []) {
    const linked = facts.filter((fact) =>
      (outcomeIds.size === 0 || fact.outcomeIds.some((id) => outcomeIds.has(id))) &&
      normalized(rule.expectation).split(" ").some((word) => word.length > 4 && normalized(fact.claim).includes(word))
    );
    expectations.push({
      expectation: bounded(rule.expectation, 500),
      evidenceRefs: unique(rule.evidenceRefs),
      factIds: linked.map((fact) => fact.id),
      mode: input.mode ?? "persisted-state",
    });
  }
  if (expectations.length === 0) {
    for (const fact of facts) {
      if (outcomeIds.size > 0 && !fact.outcomeIds.some((id) => outcomeIds.has(id))) continue;
      // A research citation is not a test pass. Only an approved owner
      // requirement can supply a fallback expectation without a separate
      // independently supported rule; external sources need independentRules.
      if (fact.status !== "owner-requirement" || fact.source.quality !== "owner") continue;
      expectations.push({
        expectation: bounded(fact.claim, 500),
        evidenceRefs: [fact.source.sourceId, ...(fact.source.url ? [fact.source.url] : [])],
        factIds: [fact.id],
        mode: input.mode ?? "persisted-state",
      });
    }
  }
  return expectations.slice(0, 12);
}

/** Generate normal/exception/recovery cases only for supported transitions. */
export function domainTransitionCases(
  record: DomainEvidenceRecord,
  transitions: readonly DomainTransition[],
): DomainTransitionCase[] {
  const cases: DomainTransitionCase[] = [];
  const supported = new Set(
    currentDomainFacts(record)
      .filter((fact) =>
        fact.status === "owner-requirement" ||
        fact.status === "confirmed-external-constraint" ||
        fact.status === "reference-convention"
      )
      .map((fact) => fact.id),
  );
  for (const transition of transitions) {
    if (!transition.highImpact) continue;
    const factIds = transition.factIds.filter((id) => supported.has(id));
    if (factIds.length === 0) continue;
    const independent = true;
    const normal = transition.normal ?? `When ${transition.from} is observed, the supported transition to ${transition.to} must be verified.`;
    cases.push({ transitionId: transition.id, kind: "normal", role: transition.role, from: transition.from, to: transition.to, expectation: bounded(normal, 500), factIds, independentlySupported: independent });
    if (transition.exception !== undefined) {
      cases.push({ transitionId: transition.id, kind: "exception", role: transition.role, from: transition.from, to: transition.to, expectation: bounded(transition.exception, 500), factIds, independentlySupported: independent });
    }
    if (transition.recovery !== undefined) {
      cases.push({ transitionId: transition.id, kind: "recovery", role: transition.role, from: transition.from, to: transition.to, expectation: bounded(transition.recovery, 500), factIds, independentlySupported: independent });
    }
  }
  return cases.slice(0, 30);
}

/**
 * Invalidate dependents by appending a revision record. Original approved fact
 * bytes and scenario/evidence identities remain untouched and inspectable.
 */
export function invalidateDomainDependents(
  record: DomainEvidenceRecord,
  input: { factId: string; reason: string; at?: number },
): DomainEvidenceRecord {
  const fact = record.facts.find((candidate) => candidate.id === input.factId);
  if (!fact) return record;
  const dependentIds = record.dependents
    .filter((dependent) => dependent.factIds.includes(input.factId))
    .map((dependent) => dependent.id);
  const revision = record.revision + 1;
  const at = input.at ?? Date.now();
  return {
    ...record,
    revision,
    invalidations: [...record.invalidations, {
      revision,
      factId: input.factId,
      dependentIds,
      reason: bounded(input.reason, 300) || "domain fact changed",
      at,
    }],
    updatedAt: at,
  };
}
