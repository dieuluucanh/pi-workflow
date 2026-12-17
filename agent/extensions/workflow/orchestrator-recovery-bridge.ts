/**
 * Workflow Extension — Orchestrator child→parent recovery bridge.
 *
 * Pure adaptation between the child controller/report and the parent's
 * recovery/decision vocabulary. The child reports facts and may propose a
 * question; the parent owns the single user interaction, disposition and
 * acceptance. This module never writes into a child-owned worktree, never
 * launches a child and never accepts a row.
 */
import { createHash } from "node:crypto";
import { sanitizeRecoveryText } from "./recovery-state.ts";
import type { RecoveryIncident } from "./recovery-policy.ts";
import type { DecisionRequest } from "./decision-runtime.ts";
import {
  createDecisionRuntime,
  type DecisionRuntime,
} from "./decision-runtime.ts";

export interface ChildRecoveryIdentity {
  runId: string;
  rowRef: string;
  attemptId: string;
  generation: number;
}

export interface ChildFailureReference {
  id: string;
  source: "event" | "report" | "state";
  rowRef: string;
  attemptId: string;
  generation: number;
  failureClass: string;
  assertion: string;
  stage: string;
  expectedOutcome: string;
  inputRevision: string;
  firstMissingEvent: string;
}

export interface ChildUnresolvedDecision {
  id: string;
  rowRef: string;
  attemptId: string;
  summary: string;
  missingFields: string[];
  owner: "parent";
  childUiAllowed: false;
}

export interface ChildReportLike {
  identity?: Partial<ChildRecoveryIdentity>;
  outcome: "settled" | "failed" | "aborted";
  failureKind?: string;
  reason?: string;
  summary?: string;
  failureRefs?: readonly Partial<ChildFailureReference>[];
  unresolvedDecisions?: readonly Partial<ChildUnresolvedDecision>[];
  openItems?: readonly string[];
}

export interface ChildEventLike {
  identity: ChildRecoveryIdentity;
  failureClass: string;
  assertion?: string;
  stage?: string;
  expectedOutcome?: string;
  inputRevision?: string;
  firstMissingEvent?: string;
}

function digest(parts: string[]): string {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
}

function failureKey(ref: Pick<ChildFailureReference, "rowRef" | "attemptId" | "failureClass" | "assertion" | "stage" | "expectedOutcome">): string {
  return digest([
    ref.rowRef,
    ref.attemptId,
    ref.failureClass.toLowerCase(),
    ref.assertion.toLowerCase().replace(/\s+/g, " "),
    ref.stage.toLowerCase(),
    ref.expectedOutcome.toLowerCase(),
  ]);
}

/**
 * Deduplicate child events and the report into typed failure references.
 * The same symptom observed as an event and then repeated in the report is
 * recorded once.
 */
export function adaptChildReportToParent(input: {
  events?: readonly ChildEventLike[];
  report?: ChildReportLike | null;
}): {
  failureRefs: ChildFailureReference[];
  unresolvedDecisions: ChildUnresolvedDecision[];
  deduped: number;
} {
  const refs = new Map<string, ChildFailureReference>();
  let deduped = 0;
  const add = (ref: ChildFailureReference) => {
    const key = failureKey(ref);
    if (refs.has(key)) {
      deduped += 1;
      return;
    }
    refs.set(key, ref);
  };
  for (const event of input.events ?? []) {
    const base: ChildFailureReference = {
      id: "",
      source: "event",
      rowRef: event.identity.rowRef,
      attemptId: event.identity.attemptId,
      generation: event.identity.generation,
      failureClass: sanitizeRecoveryText(event.failureClass, 80),
      assertion: sanitizeRecoveryText(event.assertion ?? "", 180),
      stage: sanitizeRecoveryText(event.stage ?? "", 100),
      expectedOutcome: sanitizeRecoveryText(event.expectedOutcome ?? "success", 120),
      inputRevision: sanitizeRecoveryText(event.inputRevision ?? "unknown", 100),
      firstMissingEvent: sanitizeRecoveryText(event.firstMissingEvent ?? "", 160),
    };
    base.id = `fail-${failureKey(base)}`;
    add(base);
  }
  const report = input.report;
  if (report) {
    const identity = report.identity ?? {};
    for (const provided of report.failureRefs ?? []) {
      const base: ChildFailureReference = {
        id: "",
        source: "report",
        rowRef: String(provided.rowRef ?? identity.rowRef ?? ""),
        attemptId: String(provided.attemptId ?? identity.attemptId ?? ""),
        generation: Number(provided.generation ?? identity.generation ?? 0),
        failureClass: sanitizeRecoveryText(provided.failureClass ?? report.failureKind ?? "failed", 80),
        assertion: sanitizeRecoveryText(provided.assertion ?? "", 180),
        stage: sanitizeRecoveryText(provided.stage ?? "", 100),
        expectedOutcome: sanitizeRecoveryText(provided.expectedOutcome ?? "success", 120),
        inputRevision: sanitizeRecoveryText(provided.inputRevision ?? "unknown", 100),
        firstMissingEvent: sanitizeRecoveryText(provided.firstMissingEvent ?? "", 160),
      };
      base.id = `fail-${failureKey(base)}`;
      add(base);
    }
    if (
      (report.outcome === "failed" || report.outcome === "aborted") &&
      (report.failureRefs?.length ?? 0) === 0
    ) {
      const base: ChildFailureReference = {
        id: "",
        source: "report",
        rowRef: String(identity.rowRef ?? ""),
        attemptId: String(identity.attemptId ?? ""),
        generation: Number(identity.generation ?? 0),
        failureClass: sanitizeRecoveryText(report.failureKind ?? report.outcome, 80),
        assertion: sanitizeRecoveryText(report.summary ?? report.reason ?? "", 180),
        stage: "child-report",
        expectedOutcome: "child completion",
        inputRevision: "attempt-current",
        firstMissingEvent: "child-report",
      };
      base.id = `fail-${failureKey(base)}`;
      add(base);
    }
  }
  const unresolved = new Map<string, ChildUnresolvedDecision>();
  const reportIdentity = report?.identity ?? {};
  for (const provided of report?.unresolvedDecisions ?? []) {
    const id = sanitizeRecoveryText(provided.id ?? `child-${reportIdentity.attemptId ?? "unknown"}`, 64);
    if (unresolved.has(id)) {
      deduped += 1;
      continue;
    }
    unresolved.set(id, {
      id,
      rowRef: String(provided.rowRef ?? reportIdentity.rowRef ?? ""),
      attemptId: String(provided.attemptId ?? reportIdentity.attemptId ?? ""),
      summary: sanitizeRecoveryText(provided.summary ?? "child requires parent decision", 240),
      missingFields: (provided.missingFields ?? []).slice(0, 12).map((f) => sanitizeRecoveryText(f, 60)),
      owner: "parent",
      childUiAllowed: false,
    });
  }
  const openItems = report?.openItems ?? [];
  if (
    (report?.outcome === "settled" || report?.outcome === "failed") &&
    openItems.length > 0 &&
    (report?.unresolvedDecisions?.length ?? 0) === 0
  ) {
    const id = sanitizeRecoveryText(`child-open-${reportIdentity.attemptId ?? "unknown"}`, 64);
    unresolved.set(id, {
      id,
      rowRef: String(reportIdentity.rowRef ?? ""),
      attemptId: String(reportIdentity.attemptId ?? ""),
      summary: `child left open work: ${openItems.slice(0, 4).map((item) => sanitizeRecoveryText(item, 80)).join("; ")}`,
      missingFields: ["parent-disposition"],
      owner: "parent",
      childUiAllowed: false,
    });
  }
  return {
    failureRefs: [...refs.values()],
    unresolvedDecisions: [...unresolved.values()],
    deduped,
  };
}

export const CHILD_RECOVERY_ENTRY_TYPE = "workflow-child-recovery";

/**
 * Bounded, display-only parent entry for a recorded child report. Returns null
 * when there is nothing to carry, so a clean report appends nothing.
 */
export function boundedChildRecoveryEntry(input: {
  rowRef: string;
  attemptId: string;
  report: ChildReportLike;
  at?: number;
}): { type: typeof CHILD_RECOVERY_ENTRY_TYPE; data: Record<string, unknown> } | null {
  const bridged = adaptChildReportToParent({ report: input.report });
  if (
    bridged.failureRefs.length === 0 &&
    bridged.unresolvedDecisions.length === 0
  ) {
    return null;
  }
  return {
    type: CHILD_RECOVERY_ENTRY_TYPE,
    data: {
      rowRef: sanitizeRecoveryText(input.rowRef, 120),
      attemptId: sanitizeRecoveryText(input.attemptId, 120),
      failureRefs: bridged.failureRefs.slice(0, 8).map((item) => ({
        id: item.id,
        source: item.source,
        failureClass: item.failureClass,
        stage: item.stage,
        assertion: item.assertion.slice(0, 180),
      })),
      unresolvedDecisions: bridged.unresolvedDecisions
        .slice(0, 4)
        .map((item) => ({
          id: item.id,
          summary: item.summary,
          missingFields: item.missingFields,
        })),
      deduped: bridged.deduped,
      at: input.at ?? Date.now(),
    },
  };
}

export interface ParentQuestionState {
  runtime: DecisionRuntime;
  opened: number;
  deduped: number;
  childUiForbidden: true;
  requests: DecisionRequest[];
}

/**
 * Open at most one parent-owned question per scope from child unresolved
 * decisions. A competing child UI is never allowed.
 */
export function openParentOwnedQuestions(
  unresolved: readonly ChildUnresolvedDecision[],
  options: {
    runtime?: DecisionRuntime;
    scopePrefix?: string;
    verifiedFacts?: readonly string[];
    recommendationReason?: string;
  } = {},
): ParentQuestionState {
  const runtime = options.runtime ?? createDecisionRuntime();
  const requests: DecisionRequest[] = [];
  let opened = 0;
  let deduped = 0;
  for (const item of unresolved) {
    const id = sanitizeRecoveryText(item.id, 60);
    const scopeDigest = `child:${sanitizeRecoveryText(options.scopePrefix ?? item.rowRef, 40)}:${id}`;
    const request = {
      id,
      scopeDigest,
      affectedWork: `row ${item.rowRef} attempt ${item.attemptId}`,
      verifiedFacts: (options.verifiedFacts ?? ["child reported the unresolved decision"]).slice(0, 12),
      outstandingFields: item.missingFields.map((name) => ({
        name: /^[A-Za-z][A-Za-z0-9_.-]{0,39}$/.test(name) ? name : `field-${digest([name])}`,
        label: sanitizeRecoveryText(name, 80),
        required: true,
        secret: false,
      })),
      allowedActions: ["review", "edit", "approve", "local-only", "defer", "decline"],
      recommendation: {
        action: "review",
        reason: options.recommendationReason ?? "parent review is required before any follow-up",
      },
      effectOfApproval: "parent dispositions the child's unresolved decision; acceptance remains separate",
      denialPath: "row stays unaccepted and the child remains paused or released",
      expiry: { kind: "until-material-change", at: null },
      material: {},
    } satisfies DecisionRequest;
    requests.push(request);
    const result = runtime.open(request);
    if (result.ok && !result.deduped) opened += 1;
    else if (result.ok && result.deduped) deduped += 1;
  }
  return { runtime, opened, deduped, childUiForbidden: true, requests };
}

/** Carry incident history (never proof) to a fresh or warm attempt. */
export function carryIncidentHistory(
  incidents: readonly RecoveryIncident[],
  next: { rowRef: string; attemptId: string },
): {
  history: Array<{
    incidentId: string;
    rowRef: string;
    symptom: string;
    failureClass: string;
    observations: number;
    nonDiscriminatingAttempts: number;
    status: "open" | "resolved";
  }>;
  proofTransferred: false;
} {
  return {
    history: incidents.slice(-8).map((incident) => ({
      incidentId: incident.id,
      rowRef: next.rowRef,
      symptom: sanitizeRecoveryText(incident.assertion || incident.failureClass, 160),
      failureClass: sanitizeRecoveryText(incident.failureClass, 80),
      observations: incident.observations.length,
      nonDiscriminatingAttempts: incident.nonDiscriminatingAttempts,
      status: incident.status,
    })),
    proofTransferred: false,
  };
}

export interface ChildPacketIdentity {
  runId: string;
  rowRef: string;
  attemptId: string;
  generation: number;
  packetKey: string;
  contractKey: string;
  planHash: string;
  model: string;
  tools: string;
  workspace: string;
}

export interface PreviousChildAttempt {
  attemptId: string;
  packetKey: string;
  contractKey: string;
  planHash: string;
  model: string;
  tools: string;
  workspace: string;
  status: "reported" | "running" | "paused" | "aborted" | "failed" | "timed-out" | "report-lost";
  reportReceived: boolean;
  retriesUsed: number;
  timeoutOccurred?: boolean;
  backoffActive?: boolean;
  retentionExpired?: boolean;
  lastCallbackAttemptId?: string;
}

export type ChildRecoveryRoute =
  | "warm-repair"
  | "fresh-retry"
  | "operator-decision"
  | "wait"
  | "duplicate-suppressed";

export interface ChildRecoveryRouteDecision {
  route: ChildRecoveryRoute;
  reason: string;
  requiresFreshAdmission: boolean;
  packetKey: string;
  carryHistory: boolean;
  transferProof: false;
  parentMayMutateWorktree: boolean;
  acceptanceAttemptId: string;
  acceptanceScope: "current-attempt-only";
}

export function chooseChildRecoveryRoute(input: {
  current: ChildPacketIdentity;
  previous?: PreviousChildAttempt | null;
  incidentHistory?: readonly RecoveryIncident[];
  custody: "parent" | "child" | "released";
  parentBusy?: boolean;
  retryCap?: number;
}): ChildRecoveryRouteDecision {
  const { current, previous } = input;
  const cap = Math.max(0, Math.trunc(input.retryCap ?? 3));
  const base = {
    packetKey: current.packetKey,
    transferProof: false as const,
    acceptanceAttemptId: current.attemptId,
    acceptanceScope: "current-attempt-only" as const,
  };
  const custodyParentMayMutate = input.custody !== "child";
  if (previous?.lastCallbackAttemptId && previous.lastCallbackAttemptId !== current.attemptId) {
    return {
      ...base,
      route: "duplicate-suppressed",
      reason: "late-callback-from-obsolete-attempt",
      requiresFreshAdmission: false,
      carryHistory: false,
      parentMayMutateWorktree: custodyParentMayMutate,
    };
  }
  if (previous?.backoffActive) {
    return {
      ...base,
      route: "wait",
      reason: "provider-backoff-active",
      requiresFreshAdmission: false,
      carryHistory: false,
      parentMayMutateWorktree: custodyParentMayMutate,
    };
  }
  if (input.parentBusy && input.custody === "child") {
    return {
      ...base,
      route: "wait",
      reason: "parent-busy-child-owns-custody",
      requiresFreshAdmission: false,
      carryHistory: false,
      parentMayMutateWorktree: false,
    };
  }
  if (input.custody === "child" && (!previous || previous.status === "running")) {
    return {
      ...base,
      route: "duplicate-suppressed",
      reason: "child-still-owns-custody",
      requiresFreshAdmission: false,
      carryHistory: false,
      parentMayMutateWorktree: false,
    };
  }
  if (previous?.status === "report-lost" || (previous && previous.status === "reported" && !previous.reportReceived)) {
    return {
      ...base,
      route: "operator-decision",
      reason: "report-lost",
      requiresFreshAdmission: true,
      carryHistory: true,
      parentMayMutateWorktree: custodyParentMayMutate,
    };
  }
  if ((previous?.retriesUsed ?? 0) >= cap || previous?.timeoutOccurred) {
    return {
      ...base,
      route: "operator-decision",
      reason: previous?.timeoutOccurred ? "timeout-or-retry-cap" : "retry-cap",
      requiresFreshAdmission: true,
      carryHistory: true,
      parentMayMutateWorktree: custodyParentMayMutate,
    };
  }
  if (previous && previous.status === "reported" && previous.reportReceived && !previous.retentionExpired) {
    const packetMatches =
      previous.packetKey === current.packetKey &&
      previous.contractKey === current.contractKey &&
      previous.planHash === current.planHash &&
      previous.model === current.model &&
      previous.tools === current.tools &&
      previous.workspace === current.workspace;
    if (packetMatches) {
      return {
        ...base,
        route: "warm-repair",
        reason: "eligible-warm-packet-identity",
        requiresFreshAdmission: false,
        carryHistory: true,
        parentMayMutateWorktree: custodyParentMayMutate,
      };
    }
    return {
      ...base,
      route: "fresh-retry",
      reason: "packet-changed-warm-ineligible",
      requiresFreshAdmission: true,
      carryHistory: true,
      parentMayMutateWorktree: custodyParentMayMutate,
    };
  }
  return {
    ...base,
    route: "fresh-retry",
    reason: previous ? `previous-${previous.status}` : "no-warm-child",
    requiresFreshAdmission: true,
    carryHistory: (input.incidentHistory?.length ?? 0) > 0,
    parentMayMutateWorktree: custodyParentMayMutate,
  };
}

/** Child-owned worktrees refuse parent mutation until custody is released. */
export function parentMayMutateWorktree(custody: "parent" | "child" | "released"): boolean {
  return custody !== "child";
}

/** Deduplicate pane/status notifications by stable payload. */
export function createCoalescedNotifier(options: { maxEntries?: number } = {}) {
  const maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? 64));
  const seen = new Map<string, true>();
  let suppressed = 0;
  return {
    shouldNotify(key: string): boolean {
      if (seen.has(key)) {
        suppressed += 1;
        return false;
      }
      seen.set(key, true);
      while (seen.size > maxEntries) {
        const oldest = seen.keys().next().value;
        if (oldest === undefined) break;
        seen.delete(oldest);
      }
      return true;
    },
    suppressed: () => suppressed,
    reset() {
      seen.clear();
      suppressed = 0;
    },
  };
}

/** Status answer is informational only and never resolves a pending decision. */
export function renderParentDecisionStatus(input: {
  waitingForHuman?: string | null;
  waitingForProvider?: string | null;
  activeDiagnosis?: string | null;
  failedVerification?: string | null;
  lastVerifiedResult?: string | null;
  resumePath?: string | null;
}): string {
  const lines = ["Workflow status (informational only; this is not consent):"];
  if (input.waitingForHuman) lines.push(`Waiting for human: ${sanitizeRecoveryText(input.waitingForHuman, 200)}`);
  if (input.waitingForProvider) lines.push(`Waiting for provider: ${sanitizeRecoveryText(input.waitingForProvider, 200)}`);
  if (input.activeDiagnosis) lines.push(`Active diagnosis: ${sanitizeRecoveryText(input.activeDiagnosis, 200)}`);
  if (input.failedVerification) lines.push(`Failed verification: ${sanitizeRecoveryText(input.failedVerification, 200)}`);
  if (input.lastVerifiedResult) lines.push(`Last verified result: ${sanitizeRecoveryText(input.lastVerifiedResult, 200)}`);
  if (input.resumePath) lines.push(`Resume path: ${sanitizeRecoveryText(input.resumePath, 200)}`);
  return lines.join("\n");
}
