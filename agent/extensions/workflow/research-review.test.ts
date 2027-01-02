import { test } from "node:test";
import assert from "node:assert/strict";

import { reviewResearchReport } from "./research-review.ts";
import {
  createResearchRegistry,
  recordResearchSource,
} from "./research-evidence.ts";
import { RESEARCH_BUDGET_CEILINGS } from "./research-quality.ts";
import type { ResearcherReport } from "./researcher-leaf.ts";

function fixture() {
  const recorded = recordResearchSource(createResearchRegistry({ projectId: "p" }), {
    url: "https://docs.example.com/receipt",
    body: "partial receipts leave the order open",
    retrievedAt: 100,
    version: "1",
  });
  assert.equal(recorded.ok, true);
  const report: ResearcherReport = {
    question: "receipt rule?",
    findings: [{ claim: "partial receipts leave the order open", evidence: ["section 1"], confidence: "high" }],
    alternatives: [],
    uncertainties: [],
    citations: [(recorded as any).source.sourceId],
  };
  return {
    registry: (recorded as any).registry,
    report,
    basis: { goalRevision: 1, planHash: "plan-a", rowStatus: "plan_ready" },
  };
}

function input(over: Record<string, unknown> = {}) {
  const { registry, report, basis } = fixture();
  return {
    operationId: "research-1",
    report,
    reportDigest: "d".repeat(64),
    registry,
    budget: { ...RESEARCH_BUDGET_CEILINGS.standard },
    basis,
    director: { decision: "accept" as const, rationale: "independent review" },
    includeDomain: false,
    now: 200,
    ...over,
  } as Parameters<typeof reviewResearchReport>[0];
}

test("review: an accepted report has a persisted assessment and accepted scope", () => {
  const result = reviewResearchReport(input());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.value.decision, "accept");
  assert.equal(result.value.operationId, "research-1");
  assert.equal(result.value.reportDigest, "d".repeat(64));
  assert.deepEqual(result.value.acceptedScope, ["partial receipts leave the order open"]);
  assert.equal(result.value.reviewer, "director");
  assert.ok(result.value.remainingBudget.calls > 0);
});

test("review: partial acceptance needs a rationale and retains unknowns", () => {
  const noRationale = reviewResearchReport(input({
    director: { decision: "accept-partial", rationale: "partial" },
    report: { ...fixture().report, uncertainties: ["one source is unavailable"] },
  }));
  assert.equal(noRationale.ok, true);
  if (noRationale.ok) assert.equal(noRationale.value.decision, "refine");
  const partial = reviewResearchReport(input({
    director: {
      decision: "accept-partial",
      rationale: "partial coverage accepted",
      partialCoverageRationale: "the missing source does not affect this milestone",
    },
    report: { ...fixture().report, uncertainties: ["one source is unavailable"] },
  }));
  assert.equal(partial.ok, true);
  if (partial.ok) {
    assert.equal(partial.value.decision, "accept-partial");
    assert.deepEqual(partial.value.unresolved, ["one source is unavailable"]);
  }
});

test("review: fabricated provenance, contradictions and stale evidence cannot be accepted", () => {
  const fabricated = reviewResearchReport(input({
    report: { ...fixture().report, citations: ["src-000000000000"] },
    used: { calls: RESEARCH_BUDGET_CEILINGS.standard.calls },
  }));
  assert.equal(fabricated.ok, true);
  if (fabricated.ok) {
    assert.equal(fabricated.value.decision, "reject");
    assert.deepEqual(fabricated.value.acceptedScope, []);
  }
  const stale = reviewResearchReport(input({
    reviewContext: { maxSourceAgeMs: 10, now: 200, contradictions: ["another version says complete"] },
  }));
  assert.equal(stale.ok, true);
  if (stale.ok) {
    assert.equal(stale.value.decision, "refine");
    assert.ok(stale.value.assessment.issues.some((issue) => issue.code === "stale-source"));
    assert.ok(stale.value.assessment.issues.some((issue) => issue.code === "contradiction"));
  }
});

test("review: alternatives and entailment are reviewed, not inferred from prose", () => {
  const result = reviewResearchReport(input({
    reviewContext: { requireAlternatives: true, requireEntailmentProof: true },
  }));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.ok(result.value.assessment.issues.some((issue) => issue.code === "alternatives-missing"));
    assert.equal(result.value.decision, "refine");
  }
});

test("review: critical defects also block partial acceptance", () => {
  const result = reviewResearchReport(input({
    report: { ...fixture().report, citations: ["src-000000000000"] },
    director: {
      decision: "accept-partial",
      rationale: "partial",
      partialCoverageRationale: "the rest is usable",
    },
  }));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.decision, "refine");
    assert.deepEqual(result.value.acceptedScope, []);
    assert.equal(result.value.domain, undefined);
  }
});

test("review: refinement round ceilings survive reload as a hard stop", () => {
  const result = reviewResearchReport(input({
    director: { decision: "refine", rationale: "check one more source" },
    round: 1,
    maxRounds: 1,
  }));
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.value.decision, "reject");
});
