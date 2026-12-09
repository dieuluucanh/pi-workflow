/**
 * Workflow Extension — Director run record.
 *
 * The approved roadmap is the source document; the model supplies the
 * milestones. This module owns the pure milestone state machine, the caps, the
 * TODO projection and the fail-closed restore codec. It never touches a
 * session, a child or the filesystem.
 */

import {
  DIRECTOR_PROTOCOL_VERSION,
  type WorkflowQuestion,
  type WorkflowReport,
} from "./director-protocol.ts";

export const DIRECTOR_RUN_VERSION = 1 as const;

export type DirectorMilestoneStatus =
  | "pending"
  | "planner"
  | "plan_ready"
  | "approved"
  | "orchestrator"
  | "accepted"
  | "skipped"
  | "failed"
  | "interrupted";

export type DirectorRunPhase =
  | "ready"
  | "running"
  | "paused"
  | "complete"
  | "incomplete"
  | "interrupted";

export type DirectorGate = "roadmap" | "milestone";

export interface DirectorCommitOutcome {
  state: "committed" | "uncommitted" | "skipped";
  reason?: string;
  at: number;
}

export interface DirectorMilestone {
  ref: string;
  text: string;
  status: DirectorMilestoneStatus;
  planPath?: string;
  planHash?: string;
  planHashBody?: string;
  plannerNodeId?: string;
  orchestratorNodeId?: string;
  orchestratorRunId?: string;
  reviewVerdict?: "approved" | "rejected" | "off" | "failed";
  plannerAttempts: number;
  orchestratorAttempts: number;
  feedbackRounds: number;
  questions: number;
  commitOutcome?: DirectorCommitOutcome;
  openQuestion?: WorkflowQuestion;
  lastReport?: WorkflowReport;
  notes?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface DirectorRun {
  version: typeof DIRECTOR_RUN_VERSION;
  runId: string;
  roadmapPath: string;
  roadmapHash: string;
  gate: DirectorGate;
  phase: DirectorRunPhase;
  rows: DirectorMilestone[];
  currentRef?: string;
  createdAt: number;
  updatedAt: number;
}

export interface DirectorRunCaps {
  maxMilestones: number;
  maxPlannerAttempts: number;
  maxOrchestratorAttempts: number;
  maxQuestionsPerMilestone: number;
  maxPlanFeedbackRounds: number;
}

export type DirectorRunValidation<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string };

const FIELD_CAP = 2_000;
const CONTROL = /[\u0000-\u001f\u007f]/;

function text(value: unknown, max = FIELD_CAP): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return undefined;
  if (CONTROL.test(trimmed)) return undefined;
  return trimmed;
}

function id(value: unknown): string | undefined {
  const valueText = text(value, 96);
  if (!valueText) return undefined;
  return /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(valueText)
    ? valueText
    : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function clampCount(value: unknown): number {
  const parsed = finite(value);
  return parsed === undefined || parsed < 0 ? 0 : Math.floor(parsed);
}

function terminal(status: DirectorMilestoneStatus): boolean {
  return status === "accepted" || status === "skipped" || status === "failed";
}

function update(
  run: DirectorRun,
  ref: string,
  patch: (row: DirectorMilestone) => DirectorMilestone,
): DirectorRun {
  return {
    ...run,
    rows: run.rows.map((row) => (row.ref === ref ? patch(row) : row)),
    updatedAt: Date.now(),
  };
}

export function createDirectorRun(input: {
  runId: string;
  roadmapPath: string;
  roadmapHash: string;
  gate: DirectorGate;
  createdAt?: number;
}): DirectorRun {
  const now = input.createdAt ?? Date.now();
  return {
    version: DIRECTOR_RUN_VERSION,
    runId: input.runId,
    roadmapPath: input.roadmapPath,
    roadmapHash: input.roadmapHash,
    gate: input.gate,
    phase: "ready",
    rows: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function bindMilestones(
  run: DirectorRun,
  milestones: readonly { text: string; notes?: string }[],
  caps: Pick<DirectorRunCaps, "maxMilestones">,
): DirectorRunValidation<DirectorRun> {
  if (run.phase !== "ready") {
    return { ok: false, reason: `the run is ${run.phase}, not ready` };
  }
  if (milestones.length === 0) {
    return { ok: false, reason: "at least one milestone is required" };
  }
  if (milestones.length > caps.maxMilestones) {
    return {
      ok: false,
      reason: `at most ${caps.maxMilestones} milestones are allowed`,
    };
  }
  const rows: DirectorMilestone[] = [];
  for (const [index, milestone] of milestones.entries()) {
    const milestoneText = text(milestone.text);
    if (!milestoneText) {
      return { ok: false, reason: `milestone ${index + 1} has no valid text` };
    }
    rows.push({
      ref: String(index + 1),
      text: milestoneText,
      status: "pending",
      plannerAttempts: 0,
      orchestratorAttempts: 0,
      feedbackRounds: 0,
      questions: 0,
      ...(milestone.notes === undefined ? {} : { notes: milestone.notes }),
    });
  }
  return {
    ok: true,
    value: {
      ...run,
      phase: "running",
      rows,
      updatedAt: Date.now(),
    },
  };
}

export function currentMilestone(
  run: DirectorRun,
): DirectorMilestone | undefined {
  return run.currentRef
    ? run.rows.find((row) => row.ref === run.currentRef)
    : undefined;
}

export function nextMilestone(
  run: DirectorRun,
): DirectorMilestone | undefined {
  return run.rows.find((row) => row.status === "pending");
}

export function beginPlanner(
  run: DirectorRun,
  ref: string,
  caps: Pick<DirectorRunCaps, "maxPlannerAttempts">,
  input: { nodeId?: string } = {},
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (terminal(row.status)) {
    return { ok: false, reason: `milestone ${ref} is already ${row.status}` };
  }
  if (row.plannerAttempts >= caps.maxPlannerAttempts) {
    return {
      ok: false,
      reason: `milestone ${ref} reached its Planner attempt cap (${caps.maxPlannerAttempts})`,
    };
  }
  return {
    ok: true,
    value: {
      ...update(run, ref, (current) => ({
        ...current,
        status: "planner",
        plannerAttempts: current.plannerAttempts + 1,
        ...(input.nodeId === undefined ? {} : { plannerNodeId: input.nodeId }),
        startedAt: current.startedAt ?? Date.now(),
      })),
      currentRef: ref,
    },
  };
}

export function planDelivered(
  run: DirectorRun,
  ref: string,
  input: {
    planPath: string;
    planHash: string;
    planHashBody?: string;
    reviewVerdict: "approved" | "rejected" | "off" | "failed";
    report?: WorkflowReport;
  },
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status !== "planner") {
    return {
      ok: false,
      reason: `milestone ${ref} is ${row.status}, not planner`,
    };
  }
  return {
    ok: true,
    value: update(run, ref, (current) => ({
      ...current,
      status: "plan_ready",
      planPath: input.planPath,
      planHash: input.planHash,
      ...(input.planHashBody === undefined
        ? {}
        : { planHashBody: input.planHashBody }),
      reviewVerdict: input.reviewVerdict,
      ...(input.report === undefined ? {} : { lastReport: input.report }),
    })),
  };
}

export function approveMilestone(
  run: DirectorRun,
  ref: string,
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status !== "plan_ready") {
    return {
      ok: false,
      reason: `milestone ${ref} is ${row.status}, not plan_ready`,
    };
  }
  return {
    ok: true,
    value: update(run, ref, (current) => ({
      ...current,
      status: "approved",
    })),
  };
}

export function beginOrchestrator(
  run: DirectorRun,
  ref: string,
  input: { nodeId?: string; runId?: string },
  caps: Pick<DirectorRunCaps, "maxOrchestratorAttempts">,
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status !== "approved") {
    return {
      ok: false,
      reason: `milestone ${ref} is ${row.status}, not approved`,
    };
  }
  if (row.orchestratorAttempts >= caps.maxOrchestratorAttempts) {
    return {
      ok: false,
      reason: `milestone ${ref} reached its Orchestrator attempt cap (${caps.maxOrchestratorAttempts})`,
    };
  }
  return {
    ok: true,
    value: update(run, ref, (current) => ({
      ...current,
      status: "orchestrator",
      orchestratorAttempts: current.orchestratorAttempts + 1,
      ...(input.nodeId === undefined ? {} : { orchestratorNodeId: input.nodeId }),
      ...(input.runId === undefined ? {} : { orchestratorRunId: input.runId }),
    })),
  };
}

export function runEnded(
  run: DirectorRun,
  ref: string,
  report: WorkflowReport,
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status !== "orchestrator") {
    return {
      ok: false,
      reason: `milestone ${ref} is ${row.status}, not orchestrator`,
    };
  }
  return {
    ok: true,
    value: update(run, ref, (current) => ({
      ...current,
      lastReport: report,
    })),
  };
}

export function acceptMilestone(
  run: DirectorRun,
  ref: string,
  input?: { commitOutcome?: DirectorCommitOutcome; notes?: string },
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (row.status !== "orchestrator" && row.status !== "approved") {
    return {
      ok: false,
      reason: `milestone ${ref} is ${row.status}, not ready to accept`,
    };
  }
  return {
    ok: true,
    value: {
      ...update(run, ref, (current) => ({
        ...current,
        status: "accepted",
        endedAt: Date.now(),
        ...(input?.commitOutcome === undefined
          ? {}
          : { commitOutcome: input.commitOutcome }),
        ...(input?.notes === undefined ? {} : { notes: input.notes }),
      })),
      currentRef: undefined,
    },
  };
}

export function skipMilestone(
  run: DirectorRun,
  ref: string,
  reason: string,
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (terminal(row.status)) {
    return { ok: false, reason: `milestone ${ref} is already ${row.status}` };
  }
  return {
    ok: true,
    value: {
      ...update(run, ref, (current) => ({
        ...current,
        status: "skipped",
        notes: reason,
        endedAt: Date.now(),
      })),
      currentRef: undefined,
    },
  };
}

export function failMilestone(
  run: DirectorRun,
  ref: string,
  reason: string,
  report?: WorkflowReport,
): DirectorRunValidation<DirectorRun> {
  const row = run.rows.find((candidate) => candidate.ref === ref);
  if (!row) return { ok: false, reason: `milestone ${ref} does not exist` };
  if (terminal(row.status)) return { ok: true, value: run };
  return {
    ok: true,
    value: {
      ...update(run, ref, (current) => ({
        ...current,
        status: "failed",
        notes: reason,
        ...(report === undefined ? {} : { lastReport: report }),
        endedAt: Date.now(),
      })),
      currentRef: undefined,
    },
  };
}

export function interruptRun(run: DirectorRun): DirectorRun {
  const current =
    currentMilestone(run) ??
    run.rows.find((row) => !terminal(row.status) && row.status !== "interrupted");
  return {
    ...(current
      ? update(run, current.ref, (row) => ({
          ...row,
          status: "interrupted",
          endedAt: Date.now(),
        }))
      : run),
    phase: "interrupted",
    updatedAt: Date.now(),
  };
}

/** Close one milestone after the Director's accept/skip decision. */
export function closeDirectorMilestone(
  run: DirectorRun,
  ref: string,
  input: {
    status: "accepted" | "skipped";
    report?: WorkflowReport;
    commitOutcome?: DirectorCommitOutcome;
    notes?: string;
    now?: number;
  },
): DirectorRun {
  const at = input.now ?? Date.now();
  const rows = run.rows.map((row) => {
    if (row.ref !== ref) return row;
    const { openQuestion: _open, ...rest } = row;
    void _open;
    return {
      ...rest,
      status: input.status,
      endedAt: at,
      ...(input.report === undefined ? {} : { lastReport: input.report }),
      ...(input.commitOutcome === undefined
        ? {}
        : { commitOutcome: input.commitOutcome }),
      ...(input.notes === undefined ? {} : { notes: input.notes }),
    };
  });
  const settled = rows.every(
    (row) => row.status === "accepted" || row.status === "skipped",
  );
  return {
    ...run,
    rows,
    phase: settled ? "complete" : "running",
    updatedAt: at,
  };
}

export type DirectorCommandVerb = "resume" | "retry" | "abort" | "skip";

/** Pure `/director <verb>` transition. The caller owns child disposal. */
export function directorCommandTransition(
  run: DirectorRun,
  verb: DirectorCommandVerb,
  now = Date.now(),
): DirectorRunValidation<DirectorRun> {
  if (verb === "skip") {
    const target =
      currentMilestone(run) ??
      run.rows.find(
        (row) => row.status !== "accepted" && row.status !== "skipped",
      );
    if (!target) return { ok: false, reason: "no open milestone to skip" };
    return {
      ok: true,
      value: closeDirectorMilestone(run, target.ref, {
        status: "skipped",
        now,
        notes: "skipped by /director skip",
      }),
    };
  }
  if (verb === "abort") {
    const rows = run.rows.map((row) => {
      if (row.status === "accepted" || row.status === "skipped") return row;
      const { openQuestion: _open, ...rest } = row;
      void _open;
      return { ...rest, status: "interrupted" as const, endedAt: now };
    });
    return {
      ok: true,
      value: {
        ...run,
        rows,
        currentRef: undefined,
        phase: "interrupted",
        updatedAt: now,
      },
    };
  }
  if (run.phase === "complete") {
    return { ok: false, reason: "the run is complete" };
  }
  const target =
    currentMilestone(run) ??
    run.rows.find(
      (row) => row.status !== "accepted" && row.status !== "skipped",
    );
  if (!target) return { ok: false, reason: "no open milestone" };
  const rows = run.rows.map((row) => {
    if (row.ref !== target.ref) return row;
    const { endedAt: _ended, openQuestion: _open, ...rest } = row;
    void _ended;
    void _open;
    return { ...rest, status: "pending" as const };
  });
  return {
    ok: true,
    value: {
      ...run,
      rows,
      currentRef: target.ref,
      phase: "running",
      updatedAt: now,
    },
  };
}

/** The parent TODO projection: one row per milestone, stable order. */
export function directorTodoRows(
  run: DirectorRun,
): Array<{ ref: string; text: string; status: DirectorMilestoneStatus }> {
  return run.rows.map((row) => ({
    ref: row.ref,
    text: row.text,
    status: row.status,
  }));
}

const STATUSES: readonly DirectorMilestoneStatus[] = [
  "pending",
  "planner",
  "plan_ready",
  "approved",
  "orchestrator",
  "accepted",
  "skipped",
  "failed",
  "interrupted",
];

const PHASES: readonly DirectorRunPhase[] = [
  "ready",
  "running",
  "paused",
  "complete",
  "incomplete",
  "interrupted",
];

export function restoreDirectorRun(
  raw: unknown,
): DirectorRunValidation<DirectorRun> {
  if (!raw || typeof raw !== "object") {
    return { ok: false, reason: "director run is not an object" };
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== DIRECTOR_RUN_VERSION) {
    return {
      ok: false,
      reason: `unsupported director run version ${String(record.version)}`,
    };
  }
  const runId = id(record.runId);
  if (!runId) return { ok: false, reason: "invalid runId" };
  const roadmapPath = text(record.roadmapPath, 1_000);
  if (!roadmapPath) return { ok: false, reason: "invalid roadmapPath" };
  const roadmapHash = text(record.roadmapHash, 200);
  if (!roadmapHash) return { ok: false, reason: "invalid roadmapHash" };
  if (record.gate !== "roadmap" && record.gate !== "milestone") {
    return { ok: false, reason: "invalid gate" };
  }
  if (!PHASES.includes(record.phase as DirectorRunPhase)) {
    return { ok: false, reason: "invalid phase" };
  }
  if (!Array.isArray(record.rows)) {
    return { ok: false, reason: "rows must be an array" };
  }
  if (record.rows.length > 50) {
    return { ok: false, reason: "too many rows" };
  }
  const rows: DirectorMilestone[] = [];
  const seen = new Set<string>();
  for (const entry of record.rows) {
    if (!entry || typeof entry !== "object") {
      return { ok: false, reason: "invalid row" };
    }
    const row = entry as Record<string, unknown>;
    const ref = text(row.ref, 20);
    if (!ref || !/^[1-9][0-9]*$/.test(ref) || seen.has(ref)) {
      return { ok: false, reason: "invalid or duplicate row ref" };
    }
    seen.add(ref);
    const rowText = text(row.text);
    if (!rowText) return { ok: false, reason: `row ${ref} has no text` };
    if (!STATUSES.includes(row.status as DirectorMilestoneStatus)) {
      return { ok: false, reason: `row ${ref} has an invalid status` };
    }
    const createdAt = finite(row.createdAt);
    void createdAt;
    rows.push({
      ref,
      text: rowText,
      status: row.status as DirectorMilestoneStatus,
      ...(typeof row.planPath === "string" ? { planPath: row.planPath } : {}),
      ...(typeof row.planHash === "string" ? { planHash: row.planHash } : {}),
      ...(typeof row.planHashBody === "string"
        ? { planHashBody: row.planHashBody }
        : {}),
      ...(typeof row.plannerNodeId === "string"
        ? { plannerNodeId: row.plannerNodeId }
        : {}),
      ...(typeof row.orchestratorNodeId === "string"
        ? { orchestratorNodeId: row.orchestratorNodeId }
        : {}),
      ...(typeof row.orchestratorRunId === "string"
        ? { orchestratorRunId: row.orchestratorRunId }
        : {}),
      ...(row.reviewVerdict === "approved" ||
      row.reviewVerdict === "rejected" ||
      row.reviewVerdict === "off" ||
      row.reviewVerdict === "failed"
        ? { reviewVerdict: row.reviewVerdict }
        : {}),
      plannerAttempts: clampCount(row.plannerAttempts),
      orchestratorAttempts: clampCount(row.orchestratorAttempts),
      feedbackRounds: clampCount(row.feedbackRounds),
      questions: clampCount(row.questions),
      ...(typeof row.notes === "string" ? { notes: row.notes } : {}),
      ...(finite(row.startedAt) === undefined
        ? {}
        : { startedAt: finite(row.startedAt) }),
      ...(finite(row.endedAt) === undefined
        ? {}
        : { endedAt: finite(row.endedAt) }),
    });
  }
  const createdAt = finite(record.createdAt);
  const updatedAt = finite(record.updatedAt);
  if (createdAt === undefined || updatedAt === undefined) {
    return { ok: false, reason: "invalid timestamps" };
  }
  return {
    ok: true,
    value: {
      version: DIRECTOR_RUN_VERSION,
      runId,
      roadmapPath,
      roadmapHash,
      gate: record.gate,
      phase: record.phase as DirectorRunPhase,
      rows,
      ...(typeof record.currentRef === "string"
        ? { currentRef: record.currentRef }
        : {}),
      createdAt,
      updatedAt,
    },
  };
}

export { DIRECTOR_PROTOCOL_VERSION };
