/**
 * Pure execution-route decision boundary for concurrent use.
 *
 * Admission is bound to one environment, target, operation, semantics and the
 * method that would execute it. A qualified worker never unlocks a local action
 * and an existing-local action never borrows a worker. Support data is only a
 * static statement about a build; the runtime additionally requires a live
 * host-owned authority fact and an opaque route handle bound to the runtime
 * generation. No model tool accepts capability claims, environment handles or
 * leases from this module.
 */
import { randomBytes } from "node:crypto";
import { localRouteForOperation, needsForegroundApproval, routeModeForSemantics, selectRouteMode, type RouteMode, type RouteModeSelection } from "./local-route-mapping.ts";
export type { RouteMode, RouteModeSelection } from "./local-route-mapping.ts";
export { selectRouteMode } from "./local-route-mapping.ts";

export const EXECUTION_ROUTE_CONTRACT_VERSION = 1 as const;

export type Place = "existing-local" | "approved-worker";
export type Method = "local-uia" | "worker-ui";
export type Semantics = "inspect" | "set-empty-text" | "invoke" | "toggle" | "select" | "expand-collapse" | "set-value" | "scroll" | "read" | "wait" | "keystrokes" | "pointer" | "lifecycle";
export type SupportState = "unsupported" | "experimental" | "qualified";

export type Need = Readonly<{
  place: Place;
  operation: string;
  semantics: Semantics;
  targetRef: string;
  environmentId: string;
  generation: string;
  /** Selected route mode; when present it must match the centralized operation mapping. */
  mode?: RouteMode;
}>;

export type Decision =
  | Readonly<{ allowed: false; code: string; stage: string; detail?: string; mode?: RouteMode }>
  | Readonly<{ allowed: true; method: Method; routeRef: string; evidenceRevision: string; mode: RouteMode; needsForegroundApproval: boolean }>;

export type SupportKey = Readonly<{
  method: Method;
  hostBuild: string;
  workerBuild: string;
  os: string;
  app: string;
  controlClass: string;
  controlVersion: string;
  operation: string;
  semantics: Semantics;
  exclusionMethod: string;
}>;

export type SupportProof = Readonly<{
  verified: boolean;
  observedAt: number;
  evidenceRevision: string;
  target?: string;
  environmentId?: string;
  isolationVerified?: boolean;
  disposableTarget?: boolean;
  recordedConsent?: boolean;
}>;

export type SupportEntry = SupportKey & Readonly<{
  state: SupportState;
  proof: SupportProof;
}>;

export type RouteFacts = Readonly<{
  hostBuild: string;
  workerBuild: string;
  os: string;
  app: string;
  controlClass: string;
  controlVersion: string;
  exclusionMethod: string;
  /** Host-observed live authority for this exact route. Never model supplied. */
  liveAuthority: boolean;
  evidenceRevision?: string;
  /** Explicit test host only, with disposable targets and recorded consent. */
  experimental?: boolean;
  disposableTarget?: boolean;
  recordedConsent?: boolean;
  isolationVerified?: boolean;
  targetRef?: string;
  environmentId?: string;
  generation?: string;
  /** Host-resolved opaque semantic document/control references; never part of the support key. */
  documentRef?: string;
  controlRef?: string;
}>;

export type RouteContext = RouteFacts;

const FIELD = /^[A-Za-z0-9_.:+/-]{1,160}$/u;
const METHODS: readonly Method[] = ["local-uia", "worker-ui"];
const PLACES: readonly Place[] = ["existing-local", "approved-worker"];
const SEMANTICS: readonly Semantics[] = ["inspect", "set-empty-text", "invoke", "toggle", "select", "expand-collapse", "set-value", "scroll", "read", "wait", "keystrokes", "pointer", "lifecycle"];
const STATES: readonly SupportState[] = ["unsupported", "experimental", "qualified"];
const ROUTE_MODES: readonly RouteMode[] = ["background-uia", "foreground-takeover"];
const factString = (value: unknown): value is string => typeof value === "string" && FIELD.test(value) && value.length <= 160;
const appFactString = (value: unknown): value is string => value === "*" || factString(value);
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

const SUPPORT_KEY_FIELDS = [
  "method", "hostBuild", "workerBuild", "os", "app", "controlClass", "controlVersion",
  "operation", "semantics", "exclusionMethod",
] as const;
const CONTEXT_FACT_FIELDS = ["hostBuild", "workerBuild", "os", "app", "controlClass", "controlVersion", "exclusionMethod"] as const;
const SUPPORT_ENTRY_FIELDS = [...SUPPORT_KEY_FIELDS, "state", "proof"] as const;
const PROOF_FIELDS = ["verified", "observedAt", "evidenceRevision", "target", "environmentId", "isolationVerified", "disposableTarget", "recordedConsent"] as const;

/** Stable, closed support key. Unknown or unbounded fields never produce a key. */
export function supportKeyOf(entry: Partial<SupportKey>): string | undefined {
  if (!isObject(entry)) return undefined;
  if (!METHODS.includes(entry.method as Method)) return undefined;
  if (!SEMANTICS.includes(entry.semantics as Semantics)) return undefined;
  for (const key of SUPPORT_KEY_FIELDS) {
    if (key === "method" || key === "semantics") continue;
    if (key === "app" ? !appFactString(entry[key]) : !factString(entry[key])) return undefined;
  }
  return JSON.stringify(SUPPORT_KEY_FIELDS.map((key) => entry[key]));
}

/** Validate one closed support entry: unknown fields, missing proof or unverified observation deny. */
export function validateSupportEntry(input: unknown): { ok: true; entry: SupportEntry } | { ok: false; code: string } {
  if (!isObject(input)) return { ok: false, code: "SUPPORT_ENTRY_INVALID" };
  if (Object.keys(input).some((key) => !(SUPPORT_ENTRY_FIELDS as readonly string[]).includes(key))) return { ok: false, code: "SUPPORT_ENTRY_UNKNOWN_FIELD" };
  if (Object.keys(input).length !== SUPPORT_ENTRY_FIELDS.length) return { ok: false, code: "SUPPORT_ENTRY_MISSING_FIELD" };
  if (!METHODS.includes(input.method as Method) || !SEMANTICS.includes(input.semantics as Semantics)) return { ok: false, code: "SUPPORT_ENTRY_INVALID" };
  for (const key of SUPPORT_KEY_FIELDS) if (key === "app" ? !appFactString(input[key]) : !factString(input[key])) return { ok: false, code: "SUPPORT_ENTRY_INVALID" };
  if (!STATES.includes(input.state as SupportState)) return { ok: false, code: "SUPPORT_STATE_INVALID" };
  const proof = input.proof;
  if (!isObject(proof)) return { ok: false, code: "SUPPORT_PROOF_MISSING" };
  if (Object.keys(proof).some((key) => !(PROOF_FIELDS as readonly string[]).includes(key))) return { ok: false, code: "SUPPORT_PROOF_UNKNOWN_FIELD" };
  if (proof.verified !== true) return { ok: false, code: "SUPPORT_PROOF_UNVERIFIED" };
  if (typeof proof.observedAt !== "number" || !Number.isFinite(proof.observedAt) || proof.observedAt < 0) return { ok: false, code: "SUPPORT_PROOF_OBSERVED_AT_INVALID" };
  if (!factString(proof.evidenceRevision)) return { ok: false, code: "SUPPORT_PROOF_EVIDENCE_MISSING" };
  for (const key of ["target", "environmentId"] as const) if (proof[key] !== undefined && !factString(proof[key])) return { ok: false, code: "SUPPORT_PROOF_INVALID" };
  for (const key of ["isolationVerified", "disposableTarget", "recordedConsent"] as const) if (proof[key] !== undefined && typeof proof[key] !== "boolean") return { ok: false, code: "SUPPORT_PROOF_INVALID" };
  if ((input.state === "qualified" || input.state === "experimental") && proof.verified !== true) return { ok: false, code: "SUPPORT_PROOF_UNVERIFIED" };
  const normalized: SupportEntry = Object.freeze({
    method: input.method as Method,
    hostBuild: input.hostBuild as string,
    workerBuild: input.workerBuild as string,
    os: input.os as string,
    app: input.app as string,
    controlClass: input.controlClass as string,
    controlVersion: input.controlVersion as string,
    operation: input.operation as string,
    semantics: input.semantics as Semantics,
    exclusionMethod: input.exclusionMethod as string,
    state: input.state as SupportState,
    proof: Object.freeze({
      verified: true,
      observedAt: proof.observedAt as number,
      evidenceRevision: proof.evidenceRevision as string,
      ...(proof.target === undefined ? {} : { target: proof.target as string }),
      ...(proof.environmentId === undefined ? {} : { environmentId: proof.environmentId as string }),
      ...(typeof proof.isolationVerified === "boolean" ? { isolationVerified: proof.isolationVerified } : {}),
      ...(typeof proof.disposableTarget === "boolean" ? { disposableTarget: proof.disposableTarget } : {}),
      ...(typeof proof.recordedConsent === "boolean" ? { recordedConsent: proof.recordedConsent } : {}),
    }),
  });
  return { ok: true, entry: normalized };
}

/**
 * Static support catalogue. Entries are exact matches; a missing key is
 * unsupported, never inferred from a file existing or from the active model.
 */
export class ExecutionRouteLedger {
  readonly #entries = new Map<string, SupportEntry>();
  /** Register a closed support entry. Refuses malformed input with a bounded code. */
  register(input: unknown): { ok: true; key: string } | { ok: false; code: string } {
    const validated = validateSupportEntry(input);
    if (!validated.ok) return validated;
    const key = supportKeyOf(validated.entry);
    if (!key) return { ok: false, code: "SUPPORT_ENTRY_INVALID" };
    const existing = this.#entries.get(key);
    // Never silently weaken a qualified build back to experimental/unsupported.
    if (existing?.state === "qualified" && validated.entry.state !== "qualified") return { ok: false, code: "SUPPORT_DOWNGRADE_REFUSED" };
    this.#entries.set(key, validated.entry);
    return { ok: true, key };
  }
  /** Test/host-only explicit removal when a build qualification is withdrawn. */
  revoke(key: string): boolean {
    return this.#entries.delete(key);
  }
  entries(): readonly SupportEntry[] { return Object.freeze([...this.#entries.values()]); }
  lookup(key: SupportKey): SupportEntry | undefined {
    const normalized = supportKeyOf(key);
    if (!normalized) return undefined;
    const exact = this.#entries.get(normalized);
    if (exact) return exact;
    // A generic adapter support entry (app: "*") applies only when no exact
    // app-specific entry exists. Local semantic entries remain app-specific.
    if (key.app !== "*") {
      const generic = supportKeyOf({ ...key, app: "*" });
      if (generic) return this.#entries.get(generic);
    }
    return undefined;
  }
}

const DETAIL_FIELD = /^[A-Za-z0-9_.:-]{1,160}$/u;
const DETAIL_VALUE_LIMIT = 96;
const DETAIL_KEY_LIMIT = 24;
type DetailFact = string | boolean;

function detailFact(value: unknown): DetailFact | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && value.length > 0 && value.length <= 160 && DETAIL_FIELD.test(value)) return value.slice(0, DETAIL_VALUE_LIMIT);
  return undefined;
}

/** Bounded, path-free actual facts for one denial; invalid or unbounded values are omitted. */
function actualRouteFacts(need: unknown, context: unknown, extra: Readonly<Record<string, unknown>> = {}): Record<string, DetailFact> {
  const actual: Record<string, DetailFact> = {};
  const put = (key: string, value: unknown) => {
    if (Object.keys(actual).length >= DETAIL_KEY_LIMIT) return;
    const bounded = detailFact(value);
    if (bounded !== undefined) actual[key] = bounded;
  };
  if (isObject(context)) {
    for (const key of [...CONTEXT_FACT_FIELDS, "liveAuthority", "evidenceRevision", "documentRef", "controlRef"] as const) put(key, context[key]);
  }
  if (isObject(need)) {
    for (const key of ["operation", "semantics", "targetRef", "environmentId", "generation", "mode"] as const) put(key, need[key]);
  }
  for (const [key, value] of Object.entries(extra)) put(key, value);
  return actual;
}

function routeDenial(code: string, info: Readonly<{ missing?: readonly string[]; mismatched?: readonly string[]; expected?: Readonly<Record<string, DetailFact>>; actual?: Readonly<Record<string, DetailFact>> }>): Decision {
  const infoKey = (key: string) => /^[A-Za-z0-9_.:-]{1,64}$/u.test(key);
  const missing = [...new Set(info.missing ?? [])].filter(infoKey).sort().slice(0, DETAIL_KEY_LIMIT);
  const mismatched = [...new Set(info.mismatched ?? [])].filter(infoKey).sort().slice(0, DETAIL_KEY_LIMIT);
  const detail: Record<string, unknown> = {};
  if (missing.length) detail.missing = missing;
  if (mismatched.length) detail.mismatched = mismatched;
  if (info.expected && Object.keys(info.expected).length) detail.expected = info.expected;
  if (info.actual && Object.keys(info.actual).length) detail.actual = info.actual;
  const text = JSON.stringify(detail);
  return { allowed: false, code, stage: "execution-route", ...(text === "{}" ? {} : { detail: text }) };
}

function nearestSupportEntry(key: SupportKey, ledger: ExecutionRouteLedger): { entry: SupportEntry; mismatched: string[] } | undefined {
  const entries = ledger.entries();
  if (!entries.length) return undefined;
  const sameOperation = entries.filter((entry) => entry.method === key.method && entry.operation === key.operation && entry.semantics === key.semantics);
  const sameMethod = entries.filter((entry) => entry.method === key.method);
  let pool = entries;
  if (sameOperation.length) pool = sameOperation;
  else if (sameMethod.length) pool = sameMethod;
  let best: { entry: SupportEntry; mismatched: string[] } | undefined;
  for (const entry of pool) {
    const mismatched = SUPPORT_KEY_FIELDS.filter((field) => String((entry as Record<string, unknown>)[field]) !== String((key as Record<string, unknown>)[field]));
    if (!best || mismatched.length < best.mismatched.length) best = { entry, mismatched };
  }
  return best;
}

/**
 * Pure decision for one requested action. Both the static support key and the
 * live host facts must match; a qualified worker never unlocks a local action
 * because the method is derived from the requested place, not the backend.
 * Denial detail carries only bounded missing/mismatched key fields and actual
 * fact identifiers (never raw paths, text, titles or secrets).
 */
export function decideExecutionRoute(need: Need, context: RouteContext, ledger: ExecutionRouteLedger): Decision {
  if (!isObject(context)) return routeDenial("EXECUTION_ROUTE_CONTEXT_MISSING", { missing: ["context"], actual: actualRouteFacts(need, context) });
  const missingContext = CONTEXT_FACT_FIELDS.filter((key) => key === "app" ? !appFactString(context[key]) : !factString(context[key]));
  if (missingContext.length) return routeDenial("EXECUTION_ROUTE_CONTEXT_MISSING", { missing: missingContext, actual: actualRouteFacts(need, context) });
  if (!isObject(need)) return routeDenial("EXECUTION_ROUTE_NEED_INVALID", { missing: ["need"], actual: actualRouteFacts(need, context) });
  const missingNeed: string[] = [];
  if (!PLACES.includes((need as Partial<Need>).place as Place)) missingNeed.push("place");
  if (!SEMANTICS.includes((need as Partial<Need>).semantics as Semantics)) missingNeed.push("semantics");
  if ((need as Partial<Need>).mode !== undefined && !ROUTE_MODES.includes((need as Partial<Need>).mode as RouteMode)) missingNeed.push("mode");
  for (const key of ["operation", "targetRef", "environmentId", "generation"] as const) if (!factString(need[key])) missingNeed.push(key);
  if (missingNeed.length) return routeDenial("EXECUTION_ROUTE_NEED_INVALID", { missing: missingNeed, actual: actualRouteFacts(need, context) });
  const mapped = localRouteForOperation(need.operation);
  const routeMode: RouteMode = mapped?.mode ?? routeModeForSemantics(need.semantics);
  if ((need as Partial<Need>).mode !== undefined && need.mode !== routeMode) {
    return routeDenial("EXECUTION_ROUTE_MODE_MISMATCH", { mismatched: ["mode"], expected: { mode: routeMode }, actual: actualRouteFacts(need, context) });
  }
  if (context.environmentId !== undefined && need.environmentId !== context.environmentId) {
    const expected = detailFact(context.environmentId);
    return routeDenial("EXECUTION_ROUTE_ENVIRONMENT_MISMATCH", { mismatched: ["environmentId"], ...(expected === undefined ? {} : { expected: { environmentId: expected } }), actual: actualRouteFacts(need, context) });
  }
  if (context.generation !== undefined && need.generation !== context.generation) {
    const expected = detailFact(context.generation);
    return routeDenial("EXECUTION_ROUTE_GENERATION_MISMATCH", { mismatched: ["generation"], ...(expected === undefined ? {} : { expected: { generation: expected } }), actual: actualRouteFacts(need, context) });
  }
  if (context.targetRef !== undefined && need.targetRef !== context.targetRef) {
    const expected = detailFact(context.targetRef);
    return routeDenial("EXECUTION_ROUTE_TARGET_MISMATCH", { mismatched: ["targetRef"], ...(expected === undefined ? {} : { expected: { targetRef: expected } }), actual: actualRouteFacts(need, context) });
  }
  const method: Method = need.place === "existing-local" ? "local-uia" : "worker-ui";
  const key: SupportKey = {
    method, hostBuild: context.hostBuild, workerBuild: context.workerBuild, os: context.os,
    app: context.app, controlClass: context.controlClass, controlVersion: context.controlVersion,
    operation: need.operation, semantics: need.semantics, exclusionMethod: context.exclusionMethod,
  };
  const actualWithMethod = actualRouteFacts(need, context, { method });
  const entry = ledger.lookup(key);
  if (!entry) {
    const nearest = nearestSupportEntry(key, ledger);
    if (!nearest) {
      // The actual host facts are present and validated above; what is missing is a
      // qualified support entry for this exact key. Never claim every key field is
      // absent when the actual values were observed.
      return routeDenial("CONCURRENT_USE_UNSUPPORTED", {
        missing: ["qualifiedSupportEntry"],
        expected: { state: "qualified", method, operation: need.operation, semantics: need.semantics },
        actual: actualWithMethod,
      });
    }
    const expected: Record<string, DetailFact> = {};
    for (const field of nearest.mismatched) {
      const value = detailFact((nearest.entry as Record<string, unknown>)[field]);
      if (value !== undefined) expected[field] = value;
    }
    return routeDenial("CONCURRENT_USE_UNSUPPORTED", { mismatched: nearest.mismatched, ...(Object.keys(expected).length ? { expected } : {}), actual: actualWithMethod });
  }
  if (entry.state === "qualified" && (context.hostBuild === "unreported" || context.workerBuild === "unreported")) {
    return routeDenial("EXECUTION_ROUTE_CONTEXT_MISSING", { missing: ["hostBuild", "workerBuild"].filter((key) => context[key as "hostBuild" | "workerBuild"] === "unreported"), expected: { hostBuild: "verified-manifest-digest", workerBuild: "verified-manifest-digest" }, actual: actualWithMethod });
  }
  if (entry.state === "unsupported") return routeDenial("CONCURRENT_USE_UNSUPPORTED", { mismatched: ["state"], expected: { state: "qualified" }, actual: { ...actualWithMethod, state: entry.state } });
  if (context.liveAuthority !== true) return routeDenial("EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED", { mismatched: ["liveAuthority"], expected: { liveAuthority: true }, actual: { ...actualWithMethod, liveAuthority: false } });
  if (method === "worker-ui") {
    // A worker route is admitted only with an independently verified isolation fact,
    // operator-approved disposable data and an approved worker environment.
    if (context.isolationVerified !== true) return routeDenial("WORKER_ISOLATION_UNVERIFIED", { mismatched: ["isolationVerified"], expected: { isolationVerified: true }, actual: { ...actualWithMethod, isolationVerified: false } });
    if (context.disposableTarget !== true) return routeDenial("WORKER_TARGET_NOT_DISPOSABLE", { mismatched: ["disposableTarget"], expected: { disposableTarget: true }, actual: { ...actualWithMethod, disposableTarget: false } });
  }
  if (entry.state === "experimental") {
    // Experimental routes are confined to an explicit test host with disposable
    // targets and recorded consent; they can never unlock production dispatch.
    const mismatched: string[] = [];
    if (context.experimental !== true) mismatched.push("experimental");
    if (context.disposableTarget !== true) mismatched.push("disposableTarget");
    if (context.recordedConsent !== true) mismatched.push("recordedConsent");
    if (entry.proof.disposableTarget === false) mismatched.push("proof.disposableTarget");
    if (entry.proof.recordedConsent === false) mismatched.push("proof.recordedConsent");
    if (mismatched.length) {
      return routeDenial("EXPERIMENTAL_ROUTE_NOT_AUTHORIZED", {
        mismatched,
        expected: { experimental: true, disposableTarget: true, recordedConsent: true },
        actual: {
          ...actualWithMethod,
          experimental: context.experimental === true,
          disposableTarget: context.disposableTarget === true,
          recordedConsent: context.recordedConsent === true,
          ...(entry.proof.disposableTarget === false ? { "proof.disposableTarget": false } : {}),
          ...(entry.proof.recordedConsent === false ? { "proof.recordedConsent": false } : {}),
        },
      });
    }
  }
  if (entry.state === "qualified") {
    if (entry.proof.isolationVerified !== true && method === "worker-ui") {
      return routeDenial("WORKER_ISOLATION_UNVERIFIED", { mismatched: ["proof.isolationVerified"], expected: { "proof.isolationVerified": true }, actual: { ...actualWithMethod, "proof.isolationVerified": false } });
    }
    if (context.evidenceRevision !== undefined && context.evidenceRevision !== entry.proof.evidenceRevision) {
      const expected = detailFact(entry.proof.evidenceRevision);
      const actualRevision = detailFact(context.evidenceRevision);
      return routeDenial("EXECUTION_ROUTE_EVIDENCE_MISMATCH", { mismatched: ["evidenceRevision"], ...(expected === undefined ? {} : { expected: { evidenceRevision: expected } }), actual: { ...actualWithMethod, ...(actualRevision === undefined ? {} : { evidenceRevision: actualRevision }) } });
    }
    if (entry.proof.target !== undefined && entry.proof.target !== need.targetRef) {
      const expected = detailFact(entry.proof.target);
      return routeDenial("EXECUTION_ROUTE_TARGET_MISMATCH", { mismatched: ["targetRef"], ...(expected === undefined ? {} : { expected: { targetRef: expected } }), actual: actualWithMethod });
    }
    if (entry.proof.environmentId !== undefined && entry.proof.environmentId !== need.environmentId) {
      const expected = detailFact(entry.proof.environmentId);
      return routeDenial("EXECUTION_ROUTE_ENVIRONMENT_MISMATCH", { mismatched: ["environmentId"], ...(expected === undefined ? {} : { expected: { environmentId: expected } }), actual: actualWithMethod });
    }
  }
  if (entry.proof.target !== undefined && entry.proof.target !== need.targetRef) {
    const expected = detailFact(entry.proof.target);
    return routeDenial("EXECUTION_ROUTE_TARGET_MISMATCH", { mismatched: ["targetRef"], ...(expected === undefined ? {} : { expected: { targetRef: expected } }), actual: actualWithMethod });
  }
  if (entry.proof.environmentId !== undefined && entry.proof.environmentId !== need.environmentId) {
    const expected = detailFact(entry.proof.environmentId);
    return routeDenial("EXECUTION_ROUTE_ENVIRONMENT_MISMATCH", { mismatched: ["environmentId"], ...(expected === undefined ? {} : { expected: { environmentId: expected } }), actual: actualWithMethod });
  }
  const routeRef = createRouteRef(need, method, entry.proof.evidenceRevision, routeMode);
  return { allowed: true, method, routeRef, evidenceRevision: entry.proof.evidenceRevision, mode: routeMode, needsForegroundApproval: needsForegroundApproval(routeMode) };
}

function createRouteRef(need: Need, method: Method, revision: string, mode: RouteMode): string {
  let kind = "b";
  if (method === "worker-ui") kind = "w";
  else if (mode === "foreground-takeover") kind = "f";
  return `route_${randomBytes(12).toString("hex")}_${kind}_${need.generation.slice(0, 8)}_${revision.replace(/[^A-Za-z0-9_.:-]/gu, "_").slice(0, 24)}`;
}

/** Route-refusal error carrying bounded stage/code so callers never fence on a pre-effect denial. */
export class ExecutionRouteRefusal extends Error {
  readonly code: string;
  readonly stage = "execution-route";
  readonly decision: Decision;
  readonly startupOwnership = "no-spawn" as const;
  readonly retryable = true;
  constructor(decision: Exclude<Decision, { allowed: true }>) {
    super(`${decision.code}: execution route refused (${decision.stage})`);
    this.name = "ExecutionRouteRefusal";
    this.code = decision.code;
    this.decision = decision;
  }
}

type RouteHandle = Readonly<{ readonly __appPilotExecutionRouteHandle: unique symbol }>;

/**
 * Host-only route authority. Mints opaque handles bound to the runtime
 * generation and invalidates them on revocation or a route/context change.
 * Callers cannot supply a handle through a model tool.
 */
export class ExecutionRouteAuthority {
  readonly #ledger: ExecutionRouteLedger;
  readonly #generation: string;
  #facts: RouteFacts;
  #revoked = false;
  #revision = 1;
  readonly #handles = new WeakMap<object, Readonly<{ need: Need; method: Method; evidenceRevision: string; mode: RouteMode; revision: number }>>();

  constructor(options: Readonly<{ ledger: ExecutionRouteLedger; generation: string; facts: RouteFacts }>) {
    if (!options || !options.ledger || typeof options.generation !== "string" || !options.generation) throw new TypeError("execution route authority requires ledger and generation");
    this.#ledger = options.ledger;
    this.#generation = options.generation;
    this.#facts = Object.freeze({ ...options.facts });
  }

  get generation(): string { return this.#generation; }
  get revoked(): boolean { return this.#revoked; }
  facts(): RouteFacts { return this.#facts; }

  updateFacts(partial: Partial<RouteFacts>): void {
    if (this.#revoked) return;
    const next = { ...this.#facts } as Record<string, unknown>;
    for (const [key, value] of Object.entries(partial)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    this.#facts = Object.freeze(next as RouteFacts);
    // Every host fact update invalidates previously minted route handles.
    this.#revision += 1;
  }

  /** Invalidate every minted handle; a later action must be re-authorized. */
  invalidate(): void { this.#revoked = true; this.#revision += 1; }

  decide(need: Need): Decision {
    if (this.#revoked) return { allowed: false, code: "EXECUTION_ROUTE_REVOKED", stage: "execution-route" };
    if (!need || typeof need !== "object" || need.generation !== this.#generation) return { allowed: false, code: "EXECUTION_ROUTE_GENERATION_MISMATCH", stage: "execution-route" };
    return decideExecutionRoute(need, { ...this.#facts, generation: this.#generation }, this.#ledger);
  }

  /** Decide then mint an opaque host handle for the exact need. */
  mint(need: Need): { decision: Decision; handle?: RouteHandle } {
    const decision = this.decide(need);
    if (!decision.allowed) return { decision };
    const handle = Object.freeze(Object.create(null)) as RouteHandle;
    // SAFETY: the opaque host handle is an empty frozen capability object used only as a WeakMap identity key.
    this.#handles.set(handle as unknown as object, Object.freeze({ need: Object.freeze({ ...need }), method: decision.method, evidenceRevision: decision.evidenceRevision, mode: decision.mode, revision: this.#revision }));
    return { decision, handle };
  }

  assertHandle(handle: unknown, need: Need): Decision {
    if (!handle || typeof handle !== "object") return { allowed: false, code: "EXECUTION_ROUTE_HANDLE_INVALID", stage: "execution-route" };
    if (this.#revoked) return { allowed: false, code: "EXECUTION_ROUTE_REVOKED", stage: "execution-route" };
    const binding = this.#handles.get(handle as object);
    if (!binding) return { allowed: false, code: "EXECUTION_ROUTE_HANDLE_INVALID", stage: "execution-route" };
    if (binding.revision !== this.#revision) return { allowed: false, code: "EXECUTION_ROUTE_CHANGED", stage: "execution-route" };
    if (JSON.stringify(binding.need) !== JSON.stringify(need)) return { allowed: false, code: "EXECUTION_ROUTE_NEED_MISMATCH", stage: "execution-route" };
    const decided = this.decide(need);
    if (decided.allowed && decided.mode !== binding.mode) return { allowed: false, code: "EXECUTION_ROUTE_CHANGED", stage: "execution-route" };
    return decided;
  }
}

/**
 * Unified action-mode decision extending the existing execution-route decision boundary.
 * Background-compatible actions are decided through decideExecutionRoute against the live
 * target facts; an unavailable background surface selects foreground-takeover with
 * needsForegroundApproval (or refuses if the caller requested background-only).
 */
export function selectExecutionActionMode(input: Readonly<{
  need: Need;
  context: RouteContext;
  ledger: ExecutionRouteLedger;
  backgroundProbe?: Readonly<{ available: boolean; reason?: string }>;
  backgroundOnly?: boolean;
  foregroundApproval?: boolean;
}>): RouteModeSelection & Readonly<{ decision?: Decision }> {
  const mapped = localRouteForOperation(input?.need?.operation);
  const initial = selectRouteMode({
    operation: input?.need?.operation,
    ...(input?.need?.semantics === undefined ? {} : { semantics: input.need.semantics }),
    ...(input?.backgroundProbe === undefined ? {} : { backgroundProbe: input.backgroundProbe }),
    ...(input?.backgroundOnly === undefined ? {} : { backgroundOnly: input.backgroundOnly }),
    ...(input?.foregroundApproval === undefined ? {} : { foregroundApproval: input.foregroundApproval }),
  });
  if (!initial.allowed || initial.mode !== "background-uia") return initial;
  if (!mapped || !input?.need || !input?.context || !input?.ledger) return Object.freeze({ ...initial, allowed: false, reason: "EXECUTION_ROUTE_NEED_INVALID" });
  const normalizedNeed = { ...input.need, operation: mapped.operation, semantics: mapped.semantics, mode: initial.mode };
  const decision = decideExecutionRoute(normalizedNeed, input.context, input.ledger);
  if (decision.allowed) return Object.freeze({ ...initial, reason: "BACKGROUND_UIA_AVAILABLE", decision });
  // The live host decision failed: re-run mode selection with an unavailable probe so a
  // foreground-capable action asks for explicit foreground approval instead of silently
  // switching or running a background action through the foreground driver.
  const fallback = selectRouteMode({
    operation: input.need.operation,
    semantics: input.need.semantics,
    backgroundProbe: { available: false, reason: decision.code },
    ...(input.backgroundOnly === undefined ? {} : { backgroundOnly: input.backgroundOnly }),
    ...(input.foregroundApproval === undefined ? {} : { foregroundApproval: input.foregroundApproval }),
  });
  return Object.freeze({ ...fallback, decision });
}

/** Default production ledger: the shared foreground driver is not qualified. */
export function createDefaultExecutionRouteLedger(): ExecutionRouteLedger {
  return new ExecutionRouteLedger();
}

/**
 * Explicit experimental test-host authority. It admits only a live local-uia or
 * worker route with disposable targets and recorded consent; it never becomes a
 * production default. Used by isolated offline fixtures with injected ports.
 */
export function createExperimentalTestRouteAuthority(options: Readonly<{
  generation: string;
  facts?: Partial<RouteFacts>;
  place?: Place;
  semantics?: readonly Semantics[];
  operations?: readonly string[];
  method?: Method;
  includeAllForegroundSemantics?: boolean;
}>): { authority: ExecutionRouteAuthority; ledger: ExecutionRouteLedger } {
  const ledger = new ExecutionRouteLedger();
  const method: Method = options.method ?? (options.place === "approved-worker" ? "worker-ui" : "local-uia");
  const facts: RouteFacts = Object.freeze({
    hostBuild: options.facts?.hostBuild ?? "test-host",
    workerBuild: options.facts?.workerBuild ?? "test-worker",
    os: options.facts?.os ?? `${process.platform}-${process.arch}`,
    app: options.facts?.app ?? "test-app",
    controlClass: options.facts?.controlClass ?? "test-control",
    controlVersion: options.facts?.controlVersion ?? "test-1",
    exclusionMethod: options.facts?.exclusionMethod ?? "experimental-test",
    liveAuthority: options.facts?.liveAuthority ?? true,
    experimental: true,
    disposableTarget: true,
    recordedConsent: true,
    ...(method === "worker-ui" ? { isolationVerified: true } : {}),
    ...options.facts,
  } as RouteFacts);
  const semantics = options.semantics ?? (options.includeAllForegroundSemantics === false
    ? (["inspect", "invoke", "toggle", "select", "expand-collapse", "set-value", "read", "wait"] as const)
    : ["inspect", "set-empty-text", "invoke", "toggle", "select", "expand-collapse", "set-value", "scroll", "read", "wait", "keystrokes", "pointer", "lifecycle"] as const);
  const operations = options.operations ?? [
    "observe", "capture", "probe", "startNativeHelper", "launch",
    "focus", "wait", "close", "detach", "move", "click", "doubleClick", "rightClick",
    "drag", "scroll", "type", "chord", "reserve", "inspect", "act-set-empty-text",
    "set-empty-text", "compare", "verify", "cancel", "release",
    "invoke", "toggle", "select", "expand", "collapse", "expand-collapse", "setValue", "set-value", "semantic-scroll", "act-scroll", "semantic-wait", "act-wait", "read",
    "hello", "capabilities", "attach", "receipt", "heartbeat",
  ];
  const revision = options.facts?.evidenceRevision ?? "test-route-v1";
  for (const item of semantics) {
    for (const operation of operations) {
      ledger.register({
        method, hostBuild: facts.hostBuild, workerBuild: facts.workerBuild, os: facts.os,
        app: facts.app, controlClass: facts.controlClass, controlVersion: facts.controlVersion,
        operation, semantics: item, exclusionMethod: facts.exclusionMethod,
        state: "experimental",
        proof: {
          verified: true, observedAt: 1, evidenceRevision: revision,
          ...(facts.isolationVerified ? { isolationVerified: true } : {}),
          disposableTarget: true, recordedConsent: true,
        },
      });
    }
  }
  return { authority: new ExecutionRouteAuthority({ ledger, generation: options.generation, facts }), ledger };
}

/** Semantics mapping for a concrete input action (centralized existing-local table). */
export function semanticsForInputAction(action: string): Semantics {
  if (action === "setText") return "set-empty-text";
  if (action === "type" || action === "chord") return "keystrokes";
  return localRouteForOperation(action)?.semantics ?? "keystrokes";
}
