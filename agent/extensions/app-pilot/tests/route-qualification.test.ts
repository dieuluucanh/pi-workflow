/**
 * Row 2 production route-authority factory coverage: named RouteFacts sources,
 * fixed window-root control class, observation-opaque refs, per-target updates,
 * second-grant handle invalidation and bounded denial detail.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseAppPilotCommand } from "../connected-session.ts";
import { createAppPilotExtensionForTest } from "../index.ts";
import { decideExecutionRoute, ExecutionRouteLedger, semanticsForInputAction, supportKeyOf, type Need, type RouteFacts } from "../execution-route.ts";
import { LOCAL_SEMANTIC_PROTOCOL_VERSION, targetIdentityOf, type LocalSemanticTarget } from "../local-protocol.ts";
import { LocalUiaBackend, type LocalSemanticObservation, type LocalUiaExecutionPort } from "../local-uia-backend.ts";
import {
  LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS,
  LOCAL_ROUTE_CONTROL_CLASS,
  ROUTE_BUILD_UNVERIFIED,
  ROUTE_QUALIFICATION_MANIFEST_SCHEMA,
  createProductionRouteAuthority,
  exclusionMethodForDriver,
  installRouteQualificationManifest,
  loadRouteQualificationLedger,
  observationRouteEvidence,
  readRouteQualificationManifestSource,
  recordObservationRouteFacts,
  routeFactsForGrant,
  routeQualificationPath,
  routeTargetRef,
  updateRouteFactsForGrant,
  validateRouteQualificationManifest,
  verifiedBuildFact,
} from "../route-qualification.ts";
import { nativeAssetManifestDigest, validateNativeBundle, type NativeAssetManifest } from "../native-assets.ts";
import { createUnavailableReservationDriver } from "../target-reservation.ts";

const DIGEST = "a".repeat(64);
const OTHER_DIGEST = "b".repeat(64);
const DRIVER = { exclusionMethod: "per-window-enablewindow" as const };

function entryFor(app: string, overrides: Record<string, unknown> = {}) {
  return {
    method: "local-uia",
    hostBuild: DIGEST,
    workerBuild: DIGEST,
    os: "win32-x64",
    app,
    controlClass: "window-root",
    controlVersion: String(LOCAL_SEMANTIC_PROTOCOL_VERSION),
    operation: "inspect",
    semantics: "inspect",
    exclusionMethod: "per-window-enablewindow",
    state: "qualified",
    proof: { verified: true, observedAt: 1, evidenceRevision: "rev-qual" },
    ...overrides,
  };
}

function ledgerFor(...apps: string[]): ExecutionRouteLedger {
  const ledger = new ExecutionRouteLedger();
  for (const app of apps) assert.equal(ledger.register(entryFor(app)).ok, true);
  return ledger;
}

const need = (_app: string, targetRef: string, overrides: Partial<Need> = {}): Need => ({
  place: "existing-local",
  operation: "inspect",
  semantics: "inspect",
  targetRef,
  environmentId: "env-route",
  generation: "gen-route",
  ...overrides,
});

test("route facts derive from named host sources with fixed window-root control facts", async () => {
  const ledger = ledgerFor("notepad");
  const authority = createProductionRouteAuthority({
    generation: "gen-route",
    manifestDigest: DIGEST,
    os: "win32-x64",
    ledger,
    reservationDriver: DRIVER,
    appId: "notepad",
    target: { appId: "notepad", processId: 42, processStartTime: 1234, windowHandle: "10" },
    liveAuthority: false,
    environmentId: "env-route",
  });
  const facts = authority.facts();
  assert.equal(facts.hostBuild, DIGEST);
  assert.equal(facts.workerBuild, DIGEST);
  assert.equal(facts.app, "notepad");
  assert.equal(facts.controlClass, LOCAL_ROUTE_CONTROL_CLASS);
  assert.equal(facts.controlClass, "window-root");
  assert.equal(facts.controlVersion, String(LOCAL_SEMANTIC_PROTOCOL_VERSION));
  assert.equal(facts.exclusionMethod, "per-window-enablewindow");
  assert.equal(facts.targetRef, "notepad:42:1234:10");
  assert.equal(facts.liveAuthority, false);
  assert.equal(authority.decide(need("notepad", "notepad:42:1234:10")).allowed, false, "host live authority is still required");

  assert.equal(verifiedBuildFact("unreported"), ROUTE_BUILD_UNVERIFIED);
  assert.notEqual(verifiedBuildFact("unreported"), "unreported");
  assert.equal(exclusionMethodForDriver(DRIVER), "per-window-enablewindow");
  assert.equal(exclusionMethodForDriver({ exclusionMethod: "cooperative-fixture" }), "cooperative-fixture");
  assert.equal(exclusionMethodForDriver(createUnavailableReservationDriver()), "none");
  assert.equal(exclusionMethodForDriver(undefined), "none");
  assert.equal(routeTargetRef({ appId: "notepad", processId: 42, processStartTime: 1234, windowHandle: "10" }), "notepad:42:1234:10");

  const grantFacts = routeFactsForGrant({
    appId: "notepad", processId: 42, processStartTime: 1234, windowHandle: "10", liveAuthority: true,
  });
  assert.equal(grantFacts.app, "notepad");
  assert.equal(grantFacts.targetRef, "notepad:42:1234:10");
  assert.equal(grantFacts.controlClass, "window-root");
  assert.equal(grantFacts.controlVersion, String(LOCAL_SEMANTIC_PROTOCOL_VERSION));
  assert.equal(grantFacts.liveAuthority, true);

  // The verified manifest digest is exported by native-assets.ts and returned after validation.
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-route-digest-"));
  try {
    const bundle = path.join(root, "native", "artifacts", "win-x64");
    await mkdir(bundle, { recursive: true });
    const bytes = Buffer.alloc(160);
    bytes[0] = 0x4d; bytes[1] = 0x5a; bytes.writeUInt32LE(0x40, 0x3c); bytes.write("PE\0\0", 0x40, "ascii");
    bytes.writeUInt16LE(0x8664, 0x44); bytes.writeUInt16LE(0x20b, 0x58); bytes[90] = 0xff;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const files = [{ path: "AppPilot.Helper.exe", size: bytes.length, sha256, kind: "helper" as const }];
    await writeFile(path.join(bundle, files[0]!.path), bytes);
    const manifest = { schema: 1 as const, package: "@dieulc/app-pilot" as const, platform: "win-x64" as const, protocol: 2 as const, sdk: "10.0.405" as const, selfContained: true as const, helper: "AppPilot.Helper.exe" as const, files };
    const metadata = { schema: 1, package: manifest.package, platform: manifest.platform, architecture: "AMD64", sdk: manifest.sdk, configuration: "Release", runtime: manifest.platform, selfContained: true, protocol: manifest.protocol, helper: manifest.helper, integrity: "SHA-256 over raw file bytes; package integrity only, not code-signing/remote attestation", files: files.map(({ path: file, size, sha256: hash }) => ({ path: file, size, sha256: hash })) };
    await writeFile(path.join(bundle, "app-pilot-native-assets.json"), JSON.stringify(manifest));
    await writeFile(path.join(bundle, "app-pilot-build-metadata.json"), JSON.stringify(metadata));
    const verified = await validateNativeBundle(path.join(bundle, "AppPilot.Helper.exe"), root);
    assert.match(verified.manifestDigest, /^[a-f0-9]{64}$/u);
    assert.equal(verified.manifestDigest, nativeAssetManifestDigest(verified.manifest));
    const altered: NativeAssetManifest = { ...verified.manifest, files: verified.manifest.files.map((file) => ({ ...file, size: file.size + 1 })) };
    assert.notEqual(nativeAssetManifestDigest(altered), verified.manifestDigest);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("per-target grant and observation updates keep window-root fixed and replace prior target refs", async () => {
  const ledger = ledgerFor("alpha", "beta");
  const authority = createProductionRouteAuthority({
    generation: "gen-route",
    manifestDigest: DIGEST,
    os: "win32-x64",
    ledger,
    reservationDriver: DRIVER,
    liveAuthority: true,
    environmentId: "env-route",
  });
  updateRouteFactsForGrant(authority, { appId: "alpha", processId: 42, processStartTime: 1234, windowHandle: "10", liveAuthority: true });
  assert.equal(authority.decide(need("alpha", "alpha:42:1234:10")).allowed, true);
  assert.equal(authority.facts().targetRef, "alpha:42:1234:10");
  assert.equal(authority.facts().controlClass, "window-root");

  const documentRef = "d".repeat(64);
  const controlRef = "c".repeat(64);
  const evidence = recordObservationRouteFacts(authority, { controlType: "Edit", documentRef, controlRef });
  assert.deepEqual(evidence, { controlType: "Edit", documentRef, controlRef });
  assert.equal(observationRouteEvidence({ controlType: "Document", documentRef, controlRef }).controlType, "Document");
  const observedFacts = authority.facts();
  assert.equal(observedFacts.documentRef, documentRef);
  assert.equal(observedFacts.controlRef, controlRef);
  assert.equal(observedFacts.controlClass, "window-root", "observed editor controlType never replaces window-root");
  assert.equal(observedFacts.controlVersion, String(LOCAL_SEMANTIC_PROTOCOL_VERSION));
  assert.equal(Object.hasOwn(observedFacts, "controlType"), false);
  assert.equal(JSON.stringify(observedFacts).includes("Edit"), false, "controlType stays diagnostic evidence, not a route fact");

  // A second grant replaces the single active target's flat facts and clears old opaque refs.
  updateRouteFactsForGrant(authority, { appId: "beta", processId: 55, processStartTime: 5678, windowHandle: "20", liveAuthority: true });
  const betaFacts = authority.facts();
  assert.equal(betaFacts.app, "beta");
  assert.equal(betaFacts.targetRef, "beta:55:5678:20");
  assert.equal(betaFacts.documentRef, undefined);
  assert.equal(betaFacts.controlRef, undefined);
  assert.equal(authority.decide(need("beta", "beta:55:5678:20")).allowed, true);
  const staleTarget = authority.decide(need("alpha", "alpha:42:1234:10"));
  assert.equal(staleTarget.allowed, false);
  if (!staleTarget.allowed) assert.equal(staleTarget.code, "EXECUTION_ROUTE_TARGET_MISMATCH");
});

test("second grant in one runtime generation bumps revision and invalidates prior route handles", () => {
  const ledger = ledgerFor("notepad");
  const authority = createProductionRouteAuthority({
    generation: "gen-route",
    manifestDigest: DIGEST,
    os: "win32-x64",
    ledger,
    reservationDriver: DRIVER,
    liveAuthority: true,
    environmentId: "env-route",
  });
  updateRouteFactsForGrant(authority, { appId: "notepad", processId: 42, processStartTime: 1234, windowHandle: "10", liveAuthority: true });
  const firstNeed = need("notepad", "notepad:42:1234:10");
  const first = authority.mint(firstNeed);
  assert.equal(first.decision.allowed, true);
  assert.ok(first.handle);
  assert.equal(authority.assertHandle(first.handle, firstNeed).allowed, true);

  updateRouteFactsForGrant(authority, { appId: "notepad", processId: 77, processStartTime: 9999, windowHandle: "70", liveAuthority: true });
  const stale = authority.assertHandle(first.handle, firstNeed);
  assert.equal(stale.allowed, false);
  if (!stale.allowed) assert.equal(stale.code, "EXECUTION_ROUTE_CHANGED");

  const secondNeed = need("notepad", "notepad:77:9999:70");
  const second = authority.mint(secondNeed);
  assert.equal(second.decision.allowed, true);
  assert.ok(second.handle);
  // A second grant for the same scope still replaces facts and invalidates prior handles.
  updateRouteFactsForGrant(authority, { appId: "notepad", processId: 77, processStartTime: 9999, windowHandle: "70", liveAuthority: true });
  const replaced = authority.assertHandle(second.handle, secondNeed);
  assert.equal(replaced.allowed, false);
  if (!replaced.allowed) assert.equal(replaced.code, "EXECUTION_ROUTE_CHANGED");
});

test("denial detail carries bounded missing key fields and actual/mismatched facts without raw values", () => {
  const emptyAuthority = createProductionRouteAuthority({
    generation: "gen-route",
    manifestDigest: DIGEST,
    os: "win32-x64",
    ledger: new ExecutionRouteLedger(),
    reservationDriver: DRIVER,
    appId: "notepad",
    target: { appId: "notepad", processId: 42, processStartTime: 1234, windowHandle: "10" },
    liveAuthority: true,
    environmentId: "env-route",
  });
  const missing = emptyAuthority.decide(need("notepad", "notepad:42:1234:10"));
  assert.equal(missing.allowed, false);
  if (!missing.allowed) {
    assert.equal(missing.code, "CONCURRENT_USE_UNSUPPORTED");
    const detail = JSON.parse(missing.detail ?? "{}");
    assert.ok(detail.missing.includes("qualifiedSupportEntry"));
    assert.deepEqual(detail.mismatched ?? [], []);
    assert.equal(detail.expected.state, "qualified");
    assert.equal(detail.actual.app, "notepad");
    assert.equal(detail.actual.controlClass, "window-root");
    assert.equal(detail.actual.controlVersion, String(LOCAL_SEMANTIC_PROTOCOL_VERSION));
    assert.equal(detail.actual.hostBuild, DIGEST);
  }

  const ledger = ledgerFor("notepad");
  const mismatchFacts: RouteFacts = {
    hostBuild: OTHER_DIGEST, workerBuild: OTHER_DIGEST, os: "win32-x64", app: "notepad",
    controlClass: "window-root", controlVersion: String(LOCAL_SEMANTIC_PROTOCOL_VERSION), exclusionMethod: "per-window-enablewindow",
    liveAuthority: true, environmentId: "env-route", generation: "gen-route",
  };
  const mismatch = decideExecutionRoute(need("notepad", "notepad:42:1234:10"), mismatchFacts, ledger);
  assert.equal(mismatch.allowed, false);
  if (!mismatch.allowed) {
    assert.equal(mismatch.code, "CONCURRENT_USE_UNSUPPORTED");
    const detail = JSON.parse(mismatch.detail ?? "{}");
    assert.ok(detail.mismatched.includes("hostBuild"));
    assert.equal(detail.expected.hostBuild, DIGEST);
    assert.equal(detail.actual.hostBuild, OTHER_DIGEST);
  }

  const noLive = decideExecutionRoute(need("notepad", "notepad:42:1234:10"), {
    hostBuild: DIGEST, workerBuild: DIGEST, os: "win32-x64", app: "notepad",
    controlClass: "window-root", controlVersion: String(LOCAL_SEMANTIC_PROTOCOL_VERSION), exclusionMethod: "per-window-enablewindow",
    liveAuthority: false, environmentId: "env-route", generation: "gen-route",
  }, ledger);
  assert.equal(noLive.allowed, false);
  if (!noLive.allowed) {
    assert.equal(noLive.code, "EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED");
    const detail = JSON.parse(noLive.detail ?? "{}");
    assert.deepEqual(detail.mismatched, ["liveAuthority"]);
    assert.equal(detail.expected.liveAuthority, true);
    assert.equal(detail.actual.liveAuthority, false);
  }

  const evidenceLedger = new ExecutionRouteLedger();
  assert.equal(evidenceLedger.register(entryFor("notepad", { proof: { verified: true, observedAt: 1, evidenceRevision: "rev-1" } })).ok, true);
  const staleEvidence = decideExecutionRoute(need("notepad", "notepad:42:1234:10"), {
    hostBuild: DIGEST, workerBuild: DIGEST, os: "win32-x64", app: "notepad",
    controlClass: "window-root", controlVersion: String(LOCAL_SEMANTIC_PROTOCOL_VERSION), exclusionMethod: "per-window-enablewindow",
    liveAuthority: true, evidenceRevision: "rev-2", environmentId: "env-route", generation: "gen-route",
  }, evidenceLedger);
  assert.equal(staleEvidence.allowed, false);
  if (!staleEvidence.allowed) {
    assert.equal(staleEvidence.code, "EXECUTION_ROUTE_EVIDENCE_MISMATCH");
    const detail = JSON.parse(staleEvidence.detail ?? "{}");
    assert.deepEqual(detail.expected, { evidenceRevision: "rev-1" });
    assert.equal(detail.actual.evidenceRevision, "rev-2");
  }

  const invalidContext = decideExecutionRoute(need("notepad", "notepad:42:1234:10"), {
    hostBuild: DIGEST, workerBuild: DIGEST, os: "win32-x64", app: "C:\\secret\\token.txt",
    controlClass: "window-root", controlVersion: String(LOCAL_SEMANTIC_PROTOCOL_VERSION), exclusionMethod: "per-window-enablewindow",
    liveAuthority: true, environmentId: "env-route", generation: "gen-route",
  }, ledger);
  assert.equal(invalidContext.allowed, false);
  if (!invalidContext.allowed) {
    assert.equal(invalidContext.code, "EXECUTION_ROUTE_CONTEXT_MISSING");
    assert.match(invalidContext.detail ?? "", /"missing":\["app"\]/u);
    assert.doesNotMatch(invalidContext.detail ?? "", /secret|token|\\\\/u, "detail omits invalid raw path-like values");
  }
});

test("local semantic inspection records opaque document/control refs without changing window-root", async () => {
  const ledger = ledgerFor("notepad");
  const authority = createProductionRouteAuthority({
    generation: "gen-route",
    manifestDigest: DIGEST,
    os: "win32-x64",
    ledger,
    reservationDriver: DRIVER,
    appId: "notepad",
    liveAuthority: true,
    environmentId: "env-local",
  });
  const target: LocalSemanticTarget = { app: "notepad", processId: 42, processStartUtcTicks: "1234", windowHandle: "10" };
  const documentRef = "1".repeat(64);
  const controlRef = "2".repeat(64);
  const observation: LocalSemanticObservation = Object.freeze({
    targetIdentity: targetIdentityOf(target), documentRef, controlRef, controlType: "Edit",
    unique: true, writable: true, empty: true, password: false, modal: false,
    valueLength: 0, valueDigest: "3".repeat(64), ancestryDigest: "4".repeat(64),
    observedAtMonoMs: Date.now(), expiresAtMonoMs: Date.now() + 60_000,
  });
  const port: LocalUiaExecutionPort = {
    hello: async () => ({ method: "local-uia", version: 1, capabilities: {}, zeroGrant: true as const }),
    status: async () => ({ grants: 0 as const, method: "local-uia", supportedOperations: [] as readonly string[] }),
    inspect: async () => observation,
    reserve: async () => { throw new Error("unused"); },
    actSetEmptyText: async () => { throw new Error("unused"); },
    compare: async () => { throw new Error("unused"); },
    verify: async () => { throw new Error("unused"); },
    cancel: async () => { throw new Error("unused"); },
    release: async () => { throw new Error("unused"); },
    close: async () => {},
  };
  const backend = new LocalUiaBackend({ port, route: authority, session: "s-route", environment: "env-local" });
  const inspected = await backend.inspect(target, documentRef, controlRef);
  assert.equal(inspected.ok, true);
  const facts = authority.facts();
  assert.equal(facts.documentRef, documentRef);
  assert.equal(facts.controlRef, controlRef);
  assert.equal(facts.controlClass, "window-root");
  assert.equal(facts.controlVersion, String(LOCAL_SEMANTIC_PROTOCOL_VERSION));
  assert.equal(Object.hasOwn(facts, "controlType"), false);
});

const NOTEPAD_REVISION = "notepad-trial-2026-12-18";
function notepadManifest(overrides: Readonly<{ evidenceRevision?: string; observedAt?: number; entries?: unknown[] }> = {}) {
  const evidenceRevision = overrides.evidenceRevision ?? NOTEPAD_REVISION;
  const observedAt = overrides.observedAt ?? 1_700_000_000_000;
  const entries = overrides.entries ?? LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS.map(({ operation, semantics }) => entryFor("notepad", {
    operation,
    semantics,
    proof: { verified: true, observedAt, evidenceRevision },
  }));
  return { version: 1, schema: ROUTE_QUALIFICATION_MANIFEST_SCHEMA, evidenceRevision, entries };
}
async function writeFixedManifest(agentDir: string, value: unknown): Promise<string> {
  const file = routeQualificationPath(agentDir);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof value === "string" ? value : JSON.stringify(value));
  return file;
}

test("qualification loader loads the closed five-pair Notepad manifest and fails closed with bounded reasons", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-route-manifest-"));
  try {
    const missing = loadRouteQualificationLedger(root);
    assert.equal(missing.ledger.entries().length, 0);
    assert.equal(missing.diagnostics.status, "missing");
    assert.equal(missing.diagnostics.reason, "ROUTE_QUALIFICATION_MISSING");
    assert.equal(missing.diagnostics.entryCount, 0);
    assert.equal(JSON.stringify(missing.diagnostics).includes(root), false, "loader diagnostics stay path-free");

    await writeFixedManifest(root, "{not-json");
    const invalidJson = loadRouteQualificationLedger(root);
    assert.equal(invalidJson.ledger.entries().length, 0);
    assert.equal(invalidJson.diagnostics.status, "malformed");
    assert.equal(invalidJson.diagnostics.reason, "ROUTE_QUALIFICATION_JSON_INVALID");

    const cases: Array<[string, unknown, string]> = [
      ["wrong version", { ...notepadManifest(), version: 2 }, "ROUTE_QUALIFICATION_VERSION_UNSUPPORTED"],
      ["wrong schema", { ...notepadManifest(), schema: "other" }, "ROUTE_QUALIFICATION_SCHEMA_UNSUPPORTED"],
      ["unknown manifest field", { ...notepadManifest(), modelOverride: true }, "ROUTE_QUALIFICATION_MANIFEST_UNKNOWN_FIELD"],
      ["unknown entry field", notepadManifest({ entries: [entryFor("notepad", { extra: true })] }), "ROUTE_QUALIFICATION_SUPPORT_ENTRY_UNKNOWN_FIELD"],
      ["entry missing proof", notepadManifest({ entries: [entryFor("notepad", { proof: { verified: true, observedAt: 1 } })] }), "ROUTE_QUALIFICATION_SUPPORT_PROOF_EVIDENCE_MISSING"],
      ["unverified entry", notepadManifest({ entries: [entryFor("notepad", { proof: { verified: false, observedAt: 1, evidenceRevision: NOTEPAD_REVISION } })] }), "ROUTE_QUALIFICATION_SUPPORT_PROOF_UNVERIFIED"],
      ["entry revision mismatch", notepadManifest({ entries: [entryFor("notepad", { proof: { verified: true, observedAt: 1, evidenceRevision: "other-revision" } })] }), "ROUTE_QUALIFICATION_EVIDENCE_MISMATCH"],
      ["duplicate support key", notepadManifest({ entries: [entryFor("notepad", { proof: { verified: true, observedAt: 1, evidenceRevision: NOTEPAD_REVISION } }), entryFor("notepad", { proof: { verified: true, observedAt: 2, evidenceRevision: NOTEPAD_REVISION } })] }), "ROUTE_QUALIFICATION_ENTRY_DUPLICATE"],
    ];
    for (const [name, manifest, code] of cases) {
      await writeFixedManifest(root, manifest);
      const loaded = loadRouteQualificationLedger(root);
      assert.equal(loaded.ledger.entries().length, 0, `${name} must yield an empty ledger`);
      assert.equal(loaded.diagnostics.status, "malformed", name);
      assert.equal(loaded.diagnostics.reason, code, name);
    }

    const manifest = notepadManifest();
    const pointer = validateRouteQualificationManifest(manifest);
    assert.equal(pointer.ok, true);
    await writeFixedManifest(root, manifest);
    const loaded = loadRouteQualificationLedger(root);
    assert.equal(loaded.diagnostics.status, "loaded");
    assert.equal(loaded.diagnostics.reason, "ROUTE_QUALIFICATION_LOADED");
    assert.equal(loaded.diagnostics.entryCount, LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS.length);
    assert.equal(loaded.diagnostics.evidenceRevision, NOTEPAD_REVISION);
    assert.equal(loaded.ledger.entries().length, LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS.length);
    assert.deepEqual(loaded.manifest?.entries.map((entry) => ({ operation: entry.operation, semantics: entry.semantics })), LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS.map((pair) => ({ ...pair })));
    for (const entry of loaded.manifest?.entries ?? []) {
      assert.equal(entry.method, "local-uia");
      assert.equal(entry.hostBuild, DIGEST);
      assert.equal(entry.workerBuild, DIGEST);
      assert.equal(entry.os, "win32-x64");
      assert.equal(entry.app, "notepad");
      assert.equal(entry.controlClass, "window-root");
      assert.equal(entry.controlVersion, String(LOCAL_SEMANTIC_PROTOCOL_VERSION));
      assert.equal(entry.exclusionMethod, "per-window-enablewindow");
      assert.equal(entry.state, "qualified");
      assert.deepEqual(entry.proof, { verified: true, observedAt: 1_700_000_000_000, evidenceRevision: NOTEPAD_REVISION });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("qualification install is atomic, validates before writing and refuses replayed or older manifests", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-route-install-"));
  const agentDir = path.join(root, "agent");
  const source = (name: string) => path.join(root, name);
  try {
    const invalidSource = source("invalid.json");
    await writeFile(invalidSource, JSON.stringify(notepadManifest({ entries: [entryFor("notepad")] })));
    const invalid = installRouteQualificationManifest({ agentDir, sourcePath: invalidSource });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.equal(invalid.code, "ROUTE_QUALIFICATION_EVIDENCE_MISMATCH");
    assert.equal(existsSync(routeQualificationPath(agentDir)), false, "invalid source never creates the fixed manifest");

    const missingSource = installRouteQualificationManifest({ agentDir, sourcePath: source("absent.json") });
    assert.equal(missingSource.ok, false);
    if (!missingSource.ok) assert.equal(missingSource.code, "ROUTE_QUALIFICATION_SOURCE_MISSING");

    const firstSource = source("first.json");
    await writeFile(firstSource, JSON.stringify(notepadManifest({ observedAt: 1_700_000_000_000, evidenceRevision: "rev-1" })));
    const first = installRouteQualificationManifest({ agentDir, sourcePath: firstSource });
    assert.equal(first.ok, true, first.ok ? "" : first.code);
    const fixedPath = routeQualificationPath(agentDir);
    const installedBytes = await readFile(fixedPath, "utf8");
    assert.equal(loadRouteQualificationLedger(agentDir).diagnostics.status, "loaded");
    assert.deepEqual((await readdir(path.dirname(fixedPath))).filter((name) => name.startsWith(".route-qualification")), [], "no temporary file remains after atomic rename");

    const replay = installRouteQualificationManifest({ agentDir, sourcePath: firstSource });
    assert.equal(replay.ok, false);
    if (!replay.ok) assert.equal(replay.code, "ROUTE_QUALIFICATION_REPLAY_REFUSED");
    assert.equal(await readFile(fixedPath, "utf8"), installedBytes, "replay leaves the installed manifest untouched");

    const olderSource = source("older.json");
    await writeFile(olderSource, JSON.stringify(notepadManifest({ observedAt: 1_699_999_999_999, evidenceRevision: "rev-old" })));
    const older = installRouteQualificationManifest({ agentDir, sourcePath: olderSource });
    assert.equal(older.ok, false);
    if (!older.ok) assert.equal(older.code, "ROUTE_QUALIFICATION_REPLAY_REFUSED");
    assert.equal(await readFile(fixedPath, "utf8"), installedBytes, "older evidence leaves the installed manifest untouched");

    const invalidAfter = source("invalid-after.json");
    await writeFile(invalidAfter, JSON.stringify({ ...notepadManifest({ observedAt: 1_800_000_000_000, evidenceRevision: "rev-bad" }), unknown: 1 }));
    const rejected = installRouteQualificationManifest({ agentDir, sourcePath: invalidAfter });
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.equal(rejected.code, "ROUTE_QUALIFICATION_MANIFEST_UNKNOWN_FIELD");
    assert.equal(await readFile(fixedPath, "utf8"), installedBytes, "failed candidate leaves the installed manifest untouched");

    const newerSource = source("newer.json");
    const newerManifest = notepadManifest({ observedAt: 1_800_000_000_000, evidenceRevision: "rev-2" });
    await writeFile(newerSource, JSON.stringify(newerManifest));
    const newer = installRouteQualificationManifest({ agentDir, sourcePath: newerSource });
    assert.equal(newer.ok, true, newer.ok ? "" : newer.code);
    const reloaded = loadRouteQualificationLedger(agentDir);
    assert.equal(reloaded.diagnostics.evidenceRevision, "rev-2");
    assert.equal(reloaded.diagnostics.entryCount, LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS.length);
    assert.equal(readRouteQualificationManifestSource(newerSource).ok, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("human-only route qualify command parses, requires confirmation and installs the validated manifest", async () => {
  assert.deepEqual(parseAppPilotCommand("route qualify C:/tmp/manifest.json"), { kind: "route-qualify", path: "C:/tmp/manifest.json" });
  assert.deepEqual(parseAppPilotCommand("route qualify"), { kind: "route-qualify", path: "" });
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-route-command-"));
  const settingsPaths = { global: path.join(root, "agent", "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  await mkdir(path.dirname(settingsPaths.global), { recursive: true });
  await mkdir(path.dirname(settingsPaths.project), { recursive: true });
  await writeFile(settingsPaths.global, JSON.stringify({ workflow: { appPilot: { version: 4, enabled: true, mode: "beta", approval: "session", beta: { sessionMinutes: 15, sessionActions: 40 } } } }));
  await writeFile(settingsPaths.project, JSON.stringify({}));
  const helperPath = path.join(root, "helper.exe");
  await writeFile(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const sourcePath = path.join(root, "trial-manifest.json");
  await writeFile(sourcePath, JSON.stringify(notepadManifest()));
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  let confirmResult = false;
  let confirmCalls = 0;
  const ctx: any = {
    hasUI: true, cwd: "C:/project",
    model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] },
    modelRegistry: { getApiKeyForProvider: async () => "test-auth" },
    sessionManager: { getSessionId: () => "session-row5", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { notices: [] as string[], async confirm() { return confirmResult; }, notify(message: string) { this.notices.push(message); } },
  };
  const extension = createAppPilotExtensionForTest({
    settingsPaths, helperPath, executableDigest: DIGEST, nativeAssetManifestDigest: DIGEST,
    spawnProcess: (() => { throw new Error("fixture helper must not spawn"); }) as never,
    humanUI: { hasUI: true, async confirm() { confirmCalls += 1; return confirmResult; } },
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on() {}, appendEntry() {} } as never);
  try {
    assert.equal(Object.keys(tools).some((name) => /route|qualif/iu.test(name)), false, "no model tool exposes qualification install");
    const handler = commands["app-pilot"].handler;
    await handler("route qualify", ctx);
    assert.match(ctx.ui.notices.at(-1), /Usage:/u);
    assert.equal(confirmCalls, 0, "missing path refuses before any confirmation");
    const malformedSource = path.join(root, "malformed.json");
    await writeFile(malformedSource, "{not-json");
    await handler(`route qualify ${malformedSource}`, ctx);
    assert.match(ctx.ui.notices.at(-1), /ROUTE_QUALIFICATION_JSON_INVALID/u);
    assert.equal(confirmCalls, 0, "malformed manifest refuses before any confirmation");
    const unknownFieldSource = path.join(root, "unknown-field.json");
    await writeFile(unknownFieldSource, JSON.stringify({ ...notepadManifest(), modelOverride: true }));
    await handler(`route qualify ${unknownFieldSource}`, ctx);
    assert.match(ctx.ui.notices.at(-1), /ROUTE_QUALIFICATION_MANIFEST_UNKNOWN_FIELD/u);
    assert.equal(confirmCalls, 0, "unknown manifest field refuses before any confirmation");
    const wrongRevisionSource = path.join(root, "wrong-revision.json");
    await writeFile(wrongRevisionSource, JSON.stringify(notepadManifest({ entries: [entryFor("notepad", { proof: { verified: true, observedAt: 1, evidenceRevision: "other-revision" } })] })));
    await handler(`route qualify ${wrongRevisionSource}`, ctx);
    assert.match(ctx.ui.notices.at(-1), /ROUTE_QUALIFICATION_EVIDENCE_MISMATCH/u);
    assert.equal(confirmCalls, 0, "wrong evidence revision refuses before any confirmation");
    const wrongVersionSource = path.join(root, "wrong-version.json");
    await writeFile(wrongVersionSource, JSON.stringify({ ...notepadManifest(), version: 2 }));
    await handler(`route qualify ${wrongVersionSource}`, ctx);
    assert.match(ctx.ui.notices.at(-1), /ROUTE_QUALIFICATION_VERSION_UNSUPPORTED/u);
    assert.equal(confirmCalls, 0, "unsupported manifest version refuses before any confirmation");
    assert.equal(existsSync(routeQualificationPath(path.dirname(settingsPaths.global))), false, "invalid candidates never install a manifest");
    await handler(`route qualify ${sourcePath}`, ctx);
    assert.equal(confirmCalls, 1);
    assert.equal(existsSync(routeQualificationPath(path.dirname(settingsPaths.global))), false, "declining confirmation installs nothing");
    assert.match(ctx.ui.notices.at(-1), /cancelled/u);

    confirmResult = true;
    await handler(`route qualify ${sourcePath}`, ctx);
    assert.equal(confirmCalls, 2);
    const installedPath = routeQualificationPath(path.dirname(settingsPaths.global));
    assert.equal(existsSync(installedPath), true);
    assert.equal(loadRouteQualificationLedger(path.dirname(settingsPaths.global)).diagnostics.status, "loaded");
    assert.match(ctx.ui.notices.at(-1), /installed/u);

    await handler("diagnostics last", ctx);
    const exported = JSON.parse(ctx.ui.notices.at(-1));
    assert.equal(exported.routeQualification, undefined, "the default local path does not read qualification manifests");
    assert.equal(exported.localRouteSupport.status, "available", "local routes derive from verified native assets");
    assert.equal(JSON.stringify(exported).includes(root), false, "diagnostics remain path-free");

    // Replaying the same recorded trial is refused with the previous manifest intact.
    await handler(`route qualify ${sourcePath}`, ctx);
    assert.match(ctx.ui.notices.at(-1), /ROUTE_QUALIFICATION_REPLAY_REFUSED/u);
    assert.equal((await readFile(installedPath, "utf8")).includes(NOTEPAD_REVISION), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("full recorded Notepad entry set allows inspect-reserve-set-empty-text-compare-verify-release with fixed window-root", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-route-flow-"));
  try {
    await writeFixedManifest(root, notepadManifest());
    const loaded = loadRouteQualificationLedger(root);
    assert.equal(loaded.diagnostics.status, "loaded");
    const expectedFlowPairs = LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS.map((pair) => ({ ...pair }));
    assert.deepEqual(
      loaded.manifest?.entries.map((entry) => ({ operation: entry.operation, semantics: entry.semantics })),
      expectedFlowPairs,
      "the test manifest carries the complete qualified-flow key set",
    );
    const flowKeys = (loaded.manifest?.entries ?? []).map((entry) => supportKeyOf(entry));
    assert.equal(flowKeys.every((key) => typeof key === "string"), true);
    assert.equal(new Set(flowKeys).size, expectedFlowPairs.length, "each qualified-flow pair has a distinct exact support key");
    for (const entry of loaded.manifest?.entries ?? []) {
      assert.equal(entry.controlClass, "window-root");
      assert.equal(entry.controlVersion, String(LOCAL_SEMANTIC_PROTOCOL_VERSION));
      assert.equal(entry.hostBuild, DIGEST);
      assert.equal(entry.workerBuild, DIGEST);
      assert.equal(entry.exclusionMethod, "per-window-enablewindow");
    }
    const authority = createProductionRouteAuthority({
      generation: "gen-flow",
      manifestDigest: DIGEST,
      os: "win32-x64",
      ledger: loaded.ledger,
      reservationDriver: DRIVER,
      appId: "notepad",
      target: { appId: "notepad", processId: 42, processStartTime: "1234", windowHandle: "10" },
      liveAuthority: true,
      environmentId: "env-flow",
    });
    const routeCalls: string[] = [];
    const baselineDecide = authority.decide.bind(authority);
    authority.decide = (input: Need) => { routeCalls.push(`${input.operation}/${input.semantics}`); return baselineDecide(input); };
    const target: LocalSemanticTarget = { app: "notepad", processId: 42, processStartUtcTicks: "1234", windowHandle: "10" };
    const documentRef = "d".repeat(64);
    const controlRef = "e".repeat(64);
    let value = "";
    const calls: string[] = [];
    const observation = (): LocalSemanticObservation => {
      const digest = createHash("sha256").update(value).digest("hex");
      return { targetIdentity: targetIdentityOf(target), documentRef, controlRef, controlType: "ControlType.Edit", unique: true, writable: true, empty: value.length === 0, password: false, modal: false, valueLength: [...value].length, valueDigest: digest, ancestryDigest: "f".repeat(64), observedAtMonoMs: Date.now(), expiresAtMonoMs: Date.now() + 60_000 };
    };
    const port: LocalUiaExecutionPort = {
      hello: async () => ({ method: "local-uia", version: 1, capabilities: {}, zeroGrant: true as const }),
      status: async () => ({ grants: 0 as const, method: "local-uia", supportedOperations: [] as readonly string[] }),
      inspect: async () => { calls.push("inspect"); return observation(); },
      reserve: async (input) => { calls.push("reserve"); return { ack: { leaseId: input.leaseId ?? "", leaseGeneration: input.leaseGeneration ?? 0, targetIdentity: targetIdentityOf(target), documentRef, controlRef, expiresAtMonoMs: Date.now() + 10_000, surfaces: ["window", "editor"], previousState: "enabled" } }; },
      actSetEmptyText: async (input) => { calls.push("act-set-empty-text"); value = input.text; return { dispatched: true, verified: true, valueDigest: createHash("sha256").update(value).digest("hex"), length: [...value].length, postcondition: "verified" as const }; },
      compare: async (input) => { calls.push("compare"); return { matches: value === input.compareValue, empty: value.length === 0, valueDigest: createHash("sha256").update(value).digest("hex"), length: [...value].length, documentRef, controlRef }; },
      verify: async (input) => { calls.push("verify"); return { verified: value === input.expectedValue, matches: value === input.expectedValue, empty: value.length === 0, valueDigest: createHash("sha256").update(value).digest("hex"), length: [...value].length }; },
      cancel: async () => { calls.push("cancel"); return { cancelled: true }; },
      release: async () => { calls.push("release"); return { released: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
      close: async () => { calls.push("close"); },
    };
    const backend = new LocalUiaBackend({ port, route: authority, session: "s-flow", environment: "env-flow" });
    assert.equal(backend.capabilities().keyboardFidelity, false, "literal set-empty-text is never claimed as physical typing");
    const inspected = await backend.inspect(target, documentRef, controlRef);
    assert.equal(inspected.ok, true, inspected.ok ? "" : inspected.code);
    if (inspected.ok) assert.equal(inspected.value.controlType, "ControlType.Edit");
    const grant: any = { taskId: "t", attemptId: "a", generation: "gen-flow", routeRef: "r-flow", method: "local-uia", evidenceRevision: NOTEPAD_REVISION, environmentId: "env-flow", targetRef: targetIdentityOf(target), documentRef, controlRef };
    const reservationTarget: any = { targetRef: targetIdentityOf(target), environmentId: "env-flow", documentRef, controlRef, surfaces: ["window", "editor"] };
    const reserved = await backend.reserve(grant, reservationTarget, target, documentRef, controlRef, "AP-TOKEN-7Q3");
    assert.equal(reserved.ok, true, reserved.ok ? "" : reserved.code);
    const acted = await backend.setEmptyText({ target, documentRef, controlRef, text: "AP-TOKEN-7Q3", expectedValue: "" });
    assert.equal(acted.ok, true, acted.ok ? "" : acted.code);
    const compared = await backend.compare(target, documentRef, controlRef, "AP-TOKEN-7Q3");
    assert.equal(compared.ok, true);
    const verified = await backend.verify(target, documentRef, controlRef, "AP-TOKEN-7Q3");
    assert.equal(verified.ok, true);
    for (const call of ["inspect", "reserve", "act-set-empty-text", "compare", "verify"]) assert.ok(calls.includes(call), `missing flow call ${call}`);
    for (const pair of ["inspect/inspect", "reserve/lifecycle", "act-set-empty-text/set-empty-text", "compare/inspect", "verify/inspect"]) {
      assert.ok(routeCalls.includes(pair), `missing qualified route decision ${pair}`);
    }
    assert.equal(calls.includes("release"), false);
    assert.equal(authority.facts().controlClass, "window-root");
    assert.equal(JSON.stringify(authority.facts()).includes("ControlType.Edit"), false, "observed controlType stays an observation fact, not a support key");
    // release/cancel perform no route check: even a revoked authority releases the existing lease.
    authority.invalidate();
    assert.equal(authority.decide({ place: "existing-local", operation: "verify", semantics: "inspect", targetRef: targetIdentityOf(target), environmentId: "env-flow", generation: "gen-flow" }).allowed, false);
    const routeCallsBeforeRelease = routeCalls.length;
    const released = await backend.release();
    assert.equal(released.ok, true, released.ok ? "" : released.code);
    assert.equal(routeCalls.length, routeCallsBeforeRelease, "release performs no route decision");
    assert.ok(calls.includes("release"));

    const freshAuthority = createProductionRouteAuthority({
      generation: "gen-flow-cancel", manifestDigest: DIGEST, os: "win32-x64", ledger: loaded.ledger, reservationDriver: DRIVER,
      appId: "notepad", target: { appId: "notepad", processId: 42, processStartTime: "1234", windowHandle: "10" }, liveAuthority: true, environmentId: "env-flow",
    });
    const cancelRouteCalls: string[] = [];
    const baselineCancelDecide = freshAuthority.decide.bind(freshAuthority);
    freshAuthority.decide = (input: Need) => { cancelRouteCalls.push(`${input.operation}/${input.semantics}`); return baselineCancelDecide(input); };
    value = "";
    const cancelPort: LocalUiaExecutionPort = { ...port, cancel: async () => { calls.push("cancel"); return { cancelled: true }; } };
    const cancelBackend = new LocalUiaBackend({ port: cancelPort, route: freshAuthority, session: "s-flow-cancel", environment: "env-flow" });
    const cancelReserved = await cancelBackend.reserve({ ...grant, generation: "gen-flow-cancel" }, reservationTarget, target, documentRef, controlRef, "AP-TOKEN-7Q3");
    assert.equal(cancelReserved.ok, true);
    const cancelRouteCallsBeforeCancel = cancelRouteCalls.length;
    freshAuthority.invalidate();
    const cancelled = await cancelBackend.cancel();
    assert.equal(cancelled.ok, true);
    assert.equal(cancelRouteCalls.length, cancelRouteCallsBeforeCancel, "cancel performs no route decision");
    assert.ok(calls.includes("cancel"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("setText maps to set-empty-text while physical type and chord stay keystrokes", () => {
  assert.equal(semanticsForInputAction("setText"), "set-empty-text");
  assert.equal(semanticsForInputAction("type"), "keystrokes");
  assert.equal(semanticsForInputAction("chord"), "keystrokes");
});
