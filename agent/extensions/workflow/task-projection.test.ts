/** Task projection: derived, side-effect free, never invents completion. */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  bindEventToProjection,
  projectTaskState,
  projectionFingerprint,
  type TaskProjectionInput,
} from "./task-projection.ts";

function base(over: Partial<TaskProjectionInput> = {}): TaskProjectionInput {
  return {
    session: { sessionRef: "sess-1", branchId: "branch-a", generation: 2, mode: "build" },
    scope: {
      workspace: "C:/work",
      planPath: ".pi/plans/x.md",
      planId: "plan-1",
      admittedRowRef: "1",
      unplanned: false,
    },
    todos: [
      { ref: "1", text: "First row", status: "in_progress" },
      { ref: "2", text: "Second row", status: "pending" },
    ],
    verification: [
      { id: "v1", command: "npm test", state: "not-run" },
      { id: "v2", command: "npm run build", state: "passed" },
    ],
    ...over,
  };
}

test("task projection: simultaneous open rows select only the admitted row", () => {
  const projection = projectTaskState(base());
  assert.equal(projection.activeRow?.ref, "1");
  assert.deepEqual(projection.openRowRefs, ["1", "2"]);
  assert.equal(projection.unresolvedCriteria.filter((c) => c.kind === "row").length, 2);
  assert.ok(projection.unresolvedCriteria.some((c) => c.kind === "verification" && c.id === "v1"));
  assert.equal(projection.unresolvedCriteria.some((c) => c.id === "v2"), false);
});

test("task projection: label changes keep row identity and do not infer completion", () => {
  const before = projectTaskState(base());
  const after = projectTaskState(base({
    todos: [
      { ref: "1", text: "Renamed first row", status: "pending" },
      { ref: "2", text: "Second row", status: "pending" },
    ],
  }));
  assert.equal(before.activeRow?.ref, "1");
  assert.equal(after.activeRow?.ref, "1");
  assert.equal(after.activeRow?.text, "Renamed first row");
  assert.ok(after.unresolvedCriteria.some((c) => c.kind === "row" && c.id === "1"));
  assert.notEqual(projectionFingerprint(before), projectionFingerprint(after));
});

test("task projection: unplanned Build requires an explicit request scope", () => {
  const missing = projectTaskState(base({
    scope: { workspace: "C:/work", planPath: null, unplanned: true },
  }));
  assert.ok(missing.unresolvedCriteria.some((c) => c.kind === "request-scope"));
  const bound = bindEventToProjection(missing, {
    identity: { sessionRef: "sess-1", branchId: "branch-a", workspace: "C:/work", runId: "req-1" },
    generation: 2,
  });
  assert.equal(bound.bound, false);
  assert.equal(bound.reason, "missing-request-scope");
  const scoped = projectTaskState(base({
    scope: { workspace: "C:/work", planPath: null, unplanned: true, requestScopeId: "req-1" },
  }));
  const admitted = bindEventToProjection(scoped, {
    identity: { sessionRef: "sess-1", branchId: "branch-a", workspace: "C:/work", runId: "req-1", rowRef: "9" },
    generation: 2,
  });
  assert.equal(admitted.bound, true);
  assert.equal(admitted.reason, "unplanned-request-scope");
});

test("task projection: scope switch and stale generation are rejected by binding", () => {
  const projection = projectTaskState(base());
  const stale = bindEventToProjection(projection, {
    identity: { sessionRef: "sess-1", branchId: "branch-a", workspace: "C:/work", rowRef: "1", attemptId: "a1" },
    generation: 1,
  });
  assert.equal(stale.bound, false);
  assert.equal(stale.reason, "stale-generation");
  const switched = bindEventToProjection(projection, {
    identity: { sessionRef: "sess-2", branchId: "branch-a", workspace: "C:/work", rowRef: "1" },
    generation: 2,
  });
  assert.equal(switched.bound, false);
  assert.equal(switched.reason, "scope-mismatch");
  const unadmitted = bindEventToProjection(projection, {
    identity: { sessionRef: "sess-1", branchId: "branch-a", workspace: "C:/work", rowRef: "99" },
    generation: 2,
  });
  assert.equal(unadmitted.bound, false);
  assert.equal(unadmitted.reason, "unadmitted-row");
  const ok = bindEventToProjection(projection, {
    identity: { sessionRef: "sess-1", branchId: "branch-a", workspace: "C:/work", rowRef: "1", attemptId: "a1" },
    generation: 2,
  });
  assert.equal(ok.bound, true);
  assert.equal(ok.attemptId, "a1");
});

test("task projection: stale child reports stay unresolved and do not clear criteria", () => {
  const projection = projectTaskState(base({
    child: {
      runId: "r1",
      rowRef: "1",
      attemptId: "a2",
      generation: 2,
      owner: "child",
      status: "report-ready",
      reportAttemptId: "a1",
      reportOutcome: "completed",
      changedPaths: ["src/a.ts"],
    },
    pendingDecisions: [
      { id: "R22", scopeDigest: "d1", status: "pending", missingFields: ["rollback"] },
      { id: "R23", scopeDigest: "d2", status: "resolved" },
    ],
  }));
  assert.equal(projection.pendingDecisions.length, 1);
  assert.equal(projection.pendingDecisions[0]!.id, "R22");
  assert.ok(projection.unresolvedCriteria.some((c) => c.kind === "child-report" && /stale/.test(c.summary)));
  assert.ok(projection.unresolvedCriteria.some((c) => c.kind === "decision" && c.id === "R22"));
  assert.ok(projection.unresolvedCriteria.some((c) => c.kind === "row" && c.id === "1"));
});

test("task projection: projection is side-effect free and frozen inputs are untouched", () => {
  const input = base();
  const todos = input.todos as Array<{ ref: string; text: string; status: "pending" }>;
  const snapshot = JSON.stringify(input);
  const first = projectTaskState(input);
  const second = projectTaskState(input);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(input), snapshot);
  assert.notEqual(first.unresolvedCriteria, second.unresolvedCriteria);
  todos.push({ ref: "3", text: "mutated after", status: "pending" });
  assert.equal(first.openRowRefs.includes("3"), false);
});

test("task projection: intent keeps user criteria distinct from host constraints", () => {
  const projection = projectTaskState(
    base({
      intent: {
        requestedOutcome: "ship the checkout fix",
        acceptanceCriteria: [{ id: "v1", text: "npm test", source: "user" }],
        constraints: [{ id: "R22", text: "rollback required", source: "host" }],
        steering: ["fix checkout", "status?"],
      },
    }),
  );
  assert.equal(projection.intent.requestedOutcome, "ship the checkout fix");
  assert.deepEqual(
    projection.intent.acceptanceCriteria.map((item) => [item.id, item.source]),
    [["v1", "user"]],
  );
  assert.deepEqual(
    projection.intent.constraints.map((item) => [item.id, item.source]),
    [["R22", "host"]],
  );
  assert.deepEqual(projection.intent.steering, ["fix checkout", "status?"]);
  assert.equal(projection.intent.currentMilestone, projection.activeRow?.text);
});

test("task projection: a change of direction updates steering without moving the row", () => {
  const before = projectTaskState(base({ intent: { steering: ["fix checkout"] } }));
  const after = projectTaskState(
    base({ intent: { steering: ["fix checkout", "actually fix refund"] } }),
  );
  assert.equal(after.activeRow?.ref, before.activeRow?.ref);
  assert.deepEqual(after.unresolvedCriteria, before.unresolvedCriteria);
  assert.deepEqual(after.intent.steering, ["fix checkout", "actually fix refund"]);
});

test("task projection: a status question leaves scope unchanged", () => {
  const before = projectTaskState(base());
  const after = projectTaskState(
    base({ intent: { steering: ["what is left?"] } }),
  );
  assert.deepEqual(after.openRowRefs, before.openRowRefs);
  assert.deepEqual(after.unresolvedCriteria, before.unresolvedCriteria);
  assert.equal(after.activeRow?.ref, before.activeRow?.ref);
  assert.equal(after.objective, before.objective);
});

test("task projection: intent is bounded and never mutates its inputs", () => {
  const steering = Array.from({ length: 9 }, (_, i) => `steer ${i}`);
  steering.push("steer 8");
  const criteria = [{ id: "c1", text: "x".repeat(500), source: "model" as const }];
  const projection = projectTaskState(
    base({ intent: { steering, acceptanceCriteria: criteria } }),
  );
  assert.equal(projection.intent.steering.length, 5);
  assert.equal(projection.intent.steering[4], "steer 8");
  assert.equal(projection.intent.acceptanceCriteria[0]!.text.length, 200);
  assert.equal(steering.length, 10);
  assert.equal(criteria[0]!.text.length, 500);
});
