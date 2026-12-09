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
 * Schema 2 adds the human-owned `launchCatalog`. A schema-1 file migrates with
 * an empty catalog; it can never carry one, and a catalog can only come from
 * the global settings file (never a project/model/tool/overlay write).
 */
export const APP_PILOT_CONFIG_VERSION = 2 as const;
export const APP_PILOT_CONFIG_LEGACY_VERSIONS = Object.freeze([1] as const);
export const APP_PILOT_DEFAULTS = Object.freeze({
  enabled: false,
  maxActionsPerSession: 1000,
  evidenceRetentionDays: 7,
  evidenceMaxMiB: 500,
  launchCatalog: EMPTY_APP_PILOT_LAUNCH_CATALOG,
});
export type AppPilotConfigSource = "settings" | "global" | "project" | "default";
export type AppPilotConfigValues = {
  enabled: boolean;
  maxActionsPerSession: number;
  evidenceRetentionDays: number;
  evidenceMaxMiB: number;
  /** Present whenever the owner config was resolved from settings; launch-only ports may omit it. */
  launchCatalog?: AppPilotLaunchCatalog;
};
export type EffectiveAppPilotConfig = Readonly<{ value: Readonly<AppPilotConfigValues>; provenance: Readonly<Record<keyof AppPilotConfigValues, AppPilotConfigSource>> }>;
export type AppPilotConfigResult = { ok: true; config: EffectiveAppPilotConfig } | { ok: false; error: string };
export type AppPilotSettingsPaths = Readonly<{ global: string; project: string }>;
export type ResolveAppPilotConfigOptions = Readonly<{ /** Only the global settings file may carry `launchCatalog`. */ source?: AppPilotLaunchCatalogSource }>;
export function appPilotSettingsPaths(cwd: string, agentDir: string): AppPilotSettingsPaths { return Object.freeze({ global: path.join(agentDir, "settings.json"), project: path.join(cwd, ".pi", "settings.json") }); }

const PROJECT_CATALOG_DENIED = `project settings may not contain workflow.appPilot.${APP_PILOT_LAUNCH_CATALOG_FIELD}; launch catalog edits are explicit global human/admin operations`;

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
  const merged: Record<string, unknown> = {};
  for (const section of [globalSection, projectSection]) {
    if (section === undefined) continue;
    for (const [key, value] of Object.entries(section as Record<string, unknown>)) {
      if (key === APP_PILOT_LAUNCH_CATALOG_FIELD) continue;
      merged[key] = value;
    }
  }
  // The catalog is read only from the protected global section, never from the merge.
  if (globalSection && Object.hasOwn(globalSection as object, APP_PILOT_LAUNCH_CATALOG_FIELD)) merged[APP_PILOT_LAUNCH_CATALOG_FIELD] = (globalSection as Record<string, unknown>)[APP_PILOT_LAUNCH_CATALOG_FIELD];
  const resolved = resolveAppPilotConfig(merged, { source: "global-settings" });
  if (!resolved.ok) return resolved;
  const provenance = { ...resolved.config.provenance };
  for (const key of Object.keys(provenance) as (keyof AppPilotConfigValues)[]) {
    if (provenance[key] !== "settings") continue;
    provenance[key] = key === APP_PILOT_LAUNCH_CATALOG_FIELD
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
  if (version !== undefined && !legacy && version !== APP_PILOT_CONFIG_VERSION) return { ok: false, error: "unsupported AppPilot config version" };
  if (legacy && Object.hasOwn(input, APP_PILOT_LAUNCH_CATALOG_FIELD)) return { ok: false, error: `AppPilot config version ${String(version)} cannot carry ${APP_PILOT_LAUNCH_CATALOG_FIELD}; it migrates with an empty catalog` };
  for (const key of Object.keys(input)) {
    if (!["version", "enabled", "maxActionsPerSession", "evidenceRetentionDays", "evidenceMaxMiB", APP_PILOT_LAUNCH_CATALOG_FIELD].includes(key)) return { ok: false, error: `unsupported AppPilot config field: ${key}` };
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
  return { ok: true, config: Object.freeze({ value: Object.freeze(config), provenance: Object.freeze(provenance) }) };
}
