/**
 * Workflow Extension — typed execution observations.
 *
 * The hooks that report tool admission, results, execution end, settlement,
 * input, retry and child reports arrive in host-dependent orders and can
 * duplicate or be stale. This module correlates them by call ID and runtime
 * generation and finalizes each admitted call exactly once. It stores no raw
 * output: only a bounded digest and byte count, and it withholds both when the
 * caller reports redaction failure.
 */
import { createHash } from "node:crypto";

export type ExecutionEventKind =
  | "tool_call"
  | "tool_result"
  | "tool_end"
  | "settle"
  | "user_input"
  | "retry"
  | "child_report";

export type ExecutionFinalStatus = "ok" | "failed" | "missing" | "refused" | "unknown";
export type ExecutionEndStatus = "completed" | "aborted" | "timeout" | "unknown" | "missing";
export type PartialEffects = "none" | "possible" | "unknown";

export interface ExecutionIdentity {
  sessionRef: string;
  branchId?: string;
  planId?: string | null;
  todoOwner?: string;
  rowRef?: string | null;
  revision?: string;
  workspace?: string;
  runId?: string;
  attemptId?: string;
  generation?: number;
}

export interface ExecutionObservationBase {
  kind: ExecutionEventKind;
  generation: number;
  identity: ExecutionIdentity;
  callId?: string;
  parentCallId?: string;
  at?: number;
}

export interface ToolAdmissionObservation extends ExecutionObservationBase {
  kind: "tool_call";
  callId: string;
  toolName: string;
  admitted: boolean;
  refusalReason?: string;
  inputDigest?: string | null;
}

export interface ToolResultObservation extends ExecutionObservationBase {
  kind: "tool_result";
  callId: string;
  toolName?: string;
  isError?: boolean;
  exitCode?: number | null;
  structuredPresent?: boolean;
  output?: string;
  outputDigest?: string | null;
  redactionFailed?: boolean;
  partialEffects?: PartialEffects;
  outcomeHint?: "ok" | "failed" | "aborted" | "timeout";
}

export interface ToolEndObservation extends ExecutionObservationBase {
  kind: "tool_end";
  callId: string;
  toolName?: string;
  outcome?: "completed" | "aborted" | "timeout" | "unknown";
  partialEffects?: PartialEffects;
  exitCode?: number | null;
  redactionFailed?: boolean;
}

export interface SettleObservation extends ExecutionObservationBase {
  kind: "settle";
  outcome: "completed" | "aborted" | "error";
  continueRequested?: boolean;
}

export interface UserInputObservation extends ExecutionObservationBase {
  kind: "user_input";
  textDigest: string | null;
  source: "human" | "host" | "extension" | "child";
}

export interface RetryObservation extends ExecutionObservationBase {
  kind: "retry";
  attempt: number;
  reason: "provider" | "backoff" | "tool";
  deadlineMs?: number;
}

export interface ChildReportObservation extends ExecutionObservationBase {
  kind: "child_report";
  rowRef: string;
  reportAttemptId: string;
  outcome: "completed" | "failed" | "paused" | "aborted";
  failureRefs?: string[];
  unresolvedDecisions?: string[];
}

export type ExecutionObservation =
  | ToolAdmissionObservation
  | ToolResultObservation
  | ToolEndObservation
  | SettleObservation
  | UserInputObservation
  | RetryObservation
  | ChildReportObservation;

export interface FinalizedToolExecution {
  kind: "tool.finalized";
  callId: string;
  toolName: string;
  identity: ExecutionIdentity;
  parentCallId?: string;
  finalization: "result+end" | "end+result" | "result-only" | "end-only" | "flush-missing" | "refused";
  resultStatus: ExecutionFinalStatus;
  endStatus: ExecutionEndStatus;
  exitCode: number | null;
  hasStructuredExit: boolean;
  partialEffects: PartialEffects;
  outputDigest: string | null;
  outputBytes: number | null;
  duplicateEvents: number;
  staleEvents: number;
  at: number | null;
}

export interface CorrelatorOptions {
  activeGeneration: number;
  maxPending?: number;
}

export interface Correlator {
  activeGeneration(): number;
  setGeneration(next: number): void;
  admit(observation: ToolAdmissionObservation): { accepted: boolean; finalized?: FinalizedToolExecution; reason?: string };
  result(observation: ToolResultObservation): FinalizedToolExecution | null;
  end(observation: ToolEndObservation): FinalizedToolExecution | null;
  flushMissing(options?: { identity?: Partial<ExecutionIdentity>; at?: number }): FinalizedToolExecution[];
  settle(observation: SettleObservation): FinalizedToolExecution[];
  record(observation: ExecutionObservation): void;
  finalized(): FinalizedToolExecution[];
  history(): ExecutionObservation[];
  stats(): { pending: number; finalized: number; duplicate: number; stale: number; recorded: number };
}

const MAX_DIGEST_CHARS = 128;

function digestText(text: string): { digest: string; bytes: number } {
  const bytes = Buffer.byteLength(text, "utf8");
  return { digest: createHash("sha256").update(text).digest("hex"), bytes };
}

function boundedDigest(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return value.length > MAX_DIGEST_CHARS ? value.slice(0, MAX_DIGEST_CHARS) : value;
}

function normalizeIdentity(identity: ExecutionIdentity): ExecutionIdentity {
  return JSON.parse(JSON.stringify(identity)) as ExecutionIdentity;
}

function sameScope(a: ExecutionIdentity, b: Partial<ExecutionIdentity>): boolean {
  for (const key of [
    "sessionRef",
    "branchId",
    "planId",
    "todoOwner",
    "rowRef",
    "workspace",
    "runId",
    "attemptId",
  ] as const) {
    if (b[key] !== undefined && (a[key] ?? null) !== (b[key] ?? null)) return false;
  }
  return true;
}

export function createExecutionEventCorrelator(options: CorrelatorOptions): Correlator {
  const maxPending = Math.max(1, Math.trunc(options.maxPending ?? 256));
  let generation = options.activeGeneration;
  interface Pending {
    callId: string;
    toolName: string;
    identity: ExecutionIdentity;
    parentCallId?: string;
    admission: ToolAdmissionObservation;
    result?: ToolResultObservation;
    end?: ToolEndObservation;
    duplicateEvents: number;
    staleEvents: number;
    finalized?: FinalizedToolExecution;
  }
  const pending = new Map<string, Pending>();
  const completed: FinalizedToolExecution[] = [];
  const observations: ExecutionObservation[] = [];
  let duplicate = 0;
  let stale = 0;

  function recordHistory(observation: ExecutionObservation): void {
    observations.push(observation);
    if (observations.length > 512) observations.shift();
  }

  function makeFinalized(
    entry: Pending,
    finalization: FinalizedToolExecution["finalization"],
    resultStatus?: ExecutionFinalStatus,
  ): FinalizedToolExecution {
    const result = entry.result;
    const end = entry.end;
    const exitCode =
      typeof result?.exitCode === "number"
        ? result.exitCode
        : typeof end?.exitCode === "number"
          ? end.exitCode
          : null;
    const hasStructuredExit = exitCode !== null;
    let status: ExecutionFinalStatus;
    if (resultStatus) status = resultStatus;
    else if (!result) status = "missing";
    else if (result.isError) status = "failed";
    else if (exitCode !== null) status = exitCode === 0 ? "ok" : "failed";
    else if (result.outcomeHint === "timeout" || result.outcomeHint === "aborted")
      status = "failed";
    else if (result.outcomeHint === "failed") status = "failed";
    else if (result.structuredPresent === false) status = "missing";
    else status = "ok";
    const endStatus: ExecutionEndStatus = !end
      ? result
        ? "completed"
        : "missing"
      : end.outcome === "aborted"
        ? "aborted"
        : end.outcome === "timeout"
          ? "timeout"
          : end.outcome === "unknown"
            ? "unknown"
            : "completed";
    let effectiveStatus = status;
    if (end && (end.outcome === "aborted" || end.outcome === "timeout")) {
      effectiveStatus = result?.isError || exitCode ? "failed" : status === "missing" ? "missing" : "failed";
    }
    const partialEffects: PartialEffects =
      end?.partialEffects ?? result?.partialEffects ?? "none";
    let outputDigest: string | null = null;
    let outputBytes: number | null = null;
    if (result && !result.redactionFailed && !end?.redactionFailed) {
      if (typeof result.outputDigest === "string") {
        outputDigest = boundedDigest(result.outputDigest);
      } else if (typeof result.output === "string") {
        const hashed = digestText(result.output);
        outputDigest = hashed.digest;
        outputBytes = hashed.bytes;
      }
      if (outputBytes === null && typeof result.output === "string") {
        outputBytes = Buffer.byteLength(result.output, "utf8");
      }
    }
    const finalized: FinalizedToolExecution = {
      kind: "tool.finalized",
      callId: entry.callId,
      toolName: entry.toolName,
      identity: normalizeIdentity(entry.identity),
      ...(entry.parentCallId ? { parentCallId: entry.parentCallId } : {}),
      finalization,
      resultStatus: effectiveStatus,
      endStatus,
      exitCode,
      hasStructuredExit,
      partialEffects,
      outputDigest,
      outputBytes,
      duplicateEvents: entry.duplicateEvents,
      staleEvents: entry.staleEvents,
      at: result?.at ?? end?.at ?? null,
    };
    entry.finalized = finalized;
    pending.delete(entry.callId);
    completed.push(finalized);
    if (completed.length > 512) completed.shift();
    return finalized;
  }

  function isStale(observation: { generation: number }): boolean {
    if (observation.generation !== generation) {
      stale += 1;
      return true;
    }
    return false;
  }

  function findEntry(callId: string): Pending | undefined {
    return pending.get(callId);
  }

  const correlator: Correlator = {
    activeGeneration: () => generation,
    setGeneration(next: number) {
      if (Number.isFinite(next) && next >= generation) generation = Math.trunc(next);
    },
    admit(observation) {
      recordHistory(observation);
      if (isStale(observation)) return { accepted: false, reason: "stale-generation" };
      if (findEntry(observation.callId) || completed.some((c) => c.callId === observation.callId)) {
        duplicate += 1;
        return { accepted: false, reason: "duplicate-call-id" };
      }
      if (!observation.admitted) {
        const finalized: FinalizedToolExecution = {
          kind: "tool.finalized",
          callId: observation.callId,
          toolName: observation.toolName,
          identity: normalizeIdentity(observation.identity),
          ...(observation.parentCallId ? { parentCallId: observation.parentCallId } : {}),
          finalization: "refused",
          resultStatus: "refused",
          endStatus: "completed",
          exitCode: null,
          hasStructuredExit: false,
          partialEffects: "none",
          outputDigest: boundedDigest(observation.inputDigest),
          outputBytes: null,
          duplicateEvents: 0,
          staleEvents: 0,
          at: observation.at ?? null,
        };
        completed.push(finalized);
        return { accepted: false, finalized, reason: observation.refusalReason ?? "refused" };
      }
      let evicted = false;
      if (pending.size >= maxPending) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) {
          const entry = pending.get(oldest)!;
          makeFinalized(entry, "flush-missing");
          evicted = true;
        }
      }
      pending.set(observation.callId, {
        callId: observation.callId,
        toolName: observation.toolName,
        identity: normalizeIdentity(observation.identity),
        ...(observation.parentCallId ? { parentCallId: observation.parentCallId } : {}),
        admission: observation,
        duplicateEvents: 0,
        staleEvents: 0,
      });
      return { accepted: true, ...(evicted ? { reason: "evicted" } : {}) };
    },
    result(observation) {
      recordHistory(observation);
      if (observation.generation !== generation) {
        stale += 1;
        const existing = findEntry(observation.callId);
        if (existing) existing.staleEvents += 1;
        return null;
      }
      const entry = findEntry(observation.callId);
      if (!entry) {
        duplicate += 1;
        return null;
      }
      if (entry.result) {
        duplicate += 1;
        entry.duplicateEvents += 1;
        return null;
      }
      entry.result = observation;
      if (entry.end) return makeFinalized(entry, "end+result");
      // A result without tool_execution_end can still leave the call settled
      // by a host that omits it; finalize at settlement, not immediately.
      return null;
    },
    end(observation) {
      recordHistory(observation);
      if (observation.generation !== generation) {
        stale += 1;
        const existing = findEntry(observation.callId);
        if (existing) existing.staleEvents += 1;
        return null;
      }
      const entry = findEntry(observation.callId);
      if (!entry) {
        duplicate += 1;
        return null;
      }
      if (entry.end) {
        duplicate += 1;
        entry.duplicateEvents += 1;
        return null;
      }
      entry.end = observation;
      if (entry.result) return makeFinalized(entry, "result+end");
      return null;
    },
    flushMissing(flushOptions = {}) {
      const out: FinalizedToolExecution[] = [];
      for (const entry of [...pending.values()]) {
        if (flushOptions.identity && !sameScope(entry.identity, flushOptions.identity)) continue;
        if (entry.end) {
          out.push(makeFinalized(entry, "end-only", "missing"));
        } else if (entry.result) {
          out.push(makeFinalized(entry, "result-only"));
        } else {
          out.push(makeFinalized(entry, "flush-missing", "missing"));
        }
      }
      return out;
    },
    settle(observation) {
      recordHistory(observation);
      if (observation.generation !== generation) {
        stale += 1;
        return [];
      }
      return correlator.flushMissing({
        identity: {
          sessionRef: observation.identity.sessionRef,
          ...(observation.identity.branchId !== undefined ? { branchId: observation.identity.branchId } : {}),
          ...(observation.identity.runId !== undefined ? { runId: observation.identity.runId } : {}),
          ...(observation.identity.rowRef !== undefined ? { rowRef: observation.identity.rowRef } : {}),
          ...(observation.identity.attemptId !== undefined ? { attemptId: observation.identity.attemptId } : {}),
        },
        at: observation.at,
      });
    },
    record(observation) {
      recordHistory(observation);
      if (isStale(observation)) return;
    },
    finalized: () => completed.map((item) => ({ ...item })),
    history: () => observations.slice(),
    stats: () => ({
      pending: pending.size,
      finalized: completed.length,
      duplicate,
      stale,
      recorded: observations.length,
    }),
  };
  return correlator;
}

/** Adapt a raw hook payload; never copies output text into the observation. */
export function observationFromHook(input: {
  kind: ExecutionEventKind;
  generation: number;
  identity: ExecutionIdentity;
  callId?: string;
  parentCallId?: string;
  toolName?: string;
  admitted?: boolean;
  isError?: boolean;
  structuredContent?: unknown;
  outputDigest?: string | null;
  outputText?: string;
  redactionFailed?: boolean;
  partialEffects?: PartialEffects;
  outcome?: string;
  at?: number;
}): ExecutionObservation {
  const base = {
    generation: input.generation,
    identity: normalizeIdentity(input.identity),
    ...(input.callId ? { callId: input.callId } : {}),
    ...(input.parentCallId ? { parentCallId: input.parentCallId } : {}),
    ...(input.at === undefined ? {} : { at: input.at }),
  };
  if (input.kind === "tool_call") {
    return {
      ...base,
      kind: "tool_call",
      callId: input.callId ?? "",
      toolName: input.toolName ?? "unknown",
      admitted: input.admitted !== false,
    };
  }
  if (input.kind === "tool_result") {
    const structured = input.structuredContent as { exit_code?: unknown } | undefined;
    const exitCode =
      typeof structured?.exit_code === "number" ? structured.exit_code : null;
    return {
      ...base,
      kind: "tool_result",
      callId: input.callId ?? "",
      ...(input.toolName ? { toolName: input.toolName } : {}),
      ...(input.isError === undefined ? {} : { isError: input.isError }),
      exitCode,
      structuredPresent: structured !== undefined && structured !== null,
      ...(input.redactionFailed ? { redactionFailed: true } : {}),
      ...(typeof input.outputText === "string" && !input.redactionFailed
        ? { output: input.outputText }
        : {}),
      ...(input.outputDigest !== undefined && !input.redactionFailed
        ? { outputDigest: input.outputDigest }
        : {}),
      ...(input.partialEffects ? { partialEffects: input.partialEffects } : {}),
    };
  }
  if (input.kind === "tool_end") {
    const outcome =
      input.outcome === "aborted" || input.outcome === "timeout" || input.outcome === "unknown"
        ? input.outcome
        : "completed";
    return {
      ...base,
      kind: "tool_end",
      callId: input.callId ?? "",
      ...(input.toolName ? { toolName: input.toolName } : {}),
      outcome,
      ...(input.partialEffects ? { partialEffects: input.partialEffects } : {}),
      ...(input.redactionFailed ? { redactionFailed: true } : {}),
    };
  }
  if (input.kind === "settle") {
    const outcome =
      input.outcome === "aborted" || input.outcome === "error" ? input.outcome : "completed";
    return { ...base, kind: "settle", outcome };
  }
  if (input.kind === "user_input") {
    return {
      ...base,
      kind: "user_input",
      textDigest: input.outputText ? digestText(input.outputText).digest : null,
      source: "human",
    };
  }
  if (input.kind === "retry") {
    return {
      ...base,
      kind: "retry",
      attempt: 1,
      reason: "provider",
    };
  }
  return {
    ...base,
    kind: "child_report",
    rowRef: input.identity.rowRef ?? "",
    reportAttemptId: input.identity.attemptId ?? "",
    outcome:
      input.outcome === "failed" || input.outcome === "paused" || input.outcome === "aborted"
        ? input.outcome
        : "completed",
  };
}
