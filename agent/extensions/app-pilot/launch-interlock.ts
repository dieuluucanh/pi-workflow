/**
 * Row 11 — no-live-edit / no-live-rollback interlock for the approved launch
 * catalog revision.
 *
 * One logical approved profile lives at a fixed canonical root. An authorized
 * deployment owner provisions immutable, ACL-protected revisions there; the
 * runtime account and its tools can never write, replace or redirect the
 * selected revision or any ancestor of it. A running profile lifetime pins the
 * revision root, snapshot digest and generation and never follows a mutable
 * pointer.
 *
 * An update/rollback is an offline handover performed with the same controlled
 * deployment: withdraw the runtime principal's access to the exact approved
 * Workflow entry, prove a fresh invocation cannot enter, keep the bound
 * session's stop control, request stop/fence, prove a strict drain and custody
 * release, prove every stock Pi process on the old revision exited (including
 * one already starting), and only then provision the new generation. Rolling
 * back to identical catalog bytes is a new generation with fresh
 * admission/approvals — never a reused root, receipt or generation.
 *
 * Pure state machine over injected ports; the production ACL probe/offline
 * interlock must be supplied by the qualified host or the managed lane stays
 * blocked.
 */
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import type { AppPilotLaunchCatalog, LaunchApprovalBinding } from "./launch-catalog.ts";
import { launchApprovalBinding, sameLaunchApprovalBinding } from "./launch-catalog.ts";

export const APP_PILOT_LAUNCH_REVISION_VERSION = 1 as const;
export const APP_PILOT_LAUNCH_REVISION_MAX_GENERATION = 2_147_483_647;

export type LaunchRevisionRefusalCode =
  | "LAUNCH_REVISION_UNPINNED"
  | "LAUNCH_REVISION_PIN_INVALID"
  | "LAUNCH_REVISION_WRITABLE"
  | "LAUNCH_REVISION_REDIRECT_DENIED"
  | "LAUNCH_REVISION_CUSTODY_HELD"
  | "LAUNCH_REVISION_ENTRY_MISMATCH"
  | "LAUNCH_APPROVAL_REQUIRED"
  | "LAUNCH_APPROVAL_CONSUMED"
  | "LAUNCH_APPROVAL_STALE_GENERATION"
  | "LAUNCH_APPROVAL_BINDING_CHANGED"
  | "LAUNCH_EXCLUSION_UNPROVED"
  | "LAUNCH_QUIESCENCE_UNPROVED"
  | "LAUNCH_DRAIN_UNPROVED"
  | "LAUNCH_REVISION_PROVISION_UNPROVED"
  | "LAUNCH_ENTRY_RESTORE_UNPROVED"
  | "LAUNCH_CATALOG_REVISION_NOT_ADVANCED";

export type LaunchRevisionResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: LaunchRevisionRefusalCode; readonly error: string };
const fail = <T>(code: LaunchRevisionRefusalCode, error: string): LaunchRevisionResult<T> => Object.freeze({ ok: false as const, code, error });

const DIGEST = /^[a-f0-9]{64}$/u;
const BOUNDED = /^[A-Za-z0-9._:-]{1,128}$/u;
const ATTEMPT_ID = /^la-[a-f0-9]{32}$/u;

/** The immutable selection a running profile lifetime is bound to. */
export interface LaunchRevisionPin {
  readonly version: typeof APP_PILOT_LAUNCH_REVISION_VERSION;
  readonly deploymentId: string;
  readonly generation: number;
  /** Fixed canonical revision root (never a `current` alias). */
  readonly root: string;
  /** Exact approved Workflow entry inside that root. */
  readonly entry: string;
  readonly entryId: string;
  readonly catalogRevision: number;
  readonly catalogDigest: string;
  readonly pinnedAt: number;
}

export interface LaunchRevisionFileSystem {
  canonicalPath(target: string): string;
  stat(target: string): { readonly kind: "file" | "directory" | "other"; readonly symbolicLink: boolean };
  /** Attempt a runtime-account write/replace/redirect. A denial must throw. */
  runtimeWrite(target: string, operation: "write" | "replace" | "redirect"): void;
}

/** A bound session the offline handover must stop, drain and release. */
export interface LaunchBoundSession {
  readonly sessionId: string;
  readonly attemptId: string | null;
}

/** ACL/offline interlock ports. Production must prove these; no fixture is a proof. */
export interface LaunchRevisionOperations {
  withdrawEntryAccess(entry: string): Promise<boolean>;
  freshInvocationExcluded(entry: string): Promise<boolean>;
  restoreEntryAccess(entry: string): Promise<boolean>;
  boundSessions(): readonly LaunchBoundSession[];
  stopAndDrain(input: { readonly sessionId: string; readonly attemptId: string | null; readonly generation: number }): Promise<{
    readonly stopRequested: boolean;
    readonly cleanDrain: boolean;
    readonly custodyReleased: boolean;
  }>;
  processesExited(input: { readonly generation: number; readonly sinceMs: number }): Promise<boolean>;
  provision(input: { readonly root: string; readonly generation: number; readonly catalogRevision: number; readonly catalogDigest: string }): Promise<{
    readonly provisioned: boolean;
    readonly aclProtected: boolean;
    readonly canonicalRoot: string;
  }>;
}

const RECEIPTS = new WeakMap<object, LaunchApprovalRecord>();
interface LaunchApprovalRecord {
  readonly approvalId: string;
  readonly generation: number;
  readonly binding: LaunchApprovalBinding;
  status: "live" | "consumed";
}

/** One-use exact launch approvals. A receipt is an opaque object, never a serializable token. */
export class LaunchApprovalLedger {
  #records = new Map<string, LaunchApprovalRecord>();

  issue(input: { readonly generation: number; readonly binding: LaunchApprovalBinding }): { readonly receipt: object; readonly approvalId: string } {
    if (!Number.isSafeInteger(input.generation) || input.generation < 1) throw new TypeError("launch approval requires a positive generation");
    const approvalId = `apr-${randomBytes(16).toString("hex")}`;
    const record: LaunchApprovalRecord = { approvalId, generation: input.generation, binding: Object.freeze({ ...input.binding }), status: "live" };
    this.#records.set(approvalId, record);
    const receipt = Object.freeze(Object.create(null));
    RECEIPTS.set(receipt, record);
    return Object.freeze({ receipt, approvalId });
  }

  /** Read-only binding/generation/status check; never consumes. */
  inspect(receipt: unknown): { readonly live: true; readonly approvalId: string; readonly generation: number; readonly binding: LaunchApprovalBinding } | { readonly live: false; readonly code: LaunchRevisionRefusalCode; readonly error: string } {
    const record = this.#record(receipt);
    if (!record) return { live: false, code: "LAUNCH_APPROVAL_REQUIRED", error: "an opaque one-use launch approval receipt is required" };
    if (record.status !== "live") return { live: false, code: "LAUNCH_APPROVAL_CONSUMED", error: "the launch approval was already consumed" };
    return { live: true, approvalId: record.approvalId, generation: record.generation, binding: record.binding };
  }

  /** Consume exactly once, and only for the exact re-verified binding. */
  consume(receipt: unknown, binding: LaunchApprovalBinding): LaunchRevisionResult<true> {
    const record = this.#record(receipt);
    if (!record) return fail("LAUNCH_APPROVAL_REQUIRED", "an opaque one-use launch approval receipt is required");
    if (record.status !== "live") return fail("LAUNCH_APPROVAL_CONSUMED", "the launch approval was already consumed");
    if (!sameLaunchApprovalBinding(record.binding, binding)) return fail("LAUNCH_APPROVAL_BINDING_CHANGED", "the approval no longer matches the exact verified entry binding");
    record.status = "consumed";
    return { ok: true, value: true };
  }

  revokeAll(): void {
    for (const record of this.#records.values()) record.status = "consumed";
  }

  #record(receipt: unknown): LaunchApprovalRecord | undefined {
    if (!receipt || typeof receipt !== "object") return undefined;
    const record = RECEIPTS.get(receipt);
    return record && this.#records.get(record.approvalId) === record ? record : undefined;
  }
}

function normalize(value: string): string {
  return path.resolve(value).replaceAll("/", "\\").toLowerCase();
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function validPinInput(pin: LaunchRevisionPin): string | undefined {
  if (!pin || pin.version !== APP_PILOT_LAUNCH_REVISION_VERSION) return "unsupported launch revision pin version";
  if (!BOUNDED.test(pin.deploymentId)) return "deploymentId must be bounded";
  if (!Number.isSafeInteger(pin.generation) || pin.generation < 1 || pin.generation > APP_PILOT_LAUNCH_REVISION_MAX_GENERATION) return "generation must be a positive bounded integer";
  if (typeof pin.root !== "string" || !path.isAbsolute(pin.root) || path.resolve(pin.root) !== pin.root) return "revision root must be an absolute normalized path";
  if (typeof pin.entry !== "string" || !path.isAbsolute(pin.entry) || path.resolve(pin.entry) !== pin.entry || !inside(pin.root, pin.entry)) return "entry must be an absolute normalized path inside the revision root";
  if (path.dirname(pin.entry) !== pin.root) return "entry must be a direct child of the pinned revision root";
  if (typeof pin.entryId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/u.test(pin.entryId)) return "entryId must be an opaque catalog entry id";
  if (!Number.isSafeInteger(pin.catalogRevision) || pin.catalogRevision < 1) return "catalogRevision must be positive";
  if (typeof pin.catalogDigest !== "string" || !DIGEST.test(pin.catalogDigest)) return "catalogDigest must be a SHA-256 hex digest";
  if (!Number.isSafeInteger(pin.pinnedAt) || pin.pinnedAt < 0) return "pinnedAt must be a bounded timestamp";
  return undefined;
}

/** Freeze the revision pin a running profile lifetime will use. */
export function createLaunchRevisionPin(input: LaunchRevisionPin): LaunchRevisionResult<LaunchRevisionPin> {
  const invalid = validPinInput(input);
  if (invalid) return fail("LAUNCH_REVISION_PIN_INVALID", invalid);
  return { ok: true, value: Object.freeze({ ...input }) };
}

function assertCanonicalRoot(fileSystem: LaunchRevisionFileSystem, pin: LaunchRevisionPin): LaunchRevisionResult<true> {
  for (const [label, target, kind] of [["root", pin.root, "directory"], ["entry", pin.entry, "file"]] as const) {
    let info: ReturnType<LaunchRevisionFileSystem["stat"]>;
    try {
      info = fileSystem.stat(target);
    } catch (error) {
      return fail("LAUNCH_REVISION_PIN_INVALID", `${label} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (info.symbolicLink || info.kind !== kind) return fail("LAUNCH_REVISION_PIN_INVALID", `${label} must be a real ${kind}, not a link or other object`);
    let canonical: string;
    try {
      canonical = fileSystem.canonicalPath(target);
    } catch {
      return fail("LAUNCH_REVISION_PIN_INVALID", `${label} has no canonical real path`);
    }
    if (normalize(canonical) !== normalize(target)) return fail("LAUNCH_REVISION_REDIRECT_DENIED", `${label} resolves to ${canonical}; a redirected revision is refused`);
  }
  return { ok: true, value: true };
}

export interface LaunchRevisionInterlockOptions {
  readonly pin: LaunchRevisionPin;
  readonly fileSystem: LaunchRevisionFileSystem;
  readonly operations: LaunchRevisionOperations;
  readonly ledger: LaunchApprovalLedger;
  readonly now?: () => number;
}

export interface LaunchRevisionAttempt {
  readonly attemptId: string;
  readonly generation: number;
  readonly entryId: string;
  readonly catalogRevision: number;
  readonly catalogDigest: string;
  readonly startedAt: number;
  readonly custody: "held";
}

export interface LaunchRevisionActivation {
  readonly readonlyMode: "update" | "rollback";
  readonly catalogRevision: number;
  readonly catalogDigest: string;
  readonly entryId: string;
}

/**
 * The one interlock for a running profile lifetime. Construction is pure; every
 * proof comes from the injected ports.
 */
export class AppPilotLaunchRevisionInterlock {
  readonly #fileSystem: LaunchRevisionFileSystem;
  readonly #operations: LaunchRevisionOperations;
  readonly #ledger: LaunchApprovalLedger;
  readonly #now: () => number;
  readonly #attempts = new Map<string, LaunchRevisionAttempt>();
  #pin: LaunchRevisionPin;
  #offline = false;

  constructor(options: LaunchRevisionInterlockOptions) {
    const created = createLaunchRevisionPin(options.pin);
    if (!created.ok) throw new TypeError(`${created.code}: ${created.error}`);
    this.#pin = created.value;
    this.#fileSystem = options.fileSystem;
    this.#operations = options.operations;
    this.#ledger = options.ledger;
    this.#now = options.now ?? Date.now;
  }

  pin(): LaunchRevisionPin {
    return this.#pin;
  }

  offline(): boolean {
    return this.#offline;
  }

  /** True while any admitted attempt for this generation still holds custody. */
  custodyHeld(generation = this.#pin.generation): boolean {
    return [...this.#attempts.values()].some((attempt) => attempt.generation === generation && attempt.custody === "held");
  }

  /**
   * Runtime write/replace/redirect denial including **ancestor protection**: a
   * write to the revision root, anything inside it, or any ancestor of it must
   * be refused by the ACL probe. A probe that succeeds is a refusal.
   */
  assertRuntimeCannotWrite(target: string, operation: "write" | "replace" | "redirect" = "replace"): LaunchRevisionResult<{ readonly checked: boolean }> {
    if (typeof target !== "string" || !path.isAbsolute(target) || path.resolve(target) !== target) return fail("LAUNCH_REVISION_PIN_INVALID", "candidate write target must be an absolute normalized path");
    let canonical: string;
    try {
      canonical = this.#fileSystem.canonicalPath(target);
    } catch {
      // A non-existent ancestor has no canonical path; resolve the nearest existing root via the probe below.
      canonical = target;
    }
    if (normalize(canonical) !== normalize(target)) return fail("LAUNCH_REVISION_REDIRECT_DENIED", `write target resolves to ${canonical}; a redirected path is refused`);
    const root = this.#pin.root;
    const protectedTarget = inside(root, target) || inside(target, root);
    if (!protectedTarget) return { ok: true, value: Object.freeze({ checked: false }) };
    try {
      this.#fileSystem.runtimeWrite(target, operation);
    } catch {
      return { ok: true, value: Object.freeze({ checked: true }) };
    }
    return fail("LAUNCH_REVISION_WRITABLE", `the runtime account can ${operation} ${target}; the selected revision and its ancestors must be ACL-protected`);
  }

  /** A model/launch request may only name the pinned entry. */
  requirePinnedEntry(entryId: string): LaunchRevisionResult<LaunchRevisionPin> {
    if (entryId !== this.#pin.entryId) return fail("LAUNCH_REVISION_ENTRY_MISMATCH", `catalog entry ${String(entryId)} is not the pinned running selection`);
    return { ok: true, value: this.#pin };
  }

  /**
   * Admit one attempt for the pinned generation. A receipt from a prior
   * generation or a changed binding is refused before any custody is taken.
   */
  admitAttempt(receipt: unknown): LaunchRevisionResult<LaunchRevisionAttempt> {
    const inspected = this.#ledger.inspect(receipt);
    if (!inspected.live) return fail(inspected.code, inspected.error);
    if (this.#offline) return fail("LAUNCH_REVISION_UNPINNED", "the profile is offline for an owner handover; no new attempt can be admitted");
    if (inspected.generation !== this.#pin.generation) return fail("LAUNCH_APPROVAL_STALE_GENERATION", `approval generation ${inspected.generation} is not the running generation ${this.#pin.generation}; fresh admission is required`);
    if (inspected.binding.catalogDigest !== this.#pin.catalogDigest || inspected.binding.catalogRevision !== this.#pin.catalogRevision || inspected.binding.entryId !== this.#pin.entryId) {
      return fail("LAUNCH_APPROVAL_BINDING_CHANGED", "the approval binding is not the pinned running catalog selection");
    }
    const attemptId = `la-${randomBytes(16).toString("hex")}`;
    const attempt: LaunchRevisionAttempt = Object.freeze({
      attemptId,
      generation: this.#pin.generation,
      entryId: this.#pin.entryId,
      catalogRevision: this.#pin.catalogRevision,
      catalogDigest: this.#pin.catalogDigest,
      startedAt: this.#now(),
      custody: "held",
    });
    this.#attempts.set(attemptId, attempt);
    return { ok: true, value: attempt };
  }

  /** Release only the exact attempt's custody; an unknown id is refused. */
  releaseAttempt(attemptId: string): LaunchRevisionResult<true> {
    if (typeof attemptId !== "string" || !ATTEMPT_ID.test(attemptId) || !this.#attempts.has(attemptId)) return fail("LAUNCH_REVISION_PIN_INVALID", "unknown launch attempt custody handle");
    this.#attempts.delete(attemptId);
    return { ok: true, value: true };
  }

  /**
   * Full offline handover. Refuses while an attempt holds custody and leaves the
   * original pin untouched. Only a fully proved exclusion/quiescence/drain and a
   * provisioned ACL-protected new generation flips the pin.
   */
  async activate(input: LaunchRevisionActivation): Promise<LaunchRevisionResult<LaunchRevisionPin>> {
    const current = this.#pin;
    if (this.#offline) return fail("LAUNCH_REVISION_UNPINNED", "a previous handover left the profile offline; recovery requires owner action");
    if (input.entryId !== current.entryId) return fail("LAUNCH_REVISION_ENTRY_MISMATCH", "an activation cannot change the approved Workflow entry");
    if (!Number.isSafeInteger(input.catalogRevision) || input.catalogRevision < 1 || typeof input.catalogDigest !== "string" || !DIGEST.test(input.catalogDigest)) {
      return fail("LAUNCH_REVISION_PIN_INVALID", "activation requires a positive catalog revision and SHA-256 digest");
    }
    if (input.readonlyMode === "update" && (input.catalogRevision < current.catalogRevision || (input.catalogRevision === current.catalogRevision && input.catalogDigest === current.catalogDigest))) {
      return fail("LAUNCH_CATALOG_REVISION_NOT_ADVANCED", "an update must advance the catalog revision; identical bytes are a rollback, not an update");
    }
    if (input.readonlyMode !== "update" && input.readonlyMode !== "rollback") return fail("LAUNCH_REVISION_PIN_INVALID", "activation mode must be update or rollback");

    const rootCheck = assertCanonicalRoot(this.#fileSystem, current);
    if (!rootCheck.ok) return rootCheck;
    const writeCheck = this.assertRuntimeCannotWrite(current.root, "replace");
    if (!writeCheck.ok) return writeCheck;
    // An owner update while an attempt holds custody is refused here, with the
    // original live selection still pinned and no access withdrawn.
    if (this.custodyHeld(current.generation)) return fail("LAUNCH_REVISION_CUSTODY_HELD", "an attempt still holds custody of the running selection; stop/drain and release it before any owner activation");

    const since = this.#now();
    if (!(await this.#operations.withdrawEntryAccess(current.entry))) {
      return fail("LAUNCH_EXCLUSION_UNPROVED", "the owner could not withdraw runtime read/execute access to the approved Workflow entry");
    }
    const excluded = await this.#operations.freshInvocationExcluded(current.entry).catch(() => false);
    if (!excluded) {
      await this.#operations.restoreEntryAccess(current.entry).catch(() => false);
      return fail("LAUNCH_EXCLUSION_UNPROVED", "a fresh stock invocation can still enter the managed lane; activation refused");
    }
    // The already-bound session keeps its independent stop control and must
    // prove a clean strict Tree drain with custody released.
    for (const session of this.#operations.boundSessions()) {
      const drained = await this.#operations.stopAndDrain({ sessionId: session.sessionId, attemptId: session.attemptId, generation: current.generation }).catch(() => undefined);
      if (!drained || !drained.stopRequested || !drained.cleanDrain || !drained.custodyReleased) {
        await this.#operations.restoreEntryAccess(current.entry).catch(() => false);
        return fail("LAUNCH_DRAIN_UNPROVED", `session ${session.sessionId} did not prove stop, clean drain and custody release; activation refused`);
      }
    }
    if (this.custodyHeld(current.generation)) {
      await this.#operations.restoreEntryAccess(current.entry).catch(() => false);
      return fail("LAUNCH_REVISION_CUSTODY_HELD", "custody was re-acquired during the handover; activation refused");
    }
    const quiescent = await this.#operations.processesExited({ generation: current.generation, sinceMs: since }).catch(() => false);
    if (!quiescent) {
      await this.#operations.restoreEntryAccess(current.entry).catch(() => false);
      return fail("LAUNCH_QUIESCENCE_UNPROVED", "a stock Pi process using the old revision has not provably exited (including one starting at withdrawal)");
    }

    const generation = current.generation + 1;
    if (generation > APP_PILOT_LAUNCH_REVISION_MAX_GENERATION) return fail("LAUNCH_REVISION_PROVISION_UNPROVED", "generation cap reached");
    const provisioned = await this.#operations.provision({ root: current.root, generation, catalogRevision: input.catalogRevision, catalogDigest: input.catalogDigest }).catch(() => undefined);
    if (!provisioned || !provisioned.provisioned || !provisioned.aclProtected || normalize(provisioned.canonicalRoot) !== normalize(current.root)) {
      // Fail closed and stay offline; never restore the old entry access on an
      // unproved provision.
      this.#offline = true;
      return fail("LAUNCH_REVISION_PROVISION_UNPROVED", "the new protected revision could not be provisioned; the profile stays offline for the owner");
    }
    const restored = await this.#operations.restoreEntryAccess(current.entry).catch(() => false);
    if (!restored) {
      this.#offline = true;
      return fail("LAUNCH_ENTRY_RESTORE_UNPROVED", "the new revision is provisioned but entry access could not be restored; the profile stays offline for the owner");
    }
    // A new generation invalidates every prior receipt and attempt: rolling back
    // to identical bytes is still fresh admission, never a reused token.
    this.#ledger.revokeAll();
    this.#attempts.clear();
    this.#pin = Object.freeze({
      version: APP_PILOT_LAUNCH_REVISION_VERSION,
      deploymentId: current.deploymentId,
      generation,
      root: current.root,
      entry: current.entry,
      entryId: current.entryId,
      catalogRevision: input.catalogRevision,
      catalogDigest: input.catalogDigest,
      pinnedAt: this.#now(),
    });
    return { ok: true, value: this.#pin };
  }

  /** Authorized offline rollback to the same catalog bytes: a brand-new generation. */
  activateRollback(input: { readonly catalogRevision: number; readonly catalogDigest: string; readonly entryId: string }): Promise<LaunchRevisionResult<LaunchRevisionPin>> {
    return this.activate({ ...input, readonlyMode: "rollback" });
  }

  /** Bind the current approved catalog to the pinned revision (for approval issuance). */
  catalogBinding(catalog: AppPilotLaunchCatalog, entryId: string): LaunchApprovalBinding {
    const entry = catalog.entries.find((candidate) => candidate.id === entryId);
    if (!entry || this.#pin.entryId !== entryId || catalog.digest !== this.#pin.catalogDigest || catalog.revision !== this.#pin.catalogRevision) {
      throw new TypeError("the approved catalog does not match the pinned running selection");
    }
    return launchApprovalBinding(entry, catalog);
  }
}

/** Stable digest for the pin (diagnostics only; never authority). */
export function launchRevisionDigest(pin: LaunchRevisionPin): string {
  return createHash("sha256").update(JSON.stringify({ deploymentId: pin.deploymentId, generation: pin.generation, root: normalize(pin.root), entry: normalize(pin.entry), catalogDigest: pin.catalogDigest })).digest("hex");
}
