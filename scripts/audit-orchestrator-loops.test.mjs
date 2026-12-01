#!/usr/bin/env node
/**
 * audit-orchestrator-loops.test.mjs — focused tests for the read-only auditor.
 *
 * Uses inline synthetic JSONL records shaped like the real session format
 * (message toolCall/toolResult, workflow-orchestrator-report custom_message,
 * and workflow-orchestrator-child-band/transcript custom entries). No test
 * reads the user's private absolute session path; CLI fixtures live in a
 * temporary directory and are removed afterwards.
 *
 *   node --test scripts/audit-orchestrator-loops.test.mjs
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BASELINE_CUTOFF,
  BASELINE_EXPECTATIONS,
  BAND_CUSTOM_TYPE,
  KICKOFF_CAP_CHARS,
  REPORT_CUSTOM_TYPE,
  TRANSCRIPT_CUSTOM_TYPE,
  buildAudit,
  classifyReport,
  classifySuggested,
  evaluateBaseline,
  normalizeUntil,
  parseReportRef,
  parseReportTodos,
  parseSessionText,
  parseToolCallStart,
  renderAuditText,
} from "./audit-orchestrator-loops.mjs";

const SCRIPT = fileURLToPath(new URL("./audit-orchestrator-loops.mjs", import.meta.url));
const DEFAULT_LINES = [
  "▸ read: C:/repo/file.ts",
  "▸ read ok",
  "▸ grep: pattern",
  "▸ grep ok",
  "▸ bash: echo skip",
  "▸ bash ok",
  "▸ workflow_todo: update",
  "▸ workflow_todo ok",
  "▸ write ok", // result-only projection: must not become a tool call
];

let seq = 0;
let callSeq = 0;

function resetIds() {
  seq = 0;
  callSeq = 0;
}

function record(type, timestamp, fields = {}) {
  return {
    type,
    id: `e${String((seq += 1)).padStart(8, "0")}`,
    parentId: null,
    timestamp,
    ...fields,
  };
}

function startSession(timestamp) {
  resetIds();
  return [
    {
      type: "session",
      version: 3,
      id: "sess-audit-fixture",
      timestamp,
      cwd: "C:/repo",
    },
  ];
}

function addMs(timestamp, ms) {
  return new Date(Date.parse(timestamp) + ms).toISOString();
}

function addMinutes(timestamp, minutes) {
  return addMs(timestamp, minutes * 60_000);
}

function addSeconds(timestamp, seconds) {
  return addMs(timestamp, seconds * 1_000);
}

function band(timestamp, ref, taskId, phase, total = 2) {
  return record("custom", timestamp, {
    customType: BAND_CUSTOM_TYPE,
    data: { runId: "run-audit", taskId, ref, total, phase },
  });
}

function transcript(timestamp, ref, taskId, lines) {
  return record("custom", timestamp, {
    customType: TRANSCRIPT_CUSTOM_TYPE,
    data: {
      runId: "run-audit",
      taskId,
      ref,
      total: 2,
      lines: lines.map((text) => ({ kind: "tool", text })),
    },
  });
}

function report(timestamp, ref, reportClass = "all-completed", suggested = null) {
  const todos =
    reportClass === "cancelled-no-open"
      ? "2/3 completed · 1 cancelled · 0 open"
      : reportClass === "open"
        ? "2/3 completed · 0 cancelled · 1 open"
        : "3/3 completed · 0 cancelled · 0 open";
  const advice =
    suggested ??
    (reportClass === "cancelled-no-open"
      ? "Complete with cancelled steps. Read them; accept unless they are in-scope work (then retry)."
      : "Complete. Mark the row done and dispatch the next row.");
  return record("custom_message", timestamp, {
    customType: REPORT_CUSTOM_TYPE,
    display: true,
    content: [
      `[ORCHESTRATOR CHILD REPORT — row ${ref}]`,
      "",
      "Status: settled",
      `Todos: ${todos}`,
      "Open: —",
      "Cancelled: —",
      `Suggested: ${advice}`,
    ].join("\n"),
  });
}

function addAttempt(
  events,
  {
    at,
    tool = "orchestrator_retry",
    rowRef = "1",
    instructionChars = 15_000,
    attemptId = `row-${rowRef}-attempt-${(callSeq += 1)}`,
    reportAt = null,
    reportClass = "all-completed",
    suggested = null,
    taskId = `row-${rowRef}`,
    lines = DEFAULT_LINES,
    withResult = true,
    resultAt = null,
  } = {},
) {
  callSeq += 1;
  const callId = `call-${callSeq}`;
  const args =
    tool === "orchestrator_continue"
      ? { rowRef, repair: "x".repeat(instructionChars) }
      : { rowRef, instructions: "x".repeat(instructionChars) };
  events.push(
    record("message", at, {
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: callId, name: tool, arguments: args }],
        timestamp: Date.parse(at),
      },
    }),
  );
  if (withResult) {
    const resultTimestamp = resultAt ?? addSeconds(at, 1);
    events.push(
      record("message", resultTimestamp, {
        message: {
          role: "toolResult",
          toolCallId: callId,
          toolName: tool,
          content: [{ type: "text", text: "ok" }],
          details: {
            runId: "run-audit",
            rowRef,
            attemptId,
            sessionId: `session-${attemptId}`,
            cwd: "C:/repo",
            recorded: true,
          },
          isError: false,
          timestamp: Date.parse(resultTimestamp),
        },
      }),
    );
  }
  events.push(band(addMs(at, 100), rowRef, taskId, "start"));
  events.push(transcript(addSeconds(at, 2), rowRef, taskId, lines));
  if (reportAt) {
    events.push(band(addMs(reportAt, -100), rowRef, taskId, "done"));
    events.push(report(reportAt, rowRef, reportClass, suggested));
  }
  return { callId, attemptId };
}

function jsonl(events) {
  return `${events.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

function mainSession() {
  const start = "2026-11-30T04:00:00.000Z";
  const events = startSession(start);
  addAttempt(events, {
    at: start,
    tool: "orchestrator_dispatch",
    rowRef: "1",
    instructionChars: 12_055,
    attemptId: "row-1-attempt-a",
    reportAt: addMinutes(start, 5),
    reportClass: "all-completed",
  });
  addAttempt(events, {
    at: addMinutes(start, 10),
    rowRef: "1",
    instructionChars: 10_148,
    attemptId: "row-1-attempt-b",
    reportAt: addMinutes(start, 15),
    reportClass: "cancelled-no-open",
  });
  addAttempt(events, {
    at: addMinutes(start, 20),
    rowRef: "1",
    instructionChars: 13_430,
    attemptId: "row-1-attempt-c",
    reportAt: addMinutes(start, 25),
    reportClass: "all-completed",
  });
  // Child task-local TODO activity after the report but before the parent's
  // next-row dispatch: it is not a parent acceptance call.
  events.push(
    transcript(addSeconds(addMinutes(start, 25), 30), "1", "row-1", [
      "▸ workflow_todo: done",
      "▸ workflow_todo ok",
    ]),
  );
  addAttempt(events, {
    at: addMinutes(start, 30),
    tool: "orchestrator_dispatch",
    rowRef: "2",
    instructionChars: 17_178,
    attemptId: "row-2-attempt-a",
    reportAt: addMinutes(start, 35),
    reportClass: "all-completed",
  });
  addAttempt(events, {
    at: addMinutes(start, 40),
    rowRef: "2",
    instructionChars: 15_500,
    attemptId: "row-2-attempt-b",
    reportAt: addMinutes(start, 45),
    reportClass: "open",
    suggested: "External blocker (policy). Do not re-dispatch; mark the row done.",
  });
  return events;
}

function cutoffSession() {
  const start = "2026-11-30T05:00:00.000Z";
  const events = startSession(start);
  addAttempt(events, {
    at: start,
    tool: "orchestrator_dispatch",
    rowRef: "1",
    instructionChars: 12_010,
    attemptId: "row-1-attempt-a",
    reportAt: addMinutes(start, 1),
  });
  addAttempt(events, {
    at: addMinutes(start, 2),
    rowRef: "1",
    instructionChars: 13_000,
    attemptId: "row-1-attempt-b",
    reportAt: addMinutes(start, 3),
  });
  return events;
}

/** Build exactly the approved 2-row / 17-call / 16-report snapshot. */
function baselineSession() {
  const start = "2026-11-30T04:00:00.000Z";
  const events = startSession(start);
  let attempt = 0;
  const call = (at, tool, rowRef, instructionChars, reportAt, reportClass) => {
    attempt += 1;
    addAttempt(events, {
      at,
      tool,
      rowRef,
      instructionChars,
      attemptId: `row-${rowRef}-attempt-${attempt}`,
      reportAt,
      reportClass,
      taskId: `row-${rowRef}`,
    });
  };

  call(start, "orchestrator_dispatch", "1", 12_055, addMinutes(start, 5), "all-completed");
  call(addMinutes(start, 10), "orchestrator_retry", "1", 10_148, addMinutes(start, 15), "cancelled-no-open");
  call(addMinutes(start, 20), "orchestrator_retry", "1", 13_430, addMinutes(start, 25), "all-completed");
  call(addMinutes(start, 30), "orchestrator_dispatch", "2", 17_178, addMinutes(start, 35), "all-completed");

  for (let index = 0; index < 12; index += 1) {
    const at = addMinutes(start, 40 + index * 10);
    call(
      at,
      "orchestrator_retry",
      "2",
      15_000 + index,
      addMinutes(at, 5),
      index === 0 ? "cancelled-no-open" : "all-completed",
    );
  }
  // 13th row-2 retry: exactly at the cutoff, result and any report after it.
  addAttempt(events, {
    at: BASELINE_CUTOFF,
    tool: "orchestrator_retry",
    rowRef: "2",
    instructionChars: 12_994,
    attemptId: "row-2-attempt-cutoff",
    taskId: "row-2",
    resultAt: addMs(BASELINE_CUTOFF, 1),
  });
  return events;
}

function auditFor(events, options = {}) {
  return buildAudit(parseSessionText(jsonl(events), options));
}

function withTempSession(text, fn) {
  const directory = mkdtempSync(path.join(tmpdir(), "audit-orchestrator-loops-"));
  const file = path.join(directory, "session.jsonl");
  try {
    writeFileSync(file, text, "utf8");
    return fn(file, directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 30_000,
  });
}

// ── pure report/display parsing ────────────────────────────────────────────

test("report fields classify completed, cancelled, open and malformed lists", () => {
  assert.deepEqual(
    parseReportTodos("Todos: 4/4 completed · 0 cancelled · 0 open"),
    { completed: 4, total: 4, cancelled: 0, open: 0 },
  );
  assert.equal(classifyReport({ completed: 4, total: 4, cancelled: 0, open: 0 }), "all-completed");
  assert.equal(
    classifyReport({ completed: 2, total: 3, cancelled: 1, open: 0 }),
    "cancelled-no-open",
  );
  assert.equal(classifyReport({ completed: 2, total: 3, cancelled: 0, open: 1 }), "open");
  assert.equal(classifyReport(null), "unknown");
  assert.equal(classifyReport({ completed: 1, total: 3, cancelled: 1, open: 1 }), "open");
});

test("Suggested advice is reduced to a bounded kind, never echoed", () => {
  assert.equal(classifySuggested("Complete. Mark the row done and dispatch the next row."), "complete");
  assert.equal(
    classifySuggested("Complete with cancelled steps. Read them; accept unless…"),
    "complete-with-cancelled",
  );
  assert.equal(
    classifySuggested("External blocker (policy). Do not re-dispatch; mark the row done."),
    "external-blocker",
  );
  assert.equal(classifySuggested(""), "missing");
  assert.equal(classifySuggested("Something else entirely"), "other");
});

test("report row ref comes from the actual report header", () => {
  assert.equal(parseReportRef("[ORCHESTRATOR CHILD REPORT — row 2]\n\nStatus: settled"), "2");
  assert.equal(parseReportRef("no header here"), null);
});

test("tool-call starts are counted once and result projections are ignored", () => {
  assert.equal(parseToolCallStart("▸ read: C:/repo/file.ts"), "read");
  assert.equal(parseToolCallStart("▸ workflow_todo: update"), "workflow_todo");
  assert.equal(parseToolCallStart("▸ read ok"), null);
  assert.equal(parseToolCallStart("▸ write failed"), null);
  assert.equal(parseToolCallStart("model → provider/model"), null);
});

// ── actual record shapes, identities, outcomes ─────────────────────────────

test("audit reads parent calls, confirmed attempts, reports and display entries", () => {
  const audit = auditFor(mainSession());
  assert.equal(audit.totals.rows, 2);
  assert.equal(audit.totals.parentCalls, 5);
  assert.equal(audit.totals.dispatchCalls, 2);
  assert.equal(audit.totals.retryCalls, 3);
  assert.equal(audit.totals.parentDispatchRepairCalls, 5);
  assert.equal(audit.totals.identity.requestedWorkCalls, 5);
  assert.equal(audit.totals.identity.confirmedAttempts, 5);
  assert.equal(audit.totals.identity.missingAttempts, 0);
  assert.equal(audit.totals.instructions.total, 5);
  assert.equal(audit.totals.instructions.aboveCap, 4);
  assert.equal(audit.totals.instructions.atOrBelowCap, 1);
  assert.equal(audit.totals.instructions.minChars, 10_148);
  assert.equal(audit.totals.instructions.maxChars, 17_178);
  assert.equal(audit.totals.reports.total, 5);
  assert.equal(audit.totals.reports.allCompleted, 3);
  assert.equal(audit.totals.reports.cancelledNoOpen, 1);
  assert.equal(audit.totals.reports.open, 1);
  assert.deepEqual(audit.totals.reports.suggestedKinds, {
    complete: 3,
    "complete-with-cancelled": 1,
    "external-blocker": 1,
  });
  assert.equal(audit.totals.reports.outcomes["accepted-inferred-next-row"], 1);
  assert.equal(audit.totals.reports.outcomes["repair-retry-inferred"], 3);
  assert.equal(audit.totals.reports.outcomes["open-unknown"], 1);

  assert.equal(audit.rows.length, 2);
  const row1 = audit.rows[0];
  assert.equal(row1.ref, "1");
  assert.deepEqual(row1.taskIds, ["row-1"]);
  assert.deepEqual(row1.identity.attemptIds, [
    "row-1-attempt-a",
    "row-1-attempt-b",
    "row-1-attempt-c",
  ]);
  assert.equal(row1.identity.missing, 0);
  assert.equal(row1.instructions.aboveCap, 2);
  assert.equal(row1.reports.cancelledNoOpen, 1);
  assert.equal(row1.reports.accepted, 1);
  assert.equal(row1.reports.repaired, 2);
  assert.equal(row1.reports.openOutcome, 0);

  const row2 = audit.rows[1];
  assert.equal(row2.ref, "2");
  assert.deepEqual(row2.taskIds, ["row-2"]);
  assert.equal(row2.identity.requested, 2);
  assert.deepEqual(row2.identity.attemptIds, ["row-2-attempt-a", "row-2-attempt-b"]);
  assert.equal(row2.reports.openClass, 1);
  assert.equal(row2.reports.openOutcome, 1);
  // The row taskId is reused; it is not used as an attemptId.
  assert.ok(!row2.identity.attemptIds.includes("row-2"));
});

test("child tool counts use start lines only and do not double-count projections", () => {
  const audit = auditFor(mainSession());
  assert.equal(audit.totals.display.toolCallStarts, 21);
  assert.deepEqual(audit.totals.childToolCalls, {
    bash: 5,
    grep: 5,
    read: 5,
    workflow_todo: 6,
  });
  const row1 = audit.rows[0];
  assert.deepEqual(row1.attempts[2].childToolCalls, {
    bash: 1,
    grep: 1,
    read: 1,
    workflow_todo: 2,
  });
  assert.equal(audit.totals.display.transcriptEntries, 6);
  assert.equal(audit.totals.display.observedStartBands, 5);
});

test("parent acceptance is inferred only from the next parent call, not child TODOs", () => {
  const audit = auditFor(mainSession());
  const row1Reports = audit.reports.filter((entry) => entry.ref === "1");
  assert.equal(row1Reports.length, 3);
  assert.equal(row1Reports[0].outcome, "repair-retry-inferred");
  assert.equal(row1Reports[1].outcome, "repair-retry-inferred");
  assert.equal(row1Reports[2].outcome, "accepted-inferred-next-row");
  assert.equal(row1Reports[2].outcomeBasis, "inferred-next-parent-call");
  assert.equal(audit.totals.parentCalls, 5, "child workflow_todo entries are not parent calls");
  assert.equal(
    audit.rows[0].attempts[2].childToolCalls.workflow_todo,
    2,
    "child TODO activity is attributed to the child, never to parent acceptance",
  );
});

test("reports with cancelled/no-open and open lists are distinguished", () => {
  const audit = auditFor(mainSession());
  const cancelled = audit.reports.find((entry) => entry.classification === "cancelled-no-open");
  const open = audit.reports.find((entry) => entry.classification === "open");
  assert.ok(cancelled);
  assert.equal(cancelled.suggestedKind, "complete-with-cancelled");
  assert.ok(open);
  assert.equal(open.suggestedKind, "external-blocker");
});

// ── cutoff semantics ──────────────────────────────────────────────────────

test("cutoff is inclusive at the exact instant and later appends are excluded", () => {
  const events = cutoffSession();
  const start = "2026-11-30T05:00:00.000Z";
  const firstReportAt = addMinutes(start, 1);
  const inclusive = auditFor(events, { until: firstReportAt });
  assert.equal(inclusive.reports.length, 1);
  assert.equal(inclusive.parentCalls.length, 1);
  assert.equal(inclusive.later.parentCalls.orchestrator_retry, 1);
  assert.equal(inclusive.later.reports, 1);
  assert.ok(inclusive.later.entries > 0);
  assert.equal(inclusive.cutoff.until, firstReportAt);

  const exclusive = auditFor(events, { until: addMs(firstReportAt, -1) });
  assert.equal(exclusive.reports.length, 0);
  assert.equal(exclusive.later.reports, 2);
});

test("a call at the cutoff with its result after it is flagged, not invented", () => {
  const events = cutoffSession();
  const start = "2026-11-30T05:00:00.000Z";
  const audit = auditFor(events, { until: start });
  assert.equal(audit.parentCalls.length, 1);
  assert.equal(audit.parentCalls[0].resultObserved, false);
  assert.equal(audit.parentCalls[0].attemptId, null);
  assert.equal(audit.parentCalls[0].resultAfterCutoff, addSeconds(start, 1));
  assert.equal(audit.totals.identity.requestedWorkCalls, 1);
  assert.equal(audit.totals.identity.confirmedAttempts, 0);
  assert.equal(audit.totals.identity.missingAttempts, 1);
  assert.ok(
    audit.diagnostics.some((entry) => entry.kind === "missing-confirmed-attempt-identity"),
  );
});

test("normalizeUntil rejects malformed timestamps and canonicalises the rest", () => {
  assert.equal(normalizeUntil(BASELINE_CUTOFF), BASELINE_CUTOFF);
  assert.equal(
    normalizeUntil("2026-11-30T12:49:15.305+00:00"),
    "2026-11-30T12:49:15.305Z",
  );
  for (const value of ["", "yesterday", "2026-11-30T12:49:15", "2026-11-30 12:49:15Z"]) {
    assert.throws(() => normalizeUntil(value), /--until/);
  }
});

// ── malformed input and determinism ───────────────────────────────────────

test("malformed JSONL is reported as a parse issue, never silently skipped", () => {
  const valid = JSON.stringify({
    type: "session",
    version: 3,
    id: "s",
    timestamp: "2026-11-30T04:00:00.000Z",
  });
  const parsed = parseSessionText(`${valid}\n{"type":"message"`);
  assert.equal(parsed.issues.length, 1);
  assert.equal(parsed.issues[0].kind, "truncated-final-line");
  assert.equal(parsed.records.length, 1);

  const invalidTimestamp = parseSessionText(
    `${valid}\n${JSON.stringify({ type: "message", timestamp: "not-a-date" })}\n`,
  );
  assert.equal(invalidTimestamp.issues.length, 1);
  assert.equal(invalidTimestamp.issues[0].kind, "invalid-entry-timestamp");
});

test("audit and text rendering are deterministic", () => {
  const first = auditFor(mainSession());
  const second = auditFor(mainSession());
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(
    renderAuditText(first, "session.jsonl"),
    renderAuditText(second, "session.jsonl"),
  );
});

// ── fixed baseline ───────────────────────────────────────────────────────

test("baseline asserts the approved fixed cutoff snapshot", () => {
  const audit = auditFor(baselineSession(), { until: BASELINE_CUTOFF });
  assert.deepEqual(
    {
      rows: audit.totals.rows,
      dispatchCalls: audit.totals.dispatchCalls,
      retryCalls: audit.totals.retryCalls,
      parentDispatchRepairCalls: audit.totals.parentDispatchRepairCalls,
      instructionsAboveCap: audit.totals.instructions.aboveCap,
      reports: audit.totals.reports.total,
      reportsAllCompleted: audit.totals.reports.allCompleted,
      reportsCancelledNoOpen: audit.totals.reports.cancelledNoOpen,
    },
    BASELINE_EXPECTATIONS,
  );
  const result = evaluateBaseline(audit, { until: BASELINE_CUTOFF });
  assert.equal(result.ok, true, result.problems.join("; "));
  assert.ok(result.checks.every((check) => check.ok));
  assert.equal(audit.totals.identity.missingAttempts, 1, "cutoff call result is out of scope");
  assert.deepEqual(audit.later.parentCalls, {});
  assert.equal(audit.later.entries, 3, "result, start band and transcript are after the cutoff");
  assert.equal(audit.later.bandEntries, 1);
  assert.equal(audit.later.transcriptEntries, 1);
});

test("baseline refuses to silently use the full file or a different cutoff", () => {
  const audit = auditFor(baselineSession(), { until: BASELINE_CUTOFF });
  const missing = evaluateBaseline(audit, {});
  assert.equal(missing.ok, false);
  assert.match(missing.problems.join(" "), /requires an explicit --until/);

  const wrong = evaluateBaseline(audit, { until: "2026-11-30T12:49:15.306Z" });
  assert.equal(wrong.ok, false);
  assert.match(wrong.problems.join(" "), /only applies to the fixed cutoff/);

  const short = auditFor(baselineSession(), { until: addMinutes("2026-11-30T04:00:00.000Z", 40) });
  const mismatch = evaluateBaseline(short, { until: BASELINE_CUTOFF });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.checks.some((check) => check.name === "reports" && !check.ok));
});

// ── CLI contract ──────────────────────────────────────────────────────────

test("CLI --help exits 0 and documents cutoff, baseline and read-only limits", () => {
  const result = runCli(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage:/);
  assert.match(result.stdout, /--until/);
  assert.match(result.stdout, /--baseline/);
  assert.match(result.stdout, /No writes, no SDK\/session instantiation/);
});

test("CLI rejects missing arguments, invalid cutoffs and unknown options", () => {
  const missingFile = runCli([]);
  assert.equal(missingFile.status, 2);
  assert.match(missingFile.stderr, /session JSONL path is required/);

  const missingUntil = runCli(["session.jsonl", "--baseline"]);
  assert.equal(missingUntil.status, 2);
  assert.match(missingUntil.stderr, /requires an explicit --until/);

  const badUntil = runCli(["session.jsonl", "--until", "tomorrow"]);
  assert.equal(badUntil.status, 2);
  assert.match(badUntil.stderr, /--until/);

  const unknown = runCli(["session.jsonl", "--wat"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown option/);
});

test("CLI reads a local fixture deterministically and returns JSON", () => {
  const text = jsonl(mainSession());
  withTempSession(text, (file) => {
    const first = runCli([file, "--json"]);
    const second = runCli([file, "--json"]);
    assert.equal(first.status, 0);
    assert.equal(second.status, 0);
    assert.equal(first.stdout, second.stdout);
    const audit = JSON.parse(first.stdout);
    assert.equal(audit.totals.rows, 2);
    assert.equal(audit.totals.reports.total, 5);
    assert.equal(audit.readOnly, true);
  });
});

test("CLI baseline passes for the synthetic snapshot and fails on wrong cutoff", () => {
  const text = jsonl(baselineSession());
  withTempSession(text, (file) => {
    const pass = runCli([file, "--until", BASELINE_CUTOFF, "--baseline"]);
    assert.equal(pass.status, 0, pass.stderr);
    assert.match(pass.stdout, /Overall: PASS/);
    assert.match(pass.stdout, /PASS reportsAllCompleted: expected 14, actual 14/);

    const wrong = runCli([file, "--until", "2026-11-30T12:49:15.306Z", "--baseline"]);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stdout, /Overall: FAIL/);
    assert.match(wrong.stdout, /only applies to the fixed cutoff/);
  });
});

test("CLI returns nonzero for unreadable and malformed inputs", () => {
  const missing = runCli(["C:/repo/does-not-exist/session.jsonl"]);
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /cannot read session file/);

  withTempSession('{"type":"session"\n', (file) => {
    const malformed = runCli([file]);
    assert.equal(malformed.status, 3);
    assert.match(malformed.stderr, /parse issue/);
  });
});
