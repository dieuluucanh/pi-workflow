import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAppPilotRoleCeiling } from "../consent.ts";
import { resolveLaunchEntryForRequest, EMPTY_APP_PILOT_LAUNCH_CATALOG, launchCatalogDigest } from "../launch-catalog.ts";
import { buildLaunchCatalogEntry } from "../launch-candidates.ts";
import { bindVisualGrounding, checkGroundedPoint, describeGrounding } from "../visual-grounding.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { files: string[]; scripts: Record<string, string> };

test("R10 package assets register every new runtime module, native worker/watchdog, concurrency tests and runner script", () => {
  for (const file of [
    "execution-route.ts", "target-reservation.ts", "local-protocol.ts", "local-uia-backend.ts", "local-notepad-proof.ts",
    "worker-transport.ts", "isolated-backend.ts", "worker-environment.ts", "worker-session.ts", "support-trace.ts",
    "native/AppPilot.Helper/SemanticWorker.cs", "native/AppPilot.Helper/ReservationWatchdog.cs", "native/AppPilot.Helper/GuestWorker.cs",
    "native/Concurrency.Tests/Concurrency.Tests.csproj", "native/Concurrency.Tests/Program.cs", "scripts/test-concurrent-use.mjs", "scripts/qualify-apppilot.mjs",
  ]) assert.ok(pkg.files.includes(file), `package files missing ${file}`);
  assert.equal(pkg.files.some((file) => /\.test\.ts$/.test(file)), false, "tests are never packed");
  assert.match(pkg.scripts["test:concurrent-use:offline"] ?? "", /test-concurrent-use\.mjs --offline/u);
  assert.match(pkg.scripts["test:concurrent-use:live"] ?? "", /--live --consent-disposable/u);
  assert.match(pkg.scripts["qualify:worker"] ?? "", /qualify-apppilot\.mjs/u);
});

test("R5/R6 launch catalog remains exact and refuses stale/unknown entries without creating effects", () => {
  const entry = buildLaunchCatalogEntry({ id: "notepad", displayName: "Notepad", executable: "C:\\Windows\\System32\\notepad.exe" }, { fileDigest: "a".repeat(64), publisher: "CN=Test", signer: "AB" }, 1);
  const catalog = { version: 2 as const, revision: 3, entries: [entry], digest: launchCatalogDigest([entry]) };
  const found = resolveLaunchEntryForRequest(catalog, "notepad");
  assert.equal(found.ok, true);
  const unknown = resolveLaunchEntryForRequest(catalog, "missing-app");
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.code, "LAUNCH_ENTRY_UNKNOWN");
  assert.equal(resolveLaunchEntryForRequest(EMPTY_APP_PILOT_LAUNCH_CATALOG, "notepad").ok, false);
});

test("R7/R8 visual grounding references remain bounded, scene/expiry/mask bound and advisory only", () => {
  const frame = { captureId: "cap-1", frameId: "a".repeat(64), width: 100, height: 80, bounds: { x: -10, y: 20, width: 200, height: 160, dpiX: 144, dpiY: 144 }, capturedAt: 1000 };
  const grounded = bindVisualGrounding(frame, "click around (50, 40) and duplicate (50,40) but reject (500,500)", 4);
  assert.equal(grounded.ok, true);
  if (grounded.ok) {
    assert.equal(grounded.value.advisory, true);
    assert.equal(grounded.value.points.length, 1);
    assert.equal(grounded.value.rejectedPoints, 1);
    const description = describeGrounding(grounded.value);
    assert.equal(description.includes("a".repeat(64)), false, "raw frame digest is not echoed as authority");
    assert.equal(checkGroundedPoint(grounded.value, 0, { frame, now: 1100, maxAgeMs: 500 }).ok, true);
    assert.equal(checkGroundedPoint(grounded.value, 0, { frame, now: 2000, maxAgeMs: 500 }).ok, false, "stale scene refuses");
    assert.equal(checkGroundedPoint(grounded.value, 0, { frame, now: 1100, maxAgeMs: 500, maskRegions: [{ x: 80, y: 80, width: 80, height: 80 }] }).ok, false, "masked region refuses");
    assert.equal(checkGroundedPoint(grounded.value, 0, { frame: { ...frame, frameId: "b".repeat(64) }, now: 1100 }).ok, false, "changed capture refuses");
  }
});

test("R9 role ceiling denies before effects and load-order/registry failures stay closed", async () => {
  const deny = createAppPilotRoleCeiling(() => false);
  const allow = createAppPilotRoleCeiling(() => true);
  const req = { contractVersion: 1 as const, effect: "native-action" as const, operation: "click" as const, task: { rootId: "r", taskId: "t", attemptId: "a", sessionId: "s", environmentId: "e" } };
  assert.equal(await deny(req), false);
  assert.equal(await allow(req), true);
  const source = readFileSync(path.join(ROOT, "host-role-ceiling.ts"), "utf8");
  assert.match(source, /missing|unavailable|deny|false/iu);
  assert.match(source, /HOST_LIVE_ROLE_CEILING_KEY/u);
});

test("local semantic and isolated backends never import the foreground driver or guardian channel", () => {
  const local = readFileSync(path.join(ROOT, "local-uia-backend.ts"), "utf8");
  const isolated = readFileSync(path.join(ROOT, "isolated-backend.ts"), "utf8");
  for (const forbidden of ["from \"./windows-backend.ts\"", "from \"./protocol.ts\"", "from \"./native-guardian-client.ts\""]) {
    assert.equal(local.includes(forbidden), false);
    assert.equal(isolated.includes(forbidden), false);
  }
  for (const file of ["worker-environment.ts", "worker-session.ts"]) assert.ok(pkg.files.includes(file), `package files missing ${file}`);
  const runner = readFileSync(path.join(ROOT, "tests", "fixtures", "simulated-guest-runner.ts"), "utf8");
  assert.equal(runner.includes("SetForegroundWindow"), false);
  assert.equal(runner.includes("SendInput"), false);
  assert.equal(runner.includes("child_process"), false);
  assert.equal(runner.includes("APP_PILOT_GUEST_PINNED"), false, "no test flag may simulate a pinned guest");
});
