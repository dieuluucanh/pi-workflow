import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { NATIVE_PROTOCOL_VERSION } from "./native-wire.ts";
import {
  isNativeCapability,
  isPe32PlusAmd64,
  NATIVE_ASSET_MANIFEST_KEYS,
  NATIVE_ASSET_MANIFEST_LEGACY_KEYS,
  nativePlatformByKey,
  WINDOWS_X64_PLATFORM,
  type NativePlatformDescriptor,
} from "./native-platforms.ts";
export { NATIVE_PROTOCOL_VERSION } from "./native-wire.ts";
export { isPe32PlusAmd64, isPe32PlusAmd64 as isAmd64Pe32Plus } from "./native-platforms.ts";

/** Current asset schema. Schema 1/2 are migrated explicitly, never silently re-interpreted. */
export const NATIVE_ASSET_SCHEMA = 3 as const;
export const NATIVE_ASSET_SCHEMA_2 = 2 as const;
export const NATIVE_ASSET_LEGACY_SCHEMA = 1 as const;
export type NativeAssetEntry = Readonly<{ path: string; size: number; sha256: string; kind: "helper" | "runtime" | "journal-host" }>;
export type NativeAssetCapability = (typeof import("./native-platforms.ts"))["NATIVE_CAPABILITIES"][number];
export type NativeAssetManifest = Readonly<{
  schema: 3;
  package: "@dieulc/app-pilot";
  platform: NativePlatformDescriptor["key"];
  architecture: NativePlatformDescriptor["architectureMachine"];
  protocol: typeof NATIVE_PROTOCOL_VERSION;
  sdk: NativePlatformDescriptor["sdk"];
  selfContained: true;
  helper: NativePlatformDescriptor["helper"];
  /** Schema 3 journal host, or null when migrating a schema-2 bundle that predates it. */
  journalHost: NativePlatformDescriptor["journalHost"] | null;
  capabilities: readonly NativeAssetCapability[];
  files: readonly NativeAssetEntry[];
}>;
export type NativeAssetMigration = Readonly<{
  manifest: NativeAssetManifest;
  schema: 3;
  /** Schema actually read from the bundle (3 current, 2/1 migrated). */
  sourceSchema: 1 | 2 | 3;
  migratedFrom: 1 | 2 | null;
  capabilities: readonly NativeAssetCapability[];
}>;
const PACKAGE_ROOT = path.dirname(fileURLToPath(import.meta.url));
export type NativeAssetErrorCode = "NATIVE_ASSET_UNAVAILABLE" | "NATIVE_ASSET_INVALID" | "NATIVE_ASSET_SCHEMA_UNSUPPORTED";
export class NativeAssetError extends Error { readonly code: NativeAssetErrorCode; constructor(code: NativeAssetErrorCode, message: string) { super(`${code}: ${message}`); this.code = code; this.name = "NativeAssetError"; } }
function invalid(message: string): never { throw new NativeAssetError("NATIVE_ASSET_INVALID", message); }
function unavailable(message: string): never { throw new NativeAssetError("NATIVE_ASSET_UNAVAILABLE", message); }
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => Object.hasOwn(value, key));

/**
 * Normalize a raw manifest to schema 2. A schema-1 manifest is accepted only when
 * it carries exactly the legacy fields; the selector table supplies the
 * architecture/capability data that legacy bundles never recorded. Any other
 * schema (including a future one) is refused with its own code, so an
 * unknown/newer bundle can never be treated as current.
 */
export function migrateNativeAssetManifest(raw: unknown): NativeAssetMigration {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid("native asset manifest is not an object");
  const record = raw as Record<string, unknown>;
  const schema = record.schema;
  if (schema === NATIVE_ASSET_SCHEMA) {
    if (!exactKeys(record, NATIVE_ASSET_MANIFEST_KEYS)) invalid("native asset manifest has unknown or missing schema-3 fields");
    if (!Array.isArray(record.capabilities) || !record.capabilities.length || record.capabilities.some((capability) => !isNativeCapability(capability)) || new Set(record.capabilities).size !== record.capabilities.length) invalid("native asset capability list is malformed");
    const manifest = buildManifest(record, 3);
    return Object.freeze({ manifest, schema: 3 as const, sourceSchema: 3 as const, migratedFrom: null, capabilities: manifest.capabilities });
  }
  if (schema === NATIVE_ASSET_SCHEMA_2) {
    const legacyKeys = NATIVE_ASSET_MANIFEST_KEYS.filter((key) => key !== "journalHost");
    if (!exactKeys(record, legacyKeys)) invalid("schema-2 native asset manifest carries fields its schema never defined");
    const manifest = buildManifest(record, 2);
    return Object.freeze({ manifest, schema: 3 as const, sourceSchema: 2 as const, migratedFrom: 2 as const, capabilities: manifest.capabilities });
  }
  if (schema === NATIVE_ASSET_LEGACY_SCHEMA) {
    if (!exactKeys(record, NATIVE_ASSET_MANIFEST_LEGACY_KEYS)) invalid("legacy native asset manifest carries fields its schema never defined; explicit migration refuses inferred data");
    const manifest = buildManifest(record, 1);
    return Object.freeze({ manifest, schema: 3 as const, sourceSchema: 1 as const, migratedFrom: 1 as const, capabilities: manifest.capabilities });
  }
  throw new NativeAssetError("NATIVE_ASSET_SCHEMA_UNSUPPORTED", `unsupported native asset schema ${String(schema)}; expected ${NATIVE_ASSET_SCHEMA}`);
}

/** Build the current schema view. Older fields it never recorded come from the selector table only. */
function buildManifest(record: Record<string, unknown>, sourceSchema: 1 | 2 | 3): NativeAssetManifest {
  const descriptor = nativePlatformByKey(record.platform);
  if (!descriptor) invalid(`unsupported native platform ${String(record.platform)}`);
  if (record.package !== "@dieulc/app-pilot" || record.sdk !== descriptor.sdk || record.selfContained !== true || record.helper !== descriptor.helper || record.protocol !== descriptor.protocol) invalid("native asset manifest contract mismatch");
  if (sourceSchema === 3 && record.journalHost !== descriptor.journalHost) invalid("native asset manifest journal host contract mismatch");
  const architecture = sourceSchema >= 2 ? record.architecture : descriptor.architectureMachine;
  if (architecture !== descriptor.architectureMachine) invalid("native asset manifest contract mismatch");
  if (!Array.isArray(record.files)) invalid("invalid or duplicate file entry");
  const capabilities = sourceSchema >= 2 ? record.capabilities as readonly NativeAssetCapability[] : descriptor.capabilities;
  if (sourceSchema >= 2) {
    const expected = descriptor.capabilities;
    if (capabilities.length !== expected.length || capabilities.some((capability) => !expected.includes(capability))) invalid("native asset capability set does not match the platform selector table");
  }
  // SAFETY: only the files container is asserted here; validateNativeBundle validates every entry
  // (bounded name, positive size, SHA-256 shape, duplicate check) before it hashes or reads a file.
  return Object.freeze({ schema: NATIVE_ASSET_SCHEMA, package: "@dieulc/app-pilot", platform: descriptor.key, architecture: descriptor.architectureMachine, protocol: descriptor.protocol, sdk: descriptor.sdk, selfContained: true as const, helper: descriptor.helper, journalHost: sourceSchema === 3 ? descriptor.journalHost : null, capabilities, files: record.files as readonly NativeAssetEntry[] });
}

/** Deterministic SHA-256 digest of the verified schema-3 manifest contract. */
export function nativeAssetManifestDigest(manifest: NativeAssetManifest): string {
  const canonical = {
    schema: manifest.schema,
    package: manifest.package,
    platform: manifest.platform,
    architecture: manifest.architecture,
    protocol: manifest.protocol,
    sdk: manifest.sdk,
    selfContained: manifest.selfContained,
    helper: manifest.helper,
    journalHost: manifest.journalHost,
    capabilities: [...manifest.capabilities],
    files: manifest.files.map(({ path: file, size, sha256, kind }) => ({ path: file, size, sha256, kind })),
  };
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

/** Verify the exact package-owned bundle before any production process creation. Hashes cover raw bytes. */
export async function validateNativeBundle(executable: string, packageRoot = PACKAGE_ROOT): Promise<{ executable: string; manifest: NativeAssetManifest; manifestDigest: string; migratedFrom: 1 | 2 | null; capabilities: readonly NativeAssetCapability[] }> {
  const descriptor = WINDOWS_X64_PLATFORM;
  const root = path.resolve(packageRoot), bundle = path.resolve(root, ...descriptor.bundle.split("/")), expectedExe = path.join(bundle, descriptor.helper);
  if (path.resolve(executable) !== expectedExe) invalid("helper path is outside the trusted package asset location");
  const resolvedRoot = await realpath(root);
  let bundleInfo;
  try { bundleInfo = await lstat(bundle); } catch { unavailable("native asset bundle is missing"); }
  if (!bundleInfo.isDirectory() || bundleInfo.isSymbolicLink() || await realpath(bundle) !== bundle) invalid("bundle directory is not a trusted package directory");
  if (!expectedExe.startsWith(bundle + path.sep) || !bundle.startsWith(resolvedRoot + path.sep)) invalid("bundle escaped package root");
  const manifestPath = path.join(bundle, "app-pilot-native-assets.json");
  let manifestInfo;
  try { manifestInfo = await lstat(manifestPath); } catch { unavailable("native asset manifest is missing"); }
  if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink()) unavailable("native asset manifest is missing or unsafe");
  let rawManifest: unknown;
  try { rawManifest = JSON.parse(await readFile(manifestPath, "utf8")); } catch { invalid("native asset manifest is malformed"); }
  const migration = migrateNativeAssetManifest(rawManifest);
  const manifest = migration.manifest;
  if (!Array.isArray(manifest.files) || !manifest.files.length) invalid("invalid or duplicate file entry");
  const entries = new Map<string, NativeAssetEntry>();
  let helperCount = 0, journalCount = 0;
  for (const entry of manifest.files) {
    if (!entry || typeof entry.path !== "string" || entry.path.includes("..") || path.posix.isAbsolute(entry.path) || !/^[A-Za-z0-9._-]+$/.test(entry.path) || !Number.isSafeInteger(entry.size) || entry.size <= 0 || !/^[a-f0-9]{64}$/.test(entry.sha256) || !["helper", "runtime", "journal-host"].includes(entry.kind) || entries.has(entry.path)) invalid("invalid or duplicate file entry");
    entries.set(entry.path, entry);
    if (entry.kind === "helper") helperCount++;
    if (entry.kind === "journal-host") journalCount++;
  }
  if (entries.get(manifest.helper)?.kind !== "helper" || helperCount !== 1 || entries.size !== manifest.files.length) invalid("helper entry missing");
  if (manifest.journalHost === null ? journalCount !== 0 : entries.get(manifest.journalHost)?.kind !== "journal-host" || journalCount !== 1) invalid("journal host entry missing or unexpected");
  const actual = new Set<string>();
  for (const dirent of await readdir(bundle, { withFileTypes: true })) {
    if ([path.basename(manifestPath), "app-pilot-build-metadata.json"].includes(dirent.name)) continue;
    if (!dirent.isFile() || dirent.isSymbolicLink()) invalid("unexpected directory or link in native bundle");
    actual.add(dirent.name);
  }
  if (actual.size !== entries.size || [...actual].some(name => !entries.has(name))) invalid("native asset closure has missing or unexpected files");
  assertBuildMetadata(await readFile(path.join(bundle, "app-pilot-build-metadata.json"), "utf8").catch(() => undefined), manifest, migration, descriptor);
  for (const [name, entry] of entries) {
    const file = path.join(bundle, name);
    let info;
    try { info = await lstat(file); } catch { unavailable(`runtime asset is missing: ${name}`); }
    if (!info.isFile() || info.isSymbolicLink() || info.size !== entry.size) invalid(`size or file type mismatch for ${name}`);
    const bytes = await readFile(file);
    if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) invalid(`SHA-256 mismatch for ${name}`);
    if (name === manifest.helper && !isPe32PlusAmd64(bytes)) invalid("helper is not a valid PE32+ AMD64 executable");
    if (name === manifest.journalHost && !isPe32PlusAmd64(bytes)) invalid("journal host is not a valid PE32+ AMD64 executable");
  }
  return { executable: expectedExe, manifest, manifestDigest: nativeAssetManifestDigest(manifest), migratedFrom: migration.migratedFrom, capabilities: migration.capabilities };
}

function assertBuildMetadata(source: string | undefined, manifest: NativeAssetManifest, migration: NativeAssetMigration, descriptor: NativePlatformDescriptor): void {
  let metadata: Record<string, unknown>;
  try { metadata = JSON.parse(source ?? "null") as Record<string, unknown>; } catch { invalid("build metadata is missing or unsafe"); }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) || metadata.schema !== migration.sourceSchema) invalid("build metadata is missing or unsafe");
  const keys = migration.sourceSchema === NATIVE_ASSET_LEGACY_SCHEMA ? [...NATIVE_ASSET_MANIFEST_LEGACY_KEYS, "architecture", "configuration", "runtime", "integrity"] : migration.sourceSchema === NATIVE_ASSET_SCHEMA_2 ? [...NATIVE_ASSET_MANIFEST_KEYS.filter((key) => key !== "journalHost"), "configuration", "runtime", "integrity"] : [...NATIVE_ASSET_MANIFEST_KEYS, "configuration", "runtime", "integrity"];
  if (!exactKeys(metadata, keys)) invalid("build metadata has unknown or missing fields for its schema");
  const expectedFiles = manifest.files.map(({ path: file, size, sha256 }) => ({ path: file, size, sha256 }));
  if (metadata.package !== manifest.package || metadata.platform !== manifest.platform || metadata.architecture !== descriptor.architectureMachine || metadata.protocol !== manifest.protocol || metadata.sdk !== manifest.sdk || metadata.configuration !== "Release" || metadata.runtime !== descriptor.key || metadata.selfContained !== true || metadata.integrity !== "SHA-256 over raw file bytes; package integrity only, not code-signing/remote attestation" || metadata.helper !== manifest.helper || !Array.isArray(metadata.files) || JSON.stringify(metadata.files) !== JSON.stringify(expectedFiles)) invalid("build metadata does not match asset manifest");
  if (migration.sourceSchema === NATIVE_ASSET_SCHEMA) {
    const capabilities = metadata.capabilities;
    if (!Array.isArray(capabilities) || capabilities.length !== manifest.capabilities.length || capabilities.some((capability) => !manifest.capabilities.includes(capability as NativeAssetCapability))) invalid("build metadata does not match asset manifest");
  }
}
