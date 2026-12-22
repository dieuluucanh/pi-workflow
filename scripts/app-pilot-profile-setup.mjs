#!/usr/bin/env node
/**
 * app-pilot-profile-setup.mjs — advanced/legacy optional explicit settings writer for
 * AppPilot in the normal Pi profile.
 *
 * The zero-setup local path needs no setup script: schema 5 defaults to enabled
 * `mode: "local"` in a normal Windows Pi profile. This script is retained only as
 * optional advanced/test tooling for explicitly writing/unwinding a
 * `workflow.appPilot` section (schema 5 local by default; `--approval session`
 * opts into the legacy session approval window). It touches exactly one key:
 * `workflow.appPilot`. Everything else in the settings file (other workflow keys,
 * packages, extensions, auth) is preserved at the key level.
 *
 * Guarantees:
 *   - Preview is the default. Nothing is written without `--apply`.
 *   - The exact preimage of `workflow.appPilot` (or its absence) is written to a
 *     manifest before the settings file is replaced; `--undo` restores that
 *     preimage and refuses when the live section no longer matches what this
 *     script wrote (unless the human passes `--force`).
 *   - Writes are atomic (temp file + rename) and re-parsed before rename.
 *   - The new section is validated with the same resolver the extension uses.
 *   - A project `.pi/settings.json` carrying `workflow.appPilot` is refused: the
 *     beta posture is global-only and a project override would silently win.
 *   - The legacy `workflow.appPilotManagedChild` lane is refused, never migrated.
 *
 * Usage:
 *   node scripts/app-pilot-profile-setup.mjs --setup            # preview
 *   node scripts/app-pilot-profile-setup.mjs --setup --apply
 *   node scripts/app-pilot-profile-setup.mjs --setup --apply \
 *       --vision-provider openai --vision-model gpt-4o \
 *       --vision-endpoint https://api.openai.com/v1/chat/completions
 *   node scripts/app-pilot-profile-setup.mjs --undo             # preview
 *   node scripts/app-pilot-profile-setup.mjs --undo --apply
 *
 * Exit codes: 0 ok, 1 refused/invalid, 2 usage error.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveAppPilotConfig } from "../agent/extensions/app-pilot/config.ts";

const SECTION_KEY = "appPilot";
const LEGACY_KEY = "appPilotManagedChild";
const MANIFEST_VERSION = 1;

export const PROFILE_SETUP_DEFAULTS = Object.freeze({
  approval: "per-action",
  sessionMinutes: 15,
  sessionActions: 40,
});

/** The exact section this script writes. Unknown options are refused, never inferred. */
export function buildAppPilotSection(options = {}) {
  const approval = options.approval ?? PROFILE_SETUP_DEFAULTS.approval;
  if (approval !== "session" && approval !== "per-action") {
    throw new Error("approval must be session or per-action");
  }
  const sessionMinutes = options.sessionMinutes ?? PROFILE_SETUP_DEFAULTS.sessionMinutes;
  const sessionActions = options.sessionActions ?? PROFILE_SETUP_DEFAULTS.sessionActions;
  if (!Number.isSafeInteger(sessionMinutes) || sessionMinutes < 1 || sessionMinutes > 60) {
    throw new Error("sessionMinutes must be an integer in 1..60");
  }
  if (!Number.isSafeInteger(sessionActions) || sessionActions < 1 || sessionActions > 200) {
    throw new Error("sessionActions must be an integer in 1..200");
  }
  const section = {
    version: 5,
    enabled: true,
    mode: "local",
    approval,
    beta: { sessionMinutes, sessionActions },
  };
  const vision = options.vision;
  if (vision !== undefined) {
    if (!vision || typeof vision !== "object" || Array.isArray(vision)) throw new Error("vision must be an object");
    const allowed = ["endpoint", "model", "provider"];
    if (Object.keys(vision).length !== 3 || !allowed.every((key) => Object.hasOwn(vision, key))) {
      throw new Error("vision requires exactly endpoint, model and provider");
    }
    section.vision = { endpoint: vision.endpoint, model: vision.model, provider: vision.provider };
  }
  const validated = resolveAppPilotConfig(section, { source: "global-settings" });
  if (!validated.ok) throw new Error(validated.error);
  return Object.freeze(section);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deepEqual(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** Read one section from a parsed settings object without inventing structure. */
function readSection(settings, key) {
  const workflow = isPlainObject(settings?.workflow) ? settings.workflow : undefined;
  return workflow && Object.hasOwn(workflow, key) ? { present: true, value: workflow[key] } : { present: false, value: undefined };
}

/**
 * Plan the setup against already-parsed settings. Pure: no filesystem access.
 * Returns `{ ok: true, next, changes }` or `{ ok: false, error }`.
 */
export function planSetup({ settings, projectSettings, options = {} }) {
  if (!isPlainObject(settings)) return { ok: false, error: "settings root must be a JSON object" };
  if (settings.workflow !== undefined && !isPlainObject(settings.workflow)) {
    return { ok: false, error: "settings workflow must be an object" };
  }
  if (isPlainObject(settings.workflow) && Object.hasOwn(settings.workflow, LEGACY_KEY)) {
    return { ok: false, error: `settings carry the legacy workflow.${LEGACY_KEY} lane; refusing to mix it with the beta lane` };
  }
  if (projectSettings !== undefined) {
    if (!isPlainObject(projectSettings)) return { ok: false, error: "project settings root must be a JSON object" };
    const projectSection = readSection(projectSettings, SECTION_KEY);
    if (projectSection.present) {
      return {
        ok: false,
        error: `project settings already contain workflow.${SECTION_KEY}; the beta posture is global-only. Remove it from the project file first.`,
      };
    }
  }
  let section;
  try {
    section = buildAppPilotSection(options);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const next = clone(settings);
  next.workflow = isPlainObject(next.workflow) ? next.workflow : {};
  next.workflow[SECTION_KEY] = clone(section);
  const previous = readSection(settings, SECTION_KEY);
  const changes = [];
  if (!previous.present) changes.push(`add workflow.${SECTION_KEY}`);
  else changes.push(`replace workflow.${SECTION_KEY}`);
  return {
    ok: true,
    next,
    section,
    previous: clone(previous.value),
    previousPresent: previous.present,
    changes,
  };
}

/** Plan the restore of one manifest preimage. Pure: no filesystem access. */
export function planUndo({ settings, manifest, force = false }) {
  if (!isPlainObject(settings)) return { ok: false, error: "settings root must be a JSON object" };
  if (!isPlainObject(manifest) || manifest.version !== MANIFEST_VERSION) {
    return { ok: false, error: `manifest must be version ${MANIFEST_VERSION}` };
  }
  if (!manifest.previous || typeof manifest.previous.present !== "boolean") {
    return { ok: false, error: "manifest is missing its previous-section preimage" };
  }
  const current = readSection(settings, SECTION_KEY);
  if (!force && !deepEqual(current.value, manifest.written)) {
    return {
      ok: false,
      error: `workflow.${SECTION_KEY} no longer matches what this script wrote; refusing a destructive undo (pass --force to overwrite)`,
    };
  }
  const next = clone(settings);
  if (settings.workflow !== undefined && !isPlainObject(settings.workflow)) {
    return { ok: false, error: "settings workflow must be an object" };
  }
  if (manifest.previous.present) {
    next.workflow = isPlainObject(next.workflow) ? next.workflow : {};
    next.workflow[SECTION_KEY] = clone(manifest.previous.value);
    return { ok: true, next, changes: [`restore workflow.${SECTION_KEY}`] };
  }
  if (isPlainObject(next.workflow)) {
    delete next.workflow[SECTION_KEY];
    if (Object.keys(next.workflow).length === 0 && manifest.workflowWasPresent === false) delete next.workflow;
  }
  return { ok: true, next, changes: [`remove workflow.${SECTION_KEY}`] };
}

function readJsonFile(file) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (error) {
    if (error && error.code === "ENOENT") return { ok: true, value: undefined };
    return { ok: false, error: `cannot read ${file}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

function atomicWriteJson(file, value) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const text = `${JSON.stringify(value, null, 2)}\n`;
  JSON.parse(text);
  fs.writeFileSync(temp, text, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temp, file);
}

export function resolveAgentDir({ env = process.env, home = os.homedir() } = {}) {
  if (env.PI_CODING_AGENT_DIR && env.PI_CODING_AGENT_DIR.trim()) return path.resolve(env.PI_CODING_AGENT_DIR.trim());
  return path.join(home, ".pi", "agent");
}

function defaultBackupDir(agentDir) {
  return path.join(agentDir, "tmp", "app-pilot-profile");
}

function latestManifest(directory) {
  let names;
  try {
    names = fs.readdirSync(directory).filter((name) => /^app-pilot-profile-.*\.json$/.test(name)).sort();
  } catch {
    return undefined;
  }
  if (names.length === 0) return undefined;
  return path.join(directory, names[names.length - 1]);
}

export function parseArgs(argv) {
  const options = { setup: false, undo: false, apply: false, force: false, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} requires a value`);
      index += 1;
      return next;
    };
    if (arg === "--setup") options.setup = true;
    else if (arg === "--undo") options.undo = true;
    else if (arg === "--apply") options.apply = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--agent-dir") options.agentDir = value();
    else if (arg === "--cwd") options.cwd = value();
    else if (arg === "--backup-dir") options.backupDir = value();
    else if (arg === "--manifest") options.manifest = value();
    else if (arg === "--approval") options.approval = value();
    else if (arg === "--session-minutes") options.sessionMinutes = Number(value());
    else if (arg === "--session-actions") options.sessionActions = Number(value());
    else if (arg === "--vision-provider") options.visionProvider = value();
    else if (arg === "--vision-model") options.visionModel = value();
    else if (arg === "--vision-endpoint") options.visionEndpoint = value();
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!options.help && options.setup === options.undo) throw new Error("choose exactly one of --setup or --undo");
  return options;
}

function usage() {
  return [
    "Usage:",
    "  node scripts/app-pilot-profile-setup.mjs --setup [--apply] [options]",
    "  node scripts/app-pilot-profile-setup.mjs --undo  [--apply] [--force] [--manifest <file>]",
    "",
    "Options:",
    "  --agent-dir <dir>        Pi agent dir (default: $PI_CODING_AGENT_DIR or ~/.pi/agent)",
    "  --cwd <dir>              Project dir whose .pi/settings.json is checked (default: current dir)",
    "  --backup-dir <dir>       Where undo manifests are written",
    "  --approval <mode>        per-action (default) or optional session",
    "  --session-minutes <n>    Optional session window minutes (1..60)",
    "  --session-actions <n>    Optional session action cap (1..200)",
    "  --vision-provider <p>    Vision broker provider",
    "  --vision-model <m>       Vision broker model",
    "  --vision-endpoint <url>  Pinned HTTPS /v1/chat/completions endpoint",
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
  if (options.setup && (options.visionProvider || options.visionModel || options.visionEndpoint)) {
    if (!(options.visionProvider && options.visionModel && options.visionEndpoint)) {
      console.error("vision setup requires all of --vision-provider, --vision-model and --vision-endpoint");
      return 2;
    }
  }
  const agentDir = options.agentDir ? path.resolve(options.agentDir) : resolveAgentDir();
  const settingsPath = path.join(agentDir, "settings.json");
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const projectPath = path.join(cwd, ".pi", "settings.json");
  const backupDir = options.backupDir ? path.resolve(options.backupDir) : defaultBackupDir(agentDir);

  const settingsRead = readJsonFile(settingsPath);
  if (!settingsRead.ok) {
    console.error(settingsRead.error);
    return 1;
  }
  const settings = settingsRead.value ?? {};
  const projectRead = readJsonFile(projectPath);
  if (!projectRead.ok) {
    console.error(projectRead.error);
    return 1;
  }

  if (options.setup) {
    const vision = options.visionProvider
      ? { provider: options.visionProvider, model: options.visionModel, endpoint: options.visionEndpoint }
      : undefined;
    const plan = planSetup({
      settings,
      projectSettings: projectRead.value,
      options: {
        approval: options.approval,
        sessionMinutes: options.sessionMinutes,
        sessionActions: options.sessionActions,
        ...(vision ? { vision } : {}),
      },
    });
    if (!plan.ok) {
      console.error(`refused: ${plan.error}`);
      return 1;
    }
    const result = {
      mode: options.apply ? "applied" : "preview",
      settingsPath,
      changes: plan.changes,
      section: plan.section,
      previousPresent: plan.previousPresent,
    };
    if (!options.apply) {
      console.log(JSON.stringify(result, null, 2));
      console.log("\nPreview only. Re-run with --apply to write.");
      return 0;
    }
    const manifest = {
      version: MANIFEST_VERSION,
      createdAt: new Date().toISOString(),
      settingsPath,
      workflowWasPresent: Object.hasOwn(settings, "workflow"),
      previous: { present: plan.previousPresent, value: clone(plan.previous) },
      written: clone(plan.section),
    };
    fs.mkdirSync(backupDir, { recursive: true });
    const manifestPath = path.join(backupDir, `app-pilot-profile-${new Date().toISOString().replaceAll(":", "-")}-${process.pid}.json`);
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      atomicWriteJson(settingsPath, plan.next);
      JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    } catch (error) {
      console.error(`write failed: ${error instanceof Error ? error.message : String(error)}`);
      console.error(`preimage manifest: ${manifestPath}`);
      return 1;
    }
    console.log(JSON.stringify({ ...result, manifestPath }, null, 2));
    return 0;
  }

  const manifestPath = options.manifest ? path.resolve(options.manifest) : latestManifest(backupDir);
  if (!manifestPath) {
    console.error(`no undo manifest found in ${backupDir}; nothing to undo`);
    return 1;
  }
  const manifestRead = readJsonFile(manifestPath);
  if (!manifestRead.ok) {
    console.error(manifestRead.error);
    return 1;
  }
  if (path.resolve(manifestRead.value?.settingsPath ?? "") !== settingsPath) {
    console.error(`manifest belongs to ${manifestRead.value?.settingsPath ?? "an unknown settings file"}, not ${settingsPath}`);
    return 1;
  }
  const plan = planUndo({ settings, manifest: manifestRead.value, force: options.force });
  if (!plan.ok) {
    console.error(`refused: ${plan.error}`);
    return 1;
  }
  const result = { mode: options.apply ? "applied" : "preview", settingsPath, manifestPath, changes: plan.changes };
  if (!options.apply) {
    console.log(JSON.stringify(result, null, 2));
    console.log("\nPreview only. Re-run with --apply to write.");
    return 0;
  }
  atomicWriteJson(settingsPath, plan.next);
  console.log(JSON.stringify(result, null, 2));
  return 0;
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

export { main as runProfileSetup };
