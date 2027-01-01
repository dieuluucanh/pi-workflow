/**
 * PLannotator package/settings discovery helpers.
 *
 * This module deliberately has no Pi runtime imports. Pi's package manager
 * reads global and project package declarations separately, while the merged
 * settings object can replace an array at project scope. Keep the two file
 * scopes visible to the caller instead of relying on that merged array alone.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export const PLNOTATOR_PACKAGE_NAME = "@plannotator/pi-extension";

export type PlannotatorDeclarationScope = "global" | "project" | "runtime";

export interface PlannotatorPackageDeclaration {
  source: string;
  scope: PlannotatorDeclarationScope;
  autoload?: boolean;
}

export interface PlannotatorDiscoveryOptions {
  /** Project declarations are ignored unless trust was explicitly granted. */
  projectTrusted?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Return the source string from either supported Pi package entry form. */
export function packageSourceOf(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry.trim() || undefined;
  const record = asRecord(entry);
  return typeof record?.source === "string" && record.source.trim()
    ? record.source.trim()
    : undefined;
}

/**
 * Match the exact npm package identity, including an optional version/range.
 * A bare package name or a local/git source is not guessed to be this npm
 * package; a loaded host can still be confirmed by the protocol handshake.
 */
export function isPlannotatorPackageSource(source: unknown): boolean {
  if (typeof source !== "string") return false;
  const value = source.trim();
  const prefix = `npm:${PLNOTATOR_PACKAGE_NAME}`;
  if (!value.startsWith(prefix)) return false;
  const suffix = value.slice(prefix.length);
  if (suffix === "") return true;
  return suffix.startsWith("@") && suffix.slice(1).trim().length > 0;
}

export function isPlannotatorPackageEntry(entry: unknown): boolean {
  return isPlannotatorPackageSource(packageSourceOf(entry));
}

/** Read a settings object without throwing on missing, corrupt, or invalid JSON. */
export function readSettingsObject(filePath: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(fs.readFileSync(filePath, "utf8")));
  } catch {
    return undefined;
  }
}

/** Extract PLannotator declarations from an already loaded settings object. */
export function plannotatorDeclarationsFromSettings(
  settings: unknown,
  scope: PlannotatorDeclarationScope = "runtime",
): PlannotatorPackageDeclaration[] {
  const packages = asRecord(settings)?.packages;
  if (!Array.isArray(packages)) return [];
  const declarations: PlannotatorPackageDeclaration[] = [];
  for (const entry of packages) {
    const source = packageSourceOf(entry);
    if (!source || !isPlannotatorPackageSource(source)) continue;
    const record = asRecord(entry);
    declarations.push({
      source,
      scope,
      ...(typeof record?.autoload === "boolean"
        ? { autoload: record.autoload }
        : {}),
    });
  }
  return declarations;
}

/**
 * Collect declarations from the same global/project files used by Pi's package
 * manager. Project declarations fail closed unless trust is explicitly true.
 */
export function collectPlannotatorPackageDeclarations(
  cwd: string,
  agentDir: string,
  options: PlannotatorDiscoveryOptions = {},
): PlannotatorPackageDeclaration[] {
  const declarations: PlannotatorPackageDeclaration[] = [];
  const globalSettings = readSettingsObject(path.join(agentDir, "settings.json"));
  declarations.push(...plannotatorDeclarationsFromSettings(globalSettings, "global"));
  if (options.projectTrusted === true) {
    const projectSettings = readSettingsObject(path.join(cwd, ".pi", "settings.json"));
    declarations.push(...plannotatorDeclarationsFromSettings(projectSettings, "project"));
  }
  return declarations;
}
