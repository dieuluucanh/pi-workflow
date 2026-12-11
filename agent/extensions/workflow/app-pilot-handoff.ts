/**
 * Workflow Extension — the AppPilot parent→child handoff.
 *
 * The host seams are owned by AppPilot and mirrored structurally here; this
 * module never imports AppPilot. On this base the only approver is the human UI.
 * The `approve` port exists so a future Director policy approver can replace the
 * human dialog without changing AppPilot's side — but AppPilot v2 still refuses a
 * `host-policy` envelope, and accepts `connected-session` only through the
 * versioned host seam with a connected parent scope.
 *
 * Flow (called from the Orchestrator create callback):
 *   1. read the parent's live scope (the human-approved target);
 *   2. confirm the handoff with the human (exact app/PID, the destination change,
 *      the child workspace/environment change, the expiry, the release warning);
 *   3. release the parent scope and await the helper drain;
 *   4. after the child exists, publish a one-use child grant for its session;
 *   5. unpublish on dispose.
 */

export const HOST_APP_PILOT_LIVE_SCOPE_KEY = Symbol.for(
  "@dieulc/pi/app-pilot-live-scope/v2",
);
export const HOST_APP_PILOT_CHILD_GRANT_KEY = Symbol.for(
  "@dieulc/pi/app-pilot-child-grant/v2",
);
export const WORKFLOW_APPPILOT_HANDOFF_VERSION = 2 as const;
/** A child grant never outlives this window, even if the parent grant is longer. */
export const APP_PILOT_CHILD_GRANT_MAX_TTL_MS = 30 * 60_000;

/** The human-approved parent task identity (identity is not the opaque handle). */
export interface AppPilotScopeTask {
  readonly rootId: string;
  readonly taskId: string;
  readonly attemptId: string;
  readonly sessionId: string;
  readonly environmentId: string;
}

/** Structural mirror of AppPilot's published live scope. */
export interface AppPilotHostScope {
  readonly task: AppPilotScopeTask;
  readonly environmentId: string;
  readonly appId: string;
  readonly executable: string;
  readonly identityKind?: "win32" | "packaged";
  readonly identityDigestKind?: "win32-sha256" | "package-v1";
  readonly packageFullName?: string;
  readonly packageFamily?: string;
  readonly applicationUserModelId?: string;
  readonly packagePublisher?: string;
  readonly packageIdentityDigest?: string;
  readonly processId: number;
  readonly processStartTime: string;
  readonly data: readonly string[];
  readonly origins: readonly string[];
  readonly operations: readonly string[];
  readonly capturePolicy?: Readonly<{
    windowHandle: string;
    bounds: Readonly<{ x: number; y: number; width: number; height: number; dpiX: number; dpiY: number }>;
    regions: readonly Readonly<{ x: number; y: number; width: number; height: number }>[];
    coverage: "human-defined-app-regions";
  }>;
  readonly provider: string;
  readonly model: string;
  /** True only for the in-process connected-session lane. */
  readonly connected?: boolean;
  /** The broker destination shown at /connect, when capture was authorized. */
  readonly vision?: Readonly<{ provider: string; model: string; endpoint: string }>;
}

export interface AppPilotLiveScopeRead {
  readonly scope: AppPilotHostScope;
  readonly expiresAt: number;
  readonly release: () => Promise<void>;
}

export interface AppPilotDestinationChange {
  readonly from: Readonly<{ provider: string; model: string }>;
  readonly to: Readonly<{ provider: string; model: string }>;
}

export interface AppPilotChildApproval {
  readonly authority: "human" | "host-policy" | "connected-session";
  /** Required for connected-session; absent/1 for legacy human records. */
  readonly version?: 1;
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
  readonly consume: () => boolean;
}

export interface AppPilotChildGrantRegistry {
  readonly version: typeof WORKFLOW_APPPILOT_HANDOFF_VERSION;
  entries: AppPilotChildGrantEntry[];
}

export interface AppPilotLiveScopeRegistry {
  readonly version: typeof WORKFLOW_APPPILOT_HANDOFF_VERSION;
  entries: Array<{
    readonly sessionId: () => string | undefined;
    readonly scope: () => AppPilotHostScope | undefined;
    readonly expiresAt: () => number;
    readonly release: () => Promise<void>;
  }>;
}

/** Anything that can carry the versioned registry symbols (tests use a scratch object). */
export interface AppPilotHandoffHost {
  [key: symbol]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validText(value: unknown, max = 1024): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

function hostOf(target?: AppPilotHandoffHost): AppPilotHandoffHost {
  // SAFETY: `globalThis` is the process-global object AppPilot publishes the same
  // symbol keys on; every value read back is validated before use.
  return target ?? (globalThis as unknown as AppPilotHandoffHost);
}

function isLiveRegistry(value: unknown): value is AppPilotLiveScopeRegistry {
  return (
    isRecord(value) &&
    value.version === WORKFLOW_APPPILOT_HANDOFF_VERSION &&
    Array.isArray(value.entries)
  );
}

function isChildRegistry(value: unknown): value is AppPilotChildGrantRegistry {
  return (
    isRecord(value) &&
    value.version === WORKFLOW_APPPILOT_HANDOFF_VERSION &&
    Array.isArray(value.entries)
  );
}

/** Validates the published scope shape (mirrors AppPilot's own check). */
export function isAppPilotHostScope(value: unknown): value is AppPilotHostScope {
  if (!isRecord(value)) return false;
  if (!isRecord(value.task)) return false;
  if (
    ![value.task.rootId, value.task.taskId, value.task.attemptId, value.task.sessionId, value.task.environmentId].every(
      (item) => validText(item, 128),
    )
  ) {
    return false;
  }
  if (value.environmentId !== value.task.environmentId) return false;
  if (!validText(value.appId, 128) || !validText(value.executable) || !/^[A-Za-z]:[\\/]/.test(value.executable)) return false;
  if (value.identityKind !== undefined && value.identityKind !== "win32" && value.identityKind !== "packaged") return false;
  const packageFields = [value.packageFullName, value.packageFamily, value.applicationUserModelId, value.packagePublisher, value.packageIdentityDigest];
  if (value.identityKind === "packaged") {
    if (value.identityDigestKind !== "package-v1" || !validText(value.packageFullName, 256) || !/^[A-Za-z0-9._~-]{1,256}$/u.test(value.packageFullName)) return false;
    if (!validText(value.packageFamily, 128) || !/^[A-Za-z0-9._-]{3,128}$/u.test(value.packageFamily)) return false;
    if (!validText(value.applicationUserModelId, 256) || !/^[A-Za-z0-9._!-]{1,256}$/u.test(value.applicationUserModelId)) return false;
    if (!validText(value.packagePublisher, 512)) return false;
    if (typeof value.packageIdentityDigest !== "string" || !/^[a-f0-9]{64}$/u.test(value.packageIdentityDigest)) return false;
  } else if (packageFields.some((field) => field !== undefined) || value.identityDigestKind === "package-v1") return false;
  else if (value.identityDigestKind !== undefined && value.identityDigestKind !== "win32-sha256") return false;
  if (!Number.isSafeInteger(value.processId) || (value.processId as number) <= 0) return false;
  if (typeof value.processStartTime !== "string" || !/^(0|[1-9][0-9]{0,19})$/u.test(value.processStartTime)) return false;
  if (!validText(value.provider, 128) || !validText(value.model, 128)) return false;
  if (!Array.isArray(value.data) || value.data.length === 0 || value.data.some((item) => !validText(item, 128))) return false;
  if (!Array.isArray(value.origins) || value.origins.some((item) => !validText(item))) return false;
  if (!Array.isArray(value.operations) || value.operations.length === 0 || value.operations.some((item) => !validText(item, 64))) return false;
  if (value.connected !== undefined && typeof value.connected !== "boolean") return false;
  if (value.vision !== undefined) {
    if (!isRecord(value.vision) || !validText(value.vision.provider, 128) || !validText(value.vision.model, 128) || typeof value.vision.endpoint !== "string" || !/^https:\/\//u.test(value.vision.endpoint) || value.vision.endpoint.length > 2048) return false;
  }
  if (value.capturePolicy !== undefined && !isRecord(value.capturePolicy)) return false;
  return true;
}

/**
 * Reads the single live scope for a session, or undefined when absent, expired,
 * malformed or ambiguous. AppPilot denies when `entries` for a session is not
 * exactly one, so this mirror does the same.
 */
export function readParentAppPilotScope(
  parentSessionId: string,
  target?: AppPilotHandoffHost,
  now: number = Date.now(),
): AppPilotLiveScopeRead | undefined {
  if (!validText(parentSessionId, 128)) return undefined;
  const registry = hostOf(target)[HOST_APP_PILOT_LIVE_SCOPE_KEY];
  if (!isLiveRegistry(registry)) return undefined;
  const matches = registry.entries.filter((entry) => {
    try {
      return entry.sessionId() === parentSessionId;
    } catch {
      return false;
    }
  });
  if (matches.length !== 1) return undefined;
  const entry = matches[0]!;
  let scope: AppPilotHostScope | undefined;
  try {
    scope = entry.scope();
  } catch {
    return undefined;
  }
  if (!scope || !isAppPilotHostScope(scope)) return undefined;
  let expiresAt: number;
  try {
    expiresAt = entry.expiresAt();
  } catch {
    return undefined;
  }
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return undefined;
  return Object.freeze({
    scope,
    expiresAt,
    release: () => entry.release(),
  });
}

export interface ChildHandoffRequest {
  readonly appId: string;
  readonly executable: string;
  readonly processId: number;
  readonly rowRef: string;
  readonly from: Readonly<{ provider: string; model: string }>;
  readonly to: Readonly<{ provider: string; model: string }>;
  readonly childCwd?: string;
  readonly expiresAt: number;
  readonly visionCapable: boolean;
}

export interface SubmitConfirmUI {
  confirm(title: string, message: string, options?: unknown): Promise<boolean>;
}

export interface ConfirmChildHandoffInput {
  readonly ui?: SubmitConfirmUI;
  readonly approve?: (request: ChildHandoffRequest) => Promise<boolean>;
  readonly parentScope: AppPilotHostScope;
  readonly rowRef: string;
  readonly childModel: Readonly<{ provider: string; id: string }>;
  readonly childCwd?: string;
  readonly expiresAt: number;
  readonly visionCapable?: boolean;
  readonly target?: AppPilotHandoffHost;
  readonly now?: () => number;
}

function handoffRequest(input: ConfirmChildHandoffInput): ChildHandoffRequest {
  return Object.freeze({
    appId: input.parentScope.appId,
    executable: input.parentScope.executable,
    processId: input.parentScope.processId,
    rowRef: input.rowRef,
    from: Object.freeze({ provider: input.parentScope.provider, model: input.parentScope.model }),
    to: Object.freeze({ provider: input.childModel.provider, model: input.childModel.id }),
    ...(input.childCwd === undefined ? {} : { childCwd: input.childCwd }),
    expiresAt: input.expiresAt,
    visionCapable: input.visionCapable !== false,
  });
}

function handoffMessage(request: ChildHandoffRequest): string {
  const minutes = Math.max(1, Math.ceil((request.expiresAt - Date.now()) / 60_000));
  return [
    `Hand the AppPilot target to Build child row ${request.rowRef}?`,
    `Target: ${request.appId} (${request.executable}, PID ${request.processId}).`,
    `Disclosure destination changes: ${request.from.provider}/${request.from.model} → ${request.to.provider}/${request.to.model}.`,
    ...(request.visionCapable ? [] : [`Visibility: capture/describe remains unavailable for this child.`]),
    ...(request.childCwd ? [`Child workspace/environment: ${request.childCwd}.`] : []),
    ...(request.visionCapable
      ? []
      : ["The child builder model does not advertise image input; capture will stay blocked until a vision-capable builder model is used."]),
    `The parent AppPilot target will be released (helper stopped and drained) before the child starts.`,
    `The child grant is one-use, bound to its session/model, and expires in ~${minutes} minute(s).`,
    "The child cannot widen the app, executable, PID, privacy map, operations, data or origins.",
  ].join("\n");
}

/**
 * Confirms the handoff. `approve` is the extension port (a future Director policy
 * approver); otherwise the human UI is asked. No UI and no approver → false.
 */
export async function confirmChildHandoff(
  input: ConfirmChildHandoffInput,
): Promise<boolean> {
  if (!isAppPilotHostScope(input.parentScope)) return false;
  if (!validText(input.rowRef, 128)) return false;
  if (!validText(input.childModel?.provider, 128) || !validText(input.childModel?.id, 128)) return false;
  if (!Number.isFinite(input.expiresAt) || input.expiresAt <= (input.now ?? Date.now)()) return false;
  // A UIA-only connected session with the same destination is already covered by
  // the single /connect disclosure, so no second prompt is needed. If capture was
  // authorized (vision is present) or the child model differs, keep the prompt.
  if (input.parentScope.connected === true && input.parentScope.vision === undefined && input.childModel.provider === input.parentScope.provider && input.childModel.id === input.parentScope.model) return true;
  const request = handoffRequest(input);
  if (typeof input.approve === "function") {
    try {
      return (await input.approve(request)) === true;
    } catch {
      return false;
    }
  }
  if (!input.ui || typeof input.ui.confirm !== "function") return false;
  try {
    return (await input.ui.confirm("AppPilot handoff", handoffMessage(request))) === true;
  } catch {
    return false;
  }
}

export interface BuildHumanApprovalInput {
  readonly authorityId: string;
  readonly reason: string;
  readonly destinationChange: AppPilotDestinationChange;
  readonly expiresAt: number;
  readonly now?: () => number;
}

/** Builds the one approval envelope this base mints: human authority. */
export function buildHumanApproval(
  input: BuildHumanApprovalInput,
): AppPilotChildApproval {
  if (!validText(input.authorityId, 128)) throw new TypeError("an approval authority id is required");
  if (!validText(input.reason, 512)) throw new TypeError("an approval reason is required");
  const now = (input.now ?? Date.now)();
  if (!Number.isFinite(input.expiresAt) || input.expiresAt <= now) {
    throw new TypeError("a future approval expiry is required");
  }
  return Object.freeze({
    authority: "human",
    authorityId: input.authorityId,
    issuedAt: now,
    expiresAt: input.expiresAt,
    reason: input.reason,
    destinationChange: Object.freeze({
      from: Object.freeze({ ...input.destinationChange.from }),
      to: Object.freeze({ ...input.destinationChange.to }),
    }),
  });
}

/** Builds the connected-session child approval used only behind a connected parent scope. */
export function buildConnectedApproval(
  input: BuildHumanApprovalInput,
): AppPilotChildApproval {
  if (!validText(input.authorityId, 128)) throw new TypeError("an approval authority id is required");
  if (!validText(input.reason, 512)) throw new TypeError("an approval reason is required");
  const now = (input.now ?? Date.now)();
  if (!Number.isFinite(input.expiresAt) || input.expiresAt <= now) throw new TypeError("a future approval expiry is required");
  return Object.freeze({
    authority: "connected-session" as const,
    version: 1 as const,
    authorityId: input.authorityId,
    issuedAt: now,
    expiresAt: input.expiresAt,
    reason: input.reason,
    destinationChange: Object.freeze({
      from: Object.freeze({ ...input.destinationChange.from }),
      to: Object.freeze({ ...input.destinationChange.to }),
    }),
  });
}

export interface PublishChildGrantInput {
  readonly childSessionId: string;
  readonly parentSessionId: string;
  readonly parentScope: AppPilotHostScope;
  readonly destination: Readonly<{ provider: string; model: string }>;
  readonly expiresAt: number;
  readonly approval: AppPilotChildApproval;
  readonly target?: AppPilotHandoffHost;
  readonly now?: () => number;
}

/**
 * Publishes one one-use child grant. A same-session entry is replaced first. The
 * TTL is capped at 30 minutes and never beyond the parent grant expiry.
 */
export function publishChildGrant(input: PublishChildGrantInput): () => void {
  const childSessionId = typeof input.childSessionId === "string" ? input.childSessionId.trim() : "";
  if (!childSessionId) throw new TypeError("a child session id is required");
  if (!validText(input.parentSessionId, 128)) throw new TypeError("a parent session id is required");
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
  if (!input.approval || (input.approval.authority !== "human" && input.approval.authority !== "host-policy" && input.approval.authority !== "connected-session")) {
    throw new TypeError("a human, host-policy, or connected-session approval envelope is required");
  }
  if (input.approval.authority === "connected-session" && input.parentScope.connected !== true) {
    throw new TypeError("a connected-session child approval requires a connected parent scope");
  }

  const host = hostOf(input.target);
  const existing = host[HOST_APP_PILOT_CHILD_GRANT_KEY];
  let registry: AppPilotChildGrantRegistry;
  if (existing === undefined) {
    registry = { version: WORKFLOW_APPPILOT_HANDOFF_VERSION, entries: [] };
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
    parentScope: input.parentScope,
    destination: Object.freeze({ ...input.destination }),
    expiresAt: input.expiresAt,
    approval: input.approval,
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
    if (registry.entries.length === 0 && host[HOST_APP_PILOT_CHILD_GRANT_KEY] === registry) {
      delete host[HOST_APP_PILOT_CHILD_GRANT_KEY];
    }
  };
}

export type ReleaseRefusal = Readonly<{ ok: true }> | Readonly<{ ok: false; error: string }>;

/** Releases the parent scope and awaits its helper drain. Never throws. */
export async function releaseParentScope(
  parent: AppPilotLiveScopeRead,
): Promise<ReleaseRefusal> {
  try {
    await parent.release();
    return Object.freeze({ ok: true as const });
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : "unknown release failure";
    return Object.freeze({ ok: false as const, error: message });
  }
}

/** Idempotent removal of a child grant for one session. */
export function unpublishChildGrant(
  childSessionId: string,
  target?: AppPilotHandoffHost,
): void {
  const host = hostOf(target);
  const registry = host[HOST_APP_PILOT_CHILD_GRANT_KEY];
  if (!isChildRegistry(registry)) return;
  for (let index = registry.entries.length - 1; index >= 0; index -= 1) {
    let owner: string | undefined;
    try {
      owner = registry.entries[index]!.sessionId();
    } catch {
      owner = undefined;
    }
    if (owner === childSessionId) registry.entries.splice(index, 1);
  }
  if (registry.entries.length === 0 && host[HOST_APP_PILOT_CHILD_GRANT_KEY] === registry) {
    delete host[HOST_APP_PILOT_CHILD_GRANT_KEY];
  }
}

/**
 * The full prepare step the Orchestrator create callback runs before creating a
 * child: read the parent scope, confirm with the human (or the approver port),
 * then release and drain the parent helper. Pure of child creation so it can be
 * tested with fakes.
 */
export type ChildHandoffPreparation =
  | { readonly status: "none" }
  | { readonly status: "declined" }
  | { readonly status: "released"; readonly parent: AppPilotLiveScopeRead }
  | { readonly status: "refused"; readonly error: string };

export interface PrepareChildHandoffInput {
  readonly parentSessionId?: string;
  readonly rowRef: string;
  readonly childModel: Readonly<{ provider: string; id: string }>;
  readonly childCwd?: string;
  readonly ui?: SubmitConfirmUI;
  readonly approve?: (request: ChildHandoffRequest) => Promise<boolean>;
  readonly visionCapable?: boolean;
  readonly target?: AppPilotHandoffHost;
  readonly now?: () => number;
}

export async function prepareChildHandoff(
  input: PrepareChildHandoffInput,
): Promise<ChildHandoffPreparation> {
  if (!input.parentSessionId) return { status: "none" };
  const parent = readParentAppPilotScope(
    input.parentSessionId,
    input.target,
    (input.now ?? Date.now)(),
  );
  if (!parent) return { status: "none" };
  const approved = await confirmChildHandoff({
    ...(input.ui === undefined ? {} : { ui: input.ui }),
    ...(input.approve === undefined ? {} : { approve: input.approve }),
    parentScope: parent.scope,
    rowRef: input.rowRef,
    childModel: input.childModel,
    ...(input.childCwd === undefined ? {} : { childCwd: input.childCwd }),
    expiresAt: parent.expiresAt,
    ...(input.visionCapable === undefined ? {} : { visionCapable: input.visionCapable }),
    ...(input.target === undefined ? {} : { target: input.target }),
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  if (!approved) return { status: "declined" };
  const released = await releaseParentScope(parent);
  if (!released.ok) return { status: "refused", error: released.error };
  return { status: "released", parent };
}
