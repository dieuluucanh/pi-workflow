import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { APP_PILOT_CONFIG_VERSION, APP_PILOT_DEFAULTS, appPilotSettingsPaths, readAppPilotConfig, resolveAppPilotConfig } from "../config.ts";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("AppPilot config defaults are finite, disabled, and carry provenance", () => {
  const result = resolveAppPilotConfig(undefined);
  assert.equal(result.ok, true);
  if (result.ok) { assert.deepEqual(result.config.value, APP_PILOT_DEFAULTS); assert.equal(result.config.value.enabled, false); assert.equal(result.config.provenance.maxActionsPerSession, "default"); }
});

test("AppPilot explicit settings validate version, type, bounds and unknown fields", () => {
  assert.equal(resolveAppPilotConfig({ version: 3 }).ok, false);
  assert.equal(APP_PILOT_CONFIG_VERSION, 2);
  assert.equal(resolveAppPilotConfig({ enabled: "yes" }).ok, false);
  assert.equal(resolveAppPilotConfig({ evidenceMaxMiB: Number.MAX_SAFE_INTEGER }).ok, false);
  assert.equal(resolveAppPilotConfig({ extra: true }).ok, false);
  const valid = resolveAppPilotConfig({ enabled: true, maxActionsPerSession: 20 });
  assert.equal(valid.ok && valid.config.provenance.enabled, "settings");
  assert.equal(valid.ok && valid.config.value.maxActionsPerSession, 20);
});

test("persisted settings reader applies project precedence, provenance, and fails closed without writing", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-config-"));
  try {
    const paths = appPilotSettingsPaths(path.join(root, "project"), path.join(root, "agent"));
    await Promise.all([mkdir(path.dirname(paths.global), { recursive: true }), mkdir(path.dirname(paths.project), { recursive: true })]);
    await writeFile(paths.global, JSON.stringify({ workflow: { appPilot: { enabled: true, evidenceRetentionDays: 6 } } }));
    await writeFile(paths.project, JSON.stringify({ workflow: { appPilot: { enabled: false, evidenceMaxMiB: 10 } } }));
    const before = await Promise.all([readFile(paths.global, "utf8"), readFile(paths.project, "utf8")]);
    const result = readAppPilotConfig(paths);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.config.value.enabled, false);
      assert.equal(result.config.provenance.enabled, "project");
      assert.equal(result.config.value.evidenceRetentionDays, 6);
      assert.equal(result.config.provenance.evidenceRetentionDays, "global");
      assert.equal(result.config.provenance.maxActionsPerSession, "default");
    }
    assert.deepEqual(await Promise.all([readFile(paths.global, "utf8"), readFile(paths.project, "utf8")]), before);
    await writeFile(paths.project, JSON.stringify({ workflow: { appPilot: { enabled: "yes" } } }));
    assert.equal(readAppPilotConfig(paths).ok, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

const SHA = (text: string): string => createHash("sha256").update(text).digest("hex");

function catalogRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    revision: 2,
    entries: [{
      id: "ledger-app",
      revision: 2,
      descriptor: { appId: "ledger-app", kind: "registered-app", executable: "C:\\ApprovedApps\\Ledger\\ledger.exe", args: ["--profile", "approved"] },
      executable: "C:\\ApprovedApps\\Ledger\\ledger.exe",
      fileDigest: SHA("ledger-bytes"),
      signature: { mode: "authenticode", publisher: "CN=Approved Publisher", signer: "0123456789ABCDEF" },
      ...overrides,
    }],
  };
}

test("schema 2 carries the launch catalog; schema 1 migrates with an empty catalog", () => {
  const legacy = resolveAppPilotConfig({ version: 1, enabled: true });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.ok && legacy.config.value.launchCatalog?.revision, 0);
  assert.equal(legacy.ok && legacy.config.provenance.launchCatalog, "default");
  assert.equal(resolveAppPilotConfig({ version: 1, launchCatalog: catalogRaw() }).ok, false);
  const current = resolveAppPilotConfig({ version: 2, launchCatalog: catalogRaw() });
  assert.equal(current.ok, true);
  assert.equal(current.ok && current.config.value.launchCatalog?.revision, 2);
  assert.equal(current.ok && current.config.value.launchCatalog?.entries[0].id, "ledger-app");
  assert.equal(current.ok && current.config.provenance.launchCatalog, "settings");
});

test("source-aware resolution refuses a catalog outside the global settings file", () => {
  for (const source of ["project-settings", "model", "tool", "overlay"] as const) {
    const result = resolveAppPilotConfig({ version: 2, launchCatalog: catalogRaw() }, { source });
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.error, /global human\/admin/u);
  }
  assert.equal(resolveAppPilotConfig({ version: 2, launchCatalog: catalogRaw() }, { source: "global-settings" }).ok, true);
  const malformedEntry = { ...(catalogRaw() as { entries: Record<string, unknown>[] }).entries[0], fileDigest: "bad" };
  const malformed = resolveAppPilotConfig({ version: 2, launchCatalog: { version: 1, revision: 2, entries: [malformedEntry] } });
  assert.equal(malformed.ok, false);
});

test("persisted reader reads the launch catalog only from global settings and refuses a project copy", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-config-catalog-"));
  try {
    const paths = appPilotSettingsPaths(path.join(root, "project"), path.join(root, "agent"));
    await Promise.all([mkdir(path.dirname(paths.global), { recursive: true }), mkdir(path.dirname(paths.project), { recursive: true })]);
    await writeFile(paths.global, JSON.stringify({ workflow: { appPilot: { enabled: true, launchCatalog: catalogRaw() } } }));
    const global = readAppPilotConfig(paths);
    assert.equal(global.ok, true);
    assert.equal(global.ok && global.config.value.launchCatalog?.revision, 2);
    assert.equal(global.ok && global.config.provenance.launchCatalog, "global");
    const before = await Promise.all([readFile(paths.global, "utf8"), readFile(paths.project, "utf8").catch(() => "")]);

    await writeFile(paths.project, JSON.stringify({ workflow: { appPilot: { launchCatalog: catalogRaw({ revision: 3 }) } } }));
    const project = readAppPilotConfig(paths);
    assert.equal(project.ok, false);
    assert.match(project.ok ? "" : project.error, /project settings may not contain/u);
    assert.deepEqual(await Promise.all([readFile(paths.global, "utf8"), readFile(paths.project, "utf8")]), [before[0], await readFile(paths.project, "utf8")]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
