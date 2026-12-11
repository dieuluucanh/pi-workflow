/**
 * Workflow AppPilot handoff tests.
 *
 * The handoff is the parent→child delegation: read the parent's live scope,
 * confirm with the human, release and drain the parent helper, publish a one-use
 * child grant, and unpublish on dispose. These tests pin the exact binding
 * fields, the destination change, the TTL cap, the one-use consume, and the
 * fail-closed release path.
 *
 * The module mirrors AppPilot's registry shapes structurally; no cross-package
 * import is used, so the AppPilot package keeps its no-workflow-dependency rule.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  APP_PILOT_CHILD_GRANT_MAX_TTL_MS,
  HOST_APP_PILOT_CHILD_GRANT_KEY,
  HOST_APP_PILOT_LIVE_SCOPE_KEY,
  buildConnectedApproval,
  buildHumanApproval,
  confirmChildHandoff,
  prepareChildHandoff,
  publishChildGrant,
  readParentAppPilotScope,
  releaseParentScope,
  unpublishChildGrant,
  type AppPilotHandoffHost,
  type AppPilotHostScope,
} from "./app-pilot-handoff.ts";

const NOW = 1_800_000_000_000;

function scratchHost(): AppPilotHandoffHost {
  return {} as AppPilotHandoffHost;
}

function scope(overrides: Partial<AppPilotHostScope> = {}): AppPilotHostScope {
  return {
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
    provider: "provider-a",
    model: "parent-model",
    ...overrides,
  };
}

function publishLiveScope(
  host: AppPilotHandoffHost,
  overrides: { sessionId?: string; expiresAt?: number; releases?: { count: number } } = {},
): void {
  const sessionId = overrides.sessionId ?? "parent-session";
  const releases = overrides.releases ?? { count: 0 };
  host[HOST_APP_PILOT_LIVE_SCOPE_KEY] = {
    version: 2,
    entries: [
      {
        sessionId: () => sessionId,
        scope: () => scope(),
        expiresAt: () => overrides.expiresAt ?? NOW + 10 * 60_000,
        release: async () => {
          releases.count += 1;
        },
      },
    ],
  };
}

test("an absent, expired or malformed parent scope is never handed off", () => {
  const empty = scratchHost();
  assert.equal(readParentAppPilotScope("parent-session", empty, NOW), undefined);

  const expired = scratchHost();
  publishLiveScope(expired, { expiresAt: NOW - 1 });
  assert.equal(readParentAppPilotScope("parent-session", expired, NOW), undefined);

  const malformed = scratchHost();
  malformed[HOST_APP_PILOT_LIVE_SCOPE_KEY] = { version: 99, entries: [] };
  assert.equal(readParentAppPilotScope("parent-session", malformed, NOW), undefined);

  const other = scratchHost();
  publishLiveScope(other);
  assert.equal(readParentAppPilotScope("another-session", other, NOW), undefined);
});

test("the read scope carries the parent destination the confirm text must show", () => {
  const host = scratchHost();
  publishLiveScope(host);
  const read = readParentAppPilotScope("parent-session", host, NOW);
  assert.ok(read);
  assert.equal(read.scope.provider, "provider-a");
  assert.equal(read.scope.model, "parent-model");
  assert.equal(read.scope.task.sessionId, "parent-session");
  assert.equal(read.expiresAt, NOW + 10 * 60_000);
});

test("confirmChildHandoff asks the human and propagates yes/no", async () => {
  const calls: Array<{ title: string; message: string }> = [];
  const input = {
    parentScope: scope(),
    rowRef: "1",
    childModel: { provider: "provider-b", id: "child-model" },
    expiresAt: NOW + 10 * 60_000,
    now: () => NOW,
  };
  const yes = await confirmChildHandoff({
    ...input,
    ui: {
      confirm: async (title: string, message: string) => {
        calls.push({ title, message });
        return true;
      },
    },
  });
  assert.equal(yes, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.message, /Disclosure destination changes: provider-a\/parent-model → provider-b\/child-model/);
  assert.match(calls[0]!.message, /released/);

  const no = await confirmChildHandoff({ ...input, ui: { confirm: async () => false } });
  assert.equal(no, false);
  const none = await confirmChildHandoff(input);
  assert.equal(none, false);
});

test("the approve port can replace the human dialog without widening authority", async () => {
  const seen: unknown[] = [];
  const approved = await confirmChildHandoff({
    parentScope: scope(),
    rowRef: "3",
    childModel: { provider: "provider-b", id: "child-model" },
    expiresAt: NOW + 10 * 60_000,
    now: () => NOW,
    approve: async (request) => {
      seen.push(request);
      return true;
    },
  });
  assert.equal(approved, true);
  assert.equal(seen.length, 1);
  const request = seen[0] as { from: { provider: string; model: string }; to: { provider: string; model: string } };
  assert.deepEqual(request.from, { provider: "provider-a", model: "parent-model" });
  assert.deepEqual(request.to, { provider: "provider-b", model: "child-model" });
});

test("buildHumanApproval mints only human authority with the parent expiry", () => {
  const approval = buildHumanApproval({
    authorityId: "workflow-orchestrator",
    reason: "row 1 human handoff",
    destinationChange: {
      from: { provider: "provider-a", model: "parent-model" },
      to: { provider: "provider-b", model: "child-model" },
    },
    expiresAt: NOW + 10 * 60_000,
    now: () => NOW,
  });
  assert.equal(approval.authority, "human");
  assert.equal(approval.issuedAt, NOW);
  assert.equal(approval.expiresAt, NOW + 10 * 60_000);
  assert.throws(
    () =>
      buildHumanApproval({
        authorityId: "workflow-orchestrator",
        reason: "row 1",
        destinationChange: { from: { provider: "p", model: "m" }, to: { provider: "p", model: "m" } },
        expiresAt: NOW - 1,
        now: () => NOW,
      }),
    /future approval expiry/,
  );
});

test("a published child grant is one-use, bound to the exact destination and replaceable on rebind", () => {
  const host = scratchHost();
  const approval = buildHumanApproval({
    authorityId: "workflow-orchestrator",
    reason: "row 1 human handoff",
    destinationChange: {
      from: { provider: "provider-a", model: "parent-model" },
      to: { provider: "provider-b", model: "child-model" },
    },
    expiresAt: NOW + 10 * 60_000,
    now: () => NOW,
  });
  const unpublish = publishChildGrant({
    childSessionId: "child-session",
    parentSessionId: "parent-session",
    parentScope: scope(),
    destination: { provider: "provider-b", model: "child-model" },
    expiresAt: NOW + 10 * 60_000,
    approval,
    target: host,
    now: () => NOW,
  });

  const registry = host[HOST_APP_PILOT_CHILD_GRANT_KEY] as { entries: Array<Record<string, unknown>> };
  assert.equal(registry.entries.length, 1);
  const entry = registry.entries[0]! as unknown as {
    parentSessionId: string;
    destination: { provider: string; model: string };
    approval: { authority: string; expiresAt: number };
    consume: () => boolean;
  };
  assert.equal(entry.parentSessionId, "parent-session");
  assert.deepEqual(entry.destination, { provider: "provider-b", model: "child-model" });
  assert.equal(entry.approval.authority, "human");
  assert.equal(entry.approval.expiresAt, NOW + 10 * 60_000);
  assert.equal(entry.consume(), true);
  assert.equal(entry.consume(), false);

  // Rebind for the same child session replaces, never stacks.
  const replacement = publishChildGrant({
    childSessionId: "child-session",
    parentSessionId: "parent-session",
    parentScope: scope(),
    destination: { provider: "provider-b", model: "child-model" },
    expiresAt: NOW + 10 * 60_000,
    approval,
    target: host,
    now: () => NOW,
  });
  const after = host[HOST_APP_PILOT_CHILD_GRANT_KEY] as { entries: unknown[] };
  assert.equal(after.entries.length, 1);
  replacement();
  unpublish();
  assert.equal(host[HOST_APP_PILOT_CHILD_GRANT_KEY], undefined);
});

test("the child grant TTL is capped and must be in the future", () => {
  const host = scratchHost();
  const approval = buildHumanApproval({
    authorityId: "workflow-orchestrator",
    reason: "row 1",
    destinationChange: {
      from: { provider: "provider-a", model: "parent-model" },
      to: { provider: "provider-b", model: "child-model" },
    },
    expiresAt: NOW + 10 * 60_000,
    now: () => NOW,
  });
  const base = {
    childSessionId: "child-session",
    parentSessionId: "parent-session",
    parentScope: scope(),
    destination: { provider: "provider-b", model: "child-model" },
    approval,
    target: host,
    now: () => NOW,
  };
  assert.throws(
    () => publishChildGrant({ ...base, expiresAt: NOW + APP_PILOT_CHILD_GRANT_MAX_TTL_MS + 1 }),
    /30 minute cap/,
  );
  assert.throws(() => publishChildGrant({ ...base, expiresAt: NOW - 1 }), /future child grant expiry/);
});

test("release is called once and a failure is reported without throwing", async () => {
  const host = scratchHost();
  const releases = { count: 0 };
  publishLiveScope(host, { releases });
  const read = readParentAppPilotScope("parent-session", host, NOW);
  assert.ok(read);
  const ok = await releaseParentScope(read!);
  assert.deepEqual(ok, { ok: true });
  assert.equal(releases.count, 1);

  const failing = {
    scope: scope(),
    expiresAt: NOW + 10 * 60_000,
    release: async () => {
      throw new Error("desktop lease still held");
    },
  };
  const refused = await releaseParentScope(failing);
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.error, /desktop lease still held/);
});

test("unpublishChildGrant is idempotent and scoped to one child session", () => {
  const host = scratchHost();
  const approval = buildHumanApproval({
    authorityId: "workflow-orchestrator",
    reason: "row 1",
    destinationChange: {
      from: { provider: "provider-a", model: "parent-model" },
      to: { provider: "provider-b", model: "child-model" },
    },
    expiresAt: NOW + 10 * 60_000,
    now: () => NOW,
  });
  for (const child of ["child-a", "child-b"]) {
    publishChildGrant({
      childSessionId: child,
      parentSessionId: "parent-session",
      parentScope: scope(),
      destination: { provider: "provider-b", model: "child-model" },
      expiresAt: NOW + 10 * 60_000,
      approval,
      target: host,
      now: () => NOW,
    });
  }
  unpublishChildGrant("child-a", host);
  unpublishChildGrant("child-a", host);
  const registry = host[HOST_APP_PILOT_CHILD_GRANT_KEY] as { entries: Array<{ sessionId: () => string }> };
  assert.equal(registry.entries.length, 1);
  assert.equal(registry.entries[0]!.sessionId(), "child-b");
});

test("the workflow handoff module does not import the AppPilot package", () => {
  const source = readFileSync(new URL("./app-pilot-handoff.ts", import.meta.url), "utf8");
  // Local `app-pilot-*` siblings are fine; the AppPilot PACKAGE must not be imported.
  assert.doesNotMatch(source, /from\s+["'](?:@dieulc\/app-pilot|\.\.\/app-pilot\/)/);
});

// ── Prepare seam (the Orchestrator create-callback contract) ──────────

test("prepareChildHandoff reports none when there is no parent scope", async () => {
  assert.deepEqual(await prepareChildHandoff({
    rowRef: "1",
    childModel: { provider: "provider-b", id: "child-model" },
    target: scratchHost(),
  }), { status: "none" });
  assert.deepEqual(await prepareChildHandoff({
    parentSessionId: "parent-session",
    rowRef: "1",
    childModel: { provider: "provider-b", id: "child-model" },
    target: scratchHost(),
  }), { status: "none" });
});

test("a connected UIA-only handoff skips the prompt; a different child destination refuses", async () => {
  const parentScope = scope({ connected: true });
  const common = {
    parentScope,
    rowRef: "1",
    expiresAt: NOW + 10 * 60_000,
    visionCapable: false,
    now: () => NOW,
  } as const;
  assert.equal(await confirmChildHandoff({ ...common, childModel: { provider: "provider-a", id: "parent-model" } }), true, "same destination + UIA-only is covered by /connect");
  assert.equal(await confirmChildHandoff({ ...common, childModel: { provider: "provider-b", id: "other-model" } }), false, "a different child model still needs the disclosure confirmation");
  const visionScope = scope({ connected: true, vision: { provider: "provider-v", model: "vision-v", endpoint: "https://broker.test/v1/chat/completions" } });
  assert.equal(await confirmChildHandoff({ ...common, parentScope: visionScope, childModel: { provider: "provider-a", id: "parent-model" } }), false, "a vision broker destination is never silently inherited");
  const approval = buildConnectedApproval({ authorityId: "workflow-orchestrator", reason: "connected handoff", destinationChange: { from: { provider: "provider-a", model: "parent-model" }, to: { provider: "provider-a", model: "parent-model" } }, expiresAt: NOW + 10 * 60_000, now: () => NOW });
  assert.equal(approval.authority, "connected-session");
  assert.throws(() => publishChildGrant({ childSessionId: "child", parentSessionId: "parent-session", parentScope: scope(), destination: { provider: "provider-a", model: "parent-model" }, expiresAt: NOW + 10 * 60_000, approval, now: () => NOW }), /connected-session child approval requires a connected parent scope/);
});

test("prepareChildHandoff declines without releasing, and releases on approval", async () => {
  const declinedHost = scratchHost();
  const declinedReleases = { count: 0 };
  publishLiveScope(declinedHost, { releases: declinedReleases });
  const declined = await prepareChildHandoff({
    parentSessionId: "parent-session",
    rowRef: "1",
    childModel: { provider: "provider-b", id: "child-model" },
    ui: { confirm: async () => false },
    target: declinedHost,
    now: () => NOW,
  });
  assert.deepEqual(declined, { status: "declined" });
  assert.equal(declinedReleases.count, 0, "a declined handoff must not release the parent");

  const releasedHost = scratchHost();
  const releasedReleases = { count: 0 };
  publishLiveScope(releasedHost, { releases: releasedReleases });
  const released = await prepareChildHandoff({
    parentSessionId: "parent-session",
    rowRef: "1",
    childModel: { provider: "provider-b", id: "child-model" },
    ui: { confirm: async () => true },
    target: releasedHost,
    now: () => NOW,
  });
  assert.equal(released.status, "released");
  assert.equal(releasedReleases.count, 1);
  if (released.status === "released") {
    assert.equal(released.parent.scope.appId, "notepad");
    assert.equal(released.parent.scope.provider, "provider-a");
  }
});

test("prepareChildHandoff refuses when the parent helper cannot be released", async () => {
  const host = scratchHost();
  host[HOST_APP_PILOT_LIVE_SCOPE_KEY] = {
    version: 2,
    entries: [
      {
        sessionId: () => "parent-session",
        scope: () => scope(),
        expiresAt: () => NOW + 10 * 60_000,
        release: async () => {
          throw new Error("desktop lease still held");
        },
      },
    ],
  };
  const result = await prepareChildHandoff({
    parentSessionId: "parent-session",
    rowRef: "1",
    childModel: { provider: "provider-b", id: "child-model" },
    approve: async () => true,
    target: host,
    now: () => NOW,
  });
  assert.equal(result.status, "refused");
  if (result.status === "refused") assert.match(result.error, /desktop lease still held/);
});

test("prepareChildHandoff supports the approver port without a UI", async () => {
  const host = scratchHost();
  publishLiveScope(host);
  const result = await prepareChildHandoff({
    parentSessionId: "parent-session",
    rowRef: "7",
    childModel: { provider: "provider-b", id: "child-model" },
    approve: async () => true,
    target: host,
    now: () => NOW,
  });
  assert.equal(result.status, "released");
});
