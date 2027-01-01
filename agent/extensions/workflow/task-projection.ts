/**
 * Workflow Extension — side-effect-free current task projection.
 *
 * Derives one short, fresh record from existing stores: session/branch scope,
 * TODO rows, plan verification, workspace, child ownership and pending human
 * decisions. It never mutates inputs, never creates rows, never infers a
 * completed row and never persists. Callers pass fresh host facts.
 */
import type { ExecutionIdentity } from "./execution-events.ts";

export type ProjectionMode = "default" | "plan" | "build" | "orchestrator";

export interface ProjectionTodoItem {
  id?: string;
  ref?: string;
  step?: number;
  text: string;
  status?: "pending" | "in_progress" | "done" | "completed" | "cancelled" | "skipped";
}

export interface ProjectionVerificationItem {
  id: string;
  command?: string;
  rowRefs?: string[];
  state: "passed" | "failed" | "blocked" | "stale" | "not-run" | "unsupported";
}

export interface ProjectionChildState {
  runId: string;
  rowRef: string;
  attemptId: string;
  generation: number;
  owner: "parent" | "child";
  status: "running" | "report-ready" | "paused" | "aborted" | "accepted" | "skipped";
  reportAttemptId?: string;
  reportOutcome?: "completed" | "failed" | "paused" | "aborted";
  changedPaths?: string[];
}

export interface ProjectionPendingDecision {
  id: string;
  scopeDigest: string;
  status: "pending" | "resolved" | "expired" | "declined";
  summary?: string;
  missingFields?: string[];
}

export type IntentSource = "user" | "model" | "host";

export interface ProjectionIntentItem {
  id: string;
  text: string;
  source: IntentSource;
}

/** The intended result, kept separate from implementation activity. */
export interface ProjectionIntent {
  requestedOutcome: string | null;
  constraints: ProjectionIntentItem[];
  acceptanceCriteria: ProjectionIntentItem[];
  currentMilestone: string | null;
  steering: string[];
}

export interface ProjectionObservedChange {
  path: string;
  kind?: "content" | "documentation" | "deletion" | "unknown";
  digest?: string;
}

export interface ProjectionLimits {
  maxContinuations?: number;
  maxElapsedMs?: number;
  remaining?: number;
  retryCap?: number;
}

export interface TaskProjectionInput {
  session: {
    sessionRef: string;
    branchId: string;
    generation: number;
    mode: ProjectionMode;
  };
  scope: {
    workspace: string;
    planPath: string | null;
    planId?: string | null;
    admittedRowRef?: string | null;
    requestScopeId?: string | null;
    unplanned?: boolean;
    objective?: string | null;
  };
  todos: readonly ProjectionTodoItem[];
  verification?: readonly ProjectionVerificationItem[];
  child?: ProjectionChildState | null;
  pendingDecisions?: readonly ProjectionPendingDecision[];
  limits?: ProjectionLimits;
  intent?: {
    requestedOutcome?: string | null;
    constraints?: readonly { id?: string; text: string; source?: IntentSource }[];
    acceptanceCriteria?: readonly { id: string; text: string; source?: IntentSource }[];
    currentMilestone?: string | null;
    steering?: readonly string[];
  };
  observedChanges?: readonly ProjectionObservedChange[];
  latestEvent?: { identity: ExecutionIdentity; generation?: number } | null;
}

export interface ProjectionActiveRow {
  ref: string;
  text: string;
  status: ProjectionTodoItem["status"];
}

export interface ProjectionUnresolvedCriterion {
  kind: "row" | "verification" | "decision" | "child-report" | "request-scope";
  id: string;
  summary: string;
}

export interface TaskProjection {
  objective: string | null;
  activeRow: ProjectionActiveRow | null;
  unresolvedCriteria: ProjectionUnresolvedCriterion[];
  latestObservedChange: ProjectionObservedChange | null;
  pendingDecisions: ProjectionPendingDecision[];
  intent: ProjectionIntent;
  limits: ProjectionLimits;
  scope: {
    sessionRef: string;
    branchId: string;
    generation: number;
    mode: ProjectionMode;
    workspace: string;
    planPath: string | null;
    planId: string | null;
    admittedRowRef: string | null;
    requestScopeId: string | null;
    unplanned: boolean;
  };
  child: ProjectionChildState | null;
  openRowRefs: string[];
}

function rowRefOf(item: ProjectionTodoItem, index: number): string {
  if (item.ref && item.ref.trim()) return item.ref.trim();
  if (typeof item.step === "number" && Number.isFinite(item.step)) return String(item.step);
  if (item.id && item.id.trim()) return item.id.trim();
  return String(index + 1);
}

function isOpenStatus(status: ProjectionTodoItem["status"]): boolean {
  return status !== "done" && status !== "completed" && status !== "cancelled" && status !== "skipped";
}

/** Pure projection; inputs are read only and output is freshly allocated. */
export function projectTaskState(input: TaskProjectionInput): TaskProjection {
  const rows = input.todos.map((item, index) => {
    const ref = rowRefOf(item, index);
    return {
      ref,
      text: String(item.text ?? ""),
      status: item.status ?? "pending",
    };
  });
  const openRows = rows.filter((row) => isOpenStatus(row.status));
  const admittedRef =
    input.scope.admittedRowRef !== undefined && input.scope.admittedRowRef !== null
      ? String(input.scope.admittedRowRef)
      : null;
  const explicit = admittedRef
    ? rows.find((row) => row.ref === admittedRef && isOpenStatus(row.status)) ?? null
    : null;
  const inProgress = rows.filter((row) => row.status === "in_progress" && isOpenStatus(row.status));
  // Simultaneous open rows: an explicit admitted row wins; otherwise the
  // single in-progress row; otherwise the first open row (stable, no guessing).
  const activeCandidate =
    explicit ?? (inProgress.length === 1 ? inProgress[0]! : openRows[0] ?? null);
  const activeRow = activeCandidate
    ? {
        ref: activeCandidate.ref,
        text: activeCandidate.text,
        status: activeCandidate.status,
      }
    : null;
  const unresolved: ProjectionUnresolvedCriterion[] = [];
  for (const row of openRows) {
    unresolved.push({
      kind: "row",
      id: row.ref,
      summary: `${row.ref}: ${row.text.slice(0, 120)}`,
    });
  }
  for (const item of input.verification ?? []) {
    if (item.state !== "passed") {
      unresolved.push({
        kind: "verification",
        id: item.id,
        summary: `${item.id}: ${item.state}${item.command ? ` — ${item.command.slice(0, 100)}` : ""}`,
      });
    }
  }
  for (const decision of input.pendingDecisions ?? []) {
    if (decision.status === "pending") {
      unresolved.push({
        kind: "decision",
        id: decision.id,
        summary: decision.summary ?? `pending decision ${decision.id}`,
      });
    }
  }
  let child: ProjectionChildState | null = null;
  if (input.child) {
    child = {
      ...input.child,
      ...(input.child.changedPaths ? { changedPaths: [...input.child.changedPaths] } : {}),
    };
    const staleReport =
      child.reportAttemptId !== undefined && child.reportAttemptId !== child.attemptId;
    const reportFromStaleGeneration =
      input.session.generation !== child.generation;
    if (
      (child.status === "report-ready" || child.status === "running") &&
      child.owner === "child"
    ) {
      unresolved.push({
        kind: "child-report",
        id: child.rowRef,
        summary: staleReport
          ? `stale child report from attempt ${child.reportAttemptId}`
          : child.status === "report-ready"
            ? `child report pending parent acceptance (attempt ${child.attemptId})`
            : `child owns row ${child.rowRef}`,
      });
    }
    if (reportFromStaleGeneration || staleReport) {
      unresolved.push({
        kind: "child-report",
        id: `${child.attemptId}:stale`,
        summary: "child report is stale and requires revalidation",
      });
    }
  }
  if (
    input.scope.unplanned === true &&
    !input.scope.requestScopeId &&
    input.session.mode === "build"
  ) {
    unresolved.push({
      kind: "request-scope",
      id: "unplanned-build",
      summary: "unplanned Build requires a current request scope",
    });
  }
  const pendingDecisions = (input.pendingDecisions ?? [])
    .filter((decision) => decision.status === "pending")
    .map((decision) => ({
      ...decision,
      ...(decision.missingFields ? { missingFields: [...decision.missingFields] } : {}),
    }));
  const changes = input.observedChanges ?? [];
  const latestChange = changes.length > 0 ? { ...changes[changes.length - 1]! } : null;
  const objective =
    typeof input.scope.objective === "string" && input.scope.objective.trim()
      ? input.scope.objective.trim()
      : activeRow
        ? activeRow.text
        : input.scope.planPath
          ? `Execute ${input.scope.planPath}`
          : null;
  const intentSource = (value: IntentSource | undefined): IntentSource =>
    value === "user" || value === "host" ? value : "model";
  const intentItems = (
    items:
      | readonly { id?: string; text: string; source?: IntentSource }[]
      | undefined,
    prefix: string,
  ): ProjectionIntentItem[] =>
    (items ?? [])
      .map((item, index) => ({
        id: String(item.id ?? `${prefix}${index + 1}`).slice(0, 80),
        text: String(item.text ?? "").trim().slice(0, 200),
        source: intentSource(item.source),
      }))
      .filter((item) => item.text.length > 0)
      .slice(0, 20);
  const steering = [
    ...new Set(
      (input.intent?.steering ?? [])
        .map((item) => String(item ?? "").trim().slice(0, 200))
        .filter(Boolean),
    ),
  ].slice(-5);
  const intent: ProjectionIntent = {
    requestedOutcome:
      typeof input.intent?.requestedOutcome === "string" &&
      input.intent.requestedOutcome.trim()
        ? input.intent.requestedOutcome.trim().slice(0, 200)
        : null,
    constraints: intentItems(input.intent?.constraints, "constraint-"),
    acceptanceCriteria: intentItems(input.intent?.acceptanceCriteria, "criterion-"),
    currentMilestone:
      typeof input.intent?.currentMilestone === "string" &&
      input.intent.currentMilestone.trim()
        ? input.intent.currentMilestone.trim().slice(0, 200)
        : activeRow
          ? activeRow.text.slice(0, 200)
          : null,
    steering,
  };
  return {
    objective,
    activeRow,
    unresolvedCriteria: unresolved,
    latestObservedChange: latestChange,
    pendingDecisions,
    intent,
    limits: { ...(input.limits ?? {}) },
    scope: {
      sessionRef: input.session.sessionRef,
      branchId: input.session.branchId,
      generation: input.session.generation,
      mode: input.session.mode,
      workspace: input.scope.workspace,
      planPath: input.scope.planPath,
      planId: input.scope.planId ?? null,
      admittedRowRef: admittedRef,
      requestScopeId: input.scope.requestScopeId ?? null,
      unplanned: input.scope.unplanned === true,
    },
    child,
    openRowRefs: openRows.map((row) => row.ref),
  };
}

export type EventBindingResult =
  | {
      bound: true;
      reason: "admitted-row" | "unplanned-request-scope";
      rowRef: string | null;
      attemptId: string | null;
      generation: number;
    }
  | {
      bound: false;
      reason:
        | "stale-generation"
        | "scope-mismatch"
        | "unadmitted-row"
        | "missing-request-scope";
      rowRef: string | null;
    };

/**
 * Bind an observation to the admitted row/attempt. Anonymous evidence is
 * never merged across a scope switch or a stale runtime generation.
 */
export function bindEventToProjection(
  projection: TaskProjection,
  event: { identity: ExecutionIdentity; generation?: number },
): EventBindingResult {
  const id = event.identity;
  const generation = event.generation ?? id.generation;
  if (
    generation !== undefined &&
    generation !== projection.scope.generation
  ) {
    return { bound: false, reason: "stale-generation", rowRef: id.rowRef ?? null };
  }
  if (id.sessionRef !== projection.scope.sessionRef) {
    return { bound: false, reason: "scope-mismatch", rowRef: id.rowRef ?? null };
  }
  if (id.branchId !== undefined && id.branchId !== projection.scope.branchId) {
    return { bound: false, reason: "scope-mismatch", rowRef: id.rowRef ?? null };
  }
  if (id.workspace !== undefined && id.workspace !== projection.scope.workspace) {
    return { bound: false, reason: "scope-mismatch", rowRef: id.rowRef ?? null };
  }
  if (id.planId !== undefined && projection.scope.planId !== null && id.planId !== projection.scope.planId) {
    return { bound: false, reason: "scope-mismatch", rowRef: id.rowRef ?? null };
  }
  if (projection.scope.unplanned && !projection.scope.requestScopeId) {
    return { bound: false, reason: "missing-request-scope", rowRef: id.rowRef ?? null };
  }
  if (projection.scope.unplanned && projection.scope.requestScopeId) {
    if (id.runId !== undefined && id.runId !== projection.scope.requestScopeId) {
      return { bound: false, reason: "scope-mismatch", rowRef: id.rowRef ?? null };
    }
    return {
      bound: true,
      reason: "unplanned-request-scope",
      rowRef: id.rowRef ?? null,
      attemptId: id.attemptId ?? null,
      generation: generation ?? projection.scope.generation,
    };
  }
  const rowRef = id.rowRef ?? null;
  if (!rowRef || !projection.openRowRefs.includes(rowRef)) {
    return { bound: false, reason: "unadmitted-row", rowRef };
  }
  return {
    bound: true,
    reason: "admitted-row",
    rowRef,
    attemptId: id.attemptId ?? null,
    generation: generation ?? projection.scope.generation,
  };
}

export function projectionFingerprint(projection: TaskProjection): string {
  // Stable identity for display/performance caching; never includes content.
  return JSON.stringify({
    scope: projection.scope,
    active: projection.activeRow?.ref ?? null,
    open: projection.openRowRefs,
    activeText: projection.activeRow?.text ?? null,
    unresolved: projection.unresolvedCriteria.map((item) => [item.kind, item.id]),
    child: projection.child
      ? [projection.child.rowRef, projection.child.attemptId, projection.child.status, projection.child.generation]
      : null,
    decisions: projection.pendingDecisions.map((item) => item.id),
  });
}
