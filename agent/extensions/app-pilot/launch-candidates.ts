/**
 * Named launch candidates and the human-owned catalog settings write.
 *
 * This pass resolves exactly the three named Win32 candidates (Notepad, Paint, VS Code), plus a
 * bounded manual path handled by the slash command. The full installed-app/Start Menu scan is a
 * documented follow-up. Nothing here is model-callable: the command is a human slash command.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  EMPTY_APP_PILOT_LAUNCH_CATALOG,
  createHumanLaunchCatalogEditor,
  resolveAppPilotLaunchCatalog,
  resolveAppPilotLaunchCatalogUpdate,
  type AppPilotLaunchCatalog,
  type AppPilotLaunchCatalogEntry,
} from "./launch-catalog.ts";

const execFileAsync = promisify(execFile);

export type LaunchCandidate = Readonly<{ id: string; displayName: string; executable: string }>;
export type LaunchFileIdentity = Readonly<{ fileDigest: string; publisher: string; signer: string }>;
export type LaunchCatalogWriteResult =
  | Readonly<{ ok: true; catalog: AppPilotLaunchCatalog; backupPath: string }>
  | Readonly<{ ok: false; code: string; message: string }>;

const MAX_IMAGE_BYTES = 256 * 1024 * 1024;

function powershellExecutable(): string {
  const root = process.env.SystemRoot;
  return root ? path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
}

/** Resolve only the three named candidates from their known Win32 install roots. */
export function resolveLaunchCandidates(options: Readonly<{ env?: NodeJS.ProcessEnv; exists?: (file: string) => boolean }> = {}): readonly LaunchCandidate[] {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const systemRoot = env.SystemRoot ?? "C:\\Windows";
  const candidates: LaunchCandidate[] = [];
  const notepad = path.join(systemRoot, "System32", "notepad.exe");
  if (exists(notepad)) candidates.push({ id: "notepad", displayName: "Notepad", executable: notepad });
  const paint = path.join(systemRoot, "System32", "mspaint.exe");
  if (exists(paint)) candidates.push({ id: "mspaint", displayName: "Paint", executable: paint });
  const codePaths: string[] = [];
  if (env.LOCALAPPDATA) codePaths.push(path.join(env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "Code.exe"));
  for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"]]) {
    if (root) codePaths.push(path.join(root, "Microsoft VS Code", "Code.exe"));
  }
  const code = codePaths.find((executable) => exists(executable));
  if (code) candidates.push({ id: "code", displayName: "VS Code", executable: code });
  return Object.freeze(candidates);
}

/** SHA-256 plus the Authenticode Subject/Thumbprint used by the catalog entry. */
export async function probeLaunchFile(executable: string): Promise<LaunchFileIdentity> {
  if (!path.isAbsolute(executable) || !/^[A-Za-z]:\\/u.test(executable)) throw new Error("LAUNCH_PATH_NOT_CANONICAL");
  const info = statSync(executable);
  if (!info.isFile() || info.size < 1 || info.size > MAX_IMAGE_BYTES) throw new Error("LAUNCH_IMAGE_INVALID");
  const fileDigest = createHash("sha256").update(readFileSync(executable)).digest("hex");
  const escaped = executable.replaceAll("'", "''");
  const script = [
    `$s = Get-AuthenticodeSignature -LiteralPath '${escaped}'`,
    "if ($s.Status -ne 'Valid') { throw 'LAUNCH_SIGNATURE_INVALID' }",
    "$c = $s.SignerCertificate",
    "if ($null -eq $c) { throw 'LAUNCH_PUBLISHER_UNVERIFIED' }",
    "[pscustomobject]@{ publisher = $c.Subject; signer = $c.Thumbprint } | ConvertTo-Json -Compress",
  ].join("; ");
  const { stdout } = await execFileAsync(powershellExecutable(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { encoding: "utf8", timeout: 15_000 });
  let parsed: { publisher?: unknown; signer?: unknown };
  try { parsed = JSON.parse(String(stdout).trim()); } catch { throw new Error("LAUNCH_PUBLISHER_UNVERIFIED"); }
  if (typeof parsed.publisher !== "string" || !parsed.publisher || parsed.publisher.length > 512 || typeof parsed.signer !== "string" || !parsed.signer || parsed.signer.length > 256) throw new Error("LAUNCH_PUBLISHER_UNVERIFIED");
  return Object.freeze({ fileDigest, publisher: parsed.publisher, signer: parsed.signer });
}

/** The exact catalog entry shape the human-admin validator accepts. */
export function buildLaunchCatalogEntry(candidate: LaunchCandidate, identity: LaunchFileIdentity, revision: number): AppPilotLaunchCatalogEntry {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("LAUNCH_CATALOG_REVISION_INVALID");
  return Object.freeze({
    id: candidate.id,
    revision,
    descriptor: Object.freeze({ appId: candidate.id, kind: "registered-app" as const, executable: candidate.executable, args: Object.freeze([]) }),
    executable: candidate.executable,
    fileDigest: identity.fileDigest,
    signature: Object.freeze({ mode: "authenticode" as const, publisher: identity.publisher, signer: identity.signer }),
  });
}

/** Read the catalog-only preimage (used by `/app-pilot apps undo`). */
export function readLaunchCatalogBackup(backupPath: string): AppPilotLaunchCatalog | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(backupPath, "utf8"));
    const resolved = resolveAppPilotLaunchCatalog(parsed);
    return resolved.ok ? resolved.value : undefined;
  } catch { return undefined; }
}

function catalogFileShape(catalog: AppPilotLaunchCatalog): Readonly<Record<string, unknown>> {
  return Object.freeze({ version: catalog.version, revision: catalog.revision, entries: catalog.entries });
}

function readSettingsRoot(settingsPath: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

function sectionObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function writeSettings(settingsPath: string, catalog: AppPilotLaunchCatalog, backupPath: string, current: AppPilotLaunchCatalog): void {
  const root = readSettingsRoot(settingsPath);
  const workflow = sectionObject(root.workflow);
  const appPilot = sectionObject(workflow.appPilot);
  const nextRoot = { ...root, workflow: { ...workflow, appPilot: { ...appPilot, launchCatalog: catalogFileShape(catalog) } } };
  mkdirSync(path.dirname(settingsPath), { recursive: true });
  mkdirSync(path.dirname(backupPath), { recursive: true });
  writeFileSync(backupPath, JSON.stringify(catalogFileShape(current), null, 2), "utf8");
  const temporary = `${settingsPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temporary, JSON.stringify(nextRoot, null, 2), "utf8");
  renameSync(temporary, settingsPath);
}

/** Human-admin add/remove through the single sanctioned catalog mutation helper. */
export function writeLaunchCatalog(settingsPath: string, backupPath: string, current: AppPilotLaunchCatalog, next: unknown): LaunchCatalogWriteResult {
  const authority = createHumanLaunchCatalogEditor();
  const resolved = resolveAppPilotLaunchCatalogUpdate({ source: "global-settings", authority, current, next });
  if (!resolved.ok) return Object.freeze({ ok: false as const, code: resolved.code, message: resolved.error });
  try {
    writeSettings(settingsPath, resolved.value, backupPath, current);
    return Object.freeze({ ok: true as const, catalog: resolved.value, backupPath });
  } catch (error) {
    return Object.freeze({ ok: false as const, code: "LAUNCH_CATALOG_WRITE_FAILED", message: error instanceof Error ? error.message : "the catalog settings write failed" });
  }
}

/** Restore the exact catalog-only preimage; the profile section's other fields are preserved. */
export function restoreLaunchCatalog(settingsPath: string, backupPath: string): LaunchCatalogWriteResult {
  const backup = readLaunchCatalogBackup(backupPath);
  if (!backup) return Object.freeze({ ok: false as const, code: "LAUNCH_CATALOG_BACKUP_MISSING", message: "no readable catalog preimage exists" });
  try {
    writeSettings(settingsPath, backup, backupPath, backup);
    return Object.freeze({ ok: true as const, catalog: backup, backupPath });
  } catch (error) {
    return Object.freeze({ ok: false as const, code: "LAUNCH_CATALOG_WRITE_FAILED", message: error instanceof Error ? error.message : "the catalog restore failed" });
  }
}

export { EMPTY_APP_PILOT_LAUNCH_CATALOG };
