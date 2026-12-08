/**
 * Workflow Extension — Director start and execution prompt tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { DIRECTOR_EXECUTION_PROMPT, startDirectorRun } from "./director-start.ts";
import { createDirectorRun } from "./director-run.ts";
import { planHash } from "./utils.ts";

const roadmap = "# Roadmap\n\n1. Storage\n2. API\n";

function readyRun() {
  return createDirectorRun({
    runId: "run-1",
    roadmapPath: "/work/.pi/plans/roadmap-director.md",
    roadmapHash: planHash(roadmap),
    gate: "roadmap",
    createdAt: 1,
  });
}

test("start requires the exact approved roadmap and a ready run", () => {
  const ok = startDirectorRun({
    run: readyRun(),
    roadmapText: roadmap,
    milestones: [{ text: "Storage" }, { text: "API" }],
    caps: { maxMilestones: 3 },
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.value.phase, "running");
    assert.equal(ok.value.rows.length, 2);
  }

  const changed = startDirectorRun({
    run: readyRun(),
    roadmapText: `${roadmap}\nchanged`,
    milestones: [{ text: "Storage" }],
    caps: { maxMilestones: 3 },
  });
  assert.equal(changed.ok, false);

  const notReady = startDirectorRun({
    run: { ...readyRun(), phase: "running" },
    roadmapText: roadmap,
    milestones: [{ text: "Storage" }],
    caps: { maxMilestones: 3 },
  });
  assert.equal(notReady.ok, false);
});

test("the execution prompt names the loop and the capability split", () => {
  assert.match(DIRECTOR_EXECUTION_PROMPT, /director_dispatch/);
  assert.match(DIRECTOR_EXECUTION_PROMPT, /director_answer/);
  assert.match(DIRECTOR_EXECUTION_PROMPT, /director_approve/);
  assert.match(DIRECTOR_EXECUTION_PROMPT, /director_accept/);
  assert.match(DIRECTOR_EXECUTION_PROMPT, /full Build-equivalent/);
  assert.match(DIRECTOR_EXECUTION_PROMPT, /run_end/);
  assert.match(DIRECTOR_EXECUTION_PROMPT, /assumption/);
});
