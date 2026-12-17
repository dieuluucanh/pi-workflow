import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createRecoveryRuntime,
  RECOVERY_RUNTIME_ENTRY_TYPE,
} from "./recovery-runtime.ts";
import {
  createRecoveryRecord,
  createRecoveryStateStore,
  RECOVERY_STATE_ENTRY_TYPE,
} from "./recovery-state.ts";
import type { RecoveryIncident } from "./recovery-policy.ts";
import type { TaskProjectionInput } from "./task-projection.ts";

function incident(overrides: Partial<RecoveryIncident> = {}): RecoveryIncident {
  return {
    id: "i1",
    fingerprint: "fp-1",
    scopeId: "s1",
    obligationId: "row:1",
    commandFamily: "node --test",
    failureClass: "assertion",
    assertion: "checkout total",
    stage: "test",
    expectedOutcome: "exit 0",
    firstMissingEvent: "first assertion",
    previousApproach: "none",
    requiredProof: "fresh pass",
    expectedVsObserved: "expected 12, observed 11",
    observations: [
      { inputRevision: "r1", at: 10, maskedExit: false, exitCode: 1 },
    ],
    nonDiscriminatingAttempts: 0,
    status: "open",
    ...overrides,
  };
}

function setup(overrides: { appendEntry?: (type: string, data: unknown) => void } = {}) {
  const appended: Array<{ type: string; data: any }> = [];
  const runtime = createRecoveryRuntime({
    appendEntry:
      overrides.appendEntry ?? ((type, data) => appended.push({ type, data })),
    now: () => 1000,
    generation: () => 2,
    identity: () => ({
      sessionRef: "s1",
      branchId: "b1",
      rowRef: "1",
      attemptId: "a1",
      generation: 2,
    }),
  });
  return { appended, runtime };
}

const projectionInput: TaskProjectionInput = {
  session: { sessionRef: "s1", branchId: "b1", generation: 2, mode: "build" },
  scope: { workspace: "C:/w", planPath: "p.md", admittedRowRef: "1" },
  todos: [{ ref: "1", text: "row one", status: "pending" }],
};

test("recovery runtime: restore is branch-scoped, generation-fenced and never authority", () => {
  const durable: any[] = [];
  const source = createRecoveryStateStore({
    appendEntry: (type, data) =>
      durable.push({ type: "custom", customType: type, data }),
    now: () => 5,
  });
  const saved = {
    ...createRecoveryRecord({ branchId: "b1", generation: 2 }),
    pendingDecision: {
      id: "R1",
      scopeDigest: "d1",
      status: "pending" as const,
      summary: "approve?",
      missingFields: ["rollback"],
      createdAt: 1,
      expiresAt: null,
      requiresFreshAuthorization: true as const,
    },
  };
  assert.equal(source.save(saved).ok, true);

  const { runtime } = setup();
  const restored = runtime.restore(durable, {
    branchId: "b1",
    generation: 2,
    lineage: ["b1"],
  });
  assert.equal(restored.status, "restored");
  assert.equal(restored.authority, "revalidate");
  assert.equal(restored.requiresRevalidation, true);
  assert.equal(restored.record?.pendingDecision?.requiresFreshAuthorization, true);

  const sibling = runtime.restore(durable, {
    branchId: "b2",
    generation: 2,
    lineage: ["b2"],
  });
  assert.equal(sibling.status, "branch-mismatch");

  const stale = runtime.restore(durable, {
    branchId: "b1",
    generation: 1,
    lineage: ["b1"],
  });
  assert.equal(stale.status, "stale-generation");
  assert.equal(stale.requiresRevalidation, true);
});

test("recovery runtime: incidents are mirrored once, bounded and redacted", () => {
  const { appended, runtime } = setup();
  runtime.noteIncidents([incident()]);
  runtime.noteIncidents([incident()]);
  assert.equal(appended.length, 1);
  assert.equal(appended[0]!.type, RECOVERY_STATE_ENTRY_TYPE);
  assert.equal(appended[0]!.data.incidents.length, 1);
  assert.equal(appended[0]!.data.incidents[0].symptomKey, "fp-1");
  assert.equal(appended[0]!.data.pendingDecision, undefined);
  runtime.noteIncidents([]);
  assert.equal(appended.length, 2);
  assert.deepEqual(appended[1]!.data.incidents, []);
});

test("recovery runtime: one admitted call finalizes once and stores only a digest", () => {
  const { appended, runtime } = setup();
  assert.equal(runtime.admit({ toolCallId: "c1", toolName: "bash" }), null);
  assert.equal(
    runtime.result({
      toolCallId: "c1",
      toolName: "bash",
      isError: true,
      structuredContent: { exit_code: 1 },
      content: [{ type: "text", text: "SECRET raw failure text" }],
    }),
    null,
  );
  const finalized = runtime.end({ toolCallId: "c1", toolName: "bash" });
  assert.equal(finalized?.resultStatus, "failed");
  assert.equal(finalized?.exitCode, 1);
  const execution = appended.find((entry) => entry.data.kind === "execution");
  assert.ok(execution);
  assert.match(String(execution!.data.outputDigest), /^[0-9a-f]{64}$/);
  assert.ok(execution!.data.outputBytes > 0);
  assert.doesNotMatch(JSON.stringify(execution), /SECRET raw failure text/);
  assert.equal(runtime.end({ toolCallId: "c1", toolName: "bash" }), null);
  assert.equal(
    appended.filter((entry) => entry.data.kind === "execution").length,
    1,
  );

  runtime.admit({ toolCallId: "c2", toolName: "bash" });
  runtime.result({
    toolCallId: "c2",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 0 },
    content: [{ type: "text", text: "ok" }],
  });
  runtime.end({ toolCallId: "c2", toolName: "bash" });
  assert.equal(
    appended.filter((entry) => entry.data.kind === "execution").length,
    1,
  );
});

test("recovery runtime: settle flushes a call that never produced a result", () => {
  const { appended, runtime } = setup();
  runtime.admit({ toolCallId: "c3", toolName: "bash" });
  const flushed = runtime.settle("aborted");
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0]!.finalization, "flush-missing");
  assert.equal(flushed[0]!.resultStatus, "missing");
  assert.equal(
    appended.filter((entry) => entry.data.kind === "execution").length,
    1,
  );
});

test("recovery runtime: projection is silent when clean and deduplicated by fingerprint", () => {
  const { appended, runtime } = setup();
  const clean = runtime.publishProjection({
    ...projectionInput,
    todos: [],
    scope: { workspace: "C:/w", planPath: null },
  });
  assert.ok(clean);
  assert.equal(appended.length, 0);

  assert.ok(runtime.publishProjection(projectionInput));
  assert.equal(appended.filter((entry) => entry.data.kind === "projection").length, 1);
  assert.equal(runtime.publishProjection(projectionInput), null);
  runtime.publishProjection({
    ...projectionInput,
    todos: [{ ref: "1", text: "row one renamed", status: "pending" }],
  });
  assert.equal(appended.filter((entry) => entry.data.kind === "projection").length, 2);
});

test("recovery runtime: a stale event generation is reported, never bound", () => {
  const { appended, runtime } = setup();
  runtime.admit({ toolCallId: "c4", toolName: "bash" });
  const { binding } = runtime.project({
    ...projectionInput,
    session: { ...projectionInput.session, generation: 3 },
  });
  assert.equal(binding?.bound, false);
  assert.equal(binding && binding.bound === false ? binding.reason : null, "stale-generation");
  runtime.publishProjection({
    ...projectionInput,
    session: { ...projectionInput.session, generation: 3 },
  });
  const entry = appended.find((item) => item.data.kind === "projection");
  assert.equal(entry?.data.binding.bound, false);
});

test("recovery runtime: a failed append never throws and leaves state unsaved", () => {
  const { runtime } = setup({
    appendEntry: () => {
      throw new Error("append boom");
    },
  });
  assert.doesNotThrow(() => runtime.noteIncidents([incident()]));
  const load = runtime.restore([], { branchId: "b1", generation: 2, lineage: ["b1"] });
  assert.equal(load.status, "unsaved");
  assert.equal(load.requiresRevalidation, true);
});

test("recovery runtime: completed rows never hide an independent acceptance gap", () => {
  const { appended, runtime } = setup();
  const projection = runtime.publishProjection({
    ...projectionInput,
    todos: [{ ref: "1", text: "row one", status: "completed" }],
    verification: [
      {
        id: "v1",
        command: "node --test runtime-feature.test.ts",
        rowRefs: ["1"],
        state: "not-run",
      },
    ],
  });
  assert.ok(projection);
  assert.equal(projection!.activeRow, null, "no open row remains");
  assert.ok(
    projection!.unresolvedCriteria.some((item) => item.kind === "verification"),
    "the runtime acceptance gap stays visible after every row is done",
  );
  const entry = appended.find((item) => item.data.kind === "projection");
  assert.ok(entry);
  assert.ok(
    entry!.data.unresolved.some((item: any) => item.kind === "verification"),
  );
});

test("recovery runtime: human steering is bounded, deduped and never a command", () => {
  const { runtime } = setup();
  runtime.userInput("/build");
  runtime.userInput("Approve request R22 rollback=rb");
  runtime.userInput("fix checkout");
  runtime.userInput("fix checkout");
  for (let i = 0; i < 7; i += 1) runtime.userInput(`step ${i}`);
  const steering = runtime.steering();
  assert.equal(steering.length, 5);
  assert.equal(steering[0], "step 2");
  assert.equal(steering[4], "step 6");
  assert.equal(steering.includes("/build"), false);
  assert.equal(
    steering.some((item) => item.includes("Approve request")),
    false,
  );
});
