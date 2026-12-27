/**
 * Workflow Extension — pure provider-route health and outage facts.
 *
 * Separates parent and Builder route failures from execution status. It keeps
 * only bounded sanitized facts (role, route, class/status, time and decision
 * identity), never raw gateway payloads or prompts. Redraws, idle signals and
 * message submissions never clear a finalized outage; only a real successful
 * request/child round on that route (or a route change) does.
 */

import { sanitizeRecoveryText } from "./recovery-state.ts";

export const PROVIDER_HEALTH_VERSION = 1 as const;

export type ProviderFailureKind =
  | "rate_limit"
  | "transient_5xx"
  | "connection"
  | "quota"
  | "auth"
  | "model_missing"
  | "context_overflow"
  | "interrupted"
  | "code"
  | "unknown";

export interface ProviderFailureClassification {
  kind: ProviderFailureKind;
  /** Provider/service failure as opposed to a local code/user interrupt. */
  provider: boolean;
  status?: number;
  retryable: boolean;
  /** Reliable retry-after hint parsed from headers/body, when present. */
  retryAfterMs?: number;
  /** Bounded, sanitized class label; never raw body text. */
  label: string;
}

export interface ProviderRouteRef {
  provider: string;
  model: string;
}

export interface ProviderFailureRecord {
  role: "parent" | "builder";
  route: string;
  kind: ProviderFailureKind;
  status?: number;
  at: number;
  /** Final exhaustion timestamp; absence means only a candidate error. */
  exhaustedAt?: number;
  retryAfterMs?: number;
  decisionKey?: string;
  attemptId?: string;
  rowRef?: string;
  runId?: string;
  /** Bounded sanitized summary; never raw JSON/HTML. */
  summary: string;
}

export interface ProviderPendingDecision {
  key: string;
  runId: string;
  rowRef: string;
  attemptId: string;
  revision: number;
  outcome: string;
  parkedAt: number;
  reason: "provider_unavailable";
}

export interface ProviderHealthState {
  version: typeof PROVIDER_HEALTH_VERSION;
  routes: Record<
    string,
    {
      parent?: ProviderFailureRecord;
      builder?: ProviderFailureRecord;
    }
  >;
  pendingDecision?: ProviderPendingDecision;
  notified: Record<string, number>;
  /** Per-request candidate/active parent request (transient, not serialized). */
  parentRequest?: {
    requestId: string;
    route: string;
    decisionKey?: string;
    candidate?: ProviderFailureRecord;
    startedAt: number;
  };
}

export function createProviderHealthState(): ProviderHealthState {
  return { version: PROVIDER_HEALTH_VERSION, routes: {}, notified: {} };
}

export function routeRefKey(route: ProviderRouteRef | string | undefined): string {
  if (typeof route === "string") return route;
  if (!route) return "unknown/unknown";
  return `${route.provider || "unknown"}/${route.model || "unknown"}`;
}

export function modelRouteRef(model: unknown): ProviderRouteRef {
  if (!model || typeof model !== "object") {
    return { provider: "unknown", model: "unknown" };
  }
  const raw = model as Record<string, unknown>;
  const provider =
    typeof raw.provider === "string" && raw.provider.trim()
      ? raw.provider.trim()
      : "unknown";
  const modelId =
    typeof raw.id === "string" && raw.id.trim()
      ? raw.id.trim()
      : typeof raw.model === "string" && raw.model.trim()
        ? raw.model.trim()
        : typeof raw.modelId === "string" && raw.modelId.trim()
          ? raw.modelId.trim()
          : "unknown";
  return { provider, model: modelId };
}

function parseStatus(text: string): number | undefined {
  const explicit =
    /\b(?:http|status|error)\s*[:=]?\s*(4\d\d|5\d\d)\b/i.exec(text)?.[1] ??
    /\b(401|403|404|408|409|422|429|500|502|503|504)\b/.exec(text)?.[1];
  return explicit ? Number(explicit) : undefined;
}

function parseRetryAfterMs(text: string): number | undefined {
  const ms = /\bretry[-_ ]?after\b[^\d]{0,20}(\d+)\s*(ms|milliseconds?)\b/i.exec(text);
  if (ms) {
    const value = Number(ms[1]);
    if (Number.isFinite(value) && value >= 0) return Math.min(value, 300_000);
  }
  const sec = /\bretry[-_ ]?after\b[^\d]{0,20}(\d+)\s*(s|sec|seconds?)?\b/i.exec(text);
  if (sec) {
    const value = Number(sec[1]);
    if (Number.isFinite(value) && value >= 0) return Math.min(value * 1_000, 300_000);
  }
  return undefined;
}

/**
 * Classify one error message from the parent or a Builder. Structured HTTP
 * status cues win; text only chooses a bounded class label.
 */
export function classifyProviderFailure(input: {
  message?: unknown;
  aborted?: boolean;
  failureKind?: unknown;
}): ProviderFailureClassification {
  const raw =
    typeof input.message === "string"
      ? input.message
      : input.message instanceof Error
        ? input.message.message
        : "";
  const text = sanitizeRecoveryText(raw, 1_000);
  const status = parseStatus(text);
  const retryAfterMs = parseRetryAfterMs(text);

  if (input.aborted === true || /request aborted|user abort|\baborted\b/i.test(text)) {
    return { kind: "interrupted", provider: false, retryable: true, label: "request interrupted" };
  }
  const quota =
    /quota|usage limit|plan limit|limit resets?|insufficient[_ ]quota|billing|credit/i.test(text);
  if (quota || status === 402) {
    return {
      kind: "quota",
      provider: true,
      ...(status === undefined ? {} : { status }),
      retryable: false,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      label: status ? `${status} quota exhausted` : "quota exhausted",
    };
  }
  const auth =
    status === 401 ||
    status === 403 ||
    /invalid[ _-]?api[ _-]?key|unauthorized|forbidden|authentication|permission denied|missing api key/i.test(text);
  if (auth) {
    return {
      kind: "auth",
      provider: true,
      ...(status === undefined ? {} : { status }),
      retryable: false,
      label: status ? `${status} authentication failed` : "authentication failed",
    };
  }
  const modelMissing =
    /model_not_found|unknown model|model[^\n]{0,80}(not found|does not exist|unavailable)/i.test(text) ||
    (status === 404 && /model/i.test(text));
  if (modelMissing) {
    return {
      kind: "model_missing",
      provider: true,
      ...(status === undefined ? {} : { status }),
      retryable: false,
      label: status ? `${status} model unavailable` : "model unavailable",
    };
  }
  const contextOverflow =
    /context[ _-]?length[ _-]?exceeded|maximum context|context window|too many tokens|prompt is too long/i.test(text);
  if (contextOverflow) {
    return {
      kind: "context_overflow",
      provider: true,
      ...(status === undefined ? {} : { status }),
      retryable: false,
      label: "context overflow",
    };
  }
  if (status === 429 || /rate[ _-]?limit|too many requests|queue_full|queue full/i.test(text)) {
    return {
      kind: "rate_limit",
      provider: true,
      ...(status === undefined ? { status: 429 } : { status }),
      retryable: true,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      label: `${status ?? 429} rate limited`,
    };
  }
  if (status !== undefined && status >= 500 && status <= 599) {
    return {
      kind: "transient_5xx",
      provider: true,
      status,
      retryable: true,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      label: `${status} service unavailable`,
    };
  }
  if (
    /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|network error|socket hang up|stream (closed|error)|overloaded|temporarily unavailable|service unavailable/i.test(
      text,
    )
  ) {
    return {
      kind: "connection",
      provider: true,
      ...(status === undefined ? {} : { status }),
      retryable: true,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      label: status ? `${status} connection failure` : "connection failure",
    };
  }
  if (/provider retry budget exhausted|provider error/i.test(text)) {
    return {
      kind: "transient_5xx",
      provider: true,
      ...(status === undefined ? {} : { status }),
      retryable: true,
      label: status ? `${status} provider unavailable` : "provider unavailable",
    };
  }
  if (/failed to reach|upstream|bad gateway/i.test(text)) {
    return {
      kind: "connection",
      provider: true,
      retryable: true,
      label: "provider unavailable",
    };
  }
  if (text.trim() === "") {
    return { kind: "unknown", provider: false, retryable: false, label: "provider error" };
  }
  return { kind: "code", provider: false, retryable: false, label: "local error" };
}

function boundedRecord(input: {
  role: "parent" | "builder";
  route: string;
  classification: ProviderFailureClassification;
  at: number;
  final?: boolean;
  decisionKey?: string;
  attemptId?: string;
  rowRef?: string;
  runId?: string;
}): ProviderFailureRecord {
  return {
    role: input.role,
    route: input.route,
    kind: input.classification.kind,
    ...(input.classification.status === undefined
      ? {}
      : { status: input.classification.status }),
    at: input.at,
    ...(input.final ? { exhaustedAt: input.at } : {}),
    ...(input.classification.retryAfterMs === undefined
      ? {}
      : { retryAfterMs: input.classification.retryAfterMs }),
    ...(input.decisionKey ? { decisionKey: input.decisionKey } : {}),
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    ...(input.rowRef ? { rowRef: input.rowRef } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    summary: input.classification.label,
  };
}

export function beginParentRequest(
  state: ProviderHealthState,
  input: { requestId: string; route: string; decisionKey?: string; at: number },
): void {
  state.parentRequest = {
    requestId: input.requestId,
    route: input.route,
    ...(input.decisionKey ? { decisionKey: input.decisionKey } : {}),
    startedAt: input.at,
  };
}

/**
 * Capture a candidate error at turn end. A later successful turn for the same
 * request replaces it before finalization; it never finalizes on its own.
 */
export function noteParentTurnCandidate(
  state: ProviderHealthState,
  input: {
    requestId?: string;
    route?: string;
    outcome?: string;
    message?: unknown;
    aborted?: boolean;
    at: number;
    decisionKey?: string;
  },
): void {
  const current = state.parentRequest;
  if (input.requestId && current && current.requestId !== input.requestId) return;
  const route = input.route ?? current?.route ?? "unknown/unknown";
  if (!current) {
    state.parentRequest = {
      requestId: input.requestId ?? `req-${input.at}`,
      route,
      ...(input.decisionKey ? { decisionKey: input.decisionKey } : {}),
      startedAt: input.at,
    };
  }
  const request = state.parentRequest!;
  if (input.outcome === "completed" && !input.aborted) {
    request.candidate = undefined;
    return;
  }
  const cls = classifyProviderFailure({
    message: input.message ?? "",
    aborted: input.aborted === true,
  });
  if (!cls.provider || cls.kind === "interrupted") return;
  request.candidate = boundedRecord({
    role: "parent",
    route,
    classification: cls,
    at: input.at,
    final: false,
    ...(request.decisionKey ? { decisionKey: request.decisionKey } : {}),
  });
}

/** Finalize a parent request at settlement (or definitive failure). */
export function settleParentRequest(
  state: ProviderHealthState,
  input: {
    requestId?: string;
    aborted?: boolean;
    outcome?: string;
    message?: unknown;
    at: number;
  },
): ProviderFailureRecord | undefined {
  const request = state.parentRequest;
  if (!request) return undefined;
  if (input.requestId && request.requestId !== input.requestId) return undefined;
  const candidate = request.candidate;
  state.parentRequest = undefined;
  if (input.aborted === true) return undefined;
  if (input.outcome === "completed") {
    clearProviderRouteFailure(state, "parent", request.route);
    return undefined;
  }
  if (!candidate) {
    if (input.outcome !== "error") return undefined;
    const cls = classifyProviderFailure({ message: input.message });
    if (!cls.provider || cls.kind === "interrupted") return undefined;
    const finalized = boundedRecord({
      role: "parent",
      route: request.route,
      classification: cls,
      at: input.at,
      final: true,
      ...(request.decisionKey ? { decisionKey: request.decisionKey } : {}),
    });
    state.routes[request.route] = {
      ...(state.routes[request.route] ?? {}),
      parent: finalized,
    };
    return finalized;
  }
  const finalized = { ...candidate, exhaustedAt: input.at };
  state.routes[request.route] = {
    ...(state.routes[request.route] ?? {}),
    parent: finalized,
  };
  return finalized;
}

/** One selected parent success is evidence for that route only. */
export function noteParentSuccess(
  state: ProviderHealthState,
  input: { route?: string; at: number; decisionKey?: string },
): void {
  const route = input.route ?? state.parentRequest?.route;
  if (route) clearProviderRouteFailure(state, "parent", route);
  if (
    state.pendingDecision &&
    (!input.decisionKey || state.pendingDecision.key === input.decisionKey)
  ) {
    state.pendingDecision = undefined;
  }
}

export function noteBuilderFailure(
  state: ProviderHealthState,
  input: {
    route: string;
    message?: unknown;
    failureKind?: unknown;
    at: number;
    attemptId?: string;
    rowRef?: string;
    runId?: string;
    decisionKey?: string;
  },
): ProviderFailureRecord | undefined {
  const cls = classifyProviderFailure({
    message: input.message,
    failureKind: input.failureKind,
  });
  if (!cls.provider || cls.kind === "interrupted") return undefined;
  const record = boundedRecord({
    role: "builder",
    route: input.route,
    classification: cls,
    at: input.at,
    final: true,
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    ...(input.rowRef ? { rowRef: input.rowRef } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.decisionKey ? { decisionKey: input.decisionKey } : {}),
  });
  state.routes[input.route] = {
    ...(state.routes[input.route] ?? {}),
    builder: record,
  };
  return record;
}

export function clearProviderRouteFailure(
  state: ProviderHealthState,
  role: "parent" | "builder",
  route: string,
): void {
  const entry = state.routes[route];
  if (!entry) return;
  if (role === "parent") {
    delete entry.parent;
    // A shared parent success on this exact route is also recovery evidence
    // for the route; keep Builder-specific history out of status only if no
    // builder failure remains. Builder failures are cleared by a real child
    // success, not a parent answer.
  } else {
    delete entry.builder;
  }
  if (!entry.parent && !entry.builder) delete state.routes[route];
}

export function routeFailureFor(
  state: ProviderHealthState,
  route: string,
  role?: "parent" | "builder",
): ProviderFailureRecord | undefined {
  const entry = state.routes[route];
  if (!entry) return undefined;
  if (role === "parent") return entry.parent ?? entry.builder;
  if (role === "builder") return entry.builder ?? entry.parent;
  return entry.parent ?? entry.builder;
}

export interface ProviderAdmission {
  allowed: boolean;
  status: "available" | "cooldown" | "blocked" | "parked";
  reason: string;
  failure?: ProviderFailureRecord;
}

/** Bounded default cooldown when the provider did not send retry-after. */
export const PROVIDER_TRANSIENT_COOLDOWN_MS = 30_000;

export function providerAdmission(
  state: ProviderHealthState,
  input: {
    role: "parent" | "builder";
    route: string;
    now: number;
    /** Automatic wakes/reminders are suppressed on any finalized failure. */
    automatic?: boolean;
    /** One deliberate explicit recovery attempt after the wait is allowed. */
    explicit?: boolean;
  },
): ProviderAdmission {
  if (input.automatic === true && state.pendingDecision) {
    const pendingFailure = routeFailureFor(state, input.route, input.role);
    return {
      allowed: false,
      status: "parked",
      reason: `Automatic wake parked: pending decision ${state.pendingDecision.key} waits for a supported recovery.`,
      ...(pendingFailure ? { failure: pendingFailure } : {}),
    };
  }
  const failure = routeFailureFor(state, input.route, input.role);
  if (!failure || failure.exhaustedAt === undefined) {
    return { allowed: true, status: "available", reason: "route healthy" };
  }
  const terminalKind =
    failure.kind === "quota" ||
    failure.kind === "auth" ||
    failure.kind === "model_missing" ||
    failure.kind === "context_overflow";
  if (terminalKind) {
    return {
      allowed: false,
      status: "blocked",
      reason: `Provider unavailable (${failure.summary}) on ${failure.route}; switch/fix the route before trying again.`,
      failure,
    };
  }
  const cooldownUntil =
    (failure.exhaustedAt ?? failure.at) +
    (failure.retryAfterMs ?? PROVIDER_TRANSIENT_COOLDOWN_MS);
  if (input.automatic === true) {
    if (state.pendingDecision) {
      return {
        allowed: false,
        status: "parked",
        reason: `Automatic wake parked: pending decision ${state.pendingDecision.key} waits for a supported recovery.`,
        failure,
      };
    }
    return {
      allowed: false,
      status: "blocked",
      reason: `Automatic wake suppressed: provider route ${failure.route} failed (${failure.summary}).`,
      failure,
    };
  }
  if (input.now < cooldownUntil) {
    const left = Math.ceil((cooldownUntil - input.now) / 1_000);
    return {
      allowed: false,
      status: "cooldown",
      reason: `Provider route ${failure.route} failed (${failure.summary}); retry after ${left}s.`,
      failure,
    };
  }
  // A deliberate explicit recovery attempt is allowed after the cooldown;
  // admission does not clear the failure until a real success is observed.
  return {
    allowed: true,
    status: "available",
    reason: "cooldown elapsed; one explicit attempt allowed",
    failure,
  };
}

export function parkProviderDecision(
  state: ProviderHealthState,
  input: ProviderPendingDecision,
): ProviderPendingDecision {
  state.pendingDecision = input;
  return input;
}

export function clearPendingProviderDecision(
  state: ProviderHealthState,
  key?: string,
): void {
  if (!state.pendingDecision) return;
  if (key && state.pendingDecision.key !== key) return;
  state.pendingDecision = undefined;
}

export function providerIncidentKey(
  failure: Pick<ProviderFailureRecord, "role" | "route" | "kind" | "status" | "attemptId" | "runId">,
): string {
  return [
    failure.role,
    failure.route,
    failure.kind,
    failure.status ?? "none",
    failure.runId ?? "none",
    failure.attemptId ?? "none",
  ].join("|");
}

export function shouldNotifyProviderIncident(
  state: ProviderHealthState,
  failure: ProviderFailureRecord,
  now: number,
): boolean {
  const key = providerIncidentKey(failure);
  const last = state.notified[key];
  if (last !== undefined && now - last < 3_600_000) return false;
  state.notified[key] = now;
  return true;
}

/** Bounded local status line for the shared outage fixture. */
export function providerStatusFacts(
  state: ProviderHealthState,
  input: { route: string; now: number; childPhase?: string; role?: "parent" | "builder" },
): {
  unavailable: boolean;
  role: "parent" | "parent_builder_shared" | "builder";
  kind: ProviderFailureKind;
  status?: number;
  route: string;
  label: string;
} | undefined {
  const route = input.route;
  const entry = state.routes[route];
  if (!entry) return undefined;
  const parent = entry.parent;
  const builder = entry.builder;
  const failure =
    input.role === "builder"
      ? builder ?? parent
      : input.role === "parent"
        ? parent ?? builder
        : parent ?? builder;
  if (!failure || failure.exhaustedAt === undefined) return undefined;
  const shared = Boolean(parent && builder) || Boolean(builder);
  if (!failure.retryAfterMs && failure.kind === "transient_5xx") {
    // still unavailable until a success/route change even if cooldown passed
  }
  const role =
    parent && builder ? "parent_builder_shared" : builder && input.role !== "parent" ? "builder" : "parent";
  return {
    unavailable: true,
    role,
    kind: failure.kind,
    ...(failure.status === undefined ? {} : { status: failure.status }),
    route,
    label: failure.summary,
  };
}

export function providerUnavailableLine(input: {
  status?: number;
  kind?: ProviderFailureKind;
  rowRef?: string;
  childRunning?: boolean;
  shared?: boolean;
  roundsUsed?: number;
  roundsMax?: number;
  lastProductiveRound?: number;
}): string {
  const statusLabel = input.status
    ? String(input.status)
    : input.kind === "quota"
      ? "quota"
      : input.kind === "auth"
        ? "auth"
        : "unavailable";
  if (input.shared || !input.childRunning) {
    const parts = [
      `Provider unavailable (${statusLabel})`,
      input.rowRef ? `Row ${input.rowRef} interrupted` : "No live Builder",
      input.childRunning ? "Builder still running" : "No Builder running",
    ];
    return parts.join(" · ");
  }
  return "Parent unavailable";
}

export function providerLocalControlLine(input: {
  route?: string;
  summary?: string;
  roundsUsed?: number;
  roundsMax?: number;
  lastProductiveRound?: number;
}): string {
  const parts: string[] = [];
  if (input.roundsMax !== undefined && input.roundsMax > 0) {
    parts.push(`${input.roundsUsed ?? 0}/${input.roundsMax} rounds used`);
  }
  if (input.lastProductiveRound !== undefined) {
    parts.push(`Last work in round ${input.lastProductiveRound}`);
  }
  parts.push("Use /orchestrator status for recovery");
  return parts.join(" · ");
}

/** Bounded notice for one provider incident; never echoes raw gateway text. */
export function providerIncidentNotice(input: {
  failure: ProviderFailureRecord;
  roundsUsed?: number;
  roundsMax?: number;
  lastProductiveRound?: number;
  builderActive?: boolean;
}): string {
  const control = providerLocalControlLine({
    ...(input.roundsUsed === undefined ? {} : { roundsUsed: input.roundsUsed }),
    ...(input.roundsMax === undefined ? {} : { roundsMax: input.roundsMax }),
    ...(input.lastProductiveRound === undefined
      ? {}
      : { lastProductiveRound: input.lastProductiveRound }),
  });
  return `${input.failure.role === "parent" ? "Parent" : "Builder"} provider failed on ${input.failure.route} (${input.failure.summary}). ${input.builderActive ? "The live Builder is preserved." : "No automatic wake will retry this failed route."} ${control}`;
}

export function boundProviderHealthState(
  state: ProviderHealthState,
): ProviderHealthState {
  const routes: ProviderHealthState["routes"] = {};
  for (const [route, entry] of Object.entries(state.routes).slice(0, 16)) {
    const clean = (record: ProviderFailureRecord | undefined) =>
      record
        ? {
            ...record,
            route: sanitizeRecoveryText(record.route, 160),
            summary: sanitizeRecoveryText(record.summary, 160),
            ...(record.decisionKey
              ? { decisionKey: sanitizeRecoveryText(record.decisionKey, 160) }
              : {}),
            ...(record.attemptId
              ? { attemptId: sanitizeRecoveryText(record.attemptId, 160) }
              : {}),
            ...(record.rowRef
              ? { rowRef: sanitizeRecoveryText(record.rowRef, 80) }
              : {}),
            ...(record.runId ? { runId: sanitizeRecoveryText(record.runId, 160) } : {}),
          }
        : undefined;
    const parent = clean(entry.parent);
    const builder = clean(entry.builder);
    if (parent || builder) routes[route] = { ...(parent ? { parent } : {}), ...(builder ? { builder } : {}) };
  }
  const notified: Record<string, number> = {};
  for (const [key, at] of Object.entries(state.notified).slice(-32)) {
    notified[sanitizeRecoveryText(key, 240)] = at;
  }
  const pending = state.pendingDecision
    ? {
        ...state.pendingDecision,
        runId: sanitizeRecoveryText(state.pendingDecision.runId, 160),
        rowRef: sanitizeRecoveryText(state.pendingDecision.rowRef, 80),
        attemptId: sanitizeRecoveryText(state.pendingDecision.attemptId, 160),
        outcome: sanitizeRecoveryText(state.pendingDecision.outcome, 80),
      }
    : undefined;
  return {
    version: PROVIDER_HEALTH_VERSION,
    routes,
    ...(pending ? { pendingDecision: pending } : {}),
    notified,
  };
}

/** Conservative restore: only bounded known shape; never restores a lease. */
export function restoreProviderHealthState(raw: unknown): ProviderHealthState {
  if (!raw || typeof raw !== "object") return createProviderHealthState();
  const record = raw as Partial<ProviderHealthState>;
  if (record.version !== PROVIDER_HEALTH_VERSION) return createProviderHealthState();
  const state = createProviderHealthState();
  if (record.routes && typeof record.routes === "object") {
    for (const [route, entry] of Object.entries(record.routes).slice(0, 16)) {
      if (!entry || typeof entry !== "object") continue;
      const parse = (value: unknown, role: "parent" | "builder") => {
        if (!value || typeof value !== "object") return undefined;
        const r = value as Partial<ProviderFailureRecord>;
        if (typeof r.kind !== "string" || typeof r.at !== "number") return undefined;
        return {
          role,
          route: sanitizeRecoveryText(route, 160),
          kind: r.kind as ProviderFailureKind,
          ...(typeof r.status === "number" ? { status: r.status } : {}),
          at: r.at,
          ...(typeof r.exhaustedAt === "number" ? { exhaustedAt: r.exhaustedAt } : {}),
          ...(typeof r.retryAfterMs === "number" ? { retryAfterMs: r.retryAfterMs } : {}),
          summary: sanitizeRecoveryText(
            typeof r.summary === "string" && r.summary.trim()
              ? r.summary
              : "provider unavailable",
            160,
          ),
          ...(typeof r.decisionKey === "string" ? { decisionKey: sanitizeRecoveryText(r.decisionKey, 160) } : {}),
          ...(typeof r.attemptId === "string" ? { attemptId: sanitizeRecoveryText(r.attemptId, 160) } : {}),
          ...(typeof r.rowRef === "string" ? { rowRef: sanitizeRecoveryText(r.rowRef, 80) } : {}),
          ...(typeof r.runId === "string" ? { runId: sanitizeRecoveryText(r.runId, 160) } : {}),
        } satisfies ProviderFailureRecord;
      };
      const parent = parse((entry as any).parent, "parent");
      const builder = parse((entry as any).builder, "builder");
      if (parent || builder) {
        state.routes[sanitizeRecoveryText(route, 160)] = {
          ...(parent ? { parent } : {}),
          ...(builder ? { builder } : {}),
        };
      }
    }
  }
  if (record.pendingDecision) {
    const p = record.pendingDecision as ProviderPendingDecision;
    if (typeof p.key === "string" && typeof p.runId === "string") {
      state.pendingDecision = {
        key: sanitizeRecoveryText(p.key, 240),
        runId: sanitizeRecoveryText(p.runId, 160),
        rowRef: sanitizeRecoveryText(p.rowRef, 80),
        attemptId: sanitizeRecoveryText(p.attemptId, 160),
        revision: Number.isFinite(p.revision) ? p.revision : 0,
        outcome: sanitizeRecoveryText(p.outcome, 80),
        parkedAt: Number.isFinite(p.parkedAt) ? p.parkedAt : Date.now(),
        reason: "provider_unavailable",
      };
    }
  }
  return state;
}
