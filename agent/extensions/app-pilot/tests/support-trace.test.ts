import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AppPilotSupportTrace,
  SUPPORT_TRACE_LIMITS,
  SUPPORT_TRACE_SCHEMA_VERSION,
  formatSupportTraceForLocalFile,
  replaySupportTraceFixture,
  type SupportTraceFixture,
} from "../support-trace.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, "fixtures", "support-trace-histories-2026-12-18.json");

test("support trace is strictly opt-in and reports disabled without recording", () => {
  const trace = new AppPilotSupportTrace({ runId: "run-1", buildId: "build-a" });
  assert.equal(trace.enabled, false);
  assert.equal(trace.record({ category: "lifecycle", kind: "TRACE_START" }), undefined);
  const report = trace.report(["TRACE_START"]);
  assert.equal(report.enabled, false);
  assert.equal(report.eventCount, 0);
  assert.equal(report.ok, false);
  assert.deepEqual(report.issues, ["TRACE_DISABLED", "MISSING_REQUIRED_EVENTS"]);
  assert.equal(report.schemaVersion, SUPPORT_TRACE_SCHEMA_VERSION);
  assert.equal(report.localOnly, true);
});

test("support trace redacts handles and view ids into per-run aliases and rejects free-form secrets", () => {
  const now = 1_000_000;
  const trace = new AppPilotSupportTrace({
    enabled: true, runId: "run-redact", attemptId: "attempt-1", buildId: "build-a", expectedBuildId: "build-a",
    toolCallId: "tool-1", stepId: "step-1", processGeneration: 2, grantGeneration: 3,
    now: () => now, monotonicNow: () => 0, role: "standalone",
  });
  const rawHandle = "18374686479671623680";
  const rawView = "uia_SECRET_VIEW_TOKEN_123";
  const first = trace.record({
    offsetMs: 10, category: "observation", kind: "OBSERVATION_COMPLETED", stage: "OBSERVATION",
    handleKind: "window", handleValue: rawHandle, viewRef: rawView, action: "observe",
    code: "NATIVE_OBSERVATION_COMPLETED", delivery: "delivered", journalSequence: 4,
  });
  assert.ok(first);
  assert.equal(first.handleAlias, "window#1");
  assert.equal(first.viewAlias, "view#1");
  assert.equal(first.runId, "run-redact");
  assert.equal(first.attemptId, "attempt-1");
  assert.equal(first.toolCallId, "tool-1");
  assert.equal(first.stepId, "step-1");
  assert.equal(first.processGeneration, 2);
  assert.equal(first.grantGeneration, 3);
  assert.equal(first.utc, new Date(now + 10).toISOString());
  const second = trace.record({ offsetMs: 20, category: "action", kind: "ACTION_SENT", handleKind: "window", handleValue: rawHandle, viewRef: rawView, action: "click" });
  assert.equal(second?.handleAlias, "window#1", "same per-run handle reuses its alias");
  assert.equal(second?.viewAlias, "view#1", "same view reference reuses its alias");
  // Invalid/free-form fields are dropped from the trace rather than stored raw.
  assert.equal(trace.record({ offsetMs: 30, category: "lifecycle", kind: "BAD:CODE_WITH_COLON" }), undefined);
  assert.equal(trace.record({ offsetMs: -1, category: "lifecycle", kind: "TRACE_START" }), undefined);
  assert.equal(trace.record({ offsetMs: 40, category: "not-a-category" as never, kind: "TRACE_START" }), undefined);
  assert.equal(trace.record({ offsetMs: 50, category: "action", kind: "ACTION_SENT", action: "/home/user/SECRET/file.txt" }), undefined);
  const report = trace.report();
  const serialized = formatSupportTraceForLocalFile(report);
  assert.equal(report.droppedInvalid, 4);
  assert.match(serialized, /window#1/u);
  assert.match(serialized, /view#1/u);
  assert.doesNotMatch(serialized, new RegExp(rawHandle, "u"));
  assert.doesNotMatch(serialized, new RegExp(rawView, "u"));
  assert.doesNotMatch(serialized, /SECRET|sk-secret|file\.txt/u);
  assert.equal(report.localOnly, true);
  assert.equal(report.firstFailure, null);
});

test("support trace keeps offsets monotonic in production, preserves explicit fixture offsets, and flags out-of-order events", () => {
  const ticks = [0, 100, 90, 125];
  let index = 0;
  const trace = new AppPilotSupportTrace({ enabled: true, runId: "run-order", buildId: "build-a", monotonicNow: () => ticks[index++] ?? 125, now: () => 0 });
  trace.record({ category: "lifecycle", kind: "TRACE_START", stage: "PREFLIGHT" });
  trace.record({ category: "startup", kind: "GUARDIAN_READY", stage: "GUARDIAN", reservation: "reserved" });
  trace.record({ category: "action", kind: "ACTION_SENT", stage: "ACTION", action: "click" });
  assert.deepEqual(trace.report().events.map(event => event.offsetMs), [100, 100, 125]);
  assert.equal(trace.report().ordered, true);
  const fixture = new AppPilotSupportTrace({ enabled: true, runId: "run-out-of-order", buildId: "build-a", now: () => 0, monotonicNow: () => 0 });
  fixture.record({ offsetMs: 10, category: "approval", kind: "APPROVAL_PROMPT", stage: "APPROVAL" });
  fixture.record({ offsetMs: 5, category: "lifecycle", kind: "TRACE_START", stage: "PREFLIGHT" });
  const report = fixture.report();
  assert.equal(report.ordered, false);
  assert.ok(report.issues.includes("EVENTS_OUT_OF_ORDER"));
  assert.equal(report.ok, false);
});

test("support trace bounds retained events and bytes and reports trimming", () => {
  const trace = new AppPilotSupportTrace({ enabled: true, runId: "run-bound", buildId: "build-a", now: () => 0, monotonicNow: () => 0, maxEvents: 3 });
  for (let i = 0; i < 10; i += 1) trace.record({ offsetMs: i, category: "action", kind: "ACTION_RECORDED", action: "click" });
  const report = trace.report();
  assert.equal(report.eventCount, 3);
  assert.equal(report.trimmed, 7);
  assert.deepEqual(report.events.map(event => event.offsetMs), [7, 8, 9]);
  assert.equal(report.bounded.maxEvents, 3);
  const bytes = new AppPilotSupportTrace({ enabled: true, runId: "run-bytes", buildId: "build-a", now: () => 0, monotonicNow: () => 0, maxSerializedBytes: 450 });
  for (let i = 0; i < 10; i += 1) bytes.record({ offsetMs: i, category: "action", kind: "ACTION_RECORDED", action: "click" });
  const bounded = bytes.report();
  assert.ok(bounded.eventCount > 0 && bounded.eventCount < 10);
  assert.ok(bounded.trimmed > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded.events), "utf8") <= 450);
  assert.equal(SUPPORT_TRACE_LIMITS.maxEvents, 512);
});

test("support trace records first failure, last valid stage and rejects a no-grant ending without an invalidation cause", () => {
  const trace = new AppPilotSupportTrace({ enabled: true, runId: "run-fail", buildId: "build-a", now: () => 0, monotonicNow: () => 0 });
  trace.record({ offsetMs: 0, category: "startup", kind: "GUARDIAN_READY", stage: "GUARDIAN", reservation: "reserved" });
  trace.record({ offsetMs: 10, category: "observation", kind: "OBSERVATION_COMPLETED", stage: "OBSERVATION", delivery: "delivered", verification: "verified" });
  trace.record({ offsetMs: 20, category: "authority", kind: "INPUT_DENIED", stage: "INPUT", authority: "denied", authorityCode: "NO_LIVE_GRANT", code: "NO_LIVE_GRANT", failed: true });
  const missingCause = trace.report(["GUARDIAN_READY", "OBSERVATION_COMPLETED"]);
  assert.equal(missingCause.endsAtNoGrantWithoutCause, true);
  assert.ok(missingCause.issues.includes("NO_GRANT_WITHOUT_EARLIEST_INVALIDATION_CAUSE"));
  assert.equal(missingCause.ok, false);
  assert.deepEqual(missingCause.firstFailure, { category: "authority", stage: "INPUT", code: "NO_LIVE_GRANT", offsetMs: 20 });
  assert.equal(missingCause.lastValidStage, "OBSERVATION");
  assert.equal(missingCause.earliestInvalidationCause, null);
  trace.record({ offsetMs: 25, category: "guardian", kind: "GUARDIAN_STOPPED", stage: "GUARDIAN", invalidationCause: "GUARDIAN_TAKEOVER", drain: "complete", workerExit: "exited" });
  const caused = trace.report(["GUARDIAN_READY", "OBSERVATION_COMPLETED"]);
  assert.equal(caused.endsAtNoGrantWithoutCause, false);
  assert.equal(caused.earliestInvalidationCause, "GUARDIAN_TAKEOVER");
  assert.equal(caused.ok, true);
  const mismatch = new AppPilotSupportTrace({ enabled: true, runId: "run-build", buildId: "loaded-build", expectedBuildId: "expected-build", now: () => 0, monotonicNow: () => 0 });
  mismatch.record({ category: "lifecycle", kind: "TRACE_START", stage: "PREFLIGHT" });
  const mismatched = mismatch.report();
  assert.equal(mismatched.buildMatches, false);
  assert.ok(mismatched.issues.includes("BUILD_MISMATCH"));
  assert.equal(mismatched.ok, false);
});

test("ten minimal historical event fixtures replay with redacted bounded events and expected blockers", () => {
  const fixtures = JSON.parse(readFileSync(FIXTURE, "utf8")) as SupportTraceFixture[];
  assert.equal(fixtures.length, 10);
  const prefixes = new Set(fixtures.map(fixture => fixture.sessionPrefix));
  assert.equal(prefixes.size, 10);
  for (const fixture of fixtures) {
    const report = replaySupportTraceFixture(fixture, 1_700_000_000_000);
    assert.equal(report.ok, true, `${fixture.id}: ${report.issues.join(",")}`);
    assert.equal(report.buildMatches, true, fixture.id);
    assert.equal(report.missing.length, 0, fixture.id);
    assert.equal(report.endsAtNoGrantWithoutCause, false, fixture.id);
    assert.ok(report.eventCount >= 3, fixture.id);
    assert.ok(report.firstFailure, `${fixture.id} has a first failure`);
    assert.equal(typeof report.earliestInvalidationCause, "string", `${fixture.id} carries the earliest invalidation cause`);
    assert.ok(report.events.every(event => event.runId === `fixture-${fixture.id}` && typeof event.utc === "string"));
    const text = JSON.stringify(report);
    assert.doesNotMatch(text, /[A-Za-z]:\\\\|\/home\/|\/Users\//u, `${fixture.id} contains no raw path`);
  }
  const delayed = fixtures.find(fixture => fixture.id === "07-17-direct-and-planned-probe-approval");
  assert.ok(delayed);
  const report = replaySupportTraceFixture(delayed, 1_700_000_000_000);
  assert.ok(report.events.some(event => event.kind === "APPROVAL_PROMPT" && event.offsetMs === 110));
  assert.ok(report.events.some(event => event.kind === "APPROVAL_RESOLVED" && event.offsetMs === 5100));
  assert.equal(report.events.filter(event => event.offsetMs === 5100).length, 2, "approval completion and simultaneous stop share one offset");
  assert.ok(report.events.some(event => event.kind === "SIMULTANEOUS_STOP" && event.offsetMs === 5100));
  // A deliberately incomplete fixture produces the missing-event issue.
  const incomplete = replaySupportTraceFixture({ ...delayed, requiredKinds: ["APPROVAL_PROMPT", "APPROVAL_RESOLVED", "MISSING_STOP"] });
  assert.deepEqual(incomplete.missing, ["MISSING_STOP"]);
  assert.ok(incomplete.issues.includes("MISSING_REQUIRED_EVENTS"));
  assert.equal(incomplete.ok, false);
});
