/**
 * Opt-in, bounded, redacted local support trace for AppPilot.
 *
 * This module is deliberately disconnected from model-visible tool output. Events carry only
 * closed/bounded codes and aliases; raw handles, paths, titles, text, input streams, pixels and
 * secrets are never stored. It exists for local support diagnostics only.
 */

export const SUPPORT_TRACE_SCHEMA_VERSION = 1 as const;
export const SUPPORT_TRACE_LIMITS = Object.freeze({
  maxEvents: 512,
  maxSerializedBytes: 256 * 1024,
  maxAliases: 128,
  maxString: 128,
});

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;
const BOUNDED = /^[A-Za-z0-9_.:-]{1,128}$/u;
const ALIAS = /^[a-z]+#[0-9]{1,4}$/u;
const ROLES = new Set(["standalone", "build", "plan", "review", "orchestrator", "builder", "user", "director", "system", "unknown"]);
const CATEGORIES = new Set([
  "lifecycle", "startup", "authority", "approval", "reservation", "guardian", "observation",
  "action", "delivery", "verification", "drain", "journal", "failure",
]);
const AUTHORITY = new Set(["allowed", "denied", "unavailable", "not-checked"]);
const RESERVATIONS = new Set(["idle", "acquiring", "reserved", "acting", "verifying", "releasing", "released", "lost", "uncertain"]);
const DELIVERIES = new Set(["none", "not-delivered", "no-input", "delivered", "uncertain"]);
const VERIFICATIONS = new Set(["none", "verified", "failed", "unverified"]);
const DRAINS = new Set(["none", "draining", "complete", "blocked", "uncertain"]);
const WORKER_EXITS = new Set(["none", "exited", "lost", "not-started"]);

export type SupportTraceCategory =
  | "lifecycle" | "startup" | "authority" | "approval" | "reservation" | "guardian" | "observation"
  | "action" | "delivery" | "verification" | "drain" | "journal" | "failure";

export type SupportTraceEventInput = Readonly<{
  offsetMs?: number;
  category: SupportTraceCategory;
  kind: string;
  stage?: string;
  role?: string;
  authority?: "allowed" | "denied" | "unavailable" | "not-checked";
  authorityCode?: string;
  reservation?: "idle" | "acquiring" | "reserved" | "acting" | "verifying" | "releasing" | "released" | "lost" | "uncertain";
  delivery?: "none" | "not-delivered" | "no-input" | "delivered" | "uncertain";
  verification?: "none" | "verified" | "failed" | "unverified";
  drain?: "none" | "draining" | "complete" | "blocked" | "uncertain";
  workerExit?: "none" | "exited" | "lost" | "not-started";
  handleKind?: string;
  handleValue?: string;
  viewRef?: string;
  toolCallId?: string;
  stepId?: string;
  action?: string;
  journalSequence?: number;
  processGeneration?: number;
  grantGeneration?: number;
  code?: string;
  invalidationCause?: string;
  failed?: boolean;
}>;

export type SupportTraceEvent = Readonly<{
  sequence: number;
  offsetMs: number;
  utc: string;
  runId: string;
  attemptId: string;
  buildId: string;
  role: string;
  category: SupportTraceCategory;
  kind: string;
  stage?: string;
  authority?: string;
  authorityCode?: string;
  reservation?: string;
  delivery?: string;
  verification?: string;
  drain?: string;
  workerExit?: string;
  handleAlias?: string;
  viewAlias?: string;
  toolCallId?: string;
  stepId?: string;
  action?: string;
  journalSequence?: number;
  processGeneration?: number;
  grantGeneration?: number;
  code?: string;
  invalidationCause?: string;
  failed?: boolean;
}>;

export type SupportTraceReport = Readonly<{
  schemaVersion: typeof SUPPORT_TRACE_SCHEMA_VERSION;
  enabled: boolean;
  localOnly: true;
  runId: string;
  attemptId: string;
  buildId: string;
  expectedBuildId?: string;
  buildMatches: boolean;
  role: string;
  eventCount: number;
  droppedInvalid: number;
  trimmed: number;
  bounded: Readonly<{ maxEvents: number; maxSerializedBytes: number }>;
  ordered: boolean;
  firstFailure: Readonly<{ category: string; stage: string | null; code: string | null; offsetMs: number }> | null;
  lastValidStage: string | null;
  earliestInvalidationCause: string | null;
  endsAtNoGrantWithoutCause: boolean;
  missing: readonly string[];
  issues: readonly string[];
  ok: boolean;
  events: readonly SupportTraceEvent[];
}>;

export type SupportTraceOptions = Readonly<{
  enabled?: boolean;
  runId: string;
  attemptId?: string;
  toolCallId?: string;
  stepId?: string;
  processGeneration?: number;
  grantGeneration?: number;
  buildId: string;
  expectedBuildId?: string;
  role?: string;
  now?: () => number;
  monotonicNow?: () => number;
  maxEvents?: number;
  maxSerializedBytes?: number;
}>;

export type SupportTraceFixture = Readonly<{
  id: string;
  sessionPrefix: string;
  description: string;
  build: Readonly<{ actual: string; expected: string }>;
  role?: string;
  requiredKinds?: readonly string[];
  events: readonly SupportTraceEventInput[];
}>;

const has = (set: ReadonlySet<string>, value: unknown): value is string => typeof value === "string" && set.has(value);
const boundedString = (value: unknown): value is string => typeof value === "string" && BOUNDED.test(value);
const codeString = (value: unknown): value is string => typeof value === "string" && CODE.test(value);
const positiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const aliasString = (value: unknown): value is string => typeof value === "string" && ALIAS.test(value);

/** Per-trace opaque aliases for raw handles/identifiers. The raw value is never stored. */
export class SupportHandleAliases {
  readonly #map = new Map<string, string>();
  readonly #max: number;
  constructor(max = SUPPORT_TRACE_LIMITS.maxAliases) { this.#max = max; }
  alias(kind: string, raw: string): string | undefined {
    if (!boundedString(kind) || typeof raw !== "string" || raw.length === 0 || raw.length > 512) return undefined;
    const key = `${kind}\u0000${raw}`;
    const existing = this.#map.get(key);
    if (existing) return existing;
    if (this.#map.size >= this.#max) return undefined;
    let index = 1;
    const prefix = kind.toLowerCase().replace(/[^a-z]/gu, "") || "id";
    while ([...this.#map.values()].includes(`${prefix}#${index}`)) index += 1;
    const alias = `${prefix}#${index}`;
    this.#map.set(key, alias);
    return alias;
  }
  size(): number { return this.#map.size; }
}

export class AppPilotSupportTrace {
  readonly #enabled: boolean;
  readonly #runId: string;
  readonly #attemptId: string;
  readonly #toolCallId: string | undefined;
  readonly #stepId: string | undefined;
  readonly #processGeneration: number | undefined;
  readonly #grantGeneration: number | undefined;
  readonly #buildId: string;
  readonly #expectedBuildId: string | undefined;
  readonly #role: string;
  readonly #now: () => number;
  readonly #mono: () => number;
  readonly #startMono: number;
  readonly #maxEvents: number;
  readonly #maxSerializedBytes: number;
  readonly #events: SupportTraceEvent[] = [];
  readonly #aliases: SupportHandleAliases;
  #lastOffset = -1;
  #droppedInvalid = 0;
  #trimmed = 0;

  constructor(options: SupportTraceOptions) {
    if (!options || !boundedString(options.runId) || !boundedString(options.buildId)) throw new TypeError("support trace requires bounded runId and buildId");
    this.#enabled = options.enabled === true;
    this.#runId = options.runId;
    this.#attemptId = options.attemptId && boundedString(options.attemptId) ? options.attemptId : "attempt";
    this.#toolCallId = options.toolCallId && boundedString(options.toolCallId) ? options.toolCallId : undefined;
    this.#stepId = options.stepId && boundedString(options.stepId) ? options.stepId : undefined;
    this.#processGeneration = positiveInt(options.processGeneration) ? options.processGeneration : undefined;
    this.#grantGeneration = positiveInt(options.grantGeneration) ? options.grantGeneration : undefined;
    this.#buildId = options.buildId;
    this.#expectedBuildId = options.expectedBuildId && boundedString(options.expectedBuildId) ? options.expectedBuildId : undefined;
    this.#role = options.role && ROLES.has(options.role) ? options.role : "unknown";
    this.#now = options.now ?? (() => Date.now());
    this.#mono = options.monotonicNow ?? (() => performance.now());
    this.#startMono = this.#mono();
    this.#maxEvents = positiveInt(options.maxEvents) ? Math.min(options.maxEvents, 4096) : SUPPORT_TRACE_LIMITS.maxEvents;
    this.#maxSerializedBytes = positiveInt(options.maxSerializedBytes) ? Math.min(options.maxSerializedBytes, 4 * 1024 * 1024) : SUPPORT_TRACE_LIMITS.maxSerializedBytes;
    this.#aliases = new SupportHandleAliases();
  }

  get enabled(): boolean { return this.#enabled; }
  get eventCount(): number { return this.#events.length; }
  handleAlias(kind: string, raw: string): string | undefined { return this.#aliases.alias(kind, raw); }
  viewAlias(raw: string): string | undefined { return this.#aliases.alias("view", raw); }

  record(input: SupportTraceEventInput): SupportTraceEvent | undefined {
    if (!this.#enabled) return undefined;
    const normalized = this.#normalize(input);
    if (!normalized) { this.#droppedInvalid += 1; return undefined; }
    this.#events.push(normalized);
    this.#enforceBounds();
    return normalized;
  }

  #normalize(input: SupportTraceEventInput): SupportTraceEvent | undefined {
    if (!input || !has(CATEGORIES, input.category) || !codeString(input.kind)) return undefined;
    if (input.stage !== undefined && !codeString(input.stage)) return undefined;
    if (input.role !== undefined && !has(ROLES, input.role)) return undefined;
    if (input.authority !== undefined && !has(AUTHORITY, input.authority)) return undefined;
    if (input.authorityCode !== undefined && !codeString(input.authorityCode)) return undefined;
    if (input.reservation !== undefined && !has(RESERVATIONS, input.reservation)) return undefined;
    if (input.delivery !== undefined && !has(DELIVERIES, input.delivery)) return undefined;
    if (input.verification !== undefined && !has(VERIFICATIONS, input.verification)) return undefined;
    if (input.drain !== undefined && !has(DRAINS, input.drain)) return undefined;
    if (input.workerExit !== undefined && !has(WORKER_EXITS, input.workerExit)) return undefined;
    if (input.action !== undefined && !boundedString(input.action)) return undefined;
    if (input.toolCallId !== undefined && !boundedString(input.toolCallId)) return undefined;
    if (input.stepId !== undefined && !boundedString(input.stepId)) return undefined;
    if (input.code !== undefined && !codeString(input.code)) return undefined;
    if (input.invalidationCause !== undefined && !codeString(input.invalidationCause)) return undefined;
    let offset: number;
    if (input.offsetMs !== undefined) {
      if (typeof input.offsetMs !== "number" || !Number.isFinite(input.offsetMs) || input.offsetMs < 0 || input.offsetMs > 7 * 24 * 3600 * 1000) return undefined;
      // Explicit fixture offsets are preserved so out-of-order arrival is detectable.
      offset = Math.floor(input.offsetMs);
    } else {
      const raw = Math.max(0, this.#mono() - this.#startMono);
      offset = Math.max(this.#lastOffset, Math.floor(raw));
    }
    this.#lastOffset = Math.max(this.#lastOffset, offset);
    const handleAlias = input.handleKind && input.handleValue ? this.#aliases.alias(input.handleKind, input.handleValue) : undefined;
    if (input.handleKind && !handleAlias) return undefined;
    const viewAlias = input.viewRef ? this.#aliases.alias("view", input.viewRef) : undefined;
    if (input.viewRef && !viewAlias) return undefined;
    const event: SupportTraceEvent = Object.freeze({
      sequence: this.#events.length === 0 ? 1 : (this.#events[this.#events.length - 1]!.sequence + 1),
      offsetMs: offset,
      utc: new Date(this.#now() + offset).toISOString(),
      runId: this.#runId,
      attemptId: this.#attemptId,
      buildId: this.#buildId,
      role: input.role && ROLES.has(input.role) ? input.role : this.#role,
      category: input.category,
      kind: input.kind,
      ...(codeString(input.stage) ? { stage: input.stage } : {}),
      ...(has(AUTHORITY, input.authority) ? { authority: input.authority } : {}),
      ...(codeString(input.authorityCode) ? { authorityCode: input.authorityCode } : {}),
      ...(has(RESERVATIONS, input.reservation) ? { reservation: input.reservation } : {}),
      ...(has(DELIVERIES, input.delivery) ? { delivery: input.delivery } : {}),
      ...(has(VERIFICATIONS, input.verification) ? { verification: input.verification } : {}),
      ...(has(DRAINS, input.drain) ? { drain: input.drain } : {}),
      ...(has(WORKER_EXITS, input.workerExit) ? { workerExit: input.workerExit } : {}),
      ...(handleAlias ? { handleAlias } : {}),
      ...(viewAlias ? { viewAlias } : {}),
      ...(input.toolCallId && boundedString(input.toolCallId) ? { toolCallId: input.toolCallId } : this.#toolCallId ? { toolCallId: this.#toolCallId } : {}),
      ...(input.stepId && boundedString(input.stepId) ? { stepId: input.stepId } : this.#stepId ? { stepId: this.#stepId } : {}),
      ...(boundedString(input.action) ? { action: input.action } : {}),
      ...(positiveInt(input.journalSequence) ? { journalSequence: input.journalSequence } : {}),
      ...(positiveInt(input.processGeneration) ? { processGeneration: input.processGeneration } : this.#processGeneration ? { processGeneration: this.#processGeneration } : {}),
      ...(positiveInt(input.grantGeneration) ? { grantGeneration: input.grantGeneration } : this.#grantGeneration ? { grantGeneration: this.#grantGeneration } : {}),
      ...(codeString(input.code) ? { code: input.code } : {}),
      ...(codeString(input.invalidationCause) ? { invalidationCause: input.invalidationCause } : {}),
      ...(typeof input.failed === "boolean" ? { failed: input.failed } : {}),
    });
    if (event.handleAlias && !aliasString(event.handleAlias)) return undefined;
    if (event.viewAlias && !aliasString(event.viewAlias)) return undefined;
    return event;
  }

  #enforceBounds(): void {
    while (this.#events.length > this.#maxEvents || (this.#events.length > 0 && Buffer.byteLength(JSON.stringify(this.#events), "utf8") > this.#maxSerializedBytes)) {
      this.#events.shift();
      this.#trimmed += 1;
    }
  }

  report(requiredKinds: readonly string[] = []): SupportTraceReport {
    const enabled = this.#enabled;
    const ordered = this.#events.every((event, index) => index === 0 || event.offsetMs >= this.#events[index - 1]!.offsetMs);
    let firstFailure: SupportTraceReport["firstFailure"] = null;
    let lastValidStage: string | null = null;
    let earliestInvalidationCause: string | null = null;
    for (const event of this.#events) {
      if (event.invalidationCause && earliestInvalidationCause === null) earliestInvalidationCause = event.invalidationCause;
      if (!firstFailure && (event.failed === true || event.category === "failure" || event.authority === "denied" || event.delivery === "uncertain")) {
        firstFailure = Object.freeze({ category: event.category, stage: event.stage ?? null, code: event.code ?? event.authorityCode ?? null, offsetMs: event.offsetMs });
      }
      if (event.stage && event.failed !== true && event.category !== "failure") lastValidStage = event.stage;
    }
    const knownKinds = new Set(this.#events.map(event => event.kind));
    const missing = requiredKinds.filter(kind => codeString(kind) && !knownKinds.has(kind));
    const last = this.#events[this.#events.length - 1];
    const endsAtNoGrant = !!last && (last.code === "NO_LIVE_GRANT" || last.authorityCode === "NO_LIVE_GRANT" || last.kind === "NO_LIVE_GRANT" || last.stage === "no-grant");
    const endsAtNoGrantWithoutCause = endsAtNoGrant && earliestInvalidationCause === null;
    const buildMatches = this.#expectedBuildId === undefined || this.#expectedBuildId === this.#buildId;
    const issues: string[] = [];
    if (!enabled) issues.push("TRACE_DISABLED");
    if (!buildMatches) issues.push("BUILD_MISMATCH");
    if (!ordered) issues.push("EVENTS_OUT_OF_ORDER");
    if (missing.length) issues.push("MISSING_REQUIRED_EVENTS");
    if (endsAtNoGrantWithoutCause) issues.push("NO_GRANT_WITHOUT_EARLIEST_INVALIDATION_CAUSE");
    return Object.freeze({
      schemaVersion: SUPPORT_TRACE_SCHEMA_VERSION,
      enabled,
      localOnly: true,
      runId: this.#runId,
      attemptId: this.#attemptId,
      buildId: this.#buildId,
      ...(this.#expectedBuildId ? { expectedBuildId: this.#expectedBuildId } : {}),
      buildMatches,
      role: this.#role,
      eventCount: this.#events.length,
      droppedInvalid: this.#droppedInvalid,
      trimmed: this.#trimmed,
      bounded: Object.freeze({ maxEvents: this.#maxEvents, maxSerializedBytes: this.#maxSerializedBytes }),
      ordered,
      firstFailure,
      lastValidStage,
      earliestInvalidationCause,
      endsAtNoGrantWithoutCause,
      missing: Object.freeze([...missing]),
      issues: Object.freeze(issues),
      ok: enabled && buildMatches && ordered && missing.length === 0 && !endsAtNoGrantWithoutCause,
      events: Object.freeze([...this.#events]),
    });
  }
}

/** Local support JSON only. Never pass this to a model-visible tool result. */
export function formatSupportTraceForLocalFile(report: SupportTraceReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/** Replay one minimal event fixture through the same normalization/reporting path. */
export function replaySupportTraceFixture(fixture: SupportTraceFixture, baseUtcMs = 0): SupportTraceReport {
  if (!fixture || !boundedString(fixture.id) || !fixture.build || !Array.isArray(fixture.events)) throw new TypeError("invalid support trace fixture");
  const trace = new AppPilotSupportTrace({
    enabled: true,
    runId: `fixture-${fixture.id}`.slice(0, 128),
    attemptId: "attempt",
    buildId: fixture.build.actual,
    expectedBuildId: fixture.build.expected,
    role: fixture.role && ROLES.has(fixture.role) ? fixture.role : "standalone",
    now: () => baseUtcMs,
    monotonicNow: () => 0,
  });
  for (const event of fixture.events) trace.record(event);
  return trace.report(fixture.requiredKinds ?? []);
}

/** Human-only local diagnostics archive: bounded retention, redacted reports only. */
export const SUPPORT_DIAGNOSTICS_RETENTION = 5 as const;
export class SupportDiagnosticsStore {
  readonly #reports: SupportTraceReport[] = [];
  readonly #max: number;
  constructor(max: number = SUPPORT_DIAGNOSTICS_RETENTION) { this.#max = Math.max(1, Math.min(max, 16)); }
  append(report: SupportTraceReport): void {
    if (!report || typeof report !== "object") return;
    this.#reports.push(Object.freeze({ ...report, events: Object.freeze([...report.events]) }));
    while (this.#reports.length > this.#max) this.#reports.shift();
  }
  size(): number { return this.#reports.length; }
  last(): SupportTraceReport | undefined { return this.#reports[this.#reports.length - 1]; }
  exportLast(): Readonly<{ schemaVersion: 2; localOnly: true; retainedReports: number; report: SupportTraceReport | null }> {
    return Object.freeze({ schemaVersion: 2 as const, localOnly: true as const, retainedReports: this.#reports.length, report: this.last() ?? null });
  }
}
/** Redacted local diagnostics export for a human command; never a model tool result. */
export function formatSupportDiagnosticsLast(store: SupportDiagnosticsStore): string {
  return `${JSON.stringify(store.exportLast(), null, 2)}\n`;
}
