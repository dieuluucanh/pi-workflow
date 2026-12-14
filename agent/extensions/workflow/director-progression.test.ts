import assert from "node:assert/strict";
import test from "node:test";

import { nextDirectorProgression } from "./director-progression.ts";
import {
  createDirectorSupervisorRecord,
  type DirectorSupervisorRecord,
} from "./director-supervisor.ts";
import { bindMilestones, createDirectorRun } from "./director-run.ts";

function record(
  rowPatch: Record<string, unknown> = {},
): DirectorSupervisorRecord {
  const bound = bindMilestones(
    createDirectorRun({
      runId: "run-progress",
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

test("a pending milestone admits its Planner with no model verb", () => {
  assert.deepEqual(nextDirectorProgression(record()), {
    kind: "admit_planner",
    ref: "1",
  });
});

test("an active operation, pending decision or hold stops progression", () => {
  const active = record();
  assert.deepEqual(
    nextDirectorProgression({
      ...active,
      activeOperation: {
        key: {
          runId: "run-progress",
          milestoneRef: "1",
          role: "planner",
          attemptId: "a",
          turnToken: "a.1",
          operationId: "op",
        },
        stage: "admitted",
        admittedAt: 1,
        updatedAt: 1,
      },
    }),
    { kind: "none", reason: "operation op is active" },
  );
  assert.equal(
    nextDirectorProgression({
      ...active,
      hold: { kind: "operator_pause", reason: "stop" },
    }).kind,
    "none",
  );
  assert.equal(
    nextDirectorProgression({
      ...active,
      pendingDecision: {
        id: "d",
        ref: "1",
        kind: "question",
        createdAt: 1,
        delivery: { attempts: 0, state: "pending" },
      },
    }).kind,
    "none",
  );
});

test("a terminal run never progresses", () => {
  const base = record();
  for (const phase of ["complete", "incomplete", "interrupted"] as const) {
    assert.deepEqual(
      nextDirectorProgression({ ...base, run: { ...base.run, phase } }),
      { kind: "none", reason: `the run is ${phase}` },
    );
  }
});

test("an approved plan admits the Orchestrator under the roadmap gate; a milestone gate waits for the human", () => {
  assert.deepEqual(
    nextDirectorProgression(
      record({ status: "plan_ready", reviewVerdict: "approved" }),
    ),
    { kind: "admit_orchestrator", ref: "1" },
  );
  const milestoneGate = record({
    status: "plan_ready",
    reviewVerdict: "approved",
  });
  assert.deepEqual(
    nextDirectorProgression({
      ...milestoneGate,
      run: { ...milestoneGate.run, gate: "milestone" },
    }),
    { kind: "await_human_gate", ref: "1" },
  );
  assert.deepEqual(
    nextDirectorProgression(
      record({ status: "plan_ready", reviewVerdict: "failed" }),
    ),
    { kind: "request_plan_decision", ref: "1" },
  );
});

test("a failed milestone asks for a result decision", () => {
  assert.deepEqual(
    nextDirectorProgression(record({ status: "failed" })),
    { kind: "request_result_decision", ref: "1" },
  );
});

test("all milestones settled finalizes the run and never claims complete with skipped work", () => {
  const base = record();
  const accepted = {
    ...base,
    run: {
      ...base.run,
      rows: base.run.rows.map((row) => ({ ...row, status: "accepted" as const })),
    },
  };
  assert.deepEqual(nextDirectorProgression(accepted), {
    kind: "finalize",
    outcome: "complete",
  });
  const skipped = {
    ...accepted,
    run: {
      ...accepted.run,
      rows: accepted.run.rows.map((row, index) =>
        index === 0 ? { ...row, status: "skipped" as const } : row,
      ),
    },
  };
  assert.deepEqual(nextDirectorProgression(skipped), {
    kind: "finalize",
    outcome: "incomplete",
  });
});

test("after the first milestone is accepted the host admits the second Planner", () => {
  const base = record();
  const firstClosed = {
    ...base,
    run: {
      ...base.run,
      rows: base.run.rows.map((row, index) =>
        index === 0 ? { ...row, status: "accepted" as const } : row,
      ),
    },
  };
  assert.deepEqual(nextDirectorProgression(firstClosed), {
    kind: "admit_planner",
    ref: "2",
  });
});
