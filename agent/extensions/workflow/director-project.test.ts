/**
 * Director project record (pure).
 *
 * The goal revision chain is append-only and idempotent, the roadmap identity
 * binds stable milestone ids, and an older approval can never start newer
 * work. Restore is fail-closed: a tampered record is unreadable authority, not
 * an older goal.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createDirectorProjectRecord,
  createGoalRevision,
  milestoneIdentity,
  projectApprovalMatches,
  restoreDirectorProject,
  reviseDirectorGoal,
  validateRoadmapIdentity,
  type DirectorGoalContent,
  type DirectorProjectRecord,
  type DirectorRoadmapIdentity,
} from "./director-project.ts";
import { bindMilestones, createDirectorRun } from "./director-run.ts";
import {
  createDirectorSupervisorRecord,
  reduceDirectorSupervisor,
} from "./director-supervisor.ts";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

function content(statement: string, extra: Partial<DirectorGoalContent> = {}): DirectorGoalContent {
  return {
    statement,
    constraints: [],
    successCriteria: [],
    exclusions: [],
    priorities: [],
    unresolvedDecisions: [],
    ...extra,
  };
}

function firstGoal(statement = "Ship the project.") {
  const created = createGoalRevision({
    revision: 1,
    content: content(statement),
    actor: "human",
    source: "handoff/handoff-1",
    at: 1,
  });
  assert.ok(created.ok, created.ok ? "" : created.reason);
  return created.value;
}

function project(overrides: { digest?: string; ids?: string[] } = {}): DirectorProjectRecord {
  const ids = overrides.ids ?? ["m-1", "m-2"];
  const digest = overrides.digest ?? DIGEST_A;
  const created = createDirectorProjectRecord({
    projectId: "project-1",
    goal: firstGoal(),
    roadmap: { path: "roadmap.md", digest, milestoneIds: ids, dependencies: {} },
    approval: {
      decisionId: "handoff-1",
      planHash: digest,
      rosterSha256: "roster-1",
      approvedAt: 2,
      limits: {
        gate: "roadmap",
        maxMilestones: 50,
        engine: "supervisor",
        reviewRequired: true,
      },
    },
  });
  assert.ok(created.ok, created.ok ? "" : created.reason);
  return created.value;
}

test("a project links the goal, the authority and the exact roadmap identity", () => {
  const record = project();
  assert.equal(record.goal.revision, 1);
  assert.equal(record.goalHistory.length, 1);
  assert.equal(record.goal.previous, undefined);
  assert.match(record.goal.id, /^goal-1-[a-f0-9]{12}$/);
  assert.equal(record.approval.decisionId, "handoff-1");
  assert.equal(record.roadmap.digest, DIGEST_A);
  assert.deepEqual(record.roadmap.milestoneIds, ["m-1", "m-2"]);
  assert.deepEqual(record.approval.limits, {
    gate: "roadmap",
    maxMilestones: 50,
    engine: "supervisor",
    reviewRequired: true,
  });

  // The approval must bind the digest it is attached to.
  const mismatched = createDirectorProjectRecord({
    projectId: "project-1",
    goal: firstGoal(),
    roadmap: { path: "roadmap.md", digest: DIGEST_A, milestoneIds: ["m-1"], dependencies: {} },
    approval: { decisionId: "handoff-1", planHash: DIGEST_B, approvedAt: 2 },
  });
  assert.equal(mismatched.ok, false);
  if (!mismatched.ok) assert.equal(mismatched.code, "approval_mismatch");
});

test("milestone ids are stable across reorders and distinct per text", () => {
  const a = milestoneIdentity("M01 - baseline");
  const b = milestoneIdentity("M02 - goals");
  assert.equal(a, milestoneIdentity("M01 - baseline"));
  assert.notEqual(a, b);
  // Cosmetic whitespace/line-ending differences are the same milestone.
  assert.equal(a, milestoneIdentity("M01  -  baseline\r\n"));
});

test("goal revisions append and are idempotent per revision", () => {
  const record = project();
  const first = reviseDirectorGoal(record, {
    content: content("Add Linux support."),
    actor: "human",
    source: "steering/turn-1",
    at: 3,
  });
  assert.ok(first.ok);
  assert.equal(first.value.applied, true);
  assert.equal(first.value.record.goal.revision, 2);
  assert.equal(
    first.value.record.goal.previous,
    record.goal.digest,
    "the new revision links the old digest",
  );
  assert.equal(first.value.record.goalHistory.length, 2);
  // The original record is untouched (immutable history).
  assert.equal(record.goalHistory.length, 1);

  // Replaying the SAME revision with the SAME content is a no-op.
  const replay = reviseDirectorGoal(first.value.record, {
    content: content("Add Linux support."),
    actor: "human",
    source: "steering/turn-1",
    at: 99,
    revision: 2,
  });
  assert.ok(replay.ok);
  assert.equal(replay.value.applied, false);
  assert.equal(replay.value.record.goalHistory.length, 2);

  // Different content at an existing revision is a conflict, never a rewrite.
  const conflict = reviseDirectorGoal(first.value.record, {
    content: content("Remove Linux support."),
    actor: "human",
    source: "steering/turn-2",
    at: 4,
    revision: 2,
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.equal(conflict.code, "revision_conflict");

  // A skipped revision is refused.
  const gap = reviseDirectorGoal(first.value.record, {
    content: content("Jump ahead."),
    actor: "human",
    source: "steering/turn-3",
    at: 5,
    revision: 4,
  });
  assert.equal(gap.ok, false);
  if (!gap.ok) assert.equal(gap.code, "revision_gap");
});

test("an approval of an older draft cannot start a newer one", () => {
  const record = project();
  assert.equal(
    projectApprovalMatches(record, {
      planHash: DIGEST_A,
      rosterSha256: "roster-1",
      milestoneIds: ["m-1", "m-2"],
    }).ok,
    true,
  );
  const cases: Array<{ planHash: string; rosterSha256?: string; milestoneIds?: string[] }> = [
    { planHash: DIGEST_B },
    { planHash: DIGEST_A, rosterSha256: "roster-2" },
    { planHash: DIGEST_A, rosterSha256: "roster-1", milestoneIds: ["m-2", "m-1"] },
    { planHash: DIGEST_A, rosterSha256: "roster-1", milestoneIds: ["m-1"] },
  ];
  for (const observed of cases) {
    const result = projectApprovalMatches(record, observed);
    assert.equal(result.ok, false, `${JSON.stringify(observed)} must refuse`);
    if (!result.ok) assert.equal(result.code, "approval_mismatch");
  }
});

test("roadmap identity refuses duplicates, unknown dependencies and cycles", () => {
  const base = {
    path: "roadmap.md",
    digest: DIGEST_A,
    milestoneIds: ["m-1", "m-2"],
    dependencies: {},
  };
  assert.equal(validateRoadmapIdentity(base).ok, true);
  const invalidCases: DirectorRoadmapIdentity[] = [
    { ...base, milestoneIds: ["m-1", "m-1"] },
    { ...base, dependencies: { "m-1": ["m-9"] } },
    { ...base, dependencies: { "m-9": ["m-1"] } },
    { ...base, dependencies: { "m-1": ["m-1"] } },
    { ...base, dependencies: { "m-1": ["m-2"], "m-2": ["m-1"] } },
    { ...base, digest: "not-a-digest" },
    { ...base, milestoneIds: [] },
  ];
  for (const invalid of invalidCases) {
    assert.equal(
      validateRoadmapIdentity(invalid).ok,
      false,
      `${JSON.stringify(invalid)} must refuse`,
    );
  }
});

test("restore is fail-closed for legacy, tampered and valid records", () => {
  // Older runs have no project: history with no new rights.
  assert.equal(restoreDirectorProject(undefined).kind, "none");
  assert.equal(restoreDirectorProject(null).kind, "none");

  const record = project();
  const roundTrip = restoreDirectorProject(JSON.parse(JSON.stringify(record)));
  assert.equal(roundTrip.kind, "restored");
  if (roundTrip.kind === "restored") {
    assert.deepEqual(roundTrip.project, record);
  }

  const tampered = (mutate: (copy: Record<string, unknown>) => void) => {
    const copy = JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
    mutate(copy);
    return restoreDirectorProject(copy);
  };
  // A rewritten goal digest is not a new revision.
  assert.equal(
    tampered((copy) => {
      (copy.goal as Record<string, unknown>).digest = DIGEST_B;
    }).kind,
    "unreadable",
  );
  // A rewritten roadmap digest no longer matches the approval.
  assert.equal(
    tampered((copy) => {
      (copy.roadmap as Record<string, unknown>).digest = DIGEST_B;
    }).kind,
    "unreadable",
  );
  // A skipped history revision is a broken chain.
  assert.equal(
    tampered((copy) => {
      const history = copy.goalHistory as Array<Record<string, unknown>>;
      history.push({ ...history[0], revision: 3 });
    }).kind,
    "unreadable",
  );
  // Unknown/future versions never fall back to the older goal.
  assert.equal(tampered((copy) => (copy.version = 99)).kind, "unreadable");
  assert.equal(restoreDirectorProject("garbage").kind, "unreadable");
});

test("the Supervisor applies a goal revision once and fences open rows", () => {
  const digest = "d".repeat(64);
  const run = createDirectorRun({
    runId: "run-goal",
    roadmapPath: "/p/roadmap.md",
    roadmapHash: digest,
    gate: "roadmap",
    project: project({ digest }),
    createdAt: 1,
  });
  const bound = bindMilestones(run, [{ text: "one" }, { text: "two" }], {
    maxMilestones: 5,
  });
  assert.ok(bound.ok);
  const record = createDirectorSupervisorRecord(bound.value);
  const revised = reviseDirectorGoal(record.run.project as DirectorProjectRecord, {
    content: content("Add Linux support.", { successCriteria: ["Linux works"] }),
    actor: "human",
    source: "steering/1",
    at: 5,
  });
  assert.ok(revised.ok);
  const event = {
    type: "goal_revised" as const,
    project: revised.value.record,
    fence: true,
    at: 6,
  };
  const first = reduceDirectorSupervisor(record, event);
  assert.ok(first.ok);
  assert.equal(first.changed, true);
  assert.equal(first.record.run.project?.goal.revision, 2);
  for (const row of first.record.run.rows) {
    assert.equal(row.needsRevalidation?.revisionId, first.record.run.project?.goal.id);
  }
  // Replay is a no-op, never a second apply.
  const replay = reduceDirectorSupervisor(first.record, event);
  assert.ok(replay.ok);
  assert.equal(replay.changed, false);
  // The same revision with a different digest is a conflict.
  const conflict = reduceDirectorSupervisor(first.record, {
    ...event,
    project: {
      ...revised.value.record,
      goal: { ...revised.value.record.goal, digest: "f".repeat(64) },
    },
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.equal(conflict.code, "revision_conflict");
  // A revision that skips one number is a gap.
  const third = reviseDirectorGoal(revised.value.record, {
    content: content("Third."),
    actor: "human",
    source: "steering/2",
    at: 7,
  });
  assert.ok(third.ok);
  const gap = reduceDirectorSupervisor(record, {
    type: "goal_revised",
    project: third.value.record,
    at: 8,
  });
  assert.equal(gap.ok, false);
  if (!gap.ok) assert.equal(gap.code, "revision_gap");
});
