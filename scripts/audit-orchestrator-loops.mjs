#!/usr/bin/env node
/**
 * audit-orchestrator-loops.mjs — read-only audit of an Orchestrator session.
 *
 * Usage:
 *   node scripts/audit-orchestrator-loops.mjs <session.jsonl> [options]
 *
 * Options:
 *   --until <ISO timestamp>  Inclusive cutoff. Only entries with an entry
 *                            timestamp at or before this instant are counted.
 *                            Entries appended later are summarised separately.
 *   --baseline               Assert the approved fixed snapshot. Requires
 *                            --until 2026-11-30T12:49:15.305Z exactly (same
 *                            instant; the comparison is canonical ISO). It is
 *                            never silently applied to the growing full file.
 *   --json                   Print the deterministic audit object as JSON.
 *   --help, -h               Print this header and exit 0.
 *
 * Exit codes:
 *   0  audit printed (and baseline passed, when requested)
 *   1  baseline assertion mismatch
 *   2  invalid CLI arguments/cutoff
 *   3  unreadable input or JSONL parse error
 *
 * What it reads:
 *   Pi session JSONL only. The script never instantiates a session/SDK, never
 *   calls a provider/model/tool, and never writes to the audited file or its
 *   profile. It reads ordinary `message` toolCall blocks (parent calls),
 *   `toolResult.details` (confirmed attempt identities), `custom_message`
 *   entries with customType `workflow-orchestrator-report`, and the display-only
 *   `custom` entries `workflow-orchestrator-child-band` / `...-child-transcript`.
 *
 * What it deliberately separates:
 *   - requested parent calls (`orchestrator_dispatch`/`retry`/`continue`/...)
 *   - confirmed attempt identities from toolResult details (a row taskId such
 *     as `row-2` is reused across attempts and is NOT an attemptId)
 *   - observed display start bands (not one per attempt; they can repeat)
 *   - display transcript entries and their tool-call start lines (call lines
 *     are counted; `ok`/`failed` result projections are not double-counted)
 *   - wall-clock gaps (reported as such, never as proven active compute)
 *
 * Instruction length is the parent `instructions` argument only. It is not the
 * assembled kickoff size: the child contract adds identity, workspace, protocol
 * and repair framing before comparing the whole kickoff with the 12,000-char
 * cap. An instruction can therefore be below 12,000 while its kickoff is not,
 * or above it while the assembled kickoff is the authoritative admission check.
 *
 * Deterministic: output depends only on the file bytes and the cutoff. No
 * clocks, random values, locale formatting or writes are used.
 *
 * Tests: node --test scripts/audit-orchestrator-loops.test.mjs
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const KICKOFF_CAP_CHARS = 12_000;
export const BASELINE_CUTOFF = "2026-11-30T12:49:15.305Z";

export const BASELINE_EXPECTATIONS = Object.freeze({
  rows: 2,
  dispatchCalls: 2,
  retryCalls: 15,
  parentDispatchRepairCalls: 17,
  instructionsAboveCap: 16,
  reports: 16,
  reportsAllCompleted: 14,
  reportsCancelledNoOpen: 2,
});

export const REPORT_CUSTOM_TYPE = "workflow-orchestrator-report";
export const BAND_CUSTOM_TYPE = "workflow-orchestrator-child-band";
export const TRANSCRIPT_CUSTOM_TYPE = "workflow-orchestrator-child-transcript";

const PARENT_ACTION_TOOLS = new Set([
  "orchestrator_dispatch",
  "orchestrator_retry",
  "orchestrator_continue",
  "orchestrator_accept",
  "orchestrator_abort",
]);
const PARENT_DISPATCH_REPAIR_TOOLS = new Set([
  "orchestrator_dispatch",
  "orchestrator_retry",
]);
const PARENT_WORK_TOOLS = new Set([
  "orchestrator_dispatch",
  "orchestrator_retry",
  "orchestrator_continue",
]);
const PARENT_TOOL_NAMES = new Set([
  ...PARENT_ACTION_TOOLS,
  "orchestrator_status",
  "orchestrator_start",
]);

const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const USAGE = `Read-only Orchestrator session audit

Usage:
  node scripts/audit-orchestrator-loops.mjs <session.jsonl> [options]

Options:
  --until <ISO timestamp>  Inclusive cutoff; later append-only events are
                           summarised separately, never counted in the snapshot.
                           Example: --until 2026-11-30T12:49:15.305Z
  --baseline               Assert the approved fixed snapshot. Requires
                           --until 2026-11-30T12:49:15.305Z.
  --json                   Print the deterministic audit object as JSON.
  --help, -h               Print this help and exit 0.

Exit codes: 0 ok, 1 baseline mismatch, 2 invalid arguments, 3 read/parse error.

No writes, no SDK/session instantiation, no provider/network/model actions.
Instruction lengths are the parent instruction argument only, not the whole
assembled kickoff (the 12000-char cap applies to the assembled kickoff).
`;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
    this.exitCode = 2;
  }
}

class ReadError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReadError";
    this.exitCode = 3;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function compareText(a, b) {
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function compareRefs(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return compareText(a, b);
}

function compareEvents(a, b) {
  return a.timeMs - b.timeMs || a.line - b.line;
}

function uniqueSorted(values, compare = compareText) {
  return [...new Set(values)].sort(compare);
}

function canonicalTimestamp(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Validate an ISO timestamp and return the canonical UTC representation. */
export function normalizeUntil(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new UsageError("--until needs an ISO timestamp, e.g. 2026-11-30T12:49:15.305Z");
  }
  const raw = value.trim();
  if (!ISO_TIMESTAMP_RE.test(raw)) {
    throw new UsageError(
      `--until must be an ISO timestamp with a timezone, got ${JSON.stringify(value)}`,
    );
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new UsageError(`--until is not a valid instant: ${JSON.stringify(value)}`);
  }
  return new Date(ms).toISOString();
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => isObject(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function pickField(text, label) {
  const match = text.match(new RegExp(`^${label}:\\s*(.*)$`, "m"));
  return match ? match[1].trim() : null;
}

/** Parse the report's deterministic `Todos:` line; null when malformed. */
export function parseReportTodos(text) {
  const match = String(text ?? "").match(
    /^Todos:\s*(\d+)\/(\d+)\s+completed\s*(?:·|\||-)\s*(\d+)\s+cancelled\s*(?:·|\||-)\s*(\d+)\s+open/m,
  );
  if (!match) return null;
  return {
    completed: Number(match[1]),
    total: Number(match[2]),
    cancelled: Number(match[3]),
    open: Number(match[4]),
  };
}

/** A report classification derived only from its deterministic Todos line. */
export function classifyReport(todos) {
  if (!todos) return "unknown";
  if (todos.open > 0) return "open";
  if (todos.cancelled > 0) return "cancelled-no-open";
  if (todos.total > 0 && todos.completed === todos.total) return "all-completed";
  return "other";
}

/** Suggested advice is bounded to a kind; arbitrary prose is never emitted. */
export function classifySuggested(text) {
  if (!text) return "missing";
  const lower = text.toLowerCase();
  if (lower.startsWith("complete with cancelled")) return "complete-with-cancelled";
  if (lower.startsWith("complete")) return "complete";
  if (lower.includes("external blocker") || lower.includes("do not re-dispatch")) {
    return "external-blocker";
  }
  return "other";
}

/** Extract the row ref from the report's first `[ORCHESTRATOR CHILD REPORT — row N]`. */
export function parseReportRef(text) {
  const match = String(text ?? "").match(
    /\[ORCHESTRATOR CHILD REPORT[^\]]*?\brow\s+([^\]\s]+)\s*\]/i,
  );
  return match ? match[1] : null;
}

/** Count only tool-call start lines; `ok`/`failed` result projections are ignored. */
export function parseToolCallStart(text) {
  const match = String(text ?? "").match(/^▸\s+([A-Za-z][A-Za-z0-9_-]*)\s*:/);
  return match ? match[1] : null;
}

/**
 * Parse JSONL bytes into timestamped records. Pure: no I/O, no writes.
 * Every invalid/truncated line is reported as a parse issue.
 */
export function parseSessionText(text, options = {}) {
  const until = options.until == null ? null : normalizeUntil(options.until);
  const cutoffMs = until == null ? null : Date.parse(until);
  const source = typeof text === "string" ? text : String(text ?? "");
  const lines = source.split(/\r?\n/);
  const records = [];
  const issues = [];
  let blankLines = 0;
  let session = null;

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (!raw.trim()) {
      blankLines += 1;
      continue;
    }
    const line = index + 1;
    let entry;
    try {
      entry = JSON.parse(raw);
    } catch (error) {
      const isFinal = index === lines.length - 1;
      issues.push({
        line,
        kind: isFinal ? "truncated-final-line" : "invalid-json",
        detail: String(error?.message ?? error).slice(0, 160),
      });
      continue;
    }
    if (!isObject(entry)) {
      issues.push({ line, kind: "invalid-entry", detail: "entry is not a JSON object" });
      continue;
    }
    if (typeof entry.type !== "string" || !entry.type) {
      issues.push({ line, kind: "missing-entry-type", detail: "entry.type is missing" });
      continue;
    }
    const timeMs = Date.parse(entry.timestamp);
    if (!Number.isFinite(timeMs)) {
      issues.push({
        line,
        kind: "invalid-entry-timestamp",
        detail: `entry.timestamp is not an ISO instant: ${JSON.stringify(entry.timestamp)}`,
      });
      continue;
    }
    if (entry.type === "session" && !session) session = entry;
    records.push({ entry, line, timeMs });
  }

  const afterCutoff =
    cutoffMs == null ? 0 : records.filter((record) => record.timeMs > cutoffMs).length;

  return {
    sourceLength: source.length,
    totalLines: lines.length,
    blankLines,
    session,
    records,
    issues,
    cutoff: until,
    cutoffMs,
    afterCutoff,
  };
}

/** Read a session file as bytes. The file is opened read-only and never written. */
export function parseSessionFile(filePath, options = {}) {
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    throw new ReadError(
      `cannot read session file ${JSON.stringify(filePath)}: ${String(error?.message ?? error)}`,
    );
  }
  return parseSessionText(text, options);
}

function messageOf(record) {
  return record.entry.type === "message" && isObject(record.entry.message)
    ? record.entry.message
    : null;
}

function detailsOf(record) {
  const message = messageOf(record);
  return message && isObject(message.details) ? message.details : null;
}

function taskIdToRef(taskId) {
  const match = String(taskId ?? "").match(/^row-(.+)$/);
  return match ? match[1] : null;
}

function reportText(record) {
  if (record.entry.type === "custom_message") return contentToText(record.entry.content);
  const message = messageOf(record);
  if (message?.role === "custom") return contentToText(message.content);
  return "";
}

function isEmptyCounts(counts) {
  return !counts || Object.keys(counts).length === 0;
}

function addCount(counts, key, amount = 1) {
  if (!key) return;
  counts[key] = (Object.hasOwn(counts, key) ? counts[key] : 0) + amount;
}

function isAfterEvent(event, other) {
  return event.timeMs > other.timeMs || (event.timeMs === other.timeMs && event.line > other.line);
}

function latestCallBefore(calls, event) {
  let found = null;
  for (const call of calls) {
    if (!isAfterEvent(call, event)) found = call;
    else break;
  }
  return found;
}

function firstCallAfter(calls, event) {
  for (const call of calls) {
    if (isAfterEvent(call, event)) return call;
  }
  return null;
}

/** Build the deterministic audit object from parsed records. */
export function buildAudit(parsed) {
  const cutoffMs = parsed.cutoffMs;
  const inScope =
    cutoffMs == null
      ? parsed.records
      : parsed.records.filter((record) => record.timeMs <= cutoffMs);
  const later =
    cutoffMs == null
      ? []
      : parsed.records.filter((record) => record.timeMs > cutoffMs);

  const diagnostics = [];
  if (!parsed.session) {
    diagnostics.push({ kind: "missing-session-header", line: null });
  }

  const resultsByCallId = new Map();
  for (const record of inScope) {
    const message = messageOf(record);
    if (message?.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
    resultsByCallId.set(message.toolCallId, record);
  }
  const laterResultsByCallId = new Map();
  for (const record of later) {
    const message = messageOf(record);
    if (message?.role !== "toolResult" || typeof message.toolCallId !== "string") continue;
    laterResultsByCallId.set(message.toolCallId, record);
  }

  const parentCalls = [];
  const laterParentCalls = [];
  const runIds = [];
  const collectCalls = (records, target, laterResults) => {
    for (const record of records) {
      const message = messageOf(record);
      if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (!isObject(block) || block.type !== "toolCall" || typeof block.name !== "string") {
          continue;
        }
        if (!PARENT_TOOL_NAMES.has(block.name)) continue;
        const args = isObject(block.arguments) ? block.arguments : {};
        const result =
          (typeof block.id === "string" ? resultsByCallId.get(block.id) : undefined) ??
          null;
        const laterResult =
          (typeof block.id === "string" ? laterResults.get(block.id) : undefined) ?? null;
        const details = result ? detailsOf(result) : null;
        const laterDetails = laterResult ? detailsOf(laterResult) : null;
        const rowRef =
          args.rowRef != null
            ? String(args.rowRef)
            : details?.rowRef != null
              ? String(details.rowRef)
              : null;
        const instruction =
          typeof args.instructions === "string"
            ? args.instructions
            : typeof args.repair === "string"
              ? args.repair
              : null;
        if (typeof details?.runId === "string") runIds.push(details.runId);
        target.push({
          line: record.line,
          at: canonicalTimestamp(record.timeMs),
          timeMs: record.timeMs,
          tool: block.name,
          rowRef,
          instructionChars: instruction == null ? null : instruction.length,
          instructionKind:
            typeof args.instructions === "string"
              ? "instructions"
              : typeof args.repair === "string"
                ? "repair"
                : null,
          aboveCap:
            instruction != null && instruction.length > KICKOFF_CAP_CHARS,
          resultAt: result ? canonicalTimestamp(result.timeMs) : null,
          resultObserved: Boolean(result),
          resultIsError: result ? messageOf(result)?.isError === true : null,
          resultRecorded: details?.recorded === true,
          attemptId:
            typeof details?.attemptId === "string" && details.attemptId
              ? details.attemptId
              : null,
          sessionId:
            typeof details?.sessionId === "string" && details.sessionId
              ? details.sessionId
              : null,
          resultAfterCutoff: laterResult
            ? canonicalTimestamp(laterResult.timeMs)
            : null,
          resultAfterCutoffAttemptId:
            typeof laterDetails?.attemptId === "string" && laterDetails.attemptId
              ? laterDetails.attemptId
              : null,
        });
      }
    }
  };
  collectCalls(inScope, parentCalls, laterResultsByCallId);
  collectCalls(later, laterParentCalls, new Map());

  parentCalls.sort(compareEvents);
  laterParentCalls.sort(compareEvents);

  const workCalls = parentCalls.filter((call) => PARENT_WORK_TOOLS.has(call.tool));
  for (const call of workCalls) {
    if (call.attemptId) continue;
    diagnostics.push({
      kind: "missing-confirmed-attempt-identity",
      line: call.line,
      detail: call.resultAfterCutoff
        ? `toolResult is after the cutoff (${call.resultAfterCutoff}); attemptId not counted`
        : "no toolResult in scope",
    });
  }

  const reports = [];
  for (const record of inScope) {
    const type =
      record.entry.type === "custom_message"
        ? record.entry.customType
        : messageOf(record)?.role === "custom"
          ? messageOf(record)?.customType
          : null;
    if (type !== REPORT_CUSTOM_TYPE) continue;
    const text = reportText(record);
    const todos = parseReportTodos(text);
    const suggestedText = pickField(text, "Suggested");
    const ref = parseReportRef(text);
    reports.push({
      line: record.line,
      at: canonicalTimestamp(record.timeMs),
      timeMs: record.timeMs,
      ref,
      status: pickField(text, "Status"),
      todos,
      classification: classifyReport(todos),
      suggestedKind: classifySuggested(suggestedText),
      contentChars: text.length,
    });
    if (!ref) {
      diagnostics.push({ kind: "missing-report-row-ref", line: record.line });
    }
    if (!todos) {
      diagnostics.push({ kind: "unparseable-report-todos", line: record.line });
    }
  }
  reports.sort(compareEvents);

  const actionCalls = parentCalls.filter((call) => PARENT_ACTION_TOOLS.has(call.tool));
  for (const report of reports) {
    const next = firstCallAfter(actionCalls, report);
    report.nextParentCall = next
      ? { tool: next.tool, rowRef: next.rowRef, at: next.at, line: next.line }
      : null;
    if (!next) {
      report.outcome = "open-unknown";
      report.outcomeBasis = "none";
      continue;
    }
    if (next.tool === "orchestrator_accept") {
      report.outcome = "accepted-explicit";
      report.outcomeBasis = "explicit-parent-accept";
      continue;
    }
    if (next.tool === "orchestrator_abort") {
      report.outcome = "aborted";
      report.outcomeBasis = "explicit-parent-abort";
      continue;
    }
    if (next.tool === "orchestrator_retry" || next.tool === "orchestrator_continue") {
      report.outcome =
        next.rowRef == null || report.ref == null || next.rowRef === report.ref
          ? "repair-retry-inferred"
          : "next-action-other-row";
      report.outcomeBasis = "inferred-next-parent-call";
      continue;
    }
    if (next.tool === "orchestrator_dispatch") {
      report.outcome =
        next.rowRef != null && report.ref != null && next.rowRef !== report.ref
          ? "accepted-inferred-next-row"
          : "redispatch-same-row-inferred";
      report.outcomeBasis = "inferred-next-parent-call";
      continue;
    }
    report.outcome = "open-unknown";
    report.outcomeBasis = "none";
  }

  const bands = [];
  const transcripts = [];
  const taskIdMap = new Map();
  for (const record of inScope) {
    if (record.entry.type !== "custom") continue;
    const data = isObject(record.entry.data) ? record.entry.data : {};
    if (record.entry.customType === BAND_CUSTOM_TYPE) {
      const ref =
        data.ref != null
          ? String(data.ref)
          : (data.taskId != null ? taskIdMap.get(String(data.taskId)) : null) ??
            taskIdToRef(data.taskId);
      if (data.taskId != null && ref != null) taskIdMap.set(String(data.taskId), ref);
      bands.push({
        line: record.line,
        at: canonicalTimestamp(record.timeMs),
        timeMs: record.timeMs,
        ref,
        taskId: data.taskId == null ? null : String(data.taskId),
        phase: typeof data.phase === "string" ? data.phase : null,
        hasDetail: typeof data.detail === "string" && data.detail.length > 0,
      });
    } else if (record.entry.customType === TRANSCRIPT_CUSTOM_TYPE) {
      const ref =
        data.ref != null
          ? String(data.ref)
          : (data.taskId != null ? taskIdMap.get(String(data.taskId)) : null) ??
            taskIdToRef(data.taskId);
      if (data.taskId != null && ref != null) taskIdMap.set(String(data.taskId), ref);
      transcripts.push({
        line: record.line,
        at: canonicalTimestamp(record.timeMs),
        timeMs: record.timeMs,
        ref,
        taskId: data.taskId == null ? null : String(data.taskId),
        lines: Array.isArray(data.lines) ? data.lines : [],
      });
    }
  }
  bands.sort(compareEvents);
  transcripts.sort(compareEvents);

  for (const transcript of transcripts) {
    if (!transcript.ref) {
      diagnostics.push({
        kind: "unattributed-transcript-entry",
        line: transcript.line,
        detail: `taskId ${JSON.stringify(transcript.taskId)} has no row ref`,
      });
    }
  }

  const refs = uniqueSorted(
    [
      ...parentCalls.map((call) => call.rowRef).filter(Boolean),
      ...reports.map((report) => report.ref).filter(Boolean),
      ...bands.map((band) => band.ref).filter(Boolean),
      ...transcripts.map((transcript) => transcript.ref).filter(Boolean),
    ],
    compareRefs,
  );

  const rowForCall = (call) => call.rowRef;
  const rows = refs.map((ref) => {
    const calls = parentCalls.filter((call) => rowForCall(call) === ref);
    const workCalls = calls.filter((call) => PARENT_WORK_TOOLS.has(call.tool));
    const rowReports = reports.filter((report) => report.ref === ref);
    const rowBands = bands.filter((band) => band.ref === ref);
    const rowTranscripts = transcripts.filter((transcript) => transcript.ref === ref);
    const rowTaskIds = uniqueSorted(
      [...rowBands, ...rowTranscripts].map((event) => event.taskId).filter(Boolean),
    );

    const transcriptCounts = new Map();
    let linesTotal = 0;
    let toolCallStarts = 0;
    for (const transcript of rowTranscripts) {
      const call = latestCallBefore(workCalls, transcript);
      let entryCounts = null;
      if (call) {
        entryCounts = transcriptCounts.get(call.line) ?? {};
        transcriptCounts.set(call.line, entryCounts);
      }
      for (const line of transcript.lines) {
        linesTotal += 1;
        if (!isObject(line) || typeof line.text !== "string") continue;
        const tool = parseToolCallStart(line.text);
        if (!tool) continue;
        toolCallStarts += 1;
        if (entryCounts) addCount(entryCounts, tool);
      }
    }

    const attempts = workCalls.map((call, index) => {
      const nextCall = workCalls[index + 1] ?? null;
      const report =
        rowReports.find(
          (candidate) =>
            isAfterEvent(candidate, call) &&
            (nextCall == null || !isAfterEvent(candidate, nextCall)),
        ) ?? null;
      const toolCounts = transcriptCounts.get(call.line) ?? {};
      return {
        ordinal: index + 1,
        at: call.at,
        timeMs: call.timeMs,
        tool: call.tool,
        attemptId: call.attemptId,
        identityConfirmed: Boolean(call.attemptId),
        sessionId: call.sessionId,
        instructionChars: call.instructionChars,
        instructionKind: call.instructionKind,
        aboveCap: call.aboveCap,
        resultObserved: call.resultObserved,
        resultIsError: call.resultIsError,
        resultRecorded: call.resultRecorded,
        resultAfterCutoff: call.resultAfterCutoff,
        report: report
          ? {
              line: report.line,
              at: report.at,
              classification: report.classification,
              suggestedKind: report.suggestedKind,
              outcome: report.outcome,
              outcomeBasis: report.outcomeBasis,
            }
          : null,
        elapsedMs: report ? report.timeMs - call.timeMs : null,
        childToolCalls: toolCounts,
      };
    });

    const rowReportClasses = {
      allCompleted: rowReports.filter((report) => report.classification === "all-completed")
        .length,
      cancelledNoOpen: rowReports.filter(
        (report) => report.classification === "cancelled-no-open",
      ).length,
      openClass: rowReports.filter((report) => report.classification === "open").length,
      unknown: rowReports.filter((report) => report.classification === "unknown").length,
      other: rowReports.filter((report) => report.classification === "other").length,
    };
    const accepted = rowReports.filter((report) =>
      report.outcome.startsWith("accepted"),
    ).length;
    const repaired = rowReports.filter((report) =>
      report.outcome.startsWith("repair"),
    ).length;
    const openOutcome = rowReports.filter((report) => report.outcome === "open-unknown").length;
    const rowInstructionValues = workCalls
      .map((call) => call.instructionChars)
      .filter((value) => value != null);
    const lastEventMs = Math.max(
      ...[
        ...calls.map((call) => call.timeMs),
        ...rowReports.map((report) => report.timeMs),
        ...rowBands.map((band) => band.timeMs),
        ...rowTranscripts.map((transcript) => transcript.timeMs),
      ].filter(Number.isFinite),
    );
    const firstCallMs = calls.length ? calls[0].timeMs : null;

    return {
      ref,
      taskIds: rowTaskIds,
      calls: {
        total: calls.length,
        dispatch: calls.filter((call) => call.tool === "orchestrator_dispatch").length,
        retry: calls.filter((call) => call.tool === "orchestrator_retry").length,
        continue: calls.filter((call) => call.tool === "orchestrator_continue").length,
        accept: calls.filter((call) => call.tool === "orchestrator_accept").length,
        abort: calls.filter((call) => call.tool === "orchestrator_abort").length,
      },
      identity: {
        requested: workCalls.length,
        confirmed: workCalls.filter((call) => call.attemptId).length,
        missing: workCalls.filter((call) => !call.attemptId).length,
        attemptIds: uniqueSorted(workCalls.map((call) => call.attemptId).filter(Boolean)),
      },
      instructions: {
        total: rowInstructionValues.length,
        missing: workCalls.filter((call) => call.instructionChars == null).length,
        aboveCap: workCalls.filter((call) => call.aboveCap).length,
        minChars: rowInstructionValues.length ? Math.min(...rowInstructionValues) : null,
        maxChars: rowInstructionValues.length ? Math.max(...rowInstructionValues) : null,
      },
      reports: {
        total: rowReports.length,
        ...rowReportClasses,
        accepted,
        repaired,
        openOutcome,
        suggestedKinds: rowReports.reduce((counts, report) => {
          addCount(counts, report.suggestedKind);
          return counts;
        }, {}),
      },
      display: {
        observedStartBands: rowBands.filter((band) => band.phase === "start").length,
        observedDoneBands: rowBands.filter((band) => band.phase === "done").length,
        transcriptEntries: rowTranscripts.length,
        transcriptLines: linesTotal,
        toolCallStarts,
      },
      elapsed: {
        firstCallAt: canonicalTimestamp(firstCallMs),
        lastEventAt: Number.isFinite(lastEventMs) ? canonicalTimestamp(lastEventMs) : null,
        wallClockSpanMs:
          firstCallMs != null && Number.isFinite(lastEventMs) ? lastEventMs - firstCallMs : null,
        note: "Wall-clock gap only; not proven active compute.",
      },
      attempts,
    };
  });

  for (const report of reports) {
    if (report.ref && !refs.includes(report.ref)) {
      diagnostics.push({ kind: "report-with-unknown-row", line: report.line });
    }
  }

  const reportsByClass = {
    allCompleted: reports.filter((report) => report.classification === "all-completed").length,
    cancelledNoOpen: reports.filter((report) => report.classification === "cancelled-no-open")
      .length,
    open: reports.filter((report) => report.classification === "open").length,
    unknown: reports.filter((report) => report.classification === "unknown").length,
    other: reports.filter((report) => report.classification === "other").length,
  };
  const suggestedKinds = reports.reduce((counts, report) => {
    addCount(counts, report.suggestedKind);
    return counts;
  }, {});
  const outcomes = reports.reduce((counts, report) => {
    addCount(counts, report.outcome);
    return counts;
  }, {});

  const instructions = parentCalls
    .map((call) => call.instructionChars)
    .filter((value) => value != null);
  const totals = {
    rows: rows.length,
    parentCalls: parentCalls.length,
    dispatchCalls: parentCalls.filter((call) => call.tool === "orchestrator_dispatch").length,
    retryCalls: parentCalls.filter((call) => call.tool === "orchestrator_retry").length,
    continueCalls: parentCalls.filter((call) => call.tool === "orchestrator_continue").length,
    acceptCalls: parentCalls.filter((call) => call.tool === "orchestrator_accept").length,
    abortCalls: parentCalls.filter((call) => call.tool === "orchestrator_abort").length,
    parentDispatchRepairCalls: parentCalls.filter((call) =>
      PARENT_DISPATCH_REPAIR_TOOLS.has(call.tool),
    ).length,
    instructions: {
      total: instructions.length,
      missing: parentCalls.length - instructions.length,
      aboveCap: instructions.filter((value) => value > KICKOFF_CAP_CHARS).length,
      atOrBelowCap: instructions.filter((value) => value <= KICKOFF_CAP_CHARS).length,
      minChars: instructions.length ? Math.min(...instructions) : null,
      maxChars: instructions.length ? Math.max(...instructions) : null,
    },
    reports: {
      total: reports.length,
      ...reportsByClass,
      suggestedKinds,
      outcomes,
    },
    identity: {
      requestedWorkCalls: workCalls.length,
      confirmedAttempts: workCalls.filter((call) => call.attemptId).length,
      missingAttempts: workCalls.filter((call) => !call.attemptId).length,
      note: "A row taskId such as row-2 is reused across attempts; it is not an attemptId.",
    },
    display: {
      observedStartBands: bands.filter((band) => band.phase === "start").length,
      observedDoneBands: bands.filter((band) => band.phase === "done").length,
      transcriptEntries: transcripts.length,
      transcriptLines: transcripts.reduce((sum, transcript) => sum + transcript.lines.length, 0),
      toolCallStarts: transcripts.reduce(
        (sum, transcript) =>
          sum +
          transcript.lines.filter(
            (line) => isObject(line) && typeof line.text === "string" && parseToolCallStart(line.text),
          ).length,
        0,
      ),
      note:
        "Display start bands are not attempts; transcript start lines are counted once and result projections are not double-counted.",
    },
    childToolCalls: rows.reduce((counts, row) => {
      for (const attempt of row.attempts) {
        for (const [tool, count] of Object.entries(attempt.childToolCalls)) {
          addCount(counts, tool, count);
        }
      }
      return counts;
    }, {}),
    elapsed: {
      firstInScopeAt: inScope.length
        ? canonicalTimestamp(inScope[0].timeMs)
        : null,
      lastInScopeAt: inScope.length
        ? canonicalTimestamp(inScope[inScope.length - 1].timeMs)
        : null,
      wallClockSpanMs:
        inScope.length > 0
          ? inScope[inScope.length - 1].timeMs - inScope[0].timeMs
          : null,
      note: "Wall-clock gap only; not proven active compute.",
    },
  };

  const laterSummary = {
    entries: later.length,
    firstAt: later.length ? canonicalTimestamp(later[0].timeMs) : null,
    lastAt: later.length ? canonicalTimestamp(later[later.length - 1].timeMs) : null,
    parentCalls: laterParentCalls.reduce((counts, call) => {
      addCount(counts, call.tool);
      return counts;
    }, {}),
    reports: later.filter(
      (record) =>
        record.entry.customType === REPORT_CUSTOM_TYPE ||
        messageOf(record)?.customType === REPORT_CUSTOM_TYPE,
    ).length,
    transcriptEntries: later.filter(
      (record) =>
        record.entry.type === "custom" &&
        record.entry.customType === TRANSCRIPT_CUSTOM_TYPE,
    ).length,
    bandEntries: later.filter(
      (record) =>
        record.entry.type === "custom" && record.entry.customType === BAND_CUSTOM_TYPE,
    ).length,
    note: "Later append-only events are outside the cutoff snapshot and are not asserted.",
  };

  return {
    audit: "orchestrator-loop-audit",
    readOnly: true,
    cutoff: {
      until: parsed.cutoff,
      inclusive: true,
      entriesAfterCutoff: parsed.afterCutoff,
    },
    source: {
      totalLines: parsed.totalLines,
      blankLines: parsed.blankLines,
      sourceChars: parsed.sourceLength,
      sessionVersion:
        parsed.session && parsed.session.version != null ? parsed.session.version : null,
      sessionId:
        parsed.session && typeof parsed.session.id === "string" ? parsed.session.id : null,
    },
    runIds: uniqueSorted(runIds),
    totals,
    rows,
    parentCalls: parentCalls.map((call) => ({
      line: call.line,
      at: call.at,
      tool: call.tool,
      rowRef: call.rowRef,
      instructionChars: call.instructionChars,
      instructionKind: call.instructionKind,
      aboveCap: call.aboveCap,
      attemptId: call.attemptId,
      identityConfirmed: Boolean(call.attemptId),
      resultObserved: call.resultObserved,
      resultIsError: call.resultIsError,
      resultRecorded: call.resultRecorded,
      resultAfterCutoff: call.resultAfterCutoff,
      resultAfterCutoffAttemptId: call.resultAfterCutoffAttemptId,
    })),
    reports: reports.map((report) => ({
      line: report.line,
      at: report.at,
      ref: report.ref,
      status: report.status,
      todos: report.todos,
      classification: report.classification,
      suggestedKind: report.suggestedKind,
      contentChars: report.contentChars,
      nextParentCall: report.nextParentCall,
      outcome: report.outcome,
      outcomeBasis: report.outcomeBasis,
    })),
    later: cutoffMs == null ? null : laterSummary,
    diagnostics,
    parseIssues: parsed.issues,
  };
}

/** Compare the fixed approved baseline. The cutoff is mandatory and explicit. */
export function evaluateBaseline(audit, options = {}) {
  const problems = [];
  const checks = [];
  const requestedUntil = options.until == null ? null : normalizeUntil(options.until);
  if (requestedUntil == null) {
    problems.push(
      `--baseline requires an explicit --until ${BASELINE_CUTOFF}; it never compares the full growing file`,
    );
  } else if (requestedUntil !== BASELINE_CUTOFF) {
    problems.push(
      `--baseline only applies to the fixed cutoff ${BASELINE_CUTOFF}; got ${requestedUntil}`,
    );
  }
  const actual = {
    rows: audit.totals.rows,
    dispatchCalls: audit.totals.dispatchCalls,
    retryCalls: audit.totals.retryCalls,
    parentDispatchRepairCalls: audit.totals.parentDispatchRepairCalls,
    instructionsAboveCap: audit.totals.instructions.aboveCap,
    reports: audit.totals.reports.total,
    reportsAllCompleted: audit.totals.reports.allCompleted,
    reportsCancelledNoOpen: audit.totals.reports.cancelledNoOpen,
  };
  for (const [name, expected] of Object.entries(BASELINE_EXPECTATIONS)) {
    const value = actual[name];
    const ok = value === expected;
    checks.push({ name, expected, actual: value, ok });
    if (!ok) problems.push(`${name}: expected ${expected}, got ${value}`);
  }
  return {
    fixedCutoff: BASELINE_CUTOFF,
    requestedUntil,
    ok: problems.length === 0,
    checks,
    problems,
  };
}

function formatTools(counts) {
  if (isEmptyCounts(counts)) return "{}";
  return `{${Object.keys(counts)
    .sort(compareText)
    .map((tool) => `${tool}:${counts[tool]}`)
    .join(",")}}`;
}

function formatInstruction(chars) {
  if (chars == null) return "instr=missing";
  return `instr=${chars}${chars > KICKOFF_CAP_CHARS ? ` (>${KICKOFF_CAP_CHARS})` : ""}`;
}

function formatElapsed(ms) {
  return ms == null ? "elapsed=unknown" : `elapsed=${ms}ms`;
}

function formatReportClass(report) {
  if (!report) return "report=none";
  return `${report.classification}/${report.suggestedKind}`;
}

function formatOutcome(report) {
  return report ? `${report.outcome} (${report.outcomeBasis})` : "outcome=none";
}

/** Deterministic human-readable rendering. Never prints instruction/transcript prose. */
export function renderAuditText(audit, inputPath) {
  const lines = [];
  lines.push("Orchestrator loop audit (read-only)");
  lines.push(`Input: ${inputPath}`);
  lines.push(
    audit.cutoff.until
      ? `Cutoff: ${audit.cutoff.until} (inclusive); later entries excluded: ${audit.cutoff.entriesAfterCutoff}`
      : "Cutoff: none (whole file)",
  );
  lines.push(
    `Source: lines=${audit.source.totalLines} blank=${audit.source.blankLines} chars=${audit.source.sourceChars} sessionVersion=${audit.source.sessionVersion ?? "missing"} sessionId=${audit.source.sessionId ?? "missing"}`,
  );
  lines.push("");
  lines.push("Snapshot");
  lines.push(`  rows: ${audit.totals.rows}`);
  lines.push(
    `  parent calls: dispatch=${audit.totals.dispatchCalls} retry=${audit.totals.retryCalls} continue=${audit.totals.continueCalls} accept=${audit.totals.acceptCalls} abort=${audit.totals.abortCalls} dispatch/repair=${audit.totals.parentDispatchRepairCalls}`,
  );
  lines.push(
    `  attempt identities: requested-work=${audit.totals.identity.requestedWorkCalls} confirmed=${audit.totals.identity.confirmedAttempts} missing=${audit.totals.identity.missingAttempts}`,
  );
  lines.push(
    `  instructions: total=${audit.totals.instructions.total} above-${KICKOFF_CAP_CHARS}=${audit.totals.instructions.aboveCap} at-or-below=${audit.totals.instructions.atOrBelowCap} min=${audit.totals.instructions.minChars ?? "n/a"} max=${audit.totals.instructions.maxChars ?? "n/a"}`,
  );
  lines.push(
    "  instruction-length note: length is the parent instruction argument only, NOT the assembled kickoff; the 12000-char cap applies to the full kickoff.",
  );
  lines.push(
    `  reports: total=${audit.totals.reports.total} all-completed=${audit.totals.reports.allCompleted} cancelled-no-open=${audit.totals.reports.cancelledNoOpen} open=${audit.totals.reports.open} unknown=${audit.totals.reports.unknown} other=${audit.totals.reports.other}`,
  );
  lines.push(
    `  report Suggested: ${isEmptyCounts(audit.totals.reports.suggestedKinds) ? "{}" : formatTools(audit.totals.reports.suggestedKinds)}`,
  );
  lines.push(
    `  parent report outcomes: ${isEmptyCounts(audit.totals.reports.outcomes) ? "{}" : formatTools(audit.totals.reports.outcomes)} (inferred from the next parent call unless explicitly accepted/aborted)`,
  );
  lines.push(
    `  child tool calls: ${formatTools(audit.totals.childToolCalls)} (start lines only; result projections not double-counted)`,
  );
  lines.push(
    `  display: start-bands=${audit.totals.display.observedStartBands} done-bands=${audit.totals.display.observedDoneBands} transcript-entries=${audit.totals.display.transcriptEntries} lines=${audit.totals.display.transcriptLines} tool-call-starts=${audit.totals.display.toolCallStarts}`,
  );
  lines.push(
    `  display note: start bands are projections and are not one-per-attempt; transcript entries are display data, not parent calls.`,
  );
  lines.push(
    `  elapsed: first=${audit.totals.elapsed.firstInScopeAt ?? "n/a"} last=${audit.totals.elapsed.lastInScopeAt ?? "n/a"} wallClock=${audit.totals.elapsed.wallClockSpanMs ?? "n/a"}ms (${audit.totals.elapsed.note})`,
  );
  if (audit.runIds.length) lines.push(`  runIds: ${audit.runIds.join(", ")}`);

  lines.push("");
  lines.push("Rows");
  if (audit.rows.length === 0) lines.push("  (none)");
  for (const row of audit.rows) {
    lines.push(`  Row ${row.ref}`);
    lines.push(
      `    calls: total=${row.calls.total} dispatch=${row.calls.dispatch} retry=${row.calls.retry} continue=${row.calls.continue} accept=${row.calls.accept} abort=${row.calls.abort}`,
    );
    lines.push(
      `    identities: confirmed=${row.identity.confirmed}/${row.identity.requested} missing=${row.identity.missing} attemptIds=${row.identity.attemptIds.length ? row.identity.attemptIds.join(",") : "(none)"}`,
    );
    lines.push(
      `    taskIds (reused across attempts, not attemptIds): ${row.taskIds.length ? row.taskIds.join(",") : "(none)"}`,
    );
    lines.push(
      `    instructions: total=${row.instructions.total} missing=${row.instructions.missing} above-${KICKOFF_CAP_CHARS}=${row.instructions.aboveCap} min=${row.instructions.minChars ?? "n/a"} max=${row.instructions.maxChars ?? "n/a"}`,
    );
    lines.push(
      `    reports: total=${row.reports.total} all-completed=${row.reports.allCompleted} cancelled-no-open=${row.reports.cancelledNoOpen} open-class=${row.reports.openClass} unknown=${row.reports.unknown} other=${row.reports.other} accepted=${row.reports.accepted} repaired=${row.reports.repaired} open-outcome=${row.reports.openOutcome}`,
    );
    lines.push(
      `    child tool calls: ${formatTools(
        row.attempts.reduce((counts, attempt) => {
          for (const [tool, count] of Object.entries(attempt.childToolCalls)) {
            addCount(counts, tool, count);
          }
          return counts;
        }, {}),
      )}`,
    );
    lines.push(
      `    display: start-bands=${row.display.observedStartBands} done-bands=${row.display.observedDoneBands} transcript-entries=${row.display.transcriptEntries} lines=${row.display.transcriptLines} tool-call-starts=${row.display.toolCallStarts}`,
    );
    lines.push(
      `    elapsed: firstCall=${row.elapsed.firstCallAt ?? "n/a"} lastEvent=${row.elapsed.lastEventAt ?? "n/a"} wallClock=${row.elapsed.wallClockSpanMs ?? "n/a"}ms (${row.elapsed.note})`,
    );
    for (const attempt of row.attempts) {
      const identity = attempt.attemptId
        ? attempt.attemptId
        : attempt.resultAfterCutoff
          ? `missing(result-after-cutoff ${attempt.resultAfterCutoff}${attempt.resultAfterCutoffAttemptId ? ` attempt=${attempt.resultAfterCutoffAttemptId}` : ""})`
          : "missing(no-result)";
      lines.push(
        `    #${attempt.ordinal} ${attempt.tool} ${attempt.at} attempt=${identity} ${formatInstruction(attempt.instructionChars)} ${formatReportClass(attempt.report)} ${formatOutcome(attempt.report)} ${formatElapsed(attempt.elapsedMs)} tools=${formatTools(attempt.childToolCalls)}`,
      );
    }
  }

  lines.push("");
  lines.push("Reports");
  if (audit.reports.length === 0) lines.push("  (none)");
  for (const report of audit.reports) {
    lines.push(
      `  ${report.at} row=${report.ref ?? "missing"} status=${report.status ?? "missing"} todos=${
        report.todos
          ? `${report.todos.completed}/${report.todos.total} completed, ${report.todos.cancelled} cancelled, ${report.todos.open} open`
          : "missing"
      } class=${report.classification} suggested=${report.suggestedKind} outcome=${report.outcome} basis=${report.outcomeBasis}`,
    );
  }

  if (audit.later) {
    lines.push("");
    lines.push("Later events (outside the cutoff; not counted in the snapshot)");
    lines.push(
      `  entries=${audit.later.entries} first=${audit.later.firstAt ?? "n/a"} last=${audit.later.lastAt ?? "n/a"} parentCalls=${formatTools(audit.later.parentCalls)} reports=${audit.later.reports} transcriptEntries=${audit.later.transcriptEntries} bandEntries=${audit.later.bandEntries}`,
    );
  }

  if (audit.diagnostics.length || audit.parseIssues.length) {
    lines.push("");
    lines.push("Diagnostics");
    for (const issue of audit.parseIssues) {
      lines.push(`  parse line ${issue.line}: ${issue.kind}: ${issue.detail}`);
    }
    for (const diagnostic of audit.diagnostics) {
      lines.push(
        `  ${diagnostic.kind}${diagnostic.line == null ? "" : ` line ${diagnostic.line}`}${diagnostic.detail ? `: ${diagnostic.detail}` : ""}`,
      );
    }
  } else {
    lines.push("");
    lines.push("Diagnostics: none");
  }

  if (audit.baseline) {
    lines.push("");
    lines.push(`Baseline (fixed snapshot ${BASELINE_CUTOFF})`);
    for (const check of audit.baseline.checks) {
      lines.push(
        `  ${check.ok ? "PASS" : "FAIL"} ${check.name}: expected ${check.expected}, actual ${check.actual}`,
      );
    }
    for (const problem of audit.baseline.problems) {
      lines.push(`  PROBLEM: ${problem}`);
    }
    lines.push(`  Overall: ${audit.baseline.ok ? "PASS" : "FAIL"}`);
  }

  return `${lines.join("\n")}\n`;
}

function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  const options = {
    file: null,
    until: null,
    baseline: false,
    json: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--baseline") {
      if (options.baseline) throw new UsageError("--baseline was given more than once");
      options.baseline = true;
      continue;
    }
    if (arg === "--json") {
      if (options.json) throw new UsageError("--json was given more than once");
      options.json = true;
      continue;
    }
    if (arg === "--until" || arg.startsWith("--until=")) {
      if (options.until != null) throw new UsageError("--until was given more than once");
      const value = arg === "--until" ? argv[index + 1] : arg.slice("--until=".length);
      if (value == null || value === "" || value.startsWith("--")) {
        throw new UsageError("--until needs an ISO timestamp value");
      }
      if (arg === "--until") index += 1;
      options.until = normalizeUntil(value);
      continue;
    }
    if (arg.startsWith("-")) {
      throw new UsageError(`unknown option ${JSON.stringify(arg)}`);
    }
    if (options.file != null) {
      throw new UsageError(`only one session JSONL path is accepted; got ${JSON.stringify(arg)}`);
    }
    options.file = arg;
  }
  if (options.file == null) throw new UsageError("a session JSONL path is required");
  if (options.baseline && options.until == null) {
    throw new UsageError(
      `--baseline requires an explicit --until ${BASELINE_CUTOFF}; it never compares the full growing file`,
    );
  }
  return options;
}

function printParseIssues(issues) {
  process.stderr.write(`audit: ${issues.length} parse issue(s); no snapshot was produced\n`);
  for (const issue of issues) {
    process.stderr.write(`  line ${issue.line}: ${issue.kind}: ${issue.detail}\n`);
  }
}

/** CLI entry point. Returns an exit code; never calls process.exit(). */
export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`audit: ${error instanceof Error ? error.message : String(error)}\n`);
    process.stderr.write(`${USAGE}\n`);
    return error?.exitCode ?? 2;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  let parsed;
  try {
    parsed = parseSessionFile(options.file, { until: options.until });
  } catch (error) {
    process.stderr.write(`audit: ${error instanceof Error ? error.message : String(error)}\n`);
    return error?.exitCode ?? 3;
  }
  if (parsed.issues.length > 0) {
    printParseIssues(parsed.issues);
    return 3;
  }

  const audit = buildAudit(parsed);
  if (options.baseline) audit.baseline = evaluateBaseline(audit, { until: options.until });

  if (options.json) {
    process.stdout.write(`${JSON.stringify(audit, null, 2)}\n`);
  } else {
    process.stdout.write(renderAuditText(audit, path.resolve(options.file)));
  }
  return audit.baseline && !audit.baseline.ok ? 1 : 0;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) process.exitCode = main();
