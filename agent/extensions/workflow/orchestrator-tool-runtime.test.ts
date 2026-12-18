/**
 * Parent tool adapter tests.
 *
 * These pin the thin layer between the seven descriptors and the extension
 * services: input normalization, the stored-instruction retry, the bounded
 * continue admission, the acceptance request shape and the eligibility
 * refusals. No SDK or terminal is involved.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  TOOL_ADAPTER_SCHEMA_VERSION,
  createParentToolRuntime,
  retiredRequiredGitRefusal,
  type ParentToolPorts,
} from "./orchestrator-tool-runtime.ts";
import {
  createOrchestratorRun,
  recordDispatch,
  type OrchestratorRun,
} from "./orchestrator-run.ts";

function boundRun(): OrchestratorRun {
  const created = createOrchestratorRun({
    title: "tools",
    steps: ["first", "second"],
    now: 1,
  });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "Do the first thing, then report.",
  });
  void dispatched;
  return created;
}

function harness(overrides: Partial<ParentToolPorts> = {}) {
  const calls: Record<string, unknown> = {};
  const run = boundRun();
  const ports: ParentToolPorts = {
    run: () => run,
    statusText: () => "run idle",
    dispatch: async (input) => {
      calls.dispatch = input;
      return { ok: true, text: `dispatched ${input.rowRef ?? "?"}`, details: {} };
    },
    start: async (input) => {
      calls.start = input;
      return { ok: true, text: "started", details: { rows: input.steps?.length ?? 0 } };
    },
    ...overrides,
  };
  return { runtime: createParentToolRuntime(ports), calls, run };
}

test("the adapter schema version tracks the changed surface", () => {
  assert.equal(TOOL_ADAPTER_SCHEMA_VERSION, 8);
});

test("start forwards the step union and workspace declarations", async () => {
  const { runtime, calls } = harness();
  const result = await runtime.call("orchestrator_start", {
    title: "Two repos",
    planPath: ".pi/plans/x.md",
    steps: ["Root step", { text: "Other step", workspace: "B" }, "  "],
    workspaces: [{ id: "B", path: "C:/repo/other" }, { path: "./" }, { path: " " }],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.start, {
    title: "Two repos",
    planPath: ".pi/plans/x.md",
    steps: ["Root step", { text: "Other step", workspace: "B" }],
    workspaces: [{ id: "B", path: "C:/repo/other" }, { path: "./" }],
  });
});

test("start is refused when starting is unavailable", async () => {
  const { runtime, calls } = harness({ startEligible: () => "enter Orchestrator mode first" });
  const result = await runtime.call("orchestrator_start", { steps: ["one"] });
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.text, /enter Orchestrator mode first/);
  assert.equal(calls.start, undefined);
});

test("status reads the run record text and needs no child", async () => {
  const { runtime } = harness({ statusText: () => "run idle · 0/2 rows done" });
  const result = await runtime.call("orchestrator_status", {});
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.match(result.text, /0\/2 rows done/);
  assert.deepEqual(result.details, {});
});

test("status is refused when this session may not orchestrate", async () => {
  const { runtime } = harness({ eligible: () => "Orchestration tools are available in Orchestrator mode only." });
  const result = await runtime.call("orchestrator_status", {});
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.text, /Orchestrator mode only/);
});

test("status detail validates selectors and forwards only the requested page", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const { runtime } = harness({
    statusDetail: (input) => {
      seen.push({ ...input });
      return {
        ok: true,
        text: `detail row ${input.rowRef} attempt ${input.attemptId ?? "latest"} page ${input.page ?? 1}/${input.pageSize ?? 20}`,
        details: { rowRef: input.rowRef },
      };
    },
  });
  const detail = await runtime.call("orchestrator_status", {
    rowRef: " 2 ",
    attemptId: " attempt-1 ",
    page: 2,
    pageSize: 5,
  });
  assert.equal(detail.ok, true);
  if (detail.ok) {
    assert.match(detail.text, /detail row 2 attempt attempt-1 page 2\/5/);
    assert.deepEqual(detail.details, { rowRef: "2" });
  }
  assert.deepEqual(seen, [
    { rowRef: "2", attemptId: "attempt-1", page: 2, pageSize: 5 },
  ]);
});

test("status detail refuses a missing rowRef, bad bounds and an unbound detail port", async () => {
  const bound = harness({
    statusDetail: () => ({ ok: true, text: "never", details: {} }),
  });
  const noRow = await bound.runtime.call("orchestrator_status", { page: 1 });
  assert.equal(noRow.ok, false);
  if (!noRow.ok) assert.match(noRow.text, /needs an explicit `rowRef`/);

  for (const params of [
    { rowRef: "1", page: 0 },
    { rowRef: "1", page: 1.5 },
    { rowRef: "1", pageSize: 0 },
    { rowRef: "1", pageSize: 51 },
  ]) {
    const refused = await bound.runtime.call("orchestrator_status", params);
    assert.equal(refused.ok, false, JSON.stringify(params));
    if (!refused.ok) assert.match(refused.text, /nothing was selected/);
  }

  const unbound = harness();
  const unavailable = await unbound.runtime.call("orchestrator_status", {
    rowRef: "1",
  });
  assert.equal(unavailable.ok, false);
  if (!unavailable.ok) {
    assert.equal(unavailable.code, "unavailable");
    assert.match(unavailable.text, /detail is not bound/);
  }
});

test("dispatch requires instructions and forwards them with the row", async () => {
  const { runtime, calls } = harness();
  const missing = await runtime.call("orchestrator_dispatch", {});
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "invalid");

  const result = await runtime.call("orchestrator_dispatch", {
    rowRef: "2",
    instructions: "Implement row two.",
    cwd: "B",
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.dispatch, {
    rowRef: "2",
    instructions: "Implement row two.",
    cwd: "B",
  });
});

test("retry re-dispatches the current row with its stored instruction", async () => {
  const run = recordDispatch(boundRun(), {
    rowRef: "1",
    instruction: "Stored instruction for row one.",
  });
  const { runtime, calls } = harness({ run: () => run });
  const result = await runtime.call("orchestrator_retry", {});
  assert.equal(result.ok, true);
  assert.deepEqual(calls.dispatch, {
    rowRef: "1",
    instructions: "Stored instruction for row one.",
    fresh: true,
  });
});

test("retry of a named row falls back to the row text when no instruction is stored", async () => {
  const { runtime, calls } = harness();
  const result = await runtime.call("orchestrator_retry", { rowRef: "2" });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.dispatch, { rowRef: "2", instructions: "second", fresh: true });
});

test("retry accepts the legacy task-<ref> form and an explicit instruction", async () => {
  const { runtime, calls } = harness();
  const result = await runtime.call("orchestrator_retry", {
    taskId: "task-2",
    instructions: "Amended instruction.",
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.dispatch, {
    rowRef: "2",
    instructions: "Amended instruction.",
    fresh: true,
  });
});

test("abort requires a reason, forwards it and accepts the truthful idle result", async () => {
  const calls: Array<{ reason: string }> = [];
  const { runtime } = harness({
    abort: async (input) => {
      calls.push(input);
      return { ok: true as const, text: `aborted: ${input.reason}` };
    },
  });

  const missing = await runtime.call("orchestrator_abort", {});
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "invalid");
  assert.equal(calls.length, 0, "a missing reason never reaches the child");

  const result = await runtime.call("orchestrator_abort", {
    reason: "  the child is stuck in a retry loop  ",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.match(result.text, /the child is stuck in a retry loop/);
  assert.deepEqual(calls, [{ reason: "the child is stuck in a retry loop" }]);
});

test("abort without a bound dispatcher is a clean refusal", async () => {
  const { runtime } = harness();
  const result = await runtime.call("orchestrator_abort", { reason: "stuck" });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "unavailable");
    assert.match(result.text, /nothing was stopped/);
  }
});

test("retry forwards an amended instruction so the parent can loop back", async () => {
  const run = recordDispatch(boundRun(), {
    rowRef: "1",
    instruction: "Stored instruction for row one.",
  });
  const { runtime, calls } = harness({ run: () => run });
  const result = await runtime.call("orchestrator_retry", {
    rowRef: "1",
    instructions: "The test at src/a.test.ts still fails; fix it and rerun.",
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.dispatch, {
    rowRef: "1",
    instructions: "The test at src/a.test.ts still fails; fix it and rerun.",
    fresh: true,
  });
});

test("registration exposes exactly the seven descriptors", () => {
  const { runtime } = harness();
  const registered: string[] = [];
  const outcome = runtime.register({
    registerTool: (definition) => {
      registered.push(definition.name);
      assert.equal(definition.parameters.type, "object");
    },
  });
  assert.deepEqual(registered, [
    "orchestrator_start",
    "orchestrator_dispatch",
    "orchestrator_continue",
    "orchestrator_status",
    "orchestrator_retry",
    "orchestrator_abort",
    "orchestrator_accept",
    "orchestrator_release",
    "orchestrator_skip",
    "orchestrator_hold",
    "orchestrator_resume_row",
    "orchestrator_recover",
  ]);
  assert.deepEqual(outcome.registered, registered);
  assert.equal(outcome.refused, null);
});

test("accept forwards the exact identity/revision/evidence request", async () => {
  const calls: unknown[] = [];
  const { runtime } = harness({
    accept: async (input) => {
      calls.push(input);
      return {
        ok: true as const,
        text: "accepted",
        details: { rowRevision: 5, attemptId: input.expectedAttemptId },
      };
    },
  });
  const result = await runtime.call("orchestrator_accept", {
    rowRef: "1",
    expectedRunId: "run-1",
    expectedAttemptId: "a1",
    expectedRevision: 4,
    evidenceSummary: "read the report and its evidence",
    overrideReason: "  ",
    // A model-supplied flag must never reach the gate as authorization.
    authorized: true,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    {
      rowRef: "1",
      expectedRunId: "run-1",
      expectedAttemptId: "a1",
      expectedRevision: 4,
      evidenceSummary: "read the report and its evidence",
    },
  ]);
});

test("skip forwards a bounded undone disposition and validates identity", async () => {
  const calls: unknown[] = [];
  const { runtime } = harness({
    skip: async (input) => {
      calls.push(input);
      return { ok: true as const, text: "recorded", details: { kind: input.kind } };
    },
  });
  const result = await runtime.call("orchestrator_skip", {
    rowRef: " 2 ",
    expectedRunId: " run-1 ",
    expectedAttemptId: " a2 ",
    expectedRevision: 7,
    kind: "policy_undone",
    reason: "  commitPolicy: never blocked the required commit  ",
    remainingChecks: [" commit ", "", 3],
    authorized: true,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    {
      rowRef: "2",
      expectedRunId: "run-1",
      expectedAttemptId: "a2",
      expectedRevision: 7,
      kind: "policy_undone",
      reason: "commitPolicy: never blocked the required commit",
      remainingChecks: ["commit"],
    },
  ]);
});

test("skip refuses an invalid kind, revision or reason before the port runs", async () => {
  let called = 0;
  const { runtime } = harness({
    skip: async () => {
      called += 1;
      return { ok: true as const, text: "recorded", details: {} };
    },
  });
  for (const params of [
    { rowRef: "1", expectedRunId: "run-1", expectedAttemptId: "a1", expectedRevision: 1, kind: "accepted", reason: "x" },
    { rowRef: "1", expectedRunId: "run-1", expectedAttemptId: "a1", expectedRevision: -1, kind: "unresolved", reason: "x" },
    { rowRef: "1", expectedRunId: "run-1", expectedAttemptId: "a1", expectedRevision: 1, kind: "unresolved", reason: "   " },
  ]) {
    const result = await runtime.call("orchestrator_skip", params);
    assert.equal(result.ok, false);
  }
  assert.equal(called, 0);
});

test("accept accepts expectedAttemptId:null for the legacy path", async () => {
  const calls: unknown[] = [];
  const { runtime } = harness({
    accept: async (input) => {
      calls.push(input);
      return { ok: true as const, text: "accepted", details: {} };
    },
  });
  const result = await runtime.call("orchestrator_accept", {
    rowRef: "1",
    expectedRunId: "run-1",
    expectedAttemptId: null,
    expectedRevision: 0,
    evidenceSummary: "migrated legacy row",
    overrideReason: "user authorized",
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    {
      rowRef: "1",
      expectedRunId: "run-1",
      expectedAttemptId: null,
      expectedRevision: 0,
      evidenceSummary: "migrated legacy row",
      overrideReason: "user authorized",
    },
  ]);
});

test("accept refuses an incomplete identity/revision request before any port", async () => {
  let called = 0;
  const { runtime } = harness({
    accept: async () => {
      called += 1;
      return { ok: true as const, text: "accepted", details: {} };
    },
  });
  const base = {
    rowRef: "1",
    expectedRunId: "run-1",
    expectedAttemptId: "a1",
    expectedRevision: 4,
    evidenceSummary: "reviewed",
  };
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ ...base, rowRef: "" }, "rowRef"],
    [{ ...base, expectedRunId: "  " }, "expectedRunId"],
    [{ ...base, expectedAttemptId: undefined }, "expectedAttemptId"],
    [{ ...base, expectedRevision: 1.5 }, "expectedRevision"],
    [{ ...base, expectedRevision: -1 }, "expectedRevision"],
    [{ ...base, expectedRevision: "4" }, "expectedRevision"],
    [{ ...base, evidenceSummary: "   " }, "evidenceSummary"],
  ];
  for (const [params, label] of cases) {
    const result = await runtime.call("orchestrator_accept", params);
    assert.equal(result.ok, false, label);
    if (!result.ok) assert.equal(result.code, "invalid", label);
  }
  assert.equal(called, 0);
});

test("accept without a bound gate is a clean refusal", async () => {
  const { runtime } = harness();
  const result = await runtime.call("orchestrator_accept", {
    rowRef: "1",
    expectedRunId: "run-1",
    expectedAttemptId: "a1",
    expectedRevision: 1,
    evidenceSummary: "reviewed",
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "unavailable");
    assert.match(result.text, /nothing was accepted/);
  }
});

test("continue forwards the bounded repair to the continuation admission", async () => {
  const calls: Array<{ rowRef?: string; repair?: string }> = [];
  const { runtime } = harness({
    continueWork: async (input) => {
      calls.push(input);
      return { ok: true, text: "continued the warm child", details: { attemptId: "a2" } };
    },
  });
  const result = await runtime.call("orchestrator_continue", {
    rowRef: " 1 ",
    repair: "  rerun the failing check  ",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.tool, "orchestrator_continue");
  assert.match(result.text, /continued the warm child/);
  assert.deepEqual(calls, [{ rowRef: "1", repair: "rerun the failing check" }]);
});

test("continue refuses an oversized repair before the admission port", async () => {
  let called = 0;
  const { runtime } = harness({
    continueWork: async () => {
      called += 1;
      return { ok: true, text: "unexpected", details: {} };
    },
  });
  const result = await runtime.call("orchestrator_continue", {
    repair: "r".repeat(4_001),
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "invalid");
    assert.match(result.text, /bounded to 4000/);
  }
  assert.equal(called, 0, "nothing reached the controller");
});

test("continue without a bound admission is a clean refusal", async () => {
  const { runtime } = harness();
  const result = await runtime.call("orchestrator_continue", { repair: "x" });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "unavailable");
    assert.match(result.text, /retained child was left untouched/);
  }
});

// ── Advisory size, shared cap and the acceptance decode boundary ──────

test("a long instruction only warns: the adapter forwards the advisory diagnostic", async () => {
  const long = `BEGIN\n${"i".repeat(8_100)}\nEND`;
  const { runtime, calls } = harness({
    dispatch: async (input) => {
      calls.dispatch = input;
      return {
        ok: true as const,
        text: "Dispatched row 1/1 as a fresh child.",
        details: {
          attemptId: "a1",
          instructionChars: String(input.instructions).length,
          kickoffChars: 8_250,
          instructionWarning:
            "Instruction length 8110 exceeds advisory threshold 8000; delivery is decided by the full 12000-character kickoff budget.",
        },
      };
    },
  });
  const result = await runtime.call("orchestrator_dispatch", {
    rowRef: "1",
    instructions: long,
  });
  assert.equal(result.ok, true, "an above-threshold instruction is delivered, not refused");
  if (!result.ok) return;
  const details = result.details as {
    instructionWarning?: string;
    instructionChars?: number;
    kickoffChars?: number;
  };
  assert.match(
    String(details.instructionWarning),
    /advisory threshold 8000; delivery is decided by the full 12000-character kickoff budget/,
  );
  assert.equal(details.instructionChars, long.length);
  // The warning is advice, never a silent slice: the full text reached the port.
  assert.equal((calls.dispatch as { instructions: string }).instructions, long);
});

test("tool and operator routes share the cap: no adapter counts or invents a refusal", async () => {
  const capText =
    "Row 1 has used 5 of 5 work rounds (dispatch, retry, continue). Nothing was started.";
  const refusals: string[] = [];
  const { runtime } = harness({
    dispatch: async () => {
      return { ok: false as const, code: "attempt_cap", text: capText };
    },
    continueWork: async () => {
      return { ok: false as const, code: "attempt_cap", text: capText };
    },
  });
  for (const [tool, params] of [
    ["orchestrator_dispatch", { instructions: "again" }],
    ["orchestrator_retry", { rowRef: "1" }],
    ["orchestrator_continue", { repair: "again" }],
  ] as const) {
    const result = await runtime.call(tool, params);
    assert.equal(result.ok, false, tool);
    if (result.ok) continue;
    assert.equal(result.code, "attempt_cap", tool);
    assert.equal(result.text, capText, tool);
    refusals.push(tool);
  }
  assert.deepEqual(refusals, [
    "orchestrator_dispatch",
    "orchestrator_retry",
    "orchestrator_continue",
  ]);
});

test("start decodes acceptance criteria with the real check parser", async () => {
  const { runtime, calls } = harness();
  const accepted = await runtime.call("orchestrator_start", {
    steps: [
      {
        text: "Row with machine-checkable acceptance",
        acceptance: [
          "a plain string criterion stays NOT EVALUATED",
          { id: "t", text: "tests pass", check: { kind: "command", match: "npm test", exitCode: 0 } },
          { text: "file exists", check: { kind: "path", path: "src/a.ts" } },
          { text: "coverage checked", check: { kind: "coverage" } },
          { text: "  " },
        ],
      },
    ],
  });
  assert.equal(accepted.ok, true);
  assert.deepEqual(calls.start, {
    steps: [
      {
        text: "Row with machine-checkable acceptance",
        acceptance: [
          "a plain string criterion stays NOT EVALUATED",
          {
            id: "t",
            text: "tests pass",
            check: { kind: "command", match: "npm test", exitCode: 0 },
          },
          { text: "file exists", check: { kind: "path", path: "src/a.ts" } },
          { text: "coverage checked", check: { kind: "coverage" } },
        ],
      },
    ],
  });
});

test("a malformed acceptance check is refused before start, never dropped or cast", async () => {
  let called = 0;
  const { runtime } = harness({
    start: async () => {
      called += 1;
      return { ok: true as const, text: "started", details: {} };
    },
  });
  const cases: Array<[unknown, RegExp]> = [
    [{ kind: "command" }, /non-empty `match`/],
    [{ kind: "command", match: "npm test", exitCode: 700 }, /integer 0\.\.255/],
    [{ kind: "path" }, /non-empty `path`/],
    [{ kind: "wat" }, /must be "command", "path" or "coverage"/],
    ["not an object", /must be an object/],
  ];
  for (const [check, pattern] of cases) {
    const result = await runtime.call("orchestrator_start", {
      steps: [{ text: "row", acceptance: [{ text: "criterion", check }] }],
    });
    assert.equal(result.ok, false, JSON.stringify(check));
    if (result.ok) continue;
    assert.equal(result.code, "invalid", JSON.stringify(check));
    assert.match(result.text, pattern, JSON.stringify(check));
    assert.match(result.text, /invalid acceptance criterion/);
  }
  assert.equal(called, 0, "no run was mutated by a malformed criterion");
});

test("normalizeToolAcceptance narrows to typed criteria and refuses a bad check", async () => {
  const { normalizeToolAcceptance } = await import("./orchestrator-tool-runtime.ts");
  assert.deepEqual(
    normalizeToolAcceptance([
      "  plain  ",
      { id: " a ", text: " checked ", check: { kind: "coverage" } },
    ]),
    ["plain", { id: "a", text: "checked", check: { kind: "coverage" } }],
  );
  assert.equal(normalizeToolAcceptance("nope"), undefined);
  assert.equal(normalizeToolAcceptance([]), undefined);
  assert.throws(
    () => normalizeToolAcceptance([{ text: "bad", check: { kind: "command" } }]),
    /non-empty `match`/,
  );
});

test("orchestrator_release validates identity and forwards it exactly", async () => {
  const calls: unknown[] = [];
  const { runtime } = harness({
    release: async (input) => {
      calls.push(input);
      return { ok: true, text: "released", details: { released: true } };
    },
  });

  const invalid = await runtime.call("orchestrator_release", {
    rowRef: "1",
    expectedRunId: "run-1-tools",
    expectedRevision: 0,
  });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, "invalid");
  assert.equal(calls.length, 0, "invalid input never reaches the port");

  const stale = await runtime.call("orchestrator_release", {
    rowRef: "1",
    expectedRunId: "run-other",
    expectedAttemptId: null,
    expectedRevision: 0,
  });
  assert.equal(stale.ok, true, "the port decides run identity");

  const ok = await runtime.call("orchestrator_release", {
    rowRef: "1",
    expectedRunId: "run-1-tools",
    expectedAttemptId: "attempt-1",
    expectedRevision: 2,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(calls.at(-1), {
    rowRef: "1",
    expectedRunId: "run-1-tools",
    expectedAttemptId: "attempt-1",
    expectedRevision: 2,
  });
});

test("retired requiredGit is rejected before a run is bound", () => {
  assert.match(
    String(retiredRequiredGitRefusal([{ text: "merge", requiredGit: { branch: "main" } }])),
    /retired/i,
  );
  // Even a malformed value is refused instead of being silently dropped.
  assert.match(
    String(retiredRequiredGitRefusal([{ text: "merge", requiredGit: null }])),
    /retired/i,
  );
  assert.equal(retiredRequiredGitRefusal([{ text: "ordinary" }, "plain"]), undefined);
});

test("R04: the three audit start proposals cannot drop required machine proof", async () => {
  let startCalls = 0;
  const { runtime } = harness({
    start: async () => {
      startCalls += 1;
      return { ok: true as const, text: "started", details: {} };
    },
  });
  const stepWith = (check: unknown) => [
    {
      text: "Implement the feature",
      acceptance: [
        {
          id: "tests",
          text: "the suite passes",
          ...(check === undefined ? {} : { check }),
        },
      ],
    },
  ];
  // 1) a flag/output token supplied as the program is refused with guidance.
  const first = await runtime.call("orchestrator_start", {
    steps: stepWith({ kind: "command", match: "--bundle", exitCode: 0 }),
  });
  assert.equal(first.ok, false);
  if (!first.ok) {
    assert.equal(first.code, "invalid");
    assert.match(first.text, /runnable program|explicit argv/);
  }
  // 2) an undocumented `command` property alongside a matcher is refused.
  const second = await runtime.call("orchestrator_start", {
    steps: stepWith({
      kind: "command",
      command: "node --test",
      match: "--bundle",
      exitCode: 0,
    }),
  });
  assert.equal(second.ok, false);
  if (!second.ok) {
    assert.equal(second.code, "invalid");
    assert.match(second.text, /unsupported field/i);
  }
  // 3) the same criterion with its check removed is refused, not admitted.
  const third = await runtime.call("orchestrator_start", {
    steps: stepWith(undefined),
  });
  assert.equal(third.ok, false);
  if (!third.ok) {
    assert.equal(third.code, "obligation_dropped");
    assert.match(third.text, /required machine check/i);
  }
  assert.equal(startCalls, 0);
  // A valid equivalent argv correction admits exactly once.
  const corrected = await runtime.call("orchestrator_start", {
    steps: stepWith({
      kind: "command",
      argv: ["node", "--test", "tests/example.test.ts"],
      exitCode: 0,
    }),
  });
  assert.equal(corrected.ok, true);
  assert.equal(startCalls, 1);
});

test("R04: ordinary review-only criteria remain valid", async () => {
  let startCalls = 0;
  const { runtime } = harness({
    start: async () => {
      startCalls += 1;
      return { ok: true as const, text: "started", details: {} };
    },
  });
  const result = await runtime.call("orchestrator_start", {
    steps: [
      {
        text: "Document the decision",
        acceptance: [{ id: "review", text: "the rationale is recorded" }],
      },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(startCalls, 1);
});

test("R04: conflicting/empty/unsupported check shapes are refused", async () => {
  const { runtime } = harness();
  const bad: Array<[unknown, RegExp]> = [
    [
      { kind: "command", match: "npm test", argv: ["npm", "test"], exitCode: 0 },
      /ONE representation/,
    ],
    [{ kind: "command", argv: ["node", " "], exitCode: 0 }, /empty or whitespace/],
    [{ kind: "command", argv: [], exitCode: 0 }, /non-empty array/],
    [
      { kind: "command", argv: ["node", "x"], exitCode: 0, output: "OK" },
      /unsupported field/i,
    ],
  ];
  for (const [check, pattern] of bad) {
    const result = await runtime.call("orchestrator_start", {
      steps: [{ text: "row", acceptance: [{ text: "criterion", check }] }],
    });
    assert.equal(result.ok, false, JSON.stringify(check));
    if (!result.ok) assert.match(result.text, pattern);
  }
});
