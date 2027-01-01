/**
 * Workflow Extension — committed-outcome projection for the session worktree.
 *
 * The authoritative ledger is the native Orchestrator run (and, for Director,
 * its validated receipt). A worktree node is a recoverable DISPLAY of that
 * outcome. It never grants control, acceptance, a new effect or a new attempt.
 *
 * This module is the single resolver and projector:
 *   - every lookup requires the full run/row/attempt/session identity;
 *   - a prepared handle is only an accelerator after that identity matches;
 *   - terminal outcomes are first-wins, so a genuine stop/failure is never
 *     rewritten by a later projection;
 *   - an accepted decision is projected only when the exact report identity and
 *     validated revision match the persisted acceptance record;
 *   - historical diagnosis is read-only and refuses ambiguous joins.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import type {
  OrchestratorAcceptanceDecision,
  OrchestratorRun,
  OrchestratorRunRow,
} from "./orchestrator-run.ts";
import {
  isTerminalStatus,
  type WorktreeNodeFailure,
  type WorktreeNodeRecord,
  type WorktreeTerminalStatus,
} from "./worktree-model.ts";
import { listNodes, readNode, writeNode } from "./worktree-store.ts";

export type WorktreeOutcomeProjectionStatus =
  | "running"
  | "reported"
  | WorktreeTerminalStatus;

export interface WorktreeOutcomeKey {
  rootId?: string;
  runId: string;
  rowRef: string;
  attemptId: string;
  /** The Builder child session id, when the attempt recorded one. */
  sessionId?: string;
}

export interface WorktreeOutcomeEvidence {
  source: "native-orchestrator-ledger";
  runId: string;
  rowRef: string;
  attemptId: string;
  reportRevision?: number;
  acceptedRevision?: number;
  decisionKind?: OrchestratorAcceptanceDecision["kind"];
  decisionId?: string;
  evidenceRefs: string[];
}

export interface WorktreeOutcomeProjection {
  status: WorktreeOutcomeProjectionStatus;
  reason: string;
  evidence: WorktreeOutcomeEvidence;
  failure?: WorktreeNodeFailure;
  /**
   * True when the key attempt is the row's authoritative final outcome
   * (accepted attempt, disposition attempt, or the row's latest attempt).
   * A session-scoped resolver uses this to refuse superseded-attempt writes.
   */
  authoritativeFinal?: boolean;
}

export interface WorktreeOutcomeDiagnostic {
  code: string;
  message: string;
  rootId?: string;
  nodeId?: string;
  runId?: string;
  rowRef?: string;
  attemptId?: string;
}

export type ResolveNodeResult =
  | { ok: true; node: WorktreeNodeRecord; rootId: string; matched: "handle" | "store" }
  | { ok: false; code: "missing" | "ambiguous" | "identity_mismatch"; reason: string; candidates?: number };

function matchesSessionIdentity(
  node: WorktreeNodeRecord,
  key: WorktreeOutcomeKey,
): boolean {
  if (node.role !== "builder") return false;
  if (key.rootId !== undefined && node.rootId !== key.rootId) return false;
  if (node.refs?.runId !== key.runId) return false;
  if (node.refs?.rowRef !== key.rowRef) return false;
  if (key.sessionId !== undefined) {
    // Session-scoped join: one node per Builder session, even when the node's
    // scalar current attempt id still names an earlier attempt.
    return node.sessionId === key.sessionId;
  }
  // Legacy fallback when the native attempt carries no sessionId: only the
  // exact attempt id can identify the node. A differing attempt id remains
  // `missing` with a diagnostic rather than guessing across attempts.
  return node.refs?.attemptId === key.attemptId;
}

/** List root ids under a disposable agent directory. */
export function listWorktreeRootIds(agentDir: string): string[] {
  const base = path.join(agentDir, "worktrees");
  if (!fs.existsSync(base)) return [];
  try {
    return fs
      .readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Resolve exactly one Builder node for the full attempt identity.
 * A prepared handle is accepted only after every identity field matches the
 * durable node (and the node file still exists).
 */
export function resolveBuilderNodeForAttempt(input: {
  agentDir: string;
  key: WorktreeOutcomeKey;
  handle?: { rootId: string; nodeId: string } | undefined;
  nodes?: readonly WorktreeNodeRecord[];
}): ResolveNodeResult {
  const { agentDir, key } = input;
  if (input.handle !== undefined) {
    if (key.rootId !== undefined && input.handle.rootId !== key.rootId) {
      return {
        ok: false,
        code: "identity_mismatch",
        reason: `the prepared handle belongs to root ${input.handle.rootId}, not ${key.rootId}`,
      };
    }
    try {
      const node = readNode(agentDir, input.handle.rootId, input.handle.nodeId);
      if (node) {
        if (
          matchesSessionIdentity(node, {
            ...key,
            rootId: input.handle.rootId,
          })
        ) {
          return {
            ok: true,
            node,
            rootId: input.handle.rootId,
            matched: "handle",
          };
        }
        // The handle points at a node that does not carry this session/attempt
        // identity. It is stale; fall back to the durable store rather than
        // ever writing through the wrong handle.
      }
    } catch {
      /* unreadable handle path: resolve from the durable store */
    }
  }
  const roots =
    key.rootId !== undefined ? [key.rootId] : listWorktreeRootIds(agentDir);
  const candidates: Array<{ node: WorktreeNodeRecord; rootId: string }> = [];
  for (const rootId of roots) {
    let nodes: readonly WorktreeNodeRecord[];
    if (input.nodes !== undefined) {
      nodes = input.nodes.filter((node) => node.rootId === rootId);
    } else {
      try {
        nodes = listNodes(agentDir, rootId);
      } catch {
        continue;
      }
    }
    for (const node of nodes) {
      if (
        matchesSessionIdentity(node, {
          ...key,
          ...(key.rootId ? { rootId: key.rootId } : {}),
        })
      ) {
        candidates.push({ node, rootId });
      }
    }
  }
  if (candidates.length === 1) {
    const found = candidates[0]!;
    return { ok: true, node: found.node, rootId: found.rootId, matched: "store" };
  }
  if (candidates.length === 0) {
    // Distinguish a wrong-session exact attempt from a genuinely missing node.
    const loose: WorktreeNodeRecord[] = [];
    for (const rootId of roots) {
      let nodes: readonly WorktreeNodeRecord[];
      if (input.nodes !== undefined) {
        nodes = input.nodes.filter((node) => node.rootId === rootId);
      } else {
        try {
          nodes = listNodes(agentDir, rootId);
        } catch {
          continue;
        }
      }
      for (const node of nodes) {
        if (
          node.role === "builder" &&
          node.refs?.runId === key.runId &&
          node.refs?.rowRef === key.rowRef &&
          node.refs?.attemptId === key.attemptId
        ) {
          loose.push(node);
        }
      }
    }
    if (loose.length > 0) {
      return {
        ok: false,
        code: "identity_mismatch",
        reason:
          loose.length === 1
            ? `the matching node belongs to session ${loose[0]!.sessionId}, not ${key.sessionId ?? "(unknown)"}`
            : "multiple nodes carry the same run/row/attempt but none matches the session identity",
        candidates: loose.length,
      };
    }
    return {
      ok: false,
      code: "missing",
      reason: `no Builder node matches run ${key.runId} row ${key.rowRef} attempt ${key.attemptId}${key.sessionId ? ` session ${key.sessionId}` : ""}`,
    };
  }
  return {
    ok: false,
    code: "ambiguous",
    reason: `${candidates.length} Builder nodes match run ${key.runId} row ${key.rowRef} session ${key.sessionId ?? "(unknown)"}; refusing an ambiguous join`,
    candidates: candidates.length,
  };
}

/**
 * Derive the display projection for one attempt from the authoritative run.
 * Acceptance is projected only from an exact persisted accepted decision.
 */
export function projectionForRowAttempt(input: {
  run: OrchestratorRun;
  row: OrchestratorRunRow;
  attemptId: string;
  now?: number;
}): { ok: true; projection: WorktreeOutcomeProjection } | { ok: false; code: string; reason: string } {
  const { run, row, attemptId } = input;
  const attempt = row.attempts.find((candidate) => candidate.attemptId === attemptId);
  if (!attempt) {
    return { ok: false, code: "missing_attempt", reason: `attempt ${attemptId} is not on row ${row.ref}` };
  }
  const at = input.now ?? Date.now();
  const latestAttemptId = row.attempts.at(-1)?.attemptId;
  const acceptedAttemptIdForFinal =
    row.acceptance.status === "accepted"
      ? row.acceptance.acceptedAttemptId
      : undefined;
  const dispositionAttemptIdForFinal = row.disposition
    ? (row.disposition.attemptId ?? latestAttemptId)
    : undefined;
  const authoritativeFinal =
    acceptedAttemptIdForFinal === attemptId ||
    dispositionAttemptIdForFinal === attemptId ||
    latestAttemptId === attemptId;
  const report = attempt.report;
  if (report) {
    if (
      report.runId !== run.runId ||
      report.rowRef !== row.ref ||
      report.attemptId !== attemptId
    ) {
      return {
        ok: false,
        code: "report_identity_mismatch",
        reason: `report for attempt ${attemptId} does not carry this run/row/attempt identity`,
      };
    }
  }
  if (row.acceptance.status === "accepted") {
    const acceptedAttemptId = row.acceptance.acceptedAttemptId;
    if (!acceptedAttemptId) {
      return {
        ok: false,
        code: "accepted_identity_missing",
        reason: `accepted row ${row.ref} has no accepted attempt identity`,
      };
    }
    if (acceptedAttemptId !== attemptId) {
      return {
        ok: false,
        code: "historical_attempt",
        reason: `row ${row.ref} accepted attempt ${acceptedAttemptId}, not ${attemptId}`,
      };
    }
    if (!report) {
      return {
        ok: false,
        code: "accepted_report_missing",
        reason: `accepted row ${row.ref} attempt ${attemptId} has no report identity`,
      };
    }
    if (
      attempt.outcome !== "reported" &&
      attempt.outcome !== "unknown"
    ) {
      return {
        ok: false,
        code: "attempt_outcome_conflict",
        reason: `accepted attempt ${attemptId} records outcome ${attempt.outcome}`,
      };
    }
    const acceptedRevision = row.acceptance.acceptedRevision;
    if (
      acceptedRevision === undefined ||
      row.acceptance.acceptedAt === undefined
    ) {
      return {
        ok: false,
        code: "accepted_revision_missing",
        reason: `accepted row ${row.ref} has no accepted revision/timestamp`,
      };
    }
    if (report.revision !== acceptedRevision) {
      return {
        ok: false,
        code: "accepted_revision_mismatch",
        reason: `accepted row ${row.ref} validated report revision ${acceptedRevision}, but attempt ${attemptId} report is revision ${report.revision}`,
      };
    }
    const decision = row.acceptance.decision;
    if (!decision) {
      return {
        ok: false,
        code: "accepted_decision_missing",
        reason: `accepted row ${row.ref} has no decision provenance`,
      };
    }
    if (
      decision.validatedRevision !== acceptedRevision ||
      (decision.attemptId ?? null) !== attemptId
    ) {
      return {
        ok: false,
        code: "accepted_decision_mismatch",
        reason: `decision for row ${row.ref} validated revision ${decision.validatedRevision}/attempt ${decision.attemptId ?? "none"}, not ${acceptedRevision}/${attemptId}`,
      };
    }
    if (decision.kind === "human_exception") {
      const authorization = row.acceptance.authorization;
      if (
        !authorization ||
        authorization.scope.runId !== run.runId ||
        authorization.scope.rowRef !== row.ref ||
        authorization.scope.attemptId !== attemptId ||
        authorization.scope.revision !== acceptedRevision
      ) {
        return {
          ok: false,
          code: "accepted_authorization_mismatch",
          reason: `human exception for row ${row.ref} lacks matching scoped authorization`,
        };
      }
    }
    const evidenceRefs = [`${run.runId}/${row.ref}/${attemptId}/report@${report.revision}`];
    return {
      ok: true,
      projection: {
        status: "accepted",
        reason: `row ${row.ref} accepted at revision ${row.acceptance.acceptedRevision} for attempt ${attemptId}`,
        authoritativeFinal,
        evidence: {
          source: "native-orchestrator-ledger",
          runId: run.runId,
          rowRef: row.ref,
          attemptId,
          reportRevision: report.revision,
          acceptedRevision: row.acceptance.acceptedRevision,
          decisionKind: decision.kind,
          ...(row.acceptance.authorization
            ? { decisionId: row.acceptance.authorization.decisionId }
            : {}),
          evidenceRefs,
        },
        ...(row.disposition
          ? {
              failure: {
                kind: "disposition",
                reason: row.disposition.reason ?? row.disposition.kind,
                at: at,
              },
            }
          : {}),
      },
    };
  }
  if (row.disposition) {
    return {
      ok: true,
      projection: {
        status: "cancelled",
        reason: `row ${row.ref} disposition ${row.disposition.kind}`,
        authoritativeFinal,
        failure: {
          kind: `undone:${row.disposition.kind}`,
          reason: String(row.disposition.reason ?? row.disposition.kind).slice(0, 400),
          at,
        },
        evidence: {
          source: "native-orchestrator-ledger",
          runId: run.runId,
          rowRef: row.ref,
          attemptId,
          ...(report ? { reportRevision: report.revision } : {}),
          evidenceRefs: [`${run.runId}/${row.ref}/${attemptId}/disposition`],
        },
      },
    };
  }
  if (attempt.outcome === "running") {
    return {
      ok: true,
      projection: {
        status: "running",
        reason: `attempt ${attemptId} is the current running attempt`,
        authoritativeFinal,
        evidence: {
          source: "native-orchestrator-ledger",
          runId: run.runId,
          rowRef: row.ref,
          attemptId,
          evidenceRefs: [`${run.runId}/${row.ref}/${attemptId}/running`],
        },
      },
    };
  }
  if (attempt.outcome === "failed") {
    return {
      ok: true,
      projection: {
        status: "failed",
        reason: `attempt ${attemptId} failed`,
        authoritativeFinal,
        failure: {
          kind: attempt.failureKind ?? "attempt_failed",
          reason: String(attempt.reason ?? "the Builder attempt failed").slice(0, 400),
          at: attempt.endedAt ?? at,
        },
        evidence: {
          source: "native-orchestrator-ledger",
          runId: run.runId,
          rowRef: row.ref,
          attemptId,
          ...(report ? { reportRevision: report.revision } : {}),
          evidenceRefs: [`${run.runId}/${row.ref}/${attemptId}/failed`],
        },
      },
    };
  }
  if (attempt.outcome === "aborted") {
    return {
      ok: true,
      projection: {
        status: "cancelled",
        reason: `attempt ${attemptId} was explicitly aborted`,
        authoritativeFinal,
        failure: {
          kind: "aborted",
          reason: String(attempt.reason ?? "explicit abort").slice(0, 400),
          at: attempt.endedAt ?? at,
        },
        evidence: {
          source: "native-orchestrator-ledger",
          runId: run.runId,
          rowRef: row.ref,
          attemptId,
          evidenceRefs: [`${run.runId}/${row.ref}/${attemptId}/aborted`],
        },
      },
    };
  }
  if (attempt.outcome === "reported" && report) {
    return {
      ok: true,
      projection: {
        status: "reported",
        reason: `attempt ${attemptId} report revision ${report.revision} recorded`,
        authoritativeFinal,
        evidence: {
          source: "native-orchestrator-ledger",
          runId: run.runId,
          rowRef: row.ref,
          attemptId,
          reportRevision: report.revision,
          evidenceRefs: [`${run.runId}/${row.ref}/${attemptId}/report@${report.revision}`],
        },
      },
    };
  }
  return {
    ok: false,
    code: "not_projectable",
    reason: `attempt ${attemptId} has no committed displayable outcome yet`,
  };
}

export interface ApplyProjectionResult {
  ok: boolean;
  changed: boolean;
  node?: WorktreeNodeRecord;
  code?: string;
  diagnostic?: WorktreeOutcomeDiagnostic;
}

/**
 * Apply one projection idempotently. A terminal node is first-wins; a genuine
 * failure/cancellation is preserved and reported as a diagnostic rather than
 * overwritten by acceptance. A display write failure never throws to the
 * authoritative caller.
 */
export function applyWorktreeOutcomeProjection(input: {
  agentDir: string;
  key: WorktreeOutcomeKey;
  projection: WorktreeOutcomeProjection;
  handle?: { rootId: string; nodeId: string } | undefined;
  now?: number;
}): ApplyProjectionResult {
  const { agentDir, key, projection } = input;
  const resolved = resolveBuilderNodeForAttempt({
    agentDir,
    key,
    ...(input.handle ? { handle: input.handle } : {}),
  });
  if (!resolved.ok) {
    return {
      ok: false,
      changed: false,
      code: resolved.code,
      diagnostic: {
        code: resolved.code,
        message: resolved.reason,
        ...(key.rootId ? { rootId: key.rootId } : {}),
        runId: key.runId,
        rowRef: key.rowRef,
        attemptId: key.attemptId,
      },
    };
  }
  const current = resolved.node;
  const now = input.now ?? Date.now();
  const desiredEvidence = projection.evidence;
  const isNodeCurrentAttempt = current.refs?.attemptId === key.attemptId;
  if (!isNodeCurrentAttempt && projection.authoritativeFinal !== true) {
    return {
      ok: false,
      changed: false,
      node: current,
      code: "superseded_attempt",
      diagnostic: {
        code: "superseded_attempt",
        message: `node ${current.nodeId} is on attempt ${current.refs?.attemptId ?? "(none)"}; refusing ${projection.status} projection for superseded attempt ${key.attemptId}`,
        rootId: resolved.rootId,
        nodeId: current.nodeId,
        runId: key.runId,
        rowRef: key.rowRef,
        attemptId: key.attemptId,
      },
    };
  }
  const isTerminal = isTerminalStatus(current.status);
  if (isTerminal) {
    if (current.status === projection.status) {
      return { ok: true, changed: false, node: current };
    }
    return {
      ok: false,
      changed: false,
      node: current,
      code: "terminal_conflict",
      diagnostic: {
        code: "terminal_conflict",
        message: `node ${current.nodeId} already has terminal status ${current.status}; refusing ${projection.status}: ${projection.reason}`,
        rootId: resolved.rootId,
        nodeId: current.nodeId,
        runId: key.runId,
        rowRef: key.rowRef,
        attemptId: key.attemptId,
      },
    };
  }
  const desiredAttemptId = key.attemptId;
  const refsAlreadyCurrent =
    (current.refs?.attemptId ?? undefined) === desiredAttemptId &&
    (desiredEvidence.reportRevision === undefined ||
      current.refs?.reportRevision === desiredEvidence.reportRevision) &&
    (desiredEvidence.acceptedRevision === undefined ||
      current.refs?.acceptedRevision === desiredEvidence.acceptedRevision) &&
    (desiredEvidence.decisionKind === undefined ||
      current.refs?.decisionKind === desiredEvidence.decisionKind) &&
    (desiredEvidence.decisionId === undefined ||
      current.refs?.decisionId === desiredEvidence.decisionId);
  if (
    current.status === projection.status &&
    current.failure === projection.failure &&
    refsAlreadyCurrent
  ) {
    return { ok: true, changed: false, node: current };
  }
  const next: WorktreeNodeRecord = {
    ...current,
    status: projection.status,
    ...(projection.failure ? { failure: projection.failure } : {}),
    refs: {
      ...current.refs,
      attemptId: key.attemptId,
      ...(desiredEvidence.reportRevision !== undefined
        ? { reportRevision: desiredEvidence.reportRevision }
        : {}),
      ...(desiredEvidence.acceptedRevision !== undefined
        ? { acceptedRevision: desiredEvidence.acceptedRevision }
        : {}),
      ...(desiredEvidence.decisionKind
        ? { decisionKind: desiredEvidence.decisionKind }
        : {}),
      ...(desiredEvidence.decisionId
        ? { decisionId: desiredEvidence.decisionId }
        : {}),
    } as WorktreeNodeRecord["refs"],
    updatedAt: now,
  };
  try {
    const written = writeNode(agentDir, resolved.rootId, next);
    const readback = readNode(agentDir, resolved.rootId, written.nodeId);
    if (!readback || readback.status !== projection.status) {
      return {
        ok: false,
        changed: false,
        node: readback ?? current,
        code: "readback_mismatch",
        diagnostic: {
          code: "readback_mismatch",
          message: `node ${written.nodeId} readback did not match projected status ${projection.status}`,
          rootId: resolved.rootId,
          nodeId: written.nodeId,
          runId: key.runId,
          rowRef: key.rowRef,
          attemptId: key.attemptId,
        },
      };
    }
    return { ok: true, changed: true, node: readback };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      changed: false,
      node: current,
      code: "node_write_failed",
      diagnostic: {
        code: "node_write_failed",
        message: `could not write node ${current.nodeId}: ${message}`.slice(0, 400),
        rootId: resolved.rootId,
        nodeId: current.nodeId,
        runId: key.runId,
        rowRef: key.rowRef,
        attemptId: key.attemptId,
      },
    };
  }
}

/**
 * Convenience: project the committed outcome of the current/latest attempt of
 * a row when its identity is known. Never mutates the run or grants authority.
 */
export function projectRunRowOutcome(input: {
  agentDir: string;
  run: OrchestratorRun;
  row: OrchestratorRunRow;
  attemptId: string;
  rootId?: string;
  handle?: { rootId: string; nodeId: string } | undefined;
  now?: number;
}): ApplyProjectionResult {
  const derived = projectionForRowAttempt({
    run: input.run,
    row: input.row,
    attemptId: input.attemptId,
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
  if (!derived.ok) {
    return {
      ok: false,
      changed: false,
      code: derived.code,
      diagnostic: {
        code: derived.code,
        message: derived.reason,
        ...(input.rootId ? { rootId: input.rootId } : {}),
        runId: input.run.runId,
        rowRef: input.row.ref,
        attemptId: input.attemptId,
      },
    };
  }
  const attempt = input.row.attempts.find(
    (candidate) => candidate.attemptId === input.attemptId,
  );
  return applyWorktreeOutcomeProjection({
    agentDir: input.agentDir,
    key: {
      ...(input.rootId ? { rootId: input.rootId } : {}),
      runId: input.run.runId,
      rowRef: input.row.ref,
      attemptId: input.attemptId,
      ...(attempt?.sessionId ? { sessionId: attempt.sessionId } : {}),
    },
    projection: derived.projection,
    ...(input.handle ? { handle: input.handle } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
  });
}

// ── Read-only historical diagnosis ───────────────────────────────────

export interface HistoricalOutcomeDiscrepancy {
  supported: boolean;
  code: string;
  reason: string;
  runId: string;
  rootId?: string;
  rowRef: string;
  attemptId: string;
  nodeId?: string;
  sessionId?: string;
  currentStatus?: string;
  proposedStatus?: string;
  evidence: {
    reportRevision?: number;
    acceptedRevision?: number;
    decisionKind?: string;
    decisionId?: string;
    evidenceRefs: string[];
  };
}

export interface HistoricalOutcomeReport {
  changed: false;
  discrepancies: HistoricalOutcomeDiscrepancy[];
  unresolved: HistoricalOutcomeDiscrepancy[];
  inspectedNodes: number;
}

/**
 * Read-only diagnosis of historical nodes against trusted native run records.
 * Never writes a node file, transcript or operator record. Only an exact,
 * unique identity join with a valid committed accepted decision is supported.
 */
export function diagnoseHistoricalWorktreeOutcomes(input: {
  agentDir?: string;
  runs: ReadonlyArray<{
    rootId?: string;
    run: OrchestratorRun;
  }>;
  nodesByRoot?: Record<string, readonly WorktreeNodeRecord[]>;
}): HistoricalOutcomeReport {
  const discrepancies: HistoricalOutcomeDiscrepancy[] = [];
  const unresolved: HistoricalOutcomeDiscrepancy[] = [];
  const agentDir = input.agentDir;
  const allNodes = new Map<string, WorktreeNodeRecord[]>();
  if (input.nodesByRoot) {
    for (const [rootId, nodes] of Object.entries(input.nodesByRoot)) {
      allNodes.set(rootId, [...nodes]);
    }
  } else if (agentDir !== undefined) {
    for (const rootId of listWorktreeRootIds(agentDir)) {
      try {
        allNodes.set(rootId, listNodes(agentDir, rootId));
      } catch {
        allNodes.set(rootId, []);
      }
    }
  }
  let inspectedNodes = 0;
  for (const nodes of allNodes.values()) inspectedNodes += nodes.length;

  for (const entry of input.runs) {
    const { run } = entry;
    for (const row of run.rows) {
      if (row.acceptance.status !== "accepted") continue;
      const acceptedAttemptId = row.acceptance.acceptedAttemptId;
      const baseEvidence = {
        ...(row.acceptance.acceptedRevision !== undefined
          ? { acceptedRevision: row.acceptance.acceptedRevision }
          : {}),
        ...(row.acceptance.decision?.kind
          ? { decisionKind: row.acceptance.decision.kind }
          : {}),
        ...(row.acceptance.authorization
          ? { decisionId: row.acceptance.authorization.decisionId }
          : {}),
        evidenceRefs: [
          `${run.runId}/${row.ref}/${acceptedAttemptId ?? "none"}/acceptance@${row.acceptance.acceptedRevision ?? "?"}`,
        ],
      };
      if (!acceptedAttemptId) {
        unresolved.push({
          supported: false,
          code: "accepted_identity_missing",
          reason: "accepted row has no accepted attempt identity; refusing an ambiguous join",
          runId: run.runId,
          ...(entry.rootId ? { rootId: entry.rootId } : {}),
          rowRef: row.ref,
          attemptId: "",
          evidence: baseEvidence,
        });
        continue;
      }
      const attempt = row.attempts.find(
        (candidate) => candidate.attemptId === acceptedAttemptId,
      );
      const derived = projectionForRowAttempt({
        run,
        row,
        attemptId: acceptedAttemptId,
      });
      const attemptReportRevision = attempt?.report?.revision;
      if (!attempt || !derived.ok || derived.projection.status !== "accepted") {
        unresolved.push({
          supported: false,
          code: derived.ok ? "not_accepted_projection" : derived.code,
          reason: derived.ok
            ? "row is not projectable as accepted"
            : derived.reason,
          runId: run.runId,
          ...(entry.rootId ? { rootId: entry.rootId } : {}),
          rowRef: row.ref,
          attemptId: acceptedAttemptId,
          ...(attempt?.sessionId ? { sessionId: attempt.sessionId } : {}),
          evidence: {
            ...baseEvidence,
            ...(attemptReportRevision !== undefined
              ? { reportRevision: attemptReportRevision }
              : {}),
          },
        });
        continue;
      }
      const roots =
        entry.rootId !== undefined ? [entry.rootId] : [...allNodes.keys()];
      const candidates: Array<{ node: WorktreeNodeRecord; rootId: string }> = [];
      for (const rootId of roots) {
        for (const node of allNodes.get(rootId) ?? []) {
          if (
            node.role === "builder" &&
            node.refs?.runId === run.runId &&
            node.refs?.rowRef === row.ref &&
            (attempt.sessionId !== undefined
              ? node.sessionId === attempt.sessionId ||
                node.refs?.attemptId === acceptedAttemptId
              : node.refs?.attemptId === acceptedAttemptId)
          ) {
            candidates.push({ node, rootId });
          }
        }
      }
      if (candidates.length === 0) {
        unresolved.push({
          supported: false,
          code: "missing_node",
          reason: "accepted row has no matching Builder node; nothing to diagnose",
          runId: run.runId,
          ...(entry.rootId ? { rootId: entry.rootId } : {}),
          rowRef: row.ref,
          attemptId: acceptedAttemptId,
          ...(attempt.sessionId ? { sessionId: attempt.sessionId } : {}),
          proposedStatus: "accepted",
          evidence: {
            ...baseEvidence,
            ...(attemptReportRevision !== undefined
              ? { reportRevision: attemptReportRevision }
              : {}),
          },
        });
        continue;
      }
      if (candidates.length > 1) {
        unresolved.push({
          supported: false,
          code: "duplicate_candidates",
          reason: `${candidates.length} Builder nodes match this accepted attempt; refusing an ambiguous join`,
          runId: run.runId,
          ...(entry.rootId ? { rootId: entry.rootId } : {}),
          rowRef: row.ref,
          attemptId: acceptedAttemptId,
          ...(attempt.sessionId ? { sessionId: attempt.sessionId } : {}),
          proposedStatus: "accepted",
          evidence: {
            ...baseEvidence,
            ...(attemptReportRevision !== undefined
              ? { reportRevision: attemptReportRevision }
              : {}),
          },
        });
        continue;
      }
      const found = candidates[0]!;
      const node = found.node;
      if (
        attempt.sessionId !== undefined &&
        node.sessionId !== attempt.sessionId
      ) {
        unresolved.push({
          supported: false,
          code: "session_mismatch",
          reason: `node session ${node.sessionId} does not match attempt session ${attempt.sessionId}`,
          runId: run.runId,
          rootId: found.rootId,
          nodeId: node.nodeId,
          rowRef: row.ref,
          attemptId: acceptedAttemptId,
          sessionId: attempt.sessionId,
          currentStatus: node.status,
          proposedStatus: "accepted",
          evidence: {
            ...baseEvidence,
            ...(attemptReportRevision !== undefined
              ? { reportRevision: attemptReportRevision }
              : {}),
          },
        });
        continue;
      }
      if (node.status === "accepted") continue;
      if (node.status === "failed" || node.status === "cancelled") {
        // A genuine stop/failure record is not rewritten by historical
        // diagnosis. Without independent proof this is unresolved, not a
        // supported automatic repair.
        unresolved.push({
          supported: false,
          code:
            node.status === "cancelled"
              ? "possible_false_cancellation_or_genuine_stop"
              : "genuine_failure_conflict",
          reason:
            node.status === "cancelled"
              ? "node is cancelled while the row is accepted; a supported projection requires exact live-path evidence and separate repair authority"
              : "node records a failure while the row is accepted; contradictory proof is not auto-repaired",
          runId: run.runId,
          rootId: found.rootId,
          nodeId: node.nodeId,
          rowRef: row.ref,
          attemptId: acceptedAttemptId,
          ...(attempt.sessionId ? { sessionId: attempt.sessionId } : {}),
          currentStatus: node.status,
          proposedStatus: "accepted",
          evidence: {
            ...baseEvidence,
            ...(attemptReportRevision !== undefined
              ? { reportRevision: attemptReportRevision }
              : {}),
          },
        });
        continue;
      }
      discrepancies.push({
        supported: true,
        code: "accepted_row_node_not_accepted",
        reason: `row ${row.ref} accepted attempt ${acceptedAttemptId} revision ${row.acceptance.acceptedRevision}, node is ${node.status}`,
        runId: run.runId,
        rootId: found.rootId,
        nodeId: node.nodeId,
        rowRef: row.ref,
        attemptId: acceptedAttemptId,
        ...(attempt.sessionId ? { sessionId: attempt.sessionId } : {}),
        currentStatus: node.status,
        proposedStatus: "accepted",
        evidence: {
          ...baseEvidence,
          ...(attemptReportRevision !== undefined
            ? { reportRevision: attemptReportRevision }
            : {}),
        },
      });
    }
  }
  return {
    changed: false,
    discrepancies,
    unresolved,
    inspectedNodes,
  };
}
