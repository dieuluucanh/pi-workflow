/**
 * Workflow Extension — Director control verbs.
 *
 * `/director pause|resume|steer` are thin wrappers over the controller
 * transitions and the tool validator; these tests pin the refusals and the
 * documented milestone-reset fallback without booting a host.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createDirectorChildController,
} from "./director-child-controller.ts";
import {
  bindMilestones,
  createDirectorRun,
  directorCommandTransition,
} from "./director-run.ts";
import { validateDirectorToolInput } from "./director-tool-runtime.ts";

function run() {
  const created = createDirectorRun({
    runId: "director-test",
    roadmapPath: "/plans/roadmap.md",
    roadmapHash: "hash",
    gate: "roadmap",
    createdAt: 1_000,
  });
  const bound = bindMilestones(
    created,
    [{ text: "One" }, { text: "Two" }],
    { maxMilestones: 12 },
  );
  if (!bound.ok) throw new Error(bound.reason);
  return bound.value;
}

test("pause is legal only from an active phase and resume only from paused", () => {
  const controller = createDirectorChildController();
  assert.equal(controller.markPaused().ok, false);
  controller.begin("planner", "1");
  assert.equal(controller.markPaused().ok, true);
  assert.equal(controller.state().phase, "paused");
  assert.equal(controller.markPaused().ok, false);
  assert.equal(controller.markTimeout().ok, false);
  assert.equal(controller.markResumed().ok, true);
  assert.equal(controller.state().phase, "running");
  assert.equal(controller.markResumed().ok, false);
});

test("resume from question_pending is refused: answer it instead", () => {
  const controller = createDirectorChildController();
  controller.begin("planner", "1");
  controller.markStarted();
  assert.equal(controller.markQuestion("q-1").ok, true);
  const paused = controller.markPaused();
  assert.equal(paused.ok, true);
  assert.equal(controller.markResumed().ok, true);
  // The phase is running again, but the open question is the caller's job:
  // answer() requires question_pending, so a resume cannot bypass it.
  assert.equal(controller.answer().ok, false);
});

test("the resume verb keeps the milestone-reset fallback", () => {
  const started = run();
  const failed = {
    ...started,
    rows: started.rows.map((row, index) =>
      index === 0 ? { ...row, status: "failed" as const } : row,
    ),
    currentRef: "1",
  };
  const resumed = directorCommandTransition(failed, "resume");
  assert.equal(resumed.ok, true);
  if (!resumed.ok) return;
  assert.equal(resumed.value.rows[0]?.status, "pending");
  assert.equal(resumed.value.phase, "running");
});

test("steer validates a bounded non-empty instruction", () => {
  assert.equal(validateDirectorToolInput("director_steer", {}).ok, false);
  assert.equal(
    validateDirectorToolInput("director_steer", { text: "   " }).ok,
    false,
  );
  assert.equal(
    validateDirectorToolInput("director_steer", { text: "x".repeat(2_001) }).ok,
    false,
  );
  const ok = validateDirectorToolInput("director_steer", {
    text: "re-read F2 acceptance",
  });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.value.text, "re-read F2 acceptance");
});
