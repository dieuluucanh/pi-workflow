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

export const EXECUTION_ROUTE_CONTRACT_VERSION = 1 as const;

export type Place = "existing-local" | "approved-worker";
export type Method = "local-uia" | "worker-ui";
export type Semantics = "inspect" | "set-empty-text" | "keystrokes" | "pointer" | "lifecycle";
export type SupportState = "unsupported" | "experimental" | "qualified";

export type Need = Readonly<{
  place: Place;
  operation: string;
  semantics: Semantics;
  targetRef: string;
  environmentId: string;
  generation: string;
}>;

export type Decision =
  | Readonly<{ allowed: false; code: string; stage: string; detail?: string }>
  | Readonly<{ allowed: true; method: Method; routeRef: string; evidenceRevision: string }>;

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
}>;

export type RouteContext = RouteFacts;

const FIELD = /^[A-Za-z0-9_.:+/-]{1,160}$/u;
const METHODS: readonly Method[] = ["local-uia", "worker-ui"];
const PLACES: readonly Place[] = ["existing-local", "approved-worker"];
const SEMANTICS: readonly Semantics[] = ["inspect", "set-empty-text", "keystrokes", "pointer", "lifecycle"];
const STATES: readonly SupportState[] = ["unsupported", "experimental", "qualified"];
const factString = (value: unknown): value is string => typeof value === "string" && FIELD.test(value) && value.length <= 160;
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

const SUPPORT_KEY_FIELDS = [
  "method", "hostBuild", "workerBuild", "os", "app", "controlClass", "controlVersion",
  "operation", "semantics", "exclusionMethod",
] as const;
const SUPPORT_ENTRY_FIELDS = [...SUPPORT_KEY_FIELDS, "state", "proof"] as const;
const PROOF_FIELDS = ["verified", "observedAt", "evidenceRevision", "target", "environmentId", "isolationVerified", "disposableTarget", "recordedConsent"] as const;

/** Stable, closed support key. Unknown or unbounded fields never produce a key. */
export function supportKeyOf(entry: Partial<SupportKey>): string | undefined {
  if (!isObject(entry)) return undefined;
  if (!METHODS.includes(entry.method as Method)) return undefined;
  if (!SEMANTICS.includes(entry.semantics as Semantics)) return undefined;
  for (const key of SUPPORT_KEY_FIELDS) {
    if (key === "method" || key === "semantics") continue;
    if (!factString(entry[key])) return undefined;
  }
  return JSON.stringify(SUPPORT_KEY_FIELDS.map((key) => entry[key]));
}

/** Validate one closed support entry: unknown fields, missing proof or unverified observation deny. */
export function validateSupportEntry(input: unknown): { ok: true; entry: SupportEntry } | { ok: false; code: string } {
  if (!isObject(input)) return { ok: false, code: "SUPPORT_ENTRY_INVALID" };
  if (Object.keys(input).some((key) => !(SUPPORT_ENTRY_FIELDS as readonly string[]).includes(key))) return { ok: false, code: "SUPPORT_ENTRY_UNKNOWN_FIELD" };
  if (Object.keys(input).length !== SUPPORT_ENTRY_FIELDS.length) return { ok: false, code: "SUPPORT_ENTRY_MISSING_FIELD" };
  if (!METHODS.includes(input.method as Method) || !SEMANTICS.includes(input.semantics as Semantics)) return { ok: false, code: "SUPPORT_ENTRY_INVALID" };
  for (const key of SUPPORT_KEY_FIELDS) if (!factString(input[key])) return { ok: false, code: "SUPPORT_ENTRY_INVALID" };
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
    return normalized ? this.#entries.get(normalized) : undefined;
  }
}

function methodForNeed(need: Need, context: RouteContext): { ok: true; method: Method } | { ok: false; code: string } {
  if (!isObject(need) || !PLACES.includes(need.place) || !SEMANTICS.includes(need.semantics)) return { ok: false, code: "EXECUTION_ROUTE_NEED_INVALID" };
  for (const key of ["operation", "targetRef", "environmentId", "generation"] as const) if (!factString(need[key])) return { ok: false, code: "EXECUTION_ROUTE_NEED_INVALID" };
  if (context.environmentId !== undefined && need.environmentId !== context.environmentId) return { ok: false, code: "EXECUTION_ROUTE_ENVIRONMENT_MISMATCH" };
  if (context.generation !== undefined && need.generation !== context.generation) return { ok: false, code: "EXECUTION_ROUTE_GENERATION_MISMATCH" };
  if (context.targetRef !== undefined && need.targetRef !== context.targetRef) return { ok: false, code: "EXECUTION_ROUTE_TARGET_MISMATCH" };
  if (need.place === "existing-local") return { ok: true, method: "local-uia" };
  return { ok: true, method: "worker-ui" };
}

/**
 * Pure decision for one requested action. Both the static support key and the
 * live host facts must match; a qualified worker never unlocks a local action
 * because the method is derived from the requested place, not the backend.
 */
export function decideExecutionRoute(need: Need, context: RouteContext, ledger: ExecutionRouteLedger): Decision {
  const stage = "execution-route";
  if (!isObject(context) || typeof context !== "object") return { allowed: false, code: "EXECUTION_ROUTE_CONTEXT_MISSING", stage };
  for (const key of ["hostBuild", "workerBuild", "os", "app", "controlClass", "controlVersion", "exclusionMethod"] as const) {
    if (!factString(context[key])) return { allowed: false, code: "EXECUTION_ROUTE_CONTEXT_MISSING", stage, detail: key };
  }
  const derived = methodForNeed(need, context);
  if (!derived.ok) return { allowed: false, code: derived.code, stage };
  const { method } = derived;
  const key: SupportKey = {
    method, hostBuild: context.hostBuild, workerBuild: context.workerBuild, os: context.os,
    app: context.app, controlClass: context.controlClass, controlVersion: context.controlVersion,
    operation: need.operation, semantics: need.semantics, exclusionMethod: context.exclusionMethod,
  };
  const entry = ledger.lookup(key);
  if (!entry) return { allowed: false, code: "CONCURRENT_USE_UNSUPPORTED", stage, detail: "no qualified support key" };
  if (entry.state === "unsupported") return { allowed: false, code: "CONCURRENT_USE_UNSUPPORTED", stage };
  if (context.liveAuthority !== true) return { allowed: false, code: "EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED", stage };
  if (method === "worker-ui") {
    // A worker route is admitted only with an independently verified isolation fact,
    // operator-approved disposable data and an approved worker environment.
    if (context.isolationVerified !== true) return { allowed: false, code: "WORKER_ISOLATION_UNVERIFIED", stage };
    if (context.disposableTarget !== true) return { allowed: false, code: "WORKER_TARGET_NOT_DISPOSABLE", stage };
  }
  if (entry.state === "experimental") {
    // Experimental routes are confined to an explicit test host with disposable
    // targets and recorded consent; they can never unlock production dispatch.
    if (context.experimental !== true || context.disposableTarget !== true || context.recordedConsent !== true) {
      return { allowed: false, code: "EXPERIMENTAL_ROUTE_NOT_AUTHORIZED", stage };
    }
    if (entry.proof.disposableTarget === false || entry.proof.recordedConsent === false) {
      return { allowed: false, code: "EXPERIMENTAL_ROUTE_NOT_AUTHORIZED", stage };
    }
  }
  if (entry.state === "qualified") {
    if (entry.proof.isolationVerified !== true && method === "worker-ui") return { allowed: false, code: "WORKER_ISOLATION_UNVERIFIED", stage };
    if (context.evidenceRevision !== undefined && context.evidenceRevision !== entry.proof.evidenceRevision) {
      return { allowed: false, code: "EXECUTION_ROUTE_EVIDENCE_MISMATCH", stage };
    }
    if (entry.proof.target !== undefined && entry.proof.target !== need.targetRef) return { allowed: false, code: "EXECUTION_ROUTE_TARGET_MISMATCH", stage };
    if (entry.proof.environmentId !== undefined && entry.proof.environmentId !== need.environmentId) return { allowed: false, code: "EXECUTION_ROUTE_ENVIRONMENT_MISMATCH", stage };
  }
  if (entry.proof.target !== undefined && entry.proof.target !== need.targetRef) return { allowed: false, code: "EXECUTION_ROUTE_TARGET_MISMATCH", stage };
  if (entry.proof.environmentId !== undefined && entry.proof.environmentId !== need.environmentId) return { allowed: false, code: "EXECUTION_ROUTE_ENVIRONMENT_MISMATCH", stage };
  const routeRef = createRouteRef(need, method, entry.proof.evidenceRevision);
  return { allowed: true, method, routeRef, evidenceRevision: entry.proof.evidenceRevision };
}

function createRouteRef(need: Need, method: Method, revision: string): string {
  return `route_${randomBytes(12).toString("hex")}_${method === "worker-ui" ? "w" : "l"}_${need.generation.slice(0, 8)}_${revision.replace(/[^A-Za-z0-9_.:-]/gu, "_").slice(0, 24)}`;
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
  readonly #handles = new WeakMap<object, Readonly<{ need: Need; method: Method; evidenceRevision: string; revision: number }>>();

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
    const next = { ...this.#facts, ...partial } as RouteFacts;
    if (JSON.stringify(next) !== JSON.stringify(this.#facts)) this.#revision += 1;
    this.#facts = Object.freeze(next);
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
    this.#handles.set(handle as unknown as object, Object.freeze({ need: Object.freeze({ ...need }), method: decision.method, evidenceRevision: decision.evidenceRevision, revision: this.#revision }));
    return { decision, handle };
  }

  assertHandle(handle: unknown, need: Need): Decision {
    if (!handle || typeof handle !== "object") return { allowed: false, code: "EXECUTION_ROUTE_HANDLE_INVALID", stage: "execution-route" };
    if (this.#revoked) return { allowed: false, code: "EXECUTION_ROUTE_REVOKED", stage: "execution-route" };
    const binding = this.#handles.get(handle as object);
    if (!binding) return { allowed: false, code: "EXECUTION_ROUTE_HANDLE_INVALID", stage: "execution-route" };
    if (binding.revision !== this.#revision) return { allowed: false, code: "EXECUTION_ROUTE_CHANGED", stage: "execution-route" };
    if (JSON.stringify(binding.need) !== JSON.stringify(need)) return { allowed: false, code: "EXECUTION_ROUTE_NEED_MISMATCH", stage: "execution-route" };
    return this.decide(need);
  }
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
  const semantics = options.semantics ?? (options.includeAllForegroundSemantics === false ? (["inspect"] as const) : ["inspect", "set-empty-text", "keystrokes", "pointer", "lifecycle"] as const);
  const operations = options.operations ?? [
    "observe", "capture", "probe", "startNativeHelper", "step-start", "launch",
    "focus", "wait", "close", "detach", "move", "click", "doubleClick", "rightClick",
    "drag", "scroll", "type", "chord", "reserve", "inspect", "act-set-empty-text",
    "set-empty-text", "compare", "verify", "cancel", "release",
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

/** Semantics mapping for a concrete native input action. */
export function semanticsForInputAction(action: string): Semantics {
  if (action === "focus" || action === "wait" || action === "close" || action === "detach") return "lifecycle";
  if (action === "type" || action === "chord") return "keystrokes";
  if (action === "move" || action === "click" || action === "doubleClick" || action === "rightClick" || action === "drag" || action === "scroll") return "pointer";
  return "keystrokes";
}
