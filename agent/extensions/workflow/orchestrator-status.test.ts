/**
 * Orchestrator status/detail projection (read-only).
 *
 * These tests exercise the ACTUAL helpers `index.ts` wires into
 * `orchestrator_status`, not a parallel formatter:
 *
 *   - every next-action branch, including cap + reported, unknown migrated
 *     history, a stale `currentRef` with a report on another row, and an old
 *     report while a new round is running;
 *   - the copy guarantees: reported is warm (not Working/Verifying/released), a
 *     failed/aborted round cannot advertise a warm continue, acceptance is only
 *     suggested when the evidence actually evaluates, and cancellation is never
 *     rendered as success;
 *   - paged evidence retrieval with validated selectors and explicit page /
 *     retention counts, including failed, nonzero and unknown command outcomes;
 *   - delivery metadata that is genuinely absent stays "unavailable", not `0`;
 *   - read-only invariance: formatting changes neither the run snapshot nor the
 *     child's retention timestamps.
 *
 * The fixtures are in-memory; no SDK, filesystem or child session is involved.
 */

import assert from "node:assert/strict";
import test from "node:test";

import type { OrchestratorChildState } from "./orchestrator-child-controller.ts";
import type { OrchestratorAttemptEvidence } from "./orchestrator-evidence.ts";
import {
  beginStop,
  beginUserPause,
  createOrchestratorRun,
  latestAttempt,
  recordAbort,
  recordDispatch,
  recordFailure,
  recordReport,
  restoreOrchestratorRun,
  setRowDisposition,
  setRowHold,
  startAttempt,
  type OrchestratorRun,
  type OrchestratorRunStep,
} from "./orchestrator-run.ts";
import { selectOrchestratorRecovery } from "./orchestrator-recovery.ts";
import {
  formatOrchestratorStatus,
  formatOrchestratorStatusDetail,
  selectNextAction,
  type OrchestratorStatusInput,
} from "./orchestrator-status.ts";
import {
  MAX_REPORT_DELIVERY_CHARS,
  boundReportForDelivery,
} from "./orchestrator-report.ts";

const NOW = 10_000;

function acceptanceStep(text = "Row one"): OrchestratorRunStep {
  return {
    text,
    acceptance: [
      {
        id: "changed",
        text: "src/a.ts changed in this attempt",
        check: { kind: "path", path: "src/a.ts" },
      },
    ],
  };
}

function baseRun(steps: OrchestratorRunStep[] = [acceptanceStep()]): OrchestratorRun {
  return createOrchestratorRun({
    title: "Status demo",
    steps,
    now: 1_000,
  });
}

function command(
  id: string,
  commandText: string,
  status: "exit" | "not_run" | "unknown" | "cancelled",
  exitCode?: number,
): OrchestratorAttemptEvidence["commands"][number] {
  return {
    id,
    tool: "bash",
    command: commandText,
    commandTruncated: false,
    redacted: id === "secret",
    observedAt: NOW - 5_000,
    status,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(status === "exit" ? { durationMs: 1_200 } : {}),
    ...(status === "not_run"
      ? { detail: "Shell guard refused: network is disabled" }
      : {}),
  };
}

function evidence(
  changedPaths: string[] = ["src/a.ts"],
  commands: OrchestratorAttemptEvidence["commands"] = [
    command("ok", "npm test", "exit", 0),
  ],
): OrchestratorAttemptEvidence {
  return {
    capturedAt: NOW - 6_000,
    baseline: {
      kind: "git",
      root: "C:/repo",
      capturedAt: NOW - 6_000,
      head: "a".repeat(40),
      dirty: [{ path: "src/old.ts", code: " M", fingerprint: "sha:abc1234" }],
      dirtyTruncated: false,
      fingerprints: {
        total: 1,
        hashed: 1,
        missingState: 0,
        unreadable: 0,
        truncated: false,
      },
    },
    delta: {
      available: true,
      changedPaths,
      truncated: false,
      preExistingDirtyCount: 1,
      baselineHead: "a".repeat(40),
      head: "a".repeat(40),
      committedPaths: [],
      coverage: {
        complete: true,
        reasons: [],
        baselineDirty: 1,
        fingerprinted: 1,
        unreadable: 0,
        unchangedDirty: 0,
        sameStatusChanged: 0,
        restoredOrRemoved: 0,
        unattributed: 0,
        truncated: false,
      },
    },
    commands,
    mutations: [{ path: "src/a.ts", tool: "edit", observedAt: NOW - 4_000 }],
    skipped: [
      {
        check: "bash `npm run e2e`",
        reason: "Shell guard refused: network is disabled",
        policy: true,
      },
    ],
    notes: ["in-memory fixture"],
  };
}

function mixedEvidence(): OrchestratorAttemptEvidence {
  return {
    ...evidence(),
    commands: [
      command("ok", "npm test", "exit", 0),
      command("fail", "npm run lint", "exit", 2),
      command("skip", "npm run e2e", "not_run"),
      command("unknown", "node --check src/a.ts", "unknown"),
    ],
    skipped: [
      {
        check: "bash `npm run e2e`",
        reason: "Shell guard refused: network is disabled",
        policy: true,
      },
    ],
  };
}

function todoSummary() {
  return {
    total: 2,
    completed: 2,
    cancelled: 0,
    open: 0,
    cancelledItems: [],
    openItems: [],
  };
}

function acceptanceItems() {
  return [
    {
      id: "changed",
      text: "src/a.ts changed in this attempt",
      state: "pending" as const,
      check: { kind: "path" as const, path: "src/a.ts" },
    },
  ];
}

function runWithReport(
  options: {
    steps?: OrchestratorRunStep[];
    evidence?: OrchestratorAttemptEvidence;
    acceptance?: boolean;
  } = {},
): { run: OrchestratorRun; attemptId: string; rowRef: string } {
  const rowRef = "1";
  let run = recordDispatch(baseRun(options.steps), {
    rowRef,
    instruction: "Do the row.",
    now: 2_000,
  });
  const attemptId = latestAttempt(run.rows[0])!.attemptId;
  run = recordReport(run, {
    rowRef,
    report: "Status: settled\n\n## Child summary\nDone with the slice.",
    attemptId,
    evidence: options.evidence ?? evidence(),
    todos: todoSummary(),
    ...(options.acceptance === false
      ? {}
      : { acceptance: { items: acceptanceItems(), evidence: ["path src/a.ts"] } }),
    now: 3_000,
  });
  return { run, attemptId, rowRef };
}

function statusInput(
  run: OrchestratorRun,
  overrides: Partial<OrchestratorStatusInput> = {},
): OrchestratorStatusInput {
  return {
    run,
    maxAttemptsPerRow: 5,
    now: NOW,
    ...overrides,
  };
}

function reportedChild(
  attemptId: string,
  overrides: Partial<OrchestratorChildState> = {},
): OrchestratorChildState {
  return {
    phase: "reported",
    taskId: "row-1",
    attemptId,
    ref: "1",
    total: 1,
    reportedAt: 3_000,
    continueUntil: NOW + 900_000,
    todos: [],
    ...overrides,
  };
}

// ── Next-action precedence ───────────────────────────────────────────

test("live phases wait; a paused invocation is operator resume without a charge", () => {
  const { run, attemptId } = runWithReport();
  for (const phase of ["starting", "running", "settling"] as const) {
    const action = selectNextAction(
      statusInput(run, {
        child: {
          phase,
          ref: "1",
          taskId: "row-1",
          attemptId,
          total: 1,
          todos: [],
          ...(phase === "settling" ? { settlingAt: NOW - 2_000 } : {}),
        },
      }),
    );
    assert.equal(action.kind, "wait", phase);
    assert.doesNotMatch(action.text, /call orchestrator_dispatch/i, phase);
  }
  const paused = selectNextAction(
    statusInput(run, {
      child: {
        phase: "paused",
        ref: "1",
        taskId: "row-1",
        attemptId,
        total: 1,
        todos: [],
      },
    }),
  );
  assert.equal(paused.kind, "operator_resume");
  assert.match(paused.text, /no new work round or attempt charge/);
});

test("reported is labelled warm and offers continue before the checks are evaluated", () => {
  const { run, attemptId } = runWithReport({
    steps: [{ text: "Row one" }],
    acceptance: false,
  });
  const input = statusInput(run, { child: reportedChild(attemptId) });
  const text = formatOrchestratorStatus(input);
  assert.match(text, /Child: report ready \(warm, retained\)/);
  assert.match(text, new RegExp(`attempt ${attemptId}`));
  assert.match(text, /classification: parent review required/);
  assert.match(text, /same session retained for another 900s/);
  assert.doesNotMatch(text, /Working|Verifying|already disposed/i);
  assert.match(text, /report is recorded and its Build child is retained warm/);
  assert.match(text, /orchestrator_continue/);
  assert.match(text, /Every machine check is satisfied by this attempt's evidence/);

  const action = selectNextAction(input);
  assert.equal(action.kind, "accept");
  assert.match(action.text, /orchestrator_accept/);
});

test("reported + satisfied evidence suggests accept with copyable identity/revision", () => {
  const { run, attemptId, rowRef } = runWithReport();
  const action = selectNextAction(
    statusInput(run, { child: reportedChild(attemptId) }),
  );
  assert.equal(action.kind, "accept");
  const row = run.rows[0]!;
  assert.match(
    action.text,
    new RegExp(
      `expectedRunId ${run.runId}, expectedAttemptId ${attemptId}, expectedRevision ${row.revision} \\(the ROW revision, not the TODO-list revision\\)`,
    ),
  );
  assert.match(action.text, /never mark it done with workflow_todo/);
  assert.equal(row.ref, rowRef);
});

test("reported at the cap accepts eligible evidence instead of asking the user", () => {
  let run = baseRun();
  for (let round = 0; round < 5; round += 1) {
    run = startAttempt(run, {
      rowRef: "1",
      instruction: `round ${round}`,
      kind: "fresh",
      now: 2_000 + round,
    }).run;
  }
  const latest = latestAttempt(run.rows[0])!;
  run = recordReport(run, {
    rowRef: "1",
    report: "Status: settled",
    attemptId: latest.attemptId,
    evidence: evidence(),
    todos: todoSummary(),
    acceptance: { items: acceptanceItems(), evidence: ["path src/a.ts"] },
    now: 3_000,
  });
  const input = statusInput(run, {
    child: reportedChild(latestAttempt(run.rows[0])!.attemptId),
  });
  const text = formatOrchestratorStatus(input);
  assert.match(text, /5\/5 used/);
  const action = selectNextAction(input);
  assert.equal(action.kind, "accept");
  assert.match(action.text, /at its 5-round cap/);
  assert.match(action.text, /orchestrator_accept/);
  assert.doesNotMatch(action.text, /authorize re-scoping/);
});

test("migrated history stays UNKNOWN, never rendered as 0 used", () => {
  const legacy = restoreOrchestratorRun({
    schemaVersion: 1,
    runId: "run-legacy",
    title: "legacy",
    phase: "idle",
    rows: [{ ref: "1", text: "One", lastReport: "Status: recorded" }],
  });
  if (!legacy) throw new Error("legacy snapshot did not restore");
  const text = formatOrchestratorStatus(statusInput(legacy));
  assert.match(text, /history UNKNOWN/);
  assert.match(text, /effective cap 5/);
  assert.doesNotMatch(text, /0\/5 used/);
  const action = selectNextAction(statusInput(legacy));
  assert.equal(action.kind, "escalate");
  assert.match(action.text, /work-round history is UNKNOWN/);
});

test("a stale currentRef with a report elsewhere is a review point, never 'dispatch next'", () => {
  const steps = [acceptanceStep("First row"), { text: "Second row" }];
  let run = baseRun(steps);
  run = recordDispatch(run, { rowRef: "1", instruction: "Do row one.", now: 2_000 });
  const attemptId = latestAttempt(run.rows[0])!.attemptId;
  run = recordReport(run, {
    rowRef: "1",
    report: "Status: settled",
    attemptId,
    evidence: evidence(),
    todos: todoSummary(),
    acceptance: { items: acceptanceItems(), evidence: ["path src/a.ts"] },
    now: 3_000,
  });
  const stale = { ...run, currentRef: "2" };
  const action = selectNextAction(
    statusInput(stale, {
      todo: (ref) =>
        ref === "1" || ref === "2"
          ? { status: "pending", completed: false, cancelled: false }
          : undefined,
    }),
  );
  assert.notEqual(action.kind, "dispatch");
  assert.equal(action.kind, "accept");
  const text = formatOrchestratorStatus(
    statusInput(stale, {
      todo: (ref) =>
        ref === "1" || ref === "2"
          ? { status: "pending", completed: false, cancelled: false }
          : undefined,
    }),
  );
  assert.doesNotMatch(text, /Next: Dispatch row 2/);
});

test("an old report is not mistaken for the new running round", () => {
  const { run, attemptId } = runWithReport({ acceptance: false });
  const continued = startAttempt(run, {
    rowRef: "1",
    instruction: run.rows[0]!.instruction ?? "",
    kind: "continue",
    sessionId: "session-1",
    now: 4_000,
  }).run;
  const runningId = latestAttempt(continued.rows[0])!.attemptId;
  assert.notEqual(runningId, attemptId);
  const input = statusInput(continued, {
    child: {
      phase: "running",
      taskId: "row-1",
      attemptId: runningId,
      ref: "1",
      total: 1,
      todos: [],
      startedAt: 4_000,
    },
  });
  const text = formatOrchestratorStatus(input);
  assert.match(text, /report \(previous round, not the running attempt\)/);
  assert.match(text, /Wait for the report/);
  assert.doesNotMatch(text, /Verifying/i);
  assert.equal(selectNextAction(input).kind, "wait");
});

test("failed and aborted rounds cannot advertise a warm continue", () => {
  let failed = recordDispatch(baseRun(), {
    rowRef: "1",
    instruction: "Do it.",
    now: 2_000,
  });
  failed = recordFailure(failed, {
    rowRef: "1",
    reason: "provider error",
    attemptId: latestAttempt(failed.rows[0])!.attemptId,
    now: 3_000,
  });
  const failedAction = selectNextAction(statusInput(failed));
  assert.equal(failedAction.kind, "retry");
  assert.doesNotMatch(failedAction.text, /orchestrator_continue with rowRef/);
  assert.doesNotMatch(failedAction.text, /retained warm for a bounded repair/);

  let aborted = recordDispatch(baseRun(), {
    rowRef: "1",
    instruction: "Do it.",
    now: 2_000,
  });
  aborted = recordAbort(aborted, {
    rowRef: "1",
    reason: "user abort",
    attemptId: latestAttempt(aborted.rows[0])!.attemptId,
    now: 3_000,
  });
  const abortedAction = selectNextAction(statusInput(aborted));
  assert.notEqual(abortedAction.kind, "accept");
  assert.notEqual(abortedAction.kind, "finished");
  assert.doesNotMatch(abortedAction.text, /Suggested: Complete|Call orchestrator_accept/);
  const abortedText = formatOrchestratorStatus(
    statusInput(aborted, {
      child: {
        phase: "idle",
        todos: [],
        lastRelease: { reason: "abort", at: 3_000 },
      },
    }),
  );
  assert.match(abortedText, /last release abort/);
  assert.match(abortedText, /NOT evaluated/);
});

test("terminal runs are sealed; every row settled finishes without dispatch", () => {
  const { run } = runWithReport();
  const terminal = { ...run, phase: "completed" as const };
  const action = selectNextAction(statusInput(terminal));
  assert.equal(action.kind, "finished");
  assert.match(action.text, /No further dispatch for this completed run/);
  assert.match(action.text, /replaces this run/);
  assert.doesNotMatch(action.text, /Dispatch row/);

  const pending = baseRun([{ text: "One" }, { text: "Two" }]);
  const nextAction = selectNextAction(
    statusInput(pending, {
      todo: (ref) =>
        ref === "1"
          ? { status: "completed", completed: true, cancelled: false }
          : { status: "pending", completed: false, cancelled: false },
    }),
  );
  assert.equal(nextAction.kind, "dispatch");
  assert.equal(nextAction.rowRef, "2");
});

// ── Evidence detail ──────────────────────────────────────────────────

test("detail marks pre-upgrade skipped entries legacy/unknown", () => {
  const evidence = mixedEvidence();
  evidence.skipped = [
    { check: "bash `git commit`", reason: "Commit policy is 'never'", policy: true },
  ];
  evidence.skippedRetention = {
    observed: 1,
    retained: 1,
    omitted: 0,
    truncated: false,
  };
  const { run, attemptId } = runWithReport({ evidence });
  const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(run)));
  assert.ok(restored, "the pre-upgrade snapshot still loads");
  const detail = formatOrchestratorStatusDetail({
    ...statusInput(restored!),
    request: { rowRef: "1", attemptId, page: 1, pageSize: 20 },
  });
  assert.equal(detail.ok, true);
  if (!detail.ok) return;
  assert.match(detail.text, /legacy\/unknown/);
  assert.match(detail.text, /\[legacy_unknown\]/);
  assert.match(detail.text, /policy refusal/);
  assert.match(detail.text, /- src\/a\.ts/, "the rest of the evidence still renders");
});

test("detail retrieves the actual retained evidence with visible outcomes", () => {
  const { run, attemptId } = runWithReport({ evidence: mixedEvidence() });
  const before = JSON.stringify(run);
  const detail = formatOrchestratorStatusDetail({
    ...statusInput(run),
    request: { rowRef: "1", attemptId, page: 1, pageSize: 20 },
  });
  assert.equal(detail.ok, true);
  if (!detail.ok) return;
  assert.match(detail.text, new RegExp(`attempt ${attemptId}`));
  assert.match(detail.text, /report identity run=.* attempt=.* revision=/);
  assert.match(detail.text, /coverage: COMPLETE/);
  assert.match(detail.text, /changed paths \(page 1\/1, showing 1-1 of 1\)/);
  assert.match(detail.text, /- src\/a\.ts/);
  assert.match(detail.text, /\[exit 0\]/);
  assert.match(detail.text, /\[exit 2\]/);
  assert.match(detail.text, /\[not_run\]/);
  assert.match(detail.text, /\[unknown\]/);
  assert.match(detail.text, /policy refusal/);
  assert.match(detail.text, /checklist \(page 1\/1, showing 1-1 of 1\)/);
  assert.match(detail.text, /Evidence is read-only/);
  assert.equal(detail.details.attemptId, attemptId);
  assert.equal(detail.details.evidenceRetained, true);
  assert.equal(JSON.stringify(run), before, "detail is read-only");
});

test("detail pagination is explicit and out-of-range pages are refused", () => {
  const commands = Array.from({ length: 5 }, (_value, index) =>
    command(`c${index}`, `npm run step-${index}`, "exit", index === 4 ? 1 : 0),
  );
  const { run, attemptId } = runWithReport({
    evidence: {
      ...mixedEvidence(),
      commands,
      commandRetention: {
        observed: 10,
        retained: 5,
        omitted: 5,
        truncated: true,
      },
    },
  });
  const page3 = formatOrchestratorStatusDetail({
    ...statusInput(run),
    request: { rowRef: "1", attemptId, page: 3, pageSize: 2 },
  });
  assert.equal(page3.ok, true);
  if (page3.ok) {
    assert.match(page3.text, /commands \(page 3\/3, showing 5-5 of 5\)/);
    assert.match(page3.text, /\[exit 1\]/);
    assert.match(page3.text, /5 omitted by retention/);
  }
  const page1 = formatOrchestratorStatusDetail({
    ...statusInput(run),
    request: { rowRef: "1", attemptId, page: 1, pageSize: 2 },
  });
  assert.equal(page1.ok, true);
  if (page1.ok) {
    assert.match(page1.text, /commands \(page 1\/3, showing 1-2 of 5\)/);
    assert.doesNotMatch(page1.text, /step-4/);
  }
  const beyond = formatOrchestratorStatusDetail({
    ...statusInput(run),
    request: { rowRef: "1", attemptId, page: 4, pageSize: 2 },
  });
  assert.equal(beyond.ok, false);
  if (!beyond.ok) {
    assert.equal(beyond.code, "page_out_of_range");
    assert.match(beyond.text, /Nothing was selected/);
  }
});

test("detail selectors are validated and never fall back to another row", () => {
  const { run } = runWithReport();
  const missingRow = formatOrchestratorStatusDetail({
    ...statusInput(run),
    request: { rowRef: "" },
  });
  assert.equal(missingRow.ok, false);
  if (!missingRow.ok) assert.equal(missingRow.code, "invalid");

  const unknownRow = formatOrchestratorStatusDetail({
    ...statusInput(run),
    request: { rowRef: "9" },
  });
  assert.equal(unknownRow.ok, false);
  if (!unknownRow.ok) {
    assert.equal(unknownRow.code, "unknown_row");
    assert.match(unknownRow.text, /Available rows: 1/);
    assert.match(unknownRow.text, /Nothing was selected/);
  }

  const unknownAttempt = formatOrchestratorStatusDetail({
    ...statusInput(run),
    request: { rowRef: "1", attemptId: "not-an-attempt" },
  });
  assert.equal(unknownAttempt.ok, false);
  if (!unknownAttempt.ok) {
    assert.equal(unknownAttempt.code, "unknown_attempt");
    assert.match(unknownAttempt.text, /Available attempts/);
  }

  const noAttempt = formatOrchestratorStatusDetail({
    ...statusInput(baseRun()),
    request: { rowRef: "1" },
  });
  assert.equal(noAttempt.ok, false);
  if (!noAttempt.ok) {
    assert.equal(noAttempt.code, "no_attempt");
    assert.match(noAttempt.text, /no recorded work round/);
  }

  const badPage = formatOrchestratorStatusDetail({
    ...statusInput(run),
    request: { rowRef: "1", page: 0, pageSize: 200 },
  });
  assert.equal(badPage.ok, false);
  if (!badPage.ok) assert.equal(badPage.code, "invalid");
});

test("missing delivery metadata is unavailable, not a fabricated zero", () => {
  const { run } = runWithReport();
  const text = formatOrchestratorStatus(statusInput(run));
  assert.match(text, /assembled kickoff length unavailable/);
  assert.match(text, /an oversized assembly is refused/);
  assert.doesNotMatch(text, /assembled kickoff (?:=|≥)?0\/12000/);
  assert.match(text, /instruction \d+ chars/);

  const detail = formatOrchestratorStatusDetail({
    ...statusInput(run),
    request: { rowRef: "1" },
  });
  assert.equal(detail.ok, true);
  if (detail.ok) {
    assert.match(detail.text, /assembled kickoff length unavailable/);
  }
});

test("a continue round's delivery is a labelled lower bound, not invented as exact", () => {
  const { run } = runWithReport({ acceptance: false });
  const continued = startAttempt(run, {
    rowRef: "1",
    instruction: run.rows[0]!.instruction ?? "",
    kind: "continue",
    sessionId: "session-1",
    now: 4_000,
  }).run;
  const delivery = {
    "1": {
      instructionChars: 11,
      kickoffChars: 9_000,
      exact: false,
      note: "repair text not persisted",
    },
  };
  const text = formatOrchestratorStatus(statusInput(continued, { delivery }));
  assert.match(text, /assembled kickoff ≥9000\/12000/);
  assert.match(text, /repair text not persisted/);
});

test("status and detail do not touch the snapshot or the retention clock", () => {
  const { run, attemptId } = runWithReport();
  const child = reportedChild(attemptId);
  const runBefore = JSON.stringify(run);
  const childBefore = JSON.stringify(child);
  const input = statusInput(run, { child, delivery: {} });
  formatOrchestratorStatus(input);
  selectNextAction(input);
  formatOrchestratorStatusDetail({
    ...input,
    request: { rowRef: "1", attemptId, page: 1, pageSize: 5 },
  });
  assert.equal(JSON.stringify(run), runBefore);
  assert.equal(JSON.stringify(child), childBefore);
  assert.equal(child.continueUntil, NOW + 900_000);
});

test("an elapsed retention window says release pending, never released", () => {
  const { run, attemptId } = runWithReport({ acceptance: false });
  const child = reportedChild(attemptId, { continueUntil: NOW - 1_000 });
  const text = formatOrchestratorStatus(statusInput(run, { child }));
  assert.match(text, /retention window elapsed; release pending \(not yet released\)/);
  assert.doesNotMatch(text, /was released|already released/i);
});

test("aborted child release is shown and continue is not advertised", () => {
  const { run } = runWithReport({ acceptance: false });
  const text = formatOrchestratorStatus(
    statusInput(run, {
      child: {
        phase: "idle",
        todos: [],
        lastRelease: { reason: "abort", at: NOW - 1_000 },
      },
    }),
  );
  assert.match(text, /last release abort/);
  assert.match(text, /orchestrator_continue is NOT available/);
  assert.doesNotMatch(text, /retained warm for a bounded repair/);
});

test("a truncated report points at the retrievable evidence surface, not a file", () => {
  const report = [
    "Status: settled",
    "Identity: run=r row=1 attempt=a revision=1",
    "Row acceptance: not evaluated",
    "",
    "## Child summary",
    "x".repeat(MAX_REPORT_DELIVERY_CHARS + 100),
  ].join("\n");
  const bounded = boundReportForDelivery(report);
  assert.match(bounded, /orchestrator_status/);
  assert.match(bounded, /rowRef\/attemptId/);
  assert.match(bounded, /retained in the run record/);
  assert.doesNotMatch(bounded, /\.jsonl|\.md\b/);
});

test("a changed row contract refuses the warm continue path", () => {
  const { run, attemptId } = runWithReport({ acceptance: false });
  const input = statusInput(run, {
    child: reportedChild(attemptId, { contractKey: "old-contract-key" }),
  });
  const action = selectNextAction(input);
  assert.equal(action.kind, "escalate");
  assert.match(action.text, /execution contract changed/);
  assert.match(action.text, /orchestrator_retry for a fresh, newly filtered child/);
  assert.doesNotMatch(action.text, /call orchestrator_continue with rowRef/);
});

test("status: an unproven stop has no accept/retry/dispatch hint", () => {
  const run = beginStop(baseRun(), {
    intentId: "stop-1",
    source: "operator_stop",
    now: 2,
  });
  const action = selectNextAction(statusInput(run));
  assert.equal(action.kind, "wait");
  assert.match(action.text, /reconciliation required/);
  const text = formatOrchestratorStatus(statusInput(run));
  assert.match(text, /Stop: (pending_drain|reconciliation_required)/);
});

test("status: a held row is a wait, not a skip or a retry", () => {
  const held = setRowHold(baseRun(), {
    rowRef: "1",
    cause: "custody",
    outstanding: ["parent_custody_release"],
    now: 3,
  });
  const action = selectNextAction(statusInput(held));
  assert.equal(action.kind, "wait");
  assert.match(action.text, /Outstanding waits/);
  assert.match(action.text, /orchestrator_resume_row/);
  assert.doesNotMatch(action.text, /resume \d|\/orchestrator resume/);
  const text = formatOrchestratorStatus(statusInput(held));
  assert.match(text, /HELD: custody/);
});

test("recovery identity: P261 B paused/running with A's older report never claims a matching report", () => {
  const { run, attemptId: attemptA } = runWithReport();
  const row = run.rows[0]!;
  const attemptB = {
    attemptId: "row-1-attempt-b",
    kind: "fresh" as const,
    instruction: "Continue row one.",
    startedAt: NOW - 1_000,
    outcome: "running" as const,
  };
  const withB: OrchestratorRun = {
    ...run,
    phase: "paused",
    currentRef: "1",
    rows: [
      {
        ...row,
        retention: undefined,
        attempts: [...row.attempts, attemptB],
      } as typeof row,
    ],
  };
  const paused = beginUserPause(withB, {
    pauseId: "pause-b",
    source: "composer_escape",
    now: NOW,
  });
  const child: OrchestratorChildState = {
    phase: "paused",
    taskId: "row-1",
    attemptId: "row-1-attempt-b",
    ref: "1",
    total: 1,
    todos: [],
  };
  const input = statusInput(paused, { child });
  const recovery = selectOrchestratorRecovery(input);
  assert.equal(recovery.kind, "user_pause");
  assert.equal(recovery.reportMatches, false);
  assert.equal(recovery.attemptId, "row-1-attempt-b");
  const action = selectNextAction(input);
  assert.equal(action.kind, "operator_resume");
  assert.doesNotMatch(action.text, /A matching report is recorded/);
  assert.doesNotMatch(action.text, /call orchestrator_accept/i);
  assert.equal(row.lastReport !== undefined, true);
  assert.notEqual(attemptA, "row-1-attempt-b");
});

test("recovery identity: P217 released abort offers capped fresh retry, not a warm report", () => {
  let run = recordDispatch(baseRun(), {
    rowRef: "1",
    instruction: "Do the row.",
    now: 2_000,
  });
  const attemptId = latestAttempt(run.rows[0])!.attemptId;
  run = recordAbort(run, {
    rowRef: "1",
    attemptId,
    reason: "user abort",
    render: (identity) =>
      `Status: aborted\nIdentity: run=${identity.runId} row=${identity.rowRef} attempt=${identity.attemptId} revision=${identity.revision}`,
    now: 3_000,
  });
  const input = statusInput(run);
  const recovery = selectOrchestratorRecovery(input);
  assert.equal(recovery.kind, "released_abort");
  assert.equal(recovery.reportMatches, false);
  assert.equal(recovery.canWarmResume, false);
  assert.equal(recovery.canRetry, true);
  const action = selectNextAction(input);
  assert.equal(action.kind, "retry");
  assert.match(action.text, /no warm completion report/i);
  assert.doesNotMatch(action.text, /A matching report is recorded/);
});

test("status: an old report on a disposed row is never advertised for acceptance", () => {
  const { run } = runWithReport();
  const disposed = setRowDisposition(run, {
    rowRef: "1",
    kind: "unresolved",
    reason: "closed by mistake",
    basis: "manual",
    now: NOW,
  });
  const action = selectNextAction(statusInput(disposed));
  assert.notEqual(action.kind, "accept");
});
