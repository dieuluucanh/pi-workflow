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
  restoreDirectorSupervisor,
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

test("a throwing effect is reported once and never retried or hidden", async () => {
  const executed: string[] = [];
  const reported: Array<{
    effect: DirectorSupervisorEffect;
    error: unknown;
    committed: DirectorSupervisorRecord;
  }> = [];
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: { append: () => {} },
    execute: (effect) => {
      executed.push(effect.kind);
      if (effect.kind === "start_operation") throw new Error("launch refused");
    },
    onEffectError: (effect, error, committed) => {
      reported.push({ effect, error, committed });
    },
  });
  const first = await runtime.dispatch({
    type: "operation_admitted",
    key,
    at: 1,
  });
  // The commit is durable: the effect failure never rolls it back.
  assert.equal(first.ok, true);
  assert.equal(runtime.snapshot()?.revision, 1);
  assert.deepEqual(executed, ["start_operation"]);
  assert.equal(reported.length, 1);
  assert.equal(reported[0]?.effect.kind, "start_operation");
  assert.match(
    reported[0]?.error instanceof Error ? reported[0].error.message : "",
    /launch refused/,
  );
  // The reported snapshot is the immutable committed record of that transition.
  assert.equal(reported[0]?.committed.revision, 1);
  assert.equal(reported[0]?.committed.activeOperation?.key.operationId, "op-1");
  // The failed effect is never retried.
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(executed, ["start_operation"]);

  // The mailbox is not stuck: the next committed transition still runs.
  const settled = await runtime.dispatch({
    type: "operation_settled",
    operationId: "op-1",
    at: 2,
  });
  assert.equal(settled.ok, true);
  const second = await runtime.dispatch({
    type: "operation_admitted",
    key: { ...key, operationId: "op-2" },
    at: 3,
  });
  assert.equal(second.ok, true);
  assert.deepEqual(executed, ["start_operation", "start_operation"]);
  // Exactly one typed report per committed effect: no retry, no duplicate.
  assert.equal(reported.length, 2);
  assert.equal(reported[1]?.committed.revision, 3);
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
  // The typed failure reaches the reconciler once and the intent stays
  // restorable: it is never silently dropped.
  assert.equal(failures.length, 1);
  assert.equal(restoreDirectorSupervisor(runtime.snapshot()!).kind, "restored");
  // A repeat of the same admission is idempotent: no second launch effect.
  const repeat = await runtime.dispatch({
    type: "operation_admitted",
    key,
    at: 2,
  });
  assert.equal(repeat.ok, true);
  assert.deepEqual(failures, ["start_operation"], "no second launch");
});

test("commitSync commits durably and drains its effect inline when idle", () => {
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
  // An idle mailbox drains inline: the commit still precedes its effect.
  assert.deepEqual(order, ["commit:1", "effect:start_operation"]);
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

test("a disposed runtime refuses every later event and keeps the authority", async () => {
  const commits: number[] = [];
  const effects: string[] = [];
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: { append: (next) => commits.push(next.revision) },
    execute: (effect) => {
      effects.push(effect.kind);
    },
  });
  runtime.dispose();
  const dispatched = await runtime.dispatch({
    type: "operation_admitted",
    key,
    at: 1,
  });
  assert.equal(dispatched.ok, false);
  if (!dispatched.ok) assert.equal(dispatched.code, "runtime_disposed");
  const synced = runtime.commitSync({
    type: "operation_admitted",
    key,
    at: 1,
  });
  assert.equal(synced.ok, false);
  assert.deepEqual(commits, []);
  assert.deepEqual(effects, []);
  assert.equal(runtime.snapshot()?.revision, 0);
});

test("a stale generation neither reduces nor runs an effect", async () => {
  let current = true;
  const commits: number[] = [];
  const effects: string[] = [];
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    isCurrent: () => current,
    store: { append: (next) => commits.push(next.revision) },
    execute: (effect) => {
      effects.push(effect.kind);
    },
  });
  current = false;
  const result = await runtime.dispatch({
    type: "operation_admitted",
    key,
    at: 1,
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "stale_generation");
  assert.deepEqual(commits, []);
  assert.deepEqual(effects, []);
  assert.equal(runtime.snapshot()?.revision, 0);
});

test("commitSync effects join the same mailbox as an in-flight dispatch", async () => {
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: { append: () => {} },
    execute: async (effect) => {
      if (effect.kind === "start_operation") {
        order.push("A:start");
        await gate;
        order.push("A:end");
        return;
      }
      order.push(`B:${effect.kind}`);
    },
  });
  const admitted = runtime.dispatch({ type: "operation_admitted", key, at: 1 });
  // Wait until the gated effect owns the mailbox.
  while (order.length === 0) await Promise.resolve();
  const settled = runtime.commitSync({
    type: "operation_settled",
    operationId: "op-1",
    at: 2,
  });
  assert.equal(settled.ok, true);
  const decided = runtime.commitSync({
    type: "decision_recorded",
    decision: {
      id: "d-mailbox",
      ref: "1",
      kind: "result_assessment",
      createdAt: 3,
      responses: ["accept", "skip"],
    },
    at: 3,
  });
  assert.equal(decided.ok, true);
  // The later commit's effect waits: it never runs inside the earlier effect.
  assert.deepEqual(order, ["A:start"]);
  release();
  await admitted;
  // Let the queued mailbox drain.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(order, ["A:start", "A:end", "B:deliver_decision"]);
});

test("an effect that commits synchronously queues its effect after itself", async () => {
  const order: string[] = [];
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: { append: () => {} },
    execute: (effect) => {
      if (effect.kind !== "start_operation") {
        order.push(`B:${effect.kind}`);
        return;
      }
      order.push("A:start");
      const settled = runtime.commitSync({
        type: "operation_settled",
        operationId: "op-1",
        at: 2,
      });
      assert.equal(settled.ok, true);
      const decided = runtime.commitSync({
        type: "decision_recorded",
        decision: {
          id: "d-reentrant",
          ref: "1",
          kind: "result_assessment",
          createdAt: 3,
          responses: ["accept", "skip"],
        },
        at: 3,
      });
      assert.equal(decided.ok, true);
      // The reentrant commit must not run its effect nested in this one.
      assert.deepEqual(order, ["A:start"]);
      order.push("A:end");
    },
  });
  const result = await runtime.dispatch({ type: "operation_admitted", key, at: 1 });
  assert.equal(result.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(order, ["A:start", "A:end", "B:deliver_decision"]);
});

test("a recreated runtime never aliases the earlier committed snapshot", async () => {
  const first = createDirectorSupervisorRuntime({
    initial: record(),
    store: { append: () => {} },
    execute: () => {},
  });
  const admitted = await first.dispatch({
    type: "operation_admitted",
    key,
    at: 1,
  });
  assert.equal(admitted.ok, true);
  const snapshot = first.snapshot()!;
  assert.equal(Object.isFrozen(snapshot), true);
  const before = JSON.stringify(snapshot);
  const second = createDirectorSupervisorRuntime({
    initial: snapshot,
    store: { append: () => {} },
    execute: () => {},
  });
  const advanced = await second.dispatch({
    type: "operation_advanced",
    operationId: "op-1",
    stage: "observed",
    at: 2,
  });
  assert.equal(advanced.ok, true);
  // The earlier runtime's authority is unchanged: no shared mutable object.
  assert.equal(JSON.stringify(first.snapshot()), before);
  assert.equal(first.snapshot()?.revision, 1);
});

test("an effect receives the frozen committed authority, never an alias", async () => {
  let seen: DirectorSupervisorRecord | undefined;
  const runtime = createDirectorSupervisorRuntime({
    initial: record(),
    store: { append: () => {} },
    execute: (_effect, committed) => {
      seen = committed;
      assert.equal(Object.isFrozen(committed), true);
      assert.throws(() => {
        (committed as { revision: number }).revision = 99;
      }, TypeError);
    },
  });
  const result = await runtime.dispatch({
    type: "operation_admitted",
    key,
    at: 1,
  });
  assert.equal(result.ok, true);
  assert.equal(seen?.revision, 1);
  assert.equal(runtime.snapshot()?.revision, 1);
});
