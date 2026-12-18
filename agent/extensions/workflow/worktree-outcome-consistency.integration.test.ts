/**
 * Worktree outcome consistency detector.
 *
 * The incident: eight Orchestrator rows were explicitly accepted by the native
 * acceptance service while their Builder worktree nodes stayed `cancelled`.
 * The detector compares the authoritative run ledger with the displayed nodes
 * for the exact run / row / attempt identity. A synthetic known-bad trace is a
 * positive detector test; the registered production path must have zero
 * mismatches.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import workflowExtension from "./index.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakeOrchestratorChildFactory,
  makeFakePi,
  submitThenFinish,
  tmpProject,
  supportedParentToolSurface,
} from "./test-support.ts";
import { listNodes } from "./worktree-store.ts";
import type { WorktreeNodeRecord } from "./worktree-model.ts";

interface AcceptanceSnapshot {
  status: string;
  acceptedRevision?: number;
  acceptedAttemptId?: string;
  decision?: { kind?: string; validatedRevision?: number; attemptId?: string | null };
}

interface RunRowSnapshot {
  ref: string;
  revision: number;
  attempts: Array<{
    attemptId: string;
    sessionId?: string;
    outcome?: string;
    report?: { revision: number };
  }>;
  acceptance: AcceptanceSnapshot;
}

export interface OutcomeMismatch {
  rowRef: string;
  attemptId?: string;
  sessionId?: string;
  nodeId?: string;
  currentNodeStatus?: string;
  acceptedRevision?: number;
  reportRevision?: number;
  reason: string;
}

/** Pure read-only consistency assertion over a run snapshot + nodes. */
export function findOutcomeMismatches(input: {
  runId: string;
  rows: readonly RunRowSnapshot[];
  nodes: readonly WorktreeNodeRecord[];
}): OutcomeMismatch[] {
  const mismatches: OutcomeMismatch[] = [];
  for (const row of input.rows) {
    if (row.acceptance.status !== "accepted") continue;
    const attemptId = row.acceptance.acceptedAttemptId;
    if (!attemptId) continue;
    const attempt = row.attempts.find((item) => item.attemptId === attemptId);
    const expectedRevision = row.acceptance.acceptedRevision;
    const reportRevision = attempt?.report?.revision;
    // Acceptance references the report revision; the committed row revision
    // is one higher. Compare the correct fields rather than requiring equality.
    if (
      expectedRevision !== undefined &&
      reportRevision !== undefined &&
      expectedRevision !== reportRevision
    ) {
      mismatches.push({
        rowRef: row.ref,
        attemptId,
        currentNodeStatus: undefined,
        acceptedRevision: expectedRevision,
        reportRevision,
        reason: "accepted_revision_does_not_match_report",
      });
      continue;
    }
    const candidates = input.nodes.filter(
      (node) =>
        node.role === "builder" &&
        node.refs?.runId === input.runId &&
        node.refs?.rowRef === row.ref &&
        node.refs?.attemptId === attemptId,
    );
    if (candidates.length !== 1) {
      mismatches.push({
        rowRef: row.ref,
        attemptId,
        currentNodeStatus: candidates[0]?.status,
        ...(attempt?.sessionId ? { sessionId: attempt.sessionId } : {}),
        ...(expectedRevision !== undefined
          ? { acceptedRevision: expectedRevision }
          : {}),
        ...(reportRevision !== undefined ? { reportRevision } : {}),
        reason:
          candidates.length === 0
            ? "accepted_row_has_no_matching_node"
            : "accepted_row_has_ambiguous_nodes",
      });
      continue;
    }
    const node = candidates[0] as WorktreeNodeRecord;
    if (node.status !== "accepted") {
      mismatches.push({
        rowRef: row.ref,
        attemptId,
        nodeId: node.nodeId,
        currentNodeStatus: node.status,
        ...(attempt?.sessionId ? { sessionId: attempt.sessionId } : {}),
        ...(expectedRevision !== undefined
          ? { acceptedRevision: expectedRevision }
          : {}),
        ...(reportRevision !== undefined ? { reportRevision } : {}),
        reason: "accepted_row_node_not_accepted",
      });
    }
  }
  return mismatches;
}

// ── Synthetic detector controls ──────────────────────────────────────

function syntheticNode(over: Partial<WorktreeNodeRecord> = {}): WorktreeNodeRecord {
  return {
    version: 2,
    rootId: "root",
    nodeId: "builder-abc123",
    parentNodeId: "root",
    role: "builder",
    title: "[wt] builder 1",
    task: "Build row 1",
    cwd: "/tmp/project",
    sessionId: "wt-root-builder-abc123",
    status: "cancelled",
    refs: { runId: "run-1", rowRef: "1", attemptId: "a1" },
    createdAt: 1,
    updatedAt: 2,
    ...over,
  };
}

const acceptedRow: RunRowSnapshot = {
  ref: "1",
  revision: 3,
  attempts: [
    {
      attemptId: "a1",
      sessionId: "builder-session-1",
      outcome: "reported",
      report: { revision: 2 },
    },
  ],
  acceptance: {
    status: "accepted",
    acceptedRevision: 2,
    acceptedAttemptId: "a1",
    decision: { kind: "parent_review", validatedRevision: 2, attemptId: "a1" },
  },
};

test("detector: a known-bad accepted-row/cancelled-node trace is detected", () => {
  const mismatches = findOutcomeMismatches({
    runId: "run-1",
    rows: [acceptedRow],
    nodes: [syntheticNode()],
  });
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0]?.reason, "accepted_row_node_not_accepted");
  assert.equal(mismatches[0]?.rowRef, "1");
  assert.equal(mismatches[0]?.nodeId, "builder-abc123");
});

test("detector: a known-good accepted node passes", () => {
  const mismatches = findOutcomeMismatches({
    runId: "run-1",
    rows: [acceptedRow],
    nodes: [syntheticNode({ status: "accepted" })],
  });
  assert.deepEqual(mismatches, []);
});

test("detector: a disconnected projection (missing node) is detected", () => {
  const mismatches = findOutcomeMismatches({
    runId: "run-1",
    rows: [acceptedRow],
    nodes: [],
  });
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0]?.reason, "accepted_row_has_no_matching_node");
});

test("detector: a wrong attempt identity is detected as a mismatch", () => {
  const mismatches = findOutcomeMismatches({
    runId: "run-1",
    rows: [acceptedRow],
    nodes: [syntheticNode({ refs: { runId: "run-1", rowRef: "1", attemptId: "a2" } })],
  });
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0]?.reason, "accepted_row_has_no_matching_node");
});

test("detector: a genuine explicit abort without acceptance is a legitimate cancellation", () => {
  const row: RunRowSnapshot = {
    ...acceptedRow,
    attempts: [{ ...acceptedRow.attempts[0]!, outcome: "aborted" }],
    acceptance: { status: "pending", acceptedAttemptId: undefined },
  };
  const mismatches = findOutcomeMismatches({
    runId: "run-1",
    rows: [row],
    nodes: [syntheticNode({ status: "cancelled" })],
  });
  assert.deepEqual(mismatches, []);
});

test("detector: an unaccepted report with full child TODOs is not accepted", () => {
  const row: RunRowSnapshot = {
    ...acceptedRow,
    acceptance: { status: "pending" },
  };
  const mismatches = findOutcomeMismatches({
    runId: "run-1",
    rows: [row],
    nodes: [syntheticNode({ status: "reported" })],
  });
  assert.deepEqual(mismatches, []);
});

test("detector: a failed current attempt is not accepted", () => {
  const row: RunRowSnapshot = {
    ...acceptedRow,
    attempts: [{ ...acceptedRow.attempts[0]!, outcome: "failed" }],
    acceptance: { status: "pending" },
  };
  const mismatches = findOutcomeMismatches({
    runId: "run-1",
    rows: [row],
    nodes: [syntheticNode({ status: "failed" })],
  });
  assert.deepEqual(mismatches, []);
});

// ── Registered production path ───────────────────────────────────────

const TODO_TOTALS = [5, 4, 3, 3, 5, 4, 4, 5] as const;
const ROOT_ID = "worktree-regression-root";

test("registered workflow: eight accepted rows agree with their Builder nodes", async () => {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory({
    summary: "row complete",
    todos: [],
  });
  // The production child factory calls the provided `onDispose` when the
  // session is torn down; the lightweight fake needs the same callback so the
  // registered extension sees the real teardown path.
  const productionFactory = async (input: any) => {
    const result = await fake.factory(input);
    if (result.ok && result.child) {
      const originalDispose = result.child.dispose.bind(result.child);
      let disposed = false;
      result.child.dispose = () => {
        originalDispose();
        if (!disposed) {
          disposed = true;
          input.onDispose?.();
        }
      };
    }
    return result;
  };
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: consistency") });
  await workflowExtension(pi as never, {
    parentToolSurface: supportedParentToolSurface(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: productionFactory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: true,
    branch: [],
    sessionId: ROOT_ID,
  });
  try {
    await pi.emit("session_start", { reason: "startup" }, made.ctx);
    await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
    const callTool = async (
      name: string,
      params: Record<string, unknown>,
    ): Promise<{ text: string; details: Record<string, unknown> }> => {
      const tool = (pi.tools as Record<string, any>)[name];
      assert.ok(tool, `${name} must be registered`);
      const result = await tool.execute(
        `call-${name}`,
        params,
        undefined,
        undefined,
        made.ctx,
      );
      return {
        text: result.content.map((block: any) => block.text ?? "").join("\n"),
        details: result.details ?? {},
      };
    };
    const lastRun = (): {
      runId: string;
      phase: string;
      rows: RunRowSnapshot[];
    } => {
      const entry = [...pi.entries]
        .reverse()
        .find((item) => item.type === "workflow");
      const run = (entry?.data as { orchestratorRun?: unknown } | undefined)
        ?.orchestratorRun;
      assert.ok(run, "a workflow entry must carry the run record");
      return run as never;
    };
    const started = await callTool("orchestrator_start", {
      title: "Consistency milestone",
      steps: TODO_TOTALS.map((_, index) => `Row ${index + 1}`),
    });
    assert.match(started.text, /created with 8 row/);

    for (let index = 0; index < TODO_TOTALS.length; index += 1) {
      const ref = String(index + 1);
      await callTool("orchestrator_dispatch", {
        rowRef: ref,
        instructions: `Do row ${ref}.`,
      });
      const child = fake.created[fake.created.length - 1];
      assert.ok(child, "a fake child exists for the dispatched row");
      const total = TODO_TOTALS[index]!;
      child.emit({
        type: "tool_execution_end",
        toolCallId: `todo-${ref}`,
        toolName: "workflow_todo",
        result: {
          details: {
            todos: Array.from({ length: total }, (_, step) => ({
              step: step + 1,
              text: `step ${step + 1}`,
              status: "completed",
              completed: true,
            })),
          },
        },
      });
      child.settle(`row ${ref} complete`);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 25));
      const run = lastRun();
      const row = run.rows.find((candidate) => candidate.ref === ref);
      assert.ok(row, `row ${ref} exists`);
      const latest = row.attempts[row.attempts.length - 1];
      assert.ok(latest, `row ${ref} has a reported attempt`);
      // Normal settlement: report recorded and warm retention owns the child.
      // No abort/disposal occurs before the parent decides.
      assert.equal(child.disposeCalls, 0, `row ${ref} retains its child warm`);
      const reportNodes = () => {
        const found: WorktreeNodeRecord[] = [];
        const worktreeDir = path.join(agentDir, "worktrees");
        const rootIds = fs.existsSync(worktreeDir)
          ? fs.readdirSync(worktreeDir, { withFileTypes: true })
              .filter((entry) => entry.isDirectory())
              .map((entry) => entry.name)
          : [];
        for (const rootId of rootIds) {
          for (const node of listNodes(agentDir, rootId)) {
            if (
              node.role === "builder" &&
              node.refs?.runId === run.runId &&
              node.refs?.rowRef === ref &&
              node.refs?.attemptId === latest.attemptId
            ) {
              found.push(node);
            }
          }
        }
        return found;
      };
      const beforeAccept = reportNodes();
      assert.equal(beforeAccept.length, 1, `row ${ref} has one Builder node`);
      assert.equal(
        beforeAccept[0]?.status,
        "reported",
        `row ${ref} node is reported before acceptance`,
      );
      const accepted = await callTool("orchestrator_accept", {
        rowRef: ref,
        expectedRunId: run.runId,
        expectedAttemptId: latest.attemptId,
        expectedRevision: row.revision,
        evidenceSummary: "read the recorded report and its retained evidence",
        overrideReason: "the test host user reviewed the manual evidence",
      });
      assert.match(accepted.text, /accept/i);
      assert.equal(
        child.disposeCalls,
        1,
        `row ${ref} releases the retained child exactly once for acceptance`,
      );
      assert.equal(
        reportNodes()[0]?.status,
        "accepted",
        `row ${ref} node is accepted after the committed decision`,
      );
    }

    const run = lastRun();
    assert.equal(run.phase, "completed");
    assert.equal(
      run.rows.filter((row) => row.acceptance.status === "accepted").length,
      8,
      "all eight rows accepted natively",
    );

    const nodes: WorktreeNodeRecord[] = [];
    const worktreeDir = path.join(agentDir, "worktrees");
    const rootIds = fs.existsSync(worktreeDir)
      ? fs
          .readdirSync(worktreeDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
      : [];
    for (const rootId of rootIds) {
      for (const node of listNodes(agentDir, rootId)) {
        if (node.role === "builder") nodes.push(node);
      }
    }
    const mismatches = findOutcomeMismatches({
      runId: run.runId,
      rows: run.rows,
      nodes,
    });
    assert.deepEqual(
      mismatches,
      [],
      `accepted rows disagree with their Builder nodes: ${JSON.stringify(mismatches)}`,
    );
  } finally {
    try {
      await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
    } catch {
      /* best effort */
    }
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(path.dirname(cwd), { recursive: true, force: true });
  }
});

test("registered workflow: a failed durable commit prevents false acceptance and recovers on retry", async () => {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let failAcceptCommit = true;
  const pi = makeFakePi({
    activeTools: ["read", "write", "edit", "bash"],
    appendEntryFault: (type, data) => {
      if (type !== "workflow" || !failAcceptCommit) return undefined;
      const run = (data as { orchestratorRun?: { rows?: Array<{ acceptance?: { status?: string } }> } })
        ?.orchestratorRun;
      if (run?.rows?.some((row) => row.acceptance?.status === "accepted")) {
        failAcceptCommit = false;
        return "before";
      }
      return undefined;
    },
  });
  const fake = makeFakeOrchestratorChildFactory({ summary: "row complete", todos: [] });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: commit failure") });
  await workflowExtension(pi as never, {
    parentToolSurface: supportedParentToolSurface(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: fake.factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: true, branch: [], sessionId: "worktree-commit-failure" });
  try {
    await pi.emit("session_start", { reason: "startup" }, made.ctx);
    await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
    const callTool = async (name: string, params: Record<string, unknown>) => {
      const tool = (pi.tools as Record<string, any>)[name];
      assert.ok(tool, `${name} must be registered`);
      const result = await tool.execute(`call-${name}`, params, undefined, undefined, made.ctx);
      return {
        text: result.content.map((block: any) => block.text ?? "").join("\n"),
        details: result.details ?? {},
      };
    };
    const lastRun = (): any => {
      const entry = [...pi.entries]
        .reverse()
        .find((item) => item.type === "workflow");
      return (entry?.data as { orchestratorRun?: unknown } | undefined)?.orchestratorRun;
    };
    await callTool("orchestrator_start", {
      title: "Commit failure",
      steps: ["Row one"],
    });
    await callTool("orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    const child = fake.created[fake.created.length - 1]!;
    child.settle("row one complete");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 25));
    const before = lastRun();
    const row = before.rows[0];
    const latest = row.attempts[row.attempts.length - 1];
    const refused = await callTool("orchestrator_accept", {
      rowRef: "1",
      expectedRunId: before.runId,
      expectedAttemptId: latest.attemptId,
      expectedRevision: row.revision,
      evidenceSummary: "reviewed",
      overrideReason: "reviewed",
    });
    assert.match(refused.text, /commit_failed|could not be durably committed|not accepted|nothing was accepted/i);
    const afterFailure = lastRun();
    assert.equal(afterFailure.rows[0]?.acceptance.status, "pending", "no false acceptance after commit failure");
    const todo = (pi.entries as any[])
      .reverse()
      .find((item) => item.type === "workflow")?.data?.todoScopes?.delegated?.items
      ?.find((item: any) => String(item.ref) === "1");
    assert.notEqual(todo?.status, "completed", "bound TODO stays pending");
    // Retry after the transient fault clears.
    const retried = await callTool("orchestrator_accept", {
      rowRef: "1",
      expectedRunId: before.runId,
      expectedAttemptId: latest.attemptId,
      expectedRevision: row.revision,
      evidenceSummary: "reviewed",
      overrideReason: "reviewed",
    });
    assert.match(retried.text, /Accepted row 1/);
    assert.equal(lastRun().rows[0]?.acceptance.status, "accepted");
  } finally {
    try {
      await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
    } catch {
      /* best effort */
    }
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(path.dirname(cwd), { recursive: true, force: true });
  }
});
