/**
 * Supervisor finalization REPRO probes (checkpoint 9b8c78f).
 *
 * Each test states the CORRECT contract and is expected to FAIL against the
 * unchanged checkpoint, producing recorded red evidence. They are run
 * explicitly (`node --experimental-transform-types --test
 * director-supervisor-finalization.repro.test.ts`) and are NOT part of the
 * package suite. As a finding is repaired, its test moves into the owning
 * normal test file with the exact production anchor.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { nextDirectorProgression } from "./director-progression.ts";
import {
  createDirectorSupervisorRecord,
  reduceDirectorSupervisor,
  restoreDirectorSupervisor,
  type DirectorSupervisorRecord,
} from "./director-supervisor.ts";
import { createDirectorSupervisorRuntime } from "./director-supervisor-runtime.ts";
import { bindMilestones, createDirectorRun } from "./director-run.ts";

function record(rowPatch: Record<string, unknown> = {}): DirectorSupervisorRecord {
  const bound = bindMilestones(
    createDirectorRun({
      runId: "run-repro",
      roadmapPath: "/w/.pi/plans/r.md",
      roadmapHash: "h",
      gate: "roadmap",
      createdAt: 1,
    }),
    [{ text: "one" }, { text: "two" }],
    { maxMilestones: 4 },
  );
  if (!bound.ok) throw new Error(bound.reason);
  return createDirectorSupervisorRecord({
    ...bound.value,
    rows: bound.value.rows.map((row, index) =>
      index === 0 ? { ...row, ...rowPatch } : row,
    ),
  });
}

test("F01: a ready run with no bound roster is never a successful finalization", () => {
  const empty = { ...record(), run: { ...record().run, phase: "ready" as const, rows: [] } };
  assert.notDeepEqual(nextDirectorProgression(empty), {
    kind: "finalize",
    outcome: "complete",
  });
});

test("F02: a terminal native receipt with no operation requests exactly one result assessment", () => {
  const settled = record({
    status: "orchestrator",
    currentAttemptId: "1-orchestrator-1",
    currentTurnToken: "1-orchestrator-1.1",
    nativeOrchestratorRunId: "native-1",
    nativeReceipt: {
      nativeRunId: "native-1",
      rows: [{ ref: "1", status: "accepted" }],
      allAccepted: true,
      attemptId: "1-orchestrator-1",
      turnToken: "1-orchestrator-1.1",
      sampledAt: 5,
    },
  });
  assert.deepEqual(nextDirectorProgression(settled), {
    kind: "request_result_decision",
    ref: "1",
  });
});

test("F04: an explicit operator resume lifts an interruption without replaying writes", () => {
  const base = record();
  const interrupted = {
    ...base,
    run: { ...base.run, phase: "interrupted" as const },
    hold: { kind: "interrupted" as const, reason: "restored after reload" },
  };
  const resumed = reduceDirectorSupervisor(interrupted, {
    type: "run_resumed",
    authorizedBy: "operator",
    reason: "operator fixed the cause",
    at: 9,
  });
  assert.equal(resumed.ok, true);
  if (!resumed.ok) return;
  assert.equal(resumed.record.run.phase, "running");
  assert.equal(resumed.record.hold, undefined);
  // The model cannot lift its own interruption.
  assert.equal(
    reduceDirectorSupervisor(interrupted, {
      type: "run_resumed",
      authorizedBy: "model" as never,
      reason: "x",
      at: 9,
    }).ok,
    false,
  );
});

test("F08: milestone_closed refuses a plan_ready row and an arbitrary decision id", { todo: "F08: closure does not yet bind the semantic decision" }, () => {
  const base = record({
    status: "plan_ready",
    currentAttemptId: "1-orchestrator-1",
    currentTurnToken: "1-orchestrator-1.1",
    nativeOrchestratorRunId: "native-1",
    nativeReceipt: {
      nativeRunId: "native-1",
      rows: [{ ref: "1", status: "accepted" }],
      allAccepted: true,
      attemptId: "1-orchestrator-1",
      turnToken: "1-orchestrator-1.1",
      sampledAt: 5,
    },
  });
  const early = reduceDirectorSupervisor(base, {
    type: "milestone_closed",
    ref: "1",
    status: "accepted",
    custody: {
      drained: true,
      verifiedOwner: `${base.run.runId}/1/1-orchestrator-1/1-orchestrator-1.1`,
    },
    decisionId: "not-a-real-decision",
    at: 10,
  });
  assert.equal(early.ok, false);
});

test("F12: every committed record restores", () => {
  const base = record();
  const admitted = reduceDirectorSupervisor(base, {
    type: "operation_admitted",
    key: {
      runId: "run-repro",
      milestoneRef: "1",
      role: "planner",
      attemptId: base.run.rows[0]!.currentAttemptId!,
      turnToken: base.run.rows[0]!.currentTurnToken!,
      operationId: "op-repro",
    },
    at: 1,
  });
  assert.equal(admitted.ok, true);
  if (!admitted.ok) return;
  const advanced = reduceDirectorSupervisor(admitted.record, {
    type: "operation_advanced",
    operationId: "op-repro",
    stage: "prompted",
    at: 2,
  });
  assert.equal(advanced.ok, true);
  if (!advanced.ok) return;
  const settled = reduceDirectorSupervisor(advanced.record, {
    type: "operation_settled",
    operationId: "op-repro",
    at: 2,
  });
  assert.equal(settled.ok, true);
  if (!settled.ok) return;
  const decided = reduceDirectorSupervisor(settled.record, {
    type: "decision_recorded",
    decision: {
      id: "d-repro",
      ref: "1",
      kind: "plan_assessment",
      createdAt: 3,
      responses: ["director_approve"],
    },
    at: 3,
  });
  assert.equal(decided.ok, true);
  if (!decided.ok) return;
  // A state the reducer admitted must be restorable.
  assert.equal(restoreDirectorSupervisor(decided.record).kind, "restored");
});

test("F06: an ambiguous commit is not adopted from revision equality alone", async () => {
  const initial = record();
  let observed: DirectorSupervisorRecord | undefined;
  const runtime = createDirectorSupervisorRuntime({
    initial,
    store: {
      append: () => {
        // A different record with the SAME revision landed elsewhere.
        observed = { ...initial, revision: 1, hold: { kind: "operator_pause", reason: "other" } };
        throw new Error("connection lost");
      },
      observe: () => observed,
    },
    execute: () => {},
  });
  const result = await runtime.dispatch({
    type: "operation_admitted",
    key: {
      runId: "run-repro",
      milestoneRef: "1",
      role: "planner",
      attemptId: initial.run.rows[0]!.currentAttemptId!,
      turnToken: initial.run.rows[0]!.currentTurnToken!,
      operationId: "op-repro",
    },
    at: 1,
  });
  assert.equal(result.ok, false);
});
