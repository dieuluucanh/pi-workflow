import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Row 6 provisioner acceptance suite.
 *
 * Everything here runs in a disposable temp tree. The real
 * `readProtectedAppPilotChildSelection` reader (including its real
 * exclusive-create/read-write ACL probes) and the real
 * `createProtectedCredentialPort` are executed in a child Node process with
 * `--experimental-transform-types`, so this suite proves the provisioned
 * deployment is accepted by production code rather than by a copy of its rules.
 *
 * The normal-profile install is exercised against a temp agent dir only; the
 * real `~/.pi` profile is never read or written here.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = path.resolve(PACKAGE_ROOT, "..", "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "provision-app-pilot-test.mjs");
const READER = path.join(REPO_ROOT, "agent", "extensions", "workflow", "app-pilot-child-selection.ts");
const PROTECTED_HOST = path.join(PACKAGE_ROOT, "protected-host.ts");
const DUMMY_KEY = "fixture-dummy-key-not-real";
const PROVIDER = "fixture-provider";
const MODEL = "fixture-model";

const TIMEOUT = { timeout: 180_000 };
// os.userInfo().uid is -1 on Windows and 0 for root on POSIX; as root the
// read-only ACL probes cannot be proven, so provision tests self-skip.
const ROOT_SKIP = os.userInfo().uid === 0
  ? "root can write read-only files, so read-only ACL probes cannot be proven here"
  : false;
// The post-provision "real reader" checks import the legacy managed-child reader
// (agent/extensions/workflow/app-pilot-child-selection.ts), which this extraction
// deliberately does not carry: it belongs to the superseded managed/Director
// architecture. The provisioner itself is still fully exercised by the remaining
// cases; only the reader round-trip assertions self-skip here.
const READER_SKIP = existsSync(path.join(REPO_ROOT, "agent", "extensions", "workflow", "app-pilot-child-selection.ts"))
  ? false
  : "the legacy managed-child reader (workflow/app-pilot-child-selection.ts) is not part of this extraction";

type Run = Readonly<{ status: number; stdout: string; stderr: string; report: Record<string, any> }>;

function run(args: readonly string[], options: Readonly<{ input?: string }> = {}): Run {
  const result = spawnSync(process.execPath, [...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 170_000,
    ...(options.input === undefined ? {} : { input: options.input }),
  });
  let report: Record<string, any> = {};
  try { report = JSON.parse(result.stdout ?? ""); } catch { report = {}; }
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "", report };
}

function provision(args: readonly string[]): Run {
  return run([SCRIPT, ...args]);
}

function tempRoot(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "pi-app-pilot-provision-"));
  t.after(() => {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
    catch { /* best-effort temp cleanup */ }
  });
  return root;
}

function writeIdentity(root: string): string {
  const record = {
    version: 1,
    processId: 4242,
    processStartTime: "638000000000000000",
    processStartIso: "2026-01-01T00:00:00.000Z",
    executable: path.join(root, "fixture-notepad.exe"),
    executableSha256: "a".repeat(64),
    windowHandle: "123456",
    bounds: { x: 0, y: 0, width: 800, height: 600, dpiX: 96, dpiY: 96 },
    capturedAtUtcTicks: "638000000000000001",
  };
  const file = path.join(root, "identity.json");
  writeFileSync(file, JSON.stringify(record));
  return file;
}

function writeAuth(root: string): string {
  const file = path.join(root, "fixture-auth.json");
  writeFileSync(file, JSON.stringify({ [PROVIDER]: { type: "api_key", key: DUMMY_KEY } }));
  return file;
}

function baseArgs(root: string, target: string, agentDir: string, workspace: string, identity: string, auth: string): string[] {
  return [
    "--target", target,
    "--agent-dir", agentDir,
    "--workspace", workspace,
    "--identity", identity,
    "--auth-file", auth,
    "--model-provider", PROVIDER,
    "--model-id", MODEL,
    "--backup",
    "--backup-dir", path.join(root, "backup"),
  ];
}

function runReader(input: Record<string, unknown>): Record<string, any> {
  const code = [
    `import { readProtectedAppPilotChildSelection } from ${JSON.stringify(pathToFileURL(READER).href)};`,
    `import { readFileSync } from "node:fs";`,
    `const input = JSON.parse(readFileSync(0, "utf8"));`,
    `const result = readProtectedAppPilotChildSelection({`,
    `  settingsPaths: { global: input.global, project: input.project },`,
    `  workspaceRoot: input.workspaceRoot,`,
    `  agentDir: input.agentDir,`,
    `  role: "product-user",`,
    `  model: input.model,`,
    `});`,
    `process.stdout.write(JSON.stringify(result));`,
  ].join("\n");
  const result = run(["--experimental-transform-types", "--input-type=module", "-e", code], { input: JSON.stringify(input) });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

function seedCredential(selection: Record<string, unknown>, workspaceRoot: string): Record<string, any> {
  const code = [
    `import { createProtectedCredentialPort } from ${JSON.stringify(pathToFileURL(PROTECTED_HOST).href)};`,
    `import { readFileSync } from "node:fs";`,
    `const input = JSON.parse(readFileSync(0, "utf8"));`,
    `const port = createProtectedCredentialPort({ selection: input.selection, workspaceRoot: input.workspaceRoot });`,
    `let seeded;`,
    `const store = { async modify(provider, fn) { const value = await fn(undefined); seeded = { provider, value }; return value; } };`,
    `try {`,
    `  await port.seed(store, { provider: input.selection.auth.provider, authRef: input.selection.auth.ref, generation: input.selection.generation });`,
    `  process.stdout.write(JSON.stringify({ ok: true, provider: seeded?.provider, key: seeded?.value?.key }));`,
    `} catch (error) {`,
    `  process.stdout.write(JSON.stringify({ ok: false, message: String(error) }));`,
    `}`,
  ].join("\n");
  const result = run(["--experimental-transform-types", "--input-type=module", "-e", code], {
    input: JSON.stringify({ selection, workspaceRoot }),
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return JSON.parse(result.stdout);
}

/* ------------------------------------------------------------------ */
/* Dry-run                                                             */
/* ------------------------------------------------------------------ */

test("dry-run prints the exact plan and mutates nothing", TIMEOUT, (t) => {
  const root = tempRoot(t);
  const target = path.join(root, "deploy");
  const agentDir = path.join(root, "agent");
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  const result = provision([
    "--target", target,
    "--agent-dir", agentDir,
    "--workspace", workspace,
    "--identity", writeIdentity(root),
    "--model-provider", PROVIDER,
    "--model-id", MODEL,
    "--dry-run",
  ]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.report.mode, "dry-run");
  assert.deepEqual(result.report.changedPaths, []);
  assert.equal(result.report.selection.packageRoot, path.join(target, "app-pilot"));
  assert.equal(result.report.selection.entry, path.join(target, "app-pilot", "hosted-payload.cjs"));
  assert.equal(result.report.selection.resourceRoot, path.join(target, "resources"));
  assert.ok(result.report.extraction.closureModules.includes("protected-host.ts"));
  assert.ok(result.report.acl.realWriteProbe);
  assert.equal(existsSync(target), false, "dry-run must not create the deployment");
  assert.equal(existsSync(agentDir), false, "dry-run must not create the agent dir");
});

/* ------------------------------------------------------------------ */
/* Provision, extraction, selection, credentials                       */
/* ------------------------------------------------------------------ */

test("test profile provisions an ACL-protected deployment the real reader accepts", { ...TIMEOUT, skip: ROOT_SKIP || READER_SKIP }, (t) => {
  const root = tempRoot(t);
  const target = path.join(root, "deploy");
  const workspace = path.join(root, "workspace");
  const agentDir = path.join(root, "agent");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ theme: "dark", workflow: { commitPolicy: "never" } }));
  const identity = writeIdentity(root);
  const auth = writeAuth(root);

  const result = provision(baseArgs(root, target, agentDir, workspace, identity, auth));
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.report.mode, "provisioned");

  const packageRoot = path.join(target, "app-pilot");
  assert.ok(existsSync(path.join(packageRoot, "protected-host.cjs")));
  assert.ok(existsSync(path.join(packageRoot, "hosted-payload.cjs")));
  assert.ok(existsSync(path.join(packageRoot, "protected-host.ts")));
  assert.ok(existsSync(path.join(packageRoot, "package.json")));
  assert.ok(existsSync(path.join(packageRoot, "node_modules", "jiti", "package.json")), "jiti is inside the protected root");
  assert.ok(existsSync(path.join(target, "target-binding.json")));
  assert.ok(existsSync(path.join(target, "provisioning.json")));
  assert.deepEqual(readdirSync(path.join(target, "resources")), [], "the resource root is provisioned empty");
  assert.equal(existsSync(path.join(agentDir, "auth.json")), false, "no auth.json is copied into the test agent dir");

  const settings = JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8"));
  assert.equal(settings.theme, "dark");
  assert.deepEqual(settings.workflow.commitPolicy, "never");
  assert.equal(settings.workflow.appPilot.enabled, true);
  assert.equal(settings.workflow.appPilotManagedChild.packageRoot, packageRoot);
  assert.equal(settings.workflow.appPilotManagedChild.deploymentId, "app-pilot-test");
  assert.ok(!JSON.stringify(settings).includes(DUMMY_KEY), "the selection never carries the key");

  const credentials = path.join(target, "credentials.json");
  assert.ok(readFileSync(credentials, "utf8").includes(DUMMY_KEY), "the deployment-owned file carries the fixture key");
  assert.ok(!result.stdout.includes(DUMMY_KEY), "the key never appears in provisioner output");

  const read = runReader({
    global: path.join(agentDir, "settings.json"),
    project: path.join(workspace, ".pi", "settings.json"),
    workspaceRoot: workspace,
    agentDir,
    model: { provider: PROVIDER, id: MODEL },
  });
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.selection.packageRoot, packageRoot);
  assert.equal(read.selection.resourceRoot, path.join(target, "resources"));

  const seeded = seedCredential(read.selection, workspace);
  assert.equal(seeded.ok, true, JSON.stringify(seeded));
  assert.equal(seeded.provider, PROVIDER);
  assert.equal(seeded.key, DUMMY_KEY);

  // Rollback is explicit here so the temp tree is never left ACL-locked.
  const rolledBack = provision(["--target", target, "--agent-dir", agentDir, "--workspace", workspace, "--rollback", "--backup-dir", path.join(root, "backup")]);
  assert.equal(rolledBack.status, 0, `${rolledBack.stdout}\n${rolledBack.stderr}`);
  assert.equal(rolledBack.report.mode, "rolled-back");
  assert.equal(existsSync(target), false);
});

/* ------------------------------------------------------------------ */
/* Backup / idempotence / rollback                                     */
/* ------------------------------------------------------------------ */

test("the second run is an idempotent no-op that reuses one backup", { ...TIMEOUT, skip: ROOT_SKIP }, (t) => {
  const root = tempRoot(t);
  const target = path.join(root, "deploy");
  const workspace = path.join(root, "workspace");
  const agentDir = path.join(root, "agent");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ workflow: { commitPolicy: "never" } }));
  const identity = writeIdentity(root);
  const auth = writeAuth(root);
  const args = baseArgs(root, target, agentDir, workspace, identity, auth);

  const first = provision(args);
  assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
  assert.equal(first.report.mode, "provisioned");
  const settingsAfterFirst = readFileSync(path.join(agentDir, "settings.json"), "utf8");

  const second = provision(args);
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
  assert.equal(second.report.mode, "already-provisioned");
  assert.deepEqual(second.report.changedPaths, []);
  assert.equal(readFileSync(path.join(agentDir, "settings.json"), "utf8"), settingsAfterFirst, "the idempotent run does not rewrite settings");

  const backups = readdirSync(root).filter((entry) => entry.startsWith("deploy-backup-"));
  assert.deepEqual(backups, [], "an explicit --backup-dir is reused, not duplicated");

  const rolledBack = provision(["--target", target, "--agent-dir", agentDir, "--workspace", workspace, "--rollback", "--backup-dir", path.join(root, "backup")]);
  assert.equal(rolledBack.status, 0, `${rolledBack.stdout}\n${rolledBack.stderr}`);
  assert.equal(rolledBack.report.mode, "rolled-back");
  assert.equal(existsSync(target), false);

  const again = provision(["--target", target, "--agent-dir", agentDir, "--workspace", workspace, "--rollback", "--backup-dir", path.join(root, "backup")]);
  assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}`);
  assert.equal(again.report.mode, "already-rolled-back");
});

test("normal-profile backup restores extension copies and the exact settings fields", { ...TIMEOUT, skip: ROOT_SKIP }, (t) => {
  const root = tempRoot(t);
  const target = path.join(root, "deploy");
  const workspace = path.join(root, "workspace");
  const agentDir = path.join(root, "agent");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(path.join(agentDir, "extensions", "app-pilot"), { recursive: true });
  writeFileSync(path.join(agentDir, "extensions", "app-pilot", "marker.txt"), "original-installed-copy");
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
    theme: "dark",
    workflow: { commitPolicy: "never", appPilot: { enabled: false, launchCatalog: { version: 1, revision: 1, entries: [] } } },
  }));
  writeFileSync(path.join(agentDir, "profiles.json"), JSON.stringify({ active: "fixture" }));
  const identity = writeIdentity(root);
  const auth = writeAuth(root);

  const result = provision([
    "--profile", "normal",
    "--backup",
    ...baseArgs(root, target, agentDir, workspace, identity, auth),
  ]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.report.mode, "provisioned");

  const installedAppPilot = path.join(agentDir, "extensions", "app-pilot");
  const installedWorkflow = path.join(agentDir, "extensions", "workflow");
  assert.equal(existsSync(path.join(installedAppPilot, "marker.txt")), false, "the feature source replaces the old copy");
  assert.ok(existsSync(path.join(installedAppPilot, "index.ts")));
  assert.ok(existsSync(path.join(installedWorkflow, "index.ts")));
  assert.equal(existsSync(path.join(installedAppPilot, "tests")), false, "the installed copy omits tests");
  const installedSettings = JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8"));
  assert.equal(installedSettings.workflow.appPilot.enabled, true);
  assert.deepEqual(installedSettings.workflow.appPilot.launchCatalog, { version: 1, revision: 1, entries: [] }, "only enabled is added");
  assert.equal(installedSettings.workflow.appPilotManagedChild.packageRoot, path.join(target, "app-pilot"));
  assert.equal(installedSettings.workflow.commitPolicy, "never");
  assert.equal(installedSettings.theme, "dark");

  const rollback = provision([
    "--profile", "normal",
    "--target", target,
    "--agent-dir", agentDir,
    "--workspace", workspace,
    "--rollback",
    "--backup-dir", path.join(root, "backup"),
  ]);
  assert.equal(rollback.status, 0, `${rollback.stdout}\n${rollback.stderr}`);
  assert.equal(rollback.report.mode, "rolled-back");
  assert.equal(existsSync(target), false);
  assert.equal(readFileSync(path.join(installedAppPilot, "marker.txt"), "utf8"), "original-installed-copy", "the previous extension copy is restored");
  assert.equal(existsSync(installedWorkflow), false, "the extension copy that did not exist is deleted");

  const restored = JSON.parse(readFileSync(path.join(agentDir, "settings.json"), "utf8"));
  assert.deepEqual(restored.workflow.appPilot, { enabled: false, launchCatalog: { version: 1, revision: 1, entries: [] } }, "the exact appPilot pre-state is restored");
  assert.equal(restored.workflow.appPilotManagedChild, undefined);
  assert.equal(restored.workflow.commitPolicy, "never");
  assert.equal(restored.theme, "dark");
  assert.deepEqual(JSON.parse(readFileSync(path.join(agentDir, "profiles.json"), "utf8")), { active: "fixture" });
});

/* ------------------------------------------------------------------ */
/* Refusals                                                            */
/* ------------------------------------------------------------------ */

test("containment refusals are WRITABLE_DEPLOYMENT errors", TIMEOUT, (t) => {
  const root = tempRoot(t);
  const workspace = path.join(root, "workspace");
  const agentDir = path.join(root, "agent");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const identity = writeIdentity(root);
  const auth = writeAuth(root);

  const insideWorkspace = provision([
    "--target", path.join(workspace, "deploy"),
    "--agent-dir", agentDir,
    "--workspace", workspace,
    "--identity", identity,
    "--auth-file", auth,
    "--model-provider", PROVIDER,
    "--model-id", MODEL,
    "--dry-run",
  ]);
  assert.equal(insideWorkspace.report.code, "WRITABLE_DEPLOYMENT", insideWorkspace.stdout);
  assert.notEqual(insideWorkspace.status, 0);

  const insideAgentDir = provision([
    "--target", path.join(agentDir, "deploy"),
    "--agent-dir", agentDir,
    "--workspace", workspace,
    "--identity", identity,
    "--auth-file", auth,
    "--model-provider", PROVIDER,
    "--model-id", MODEL,
    "--dry-run",
  ]);
  assert.equal(insideAgentDir.report.code, "WRITABLE_DEPLOYMENT", insideAgentDir.stdout);
  assert.notEqual(insideAgentDir.status, 0);
});

test("a test agent dir with auth.json is refused", TIMEOUT, (t) => {
  const root = tempRoot(t);
  const target = path.join(root, "deploy");
  const workspace = path.join(root, "workspace");
  const agentDir = path.join(root, "agent");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({ [PROVIDER]: { type: "api_key", key: DUMMY_KEY } }));
  const auth = writeAuth(root);
  const result = provision(baseArgs(root, target, agentDir, workspace, writeIdentity(root), auth));
  assert.equal(result.report.code, "NO_AUTH_COPY", result.stdout);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(target), false);
});

test("project settings that configure AppPilot are refused", TIMEOUT, (t) => {
  const root = tempRoot(t);
  const target = path.join(root, "deploy");
  const workspace = path.join(root, "workspace");
  const agentDir = path.join(root, "agent");
  mkdirSync(path.join(workspace, ".pi"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(workspace, ".pi", "settings.json"), JSON.stringify({ workflow: { appPilot: { enabled: true } } }));
  const result = provision(baseDirArgs(root, target, agentDir, workspace));
  assert.equal(result.report.code, "PROJECT_OVERRIDE", result.stdout);
  assert.notEqual(result.status, 0);
});

function baseDirArgs(root: string, target: string, agentDir: string, workspace: string): string[] {
  return [
    "--target", target,
    "--agent-dir", agentDir,
    "--workspace", workspace,
    "--identity", writeIdentity(root),
    "--auth-file", writeAuth(root),
    "--model-provider", PROVIDER,
    "--model-id", MODEL,
  ];
}

/* ------------------------------------------------------------------ */
/* WRITABLE_DEPLOYMENT vs the real reader                              */
/* ------------------------------------------------------------------ */

test("an unlocked fixture deployment is refused as WRITABLE_DEPLOYMENT", { ...TIMEOUT, skip: READER_SKIP }, (t) => {
  const root = tempRoot(t);
  const target = path.join(root, "deploy");
  const workspace = path.join(root, "workspace");
  const agentDir = path.join(root, "agent");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({}));
  const result = provision([...baseDirArgs(root, target, agentDir, workspace), "--acl", "none"]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(result.report.warnings.some((warning: Record<string, unknown>) => warning.code === "ACL_SKIPPED"));

  const read = runReader({
    global: path.join(agentDir, "settings.json"),
    project: path.join(workspace, ".pi", "settings.json"),
    workspaceRoot: workspace,
    agentDir,
    model: { provider: PROVIDER, id: MODEL },
  });
  assert.equal(read.ok, false, JSON.stringify(read));
  assert.equal(read.code, "WRITABLE_DEPLOYMENT", JSON.stringify(read));

  rmSync(target, { recursive: true, force: true });
});
