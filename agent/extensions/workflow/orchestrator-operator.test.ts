/**
 * Operator dispatcher tests (schema-driven `/orchestrator` verbs).
 *
 * The operator parses once with `parseOrchestratorInvocation` and dispatches:
 * help/mode-entry → start → view → no-run guard → verb switch. It never
 * journals an event, compiles a plan or dispatches by itself: retry/resume and
 * start/abort delegate to injected ports.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_SAY_CHARS,
  parseOrchestratorInvocation,
} from "./orchestrator-command.ts";
import {
  OPERATOR_SCHEMA_VERSION,
  createOperatorRuntime,
  orchestratorInputDecision,
  type OperatorRuntimePorts,
  type OperatorTodoRow,
} from "./orchestrator-operator.ts";
import {
  beginStop,
  createOrchestratorRun,
  recordDispatch,
  recordReport,
  setRowHold,
  setRunPhase,
  type OrchestratorRun,
} from "./orchestrator-run.ts";

const TODO_ROWS: OperatorTodoRow[] = [
  { ref: "1", text: "First row", completed: true },
  { ref: "2", text: "Second row", completed: false },
];

function boundRun(): OrchestratorRun {
  const created = createOrchestratorRun({
    title: "Operator demo",
    planPath: ".pi/plans/x.md",
    steps: ["First row", "Second row"],
    workspaces: [
      { id: "W", root: "C:/repo/main", kind: "git", displayPath: ".", primary: true },
      { id: "B", root: "C:/repo/other", kind: "git", displayPath: "C:/repo/other", primary: false },
    ],
    now: 1,
  });
  const dispatched = recordDispatch(created, {
    rowRef: "2",
    instruction: "Do row two.",
  });
  return recordReport(dispatched, { rowRef: "2", report: "Blocked on a missing token." });
}

function harness(overrides: Partial<OperatorRuntimePorts> = {}) {
  const calls: string[] = [];
  const ports: OperatorRuntimePorts = {
    run: () => boundRun(),
    mode: () => "orchestrator",
    todos: () => TODO_ROWS,
    child: () => ({
      phase: "running",
      ref: "2",
      total: 2,
      todos: [],
    }),
    pauseChild: async () => {
      calls.push("pauseChild");
      return true;
    },
    resumeChild: async () => {
      calls.push("resumeChild");
      return true;
    },
    pauseRun: async (input) => {
      calls.push(`pauseRun:${input?.source ?? ""}`);
      return { ok: true, text: "Run paused at the parent." };
    },
    resumeRun: async (input) => {
      calls.push(`resumeRun:${input?.source ?? ""}`);
      return { ok: true, text: "Resumed at the parent." };
    },
    say: async (text) => {
      calls.push(`say:${text}`);
      return { ok: true, text: "Submitted to parent conversation." };
    },
    start: async (path) => {
      calls.push(`start:${path}`);
      return { ok: true, text: `Plan ${path || "(bare)"} recorded.` };
    },
    abort: async (reason) => {
      calls.push(`abort:${reason}`);
      return { ok: true, text: "Child aborted. The row is retryable.", aborted: true };
    },
    stopChild: async () => {
      calls.push("stopChild");
    },
    deliver: async (text) => {
      calls.push(`deliver:${text}`);
      return { ok: true };
    },
    view: () => "auto",
    setView: (view) => calls.push(`view:${view}`),
    setPhase: (phase) => calls.push(`phase:${phase}`),
    retry: async (rowRef) => {
      calls.push(`retry:${rowRef ?? "?"}`);
      return { ok: true, text: "child started" };
    },
    ...overrides,
  };
  return { operator: createOperatorRuntime(ports), calls };
}

test("the operator schema version tracks the schema-driven grammar", () => {
  assert.equal(OPERATOR_SCHEMA_VERSION, 7);
});

test("parse: bare is mode entry, extras and unknown verbs are errors", () => {
  assert.deepEqual(parseOrchestratorInvocation(""), { kind: "mode-entry" });
  const extra = parseOrchestratorInvocation("status now");
  assert.equal(extra.kind, "error");
  const unknown = parseOrchestratorInvocation("nonsense");
  assert.equal(unknown.kind, "error");
  assert.match(unknown.kind === "error" ? unknown.text : "", /Unknown Orchestrator verb "nonsense"/);
});

test("cancel is an unknown verb that points at stop, with no aliases", async () => {
  assert.equal(parseOrchestratorInvocation("cancel").kind, "error");
  const cancelled = parseOrchestratorInvocation("cancel");
  assert.match(cancelled.kind === "error" ? cancelled.text : "", /cancel/);
  assert.match(cancelled.kind === "error" ? cancelled.text : "", /stop/);

  const { operator, calls } = harness();
  const result = await operator.run("cancel");
  assert.equal(result.ok, false);
  assert.match(result.text, /is now "?stop"?|use "?stop"?/i);
  assert.deepEqual(calls, [], "cancel must not stop the run");
});

test("bare invocation and help return the verb table without effects", async () => {
  const { operator, calls } = harness();
  const bare = await operator.run("");
  assert.equal(bare.ok, true);
  const help = await operator.run("help");
  assert.equal(help.ok, true);
  assert.deepEqual(calls, []);
  for (const verb of ["start", "status", "inspect", "pause", "resume", "abort", "retry", "stop", "say", "view", "help"]) {
    assert.match(help.text, new RegExp(`/orchestrator ${verb}\\b`));
  }
  assert.doesNotMatch(help.text, /orchestrator-pause|orchestrator-resume|orchestrator-abort|orchestrator-view/);
  assert.doesNotMatch(help.text, /Aliases:/);
  assert.match(help.text, /`cancel` was removed: use `stop`/);
});

test("status reports the run record, per-row rounds and the unreviewed report", async () => {
  const { operator } = harness();
  const result = await operator.run("status");
  assert.equal(result.ok, true);
  assert.match(result.text, /run-.*· idle/);
  assert.match(result.text, /plan \.pi\/plans\/x\.md/);
  assert.match(result.text, /1\/2 rows done · next 2/);
  assert.match(result.text, /W=C:\/repo\/main \(primary\)/);
  assert.match(result.text, /report \(row 2\):/);
  assert.match(result.text, /Blocked on a missing token\./);
  assert.match(result.text, /rounds: 1\/5 used; fresh 1/);
  assert.match(result.text, /next action: review row 2's recorded report/);
  // A recorded, unreviewed report is never replaced by "next row" copy.
  assert.doesNotMatch(result.text, /next row: 2/);
  assert.doesNotMatch(result.text, /accepted/i);
});

test("status does not dispatch a next row over a report when currentRef is stale", async () => {
  const created = createOrchestratorRun({
    title: "Stale currentRef",
    steps: ["First row", "Second row"],
    now: 1,
  });
  const first = recordDispatch(created, {
    rowRef: "1",
    instruction: "Do row one.",
    now: 2,
  });
  const second = recordDispatch(first, {
    rowRef: "2",
    instruction: "Do row two.",
    now: 3,
  });
  const reported = recordReport(second, {
    rowRef: "2",
    report: "Row two needs review.",
    now: 4,
  });
  // currentRef still names row 1, but row 2 owns the unreviewed report.
  const stale = { ...reported, currentRef: "1" };
  const { operator } = harness({
    run: () => stale,
    child: () => undefined,
    todos: () => [
      { ref: "1", text: "First row", completed: false },
      { ref: "2", text: "Second row", completed: false },
    ],
  });
  const result = await operator.run("status");
  assert.equal(result.ok, true);
  assert.match(result.text, /unreviewed report: row 2/);
  assert.match(result.text, /next action: review row 2's recorded report/);
  assert.doesNotMatch(result.text, /next row: 1/);
});

test("status without a run still succeeds and explains how to bind one", async () => {
  const { operator } = harness({ run: () => undefined });
  const result = await operator.run("status");
  assert.equal(result.ok, true);
  assert.match(result.text, /No Orchestrator run is bound yet/);
  assert.match(result.text, /Nothing was launched\./);
  assert.match(result.text, /\/orchestrator start <path>/);
});

test("a run-required verb without a run fails with the same guidance", async () => {
  const { operator, calls } = harness({ run: () => undefined });
  const result = await operator.run("pause");
  assert.equal(result.ok, false);
  assert.match(result.text, /No Orchestrator run is bound yet/);
  assert.deepEqual(calls, [], "no effect runs without a bound run");
});

test("start calls the start port with the parsed path, and bare start with empty", async () => {
  const { operator, calls } = harness({ run: () => undefined });
  const started = await operator.run("start .pi/plans/x.md");
  assert.equal(started.ok, true);
  assert.deepEqual(calls, ["start:.pi/plans/x.md"]);
  assert.match(started.text, /recorded/);

  const bare = harness({ run: () => undefined });
  assert.equal((await bare.operator.run("start")).ok, true);
  assert.deepEqual(bare.calls, ["start:"]);
});

test("start refuses an active run before touching the start port", async () => {
  const { operator, calls } = harness();
  const result = await operator.run("start");
  assert.equal(result.ok, false);
  assert.match(result.text, /A run is already bound/);
  assert.match(result.text, /\/orchestrator status/);
  assert.deepEqual(calls, []);
});

test("start refuses an active run with rows left to settle, even without a child", async () => {
  // Phase alone is not enough: the live TODO rows still have pending work, so
  // the record is active and the start port must never be reached.
  const { operator, calls } = harness({ child: () => undefined });
  const result = await operator.run("start .pi/plans/y.md");
  assert.equal(result.ok, false);
  assert.match(result.text, /A run is already bound/);
  assert.deepEqual(calls, []);

  const running = harness({ run: () => setRunPhase(boundRun(), "running") });
  assert.equal((await running.operator.run("start")).ok, false);
  assert.deepEqual(running.calls, []);
});

test("start replaces a terminal run when no child is live", async () => {
  for (const phase of ["completed", "cancelled"] as const) {
    const { operator, calls } = harness({
      run: () => setRunPhase(boundRun(), phase),
      child: () => undefined,
    });
    const result = await operator.run("start .pi/plans/next.md");
    assert.equal(result.ok, true, `${phase} must not block a replacement`);
    assert.deepEqual(calls, ["start:.pi/plans/next.md"]);
  }
});

test("start refuses a non-terminal run whose rows are only settled in the TODO list", async () => {
  const allSettled: OperatorTodoRow[] = [
    { ref: "1", text: "First row", completed: true, settled: true },
    { ref: "2", text: "Second row", completed: false, settled: true },
  ];
  const { operator, calls } = harness({
    todos: () => allSettled,
    child: () => undefined,
  });
  const result = await operator.run("start");
  assert.equal(result.ok, false, "TODO settlement is not row settlement");
  assert.deepEqual(calls, [], "no run is replaced while a row is still open");
});

test("start replaces a run whose rows are closed in the run record", async () => {
  const closed = boundRun();
  const accepted: OrchestratorRun = {
    ...closed,
    rows: closed.rows.map((row) => ({
      ...row,
      acceptance: { ...row.acceptance, status: "accepted" as const },
    })),
  };
  const { operator, calls } = harness({
    run: () => accepted,
    child: () => undefined,
  });
  const result = await operator.run("start");
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["start:"]);
});

test("start still refuses while a child is live, even for a terminal run", async () => {
  for (const phase of ["completed", "cancelled"] as const) {
    const { operator, calls } = harness({
      run: () => setRunPhase(boundRun(), phase),
    });
    const result = await operator.run("start");
    assert.equal(result.ok, false, `${phase} must not be replaced under a live child`);
    assert.match(result.text, /A run is already bound/);
    assert.deepEqual(calls, [], "no dispatch while the child owns the session");
  }

  const settling = harness({
    run: () => setRunPhase(boundRun(), "completed"),
    child: () => ({ phase: "settling", todos: [] }),
  });
  assert.equal((await settling.operator.run("start")).ok, false);
  assert.deepEqual(settling.calls, []);
});

test("start in another mode names /orchestrator instead of switching", async () => {
  const { operator, calls } = harness({
    mode: () => "build",
    run: () => undefined,
  });
  const result = await operator.run("start .pi/plans/x.md");
  assert.equal(result.ok, false);
  assert.match(result.text, /Orchestrator mode only/);
  assert.match(result.text, /\/orchestrator/);
  assert.deepEqual(calls, []);
});

test("a wired mode port refuses mode-required verbs outside Orchestrator mode", async () => {
  const { operator, calls } = harness({ mode: () => "plan" });
  const result = await operator.run("pause");
  assert.equal(result.ok, false);
  assert.match(result.text, /Orchestrator mode only/);
  assert.deepEqual(calls, []);

  // status/inspect/view need no mode.
  assert.equal((await operator.run("status")).ok, true);
  assert.equal((await operator.run("view")).ok, true);
  assert.equal((await operator.run("inspect 2")).ok, true);
});

test("pause delegates to the parent run operation", async () => {
  const { operator, calls } = harness();
  const result = await operator.run("pause");
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["pauseRun:operator_pause"]);
});

test("pause can still pause parent work without a live child", async () => {
  const idle = harness({ child: () => undefined });
  const result = await idle.operator.run("pause");
  assert.equal(result.ok, true);
  assert.deepEqual(idle.calls, ["pauseRun:operator_pause"]);
});

test("pause refuses a terminal run through the parent operation", async () => {
  const done = harness({
    run: () => setRunPhase(boundRun(), "completed"),
    pauseRun: async () => ({
      ok: false,
      code: "terminal",
      text: "Run x is completed; a terminal run cannot be paused.",
    }),
  });
  assert.match((await done.operator.run("pause")).text, /cannot be paused/);
});

test("resume delegates once to the parent run operation", async () => {
  for (const child of [
    { phase: "paused", todos: [] },
    { phase: "reported", todos: [] },
    { phase: "running", todos: [] },
    { phase: "settling", todos: [] },
    undefined,
  ]) {
    const { operator, calls } = harness({ child: () => child });
    const result = await operator.run("resume");
    assert.equal(result.ok, true);
    assert.deepEqual(calls, ["resumeRun:operator_command"]);
    assert.match(result.text, /Resumed at the parent/);
  }
});

test("resume refusal from the parent operation keeps the pause and calls no child path", async () => {
  const { operator, calls } = harness({
    child: () => ({ phase: "settling", todos: [] }),
    continueChild: async () => {
      calls.push("continueChild");
      return { ok: true, text: "continued" };
    },
    retry: async () => {
      calls.push("retry");
      return { ok: true, text: "retried" };
    },
    resumeRun: async (input) => {
      calls.push(`resumeRun:${input?.source ?? ""}`);
      return { ok: false, code: "settling", text: "The pause has not settled; pause kept." };
    },
  });
  const result = await operator.run("resume");
  assert.equal(result.ok, false);
  assert.deepEqual(calls, ["resumeRun:operator_command"]);
  assert.match(result.text, /pause kept/);
});

test("abort delegates to the abort port and pauses only when it aborted", async () => {
  const aborted = harness();
  const result = await aborted.operator.run("abort");
  assert.equal(result.ok, true);
  assert.deepEqual(aborted.calls, ["abort:user abort", "phase:paused"]);
  assert.match(result.text, /retryable/);

  const noop = harness({
    abort: async () => {
      return { ok: true, text: "No live Build child to abort.", aborted: false };
    },
  });
  const noopResult = await noop.operator.run("abort");
  assert.equal(noopResult.ok, true);
  assert.deepEqual(noop.calls, [], "an idempotent no-op never records a phase");
  assert.match(noopResult.text, /No live Build child/);
});

test("abort without a child refuses and never calls the port", async () => {
  const { operator, calls } = harness({ child: () => undefined });
  const result = await operator.run("abort");
  assert.equal(result.ok, false);
  assert.equal(result.text, "No Orchestrator child is active.");
  assert.deepEqual(calls, []);
});

test("stop is the only cancel", async () => {
  const stopped = harness();
  assert.equal((await stopped.operator.run("stop")).ok, true);
  assert.deepEqual(stopped.calls, ["stopChild", "phase:cancelled"]);

  const cancelled = harness();
  assert.equal((await cancelled.operator.run("cancel")).ok, false);
  assert.deepEqual(cancelled.calls, []);
});

test("settled rows are never the next row or the retry target", async () => {
  const rows: OperatorTodoRow[] = [
    { ref: "1", text: "One", completed: true, settled: true },
    { ref: "2", text: "Two", completed: false, settled: true },
    { ref: "3", text: "Three", completed: false },
  ];
  const run = createOrchestratorRun({
    title: "Three rows",
    steps: ["One", "Two", "Three"],
    now: 2,
  });
  const { operator, calls } = harness({
    run: () => run,
    todos: () => rows,
    child: () => undefined,
  });

  const status = await operator.run("status");
  assert.match(status.text, /2\/3 rows done/);
  assert.match(status.text, /next 3/);
  assert.doesNotMatch(status.text, /next 2/);

  // `currentRef` is unset, so retry/resume fall back to the same settled-aware
  // target instead of re-dispatching the cancelled row forever.
  assert.equal((await operator.run("retry")).ok, true);
  assert.deepEqual(calls, ["retry:3"]);
});

test("rows without `settled` still fall back to the legacy `completed` flag", async () => {
  const rows: OperatorTodoRow[] = [
    { ref: "1", text: "One", completed: true },
    { ref: "2", text: "Two", completed: false },
  ];
  const run = createOrchestratorRun({ title: "Legacy rows", steps: ["One", "Two"], now: 3 });
  const { operator } = harness({
    run: () => run,
    todos: () => rows,
    child: () => undefined,
  });
  const status = await operator.run("status");
  assert.match(status.text, /1\/2 rows done/);
  assert.match(status.text, /next 2/);
});

test("every row settled leaves no next row and no retry target", async () => {
  const rows: OperatorTodoRow[] = [
    { ref: "1", text: "One", completed: true, settled: true },
    { ref: "2", text: "Two", completed: false, settled: true },
  ];
  const run = createOrchestratorRun({ title: "Done rows", steps: ["One", "Two"], now: 4 });
  const { operator, calls } = harness({
    run: () => setRunPhase(run, "completed"),
    todos: () => rows,
    child: () => undefined,
  });
  const status = await operator.run("status");
  assert.match(status.text, /every row is settled/);
  assert.doesNotMatch(status.text, /next row:/);
  assert.match(status.text, /orchestrator_start replaces this run/);

  const retried = await operator.run("retry");
  assert.equal(retried.ok, false);
  assert.match(retried.text, /terminal run cannot be retried/);
  assert.match(retried.text, /orchestrator_start/);
  assert.deepEqual(calls, []);
});

test("a terminal run reports no next row even while rows are still pending", async () => {
  // `boundRun()` leaves row 2 undispatched, so the settled refs alone would
  // pick it as `next`. A sealed run must not advertise it: dispatch/retry both
  // refuse, and the only forward path is `orchestrator_start` with new rows.
  for (const phase of ["completed", "cancelled"] as const) {
    const { operator, calls } = harness({
      run: () => setRunPhase(boundRun(), phase),
      child: () => undefined,
    });
    const status = await operator.run("status");
    assert.equal(status.ok, true);
    assert.match(status.text, new RegExp(`· ${phase}`));
    assert.match(status.text, /1\/2 rows done/);
    assert.doesNotMatch(status.text, /next 2/);
    assert.doesNotMatch(status.text, /next row:/);
    assert.match(status.text, /no further dispatch/);
    assert.match(status.text, /orchestrator_start/);
    assert.match(status.text, /new work/);
    assert.deepEqual(calls, []);
  }
});

test("retry and resume refuse a terminal run with new-run guidance", async () => {
  for (const phase of ["completed", "cancelled"] as const) {
    for (const verb of ["retry", "resume"] as const) {
      const { operator, calls } = harness({
        run: () => setRunPhase(boundRun(), phase),
        child: () => undefined,
        todos: () => TODO_ROWS,
      });
      const result = await operator.run(verb);
      assert.equal(result.ok, false, `${verb} must refuse a ${phase} run`);
      assert.match(
        result.text,
        new RegExp(
          `terminal run cannot be ${verb === "resume" ? "resumed" : "retried"}`,
        ),
      );
      assert.match(result.text, new RegExp(phase));
      assert.match(result.text, /orchestrator_start/);
      assert.match(result.text, /new rows/);
      assert.deepEqual(calls, [], "the retry port is never reached");
    }
  }

  // Sealing wins over a stale warm-paused child: a terminal run never resumes.
  const warmButTerminal = harness({
    run: () => setRunPhase(boundRun(), "completed"),
    child: () => ({ phase: "paused", todos: [] }),
  });
  const resumed = await warmButTerminal.operator.run("resume");
  assert.equal(resumed.ok, false);
  assert.match(resumed.text, /terminal run cannot be resumed/);
  assert.deepEqual(warmButTerminal.calls, []);
});

test("retry re-dispatches the stored instruction for the current or named row", async () => {
  const { operator, calls } = harness();
  assert.equal((await operator.run("retry")).ok, true);
  assert.deepEqual(calls, ["retry:2"]);

  const named = harness();
  assert.equal((await named.operator.run("retry 1")).ok, true);
  assert.deepEqual(named.calls, ["retry:1"]);
});

test("say submits once to the parent conversation, never directly to a child", async () => {
  const delivered = harness();
  const result = await delivered.operator.run("say continue");
  assert.equal(result.ok, true);
  assert.match(result.text, /Submitted to parent conversation/);
  assert.deepEqual(delivered.calls, ["say:continue"]);

  const paused = harness({ child: () => ({ phase: "paused", todos: [] }) });
  const queuedResult = await paused.operator.run("say hold on");
  assert.equal(queuedResult.ok, true);
  assert.deepEqual(paused.calls, ["say:hold on"]);

  const none = harness({ child: () => undefined });
  assert.equal((await none.operator.run("say hi")).ok, true);
  assert.deepEqual(none.calls, ["say:hi"]);
});

test("over-length say fails and delivers nothing; the text is never sliced", async () => {
  const { operator, calls } = harness();
  const over = await operator.run(`say ${"x".repeat(MAX_SAY_CHARS + 1)}`);
  assert.equal(over.ok, false);
  assert.match(over.text, /limit is 2000/);
  assert.match(over.text, /Nothing was delivered/);
  assert.deepEqual(calls, [], "no delivery for an over-length message");

  const exact = harness();
  assert.equal((await exact.operator.run(`say ${"y".repeat(MAX_SAY_CHARS)}`)).ok, true);
  assert.equal(exact.calls.length, 1);
  assert.equal(exact.calls[0], `say:${"y".repeat(MAX_SAY_CHARS)}`);
});

test("inspect shows the row instruction, last report and root", async () => {
  const { operator } = harness();
  const result = await operator.run("inspect 2");
  assert.equal(result.ok, true);
  assert.match(result.text, /instruction: Do row two\./);
  assert.match(result.text, /last report: Blocked on a missing token\./);
  assert.match(result.text, /root: C:\/repo\/main/);
  assert.doesNotMatch(result.text, /checks:|repairs|files:/);
});

test("view stores and reports the composer view before the run guard", async () => {
  const { operator, calls } = harness({ run: () => undefined, child: () => undefined });
  const result = await operator.run("view child");
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["view:child"]);
  assert.match(result.text, /View: auto/);
  assert.match(result.text, /No child is active\./);

  const bad = harness();
  const refused = await bad.operator.run("view sideways");
  assert.equal(refused.ok, false);
  assert.match(refused.text, /Unknown view "sideways"/);
});

test("input routing: slash commands and empty text always pass", () => {
  for (const runPhase of ["running", "idle", "completed"] as const) {
    assert.deepEqual(
      orchestratorInputDecision("/status", { childPhase: "running", runPhase }),
      { action: "allow" },
    );
    assert.deepEqual(
      orchestratorInputDecision("/orchestrator status", { childPhase: undefined, runPhase }),
      { action: "allow" },
    );
  }
  assert.deepEqual(
    orchestratorInputDecision("   ", { childPhase: "running", runPhase: "running" }),
    { action: "allow" },
  );
});

test("input routing: EVERY ordinary prompt always reaches the parent for every child/run phase", () => {
  const childPhases = [
    "idle",
    "starting",
    "running",
    "paused",
    "settling",
    "reported",
    "disposed",
    undefined,
  ] as const;
  const runPhases = [
    "idle",
    "running",
    "paused",
    "interrupted",
    "stopping",
    "cancelled",
    "completed",
    "incomplete",
    undefined,
  ] as const;
  for (const childPhase of childPhases) {
    for (const runPhase of runPhases) {
      for (const text of [
        "pls check and revise todo list and continue where you left off",
        "What is happening?",
        "/orchestrator status",
        "",
        "   ",
      ]) {
        assert.deepEqual(
          orchestratorInputDecision(text, { childPhase, runPhase }),
          { action: "allow" },
          `${childPhase}/${runPhase}: ${text}`,
        );
      }
    }
  }
});

test("stop records the intent before teardown and refuses to claim an unproven stop", async () => {
  const calls: string[] = [];
  const { operator } = harness({
    beginStop: () => "stop-1",
    stopChild: async () => {
      calls.push("stopChild");
    },
    recheckStop: () => ({ cancelled: false, text: "the child is still running" }),
    setPhase: (phase) => calls.push(`phase:${phase}`),
  });
  const result = await operator.run("stop");
  assert.equal(result.ok, false);
  assert.deepEqual(calls, ["stopChild"], "no phase is relabelled without proof");
  assert.match(result.text, /NOT proven/);
});

test("stop seals the run only when the recheck proves the same intent", async () => {
  const calls: string[] = [];
  const intents: string[] = [];
  const { operator } = harness({
    beginStop: (source) => {
      intents.push(source);
      return "stop-2";
    },
    stopChild: async () => {
      calls.push("stopChild");
    },
    recheckStop: (intentId) => {
      calls.push(`recheck:${intentId}`);
      return { cancelled: true, text: "Stop proved (drained)." };
    },
    setPhase: (phase) => calls.push(`phase:${phase}`),
  });
  const result = await operator.run("stop");
  assert.equal(result.ok, true);
  assert.deepEqual(intents, ["operator_stop"]);
  assert.deepEqual(calls, ["stopChild", "recheck:stop-2"]);
  assert.ok(!calls.some((call) => call === "phase:cancelled"));
});

test("a second stop rechecks the persisted intent instead of relabelling", async () => {
  const run = beginStop(boundRun(), {
    intentId: "stop-bound",
    source: "operator_stop",
    now: 9,
  });
  const calls: string[] = [];
  const { operator } = harness({
    run: () => run,
    recheckStop: (intentId) => {
      calls.push(`recheck:${intentId}`);
      return { cancelled: false, text: "still reconciling" };
    },
  });
  const result = await operator.run("stop");
  assert.equal(result.ok, false);
  assert.deepEqual(calls, ["recheck:stop-bound"]);
});

test("resume never rechecks an unrelated hold or starts a child itself", async () => {
  const held = setRowHold(boundRun(), {
    rowRef: "1",
    cause: "custody",
    outstanding: ["parent_custody_release"],
    now: 3,
  });
  const calls: string[] = [];
  const { operator } = harness({
    run: () => held,
    resumeRow: async (input) => {
      calls.push(`resumeRow:${input.rowRef}`);
      return { ok: true, text: "Hold cleared." };
    },
    resumeRun: async (input) => {
      calls.push(`resumeRun:${input?.source ?? ""}`);
      return { ok: true, text: "Resumed at the parent." };
    },
    continueChild: async () => {
      calls.push("continueChild");
      return { ok: true, text: "continued" };
    },
    retry: async () => {
      calls.push("retry");
      return { ok: true, text: "retried" };
    },
  });
  const result = await operator.run("resume");
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["resumeRun:operator_command"], "resume delegates to the parent operation only");
});
