#!/usr/bin/env node
/**
 * provision-app-pilot-test.mjs — one parameterized provisioner for the protected
 * AppPilot test profile (row 6).
 *
 * It does exactly one job: turn the repository's AppPilot/Workflow sources into a
 * read-only protected deployment plus the settings selection that the row-6
 * `readProtectedAppPilotChildSelection` reader accepts, with a recorded backup
 * and an exact rollback. It is not a launcher and it performs no AppPilot effect:
 * no helper start, no capture, no input, no grant, no consent, no provider call.
 *
 * Layout it creates (all outside `agentDir`, the target workspace and any git
 * work tree):
 *
 *   <target>/                      deployment root (not ACL-locked; holds binding)
 *     app-pilot/                   protected package root (read-only to runtime)
 *       protected-host.cjs         deployment composition (thin jiti loader)
 *       hosted-payload.cjs         composed child entry pinned by the selection
 *       <closure modules>.ts       exact closure pinned by protected-host.cjs
 *       node_modules/jiti/         jiti inside the protected root (fail-closed loader)
 *       package.json               protected manifest (name/version/peers)
 *     resources/                   provisioned EMPTY resource root
 *     credentials.json             deployment-owned, read-only single provider key
 *     target-binding.json          human-selected target identity + policy
 *     provisioning.json            non-secret provisioning record (idempotence)
 *
 * The settings selection pins the EXTRACTED protected package root, never the
 * `~/.pi/agent/extensions` source copy.
 *
 * Profiles:
 *   --profile test    (default) fixture profile. Requires an explicit --agent-dir
 *                     (defaults to a temp fixture dir). Never reads ~/.pi, never
 *                     copies auth.json into the agent dir.
 *   --profile normal  the real manual-test install: copies the feature-branch
 *                     AppPilot/Workflow sources into <agentDir>/extensions,
 *                     backs up settings/profiles/existing extension copies, adds
 *                     only `workflow.appPilot.enabled` and
 *                     `workflow.appPilotManagedChild`, and records the rollback.
 *
 * Usage:
 *   node scripts/provision-app-pilot-test.mjs --target "$env:TEMP\app-pilot-target" --dry-run
 *   node scripts/provision-app-pilot-test.mjs --target <dir> --profile test \
 *        --agent-dir <dir> --identity <identity.json> --auth-file <fixture-auth.json> \
 *        --model-provider <p> --model-id <m> --backup
 *   node scripts/provision-app-pilot-test.mjs --target <dir> --profile normal --backup
 *   node scripts/provision-app-pilot-test.mjs --target <dir> --rollback --backup-dir <dir>
 *
 * Safety boundaries:
 *   - the target must not live inside the workspace, the agent dir, `~/.pi` or a
 *     git work tree (the reader's WRITABLE_DEPLOYMENT/redirect refusals);
 *   - the protected package/resource roots and credentials file are locked
 *     read-only to the runtime account and then probed by real write attempts;
 *   - no env/ambient credential fallback: a literal `api_key` entry for exactly
 *     the pinned provider is the only accepted source, and the key never appears
 *     in stdout, the manifest, the rollback record or docs;
 *   - `--acl none` exists only for fixture tests that must prove the
 *     WRITABLE_DEPLOYMENT refusal; `--profile normal` always requires real ACLs.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync, closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync,
  openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync,
  unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_PILOT_SOURCE = path.join(ROOT, "agent", "extensions", "app-pilot");
const WORKFLOW_SOURCE = path.join(ROOT, "agent", "extensions", "workflow");
const PROTECTED_PACKAGE_NAME = "@dieulc/app-pilot";
const PROTECTED_JITI_VERSION = "2.7.0";
const HOME = os.homedir();
const AGENT_PROFILE_ROOT = path.join(HOME, ".pi");
const DEFAULT_NORMAL_AGENT_DIR = path.join(AGENT_PROFILE_ROOT, "agent");
const DEFAULT_TEST_AGENT_DIR = path.join(os.tmpdir(), "pi-app-pilot-test-agent");
const MAX_SELECTION_BYTES = 64 * 1024;
const MAX_KEY_BYTES = 8 * 1024;
const MAX_BINDING_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DECIMAL = /^(0|[1-9][0-9]{0,19})$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const BOUNDED_KEY = /^[A-Za-z0-9._:-]{1,128}$/u;
const DEPLOYMENT_ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const APPROVED_OPERATIONS = new Set([
  "observe", "capture", "focus", "move", "click", "doubleClick", "rightClick",
  "drag", "scroll", "type", "chord", "wait", "close", "detach",
]);

const EXIT = Object.freeze({ ok: 0, usage: 2, refused: 3, containment: 4, acl: 5, io: 6 });

const USAGE = `provision-app-pilot-test — protected AppPilot test profile provisioner

  node scripts/provision-app-pilot-test.mjs --target <dir> --dry-run
  node scripts/provision-app-pilot-test.mjs --target <dir> [options]
  node scripts/provision-app-pilot-test.mjs --target <dir> --rollback --backup-dir <dir>

Required for provisioning:
  --target <dir>              protected deployment root (outside agent dir/workspace/git tree)

Profile / paths:
  --profile <test|normal>     default "test"; "normal" is the real manual-test install
  --agent-dir <dir>           agent profile dir (test default: ${DEFAULT_TEST_AGENT_DIR}; normal default: ${DEFAULT_NORMAL_AGENT_DIR})
  --workspace <dir>           target project root used for containment checks (default: cwd)
  --model-provider <name>     pinned provider (normal default: settings.defaultProvider)
  --model-id <name>           pinned model id (normal default: settings.defaultModel)
  --model-thinking <level>    optional pinned thinking level
  --auth-ref <ref>            opaque protected auth reference (default derived)
  --deployment-id <id>        deployment id (default "app-pilot-test")
  --generation <n>            positive generation integer (default 1)
  --policy-revision <n>       policy revision (default 1)
  --max-actions <n>           policy maxActions (default 20)

Target binding (required outside --dry-run):
  --identity <file>           pre-probed target identity JSON (see target-identity.ts)
  --pid <pid>                 live target process id (host probe)
  --exe <path>                live target executable (host probe)
  --data <name>               approved data class; repeatable (default visible-window-text)
  --origin <origin>           exact http(s) origin; repeatable (default none)
  --operations a,b            approved operations (default observe,type)
  --region x,y,w,h            capture region; repeatable (default: whole target window)
  --lifetime-ms <n>           consent lifetime 1000..3600000 (default 60000)
  --binding-lifetime-ms <n>   binding lifetime 1000..86400000 (default 3600000)

Credentials:
  --auth-file <file>          api_key source JSON (normal default: <agentDir>/auth.json;
                              test profile requires this and refuses an agent-dir auth.json)

Backup / rollback:
  --backup                    back up settings/profiles/existing extension copies once
  --backup-dir <dir>          explicit backup directory (default <target>-backup-<utc>)
  --rollback                  restore the recorded backup and delete the deployment

Other:
  --acl <auto|none>           "none" is fixture-only and refused with --profile normal
  --force                     re-provision an existing deployment (rollback first is safer)
  --json                      accepted for symmetry; stdout is always one JSON document
  --help                      print this usage

Exit codes: 0 ok, 2 usage, 3 refused, 4 containment, 5 ACL, 6 I/O.`;

class ProvisionError extends Error {
  constructor(code, message, exitCode = EXIT.refused) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
    this.name = "ProvisionError";
  }
}

const refuse = (code, message, exitCode = EXIT.refused) => {
  throw new ProvisionError(code, message, exitCode);
};

const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const clone = (value) => JSON.parse(JSON.stringify(value));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const safeMessage = (error) => (error instanceof Error ? error.message : String(error)).slice(0, 2_000);

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** Canonicalize an existing path or the nearest existing ancestor + remainder. */
function canonicalize(target) {
  let current = path.resolve(target);
  const suffix = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(target);
    suffix.unshift(path.basename(current));
    current = parent;
  }
  let real;
  try {
    const native = realpathSync.native;
    real = typeof native === "function" ? native(current) : realpathSync(current);
  } catch {
    return path.resolve(target);
  }
  return path.join(real, ...suffix);
}

function gitWorkTree(target) {
  let current = path.resolve(target);
  for (let depth = 0; depth < 64; depth += 1) {
    const marker = path.join(current, ".git");
    if (existsSync(marker)) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

function readJson(file, code = "SETTINGS_INVALID") {
  let text;
  try { text = readFileSync(file, "utf8"); }
  catch (error) { refuse(code, `${path.basename(file)} is unreadable: ${safeMessage(error)}`); }
  if (text.length > MAX_SELECTION_BYTES * 16) refuse(code, `${path.basename(file)} exceeds the bounded size`);
  try { return JSON.parse(text); }
  catch { refuse(code, `${path.basename(file)} is not valid JSON`); }
}

function writeJsonAtomic(file, value, mode) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.provision-${process.pid}-${Date.now().toString(36)}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: mode ?? 0o600 });
  renameSync(temporary, file);
  if (mode !== undefined && process.platform !== "win32") chmodSync(file, mode);
}

function parseArguments(argv) {
  const options = {
    target: undefined, workspace: undefined, agentDir: undefined, profile: "test",
    dryRun: false, backup: false, backupDir: undefined, rollback: false, force: false,
    identityFile: undefined, pid: undefined, executable: undefined,
    modelProvider: undefined, modelId: undefined, modelThinking: undefined,
    authRef: undefined, deploymentId: "app-pilot-test", generation: 1,
    policyRevision: 1, maxActions: 20,
    authFile: undefined, data: [], origins: [], operations: undefined, regions: [],
    lifetimeMs: 60_000, bindingLifetimeMs: 60 * 60 * 1000,
    acl: "auto", json: false, help: false,
  };
  const value = (index, flag) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) throw new ProvisionError("USAGE", `${flag} requires a value`, EXIT.usage);
    return next;
  };
  const integer = (raw, flag, min, max) => {
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      throw new ProvisionError("USAGE", `${flag} must be an integer in ${min}..${max}`, EXIT.usage);
    }
    return parsed;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--target": options.target = path.resolve(value(index++, arg)); break;
      case "--workspace": options.workspace = path.resolve(value(index++, arg)); break;
      case "--agent-dir": options.agentDir = path.resolve(value(index++, arg)); break;
      case "--profile": {
        const profile = value(index++, arg);
        if (profile !== "test" && profile !== "normal") throw new ProvisionError("USAGE", "--profile must be test or normal", EXIT.usage);
        options.profile = profile;
        break;
      }
      case "--dry-run": options.dryRun = true; break;
      case "--backup": options.backup = true; break;
      case "--backup-dir": options.backupDir = path.resolve(value(index++, arg)); break;
      case "--rollback": options.rollback = true; break;
      case "--force": options.force = true; break;
      case "--identity": options.identityFile = path.resolve(value(index++, arg)); break;
      case "--pid": options.pid = integer(value(index++, arg), "--pid", 1, 0x7fffffff); break;
      case "--exe": options.executable = path.resolve(value(index++, arg)); break;
      case "--model-provider": options.modelProvider = value(index++, arg); break;
      case "--model-id": options.modelId = value(index++, arg); break;
      case "--model-thinking": options.modelThinking = value(index++, arg); break;
      case "--auth-ref": options.authRef = value(index++, arg); break;
      case "--deployment-id": options.deploymentId = value(index++, arg); break;
      case "--generation": options.generation = integer(value(index++, arg), "--generation", 1, 2_147_483_647); break;
      case "--policy-revision": options.policyRevision = integer(value(index++, arg), "--policy-revision", 1, 2_147_483_647); break;
      case "--max-actions": options.maxActions = integer(value(index++, arg), "--max-actions", 1, 1_000); break;
      case "--auth-file": options.authFile = path.resolve(value(index++, arg)); break;
      case "--data": options.data.push(value(index++, arg)); break;
      case "--origin": options.origins.push(value(index++, arg)); break;
      case "--operations": options.operations = value(index++, arg).split(",").map((entry) => entry.trim()).filter(Boolean); break;
      case "--region": {
        const parts = value(index++, arg).split(",").map((entry) => Number(entry.trim()));
        if (parts.length !== 4 || !parts.every((entry) => Number.isSafeInteger(entry))) {
          throw new ProvisionError("USAGE", "--region must be x,y,width,height integers", EXIT.usage);
        }
        options.regions.push({ x: parts[0], y: parts[1], width: parts[2], height: parts[3] });
        break;
      }
      case "--lifetime-ms": options.lifetimeMs = integer(value(index++, arg), "--lifetime-ms", 1_000, 3_600_000); break;
      case "--binding-lifetime-ms": options.bindingLifetimeMs = integer(value(index++, arg), "--binding-lifetime-ms", 1_000, MAX_BINDING_LIFETIME_MS); break;
      case "--acl": {
        const mode = value(index++, arg);
        if (mode !== "auto" && mode !== "none") throw new ProvisionError("USAGE", "--acl must be auto or none", EXIT.usage);
        options.acl = mode;
        break;
      }
      case "--json": options.json = true; break;
      case "--help": case "-h": options.help = true; break;
      default:
        throw new ProvisionError("USAGE", `unknown argument: ${arg}`, EXIT.usage);
    }
  }
  if (options.help) return options;
  if (!options.target) throw new ProvisionError("USAGE", "--target is required", EXIT.usage);
  if (!options.workspace) options.workspace = path.resolve(process.cwd());
  if (!options.agentDir) {
    options.agentDir = options.profile === "normal" ? DEFAULT_NORMAL_AGENT_DIR : DEFAULT_TEST_AGENT_DIR;
  }
  if (!DEPLOYMENT_ID.test(options.deploymentId)) throw new ProvisionError("USAGE", "--deployment-id must be a bounded opaque id", EXIT.usage);
  if (options.backupDir && !options.rollback) options.backup = true;
  if (options.acl === "none" && options.profile === "normal") {
    throw new ProvisionError("ACL_REQUIRED", "--profile normal always requires real read-only ACLs; --acl none is fixture-only", EXIT.acl);
  }
  if (options.profile === "normal" && !options.dryRun && !options.backup && !options.rollback) {
    // A normal-profile mutation without a recorded backup would be unrecoverable.
    throw new ProvisionError("BACKUP_REQUIRED", "--profile normal requires --backup (the rollback record is mandatory)", EXIT.usage);
  }
  return options;
}

/* ------------------------------------------------------------------ */
/* ACLs: real read-only deployment, real write probes                  */
/* ------------------------------------------------------------------ */

function currentUserSid() {
  if (process.platform !== "win32") return undefined;
  const result = spawnSync("whoami", ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true });
  if (result.status === 0) {
    const match = /"(S-1-5-[\d-]+)"/u.exec(result.stdout ?? "");
    if (match) return match[1];
  }
  const domain = process.env.USERDOMAIN;
  const user = process.env.USERNAME;
  return domain && user ? `${domain}\\${user}` : undefined;
}

function icacls(args) {
  const result = spawnSync("icacls", args, { encoding: "utf8", windowsHide: true });
  if (result.status !== 0) {
    refuse("ACL_FAILED", `icacls ${args[0]} failed (${result.status}): ${(result.stderr || result.stdout || "").trim().slice(0, 500)}`, EXIT.acl);
  }
}

// icacls resolves bare names, not bare numeric SIDs: without the leading `*`
// it treats `S-1-5-...` as an account name and fails with error 1332.
function icaclsPrincipal(sid) {
  return sid.startsWith("*") ? sid : `*${sid}`;
}

function lockReadOnly(target) {
  if (process.platform === "win32") {
    const sid = currentUserSid();
    if (!sid) refuse("ACL_UNVERIFIED", "the current user SID could not be resolved; refusing to provision without a verifiable deny ACE", EXIT.acl);
    const info = lstatSync(target);
    // fs.accessSync(W_OK) on Windows reads the read-only attribute, not the ACL;
    // set it BEFORE the deny ACE (WA is denied, so chmod afterwards would fail).
    if (!info.isDirectory()) chmodSync(target, 0o444);
    const principal = icaclsPrincipal(sid);
    icacls([target, "/deny", info.isDirectory() ? `${principal}:(OI)(CI)(WD,AD,WEA,WA)` : `${principal}:(WD,AD,WEA,WA)`]);
    return;
  }
  const info = lstatSync(target);
  chmodSync(target, info.isDirectory() ? 0o555 : 0o444);
}

function unlockWritable(target) {
  try {
    if (process.platform === "win32") {
      const sid = currentUserSid();
      if (sid) spawnSync("icacls", [target, "/remove:d", icaclsPrincipal(sid)], { encoding: "utf8", windowsHide: true });
      if (!lstatSync(target).isDirectory()) chmodSync(target, 0o666);
      return;
    }
    const info = lstatSync(target);
    chmodSync(target, info.isDirectory() ? 0o755 : 0o644);
  } catch { /* the path may already be gone during rollback */ }
}

const NOT_WRITABLE = new Set(["EACCES", "EPERM", "EROFS"]);

/** Mirrors the reader's real probeRuntimeWritable: attempt the write, do not stat. */
function probeWritable(target) {
  let info;
  try { info = lstatSync(target); } catch { return { writable: true, error: "missing" }; }
  if (info.isDirectory()) {
    const candidate = path.join(target, `.pi-write-probe-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
    let fd;
    try {
      fd = openSync(candidate, "wx");
      writeSync(fd, "x");
      return { writable: true };
    } catch (error) {
      return { writable: !NOT_WRITABLE.has(error?.code), code: error?.code };
    } finally {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* probe handle already gone */ } }
      try { unlinkSync(candidate); } catch { /* nothing was created or it is already gone */ }
    }
  }
  if (info.isFile()) {
    let fd;
    try { fd = openSync(target, "r+"); return { writable: true }; }
    catch (error) { return { writable: !NOT_WRITABLE.has(error?.code), code: error?.code }; }
    finally { if (fd !== undefined) { try { closeSync(fd); } catch { /* probe handle already gone */ } } }
  }
  return { writable: true, error: "not-a-file-or-directory" };
}

function verifyReadOnly(paths) {
  const failures = [];
  for (const [label, target, kind] of paths) {
    const probe = probeWritable(target);
    if (probe.writable) failures.push(`${label} is still writable to the runtime account${probe.code ? ` (${probe.code})` : ""}`);
    if (kind === "file") {
      try {
        const info = lstatSync(target);
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) failures.push(`${label} must be one regular single-link file`);
      } catch { failures.push(`${label} disappeared during verification`); }
    }
  }
  if (failures.length > 0) refuse("ACL_FAILED", failures.join("; "), EXIT.acl);
}

/* ------------------------------------------------------------------ */
/* Settings and extension backup/restore                               */
/* ------------------------------------------------------------------ */

function readSettings(settingsPath) {
  if (!existsSync(settingsPath)) return { existed: false, value: {} };
  const value = readJson(settingsPath);
  if (!isRecord(value)) refuse("SETTINGS_INVALID", "settings root must be an object");
  if (value.workflow !== undefined && !isRecord(value.workflow)) refuse("SETTINGS_INVALID", "settings.workflow must be an object");
  return { existed: true, value };
}

function settingsPreState(settings) {
  const workflow = isRecord(settings.workflow) ? settings.workflow : undefined;
  return {
    hadWorkflow: workflow !== undefined,
    hadAppPilot: !!workflow && Object.hasOwn(workflow, "appPilot"),
    appPilot: workflow && Object.hasOwn(workflow, "appPilot") ? clone(workflow.appPilot) : null,
    hadManagedChild: !!workflow && Object.hasOwn(workflow, "appPilotManagedChild"),
    managedChild: workflow && Object.hasOwn(workflow, "appPilotManagedChild") ? clone(workflow.appPilotManagedChild) : null,
  };
}

function applySettings(settings, selection) {
  const next = clone(settings);
  if (next.workflow !== undefined && !isRecord(next.workflow)) refuse("SETTINGS_INVALID", "settings.workflow must be an object");
  const workflow = isRecord(next.workflow) ? next.workflow : {};
  const appPilot = isRecord(workflow.appPilot) ? workflow.appPilot : {};
  workflow.appPilot = { ...appPilot, enabled: true };
  workflow.appPilotManagedChild = clone(selection);
  next.workflow = workflow;
  return next;
}

function restoreSettings(settings, preState) {
  const next = clone(settings);
  if (!isRecord(next)) refuse("SETTINGS_INVALID", "settings root must be an object");
  const workflow = isRecord(next.workflow) ? next.workflow : undefined;
  if (!preState.hadWorkflow) {
    delete next.workflow;
    return next;
  }
  if (!workflow) refuse("SETTINGS_INVALID", "settings.workflow was removed after provisioning; cannot restore the exact pre-state");
  if (preState.hadAppPilot) workflow.appPilot = clone(preState.appPilot);
  else delete workflow.appPilot;
  if (preState.hadManagedChild) workflow.appPilotManagedChild = clone(preState.managedChild);
  else delete workflow.appPilotManagedChild;
  next.workflow = workflow;
  return next;
}

const EXTENSION_NAMES = ["app-pilot", "workflow"];

function copyExtensionSource(source, destination) {
  cpSync(source, destination, {
    recursive: true,
    dereference: false,
    filter: (candidate) => {
      const relative = path.relative(source, candidate);
      if (relative === "") return true;
      const segments = relative.split(path.sep);
      if (segments.includes("node_modules") || segments.includes(".git") || segments.includes("obj") || segments.includes("dist")) return false;
      if (segments[0] === "tests") return false;
      if (/[.]test[.]ts$/u.test(relative)) return false;
      return true;
    },
  });
}

function backupPath(backupDir, name) {
  return path.join(backupDir, "extensions", name);
}

function createBackup({ backupDir, selection, options, settingsPath, profilesPath, target, agentDir, preState, settingsExisted }) {
  if (existsSync(path.join(backupDir, "manifest.json"))) {
    const existing = readJson(path.join(backupDir, "manifest.json"), "BACKUP_INVALID");
    if (existing.selectionDigest !== sha256(JSON.stringify(selection))) {
      refuse("BACKUP_CONFLICT", `the existing backup at ${backupDir} belongs to a different selection; use --backup-dir or roll it back first`);
    }
    return existing;
  }
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    profile: options.profile,
    target,
    agentDir,
    workspace: options.workspace,
    deploymentId: selection.deploymentId,
    generation: selection.generation,
    selectionDigest: sha256(JSON.stringify(selection)),
    selectionFile: path.join(backupDir, "selection.json"),
    settingsExisted,
    settingsBackup: settingsExisted ? path.join(backupDir, "settings.json") : null,
    profilesBackup: null,
    extensions: {},
    settingsPreState: clone(preState),
    steps: [],
    completed: false,
    rolledBackAt: null,
  };
  writeJsonAtomic(path.join(backupDir, "selection.json"), selection, 0o600);
  if (settingsExisted) {
    copyFileSync(settingsPath, path.join(backupDir, "settings.json"));
    manifest.steps.push({ step: "backup-settings", detail: "copied settings.json" });
  }
  if (existsSync(profilesPath)) {
    copyFileSync(profilesPath, path.join(backupDir, "profiles.json"));
    manifest.profilesBackup = path.join(backupDir, "profiles.json");
    manifest.steps.push({ step: "backup-profiles", detail: "copied profiles.json (recorded only; never rewritten)" });
  }
  for (const name of EXTENSION_NAMES) {
    const source = path.join(agentDir, "extensions", name);
    const existed = existsSync(source);
    manifest.extensions[name] = { existed, backupPath: existed ? backupPath(backupDir, name) : null };
    if (existed) {
      cpSync(source, backupPath(backupDir, name), { recursive: true, dereference: false });
      manifest.steps.push({ step: `backup-extension-${name}`, detail: "copied installed extension source" });
    } else {
      manifest.steps.push({ step: `backup-extension-${name}`, detail: "absent; rollback deletes it" });
    }
  }
  manifest.steps.push({ step: "backup-complete", detail: "backup recorded before any mutation" });
  writeJsonAtomic(path.join(backupDir, "manifest.json"), manifest, 0o600);
  return manifest;
}

/* ------------------------------------------------------------------ */
/* Protected package extraction                                        */
/* ------------------------------------------------------------------ */

function protectedClosure() {
  const artifact = path.join(APP_PILOT_SOURCE, "protected-host.cjs");
  if (!existsSync(artifact)) refuse("SOURCE_INVALID", "agent/extensions/app-pilot/protected-host.cjs is absent");
  const source = readFileSync(artifact, "utf8");
  const match = /const CLOSURE = Object\.freeze\((\[[\s\S]*?\])\);/u.exec(source);
  if (!match) refuse("SOURCE_INVALID", "protected-host.cjs does not pin a closure list");
  let closure;
  try { closure = JSON.parse(match[1]); } catch { refuse("SOURCE_INVALID", "protected-host.cjs closure is not valid JSON"); }
  if (!Array.isArray(closure) || closure.length === 0 || closure.some((entry) => typeof entry !== "string" || !entry.endsWith(".ts"))) {
    refuse("SOURCE_INVALID", "protected-host.cjs closure must be a non-empty list of .ts modules");
  }
  const missing = closure.filter((entry) => {
    const file = path.join(APP_PILOT_SOURCE, entry);
    return !existsSync(file) || !lstatSync(file).isFile();
  });
  if (missing.length > 0) refuse("SOURCE_INVALID", `protected closure module(s) missing: ${missing.join(", ")}`);
  const pinned = /const PACKAGE_VERSION = "([^"]+)";/u.exec(source);
  return { closure, artifact, version: pinned ? pinned[1] : undefined };
}

function sourceManifest() {
  const file = path.join(APP_PILOT_SOURCE, "package.json");
  const manifest = readJson(file, "SOURCE_INVALID");
  if (!isRecord(manifest) || manifest.name !== PROTECTED_PACKAGE_NAME || typeof manifest.version !== "string") {
    refuse("SOURCE_INVALID", `the AppPilot source manifest must name ${PROTECTED_PACKAGE_NAME}`);
  }
  return manifest;
}

function jitiSource() {
  const candidates = [
    path.join(APP_PILOT_SOURCE, "node_modules", "jiti"),
    path.join(ROOT, "node_modules", "jiti"),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const manifestFile = path.join(candidate, "package.json");
    if (!existsSync(manifestFile)) continue;
    const manifest = readJson(manifestFile, "SOURCE_INVALID");
    if (manifest.version !== PROTECTED_JITI_VERSION) {
      refuse("SOURCE_INVALID", `jiti at ${candidate} is ${String(manifest.version)}, not the pinned ${PROTECTED_JITI_VERSION}`);
    }
    let real = candidate;
    try { real = realpathSync(candidate); } catch { /* use the candidate path */ }
    return real;
  }
  refuse("SOURCE_INVALID", `jiti ${PROTECTED_JITI_VERSION} is not installed in the repository; run npm install in agent/extensions/app-pilot`);
}

function selectionPeers() {
  return [
    Object.freeze({ name: "@earendil-works/pi-ai", version: "1.5.0" }),
    Object.freeze({ name: "jiti", version: PROTECTED_JITI_VERSION }),
  ];
}

function protectedManifest(version) {
  return {
    name: PROTECTED_PACKAGE_NAME,
    version,
    type: "module",
    private: true,
    description: "Protected AppPilot deployment (provisioned read-only test profile).",
    dependencies: { jiti: PROTECTED_JITI_VERSION },
    peerDependencies: { "@earendil-works/pi-ai": "1.5.0" },
  };
}

function extractPackage({ packageRoot, version, closure }) {
  mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
  copyFileSync(path.join(APP_PILOT_SOURCE, "protected-host.cjs"), path.join(packageRoot, "protected-host.cjs"));
  const payload = path.join(APP_PILOT_SOURCE, "hosted-payload.cjs");
  if (!existsSync(payload)) refuse("SOURCE_INVALID", "agent/extensions/app-pilot/hosted-payload.cjs is absent");
  copyFileSync(payload, path.join(packageRoot, "hosted-payload.cjs"));
  for (const module of closure) {
    copyFileSync(path.join(APP_PILOT_SOURCE, module), path.join(packageRoot, module));
  }
  writeJsonAtomic(path.join(packageRoot, "package.json"), protectedManifest(version), 0o600);
  const jiti = jitiSource();
  const jitiDestination = path.join(packageRoot, "node_modules", "jiti");
  mkdirSync(path.dirname(jitiDestination), { recursive: true, mode: 0o700 });
  cpSync(jiti, jitiDestination, { recursive: true, dereference: true });
  const nativeArtifact = path.join(APP_PILOT_SOURCE, "native", "artifacts", "win-x64");
  const nativePresent = existsSync(nativeArtifact);
  if (nativePresent) {
    cpSync(nativeArtifact, path.join(packageRoot, "native", "artifacts", "win-x64"), { recursive: true, dereference: false });
  }
  return { jiti: jitiDestination, nativePresent };
}

/* ------------------------------------------------------------------ */
/* Target binding and credentials                                      */
/* ------------------------------------------------------------------ */

function asIdentity(value) {
  if (!isRecord(value) || value.version !== 1) refuse("TARGET_BINDING_INVALID", "the target identity record must be version 1");
  const bounds = value.bounds;
  const boundsOk = isRecord(bounds)
    && [bounds.x, bounds.y].every((entry) => Number.isSafeInteger(entry) && Math.abs(entry) <= 1_000_000)
    && [bounds.width, bounds.height].every((entry) => Number.isSafeInteger(entry) && entry >= 1 && entry <= 100_000)
    && [bounds.dpiX, bounds.dpiY].every((entry) => Number.isSafeInteger(entry) && entry >= 48 && entry <= 960);
  if (!Number.isSafeInteger(value.processId) || value.processId < 1 || value.processId > 0x7fffffff
    || typeof value.processStartTime !== "string" || !DECIMAL.test(value.processStartTime) || BigInt(value.processStartTime) <= 0n
    || typeof value.executable !== "string" || !path.isAbsolute(value.executable)
    || typeof value.executableSha256 !== "string" || !SHA256.test(value.executableSha256)
    || typeof value.windowHandle !== "string" || !/^[1-9][0-9]{0,19}$/u.test(value.windowHandle)
    || !boundsOk) {
    refuse("TARGET_BINDING_INVALID", "the target identity record is structurally invalid");
  }
  return Object.freeze({
    processId: value.processId,
    processStartTime: value.processStartTime,
    executable: value.executable,
    executableSha256: value.executableSha256,
    windowHandle: value.windowHandle,
    bounds: Object.freeze({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, dpiX: bounds.dpiX, dpiY: bounds.dpiY }),
  });
}

async function resolveIdentity(options) {
  if (options.identityFile) {
    const record = readJson(options.identityFile, "TARGET_BINDING_INVALID");
    const identity = asIdentity(record);
    if (existsSync(identity.executable)) {
      const digest = createHash("sha256").update(readFileSync(identity.executable)).digest("hex");
      if (digest !== identity.executableSha256) {
        refuse("TARGET_DIGEST_MISMATCH", "the supplied identity digest does not match the current executable image");
      }
      return { identity, source: "supplied-record", digestReverified: true };
    }
    return { identity, source: "supplied-record", digestReverified: false };
  }
  if (options.pid === undefined && options.executable === undefined) {
    refuse("TARGET_REQUIRED", "a target identity is required: pass --identity, --pid or --exe");
  }
  const modulePath = pathToFileURL(path.join(APP_PILOT_SOURCE, "target-identity.ts")).href;
  let resolver;
  try { resolver = await import(modulePath); }
  catch (error) {
    refuse("TARGET_PROBE_UNAVAILABLE", `the live target probe could not be loaded (${safeMessage(error)}); pass a pre-probed --identity file instead`);
  }
  const query = {};
  if (options.pid !== undefined) query.processId = options.pid;
  if (options.executable !== undefined) query.executable = options.executable;
  const result = await resolver.resolveTargetIdentity(query);
  if (!result.ok) refuse(result.code ?? "TARGET_PROBE_FAILED", result.message ?? "the live target probe refused");
  return { identity: asIdentity(result.identity), source: "host-probe", digestReverified: true };
}

function parseOperations(options, identity) {
  const operations = options.operations ?? ["observe", "type"];
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > 32) {
    refuse("TARGET_BINDING_INVALID", "--operations must be a bounded non-empty list");
  }
  const seen = new Set();
  for (const operation of operations) {
    if (typeof operation !== "string" || !APPROVED_OPERATIONS.has(operation) || seen.has(operation)) {
      refuse("TARGET_BINDING_INVALID", `unsupported or duplicate operation: ${String(operation)}`);
    }
    seen.add(operation);
  }
  const data = options.data.length > 0 ? options.data : ["visible-window-text"];
  if (data.length > 16 || data.some((entry) => typeof entry !== "string" || entry.length < 1 || entry.length > 128)) {
    refuse("TARGET_BINDING_INVALID", "--data must be 1..16 bounded names");
  }
  for (const origin of options.origins) {
    let parsed;
    try { parsed = new URL(origin); } catch { refuse("TARGET_BINDING_INVALID", `--origin is not a URL: ${origin}`); }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.origin !== origin || parsed.username || parsed.password) {
      refuse("TARGET_BINDING_INVALID", `--origin must be an exact http(s) origin: ${origin}`);
    }
  }
  let capturePolicy;
  if (operations.includes("capture")) {
    const bounds = identity.bounds;
    const regions = options.regions.length > 0
      ? options.regions
      : [{ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }];
    for (const region of regions) {
      if (![region.x, region.y, region.width, region.height].every(Number.isSafeInteger)
        || region.width < 1 || region.height < 1
        || region.x < bounds.x || region.y < bounds.y
        || region.x + region.width > bounds.x + bounds.width
        || region.y + region.height > bounds.y + bounds.height) {
        refuse("TARGET_BINDING_INVALID", "a capture region is outside the target identity bounds");
      }
    }
    capturePolicy = {
      windowHandle: identity.windowHandle,
      bounds: { ...bounds },
      regions,
      coverage: "human-defined-app-regions",
    };
  }
  return {
    data,
    origins: [...options.origins],
    operations,
    lifetimeMs: options.lifetimeMs,
    ...(capturePolicy ? { capturePolicy } : {}),
  };
}

function buildBinding({ identity, selection, policy }) {
  const provisionedAt = Date.now();
  return {
    version: 1,
    deploymentId: selection.deploymentId,
    generation: selection.generation,
    provisionedAt,
    expiresAt: provisionedAt + 60_000,
    target: {
      executable: identity.executable,
      processId: identity.processId,
      processStartTime: identity.processStartTime,
      executableSha256: identity.executableSha256,
      windowHandle: identity.windowHandle,
      bounds: { ...identity.bounds },
    },
    policy,
  };
}

function bindingLifetime(binding, lifetimeMs) {
  binding.expiresAt = binding.provisionedAt + lifetimeMs;
  return binding;
}

function resolveAuthKey({ authFile, provider, profile, agentDir }) {
  if (profile === "test") {
    const copiedAuth = path.join(agentDir, "auth.json");
    if (existsSync(copiedAuth)) {
      refuse("NO_AUTH_COPY", `a test agent dir must not contain auth.json (${copiedAuth}); pass a fixture --auth-file outside the agent dir`);
    }
    if (!authFile) refuse("AUTH_REQUIRED", "the test profile requires an explicit --auth-file fixture outside the agent dir");
  }
  const file = authFile ?? path.join(agentDir, "auth.json");
  if (!existsSync(file)) refuse("AUTH_REQUIRED", `no api_key source exists at ${file}`);
  if (inside(path.resolve(agentDir), path.resolve(file)) && profile === "test") {
    refuse("NO_AUTH_COPY", "the test auth fixture must live outside the agent dir");
  }
  const store = readJson(file, "AUTH_INVALID");
  if (!isRecord(store)) refuse("AUTH_INVALID", "the auth source must be a JSON object keyed by provider");
  const entry = store[provider];
  if (!isRecord(entry) || entry.type !== "api_key") {
    refuse("AUTH_PROVIDER_MISSING", `the auth source has no type:"api_key" entry for the pinned provider ${provider}`);
  }
  if (typeof entry.key !== "string" || entry.key.length < 8 || entry.key.length > MAX_KEY_BYTES || /^\$|^!/u.test(entry.key)) {
    refuse("AUTH_KEY_UNRESOLVED", "the pinned provider key must be one literal api_key string; env/command indirection is refused");
  }
  return { file, key: entry.key };
}

function credentialRecord({ selection, key }) {
  return {
    version: 1,
    provider: selection.auth.provider,
    authRef: selection.auth.ref,
    type: "api_key",
    key,
  };
}

function writeCredentials(file, record) {
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") chmodSync(file, 0o400);
}

/* ------------------------------------------------------------------ */
/* Provision plan                                                      */
/* ------------------------------------------------------------------ */

function resolvePaths(options) {
  const target = canonicalize(options.target);
  const workspace = canonicalize(options.workspace);
  const agentDir = canonicalize(options.agentDir);
  return { target, workspace, agentDir };
}

function containmentChecks({ options, target, workspace, agentDir }) {
  for (const [root, label] of [[workspace, "workspace"], [agentDir, "agent dir"], [AGENT_PROFILE_ROOT, "~/.pi profile"]]) {
    if (inside(path.resolve(root), path.resolve(target))) {
      refuse("WRITABLE_DEPLOYMENT", `the protected deployment target must live outside the ${label} (${root})`, EXIT.containment);
    }
  }
  if (inside(path.resolve(target), path.resolve(agentDir))) {
    refuse("CONTAINMENT_VIOLATION", "the agent dir must not live inside the protected deployment", EXIT.containment);
  }
  const workTree = gitWorkTree(target);
  if (workTree) {
    refuse("REDIRECTED_DEPLOYMENT", `the protected deployment must not live inside a git work tree (${workTree})`, EXIT.containment);
  }
  const canonicalTarget = canonicalize(target);
  if (!samePath(canonicalTarget, target) && process.platform !== "win32") {
    refuse("REDIRECTED_DEPLOYMENT", `the target resolves through a redirect (${canonicalTarget}); pass the canonical path`, EXIT.containment);
  }
  if (options.backupDir) {
    if (inside(path.resolve(target), path.resolve(options.backupDir))) {
      refuse("CONTAINMENT_VIOLATION", "the backup dir must not live inside the protected deployment", EXIT.containment);
    }
  }
}

function projectOverride(workspace) {
  const projectSettings = path.join(workspace, ".pi", "settings.json");
  if (!existsSync(projectSettings)) return undefined;
  const parsed = readJson(projectSettings, "PROJECT_OVERRIDE");
  if (!isRecord(parsed) || !isRecord(parsed.workflow)) return undefined;
  if (parsed.workflow.appPilot !== undefined || parsed.workflow.appPilotManagedChild !== undefined) {
    return projectSettings;
  }
  return undefined;
}

function buildSelection({ options, packageRoot, entry, resourceRoot, model, authRef }) {
  return {
    version: 1,
    deploymentId: options.deploymentId,
    generation: options.generation,
    packageName: PROTECTED_PACKAGE_NAME,
    packageRoot,
    entry,
    resourceRoot,
    role: "product-user",
    model: Object.freeze({ provider: model.provider, id: model.id, ...(model.thinking === undefined ? {} : { thinking: model.thinking }) }),
    auth: Object.freeze({ provider: model.provider, ref: authRef }),
    catalog: [Object.freeze({ provider: model.provider, id: model.id, input: Object.freeze(["text", "image"]) })],
    policy: Object.freeze({ revision: options.policyRevision, maxActions: options.maxActions }),
    peers: selectionPeers(),
  };
}

function resolveModel(options, settings) {
  const provider = options.modelProvider ?? (isRecord(settings) ? settings.defaultProvider : undefined);
  const id = options.modelId ?? (isRecord(settings) ? settings.defaultModel : undefined);
  if (typeof provider !== "string" || provider.length === 0 || typeof id !== "string" || id.length === 0) {
    return undefined;
  }
  return { provider, id, ...(options.modelThinking ? { thinking: options.modelThinking } : {}) };
}

function defaultAuthRef(options, model) {
  if (options.authRef) {
    if (!BOUNDED_KEY.test(options.authRef)) refuse("USAGE", "--auth-ref must match ^[A-Za-z0-9._:-]{1,128}$", EXIT.usage);
    return options.authRef;
  }
  return `protected-${options.deploymentId}-g${options.generation}-${model.provider}`.replace(/[^A-Za-z0-9._:-]/gu, "-").slice(0, 128);
}

function describePlan(context) {
  const { options, target, workspace, agentDir, settingsPath, profilesPath, packageRoot, resourceRoot, entry, model, selection, identity, warnings, source } = context;
  let mode = "provision";
  if (options.dryRun) mode = "dry-run";
  else if (options.rollback) mode = "rollback";
  return {
    script: "provision-app-pilot-test",
    version: 1,
    mode,
    profile: options.profile,
    target,
    workspace,
    agentDir,
    settingsPath,
    profilesPath,
    protectedPackageRoot: packageRoot,
    protectedEntry: entry,
    resourceRoot,
    deploymentId: options.deploymentId,
    generation: options.generation,
    model: model ?? null,
    selection: selection ?? null,
    extraction: {
      source: APP_PILOT_SOURCE,
      sourceVersion: source.version ?? null,
      closureModules: source.closure,
      copiesJitiInsideProtectedRoot: true,
      nativeHelperPresent: existsSync(path.join(APP_PILOT_SOURCE, "native", "artifacts", "win-x64", "AppPilot.Helper.exe")),
    },
    targetBinding: identity ? { source: identity.source, processId: identity.identity.processId, executable: identity.identity.executable, executableSha256: identity.identity.executableSha256, digestReverified: identity.digestReverified } : null,
    credentials: { provider: model?.provider ?? null, source: options.authFile ?? (options.profile === "normal" ? path.join(agentDir, "auth.json") : null), keyInOutput: false },
    backup: options.backup ? { requested: true, backupDir: context.backupDir ?? null } : { requested: false },
    acl: { mode: options.acl, locks: ["package root", "resource root", "credentials.json", "target-binding.json"], realWriteProbe: true },
    extensions: options.profile === "normal" ? { install: EXTENSION_NAMES.map((name) => path.join(agentDir, "extensions", name)), backupExisting: true } : { install: [] },
    plannedSteps: [
      "validate containment and canonical paths",
      "--backup: back up settings/profiles/existing extension copies",
      "extract protected package + closure + jiti inside the protected root",
      "create empty resource root",
      "write target-binding.json from the supplied identity",
      "write credentials.json from the single pinned api_key entry",
      options.profile === "normal" ? "install AppPilot/Workflow source into <agentDir>/extensions" : "test profile: no extension install",
      "set workflow.appPilotManagedChild and workflow.appPilot.enabled only",
      "lock package/resource roots + credential/binding files read-only and probe real writes",
      "record provisioning.json for idempotence",
    ],
    warnings,
    changedPaths: [],
  };
}

/* ------------------------------------------------------------------ */
/* Rollback                                                            */
/* ------------------------------------------------------------------ */

function findBackup(options) {
  if (options.backupDir) {
    if (!existsSync(path.join(options.backupDir, "manifest.json"))) {
      refuse("BACKUP_REQUIRED", `no backup manifest exists at ${options.backupDir}`);
    }
    return options.backupDir;
  }
  const parent = path.dirname(options.target);
  const prefix = `${path.basename(options.target)}-backup-`;
  if (!existsSync(parent)) refuse("BACKUP_REQUIRED", "no --backup-dir was supplied and no backup is discoverable");
  const candidates = readdirSync(parent, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => path.join(parent, entry.name))
    .filter((dir) => existsSync(path.join(dir, "manifest.json")))
    .sort();
  if (candidates.length === 0) refuse("BACKUP_REQUIRED", "no --backup-dir was supplied and no backup is discoverable");
  return candidates[candidates.length - 1];
}

async function rollback(options) {
  const backupDir = findBackup(options);
  const manifestFile = path.join(backupDir, "manifest.json");
  const manifest = readJson(manifestFile, "BACKUP_INVALID");
  if (!isRecord(manifest) || !isRecord(manifest.extensions) || !isRecord(manifest.settingsPreState)) {
    refuse("BACKUP_INVALID", "the backup manifest is malformed");
  }
  const steps = [];
  const record = (step, detail) => steps.push({ step, detail, at: new Date().toISOString() });
  const target = path.resolve(manifest.target ?? options.target);
  const agentDir = path.resolve(manifest.agentDir ?? options.agentDir);
  const settingsPath = path.join(agentDir, "settings.json");
  const packageRoot = path.join(target, "app-pilot");
  const resourceRoot = path.join(target, "resources");
  const deploymentGone = !existsSync(target);

  if (deploymentGone && manifest.rolledBackAt) {
    return { mode: "already-rolled-back", backupDir, deployment: target, steps, changedPaths: [] };
  }

  // 1. Lift the read-only ACLs before deleting/restoring.
  for (const candidate of [path.join(packageRoot), path.join(packageRoot, "hosted-payload.cjs"), path.join(packageRoot, "protected-host.cjs"), resourceRoot, path.join(target, "credentials.json"), path.join(target, "target-binding.json")]) {
    if (existsSync(candidate)) { unlockWritable(candidate); record("unlock-acl", path.relative(target, candidate) || "."); }
  }

  // 2. Restore or delete the installed extension source copies.
  for (const name of EXTENSION_NAMES) {
    const state = manifest.extensions[name];
    const destination = path.join(agentDir, "extensions", name);
    if (state && state.existed === true && state.backupPath && existsSync(state.backupPath)) {
      rmSync(destination, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      cpSync(state.backupPath, destination, { recursive: true, dereference: false });
      record("restore-extension", name);
    } else if (existsSync(destination)) {
      rmSync(destination, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      record("delete-extension", name);
    }
  }

  // 3. Restore the exact settings fields (or the whole backup if unreadable/missing).
  const preState = manifest.settingsPreState;
  if (existsSync(settingsPath)) {
    let current;
    try { current = readJson(settingsPath); }
    catch { current = undefined; }
    if (isRecord(current)) {
      try {
        writeJsonAtomic(settingsPath, restoreSettings(current, preState), 0o600);
        record("restore-settings-fields", "workflow.appPilot/workflow.appPilotManagedChild");
      } catch (restoreError) {
        if (manifest.settingsBackup && existsSync(manifest.settingsBackup)) {
          copyFileSync(manifest.settingsBackup, settingsPath);
          record("restore-settings-wholesale", `field restore refused (${safeMessage(restoreError)}); restored the backup file`);
        } else {
          throw restoreError;
        }
      }
    } else if (manifest.settingsBackup && existsSync(manifest.settingsBackup)) {
      copyFileSync(manifest.settingsBackup, settingsPath);
      record("restore-settings-wholesale", "the live settings were unreadable; restored the backup file");
    }
  } else if (manifest.settingsBackup && existsSync(manifest.settingsBackup) && manifest.settingsExisted) {
    copyFileSync(manifest.settingsBackup, settingsPath);
    record("restore-settings-wholesale", "the live settings were absent; restored the backup file");
  }

  // 4. Delete the deployment-owned protected files and the deployment directory.
  for (const owned of [path.join(target, "credentials.json"), path.join(target, "target-binding.json")]) {
    if (existsSync(owned)) { rmSync(owned, { force: true }); record("delete-protected-file", path.basename(owned)); }
  }
  for (const owned of [packageRoot, resourceRoot]) {
    if (existsSync(owned)) { rmSync(owned, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); record("delete-protected-root", path.basename(owned)); }
  }
  if (existsSync(path.join(target, "provisioning.json"))) {
    rmSync(path.join(target, "provisioning.json"), { force: true });
    record("delete-provisioning-record", "provisioning.json");
  }
  if (existsSync(target)) {
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    record("delete-deployment", path.basename(target));
  }

  manifest.rolledBackAt = new Date().toISOString();
  manifest.steps = [...(Array.isArray(manifest.steps) ? manifest.steps : []), ...steps];
  writeJsonAtomic(manifestFile, manifest, 0o600);
  writeJsonAtomic(path.join(backupDir, "rollback.json"), { version: 1, backupDir, target, agentDir, at: manifest.rolledBackAt, steps }, 0o600);
  return { mode: "rolled-back", backupDir, deployment: target, steps, changedPaths: [target] };
}

/* ------------------------------------------------------------------ */
/* Provision                                                           */
/* ------------------------------------------------------------------ */

async function provision(options) {
  const { target, workspace, agentDir } = resolvePaths(options);
  containmentChecks({ options, target, workspace, agentDir });
  if (options.acl === "none") {
    // Fixture-only: still verify the deployment is intentionally writable so the
    // reader's WRITABLE_DEPLOYMENT refusal is the documented behaviour.
    if (options.profile === "normal") refuse("ACL_REQUIRED", "--profile normal cannot use --acl none", EXIT.acl);
  }
  const settingsPath = path.join(agentDir, "settings.json");
  const profilesPath = path.join(agentDir, "profiles.json");
  const packageRoot = path.join(target, "app-pilot");
  const resourceRoot = path.join(target, "resources");
  const entry = path.join(packageRoot, "hosted-payload.cjs");
  const source = protectedClosure();
  const sourceMetadata = sourceManifest();
  const sourcePackageVersion = source.version ?? sourceMetadata.version;
  if (sourceMetadata.version !== sourcePackageVersion) {
    refuse("SOURCE_INVALID", "the protected-host.cjs pinned package version does not match the AppPilot source manifest");
  }
  const settingsRead = readSettings(settingsPath);
  const model = resolveModel(options, settingsRead.value);
  const warnings = [];
  if (options.profile === "test" && inside(AGENT_PROFILE_ROOT, agentDir)) {
    refuse("AGENT_DIR_INVALID", "the test profile refuses the real ~/.pi profile; pass a copied/synthetic --agent-dir", EXIT.containment);
  }
  const project = projectOverride(workspace);
  if (project) {
    refuse("PROJECT_OVERRIDE", `project settings select or configure AppPilot (${project}); the protected lane refuses a project override`, EXIT.refused);
  }
  const resourceKeys = ["packages", "extensions", "additionalExtensionPaths", "skills", "prompts", "themes"]
    .filter((key) => Array.isArray(settingsRead.value[key]) ? settingsRead.value[key].length > 0 : settingsRead.value[key] !== undefined);
  if (resourceKeys.length > 0) {
    warnings.push({
      code: "EXTRA_RESOURCE_CONFIGURATION",
      message: `settings select additional resource configuration via ${resourceKeys.join(", ")}; the protected child reader refuses EXTRA_RESOURCE_CONFIGURATION. Only a resource-empty profile can load the protected lane.`,
    });
  }
  if (model && !model.provider) refuse("MODEL_REQUIRED", "the pinned provider is required");
  if (model && !model.id) refuse("MODEL_REQUIRED", "the pinned model id is required");

  const dryContext = {
    options, target, workspace, agentDir, settingsPath, profilesPath, packageRoot, resourceRoot, entry,
    model, selection: null, identity: null, warnings, source,
    backupDir: options.backup ? (options.backupDir ?? null) : null,
  };
  if (options.dryRun) {
    if (model) {
      const authRef = defaultAuthRef(options, model);
      dryContext.selection = buildSelection({ options, packageRoot, entry, resourceRoot, model, authRef });
    } else {
      warnings.push({ code: "MODEL_UNRESOLVED", message: "no --model-provider/--model-id (or settings default) was found; a real provisioning run will refuse MODEL_REQUIRED" });
    }
    if (options.identityFile || options.pid !== undefined || options.executable !== undefined) {
      try { dryContext.identity = await resolveIdentity(options); }
      catch (error) {
        if (error instanceof ProvisionError) warnings.push({ code: error.code, message: error.message });
        else throw error;
      }
    } else {
      warnings.push({ code: "TARGET_REQUIRED", message: "no --identity/--pid/--exe was supplied; a real provisioning run will refuse TARGET_REQUIRED" });
    }
    return { exitCode: EXIT.ok, report: describePlan(dryContext) };
  }

  if (!model) refuse("MODEL_REQUIRED", "the pinned provider/model must be supplied or present as settings defaults");
  const authRef = defaultAuthRef(options, model);
  const selection = buildSelection({ options, packageRoot, entry, resourceRoot, model, authRef });
  if (JSON.stringify(selection).length > MAX_SELECTION_BYTES) refuse("MALFORMED_SELECTION", "the generated selection exceeds the protected size bound");
  const resolvedIdentity = await resolveIdentity(options);
  const policy = parseOperations(options, resolvedIdentity.identity);
  const binding = bindingLifetime(buildBinding({ identity: resolvedIdentity.identity, selection, policy }), options.bindingLifetimeMs);
  const auth = resolveAuthKey({ authFile: options.authFile, provider: model.provider, profile: options.profile, agentDir });

  // Backup once, before any mutation.
  let backupDir = options.backupDir;
  if (options.backup && !backupDir) {
    const existing = existsSync(path.dirname(target))
      ? readdirSync(path.dirname(target), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${path.basename(target)}-backup-`))
        .map((entry) => path.join(path.dirname(target), entry.name))
        .filter((dir) => existsSync(path.join(dir, "manifest.json")))
        .sort()
      : [];
    backupDir = existing.length > 0 ? existing[existing.length - 1] : `${target}-backup-${new Date().toISOString().replace(/[-:.TZ]/gu, "").slice(0, 14)}`;
  }
  const preState = settingsPreState(settingsRead.value);
  if (options.backup) {
    createBackup({
      backupDir, selection, options, settingsPath, profilesPath, target, agentDir, preState,
      settingsExisted: settingsRead.existed,
    });
    process.stderr.write(
      `provision-app-pilot-test: backup at ${backupDir}; rollback: node scripts/provision-app-pilot-test.mjs --target "${target}" --rollback --backup-dir "${backupDir}"\n`,
    );
  }

  const changedPaths = [];
  const steps = [];
  const record = (step, detail) => steps.push({ step, detail, at: new Date().toISOString() });

  // Idempotence: an existing completed deployment with the same selection is a no-op.
  const provisioningFile = path.join(target, "provisioning.json");
  if (!options.force && existsSync(provisioningFile)) {
    const existing = readJson(provisioningFile, "IO_FAILED");
    if (isRecord(existing) && existing.selectionDigest === sha256(JSON.stringify(selection))) {
      if (!settingsRead.existed) {
        refuse("ALREADY_PROVISIONED_CONFLICT", "the deployment exists but the agent settings file is absent; run --rollback first");
      }
      const live = readJson(settingsPath);
      const liveSelection = isRecord(live) && isRecord(live.workflow) ? live.workflow.appPilotManagedChild : undefined;
      if (liveSelection === undefined || JSON.stringify(liveSelection) !== JSON.stringify(selection)) {
        refuse("ALREADY_PROVISIONED_CONFLICT", "the deployment exists but the settings selection does not match; run --rollback first");
      }
      if (options.acl === "auto") {
        verifyReadOnly([
          ["package root", packageRoot, "directory"],
          ["entry", entry, "file"],
          ["resource root", resourceRoot, "directory"],
        ]);
      }
      return {
        exitCode: EXIT.ok,
        report: {
          mode: "already-provisioned",
          profile: options.profile,
          target,
          agentDir,
          settingsPath,
          packageRoot,
          resourceRoot,
          backupDir: backupDir ?? null,
          selectionDigest: sha256(JSON.stringify(selection)),
          steps: [{ step: "idempotent-noop", detail: "the deployment and settings selection already match" }],
          changedPaths: [],
        },
      };
    }
    refuse("ALREADY_PROVISIONED_CONFLICT", "provisioning.json exists for a different selection; run --rollback (or --force after a rollback)");
  }

  mkdirSync(target, { recursive: true, mode: 0o700 });
  mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
  mkdirSync(resourceRoot, { recursive: true, mode: 0o700 });
  extractPackage({ packageRoot, version: sourceMetadata.version, closure: source.closure });
  record("extract-package", `copied ${source.closure.length} closure modules + protected-host.cjs + hosted-payload.cjs + jiti`);
  if (!existsSync(path.join(packageRoot, "native", "artifacts", "win-x64", "AppPilot.Helper.exe"))) {
    warnings.push({ code: "NATIVE_HELPER_ABSENT", message: "the packaged win-x64 AppPilot helper is absent; composition/load checks still work but a live effect smoke cannot run" });
  }

  // Install the feature-branch sources for loading (normal profile only).
  if (options.profile === "normal") {
    const extensionRoot = path.join(agentDir, "extensions");
    mkdirSync(extensionRoot, { recursive: true, mode: 0o700 });
    for (const [name, source] of [["app-pilot", APP_PILOT_SOURCE], ["workflow", WORKFLOW_SOURCE]]) {
      const destination = path.join(extensionRoot, name);
      rmSync(destination, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      copyExtensionSource(source, destination);
      changedPaths.push(destination);
      record("install-extension", name);
    }
  }

  writeJsonAtomic(path.join(target, "target-binding.json"), binding, 0o600);
  changedPaths.push(path.join(target, "target-binding.json"));
  record("write-target-binding", "deployment-owned target identity + policy");
  writeCredentials(path.join(target, "credentials.json"), credentialRecord({ selection, key: auth.key }));
  changedPaths.push(path.join(target, "credentials.json"));
  record("write-credentials", `deployment-owned api_key for ${model.provider} (no key in output)`);

  const nextSettings = applySettings(settingsRead.value, selection);
  writeJsonAtomic(settingsPath, nextSettings, 0o600);
  changedPaths.push(settingsPath);
  record("write-settings", "workflow.appPilot.enabled + workflow.appPilotManagedChild only");

  // Provisioning record before locking so an idempotent re-run can prove identity.
  const provisioning = {
    version: 1,
    deploymentId: selection.deploymentId,
    generation: selection.generation,
    profile: options.profile,
    createdAt: new Date().toISOString(),
    selectionDigest: sha256(JSON.stringify(selection)),
    packageRoot,
    entry,
    resourceRoot,
    backupDir: backupDir ?? null,
    acl: options.acl,
  };
  writeJsonAtomic(provisioningFile, provisioning, 0o600);
  changedPaths.push(provisioningFile);

  // Lock the protected roots/files and prove the runtime account cannot write.
  if (options.acl === "auto") {
    // Lock FILES before the directory ACEs: the inheritable directory deny
    // includes WA, so a later chmod on a child would fail with EPERM.
    const locks = [
      [entry, "file"],
      [path.join(target, "credentials.json"), "file"],
      [path.join(target, "target-binding.json"), "file"],
      [packageRoot, "directory"],
      [resourceRoot, "directory"],
    ];
    for (const [file, kind] of locks) {
      if (kind === "file" && existsSync(file) && process.platform !== "win32") chmodSync(file, 0o400);
      lockReadOnly(file);
    }
    record("lock-acl", "deny write to the runtime account (package/resource roots + credential/binding files)");
    verifyReadOnly([
      ["package root", packageRoot, "directory"],
      ["entry", entry, "file"],
      ["resource root", resourceRoot, "directory"],
      ["credentials", path.join(target, "credentials.json"), "file"],
      ["target-binding", path.join(target, "target-binding.json"), "file"],
    ]);
    record("verify-readonly", "real exclusive-create/read-write probes denied");
  } else {
    warnings.push({ code: "ACL_SKIPPED", message: "--acl none: the deployment is writable and the reader will refuse WRITABLE_DEPLOYMENT (fixture only)" });
  }

  if (backupDir) {
    const manifestFile = path.join(backupDir, "manifest.json");
    if (existsSync(manifestFile)) {
      const manifest = readJson(manifestFile, "BACKUP_INVALID");
      manifest.completed = true;
      manifest.completedAt = new Date().toISOString();
      manifest.steps = [...(Array.isArray(manifest.steps) ? manifest.steps : []), ...steps];
      writeJsonAtomic(manifestFile, manifest, 0o600);
    }
  }

  return {
    exitCode: EXIT.ok,
    report: {
      mode: "provisioned",
      profile: options.profile,
      target,
      agentDir,
      settingsPath,
      packageRoot,
      entry,
      resourceRoot,
      deploymentId: selection.deploymentId,
      generation: selection.generation,
      model,
      auth: { provider: model.provider, ref: authRef, keyInOutput: false },
      selectionDigest: sha256(JSON.stringify(selection)),
      backupDir: backupDir ?? null,
      changedPaths,
      steps,
      warnings,
      rollback: backupDir ? `node scripts/provision-app-pilot-test.mjs --target "${target}" --rollback --backup-dir "${backupDir}"` : null,
    },
  };
}

async function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
    if (options.help) {
      process.stdout.write(`${USAGE}\n`);
      return EXIT.ok;
    }
    if (options.rollback) {
      const { target, workspace, agentDir } = resolvePaths(options);
      containmentChecks({ options, target, workspace, agentDir });
      const report = await rollback(options);
      process.stdout.write(`${JSON.stringify({ script: "provision-app-pilot-test", version: 1, ...report }, null, 2)}\n`);
      return EXIT.ok;
    }
    const { exitCode, report } = await provision(options);
    process.stdout.write(`${JSON.stringify({ script: "provision-app-pilot-test", version: 1, ...report }, null, 2)}\n`);
    return exitCode;
  } catch (error) {
    if (error instanceof ProvisionError) {
      process.stdout.write(`${JSON.stringify({ script: "provision-app-pilot-test", version: 1, result: "refused", code: error.code, message: error.message }, null, 2)}\n`);
      return error.exitCode;
    }
    process.stdout.write(`${JSON.stringify({ script: "provision-app-pilot-test", version: 1, result: "failed", code: "IO_FAILED", message: safeMessage(error) }, null, 2)}\n`);
    return EXIT.io;
  }
}

const exitCode = await main();
process.exitCode = exitCode;
