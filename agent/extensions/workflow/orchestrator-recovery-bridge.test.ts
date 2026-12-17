/** Phase 4: child→parent recovery bridge, warm routing and continuity. */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  adaptChildReportToParent,
  boundedChildRecoveryEntry,
  carryIncidentHistory,
  CHILD_RECOVERY_ENTRY_TYPE,
  chooseChildRecoveryRoute,
  createCoalescedNotifier,
  openParentOwnedQuestions,
  parentMayMutateWorktree,
  renderParentDecisionStatus,
  type ChildPacketIdentity,
  type PreviousChildAttempt,
} from "./orchestrator-recovery-bridge.ts";
import { createDecisionRuntime } from "./decision-runtime.ts";
import { createRecoveryIncidentTracker, decideRecovery } from "./recovery-policy.ts";
import { createRecoveryStateStore, createRecoveryRecord } from "./recovery-state.ts";

const current: ChildPacketIdentity = {
  runId: "run-1",
  rowRef: "19",
  attemptId: "a2",
  generation: 2,
  packetKey: "packet-a2",
  contractKey: "contract-1",
  planHash: "plan-hash-1",
  model: "provider/model-1",
  tools: "read,write,bash",
  workspace: "C:/work",
};

function previous(over: Partial<PreviousChildAttempt> = {}): PreviousChildAttempt {
  return {
    attemptId: "a1",
    packetKey: "packet-a1",
    contractKey: "contract-1",
    planHash: "plan-hash-1",
    model: "provider/model-1",
    tools: "read,write,bash",
    workspace: "C:/work",
    status: "reported",
    reportReceived: true,
    retriesUsed: 1,
    ...over,
  };
}

test("phase4: child event and report dedupe into typed failure refs and one parent question", () => {
  const adapted = adaptChildReportToParent({
    events: [
      {
        identity: { runId: "run-1", rowRef: "19", attemptId: "a1", generation: 1 },
        failureClass: "timeout",
        assertion: "FAIL approval dialog",
        stage: "approval",
        expectedOutcome: "dialog appears",
        inputRevision: "rev-2",
        firstMissingEvent: "approval_requested",
      },
    ],
    report: {
      identity: { runId: "run-1", rowRef: "19", attemptId: "a1", generation: 1 },
      outcome: "failed",
      failureKind: "timeout",
      failureRefs: [
        {
          failureClass: "timeout",
          assertion: "FAIL approval dialog",
          stage: "approval",
          expectedOutcome: "dialog appears",
          inputRevision: "rev-2",
        },
      ],
      unresolvedDecisions: [
        { id: "child-q1", summary: "operator must choose rollback", missingFields: ["rollback"] },
      ],
      openItems: ["approve live request"],
    },
  });
  assert.equal(adapted.failureRefs.length, 1);
  assert.equal(adapted.deduped, 1, "the same symptom in event and report counted once");
  assert.equal(adapted.unresolvedDecisions.length, 1);
  assert.equal(adapted.unresolvedDecisions[0]!.owner, "parent");
  assert.equal(adapted.unresolvedDecisions[0]!.childUiAllowed, false);

  const questions = openParentOwnedQuestions(adapted.unresolvedDecisions, { scopePrefix: "run-1" });
  assert.equal(questions.opened, 1);
  assert.equal(questions.deduped, 0);
  assert.equal(questions.childUiForbidden, true);
  assert.equal(questions.runtime.pending().length, 1);
  const again = openParentOwnedQuestions(adapted.unresolvedDecisions, {
    scopePrefix: "run-1",
    runtime: questions.runtime,
  });
  assert.equal(again.opened, 0);
  assert.equal(again.deduped, 1, "no duplicate parent question");
  assert.equal(questions.runtime.pending().length, 1);
});

test("phase4: incident history transfers without proof and acceptance stays current-attempt", () => {
  const tracker = createRecoveryIncidentTracker();
  tracker.observe({
    scopeId: "row-19", obligationId: "approval", failureClass: "timeout",
    assertion: "FAIL approval dialog", expectedOutcome: "dialog appears",
  });
  const carried = carryIncidentHistory(tracker.all(), { rowRef: "19", attemptId: "a2" });
  assert.equal(carried.proofTransferred, false);
  assert.equal(carried.history.length, 1);
  assert.equal(carried.history[0]!.rowRef, "19");
});

test("phase4: warm repair vs fresh retry vs operator decision matrix", () => {
  const warm = chooseChildRecoveryRoute({
    current: { ...current, packetKey: "packet-a1", attemptId: "a2" },
    previous: previous(),
    custody: "released",
  });
  assert.equal(warm.route, "warm-repair");
  assert.equal(warm.requiresFreshAdmission, false);
  assert.equal(warm.acceptanceAttemptId, "a2");
  assert.equal(warm.acceptanceScope, "current-attempt-only");

  for (const changed of [
    { model: "provider/model-2" },
    { tools: "read" },
    { workspace: "C:/other" },
    { planHash: "plan-hash-2" },
    { packetKey: "different-packet" },
  ]) {
    const fresh = chooseChildRecoveryRoute({
      current: { ...current, packetKey: "packet-a1" },
      previous: previous(changed),
      custody: "released",
    });
    assert.equal(fresh.route, "fresh-retry", JSON.stringify(changed));
    assert.equal(fresh.requiresFreshAdmission, true);
  }

  const cap = chooseChildRecoveryRoute({
    current,
    previous: previous({ retriesUsed: 3 }),
    custody: "released",
    retryCap: 3,
  });
  assert.equal(cap.route, "operator-decision");
  assert.equal(cap.reason, "retry-cap");

  const timeout = chooseChildRecoveryRoute({
    current,
    previous: previous({ timeoutOccurred: true }),
    custody: "released",
  });
  assert.equal(timeout.route, "operator-decision");

  const lost = chooseChildRecoveryRoute({
    current,
    previous: previous({ status: "report-lost", reportReceived: false }),
    custody: "released",
  });
  assert.equal(lost.route, "operator-decision");
  assert.equal(lost.reason, "report-lost");

  const late = chooseChildRecoveryRoute({
    current,
    previous: previous({ lastCallbackAttemptId: "a0" }),
    custody: "released",
  });
  assert.equal(late.route, "duplicate-suppressed");
  assert.equal(late.reason, "late-callback-from-obsolete-attempt");

  const backoff = chooseChildRecoveryRoute({
    current,
    previous: previous({ backoffActive: true }),
    custody: "released",
  });
  assert.equal(backoff.route, "wait");

  const custody = chooseChildRecoveryRoute({
    current,
    previous: previous({ status: "running" }),
    custody: "child",
  });
  assert.equal(custody.route, "duplicate-suppressed");
  assert.equal(custody.parentMayMutateWorktree, false);
  assert.equal(parentMayMutateWorktree("child"), false);
  assert.equal(parentMayMutateWorktree("released"), true);
});

test("phase4 continuity: parent steering/reload/branch/status never duplicate or leak authority", () => {
  const runtime = createDecisionRuntime({ now: () => 100 });
  const questions = openParentOwnedQuestions(
    [{ id: "child-q2", rowRef: "19", attemptId: "a2", summary: "choose rollback", missingFields: ["rollback"], owner: "parent", childUiAllowed: false }],
    { scopePrefix: "run-1", runtime },
  );
  const request = questions.requests[0]!;
  // Generic parent steering never authorizes the pending decision.
  const generic = runtime.handleUserText("go ahead", { userOrigin: "host-observed", now: 100 });
  assert.equal(generic.route, "generic");
  assert.equal(runtime.pending().length, 1);
  assert.equal(questions.runtime.pending().length, 1);
  // Exact structured reply routes once.
  const explicit = runtime.handleUserText(
    "Decline request child-q2",
    { userOrigin: "host-observed", now: 100 },
  );
  assert.equal(explicit.route, "decision");
  assert.equal(explicit.submission?.ok, true);
  if (explicit.submission?.ok) assert.equal(explicit.submission.status, "declined");
  // Reload/branch switch: display record restores without authority; sibling
  // branch recovery state does not leak across.
  const restored = createDecisionRuntime({ now: () => 200 });
  const records = runtime.durableRecords();
  restored.restore(records.map((record) => ({ type: "custom", customType: record.type, data: record })));
  assert.equal(restored.pending().length, 0, "a declined decision is not resurrected as pending");
  const stateStore = createRecoveryStateStore();
  const record = createRecoveryRecord({ branchId: "main", generation: 2 });
  const branch = stateStore.load(
    [{ type: "custom", customType: "workflow-recovery-state", data: record }],
    { branchId: "sibling", generation: 2, lineage: ["sibling"] },
  );
  assert.equal(branch.status, "branch-mismatch");
  // User status is informational only.
  const status = renderParentDecisionStatus({
    waitingForHuman: "child-q2 needs rollback",
    lastVerifiedResult: "preflight complete",
    resumePath: "reply with Approve request child-q2",
  });
  assert.match(status, /informational only; this is not consent/);
  assert.match(status, /child-q2/);
  // Abort yields immediately in the shared policy for both modes.
  const abort = decideRecovery({ guards: { userAbort: true }, human: { requiredChoice: true } });
  assert.equal(abort.action, "yield");
  const notifier = createCoalescedNotifier();
  assert.equal(notifier.shouldNotify("decision:child-q2:pending"), true);
  assert.equal(notifier.shouldNotify("decision:child-q2:pending"), false);
  assert.equal(notifier.suppressed(), 1);
  void request;
});

test("phase4: bounded child recovery entry is emitted only for real failure refs", () => {
  const entry = boundedChildRecoveryEntry({
    rowRef: "19",
    attemptId: "a2",
    at: 77,
    report: {
      identity: { runId: "run-1", rowRef: "19", attemptId: "a2", generation: 2 },
      outcome: "settled",
      failureRefs: [
        {
          failureClass: "policy-refusal",
          assertion: "Commit policy is 'never': blocked",
          stage: "child-settle",
          expectedOutcome: "the row contract permits the action",
        },
      ],
    },
  });
  assert.ok(entry);
  assert.equal(entry!.type, CHILD_RECOVERY_ENTRY_TYPE);
  assert.equal(entry!.data.rowRef, "19");
  assert.equal(entry!.data.attemptId, "a2");
  assert.equal((entry!.data.failureRefs as any[]).length, 1);
  assert.ok((entry!.data.failureRefs as any[])[0].assertion.length <= 180);
  assert.equal(entry!.data.at, 77);
  assert.equal(
    boundedChildRecoveryEntry({
      rowRef: "19",
      attemptId: "a2",
      report: { outcome: "settled" },
    }),
    null,
  );
});
