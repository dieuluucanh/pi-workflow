/**
 * Row-9 focused backend tests: one capability/asset selector table, explicit asset
 * schema migration/refusal, per-session capability accounting and isolation, lazy
 * disabled defaults, and proof that an unqualified platform or the hosted closure
 * cannot expose a native effect. Every case is deterministic and offline.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  AppPilotSessionCapabilities,
  HOSTED_RUNTIME_BACKEND,
  concurrentUseRefusal,
  createUnavailableAppPilotBackend,
  platformBackendDescriptor,
  type AppPilotBackendErrorCode,
} from "../backend.ts";
import {
  NATIVE_PLATFORM_TABLE,
  WINDOWS_X64_PLATFORM,
  isPe32PlusAmd64,
  nativePlatformByKey,
  selectNativePlatform,
} from "../native-platforms.ts";
import { migrateNativeAssetManifest, validateNativeBundle } from "../native-assets.ts";
import {
  WINDOWS_HUMAN_INPUT_ACTIONS,
  canonicalWindowsInputPayload,
  createWindowsAppPilotBackend,
  evaluateWindowsInput,
  verifyWindowsHelperImage,
  windowsFrameId,
  windowsNativeHelperPath,
  windowsNativeTicks,
  DOTNET_EPOCH_UNIX_MS,
  epochMsToWindowsTicks,
  windowsTicksToEpochMs,
} from "../windows-backend.ts";
import { AppPilotSessionRuntime } from "../runtime.ts";
import { createHostedRuntime } from "../hosted-runtime.ts";
import { NATIVE_PROTOCOL_VERSION } from "../native-wire.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PE = (() => {
  const b = Buffer.alloc(160); b[0] = 0x4d; b[1] = 0x5a; b.writeUInt32LE(0x40, 0x3c); b.write("PE\0\0", 0x40, "ascii"); b.writeUInt16LE(0x8664, 0x44); b.writeUInt16LE(0x20b, 0x58); return b;
})();
const refusalCode = (value: unknown): AppPilotBackendErrorCode | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const record = value as { name?: unknown; code?: unknown };
  return record.name === "AppPilotBackendError" && typeof record.code === "string" ? record.code as AppPilotBackendErrorCode : undefined;
};
const throwsCode = (code: string) => (error: unknown) => refusalCode(error) === code || (error instanceof Error && (error as { code?: string }).code === code);

function host(sessionId: string) {
  return { sessionManager: { getSessionId: () => sessionId, getCwd: () => "C:/work" }, cwd: "C:/work", model: { provider: "p", id: "m" } };
}
const config = (maxActionsPerSession = 5) => ({ enabled: true, maxActionsPerSession, evidenceRetentionDays: 1, evidenceMaxMiB: 1, mode: "off" as const, approval: "per-action" as const, beta: { sessionMinutes: 15, sessionActions: Math.min(40, maxActionsPerSession) } });

test("the selector table is the one frozen source of native tuples and carries no ambient resolution", () => {
  assert.equal(NATIVE_PLATFORM_TABLE.length, 1);
  assert.ok(Object.isFrozen(NATIVE_PLATFORM_TABLE));
  const entry = NATIVE_PLATFORM_TABLE[0];
  assert.equal(entry.key, "win-x64");
  assert.equal(entry.platform, "win32");
  assert.equal(entry.architecture, "x64");
  assert.equal(entry.architectureMachine, "AMD64");
  assert.equal(entry.protocol, NATIVE_PROTOCOL_VERSION);
  assert.equal(entry.sdk, "10.0.405");
  assert.equal(entry.bundle, "native/artifacts/win-x64");
  assert.equal(entry.helper, "AppPilot.Helper.exe");
  assert.deepEqual([...entry.capabilities], ["observe", "capture", "input", "cleanup"]);
  assert.deepEqual([...entry.unavailableCapabilities], ["launch"]);
  assert.deepEqual(entry.resolution, { mode: "package-owned-exact-path", pathSearch: false, shell: false, download: false, ambient: false, substituteOnFailure: false });
  assert.equal(nativePlatformByKey("win-x64"), entry);
  assert.equal(nativePlatformByKey("linux-x64"), undefined);
  const selected = selectNativePlatform({ platform: "win32", arch: "x64" });
  assert.equal(selected.available, true);
  if (selected.available) assert.equal(selected.descriptor, entry);
});

test("platform, architecture, protocol and capability mismatches each refuse with their own code", () => {
  const cases: ReadonlyArray<readonly [{ platform: string; arch: string; protocol?: number; required?: readonly string[] }, string]> = [
    [{ platform: "linux", arch: "x64" }, "NATIVE_PLATFORM_UNSUPPORTED"],
    [{ platform: "darwin", arch: "arm64" }, "NATIVE_PLATFORM_UNSUPPORTED"],
    [{ platform: "win32", arch: "arm64" }, "NATIVE_ARCHITECTURE_UNSUPPORTED"],
    [{ platform: "win32", arch: "ia32" }, "NATIVE_ARCHITECTURE_UNSUPPORTED"],
    [{ platform: "win32", arch: "x64", protocol: 1 }, "NATIVE_PROTOCOL_UNSUPPORTED"],
    [{ platform: "win32", arch: "x64", protocol: 3 }, "NATIVE_PROTOCOL_UNSUPPORTED"],
    [{ platform: "win32", arch: "x64", required: ["launch"] }, "NATIVE_CAPABILITY_UNAVAILABLE"],
    [{ platform: "win32", arch: "x64", required: ["portal-input"] }, "NATIVE_CAPABILITY_UNKNOWN"],
  ];
  for (const [query, code] of cases) {
    const selection = selectNativePlatform(query);
    assert.equal(selection.available, false);
    if (!selection.available) {
      assert.equal(selection.code, code);
      if (code === "NATIVE_PLATFORM_UNSUPPORTED" || code === "NATIVE_ARCHITECTURE_UNSUPPORTED") assert.match(selection.message, /Windows x64/);
    }
  }
});

test("backend descriptors expose only qualified capabilities; an absent tuple exposes none", () => {
  const available = createWindowsAppPilotBackend({ platform: "win32", arch: "x64" }).describe();
  assert.equal(available.available, true);
  assert.equal(available.code, "NATIVE_BACKEND_AVAILABLE");
  assert.deepEqual([...available.capabilities], ["observe", "capture", "input", "cleanup"]);
  assert.deepEqual(available.effects, { observation: true, capture: true, input: true, launch: false });
  assert.deepEqual(available.unavailableCapabilities, [{ capability: "launch", code: "NATIVE_CAPABILITY_UNAVAILABLE" }]);
  assert.equal(available.assets?.helper, "AppPilot.Helper.exe");
  assert.equal(available.assets?.bundle, "native/artifacts/win-x64");
  assert.equal(available.resolution?.pathSearch, false);
  assert.deepEqual(available.operationSupport, { localBackgroundControl: "unsupported", isolatedControl: "unsupported", targetOnlyObservation: "unverified", keyboardFidelity: "unverified" });
  assert.equal(concurrentUseRefusal(available), "CONCURRENT_USE_UNSUPPORTED", "the foreground driver advertises its missing concurrent-use contract");
  assert.equal(concurrentUseRefusal({ available: true, operationSupport: { localBackgroundControl: "qualified", isolatedControl: "unsupported", targetOnlyObservation: "qualified", keyboardFidelity: "qualified" } }), undefined);

  const unavailable = createWindowsAppPilotBackend({ platform: "linux", arch: "x64" }).describe();
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.code, "NATIVE_PLATFORM_UNSUPPORTED");
  assert.deepEqual([...unavailable.capabilities], []);
  assert.deepEqual(unavailable.effects, { observation: false, capture: false, input: false, launch: false });
  assert.equal(unavailable.assets, null);
  assert.equal(unavailable.resolution, null);
  assert.deepEqual(unavailable.operationSupport, { localBackgroundControl: "unsupported", isolatedControl: "unsupported", targetOnlyObservation: "unsupported", keyboardFidelity: "unsupported" });
  assert.equal(concurrentUseRefusal(unavailable), "CONCURRENT_USE_UNSUPPORTED");

  const direct = platformBackendDescriptor("managed", selectNativePlatform({ platform: "win32", arch: "arm64" }));
  assert.equal(direct.available, false);
  assert.deepEqual(direct.effects, { observation: false, capture: false, input: false, launch: false });
});

test("unavailable backends refuse sessions and asset plans with the selector code", async () => {
  const backend = createWindowsAppPilotBackend({ platform: "linux", arch: "arm64" });
  await assert.rejects(backend.resolveAssets("C:/nowhere/AppPilot.Helper.exe"), throwsCode("NATIVE_PLATFORM_UNSUPPORTED"));
  assert.throws(() => backend.openSession({ sessionId: "s", generation: "g" }), throwsCode("NATIVE_PLATFORM_UNSUPPORTED"));
  const hosted = createUnavailableAppPilotBackend("HOSTED_PAYLOAD_HAS_NO_NATIVE_BACKEND", "hosted slice has no native backend", "hosted");
  assert.equal(hosted.describe().available, false);
  assert.equal(hosted.describe().mode, "hosted");
  await assert.rejects(hosted.resolveAssets("C:/x/AppPilot.Helper.exe"), throwsCode("HOSTED_PAYLOAD_HAS_NO_NATIVE_BACKEND"));
});

test("per-session capability accounting counts each capability and enforces the bounded cap", () => {
  const ledger = new AppPilotSessionCapabilities({ sessionId: "s", generation: "g", capabilities: ["capture", "input"], maxActions: 2 });
  assert.deepEqual(ledger.snapshot().byCapability, { capture: 0, input: 0 });
  assert.equal(ledger.require("capture").allowed, true);
  assert.equal(ledger.require("launch").reason, "CAPABILITY_UNAVAILABLE");
  assert.equal(ledger.require("portal-input").reason, "CAPABILITY_UNKNOWN");
  assert.equal(ledger.consume("capture").used, 1);
  assert.equal(ledger.consume("capture").used, 2);
  assert.equal(ledger.consume("input").reason, "APP_PILOT_ACTION_LIMIT_REACHED");
  assert.equal(ledger.snapshot().used, 2);
  assert.deepEqual({ ...ledger.snapshot().byCapability }, { capture: 2, input: 0 });
  assert.equal(ledger.retire("FENCED_BY_OWNER"), "FENCED_BY_OWNER");
  assert.equal(ledger.retire("OTHER_REASON"), "FENCED_BY_OWNER");
  assert.equal(ledger.require("capture").reason, "SESSION_CAPABILITIES_RETIRED");
  assert.equal(ledger.snapshot().retired, "FENCED_BY_OWNER");
  assert.ok(Object.isFrozen(ledger.snapshot()));
  assert.ok(Object.isFrozen(ledger.snapshot().byCapability));

  assert.throws(() => new AppPilotSessionCapabilities({ sessionId: "", generation: "g" }), throwsCode("APP_PILOT_BACKEND_SESSION_INVALID"));
  assert.throws(() => new AppPilotSessionCapabilities({ sessionId: "s", generation: "g", maxActions: 0 }), throwsCode("APP_PILOT_BACKEND_SESSION_INVALID"));
  assert.throws(() => new AppPilotSessionCapabilities({ sessionId: "s", generation: "g", capabilities: ["observe", "observe"] }), throwsCode("APP_PILOT_BACKEND_SESSION_INVALID"));
  assert.throws(() => new AppPilotSessionCapabilities({ sessionId: "s", generation: "g", capabilities: ["portal-input"] }), throwsCode("APP_PILOT_BACKEND_SESSION_INVALID"));
});

test("sessions are isolated: cap, retirement and required capabilities never cross", () => {
  const backend = createWindowsAppPilotBackend({ platform: "win32", arch: "x64" });
  const one = backend.openSession({ sessionId: "session-one", generation: "gen-1", maxActions: 1 });
  const two = backend.openSession({ sessionId: "session-two", generation: "gen-2", maxActions: 5 });
  assert.equal(one.consume("observe").used, 1);
  assert.equal(one.require("observe").reason, "APP_PILOT_ACTION_LIMIT_REACHED");
  assert.equal(two.consume("observe").used, 1, "a sibling session keeps its own budget");
  one.retire("FENCED");
  assert.equal(one.require("capture").reason, "SESSION_CAPABILITIES_RETIRED");
  assert.equal(two.require("capture").allowed, true);
  assert.notEqual(one.snapshot().generation, two.snapshot().generation);
  assert.deepEqual([...one.capabilities()], [...two.capabilities()]);
  assert.throws(() => backend.openSession({ sessionId: "s", generation: "g", required: ["launch"] }), throwsCode("NATIVE_CAPABILITY_UNAVAILABLE"));
  assert.throws(() => backend.openSession({ sessionId: "s", generation: "g", required: ["portal-input"] }), throwsCode("NATIVE_CAPABILITY_UNKNOWN"));
});

test("runtime keeps unqualified native effects unavailable without throwing at construction", async () => {
  const runtime = new AppPilotSessionRuntime(host("session-unsupported"), async () => true, undefined, undefined, config(), createUnavailableAppPilotBackend("NATIVE_PLATFORM_UNSUPPORTED", "no tuple"));
  assert.equal(runtime.backendDescriptor().available, false);
  assert.equal(runtime.backendDescriptor().code, "NATIVE_PLATFORM_UNSUPPORTED");
  assert.equal(runtime.capabilitySnapshot(), undefined);
  const base = { appId: "fixture", executable: "C:/Apps/fixture.exe", processId: 42, processStartTime: 1234, data: ["fixture-data"] };
  const granted = await runtime.admitNativeGrant(Object.freeze({}), { ...base, effect: "capture", operation: "observe" }, "frame");
  assert.equal(granted.allowed, false);
  assert.equal(granted.reason, "NATIVE_PLATFORM_UNSUPPORTED");
  const target = { x: 0, y: 0, width: 10, height: 10, dpiX: 96, dpiY: 96, frameId: "a".repeat(64), windowHandle: "42", capturedAtUtcTicks: "1234" };
  const input = await runtime.admitNativeInput(Object.freeze({}), { ...base, effect: "native-action", operation: "click" }, "frame", target, { action: "click", point: { x: 1, y: 1 } });
  assert.equal(input.allowed, false);
  assert.equal(input.delivery, "not-delivered");
  await assert.rejects(runtime.startNativeHelper(path.join(os.tmpdir(), "missing-app-pilot-helper.exe")), throwsCode("NATIVE_PLATFORM_UNSUPPORTED"));
  runtime.invalidate();
});

test("runtime sessions report their own capability snapshot and retire it on fence", () => {
  const windows = createWindowsAppPilotBackend({ platform: "win32", arch: "x64" });
  const runtime = new AppPilotSessionRuntime(host("session-windows"), async () => true, undefined, undefined, config(3), windows);
  const snapshot = runtime.capabilitySnapshot();
  assert.ok(snapshot);
  if (snapshot) {
    assert.equal(snapshot.sessionId, "session-windows");
    assert.equal(snapshot.generation, runtime.generation);
    assert.equal(snapshot.maxActions, 3);
    assert.equal(snapshot.used, 0);
    assert.deepEqual([...snapshot.capabilities], ["observe", "capture", "input", "cleanup"]);
  }
  assert.equal(runtime.backendDescriptor().available, true);
  runtime.invalidate();
  assert.equal(runtime.capabilitySnapshot()?.retired, "SESSION_RETIRED");
});

test("hosted closure grows from the shared core and exposes no native effect", async () => {
  assert.equal(HOSTED_RUNTIME_BACKEND.mode, "hosted");
  assert.equal(HOSTED_RUNTIME_BACKEND.available, false);
  assert.deepEqual([...HOSTED_RUNTIME_BACKEND.capabilities], []);
  assert.deepEqual(HOSTED_RUNTIME_BACKEND.effects, { observation: false, capture: false, input: false, launch: false });
  const controller = new AbortController();
  const hosted = createHostedRuntime({
    isCurrent: () => true,
    ownsSession: () => true,
    canDisclose: () => true,
    acceptOwnerPayload: () => true,
    requestAuthority: () => true,
    recheckPrivacyMap: () => true,
    captureRedactedPng: async () => "iVBORw0KGgo=",
    registerProvider() {},
  }, { baseUrl: "https://fixture.test/v1", model: "vision", apiKey: "k" }, { signal: controller.signal, expiresAt: Date.now() + 5_000 });
  assert.equal(hosted.backend, HOSTED_RUNTIME_BACKEND);
  hosted.invalidate();
  controller.abort();

  const payload = await readFile(path.join(ROOT, "hosted-payload.cjs"), "utf8");
  const compiled = ["native-platforms.ts", "backend.ts", "privacy-map.ts", "hosted-runtime.ts", "task-lifecycle.ts", "guarded-vision-route.ts"];
  for (const module of compiled) assert.ok(payload.includes(`"./${module}": function`), `hosted closure omits ${module}`);
  for (const forbidden of ["windows-backend.ts", "protocol.ts", "native-assets.ts", "native-wire.ts", "runtime.ts", "index.ts"]) {
    assert.equal(payload.includes(`"./${forbidden}": function`), false, `hosted closure must not compile ${forbidden}`);
  }
  const required = new Set([...payload.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]));
  assert.deepEqual([...required].sort(), ["@earendil-works/pi-ai/compat", "./backend.ts", "./guarded-vision-route.ts", "./hosted-runtime.ts", "./native-platforms.ts", "./privacy-map.ts", "./task-lifecycle.ts", "node:crypto", "node:https", "node:stream"].sort());
  const check = childProcess.spawnSync(process.execPath, ["scripts/build-hosted-payload.mjs", "--check"], { cwd: ROOT, encoding: "utf8", shell: false });
  assert.equal(check.status, 0, check.stderr);
  assert.equal(check.stdout, "", "the hosted payload is byte-deterministic from its registered sources");
});

test("asset schema migration is explicit and both directions refuse incompatible bundles", () => {
  const files = [{ path: "AppPilot.Helper.exe", size: PE.length, sha256: "a".repeat(64), kind: "helper" as const }, { path: "AppPilot.JournalHost.exe", size: PE.length, sha256: "b".repeat(64), kind: "journal-host" as const }];
  const current = { schema: 3, package: "@dieulc/app-pilot", platform: "win-x64", architecture: "AMD64", protocol: NATIVE_PROTOCOL_VERSION, sdk: "10.0.405", selfContained: true, helper: "AppPilot.Helper.exe", journalHost: "AppPilot.JournalHost.exe", capabilities: [...WINDOWS_X64_PLATFORM.capabilities], files };
  const migrated = migrateNativeAssetManifest(current);
  assert.equal(migrated.migratedFrom, null);
  assert.equal(migrated.sourceSchema, 3);
  assert.equal(migrated.manifest.journalHost, "AppPilot.JournalHost.exe");
  const { journalHost: _journalHost, ...schema2 } = current;
  const migrated2 = migrateNativeAssetManifest({ ...schema2, schema: 2 });
  assert.equal(migrated2.migratedFrom, 2);
  assert.equal(migrated2.sourceSchema, 2);
  assert.equal(migrated2.manifest.journalHost, null);
  assert.deepEqual([...migrated.capabilities], [...WINDOWS_X64_PLATFORM.capabilities]);
  const { architecture: _architecture, capabilities: _capabilities, journalHost: _journalHost2, ...legacy } = current;
  const legacyView = migrateNativeAssetManifest({ ...legacy, schema: 1 });
  assert.equal(legacyView.migratedFrom, 1);
  assert.equal(legacyView.sourceSchema, 1);
  assert.equal(legacyView.manifest.architecture, "AMD64");
  assert.deepEqual([...legacyView.capabilities], [...WINDOWS_X64_PLATFORM.capabilities]);
  const refusals: ReadonlyArray<readonly [unknown, string]> = [
    [{ ...current, schema: 4 }, "NATIVE_ASSET_SCHEMA_UNSUPPORTED"],
    [{ ...current, schema: 0 }, "NATIVE_ASSET_SCHEMA_UNSUPPORTED"],
    [{ ...current, capabilities: ["observe"] }, "NATIVE_ASSET_INVALID"],
    [{ ...current, capabilities: ["observe", "observe"] }, "NATIVE_ASSET_INVALID"],
    [{ ...current, architecture: "ARM64" }, "NATIVE_ASSET_INVALID"],
    [{ ...current, platform: "linux-x64" }, "NATIVE_ASSET_INVALID"],
    [{ ...current, protocol: 1 }, "NATIVE_ASSET_INVALID"],
    [{ ...current, helper: "Other.exe" }, "NATIVE_ASSET_INVALID"],
    [{ ...current, files: "not-an-array" }, "NATIVE_ASSET_INVALID"],
    [{ ...legacy, schema: 1, capabilities: ["observe"] }, "NATIVE_ASSET_INVALID"],
    [{ ...legacy, schema: 1, protocol: 1 }, "NATIVE_ASSET_INVALID"],
    [{ schema: 2 }, "NATIVE_ASSET_INVALID"],
  ];
  for (const [value, code] of refusals) assert.throws(() => migrateNativeAssetManifest(value), (error: unknown) => error instanceof Error && (error as { code?: string }).code === code);
  assert.match(String((() => { try { migrateNativeAssetManifest({ ...current, schema: 4 }); } catch (error) { return (error as Error).message; } })()), /NATIVE_ASSET_SCHEMA_UNSUPPORTED/);
});

async function bundleFixture(t: { after(fn: () => Promise<void>): void }, options: { schema?: 1 | 2 | 3; protocol?: number; metadataCapabilities?: string[]; metadataSchema?: 1 | 2 | 3; extraFile?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-platform-assets-"));
  const bundle = path.join(root, "native", "artifacts", "win-x64");
  await mkdir(bundle, { recursive: true });
  const hash = createHash("sha256").update(PE).digest("hex");
  const schema = options.schema ?? 3;
  const files = [{ path: "AppPilot.Helper.exe", size: PE.length, sha256: hash, kind: "helper" as const }, ...(schema === 3 ? [{ path: "AppPilot.JournalHost.exe", size: PE.length, sha256: hash, kind: "journal-host" as const }] : [])];
  await writeFile(path.join(bundle, "AppPilot.Helper.exe"), PE);
  if (schema === 3) await writeFile(path.join(bundle, "AppPilot.JournalHost.exe"), PE);
  if (options.extraFile) await writeFile(path.join(bundle, "unexpected.dll"), PE);
  const protocol = options.protocol ?? NATIVE_PROTOCOL_VERSION;
  const base = { schema, package: "@dieulc/app-pilot", platform: "win-x64", protocol, sdk: "10.0.405", selfContained: true, helper: "AppPilot.Helper.exe", files };
  let manifest: Record<string, unknown> = base;
  if (schema === 2) manifest = { ...base, architecture: "AMD64", capabilities: [...WINDOWS_X64_PLATFORM.capabilities] };
  else if (schema === 3) manifest = { ...base, architecture: "AMD64", capabilities: [...WINDOWS_X64_PLATFORM.capabilities], journalHost: "AppPilot.JournalHost.exe" };
  const metadataSchema = options.metadataSchema ?? schema;
  const metadataBase = { schema: metadataSchema, package: base.package, platform: base.platform, architecture: "AMD64", sdk: base.sdk, configuration: "Release", runtime: "win-x64", selfContained: true, protocol, helper: base.helper, ...(metadataSchema === 3 ? { journalHost: "AppPilot.JournalHost.exe" } : {}), integrity: "SHA-256 over raw file bytes; package integrity only, not code-signing/remote attestation", files: files.map(({ path: file, size, sha256 }) => ({ path: file, size, sha256 })) };
  const metadata = metadataSchema >= 2 ? { ...metadataBase, capabilities: options.metadataCapabilities ?? [...WINDOWS_X64_PLATFORM.capabilities] } : metadataBase;
  await writeFile(path.join(bundle, "app-pilot-native-assets.json"), JSON.stringify(manifest));
  await writeFile(path.join(bundle, "app-pilot-build-metadata.json"), JSON.stringify(metadata));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, executable: path.join(bundle, "AppPilot.Helper.exe") };
}

test("verified schema-2 bundles validate; mixed schema, capability drift and closure tamper refuse", async (t) => {
  const valid = await bundleFixture(t);
  const verified = await validateNativeBundle(valid.executable, valid.root);
  assert.equal(verified.manifest.schema, 3);
  assert.equal(verified.migratedFrom, null);
  assert.deepEqual([...verified.capabilities], [...WINDOWS_X64_PLATFORM.capabilities]);
  assert.equal(verified.executable, valid.executable);

  const legacy = await bundleFixture(t, { schema: 1 });
  const migratedLegacy = await validateNativeBundle(legacy.executable, legacy.root);
  assert.equal(migratedLegacy.migratedFrom, 1);
  assert.equal(migratedLegacy.manifest.architecture, "AMD64");

  for (const options of [
    { metadataSchema: 1 as const },
    { metadataCapabilities: ["observe"] },
    { extraFile: true },
    { schema: 1 as const, protocol: 1 },
  ]) {
    const fixture = await bundleFixture(t, options);
    await assert.rejects(validateNativeBundle(fixture.executable, fixture.root));
  }
});

test("the Windows backend keeps verified root/executable/helper checks and never resolves an ambient path", async () => {
  assert.equal(windowsNativeHelperPath(path.join(ROOT, "pkg")), path.join(ROOT, "pkg", "native", "artifacts", "win-x64", "AppPilot.Helper.exe"));
  const backend = createWindowsAppPilotBackend({ platform: "win32", arch: "x64" });
  await assert.rejects(backend.resolveAssets(path.join(os.tmpdir(), `substituted-${process.pid}.exe`)), /outside the trusted package asset location/);
  const trustedTransport = await backend.resolveAssets(path.join(ROOT, "ignored", "helper.exe"), { trustTransport: true });
  assert.equal(trustedTransport.verified, false);
  assert.equal(trustedTransport.source, "injected-test-transport");
  assert.equal(verifyWindowsHelperImage(PE), true);
  assert.equal(isPe32PlusAmd64(PE), true);
  const wrong = Buffer.from(PE); wrong.writeUInt16LE(0x14c, 0x44);
  assert.equal(verifyWindowsHelperImage(wrong), false);
});

test("Windows HWND/tick/input specifics live behind the backend and stay bounded", () => {
  assert.equal(windowsNativeTicks("9223372036854775807"), "9223372036854775807");
  assert.equal(windowsNativeTicks(1234), "1234");
  assert.throws(() => windowsNativeTicks("0"), /lossless UTC ticks/);
  assert.throws(() => windowsNativeTicks("01"), /lossless UTC ticks/);
  assert.throws(() => windowsNativeTicks(1.5), /lossless UTC ticks/);
  const identity = { pid: 42, processStartTime: 1234, hwnd: "18446744073709551615", identity: { kind: "win32" as const, canonicalId: "C:/APP.EXE" } };
  assert.notEqual(windowsFrameId(identity, { x: 0, y: 0, width: 10, height: 10 }, 1), windowsFrameId(identity, { x: 0, y: 0, width: 10, height: 10 }, 2));
  const nowTicks = ((BigInt(Date.now()) + 62135596800000n) * 10_000n).toString();
  const target = { x: 0, y: 0, width: 100, height: 50, dpiX: 96, dpiY: 96, frameId: "a".repeat(64), windowHandle: "18446744073709551615", capturedAtUtcTicks: nowTicks };
  assert.deepEqual(evaluateWindowsInput(target, { action: "click", point: { x: 10, y: 10 } }), { allowed: true, code: "INPUT_APPROVED" });
  assert.equal(evaluateWindowsInput(target, { action: "click", point: { x: 1000, y: 10 } }).code, "INPUT_POINT_OUT_OF_BOUNDS");
  // The native capture time is real, not `now`: an old frame cannot be replayed as fresh.
  assert.equal(evaluateWindowsInput({ ...target, capturedAtUtcTicks: "1234" }, { action: "click", point: { x: 10, y: 10 } }).code, "STALE_INPUT_FRAME");
  assert.deepEqual([...WINDOWS_HUMAN_INPUT_ACTIONS].slice(0, 3), ["focus", "move", "click"]);
  assert.equal(JSON.parse(canonicalWindowsInputPayload({ action: "type", text: "hello" })).text, "hello");
  assert.throws(() => canonicalWindowsInputPayload({ action: "type", text: "x".repeat(513) }), /bounded native input/);
  // 512 CJK characters pass the character bound but exceed the 900-byte wire bound.
  assert.throws(() => canonicalWindowsInputPayload({ action: "type", text: "\u5b57".repeat(512) }), /wire bound/);
});

test("one tick contract: native capture/process times use .NET UTC ticks and stay fresh", () => {
  // One instant expressed in all three encodings the codebase has used.
  const instantMs = Date.UTC(2026, 11, 10, 7, 5, 18, 767);
  const dotnetTicks = String((BigInt(instantMs) + DOTNET_EPOCH_UNIX_MS) * 10_000n);
  const filetimeTicks = String((BigInt(instantMs) + 11644473600000n) * 10_000n);
  const unixTicks = String(BigInt(instantMs) * 10_000n);
  assert.notEqual(dotnetTicks, filetimeTicks);
  assert.notEqual(dotnetTicks, unixTicks);
  assert.equal(windowsTicksToEpochMs(dotnetTicks), instantMs, "the .NET encoding decodes to the same Unix millisecond");
  assert.equal(epochMsToWindowsTicks(instantMs), dotnetTicks);

  // The native helper emits DateTime.UtcNow.Ticks. A frame captured at instantMs must
  // pass the real input policy when evaluated shortly after; a stale or future frame
  // is still refused (no re-timestamping).
  const target = { x: 0, y: 0, width: 100, height: 50, dpiX: 96, dpiY: 96, frameId: "a".repeat(64), windowHandle: "77", capturedAtUtcTicks: dotnetTicks };
  assert.deepEqual(evaluateWindowsInput(target, { action: "click", point: { x: 10, y: 10 } }, instantMs + 1000), { allowed: true, code: "INPUT_APPROVED" });
  assert.equal(evaluateWindowsInput(target, { action: "click", point: { x: 10, y: 10 } }, instantMs + 6000).code, "STALE_INPUT_FRAME");
  assert.equal(evaluateWindowsInput(target, { action: "click", point: { x: 10, y: 10 } }, instantMs - 2000).code, "STALE_INPUT_FRAME");
  // A Unix-epoch value is not silently reinterpreted as a .NET timestamp.
  assert.equal(windowsTicksToEpochMs(unixTicks), 0);
});

test("platform-neutral core modules contain no Windows specifics; the Windows backend holds them", async () => {
  for (const source of ["runtime.ts", "backend.ts", "hosted-runtime.ts", "observation.ts", "input.ts", "cleanup-guardian.ts"]) {
    const text = await readFile(path.join(ROOT, source), "utf8");
    for (const forbidden of ["win32", "x64", "AppPilot.Helper", "native/artifacts", "isPe32PlusAmd64", "windowsFrameId"]) {
      assert.equal(text.includes(forbidden), false, `${source} still contains a platform-specific literal: ${forbidden}`);
    }
  }
  const windows = await readFile(path.join(ROOT, "windows-backend.ts"), "utf8");
  for (const required of ["win32", "hwnd", "isPe32PlusAmd64", "windowsFrameId", "canonicalWindowsInputPayload", "WINDOWS_HUMAN_INPUT_ACTIONS"]) {
    assert.ok(windows.includes(required), `windows-backend.ts must own ${required}`);
  }
});

test("lazy disabled defaults perform no filesystem, process or discovery work", async () => {
  const originals = { readFile: fs.promises.readFile, readdir: fs.promises.readdir, lstat: fs.promises.lstat, realpath: fs.promises.realpath, spawn: childProcess.spawn, spawnSync: childProcess.spawnSync };
  const calls: string[] = [];
  try {
    for (const name of ["readFile", "readdir", "lstat", "realpath"] as const) {
      (fs.promises as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => { calls.push(`fs.${name}`); return (originals[name] as (...a: unknown[]) => unknown)(...args); };
    }
    (childProcess as unknown as Record<string, unknown>).spawn = () => { calls.push("spawn"); throw new Error("spawn is forbidden on the lazy path"); };
    (childProcess as unknown as Record<string, unknown>).spawnSync = () => { calls.push("spawnSync"); return { status: 1, stdout: "", stderr: "" }; };
    const selection = selectNativePlatform({ platform: "win32", arch: "x64" });
    assert.equal(selection.available, true);
    createWindowsAppPilotBackend({ platform: "win32", arch: "x64" }).describe();
    const unsupported = createWindowsAppPilotBackend({ platform: "linux", arch: "x64" });
    assert.equal(unsupported.describe().code, "NATIVE_PLATFORM_UNSUPPORTED");
    await assert.rejects(unsupported.resolveAssets(path.join(os.tmpdir(), "never-read.exe")), throwsCode("NATIVE_PLATFORM_UNSUPPORTED"));
    assert.equal(nativePlatformByKey("win-x64")?.capabilities.length, 4);
    const runtime = new AppPilotSessionRuntime(host("session-lazy"), async () => true, undefined, undefined, config(), unsupported);
    assert.equal(runtime.capabilitySnapshot(), undefined);
    runtime.invalidate();
  } finally {
    for (const name of ["readFile", "readdir", "lstat", "realpath"] as const) (fs.promises as unknown as Record<string, unknown>)[name] = originals[name];
    (childProcess as unknown as Record<string, unknown>).spawn = originals.spawn;
    (childProcess as unknown as Record<string, unknown>).spawnSync = originals.spawnSync;
  }
  assert.deepEqual(calls, [], "import/selection/descriptor construction must not touch the filesystem or spawn");
});
