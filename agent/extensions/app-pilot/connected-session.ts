/**
 * In-memory connected-session state for /app-pilot connect.
 *
 * The token is an opaque object held only by the extension's command handler; it is never
 * serialized, accepted from a tool argument, or written to settings. The session records the
 * exact agent dir, Pi session, catalog revision, enabled app digests, provider/model, derived
 * vision broker and connect-time settings undo information.
 */
import { createHash, randomBytes } from "node:crypto";

export const APP_PILOT_CONNECTED_SESSION_VERSION = 1 as const;
export const APP_PILOT_CONNECTED_MAX_ACTIONS = 1000 as const;

export type AppPilotConnectedApp = Readonly<{
  id: string;
  displayName: string;
  identityKind?: "win32" | "packaged";
  executableDigest?: string;
  packageFullName?: string;
  packageFamily?: string;
  applicationUserModelId?: string;
  packagePublisher?: string;
  packageIdentityDigest?: string;
}>;

export type AppPilotConnectedVision = Readonly<{
  endpoint: string;
  provider: string;
  model: string;
}>;

export type AppPilotConnectedTarget = Readonly<{
  appId: string;
  identityKind?: "win32" | "packaged";
  processId: number;
  processStartTime: string;
  windowHandle: string;
}>;

export type AppPilotConnectedState = "connected" | "suspended" | "disconnecting" | "disconnected";

export type AppPilotConnectedSession = Readonly<{
  version: typeof APP_PILOT_CONNECTED_SESSION_VERSION;
  id: string;
  agentDir: string;
  piSessionId: string;
  catalogRevision: number;
  apps: readonly AppPilotConnectedApp[];
  provider: string;
  model: string;
  vision?: AppPilotConnectedVision;
  state: AppPilotConnectedState;
  actionCount: number;
  target?: AppPilotConnectedTarget;
  shield: "idle" | "armed" | "lost";
  undoManifestPath?: string;
  writtenSettingsDigest?: string;
  createdAt: number;
}>;

/** Opaque capability. Only the command handler can mint it; tests may inspect but not serialize. */
export type AppPilotSessionToken = Readonly<{ readonly __appPilotSessionToken: unique symbol }>;

const TOKENS = new WeakMap<object, AppPilotConnectedSession>();
const SESSIONS = new WeakMap<object, { value: AppPilotConnectedSession }>();
const HEX64 = /^[a-f0-9]{64}$/u;
const PACKAGE_FULL_NAME = /^[A-Za-z0-9._~-]{1,256}$/u;
const PACKAGE_FAMILY = /^[A-Za-z0-9._-]{3,128}$/u;
const AUMID = /^[A-Za-z0-9._!-]{1,256}$/u;

function validConnectedApp(app: AppPilotConnectedApp): boolean {
  if (typeof app.id !== "string" || !app.id || typeof app.displayName !== "string" || !app.displayName) return false;
  const kind = app.identityKind ?? (app.packageIdentityDigest ? "packaged" : "win32");
  const packageFields = [app.packageFullName, app.packageFamily, app.applicationUserModelId, app.packagePublisher, app.packageIdentityDigest];
  if (kind === "win32") return typeof app.executableDigest === "string" && HEX64.test(app.executableDigest) && packageFields.every((field) => field === undefined);
  if (kind !== "packaged" || app.executableDigest !== undefined) return false;
  return (app.packageFullName === undefined || (typeof app.packageFullName === "string" && PACKAGE_FULL_NAME.test(app.packageFullName)))
    && typeof app.packageFamily === "string" && PACKAGE_FAMILY.test(app.packageFamily)
    && typeof app.applicationUserModelId === "string" && AUMID.test(app.applicationUserModelId)
    && typeof app.packagePublisher === "string" && app.packagePublisher.length > 0 && app.packagePublisher.length <= 512
    && typeof app.packageIdentityDigest === "string" && HEX64.test(app.packageIdentityDigest);
}

export type MintConnectedSessionInput = Readonly<{
  agentDir: string;
  piSessionId: string;
  catalogRevision: number;
  apps: readonly AppPilotConnectedApp[];
  provider: string;
  model: string;
  vision?: AppPilotConnectedVision;
  undoManifestPath?: string;
  writtenSettingsDigest?: string;
  now?: number;
}>;

export function mintConnectedSession(input: MintConnectedSessionInput): Readonly<{ token: AppPilotSessionToken; session: AppPilotConnectedSession }> {
  if (!input || typeof input !== "object") throw new TypeError("session input required");
  if (typeof input.agentDir !== "string" || !input.agentDir || typeof input.piSessionId !== "string" || !input.piSessionId || input.piSessionId.length > 128) throw new TypeError("invalid session identity");
  if (!Number.isSafeInteger(input.catalogRevision) || input.catalogRevision < 1) throw new TypeError("invalid catalog revision");
  if (!Array.isArray(input.apps) || input.apps.length < 1 || input.apps.length > 64) throw new TypeError("enabled apps required");
  if (input.apps.some((app) => !app || !validConnectedApp(app))) throw new TypeError("invalid enabled app");
  if (typeof input.provider !== "string" || !input.provider || typeof input.model !== "string" || !input.model) throw new TypeError("active provider/model required");
  const id = randomBytes(16).toString("hex");
  const session: AppPilotConnectedSession = Object.freeze({
    version: APP_PILOT_CONNECTED_SESSION_VERSION,
    id,
    agentDir: input.agentDir,
    piSessionId: input.piSessionId,
    catalogRevision: input.catalogRevision,
    apps: Object.freeze(input.apps.map((app) => Object.freeze({ id: app.id, displayName: app.displayName, identityKind: app.identityKind ?? (app.packageIdentityDigest ? "packaged" : "win32"), ...(app.executableDigest ? { executableDigest: app.executableDigest } : {}), ...(app.packageFullName ? { packageFullName: app.packageFullName } : {}), ...(app.packageFamily ? { packageFamily: app.packageFamily } : {}), ...(app.applicationUserModelId ? { applicationUserModelId: app.applicationUserModelId } : {}), ...(app.packagePublisher ? { packagePublisher: app.packagePublisher } : {}), ...(app.packageIdentityDigest ? { packageIdentityDigest: app.packageIdentityDigest } : {}) }))),
    provider: input.provider,
    model: input.model,
    ...(input.vision ? { vision: Object.freeze({ ...input.vision }) } : {}),
    state: "connected" as const,
    actionCount: 0,
    shield: "idle" as const,
    ...(input.undoManifestPath ? { undoManifestPath: input.undoManifestPath } : {}),
    ...(input.writtenSettingsDigest ? { writtenSettingsDigest: input.writtenSettingsDigest } : {}),
    createdAt: input.now ?? Date.now(),
  });
  const token = Object.freeze(Object.create(null)) as AppPilotSessionToken;
  TOKENS.set(token, session);
  SESSIONS.set(token, { value: session });
  return Object.freeze({ token, session });
}

export function connectedSession(token: unknown): AppPilotConnectedSession | undefined {
  if (!token || typeof token !== "object") return undefined;
  return TOKENS.get(token as object);
}

export function updateConnectedSession(token: unknown, patch: Partial<Pick<AppPilotConnectedSession, "state" | "actionCount" | "target" | "shield" | "vision" | "undoManifestPath" | "writtenSettingsDigest">>): AppPilotConnectedSession | undefined {
  const entry = token && typeof token === "object" ? SESSIONS.get(token as object) : undefined;
  if (!entry) return undefined;
  if (patch.state !== undefined && !["connected", "suspended", "disconnecting", "disconnected"].includes(patch.state)) throw new TypeError("invalid session state");
  if (patch.shield !== undefined && !["idle", "armed", "lost"].includes(patch.shield)) throw new TypeError("invalid shield state");
  if (patch.actionCount !== undefined && (!Number.isSafeInteger(patch.actionCount) || patch.actionCount < 0 || patch.actionCount > APP_PILOT_CONNECTED_MAX_ACTIONS)) throw new TypeError("invalid action count");
  const value: AppPilotConnectedSession = Object.freeze({ ...entry.value, ...patch });
  entry.value = value;
  TOKENS.set(token as object, value);
  return value;
}

export type ConnectedSessionCheck = Readonly<{
  agentDir: string;
  piSessionId: string;
  catalogRevision: number;
  provider: string;
  model: string;
}>;

export function checkConnectedSession(token: unknown, check: ConnectedSessionCheck): { ok: true; session: AppPilotConnectedSession } | { ok: false; code: string } {
  const session = connectedSession(token);
  if (!session) return { ok: false, code: "NOT_CONNECTED" };
  if (session.state !== "connected" && session.state !== "suspended") return { ok: false, code: "SESSION_NOT_CONNECTED" };
  if (session.agentDir !== check.agentDir) return { ok: false, code: "SESSION_AGENT_DIR_CHANGED" };
  if (session.piSessionId !== check.piSessionId) return { ok: false, code: "SESSION_CHANGED" };
  if (session.catalogRevision !== check.catalogRevision) return { ok: false, code: "CATALOG_CHANGED" };
  if (session.provider !== check.provider || session.model !== check.model) return { ok: false, code: "MODEL_CHANGED" };
  return { ok: true, session };
}

export function connectedApp(session: AppPilotConnectedSession, appId: string, executableDigest?: string): AppPilotConnectedApp | undefined {
  const match = connectedAppMatch(session, appId, executableDigest);
  return match.ok ? match.app : undefined;
}

export type ConnectedAppIdentity = Readonly<{
  identityKind?: "win32" | "packaged";
  executableDigest?: string;
  packageFullName?: string;
  packageFamily?: string;
  applicationUserModelId?: string;
  packageIdentityDigest?: string;
}>;
export type ConnectedAppMatch = Readonly<{ ok: true; app: AppPilotConnectedApp }> | Readonly<{ ok: false; code: "APP_NOT_ENABLED" | "APP_IDENTITY_MISMATCH" | "APP_PACKAGED_UNSUPPORTED" | "APP_IDENTITY_AMBIGUOUS"; message: string }>;

/** Match an app id plus its host-observed identity without leaking a path or accepting a sibling. */
export function connectedAppMatch(session: AppPilotConnectedSession, appId: string, identity?: string | ConnectedAppIdentity): ConnectedAppMatch {
  const wanted = typeof identity === "string" ? { executableDigest: identity } : identity;
  const kind = wanted === undefined ? undefined : wanted.identityKind ?? (wanted.packageIdentityDigest || wanted.packageFamily || wanted.applicationUserModelId ? "packaged" : "win32");
  if (wanted !== undefined && kind === "packaged" && (!wanted.packageFamily || !wanted.applicationUserModelId)) return Object.freeze({ ok: false as const, code: "APP_PACKAGED_UNSUPPORTED" as const, message: "the packaged app identity could not be verified" });
  const matchesIdentity = (app: AppPilotConnectedApp): boolean => {
    if (wanted === undefined) return true;
    const appKind = app.identityKind ?? (app.packageIdentityDigest ? "packaged" : "win32");
    if (kind !== appKind) return false;
    if (kind === "packaged") return app.packageFamily === wanted.packageFamily && app.applicationUserModelId === wanted.applicationUserModelId && (wanted.packageIdentityDigest === undefined || app.packageIdentityDigest === wanted.packageIdentityDigest);
    return wanted.executableDigest === undefined || app.executableDigest === wanted.executableDigest;
  };
  if (wanted !== undefined) {
    const byId = session.apps.filter((candidate) => candidate.id === appId);
    // A host-derived packaged id may be the AUMID while the catalog keeps a friendly id.
    const hostDerived = kind === "packaged" && appId === wanted.applicationUserModelId;
    if (byId.length === 0 && !hostDerived) return Object.freeze({ ok: false as const, code: "APP_NOT_ENABLED" as const, message: "the selected app is not in the connected allowlist" });
    const exact = session.apps.filter(matchesIdentity);
    if (exact.length === 1) return Object.freeze({ ok: true as const, app: exact[0]! });
    if (exact.length > 1) return Object.freeze({ ok: false as const, code: "APP_IDENTITY_AMBIGUOUS" as const, message: "more than one enabled app matches this identity" });
    if (byId.length > 0) return Object.freeze({ ok: false as const, code: "APP_IDENTITY_MISMATCH" as const, message: "the app id matches but its packaged/classic identity does not" });
    return Object.freeze({ ok: false as const, code: "APP_NOT_ENABLED" as const, message: "the selected app is not in the connected allowlist" });
  }
  const byId = session.apps.filter((candidate) => candidate.id === appId);
  if (byId.length === 1) return Object.freeze({ ok: true as const, app: byId[0]! });
  if (byId.length > 1) return Object.freeze({ ok: false as const, code: "APP_IDENTITY_AMBIGUOUS" as const, message: "more than one enabled app has this id" });
  return Object.freeze({ ok: false as const, code: "APP_NOT_ENABLED" as const, message: "the selected app is not in the connected allowlist" });
}

/** Stable non-secret binding id for approval records and diagnostics. */
export function connectedAuthorityId(session: AppPilotConnectedSession, app: AppPilotConnectedApp, target: AppPilotConnectedTarget, actionCount: number): string {
  return `connected:${createHash("sha256").update(JSON.stringify([session.id, session.catalogRevision, app.id, app.packageIdentityDigest ?? app.executableDigest, target.processId, target.processStartTime, target.windowHandle, session.provider, session.model, actionCount])).digest("hex")}`;
}

export function connectedSummary(session: AppPilotConnectedSession): Readonly<Record<string, unknown>> {
  return Object.freeze({
    state: session.state,
    apps: session.apps.map((app) => ({ id: app.id, displayName: app.displayName, identityKind: app.identityKind ?? (app.packageIdentityDigest ? "packaged" : "win32") })),
    catalogRevision: session.catalogRevision,
    provider: session.provider,
    model: session.model,
    vision: session.vision ? { available: true, provider: session.vision.provider, model: session.vision.model, endpoint: session.vision.endpoint } : { available: false },
    target: session.target ? { appId: session.target.appId, ...(session.target.identityKind ? { identityKind: session.target.identityKind } : {}) } : null,
    shield: session.shield,
    actionCount: session.actionCount,
    createdAt: session.createdAt,
  });
}

/** Remaining hard action budget for a connected session; never an authority extension. */
export function connectedActionBudget(session: AppPilotConnectedSession): Readonly<{ allowed: boolean; remaining: number }> {
  const remaining = Math.max(0, APP_PILOT_CONNECTED_MAX_ACTIONS - session.actionCount);
  return Object.freeze({ allowed: remaining > 0, remaining });
}

export type AppPilotCommand =
  | { kind: "connect" }
  | { kind: "disconnect"; recoverOrphan?: boolean }
  | { kind: "status" }
  | { kind: "stop" }
  | { kind: "apps-list" }
  | { kind: "apps-add" }
  | { kind: "apps-remove"; id: string }
  | { kind: "apps-repair"; id?: string }
  | { kind: "apps-undo" }
  | { kind: "journal-status" }
  | { kind: "journal-acknowledge"; rest: string }
  | { kind: "journal-abandon"; target?: string }
  | { kind: "journal-recover"; target?: string }
  | { kind: "authorize"; json: string }
  | { kind: "authorize-hint" }
  | { kind: "attach"; pid: number }
  | { kind: "attach-hint" }
  | { kind: "evidence" }
  | { kind: "diagnostics"; which: "last" }
  | { kind: "route-qualify"; path: string }
  | { kind: "help" };

/** Parse the bounded command surface. Unknown/legacy JSON is never interpreted as a new command. */
export function parseAppPilotCommand(raw: unknown): AppPilotCommand {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text || text === "status") return text === "status" ? { kind: "status" } : { kind: "help" };
  if (text === "connect") return { kind: "connect" };
  if (text === "disconnect") return { kind: "disconnect" };
  if (text === "disconnect --recover-orphan") return { kind: "disconnect", recoverOrphan: true };
  if (text === "stop" || text === "revoke") return { kind: "stop" };
  if (text === "apps" || text === "apps list") return { kind: "apps-list" };
  if (text === "apps add") return { kind: "apps-add" };
  if (text === "apps repair") return { kind: "apps-repair" };
  if (text.startsWith("apps repair ")) {
    const id = text.slice("apps repair ".length).trim();
    return id ? { kind: "apps-repair", id } : { kind: "apps-repair" };
  }
  if (text === "apps undo") return { kind: "apps-undo" };
  if (text.startsWith("apps remove ")) {
    const id = text.slice("apps remove ".length).trim();
    return id ? { kind: "apps-remove", id } : { kind: "help" };
  }
  if (text === "journal" || text === "journal status") return { kind: "journal-status" };
  if (text === "journal abandon") return { kind: "journal-abandon" };
  if (text.startsWith("journal abandon ")) {
    const target = text.slice("journal abandon ".length).trim();
    return target ? { kind: "journal-abandon", target } : { kind: "journal-abandon" };
  }
  if (text === "journal recover") return { kind: "journal-recover" };
  if (text.startsWith("journal recover ")) {
    const target = text.slice("journal recover ".length).trim();
    return target ? { kind: "journal-recover", target } : { kind: "journal-recover" };
  }
  if (text.startsWith("journal acknowledge ")) return { kind: "journal-acknowledge", rest: text.slice("journal acknowledge ".length).trim() };
  if (text === "authorize") return { kind: "authorize-hint" };
  if (text.startsWith("authorize ")) return { kind: "authorize", json: text.slice("authorize ".length) };
  if (text === "attach") return { kind: "attach-hint" };
  if (text.startsWith("attach ")) {
    const pid = Number(text.slice("attach ".length).trim());
    return Number.isSafeInteger(pid) && pid > 0 ? { kind: "attach", pid } : { kind: "help" };
  }
  if (text === "evidence") return { kind: "evidence" };
  if (text === "diagnostics" || text === "diagnostics last") return { kind: "diagnostics", which: "last" };
  if (text === "route qualify") return { kind: "route-qualify", path: "" };
  if (text.startsWith("route qualify ")) {
    const sourcePath = text.slice("route qualify ".length).trim();
    return { kind: "route-qualify", path: sourcePath };
  }
  return { kind: "help" };
}

export const APP_PILOT_COMMAND_USAGE = "Usage: /app-pilot status|stop|evidence|diagnostics last (zero-setup local use needs no command). Optional legacy connected session: connect|disconnect [--recover-orphan]; advanced/legacy: apps [list|add|remove <id|name>|repair [id]|undo]|route qualify <path-to-manifest.json>|authorize <scope JSON>|attach <pid>|journal [status|recover [run/attempt]|abandon [latest|run/attempt]|acknowledge <run> <attempt> <recordDigest> ACKNOWLEDGE UNKNOWN <run>/<attempt>]. Zero-setup normal use requires no manifest, worker setup or environment flag.";
