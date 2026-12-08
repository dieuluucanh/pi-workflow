/**
 * Workflow Extension — the single `workflow.worktree.enabled` reader.
 *
 * The opt-in gate is deliberately one boolean: v1 has no tunable caps or
 * directories. It uses the established settings contract (`WORKFLOW_SETTINGS_KEY`
 * plus `reviewConfigPaths`) so global and project files keep the same
 * precedence as the other workflow blocks: defaults < global < project.
 *
 * An invalid value is never silently treated as enabled. It falls back to
 * `false` and reports a diagnostic, so a typo cannot persist child sessions.
 */

import * as fs from "node:fs";

import { reviewConfigPaths, WORKFLOW_SETTINGS_KEY } from "./review.ts";

export const WORKTREE_SETTINGS_KEY = "worktree";

export type WorktreeConfigScope = "global" | "project";
export type WorktreeEnabledSource = WorktreeConfigScope | "default";

export interface ResolvedWorktreeConfig {
  enabled: boolean;
  sources: {
    /** The `workflow.worktree` object exists in the global settings file. */
    global: boolean;
    /** The `workflow.worktree` object exists in the project settings file. */
    project: boolean;
    /** Which scope supplied the effective `enabled` value. */
    enabled: WorktreeEnabledSource;
  };
  diagnostics: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readJsonSafe(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Extract the `workflow.worktree` fragment from a raw settings object. */
export function extractWorktreeRaw(
  settings: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(settings)) return undefined;
  const workflow = settings[WORKFLOW_SETTINGS_KEY];
  if (!isRecord(workflow)) return undefined;
  const raw = workflow[WORKTREE_SETTINGS_KEY];
  return isRecord(raw) ? raw : undefined;
}

function readEnabled(
  raw: Record<string, unknown> | undefined,
  scope: WorktreeConfigScope,
  diagnostics: string[],
): boolean | undefined {
  if (!raw || !Object.prototype.hasOwnProperty.call(raw, "enabled")) {
    return undefined;
  }
  const value = raw.enabled;
  if (typeof value === "boolean") return value;
  diagnostics.push(
    `workflow.worktree.enabled in ${scope} settings must be a boolean; treating it as false`,
  );
  return false;
}

/**
 * Resolve the effective opt-in flag from disk. Never throws: a missing or
 * corrupt file is the default (`false`), and every invalid `enabled` value is
 * named in `diagnostics`.
 */
export function readWorktreeEnabled(
  cwd: string,
  agentDir: string,
): ResolvedWorktreeConfig {
  const paths = reviewConfigPaths(cwd, agentDir);
  const globalRaw = extractWorktreeRaw(readJsonSafe(paths.global));
  const projectRaw = extractWorktreeRaw(readJsonSafe(paths.project));
  const diagnostics: string[] = [];

  const globalValue = readEnabled(globalRaw, "global", diagnostics);
  const projectValue = readEnabled(projectRaw, "project", diagnostics);

  let enabled = false;
  let enabledSource: WorktreeEnabledSource = "default";
  if (projectValue !== undefined) {
    enabled = projectValue;
    enabledSource = "project";
  } else if (globalValue !== undefined) {
    enabled = globalValue;
    enabledSource = "global";
  }

  return {
    enabled,
    sources: {
      global: globalRaw !== undefined,
      project: projectRaw !== undefined,
      enabled: enabledSource,
    },
    diagnostics,
  };
}
