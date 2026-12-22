import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  APP_PILOT_COMMAND_USAGE,
  APP_PILOT_CONNECTED_MAX_ACTIONS,
  checkConnectedSession,
  connectedActionBudget,
  connectedApp,
  connectedAppMatch,
  connectedAuthorityId,
  connectedSession,
  connectedSummary,
  mintConnectedSession,
  parseAppPilotCommand,
  updateConnectedSession,
} from "../connected-session.ts";
import { beginConnectedSettings, connectedUndoManifestPath, restoreConnectedSettings } from "../connected-config.ts";
import { deriveConnectedVision, resolveActiveVision } from "../connected-vision.ts";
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

test("the connected action budget refuses only at the hard cap", () => {
  const minted = mintConnectedSession({ agentDir: "C:/agent", piSessionId: "s1", catalogRevision: 2, apps, provider: "p", model: "m" });
  assert.deepEqual(connectedActionBudget(minted.session), { allowed: true, remaining: APP_PILOT_CONNECTED_MAX_ACTIONS });
  const near = updateConnectedSession(minted.token, { actionCount: APP_PILOT_CONNECTED_MAX_ACTIONS - 1 });
  assert.deepEqual(connectedActionBudget(near!), { allowed: true, remaining: 1 });
  const at = updateConnectedSession(minted.token, { actionCount: APP_PILOT_CONNECTED_MAX_ACTIONS });
  assert.deepEqual(connectedActionBudget(at!), { allowed: false, remaining: 0 });
});

test("packaged allowlist identities match by package family/AUMID and never leak paths", () => {
  const packageApp = {
    id: "notepad",
    displayName: "Notepad",
    identityKind: "packaged" as const,
    packageFullName: "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe",
    packageFamily: "Microsoft.WindowsNotepad_8wekyb3d8bbwe",
    applicationUserModelId: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
    packagePublisher: "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
    packageIdentityDigest: "b".repeat(64),
  };
  const minted = mintConnectedSession({ agentDir: "C:/agent", piSessionId: "s1", catalogRevision: 2, apps: [packageApp], provider: "p", model: "m" });
  const withoutFullName = { ...packageApp };
  delete (withoutFullName as { packageFullName?: string }).packageFullName;
  const mintedWithoutFullName = mintConnectedSession({ agentDir: "C:/agent", piSessionId: "s1", catalogRevision: 2, apps: [withoutFullName], provider: "p", model: "m" });
  assert.equal(mintedWithoutFullName.session.apps[0]?.packageFullName, undefined, "the catalog has no packageFullName; family/AUMID/publisher/digest are sufficient");
  const mixed = mintConnectedSession({ agentDir: "C:/agent", piSessionId: "s1", catalogRevision: 2, apps: [apps[0]!, packageApp], provider: "p", model: "m" });
  assert.deepEqual(mixed.session.apps.map((app) => app.identityKind), ["win32", "packaged"]);
  const identity = { identityKind: "packaged" as const, packageFamily: packageApp.packageFamily, applicationUserModelId: packageApp.applicationUserModelId, packageIdentityDigest: packageApp.packageIdentityDigest };
  const match = connectedAppMatch(minted.session, "notepad", identity);
  assert.equal(match.ok, true);
  const byAumid = connectedAppMatch(minted.session, packageApp.applicationUserModelId!, identity);
  assert.equal(byAumid.ok, true, "a host-derived AUMID id still matches by full identity");
  const aumidWithoutIdentity = connectedAppMatch(minted.session, packageApp.applicationUserModelId!);
  assert.equal(aumidWithoutIdentity.ok, false);
  if (!aumidWithoutIdentity.ok) assert.equal(aumidWithoutIdentity.code, "APP_NOT_ENABLED");
  const mismatch = connectedAppMatch(minted.session, "notepad", { ...identity, packageFamily: "Microsoft.Paint_8wekyb3d8bbwe" });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.code, "APP_IDENTITY_MISMATCH");
  const unsupported = connectedAppMatch(minted.session, "notepad", { identityKind: "packaged" });
  assert.equal(unsupported.ok, false);
  if (!unsupported.ok) assert.equal(unsupported.code, "APP_PACKAGED_UNSUPPORTED");
  const absent = connectedAppMatch(minted.session, "paint", identity);
  assert.equal(absent.ok, false);
  if (!absent.ok) assert.equal(absent.code, "APP_NOT_ENABLED");
  const classicMismatch = connectedAppMatch(minted.session, "notepad", digest);
  assert.equal(classicMismatch.ok, false);
  if (!classicMismatch.ok) assert.equal(classicMismatch.code, "APP_IDENTITY_MISMATCH");
  const updated = updateConnectedSession(minted.token, { target: { appId: "notepad", identityKind: "packaged", processId: 42, processStartTime: "1234", windowHandle: "77" } });
  assert.equal(updated?.target?.identityKind, "packaged");
  const summary = connectedSummary(updated!);
  assert.equal(JSON.stringify(summary).includes("C:/"), false, "connected summaries never expose paths");
  assert.deepEqual(summary.target, { appId: "notepad", identityKind: "packaged" });
});

test("typed command parser keeps normal commands and advanced escape hatches explicit", () => {
  assert.deepEqual(parseAppPilotCommand("connect"), { kind: "connect" });
  assert.deepEqual(parseAppPilotCommand("disconnect"), { kind: "disconnect" });
  assert.deepEqual(parseAppPilotCommand("disconnect --recover-orphan"), { kind: "disconnect", recoverOrphan: true });
  assert.deepEqual(parseAppPilotCommand("apps remove Notepad"), { kind: "apps-remove", id: "Notepad" });
  assert.deepEqual(parseAppPilotCommand("apps repair"), { kind: "apps-repair" });
  assert.deepEqual(parseAppPilotCommand("apps repair notepad"), { kind: "apps-repair", id: "notepad" });
  assert.deepEqual(parseAppPilotCommand("attach 42"), { kind: "attach", pid: 42 });
  assert.deepEqual(parseAppPilotCommand("authorize"), { kind: "authorize-hint" });
  assert.deepEqual(parseAppPilotCommand("attach"), { kind: "attach-hint" });
  assert.deepEqual(parseAppPilotCommand("journal recover"), { kind: "journal-recover" });
  assert.deepEqual(parseAppPilotCommand("journal recover run-1/attempt-1"), { kind: "journal-recover", target: "run-1/attempt-1" });
  assert.deepEqual(parseAppPilotCommand("journal abandon"), { kind: "journal-abandon" });
  assert.deepEqual(parseAppPilotCommand("journal abandon latest"), { kind: "journal-abandon", target: "latest" });
  assert.deepEqual(parseAppPilotCommand("journal abandon run-1/attempt-1"), { kind: "journal-abandon", target: "run-1/attempt-1" });
  assert.deepEqual(parseAppPilotCommand("attach 0"), { kind: "help" });
  assert.deepEqual(parseAppPilotCommand("route qualify C:/tmp/manifest.json"), { kind: "route-qualify", path: "C:/tmp/manifest.json" });
  assert.deepEqual(parseAppPilotCommand("route qualify"), { kind: "route-qualify", path: "" });
  assert.equal(parseAppPilotCommand("nonsense").kind, "help");
  assert.match(APP_PILOT_COMMAND_USAGE, /connect\|disconnect/u);
  assert.match(APP_PILOT_COMMAND_USAGE, /disconnect \[--recover-orphan\]/u);
  assert.match(APP_PILOT_COMMAND_USAGE, /route qualify <path-to-manifest\.json>/u);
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
  assert.equal(live.workflow.appPilot.mode, "local");
  assert.equal(live.workflow.appPilot.launchCatalog.revision, 1);
  assert.equal(live.workflow.other, true);
  assert.equal(live.theme, "dark");
  assert.equal(path.basename(begun.manifestPath), `${sessionId}.json`);
  assert.equal(connectedUndoManifestPath(path.dirname(path.dirname(settings)), sessionId), begun.manifestPath);
  const restored = await restoreConnectedSettings(begun.manifestPath, sessionId);
  assert.equal(restored.status, "restored");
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

test("active-model vision resolves without workflow vision config and follows model/provider switches", async () => {
  const keys = new Map([["p1", "k1"], ["p2", "k2"]]);
  const getKey = async (provider: string) => keys.get(provider);
  const base = { provider: "p1", id: "v1", input: ["text", "image"], api: "openai-completions", baseUrl: "https://one.example/v1" };
  const active = await resolveActiveVision({ model: base, getApiKeyForProvider: getKey });
  assert.equal(active.ok, true);
  if (active.ok) {
    assert.equal(active.source, "active-model");
    assert.equal(active.vision.endpoint, "https://one.example/v1/chat/completions");
  }
  const switched = await resolveActiveVision({ model: { ...base, provider: "p2", id: "v2", baseUrl: "https://two.example/v1" }, getApiKeyForProvider: getKey });
  assert.equal(switched.ok, true);
  if (switched.ok) {
    assert.equal(switched.source, "active-model");
    assert.equal(switched.vision.provider, "p2");
    assert.equal(switched.vision.model, "v2");
    assert.equal(switched.vision.endpoint, "https://two.example/v1/chat/completions");
  }
  const textOnly = await resolveActiveVision({ model: { ...base, input: ["text"] }, getApiKeyForProvider: getKey });
  assert.equal(textOnly.ok, false);
  if (!textOnly.ok) assert.equal(textOnly.code, "VISION_MODEL_TEXT_ONLY");
});
