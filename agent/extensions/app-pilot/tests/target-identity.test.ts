/** Row 4: target-identity helper refusals, capture-policy bounds and the human-confirmation path.
 * Everything here is offline: the host probe is injected, so no PowerShell, window, helper or
 * native effect runs. The executable digest is read from a temporary fixture image. */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppPilotConsentAuthority, createAppPilotRoleCeiling } from "../consent.ts";
import {
  APP_PILOT_TARGET_IDENTITY_VERSION,
  buildAuthorizeScope,
  capturePolicyFromIdentity,
  readExecutableDigest,
  resolveTargetIdentity,
  targetAppId,
  validateTargetIdentityRecord,
  type TargetIdentityProbe,
  type TargetIdentityResult,
} from "../target-identity.ts";

const TICKS = "638000000000000000";
const ISO = "2026-12-07T00:00:00.000Z";
const HANDLE = "132456";
const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-target-identity-"));
const EXE = path.join(dir, "fixture-target.exe");
const FIXTURE_BYTES = Buffer.from("MZ app-pilot target identity fixture", "utf8");
await writeFile(EXE, FIXTURE_BYTES);
const DIGEST = createHash("sha256").update(FIXTURE_BYTES).digest("hex");
after(() => rm(dir, { recursive: true, force: true }));

function rawProcess(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    processId: 4242,
    processStartTime: TICKS,
    processStartIso: ISO,
    executable: EXE,
    windows: [{ windowHandle: HANDLE, x: 100, y: 120, width: 800, height: 600, dpiX: 144, dpiY: 144 }],
    ...overrides,
  };
}
const probeOf = (...records: unknown[]): TargetIdentityProbe => async () => records;
const codes = (result: { ok: boolean; code?: string }): string => (result.ok ? "OK" : result.code ?? "REFUSED");

async function resolvedIdentity(): Promise<Extract<TargetIdentityResult, { ok: true }>["identity"]> {
  const result = await resolveTargetIdentity({ processId: 4242 }, { probe: probeOf(rawProcess()) });
  if (!result.ok) throw new Error(result.message);
  return result.identity;
}

test("resolves one exact supplied target and derives the digest from the executable image", async () => {
  const byPid = await resolveTargetIdentity({ processId: 4242 }, { probe: probeOf(rawProcess()) });
  assert.equal(byPid.ok, true);
  if (!byPid.ok) return;
  assert.equal(byPid.identity.version, APP_PILOT_TARGET_IDENTITY_VERSION);
  assert.equal(byPid.identity.processId, 4242);
  assert.equal(byPid.identity.processStartTime, TICKS);
  assert.equal(byPid.identity.processStartIso, ISO);
  assert.equal(byPid.identity.executable, EXE);
  assert.equal(byPid.identity.executableSha256, DIGEST);
  assert.equal(byPid.identity.windowHandle, HANDLE);
  assert.deepEqual(byPid.identity.bounds, { x: 100, y: 120, width: 800, height: 600, dpiX: 144, dpiY: 144 });
  assert.match(byPid.identity.capturedAtUtcTicks, /^[1-9][0-9]{0,19}$/u);
  assert.ok(Object.isFrozen(byPid.identity) && Object.isFrozen(byPid.identity.bounds));

  const byPath = await resolveTargetIdentity({ executable: EXE }, { probe: probeOf(rawProcess()) });
  assert.equal(byPath.ok, true);
  const both = await resolveTargetIdentity({ processId: 4242, executable: EXE }, { probe: probeOf(rawProcess()) });
  assert.equal(both.ok, true);
  assert.equal(targetAppId(byPid.identity), "fixture-target");
});

test("refuses missing, ambiguous, not-found and mismatched targets", async () => {
  assert.equal(codes(await resolveTargetIdentity({}, { probe: probeOf(rawProcess()) })), "TARGET_REQUIRED");
  assert.equal(codes(await resolveTargetIdentity({ processId: 0 }, { probe: probeOf(rawProcess()) })), "TARGET_PROCESS_ID_INVALID");
  assert.equal(codes(await resolveTargetIdentity({ executable: "relative.exe" }, { probe: probeOf(rawProcess()) })), "TARGET_EXECUTABLE_INVALID");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242 }, { probe: probeOf() })), "TARGET_NOT_FOUND");
  assert.equal(codes(await resolveTargetIdentity({ executable: EXE }, { probe: probeOf(rawProcess({ processId: 1 }), rawProcess({ processId: 2 })) })), "TARGET_AMBIGUOUS");
  // A path query that resolves to a different executable is a path mismatch, not a rescan.
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242, executable: path.join(dir, "other.exe") }, { probe: probeOf(rawProcess()) })), "TARGET_EXECUTABLE_MISMATCH");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242, expected: { processId: 9999 } }, { probe: probeOf(rawProcess()) })), "TARGET_PROCESS_ID_MISMATCH");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242, expected: { executable: path.join(dir, "other.exe") } }, { probe: probeOf(rawProcess()) })), "TARGET_EXECUTABLE_MISMATCH");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242, expected: { processStartTime: "638000000000000001" } }, { probe: probeOf(rawProcess()) })), "TARGET_START_TIME_MISMATCH");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242, expected: { processStartTime: "not-ticks" } }, { probe: probeOf(rawProcess()) })), "TARGET_QUERY_INVALID");
});

test("refuses zero or multiple windows and invalid bounds/DPI", async () => {
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242 }, { probe: probeOf(rawProcess({ windows: [] })) })), "TARGET_WINDOW_MISSING");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242 }, { probe: probeOf(rawProcess({ windows: [
    { windowHandle: HANDLE, x: 0, y: 0, width: 10, height: 10, dpiX: 96, dpiY: 96 },
    { windowHandle: "132457", x: 10, y: 0, width: 10, height: 10, dpiX: 96, dpiY: 96 },
  ] })) })), "TARGET_MULTIPLE_WINDOWS");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242 }, { probe: probeOf(rawProcess({ windows: [{ windowHandle: HANDLE, x: 0, y: 0, width: 0, height: 10, dpiX: 96, dpiY: 96 }] })) })), "TARGET_BOUNDS_INVALID");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242 }, { probe: probeOf(rawProcess({ windows: [{ windowHandle: HANDLE, x: 0, y: 0, width: 10, height: 10, dpiX: 0, dpiY: 96 }] })) })), "TARGET_DPI_INVALID");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242 }, { probe: probeOf(rawProcess({ windows: [{ windowHandle: "0", x: 0, y: 0, width: 10, height: 10, dpiX: 96, dpiY: 96 }] })) })), "TARGET_WINDOW_HANDLE_INVALID");
});

test("refuses malformed probe output, probe failures and unreadable executables", async () => {
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242 }, { probe: probeOf(rawProcess({ processStartIso: "nonsense" })) })), "TARGET_PROBE_INVALID");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242 }, { probe: async () => "not-a-list" as never })), "TARGET_PROBE_INVALID");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242 }, { probe: async () => { throw new Error("probe down"); } })), "TARGET_PROBE_FAILED");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242 }, { probe: async () => { throw Object.assign(new Error("unsupported"), { code: "TARGET_PROBE_UNAVAILABLE" }); } })), "TARGET_PROBE_UNAVAILABLE");
  assert.equal(codes(await resolveTargetIdentity({ processId: 4242 }, { probe: probeOf(rawProcess({ executable: path.join(dir, "missing.exe") })) })), "TARGET_EXECUTABLE_UNREADABLE");
  const unreadable = await readExecutableDigest(path.join(dir, "missing.exe"));
  assert.equal(unreadable.ok, false);
});

test("capture-policy bounds are exact, bounded and accepted by the real consent validator", async () => {
  const identity = await resolvedIdentity();
  const whole = capturePolicyFromIdentity(identity);
  assert.equal(whole.ok, true);
  if (!whole.ok) return;
  assert.deepEqual(whole.policy.bounds, identity.bounds);
  assert.deepEqual(whole.policy.regions, [{ x: 100, y: 120, width: 800, height: 600 }]);
  assert.equal(whole.policy.windowHandle, HANDLE);
  assert.equal(whole.policy.coverage, "human-defined-app-regions");

  const inset = capturePolicyFromIdentity(identity, [{ x: 120, y: 140, width: 40, height: 30 }]);
  assert.equal(inset.ok, true);
  assert.equal(codes(capturePolicyFromIdentity(identity, [{ x: 99, y: 120, width: 10, height: 10 }])), "TARGET_BOUNDS_INVALID");
  assert.equal(codes(capturePolicyFromIdentity(identity, [{ x: 100, y: 120, width: 0, height: 10 }])), "TARGET_BOUNDS_INVALID");
  assert.equal(codes(capturePolicyFromIdentity(identity, [])), "TARGET_BOUNDS_INVALID");

  const scope = buildAuthorizeScope(identity);
  assert.equal(scope.ok, true);
  if (!scope.ok) return;
  assert.deepEqual(scope.scope.capturePolicy, whole.policy);
  assert.equal(JSON.stringify(scope.scope).includes(identity.executableSha256), false, "the digest is host-derived and absent from the authorize JSON");
});

test("authorize scope has the exact shape and refuses forbidden fields/operations", async () => {
  const identity = await resolvedIdentity();
  const scope = buildAuthorizeScope(identity, { data: ["visible-window-text"], regions: [{ x: 120, y: 140, width: 40, height: 30 }] });
  assert.equal(scope.ok, true);
  if (!scope.ok) return;
  assert.deepEqual(Object.keys(scope.scope), ["appId", "executable", "processId", "processStartTime", "data", "origins", "operations", "capturePolicy", "lifetimeMs"]);
  assert.equal(scope.scope.processStartTime, TICKS);
  assert.deepEqual(scope.scope.origins, []);
  assert.deepEqual(scope.scope.operations, ["observe", "capture", "type"]);
  assert.equal(codes(buildAuthorizeScope(identity, { operations: ["shell"] })), "TARGET_RECORD_INVALID");
  assert.equal(codes(buildAuthorizeScope(identity, { operations: ["configuration"] })), "TARGET_RECORD_INVALID");
  assert.equal(codes(buildAuthorizeScope(identity, { operations: ["observe", "observe"] })), "TARGET_RECORD_INVALID");
  assert.equal(codes(buildAuthorizeScope(identity, { origins: ["javascript:alert(1)"] })), "TARGET_RECORD_INVALID");
  assert.equal(codes(buildAuthorizeScope(identity, { origins: ["https://user:pass@fixture.test"] })), "TARGET_RECORD_INVALID");
  assert.equal(codes(buildAuthorizeScope(identity, { data: [] })), "TARGET_RECORD_INVALID");
  assert.equal(codes(buildAuthorizeScope(identity, { lifetimeMs: 10 })), "TARGET_RECORD_INVALID");
  assert.equal(codes(buildAuthorizeScope(identity, { operations: ["type"] })), "OK");
});

test("identity-record validation refuses unknown fields and tampered values", async () => {
  const identity = await resolvedIdentity();
  const validated = validateTargetIdentityRecord(identity);
  assert.equal(validated.ok, true);
  assert.equal(codes(validateTargetIdentityRecord({ ...identity, executableSha256: "A".repeat(64) })), "TARGET_RECORD_INVALID");
  assert.equal(codes(validateTargetIdentityRecord({ ...identity, windowHandle: "0" })), "TARGET_WINDOW_HANDLE_INVALID");
  assert.equal(codes(validateTargetIdentityRecord({ ...identity, bounds: { ...identity.bounds, dpiX: 0 } })), "TARGET_DPI_INVALID");
  assert.equal(codes(validateTargetIdentityRecord({ ...identity, secret: "leak" })), "TARGET_RECORD_INVALID");
  assert.equal(codes(validateTargetIdentityRecord({ ...identity, processStartTime: "0" })), "TARGET_RECORD_INVALID");
  assert.equal(codes(validateTargetIdentityRecord(null)), "TARGET_RECORD_INVALID");
});

test("the inline named PowerShell probe runs and refuses a windowless process honestly", async () => {
  // This is the only test that executes the real host probe. A windowless process (the test
  // runner) must be refused, which also proves the inline Add-Type/EnumWindows script compiles
  // and returns parseable JSON. No window, helper or effect is touched.
  const result = await resolveTargetIdentity({ processId: process.pid });
  assert.equal(result.ok, false);
  if (result.ok) return;
  if (process.platform === "win32") assert.ok(["TARGET_WINDOW_MISSING", "TARGET_NOT_FOUND"].includes(result.code), result.code);
  else assert.equal(result.code, "TARGET_PROBE_UNAVAILABLE");
});

test("human-confirmation path: deny issues nothing, grant binds the exact target and capture policy", async () => {
  const identity = await resolvedIdentity();
  const scope = buildAuthorizeScope(identity, { regions: [{ x: 120, y: 140, width: 40, height: 30 }] });
  assert.equal(scope.ok, true);
  if (!scope.ok) return;
  const task = { rootId: "root", taskId: "task", attemptId: "attempt", sessionId: "session", environmentId: "test-env" };
  const request = { ...scope.scope, task, environmentId: "test-env", provider: "provider-a", model: "vision-a" } as Record<string, unknown>;
  const prompts: any[] = [];
  const denied = new AppPilotConsentAuthority({ async confirm(prompt) { prompts.push(prompt); return false; } }, createAppPilotRoleCeiling(() => true));
  const refused = await denied.requestHumanGrant(request as never);
  assert.equal(refused.granted, false);
  assert.equal(refused.reason, "HUMAN_CONFIRMATION_REQUIRED");
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].scope.capturePolicy.windowHandle, identity.windowHandle);
  assert.deepEqual(prompts[0].scope.capturePolicy.bounds, identity.bounds);
  assert.match(prompts[0].message, new RegExp(`exact HWND ${identity.windowHandle}`));

  const granted = new AppPilotConsentAuthority({ async confirm() { return true; } }, createAppPilotRoleCeiling(() => true));
  const accepted = await granted.requestHumanGrant(request as never);
  assert.equal(accepted.granted, true);
  assert.deepEqual(granted.approvedCapturePolicy(accepted.handle!), { windowHandle: identity.windowHandle, bounds: identity.bounds, regions: [{ x: 120, y: 140, width: 40, height: 30 }], coverage: "human-defined-app-regions" });
});
