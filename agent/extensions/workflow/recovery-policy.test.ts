/** Recovery policy: scoped incident grouping, ordered guards, observe mode. */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applyRecoveryMode,
  classifyRecoveryFailure,
  createRecoveryIncidentTracker,
  decideRecovery,
  DEFAULT_RECOVERY_MODE,
  incidentFingerprint,
  observeRecoveryDecision,
  replayObserve,
  summarizeIncidentProgress,
} from "./recovery-policy.ts";

test("incidents: volatile timestamps/durations/temp roots do not split the symptom", () => {
  const a = incidentFingerprint({
    scopeId: "row-19",
    obligationId: "approval-test",
    failureClass: "timeout",
    assertion: "FAIL approval dialog after 10s at 2026-12-15T12:00:00Z in C:/Users/x/AppData/Local/Temp/t1",
    expectedOutcome: "dialog appears",
  });
  const b = incidentFingerprint({
    scopeId: "row-19",
    obligationId: "approval-test",
    failureClass: "timeout",
    assertion: "FAIL approval dialog after 20 milliseconds at 2026-12-16T01:02:03Z in /tmp/different",
    expectedOutcome: "dialog appears",
  });
  assert.equal(a, b);
});

test("incidents: different assertions with the same timeout are distinct", () => {
  const tracker = createRecoveryIncidentTracker();
  const first = tracker.observe({
    scopeId: "row-19", obligationId: "suite", failureClass: "timeout",
    assertion: "FAIL approval dialog", expectedOutcome: "approval appears", inputRevision: "rev-1",
  });
  const second = tracker.observe({
    scopeId: "row-19", obligationId: "suite", failureClass: "timeout",
    assertion: "FAIL teardown completion", expectedOutcome: "process exits", inputRevision: "rev-1",
  });
  assert.ok(first.incident && second.incident);
  assert.notEqual(first.incident!.id, second.incident!.id);
  assert.equal(tracker.open().length, 2);
});

test("incidents: second matching symptom across edits is detectable; edits do not clear it", () => {
  const tracker = createRecoveryIncidentTracker();
  const base = {
    scopeId: "row-19", obligationId: "approval-test", failureClass: "timeout",
    assertion: "FAIL approval dialog", expectedOutcome: "dialog appears",
  };
  const one = tracker.observe({ ...base, inputRevision: "rev-1" });
  assert.equal(one.symptomCount, 1);
  assert.equal(one.repeated, false);
  const two = tracker.observe({ ...base, inputRevision: "rev-2" });
  assert.equal(two.symptomCount, 2);
  assert.equal(two.repeated, true);
  assert.equal(two.incident!.observations.length, 2);
  assert.equal(two.incident!.observations[1]!.inputRevision, "rev-2");
});

test("incidents: expected nonzero output is not an incident; unrelated PASS does not clear", () => {
  const tracker = createRecoveryIncidentTracker();
  const expected = tracker.observe({
    scopeId: "row-19", obligationId: "negative", failureClass: "nonzero-exit",
    assertion: "expected failure", expectedOutcome: "exit 1", expectedFailure: true, exitCode: 1,
  });
  assert.equal(expected.accepted, false);
  assert.equal(tracker.open().length, 0);
  const real = tracker.observe({
    scopeId: "row-19", obligationId: "approval-test", failureClass: "timeout",
    assertion: "FAIL approval dialog", expectedOutcome: "dialog appears", exitCode: 1,
  });
  assert.equal(real.accepted, true);
  const cleared = tracker.recordPass({
    scopeId: "row-19", obligationId: "unrelated-test", inputRevision: "rev-2",
  });
  assert.deepEqual(cleared, []);
  assert.equal(tracker.open().length, 1);
  const relevant = tracker.recordPass({
    scopeId: "row-19", obligationId: "approval-test", inputRevision: "rev-2", evidence: "approval-pass",
  });
  assert.deepEqual(relevant, [real.incident!.id]);
  assert.equal(tracker.open().length, 0);
});

test("incidents: bounded recent set and four observations per incident", () => {
  const tracker = createRecoveryIncidentTracker({ maxIncidents: 2, maxObservationsPerIncident: 4 });
  for (let i = 0; i < 5; i += 1) {
    tracker.observe({
      scopeId: "s", obligationId: `t${i}`, failureClass: "error",
      assertion: `FAIL t${i}`, expectedOutcome: "ok",
    });
  }
  assert.equal(tracker.all().length, 2);
  for (let i = 0; i < 8; i += 1) {
    tracker.observe({
      scopeId: "s", obligationId: "t4", failureClass: "error",
      assertion: "FAIL t4", expectedOutcome: "ok", inputRevision: `rev-${i}`,
    });
  }
  assert.ok(tracker.all().every((incident) => incident.observations.length <= 4));
});

test("incidents: progress separation keeps activity credit distinct from resolution", () => {
  const tracker = createRecoveryIncidentTracker();
  tracker.observe({
    scopeId: "row-19", obligationId: "approval", failureClass: "timeout",
    assertion: "FAIL approval", expectedOutcome: "dialog", inputRevision: "rev-1",
  });
  tracker.observe({
    scopeId: "row-19", obligationId: "approval", failureClass: "timeout",
    assertion: "FAIL approval", expectedOutcome: "dialog", inputRevision: "rev-2",
  });
  const summary = summarizeIncidentProgress(tracker, "row-19");
  assert.equal(summary.recurring, true);
  assert.equal(summary.openIncidentIds.length, 1);
  assert.equal(summary.activityCreditsResolution, false);
});

test("decision table: guard precedence and ordered recovery actions", () => {
  const abort = decideRecovery({
    guards: { userAbort: true },
    activity: { providerRetry: true },
    failure: { symptomCount: 2 },
  });
  assert.equal(abort.action, "yield");
  assert.equal(abort.reason, "user-abort");

  const restriction = decideRecovery({
    guards: { quarantinedShell: true, permittedAlternatives: ["read files", "explain restriction"] },
    human: { requiredChoice: true },
  });
  assert.equal(restriction.action, "surface-restriction");
  assert.match(restriction.nextObjective ?? "", /read files/);

  const wait = decideRecovery({
    activity: { childActive: true, phase: "child running", elapsedMs: 1200, lastEvidence: "tool ok", cancelAvailable: true },
    failure: { symptomCount: 3 },
  });
  assert.equal(wait.action, "wait");
  assert.match(wait.nextObjective ?? "", /child running/);
  assert.match(wait.nextObjective ?? "", /1200 ms/);

  const human = decideRecovery({
    human: { requiredChoice: true, missingFields: ["rollback", "operator"], requestId: "R22" },
    failure: { symptomCount: 2 },
  });
  assert.equal(human.action, "ask-human");
  assert.match(human.nextObjective ?? "", /rollback, operator/);

  const first = decideRecovery({
    failure: { symptomCount: 1, failureClass: "timeout", nonDiscriminatingAttempts: 0 },
  });
  assert.equal(first.action, "record-failure");

  const second = decideRecovery({
    failure: {
      symptomCount: 2, failureClass: "timeout", nonDiscriminatingAttempts: 0,
      firstMissingEvent: "approval_requested", expectedOutcome: "dialog appears",
      expectedVsObserved: "dialog never appears", previousApproach: "edited timeout to 20s",
      requiredProof: "fresh approval dialog + exit 0",
    },
  });
  assert.equal(second.action, "request-diagnostic");
  assert.match(second.nextObjective ?? "", /approval_requested/);
  assert.match(second.nextObjective ?? "", /edited timeout to 20s/);
  assert.match(second.nextObjective ?? "", /fresh approval dialog/);

  const suppressed = decideRecovery({
    failure: { symptomCount: 4, nonDiscriminatingAttempts: 2, firstMissingEvent: "approval_requested" },
  });
  assert.equal(suppressed.action, "suppress-retry");
  assert.match(suppressed.nextObjective ?? "", /different approach/);

  const check = decideRecovery({
    failure: { symptomCount: 1 },
    checks: { failed: ["v1"], stale: ["v2"], requiredOpen: ["v3"] },
  });
  // Failure is present at count 1 so first-failure intentionally wins; with
  // no failure, exact missing checks are selected.
  assert.equal(check.action, "record-failure");
  const checksOnly = decideRecovery({ checks: { failed: ["v1"], stale: ["v2"], requiredOpen: ["v3"] } });
  assert.equal(checksOnly.action, "run-check");
  assert.match(checksOnly.nextObjective ?? "", /failed:v1/);
  assert.match(checksOnly.nextObjective ?? "", /stale:v2/);
  assert.match(checksOnly.nextObjective ?? "", /open:v3/);

  const accept = decideRecovery({ checks: { allSatisfied: true } });
  assert.equal(accept.action, "accept");
});

test("observe mode: emits redacted comparison with zero side effects", () => {
  assert.equal(DEFAULT_RECOVERY_MODE, "advise");
  const trace = [
    {
      id: "row19-run-a",
      input: {
        failure: {
          symptomCount: 2, nonDiscriminatingAttempts: 0, failureClass: "timeout",
          firstMissingEvent: "approval_requested", expectedOutcome: "dialog appears",
          expectedVsObserved: "approval dialog never appears", previousApproach: "edit #1",
          requiredProof: "full assertion set",
        },
        evidenceRefs: ["row:19", "call:c2", "token=secret-value"],
      },
      actualAction: "continue",
      providerTurns: 1,
      blockedCalls: 0,
      todoChanged: false,
      proofChanged: false,
    },
  ];
  const comparisons = replayObserve(trace);
  assert.equal(comparisons.length, 1);
  const comparison = comparisons[0]!;
  assert.equal(comparison.mode, "observe");
  assert.equal(comparison.recommendation, "request-diagnostic");
  assert.equal(comparison.actualAction, "continue");
  assert.equal(comparison.differs, true);
  assert.equal(comparison.applied, false);
  assert.deepEqual(comparison.effects, {
    providerTurns: 0,
    blockedCalls: 0,
    changedTodo: false,
    changedProof: false,
  });
  assert.equal(JSON.stringify(comparison).includes("secret-value"), false);
  const applied = applyRecoveryMode("observe", decideRecovery(trace[0]!.input));
  assert.equal(applied.applied, false);
  assert.equal(applied.guidance, null);
  const off = applyRecoveryMode("off", decideRecovery(trace[0]!.input));
  assert.equal(off.visible, false);
  const advise = applyRecoveryMode("advise", decideRecovery(trace[0]!.input));
  assert.equal(advise.applied, false);
  assert.equal(advise.visible, true);
  const enforce = applyRecoveryMode("enforce", decideRecovery(trace[0]!.input));
  assert.equal(enforce.applied, true);
  assert.equal(observeRecoveryDecision({ ...trace[0]!, actualAction: "request-diagnostic" }).differs, false);
});

test("failure classification: structured facts beat misleading text", () => {
  const result = classifyRecoveryFailure({
    permissionDenied: true,
    output: "AssertionError: expected 1 to be 2",
  });
  assert.equal(result.category, "permissions");
  assert.equal(result.confidence, "structured");
  // Text is not even admitted as a conflicting fact once a structured fact exists.
  assert.deepEqual(result.conflicting, []);
});

test("failure classification: every category comes from a structured fact", () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ humanDecisionRequired: true }, "human-decision"],
    [{ providerError: true }, "provider-failure"],
    [{ contextDegraded: true }, "context-degradation"],
    [{ timedOut: true }, "process-lifetime"],
    [{ aborted: true }, "process-lifetime"],
    [{ toolContractError: true }, "tool-contract"],
    [{ verificationMismatch: true }, "verification-mismatch"],
    [{ dependencyMissing: true }, "dependency"],
    [{ compileError: true }, "compilation"],
    [{ environmentError: true }, "environment"],
    [{ externalDependency: true }, "external-dependency"],
    [{ missingInformation: "rollback ref" }, "missing-information"],
    [{ maskedExit: true }, "test-infrastructure"],
    [{ assertion: "FAIL row 1" }, "assertion"],
  ];
  for (const [facts, expected] of cases) {
    assert.equal(classifyRecoveryFailure(facts as any).category, expected);
  }
});

test("failure classification: conflicting structured evidence is reported", () => {
  const result = classifyRecoveryFailure({
    permissionDenied: true,
    providerError: true,
    timedOut: true,
  });
  assert.equal(result.category, "permissions");
  assert.deepEqual(result.conflicting, ["provider-failure", "process-lifetime"]);
  assert.ok(result.reasons.length >= 3);
});

test("failure classification: text is advisory only and unknown stays unknown", () => {
  assert.equal(
    classifyRecoveryFailure({ output: "TimeoutError: approval dialog" }).category,
    "process-lifetime",
  );
  assert.equal(
    classifyRecoveryFailure({ output: "exit code: 1" }).category,
    "test-infrastructure",
  );
  assert.equal(
    classifyRecoveryFailure({ output: "FAIL checkout total" }).category,
    "assertion",
  );
  const unknown = classifyRecoveryFailure({ output: "everything is fine" });
  assert.equal(unknown.category, "unknown");
  assert.equal(unknown.confidence, "unknown");
});

test("failure classification: terminal escapes and PTY wording never change facts", () => {
  const result = classifyRecoveryFailure({
    maskedExit: true,
    output: "\u001b[31mTTY hang: waiting for terminal\u001b[0m exit code: 1",
  });
  assert.equal(result.category, "test-infrastructure");
  assert.equal(result.confidence, "structured");
});

test("incidents: owner, run, workspace and row isolate identity while edits do not", () => {
  const base = {
    scopeId: "session-1",
    obligationId: "row:1",
    failureClass: "assertion",
    assertion: "FAIL checkout total",
    expectedOutcome: "exit 0",
  };
  const reference = incidentFingerprint(base);
  const dimensions: Array<[string, string]> = [
    ["owner", "orchestrator"],
    ["runId", "run-1"],
    ["workspace", "C:/work/a"],
    ["rowRef", "1"],
  ];
  for (const [key, value] of dimensions) {
    assert.notEqual(
      incidentFingerprint({ ...base, [key]: value }),
      reference,
      `${key} must isolate the incident`,
    );
  }
  assert.equal(
    incidentFingerprint({ ...base, inputRevision: "r9", exitCode: 1, maskedExit: true }),
    reference,
    "revision and observed outcome stay separate from the symptom identity",
  );
});
