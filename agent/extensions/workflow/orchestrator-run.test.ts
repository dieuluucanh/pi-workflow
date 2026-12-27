import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  ORCHESTRATOR_RUN_LEGACY_SCHEMA_VERSION,
  ORCHESTRATOR_RUN_SCHEMA_VERSION,
  acceptRow,
  createOrchestratorRun,
  isRowRevision,
  isTerminalRunPhase,
  knownAttemptCount,
  latestAttempt,
  markRunInterrupted,
  nextAttemptId,
  nextPendingRow,
  recordAbort,
  recordAbortIfCurrent,
  recordDependentDispositions,
  recordDispatch,
  recordDispatchIfNotReported,
  recordFailure,
  recordFailureIfCurrent,
  recordReport,
  recordReportIfCurrent,
  acceptanceCheckUnavailableReason,
  parseAcceptanceCheck,
  restoreOrchestratorRun,
  restoreOrchestratorRunOutcome,
  runAcceptsNewStart,
  runRowsSettled,
  setRowAcceptanceChecklist,
  setRowContract,
  setRowDisposition,
  setRowInstruction,
  setRunPhase,
  startAttempt,
  TERMINAL_RUN_PHASES,
  workspaceForRow,
} from "./orchestrator-run.ts";
import type {
  OrchestratorRun,
  OrchestratorRunRow,
  OrchestratorRunStep,
  OrchestratorRunWorkspace,
} from "./orchestrator-run.ts";
import type { OrchestratorAttemptEvidence } from "./orchestrator-evidence.ts";

const WORKSPACES: OrchestratorRunWorkspace[] = [
  {
    id: "W",
    root: "C:/repo/main",
    kind: "git",
    displayPath: ".",
    primary: true,
  },
  {
    id: "B",
    root: "C:/repo/other",
    kind: "git",
    displayPath: "C:/repo/other",
    primary: false,
  },
];

test("run: steps become stable rows and a dispatch/report round-trips", () => {
  const run = createOrchestratorRun({
    title: "Simplify orchestrator",
    planPath: ".pi/plans/x.md",
    steps: ["  First step  ", "Second step", "", "Third step"],
    now: 1_700_000_000_000,
  });
  assert.deepEqual(
    run.rows.map((row) => row.ref),
    ["1", "2", "3"],
  );
  assert.deepEqual(
    run.rows.map((row) => row.text),
    ["First step", "Second step", "Third step"],
  );
  assert.equal(run.phase, "idle");
  assert.equal(run.planPath, ".pi/plans/x.md");

  const dispatched = recordDispatch(run, {
    rowRef: "2",
    instruction: "Implement the second step.",
    childSessionId: "child-2",
  });
  assert.equal(dispatched.phase, "running");
  assert.equal(dispatched.currentRef, "2");
  assert.equal(dispatched.rows[1]?.instruction, "Implement the second step.");

  const reported = recordReport(dispatched, {
    rowRef: "2",
    report: "Done. Tests pass.",
    now: 1_700_000_000_500,
  });
  assert.equal(reported.phase, "idle");
  assert.equal(reported.rows[1]?.lastReport, "Done. Tests pass.");

  assert.equal(
    nextPendingRow(reported, (ref) => ref === "1")?.ref,
    "2",
    "the parent decides completion through the TODO list",
  );

  const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(reported)));
  assert.deepEqual(restored, reported);
  assert.equal(setRunPhase(reported, "completed").phase, "completed");
});

test("run: a report that lands during dispatch admission is never overwritten", () => {
  const created = createOrchestratorRun({ title: "race", steps: ["one", "two"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "first instruction",
  });
  const reported = recordReport(dispatched, {
    rowRef: "1",
    report: "Status: settled\nreal report",
    now: 100,
  });

  // Admission started before the report landed: the settle wins.
  const late = recordDispatchIfNotReported(reported, {
    rowRef: "1",
    instruction: "second instruction",
    startedAt: 90,
  });
  assert.equal(late.recorded, false);
  assert.equal(late.run.phase, "idle");
  assert.equal(late.run.rows[0]?.lastReport, "Status: settled\nreal report");
  assert.equal(late.run.rows[0]?.instruction, "first instruction");

  // A retry admitted after the report records normally and keeps the report.
  const retry = recordDispatchIfNotReported(reported, {
    rowRef: "1",
    instruction: "third instruction",
    startedAt: 200,
  });
  assert.equal(retry.recorded, true);
  assert.equal(retry.run.phase, "running");
  assert.equal(retry.run.rows[0]?.instruction, "third instruction");
  assert.equal(retry.run.rows[0]?.lastReport, "Status: settled\nreal report");
});

test("run: abort preserves a real report and records why it stopped", () => {
  const created = createOrchestratorRun({ title: "abort", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, { rowRef: "1", instruction: "go" });
  const reported = recordReport(dispatched, { rowRef: "1", report: "real", now: 50 });

  const aborted = recordAbort(reported, {
    rowRef: "1",
    report: "Status: aborted — stuck",
    reason: "the child is stuck",
    now: 60,
  });
  assert.equal(aborted.phase, "paused");
  assert.equal(aborted.blockedReason, "Aborted: the child is stuck");
  assert.equal(aborted.rows[0]?.lastReport, "real", "the settle report survives");
  assert.equal(aborted.rows[0]?.lastReportAt, 50);

  const withoutReport = recordAbort(dispatched, {
    rowRef: "1",
    report: "Status: aborted — stuck",
    reason: "the child is stuck",
    now: 60,
  });
  assert.equal(withoutReport.rows[0]?.lastReport, "Status: aborted — stuck");
  assert.equal(withoutReport.rows[0]?.lastReportAt, 60);
});

test("run: a failure is interrupted, named and retryable", () => {
  const created = createOrchestratorRun({ title: "failure", steps: ["one", "two"], now: 1 });
  const dispatched = recordDispatch(created, { rowRef: "1", instruction: "go" });
  const failed = recordFailure(dispatched, {
    rowRef: "1",
    report: "Status: failed — provider down",
    reason: "provider down",
    now: 70,
  });
  assert.equal(failed.phase, "interrupted");
  assert.equal(failed.blockedReason, "provider down");
  assert.equal(failed.rows[0]?.lastReport, "Status: failed — provider down");
  assert.equal(failed.rows[0]?.lastReportAt, 70);

  const paused = setRunPhase(failed, "paused");
  assert.equal(paused.phase, "paused");
  assert.equal(
    paused.blockedReason,
    "provider down",
    "the operator's paused transition keeps the reason",
  );
  assert.equal(
    setRunPhase(failed, "running").blockedReason,
    undefined,
    "a new dispatch clears the reason",
  );
  assert.deepEqual(
    restoreOrchestratorRun(JSON.parse(JSON.stringify(paused))),
    paused,
    "the paused reason survives a reload",
  );
});

test("run: a corrupt or foreign record is ignored, never half-restored", () => {
  assert.equal(restoreOrchestratorRun(undefined), undefined);
  assert.equal(restoreOrchestratorRun({ schemaVersion: 99 }), undefined);
  assert.equal(restoreOrchestratorRun({ schemaVersion: 1, runId: "x", rows: [] }), undefined);
});

test("run: workspaces default a bare step to the primary root and round-trip", () => {
  const run = createOrchestratorRun({
    title: "Two repos",
    workspaces: WORKSPACES,
    steps: [
      "Root step",
      { text: "Other repo step", workspace: "B" },
      { text: "Explicit primary", workspace: "W" },
    ],
  });
  assert.deepEqual(run.workspaces, WORKSPACES);
  assert.deepEqual(
    run.rows.map((row) => [row.workspaceId, row.cwd]),
    [
      ["W", "C:/repo/main"],
      ["B", "C:/repo/other"],
      ["W", "C:/repo/main"],
    ],
  );
  assert.equal(workspaceForRow(run, run.rows[1])?.root, "C:/repo/other");
  assert.deepEqual(restoreOrchestratorRun(JSON.parse(JSON.stringify(run))), run);
});

test("run: an undeclared step workspace is refused, with or without a set", () => {
  assert.throws(
    () =>
      createOrchestratorRun({
        title: "Bad",
        workspaces: WORKSPACES,
        steps: [{ text: "Nope", workspace: "Z" }],
      }),
    /Unknown workspace "Z" on step 1; declared workspaces: W, B\./,
  );
  assert.throws(
    () =>
      createOrchestratorRun({
        title: "No set",
        steps: [{ text: "Nope", workspace: "W" }],
      }),
    /Unknown workspace "W" on step 1; declared workspaces: none declared\./,
  );
});

test("run: dispatch records the row workspace and cwd, clearing the blocked reason", () => {
  const run = createOrchestratorRun({
    title: "Two repos",
    workspaces: WORKSPACES,
    steps: ["Root step", { text: "Other repo step", workspace: "B" }],
  });
  const blocked = markRunInterrupted(run, { reason: "child crashed", now: 42 });
  assert.equal(blocked.phase, "interrupted");
  assert.equal(blocked.blockedReason, "child crashed");
  assert.equal(blocked.updatedAt, 42);

  const dispatched = recordDispatch(blocked, {
    rowRef: "2",
    instruction: "Re-run it.",
    cwd: "C:/repo/other",
    workspaceId: "B",
  });
  assert.equal(dispatched.phase, "running");
  assert.equal(dispatched.blockedReason, undefined);
  assert.equal(dispatched.rows[1]?.workspaceId, "B");
  assert.equal(dispatched.rows[1]?.cwd, "C:/repo/other");
});

test("run: interrupted, cancelled and paused phases survive a restore", () => {
  const run = createOrchestratorRun({ title: "Phases", steps: ["Only step"] });
  const interrupted = markRunInterrupted(run);
  assert.match(interrupted.blockedReason ?? "", /did not survive the reload/);

  for (const phase of ["interrupted", "cancelled", "paused"] as const) {
    const phased = setRunPhase(interrupted, phase);
    const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(phased)));
    assert.equal(restored?.phase, phase);
  }
  assert.equal(restoreOrchestratorRun({ ...JSON.parse(JSON.stringify(interrupted)) })?.phase, "interrupted");
  const cancelledFromIdle = restoreOrchestratorRun({
    schemaVersion: 1,
    runId: "run-x",
    title: "x",
    phase: "cancelled",
    rows: [{ ref: "1", text: "One" }],
  });
  assert.equal(cancelledFromIdle?.phase, "cancelled", "a reload must not revive a cancelled run as idle");
});

test("run: completed, cancelled and incomplete are terminal phases", () => {
  assert.deepEqual([...TERMINAL_RUN_PHASES], ["completed", "cancelled", "incomplete"]);
  for (const phase of ["completed", "cancelled"] as const) {
    assert.equal(isTerminalRunPhase(phase), true, `${phase} must be terminal`);
  }
  for (const phase of ["idle", "running", "paused", "interrupted", undefined] as const) {
    assert.equal(isTerminalRunPhase(phase), false, `${String(phase)} is not terminal`);
  }
});

test("run: rows settle only when every ref is settled", () => {
  const run = createOrchestratorRun({ steps: ["One", "Two"], now: 1_700_000_000_000 });
  const settled = (refs: string[]) => (ref: string) => refs.includes(ref);
  assert.equal(runRowsSettled(run, settled([])), false);
  assert.equal(runRowsSettled(run, settled(["1"])), false, "one pending row is not settled");
  assert.equal(runRowsSettled(run, settled(["1", "2"])), true);
  const empty = { ...run, rows: [] };
  assert.equal(runRowsSettled(empty, () => true), false, "an empty row list is never settled");
});

test("run: replacement follows the run record, never TODO settlement", () => {
  const run = createOrchestratorRun({ steps: ["One", "Two"], now: 1_700_000_000_000 });
  const accepted = (candidate: typeof run): typeof run => ({
    ...candidate,
    rows: candidate.rows.map((row) => ({
      ...row,
      acceptance: { ...row.acceptance, status: "accepted" as const },
    })),
  });

  assert.equal(
    runAcceptsNewStart(run),
    false,
    "an idle run with open rows keeps its record",
  );
  assert.equal(
    runAcceptsNewStart(accepted(run)),
    true,
    "rows closed in the run record allow a replacement",
  );
  assert.equal(
    runAcceptsNewStart({ ...run, phase: "running" }),
    false,
    "a running run with open rows is not replaceable",
  );
  assert.equal(
    runAcceptsNewStart(accepted(run), { childLive: true }),
    false,
    "a live child refuses the replacement",
  );
  assert.equal(
    runAcceptsNewStart({ ...run, rows: [] }),
    false,
    "an idle empty row list refuses",
  );
  assert.equal(
    runAcceptsNewStart({ ...run, phase: "stopping" }),
    false,
    "an unproven stop refuses replacement",
  );

  for (const phase of ["completed", "cancelled"] as const) {
    assert.equal(
      runAcceptsNewStart({ ...run, phase }),
      true,
      `a ${phase} run is replaced even with open rows`,
    );
    assert.equal(runAcceptsNewStart({ ...run, phase }, { childLive: true }), false);
  }

  // Regression: a reported row whose TODO was cancelled must not become a
  // replacement candidate just because the list says settled.
  const reported = startAttempt(run, {
    rowRef: "1",
    instruction: "do row one",
    attemptId: "a1",
    now: 2,
  }).run;
  const withReport = recordReport(reported, {
    rowRef: "1",
    attemptId: "a1",
    report: "row one needs review",
    now: 3,
  });
  assert.equal(runAcceptsNewStart(withReport), false);
});

test("run: an old v1 record without workspaces still restores", () => {
  const restored = restoreOrchestratorRun({
    schemaVersion: 1,
    runId: "run-old",
    title: "Old run",
    phase: "running",
    rows: [{ ref: "1", text: "One", instruction: "Go", lastReport: "Done", lastReportAt: 7 }],
    createdAt: 1,
    updatedAt: 2,
  });
  assert.deepEqual(restored?.rows, [
    {
      ref: "1",
      text: "One",
      instruction: "Go",
      lastReport: "Done",
      lastReportAt: 7,
      revision: 0,
      attempts: [],
      attemptsUnknown: true,
      acceptance: {
        status: "not_evaluated",
        items: [],
        evidence: [],
        legacy: true,
      },
      contract: {
        hardConstraints: [],
        forbiddenTools: [],
        shellQuarantine: false,
        commitPolicy: "inherit",
      },
    },
  ]);
  assert.equal(restored?.workspaces, undefined);
  assert.equal(restored?.schemaVersion, ORCHESTRATOR_RUN_SCHEMA_VERSION);
});

test("run: a corrupt workspace entry is dropped, not half-restored", () => {
  const restored = restoreOrchestratorRun({
    schemaVersion: 1,
    runId: "run-ws",
    title: "Broken set",
    phase: "idle",
    workspaces: [
      { id: "W", root: "C:/repo/main", kind: "git", primary: true },
      { id: "", root: "C:/repo/broken" },
      { id: "B", root: "   " },
      { id: "W", root: "C:/repo/duplicate", kind: "git" },
      "not-an-object",
    ],
    rows: [{ ref: "1", text: "One", workspaceId: "B", cwd: "C:/repo/ghost" }],
  });
  assert.equal(
    restored?.workspaces?.length,
    1,
    "invalid and duplicate entries are dropped, never half-restored",
  );
  assert.equal(restored?.workspaces?.[0]?.id, "W");
  assert.equal(
    restored?.rows[0]?.workspaceId,
    undefined,
    "a row reference to a dropped workspace is not kept",
  );
});


// ── schema v2: attempts, row revision, acceptance ───────────────────

function rowOf(run: OrchestratorRun, ref = "1"): OrchestratorRunRow {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  assert.ok(row, `row ${ref} exists`);
  return row;
}

test("run v2: a new row starts at revision 0 with an empty attempt history", () => {
  assert.equal(ORCHESTRATOR_RUN_SCHEMA_VERSION, 10);
  assert.equal(ORCHESTRATOR_RUN_LEGACY_SCHEMA_VERSION, 1);
  const run = createOrchestratorRun({ title: "defaults", steps: ["one"], now: 10 });
  assert.equal(run.schemaVersion, 10);
  const row = rowOf(run);
  assert.equal(row.revision, 0);
  assert.deepEqual(row.attempts, []);
  assert.equal(row.attemptsUnknown, undefined);
  assert.equal(knownAttemptCount(row), 0);
  assert.deepEqual(row.acceptance, { status: "pending", items: [], evidence: [] });
  assert.deepEqual(row.contract, {
    hardConstraints: [],
    forbiddenTools: [],
    shellQuarantine: false,
    commitPolicy: "inherit",
  });
  assert.equal(isRowRevision(row.revision), true);
});

test("run v2: dispatch, report, failure and abort each bump revision once", () => {
  const created = createOrchestratorRun({ title: "revisions", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    childSessionId: "s1",
    now: 10,
  });
  assert.equal(rowOf(dispatched).revision, 1);
  const fresh = latestAttempt(rowOf(dispatched));
  assert.deepEqual(fresh, {
    attemptId: "a1",
    sessionId: "s1",
    kind: "fresh",
    instruction: "go",
    startedAt: 10,
    outcome: "running",
  });
  assert.equal(dispatched.childSessionId, "s1");

  const reported = recordReportIfCurrent(dispatched, {
    rowRef: "1",
    report: "done",
    attemptId: "a1",
    now: 20,
  });
  assert.equal(reported.recorded, true);
  assert.equal(rowOf(reported.run).revision, 2);
  assert.equal(rowOf(reported.run).lastReport, "done");
  const reportedAttempt = latestAttempt(rowOf(reported.run));
  assert.equal(reportedAttempt?.outcome, "reported");
  assert.equal(reportedAttempt?.endedAt, 20);
  assert.deepEqual(reportedAttempt?.report, {
    runId: reported.run.runId,
    rowRef: "1",
    attemptId: "a1",
    revision: 2,
    recordedAt: 20,
  });

  const failed = recordFailureIfCurrent(dispatched, {
    rowRef: "1",
    report: "Status: failed",
    reason: "provider down",
    attemptId: "a1",
    now: 30,
  });
  assert.equal(failed.recorded, true);
  assert.equal(rowOf(failed.run).revision, 2);
  assert.equal(latestAttempt(rowOf(failed.run))?.outcome, "failed");
  assert.equal(latestAttempt(rowOf(failed.run))?.reason, "provider down");
  assert.equal(failed.run.phase, "interrupted");

  const aborted = recordAbortIfCurrent(dispatched, {
    rowRef: "1",
    report: "Status: aborted",
    reason: "stuck",
    attemptId: "a1",
    now: 40,
  });
  assert.equal(aborted.recorded, true);
  assert.equal(rowOf(aborted.run).revision, 2);
  assert.equal(latestAttempt(rowOf(aborted.run))?.outcome, "aborted");
  assert.equal(aborted.run.phase, "paused");
  assert.equal(rowOf(aborted.run).lastReport, "Status: aborted");
});

test("run v2: instruction and contract changes bump only on real change", () => {
  const created = createOrchestratorRun({ title: "edits", steps: ["one"], now: 1 });
  const instructed = setRowInstruction(created, {
    rowRef: "1",
    instruction: "first instruction",
    now: 2,
  });
  assert.equal(rowOf(instructed).revision, 1);
  assert.equal(setRowInstruction(instructed, {
    rowRef: "1",
    instruction: "first instruction",
    now: 3,
  }), instructed, "an unchanged instruction is a no-op");

  const contracted = setRowContract(instructed, {
    rowRef: "1",
    contract: {
      hardConstraints: ["no shell", "no shell"],
      forbiddenTools: ["explore"],
      shellQuarantine: true,
    },
    now: 4,
  });
  assert.equal(rowOf(contracted).revision, 2);
  assert.deepEqual(rowOf(contracted).contract, {
    hardConstraints: ["no shell"],
    forbiddenTools: ["explore"],
    shellQuarantine: true,
    commitPolicy: "inherit",
  });
  assert.equal(setRowContract(contracted, {
    rowRef: "1",
    contract: {
      hardConstraints: ["no shell"],
      forbiddenTools: ["explore"],
      shellQuarantine: true,
    },
    now: 5,
  }), contracted, "an unchanged contract is a no-op");
});

test("run v2: a continued round gets a new attemptId and the same sessionId", () => {
  const created = createOrchestratorRun({ title: "continue", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "base instruction",
    attemptId: "fresh-1",
    childSessionId: "child-session",
    now: 2,
  });
  const reported = recordReport(dispatched, {
    rowRef: "1",
    report: "slice done",
    attemptId: "fresh-1",
    now: 3,
  });
  assert.equal(rowOf(reported).revision, 2);

  const continued = startAttempt(reported, {
    rowRef: "1",
    instruction: "repair the failing check",
    kind: "continue",
    attemptId: "continue-2",
    now: 4,
  });
  assert.equal(rowOf(continued.run).revision, 3);
  assert.equal(rowOf(continued.run).attempts.length, 2);
  assert.equal(continued.attempt.kind, "continue");
  assert.equal(continued.attempt.sessionId, "child-session");
  assert.equal(continued.attempt.attemptId, "continue-2");
  assert.notEqual(continued.attempt.attemptId, "fresh-1");
  assert.equal(
    rowOf(continued.run).instruction,
    "base instruction",
    "a continue round does not overwrite the stored row instruction by default",
  );
  assert.equal(continued.run.childSessionId, "child-session");

  assert.throws(
    () =>
      startAttempt(reported, {
        rowRef: "1",
        instruction: "duplicate",
        kind: "continue",
        attemptId: "fresh-1",
        now: 5,
      }),
    /already exists/,
  );
  const noSession = createOrchestratorRun({ title: "no session", steps: ["one"], now: 1 });
  assert.throws(
    () =>
      startAttempt(noSession, {
        rowRef: "1",
        instruction: "continue without a session",
        kind: "continue",
      }),
    /no retained session/,
  );
});

test("run v2: a stale or duplicate report callback never overwrites the latest round", () => {
  const created = createOrchestratorRun({ title: "stale", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    childSessionId: "s1",
    now: 2,
  });
  const first = recordReportIfCurrent(dispatched, {
    rowRef: "1",
    report: "first report",
    attemptId: "a1",
    now: 3,
  });
  const continued = startAttempt(first.run, {
    rowRef: "1",
    instruction: "repair",
    kind: "continue",
    attemptId: "a2",
    now: 4,
  });

  const stale = recordReportIfCurrent(continued.run, {
    rowRef: "1",
    report: "stale report",
    attemptId: "a1",
    now: 5,
  });
  assert.equal(stale.recorded, false);
  assert.equal(stale.stale, true);
  assert.equal(stale.reason, "stale_attempt");
  assert.equal(stale.run, continued.run, "a stale callback changes nothing");
  assert.equal(rowOf(stale.run).revision, 3);
  assert.equal(rowOf(stale.run).lastReport, "first report");

  const second = recordReportIfCurrent(continued.run, {
    rowRef: "1",
    report: "second report",
    attemptId: "a2",
    now: 6,
  });
  assert.equal(second.recorded, true);
  assert.equal(rowOf(second.run).revision, 4);

  const duplicate = recordReportIfCurrent(second.run, {
    rowRef: "1",
    report: "second report again",
    attemptId: "a2",
    now: 7,
  });
  assert.equal(duplicate.recorded, false);
  assert.equal(duplicate.reason, "duplicate_attempt");
  assert.equal(duplicate.run, second.run);
  assert.equal(rowOf(duplicate.run).lastReport, "second report");
  assert.equal(rowOf(duplicate.run).revision, 4);

  const staleFailure = recordFailureIfCurrent(second.run, {
    rowRef: "1",
    report: "late failure",
    reason: "late",
    attemptId: "a1",
    now: 8,
  });
  assert.equal(staleFailure.recorded, false);
  assert.equal(staleFailure.run.phase, "idle");
  assert.equal(rowOf(staleFailure.run).lastReport, "second report");

  const staleAbort = recordAbortIfCurrent(second.run, {
    rowRef: "1",
    report: "late abort",
    reason: "late",
    attemptId: "a1",
    now: 9,
  });
  assert.equal(staleAbort.recorded, false);
  assert.equal(staleAbort.run.phase, "idle");
});

test("run v2: a settle that beats dispatch keeps its report and observed identity", () => {
  const created = createOrchestratorRun({ title: "race", steps: ["one"], now: 1 });
  const newAttemptId = nextAttemptId("1", 1_000);
  const applied = recordReportIfCurrent(created, {
    rowRef: "1",
    report: "settled before dispatch was recorded",
    attemptId: newAttemptId,
    sessionId: "child-race",
    instruction: "go",
    startedAt: 900,
    now: 1_001,
  });
  assert.equal(applied.recorded, true);
  const row = rowOf(applied.run);
  assert.equal(row.revision, 1, "one event, one revision increment");
  assert.equal(row.lastReport, "settled before dispatch was recorded");
  assert.equal(row.attempts.length, 1);
  assert.equal(row.attempts[0]?.attemptId, newAttemptId);
  assert.equal(row.attempts[0]?.sessionId, "child-race");
  assert.equal(row.attempts[0]?.outcome, "reported");
  assert.equal(row.attempts[0]?.report?.attemptId, newAttemptId);

  const lateDispatch = recordDispatchIfNotReported(applied.run, {
    rowRef: "1",
    instruction: "late instruction",
    attemptId: newAttemptId,
    startedAt: 900,
  });
  assert.equal(lateDispatch.recorded, false);
  assert.equal(rowOf(lateDispatch.run).lastReport, "settled before dispatch was recorded");
});

test("run v2: acceptance requires a current revision, a report and evidence", () => {
  const created = createOrchestratorRun({ title: "accept", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    now: 2,
  });

  assert.equal(
    acceptRow(dispatched, {
      rowRef: "1",
      expectedRevision: 1,
      attemptId: "a1",
    }).refusal,
    "report_missing",
  );

  const reported = recordReport(dispatched, {
    rowRef: "1",
    report: "done",
    attemptId: "a1",
    now: 3,
  });
  const staleRevision = acceptRow(reported, {
    rowRef: "1",
    expectedRevision: 1,
    attemptId: "a1",
    evidence: ["tests pass"],
  });
  assert.equal(staleRevision.accepted, false);
  assert.equal(staleRevision.refusal, "stale_revision");

  const satisfied = [
    { id: "tests", text: "tests pass", state: "satisfied" as const },
    { id: "docs", text: "docs updated", state: "satisfied" as const },
  ];
  const noEvidence = acceptRow(reported, {
    rowRef: "1",
    expectedRevision: 2,
    attemptId: "a1",
    items: satisfied,
    reviews: [
      { itemId: "tests", rationale: "read the output" },
      { itemId: "docs", rationale: "read the docs diff" },
    ],
  });
  assert.equal(noEvidence.accepted, false);
  assert.equal(noEvidence.refusal, "evidence_required");

  const wholeRow = acceptRow(reported, {
    rowRef: "1",
    expectedRevision: 2,
    attemptId: "a1",
    evidence: ["tests pass"],
  });
  assert.equal(wholeRow.accepted, true, "a no-checklist row is a whole-row parent decision");

  const pending = acceptRow(reported, {
    rowRef: "1",
    expectedRevision: 2,
    attemptId: "a1",
    evidence: ["tests pass"],
    items: [
      {
        id: "tests",
        text: "tests pass",
        state: "pending",
        check: { kind: "coverage" },
      },
      {
        id: "docs",
        text: "docs updated",
        state: "satisfied",
        check: { kind: "coverage" },
      },
    ],
  });
  assert.equal(pending.refusal, "checklist_incomplete");

  const accepted = acceptRow(reported, {
    rowRef: "1",
    expectedRevision: 2,
    attemptId: "a1",
    evidence: ["tests pass"],
    items: satisfied,
    reviews: [
      { itemId: "tests", rationale: "read the output" },
      { itemId: "docs", rationale: "read the docs diff" },
    ],
    now: 6,
  });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.rowRevision, 3);
  const row = rowOf(accepted.run);
  assert.equal(row.revision, 3);
  assert.equal(row.acceptance.status, "accepted");
  assert.deepEqual(row.acceptance.evidence, ["tests pass"]);
  assert.equal(row.acceptance.acceptedRevision, 2);
  assert.equal(row.acceptance.acceptedAttemptId, "a1");
  assert.equal(row.acceptance.acceptedAt, 6);

  const duplicate = acceptRow(accepted.run, {
    rowRef: "1",
    expectedRevision: 3,
    attemptId: "a1",
    evidence: ["tests pass"],
    items: satisfied,
  });
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.refusal, "already_accepted");
});

test("run v2: a checklist change after the report invalidates acceptance", () => {
  const created = createOrchestratorRun({
    title: "stale checklist",
    steps: [
      {
        text: "one",
        acceptance: [{ id: "tests", text: "tests pass" }],
      },
    ],
    now: 1,
  });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    now: 2,
  });
  const reported = recordReport(dispatched, {
    rowRef: "1",
    report: "done",
    attemptId: "a1",
    now: 3,
  });
  assert.equal(rowOf(reported).revision, 2);
  const changed = setRowAcceptanceChecklist(reported, {
    rowRef: "1",
    items: [{ id: "tests", text: "tests pass", state: "satisfied" }],
    now: 4,
  });
  assert.equal(rowOf(changed).revision, 3);
  const stale = acceptRow(changed, {
    rowRef: "1",
    expectedRevision: 3,
    attemptId: "a1",
    evidence: ["tests pass"],
    items: [{ id: "tests", text: "tests pass", state: "satisfied" }],
  });
  assert.equal(stale.accepted, false);
  assert.equal(
    stale.refusal,
    "report_stale",
    "the report quotes an older revision after an unchecked checklist change",
  );
});

test("run v2: a legacy report is not evidence and needs an authorized override", () => {
  const legacy = restoreOrchestratorRun({
    schemaVersion: 1,
    runId: "run-legacy",
    title: "legacy",
    phase: "completed",
    rows: [{ ref: "1", text: "One", lastReport: "Done", lastReportAt: 7 }],
    createdAt: 1,
    updatedAt: 2,
  });
  assert.ok(legacy);
  assert.equal(legacy.phase, "completed", "a completed legacy run stays completed");
  const row = rowOf(legacy);
  assert.equal(row.revision, 0);
  assert.equal(row.attemptsUnknown, true);
  assert.equal(knownAttemptCount(row), 0);
  assert.equal(row.acceptance.status, "not_evaluated");
  assert.equal(row.acceptance.legacy, true);

  const refused = acceptRow(legacy, { rowRef: "1", expectedRevision: 0 });
  assert.equal(refused.accepted, false);
  assert.equal(refused.refusal, "missing_attempt_id");

  const notAuthorized = acceptRow(legacy, {
    rowRef: "1",
    expectedRevision: 0,
    attemptId: null,
    overrideReason: "the parent says so",
  });
  assert.equal(notAuthorized.accepted, false);
  assert.equal(notAuthorized.refusal, "evidence_required");

  const wrongScope = acceptRow(legacy, {
    rowRef: "1",
    expectedRevision: 0,
    attemptId: null,
    overrideReason: "user authorized",
    authorization: {
      decisionId: "host-decision",
      authorizedAt: 8,
      reason: "user authorized",
      scope: { runId: "run-other", rowRef: "1", attemptId: null, revision: 0 },
    },
  });
  assert.equal(wrongScope.refusal, "authorization_invalid");

  const authorized = acceptRow(legacy, {
    rowRef: "1",
    expectedRevision: 0,
    attemptId: null,
    overrideReason: "user authorized the legacy acceptance",
    authorization: {
      decisionId: "host-decision-1",
      authorizedAt: 8,
      reason: "user authorized the legacy acceptance",
      scope: { runId: "run-legacy", rowRef: "1", attemptId: null, revision: 0 },
    },
    now: 8,
  });
  assert.equal(authorized.accepted, true);
  assert.equal(authorized.rowRevision, 1);
  assert.equal(
    rowOf(authorized.run).acceptance.acceptedRevision,
    0,
    "the legacy attempt identity stays missing; no id is invented",
  );
  assert.equal(rowOf(authorized.run).acceptance.acceptedAttemptId, undefined);
  assert.equal(
    rowOf(authorized.run).acceptance.authorization?.decisionId,
    "host-decision-1",
  );

  const withEvidence = acceptRow(legacy, {
    rowRef: "1",
    expectedRevision: 0,
    attemptId: null,
    evidence: ["new command output"],
    now: 9,
  });
  assert.equal(
    withEvidence.accepted,
    false,
    "evidence on the old legacy report alone still needs a new report or an authorized override",
  );
});

test("run v2: null attempt identity is refused outside an identity-less legacy row", () => {
  const created = createOrchestratorRun({ title: "null id", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    now: 2,
  });
  const reported = recordReport(dispatched, {
    rowRef: "1",
    report: "done",
    attemptId: "a1",
    now: 3,
  });
  const refused = acceptRow(reported, {
    rowRef: "1",
    expectedRevision: 2,
    attemptId: null,
    evidence: ["tests pass"],
  });
  assert.equal(refused.accepted, false);
  assert.equal(refused.refusal, "missing_attempt_id");
});

test("run v2: a new current report on a legacy row creates real evidence", () => {
  const legacy = restoreOrchestratorRun({
    schemaVersion: 1,
    runId: "run-legacy-live",
    title: "legacy live",
    phase: "idle",
    rows: [{ ref: "1", text: "One", instruction: "Go", lastReport: "old report" }],
  });
  assert.ok(legacy);
  assert.equal(rowOf(legacy).revision, 0);
  assert.equal(rowOf(legacy).attemptsUnknown, true);

  const dispatched = recordDispatch(legacy, {
    rowRef: "1",
    instruction: "Go",
    attemptId: "new-1",
    childSessionId: "new-session",
    now: 2,
  });
  assert.equal(rowOf(dispatched).revision, 1);
  assert.equal(rowOf(dispatched).attempts.length, 1);
  assert.equal(rowOf(dispatched).attemptsUnknown, true, "historical count stays unknown");

  const reported = recordReport(dispatched, {
    rowRef: "1",
    report: "new report",
    attemptId: "new-1",
    now: 3,
  });
  assert.equal(rowOf(reported).revision, 2);
  assert.equal(rowOf(reported).acceptance.status, "not_evaluated");
  const withChecklist = setRowAcceptanceChecklist(reported, {
    rowRef: "1",
    items: [{ id: "evidence", text: "new command output", state: "satisfied" }],
    now: 4,
  });
  // The checklist change invalidates the report it arrived after; a new report
  // is required before the row can be accepted.
  const stale = acceptRow(withChecklist, {
    rowRef: "1",
    expectedRevision: 3,
    attemptId: "new-1",
    evidence: ["new command output"],
  });
  assert.equal(stale.refusal, "report_stale");
  const nextAttempt = startAttempt(withChecklist, {
    rowRef: "1",
    instruction: "Go",
    attemptId: "new-2",
    sessionId: "new-session",
    now: 5,
  }).run;
  const freshReport = recordReport(nextAttempt, {
    rowRef: "1",
    report: "new report",
    attemptId: "new-2",
    now: 6,
  });
  const accepted = acceptRow(freshReport, {
    rowRef: "1",
    expectedRevision: rowOf(freshReport).revision,
    attemptId: "new-2",
    evidence: ["new command output"],
    items: [{ id: "evidence", text: "new command output", state: "satisfied" }],
    reviews: [{ itemId: "evidence", rationale: "read the new output" }],
    now: 7,
  });
  assert.equal(accepted.accepted, true);
  assert.equal(rowOf(accepted.run).acceptance.acceptedAttemptId, "new-2");
});

test("run v2: a new snapshot round-trips every new field", () => {
  const created = createOrchestratorRun({ title: "round trip", steps: ["one"], now: 1 });
  const contracted = setRowContract(created, {
    rowRef: "1",
    contract: { hardConstraints: ["no shell"], forbiddenTools: ["bash"], shellQuarantine: true },
    now: 2,
  });
  const dispatched = recordDispatch(contracted, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    childSessionId: "s1",
    now: 3,
  });
  const reported = recordReport(dispatched, {
    rowRef: "1",
    report: "first",
    attemptId: "a1",
    now: 4,
  });
  const continued = startAttempt(reported, {
    rowRef: "1",
    instruction: "repair",
    kind: "continue",
    attemptId: "a2",
    now: 5,
  }).run;
  const checklist = setRowAcceptanceChecklist(continued, {
    rowRef: "1",
    items: [{ id: "tests", text: "tests pass", state: "satisfied" }],
    now: 6,
  });
  const second = recordReport(checklist, {
    rowRef: "1",
    report: "second",
    attemptId: "a2",
    now: 7,
  });
  const accepted = acceptRow(second, {
    rowRef: "1",
    expectedRevision: rowOf(second).revision,
    attemptId: "a2",
    evidence: ["tests pass"],
    reviews: [{ itemId: "tests", rationale: "read the focused output" }],
    now: 8,
  });
  assert.equal(accepted.accepted, true);

  const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(accepted.run)));
  assert.deepEqual(restored, accepted.run);
  assert.equal(restored?.schemaVersion, 10);
  assert.equal(restored?.rows[0]?.attempts.length, 2);
});

test("run v2: malformed revisions and identities are refused, old snapshots still load", () => {
  const base = {
    schemaVersion: 2,
    runId: "run-strict",
    title: "strict",
    phase: "idle",
    rows: [
      {
        ref: "1",
        text: "One",
        revision: 0,
        attempts: [],
        acceptance: { status: "pending", items: [], evidence: [] },
        contract: { hardConstraints: [], forbiddenTools: [], shellQuarantine: false },
      },
    ],
    createdAt: 1,
    updatedAt: 2,
  };
  assert.ok(restoreOrchestratorRun(base), "a well-formed v2 snapshot loads");
  for (const revision of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "0", undefined, null]) {
    assert.equal(
      restoreOrchestratorRun({
        ...base,
        rows: [{ ...base.rows[0], revision }],
      }),
      undefined,
      `revision ${String(revision)} must be rejected`,
    );
  }
  for (const version of [0, 11, 99, undefined, "1"]) {
    assert.equal(
      restoreOrchestratorRun({ ...base, schemaVersion: version }),
      undefined,
      `schema ${String(version)} must be rejected`,
    );
  }
  assert.equal(
    restoreOrchestratorRun({ ...base, schemaVersion: 3 })?.schemaVersion,
    10,
    "a v3 snapshot loads and migrates to the current shape",
  );

  const attempt = {
    attemptId: "a1",
    kind: "fresh",
    instruction: "go",
    startedAt: 3,
    outcome: "reported",
  };
  assert.equal(
    restoreOrchestratorRun({
      ...base,
      rows: [
        {
          ...base.rows[0],
          attempts: [attempt],
          lastReport: "done",
          lastReportAt: 4,
        },
      ],
    }),
    undefined,
    "a reported attempt without a report identity is malformed",
  );
  assert.equal(
    restoreOrchestratorRun({
      ...base,
      rows: [
        {
          ...base.rows[0],
          attempts: [
            {
              ...attempt,
              report: {
                runId: "wrong-run",
                rowRef: "1",
                attemptId: "a1",
                revision: 1,
                recordedAt: 4,
              },
            },
          ],
          lastReport: "done",
          lastReportAt: 4,
        },
      ],
    }),
    undefined,
    "a report identity for another run is malformed",
  );
  assert.equal(
    restoreOrchestratorRun({
      ...base,
      rows: [
        {
          ...base.rows[0],
          attempts: [
            {
              attemptId: "duplicate",
              kind: "fresh",
              instruction: "a",
              startedAt: 1,
              outcome: "running",
            },
            {
              attemptId: "duplicate",
              kind: "fresh",
              instruction: "b",
              startedAt: 2,
              outcome: "running",
            },
          ],
        },
      ],
    }),
    undefined,
    "duplicate attempt ids are malformed",
  );
});

test("run v2: aborting a continued round preserves the older report but ends the round", () => {
  const created = createOrchestratorRun({ title: "abort continue", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    childSessionId: "s1",
    now: 2,
  });
  const reported = recordReport(dispatched, {
    rowRef: "1",
    report: "first attempt report",
    attemptId: "a1",
    now: 3,
  });
  const continued = startAttempt(reported, {
    rowRef: "1",
    instruction: "repair",
    kind: "continue",
    attemptId: "a2",
    now: 4,
  });
  const aborted = recordAbortIfCurrent(continued.run, {
    rowRef: "1",
    report: "Status: aborted",
    reason: "operator stopped the repair",
    attemptId: "a2",
    now: 5,
  });
  assert.equal(aborted.recorded, true);
  const row = rowOf(aborted.run);
  assert.equal(row.lastReport, "first attempt report", "the earlier settle text survives");
  assert.equal(latestAttempt(row)?.attemptId, "a2");
  assert.equal(latestAttempt(row)?.outcome, "aborted");
  assert.equal(latestAttempt(row)?.report, undefined, "an unstored abort note has no identity");
  assert.equal(
    acceptRow(aborted.run, {
      rowRef: "1",
      expectedRevision: row.revision,
      attemptId: "a2",
      evidence: ["old evidence"],
    }).refusal,
    "report_missing",
    "the aborted round cannot be accepted from an older report",
  );
});

test("run v2: the report renders from the RECORDED revision, without a second bump", () => {
  const created = createOrchestratorRun({ title: "render", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    now: 10,
  });
  assert.equal(rowOf(dispatched).revision, 1);
  const rendered: number[] = [];
  const reported = recordReportIfCurrent(dispatched, {
    rowRef: "1",
    attemptId: "a1",
    now: 20,
    render: (identity) => {
      rendered.push(identity.revision);
      return `Status: settled\nIdentity: row=${identity.rowRef} attempt=${identity.attemptId} revision=${identity.revision}`;
    },
  });
  assert.equal(reported.recorded, true);
  assert.deepEqual(rendered, [2], "the renderer sees the post-record revision");
  assert.equal(rowOf(reported.run).revision, 2, "exactly one increment");
  assert.match(
    rowOf(reported.run).lastReport ?? "",
    /revision=2/,
    "the stored canonical report quotes the recorded revision",
  );
});

test("run v2: a throwing renderer falls back instead of losing the report", () => {
  const created = createOrchestratorRun({ title: "render-fail", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    now: 10,
  });
  const reported = recordReportIfCurrent(dispatched, {
    rowRef: "1",
    attemptId: "a1",
    report: "Status: settled\nfallback text",
    now: 20,
    render: () => {
      throw new Error("render bug");
    },
  });
  assert.equal(reported.recorded, true);
  assert.match(rowOf(reported.run).lastReport ?? "", /fallback text/);
  assert.equal(rowOf(reported.run).revision, 2);
});

function sampleEvidence(): OrchestratorAttemptEvidence {
  return {
    capturedAt: 5,
    baseline: {
      kind: "git" as const,
      root: "C:/repo",
      capturedAt: 5,
      head: "a".repeat(40),
      dirty: [
        {
          path: "pre-existing.ts",
          code: " M",
          fingerprint: `sha:${"c".repeat(40)}`,
        },
      ],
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
      changedPaths: ["src/a.ts"],
      truncated: false,
      preExistingDirtyCount: 1,
      baselineHead: "a".repeat(40),
      head: "b".repeat(40),
      committedPaths: ["src/a.ts"],
      coverage: {
        complete: true,
        reasons: [],
        baselineDirty: 1,
        fingerprinted: 1,
        unreadable: 0,
        unchangedDirty: 1,
        sameStatusChanged: 0,
        restoredOrRemoved: 0,
        unattributed: 0,
        truncated: false,
      },
    },
    commands: [
      {
        id: "c1",
        tool: "bash",
        command: "npm test",
        commandTruncated: false,
        redacted: false,
        observedAt: 6,
        status: "exit" as const,
        exitCode: 0,
        durationMs: 12,
      },
    ],
    commandRetention: {
      observed: 1,
      retained: 1,
      omitted: 0,
      truncated: false,
    },
    mutations: [{ path: "src/a.ts", tool: "edit", observedAt: 6 }],
    mutationRetention: {
      observed: 1,
      retained: 1,
      omitted: 0,
      truncated: false,
    },
    skipped: [
      {
        check: "bash `git commit`",
        reason: "Commit policy is 'never'",
        policy: true,
        source: "host_policy" as const,
        code: "host_commit_policy",
      },
    ],
    skippedRetention: {
      observed: 1,
      retained: 1,
      omitted: 0,
      truncated: false,
    },
    notes: ["1 path was already dirty"],
  };
}

test("run v2: attempt evidence is retained and survives a snapshot round-trip", () => {
  const created = createOrchestratorRun({ title: "evidence", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    now: 10,
  });
  const evidence = sampleEvidence();
  const reported = recordReportIfCurrent(dispatched, {
    rowRef: "1",
    attemptId: "a1",
    report: "done",
    evidence,
    now: 20,
  });
  assert.deepEqual(latestAttempt(rowOf(reported.run))?.evidence, evidence);
  const restored = restoreOrchestratorRun(
    JSON.parse(JSON.stringify(reported.run)),
  );
  assert.ok(restored);
  assert.deepEqual(latestAttempt(rowOf(restored!))?.evidence, evidence);
});

test("run: pre-upgrade skipped evidence loads as legacy/unknown without discarding the attempt", () => {
  const created = createOrchestratorRun({ title: "legacy evidence", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    now: 10,
  });
  const evidence = sampleEvidence();
  // The pre-upgrade shape: no source/code fields exist yet.
  evidence.skipped = [
    { check: "bash `git commit`", reason: "Commit policy is 'never'", policy: true },
  ];
  evidence.skippedRetention = {
    observed: 1,
    retained: 1,
    omitted: 0,
    truncated: false,
  };
  const reported = recordReportIfCurrent(dispatched, {
    rowRef: "1",
    attemptId: "a1",
    report: "done",
    evidence,
    now: 20,
  });
  const restored = restoreOrchestratorRun(
    JSON.parse(JSON.stringify(reported.run)),
  );
  assert.ok(restored, "an old skipped shape must not discard the run");
  const restoredEvidence = latestAttempt(rowOf(restored!))?.evidence;
  assert.ok(restoredEvidence, "the attempt evidence is retained");
  const skipped = restoredEvidence.skipped[0];
  assert.equal(skipped?.source, "unknown", "provenance is never trusted");
  assert.equal(skipped?.code, "legacy_unknown");
  assert.equal(skipped?.policy, true, "the historical flag is kept for display");
  assert.equal(
    restoredEvidence.commands.length,
    1,
    "the rest of the attempt survives the legacy entry",
  );
  assert.deepEqual(restoredEvidence.baseline, evidence.baseline);
});

test("run v2: coverage and retention omissions survive a restore truthfully", () => {
  const created = createOrchestratorRun({ title: "coverage", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    now: 10,
  });
  const evidence = sampleEvidence();
  evidence.delta.coverage.complete = false;
  evidence.delta.coverage.truncated = true;
  evidence.delta.coverage.reasons = ["the final git status path list was truncated"];
  evidence.commandRetention = {
    observed: 45,
    retained: 40,
    omitted: 5,
    truncated: true,
  };
  evidence.skippedRetention = {
    observed: 2,
    retained: 1,
    omitted: 1,
    truncated: true,
  };
  const reported = recordReportIfCurrent(dispatched, {
    rowRef: "1",
    attemptId: "a1",
    report: "done",
    evidence,
    now: 20,
  });
  const restored = restoreOrchestratorRun(
    JSON.parse(JSON.stringify(reported.run)),
  );
  assert.ok(restored);
  const retained = latestAttempt(rowOf(restored!))?.evidence;
  assert.deepEqual(retained, evidence);
  assert.equal(retained?.delta.coverage.complete, false);
  assert.equal(retained?.commandRetention?.omitted, 5);
  assert.equal(retained?.skippedRetention?.omitted, 1);

  // A pre-coverage snapshot restores fail-closed: it cannot acquire proof.
  const legacy = JSON.parse(JSON.stringify(evidence));
  delete legacy.delta.coverage;
  delete legacy.baseline.fingerprints;
  delete legacy.commandRetention;
  delete legacy.skippedRetention;
  const legacyReported = recordReportIfCurrent(dispatched, {
    rowRef: "1",
    attemptId: "a1",
    report: "legacy done",
    evidence: legacy,
    now: 21,
  });
  const legacyRestored = restoreOrchestratorRun(
    JSON.parse(JSON.stringify(legacyReported.run)),
  );
  const legacyEvidence = latestAttempt(rowOf(legacyRestored!))?.evidence;
  assert.equal(legacyEvidence?.delta.coverage.complete, false);
  assert.match(
    legacyEvidence?.delta.coverage.reasons.join(" ") ?? "",
    /predates baseline coverage recording/,
  );
});

test("run v2: malformed retained evidence is refused, not trusted", () => {
  const created = createOrchestratorRun({ title: "evidence-bad", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    now: 10,
  });
  const reported = recordReportIfCurrent(dispatched, {
    rowRef: "1",
    attemptId: "a1",
    report: "done",
    evidence: sampleEvidence(),
    now: 20,
  });
  const snapshot = JSON.parse(JSON.stringify(reported.run));
  snapshot.rows[0].attempts[0].evidence.commands[0].status = 7;
  assert.equal(restoreOrchestratorRun(snapshot), undefined);
});

test("run v2: inconsistent retention counts are refused, not trusted", () => {
  const created = createOrchestratorRun({ title: "retention-bad", steps: ["one"], now: 1 });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    now: 10,
  });
  const evidence = sampleEvidence();
  evidence.commandRetention = {
    observed: 45,
    retained: 40,
    omitted: 0,
    truncated: false,
  };
  const reported = recordReportIfCurrent(dispatched, {
    rowRef: "1",
    attemptId: "a1",
    report: "done",
    evidence,
    now: 20,
  });
  const snapshot = JSON.parse(JSON.stringify(reported.run));
  assert.equal(restoreOrchestratorRun(snapshot), undefined);
});

test("run v2: a stale attempt report is refused and cannot rewrite the evidence", () => {
  const created = createOrchestratorRun({ title: "stale", steps: ["one"], now: 1 });
  const first = recordDispatch(created, {
    rowRef: "1",
    instruction: "one",
    attemptId: "a1",
    now: 10,
  });
  const second = recordDispatch(first, {
    rowRef: "1",
    instruction: "two",
    attemptId: "a2",
    now: 11,
  });
  const stale = recordReportIfCurrent(second, {
    rowRef: "1",
    attemptId: "a1",
    report: "old report",
    evidence: sampleEvidence(),
    now: 20,
  });
  assert.equal(stale.recorded, false);
  assert.equal(stale.reason, "stale_attempt");
  assert.equal(rowOf(stale.run).lastReport, undefined);
  assert.equal(latestAttempt(rowOf(stale.run))?.evidence, undefined);
});

// ── Start-time acceptance criteria: decoded, never guessed ────────────

test("run v2: a start-time acceptance check is decoded into the row checklist", () => {
  const run = createOrchestratorRun({
    title: "criteria",
    now: 1,
    steps: [
      "plain row",
      {
        text: "checked row",
        acceptance: [
          "string criterion stays NOT EVALUATED",
          {
            id: "tests",
            text: "tests pass",
            check: { kind: "command", match: "npm test", exitCode: 0 },
          },
          { text: "file exists", check: { kind: "path", path: "src/a.ts" } },
          { text: "coverage read", check: { kind: "coverage" } },
        ],
      },
    ],
  });
  assert.deepEqual(run.rows[0]?.acceptance.items, []);
  const items = run.rows[1]?.acceptance.items ?? [];
  assert.deepEqual(
    items.map((item) => [item.id, item.text, item.state, item.check]),
    [
      ["1", "string criterion stays NOT EVALUATED", "pending", undefined],
      ["tests", "tests pass", "pending", { kind: "command", match: "npm test", exitCode: 0 }],
      ["3", "file exists", "pending", { kind: "path", path: "src/a.ts" }],
      ["4", "coverage read", "pending", { kind: "coverage" }],
    ],
  );
});

test("run v2: a malformed start-time acceptance check refuses the whole start", () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ kind: "command" }, /non-empty `match`/],
    [{ kind: "command", match: "npm test", exitCode: -1 }, /integer 0\.\.255/],
    [{ kind: "path", path: "  " }, /non-empty `path`/],
    [{ kind: "unknown" }, /must be "command", "path" or "coverage"/],
    ["nope", /must be an object/],
  ];
  for (const [check, pattern] of cases) {
    assert.throws(
      () =>
        createOrchestratorRun({
          title: "bad",
          // The point of the case is a deliberately malformed check, which the
          // typed surface cannot express; it must still be refused.
          steps: [
            { text: "row", acceptance: [{ text: "criterion", check }] },
          ] as unknown as OrchestratorRunStep[],
        }),
      pattern,
      JSON.stringify(check),
    );
  }
});

test("run v2: a persisted criterion with a malformed check fails closed", () => {
  const run = createOrchestratorRun({
    title: "restore",
    now: 1,
    steps: [
      {
        text: "row",
        acceptance: [{ id: "tests", text: "tests pass", check: { kind: "coverage" } }],
      },
    ],
  });
  const snapshot = JSON.parse(JSON.stringify(run)) as {
    rows: Array<{ acceptance: { items: Array<Record<string, unknown>> } }>;
  };
  // A session entry could have been edited: an unknown check kind must not be
  // restored as verifiable proof.
  snapshot.rows[0]!.acceptance.items = [
    { id: "tests", text: "tests pass", state: "pending", check: { kind: "telepathy" } },
    { id: "still", text: "kept", state: "pending", check: { kind: "coverage" } },
  ];
  // Fail closed: an unverifiable criterion is never downgraded to "no check"
  // (which would silently widen the gate) and never trusted as proof.
  assert.equal(restoreOrchestratorRun(snapshot), undefined);

  // A well-formed snapshot still round-trips its decoded checks exactly.
  const intact = restoreOrchestratorRun(run);
  if (!intact) throw new Error("a well-formed snapshot must restore");
  assert.deepEqual(
    intact.rows[0]?.acceptance.items.map((item) => [item.id, item.check]),
    [["tests", { kind: "coverage" }]],
  );
});

test("run v4: dispositions, explicit dependencies and incomplete restore truthfully", () => {
  const created = createOrchestratorRun({
    title: "dispositions",
    steps: [
      "one",
      { text: "two", dependsOn: ["1"] },
      { text: "three", dependsOn: ["2"] },
      "four",
    ],
    now: 1,
  });
  assert.equal(created.rows[1]?.dependsOn?.[0], "1");
  assert.equal(created.rows[3]?.dependsOn, undefined, "plain text has no declared edge");

  const disposed = setRowDisposition(created, {
    rowRef: "2",
    kind: "policy_undone",
    reason: "workflow.commitPolicy: never blocked the required commit",
    basis: "report",
    attemptId: "a2",
    remainingChecks: ["commit"],
    now: 10,
  });
  const cascaded = recordDependentDispositions(disposed, 11);
  assert.equal(cascaded.rows[1]?.disposition?.kind, "policy_undone");
  assert.equal(cascaded.rows[2]?.disposition?.kind, "dependency_blocked");
  assert.equal(
    cascaded.rows[3]?.disposition,
    undefined,
    "a plain/independent row is not blocked merely because an earlier row was undone",
  );

  const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(cascaded)));
  assert.ok(restored, "v4 snapshots still load");
  assert.equal(restored!.rows[1]?.disposition?.kind, "policy_undone");
  assert.equal(restored!.rows[2]?.disposition?.kind, "dependency_blocked");
  assert.deepEqual(restored!.rows[1]?.dependsOn, ["1"]);
  assert.equal(restored!.rows[2]?.disposition?.decidedRevision, cascaded.rows[2]!.revision - 1);

  const incomplete = setRunPhase(restored!, "incomplete");
  assert.equal(isTerminalRunPhase(incomplete.phase), true);
  assert.equal(restoreOrchestratorRun(JSON.parse(JSON.stringify(incomplete)))?.phase, "incomplete");
});

test("run v6: row commitPolicy never persists; an old v5 row migrates to inherit", () => {
  const run = createOrchestratorRun({
    title: "commit policy",
    steps: [{ text: "one", commitPolicy: "never" }],
    now: 1,
  });
  assert.equal(rowOf(run).contract.commitPolicy, "never");
  const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(run)));
  assert.equal(restored?.rows[0]?.contract.commitPolicy, "never");
  assert.equal(restored?.schemaVersion, 10);

  const old = JSON.parse(JSON.stringify(run));
  old.schemaVersion = 5;
  delete old.rows[0].contract.commitPolicy;
  const migrated = restoreOrchestratorRun(old);
  assert.equal(migrated?.schemaVersion, 10);
  assert.equal(migrated?.rows[0]?.contract.commitPolicy, "inherit");
});

test("run v8: requiredGit, gitHandoff and commitOutcome survive a reload", () => {
  const run = createOrchestratorRun({ title: "git", steps: ["merge"], now: 1 });
  const first = "a".repeat(40);
  const source = "b".repeat(40);
  const tree = "c".repeat(40);
  const base = {
    ...run,
    rows: [
      {
        ...run.rows[0]!,
        requiredGit: { branch: "main", firstParent: first, source },
        gitHandoff: {
          phase: "artifact_verified" as const,
          attemptId: "a1",
          revision: 0,
          reviewedSnapshot: {
            repoRoot: "/repo",
            branch: "main",
            head: first,
            mergeHead: source,
            tree,
            paths: [{ path: "src/a.ts", mode: "100644", blob: tree }],
            at: 5,
          },
          writeIntent: {
            operation: "merge_commit" as const,
            tree,
            firstParent: first,
            secondParent: source,
            branch: "main",
            at: 6,
          },
          artifactProof: {
            head: tree,
            tree,
            firstParent: first,
            secondParent: source,
            branch: "main",
            at: 7,
          },
        },
        commitOutcome: { state: "committed" as const, head: tree, paths: ["src/a.ts"], at: 8 },
      },
    ],
  };
  const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(base)));
  assert.ok(restored);
  const row = restored.rows[0]!;
  assert.deepEqual(row.requiredGit, { branch: "main", firstParent: first, source });
  assert.equal(row.gitHandoff?.phase, "artifact_verified");
  assert.equal(row.gitHandoff?.reviewedSnapshot?.tree, tree);
  assert.equal(row.gitHandoff?.artifactProof?.head, tree);
  assert.deepEqual(row.commitOutcome, {
    state: "committed",
    head: tree,
    paths: ["src/a.ts"],
    at: 8,
  });
});

test("run v7: legacy handoff phases are held for review, never upgraded to proof", () => {
  const run = createOrchestratorRun({ title: "legacy", steps: ["merge"], now: 1 });
  const first = "a".repeat(40);
  const source = "b".repeat(40);
  const legacy = (handoff: Record<string, unknown>) => ({
    ...JSON.parse(JSON.stringify(run)),
    schemaVersion: 7,
    rows: [
      {
        ...run.rows[0]!,
        requiredGit: { branch: "main", firstParent: first, source },
        gitHandoff: handoff,
      },
    ],
  });

  const prepared = restoreOrchestratorRun(legacy({ phase: "prepared" }));
  assert.equal(prepared?.rows[0]?.gitHandoff?.phase, "repair_needed");
  assert.match(String(prepared?.rows[0]?.gitHandoff?.repairReason), /fingerprint|preflight/i);

  const proof = restoreOrchestratorRun(
    legacy({
      phase: "proof",
      proof: { head: first, firstParent: first, secondParent: source, at: 3 },
    }),
  );
  assert.equal(proof?.rows[0]?.gitHandoff?.phase, "repair_needed");
  assert.equal(proof?.rows[0]?.gitHandoff?.proof?.head, first);

  const verified = restoreOrchestratorRun(
    legacy({ phase: "verified_pending_git", candidate: ["src/a.ts"] }),
  );
  assert.equal(verified?.rows[0]?.gitHandoff?.phase, "verified_pending_git");
  assert.match(String(verified?.rows[0]?.gitHandoff?.repairReason), /fresh candidate review/i);
});

test("run v8: a Git-bearing row that cannot be reconciled is salvaged with a reason", () => {
  const run = createOrchestratorRun({ title: "salvage", steps: ["merge"], now: 1 });
  const broken = {
    ...JSON.parse(JSON.stringify(run)),
    rows: [
      {
        ...run.rows[0]!,
        revision: -1,
        requiredGit: { branch: "main", firstParent: "a".repeat(40), source: "b".repeat(40) },
      },
    ],
  };
  const restored = restoreOrchestratorRun(broken);
  assert.ok(restored);
  assert.equal(restored.rows.length, 1);
  assert.match(String(restored.rows[0]?.repairReason), /reconciled|restored/i);
  assert.equal(restored.rows[0]?.requiredGit?.branch, "main");
});

test("run: an acceptance command that cannot execute is refused at admission", () => {
  // `OK` was meant as an output match, but a command check is a real argv.
  assert.throws(
    () =>
      createOrchestratorRun({
        steps: [
          {
            text: "row with a meaningless command check",
            acceptance: [
              {
                text: "unittest output says OK",
                check: { kind: "command", match: "OK", exitCode: 0 },
              },
            ],
          },
        ],
        now: 1,
      }),
    /not an executable command on this host/,
  );
  const runnable = createOrchestratorRun({
    steps: [
      {
        text: "row with a real command check",
        acceptance: [
          {
            text: "the suite passes",
            check: { kind: "command", match: "node --test row.test.ts", exitCode: 0 },
          },
        ],
      },
    ],
    now: 1,
  });
  assert.equal(runnable.rows[0]?.acceptance?.items.length, 1);
});


// ── F02: lossless ledger restoration with structural vs availability split ──

function elevenRowLedger(program = "python") {
  const runId = "run-f02";
  const rows = Array.from({ length: 11 }, (_, index) => {
    const ref = String(index + 1);
    const attemptId = `a-${ref}`;
    const revision = 3;
    return {
      ref,
      text: `row ${ref}`,
      ...(index > 0 ? { dependsOn: [String(index)] } : {}),
      revision,
      attempts: [
        {
          attemptId,
          kind: "fresh",
          instruction: "go",
          startedAt: index + 1,
          endedAt: index + 2,
          outcome: "reported",
          report: {
            runId,
            rowRef: ref,
            attemptId,
            revision: 2,
            recordedAt: index + 2,
          },
        },
      ],
      lastReport: `report ${ref}`,
      lastReportAt: index + 2,
      acceptance: {
        status: "accepted",
        items: [
          {
            id: "tests",
            text: "the test suite passes",
            state: "satisfied",
            check: {
              kind: "command",
              argv: [program, "--test", `tests/suite-${ref}.test.ts`],
              exitCode: 0,
            },
          },
        ],
        evidence: [`check tests: command \`${program} --test\` exited 0`],
        acceptedAt: 10 + index,
        acceptedRevision: 2,
        acceptedAttemptId: attemptId,
        decision: {
          kind: "parent_review",
          decidedAt: 10 + index,
          validatedRevision: 2,
          attemptId,
          reviews: [],
          machine: {
            required: 1,
            satisfied: 1,
            pending: 0,
            coverageComplete: true,
            coverageObserved: true,
          },
        },
      },
      contract: {
        hardConstraints: [`constraint-${ref}`],
        forbiddenTools: ["write tool"],
        shellQuarantine: false,
        commitPolicy: "never",
      },
    };
  });
  return {
    schemaVersion: ORCHESTRATOR_RUN_SCHEMA_VERSION,
    runId,
    title: "F02 ledger",
    phase: "completed",
    rows,
    createdAt: 1,
    updatedAt: 100,
  };
}

test("F02: missing executable restores all 11 rows, evidence and decisions losslessly", () => {
  const snapshot = elevenRowLedger("python");
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = "";
    const outcome = restoreOrchestratorRunOutcome(snapshot);
    assert.equal(outcome.kind, "restored");
    if (outcome.kind !== "restored") return;
    assert.equal(outcome.run.rows.length, 11);
    assert.deepEqual(
      outcome.run.rows.map((row) => row.ref),
      ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"],
    );
    assert.equal(outcome.run.phase, "completed");
    for (const [index, row] of outcome.run.rows.entries()) {
      assert.equal(row.acceptance.items.length, 1);
      assert.equal(row.acceptance.items[0]?.text, "the test suite passes");
      assert.deepEqual(row.acceptance.items[0]?.check, {
        kind: "command",
        argv: ["python", "--test", `tests/suite-${index + 1}.test.ts`],
        exitCode: 0,
      });
      assert.match(String(row.acceptance.items[0]?.unavailableReason), /python/);
      assert.equal(row.acceptance.evidence.length, 1);
      assert.equal(row.acceptance.acceptedAttemptId, `a-${index + 1}`);
      assert.equal(row.acceptance.decision?.attemptId, `a-${index + 1}`);
      assert.equal(row.attempts[0]?.attemptId, `a-${index + 1}`);
      assert.equal(row.attempts[0]?.report?.rowRef, String(index + 1));
      assert.deepEqual(row.contract.hardConstraints, [`constraint-${index + 1}`]);
      if (index > 0) assert.deepEqual(row.dependsOn, [String(index)]);
    }
  } finally {
    process.env.PATH = savedPath;
  }
});

test("F02: restoring after the executable returns clears the unavailable diagnostic", () => {
  const snapshot = elevenRowLedger("python");
  const savedPath = process.env.PATH;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-f02-bin-"));
  try {
    fs.writeFileSync(path.join(root, "python"), "#!/bin/sh\nexit 0\n", "utf8");
    process.env.PATH = root;
    const restored = restoreOrchestratorRun(snapshot);
    assert.ok(restored);
    assert.equal(restored.rows.length, 11);
    assert.equal(restored.rows[0]?.acceptance.items[0]?.unavailableReason, undefined);
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("F02: quoting, explicit paths, local scripts and Windows extensions are understood", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-f02-tools-"));
  try {
    const spacedDir = path.join(root, "my tools");
    fs.mkdirSync(spacedDir, { recursive: true });
    const tool = path.join(spacedDir, process.platform === "win32" ? "check.cmd" : "check");
    fs.writeFileSync(tool, "echo ok\n", "utf8");
    const quoted = `"${tool.replace(/\\/g, "/")}" --flag`;
    const parsed = parseAcceptanceCheck(
      { kind: "command", match: quoted, exitCode: 0 },
      { requireExecutable: true },
    );
    assert.equal(parsed?.kind, "command");
    assert.equal(
      acceptanceCheckUnavailableReason(parsed, root),
      undefined,
      "quoted explicit executable path resolves",
    );
    const script = path.join(root, "local.sh");
    fs.writeFileSync(script, "#!/bin/sh\nexit 0\n", "utf8");
    const explicit = parseAcceptanceCheck(
      { kind: "command", argv: [script, "--flag"], exitCode: 0 },
      { requireExecutable: true, cwd: root },
    );
    assert.equal(explicit?.kind, "command");
    // A relative explicit path resolves against the declared working dir.
    const relative = path.relative(root, script);
    const relativeParsed = parseAcceptanceCheck(
      { kind: "command", argv: [relative], exitCode: 0 },
      { requireExecutable: true, cwd: root },
    );
    assert.equal(relativeParsed?.kind, "command");
    // Missing executable is still refused at admission.
    assert.throws(
      () =>
        parseAcceptanceCheck(
          { kind: "command", argv: ["definitely-missing-tool-f02"], exitCode: 0 },
          { requireExecutable: true },
        ),
      /not an executable command/,
    );
    // Structural restore keeps it instead of dropping the row.
    const structural = parseAcceptanceCheck(
      { kind: "command", argv: ["definitely-missing-tool-f02", "--x"], exitCode: 0 },
      { requireExecutable: false },
    );
    assert.deepEqual(structural, {
      kind: "command",
      argv: ["definitely-missing-tool-f02", "--x"],
      exitCode: 0,
    });
    assert.match(
      String(acceptanceCheckUnavailableReason(structural, root)),
      /not available/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("F02: a malformed row in a multi-row ledger makes the run unreadable, never partial", () => {
  const snapshot = elevenRowLedger("python");
  (snapshot.rows[2] as { revision: number }).revision = -1;
  assert.equal(restoreOrchestratorRun(snapshot), undefined);
  const outcome = restoreOrchestratorRunOutcome(snapshot);
  assert.equal(outcome.kind, "unreadable");
});

test("F02: legacy v2 ledger with a persisted command check still restores", () => {
  const snapshot = elevenRowLedger("python");
  (snapshot as { schemaVersion: number }).schemaVersion =
    ORCHESTRATOR_RUN_LEGACY_SCHEMA_VERSION + 1;
  const restored = restoreOrchestratorRun(snapshot);
  assert.ok(restored);
  assert.equal(restored.rows.length, 11);
  assert.equal(restored.rows[0]?.acceptance.items[0]?.check?.kind, "command");
});
