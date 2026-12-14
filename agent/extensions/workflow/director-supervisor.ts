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
  directorCommandTransition,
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
  /** Exact legal responses for this decision; a response outside it is refused. */
  responses?: string[];
  /** Identity of the evidence/artifact revision the decision was minted for. */
  evidenceRevision?: string;
  delivery: {
    attempts: number;
    state: "pending" | "sent" | "exhausted" | "consumed";
    /** Durable identity of the last delivery attempt (idempotent retries). */
    lastAttemptId?: string;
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
  | "interrupted"
  | "aborted";

/**
 * Derived, never stored. A recoverable interruption is NOT an abort: the run
 * keeps its authority and can be resumed; only an explicit abort is final.
 */
export function directorDisposition(
  record: DirectorSupervisorRecord,
): DirectorDisposition {
  if (record.run.phase === "complete") return "succeeded";
  if (record.run.phase === "incomplete") return "incomplete";
  if (record.run.phase === "interrupted") return "interrupted";
  if (record.hold?.kind === "interrupted") return "interrupted";
  return "active";
}

/** Terminal run phases are absorbing: no event may mutate them in place. */
function terminalPhase(phase: DirectorRun["phase"]): boolean {
  return phase === "complete" || phase === "incomplete" || phase === "interrupted";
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
      decision: Omit<DirectorPendingDecision, "delivery" | "responses"> & {
        responses?: string[];
      };
      at: number;
    }
  | {
      type: "decision_delivered";
      decisionId: string;
      /** Durable identity of this delivery attempt (not a timestamp). */
      attemptId: string;
      at: number;
    }
  | { type: "decision_exhausted"; decisionId: string; at: number }
  | {
      type: "decision_consumed";
      decisionId: string;
      /** Actor that produced the committed response. */
      actor: "model" | "operator";
      /** The exact response; refused when it is not one of the recorded ones. */
      response?: string;
      at: number;
    }
  | {
      type: "decision_rearmed";
      decisionId: string;
      /** Only an explicit operator recovery may reset spent deliveries. */
      authorizedBy: "operator";
      reason: string;
      at: number;
    }
  | { type: "hold_set"; hold: DirectorHold; at: number }
  | { type: "hold_cleared"; expected: DirectorHold["kind"]; at: number }
  | {
      type: "run_aborted";
      reason: string;
      at: number;
    }
  | {
      type: "run_finalized";
      /** Derived from the ledger; a skipped milestone can never be complete. */
      outcome: "complete" | "incomplete";
      at: number;
    }
  | {
      type: "milestone_closed";
      ref: string;
      status: "accepted" | "skipped";
      report?: WorkflowReport;
      notes?: string;
      /**
       * Host-observed closure facts. They are inputs from the runtime gates
       * (`directorAcceptanceGate`, `directorCustodyReleaseGate`), never a
       * caller's opinion: the reducer re-checks the ledger it owns.
       */
      custody: {
        drained: boolean;
        /** Owner that was verified released; must match run/ref/attempt. */
        verifiedOwner?: string;
      };
      /** The semantic decision that authorized this closure, when required. */
      decisionId?: string;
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

/**
 * Every accepted mutation is persisted FIRST. The `persist` effect is
 * structural, not a convention: a changed transition always begins with it,
 * so no runnable effect can precede the durable commit.
 */
function changed(
  record: DirectorSupervisorRecord,
  effects: Array<Omit<DirectorSupervisorEffect, "kind"> & { kind: DirectorSupervisorEffect["kind"] }> = [],
): DirectorSupervisorTransition {
  return {
    ok: true,
    record: { ...record, revision: record.revision + 1 },
    effects: [{ kind: "persist" }, ...effects],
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
  // Terminal success, incomplete and abort are absorbing for EVERY mutating
  // event. History is never rewritten in place; a new run is a new record.
  if (terminalPhase(record.run.phase)) {
    return refusal(
      "run_terminal",
      `the run is ${record.run.phase}; no mutation is admitted on a terminal run`,
    );
  }
  switch (event.type) {
    case "run_replaced": {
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
        return refusal(
          "same_run",
          "the same run is already bound; use a typed transition, not a snapshot replacement",
        );
      }
      // A different roadmap/run is a fresh authorization, never a silent
      // replacement of work that already has evidence or progress.
      const hasProgress = record.run.rows.some(
        (row) =>
          row.status === "accepted" ||
          row.status === "skipped" ||
          (row.attempts?.length ?? 0) > 0,
      );
      if (hasProgress) {
        return refusal(
          "run_has_progress",
          "the bound run has attempts or closed rows; start a fresh authorized run instead",
        );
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
          // The record owns the operation identity: the embedded ledger is
          // stamped from the exact admitted key, never by a second writer.
          run: {
            ...record.run,
            rows: record.run.rows.map((candidate) =>
              candidate.ref === row.ref
                ? {
                    ...candidate,
                    currentAttemptId: event.key.attemptId,
                    currentTurnToken: event.key.turnToken,
                    waitingFor: undefined,
                  }
                : candidate,
            ),
            updatedAt: event.at,
          },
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
      const responses = event.decision.responses ?? [];
      if (
        responses.length > 20 ||
        responses.some(
          (response) => typeof response !== "string" || response.length === 0,
        ) ||
        new Set(responses).size !== responses.length
      ) {
        return refusal(
          "invalid_responses",
          "the legal responses must be distinct, nonempty and bounded",
        );
      }
      const decision: DirectorPendingDecision = {
        ...event.decision,
        responses,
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
      if (decision.delivery.state === "exhausted") {
        return refusal(
          "delivery_exhausted",
          `decision ${decision.id} exhausted its bounded deliveries; an explicit rearm is required`,
        );
      }
      if (decision.delivery.lastAttemptId === event.attemptId) {
        return unchanged(record);
      }
      return changed({
        ...record,
        pendingDecision: {
          ...decision,
          delivery: {
            attempts: decision.delivery.attempts + 1,
            state: "sent",
            lastAttemptId: event.attemptId,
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
        [{ kind: "wake_operator", reason: "decision_delivery_exhausted" }],
      );
    }
    case "decision_consumed": {
      const decision = record.pendingDecision;
      if (!decision) return unchanged(record);
      if (decision.id !== event.decisionId) {
        return refusal("stale_decision", "no matching pending decision");
      }
      if (decision.kind === "human_gate" && event.actor !== "operator") {
        return refusal(
          "actor_not_authorized",
          "a human gate is answered by the operator, not the model",
        );
      }
      if (decision.delivery.state === "consumed") return unchanged(record);
      const recordedResponses = decision.responses ?? [];
      if (
        event.response !== undefined &&
        !recordedResponses.includes(event.response)
      ) {
        return refusal(
          "invalid_response",
          `response ${event.response} is not one of the recorded responses for decision ${decision.id}`,
        );
      }
      if (
        recordedResponses.length > 0 &&
        event.response === undefined &&
        event.actor === "model"
      ) {
        return refusal(
          "response_required",
          `decision ${decision.id} requires one of: ${recordedResponses.join(", ")}`,
        );
      }
      const { pendingDecision: _decision, ...rest } = record;
      void _decision;
      // Only the hold OWNED by this exact decision is cleared. An independent
      // operator/scope hold survives, and a mismatched hold is never cleared.
      const ownedHold =
        rest.hold?.kind === "model_decision" ||
        rest.hold?.kind === "human_gate"
          ? rest.hold.decisionId === decision.id
          : false;
      const { hold: _hold, ...withoutHold } = rest;
      void _hold;
      return changed(ownedHold ? withoutHold : rest);
    }
    case "decision_rearmed": {
      const decision = record.pendingDecision;
      if (!decision || decision.id !== event.decisionId) {
        return refusal("stale_decision", "no matching pending decision");
      }
      if (event.authorizedBy !== "operator" || event.reason.trim().length === 0) {
        return refusal(
          "actor_not_authorized",
          "rearming spent deliveries requires an explicit operator reason",
        );
      }
      if (decision.delivery.state !== "exhausted") {
        return refusal(
          "not_exhausted",
          "only an exhausted decision can be rearmed",
        );
      }
      return changed({
        ...record,
        pendingDecision: {
          ...decision,
          delivery: {
            attempts: decision.delivery.attempts,
            state: "pending",
          },
        },
        hold: {
          kind:
            decision.kind === "human_gate" ? "human_gate" : "model_decision",
          decisionId: decision.id,
        },
      });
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
    case "run_aborted": {
      // Abort is a terminal transition owned by the same record: open rows
      // become interrupted UNDONE, the operation and decision channel end,
      // and the hold records why. It is not a run replacement.
      const transition = directorCommandTransition(record.run, "abort");
      if (!transition.ok) {
        return refusal("state", transition.reason);
      }
      const { activeOperation: _operation, pendingDecision: _decision, ...rest } =
        record;
      void _operation;
      void _decision;
      return changed({
        ...rest,
        run: transition.value,
        hold: {
          kind: "interrupted",
          reason: event.reason.trim() || "aborted by the operator",
        },
      });
    }
    case "run_finalized": {
      if (record.activeOperation) {
        return refusal(
          "operation_active",
          "the operation must settle before the run can be finalized",
        );
      }
      if (record.pendingDecision) {
        return refusal(
          "decision_pending",
          "the pending decision must be consumed before the run can be finalized",
        );
      }
      const open = record.run.rows.filter(
        (row) => row.status !== "accepted" && row.status !== "skipped",
      );
      if (open.length > 0) {
        return refusal(
          "milestones_open",
          `milestone ${open[0]?.ref ?? "?"} is still unresolved`,
        );
      }
      const derived = record.run.rows.every((row) => row.status === "accepted")
        ? "complete"
        : "incomplete";
      if (event.outcome !== derived) {
        return refusal(
          "outcome_mismatch",
          `the ledger derives ${derived}, not ${event.outcome}`,
        );
      }
      if (record.run.phase === derived) return unchanged(record);
      return changed({
        ...record,
        run: {
          ...record.run,
          phase: derived,
          currentRef: undefined,
          updatedAt: event.at,
        },
      });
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
      if (row.status === "accepted" || row.status === "skipped") {
        return refusal(
          "milestone_closed",
          `milestone ${row.ref} is already ${row.status}; a closed row is never rewritten`,
        );
      }
      // Out-of-order closure: an earlier unresolved milestone is never
      // bypassed by closing a later one.
      const index = record.run.rows.findIndex((candidate) => candidate.ref === row.ref);
      const earlier = record.run.rows
        .slice(0, index)
        .find(
          (candidate) =>
            candidate.status !== "accepted" && candidate.status !== "skipped",
        );
      if (earlier) {
        return refusal(
          "out_of_order",
          `milestone ${earlier.ref} is still unresolved before ${row.ref}`,
        );
      }
      // Verified custody is a fact the runtime gate must supply; a missing or
      // unverified release never closes a milestone.
      if (!event.custody.drained) {
        return refusal(
          "custody_unconfirmed",
          "the mutation custody of this milestone is not verified released",
        );
      }
      const expectedOwner = `${record.run.runId}/${row.ref}/${row.currentAttemptId ?? "-"}/${row.currentTurnToken ?? "-"}`;
      if (event.custody.verifiedOwner !== expectedOwner) {
        return refusal(
          "custody_owner_mismatch",
          `the verified release ${String(event.custody.verifiedOwner)} is not the current owner ${expectedOwner}`,
        );
      }
      if (event.status === "accepted") {
        // Acceptance requires the exact native evidence, not a settled
        // operation and not the model's claim.
        const receipt = row.nativeReceipt;
        if (
          receipt === undefined ||
          !receipt.allAccepted ||
          receipt.attemptId !== row.currentAttemptId ||
          receipt.turnToken !== row.currentTurnToken ||
          (row.nativeOrchestratorRunId !== undefined &&
            row.nativeOrchestratorRunId !== receipt.nativeRunId) ||
          receipt.rows.length === 0 ||
          receipt.rows.some((entry) => entry.status !== "accepted")
        ) {
          return refusal(
            "native_proof_missing",
            `milestone ${row.ref} has no exact, fully accepted native receipt for the current attempt/turn`,
          );
        }
        if (row.status !== "orchestrator" && row.status !== "plan_ready") {
          return refusal(
            "not_eligible",
            `milestone ${row.ref} is ${row.status}, not an eligible stage`,
          );
        }
        if (
          event.decisionId !== undefined &&
          record.run.rows.find((candidate) => candidate.ref === row.ref) ===
            undefined
        ) {
          return refusal("unknown_milestone", "no decision subject");
        }
      } else if (event.status === "skipped" && event.decisionId === undefined) {
        return refusal(
          "skip_not_authorized",
          "a skip is an explicit decision, never an implicit close",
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
  const unreadable = (reason: string): DirectorSupervisorRestoreOutcome => ({
    kind: "unreadable",
    reason,
  });
  const isFiniteCount = (candidate: unknown): candidate is number =>
    typeof candidate === "number" &&
    Number.isInteger(candidate) &&
    candidate >= 0;

  const operation = value.activeOperation;
  if (operation !== undefined) {
    if (!operation || typeof operation !== "object" || Array.isArray(operation)) {
      return unreadable("activeOperation is present but not an object");
    }
    const candidate = operation as Record<string, unknown>;
    const key = candidate.key as Record<string, unknown> | undefined;
    const stage = candidate.stage;
    if (
      !key ||
      typeof key.runId !== "string" ||
      key.runId.length === 0 ||
      typeof key.milestoneRef !== "string" ||
      key.milestoneRef.length === 0 ||
      (key.role !== "planner" && key.role !== "orchestrator") ||
      typeof key.attemptId !== "string" ||
      key.attemptId.length === 0 ||
      typeof key.turnToken !== "string" ||
      key.turnToken.length === 0 ||
      typeof key.operationId !== "string" ||
      key.operationId.length === 0 ||
      (stage !== "admitted" && stage !== "prompted" && stage !== "observed") ||
      !isFiniteCount(candidate.admittedAt) ||
      !isFiniteCount(candidate.updatedAt)
    ) {
      return unreadable("activeOperation is malformed");
    }
    if (key.runId !== restoredRun.run.runId) {
      return unreadable("activeOperation belongs to another run");
    }
    const row = restoredRun.run.rows.find(
      (entry) => entry.ref === key.milestoneRef,
    );
    if (!row) {
      return unreadable("activeOperation names an unknown milestone");
    }
    if (
      (row.currentAttemptId !== undefined &&
        row.currentAttemptId !== key.attemptId) ||
      (row.currentTurnToken !== undefined &&
        row.currentTurnToken !== key.turnToken)
    ) {
      return unreadable("activeOperation is not bound to the row attempt/turn");
    }
    record.activeOperation = {
      key: {
        runId: key.runId as string,
        milestoneRef: key.milestoneRef as string,
        role: key.role as "planner" | "orchestrator",
        attemptId: key.attemptId as string,
        turnToken: key.turnToken as string,
        operationId: key.operationId as string,
      },
      stage,
      admittedAt: candidate.admittedAt,
      updatedAt: candidate.updatedAt,
    };
  }

  const decision = value.pendingDecision;
  if (decision !== undefined) {
    if (!decision || typeof decision !== "object" || Array.isArray(decision)) {
      return unreadable("pendingDecision is present but not an object");
    }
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
      typeof candidate.id !== "string" ||
      candidate.id.length === 0 ||
      typeof candidate.ref !== "string" ||
      candidate.ref.length === 0 ||
      !(kinds as readonly unknown[]).includes(candidate.kind) ||
      !isFiniteCount(candidate.createdAt) ||
      (candidate.attemptId !== undefined &&
        typeof candidate.attemptId !== "string") ||
      (candidate.turnToken !== undefined &&
        typeof candidate.turnToken !== "string") ||
      !delivery ||
      !isFiniteCount(delivery.attempts) ||
      (delivery.lastAttemptId !== undefined &&
        typeof delivery.lastAttemptId !== "string") ||
      (delivery.state !== "pending" &&
        delivery.state !== "sent" &&
        delivery.state !== "exhausted" &&
        delivery.state !== "consumed")
    ) {
      return unreadable("pendingDecision is malformed");
    }
    const row = restoredRun.run.rows.find(
      (entry) => entry.ref === candidate.ref,
    );
    if (!row) return unreadable("pendingDecision names an unknown milestone");
    if (
      (row.currentAttemptId !== undefined &&
        candidate.attemptId !== undefined &&
        row.currentAttemptId !== candidate.attemptId) ||
      (row.currentTurnToken !== undefined &&
        candidate.turnToken !== undefined &&
        row.currentTurnToken !== candidate.turnToken)
    ) {
      return unreadable("pendingDecision is not bound to the row attempt/turn");
    }
    if (
      delivery.state === "sent" &&
      delivery.attempts === 0
    ) {
      return unreadable("a sent decision has no delivery attempt");
    }
    const responses = candidate.responses;
    if (
      responses !== undefined &&
      (!Array.isArray(responses) ||
        responses.length > 20 ||
        responses.some(
          (entry) => typeof entry !== "string" || entry.length === 0,
        ) ||
        new Set(responses).size !== responses.length)
    ) {
      return unreadable("pendingDecision responses are malformed");
    }
    if (
      candidate.evidenceRevision !== undefined &&
      typeof candidate.evidenceRevision !== "string"
    ) {
      return unreadable("pendingDecision evidenceRevision is malformed");
    }
    record.pendingDecision = {
      id: candidate.id,
      ref: candidate.ref,
      kind: candidate.kind as DirectorDecisionKind,
      createdAt: candidate.createdAt,
      responses: Array.isArray(responses) ? (responses as string[]) : [],
      ...(typeof candidate.evidenceRevision === "string"
        ? { evidenceRevision: candidate.evidenceRevision }
        : {}),
      ...(typeof candidate.attemptId === "string"
        ? { attemptId: candidate.attemptId }
        : {}),
      ...(typeof candidate.turnToken === "string"
        ? { turnToken: candidate.turnToken }
        : {}),
      delivery: {
        attempts: delivery.attempts as number,
        state: delivery.state as "pending" | "sent" | "exhausted" | "consumed",
        ...(typeof delivery.lastAttemptId === "string"
          ? { lastAttemptId: delivery.lastAttemptId }
          : {}),
      },
    };
  }

  const hold = value.hold;
  if (hold !== undefined) {
    if (!hold || typeof hold !== "object" || Array.isArray(hold)) {
      return unreadable("hold is present but not an object");
    }
    const candidate = hold as Record<string, unknown>;
    const kind = candidate.kind;
    if (kind === "operator_pause" && typeof candidate.reason === "string") {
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
    } else if (kind === "operator_blocked" && typeof candidate.reason === "string") {
      record.hold = {
        kind,
        reason: candidate.reason,
        ...(typeof candidate.ref === "string" ? { ref: candidate.ref } : {}),
      };
    } else if (kind === "interrupted" && typeof candidate.reason === "string") {
      record.hold = { kind, reason: candidate.reason };
    } else {
      return unreadable("hold is malformed");
    }
  }

  // Cross-field invariants: a decision and the hold it owns move together,
  // and a record never restores two competing owners.
  if (record.hold?.kind === "model_decision" || record.hold?.kind === "human_gate") {
    const owned = record.hold.decisionId;
    if (!record.pendingDecision || record.pendingDecision.id !== owned) {
      return unreadable("a decision hold has no matching pending decision");
    }
    if (
      record.pendingDecision.delivery.state === "consumed" ||
      record.pendingDecision.delivery.state === "exhausted"
    ) {
      return unreadable("a decision hold owns a consumed/exhausted decision");
    }
  }
  if (record.pendingDecision && record.hold === undefined) {
    return unreadable("a pending decision has no owning hold");
  }
  if (
    record.activeOperation &&
    (record.hold !== undefined || record.pendingDecision !== undefined)
  ) {
    return unreadable("an active operation coexists with a hold or decision");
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
  // The receipt is the persisted product of the independent observation made
  // when it was minted (index.ts joins the native run and roster). Re-validate
  // its integrity here, and demand that the report carries the SAME complete
  // roster: comparing the report to a receipt built from that same report is
  // not independent evidence, so a receipt-less report never reaches here.
  const receiptRefs = new Set(receipt.rows.map((entry) => entry.ref));
  if (
    receipt.rows.length === 0 ||
    receiptRefs.size !== receipt.rows.length ||
    !receipt.allAccepted ||
    receipt.rows.some((entry) => entry.status !== "accepted")
  ) {
    return {
      ok: false,
      code: "native_proof_invalid",
      reason: `the native receipt for milestone ${row.ref} is not a complete accepted roster`,
    };
  }
  if (report.rows === undefined) {
    return {
      ok: false,
      code: "not_ready",
      reason: `the terminal report for milestone ${row.ref} carries no row roster to compare with the receipt`,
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
    reportRows: report.rows,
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
