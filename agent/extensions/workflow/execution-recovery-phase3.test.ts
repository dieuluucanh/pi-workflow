/** Phase 3: incident-aware progress, targeted context and scripted row 19. */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildContinuationDraft,
  buildPauseNotice,
  createBuildContinuationController,
} from "./direct-build-continuation.ts";
import { createProgressLedger } from "./direct-build-progress.ts";
import { createShellRecovery } from "./shell-recovery.ts";
import {
  createRecoveryIncidentTracker,
  summarizeIncidentProgress,
} from "./recovery-policy.ts";
import { createAdviceDeduplicator, mergeRecoveryContext } from "./execution-context.ts";

const scope = {
  mode: "build",
  owner: "ordinary",
  planPath: ".pi/plans/p.md",
  totalRows: 3,
  remainingRows: 3,
  firstOpenRef: "1",
  doneSignature: "[]",
  doneIds: [],
  sessionRef: "sess-1",
  generation: 1,
};

function facts(over: Record<string, unknown> = {}) {
  return {
    outcome: "completed" as const,
    stopReason: null,
    hasPendingMessages: false,
    continueAlreadyRequested: false,
    usageTokens: 1000,
    contextLimitTokens: 200_000,
    nowMs: 10,
    pausedReason: null,
    ...over,
  };
}

test("phase3: edited-but-still-failing retains incident while earning activity credit", () => {
  const tracker = createRecoveryIncidentTracker();
  const ledger = createProgressLedger();
  const base = {
    scopeId: "row-19",
    obligationId: "approval-flow",
    failureClass: "timeout",
    assertion: "FAIL approval dialog",
    expectedOutcome: "dialog appears",
  };
  tracker.observe({ ...base, inputRevision: "rev-1" });
  tracker.observe({ ...base, inputRevision: "rev-2" });
  const progress = ledger.observe({
    rowRef: "1",
    evidence: [
      { kind: "content", key: "src/driver.ts", state: "digest-2" },
    ],
    incidents: {
      openSymptoms: summarizeIncidentProgress(tracker, "row-19").unresolvedSymptoms,
      recurring: true,
    },
  });
  assert.equal(progress.meaningful, true, "the edit is real activity");
  assert.equal(progress.incidents?.recurring, true);
  assert.equal(progress.incidents?.activityCreditsResolution, false);
  assert.equal(tracker.open("row-19").length, 1, "the unresolved symptom stays open");
});

test("phase3: oscillating edits do not clear or renew recovery unboundedly", () => {
  const ledger = createProgressLedger();
  const first = ledger.observe({
    rowRef: "1",
    evidence: [{ kind: "content", key: "src/a.ts", state: "A" }],
  });
  const second = ledger.observe({
    rowRef: "1",
    evidence: [{ kind: "content", key: "src/a.ts", state: "B" }],
  });
  const third = ledger.observe({
    rowRef: "1",
    evidence: [{ kind: "content", key: "src/a.ts", state: "A" }],
  });
  assert.equal(first.meaningful, true);
  assert.equal(second.meaningful, true);
  assert.equal(third.meaningful, false, "A/B/A churn is not net-new progress");
});

test("phase3: recovery directive changes continuation text and suppression pauses usefully", () => {
  const controller = createBuildContinuationController();
  controller.arm(scope, 0);
  const diagnostic = controller.decide(
    scope,
    facts({
      recovery: {
        action: "request-diagnostic",
        reason: "same-symptom-across-edits",
        nextObjective: "Find the first missing event approval_requested; use one new probe.",
        nonDiscriminatingAttempts: 0,
      },
      evidence: { rowRef: "1", meaningful: false, reasons: [], accepted: [], repeated: [], blocked: [], unknown: [] },
    }),
  );
  assert.equal(diagnostic.action, "continue");
  if (diagnostic.action === "continue") {
    assert.match(diagnostic.recoveryContext ?? "", /first missing event/);
    const draft = buildContinuationDraft({
      planPath: scope.planPath,
      remainingRows: scope.remainingRows,
      firstOpenRef: scope.firstOpenRef,
      recover: diagnostic.reason === "recover",
      lastReason: null,
      recoveryContext: diagnostic.recoveryContext ?? null,
    });
    assert.match(draft, /Recovery objective|first missing event|Find the first missing event/);
  }
  const suppressed = controller.decide(
    scope,
    facts({
      recovery: {
        action: "suppress-retry",
        reason: "non-discriminating-recovery-attempts",
        nextObjective: "Use a genuinely different approach.",
        nonDiscriminatingAttempts: 2,
      },
      evidence: { rowRef: "1", meaningful: false, reasons: [], accepted: [], repeated: [], blocked: [], unknown: [] },
    }),
  );
  assert.equal(suppressed.action, "stop");
  if (suppressed.action === "stop") {
    assert.equal(suppressed.reason, "recovery-required");
    const notice = buildPauseNotice({
      reason: suppressed.reason,
      done: 0,
      remaining: 3,
      firstOpenRef: "1",
      detail: "Repeated identical symptom after non-discriminating attempts.",
    });
    assert.match(notice, /genuinely different approach/);
  }
});

test("phase3 e2e row19: second matching symptom requests a changed probe, keeps assertions, then fresh pass clears", () => {
  const recovery = createShellRecovery({ mode: "enforce" });
  const masked = "exit: 1\nFAIL approval presentation: never appeared within 10s\nAssertionError: approval_presentation";
  const first = recovery.observe(masked, false, "node --test approval-flow.test.ts");
  assert.match(first ?? "", /nonzero exit/);
  assert.match(first ?? "", /teardown/);
  assert.match(first ?? "", /approval presentation/);
  // Edit happens; same failure recurs at the same boundary.
  const second = recovery.observe(
    masked.replace("10s", "20s"),
    false,
    "node --test approval-flow.test.ts",
  );
  assert.match(second ?? "", /first missing event|First missing outcome/);
  assert.match(second ?? "", /approval presentation/);
  assert.match(second ?? "", /full assertion set|complete original assertion set/i);
  const repeated = recovery.observe(masked, false, "node --test approval-flow.test.ts");
  assert.equal(repeated, null, "the same advice is not repeated");
  // Two non-discriminating, completed continuation attempts suppress the
  // identical auto-retry. A proposed draft that never starts, an aborted turn
  // and a useful diagnostic are not charged.
  assert.ok(recovery.recoveryDirective());
  recovery.noteProposedContinuation(); // vetoed draft: the host never starts it
  assert.equal(recovery.settleContinuation({ outcome: "completed" }).reason, "never-started");
  recovery.noteProposedContinuation();
  recovery.noteContinuationStarted();
  assert.equal(recovery.settleContinuation({ outcome: "aborted" }).reason, "aborted");
  recovery.noteProposedContinuation();
  recovery.noteContinuationStarted();
  recovery.observe("Error: dependency missing", true, "node --test approval-flow.test.ts");
  assert.equal(
    recovery.settleContinuation({ outcome: "completed" }).reason,
    "discriminating-evidence",
  );
  assert.notEqual(recovery.recoveryDirective()?.action, "suppress-retry");
  recovery.noteProposedContinuation();
  recovery.noteContinuationStarted();
  assert.equal(recovery.settleContinuation({ outcome: "completed" }).charged, true);
  recovery.noteProposedContinuation();
  recovery.noteContinuationStarted();
  assert.equal(recovery.settleContinuation({ outcome: "completed" }).charged, true);
  assert.equal(recovery.recoveryDirective()?.action, "suppress-retry");
  // A fresh complete pass clears the relevant incident without a false pass
  // from an unrelated check.
  const unrelated = recovery.observe("PASS something-else\nexit: 0", false, "node --test other.test.ts");
  assert.equal(unrelated, null);
  assert.ok(recovery.incidentSummary().length > 0);
  const relevant = recovery.observe(
    "PASS approval_presentation\nPASS child_exit_code_zero\nPASS bounded_teardown\nexit: 0",
    false,
    "node --test approval-flow.test.ts",
  );
  assert.equal(relevant, null);
  assert.equal(recovery.incidentSummary().length, 0, "relevant clean pass clears the incident");
});

test("phase3: continuation and tool results share one advice deduplicator", () => {
  const dedupe = createAdviceDeduplicator();
  const ctx = {
    isFailure: true,
    firstMissingOutcome: "approval_requested",
    previousApproach: "edit #1",
    requiredProof: "full assertion set",
    nextObjective: "trace the producer",
  };
  const toolAdvice = dedupe.renderOnce(ctx, "row-19");
  assert.ok(toolAdvice);
  const merged = mergeRecoveryContext("Keep user steering intact", toolAdvice, dedupe, "row-19");
  assert.equal(merged, "Keep user steering intact");
  const fresh = "Next diagnostic objective: inspect child lifetime";
  const added = mergeRecoveryContext("Keep user steering intact", fresh, dedupe, "row-19");
  assert.match(added, /Keep user steering intact/);
  assert.match(added, /inspect child lifetime/);
});
