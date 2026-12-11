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
  executableDigest: string;
}>;

export type AppPilotConnectedVision = Readonly<{
  endpoint: string;
  provider: string;
  model: string;
}>;

export type AppPilotConnectedTarget = Readonly<{
  appId: string;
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
  if (input.apps.some((app) => !app || typeof app.id !== "string" || !app.id || typeof app.displayName !== "string" || !app.displayName || typeof app.executableDigest !== "string" || !/^[a-f0-9]{64}$/u.test(app.executableDigest))) throw new TypeError("invalid enabled app");
  if (typeof input.provider !== "string" || !input.provider || typeof input.model !== "string" || !input.model) throw new TypeError("active provider/model required");
  const id = randomBytes(16).toString("hex");
  const session: AppPilotConnectedSession = Object.freeze({
    version: APP_PILOT_CONNECTED_SESSION_VERSION,
    id,
    agentDir: input.agentDir,
    piSessionId: input.piSessionId,
    catalogRevision: input.catalogRevision,
    apps: Object.freeze(input.apps.map((app) => Object.freeze({ id: app.id, displayName: app.displayName, executableDigest: app.executableDigest }))),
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
  const app = session.apps.find((candidate) => candidate.id === appId);
  if (!app) return undefined;
  if (executableDigest !== undefined && app.executableDigest !== executableDigest) return undefined;
  return app;
}

/** Stable non-secret binding id for approval records and diagnostics. */
export function connectedAuthorityId(session: AppPilotConnectedSession, app: AppPilotConnectedApp, target: AppPilotConnectedTarget, actionCount: number): string {
  return `connected:${createHash("sha256").update(JSON.stringify([session.id, session.catalogRevision, app.id, app.executableDigest, target.processId, target.processStartTime, target.windowHandle, session.provider, session.model, actionCount])).digest("hex")}`;
}

export function connectedSummary(session: AppPilotConnectedSession): Readonly<Record<string, unknown>> {
  return Object.freeze({
    state: session.state,
    apps: session.apps.map((app) => ({ id: app.id, displayName: app.displayName })),
    catalogRevision: session.catalogRevision,
    provider: session.provider,
    model: session.model,
    vision: session.vision ? { available: true, provider: session.vision.provider, model: session.vision.model, endpoint: session.vision.endpoint } : { available: false },
    target: session.target ? { appId: session.target.appId } : null,
    shield: session.shield,
    actionCount: session.actionCount,
    createdAt: session.createdAt,
  });
}

export type AppPilotCommand =
  | { kind: "connect" }
  | { kind: "disconnect" }
  | { kind: "status" }
  | { kind: "stop" }
  | { kind: "apps-list" }
  | { kind: "apps-add" }
  | { kind: "apps-remove"; id: string }
  | { kind: "apps-undo" }
  | { kind: "journal-status" }
  | { kind: "journal-acknowledge"; rest: string }
  | { kind: "authorize"; json: string }
  | { kind: "attach"; pid: number }
  | { kind: "evidence" }
  | { kind: "help" };

/** Parse the bounded command surface. Unknown/legacy JSON is never interpreted as a new command. */
export function parseAppPilotCommand(raw: unknown): AppPilotCommand {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text || text === "status") return text === "status" ? { kind: "status" } : { kind: "help" };
  if (text === "connect") return { kind: "connect" };
  if (text === "disconnect") return { kind: "disconnect" };
  if (text === "stop" || text === "revoke") return { kind: "stop" };
  if (text === "apps" || text === "apps list") return { kind: "apps-list" };
  if (text === "apps add") return { kind: "apps-add" };
  if (text === "apps undo") return { kind: "apps-undo" };
  if (text.startsWith("apps remove ")) {
    const id = text.slice("apps remove ".length).trim();
    return id ? { kind: "apps-remove", id } : { kind: "help" };
  }
  if (text === "journal" || text === "journal status") return { kind: "journal-status" };
  if (text.startsWith("journal acknowledge ")) return { kind: "journal-acknowledge", rest: text.slice("journal acknowledge ".length).trim() };
  if (text.startsWith("authorize ")) return { kind: "authorize", json: text.slice("authorize ".length) };
  if (text.startsWith("attach ")) {
    const pid = Number(text.slice("attach ".length).trim());
    return Number.isSafeInteger(pid) && pid > 0 ? { kind: "attach", pid } : { kind: "help" };
  }
  if (text === "evidence") return { kind: "evidence" };
  return { kind: "help" };
}

export const APP_PILOT_COMMAND_USAGE = "Usage: /app-pilot connect|disconnect|status|stop|apps [list|add|remove <id|name>|undo]|evidence. Advanced: authorize <scope JSON>, attach <pid>, journal [status|acknowledge ...].";
