/**
 * One capability/asset selector table for every native tuple AppPilot can run.
 *
 * This module is deliberately pure: it performs no filesystem, PATH, registry,
 * environment, shell, process or network work. A tuple that is not in the table
 * (another OS, another architecture, an older/newer protocol, or a capability the
 * tuple does not implement) is unavailable, lazily and by default. Adding a
 * platform is a table entry plus an implementation of the shared backend
 * interface — never an ambient discovery fallback.
 */
import type { NATIVE_PROTOCOL_VERSION } from "./native-wire.ts";

/** Wire protocol the selector table is built against (compile-time only, no runtime import). */
export type NativeProtocolVersion = typeof NATIVE_PROTOCOL_VERSION;

/** Capabilities a native backend can expose. `launch` is declared but unqualified. */
export const NATIVE_CAPABILITIES = ["observe", "capture", "input", "cleanup", "launch"] as const;
export type NativeCapability = (typeof NATIVE_CAPABILITIES)[number];
export const isNativeCapability = (value: unknown): value is NativeCapability => typeof value === "string" && (NATIVE_CAPABILITIES as readonly string[]).includes(value);

export type NativeCapabilityList = readonly NativeCapability[];
export type NativePlatformKey = "win-x64";

export type NativePlatformDescriptor = Readonly<{
  /** Table key, also the manifest `platform` field. */
  key: NativePlatformKey;
  platform: "win32";
  architecture: "x64";
  /** PE machine field the verified helper must carry. */
  architectureMachine: "AMD64";
  protocol: NativeProtocolVersion;
  sdk: "10.0.404";
  /** Package-relative bundle directory, POSIX separators in the table. */
  bundle: "native/artifacts/win-x64";
  helper: "AppPilot.Helper.exe";
  journalHost: "AppPilot.JournalHost.exe";
  executableFormat: "pe32+amd64";
  /** Capabilities this tuple actually implements and verifies. */
  capabilities: NativeCapabilityList;
  /** Declared capabilities this tuple does not implement; never inferred as available. */
  unavailableCapabilities: NativeCapabilityList;
  /** Fixed creation/resolution facts, asserted by tests and the asset validator. */
  resolution: Readonly<{ mode: "package-owned-exact-path"; pathSearch: false; shell: false; download: false; ambient: false; substituteOnFailure: false }>;
}>;

export const WINDOWS_X64_PLATFORM: NativePlatformDescriptor = Object.freeze({
  key: "win-x64",
  platform: "win32",
  architecture: "x64",
  architectureMachine: "AMD64",
  protocol: 2 as NativeProtocolVersion,
  sdk: "10.0.404",
  bundle: "native/artifacts/win-x64",
  helper: "AppPilot.Helper.exe",
  journalHost: "AppPilot.JournalHost.exe",
  executableFormat: "pe32+amd64",
  capabilities: Object.freeze(["observe", "capture", "input", "cleanup"] as NativeCapability[]),
  unavailableCapabilities: Object.freeze(["launch"] as NativeCapability[]),
  resolution: Object.freeze({ mode: "package-owned-exact-path", pathSearch: false, shell: false, download: false, ambient: false, substituteOnFailure: false }),
});

/** The complete supported table. Unlisted tuples are absent, not dynamically probed. */
export const NATIVE_PLATFORM_TABLE: readonly NativePlatformDescriptor[] = Object.freeze([WINDOWS_X64_PLATFORM]);

export type NativePlatformRefusalCode =
  | "NATIVE_PLATFORM_UNSUPPORTED"
  | "NATIVE_ARCHITECTURE_UNSUPPORTED"
  | "NATIVE_PROTOCOL_UNSUPPORTED"
  | "NATIVE_CAPABILITY_UNKNOWN"
  | "NATIVE_CAPABILITY_UNAVAILABLE";

export type NativePlatformSelection =
  | Readonly<{ available: true; descriptor: NativePlatformDescriptor }>
  | Readonly<{ available: false; code: NativePlatformRefusalCode; message: string; platform: string; arch: string }>;

/** Stable diagnostic message; the supported tuple and no fallback. */
export const NATIVE_PLATFORM_MESSAGE = "AppPilot native helper supports Windows x64 only";

export type NativePlatformQuery = Readonly<{
  platform?: string;
  arch?: string;
  protocol?: number;
  /** Capabilities the caller will actually use; unknown/unimplemented ones refuse. */
  required?: readonly string[];
}>;

/** Table lookup by manifest platform key (`win-x64`), no OS probing. */
export function nativePlatformByKey(key: unknown): NativePlatformDescriptor | undefined {
  return typeof key === "string" ? NATIVE_PLATFORM_TABLE.find((entry) => entry.key === key) : undefined;
}

function refusal(code: NativePlatformRefusalCode, message: string, platform: string, arch: string): NativePlatformSelection {
  return Object.freeze({ available: false as const, code, message, platform, arch });
}

/**
 * Resolve one supported tuple or an explicit refusal. Order is stable:
 * platform, architecture, protocol, required capabilities.
 */
export function selectNativePlatform(query: NativePlatformQuery = {}): NativePlatformSelection {
  const platform = query.platform ?? (typeof process === "object" && process && typeof process.platform === "string" ? process.platform : "unknown");
  const arch = query.arch ?? (typeof process === "object" && process && typeof process.arch === "string" ? process.arch : "unknown");
  const entry = NATIVE_PLATFORM_TABLE.find((candidate) => candidate.platform === platform && candidate.architecture === arch);
  if (!entry) {
    const samePlatform = NATIVE_PLATFORM_TABLE.some((candidate) => candidate.platform === platform);
    return samePlatform
      ? refusal("NATIVE_ARCHITECTURE_UNSUPPORTED", `${NATIVE_PLATFORM_MESSAGE}; ${platform}/${arch} is not a supported architecture`, platform, arch)
      : refusal("NATIVE_PLATFORM_UNSUPPORTED", NATIVE_PLATFORM_MESSAGE, platform, arch);
  }
  if (query.protocol !== undefined && query.protocol !== entry.protocol) {
    return refusal("NATIVE_PROTOCOL_UNSUPPORTED", `AppPilot native helper protocol ${String(query.protocol)} is not supported for ${entry.key}; expected ${entry.protocol}`, platform, arch);
  }
  for (const capability of query.required ?? []) {
    if (!(NATIVE_CAPABILITIES as readonly string[]).includes(capability)) return refusal("NATIVE_CAPABILITY_UNKNOWN", `unknown AppPilot native capability: ${capability}`, platform, arch);
    if (!entry.capabilities.includes(capability as NativeCapability)) return refusal("NATIVE_CAPABILITY_UNAVAILABLE", `AppPilot ${capability} is unavailable for ${entry.key}`, platform, arch);
  }
  return Object.freeze({ available: true as const, descriptor: entry });
}

/** Package-relative bundle segments for a trusted root join (never a discovered path). */
export function nativeBundleSegments(descriptor: NativePlatformDescriptor = WINDOWS_X64_PLATFORM): readonly string[] {
  return Object.freeze(descriptor.bundle.split("/"));
}

/** Exact manifest keys a schema-3 asset manifest may carry. */
export const NATIVE_ASSET_MANIFEST_KEYS = Object.freeze([
  "schema",
  "package",
  "platform",
  "architecture",
  "protocol",
  "sdk",
  "selfContained",
  "helper",
  "journalHost",
  "capabilities",
  "files",
] as const);

/** Legacy schema-1 keys; architecture/capabilities did not exist and are not inferred. */
export const NATIVE_ASSET_MANIFEST_LEGACY_KEYS = Object.freeze([
  "schema",
  "package",
  "platform",
  "protocol",
  "sdk",
  "selfContained",
  "helper",
  "files",
] as const);

/** Bounds-check the DOS/PE headers and require AMD64 + PE32+ before execution. */
export function isPe32PlusAmd64(bytes: Uint8Array): boolean {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 0x40 || b[0] !== 0x4d || b[1] !== 0x5a) return false;
  const pe = b.readUInt32LE(0x3c);
  return pe >= 0x40 && pe <= b.length - 26 && b.toString("ascii", pe, pe + 4) === "PE\0\0" && b.readUInt16LE(pe + 4) === 0x8664 && b.readUInt16LE(pe + 24) === 0x20b;
}

/** Cheap transport sanity check only; the verified bundle still requires the full PE check. */
export function hasDosMzHeader(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a;
}
