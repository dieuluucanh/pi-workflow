import assert from "node:assert/strict";
import test from "node:test";

import { nextDirectorProgression } from "./director-progression.ts";
import { classifyDirectorFailure } from "./director-failure.ts";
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

test("a transient failure is retryable and a partial native run asks for a decision, never a blind relaunch", () => {
  // A transient provider/network failure is the one class that may be retried.
  const transient = classifyDirectorFailure({
    message: "503 Service Unavailable",
  });
  assert.equal(transient.kind, "transient");
  assert.equal(transient.retryable, true);

  // A partial native run: the child turn is over but its roster is not fully
  // accepted. It owes a semantic result decision, not another admission.
  const partial = record({
    status: "orchestrator",
    currentAttemptId: "1-orchestrator-1",
    currentTurnToken: "1-orchestrator-1.1",
    nativeOrchestratorRunId: "native-1",
    nativeReceipt: {
      nativeRunId: "native-1",
      rows: [
        { ref: "1", status: "accepted" },
        { ref: "2", status: "disposed" },
      ],
      allAccepted: false,
      attemptId: "1-orchestrator-1",
      turnToken: "1-orchestrator-1.1",
      sampledAt: 5,
    },
  });
  const step = nextDirectorProgression(partial);
  assert.deepEqual(step, { kind: "request_result_decision", ref: "1" });
  assert.notEqual(
    step.kind,
    "admit_orchestrator",
    "a partial run is never relaunched blindly",
  );

  // The same admitted identity cannot launch a second time while the
  // assessment is pending.
  const pending = {
    ...partial,
    pendingDecision: {
      id: "d-partial",
      ref: "1",
      kind: "result_assessment" as const,
      createdAt: 6,
      delivery: { attempts: 0, state: "pending" as const },
    },
  };
  assert.deepEqual(nextDirectorProgression(pending), {
    kind: "none",
    reason: "decision d-partial is pending",
  });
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

test("an empty roster is a typed blocker, never a successful finalization", () => {
  const base = record();
  assert.deepEqual(
    nextDirectorProgression({ ...base, run: { ...base.run, rows: [] } }),
    { kind: "blocked", reason: "no milestone roster is bound" },
  );
});

test("a settled Orchestrator row with a native receipt requests a result decision", () => {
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
  // A terminal receipt with no operation must never be an unexplained idle.
  assert.notEqual(
    nextDirectorProgression(settled).kind,
    "none",
  );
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

test("a paused run never progresses", () => {
  const base = record();
  assert.deepEqual(
    nextDirectorProgression({ ...base, run: { ...base.run, phase: "paused" } }),
    { kind: "none", reason: "the run is paused" },
  );
});

test("a fully settled roster finalizes with the ledger-derived outcome", () => {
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

test("an empty roster is a blocker, never a successful finalization", () => {
  const base = record();
  assert.deepEqual(
    nextDirectorProgression({ ...base, run: { ...base.run, rows: [] } }),
    { kind: "blocked", reason: "no milestone roster is bound" },
  );
});

test("a skipped row advances to its successor, never straight to completion", () => {
  const base = record();
  const firstSkipped = {
    ...base,
    run: {
      ...base.run,
      rows: base.run.rows.map((row, index) =>
        index === 0 ? { ...row, status: "skipped" as const } : row,
      ),
    },
  };
  assert.deepEqual(nextDirectorProgression(firstSkipped), {
    kind: "admit_planner",
    ref: "2",
  });
});

test("a partial native result still asks exactly one result decision", () => {
  const row = record({
    status: "orchestrator",
    currentAttemptId: "1-orchestrator-1",
    currentTurnToken: "1-orchestrator-1.1",
    nativeOrchestratorRunId: "native-1",
    nativeReceipt: {
      nativeRunId: "native-1",
      rows: [
        { ref: "1", status: "accepted" },
        { ref: "2", status: "failed" },
      ],
      allAccepted: false,
      attemptId: "1-orchestrator-1",
      turnToken: "1-orchestrator-1.1",
      sampledAt: 5,
    },
  });
  const first = nextDirectorProgression(row);
  assert.deepEqual(first, { kind: "request_result_decision", ref: "1" });
  // A duplicate observation is the same single decision, never a second one.
  assert.deepEqual(nextDirectorProgression(row), first);
});


test("F10: explicit goal criteria require a durable integrated evaluation before completion", () => {
  const base = record();
  const accepted = {
    ...base,
    run: {
      ...base.run,
      project: {
        projectId: "p",
        version: 1 as const,
        goal: {
          revision: 1,
          statement: "ship the product",
          constraints: [],
          successCriteria: ["integrated login works"],
          exclusions: [],
          priorities: [],
          unresolvedDecisions: [],
          digest: "g",
          actor: "human" as const,
          source: "approval/1",
          at: 1,
          id: "goal-1",
        },
        goalHistory: [],
        roadmap: { path: "/w/r.md", digest: "h", milestoneIds: [], dependencies: {} },
        approval: { decisionId: "d", planHash: "h", approvedAt: 1 },
        contractor: { principal: "human", operations: [], limits: {} },
      },
      rows: base.run.rows.map((row) => ({ ...row, status: "accepted" as const })),
    },
  } as unknown as DirectorSupervisorRecord;
  assert.deepEqual(nextDirectorProgression(accepted), { kind: "evaluate_project" });
  const completed = {
    ...accepted,
    run: {
      ...accepted.run,
      projectEvaluation: {
        version: 1 as const,
        candidate: { projectRevision: 1, workspace: "/w", candidateDigest: "c" },
        at: 2,
        state: "complete" as const,
        criteria: [],
        evidence: [],
        outcomes: {},
        summary: { verified: 1, failed: 0, unknown: 0, unsupported: 0, waived: 0 },
        gaps: [],
      },
    },
  } as unknown as DirectorSupervisorRecord;
  assert.deepEqual(nextDirectorProgression(completed), {
    kind: "finalize",
    outcome: "complete",
  });
  // An incomplete evaluation never finalizes successfully.
  const incomplete = {
    ...accepted,
    run: {
      ...accepted.run,
      projectEvaluation: {
        ...completed.run.projectEvaluation!,
        state: "incomplete" as const,
        gaps: [{ criterionId: "goal-1", outcome: "unknown" as const, text: "x" }],
      },
    },
  } as unknown as DirectorSupervisorRecord;
  assert.deepEqual(nextDirectorProgression(incomplete), { kind: "evaluate_project" });
});
