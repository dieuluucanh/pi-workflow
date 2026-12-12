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

export interface DirectorConfig {
  /** `roadmap` = one human approval up front; `milestone` = per Plan N. */
  gate: DirectorGate;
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

export interface ResolvedDirectorConfig {
  config: DirectorConfig;
  sources: {
    global: boolean;
    project: boolean;
  };
  diagnostics: string[];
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
  return {
    config: {
      gate,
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
    },
    sources: {
      global: global?.present === true,
      project: project?.present === true,
    },
    diagnostics,
  };
}
