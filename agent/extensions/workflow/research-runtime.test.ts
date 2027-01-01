/**
 * M14 - research operation lifecycle.
 *
 * One live owner, admission persisted before launch, exactly one receipt and
 * one semantic wake, custody-aware queueing, and no silent restart after a
 * pause, abort, revocation or reload.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createResearchRuntime,
  RESEARCH_OPERATION_ENTRY,
  type ResearchOperation,
} from "./research-runtime.ts";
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
  question: "Where is the settle hook?",
  findings: [
    { claim: "index.ts owns it", evidence: ["index.ts:1234"], confidence: "high" },
  ],
  alternatives: [],
  uncertainties: ["nested paths"],
  citations: ["src-0123456789ab"],
};

function runtime(
  over: { paused?: boolean; generation?: number; wake?: (input: any) => void } = {},
) {
  const entries: Array<{ type: string; data: unknown }> = [];
  const wakes: Array<{ operation: ResearchOperation; wakeId: string }> = [];
  let generation = over.generation ?? 0;
  const instance = createResearchRuntime({
    appendEntry: (type, data) => entries.push({ type, data }),
    now: () => 10,
    generation: () => generation,
    wake: (input) => {
      wakes.push(input);
      over.wake?.(input);
    },
  });
  return {
    instance,
    entries,
    wakes,
    setGeneration: (next: number) => {
      generation = next;
    },
  };
}

function enqueue(instance: ReturnType<typeof runtime>["instance"], question = "q") {
  const result = instance.enqueue({
    kind: "execution",
    question,
    identity: IDENTITY,
    dependency: { rowRef: "2" },
  });
  assert.equal(result.ok, true);
  return (result as any).value as ResearchOperation;
}

test("research: one live owner at a time", () => {
  const { instance } = runtime();
  const first = enqueue(instance);
  const second = instance.enqueue({
    kind: "authoring",
    question: "another",
    identity: { ...IDENTITY, phase: "pre-run", draftGeneration: 1 },
  });
  assert.equal(second.ok, false);
  assert.equal((second as any).code, "busy");
  assert.equal(instance.admit(first.id).ok, true);
  assert.equal(instance.settle(first.id, { outcome: "reported", report: REPORT }).ok, true);
  const third = instance.enqueue({
    kind: "authoring",
    question: "another",
    identity: { ...IDENTITY, phase: "pre-run", draftGeneration: 1 },
  });
  assert.equal(third.ok, true, "the next request is admitted after settlement");
});

test("research: admission is required before launch and settled once", () => {
  const { instance, wakes } = runtime();
  const operation = enqueue(instance);
  const early = instance.settle(operation.id, { outcome: "reported", report: REPORT });
  assert.equal(early.ok, false);
  assert.equal((early as any).code, "phase");
  assert.equal(instance.admit(operation.id).ok, true);
  assert.equal(instance.admit(operation.id).ok, false, "admission is once");
  const settled = instance.settle(operation.id, {
    outcome: "reported",
    report: REPORT,
  });
  assert.equal(settled.ok, true);
  const receipt = (settled as any).value.receipt;
  assert.match(receipt.reportDigest, /^[0-9a-f]{64}$/);
  assert.equal(wakes.length, 1, "exactly one semantic wake");
  assert.equal(wakes[0]!.wakeId, receipt.wakeId);
  const duplicate = instance.settle(operation.id, {
    outcome: "reported",
    report: REPORT,
  });
  assert.equal(duplicate.ok, false);
  assert.equal((duplicate as any).code, "duplicate");
  assert.equal(wakes.length, 1, "a duplicate callback never wakes twice");
});

test("research: a paused receipt is delivered once on resume", () => {
  const { instance, wakes } = runtime();
  const operation = enqueue(instance);
  instance.admit(operation.id);
  instance.pause();
  instance.settle(operation.id, { outcome: "failed", failure: { kind: "provider", reason: "503" } });
  assert.equal(wakes.length, 0, "no wake while paused");
  instance.resume();
  assert.equal(wakes.length, 1);
  instance.resume();
  assert.equal(wakes.length, 1, "the wake is never repeated");
});

test("research: abort and revocation cancel and never restart", () => {
  const { instance } = runtime();
  const operation = enqueue(instance);
  instance.admit(operation.id);
  assert.equal(instance.abort("operator stopped"), 1);
  const afterAbort = instance.snapshot().operations.find((entry) => entry.id === operation.id)!;
  assert.equal(afterAbort.phase, "cancelled");
  assert.equal(
    instance.settle(operation.id, { outcome: "reported", report: REPORT }).ok,
    false,
    "a cancelled job never silently restarts or grants an answer",
  );
  assert.equal(
    instance.enqueue({
      kind: "execution",
      question: "q2",
      identity: IDENTITY,
    }).ok,
    false,
  );
  const revoked = runtime();
  const second = enqueue(revoked.instance);
  revoked.instance.revoke("steering revoked research");
  assert.equal(revoked.instance.snapshot().operations.find((e) => e.id === second.id)!.phase, "cancelled");
  assert.equal((revoked.instance.resume() as any).value, undefined);
});

test("research: custody queues the request until a verified release", () => {
  const { instance } = runtime();
  instance.noteCustody("orchestrator-1");
  const operation = enqueue(instance, "planner question parked");
  const refused = instance.admit(operation.id);
  assert.equal(refused.ok, false);
  assert.equal((refused as any).code, "custody");
  instance.pause();
  assert.equal(instance.releaseCustody(false).ok, false, "a pause alone is insufficient");
  instance.resume();
  const released = instance.releaseCustody(true);
  assert.equal(released.ok, true);
  assert.equal((released as any).value.phase, "running", "verified release admits the queued request");
});

test("research: reload restores by generation and never restarts a live job", () => {
  const first = runtime({ generation: 3 });
  const operation = enqueue(first.instance);
  first.instance.admit(operation.id);
  const second = runtime({ generation: 3 });
  const restored = second.instance.restore(
    first.entries.map((entry) => ({
      type: "custom",
      customType: entry.type,
      data: entry.data,
    })),
    { generation: 3 },
  );
  assert.equal(restored.restored >= 1, true);
  const restoredOp = second.instance.snapshot().operations.find((e) => e.id === operation.id)!;
  assert.equal(restoredOp.phase, "failed", "a reloaded live job is not restarted");
  assert.equal(restoredOp.failure?.kind, "interrupted");
  assert.equal(
    second.instance.settle(operation.id, { outcome: "reported", report: REPORT }).ok,
    false,
    "a stale callback after reload is refused",
  );
  const foreign = runtime({ generation: 4 });
  const refused = foreign.instance.restore(
    first.entries.map((entry) => ({
      type: "custom",
      customType: entry.type,
      data: entry.data,
    })),
    { generation: 4 },
  );
  assert.equal(refused.refused >= 1, true, "another branch's record is not adopted");
});

test("research: a restored reported receipt is never delivered again", () => {
  const first = runtime();
  const operation = enqueue(first.instance);
  first.instance.admit(operation.id);
  first.instance.settle(operation.id, { outcome: "reported", report: REPORT });
  assert.equal(first.wakes.length, 1);
  const second = runtime();
  second.instance.restore(
    first.entries.map((entry) => ({
      type: "custom",
      customType: entry.type,
      data: entry.data,
    })),
    { generation: 0 },
  );
  assert.equal(second.wakes.length, 0, "no wake is replayed after restart");
  const restored = second.instance
    .snapshot()
    .operations.find((entry) => entry.id === operation.id)!;
  assert.equal(restored.phase, "reported");
  assert.ok(restored.receipt?.deliveredAt !== undefined);
});

test("research: the surface reports phase, budget, dependency and next action only", () => {
  const { instance } = runtime();
  const operation = enqueue(instance);
  const described = instance.describe(operation.id);
  assert.equal(described.phase, "queued");
  assert.deepEqual(described.dependency, { rowRef: "2" });
  assert.equal(described.budget.maxRounds, 3);
  assert.match(described.nextAction, /admit research-1/);
  instance.admit(operation.id);
  assert.match(instance.describe(operation.id).nextAction, /wait for the research-1 receipt/);
  // A research operation has no path to plan/completion/acceptance state.
  const operationKeys = Object.keys(instance.snapshot().operations[0]!);
  for (const forbidden of ["plan", "planReady", "runEnd", "accepted", "todo"]) {
    assert.equal(operationKeys.includes(forbidden), false);
  }
  assert.equal(RESEARCH_OPERATION_ENTRY, "workflow-research-operation");
});


test("F09: durable readback refuses a silently lost enqueue/admission/settlement", () => {
  const entries: unknown[] = [];
  let silent = false;
  const wakes: string[] = [];
  const instance = createResearchRuntime({
    appendEntry: (type, data) => {
      if (silent) return; // silently lost append
      entries.push({ type: "custom", customType: type, data });
    },
    readback: () => entries,
    now: () => 10,
    generation: () => 0,
    wake: ({ wakeId }) => wakes.push(wakeId),
  });
  const queued = instance.enqueue({
    kind: "execution",
    question: "q",
    identity: IDENTITY,
  });
  assert.equal(queued.ok, true);
  const id = (queued as any).value.id as string;
  // Lost admission append: admission must fail and expose no running state.
  silent = true;
  const admitted = instance.admit(id);
  assert.equal(admitted.ok, false);
  assert.match(admitted.reason, /durably admitted|no effect/i);
  assert.equal(instance.snapshot().operations.find((op) => op.id === id)?.phase, "queued");
  silent = false;
  const admittedAgain = instance.admit(id);
  assert.equal(admittedAgain.ok, true);
  // Lost settlement append: no receipt/wake is published.
  silent = true;
  const settled = instance.settle(id, { outcome: "reported", report: REPORT });
  assert.equal(settled.ok, false);
  assert.match(settled.reason, /durably settle|no receipt/i);
  assert.equal(wakes.length, 0);
  silent = false;
  const settledAgain = instance.settle(id, { outcome: "reported", report: REPORT });
  assert.equal(settledAgain.ok, true);
  assert.equal(wakes.length, 1);
});

test("F09: missing readback entry is treated as an unconfirmed append", () => {
  let entries: unknown[] = [];
  const instance = createResearchRuntime({
    appendEntry: () => {
      entries = [];
    },
    readback: () => entries,
    now: () => 10,
    generation: () => 0,
    wake: () => {
      throw new Error("must not wake");
    },
  });
  const result = instance.enqueue({
    kind: "execution",
    question: "q",
    identity: IDENTITY,
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /durably recorded|nothing was queued/i);
});
