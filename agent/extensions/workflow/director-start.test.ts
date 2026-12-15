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

import {
  canonicalRosterIdentity,
  validateRosterProposal,
} from "./director-start.ts";

test("roster identity is order-sensitive and whitespace-normalized", () => {
  const roster = [{ text: "M1 alpha", notes: "why" }, { text: "M2 beta" }];
  const identity = canonicalRosterIdentity(roster);
  assert.equal(identity.version, 1);
  assert.equal(identity.count, 2);
  assert.notEqual(
    canonicalRosterIdentity([...roster].reverse()).sha256,
    identity.sha256,
    "a reorder mints a new identity",
  );
  assert.equal(
    canonicalRosterIdentity([
      { text: "M1  alpha\r\n", notes: "why" },
      { text: "M2 beta" },
    ]).sha256,
    identity.sha256,
    "a cosmetic edit does not",
  );
});

test("a roster proposal is bounded, nonempty and unique", () => {
  assert.equal(validateRosterProposal([], { maxMilestones: 4 }).ok, false);
  assert.equal(
    validateRosterProposal([{ text: "M1" }, { text: "M1" }], {
      maxMilestones: 4,
    }).ok,
    false,
  );
  assert.equal(
    validateRosterProposal(
      [{ text: "M1" }, { text: "M2" }, { text: "M3" }, { text: "M4" }, { text: "M5" }],
      { maxMilestones: 4 },
    ).ok,
    false,
  );
  assert.equal(
    validateRosterProposal([{ text: "M1" }, { text: "M2" }], {
      maxMilestones: 4,
    }).ok,
    true,
  );
});

test("a roster from a different body identity never binds", () => {
  const mismatch = startDirectorRun({
    run: readyRun(),
    roadmapText: roadmap,
    milestones: [{ text: "Storage" }, { text: "API" }],
    caps: { maxMilestones: 3 },
    rosterBodyHash: planHash(`${roadmap}\nother`),
  });
  assert.equal(mismatch.ok, false);
  const matching = startDirectorRun({
    run: readyRun(),
    roadmapText: roadmap,
    milestones: [{ text: "Storage" }, { text: "API" }],
    caps: { maxMilestones: 3 },
    rosterBodyHash: planHash(roadmap),
  });
  assert.equal(matching.ok, true);
});

test("a roster entry is bounded", () => {
  assert.equal(
    validateRosterProposal([{ text: "x".repeat(4001) }], {
      maxMilestones: 4,
    }).ok,
    false,
  );
  assert.equal(
    validateRosterProposal([{ text: "M1", notes: "y".repeat(2001) }], {
      maxMilestones: 4,
    }).ok,
    false,
  );
  assert.equal(
    validateRosterProposal([{ text: "M1", notes: "ok" }], {
      maxMilestones: 4,
    }).ok,
    true,
  );
});
