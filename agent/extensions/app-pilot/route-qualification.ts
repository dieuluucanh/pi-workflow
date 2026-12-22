/**
 * Production host-owned execution-route qualification and fact derivation.
 *
 * Every RouteFacts field has exactly one host-owned source:
 * - hostBuild/workerBuild: the verified native asset manifest digest from
 *   native-assets.ts (index.ts verifies the installed bundle and passes the
 *   digest into RuntimeHost; the sentinel is never a qualified build and
 *   "unreported" is never accepted);
 * - app: the approved grant scope appId;
 * - controlClass: the fixed bounded value "window-root" for every existing-local
 *   route decision (an observed editor controlType stays semantic observation /
 *   opaque-reference evidence and is never part of the support key);
 * - controlVersion: String(LOCAL_SEMANTIC_PROTOCOL_VERSION);
 * - exclusionMethod: the reservation driver capability
 *   (per-window-enablewindow, cooperative-fixture, or none);
 * - liveAuthority: host-owned verification state only.
 *
 * The extension keeps one active target/grant per runtime. A second grant in
 * the same generation replaces the flat target facts through updateFacts,
 * which bumps the authority revision and invalidates prior route handles.
 */
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  ExecutionRouteAuthority,
  ExecutionRouteLedger,
  createDefaultExecutionRouteLedger,
  supportKeyOf,
  validateSupportEntry,
  type RouteFacts,
  type SupportEntry,
} from "./execution-route.ts";
import { LOCAL_SEMANTIC_PROTOCOL_VERSION } from "./local-protocol.ts";
import { LOCAL_ROUTE_OPERATIONS, localRouteForOperation, type RouteMode } from "./local-route-mapping.ts";
import { NATIVE_CAPABILITIES, WINDOWS_X64_PLATFORM, selectNativePlatform, type NativeCapability } from "./native-platforms.ts";
import type { ReservationDriver } from "./target-reservation.ts";

export const ROUTE_QUALIFICATION_VERSION = 1 as const;
export const ROUTE_QUALIFICATION_MANIFEST_SCHEMA = "apppilot-route-qualification-v1" as const;
export const ROUTE_QUALIFICATION_MANIFEST_FILENAME = "route-qualification.json" as const;
export const ROUTE_QUALIFICATION_MAX_MANIFEST_BYTES = 256 * 1024;
export const ROUTE_QUALIFICATION_MAX_ENTRIES = 128;
/** The exact five operation/semantics pairs LocalUiaBackend route-checks; release/cancel check no route. */
export const LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS = Object.freeze([
  Object.freeze({ operation: "inspect", semantics: "inspect" }),
  Object.freeze({ operation: "reserve", semantics: "lifecycle" }),
  Object.freeze({ operation: "act-set-empty-text", semantics: "set-empty-text" }),
  Object.freeze({ operation: "compare", semantics: "inspect" }),
  Object.freeze({ operation: "verify", semantics: "inspect" }),
  Object.freeze({ operation: "invoke", semantics: "invoke" }),
  Object.freeze({ operation: "toggle", semantics: "toggle" }),
  Object.freeze({ operation: "select", semantics: "select" }),
  Object.freeze({ operation: "expand-collapse", semantics: "expand-collapse" }),
  Object.freeze({ operation: "set-value", semantics: "set-value" }),
  Object.freeze({ operation: "act-scroll", semantics: "scroll" }),
  Object.freeze({ operation: "read", semantics: "read" }),
  Object.freeze({ operation: "act-wait", semantics: "wait" }),
] as const);
export const LOCAL_ROUTE_CONTROL_CLASS = "window-root" as const;
export const LOCAL_ROUTE_CONTROL_VERSION = String(LOCAL_SEMANTIC_PROTOCOL_VERSION);
/** Explicitly unverified build sentinel; it never matches a qualified support entry. */
export const ROUTE_BUILD_UNVERIFIED = "native-assets-unverified" as const;
export const ROUTE_EXCLUSION_METHODS = ["provider-preserving-shield", "per-window-enablewindow", "cooperative-fixture", "none"] as const;
export type RouteExclusionMethod = (typeof ROUTE_EXCLUSION_METHODS)[number];

const FIELD = /^[A-Za-z0-9_.:+/-]{1,160}$/u;
const PRINTABLE = /^[\x20-\x7E]{1,160}$/u;

export type RouteTargetIdentity = Readonly<{
  appId?: string;
  processId?: number;
  processStartTime?: number | string;
  windowHandle?: string;
}>;

export type RouteObservationLike = Readonly<{
  controlType: string;
  documentRef: string;
  controlRef: string;
}>;

export type RouteObservationEvidence = Readonly<{
  controlType: string;
  documentRef: string;
  controlRef: string;
}>;

/** The reservation driver's own host-declared exclusion capability. */
export function exclusionMethodForDriver(driver?: Pick<ReservationDriver, "exclusionMethod"> | undefined): RouteExclusionMethod {
  const method = driver?.exclusionMethod;
  return method === "provider-preserving-shield" || method === "per-window-enablewindow" || method === "cooperative-fixture" || method === "none" ? method : "none";
}

/** Host build/worker build fact: only the verified manifest digest is accepted. */
export function verifiedBuildFact(manifestDigest: unknown): string {
  if (typeof manifestDigest === "string" && manifestDigest !== "unreported" && manifestDigest !== ROUTE_BUILD_UNVERIFIED && FIELD.test(manifestDigest)) return manifestDigest.slice(0, 160);
  return ROUTE_BUILD_UNVERIFIED;
}

/** Canonical target reference shared by runtime route decisions and grant/observation facts. */
export function routeTargetRef(target: RouteTargetIdentity | undefined): string {
  if (!target || typeof target !== "object") return "runtime:target";
  const raw = `${target.appId ?? "target"}:${target.processId ?? 0}:${target.processStartTime ?? 0}:${target.windowHandle ?? "window"}`;
  return FIELD.test(raw) ? raw.slice(0, 160) : "runtime:target";
}

export type LocalRouteFactsInput = Readonly<{
  generation: string;
  /** Verified native asset manifest digest exported by native-assets.ts. */
  manifestDigest?: string;
  os?: string;
  appId?: string;
  target?: RouteTargetIdentity;
  targetRef?: string;
  documentRef?: string;
  controlRef?: string;
  /** Host-owned reservation driver; its capability is the exclusionMethod source. */
  reservationDriver?: Pick<ReservationDriver, "exclusionMethod">;
  /** Explicit host-declared exclusion capability when no driver is supplied. */
  exclusionMethod?: RouteExclusionMethod;
  /** Host-owned verification state only. Never model supplied. */
  liveAuthority?: boolean;
  environmentId?: string;
  evidenceRevision?: string;
}>;

function boundedField(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !FIELD.test(value)) throw new TypeError(`${name} must be a bounded identifier`);
  return value.slice(0, 160);
}

/** Derive the complete flat RouteFacts record from named host-owned sources. */
export function deriveLocalRouteFacts(input: LocalRouteFactsInput): RouteFacts {
  if (!input || typeof input !== "object") throw new TypeError("route facts input is required");
  const hostBuild = verifiedBuildFact(input.manifestDigest);
  const os = typeof input.os === "string" && FIELD.test(input.os) ? input.os.slice(0, 160) : `${process.platform}-${process.arch}`;
  const app = typeof input.appId === "string" && FIELD.test(input.appId) ? input.appId.slice(0, 160) : "unknown";
  let targetRef: string | undefined;
  if (input.targetRef !== undefined) {
    targetRef = typeof input.targetRef === "string" && FIELD.test(input.targetRef) ? input.targetRef.slice(0, 160) : "runtime:target";
  } else if (input.target) {
    targetRef = routeTargetRef(input.target);
  }
  const documentRef = boundedField(input.documentRef, "documentRef");
  const controlRef = boundedField(input.controlRef, "controlRef");
  let exclusionMethod: RouteExclusionMethod;
  if (input.reservationDriver !== undefined) {
    exclusionMethod = exclusionMethodForDriver(input.reservationDriver);
  } else if (input.exclusionMethod !== undefined && (ROUTE_EXCLUSION_METHODS as readonly string[]).includes(input.exclusionMethod)) {
    exclusionMethod = input.exclusionMethod;
  } else {
    exclusionMethod = "none";
  }
  const generation = typeof input.generation === "string" && FIELD.test(input.generation) ? input.generation.slice(0, 160) : input.generation;
  const environmentId = typeof input.environmentId === "string" && FIELD.test(input.environmentId) ? input.environmentId.slice(0, 160) : undefined;
  const evidenceRevision = typeof input.evidenceRevision === "string" && FIELD.test(input.evidenceRevision) ? input.evidenceRevision.slice(0, 160) : undefined;
  return Object.freeze({
    hostBuild,
    workerBuild: hostBuild,
    os,
    app,
    controlClass: LOCAL_ROUTE_CONTROL_CLASS,
    controlVersion: LOCAL_ROUTE_CONTROL_VERSION,
    exclusionMethod,
    liveAuthority: input.liveAuthority === true,
    ...(evidenceRevision ? { evidenceRevision } : {}),
    ...(targetRef ? { targetRef } : {}),
    ...(environmentId ? { environmentId } : {}),
    ...(typeof generation === "string" && generation ? { generation } : {}),
    ...(documentRef ? { documentRef } : {}),
    ...(controlRef ? { controlRef } : {}),
  });
}

export type ProductionRouteAuthorityOptions = LocalRouteFactsInput & Readonly<{
  ledger?: ExecutionRouteLedger;
}>;

/** Production host-owned route-authority factory using the closed execution-route schemas. */
export function createProductionRouteAuthority(options: ProductionRouteAuthorityOptions): ExecutionRouteAuthority {
  if (!options || typeof options !== "object") throw new TypeError("production route authority requires options");
  return new ExecutionRouteAuthority({
    ledger: options.ledger ?? createDefaultExecutionRouteLedger(),
    generation: options.generation,
    facts: deriveLocalRouteFacts(options),
  });
}

export type GrantRouteFactsInput = RouteTargetIdentity & Readonly<{
  appId: string;
  targetRef?: string;
  documentRef?: string;
  controlRef?: string;
  /** True only after the host has verified/minted the approved grant. */
  liveAuthority: boolean;
}>;

/**
 * Flat facts for the single active target/grant. documentRef/controlRef are
 * explicitly cleared when omitted so a second grant replaces the prior target.
 */
export function routeFactsForGrant(input: GrantRouteFactsInput): Partial<RouteFacts> {
  if (!input || typeof input !== "object") throw new TypeError("grant route facts input is required");
  const app = typeof input.appId === "string" && FIELD.test(input.appId) ? input.appId.slice(0, 160) : "unknown";
  const targetRef = typeof input.targetRef === "string" && FIELD.test(input.targetRef)
    ? input.targetRef.slice(0, 160)
    : routeTargetRef({ appId: input.appId, processId: input.processId, processStartTime: input.processStartTime, windowHandle: input.windowHandle });
  const documentRef = boundedField(input.documentRef, "documentRef");
  const controlRef = boundedField(input.controlRef, "controlRef");
  return Object.freeze({
    app,
    targetRef,
    controlClass: LOCAL_ROUTE_CONTROL_CLASS,
    controlVersion: LOCAL_ROUTE_CONTROL_VERSION,
    documentRef,
    controlRef,
    liveAuthority: input.liveAuthority === true,
  } as Partial<RouteFacts>);
}

export function updateRouteFactsForGrant(authority: Pick<ExecutionRouteAuthority, "updateFacts">, input: GrantRouteFactsInput): void {
  authority.updateFacts(routeFactsForGrant(input));
}

/** Runtime-derived local route support. Never an operator-installed manifest or digest-keyed table. */
export type LocalRouteSupportDiagnostics = Readonly<{
  source: "runtime-native-assets";
  status: "available" | "unavailable";
  reason: string;
  platform: string;
  capabilities: readonly string[];
  protocolVersion: number;
  modes: Readonly<Record<RouteMode, readonly string[]>>;
}>;

export type RuntimeLocalRouteSupportInput = Readonly<{
  /** Verified manifest digest from validateNativeBundle; missing/invalid leaves every route refused. */
  manifestDigest?: string;
  /** Capabilities returned by validateNativeBundle; absent uses the selector descriptor for a test host. */
  capabilities?: readonly string[];
  os?: string;
  platform?: string;
  arch?: string;
  protocolVersion?: number;
}>;

const EMPTY_MODES: Readonly<Record<RouteMode, readonly string[]>> = Object.freeze({ "background-uia": Object.freeze([]), "foreground-takeover": Object.freeze([]) });
const NATIVE_CAPABILITY_SET: readonly string[] = NATIVE_CAPABILITIES;

function requiredNativeCapability(operation: string, semantics: string, mode: RouteMode): NativeCapability | undefined {
  if (operation === "capture") return "capture";
  if (operation === "launch") return "launch";
  if (mode === "foreground-takeover") return "input";
  if (mode === "background-uia" || semantics === "inspect" || semantics === "set-empty-text" || operation === "reserve") return "observe";
  return undefined;
}

/**
 * Build the closed runtime-derived local support ledger from verified native asset
 * capabilities, the native-platforms selector descriptor, host OS/arch and the local
 * semantic protocol version. A missing/tampered digest or unsupported platform yields
 * an empty ledger, so every route refuses rather than falling back to a file or env.
 */
export function createRuntimeLocalRouteSupport(input: RuntimeLocalRouteSupportInput = {}): Readonly<{ ledger: ExecutionRouteLedger; diagnostics: LocalRouteSupportDiagnostics }> {
  const os = typeof input.os === "string" && FIELD.test(input.os) ? input.os : `${process.platform}-${process.arch}`;
  const [osPlatform, osArch] = os.includes("-") ? os.split("-", 2) : [input.platform ?? process.platform, input.arch ?? process.arch];
  const platform = input.platform ?? osPlatform ?? process.platform;
  const arch = input.arch ?? osArch ?? process.arch;
  const protocolVersion = input.protocolVersion ?? WINDOWS_X64_PLATFORM.protocol;
  const ledger = new ExecutionRouteLedger();
  const unavailable = (reason: string, capabilities: readonly string[] = []): Readonly<{ ledger: ExecutionRouteLedger; diagnostics: LocalRouteSupportDiagnostics }> => Object.freeze({
    ledger,
    diagnostics: Object.freeze({ source: "runtime-native-assets" as const, status: "unavailable" as const, reason, platform: `${platform}-${arch}`, capabilities: Object.freeze([...capabilities]), protocolVersion, modes: EMPTY_MODES }),
  });
  const selection = selectNativePlatform({ platform, arch, protocol: protocolVersion });
  if (!selection.available) return unavailable(selection.code);
  const descriptor = selection.descriptor;
  if (LOCAL_SEMANTIC_PROTOCOL_VERSION < 1) return unavailable("LOCAL_SEMANTIC_PROTOCOL_UNSUPPORTED");
  const hostBuild = verifiedBuildFact(input.manifestDigest);
  if (hostBuild === ROUTE_BUILD_UNVERIFIED) return unavailable("NATIVE_ASSET_UNVERIFIED");
  const requested = input.capabilities === undefined ? descriptor.capabilities : input.capabilities.filter((item): item is NativeCapability => NATIVE_CAPABILITY_SET.includes(item));
  const capabilities = descriptor.capabilities.filter((item) => requested.includes(item));
  if (!capabilities.length) return unavailable("NATIVE_CAPABILITIES_UNAVAILABLE");
  const availableByMode: Record<RouteMode, string[]> = { "background-uia": [], "foreground-takeover": [] };
  const evidenceRevision = `runtime-local-v${String(LOCAL_SEMANTIC_PROTOCOL_VERSION)}`;
  for (const operation of LOCAL_ROUTE_OPERATIONS) {
    const mapping = localRouteForOperation(operation);
    if (!mapping) continue;
    const required = requiredNativeCapability(mapping.operation, mapping.semantics, mapping.mode);
    // Zero-setup local app launch is host-owned process resolution/creation; it is
    // qualified by the verified native bundle/platform rather than a helper capability.
    if (mapping.operation !== "launch" && (!required || !capabilities.includes(required))) continue;
    // The reservation driver is the live host exclusion fact; accept every closed host method
    // here so the authority match never depends on a pre-installed qualification file.
    for (const exclusionMethod of ROUTE_EXCLUSION_METHODS) {
      const registered = ledger.register({
        method: "local-uia",
        hostBuild,
        workerBuild: hostBuild,
        os,
        app: "*",
        controlClass: LOCAL_ROUTE_CONTROL_CLASS,
        controlVersion: LOCAL_ROUTE_CONTROL_VERSION,
        operation: mapping.operation,
        semantics: mapping.semantics,
        exclusionMethod,
        state: "qualified",
        proof: Object.freeze({ verified: true, observedAt: 0, evidenceRevision }),
      });
      if (!registered.ok) throw new TypeError(`runtime local route entry refused: ${registered.code}`);
    }
    if (!availableByMode[mapping.mode].includes(operation)) availableByMode[mapping.mode].push(operation);
  }
  const modes = Object.freeze({
    "background-uia": Object.freeze(availableByMode["background-uia"].slice().sort()),
    "foreground-takeover": Object.freeze(availableByMode["foreground-takeover"].slice().sort()),
  });
  return Object.freeze({
    ledger,
    diagnostics: Object.freeze({ source: "runtime-native-assets" as const, status: "available" as const, reason: "RUNTIME_LOCAL_CAPABILITIES_VERIFIED", platform: `${platform}-${arch}`, capabilities: Object.freeze([...capabilities]), protocolVersion, modes }),
  });
}

/** Validate observed editor evidence; controlType is diagnostics evidence, never a support key. */
export function observationRouteEvidence(observation: RouteObservationLike): RouteObservationEvidence {
  if (!observation || typeof observation !== "object") throw new TypeError("semantic observation is required");
  if (typeof observation.controlType !== "string" || !PRINTABLE.test(observation.controlType)) throw new TypeError("controlType must be bounded printable text");
  const documentRef = boundedField(observation.documentRef, "documentRef");
  const controlRef = boundedField(observation.controlRef, "controlRef");
  if (!documentRef || !controlRef) throw new TypeError("documentRef and controlRef are required");
  return Object.freeze({ controlType: observation.controlType.slice(0, 160), documentRef, controlRef });
}

/**
 * Record resolved opaque document/control references after a semantic observation.
 * The fixed window-root controlClass is never replaced by the observed controlType.
 */
export function recordObservationRouteFacts(authority: Pick<ExecutionRouteAuthority, "updateFacts">, observation: RouteObservationLike): RouteObservationEvidence {
  const evidence = observationRouteEvidence(observation);
  authority.updateFacts({ documentRef: evidence.documentRef, controlRef: evidence.controlRef });
  return evidence;
}

/** Host-owned revocation update: clear target facts and invalidate every route handle. */
export function revokeProductionRouteAuthority(authority: ExecutionRouteAuthority): void {
  authority.updateFacts({ app: "unknown", targetRef: undefined, documentRef: undefined, controlRef: undefined, liveAuthority: false });
  authority.invalidate();
}

/**
 * Host-owned qualification manifest and its only fixed path under the agent dir.
 *
 * The manifest is closed: exact top-level keys, version 1, the fixed schema name,
 * a bounded evidenceRevision shared by every entry proof, and entries that pass
 * validateSupportEntry. The loader never reads project settings, model input,
 * environment variables or any alternate path.
 */
export type RouteQualificationManifest = Readonly<{
  version: typeof ROUTE_QUALIFICATION_VERSION;
  schema: typeof ROUTE_QUALIFICATION_MANIFEST_SCHEMA;
  evidenceRevision: string;
  entries: readonly SupportEntry[];
}>;

export type RouteQualificationDiagnostics = Readonly<{
  status: "loaded" | "missing" | "malformed";
  reason: string;
  entryCount: number;
  evidenceRevision?: string;
  entryIndex?: number;
}>;

export type RouteQualificationValidationResult =
  | Readonly<{ ok: true; manifest: RouteQualificationManifest }>
  | Readonly<{ ok: false; code: string; entryIndex?: number }>;

export type RouteQualificationSourceResult = RouteQualificationValidationResult;

export type RouteQualificationLoadResult = Readonly<{
  ledger: ExecutionRouteLedger;
  manifest?: RouteQualificationManifest;
  diagnostics: RouteQualificationDiagnostics;
}>;

export type RouteQualificationInstallInput = Readonly<{
  agentDir: string;
  sourcePath: string;
}>;

export type RouteQualificationInstallResult =
  | Readonly<{ ok: true; manifest: RouteQualificationManifest; diagnostics: RouteQualificationDiagnostics }>
  | Readonly<{ ok: false; code: string; entryIndex?: number }>;

const MANIFEST_FIELDS = ["version", "schema", "evidenceRevision", "entries"] as const;
const isPlainRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const boundedReason = (value: unknown): string => {
  const normalized = String(value ?? "ROUTE_QUALIFICATION_MALFORMED").replace(/[^A-Za-z0-9_]/gu, "_").slice(0, 64);
  return /^[A-Z][A-Z0-9_]{0,63}$/u.test(normalized) ? normalized : "ROUTE_QUALIFICATION_MALFORMED";
};
const manifestDiagnostics = (status: RouteQualificationDiagnostics["status"], reason: string, entryIndex?: number, evidenceRevision?: string, entryCount = 0): RouteQualificationDiagnostics => Object.freeze({
  status,
  reason: boundedReason(reason),
  entryCount,
  ...(evidenceRevision === undefined ? {} : { evidenceRevision }),
  ...(entryIndex === undefined ? {} : { entryIndex }),
});
const missingDiagnostics = (): RouteQualificationDiagnostics => manifestDiagnostics("missing", "ROUTE_QUALIFICATION_MISSING");
const malformedDiagnostics = (reason: string, entryIndex?: number): RouteQualificationDiagnostics => manifestDiagnostics("malformed", reason, entryIndex);
const fsErrorCode = (error: unknown): string | undefined => error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : undefined;

/** Fixed host-owned path: <agentDir>/runtime/app-pilot/route-qualification.json. */
export function routeQualificationPath(agentDir: string): string {
  if (typeof agentDir !== "string" || !agentDir.trim()) throw new TypeError("agentDir is required");
  return path.join(path.resolve(agentDir), "runtime", "app-pilot", ROUTE_QUALIFICATION_MANIFEST_FILENAME);
}

/** Closed manifest validation; any failure leaves the caller with an empty ledger. */
export function validateRouteQualificationManifest(input: unknown): RouteQualificationValidationResult {
  if (!isPlainRecord(input)) return { ok: false, code: "ROUTE_QUALIFICATION_MANIFEST_INVALID" };
  const keys = Object.keys(input);
  if (keys.some((key) => !(MANIFEST_FIELDS as readonly string[]).includes(key))) return { ok: false, code: "ROUTE_QUALIFICATION_MANIFEST_UNKNOWN_FIELD" };
  if (keys.length !== MANIFEST_FIELDS.length || MANIFEST_FIELDS.some((key) => !Object.hasOwn(input, key))) return { ok: false, code: "ROUTE_QUALIFICATION_MANIFEST_MISSING_FIELD" };
  if (input.version !== ROUTE_QUALIFICATION_VERSION) return { ok: false, code: "ROUTE_QUALIFICATION_VERSION_UNSUPPORTED" };
  if (input.schema !== ROUTE_QUALIFICATION_MANIFEST_SCHEMA) return { ok: false, code: "ROUTE_QUALIFICATION_SCHEMA_UNSUPPORTED" };
  if (typeof input.evidenceRevision !== "string" || !FIELD.test(input.evidenceRevision)) return { ok: false, code: "ROUTE_QUALIFICATION_EVIDENCE_REVISION_INVALID" };
  if (!Array.isArray(input.entries)) return { ok: false, code: "ROUTE_QUALIFICATION_ENTRIES_INVALID" };
  if (input.entries.length > ROUTE_QUALIFICATION_MAX_ENTRIES) return { ok: false, code: "ROUTE_QUALIFICATION_ENTRIES_TOO_MANY" };
  const seen = new Set<string>();
  const entries: SupportEntry[] = [];
  for (let index = 0; index < input.entries.length; index += 1) {
    const validated = validateSupportEntry(input.entries[index]);
    if (!validated.ok) return { ok: false, code: `ROUTE_QUALIFICATION_${validated.code}`, entryIndex: index };
    const entry = validated.entry;
    if (entry.proof.evidenceRevision !== input.evidenceRevision) return { ok: false, code: "ROUTE_QUALIFICATION_EVIDENCE_MISMATCH", entryIndex: index };
    const key = supportKeyOf(entry);
    if (!key) return { ok: false, code: "ROUTE_QUALIFICATION_ENTRY_INVALID", entryIndex: index };
    if (seen.has(key)) return { ok: false, code: "ROUTE_QUALIFICATION_ENTRY_DUPLICATE", entryIndex: index };
    seen.add(key);
    entries.push(entry);
  }
  const manifest: RouteQualificationManifest = Object.freeze({
    version: ROUTE_QUALIFICATION_VERSION,
    schema: ROUTE_QUALIFICATION_MANIFEST_SCHEMA,
    evidenceRevision: input.evidenceRevision,
    entries: Object.freeze(entries),
  });
  return { ok: true, manifest };
}

/**
 * Load the fixed host-owned manifest into a fresh ledger. A missing or malformed
 * manifest always returns an empty ledger plus a bounded diagnostics reason; it
 * never falls back to another path or an unqualified entry.
 */
export function loadRouteQualificationLedger(agentDir: string): RouteQualificationLoadResult {
  const empty = new ExecutionRouteLedger();
  let manifestPath: string;
  try { manifestPath = routeQualificationPath(agentDir); } catch { return { ledger: empty, diagnostics: malformedDiagnostics("ROUTE_QUALIFICATION_MANIFEST_INVALID") }; }
  let text: string;
  try {
    const info = statSync(manifestPath);
    if (!info.isFile()) return { ledger: empty, diagnostics: malformedDiagnostics("ROUTE_QUALIFICATION_MANIFEST_NOT_FILE") };
    if (info.size > ROUTE_QUALIFICATION_MAX_MANIFEST_BYTES) return { ledger: empty, diagnostics: malformedDiagnostics("ROUTE_QUALIFICATION_MANIFEST_TOO_LARGE") };
    text = readFileSync(manifestPath, "utf8");
  } catch (error) {
    return fsErrorCode(error) === "ENOENT"
      ? { ledger: empty, diagnostics: missingDiagnostics() }
      : { ledger: empty, diagnostics: malformedDiagnostics("ROUTE_QUALIFICATION_READ_FAILED") };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { ledger: empty, diagnostics: malformedDiagnostics("ROUTE_QUALIFICATION_JSON_INVALID") }; }
  const validated = validateRouteQualificationManifest(parsed);
  if (!validated.ok) return { ledger: empty, diagnostics: malformedDiagnostics(validated.code, validated.entryIndex) };
  const ledger = new ExecutionRouteLedger();
  for (let index = 0; index < validated.manifest.entries.length; index += 1) {
    const registered = ledger.register(validated.manifest.entries[index]);
    if (!registered.ok) return { ledger: new ExecutionRouteLedger(), diagnostics: malformedDiagnostics(`ROUTE_QUALIFICATION_${registered.code}`, index) };
  }
  return {
    ledger,
    manifest: validated.manifest,
    diagnostics: manifestDiagnostics("loaded", "ROUTE_QUALIFICATION_LOADED", undefined, validated.manifest.evidenceRevision, validated.manifest.entries.length),
  };
}

/** Read and validate one human-supplied manifest file before any install or confirmation. */
export function readRouteQualificationManifestSource(sourcePath: string): RouteQualificationSourceResult {
  if (typeof sourcePath !== "string" || !sourcePath.trim()) return { ok: false, code: "ROUTE_QUALIFICATION_SOURCE_INVALID" };
  let sourceInfo: ReturnType<typeof statSync>;
  try { sourceInfo = statSync(sourcePath); } catch { return { ok: false, code: "ROUTE_QUALIFICATION_SOURCE_MISSING" }; }
  if (!sourceInfo.isFile()) return { ok: false, code: "ROUTE_QUALIFICATION_SOURCE_INVALID" };
  if (sourceInfo.size > ROUTE_QUALIFICATION_MAX_MANIFEST_BYTES) return { ok: false, code: "ROUTE_QUALIFICATION_MANIFEST_TOO_LARGE" };
  let text: string;
  try { text = readFileSync(sourcePath, "utf8"); } catch { return { ok: false, code: "ROUTE_QUALIFICATION_SOURCE_READ_FAILED" }; }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { ok: false, code: "ROUTE_QUALIFICATION_JSON_INVALID" }; }
  return validateRouteQualificationManifest(parsed);
}

const manifestMaxObservedAt = (manifest: RouteQualificationManifest): number =>
  manifest.entries.reduce((latest, entry) => Math.max(latest, entry.proof.observedAt), 0);

/**
 * Human-only atomic install of a validated qualification manifest. The complete
 * candidate is validated and checked for replay before any write, then written to
 * a same-directory temporary file and atomically renamed over the fixed target.
 * A failed validation, replay check or write leaves the prior installed file intact.
 */
export function installRouteQualificationManifest(input: RouteQualificationInstallInput): RouteQualificationInstallResult {
  if (!input || typeof input !== "object" || typeof input.agentDir !== "string" || !input.agentDir.trim() || typeof input.sourcePath !== "string" || !input.sourcePath.trim()) {
    return { ok: false, code: "ROUTE_QUALIFICATION_SOURCE_INVALID" };
  }
  const validated = readRouteQualificationManifestSource(input.sourcePath);
  if (!validated.ok) return { ok: false, code: validated.code, ...(validated.entryIndex === undefined ? {} : { entryIndex: validated.entryIndex }) };
  // Replay protection: a valid installed manifest may only be replaced by newer evidence.
  const existing = loadRouteQualificationLedger(input.agentDir);
  if (existing.manifest) {
    const candidateLatest = manifestMaxObservedAt(validated.manifest);
    const existingLatest = manifestMaxObservedAt(existing.manifest);
    if (validated.manifest.evidenceRevision === existing.manifest.evidenceRevision || candidateLatest <= existingLatest) {
      return { ok: false, code: "ROUTE_QUALIFICATION_REPLAY_REFUSED" };
    }
  }
  const destination = routeQualificationPath(input.agentDir);
  const directory = path.dirname(destination);
  try { mkdirSync(directory, { recursive: true }); } catch { return { ok: false, code: "ROUTE_QUALIFICATION_INSTALL_FAILED" }; }
  const temporary = path.join(directory, `.${ROUTE_QUALIFICATION_MANIFEST_FILENAME}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeFileSync(descriptor, `${JSON.stringify(validated.manifest, null, 2)}\n`, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, destination);
  } catch {
    if (descriptor !== undefined) { try { closeSync(descriptor); } catch { /* best-effort cleanup */ } }
    try { rmSync(temporary, { force: true }); } catch { /* best-effort cleanup */ }
    return { ok: false, code: "ROUTE_QUALIFICATION_INSTALL_FAILED" };
  }
  const diagnostics = manifestDiagnostics("loaded", "ROUTE_QUALIFICATION_LOADED", undefined, validated.manifest.evidenceRevision, validated.manifest.entries.length);
  return { ok: true, manifest: validated.manifest, diagnostics };
}
