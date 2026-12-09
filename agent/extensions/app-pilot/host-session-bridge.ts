/**
 * AppPilot host session bridge — the two process-global seams between AppPilot
 * and the Workflow host. Both are versioned, structural, and optional: AppPilot
 * keeps working standalone when neither registry exists.
 *
 *   1. LIVE SCOPE (AppPilot publishes, Workflow reads)
 *      Symbol.for("@dieulc/pi/app-pilot-live-scope/v1")
 *      One entry per live session, carrying the human-approved target scope and
 *      the destination AppPilot's own authorize prompt showed. The opaque grant
 *      handle is never published. `release()` is async and awaits the native
 *      helper drain, so a handoff can prove the desktop lease is actually free.
 *
 *   2. CHILD GRANT (Workflow publishes, AppPilot child reads)
 *      Symbol.for("@dieulc/pi/app-pilot-child-grant/v1")
 *      One-use, keyed by the CHILD session id. It carries the human-approved
 *      parent scope and the child destination; the child re-derives its own task
 *      identity and narrows the parent scope with `narrowChildConsentRequest`
 *      before minting. No second human dialog is needed because the human
 *      confirmed the handoff; the approval envelope records that authority and
 *      the destination change.
 *
 * AppPilot v1 accepts only `authority: "human"`. A `host-policy` approval is
 * refused with `HOST_POLICY_APPROVAL_UNSUPPORTED`, so a future Director cannot
 * silently widen authority without an explicit version/config gate.
 */

import type {
  ConsentScope,
  HumanCapturePolicy,
} from "./consent.ts";

export const HOST_APP_PILOT_LIVE_SCOPE_KEY = Symbol.for(
  "@dieulc/pi/app-pilot-live-scope/v1",
);
export const HOST_APP_PILOT_CHILD_GRANT_KEY = Symbol.for(
  "@dieulc/pi/app-pilot-child-grant/v1",
);
export const HOST_APP_PILOT_BRIDGE_VERSION = 1 as const;
/** A child grant never outlives this window, even if the parent grant is longer. */
export const APP_PILOT_CHILD_GRANT_MAX_TTL_MS = 30 * 60_000;

/** The human-approved fields a host may publish/consume. Never the grant handle. */
export interface AppPilotHostScope {
  /** The human-approved parent task identity. Identity is not the opaque handle. */
  readonly task: Readonly<{
    rootId: string;
    taskId: string;
    attemptId: string;
    sessionId: string;
    environmentId: string;
  }>;
  readonly environmentId: string;
  readonly appId: string;
  readonly executable: string;
  readonly processId: number;
  readonly processStartTime: string;
  readonly data: readonly string[];
  readonly origins: readonly string[];
  readonly operations: readonly string[];
  readonly capturePolicy?: HumanCapturePolicy;
  readonly provider: string;
  readonly model: string;
}

export interface AppPilotLiveScopeEntry {
  readonly sessionId: () => string | undefined;
  readonly scope: () => AppPilotHostScope | undefined;
  readonly expiresAt: () => number;
  /** Stop the helper and await the drain. Rejects when the lease is not free. */
  readonly release: () => Promise<void>;
}

export interface AppPilotLiveScopeRegistry {
  readonly version: typeof HOST_APP_PILOT_BRIDGE_VERSION;
  entries: AppPilotLiveScopeEntry[];
}

export type AppPilotApprovalAuthority = "human" | "host-policy";

export interface AppPilotDestinationChange {
  readonly from: Readonly<{ provider: string; model: string }>;
  readonly to: Readonly<{ provider: string; model: string }>;
}

export interface AppPilotChildApproval {
  readonly authority: AppPilotApprovalAuthority;
  readonly authorityId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly reason: string;
  readonly destinationChange: AppPilotDestinationChange;
}

export interface AppPilotChildGrantEntry {
  readonly sessionId: () => string | undefined;
  readonly parentSessionId: string;
  readonly parentScope: AppPilotHostScope;
  readonly destination: Readonly<{ provider: string; model: string }>;
  readonly expiresAt: number;
  readonly approval: AppPilotChildApproval;
  /** One-use: true only for the first caller. */
  readonly consume: () => boolean;
}

export interface AppPilotChildGrantRegistry {
  readonly version: typeof HOST_APP_PILOT_BRIDGE_VERSION;
  entries: AppPilotChildGrantEntry[];
}

/** Anything that can carry the versioned registry symbols (tests use a scratch object). */
export interface AppPilotBridgeHost {
  [key: symbol]: unknown;
}

export type AppPilotChildGrantRead =
  | { readonly ok: true; readonly entry: AppPilotChildGrantEntry }
  | { readonly ok: false; readonly code: string; readonly message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hostOf(target?: AppPilotBridgeHost): AppPilotBridgeHost {
  // SAFETY: `globalThis` is the process-global object the other extension reads
  // the same symbol keys from; it always carries symbol-indexed properties. All
  // values read back are validated (`isLiveRegistry`/`isChildRegistry`) first.
  return target ?? (globalThis as unknown as AppPilotBridgeHost);
}

function validText(value: unknown, max = 1024): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

/** Validates the exact published scope shape. */
export function isAppPilotHostScope(value: unknown): value is AppPilotHostScope {
  if (!isRecord(value)) return false;
  if (!isRecord(value.task)) return false;
  if (![value.task.rootId, value.task.taskId, value.task.attemptId, value.task.sessionId, value.task.environmentId].every((item) => validText(item, 128))) return false;
  if (value.environmentId !== value.task.environmentId) return false;
  if (!validText(value.appId, 128) || !validText(value.executable) || !/^[A-Za-z]:[\\/]/.test(value.executable)) return false;
  if (!Number.isSafeInteger(value.processId) || (value.processId as number) <= 0) return false;
  if (typeof value.processStartTime !== "string" || !/^(0|[1-9][0-9]{0,19})$/u.test(value.processStartTime)) return false;
  if (!validText(value.provider, 128) || !validText(value.model, 128)) return false;
  if (!Array.isArray(value.data) || value.data.length === 0 || value.data.some((item) => !validText(item, 128))) return false;
  if (!Array.isArray(value.origins) || value.origins.some((item) => !validText(item))) return false;
  if (!Array.isArray(value.operations) || value.operations.length === 0 || value.operations.some((item) => !validText(item, 64))) return false;
  if (value.capturePolicy !== undefined) {
    if (!isRecord(value.capturePolicy)) return false;
    const policy = value.capturePolicy;
    if (!validText(policy.windowHandle, 32) || policy.coverage !== "human-defined-app-regions") return false;
    if (!isRecord(policy.bounds) || !Array.isArray(policy.regions)) return false;
  }
  return true;
}

/** Freeze a scope so a caller cannot mutate what it published. */
export function freezeAppPilotHostScope(scope: AppPilotHostScope): AppPilotHostScope {
  return Object.freeze({
    task: Object.freeze({ ...scope.task }),
    environmentId: scope.environmentId,
    appId: scope.appId,
    executable: scope.executable,
    processId: scope.processId,
    processStartTime: scope.processStartTime,
    data: Object.freeze([...scope.data]),
    origins: Object.freeze([...scope.origins]),
    operations: Object.freeze([...scope.operations]),
    ...(scope.capturePolicy
      ? {
          capturePolicy: Object.freeze({
            windowHandle: scope.capturePolicy.windowHandle,
            bounds: Object.freeze({ ...scope.capturePolicy.bounds }),
            regions: Object.freeze(
              scope.capturePolicy.regions.map((region) => Object.freeze({ ...region })),
            ),
            coverage: "human-defined-app-regions" as const,
          }),
        }
      : {}),
    provider: scope.provider,
    model: scope.model,
  });
}

/** Build the publishable scope from an approved ConsentScope (drops task/lifetime). */
export function hostScopeFromConsent(scope: ConsentScope): AppPilotHostScope {
  return freezeAppPilotHostScope({
    task: { ...scope.task },
    environmentId: scope.environmentId,
    appId: scope.appId,
    executable: scope.executable,
    processId: scope.processId,
    processStartTime: String(scope.processStartTime),
    data: scope.data,
    origins: scope.origins,
    operations: scope.operations,
    ...(scope.capturePolicy ? { capturePolicy: scope.capturePolicy } : {}),
    provider: scope.provider,
    model: scope.model,
  });
}

export interface PublishHostLiveScopeInput {
  readonly sessionId: string;
  readonly scope: AppPilotHostScope;
  readonly expiresAt: number;
  readonly release: () => Promise<void>;
  readonly target?: AppPilotBridgeHost;
}

function isLiveRegistry(value: unknown): value is AppPilotLiveScopeRegistry {
  return (
    isRecord(value) &&
    value.version === HOST_APP_PILOT_BRIDGE_VERSION &&
    Array.isArray(value.entries)
  );
}

/**
 * Publishes exactly one live-scope entry for this session. A same-session entry
 * is replaced first (reload/rebind safe). A malformed/foreign registry is never
 * overwritten: the workflow then sees no scope and does not hand off.
 */
export function publishHostLiveScope(
  input: PublishHostLiveScopeInput,
): () => void {
  const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  if (!sessionId) throw new TypeError("a live session id is required");
  if (!isAppPilotHostScope(input.scope)) throw new TypeError("a valid AppPilot scope is required");
  if (!Number.isFinite(input.expiresAt)) throw new TypeError("a finite expiry is required");
  if (typeof input.release !== "function") throw new TypeError("an async release is required");

  const host = hostOf(input.target);
  const existing = host[HOST_APP_PILOT_LIVE_SCOPE_KEY];
  let registry: AppPilotLiveScopeRegistry;
  if (existing === undefined) {
    registry = { version: HOST_APP_PILOT_BRIDGE_VERSION, entries: [] };
    host[HOST_APP_PILOT_LIVE_SCOPE_KEY] = registry;
  } else if (isLiveRegistry(existing)) {
    registry = existing;
  } else {
    return () => undefined;
  }

  for (let index = registry.entries.length - 1; index >= 0; index -= 1) {
    let owner: string | undefined;
    try {
      owner = registry.entries[index]!.sessionId();
    } catch {
      owner = undefined;
    }
    if (owner === sessionId) registry.entries.splice(index, 1);
  }

  const scope = freezeAppPilotHostScope(input.scope);
  const entry: AppPilotLiveScopeEntry = Object.freeze({
    sessionId: () => sessionId,
    scope: () => scope,
    expiresAt: () => input.expiresAt,
    release: () => input.release(),
  });
  registry.entries.push(entry);

  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const index = registry.entries.indexOf(entry);
    if (index >= 0) registry.entries.splice(index, 1);
    if (
      registry.entries.length === 0 &&
      host[HOST_APP_PILOT_LIVE_SCOPE_KEY] === registry
    ) {
      delete host[HOST_APP_PILOT_LIVE_SCOPE_KEY];
    }
  };
}

export interface HostLiveScopeRead {
  readonly scope: AppPilotHostScope;
  readonly expiresAt: number;
  readonly release: () => Promise<void>;
}

/** Reads the single live scope for a session, or undefined when absent/expired. */
export function readHostLiveScope(
  sessionId: string,
  target?: AppPilotBridgeHost,
  now: number = Date.now(),
): HostLiveScopeRead | undefined {
  if (!validText(sessionId, 128)) return undefined;
  const registry = hostOf(target)[HOST_APP_PILOT_LIVE_SCOPE_KEY];
  if (!isLiveRegistry(registry)) return undefined;
  const matches = registry.entries.filter((entry) => {
    try {
      return entry.sessionId() === sessionId;
    } catch {
      return false;
    }
  });
  if (matches.length !== 1) return undefined;
  const entry = matches[0]!;
  const scope = entry.scope();
  const expiresAt = entry.expiresAt();
  if (!scope || !isAppPilotHostScope(scope)) return undefined;
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return undefined;
  return Object.freeze({ scope, expiresAt, release: () => entry.release() });
}

function isChildRegistry(value: unknown): value is AppPilotChildGrantRegistry {
  return (
    isRecord(value) &&
    value.version === HOST_APP_PILOT_BRIDGE_VERSION &&
    Array.isArray(value.entries)
  );
}

/** Validates one child grant entry and its approval envelope. */
export function validateChildGrantEntry(
  entry: unknown,
  now: number = Date.now(),
): { ok: true } | { ok: false; code: string; message: string } {
  if (!isRecord(entry)) return { ok: false, code: "CHILD_GRANT_MALFORMED", message: "child grant is not an object" };
  const expiresAt = entry.expiresAt;
  if (!Number.isFinite(expiresAt)) return { ok: false, code: "CHILD_GRANT_MALFORMED", message: "child grant expiry is invalid" };
  if ((expiresAt as number) <= now) return { ok: false, code: "CHILD_GRANT_EXPIRED", message: "child grant has expired" };
  if ((expiresAt as number) > now + APP_PILOT_CHILD_GRANT_MAX_TTL_MS) {
    return { ok: false, code: "CHILD_GRANT_TOO_LONG", message: "child grant exceeds the 30 minute cap" };
  }
  if (typeof entry.parentSessionId !== "string" || !validText(entry.parentSessionId, 128)) {
    return { ok: false, code: "CHILD_GRANT_MALFORMED", message: "parent session id is invalid" };
  }
  if (!isAppPilotHostScope(entry.parentScope)) {
    return { ok: false, code: "CHILD_GRANT_MALFORMED", message: "parent scope is invalid" };
  }
  const destination = entry.destination;
  if (!isRecord(destination) || !validText(destination.provider, 128) || !validText(destination.model, 128)) {
    return { ok: false, code: "CHILD_GRANT_MALFORMED", message: "child destination is invalid" };
  }
  const approval = entry.approval;
  if (!isRecord(approval)) return { ok: false, code: "APPROVAL_INVALID", message: "approval envelope is missing" };
  if (approval.authority === "host-policy") {
    return { ok: false, code: "HOST_POLICY_APPROVAL_UNSUPPORTED", message: "host-policy approvals are not enabled in AppPilot v1" };
  }
  if (approval.authority !== "human") return { ok: false, code: "APPROVAL_INVALID", message: "unknown approval authority" };
  if (!validText(approval.authorityId, 128) || !validText(approval.reason, 512)) {
    return { ok: false, code: "APPROVAL_INVALID", message: "approval identity/reason is invalid" };
  }
  if (!Number.isFinite(approval.issuedAt) || !Number.isFinite(approval.expiresAt) || (approval.expiresAt as number) <= now) {
    return { ok: false, code: "APPROVAL_EXPIRED", message: "approval envelope has expired" };
  }
  const change = approval.destinationChange;
  if (!isRecord(change) || !isRecord(change.from) || !isRecord(change.to)) {
    return { ok: false, code: "APPROVAL_INVALID", message: "destination change is missing" };
  }
  if (change.to.provider !== destination.provider || change.to.model !== destination.model) {
    return { ok: false, code: "DESTINATION_MISMATCH", message: "approval destination does not match the child grant" };
  }
  return { ok: true };
}

/** Reads the single, valid child grant for a session. */
export function readHostChildGrant(
  sessionId: string,
  target?: AppPilotBridgeHost,
  now: number = Date.now(),
): AppPilotChildGrantRead {
  if (!validText(sessionId, 128)) return { ok: false, code: "CHILD_GRANT_MALFORMED", message: "session id is invalid" };
  const registry = hostOf(target)[HOST_APP_PILOT_CHILD_GRANT_KEY];
  if (registry === undefined) return { ok: false, code: "CHILD_GRANT_ABSENT", message: "no host child grant was published" };
  if (!isChildRegistry(registry)) return { ok: false, code: "CHILD_GRANT_REGISTRY_MALFORMED", message: "child grant registry is malformed" };
  const matches = registry.entries.filter((entry) => {
    try {
      return entry.sessionId() === sessionId;
    } catch {
      return false;
    }
  });
  if (matches.length !== 1) {
    return { ok: false, code: "CHILD_GRANT_AMBIGUOUS", message: `expected exactly one child grant, found ${matches.length}` };
  }
  const entry = matches[0]!;
  const valid = validateChildGrantEntry(entry, now);
  if (!valid.ok) return { ok: false, code: valid.code, message: valid.message };
  return { ok: true, entry };
}

/** Consumes the entry once; false on a second call. */
export function consumeHostChildGrant(entry: AppPilotChildGrantEntry): boolean {
  try {
    return entry.consume() === true;
  } catch {
    return false;
  }
}

export interface PublishChildGrantInput {
  readonly childSessionId: string;
  readonly parentSessionId: string;
  readonly parentScope: AppPilotHostScope;
  readonly destination: Readonly<{ provider: string; model: string }>;
  readonly expiresAt: number;
  readonly approval: AppPilotChildApproval;
  readonly target?: AppPilotBridgeHost;
  readonly now?: () => number;
}

/**
 * Publishes one one-use child grant for the child session. A same-session entry
 * is replaced first. Returns an idempotent unpublish.
 */
export function publishChildGrant(input: PublishChildGrantInput): () => void {
  const childSessionId = typeof input.childSessionId === "string" ? input.childSessionId.trim() : "";
  if (!childSessionId) throw new TypeError("a child session id is required");
  if (!isAppPilotHostScope(input.parentScope)) throw new TypeError("a valid parent scope is required");
  if (!validText(input.destination?.provider, 128) || !validText(input.destination?.model, 128)) {
    throw new TypeError("a valid child destination is required");
  }
  const now = (input.now ?? Date.now)();
  if (!Number.isFinite(input.expiresAt) || input.expiresAt <= now) {
    throw new TypeError("a future child grant expiry is required");
  }
  if (input.expiresAt > now + APP_PILOT_CHILD_GRANT_MAX_TTL_MS) {
    throw new TypeError("child grant exceeds the 30 minute cap");
  }
  // The publisher validates SHAPE only. AppPilot v1 is the authority gate that
  // refuses `host-policy` (HOST_POLICY_APPROVAL_UNSUPPORTED); a future Director
  // port publishes that envelope and flips the gate explicitly, never silently.
  if (
    !input.approval ||
    (input.approval.authority !== "human" && input.approval.authority !== "host-policy")
  ) {
    throw new TypeError("a human or host-policy approval envelope is required");
  }

  const host = hostOf(input.target);
  const existing = host[HOST_APP_PILOT_CHILD_GRANT_KEY];
  let registry: AppPilotChildGrantRegistry;
  if (existing === undefined) {
    registry = { version: HOST_APP_PILOT_BRIDGE_VERSION, entries: [] };
    host[HOST_APP_PILOT_CHILD_GRANT_KEY] = registry;
  } else if (isChildRegistry(existing)) {
    registry = existing;
  } else {
    return () => undefined;
  }

  for (let index = registry.entries.length - 1; index >= 0; index -= 1) {
    let owner: string | undefined;
    try {
      owner = registry.entries[index]!.sessionId();
    } catch {
      owner = undefined;
    }
    if (owner === childSessionId) registry.entries.splice(index, 1);
  }

  let consumed = false;
  const entry: AppPilotChildGrantEntry = Object.freeze({
    sessionId: () => childSessionId,
    parentSessionId: input.parentSessionId,
    parentScope: freezeAppPilotHostScope(input.parentScope),
    destination: Object.freeze({ ...input.destination }),
    expiresAt: input.expiresAt,
    approval: Object.freeze({
      ...input.approval,
      destinationChange: Object.freeze({
        from: Object.freeze({ ...input.approval.destinationChange.from }),
        to: Object.freeze({ ...input.approval.destinationChange.to }),
      }),
    }),
    consume: () => {
      if (consumed) return false;
      consumed = true;
      return true;
    },
  });
  registry.entries.push(entry);

  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const index = registry.entries.indexOf(entry);
    if (index >= 0) registry.entries.splice(index, 1);
    if (
      registry.entries.length === 0 &&
      host[HOST_APP_PILOT_CHILD_GRANT_KEY] === registry
    ) {
      delete host[HOST_APP_PILOT_CHILD_GRANT_KEY];
    }
  };
}
