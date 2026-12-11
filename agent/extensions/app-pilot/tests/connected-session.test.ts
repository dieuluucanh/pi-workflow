import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  APP_PILOT_COMMAND_USAGE,
  checkConnectedSession,
  connectedApp,
  connectedAuthorityId,
  connectedSession,
  mintConnectedSession,
  parseAppPilotCommand,
  updateConnectedSession,
} from "../connected-session.ts";
import { beginConnectedSettings, connectedUndoManifestPath, restoreConnectedSettings } from "../connected-config.ts";
import { deriveConnectedVision } from "../connected-vision.ts";
import { AppPilotConsentAuthority } from "../consent.ts";

const digest = "a".repeat(64);
const apps = [{ id: "notepad", displayName: "notepad", executableDigest: digest }];

test("connected session token is opaque, bounded and invalidates on catalog/model/agent drift", () => {
  const minted = mintConnectedSession({ agentDir: "C:/agent", piSessionId: "s1", catalogRevision: 2, apps, provider: "p", model: "m" });
  assert.equal(connectedSession(minted.token)?.id, minted.session.id);
  assert.equal(connectedSession({}), undefined);
  assert.equal(checkConnectedSession(minted.token, { agentDir: "C:/agent", piSessionId: "s1", catalogRevision: 2, provider: "p", model: "m" }).ok, true);
  assert.equal(checkConnectedSession(minted.token, { agentDir: "C:/agent", piSessionId: "s1", catalogRevision: 3, provider: "p", model: "m" }).ok, false);
  assert.equal(checkConnectedSession(minted.token, { agentDir: "C:/agent", piSessionId: "s1", catalogRevision: 2, provider: "p", model: "m2" }).ok, false);
  assert.equal(connectedApp(minted.session, "notepad", digest)?.id, "notepad");
  assert.equal(connectedApp(minted.session, "notepad", "b".repeat(64)), undefined);
  const authority = connectedAuthorityId(minted.session, apps[0]!, { appId: "notepad", processId: 1, processStartTime: "2", windowHandle: "3" }, 0);
  assert.match(authority, /^connected:[a-f0-9]{64}$/u);
  assert.equal(updateConnectedSession(minted.token, { actionCount: 3 })?.actionCount, 3);
  assert.equal(updateConnectedSession({}, { actionCount: 1 }), undefined);
  assert.throws(() => mintConnectedSession({ agentDir: "C:/agent", piSessionId: "s1", catalogRevision: 1, apps: [], provider: "p", model: "m" }), /enabled apps required/u);
});

test("typed command parser keeps normal commands and advanced escape hatches explicit", () => {
  assert.deepEqual(parseAppPilotCommand("connect"), { kind: "connect" });
  assert.deepEqual(parseAppPilotCommand("disconnect"), { kind: "disconnect" });
  assert.deepEqual(parseAppPilotCommand("apps remove Notepad"), { kind: "apps-remove", id: "Notepad" });
  assert.deepEqual(parseAppPilotCommand("attach 42"), { kind: "attach", pid: 42 });
  assert.deepEqual(parseAppPilotCommand("attach 0"), { kind: "help" });
  assert.equal(parseAppPilotCommand("nonsense").kind, "help");
  assert.match(APP_PILOT_COMMAND_USAGE, /connect\|disconnect/u);
});

test("connect settings write restores the exact prior section only while unchanged", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-connect-config-"));
  const settings = path.join(dir, "agent", "settings.json");
  await mkdir(path.dirname(settings), { recursive: true });
  const prior = { version: 4, enabled: false, mode: "off", approval: "per-action", launchCatalog: { version: 1, revision: 1, entries: [] } };
  await writeFile(settings, JSON.stringify({ theme: "dark", workflow: { appPilot: prior, other: true } }));
  const sessionId = "a".repeat(32);
  const begun = await beginConnectedSettings({ settingsPath: settings, agentDir: path.dirname(path.dirname(settings)), sessionId });
  assert.equal(begun.ok, true);
  if (!begun.ok || begun.written !== true) return;
  const live = JSON.parse(await readFile(settings, "utf8"));
  assert.equal(live.workflow.appPilot.enabled, true);
  assert.equal(live.workflow.appPilot.mode, "beta");
  assert.equal(live.workflow.appPilot.launchCatalog.revision, 1);
  assert.equal(live.workflow.other, true);
  assert.equal(live.theme, "dark");
  assert.equal(path.basename(begun.manifestPath), `${sessionId}.json`);
  assert.equal(connectedUndoManifestPath(path.dirname(path.dirname(settings)), sessionId), begun.manifestPath);
  const restored = await restoreConnectedSettings(begun.manifestPath, sessionId);
  assert.deepEqual(restored, { status: "restored" });
  const after = JSON.parse(await readFile(settings, "utf8"));
  assert.deepEqual(after.workflow.appPilot, prior);
});

test("connect settings restore refuses to clobber a user edit during the session", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-connect-config-edit-"));
  const settings = path.join(dir, "agent", "settings.json");
  await mkdir(path.dirname(settings), { recursive: true });
  await writeFile(settings, JSON.stringify({ workflow: { appPilot: { version: 4, enabled: false, mode: "off" } } }));
  const sessionId = "b".repeat(32);
  const begun = await beginConnectedSettings({ settingsPath: settings, agentDir: path.dirname(path.dirname(settings)), sessionId });
  assert.equal(begun.ok, true);
  if (!begun.ok || begun.written !== true) return;
  const edited = JSON.parse(await readFile(settings, "utf8"));
  edited.workflow.appPilot.maxActionsPerSession = 7;
  await writeFile(settings, JSON.stringify(edited));
  const restored = await restoreConnectedSettings(begun.manifestPath, sessionId);
  assert.equal(restored.status, "changed");
  const after = JSON.parse(await readFile(settings, "utf8"));
  assert.equal(after.workflow.appPilot.maxActionsPerSession, 7);
});

test("connected-session grants require the registered token and a versioned record", async () => {
  const minted = mintConnectedSession({ agentDir: "C:/agent", piSessionId: "s1", catalogRevision: 2, apps, provider: "p", model: "m" });
  const authority = new AppPilotConsentAuthority({ async confirm() { throw new Error("must not ask"); } }, async () => true);
  const scope = {
    task: { rootId: "r", taskId: "t", attemptId: "a", sessionId: "s", environmentId: "e" },
    environmentId: "e", provider: "p", model: "m",
    appId: "notepad", executable: "C:/Apps/notepad.exe", processId: 42, processStartTime: 1234,
    data: ["fixture-data"], origins: ["https://fixture.test"], operations: ["observe", "click"], lifetimeMs: 60_000,
  } as const;
  const now = Date.now();
  const approval = { authority: "connected-session" as const, version: 1, authorityId: connectedAuthorityId(minted.session, apps[0]!, { appId: "notepad", processId: 42, processStartTime: "1234", windowHandle: "77" }, 0), issuedAt: now, expiresAt: now + 60_000, reason: "connected test", destinationChange: { from: { provider: "p", model: "m" }, to: { provider: "p", model: "m" } } };
  assert.equal(authority.adoptConfirmedGrant(scope, approval).granted, false);
  assert.equal(authority.adoptConnectedGrant(scope, approval, {}).granted, false);
  authority.registerConnectedSession(minted.token as unknown as Record<string, unknown>);
  assert.equal(authority.adoptConnectedGrant(scope, { ...approval, version: 2 }, minted.token as unknown as Record<string, unknown>).granted, false);
  const granted = authority.adoptConnectedGrant(scope, approval, minted.token as unknown as Record<string, unknown>);
  assert.equal(granted.granted, true);
  assert.equal(authority.scopeFor(granted.handle!)?.appId, "notepad");
  authority.revokeConnectedSession(minted.token as unknown as Record<string, unknown>);
  assert.equal(authority.adoptConnectedGrant(scope, approval, minted.token as unknown as Record<string, unknown>).granted, false);
});

test("vision derivation only pins supported OpenAI-compatible image models", () => {
  const base = { provider: "p", id: "m", input: ["text", "image"], api: "openai-completions", baseUrl: "https://api.example/v1" };
  assert.equal(deriveConnectedVision(base, true).ok, true);
  assert.equal(deriveConnectedVision({ ...base, input: ["text"] }, true).ok, false);
  assert.equal(deriveConnectedVision({ ...base, api: "openai-responses" }, true).ok, false);
  assert.equal(deriveConnectedVision({ ...base, baseUrl: "http://api.example/v1" }, true).ok, false);
  assert.equal(deriveConnectedVision(base, false).ok, false);
  const derived = deriveConnectedVision(base, true);
  assert.equal(derived.ok, true);
  if (derived.ok) assert.equal(derived.vision.endpoint, "https://api.example/v1/chat/completions");
});
