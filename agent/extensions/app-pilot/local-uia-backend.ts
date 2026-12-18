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
  LocalSemanticFrameDecoder, decodeLocalSemanticFrame, encodeLocalSemanticFrame, signLocalSemanticRequest, targetIdentityOf,
  validateLocalSemanticRequest, validateLocalSemanticResponse, type LocalSemanticCommand, type LocalSemanticRequest, type LocalSemanticResponse,
  type LocalSemanticTarget,
} from "./local-protocol.ts";
import type { ExecutionRouteAuthority } from "./execution-route.ts";
import { localRouteForBackendOperation, type LocalBackendRouteOperation } from "./local-route-mapping.ts";
import { recordObservationRouteFacts, routeTargetRef } from "./route-qualification.ts";
import type { ReservationGrant, ReservationTarget, TargetReservation } from "./target-reservation.ts";

export const LOCAL_SEMANTIC_WORKER_ARG = "--semantic-worker" as const;
export const LOCAL_UIA_BACKEND_VERSION = 1 as const;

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
  close(): Promise<void>;
}

export type LocalUiaBackendOptions = Readonly<{
  port: LocalUiaExecutionPort;
  route: ExecutionRouteAuthority;
  reservation?: TargetReservation;
  session: string;
  owner?: string;
  environment: string;
  now?: () => number;
}>;

export type LocalUiaResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; code: string; stage: string }>;

type LocalSemanticLease = Readonly<{ leaseId: string; leaseGeneration: number; actionDigest: string; target: LocalSemanticTarget; documentRef: string; controlRef: string; ancestryDigest: string; expiresAtMonoMs: number }>;

const bounded = (value: unknown, max = 160): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !Array.from(value).some((character) => { const code = character.codePointAt(0) ?? 0; return code <= 0x1f || code === 0x7f; });
const hex64 = /^[a-f0-9]{64}$/u;
const isObservation = (value: unknown): value is LocalSemanticObservation => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = ["targetIdentity", "documentRef", "controlRef", "controlType", "unique", "writable", "empty", "password", "modal", "valueLength", "valueDigest", "ancestryDigest", "observedAtMonoMs", "expiresAtMonoMs"];
  if (Object.keys(record).some((key) => !keys.includes(key)) || keys.some((key) => !Object.hasOwn(record, key))) return false;
  return [record.targetIdentity, record.documentRef, record.controlRef, record.controlType, record.valueDigest, record.ancestryDigest].every((item) => bounded(item)) && [record.unique, record.writable, record.empty, record.password, record.modal].every((item) => typeof item === "boolean") && Number.isSafeInteger(record.valueLength) && (record.valueLength as number) >= 0 && Number.isFinite(record.observedAtMonoMs) && Number.isFinite(record.expiresAtMonoMs);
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
    return Object.freeze({ method: LOCAL_SEMANTIC_METHOD, inspect: true, setEmptyText: true, compare: true, verify: true, reserve: true, release: true, keyboardFidelity: false, pointer: false, foreground: false, clipboard: false, screenshots: false });
  }
  version(): number { return LOCAL_UIA_BACKEND_VERSION; }
  close(): Promise<void> { return this.#port.close(); }

  #routeDecision(operation: LocalBackendRouteOperation, target: LocalSemanticTarget): { ok: true } | { ok: false; code: string; stage: string } {
    const mapped = localRouteForBackendOperation(operation);
    if (!mapped) return { ok: false, code: "EXECUTION_ROUTE_NEED_INVALID", stage: "execution-route" };
    const need = { place: "existing-local" as const, operation: mapped.operation, semantics: mapped.semantics, targetRef: routeTargetRef({ appId: target.app, processId: target.processId, processStartTime: target.processStartUtcTicks, windowHandle: target.windowHandle }), environmentId: this.#environment, generation: this.#route.generation };
    const decision = this.#route.decide(need);
    return decision.allowed ? { ok: true } : { ok: false, code: decision.code, stage: decision.stage };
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
  #assertObservationBinding(target: LocalSemanticTarget, documentRef: string, controlRef: string): { ok: true } | { ok: false; code: string; stage: string } {
    const latest = this.#lastObservation;
    if (!latest) return { ok: true };
    if (latest.targetIdentity !== targetIdentity(target)) return { ok: false, code: "LOCAL_SEMANTIC_TARGET_MISMATCH", stage: "verification" };
    if (latest.observation.expiresAtMonoMs <= this.#now()) return { ok: false, code: "LOCAL_SEMANTIC_OBSERVATION_STALE", stage: "verification" };
    if (!this.#isDiscoverRef(documentRef) && latest.observation.documentRef !== documentRef) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
    if (!this.#isDiscoverRef(controlRef) && latest.observation.controlRef !== controlRef) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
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
    } catch { return { ok: false, code: "LOCAL_SEMANTIC_WORKER_UNAVAILABLE", stage: "local-uia" }; }
  }

  async reserve(grant: ReservationGrant, reservationTarget: ReservationTarget, target: LocalSemanticTarget, documentRef: string, controlRef: string, text: string): Promise<LocalUiaResult<Readonly<{ leaseId: string; leaseGeneration: number; actionDigest: string; observation: LocalSemanticObservation }>>> {
    const route = this.#routeDecision("reserve", target);
    if (!route.ok) return route;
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
    } catch {
      await this.#port.release(request).catch(() => undefined);
      const cleanup = await releaseAcquiredReservation();
      return { ok: false, code: cleanup ? "LOCAL_SEMANTIC_WORKER_UNAVAILABLE" : "LOCAL_SEMANTIC_RESERVATION_CLEANUP_UNCERTAIN", stage: "reservation" };
    }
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
    if (this.#reservation) {
      const current = this.#reservation.assertCurrent({ generation: this.#route.generation, environmentId: this.#environment, targetRef: reservationTargetRef, documentRef: operationInput.documentRef, controlRef: operationInput.controlRef });
      if (!current.ok) return { ok: false, code: current.code, stage: "acting" };
    }
    // Fresh pre-dispatch observation must still prove one empty, writable, non-password editor.
    const before = await this.inspect(operationInput.target, operationInput.documentRef, operationInput.controlRef, targetIdentity(operationInput.target));
    if (!before.ok) return before;
    const eligible = this.#eligible(before.value);
    if (!eligible.ok) return eligible;
    if (!before.value.empty || before.value.valueLength !== 0) return { ok: false, code: "SET_TEXT_REQUIRES_CONFIRMED_EMPTY", stage: "acting" };
    if (before.value.ancestryDigest !== lease.ancestryDigest) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "acting" };
    const run = async (): Promise<LocalUiaResult<Readonly<{ verified: true; valueDigest: string; length: number; documentRef: string; controlRef: string }>>> => {
      const request = { ...this.#base(operationInput.target, operationInput.documentRef, operationInput.controlRef), text: operationInput.text, expectedValue: "", deadlineMonoMs: this.#now() + 5_000 };
      let acted: Awaited<ReturnType<LocalUiaExecutionPort["actSetEmptyText"]>>;
      try { acted = await this.#port.actSetEmptyText({ ...request, text: operationInput.text }); }
      catch { return { ok: false, code: "LOCAL_SEMANTIC_WORKER_UNAVAILABLE", stage: "acting" }; }
      if (!acted.dispatched) return { ok: false, code: "LOCAL_SEMANTIC_NOT_DISPATCHED", stage: "acting" };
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
      const ran = await this.#reservation.runExclusive(async () => run(), { expected: { generation: this.#route.generation, environmentId: this.#environment, targetRef: reservationTargetRef, documentRef: operationInput.documentRef, controlRef: operationInput.controlRef } });
      if (!ran.ok) return { ok: false, code: ran.code, stage: "reservation" };
      return typeof ran.value === "object" && ran.value !== null && "ok" in (ran.value as object) ? (ran.value as LocalUiaResult<Readonly<{ verified: true; valueDigest: string; length: number; documentRef: string; controlRef: string }>>) : ran.value as LocalUiaResult<Readonly<{ verified: true; valueDigest: string; length: number; documentRef: string; controlRef: string }>>;
    }
    return run();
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

  async compare(target: LocalSemanticTarget, documentRef: string, controlRef: string, compareValue: string): Promise<LocalUiaResult<Readonly<{ matches: boolean; empty: boolean; valueDigest: string; length: number }>>> {
    const route = this.#routeDecision("compare", target);
    if (!route.ok) return route;
    const scoped = this.#verificationLease(target, documentRef, controlRef);
    if (!scoped.ok) return scoped;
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
    } catch { return { ok: false, code: "LOCAL_SEMANTIC_WORKER_UNAVAILABLE", stage: "verification" }; }
  }

  async verify(target: LocalSemanticTarget, documentRef: string, controlRef: string, expectedValue: string): Promise<LocalUiaResult<Readonly<{ verified: boolean; matches: boolean; empty: boolean; valueDigest: string; length: number }>>> {
    const route = this.#routeDecision("verify", target);
    if (!route.ok) return route;
    const scoped = this.#verificationLease(target, documentRef, controlRef);
    if (!scoped.ok) return scoped;
    const fresh = await this.inspect(target, documentRef, controlRef, targetIdentity(target));
    if (!fresh.ok) return fresh;
    const eligible = this.#eligible(fresh.value);
    if (!eligible.ok) return eligible;
    if (fresh.value.ancestryDigest !== scoped.lease.ancestryDigest) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
    try {
      const result = await this.#port.verify({ ...this.#base(target, documentRef, controlRef), expectedValue, deadlineMonoMs: this.#now() + 5_000 });
      if (result.valueDigest !== fresh.value.valueDigest || result.length !== fresh.value.valueLength) return { ok: false, code: "LOCAL_SEMANTIC_VERIFICATION_MISMATCH", stage: "verification" };
      return { ok: true, value: Object.freeze({ verified: result.verified, matches: result.matches, empty: result.empty, valueDigest: result.valueDigest, length: result.length }) };
    } catch { return { ok: false, code: "LOCAL_SEMANTIC_WORKER_UNAVAILABLE", stage: "verification" }; }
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
      if (released.released !== true || released.verified !== true) return { ok: false, code: "LOCAL_SEMANTIC_RELEASE_UNCERTAIN", stage: "releasing" };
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
    this.#proc.once("exit", () => { this.#closed = true; });
    this.#proc.stderr.on("data", () => { /* never surface untrusted worker diagnostics; bounded protocol only */ });
  }

  #build(command: LocalSemanticCommand, input: Partial<LocalUiaPortRequest> & Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string }>, payload?: LocalSemanticRequest["payload"]): LocalSemanticRequest {
    const base = {
      version: LOCAL_SEMANTIC_PROTOCOL_VERSION, session: this.#session, owner: this.#owner, sequence: ++this.#sequence,
      command, method: LOCAL_SEMANTIC_METHOD, environment: this.#environment,
      operation: command === "act-set-empty-text" ? "set-empty-text" : command,
      target: input.target, documentRef: input.documentRef, controlRef: input.controlRef,
      deadlineMonoMs: input.deadlineMonoMs ?? this.#now() + this.#timeoutMs,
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
            if (frames.length === 1) { this.#decoder.finish(); if (!decodeLocalSemanticFrame(frames[0]!)) throw new Error("LOCAL_SEMANTIC_RESPONSE_INVALID"); finish(undefined, frames[0]!); }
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
      const responseValue = decodeLocalSemanticFrame(raw);
      const validated = validateLocalSemanticResponse(responseValue, request);
      if (!validated.ok) throw new Error(validated.code);
      return validated.response;
    } catch (error) {
      // Protocol/transport uncertainty terminates the disposable semantic worker; no replay.
      this.#dispose();
      throw error;
    } finally { this.#busy = false; }
  }

  #ensureOk(response: LocalSemanticResponse): Record<string, unknown> {
    if (response.status !== "ok") throw Object.assign(new Error(response.code), { code: response.code });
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
    const response = await this.#send("reserve", input);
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
    if (!isObservation(observation)) throw new Error("LOCAL_SEMANTIC_OBSERVATION_INVALID");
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
    if (payload.released !== true || payload.heldInput !== false || typeof payload.targetUsable !== "boolean") throw new Error("LOCAL_SEMANTIC_RELEASE_INVALID");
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
  return Object.freeze({ targetOnlyInspection: true, setEmptyText: true, reservation: true, foregroundActivation: false, globalKeyboardState: false, injectedInput: false, desktopHooks: false, pointerClicks: false, screenshots: false, clipboard: false, arbitraryWindowMessages: false });
}
