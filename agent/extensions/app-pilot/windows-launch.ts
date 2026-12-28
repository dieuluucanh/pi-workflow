/**
 * Windows launch ports for the human-owned catalog.
 *
 * The model never supplies a path or arguments: the catalog entry is the whole
 * descriptor. This module only performs bounded Win32 process creation and
 * identity inspection; no shell is used for creation, and the stop path always
 * re-checks the exact pid/start-ticks lifetime.
 */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { probeLaunchFile, probePackagedLaunchIdentity, WINDOWS_SIGNATURE_IMPORT } from "./launch-candidates.ts";
import type { AppPilotLaunchCatalogEntry, LaunchObservedIdentity } from "./launch-catalog.ts";
import { LaunchCreateUncertain, type LaunchIdentityGuard, type LaunchProcessInspection, type LaunchProcessPort, type LaunchWindowRecord, type PackagedLaunchInspection, type PackagedLaunchPort } from "./launch-flow.ts";
import { probeLocalTargets, probeTargetIdentityOnWindows, probeWindowsForProcess } from "./target-identity.ts";

const execFileAsync = promisify(execFile);
const POWERSHELL = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  : "powershell.exe";
const POLL_MS = 250;
const WINDOW_WAIT_MS = 10_000;

let cachedSessionId: string | undefined;
/**
 * Real OS session id of the launcher process (not the terminal name). The catalog
 * check compares this with the created process's own SessionId; a name fallback is
 * never treated as a session proof.
 */
async function currentSessionId(): Promise<string> {
  if (cachedSessionId) return cachedSessionId;
  const stdout = await runPowerShell("[string](Get-Process -Id $PID).SessionId");
  if (!/^[0-9]{1,10}$/u.test(stdout)) throw new Error("LAUNCH_SESSION_UNVERIFIABLE");
  cachedSessionId = stdout;
  return stdout;
}

function escapePowerShell(value: string): string {
  return value.replaceAll("'", "''");
}

async function runPowerShell(script: string): Promise<string> {
  const { stdout } = await execFileAsync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { encoding: "utf8", timeout: 15_000 });
  return String(stdout).trim();
}

async function processStartTicks(processId: number): Promise<string | undefined> {
  try {
    const stdout = await runPowerShell(`$p = Get-Process -Id ${processId} -ErrorAction Stop; [string]$p.StartTime.ToUniversalTime().Ticks`);
    return /^[1-9][0-9]{0,19}$/u.test(stdout) ? stdout : undefined;
  } catch { return undefined; }
}

/** Shared process-lifetime query for the connect-undo owner identity. */
export async function windowsProcessStartTicks(processId: number): Promise<string | undefined> {
  if (!Number.isSafeInteger(processId) || processId < 1) return undefined;
  return processStartTicks(processId);
}

async function inspectProcess(processId: number): Promise<LaunchProcessInspection | undefined> {
  const script = [
    `$p = Get-Process -Id ${processId} -ErrorAction Stop`,
    "$image = $p.Path",
    "if ([string]::IsNullOrWhiteSpace($image)) { throw 'LAUNCH_IMAGE_UNREADABLE' }",
    "$hash = (Get-FileHash -LiteralPath $image -Algorithm SHA256).Hash.ToLowerInvariant()",
    WINDOWS_SIGNATURE_IMPORT,
    "$sig = Get-AuthenticodeSignature -LiteralPath $image",
    "$cert = $sig.SignerCertificate",
    "[pscustomobject]@{ processId = $p.Id; ticks = [string]$p.StartTime.ToUniversalTime().Ticks; imagePath = $image; fileDigest = $hash; session = [string]$p.SessionId; status = [string]$sig.Status; publisher = if ($null -eq $cert) { '' } else { [string]$cert.Subject }; signer = if ($null -eq $cert) { '' } else { [string]$cert.Thumbprint } } | ConvertTo-Json -Compress",
  ].join("; ");
  let parsed: any;
  try { parsed = JSON.parse(await runPowerShell(script)); } catch { return undefined; }
  if (!parsed || parsed.processId !== processId || typeof parsed.ticks !== "string" || !/^[1-9][0-9]{0,19}$/u.test(parsed.ticks) || typeof parsed.imagePath !== "string" || typeof parsed.fileDigest !== "string" || !/^[a-f0-9]{64}$/u.test(parsed.fileDigest)) return undefined;
  return Object.freeze({
    processId,
    processStartUtcTicks: parsed.ticks,
    imagePath: parsed.imagePath,
    fileDigest: parsed.fileDigest,
    authenticode: typeof parsed.publisher === "string" && parsed.publisher && typeof parsed.signer === "string" && parsed.signer ? Object.freeze({ valid: parsed.status === "Valid", publisher: parsed.publisher, signer: parsed.signer }) : null,
    sessionId: /^[0-9]{1,10}$/u.test(String(parsed.session)) ? String(parsed.session) : "",
    contained: true,
    elevated: false,
  });
}

function waitForReady(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error("LAUNCH_EXCLUSION_UNPROVABLE")); } }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (!settled && chunk.toString("utf8").includes("READY")) { settled = true; clearTimeout(timer); resolve(); }
    });
    child.once("error", (error) => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
    child.once("exit", () => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error("LAUNCH_EXCLUSION_UNPROVABLE")); } });
  });
}

/** Real Win32 identity guard: canonical image hash + Authenticode + a FileShare.Read hold. */
export function createWindowsLaunchIdentityGuard(): LaunchIdentityGuard {
  return Object.freeze({
    async openIdentity(entry: AppPilotLaunchCatalogEntry): Promise<LaunchObservedIdentity> {
      const identity = await probeLaunchFile(entry.executable!);
      return Object.freeze({
        descriptor: entry.descriptor,
        executable: entry.executable,
        fileDigest: identity.fileDigest,
        ...(identity.aliasForwarder ? { aliasForwarder: true } : {}),
        ...(identity.packageFullName ? { packageFullName: identity.packageFullName } : {}),
        ...(identity.packageFamily ? { packageFamily: identity.packageFamily } : {}),
        ...(identity.applicationUserModelId ? { applicationUserModelId: identity.applicationUserModelId } : {}),
        authenticode: Object.freeze({ valid: true, publisher: identity.publisher, signer: identity.signer }),
        elevated: false,
        sessionId: await currentSessionId(),
      });
    },
    async holdExclusion(entry: AppPilotLaunchCatalogEntry) {
      const script = `$f = [System.IO.File]::Open('${escapePowerShell(entry.executable!)}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read); [Console]::Out.WriteLine('READY'); [Console]::In.ReadLine() | Out-Null; $f.Dispose()`;
      const child = spawn(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
      try {
        await waitForReady(child, 5_000);
      } catch (error) {
        child.kill();
        throw error;
      }
      return Object.freeze({
        proof: `file-hold:${entry.fileDigest}`,
        release: async () => { child.stdin.end(); await new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill(); }); },
      });
    },
  });
}

/** Bounded child-exit proof; true only when the OS reported the exit. */
async function awaitChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(child.exitCode !== null || child.signalCode !== null), timeoutMs);
    child.once("exit", () => { clearTimeout(timer); resolve(true); });
  });
}

/** Real Win32 process port: no-shell creation, exact lifetime inspection, bounded window wait. */
export function createWindowsLaunchProcessPort(): LaunchProcessPort {
  const created = new Map<number, { ticks: string; child: ChildProcess }>();
  return Object.freeze({
    async create(request: Readonly<{ executable: string; args: readonly string[]; appId: string; packageFamily?: string }>) {
      if (request.packageFamily !== undefined) throw new Error("LAUNCH_BACKEND_UNAVAILABLE: packaged launch is deferred");
      const child = spawn(request.executable, [...request.args], { shell: false, windowsHide: false, detached: false, stdio: "ignore" });
      const processId = child.pid;
      // A failed spawn emits an asynchronous error even when pid is undefined.
      child.once("error", () => { /* creation/exit is corroborated independently below */ });
      if (!processId) throw new Error("LAUNCH_CREATE_FAILED");
      const ticks = await (async (): Promise<string | undefined> => {
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt > 0) await new Promise<void>((resolve) => { setTimeout(resolve, 100); });
          if (child.exitCode !== null || child.signalCode !== null) break;
          const value = await processStartTicks(processId);
          if (child.exitCode !== null || child.signalCode !== null) break;
          if (value) return value;
        }
        return undefined;
      })();
      if (!ticks) {
        let delivery: "created-and-stopped" | "created-cleanup-uncertain" = "created-cleanup-uncertain";
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill();
          if (await awaitChildExit(child, 2_000)) delivery = "created-and-stopped";
        } catch { /* keep uncertain */ }
        throw new LaunchCreateUncertain(delivery);
      }
      created.set(processId, { ticks, child });
      return Object.freeze({ processId, processStartUtcTicks: ticks });
    },
    async inspect(processId: number) {
      const inspection = await inspectProcess(processId);
      if (!inspection) return undefined;
      const expected = created.get(processId)?.ticks;
      return Object.freeze({ ...inspection, contained: expected === inspection.processStartUtcTicks });
    },
    async windows(processId: number): Promise<readonly LaunchWindowRecord[]> {
      const deadline = Date.now() + WINDOW_WAIT_MS;
      let probeFailure: string | undefined;
      for (;;) {
        const probed = await probeWindowsForProcess(processId).catch((error: unknown) => ({ ok: false as const, code: "TARGET_PROBE_UNAVAILABLE", message: error instanceof Error ? error.message : "probe failed" }));
        if (probed.ok && probed.value.windows.length) {
          return Object.freeze(probed.value.windows.map((window) => Object.freeze({ windowHandle: window.windowHandle, visible: true, processId, processStartUtcTicks: probed.value.processStartTime, ...(probed.value.executable ? { executable: probed.value.executable } : {}), ...(probed.value.packageFamily ? { packageFamily: probed.value.packageFamily } : {}), ...(probed.value.applicationUserModelId ? { applicationUserModelId: probed.value.applicationUserModelId } : {}) })));
        }
        if (!probed.ok) probeFailure = probed.code;
        if (Date.now() >= deadline) {
          // A malformed/unavailable probe is not the same fact as an app with no window.
          if (probeFailure) throw new Error(`LAUNCH_WINDOW_PROBE_FAILED: ${probeFailure}`);
          return Object.freeze([]);
        }
        await new Promise<void>((resolve) => { setTimeout(resolve, POLL_MS); });
      }
    },
    async stop(processId: number, processStartUtcTicks: string) {
      const owned = created.get(processId);
      if (!owned || owned.ticks !== processStartUtcTicks) throw new Error("LAUNCH_STOP_IDENTITY_MISMATCH");
      if (owned.child.exitCode === null && owned.child.signalCode === null) owned.child.kill();
    },
    async running(entry: AppPilotLaunchCatalogEntry) {
      if (!entry.executable) return undefined;
      let records: readonly unknown[];
      // Even if the classic query fails, an independent packaged window probe
      // can still prove that the operator should attach instead of relaunching.
      try { records = await probeTargetIdentityOnWindows({ executable: entry.executable }); } catch { records = []; }
      // One app may own several processes (Electron/Office). Aggregate their windows instead
      // of letting a window-less sibling hide the instance that owns the real window.
      let first: Readonly<{ processId: number; processStartUtcTicks: string }> | undefined;
      let windowCount = 0;
      for (const record of Array.isArray(records) ? records : []) {
        if (!record || typeof record !== "object") continue;
        const row = record as Record<string, unknown>;
        if (!Number.isSafeInteger(row.processId) || (row.processId as number) < 1) continue;
        if (typeof row.processStartTime !== "string" || !/^[1-9][0-9]{0,19}$/u.test(row.processStartTime)) continue;
        if (!first) first = { processId: row.processId as number, processStartUtcTicks: row.processStartTime };
        windowCount += Array.isArray(row.windows) ? row.windows.length : 0;
      }
      if (first) return Object.freeze({ ...first, windowCount });
      // System32 launchers can exit immediately after delegating to a Store app.
      // This is only a reason to request a separate attach. It never transfers
      // the launch grant, process ownership or stop rights to the other PID.
      const app = entry.descriptor.appId;
      const family = app === "notepad" ? "Microsoft.WindowsNotepad_8wekyb3d8bbwe"
        : app === "mspaint" ? "Microsoft.Paint_8wekyb3d8bbwe" : undefined;
      if (!family || !process.env.SystemRoot ||
          entry.executable.toLowerCase() !== path.win32.join(process.env.SystemRoot, "System32", app + ".exe").toLowerCase()) return undefined;
      const inventory = await probeLocalTargets();
      if (!inventory.ok) return undefined;
      const matches = inventory.value.filter(row => row.kind === "packaged" && row.appId === app &&
        row.packageFamily === family && row.applicationUserModelId === family + "!App");
      const match = matches[0];
      return match ? { processId: match.processId, processStartUtcTicks: match.processStartUtcTicks, windowCount: matches.length } : undefined;
    },
    async proveStopped(processId: number, processStartUtcTicks: string) {
      // A failed signature or image query cannot establish that a process exited.
      const owned = created.get(processId);
      return !!owned && owned.ticks === processStartUtcTicks && await awaitChildExit(owned.child, 2_000);
    },
  });
}

const PACKAGE_IDENTITY_PINVOKE = String.raw`
if (-not ('AppPilotProcessIdentity' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class AppPilotProcessIdentity {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
  public static extern int GetApplicationUserModelId(IntPtr hProcess, ref uint applicationUserModelIdLength, StringBuilder applicationUserModelId);
}
'@
}
`;

const PACKAGED_ACTIVATION_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
if (-not ('AppPilotActivation' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IApplicationActivationManager {
  [PreserveSig]
  int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appUserModelId, [MarshalAs(UnmanagedType.LPWStr)] string arguments, int options, out uint processId);
}
public static class AppPilotActivation {
  public static uint Activate(string aumid) {
    var manager = (IApplicationActivationManager)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")));
    uint pid; int hr = manager.ActivateApplication(aumid, null, 0, out pid);
    if (hr != 0) Marshal.ThrowExceptionForHR(hr);
    return pid;
  }
}
'@
}
$before = [DateTime]::UtcNow.Ticks
$id = [AppPilotActivation]::Activate($env:APP_PILOT_PACKAGE_AUMID)
$p = Get-Process -Id $id -ErrorAction Stop
[pscustomobject]@{ processId = $id; ticks = [string]$p.StartTime.ToUniversalTime().Ticks; preexisting = ($p.StartTime.ToUniversalTime().Ticks -le $before) } | ConvertTo-Json -Compress
`;

/** Pure parser for the packaged "existing instance" query. */
export function parseRunningQuery(text: string): Readonly<{ processId: number; processStartUtcTicks: string }> | undefined {
  if (typeof text !== "string" || !text.trim()) return undefined;
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!Number.isSafeInteger(parsed?.processId) || parsed.processId < 1 || typeof parsed.ticks !== "string" || !/^[1-9][0-9]{0,19}$/u.test(parsed.ticks)) return undefined;
  return Object.freeze({ processId: parsed.processId, processStartUtcTicks: parsed.ticks });
}

/** Pure parser for the pid/ticks/image-path query used by stop/proveStopped. */
export function parseInspectProcessQuery(text: string, processId: number): Readonly<{ processId: number; processStartUtcTicks: string; imagePath: string }> | undefined {
  if (typeof text !== "string" || !text.trim()) return undefined;
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!parsed || parsed.processId !== processId || typeof parsed.ticks !== "string" || !/^[1-9][0-9]{0,19}$/u.test(parsed.ticks) || typeof parsed.imagePath !== "string" || !parsed.imagePath) return undefined;
  return Object.freeze({ processId, processStartUtcTicks: parsed.ticks, imagePath: parsed.imagePath });
}

/** Pure parser for the package/family/publisher inspection (no process AUMID is claimed). */
export function parseInspectQuery(text: string, processId: number, entry: AppPilotLaunchCatalogEntry, contained: boolean): PackagedLaunchInspection | undefined {
  if (typeof text !== "string" || !text.trim()) return undefined;
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!parsed || parsed.processId !== processId || typeof parsed.ticks !== "string" || !/^[1-9][0-9]{0,19}$/u.test(parsed.ticks)) return undefined;
  if (typeof parsed.packageFullName !== "string" || typeof parsed.packageFamily !== "string" || typeof parsed.packagePublisher !== "string") return undefined;
  if (parsed.packageFamily !== entry.descriptor.packageFamily || parsed.packagePublisher !== entry.descriptor.publisher) return undefined;
  if (typeof parsed.applicationUserModelId !== "string" || parsed.applicationUserModelId !== entry.descriptor.applicationUserModelId) return undefined;
  if (entry.signature.mode !== "authenticode" || parsed.status !== "Valid" ||
      parsed.publisher !== entry.signature.publisher || parsed.signer !== entry.signature.signer) return undefined;
  return Object.freeze({
    processId,
    processStartUtcTicks: parsed.ticks,
    packageFullName: parsed.packageFullName,
    packageFamily: parsed.packageFamily,
    packagePublisher: parsed.packagePublisher,
    authenticode: typeof parsed.publisher === "string" && parsed.publisher && typeof parsed.signer === "string" && parsed.signer ? Object.freeze({ valid: parsed.status === "Valid", publisher: parsed.publisher, signer: parsed.signer }) : null,
    sessionId: /^[0-9]{1,10}$/u.test(String(parsed.session)) ? String(parsed.session) : "",
    contained,
    elevated: false,
  });
}

/** Pure, package-free process re-inspection for stop/proveStopped. */
async function inspectPackagedProcess(processId: number): Promise<Readonly<{ processId: number; processStartUtcTicks: string; imagePath: string }> | undefined> {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$p = Get-Process -Id ${processId} -ErrorAction SilentlyContinue`,
    "if (-not $p) { return }",
    "$path = $p.Path",
    "if ([string]::IsNullOrWhiteSpace($path)) { throw 'LAUNCH_PACKAGE_QUERY_FAILED' }",
    "[pscustomobject]@{ processId = $p.Id; ticks = [string]$p.StartTime.ToUniversalTime().Ticks; imagePath = $path } | ConvertTo-Json -Compress",
  ].join("; ");
  try {
    const text = await runPowerShell(script);
    if (!String(text).trim()) return undefined;
    const parsed = parseInspectProcessQuery(text, processId);
    if (!parsed) throw new Error("LAUNCH_PACKAGE_QUERY_FAILED");
    return parsed;
  } catch {
    throw Object.assign(new Error("LAUNCH_PACKAGE_QUERY_FAILED"), { code: "LAUNCH_PACKAGE_QUERY_FAILED" });
  }
}

/** Real packaged activation port: source-fixed COM activation, no shell:AppsFolder fallback. */
export function createWindowsPackagedLaunchPort(): PackagedLaunchPort {
  const created = new Map<number, string>();
  return Object.freeze({
    async running(entry: AppPilotLaunchCatalogEntry) {
      const aumid = entry.descriptor.applicationUserModelId;
      const family = entry.descriptor.packageFamily;
      if (!aumid || !family) throw new Error("LAUNCH_PACKAGED_IDENTITY");
      // AUMIDs may also be held by a non-window COM surrogate (dllhost).
      // Only the registered application image counts as the running app.
      const script = [
        "$ErrorActionPreference = 'Stop'",
        PACKAGE_IDENTITY_PINVOKE,
        `$aumid = '${escapePowerShell(aumid)}'`,
        `$pkg = Get-AppxPackage | Where-Object { $_.PackageFamilyName -eq '${escapePowerShell(family)}' } | Select-Object -First 1`,
        "$manifest = Get-AppxPackageManifest $pkg",
        "$app = @($manifest.Package.Applications.Application) | Where-Object { ('{0}!{1}' -f $pkg.PackageFamilyName, $_.Id) -eq $aumid } | Select-Object -First 1",
        "if (-not $app.Executable) { throw 'LAUNCH_PACKAGED_IDENTITY' }",
        "$image = Join-Path $pkg.InstallLocation $app.Executable",
        "$found = @()",
        "foreach ($p in @(Get-Process)) {",
        "  try {",
        "    $sb = [System.Text.StringBuilder]::new(256)",
        "    $len = [uint32]256",
        "    $hr = [AppPilotProcessIdentity]::GetApplicationUserModelId($p.Handle, [ref]$len, $sb)",
        "    if ($hr -eq 0 -and $sb.ToString() -ieq $aumid -and $p.Path -ieq $image) { $found += $p }",
        "  } catch { }",
        "}",
        "if ($found.Count -gt 0) { $p = $found | Sort-Object StartTime | Select-Object -First 1; [pscustomobject]@{ processId = $p.Id; ticks = [string]$p.StartTime.ToUniversalTime().Ticks; instances = $found.Count } | ConvertTo-Json -Compress }",
      ].join("; ");
      let text: string;
      try { text = await runPowerShell(script); } catch { throw Object.assign(new Error("LAUNCH_PACKAGE_QUERY_FAILED"), { code: "LAUNCH_PACKAGE_QUERY_FAILED" }); }
      return parseRunningQuery(text);
    },
    async windowCount(entry: AppPilotLaunchCatalogEntry, identity: Readonly<{ processId: number; processStartUtcTicks: string }>) {
      const aumid = entry.descriptor.applicationUserModelId;
      const family = entry.descriptor.packageFamily;
      if (!aumid || !family) return undefined;
      if (!Number.isSafeInteger(identity?.processId) || identity.processId < 1 || typeof identity.processStartUtcTicks !== "string" || !/^[1-9][0-9]{0,19}$/u.test(identity.processStartUtcTicks)) return undefined;
      // One exact lifetime probe; never the bounded window wait used for a created child.
      const probed = await probeWindowsForProcess(identity.processId).catch(() => undefined);
      if (!probed || !probed.ok) return undefined;
      // No record for the pid or different start ticks: identity is not proved, so never zero.
      if (probed.value.processStartTime !== identity.processStartUtcTicks) return undefined;
      if (probed.value.windows.length > 0) return probed.value.windows.length;
      // One aggregate inventory call. Each candidate is one window (the shape has no windows field).
      const inventory = await probeLocalTargets().catch(() => undefined);
      if (!inventory) return undefined;
      if (!inventory.ok) return inventory.code === "NO_ELIGIBLE_TARGETS" ? 0 : undefined;
      // A row for the exact pid with different start ticks means the identity changed.
      if (inventory.value.some((row) => row.processId === identity.processId && row.processStartUtcTicks !== identity.processStartUtcTicks)) return undefined;
      // The exact pid owns no window here, so every matching row is another instance window.
      return inventory.value.filter((row) => row.processId !== identity.processId && row.packageFamily === family && row.applicationUserModelId === aumid).length;
    },
    async activate(entry: AppPilotLaunchCatalogEntry) {
      const aumid = entry.descriptor.applicationUserModelId;
      const family = entry.descriptor.packageFamily;
      if (!aumid || !family) throw new Error("LAUNCH_PACKAGED_IDENTITY");
      const verified = await probePackagedLaunchIdentity({ alias: entry.descriptor.appId + ".exe", packageFullName: "", packageFamily: family, applicationUserModelId: aumid });
      if (!verified || verified.packageIdentityDigest !== entry.packageIdentityDigest || entry.signature.mode !== "authenticode" ||
          verified.publisher !== entry.signature.publisher || verified.signer !== entry.signature.signer) throw new Error("LAUNCH_PACKAGED_IDENTITY");
      let stdout: string;
      try {
        const result = await execFileAsync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PACKAGED_ACTIVATION_SCRIPT], { encoding: "utf8", timeout: 15_000, env: { ...process.env, APP_PILOT_PACKAGE_AUMID: aumid } });
        stdout = String(result.stdout).trim();
      } catch { throw new Error("LAUNCH_CREATE_UNCERTAIN"); }
      let parsed: any;
      try { parsed = JSON.parse(stdout); } catch { throw new Error("LAUNCH_CREATE_UNCERTAIN"); }
      if (!Number.isSafeInteger(parsed?.processId) || parsed.processId < 1 || typeof parsed.ticks !== "string" || !/^[1-9][0-9]{0,19}$/u.test(parsed.ticks)) throw new Error("LAUNCH_CREATE_UNCERTAIN");
      if (parsed.preexisting === true) throw new Error("LAUNCH_HANDOFF_REQUIRES_ATTACH");
      if (parsed.preexisting !== false) throw new Error("LAUNCH_CREATE_UNCERTAIN");
      created.set(parsed.processId, parsed.ticks);
      return Object.freeze({ processId: parsed.processId, processStartUtcTicks: parsed.ticks });
    },
    async inspect(entry: AppPilotLaunchCatalogEntry, processId: number) {
      const family = entry.descriptor.packageFamily;
      if (!family) return undefined;
      const script = [
        "$ErrorActionPreference = 'Stop'",
        PACKAGE_IDENTITY_PINVOKE,
        `$p = Get-Process -Id ${processId} -ErrorAction Stop`,
        "$path = $p.Path",
        "if ([string]::IsNullOrWhiteSpace($path)) { throw 'LAUNCH_PACKAGED_IDENTITY' }",
        "$sb = [System.Text.StringBuilder]::new(256)",
        "$len = [uint32]256",
        "$hr = [AppPilotProcessIdentity]::GetApplicationUserModelId($p.Handle, [ref]$len, $sb)",
        "if ($hr -ne 0) { throw 'LAUNCH_PACKAGED_IDENTITY' }",
        `$pkg = Get-AppxPackage | Where-Object { $_.PackageFamilyName -eq '${escapePowerShell(family)}' } | Select-Object -First 1`,
        "if (-not $pkg) { throw 'LAUNCH_PACKAGED_IDENTITY' }",
        WINDOWS_SIGNATURE_IMPORT,
        "$sig = Get-AuthenticodeSignature -LiteralPath $path",
        "$cert = $sig.SignerCertificate",
        "[pscustomobject]@{ processId = $p.Id; ticks = [string]$p.StartTime.ToUniversalTime().Ticks; imagePath = $path; applicationUserModelId = $sb.ToString(); packageFullName = [string]$pkg.PackageFullName; packageFamily = [string]$pkg.PackageFamilyName; packagePublisher = [string]$pkg.Publisher; session = [string]$p.SessionId; status = [string]$sig.Status; publisher = if ($null -eq $cert) { '' } else { [string]$cert.Subject }; signer = if ($null -eq $cert) { '' } else { [string]$cert.Thumbprint } } | ConvertTo-Json -Compress",
      ].join("; ");
      let text: string;
      try { text = await runPowerShell(script); } catch { return undefined; }
      let ticks = "";
      try { ticks = String(JSON.parse(text || "{}").ticks ?? ""); } catch { return undefined; }
      return parseInspectQuery(text, processId, entry, created.get(processId) === ticks);
    },
    async windows(processId: number): Promise<readonly LaunchWindowRecord[]> {
      const deadline = Date.now() + WINDOW_WAIT_MS;
      let probeFailure: string | undefined;
      for (;;) {
        const probed = await probeWindowsForProcess(processId).catch((error: unknown) => ({ ok: false as const, code: "TARGET_PROBE_UNAVAILABLE", message: error instanceof Error ? error.message : "probe failed" }));
        if (probed.ok && probed.value.windows.length) return Object.freeze(probed.value.windows.map((window) => Object.freeze({ windowHandle: window.windowHandle, visible: true, processId, processStartUtcTicks: probed.value.processStartTime, ...(probed.value.executable ? { executable: probed.value.executable } : {}), ...(probed.value.packageFamily ? { packageFamily: probed.value.packageFamily } : {}), ...(probed.value.applicationUserModelId ? { applicationUserModelId: probed.value.applicationUserModelId } : {}) })));
        if (!probed.ok) probeFailure = probed.code;
        if (Date.now() >= deadline) { if (probeFailure) throw new Error(`LAUNCH_WINDOW_PROBE_FAILED: ${probeFailure}`); return Object.freeze([]); }
        await new Promise<void>((resolve) => { setTimeout(resolve, POLL_MS); });
      }
    },
    async stop(processId: number, processStartUtcTicks: string) {
      let current: Readonly<{ processId: number; processStartUtcTicks: string; imagePath: string }> | undefined;
      if (created.get(processId) !== processStartUtcTicks) throw new Error("LAUNCH_STOP_IDENTITY_MISMATCH");
      try { current = await inspectPackagedProcess(processId); } catch { return; }
      if (!current) return;
      if (current.processStartUtcTicks !== processStartUtcTicks) throw new Error("LAUNCH_STOP_IDENTITY_MISMATCH");
      process.kill(processId);
    },
    async proveStopped(processId: number, processStartUtcTicks: string) {
      try {
        const current = await inspectPackagedProcess(processId);
        return !current || current.processStartUtcTicks !== processStartUtcTicks;
      } catch { return false; }
    },
  });
}
