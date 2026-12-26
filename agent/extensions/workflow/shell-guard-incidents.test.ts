/**
 * Shell guard incident regressions (2026-12-26 recovery plan, step 1).
 *
 * Sanitized lifecycle fixtures from the three recorded sessions:
 *
 *  A. pi-desktop 01a2ac40 records 832-844: the second poll
 *     `sleep 110 && grep … | tail` hit its 125s deadline region, ended with
 *     `Command aborted` at 64,998 ms, result + end, no structured exit.
 *     That single cancellation created workspace restriction `r1`, which
 *     then survived reset, compaction, and a fresh-runtime snapshot restore,
 *     and refused every later build/version probe (13 cleanup refusals).
 *  B. 01a2a746 lines 214-233: a foreground test retry aborted after
 *     46.041s of 300s; the restriction persisted in the snapshot.
 *  C. 01a2a901 lines 2259-2269: a foreground Playwright call aborted after
 *     66.423s of 600s; 39 cleanup refusals recorded, including refusals
 *     after restore events.
 *
 * Each "baseline" test documents the CURRENT (defective) behavior first, per
 * the plan's delivery order. The [DESIRED] comment states the target from the
 * plan; the assertion is flipped when the corresponding step lands.
 *
 * Host-free: no Pi runtime, provider, process spawn or network.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createShellGuardRuntime,
  type ShellGuardRuntime,
  type ShellGuardRuntimeDeps,
  type ShellGuardResultEvent,
} from "./shell-guard-runtime.ts";
import {
  DEFAULT_SHELL_LIMITS,
  shellOperationKey,
  type ShellExecutionFact,
} from "./shell-guard.ts";

// ── Sanitized fixtures ─────────────────────────────────────────────────

/** Incident A: the second poll. Compound + pipeline; conservatively mutating. */
export const POLL_COMMAND =
  "sleep 110 && grep -E \"DONE|exit=\" build/test-output.log | tail -n 40";

/** Incident B: foreground test retry (300s requested, aborted at 46.041s). */
export const TEST_COMMAND = "npm test";

/** Incident C: foreground E2E (600s requested, aborted at 66.423s). */
export const E2E_COMMAND = "npx playwright test --reporter=line";

const WORKSPACE = "C:/fixtures/incident-workspace";

interface Harness {
  runtime: ShellGuardRuntime;
  clock: { now: number };
  notices: { message: string; level?: string }[];
  audit: Record<string, unknown>[];
  prepare(
    toolCallId: string,
    command: string,
    timeout?: number,
  ): { block?: true; reason?: string } | undefined;
  result(event: Partial<ShellGuardResultEvent> & { toolCallId: string }): unknown;
  end(event: Partial<ShellGuardResultEvent> & { toolCallId: string }): void;
}

function harness(
  overrides: { now?: () => number } & Record<string, unknown> = {},
): Harness {
  const clock = { now: 1_766_716_800_000 }; // fixed epoch; fake time for waits
  const notices: { message: string; level?: string }[] = [];
  const audit: Record<string, unknown>[] = [];
  const deps: ShellGuardRuntimeDeps = {
    limits: () => DEFAULT_SHELL_LIMITS,
    workspaceId: () => WORKSPACE,
    now: overrides.now ?? (() => clock.now),
    notify: (message, level) => notices.push({ message, level }),
    record: (data) => audit.push(data),
  };
  Object.assign(deps, overrides);
  const runtime = createShellGuardRuntime(deps);
  return {
    runtime,
    clock,
    notices,
    audit,
    prepare(toolCallId, command, timeout) {
      const input: Record<string, unknown> = { command };
      if (timeout !== undefined) input.timeout = timeout;
      return runtime.prepare(
        { toolName: "bash", toolCallId, input },
        { workspaceId: WORKSPACE },
      ) as { block?: true; reason?: string } | undefined;
    },
    result(event) {
      return runtime.observeResult({
        toolName: "bash",
        ...event,
      } as ShellGuardResultEvent);
    },
    end(event) {
      runtime.observeEnd({ toolName: "bash", ...event } as ShellGuardResultEvent);
    },
  };
}

/** The exact incident A cancellation event shape: text + flag, no exit. */
function abortedPollResult(overrides: Record<string, unknown> = {}) {
  return {
    toolCallId: "call_poll_aborted",
    input: { command: POLL_COMMAND, timeout: 125 },
    isError: true,
    aborted: true,
    durationMs: 64_998,
    content: [{ type: "text", text: "Command aborted" }],
    ...overrides,
  };
}

function preparePoll(h: Harness): void {
  const block = h.prepare("call_poll_aborted", POLL_COMMAND, 125);
  assert.equal(block, undefined, "the poll runs with its explicit deadline");
}

// ── Incident A: one cancellation creates the durable hazard ────────────

test("baseline A1: cancelled poll yields user-cancelled with unknown cleanup and hazard r1", () => {
  const h = harness();
  preparePoll(h);
  h.result(abortedPollResult());
  h.end({ ...abortedPollResult() }); // record 837: result + end, no structured exit

  const fact = h.runtime.lastFact("call_poll_aborted") as ShellExecutionFact;
  assert.equal(fact.outcome, "user-cancelled");
  assert.equal(fact.cleanup, "unknown");
  assert.equal(fact.partialEffects, "unknown");
  assert.equal(fact.cancellationRequested, true);
  // [STEP 2] the abort event attests the request but NOT its origin.
  assert.equal(fact.cancellationSource, "unknown");
  assert.equal(fact.effectRisk, "possible", "the compound poll is conservatively mutating");

  const restrictions = h.runtime.restrictions();
  assert.equal(restrictions.length, 1);
  assert.equal(restrictions[0]!.provenance, "unconfirmed-cleanup");
  assert.equal(restrictions[0]!.scope, "workspace");
  assert.equal(restrictions[0]!.id, "r1");
  // [STEP 3] the hazard is bound to its originating invocation, execution,
  // workspace and family, so teardown proof can retire exactly it.
  assert.equal(restrictions[0]!.invocationId, "call_poll_aborted");
  assert.equal(restrictions[0]!.origin, "observed");
  assert.ok(restrictions[0]!.workspaceId);
  assert.equal(restrictions[0]!.shellFamily, "bash");

  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0]!.message, /cleanup could not be confirmed/);
});

test("baseline A2: hazard r1 survives reset (defect: nothing can retire it)", () => {
  const h = harness();
  preparePoll(h);
  h.result(abortedPollResult());
  const before = h.runtime.restrictions().length;
  assert.equal(before, 1);

  h.runtime.reset("command-reset");
  // [BASELINE] reset retains the hazard (correct for hazards) — but the old
  // build offers NO reconcile path, so this is permanent for the session.
  // [DESIRED step 5] `/shell-guard reconcile <id>` retires it on evidence.
  assert.equal(h.runtime.restrictions().length, 1);
  assert.equal(h.runtime.isStopped(), true);
});

test("baseline A3: r1 resurrects through snapshot restore and refuses build probes", () => {
  const h = harness();
  preparePoll(h);
  h.result(abortedPollResult());
  const snapshot = h.runtime.exportState(WORKSPACE, h.clock.now);

  // Fresh runtime + restored snapshot == the incident's post-restore state.
  const fresh = harness();
  fresh.runtime.restoreState(snapshot, WORKSPACE);
  assert.equal(fresh.runtime.restrictions().length, 1);

  // Safe reads pass.
  assert.equal(fresh.prepare("r_ok", "tail -n 20 build/test-output.log"), undefined);
  assert.equal(fresh.prepare("r_echo", "echo done"), undefined);
  // Build/version/compound probes were the 13 recorded refusals.
  for (const [id, command] of [
    ["p_build", "npm run build"],
    ["p_version", "npm --version"],
    ["p_test", TEST_COMMAND],
    ["p_compound", "cd build && ls -la"],
  ] as const) {
    const block = fresh.prepare(id, command);
    assert.equal(block?.block, true, `${command} is refused while r1 is open`);
    // [FIXED step 2] a restriction refusal is recorded as a pre-launch guard
    // refusal; it no longer impersonates a broken executor.
    const fact = fresh.runtime.lastFact(id) as ShellExecutionFact;
    assert.equal(fact.outcome, "guard-refused");
    assert.equal(fact.launched, false);
    assert.equal(fact.evidenceSource, "host");
    assert.match(String(block?.reason), /unconfirmed-cleanup/);
  }
});

test("step 3 fix: two concurrent cancellations yield TWO independently resolvable hazards", () => {
  const h = harness();
  // Two independent calls cancelled near-simultaneously.
  assert.equal(h.prepare("c1", TEST_COMMAND, 300), undefined);
  assert.equal(h.prepare("c2", E2E_COMMAND, 600), undefined);
  h.result({
    toolCallId: "c1",
    input: { command: TEST_COMMAND },
    isError: true,
    aborted: true,
    durationMs: 46_041,
    content: [{ type: "text", text: "Command aborted" }],
  });
  h.result({
    toolCallId: "c2",
    input: { command: E2E_COMMAND },
    isError: true,
    aborted: true,
    durationMs: 66_423,
    content: [{ type: "text", text: "Command aborted" }],
  });
  const facts = h.runtime.facts();
  assert.equal(facts.length, 2);
  // [FIXED step 3] one hazard per invocation, distinct ids, distinct
  // invocation bindings; ONE actionable notice.
  const hazards = h.runtime.restrictions();
  assert.equal(hazards.length, 2);
  assert.notEqual(hazards[0]!.id, hazards[1]!.id);
  assert.deepEqual(
    new Set(hazards.map((r) => r.invocationId)),
    new Set(["c1", "c2"]),
  );
  assert.equal(h.notices.length, 1, "notifications dedupe separately");

  // Proving ONE teardown retires ONLY that invocation's hazard.
  const retired = h.runtime.recordCleanupConfirmed({
    invocationId: "c1",
    evidence: "host lifecycle API: owned tree for c1 exited",
    supervisorRef: "sup-c1",
  });
  assert.equal(retired.status, "retired");
  assert.equal(h.runtime.restrictions().length, 1);
  // The other invocation still conflicts — still refused.
  assert.equal(h.prepare("later", "npm run build")?.block, true);

  // Proving the second teardown fully clears the workspace.
  const retired2 = h.runtime.recordCleanupConfirmed({
    invocationId: "c2",
    evidence: "host lifecycle API: owned tree for c2 exited",
    supervisorRef: "sup-c2",
  });
  assert.equal(retired2.status, "retired");
  assert.equal(h.runtime.restrictions().length, 0);
  assert.equal(h.prepare("later2", "npm run build"), undefined);

  // The cancelled facts were never rewritten.
  assert.equal(h.runtime.lastFact("c1")?.outcome, "user-cancelled");
  assert.equal(h.runtime.lastFact("c2")?.outcome, "user-cancelled");
});

test("step 3: cleanup hazards match across tool families in the same workspace", () => {
  const h = harness();
  preparePoll(h);
  h.result(abortedPollResult());
  // A bash-family hazard must not admit a PowerShell writer in the same tree.
  const psBlock = h.runtime.prepare({
    toolName: "powershell",
    toolCallId: "ps-1",
    input: { command: "npm test", timeout: 120 },
  });
  assert.equal((psBlock as { block?: boolean })?.block, true);
  // Independent PowerShell READS stay open.
  const psRead = h.runtime.prepare({
    toolName: "powershell",
    toolCallId: "ps-2",
    input: { command: "ls build", timeout: 30 },
  });
  assert.equal(psRead, undefined);
});

test("step 3: a child never resolves its parent's inherited restriction", () => {
  const h = harness();
  h.runtime.adoptRestriction({
    provenance: "unconfirmed-cleanup",
    reason: "inherited from the parent execution's cleanup hazard",
    scope: "workspace",
    workspaceId: WORKSPACE,
    origin: "inherited",
    at: h.clock.now,
  });
  assert.equal(h.runtime.resolveRestriction("r1", "child says it looks fine"), false);
  // Machine proof for a specific invocation also cannot clear an inherited
  // aggregate: it has no invocation binding of ours to match.
  const r = h.runtime.recordCleanupConfirmed({
    invocationId: "c-x",
    evidence: "child teardown proof",
  });
  assert.equal(r.status, "not-found");
  assert.equal(h.runtime.restrictions().length, 1);
});

test("step 3 fix: restored ids never collide and resolution is exact", () => {
  const h = harness();
  preparePoll(h);
  h.result(abortedPollResult());
  const snapshot = h.runtime.exportState(WORKSPACE, h.clock.now);

  const fresh = harness();
  fresh.runtime.restoreState(snapshot, WORKSPACE);
  const added = fresh.runtime.addRestriction({
    provenance: "executor-health",
    reason: "shell executor unavailable",
    scope: "workspace",
    workspaceId: WORKSPACE,
  });
  // [FIXED steps 3/4] the restored record keeps its durable id; the new
  // hazard gets a UNIQUE id; resolution by id is unambiguous.
  assert.equal(added.id, "r2");
  assert.equal(
    fresh.runtime.restrictions().filter((r) => r.id === "r2").length,
    1,
  );
  assert.equal(fresh.runtime.resolveRestriction("r2", "operator evidence"), true);
  // The restored cleanup hazard survives resolving the unrelated record.
  const survivor = fresh.runtime.restrictions();
  assert.equal(survivor.length, 1);
  assert.equal(survivor[0]!.provenance, "unconfirmed-cleanup");
  assert.equal(survivor[0]!.id, "r1");
  assert.equal(survivor[0]!.invocationId, "call_poll_aborted");
  assert.equal(survivor[0]!.origin, "restored");
  // Replaying the same snapshot is idempotent (exact-id dedup).
  fresh.runtime.restoreState(snapshot, WORKSPACE);
  assert.equal(fresh.runtime.restrictions().length, 1);
  // Machine proof for the restored bound invocation retires exactly it.
  const retired = fresh.runtime.recordCleanupConfirmed({
    invocationId: "call_poll_aborted",
    evidence: "supervisor: owned tree observed empty",
  });
  assert.equal(retired.status, "retired");
  assert.equal(fresh.runtime.restrictions().length, 0);
});

test("step 2 fix: successful output text `Command aborted` stays a success", () => {
  const h = harness();
  // A grep whose OUTPUT merely contains the word (not an error result).
  assert.equal(h.prepare("ok1", "grep -c aborted build/test-output.log"), undefined);
  h.result({
    toolCallId: "ok1",
    input: { command: "grep -c aborted build/test-output.log" },
    isError: false,
    content: [{ type: "text", text: "1\nCommand aborted" }],
  });
  // [FIXED step 2] text fallbacks apply only to error results; a passing
  // command whose output contains host-like text is no longer flipped to
  // user-cancelled, and no hazard is manufactured.
  const fact = h.runtime.lastFact("ok1") as ShellExecutionFact;
  assert.equal(fact.outcome, "success");
  assert.equal(fact.cancellationRequested, false);
  assert.equal(h.runtime.restrictions().length, 0);
});

test("step 2 fix: program stderr mentioning ENOENT is an ordinary failure, not executor health", () => {
  const h = harness();
  assert.equal(h.prepare("p1", "node missing-script.mjs"), undefined);
  h.result({
    toolCallId: "p1",
    input: { command: "node missing-script.mjs" },
    isError: true,
    content: [
      { type: "text", text: "Error: ENOENT: no such file or directory, open 'x.ts'" },
    ],
  });
  // [FIXED step 2] application-level ENOENT inside program output is an
  // unobservable program failure; only executor-attested availability text
  // ("No bash shell found", `spawn … ENOENT`) escalates to executor health.
  // No workspace restriction is manufactured from program text.
  const fact = h.runtime.lastFact("p1") as ShellExecutionFact;
  assert.equal(fact.outcome, "unknown");
  assert.equal(h.runtime.restrictions().length, 0);
  // The genuine executor path still escalates:
  assert.equal(h.prepare("p2", "echo x"), undefined);
  h.result({
    toolCallId: "p2",
    input: { command: "echo x" },
    isError: true,
    content: [{ type: "text", text: "No bash shell found" }],
  });
  assert.equal(h.runtime.lastFact("p2")?.outcome, "executor-unavailable");
  assert.equal(h.runtime.restrictions()[0]?.provenance, "executor-health");
});

// ── Incidents B and C: mid-row foreground cancellations ────────────────

test("baseline BC1: foreground test/E2E cancellation persists through snapshot like the sessions", () => {
  for (const [command, timeout, durationMs] of [
    [TEST_COMMAND, 300, 46_041],
    [E2E_COMMAND, 600, 66_423],
  ] as const) {
    const h = harness();
    assert.equal(h.prepare("x1", command, timeout), undefined);
    h.result({
      toolCallId: "x1",
      input: { command, timeout },
      isError: true,
      aborted: true,
      durationMs,
      content: [{ type: "text", text: "Command aborted" }],
    });
    const state = h.runtime.exportState(WORKSPACE, h.clock.now);
    assert.equal(state.restrictions.length, 1);

    const after = harness();
    after.runtime.restoreState(state, WORKSPACE);
    // Restore events at 3344/3493 of session C did not re-admit anything.
    assert.equal(after.prepare("again", command, timeout)?.block, true);
    const again = after.runtime.lastFact("again") as ShellExecutionFact;
    assert.equal(again.launched, false, "a refusal never launches");
    // The cancelled operation itself must never look like a pass.
    const cancelled = h.runtime.lastFact("x1") as ShellExecutionFact;
    assert.notEqual(cancelled.outcome, "success");
    assert.equal(cancelled.outcome, "user-cancelled");
  }
});

test("invariant: a cancellation consumes zero timeout-recovery budget", () => {
  const h = harness();
  assert.equal(h.prepare("k1", TEST_COMMAND, 300), undefined);
  h.result({
    toolCallId: "k1",
    input: { command: TEST_COMMAND },
    isError: true,
    aborted: true,
    durationMs: 46_041,
    content: [{ type: "text", text: "Command aborted" }],
  });
  // Cancellation is not a timeout failure: the operation stays unexhausted
  // and two bounded timeout suggestions are still fully available.
  const key = h.runtime
    .snapshot()
    .exhaustedOperations.join(",");
  assert.equal(key, "");
  assert.equal(h.runtime.lastDecision(), undefined);
});

test("invariant: structured exit beats printed abort/timeout text", () => {
  const h = harness();
  assert.equal(h.prepare("s1", TEST_COMMAND), undefined);
  h.result({
    toolCallId: "s1",
    input: { command: TEST_COMMAND },
    isError: true,
    durationMs: 1000,
    structuredContent: { exit_code: 1 },
    content: [{ type: "text", text: "Command aborted\nCommand exited with code 1" }],
  });
  const fact = h.runtime.lastFact("s1") as ShellExecutionFact;
  assert.equal(fact.outcome, "non-zero-exit");
  assert.equal(fact.exitCode, 1);
  assert.equal(h.runtime.restrictions().length, 0);
});

test("invariant: read-only diagnostics stay open next to an open hazard", () => {
  const h = harness();
  preparePoll(h);
  h.result(abortedPollResult());
  assert.equal(h.runtime.restrictions().length, 1);
  assert.equal(h.prepare("d1", "tail -n 10 build/test-output.log"), undefined);
  assert.equal(h.prepare("d2", "grep DONE build/test-output.log"), undefined);
  assert.equal(h.prepare("d3", "git status"), undefined);
  // [DESIRED step 3] keep these open after the per-invocation rework.
});

test("step 7: a late native settlement proves cleanup and retires the hazard once, without touching the fact", () => {
  const h = harness();
  // End-only first: the incident's split where the result was never seen —
  // finalize once with unknown cleanup, hazard open.
  assert.equal(h.prepare("split-1", TEST_COMMAND, 300), undefined);
  h.end({ toolCallId: "split-1" });
  assert.equal(h.runtime.restrictions().length, 1);
  const factAfterEnd = h.runtime.lastFact("split-1") as ShellExecutionFact;
  assert.equal(factAfterEnd.outcome, "unknown");
  assert.equal(factAfterEnd.cleanup, "unknown");
  // Conflicting work stays blocked until proof arrives.
  assert.equal(h.prepare("blocked-1", "npm run build")?.block, true);
  // The executor NOW settles with an authoritative structured exit: trusted
  // cleanup evidence for exactly this invocation.
  h.result({
    toolCallId: "split-1",
    input: { command: TEST_COMMAND },
    structuredContent: { exit_code: 1 },
    isError: true,
    content: [{ type: "text", text: "late settle" }],
  });
  // Hazard retired…
  assert.equal(h.runtime.restrictions().length, 0);
  assert.equal(h.prepare("admit-1", "npm run build"), undefined);
  // …the original fact is NOT rewritten and NO second fact exists.
  const fact = h.runtime.lastFact("split-1") as ShellExecutionFact;
  assert.equal(fact.outcome, "unknown", "the original outcome stands");
  assert.equal(
    h.runtime.facts().filter((f) => f.invocationId === "split-1").length,
    1,
    "late proof never mints a second fact",
  );
});

test("step 7: a late CANCELLATION text is never cleanup proof", () => {
  const h = harness();
  assert.equal(h.prepare("late-2", E2E_COMMAND, 600), undefined);
  h.end({ toolCallId: "late-2" });
  assert.equal(h.runtime.restrictions().length, 1);
  h.result({
    toolCallId: "late-2",
    input: { command: E2E_COMMAND },
    isError: true,
    aborted: true,
    content: [{ type: "text", text: "Command aborted" }],
  });
  // No structured exit = no proof; the hazard stays enforced.
  assert.equal(h.runtime.restrictions().length, 1);
});

// ── Step 8: detached verification wrappers refused BEFORE launch ───────

function armedPlanRefusal(input: {
  command: string;
  toolName: string;
}): { reason: string } | undefined {
  // The same high-confidence shape the extension installs while a plan with
  // declared checks is armed: a background launcher around a check command.
  const command = String(input.command ?? "");
  const structural = command
    .replace(/"[^"\n]*"|'[^'\n]*'/g, '""')
    .replace(/\n/g, " ");
  const launcher =
    /(^|[\s;&|(])(?:nohup|setsid|disown)\b/i.test(structural) ||
    /(?:^|[^&>])&\s*(?:$|[;)])/.test(structural) ||
    /(?:^|[^&>])&\s*(?:sleep|wait|tail|grep|cat|ping)\b/i.test(structural);
  const checkLike = /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b|\bnode\s+--test\b/i.test(
    command,
  );
  return launcher && checkLike
    ? {
        reason:
          "detached verification wrapper refused before launch — run the exact check in the foreground with a finite timeout",
      }
    : undefined;
}

const CLEAN_RESULT = {
  isError: false,
  content: [{ type: "text", text: "ok" }],
  structuredContent: { exit_code: 0 },
  durationMs: 42_000,
};

test("8A: a nohup/background check is refused before anything starts", () => {
  const h = harness({ refuseCall: armedPlanRefusal });
  const block = h.prepare(
    "call_nohup_a",
    "nohup npm test > shell-guard-incident.log 2>&1 &",
  );
  assert.ok(block?.block);
  assert.match(block.reason!, /before launch|foreground/);
  assert.ok(
    h.audit.some((e) => e.kind === "invocation-refused"),
    "refusal is audited before launch",
  );
  assert.equal(
    h.audit.filter((e) => e.kind === "launch" || e.kind === "invocation-start")
      .length,
    0,
    "nothing launched",
  );
  // The exact foreground command is untouched by the policy.
  assert.equal(h.prepare("call_fg_test", TEST_COMMAND, 300), undefined);
  // Repeated evasion attempts keep refusing (bounded retry policy applies).
  const again = h.prepare(
    "call_nohup_b",
    "nohup npm test > shell-guard-incident.log 2>&1 &",
  );
  assert.ok(again?.block);
  h.result({
    toolCallId: "call_fg_test",
    input: { command: TEST_COMMAND, timeout: 300 },
    ...CLEAN_RESULT,
  });
  h.end({
    toolCallId: "call_fg_test",
    input: { command: TEST_COMMAND, timeout: 300 },
    ...CLEAN_RESULT,
  });
  const fact = h.runtime.lastFact("call_fg_test") as ShellExecutionFact;
  assert.equal(fact.outcome, "success");
});

test("8B: quoted ampersands and redirects are not job control", () => {
  const h = harness({ refuseCall: armedPlanRefusal });
  assert.equal(
    h.prepare("call_q1", 'npm test && echo "Tom & Jerry pass"'),
    undefined,
  );
  assert.equal(
    h.prepare("call_q2", "npm test 2>&1 | tail -n 20"),
    undefined,
  );
  for (const id of ["call_q1", "call_q2"]) {
    h.result({
      toolCallId: id,
      input: { command: TEST_COMMAND },
      ...CLEAN_RESULT,
    });
    h.end({ toolCallId: id, input: { command: TEST_COMMAND }, ...CLEAN_RESULT });
  }
});
