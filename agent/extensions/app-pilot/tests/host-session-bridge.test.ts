/**
 * Host session bridge tests.
 *
 * The bridge owns the two process-global, versioned seams between AppPilot and a
 * host. These tests pin the live-scope lifecycle, the one-use child grant, the
 * approval envelope (human accepted, host-policy refused in v1), the expiry/TTL
 * bounds, and the malformed-registry fail-closed behavior.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  APP_PILOT_CHILD_GRANT_MAX_TTL_MS,
  HOST_APP_PILOT_CHILD_GRANT_KEY,
  HOST_APP_PILOT_LIVE_SCOPE_KEY,
  consumeHostChildGrant,
  freezeAppPilotHostScope,
  isAppPilotHostScope,
  publishChildGrant,
  publishHostLiveScope,
  readHostChildGrant,
  readHostLiveScope,
  type AppPilotBridgeHost,
  type AppPilotChildApproval,
  type AppPilotHostScope,
} from "../host-session-bridge.ts";

const NOW = 1_800_000_000_000;

function scratchHost(): AppPilotBridgeHost {
  return {} as AppPilotBridgeHost;
}

function scope(overrides: Partial<AppPilotHostScope> = {}): AppPilotHostScope {
  return freezeAppPilotHostScope({
    task: {
      rootId: "root",
      taskId: "standalone-app-pilot",
      attemptId: "attempt",
      sessionId: "parent-session",
      environmentId: "env-parent",
    },
    environmentId: "env-parent",
    appId: "notepad",
    executable: "C:/Windows/System32/notepad.exe",
    processId: 1234,
    processStartTime: "638000000000000000",
    data: ["document"],
    origins: [],
    operations: ["observe", "capture", "click", "type"],
    capturePolicy: {
      windowHandle: "12345",
      bounds: { x: 0, y: 0, width: 100, height: 100, dpiX: 96, dpiY: 96 },
      regions: [{ x: 0, y: 0, width: 10, height: 10 }],
      coverage: "human-defined-app-regions",
    },
    provider: "provider-a",
    model: "parent-model",
    ...overrides,
  });
}

function approval(
  overrides: Partial<AppPilotChildApproval> = {},
): AppPilotChildApproval {
  return {
    authority: "human",
    authorityId: "workflow-orchestrator",
    issuedAt: NOW,
    expiresAt: NOW + 10 * 60_000,
    reason: "row 1 human handoff",
    destinationChange: {
      from: { provider: "provider-a", model: "parent-model" },
      to: { provider: "provider-b", model: "child-model" },
    },
    ...overrides,
  };
}

// ── Live scope ───────────────────────────────────────────────────────

test("a published live scope is readable for exactly its session", () => {
  const host = scratchHost();
  const release = async () => undefined;
  const unpublish = publishHostLiveScope({
    sessionId: "parent-session",
    scope: scope(),
    expiresAt: NOW + 60_000,
    release,
    target: host,
  });

  const read = readHostLiveScope("parent-session", host, NOW);
  assert.ok(read);
  assert.equal(read.scope.appId, "notepad");
  assert.equal(read.scope.provider, "provider-a");
  assert.equal(read.scope.model, "parent-model");
  assert.equal(read.expiresAt, NOW + 60_000);
  assert.equal(typeof read.release, "function");

  assert.equal(readHostLiveScope("other-session", host, NOW), undefined);
  unpublish();
  assert.equal(readHostLiveScope("parent-session", host, NOW), undefined);
  assert.equal(host[HOST_APP_PILOT_LIVE_SCOPE_KEY], undefined);
});

test("an expired live scope is never handed off", () => {
  const host = scratchHost();
  publishHostLiveScope({
    sessionId: "parent-session",
    scope: scope(),
    expiresAt: NOW + 1_000,
    release: async () => undefined,
    target: host,
  });
  assert.equal(readHostLiveScope("parent-session", host, NOW + 2_000), undefined);
});

test("a reload replaces the same-session live scope instead of stacking", () => {
  const host = scratchHost();
  publishHostLiveScope({
    sessionId: "parent-session",
    scope: scope({ appId: "old-app" }),
    expiresAt: NOW + 60_000,
    release: async () => undefined,
    target: host,
  });
  publishHostLiveScope({
    sessionId: "parent-session",
    scope: scope({ appId: "new-app" }),
    expiresAt: NOW + 60_000,
    release: async () => undefined,
    target: host,
  });
  const registry = host[HOST_APP_PILOT_LIVE_SCOPE_KEY] as { entries: unknown[] };
  assert.equal(registry.entries.length, 1);
  assert.equal(readHostLiveScope("parent-session", host, NOW)?.scope.appId, "new-app");
});

test("a malformed live-scope registry is never overwritten and reads as absent", () => {
  const host = scratchHost();
  host[HOST_APP_PILOT_LIVE_SCOPE_KEY] = { version: 99, entries: [] };
  const unpublish = publishHostLiveScope({
    sessionId: "parent-session",
    scope: scope(),
    expiresAt: NOW + 60_000,
    release: async () => undefined,
    target: host,
  });
  assert.deepEqual(host[HOST_APP_PILOT_LIVE_SCOPE_KEY], { version: 99, entries: [] });
  assert.equal(readHostLiveScope("parent-session", host, NOW), undefined);
  unpublish();
});

test("a release rejection surfaces to the caller", async () => {
  const host = scratchHost();
  publishHostLiveScope({
    sessionId: "parent-session",
    scope: scope(),
    expiresAt: NOW + 60_000,
    release: async () => {
      throw new Error("helper still owns the desktop lease");
    },
    target: host,
  });
  const read = readHostLiveScope("parent-session", host, NOW);
  assert.ok(read);
  await assert.rejects(() => read!.release(), /desktop lease/);
});

// ── Child grant ──────────────────────────────────────────────────────

test("a child grant is one-use and readable only for its child session", () => {
  const host = scratchHost();
  const unpublish = publishChildGrant({
    childSessionId: "child-session",
    parentSessionId: "parent-session",
    parentScope: scope(),
    destination: { provider: "provider-b", model: "child-model" },
    expiresAt: NOW + 10 * 60_000,
    approval: approval(),
    target: host,
    now: () => NOW,
  });

  const read = readHostChildGrant("child-session", host, NOW);
  assert.equal(read.ok, true);
  if (!read.ok) return;
  assert.equal(read.entry.parentSessionId, "parent-session");
  assert.equal(read.entry.destination.model, "child-model");
  assert.equal(consumeHostChildGrant(read.entry), true);
  assert.equal(consumeHostChildGrant(read.entry), false);
  assert.equal(readHostChildGrant("parent-session", host, NOW).ok, false);
  unpublish();
});

test("an absent child grant reports CHILD_GRANT_ABSENT", () => {
  const host = scratchHost();
  const read = readHostChildGrant("child-session", host, NOW);
  assert.equal(read.ok, false);
  if (!read.ok) assert.equal(read.code, "CHILD_GRANT_ABSENT");
});

test("a host-policy approval is refused by v1", () => {
  const host = scratchHost();
  publishChildGrant({
    childSessionId: "child-session",
    parentSessionId: "parent-session",
    parentScope: scope(),
    destination: { provider: "provider-b", model: "child-model" },
    expiresAt: NOW + 10 * 60_000,
    approval: approval({ authority: "host-policy", authorityId: "workflow-director" }),
    target: host,
    now: () => NOW,
  });
  const read = readHostChildGrant("child-session", host, NOW);
  assert.equal(read.ok, false);
  if (!read.ok) assert.equal(read.code, "HOST_POLICY_APPROVAL_UNSUPPORTED");
});

test("an expired or over-long child grant is refused", () => {
  const host = scratchHost();
  publishChildGrant({
    childSessionId: "expired-session",
    parentSessionId: "parent-session",
    parentScope: scope(),
    destination: { provider: "provider-b", model: "child-model" },
    expiresAt: NOW + 1_000,
    approval: approval({ expiresAt: NOW + 1_000 }),
    target: host,
    now: () => NOW,
  });
  const expired = readHostChildGrant("expired-session", host, NOW + 2_000);
  assert.equal(expired.ok, false);

  assert.throws(
    () =>
      publishChildGrant({
        childSessionId: "long-session",
        parentSessionId: "parent-session",
        parentScope: scope(),
        destination: { provider: "provider-b", model: "child-model" },
        expiresAt: NOW + APP_PILOT_CHILD_GRANT_MAX_TTL_MS + 1,
        approval: approval(),
        target: host,
        now: () => NOW,
      }),
    /30 minute cap/,
  );
});

test("a destination change that does not match the child destination is refused", () => {
  const host = scratchHost();
  publishChildGrant({
    childSessionId: "child-session",
    parentSessionId: "parent-session",
    parentScope: scope(),
    destination: { provider: "provider-b", model: "child-model" },
    expiresAt: NOW + 10 * 60_000,
    approval: approval({
      destinationChange: {
        from: { provider: "provider-a", model: "parent-model" },
        to: { provider: "provider-c", model: "other-model" },
      },
    }),
    target: host,
    now: () => NOW,
  });
  const read = readHostChildGrant("child-session", host, NOW);
  assert.equal(read.ok, false);
  if (!read.ok) assert.equal(read.code, "DESTINATION_MISMATCH");
});

test("a malformed child-grant registry fails closed without being repaired", () => {
  const host = scratchHost();
  host[HOST_APP_PILOT_CHILD_GRANT_KEY] = "not-a-registry";
  const unpublish = publishChildGrant({
    childSessionId: "child-session",
    parentSessionId: "parent-session",
    parentScope: scope(),
    destination: { provider: "provider-b", model: "child-model" },
    expiresAt: NOW + 10 * 60_000,
    approval: approval(),
    target: host,
    now: () => NOW,
  });
  assert.equal(host[HOST_APP_PILOT_CHILD_GRANT_KEY], "not-a-registry");
  assert.equal(readHostChildGrant("child-session", host, NOW).ok, false);
  unpublish();
});

test("the published scope validates identity, target and destination fields", () => {
  assert.equal(isAppPilotHostScope(scope()), true);
  assert.equal(isAppPilotHostScope(scope({ environmentId: "other-env" })), false);
  assert.equal(isAppPilotHostScope(scope({ executable: "notepad.exe" })), false);
  assert.equal(isAppPilotHostScope(scope({ data: [] })), false);
  assert.equal(isAppPilotHostScope(scope({ operations: [] })), false);
  const packaged = scope({
    identityKind: "packaged",
    identityDigestKind: "package-v1",
    packageFullName: "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe",
    packageFamily: "Microsoft.WindowsNotepad_8wekyb3d8bbwe",
    applicationUserModelId: "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App",
    packagePublisher: "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
    packageIdentityDigest: "a".repeat(64),
  });
  assert.equal(isAppPilotHostScope(packaged), true);
  assert.equal(isAppPilotHostScope({ ...packaged, packageIdentityDigest: undefined }), false);
  assert.equal(isAppPilotHostScope({ ...scope(), packageFullName: packaged.packageFullName, packageIdentityDigest: packaged.packageIdentityDigest }), false);
  assert.equal(isAppPilotHostScope({ ...packaged, identityKind: "win32", identityDigestKind: "win32-sha256" }), false);
  assert.equal(isAppPilotHostScope({ ...scope(), task: undefined }), false);
});
