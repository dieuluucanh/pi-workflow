/**
 * Qualification executable contract tests. The script is the separate consent-gated
 * qualification path: it accepts only the built-in synthetic journey, never accepts
 * model commands or arbitrary targets, works without a route manifest and never
 * installs production permission automatically.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "qualify-apppilot.mjs");

function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8", env: { ...process.env, ...env } });
  let json: any = null;
  try { json = JSON.parse(result.stdout); } catch { /* usage/help output */ }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json };
}

function writeEnvConfig(root: string, env: Record<string, unknown>) {
  const file = path.join(root, "runtime", "app-pilot", "worker-environments.json");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: 1, schema: "apppilot-worker-environments-v1", environments: [env] }));
  return file;
}

function workerEnv(overrides: Record<string, unknown> = {}) {
  return {
    id: "guest-env-1", enabled: true,
    executable: path.join(os.tmpdir(), "AppPilot.Guest.exe"), args: [],
    pinnedWorkerDigest: "a".repeat(64), expectedPackageDigest: "b".repeat(64),
    channelKeyHex: "c".repeat(64),
    hostBuild: "d".repeat(64), workerBuild: "d".repeat(64), os: "win32-x64",
    controlClass: "window", controlVersion: "1", exclusionMethod: "worker-isolation",
    evidenceRevision: "ev-qual-1", observedAt: Date.now(),
    ...overrides,
  };
}

test("qualification executable accepts only the built-in journey and requires explicit consent", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Fixed built-in synthetic journey only/u);
  const forbidden = run(["--consent-disposable", "--app", "notepad"]);
  assert.equal(forbidden.status, 2);
  assert.match(forbidden.json.code, /FORBIDDEN_ARGUMENT/u);
  assert.equal(forbidden.json.liveEffects, false);
  const unknown = run(["--consent-disposable", "--production"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.json.code, /FORBIDDEN_ARGUMENT|UNKNOWN_ARGUMENT/u);

  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-qual-consent-"));
  try {
    writeEnvConfig(root, workerEnv());
    // --check is passive and validates the closed operator config without connecting.
    const check = run(["--check", "--agent-dir", root]);
    assert.equal(check.status, 0, check.stdout + check.stderr);
    assert.equal(check.json.status, "ready");
    assert.equal(check.json.liveEffects, false);
    assert.equal(check.json.qualificationManifestInstalled, false);
    // Without APP_PILOT_LIVE_UI_CONSENT no live journey is attempted even with --consent-disposable.
    const noConsent = run(["--consent-disposable", "--agent-dir", root]);
    assert.equal(noConsent.status, 2);
    assert.equal(noConsent.json.code, "QUALIFICATION_CONSENT_REQUIRED");
    assert.equal(existsSync(path.join(root, "runtime", "app-pilot", "route-qualification.json")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("qualification executable reports explicit untested status when no worker environment is configured", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-qual-empty-"));
  try {
    const result = run(["--agent-dir", root, "--consent-disposable"], { APP_PILOT_LIVE_UI_CONSENT: "1" });
    assert.equal(result.status, 3);
    assert.equal(result.json.status, "untested");
    assert.equal(result.json.code, "QUALIFICATION_UNTESTED_WORKER_UNAVAILABLE");
    assert.equal(result.json.liveEffects, false);
    assert.ok(Array.isArray(result.json.nextSteps) && result.json.nextSteps.length >= 2);
    assert.equal(existsSync(path.join(root, "runtime", "app-pilot", "route-qualification.json")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }

  const badRoot = mkdtempSync(path.join(os.tmpdir(), "app-pilot-qual-bad-"));
  try {
    writeEnvConfig(badRoot, workerEnv({ pinnedWorkerDigest: "not-hex" }));
    const bad = run(["--agent-dir", badRoot, "--check"]);
    assert.equal(bad.status, 3);
    assert.equal(bad.json.status, "untested");
    assert.match(bad.json.code, /WORKER_CONFIG/u);
  } finally { rmSync(badRoot, { recursive: true, force: true }); }
});

test("qualification executable drives the real pinned native worker, refuses missing fixture catalog and never installs a manifest", async (t) => {
  const exe = path.join(ROOT, "native", "AppPilot.Helper", "bin", "Debug", "net10.0-windows", "AppPilot.Helper.exe");
  const dll = path.join(ROOT, "native", "AppPilot.Helper", "bin", "Debug", "net10.0-windows", "AppPilot.Helper.dll");
  if (!existsSync(exe) || !existsSync(dll)) { t.skip("native debug guest worker not built in this checkout"); return; }
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-qual-native-"));
  try {
    writeEnvConfig(root, workerEnv({
      executable: exe, args: ["--guest-worker"],
      pinnedWorkerDigest: createHash("sha256").update(readFileSync(exe)).digest("hex"),
      expectedPackageDigest: createHash("sha256").update(readFileSync(dll)).digest("hex"),
    }));
    const result = run(["--agent-dir", root, "--consent-disposable", "--timeout-ms", "6000"], { APP_PILOT_LIVE_UI_CONSENT: "1" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(result.json.status, "failed");
    assert.equal(result.json.code, "TARGET_NOT_IN_CATALOG", "built-in fixture app is absent from the operator guest catalog");
    assert.equal(result.json.qualificationManifestInstalled, false);
    assert.equal(result.json.modelCommandsAccepted, false);
    assert.equal(result.json.builtInJourney, true);
    assert.ok(result.json.cleanup, "cleanup path ran after launch refusal");
    assert.equal(existsSync(path.join(root, "runtime", "app-pilot", "route-qualification.json")), false);
    const steps = result.json.steps as any[];
    assert.equal(steps[0].name, "preflight");
    assert.equal(steps[0].ok, true);
    assert.equal(steps[1].name, "launch");
    assert.equal(steps[1].ok, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
