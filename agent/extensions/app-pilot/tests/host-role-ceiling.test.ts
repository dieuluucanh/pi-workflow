// Row 20 coverage (authored source text; NOT RUN under the row's no-invocation constraint).
//
// AppPilot WITHOUT Workflow: the versioned host ceiling seam is optional. Its
// absence must not create a denial bypass (AppPilot's own grant/native gates
// still apply) and must not break the CLI-independent package. A malformed or
// ambiguous host registry fails closed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  APP_PILOT_ROLE_CEILING_VERSION,
  AppPilotConsentAuthority,
  createAppPilotRoleCeiling,
  resolveHostLiveRoleCeiling,
  HOST_LIVE_ROLE_CEILING_KEY,
  type RoleCeilingRequest,
} from "../index.ts";

const TASK = Object.freeze({ rootId: "root", taskId: "task-1", attemptId: "attempt-1", sessionId: "session-1", environmentId: "env-1" });
const CAPTURE: RoleCeilingRequest = { contractVersion: APP_PILOT_ROLE_CEILING_VERSION, effect: "capture", operation: "capture", task: TASK };
const SCOPE = Object.freeze({
  task: TASK,
  appId: "fixture-app",
  executable: "C:/Apps/fixture.exe",
  processId: 4242,
  processStartTime: 1234,
  environmentId: "env-1",
  data: Object.freeze(["fixture-data"]),
  origins: Object.freeze(["https://fixture.test"]),
  operations: Object.freeze(["observe"] as const),
  provider: "provider-a",
  model: "vision-a",
  lifetimeMs: 60_000,
});
const CONTEXT = Object.freeze({
  task: TASK, effect: "capture" as const, operation: "observe" as const,
  appId: SCOPE.appId, executable: SCOPE.executable, processId: SCOPE.processId,
  processStartTime: SCOPE.processStartTime, origin: "https://fixture.test",
  provider: SCOPE.provider, model: SCOPE.model, data: SCOPE.data,
});

test("no Workflow registry: no host ceiling, and no denial bypass (grants are still required)", { timeout: 10_000 }, async () => {
  const target: Record<symbol, unknown> = {};
  const ceiling = resolveHostLiveRoleCeiling(() => "session-1", target);
  assert.equal(await ceiling(CAPTURE), true, "standalone AppPilot has no host ceiling");

  // The independent AppPilot authority still refuses without a human grant.
  const authority = new AppPilotConsentAuthority({ async confirm() { return false; } }, createAppPilotRoleCeiling(ceiling));
  assert.equal((await authority.authorize(undefined, CONTEXT)).allowed, false);
  assert.equal((await authority.requestHumanGrant(SCOPE)).granted, false, "no confirmation means no grant");

  // With a real grant the same standalone path works; the ceiling did not bypass it.
  const confirmed = new AppPilotConsentAuthority({ async confirm() { return true; } }, createAppPilotRoleCeiling(ceiling));
  const grant = await confirmed.requestHumanGrant(SCOPE);
  assert.equal(grant.granted, true);
  assert.equal((await confirmed.authorize(grant.handle, CONTEXT)).allowed, true);
});

test("a published host denial cannot be overridden by a valid grant", { timeout: 10_000 }, async () => {
  const target: Record<symbol, unknown> = {};
  const authority = new AppPilotConsentAuthority({ async confirm() { return true; } }, createAppPilotRoleCeiling(resolveHostLiveRoleCeiling(() => "session-1", target)));
  const grant = await authority.requestHumanGrant(SCOPE);
  assert.equal(grant.granted, true);
  target[HOST_LIVE_ROLE_CEILING_KEY] = { version: 1, entries: [{ sessionId: () => "session-1", ceiling: () => false }] };
  const denied = await authority.authorize(grant.handle, CONTEXT);
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, "ROLE_CEILING_DENIED");
});

test("malformed, ambiguous and throwing host providers fail closed", { timeout: 10_000 }, async () => {
  const target: Record<symbol, unknown> = {};
  const ceiling = resolveHostLiveRoleCeiling(() => "session-1", target);
  target[HOST_LIVE_ROLE_CEILING_KEY] = { version: 999, entries: [] };
  assert.equal(await ceiling(CAPTURE), false, "wrong registry version");

  target[HOST_LIVE_ROLE_CEILING_KEY] = { version: 1, entries: [] };
  assert.equal(await ceiling(CAPTURE), false, "registry present but this session has no live owner");

  target[HOST_LIVE_ROLE_CEILING_KEY] = { version: 1, entries: [{ sessionId: () => "session-1", ceiling: () => true }, { sessionId: () => "session-1", ceiling: () => true }] };
  assert.equal(await ceiling(CAPTURE), false, "duplicate authority is ambiguous");

  target[HOST_LIVE_ROLE_CEILING_KEY] = { version: 1, entries: [{ sessionId: () => "session-1", ceiling: () => { throw new Error("provider failure"); } }] };
  assert.equal(await ceiling(CAPTURE), false, "a throwing provider denies");

  target[HOST_LIVE_ROLE_CEILING_KEY] = { version: 1, entries: [{ sessionId: () => { throw new Error("session unavailable"); }, ceiling: () => true }] };
  assert.equal(await ceiling(CAPTURE), false, "an unreadable session identity denies");

  target[HOST_LIVE_ROLE_CEILING_KEY] = { version: 1, entries: [{ sessionId: () => "session-1", ceiling: () => true }] };
  assert.equal(await ceiling(CAPTURE), true);
  assert.equal(await resolveHostLiveRoleCeiling(() => undefined, target)(CAPTURE), false, "missing live session id denies while a host registry exists");
});

test("the AppPilot host-ceiling module imports no Workflow module", { timeout: 5_000 }, () => {
  const source = readFileSync(new URL("../host-role-ceiling.ts", import.meta.url), "utf8");
  assert.equal(/from\s+["'][^"']*workflow/u.test(source), false);
  assert.equal(/import\s+["'][^"']*workflow/u.test(source), false);
  assert.equal(source.includes("globalThis"), true, "the versioned registry is read without a private Workflow import");
});
