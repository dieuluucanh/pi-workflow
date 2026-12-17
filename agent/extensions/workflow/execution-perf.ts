/**
 * Workflow Extension — execution-path performance adapters.
 *
 * One opt-in recorder (orchestrator-perf.ts) is shared by Direct Build and
 * Orchestrator. This module adds typed adapter methods for the execution
 * milestones required by the recovery program: mode, startup temperature,
 * evidence cost, time to first useful action, time to actionable pause and
 * verified completion. It never starts a second telemetry backend and never
 * stores prompts, commands, paths or raw output.
 */
import {
  createPerfRecorder,
  PERF_RECORDER_ENV,
  type PerfClock,
  type PerfDocument,
  type PerfOutcome,
  type PerfReason,
  type PerfRecorder,
  type PerfSpan,
  type PerfExecutionMeta,
} from "./orchestrator-perf.ts";

export const EXECUTION_PERF_ENV = "PI_WORKFLOW_EXECUTION_PERF_RECORDER";

export type ExecutionPath = "direct-build" | "orchestrator";
export type StartupTemperature = "cold" | "warm" | "unknown";

export interface ExecutionPerfOptions {
  path: ExecutionPath;
  enabled?: boolean;
  /** Reuse the extension's ONE opt-in recorder instead of creating another. */
  recorder?: PerfRecorder;
  env?: Record<string, string | undefined>;
  startupTemperature?: StartupTemperature;
  clock?: PerfClock;
  maxEvents?: number;
  runId?: string;
  rowRef?: string;
  attemptId?: string;
  generation?: number;
}

export interface EvidenceCost {
  files?: number;
  bytes?: number;
  unknown?: number;
  durationMs?: number | null;
  outcome?: PerfOutcome;
}

export interface ExecutionPerfAdapter {
  readonly recorder: PerfRecorder;
  readonly path: ExecutionPath;
  readonly enabled: boolean;
  refs(): { runId?: string; rowRef?: string; attemptId?: string; generation?: number };
  beginInput(): PerfSpan;
  recordFirstUsefulAction(durationMs?: number | null, outcome?: PerfOutcome): void;
  recordDirectStartup(durationMs?: number | null, outcome?: PerfOutcome): void;
  recordDirectContinuation(options?: { outcome?: PerfOutcome; reason?: PerfReason; durationMs?: number | null }): void;
  recordShellAdmission(options?: { durationMs?: number | null; outcome?: PerfOutcome; bytes?: number }): void;
  recordFingerprintBefore(options?: { durationMs?: number | null; outcome?: PerfOutcome; files?: number; bytes?: number; unknown?: number }): void;
  recordFingerprintAfter(options?: { durationMs?: number | null; outcome?: PerfOutcome; files?: number; bytes?: number; unknown?: number }): void;
  recordEvidenceScan(cost: EvidenceCost): void;
  recordEvidenceApply(options?: { durationMs?: number | null; bytes?: number; outcome?: PerfOutcome }): void;
  recordProjection(options?: { durationMs?: number | null; messages?: number; outcome?: PerfOutcome }): void;
  recordChildBootstrap(options?: { durationMs?: number | null; outcome?: PerfOutcome }): void;
  recordParentAccept(options?: { durationMs?: number | null; outcome?: PerfOutcome }): void;
  recordReportParentAction(options?: { durationMs?: number | null; outcome?: PerfOutcome }): void;
  recordSettleVisibleDecision(options?: { durationMs?: number | null; outcome?: PerfOutcome }): void;
  recordDecisionResume(options?: { durationMs?: number | null; outcome?: PerfOutcome }): void;
  recordOutcome(options: {
    outcome: PerfOutcome;
    reason?: PerfReason;
    verifiedCompletion: boolean;
    durationMs?: number | null;
  }): void;
  snapshot(): PerfDocument;
}

function enabledFrom(options: ExecutionPerfOptions): boolean {
  if (typeof options.enabled === "boolean") return options.enabled;
  const env = options.env;
  if (!env) return false;
  return env[EXECUTION_PERF_ENV] === "1" || env[PERF_RECORDER_ENV] === "1";
}

export function createExecutionPerf(options: ExecutionPerfOptions): ExecutionPerfAdapter {
  const enabledFromOptions = enabledFrom(options);
  const enabled = options.recorder ? options.recorder.enabled : enabledFromOptions;
  const startupTemperature = options.startupTemperature ?? "unknown";
  const baseRefs = {
    ...(options.runId ? { runId: options.runId } : {}),
    ...(options.rowRef ? { rowRef: options.rowRef } : {}),
    ...(options.attemptId ? { attemptId: options.attemptId } : {}),
    ...(typeof options.generation === "number" ? { generation: options.generation } : {}),
  };
  const recorder =
    options.recorder ??
    createPerfRecorder({
      enabled: enabledFromOptions,
      ...(options.clock ? { clock: options.clock } : {}),
      ...(options.maxEvents === undefined ? {} : { maxEvents: options.maxEvents }),
      execution: {
        mode: options.path,
        startupTemperature,
        verifiedCompletion: null,
        unsuccessful: false,
      },
    });
  const refs = () => ({
    ...baseRefs,
    mode: options.path as ExecutionPath,
    startupTemperature: startupTemperature as StartupTemperature,
  });

  const recordDuration = (
    phase: Parameters<PerfRecorder["record"]>[0],
    durationMs: number | null | undefined,
    extra: Parameters<PerfRecorder["record"]>[1] = {},
  ) => {
    const duration =
      typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
        ? durationMs
        : undefined;
    recorder.record(phase, {
      ...extra,
      ...(duration === undefined ? {} : { durationMs: duration }),
      refs: { ...refs(), ...(extra.refs ?? {}) },
    });
  };

  return {
    recorder,
    path: options.path,
    enabled,
    refs: () => ({ ...baseRefs }),
    beginInput: () => recorder.begin("input.first-action", { refs: refs() }),
    recordFirstUsefulAction: (durationMs, outcome = "ok") =>
      recordDuration("input.first-action", durationMs, { outcome }),
    recordDirectStartup: (durationMs, outcome = "ok") =>
      recordDuration("direct.startup", durationMs, { outcome }),
    recordDirectContinuation: (opt = {}) =>
      recordDuration("direct.continuation", opt.durationMs, {
        outcome: opt.outcome ?? "ok",
        ...(opt.reason ? { reason: opt.reason } : {}),
      }),
    recordShellAdmission: (opt = {}) =>
      recordDuration("shell.admission", opt.durationMs, {
        outcome: opt.outcome ?? "ok",
        ...(typeof opt.bytes === "number" ? { bytes: opt.bytes } : {}),
      }),
    recordFingerprintBefore: (opt = {}) =>
      recordDuration("fingerprint.before", opt.durationMs, {
        outcome: opt.outcome ?? "ok",
        metrics: {
          ...(typeof opt.files === "number" ? { files: opt.files } : {}),
          ...(typeof opt.bytes === "number" ? { bytes: opt.bytes } : {}),
          ...(typeof opt.unknown === "number" ? { unknown: opt.unknown } : {}),
        },
      }),
    recordFingerprintAfter: (opt = {}) =>
      recordDuration("fingerprint.after", opt.durationMs, {
        outcome: opt.outcome ?? "ok",
        metrics: {
          ...(typeof opt.files === "number" ? { files: opt.files } : {}),
          ...(typeof opt.bytes === "number" ? { bytes: opt.bytes } : {}),
          ...(typeof opt.unknown === "number" ? { unknown: opt.unknown } : {}),
        },
      }),
    recordEvidenceScan: (cost) =>
      recordDuration("evidence.scan", cost.durationMs, {
        outcome: cost.outcome ?? "ok",
        ...(typeof cost.bytes === "number" ? { bytes: cost.bytes } : {}),
        metrics: {
          ...(typeof cost.files === "number" ? { files: cost.files } : {}),
          ...(typeof cost.bytes === "number" ? { bytes: cost.bytes } : {}),
          ...(typeof cost.unknown === "number" ? { unknown: cost.unknown } : {}),
        },
      }),
    recordEvidenceApply: (opt = {}) =>
      recordDuration("evidence.apply", opt.durationMs, {
        outcome: opt.outcome ?? "ok",
        ...(typeof opt.bytes === "number" ? { bytes: opt.bytes } : {}),
      }),
    recordProjection: (opt = {}) =>
      recordDuration("projection", opt.durationMs, {
        outcome: opt.outcome ?? "ok",
        metrics: { ...(typeof opt.messages === "number" ? { messages: opt.messages } : {}) },
      }),
    recordChildBootstrap: (opt = {}) =>
      recordDuration("child.bootstrap", opt.durationMs, { outcome: opt.outcome ?? "ok" }),
    recordParentAccept: (opt = {}) =>
      recordDuration("parent.accept", opt.durationMs, { outcome: opt.outcome ?? "ok" }),
    recordReportParentAction: (opt = {}) =>
      recordDuration("report.parent-action", opt.durationMs, { outcome: opt.outcome ?? "ok" }),
    recordSettleVisibleDecision: (opt = {}) =>
      recordDuration("settle.visible-decision", opt.durationMs, { outcome: opt.outcome ?? "ok" }),
    recordDecisionResume: (opt = {}) =>
      recordDuration("decision.resume", opt.durationMs, { outcome: opt.outcome ?? "ok" }),
    recordOutcome: (opt) => {
      const verified = opt.verifiedCompletion === true;
      const unsuccessful = opt.outcome !== "ok" || !verified;
      const meta: Partial<PerfExecutionMeta> = {
        mode: options.path,
        startupTemperature,
        verifiedCompletion: verified,
        unsuccessful: opt.outcome !== "ok",
      };
      recorder.setExecutionMeta?.(meta);
      recordDuration("run.outcome", opt.durationMs, {
        outcome: opt.outcome,
        ...(opt.reason ? { reason: opt.reason } : {}),
        metrics: {
          verified_completion: verified ? 1 : 0,
          unsuccessful: opt.outcome === "ok" ? 0 : 1,
        },
      });
      void unsuccessful;
    },
    snapshot: () => recorder.snapshot(),
  };
}

/** Adapter for the Direct Build execution path. */
export function createDirectBuildPerfAdapter(
  options: Omit<ExecutionPerfOptions, "path"> = {},
): ExecutionPerfAdapter {
  return createExecutionPerf({ ...options, path: "direct-build" });
}

/** Adapter for the Orchestrator execution path. */
export function createOrchestratorPerfAdapter(
  options: Omit<ExecutionPerfOptions, "path"> = {},
): ExecutionPerfAdapter {
  return createExecutionPerf({ ...options, path: "orchestrator" });
}
