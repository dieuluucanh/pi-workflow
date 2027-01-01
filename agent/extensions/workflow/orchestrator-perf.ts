/**
 * Workflow Extension — pure Orchestrator performance recorder.
 *
 * The Orchestrator has no timing instrumentation: every measurement so far was
 * inferred from wall-clock gaps between transcript entries. This module is the
 * smallest useful replacement. It is deliberately NOT a telemetry client:
 *
 *   - host-free: no Pi/TUI import, no filesystem, no timers, no provider call;
 *   - default OFF: `enabled: false` produces the documented empty document and
 *     every method is a no-op, so an unconfigured run is unchanged;
 *   - clock-injected: a real, fake or unavailable clock is a declared property
 *     of the document, never silently mixed;
 *   - text-free by construction: there is no field for a prompt, a command, a
 *     file body or a transcript. Reasons are a bounded enum, refs are
 *     sanitized identifiers, and metrics are finite numbers only;
 *   - bounded: a fixed event capacity and a per-event metric cap. Beyond the
 *     capacity new spans are dropped and counted, never overwritten, so an
 *     export is an honest prefix of the run.
 *
 * Exclusive time comes from the span tree: a parent's duration minus the sum of
 * its DIRECT children. If any direct child's duration is unknown (open span or
 * unavailable clock), the parent's exclusive time is `null` — never `0`, which
 * would claim work took no time.
 */

export const ORCHESTRATOR_PERF_VERSION = 1 as const;

/** Overridable for tests; a real run keeps the whole span tree in memory. */
export const DEFAULT_MAX_EVENTS = 2_000;
export const DEFAULT_MAX_METRICS_PER_EVENT = 16;
/** Longest accepted identifier fragment for a ref. */
export const MAX_REF_CHARS = 64;

export type PerfClockKind = "real" | "fake" | "unavailable";

export type PerfOutcome = "ok" | "failed" | "timeout" | "cancelled" | "unknown";

/**
 * Bounded reason vocabulary. A caller can never persist free text through it:
 * an unrecognized value becomes `unknown`.
 */
export type PerfReason =
  | "budget"
  | "timeout"
  | "cap"
  | "policy"
  | "unsupported"
  | "stale"
  | "no-progress"
  | "paused"
  | "aborted"
  | "provider-error"
  | "tool-error"
  | "check-failed"
  | "check-masked"
  | "unchanged-state"
  | "unknown";

const REASONS: ReadonlySet<string> = new Set<PerfReason>([
  "budget",
  "timeout",
  "cap",
  "policy",
  "unsupported",
  "stale",
  "no-progress",
  "paused",
  "aborted",
  "provider-error",
  "tool-error",
  "check-failed",
  "check-masked",
  "unchanged-state",
  "unknown",
]);

/**
 * The phases the addendum requires. Names are stable identifiers; the eval
 * module groups them into stages.
 */
export type PerfPhase =
  | "child.dispatch"
  | "child.initial"
  | "child.repair"
  | "child.retry"
  | "child.bootstrap"
  | "child.report"
  | "child.first-effect"
  | "child.first-check"
  | "provider.request"
  | "provider.retry"
  | "provider.backoff"
  | "tool.call"
  | "check.required"
  | "check.repeat"
  | "evidence.git"
  | "evidence.checkpoint"
  | "snapshot.append"
  | "snapshot.serialize"
  | "snapshot.restore"
  | "stats.read"
  | "parent.wake"
  | "parent.action"
  | "parent.accept"
  | "parent.commit"
  | "operator.wait"
  | "run.outcome"
  | "direct.startup"
  | "direct.continuation"
  | "input.first-action"
  | "shell.admission"
  | "fingerprint.before"
  | "fingerprint.after"
  | "evidence.scan"
  | "evidence.apply"
  | "projection"
  | "report.parent-action"
  | "settle.visible-decision"
  | "decision.resume";

const PHASES: ReadonlySet<string> = new Set<PerfPhase>([
  "child.dispatch",
  "child.initial",
  "child.repair",
  "child.retry",
  "child.bootstrap",
  "child.report",
  "child.first-effect",
  "child.first-check",
  "provider.request",
  "provider.retry",
  "provider.backoff",
  "tool.call",
  "check.required",
  "check.repeat",
  "evidence.git",
  "evidence.checkpoint",
  "snapshot.append",
  "snapshot.serialize",
  "snapshot.restore",
  "stats.read",
  "parent.wake",
  "parent.action",
  "parent.accept",
  "parent.commit",
  "operator.wait",
  "run.outcome",
  "direct.startup",
  "direct.continuation",
  "input.first-action",
  "shell.admission",
  "fingerprint.before",
  "fingerprint.after",
  "evidence.scan",
  "evidence.apply",
  "projection",
  "report.parent-action",
  "settle.visible-decision",
  "decision.resume",
]);

export type PerfExecutionMode = "direct-build" | "orchestrator" | "mixed";
export type PerfStartupTemperature = "cold" | "warm" | "unknown";

export interface PerfExecutionMeta {
  mode: PerfExecutionMode;
  startupTemperature: PerfStartupTemperature;
  /** True only when a verified completion was observed, false when not. */
  verifiedCompletion: boolean | null;
  /** Unsuccessful runs remain in the sample and are flagged, never dropped. */
  unsuccessful: boolean;
}

export interface PerfClock {
  kind: PerfClockKind;
  /** Required for `real`/`fake`; ignored for `unavailable`. */
  now?: () => number;
}

export interface PerfRefs {
  runId?: string;
  rowRef?: string;
  attemptId?: string;
  generation?: number;
  mode?: PerfExecutionMode;
  startupTemperature?: PerfStartupTemperature;
}

export interface PerfEvent {
  spanId: string;
  parentSpanId?: string;
  phase: PerfPhase;
  outcome: PerfOutcome;
  reason?: PerfReason;
  /** Epoch ms, or null when the clock is unavailable. */
  startedAt: number | null;
  endedAt: number | null;
  /** @deprecated never emitted; kept out of the document. */
  durationMs?: never;
  /** Duration of THIS span in ms, or null when unknown. */
  ms: number | null;
  /** `ms` minus the direct children's `ms`, or null when unknown. */
  exclusiveMs: number | null;
  count?: number;
  bytes?: number;
  refs?: PerfRefs;
  metrics?: Record<string, number>;
  /** Present only on a span that never ended. */
  open?: true;
}

export interface PerfDocument {
  version: typeof ORCHESTRATOR_PERF_VERSION;
  enabled: boolean;
  clockKind: PerfClockKind;
  events: PerfEvent[];
  /** Spans refused by the capacity bound. */
  dropped: number;
  /** Spans begun but never ended at export time. */
  open: number;
  /** Optional execution-program metadata; absent in legacy documents. */
  execution?: PerfExecutionMeta;
}

export interface PerfBeginOptions {
  parentSpanId?: string;
  refs?: PerfRefs;
  /** Stamped at begin; may be replaced at end. */
  reason?: PerfReason;
}

export interface PerfEndOptions {
  count?: number;
  bytes?: number;
  reason?: PerfReason;
  refs?: PerfRefs;
  metrics?: Record<string, number>;
}

export interface PerfRecordOptions extends PerfEndOptions {
  /** Externally measured duration. Omitted means "measure with the clock". */
  durationMs?: number | null;
  parentSpanId?: string;
  outcome?: PerfOutcome;
}

export interface PerfSpan {
  readonly spanId: string;
  end(outcome?: PerfOutcome, options?: PerfEndOptions): void;
}

export interface PerfRecorder {
  readonly enabled: boolean;
  readonly clockKind: PerfClockKind;
  begin(phase: PerfPhase, options?: PerfBeginOptions): PerfSpan;
  record(phase: PerfPhase, options?: PerfRecordOptions): void;
  snapshot(): PerfDocument;
  setExecutionMeta?(patch: Partial<PerfExecutionMeta>): void;
  reset(): void;
}

export interface CreatePerfRecorderOptions {
  /** Default false: an ordinary run records nothing. */
  enabled?: boolean;
  clock?: PerfClock;
  maxEvents?: number;
  maxMetricsPerEvent?: number;
  /** Optional execution metadata for matched Direct Build / Orchestrator runs. */
  execution?: Partial<PerfExecutionMeta>;
}

/** The single production switch. Absent or anything other than "1" means off. */
export const PERF_RECORDER_ENV = "PI_ORCHESTRATOR_PERF_RECORDER";

/**
 * Build the recorder from the process environment. Kept pure and exported so
 * the default-off proof is a direct unit test rather than an inference.
 */
export function createPerfRecorderFromEnv(
  env: Record<string, string | undefined>,
  options: Omit<CreatePerfRecorderOptions, "enabled"> = {},
): PerfRecorder {
  return createPerfRecorder({
    ...options,
    enabled: env[PERF_RECORDER_ENV] === "1",
  });
}

/** A span handle for a disabled recorder: every call is a no-op. */
const NOOP_SPAN: PerfSpan = Object.freeze({
  spanId: "",
  end: () => undefined,
});

/** Identifiers are structural, not text: strip anything that could carry prose. */
function sanitizeRef(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[^A-Za-z0-9._:-]/g, "");
  if (cleaned.length === 0) return undefined;
  return cleaned.length > MAX_REF_CHARS
    ? cleaned.slice(0, MAX_REF_CHARS)
    : cleaned;
}

function sanitizeRefs(refs: PerfRefs | undefined): PerfRefs | undefined {
  if (!refs || typeof refs !== "object") return undefined;
  const out: PerfRefs = {};
  const runId = sanitizeRef(refs.runId);
  const rowRef = sanitizeRef(refs.rowRef);
  const attemptId = sanitizeRef(refs.attemptId);
  if (runId !== undefined) out.runId = runId;
  if (rowRef !== undefined) out.rowRef = rowRef;
  if (attemptId !== undefined) out.attemptId = attemptId;
  if (
    typeof refs.generation === "number" &&
    Number.isFinite(refs.generation) &&
    refs.generation >= 0
  ) {
    out.generation = Math.trunc(refs.generation);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeReason(value: unknown): PerfReason | undefined {
  if (typeof value !== "string") return undefined;
  return REASONS.has(value) ? (value as PerfReason) : "unknown";
}

function sanitizeCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.trunc(value);
}

const METRIC_KEY_RE = /^[a-z][a-z0-9_.-]{0,39}$/;

function sanitizeMetrics(
  metrics: Record<string, number> | undefined,
  max: number,
): Record<string, number> | undefined {
  if (!metrics || typeof metrics !== "object") return undefined;
  const out: Record<string, number> = {};
  let kept = 0;
  for (const [key, value] of Object.entries(metrics)) {
    if (kept >= max) break;
    if (!METRIC_KEY_RE.test(key)) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    out[key] = value;
    kept += 1;
  }
  return kept > 0 ? out : undefined;
}

function clampLimit(value: unknown, fallback: number, minimum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.trunc(value));
}

function nowOf(clock: PerfClock): number | null {
  if (clock.kind === "unavailable") return null;
  if (typeof clock.now !== "function") return null;
  const value = clock.now();
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Clone an event into a fixed key order so the JSON export is deterministic. */
function toDocumentEvent(
  event: PerfEvent,
  childrenByParent: Map<string, PerfEvent[]>,
): PerfEvent {
  const children = childrenByParent.get(event.spanId) ?? [];
  let exclusive: number | null;
  if (event.ms === null) {
    exclusive = null;
  } else if (children.length === 0) {
    exclusive = event.ms;
  } else if (children.some((child) => child.ms === null)) {
    // An unknown child duration makes the remainder unknown, never zero.
    exclusive = null;
  } else {
    const childSum = children.reduce((sum, child) => sum + (child.ms as number), 0);
    exclusive = Math.max(0, event.ms - childSum);
  }
  const out: PerfEvent = {
    spanId: event.spanId,
    phase: event.phase,
    outcome: event.outcome,
    startedAt: event.startedAt,
    endedAt: event.endedAt,
    ms: event.ms,
    exclusiveMs: exclusive,
  };
  if (event.parentSpanId !== undefined) out.parentSpanId = event.parentSpanId;
  if (event.reason !== undefined) out.reason = event.reason;
  if (event.count !== undefined) out.count = event.count;
  if (event.bytes !== undefined) out.bytes = event.bytes;
  if (event.refs !== undefined) out.refs = { ...event.refs };
  if (event.metrics !== undefined) out.metrics = { ...event.metrics };
  if (event.open === true) out.open = true;
  return out;
}

function isPerfEvent(value: unknown): value is PerfEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Record<string, unknown>;
  if (typeof event.spanId !== "string" || event.spanId.length === 0) return false;
  if (typeof event.phase !== "string" || !PHASES.has(event.phase)) return false;
  if (typeof event.outcome !== "string") return false;
  if (!["ok", "failed", "timeout", "cancelled", "unknown"].includes(event.outcome)) {
    return false;
  }
  return true;
}

/**
 * Validate a decoded document. Unknown versions and malformed events are
 * refused rather than half-imported.
 */
export function importPerfDocument(value: unknown): PerfDocument | null {
  if (!value || typeof value !== "object") return null;
  const doc = value as Record<string, unknown>;
  if (doc.version !== ORCHESTRATOR_PERF_VERSION) return null;
  if (!Array.isArray(doc.events)) return null;
  if (!doc.events.every(isPerfEvent)) return null;
  const clockKind = doc.clockKind;
  if (clockKind !== "real" && clockKind !== "fake" && clockKind !== "unavailable") {
    return null;
  }
  const imported: PerfDocument = {
    version: ORCHESTRATOR_PERF_VERSION,
    enabled: doc.enabled === true,
    clockKind,
    events: doc.events as PerfEvent[],
    dropped: sanitizeCount(doc.dropped) ?? 0,
    open: sanitizeCount(doc.open) ?? 0,
  };
  const execution = sanitizeExecutionMeta(doc.execution);
  if (execution !== undefined) imported.execution = execution;
  return imported;
}

/** The one deterministic serialization of a document. */
export function exportPerfDocument(document: PerfDocument): string {
  return JSON.stringify(document);
}

function sanitizeExecutionMeta(value: unknown): PerfExecutionMeta | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const mode =
    raw.mode === "direct-build" ||
    raw.mode === "orchestrator" ||
    raw.mode === "mixed"
      ? raw.mode
      : "mixed";
  const startupTemperature =
    raw.startupTemperature === "cold" ||
    raw.startupTemperature === "warm" ||
    raw.startupTemperature === "unknown"
      ? raw.startupTemperature
      : "unknown";
  return {
    mode,
    startupTemperature,
    verifiedCompletion:
      raw.verifiedCompletion === true
        ? true
        : raw.verifiedCompletion === false
          ? false
          : null,
    unsuccessful: raw.unsuccessful === true,
  };
}

function emptyDocument(
  enabled: boolean,
  clockKind: PerfClockKind,
  execution?: PerfExecutionMeta,
): PerfDocument {
  const document: PerfDocument = {
    version: ORCHESTRATOR_PERF_VERSION,
    enabled,
    clockKind,
    events: [],
    dropped: 0,
    open: 0,
  };
  if (execution !== undefined) document.execution = execution;
  return document;
}

export function createPerfRecorder(
  options: CreatePerfRecorderOptions = {},
): PerfRecorder {
  const enabled = options.enabled === true;
  const clock: PerfClock = options.clock ?? { kind: "unavailable" };
  const clockKind: PerfClockKind = clock.kind;
  const maxEvents = clampLimit(options.maxEvents, DEFAULT_MAX_EVENTS, 1);
  const maxMetrics = clampLimit(
    options.maxMetricsPerEvent,
    DEFAULT_MAX_METRICS_PER_EVENT,
    0,
  );
  let execution: PerfExecutionMeta | undefined = options.execution
    ? sanitizeExecutionMeta({
        mode: options.execution.mode ?? "mixed",
        startupTemperature: options.execution.startupTemperature ?? "unknown",
        verifiedCompletion: options.execution.verifiedCompletion ?? null,
        unsuccessful: options.execution.unsuccessful ?? false,
      })
    : undefined;

  const events: PerfEvent[] = [];
  const openStack: string[] = [];
  let nextSpanId = 1;
  let dropped = 0;

  const begin = (
    phase: PerfPhase,
    beginOptions: PerfBeginOptions = {},
  ): PerfSpan => {
    if (!enabled) return NOOP_SPAN;
    if (events.length >= maxEvents) {
      dropped += 1;
      return NOOP_SPAN;
    }
    if (!PHASES.has(phase)) return NOOP_SPAN;
    const parentSpanId =
      sanitizeRef(beginOptions.parentSpanId) ??
      (openStack.length > 0 ? openStack[openStack.length - 1] : undefined);
    const event: PerfEvent = {
      spanId: `s${nextSpanId}`,
      phase,
      outcome: "unknown",
      startedAt: nowOf(clock),
      endedAt: null,
      ms: null,
      exclusiveMs: null,
      open: true,
    };
    nextSpanId += 1;
    if (parentSpanId !== undefined) event.parentSpanId = parentSpanId;
    const refs = sanitizeRefs(beginOptions.refs);
    if (refs !== undefined) event.refs = refs;
    const reason = sanitizeReason(beginOptions.reason);
    if (reason !== undefined) event.reason = reason;
    events.push(event);
    openStack.push(event.spanId);

    let ended = false;
    return {
      spanId: event.spanId,
      end: (outcome: PerfOutcome = "unknown", endOptions: PerfEndOptions = {}) => {
        // A duplicate end must not double-count or rewrite the first result.
        if (ended) return;
        ended = true;
        const index = openStack.lastIndexOf(event.spanId);
        if (index >= 0) openStack.splice(index, 1);
        event.outcome = ["ok", "failed", "timeout", "cancelled", "unknown"].includes(
          outcome,
        )
          ? outcome
          : "unknown";
        const endedAt = nowOf(clock);
        event.endedAt = endedAt;
        delete event.open;
        if (event.startedAt !== null && endedAt !== null) {
          event.ms = Math.max(0, endedAt - event.startedAt);
        }
        const count = sanitizeCount(endOptions.count);
        if (count !== undefined) event.count = count;
        const bytes = sanitizeCount(endOptions.bytes);
        if (bytes !== undefined) event.bytes = bytes;
        const reason = sanitizeReason(endOptions.reason);
        if (reason !== undefined) event.reason = reason;
        const refs = sanitizeRefs(endOptions.refs);
        if (refs !== undefined) event.refs = { ...(event.refs ?? {}), ...refs };
        const metrics = sanitizeMetrics(endOptions.metrics, maxMetrics);
        if (metrics !== undefined) event.metrics = metrics;
      },
    };
  };

  const record = (phase: PerfPhase, recordOptions: PerfRecordOptions = {}): void => {
    if (!enabled || !PHASES.has(phase)) return;
    if (events.length >= maxEvents) {
      dropped += 1;
      return;
    }
    const endedAt = nowOf(clock);
    const supplied = recordOptions.durationMs;
    const measured =
      typeof supplied === "number" && Number.isFinite(supplied)
        ? Math.max(0, supplied)
        : null;
    const startedAt =
      endedAt !== null && measured !== null ? endedAt - measured : endedAt;
    const outcome =
      recordOptions.outcome &&
      ["ok", "failed", "timeout", "cancelled", "unknown"].includes(
        recordOptions.outcome,
      )
        ? recordOptions.outcome
        : "unknown";
    const event: PerfEvent = {
      spanId: `s${nextSpanId}`,
      phase,
      outcome,
      startedAt,
      endedAt,
      ms: endedAt === null ? null : measured,
      exclusiveMs: null,
    };
    nextSpanId += 1;
    const parentSpanId = sanitizeRef(recordOptions.parentSpanId);
    if (parentSpanId !== undefined) event.parentSpanId = parentSpanId;
    const refs = sanitizeRefs(recordOptions.refs);
    if (refs !== undefined) event.refs = refs;
    const reason = sanitizeReason(recordOptions.reason);
    if (reason !== undefined) event.reason = reason;
    const count = sanitizeCount(recordOptions.count);
    if (count !== undefined) event.count = count;
    const bytes = sanitizeCount(recordOptions.bytes);
    if (bytes !== undefined) event.bytes = bytes;
    const metrics = sanitizeMetrics(recordOptions.metrics, maxMetrics);
    if (metrics !== undefined) event.metrics = metrics;
    events.push(event);
  };

  const snapshot = (): PerfDocument => {
    if (!enabled) return emptyDocument(false, clockKind, execution);
    const childrenByParent = new Map<string, PerfEvent[]>();
    for (const event of events) {
      if (event.parentSpanId === undefined) continue;
      const list = childrenByParent.get(event.parentSpanId) ?? [];
      list.push(event);
      childrenByParent.set(event.parentSpanId, list);
    }
    const documentEvents = events.map((event) =>
      toDocumentEvent(event, childrenByParent),
    );
    const document: PerfDocument = {
      version: ORCHESTRATOR_PERF_VERSION,
      enabled: true,
      clockKind,
      events: documentEvents,
      dropped,
      open: documentEvents.filter((event) => event.open === true).length,
    };
    if (execution !== undefined) document.execution = { ...execution };
    return document;
  };

  return {
    enabled,
    clockKind,
    begin,
    record,
    snapshot,
    setExecutionMeta: (patch: Partial<PerfExecutionMeta>) => {
      execution = sanitizeExecutionMeta({
        ...(execution ?? {
          mode: "mixed",
          startupTemperature: "unknown",
          verifiedCompletion: null,
          unsuccessful: false,
        }),
        ...patch,
      });
    },
    reset: () => {
      events.length = 0;
      openStack.length = 0;
      nextSpanId = 1;
      dropped = 0;
    },
  };
}
