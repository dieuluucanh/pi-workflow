/**
 * Worktree committed-outcome projection and read-only historical diagnosis.
 * Negative controls use genuine stops/failures, stale handles, revision
 * mutations and duplicate/foreign nodes.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  applyWorktreeOutcomeProjection,
  diagnoseHistoricalWorktreeOutcomes,
  projectionForRowAttempt,
  projectRunRowOutcome,
  resolveBuilderNodeForAttempt,
} from "./worktree-outcomes.ts";
import { prepareWorktreeNode } from "./worktree-session.ts";
import { readNode, writeNode } from "./worktree-store.ts";
import type { OrchestratorRun, OrchestratorRunRow } from "./orchestrator-run.ts";
import type { WorktreeNodeRecord } from "./worktree-model.ts";

function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wt-outcomes-"));
  const cwd = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(cwd, { recursive: true });
  return { root, cwd, agentDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function acceptedRun(over: {
  acceptedRevision?: number;
  reportRevision?: number;
  decisionRevision?: number;
  attemptId?: string;
  sessionId?: string;
  status?: "accepted" | "pending";
  decisionKind?: "parent_review" | "human_exception";
  withAuthorization?: boolean;
  outcome?: "reported" | "failed" | "aborted";
  disposition?: OrchestratorRunRow["disposition"];
} = {}): { run: OrchestratorRun; row: OrchestratorRunRow } {
  const attemptId = over.attemptId ?? "a1";
  const sessionId = over.sessionId ?? "wt-root-builder-1";
  const reportRevision = over.reportRevision ?? 2;
  const acceptedRevision = over.acceptedRevision ?? 2;
  const status = over.status ?? "accepted";
  const decisionKind = over.decisionKind ?? "parent_review";
  const row = {
    ref: "1",
    text: "row one",
    revision: 3,
    attempts: [
      {
        attemptId,
        sessionId,
        kind: "fresh",
        instruction: "do it",
        startedAt: 1,
        endedAt: 2,
        outcome: over.outcome ?? "reported",
        report: {
          runId: "run-1",
          rowRef: "1",
          attemptId,
          revision: reportRevision,
          recordedAt: 2,
        },
        todos: {
          total: 1,
          completed: 1,
          cancelled: 0,
          open: 0,
          cancelledItems: [],
          openItems: [],
        },
      },
    ],
    acceptance: {
      status,
      items: [],
      evidence: ["evidence"],
      ...(status === "accepted"
        ? {
            acceptedAt: 5,
            acceptedRevision,
            acceptedAttemptId: attemptId,
            decision: {
              kind: decisionKind,
              decidedAt: 5,
              validatedRevision: over.decisionRevision ?? acceptedRevision,
              attemptId,
              wholeRow: true,
              reviews: [],
              machine: {
                required: 0,
                satisfied: 0,
                pending: 0,
                coverageComplete: true,
                coverageObserved: true,
              },
            },
            ...(decisionKind === "human_exception" && over.withAuthorization !== false
              ? {
                  authorization: {
                    decisionId: "decision-1",
                    authorizedAt: 5,
                    reason: "reviewed",
                    scope: {
                      runId: "run-1",
                      rowRef: "1",
                      attemptId,
                      revision: acceptedRevision,
                    },
                  },
                }
              : {}),
          }
        : {}),
    },
    ...(over.disposition ? { disposition: over.disposition } : {}),
    contract: { hardConstraints: [], forbiddenTools: [], shellQuarantine: false },
  } as unknown as OrchestratorRunRow;
  const run = {
    schemaVersion: 8,
    runId: "run-1",
    title: "test",
    rows: [row],
    phase: "completed",
    createdAt: 1,
    updatedAt: 5,
  } as unknown as OrchestratorRun;
  return { run, row };
}

function bindSession(row: OrchestratorRunRow, sessionId: string): void {
  row.attempts[0]!.sessionId = sessionId;
}

function seedNode(tmpDir: ReturnType<typeof tmp>, over: {
  attemptId?: string;
  sessionId?: string;
  status?: WorktreeNodeRecord["status"];
  runId?: string;
  rowRef?: string;
} = {}) {
  const prepared = prepareWorktreeNode({
    enabled: true,
    agentDir: tmpDir.agentDir,
    rootId: "root-1",
    cwd: tmpDir.cwd,
    role: "builder",
    title: "[wt] builder 1",
    task: "Build row 1",
    refs: {
      runId: over.runId ?? "run-1",
      rowRef: over.rowRef ?? "1",
      attemptId: over.attemptId ?? "a1",
    },
  });
  // The node's persisted sessionId is the child session identity.
  const stored = readNode(tmpDir.agentDir, "root-1", prepared.node.nodeId)!;
  if (over.status && over.status !== "starting") {
    writeNode(tmpDir.agentDir, "root-1", { ...stored, status: over.status });
  }
  return { ...stored, sessionId: over.sessionId ?? stored.sessionId };
}

test("projection: exact accepted decision projects accepted from a running/reported node", () => {
  const t = tmp();
  try {
    const { run, row } = acceptedRun();
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] builder 1",
      task: "Build row 1",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    bindSession(row, prepared.node.sessionId);
    const node = readNode(t.agentDir, "root-1", prepared.node.nodeId)!;
    writeNode(t.agentDir, "root-1", { ...node, status: "reported" });
    const result = projectRunRowOutcome({
      agentDir: t.agentDir,
      run,
      row,
      attemptId: "a1",
      rootId: "root-1",
      handle: { rootId: "root-1", nodeId: prepared.node.nodeId },
    });
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    const after = readNode(t.agentDir, "root-1", prepared.node.nodeId)!;
    assert.equal(after.status, "accepted");
    assert.equal(after.refs?.acceptedRevision, 2);
    assert.equal(after.refs?.reportRevision, 2);
    assert.equal(after.refs?.decisionKind, "parent_review");
    // Idempotent second projection writes nothing.
    const again = projectRunRowOutcome({
      agentDir: t.agentDir,
      run,
      row,
      attemptId: "a1",
      rootId: "root-1",
    });
    assert.equal(again.ok, true);
    assert.equal(again.changed, false);
  } finally {
    t.cleanup();
  }
});

test("projection: a stale handle never redirects the outcome to another attempt's node", () => {
  const t = tmp();
  try {
    const { run, row } = acceptedRun({ attemptId: "a2", sessionId: undefined });
    // Create a node for attempt a2 and another for a1; pass the a1 handle.
    const old = prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] old",
      task: "old",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    const fresh = prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] fresh",
      task: "fresh",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a2" },
    });
    // Fix attempt session id to the fresh node's session id.
    row.attempts[0]!.sessionId = fresh.node.sessionId;
    writeNode(t.agentDir, "root-1", {
      ...readNode(t.agentDir, "root-1", fresh.node.nodeId)!,
      status: "reported",
    });
    writeNode(t.agentDir, "root-1", {
      ...readNode(t.agentDir, "root-1", old.node.nodeId)!,
      status: "reported",
    });
    const result = projectRunRowOutcome({
      agentDir: t.agentDir,
      run,
      row,
      attemptId: "a2",
      rootId: "root-1",
      handle: { rootId: "root-1", nodeId: old.node.nodeId },
    });
    assert.equal(result.ok, true);
    assert.equal(
      readNode(t.agentDir, "root-1", fresh.node.nodeId)?.status,
      "accepted",
    );
    assert.equal(
      readNode(t.agentDir, "root-1", old.node.nodeId)?.status,
      "reported",
      "the stale handle's node was untouched",
    );
  } finally {
    t.cleanup();
  }
});

test("projection: a revision mutation during release yields no accepted projection", () => {
  const { run, row } = acceptedRun({ acceptedRevision: 2, reportRevision: 3 });
  const derived = projectionForRowAttempt({ run, row, attemptId: "a1" });
  assert.equal(derived.ok, false);
  if (!derived.ok) assert.equal(derived.code, "accepted_revision_mismatch");
});

test("projection: human exception requires matching scoped authorization", () => {
  const { run, row } = acceptedRun({
    decisionKind: "human_exception",
    withAuthorization: false,
  });
  const derived = projectionForRowAttempt({ run, row, attemptId: "a1" });
  assert.equal(derived.ok, false);
  if (!derived.ok) assert.equal(derived.code, "accepted_authorization_mismatch");
});

test("projection: terminal first-wins preserves a genuine cancellation and failure", () => {
  const t = tmp();
  try {
    const { run, row } = acceptedRun();
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] builder 1",
      task: "Build row 1",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    bindSession(row, prepared.node.sessionId);
    for (const genuine of ["cancelled", "failed"] as const) {
      writeNode(t.agentDir, "root-1", {
        ...readNode(t.agentDir, "root-1", prepared.node.nodeId)!,
        status: genuine,
      });
      const result = projectRunRowOutcome({
        agentDir: t.agentDir,
        run,
        row,
        attemptId: "a1",
        rootId: "root-1",
      });
      assert.equal(result.ok, false);
      assert.equal(result.code, "terminal_conflict");
      assert.equal(
        readNode(t.agentDir, "root-1", prepared.node.nodeId)?.status,
        genuine,
      );
    }
  } finally {
    t.cleanup();
  }
});

test("projection: explicit abort / failure / undone outcomes map to distinct terminal records", () => {
  const aborted = acceptedRun({ status: "pending", outcome: "aborted" });
  const failed = acceptedRun({ status: "pending", outcome: "failed" });
  const undone = acceptedRun({
    status: "pending",
    disposition: {
      kind: "policy_undone",
      reason: "policy blocked",
      basis: "report",
      at: 4,
      decidedRevision: 2,
    },
  });
  const a = projectionForRowAttempt({
    run: aborted.run,
    row: aborted.row,
    attemptId: "a1",
  });
  const f = projectionForRowAttempt({
    run: failed.run,
    row: failed.row,
    attemptId: "a1",
  });
  const u = projectionForRowAttempt({
    run: undone.run,
    row: undone.row,
    attemptId: "a1",
  });
  assert.equal(a.ok && a.projection.status, "cancelled");
  assert.equal(f.ok && f.projection.status, "failed");
  assert.equal(u.ok && u.projection.status, "cancelled");
  assert.equal(u.ok && u.projection.failure?.kind, "undone:policy_undone");
});

test("resolver: wrong attempt or missing identity is rejected; ambiguous joins are refused", () => {
  const t = tmp();
  try {
    const node = seedNode(t, { attemptId: "a1" });
    const okRes = resolveBuilderNodeForAttempt({
      agentDir: t.agentDir,
      key: {
        rootId: "root-1",
        runId: "run-1",
        rowRef: "1",
        attemptId: "a1",
        sessionId: node.sessionId,
      },
    });
    assert.equal(okRes.ok, true);
    const wrong = resolveBuilderNodeForAttempt({
      agentDir: t.agentDir,
      key: {
        rootId: "root-1",
        runId: "run-1",
        rowRef: "1",
        attemptId: "a2",
      },
    });
    assert.equal(wrong.ok, false);
    if (!wrong.ok) assert.equal(wrong.code, "missing");
    const wrongSession = resolveBuilderNodeForAttempt({
      agentDir: t.agentDir,
      key: {
        rootId: "root-1",
        runId: "run-1",
        rowRef: "1",
        attemptId: "a1",
        sessionId: "another-session",
      },
    });
    assert.equal(wrongSession.ok, false);
    if (!wrongSession.ok) assert.equal(wrongSession.code, "identity_mismatch");
    // Duplicate nodes with identical identity.
    const duplicate = prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] dup",
      task: "dup",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    assert.ok(duplicate);
    const ambiguous = resolveBuilderNodeForAttempt({
      agentDir: t.agentDir,
      key: { rootId: "root-1", runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    assert.equal(ambiguous.ok, false);
    if (!ambiguous.ok) assert.equal(ambiguous.code, "ambiguous");
  } finally {
    t.cleanup();
  }
});

test("historical diagnosis: reports supported discrepancies and changes zero bytes", () => {
  const t = tmp();
  try {
    const { run, row } = acceptedRun();
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] builder 1",
      task: "Build row 1",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    bindSession(row, prepared.node.sessionId);
    const nodeId = prepared.node.nodeId;
    const nodePath = path.join(
      t.agentDir,
      "worktrees",
      "root-1",
      "nodes",
      `${nodeId}.json`,
    );
    const before = fs.readFileSync(nodePath, "utf8");
    const report = diagnoseHistoricalWorktreeOutcomes({
      agentDir: t.agentDir,
      runs: [{ rootId: "root-1", run }],
    });
    assert.equal(report.changed, false);
    assert.equal(report.discrepancies.length, 1);
    assert.equal(report.discrepancies[0]?.supported, true);
    assert.equal(report.discrepancies[0]?.nodeId, nodeId);
    assert.equal(report.discrepancies[0]?.proposedStatus, "accepted");
    assert.equal(fs.readFileSync(nodePath, "utf8"), before);
    // Genuine cancelled without acceptance stays untouched and is not a discrepancy.
    const genuine = acceptedRun({ status: "pending" });
    const report2 = diagnoseHistoricalWorktreeOutcomes({
      agentDir: t.agentDir,
      runs: [{ rootId: "root-1", run: genuine.run }],
    });
    assert.equal(report2.discrepancies.length, 0);
    assert.equal(report2.unresolved.length, 0);
  } finally {
    t.cleanup();
  }
});

test("historical diagnosis: ambiguous, duplicate, foreign, changed-revision and failed nodes stay unresolved", () => {
  const t = tmp();
  try {
    const { run, row } = acceptedRun({ acceptedRevision: 2, reportRevision: 3 });
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] builder 1",
      task: "Build row 1",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    bindSession(row, prepared.node.sessionId);
    // Changed revision -> unsupported.
    const changed = diagnoseHistoricalWorktreeOutcomes({
      agentDir: t.agentDir,
      runs: [{ rootId: "root-1", run }],
    });
    assert.equal(changed.discrepancies.length, 0);
    assert.equal(changed.unresolved[0]?.code, "accepted_revision_mismatch");
    // Foreign branch/root: node in root-2 while run belongs to root-1.
    const valid = acceptedRun();
    bindSession(valid.row, prepared.node.sessionId);
    const foreign = diagnoseHistoricalWorktreeOutcomes({
      agentDir: t.agentDir,
      runs: [{ rootId: "root-2", run: valid.run }],
    });
    assert.equal(foreign.discrepancies.length, 0);
    assert.ok(
      foreign.unresolved.some((item) => item.code === "missing_node"),
    );
    // Genuine failure while accepted stays unresolved.
    writeNode(t.agentDir, "root-1", {
      ...readNode(t.agentDir, "root-1", prepared.node.nodeId)!,
      status: "failed",
    });
    const failed = diagnoseHistoricalWorktreeOutcomes({
      agentDir: t.agentDir,
      runs: [{ rootId: "root-1", run: valid.run }],
    });
    assert.equal(failed.discrepancies.length, 0);
    assert.equal(failed.unresolved[0]?.code, "genuine_failure_conflict");
    // Duplicate candidates.
    writeNode(t.agentDir, "root-1", {
      ...readNode(t.agentDir, "root-1", prepared.node.nodeId)!,
      status: "reported",
    });
    prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] dup",
      task: "dup",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    const duplicates = diagnoseHistoricalWorktreeOutcomes({
      agentDir: t.agentDir,
      runs: [{ rootId: "root-1", run: valid.run }],
    });
    assert.equal(duplicates.discrepancies.length, 0);
    assert.equal(duplicates.unresolved[0]?.code, "duplicate_candidates");
  } finally {
    t.cleanup();
  }
});

test("projection: a failed node write is reported as a bounded diagnostic, never thrown", () => {
  const t = tmp();
  try {
    const { run, row } = acceptedRun();
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] builder 1",
      task: "Build row 1",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    bindSession(row, prepared.node.sessionId);
    const nodeId = prepared.node.nodeId;
    writeNode(t.agentDir, "root-1", {
      ...readNode(t.agentDir, "root-1", nodeId)!,
      status: "reported",
    });
    // Remove the node directory's writeability by pointing the node file path at
    // a directory via a competing path is not portable; instead write to a
    // missing store root then require a new node path? Use a projection whose
    // resolved node exists but the store root becomes a file.
    const nodesDir = path.join(t.agentDir, "worktrees", "root-1", "nodes");
    const backup = path.join(t.agentDir, "nodes-backup");
    fs.renameSync(nodesDir, backup);
    fs.writeFileSync(nodesDir, "not a directory");
    const result = applyWorktreeOutcomeProjection({
      agentDir: t.agentDir,
      key: {
        rootId: "root-1",
        runId: "run-1",
        rowRef: "1",
        attemptId: "a1",
        sessionId: prepared.node.sessionId,
      },
      projection: {
        status: "accepted",
        reason: "test write failure",
        evidence: {
          source: "native-orchestrator-ledger",
          runId: run.runId,
          rowRef: row.ref,
          attemptId: "a1",
          evidenceRefs: ["e"],
        },
      },
    });
    assert.equal(result.ok, false);
    assert.ok(result.diagnostic);
  } finally {
    t.cleanup();
  }
});

test("resolver: session-scoped legacy node resolves current attempt through stable sessionId", () => {
  const t = tmp();
  try {
    const node = seedNode(t, { attemptId: "a1" });
    const resolved = resolveBuilderNodeForAttempt({
      agentDir: t.agentDir,
      key: {
        rootId: "root-1",
        runId: "run-1",
        rowRef: "1",
        attemptId: "a2",
        sessionId: node.sessionId,
      },
    });
    assert.equal(resolved.ok, true);
    if (resolved.ok) assert.equal(resolved.node.nodeId, node.nodeId);
    // Legacy attempt with NO sessionId and a different current attempt remains missing.
    const legacy = resolveBuilderNodeForAttempt({
      agentDir: t.agentDir,
      key: {
        rootId: "root-1",
        runId: "run-1",
        rowRef: "1",
        attemptId: "a2",
      },
    });
    assert.equal(legacy.ok, false);
    if (!legacy.ok) assert.equal(legacy.code, "missing");
  } finally {
    t.cleanup();
  }
});

test("projection: accepted later warm attempt updates a stale same-session reported node", () => {
  const t = tmp();
  try {
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] builder 1",
      task: "Build row 1",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    const nodeId = prepared.node.nodeId;
    const sessionId = prepared.node.sessionId;
    writeNode(t.agentDir, "root-1", {
      ...readNode(t.agentDir, "root-1", nodeId)!,
      status: "reported",
    });
    const { run, row } = acceptedRun({ attemptId: "a2", reportRevision: 2, acceptedRevision: 2 });
    row.attempts[0]!.sessionId = sessionId;
    const result = projectRunRowOutcome({
      agentDir: t.agentDir,
      run,
      row,
      attemptId: "a2",
      rootId: "root-1",
    });
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    const after = readNode(t.agentDir, "root-1", nodeId)!;
    assert.equal(after.status, "accepted");
    assert.equal(after.refs?.attemptId, "a2");
    assert.equal(after.refs?.acceptedRevision, 2);
  } finally {
    t.cleanup();
  }
});

test("projection: a superseded later-attempt projection is refused with superseded_attempt", () => {
  const t = tmp();
  try {
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] builder 1",
      task: "Build row 1",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a2" },
    });
    const nodeId = prepared.node.nodeId;
    const sessionId = prepared.node.sessionId;
    writeNode(t.agentDir, "root-1", {
      ...readNode(t.agentDir, "root-1", nodeId)!,
      status: "reported",
    });
    const { run, row } = acceptedRun({ attemptId: "a1", status: "pending", outcome: "failed", reportRevision: 1 });
    row.attempts[0]!.sessionId = sessionId;
    row.attempts.push({
      attemptId: "a2",
      sessionId,
      kind: "continue",
      instruction: "repair",
      startedAt: 3,
      endedAt: 4,
      outcome: "reported",
      report: { runId: "run-1", rowRef: "1", attemptId: "a2", revision: 2, recordedAt: 4 },
    });
    const derived = projectionForRowAttempt({ run, row, attemptId: "a1" });
    assert.equal(derived.ok, true);
    if (derived.ok) assert.equal(derived.projection.authoritativeFinal, false);
    const before = fs.readFileSync(path.join(t.agentDir, "worktrees", "root-1", "nodes", `${nodeId}.json`), "utf8");
    const result = applyWorktreeOutcomeProjection({
      agentDir: t.agentDir,
      key: { rootId: "root-1", runId: "run-1", rowRef: "1", attemptId: "a1", sessionId },
      projection: derived.ok ? derived.projection : (() => { throw new Error("unreachable"); })(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "superseded_attempt");
    assert.equal(fs.readFileSync(path.join(t.agentDir, "worktrees", "root-1", "nodes", `${nodeId}.json`), "utf8"), before);
  } finally {
    t.cleanup();
  }
});

test("historical diagnosis: session-scoped reported stale node is supported, cancelled stays unresolved", () => {
  const t = tmp();
  try {
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] builder 1",
      task: "Build row 1",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    const nodeId = prepared.node.nodeId;
    const sessionId = prepared.node.sessionId;
    writeNode(t.agentDir, "root-1", {
      ...readNode(t.agentDir, "root-1", nodeId)!,
      status: "reported",
    });
    const { run, row } = acceptedRun({ attemptId: "a2" });
    row.attempts[0]!.sessionId = sessionId;
    const nodePath = path.join(t.agentDir, "worktrees", "root-1", "nodes", `${nodeId}.json`);
    const before = fs.readFileSync(nodePath, "utf8");
    const report = diagnoseHistoricalWorktreeOutcomes({
      agentDir: t.agentDir,
      runs: [{ rootId: "root-1", run }],
    });
    assert.equal(report.changed, false);
    assert.equal(report.discrepancies.length, 1);
    assert.equal(report.discrepancies[0]?.nodeId, nodeId);
    assert.equal(report.discrepancies[0]?.code, "accepted_row_node_not_accepted");
    assert.equal(fs.readFileSync(nodePath, "utf8"), before);
    writeNode(t.agentDir, "root-1", {
      ...readNode(t.agentDir, "root-1", nodeId)!,
      status: "cancelled",
    });
    const cancelledBefore = fs.readFileSync(nodePath, "utf8");
    const report2 = diagnoseHistoricalWorktreeOutcomes({
      agentDir: t.agentDir,
      runs: [{ rootId: "root-1", run }],
    });
    assert.equal(report2.discrepancies.length, 0);
    assert.equal(report2.unresolved.length, 1);
    assert.equal(report2.unresolved[0]?.code, "possible_false_cancellation_or_genuine_stop");
    assert.equal(fs.readFileSync(nodePath, "utf8"), cancelledBefore);
  } finally {
    t.cleanup();
  }
});


test("F03: latest running attempt projects running and supersedes an older reported node", () => {
  const t = tmp();
  try {
    const { run, row } = acceptedRun({ status: "pending", outcome: "reported" });
    const prepared = prepareWorktreeNode({
      enabled: true,
      agentDir: t.agentDir,
      rootId: "root-1",
      cwd: t.cwd,
      role: "builder",
      title: "[wt] builder 1",
      task: "Build row 1",
      refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    });
    bindSession(row, prepared.node.sessionId);
    writeNode(t.agentDir, "root-1", {
      ...readNode(t.agentDir, "root-1", prepared.node.nodeId)!,
      status: "reported",
    });
    // Warm continuation: a2 is the current attempt on the same session.
    const warmRow = {
      ...row,
      attempts: [
        ...row.attempts,
        {
          attemptId: "a2",
          sessionId: row.attempts[0]!.sessionId,
          kind: "continue",
          instruction: "continue",
          startedAt: 3,
          outcome: "running",
        },
      ],
    } as OrchestratorRunRow;
    const running = projectionForRowAttempt({
      run,
      row: warmRow,
      attemptId: "a2",
    });
    assert.equal(running.ok, true);
    if (running.ok) {
      assert.equal(running.projection.status, "running");
      assert.equal(running.projection.authoritativeFinal, true);
    }
    const projected = projectRunRowOutcome({
      agentDir: t.agentDir,
      run,
      row: warmRow,
      attemptId: "a2",
      rootId: "root-1",
    });
    assert.equal(projected.ok, true);
    const after = readNode(t.agentDir, "root-1", prepared.node.nodeId)!;
    assert.equal(after.status, "running");
    assert.equal(after.refs?.attemptId, "a2");
    // A stale projection for superseded a1 on a node now at a2 is refused.
    const stale = projectRunRowOutcome({
      agentDir: t.agentDir,
      run,
      row: warmRow,
      attemptId: "a1",
      rootId: "root-1",
    });
    assert.equal(stale.code, "superseded_attempt");
    assert.equal(readNode(t.agentDir, "root-1", prepared.node.nodeId)?.status, "running");
  } finally {
    t.cleanup();
  }
});
