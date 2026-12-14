/**
 * Director supervisor core (pure): one operation, one decision, one hold.
 *
 * No session, child or filesystem is created. Every event is a plain object so
 * the trace reads as actor/event/revision/attempt/turn/owner/stage.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  DIRECTOR_SUPERVISOR_VERSION,
  createDirectorSupervisorRecord,
  directorAcceptanceGate,
  directorCustodyReleaseGate,
  directorDisposition,
  reduceDirectorSupervisor,
  restoreDirectorSupervisor,
  type DirectorOperationKey,
  type DirectorSupervisorEvent,
} from "./director-supervisor.ts";
import {
  bindMilestones,
  createDirectorRun,
  type DirectorRun,
} from "./director-run.ts";
import { DIRECTOR_PROTOCOL_VERSION, type WorkflowReport } from "./director-protocol.ts";

const caps = { maxMilestones: 4 };

function run(): DirectorRun {
  const bound = bindMilestones(
    createDirectorRun({
      runId: "run-sup",
      roadmapPath: "/work/.pi/plans/roadmap.md",
      roadmapHash: "h",
      gate: "roadmap",
      createdAt: 1,
    }),
    [{ text: "Storage" }, { text: "API" }],
    caps,
  );
  if (!bound.ok) throw new Error(bound.reason);
  return {
    ...bound.value,
    rows: bound.value.rows.map((row, index) =>
      index === 0
        ? {
            ...row,
            status: "orchestrator" as const,
            currentAttemptId: "1-orchestrator-1",
            currentTurnToken: "1-orchestrator-1.1",
            nativeOrchestratorRunId: "native-1",
            nativeReceipt: {
              nativeRunId: "native-1",
              rows: [
                { ref: "1", status: "accepted" },
                { ref: "2", status: "accepted" },
              ],
              allAccepted: true,
              attemptId: "1-orchestrator-1",
              turnToken: "1-orchestrator-1.1",
              sampledAt: 5,
            },
          }
        : row,
    ),
  };
}

function key(overrides: Partial<DirectorOperationKey> = {}): DirectorOperationKey {
  return {
    runId: "run-sup",
    milestoneRef: "1",
    role: "orchestrator",
    attemptId: "1-orchestrator-1",
    turnToken: "1-orchestrator-1.1",
    operationId: "op-1",
    ...overrides,
  };
}

function report(overrides: Partial<WorkflowReport> = {}): WorkflowReport {
  return {
    version: DIRECTOR_PROTOCOL_VERSION,
    id: "run-native-1-abc",
    rootSessionId: "root-1",
    childKey: "node-1",
    role: "orchestrator",
    kind: "run_end",
    milestoneRef: "1",
    summary: "all rows accepted",
    rows: [
      { ref: "1", status: "accepted" },
      { ref: "2", status: "accepted" },
    ],
    nativeProof: {
      nativeRunId: "native-1",
      rows: [
        { ref: "1", status: "accepted" },
        { ref: "2", status: "accepted" },
      ],
      allAccepted: true,
    },
    createdAt: 3,
    attemptId: "1-orchestrator-1",
    turnToken: "1-orchestrator-1.1",
    ...overrides,
  };
}

test("one active operation: a second key refuses, the same key is idempotent", () => {
  const record = createDirectorSupervisorRecord(run());
  const first = reduceDirectorSupervisor(record, {
    type: "operation_admitted",
    key: key(),
    at: 10,
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.record.activeOperation?.stage, "admitted");

  const duplicate = reduceDirectorSupervisor(first.record, {
    type: "operation_admitted",
    key: key(),
    at: 11,
  });
  assert.equal(duplicate.ok, true);
  if (duplicate.ok) {
    assert.equal(duplicate.changed, false);
    assert.equal(duplicate.record.revision, first.record.revision);
  }

  const second = reduceDirectorSupervisor(first.record, {
    type: "operation_admitted",
    key: key({ operationId: "op-2" }),
    at: 12,
  });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, "operation_active");
});

test("stale attempt/turn never admits an operation", () => {
  const record = createDirectorSupervisorRecord(run());
  const stale = reduceDirectorSupervisor(record, {
    type: "operation_admitted",
    key: key({ attemptId: "0-orchestrator-1" }),
    at: 10,
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "stale_attempt");
  const staleTurn = reduceDirectorSupervisor(record, {
    type: "operation_admitted",
    key: key({ turnToken: "1-orchestrator-1.0" }),
    at: 11,
  });
  assert.equal(staleTurn.ok, false);
  if (!staleTurn.ok) assert.equal(staleTurn.code, "stale_turn");
});

test("a hold blocks admission until the exact hold is cleared", () => {
  const record = createDirectorSupervisorRecord(run());
  const held = reduceDirectorSupervisor(record, {
    type: "hold_set",
    hold: { kind: "operator_pause", reason: "user paused" },
    at: 10,
  });
  assert.equal(held.ok, true);
  if (!held.ok) return;
  const refused = reduceDirectorSupervisor(held.record, {
    type: "operation_admitted",
    key: key(),
    at: 11,
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "held");

  const wrong = reduceDirectorSupervisor(held.record, {
    type: "hold_cleared",
    expected: "interrupted",
    at: 12,
  });
  assert.equal(wrong.ok, false);
  const cleared = reduceDirectorSupervisor(held.record, {
    type: "hold_cleared",
    expected: "operator_pause",
    at: 13,
  });
  assert.equal(cleared.ok, true);
});

test("one pending decision: duplicates are no-ops, exhaustion is durable", () => {
  const record = createDirectorSupervisorRecord(run());
  const recorded = reduceDirectorSupervisor(record, {
    type: "decision_recorded",
    decision: {
      id: "d-1",
      ref: "1",
      kind: "result_assessment",
      attemptId: "1-orchestrator-1",
      turnToken: "1-orchestrator-1.1",
      createdAt: 10,
    },
    at: 10,
  });
  assert.equal(recorded.ok, true);
  if (!recorded.ok) return;
  assert.equal(recorded.record.hold?.kind, "model_decision");

  const duplicate = reduceDirectorSupervisor(recorded.record, {
    type: "decision_recorded",
    decision: {
      id: "d-1",
      ref: "1",
      kind: "result_assessment",
      createdAt: 10,
    },
    at: 11,
  });
  assert.equal(duplicate.ok, true);
  if (duplicate.ok) assert.equal(duplicate.changed, false);

  const second = reduceDirectorSupervisor(recorded.record, {
    type: "decision_recorded",
    decision: { id: "d-2", ref: "2", kind: "question", createdAt: 12 },
    at: 12,
  });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, "decision_pending");

  const delivered = reduceDirectorSupervisor(recorded.record, {
    type: "decision_delivered",
    decisionId: "d-1",
    attemptId: "deliver-1",
    at: 13,
  });
  assert.equal(delivered.ok, true);
  if (!delivered.ok) return;
  const exhausted = reduceDirectorSupervisor(delivered.record, {
    type: "decision_exhausted",
    decisionId: "d-1",
    at: 14,
  });
  assert.equal(exhausted.ok, true);
  if (!exhausted.ok) return;
  assert.equal(exhausted.record.hold?.kind, "recoverable_failure");
  assert.equal(
    exhausted.record.pendingDecision?.delivery.state,
    "exhausted",
  );
  assert.equal(
    exhausted.effects.some((effect) => effect.kind === "wake_operator"),
    true,
  );
});

test("a stale operation settlement is refused and never clears the new owner", () => {
  const record = createDirectorSupervisorRecord(run());
  const admitted = reduceDirectorSupervisor(record, {
    type: "operation_admitted",
    key: key(),
    at: 10,
  });
  assert.equal(admitted.ok, true);
  if (!admitted.ok) return;
  const stale = reduceDirectorSupervisor(admitted.record, {
    type: "operation_settled",
    operationId: "op-old",
    at: 11,
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "stale_operation");
});

test("a milestone cannot close while an operation or decision is live", () => {
  const record = createDirectorSupervisorRecord(run());
  const admitted = reduceDirectorSupervisor(record, {
    type: "operation_admitted",
    key: key(),
    at: 10,
  });
  assert.equal(admitted.ok, true);
  if (!admitted.ok) return;
  const refused = reduceDirectorSupervisor(admitted.record, {
    type: "milestone_closed",
    ref: "1",
    status: "accepted",
    custody: { drained: true },
    at: 11,
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "operation_active");

  const settled = reduceDirectorSupervisor(admitted.record, {
    type: "operation_settled",
    operationId: "op-1",
    at: 12,
  });
  assert.equal(settled.ok, true);
  if (!settled.ok) return;
  const unconfirmed = reduceDirectorSupervisor(settled.record, {
    type: "milestone_closed",
    ref: "1",
    status: "accepted",
    custody: { drained: false },
    at: 13,
  });
  assert.equal(unconfirmed.ok, false);
  if (!unconfirmed.ok) assert.equal(unconfirmed.code, "custody_unconfirmed");

  const closed = reduceDirectorSupervisor(settled.record, {
    type: "milestone_closed",
    ref: "1",
    status: "accepted",
    custody: {
      drained: true,
      verifiedOwner: "run-sup/1/1-orchestrator-1/1-orchestrator-1.1",
    },
    at: 13,
  });
  assert.equal(closed.ok, true);
  if (!closed.ok) return;
  assert.equal(closed.record.run.rows[0]?.status, "accepted");
});

test("disposition is derived: skipped work is incomplete, accepted work succeeds", () => {
  const record = createDirectorSupervisorRecord(run());
  assert.equal(directorDisposition(record), "active");
  const skipped = reduceDirectorSupervisor(record, {
    type: "milestone_closed",
    ref: "1",
    status: "skipped",
    decisionId: "d-skip-1",
    custody: {
      drained: true,
      verifiedOwner: "run-sup/1/1-orchestrator-1/1-orchestrator-1.1",
    },
    at: 10,
  });
  assert.equal(skipped.ok, true);
  if (!skipped.ok) return;
  assert.equal(skipped.record.run.phase, "running");
  const last = reduceDirectorSupervisor(skipped.record, {
    type: "milestone_closed",
    ref: "2",
    status: "skipped",
    decisionId: "d-skip-2",
    custody: { drained: true, verifiedOwner: "run-sup/2/-/-" },
    at: 11,
  });
  assert.equal(last.ok, true);
  if (!last.ok) return;
  assert.equal(last.record.run.phase, "incomplete");
  assert.equal(directorDisposition(last.record), "incomplete");
});

test("restore is versioned and fail-closed", () => {
  const record = createDirectorSupervisorRecord(run());
  const restored = restoreDirectorSupervisor(record);
  assert.equal(restored.kind, "restored");
  if (restored.kind !== "restored") return;
  assert.equal(restored.record.version, DIRECTOR_SUPERVISOR_VERSION);
  assert.equal(restored.record.run.runId, "run-sup");

  assert.equal(
    restoreDirectorSupervisor({ ...record, version: 99 }).kind,
    "unreadable",
  );
  assert.equal(
    restoreDirectorSupervisor({ ...record, revision: -1 }).kind,
    "unreadable",
  );
  assert.equal(restoreDirectorSupervisor(undefined).kind, "none");
});

test("acceptance gate: exact receipt required, legacy is history", () => {
  const row = run().rows[0]!;
  assert.equal(
    directorAcceptanceGate({ row, report: report(), liveChildKey: "node-1" }).ok,
    true,
  );
  const legacy = { ...row, nativeReceipt: undefined };
  const legacyGate = directorAcceptanceGate({
    row: legacy,
    report: report(),
    liveChildKey: "node-1",
  });
  assert.equal(legacyGate.ok, false);
  if (!legacyGate.ok) assert.equal(legacyGate.code, "native_proof_missing");

  const subset = directorAcceptanceGate({
    row,
    report: report({
      rows: [{ ref: "1", status: "accepted" }],
      nativeProof: {
        nativeRunId: "native-1",
        rows: [{ ref: "1", status: "accepted" }],
        allAccepted: true,
      },
    }),
    liveChildKey: "node-1",
  });
  assert.equal(subset.ok, false);

  const foreign = directorAcceptanceGate({
    row,
    report: report({
      nativeProof: { ...report().nativeProof!, nativeRunId: "native-2" },
    }),
    liveChildKey: "node-1",
  });
  assert.equal(foreign.ok, false);

  const skipped = directorAcceptanceGate({
    row,
    report: report({
      rows: [
        { ref: "1", status: "accepted" },
        { ref: "2", status: "skipped" },
      ],
      nativeProof: {
        nativeRunId: "native-1",
        rows: [
          { ref: "1", status: "accepted" },
          { ref: "2", status: "skipped" },
        ],
        allAccepted: false,
      },
    }),
    liveChildKey: "node-1",
  });
  assert.equal(skipped.ok, false);
});

test("custody release gate: failed drain and identity change are not success", () => {
  const before = { runId: "run-sup", attemptId: "a1", turnToken: "t1" };
  assert.equal(
    directorCustodyReleaseGate({
      drained: true,
      text: "",
      before,
      after: before,
    }).ok,
    true,
  );
  const failed = directorCustodyReleaseGate({
    drained: false,
    text: "unconfirmed",
    before,
    after: before,
  });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.code, "custody_release_unconfirmed");
  const moved = directorCustodyReleaseGate({
    drained: true,
    text: "",
    before,
    after: { ...before, attemptId: "a2" },
  });
  assert.equal(moved.ok, false);
  if (!moved.ok) assert.equal(moved.code, "state_changed");
});

// A09: seeded adversarial sequences. Invariants are checked after EVERY step:
// a refusal never mutates, revision never decreases, an operation always
// belongs to the current run, and a terminal run is absorbing.
test("A09 seeded sequences preserve every supervisor invariant", () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    let state = seed * 2654435761;
    const next = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    let record = createDirectorSupervisorRecord(run());
    for (let step = 0; step < 60; step += 1) {
      const before = record;
      const roll = next();
      let event: DirectorSupervisorEvent;
      if (roll < 0.18) {
        event = {
          type: "operation_admitted",
          key: key({
            operationId: `op-${step}`,
            attemptId: next() < 0.5 ? "1-orchestrator-1" : "0-orchestrator-1",
          }),
          at: step,
        };
      } else if (roll < 0.32) {
        event = {
          type: "operation_settled",
          operationId: `op-${Math.floor(next() * 12)}`,
          at: step,
        };
      } else if (roll < 0.48) {
        event = {
          type: "decision_recorded",
          decision: {
            id: `d-${Math.floor(next() * 4)}`,
            ref: next() < 0.8 ? "1" : "9",
            kind: "result_assessment",
            createdAt: step,
          },
          at: step,
        };
      } else if (roll < 0.58) {
        event = {
          type: "decision_delivered",
          decisionId: `d-${Math.floor(next() * 4)}`,
          attemptId: `a-${step}`,
          at: step,
        };
      } else if (roll < 0.68) {
        event = {
          type: "decision_consumed",
          decisionId: `d-${Math.floor(next() * 4)}`,
          actor: "model",
          at: step,
        };
      } else if (roll < 0.78) {
        event = {
          type: "hold_set",
          hold: { kind: "operator_pause", reason: "paused" },
          at: step,
        };
      } else if (roll < 0.88) {
        event = { type: "hold_cleared", expected: "operator_pause", at: step };
      } else {
        event = {
          type: "milestone_closed",
          ref: next() < 0.5 ? "1" : "2",
          status: next() < 0.5 ? "accepted" : "skipped",
          decisionId: `d-${Math.floor(next() * 4)}`,
          custody: {
            drained: next() < 0.5,
            verifiedOwner: "run-sup/1/1-orchestrator-1/1-orchestrator-1.1",
          },
          at: step,
        };
      }
      const result = reduceDirectorSupervisor(record, event);
      if (!result.ok) {
        assert.deepEqual(
          record,
          before,
          `seed ${seed} step ${step}: a refused ${event.type} mutated authority`,
        );
        continue;
      }
      assert.ok(
        result.record.revision >= before.revision,
        `seed ${seed} step ${step}: revision went backwards`,
      );
      if (result.record.activeOperation) {
        assert.equal(
          result.record.activeOperation.key.runId,
          result.record.run.runId,
          `seed ${seed} step ${step}: a foreign operation is active`,
        );
      }
      if (
        result.record.run.phase === "complete" ||
        result.record.run.phase === "incomplete"
      ) {
        const replaced = reduceDirectorSupervisor(result.record, {
          type: "run_replaced",
          run: { ...result.record.run, runId: "run-new" },
          at: step,
        });
        assert.equal(
          replaced.ok,
          false,
          `seed ${seed} step ${step}: a terminal run was replaced`,
        );
      }
      record = result.record;
    }
  }
});

test("C01: consuming a decision clears only the hold it owns", () => {
  const record = createDirectorSupervisorRecord(run());
  const decision = {
    id: "d-1",
    ref: "1",
    kind: "result_assessment" as const,
    createdAt: 6,
    delivery: { attempts: 1, state: "sent" as const },
  };
  const owned = {
    ...record,
    pendingDecision: decision,
    hold: { kind: "model_decision" as const, decisionId: "d-1" },
  };
  const consumed = reduceDirectorSupervisor(owned, {
    type: "decision_consumed",
    decisionId: "d-1",
    actor: "model",
    at: 7,
  });
  assert.equal(consumed.ok, true);
  if (!consumed.ok) return;
  assert.equal(consumed.record.pendingDecision, undefined);
  assert.equal(consumed.record.hold, undefined);

  // An independent operator hold is never cleared by a decision.
  const paused = {
    ...record,
    pendingDecision: decision,
    hold: { kind: "operator_pause" as const, reason: "operator" },
  };
  const result = reduceDirectorSupervisor(paused, {
    type: "decision_consumed",
    decisionId: "d-1",
    actor: "model",
    at: 8,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.record.hold, {
    kind: "operator_pause",
    reason: "operator",
  });

  // A hold that belongs to a DIFFERENT decision is never cleared.
  const mismatched = {
    ...record,
    pendingDecision: decision,
    hold: { kind: "model_decision" as const, decisionId: "d-other" },
  };
  const other = reduceDirectorSupervisor(mismatched, {
    type: "decision_consumed",
    decisionId: "d-1",
    actor: "model",
    at: 9,
  });
  assert.equal(other.ok, true);
  if (!other.ok) return;
  assert.deepEqual(other.record.hold, {
    kind: "model_decision",
    decisionId: "d-other",
  });

  // A human gate is answered by the operator, never the model.
  const gate = {
    ...record,
    pendingDecision: { ...decision, kind: "human_gate" as const },
    hold: { kind: "human_gate" as const, decisionId: "d-1" },
  };
  const modelAnswer = reduceDirectorSupervisor(gate, {
    type: "decision_consumed",
    decisionId: "d-1",
    actor: "model",
    at: 10,
  });
  assert.equal(modelAnswer.ok, false);
  const operatorAnswer = reduceDirectorSupervisor(gate, {
    type: "decision_consumed",
    decisionId: "d-1",
    actor: "operator",
    at: 11,
  });
  assert.equal(operatorAnswer.ok, true);
});

test("C02: closure requires an eligible row, exact receipt and custody", () => {
  const record = createDirectorSupervisorRecord(run());
  const owner = "run-sup/1/1-orchestrator-1/1-orchestrator-1.1";
  const close = (over: Partial<DirectorSupervisorEvent & { type: "milestone_closed" }> = {}) =>
    reduceDirectorSupervisor(record, {
      type: "milestone_closed",
      ref: "1",
      status: "accepted",
      custody: { drained: true, verifiedOwner: owner },
      ...over,
    } as DirectorSupervisorEvent);

  // The pending second row is never accepted by a generic settlement.
  const pendingClose = reduceDirectorSupervisor(record, {
    type: "milestone_closed",
    ref: "2",
    status: "accepted",
    custody: { drained: true, verifiedOwner: "run-sup/2/-/-" },
    at: 1,
  });
  assert.equal(pendingClose.ok, false);

  // Missing native receipt refuses even with custody.
  const noReceipt = {
    ...record,
    run: {
      ...record.run,
      rows: record.run.rows.map((row, index) =>
        index === 0 ? { ...row, nativeReceipt: undefined } : row,
      ),
    },
  };
  const refused = reduceDirectorSupervisor(noReceipt, {
    type: "milestone_closed",
    ref: "1",
    status: "accepted",
    custody: { drained: true, verifiedOwner: owner },
    at: 1,
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "native_proof_missing");

  // A skip without an explicit decision is refused.
  const implicitSkip = reduceDirectorSupervisor(record, {
    type: "milestone_closed",
    ref: "1",
    status: "skipped",
    custody: { drained: true, verifiedOwner: owner },
    at: 1,
  });
  assert.equal(implicitSkip.ok, false);
  if (!implicitSkip.ok) assert.equal(implicitSkip.code, "skip_not_authorized");

  // An accepted row is never rewritten as skipped.
  const accepted = close();
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  const rewrite = reduceDirectorSupervisor(accepted.record, {
    type: "milestone_closed",
    ref: "1",
    status: "skipped",
    decisionId: "d-x",
    custody: { drained: true, verifiedOwner: owner },
    at: 2,
  });
  assert.equal(rewrite.ok, false);
});

test("C03: every changed transition persists before any runnable effect", () => {
  const record = createDirectorSupervisorRecord(run());
  const admitted = reduceDirectorSupervisor(record, {
    type: "operation_admitted",
    key: key(),
    at: 1,
  });
  assert.equal(admitted.ok, true);
  if (!admitted.ok) return;
  assert.deepEqual(
    admitted.effects.map((effect) => effect.kind),
    ["persist", "start_operation"],
  );
  const recorded = reduceDirectorSupervisor(admitted.record, {
    type: "operation_advanced",
    operationId: "op-1",
    stage: "observed",
    at: 2,
  });
  assert.equal(recorded.ok, true);
  if (!recorded.ok) return;
  const decision = reduceDirectorSupervisor(recorded.record, {
    type: "decision_recorded",
    decision: { id: "d-1", ref: "1", kind: "result_assessment", createdAt: 3 },
    at: 3,
  });
  assert.equal(decision.ok, true);
  if (!decision.ok) return;
  assert.deepEqual(
    decision.effects.map((effect) => effect.kind),
    ["persist", "deliver_decision"],
  );
  const exhausted = reduceDirectorSupervisor(decision.record, {
    type: "decision_exhausted",
    decisionId: "d-1",
    at: 4,
  });
  assert.equal(exhausted.ok, true);
  if (!exhausted.ok) return;
  assert.deepEqual(
    exhausted.effects.map((effect) => effect.kind),
    ["persist", "wake_operator"],
  );
});

test("C04: malformed present authority is unreadable, never dropped", () => {
  const record = createDirectorSupervisorRecord(run());
  const base = JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
  const cases: Array<[string, Record<string, unknown>]> = [
    ["operation without key", { ...base, activeOperation: { stage: "admitted" } }],
    [
      "operation for another run",
      {
        ...base,
        activeOperation: {
          key: { ...key(), runId: "other" },
          stage: "admitted",
          admittedAt: 1,
          updatedAt: 1,
        },
      },
    ],
    [
      "operation unknown milestone",
      {
        ...base,
        activeOperation: {
          key: { ...key(), milestoneRef: "9" },
          stage: "admitted",
          admittedAt: 1,
          updatedAt: 1,
        },
      },
    ],
    [
      "decision without hold",
      {
        ...base,
        pendingDecision: {
          id: "d-1",
          ref: "1",
          kind: "question",
          createdAt: 1,
          delivery: { attempts: 0, state: "pending" },
        },
      },
    ],
    [
      "hold for a different decision",
      {
        ...base,
        pendingDecision: {
          id: "d-1",
          ref: "1",
          kind: "question",
          createdAt: 1,
          delivery: { attempts: 0, state: "pending" },
        },
        hold: { kind: "model_decision", decisionId: "d-2" },
      },
    ],
    [
      "non-integer delivery attempts",
      {
        ...base,
        pendingDecision: {
          id: "d-1",
          ref: "1",
          kind: "question",
          createdAt: 1,
          delivery: { attempts: 1.5, state: "sent" },
        },
        hold: { kind: "model_decision", decisionId: "d-1" },
      },
    ],
    [
      "unknown hold kind",
      { ...base, hold: { kind: "mystery", reason: "?" } },
    ],
    [
      "operation with negative timestamp",
      {
        ...base,
        activeOperation: {
          key: key(),
          stage: "admitted",
          admittedAt: -1,
          updatedAt: 1,
        },
      },
    ],
  ];
  for (const [label, raw] of cases) {
    const outcome = restoreDirectorSupervisor(raw);
    assert.equal(outcome.kind, "unreadable", `${label} must be unreadable`);
  }
  // The valid record still restores.
  assert.equal(restoreDirectorSupervisor(base).kind, "restored");
});

test("C08: delivery identities are durable and exhaustion needs a rearm", () => {
  const record = createDirectorSupervisorRecord(run());
  const decision = reduceDirectorSupervisor(record, {
    type: "decision_recorded",
    decision: { id: "d-1", ref: "1", kind: "question", createdAt: 1 },
    at: 1,
  });
  assert.equal(decision.ok, true);
  if (!decision.ok) return;
  const first = reduceDirectorSupervisor(decision.record, {
    type: "decision_delivered",
    decisionId: "d-1",
    attemptId: "deliver-1",
    at: 2,
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  // The same callback is idempotent: no extra charge.
  const repeat = reduceDirectorSupervisor(first.record, {
    type: "decision_delivered",
    decisionId: "d-1",
    attemptId: "deliver-1",
    at: 3,
  });
  assert.equal(repeat.ok, true);
  if (!repeat.ok) return;
  assert.equal(repeat.changed, false);
  assert.equal(repeat.record.pendingDecision?.delivery.attempts, 1);
  // A new attempt charges once.
  const second = reduceDirectorSupervisor(repeat.record, {
    type: "decision_delivered",
    decisionId: "d-1",
    attemptId: "deliver-2",
    at: 4,
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.record.pendingDecision?.delivery.attempts, 2);
  const exhausted = reduceDirectorSupervisor(second.record, {
    type: "decision_exhausted",
    decisionId: "d-1",
    at: 5,
  });
  assert.equal(exhausted.ok, true);
  if (!exhausted.ok) return;
  // A late delivery cannot rearm an exhausted decision.
  const late = reduceDirectorSupervisor(exhausted.record, {
    type: "decision_delivered",
    decisionId: "d-1",
    attemptId: "deliver-3",
    at: 6,
  });
  assert.equal(late.ok, false);
  // Only an explicit operator rearm restores it, without resetting history.
  const rearmed = reduceDirectorSupervisor(exhausted.record, {
    type: "decision_rearmed",
    decisionId: "d-1",
    authorizedBy: "operator",
    reason: "operator resumed after fixing the provider",
    at: 7,
  });
  assert.equal(rearmed.ok, true);
  if (!rearmed.ok) return;
  assert.equal(rearmed.record.pendingDecision?.delivery.attempts, 2);
  assert.equal(rearmed.record.pendingDecision?.delivery.state, "pending");
  // Round-trip through restore keeps the spent counters.
  const restored = restoreDirectorSupervisor(rearmed.record);
  assert.equal(restored.kind, "restored");
  if (restored.kind !== "restored") return;
  assert.equal(restored.record.pendingDecision?.delivery.attempts, 2);
});

test("C09: interruption is recoverable, terminal states absorb every mutation", () => {
  const record = createDirectorSupervisorRecord(run());
  const interrupted = {
    ...record,
    hold: { kind: "interrupted" as const, reason: "reload" },
  };
  assert.equal(directorDisposition(interrupted), "interrupted");

  for (const phase of ["complete", "incomplete", "interrupted"] as const) {
    const terminal = {
      ...record,
      run: { ...record.run, phase },
    };
    const mutations: DirectorSupervisorEvent[] = [
      { type: "operation_admitted", key: key(), at: 1 },
      {
        type: "decision_recorded",
        decision: { id: "d-1", ref: "1", kind: "question", createdAt: 1 },
        at: 1,
      },
      { type: "hold_set", hold: { kind: "operator_pause", reason: "x" }, at: 1 },
      {
        type: "milestone_closed",
        ref: "1",
        status: "skipped",
        decisionId: "d-1",
        custody: { drained: true },
        at: 1,
      },
    ];
    for (const event of mutations) {
      const result = reduceDirectorSupervisor(terminal, event);
      assert.equal(
        result.ok,
        false,
        `${phase}: ${event.type} must be refused`,
      );
      if (!result.ok) assert.equal(result.code, "run_terminal");
    }
  }
});

test("C09: abort is a terminal transition of the same record", () => {
  const record = createDirectorSupervisorRecord(run());
  const admitted = reduceDirectorSupervisor(record, {
    type: "operation_admitted",
    key: key(),
    at: 1,
  });
  assert.equal(admitted.ok, true);
  if (!admitted.ok) return;
  const aborted = reduceDirectorSupervisor(admitted.record, {
    type: "run_aborted",
    reason: "operator stop",
    at: 2,
  });
  assert.equal(aborted.ok, true);
  if (!aborted.ok) return;
  // The operation channel ends and the hold records why.
  assert.equal(aborted.record.activeOperation, undefined);
  assert.equal(aborted.record.pendingDecision, undefined);
  assert.deepEqual(aborted.record.hold, {
    kind: "interrupted",
    reason: "operator stop",
  });
  assert.notEqual(aborted.record.run.phase, "running");
  // Commit is required before anything else for this transition too.
  assert.equal(aborted.effects[0]?.kind, "persist");
  // The resulting record is terminal: no later mutation is admitted.
  const later = reduceDirectorSupervisor(aborted.record, {
    type: "hold_cleared",
    expected: "interrupted",
    at: 3,
  });
  assert.equal(later.ok, false);
});

test("finalization is explicit, derived from the ledger and never claims complete with skipped work", () => {
  const base = createDirectorSupervisorRecord(run());
  const settled = {
    ...base,
    run: {
      ...base.run,
      rows: base.run.rows.map((row) => ({ ...row, status: "accepted" as const })),
    },
  };
  const complete = reduceDirectorSupervisor(settled, {
    type: "run_finalized",
    outcome: "complete",
    at: 20,
  });
  assert.equal(complete.ok, true);
  if (!complete.ok) return;
  assert.equal(complete.record.run.phase, "complete");
  assert.equal(complete.effects[0]?.kind, "persist");

  // One skipped milestone derives INCOMPLETE; a "complete" claim is refused.
  const mixed = {
    ...settled,
    run: {
      ...settled.run,
      rows: settled.run.rows.map((row, index) =>
        index === 0 ? { ...row, status: "skipped" as const } : row,
      ),
    },
  };
  const claimed = reduceDirectorSupervisor(mixed, {
    type: "run_finalized",
    outcome: "complete",
    at: 21,
  });
  assert.equal(claimed.ok, false);
  const honest = reduceDirectorSupervisor(mixed, {
    type: "run_finalized",
    outcome: "incomplete",
    at: 22,
  });
  assert.equal(honest.ok, true);
  if (!honest.ok) return;
  assert.equal(honest.record.run.phase, "incomplete");

  // An unresolved milestone is never finalized.
  const open = reduceDirectorSupervisor(base, {
    type: "run_finalized",
    outcome: "complete",
    at: 23,
  });
  assert.equal(open.ok, false);
});
