/** Execution event correlation: one finalization, strict generation fence. */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createExecutionEventCorrelator,
  observationFromHook,
  type ExecutionIdentity,
} from "./execution-events.ts";

const identity: ExecutionIdentity = {
  sessionRef: "sess-1",
  branchId: "main",
  planId: "plan-1",
  todoOwner: "ordinary",
  rowRef: "19",
  workspace: "C:/work",
  runId: "run-1",
  attemptId: "a1",
};

function admit(
  correlator: ReturnType<typeof createExecutionEventCorrelator>,
  callId: string,
  parentCallId?: string,
  generation = 1,
) {
  return correlator.admit({
    kind: "tool_call",
    generation,
    identity,
    callId,
    ...(parentCallId ? { parentCallId } : {}),
    toolName: "bash",
    admitted: true,
  });
}

test("execution events: normal result+end finalizes once with structured exit", () => {
  const c = createExecutionEventCorrelator({ activeGeneration: 1 });
  assert.equal(admit(c, "c1").accepted, true);
  assert.equal(
    c.result({
      kind: "tool_result",
      generation: 1,
      identity,
      callId: "c1",
      isError: false,
      exitCode: 0,
      structuredPresent: true,
      output: "ok output",
      partialEffects: "none",
    }),
    null,
  );
  const done = c.end({ kind: "tool_end", generation: 1, identity, callId: "c1", outcome: "completed" });
  assert.ok(done);
  assert.equal(done!.finalization, "result+end");
  assert.equal(done!.resultStatus, "ok");
  assert.equal(done!.exitCode, 0);
  assert.equal(done!.hasStructuredExit, true);
  assert.notEqual(done!.outputDigest, "ok output");
  assert.equal(done!.outputBytes, 9);
  // duplicate end is ignored and never double-finalizes
  assert.equal(c.end({ kind: "tool_end", generation: 1, identity, callId: "c1", outcome: "completed" }), null);
  assert.equal(c.finalized().length, 1);
  assert.equal(c.stats().duplicate, 1);
});

test("execution events: out-of-order end then result finalizes once", () => {
  const c = createExecutionEventCorrelator({ activeGeneration: 1 });
  admit(c, "c2");
  assert.equal(c.end({ kind: "tool_end", generation: 1, identity, callId: "c2", outcome: "completed" }), null);
  const done = c.result({
    kind: "tool_result",
    generation: 1,
    identity,
    callId: "c2",
    isError: true,
    exitCode: 1,
    structuredPresent: true,
  });
  assert.ok(done);
  assert.equal(done!.finalization, "end+result");
  assert.equal(done!.resultStatus, "failed");
  assert.equal(done!.exitCode, 1);
});

test("execution events: duplicate result and unknown call never mutate finalized state", () => {
  const c = createExecutionEventCorrelator({ activeGeneration: 1 });
  admit(c, "c3");
  c.result({ kind: "tool_result", generation: 1, identity, callId: "c3", isError: false, exitCode: 0, structuredPresent: true });
  assert.equal(
    c.result({ kind: "tool_result", generation: 1, identity, callId: "c3", isError: true, exitCode: 9, structuredPresent: true }),
    null,
  );
  const first = c.end({ kind: "tool_end", generation: 1, identity, callId: "c3", outcome: "completed" });
  assert.ok(first);
  assert.equal(first!.resultStatus, "ok");
  assert.equal(c.stats().duplicate >= 1, true);
  assert.equal(c.result({ kind: "tool_result", generation: 1, identity, callId: "foreign", isError: true, structuredPresent: true }), null);
  assert.equal(c.finalized().length, 1);
});

test("execution events: missing result and absent end are distinct", () => {
  const c = createExecutionEventCorrelator({ activeGeneration: 1 });
  admit(c, "end-no-result");
  c.end({ kind: "tool_end", generation: 1, identity, callId: "end-no-result", outcome: "completed", partialEffects: "unknown" });
  admit(c, "no-events");
  const flushed = c.flushMissing();
  const endOnly = flushed.find((e) => e.callId === "end-no-result")!;
  const absent = flushed.find((e) => e.callId === "no-events")!;
  assert.equal(endOnly.finalization, "end-only");
  assert.equal(endOnly.resultStatus, "missing");
  assert.equal(endOnly.partialEffects, "unknown");
  assert.equal(absent.finalization, "flush-missing");
  assert.equal(absent.resultStatus, "missing");
  assert.equal(absent.endStatus, "missing");
});

test("execution events: nested calls finalize independently, refused calls never become work", () => {
  const c = createExecutionEventCorrelator({ activeGeneration: 1 });
  admit(c, "parent");
  admit(c, "child", "parent");
  const childDone = c.result({ kind: "tool_result", generation: 1, identity, callId: "child", isError: false, exitCode: 0, structuredPresent: true });
  assert.equal(childDone, null);
  c.end({ kind: "tool_end", generation: 1, identity, callId: "child", outcome: "completed" });
  const parentDone = c.result({ kind: "tool_result", generation: 1, identity, callId: "parent", isError: false, exitCode: 0, structuredPresent: true });
  assert.equal(parentDone, null);
  c.end({ kind: "tool_end", generation: 1, identity, callId: "parent", outcome: "completed" });
  const all = c.finalized();
  assert.equal(all.length, 2);
  assert.equal(all.find((e) => e.callId === "child")!.parentCallId, "parent");
  const refused = c.admit({
    kind: "tool_call",
    generation: 1,
    identity,
    callId: "refused",
    toolName: "bash",
    admitted: false,
    refusalReason: "policy",
  });
  assert.equal(refused.accepted, false);
  assert.equal(refused.finalized?.resultStatus, "refused");
});

test("execution events: stale generation callbacks cannot touch the active branch", () => {
  const c = createExecutionEventCorrelator({ activeGeneration: 2 });
  admit(c, "c1", undefined, 2);
  assert.equal(
    c.result({ kind: "tool_result", generation: 1, identity, callId: "c1", isError: true, exitCode: 7, structuredPresent: true }),
    null,
  );
  assert.equal(c.end({ kind: "tool_end", generation: 1, identity, callId: "c1", outcome: "aborted" }), null);
  assert.equal(c.stats().stale, 2);
  const done = c.end({ kind: "tool_end", generation: 2, identity, callId: "c1", outcome: "completed" });
  assert.equal(done, null);
  const flushed = c.flushMissing();
  assert.equal(flushed[0]!.resultStatus, "missing");
});

test("execution events: redaction failure withholds digest and leaves absent status unknown", () => {
  const c = createExecutionEventCorrelator({ activeGeneration: 1 });
  admit(c, "c1");
  c.result({ kind: "tool_result", generation: 1, identity, callId: "c1", isError: false, structuredPresent: true, output: "secret", redactionFailed: true });
  const done = c.end({ kind: "tool_end", generation: 1, identity, callId: "c1", outcome: "completed" });
  assert.equal(done!.outputDigest, null);
  assert.equal(done!.outputBytes, null);

  admit(c, "c2");
  c.result({ kind: "tool_result", generation: 1, identity, callId: "c2", isError: false, structuredPresent: true, output: "contains-secret" });
  const hook = observationFromHook({
    kind: "tool_result",
    generation: 1,
    identity,
    callId: "c2",
    isError: false,
    structuredContent: { exit_code: 0 },
    outputText: "contains-secret",
    redactionFailed: true,
  });
  assert.equal("output" in hook, false);
  const done2 = c.end({ kind: "tool_end", generation: 1, identity, callId: "c2", outcome: "completed", redactionFailed: true });
  assert.equal(done2!.outputDigest, null);
});

test("execution events: hook adapter keeps structured exit and partial effects", () => {
  const hook = observationFromHook({
    kind: "tool_result",
    generation: 1,
    identity,
    callId: "c9",
    toolName: "bash",
    isError: false,
    structuredContent: { exit_code: 1 },
    outputText: "exit 1",
    partialEffects: "possible",
  });
  assert.equal(hook.kind, "tool_result");
  assert.equal((hook as any).exitCode, 1);
  assert.equal((hook as any).partialEffects, "possible");
});
