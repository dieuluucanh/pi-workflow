/** In-memory, human-confirmed AppPilot authority. No grant material is serialized or model-facing. */
import { randomBytes } from "node:crypto";
import type { AppPilotTaskIdentity, AppPilotEffect } from "./contracts.ts";
import { APP_PILOT_EVIDENCE_TERMS, DEFAULT_EVIDENCE_POLICY } from "./evidence-store.ts";
import {
  FOREGROUND_INPUT_OPERATIONS,
  FOREGROUND_TAKEOVER_MAX_DURATION_MS,
  createForegroundTakeoverScope,
  foregroundOperationsIn,
  foregroundTakeoverMessage,
  validateForegroundTakeoverScope,
  type ForegroundTakeoverScope,
} from "./foreground-lease.ts";

export const APP_PILOT_ROLE_CEILING_VERSION = 1 as const;
/** Opaque in-memory grant capability; no property is part of the contract. */
type OpaqueGrantHandle = Record<never, never>;
export type AppPilotOperation = "observe" | "capture" | "focus" | "move" | "click" | "doubleClick" | "rightClick" | "drag" | "scroll" | "type" | "chord" | "setText" | "invoke" | "toggle" | "select" | "expand" | "collapse" | "setValue" | "wait" | "close" | "detach" | "navigate" | "submit" | "delete" | "download" | "shell" | "configuration";
export type HumanCapturePolicy = Readonly<{
  windowHandle: string;
  bounds: Readonly<{ x: number; y: number; width: number; height: number; dpiX: number; dpiY: number }>;
  regions: readonly Readonly<{ x: number; y: number; width: number; height: number }>[];
  /** Explicit human assertion of which app-specific sensitive areas these masks cover. */
  coverage: "human-defined-app-regions";
}>;
export type ConsentScope = Readonly<{
  task: AppPilotTaskIdentity;
  appId: string;
  executable: string;
  identityKind?: "win32" | "packaged";
  identityDigestKind?: "win32-sha256" | "package-v1";
  packageFullName?: string;
  packageFamily?: string;
  applicationUserModelId?: string;
  packagePublisher?: string;
  packageIdentityDigest?: string;
  processId: number;
  /** Lossless native UTC ticks decimal string; safe integer numbers remain accepted for legacy fixtures. */
  processStartTime: number | string;
  environmentId: string;
  data: readonly string[];
  /** Fresh human confirmation binds selective physical-pixel masks to one exact window geometry. */
  capturePolicy?: HumanCapturePolicy;
  origins: readonly string[];
  operations: readonly AppPilotOperation[];
  provider: string;
  model: string;
  lifetimeMs: number;
  /** Explicit task-scoped foreground-takeover lease; absent when no foreground input is approved. */
  foregroundTakeover?: ForegroundTakeoverScope;
}>;
export type ConsentPrompt = Readonly<{ title: string; message: string; scope: ConsentScope; exactAction?: string }>;
export interface HumanConsentUI { confirm(prompt: ConsentPrompt): Promise<boolean> }
export type RoleCeilingRequest = Readonly<{ contractVersion: typeof APP_PILOT_ROLE_CEILING_VERSION; effect: AppPilotEffect; operation?: AppPilotOperation; task: AppPilotTaskIdentity }>;
export type LiveRoleCeiling = (request: RoleCeilingRequest) => boolean | Promise<boolean>;
export type ConsentRequest = Omit<ConsentScope, "lifetimeMs"> & { lifetimeMs?: number; /** For exact-action human approval; never an approval claim. */ exactAction?: string };

/** The versioned approval envelope a host publishes with a child grant. */
export const APP_PILOT_CONNECTED_APPROVAL_VERSION = 1 as const;
export type GrantApprovalAuthority = "human" | "host-policy" | "connected-session";
export type GrantDestinationChange = Readonly<{
  from: Readonly<{ provider: string; model: string }>;
  to: Readonly<{ provider: string; model: string }>;
}>;
export type ConfirmedGrantApproval = Readonly<{
  authority: GrantApprovalAuthority;
  /** Required for authority:"connected-session"; absent/1 for legacy human records. */
  version?: number;
  authorityId: string;
  issuedAt: number;
  expiresAt: number;
  reason: string;
  destinationChange: GrantDestinationChange;
}>;

type Grant = { readonly id: string; scope: ConsentScope; readonly generation: number; readonly exactAction?: string; readonly approval?: ConfirmedGrantApproval; expiresAt: number; revoked: boolean; foregroundUsed: number };
const validText = (s: string, max = 256) => typeof s === "string" && s.length > 0 && s.length <= max && !/[\u0000-\u001f\u007f]/u.test(s);
const lifetimeKey = (value: number | string): string => typeof value === "string" ? value : Number.isSafeInteger(value) ? String(value) : "invalid";
const validLifetime = (value: number | string): boolean => typeof value === "string" ? /^(0|[1-9][0-9]{0,19})$/u.test(value) && BigInt(value) > 0n : Number.isSafeInteger(value) && value > 0;
const sameTask = (a: AppPilotTaskIdentity, b: AppPilotTaskIdentity) => a.rootId === b.rootId && a.taskId === b.taskId && a.attemptId === b.attemptId && a.sessionId === b.sessionId && a.environmentId === b.environmentId;
const safeOrigins = (origins: readonly string[]) => origins.every((origin) => { try { const u = new URL(origin); return (u.protocol === "https:" || u.protocol === "http:") && u.origin === origin && !u.username && !u.password; } catch { return false; } });
const highImpact = new Set<AppPilotOperation>(["navigate", "submit", "delete", "download", "shell", "configuration"]);

/** A host constructs this with its actual UI confirmation bridge and live role policy. */
export class AppPilotConsentAuthority {
  #grants = new Map<string, Grant>();
  #generation = 0;
  readonly #ui: HumanConsentUI;
  readonly #roleCeiling: LiveRoleCeiling;
  readonly #now: () => number;
  readonly #uiTimeoutMs: number;
  readonly #connectedSessions = new WeakSet<object>();
  constructor(ui: HumanConsentUI, roleCeiling: LiveRoleCeiling, now: () => number = Date.now, uiTimeoutMs = 60_000) { this.#ui = ui; this.#roleCeiling = roleCeiling; this.#now = now; this.#uiTimeoutMs = Number.isInteger(uiTimeoutMs) && uiTimeoutMs >= 1 && uiTimeoutMs <= 300_000 ? uiTimeoutMs : 60_000; }

  async requestHumanGrant(request: ConsentRequest): Promise<{ granted: boolean; handle?: object; reason: string }> {
    const baseScope = normalize(request);
    if (!baseScope) return { granted: false, reason: "INVALID_SCOPE" };
    const scope = withDerivedForegroundLease(baseScope, this.#now());
    // No authorization field on the request is ever consulted. The actual host UI decides.
    let confirmed = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      confirmed = await Promise.race([
        this.#ui.confirm(promptFor(scope, request.exactAction)),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), this.#uiTimeoutMs); }),
      ]);
    } catch { /* UI unavailable means deny */ } finally { clearTimeout(timer); }
    if (!confirmed) return { granted: false, reason: "HUMAN_CONFIRMATION_REQUIRED" };
    const id = randomBytes(32).toString("hex");
    const grant: Grant = { id, scope, generation: this.#generation, ...(request.exactAction ? { exactAction: request.exactAction } : {}), expiresAt: this.#now() + scope.lifetimeMs, revoked: false, foregroundUsed: 0 };
    this.#grants.set(id, grant);
    // Object capability is identity-checked in a private WeakMap; its internals are never returned.
    const handle = Object.freeze(Object.create(null));
    HANDLE_GRANTS.set(handle, { authority: this, id });
    return { granted: true, handle, reason: "HUMAN_CONFIRMED" };
  }

  /**
   * Adopts a host-verified approval envelope without a second UI prompt.
   *
   * Used only for a child grant the Workflow host already had the human confirm.
   * The envelope is validated here again (authority, identity, expiry, exact
   * destination match) and the resulting grant is bound to this authority's own
   * live scope/task. v1 accepts `human` only: `host-policy` is refused so a
   * future Director cannot widen authority without an explicit version gate.
   */
  /** Register a live session token so only this authority can admit its records. */
  registerConnectedSession(token: Record<string, unknown>): void { if (token && typeof token === "object") this.#connectedSessions.add(token); }
  revokeConnectedSession(token: Record<string, unknown>): void { if (token && typeof token === "object") this.#connectedSessions.delete(token); }

  adoptConfirmedGrant(
    request: ConsentRequest,
    approval: ConfirmedGrantApproval,
  ): { granted: boolean; handle?: object; reason: string } {
    if (approval?.authority === "connected-session") return { granted: false, reason: "CONNECTED_SESSION_TOKEN_REQUIRED" };
    return this.#adopt(request, approval, false);
  }

  /** Adopt a record minted by the in-process connected-session authority. */
  adoptConnectedGrant(
    request: ConsentRequest,
    approval: ConfirmedGrantApproval,
    token: Record<string, unknown>,
  ): { granted: boolean; handle?: object; reason: string } {
    if (!token || typeof token !== "object" || !this.#connectedSessions.has(token)) return { granted: false, reason: "CONNECTED_SESSION_TOKEN_REQUIRED" };
    return this.#adopt(request, approval, true);
  }

  /**
   * Adopt a versioned connected-session child grant through the trusted host bridge.
   * The bridge validated the parent connected scope and the exact destination; this
   * method still re-validates the approval version/hash and grant destination.
   */
  adoptConnectedHostGrant(
    request: ConsentRequest,
    approval: ConfirmedGrantApproval,
  ): { granted: boolean; handle?: object; reason: string } {
    if (approval?.authority !== "connected-session") return { granted: false, reason: "APPROVAL_INVALID" };
    return this.#adopt(request, approval, true);
  }

  #adopt(
    request: ConsentRequest,
    approval: ConfirmedGrantApproval,
    connected: boolean,
  ): { granted: boolean; handle?: object; reason: string } {
    const scope = normalize(request);
    if (!scope) return { granted: false, reason: "INVALID_SCOPE" };
    if (!approval || typeof approval !== "object") {
      return { granted: false, reason: "APPROVAL_INVALID" };
    }
    if (approval.authority === "host-policy") {
      return { granted: false, reason: "HOST_POLICY_APPROVAL_UNSUPPORTED" };
    }
    if (approval.authority === "connected-session") {
      if (!connected || approval.version !== APP_PILOT_CONNECTED_APPROVAL_VERSION || !/^connected:[a-f0-9]{64}$/u.test(approval.authorityId)) return { granted: false, reason: "CONNECTED_SESSION_APPROVAL_INVALID" };
    } else if (approval.authority !== "human") {
      return { granted: false, reason: "APPROVAL_INVALID" };
    }
    if (!validText(approval.authorityId, 128) || !validText(approval.reason, 512)) {
      return { granted: false, reason: "APPROVAL_INVALID" };
    }
    const now = this.#now();
    if (!Number.isFinite(approval.issuedAt) || !Number.isFinite(approval.expiresAt)) {
      return { granted: false, reason: "APPROVAL_INVALID" };
    }
    if (approval.issuedAt > now + 60_000) {
      return { granted: false, reason: "APPROVAL_INVALID" };
    }
    if (approval.expiresAt <= now) {
      return { granted: false, reason: "APPROVAL_EXPIRED" };
    }
    const change = approval.destinationChange;
    if (
      !change ||
      !change.from ||
      !change.to ||
      !validText(change.from.provider, 128) ||
      !validText(change.from.model, 128) ||
      change.to.provider !== scope.provider ||
      change.to.model !== scope.model
    ) {
      return { granted: false, reason: "DESTINATION_MISMATCH" };
    }
    const id = randomBytes(32).toString("hex");
    const grant: Grant = {
      id,
      scope: withDerivedForegroundLease(scope, now),
      generation: this.#generation,
      expiresAt: Math.min(approval.expiresAt, now + scope.lifetimeMs),
      revoked: false,
      approval,
      foregroundUsed: 0,
    };
    this.#grants.set(id, grant);
    const handle = Object.freeze(Object.create(null));
    HANDLE_GRANTS.set(handle, { authority: this, id });
    return { granted: true, handle, reason: connected ? "CONNECTED_SESSION_GRANT_ADOPTED" : "HOST_GRANT_ADOPTED" };
  }

  approvedCapturePolicy(handle: OpaqueGrantHandle): HumanCapturePolicy | undefined {
    const binding = HANDLE_GRANTS.get(handle);
    const grant = binding?.authority === this ? this.#grants.get(binding.id) : undefined;
    if (!grant || grant.revoked || grant.generation !== this.#generation || this.#now() >= grant.expiresAt) return undefined;
    return grant.scope.capturePolicy;
  }

  nativeLifetime(handle: OpaqueGrantHandle): number | undefined {
    const binding = HANDLE_GRANTS.get(handle);
    const grant = binding?.authority === this ? this.#grants.get(binding.id) : undefined;
    if (!grant || grant.revoked || grant.generation !== this.#generation || this.#now() >= grant.expiresAt) return undefined;
    return grant.expiresAt;
  }

  /** Live task-scoped foreground-takeover lease for this grant, or undefined when absent/expired. */
  foregroundTakeoverFor(handle: NonNullable<{ handle?: object }["handle"]>): ForegroundTakeoverScope | undefined {
    const grant = this.#liveGrant(handle);
    const lease = grant?.scope.foregroundTakeover;
    if (!grant || !lease || lease.expiresAt <= this.#now()) return undefined;
    if (foregroundLeaseMatchesScope(lease, grant.scope)) return lease;
    return undefined;
  }

  /** Remaining foreground budget; zero when no live lease exists. */
  foregroundRemaining(handle: NonNullable<{ handle?: object }["handle"]>): number {
    const grant = this.#liveGrant(handle);
    const lease = this.foregroundTakeoverFor(handle);
    return grant && lease ? Math.max(0, lease.maxActions - grant.foregroundUsed) : 0;
  }

  /** Install a freshly human-confirmed foreground lease on the live grant. */
  approveForegroundTakeover(
    handle: NonNullable<{ handle?: object }["handle"]>,
    input: Readonly<{ operations: readonly string[]; maxActions?: number; windowHandle?: string; expiresAt?: number }>,
  ): { approved: true; scope: ForegroundTakeoverScope } | { approved: false; reason: string } {
    const grant = this.#liveGrant(handle);
    if (!grant) return { approved: false, reason: "NO_LIVE_GRANT" };
    const now = this.#now();
    const operations = input?.operations ?? [];
    if (!Array.isArray(operations) || operations.length === 0 || operations.some((op) => !grant.scope.operations.includes(op as AppPilotOperation))) return { approved: false, reason: "FOREGROUND_ACTION_NOT_APPROVED" };
    const windowHandle = input.windowHandle ?? grant.scope.capturePolicy?.windowHandle ?? "0";
    const expiresAt = input.expiresAt ?? Math.min(now + FOREGROUND_TAKEOVER_MAX_DURATION_MS, grant.expiresAt);
    const lease = createForegroundTakeoverScope({
      appId: grant.scope.appId,
      processId: grant.scope.processId,
      processStartTime: grant.scope.processStartTime,
      windowHandle,
      operations,
      ...(input.maxActions === undefined ? {} : { maxActions: input.maxActions }),
      approvedAt: now,
      expiresAt,
    });
    if (!lease) return { approved: false, reason: "FOREGROUND_LEASE_INVALID" };
    if (!foregroundLeaseMatchesScope(lease, grant.scope)) return { approved: false, reason: "FOREGROUND_TARGET_CHANGED" };
    grant.scope = Object.freeze({ ...grant.scope, foregroundTakeover: lease });
    grant.foregroundUsed = 0;
    return { approved: true, scope: lease };
  }

  /** Consume exactly one foreground budget unit immediately before native dispatch. */
  consumeForegroundAction(handle: NonNullable<{ handle?: object }["handle"]>, operation: string): { allowed: boolean; reason: string } {
    const grant = this.#liveGrant(handle);
    if (!grant) return { allowed: false, reason: "NO_LIVE_GRANT" };
    const lease = this.foregroundTakeoverFor(handle);
    if (!lease) return { allowed: false, reason: grant.scope.foregroundTakeover ? "FOREGROUND_LEASE_EXPIRED" : "FOREGROUND_APPROVAL_REQUIRED" };
    if (!lease.operations.includes(operation)) return { allowed: false, reason: "FOREGROUND_ACTION_NOT_APPROVED" };
    if (grant.foregroundUsed >= lease.maxActions) return { allowed: false, reason: "FOREGROUND_BUDGET_EXHAUSTED" };
    grant.foregroundUsed += 1;
    return { allowed: true, reason: "FOREGROUND_ACTION_CONSUMED" };
  }

  #liveGrant(handle: NonNullable<{ handle?: object }["handle"]>): Grant | undefined {
    const binding = handle && HANDLE_GRANTS.get(handle);
    const grant = binding?.authority === this ? this.#grants.get(binding.id) : undefined;
    if (!grant || grant.revoked || grant.generation !== this.#generation || this.#now() >= grant.expiresAt) return undefined;
    return grant;
  }

  /** Passive read of the live approved scope; never returns the handle itself. */
  scopeFor(handle: NonNullable<{ handle?: object }["handle"]>): ConsentScope | undefined {
    const binding = HANDLE_GRANTS.get(handle);
    const grant = binding?.authority === this ? this.#grants.get(binding.id) : undefined;
    if (!grant || grant.revoked || grant.generation !== this.#generation || this.#now() >= grant.expiresAt) return undefined;
    return grant.scope;
  }

  revoke(handle?: OpaqueGrantHandle): void {
    this.#generation++;
    if (handle) {
      const binding = HANDLE_GRANTS.get(handle);
      if (!binding || binding.authority !== this) return;
      const grant = this.#grants.get(binding.id);
      if (grant) grant.revoked = true;
    } else {
      for (const grant of this.#grants.values()) grant.revoked = true;
    }
  }

  /** Check both live role policy and the opaque grant immediately before each effect. */
  async authorize(handle: object | undefined, context: { task: AppPilotTaskIdentity; effect: AppPilotEffect; operation: AppPilotOperation; appId: string; executable: string; processId: number; processStartTime: number | string; origin?: string; provider: string; model: string; data?: readonly string[] }): Promise<{ allowed: boolean; reason: string }> {
    const roleRequest: RoleCeilingRequest = { contractVersion: APP_PILOT_ROLE_CEILING_VERSION, effect: context.effect, operation: context.operation, task: context.task };
    try { if (!await this.#roleCeiling(roleRequest)) return { allowed: false, reason: "ROLE_CEILING_DENIED" }; } catch { return { allowed: false, reason: "ROLE_CEILING_UNAVAILABLE" }; }
    const binding = handle && HANDLE_GRANTS.get(handle);
    const grant = binding?.authority === this ? this.#grants.get(binding.id) : undefined;
    if (!grant || grant.revoked || grant.generation !== this.#generation || this.#now() >= grant.expiresAt) return { allowed: false, reason: "NO_LIVE_GRANT" };
    const s = grant.scope;
    if (!sameTask(s.task, context.task) || s.environmentId !== context.task.environmentId) return { allowed: false, reason: "IDENTITY_MISMATCH" };
    if (s.appId !== context.appId || s.executable.toLowerCase() !== context.executable.toLowerCase() || s.processId !== context.processId || lifetimeKey(s.processStartTime) !== lifetimeKey(context.processStartTime)) return { allowed: false, reason: "TARGET_LIFETIME_MISMATCH" };
    if (s.provider !== context.provider || s.model !== context.model) return { allowed: false, reason: "MODEL_CONTEXT_MISMATCH" };
    if (!s.operations.includes(context.operation)) return { allowed: false, reason: "ACTION_NOT_APPROVED" };
    if ((FOREGROUND_INPUT_OPERATIONS as readonly string[]).includes(context.operation)) {
      const lease = s.foregroundTakeover;
      if (!lease || lease.expiresAt <= this.#now()) return { allowed: false, reason: "FOREGROUND_APPROVAL_REQUIRED" };
      if (!foregroundLeaseMatchesScope(lease, s)) return { allowed: false, reason: "FOREGROUND_TARGET_CHANGED" };
      if (!lease.operations.includes(context.operation)) return { allowed: false, reason: "FOREGROUND_ACTION_NOT_APPROVED" };
      if (grant.foregroundUsed >= lease.maxActions) return { allowed: false, reason: "FOREGROUND_BUDGET_EXHAUSTED" };
    }
    if (highImpact.has(context.operation) && grant.exactAction !== context.operation) return { allowed: false, reason: "EXACT_ACTION_APPROVAL_REQUIRED" };
    if ((s.origins.length > 0 && (!context.origin || !s.origins.includes(context.origin))) || (context.origin !== undefined && !s.origins.includes(context.origin))) return { allowed: false, reason: "ORIGIN_NOT_APPROVED" };
    if ((context.data ?? []).some((d) => !s.data.includes(d))) return { allowed: false, reason: "DATA_NOT_APPROVED" };
    return { allowed: true, reason: "LIVE_GRANT_AND_ROLE_ALLOWED" };
  }

  /** The native helper authorization seam uses this verifier; protocol fields cannot create a handle. */
  nativeVerifier(handle: object | undefined, role?: LiveRoleCeiling): (operation: string, appId: string, processId: number, processStartTime: number | string, task: AppPilotTaskIdentity, executable: string, provider: string, model: string, origin?: string) => Promise<boolean> {
    return async (operation, appId, processId, processStartTime, task, executable, provider, model, origin) => {
      if (!OPERATIONS.has(operation as AppPilotOperation)) return false;
      const op = operation as AppPilotOperation;
      const effect = op === "capture" || op === "observe" ? "capture" : "native-action";
      const check = await this.authorize(handle, { task, effect, operation: op, appId, executable, processId, processStartTime, provider, model, origin });
      if (!check.allowed || !role) return check.allowed;
      try { return await role({ contractVersion: APP_PILOT_ROLE_CEILING_VERSION, effect, operation: op, task }); } catch { return false; }
    };
  }
}
const HANDLE_GRANTS = new WeakMap<object, { authority: AppPilotConsentAuthority; id: string }>();
const OPERATIONS = new Set<AppPilotOperation>(["observe", "capture", "focus", "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord", "setText", "invoke", "toggle", "select", "expand", "collapse", "setValue", "wait", "close", "detach", "navigate", "submit", "delete", "download", "shell", "configuration"]);

function validCapturePolicy(value: unknown): value is HumanCapturePolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>, b = p.bounds;
  if (Object.keys(p).sort().join(",") !== "bounds,coverage,regions,windowHandle" || p.coverage !== "human-defined-app-regions" || typeof p.windowHandle !== "string" || !/^[1-9][0-9]{0,19}$/.test(p.windowHandle) || !b || typeof b !== "object" || Array.isArray(b) || !Array.isArray(p.regions) || p.regions.length < 1 || p.regions.length > 64) return false;
  const bounds = b as Record<string, unknown>;
  if (Object.keys(bounds).sort().join(",") !== "dpiX,dpiY,height,width,x,y" || ![bounds.x,bounds.y,bounds.width,bounds.height,bounds.dpiX,bounds.dpiY].every(Number.isSafeInteger) || (bounds.width as number) <= 0 || (bounds.height as number) <= 0 || (bounds.dpiX as number) < 48 || (bounds.dpiX as number) > 960 || (bounds.dpiY as number) < 48 || (bounds.dpiY as number) > 960) return false;
  return p.regions.every((r) => { if (!r || typeof r !== "object" || Array.isArray(r)) return false; const q = r as Record<string, unknown>; return Object.keys(q).sort().join(",") === "height,width,x,y" && [q.x,q.y,q.width,q.height].every(Number.isSafeInteger) && (q.width as number) > 0 && (q.height as number) > 0 && (q.x as number) >= (bounds.x as number) && (q.y as number) >= (bounds.y as number) && (q.x as number) + (q.width as number) <= (bounds.x as number) + (bounds.width as number) && (q.y as number) + (q.height as number) <= (bounds.y as number) + (bounds.height as number); });
}
function freezeCapturePolicy(policy: HumanCapturePolicy): HumanCapturePolicy { return Object.freeze({ windowHandle: policy.windowHandle, bounds: Object.freeze({ ...policy.bounds }), regions: Object.freeze(policy.regions.map(r => Object.freeze({ ...r }))), coverage: "human-defined-app-regions" }); }
function validPackageScope(s: Pick<ConsentScope, "identityKind" | "identityDigestKind" | "packageFullName" | "packageFamily" | "applicationUserModelId" | "packagePublisher" | "packageIdentityDigest">): boolean {
  const hasPackage = [s.packageFullName, s.packageFamily, s.applicationUserModelId, s.packagePublisher, s.packageIdentityDigest].some((value) => value !== undefined);
  if (s.identityKind === undefined) return !hasPackage && s.identityDigestKind === undefined;
  if (s.identityKind === "win32") return !hasPackage && (s.identityDigestKind === undefined || s.identityDigestKind === "win32-sha256");
  if (s.identityKind !== "packaged" || s.identityDigestKind !== "package-v1") return false;
  return typeof s.packageFullName === "string" && /^[A-Za-z0-9._~-]{1,256}$/u.test(s.packageFullName)
    && typeof s.packageFamily === "string" && /^[A-Za-z0-9._-]{3,128}$/u.test(s.packageFamily)
    && typeof s.applicationUserModelId === "string" && /^[A-Za-z0-9._!-]{1,256}$/u.test(s.applicationUserModelId)
    && typeof s.packagePublisher === "string" && /^[^\u0000-\u001f\u007f]{1,512}$/u.test(s.packagePublisher)
    && typeof s.packageIdentityDigest === "string" && /^[a-f0-9]{64}$/u.test(s.packageIdentityDigest);
}

function normalize(request: ConsentRequest): ConsentScope | undefined {
  const s = request;
  if (!s || (s.exactAction !== undefined && (!validText(s.exactAction, 256) || !Array.isArray(s.operations) || !s.operations.includes(s.exactAction as AppPilotOperation))) || !s.task || ![s.task.rootId, s.task.taskId, s.task.attemptId, s.task.sessionId, s.task.environmentId].every((x) => validText(x, 128)) || !validText(s.appId, 128) || !validText(s.executable, 1024) || !/^[A-Za-z]:[\\/]/.test(s.executable) || !validPackageScope(s) || !Number.isSafeInteger(s.processId) || s.processId <= 0 || !validLifetime(s.processStartTime) || s.environmentId !== s.task.environmentId || !validText(s.provider, 128) || !validText(s.model, 128) || !Array.isArray(s.data) || !s.data.length || s.data.some((x) => !validText(x, 128)) || (s.operations.includes("capture") && !validCapturePolicy(s.capturePolicy)) || !Array.isArray(s.origins) || !safeOrigins(s.origins) || !Array.isArray(s.operations) || !s.operations.length || s.operations.some((x) => !OPERATIONS.has(x)) || !Number.isInteger(s.lifetimeMs ?? 15 * 60_000) || (s.lifetimeMs ?? 15 * 60_000) < 1000 || (s.lifetimeMs ?? 15 * 60_000) > 60 * 60_000) return undefined;
  if (s.operations.includes("shell") || s.operations.includes("configuration") || isSupervisorApp(s.appId, s.executable)) return undefined;
  let foregroundTakeover: ForegroundTakeoverScope | undefined;
  if (s.foregroundTakeover !== undefined) {
    foregroundTakeover = validateForegroundTakeoverScope(s.foregroundTakeover);
    if (!foregroundTakeover) return undefined;
    if (foregroundTakeover.appId !== s.appId || foregroundTakeover.processId !== s.processId || foregroundTakeover.processStartTime !== lifetimeKey(s.processStartTime)) return undefined;
    if (foregroundTakeover.operations.some((operation) => !s.operations.includes(operation as AppPilotOperation))) return undefined;
    if (s.capturePolicy && foregroundTakeover.windowHandle !== "0" && foregroundTakeover.windowHandle !== s.capturePolicy.windowHandle) return undefined;
  }
  return Object.freeze({ task: Object.freeze({ ...s.task }), appId: s.appId, executable: s.executable, ...(s.identityKind === undefined ? {} : { identityKind: s.identityKind }), ...(s.identityDigestKind === undefined ? {} : { identityDigestKind: s.identityDigestKind }), ...(s.packageFullName === undefined ? {} : { packageFullName: s.packageFullName }), ...(s.packageFamily === undefined ? {} : { packageFamily: s.packageFamily }), ...(s.applicationUserModelId === undefined ? {} : { applicationUserModelId: s.applicationUserModelId }), ...(s.packagePublisher === undefined ? {} : { packagePublisher: s.packagePublisher }), ...(s.packageIdentityDigest === undefined ? {} : { packageIdentityDigest: s.packageIdentityDigest }), processId: s.processId, processStartTime: lifetimeKey(s.processStartTime), environmentId: s.environmentId, data: Object.freeze([...new Set(s.data)]), ...(s.capturePolicy ? { capturePolicy: freezeCapturePolicy(s.capturePolicy) } : {}), origins: Object.freeze([...new Set(s.origins)]), operations: Object.freeze([...new Set(s.operations)]), provider: s.provider, model: s.model, lifetimeMs: s.lifetimeMs ?? 15 * 60_000, ...(foregroundTakeover ? { foregroundTakeover } : {}) });
}
function isSupervisorApp(appId: string, executable: string): boolean {
  const id = appId.toLowerCase().replaceAll("_", "-");
  const file = executable.toLowerCase().split(/[\\/]/u).at(-1) ?? "";
  return id.includes("pi-desktop") || id === "pi" || id.includes("supervisor") || ["pi.exe", "pi-desktop.exe", "pi-desktop"].includes(file);
}

/** Delegation can derive a narrower request, but does not copy/inherit the parent's handle. */
export function narrowConsentRequest(parent: ConsentRequest, child: ConsentRequest): ConsentRequest | undefined {
  const parentScope = normalize(parent);
  const childScope = normalize(child);
  if (!parentScope || !childScope || childScope.task.rootId !== parentScope.task.rootId || childScope.environmentId !== parentScope.environmentId || childScope.appId !== parentScope.appId || childScope.executable.toLowerCase() !== parentScope.executable.toLowerCase() || childScope.identityKind !== parentScope.identityKind || childScope.packageIdentityDigest !== parentScope.packageIdentityDigest || childScope.provider !== parentScope.provider || childScope.model !== parentScope.model || childScope.processId !== parentScope.processId || lifetimeKey(childScope.processStartTime) !== lifetimeKey(parentScope.processStartTime) || childScope.lifetimeMs > parentScope.lifetimeMs || childScope.operations.some((op) => !parentScope.operations.includes(op)) || childScope.data.some((item) => !parentScope.data.includes(item)) || childScope.origins.some((origin) => !parentScope.origins.includes(origin))) return undefined;
  return { ...child, task: { ...child.task }, operations: [...childScope.operations], data: [...childScope.data], origins: [...childScope.origins] };
}

/**
 * Narrows a parent scope for a child session.
 *
 * Reuses `narrowConsentRequest`'s exact subset predicates for every field the
 * human authorized: the same app/executable/process lifetime, a lifetime no
 * longer than the parent's, and `operations`/`data`/`origins` subsets. Unlike
 * `narrowConsentRequest`, it permits the two changes a Build child legitimately
 * makes, each of which the caller must record:
 *
 *   - the disclosure destination (parent model -> child builder model), and
 *   - the child task identity (`rootId`/`attemptId`/`sessionId`); `environmentId`
 *     may differ because it identifies the Pi task cwd, not the target app.
 *
 * The `appId`/`executable`/`processId`/`processStartTime` fields are never
 * rebased, and a wider operation/data/origin set is refused.
 */
export function narrowChildConsentRequest(
  parent: ConsentRequest,
  child: ConsentRequest,
  options: Readonly<{
    allowDestinationChange?: boolean;
    allowIdentityRebase?: boolean;
  }> = {},
): ConsentRequest | undefined {
  const parentScope = normalize(parent);
  const childScope = normalize(child);
  if (!parentScope || !childScope) return undefined;
  if (childScope.appId !== parentScope.appId) return undefined;
  if (childScope.executable.toLowerCase() !== parentScope.executable.toLowerCase()) return undefined;
  if (childScope.processId !== parentScope.processId) return undefined;
  if (lifetimeKey(childScope.processStartTime) !== lifetimeKey(parentScope.processStartTime)) return undefined;
  if (childScope.lifetimeMs > parentScope.lifetimeMs) return undefined;
  if (childScope.operations.some((op) => !parentScope.operations.includes(op))) return undefined;
  if (childScope.data.some((item) => !parentScope.data.includes(item))) return undefined;
  if (childScope.origins.some((origin) => !parentScope.origins.includes(origin))) return undefined;
  // A child may never invent a privacy map; it must reuse the human-approved one.
  if (JSON.stringify(childScope.capturePolicy ?? null) !== JSON.stringify(parentScope.capturePolicy ?? null)) return undefined;
  if (
    options.allowDestinationChange !== true &&
    (childScope.provider !== parentScope.provider || childScope.model !== parentScope.model)
  ) {
    return undefined;
  }
  if (options.allowIdentityRebase !== true) {
    if (!sameTask(childScope.task, parentScope.task)) return undefined;
    if (childScope.environmentId !== parentScope.environmentId) return undefined;
  }
  return {
    ...child,
    task: { ...childScope.task },
    operations: [...childScope.operations],
    data: [...childScope.data],
    origins: [...childScope.origins],
  };
}

function foregroundLeaseMatchesScope(lease: ForegroundTakeoverScope, scope: ConsentScope): boolean {
  if (lease.appId !== scope.appId || lease.processId !== scope.processId || lease.processStartTime !== lifetimeKey(scope.processStartTime)) return false;
  if (scope.capturePolicy && lease.windowHandle !== "0" && lease.windowHandle !== scope.capturePolicy.windowHandle) return false;
  return lease.operations.every((operation) => scope.operations.includes(operation as AppPilotOperation));
}

/** Derive the default task-scoped foreground lease from already-approved foreground operations. */
function withDerivedForegroundLease(scope: ConsentScope, now: number): ConsentScope {
  if (scope.foregroundTakeover) return scope;
  const operations = foregroundOperationsIn(scope.operations);
  if (operations.length === 0) return scope;
  const lease = createForegroundTakeoverScope({
    appId: scope.appId,
    processId: scope.processId,
    processStartTime: scope.processStartTime,
    windowHandle: scope.capturePolicy?.windowHandle ?? "0",
    operations,
    approvedAt: now,
    expiresAt: now + Math.min(scope.lifetimeMs, FOREGROUND_TAKEOVER_MAX_DURATION_MS),
  });
  return lease ? Object.freeze({ ...scope, foregroundTakeover: lease }) : scope;
}

function promptFor(scope: ConsentScope, exactAction?: string): ConsentPrompt {
  const task = scope.task;
  return Object.freeze({ title: "AppPilot human authorization", scope, ...(exactAction ? { exactAction } : {}), message: ["Confirm only if you are the actual human supervisor. The simulated User persona, model, and app content cannot grant permission.", `Task/session/environment: ${task.taskId} / ${task.sessionId} / ${scope.environmentId}`, `App/executable/process lifetime: ${scope.appId} / ${scope.executable} / ${scope.processId}:${scope.processStartTime}`, `Data: ${scope.data.join(", ")}`, ...(scope.capturePolicy ? [`Human-defined privacy policy: exact HWND ${scope.capturePolicy.windowHandle}; physical screen-pixel regions ${scope.capturePolicy.regions.map(r => `(${r.x},${r.y},${r.width},${r.height})`).join(", ")}; basis is the approved target bounds/DPI ${JSON.stringify(scope.capturePolicy.bounds)}. These exact app-specific regions plus automatic helper password/protected rectangles are masked. Human asserts these regions cover the app-specific sensitive areas; the helper only inspects UIA and cannot detect every non-HWND overlay/custom canvas. If this stated coverage is insufficient, cancel; capture is blocked without this policy.`,] : ["Capture privacy policy missing; capture remains blocked." ]), `Origins: ${scope.origins.join(", ") || "none"}`, `Actions: ${scope.operations.join(", ")}`,
    ...(scope.foregroundTakeover ? [`Foreground takeover disclosure:\n${foregroundTakeoverMessage({ appId: scope.appId, windowHandle: scope.foregroundTakeover.windowHandle, operations: scope.foregroundTakeover.operations, maxActions: scope.foregroundTakeover.maxActions, approvedAt: scope.foregroundTakeover.approvedAt, expiresAt: scope.foregroundTakeover.expiresAt })}`] : []), `Disclosure destination: ${scope.provider} / ${scope.model}`, `Lifetime: ${Math.ceil(scope.lifetimeMs / 60000)} minute(s). Privacy terms ${APP_PILOT_EVIDENCE_TERMS}: required UIA-observed password/protected rectangles are masked before AppPilot storage, provenance, and provider delivery; remaining visible pixels are intentionally disclosed for the approved app/data scope. Automatic secret discovery is incomplete and cannot guarantee finding every sensitive value; authorize only content you permit the named provider/model to receive. Missing, stale, incomplete, or unverifiable required masking blocks capture. This selective-pixel disclosure is a new terms version and requires this fresh confirmation. AppPilot evidence files/manifests are private run-local temporary files, capped at ${Math.round(DEFAULT_EVIDENCE_POLICY.maxBytes / 1024 / 1024)} MiB and ${Math.ceil(DEFAULT_EVIDENCE_POLICY.retentionMs / 86400000)} days (whichever comes first), and are best-effort cleaned on revoke/stop/expiry/disposal; no secure-erasure guarantee. Separately, standalone SDK session JSONL/tool results, host transcript/display spills, exports/backups, and remote provider copies may have independent retention and are not deleted by AppPilot cleanup. Revocation blocks future disclosure; evidence deletion never retracts previous provider disclosure.`, `Limits: app scope is not permission for shell, supervisor configuration/permission surfaces, unknown modals, or actions outside this exact scope. ${exactAction ? `Exact action requiring approval: ${exactAction}` : "Unknown/high-impact actions require separate exact-action approval."}`].join("\n") });
}

export function createAppPilotRoleCeiling(callback: LiveRoleCeiling): LiveRoleCeiling {
  if (typeof callback !== "function") throw new TypeError("live role ceiling callback required");
  return (request) => {
    if (request.contractVersion !== APP_PILOT_ROLE_CEILING_VERSION || !["status", "safe-control", "capture", "native-action"].includes(request.effect)) return false;
    if (request.operation && (!OPERATIONS.has(request.operation) || request.operation === "shell" || request.operation === "configuration")) return false;
    return callback(request);
  };
}

/**
 * The single post-binding launch confirmation: the full grant prompt plus the exact launch
 * entry/image identity. The old pre-create launch text is intentionally not used.
 */
export function launchGrantPrompt(scope: ConsentScope, launch: Readonly<{ entryId: string; identityKind?: "win32" | "packaged"; executable: string; fileDigest?: string; packageFamily?: string; applicationUserModelId?: string; packageIdentityDigest?: string; publisher: string; signer: string; catalogRevision: number; generation: number }>): ConsentPrompt {
  const base = promptFor(scope);
  return Object.freeze({
    ...base,
    message: [
      base.message,
      "",
      `Launch catalog: ${launch.entryId} (catalog revision ${launch.catalogRevision}, generation ${launch.generation})`,
      `Launch executable: ${launch.executable}`,
      ...(launch.identityKind === "packaged"
        ? [`Launch package: ${launch.packageFamily ?? "unknown"} / ${launch.applicationUserModelId ?? "unknown"}`, `Launch package digest: ${launch.packageIdentityDigest ?? "unverified"}`]
        : [`Launch SHA-256: ${launch.fileDigest ?? "unverified"}`]),
      `Launch publisher/signer: ${launch.publisher || "digest-only"} / ${launch.signer || "digest-only"}`,
      "The model supplied no path, arguments, digest or signer. Cancel to stop only the exact process this attempt created.",
    ].join("\n"),
  });
}
