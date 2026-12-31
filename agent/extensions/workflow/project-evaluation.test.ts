// M17 - integrated project evaluation and corrective work.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  APP_PILOT_FEEDBACK_CONTRACT,
  appPilotFeedbackContract,
  correctiveFingerprint,
  deliveryReport,
  evaluateJourney,
  evaluateProject,
  planCorrectiveWork,
  restoreProjectEvaluation,
  type CorrectiveHistoryEntry,
  type EvaluationCandidate,
  type EvaluationCriterion,
  type EvaluationEvidence,
} from "./project-evaluation.ts";

const CANDIDATE: EvaluationCandidate = {
  projectRevision: 3,
  workspace: "/w",
  candidateDigest: "cand-1",
};

const CRITERIA: EvaluationCriterion[] = [
  { id: "c1", text: "login works", source: "user", check: { kind: "journey" } },
  { id: "c2", text: "docs look right", source: "user" },
];

function evidence(over: Partial<EvaluationEvidence> = {}): EvaluationEvidence {
  return {
    criterionId: "c1",
    outcome: "verified",
    evidence: ["e2e/login"],
    at: 1,
    origin: "integrated-check",
    candidate: CANDIDATE,
    ...over,
  };
}

test("evaluation: a skip, a research report or a helper pass never proves a criterion", () => {
  const evaluation = evaluateProject({
    candidate: CANDIDATE,
    criteria: CRITERIA,
    evidence: [
      evidence({ origin: "milestone-skip" }),
      evidence({ origin: "research-report" }),
      evidence({ origin: "helper-test" }),
    ],
  });
  assert.equal(evaluation.outcomes.c1, "unknown");
  assert.equal(evaluation.outcomes.c2, "unknown");
  assert.equal(evaluation.state, "incomplete");
});

test("evaluation: stale candidate evidence is unknown, worst outcome wins, waiver needs a reason", () => {
  const stale = evaluateProject({
    candidate: CANDIDATE,
    criteria: CRITERIA,
    evidence: [
      evidence({ candidate: { ...CANDIDATE, candidateDigest: "old" } }),
    ],
  });
  assert.equal(stale.outcomes.c1, "unknown");

  const mixed = evaluateProject({
    candidate: CANDIDATE,
    criteria: CRITERIA,
    evidence: [
      evidence({ outcome: "verified" }),
      evidence({ outcome: "failed", evidence: ["e2e/login"] }),
      evidence({ criterionId: "c2", origin: "director-judgment", outcome: "waived" }),
    ],
  });
  assert.equal(mixed.outcomes.c1, "failed");
  assert.equal(mixed.outcomes.c2, "unknown", "a waiver without a reason is not a waiver");
  assert.equal(mixed.summary.failed, 1);
  assert.equal(mixed.summary.unknown, 1);

  const waived = evaluateProject({
    candidate: CANDIDATE,
    criteria: CRITERIA,
    evidence: [
      evidence(),
      evidence({
        criterionId: "c2",
        origin: "director-judgment",
        outcome: "waived",
        waiver: { reason: "docs are generated", by: "human" },
      }),
    ],
  });
  assert.equal(waived.outcomes.c2, "waived");
  assert.equal(waived.state, "complete");
});

test("journey: green components cannot mask a failing integrated login", () => {
  const masked = evaluateJourney([
    { name: "login form", kind: "frontend", passed: true, evidence: ["ui/login"] },
    { name: "auth api", kind: "backend", passed: true, evidence: ["api/auth"] },
    { name: "login journey", kind: "integrated", passed: false, evidence: ["e2e/login"] },
  ]);
  assert.equal(masked.verdict, "fail");
  assert.deepEqual(masked.failing, ["integrated:login journey"]);

  assert.equal(evaluateJourney([
    { name: "login form", kind: "frontend", passed: true },
    { name: "auth api", kind: "backend", passed: true },
  ]).verdict, "fail", "no integrated check is not a pass");

  assert.equal(evaluateJourney([
    { name: "login form", kind: "frontend", passed: true },
    { name: "auth api", kind: "backend", passed: true },
    { name: "login journey", kind: "integrated", passed: true },
  ]).verdict, "pass");
});

test("corrective: add, dedupe, budget stop and oscillation stop", () => {
  const gap = "integrated login fails";
  const fingerprint = correctiveFingerprint(gap);
  const add = planCorrectiveWork({ gapText: gap, history: [] });
  assert.equal(add.action, "add");
  assert.match(String(add.milestoneText), /^Corrective: integrated login fails/);
  assert.equal(
    planCorrectiveWork({
      gapText: gap,
      history: [{ fingerprint, at: 1, outcome: "resolved" }],
    }).action,
    "dedupe",
  );
  const attempts: CorrectiveHistoryEntry[] = Array.from({ length: 3 }, (_, index) => ({
    fingerprint,
    at: index,
    outcome: "attempted",
  }));
  const stopped = planCorrectiveWork({ gapText: gap, history: attempts });
  assert.equal(stopped.action, "stop");
  assert.match(stopped.reason, /3 times without resolving/);

  const a = correctiveFingerprint("a");
  const b = correctiveFingerprint("b");
  const oscillating: CorrectiveHistoryEntry[] = [a, b, a, b].map((entry, index) => ({
    fingerprint: entry,
    at: index,
    outcome: "attempted",
  }));
  const oscillation = planCorrectiveWork({ gapText: "c", history: oscillating });
  assert.equal(oscillation.action, "stop");
  assert.match(oscillation.reason, /oscillating/);
});

test("report: an incomplete evaluation never claims delivery", () => {
  const evaluation = evaluateProject({
    candidate: CANDIDATE,
    criteria: CRITERIA,
    evidence: [evidence(), evidence({ criterionId: "c2", origin: "director-judgment", outcome: "failed" })],
  });
  const report = deliveryReport(evaluation);
  assert.match(report, /1 verified, 1 failed/);
  assert.match(report, /\[failed\] c2/);
  assert.match(report, /Delivery is NOT established/);
  assert.doesNotMatch(report, /Delivery is supported/);
});

test("AppPilot: the future feedback contract grants no authority", () => {
  const contract = appPilotFeedbackContract();
  assert.equal(contract, APP_PILOT_FEEDBACK_CONTRACT);
  assert.equal(contract.future, true);
  assert.match(contract.authority, /never an approval/);
  assert.ok(contract.fields.includes("evidenceRefs"));
});

test("legacy evaluation and no-evidence history remain compatible after strict nested restore", () => {
  const legacy = evaluateProject({
    candidate: CANDIDATE,
    criteria: CRITERIA,
    evidence: [
      evidence(),
      evidence({ criterionId: "c2", origin: "director-judgment", outcome: "verified" }),
    ],
    at: 50,
  });
  assert.deepEqual(restoreProjectEvaluation(JSON.parse(JSON.stringify(legacy))), legacy);

  const historical = evaluateProject({ candidate: CANDIDATE, criteria: CRITERIA, evidence: [], at: 51 });
  assert.deepEqual(restoreProjectEvaluation(JSON.parse(JSON.stringify(historical))), historical);
});

test("restore rejects malformed nested values and altered summaries instead of trusting complete", () => {
  const complete = evaluateProject({
    candidate: CANDIDATE,
    criteria: CRITERIA,
    evidence: [
      evidence(),
      evidence({ criterionId: "c2", origin: "director-judgment", outcome: "verified" }),
    ],
    at: 52,
  });
  assert.equal(complete.state, "complete");
  const alteredSummary = JSON.parse(JSON.stringify(complete));
  alteredSummary.summary.verified = 99;
  assert.equal(restoreProjectEvaluation(alteredSummary), undefined);
  const alteredEnum = JSON.parse(JSON.stringify(complete));
  alteredEnum.evidence[0].outcome = "not-an-outcome";
  assert.equal(restoreProjectEvaluation(alteredEnum), undefined);
  const alteredCheck = JSON.parse(JSON.stringify(complete));
  alteredCheck.criteria[0].check.kind = "not-a-check";
  assert.equal(restoreProjectEvaluation(alteredCheck), undefined);
});

test("strict product check sets require every check and a versioned companion", () => {
  const candidate: EvaluationCandidate = { ...CANDIDATE, candidateDigest: "product-candidate" };
  const criteria: EvaluationCriterion[] = [{
    id: "outcome",
    text: "outcome",
    source: "plan",
    check: { kind: "journey" },
    checkIds: ["check-a", "check-b"],
    aggregation: "all-required",
  }];
  const base = evidence({ criterionId: "outcome", checkId: "check-a", batchId: "batch" });
  const partial = evaluateProject({
    candidate,
    criteria,
    evidence: [base],
    strict: true,
    batchId: "batch",
  });
  assert.equal(partial.outcomes.outcome, "unknown");
  assert.equal(partial.state, "incomplete");
  const withoutCompanion = evaluateProject({
    candidate,
    criteria,
    evidence: [base, evidence({ criterionId: "outcome", checkId: "check-b", batchId: "batch" })],
    strict: true,
    batchId: "batch",
  });
  assert.equal(withoutCompanion.state, "incomplete");
  assert.ok(withoutCompanion.gaps.some((gap) => gap.criterionId === "product-companion"));
});

