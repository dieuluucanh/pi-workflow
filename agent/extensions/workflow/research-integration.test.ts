import { test } from "node:test";
import assert from "node:assert/strict";

import { createResearchRuntime } from "./research-runtime.ts";
import type { ResearchOperation } from "./research-runtime.ts";
import { chooseResearchReturnAction, revalidateResearchReturnAction } from "./research-return.ts";
import { reviewResearchReport } from "./research-review.ts";
import { RESEARCH_BUDGET_CEILINGS } from "./research-quality.ts";
import { createResearchRegistry } from "./research-evidence.ts";
import type { ResearcherReport } from "./researcher-leaf.ts";

const IDENTITY = {
  phase: "execution" as const,
  rootSessionId: "root-1",
  runId: "run-1",
  goalRevision: 1,
  milestoneRef: "2",
  attemptId: "attempt-1",
  createdAt: 1,
};
const REPORT: ResearcherReport = {
  question: "receipt rule?",
  findings: [{ claim: "partial receipt stays open", evidence: ["docs:12"], confidence: "high" }],
  alternatives: [],
  uncertainties: [],
  citations: [],
};
const OWNER = { runId: "run-1", attemptId: "attempt-1" };
const DEPENDENCY = { rowRef: "2", milestoneRef: "2", attemptId: "attempt-1" };
const CURRENT = {
  goalRevision: 1,
  planHash: "plan-a",
  rowStatus: "plan_ready",
  owner: OWNER,
  dependency: DEPENDENCY,
  exact: true as const,
};

function action() {
  return chooseResearchReturnAction({
    ref: "2",
    goalRevision: 1,
    planHash: "plan-a",
    rowStatus: "plan_ready",
    owner: OWNER,
    dependency: DEPENDENCY,
    at: 1,
  });
}

function runtime(onAdmitted?: (operation: ResearchOperation) => void) {
  const entries: unknown[] = [];
  const launched: string[] = [];
  const instance = createResearchRuntime({
    appendEntry: (_type, data) => entries.push(data),
    now: () => 10,
    generation: () => 0,
    onAdmitted: (operation) => {
      launched.push(operation.id);
      onAdmitted?.(operation);
    },
  });
  return { instance, entries, launched };
}

function enqueue(instance: ReturnType<typeof runtime>["instance"]) {
  const result = instance.enqueue({
    kind: "execution",
    question: "receipt rule?",
    identity: IDENTITY,
    dependency: DEPENDENCY,
  });
  assert.equal(result.ok, true);
  return (result as any).value as ResearchOperation;
}

test("return: exact identity invalidates missing or changed owner/dependency", () => {
  const pending = action();
  assert.equal(revalidateResearchReturnAction(pending, CURRENT).ok, true);
  assert.deepEqual(
    revalidateResearchReturnAction(pending, { ...CURRENT, planHash: undefined }),
    { ok: false, reason: "plan-obsolete" },
  );
  assert.deepEqual(
    revalidateResearchReturnAction(pending, { ...CURRENT, owner: { ...OWNER, attemptId: "attempt-2" } }),
    { ok: false, reason: "owner-changed" },
  );
  assert.deepEqual(
    revalidateResearchReturnAction(pending, { ...CURRENT, dependency: { ...DEPENDENCY, questionId: "q-new" } }),
    { ok: false, reason: "dependency-changed" },
  );
  assert.equal(chooseResearchReturnAction({
    ref: "2", goalRevision: 1, evaluation: true, confirmedGap: false, at: 1,
  }).kind, "attach-context");
});

test("runtime: custody release launches one admitted operation and duplicate wake is fenced", () => {
  const { instance, launched } = runtime();
  const first = enqueue(instance);
  assert.equal(instance.admit(first.id).ok, true);
  assert.deepEqual(launched, [first.id]);
  assert.equal(instance.settle(first.id, { outcome: "reported", report: REPORT }).ok, true);
  assert.equal(instance.settle(first.id, { outcome: "reported", report: REPORT }).ok, false);
  instance.noteCustody("planner/attempt-1");
  const second = enqueue(instance);
  assert.equal(instance.admit(second.id).ok, false);
  assert.equal(instance.releaseCustody(true).ok, true);
  assert.deepEqual(launched, [first.id, second.id]);
  assert.equal(instance.releaseCustody(true).ok, true);
  assert.deepEqual(launched, [first.id, second.id]);
});

test("runtime: review and return consumption are durable, exact and idempotent", () => {
  const { instance } = runtime();
  const operation = enqueue(instance);
  instance.admit(operation.id);
  instance.settle(operation.id, { outcome: "reported", report: REPORT });
  const pending = action();
  assert.equal(instance.proposeReturn(operation.id, pending, CURRENT).ok, true);
  const review = reviewResearchReport({
    operationId: operation.id,
    report: REPORT,
    reportDigest: instance.snapshot().operations[0]!.receipt!.reportDigest!,
    registry: createResearchRegistry({ projectId: "p" }),
    budget: { ...RESEARCH_BUDGET_CEILINGS.standard },
    basis: {
      goalRevision: 1,
      planHash: "plan-a",
      rowStatus: "plan_ready",
      owner: OWNER,
      dependency: DEPENDENCY,
    },
    director: { decision: "accept", rationale: "reviewed" },
    pendingReturn: pending,
    includeDomain: false,
    now: 20,
  });
  assert.equal(review.ok, true);
  if (!review.ok) return;
  assert.equal(instance.review(operation.id, review.value).ok, true);
  const consumed = instance.consumeReturn(operation.id, { action: pending, current: CURRENT, consumedBy: "director" });
  assert.equal(consumed.ok, true);
  const again = instance.consumeReturn(operation.id, { action: pending, current: CURRENT, consumedBy: "director" });
  assert.equal(again.ok, true);
  const snapshot = instance.snapshot().operations[0]!;
  assert.ok(snapshot.consumption);
  const stale = instance.consumeReturn(operation.id, {
    action: pending,
    current: { ...CURRENT, goalRevision: 2 },
    consumedBy: "director",
  });
  assert.equal(stale.ok, false, "a stale callback changes nothing");
  assert.equal((stale as any).code, "goal-changed");
  const other = enqueue(instance);
  instance.admit(other.id);
  instance.settle(other.id, { outcome: "reported", report: REPORT });
  const otherAction = { ...pending, createdAt: 2 };
  assert.equal(instance.proposeReturn(other.id, otherAction, CURRENT).ok, true);
  const staleReview = reviewResearchReport({
    operationId: other.id,
    report: REPORT,
    reportDigest: instance.snapshot().operations.find((entry) => entry.id === other.id)!.receipt!.reportDigest!,
    registry: createResearchRegistry({ projectId: "p" }),
    budget: { ...RESEARCH_BUDGET_CEILINGS.standard },
    basis: { goalRevision: 1, planHash: "plan-a", rowStatus: "plan_ready", owner: OWNER, dependency: DEPENDENCY },
    director: { decision: "accept", rationale: "reviewed" },
    pendingReturn: otherAction,
    includeDomain: false,
  });
  assert.equal(staleReview.ok, true);
  if (staleReview.ok) instance.review(other.id, staleReview.value);
  const refused = instance.consumeReturn(other.id, {
    action: otherAction,
    current: { ...CURRENT, goalRevision: 2 },
    consumedBy: "director",
  });
  assert.equal(refused.ok, false);
  assert.equal((refused as any).code, "goal-changed");
  assert.equal(instance.snapshot().operations.find((entry) => entry.id === other.id)!.consumption, undefined);
});

test("runtime: a stale generation cannot be admitted or launched", () => {
  let generation = 0;
  const launched: string[] = [];
  const instance = createResearchRuntime({
    appendEntry: () => {},
    generation: () => generation,
    onAdmitted: (operation) => launched.push(operation.id),
  });
  const operation = enqueue(instance);
  generation = 1;
  const admitted = instance.admit(operation.id);
  assert.equal(admitted.ok, false);
  assert.equal((admitted as any).code, "invalid");
  assert.deepEqual(launched, []);
});

test("runtime: steering cancellation is fenced but later research remains possible", () => {
  const { instance, launched } = runtime();
  const operation = enqueue(instance);
  assert.equal(instance.admit(operation.id).ok, true);
  assert.equal(instance.cancelActive("steering changed the goal"), 1);
  const cancelled = instance.snapshot().operations.find((entry) => entry.id === operation.id)!;
  assert.equal(cancelled.phase, "cancelled");
  assert.equal(cancelled.failure?.kind, "cancelled");
  assert.equal(instance.settle(operation.id, { outcome: "reported", report: REPORT }).ok, false);
  assert.deepEqual(launched, [operation.id]);
  assert.equal(enqueue(instance).id, "research-2");
});

test("runtime: custody release is exact-owner and cannot launch a stranger fence", () => {
  const { instance, launched } = runtime();
  instance.noteCustody("owner-a");
  const operation = enqueue(instance);
  assert.equal(instance.admit(operation.id).ok, false);
  const refused = instance.releaseCustody(true, "owner-b");
  assert.equal(refused.ok, false);
  assert.equal((refused as any).code, "custody");
  assert.deepEqual(launched, []);
  assert.equal(instance.releaseCustody(true, "owner-a").ok, true);
  assert.deepEqual(launched, [operation.id]);
});

test("runtime: refinement budget and review survive restore without replay", () => {
  const entries: unknown[] = [];
  const first = createResearchRuntime({
    appendEntry: (type, data) => entries.push({ type: "custom", customType: type, data }),
    now: () => 10,
    generation: () => 0,
  });
  const queued = first.enqueue({
    kind: "execution",
    question: "receipt rule?",
    identity: IDENTITY,
    dependency: DEPENDENCY,
    rounds: 1,
    budgetCeiling: { ...RESEARCH_BUDGET_CEILINGS.standard },
    usedBudget: { calls: 1 },
  });
  assert.equal(queued.ok, true);
  const id = (queued as any).value.id as string;
  assert.equal(first.admit(id).ok, true);
  assert.equal(first.settle(id, { outcome: "reported", report: REPORT }).ok, true);
  const wakes: string[] = [];
  const second = createResearchRuntime({
    generation: () => 0,
    wake: ({ wakeId }) => wakes.push(wakeId),
  });
  second.restore(entries, { generation: 0 });
  const restored = second.snapshot().operations.find((entry) => entry.id === id)!;
  assert.equal(restored.phase, "reported");
  assert.equal(restored.budget.rounds, 1);
  assert.equal(restored.usedBudget?.calls, 1);
  assert.equal(restored.receipt?.deliveredAt !== undefined, true);
  assert.deepEqual(wakes, []);
});

test("runtime: rejected review history restores without readmitting its return", () => {
  const entries: unknown[] = [];
  const first = createResearchRuntime({
    appendEntry: (type, data) => entries.push({ type: "custom", customType: type, data }),
    now: () => 10,
    generation: () => 0,
  });
  const operation = enqueue(first);
  first.admit(operation.id);
  first.settle(operation.id, { outcome: "reported", report: REPORT });
  const pending = action();
  assert.equal(first.proposeReturn(operation.id, pending, CURRENT).ok, true);
  const review = reviewResearchReport({
    operationId: operation.id,
    report: REPORT,
    reportDigest: first.snapshot().operations[0]!.receipt!.reportDigest!,
    registry: createResearchRegistry({ projectId: "p" }),
    budget: { ...RESEARCH_BUDGET_CEILINGS.standard },
    basis: {
      goalRevision: 1,
      planHash: "plan-a",
      rowStatus: "plan_ready",
      owner: OWNER,
      dependency: DEPENDENCY,
    },
    director: { decision: "reject", rationale: "insufficient material" },
    pendingReturn: pending,
    includeDomain: false,
    now: 20,
  });
  assert.equal(review.ok, true);
  if (!review.ok) return;
  assert.equal(first.review(operation.id, review.value).ok, true);
  const second = createResearchRuntime({ generation: () => 0 });
  const restored = second.restore(entries, { generation: 0 });
  assert.equal(restored.refused, 0);
  const recorded = second.snapshot().operations.find((entry) => entry.id === operation.id)!;
  assert.equal(recorded.review?.decision, "reject");
  assert.equal(recorded.pendingReturn, undefined);
  assert.equal(recorded.consumption, undefined);
});
