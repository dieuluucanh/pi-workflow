/**
 * Row 12 — the pinned Microsoft Edge Stable browser target probe (Windows only).
 *
 * The only supported browser target is Edge Stable, in one isolated visible window with a
 * single tab, on a fresh profile with no account/sync/extensions, restricted by policy to the
 * dedicated loopback ERP origin. The trusted origin is read exclusively from the OS read-only
 * trusted-chrome UIA `ValuePattern` of the verified browser window lifetime — never from the
 * window title or page content. There is no CDP, no browser scripting, no browser-chrome input,
 * no download and no new destination.
 *
 * This module is pure: it performs no I/O, starts no browser and resolves no path. The real
 * production reader/observer ports are not provisioned in this row, so the live Edge probe is
 * deliberately BLOCKED (`UNAVAILABLE_EDGE_TARGET_PROBE`). A synthetic fixture can exercise the
 * binding/drift logic but is never containment proof and can never become an input target view.
 */
import type { Rect } from "./observation.ts";
import type { AppPilotInputSurface, AppPilotTargetView } from "./input-binding.ts";

export const APP_PILOT_EDGE_TARGET_VERSION = 1 as const;
export const EDGE_STABLE_PRODUCT = "Microsoft Edge" as const;
export const EDGE_STABLE_CHANNEL = "stable" as const;
export const EDGE_STABLE_SIGNER = "Microsoft Corporation" as const;
/** Only these exact installed Stable locations are considered; no PATH search, no registry probe. */
export const EDGE_STABLE_EXECUTABLES = Object.freeze([
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
] as const);

/** The fixed containment of a supported Edge target. Any contradiction is a refusal. */
export const EDGE_CONTAINMENT = Object.freeze({
  pathSearch: false,
  shell: false,
  download: false,
  cdp: false,
  devtools: false,
  browserScripting: false,
  browserChromeInput: false,
  newDestination: false,
  profileReuse: false,
  accountOrSync: false,
  extensions: false,
  visibleWindow: true,
  tabs: 1,
} as const);

/** Recorded blocker: no live containment/probe proof exists in this row, so Edge rows stay blocked. */
export const EDGE_CONTAINMENT_STATUS = Object.freeze({
  status: "blocked" as const,
  code: "UNAVAILABLE_EDGE_TARGET_PROBE" as const,
  blocker: "The packaged OS read-only trusted-chrome UIA ValuePattern reader and the pinned Edge Stable window-lifetime observer are not provisioned. A synthetic fixture is not containment proof, so no Edge target view may be produced.",
});

export type EdgeTargetCode =
  | "EDGE_TARGET_OK"
  | "EDGE_BROWSER_UNSUPPORTED"
  | "EDGE_CHANNEL_UNSUPPORTED"
  | "EDGE_IDENTITY_UNVERIFIED"
  | "EDGE_EXECUTABLE_OUTSIDE_PIN"
  | "EDGE_SIGNER_MISMATCH"
  | "EDGE_IMAGE_DIGEST_INVALID"
  | "EDGE_PROFILE_NOT_ISOLATED"
  | "EDGE_PROFILE_NOT_FRESH"
  | "EDGE_LAUNCH_ARGUMENT_REFUSED"
  | "EDGE_DESTINATION_REFUSED"
  | "ORIGIN_INCOMPLETE"
  | "ORIGIN_OUTSIDE_SCOPE"
  | "AMBIGUOUS_ORIGIN"
  | "EDGE_WINDOW_LIFETIME_CHANGED"
  | "EDGE_SURFACE_REUSED"
  | "EDGE_TAB_COUNT_INVALID"
  | "TAB_DRIFT"
  | "ORIGIN_DRIFT"
  | "MODAL_STATE_CHANGED"
  | "FOCUS_DRIFT"
  | "GEOMETRY_DRIFT"
  | "DPI_DRIFT"
  | "FRAME_CHANGED"
  | "EDGE_UIA_SOURCE_INVALID"
  | "EDGE_CONTAINMENT_UNPROVEN"
  | "UNAVAILABLE_EDGE_TARGET_PROBE";

export type EdgeTargetRefusal = Readonly<{ ok: false; code: EdgeTargetCode; message: string; containmentProven: false }>;
const refuse = (code: EdgeTargetCode, message: string): EdgeTargetRefusal => Object.freeze({ ok: false as const, code, message, containmentProven: false as const });

const HEX64 = /^[a-f0-9]{64}$/u;
const safeText = (value: unknown, max: number): value is string => {
  if (typeof value !== "string" || value.length === 0 || value.length > max) return false;
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
};
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const sameRect = (a: Rect, b: Rect): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

function validRect(value: unknown): value is Rect {
  if (!isRecord(value)) return false;
  const { x, y, width, height } = value;
  return [x, y, width, height].every((number) => typeof number === "number" && Number.isFinite(number)) && (width as number) > 0 && (height as number) > 0;
}

export interface EdgeStableIdentity {
  readonly product: typeof EDGE_STABLE_PRODUCT;
  readonly channel: typeof EDGE_STABLE_CHANNEL;
  readonly executable: string;
  readonly imageSha256: string;
  readonly signer: string;
  readonly fileVersion: string;
}

/** Verify the pinned Stable identity. Beta/Dev/Canary, WebView, other browsers and a digest-only claim are refused. */
export function verifyPinnedEdgeStable(raw: unknown): Readonly<{ ok: true; identity: EdgeStableIdentity }> | EdgeTargetRefusal {
  if (!isRecord(raw)) return refuse("EDGE_IDENTITY_UNVERIFIED", "an Edge identity record is required");
  if (raw.product !== EDGE_STABLE_PRODUCT) return refuse("EDGE_BROWSER_UNSUPPORTED", "only Microsoft Edge is a supported browser target");
  if (raw.channel !== EDGE_STABLE_CHANNEL) return refuse("EDGE_CHANNEL_UNSUPPORTED", "only the Stable channel is supported");
  if (typeof raw.executable !== "string" || !EDGE_STABLE_EXECUTABLES.includes(raw.executable.replaceAll("/", "\\") as (typeof EDGE_STABLE_EXECUTABLES)[number])) return refuse("EDGE_EXECUTABLE_OUTSIDE_PIN", "the executable is not one of the exact installed Stable locations");
  if (typeof raw.imageSha256 !== "string" || !HEX64.test(raw.imageSha256)) return refuse("EDGE_IMAGE_DIGEST_INVALID", "a full SHA-256 image digest is required");
  if (raw.signer !== EDGE_STABLE_SIGNER) return refuse("EDGE_SIGNER_MISMATCH", "the Authenticode signer must be Microsoft Corporation");
  if (!safeText(raw.fileVersion, 64)) return refuse("EDGE_IDENTITY_UNVERIFIED", "a bounded file version is required");
  return Object.freeze({
    ok: true as const,
    identity: Object.freeze({
      product: EDGE_STABLE_PRODUCT,
      channel: EDGE_STABLE_CHANNEL,
      executable: raw.executable.replaceAll("/", "\\"),
      imageSha256: raw.imageSha256,
      signer: EDGE_STABLE_SIGNER,
      fileVersion: raw.fileVersion,
    }),
  });
}

/** Parse the dedicated loopback ERP origin and require the complete, unambiguous origin. */
export function parseLoopbackErpOrigin(value: unknown): Readonly<{ ok: true; origin: string }> | EdgeTargetRefusal {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) return refuse("ORIGIN_INCOMPLETE", "an origin string is required");
  if (/\s/u.test(value)) return refuse("AMBIGUOUS_ORIGIN", "the origin contains whitespace and cannot be read unambiguously");
  if ((value.match(/:\/\//gu) ?? []).length > 1) return refuse("AMBIGUOUS_ORIGIN", "the value contains more than one destination");
  if (/^(?:view-source|file|data|javascript|about|edge|chrome):/iu.test(value)) return refuse("ORIGIN_OUTSIDE_SCOPE", "only a loopback http ERP origin is supported");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse("ORIGIN_INCOMPLETE", "the value is not a complete absolute URL origin");
  }
  if (url.protocol !== "http:") return refuse("ORIGIN_OUTSIDE_SCOPE", "the dedicated ERP origin must use plain loopback http");
  if (url.hostname !== "127.0.0.1") return refuse("ORIGIN_OUTSIDE_SCOPE", "the dedicated ERP origin must be 127.0.0.1");
  if (!url.port) return refuse("ORIGIN_INCOMPLETE", "the dedicated ERP origin must state its port explicitly");
  if (url.username || url.password) return refuse("ORIGIN_OUTSIDE_SCOPE", "credentials are not an origin");
  return Object.freeze({ ok: true as const, origin: url.origin });
}

/** The exact server-side policy restriction: one loopback ERP origin, nothing else. */
export interface EdgeOriginPolicy {
  readonly origin: string;
  readonly allowedDestinations: readonly string[];
}

export function createEdgeOriginPolicy(origin: unknown): Readonly<{ ok: true; policy: EdgeOriginPolicy }> | EdgeTargetRefusal {
  const parsed = parseLoopbackErpOrigin(origin);
  if (!parsed.ok) return parsed;
  return Object.freeze({ ok: true as const, policy: Object.freeze({ origin: parsed.origin, allowedDestinations: Object.freeze([parsed.origin]) }) });
}

export interface EdgeLaunchPlan {
  readonly executable: string;
  readonly profileDirectory: string;
  readonly args: readonly string[];
  readonly origin: string;
  readonly windowCount: 1;
  readonly tabCount: 1;
  readonly containment: typeof EDGE_CONTAINMENT;
}

const FORBIDDEN_EDGE_ARGUMENTS = Object.freeze([
  "--remote-debugging-port", "--remote-debugging-pipe", "--remote-allow-origins", "--auto-open-devtools-for-tabs",
  "--headless", "--disable-web-security", "--user-data-dir", "--profile-directory", "--app", "--kiosk",
]);

const REAL_EDGE_PROFILE = /[\\/]microsoft[\\/]edge[\\/]user data(?:[\\/]|$)/iu;

/** Any model/user-supplied argument list is refused; only the fixed plan may launch the browser. */
function userArgsRefused(userArgs: readonly string[] | undefined): boolean {
  return userArgs !== undefined && (!Array.isArray(userArgs) || userArgs.length > 0);
}

/**
 * Build the one isolated visible Edge window. Only fixed arguments are used; a model/user-supplied
 * argument, a reused or real profile, a non-loopback origin or a second destination is refused.
 */
export function buildIsolatedEdgeLaunchPlan(input: Readonly<{
  identity: EdgeStableIdentity;
  profileDirectory: string;
  origin: string;
  freshProfile: boolean;
  userArgs?: readonly string[];
}>): Readonly<{ ok: true; plan: EdgeLaunchPlan }> | EdgeTargetRefusal {
  const identity = verifyPinnedEdgeStable(input.identity);
  if (!identity.ok) return identity;
  if (userArgsRefused(input.userArgs)) return refuse("EDGE_LAUNCH_ARGUMENT_REFUSED", "no model- or user-supplied launch arguments are accepted");
  const policy = createEdgeOriginPolicy(input.origin);
  if (!policy.ok) return policy;
  const profile = typeof input.profileDirectory === "string" ? input.profileDirectory.replaceAll("/", "\\") : "";
  if (!/^[A-Za-z]:\\/u.test(profile)) return refuse("EDGE_PROFILE_NOT_ISOLATED", "the profile directory must be an absolute private path");
  if (REAL_EDGE_PROFILE.test(profile)) return refuse("EDGE_PROFILE_NOT_ISOLATED", "the real Edge user profile can never be used");
  if (input.freshProfile !== true) return refuse("EDGE_PROFILE_NOT_FRESH", "a freshly created empty profile is required");

  const args = Object.freeze([
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-extensions",
    "--disable-component-update",
    "--disable-background-networking",
    "--disable-features=msEdgeIdentityFRE,msEdgeSyncFRE",
    "--no-service-autorun",
    "--new-window",
    policy.policy.origin,
  ]);
  if (!args[0].startsWith("--user-data-dir=") || args[0] !== `--user-data-dir=${profile}`) return refuse("EDGE_LAUNCH_ARGUMENT_REFUSED", "the isolated profile directory is the only user-data override");
  if (args.slice(1).some((arg) => FORBIDDEN_EDGE_ARGUMENTS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))) return refuse("EDGE_LAUNCH_ARGUMENT_REFUSED", "a forbidden browser capability was requested");
  if (args.filter((arg) => /^(?:https?|file|data|javascript):/iu.test(arg)).length !== 1) return refuse("EDGE_DESTINATION_REFUSED", "exactly one loopback destination is allowed");

  return Object.freeze({
    ok: true as const,
    plan: Object.freeze({
      executable: identity.identity.executable,
      profileDirectory: profile,
      args,
      origin: policy.policy.origin,
      windowCount: 1 as const,
      tabCount: 1 as const,
      containment: EDGE_CONTAINMENT,
    }),
  });
}

/** The verified Edge window lifetime the trusted-chrome read is bound to. */
export interface VerifiedEdgeWindow {
  readonly windowHandle: string;
  readonly processId: number;
  readonly processStartTime: string;
  readonly identity: EdgeStableIdentity;
  readonly profileDirectory: string;
  readonly surfaceGeneration: string;
  readonly originPolicy: EdgeOriginPolicy;
}

/** OS read-only trusted-chrome read: exactly the UIA ValuePattern of the verified window lifetime. */
export interface TrustedChromeReading {
  readonly source: "uia-value-pattern";
  readonly windowHandle: string;
  readonly processId: number;
  readonly processStartTime: string;
  readonly value: string;
  readonly readAt: number;
}

/**
 * A reader must be an OS UIA ValuePattern reader to count as containment proof. A synthetic
 * fixture is accepted only to exercise the parsing/drift logic and is marked unproven.
 */
export interface TrustedChromeReader {
  readonly provenance: "os-uia-value-pattern" | "synthetic-fixture";
  read(window: VerifiedEdgeWindow): TrustedChromeReading;
}

/** The window/content observation, never the title or the page. */
export interface VerifiedEdgeWindowState {
  readonly windowHandle: string;
  readonly processId: number;
  readonly processStartTime: string;
  readonly surfaceGeneration: string;
  readonly tabId: string;
  readonly tabCount: number;
  readonly contentRect: Rect;
  readonly dpiX: number;
  readonly dpiY: number;
  readonly foreground: boolean;
  readonly modal: "none" | "approved-target" | "unapproved" | "unknown";
  readonly visible: boolean;
  readonly minimized: boolean;
  readonly frameId: string;
  readonly capturedAt: number;
}

export interface EdgeWindowObserver {
  readonly provenance: "os-uia-window" | "synthetic-fixture";
  observe(window: VerifiedEdgeWindow): VerifiedEdgeWindowState;
}

export interface EdgeTargetSnapshot {
  readonly version: typeof APP_PILOT_EDGE_TARGET_VERSION;
  readonly windowHandle: string;
  readonly processId: number;
  readonly processStartTime: string;
  readonly surfaceGeneration: string;
  readonly tabId: string;
  readonly origin: string;
  readonly contentRect: Rect;
  readonly dpiX: number;
  readonly dpiY: number;
  readonly frameId: string;
  readonly capturedAt: number;
  readonly badge: string;
  /** True only for the OS UIA reader over a verified window lifetime, never for a fixture. */
  readonly containmentProven: boolean;
}

export interface EdgeTargetSnapshotResult extends Readonly<{ ok: true; snapshot: EdgeTargetSnapshot }> {}

function readingRefusal(reading: TrustedChromeReading, window: VerifiedEdgeWindow): EdgeTargetRefusal | undefined {
  if (reading.source !== "uia-value-pattern") return refuse("EDGE_UIA_SOURCE_INVALID", "the trusted origin must come from the UIA ValuePattern, not the title or page");
  if (reading.windowHandle !== window.windowHandle || reading.processId !== window.processId || reading.processStartTime !== window.processStartTime) return refuse("EDGE_WINDOW_LIFETIME_CHANGED", "the trusted-chrome read does not belong to the verified window lifetime");
  if (!Number.isSafeInteger(reading.readAt) || reading.readAt < 0) return refuse("EDGE_UIA_SOURCE_INVALID", "the trusted-chrome read has no valid timestamp");
  return undefined;
}

function observerRefusal(state: VerifiedEdgeWindowState, window: VerifiedEdgeWindow): EdgeTargetRefusal | undefined {
  if (state.windowHandle !== window.windowHandle || state.processId !== window.processId || state.processStartTime !== window.processStartTime) return refuse("EDGE_SURFACE_REUSED", "the observed window is not the verified window lifetime");
  if (state.surfaceGeneration !== window.surfaceGeneration) return refuse("EDGE_SURFACE_REUSED", "the observed surface generation changed");
  if (!safeText(state.tabId, 128)) return refuse("EDGE_TAB_COUNT_INVALID", "a single identified tab is required");
  if (state.tabCount !== 1) return refuse("EDGE_TAB_COUNT_INVALID", "exactly one visible tab is allowed");
  if (!state.visible || state.minimized) return refuse("FOCUS_DRIFT", "the isolated Edge window must be visible and not minimized");
  if (!state.foreground) return refuse("FOCUS_DRIFT", "the isolated Edge window must hold foreground focus");
  if (state.modal !== "none") return refuse("MODAL_STATE_CHANGED", "no browser modal may be open");
  if (!validRect(state.contentRect)) return refuse("GEOMETRY_DRIFT", "a complete content rectangle is required");
  if (typeof state.dpiX !== "number" || typeof state.dpiY !== "number" || !Number.isFinite(state.dpiX) || !Number.isFinite(state.dpiY) || state.dpiX < 48 || state.dpiX > 960 || state.dpiY < 48 || state.dpiY > 960) return refuse("DPI_DRIFT", "bounded content DPI is required");
  if (!safeText(state.frameId, 256) || !Number.isSafeInteger(state.capturedAt) || state.capturedAt < 0) return refuse("FRAME_CHANGED", "a bounded frame identity is required");
  return undefined;
}

/**
 * Produce one target snapshot from the verified window lifetime. Origin and content rectangle are
 * both required; an ambiguous or incomplete origin, a modal, focus loss, tab drift or a changed
 * lifetime refuses instead of retargeting.
 */
export function readEdgeTargetSnapshot(window: VerifiedEdgeWindow, reader: TrustedChromeReader, observer: EdgeWindowObserver): Readonly<{ ok: true; snapshot: EdgeTargetSnapshot }> | EdgeTargetRefusal {
  const reading = reader.read(window);
  const readRefusal = readingRefusal(reading, window);
  if (readRefusal) return readRefusal;
  const parsed = parseLoopbackErpOrigin(reading.value);
  if (!parsed.ok) return parsed;
  if (parsed.origin !== window.originPolicy.origin) return refuse("ORIGIN_OUTSIDE_SCOPE", "the read origin is not the approved loopback ERP origin");
  if (window.originPolicy.allowedDestinations.length !== 1 || window.originPolicy.allowedDestinations[0] !== parsed.origin) return refuse("EDGE_DESTINATION_REFUSED", "the window policy allows another destination");
  const state = observer.observe(window);
  const stateRefusal = observerRefusal(state, window);
  if (stateRefusal) return stateRefusal;
  const containmentProven = reader.provenance === "os-uia-value-pattern" && observer.provenance === "os-uia-window";
  return Object.freeze({
    ok: true as const,
    snapshot: Object.freeze({
      version: APP_PILOT_EDGE_TARGET_VERSION,
      windowHandle: state.windowHandle,
      processId: state.processId,
      processStartTime: state.processStartTime,
      surfaceGeneration: state.surfaceGeneration,
      tabId: state.tabId,
      origin: parsed.origin,
      contentRect: Object.freeze({ ...state.contentRect }),
      dpiX: state.dpiX,
      dpiY: state.dpiY,
      frameId: state.frameId,
      capturedAt: state.capturedAt,
      badge: containmentProven ? "edge-stable-isolated-proven" : "edge-stable-fixture-unproven",
      containmentProven,
    }),
  });
}

/** Drift between the pre-capture and pre-effect snapshots of the same window lifetime. */
export function compareEdgeTargetDrift(before: EdgeTargetSnapshot, after: EdgeTargetSnapshot): EdgeTargetRefusal | undefined {
  if (before === after) return undefined;
  if (before.windowHandle !== after.windowHandle || before.processId !== after.processId || before.processStartTime !== after.processStartTime) return refuse("EDGE_WINDOW_LIFETIME_CHANGED", "the browser window lifetime changed");
  if (before.surfaceGeneration !== after.surfaceGeneration) return refuse("EDGE_SURFACE_REUSED", "the browser surface generation changed");
  if (before.tabId !== after.tabId) return refuse("TAB_DRIFT", "the browser tab changed");
  if (before.origin !== after.origin) return refuse("ORIGIN_DRIFT", "the trusted origin changed");
  if (!sameRect(before.contentRect, after.contentRect)) return refuse("GEOMETRY_DRIFT", "the content rectangle changed");
  if (before.dpiX !== after.dpiX || before.dpiY !== after.dpiY) return refuse("DPI_DRIFT", "the content DPI changed");
  if (before.frameId !== after.frameId || after.capturedAt < before.capturedAt) return refuse("FRAME_CHANGED", "the observed frame is not a later frame of the same view");
  return undefined;
}

/**
 * Convert a *proven* Edge snapshot into an input-binding view. A fixture snapshot is refused:
 * containment cannot be claimed from a synthetic observation.
 */
export function edgeSnapshotToInputView(snapshot: EdgeTargetSnapshot, input: Readonly<{ viewId: string; stepId: string; appId: string; targetId: string }>): Readonly<{ ok: true; view: AppPilotTargetView }> | EdgeTargetRefusal {
  if (snapshot.containmentProven !== true) return refuse("EDGE_CONTAINMENT_UNPROVEN", "a fixture or unproven observation cannot become an Edge input target view");
  return Object.freeze({
    ok: true as const,
    view: Object.freeze({
      viewId: input.viewId,
      surface: "edge-browser" as AppPilotInputSurface,
      surfaceId: snapshot.tabId,
      surfaceGeneration: snapshot.surfaceGeneration,
      stepId: input.stepId,
      frameId: snapshot.frameId,
      capturedAt: snapshot.capturedAt,
      appId: input.appId,
      targetId: input.targetId,
      processId: snapshot.processId,
      processStartTime: snapshot.processStartTime,
      origin: snapshot.origin,
      contentRect: Object.freeze({ ...snapshot.contentRect }),
      dpiX: snapshot.dpiX,
      dpiY: snapshot.dpiY,
      complete: true as const,
      containment: "proven" as const,
    }),
  });
}

export interface EdgeTargetProbePorts {
  readonly reader?: TrustedChromeReader;
  readonly observer?: EdgeWindowObserver;
}

export type EdgeTargetProbeStatus = Readonly<{ status: "blocked"; code: "UNAVAILABLE_EDGE_TARGET_PROBE"; blocker: string }> | Readonly<{ status: "probe-configured"; code: "EDGE_TARGET_OK"; blocker: string }>;

export interface EdgeTargetProbe {
  readonly status: EdgeTargetProbeStatus;
  read(window: VerifiedEdgeWindow): Readonly<{ ok: true; snapshot: EdgeTargetSnapshot }> | EdgeTargetRefusal;
}

/**
 * Compose the probe. Without a real OS UIA reader and OS window observer the probe is
 * unavailable and every read refuses with the recorded blocker — no substitute is attempted.
 */
export function createWindowsEdgeTargetProbe(ports: EdgeTargetProbePorts = {}): EdgeTargetProbe {
  const available = ports.reader?.provenance === "os-uia-value-pattern" && ports.observer?.provenance === "os-uia-window";
  const status: EdgeTargetProbeStatus = available
    ? Object.freeze({ status: "probe-configured" as const, code: "EDGE_TARGET_OK" as const, blocker: EDGE_CONTAINMENT_STATUS.blocker })
    : EDGE_CONTAINMENT_STATUS;
  return Object.freeze({
    status,
    read(window: VerifiedEdgeWindow) {
      if (!available || !ports.reader || !ports.observer) return refuse("UNAVAILABLE_EDGE_TARGET_PROBE", EDGE_CONTAINMENT_STATUS.blocker);
      return readEdgeTargetSnapshot(window, ports.reader, ports.observer);
    },
  });
}
