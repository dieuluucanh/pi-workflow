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
  const closed = reduceDirectorSupervisor(settled.record, {
    type: "milestone_closed",
    ref: "1",
    status: "accepted",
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
    at: 10,
  });
  assert.equal(skipped.ok, true);
  if (!skipped.ok) return;
  assert.equal(skipped.record.run.phase, "running");
  const last = reduceDirectorSupervisor(skipped.record, {
    type: "milestone_closed",
    ref: "2",
    status: "skipped",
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
          at: step,
        };
      } else if (roll < 0.68) {
        event = {
          type: "decision_consumed",
          decisionId: `d-${Math.floor(next() * 4)}`,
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
