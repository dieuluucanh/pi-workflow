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
import { packageIdentityDigest } from "./target-identity.ts";
import {
  EMPTY_APP_PILOT_LAUNCH_CATALOG,
  createHumanLaunchCatalogEditor,
  resolveAppPilotLaunchCatalog,
  resolveAppPilotLaunchCatalogUpdate,
  type AppPilotLaunchCatalog,
  type AppPilotLaunchCatalogEntry,
} from "./launch-catalog.ts";

const execFileAsync = promisify(execFile);

export type LaunchCandidate = Readonly<{
  id: string;
  displayName: string;
  identityKind?: "win32" | "packaged";
  executable?: string;
  packageFullName?: string;
  packageFamily?: string;
  applicationUserModelId?: string;
  packagePublisher?: string;
  packageIdentityDigest?: string;
  publisher?: string;
  signer?: string;
}>;
export type LaunchFileIdentity = Readonly<{
  fileDigest: string;
  publisher: string;
  signer: string;
  aliasForwarder?: boolean;
  packageFullName?: string;
  packageFamily?: string;
  applicationUserModelId?: string;
}>;
export type LaunchPackageIdentity = Readonly<{ packageFullName: string; packageFamily: string; applicationUserModelId: string; packagePublisher: string; packageIdentityDigest: string; publisher: string; signer: string }>;
export type LaunchCatalogWriteResult =
  | Readonly<{ ok: true; catalog: AppPilotLaunchCatalog; backupPath: string }>
  | Readonly<{ ok: false; code: string; message: string }>;

const MAX_IMAGE_BYTES = 256 * 1024 * 1024;

/** Named packaged apps this build may discover; the only Store packages the picker offers. */
export const APP_PILOT_NAMED_PACKAGES = Object.freeze([
  Object.freeze({ id: "notepad", displayName: "Notepad", packageName: "Microsoft.WindowsNotepad" }),
  Object.freeze({ id: "mspaint", displayName: "Paint", packageName: "Microsoft.Paint" }),
] as const);

export type AliasForwarder = Readonly<{
  alias: string;
  packageFullName: string;
  packageFamily: string;
  applicationUserModelId: string;
}>;

export type PackagedDiscovery = Readonly<{
  packageName: string;
  packageFullName: string;
  packageFamily: string;
  applicationUserModelId: string;
  packagePublisher: string;
  publisher: string;
  signer: string;
  status: string;
}>;

function powershellExecutable(): string {
  const root = process.env.SystemRoot;
  return root ? path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
}

async function defaultPowerShellRunner(script: string): Promise<string> {
  const { stdout } = await execFileAsync(powershellExecutable(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { encoding: "utf8", timeout: 15_000 });
  return String(stdout).trim();
}

const PACKAGE_FULL_NAME = /^[A-Za-z0-9._~-]{1,256}$/u;
const PACKAGE_FAMILY = /^[A-Za-z0-9._-]{3,128}$/u;
const AUMID = /^[A-Za-z0-9._!-]{1,256}$/u;
const ALIAS = /^[A-Za-z0-9._-]{1,256}$/u;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Pure parser for the bounded app-execution-alias query. */
export function parseAliasQuery(text: string): AliasForwarder | undefined {
  if (typeof text !== "string" || !text.trim()) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  const values = Array.isArray(parsed) ? parsed : [parsed];
  for (const value of values) {
    if (!isRecord(value)) continue;
    if (typeof value.alias !== "string" || !ALIAS.test(value.alias)) continue;
    if (typeof value.packageFullName !== "string" || !PACKAGE_FULL_NAME.test(value.packageFullName)) continue;
    if (typeof value.packageFamily !== "string" || !PACKAGE_FAMILY.test(value.packageFamily)) continue;
    if (typeof value.applicationUserModelId !== "string" || !AUMID.test(value.applicationUserModelId)) continue;
    return Object.freeze({ alias: value.alias, packageFullName: value.packageFullName, packageFamily: value.packageFamily, applicationUserModelId: value.applicationUserModelId });
  }
  return undefined;
}

/** Return the registered package facts when the classic image is a declared execution alias. */
export async function probeExecutionAlias(executable: string, runPowerShell: (script: string) => Promise<string> = defaultPowerShellRunner): Promise<AliasForwarder | undefined> {
  if (!path.isAbsolute(executable) || !/^[A-Za-z]:\\/u.test(executable)) return undefined;
  const name = path.basename(executable).replaceAll("'", "''");
  const script = [
    `$name = '${name}'`,
    "$found = $null",
    "foreach ($pkg in @(Get-AppxPackage)) {",
    "  $m = Get-AppxPackageManifest $pkg -ErrorAction SilentlyContinue",
    "  if (-not $m) { continue }",
    "  foreach ($app in @($m.Package.Applications.Application)) {",
    "    foreach ($ext in @($app.Extensions.Extension)) {",
    "      if ($ext.Category -ne 'windows.appExecutionAlias') { continue }",
    "      foreach ($a in @($ext.AppExecutionAlias)) {",
    "        foreach ($e in @($a.ExecutionAlias)) {",
    "          if ($e.Alias -ieq $name) { $found = [pscustomobject]@{ alias=[string]$e.Alias; packageFullName=[string]$pkg.PackageFullName; packageFamily=[string]$pkg.PackageFamilyName; applicationUserModelId=('{0}!{1}' -f $pkg.PackageFamilyName, $app.Id) }; break }",
    "        }",
    "        if ($found) { break }",
    "      }",
    "      if ($found) { break }",
    "    }",
    "    if ($found) { break }",
    "  }",
    "  if ($found) { break }",
    "}",
    "if ($found) { $found | ConvertTo-Json -Compress }",
  ].join("; ");
  try { return parseAliasQuery(await runPowerShell(script)); } catch { return undefined; }
}

/** Pure parser for bounded packaged-app discovery output. */
export function parsePackagedDiscoveryQuery(text: string): readonly PackagedDiscovery[] {
  if (typeof text !== "string" || !text.trim()) return Object.freeze([]);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return Object.freeze([]); }
  const values = Array.isArray(parsed) ? parsed : [parsed];
  const result: PackagedDiscovery[] = [];
  for (const value of values) {
    if (!isRecord(value)) continue;
    if (typeof value.packageName !== "string" || !APP_PILOT_NAMED_PACKAGES.some((named) => named.packageName === value.packageName)) continue;
    if (typeof value.packageFullName !== "string" || !PACKAGE_FULL_NAME.test(value.packageFullName)) continue;
    if (typeof value.packageFamily !== "string" || !PACKAGE_FAMILY.test(value.packageFamily)) continue;
    if (typeof value.applicationUserModelId !== "string" || !AUMID.test(value.applicationUserModelId)) continue;
    if (typeof value.packagePublisher !== "string" || !value.packagePublisher || value.packagePublisher.length > 512) continue;
    if (typeof value.publisher !== "string" || typeof value.signer !== "string" || typeof value.status !== "string") continue;
    result.push(Object.freeze({ packageName: value.packageName, packageFullName: value.packageFullName, packageFamily: value.packageFamily, applicationUserModelId: value.applicationUserModelId, packagePublisher: value.packagePublisher, publisher: value.publisher, signer: value.signer, status: value.status }));
  }
  return Object.freeze(result);
}

/** Discover only the named packaged apps; a query failure is the caller's to report as non-fatal. */
export async function discoverPackagedLaunchCandidates(options: Readonly<{ runPowerShell?: (script: string) => Promise<string> }> = {}): Promise<readonly LaunchCandidate[]> {
  const runPowerShell = options.runPowerShell ?? defaultPowerShellRunner;
  const names = APP_PILOT_NAMED_PACKAGES.map((named) => named.packageName).map((name) => `'${name}'`).join(",");
  const script = [
    `$names = @(${names})`,
    "$out = foreach ($name in $names) {",
    "  foreach ($pkg in @(Get-AppxPackage -Name $name)) {",
    "    $m = Get-AppxPackageManifest $pkg -ErrorAction SilentlyContinue",
    "    if (-not $m) { continue }",
    "    foreach ($app in @($m.Package.Applications.Application)) {",
    "      $exe = Join-Path $pkg.InstallLocation $app.Executable",
    "      if (-not (Test-Path -LiteralPath $exe)) { continue }",
    "      $sig = Get-AuthenticodeSignature -LiteralPath $exe",
    "      $cert = $sig.SignerCertificate",
    "      [pscustomobject]@{ packageName=$name; packageFullName=[string]$pkg.PackageFullName; packageFamily=[string]$pkg.PackageFamilyName; applicationUserModelId=('{0}!{1}' -f $pkg.PackageFamilyName, $app.Id); packagePublisher=[string]$pkg.Publisher; publisher=if ($null -eq $cert) { '' } else { [string]$cert.Subject }; signer=if ($null -eq $cert) { '' } else { [string]$cert.Thumbprint }; status=[string]$sig.Status }",
    "    }",
    "  }",
    "}",
    "$out | ConvertTo-Json -Compress -Depth 4",
  ].join("; ");
  const discovered = parsePackagedDiscoveryQuery(await runPowerShell(script));
  const candidates: LaunchCandidate[] = [];
  for (const item of discovered) {
    const named = APP_PILOT_NAMED_PACKAGES.find((candidate) => candidate.packageName === item.packageName);
    if (!named || item.status !== "Valid" || !item.publisher || !item.signer) continue;
    if (item.publisher !== item.packagePublisher) continue;
    candidates.push(Object.freeze({
      id: named.id,
      displayName: named.displayName,
      identityKind: "packaged" as const,
      packageFullName: item.packageFullName,
      packageFamily: item.packageFamily,
      applicationUserModelId: item.applicationUserModelId,
      packagePublisher: item.packagePublisher,
      packageIdentityDigest: packageIdentityDigest(item.packageFullName, item.packageFamily, item.applicationUserModelId, item.packagePublisher),
      publisher: item.publisher,
      signer: item.signer,
    }));
  }
  return Object.freeze(candidates);
}

/** Resolve only the three named candidates from their known Win32 install roots.
 * A registered packaged candidate always replaces the classic System32 alias candidate;
 * the classic forwarder is never offered alongside it. */
export function resolveLaunchCandidates(options: Readonly<{ env?: NodeJS.ProcessEnv; exists?: (file: string) => boolean; packages?: readonly LaunchCandidate[] }> = {}): readonly LaunchCandidate[] {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const systemRoot = env.SystemRoot ?? "C:\\Windows";
  const packages = options.packages ?? [];
  const packagedIds = new Set(packages.map((candidate) => candidate.id));
  const candidates: LaunchCandidate[] = [...packages];
  const notepad = path.join(systemRoot, "System32", "notepad.exe");
  if (!packagedIds.has("notepad") && exists(notepad)) candidates.push({ id: "notepad", displayName: "Notepad", executable: notepad });
  const paint = path.join(systemRoot, "System32", "mspaint.exe");
  if (!packagedIds.has("mspaint") && exists(paint)) candidates.push({ id: "mspaint", displayName: "Paint", executable: paint });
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
export async function probeLaunchFile(executable: string, options: Readonly<{ runPowerShell?: (script: string) => Promise<string> }> = {}): Promise<LaunchFileIdentity> {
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
  const runPowerShell = options.runPowerShell ?? defaultPowerShellRunner;
  const stdout = await runPowerShell(script);
  let parsed: { publisher?: unknown; signer?: unknown };
  try { parsed = JSON.parse(String(stdout).trim()); } catch { throw new Error("LAUNCH_PUBLISHER_UNVERIFIED"); }
  if (typeof parsed.publisher !== "string" || !parsed.publisher || parsed.publisher.length > 512 || typeof parsed.signer !== "string" || !parsed.signer || parsed.signer.length > 256) throw new Error("LAUNCH_PUBLISHER_UNVERIFIED");
  const alias = await probeExecutionAlias(executable, runPowerShell);
  return Object.freeze({
    fileDigest,
    publisher: parsed.publisher,
    signer: parsed.signer,
    ...(alias ? { aliasForwarder: true, packageFullName: alias.packageFullName, packageFamily: alias.packageFamily, applicationUserModelId: alias.applicationUserModelId } : {}),
  });
}

/** The exact catalog entry shape the human-admin validator accepts. */
export function buildLaunchCatalogEntry(candidate: LaunchCandidate, identity: LaunchFileIdentity | LaunchPackageIdentity, revision: number): AppPilotLaunchCatalogEntry {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("LAUNCH_CATALOG_REVISION_INVALID");
  const packaged = candidate.identityKind === "packaged" || candidate.packageFamily !== undefined || candidate.applicationUserModelId !== undefined;
  if (packaged) {
    if (!("packageIdentityDigest" in identity) || candidate.executable !== undefined) throw new Error("LAUNCH_PACKAGE_IDENTITY_INVALID");
    if (!candidate.packageFamily || !candidate.applicationUserModelId || !identity.packagePublisher) throw new Error("LAUNCH_PACKAGE_IDENTITY_INVALID");
    return Object.freeze({
      id: candidate.id,
      revision,
      identityKind: "packaged" as const,
      descriptor: Object.freeze({ appId: candidate.id, kind: "registered-app" as const, packageFamily: candidate.packageFamily, applicationUserModelId: candidate.applicationUserModelId, publisher: identity.packagePublisher, args: Object.freeze([]) }),
      packageIdentityDigest: identity.packageIdentityDigest,
      signature: Object.freeze({ mode: "authenticode" as const, publisher: identity.publisher, signer: identity.signer }),
    });
  }
  if (!candidate.executable || !("fileDigest" in identity)) throw new Error("LAUNCH_CLASSIC_IDENTITY_INVALID");
  return Object.freeze({
    id: candidate.id,
    revision,
    identityKind: "win32" as const,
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
