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
  /** Unique catalog key for this installed variant; legacy callers fall back to `id`. */
  entryId?: string;
  /** Logical app shared by variants (classic and packaged Notepad); falls back to `id`. */
  appId?: string;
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

export function launchCandidateEntryId(candidate: LaunchCandidate): string { return candidate.entryId ?? candidate.id; }
export function launchCandidateAppId(candidate: LaunchCandidate): string { return candidate.appId ?? candidate.id; }

export type AliasForwarder = Readonly<{
  alias: string;
  packageFullName: string;
  packageFamily: string;
  applicationUserModelId: string;
}>;

export type PackagedDiscovery = Readonly<{
  packageFullName: string;
  packageFamily: string;
  applicationUserModelId: string;
  packagePublisher: string;
  executable: string;
  displayName: string;
}>;

export type PackagedDiscoveryEnvelope = Readonly<{ apps: readonly PackagedDiscovery[]; truncated: boolean; inspected: number }>;

export type PackagedDiscoveryResult = Readonly<{
  candidates: readonly LaunchCandidate[];
  truncated: boolean;
  rejected: number;
  timedOut: boolean;
  status: "complete" | "truncated" | "timeout" | "unavailable";
  message?: string;
}>;

export type PackagedSignature = Readonly<{ executable: string; status: string; publisher: string; signer: string }>;

function powershellExecutable(): string {
  const root = process.env.SystemRoot;
  return root ? path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
}

// A Node process hosted by PowerShell 7 can pass incompatible module paths to
// Windows PowerShell. Load its own Authenticode cmdlet for every signature probe.
export const WINDOWS_SIGNATURE_IMPORT = 'Import-Module "$PSHOME\\Modules\\Microsoft.PowerShell.Security" -ErrorAction Stop';

async function defaultPowerShellRunner(script: string): Promise<string> {
  if (script.includes("Get-AuthenticodeSignature")) script = WINDOWS_SIGNATURE_IMPORT + "\n" + script;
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

/** Pure parser for one verified packaged identity resolved from an app-execution alias. */
export function parsePackagedIdentityQuery(text: string): LaunchPackageIdentity | undefined {
  if (typeof text !== "string" || !text.trim()) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!isRecord(parsed)) return undefined;
  if (typeof parsed.packageFullName !== "string" || !PACKAGE_FULL_NAME.test(parsed.packageFullName)) return undefined;
  if (typeof parsed.packageFamily !== "string" || !PACKAGE_FAMILY.test(parsed.packageFamily)) return undefined;
  if (typeof parsed.applicationUserModelId !== "string" || !AUMID.test(parsed.applicationUserModelId)) return undefined;
  if (typeof parsed.packagePublisher !== "string" || !parsed.packagePublisher || parsed.packagePublisher.length > 512) return undefined;
  if (typeof parsed.publisher !== "string" || !parsed.publisher || parsed.publisher.length > 512) return undefined;
  if (typeof parsed.signer !== "string" || !parsed.signer || parsed.signer.length > 256) return undefined;
  if (parsed.status !== "Valid" || parsed.publisher !== parsed.packagePublisher) return undefined;
  return Object.freeze({
    packageFullName: parsed.packageFullName,
    packageFamily: parsed.packageFamily,
    applicationUserModelId: parsed.applicationUserModelId,
    packagePublisher: parsed.packagePublisher,
    packageIdentityDigest: packageIdentityDigest(parsed.packageFullName, parsed.packageFamily, parsed.applicationUserModelId, parsed.packagePublisher),
    publisher: parsed.publisher,
    signer: parsed.signer,
  });
}

/** Resolve a genuine execution alias to its verified packaged identity (never a classic entry). */
export async function probePackagedLaunchIdentity(alias: AliasForwarder, options: Readonly<{ runPowerShell?: (script: string) => Promise<string> }> = {}): Promise<LaunchCandidate | undefined> {
  const family = alias.packageFamily.replaceAll("'", "''");
  const aumid = alias.applicationUserModelId.replaceAll("'", "''");
  const script = [
    `$family = '${family}'`,
    `$aumid = '${aumid}'`,
    "$pkg = Get-AppxPackage | Where-Object { $_.PackageFamilyName -eq $family } | Select-Object -First 1",
    "if (-not $pkg) { exit 0 }",
    "$m = Get-AppxPackageManifest $pkg -ErrorAction SilentlyContinue",
    "if (-not $m) { exit 0 }",
    "$app = @($m.Package.Applications.Application) | Where-Object { ('{0}!{1}' -f $pkg.PackageFamilyName, $_.Id) -eq $aumid } | Select-Object -First 1",
    "if (-not $app) { exit 0 }",
    "$exe = Join-Path $pkg.InstallLocation $app.Executable",
    "if (-not (Test-Path -LiteralPath $exe)) { exit 0 }",
    "$sig = Get-AuthenticodeSignature -LiteralPath $exe",
    "$cert = $sig.SignerCertificate",
    "[pscustomobject]@{ packageFullName=[string]$pkg.PackageFullName; packageFamily=[string]$pkg.PackageFamilyName; applicationUserModelId=('{0}!{1}' -f $pkg.PackageFamilyName, $app.Id); packagePublisher=[string]$pkg.Publisher; publisher=if ($null -eq $cert) { '' } else { [string]$cert.Subject }; signer=if ($null -eq $cert) { '' } else { [string]$cert.Thumbprint }; status=[string]$sig.Status } | ConvertTo-Json -Compress",
  ].join("; ");
  try {
    const identity = parsePackagedIdentityQuery(await (options.runPowerShell ?? defaultPowerShellRunner)(script));
    if (!identity) return undefined;
    const rawId = path.win32.basename(alias.alias, path.win32.extname(alias.alias)).toLowerCase();
    const id = rawId.replace(/[^a-z0-9._-]/gu, "-").replace(/^[^a-z0-9]+/u, "").slice(0, 64) || "app";
    const displayName = ({ mspaint: "Paint (Windows Store)", notepad: "Notepad (Windows Store)" } as Record<string, string>)[id] ?? id;
    return Object.freeze({ id, entryId: id, appId: id, displayName, identityKind: "packaged" as const, ...identity });
  } catch { return undefined; }
}

function canonicalWindowsPath(value: string): string {
  return path.win32.normalize(value).replaceAll("/", "\\").toLowerCase();
}

function isUnderWindowsPath(file: string, root: string): boolean {
  const canonicalFile = canonicalWindowsPath(file);
  const canonicalRoot = canonicalWindowsPath(root).replace(/\\+$/u, "");
  return canonicalFile === canonicalRoot || canonicalFile.startsWith(`${canonicalRoot}\\`);
}

/** Return the registered package facts when the classic image is a declared execution alias. */
export async function probeExecutionAlias(executable: string, runPowerShell: (script: string) => Promise<string> = defaultPowerShellRunner, env: NodeJS.ProcessEnv = process.env): Promise<AliasForwarder | undefined> {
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
  try {
    const alias = parseAliasQuery(await runPowerShell(script));
    if (!alias) return undefined;
    // The manifest declares an alias NAME; only the actual WindowsApps alias path is a
    // forwarder. System32\notepad.exe is a real Win32 image even when a package also
    // declares notepad.exe.
    if (!env.LOCALAPPDATA) return undefined;
    const aliasPath = path.win32.join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", alias.alias);
    return canonicalWindowsPath(executable) === canonicalWindowsPath(aliasPath) ? alias : undefined;
  } catch { return undefined; }
}

/** Read installed package roots so a packaged image is never admitted as a classic entry. */
async function probePackageInstallLocations(runPowerShell: (script: string) => Promise<string>): Promise<readonly string[]> {
  const script = "$locations = @(Get-AppxPackage | ForEach-Object { $_.InstallLocation } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique); $locations | ConvertTo-Json -Compress";
  try {
    const parsed: unknown = JSON.parse(await runPowerShell(script));
    const values = Array.isArray(parsed) ? parsed : [parsed];
    return Object.freeze(values.filter((value): value is string => typeof value === "string" && value.length > 0 && value.length <= 1024));
  } catch { return Object.freeze([]); }
}

async function refusePackageImage(executable: string, runPowerShell: (script: string) => Promise<string>): Promise<void> {
  const locations = await probePackageInstallLocations(runPowerShell);
  if (locations.some((location) => isUnderWindowsPath(executable, location))) throw new Error("LAUNCH_PACKAGE_IMAGE");
}

/** Pure parser for the bounded discovery envelope; no package allowlist. */
export function parsePackagedDiscoveryQuery(text: string): PackagedDiscoveryEnvelope | undefined {
  if (typeof text !== "string" || !text.trim()) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!isRecord(parsed) || !Array.isArray(parsed.apps) || typeof parsed.truncated !== "boolean") return undefined;
  if (!Number.isSafeInteger(parsed.inspected) || (parsed.inspected as number) < 0 || (parsed.inspected as number) > 10_000) return undefined;
  const apps: PackagedDiscovery[] = [];
  for (const value of parsed.apps) {
    if (!isRecord(value)) continue;
    if (typeof value.packageFullName !== "string" || !PACKAGE_FULL_NAME.test(value.packageFullName)) continue;
    if (typeof value.packageFamily !== "string" || !PACKAGE_FAMILY.test(value.packageFamily)) continue;
    if (typeof value.applicationUserModelId !== "string" || !AUMID.test(value.applicationUserModelId)) continue;
    if (typeof value.packagePublisher !== "string" || !value.packagePublisher || value.packagePublisher.length > 512) continue;
    if (typeof value.executable !== "string" || value.executable.length > 1024 || !path.isAbsolute(value.executable)) continue;
    if (typeof value.displayName !== "string" || value.displayName.length > 256) continue;
    apps.push(Object.freeze({ packageFullName: value.packageFullName, packageFamily: value.packageFamily, applicationUserModelId: value.applicationUserModelId, packagePublisher: value.packagePublisher, executable: value.executable, displayName: value.displayName }));
  }
  return Object.freeze({ apps: Object.freeze(apps), truncated: parsed.truncated, inspected: parsed.inspected as number });
}

/** Pure parser for the per-executable signature verification reply. */
export function parsePackagedSignatureQuery(text: string): ReadonlyMap<string, PackagedSignature> | undefined {
  if (typeof text !== "string" || !text.trim()) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  const values = Array.isArray(parsed) ? parsed : [parsed];
  const result = new Map<string, PackagedSignature>();
  for (const value of values) {
    if (!isRecord(value)) continue;
    if (typeof value.executable !== "string" || value.executable.length > 1024 || !path.isAbsolute(value.executable)) continue;
    if (typeof value.status !== "string" || typeof value.publisher !== "string" || typeof value.signer !== "string") continue;
    result.set(value.executable, Object.freeze({ executable: value.executable, status: value.status, publisher: value.publisher, signer: value.signer }));
  }
  return result;
}

const PACKAGED_ENUMERATE_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$limit = 200; $appLimit = 64
$inspected = 0; $truncated = $false; $apps = @()
# Check the packaged counterparts of our built-in System32 candidates before
# the inventory cap. Their signatures and package publishers still have to match.
$packages = @(Get-AppxPackage | Sort-Object { $_.Name -notin @('Microsoft.WindowsNotepad','Microsoft.Paint') })
foreach ($pkg in $packages) {
  if ($inspected -ge $limit) { $truncated = $true; break }
  $inspected++
  $m = Get-AppxPackageManifest $pkg
  if (-not $m) { continue }
  foreach ($app in @($m.Package.Applications.Application)) {
    if (-not $app.Executable -or -not $app.Id -or -not $pkg.InstallLocation) { continue }
    $exe = Join-Path $pkg.InstallLocation $app.Executable
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { continue }
    $apps += [pscustomobject]@{ packageFullName=[string]$pkg.PackageFullName; packageFamily=[string]$pkg.PackageFamilyName; applicationUserModelId=('{0}!{1}' -f $pkg.PackageFamilyName, $app.Id); packagePublisher=[string]$pkg.Publisher; executable=[string]$exe; displayName=[string]$app.DisplayName }
    if ($apps.Count -ge $appLimit) { $truncated = $true; break }
  }
  if ($apps.Count -ge $appLimit) { break }
}
[pscustomobject]@{ truncated = $truncated; inspected = $inspected; apps = @($apps) } | ConvertTo-Json -Compress -Depth 4
`;

function packagedSignatureScript(executables: readonly string[]): string {
  const list = executables.slice(0, 64).map((value) => `'${value.replaceAll("'", "''")}'`).join(",");
  return [
    `$paths = @(${list})`,
    "$out = foreach ($p in $paths) {",
    "  $sig = Get-AuthenticodeSignature -LiteralPath $p",
    "  $cert = $sig.SignerCertificate",
    "  [pscustomobject]@{ executable=$p; status=[string]$sig.Status; publisher=if ($null -eq $cert) { '' } else { [string]$cert.Subject }; signer=if ($null -eq $cert) { '' } else { [string]$cert.Thumbprint } }",
    "}",
    "$out | ConvertTo-Json -Compress -Depth 3",
  ].join("; ");
}

function runnerTimedOut(error: unknown): boolean {
  const value = error as { killed?: unknown; signal?: unknown; code?: unknown; message?: unknown } | undefined;
  return value?.killed === true || value?.signal === "SIGTERM" || value?.code === "ETIMEDOUT" || /timeout|timed out/iu.test(typeof value?.message === "string" ? value.message : "");
}

function logicalPackagedId(executable: string): string {
  const raw = path.win32.basename(executable, path.win32.extname(executable)).toLowerCase();
  return raw.replace(/[^a-z0-9._-]/gu, "-").replace(/^[^a-z0-9]+/u, "").slice(0, 64) || "app";
}

function withoutControlCharacters(value: string): string {
  let result = "";
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    result += code < 0x20 || code === 0x7f ? " " : character;
  }
  return result;
}

function packagedDisplayName(value: string, fallback: string): string {
  const cleaned = withoutControlCharacters(value.replace(/^ms-resource:\S*?\s*/iu, "")).replace(/\s+/gu, " ").trim();
  return (cleaned && !/^ms-resource:/iu.test(cleaned) ? cleaned : fallback).slice(0, 128);
}

/** Bounded generic discovery. Caps/timeouts are explicit; a rejection is counted, never hidden. */
export async function discoverPackagedLaunchCandidates(options: Readonly<{ runPowerShell?: (script: string) => Promise<string> }> = {}): Promise<PackagedDiscoveryResult> {
  const runPowerShell = options.runPowerShell ?? defaultPowerShellRunner;
  let envelope: PackagedDiscoveryEnvelope | undefined;
  try { envelope = parsePackagedDiscoveryQuery(await runPowerShell(PACKAGED_ENUMERATE_SCRIPT)); }
  catch (error) {
    const timedOut = runnerTimedOut(error);
    return Object.freeze({ candidates: [], truncated: true, rejected: 0, timedOut, status: timedOut ? "timeout" as const : "unavailable" as const, message: timedOut ? "packaged app discovery timed out" : "packaged app discovery failed" });
  }
  if (!envelope) return Object.freeze({ candidates: [], truncated: true, rejected: 0, timedOut: false, status: "unavailable" as const, message: "packaged app discovery returned an invalid envelope" });
  if (envelope.apps.length === 0) return Object.freeze({ candidates: [], truncated: envelope.truncated, rejected: 0, timedOut: false, status: envelope.truncated ? "truncated" as const : "complete" as const });
  let signatures: ReadonlyMap<string, PackagedSignature> | undefined;
  try { signatures = parsePackagedSignatureQuery(await runPowerShell(packagedSignatureScript(envelope.apps.map((app) => app.executable)))); }
  catch (error) {
    const timedOut = runnerTimedOut(error);
    return Object.freeze({ candidates: [], truncated: true, rejected: 0, timedOut, status: timedOut ? "timeout" as const : "unavailable" as const, message: timedOut ? "packaged signature verification timed out" : "packaged signature verification failed" });
  }
  const verified = signatures ?? new Map<string, PackagedSignature>();
  const candidates: LaunchCandidate[] = [];
  const used = new Set<string>();
  let rejected = 0;
  for (const app of envelope.apps) {
    const signature = verified.get(app.executable);
    if (!signature || signature.status !== "Valid" || signature.publisher !== app.packagePublisher || !signature.signer) { rejected++; continue; }
    const base = logicalPackagedId(app.executable);
    let id = base; let suffix = 2;
    while (used.has(id)) {
      const tail = "-" + suffix++;
      id = base.slice(0, 64 - tail.length) + tail;
    }
    used.add(id);
    candidates.push(Object.freeze({
      id, entryId: id, appId: base,
      displayName: packagedDisplayName(app.displayName, id),
      identityKind: "packaged" as const,
      packageFullName: app.packageFullName,
      packageFamily: app.packageFamily,
      applicationUserModelId: app.applicationUserModelId,
      packagePublisher: app.packagePublisher,
      packageIdentityDigest: packageIdentityDigest(app.packageFullName, app.packageFamily, app.applicationUserModelId, app.packagePublisher),
      publisher: signature.publisher,
      signer: signature.signer,
    }));
  }
  return Object.freeze({ candidates: Object.freeze(candidates), truncated: envelope.truncated, rejected, timedOut: false, status: envelope.truncated ? "truncated" as const : "complete" as const });
}

/** Resolve only the three named candidates from their known Win32 install roots.
 * A registered packaged candidate always replaces the classic System32 alias candidate;
 * the classic forwarder is never offered alongside it. */
export function resolveLaunchCandidates(options: Readonly<{ env?: NodeJS.ProcessEnv; exists?: (file: string) => boolean; packages?: readonly LaunchCandidate[]; aliases?: ReadonlyMap<string, LaunchCandidate> }> = {}): readonly LaunchCandidate[] {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const systemRoot = env.SystemRoot ?? "C:\\Windows";
  const packages = options.packages ?? [];
  const packagedAppIds = new Set(packages.map((candidate) => launchCandidateAppId(candidate)));
  const byEntry = new Map<string, LaunchCandidate>();
  const add = (candidate: LaunchCandidate): void => { const key = launchCandidateEntryId(candidate); if (!byEntry.has(key)) byEntry.set(key, Object.freeze({ ...candidate, entryId: key, appId: launchCandidateAppId(candidate) })); };
  for (const candidate of packages) add(candidate);
  const notepad = path.join(systemRoot, "System32", "notepad.exe");
  if (exists(notepad) && !packagedAppIds.has("notepad")) {
    const alias = options.aliases?.get(notepad) ?? options.aliases?.get(notepad.toLowerCase());
    if (alias) add(alias);
    else add({ id: "notepad-win32", entryId: "notepad-win32", appId: "notepad", displayName: "Notepad (classic)", executable: notepad });
  }
  const paint = path.join(systemRoot, "System32", "mspaint.exe");
  if (exists(paint) && !packagedAppIds.has("mspaint")) {
    const alias = options.aliases?.get(paint) ?? options.aliases?.get(paint.toLowerCase());
    if (alias) add(alias);
    else add({ id: "mspaint-win32", entryId: "mspaint-win32", appId: "mspaint", displayName: "Paint (classic)", executable: paint });
  }
  const codePaths: string[] = [];
  if (env.LOCALAPPDATA) codePaths.push(path.join(env.LOCALAPPDATA, "Programs", "Microsoft VS Code", "Code.exe"));
  for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"]]) {
    if (root) codePaths.push(path.join(root, "Microsoft VS Code", "Code.exe"));
  }
  const code = codePaths.find((executable) => exists(executable));
  if (code) add({ id: "code", entryId: "code", appId: "code", displayName: "VS Code", executable: code });
  return Object.freeze([...byEntry.values()]);
}

/** SHA-256 plus the Authenticode Subject/Thumbprint used by the catalog entry. */
export async function probeLaunchFile(executable: string, options: Readonly<{ runPowerShell?: (script: string) => Promise<string>; env?: NodeJS.ProcessEnv }> = {}): Promise<LaunchFileIdentity> {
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
  const alias = await probeExecutionAlias(executable, runPowerShell, options.env ?? process.env);
  if (!alias) await refusePackageImage(executable, runPowerShell);
  return Object.freeze({
    fileDigest,
    publisher: parsed.publisher,
    signer: parsed.signer,
    ...(alias ? { aliasForwarder: true, packageFullName: alias.packageFullName, packageFamily: alias.packageFamily, applicationUserModelId: alias.applicationUserModelId } : {}),
  });
}

/**
 * Bounded built-in trust anchors for host-resolved Win32 launches. A resolved
 * classic executable must carry a valid Authenticode publisher/signer AND match
 * the named app's trusted publisher anchor. Packaged apps are anchored on their
 * verified package identity (package full name/family/AUMID/publisher digest)
 * whose manifest signature was already verified by discovery.
 */
export const RESOLVED_LAUNCH_TRUST_ANCHORS: Readonly<Record<string, Readonly<{ publisher: RegExp }>>> = Object.freeze({
  notepad: Object.freeze({ publisher: /microsoft/iu }),
  mspaint: Object.freeze({ publisher: /microsoft/iu }),
  code: Object.freeze({ publisher: /microsoft/iu }),
});

function packagedIdentityFromCandidate(candidate: LaunchCandidate): LaunchPackageIdentity | undefined {
  if (!candidate.packageFullName || !candidate.packageFamily || !candidate.applicationUserModelId || !candidate.packagePublisher) return undefined;
  if (!PACKAGE_FULL_NAME.test(candidate.packageFullName) || !PACKAGE_FAMILY.test(candidate.packageFamily) || !AUMID.test(candidate.applicationUserModelId)) return undefined;
  if (!candidate.packagePublisher || candidate.packagePublisher.length > 512) return undefined;
  const publisher = candidate.publisher ?? candidate.packagePublisher;
  const signer = candidate.signer ?? "";
  const digest = candidate.packageIdentityDigest ?? packageIdentityDigest(candidate.packageFullName, candidate.packageFamily, candidate.applicationUserModelId, candidate.packagePublisher);
  if (!/^[a-f0-9]{64}$/u.test(digest)) return undefined;
  return Object.freeze({ packageFullName: candidate.packageFullName, packageFamily: candidate.packageFamily, applicationUserModelId: candidate.applicationUserModelId, packagePublisher: candidate.packagePublisher, packageIdentityDigest: digest, publisher, signer });
}

export type ResolvedLaunchIdentity = Readonly<{ kind: "packaged-identity" | "win32-authenticode"; publisher: string; signer: string; detail: string }>;

export type AutoLaunchResolution =
  | Readonly<{ ok: true; candidate: LaunchCandidate; identity: LaunchFileIdentity | LaunchPackageIdentity; trustAnchor: ResolvedLaunchIdentity }>
  | Readonly<{ ok: false; code: "LAUNCH_ENTRY_UNKNOWN" | "LAUNCH_APP_AMBIGUOUS" | "LAUNCH_PUBLISHER_UNTRUSTED" | "LAUNCH_ENTRY_NEEDS_REPAIR"; message: string }>;

const normalizedAppName = (value: unknown): string => typeof value === "string" ? value.trim().toLowerCase() : "";
function candidateMatchesApp(candidate: LaunchCandidate, requested: string): boolean {
  const names = [candidate.id, candidate.appId, candidate.displayName].map(normalizedAppName).filter(Boolean);
  if (names.includes(requested)) return true;
  if (candidate.executable) {
    const base = normalizedAppName(path.win32.basename(candidate.executable, path.win32.extname(candidate.executable)));
    if (base && base === requested) return true;
  }
  return false;
}
function candidateIdentityKey(candidate: LaunchCandidate): string {
  if (candidate.identityKind === "packaged" || candidate.packageFamily !== undefined || candidate.applicationUserModelId !== undefined) {
    return `pkg:${(candidate.packageIdentityDigest ?? `${candidate.packageFullName ?? ""}|${candidate.packageFamily ?? ""}|${candidate.applicationUserModelId ?? ""}`).toLowerCase()}`;
  }
  return `exe:${(candidate.executable ?? candidate.id).toLowerCase()}`;
}

/**
 * Operator-free local launch resolution. The model supplies only an app name; the host
 * inspects packaged inventory and named Win32 candidates, verifies each resolved identity
 * against the bounded trust anchor, and refuses ambiguous/duplicate names instead of
 * picking the first match. Reuses existing discovery/probe primitives only.
 */
export async function resolveInstalledAppLaunch(input: Readonly<{
  app: string;
  packagedCandidates?: readonly LaunchCandidate[];
  namedCandidates?: readonly LaunchCandidate[];
  probeFile?: (executable: string) => Promise<LaunchFileIdentity>;
  probePackaged?: (alias: AliasForwarder) => Promise<LaunchCandidate | undefined>;
}>): Promise<AutoLaunchResolution> {
  const requested = normalizedAppName(input?.app);
  if (!requested || requested.length > 128) return Object.freeze({ ok: false, code: "LAUNCH_ENTRY_UNKNOWN", message: "the app name is not a bounded identifier" });
  const probeFile = input.probeFile ?? ((executable: string) => probeLaunchFile(executable));
  const probePackaged = input.probePackaged ?? ((alias: AliasForwarder) => probePackagedLaunchIdentity(alias));
  const rawCandidates = [...(input.packagedCandidates ?? []), ...(input.namedCandidates ?? [])].filter((candidate) => candidate && typeof candidate === "object" && candidateMatchesApp(candidate, requested));
  // Deduplicate identical identities (for example the same package reported by both inventory and named candidates).
  const byIdentity = new Map<string, LaunchCandidate>();
  for (const candidate of rawCandidates) {
    const key = candidateIdentityKey(candidate);
    if (!byIdentity.has(key)) byIdentity.set(key, candidate);
  }
  if (byIdentity.size === 0) return Object.freeze({ ok: false, code: "LAUNCH_ENTRY_UNKNOWN", message: `no installed app matches ${requested}` });
  if (byIdentity.size > 1) return Object.freeze({ ok: false, code: "LAUNCH_APP_AMBIGUOUS", message: `more than one installed app identity matches ${requested}; refusing to pick one` });
  let candidate = [...byIdentity.values()][0]!;
  let identity: LaunchFileIdentity | LaunchPackageIdentity | undefined;
  if (candidate.identityKind === "packaged" || candidate.packageFamily !== undefined || candidate.applicationUserModelId !== undefined) {
    identity = packagedIdentityFromCandidate(candidate);
    if (!identity && candidate.packageFamily && candidate.applicationUserModelId) {
      const probed = await probePackaged({ alias: `${requested}.exe`, packageFullName: candidate.packageFullName ?? "", packageFamily: candidate.packageFamily, applicationUserModelId: candidate.applicationUserModelId }).catch(() => undefined);
      if (probed) { candidate = probed; identity = packagedIdentityFromCandidate(probed); }
    }
  } else if (candidate.executable) {
    try {
      const observed = await probeFile(candidate.executable);
      if (observed.aliasForwarder) {
        const probed = await probePackaged({ alias: path.basename(candidate.executable), packageFullName: observed.packageFullName ?? "", packageFamily: observed.packageFamily ?? "", applicationUserModelId: observed.applicationUserModelId ?? "" }).catch(() => undefined);
        if (probed) { candidate = probed; identity = packagedIdentityFromCandidate(probed); }
      } else identity = observed;
    } catch { identity = undefined; }
  }
  if (!identity) return Object.freeze({ ok: false, code: "LAUNCH_ENTRY_NEEDS_REPAIR", message: `could not auto-resolve a verified identity for ${requested}` });
  const packaged = candidate.identityKind === "packaged" || candidate.packageFamily !== undefined || candidate.applicationUserModelId !== undefined;
  if (packaged) {
    // A packaged identity is anchored only by its complete verified package fields and signer publisher.
    if (!("packageIdentityDigest" in identity) || !/^[a-f0-9]{64}$/u.test(identity.packageIdentityDigest) || !candidate.packageFullName || !candidate.packageFamily || !candidate.applicationUserModelId || !candidate.packagePublisher || !identity.publisher || identity.publisher !== candidate.packagePublisher) {
      return Object.freeze({ ok: false, code: "LAUNCH_PUBLISHER_UNTRUSTED", message: "the resolved packaged identity is incomplete or its signer does not match the package publisher" });
    }
    return Object.freeze({ ok: true, candidate, identity, trustAnchor: Object.freeze({ kind: "packaged-identity", publisher: identity.publisher, signer: identity.signer, detail: "verified package identity and matching Authenticode publisher" }) });
  }
  if (!("fileDigest" in identity) || !/^[a-f0-9]{64}$/u.test(identity.fileDigest) || !identity.publisher || !identity.signer) {
    return Object.freeze({ ok: false, code: "LAUNCH_ENTRY_NEEDS_REPAIR", message: "the resolved executable has no verified Authenticode identity" });
  }
  const logical = normalizedAppName(candidate.appId ?? candidate.id);
  const anchor = RESOLVED_LAUNCH_TRUST_ANCHORS[logical] ?? RESOLVED_LAUNCH_TRUST_ANCHORS[logical.replace(/-win32$/u, "")];
  if (!anchor || !anchor.publisher.test(identity.publisher)) {
    return Object.freeze({ ok: false, code: "LAUNCH_PUBLISHER_UNTRUSTED", message: "the resolved executable publisher is not in the bounded built-in trust anchor" });
  }
  return Object.freeze({ ok: true, candidate, identity, trustAnchor: Object.freeze({ kind: "win32-authenticode", publisher: identity.publisher, signer: identity.signer, detail: "valid Authenticode publisher matching the built-in app trust anchor" }) });
}

/** The exact catalog entry shape the human-admin validator accepts. */
export function buildLaunchCatalogEntry(candidate: LaunchCandidate, identity: LaunchFileIdentity | LaunchPackageIdentity, revision: number): AppPilotLaunchCatalogEntry {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("LAUNCH_CATALOG_REVISION_INVALID");
  const packaged = candidate.identityKind === "packaged" || candidate.packageFamily !== undefined || candidate.applicationUserModelId !== undefined;
  const entryId = launchCandidateEntryId(candidate);
  const appId = launchCandidateAppId(candidate);
  const displayName = typeof candidate.displayName === "string" ? withoutControlCharacters(candidate.displayName).replace(/\s+/gu, " ").trim().slice(0, 128) : "";
  if (packaged) {
    if (!("packageIdentityDigest" in identity) || candidate.executable !== undefined) throw new Error("LAUNCH_PACKAGE_IDENTITY_INVALID");
    if (!candidate.packageFamily || !candidate.applicationUserModelId || !identity.packagePublisher) throw new Error("LAUNCH_PACKAGE_IDENTITY_INVALID");
    return Object.freeze({
      id: entryId,
      revision,
      identityKind: "packaged" as const,
      descriptor: Object.freeze({ appId, kind: "registered-app" as const, packageFamily: candidate.packageFamily, applicationUserModelId: candidate.applicationUserModelId, publisher: identity.packagePublisher, args: Object.freeze([]) }),
      packageIdentityDigest: identity.packageIdentityDigest,
      ...(displayName ? { displayName } : {}),
      signature: Object.freeze({ mode: "authenticode" as const, publisher: identity.publisher, signer: identity.signer }),
    });
  }
  if (!candidate.executable || !("fileDigest" in identity)) throw new Error("LAUNCH_CLASSIC_IDENTITY_INVALID");
  return Object.freeze({
    id: entryId,
    revision,
    identityKind: "win32" as const,
    descriptor: Object.freeze({ appId, kind: "registered-app" as const, executable: candidate.executable, args: Object.freeze([]) }),
    executable: candidate.executable,
    fileDigest: identity.fileDigest,
    ...(displayName ? { displayName } : {}),
    signature: Object.freeze({ mode: "authenticode" as const, publisher: identity.publisher, signer: identity.signer }),
  });
}

/** Replace the logical app's entry (and any duplicate appId variants) with one repaired entry. */
export function replaceLaunchCatalogEntry(current: AppPilotLaunchCatalog, repaired: AppPilotLaunchCatalogEntry): readonly AppPilotLaunchCatalogEntry[] {
  return Object.freeze([...current.entries.filter((entry) => entry.id !== repaired.id && entry.descriptor.appId !== repaired.descriptor.appId), repaired]);
}

/** Pick the packaged candidate that belongs to one logical app; never the first unrelated package. */
export function selectPackagedCandidateForApp(candidates: readonly LaunchCandidate[], logical: string): LaunchCandidate | undefined {
  return candidates.find((candidate) => candidate.identityKind === "packaged" && (candidate.appId ?? candidate.id) === logical);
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
