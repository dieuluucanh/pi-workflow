/** Targeted recovery context and duplicate-advice suppression. */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createAdviceDeduplicator,
  mergeRecoveryContext,
  needsRecoveryContext,
  renderExecutionContext,
} from "./execution-context.ts";
import {
  applyRecoveryMode,
  createRecoveryIncidentTracker,
  decideRecovery,
} from "./recovery-policy.ts";

test("execution context: a normal first pass renders nothing and needs no model request", () => {
  assert.equal(renderExecutionContext({}), null);
  assert.equal(renderExecutionContext({ isFailure: false, relevantFacts: [] }), null);
  assert.equal(needsRecoveryContext({}), false);
});

test("execution context: shows first missing outcome, previous approach, required proof and one objective", () => {
  const rendered = renderExecutionContext({
    isFailure: true,
    firstMissingOutcome: "approval_requested",
    expectedOutcome: "approval dialog appears",
    observedOutcome: "dialog never appears",
    previousApproach: "changed timeout from 10s to 20s",
    requiredProof: "full assertion set with exit 0",
    nextObjective: "trace who emits approval_requested",
    relevantFacts: ["child exited before approval", "fixture echoes command"],
    maskedExit: true,
  })!;
  assert.match(rendered, /First missing outcome: approval_requested/);
  assert.match(rendered, /Previous failed approach: changed timeout/);
  assert.match(rendered, /Required proof: full assertion set/);
  assert.match(rendered, /Next diagnostic objective: trace who emits/);
  assert.match(rendered, /nonzero exit/);
  assert.match(rendered, /teardown/);
  assert.equal((rendered.match(/Next diagnostic objective:/g) ?? []).length, 1);
  assert.equal(serializedSecrets(rendered), false);
});

function serializedSecrets(text: string): boolean {
  return /sk-[a-z0-9]{10,}|password=\S+|Bearer\s+\S+/i.test(text);
}

test("execution context: one probe records hypothesis, experiment, result and recheck", () => {
  const rendered = renderExecutionContext({
    isFailure: true,
    firstMissingOutcome: "approval_requested",
    hypothesis: "the child exits before the approval producer starts",
    discriminatingExperiment:
      "run the approval fixture once with child lifetime logging; approval_requested absent means the producer never starts",
    probeResult: "child exited at 120ms, no approval_requested",
    requiredRecheck: "rerun the full approval assertion set and require exit 0",
    expectedOutcome: "dialog appears",
    observedOutcome: "dialog absent",
  })!;
  assert.match(rendered, /Hypothesis: the child exits/);
  assert.match(rendered, /Next discriminating experiment: run the approval fixture/);
  assert.match(rendered, /Previous probe result: child exited/);
  assert.match(rendered, /Recheck after the probe: rerun the full approval/);
  assert.equal(serializedSecrets(rendered), false);
});

test("execution context: advice deduplicates across tool results and continuation messages", () => {
  const dedupe = createAdviceDeduplicator();
  const objective = {
    firstMissingOutcome: "approval_requested",
    previousApproach: "edit #1",
    requiredProof: "fresh dialog + exit 0",
    nextObjective: "identify producer of approval_requested",
  };
  const first = dedupe.renderOnce(objective, "row-19");
  assert.ok(first);
  assert.equal(dedupe.renderOnce(objective, "row-19"), null);
  assert.ok(dedupe.renderOnce({ ...objective, nextObjective: "different probe" }, "row-19"), "a genuinely new probe is delivered once");
  assert.equal(dedupe.renderOnce({ ...objective }, "row-19"), null);
  const merged = mergeRecoveryContext("User instruction: keep assertion set intact", first, dedupe, "row-19");
  assert.equal(merged, "User instruction: keep assertion set intact");
  const fresh = renderExecutionContext({ ...objective, nextObjective: "check child lifetime" })!;
  const combined = mergeRecoveryContext("User steering: never narrow the test", fresh, dedupe, "row-19");
  assert.match(combined, /User steering: never narrow the test/);
  assert.match(combined, /check child lifetime/);
  assert.equal(mergeRecoveryContext("User steering: never narrow the test", fresh, dedupe, "row-19"), "User steering: never narrow the test");
});

test("execution context: policy decision supplies one new probe while original incident stays open", () => {
  const tracker = createRecoveryIncidentTracker();
  const base = {
    scopeId: "row-19",
    obligationId: "approval-flow",
    failureClass: "timeout",
    assertion: "FAIL approval dialog",
    expectedOutcome: "dialog appears",
    inputRevision: "rev-1",
  };
  const firstObs = tracker.observe(base);
  const secondObs = tracker.observe({ ...base, inputRevision: "rev-2" });
  assert.equal(secondObs.symptomCount, 2);
  const decision = decideRecovery({
    failure: {
      symptomCount: secondObs.symptomCount,
      nonDiscriminatingAttempts: secondObs.incident!.nonDiscriminatingAttempts,
      failureClass: "timeout",
      firstMissingEvent: "approval_requested",
      expectedOutcome: "dialog appears",
      expectedVsObserved: "never appeared",
      previousApproach: "edit #1",
      requiredProof: "full assertion set",
    },
  });
  assert.equal(decision.action, "request-diagnostic");
  const context = renderExecutionContext({
    isFailure: true,
    firstMissingOutcome: "approval_requested",
    expectedOutcome: "dialog appears",
    observedOutcome: "never appeared",
    previousApproach: "edit #1",
    requiredProof: "full assertion set",
    nextObjective: decision.nextObjective,
  });
  assert.ok(context);
  assert.ok(tracker.open("row-19").length > 0, "recording context does not resolve the incident");
  assert.equal(firstObs.accepted, true);
  const observeOnly = applyRecoveryMode("observe", decision);
  assert.equal(observeOnly.applied, false);
});
