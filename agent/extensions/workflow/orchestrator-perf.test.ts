/**
 * Workflow Extension — the pure Orchestrator performance recorder.
 *
 * These tests pin the recorder's whole contract: default off, text-free,
 * clock-honest, bounded and deterministic. No host, no provider, no filesystem.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createPerfRecorder,
  exportPerfDocument,
  importPerfDocument,
  ORCHESTRATOR_PERF_VERSION,
  type PerfDocument,
} from "./orchestrator-perf.ts";

function fakeClock(start = 0) {
  let current = start;
  return {
    clock: { kind: "fake" as const, now: () => current },
    advance(ms: number): void {
      current += ms;
    },
    now: () => current,
  };
}

test("recorder: disabled by default and every call is a no-op", () => {
  const recorder = createPerfRecorder({ clock: { kind: "fake", now: () => 0 } });
  const span = recorder.begin("child.initial", { refs: { rowRef: "row-1" } });
  span.end("ok");
  recorder.record("tool.call", { count: 1 });
  const document = recorder.snapshot();
  assert.equal(document.enabled, false);
  assert.deepEqual(document.events, []);
  assert.equal(document.dropped, 0);
  assert.equal(document.open, 0);
  assert.equal(exportPerfDocument(document), exportPerfDocument({
    version: ORCHESTRATOR_PERF_VERSION,
    enabled: false,
    clockKind: "fake",
    events: [],
    dropped: 0,
    open: 0,
  }));
});

test("recorder: a no-op span has no identity and no effect", () => {
  const recorder = createPerfRecorder({ enabled: false });
  const span = recorder.begin("child.initial");
  assert.equal(span.spanId, "");
  span.end("failed");
  assert.equal(recorder.snapshot().events.length, 0);
});

test("recorder: refs and reasons cannot carry prose, and metrics stay numeric", () => {
  const { clock } = fakeClock();
  const recorder = createPerfRecorder({ enabled: true, clock });
  const span = recorder.begin("child.initial", {
    refs: {
      // A caller that mistakenly passes a prompt must not persist it.
      attemptId: "Run npm test --secret\nTOKEN=abc X; rm -rf / $(whoami)",
      rowRef: "row-2",
      generation: 3.9,
    },
  });
  span.end("ok", {
    reason: "because the prompt said so" as never,
    metrics: {
      tokens: 5,
      "secret value": 1,
      nan: Number.NaN,
      infinite: Number.POSITIVE_INFINITY,
    },
  });
  const document = recorder.snapshot();
  const event = document.events[0];
  const serialized = exportPerfDocument(document);
  assert.equal(serialized.includes("Run npm test --secret"), false);
  assert.equal(serialized.includes("TOKEN=abc"), false);
  assert.equal(serialized.includes("rm -rf"), false);
  assert.equal(serialized.includes("whoami"), true, "a bare word is not a secret");
  assert.equal(serialized.includes("because the prompt said so"), false);
  assert.ok((event.refs?.attemptId ?? "").length <= 64);
  assert.equal(/\s/.test(event.refs?.attemptId ?? ""), false);
  assert.equal(/[;$(]/.test(event.refs?.attemptId ?? ""), false);
  assert.equal(event.refs?.rowRef, "row-2");
  assert.equal(event.refs?.generation, 3);
  assert.equal(event.reason, "unknown");
  assert.deepEqual(event.metrics, { tokens: 5 });
  // The document has no field that could hold a prompt, command or file body.
  for (const key of Object.keys(event)) {
    assert.equal(
      ["text", "prompt", "command", "content", "transcript"].includes(key),
      false,
      `unexpected text-bearing field ${key}`,
    );
  }
});

test("recorder: exclusive time subtracts direct children only", () => {
  const { clock, advance } = fakeClock();
  const recorder = createPerfRecorder({ enabled: true, clock });
  const parent = recorder.begin("child.initial");
  advance(30);
  const child = recorder.begin("provider.request");
  advance(10);
  const grandchild = recorder.begin("tool.call");
  advance(10);
  grandchild.end("ok");
  advance(20);
  child.end("ok");
  advance(30);
  parent.end("ok");

  const document = recorder.snapshot();
  const bySpan = new Map(document.events.map((event) => [event.spanId, event]));
  const parentEvent = bySpan.get(parent.spanId)!;
  const childEvent = bySpan.get(child.spanId)!;
  const grandchildEvent = bySpan.get(grandchild.spanId)!;
  assert.equal(parentEvent.ms, 100);
  assert.equal(childEvent.ms, 40);
  assert.equal(grandchildEvent.ms, 10);
  assert.equal(childEvent.exclusiveMs, 30, "the child's own work excludes its grandchild");
  assert.equal(parentEvent.exclusiveMs, 60, "the parent's own work excludes its child");
  assert.equal(
    parentEvent.exclusiveMs! + childEvent.exclusiveMs!,
    90,
    "nested spans are never double counted",
  );
});

test("recorder: ending a span twice is idempotent", () => {
  const { clock, advance } = fakeClock();
  const recorder = createPerfRecorder({ enabled: true, clock });
  const span = recorder.begin("tool.call");
  advance(50);
  span.end("ok", { count: 1 });
  advance(100);
  span.end("failed", { count: 9 });
  const document = recorder.snapshot();
  assert.equal(document.events.length, 1);
  assert.equal(document.events[0].outcome, "ok");
  assert.equal(document.events[0].ms, 50);
  assert.equal(document.events[0].count, 1);
  assert.equal(document.open, 0);
});

test("recorder: capacity drops new spans and counts them", () => {
  const { clock } = fakeClock();
  const recorder = createPerfRecorder({ enabled: true, clock, maxEvents: 2 });
  const first = recorder.begin("tool.call");
  first.end("ok");
  const second = recorder.begin("tool.call");
  second.end("ok");
  const third = recorder.begin("tool.call");
  third.end("ok", { count: 1 });
  recorder.record("parent.wake");
  const document = recorder.snapshot();
  assert.equal(document.events.length, 2);
  assert.equal(document.dropped, 2, "two spans were refused by the bound");
  assert.equal(third.spanId, "");
});

test("recorder: per-event metrics are capped", () => {
  const { clock } = fakeClock();
  const recorder = createPerfRecorder({
    enabled: true,
    clock,
    maxMetricsPerEvent: 2,
  });
  recorder.record("provider.request", {
    metrics: { a: 1, b: 2, c: 3, d: 4 },
  });
  assert.deepEqual(recorder.snapshot().events[0].metrics, { a: 1, b: 2 });
});

test("recorder: the unavailable clock reports null, never zero", () => {
  const recorder = createPerfRecorder({
    enabled: true,
    clock: { kind: "unavailable" },
  });
  const span = recorder.begin("child.bootstrap");
  span.end("ok");
  recorder.record("snapshot.append", { bytes: 12 });
  const document = recorder.snapshot();
  assert.equal(document.clockKind, "unavailable");
  assert.equal(document.events[0].startedAt, null);
  assert.equal(document.events[0].endedAt, null);
  assert.equal(document.events[0].ms, null);
  assert.equal(document.events[0].exclusiveMs, null);
  assert.equal(document.events[1].ms, null);
  assert.equal(document.events[1].bytes, 12);
});

test("recorder: an open child makes the parent's exclusive time unknown", () => {
  const { clock, advance } = fakeClock();
  const recorder = createPerfRecorder({ enabled: true, clock });
  const parent = recorder.begin("child.initial");
  advance(10);
  recorder.begin("provider.request");
  advance(20);
  parent.end("ok");
  const document = recorder.snapshot();
  assert.equal(document.events[0].ms, 30);
  assert.equal(document.events[0].exclusiveMs, null);
  assert.equal(document.open, 1);
  assert.equal(document.events[1].open, true);
});

test("recorder: a point record keeps its measured duration and counts", () => {
  const { clock } = fakeClock(1_000);
  const recorder = createPerfRecorder({ enabled: true, clock });
  recorder.record("snapshot.append", {
    durationMs: 7,
    bytes: 4_096,
    count: 1,
    reason: "budget",
    metrics: { payload_bytes: 4_096 },
  });
  const event = recorder.snapshot().events[0];
  assert.equal(event.phase, "snapshot.append");
  assert.equal(event.ms, 7);
  assert.equal(event.bytes, 4_096);
  assert.equal(event.count, 1);
  assert.equal(event.reason, "budget");
  assert.deepEqual(event.metrics, { payload_bytes: 4_096 });
});

test("recorder: export is deterministic and round-trips", () => {
  const build = () => {
    const { clock, advance } = fakeClock();
    const recorder = createPerfRecorder({ enabled: true, clock });
    const span = recorder.begin("child.initial", {
      refs: { runId: "run-1", rowRef: "row-1", attemptId: "a1", generation: 1 },
    });
    advance(12);
    recorder.record("provider.request", { count: 2 });
    advance(8);
    span.end("ok", { metrics: { requests: 2 } });
    return recorder.snapshot();
  };
  const first = exportPerfDocument(build());
  const second = exportPerfDocument(build());
  assert.equal(first, second);
  const imported = importPerfDocument(JSON.parse(first));
  assert.deepEqual(imported, build() as PerfDocument);
  assert.equal(importPerfDocument({ version: 999, events: [] }), null);
  assert.equal(importPerfDocument({ version: ORCHESTRATOR_PERF_VERSION, events: [{}] }), null);
});

test("recorder: an unknown phase is never recorded", () => {
  const { clock } = fakeClock();
  const recorder = createPerfRecorder({ enabled: true, clock });
  recorder.record("nonsense" as never);
  recorder.begin("nonsense" as never).end("ok");
  assert.equal(recorder.snapshot().events.length, 0);
});
