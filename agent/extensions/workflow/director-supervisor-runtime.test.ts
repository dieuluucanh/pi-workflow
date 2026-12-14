/**
 * Director supervisor runtime boundary.
 *
 * The store and effect executor are injected doubles; the reducer is the real
 * one. The tests pin the ordering contract: commit first, effects after, no
 * effect on a failed or unconfirmed commit, serialized events.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createDirectorSupervisorRuntime } from "./director-supervisor-runtime.ts";
import {
  createDirectorSupervisorRecord,
  type DirectorSupervisorEffect,
  type DirectorSupervisorRecord,
} from "./director-supervisor.ts";
import { bindMilestones, createDirectorRun } from "./director-run.ts";

function record(): DirectorSupervisorRecord {
  const bound = bindMilestones(
    createDirectorRun({
      runId: "run-rt",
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
      index === 0
        ? {
            ...row,
            status: "orchestrator" as const,
            currentAttemptId: "1-orchestrator-1",
            currentTurnToken: "1-orchestrator-1.1",
          }
        : row,
    ),
  });
}

const key = {
  runId: "run-rt",
  milestoneRef: "1",
  role: "orchestrator" as const,
  attemptId: "1-orchestrator-1",
  turnToken: "1-orchestrator-1.1",
  operationId: "op-1",
};

test("commit happens before the effect runs", async () => {
  const order: string[] = [];
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: {
      append: () => {
        order.push("commit");
      },
    },
    execute: (effect) => {
      order.push(`effect:${effect.kind}`);
    },
  });
  const result = await runtime.dispatch({
    type: "operation_admitted",
    key,
    at: 1,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(order, ["commit", "effect:start_operation"]);
  assert.equal(runtime.snapshot()?.revision, 1);
});

test("a failed commit advances nothing and runs no effect", async () => {
  const effects: DirectorSupervisorEffect[] = [];
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: {
      append: () => {
        throw new Error("disk full");
      },
    },
    execute: (effect) => {
      effects.push(effect);
    },
  });
  const result = await runtime.dispatch({
    type: "operation_admitted",
    key,
    at: 1,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "commit");
  assert.equal(result.code, "commit_unconfirmed");
  assert.deepEqual(effects, []);
  // The canonical record did not advance: the rejected bytes are unchanged.
  assert.equal(runtime.snapshot()?.revision, 0);
  assert.equal(runtime.snapshot()?.activeOperation, undefined);
});

test("an ambiguous commit is adopted only when read-back matches exactly", async () => {
  const effects: string[] = [];
  let persisted: DirectorSupervisorRecord | undefined;
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: {
      append: (next) => {
        persisted = next;
        throw new Error("connection lost after write");
      },
      observe: () => persisted,
    },
    execute: (effect) => {
      effects.push(effect.kind);
    },
  });
  const result = await runtime.dispatch({
    type: "operation_admitted",
    key,
    at: 1,
  });
  // The write landed and is readable: adopt it and run its effects.
  assert.equal(result.ok, true);
  assert.deepEqual(effects, ["start_operation"]);
  assert.equal(runtime.snapshot()?.revision, 1);

  // A read-back of some OTHER record never authorizes the uncommitted one.
  const second = createDirectorSupervisorRuntime({
    initial: record(),
    store: {
      append: () => {
        throw new Error("ambiguous");
      },
      observe: () => ({ ...record(), revision: 99 }),
    },
    execute: () => {
      throw new Error("must not run");
    },
  });
  const refused = await second.dispatch({
    type: "operation_admitted",
    key,
    at: 1,
  });
  assert.equal(refused.ok, false);
});

test("a reducer refusal is typed and leaves the snapshot byte-identical", async () => {
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: { append: () => assert.fail("a refused event never commits") },
    execute: () => assert.fail("a refused event never runs an effect"),
  });
  const before = runtime.snapshot();
  const result = await runtime.dispatch({
    type: "operation_admitted",
    key: { ...key, attemptId: "stale" },
    at: 1,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.stage, "transition");
  assert.deepEqual(runtime.snapshot(), before);
});

test("concurrent dispatches are serialized in submission order", async () => {
  const commits: number[] = [];
  const effects: string[] = [];
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: {
      append: (next) => {
        commits.push(next.revision);
      },
    },
    execute: async (effect) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      effects.push(effect.kind);
    },
  });
  const [admitted, advanced] = await Promise.all([
    runtime.dispatch({ type: "operation_admitted", key, at: 1 }),
    runtime.dispatch({
      type: "operation_advanced",
      operationId: "op-1",
      stage: "observed",
      at: 2,
    }),
  ]);
  assert.equal(admitted.ok, true);
  assert.equal(advanced.ok, true);
  assert.deepEqual(commits, [1, 2]);
  assert.deepEqual(effects, ["start_operation"]);
});

test("a throwing effect keeps the committed intent for reconciliation", async () => {
  const failures: string[] = [];
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: { append: () => {} },
    execute: () => {
      throw new Error("child launch failed");
    },
    onEffectError: (effect) => {
      failures.push(effect.kind);
    },
  });
  const result = await runtime.dispatch({
    type: "operation_admitted",
    key,
    at: 1,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(failures, ["start_operation"]);
  // The durable admission is kept: the operation must be reconciled, not
  // forgotten or replayed as if it never happened.
  assert.equal(runtime.snapshot()?.activeOperation?.stage, "admitted");
});

test("commitSync commits durably before scheduling its effects", () => {
  const order: string[] = [];
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: {
      append: (next) => {
        order.push(`commit:${next.revision}`);
      },
    },
    execute: (effect) => {
      order.push(`effect:${effect.kind}`);
    },
  });
  const result = runtime.commitSync({
    type: "operation_admitted",
    key,
    at: 1,
  });
  assert.equal(result.ok, true);
  assert.equal(runtime.snapshot()?.activeOperation?.key.operationId, "op-1");
  // The commit is synchronous and precedes every effect.
  assert.deepEqual(order.slice(0, 1), ["commit:1"]);
  assert.ok(order.includes("effect:start_operation"));
});

test("commitSync refuses a stale event without touching the record", () => {
  const commits: number[] = [];
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: {
      append: (next) => {
        commits.push(next.revision);
      },
    },
    execute: () => {},
  });
  const before = runtime.snapshot();
  const result = runtime.commitSync({
    type: "operation_advanced",
    operationId: "not-mine",
    stage: "prompted",
    at: 1,
  });
  assert.equal(result.ok, false);
  assert.deepEqual(commits, []);
  assert.equal(runtime.snapshot(), before);
});
