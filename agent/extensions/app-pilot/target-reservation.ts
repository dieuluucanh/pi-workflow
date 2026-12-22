/**
 * Task-owned target reservation resource.
 *
 * A reservation is an exclusive, cross-process owned capability that keeps the
 * approved application boundary protected while limiting inspection and effects
 * to the exact granted document/control. A connection may exist without a
 * reservation; a reservation cannot outlive its grant. Every transition needs
 * proof; cleanup uncertainty is preserved as a recoverable descriptor instead
 * of being reported as idle.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

export const TARGET_RESERVATION_CONTRACT_VERSION = 1 as const;

export type ReservationState = "idle" | "acquiring" | "reserved" | "acting" | "verifying" | "releasing" | "released" | "lost" | "uncertain";
export type ReservationReason = "shutdown" | "stop" | "cancel" | "takeover" | "expiry" | "model-change" | "disconnect" | "child-handoff" | "release" | "cleanup-unknown";
export type ReservationRouteMode = "background-uia" | "foreground-takeover";

export type ReservationGrant = Readonly<{
  taskId: string;
  attemptId: string;
  generation: string;
  routeRef: string;
  method: "local-uia" | "worker-ui";
  routeMode?: ReservationRouteMode;
  evidenceRevision: string;
  environmentId: string;
  targetRef: string;
  /** Optional exact document/control identity inside the approved app boundary. */
  documentRef?: string;
  controlRef?: string;
}>;

export type ReservationTarget = Readonly<{
  targetRef: string;
  environmentId: string;
  appId?: string;
  processId?: number;
  processStartTime?: string;
  windowHandle?: string;
  documentRef?: string;
  controlRef?: string;
  surfaces?: readonly string[];
}>;

export type OwnedChangeDescriptor = Readonly<{
  kind: "window-disable" | "target-shield" | "worker-fence" | "none";
  ref: string;
  previousState: string;
  surfaces: readonly string[];
  /** Protected recovery information only; never a bearer token. */
  digest: string;
}>;

export type ReservationAck = Readonly<{
  leaseId: string;
  generation: string;
  taskId: string;
  attemptId: string;
  routeRef: string;
  routeMode: ReservationRouteMode;
  targetIdentity: string;
  environmentId: string;
  coveredSurfaces: readonly string[];
  previousState: string;
  ownedChanges: readonly OwnedChangeDescriptor[];
  expiresAtMonoMs: number;
}>;

export type ReservationDescriptor = Readonly<{
  contract: typeof TARGET_RESERVATION_CONTRACT_VERSION;
  descriptorId: string;
  taskId: string;
  attemptId: string;
  generation: string;
  routeRef: string;
  method: string;
  routeMode: ReservationRouteMode;
  environmentId: string;
  targetRef: string;
  documentRef?: string;
  controlRef?: string;
  state: ReservationState;
  createdAtMonoMs: number;
  expiresAtMonoMs: number;
  ownedChanges: readonly OwnedChangeDescriptor[];
  lastTransitionMonoMs: number;
  lastCode?: string;
}>;

export type ReservationRecoveryRecord = Readonly<{
  descriptor: ReservationDescriptor;
  state: "held" | "unknown" | "recovered";
  unknownFacts: readonly string[];
}>;

export type CrossProcessOwnerPort = Readonly<{
  acquire(key: string, ownerToken: string, descriptorId: string, nowMs: number): Promise<{ ok: true } | { ok: false; code: string }>;
  renew(key: string, ownerToken: string, nowMs: number): Promise<boolean>;
  release(key: string, ownerToken: string, nowMs: number, verify?: boolean): Promise<{ ok: true; verified: true } | { ok: false; code: string; uncertain?: true }>;
  inspect(key: string): Promise<{ owned: boolean; ownerDigest?: string; descriptorId?: string }>;
}>;

export type ReservationExclusionMethod = "provider-preserving-shield" | "per-window-enablewindow" | "cooperative-fixture" | "none";

export type ReservationDriver = Readonly<{
  now?: () => number;
  /** Host-declared native exclusion capability; used only as a route fact, never a model claim. */
  exclusionMethod?: ReservationExclusionMethod;
  crossProcess: CrossProcessOwnerPort;
  emergencyControlAvailable: () => boolean | Promise<boolean>;
  /** Dispose the runtime-owned watchdog after verified release, including failed preflights. */
  close?(): Promise<void>;
  /** Persist reservation intent before any exclusion state changes. */
  persistIntent(descriptor: ReservationDescriptor): Promise<boolean>;
  /** Acquire native exclusion and return an acknowledged lease bound to all facts. */
  reserve(input: Readonly<{ descriptor: ReservationDescriptor; leaseId: string; surfaces: readonly string[]; deadlineMonoMs: number }>): Promise<{ ok: true; ack: ReservationAck } | { ok: false; code: string }>;
  /** Recheck exact identity/scope before acting; missing proof fails closed. */
  verifyTarget?(descriptor: ReservationDescriptor): Promise<{ ok: boolean; code?: string }>;
  fence(leaseId: string, descriptor: ReservationDescriptor, reason: ReservationReason): Promise<void>;
  /** Cancel pending prompts and let a watchdog quiesce the effect worker. */
  quiesce(leaseId: string, descriptor: ReservationDescriptor, reason: ReservationReason): Promise<{ ok: boolean; code?: string; uncertain?: boolean }>;
  /** Release only state owned by this attempt and return independent verification. */
  release(input: Readonly<{ leaseId: string; descriptor: ReservationDescriptor; onlyOwned: true; verify: boolean }>): Promise<{ ok: true; targetUsable: boolean; heldInput: false; verified: true } | { ok: false; code: string; uncertain: true }>;
  /** Independent watchdog recovery from a protected descriptor after owner loss/crash. */
  recover(descriptor: ReservationDescriptor, leaseToken?: string): Promise<{ recovered: boolean; code?: string; unknownFacts?: readonly string[] }>;
}>;

export type ReservationResult<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; code: string; state: ReservationState; cleanup?: "uncertain" | "released"; recovery?: ReservationRecoveryRecord }>;

const HEX = /^[a-f0-9]{64}$/u;
const bounded = (value: unknown, max = 160): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);
const routeCode = /^[A-Za-z0-9_.:-]{1,160}$/u;

function validateGrant(grant: ReservationGrant): string | undefined {
  if (!grant || typeof grant !== "object") return "RESERVATION_GRANT_INVALID";
  if (![grant.taskId, grant.attemptId, grant.generation, grant.routeRef, grant.evidenceRevision, grant.environmentId, grant.targetRef].every((value) => bounded(value))) return "RESERVATION_GRANT_INVALID";
  if (!routeCode.test(grant.routeRef)) return "RESERVATION_GRANT_INVALID";
  if (grant.method !== "local-uia" && grant.method !== "worker-ui") return "RESERVATION_GRANT_INVALID";
  if (grant.routeMode !== undefined && grant.routeMode !== "background-uia" && grant.routeMode !== "foreground-takeover") return "RESERVATION_GRANT_INVALID";
  if (grant.documentRef !== undefined && !bounded(grant.documentRef)) return "RESERVATION_GRANT_INVALID";
  if (grant.controlRef !== undefined && !bounded(grant.controlRef)) return "RESERVATION_GRANT_INVALID";
  return undefined;
}

export class TargetReservation {
  readonly #driver: ReservationDriver;
  readonly #now: () => number;
  readonly #maxLifetimeMs: number;
  readonly #ownerToken = randomBytes(32).toString("hex");
  #descriptor: ReservationDescriptor | undefined;
  #leaseId: string | undefined;
  #state: ReservationState = "idle";
  #fenced = false;
  #releasePromise: Promise<ReservationResult<Readonly<{ released: true; targetUsable: true; heldInput: false }>>> | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #recovery: ReservationRecoveryRecord | undefined;
  #lastCode: string | undefined;

  constructor(options: Readonly<{ driver: ReservationDriver; now?: () => number; maxLifetimeMs?: number }>) {
    if (!options?.driver || !options.driver.crossProcess) throw new TypeError("target reservation requires an injectable driver");
    this.#driver = options.driver;
    this.#now = options.now ?? options.driver.now ?? (() => Date.now());
    const lifetime = options.maxLifetimeMs ?? 30_000;
    if (!Number.isSafeInteger(lifetime) || lifetime < 100 || lifetime > 300_000) throw new TypeError("reservation lifetime must be 100..300000ms");
    this.#maxLifetimeMs = lifetime;
  }

  state(): ReservationState { return this.#state; }
  fenced(): boolean { return this.#fenced; }
  /** Sanitized descriptor: never exposes the live lease token. */
  descriptor(): ReservationDescriptor | undefined { return this.#descriptor ? Object.freeze({ ...this.#descriptor, ownedChanges: Object.freeze(this.#descriptor.ownedChanges.map((change) => Object.freeze({ ...change, surfaces: Object.freeze([...change.surfaces]) }))) }) : undefined; }
  recoveryRecord(): ReservationRecoveryRecord | undefined { return this.#recovery; }
  lastCode(): string | undefined { return this.#lastCode; }
  /** Test-only predicate used to prove stale acknowledgements cannot unlock a successor. */
  hasLease(): boolean { return this.#leaseId !== undefined; }

  #fail<T = never>(code: string, state?: ReservationState, extra: Readonly<{ cleanup?: "uncertain" | "released"; recovery?: ReservationRecoveryRecord }> = {}): ReservationResult<T> {
    this.#lastCode = code;
    if (state) this.#state = state;
    return Object.freeze({ ok: false as const, code, state: this.#state, ...extra }) as ReservationResult<T>;
  }

  #transition(next: ReservationState, code?: string): void {
    this.#state = next;
    if (code) this.#lastCode = code;
    if (this.#descriptor) this.#descriptor = Object.freeze({ ...this.#descriptor, state: next, lastTransitionMonoMs: this.#now(), ...(code ? { lastCode: code } : {}) });
  }

  #ownerKey(descriptor: ReservationDescriptor): string {
    return createHash("sha256").update(JSON.stringify([descriptor.environmentId, descriptor.targetRef])).digest("hex");
  }

  async acquire(grant: ReservationGrant, target: ReservationTarget): Promise<ReservationResult<ReservationDescriptor>> {
    if (this.#state === "acquiring" || this.#state === "reserved" || this.#state === "acting" || this.#state === "verifying" || this.#state === "releasing") {
      return this.#fail("RESERVATION_BUSY");
    }
    if (this.#state === "lost" || this.#state === "uncertain") return this.#fail("RESERVATION_CLEANUP_UNKNOWN");
    if (this.#state === "released") return this.#fail("RESERVATION_RELEASED_USE_FRESH");
    const invalid = validateGrant(grant);
    if (invalid) return this.#fail(invalid);
    if (!target || target.targetRef !== grant.targetRef || target.environmentId !== grant.environmentId) return this.#fail("RESERVATION_TARGET_MISMATCH");
    if (target.documentRef !== undefined && grant.documentRef !== undefined && target.documentRef !== grant.documentRef) return this.#fail("RESERVATION_DOCUMENT_MISMATCH");
    if (target.controlRef !== undefined && grant.controlRef !== undefined && target.controlRef !== grant.controlRef) return this.#fail("RESERVATION_CONTROL_MISMATCH");
    let emergency = false;
    try { emergency = (await this.#driver.emergencyControlAvailable()) === true; } catch { emergency = false; }
    if (emergency !== true) return this.#fail("EMERGENCY_CONTROL_UNAVAILABLE");

    const nowMs = this.#now();
    const routeMode: ReservationRouteMode = grant.routeMode ?? "background-uia";
    const descriptorId = `rsv_${randomBytes(16).toString("hex")}`;
    const descriptor: ReservationDescriptor = Object.freeze({
      contract: TARGET_RESERVATION_CONTRACT_VERSION,
      descriptorId,
      taskId: grant.taskId,
      attemptId: grant.attemptId,
      generation: grant.generation,
      routeRef: grant.routeRef,
      method: grant.method,
      routeMode,
      environmentId: grant.environmentId,
      targetRef: grant.targetRef,
      ...(grant.documentRef ? { documentRef: grant.documentRef } : {}),
      ...(grant.controlRef ? { controlRef: grant.controlRef } : {}),
      state: "acquiring",
      createdAtMonoMs: nowMs,
      expiresAtMonoMs: nowMs + this.#maxLifetimeMs,
      ownedChanges: Object.freeze([]),
      lastTransitionMonoMs: nowMs,
    });
    this.#descriptor = descriptor;
    this.#transition("acquiring", "RESERVATION_ACQUIRING");
    // Persist intent before changing exclusion state or touching the target.
    const persisted = await this.#driver.persistIntent(descriptor).catch(() => false);
    if (persisted !== true) { this.#descriptor = undefined; this.#transition("idle", "RESERVATION_INTENT_UNPERSISTED"); return this.#fail("RESERVATION_INTENT_UNPERSISTED", "idle"); }
    const ownerKey = this.#ownerKey(descriptor);
    const owner = await this.#driver.crossProcess.acquire(ownerKey, this.#ownerToken, descriptorId, nowMs).catch(() => ({ ok: false as const, code: "RESERVATION_OWNER_UNAVAILABLE" }));
    if (!owner.ok) { this.#descriptor = undefined; this.#transition("idle", owner.code); return this.#fail(owner.code, "idle"); }
    // A competing owner gets a bounded busy result and never touches an unowned app.
    const observed: { owned: boolean; ownerDigest?: string; descriptorId?: string } = await this.#driver.crossProcess.inspect(ownerKey).catch(() => ({ owned: false }));
    if (!observed.owned || observed.descriptorId !== descriptorId) {
      await this.#driver.crossProcess.release(ownerKey, this.#ownerToken, this.#now()).catch(() => undefined);
      this.#descriptor = undefined;
      this.#transition("idle", "RESERVATION_OWNERSHIP_LOST");
      return this.#fail("RESERVATION_OWNERSHIP_LOST", "idle");
    }
    const leaseId = randomBytes(32).toString("hex");
    const surfaces = Object.freeze([...(target.surfaces ?? ["window"])]);
    const deadline = Math.min(nowMs + this.#maxLifetimeMs, this.#now() + this.#maxLifetimeMs);
    const ack = await this.#driver.reserve({ descriptor: Object.freeze({ ...descriptor, expiresAtMonoMs: deadline }), leaseId, surfaces, deadlineMonoMs: deadline }).catch((error: unknown) => ({ ok: false as const, code: error instanceof Error && /^[A-Z_]/.test(error.message) ? error.message : "RESERVATION_ACK_UNAVAILABLE" }));
    if (!ack.ok) {
      // Compensate only what this attempt may have changed; keep uncertainty explicit.
      const cleanup = await this.#driver.release({ leaseId, descriptor: this.#descriptor!, onlyOwned: true, verify: true }).catch(() => ({ ok: false as const, code: "RESERVATION_RELEASE_UNCERTAIN", uncertain: true as const }));
      const ownerRelease = await this.#driver.crossProcess.release(ownerKey, this.#ownerToken, this.#now()).catch(() => ({ ok: false as const, code: "RESERVATION_OWNER_RELEASE_UNCERTAIN", uncertain: true as const }));
      if (!cleanup.ok || !ownerRelease.ok) {
        this.#transition("uncertain", "RESERVATION_ACQUIRE_CLEANUP_UNKNOWN");
        this.#recovery = Object.freeze({ descriptor: this.descriptor()!, state: "unknown", unknownFacts: Object.freeze(["exclusion", "owner-release"]) });
        return this.#fail("RESERVATION_ACQUIRE_CLEANUP_UNKNOWN", "uncertain", { cleanup: "uncertain", recovery: this.#recovery });
      }
      this.#descriptor = undefined;
      this.#transition("idle", ack.code);
      return this.#fail(ack.code, "idle");
    }
    // Validate the acknowledgement binds every identity and is live now.
    const a = ack.ack;
    if (!HEX.test(a.leaseId) || a.leaseId !== leaseId || a.generation !== grant.generation || a.taskId !== grant.taskId || a.attemptId !== grant.attemptId || a.routeRef !== grant.routeRef || a.routeMode !== routeMode || a.environmentId !== grant.environmentId || a.targetIdentity !== grant.targetRef || !Number.isFinite(a.expiresAtMonoMs) || a.expiresAtMonoMs <= this.#now() || a.expiresAtMonoMs > deadline + 1000) {
      const cleanup = await this.#driver.release({ leaseId, descriptor: this.#descriptor!, onlyOwned: true, verify: true }).catch(() => ({ ok: false as const, code: "RESERVATION_RELEASE_UNCERTAIN", uncertain: true as const }));
      await this.#driver.crossProcess.release(ownerKey, this.#ownerToken, this.#now()).catch(() => undefined);
      if (!cleanup.ok) {
        this.#transition("uncertain", "RESERVATION_ACK_MISMATCH_CLEANUP_UNKNOWN");
        return this.#fail("RESERVATION_ACK_MISMATCH_CLEANUP_UNKNOWN", "uncertain", { cleanup: "uncertain", recovery: this.recoveryRecord() });
      }
      this.#descriptor = undefined;
      this.#transition("idle", "RESERVATION_ACK_MISMATCH");
      return this.#fail("RESERVATION_ACK_MISMATCH", "idle");
    }
    if (this.#driver.verifyTarget) {
      const verified = await this.#driver.verifyTarget(this.#descriptor!).catch(() => ({ ok: false, code: "RESERVATION_TARGET_UNVERIFIED" }));
      if (!verified.ok) {
        const cleanup = await this.#driver.release({ leaseId, descriptor: this.#descriptor!, onlyOwned: true, verify: true }).catch(() => ({ ok: false as const, code: "RESERVATION_RELEASE_UNCERTAIN", uncertain: true as const }));
        await this.#driver.crossProcess.release(ownerKey, this.#ownerToken, this.#now()).catch(() => undefined);
        this.#descriptor = undefined;
        if (!cleanup.ok) { this.#transition("uncertain", "RESERVATION_TARGET_RECHECK_CLEANUP_UNKNOWN"); return this.#fail("RESERVATION_TARGET_RECHECK_CLEANUP_UNKNOWN", "uncertain", { cleanup: "uncertain", recovery: this.recoveryRecord() }); }
        this.#transition("idle", verified.code ?? "RESERVATION_TARGET_UNVERIFIED");
        return this.#fail(verified.code ?? "RESERVATION_TARGET_UNVERIFIED", "idle");
      }
    }
    this.#leaseId = leaseId;
    this.#descriptor = Object.freeze({
      ...this.#descriptor!,
      state: "reserved",
      expiresAtMonoMs: a.expiresAtMonoMs,
      ownedChanges: Object.freeze(a.ownedChanges.map((change) => Object.freeze({ ...change, surfaces: Object.freeze([...change.surfaces]) }))),
      lastTransitionMonoMs: this.#now(),
      lastCode: "RESERVATION_RESERVED",
    });
    this.#transition("reserved", "RESERVATION_RESERVED");
    return Object.freeze({ ok: true as const, value: this.descriptor()! });
  }

  /** Both synchronous fence state and live lease/expiry/grant binding are checked. */
  assertCurrent(expected?: Partial<Pick<ReservationGrant, "generation" | "taskId" | "attemptId" | "routeRef" | "routeMode" | "environmentId" | "targetRef" | "documentRef" | "controlRef">>): { ok: true } | { ok: false; code: string; state: ReservationState } {
    if (this.#fenced) return { ok: false, code: "RESERVATION_FENCED", state: this.#state };
    if (this.#state !== "reserved" && this.#state !== "acting" && this.#state !== "verifying") return { ok: false, code: "RESERVATION_NOT_ACTIVE", state: this.#state };
    const descriptor = this.#descriptor;
    if (!descriptor || !this.#leaseId) return { ok: false, code: "RESERVATION_LOST", state: this.#state };
    if (this.#now() >= descriptor.expiresAtMonoMs) {
      // Synchronously fence expiry so no later effect can dispatch while cleanup starts.
      this.fence("expiry");
      return { ok: false, code: "RESERVATION_EXPIRED", state: this.#state };
    }
    if (expected) {
      for (const key of ["generation", "taskId", "attemptId", "routeRef", "routeMode", "environmentId", "targetRef", "documentRef", "controlRef"] as const) {
        if (expected[key] !== undefined && expected[key] !== (descriptor as Record<string, unknown>)[key]) return { ok: false, code: "RESERVATION_SCOPE_MISMATCH", state: this.#state };
      }
    }
    return { ok: true };
  }

  /** Serialize one operation while reserved; a fence blocks every later effect. */
  async runExclusive<T>(operation: (context: Readonly<{ descriptor: ReservationDescriptor; assertCurrent: () => { ok: true } | { ok: false; code: string; state: ReservationState } }>) => Promise<T>, options: Readonly<{ verify?: (result: T) => Promise<"verified" | "failed" | "unverified"> | "verified" | "failed" | "unverified"; expected?: Parameters<TargetReservation["assertCurrent"]>[0] }> = {}): Promise<ReservationResult<T>> {
    const run = async (): Promise<ReservationResult<T>> => {
      const current = this.assertCurrent(options.expected);
      if (!current.ok) return this.#fail(current.code, current.state);
      if (this.#state === "acting" || this.#state === "verifying") return this.#fail("RESERVATION_OPERATION_IN_FLIGHT");
      const descriptor = this.descriptor()!;
      const leaseId = this.#leaseId!;
      this.#transition("acting", "RESERVATION_ACTING");
      let value: T;
      try {
        value = await operation(Object.freeze({ descriptor, assertCurrent: () => this.assertCurrent(options.expected) }));
      } catch (error) {
        // The caller decides whether an effect crossed the boundary; keep the reservation
        // alive for explicit release but do not silently clear the acting marker.
        if ((this.#state as ReservationState) === "acting") this.#transition("reserved", "RESERVATION_OPERATION_FAILED");
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/u.test(error.message) ? error.message : "RESERVATION_OPERATION_FAILED";
        return this.#fail(code);
      }
      if ((this.#state as ReservationState) === "acting") this.#transition("verifying", "RESERVATION_VERIFYING");
      // A fence/revoke may have arrived while the operation awaited; never report success.
      if (this.#fenced) return this.#fail("RESERVATION_FENCED", "releasing");
      if (options.verify) {
        let verdict: "verified" | "failed" | "unverified";
        try { verdict = await options.verify(value); } catch { verdict = "failed"; }
        if (verdict === "failed") {
          if ((this.#state as ReservationState) === "verifying") this.#transition("reserved", "RESERVATION_VERIFY_FAILED");
          return this.#fail("RESERVATION_VERIFY_FAILED", this.#state);
        }
        if ((this.#state as ReservationState) === "verifying") this.#transition("reserved", verdict === "verified" ? "RESERVATION_VERIFIED" : "RESERVATION_RESERVED");
      } else if ((this.#state as ReservationState) === "verifying") this.#transition("reserved");
      // Recheck expiry/ownership before returning success to a caller.
      const after = this.assertCurrent(options.expected);
      if (!after.ok) return this.#fail(after.code, after.state);
      void leaseId;
      return Object.freeze({ ok: true as const, value });
    };
    const next = this.#queue.then(run, run);
    this.#queue = next.then(() => undefined, () => undefined);
    return next;
  }

  /** Synchronously forbid new effects; cancellation/watchdog work continues in release. */
  fence(reason: ReservationReason = "cancel"): void {
    if (this.#fenced) return;
    this.#fenced = true;
    if (this.#state === "reserved" || this.#state === "acting" || this.#state === "verifying") this.#transition("releasing", `RESERVATION_FENCED_${String(reason).toUpperCase().replace(/[^A-Z0-9_]/gu, "_")}`);
    const leaseId = this.#leaseId;
    const descriptor = this.descriptor();
    if (leaseId && descriptor) void this.#driver.fence(leaseId, descriptor, reason).catch(() => {});
  }

  async releaseAndVerify(reason: ReservationReason = "release"): Promise<ReservationResult<Readonly<{ released: true; targetUsable: true; heldInput: false }>>> {
    if (this.#releasePromise) return this.#releasePromise;
    const descriptor = this.descriptor();
    const leaseId = this.#leaseId;
    if (!descriptor || !leaseId) {
      if (this.#state === "released") return Object.freeze({ ok: true as const, value: Object.freeze({ released: true as const, targetUsable: true as const, heldInput: false as const }) });
      this.#transition("released", "RESERVATION_NOTHING_TO_RELEASE");
      return Object.freeze({ ok: true as const, value: Object.freeze({ released: true as const, targetUsable: true as const, heldInput: false as const }) });
    }
    const run = async (): Promise<ReservationResult<Readonly<{ released: true; targetUsable: true; heldInput: false }>>> => {
      this.fence(reason);
      this.#transition("releasing", "RESERVATION_RELEASING");
      // Quiesce the actual worker before releasing target state; cleanup uncertainty blocks a retry.
      const quiesce = await this.#driver.quiesce(leaseId, descriptor, reason).catch(() => ({ ok: false, code: "RESERVATION_QUIESCE_UNCERTAIN", uncertain: true }));
      if (!quiesce.ok) {
        this.#transition("uncertain", "RESERVATION_QUIESCE_UNCERTAIN");
        this.#recovery = Object.freeze({ descriptor: this.descriptor()!, state: "unknown", unknownFacts: Object.freeze(["quiesce"]) });
        return this.#fail(quiesce.code ?? "RESERVATION_QUIESCE_UNCERTAIN", "uncertain", { cleanup: "uncertain", recovery: this.#recovery });
      }
      const released = await this.#driver.release({ leaseId, descriptor, onlyOwned: true, verify: true }).catch(() => ({ ok: false as const, code: "RESERVATION_RELEASE_UNCERTAIN", uncertain: true as const }));
      if (!released.ok || released.targetUsable !== true || released.heldInput !== false || released.verified !== true) {
        this.#transition("uncertain", "RESERVATION_RELEASE_UNCERTAIN");
        this.#recovery = Object.freeze({ descriptor: this.descriptor()!, state: "unknown", unknownFacts: Object.freeze(["release", "target-state", "held-input"]) });
        return this.#fail(released.ok ? "RESERVATION_RELEASE_UNVERIFIED" : released.code, "uncertain", { cleanup: "uncertain", recovery: this.#recovery });
      }
      const ownerKey = this.#ownerKey(descriptor);
      const ownerRelease = await this.#driver.crossProcess.release(ownerKey, this.#ownerToken, this.#now(), true).catch(() => ({ ok: false as const, code: "RESERVATION_OWNER_RELEASE_UNCERTAIN", uncertain: true as const }));
      if (!ownerRelease.ok || ownerRelease.verified !== true) {
        this.#transition("uncertain", "RESERVATION_OWNER_RELEASE_UNCERTAIN");
        this.#recovery = Object.freeze({ descriptor: this.descriptor()!, state: "held", unknownFacts: Object.freeze(["owner-release"]) });
        return this.#fail(ownerRelease.ok ? "RESERVATION_OWNER_RELEASE_UNVERIFIED" : ownerRelease.code, "uncertain", { cleanup: "uncertain", recovery: this.#recovery });
      }
      this.#fenced = true;
      this.#leaseId = undefined;
      this.#descriptor = Object.freeze({ ...this.#descriptor!, state: "released", lastTransitionMonoMs: this.#now(), lastCode: "RESERVATION_RELEASED" });
      this.#transition("released", "RESERVATION_RELEASED");
      return Object.freeze({ ok: true as const, value: Object.freeze({ released: true as const, targetUsable: true as const, heldInput: false as const }) });
    };
    this.#releasePromise = run().finally(() => { this.#releasePromise = undefined; });
    return this.#releasePromise;
  }

  /** Recover a dead owner's protected descriptor through the independent driver/watchdog. */
  async recover(record?: ReservationRecoveryRecord): Promise<ReservationResult<Readonly<{ recovered: true; unknownFacts: readonly string[] }>>> {
    const target = record ?? this.#recovery;
    if (!target) return this.#fail("RESERVATION_RECOVERY_RECORD_MISSING");
    const outcome = await this.#driver.recover(target.descriptor).catch(() => ({ recovered: false, code: "RESERVATION_RECOVERY_FAILED", unknownFacts: ["recovery"] as const }));
    if (!outcome.recovered) {
      this.#recovery = Object.freeze({ descriptor: target.descriptor, state: outcome.unknownFacts?.length ? "unknown" : "held", unknownFacts: Object.freeze([...(outcome.unknownFacts ?? ["recovery"])]) });
      this.#transition(outcome.unknownFacts?.length ? "uncertain" : "lost", outcome.code ?? "RESERVATION_RECOVERY_FAILED");
      return this.#fail(outcome.code ?? "RESERVATION_RECOVERY_FAILED", this.#state, { recovery: this.#recovery });
    }
    const facts = Object.freeze([...(outcome.unknownFacts ?? [])]);
    this.#recovery = Object.freeze({ descriptor: target.descriptor, state: "recovered", unknownFacts: facts });
    this.#leaseId = undefined;
    this.#fenced = true;
    this.#transition("released", "RESERVATION_RECOVERED");
    return Object.freeze({ ok: true as const, value: Object.freeze({ recovered: true as const, unknownFacts: facts }) });
  }
}

/** A stale acknowledgement must never unlock a newer reservation generation. */
export function acknowledgementsMatch(ack: ReservationAck, expected: Readonly<{ leaseId: string; generation: string; taskId: string; attemptId: string; routeRef: string; routeMode?: ReservationRouteMode; targetIdentity: string; environmentId: string; nowMonoMs: number; deadlineMonoMs: number }>): boolean {
  return HEX.test(ack.leaseId) && ack.leaseId === expected.leaseId && ack.generation === expected.generation && ack.taskId === expected.taskId && ack.attemptId === expected.attemptId && ack.routeRef === expected.routeRef && (expected.routeMode === undefined || ack.routeMode === expected.routeMode) && ack.targetIdentity === expected.targetIdentity && ack.environmentId === expected.environmentId && Number.isFinite(ack.expiresAtMonoMs) && ack.expiresAtMonoMs > expected.nowMonoMs && ack.expiresAtMonoMs <= expected.deadlineMonoMs + 1000;
}

/**
 * Cross-process owner port backed by an exclusive lock file. Two Node processes
 * (or two reservation instances) target the same lock path and therefore hit the
 * same exclusion boundary; an in-process mutex is never sufficient.
 */
function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export function createFileCrossProcessOwnerPort(root: string): CrossProcessOwnerPort {
  const dir = path.resolve(root);
  const lockPath = (key: string) => path.join(dir, `${key}.lock`);
  return Object.freeze({
    async acquire(key, ownerToken, descriptorId, nowMs) {
      if (!HEX.test(key) || !HEX.test(ownerToken) || !bounded(descriptorId) || !Number.isFinite(nowMs)) return { ok: false as const, code: "RESERVATION_OWNER_INPUT_INVALID" };
      await mkdir(dir, { recursive: true });
      const target = lockPath(key);
      const tryCreate = async (): Promise<{ ok: true } | { ok: false; code: string }> => {
        try {
          const handle = await open(target, "wx", 0o600);
          try { await handle.writeFile(JSON.stringify({ ownerDigest: createHash("sha256").update(ownerToken).digest("hex"), descriptorId, createdAt: nowMs, pid: process.pid }), "utf8"); }
          finally { await handle.close(); }
          return { ok: true as const };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") return { ok: false as const, code: "RESERVATION_BUSY" };
          return { ok: false as const, code: "RESERVATION_OWNER_UNAVAILABLE" };
        }
      };
      const first = await tryCreate();
      if (first.ok || first.code !== "RESERVATION_BUSY") return first;
      // A lock left by a dead owner process is stale; remove it once and retry.
      let stalePid: unknown;
      try { stalePid = (JSON.parse(await readFile(target, "utf8")) as { pid?: unknown }).pid; } catch { return first; }
      if (typeof stalePid !== "number" || processAlive(stalePid)) return first;
      await rm(target, { force: true }).catch(() => undefined);
      return tryCreate();
    },
    async renew(key, ownerToken, nowMs) {
      try {
        const raw = JSON.parse(await readFile(lockPath(key), "utf8")) as { ownerDigest?: unknown };
        return raw.ownerDigest === createHash("sha256").update(ownerToken).digest("hex") && Number.isFinite(nowMs);
      } catch { return false; }
    },
    async release(key, ownerToken, _nowMs, verify = false) {
      try {
        const raw = JSON.parse(await readFile(lockPath(key), "utf8")) as { ownerDigest?: unknown };
        if (raw.ownerDigest !== createHash("sha256").update(ownerToken).digest("hex")) return { ok: false as const, code: "RESERVATION_OWNER_MISMATCH", uncertain: true as const };
        await rm(lockPath(key), { force: true });
        if (verify) {
          try { await stat(lockPath(key)); return { ok: false as const, code: "RESERVATION_OWNER_RELEASE_UNVERIFIED", uncertain: true as const }; }
          catch { return { ok: true as const, verified: true as const }; }
        }
        return { ok: true as const, verified: true as const };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true as const, verified: true as const };
        return { ok: false as const, code: "RESERVATION_OWNER_RELEASE_UNCERTAIN", uncertain: true as const };
      }
    },
    async inspect(key) {
      try {
        const raw = JSON.parse(await readFile(lockPath(key), "utf8")) as { ownerDigest?: unknown; descriptorId?: unknown };
        return { owned: HEX.test(String(raw.ownerDigest ?? "")), ...(typeof raw.descriptorId === "string" ? { descriptorId: raw.descriptorId } : {}) };
      } catch { return { owned: false }; }
    },
  });
}

/** Default production driver: no cross-process exclusion or watchdog is available, so acquisition refuses. */
export function createUnavailableReservationDriver(code = "RESERVATION_DRIVER_UNAVAILABLE"): ReservationDriver {
  return Object.freeze({
    now: () => Date.now(),
    exclusionMethod: "none" as const,
    crossProcess: Object.freeze({
      async acquire() { return { ok: false as const, code }; },
      async renew() { return false; },
      async release() { return { ok: false as const, code, uncertain: true as const }; },
      async inspect() { return { owned: false }; },
    }),
    emergencyControlAvailable: () => false,
    async persistIntent() { return false; },
    async reserve() { return { ok: false as const, code }; },
    async fence() { /* no reservation was acquired */ },
    async quiesce() { return { ok: false, code, uncertain: true }; },
    async release() { return { ok: false as const, code, uncertain: true as const }; },
    async recover() { return { recovered: false, code, unknownFacts: ["driver-unavailable"] }; },
  });
}
