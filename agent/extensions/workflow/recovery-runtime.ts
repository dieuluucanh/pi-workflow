/**
 * Workflow Extension — recovery runtime glue.
 *
 * One passive owner for typed execution observations, durable diagnostic
 * recovery state and the live task projection. It never grants authority:
 * entries are display-only, restored state requires revalidation and a
 * projection never creates a row or a permission.
 */
import {
  createExecutionEventCorrelator,
  observationFromHook,
  type Correlator,
  type ExecutionIdentity,
  type FinalizedToolExecution,
  type PartialEffects,
  type SettleObservation,
  type ToolAdmissionObservation,
  type ToolEndObservation,
  type ToolResultObservation,
  type UserInputObservation,
} from "./execution-events.ts";
import {
  createRecoveryRecord,
  createRecoveryStateStore,
  sanitizeRecoveryText,
  type LoadResult,
  type RecoveryStateIncident,
  type RecoveryStatePendingDisplay,
  type RecoveryStateSinkEntry,
} from "./recovery-state.ts";
import {
  bindEventToProjection,
  projectTaskState,
  projectionFingerprint,
  type EventBindingResult,
  type TaskProjection,
  type TaskProjectionInput,
} from "./task-projection.ts";
import type { RecoveryIncident } from "./recovery-policy.ts";

export const RECOVERY_RUNTIME_ENTRY_TYPE = "workflow-recovery-runtime";

export interface RecoveryBranchContext {
  branchId: string;
  generation: number;
  lineage?: string[];
}

export interface RecoveryRuntimeOptions {
  appendEntry?: (type: string, data: unknown) => void;
  now?: () => number;
  generation?: () => number;
  identity?: () => ExecutionIdentity;
}

/** Raw host hook facts; output text is digested, never stored. */
export interface RecoveryToolEvent {
  toolCallId?: string;
  parentToolCallId?: string;
  toolName?: string;
  isError?: boolean;
  structuredContent?: unknown;
  content?: ReadonlyArray<{ type?: string; text?: string }>;
  input?: unknown;
  outcome?: string;
  partialEffects?: PartialEffects;
  redactionFailed?: boolean;
}

export interface RecoveryRuntime {
  syncGeneration(generation: number): void;
  restore(
    entries: readonly RecoveryStateSinkEntry[],
    context: RecoveryBranchContext,
  ): LoadResult;
  noteIncidents(incidents: readonly RecoveryIncident[]): void;
  notePendingDecision(display: RecoveryStatePendingDisplay | null): void;
  admit(event: RecoveryToolEvent): FinalizedToolExecution | null;
  result(event: RecoveryToolEvent): FinalizedToolExecution | null;
  end(event: RecoveryToolEvent): FinalizedToolExecution | null;
  settle(outcome: "completed" | "aborted" | "error"): FinalizedToolExecution[];
  userInput(text: string): void;
  steering(): string[];
  project(input: TaskProjectionInput): {
    projection: TaskProjection;
    binding: EventBindingResult | null;
  };
  publishProjection(input: TaskProjectionInput): TaskProjection | null;
  state(): {
    load: LoadResult | null;
    correlator: ReturnType<Correlator["stats"]>;
  };
}

function textOf(
  content: ReadonlyArray<{ type?: string; text?: string }> | undefined,
): string {
  if (!content) return "";
  return content
    .map((part) => (part?.type === "text" ? String(part.text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

function durableIncidents(
  incidents: readonly RecoveryIncident[],
): RecoveryStateIncident[] {
  return incidents.slice(0, 16).map((incident) => ({
    id: incident.id,
    symptomKey: incident.fingerprint,
    failureClass: incident.failureClass,
    assertion: incident.assertion,
    stage: incident.stage,
    expectedOutcome: incident.expectedOutcome,
    observations: incident.observations.slice(-4).map((observation) => ({
      inputRevision: observation.inputRevision,
      at: observation.at,
      maskedExit: observation.maskedExit,
      exitCode: observation.exitCode,
    })),
    nonDiscriminatingAttempts: incident.nonDiscriminatingAttempts,
    status: incident.status,
    ...(incident.resolutionEvidence
      ? { resolutionEvidence: incident.resolutionEvidence }
      : {}),
  }));
}

export function createRecoveryRuntime(
  options: RecoveryRuntimeOptions = {},
): RecoveryRuntime {
  const now = options.now ?? (() => Date.now());
  const generation = () => {
    const value = options.generation?.();
    return typeof value === "number" && Number.isFinite(value)
      ? Math.max(0, Math.trunc(value))
      : 0;
  };
  const identity = (): ExecutionIdentity =>
    options.identity?.() ?? {
      sessionRef: "unknown",
      generation: generation(),
    };

  const correlator: Correlator = createExecutionEventCorrelator({
    activeGeneration: generation(),
  });
  const store = createRecoveryStateStore({
    appendEntry: options.appendEntry,
    now,
  });
  let record = createRecoveryRecord({
    branchId: "root",
    generation: 0,
  });
  let load: LoadResult | null = null;
  let lastSaved = "";
  let lastProjection = "";
  let latestIdentity: ExecutionIdentity | null = null;
  const steeringHistory: string[] = [];

  function rememberSteering(text: string): void {
    const value = sanitizeRecoveryText(text, 200);
    if (!value || value.startsWith("/")) return;
    // An exact decision reply is an answer, not a change of direction.
    if (/^(?:review|approve|edit|local-only|defer|decline)\b[\s\S]*\brequest\b/i.test(value)) {
      return;
    }
    if (steeringHistory[steeringHistory.length - 1] === value) return;
    steeringHistory.push(value);
    while (steeringHistory.length > 5) steeringHistory.shift();
  }

  function append(type: string, data: unknown): void {
    try {
      options.appendEntry?.(type, data);
    } catch (_e) {
      void _e;
    }
  }

  function save(): void {
    const key = JSON.stringify(record);
    if (key === lastSaved) return;
    const result = store.save(record);
    if (result.ok) lastSaved = key;
  }

  function observe(
    kind: "tool_call" | "tool_result" | "tool_end",
    event: RecoveryToolEvent,
  ): ToolAdmissionObservation | ToolResultObservation | ToolEndObservation {
    const id = identity();
    latestIdentity = id;
    return observationFromHook({
      kind,
      generation: generation(),
      identity: id,
      callId: event.toolCallId,
      parentCallId: event.parentToolCallId,
      toolName: event.toolName,
      admitted: true,
      isError: event.isError,
      structuredContent: event.structuredContent,
      outputText: textOf(event.content),
      redactionFailed: event.redactionFailed,
      partialEffects: event.partialEffects,
      outcome: event.outcome,
      at: now(),
    }) as ToolAdmissionObservation | ToolResultObservation | ToolEndObservation;
  }

  function recordExecution(finalized: FinalizedToolExecution): void {
    const clean =
      finalized.resultStatus === "ok" &&
      finalized.endStatus === "completed" &&
      finalized.partialEffects === "none";
    if (clean) return;
    append(RECOVERY_RUNTIME_ENTRY_TYPE, {
      kind: "execution",
      callId: finalized.callId,
      toolName: finalized.toolName,
      finalization: finalized.finalization,
      resultStatus: finalized.resultStatus,
      endStatus: finalized.endStatus,
      exitCode: finalized.exitCode,
      hasStructuredExit: finalized.hasStructuredExit,
      partialEffects: finalized.partialEffects,
      outputDigest: finalized.outputDigest,
      outputBytes: finalized.outputBytes,
      rowRef: finalized.identity.rowRef ?? null,
      attemptId: finalized.identity.attemptId ?? null,
      runId: finalized.identity.runId ?? null,
      at: finalized.at,
    });
  }

  function computeProjection(input: TaskProjectionInput): {
    projection: TaskProjection;
    binding: EventBindingResult | null;
  } {
    const projection = projectTaskState(input);
    const binding = latestIdentity
      ? bindEventToProjection(projection, {
          identity: latestIdentity,
          generation: latestIdentity.generation,
        })
      : null;
    return { projection, binding };
  }

  return {
    syncGeneration(next) {
      correlator.setGeneration(next);
    },
    restore(entries, context) {
      load = store.load(entries, context);
      correlator.setGeneration(context.generation);
      if (load.status === "restored" && load.record) {
        record = load.record;
        lastSaved = JSON.stringify(record);
      } else {
        record = createRecoveryRecord({
          branchId: context.branchId,
          lineage: context.lineage,
          generation: context.generation,
        });
        lastSaved = "";
      }
      lastProjection = "";
      return load;
    },
    noteIncidents(incidents) {
      const next = durableIncidents(incidents);
      if (JSON.stringify(next) === JSON.stringify(record.incidents)) return;
      record = { ...record, incidents: next, updatedAt: now() };
      save();
    },
    notePendingDecision(display) {
      const next = display ?? null;
      if (JSON.stringify(next) === JSON.stringify(record.pendingDecision ?? null)) {
        return;
      }
      const base = { ...record, updatedAt: now() };
      if (next) base.pendingDecision = next;
      else delete base.pendingDecision;
      record = base;
      save();
    },
    admit(event) {
      if (!event.toolCallId) return null;
      const observation = observe("tool_call", event) as ToolAdmissionObservation;
      const outcome = correlator.admit(observation);
      if (outcome.finalized) recordExecution(outcome.finalized);
      return outcome.finalized ?? null;
    },
    result(event) {
      if (!event.toolCallId) return null;
      const finalized = correlator.result(
        observe("tool_result", event) as ToolResultObservation,
      );
      if (finalized) recordExecution(finalized);
      return finalized;
    },
    end(event) {
      if (!event.toolCallId) return null;
      const finalized = correlator.end(
        observe("tool_end", event) as ToolEndObservation,
      );
      if (finalized) recordExecution(finalized);
      return finalized;
    },
    settle(outcome) {
      const id = identity();
      latestIdentity = id;
      const observation = observationFromHook({
        kind: "settle",
        generation: generation(),
        identity: id,
        outcome,
        at: now(),
      }) as SettleObservation;
      const finalized = correlator.settle(observation);
      finalized.forEach(recordExecution);
      return finalized;
    },
    userInput(text) {
      rememberSteering(text);
      const id = identity();
      latestIdentity = id;
      correlator.record(
        observationFromHook({
          kind: "user_input",
          generation: generation(),
          identity: id,
          outputText: text,
          at: now(),
        }) as UserInputObservation,
      );
    },
    steering() {
      return steeringHistory.slice();
    },
    project(input) {
      return computeProjection(input);
    },
    publishProjection(input) {
      const { projection, binding } = computeProjection(input);
      const key = projectionFingerprint(projection);
      if (key === lastProjection) return null;
      lastProjection = key;
      const hasSignal =
        projection.objective !== null ||
        projection.activeRow !== null ||
        projection.unresolvedCriteria.length > 0 ||
        projection.pendingDecisions.length > 0;
      if (!hasSignal) return projection;
      append(RECOVERY_RUNTIME_ENTRY_TYPE, {
        kind: "projection",
        objective: projection.objective,
        activeRow: projection.activeRow
          ? {
              ref: projection.activeRow.ref,
              status: projection.activeRow.status ?? null,
              text: projection.activeRow.text.slice(0, 160),
            }
          : null,
        unresolved: projection.unresolvedCriteria
          .slice(0, 8)
          .map((item) => ({ kind: item.kind, id: item.id })),
        pendingDecisions: projection.pendingDecisions
          .slice(0, 8)
          .map((item) => item.id),
        limits: projection.limits,
        binding: binding
          ? {
              bound: binding.bound,
              reason: binding.reason,
              rowRef: binding.rowRef,
            }
          : null,
        at: now(),
      });
      return projection;
    },
    state() {
      return { load, correlator: correlator.stats() };
    },
  };
}
