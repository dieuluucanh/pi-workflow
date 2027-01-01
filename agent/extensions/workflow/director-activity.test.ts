/**
 * Director composer projection tests.
 *
 * Pure: no editor, no child session, no provider. They pin every
 * `DirectorChildPhase` line and, most importantly, the Esc matrix: a repeat
 * press while a child is held must be consumed and never become an abort, and
 * a Director-wide pause must be resumed only through `/director resume`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  composerPauseOwner,
  directorActivity,
  type DirectorActivityInput,
} from "./director-activity.ts";
import type { DirectorChildPhase } from "./director-child-controller.ts";

function input(
  childPhase: DirectorChildPhase | undefined,
  over: Omit<DirectorActivityInput, "childPhase"> = {},
): DirectorActivityInput {
  return {
    runPhase: "running",
    ...(childPhase === undefined ? {} : { childPhase }),
    escAvailable: true,
    ...over,
  };
}

test("no run and no child has no Director composer activity", () => {
  assert.equal(directorActivity({}), undefined);
  assert.equal(directorActivity(input(undefined)), undefined);
  assert.equal(directorActivity(input("idle")), undefined);
  assert.equal(directorActivity(input("disposed")), undefined);
  assert.equal(directorActivity(input("running", { owned: false })), undefined);
});

test("starting and running advertise the Esc pause", () => {
  const starting = directorActivity(input("starting"));
  assert.ok(starting);
  assert.equal(
    starting.line,
    "Child starting · ESC or /director pause · /director status",
  );
  assert.equal(starting.esc, "pause");
  assert.equal(starting.busy, true);

  const running = directorActivity(input("running"));
  assert.ok(running);
  assert.equal(
    running.line,
    "Child working · ESC or /director pause · /director status",
  );
  assert.equal(running.compact, "Child working");
  assert.equal(running.esc, "pause");
  assert.equal(running.busy, true);
});

test("a held child swallows Esc instead of aborting the root turn", () => {
  for (const phase of ["paused", "plan_ready", "run_end"] as const) {
    const activity = directorActivity(input(phase));
    assert.ok(activity, phase);
    assert.equal(activity.esc, "swallow", phase);
    assert.equal(activity.busy, false, phase);
  }
  const paused = directorActivity(input("paused"));
  assert.ok(paused);
  assert.equal(paused.paused, true);
  assert.match(paused.line, /\/director resume/);
});

test("a pending question offers the legal pause but names the answer route", () => {
  const activity = directorActivity(input("question_pending"));
  assert.ok(activity);
  assert.match(activity.line, /ESC or \/director pause/);
  assert.match(activity.line, /director_answer/);
  assert.equal(activity.esc, "pause");
});

test("failed and timed out never trap Esc, and disposed has no surface", () => {
  assert.equal(directorActivity(input("failed"))?.esc, "pass");
  assert.equal(directorActivity(input("timeout"))?.esc, "pass");
  assert.equal(directorActivity(input("disposed")), undefined);
});

test("a Director-wide pause overrides every child phase", () => {
  for (const phase of ["running", "paused", "plan_ready"] as const) {
    const activity = directorActivity(input(phase, { runPhase: "paused" }));
    assert.ok(activity, phase);
    assert.equal(
      activity.line,
      "Director ready · Run paused · /director resume to continue · /director status",
    );
    assert.equal(activity.esc, "swallow", phase);
    assert.equal(activity.paused, true, phase);
  }
});

test("without the Workflow editor the hint names the command, not Esc", () => {
  const running = directorActivity(input("running", { escAvailable: false }));
  assert.ok(running);
  assert.equal(running.line, "Child working · /director pause · /director status");
  assert.equal(running.compact, "Child working");
  // Esc ownership does not change: the host can still not abort the turn.
  assert.equal(running.esc, "pause");
});

test("the Director root actor changes while child facts stay independent", () => {
  for (const childPhase of ["running", "paused", "plan_ready", "run_end"] as const) {
    const idle = directorActivity(input(childPhase));
    const active = directorActivity(input(childPhase, { rootActivity: "working" }));
    assert.ok(idle, childPhase);
    assert.ok(active, childPhase);
    assert.notEqual(active, undefined);
    assert.notEqual(active.line, idle.line, childPhase);
    assert.match(active.line, /^Director working · /, childPhase);
    assert.equal(active.busy, true, childPhase);
    assert.equal(active.esc, idle.esc, childPhase);
    assert.equal(active.paused, idle.paused, childPhase);
  }
  const failed = directorActivity(input("paused", { rootActivity: "failed" }));
  assert.ok(failed);
  assert.match(failed.line, /^Parent request failed · /);
});

test("composerPauseOwner keeps one route per mode", () => {
  assert.equal(composerPauseOwner("director"), "director");
  assert.equal(composerPauseOwner("orchestrator"), "orchestrator");
  assert.equal(composerPauseOwner("plan"), "none");
  assert.equal(composerPauseOwner("build"), "none");
  assert.equal(composerPauseOwner(null), "none");
});
