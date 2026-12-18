/**
 * Windows implementation of the platform-neutral AppPilot backend.
 *
 * Everything a Windows desktop actually needs lives here: the exact package-owned
 * helper path, PE32+ AMD64 verification, HWND/UTC-tick identity, the approved
 * observation probe, the bounded input proposal, and the independent cleanup
 * guardian binding. The shared core (backend/runtime/hosted closure) contains
 * none of these literals and asks this module only through `AppPilotBackend`.
 *
 * No PATH search, registry probe, shell, download or ambient resolution exists on
 * this path; an unsupported platform/architecture/protocol/capability yields a
 * descriptor with no capabilities and no asset plan.
 */
import path from "node:path";

import {
  AppPilotBackendError,
  openBackendSession,
  platformBackendDescriptor,
  type AppPilotBackend,
  type AppPilotBackendAssetPlan,
  type AppPilotBackendDescriptor,
  type AppPilotBackendSession,
  type AppPilotBackendSessionInput,
} from "./backend.ts";
import {
  hasDosMzHeader,
  isPe32PlusAmd64,
  nativeBundleSegments,
  selectNativePlatform,
  WINDOWS_X64_PLATFORM,
  type NativePlatformSelection,
} from "./native-platforms.ts";
import { validateNativeBundle } from "./native-assets.ts";
import { decideInput, type HumanInputAction, type InputDecision, type InputIntent } from "./input.ts";
import { CleanupGuardian, stopWorkerSafely, type CleanupAdapter, type CleanupResult, type Generation, type HeldInput } from "./cleanup-guardian.ts";
import { validateRect, type Rect } from "./observation.ts";
import type { HelperOptions } from "./protocol.ts";

export const WINDOWS_BACKEND_MODE = "standalone" as const;

export type WindowsBackendOptions = Readonly<{
  platform?: string;
  arch?: string;
  /** Exact trusted package root for bundle verification; never a discovered path. */
  packageRoot?: string;
  mode?: "standalone" | "managed";
  /** Test-owned immutable selection; production always derives it from the table. */
  selection?: NativePlatformSelection;
}>;

/** The one trusted helper location, derived from the selector table. */
export function windowsNativeHelperPath(packageRoot: string): string {
  return path.join(path.resolve(packageRoot), ...nativeBundleSegments(), WINDOWS_X64_PLATFORM.helper);
}

export function createWindowsAppPilotBackend(options: WindowsBackendOptions = {}): AppPilotBackend {
  const mode = options.mode ?? WINDOWS_BACKEND_MODE;
  let selection: NativePlatformSelection | undefined;
  let descriptor: AppPilotBackendDescriptor | undefined;
  const select = (): NativePlatformSelection => {
    if (options.selection) return options.selection;
    selection ??= selectNativePlatform({ platform: options.platform ?? process.platform, arch: options.arch ?? process.arch });
    return selection;
  };
  const describe = (): AppPilotBackendDescriptor => (descriptor ??= platformBackendDescriptor(mode, select()));
  const unavailable = (): never => {
    const current = describe();
    throw new AppPilotBackendError(current.code, `${current.platform}/${current.arch} exposes no verified AppPilot native assets`);
  };
  return Object.freeze({
    describe,
    openSession(input: AppPilotBackendSessionInput): AppPilotBackendSession {
      const current = describe();
      if (!current.available) unavailable();
      return openBackendSession(current, input);
    },
    async resolveAssets(executable: string, resolveOptions?: Readonly<{ trustTransport?: boolean }>): Promise<AppPilotBackendAssetPlan> {
      if (!describe().available) unavailable();
      if (resolveOptions?.trustTransport) {
        // An injected test transport is never "verified": the runtime records that
        // provenance and native readiness hearings stay closed on that path.
        const resolved = path.resolve(executable);
        return Object.freeze({ root: path.dirname(resolved), executable: resolved, helper: path.basename(resolved), protocol: WINDOWS_X64_PLATFORM.protocol, verified: false, source: "injected-test-transport" as const });
      }
      const verified = await validateNativeBundle(executable, options.packageRoot);
      return Object.freeze({ root: path.dirname(verified.executable), executable: verified.executable, helper: WINDOWS_X64_PLATFORM.helper, protocol: verified.manifest.protocol, verified: true, source: "verified-package-bundle" as const });
    },
  });
}

/** Verified PE32+ AMD64 helper image (Windows native executable policy). */
export const verifyWindowsHelperImage = (bytes: Uint8Array): boolean => isPe32PlusAmd64(bytes);

/** Cheap DOS/MZ transport sanity check; the verified bundle still requires the PE check above. */
export const hasWindowsExecutableSignature = (bytes: Uint8Array): boolean => hasDosMzHeader(bytes);

export interface WindowsAppIdentity { kind: "win32" | "packaged"; canonicalId: string; executable?: string; packageFamily?: string; packageFullName?: string; applicationUserModelId?: string; packagePublisher?: string }
export interface WindowsProcessWindowIdentity { pid: number; processStartTime: number; hwnd: string; identity: WindowsAppIdentity }
export interface WindowsWindowGeometry { bounds: Rect; monitorId: string; dpiX: number; dpiY: number; frameId: string; capturedAt: number }
export type WindowsIdentityLookup = { kind: "win32"; executable: string } | { kind: "packaged"; packageFullName?: string; packageFamily?: string; applicationUserModelId?: string; packagePublisher?: string; lookupAvailable: boolean };
export interface WindowsLaunchDescriptor { appId: string; kind: "registered-app"; executable?: string; packageFamily?: string; applicationUserModelId?: string; publisher?: string; args: readonly string[] }

/** Win32/packaged identity resolution. Deliberately never executes or probes an app. */
export function resolveWindowsObservedIdentity(lookup: WindowsIdentityLookup): { identity?: WindowsAppIdentity; blocked?: string } {
  if (lookup.kind === "win32") {
    if (!lookup.executable || lookup.executable.length > 1024 || !/^[A-Za-z]:[\\/]/.test(lookup.executable)) return { blocked: "WIN32_EXECUTABLE_IDENTITY_UNVERIFIABLE" };
    const executable = lookup.executable.replaceAll("/", "\\");
    return { identity: { kind: "win32", canonicalId: executable.toUpperCase(), executable } };
  }
  if (!lookup.lookupAvailable || !lookup.packageFamily || !lookup.applicationUserModelId) return { blocked: "PACKAGED_IDENTITY_UNAVAILABLE" };
  if (!/^[A-Za-z0-9._-]{3,128}$/.test(lookup.packageFamily) || lookup.applicationUserModelId.length > 256 || !/^[A-Za-z0-9._!-]+$/.test(lookup.applicationUserModelId)) return { blocked: "PACKAGED_IDENTITY_UNVERIFIABLE" };
  if (lookup.packageFullName !== undefined && (lookup.packageFullName.length > 256 || !/^[A-Za-z0-9._~-]+$/u.test(lookup.packageFullName))) return { blocked: "PACKAGED_IDENTITY_UNVERIFIABLE" };
  if (lookup.packagePublisher !== undefined && (lookup.packagePublisher.length > 512 || [...lookup.packagePublisher].some((char) => { const code = char.codePointAt(0)!; return code < 0x20 || code === 0x7f; }))) return { blocked: "PACKAGED_IDENTITY_UNVERIFIABLE" };
  return { identity: { kind: "packaged", canonicalId: `PACKAGE:${lookup.applicationUserModelId}`, packageFamily: lookup.packageFamily, ...(lookup.packageFullName ? { packageFullName: lookup.packageFullName } : {}), applicationUserModelId: lookup.applicationUserModelId, ...(lookup.packagePublisher ? { packagePublisher: lookup.packagePublisher } : {}) } };
}

/** Canonical signed-wire app for the host-observed identity (packaged or classic). */
export function canonicalWireIdentity(lookup: WindowsIdentityLookup): { ok: true; app: string } | { ok: false; reason: string } {
  const resolved = resolveWindowsObservedIdentity(lookup);
  if (!resolved.identity) return { ok: false, reason: resolved.blocked ?? "OBSERVED_IDENTITY_UNVERIFIABLE" };
  return { ok: true, app: resolved.identity.canonicalId };
}

/**
 * The exact app string the signed native wire must carry: the same canonical id
 * `WindowObservation.Describe` checks. Lives here so the platform-neutral runtime
 * keeps no Windows literal; an unverifiable executable fails closed.
 */
export function canonicalWireApp(executable: string): { ok: true; app: string } | { ok: false; reason: string } {
  const resolved = resolveWindowsObservedIdentity({ kind: "win32", executable });
  if (!resolved.identity) return { ok: false, reason: resolved.blocked ?? "WIN32_EXECUTABLE_IDENTITY_UNVERIFIABLE" };
  return { ok: true, app: resolved.identity.canonicalId };
}

/** HWND/pid/start-tick/geometry frame identity. Ticks and handles stay lossless strings upstream. */
export function windowsFrameId(identity: WindowsProcessWindowIdentity, geometry: Rect, capturedAt: number): string {
  if (!Number.isSafeInteger(identity.pid) || identity.pid <= 0 || !Number.isFinite(identity.processStartTime) || !identity.hwnd || !Number.isFinite(capturedAt)) throw new Error("invalid frame identity");
  validateRect(geometry);
  return `${identity.pid}-${identity.processStartTime}-${identity.hwnd}-${capturedAt}-${geometry.x},${geometry.y},${geometry.width},${geometry.height}`;
}

export function validateWindowsLaunchDescriptor(d: WindowsLaunchDescriptor): WindowsLaunchDescriptor {
  if (!d || d.kind !== "registered-app" || !/^[A-Za-z0-9_.-]{1,128}$/.test(d.appId) || d.args.length > 16 || d.args.some(a => typeof a !== "string" || a.length > 256) || (d.executable && d.executable.length > 1024) || (d.packageFamily && !/^[A-Za-z0-9._-]{3,128}$/.test(d.packageFamily)) || (d.applicationUserModelId && (d.applicationUserModelId.length > 256 || !/^[A-Za-z0-9._!-]{1,256}$/.test(d.applicationUserModelId))) || (d.publisher && (d.publisher.length > 512 || [...d.publisher].some((char) => { const code = char.codePointAt(0)!; return code < 0x20 || code === 0x7f; })))) throw new Error("invalid approved launch descriptor");
  // Deliberately does not resolve or execute the descriptor.
  return { ...d, args: [...d.args] };
}

export interface WindowsObservationProbe {
  stale?: boolean; minimized?: boolean; visible?: boolean; foreground?: boolean; cloaked?: boolean;
  protectedContent?: boolean; captureAvailable?: boolean; securityContext?: "safe" | "locked" | "disconnected" | "secure-desktop" | "integrity-mismatch" | "unknown";
  overlap?: "clear" | "covered" | "unknown"; packagedIdentity?: "verified" | "unavailable" | "unknown";
  identityKind?: "win32" | "packaged"; packageFullName?: string; packageFamily?: string; applicationUserModelId?: string; packagePublisher?: string; identityDigestKind?: "win32-sha256" | "package-v1"; packageIdentityDigest?: string;
  before?: { pid: number; processStartTime: number; hwnd: string; bounds: Rect; dpiX: number; dpiY: number };
  after?: { pid: number; processStartTime: number; hwnd: string; bounds: Rect; dpiX: number; dpiY: number };
}

/** Conservative Windows capture policy: missing evidence is never permission. */
export function windowsCaptureBlockReason(state: WindowsObservationProbe): string | undefined {
  if (state.stale) return "STALE_OR_REUSED_WINDOW_HANDLE";
  if (state.securityContext !== "safe") return securityBlockReason(state.securityContext);
  if (state.packagedIdentity === "unavailable") return "PACKAGED_IDENTITY_UNAVAILABLE";
  if (state.packagedIdentity === "unknown") return "PACKAGED_IDENTITY_UNVERIFIABLE";
  if (state.minimized) return "WINDOW_MINIMIZED";
  if (state.visible !== true) return "WINDOW_NOT_VISIBLE_OR_UNVERIFIABLE";
  if (state.cloaked) return "WINDOW_CLOAKED";
  if (state.protectedContent) return "PROTECTED_CONTENT";
  if (state.captureAvailable !== true) return "CAPTURE_UNAVAILABLE";
  if (state.foreground !== true) return "WRONG_FOREGROUND_OR_OCCLUDED";
  if (state.overlap !== "clear") return state.overlap === "covered" ? "WINDOW_OCCLUDED" : "OCCLUSION_UNVERIFIABLE";
  if (state.before && state.after && (state.before.pid !== state.after.pid || state.before.processStartTime !== state.after.processStartTime || state.before.hwnd !== state.after.hwnd || JSON.stringify(state.before.bounds) !== JSON.stringify(state.after.bounds) || state.before.dpiX !== state.after.dpiX || state.before.dpiY !== state.after.dpiY)) return "FRAME_CHANGED_DURING_CAPTURE";
  return undefined;
}

function securityBlockReason(context: WindowsObservationProbe["securityContext"]): string {
  if (context === "locked") return "SESSION_LOCKED";
  if (context === "disconnected") return "SESSION_DISCONNECTED";
  if (context === "secure-desktop") return "SECURE_DESKTOP";
  if (context === "integrity-mismatch") return "INTEGRITY_MISMATCH";
  return "SECURITY_CONTEXT_UNVERIFIABLE";
}

export const WINDOWS_HUMAN_INPUT_ACTIONS: readonly HumanInputAction[] = Object.freeze(["focus", "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord", "wait", "close", "detach"]);

export function windowsHumanInputAction(value: unknown): value is HumanInputAction {
  return typeof value === "string" && (WINDOWS_HUMAN_INPUT_ACTIONS as readonly string[]).includes(value);
}

/** Native process start identity is lossless UTC ticks (decimal string) or a safe positive integer. */
export function windowsNativeTicks(value: number | string): string {
  if (typeof value === "string" && /^(?:0|[1-9][0-9]{0,19})$/u.test(value) && value !== "0" && BigInt(value) <= 0x7fffffffffffffffn) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  throw new TypeError("native process start identity must be lossless UTC ticks");
}

export type WindowsObservedTarget = Readonly<Rect & { frameId: string; windowHandle: string; dpiX: number; dpiY: number; capturedAtUtcTicks: string }>;

/**
 * Fresh Windows input decision for one observed target. The frame is the capture
 * that was just taken for this proposal, so observed/bounds/DPI equality is exact;
 * authorization itself is never inferred here.
 */
/**
 * .NET UTC ticks (100 ns since 0001-01-01) to epoch milliseconds. This is the one
 * native capture/process encoding; a FILETIME value is converted at its producer
 * boundary instead of being guessed here. Invalid/past-boundary input yields 0 so
 * the input policy still refuses it rather than fabricating a fresh timestamp.
 */
export const DOTNET_EPOCH_UNIX_MS = 62135596800000n;
export function windowsTicksToEpochMs(ticks: string): number {
  const value = BigInt(ticks);
  return value > 621355968000000000n ? Number((value - 621355968000000000n) / 10_000n) : 0;
}
/** Unix milliseconds to the .NET UTC tick encoding used on the wire. */
export function epochMsToWindowsTicks(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0) throw new TypeError("epoch milliseconds must be a non-negative safe integer");
  return String((BigInt(ms) + DOTNET_EPOCH_UNIX_MS) * 10_000n);
}

export function evaluateWindowsInput(target: WindowsObservedTarget, intent: InputIntent, now = Date.now()): InputDecision {
  // Fabricating capturedAt = now would defeat STALE_INPUT_FRAME entirely.
  const capturedAt = windowsTicksToEpochMs(target.capturedAtUtcTicks);
  return decideInput({
    authorized: true,
    security: "safe",
    targetId: target.windowHandle,
    observedTargetId: target.windowHandle,
    frameId: target.frameId,
    observedFrameId: target.frameId,
    capturedAt,
    now,
    bounds: { x: target.x, y: target.y, width: target.width, height: target.height },
    observedBounds: { x: target.x, y: target.y, width: target.width, height: target.height },
    dpiX: target.dpiX,
    dpiY: target.dpiY,
    observedDpiX: target.dpiX,
    observedDpiY: target.dpiY,
    foreground: true,
    modal: "approved-target",
    visible: true,
    minimized: false,
  }, intent);
}

export const MAX_WINDOWS_INPUT_PAYLOAD_BYTES = 900;

interface BoundedWindowsInputPayload {
  operation: HumanInputAction;
  x: number; y: number; endX: number; endY: number; amount: number;
  text: string | null; chord: string[] | null; waitMs: number;
}

function boundedWindowsInputValue(intent: InputIntent): BoundedWindowsInputPayload {
  // setText is a local semantic action, never a Windows human-input payload operation.
  if (!windowsHumanInputAction(intent.action)) throw new TypeError("invalid bounded native input proposal");
  const value: BoundedWindowsInputPayload = {
    operation: intent.action,
    x: intent.point?.x ?? 0,
    y: intent.point?.y ?? 0,
    endX: intent.end?.x ?? 0,
    endY: intent.end?.y ?? 0,
    amount: intent.amount ?? 0,
    text: intent.text ?? null,
    chord: intent.chord ? [...intent.chord] : null,
    waitMs: intent.waitMs ?? 0,
  };
  const numeric = [value.x, value.y, value.endX, value.endY, value.amount, value.waitMs];
  if (!numeric.every(Number.isSafeInteger)) throw new TypeError("invalid bounded native input proposal");
  if (value.text !== null && (typeof value.text !== "string" || value.text.length > 512)) throw new TypeError("invalid bounded native input proposal");
  if (value.chord !== null && (!Array.isArray(value.chord) || value.chord.length > 4 || value.chord.some(key => typeof key !== "string" || key.length > 32))) throw new TypeError("invalid bounded native input proposal");
  return value;
}

/** Canonical, bounded Windows input payload (the only payload a signed grant may carry). */
export function canonicalWindowsInputPayload(intent: InputIntent): string {
  const payload = JSON.stringify(boundedWindowsInputValue(intent));
  if (Buffer.byteLength(payload, "utf8") > MAX_WINDOWS_INPUT_PAYLOAD_BYTES) throw new TypeError("native input proposal exceeds native wire bound");
  return payload;
}

type WindowsHelperTransport = Pick<HelperOptions, "spawnProcess" | "platform" | "arch" | "cleanupGuardian">;
const transportObjectIds = new WeakMap<object, number>();
let nextTransportObjectId = 1;
function transportObjectId(value: object | undefined): string {
  if (!value) return "none";
  let id = transportObjectIds.get(value);
  if (!id) { id = nextTransportObjectId++; transportObjectIds.set(value, id); }
  return String(id);
}

/** Immutable transport identity: rebinding a live session to a new transport is refused. */
export function windowsHelperTransportIdentity(value?: WindowsHelperTransport): string {
  return [value?.platform ?? "", value?.arch ?? "", transportObjectId(value?.spawnProcess), transportObjectId(value?.cleanupGuardian)].join("|");
}

/** Independent Windows cleanup ownership for one exact worker generation. */
export function createWindowsCleanupGuardian(options: Readonly<{ identity: Generation; adapter: CleanupAdapter; baseline?: readonly HeldInput[] }>): CleanupGuardian {
  return new CleanupGuardian(options.identity, options.adapter, options.baseline);
}

export function stopWindowsCleanupGuardian(guardian: CleanupGuardian, reason: Parameters<CleanupGuardian["cleanup"]>[1], timeoutMs = 1000): Promise<CleanupResult> {
  return stopWorkerSafely(guardian, reason, timeoutMs);
}
