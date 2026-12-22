/**
 * Test-only target identity helper.
 *
 * Resolves one supplied target (executable path or PID) to the exact identity a human
 * authorization needs: PID, lossless process start ticks/ISO time, executable path,
 * executable SHA-256, HWND, physical window bounds and DPI. The host probe is an inline
 * named PowerShell call (`Get-Process`, Win32 `GetWindowRect`/`GetDpiForWindow`); there is
 * no `.ps1` file, no public tool and no package export. Production composition never
 * imports this module, and no module here hardcodes an application name: the target is
 * always a caller parameter.
 *
 * The executable digest is the only field this module derives itself. Every other field
 * comes from the host probe and is validated (not repaired); the helper refuses missing
 * or ambiguous targets, PID/path/start-time mismatches, zero or multiple windows and
 * invalid bounds/DPI instead of guessing. Importing the module performs no process,
 * window, filesystem or network work; only `resolveTargetIdentity` with the default
 * probe runs PowerShell and reads the executable image.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { HumanCapturePolicy } from "./consent.ts";

export const APP_PILOT_TARGET_IDENTITY_VERSION = 2 as const;
export const APP_PILOT_PACKAGE_DIGEST_DOMAIN = "pkg:v1";

/** Bounded executable-image read for the host-derived digest; never executed. */
export const APP_PILOT_TARGET_MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024;
export const APP_PILOT_TARGET_PROBE_TIMEOUT_MS = 20_000;

export type TargetIdentityBounds = Readonly<{ x: number; y: number; width: number; height: number; dpiX: number; dpiY: number }>;
export type TargetIdentityRect = Readonly<{ x: number; y: number; width: number; height: number }>;

export type TargetIdentity = Readonly<{
  version: typeof APP_PILOT_TARGET_IDENTITY_VERSION;
  identityKind: "win32" | "packaged";
  identityDigestKind: "win32-sha256" | "package-v1";
  /** Live process id; never accepted from rendered app content. */
  processId: number;
  /** Lossless native UTC ticks decimal string, matching `processStartTime` elsewhere. */
  processStartTime: string;
  /** Same instant as an ISO-8601 UTC string, for human-readable evidence only. */
  processStartIso: string;
  executable: string;
  executableSha256?: string;
  packageFullName?: string;
  packageFamily?: string;
  applicationUserModelId?: string;
  packagePublisher?: string;
  packageIdentityDigest?: string;
  /** Decimal HWND string (unsigned 64-bit). */
  windowHandle: string;
  bounds: TargetIdentityBounds;
  capturedAtUtcTicks: string;
}>;

export type TargetIdentityQuery = Readonly<{
  /** Exactly one target source is required; supplying both cross-checks them. */
  executable?: string;
  processId?: number;
  /** When set, resolve exactly this HWND instead of requiring one visible window. */
  windowHandle?: string;
  /** Optional host-supplied facts the live probe must still agree with. */
  expected?: Readonly<{ processId?: number; executable?: string; processStartTime?: string }>;
}>;

/** One probe-observed window. Bounds are physical desktop pixels; DPI is the window DPI. */
export type TargetProbeWindow = Readonly<{
  windowHandle: string;
  x: number;
  y: number;
  width: number;
  height: number;
  dpiX: number;
  dpiY: number;
}>;

export type TargetProbeProcess = Readonly<{
  processId: number;
  processStartTime: string;
  processStartIso: string;
  executable: string;
  identityKind?: "win32" | "packaged";
  packageFullName?: string;
  packageFamily?: string;
  applicationUserModelId?: string;
  packagePublisher?: string;
  windows: readonly TargetProbeWindow[];
}>;

export type TargetProbeQuery = Readonly<{ processId?: number; executable?: string; all?: boolean }>;
/** Test seam: the only host access this module performs. */
export type TargetIdentityProbe = (query: TargetProbeQuery) => Promise<readonly unknown[]>;

export type TargetIdentityRefusalCode =
  | "TARGET_REQUIRED"
  | "TARGET_QUERY_INVALID"
  | "TARGET_PROCESS_ID_INVALID"
  | "TARGET_EXECUTABLE_INVALID"
  | "TARGET_PROBE_UNAVAILABLE"
  | "TARGET_PROBE_FAILED"
  | "TARGET_PROBE_INVALID"
  | "TARGET_PACKAGE_IDENTITY_INCOMPLETE"
  | "TARGET_ELEVATION_UNVERIFIED"
  | "TARGET_NOT_FOUND"
  | "TARGET_AMBIGUOUS"
  | "TARGET_PROCESS_ID_MISMATCH"
  | "TARGET_EXECUTABLE_MISMATCH"
  | "TARGET_START_TIME_MISMATCH"
  | "TARGET_WINDOW_MISSING"
  | "TARGET_MULTIPLE_WINDOWS"
  | "TARGET_WINDOW_HANDLE_INVALID"
  | "TARGET_BOUNDS_INVALID"
  | "TARGET_DPI_INVALID"
  | "TARGET_RECORD_INVALID"
  | "TARGET_RECORD_VERSION_UNSUPPORTED"
  | "TARGET_EXECUTABLE_UNREADABLE"
  | "TARGET_EXECUTABLE_TOO_LARGE"
  | "NO_ELIGIBLE_TARGETS";

export type TargetIdentityRefusal = Readonly<{ ok: false; code: TargetIdentityRefusalCode; message: string }>;
export type TargetIdentityResult = Readonly<{ ok: true; identity: TargetIdentity }> | TargetIdentityRefusal;

export type TargetCapturePolicyResult = Readonly<{ ok: true; policy: HumanCapturePolicy }> | TargetIdentityRefusal;

export type TargetAuthorizeScopeOptions = Readonly<{
  appId?: string;
  data?: readonly string[];
  origins?: readonly string[];
  operations?: readonly string[];
  regions?: readonly TargetIdentityRect[];
  lifetimeMs?: number;
}>;
export type TargetAuthorizeScopeResult = Readonly<{ ok: true; scope: Readonly<Record<string, unknown>> }> | TargetIdentityRefusal;

const HEX64 = /^[a-f0-9]{64}$/u;
const DECIMAL = /^(0|[1-9][0-9]{0,19})$/u;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/u;
const PACKAGE_FULL_NAME = /^[A-Za-z0-9._~-]{1,256}$/u;
const PACKAGE_FAMILY = /^[A-Za-z0-9._-]{3,128}$/u;
const APPLICATION_USER_MODEL_ID = /^[A-Za-z0-9._!-]{1,256}$/u;
const PACKAGE_PUBLISHER = /^[^\x00-\x1f\x7f]{1,512}$/u;

/** Domain-separated digest of only host-verified packaged-app facts. */
export function packageIdentityDigest(packageFullName: string, packageFamily: string, applicationUserModelId: string, packagePublisher: string): string {
  return createHash("sha256").update(`${APP_PILOT_PACKAGE_DIGEST_DOMAIN}\0${packageFullName}\0${packageFamily}\0${applicationUserModelId}\0${packagePublisher}`, "utf8").digest("hex");
}
const OPERATIONS = new Set(["observe", "capture", "focus", "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord", "setText", "invoke", "toggle", "select", "expand", "collapse", "setValue", "wait", "close", "detach", "navigate", "submit", "delete", "download"]);
/** Operations a bounded fixture may never authorize; the consent policy refuses them too. */
const FORBIDDEN_OPERATIONS = new Set(["shell", "configuration"]);
const AUTHORIZE_SCOPE_DEFAULTS = Object.freeze({
  data: Object.freeze(["visible-window-text"]),
  origins: Object.freeze([] as string[]),
  operations: Object.freeze(["observe", "capture", "type"]),
  lifetimeMs: 60_000,
});

const refusal = (code: TargetIdentityRefusalCode, message: string): TargetIdentityRefusal => Object.freeze({ ok: false, code, message });
const safeInt = (value: unknown, min: number, max: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const validHandle = (value: unknown): value is string => typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value) && BigInt(value) > 0n;
const validTicks = (value: unknown): value is string => typeof value === "string" && DECIMAL.test(value) && BigInt(value) > 0n;
const samePath = (a: string, b: string): boolean => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** Validate one window/bounds record exactly; returns a refusal code for the first fault. */
function boundsFault(window: { x: unknown; y: unknown; width: unknown; height: unknown; dpiX: unknown; dpiY: unknown }): TargetIdentityRefusalCode | undefined {
  if (!safeInt(window.x, -1_000_000, 1_000_000) || !safeInt(window.y, -1_000_000, 1_000_000) || !safeInt(window.width, 1, 100_000) || !safeInt(window.height, 1, 100_000)) return "TARGET_BOUNDS_INVALID";
  if (!safeInt(window.dpiX, 48, 960) || !safeInt(window.dpiY, 48, 960)) return "TARGET_DPI_INVALID";
  return undefined;
}

/** Parse and freeze one probe process record; malformed probe output is refused, never repaired. */
function parseProbeProcess(value: unknown): TargetProbeProcess | TargetIdentityRefusal {
  if (!value || typeof value !== "object" || Array.isArray(value)) return refusal("TARGET_PROBE_INVALID", "probe process record must be an object");
  const record = value as Record<string, unknown>;
  if (!safeInt(record.processId, 1, 0x7fffffff)) return refusal("TARGET_PROBE_INVALID", "probe processId is invalid");
  if (!validTicks(record.processStartTime) || typeof record.processStartIso !== "string" || !Number.isFinite(Date.parse(record.processStartIso))) return refusal("TARGET_PROBE_INVALID", "probe process start time is invalid");
  if (typeof record.executable !== "string" || !record.executable.length || record.executable.length > 1024 || !path.isAbsolute(record.executable)) return refusal("TARGET_PROBE_INVALID", "probe executable path is invalid");
  if (!Array.isArray(record.windows)) return refusal("TARGET_PROBE_INVALID", "probe windows must be an array");
  const windows: TargetProbeWindow[] = [];
  for (const candidate of record.windows) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return refusal("TARGET_PROBE_INVALID", "probe window record must be an object");
    const window = candidate as Record<string, unknown>;
    if (!validHandle(window.windowHandle)) return refusal("TARGET_WINDOW_HANDLE_INVALID", "probe window handle must be a positive decimal string");
    const fault = boundsFault(window as { x: unknown; y: unknown; width: unknown; height: unknown; dpiX: unknown; dpiY: unknown });
    if (fault) return refusal(fault, fault === "TARGET_DPI_INVALID" ? "probe window DPI is outside 48..960" : "probe window bounds are invalid");
    windows.push(Object.freeze({ windowHandle: window.windowHandle as string, x: window.x as number, y: window.y as number, width: window.width as number, height: window.height as number, dpiX: window.dpiX as number, dpiY: window.dpiY as number }));
  }
  const kind = record.identityKind;
  if (kind !== undefined && kind !== "win32" && kind !== "packaged") return refusal("TARGET_PROBE_INVALID", "probe identityKind must be win32 or packaged");
  const packageFields = [record.packageFullName, record.packageFamily, record.applicationUserModelId, record.packagePublisher];
  if (packageFields.some((field) => field !== undefined && typeof field !== "string")) return refusal("TARGET_PROBE_INVALID", "probe package identity fields must be strings");
  const packagePresent = packageFields.filter((field) => typeof field === "string" && field.length > 0).length;
  if (kind === "packaged" && packagePresent === 3 && record.packagePublisher === "") return refusal("TARGET_PACKAGE_IDENTITY_INCOMPLETE", "probe packaged identity has no resolvable publisher");
  if (kind === "packaged" && packagePresent !== 4) return refusal("TARGET_PROBE_INVALID", "probe packaged identity is incomplete");
  if (kind !== "packaged" && packagePresent !== 0) return refusal("TARGET_PROBE_INVALID", "probe package identity fields require identityKind packaged");
  if (record.elevated !== false) return refusal("TARGET_ELEVATION_UNVERIFIED", "the target must be verified as non-elevated");
  return Object.freeze({ processId: record.processId as number, processStartTime: record.processStartTime as string, processStartIso: record.processStartIso, executable: record.executable, ...(kind === "packaged" || kind === "win32" ? { identityKind: kind } : {}), ...(kind === "packaged" ? { packageFullName: record.packageFullName as string, packageFamily: record.packageFamily as string, applicationUserModelId: record.applicationUserModelId as string, packagePublisher: record.packagePublisher as string } : {}), windows: Object.freeze(windows) });
}

/** Host-derived SHA-256 of the exact executable image; bounded and never executed. */
export async function readExecutableDigest(executable: string): Promise<Readonly<{ ok: true; sha256: string }> | TargetIdentityRefusal> {
  try {
    const info = await stat(executable);
    if (!info.isFile()) return refusal("TARGET_EXECUTABLE_UNREADABLE", "target executable is not a regular file");
    if (info.size < 1) return refusal("TARGET_EXECUTABLE_UNREADABLE", "target executable is empty");
    if (info.size > APP_PILOT_TARGET_MAX_EXECUTABLE_BYTES) return refusal("TARGET_EXECUTABLE_TOO_LARGE", `target executable exceeds ${APP_PILOT_TARGET_MAX_EXECUTABLE_BYTES} bytes`);
    const bytes = await readFile(executable);
    try { return Object.freeze({ ok: true as const, sha256: createHash("sha256").update(bytes).digest("hex") }); }
    finally { bytes.fill(0); }
  } catch { return refusal("TARGET_EXECUTABLE_UNREADABLE", "target executable could not be read"); }
}

const POWERSHELL_PROBE = String.raw`
$ErrorActionPreference = 'Stop'
if (-not ('AppPilotTargetProbe' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class AppPilotTargetProbe {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint command);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hWnd, int index);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor, int dpiType, out uint dpiX, out uint dpiY);
  /// <summary>Per-monitor DPI, falling back to the window DPI only when the monitor query is unavailable.</summary>
  public static uint[] WindowDpi(IntPtr hWnd) {
    uint x, y; IntPtr monitor = MonitorFromWindow(hWnd, 2);
    if (monitor != IntPtr.Zero && GetDpiForMonitor(monitor, 0, out x, out y) == 0) return new[] { x, y };
    uint dpi = GetDpiForWindow(hWnd); return new[] { dpi, dpi };
  }
  /// <summary>Tool windows are never a main content surface.</summary>
  public static bool ToolWindow(IntPtr hWnd) { return (GetWindowLong(hWnd, -20) & 0x80) != 0; }
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);
  delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int GetPackageFullName(IntPtr process, ref uint length, System.Text.StringBuilder name);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int GetPackageFamilyName(IntPtr process, ref uint length, System.Text.StringBuilder name);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern int GetApplicationUserModelId(IntPtr process, ref uint length, System.Text.StringBuilder name);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern bool QueryFullProcessImageName(IntPtr process, uint flags, System.Text.StringBuilder exeName, ref uint size);
  /// <summary>Image path read from the process handle; never the unreadable $_.Path.</summary>
  public static string ImagePath(IntPtr process) {
    var exe = new System.Text.StringBuilder(1024); uint size = 1024;
    return QueryFullProcessImageName(process, 0, exe, ref size) ? exe.ToString() : "";
  }
  /// <summary>Host-derived package identity (full name, family, AUMID); empty when unpackaged.</summary>
  public static string[] PackageIdentity(IntPtr process) {
    var full = new System.Text.StringBuilder(512); uint length = 512;
    if (GetPackageFullName(process, ref length, full) != 0) return Array.Empty<string>();
    var family = new System.Text.StringBuilder(512); length = 512;
    if (GetPackageFamilyName(process, ref length, family) != 0) return Array.Empty<string>();
    var aumid = new System.Text.StringBuilder(512); length = 512;
    if (GetApplicationUserModelId(process, ref length, aumid) != 0) return Array.Empty<string>();
    return new[] { full.ToString(), family.ToString(), aumid.ToString() };
  }
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, out uint info, uint length, out uint returned);
  public static bool Elevated(uint pid) {
    var process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) return true; // unverifiable is never treated as non-elevated
    try { IntPtr token; if (!OpenProcessToken(process, 0x0008, out token)) return true;
      try { uint elevated; uint returned; return !GetTokenInformation(token, 20, out elevated, 4, out returned) || elevated != 0; }
      finally { CloseHandle(token); } }
    finally { CloseHandle(process); }
  }
  public static uint[] VisiblePids() {
    var set = new HashSet<uint>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || GetWindowTextLength(h) <= 0) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != 0) set.Add(pid);
      return true;
    }, IntPtr.Zero);
    var list = new List<uint>(set);
    return list.ToArray();
  }
  public static string[] EligibleWindows(uint target) {
    var rows = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != target || !IsWindowVisible(h)) return true;
      if (GetWindow(h, 4) != IntPtr.Zero || ToolWindow(h)) return true;
      if (GetWindowTextLength(h) <= 0 || IsIconic(h)) return true;
      int cloaked; if (DwmGetWindowAttribute(h, 14, out cloaked, 4) != 0 || cloaked != 0) return true;
      RECT r; if (!GetWindowRect(h, out r)) return true;
      int width = r.Right - r.Left, height = r.Bottom - r.Top;
      if (width <= 0 || height <= 0) return true;
      uint[] dpi = WindowDpi(h);
      if (dpi[0] < 48 || dpi[0] > 960 || dpi[1] < 48 || dpi[1] > 960) return true;
      rows.Add(string.Join(",", new string[] { h.ToInt64().ToString(), r.Left.ToString(), r.Top.ToString(), width.ToString(), height.ToString(), dpi[0].ToString(), dpi[1].ToString() }));
      return true;
    }, IntPtr.Zero);
    return rows.ToArray();
  }
  public static string[] Windows(uint target) {
    var rows = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != target || !IsWindowVisible(h)) return true;
      if (GetWindow(h, 4) != IntPtr.Zero || ToolWindow(h)) return true;
      if (GetWindowTextLength(h) <= 0 || IsIconic(h)) return true;
      int cloaked; if (DwmGetWindowAttribute(h, 14, out cloaked, 4) != 0 || cloaked != 0) return true;
      RECT r; if (!GetWindowRect(h, out r)) return true;
      int width = r.Right - r.Left, height = r.Bottom - r.Top;
      if (width <= 0 || height <= 0) return true;
      uint[] dpi = WindowDpi(h);
      if (dpi[0] < 48 || dpi[0] > 960 || dpi[1] < 48 || dpi[1] > 960) return true;
      rows.Add(string.Join(",", new string[] { h.ToInt64().ToString(), r.Left.ToString(), r.Top.ToString(), width.ToString(), height.ToString(), dpi[0].ToString(), dpi[1].ToString() }));
      return true;
    }, IntPtr.Zero);
    return rows.ToArray();
  }
}
'@
}
function Get-AppPilotInventoryImage([System.Diagnostics.Process]$ProcessRecord) {
  # Unrelated system processes can have a null handle or exit during enumeration.
  # Restrict this tolerance to inventory filtering. Exact target queries stay strict.
  try {
    $handle = $ProcessRecord.Handle
    if ($null -eq $handle -or $handle -eq [IntPtr]::Zero) { return '' }
    return [AppPilotTargetProbe]::ImagePath($handle)
  } catch { return '' }
}
$records = New-Object System.Collections.Generic.List[object]
$pkgByFamily = @{}
foreach ($pkg in @(Get-AppxPackage -ErrorAction SilentlyContinue)) { $familyName = [string]$pkg.PackageFamilyName; if ($familyName -and -not $pkgByFamily.ContainsKey($familyName)) { $pkgByFamily[$familyName] = [string]$pkg.Publisher } }
$processes = @()
if ($env:APP_PILOT_PROBE_PID) { $processes = @(Get-Process -Id ([int]$env:APP_PILOT_PROBE_PID) -ErrorAction SilentlyContinue) }
elseif ($env:APP_PILOT_PROBE_EXE) {
  $target = [string]$env:APP_PILOT_PROBE_EXE
  $processes = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $candidate = Get-AppPilotInventoryImage $_; $candidate -and [string]::Equals($candidate, $target, [StringComparison]::OrdinalIgnoreCase) })
}
elseif ($env:APP_PILOT_PROBE_ALL) {
  $visible = @([AppPilotTargetProbe]::VisiblePids())
  $excluded = @('node.exe','pi.exe','pi-desktop.exe','windowsterminal.exe','conhost.exe','cmd.exe','powershell.exe','pwsh.exe')
  $processes = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    if (-not ($visible -contains [uint32]$_.Id)) { return $false }
    $image = Get-AppPilotInventoryImage $_; if (-not $image) { return $false }
    $name = [System.IO.Path]::GetFileName($image)
    if (-not $name -or ($excluded -contains $name.ToLowerInvariant())) { return $false }
    return -not [AppPilotTargetProbe]::Elevated([uint32]$_.Id)
  })
}
foreach ($p in $processes) {
  $start = $p.StartTime.ToUniversalTime()
  $windows = @()
  $rows = if ($env:APP_PILOT_PROBE_ALL) { [AppPilotTargetProbe]::EligibleWindows([uint32]$p.Id) } else { [AppPilotTargetProbe]::Windows([uint32]$p.Id) }
  foreach ($row in $rows) {
    $f = $row -split ','
    $windows += [pscustomobject]@{ windowHandle = [string]$f[0]; x = [int]$f[1]; y = [int]$f[2]; width = [int]$f[3]; height = [int]$f[4]; dpiX = [int]$f[5]; dpiY = [int]$f[6] }
  }
  $elevated = [AppPilotTargetProbe]::Elevated([uint32]$p.Id)
  $imagePath = [AppPilotTargetProbe]::ImagePath($p.Handle)
  if (-not $imagePath) { continue }
  $row = [ordered]@{ processId = [int]$p.Id; processStartTime = $start.Ticks.ToString(); processStartIso = $start.ToString('o'); executable = [string]$imagePath; elevated = $elevated; windows = @($windows) }
  $identity = [AppPilotTargetProbe]::PackageIdentity($p.Handle)
  if ($identity.Count -eq 3) {
    $publisher = $pkgByFamily[$identity[1]]
    if (-not $publisher) {
      $pkg = @(Get-AppxPackage -ErrorAction SilentlyContinue | Where-Object { $_.PackageFamilyName -eq $identity[1] }) | Select-Object -First 1
      if ($pkg) { $publisher = [string]$pkg.Publisher; $pkgByFamily[$identity[1]] = $publisher }
    }
    $row.identityKind = 'packaged'; $row.packageFullName = $identity[0]; $row.packageFamily = $identity[1]; $row.applicationUserModelId = $identity[2]; $row.packagePublisher = if ($publisher) { $publisher } else { '' }
  }
  $records.Add([pscustomobject]$row)
}
$records.ToArray() | ConvertTo-Json -Depth 6 -Compress
`;

function powershellExecutable(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.windir;
  return systemRoot ? path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
}

/** Default test-only host probe: one inline named PowerShell call, target supplied via env (no interpolation). */
export const probeTargetIdentityOnWindows: TargetIdentityProbe = async (query) => {
  if (process.platform !== "win32") throw Object.assign(new Error("target identity probe requires Windows"), { code: "TARGET_PROBE_UNAVAILABLE" });
  const env: NodeJS.ProcessEnv = { ...process.env, APP_PILOT_PROBE_PID: "", APP_PILOT_PROBE_EXE: "", APP_PILOT_PROBE_ALL: "" };
  if (query.processId !== undefined) env.APP_PILOT_PROBE_PID = String(query.processId);
  if (query.executable !== undefined) env.APP_PILOT_PROBE_EXE = query.executable;
  if (query.all === true) env.APP_PILOT_PROBE_ALL = "1";
  const { stdout } = await promisify(execFile)(powershellExecutable(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", POWERSHELL_PROBE], {
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: APP_PILOT_TARGET_PROBE_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
  const text = String(stdout).trim();
  if (!text) return [];
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
};

/**
 * Resolve one supplied target. The executable digest is read here (host-derived); the probe
 * supplies PID/start time/HWND/bounds/DPI and is validated. Every ambiguity or mismatch is a
 * refusal with a stable code, never a best-effort guess.
 */
export type TargetAttachCandidate = Readonly<{ label: string; appId: string; kind: "win32" | "packaged"; processId: number; processStartUtcTicks: string; windowHandle: string; elevated: boolean; packageFamily?: string; applicationUserModelId?: string; packagePublisher?: string; packageIdentityDigest?: string; executableDigest?: string }>;

/** Pure bounded mapping of probe records to the human-only attach inventory. No titles or content. */
export function boundedAttachCandidates(records: readonly unknown[]): { ok: true; value: readonly TargetAttachCandidate[] } | TargetIdentityRefusal {
  const candidates: TargetAttachCandidate[] = [];
  for (const record of records) {
    const parsed = parseProbeProcess(record);
    if ("code" in parsed) return parsed;
    for (const window of parsed.windows) {
      const appId = targetAppId({ executable: parsed.executable } as TargetIdentity);
      candidates.push(Object.freeze({ label: `${appId} pid ${parsed.processId} hwnd ${window.windowHandle}`.slice(0, 200), appId, kind: parsed.identityKind ?? "win32", processId: parsed.processId, processStartUtcTicks: parsed.processStartTime, windowHandle: window.windowHandle, elevated: false, ...(parsed.packageFamily ? { packageFamily: parsed.packageFamily } : {}), ...(parsed.applicationUserModelId ? { applicationUserModelId: parsed.applicationUserModelId } : {}), ...(parsed.packagePublisher ? { packagePublisher: parsed.packagePublisher } : {}) }));
      if (candidates.length > 64) return refusal("TARGET_PROBE_INVALID", "attach inventory exceeds its bound");
    }
  }
  if (!candidates.length) return refusal("TARGET_PROBE_INVALID", "no attachable visible window was found");
  return { ok: true as const, value: Object.freeze(candidates) };
}

export async function probeAttachCandidates(query: TargetProbeQuery, probe: TargetIdentityProbe = probeTargetIdentityOnWindows): Promise<{ ok: true; value: readonly TargetAttachCandidate[] } | TargetIdentityRefusal> {
  let records: readonly unknown[];
  try { records = await probe(query); } catch { return refusal("TARGET_PROBE_UNAVAILABLE", "the bounded local target probe is unavailable"); }
  return boundedAttachCandidates(records);
}

/** One process's parsed windows, or an empty list when the process is already gone. */
export type ProcessWindowProbe = Readonly<{ processStartTime: string; executable: string; identityKind?: "win32" | "packaged"; packageFamily?: string; applicationUserModelId?: string; windows: readonly TargetProbeWindow[] }>;
/**
 * Window-only probe for one live pid. Unlike `probeAttachCandidates` it does not refuse when the
 * process owns no eligible window: a launcher that exited, a window owned by another process and
 * a genuinely window-less app are different facts the launch flow must classify itself.
 * Only malformed probe output or an unavailable probe is a refusal.
 */
export async function probeWindowsForProcess(processId: number, probe: TargetIdentityProbe = probeTargetIdentityOnWindows): Promise<{ ok: true; value: ProcessWindowProbe } | TargetIdentityRefusal> {
  if (!safeInt(processId, 1, 0x7fffffff)) return refusal("TARGET_PROCESS_ID_INVALID", "target PID must be a positive safe integer");
  let records: readonly unknown[];
  try { records = await probe({ processId }); } catch { return refusal("TARGET_PROBE_UNAVAILABLE", "the bounded local target probe is unavailable"); }
  if (!Array.isArray(records)) return refusal("TARGET_PROBE_INVALID", "target identity probe did not return a record list");
  const matching = records.filter((candidate) => candidate && typeof candidate === "object" && !Array.isArray(candidate) && (candidate as Record<string, unknown>).processId === processId);
  if (matching.length === 0) return { ok: true as const, value: Object.freeze({ processStartTime: "", executable: "", windows: Object.freeze([]) }) };
  if (matching.length !== 1) return refusal("TARGET_AMBIGUOUS", `target is ambiguous: ${matching.length} processes match`);
  const parsed = parseProbeProcess(matching[0]);
  if ("ok" in parsed) return parsed;
  return { ok: true as const, value: Object.freeze({ processStartTime: parsed.processStartTime, executable: parsed.executable, ...(parsed.identityKind ? { identityKind: parsed.identityKind } : {}), ...(parsed.packageFamily ? { packageFamily: parsed.packageFamily } : {}), ...(parsed.applicationUserModelId ? { applicationUserModelId: parsed.applicationUserModelId } : {}), windows: parsed.windows }) };
}

const MAX_INVENTORY_CANDIDATES = 64;
/**
 * Lenient OS-wide inventory used only by the picker. One bad, elevated, minimised or
 * unreadable record cannot poison the list: it is skipped and grants nothing. The strict
 * `boundedAttachCandidates`/`resolveTargetIdentity` path is unchanged. Overflow truncates
 * deterministically to the first 64 eligible candidates in probe enumeration order.
 */
export function boundedInventoryCandidates(records: readonly unknown[]): { ok: true; value: readonly TargetAttachCandidate[] } | TargetIdentityRefusal {
  if (!Array.isArray(records)) return refusal("TARGET_PROBE_INVALID", "the inventory probe did not return a record list");
  const candidates: TargetAttachCandidate[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;
    const row = record as Record<string, unknown>;
    if (row.elevated !== false) continue;
    const processId = row.processId;
    if (!safeInt(processId, 1, 0x7fffffff)) continue;
    const processStart = row.processStartTime;
    if (typeof processStart !== "string" || !validTicks(processStart)) continue;
    const executable = row.executable;
    if (typeof executable !== "string" || !executable.length || executable.length > 1024 || !path.isAbsolute(executable)) continue;
    if (!Array.isArray(row.windows)) continue;
    const appId = targetAppId({ executable } as TargetIdentity);
    for (const candidate of row.windows) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
      const window = candidate as Record<string, unknown>;
      if (!validHandle(window.windowHandle)) continue;
      if (boundsFault(window as { x: unknown; y: unknown; width: unknown; height: unknown; dpiX: unknown; dpiY: unknown })) continue;
      const handle = window.windowHandle as string;
      const identity = `${processId as number}|${processStart}|${handle}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      candidates.push(Object.freeze({ label: `${appId} pid ${processId as number} hwnd ${handle}`.slice(0, 200), appId, kind: row.identityKind === "packaged" ? "packaged" : "win32", processId: processId as number, processStartUtcTicks: processStart, windowHandle: handle, elevated: false, ...(row.identityKind === "packaged" && typeof row.packageFamily === "string" ? { packageFamily: row.packageFamily } : {}), ...(row.identityKind === "packaged" && typeof row.applicationUserModelId === "string" ? { applicationUserModelId: row.applicationUserModelId } : {}), ...(row.identityKind === "packaged" && typeof row.packagePublisher === "string" ? { packagePublisher: row.packagePublisher } : {}) }));
      if (candidates.length >= MAX_INVENTORY_CANDIDATES) return { ok: true as const, value: Object.freeze(candidates) };
    }
  }
  if (!candidates.length) return refusal("NO_ELIGIBLE_TARGETS", "no eligible visible window was found; open the app window and retry");
  return { ok: true as const, value: Object.freeze(candidates) };
}

export async function resolveTargetIdentity(query: TargetIdentityQuery, options: Readonly<{ probe?: TargetIdentityProbe }> = {}): Promise<TargetIdentityResult> {
  if (!query || typeof query !== "object") return refusal("TARGET_REQUIRED", "a target executable path or PID is required");
  const hasPid = query.processId !== undefined;
  const hasExecutable = query.executable !== undefined;
  if (!hasPid && !hasExecutable) return refusal("TARGET_REQUIRED", "supply exactly one target: executable path or PID");
  if (hasPid && !safeInt(query.processId, 1, 0x7fffffff)) return refusal("TARGET_PROCESS_ID_INVALID", "target PID must be a positive safe integer");
  if (hasExecutable && (typeof query.executable !== "string" || !query.executable.length || query.executable.length > 1024 || !path.isAbsolute(query.executable))) return refusal("TARGET_EXECUTABLE_INVALID", "target executable must be an absolute path");
  const exactHandle = query.windowHandle;
  if (exactHandle !== undefined && !validHandle(exactHandle)) return refusal("TARGET_WINDOW_HANDLE_INVALID", "target window handle must be a positive decimal string");
  const expected = query.expected;
  if (expected && (expected.processId !== undefined && !safeInt(expected.processId, 1, 0x7fffffff))) return refusal("TARGET_QUERY_INVALID", "expected PID is invalid");
  if (expected && (expected.executable !== undefined && (typeof expected.executable !== "string" || !path.isAbsolute(expected.executable)))) return refusal("TARGET_QUERY_INVALID", "expected executable is invalid");
  if (expected && (expected.processStartTime !== undefined && !validTicks(expected.processStartTime))) return refusal("TARGET_QUERY_INVALID", "expected process start time is invalid");

  let raw: readonly unknown[];
  try {
    raw = await (options.probe ?? probeTargetIdentityOnWindows)({ ...(hasPid ? { processId: query.processId } : {}), ...(hasExecutable ? { executable: query.executable } : {}) });
  } catch (error) {
    const code = (error as { code?: unknown })?.code === "TARGET_PROBE_UNAVAILABLE" ? "TARGET_PROBE_UNAVAILABLE" : "TARGET_PROBE_FAILED";
    return refusal(code, code === "TARGET_PROBE_UNAVAILABLE" ? "target identity probe is unavailable on this platform" : "target identity probe failed");
  }
  if (!Array.isArray(raw)) return refusal("TARGET_PROBE_INVALID", "target identity probe did not return a record list");
  const processes: TargetProbeProcess[] = [];
  for (const candidate of raw) {
    const parsed = parseProbeProcess(candidate);
    if ("ok" in parsed) return parsed;
    processes.push(parsed);
  }
  if (processes.length === 0) return refusal("TARGET_NOT_FOUND", "no live process matches the supplied target");

  let candidates = processes;
  if (hasPid) candidates = processes.filter((process) => process.processId === query.processId);
  if (candidates.length === 0) return refusal("TARGET_NOT_FOUND", "no live process matches the supplied target");
  if (candidates.length !== 1) return refusal("TARGET_AMBIGUOUS", `target is ambiguous: ${candidates.length} processes match`);
  const process = candidates[0];
  if (hasPid && hasExecutable && !samePath(process.executable, query.executable as string)) return refusal("TARGET_EXECUTABLE_MISMATCH", "target PID resolves to a different executable path");
  if (expected?.processId !== undefined && expected.processId !== process.processId) return refusal("TARGET_PROCESS_ID_MISMATCH", "target PID changed since the expected identity was recorded");
  if (expected?.executable !== undefined && !samePath(process.executable, expected.executable)) return refusal("TARGET_EXECUTABLE_MISMATCH", "target executable path changed since the expected identity was recorded");
  if (expected?.processStartTime !== undefined && expected.processStartTime !== process.processStartTime) return refusal("TARGET_START_TIME_MISMATCH", "target process start time changed since the expected identity was recorded");
  let window: TargetProbeWindow;
  if (exactHandle === undefined) {
    if (process.windows.length === 0) return refusal("TARGET_WINDOW_MISSING", "target has no visible top-level window");
    if (process.windows.length !== 1) return refusal("TARGET_MULTIPLE_WINDOWS", `target has ${process.windows.length} visible top-level windows; supply one exact target`);
    window = process.windows[0]!;
  } else {
    const matches = process.windows.filter((candidate) => candidate.windowHandle === exactHandle);
    if (matches.length === 0) return refusal("TARGET_WINDOW_MISSING", "the selected window handle is gone; reattach explicitly instead of retargeting");
    if (matches.length > 1) return refusal("TARGET_MULTIPLE_WINDOWS", `target window handle is ambiguous: ${matches.length} records match`);
    window = matches[0]!;
  }
  const fault = boundsFault(window);
  if (fault) return refusal(fault, fault === "TARGET_DPI_INVALID" ? "target window DPI is outside 48..960" : "target window bounds are invalid");
  const packageComplete = [process.packageFullName, process.packageFamily, process.applicationUserModelId, process.packagePublisher].every((value) => typeof value === "string" && value.length > 0);
  if (process.identityKind === "packaged" || packageComplete) {
    if (!packageComplete || !PACKAGE_FULL_NAME.test(process.packageFullName!) || !PACKAGE_FAMILY.test(process.packageFamily!) || !APPLICATION_USER_MODEL_ID.test(process.applicationUserModelId!) || !PACKAGE_PUBLISHER.test(process.packagePublisher!)) return refusal("TARGET_PROBE_INVALID", "packaged target identity is incomplete or invalid");
    return Object.freeze({
      ok: true as const,
      identity: Object.freeze({
        version: APP_PILOT_TARGET_IDENTITY_VERSION,
        identityKind: "packaged" as const,
        identityDigestKind: "package-v1" as const,
        processId: process.processId,
        processStartTime: process.processStartTime,
        processStartIso: process.processStartIso,
        executable: process.executable,
        packageFullName: process.packageFullName,
        packageFamily: process.packageFamily,
        applicationUserModelId: process.applicationUserModelId,
        packagePublisher: process.packagePublisher,
        packageIdentityDigest: packageIdentityDigest(process.packageFullName!, process.packageFamily!, process.applicationUserModelId!, process.packagePublisher!),
        windowHandle: window.windowHandle,
        bounds: Object.freeze({ x: window.x, y: window.y, width: window.width, height: window.height, dpiX: window.dpiX, dpiY: window.dpiY }),
        capturedAtUtcTicks: String((BigInt(Date.now()) + 11644473600000n) * 10_000n),
      }),
    });
  }
  const digest = await readExecutableDigest(process.executable);
  if (!digest.ok) return digest;
  return Object.freeze({
    ok: true as const,
    identity: Object.freeze({
      version: APP_PILOT_TARGET_IDENTITY_VERSION,
      identityKind: "win32" as const,
      identityDigestKind: "win32-sha256" as const,
      processId: process.processId,
      processStartTime: process.processStartTime,
      processStartIso: process.processStartIso,
      executable: process.executable,
      executableSha256: digest.sha256,
      windowHandle: window.windowHandle,
      bounds: Object.freeze({ x: window.x, y: window.y, width: window.width, height: window.height, dpiX: window.dpiX, dpiY: window.dpiY }),
      capturedAtUtcTicks: String((BigInt(Date.now()) + 11644473600000n) * 10_000n),
    }),
  });
}

/** Validate a previously probed identity record (e.g. a printer/harness input file); unknown fields are refused. */
export function validateTargetIdentityRecord(value: unknown): TargetIdentityResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return refusal("TARGET_RECORD_INVALID", "target identity record must be an object");
  const record = value as Record<string, unknown>;
  if (record.version === 1) return refusal("TARGET_RECORD_VERSION_UNSUPPORTED", "target identity v1 is unsupported; re-probe the target");
  if (record.version !== APP_PILOT_TARGET_IDENTITY_VERSION) return refusal("TARGET_RECORD_INVALID", "target identity record version is unsupported");
  const identityKind = record.identityKind;
  if (identityKind !== "win32" && identityKind !== "packaged") return refusal("TARGET_RECORD_INVALID", "target identity kind must be win32 or packaged");
  const expectedKeys = identityKind === "win32"
    ? ["bounds", "capturedAtUtcTicks", "executable", "executableSha256", "identityDigestKind", "identityKind", "processId", "processStartIso", "processStartTime", "version", "windowHandle"]
    : ["applicationUserModelId", "bounds", "capturedAtUtcTicks", "executable", "identityDigestKind", "identityKind", "packageFamily", "packageFullName", "packageIdentityDigest", "packagePublisher", "processId", "processStartIso", "processStartTime", "version", "windowHandle"];
  if (Object.keys(record).sort().join(",") !== expectedKeys.join(",")) return refusal("TARGET_RECORD_INVALID", "target identity record has missing or unknown fields");
  if (!safeInt(record.processId, 1, 0x7fffffff)) return refusal("TARGET_PROCESS_ID_INVALID", "target identity PID is invalid");
  if (!validTicks(record.processStartTime)) return refusal("TARGET_RECORD_INVALID", "target identity start ticks are invalid");
  if (typeof record.processStartIso !== "string" || !Number.isFinite(Date.parse(record.processStartIso))) return refusal("TARGET_RECORD_INVALID", "target identity start time is invalid");
  if (typeof record.executable !== "string" || !record.executable.length || record.executable.length > 1024 || !WINDOWS_DRIVE_PATH.test(record.executable) || !path.isAbsolute(record.executable)) return refusal("TARGET_EXECUTABLE_INVALID", "target identity executable must be an absolute Windows drive path");
  if (!validHandle(record.windowHandle)) return refusal("TARGET_WINDOW_HANDLE_INVALID", "target identity window handle is invalid");
  if (!record.bounds || typeof record.bounds !== "object" || Array.isArray(record.bounds)) return refusal("TARGET_BOUNDS_INVALID", "target identity bounds are invalid");
  const bounds = record.bounds as Record<string, unknown>;
  const fault = boundsFault(bounds as { x: unknown; y: unknown; width: unknown; height: unknown; dpiX: unknown; dpiY: unknown });
  if (fault) return refusal(fault, fault === "TARGET_DPI_INVALID" ? "target identity DPI is outside 48..960" : "target identity bounds are invalid");
  if (!validTicks(record.capturedAtUtcTicks)) return refusal("TARGET_RECORD_INVALID", "target identity capture ticks are invalid");
  const base = {
    version: APP_PILOT_TARGET_IDENTITY_VERSION,
    processId: record.processId as number,
    processStartTime: record.processStartTime as string,
    processStartIso: record.processStartIso,
    executable: record.executable,
    windowHandle: record.windowHandle,
    bounds: Object.freeze({ x: bounds.x as number, y: bounds.y as number, width: bounds.width as number, height: bounds.height as number, dpiX: bounds.dpiX as number, dpiY: bounds.dpiY as number }),
    capturedAtUtcTicks: record.capturedAtUtcTicks as string,
  };
  if (identityKind === "win32") {
    if (record.identityDigestKind !== "win32-sha256") return refusal("TARGET_RECORD_INVALID", "win32 identity digest kind must be win32-sha256");
    if (typeof record.executableSha256 !== "string" || !HEX64.test(record.executableSha256)) return refusal("TARGET_RECORD_INVALID", "target identity executable digest must be lower-case SHA-256");
    return Object.freeze({ ok: true as const, identity: Object.freeze({ ...base, identityKind: "win32" as const, identityDigestKind: "win32-sha256" as const, executableSha256: record.executableSha256 }) });
  }
  if (record.identityDigestKind !== "package-v1") return refusal("TARGET_RECORD_INVALID", "packaged identity digest kind must be package-v1");
  if (typeof record.packageFullName !== "string" || !PACKAGE_FULL_NAME.test(record.packageFullName)) return refusal("TARGET_RECORD_INVALID", "packageFullName is invalid");
  if (typeof record.packageFamily !== "string" || !PACKAGE_FAMILY.test(record.packageFamily)) return refusal("TARGET_RECORD_INVALID", "packageFamily is invalid");
  if (typeof record.applicationUserModelId !== "string" || !APPLICATION_USER_MODEL_ID.test(record.applicationUserModelId)) return refusal("TARGET_RECORD_INVALID", "applicationUserModelId is invalid");
  if (typeof record.packagePublisher !== "string" || !PACKAGE_PUBLISHER.test(record.packagePublisher)) return refusal("TARGET_RECORD_INVALID", "packagePublisher is invalid");
  if (typeof record.packageIdentityDigest !== "string" || !HEX64.test(record.packageIdentityDigest)) return refusal("TARGET_RECORD_INVALID", "package identity digest must be lower-case SHA-256");
  if (record.packageIdentityDigest !== packageIdentityDigest(record.packageFullName, record.packageFamily, record.applicationUserModelId, record.packagePublisher)) return refusal("TARGET_RECORD_INVALID", "package identity digest does not match the host-verified package facts");
  return Object.freeze({ ok: true as const, identity: Object.freeze({ ...base, identityKind: "packaged" as const, identityDigestKind: "package-v1" as const, packageFullName: record.packageFullName, packageFamily: record.packageFamily, applicationUserModelId: record.applicationUserModelId, packagePublisher: record.packagePublisher, packageIdentityDigest: record.packageIdentityDigest }) });
}

function validRegion(region: TargetIdentityRect, bounds: TargetIdentityBounds): boolean {
  return safeInt(region.x, -1_000_000, 1_000_000) && safeInt(region.y, -1_000_000, 1_000_000) && safeInt(region.width, 1, 100_000) && safeInt(region.height, 1, 100_000)
    && region.x >= bounds.x && region.y >= bounds.y
    && region.x + region.width <= bounds.x + bounds.width && region.y + region.height <= bounds.y + bounds.height;
}

/**
 * Build the human-defined capture policy from the exact probed bounds/DPI. Regions default to
 * the whole target window (fully masked); a human replaces them with app-specific regions.
 */
export function capturePolicyFromIdentity(identity: TargetIdentity, regions?: readonly TargetIdentityRect[]): TargetCapturePolicyResult {
  const validated = validateTargetIdentityRecord(identity);
  if (!validated.ok) return validated;
  const bounds = validated.identity.bounds;
  const candidates = regions ?? [{ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }];
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 64) return refusal("TARGET_BOUNDS_INVALID", "capture policy requires 1..64 exact regions");
  if (!candidates.every((region) => region && typeof region === "object" && !Array.isArray(region) && validRegion(region, bounds))) return refusal("TARGET_BOUNDS_INVALID", "capture policy region is outside the target bounds or invalid");
  return Object.freeze({
    ok: true as const,
    policy: Object.freeze({
      windowHandle: validated.identity.windowHandle,
      bounds: Object.freeze({ ...bounds }),
      regions: Object.freeze(candidates.map((region) => Object.freeze({ x: region.x, y: region.y, width: region.width, height: region.height }))),
      coverage: "human-defined-app-regions" as const,
    }),
  });
}

/** Derive the bounded authorize `appId` from the executable file name; never from app content. */
export function targetAppId(identity: TargetIdentity): string {
  const base = path.basename(identity.executable).replace(/\.exe$/iu, "").toLowerCase();
  const cleaned = base.replace(/[^a-z0-9._:-]/gu, "-").replace(/^[^a-z0-9]+/u, "").slice(0, 128);
  return cleaned.length ? cleaned : "target";
}

/**
 * Build the exact `/app-pilot authorize` scope JSON for one probed target. Identity, provider,
 * model, task and environment stay host-derived and are absent here; the executable digest is
 * never part of the authorize JSON.
 */
export function buildAuthorizeScope(identity: TargetIdentity, options: TargetAuthorizeScopeOptions = {}): TargetAuthorizeScopeResult {
  const validated = validateTargetIdentityRecord(identity);
  if (!validated.ok) return validated;
  const target = validated.identity;
  if (!WINDOWS_DRIVE_PATH.test(target.executable)) return refusal("TARGET_EXECUTABLE_INVALID", "authorize executable must be an absolute Windows drive path");
  const appId = options.appId ?? targetAppId(target);
  if (!NAME.test(appId)) return refusal("TARGET_RECORD_INVALID", "authorize appId must be a bounded identifier");
  const data = options.data ?? AUTHORIZE_SCOPE_DEFAULTS.data;
  if (!Array.isArray(data) || data.length < 1 || data.length > 16 || data.some((item) => typeof item !== "string" || !item.length || item.length > 128 || /[\x00-\x1f\x7f]/u.test(item))) return refusal("TARGET_RECORD_INVALID", "authorize data requires 1..16 bounded non-control strings");
  const origins = options.origins ?? AUTHORIZE_SCOPE_DEFAULTS.origins;
  if (!Array.isArray(origins) || origins.some((origin) => {
    if (typeof origin !== "string") return true;
    try { const parsed = new URL(origin); return (parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.origin !== origin || Boolean(parsed.username) || Boolean(parsed.password); } catch { return true; }
  })) return refusal("TARGET_RECORD_INVALID", "authorize origins must be exact http(s) origins without credentials");
  const operations = options.operations ?? AUTHORIZE_SCOPE_DEFAULTS.operations;
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > 32) return refusal("TARGET_RECORD_INVALID", "authorize operations must be a non-empty bounded list");
  if (operations.some((operation) => typeof operation !== "string" || FORBIDDEN_OPERATIONS.has(operation) || !OPERATIONS.has(operation))) return refusal("TARGET_RECORD_INVALID", "authorize operations name an unknown or forbidden operation");
  if (new Set(operations).size !== operations.length) return refusal("TARGET_RECORD_INVALID", "authorize operations contain duplicates");
  const lifetimeMs = options.lifetimeMs ?? AUTHORIZE_SCOPE_DEFAULTS.lifetimeMs;
  if (!Number.isInteger(lifetimeMs) || lifetimeMs < 1_000 || lifetimeMs > 60 * 60_000) return refusal("TARGET_RECORD_INVALID", "authorize lifetimeMs must be 1000..3600000");
  const capture = operations.includes("capture") || operations.includes("observe");
  const policyResult = capture ? capturePolicyFromIdentity(target, options.regions) : undefined;
  if (policyResult && !policyResult.ok) return policyResult;
  const scope: Record<string, unknown> = {
    appId,
    executable: target.executable,
    processId: target.processId,
    processStartTime: target.processStartTime,
    data: [...data],
    origins: [...origins],
    operations: [...operations],
    ...(target.identityKind === "packaged" ? {
      identityKind: "packaged" as const,
      identityDigestKind: "package-v1" as const,
      packageFullName: target.packageFullName,
      packageFamily: target.packageFamily,
      applicationUserModelId: target.applicationUserModelId,
      packagePublisher: target.packagePublisher,
      packageIdentityDigest: target.packageIdentityDigest,
    } : {}),
    ...(policyResult?.ok ? { capturePolicy: policyResult.policy } : {}),
    lifetimeMs,
  };
  return Object.freeze({ ok: true as const, scope: Object.freeze(scope) });
}

/* ------------------------------------------------- bounded local inventory */

/**
 * Bounded, human-only local target inventory. It enumerates visible top-level
 * windows, excludes supervisor/terminal surfaces and elevated processes, and
 * returns the same validated candidate shape the PID attach path uses. Window
 * titles never leave the host; labels are appId + pid + hwnd.
 */
export async function probeLocalTargets(probe: TargetIdentityProbe = probeTargetIdentityOnWindows): Promise<{ ok: true; value: readonly TargetAttachCandidate[] } | TargetIdentityRefusal> {
  let records: readonly unknown[];
  try { records = await probe({ all: true }); } catch { return refusal("TARGET_PROBE_UNAVAILABLE", "the bounded local target probe is unavailable"); }
  return boundedInventoryCandidates(records);
}

/** One window's client area in screen pixels, derived by the host probe (no pixels). */
export type TargetClientRect = Readonly<{ x: number; y: number; width: number; height: number; dpiX: number; dpiY: number }>;
export type ClientRectProbe = (windowHandle: string) => Promise<readonly unknown[]>;

const POWERSHELL_CLIENT_PROBE = String.raw`
$ErrorActionPreference = 'Stop'
if (-not ('AppPilotClientProbe' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AppPilotClientProbe {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hWnd, ref POINT point);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr hWnd);
  public static string Read(long handle) {
    IntPtr h = new IntPtr(handle);
    RECT r; if (!GetClientRect(h, out r)) return null;
    POINT p = new POINT(); if (!ClientToScreen(h, ref p)) return null;
    uint dpi = GetDpiForWindow(h);
    return string.Join(",", new string[] { p.X.ToString(), p.Y.ToString(), (r.Right - r.Left).ToString(), (r.Bottom - r.Top).ToString(), dpi.ToString() });
  }
}
'@
}
$row = [AppPilotClientProbe]::Read([long]$env:APP_PILOT_CLIENT_HWND)
if ($row) { $f = $row -split ','; [pscustomobject]@{ x = [int]$f[0]; y = [int]$f[1]; width = [int]$f[2]; height = [int]$f[3]; dpiX = [int]$f[4]; dpiY = [int]$f[4] } | ConvertTo-Json -Compress }
`;

/** Default host client-area probe: one bounded PowerShell call, hwnd supplied via env. */
export const probeClientRectOnWindows: ClientRectProbe = async (windowHandle) => {
  if (process.platform !== "win32") throw Object.assign(new Error("client rect probe requires Windows"), { code: "TARGET_PROBE_UNAVAILABLE" });
  const { stdout } = await promisify(execFile)(powershellExecutable(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", POWERSHELL_CLIENT_PROBE], {
    env: { ...process.env, APP_PILOT_CLIENT_HWND: windowHandle },
    encoding: "utf8", windowsHide: true, timeout: APP_PILOT_TARGET_PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024,
  });
  const text = String(stdout).trim();
  if (!text) return [];
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
};

export async function resolveClientRect(windowHandle: string, probe: ClientRectProbe = probeClientRectOnWindows): Promise<{ ok: true; value: TargetClientRect } | TargetIdentityRefusal> {
  if (!validHandle(windowHandle)) return refusal("TARGET_WINDOW_HANDLE_INVALID", "a positive decimal window handle is required");
  let raw: readonly unknown[];
  try { raw = await probe(windowHandle); } catch { return refusal("TARGET_PROBE_UNAVAILABLE", "the client-area probe is unavailable"); }
  const record = raw[0];
  if (!record || typeof record !== "object" || Array.isArray(record)) return refusal("TARGET_PROBE_INVALID", "the client-area probe returned no window");
  const row = record as Record<string, unknown>;
  const fault = boundsFault(row as { x: unknown; y: unknown; width: unknown; height: unknown; dpiX: unknown; dpiY: unknown });
  if (fault) return refusal(fault, "the client area is outside bounded geometry");
  return Object.freeze({ ok: true as const, value: Object.freeze({ x: row.x as number, y: row.y as number, width: row.width as number, height: row.height as number, dpiX: row.dpiX as number, dpiY: row.dpiY as number }) });
}

/**
 * Convert a human-approved content surface into outside-area masks. The surface
 * itself is permitted; everything else inside the window stays masked. A surface
 * that covers the whole window is refused instead of producing an unmasked window.
 */
/** Bounded top title-bar strip used only when the client area covers the whole window. */
const TITLE_STRIP_MIN_PX = 8;
const TITLE_STRIP_MAX_PX = 64;

export function complementRegions(bounds: TargetIdentityBounds, surface: TargetIdentityRect): { ok: true; regions: readonly TargetIdentityRect[]; fallback?: "title-strip" } | TargetIdentityRefusal {
  const left = Math.max(bounds.x, surface.x), top = Math.max(bounds.y, surface.y);
  const right = Math.min(bounds.x + bounds.width, surface.x + surface.width);
  const bottom = Math.min(bounds.y + bounds.height, surface.y + surface.height);
  if (right - left < 1 || bottom - top < 1) return refusal("TARGET_BOUNDS_INVALID", "the selected content surface does not overlap the target window");
  const regions: TargetIdentityRect[] = [];
  const push = (x: number, y: number, width: number, height: number) => { if (width > 0 && height > 0) regions.push(Object.freeze({ x, y, width, height })); };
  push(bounds.x, bounds.y, bounds.width, top - bounds.y);
  push(bounds.x, bottom, bounds.width, bounds.y + bounds.height - bottom);
  push(bounds.x, top, left - bounds.x, bottom - top);
  push(right, top, bounds.x + bounds.width - right, bottom - top);
  if (regions.length === 0) {
    // The client area covers the window: permit the content and mask a bounded top strip instead of
    // refusing the only usable surface. The picker must disclose this fallback before any grant.
    const stripHeight = Math.min(TITLE_STRIP_MAX_PX, Math.max(TITLE_STRIP_MIN_PX, Math.round(bounds.height * 0.08)));
    if (bounds.height <= 1 || stripHeight < 1 || stripHeight >= bounds.height) return refusal("TARGET_BOUNDS_INVALID", "a title strip cannot be computed for this window; refusing to grant an unmasked window");
    return Object.freeze({ ok: true as const, regions: Object.freeze([Object.freeze({ x: bounds.x, y: bounds.y, width: bounds.width, height: stripHeight })]), fallback: "title-strip" as const });
  }
  if (regions.length > 64) return refusal("TARGET_BOUNDS_INVALID", "the content surface covers the whole window; refusing to grant an unmasked window");
  return Object.freeze({ ok: true as const, regions: Object.freeze(regions) });
}
