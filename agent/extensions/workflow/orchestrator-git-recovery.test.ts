/**
 * Terminal-run merge recovery: codec, fences and read-only/vs-write contracts.
 *
 * These cases are pure data handling. The real-factory tool flow (preview →
 * adopt → finalize against a disposable repository) lives in
 * `orchestrator-git-recovery.integration.test.ts`.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  GIT_RECOVERY_RECORD_VERSION,
  gitRecoveryPreviewToken,
  parseStageEntries,
  recoveryObservationRefusal,
  recoveryRecordStillBinds,
  restoreGitRecoveryRecord,
  sameRecoverySource,
  tryAcquireCommitLease,
  commitLeaseHeld,
  sameRecoveryTarget,
  type GitRecoveryIdentity,
  type GitRecoveryObservation,
  type GitRecoveryRecord,
} from "./orchestrator-git-recovery.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const TREE = "d".repeat(40);

function identity(over: Partial<GitRecoveryIdentity> = {}): GitRecoveryIdentity {
  return {
    runId: "run-mx91c48o-orchestrator-work",
    rowRef: "1",
    attemptId: "row-1-attempt-mx95hl83-5",
    revision: 11,
    repoRoot: "C:/repo",
    branch: "feature/director-mode",
    firstParent: A,
    source: B,
    ...over,
  };
}

function observation(over: Partial<GitRecoveryObservation> = {}): GitRecoveryObservation {
  return {
    repoRoot: "C:/repo",
    gitDir: "C:/repo/.git",
    branch: "feature/director-mode",
    head: A,
    mergeHead: B,
    foreignOperation: false,
    unmerged: [],
    tree: TREE,
    paths: [{ path: "src/a.ts", mode: "100644", blob: C }],
    truncated: false,
    ...over,
  };
}

function record(over: Partial<GitRecoveryRecord> = {}): GitRecoveryRecord {
  const base: GitRecoveryRecord = {
    version: GIT_RECOVERY_RECORD_VERSION,
    phase: "reviewed",
    identity: identity(),
    createdAt: 1,
    updatedAt: 2,
    previewToken: gitRecoveryPreviewToken(identity(), observation()),
    reviewed: {
      mergeHead: B,
      tree: TREE,
      paths: [{ path: "src/a.ts", mode: "100644", blob: C }],
      at: 2,
    },
  };
  return { ...base, ...over };
}

test("a reviewed recovery record round-trips without losing its sealed identity", () => {
  const parsed = restoreGitRecoveryRecord(JSON.parse(JSON.stringify(record())));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.record.identity, identity());
  assert.equal(parsed.record.phase, "reviewed");
  assert.equal(parsed.record.reviewed?.tree, TREE);
  assert.equal(parsed.record.reviewed?.paths[0]?.path, "src/a.ts");
});

test("an unknown record version is refused instead of being silently trusted", () => {
  const parsed = restoreGitRecoveryRecord({ ...record(), version: 2 });
  assert.equal(parsed.ok, false);
});

test("a malformed field holds the record in repair_needed, it is not dropped", () => {
  const parsed = restoreGitRecoveryRecord({
    ...record(),
    phase: "artifact_verified",
    reviewed: { ...record().reviewed, tree: "not-a-tree" },
    proof: { head: A, tree: TREE, firstParent: A, secondParent: B, branch: "b", at: 3 },
    writeIntent: { tree: TREE, firstParent: A, secondParent: B, branch: "b", at: 3 },
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.record.phase, "repair_needed");
  assert.match(String(parsed.record.repairReason), /reviewed/i);
});

test("artifact_verified requires both a write intent and a proof", () => {
  const parsed = restoreGitRecoveryRecord({
    ...record(),
    phase: "artifact_verified",
    proof: { head: A, tree: TREE, firstParent: A, secondParent: B, branch: "b", at: 3 },
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.record.phase, "repair_needed");
});

test("preview refuses a foreign branch, a different parent or a foreign operation", () => {
  const id = identity();
  assert.match(
    String(recoveryObservationRefusal(id, observation({ branch: "dev" }))),
    /branch/i,
  );
  assert.match(
    String(recoveryObservationRefusal(id, observation({ head: C }))),
    /HEAD/i,
  );
  assert.match(
    String(recoveryObservationRefusal(id, observation({ mergeHead: C }))),
    /approved source/i,
  );
  assert.match(
    String(recoveryObservationRefusal(id, observation({ foreignOperation: true }))),
    /rebase|cherry-pick/i,
  );
  assert.match(
    String(recoveryObservationRefusal(id, observation({ truncated: true }))),
    /truncated/i,
  );
  assert.equal(recoveryObservationRefusal(id, observation()), undefined);
});

test("unresolved conflict stages block the candidate; canonical paths are required", () => {
  const id = identity();
  assert.match(
    String(
      recoveryObservationRefusal(id, observation({ unmerged: ["src/a.ts"] })),
    ),
    /unmerged/i,
  );
  assert.match(
    String(
      recoveryObservationRefusal(
        id,
        observation({ paths: [{ path: "../escape", mode: "100644", blob: C }] }),
      ),
    ),
    /canonical/i,
  );
});

test("stage parsing separates stage-0 entries from unresolved conflicts", () => {
  const stdout = [
    `100644 ${C} 0\tsrc/a.ts`,
    `100644 ${C} 1\tconflict.ts`,
    `100755 ${C} 2\tconflict.ts`,
    "garbage line",
  ].join("\n");
  const parsed = parseStageEntries(stdout);
  assert.deepEqual(parsed.staged, [{ path: "src/a.ts", mode: "100644", blob: C }]);
  assert.deepEqual(parsed.unmerged, ["conflict.ts"]);
});

test("the preview token is stable for identical state and changes on drift", () => {
  const id = identity();
  const first = gitRecoveryPreviewToken(id, observation());
  assert.equal(gitRecoveryPreviewToken(id, observation()), first);
  assert.notEqual(
    gitRecoveryPreviewToken(id, observation({ tree: A })),
    first,
  );
  assert.notEqual(
    gitRecoveryPreviewToken(id, observation({ unmerged: ["x"] })),
    first,
  );
  assert.notEqual(
    gitRecoveryPreviewToken({ ...id, revision: 12 }, observation()),
    first,
  );
});

test("a record only binds its exact sealed source and exact target", () => {
  const rec = record();
  assert.equal(recoveryRecordStillBinds(rec, identity()), true);
  assert.equal(recoveryRecordStillBinds(rec, identity({ revision: 12 })), false);
  assert.equal(recoveryRecordStillBinds(rec, identity({ attemptId: null })), false);
  assert.equal(
    recoveryRecordStillBinds(rec, identity({ branch: "dev" })),
    false,
  );
  assert.equal(sameRecoverySource(rec.identity, identity()), true);
  assert.equal(sameRecoveryTarget(rec.identity, identity({ source: C })), false);
});

test("a second concurrent merge commit for the same worktree is refused", () => {
  const release = tryAcquireCommitLease("C:/repo");
  assert.ok(release);
  assert.equal(commitLeaseHeld("C:/repo"), true);
  assert.equal(tryAcquireCommitLease("C:/repo"), undefined);
  // A different worktree has its own lease.
  const other = tryAcquireCommitLease("C:/other");
  assert.ok(other);
  other?.();
  release?.();
  assert.equal(commitLeaseHeld("C:/repo"), false);
  const again = tryAcquireCommitLease("C:/repo");
  assert.ok(again);
  again?.();
});
