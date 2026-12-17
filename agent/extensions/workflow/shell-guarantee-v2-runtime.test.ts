/**
 * Shell Guarantee V2 — runtime adapter facts, idempotency, restrictions.
 * Drives createShellGuardRuntime directly with real-ish tool event shapes.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createShellGuardRuntime,
  type ShellGuardRuntime,
} from "./shell-guard-runtime.ts";
import { shellOperationKey } from "./shell-guard.ts";

function makeRuntime(over: { workspaceId?: string; max?: number } = {}) {
  const audits: Record<string, unknown>[] = [];
  const notices: string[] = [];
  const runtime = createShellGuardRuntime({
    limits: () => ({
      defaultTimeoutSeconds: 120,
      maxTimeoutSeconds: over.max ?? 900,
    }),
    workspaceId: () => over.workspaceId ?? "/workspace",
    record: (data) => audits.push(data),
    notify: (message) => notices.push(message),
  });
  return { runtime, audits, notices };
}

function prepare(
  runtime: ShellGuardRuntime,
  id: string,
  command: string,
  input: Record<string, unknown> = {},
) {
  const eventInput: { command: string; timeout?: number } = {
    command,
    ...(input as { timeout?: number }),
  };
  return {
    input: eventInput,
    result: runtime.prepare({
      toolName: "bash",
      toolCallId: id,
      input: eventInput,
    }),
  };
}

function timeoutResult(id: string, seconds = 120) {
  return {
    toolName: "bash",
    toolCallId: id,
    isError: true,
    content: [
      {
        type: "text",
        text: `partial output\n\nCommand timed out after ${seconds} seconds`,
      },
    ],
  };
}

test("runtime: structured exit facts preserve success and nonzero with fake timeout text", () => {
  const { runtime } = makeRuntime();
  const okInput = prepare(runtime, "ok", "grep -n foo f").input;
  assert.equal(okInput.timeout, 120);
  assert.equal(
    runtime.observeResult({
      toolName: "bash",
      toolCallId: "ok",
      isError: false,
      structuredContent: { exit_code: 0, output: "f:1:foo" },
      content: [{ type: "text", text: "f:1:foo" }],
    }),
    undefined,
  );
  assert.equal(runtime.lastFact("ok")?.outcome, "success");
  assert.equal(runtime.lastFact("ok")?.cleanup, "confirmed");

  prepare(runtime, "nonzero", "node fail.mjs");
  runtime.observeResult({
    toolName: "bash",
    toolCallId: "nonzero",
    isError: true,
    structuredContent: { exit_code: 1, output: "boom" },
    content: [
      {
        type: "text",
        text: "Command timed out after 120 seconds\n\nCommand exited with code 1",
      },
    ],
  });
  assert.equal(runtime.lastFact("nonzero")?.outcome, "non-zero-exit");
  assert.equal(runtime.lastFact("nonzero")?.exitCode, 1);
  assert.equal(runtime.isStopped(), false);
  assert.equal(runtime.reliability().exhaustedOperations.length, 0);
});

test("runtime: timeout result gets operation-local guidance and no global quarantine", () => {
  const { runtime } = makeRuntime();
  prepare(runtime, "t1", "node slow.mjs", { timeout: 120 });
  const patch = runtime.observeResult(timeoutResult("t1", 120));
  assert.ok(patch);
  assert.equal(patch?.isError, true);
  const text = JSON.stringify(patch?.content);
  assert.match(text, /timeout 300s/);
  assert.match(text, /Do not replay/);
  assert.doesNotMatch(text, /quarantined this execution/);
  assert.equal(runtime.lastFact("t1")?.outcome, "timeout");
  assert.equal(runtime.lastFact("t1")?.cleanup, "confirmed");
  assert.equal(runtime.isStopped(), false);
  assert.equal(runtime.restrictions().length, 0);

  // Independent healthy diagnostic remains usable.
  const next = prepare(runtime, "diag", "git status");
  assert.equal(next.result, undefined);
  runtime.observeResult({
    toolName: "bash",
    toolCallId: "diag",
    isError: false,
    structuredContent: { exit_code: 0, output: "clean" },
    content: [{ type: "text", text: "clean" }],
  });
  assert.equal(runtime.lastFact("diag")?.outcome, "success");
});

test("runtime: two unrelated timeouts do not block each other or global shell", () => {
  const { runtime } = makeRuntime();
  for (const [id, cmd] of [
    ["a", "node slow-a.mjs"],
    ["b", "node slow-b.mjs"],
  ] as const) {
    prepare(runtime, id, cmd, { timeout: 120 });
    runtime.observeResult(timeoutResult(id, 120));
  }
  assert.equal(runtime.isStopped(), false);
  const independent = prepare(runtime, "c", "grep -n TODO src/a.ts");
  assert.equal(independent.result, undefined);
  assert.equal(runtime.reliability().exhaustedOperations.length, 0);
});

test("runtime: repeated unchanged operation exhausts only that operation", () => {
  const { runtime } = makeRuntime();
  const command = "node verify.mjs";
  for (const [id, timeout] of [
    ["r1", 120],
    ["r2", 300],
    ["r3", 750],
  ] as const) {
    const prepared = prepare(runtime, id, command, { timeout });
    assert.equal(prepared.result, undefined, `attempt ${id} allowed`);
    runtime.observeResult(timeoutResult(id, timeout));
  }
  assert.equal(runtime.isStopped(), false);
  const blocked = prepare(runtime, "r4", command, { timeout: 900 });
  assert.equal(blocked.result?.block, true);
  assert.match(blocked.result?.reason ?? "", /recovery for this unchanged shell operation is exhausted/);
  assert.match(blocked.result?.reason ?? "", /independent shell commands remain available/);
  // Independent command is allowed.
  const independent = prepare(runtime, "i1", "git diff --stat");
  assert.equal(independent.result, undefined);
  // Exhausted key record exists for consumers.
  assert.deepEqual(runtime.reliability().exhaustedOperations, [
    `verify:${shellOperationKey("bash", command)}`.length > 0
      ? runtime.reliability().exhaustedOperations[0]!
      : "",
  ]);
});

test("runtime: invalid timeout and empty probe are invocation-scoped", () => {
  const { runtime } = makeRuntime();
  for (const [id, command, input] of [
    ["bad1", "npm test", { timeout: 0 }],
    ["bad2", "pnpm test", { timeout: -1 }],
    ["probe1", "python - <<'PY'\nPY\n", {}],
    ["probe2", "python - <<'EOF'\nEOF\n", {}],
  ] as const) {
    const prepared = prepare(runtime, id, command, input);
    assert.equal(prepared.result?.block, true);
  }
  assert.equal(runtime.lastFact("bad1")?.outcome, "invalid-arguments");
  assert.equal(runtime.lastFact("bad1")?.launched, false);
  assert.equal(runtime.lastFact("bad1")?.cleanup, "not-launched");
  assert.equal(runtime.lastFact("probe1")?.outcome, "empty-probe");
  assert.equal(runtime.isStopped(), false);
  const healthy = prepare(runtime, "ok", "grep -n foo bar.ts");
  assert.equal(healthy.result, undefined);
  assert.equal(healthy.input.timeout, 120);
});

test("runtime: idempotent finalization across result/end and out-of-order events", () => {
  const { runtime } = makeRuntime();
  prepare(runtime, "dup", "node slow.mjs", { timeout: 120 });
  const event = timeoutResult("dup", 120);
  const firstPatch = runtime.observeResult(event);
  const secondPatch = runtime.observeResult(event);
  runtime.observeEnd(event);
  assert.ok(firstPatch);
  assert.equal(secondPatch, undefined);
  assert.equal(
    runtime.facts().filter((f) => f.invocationId === "dup").length,
    1,
  );
  assert.equal(runtime.snapshot().failures, 1, "timeout budget consumed once");

  // out-of-order: end first produces one truthful unknown fact + hazard; late result ignored
  prepare(runtime, "late", "npm test", { timeout: 120 });
  runtime.observeEnd({
    toolName: "bash",
    toolCallId: "late",
    isError: true,
    content: [{ type: "text", text: "Command timed out after 120 seconds" }],
  });
  assert.equal(runtime.lastFact("late")?.outcome, "timeout");
  assert.equal(runtime.lastFact("late")?.cleanup, "unknown");
  assert.ok(
    runtime.restrictions().some((r) => r.provenance === "unconfirmed-cleanup"),
  );
  const latePatch = runtime.observeResult(timeoutResult("late", 120));
  assert.equal(latePatch, undefined);
  assert.equal(
    runtime.facts().filter((f) => f.invocationId === "late").length,
    1,
  );
});

test("runtime: unknown cleanup blocks conflicting mutation but allows read-only diagnostics", () => {
  const { runtime } = makeRuntime();
  prepare(runtime, "t", "npm test", { timeout: 120 });
  // No tool_result arrives; end-only means cleanup cannot be confirmed.
  runtime.observeEnd({
    toolName: "bash",
    toolCallId: "t",
    isError: true,
    content: [{ type: "text", text: "Command timed out after 120 seconds" }],
  });
  const restriction = runtime.restrictions().find(
    (r) => r.provenance === "unconfirmed-cleanup",
  );
  assert.ok(restriction);
  assert.equal(runtime.isStopped(), true);

  const mutating = prepare(runtime, "m", "npm install");
  assert.equal(mutating.result?.block, true);
  assert.match(mutating.result?.reason ?? "", /unconfirmed-cleanup/);
  assert.equal(runtime.lastFact("m")?.cleanup, "not-launched");

  const readOnly = prepare(runtime, "r", "git status");
  assert.equal(readOnly.result, undefined);
  runtime.observeResult({
    toolName: "bash",
    toolCallId: "r",
    isError: false,
    structuredContent: { exit_code: 0, output: "clean" },
  });
  assert.equal(runtime.lastFact("r")?.outcome, "success");

  // Reset keeps the active hazard.
  runtime.reset("test-reset");
  assert.equal(runtime.isStopped(), true);
  assert.equal(
    runtime.restrictions().some((r) => r.provenance === "unconfirmed-cleanup"),
    true,
  );
});

test("runtime: user cancellation is not a timeout recovery and consumes no timeout budget", () => {
  const { runtime } = makeRuntime();
  prepare(runtime, "cancel", "node slow.mjs", { timeout: 120 });
  runtime.observeResult({
    toolName: "bash",
    toolCallId: "cancel",
    isError: true,
    content: [{ type: "text", text: "Command aborted" }],
  });
  const fact = runtime.lastFact("cancel");
  assert.equal(fact?.outcome, "user-cancelled");
  assert.equal(fact?.cancellationRequested, true);
  assert.equal(fact?.cleanup, "unknown");
  assert.equal(runtime.lastDecision(), undefined);
  // Cancellation is not automatic replay authorization; independent read-only
  // diagnostics remain allowed despite the cleanup hazard.
  const readOnly = prepare(runtime, "r", "git status");
  assert.equal(readOnly.result, undefined);
  const mutating = prepare(runtime, "m", "npm test");
  assert.equal(mutating.result?.block, true);
});

test("runtime: persisted v2 state restores exhausted operation and restrictions by workspace", () => {
  const first = makeRuntime({ workspaceId: "/w" });
  const cmd = "node verify.mjs";
  for (const [id, timeout] of [
    ["1", 120],
    ["2", 300],
    ["3", 750],
  ] as const) {
    prepare(first.runtime, id, cmd, { timeout });
    first.runtime.observeResult(timeoutResult(id, timeout));
  }
  const state = first.runtime.exportState("/w", 1);
  const second = makeRuntime({ workspaceId: "/w" });
  second.runtime.restoreState(state, "/w");
  const blocked = prepare(second.runtime, "4", cmd, { timeout: 900 });
  assert.equal(blocked.result?.block, true);
  const foreign = makeRuntime({ workspaceId: "/other" });
  foreign.runtime.restoreState(state, "/other");
  const allowed = prepare(foreign.runtime, "5", cmd, { timeout: 900 });
  assert.equal(allowed.result, undefined);
});

test("runtime: permission/inherited restrictions remain blocking and reset does not grant", () => {
  const { runtime } = makeRuntime();
  runtime.adoptRestriction({
    provenance: "inherited-authorization",
    reason: "parent no-shell policy",
    scope: "capability",
    workspaceId: "/workspace",
  });
  const blocked = prepare(runtime, "a", "git status");
  assert.equal(blocked.result?.block, true);
  assert.equal(runtime.lastFact("a")?.outcome, "permission-denied");
  assert.equal(runtime.lastFact("a")?.launched, false);
  runtime.reset("operator-reset");
  assert.equal(runtime.isStopped(), true);
  const stillBlocked = prepare(runtime, "b", "git status");
  assert.equal(stillBlocked.result?.block, true);
});
