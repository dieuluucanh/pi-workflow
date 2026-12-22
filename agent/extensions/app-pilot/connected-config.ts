/**
 * Transactional connect-time settings write with a per-session undo manifest.
 *
 * Only `workflow.appPilot` is touched. The manifest holds the exact prior section (or absence),
 * the exact section this connect wrote, its digest and the session id. Restore is field-wise:
 * a value is restored only while it still equals what connect wrote, so a user edit (or a
 * catalog edit) is never clobbered and can no longer leave the connect-written beta section
 * stuck forever.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const APP_PILOT_CONNECT_UNDO_VERSION = 1 as const;
export const APP_PILOT_CONNECT_UNDO_MAX_MANIFESTS = 64;

export type ConnectedSettingsManifest = Readonly<{
  version: typeof APP_PILOT_CONNECT_UNDO_VERSION;
  sessionId: string;
  settingsPath: string;
  prior: unknown | null;
  written: unknown;
  writtenDigest: string;
  createdAt: number;
  /** Optional in v1; a manifest without both fields is treated as not-live. */
  ownerPid?: number;
  ownerStartUtcTicks?: string;
}>;

export type ConnectedSettingsOwner = Readonly<{ pid: number; startUtcTicks: string }>;

/** Injected process-start query; the platform-neutral config never inspects a process itself. */
export type ConnectedOwnerIdentity = Readonly<{
  startUtcTicks(pid: number): Promise<string | undefined>;
}>;

export type ConnectedManifestScan = Readonly<{
  valid: readonly Readonly<{ path: string; manifest: ConnectedSettingsManifest }>[];
  invalid: readonly string[];
}>;

export type ConnectedSettingsResult =
  | { ok: true; written: boolean; manifestPath: string; writtenDigest: string; prior: unknown | null }
  | { ok: false; code: string; message: string }
  | { ok: true; written: false; manifestPath?: undefined; writtenDigest?: undefined; prior?: undefined };

export type ConnectedRestoreOptions = Readonly<{
  /** The orphan/connect-scan path has no current session id; validate by owner + settings path. */
  allowOrphan?: boolean;
  /** Refuse a still-live owner; only `disconnect --recover-orphan` may override it. */
  requireDeadOwner?: boolean;
  ownerIdentity?: ConnectedOwnerIdentity;
  /** Refuse a manifest that targets a different settings file. */
  settingsPath?: string;
}>;

export type ConnectedRestoreResult =
  | { status: "restored" | "no-write"; restoredKeys?: readonly string[]; leftChanged?: readonly string[]; preserved?: readonly string[]; leftDropped?: readonly string[] }
  | { status: "changed"; code: "SETTINGS_CHANGED_DURING_SESSION"; restoredKeys?: readonly string[]; leftChanged?: readonly string[]; preserved?: readonly string[]; leftDropped?: readonly string[] }
  | { status: "missing"; code: "CONNECT_MANIFEST_MISSING" }
  | { status: "invalid"; code: string };

const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
const hex64 = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const ticks = (value: unknown): value is string => typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value);
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

export function connectedUndoManifestPath(agentDir: string, sessionId: string): string {
  if (!text(sessionId, 128) || !/^[A-Za-z0-9_-]+$/u.test(sessionId)) throw new TypeError("invalid connect session id");
  return path.join(path.resolve(agentDir), "runtime", "app-pilot", "connect-undo", `${sessionId}.json`);
}

async function readJson(file: string): Promise<{ exists: boolean; value?: unknown; error?: string }> {
  try {
    if (!existsSync(file)) return { exists: false };
    return { exists: true, value: JSON.parse(await readFile(file, "utf8")) };
  } catch { return { exists: true, error: "settings file is unreadable or invalid JSON" }; }
}

function sectionOf(root: unknown): unknown | undefined {
  if (!isRecord(root)) return undefined;
  const workflow = root.workflow;
  if (workflow === undefined) return undefined;
  if (!isRecord(workflow)) return undefined;
  return workflow.appPilot;
}

function withSection(root: unknown, section: unknown | null): Record<string, unknown> {
  const copy: Record<string, unknown> = isRecord(root) ? { ...root } : {};
  const workflow: Record<string, unknown> = isRecord(copy.workflow) ? { ...copy.workflow } : {};
  if (section === null) delete workflow.appPilot;
  else workflow.appPilot = section;
  if (Object.keys(workflow).length) copy.workflow = workflow;
  else delete copy.workflow;
  return copy;
}

function validManifest(value: unknown): value is ConnectedSettingsManifest {
  if (!isRecord(value)) return false;
  if (value.version !== APP_PILOT_CONNECT_UNDO_VERSION) return false;
  if (!text(value.sessionId, 128) || !/^[A-Za-z0-9_-]+$/u.test(value.sessionId)) return false;
  if (typeof value.settingsPath !== "string" || !path.isAbsolute(value.settingsPath)) return false;
  if (!hex64(value.writtenDigest) || !isRecord(value.written)) return false;
  if (value.prior !== null && !isRecord(value.prior)) return false;
  if (value.ownerPid !== undefined && (!Number.isSafeInteger(value.ownerPid) || (value.ownerPid as number) < 1)) return false;
  if (value.ownerStartUtcTicks !== undefined && !ticks(value.ownerStartUtcTicks)) return false;
  return Number.isFinite(value.createdAt);
}

/** Read at most 64 manifest files; malformed files are reported, never treated as a restore target. */
export async function listConnectedUndoManifests(agentDir: string): Promise<ConnectedManifestScan> {
  if (!path.isAbsolute(agentDir)) throw new TypeError("agentDir must be absolute");
  const directory = path.join(path.resolve(agentDir), "runtime", "app-pilot", "connect-undo");
  let names: string[];
  try { names = await readdir(directory); } catch { return Object.freeze({ valid: Object.freeze([]), invalid: Object.freeze([]) }); }
  const valid: { path: string; manifest: ConnectedSettingsManifest }[] = [];
  const invalid: string[] = [];
  for (const name of names.slice(0, APP_PILOT_CONNECT_UNDO_MAX_MANIFESTS).sort().reverse()) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(directory, name);
    const parsed = await readJson(file);
    if (parsed.error || !parsed.exists || !validManifest(parsed.value)) { invalid.push(file); continue; }
    valid.push(Object.freeze({ path: file, manifest: Object.freeze({ ...parsed.value }) }));
  }
  return Object.freeze({ valid: Object.freeze(valid), invalid: Object.freeze(invalid) });
}

async function manifestOwnerIsLive(manifest: ConnectedSettingsManifest, ownerIdentity?: ConnectedOwnerIdentity): Promise<boolean> {
  if (!ownerIdentity || !Number.isSafeInteger(manifest.ownerPid) || !ticks(manifest.ownerStartUtcTicks)) return false;
  const observed = await ownerIdentity.startUtcTicks(manifest.ownerPid!).catch(() => undefined);
  return ticks(observed) && observed === manifest.ownerStartUtcTicks;
}

const DEFAULT_SECTION = Object.freeze({
  version: 5,
  enabled: true,
  mode: "local",
  approval: "session",
  beta: { sessionMinutes: 15, sessionActions: 40 },
  maxActionsPerSession: 1000,
  evidenceRetentionDays: 7,
  evidenceMaxMiB: 500,
});

async function writeAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try { await rename(temp, file); }
  catch (error) { await rm(temp, { force: true }).catch(() => {}); throw error; }
}

/**
 * Write enabled beta configuration. The launch catalog already in the live section is preserved;
 * malformed roots/sections are refused before any write.
 */
export async function beginConnectedSettings(input: Readonly<{
  settingsPath: string;
  agentDir: string;
  sessionId: string;
  now?: number;
  owner?: ConnectedSettingsOwner;
  ownerIdentity?: ConnectedOwnerIdentity;
  allowOrphan?: boolean;
}>): Promise<ConnectedSettingsResult> {
  if (!input || typeof input !== "object") return { ok: false, code: "SETTINGS_INVALID", message: "settings input required" };
  if (!path.isAbsolute(input.settingsPath) || !path.isAbsolute(input.agentDir)) return { ok: false, code: "SETTINGS_PATH_INVALID", message: "absolute settings and agent paths are required" };
  const scan = await listConnectedUndoManifests(input.agentDir);
  for (const candidate of scan.valid) {
    if (path.resolve(candidate.manifest.settingsPath) !== path.resolve(input.settingsPath)) return { ok: false, code: "CONNECT_MANIFEST_FOREIGN", message: "another connect undo manifest targets a different settings file" };
    if (candidate.manifest.sessionId === input.sessionId) continue;
    const live = await manifestOwnerIsLive(candidate.manifest, input.ownerIdentity);
    if (live) return { ok: false, code: "OWNER_STILL_LIVE", message: "another live AppPilot session owns this settings file; run /app-pilot disconnect --recover-orphan" };
    if (!input.allowOrphan) return { ok: false, code: "CONNECT_ALREADY_ACTIVE", message: "an unresolved connect undo manifest exists; run /app-pilot disconnect --recover-orphan" };
    return { ok: false, code: "CONNECT_ALREADY_ACTIVE", message: "an unresolved connect undo manifest still targets this settings file" };
  }
  const current = await readJson(input.settingsPath);
  if (current.error) return { ok: false, code: "SETTINGS_INVALID", message: current.error };
  const root = current.value;
  if (current.exists && !isRecord(root)) return { ok: false, code: "SETTINGS_INVALID", message: "settings root must be an object" };
  const workflow = isRecord(root) ? root.workflow : undefined;
  if (workflow !== undefined && !isRecord(workflow)) return { ok: false, code: "SETTINGS_INVALID", message: "workflow settings must be an object" };
  if (workflow && Object.hasOwn(workflow, "appPilotManagedChild")) return { ok: false, code: "LEGACY_MANAGED_CHILD_UNSUPPORTED", message: "the legacy appPilotManagedChild lane is not supported" };
  const prior = sectionOf(root);
  if (prior !== undefined && !isRecord(prior)) return { ok: false, code: "SETTINGS_INVALID", message: "workflow.appPilot must be an object" };
  const priorRecord = isRecord(prior) ? prior : undefined;
  const catalog = priorRecord?.launchCatalog;
  const ownedKeys = new Set(["version", "enabled", "mode", "approval", "beta", "maxActionsPerSession", "evidenceRetentionDays", "evidenceMaxMiB", "launchCatalog"]);
  const extras = priorRecord ? Object.fromEntries(Object.entries(priorRecord).filter(([key]) => !ownedKeys.has(key))) : {};
  // Preserve unrelated user AppPilot fields (for example a vision broker) so a later
  // field-wise disconnect can restore them instead of silently dropping them.
  const written = Object.freeze({ ...DEFAULT_SECTION, ...extras, ...(catalog === undefined ? {} : { launchCatalog: catalog }) });
  const writtenDigest = digest(written);
  const manifestPath = connectedUndoManifestPath(input.agentDir, input.sessionId);
  const manifest: ConnectedSettingsManifest = Object.freeze({
    version: APP_PILOT_CONNECT_UNDO_VERSION,
    sessionId: input.sessionId,
    settingsPath: path.resolve(input.settingsPath),
    prior: prior ?? null,
    written,
    writtenDigest,
    createdAt: input.now ?? Date.now(),
    ...(input.owner ? { ownerPid: input.owner.pid, ownerStartUtcTicks: input.owner.startUtcTicks } : {}),
  });
  try {
    await writeAtomic(manifestPath, manifest);
    await writeAtomic(input.settingsPath, withSection(root, written));
    const readBack = await readJson(input.settingsPath);
    if (readBack.error || digest(sectionOf(readBack.value)) !== writtenDigest) throw new Error("settings read-back mismatch");
    return { ok: true, written: true, manifestPath, writtenDigest, prior: prior ?? null };
  } catch (error) {
    await writeAtomic(input.settingsPath, withSection(root, prior ?? null)).catch(() => {});
    await rm(manifestPath, { force: true }).catch(() => {});
    return { ok: false, code: "SETTINGS_WRITE_FAILED", message: error instanceof Error ? error.message : "settings write failed" };
  }
}

/**
 * Field-wise restore. A written key is restored only while the live value still equals what
 * connect wrote; a user-edited key is left in place. `launchCatalog` is user-owned and reported
 * as preserved when it changed. The manifest is closed after the pass so a catalog edit after a
 * reload can never become a permanent `/connect` lockout.
 */
export async function restoreConnectedSettings(manifestPath: string | undefined, sessionId: string, options: ConnectedRestoreOptions = {}): Promise<ConnectedRestoreResult> {
  if (!manifestPath) return { status: "no-write" };
  const manifest = await readJson(manifestPath);
  if (!manifest.exists) return { status: "missing", code: "CONNECT_MANIFEST_MISSING" };
  if (manifest.error || !validManifest(manifest.value)) return { status: "invalid", code: "CONNECT_MANIFEST_INVALID" };
  const record = manifest.value;
  if (!options.allowOrphan && record.sessionId !== sessionId) return { status: "invalid", code: "CONNECT_MANIFEST_INVALID" };
  if (options.settingsPath !== undefined && path.resolve(record.settingsPath) !== path.resolve(options.settingsPath)) return { status: "invalid", code: "CONNECT_MANIFEST_FOREIGN" };
  if (options.requireDeadOwner && await manifestOwnerIsLive(record, options.ownerIdentity)) return { status: "invalid", code: "OWNER_STILL_LIVE" };
  const current = await readJson(record.settingsPath);
  if (current.error) return { status: "invalid", code: "SETTINGS_INVALID" };
  const live = sectionOf(current.value);
  if (!isRecord(live)) return { status: "invalid", code: "CONNECT_MANIFEST_INVALID" };
  const written = record.written as Record<string, unknown>;
  const prior = isRecord(record.prior) ? record.prior : undefined;
  const next: Record<string, unknown> = { ...live };
  const restoredKeys: string[] = [];
  const leftChanged: string[] = [];
  const preserved: string[] = [];
  const leftDropped: string[] = [];
  for (const key of Object.keys(written)) {
    if (digest(live[key]) !== digest(written[key])) {
      if (key === "launchCatalog") preserved.push(key);
      else leftChanged.push(key);
      continue;
    }
    if (prior && Object.hasOwn(prior, key)) next[key] = prior[key];
    else delete next[key];
    restoredKeys.push(key);
  }
  if (prior) for (const key of Object.keys(prior)) if (!Object.hasOwn(written, key) && !Object.hasOwn(live, key)) leftDropped.push(key);
  try {
    await writeAtomic(record.settingsPath, withSection(current.value, next));
    const readBack = await readJson(record.settingsPath);
    if (readBack.error || digest(sectionOf(readBack.value)) !== digest(next)) throw new Error("settings restore read-back mismatch");
    await rm(manifestPath, { force: true }).catch(() => {});
    const status = leftChanged.length ? "changed" as const : "restored" as const;
    if (status === "changed") {
      return Object.freeze({
        status,
        code: "SETTINGS_CHANGED_DURING_SESSION" as const,
        restoredKeys: Object.freeze(restoredKeys),
        leftChanged: Object.freeze(leftChanged),
        preserved: Object.freeze(preserved),
        leftDropped: Object.freeze(leftDropped),
      });
    }
    return Object.freeze({
      status,
      restoredKeys: Object.freeze(restoredKeys),
      leftChanged: Object.freeze(leftChanged),
      preserved: Object.freeze(preserved),
      leftDropped: Object.freeze(leftDropped),
    });
  } catch {
    return { status: "invalid", code: "SETTINGS_RESTORE_FAILED" };
  }
}
