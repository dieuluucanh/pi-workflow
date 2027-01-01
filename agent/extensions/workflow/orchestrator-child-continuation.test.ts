/**
 * Attempt-scoped child continuation policy (plan row 18).
 *
 * Pure decisions only: the SDK boundary and the live facts belong to index.ts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_CHILD_CONTINUATIONS,
  decideChildContinuation,
  type ChildContinuationBoundary,
  type ChildContinuationIdentity,
  type ChildTodoSnapshot,
} from "./orchestrator-child-continuation.ts";

const identity: ChildContinuationIdentity = {
  runId: "run-1",
  rowRef: "row-1",
  attemptId: "a1",
  generation: 3,
  contractKey: "contract",
  root: "C:/work",
};

const openTodos: ChildTodoSnapshot = {
  total: 2,
  completed: 1,
  open: [{ text: "still open item" }],
  digest: "d1",
};

const noBlockers = {
  userStopped: false,
  policyRefusal: false,
  pendingMessages: false,
  contextLimited: false,
  modelBlocked: false,
};

test("productive open work continues the SAME attempt", () => {
  const decision = decideChildContinuation({
    identity,
    todos: openTodos,
    continuationsUsed: 0,
    blockers: noBlockers,
  });
  assert.equal(decision.action, "continue");
  if (decision.action !== "continue") return;
  assert.equal(decision.reason, "productive-open-work");
  assert.match(decision.text, /SAME attempt/);
  assert.match(decision.text, /Do not create, clear or reset the list/);
  assert.match(decision.text, /not replenished/);
  assert.match(decision.text, /do not claim acceptance/i);
  assert.doesNotMatch(decision.text, /report: Status:/);
  assert.equal(decision.boundary.attemptId, "a1");
  assert.equal(decision.boundary.generation, 3);
});

test("a stale boundary from another attempt is ignored", () => {
  const lastBoundary: ChildContinuationBoundary = {
    ...identity,
    attemptId: "a0",
    completed: 1,
    digest: "d0",
  };
  const decision = decideChildContinuation({
    identity,
    todos: openTodos,
    lastBoundary,
    continuationsUsed: 0,
    blockers: noBlockers,
  });
  assert.deepEqual(decision, { action: "stop", reason: "stale" });
});

test("no open work stops without continuing", () => {
  const decision = decideChildContinuation({
    identity,
    todos: { total: 1, completed: 1, open: [], digest: "done" },
    continuationsUsed: 0,
    blockers: noBlockers,
  });
  assert.deepEqual(decision, { action: "stop", reason: "no-open-work" });
});

test("unchanged work since the last boundary stops as no-progress", () => {
  const lastBoundary: ChildContinuationBoundary = {
    ...identity,
    completed: 1,
    digest: "d1",
  };
  const decision = decideChildContinuation({
    identity,
    todos: openTodos,
    lastBoundary,
    continuationsUsed: 0,
    blockers: noBlockers,
  });
  assert.deepEqual(decision, { action: "stop", reason: "no-progress" });
});

test("the in-attempt cap stops a loop", () => {
  const decision = decideChildContinuation({
    identity,
    todos: openTodos,
    continuationsUsed: MAX_CHILD_CONTINUATIONS,
    blockers: noBlockers,
  });
  assert.deepEqual(decision, { action: "stop", reason: "cap" });
});

test("every blocker stops the continuation", () => {
  for (const key of [
    "userStopped",
    "policyRefusal",
    "pendingMessages",
    "contextLimited",
    "modelBlocked",
  ] as const) {
    const decision = decideChildContinuation({
      identity,
      todos: openTodos,
      continuationsUsed: 0,
      blockers: { ...noBlockers, [key]: true },
    });
    assert.deepEqual(decision, { action: "stop", reason: "blocker" }, key);
  }
});

test("progress since the last boundary is enough to continue once", () => {
  const lastBoundary: ChildContinuationBoundary = {
    ...identity,
    completed: 0,
    digest: "d0",
  };
  const decision = decideChildContinuation({
    identity,
    todos: openTodos,
    lastBoundary,
    continuationsUsed: 0,
    blockers: noBlockers,
  });
  assert.equal(decision.action, "continue");
});
