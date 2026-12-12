/**
 * Row 11 — the human-owned approved-application launch catalog.
 *
 * The catalog is data, not authority. It lives ONLY in the global
 * `<agentDir>/settings.json` `workflow.appPilot.launchCatalog` field, is edited
 * only by an explicit human/admin operation, and is never merged from project,
 * model, tool or overlay input. A model may ask for an opaque entry ID; it can
 * never supply a path, arguments, a digest or a signer.
 *
 * The vetted `WindowsLaunchDescriptor` (fixed arguments) is reused. Every entry
 * additionally pins its own revision, canonical executable path, raw file
 * SHA-256 and the Authenticode publisher/signer identity (an explicitly marked
 * digest-only disposable fixture is never a release publisher). Binding is
 * re-verified by `verifyLaunchCatalogBinding` immediately before creation.
 *
 * Pure validation plus the opaque one-shot human-edit authority; no I/O, no
 * process, no shell and no trust in a digest alone.
 */
import { createHash } from "node:crypto";
import { validateWindowsLaunchDescriptor, type WindowsLaunchDescriptor } from "./windows-backend.ts";

export const APP_PILOT_LAUNCH_CATALOG_VERSION = 2 as const;
export const APP_PILOT_LAUNCH_CATALOG_FIELD = "launchCatalog";
export const APP_PILOT_LAUNCH_CATALOG_MAX_ENTRIES = 32;
export const APP_PILOT_LAUNCH_CATALOG_MAX_REVISION = 2_147_483_647;
export const APP_PILOT_LAUNCH_CATALOG_SOURCES = Object.freeze(["global-settings", "project-settings", "model", "tool", "overlay"] as const);
export type AppPilotLaunchCatalogSource = (typeof APP_PILOT_LAUNCH_CATALOG_SOURCES)[number];

export type AppPilotLaunchCatalogRefusalCode =
  | "LAUNCH_CATALOG_MALFORMED"
  | "LAUNCH_CATALOG_VERSION_UNSUPPORTED"
  | "LAUNCH_CATALOG_ENTRY_DUPLICATE"
  | "LAUNCH_CATALOG_PATH_NOT_CANONICAL"
  | "LAUNCH_CATALOG_DIGEST_MALFORMED"
  | "LAUNCH_CATALOG_PUBLISHER_REQUIRED"
  | "LAUNCH_CATALOG_SUPERVISOR_TARGET"
  | "LAUNCH_CATALOG_SOURCE_DENIED"
  | "LAUNCH_CATALOG_HUMAN_EDIT_REQUIRED"
  | "LAUNCH_CATALOG_REVISION_NOT_ADVANCED"
  | "LAUNCH_ENTRY_UNKNOWN"
  | "LAUNCH_DESCRIPTOR_MISMATCH"
  | "LAUNCH_TARGET_SUBSTITUTED"
  | "LAUNCH_DIGEST_MISMATCH"
  | "LAUNCH_SIGNATURE_INVALID"
  | "LAUNCH_SIGNER_MISMATCH"
  | "LAUNCH_PUBLISHER_UNVERIFIED"
  | "LAUNCH_FIXTURE_NOT_AUTHORIZED"
  | "LAUNCH_FIXTURE_PUBLISHER_CLAIM"
  | "LAUNCH_ELEVATION_REFUSED"
  | "LAUNCH_SINGLE_INSTANCE_HANDOFF_UNPROVABLE";

export type LaunchCatalogResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: AppPilotLaunchCatalogRefusalCode; readonly error: string };

/** Explicitly approved digest-only disposable fixture. Never a release publisher. */
export type AppPilotLaunchSignature =
  | Readonly<{ readonly mode: "authenticode"; readonly publisher: string; readonly signer: string }>
  | Readonly<{ readonly mode: "digest-only-fixture" }>;

export interface AppPilotLaunchCatalogEntry {
  /** Opaque local identifier; the model-visible surface is this value only. */
  readonly id: string;
  /** Entry revision; bounded by the containing catalog revision. */
  readonly revision: number;
  readonly identityKind: "win32" | "packaged";
  readonly descriptor: WindowsLaunchDescriptor;
  /** Canonical absolute Windows executable path (classic entries only). */
  readonly executable?: string;
  /** Bounded human-facing name; never carries package internals. */
  readonly displayName?: string;
  /** Raw SHA-256 of the exact executable image bytes (classic entries only). */
  readonly fileDigest?: string;
  /** Domain-separated package identity digest (packaged entries only). */
  readonly packageIdentityDigest?: string;
  readonly signature: AppPilotLaunchSignature;
}

export interface AppPilotLaunchCatalog {
  readonly version: typeof APP_PILOT_LAUNCH_CATALOG_VERSION;
  readonly revision: number;
  readonly entries: readonly AppPilotLaunchCatalogEntry[];
  readonly digest: string;
}

const EMPTY_DIGEST = createHash("sha256").update("[]").digest("hex");
const ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const WINDOWS_PATH = /^[A-Za-z]:\\(?:[^<>:"|?*\\\x00-\x1f]+\\)*[^<>:"|?*\\\x00-\x1f]+$/u;
const CONTROL = /[\x00-\x1f\x7f]/u;
const DESCRIPTOR_KEYS = ["appId", "kind", "executable", "packageFamily", "applicationUserModelId", "publisher", "args"] as const;
const CLASSIC_ENTRY_KEYS = ["id", "revision", "descriptor", "executable", "fileDigest", "signature"] as const;
const CLASSIC_ENTRY_KEYS_V2 = [...CLASSIC_ENTRY_KEYS, "identityKind"] as const;
const PACKAGED_ENTRY_KEYS = ["id", "revision", "descriptor", "signature", "identityKind", "packageIdentityDigest"] as const;
const CATALOG_KEYS = ["version", "revision", "entries"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
};
const boundedText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max && !CONTROL.test(value);
const fail = <T>(code: AppPilotLaunchCatalogRefusalCode, error: string): LaunchCatalogResult<T> => Object.freeze({ ok: false as const, code, error });

export const EMPTY_APP_PILOT_LAUNCH_CATALOG: AppPilotLaunchCatalog = Object.freeze({ version: APP_PILOT_LAUNCH_CATALOG_VERSION, revision: 0, entries: Object.freeze([]), digest: EMPTY_DIGEST });

/** Canonical executable path: drive-absolute, normalized separators, no `.`/`..`, no trailing slash. */
export function isCanonicalWindowsLaunchPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 4 || value.length > 1024 || !WINDOWS_PATH.test(value) || value.endsWith("\\")) return false;
  return !value.split("\\").slice(1).some((segment) => segment === "." || segment === ".." || segment.length === 0);
}

export function normalizeWindowsLaunchPath(value: string): string {
  return value.replaceAll("/", "\\").toLowerCase();
}

function isSupervisorTarget(appId: string, executable: string): boolean {
  const id = appId.toLowerCase().replaceAll("_", "-");
  const file = (executable.replaceAll("/", "\\").split("\\").at(-1) ?? "").toLowerCase().replace(/\.exe$/u, "");
  return id === "pi" || id.includes("pi-desktop") || id.includes("supervisor") || file === "pi" || file === "pi-desktop" || file.includes("supervisor");
}

function canonicalDescriptor(descriptor: WindowsLaunchDescriptor): Readonly<Record<string, unknown>> {
  return Object.freeze({
    appId: descriptor.appId,
    kind: descriptor.kind,
    ...(descriptor.executable === undefined ? {} : { executable: normalizeWindowsLaunchPath(descriptor.executable) }),
    ...(descriptor.packageFamily === undefined ? {} : { packageFamily: descriptor.packageFamily }),
    ...(descriptor.applicationUserModelId === undefined ? {} : { applicationUserModelId: descriptor.applicationUserModelId }),
    ...(descriptor.publisher === undefined ? {} : { publisher: descriptor.publisher }),
    args: Object.freeze([...descriptor.args]),
  });
}

export function launchDescriptorDigest(descriptor: WindowsLaunchDescriptor): string {
  return createHash("sha256").update(JSON.stringify(canonicalDescriptor(descriptor))).digest("hex");
}

/** Digest over the exact declaration order; a restore of different bytes changes it. */
export function launchCatalogDigest(entries: readonly AppPilotLaunchCatalogEntry[]): string {
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function resolveSignature(raw: unknown): LaunchCatalogResult<AppPilotLaunchSignature> {
  if (!isRecord(raw)) return fail("LAUNCH_CATALOG_MALFORMED", "launch catalog signature must be an object");
  if (raw.mode === "digest-only-fixture") {
    if (!exactKeys(raw, ["mode"])) return fail("LAUNCH_CATALOG_MALFORMED", "a digest-only fixture signature carries no publisher or signer fields");
    return { ok: true, value: Object.freeze({ mode: "digest-only-fixture" as const }) };
  }
  if (raw.mode !== "authenticode") return fail("LAUNCH_CATALOG_MALFORMED", "launch catalog signature mode must be authenticode or digest-only-fixture");
  if (!exactKeys(raw, ["mode", "publisher", "signer"])) return fail("LAUNCH_CATALOG_MALFORMED", "an authenticode signature requires exactly publisher and signer");
  if (!boundedText(raw.publisher, 512) || !boundedText(raw.signer, 256)) return fail("LAUNCH_CATALOG_PUBLISHER_REQUIRED", "an authenticode signature requires a bounded publisher and signer identity");
  if (/digest-only|fixture/iu.test(raw.publisher) || /digest-only|fixture/iu.test(raw.signer)) return fail("LAUNCH_CATALOG_PUBLISHER_REQUIRED", "a digest-only fixture may not be presented as an Authenticode publisher/signer");
  return { ok: true, value: Object.freeze({ mode: "authenticode" as const, publisher: raw.publisher, signer: raw.signer }) };
}

function resolveEntry(raw: unknown, catalogRevision: number): LaunchCatalogResult<AppPilotLaunchCatalogEntry> {
  if (!isRecord(raw)) return fail("LAUNCH_CATALOG_MALFORMED", "each launch catalog entry must be an object");
  const explicitKind = raw.identityKind;
  if (explicitKind !== undefined && explicitKind !== "win32" && explicitKind !== "packaged") return fail("LAUNCH_CATALOG_MALFORMED", "launch entry identityKind must be win32 or packaged");
  const packaged = explicitKind === "packaged" || (explicitKind === undefined && raw.fileDigest === undefined && (raw.packageIdentityDigest !== undefined || (isRecord(raw.descriptor) && (raw.descriptor.packageFamily !== undefined || raw.descriptor.applicationUserModelId !== undefined))));
  let expectedKeys: readonly string[];
  if (packaged) expectedKeys = PACKAGED_ENTRY_KEYS;
  else if (explicitKind === undefined) expectedKeys = CLASSIC_ENTRY_KEYS;
  else expectedKeys = CLASSIC_ENTRY_KEYS_V2;
  const keysAllowed = expectedKeys.every((key) => Object.hasOwn(raw, key)) && Object.keys(raw).every((key) => (expectedKeys as readonly string[]).includes(key) || key === "displayName");
  if (!keysAllowed) return fail("LAUNCH_CATALOG_MALFORMED", packaged ? "a packaged entry must contain id/revision/descriptor/signature/identityKind/packageIdentityDigest (displayName optional)" : "a classic entry must contain id/revision/descriptor/executable/fileDigest/signature (displayName optional)");
  if (raw.displayName !== undefined && !boundedText(raw.displayName, 128)) return fail("LAUNCH_CATALOG_MALFORMED", "launch entry displayName must be bounded text without control characters");
  if (!boundedText(raw.id, 64) || !ID.test(raw.id)) return fail("LAUNCH_CATALOG_MALFORMED", "launch entry id must be an opaque bounded identifier");
  if (!Number.isSafeInteger(raw.revision) || (raw.revision as number) < 1 || (raw.revision as number) > catalogRevision) return fail("LAUNCH_CATALOG_MALFORMED", "launch entry revision must be positive and not exceed the catalog revision");
  if (!isRecord(raw.descriptor) || Object.keys(raw.descriptor).some((key) => !(DESCRIPTOR_KEYS as readonly string[]).includes(key))) {
    return fail("LAUNCH_CATALOG_MALFORMED", "launch entry descriptor must contain only appId/kind/executable/packageFamily/applicationUserModelId/publisher/args");
  }
  let descriptor: WindowsLaunchDescriptor;
  try {
    descriptor = validateWindowsLaunchDescriptor(raw.descriptor as WindowDescriptorShape);
  } catch {
    return fail("LAUNCH_CATALOG_MALFORMED", "launch entry descriptor is not a valid registered-app descriptor with fixed arguments");
  }
  if (isSupervisorTarget(descriptor.appId, typeof raw.executable === "string" ? raw.executable : descriptor.executable ?? "")) return fail("LAUNCH_CATALOG_SUPERVISOR_TARGET", "Pi, Pi Desktop and supervisor targets can never be launch catalog entries");
  const signature = resolveSignature(raw.signature);
  if (!signature.ok) return signature;
  if (packaged) {
    if (explicitKind !== "packaged") return fail("LAUNCH_CATALOG_MALFORMED", "a packaged entry must declare identityKind packaged");
    if (typeof raw.packageIdentityDigest !== "string" || !DIGEST.test(raw.packageIdentityDigest)) return fail("LAUNCH_CATALOG_DIGEST_MALFORMED", "packaged entry packageIdentityDigest must be a lowercase SHA-256 hex digest");
    if (!descriptor.packageFamily || !descriptor.applicationUserModelId || !descriptor.publisher) return fail("LAUNCH_CATALOG_MALFORMED", "a packaged descriptor requires packageFamily/applicationUserModelId/publisher");
    if (descriptor.executable !== undefined) return fail("LAUNCH_CATALOG_PATH_NOT_CANONICAL", "a packaged descriptor carries no executable path");
    if (signature.value.mode !== "authenticode") return fail("LAUNCH_CATALOG_PUBLISHER_REQUIRED", "a packaged entry requires an Authenticode publisher identity");
    if (signature.value.publisher !== descriptor.publisher) return fail("LAUNCH_SIGNER_MISMATCH", "the package publisher and signature publisher must match");
    return {
      ok: true,
      value: Object.freeze({
        id: raw.id,
        revision: raw.revision as number,
        identityKind: "packaged" as const,
        descriptor: Object.freeze({
          appId: descriptor.appId,
          kind: descriptor.kind,
          packageFamily: descriptor.packageFamily,
          applicationUserModelId: descriptor.applicationUserModelId,
          publisher: descriptor.publisher,
          args: Object.freeze([...descriptor.args]),
        }),
        packageIdentityDigest: raw.packageIdentityDigest,
        ...(raw.displayName === undefined ? {} : { displayName: raw.displayName }),
        signature: signature.value,
      }),
    };
  }
  if (!isCanonicalWindowsLaunchPath(raw.executable)) return fail("LAUNCH_CATALOG_PATH_NOT_CANONICAL", "launch entry executable must be a canonical absolute Windows path");
  if (typeof raw.fileDigest !== "string" || !DIGEST.test(raw.fileDigest)) return fail("LAUNCH_CATALOG_DIGEST_MALFORMED", "launch entry fileDigest must be a lowercase SHA-256 hex digest");
  if (descriptor.executable === undefined || normalizeWindowsLaunchPath(descriptor.executable) !== normalizeWindowsLaunchPath(raw.executable)) {
    return fail("LAUNCH_CATALOG_PATH_NOT_CANONICAL", "a descriptor executable must equal the entry's canonical executable path");
  }
  if (descriptor.packageFamily !== undefined || descriptor.applicationUserModelId !== undefined || descriptor.publisher !== undefined) return fail("LAUNCH_CATALOG_MALFORMED", "a classic descriptor carries no package fields");
  return {
    ok: true,
    value: Object.freeze({
      id: raw.id,
      revision: raw.revision as number,
      identityKind: "win32" as const,
      descriptor: Object.freeze({
        appId: descriptor.appId,
        kind: descriptor.kind,
        executable: descriptor.executable,
        args: Object.freeze([...descriptor.args]),
      }),
      executable: raw.executable,
      fileDigest: raw.fileDigest,
      ...(raw.displayName === undefined ? {} : { displayName: raw.displayName }),
      signature: signature.value,
    }),
  };
}

type WindowDescriptorShape = { appId: string; kind: "registered-app"; executable?: string; packageFamily?: string; applicationUserModelId?: string; publisher?: string; args: readonly string[] };

/**
 * Resolve one catalog value. `undefined` is the migrated/empty default, never an
 * enablement. Every malformed field refuses with a distinct bounded code.
 */
export function resolveAppPilotLaunchCatalog(raw: unknown): LaunchCatalogResult<AppPilotLaunchCatalog> {
  if (raw === undefined || raw === null) return { ok: true, value: EMPTY_APP_PILOT_LAUNCH_CATALOG };
  if (!isRecord(raw) || !exactKeys(raw, CATALOG_KEYS)) return fail("LAUNCH_CATALOG_MALFORMED", "launchCatalog must contain exactly version/revision/entries");
  if (raw.version !== 1 && raw.version !== APP_PILOT_LAUNCH_CATALOG_VERSION) return fail("LAUNCH_CATALOG_VERSION_UNSUPPORTED", `unsupported launchCatalog version ${String(raw.version)}`);
  const revision = raw.revision;
  if (!Number.isSafeInteger(revision) || (revision as number) < 0 || (revision as number) > APP_PILOT_LAUNCH_CATALOG_MAX_REVISION) {
    return fail("LAUNCH_CATALOG_MALFORMED", "launchCatalog revision must be a bounded non-negative integer");
  }
  if (!Array.isArray(raw.entries) || raw.entries.length > APP_PILOT_LAUNCH_CATALOG_MAX_ENTRIES) return fail("LAUNCH_CATALOG_MALFORMED", `launchCatalog entries must be a bounded list of at most ${APP_PILOT_LAUNCH_CATALOG_MAX_ENTRIES}`);
  if (raw.entries.length > 0 && (revision as number) < 1) return fail("LAUNCH_CATALOG_MALFORMED", "a non-empty launchCatalog requires a positive revision");
  const entries: AppPilotLaunchCatalogEntry[] = [];
  const seen = new Set<string>();
  for (const value of raw.entries) {
    const entry = resolveEntry(value, revision as number);
    if (!entry.ok) return entry;
    if (seen.has(entry.value.id)) return fail("LAUNCH_CATALOG_ENTRY_DUPLICATE", `launchCatalog repeats entry id ${entry.value.id}`);
    seen.add(entry.value.id);
    entries.push(entry.value);
  }
  const frozen = Object.freeze([...entries]);
  return { ok: true, value: Object.freeze({ version: APP_PILOT_LAUNCH_CATALOG_VERSION, revision: revision as number, entries: frozen, digest: launchCatalogDigest(frozen) }) };
}

/** The model-facing request is an opaque ID only; paths/arguments never participate. */
export function resolveLaunchCatalogEntry(catalog: AppPilotLaunchCatalog, opaqueId: unknown): LaunchCatalogResult<AppPilotLaunchCatalogEntry> {
  if (typeof opaqueId !== "string" || !ID.test(opaqueId)) return fail("LAUNCH_ENTRY_UNKNOWN", "launch request must be one opaque catalog entry id");
  const entry = catalog.entries.find((candidate) => candidate.id === opaqueId);
  return entry ? { ok: true, value: entry } : fail("LAUNCH_ENTRY_UNKNOWN", `no approved launch entry ${opaqueId}`);
}

/** Explicit entry selection: exact id wins, a lone appId variant is accepted, and a stale first entry never masks another variant. */
export type LaunchEntryResolution =
  | Readonly<{ ok: true; value: AppPilotLaunchCatalogEntry }>
  | Readonly<{ ok: false; code: "LAUNCH_ENTRY_UNKNOWN" | "LAUNCH_ENTRY_AMBIGUOUS"; error: string; next?: string }>;

export function resolveLaunchEntryForRequest(catalog: AppPilotLaunchCatalog, request: unknown): LaunchEntryResolution {
  if (typeof request !== "string" || !ID.test(request)) return Object.freeze({ ok: false as const, code: "LAUNCH_ENTRY_UNKNOWN" as const, error: "launch request must be one bounded app or entry id" });
  const exact = catalog.entries.find((candidate) => candidate.id === request);
  if (exact) return Object.freeze({ ok: true as const, value: exact });
  const requestKey = (value: string): string => value.trim().toLowerCase().replace(/\.exe$/u, "").replace(/[\s_]+/gu, "-");
  const variants = catalog.entries.filter((candidate) => candidate.descriptor.appId === request);
  const byDisplay = catalog.entries.filter((candidate) => candidate.displayName !== undefined && requestKey(candidate.displayName) === request);
  const matches = [...new Map([...variants, ...byDisplay].map((entry) => [entry.id, entry])).values()];
  if (matches.length === 0) return Object.freeze({ ok: false as const, code: "LAUNCH_ENTRY_UNKNOWN" as const, error: `no approved launch entry ${request}; run /app-pilot apps add` });
  if (matches.length > 1) return Object.freeze({ ok: false as const, code: "LAUNCH_ENTRY_AMBIGUOUS" as const, error: `${matches.length} approved variants match ${request} (${matches.map((variant) => variant.id).join(", ")})`, next: `/app-pilot apps repair ${request}` });
  return Object.freeze({ ok: true as const, value: matches[0]! });
}

const HUMAN_EDIT_AUTHORITIES = new WeakSet<object>();

/** Only an explicit human/admin catalog operation holds this opaque token. */
export function createHumanLaunchCatalogEditor(): Readonly<{ kind: "human-admin-edit" }> {
  const authority = Object.freeze({ kind: "human-admin-edit" as const });
  HUMAN_EDIT_AUTHORITIES.add(authority);
  return authority;
}

export interface LaunchCatalogUpdateInput {
  readonly source: AppPilotLaunchCatalogSource;
  readonly authority?: unknown;
  readonly current: AppPilotLaunchCatalog;
  readonly next: unknown;
}

/**
 * Source-aware catalog edit. Project/model/tool/overlay writes are refused
 * before any merge; a global edit still needs the opaque human/admin token and
 * a strictly newer revision. This is the only mutation helper.
 */
export function resolveAppPilotLaunchCatalogUpdate(input: LaunchCatalogUpdateInput): LaunchCatalogResult<AppPilotLaunchCatalog> {
  if (!input || typeof input !== "object") return fail("LAUNCH_CATALOG_MALFORMED", "launchCatalog update input is required");
  if (input.source !== "global-settings") return fail("LAUNCH_CATALOG_SOURCE_DENIED", `launchCatalog cannot be written from ${String(input.source)}; only an explicit human/admin edit of the global settings file is allowed`);
  if (!input.authority || typeof input.authority !== "object" || !HUMAN_EDIT_AUTHORITIES.has(input.authority)) return fail("LAUNCH_CATALOG_HUMAN_EDIT_REQUIRED", "launchCatalog edits require the explicit human/admin operation token");
  const resolved = resolveAppPilotLaunchCatalog(input.next);
  if (!resolved.ok) return resolved;
  if (resolved.value.revision <= input.current.revision) return fail("LAUNCH_CATALOG_REVISION_NOT_ADVANCED", `launchCatalog revision ${resolved.value.revision} must exceed the current ${input.current.revision}`);
  return resolved;
}

export interface LaunchObservedAuthenticode {
  readonly valid: boolean;
  readonly publisher: string;
  readonly signer: string;
}

/** Independently observed creation/blind target identity. */
export interface LaunchObservedIdentity {
  readonly descriptor: WindowsLaunchDescriptor;
  readonly identityKind?: "win32" | "packaged";
  readonly executable?: string;
  readonly fileDigest?: string;
  readonly packageFamily?: string;
  readonly applicationUserModelId?: string;
  readonly packageIdentityDigest?: string;
  /** The classic image is a declared app-execution alias, not the real target. */
  readonly aliasForwarder?: boolean;
  readonly authenticode: LaunchObservedAuthenticode | null;
  readonly elevated: boolean;
  readonly sessionId: string;
  /** A pre-existing instance would require a child/self-activation handoff. */
  readonly singleInstance?: boolean;
}

export interface LaunchVerificationOptions {
  /** Explicit test/fixture authorization only; production must omit or pass false. */
  readonly allowDigestOnlyFixture?: boolean;
}

function sameDescriptor(a: WindowsLaunchDescriptor, b: WindowsLaunchDescriptor): boolean {
  return JSON.stringify(canonicalDescriptor(a)) === JSON.stringify(canonicalDescriptor(b));
}

/**
 * Bind an entry to what is actually about to be created: exact descriptor,
 * canonical path, raw file digest and (for a release entry) a valid exact
 * Authenticode publisher/signer. Digest equality is corruption detection, not
 * trust in an administrator editing/restoring bytes out of contract.
 */
export function verifyLaunchCatalogBinding(entry: AppPilotLaunchCatalogEntry, observed: LaunchObservedIdentity, options: LaunchVerificationOptions = {}): LaunchCatalogResult<true> {
  if (!sameDescriptor(entry.descriptor, observed.descriptor)) return fail("LAUNCH_DESCRIPTOR_MISMATCH", "the observed launch descriptor is not the approved fixed-argument descriptor");
  if (entry.identityKind === "packaged") {
    if (observed.identityKind !== "packaged" || !observed.packageFamily || !observed.applicationUserModelId) return fail("LAUNCH_TARGET_SUBSTITUTED", "the observed identity is not the approved packaged app");
    if (observed.packageFamily !== entry.descriptor.packageFamily || observed.applicationUserModelId !== entry.descriptor.applicationUserModelId) return fail("LAUNCH_TARGET_SUBSTITUTED", "the observed package family/AUMID is not the approved packaged app");
    if (!entry.packageIdentityDigest || observed.packageIdentityDigest !== entry.packageIdentityDigest) return fail("LAUNCH_DIGEST_MISMATCH", "the observed package identity digest does not match the approved package digest");
  } else {
    if (observed.identityKind === "packaged") return fail("LAUNCH_TARGET_SUBSTITUTED", "a packaged identity cannot satisfy a classic catalog entry");
    if (!entry.executable || !isCanonicalWindowsLaunchPath(observed.executable) || normalizeWindowsLaunchPath(observed.executable) !== normalizeWindowsLaunchPath(entry.executable)) return fail("LAUNCH_TARGET_SUBSTITUTED", "the observed executable path is not the approved canonical path");
    if (!entry.fileDigest || observed.fileDigest !== entry.fileDigest) return fail("LAUNCH_DIGEST_MISMATCH", "the observed executable bytes do not match the approved file digest");
  }
  if (entry.signature.mode === "digest-only-fixture") {
    if (options.allowDigestOnlyFixture !== true) return fail("LAUNCH_FIXTURE_NOT_AUTHORIZED", "a digest-only fixture entry requires explicit fixture authorization and is never a release publisher");
    if (observed.authenticode !== null) return fail("LAUNCH_FIXTURE_PUBLISHER_CLAIM", "a digest-only fixture may not present an Authenticode publisher claim");
  } else {
    if (!observed.authenticode) return fail("LAUNCH_PUBLISHER_UNVERIFIED", "the observed image has no verified Authenticode identity");
    if (!observed.authenticode.valid) return fail("LAUNCH_SIGNATURE_INVALID", "the observed image Authenticode signature is not valid");
    if (observed.authenticode.publisher !== entry.signature.publisher || observed.authenticode.signer !== entry.signature.signer) return fail("LAUNCH_SIGNER_MISMATCH", "the observed Authenticode publisher/signer is not the approved identity");
  }
  if (observed.elevated) return fail("LAUNCH_ELEVATION_REFUSED", "an elevated target can never be launched through the approved catalog");
  if (observed.singleInstance === true) return fail("LAUNCH_SINGLE_INSTANCE_HANDOFF_UNPROVABLE", "an existing instance requires proven origin/lifetime or an explicit reattach; self-activation handoff is not proven");
  return { ok: true, value: true };
}

/** Bounded binding handed to the one-use approval ledger. */
export interface LaunchApprovalBinding {
  readonly entryId: string;
  readonly catalogRevision: number;
  readonly catalogDigest: string;
  readonly descriptorDigest: string;
  readonly identityKind: "win32" | "packaged";
  readonly executable?: string;
  readonly fileDigest?: string;
  readonly packageIdentityDigest?: string;
  readonly signerMode: AppPilotLaunchSignature["mode"];
  readonly publisher: string | null;
  readonly signer: string | null;
}

export function launchApprovalBinding(entry: AppPilotLaunchCatalogEntry, catalog: AppPilotLaunchCatalog): LaunchApprovalBinding {
  return Object.freeze({
    entryId: entry.id,
    catalogRevision: catalog.revision,
    catalogDigest: catalog.digest,
    descriptorDigest: launchDescriptorDigest(entry.descriptor),
    identityKind: entry.identityKind,
    ...(entry.executable ? { executable: normalizeWindowsLaunchPath(entry.executable) } : {}),
    ...(entry.fileDigest ? { fileDigest: entry.fileDigest } : {}),
    ...(entry.packageIdentityDigest ? { packageIdentityDigest: entry.packageIdentityDigest } : {}),
    signerMode: entry.signature.mode,
    publisher: entry.signature.mode === "authenticode" ? entry.signature.publisher : null,
    signer: entry.signature.mode === "authenticode" ? entry.signature.signer : null,
  });
}

/** Constant-time-ish exact binding comparison for approval consumption. */
export function sameLaunchApprovalBinding(a: LaunchApprovalBinding, b: LaunchApprovalBinding): boolean {
  return a.entryId === b.entryId
    && a.catalogRevision === b.catalogRevision
    && a.catalogDigest === b.catalogDigest
    && a.descriptorDigest === b.descriptorDigest
    && a.identityKind === b.identityKind
    && a.executable === b.executable
    && a.fileDigest === b.fileDigest
    && a.packageIdentityDigest === b.packageIdentityDigest
    && a.signerMode === b.signerMode
    && a.publisher === b.publisher
    && a.signer === b.signer;
}
