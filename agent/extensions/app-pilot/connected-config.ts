/**
 * Transactional connect-time settings write with a per-session undo manifest.
 *
 * Only `workflow.appPilot` is touched. The manifest holds the exact prior section (or absence),
 * the exact section this connect wrote, its digest and the session id. Restore is permitted only
 * while the live section still equals what connect wrote; a user edit during the session is
 * never clobbered.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const APP_PILOT_CONNECT_UNDO_VERSION = 1 as const;

export type ConnectedSettingsManifest = Readonly<{
  version: typeof APP_PILOT_CONNECT_UNDO_VERSION;
  sessionId: string;
  settingsPath: string;
  prior: unknown | null;
  written: unknown;
  writtenDigest: string;
  createdAt: number;
}>;

export type ConnectedSettingsResult =
  | { ok: true; written: boolean; manifestPath: string; writtenDigest: string; prior: unknown | null }
  | { ok: false; code: string; message: string }
  | { ok: true; written: false; manifestPath?: undefined; writtenDigest?: undefined; prior?: undefined };

const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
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
  if (!root || typeof root !== "object" || Array.isArray(root)) return undefined;
  const workflow = (root as Record<string, unknown>).workflow;
  if (workflow === undefined) return undefined;
  if (!workflow || typeof workflow !== "object" || Array.isArray(workflow)) return undefined;
  return (workflow as Record<string, unknown>).appPilot;
}

function withSection(root: unknown, section: unknown | null): Record<string, unknown> {
  const copy: Record<string, unknown> = root && typeof root === "object" && !Array.isArray(root) ? { ...(root as Record<string, unknown>) } : {};
  const workflow: Record<string, unknown> = copy.workflow && typeof copy.workflow === "object" && !Array.isArray(copy.workflow) ? { ...(copy.workflow as Record<string, unknown>) } : {};
  if (section === null) delete workflow.appPilot;
  else workflow.appPilot = section;
  if (Object.keys(workflow).length) copy.workflow = workflow;
  else delete copy.workflow;
  return copy;
}

const DEFAULT_SECTION = Object.freeze({
  version: 4,
  enabled: true,
  mode: "beta",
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
export async function beginConnectedSettings(input: Readonly<{ settingsPath: string; agentDir: string; sessionId: string; now?: number }>): Promise<ConnectedSettingsResult> {
  if (!input || typeof input !== "object") return { ok: false, code: "SETTINGS_INVALID", message: "settings input required" };
  if (!path.isAbsolute(input.settingsPath) || !path.isAbsolute(input.agentDir)) return { ok: false, code: "SETTINGS_PATH_INVALID", message: "absolute settings and agent paths are required" };
  const current = await readJson(input.settingsPath);
  if (current.error) return { ok: false, code: "SETTINGS_INVALID", message: current.error };
  const root = current.value;
  if (current.exists && (!root || typeof root !== "object" || Array.isArray(root))) return { ok: false, code: "SETTINGS_INVALID", message: "settings root must be an object" };
  const workflow = root && typeof root === "object" && !Array.isArray(root) ? (root as Record<string, unknown>).workflow : undefined;
  if (workflow !== undefined && (!workflow || typeof workflow !== "object" || Array.isArray(workflow))) return { ok: false, code: "SETTINGS_INVALID", message: "workflow settings must be an object" };
  if (workflow && Object.hasOwn(workflow as object, "appPilotManagedChild")) return { ok: false, code: "LEGACY_MANAGED_CHILD_UNSUPPORTED", message: "the legacy appPilotManagedChild lane is not supported" };
  const prior = sectionOf(root);
  if (prior !== undefined && (!prior || typeof prior !== "object" || Array.isArray(prior))) return { ok: false, code: "SETTINGS_INVALID", message: "workflow.appPilot must be an object" };
  const priorRecord = prior as Record<string, unknown> | undefined;
  const catalog = priorRecord?.launchCatalog;
  const written = Object.freeze({ ...DEFAULT_SECTION, ...(catalog === undefined ? {} : { launchCatalog: catalog }) });
  const writtenDigest = digest(written);
  const manifestPath = connectedUndoManifestPath(input.agentDir, input.sessionId);
  const manifest: ConnectedSettingsManifest = Object.freeze({ version: APP_PILOT_CONNECT_UNDO_VERSION, sessionId: input.sessionId, settingsPath: path.resolve(input.settingsPath), prior: prior ?? null, written, writtenDigest, createdAt: input.now ?? Date.now() });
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

export type ConnectedRestoreResult =
  | { status: "restored" | "no-write" }
  | { status: "changed"; code: "SETTINGS_CHANGED_DURING_SESSION" }
  | { status: "missing"; code: "CONNECT_MANIFEST_MISSING" }
  | { status: "invalid"; code: string };

/** Restore only when the live section still equals the exact section connect wrote. */
export async function restoreConnectedSettings(manifestPath: string | undefined, sessionId: string): Promise<ConnectedRestoreResult> {
  if (!manifestPath) return { status: "no-write" };
  const manifest = await readJson(manifestPath);
  if (!manifest.exists) return { status: "missing", code: "CONNECT_MANIFEST_MISSING" };
  if (manifest.error || !manifest.value || typeof manifest.value !== "object") return { status: "invalid", code: "CONNECT_MANIFEST_INVALID" };
  const record = manifest.value as Partial<ConnectedSettingsManifest>;
  if (record.version !== APP_PILOT_CONNECT_UNDO_VERSION || record.sessionId !== sessionId || typeof record.settingsPath !== "string" || !path.isAbsolute(record.settingsPath) || typeof record.writtenDigest !== "string" || record.written === undefined) return { status: "invalid", code: "CONNECT_MANIFEST_INVALID" };
  const current = await readJson(record.settingsPath);
  if (current.error) return { status: "invalid", code: "SETTINGS_INVALID" };
  const live = sectionOf(current.value);
  if (digest(live) !== record.writtenDigest) return { status: "changed", code: "SETTINGS_CHANGED_DURING_SESSION" };
  const root = current.value;
  try {
    await writeAtomic(record.settingsPath, withSection(root, record.prior ?? null));
    const readBack = await readJson(record.settingsPath);
    if (readBack.error || digest(sectionOf(readBack.value)) !== digest(record.prior ?? null)) throw new Error("settings restore read-back mismatch");
    await rm(manifestPath, { force: true }).catch(() => {});
    return { status: "restored" };
  } catch (error) {
    return { status: "invalid", code: error instanceof Error ? "SETTINGS_RESTORE_FAILED" : "SETTINGS_RESTORE_FAILED" };
  }
}
