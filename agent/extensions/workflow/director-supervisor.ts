/**
 * Workflow Extension — Director supervisor core.
 *
 * ONE pure, versioned owner for the Director's logical coordination facts:
 * the approved run ledger, at most one admitted operation, at most one pending
 * semantic decision and the current hold. The runtime in `index.ts` executes
 * the returned effects; it never invents a transition of its own.
 *
 * The record is deliberately small. It does not duplicate native Planner,
 * Reviewer, Orchestrator or Builder state: those engines keep their own rows
 * and receipts, and the Director consumes only their validated terminal proof.
 * Live handles, timers and SDK sessions are NOT part of this record.
 */

import {
  validateNativeRunProof,
  type WorkflowReport,
} from "./director-protocol.ts";
import {
  closeDirectorMilestone,
  restoreDirectorRunOutcome,
  type DirectorMilestone,
  type DirectorRun,
} from "./director-run.ts";

export const DIRECTOR_SUPERVISOR_VERSION = 1 as const;
/** Bounded operation identity retained in one record. */
export const DIRECTOR_SUPERVISOR_MAX_DECISIONS = 1;

/** Correlation identity for one executable Director operation. */
export interface DirectorOperationKey {
  runId: string;
  milestoneRef: string;
  role: "planner" | "orchestrator";
  attemptId: string;
  turnToken: string;
  operationId: string;
}

export function sameOperationKey(
  left: DirectorOperationKey | undefined,
  right: DirectorOperationKey | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.runId === right.runId &&
    left.milestoneRef === right.milestoneRef &&
    left.role === right.role &&
    left.attemptId === right.attemptId &&
    left.turnToken === right.turnToken &&
    left.operationId === right.operationId
  );
}

export interface DirectorActiveOperation {
  key: DirectorOperationKey;
  /** How far the admitted effect has actually been observed. */
  stage: "admitted" | "prompted" | "observed";
  admittedAt: number;
  updatedAt: number;
}

export type DirectorDecisionKind =
  | "question"
  | "plan_assessment"
  | "result_assessment"
  | "review_failure"
  | "ambiguous_failure"
  | "human_gate";

export interface DirectorPendingDecision {
  id: string;
  ref: string;
  kind: DirectorDecisionKind;
  attemptId?: string;
  turnToken?: string;
  createdAt: number;
  delivery: {
    attempts: number;
    state: "pending" | "sent" | "exhausted" | "consumed";
  };
}

/**
 * A hold is a reason progression is not running. It never grants authority and
 * never releases mutation custody by itself.
 */
export type DirectorHold =
  | { kind: "operator_pause"; reason: string; ref?: string }
  | { kind: "model_decision"; decisionId: string }
  | { kind: "human_gate"; decisionId: string }
  | {
      kind: "recoverable_failure";
      failureKind: string;
      reason: string;
      ref?: string;
      attemptId?: string;
    }
  | { kind: "operator_blocked"; reason: string; ref?: string }
  | { kind: "interrupted"; reason: string };

/** The one canonical logical record for a Director root. */
export interface DirectorSupervisorRecord {
  version: typeof DIRECTOR_SUPERVISOR_VERSION;
  /** Monotonic transition counter; never a timestamp or attempts length. */
  revision: number;
  run: DirectorRun;
  activeOperation?: DirectorActiveOperation;
  pendingDecision?: DirectorPendingDecision;
  hold?: DirectorHold;
}

export type DirectorDisposition =
  | "active"
  | "succeeded"
  | "incomplete"
  | "aborted";

/** Derived, never stored: the run phase is the only terminal authority. */
export function directorDisposition(
  record: DirectorSupervisorRecord,
): DirectorDisposition {
  if (record.hold?.kind === "interrupted") return "aborted";
  if (record.run.phase === "complete") return "succeeded";
  if (record.run.phase === "incomplete") return "incomplete";
  if (record.run.phase === "interrupted") return "aborted";
  return "active";
}

export interface DirectorSupervisorEffect {
  kind:
    | "persist"
    | "start_operation"
    | "deliver_decision"
    | "wake_operator";
  operationId?: string;
  decisionId?: string;
  reason?: string;
}

export type DirectorSupervisorEvent =
  | { type: "run_replaced"; run: DirectorRun; at: number }
  | {
      type: "operation_admitted";
      key: DirectorOperationKey;
      at: number;
    }
  | {
      type: "operation_advanced";
      operationId: string;
      stage: "prompted" | "observed";
      at: number;
    }
  | { type: "operation_settled"; operationId: string; at: number }
  | {
      type: "decision_recorded";
      decision: Omit<DirectorPendingDecision, "delivery">;
      at: number;
    }
  | { type: "decision_delivered"; decisionId: string; at: number }
  | { type: "decision_exhausted"; decisionId: string; at: number }
  | { type: "decision_consumed"; decisionId: string; at: number }
  | { type: "hold_set"; hold: DirectorHold; at: number }
  | { type: "hold_cleared"; expected: DirectorHold["kind"]; at: number }
  | {
      type: "milestone_closed";
      ref: string;
      status: "accepted" | "skipped";
      report?: WorkflowReport;
      notes?: string;
      at: number;
    };

export type DirectorSupervisorTransition =
  | {
      ok: true;
      record: DirectorSupervisorRecord;
      effects: DirectorSupervisorEffect[];
      /** False for an idempotent duplicate or a semantic no-op. */
      changed: boolean;
    }
  | { ok: false; code: string; reason: string };

function changed(
  record: DirectorSupervisorRecord,
  effects: DirectorSupervisorEffect[] = [{ kind: "persist" }],
): DirectorSupervisorTransition {
  return {
    ok: true,
    record: { ...record, revision: record.revision + 1 },
    effects,
    changed: true,
  };
}

function unchanged(
  record: DirectorSupervisorRecord,
): DirectorSupervisorTransition {
  return { ok: true, record, effects: [], changed: false };
}

function refusal(
  code: string,
  reason: string,
): DirectorSupervisorTransition {
  return { ok: false, code, reason };
}

export function createDirectorSupervisorRecord(
  run: DirectorRun,
): DirectorSupervisorRecord {
  return { version: DIRECTOR_SUPERVISOR_VERSION, revision: 0, run };
}

/**
 * The ONE pure transition. It is total over the event union: every accepted
 * event either produces a validated record plus effects or a typed refusal;
 * there is no implicit "absence of refusal means admitted".
 */
export function reduceDirectorSupervisor(
  record: DirectorSupervisorRecord,
  event: DirectorSupervisorEvent,
): DirectorSupervisorTransition {
  switch (event.type) {
    case "run_replaced": {
      const terminal = (phase: DirectorRun["phase"]): boolean =>
        phase === "complete" || phase === "incomplete" || phase === "interrupted";
      if (terminal(record.run.phase)) {
        // Terminal states are absorbing: history is never replaced in place.
        return refusal(
          "run_terminal",
          `the run is ${record.run.phase}; start a new authorized run instead of replacing it`,
        );
      }
      if (record.activeOperation) {
        return refusal(
          "operation_active",
          "an active operation owns this run; it must settle before replacement",
        );
      }
      if (record.pendingDecision) {
        return refusal(
          "decision_pending",
          "a pending decision must be consumed or cancelled before replacement",
        );
      }
      if (event.run.runId === record.run.runId) {
        if (event.run === record.run) return unchanged(record);
      }
      return changed({ ...record, run: event.run });
    }
    case "operation_admitted": {
      if (record.hold) {
        return refusal(
          "held",
          `progression is held by ${record.hold.kind}`,
        );
      }
      if (record.activeOperation) {
        if (sameOperationKey(record.activeOperation.key, event.key)) {
          return unchanged(record);
        }
        return refusal(
          "operation_active",
          `operation ${record.activeOperation.key.operationId} is still active`,
        );
      }
      if (event.key.runId !== record.run.runId) {
        return refusal("stale_run", "the operation belongs to another run");
      }
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.key.milestoneRef,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.key.milestoneRef} does not exist`,
        );
      }
      if (
        row.currentAttemptId !== undefined &&
        row.currentAttemptId !== event.key.attemptId
      ) {
        return refusal(
          "stale_attempt",
          `milestone ${row.ref} is bound to attempt ${row.currentAttemptId}`,
        );
      }
      if (
        row.currentTurnToken !== undefined &&
        row.currentTurnToken !== event.key.turnToken
      ) {
        return refusal(
          "stale_turn",
          `milestone ${row.ref} is bound to turn ${row.currentTurnToken}`,
        );
      }
      if (row.status === "accepted" || row.status === "skipped") {
        return refusal(
          "milestone_closed",
          `milestone ${row.ref} is already ${row.status}`,
        );
      }
      return changed(
        {
          ...record,
          activeOperation: {
            key: event.key,
            stage: "admitted",
            admittedAt: event.at,
            updatedAt: event.at,
          },
        },
        [{ kind: "start_operation", operationId: event.key.operationId }],
      );
    }
    case "operation_advanced": {
      const operation = record.activeOperation;
      if (!operation || operation.key.operationId !== event.operationId) {
        return refusal("stale_operation", "no matching active operation");
      }
      const rank = { admitted: 0, prompted: 1, observed: 2 } as const;
      if (rank[event.stage] <= rank[operation.stage]) return unchanged(record);
      return changed({
        ...record,
        activeOperation: {
          ...operation,
          stage: event.stage,
          updatedAt: event.at,
        },
      });
    }
    case "operation_settled": {
      const operation = record.activeOperation;
      if (!operation) return unchanged(record);
      if (operation.key.operationId !== event.operationId) {
        return refusal("stale_operation", "no matching active operation");
      }
      const { activeOperation: _operation, ...rest } = record;
      void _operation;
      return changed(rest);
    }
    case "decision_recorded": {
      if (record.activeOperation?.stage === "admitted") {
        return refusal(
          "operation_unobserved",
          "the admitted operation has not been observed yet",
        );
      }
      const existing = record.pendingDecision;
      if (existing) {
        if (existing.id === event.decision.id) return unchanged(record);
        return refusal(
          "decision_pending",
          `decision ${existing.id} is still pending`,
        );
      }
      if (
        record.hold !== undefined &&
        record.hold.kind !== "model_decision" &&
        record.hold.kind !== "human_gate"
      ) {
        return refusal("held", `progression is held by ${record.hold.kind}`);
      }
      if (
        !record.run.rows.some((row) => row.ref === event.decision.ref)
      ) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.decision.ref} does not exist`,
        );
      }
      const decision: DirectorPendingDecision = {
        ...event.decision,
        delivery: { attempts: 0, state: "pending" },
      };
      return changed(
        {
          ...record,
          pendingDecision: decision,
          hold: {
            kind:
              decision.kind === "human_gate"
                ? "human_gate"
                : "model_decision",
            decisionId: decision.id,
          },
        },
        [{ kind: "deliver_decision", decisionId: decision.id }],
      );
    }
    case "decision_delivered": {
      const decision = record.pendingDecision;
      if (!decision || decision.id !== event.decisionId) {
        return refusal("stale_decision", "no matching pending decision");
      }
      if (decision.delivery.state === "sent") return unchanged(record);
      return changed({
        ...record,
        pendingDecision: {
          ...decision,
          delivery: {
            attempts: decision.delivery.attempts + 1,
            state: "sent",
          },
        },
      });
    }
    case "decision_exhausted": {
      const decision = record.pendingDecision;
      if (!decision || decision.id !== event.decisionId) {
        return refusal("stale_decision", "no matching pending decision");
      }
      if (decision.delivery.state === "exhausted") return unchanged(record);
      return changed(
        {
          ...record,
          pendingDecision: {
            ...decision,
            delivery: { ...decision.delivery, state: "exhausted" },
          },
          hold: {
            kind: "recoverable_failure",
            failureKind: "decision_delivery_exhausted",
            reason: `decision ${decision.id} was not acted on after ${decision.delivery.attempts} bounded delivery attempt(s)`,
            ref: decision.ref,
            ...(decision.attemptId === undefined
              ? {}
              : { attemptId: decision.attemptId }),
          },
        },
        [
          { kind: "wake_operator", reason: "decision_delivery_exhausted" },
          { kind: "persist" },
        ],
      );
    }
    case "decision_consumed": {
      const decision = record.pendingDecision;
      if (!decision) return unchanged(record);
      if (decision.id !== event.decisionId) {
        return refusal("stale_decision", "no matching pending decision");
      }
      const { pendingDecision: _decision, ...rest } = record;
      void _decision;
      return changed(
        {
          ...rest,
          ...(rest.hold?.kind === "model_decision" ||
          rest.hold?.kind === "human_gate"
            ? {}
            : rest.hold === undefined
              ? {}
              : { hold: rest.hold }),
        },
      );
    }
    case "hold_set": {
      if (
        record.hold !== undefined &&
        record.hold.kind !== event.hold.kind &&
        record.hold.kind !== "model_decision" &&
        record.hold.kind !== "human_gate"
      ) {
        return refusal(
          "held",
          `progression is already held by ${record.hold.kind}`,
        );
      }
      return changed({ ...record, hold: event.hold });
    }
    case "hold_cleared": {
      if (!record.hold) return unchanged(record);
      if (record.hold.kind !== event.expected) {
        return refusal(
          "hold_mismatch",
          `the current hold is ${record.hold.kind}, not ${event.expected}`,
        );
      }
      if (record.pendingDecision) {
        return refusal(
          "decision_pending",
          "the hold owns a pending decision; consume it first",
        );
      }
      const { hold: _hold, ...rest } = record;
      void _hold;
      return changed(rest);
    }
    case "milestone_closed": {
      if (record.activeOperation) {
        return refusal(
          "operation_active",
          "the operation must settle before the milestone can close",
        );
      }
      if (record.pendingDecision) {
        return refusal(
          "decision_pending",
          "the pending decision must be consumed before the milestone can close",
        );
      }
      if (
        record.hold !== undefined &&
        record.hold.kind !== "operator_pause"
      ) {
        return refusal("held", `progression is held by ${record.hold.kind}`);
      }
      const row = record.run.rows.find(
        (candidate) => candidate.ref === event.ref,
      );
      if (!row) {
        return refusal(
          "unknown_milestone",
          `milestone ${event.ref} does not exist`,
        );
      }
      const closed = closeDirectorMilestone(record.run, event.ref, {
        status: event.status,
        ...(event.report === undefined ? {} : { report: event.report }),
        ...(event.notes === undefined ? {} : { notes: event.notes }),
        now: event.at,
      });
      return changed({ ...record, run: closed });
    }
    default: {
      const exhaustive: never = event;
      return refusal("unknown_event", String(exhaustive));
    }
  }
}

export type DirectorSupervisorRestoreOutcome =
  | { kind: "none" }
  | { kind: "restored"; record: DirectorSupervisorRecord; legacy: boolean }
  | { kind: "unreadable"; reason: string; version?: number };

/**
 * Fail-closed decoder for the persisted supervisor record. A malformed
 * optional sub-record is dropped; a malformed run is unreadable (the caller
 * preserves the persisted bytes and refuses to start over them).
 */
export function restoreDirectorSupervisor(
  raw: unknown,
): DirectorSupervisorRestoreOutcome {
  if (raw === undefined || raw === null) return { kind: "none" };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "unreadable", reason: "supervisor record is not an object" };
  }
  const value = raw as Record<string, unknown>;
  const version =
    typeof value.version === "number" ? value.version : undefined;
  if (version !== DIRECTOR_SUPERVISOR_VERSION) {
    return {
      kind: "unreadable",
      reason: `unsupported supervisor version ${String(value.version)}`,
      ...(version === undefined ? {} : { version }),
    };
  }
  const revision =
    typeof value.revision === "number" &&
    Number.isInteger(value.revision) &&
    value.revision >= 0
      ? value.revision
      : undefined;
  if (revision === undefined) {
    return { kind: "unreadable", reason: "invalid supervisor revision" };
  }
  const restoredRun = restoreDirectorRunOutcome(value.run);
  if (restoredRun.kind !== "restored") {
    return {
      kind: "unreadable",
      reason:
        restoredRun.kind === "unreadable"
          ? restoredRun.reason
          : "supervisor has no run",
      ...(restoredRun.kind === "unreadable" && restoredRun.version !== undefined
        ? { version: restoredRun.version }
        : {}),
    };
  }
  const record: DirectorSupervisorRecord = {
    version: DIRECTOR_SUPERVISOR_VERSION,
    revision,
    run: restoredRun.run,
  };
  const operation = value.activeOperation;
  if (operation && typeof operation === "object" && !Array.isArray(operation)) {
    const candidate = operation as Record<string, unknown>;
    const key = candidate.key as Record<string, unknown> | undefined;
    const stage = candidate.stage;
    const admittedAt = candidate.admittedAt;
    const updatedAt = candidate.updatedAt;
    if (
      key &&
      typeof key.runId === "string" &&
      typeof key.milestoneRef === "string" &&
      (key.role === "planner" || key.role === "orchestrator") &&
      typeof key.attemptId === "string" &&
      typeof key.turnToken === "string" &&
      typeof key.operationId === "string" &&
      (stage === "admitted" || stage === "prompted" || stage === "observed") &&
      typeof admittedAt === "number" &&
      typeof updatedAt === "number"
    ) {
      record.activeOperation = {
        key: {
          runId: key.runId,
          milestoneRef: key.milestoneRef,
          role: key.role,
          attemptId: key.attemptId,
          turnToken: key.turnToken,
          operationId: key.operationId,
        },
        stage,
        admittedAt,
        updatedAt,
      };
    }
  }
  const decision = value.pendingDecision;
  if (decision && typeof decision === "object" && !Array.isArray(decision)) {
    const candidate = decision as Record<string, unknown>;
    const delivery = candidate.delivery as Record<string, unknown> | undefined;
    const kinds: readonly DirectorDecisionKind[] = [
      "question",
      "plan_assessment",
      "result_assessment",
      "review_failure",
      "ambiguous_failure",
      "human_gate",
    ];
    if (
      typeof candidate.id === "string" &&
      typeof candidate.ref === "string" &&
      (kinds as readonly unknown[]).includes(candidate.kind) &&
      typeof candidate.createdAt === "number" &&
      delivery &&
      typeof delivery.attempts === "number" &&
      (delivery.state === "pending" ||
        delivery.state === "sent" ||
        delivery.state === "exhausted" ||
        delivery.state === "consumed")
    ) {
      record.pendingDecision = {
        id: candidate.id,
        ref: candidate.ref,
        kind: candidate.kind as DirectorDecisionKind,
        createdAt: candidate.createdAt,
        ...(typeof candidate.attemptId === "string"
          ? { attemptId: candidate.attemptId }
          : {}),
        ...(typeof candidate.turnToken === "string"
          ? { turnToken: candidate.turnToken }
          : {}),
        delivery: { attempts: delivery.attempts, state: delivery.state },
      };
    }
  }
  const hold = value.hold;
  if (hold && typeof hold === "object" && !Array.isArray(hold)) {
    const candidate = hold as Record<string, unknown>;
    const kind = candidate.kind;
    if (
      kind === "operator_pause" &&
      typeof candidate.reason === "string"
    ) {
      record.hold = {
        kind,
        reason: candidate.reason,
        ...(typeof candidate.ref === "string" ? { ref: candidate.ref } : {}),
      };
    } else if (
      (kind === "model_decision" || kind === "human_gate") &&
      typeof candidate.decisionId === "string"
    ) {
      record.hold = { kind, decisionId: candidate.decisionId };
    } else if (
      kind === "recoverable_failure" &&
      typeof candidate.failureKind === "string" &&
      typeof candidate.reason === "string"
    ) {
      record.hold = {
        kind,
        failureKind: candidate.failureKind,
        reason: candidate.reason,
        ...(typeof candidate.ref === "string" ? { ref: candidate.ref } : {}),
        ...(typeof candidate.attemptId === "string"
          ? { attemptId: candidate.attemptId }
          : {}),
      };
    } else if (
      kind === "operator_blocked" &&
      typeof candidate.reason === "string"
    ) {
      record.hold = {
        kind,
        reason: candidate.reason,
        ...(typeof candidate.ref === "string" ? { ref: candidate.ref } : {}),
      };
    } else if (kind === "interrupted" && typeof candidate.reason === "string") {
      record.hold = { kind, reason: candidate.reason };
    }
  }
  return { kind: "restored", record, legacy: restoredRun.legacy };
}

/**
 * The ONE acceptance gate for a Director milestone.
 *
 * It requires exact host-observed native proof bound to the current
 * attempt/turn/run. A self-attested subset, a legacy report without a receipt
 * or a foreign run never authorizes success.
 */
export function directorAcceptanceGate(input: {
  row: DirectorMilestone;
  report: WorkflowReport;
  /** Live child key, when a child handle is still bound. */
  liveChildKey?: string | number;
}): { ok: true } | { ok: false; code: string; reason: string } {
  const { row, report } = input;
  if (report.kind !== "run_end") {
    return { ok: false, code: "not_ready", reason: "the report is not a run_end" };
  }
  if (report.role !== "orchestrator") {
    return {
      ok: false,
      code: "not_ready",
      reason: `the recorded settlement is a ${report.role} report`,
    };
  }
  if (report.milestoneRef !== row.ref) {
    return {
      ok: false,
      code: "not_ready",
      reason: `the report does not name milestone ${row.ref}`,
    };
  }
  if (
    report.attemptId === undefined ||
    report.attemptId !== row.currentAttemptId ||
    report.turnToken === undefined ||
    report.turnToken !== row.currentTurnToken
  ) {
    return {
      ok: false,
      code: "not_ready",
      reason: `the report is not bound to the current attempt/turn for milestone ${row.ref}`,
    };
  }
  if (
    input.liveChildKey !== undefined &&
    report.childKey !== input.liveChildKey
  ) {
    return {
      ok: false,
      code: "not_ready",
      reason: `the report belongs to child ${report.childKey}, not the bound child ${input.liveChildKey}`,
    };
  }
  const receipt = row.nativeReceipt;
  if (receipt === undefined) {
    return {
      ok: false,
      code: "native_proof_missing",
      reason: `milestone ${row.ref} has no host-observed native receipt; a legacy report is history and cannot be accepted`,
    };
  }
  if (
    receipt.attemptId !== row.currentAttemptId ||
    receipt.turnToken !== row.currentTurnToken ||
    (row.nativeOrchestratorRunId !== undefined &&
      row.nativeOrchestratorRunId !== receipt.nativeRunId)
  ) {
    return {
      ok: false,
      code: "not_ready",
      reason: `the native receipt for milestone ${row.ref} is not bound to the current attempt/turn/run`,
    };
  }
  const exact = validateNativeRunProof({
    proof: report.nativeProof,
    expectedRunId: receipt.nativeRunId,
    observed: {
      nativeRunId: receipt.nativeRunId,
      rows: receipt.rows,
      allAccepted: receipt.allAccepted,
    },
    ...(report.rows === undefined ? {} : { reportRows: report.rows }),
  });
  if (!exact.ok) {
    return {
      ok: false,
      code: "not_ready",
      reason: `the terminal proof for milestone ${row.ref} is not exact (${exact.reason})`,
    };
  }
  const rows = report.rows ?? [];
  if (rows.length === 0 || rows.some((entry) => entry.status !== "accepted")) {
    return {
      ok: false,
      code: "not_ready",
      reason:
        "the nested run is not fully accepted: a disposed/open row cannot settle this milestone as complete",
    };
  }
  return { ok: true };
}

/**
 * The ONE custody gate before a milestone may close or a successor may start.
 * A failed drain is `unconfirmed`, never success; an identity change while
 * awaiting means the release belonged to an older owner.
 */
export function directorCustodyReleaseGate(input: {
  drained: boolean;
  text: string;
  before: { runId: string; attemptId?: string; turnToken?: string };
  after?: { runId: string; attemptId?: string; turnToken?: string };
}):
  | { ok: true }
  | { ok: false; code: "custody_release_unconfirmed" | "state_changed"; reason: string } {
  if (!input.drained) {
    return {
      ok: false,
      code: "custody_release_unconfirmed",
      reason: input.text,
    };
  }
  if (input.after === undefined) {
    return {
      ok: false,
      code: "state_changed",
      reason: "the Director run disappeared while custody was releasing",
    };
  }
  if (
    input.after.runId !== input.before.runId ||
    input.after.attemptId !== input.before.attemptId ||
    input.after.turnToken !== input.before.turnToken
  ) {
    return {
      ok: false,
      code: "state_changed",
      reason: "the Director run changed while custody was releasing",
    };
  }
  return { ok: true };
}
