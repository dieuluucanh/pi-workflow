/** Row 4: the test-only Notepad smoke harness and authorize-JSON printer.
 * Both scripts are spawned as real child processes (never imported), so the test observes the
 * exact stdout/exit contract a human would see. The live path is never executed: every live
 * invocation refuses before the helper or an effect because stdin is not a TTY/there is no target. */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../../..");
const SMOKE = path.join(ROOT, "scripts", "app-pilot-notepad-smoke.mjs");
const PRINTER = path.join(ROOT, "scripts", "app-pilot-authorize-json.mjs");
const TICKS = "638000000000000000";
const ISO = "2026-12-07T00:00:00.000Z";

const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-smoke-harness-"));
const EXE = path.join(dir, "fixture-target.exe");
const BYTES = Buffer.from("MZ app-pilot smoke harness fixture", "utf8");
const DIGEST = createHash("sha256").update(BYTES).digest("hex");
await writeFile(EXE, BYTES);
const identity = {
  version: 2, identityKind: "win32", identityDigestKind: "win32-sha256", processId: 4242, processStartTime: TICKS, processStartIso: ISO,
  executable: EXE, executableSha256: DIGEST, windowHandle: "132456",
  bounds: { x: 100, y: 120, width: 800, height: 600, dpiX: 96, dpiY: 96 },
  capturedAtUtcTicks: TICKS,
};
const identityFile = path.join(dir, "identity.json");
await writeFile(identityFile, `${JSON.stringify(identity, null, 2)}\n`);
after(() => rm(dir, { recursive: true, force: true }));

function run(script: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script, ...args], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
      windowsHide: true,
    });
    // A pipe (never a TTY) keeps the live confirmation path in its honest refusal branch.
    child.stdin.end();
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function json(result: { stdout: string }): any {
  return JSON.parse(result.stdout);
}

test("smoke --dry-run carries the non-production/durability-bypass/journal-omitted label and attempts nothing", async () => {
  const result = await run(SMOKE, ["--dry-run"]);
  assert.equal(result.code, 0, result.stderr);
  const report = json(result);
  assert.equal(report.harness, "app-pilot-notepad-smoke");
  assert.equal(report.production, false);
  assert.equal(report.nonProduction, true);
  assert.equal(report.durabilityBypass, true);
  assert.equal(report.durability, "bypass");
  assert.equal(report.journal, "omitted");
  assert.match(report.durabilityReason, /journal deliberately omitted/);
  assert.equal(report.mode, "dry-run");
  assert.equal(report.live, "not-run");
  assert.equal(report.helperSpawned, false);
  assert.equal(report.humanPrompted, false);
  assert.equal(report.effectsAttempted, false);
  assert.deepEqual(report.plannedSteps, ["observe", "capture", "type", "report", "stop"]);
  assert.equal(report.prerequisites.target, "not-requested-in-dry-run");
});

test("smoke --dry-run fails honestly when the packaged helper is absent", async () => {
  const result = await run(SMOKE, ["--dry-run", "--helper", path.join(dir, "missing-helper.exe")]);
  assert.equal(result.code, 4);
  const report = json(result);
  assert.equal(report.prerequisites.helper, false);
  assert.equal(report.effectsAttempted, false);
});

test("live smoke without a target fails honestly before any probe/confirmation/effect", async () => {
  const result = await run(SMOKE, []);
  assert.equal(result.code, 2);
  const report = json(result);
  assert.equal(report.code, "HARNESS_USAGE");
  assert.match(report.message, /requires --pid, --exe or --identity/);
  assert.equal(report.production, false);
});

test("live smoke with a verified identity refuses absent human confirmation and never starts the helper", async () => {
  const result = await run(SMOKE, ["--identity", identityFile]);
  assert.equal(result.code, 5, result.stdout);
  const report = json(result);
  assert.equal(report.code, "HUMAN_CONFIRMATION_UNAVAILABLE");
  assert.equal(report.nonProduction, true);
  assert.equal(report.durabilityBypass, true);
  assert.equal(report.journal, "omitted");
  assert.equal(report.helperSpawned, false);
  assert.equal(report.humanPrompted, false);
  assert.equal(report.effectsAttempted, false);
  assert.equal(report.target.executableSha256, DIGEST);
});

test("live smoke refuses a tampered supplied identity digest", async () => {
  const tampered = path.join(dir, "tampered-identity.json");
  await writeFile(tampered, `${JSON.stringify({ ...identity, executableSha256: "b".repeat(64) }, null, 2)}\n`);
  const result = await run(SMOKE, ["--identity", tampered]);
  assert.equal(result.code, 3);
  assert.equal(json(result).code, "TARGET_DIGEST_MISMATCH");
});

test("smoke source constructs the runtime without journalDirectory and guards the bypass", async () => {
  const source = await readFile(SMOKE, "utf8");
  assert.doesNotMatch(source, /journalDirectory\s*:/);
  assert.match(source, /journal\.supplied !== false/);
  assert.match(source, /createHumanConfirm/);
  assert.match(source, /process\.stdin\.isTTY/);
  assert.doesNotMatch(source, /case "--yes"|autoConfirm\s*[:=]/);
});

test("authorize printer in temp/dry-run mode prints the exact scope and a sealable plan fixture", async () => {
  const result = await run(PRINTER, ["--identity", identityFile, "--dry-run"]);
  assert.equal(result.code, 0, result.stderr);
  const output = json(result);
  assert.equal(output.production, false);
  assert.equal(output.nonProduction, true);
  assert.equal(output.secretsIncluded, false);
  assert.equal(output.executableDigestInAuthorizeJson, false);
  assert.equal(output.mode, "dry-run");
  assert.deepEqual(Object.keys(output.authorize), ["appId", "executable", "processId", "processStartTime", "data", "origins", "operations", "capturePolicy", "lifetimeMs"]);
  assert.equal(output.authorize.processStartTime, TICKS);
  assert.equal(output.authorize.processId, 4242);
  assert.equal(JSON.stringify(output.authorize).includes(DIGEST), false);
  assert.deepEqual(output.capturePolicyBounds, identity.bounds);
  assert.deepEqual(output.authorize.capturePolicy.bounds, identity.bounds);
  assert.match(output.command, /^\/app-pilot authorize \{/);
  assert.equal(output.plan.proposal.target.executableDigest, DIGEST);
  assert.match(output.plan.revisionKey, /^notepad-smoke-plan@r1#sha256:[a-f0-9]{64}$/u);
});

test("authorize printer refuses a tampered identity digest", async () => {
  const tampered = path.join(dir, "printer-tampered.json");
  await writeFile(tampered, `${JSON.stringify({ ...identity, executableSha256: "c".repeat(64) }, null, 2)}\n`);
  const result = await run(PRINTER, ["--identity", tampered, "--dry-run"]);
  assert.equal(result.code, 5);
  assert.equal(json(result).code, "TARGET_DIGEST_MISMATCH");
});
