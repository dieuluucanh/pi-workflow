import { test } from "node:test";
import assert from "node:assert/strict";

import {
  blindActorBusinessGoal,
  createDomainEvidenceRecord,
  currentDomainFacts,
  domainPlannerConstraints,
  domainRetrievalPlan,
  domainTransitionCases,
  domainVerifierExpectations,
  focusedDomainQuestions,
  ingestReviewedDomainReport,
  invalidateDomainDependents,
  resolveDomainConflicts,
} from "./research-domain.ts";
import {
  createResearchRegistry,
  recordResearchSource,
} from "./research-evidence.ts";
import type { ResearcherReport } from "./researcher-leaf.ts";

function fixture() {
  const recorded = recordResearchSource(createResearchRegistry({ projectId: "p" }), {
    url: "https://docs.example.com/receipts",
    title: "Receipt semantics",
    body: "A partial receipt leaves the order open until all units arrive.",
    retrievedAt: 100,
    version: "2026-01",
    locator: "section 2",
  });
  assert.equal(recorded.ok, true);
  const report: ResearcherReport = {
    question: "When is a receipt complete?",
    findings: [{
      claim: "receipt: a partial receipt leaves the order open",
      evidence: ["section 2"],
      confidence: "high",
    }],
    alternatives: ["a separate return workflow"],
    uncertainties: [],
    citations: [(recorded as any).source.sourceId],
  };
  return { registry: (recorded as any).registry, report, sourceId: (recorded as any).source.sourceId };
}

test("domain: questions are focused, deduplicated and retrieval is bounded", () => {
  const questions = focusedDomainQuestions({ outcome: "order receipt", outcomeId: "receipt", now: 5 });
  assert.ok(questions.length > 0 && questions.length <= 5);
  assert.equal(new Set(questions.map((question) => question.dedupeKey)).size, questions.length);
  const deduped = focusedDomainQuestions({
    outcome: "order receipt",
    outcomeId: "receipt",
    existing: questions,
    now: 6,
  });
  assert.equal(deduped.some((question) => questions.some((known) => known.dedupeKey === question.dedupeKey)), false);
  assert.equal(deduped.length, 2, "only the two not-yet-asked categories remain");
  const plan = domainRetrievalPlan({ questions, budget: { calls: 99, retrievals: 99, ms: 99, maxBytes: 99 }, freshnessMs: 1 });
  assert.ok(plan.maxCalls <= 5 && plan.maxRetrievals <= 4 && plan.maxMs <= 60_000);
  assert.ok(plan.maxBytes <= 100_000 && plan.freshnessMs === 1);
});

test("domain: only a reviewed report becomes versioned facts and role projections", () => {
  const { registry, report, sourceId } = fixture();
  const refused = ingestReviewedDomainReport({
    report,
    registry: { ...registry, sources: [] },
    review: { decision: "accept", rationale: "reviewed" },
    operationId: "op-1",
    reportDigest: "d".repeat(64),
  });
  assert.equal(refused.ok, false);
  const ingested = ingestReviewedDomainReport({
    report,
    registry,
    review: { decision: "accept", rationale: "reviewed source" },
    operationId: "op-1",
    reportDigest: "d".repeat(64),
    outcomeIds: ["receipt"],
    applicability: { goalRevision: 1, milestoneRef: "1" },
    ownerRequirements: ["receipt: a partial receipt leaves the order open"],
    externalConstraints: true,
    now: 200,
  });
  assert.equal(ingested.ok, true);
  const fact = ingested.facts[0]!;
  assert.equal(fact.source.sourceId, sourceId);
  assert.equal(fact.source.locator, "section 2");
  assert.equal(fact.version, "2026-01");
  assert.equal(fact.checkedAt, 200);
  assert.equal(fact.status, "owner-requirement");
  assert.equal(fact.source.quality, "owner");
  assert.equal(fact.applicability.milestoneRef, "1");
  const constraints = domainPlannerConstraints(ingested.record, { scope: { milestoneRef: "1" } });
  assert.ok(constraints.some((line) => line.includes("partial receipt")));
  assert.deepEqual(blindActorBusinessGoal({ businessGoal: "Record every order receipt" }), "Record every order receipt");
  const expectations = domainVerifierExpectations(ingested.record, {
    outcomeIds: ["receipt"],
    independentRules: [{ expectation: "persisted order remains open after a partial receipt", evidenceRefs: ["persisted-state"] }],
  });
  assert.equal(expectations.length, 1);
  assert.deepEqual(expectations[0]!.evidenceRefs, ["persisted-state"]);
  const cases = domainTransitionCases(ingested.record, [{
    id: "receipt-transition",
    role: "clerk",
    from: "order open",
    to: "partly received",
    highImpact: true,
    normal: "persist the partial receipt",
    exception: "do not complete the order",
    recovery: "reconcile the receipt journal",
    factIds: [fact.id],
  }]);
  assert.deepEqual(cases.map((entry) => entry.kind), ["normal", "exception", "recovery"]);
  assert.ok(cases.every((entry) => entry.independentlySupported));
});

test("domain: conflicts preserve claims and changed facts invalidate dependents by revision", () => {
  const { registry, report } = fixture();
  const first = ingestReviewedDomainReport({
    report,
    registry,
    review: { decision: "accept", rationale: "reviewed" },
    operationId: "op-a",
    reportDigest: "a".repeat(64),
    outcomeIds: ["receipt"],
    now: 1,
  });
  const secondReport: ResearcherReport = {
    ...report,
    findings: [{ claim: "receipt: a partial receipt completes the order", evidence: ["section 2"], confidence: "high" }],
  };
  const second = ingestReviewedDomainReport({
    report: secondReport,
    registry,
    review: { decision: "accept", rationale: "reviewed" },
    operationId: "op-b",
    reportDigest: "b".repeat(64),
    outcomeIds: ["receipt"],
    record: first.record,
    now: 2,
  });
  assert.equal(second.ok, true);
  const conflicted = resolveDomainConflicts(second.record);
  assert.ok(conflicted.conflicts.length > 0);
  assert.equal(conflicted.facts.length, 2, "competing claims are retained");
  const withDependent = {
    ...conflicted,
    dependents: [{ id: "scenario-1", kind: "scenario" as const, factIds: [conflicted.facts[0]!.id] }],
  };
  const invalidated = invalidateDomainDependents(withDependent, { factId: conflicted.facts[0]!.id, reason: "new source version", at: 3 });
  assert.equal(invalidated.revision, withDependent.revision + 1);
  assert.deepEqual(invalidated.invalidations.at(-1)!.dependentIds, ["scenario-1"]);
  assert.equal(withDependent.invalidations.length, 0, "original approved bytes are not mutated");
  assert.equal(currentDomainFacts(invalidated).some((fact) => fact.id === conflicted.facts[0]!.id), false);
});

test("domain: an unreviewed receipt is refused by the pure consumer", () => {
  const { registry, report } = fixture();
  const result = ingestReviewedDomainReport({
    report,
    registry,
    operationId: "op",
    reportDigest: "d".repeat(64),
    // Simulate a caller passing a receipt rather than a Director review by
    // using an invalid decision at runtime; the type-level API remains closed.
    review: { decision: "reject" as any, rationale: "receipt only" },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "unreviewed");
  assert.equal(createDomainEvidenceRecord({ at: 1 }).revision, 0);
});

test("domain: partial adoption requires its own coverage rationale", () => {
  const { registry, report } = fixture();
  const base = {
    report,
    registry,
    operationId: "op-partial",
    reportDigest: "e".repeat(64),
  } as const;
  const missing = ingestReviewedDomainReport({
    ...base,
    review: { decision: "accept-partial", rationale: "some coverage" },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "partial-rationale-required");
  const accepted = ingestReviewedDomainReport({
    ...base,
    review: {
      decision: "accept-partial",
      rationale: "some coverage",
      partialCoverageRationale: "the unknown does not affect this milestone",
      unresolved: ["one source unavailable"],
    },
  });
  assert.equal(accepted.ok, true);
});

test("domain: a zero retrieval budget remains zero", () => {
  const plan = domainRetrievalPlan({
    questions: [],
    budget: { calls: 0, retrievals: 0, ms: 0, maxBytes: 0 },
  });
  assert.equal(plan.maxCalls, 0);
  assert.equal(plan.maxRetrievals, 0);
  assert.equal(plan.maxMs, 0);
  assert.equal(plan.maxBytes, 0);
});

test("domain: hypotheses cannot produce independently supported transition cases", () => {
  const { registry, report } = fixture();
  const ingested = ingestReviewedDomainReport({
    report,
    registry,
    review: { decision: "accept", rationale: "reviewed" },
    operationId: "op-hypothesis",
    reportDigest: "f".repeat(64),
    now: 1,
  });
  assert.equal(ingested.ok, true);
  const fact = ingested.facts[0]!;
  assert.equal(fact.status, "hypothesis");
  const cases = domainTransitionCases(ingested.record, [{
    id: "unsupported-transition",
    role: "clerk",
    from: "order open",
    to: "completed",
    highImpact: true,
    factIds: [fact.id],
  }]);
  assert.deepEqual(cases, []);
});

test("domain: conflict resolution invalidates registered dependents by revision", () => {
  const { registry, report } = fixture();
  const first = ingestReviewedDomainReport({
    report,
    registry,
    review: { decision: "accept", rationale: "reviewed" },
    operationId: "op-a",
    reportDigest: "a".repeat(64),
    outcomeIds: ["receipt"],
    now: 1,
  });
  assert.equal(first.ok, true);
  const withDependent = {
    ...first.record,
    dependents: [{
      id: "scenario-receipt",
      kind: "scenario" as const,
      factIds: [first.facts[0]!.id],
    }],
  };
  const secondReport: ResearcherReport = {
    ...report,
    findings: [{
      claim: "receipt: a partial receipt completes the order",
      evidence: ["section 2"],
      confidence: "high",
    }],
  };
  const second = ingestReviewedDomainReport({
    report: secondReport,
    registry,
    record: withDependent,
    review: { decision: "accept", rationale: "reviewed" },
    operationId: "op-b",
    reportDigest: "b".repeat(64),
    outcomeIds: ["receipt"],
    now: 2,
  });
  assert.equal(second.ok, true);
  assert.ok(second.record.conflicts.length > 0);
  assert.ok(second.record.invalidations.some((entry) => entry.dependentIds.includes("scenario-receipt")));
  assert.equal(first.record.invalidations.length, 0, "the original approved record is unchanged");
});

test("domain: an external citation alone is not a verifier expectation or pass", () => {
  const { registry, report } = fixture();
  const ingested = ingestReviewedDomainReport({
    report,
    registry,
    review: { decision: "accept", rationale: "reviewed" },
    operationId: "op-external",
    reportDigest: "1".repeat(64),
    outcomeIds: ["receipt"],
    externalConstraints: true,
    now: 1,
  });
  assert.equal(ingested.ok, true);
  assert.deepEqual(
    domainVerifierExpectations(ingested.record, { outcomeIds: ["receipt"] }),
    [],
    "an independent rule and persisted-state check are still required",
  );
});
