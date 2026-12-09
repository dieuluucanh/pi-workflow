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

export const APP_PILOT_TARGET_IDENTITY_VERSION = 1 as const;

/** Bounded executable-image read for the host-derived digest; never executed. */
export const APP_PILOT_TARGET_MAX_EXECUTABLE_BYTES = 512 * 1024 * 1024;
export const APP_PILOT_TARGET_PROBE_TIMEOUT_MS = 20_000;

export type TargetIdentityBounds = Readonly<{ x: number; y: number; width: number; height: number; dpiX: number; dpiY: number }>;
export type TargetIdentityRect = Readonly<{ x: number; y: number; width: number; height: number }>;

export type TargetIdentity = Readonly<{
  version: typeof APP_PILOT_TARGET_IDENTITY_VERSION;
  /** Live process id; never accepted from rendered app content. */
  processId: number;
  /** Lossless native UTC ticks decimal string, matching `processStartTime` elsewhere. */
  processStartTime: string;
  /** Same instant as an ISO-8601 UTC string, for human-readable evidence only. */
  processStartIso: string;
  executable: string;
  executableSha256: string;
  /** Decimal HWND string (unsigned 64-bit). */
  windowHandle: string;
  bounds: TargetIdentityBounds;
  capturedAtUtcTicks: string;
}>;

export type TargetIdentityQuery = Readonly<{
  /** Exactly one target source is required; supplying both cross-checks them. */
  executable?: string;
  processId?: number;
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
  windows: readonly TargetProbeWindow[];
}>;

export type TargetProbeQuery = Readonly<{ processId?: number; executable?: string }>;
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
  | "TARGET_EXECUTABLE_UNREADABLE"
  | "TARGET_EXECUTABLE_TOO_LARGE";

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
const OPERATIONS = new Set(["observe", "capture", "focus", "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord", "wait", "close", "detach", "navigate", "submit", "delete", "download"]);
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
  return Object.freeze({ processId: record.processId as number, processStartTime: record.processStartTime as string, processStartIso: record.processStartIso, executable: record.executable, windows: Object.freeze(windows) });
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
  delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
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
  public static string[] Windows(uint target) {
    var rows = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != target || !IsWindowVisible(h)) return true;
      RECT r; if (!GetWindowRect(h, out r)) return true;
      uint dpi = GetDpiForWindow(h);
      rows.Add(string.Join(",", new string[] { h.ToInt64().ToString(), r.Left.ToString(), r.Top.ToString(), (r.Right - r.Left).ToString(), (r.Bottom - r.Top).ToString(), dpi.ToString() }));
      return true;
    }, IntPtr.Zero);
    return rows.ToArray();
  }
}
'@
}
$records = New-Object System.Collections.Generic.List[object]
$processes = @()
if ($env:APP_PILOT_PROBE_PID) { $processes = @(Get-Process -Id ([int]$env:APP_PILOT_PROBE_PID) -ErrorAction SilentlyContinue) }
elseif ($env:APP_PILOT_PROBE_EXE) {
  $target = [string]$env:APP_PILOT_PROBE_EXE
  $processes = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $candidate = $null; try { $candidate = $_.Path } catch { $candidate = $null }; $candidate -and [string]::Equals($candidate, $target, [StringComparison]::OrdinalIgnoreCase) })
}
foreach ($p in $processes) {
  $start = $p.StartTime.ToUniversalTime()
  $windows = @()
  foreach ($row in [AppPilotTargetProbe]::Windows([uint32]$p.Id)) {
    $f = $row -split ','
    $windows += [pscustomobject]@{ windowHandle = [string]$f[0]; x = [int]$f[1]; y = [int]$f[2]; width = [int]$f[3]; height = [int]$f[4]; dpiX = [int]$f[5]; dpiY = [int]$f[5] }
  }
  $elevated = [AppPilotTargetProbe]::Elevated([uint32]$p.Id)
  $records.Add([pscustomobject]@{ processId = [int]$p.Id; processStartTime = $start.Ticks.ToString(); processStartIso = $start.ToString('o'); executable = [string]$p.Path; elevated = $elevated; windows = @($windows) })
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
  const env: NodeJS.ProcessEnv = { ...process.env, APP_PILOT_PROBE_PID: "", APP_PILOT_PROBE_EXE: "" };
  if (query.processId !== undefined) env.APP_PILOT_PROBE_PID = String(query.processId);
  if (query.executable !== undefined) env.APP_PILOT_PROBE_EXE = query.executable;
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
export type TargetAttachCandidate = Readonly<{ label: string; appId: string; kind: "win32"; processId: number; processStartUtcTicks: string; windowHandle: string; elevated: boolean }>;

/** Pure bounded mapping of probe records to the human-only attach inventory. No titles or content. */
export function boundedAttachCandidates(records: readonly unknown[]): { ok: true; value: readonly TargetAttachCandidate[] } | TargetIdentityRefusal {
  const candidates: TargetAttachCandidate[] = [];
  for (const record of records) {
    const parsed = parseProbeProcess(record);
    if ("code" in parsed) return parsed;
    if ((record as Record<string, unknown>).elevated !== false) return refusal("TARGET_ELEVATION_UNVERIFIED", "target elevation could not be verified; attach refused");
    for (const window of parsed.windows) {
      const appId = targetAppId({ executable: parsed.executable } as TargetIdentity);
      candidates.push(Object.freeze({ label: `${appId} pid ${parsed.processId} hwnd ${window.windowHandle}`.slice(0, 200), appId, kind: "win32" as const, processId: parsed.processId, processStartUtcTicks: parsed.processStartTime, windowHandle: window.windowHandle, elevated: false }));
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

export async function resolveTargetIdentity(query: TargetIdentityQuery, options: Readonly<{ probe?: TargetIdentityProbe }> = {}): Promise<TargetIdentityResult> {
  if (!query || typeof query !== "object") return refusal("TARGET_REQUIRED", "a target executable path or PID is required");
  const hasPid = query.processId !== undefined;
  const hasExecutable = query.executable !== undefined;
  if (!hasPid && !hasExecutable) return refusal("TARGET_REQUIRED", "supply exactly one target: executable path or PID");
  if (hasPid && !safeInt(query.processId, 1, 0x7fffffff)) return refusal("TARGET_PROCESS_ID_INVALID", "target PID must be a positive safe integer");
  if (hasExecutable && (typeof query.executable !== "string" || !query.executable.length || query.executable.length > 1024 || !path.isAbsolute(query.executable))) return refusal("TARGET_EXECUTABLE_INVALID", "target executable must be an absolute path");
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
  if (process.windows.length === 0) return refusal("TARGET_WINDOW_MISSING", "target has no visible top-level window");
  if (process.windows.length !== 1) return refusal("TARGET_MULTIPLE_WINDOWS", `target has ${process.windows.length} visible top-level windows; supply one exact target`);
  const window = process.windows[0];
  const fault = boundsFault(window);
  if (fault) return refusal(fault, fault === "TARGET_DPI_INVALID" ? "target window DPI is outside 48..960" : "target window bounds are invalid");
  const digest = await readExecutableDigest(process.executable);
  if (!digest.ok) return digest;
  return Object.freeze({
    ok: true as const,
    identity: Object.freeze({
      version: APP_PILOT_TARGET_IDENTITY_VERSION,
      processId: process.processId,
      processStartTime: process.processStartTime,
      processStartIso: process.processStartIso,
      executable: process.executable,
      executableSha256: digest.sha256,
      windowHandle: window.windowHandle,
      bounds: Object.freeze({ x: window.x, y: window.y, width: window.width, height: window.height, dpiX: window.dpiX, dpiY: window.dpiY }),
      capturedAtUtcTicks: String(BigInt(Date.now()) * 10_000n),
    }),
  });
}

/** Validate a previously probed identity record (e.g. a printer/harness input file); unknown fields are refused. */
export function validateTargetIdentityRecord(value: unknown): TargetIdentityResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return refusal("TARGET_RECORD_INVALID", "target identity record must be an object");
  const record = value as Record<string, unknown>;
  const expectedKeys = ["bounds", "capturedAtUtcTicks", "executable", "executableSha256", "processId", "processStartIso", "processStartTime", "version", "windowHandle"];
  if (Object.keys(record).sort().join(",") !== expectedKeys.join(",")) return refusal("TARGET_RECORD_INVALID", "target identity record has missing or unknown fields");
  if (record.version !== APP_PILOT_TARGET_IDENTITY_VERSION) return refusal("TARGET_RECORD_INVALID", "target identity record version is unsupported");
  if (!safeInt(record.processId, 1, 0x7fffffff)) return refusal("TARGET_PROCESS_ID_INVALID", "target identity PID is invalid");
  if (!validTicks(record.processStartTime)) return refusal("TARGET_RECORD_INVALID", "target identity start ticks are invalid");
  if (typeof record.processStartIso !== "string" || !Number.isFinite(Date.parse(record.processStartIso))) return refusal("TARGET_RECORD_INVALID", "target identity start time is invalid");
  if (typeof record.executable !== "string" || !record.executable.length || record.executable.length > 1024 || !path.isAbsolute(record.executable)) return refusal("TARGET_EXECUTABLE_INVALID", "target identity executable path is invalid");
  if (typeof record.executableSha256 !== "string" || !HEX64.test(record.executableSha256)) return refusal("TARGET_RECORD_INVALID", "target identity executable digest must be lower-case SHA-256");
  if (!validHandle(record.windowHandle)) return refusal("TARGET_WINDOW_HANDLE_INVALID", "target identity window handle is invalid");
  if (!record.bounds || typeof record.bounds !== "object" || Array.isArray(record.bounds)) return refusal("TARGET_BOUNDS_INVALID", "target identity bounds are invalid");
  const bounds = record.bounds as Record<string, unknown>;
  const fault = boundsFault(bounds as { x: unknown; y: unknown; width: unknown; height: unknown; dpiX: unknown; dpiY: unknown });
  if (fault) return refusal(fault, fault === "TARGET_DPI_INVALID" ? "target identity DPI is outside 48..960" : "target identity bounds are invalid");
  if (!validTicks(record.capturedAtUtcTicks)) return refusal("TARGET_RECORD_INVALID", "target identity capture ticks are invalid");
  return Object.freeze({
    ok: true as const,
    identity: Object.freeze({
      version: APP_PILOT_TARGET_IDENTITY_VERSION,
      processId: record.processId as number,
      processStartTime: record.processStartTime as string,
      processStartIso: record.processStartIso,
      executable: record.executable,
      executableSha256: record.executableSha256,
      windowHandle: record.windowHandle,
      bounds: Object.freeze({ x: bounds.x as number, y: bounds.y as number, width: bounds.width as number, height: bounds.height as number, dpiX: bounds.dpiX as number, dpiY: bounds.dpiY as number }),
      capturedAtUtcTicks: record.capturedAtUtcTicks as string,
    }),
  });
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
  if (!Array.isArray(data) || data.length < 1 || data.length > 16 || data.some((item) => typeof item !== "string" || !item.length || item.length > 128 || /[\u0000-\u001f\u007f]/u.test(item))) return refusal("TARGET_RECORD_INVALID", "authorize data requires 1..16 bounded non-control strings");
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
    ...(policyResult?.ok ? { capturePolicy: policyResult.policy } : {}),
    lifetimeMs,
  };
  return Object.freeze({ ok: true as const, scope: Object.freeze(scope) });
}
