/**
 * Director roadmap revisions (pure).
 *
 * The approved roadmap bytes are immutable; later changes are append-only
 * revisions that never rewrite an accepted outcome and never apply twice.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { milestoneIdentity } from "./director-project.ts";
import {
  bindMilestones,
  createDirectorRun,
  type DirectorMilestone,
} from "./director-run.ts";
import {
  createDirectorSupervisorRecord,
  reduceDirectorSupervisor,
} from "./director-supervisor.ts";
import {
  activeRoadmapSpecs,
  applyRoadmapRevision,
  createRoadmapLog,
  projectRoadmapRevision,
  restoreRoadmapLog,
  type DirectorRoadmapLog,
  type DirectorRoadmapOperation,
  type ProjectableRoadmapRow,
} from "./director-roadmap.ts";

const DIGEST_A = "a".repeat(64);
const ID_1 = milestoneIdentity("M1 one");
const ID_2 = milestoneIdentity("M2 two");

function baseLog(
  dependencies: Record<string, string[]> = {},
): DirectorRoadmapLog {
  const created = createRoadmapLog({
    approvedDigest: DIGEST_A,
    milestones: [{ text: "M1 one" }, { text: "M2 two" }],
    dependencies,
  });
  assert.ok(created.ok, created.ok ? "" : created.reason);
  return created.value;
}

function applied(
  log: DirectorRoadmapLog,
  operations: Parameters<typeof applyRoadmapRevision>[1]["operations"],
  extra: Partial<Parameters<typeof applyRoadmapRevision>[1]> = {},
) {
  const result = applyRoadmapRevision(log, {
    operations,
    actor: "director",
    cause: "integration failure",
    goalDigest: "goal-1",
    at: 100,
    ...extra,
  });
  assert.ok(result.ok, result.ok ? "" : `${result.code}: ${result.reason}`);
  return result.value;
}

test("the approved identity stays separate from later execution revisions", () => {
  const log = baseLog();
  assert.deepEqual(log.approved.ids, [ID_1, ID_2]);
  const next = applied(log, [
    { op: "add", text: "Repair the integration defect", dependsOn: [ID_2] },
  ]);
  assert.equal(next.applied, true);
  // The approved identity is never edited in place.
  assert.deepEqual(next.log.approved.ids, [ID_1, ID_2]);
  assert.equal(next.log.revisions.length, 1);
  assert.equal(next.log.effectiveOrder.length, 3);
  assert.equal(next.revision.previousDigest, log.headDigest);
  assert.equal(next.revision.goalDigest, "goal-1");
  assert.equal(next.revision.actor, "director");
  assert.equal(next.revision.cause, "integration failure");
  assert.deepEqual(next.revision.effectiveOrder, next.log.effectiveOrder);
  assert.notEqual(next.log.headDigest, log.headDigest);
  // The original log is untouched (immutable history).
  assert.equal(log.revisions.length, 0);
});

test("an integration failure adds repair and recheck milestones", () => {
  const log = baseLog();
  const repair = applied(log, [
    { op: "add", text: "Repair the integration defect", dependsOn: [ID_2] },
  ]);
  const repairId = repair.log.effectiveOrder[2] as string;
  const recheck = applied(repair.log, [
    { op: "add", text: "Recheck the integration", dependsOn: [repairId] },
  ]);
  assert.equal(recheck.log.revisions.length, 2);
  assert.deepEqual(
    activeRoadmapSpecs(recheck.log).map((spec) => spec.text),
    ["M1 one", "M2 two", "Repair the integration defect", "Recheck the integration"],
  );
  const recheckSpec = activeRoadmapSpecs(recheck.log)[3];
  assert.deepEqual(recheckSpec?.dependsOn, [repairId]);
  // Both corrective milestones are marked as such, not as original scope.
  assert.equal(activeRoadmapSpecs(recheck.log)[2]?.origin, "corrective");
});

test("accepted or live outcomes are never rewritten", () => {
  const log = baseLog();
  for (const operation of [
    { op: "replace", id: ID_2, text: "Rewritten" },
    { op: "retire", id: ID_2, reason: "no longer needed" },
    { op: "split", id: ID_2, into: [{ text: "part a" }, { text: "part b" }] },
    { op: "combine", ids: [ID_1, ID_2], text: "merged" },
  ] satisfies readonly DirectorRoadmapOperation[]) {
    const result = applyRoadmapRevision(log, {
      operations: [operation],
      actor: "director",
      cause: "x",
      goalDigest: "goal-1",
      lockedIds: [ID_2],
      at: 1,
    });
    assert.equal(result.ok, false, `${operation.op} must refuse a locked id`);
    if (!result.ok) assert.equal(result.code, "locked_milestone");
  }
});

test("replay is idempotent and conflicting or obsolete revisions are refused", () => {
  const log = baseLog();
  const operations = [
    { op: "add", text: "Repair the integration defect" },
  ] satisfies Parameters<typeof applyRoadmapRevision>[1]["operations"];
  const first = applied(log, operations);
  // Same revision, same body: a no-op.
  const replay = applied(first.log, operations, { revision: 1 });
  assert.equal(replay.applied, false);
  assert.equal(replay.log, first.log);
  // Same revision, different body: a conflict, never a second apply.
  const conflicting = applyRoadmapRevision(first.log, {
    operations: [{ op: "add", text: "Something else" }],
    actor: "director",
    cause: "x",
    goalDigest: "goal-1",
    revision: 1,
    at: 2,
  });
  assert.equal(conflicting.ok, false);
  if (!conflicting.ok) assert.equal(conflicting.code, "revision_conflict");
  // An obsolete base is refused.
  const obsolete = applyRoadmapRevision(first.log, {
    operations: [{ op: "add", text: "Later" }],
    actor: "director",
    cause: "x",
    goalDigest: "goal-1",
    baseRevision: 0,
    at: 3,
  });
  assert.equal(obsolete.ok, false);
  if (!obsolete.ok) assert.equal(obsolete.code, "obsolete_base");
  // A gap is refused.
  const gap = applyRoadmapRevision(first.log, {
    operations: [{ op: "add", text: "Later" }],
    actor: "director",
    cause: "x",
    goalDigest: "goal-1",
    revision: 3,
    at: 4,
  });
  assert.equal(gap.ok, false);
  if (!gap.ok) assert.equal(gap.code, "revision_gap");
});

test("order and dependency validation", () => {
  const log = baseLog({ [ID_2]: [ID_1] });
  const reversed = applyRoadmapRevision(log, {
    operations: [{ op: "reorder", order: [ID_2, ID_1] }],
    actor: "human",
    cause: "x",
    goalDigest: "goal-1",
    at: 1,
  });
  assert.equal(reversed.ok, false, "a dependent may never precede its dependency");
  const missing = applyRoadmapRevision(log, {
    operations: [{ op: "reorder", order: [ID_1] }],
    actor: "human",
    cause: "x",
    goalDigest: "goal-1",
    at: 1,
  });
  assert.equal(missing.ok, false, "the order must name every active milestone");
  const ok = applied(log, [{ op: "reorder", order: [ID_1, ID_2] }]);
  assert.deepEqual(ok.log.effectiveOrder, [ID_1, ID_2]);

  // Retiring a milestone with active dependents is refused.
  const retire = applyRoadmapRevision(log, {
    operations: [{ op: "retire", id: ID_1, reason: "x" }],
    actor: "human",
    cause: "x",
    goalDigest: "goal-1",
    at: 1,
  });
  assert.equal(retire.ok, false);
  if (!retire.ok) assert.equal(retire.code, "dependent_outcomes");

  // A cycle in the approved baseline is refused.
  const cycle = createRoadmapLog({
    approvedDigest: DIGEST_A,
    milestones: [{ text: "A" }, { text: "B" }],
    dependencies: {
      [milestoneIdentity("A")]: [milestoneIdentity("B")],
      [milestoneIdentity("B")]: [milestoneIdentity("A")],
    },
  });
  assert.equal(cycle.ok, false);
  if (!cycle.ok) assert.equal(cycle.code, "dependency_cycle");
});

test("the projection appends corrective rows and never rewrites accepted rows", () => {
  const log = baseLog();
  const revision = applied(log, [
    { op: "add", text: "Repair the integration defect", dependsOn: [ID_2] },
  ]);
  const accepted = {
    ref: "1",
    text: "M1 one",
    milestoneId: ID_1,
    status: "accepted",
  };
  const failed = { ref: "2", text: "M2 two", milestoneId: ID_2, status: "failed" };
  const rows = projectRoadmapRevision({
    rows: [accepted, failed],
    log: revision.log,
    revision: revision.revision,
    at: 10,
    createRow: (spec, ref) => ({
      ref,
      text: spec.text,
      milestoneId: spec.id,
      status: "pending",
    }),
    retireRow: (row, spec, at) => ({
      ...row,
      status: "skipped",
      notes: `retired by ${spec.retired?.revisionId ?? "revision"} at ${at}`,
    }),
  });
  assert.deepEqual(rows[0], accepted, "an accepted row is byte-identical");
  assert.equal(rows.length, 3);
  assert.equal(rows[2]?.ref, "3");
  assert.equal(rows[2]?.text, "Repair the integration defect");

  // A later retire closes an OPEN row truthfully but keeps history rows.
  // A fresh log: retiring a milestone with active dependents is refused.
  const retired = applied(baseLog(), [{ op: "retire", id: ID_2, reason: "superseded" }]);
  const projected = projectRoadmapRevision({
    rows: [accepted, failed],
    log: retired.log,
    revision: retired.revision,
    at: 20,
    createRow: (spec, ref) => ({
      ref,
      text: spec.text,
      milestoneId: spec.id,
      status: "pending",
    }),
    retireRow: (row, spec, at) => ({
      ...row,
      status: "skipped",
      notes: `retired by ${spec.retired?.revisionId ?? "revision"} at ${at}`,
    }),
  });
  assert.deepEqual(projected[0], accepted);
  assert.equal(projected[1]?.status, "skipped");

  // A replace marks the changed open row for revalidation, never the
  // accepted one.
  const replaced = applied(baseLog(), [
    { op: "replace", id: ID_2, text: "M2 two, revised" },
  ]);
  const reprojected = projectRoadmapRevision<ProjectableRoadmapRow>({
    rows: [accepted, failed],
    log: replaced.log,
    revision: replaced.revision,
    at: 30,
    createRow: (spec, ref) => ({
      ref,
      text: spec.text,
      milestoneId: spec.id,
      status: "pending",
    }),
    retireRow: (row) => row,
  });
  assert.deepEqual(reprojected[0], accepted);
  assert.equal(reprojected[1]?.text, "M2 two, revised");
  assert.equal(
    reprojected[1]?.needsRevalidation?.revisionId,
    replaced.revision.id,
  );
});

test("restore is fail-closed and round-trips", () => {
  assert.equal(restoreRoadmapLog(undefined).kind, "none");
  const log = applied(baseLog(), [{ op: "add", text: "Repair" }]).log;
  const roundTrip = restoreRoadmapLog(JSON.parse(JSON.stringify(log)));
  assert.equal(roundTrip.kind, "restored");
  if (roundTrip.kind === "restored") {
    assert.equal(roundTrip.log.headDigest, log.headDigest);
    assert.equal(roundTrip.log.revisions.length, 1);
  }
  const tampered = restoreRoadmapLog({ ...log, headDigest: DIGEST_A });
  assert.equal(tampered.kind, "unreadable");
  const skipped = restoreRoadmapLog({
    ...log,
    revisions: [{ ...log.revisions[0], revision: 2 }],
  });
  assert.equal(skipped.kind, "unreadable");
  const brokenChain = restoreRoadmapLog({
    ...log,
    revisions: [
      log.revisions[0],
      { ...log.revisions[0], revision: 2, id: "roadmap-2-x", digest: "x".repeat(64) },
    ],
  });
  assert.equal(brokenChain.kind, "unreadable");
  assert.equal(restoreRoadmapLog("garbage").kind, "unreadable");
});

test("the Supervisor applies a roadmap revision once and never rewrites an accepted row", () => {
  const log = baseLog();
  const base = createDirectorRun({
    runId: "run-roadmap",
    roadmapPath: "/p/roadmap.md",
    roadmapHash: DIGEST_A,
    gate: "roadmap",
    createdAt: 1,
  });
  const bound = bindMilestones(
    base,
    [{ text: "M1 one" }, { text: "M2 two" }],
    { maxMilestones: 5 },
  );
  assert.ok(bound.ok);
  const record = createDirectorSupervisorRecord({ ...bound.value, roadmapLog: log });

  const revision = applied(log, [
    { op: "add", text: "Repair the integration defect", dependsOn: [ID_2] },
  ]);
  const projectedRows: DirectorMilestone[] = projectRoadmapRevision<DirectorMilestone>({
    rows: record.run.rows,
    log: revision.log,
    revision: revision.revision,
    at: 10,
    createRow: (spec, ref) => ({
      ref,
      text: spec.text,
      milestoneId: spec.id,
      status: "pending",
      plannerAttempts: 0,
      orchestratorAttempts: 0,
      feedbackRounds: 0,
      questions: 0,
      attempts: [],
    }),
    retireRow: (row) => row,
  });
  const event = {
    type: "roadmap_revised" as const,
    run: { ...record.run, roadmapLog: revision.log, rows: projectedRows },
    revisionId: revision.revision.id,
    at: 11,
  };
  const first = reduceDirectorSupervisor(record, event);
  assert.ok(first.ok);
  assert.equal(first.changed, true);
  // Replay of the same revision is a no-op, never a second apply.
  const replay = reduceDirectorSupervisor(first.record, event);
  assert.ok(replay.ok);
  assert.equal(replay.changed, false);

  // An accepted row is never rewritten by a revision.
  const acceptedRecord = {
    ...first.record,
    run: {
      ...first.record.run,
      rows: first.record.run.rows.map((row, index) =>
        index === 0 ? { ...row, status: "accepted" as const } : row,
      ),
    },
  };
  const nextRevision = applied(revision.log, [
    { op: "add", text: "Recheck the integration" },
  ]);
  const rewritten = reduceDirectorSupervisor(acceptedRecord, {
    type: "roadmap_revised",
    run: {
      ...acceptedRecord.run,
      roadmapLog: nextRevision.log,
      rows: acceptedRecord.run.rows.map((row, index) =>
        index === 0 ? { ...row, text: "rewritten" } : row,
      ),
    },
    revisionId: nextRevision.revision.id,
    at: 12,
  });
  assert.equal(rewritten.ok, false);
  if (!rewritten.ok) assert.equal(rewritten.code, "accepted_row_rewritten");

  // A revision authored against an obsolete base is refused.
  const forgedLog = {
    ...nextRevision.log,
    revisions: nextRevision.log.revisions.map((entry, index) =>
      index === 1 ? { ...entry, previousDigest: "0".repeat(64) } : entry,
    ),
  };
  const obsolete = reduceDirectorSupervisor(first.record, {
    type: "roadmap_revised",
    run: { ...first.record.run, roadmapLog: forgedLog },
    revisionId: nextRevision.revision.id,
    at: 13,
  });
  assert.equal(obsolete.ok, false);
  if (!obsolete.ok) assert.equal(obsolete.code, "obsolete_base");
});
