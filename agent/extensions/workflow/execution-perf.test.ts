/** Execution performance adapters: one recorder, two paths, honest unknowns. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  createDirectBuildPerfAdapter,
  createOrchestratorPerfAdapter,
  EXECUTION_PERF_ENV,
} from "./execution-perf.ts";
import {
  evaluateMatchedExecutionPerf,
  importExecutionFixture,
  renderMatchedExecutionMarkdown,
} from "./execution-perf-eval.ts";
import { createPerfRecorder, importPerfDocument } from "./orchestrator-perf.ts";

function fakeClock() {
  let now = 0;
  return {
    clock: { kind: "fake" as const, now: () => now },
    advance(ms: number) {
      now += ms;
    },
  };
}

test("execution perf: default off produces no events", () => {
  const adapter = createDirectBuildPerfAdapter({ env: {} });
  adapter.recordFirstUsefulAction(10);
  adapter.recordOutcome({ outcome: "ok", verifiedCompletion: true });
  const doc = adapter.snapshot();
  assert.equal(doc.enabled, false);
  assert.deepEqual(doc.events, []);
});

test("execution perf: an injected recorder is reused, never duplicated", () => {
  const { clock, advance } = fakeClock();
  const recorder = createPerfRecorder({
    enabled: true,
    clock,
    execution: {
      mode: "direct-build",
      startupTemperature: "warm",
      verifiedCompletion: null,
      unsuccessful: false,
    },
  });
  const adapter = createDirectBuildPerfAdapter({ recorder });
  assert.equal(adapter.enabled, true);
  advance(5);
  adapter.recordShellAdmission({ durationMs: 5, bytes: 10 });
  const doc = recorder.snapshot();
  assert.equal(doc.events.length, 1);
  assert.equal(doc.events[0]!.phase, "shell.admission");
  assert.equal(doc.events[0]!.ms, 5);
  assert.equal(doc.execution?.startupTemperature, "warm");
});

test("execution perf: one opt-in recorder records mode, startup, evidence cost and completion", () => {
  const { clock, advance } = fakeClock();
  const adapter = createOrchestratorPerfAdapter({
    env: { [EXECUTION_PERF_ENV]: "1" },
    clock,
    startupTemperature: "cold",
    runId: "run-1",
  });
  assert.equal(adapter.enabled, true);
  const input = adapter.beginInput();
  advance(30);
  input.end("ok");
  adapter.recordEvidenceScan({ files: 401, bytes: 99_000, unknown: 1, durationMs: 7 });
  adapter.recordSettleVisibleDecision({ durationMs: 12 });
  adapter.recordChildBootstrap({ durationMs: 20 });
  adapter.recordParentAccept({ durationMs: 2 });
  adapter.recordOutcome({ outcome: "ok", verifiedCompletion: true });
  const doc = adapter.snapshot();
  assert.equal(importPerfDocument(JSON.parse(JSON.stringify(doc)))?.execution?.mode, "orchestrator");
  assert.equal(doc.execution?.startupTemperature, "cold");
  assert.equal(doc.execution?.verifiedCompletion, true);
  assert.equal(doc.execution?.unsuccessful, false);
  const phases = new Set(doc.events.map((e) => e.phase));
  for (const phase of [
    "input.first-action",
    "evidence.scan",
    "settle.visible-decision",
    "child.bootstrap",
    "parent.accept",
    "run.outcome",
  ]) {
    assert.ok(phases.has(phase as never), `missing ${phase}`);
  }
  const scan = doc.events.find((e) => e.phase === "evidence.scan")!;
  assert.equal(scan.bytes, 99_000);
  assert.equal(scan.metrics?.files, 401);
  assert.equal(scan.metrics?.unknown, 1);
});

test("execution perf: unavailable clock preserves unknown durations and unsuccessful runs", () => {
  const adapter = createDirectBuildPerfAdapter({
    enabled: true,
    clock: { kind: "unavailable" },
    startupTemperature: "unknown",
  });
  adapter.recordFirstUsefulAction(undefined);
  adapter.recordOutcome({ outcome: "failed", reason: "no-progress", verifiedCompletion: false });
  const doc = adapter.snapshot();
  assert.equal(doc.clockKind, "unavailable");
  assert.ok(doc.events.every((e) => e.ms === null));
  assert.equal(doc.execution?.unsuccessful, true);
  assert.equal(doc.execution?.verifiedCompletion, false);
});

test("execution perf: matched fixture evaluation keeps unsuccessful runs and flags missing spans", () => {
  const raw = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "fixtures/execution-perf-cases.fake.json"), "utf8"),
  );
  const cases = importExecutionFixture(raw);
  assert.ok(cases);
  const evaluation = evaluateMatchedExecutionPerf(cases!);
  assert.equal(evaluation.totalRuns, 5);
  const direct = evaluation.cells.find((c) => c.path === "direct-build" && c.startupTemperature === "cold")!;
  assert.equal(direct.runs, 3);
  assert.equal(direct.verifiedCompletions, 2);
  assert.equal(direct.unsuccessful, 1);
  assert.equal(direct.firstUsefulActionP50, 30);
  assert.equal(direct.parentAcceptanceObserved, 0);
  const orch = evaluation.cells.find((c) => c.path === "orchestrator" && c.startupTemperature === "cold")!;
  assert.equal(orch.parentAcceptanceObserved, 1);
  assert.ok(evaluation.failures.some((failure) => failure.includes("live-benchmark: not run")));
  assert.ok(evaluation.missingSpans.includes("direct-build:cold:settle.visible-decision"));
  assert.match(renderMatchedExecutionMarkdown(evaluation), /## NOT RUN/);
});
