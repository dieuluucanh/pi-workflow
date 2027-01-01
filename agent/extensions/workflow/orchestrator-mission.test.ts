import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ORCHESTRATOR_MISSION_VERSION,
  buildOrchestratorMission,
} from "./orchestrator-mission.ts";

test("the mission names every declared workspace root", () => {
  const text = buildOrchestratorMission({
    phase: "unbound",
    workspaces: "W=C:/work/W (primary) · D=C:/work/D",
  });
  assert.match(text, /Workspace roots: W=C:\/work\/W/);
  assert.match(text, /D=C:\/work\/D/);
});

test("the mission remains valid without a multi-root set", () => {
  const text = buildOrchestratorMission({ phase: "unbound" });
  assert.doesNotMatch(text, /Workspace roots:/);
  assert.match(text, /orchestrator_start/);
});

test("the mission requires prerequisites, a fresh state read and truthful pause/resume semantics", () => {
  const text = buildOrchestratorMission({ phase: "paused", runId: "r1" });
  assert.match(text, /prerequisites literally/i);
  assert.match(text, /generic \"pls continue\" does not waive a specific earlier condition/i);
  assert.match(text, /fresh orchestrator_status read/i);
  assert.match(text, /warm paused→resume and a boundary-decision reconcile consume NO round/i);
  assert.match(text, /resume never unconditionally starts a repair round and never clears a held row/i);
  assert.match(text, /A released abort has no warm route/i);
});

test("the mission describes the dispatcher contract, not the frozen engine", () => {
  const text = buildOrchestratorMission({ phase: "idle" });
  assert.match(text, /one row is one repository root/i);
  assert.match(text, /orchestrator_dispatch/);
  assert.match(text, /trust the child's report/i);
  assert.match(text, /## Verification/);
  assert.match(text, /Never edit the plan file/);
  assert.match(text, /do not poll/i);
  assert.match(text, /reported/i);
  assert.match(text, /orchestrator_continue/);
  assert.match(text, /orchestrator_accept/);
  assert.doesNotMatch(text, /frozen row/i);
  assert.doesNotMatch(text, /accepted automatically/i);
  assert.doesNotMatch(text, /row checks/i);
});

test("the mission routes external and in-scope blockers separately", () => {
  const text = buildOrchestratorMission({ phase: "idle" });
  assert.match(text, /Status:/);
  assert.match(text, /Suggested:/);
  assert.match(text, /External \/ public policy/i);
  assert.match(text, /do not re-dispatch/i);
  assert.match(text, /orchestrator_abort/);
  assert.match(text, /Internal \/ in scope/i);
  assert.match(text, /orchestrator_continue with the row ref and a SHORT bounded repair/);
  assert.match(text, /SAME child\/session/);
  assert.match(text, /orchestrator_retry with amended `instructions`/);
  assert.match(text, /explicit FRESH child/);
  assert.match(text, /Repair and retry never commit acceptance/i);
  assert.match(text, /final message must list each row's outcome/i);
  assert.doesNotMatch(text, /mark it done"\s*,\s*"If it is blocked/i);
});

test("the mission teaches the canonical Orchestrator grammar", () => {
  const text = buildOrchestratorMission({ phase: "paused" });
  assert.match(
    text,
    /\/orchestrator pause, resume, abort, view, inspect\./,
  );
  assert.match(text, /\/orchestrator resume or orchestrator_resume/);
  assert.doesNotMatch(
    text,
    /\/orchestrator-(?:pause|resume|abort|view)\b/,
  );
});

test("row counts are done/total, never accepted", () => {
  const text = buildOrchestratorMission({
    phase: "running",
    runId: "run-1",
    taskCounts: { done: 2, total: 5 },
  });
  assert.match(text, /2\/5 rows done/);
  assert.doesNotMatch(text, /2\/5 rows accepted/);
});

test("every run phase has a next action, and unbound stays available", () => {
  for (const phase of ["interrupted", "cancelled", "paused", "completed"] as const) {
    const text = buildOrchestratorMission({ phase });
    assert.match(text, /Next action:/, phase);
    assert.doesNotMatch(text, /will be accepted automatically/i, phase);
  }
  assert.match(
    buildOrchestratorMission({ phase: "unbound" }),
    /orchestrator_start/,
  );
});

test("the mission teaches that a terminal run is replaceable", () => {
  const completed = buildOrchestratorMission({ phase: "completed" });
  assert.match(completed, /the run is complete/);
  assert.match(completed, /answer the user/);
  assert.match(completed, /orchestrator_start/);
  assert.match(completed, /replaced, never revived/);

  const cancelled = buildOrchestratorMission({ phase: "cancelled" });
  assert.match(cancelled, /the run was cancelled/);
  assert.match(cancelled, /answer the user/);
  assert.match(cancelled, /orchestrator_start/);
  assert.match(cancelled, /replaced, never revived/);

  for (const text of [completed, cancelled]) {
    assert.match(
      text,
      /A terminal run never blocks a prompt; the parent answers and may start a replacement run\./,
    );
    assert.doesNotMatch(text, /accepted automatically|verify and accept/i);
  }
});

test("the mission version is bumped for the contract change", () => {
  assert.equal(ORCHESTRATOR_MISSION_VERSION, 14);
  assert.match(
    buildOrchestratorMission({ phase: "unbound" }),
    /mission v14/,
  );
});

test("the mission builder stays pure: no I/O, no run lookup", () => {
  const source = readFileSync(new URL("./orchestrator-mission.ts", import.meta.url), "utf8");
  const imports = source.match(/^import .*$/gm) ?? [];
  assert.deepEqual(imports, [
    'import type { OrchestratorRunPhase } from "./orchestrator-run.ts";',
  ]);
  assert.doesNotMatch(source, /readFileSync|fs\.promises|node:fs|orchestratorRun\b/);
});
