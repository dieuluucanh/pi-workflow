import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { APP_PILOT_CONFIG_VERSION, APP_PILOT_DEFAULTS, appPilotSettingsPaths, readAppPilotConfig, resolveAppPilotConfig } from "../config.ts";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("AppPilot config defaults are finite, default-enabled local, and carry provenance", () => {
  const result = resolveAppPilotConfig(undefined);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.config.value, APP_PILOT_DEFAULTS);
    assert.equal(result.config.value.enabled, true);
    assert.equal(result.config.value.mode, "local");
    assert.equal(result.config.provenance.maxActionsPerSession, "default");
  }
});

test("AppPilot explicit settings validate version, type, bounds and unknown fields", () => {
  assert.equal(resolveAppPilotConfig({ version: 6 }).ok, false);
  assert.equal(APP_PILOT_CONFIG_VERSION, 5);
  assert.equal(resolveAppPilotConfig({ version: 5 }).ok, true);
  assert.equal(resolveAppPilotConfig({ version: 4, enabled: true, mode: "off" }).ok, true, "schema 4 migrates safely");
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

test("schema 4 carries the launch catalog; schema 1/2/3 migrate with an empty catalog", () => {
  const legacy = resolveAppPilotConfig({ version: 1, enabled: true });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.ok && legacy.config.value.launchCatalog?.revision, 0);
  assert.equal(legacy.ok && legacy.config.provenance.launchCatalog, "default");
  assert.equal(resolveAppPilotConfig({ version: 1, launchCatalog: catalogRaw() }).ok, false);
  const current = resolveAppPilotConfig({ version: 4, launchCatalog: catalogRaw() });
  assert.equal(current.ok, true);
  assert.equal(current.ok && current.config.value.launchCatalog?.revision, 2);
  assert.equal(current.ok && current.config.value.launchCatalog?.entries[0].id, "ledger-app");
  assert.equal(current.ok && current.config.provenance.launchCatalog, "settings");
});

test("source-aware resolution refuses a catalog outside the global settings file", () => {
  for (const source of ["project-settings", "model", "tool", "overlay"] as const) {
    const result = resolveAppPilotConfig({ version: 4, launchCatalog: catalogRaw() }, { source });
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.error, /global human\/admin/u);
  }
  assert.equal(resolveAppPilotConfig({ version: 4, launchCatalog: catalogRaw() }, { source: "global-settings" }).ok, true);
  const malformedEntry = { ...(catalogRaw() as { entries: Record<string, unknown>[] }).entries[0], fileDigest: "bad" };
  const malformed = resolveAppPilotConfig({ version: 4, launchCatalog: { version: 1, revision: 2, entries: [malformedEntry] } });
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

test("schema 5 defaults to local production, validates modes, and keeps posture global-only", () => {
  const defaults = resolveAppPilotConfig(undefined);
  assert.equal(defaults.ok && defaults.config.value.mode, "local");
  assert.equal(defaults.ok && defaults.config.value.enabled, true);
  assert.equal(defaults.ok && defaults.config.value.approval, "per-action");
  assert.equal(resolveAppPilotConfig({ mode: "off" }).ok && resolveAppPilotConfig({ mode: "off" }).ok, true);
  assert.equal(resolveAppPilotConfig({ version: 3, mode: "beta" }).ok, false, "legacy 1-3 schema cannot carry posture");
  const beta = resolveAppPilotConfig({ mode: "beta" }, { source: "global-settings" });
  assert.equal(beta.ok, true);
  assert.equal(beta.ok && beta.config.value.mode, "beta");
  assert.equal(beta.ok && beta.config.value.approval, "session", "session is the legacy beta default");
  assert.equal(beta.ok && beta.config.value.beta.sessionMinutes, 15);
  assert.equal(beta.ok && beta.config.value.beta.sessionActions, 40);
  const localSession = resolveAppPilotConfig({ mode: "local", approval: "session" }, { source: "global-settings" });
  assert.equal(localSession.ok, true);
  assert.equal(localSession.ok && localSession.config.value.approval, "session");
  const bounded = resolveAppPilotConfig({ mode: "local", maxActionsPerSession: 10, beta: { sessionMinutes: 5, sessionActions: 10 } }, { source: "global-settings" });
  assert.equal(bounded.ok, true);
  assert.equal(bounded.ok && bounded.config.value.beta.sessionActions, 10);
  for (const source of ["project-settings", "model", "tool", "overlay"] as const) {
    assert.equal(resolveAppPilotConfig({ mode: "local" }, { source }).ok, false);
  }
  assert.equal(resolveAppPilotConfig({ approval: "session" }).ok, true, "schema 5 local mode may opt into session approval");
  assert.equal(resolveAppPilotConfig({ mode: "off", approval: "session" }).ok, false);
  assert.equal(resolveAppPilotConfig({ mode: "local", maxActionsPerSession: 10, beta: { sessionMinutes: 5, sessionActions: 20 } }, { source: "global-settings" }).ok, false);
  assert.equal(resolveAppPilotConfig({ mode: "local", beta: { sessionMinutes: 0, sessionActions: 5 } }, { source: "global-settings" }).ok, false);
});

test("the persisted reader refuses a project posture and reads it only from global settings", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-config-beta-"));
  try {
    const paths = appPilotSettingsPaths(path.join(root, "project"), path.join(root, "agent"));
    await Promise.all([mkdir(path.dirname(paths.global), { recursive: true }), mkdir(path.dirname(paths.project), { recursive: true })]);
    await writeFile(paths.global, JSON.stringify({ workflow: { appPilot: { enabled: true, mode: "local", approval: "session", beta: { sessionMinutes: 5, sessionActions: 10 } } } }));
    const global = readAppPilotConfig(paths);
    assert.equal(global.ok, true);
    assert.equal(global.ok && global.config.value.mode, "local");
    assert.equal(global.ok && global.config.value.approval, "session");
    assert.equal(global.ok && global.config.provenance.mode, "global");
    await writeFile(paths.project, JSON.stringify({ workflow: { appPilot: { mode: "local" } } }));
    const project = readAppPilotConfig(paths);
    assert.equal(project.ok, false);
    assert.match(project.ok ? "" : project.error, /project settings may not contain/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("vision broker endpoint accepts a pinned provider base path but refuses loose paths", () => {
  const base = { version: 5, enabled: true, mode: "local", approval: "session" };
  const withEndpoint = (endpoint: string) => resolveAppPilotConfig({ ...base, vision: { endpoint, model: "deepseek/deepseek-v4.1-flash", provider: "command-code" } }, { source: "global-settings" });
  const prefixed = withEndpoint("https://api.commandcode.ai/provider/v1/chat/completions");
  assert.equal(prefixed.ok, true);
  if (prefixed.ok) assert.equal(prefixed.config.value.vision?.endpoint, "https://api.commandcode.ai/provider/v1/chat/completions");
  assert.equal(withEndpoint("https://api.commandcode.ai/provider/v1/chat/completions/").ok, false);
  assert.equal(withEndpoint("https://api.commandcode.ai/provider/v1/chat").ok, false);
  assert.equal(withEndpoint("https://api.commandcode.ai/provider/v1/chat/completions?x=1").ok, false);
  assert.equal(withEndpoint("http://api.commandcode.ai/provider/v1/chat/completions").ok, false);
});
