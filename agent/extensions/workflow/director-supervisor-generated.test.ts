/**
 * Generated reducer sequences with an INDEPENDENT invariant oracle.
 *
 * The oracle below does not re-implement the reducer's decisions. It asserts
 * properties that must hold for every event, accepted or refused:
 *
 *  - determinism: the same frozen input yields the same transition;
 *  - input immutability: neither the record nor the event is mutated;
 *  - durable-first: a changed transition starts with a `persist` effect and
 *    advances the revision by exactly one; a no-op keeps the revision;
 *  - round-trip: every produced record survives restoreDirectorSupervisor
 *    after a JSON round-trip, unchanged;
 *  - quiescence: a terminal (complete/incomplete) record never accepts a
 *    changed transition.
 *
 * The generator walks a deterministic PRNG over events derived from the
 * current record (so many are legal) plus deliberately malformed events (so
 * refusals are exercised too). Seeds are RETAINED: a failure names the seed and
 * the exact step so it reproduces.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createDirectorSupervisorRecord,
  reduceDirectorSupervisor,
  restoreDirectorSupervisor,
  type DirectorHold,
  type DirectorOperationKey,
  type DirectorSupervisorEvent,
  type DirectorSupervisorRecord,
  type DirectorSupervisorTransition,
} from "./director-supervisor.ts";
import {
  bindMilestones,
  createDirectorRun,
  type DirectorRun,
} from "./director-run.ts";

const caps = { maxMilestones: 4 };

/** Every generator seed is retained so a failure is reproducible verbatim. */
const RETAINED_SEEDS = [1, 7, 42, 2026, 0x5eed] as const;
const STEPS_PER_SEED = 60;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function freshRun(runId = "run-gen"): DirectorRun {
  const bound = bindMilestones(
    createDirectorRun({
      runId,
      roadmapPath: "/work/.pi/plans/roadmap.md",
      roadmapHash: "roadmap-hash",
      gate: "roadmap",
      createdAt: 1,
    }),
    [{ text: "M1" }, { text: "M2" }, { text: "M3" }],
    caps,
  );
  if (!bound.ok) throw new Error(bound.reason);
  return bound.value;
}

function firstOpen(record: DirectorSupervisorRecord) {
  return record.run.rows.find(
    (row) => row.status !== "accepted" && row.status !== "skipped",
  );
}

function operationKey(
  record: DirectorSupervisorRecord,
  turn: number,
): DirectorOperationKey | undefined {
  const row = firstOpen(record);
  if (!row) return undefined;
  return {
    runId: record.run.runId,
    milestoneRef: row.ref,
    role: "planner",
    attemptId: `${row.ref}-planner-${turn}`,
    turnToken: `${row.ref}-planner-${turn}.1`,
    operationId: `op-${turn}`,
  };
}

/**
 * Candidate events for one step. Derived entries read the CURRENT record so a
 * long random walk keeps producing meaningful legal transitions; the final
 * entries are deliberately malformed so refusals are covered too.
 */
function candidates(
  record: DirectorSupervisorRecord,
  step: number,
): DirectorSupervisorEvent[] {
  const events: DirectorSupervisorEvent[] = [];
  const row = firstOpen(record);
  const operation = record.activeOperation;
  const decision = record.pendingDecision;
  const hold = record.hold;
  const at = step + 1;

  if (row && !operation && !hold) {
    const key = operationKey(record, step);
    if (key) events.push({ type: "operation_admitted", key, at });
  }
  if (operation) {
    const stage =
      operation.stage === "admitted"
        ? "prompted"
        : operation.stage === "prompted"
          ? "observed"
          : undefined;
    if (stage) {
      events.push({
        type: "operation_advanced",
        operationId: operation.key.operationId,
        stage,
        at,
      });
    }
    events.push({
      type: "operation_settled",
      operationId: operation.key.operationId,
      at,
    });
  }
  if (!operation && !decision && row) {
    events.push({
      type: "decision_recorded",
      decision: {
        id: `decision-${step}`,
        ref: row.ref,
        kind: step % 2 === 0 ? "plan_assessment" : "result_assessment",
        attemptId: row.currentAttemptId,
        turnToken: row.currentTurnToken,
        createdAt: at,
        responses: ["approve", "deny"],
      },
      at,
    });
  }
  if (decision) {
    events.push(
      {
        type: "decision_delivered",
        decisionId: decision.id,
        attemptId: `delivery-${step}`,
        at,
      },
      { type: "decision_exhausted", decisionId: decision.id, at },
      {
        type: "decision_rearmed",
        decisionId: decision.id,
        authorizedBy: "operator",
        reason: "generated rearm",
        at,
      },
      {
        type: "decision_consumed",
        decisionId: decision.id,
        actor: step % 2 === 0 ? "model" : "operator",
        response: decision.responses?.[0],
        at,
      },
    );
  }
  if (hold) {
    events.push({ type: "hold_cleared", expected: hold.kind, at });
  } else {
    const holds: DirectorHold[] = [
      { kind: "operator_pause", reason: "generated pause" },
      { kind: "recoverable_failure", failureKind: "transient", reason: "generated" },
      { kind: "operator_blocked", reason: "generated block" },
    ];
    events.push({ type: "hold_set", hold: holds[step % holds.length]!, at });
  }
  if (row) {
    events.push(
      {
        type: "attempt_outcome_recorded",
        ref: row.ref,
        attemptId: row.currentAttemptId ?? `${row.ref}-attempt-${step}`,
        outcome: step % 2 === 0 ? "reported" : "failed",
        at,
      },
      { type: "re_review_round_charged", ref: row.ref, at },
      {
        type: "attempt_reset",
        ref: row.ref,
        role: "planner",
        preservePlan: step % 2 === 0,
        at,
      },
      {
        type: "repo_baseline_recorded",
        ref: row.ref,
        baseline: { root: "/work", head: "abc", indexFingerprint: "idx" },
        at,
      },
      {
        type: "attempt_identity_recorded",
        ref: row.ref,
        attemptId: `${row.ref}-planner-${step}`,
        sessionId: "child-session",
        sessionFile: "/work/sessions/child.jsonl",
        at,
      },
      {
        type: "settlement_cursor_recorded",
        ref: row.ref,
        cursor: `cursor-${step}`,
        at,
      },
      {
        type: "milestone_pause_recorded",
        ref: row.ref,
        attemptId: row.currentAttemptId ?? `${row.ref}-attempt-${step}`,
        reason: "generated pause",
        failureKind: "host_precondition",
        at,
      },
      {
        type: "milestone_failed",
        ref: row.ref,
        reason: "generated failure",
        at,
      },
      {
        type: "waiting_observed",
        ref: row.ref,
        waitingFor: "nested orchestrator",
        at,
      },
      {
        type: "plan_approved",
        ref: row.ref,
        decisionId: decision?.id,
        response: decision?.responses?.[0],
        decisionActor: "model",
        at,
      },
      {
        type: "plan_feedback_applied",
        ref: row.ref,
        decisionId: decision?.id,
        response: decision?.responses?.[0],
        decisionActor: "model",
        at,
      },
      {
        type: "custody_blocker_updated",
        ref: row.ref,
        blocker: {
          reason: "generated custody",
          phase: "releasing",
          since: at,
          attemptId: row.currentAttemptId ?? `${row.ref}-attempt-${step}`,
          turnToken: row.currentTurnToken ?? `${row.ref}-attempt-${step}.1`,
          childSessionId: "child-session",
        },
        at,
      },
      {
        type: "custody_blocker_released",
        ref: row.ref,
        expected: {
          attemptId: row.currentAttemptId ?? `${row.ref}-attempt-${step}`,
          turnToken: row.currentTurnToken ?? `${row.ref}-attempt-${step}.1`,
          childSessionId: "child-session",
        },
        at,
      },
      {
        type: "milestone_closed",
        ref: row.ref,
        status: "accepted",
        custody: { drained: true },
        decisionId: decision?.id,
        response: decision?.responses?.[0],
        decisionActor: "model",
        at,
      },
      {
        type: "reviewed_artifact_bound",
        ref: row.ref,
        artifact: {
          path: "/work/.pi/plans/plan.md",
          sha256: "sha",
          bodySha256: "body-sha",
        },
        at,
      },
    );
  }
  events.push(
    { type: "run_interruption_recorded", reason: "generated interruption", at },
    { type: "run_resumed", authorizedBy: "operator", reason: "generated resume", at },
    { type: "run_aborted", reason: "generated abort", at },
    {
      type: "run_finalized",
      outcome: step % 2 === 0 ? "complete" : "incomplete",
      at,
    },
    { type: "run_replaced", run: freshRun(`run-gen-${step}`), at },
    // Deliberately illegal events: unknown type, missing fields, wrong shapes.
    { type: "not_a_real_event" } as unknown as DirectorSupervisorEvent,
    { type: "operation_admitted" } as unknown as DirectorSupervisorEvent,
    {
      type: "decision_consumed",
      decisionId: "foreign-decision",
      actor: "model",
      at,
    },
  );
  return events;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * The ledger helpers stamp wall-clock times. Freezing the clock is what makes
 * the generator's determinism oracle meaningful instead of a race with the
 * millisecond boundary.
 */
function withFrozenClock<T>(fn: () => T): T {
  const realNow = Date.now;
  Date.now = () => 1_000_000;
  try {
    return fn();
  } finally {
    Date.now = realNow;
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const nested of Object.values(value as Record<string, unknown>)) {
      deepFreeze(nested);
    }
  }
  return value;
}

function roundTrip(record: DirectorSupervisorRecord): DirectorSupervisorRecord {
  const parsed: unknown = JSON.parse(JSON.stringify(record));
  const restored = restoreDirectorSupervisor(parsed);
  assert.equal(
    restored.kind,
    "restored",
    `restore refused a reducer-produced record (${restored.kind === "unreadable" ? restored.reason : restored.kind})`,
  );
  if (restored.kind !== "restored") throw new Error("unreachable");
  // restore is the canonical decoder: it may fill omitted defaults, but the
  // canonical form must be a fixed point and must not lose authority.
  const again = restoreDirectorSupervisor(
    JSON.parse(JSON.stringify(restored.record)),
  );
  assert.equal(again.kind, "restored", "the canonical record is not restorable");
  if (again.kind === "restored") {
    assert.deepEqual(
      again.record,
      restored.record,
      "restore is not idempotent on a reducer-produced record",
    );
  }
  assert.equal(restored.record.revision, record.revision);
  assert.equal(restored.record.run.runId, record.run.runId);
  assert.equal(restored.record.run.phase, record.run.phase);
  assert.deepEqual(
    restored.record.activeOperation?.key,
    record.activeOperation?.key,
    "restore lost or changed the active operation",
  );
  assert.equal(
    restored.record.pendingDecision?.id,
    record.pendingDecision?.id,
    "restore lost or changed the pending decision",
  );
  assert.equal(restored.record.hold?.kind, record.hold?.kind);
  return restored.record;
}

/** The independent oracle. It never looks at the reducer's reasons. */
function checkInvariants(
  record: DirectorSupervisorRecord,
  event: DirectorSupervisorEvent,
  context: string,
): DirectorSupervisorTransition {
  const recordBefore = clone(record);
  const eventBefore = clone(event);
  const frozenRecord = deepFreeze(clone(record));
  const frozenEvent = deepFreeze(clone(event));

  const first = reduceDirectorSupervisor(frozenRecord, frozenEvent);
  const second = reduceDirectorSupervisor(frozenRecord, frozenEvent);
  assert.deepEqual(first, second, `${context}: nondeterministic transition`);
  assert.deepEqual(
    frozenRecord,
    recordBefore,
    `${context}: the reducer mutated the input record`,
  );
  assert.deepEqual(
    frozenEvent,
    eventBefore,
    `${context}: the reducer mutated the input event`,
  );

  if (!first.ok) {
    assert.ok(first.code.length > 0, `${context}: refusal without a code`);
    assert.ok(first.reason.length > 0, `${context}: refusal without a reason`);
    return first;
  }

  roundTrip(first.record);
  if (first.changed) {
    assert.equal(
      first.record.revision,
      record.revision + 1,
      `${context}: a changed transition must advance the revision by exactly one`,
    );
    assert.equal(
      first.effects[0]?.kind,
      "persist",
      `${context}: a changed transition must persist before any other effect`,
    );
    assert.ok(first.effects.length > 0, `${context}: changed without effects`);
  } else {
    assert.equal(
      first.record.revision,
      record.revision,
      `${context}: a no-op changed the revision`,
    );
    assert.deepEqual(
      first.record,
      record,
      `${context}: a no-op returned a different record`,
    );
  }
  return first;
}

/** A terminal run must never accept a changed transition. */
function checkQuiescence(record: DirectorSupervisorRecord, context: string): void {
  if (record.run.phase !== "complete" && record.run.phase !== "incomplete") return;
  for (const event of candidates(record, 999)) {
    const outcome = reduceDirectorSupervisor(record, event);
    if (outcome.ok) {
      assert.equal(
        outcome.changed,
        false,
        `${context}: terminal run accepted ${event.type}`,
      );
    }
  }
}

test("generated legal/illegal sequences satisfy the independent oracle", () => {
  withFrozenClock(() => {
    for (const seed of RETAINED_SEEDS) {
    const random = mulberry32(seed);
    let record = createDirectorSupervisorRecord(freshRun());
    const trace: string[] = [];
    for (let step = 0; step < STEPS_PER_SEED; step += 1) {
      const options = candidates(record, step);
      const event = options[Math.floor(random() * options.length)]!;
      trace.push(`${step}:${event.type}:rev${record.revision}`);
      try {
        const outcome = checkInvariants(
          record,
          event,
          `seed ${seed} step ${step} (${event.type})`,
        );
        if (outcome.ok) {
          record = outcome.record;
          checkQuiescence(record, `seed ${seed} step ${step}`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `${message}\nretained seed ${seed}, trace: ${trace.join(" -> ")}`,
        );
      }
    }
    // Every walk ends restorable, whatever events it accepted.
    roundTrip(record);
    }
  });
});

test("retained seeds reach the same records deterministically", () => {
  withFrozenClock(() => {
    const replay = (seed: number): string => {
    const random = mulberry32(seed);
    let record = createDirectorSupervisorRecord(freshRun());
    for (let step = 0; step < STEPS_PER_SEED; step += 1) {
      const options = candidates(record, step);
      const event = options[Math.floor(random() * options.length)]!;
      const outcome = reduceDirectorSupervisor(record, event);
      if (outcome.ok) record = outcome.record;
    }
    return JSON.stringify(record);
  };
    for (const seed of RETAINED_SEEDS) {
      assert.equal(replay(seed), replay(seed), `seed ${seed} does not replay`);
    }
  });
});
