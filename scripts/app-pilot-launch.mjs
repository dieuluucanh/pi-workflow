#!/usr/bin/env node
/**
 * app-pilot-launch.mjs — one command to try AppPilot in a real Pi terminal.
 *
 * It reuses the normal Pi profile (model configuration, `auth.json`, sessions) in
 * place and loads exactly one extension explicitly: this worktree's AppPilot. It
 * does not copy or print secrets, does not install into
 * `<agentDir>/extensions`, and does not change the default model.
 *
 * The tool surface is pinned to `app_pilot_*`: no shell, file editing, browser or
 * MCP fallback is reachable from the model during the test. Extension discovery
 * is disabled (`-ne`); the only extra module loaded is the profile's own
 * `models.ts` when it exists, because custom model definitions live there. That
 * module is loaded explicitly, by path, never as a directory scan.
 *
 * Usage:
 *   node scripts/app-pilot-launch.mjs --check
 *   node scripts/app-pilot-launch.mjs
 *   node scripts/app-pilot-launch.mjs --model provider/model
 *
 * Exit codes: 0 ok / child exit code, 1 readiness refusal, 2 usage error.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appPilotSettingsPaths, readAppPilotConfig } from "../agent/extensions/app-pilot/config.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const APP_PILOT_INDEX = path.join(ROOT, "agent", "extensions", "app-pilot", "index.ts");
const APP_PILOT_DIR = path.dirname(APP_PILOT_INDEX);
const NATIVE_BUNDLE = path.join(APP_PILOT_DIR, "native", "artifacts", "win-x64");
const NATIVE_HELPER = path.join(NATIVE_BUNDLE, "AppPilot.Helper.exe");
const NATIVE_JOURNAL_HOST = path.join(NATIVE_BUNDLE, "AppPilot.JournalHost.exe");
/** The exact model-facing surface for this test. Never widened at runtime. */
export const APP_PILOT_TOOL_ALLOWLIST = "app_pilot_*";

export function resolveAgentDir({ env = process.env, home = os.homedir() } = {}) {
  if (env.PI_CODING_AGENT_DIR && env.PI_CODING_AGENT_DIR.trim()) return path.resolve(env.PI_CODING_AGENT_DIR.trim());
  return path.join(home, ".pi", "agent");
}

/** A neutral directory: no project `.pi/settings.json`, no repo trust state. */
export function neutralWorkingDirectory(agentDir) {
  return path.join(agentDir, "tmp", "app-pilot-launch");
}

function exists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Resolve a runnable Pi CLI. Prefer the packaged JS entry (no shell quoting for
 * the `app_pilot_*` pattern); fall back to the PATH shim.
 */
export function resolvePiCommand({ env = process.env, platform = process.platform } = {}) {
  if (env.PI_CLI) {
    const resolved = path.resolve(env.PI_CLI);
    if (/\.[cm]?js$/u.test(resolved)) return { command: process.execPath, prefix: [resolved], source: "PI_CLI" };
    return { command: resolved, prefix: [], source: "PI_CLI" };
  }
  const shim = platform === "win32" ? "pi.cmd" : "pi";
  const found = spawnSync(platform === "win32" ? "where" : "which", [shim], { encoding: "utf8", windowsHide: true });
  const firstLine = String(found.stdout ?? "").split(/\r?\n/u).map((line) => line.trim()).find(Boolean);
  if (found.status === 0 && firstLine) {
    const cliJs = path.join(path.dirname(firstLine), "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
    if (exists(cliJs)) return { command: process.execPath, prefix: [cliJs], source: "path-shim" };
    return { command: firstLine, prefix: [], source: "path-shim", shell: platform === "win32" };
  }
  return { command: "pi", prefix: [], source: "PATH", shell: platform === "win32" };
}

/**
 * Build the complete child argument list. Pure: no process or filesystem work.
 *
 * The normal profile's packages/extensions still load (they register the user's
 * model providers and auth), but the *tool* surface is pinned to
 * `app_pilot_*`, so no shell, file-editing, browser or MCP tool is reachable.
 * `--isolated-extensions` switches to `-ne` and loads only AppPilot.
 */
export function buildLaunchArgs({ model, isolatedExtensions = false, sessionDir } = {}) {
  const args = ["-e", APP_PILOT_INDEX];
  if (isolatedExtensions) args.push("-ne");
  args.push("-t", APP_PILOT_TOOL_ALLOWLIST, "--no-mcp");
  if (sessionDir) args.push("--session-dir", sessionDir);
  if (model) args.push("--model", model);
  return args;
}

/** One effective Pi profile, forwarded to the child; the explicit flag wins. */
export function childEnvironment({ agentDir, env = process.env } = {}) {
  if (typeof agentDir !== "string" || !agentDir.trim()) throw new Error("agentDir is required");
  return { ...env, PI_CODING_AGENT_DIR: path.resolve(agentDir) };
}

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Operator-side build identity: native manifest + helper + extension entry. */
export function computeBuildId({ helperPath = NATIVE_HELPER, indexPath = APP_PILOT_INDEX } = {}) {
  const manifestPath = path.join(path.dirname(helperPath), "app-pilot-native-assets.json");
  const journalHost = path.join(path.dirname(helperPath), "AppPilot.JournalHost.exe");
  const parts = [sha256File(manifestPath), sha256File(helperPath), sha256File(indexPath), sha256File(journalHost)];
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16);
}

/** `auth.json` provider credential presence, reported as a boolean only. */
function providerCredentialPresent(auth, provider) {
  if (!auth || typeof auth !== "object") return false;
  const entry = auth[provider];
  if (!entry || typeof entry !== "object") return false;
  return Boolean(entry.key || entry.access || entry.refresh || entry.token);
}

/**
 * Readiness checks, in the order a human should fix them. Each returns a single
 * plain-language error; nothing is written and no desktop access happens.
 */
export async function checkReadiness({
  agentDir,
  cwd,
  env = process.env,
  pi = resolvePiCommand({ env }),
  validateNativeBundle,
} = {}) {
  const errors = [];
  const notes = [];
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 22) errors.push(`Pi needs Node 22.19 or newer; this terminal is on Node ${process.version}.`);
  if (!exists(APP_PILOT_INDEX)) errors.push(`The AppPilot extension entry is missing from this worktree (${APP_PILOT_INDEX}).`);
  if (!pi || (!pi.command && !pi.prefix?.length)) errors.push("The Pi CLI was not found. Install it or set PI_CLI to the CLI entry.");
  if (pi?.source === "PATH" || pi?.source === "pi.cmd") notes.push("Pi CLI resolved from PATH.");
  if (!exists(NATIVE_HELPER)) errors.push("The packaged AppPilot helper is missing. Build the native bundle with `npm run build:native` in agent/extensions/app-pilot before launching.");
  if (!exists(NATIVE_JOURNAL_HOST)) errors.push("The packaged AppPilot journal host is missing. Build the native bundle before launching.");

  let buildId;
  if (errors.length === 0 && validateNativeBundle) {
    try {
      const verified = await validateNativeBundle(NATIVE_HELPER, APP_PILOT_DIR);
      notes.push(`Native bundle verified before cache write (schema ${verified.manifest.schema}, ${verified.manifest.files.length} files).`);
      buildId = computeBuildId();
    } catch (error) {
      errors.push(`The packaged native bundle failed verification: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }

  const settingsPath = path.join(agentDir, "settings.json");
  const settings = readJson(settingsPath);
  const projectPath = path.join(cwd, ".pi", "settings.json");
  const project = readJson(projectPath);
  if (project?.workflow && Object.hasOwn(project.workflow, "appPilot")) {
    errors.push(`The project at ${cwd} carries its own workflow.appPilot; launch from a neutral directory instead.`);
  } else {
    // Zero-setup local posture is the schema 5 default: a missing settings file is fine.
    const resolved = readAppPilotConfig(appPilotSettingsPaths(cwd, agentDir));
    if (!resolved.ok) {
      errors.push(`AppPilot configuration is invalid: ${resolved.error}.`);
    } else {
      const value = resolved.config.value;
      if (!value.enabled || value.mode === "off") {
        errors.push('AppPilot is disabled in global settings; set workflow.appPilot.enabled true or remove "mode": "off" to use the zero-setup local default.');
      } else {
        notes.push(`AppPilot zero-setup configuration resolved: enabled, mode=${value.mode}.`);
      }
      const section = settings?.workflow?.appPilot;
      const vision = section?.vision ?? value.vision;
      if (vision && typeof vision === "object") {
        const auth = readJson(path.join(agentDir, "auth.json"));
        if (providerCredentialPresent(auth, vision.provider)) {
          notes.push(`Vision broker credential present for '${vision.provider}'.`);
        } else {
          errors.push(`The configured vision broker provider '${vision.provider}' has no stored credential in this profile; remove the optional broker config to use the active image-capable model, or add the credential.`);
        }
      } else {
        notes.push("No vision broker configured; capture/describe use the active image-capable model automatically, and text-only models refuse visual-only actions.");
      }
    }
  }
  return { ok: errors.length === 0, errors, notes, buildId, pi: pi?.source ?? "unknown", settingsPath };
}

export function parseArgs(argv) {
  const options = { check: false, isolatedExtensions: false, dryRun: false, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} requires a value`);
      index += 1;
      return next;
    };
    if (arg === "--check") options.check = true;
    else if (arg === "--isolated-extensions") options.isolatedExtensions = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--agent-dir") options.agentDir = value();
    else if (arg === "--model") options.model = value();
    else if (arg === "--session-dir") options.sessionDir = value();
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

function usage() {
  return [
    "Usage:",
    "  node scripts/app-pilot-launch.mjs --check     # readiness + build id, no launch",
    "  node scripts/app-pilot-launch.mjs             # launch Pi with only AppPilot tools",
    "",
    "Options:",
    "  --agent-dir <dir>       Pi agent dir (default: $PI_CODING_AGENT_DIR or ~/.pi/agent)",
    "  --model <provider/id>   Override the model for this run only",
    "  --isolated-extensions   Load only AppPilot (-ne); custom model providers will be unavailable",
    "  --session-dir <dir>     Keep this run's sessions separate",
    "  --dry-run               Print the launch command instead of running it",
  ].join("\n");
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(String(error.message));
    console.error(usage());
    return 2;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }
  const inheritedProfile = process.env.PI_CODING_AGENT_DIR ? path.resolve(process.env.PI_CODING_AGENT_DIR) : undefined;
  const agentDir = options.agentDir ? path.resolve(options.agentDir) : resolveAgentDir();
  const cwd = neutralWorkingDirectory(agentDir);
  fs.mkdirSync(cwd, { recursive: true });
  let validateNativeBundle;
  try {
    ({ validateNativeBundle } = await import(pathToFileURL(path.join(APP_PILOT_DIR, "native-assets.ts")).href));
  } catch {
    validateNativeBundle = undefined;
  }
  const readiness = await checkReadiness({ agentDir, cwd, validateNativeBundle });
  if (options.agentDir && inheritedProfile && inheritedProfile !== agentDir) {
    readiness.notes.push(`--agent-dir overrides PI_CODING_AGENT_DIR (${inheritedProfile}) for this run`);
  }

  if (options.check) {
    const payload = { ok: readiness.ok, buildId: readiness.buildId ?? null, pi: readiness.pi, settingsPath: readiness.settingsPath, errors: readiness.errors, notes: readiness.notes };
    console.log(JSON.stringify(payload, null, 2));
    return readiness.ok ? 0 : 1;
  }
  if (!readiness.ok) {
    console.error("AppPilot is not ready:");
    for (const message of readiness.errors) console.error(`  - ${message}`);
    console.error("Run `node scripts/app-pilot-launch.mjs --check` after fixing the first item.");
    return 1;
  }

  const pi = resolvePiCommand();
  const args = [...(pi.prefix ?? []), ...buildLaunchArgs({ model: options.model, isolatedExtensions: options.isolatedExtensions, sessionDir: options.sessionDir })];
  const printable = [pi.command, ...args].map((part) => (part.includes(" ") ? JSON.stringify(part) : part)).join(" ");
  if (options.dryRun) {
    console.log(JSON.stringify({ cwd, agentDir, command: printable, buildId: readiness.buildId, notes: readiness.notes }, null, 2));
    return 0;
  }
  console.log(`AppPilot build ${readiness.buildId ?? "unverified"}; loading ${path.relative(ROOT, APP_PILOT_INDEX)} with tools pinned to ${APP_PILOT_TOOL_ALLOWLIST}.`);
  console.log("Ask in plain language (for example: \"Use AppPilot to type Hello in this editor. Don't save.\"). Watch the real desktop. /app-pilot stop stops everything.");
  // A PATH shim is a `.cmd` on Windows; invoke it through the interpreter directly
  // instead of using a shell-parsed command string.
  const useShell = Boolean(pi.shell) && !(pi.prefix && pi.prefix.length);
  const command = useShell ? (process.env.ComSpec || "cmd.exe") : pi.command;
  const commandArgs = useShell ? ["/d", "/s", "/c", pi.command, ...args] : args;
  const child = spawn(command, commandArgs, { cwd, stdio: "inherit", shell: false, env: childEnvironment({ agentDir, env: process.env }) });
  return await new Promise((resolve) => {
    child.on("error", (error) => {
      console.error(`Could not start Pi: ${error.message}`);
      resolve(1);
    });
    child.on("exit", (code, signal) => resolve(signal ? 1 : code ?? 0));
  });
}

const invokedDirectly =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`\n✗ ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}

export { main as runLauncher };
