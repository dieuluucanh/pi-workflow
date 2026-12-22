/**
 * Local semantic UI Automation backend.
 *
 * This is the target-addressed local path: it can reserve an approved existing
 * window, inspect its UI tree without pixels, set literal text in one uniquely
 * identified confirmed-empty editor and compare/verify the full result. It has
 * no dependency on the foreground input guardian and no route to foreground
 * activation, global keyboard state, desktop hooks, injected input, global
 * screenshots, pointer clicks or clipboard operations.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import {
  LOCAL_SEMANTIC_MAX_RESPONSE_BYTES, LOCAL_SEMANTIC_MAX_TEXT_BYTES, LOCAL_SEMANTIC_METHOD, LOCAL_SEMANTIC_PROTOCOL_VERSION,
  LocalSemanticFrameDecoder, parseLocalSemanticBody, encodeLocalSemanticFrame, signLocalSemanticRequest, targetIdentityOf,
  validateLocalSemanticRequest, validateLocalSemanticResponse, type LocalSemanticCommand, type LocalSemanticRequest, type LocalSemanticResponse,
  type LocalSemanticTarget,
} from "./local-protocol.ts";
import type { ExecutionRouteAuthority } from "./execution-route.ts";
import { localRouteForBackendOperation, type LocalBackendRouteOperation } from "./local-route-mapping.ts";
import { recordObservationRouteFacts, routeTargetRef } from "./route-qualification.ts";
import type { ReservationGrant, ReservationRouteMode, ReservationTarget, TargetReservation } from "./target-reservation.ts";

export const LOCAL_SEMANTIC_WORKER_ARG = "--semantic-worker" as const;
export const LOCAL_UIA_BACKEND_VERSION = 2 as const;

export type LocalSemanticBounds = Readonly<{ x: number; y: number; width: number; height: number }>;
export type LocalSemanticNode = Readonly<{
  nodeRef: string;
  parentRef?: string;
  controlType: string;
  role: string;
  name: string;
  nameTruncated?: boolean;
  bounds?: LocalSemanticBounds | null;
  enabled: boolean;
  offscreen: boolean;
  focused: boolean;
  password: boolean;
  editable: boolean;
  readOnly: boolean;
  patterns: readonly string[];
  toggleState?: string;
  selectionState?: string;
  expandState?: string;
  modal: boolean;
  ownedDialog: boolean;
  documentRef: string;
  tabRef?: string;
  ancestryDigest: string;
  depth: number;
  value?: string;
  valueRedacted?: boolean;
  valueTruncated?: boolean;
  valueAccessible?: boolean;
  valueLength: number;
  valueDigest: string;
}>;
export type LocalSemanticTreeLimits = Readonly<{ maxNodes: number; maxDepth: number; maxTextChars: number; maxResponseBytes: number; timeMs: number }>;
export type LocalSemanticActionPostcondition = "verified" | "failed" | "unverified";
export type LocalSemanticActionPortResult = Readonly<{
  dispatched: boolean;
  verified: boolean;
  postcondition: LocalSemanticActionPostcondition;
  code?: string;
  valueDigest?: string;
  oldValueDigest?: string;
  length?: number;
  nodeRef?: string;
  sceneRevision?: string;
  nodeResolved?: boolean;
  detail?: Readonly<Record<string, unknown>>;
}>;

export type LocalSemanticObservation = Readonly<{
  targetIdentity: string;
  documentRef: string;
  controlRef: string;
  controlType: string;
  unique: boolean;
  writable: boolean;
  empty: boolean;
  password: boolean;
  modal: boolean;
  valueLength: number;
  valueDigest: string;
  ancestryDigest: string;
  observedAtMonoMs: number;
  expiresAtMonoMs: number;
  sceneRevision?: string;
  nodes?: readonly LocalSemanticNode[];
  nodeCount?: number;
  truncated?: boolean;
  truncation?: readonly string[];
  modalPresent?: boolean;
  modalRef?: string;
  limits?: LocalSemanticTreeLimits;
}>;

export type LocalUiaPortRequest = Readonly<{
  session: string;
  owner: string;
  environment: string;
  target: LocalSemanticTarget;
  documentRef: string;
  controlRef: string;
  leaseId?: string;
  leaseGeneration?: number;
  actionDigest?: string;
  text?: string;
  compareValue?: string;
  expectedValue?: string;
  sceneRevision?: string;
  nodeRef?: string;
  targetIdentity?: string;
  mode?: "semantic";
  action?: string;
  value?: string;
  option?: string;
  amount?: number;
  deadlineMonoMs: number;
}>;

export interface LocalUiaExecutionPort {
  hello(): Promise<{ method: string; version: number; capabilities: Readonly<Record<string, boolean>>; zeroGrant: true }>;
  status(): Promise<{ grants: 0; method: string; supportedOperations: readonly string[] }>;
  reserve(input: LocalUiaPortRequest): Promise<{ ack: Readonly<{ leaseId: string; leaseGeneration: number; targetIdentity: string; documentRef: string; controlRef: string; expiresAtMonoMs: number; surfaces: readonly string[]; previousState: string }> }>;
  inspect(input: LocalUiaPortRequest): Promise<LocalSemanticObservation>;
  actSetEmptyText(input: LocalUiaPortRequest & Readonly<{ text: string }>): Promise<Readonly<{ dispatched: boolean; verified: boolean; valueDigest: string; length: number; postcondition: "verified" | "failed" | "unverified" }>>;
  compare(input: LocalUiaPortRequest & Readonly<{ compareValue: string }>): Promise<Readonly<{ matches: boolean; empty: boolean; valueDigest: string; length: number; documentRef: string; controlRef: string }>>;
  verify(input: LocalUiaPortRequest & Readonly<{ expectedValue: string }>): Promise<Readonly<{ verified: boolean; matches: boolean; empty: boolean; valueDigest: string; length: number }>>;
  cancel(input: LocalUiaPortRequest): Promise<{ cancelled: boolean }>;
  release(input: LocalUiaPortRequest): Promise<{ released: true; targetUsable: boolean; heldInput: false; verified: true }>;
  invoke?(input: LocalUiaRequestWithNode): Promise<LocalSemanticActionPortResult>;
  toggle?(input: LocalUiaRequestWithNode): Promise<LocalSemanticActionPortResult>;
  select?(input: LocalUiaRequestWithNode): Promise<LocalSemanticActionPortResult>;
  expandCollapse?(input: LocalUiaRequestWithNode & Readonly<{ expandAction?: "expand" | "collapse" | "toggle" }>): Promise<LocalSemanticActionPortResult>;
  setValue?(input: LocalUiaRequestWithNode & Readonly<{ value: string; expectedValue: string }>): Promise<LocalSemanticActionPortResult>;
  scroll?(input: LocalUiaRequestWithNode & Readonly<{ amount: number; direction?: "vertical" | "horizontal" }>): Promise<LocalSemanticActionPortResult>;
  read?(input: LocalUiaRequestWithNode & Readonly<{ compareValue?: string; expectedValue?: string }>): Promise<LocalSemanticActionPortResult>;
  wait?(input: LocalUiaPortRequest & Readonly<{ waitMs?: number; condition?: string }>): Promise<LocalSemanticActionPortResult>;
  close(): Promise<void>;
}

export type LocalUiaRequestWithNode = LocalUiaPortRequest & Readonly<{ nodeRef: string; sceneRevision: string; targetIdentity: string }>;

export type LocalUiaBackendOptions = Readonly<{
  port: LocalUiaExecutionPort;
  route: ExecutionRouteAuthority;
  reservation?: TargetReservation;
  session: string;
  owner?: string;
  environment: string;
  now?: () => number;
}>;

export type LocalUiaResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; code: string; stage: string; delivery?: "uncertain" }>;

// Only validated worker codes or fixed transport diagnostics may leave this boundary.
class SemanticWorkerFailure extends Error {
  readonly code: string;
  readonly denied: boolean;
  constructor(code: string, denied = false) { super(code); this.code = code; this.denied = denied; }
}
function workerFailureCode(error: unknown): string {
  if (error instanceof SemanticWorkerFailure) return error.code;
  return "LOCAL_SEMANTIC_WORKER_UNAVAILABLE";
}
function effectResult<T>(result: LocalUiaResult<T>, dispatched: boolean): LocalUiaResult<T> {
  return dispatched && !result.ok ? { ...result, delivery: "uncertain" } : result;
}

type LocalSemanticLease = Readonly<{ leaseId: string; leaseGeneration: number; actionDigest: string; target: LocalSemanticTarget; documentRef: string; controlRef: string; ancestryDigest: string; sceneRevision?: string; expiresAtMonoMs: number }>;

const bounded = (value: unknown, max = 160): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !Array.from(value).some((character) => { const code = character.codePointAt(0) ?? 0; return code <= 0x1f || code === 0x7f; });
const hex64 = /^[a-f0-9]{64}$/u;
const isObservation = (value: unknown): value is LocalSemanticObservation => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const required = ["targetIdentity", "documentRef", "controlRef", "controlType", "unique", "writable", "empty", "password", "modal", "valueLength", "valueDigest", "ancestryDigest", "observedAtMonoMs", "expiresAtMonoMs"];
  const optional = ["sceneRevision", "nodes", "nodeCount", "truncated", "truncation", "modalPresent", "modalRef", "limits"];
  if (Object.keys(record).some((key) => !required.includes(key) && !optional.includes(key)) || required.some((key) => !Object.hasOwn(record, key))) return false;
  if (![record.targetIdentity, record.documentRef, record.controlRef, record.controlType, record.valueDigest, record.ancestryDigest].every((item) => bounded(item))) return false;
  if (![record.unique, record.writable, record.empty, record.password, record.modal].every((item) => typeof item === "boolean")) return false;
  if (!Number.isSafeInteger(record.valueLength) || (record.valueLength as number) < 0 || !Number.isFinite(record.observedAtMonoMs) || !Number.isFinite(record.expiresAtMonoMs)) return false;
  if (record.sceneRevision !== undefined && !bounded(record.sceneRevision)) return false;
  if (record.nodeCount !== undefined && (!Number.isSafeInteger(record.nodeCount) || (record.nodeCount as number) < 0)) return false;
  if (record.truncated !== undefined && typeof record.truncated !== "boolean") return false;
  if (record.modalPresent !== undefined && typeof record.modalPresent !== "boolean") return false;
  if (record.modalRef !== undefined && !bounded(record.modalRef)) return false;
  if (record.truncation !== undefined && (!Array.isArray(record.truncation) || !record.truncation.every((item) => bounded(item, 32)))) return false;
  if (record.nodes !== undefined) {
    if (!Array.isArray(record.nodes) || record.nodes.length > 256) return false;
    for (const node of record.nodes) if (!isSemanticNode(node)) return false;
  }
  if (record.limits !== undefined) {
    const limits = record.limits as Record<string, unknown>;
    if (!limits || typeof limits !== "object" || Array.isArray(limits)) return false;
    const keys = ["maxNodes", "maxDepth", "maxTextChars", "maxResponseBytes", "timeMs"];
    if (Object.keys(limits).some((key) => !keys.includes(key)) || keys.some((key) => !Number.isSafeInteger(limits[key]) || (limits[key] as number) < 0)) return false;
  }
  return true;
};
const SEMANTIC_PATTERN_NAMES = new Set(["invoke", "toggle", "selection-item", "selection", "expand-collapse", "value", "scroll", "window", "text", "range-value"]);
const isSemanticNode = (value: unknown): value is LocalSemanticNode => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const node = value as Record<string, unknown>;
  const allowed = ["nodeRef", "parentRef", "controlType", "role", "name", "nameTruncated", "bounds", "enabled", "offscreen", "focused", "password", "editable", "readOnly", "patterns", "toggleState", "selectionState", "expandState", "modal", "ownedDialog", "documentRef", "tabRef", "ancestryDigest", "depth", "value", "valueRedacted", "valueTruncated", "valueAccessible", "valueLength", "valueDigest"];
  if (Object.keys(node).some((key) => !allowed.includes(key))) return false;
  for (const key of ["nodeRef", "controlType", "role", "documentRef", "ancestryDigest", "valueDigest"]) if (!bounded(node[key])) return false;
  if (!hex64.test(node.nodeRef as string) || !hex64.test(node.documentRef as string) || !hex64.test(node.ancestryDigest as string) || !hex64.test(node.valueDigest as string)) return false;
  if (typeof node.name !== "string" || [...node.name].length > 80 || /[\u0000-\u001f\u007f]/u.test(node.name)) return false;
  if (!["enabled", "offscreen", "focused", "password", "editable", "readOnly", "modal", "ownedDialog"].every((key) => typeof node[key] === "boolean")) return false;
  if (!Number.isSafeInteger(node.depth) || (node.depth as number) < 0 || (node.depth as number) > 12) return false;
  if (!Array.isArray(node.patterns) || node.patterns.length > 16 || !node.patterns.every((pattern) => typeof pattern === "string" && SEMANTIC_PATTERN_NAMES.has(pattern))) return false;
  if (!Number.isSafeInteger(node.valueLength) || (node.valueLength as number) < 0) return false;
  if (node.value !== undefined) {
    // Defense in depth: password controls never carry raw value text.
    if (node.password === true) return false;
    if (typeof node.value !== "string" || [...node.value].length > 256 || /[\u0000-\u001f\u007f]/u.test(node.value)) return false;
  }
  if (node.bounds !== undefined && node.bounds !== null) {
    const bounds = node.bounds as Record<string, unknown>;
    if (!bounds || typeof bounds !== "object" || Array.isArray(bounds)) return false;
    if (Object.keys(bounds).some((key) => !["x", "y", "width", "height"].includes(key))) return false;
    if (![bounds.x, bounds.y, bounds.width, bounds.height].every((item) => typeof item === "number" && Number.isSafeInteger(item))) return false;
  }
  for (const key of ["parentRef", "tabRef", "toggleState", "selectionState", "expandState"]) if (node[key] !== undefined && !bounded(node[key])) return false;
  for (const key of ["nameTruncated", "valueRedacted", "valueTruncated", "valueAccessible"]) if (node[key] !== undefined && typeof node[key] !== "boolean") return false;
  return true;
};
function targetIdentity(target: LocalSemanticTarget): string { return targetIdentityOf(target); }

/** Concrete target-addressed local semantic backend. Route and reservation are checked before dispatch. */
export class LocalUiaBackend {
  readonly #port: LocalUiaExecutionPort;
  readonly #route: ExecutionRouteAuthority;
  readonly #reservation: TargetReservation | undefined;
  readonly #session: string;
  readonly #owner: string;
  readonly #environment: string;
  readonly #now: () => number;
  #lease: LocalSemanticLease | undefined;
  #reservationTargetRef: string | undefined;
  #lastObservation: Readonly<{ targetIdentity: string; observation: LocalSemanticObservation }> | undefined;

  constructor(options: LocalUiaBackendOptions) {
    if (!options?.port || !options.route || !bounded(options.session, 128) || !bounded(options.environment, 128)) throw new TypeError("local UIA backend requires a port, route authority, session and environment");
    this.#port = options.port;
    this.#route = options.route;
    this.#reservation = options.reservation;
    this.#session = options.session;
    this.#owner = options.owner ?? createHash("sha256").update(options.session).digest("hex").slice(0, 32);
    this.#environment = options.environment;
    this.#now = options.now ?? (() => Date.now());
  }

  capabilities(): Readonly<{ method: string; [key: string]: boolean | string }> {
    return Object.freeze({ method: LOCAL_SEMANTIC_METHOD, inspect: true, semanticTree: true, setEmptyText: true, invoke: true, toggle: true, select: true, expandCollapse: true, setValue: true, scroll: true, compare: true, verify: true, read: true, wait: true, reserve: true, release: true, keyboardFidelity: false, pointer: false, foreground: false, clipboard: false, screenshots: false });
  }
  version(): number { return LOCAL_UIA_BACKEND_VERSION; }
  hasLease(): boolean { return this.#lease !== undefined; }
  close(): Promise<void> { return this.#port.close(); }

  #routeDecision(operation: LocalBackendRouteOperation, target: LocalSemanticTarget): { ok: true; mode: string } | { ok: false; code: string; stage: string } {
    const mapped = localRouteForBackendOperation(operation);
    if (!mapped) return { ok: false, code: "EXECUTION_ROUTE_NEED_INVALID", stage: "execution-route" };
    const need = { place: "existing-local" as const, operation: mapped.operation, semantics: mapped.semantics, targetRef: routeTargetRef({ appId: target.app, processId: target.processId, processStartTime: target.processStartUtcTicks, windowHandle: target.windowHandle }), environmentId: this.#environment, generation: this.#route.generation };
    const decision = this.#route.decide(need);
    return decision.allowed ? { ok: true, mode: mapped.mode } : { ok: false, code: decision.code, stage: decision.stage };
  }

  #reservationScope(target: LocalSemanticTarget, documentRef: string, controlRef: string, routeMode: string) {
    const reservationTargetRef = this.#reservationTargetRef ?? targetIdentity(target);
    const mode: ReservationRouteMode | undefined = routeMode === "background-uia" || routeMode === "foreground-takeover" ? routeMode : undefined;
    return { reservationTargetRef, expected: { generation: this.#route.generation, environmentId: this.#environment, targetRef: reservationTargetRef, documentRef, controlRef, ...(mode ? { routeMode: mode } : {}) } };
  }

  #reservationRefusal(target: LocalSemanticTarget, documentRef: string, controlRef: string, routeMode: string): { ok: false; code: string; stage: string } | undefined {
    if (!this.#reservation) return undefined;
    const { expected } = this.#reservationScope(target, documentRef, controlRef, routeMode);
    const current = this.#reservation.assertCurrent(expected);
    return current.ok ? undefined : { ok: false, code: current.code, stage: "reservation" };
  }

  #base(target: LocalSemanticTarget, documentRef: string, controlRef: string): Omit<LocalUiaPortRequest, "deadlineMonoMs"> {
    return {
      session: this.#session, owner: this.#owner, environment: this.#environment, target, documentRef, controlRef,
      ...this.#lease ? { leaseId: this.#lease.leaseId, leaseGeneration: this.#lease.leaseGeneration, actionDigest: this.#lease.actionDigest } : {},
    };
  }

  #isDiscoverRef(value: string): boolean { return value === "discover" || value === "auto"; }
  #validReference(value: unknown): value is string { return bounded(value) && hex64.test(value); }

  /**
   * Bind one requested opaque reference to the latest observation. A stale
   * observation or a changed document/control identity refuses before any
   * dispatch; callers must re-observe rather than replaying an old reference.
   */
  #assertObservationBinding(target: LocalSemanticTarget, documentRef: string, controlRef: string, sceneRevision?: string): { ok: true } | { ok: false; code: string; stage: string } {
    const latest = this.#lastObservation;
    if (!latest) return { ok: true };
    if (latest.targetIdentity !== targetIdentity(target)) return { ok: false, code: "LOCAL_SEMANTIC_TARGET_MISMATCH", stage: "verification" };
    if (latest.observation.expiresAtMonoMs <= this.#now()) return { ok: false, code: "LOCAL_SEMANTIC_OBSERVATION_STALE", stage: "verification" };
    if (!this.#isDiscoverRef(documentRef) && latest.observation.documentRef !== documentRef) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
    if (!this.#isDiscoverRef(controlRef) && latest.observation.controlRef !== controlRef) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
    if (sceneRevision !== undefined && latest.observation.sceneRevision !== undefined && latest.observation.sceneRevision !== sceneRevision) return { ok: false, code: "LOCAL_SCENE_STALE", stage: "verification" };
    return { ok: true };
  }

  #leaseMatches(lease: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string }>, target: LocalSemanticTarget, documentRef: string, controlRef: string): boolean {
    return lease.target.windowHandle === target.windowHandle && lease.target.processId === target.processId && lease.target.processStartUtcTicks === target.processStartUtcTicks && lease.target.app.toUpperCase() === target.app.toUpperCase() && lease.documentRef === documentRef && lease.controlRef === controlRef;
  }

  async inspect(target: LocalSemanticTarget, documentRef: string, controlRef: string, expectedIdentity?: string): Promise<LocalUiaResult<LocalSemanticObservation>> {
    const route = this.#routeDecision("inspect", target);
    if (!route.ok) return route;
    if (!bounded(documentRef) || !bounded(controlRef)) return { ok: false, code: "LOCAL_SEMANTIC_REFERENCE_INVALID", stage: "local-uia" };
    try {
      const observation = await this.#port.inspect({ ...this.#base(target, documentRef, controlRef), deadlineMonoMs: this.#now() + 5_000 });
      if (!isObservation(observation)) return { ok: false, code: "LOCAL_SEMANTIC_OBSERVATION_INVALID", stage: "verification" };
      if (observation.targetIdentity !== targetIdentity(target) || (expectedIdentity && observation.targetIdentity !== expectedIdentity)) return { ok: false, code: "LOCAL_SEMANTIC_TARGET_MISMATCH", stage: "verification" };
      if (!this.#validReference(observation.documentRef) || !this.#validReference(observation.controlRef)) return { ok: false, code: "LOCAL_EDITOR_IDENTITY_MISSING", stage: "verification" };
      if (!hex64.test(observation.valueDigest) || !hex64.test(observation.ancestryDigest)) return { ok: false, code: "LOCAL_SEMANTIC_OBSERVATION_INVALID", stage: "verification" };
      if (observation.expiresAtMonoMs <= observation.observedAtMonoMs) return { ok: false, code: "LOCAL_SEMANTIC_OBSERVATION_INVALID", stage: "verification" };
      if (observation.expiresAtMonoMs <= this.#now()) return { ok: false, code: "LOCAL_SEMANTIC_OBSERVATION_STALE", stage: "verification" };
      // Explicit document/control requests must resolve to the same opaque identity;
      // a different identity means the target changed (for example a switched tab).
      if (!this.#isDiscoverRef(documentRef) && observation.documentRef !== documentRef) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
      if (!this.#isDiscoverRef(controlRef) && observation.controlRef !== controlRef) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
      const frozen = Object.freeze({ ...observation });
      this.#lastObservation = Object.freeze({ targetIdentity: frozen.targetIdentity, observation: frozen });
      recordObservationRouteFacts(this.#route, frozen);
      return { ok: true, value: frozen };
    } catch (error) { return { ok: false, code: workerFailureCode(error), stage: "local-uia" }; }
  }

  async reserve(grant: ReservationGrant, reservationTarget: ReservationTarget, target: LocalSemanticTarget, documentRef: string, controlRef: string, text: string): Promise<LocalUiaResult<Readonly<{ leaseId: string; leaseGeneration: number; actionDigest: string; observation: LocalSemanticObservation }>>> {
    const route = this.#routeDecision("reserve", target);
    if (!route.ok) return route;
    if (route.mode !== "background-uia" || (grant.routeMode !== undefined && grant.routeMode !== "background-uia")) return { ok: false, code: "RESERVATION_MODE_UNSUPPORTED", stage: "reservation" };
    if (this.#lease) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_EXISTS", stage: "reservation" };
    if (!this.#validReference(documentRef) || !this.#validReference(controlRef)) return { ok: false, code: "LOCAL_SEMANTIC_REFERENCE_INVALID", stage: "reservation" };
    const binding = this.#assertObservationBinding(target, documentRef, controlRef);
    if (!binding.ok) return binding;
    if (!this.#validText(text)) return { ok: false, code: "LOCAL_SEMANTIC_TEXT_INVALID", stage: "reservation" };
    // Resolve and validate one concrete empty editor before acquiring any reservation or exclusion.
    const pre = await this.inspect(target, documentRef, controlRef, targetIdentity(target));
    if (!pre.ok) return pre;
    const preEligible = this.#eligible(pre.value);
    if (!preEligible.ok) return preEligible;
    if (!pre.value.empty || pre.value.valueLength !== 0) return { ok: false, code: "SET_TEXT_REQUIRES_CONFIRMED_EMPTY", stage: "verification" };
    let reservationAcquired = false;
    const releaseAcquiredReservation = async (): Promise<boolean> => {
      if (!reservationAcquired || !this.#reservation) return true;
      reservationAcquired = false;
      this.#reservationTargetRef = undefined;
      const released = await this.#reservation.releaseAndVerify("cancel").catch(() => undefined);
      return released?.ok === true;
    };
    if (this.#reservation) {
      const acquired = await this.#reservation.acquire(grant, reservationTarget);
      if (!acquired.ok) return { ok: false, code: acquired.code, stage: "reservation" };
      reservationAcquired = true;
      // The driver owns the accepted grant targetRef (structured in production, hash in legacy fixtures).
      this.#reservationTargetRef = grant.targetRef;
    }
    const leaseId = randomBytes(32).toString("hex");
    const leaseGeneration = 1;
    const deadlineMonoMs = this.#now() + 5_000;
    const actionDigest = createHash("sha256").update(JSON.stringify([LOCAL_SEMANTIC_PROTOCOL_VERSION, this.#session, this.#environment, target.app.toUpperCase(), target.processId, target.processStartUtcTicks, target.windowHandle, documentRef, controlRef, leaseId, leaseGeneration, text, deadlineMonoMs]), "utf8").digest("hex");
    const request: LocalUiaPortRequest = { session: this.#session, owner: this.#owner, environment: this.#environment, target, documentRef, controlRef, leaseId, leaseGeneration, actionDigest, deadlineMonoMs };
    const refuseAfterDispatch = async (result: { ok: false; code: string; stage: string }): Promise<LocalUiaResult<never>> => {
      await this.#port.release(request).catch(() => undefined);
      const cleanup = await releaseAcquiredReservation();
      return cleanup ? result : { ok: false, code: "LOCAL_SEMANTIC_RESERVATION_CLEANUP_UNCERTAIN", stage: "reservation" };
    };
    try {
      const reserved = await this.#port.reserve(request);
      const ack = reserved.ack;
      if (ack.leaseId !== leaseId || ack.leaseGeneration !== leaseGeneration || ack.targetIdentity !== targetIdentity(target) || ack.documentRef !== documentRef || ack.controlRef !== controlRef || !(ack.expiresAtMonoMs > this.#now()) || !Array.isArray(ack.surfaces) || ack.surfaces.length === 0) {
        return refuseAfterDispatch({ ok: false, code: "LOCAL_SEMANTIC_ACK_MISMATCH", stage: "reservation" });
      }
      const observation = await this.inspect(target, documentRef, controlRef, targetIdentity(target));
      if (!observation.ok) return refuseAfterDispatch(observation);
      const eligible = this.#eligible(observation.value);
      if (!eligible.ok) return refuseAfterDispatch(eligible);
      if (!observation.value.empty || observation.value.valueLength !== 0) return refuseAfterDispatch({ ok: false, code: "SET_TEXT_REQUIRES_CONFIRMED_EMPTY", stage: "verification" });
      if (observation.value.ancestryDigest !== pre.value.ancestryDigest) return refuseAfterDispatch({ ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" });
      this.#lease = Object.freeze({ leaseId, leaseGeneration, actionDigest, target, documentRef, controlRef, ancestryDigest: observation.value.ancestryDigest, expiresAtMonoMs: ack.expiresAtMonoMs });
      return { ok: true, value: Object.freeze({ leaseId, leaseGeneration, actionDigest, observation: observation.value }) };
    } catch (error) {
      await this.#port.release(request).catch(() => undefined);
      const cleanup = await releaseAcquiredReservation();
      return { ok: false, code: cleanup ? workerFailureCode(error) : "LOCAL_SEMANTIC_RESERVATION_CLEANUP_UNCERTAIN", stage: "reservation" };
    }
  }

  /** Closed semantic node set: tree when the worker returns one, synthesized single node for legacy fixtures. */
  #observationNodes(observation: LocalSemanticObservation): readonly LocalSemanticNode[] {
    if (observation.nodes !== undefined) return observation.nodes;
    const synthetic: LocalSemanticNode = Object.freeze({
      nodeRef: observation.controlRef, controlType: observation.controlType, role: observation.controlType.replace(/^ControlType\./u, "").toLowerCase(),
      name: "", bounds: null, enabled: observation.writable || !observation.password, offscreen: false, focused: false,
      password: observation.password, editable: observation.writable, readOnly: !observation.writable,
      patterns: observation.writable ? ["value"] : [], modal: observation.modal, ownedDialog: false,
      documentRef: observation.documentRef, ancestryDigest: observation.ancestryDigest, depth: 0,
      value: undefined, valueRedacted: observation.password, valueTruncated: false, valueAccessible: false,
      valueLength: observation.valueLength, valueDigest: observation.valueDigest,
    });
    return [synthetic];
  }

  #resolveNode(observation: LocalSemanticObservation, nodeRef: string, sceneRevision?: string): { ok: true; node: LocalSemanticNode; sceneRevision: string } | { ok: false; code: string; stage: string } {
    const currentScene = observation.sceneRevision ?? observation.documentRef;
    if (sceneRevision !== undefined && sceneRevision !== currentScene) return { ok: false, code: "LOCAL_SCENE_STALE", stage: "verification" };
    if (observation.truncated === true && !this.#observationNodes(observation).some((node) => node.nodeRef === nodeRef)) return { ok: false, code: "LOCAL_OBSERVATION_TRUNCATED", stage: "verification" };
    const matches = this.#observationNodes(observation).filter((node) => node.nodeRef === nodeRef);
    if (matches.length === 0) return { ok: false, code: "LOCAL_NODE_STALE", stage: "verification" };
    if (matches.length > 1) return { ok: false, code: "LOCAL_NODE_AMBIGUOUS", stage: "verification" };
    const node = matches[0]!;
    if (node.password) return { ok: false, code: "LOCAL_EDITOR_PASSWORD_PROTECTED", stage: "verification" };
    if ((observation.modalPresent === true || observation.modal) && !node.modal && !node.ownedDialog) return { ok: false, code: "LOCAL_MODAL_PRESENT", stage: "verification" };
    return { ok: true, node, sceneRevision: currentScene };
  }

  #actionLease(target: LocalSemanticTarget, documentRef: string, controlRef: string, sceneRevision?: string): { ok: true; lease: LocalSemanticLease } | { ok: false; code: string; stage: string } {
    const lease = this.#lease;
    if (!lease) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_REQUIRED", stage: "acting" };
    if (!this.#leaseMatches(lease, target, documentRef, controlRef)) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_SCOPE_MISMATCH", stage: "acting" };
    if (this.#now() >= lease.expiresAtMonoMs) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_EXPIRED", stage: "acting" };
    const binding = this.#assertObservationBinding(target, documentRef, controlRef, sceneRevision);
    if (!binding.ok) return binding;
    return { ok: true, lease };
  }

  #normalizeActionResult(value: unknown): LocalSemanticActionPortResult | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    if (typeof record.dispatched !== "boolean" || typeof record.verified !== "boolean") return undefined;
    const postcondition = record.postcondition === "verified" || record.postcondition === "failed" || record.postcondition === "unverified" ? record.postcondition : (record.verified ? "verified" : "unverified");
    return Object.freeze({
      dispatched: record.dispatched, verified: record.verified, postcondition,
      ...(typeof record.code === "string" && record.code.length > 0 && record.code.length <= 64 ? { code: record.code } : {}),
      ...(typeof record.valueDigest === "string" && hex64.test(record.valueDigest) ? { valueDigest: record.valueDigest } : {}),
      ...(typeof record.oldValueDigest === "string" && hex64.test(record.oldValueDigest) ? { oldValueDigest: record.oldValueDigest } : {}),
      ...(typeof record.length === "number" && Number.isSafeInteger(record.length) && record.length >= 0 ? { length: record.length } : {}),
      ...(typeof record.nodeRef === "string" && hex64.test(record.nodeRef) ? { nodeRef: record.nodeRef } : {}),
      ...(typeof record.sceneRevision === "string" && bounded(record.sceneRevision) ? { sceneRevision: record.sceneRevision } : {}),
      ...(typeof record.nodeResolved === "boolean" ? { nodeResolved: record.nodeResolved } : {}),
    });
  }

  #eligible(observation: LocalSemanticObservation): { ok: true } | { ok: false; code: string; stage: string } {
    if (!observation.unique) return { ok: false, code: "LOCAL_EDITOR_AMBIGUOUS", stage: "verification" };
    if (observation.password) return { ok: false, code: "LOCAL_EDITOR_PASSWORD_PROTECTED", stage: "verification" };
    if (observation.modal) return { ok: false, code: "LOCAL_MODAL_PRESENT", stage: "verification" };
    if (!bounded(observation.controlType)) return { ok: false, code: "LOCAL_EDITOR_IDENTITY_MISSING", stage: "verification" };
    if (!hex64.test(observation.controlRef) || !hex64.test(observation.documentRef)) return { ok: false, code: "LOCAL_EDITOR_IDENTITY_MISSING", stage: "verification" };
    if (observation.empty !== (observation.valueLength === 0)) return { ok: false, code: "LOCAL_EDITOR_STATE_INVALID", stage: "verification" };
    if (!observation.writable) return { ok: false, code: "LOCAL_EDITOR_NOT_WRITABLE", stage: "verification" };
    return { ok: true };
  }

  #validText(text: string): boolean {
    if (typeof text !== "string" || text.length === 0 || text.length > LOCAL_SEMANTIC_MAX_TEXT_BYTES || Buffer.byteLength(text, "utf8") > LOCAL_SEMANTIC_MAX_TEXT_BYTES) return false;
    for (const character of text) { const code = character.codePointAt(0) ?? 0; if (code === 0) return false; }
    return true;
  }

  /** Set literal text in one confirmed-empty editor, then re-resolve and compare the full value. */
  async setEmptyText(operationInput: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; text: string; expectedValue?: string }>): Promise<LocalUiaResult<Readonly<{ verified: true; valueDigest: string; length: number; documentRef: string; controlRef: string }>>> {
    const route = this.#routeDecision("act-set-empty-text", operationInput.target);
    if (!route.ok) return route;
    if (route.mode !== "background-uia") return { ok: false, code: "RESERVATION_MODE_UNSUPPORTED", stage: "execution-route" };
    const lease = this.#lease;
    if (!lease) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_REQUIRED", stage: "acting" };
    if (!this.#leaseMatches(lease, operationInput.target, operationInput.documentRef, operationInput.controlRef)) {
      return { ok: false, code: "LOCAL_SEMANTIC_LEASE_SCOPE_MISMATCH", stage: "acting" };
    }
    if (this.#now() >= lease.expiresAtMonoMs) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_EXPIRED", stage: "acting" };
    const binding = this.#assertObservationBinding(operationInput.target, operationInput.documentRef, operationInput.controlRef);
    if (!binding.ok) return binding;
    if (!this.#validText(operationInput.text)) return { ok: false, code: "LOCAL_SEMANTIC_TEXT_INVALID", stage: "acting" };
    if (operationInput.expectedValue !== undefined && operationInput.expectedValue !== "") return { ok: false, code: "SET_TEXT_REQUIRES_CONFIRMED_EMPTY", stage: "acting" };
    const reservationTargetRef = this.#reservationTargetRef ?? targetIdentity(operationInput.target);
    const expectedReservation = { generation: this.#route.generation, environmentId: this.#environment, targetRef: reservationTargetRef, documentRef: operationInput.documentRef, controlRef: operationInput.controlRef, routeMode: "background-uia" as const };
    if (this.#reservation) {
      const current = this.#reservation.assertCurrent(expectedReservation);
      if (!current.ok) return { ok: false, code: current.code, stage: "acting" };
    }
    // Fresh pre-dispatch observation must still prove one empty, writable, non-password editor.
    const before = await this.inspect(operationInput.target, operationInput.documentRef, operationInput.controlRef, targetIdentity(operationInput.target));
    if (!before.ok) return before;
    const eligible = this.#eligible(before.value);
    if (!eligible.ok) return eligible;
    if (!before.value.empty || before.value.valueLength !== 0) return { ok: false, code: "SET_TEXT_REQUIRES_CONFIRMED_EMPTY", stage: "acting" };
    if (before.value.ancestryDigest !== lease.ancestryDigest) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "acting" };
    let dispatched = false;
    const run = async (assertStillCurrent?: () => { ok: true } | { ok: false; code: string; state: string }): Promise<LocalUiaResult<Readonly<{ verified: true; valueDigest: string; length: number; documentRef: string; controlRef: string }>>> => {
      if (assertStillCurrent) { const current = assertStillCurrent(); if (!current.ok) return { ok: false, code: current.code, stage: "acting" }; }
      const request = { ...this.#base(operationInput.target, operationInput.documentRef, operationInput.controlRef), text: operationInput.text, expectedValue: "", deadlineMonoMs: this.#now() + 5_000 };
      let acted: Awaited<ReturnType<LocalUiaExecutionPort["actSetEmptyText"]>>;
      try { acted = await this.#port.actSetEmptyText({ ...request, text: operationInput.text }); }
      catch (error) {
        dispatched = !(error instanceof SemanticWorkerFailure && error.denied);
        return { ok: false, code: workerFailureCode(error), stage: "acting" };
      }
      dispatched = acted.dispatched;
      if (!acted.dispatched) return { ok: false, code: "LOCAL_SEMANTIC_NOT_DISPATCHED", stage: "acting" };
      if (!acted.verified || acted.postcondition !== "verified" || acted.length !== [...operationInput.text].length ||
          acted.valueDigest !== createHash("sha256").update(operationInput.text, "utf8").digest("hex")) {
        return { ok: false, code: "LOCAL_TEXT_VERIFICATION_FAILED", stage: "verification" };
      }
      // Re-resolve and compare the complete value independently; never replay a timeout.
      const after = await this.inspect(operationInput.target, operationInput.documentRef, operationInput.controlRef, targetIdentity(operationInput.target));
      if (!after.ok) return { ok: false, code: after.code === "LOCAL_DOCUMENT_IDENTITY_CHANGED" || after.code === "LOCAL_SEMANTIC_OBSERVATION_STALE" ? after.code : "LOCAL_VERIFY_OBSERVATION_FAILED", stage: "verification" };
      const afterEligible = this.#eligible(after.value);
      if (!afterEligible.ok) return afterEligible;
      if (after.value.documentRef !== lease.documentRef || after.value.controlRef !== lease.controlRef || after.value.ancestryDigest !== before.value.ancestryDigest) {
        return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
      }
      const compared = await this.#port.compare({ ...this.#base(operationInput.target, operationInput.documentRef, operationInput.controlRef), compareValue: operationInput.text, deadlineMonoMs: this.#now() + 5_000 });
      if (compared.documentRef !== lease.documentRef || compared.controlRef !== lease.controlRef) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
      const digest = createHash("sha256").update(operationInput.text, "utf8").digest("hex");
      if (!compared.matches || compared.valueDigest !== digest || compared.length !== [...operationInput.text].length || compared.valueDigest !== after.value.valueDigest) {
        return { ok: false, code: "LOCAL_TEXT_VERIFICATION_FAILED", stage: "verification" };
      }
      const verified = await this.#port.verify({ ...this.#base(operationInput.target, operationInput.documentRef, operationInput.controlRef), expectedValue: operationInput.text, deadlineMonoMs: this.#now() + 5_000 });
      if (!verified.verified || !verified.matches || verified.valueDigest !== digest || verified.length !== [...operationInput.text].length) return { ok: false, code: "LOCAL_TEXT_VERIFICATION_FAILED", stage: "verification" };
      return { ok: true, value: Object.freeze({ verified: true as const, valueDigest: digest, length: [...operationInput.text].length, documentRef: operationInput.documentRef, controlRef: operationInput.controlRef }) };
    };
    if (this.#reservation) {
      const ran = await this.#reservation.runExclusive(async (context) => run(() => context.assertCurrent()), { expected: expectedReservation });
      return effectResult(ran.ok ? ran.value : { ok: false, code: ran.code, stage: "reservation" }, dispatched);
    }
    return effectResult(await run(), dispatched);
  }

  #verificationLease(target: LocalSemanticTarget, documentRef: string, controlRef: string): { ok: true; lease: LocalSemanticLease } | { ok: false; code: string; stage: string } {
    const lease = this.#lease;
    if (!lease) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_REQUIRED", stage: "verification" };
    if (!this.#leaseMatches(lease, target, documentRef, controlRef)) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_SCOPE_MISMATCH", stage: "verification" };
    if (this.#now() >= lease.expiresAtMonoMs) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_EXPIRED", stage: "verification" };
    const binding = this.#assertObservationBinding(target, documentRef, controlRef);
    if (!binding.ok) return binding;
    return { ok: true, lease };
  }

  /** Reserve a target/document scope for a closed background semantic action on a fresh node. */
  async reserveSemantic(grant: ReservationGrant, reservationTarget: ReservationTarget, target: LocalSemanticTarget, documentRef: string, controlRef: string, input: Readonly<{ sceneRevision?: string; nodeRef?: string }> = {}): Promise<LocalUiaResult<Readonly<{ leaseId: string; leaseGeneration: number; actionDigest: string; sceneRevision?: string; observation: LocalSemanticObservation }>>> {
    const route = this.#routeDecision("reserve", target);
    if (!route.ok) return route;
    if (route.mode !== "background-uia" || (grant.routeMode !== undefined && grant.routeMode !== "background-uia")) return { ok: false, code: "RESERVATION_MODE_UNSUPPORTED", stage: "reservation" };
    if (this.#lease) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_EXISTS", stage: "reservation" };
    if (!this.#validReference(documentRef) || !this.#validReference(controlRef)) return { ok: false, code: "LOCAL_SEMANTIC_REFERENCE_INVALID", stage: "reservation" };
    const binding = this.#assertObservationBinding(target, documentRef, controlRef, input.sceneRevision);
    if (!binding.ok) return binding;
    const pre = await this.inspect(target, documentRef, controlRef, targetIdentity(target));
    if (!pre.ok) return pre;
    if (pre.value.truncated === true) return { ok: false, code: "LOCAL_OBSERVATION_TRUNCATED", stage: "verification" };
    if (input.nodeRef !== undefined) {
      const resolved = this.#resolveNode(pre.value, input.nodeRef, input.sceneRevision);
      if (!resolved.ok) return resolved;
    } else if (pre.value.modalPresent === true || pre.value.modal) {
      return { ok: false, code: "LOCAL_MODAL_PRESENT", stage: "verification" };
    }
    let reservationAcquired = false;
    const releaseAcquiredReservation = async (): Promise<boolean> => {
      if (!reservationAcquired || !this.#reservation) return true;
      reservationAcquired = false;
      this.#reservationTargetRef = undefined;
      const released = await this.#reservation.releaseAndVerify("cancel").catch(() => undefined);
      return released?.ok === true;
    };
    if (this.#reservation) {
      const acquired = await this.#reservation.acquire(grant, reservationTarget);
      if (!acquired.ok) return { ok: false, code: acquired.code, stage: "reservation" };
      reservationAcquired = true;
      this.#reservationTargetRef = grant.targetRef;
    }
    const leaseId = randomBytes(32).toString("hex");
    const leaseGeneration = 1;
    const deadlineMonoMs = this.#now() + 5_000;
    const actionDigest = createHash("sha256").update(JSON.stringify([LOCAL_SEMANTIC_PROTOCOL_VERSION, this.#session, this.#environment, target.app.toUpperCase(), target.processId, target.processStartUtcTicks, target.windowHandle, documentRef, controlRef, input.sceneRevision ?? "", input.nodeRef ?? "", leaseId, leaseGeneration, deadlineMonoMs]), "utf8").digest("hex");
    const request: LocalUiaPortRequest = { session: this.#session, owner: this.#owner, environment: this.#environment, target, documentRef, controlRef, leaseId, leaseGeneration, actionDigest, mode: "semantic", ...(input.sceneRevision ? { sceneRevision: input.sceneRevision } : {}), ...(input.nodeRef ? { nodeRef: input.nodeRef } : {}), deadlineMonoMs };
    const refuseAfterDispatch = async (result: { ok: false; code: string; stage: string }): Promise<LocalUiaResult<never>> => {
      await this.#port.release(request).catch(() => undefined);
      const cleanup = await releaseAcquiredReservation();
      return cleanup ? result : { ok: false, code: "LOCAL_SEMANTIC_RESERVATION_CLEANUP_UNCERTAIN", stage: "reservation" };
    };
    try {
      const reserved = await this.#port.reserve(request);
      const ack = reserved.ack;
      if (ack.leaseId !== leaseId || ack.leaseGeneration !== leaseGeneration || ack.targetIdentity !== targetIdentity(target) || ack.documentRef !== documentRef || ack.controlRef !== controlRef || !(ack.expiresAtMonoMs > this.#now()) || !Array.isArray(ack.surfaces) || ack.surfaces.length === 0) {
        return refuseAfterDispatch({ ok: false, code: "LOCAL_SEMANTIC_ACK_MISMATCH", stage: "reservation" });
      }
      const observation = await this.inspect(target, documentRef, controlRef, targetIdentity(target));
      if (!observation.ok) return refuseAfterDispatch(observation);
      if (observation.value.truncated === true) return refuseAfterDispatch({ ok: false, code: "LOCAL_OBSERVATION_TRUNCATED", stage: "verification" });
      if (input.sceneRevision !== undefined && observation.value.sceneRevision !== undefined && observation.value.sceneRevision !== input.sceneRevision) return refuseAfterDispatch({ ok: false, code: "LOCAL_SCENE_STALE", stage: "verification" });
      if (observation.value.ancestryDigest !== pre.value.ancestryDigest && input.nodeRef === undefined) return refuseAfterDispatch({ ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" });
      const scene = observation.value.sceneRevision;
      this.#lease = Object.freeze({ leaseId, leaseGeneration, actionDigest, target, documentRef, controlRef, ancestryDigest: observation.value.ancestryDigest, ...(scene ? { sceneRevision: scene } : {}), expiresAtMonoMs: ack.expiresAtMonoMs });
      return { ok: true, value: Object.freeze({ leaseId, leaseGeneration, actionDigest, ...(scene ? { sceneRevision: scene } : {}), observation: observation.value }) };
    } catch (error) {
      await this.#port.release(request).catch(() => undefined);
      const cleanup = await releaseAcquiredReservation();
      return { ok: false, code: cleanup ? workerFailureCode(error) : "LOCAL_SEMANTIC_RESERVATION_CLEANUP_UNCERTAIN", stage: "reservation" };
    }
  }

  #nodeActionInput(target: LocalSemanticTarget, documentRef: string, controlRef: string, nodeRef: string, sceneRevision: string): LocalUiaRequestWithNode {
    return { ...this.#base(target, documentRef, controlRef), nodeRef, sceneRevision, targetIdentity: targetIdentity(target), deadlineMonoMs: this.#now() + 5_000 };
  }

  async #performNodeAction(
    operation: "invoke" | "toggle" | "select" | "expand-collapse" | "set-value" | "act-scroll" | "act-wait",
    input: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; nodeRef: string; sceneRevision?: string; value?: string; expectedValue?: string; option?: string; amount?: number; expandAction?: "expand" | "collapse" | "toggle"; direction?: "vertical" | "horizontal"; waitMs?: number }>,
  ): Promise<LocalUiaResult<Readonly<{ verified: true; postcondition: "verified"; dispatched: boolean; nodeRef: string; sceneRevision?: string; valueDigest?: string; oldValueDigest?: string; length?: number; toggleState?: string; selectionState?: string; expandState?: string }>>> {
    const route = this.#routeDecision(operation, input.target);
    if (!route.ok) return route;
    if (route.mode !== "background-uia") return { ok: false, code: "RESERVATION_MODE_UNSUPPORTED", stage: "execution-route" };
    if (!this.#validReference(input.nodeRef)) return { ok: false, code: "LOCAL_SEMANTIC_REFERENCE_INVALID", stage: "acting" };
    const scoped = this.#actionLease(input.target, input.documentRef, input.controlRef, input.sceneRevision);
    if (!scoped.ok) return scoped;
    const { expected: expectedReservation } = this.#reservationScope(input.target, input.documentRef, input.controlRef, "background-uia");
    const beforeReservation = this.#reservationRefusal(input.target, input.documentRef, input.controlRef, "background-uia");
    if (beforeReservation) return beforeReservation;
    type NodeActionResult = LocalUiaResult<Readonly<{ verified: true; postcondition: "verified"; dispatched: boolean; nodeRef: string; sceneRevision?: string; valueDigest?: string; oldValueDigest?: string; length?: number; toggleState?: string; selectionState?: string; expandState?: string }>>;
    let dispatched = false;
    const execute = async (assertStillCurrent?: () => { ok: true } | { ok: false; code: string; state: string }): Promise<NodeActionResult> => {
    // Fresh re-resolution at the write boundary; stale scene/node/pdfwa refuses before any dispatch.
    const before = await this.inspect(input.target, input.documentRef, input.controlRef, targetIdentity(input.target));
    if (!before.ok) return before;
    const resolved = this.#resolveNode(before.value, input.nodeRef, input.sceneRevision);
    if (!resolved.ok) return resolved;
    const node = resolved.node;
    if (!node.enabled) return { ok: false, code: "LOCAL_CONTROL_DISABLED", stage: "verification" };
    if (operation === "invoke" && !node.patterns.includes("invoke")) return { ok: false, code: "LOCAL_PATTERN_UNSUPPORTED", stage: "verification" };
    if (operation === "toggle" && !node.patterns.includes("toggle")) return { ok: false, code: "LOCAL_PATTERN_UNSUPPORTED", stage: "verification" };
    if (operation === "select" && !node.patterns.includes("selection-item") && !node.patterns.includes("selection") && input.option === undefined && input.value === undefined) return { ok: false, code: "LOCAL_PATTERN_UNSUPPORTED", stage: "verification" };
    if (operation === "expand-collapse" && !node.patterns.includes("expand-collapse")) return { ok: false, code: "LOCAL_PATTERN_UNSUPPORTED", stage: "verification" };
    if (operation === "act-scroll" && !(input.amount !== undefined && Number.isSafeInteger(input.amount) && input.amount !== 0 && Math.abs(input.amount) <= 10_000)) return { ok: false, code: "INPUT_PROPOSAL_INVALID", stage: "acting" };
    let oldValue: string | undefined;
    if (operation === "set-value") {
      if (node.password) return { ok: false, code: "LOCAL_EDITOR_PASSWORD_PROTECTED", stage: "verification" };
      if (!node.editable || node.readOnly || !node.patterns.includes("value")) return { ok: false, code: "LOCAL_EDITOR_NOT_WRITABLE", stage: "verification" };
      if (node.valueAccessible === false || node.valueTruncated === true || typeof node.value !== "string") return { ok: false, code: "LOCAL_VALUE_READBACK_UNAVAILABLE", stage: "verification" };
      oldValue = node.value;
      if (input.expectedValue !== undefined && input.expectedValue !== oldValue) return { ok: false, code: "LOCAL_VALUE_BINDING_MISMATCH", stage: "verification" };
      if (typeof input.value !== "string") return { ok: false, code: "INPUT_PROPOSAL_INVALID", stage: "acting" };
    }
    const base = this.#nodeActionInput(input.target, input.documentRef, input.controlRef, node.nodeRef, resolved.sceneRevision);
    if (assertStillCurrent) { const current = assertStillCurrent(); if (!current.ok) return { ok: false, code: current.code, stage: "reservation" }; }
    let raw: LocalSemanticActionPortResult | undefined;
    try {
      switch (operation) {
        case "invoke":
          if (!this.#port.invoke) return { ok: false, code: "LOCAL_SEMANTIC_ACTION_UNSUPPORTED", stage: "acting" };
          raw = await this.#port.invoke(base); break;
        case "toggle":
          if (!this.#port.toggle) return { ok: false, code: "LOCAL_SEMANTIC_ACTION_UNSUPPORTED", stage: "acting" };
          raw = await this.#port.toggle(base); break;
        case "select":
          if (!this.#port.select) return { ok: false, code: "LOCAL_SEMANTIC_ACTION_UNSUPPORTED", stage: "acting" };
          raw = await this.#port.select({ ...base, ...(input.option === undefined ? {} : { option: input.option }), ...(input.value === undefined ? {} : { value: input.value }) }); break;
        case "expand-collapse":
          if (!this.#port.expandCollapse) return { ok: false, code: "LOCAL_SEMANTIC_ACTION_UNSUPPORTED", stage: "acting" };
          raw = await this.#port.expandCollapse({ ...base, expandAction: input.expandAction ?? "toggle" }); break;
        case "set-value":
          if (!this.#port.setValue) return { ok: false, code: "LOCAL_SEMANTIC_ACTION_UNSUPPORTED", stage: "acting" };
          raw = await this.#port.setValue({ ...base, value: input.value!, expectedValue: oldValue! }); break;
        case "act-scroll":
          if (!this.#port.scroll) return { ok: false, code: "LOCAL_SEMANTIC_ACTION_UNSUPPORTED", stage: "acting" };
          raw = await this.#port.scroll({ ...base, amount: input.amount!, direction: input.direction ?? "vertical" }); break;
        case "act-wait":
          if (!this.#port.wait) return { ok: false, code: "LOCAL_SEMANTIC_ACTION_UNSUPPORTED", stage: "acting" };
          raw = await this.#port.wait({ ...this.#base(input.target, input.documentRef, input.controlRef), deadlineMonoMs: this.#now() + 5_000, nodeRef: node.nodeRef, sceneRevision: resolved.sceneRevision, targetIdentity: targetIdentity(input.target), waitMs: input.waitMs ?? 0 }); break;
      }
    } catch (error) {
      dispatched = operation !== "act-wait" && !(error instanceof SemanticWorkerFailure && error.denied);
      return { ok: false, code: workerFailureCode(error), stage: "acting" };
    }
    dispatched = operation !== "act-wait" && raw?.dispatched !== false;
    const result = this.#normalizeActionResult(raw);
    if (!result) return { ok: false, code: "LOCAL_SEMANTIC_ACTION_RESULT_INVALID", stage: "verification" };
    if (result.dispatched === false && result.postcondition !== "verified") return { ok: false, code: result.code ?? "LOCAL_SEMANTIC_NOT_DISPATCHED", stage: "acting" };
    if (!result.verified || result.postcondition !== "verified") return { ok: false, code: operation === "set-value" ? "LOCAL_TEXT_VERIFICATION_FAILED" : "LOCAL_ACTION_VERIFICATION_FAILED", stage: "verification" };
    // Fresh read-back after the action; never replay on mismatch or timeout.
    const after = await this.inspect(input.target, input.documentRef, input.controlRef, targetIdentity(input.target));
    if (!after.ok) return { ok: false, code: after.code, stage: "verification" };
    const afterNode = this.#observationNodes(after.value).find((candidate) => candidate.nodeRef === node.nodeRef);
    if (!afterNode) return { ok: false, code: "LOCAL_NODE_STALE", stage: "verification" };
    if (operation === "invoke" && (after.value.truncated || !after.value.sceneRevision || after.value.sceneRevision === resolved.sceneRevision)) {
      // A successful InvokePattern call and a readable window do not prove an effect.
      return { ok: false, code: "LOCAL_ACTION_VERIFICATION_FAILED", stage: "verification" };
    }
    if (operation === "set-value") {
      if (typeof input.value !== "string" || after.value.truncated || afterNode.password || afterNode.valueAccessible === false || typeof afterNode.value !== "string") return { ok: false, code: "LOCAL_VALUE_READBACK_UNAVAILABLE", stage: "verification" };
      const digest = createHash("sha256").update(input.value, "utf8").digest("hex");
      const length = [...input.value].length;
      // A bounded preview may omit the end of the text or control characters.
      // Require both independent full-value checks in that case.
      if (afterNode.valueDigest !== digest || afterNode.valueLength !== length ||
          ((afterNode.valueTruncated || afterNode.value !== input.value) && (result.valueDigest !== digest || result.length !== length))) {
        return { ok: false, code: "LOCAL_TEXT_VERIFICATION_FAILED", stage: "verification" };
      }
      if (result.valueDigest !== undefined && result.valueDigest !== digest) return { ok: false, code: "LOCAL_TEXT_VERIFICATION_FAILED", stage: "verification" };
      return { ok: true, value: Object.freeze({ verified: true as const, postcondition: "verified" as const, dispatched: result.dispatched, nodeRef: node.nodeRef, sceneRevision: after.value.sceneRevision ?? resolved.sceneRevision, valueDigest: digest, oldValueDigest: createHash("sha256").update(oldValue ?? "", "utf8").digest("hex"), length }) };
    }
    if (operation === "toggle" && node.toggleState !== undefined && afterNode.toggleState !== undefined && afterNode.toggleState === node.toggleState) {
      return { ok: false, code: "LOCAL_ACTION_VERIFICATION_FAILED", stage: "verification" };
    }
    if (operation === "expand-collapse") {
      const desired = input.expandAction === "expand" ? "expanded" : input.expandAction === "collapse" ? "collapsed" : undefined;
      if (desired && afterNode.expandState !== undefined && afterNode.expandState !== desired) return { ok: false, code: "LOCAL_ACTION_VERIFICATION_FAILED", stage: "verification" };
    }
    if (operation === "select" && node.selectionState !== undefined && afterNode.selectionState !== undefined && afterNode.selectionState !== "selected" && input.option === undefined && input.value === undefined) {
      return { ok: false, code: "LOCAL_ACTION_VERIFICATION_FAILED", stage: "verification" };
    }
    return { ok: true, value: Object.freeze({
      verified: true as const, postcondition: "verified" as const, dispatched: result.dispatched, nodeRef: node.nodeRef,
      sceneRevision: after.value.sceneRevision ?? resolved.sceneRevision,
      ...(result.valueDigest ? { valueDigest: result.valueDigest } : {}),
      ...(afterNode.toggleState ? { toggleState: afterNode.toggleState } : {}),
      ...(afterNode.selectionState ? { selectionState: afterNode.selectionState } : {}),
      ...(afterNode.expandState ? { expandState: afterNode.expandState } : {}),
    }) };
    };
    if (this.#reservation) {
      const ran = await this.#reservation.runExclusive(async (context) => execute(() => context.assertCurrent()), { expected: expectedReservation });
      return effectResult(ran.ok ? ran.value : { ok: false, code: ran.code, stage: "reservation" }, dispatched);
    }
    return effectResult(await execute(), dispatched);
  }

  invoke(input: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; nodeRef: string; sceneRevision?: string }>) {
    return this.#performNodeAction("invoke", input);
  }
  toggle(input: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; nodeRef: string; sceneRevision?: string }>) {
    return this.#performNodeAction("toggle", input);
  }
  select(input: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; nodeRef: string; sceneRevision?: string; option?: string; value?: string }>) {
    return this.#performNodeAction("select", input);
  }
  expandCollapse(input: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; nodeRef: string; sceneRevision?: string; expandAction?: "expand" | "collapse" | "toggle" }>) {
    return this.#performNodeAction("expand-collapse", input);
  }
  setValue(input: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; nodeRef: string; sceneRevision?: string; value: string; expectedValue?: string }>) {
    return this.#performNodeAction("set-value", input);
  }
  scrollNode(input: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; nodeRef: string; sceneRevision?: string; amount: number; direction?: "vertical" | "horizontal" }>) {
    return this.#performNodeAction("act-scroll", input);
  }
  waitNode(input: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; nodeRef: string; sceneRevision?: string; waitMs?: number }>) {
    return this.#performNodeAction("act-wait", input);
  }
  async readNode(input: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; nodeRef?: string; sceneRevision?: string; compareValue?: string; expectedValue?: string }>): Promise<LocalUiaResult<Readonly<{ nodeRef: string; role: string; controlType: string; label: string; valueDigest: string; valueLength: number; valueTruncated: boolean; valueRedacted: boolean; matches?: boolean; patterns: readonly string[]; sceneRevision?: string }>>> {
    const route = this.#routeDecision("read", input.target);
    if (!route.ok) return route;
    if (route.mode !== "background-uia") return { ok: false, code: "RESERVATION_MODE_UNSUPPORTED", stage: "execution-route" };
    const scoped = this.#actionLease(input.target, input.documentRef, input.controlRef, input.sceneRevision);
    if (!scoped.ok) return scoped;
    const reservationRefusal = this.#reservationRefusal(input.target, input.documentRef, input.controlRef, "background-uia");
    if (reservationRefusal) return reservationRefusal;
    const fresh = await this.inspect(input.target, input.documentRef, input.controlRef, targetIdentity(input.target));
    if (!fresh.ok) return fresh;
    const nodeRef = input.nodeRef ?? this.#observationNodes(fresh.value)[0]?.nodeRef;
    if (!nodeRef) return { ok: false, code: "LOCAL_NODE_STALE", stage: "verification" };
    const resolved = this.#resolveNode(fresh.value, nodeRef, input.sceneRevision);
    if (!resolved.ok) return resolved;
    const node = resolved.node;
    const compareText = input.compareValue ?? input.expectedValue;
    const matches = compareText === undefined ? undefined : node.valueAccessible !== false && !node.valueTruncated && node.value === compareText;
    return { ok: true, value: Object.freeze({
      nodeRef: node.nodeRef, role: node.role, controlType: node.controlType, label: node.name,
      valueDigest: node.valueDigest, valueLength: node.valueLength, valueTruncated: node.valueTruncated === true,
      valueRedacted: node.password || node.valueAccessible === false,
      ...(matches === undefined ? {} : { matches }), patterns: node.patterns,
      ...(fresh.value.sceneRevision ? { sceneRevision: fresh.value.sceneRevision } : {}),
    }) };
  }

  async compare(target: LocalSemanticTarget, documentRef: string, controlRef: string, compareValue: string): Promise<LocalUiaResult<Readonly<{ matches: boolean; empty: boolean; valueDigest: string; length: number }>>> {
    const route = this.#routeDecision("compare", target);
    if (!route.ok) return route;
    if (route.mode !== "background-uia") return { ok: false, code: "RESERVATION_MODE_UNSUPPORTED", stage: "execution-route" };
    const scoped = this.#verificationLease(target, documentRef, controlRef);
    if (!scoped.ok) return scoped;
    const reservationRefusal = this.#reservationRefusal(target, documentRef, controlRef, "background-uia");
    if (reservationRefusal) return reservationRefusal;
    const fresh = await this.inspect(target, documentRef, controlRef, targetIdentity(target));
    if (!fresh.ok) return fresh;
    const eligible = this.#eligible(fresh.value);
    if (!eligible.ok) return eligible;
    if (fresh.value.ancestryDigest !== scoped.lease.ancestryDigest) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
    try {
      const result = await this.#port.compare({ ...this.#base(target, documentRef, controlRef), compareValue, deadlineMonoMs: this.#now() + 5_000 });
      if (result.documentRef !== scoped.lease.documentRef || result.controlRef !== scoped.lease.controlRef) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
      if (result.valueDigest !== fresh.value.valueDigest || result.length !== fresh.value.valueLength) return { ok: false, code: "LOCAL_SEMANTIC_VERIFICATION_MISMATCH", stage: "verification" };
      return { ok: true, value: Object.freeze({ matches: result.matches, empty: result.empty, valueDigest: result.valueDigest, length: result.length }) };
    } catch (error) { return { ok: false, code: workerFailureCode(error), stage: "verification" }; }
  }

  async verify(target: LocalSemanticTarget, documentRef: string, controlRef: string, expectedValue: string): Promise<LocalUiaResult<Readonly<{ verified: boolean; matches: boolean; empty: boolean; valueDigest: string; length: number }>>> {
    const route = this.#routeDecision("verify", target);
    if (!route.ok) return route;
    if (route.mode !== "background-uia") return { ok: false, code: "RESERVATION_MODE_UNSUPPORTED", stage: "execution-route" };
    const scoped = this.#verificationLease(target, documentRef, controlRef);
    if (!scoped.ok) return scoped;
    const reservationRefusal = this.#reservationRefusal(target, documentRef, controlRef, "background-uia");
    if (reservationRefusal) return reservationRefusal;
    const fresh = await this.inspect(target, documentRef, controlRef, targetIdentity(target));
    if (!fresh.ok) return fresh;
    const eligible = this.#eligible(fresh.value);
    if (!eligible.ok) return eligible;
    if (fresh.value.ancestryDigest !== scoped.lease.ancestryDigest) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
    try {
      const result = await this.#port.verify({ ...this.#base(target, documentRef, controlRef), expectedValue, deadlineMonoMs: this.#now() + 5_000 });
      if (result.valueDigest !== fresh.value.valueDigest || result.length !== fresh.value.valueLength) return { ok: false, code: "LOCAL_SEMANTIC_VERIFICATION_MISMATCH", stage: "verification" };
      return { ok: true, value: Object.freeze({ verified: result.verified, matches: result.matches, empty: result.empty, valueDigest: result.valueDigest, length: result.length }) };
    } catch (error) { return { ok: false, code: workerFailureCode(error), stage: "verification" }; }
  }

  async cancel(): Promise<LocalUiaResult<{ cancelled: boolean }>> {
    const lease = this.#lease;
    if (!lease) return { ok: true, value: { cancelled: true } };
    if (this.#reservation) this.#reservation.fence("cancel");
    try {
      const result = await this.#port.cancel({ ...this.#base(lease.target, lease.documentRef, lease.controlRef), deadlineMonoMs: this.#now() + 2_000 });
      if (result.cancelled !== true) return { ok: false, code: "LOCAL_SEMANTIC_CANCEL_UNCERTAIN", stage: "releasing" };
      this.#lease = undefined;
      this.#reservationTargetRef = undefined;
      this.#lastObservation = undefined;
      return { ok: true, value: Object.freeze({ cancelled: true }) };
    } catch { return { ok: false, code: "LOCAL_SEMANTIC_CANCEL_UNCERTAIN", stage: "releasing" }; }
  }

  async release(): Promise<LocalUiaResult<Readonly<{ released: true; targetUsable: boolean; heldInput: false }>>> {
    const lease = this.#lease;
    if (!lease) return { ok: true, value: Object.freeze({ released: true as const, targetUsable: true as const, heldInput: false as const }) };
    try {
      const released = await this.#port.release({ ...this.#base(lease.target, lease.documentRef, lease.controlRef), deadlineMonoMs: this.#now() + 5_000 });
      if (released.released !== true || released.verified !== true || released.targetUsable !== true || released.heldInput !== false) return { ok: false, code: "LOCAL_SEMANTIC_RELEASE_UNCERTAIN", stage: "releasing" };
      this.#lease = undefined;
      this.#reservationTargetRef = undefined;
      this.#lastObservation = undefined;
      return { ok: true, value: Object.freeze({ released: true as const, targetUsable: released.targetUsable === true, heldInput: false as const }) };
    } catch { return { ok: false, code: "LOCAL_SEMANTIC_RELEASE_UNCERTAIN", stage: "releasing" }; }
  }
}

type WorkerTransportOptions = Readonly<{
  executable: string;
  session: string;
  owner?: string;
  environment: string;
  spawnProcess?: typeof spawn;
  now?: () => number;
  timeoutMs?: number;
}>;

/**
 * Real `--semantic-worker` child-process adapter. It speaks only the closed
 * local semantic protocol; any unsolicited frame, version mismatch, timeout or
 * binding error terminates the disposable worker and never falls back to a
 * foreground/desktop guardian path.
 */
export class LocalSemanticWorkerPort implements LocalUiaExecutionPort {
  readonly #proc: ChildProcessWithoutNullStreams;
  readonly #session: string;
  readonly #owner: string;
  readonly #environment: string;
  readonly #key = randomBytes(32);
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #decoder = new LocalSemanticFrameDecoder(LOCAL_SEMANTIC_MAX_RESPONSE_BYTES);
  #sequence = 0;
  #busy = false;
  #closed = false;
  #capabilities: Readonly<Record<string, boolean>> = Object.freeze({});
  #greeted = false;

  constructor(options: WorkerTransportOptions) {
    if (!bounded(options.executable, 1024) || !bounded(options.session, 128) || !bounded(options.environment, 128)) throw new TypeError("local semantic worker requires executable/session/environment");
    this.#session = options.session;
    this.#owner = options.owner && /^[a-f0-9]{32}$/u.test(options.owner) ? options.owner : createHash("sha256").update(options.session).digest("hex").slice(0, 32);
    this.#environment = options.environment;
    this.#now = options.now ?? (() => Date.now());
    this.#timeoutMs = options.timeoutMs ?? 5_000;
    const spawnProcess = options.spawnProcess ?? spawn;
    this.#proc = spawnProcess(path.resolve(options.executable), [LOCAL_SEMANTIC_WORKER_ARG], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false }) as ChildProcessWithoutNullStreams;
    // Node emits spawn and broken-pipe errors on separate emitters.
    this.#proc.on("error", () => this.#dispose());
    this.#proc.stdin.on("error", () => this.#dispose());
    this.#proc.once("exit", () => { this.#closed = true; this.#key.fill(0); });
    this.#proc.stderr.on("data", () => { /* never surface untrusted worker diagnostics; bounded protocol only */ });
  }

  get closed(): boolean { return this.#closed; }

  #build(command: LocalSemanticCommand, input: Partial<LocalUiaPortRequest> & Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string }>, payload?: LocalSemanticRequest["payload"]): LocalSemanticRequest {
    const base = {
      version: LOCAL_SEMANTIC_PROTOCOL_VERSION, session: this.#session, owner: this.#owner, sequence: ++this.#sequence,
      command, method: LOCAL_SEMANTIC_METHOD, environment: this.#environment,
      operation: command === "act-set-empty-text" ? "set-empty-text" : command === "scroll" ? "act-scroll" : command === "wait" ? "act-wait" : command,
      target: input.target, documentRef: input.documentRef, controlRef: input.controlRef,
      deadlineMonoMs: input.deadlineMonoMs ?? this.#now() + this.#timeoutMs,
      ...(input.sceneRevision ? { sceneRevision: input.sceneRevision } : {}),
      ...(input.nodeRef ? { nodeRef: input.nodeRef } : {}),
      ...(input.targetIdentity ? { targetIdentity: input.targetIdentity } : {}),
      ...(input.leaseId ? { leaseId: input.leaseId } : {}),
      ...(input.leaseGeneration === undefined ? {} : { leaseGeneration: input.leaseGeneration }),
      ...(input.actionDigest ? { actionDigest: input.actionDigest } : {}),
      ...(payload ? { payload } : {}),
    };
    const validated = validateLocalSemanticRequest(base);
    if (!validated.ok) throw new TypeError(validated.code);
    return Object.freeze(validated.request);
  }

  async #send(command: LocalSemanticCommand, input: Partial<LocalUiaPortRequest> & Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string }>, payload?: LocalSemanticRequest["payload"]): Promise<LocalSemanticResponse> {
    if (this.#closed) throw new Error("LOCAL_SEMANTIC_WORKER_CLOSED");
    if (this.#busy) throw new Error("LOCAL_SEMANTIC_WORKER_BUSY");
    this.#busy = true;
    try {
      const request = this.#build(command, input, payload);
      const signed = request.command !== "hello" && request.command !== "status";
      const envelope = request.command === "hello"
        ? { request, channelKey: Buffer.from(this.#key).toString("hex") }
        : { request, ...(signed ? { signature: signLocalSemanticRequest(request, this.#key) } : {}) };
      const frame = encodeLocalSemanticFrame(envelope);
      const raw = await new Promise<Buffer>((resolve, reject) => {
        let settled = false;
        const cleanup = () => { clearTimeout(timer); this.#proc.stdout.off("data", onData); this.#proc.stdout.off("end", onEnd); this.#proc.stdout.off("error", onError); this.#proc.off("exit", onExit); };
        const finish = (error: Error | undefined, value?: Buffer) => { if (settled) return; settled = true; cleanup(); if (error) reject(error); else resolve(value!); };
        const onData = (chunk: Buffer) => {
          try {
            const frames = this.#decoder.push(chunk);
            if (frames.length > 1) throw new Error("LOCAL_SEMANTIC_UNSOLICITED_OUTPUT");
            if (frames.length === 1) { this.#decoder.finish(); finish(undefined, frames[0]!); }
          } catch (error) { finish(error instanceof Error ? error : new Error("LOCAL_SEMANTIC_RESPONSE_INVALID")); }
        };
        const onEnd = () => finish(new Error("LOCAL_SEMANTIC_WORKER_EOF"));
        const onError = (error: Error) => finish(error);
        const onExit = () => finish(new Error("LOCAL_SEMANTIC_WORKER_EXITED"));
        const timer = setTimeout(() => finish(new Error("LOCAL_SEMANTIC_WORKER_TIMEOUT")), this.#timeoutMs);
        timer.unref?.();
        this.#proc.stdout.on("data", onData); this.#proc.stdout.once("end", onEnd); this.#proc.stdout.once("error", onError); this.#proc.once("exit", onExit);
        this.#proc.stdin.write(frame, (error) => { if (error) finish(error); });
      });
      const responseValue = parseLocalSemanticBody(raw);
      const validated = validateLocalSemanticResponse(responseValue, request);
      if (!validated.ok) throw new SemanticWorkerFailure(validated.code);
      return validated.response;
    } catch (error) {
      // Protocol/transport uncertainty terminates the disposable semantic worker; no replay.
      this.#dispose();
      if (error instanceof SemanticWorkerFailure) throw error;
      if (error instanceof Error && /^LOCAL_SEMANTIC_(WORKER_(EOF|EXITED|TIMEOUT)|UNSOLICITED_OUTPUT)$/u.test(error.message)) throw new SemanticWorkerFailure(error.message);
      if (error instanceof TypeError) throw new SemanticWorkerFailure("LOCAL_SEMANTIC_FRAME_INVALID");
      throw new SemanticWorkerFailure("LOCAL_SEMANTIC_WORKER_UNAVAILABLE");
    } finally { this.#busy = false; }
  }

  #ensureOk(response: LocalSemanticResponse): Record<string, unknown> {
    if (response.status !== "ok") throw new SemanticWorkerFailure(response.code, response.status === "denied");
    return (response.payload ?? {}) as Record<string, unknown>;
  }

  async hello() {
    if (this.#greeted) throw new Error("LOCAL_SEMANTIC_ALREADY_GREETED");
    const response = await this.#send("hello", { target: { app: "init", processId: 1, processStartUtcTicks: "1", windowHandle: "1" }, documentRef: "init", controlRef: "init" });
    const payload = this.#ensureOk(response);
    if (payload.method !== LOCAL_SEMANTIC_METHOD || payload.version !== LOCAL_SEMANTIC_PROTOCOL_VERSION || payload.zeroGrant !== true || typeof payload.capabilities !== "object" || !payload.capabilities) throw new Error("LOCAL_SEMANTIC_HANDSHAKE_MISMATCH");
    const capabilities = payload.capabilities as Record<string, unknown>;
    if (capabilities.keyboardFidelity === true || capabilities.pointer === true || capabilities.clipboard === true || capabilities.screenshots === true || capabilities.foreground === true) throw new Error("LOCAL_SEMANTIC_CAPABILITY_FORBIDDEN");
    this.#capabilities = Object.freeze(Object.fromEntries(Object.entries(capabilities).map(([key, value]) => [key, value === true])));
    this.#greeted = true;
    return { method: LOCAL_SEMANTIC_METHOD, version: LOCAL_SEMANTIC_PROTOCOL_VERSION, capabilities: this.#capabilities, zeroGrant: true as const };
  }

  async status() {
    const response = await this.#send("status", { target: { app: "init", processId: 1, processStartUtcTicks: "1", windowHandle: "1" }, documentRef: "init", controlRef: "init" });
    const payload = this.#ensureOk(response);
    if (payload.grants !== 0 || payload.method !== LOCAL_SEMANTIC_METHOD || !Array.isArray(payload.supportedOperations) || payload.supportedOperations.length !== 0) throw new Error("LOCAL_SEMANTIC_STATUS_INVALID");
    return { grants: 0 as const, method: LOCAL_SEMANTIC_METHOD, supportedOperations: [] as readonly string[] };
  }

  async #validateGreeted(): Promise<void> { if (!this.#greeted) await this.hello(); }

  async reserve(input: LocalUiaPortRequest) {
    await this.#validateGreeted();
    const response = await this.#send("reserve", input, input.mode === "semantic" ? { action: "semantic" } : undefined);
    const payload = this.#ensureOk(response);
    const ack = payload.ack as Record<string, unknown> | undefined;
    if (!ack || typeof ack !== "object") throw new Error("LOCAL_SEMANTIC_ACK_INVALID");
    return { ack: Object.freeze({
      leaseId: String(ack.leaseId ?? ""), leaseGeneration: Number(ack.leaseGeneration ?? 0), targetIdentity: String(ack.targetIdentity ?? ""),
      documentRef: String(ack.documentRef ?? ""), controlRef: String(ack.controlRef ?? ""), expiresAtMonoMs: Number(ack.expiresAtMonoMs ?? 0),
      surfaces: Array.isArray(ack.surfaces) ? Object.freeze(ack.surfaces.map(String)) : Object.freeze([]), previousState: String(ack.previousState ?? ""),
    }) };
  }

  async inspect(input: LocalUiaPortRequest): Promise<LocalSemanticObservation> {
    await this.#validateGreeted();
    const response = await this.#send("inspect", input);
    const payload = this.#ensureOk(response);
    const observation = payload.observation;
    if (!isObservation(observation)) throw new SemanticWorkerFailure("LOCAL_SEMANTIC_OBSERVATION_INVALID");
    return observation;
  }

  async actSetEmptyText(input: LocalUiaPortRequest & Readonly<{ text: string }>) {
    await this.#validateGreeted();
    const response = await this.#send("act-set-empty-text", input, { text: input.text, expectedValue: "" });
    const payload = this.#ensureOk(response);
    if (typeof payload.dispatched !== "boolean" || typeof payload.verified !== "boolean" || typeof payload.valueDigest !== "string" || !Number.isSafeInteger(payload.length)) throw new Error("LOCAL_SEMANTIC_ACT_RESULT_INVALID");
    const postcondition = payload.postcondition === "verified" || payload.postcondition === "failed" ? payload.postcondition : "unverified";
    return Object.freeze({ dispatched: payload.dispatched, verified: payload.verified, valueDigest: payload.valueDigest, length: payload.length as number, postcondition });
  }

  async compare(input: LocalUiaPortRequest & Readonly<{ compareValue: string }>) {
    await this.#validateGreeted();
    const response = await this.#send("compare", input, { compareValue: input.compareValue });
    const payload = this.#ensureOk(response);
    if (typeof payload.matches !== "boolean" || typeof payload.empty !== "boolean" || typeof payload.valueDigest !== "string" || !Number.isSafeInteger(payload.length)) throw new Error("LOCAL_SEMANTIC_COMPARE_INVALID");
    return Object.freeze({ matches: payload.matches, empty: payload.empty, valueDigest: payload.valueDigest, length: payload.length as number, documentRef: String(payload.documentRef ?? input.documentRef), controlRef: String(payload.controlRef ?? input.controlRef) });
  }

  async verify(input: LocalUiaPortRequest & Readonly<{ expectedValue: string }>) {
    await this.#validateGreeted();
    const response = await this.#send("verify", input, { expectedValue: input.expectedValue });
    const payload = this.#ensureOk(response);
    if (typeof payload.verified !== "boolean" || typeof payload.matches !== "boolean" || typeof payload.empty !== "boolean" || typeof payload.valueDigest !== "string" || !Number.isSafeInteger(payload.length)) throw new Error("LOCAL_SEMANTIC_VERIFY_INVALID");
    return Object.freeze({ verified: payload.verified, matches: payload.matches, empty: payload.empty, valueDigest: payload.valueDigest, length: payload.length as number });
  }

  #actionResult(response: LocalSemanticResponse, fallbackDispatched: boolean): LocalSemanticActionPortResult {
    const payload = this.#ensureOk(response);
    const dispatched = typeof payload.dispatched === "boolean" ? payload.dispatched : fallbackDispatched;
    const verified = payload.verified === true;
    const postcondition = payload.postcondition === "verified" || payload.postcondition === "failed" || payload.postcondition === "unverified" ? payload.postcondition : (verified ? "verified" : "unverified");
    return Object.freeze({
      dispatched, verified, postcondition,
      ...(typeof payload.code === "string" ? { code: payload.code } : {}),
      ...(typeof payload.valueDigest === "string" ? { valueDigest: payload.valueDigest } : {}),
      ...(typeof payload.oldValueDigest === "string" ? { oldValueDigest: payload.oldValueDigest } : {}),
      ...(typeof payload.length === "number" ? { length: payload.length } : {}),
      ...(typeof payload.nodeRef === "string" ? { nodeRef: payload.nodeRef } : {}),
      ...(typeof payload.sceneRevision === "string" ? { sceneRevision: payload.sceneRevision } : {}),
      ...(typeof payload.nodeResolved === "boolean" ? { nodeResolved: payload.nodeResolved } : {}),
    });
  }

  async #nodeAction(command: LocalSemanticCommand, input: LocalUiaRequestWithNode, payload?: LocalSemanticRequest["payload"], fallbackDispatched = true): Promise<LocalSemanticActionPortResult> {
    await this.#validateGreeted();
    const response = await this.#send(command, input, payload);
    return this.#actionResult(response, fallbackDispatched);
  }

  async invoke(input: LocalUiaRequestWithNode) { return this.#nodeAction("invoke", input); }
  async toggle(input: LocalUiaRequestWithNode) { return this.#nodeAction("toggle", input); }
  async select(input: LocalUiaRequestWithNode) {
    const payload = { ...(input.option === undefined ? {} : { option: input.option }), ...(input.value === undefined ? {} : { value: input.value }) };
    return this.#nodeAction("select", input, Object.keys(payload).length ? payload : undefined);
  }
  async expandCollapse(input: LocalUiaRequestWithNode & Readonly<{ expandAction?: "expand" | "collapse" | "toggle" }>) {
    return this.#nodeAction("expand-collapse", input, input.expandAction ? { action: input.expandAction } : undefined);
  }
  async setValue(input: LocalUiaRequestWithNode & Readonly<{ value: string; expectedValue: string }>) {
    return this.#nodeAction("set-value", input, { value: input.value, expectedValue: input.expectedValue });
  }
  async scroll(input: LocalUiaRequestWithNode & Readonly<{ amount: number; direction?: "vertical" | "horizontal" }>) {
    return this.#nodeAction("scroll", input, { amount: input.amount, ...(input.direction ? { action: input.direction } : {}) });
  }
  async read(input: LocalUiaRequestWithNode & Readonly<{ compareValue?: string; expectedValue?: string }>) {
    const payload = input.compareValue !== undefined ? { compareValue: input.compareValue } : input.expectedValue !== undefined ? { expectedValue: input.expectedValue } : undefined;
    return this.#nodeAction("read", input, payload, false);
  }
  async wait(input: LocalUiaPortRequest & Readonly<{ waitMs?: number; condition?: string }>) {
    await this.#validateGreeted();
    const payload = { ...(input.waitMs === undefined ? {} : { amount: input.waitMs }), ...(input.condition ? { action: input.condition } : {}) };
    const response = await this.#send("wait", input, Object.keys(payload).length ? payload : undefined);
    return this.#actionResult(response, false);
  }

  async cancel(input: LocalUiaPortRequest) {
    await this.#validateGreeted();
    const response = await this.#send("cancel", input);
    const payload = this.#ensureOk(response);
    return { cancelled: payload.cancelled === true };
  }

  async release(input: LocalUiaPortRequest) {
    await this.#validateGreeted();
    const response = await this.#send("release", input);
    const payload = this.#ensureOk(response);
    if (payload.released !== true || payload.verified !== true || payload.heldInput !== false || typeof payload.targetUsable !== "boolean") throw new Error("LOCAL_SEMANTIC_RELEASE_INVALID");
    return { released: true as const, targetUsable: payload.targetUsable, heldInput: false as const, verified: true as const };
  }

  async close(): Promise<void> { this.#dispose(); }

  #dispose(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#key.fill(0);
    try { this.#proc.stdin.destroy(); this.#proc.stdout.destroy(); this.#proc.kill(); } catch { /* disposable worker */ }
  }
}

export function createLocalSemanticWorkerPort(options: WorkerTransportOptions): LocalSemanticWorkerPort {
  return new LocalSemanticWorkerPort(options);
}

/** Structured proof that the local backend has no foreground/global-input capability surface. */
export function localUiaCapabilitySurface(): Readonly<Record<string, boolean>> {
  return Object.freeze({ targetOnlyInspection: true, semanticTree: true, setEmptyText: true, invoke: true, toggle: true, select: true, expandCollapse: true, setValue: true, scroll: true, read: true, wait: true, reservation: true, foregroundActivation: false, globalKeyboardState: false, injectedInput: false, desktopHooks: false, pointerClicks: false, screenshots: false, clipboard: false, arbitraryWindowMessages: false });
}
