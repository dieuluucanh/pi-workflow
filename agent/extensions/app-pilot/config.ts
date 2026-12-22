/** Independent, user-owned AppPilot configuration schema. Defaults never write settings or create grants. */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  APP_PILOT_LAUNCH_CATALOG_FIELD,
  EMPTY_APP_PILOT_LAUNCH_CATALOG,
  resolveAppPilotLaunchCatalog,
  type AppPilotLaunchCatalog,
  type AppPilotLaunchCatalogSource,
} from "./launch-catalog.ts";

/**
 * Schema 5 makes the zero-setup local production posture the default: an
 * installed/loaded profile is enabled with `mode: "local"` and requires no
 * settings file, env flag, qualification manifest or worker environment.
 * `off` is the single user-facing disable value. Schema 4's explicit `beta`
 * value remains accepted for existing files (and the optional session approval
 * window); schema 1/2/3 migrate with default local mode, an empty catalog and
 * no vision broker. Mode/approval/beta remain global-only operator fields.
 */
export const APP_PILOT_CONFIG_VERSION = 5 as const;
export const APP_PILOT_CONFIG_LEGACY_VERSIONS = Object.freeze([1, 2, 3, 4] as const);
export const APP_PILOT_CONFIG_PRE_POSTURE_VERSIONS = Object.freeze([1, 2, 3] as const);
export const APP_PILOT_VISION_FIELD = "vision" as const;
export const APP_PILOT_MODE_FIELD = "mode" as const;
export const APP_PILOT_APPROVAL_FIELD = "approval" as const;
export const APP_PILOT_BETA_FIELD = "beta" as const;
export type AppPilotMode = "off" | "local" | "beta";
export type AppPilotApprovalMode = "session" | "per-action";
export type AppPilotBetaConfig = Readonly<{ sessionMinutes: number; sessionActions: number }>;
export type AppPilotVisionConfig = Readonly<{ endpoint: string; model: string; provider: string }>;
export const APP_PILOT_DEFAULTS = Object.freeze({
  enabled: true,
  maxActionsPerSession: 1000,
  evidenceRetentionDays: 7,
  evidenceMaxMiB: 500,
  launchCatalog: EMPTY_APP_PILOT_LAUNCH_CATALOG,
  mode: "local" as AppPilotMode,
  approval: "per-action" as AppPilotApprovalMode,
  beta: Object.freeze({ sessionMinutes: 15, sessionActions: 40 }) as AppPilotBetaConfig,
});
export type AppPilotConfigSource = "settings" | "global" | "project" | "default";
export type AppPilotConfigValues = {
  enabled: boolean;
  maxActionsPerSession: number;
  evidenceRetentionDays: number;
  evidenceMaxMiB: number;
  /** Present whenever the owner config was resolved from settings; launch-only ports may omit it. */
  launchCatalog?: AppPilotLaunchCatalog;
  /** Optional global-only broker destination; absent means unconfigured, never a default. */
  vision?: AppPilotVisionConfig;
  /** Local production mode (`local`), explicit legacy `beta`, or `off` to disable. */
  mode: AppPilotMode;
  /** Session approval auto-confirms only per-effect sensitive exact actions. */
  approval: AppPilotApprovalMode;
  /** Beta session window over the existing per-session action budget. */
  beta: AppPilotBetaConfig;
};
export type EffectiveAppPilotConfig = Readonly<{ value: Readonly<AppPilotConfigValues>; provenance: Readonly<Record<keyof AppPilotConfigValues, AppPilotConfigSource>> }>;
export type AppPilotConfigResult = { ok: true; config: EffectiveAppPilotConfig } | { ok: false; error: string };
export type AppPilotSettingsPaths = Readonly<{ global: string; project: string }>;
export type ResolveAppPilotConfigOptions = Readonly<{ /** Only the global settings file may carry `launchCatalog`. */ source?: AppPilotLaunchCatalogSource }>;
export function appPilotSettingsPaths(cwd: string, agentDir: string): AppPilotSettingsPaths { return Object.freeze({ global: path.join(agentDir, "settings.json"), project: path.join(cwd, ".pi", "settings.json") }); }

const PROJECT_CATALOG_DENIED = `project settings may not contain workflow.appPilot.${APP_PILOT_LAUNCH_CATALOG_FIELD}; launch catalog edits are explicit global human/admin operations`;
const PROJECT_VISION_DENIED = "project settings may not contain workflow.appPilot.vision; the broker destination is an explicit global operator configuration";
const PROJECT_BETA_DENIED = "project settings may not contain workflow.appPilot.mode, approval or beta; the beta posture is an explicit global operator configuration";
const GLOBAL_BETA_REQUIRED = "AppPilot mode, approval and beta may only come from the global settings file";
const BETA_FIELDS = [APP_PILOT_MODE_FIELD, APP_PILOT_APPROVAL_FIELD, APP_PILOT_BETA_FIELD] as const;

/** Project overrides global field-by-field. The launch catalog is global-only and is never merged from a project. */
export function readAppPilotConfig(paths: AppPilotSettingsPaths): AppPilotConfigResult {
  const load = (file: string): { present: boolean; section?: unknown; error?: string } => {
    try {
      if (!fs.existsSync(file)) return { present: false };
      const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { present: true, error: "settings root must be an object" };
      const workflow = (raw as Record<string, unknown>).workflow;
      if (workflow === undefined) return { present: true };
      if (!workflow || typeof workflow !== "object" || Array.isArray(workflow)) return { present: true, error: "workflow settings must be an object" };
      return { present: true, section: (workflow as Record<string, unknown>).appPilot };
    } catch { return { present: true, error: "settings file is unreadable or invalid JSON" }; }
  };
  const global = load(paths.global), project = load(paths.project);
  if (global.error || project.error) return { ok: false, error: global.error ?? project.error! };
  const globalSection = global.section;
  const projectSection = project.section;
  if (globalSection !== undefined && (!globalSection || typeof globalSection !== "object" || Array.isArray(globalSection))) return { ok: false, error: "global workflow.appPilot must be an object" };
  if (projectSection !== undefined && (!projectSection || typeof projectSection !== "object" || Array.isArray(projectSection))) return { ok: false, error: "project workflow.appPilot must be an object" };
  // Refuse a project-scoped catalog entry BEFORE any field merge or validation.
  if (projectSection && Object.hasOwn(projectSection as object, APP_PILOT_LAUNCH_CATALOG_FIELD)) return { ok: false, error: PROJECT_CATALOG_DENIED };
  if (projectSection && Object.hasOwn(projectSection as object, APP_PILOT_VISION_FIELD)) return { ok: false, error: PROJECT_VISION_DENIED };
  if (projectSection && BETA_FIELDS.some((field) => Object.hasOwn(projectSection as object, field))) return { ok: false, error: PROJECT_BETA_DENIED };
  const merged: Record<string, unknown> = {};
  for (const section of [globalSection, projectSection]) {
    if (section === undefined) continue;
    for (const [key, value] of Object.entries(section as Record<string, unknown>)) {
      if (key === APP_PILOT_LAUNCH_CATALOG_FIELD || key === APP_PILOT_VISION_FIELD || (BETA_FIELDS as readonly string[]).includes(key)) continue;
      merged[key] = value;
    }
  }
  // The catalog is read only from the protected global section, never from the merge.
  if (globalSection && Object.hasOwn(globalSection as object, APP_PILOT_LAUNCH_CATALOG_FIELD)) merged[APP_PILOT_LAUNCH_CATALOG_FIELD] = (globalSection as Record<string, unknown>)[APP_PILOT_LAUNCH_CATALOG_FIELD];
  if (globalSection && Object.hasOwn(globalSection as object, APP_PILOT_VISION_FIELD)) merged[APP_PILOT_VISION_FIELD] = (globalSection as Record<string, unknown>)[APP_PILOT_VISION_FIELD];
  for (const field of BETA_FIELDS) if (globalSection && Object.hasOwn(globalSection as object, field)) merged[field] = (globalSection as Record<string, unknown>)[field];
  const resolved = resolveAppPilotConfig(merged, { source: "global-settings" });
  if (!resolved.ok) return resolved;
  const provenance = { ...resolved.config.provenance };
  for (const key of Object.keys(provenance) as (keyof AppPilotConfigValues)[]) {
    if (provenance[key] !== "settings") continue;
    provenance[key] = key === APP_PILOT_LAUNCH_CATALOG_FIELD || (BETA_FIELDS as readonly string[]).includes(key)
      ? "global" as never
      : projectSection && Object.hasOwn(projectSection as object, key) ? "project" as never : "global" as never;
  }
  return { ok: true, config: Object.freeze({ ...resolved.config, provenance: Object.freeze(provenance) }) };
}

/**
 * Resolve one AppPilot config value. Schema 1 is migrated with an empty
 * `launchCatalog`; a schema-1 value carrying a catalog is refused. Any
 * non-global `source` may not supply a catalog.
 */
export function resolveAppPilotConfig(raw: unknown, options: ResolveAppPilotConfigOptions = {}): AppPilotConfigResult {
  if (raw === undefined || raw === null) raw = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "AppPilot config must be an object" };
  const input = raw as Record<string, unknown>;
  const version = input.version;
  const legacy = version !== undefined && (APP_PILOT_CONFIG_LEGACY_VERSIONS as readonly unknown[]).includes(version);
  const prePosture = version !== undefined && (APP_PILOT_CONFIG_PRE_POSTURE_VERSIONS as readonly unknown[]).includes(version);
  if (version !== undefined && !legacy && version !== APP_PILOT_CONFIG_VERSION) return { ok: false, error: "unsupported AppPilot config version" };
  // Schema 1-3 predate the launch catalog, vision broker and posture fields; schema 4 added them.
  if (prePosture && Object.hasOwn(input, APP_PILOT_LAUNCH_CATALOG_FIELD)) return { ok: false, error: `AppPilot config version ${String(version)} cannot carry ${APP_PILOT_LAUNCH_CATALOG_FIELD}; it migrates with an empty catalog` };
  if (prePosture && Object.hasOwn(input, APP_PILOT_VISION_FIELD)) return { ok: false, error: `AppPilot config version ${String(version)} cannot carry ${APP_PILOT_VISION_FIELD}; it migrates unconfigured` };
  if (prePosture && BETA_FIELDS.some((field) => Object.hasOwn(input, field))) return { ok: false, error: `AppPilot config version ${String(version)} cannot carry ${APP_PILOT_MODE_FIELD}, ${APP_PILOT_APPROVAL_FIELD} or ${APP_PILOT_BETA_FIELD}; it migrates with local mode` };
  for (const key of Object.keys(input)) {
    if (!["version", "enabled", "maxActionsPerSession", "evidenceRetentionDays", "evidenceMaxMiB", APP_PILOT_LAUNCH_CATALOG_FIELD, APP_PILOT_VISION_FIELD, ...BETA_FIELDS].includes(key)) return { ok: false, error: `unsupported AppPilot config field: ${key}` };
  }
  const config: AppPilotConfigValues = { ...APP_PILOT_DEFAULTS };
  const ranges = { maxActionsPerSession: [1, 10_000], evidenceRetentionDays: [1, 30], evidenceMaxMiB: [1, 2048] } as const;
  const provenance = {} as Record<keyof AppPilotConfigValues, AppPilotConfigSource>;
  for (const key of ["enabled", "maxActionsPerSession", "evidenceRetentionDays", "evidenceMaxMiB"] as const) {
    const value = input[key];
    if (value === undefined) { provenance[key] = "default"; continue; }
    if (key === "enabled") { if (typeof value !== "boolean") return { ok: false, error: "AppPilot enabled must be boolean" }; config.enabled = value; }
    else { const [min, max] = ranges[key]; if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) return { ok: false, error: `AppPilot ${key} must be an integer in ${min}..${max}` }; config[key] = value as never; }
    provenance[key] = "settings";
  }
  if (input[APP_PILOT_LAUNCH_CATALOG_FIELD] === undefined) {
    provenance[APP_PILOT_LAUNCH_CATALOG_FIELD] = "default";
  } else {
    if (options.source !== undefined && options.source !== "global-settings") return { ok: false, error: PROJECT_CATALOG_DENIED };
    const catalog = resolveAppPilotLaunchCatalog(input[APP_PILOT_LAUNCH_CATALOG_FIELD]);
    if (!catalog.ok) return { ok: false, error: `AppPilot ${APP_PILOT_LAUNCH_CATALOG_FIELD}: ${catalog.error}` };
    config[APP_PILOT_LAUNCH_CATALOG_FIELD] = catalog.value;
    provenance[APP_PILOT_LAUNCH_CATALOG_FIELD] = options.source === "global-settings" ? "global" : "settings";
  }
  if (input[APP_PILOT_VISION_FIELD] !== undefined) {
    if (options.source !== "global-settings") return { ok: false, error: PROJECT_VISION_DENIED };
    const vision = input[APP_PILOT_VISION_FIELD];
    if (!vision || typeof vision !== "object" || Array.isArray(vision)) return { ok: false, error: "AppPilot vision must be an object" };
    const record = vision as Record<string, unknown>;
    if (Object.keys(record).length !== 3 || !["endpoint", "model", "provider"].every((key) => Object.hasOwn(record, key))) return { ok: false, error: "AppPilot vision requires exactly endpoint, model and provider" };
    if (typeof record.endpoint !== "string" || typeof record.model !== "string" || typeof record.provider !== "string") return { ok: false, error: "AppPilot vision fields must be strings" };
    let url: URL | undefined;
    try { url = new URL(record.endpoint); } catch { url = undefined; }
    // A provider may publish its OpenAI-compatible API under a base path
    // (for example `https://api.commandcode.ai/provider/v1/chat/completions`).
    // The exact URL stays pinned: HTTPS, no credentials, query or fragment, and a
    // path that ends in the Chat Completions route.
    if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !url.pathname.endsWith("/v1/chat/completions") || url.href !== record.endpoint) return { ok: false, error: "AppPilot vision endpoint must be a pinned direct HTTPS Chat Completions URL ending in /v1/chat/completions" };
    // Model IDs commonly carry a provider prefix (`deepseek/deepseek-v4.1-flash`);
    // keep the value bounded and control-free but do not reject `/`.
    if (!/^[A-Za-z0-9._:/-]{1,128}$/.test(record.model) || !/^[A-Za-z0-9._-]{1,128}$/.test(record.provider)) return { ok: false, error: "AppPilot vision model/provider are out of bounds" };
    config[APP_PILOT_VISION_FIELD] = Object.freeze({ endpoint: record.endpoint, model: record.model, provider: record.provider });
    provenance[APP_PILOT_VISION_FIELD] = "settings";
  } else {
    provenance[APP_PILOT_VISION_FIELD] = "default";
  }
  let modeInput = input[APP_PILOT_MODE_FIELD];
  // Schema 1-3 have no posture field and migrate to zero-setup local mode. Schema 4's
  // stored `mode: "off"` stays off; its explicit `mode: "beta"` stays beta.
  if (modeInput === undefined) {
    modeInput = "local";
    provenance[APP_PILOT_MODE_FIELD] = "default";
  } else {
    if (options.source !== undefined && options.source !== "global-settings") return { ok: false, error: GLOBAL_BETA_REQUIRED };
    if (modeInput !== "off" && modeInput !== "local" && modeInput !== "beta") return { ok: false, error: "AppPilot mode must be off, local or beta" };
    provenance[APP_PILOT_MODE_FIELD] = "settings";
  }
  const mode = modeInput as AppPilotMode;
  const approvalInput = input[APP_PILOT_APPROVAL_FIELD];
  let approval: AppPilotApprovalMode = mode === "beta" ? "session" : "per-action";
  if (approvalInput === undefined) provenance[APP_PILOT_APPROVAL_FIELD] = "default";
  else {
    if (options.source !== undefined && options.source !== "global-settings") return { ok: false, error: GLOBAL_BETA_REQUIRED };
    if (approvalInput !== "session" && approvalInput !== "per-action") return { ok: false, error: "AppPilot approval must be session or per-action" };
    if (mode === "off") return { ok: false, error: "AppPilot approval requires local or beta mode" };
    approval = approvalInput; provenance[APP_PILOT_APPROVAL_FIELD] = "settings";
  }
  const betaInput = input[APP_PILOT_BETA_FIELD];
  let beta: AppPilotBetaConfig = Object.freeze({ sessionMinutes: 15, sessionActions: Math.min(40, config.maxActionsPerSession) });
  if (betaInput === undefined) provenance[APP_PILOT_BETA_FIELD] = "default";
  else {
    if (options.source !== undefined && options.source !== "global-settings") return { ok: false, error: GLOBAL_BETA_REQUIRED };
    if (mode === "off") return { ok: false, error: "AppPilot beta session window requires local or beta mode" };
    if (!betaInput || typeof betaInput !== "object" || Array.isArray(betaInput)) return { ok: false, error: "AppPilot beta must be an object" };
    const record = betaInput as Record<string, unknown>;
    if (Object.keys(record).length !== 2 || !["sessionMinutes", "sessionActions"].every((key) => Object.hasOwn(record, key))) return { ok: false, error: "AppPilot beta requires exactly sessionMinutes and sessionActions" };
    if (!Number.isSafeInteger(record.sessionMinutes) || (record.sessionMinutes as number) < 1 || (record.sessionMinutes as number) > 60) return { ok: false, error: "AppPilot beta.sessionMinutes must be an integer in 1..60" };
    if (!Number.isSafeInteger(record.sessionActions) || (record.sessionActions as number) < 1 || (record.sessionActions as number) > 200) return { ok: false, error: "AppPilot beta.sessionActions must be an integer in 1..200" };
    if ((record.sessionActions as number) > config.maxActionsPerSession) return { ok: false, error: "AppPilot beta.sessionActions may not exceed maxActionsPerSession" };
    beta = Object.freeze({ sessionMinutes: record.sessionMinutes as number, sessionActions: record.sessionActions as number });
    provenance[APP_PILOT_BETA_FIELD] = "settings";
  }
  config.mode = mode; config.approval = approval; config.beta = beta;
  return { ok: true, config: Object.freeze({ value: Object.freeze(config), provenance: Object.freeze(provenance) }) };
}
