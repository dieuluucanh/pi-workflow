/**
 * Row 11 — launch catalog validation, global-only source rules and the exact
 * descriptor/path/digest/signer binding. Hermetic: no process, no native effect
 * and no real ACL is touched here.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  EMPTY_APP_PILOT_LAUNCH_CATALOG,
  createHumanLaunchCatalogEditor,
  launchApprovalBinding,
  launchCatalogDigest,
  launchDescriptorDigest,
  resolveAppPilotLaunchCatalog,
  resolveAppPilotLaunchCatalogUpdate,
  resolveLaunchCatalogEntry,
  resolveLaunchEntryForRequest,
  sameLaunchApprovalBinding,
  verifyLaunchCatalogBinding,
  type AppPilotLaunchCatalog,
  type AppPilotLaunchCatalogEntry,
} from "../launch-catalog.ts";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const EXE = "C:\\ApprovedApps\\Ledger\\ledger.exe";
const PUBLISHER = "CN=Approved Publisher, O=Example Corp";
const SIGNER = "0123456789ABCDEF";

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "ledger-app",
    revision: 1,
    descriptor: { appId: "ledger-app", kind: "registered-app", executable: EXE, args: ["--profile", "approved"] },
    executable: EXE,
    fileDigest: sha("ledger-app-bytes"),
    signature: { mode: "authenticode", publisher: PUBLISHER, signer: SIGNER },
    ...overrides,
  };
}

function rawCatalog(entries: readonly unknown[] = [entry()], revision = 1): Record<string, unknown> {
  return { version: 1, revision, entries };
}

function catalogValue(raw: unknown = rawCatalog()): AppPilotLaunchCatalog {
  const result = resolveAppPilotLaunchCatalog(raw);
  assert.equal(result.ok, true, result.ok ? "" : `${result.code}: ${result.error}`);
  return (result as { ok: true; value: AppPilotLaunchCatalog }).value;
}

function catalogEntry(): { catalog: AppPilotLaunchCatalog; entry: AppPilotLaunchCatalogEntry } {
  const catalog = catalogValue();
  const found = resolveLaunchCatalogEntry(catalog, "ledger-app");
  assert.equal(found.ok, true);
  return { catalog, entry: (found as { value: AppPilotLaunchCatalogEntry }).value };
}

function observed(overrides: Record<string, unknown> = {}): Parameters<typeof verifyLaunchCatalogBinding>[1] {
  return {
    descriptor: entry().descriptor as never,
    executable: EXE,
    fileDigest: sha("ledger-app-bytes"),
    authenticode: { valid: true, publisher: PUBLISHER, signer: SIGNER },
    elevated: false,
    sessionId: "session-1",
    ...overrides,
  } as never;
}

test("missing catalog resolves to the frozen empty default, never an enablement", () => {
  assert.equal(resolveAppPilotLaunchCatalog(undefined).ok, true);
  const empty = catalogValue(null);
  assert.equal(empty.revision, 0);
  assert.equal(empty.entries.length, 0);
  assert.deepEqual(empty, EMPTY_APP_PILOT_LAUNCH_CATALOG);
  assert.equal(empty.digest, launchCatalogDigest([]));
  assert.equal(Object.isFrozen(empty), true);
  assert.equal(Object.isFrozen(empty.entries), true);
});

test("a valid authenticode entry resolves with a stable digest and frozen fixed arguments", () => {
  const { catalog, entry: app } = catalogEntry();
  assert.equal(catalog.revision, 1);
  assert.equal(catalog.version, 2);
  assert.equal(catalog.entries.length, 1);
  assert.equal(app.identityKind, "win32");
  assert.deepEqual(app.descriptor.args, ["--profile", "approved"]);
  assert.equal(app.signature.mode, "authenticode");
  assert.equal(catalog.digest, launchCatalogDigest(catalog.entries));
  assert.equal(app.executable, EXE);
  assert.equal(Object.isFrozen(app), true);
  assert.equal(Object.isFrozen(app.descriptor.args), true);
});

test("malformed catalogs refuse with distinct bounded codes", () => {
  const cases: readonly [unknown, string][] = [
    [{ version: 3, revision: 1, entries: [] }, "LAUNCH_CATALOG_VERSION_UNSUPPORTED"],
    [{ version: 1, revision: 1, entries: [], extra: true }, "LAUNCH_CATALOG_MALFORMED"],
    [{ version: 1, revision: 0, entries: [entry()] }, "LAUNCH_CATALOG_MALFORMED"],
    [rawCatalog([entry({ id: "BAD ID" })]), "LAUNCH_CATALOG_MALFORMED"],
    [rawCatalog([entry({ executable: "ledger.exe" })]), "LAUNCH_CATALOG_PATH_NOT_CANONICAL"],
    [rawCatalog([entry({ executable: "C:\\ApprovedApps\\..\\ledger.exe" })]), "LAUNCH_CATALOG_PATH_NOT_CANONICAL"],
    [rawCatalog([entry({ fileDigest: "ABC" })]), "LAUNCH_CATALOG_DIGEST_MALFORMED"],
    [rawCatalog([entry({ signature: { mode: "authenticode", publisher: "", signer: SIGNER } })]), "LAUNCH_CATALOG_PUBLISHER_REQUIRED"],
    [rawCatalog([entry({ signature: { mode: "authenticode", publisher: "digest-only", signer: SIGNER } })]), "LAUNCH_CATALOG_PUBLISHER_REQUIRED"],
    [rawCatalog([entry({ signature: { mode: "digest-only-fixture", publisher: PUBLISHER } })]), "LAUNCH_CATALOG_MALFORMED"],
    [rawCatalog([entry(), entry()]), "LAUNCH_CATALOG_ENTRY_DUPLICATE"],
    [rawCatalog([entry({ executable: "C:\\Program Files\\Pi\\pi.exe", descriptor: { appId: "pi", kind: "registered-app", executable: "C:\\Program Files\\Pi\\pi.exe", args: [] } })]), "LAUNCH_CATALOG_SUPERVISOR_TARGET"],
    [rawCatalog([entry({ descriptor: { appId: "ledger-app", kind: "shell", args: [] } })]), "LAUNCH_CATALOG_MALFORMED"],
    [rawCatalog([entry({ descriptor: { appId: "ledger-app", kind: "registered-app", args: ["x".repeat(257)] } })]), "LAUNCH_CATALOG_MALFORMED"],
  ];
  for (const [raw, code] of cases) {
    const result = resolveAppPilotLaunchCatalog(raw);
    assert.equal(result.ok, false, `expected refusal for ${JSON.stringify(raw)}`);
    assert.equal(result.ok === false ? result.code : "ok", code);
  }
});

test("the model-facing request is an opaque id only; paths and arguments are refused", () => {
  const { catalog } = catalogEntry();
  assert.equal(resolveLaunchCatalogEntry(catalog, "ledger-app").ok, true);
  for (const attempt of ["C:\\ApprovedApps\\Ledger\\ledger.exe", "ledger app", "--profile", "", 42, null, { id: "ledger-app" }]) {
    const result = resolveLaunchCatalogEntry(catalog, attempt);
    assert.equal(result.ok, false);
    assert.equal(result.ok === false ? result.code : "ok", "LAUNCH_ENTRY_UNKNOWN");
  }
});

test("launch entry resolution never masks a variant behind a stale first entry", () => {
  const classic = entry({ id: "notepad-win32", descriptor: { appId: "notepad", kind: "registered-app", executable: EXE, args: [] } });
  const packaged = entry({ id: "notepad-store", descriptor: { appId: "notepad", kind: "registered-app", executable: EXE, args: [] } });
  const catalog = catalogValue(rawCatalog([classic, packaged], 2));
  const exact = resolveLaunchEntryForRequest(catalog, "notepad-win32");
  assert.equal(exact.ok, true);
  assert.equal(exact.ok && exact.value.id, "notepad-win32");
  const ambiguous = resolveLaunchEntryForRequest(catalog, "notepad");
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) {
    assert.equal(ambiguous.code, "LAUNCH_ENTRY_AMBIGUOUS");
    assert.equal(ambiguous.next, "/app-pilot apps repair notepad");
  }
  const lone = catalogValue(rawCatalog([classic]));
  const loneByApp = resolveLaunchEntryForRequest(lone, "notepad");
  assert.equal(loneByApp.ok, true);
  assert.equal(loneByApp.ok && loneByApp.value.id, "notepad-win32");
  const unknown = resolveLaunchEntryForRequest(catalog, "missing");
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.code, "LAUNCH_ENTRY_UNKNOWN");
});

test("source-aware edits deny project/model/tool/overlay and require the human/admin token", () => {
  const current = catalogValue();
  const next = rawCatalog([entry({ revision: 2 })], 2);
  const human = createHumanLaunchCatalogEditor();
  for (const source of ["project-settings", "model", "tool", "overlay"] as const) {
    const result = resolveAppPilotLaunchCatalogUpdate({ source, authority: human, current, next });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false ? result.code : "ok", "LAUNCH_CATALOG_SOURCE_DENIED");
  }
  const noAuthority = resolveAppPilotLaunchCatalogUpdate({ source: "global-settings", current, next });
  assert.equal(noAuthority.ok === false ? noAuthority.code : "ok", "LAUNCH_CATALOG_HUMAN_EDIT_REQUIRED");
  const forged = resolveAppPilotLaunchCatalogUpdate({ source: "global-settings", authority: Object.freeze({ kind: "human-admin-edit" }), current, next });
  assert.equal(forged.ok === false ? forged.code : "ok", "LAUNCH_CATALOG_HUMAN_EDIT_REQUIRED");
  const notAdvanced = resolveAppPilotLaunchCatalogUpdate({ source: "global-settings", authority: human, current, next: rawCatalog([entry()], 1) });
  assert.equal(notAdvanced.ok === false ? notAdvanced.code : "ok", "LAUNCH_CATALOG_REVISION_NOT_ADVANCED");
  const accepted = resolveAppPilotLaunchCatalogUpdate({ source: "global-settings", authority: human, current, next });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.ok && accepted.value.revision, 2);
});

test("binding accepts only the exact descriptor, path, digest and Authenticode identity", () => {
  const { entry: app } = catalogEntry();
  assert.equal(verifyLaunchCatalogBinding(app, observed()).ok, true);
  // Windows path comparison is case-insensitive but never a different file.
  assert.equal(verifyLaunchCatalogBinding(app, observed({ executable: EXE.toUpperCase() })).ok, true);
  const descriptorDigest = launchDescriptorDigest(app.descriptor);
  const changed = { ...app.descriptor, args: ["--profile", "different"] };
  const cases: readonly [Parameters<typeof verifyLaunchCatalogBinding>[1], string][] = [
    [observed({ descriptor: changed }), "LAUNCH_DESCRIPTOR_MISMATCH"],
    [observed({ executable: "C:\\Other\\ledger.exe" }), "LAUNCH_TARGET_SUBSTITUTED"],
    [observed({ fileDigest: sha("other-bytes") }), "LAUNCH_DIGEST_MISMATCH"],
    [observed({ authenticode: null }), "LAUNCH_PUBLISHER_UNVERIFIED"],
    [observed({ authenticode: { valid: false, publisher: PUBLISHER, signer: SIGNER } }), "LAUNCH_SIGNATURE_INVALID"],
    [observed({ authenticode: { valid: true, publisher: PUBLISHER, signer: "FFFFFFFF" } }), "LAUNCH_SIGNER_MISMATCH"],
    [observed({ elevated: true }), "LAUNCH_ELEVATION_REFUSED"],
    [observed({ singleInstance: true }), "LAUNCH_SINGLE_INSTANCE_HANDOFF_UNPROVABLE"],
  ];
  for (const [value, code] of cases) {
    const result = verifyLaunchCatalogBinding(app, value);
    assert.equal(result.ok, false);
    assert.equal(result.ok === false ? result.code : "ok", code);
  }
  assert.equal(descriptorDigest, launchDescriptorDigest({ ...app.descriptor, args: [...app.descriptor.args] }));
});

test("a digest-only fixture is never a release publisher and needs explicit fixture authorization", () => {
  const fixtureRaw = rawCatalog([entry({ signature: { mode: "digest-only-fixture" } })]);
  const catalog = catalogValue(fixtureRaw);
  const found = resolveLaunchCatalogEntry(catalog, "ledger-app");
  assert.equal(found.ok, true);
  const app = (found as { value: AppPilotLaunchCatalogEntry }).value;
  const digestOnly = observed({ authenticode: null });
  const refused = verifyLaunchCatalogBinding(app, digestOnly);
  assert.equal(refused.ok === false ? refused.code : "ok", "LAUNCH_FIXTURE_NOT_AUTHORIZED");
  assert.equal(verifyLaunchCatalogBinding(app, digestOnly, { allowDigestOnlyFixture: true }).ok, true);
  const claimed = verifyLaunchCatalogBinding(app, observed(), { allowDigestOnlyFixture: true });
  assert.equal(claimed.ok === false ? claimed.code : "ok", "LAUNCH_FIXTURE_PUBLISHER_CLAIM");
});

test("v2 packaged entries round-trip and refuse cross-domain observations", () => {
  const packaged = {
    id: "notepad",
    revision: 1,
    identityKind: "packaged",
    descriptor: { appId: "notepad", kind: "registered-app", packageFamily: "Microsoft.WindowsNotepad_8wekyb3d8bbwe", applicationUserModelId: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App", publisher: PUBLISHER, args: [] },
    packageIdentityDigest: "a".repeat(64),
    signature: { mode: "authenticode", publisher: PUBLISHER, signer: SIGNER },
  };
  const result = resolveAppPilotLaunchCatalog({ version: 2, revision: 1, entries: [packaged] });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const app = resolveLaunchCatalogEntry(result.value, "notepad");
  assert.equal(app.ok, true);
  if (!app.ok) return;
  assert.equal(app.value.identityKind, "packaged");
  assert.equal(app.value.executable, undefined);
  assert.equal(app.value.fileDigest, undefined);
  const observedPackaged = {
    descriptor: app.value.descriptor,
    identityKind: "packaged" as const,
    packageFamily: packaged.descriptor.packageFamily,
    applicationUserModelId: packaged.descriptor.applicationUserModelId,
    packageIdentityDigest: packaged.packageIdentityDigest,
    authenticode: { valid: true, publisher: PUBLISHER, signer: SIGNER },
    elevated: false,
    sessionId: "session-1",
  };
  assert.equal(verifyLaunchCatalogBinding(app.value, observedPackaged).ok, true);
  assert.equal(verifyLaunchCatalogBinding(app.value, observed()).ok, false);
  const classic = catalogEntry().entry;
  assert.equal(verifyLaunchCatalogBinding(classic, observedPackaged as never).ok, false);
  const binding = launchApprovalBinding(app.value, result.value);
  assert.equal(binding.identityKind, "packaged");
  assert.equal(binding.packageIdentityDigest, packaged.packageIdentityDigest);
  assert.equal(binding.executable, undefined);
});

test("approval bindings are exact, bounded and compare every identity field", () => {
  const { catalog, entry: app } = catalogEntry();
  const binding = launchApprovalBinding(app, catalog);
  assert.equal(binding.entryId, "ledger-app");
  assert.equal(binding.catalogRevision, 1);
  assert.equal(binding.catalogDigest, catalog.digest);
  assert.equal(binding.descriptorDigest, launchDescriptorDigest(app.descriptor));
  assert.equal(binding.fileDigest, app.fileDigest);
  assert.equal(binding.publisher, PUBLISHER);
  assert.equal(sameLaunchApprovalBinding(binding, { ...binding }), true);
  assert.equal(sameLaunchApprovalBinding(binding, { ...binding, fileDigest: sha("other") }), false);
  assert.equal(sameLaunchApprovalBinding(binding, { ...binding, signer: "FFFF" }), false);
  assert.equal(sameLaunchApprovalBinding(binding, { ...binding, entryId: "other" }), false);
});

test("an optional displayName is validated, matched by request, and absent entries stay valid", () => {
  const withName = catalogValue(rawCatalog([
    entry({ id: "calculatorapp", displayName: "Calculator", descriptor: { appId: "calculatorapp", kind: "registered-app", executable: EXE, args: [] } }),
  ]));
  const resolved = resolveLaunchEntryForRequest(withName, "calculator");
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.value.id, "calculatorapp");
  const legacy = catalogValue();
  assert.equal(legacy.entries[0]!.displayName, undefined);
  assert.equal(resolveLaunchEntryForRequest(legacy, "ledger-app").ok, true);
  const invalid = resolveAppPilotLaunchCatalog(rawCatalog([entry({ displayName: "Bad\nName" })]));
  assert.equal(invalid.ok, false);
});
