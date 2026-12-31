/**
 * Workflow Extension — Director settings.
 *
 * `workflow.director` with the usual precedence: defaults < global
 * `<agentDir>/settings.json` < project `<cwd>/.pi/settings.json`. Every value
 * has a bound; an invalid value falls back to the default with one diagnostic
 * and never throws (a broken setting must not block a session).
 *
 * The failure policy is fixed, not a setting: a reviewer failure/exhaustion
 * stops automatic repetition and the operator decides the next action; an
 * incomplete run is terminal. The review entitlement is `workflow.reviewMode`.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_STALL_TIMEOUT_MS,
  MAX_STALL_TIMEOUT_MS,
  MIN_STALL_TIMEOUT_MS,
} from "./stall-watch.ts";

export const DIRECTOR_SETTINGS_KEY = "director";

export type DirectorGate = "roadmap" | "milestone";

/**
 * Which Director coordination engine a FRESH run uses. It is pinned to the
 * run at authorization and never swapped mid-run. The default stays on the
 * hardened legacy lane until live parity is accepted.
 */
export type DirectorEngine = "legacy" | "supervisor";

export interface DirectorProductConfig {
  /** Opt-in product brief authoring and one-approval binding. */
  enabled: boolean;
}

export interface DirectorConfig {
  /** `roadmap` = one human approval up front; `milestone` = per Plan N. */
  gate: DirectorGate;
  /** Fresh-run engine. An absent/invalid setting never selects Supervisor. */
  engine: DirectorEngine;
  /** Product brief binding is opt-in and never changes an active engine. */
  product: DirectorProductConfig;
  maxMilestones: number;
  /**
   * Silence window for a Director child turn. This is NOT a total attempt
   * budget: a productive child may run as long as it keeps emitting events.
   * The effective window is raised to the session's shell cap plus margin.
   */
  stallTimeoutMs: number;
  /** SDK same-model retries for a Director child (0–2, default 1). */
  providerRetries: number;
}

export const DEFAULT_DIRECTOR_CONFIG: DirectorConfig = {
  gate: "roadmap",
  engine: "legacy",
  product: { enabled: false },
  maxMilestones: 12,
  stallTimeoutMs: DEFAULT_STALL_TIMEOUT_MS,
  providerRetries: 1,
};

export interface DirectorConfigPaths {
  global: string;
  project: string;
}

export function directorConfigPaths(
  cwd: string,
  agentDir: string,
): DirectorConfigPaths {
  return {
    global: path.join(agentDir, "settings.json"),
    project: path.join(cwd, CONFIG_DIR_NAME, "settings.json"),
  };
}

export type DirectorConfigSource = "global" | "project";

/**
 * How the engine selector was resolved. `unreadable` means a settings file
 * exists but could not be read/parsed; it is distinct from `absent`.
 */
export interface DirectorEngineSelector {
  state: "absent" | "valid" | "invalid" | "unreadable";
  /** The raw value when one was present (even invalid). */
  raw?: unknown;
  /** The effective fresh-run engine (never `supervisor` by accident). */
  effective: DirectorEngine;
}

export interface ResolvedDirectorConfig {
  config: DirectorConfig;
  sources: {
    global: boolean;
    project: boolean;
  };
  diagnostics: string[];
  /** Selector validity, separate from the effective value. */
  engineSelector: DirectorEngineSelector;
  /** Fresh product-run incompatibilities, empty for ordinary runs. */
  productPreflight: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readDirectorFragment(file: string):
  | { present: boolean; value?: Record<string, unknown> }
  | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) return undefined;
    const workflow = parsed.workflow;
    if (!isRecord(workflow)) return { present: false };
    const director = workflow[DIRECTOR_SETTINGS_KEY];
    if (!isRecord(director)) return { present: false };
    return { present: true, value: director };
  } catch {
    return undefined;
  }
}

function numberField(
  raw: Record<string, unknown>,
  key: keyof DirectorConfig,
  fallback: number,
  min: number,
  max: number,
  diagnostics: string[],
): number {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < min ||
    value > max
  ) {
    diagnostics.push(
      `${DIRECTOR_SETTINGS_KEY}.${String(key)} must be a number in ${min}..${max}; using ${fallback}.`,
    );
    return fallback;
  }
  return Math.floor(value);
}

export function readDirectorConfig(
  cwd: string,
  agentDir: string,
): ResolvedDirectorConfig {
  const paths = directorConfigPaths(cwd, agentDir);
  const global = readDirectorFragment(paths.global);
  const project = readDirectorFragment(paths.project);
  const merged: Record<string, unknown> = {
    ...(global?.value ?? {}),
    ...(project?.value ?? {}),
  };
  const diagnostics: string[] = [];
  // A file that exists but did not parse is unreadable, not absent. This is
  // reported so a bound Supervisor run can block instead of falling back.
  const settingsUnreadable =
    (global === undefined && fs.existsSync(paths.global)) ||
    (project === undefined && fs.existsSync(paths.project));
  let engine: DirectorEngine = DEFAULT_DIRECTOR_CONFIG.engine;
  let engineSelector: DirectorEngineSelector = settingsUnreadable
    ? { state: "unreadable", effective: engine }
    : { state: "absent", effective: engine };
  if (merged.engine !== undefined) {
    if (merged.engine === "legacy" || merged.engine === "supervisor") {
      engine = merged.engine;
      engineSelector = {
        state: "valid",
        raw: merged.engine,
        effective: engine,
      };
    } else {
      diagnostics.push(
        `${DIRECTOR_SETTINGS_KEY}.engine must be "legacy" or "supervisor"; using "legacy".`,
      );
      engineSelector = {
        state: "invalid",
        raw: merged.engine,
        effective: engine,
      };
    }
  } else if (settingsUnreadable) {
    diagnostics.push(
      `${DIRECTOR_SETTINGS_KEY} settings could not be read; using the legacy Director engine.`,
    );
  }
  let productEnabled = DEFAULT_DIRECTOR_CONFIG.product.enabled;
  if (merged.product !== undefined) {
    if (!isRecord(merged.product)) {
      diagnostics.push(
        `${DIRECTOR_SETTINGS_KEY}.product must be an object with a boolean enabled value; using { enabled: false }.`,
      );
    } else if (
      merged.product.enabled !== undefined &&
      typeof merged.product.enabled !== "boolean"
    ) {
      diagnostics.push(
        `${DIRECTOR_SETTINGS_KEY}.product.enabled must be a boolean; using false.`,
      );
    } else {
      productEnabled = merged.product.enabled === true;
    }
  }
  let gate: DirectorGate = DEFAULT_DIRECTOR_CONFIG.gate;
  if (merged.gate !== undefined) {
    if (merged.gate === "roadmap" || merged.gate === "milestone") {
      gate = merged.gate;
    } else {
      diagnostics.push(
        `${DIRECTOR_SETTINGS_KEY}.gate must be "roadmap" or "milestone"; using "roadmap".`,
      );
    }
  }
  const config: DirectorConfig = {
    gate,
    engine,
    product: { enabled: productEnabled },
    maxMilestones: numberField(
      merged,
      "maxMilestones",
      DEFAULT_DIRECTOR_CONFIG.maxMilestones,
      1,
      50,
      diagnostics,
    ),
    stallTimeoutMs: numberField(
      merged,
      "stallTimeoutMs",
      DEFAULT_DIRECTOR_CONFIG.stallTimeoutMs,
      MIN_STALL_TIMEOUT_MS,
      MAX_STALL_TIMEOUT_MS,
      diagnostics,
    ),
    providerRetries: numberField(
      merged,
      "providerRetries",
      DEFAULT_DIRECTOR_CONFIG.providerRetries,
      0,
      2,
      diagnostics,
    ),
  };
  const productPreflight = directorProductPreflight({ config, engineSelector });
  diagnostics.push(...productPreflight);
  return {
    config,
    sources: {
      global: global?.present === true,
      project: project?.present === true,
    },
    diagnostics,
    engineSelector,
    productPreflight,
  };
}

/**
 * Product runs are a fresh, explicitly authorized lane.  Keep this check
 * separate from engine selection so an active run can never be silently
 * retargeted when settings change.
 */
export function directorProductPreflight(
  resolved: Pick<ResolvedDirectorConfig, "config" | "engineSelector">,
): string[] {
  if (!resolved.config.product.enabled) return [];
  const problems: string[] = [];
  if (
    resolved.engineSelector.state !== "valid" ||
    resolved.config.engine !== "supervisor"
  ) {
    problems.push(
      `director.product requires a valid director.engine="supervisor" for fresh product runs; got ${resolved.config.engine} (${resolved.engineSelector.state}).`,
    );
  }
  if (resolved.config.gate !== "roadmap") {
    problems.push(
      `director.product requires director.gate="roadmap"; got "${resolved.config.gate}".`,
    );
  }
  return problems;
}
