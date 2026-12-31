/**
 * Workflow Extension — Director start and execution prompt tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  bindDirectorProductBrief,
  DIRECTOR_EXECUTION_PROMPT,
  startDirectorRun,
} from "./director-start.ts";
import { createDirectorRun, restoreDirectorRun } from "./director-run.ts";
import {
  createDirectorProjectRecord,
  createGoalRevision,
  decodeDirectorProductBrief,
  directorProductBriefGoalContent,
  milestoneIdentity,
} from "./director-project.ts";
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

function productStartFixture() {
  const roster = [{ text: "Storage" }, { text: "API" }];
  const decoded = decodeDirectorProductBrief({
    mission: "Ship storage and API",
    deliveryTarget: "workspace",
    outcomes: [
      {
        id: "storage",
        statement: "Storage works",
        criticality: "required",
        milestoneIds: [milestoneIdentity("Storage")],
      },
      {
        id: "api",
        statement: "API works",
        criticality: "required",
        dependsOn: ["storage"],
        milestoneIds: [milestoneIdentity("API")],
      },
    ],
  });
  assert.ok(decoded.ok, decoded.ok ? "" : decoded.reason);
  const binding = bindDirectorProductBrief({
    brief: decoded.value,
    planText: roadmap,
    roster,
  });
  assert.ok(binding.ok, binding.ok ? "" : binding.reason);
  const goal = createGoalRevision({
    revision: 1,
    content: directorProductBriefGoalContent(binding.value.brief),
    actor: "human",
    source: "handoff/handoff-1",
    at: 1,
  });
  assert.ok(goal.ok, goal.ok ? "" : goal.reason);
  const project = createDirectorProjectRecord({
    projectId: "project-product",
    goal: goal.value,
    roadmap: {
      path: "/work/.pi/plans/roadmap-director.md",
      digest: planHash(roadmap),
      milestoneIds: roster.map((entry) => milestoneIdentity(entry.text)),
      dependencies: {},
    },
    approval: {
      decisionId: "handoff-1",
      planHash: planHash(roadmap),
      rosterSha256: binding.value.rosterSha256,
      approvedAt: 1,
      limits: { gate: "roadmap", engine: "supervisor", maxMilestones: 3 },
    },
    productBrief: binding.value,
  });
  assert.ok(project.ok, project.ok ? "" : project.reason);
  return {
    roster,
    binding: binding.value,
    run: { ...readyRun(), project: project.value },
  };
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
  assert.match(DIRECTOR_EXECUTION_PROMPT, /bounded read-only inspection/);
  assert.doesNotMatch(DIRECTOR_EXECUTION_PROMPT, /full Build-equivalent/);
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

test("a project-bound start refuses a stale draft, roster or milestone order", () => {
  const roster = [{ text: "Storage" }, { text: "API" }];
  const goal = createGoalRevision({
    revision: 1,
    content: {
      statement: "Ship storage then API.",
      constraints: [],
      successCriteria: [],
      exclusions: [],
      priorities: [],
      unresolvedDecisions: [],
    },
    actor: "human",
    source: "handoff/handoff-1",
    at: 1,
  });
  assert.ok(goal.ok);
  const project = createDirectorProjectRecord({
    projectId: "project-1",
    goal: goal.value,
    roadmap: {
      path: "/work/.pi/plans/roadmap-director.md",
      digest: planHash(roadmap),
      milestoneIds: roster.map((entry) => milestoneIdentity(entry.text)),
      dependencies: {},
    },
    approval: {
      decisionId: "handoff-1",
      planHash: planHash(roadmap),
      rosterSha256: canonicalRosterIdentity(roster).sha256,
      approvedAt: 1,
    },
  });
  assert.ok(project.ok);
  const run = { ...readyRun(), project: project.value };

  const exact = startDirectorRun({
    run,
    roadmapText: roadmap,
    milestones: roster,
    caps: { maxMilestones: 3 },
  });
  assert.equal(exact.ok, true, exact.ok ? "" : exact.reason);

  // Newer bytes: the older approval cannot start them.
  const changedBytes = startDirectorRun({
    run,
    roadmapText: `${roadmap}\nchanged`,
    milestones: roster,
    caps: { maxMilestones: 3 },
  });
  assert.equal(changedBytes.ok, false);

  // A reordered roster is a different approved identity.
  const reordered = startDirectorRun({
    run,
    roadmapText: roadmap,
    milestones: [...roster].reverse(),
    caps: { maxMilestones: 3 },
  });
  assert.equal(reordered.ok, false);

  // A changed roster entry is a different approved identity.
  const reworded = startDirectorRun({
    run,
    roadmapText: roadmap,
    milestones: [{ text: "Storage" }, { text: "API v2" }],
    caps: { maxMilestones: 3 },
  });
  assert.equal(reworded.ok, false);
});


test("product start requires the exact roster and brief, including after restart", () => {
  const fixture = productStartFixture();
  const exact = startDirectorRun({
    run: fixture.run,
    roadmapText: roadmap,
    milestones: fixture.roster,
    caps: { maxMilestones: 3 },
    productBrief: fixture.binding,
  });
  assert.equal(exact.ok, true, exact.ok ? "" : exact.reason);
  assert.equal(exact.ok && exact.value.project?.productBrief?.brief.mission, "Ship storage and API");

  const restored = restoreDirectorRun(JSON.parse(JSON.stringify(fixture.run)));
  assert.equal(restored.ok, true);
  if (restored.ok) {
    const restarted = startDirectorRun({
      run: restored.value,
      roadmapText: roadmap,
      milestones: fixture.roster,
      caps: { maxMilestones: 3 },
      productBrief: fixture.binding,
    });
    assert.equal(restarted.ok, true, restarted.ok ? "" : restarted.reason);
  }

  const absent = bindDirectorProductBrief({
    brief: fixture.binding.brief,
    planText: roadmap,
    roster: [],
  });
  assert.equal(absent.ok, false);
  const noRoster = startDirectorRun({
    run: fixture.run,
    roadmapText: roadmap,
    milestones: [],
    caps: { maxMilestones: 3 },
    productBrief: fixture.binding,
  });
  assert.equal(noRoster.ok, false);
});

test("product start refuses altered criteria and reordered IDs", () => {
  const fixture = productStartFixture();
  const altered = JSON.parse(JSON.stringify(fixture.binding));
  altered.brief.requiredOutcomes[0].statement = "Changed after preview";
  const changed = startDirectorRun({
    run: fixture.run,
    roadmapText: roadmap,
    milestones: fixture.roster,
    caps: { maxMilestones: 3 },
    productBrief: altered,
  });
  assert.equal(changed.ok, false);

  const reorderedRoster = startDirectorRun({
    run: fixture.run,
    roadmapText: roadmap,
    milestones: [...fixture.roster].reverse(),
    caps: { maxMilestones: 3 },
    productBrief: fixture.binding,
  });
  assert.equal(reorderedRoster.ok, false);

  const reorderedOutcomes = startDirectorRun({
    run: fixture.run,
    roadmapText: roadmap,
    milestones: fixture.roster,
    caps: { maxMilestones: 3 },
    productBrief: { ...fixture.binding, outcomeIds: [...fixture.binding.outcomeIds].reverse() },
  });
  assert.equal(reorderedOutcomes.ok, false);

  const unknown = decodeDirectorProductBrief({
    mission: "Ship storage and API",
    outcomes: [
      { id: "storage", statement: "Storage works", milestoneIds: ["missing"] },
    ],
  });
  assert.ok(unknown.ok, unknown.ok ? "" : unknown.reason);
  const unknownBinding = bindDirectorProductBrief({
    brief: unknown.value,
    planText: roadmap,
    roster: fixture.roster,
  });
  assert.equal(unknownBinding.ok, false);
  if (!unknownBinding.ok) assert.match(unknownBinding.reason, /unknown milestone missing/);
});

test("F07: startDirectorRun persists revision-0 roadmap history for both startup paths", () => {
  const started = startDirectorRun({
    run: readyRun(),
    roadmapText: roadmap,
    milestones: [{ text: "Storage" }, { text: "API" }],
    caps: { maxMilestones: 3 },
    reviewRequired: true,
  });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  assert.ok(started.value.roadmapLog, "revision-0 roadmap log is created");
  assert.equal(started.value.roadmapLog.revisions.length, 0);
  assert.equal(
    started.value.roadmapLog.approved.digest,
    planHash(roadmap),
  );
  assert.deepEqual(
    started.value.roadmapLog.approved.ids,
    [milestoneIdentity("Storage"), milestoneIdentity("API")],
  );
  assert.deepEqual(
    started.value.roadmapLog.specs.map((entry) => entry.id),
    [milestoneIdentity("Storage"), milestoneIdentity("API")],
  );
  assert.equal(
    started.value.roadmapLog.effectiveOrder.join(","),
    [milestoneIdentity("Storage"), milestoneIdentity("API")].join(","),
  );
  assert.equal(started.value.reviewRequired, true);
  // Connected configured cap is enforced at startup.
  const overCap = startDirectorRun({
    run: readyRun(),
    roadmapText: roadmap,
    milestones: [{ text: "Storage" }, { text: "API" }],
    caps: { maxMilestones: 1 },
  });
  assert.equal(overCap.ok, false);
});
