/**
 * Workflow Extension — `workflow.shellGuard` configuration.
 *
 * Shell deadlines are user-owned: a model cannot disable them, widen them for
 * itself, or edit the settings file. They live next to the other workflow
 * policies and follow the same global/project rules:
 *
 *   { "workflow": { "shellGuard": { "defaultTimeoutSeconds": 120,
 *                                   "maxTimeoutSeconds": 900 } } }
 *
 * Global applies by default; a TRUSTED project may override fields. Lists do
 * not exist here. Invalid numbers never disable protection: they fall back to
 * the base value and the pair is repaired so `default <= max`.
 *
 * The module is free of Pi/TUI imports so the coercion, merge and read/write
 * paths can be unit-tested against temporary directories.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { reviewConfigPaths, WORKFLOW_SETTINGS_KEY } from "./review.ts";
import {
  HARD_MAX_SHELL_TIMEOUT_SECONDS,
  clampShellSeconds,
  normalizeShellLimits,
  type ShellLimits,
  type ShellHazardResolution,
  type ShellRestriction,
  type ShellRestrictionProvenance,
  DEFAULT_SHELL_LIMITS,
} from "./shell-guard.ts";
import {
  joinArgumentValue,
  suppressExactArgumentMatch,
  type ArgumentCompletion,
} from "./utils.ts";

/** Nested key under `workflow` in settings.json. */
export const SHELL_GUARD_SETTINGS_KEY = "shellGuard";

/** Env var used to carry a parent's limits into a spawned explorer child. */
export const SHELL_GUARD_LIMITS_ENV = "PI_SHELL_GUARD_LIMITS";
/** Set only for a child of a shell-quarantined execution (legacy). */
export const SHELL_GUARD_QUARANTINE_ENV = "PI_SHELL_GUARD_QUARANTINED";
/** Bounded structured restrictions inherited by spawned children. */
export const SHELL_GUARD_RESTRICTIONS_ENV = "PI_SHELL_GUARD_RESTRICTIONS";

export type JsonObject = Record<string, unknown>;

export type ShellGuardScopeSource = "default" | "global" | "project";

export interface ResolvedShellGuardConfig {
  config: ShellLimits;
  sources: {
    global: boolean;
    project: boolean;
    /** The project file defined shellGuard but was ignored (untrusted). */
    projectIgnored: boolean;
    defaultTimeout: ShellGuardScopeSource;
    maxTimeout: ShellGuardScopeSource;
  };
}

function readJsonSafe(fp: string): JsonObject | undefined {
  try {
    if (!fs.existsSync(fp)) return undefined;
    const parsed: unknown = JSON.parse(fs.readFileSync(fp, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    return parsed as JsonObject;
  } catch {
    return undefined;
  }
}

/** Strict read used by the writer: a corrupt file must not be clobbered. */
function readJsonStrict(fp: string): { ok: true; value: JsonObject | undefined } | { ok: false; error: string } {
  if (!fs.existsSync(fp)) return { ok: true, value: undefined };
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(fp, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `${fp} does not contain a JSON object` };
    }
    return { ok: true, value: parsed as JsonObject };
  } catch (e: unknown) {
    return {
      ok: false,
      error: `cannot parse ${fp}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/** Extract the `workflow.shellGuard` fragment from a raw settings object. */
export function extractShellGuardRaw(settings: unknown): JsonObject | undefined {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return undefined;
  }
  const wf = (settings as JsonObject)[WORKFLOW_SETTINGS_KEY];
  if (!wf || typeof wf !== "object" || Array.isArray(wf)) return undefined;
  const raw = (wf as JsonObject)[SHELL_GUARD_SETTINGS_KEY];
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as JsonObject;
  }
  return undefined;
}

/**
 * Coerce one fragment onto a base pair. Missing or non-finite fields keep the
 * base; the pair is repaired so `default <= max`. Never throws.
 */
export function coerceShellGuardConfig(
  raw: unknown,
  base: ShellLimits = DEFAULT_SHELL_LIMITS as ShellLimits,
): ShellLimits {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return normalizeShellLimits(base, base);
  }
  const r = raw as JsonObject;
  return normalizeShellLimits(
    {
      defaultTimeoutSeconds: clampShellSeconds(
        r.defaultTimeoutSeconds,
        base.defaultTimeoutSeconds,
      ),
      maxTimeoutSeconds: clampShellSeconds(
        r.maxTimeoutSeconds,
        base.maxTimeoutSeconds,
      ),
    },
    base,
  );
}

function hasKey(raw: JsonObject | undefined, key: keyof ShellLimits): boolean {
  return Boolean(raw) && Object.prototype.hasOwnProperty.call(raw, key);
}

/** Field provenance: project > global > default. */
export function shellGuardFieldSource(
  globalRaw: JsonObject | undefined,
  projectRaw: JsonObject | undefined,
  key: keyof ShellLimits,
): ShellGuardScopeSource {
  if (hasKey(projectRaw, key)) return "project";
  if (hasKey(globalRaw, key)) return "global";
  return "default";
}

/**
 * Merge global then project. A trusted project wins field by field; an
 * untrusted project is not read at all by `readShellGuardConfig`.
 */
export function mergeShellGuardConfig(
  globalRaw: unknown,
  projectRaw: unknown,
): ShellLimits {
  const fromGlobal = coerceShellGuardConfig(globalRaw);
  return coerceShellGuardConfig(projectRaw, fromGlobal);
}

export function shellGuardConfigPaths(
  cwd: string,
  agentDir: string,
): { global: string; project: string } {
  return reviewConfigPaths(cwd, agentDir);
}

/** Resolve the effective limits from disk. Never throws. */
export function readShellGuardConfig(
  cwd: string,
  agentDir: string,
  options: { trusted?: boolean } = {},
): ResolvedShellGuardConfig {
  const paths = shellGuardConfigPaths(cwd, agentDir);
  const globalRaw = extractShellGuardRaw(readJsonSafe(paths.global));
  const projectPresent = extractShellGuardRaw(readJsonSafe(paths.project));
  const trusted = options.trusted === true;
  const projectRaw = trusted ? projectPresent : undefined;
  return {
    config: mergeShellGuardConfig(globalRaw, projectRaw),
    sources: {
      global: globalRaw !== undefined,
      project: projectRaw !== undefined,
      projectIgnored: !trusted && projectPresent !== undefined,
      defaultTimeout: shellGuardFieldSource(globalRaw, projectRaw, "defaultTimeoutSeconds"),
      maxTimeout: shellGuardFieldSource(globalRaw, projectRaw, "maxTimeoutSeconds"),
    },
  };
}

/**
 * Read-modify-write only the patched fields. Preserves every other key.
 * Refuses a corrupt existing file instead of replacing the user's settings.
 */
export function writeShellGuardConfig(
  scope: "global" | "project",
  cwd: string,
  agentDir: string,
  patch: Partial<ShellLimits>,
): { path: string; ok: boolean; error?: string } {
  const paths = shellGuardConfigPaths(cwd, agentDir);
  const fp = scope === "project" ? paths.project : paths.global;
  const existing = readJsonStrict(fp);
  if (!existing.ok) return { path: fp, ok: false, error: existing.error };
  try {
    const root: JsonObject = existing.value ? { ...existing.value } : {};
    const wfExisting = root[WORKFLOW_SETTINGS_KEY];
    const wf: JsonObject =
      wfExisting && typeof wfExisting === "object" && !Array.isArray(wfExisting)
        ? { ...(wfExisting as JsonObject) }
        : {};
    const current = coerceShellGuardConfig(wf[SHELL_GUARD_SETTINGS_KEY]);
    const next: JsonObject = {
      ...(wf[SHELL_GUARD_SETTINGS_KEY] &&
      typeof wf[SHELL_GUARD_SETTINGS_KEY] === "object" &&
      !Array.isArray(wf[SHELL_GUARD_SETTINGS_KEY])
        ? (wf[SHELL_GUARD_SETTINGS_KEY] as JsonObject)
        : {}),
    };
    if (patch.defaultTimeoutSeconds !== undefined) {
      next.defaultTimeoutSeconds = clampShellSeconds(
        patch.defaultTimeoutSeconds,
        current.defaultTimeoutSeconds,
      );
    }
    if (patch.maxTimeoutSeconds !== undefined) {
      next.maxTimeoutSeconds = clampShellSeconds(
        patch.maxTimeoutSeconds,
        current.maxTimeoutSeconds,
      );
    }
    const normalized = coerceShellGuardConfig(next, current);
    next.defaultTimeoutSeconds = normalized.defaultTimeoutSeconds;
    next.maxTimeoutSeconds = normalized.maxTimeoutSeconds;
    wf[SHELL_GUARD_SETTINGS_KEY] = next;
    root[WORKFLOW_SETTINGS_KEY] = wf;
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, `${JSON.stringify(root, null, 2)}\n`, "utf8");
    return { path: fp, ok: true };
  } catch (e: unknown) {
    return {
      path: fp,
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// ── Inherited limits (spawned explorer children) ─────────────────────

export interface ParsedShellLimits {
  ok: boolean;
  limits?: ShellLimits;
  error?: string;
}

/** Serialize limits for a spawned child's environment. */
export function encodeShellLimitsEnv(limits: ShellLimits): string {
  const n = normalizeShellLimits(limits);
  return JSON.stringify({
    defaultTimeoutSeconds: n.defaultTimeoutSeconds,
    maxTimeoutSeconds: n.maxTimeoutSeconds,
  });
}

/**
 * Serialize active restrictions to a spawned child without raw commands or
 * secrets. Unknown/malformed child-envelope data is never treated as a
 * grant. Overflow is never silently dropped: when active records exceed the
 * bounded 32-entry envelope, a conservative overflow block is appended so
 * the child stays blocked on everything the truncation could have carried.
 */
export function encodeShellGuardRestrictions(
  restrictions: readonly ShellRestriction[],
): string {
  const limit = restrictions.length > 32 ? 31 : 32;
  const kept = restrictions.slice(0, limit).map((r) => ({
    provenance: r.provenance,
    reason: String(r.reason ?? "").slice(0, 300),
    scope: r.scope,
    ...(r.workspaceId ? { workspaceId: r.workspaceId.slice(0, 500) } : {}),
    ...(r.shellFamily ? { shellFamily: r.shellFamily.slice(0, 40) } : {}),
    ...(r.operationKey ? { operationKey: r.operationKey.slice(0, 300) } : {}),
    ...(r.commandHash ? { commandHash: r.commandHash.slice(0, 80) } : {}),
    ...(typeof r.at === "number" ? { at: r.at } : {}),
    ...(r.migratableReliability ? { migratableReliability: true } : {}),
  }));
  const dropped = restrictions.slice(limit);
  if (dropped.length > 0) {
    const hasOverflow = kept.some((r) => /capacity overflow/i.test(r.reason));
    if (!hasOverflow) {
      const ws = restrictions.find((r) => r.workspaceId)?.workspaceId;
      kept.push({
        provenance: "legacy-unknown",
        reason:
          "shell guard capacity overflow: more active restrictions exist than the child envelope can carry; a conservative block is inherited",
        scope: ws ? "workspace" : "capability",
        ...(ws ? { workspaceId: ws.slice(0, 500) } : {}),
        at: Date.now(),
      });
    }
  }
  return JSON.stringify(kept);
}

export function decodeShellGuardRestrictions(
  value: unknown,
): ShellRestriction[] {
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    const validProvenance = new Set<ShellRestrictionProvenance>([
      "authorization",
      "inherited-authorization",
      "executor-health",
      "unconfirmed-cleanup",
      "legacy-unknown",
    ]);
    const out: ShellRestriction[] = [];
    for (const item of parsed.slice(0, 32)) {
      if (!item || typeof item !== "object") continue;
      const raw = item as Record<string, unknown>;
      const provenance = raw.provenance as ShellRestrictionProvenance;
      if (!validProvenance.has(provenance)) continue;
      if (typeof raw.reason !== "string" || !raw.reason) continue;
      const scope =
        raw.scope === "operation" ||
        raw.scope === "capability" ||
        raw.scope === "workspace" ||
        raw.scope === "resource"
          ? raw.scope
          : "capability";
      out.push({
        id: `env-${provenance}-${out.length + 1}`,
        provenance,
        reason: raw.reason.slice(0, 300),
        scope,
        ...(typeof raw.workspaceId === "string"
          ? { workspaceId: raw.workspaceId.slice(0, 500) }
          : {}),
        ...(typeof raw.shellFamily === "string"
          ? { shellFamily: raw.shellFamily.slice(0, 40) }
          : {}),
        ...(typeof raw.operationKey === "string"
          ? { operationKey: raw.operationKey.slice(0, 300) }
          : {}),
        ...(typeof raw.commandHash === "string"
          ? { commandHash: raw.commandHash.slice(0, 80) }
          : {}),
        at: typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : Date.now(),
        ...(raw.migratableReliability === true ? { migratableReliability: true } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Parse an inherited snapshot. Malformed input is reported, not trusted. */
export function decodeShellLimitsEnv(value: unknown): ParsedShellLimits {
  if (typeof value !== "string" || !value.trim()) {
    return { ok: false, error: "no inherited shell limits" };
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "inherited shell limits are not an object" };
    }
    const r = parsed as JsonObject;
    const def = r.defaultTimeoutSeconds;
    const max = r.maxTimeoutSeconds;
    if (
      typeof def !== "number" ||
      typeof max !== "number" ||
      !Number.isFinite(def) ||
      !Number.isFinite(max) ||
      def < 1 ||
      max < 1
    ) {
      return { ok: false, error: "inherited shell limits are not finite positive numbers" };
    }
    return { ok: true, limits: normalizeShellLimits({ defaultTimeoutSeconds: def, maxTimeoutSeconds: max }) };
  } catch (e: unknown) {
    return {
      ok: false,
      error: `cannot parse inherited shell limits: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/**
 * A child may keep its local policy only where it is not wider than the
 * parent's. Inherited limits constrain both fields; a different child cwd
 * cannot silently weaken them.
 */
export function applyInheritedShellLimits(
  local: ShellLimits,
  inherited: ShellLimits | undefined,
): ShellLimits {
  const base = normalizeShellLimits(local);
  if (!inherited) return base;
  const parent = normalizeShellLimits(inherited);
  const max = Math.min(base.maxTimeoutSeconds, parent.maxTimeoutSeconds);
  const def = Math.min(base.defaultTimeoutSeconds, parent.defaultTimeoutSeconds, max);
  return { defaultTimeoutSeconds: def, maxTimeoutSeconds: max };
}

/** Resolve limits for the current process, honoring an inherited snapshot. */
export function effectiveShellLimits(
  cwd: string,
  agentDir: string,
  options: { trusted?: boolean; env?: NodeJS.ProcessEnv } = {},
): ResolvedShellGuardConfig & { inherited: boolean; inheritedError?: string } {
  const resolved = readShellGuardConfig(cwd, agentDir, {
    trusted: options.trusted,
  });
  const env = options.env ?? process.env;
  const decoded = decodeShellLimitsEnv(env[SHELL_GUARD_LIMITS_ENV]);
  if (!decoded.ok || !decoded.limits) {
    return {
      ...resolved,
      inherited: false,
      ...(env[SHELL_GUARD_LIMITS_ENV]
        ? { inheritedError: decoded.error ?? "invalid inherited shell limits" }
        : {}),
    };
  }
  return {
    ...resolved,
    config: applyInheritedShellLimits(resolved.config, decoded.limits),
    inherited: true,
  };
}

// ── `/shell-guard` parsing and completions ──────────────────────────

const RESERVED_SCOPES = new Set(["global", "project"]);

export type ParsedShellGuardCommand =
  | { action: "status" }
  | { action: "reset" }
  | { action: "reconcile"; id: string }
  | { action: "limits"; limits: ShellLimits; scope: "global" | "project" }
  | { action: "error"; error: string };

export const SHELL_GUARD_USAGE =
  "Usage: /shell-guard [status] · limits <default-seconds> <max-seconds> [global|project] · reset · reconcile <hazard-id>";

function parseSecondsToken(token: string, label: string): number | string {
  if (!/^\d+$/.test(token)) {
    return `${label} must be a whole number of seconds; received ${JSON.stringify(token)}`;
  }
  const n = Number(token);
  if (!Number.isFinite(n) || n < 1) {
    return `${label} must be at least 1 second`;
  }
  if (n > HARD_MAX_SHELL_TIMEOUT_SECONDS) {
    return `${label} cannot exceed the ${HARD_MAX_SHELL_TIMEOUT_SECONDS}s hard cap`;
  }
  return n;
}

/**
 * Parse `/shell-guard` arguments. Deliberately strict: no `0`, `off`,
 * `unlimited`, fractions, or extra tokens. Scope is a bare word, matching
 * `/handoff` and `/folder-policy`.
 */
export function parseShellGuardArgs(args: unknown): ParsedShellGuardCommand {
  const raw = String(args ?? "").trim();
  if (!raw) return { action: "status" };
  const tokens = raw.split(/\s+/).filter(Boolean);
  const sub = (tokens[0] ?? "").toLowerCase();

  if (sub === "status") {
    if (tokens.length > 1) {
      return { action: "error", error: `status takes no arguments. ${SHELL_GUARD_USAGE}` };
    }
    return { action: "status" };
  }
  if (sub === "reset") {
    if (tokens.length > 1) {
      return { action: "error", error: `reset takes no arguments. ${SHELL_GUARD_USAGE}` };
    }
    return { action: "reset" };
  }
  if (sub === "reconcile") {
    if (tokens.length !== 2 || !tokens[1]) {
      return {
        action: "error",
        error: `reconcile needs exactly one hazard id from /shell-guard status. ${SHELL_GUARD_USAGE}`,
      };
    }
    return { action: "reconcile", id: tokens[1]!.slice(0, 80) };
  }
  if (sub === "limits") {
    const scope = tokens.includes("project") ? "project" : "global";
    const positional = tokens.slice(1).filter((t) => !RESERVED_SCOPES.has(t));
    if (positional.length !== 2) {
      return {
        action: "error",
        error: `limits needs a default and a maximum in seconds. ${SHELL_GUARD_USAGE}`,
      };
    }
    const def = parseSecondsToken(positional[0]!, "default timeout");
    if (typeof def === "string") return { action: "error", error: def };
    const max = parseSecondsToken(positional[1]!, "maximum timeout");
    if (typeof max === "string") return { action: "error", error: max };
    if (def > max) {
      return {
        action: "error",
        error: `default timeout (${def}s) cannot be greater than the maximum (${max}s)`,
      };
    }
    return {
      action: "limits",
      limits: { defaultTimeoutSeconds: def, maxTimeoutSeconds: max },
      scope,
    };
  }
  return { action: "error", error: `unknown subcommand ${JSON.stringify(tokens[0])}. ${SHELL_GUARD_USAGE}` };
}

/** Argument completions for `/shell-guard` (full-argument contract). */
export function shellGuardArgumentCompletions(
  argumentPrefix: string,
): ArgumentCompletion[] | null {
  const raw = String(argumentPrefix ?? "");
  if (!/\s/.test(raw.trim()) && !/\s$/.test(raw)) {
    const partial = raw.trim().toLowerCase();
    const items: ArgumentCompletion[] = [
      { value: "status", label: "status", description: "show effective limits, hazards and next actions" },
      { value: "limits ", label: "limits", description: "set default and maximum seconds" },
      { value: "reset", label: "reset", description: "clear the request's failure budget" },
      { value: "reconcile ", label: "reconcile", description: "retire one hazard by id after independent operator verification" },
    ].filter((item) => item.label.startsWith(partial));
    return items.length > 0 ? items : null;
  }
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if ((tokens[0] ?? "").toLowerCase() !== "limits") return null;
  const endsWithWs = /\s$/.test(raw);
  // `limits <default> <max> [scope]`: the scope is token index 3. A trailing
  // space after the maximum means "complete the scope now".
  if (!endsWithWs && tokens.length !== 4) return null;
  if (endsWithWs && tokens.length !== 3) return null;
  const partial = endsWithWs ? "" : (tokens[3] ?? "");
  const scopes = ["global", "project"].filter((s) => s.startsWith(partial.toLowerCase()));
  if (scopes.length === 0) return null;
  if (suppressExactArgumentMatch(scopes, partial)) return null;
  return scopes.map((scope) => ({
    value: joinArgumentValue(raw, scope),
    label: scope,
    description: scope === "project" ? "write <cwd>/.pi/settings.json" : "write ~/.pi/agent/settings.json",
  }));
}

// ── Durable hazard-resolution records (recovery plan step 4) ──────────
//
// Resolutions must OUTLIVE the branch snapshot: rewinding a session to a
// point before a hazard was resolved must never resurrect it, and an
// out-of-band durable record (keyed by the exact workspace + hazard) is the
// only thing a rewind cannot roll back. The file is written atomically
// (tmp + rename) with a `.bak` of the previous good copy; a torn main file
// falls back to the backup instead of losing resolutions.

export const SHELL_HAZARD_RESOLUTIONS_FILE = "shell-hazard-resolutions.json";
const MAX_RESOLUTIONS_PER_WORKSPACE = 256;

export interface ShellHazardResolutionsFile {
  version: 1;
  workspaces: Record<string, ShellHazardResolution[]>;
  savedAt: number;
}

export function shellHazardResolutionsPath(agentDir: string): string {
  return path.join(agentDir, SHELL_HAZARD_RESOLUTIONS_FILE);
}

function validResolution(item: unknown): item is ShellHazardResolution {
  if (!item || typeof item !== "object") return false;
  const raw = item as Record<string, unknown>;
  if (typeof raw.hazardId !== "string" || !raw.hazardId) return false;
  if (typeof raw.provenance !== "string" || !raw.provenance) return false;
  if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) return false;
  return true;
}

function parseResolutionsFile(text: string): ShellHazardResolutionsFile | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const raw = parsed as Record<string, unknown>;
    if (raw.version !== 1) return undefined;
    const ws = raw.workspaces;
    if (!ws || typeof ws !== "object" || Array.isArray(ws)) return undefined;
    const workspaces: Record<string, ShellHazardResolution[]> = {};
    for (const [key, value] of Object.entries(ws as Record<string, unknown>)) {
      if (!key || !Array.isArray(value)) continue;
      workspaces[key] = value
        .filter(validResolution)
        .slice(0, MAX_RESOLUTIONS_PER_WORKSPACE)
        .map((item) => ({
          hazardId: String(item.hazardId).slice(0, 200),
          provenance: item.provenance as ShellHazardResolution["provenance"],
          ...(typeof item.workspaceId === "string"
            ? { workspaceId: String(item.workspaceId).slice(0, 500) }
            : {}),
          ...(typeof item.invocationId === "string"
            ? { invocationId: String(item.invocationId).slice(0, 200) }
            : {}),
          at: item.at,
          kind:
            item.kind === "supervisor-proof" ||
            item.kind === "operator-confirmation" ||
            item.kind === "legacy-resolve"
              ? item.kind
              : "legacy-resolve",
          evidenceDigest:
            typeof item.evidenceDigest === "string"
              ? String(item.evidenceDigest).slice(0, 80)
              : "",
          ...(typeof item.confirmedBy === "string"
            ? { confirmedBy: String(item.confirmedBy).slice(0, 120) }
            : {}),
        }));
    }
    return {
      version: 1,
      workspaces,
      savedAt: typeof raw.savedAt === "number" ? raw.savedAt : Date.now(),
    };
  } catch {
    return undefined;
  }
}

/**
 * Load durable resolutions. A torn/corrupt main file reconciles from the
 * `.bak` copy; if both are unreadable the store starts empty (resolutions
 * being unavailable never GRANTS anything — hazards stay enforced).
 */
export function loadShellHazardResolutions(
  agentDir: string,
): ShellHazardResolutionsFile {
  const fp = shellHazardResolutionsPath(agentDir);
  for (const candidate of [fp, `${fp}.bak`]) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const parsed = parseResolutionsFile(fs.readFileSync(candidate, "utf8"));
      if (parsed) return parsed;
    } catch {
      /* try next candidate */
    }
  }
  return { version: 1, workspaces: {}, savedAt: Date.now() };
}

/**
 * Merge-and-save resolutions for one workspace. Never removes previously
 * durable resolutions (they are additive and expire never); a failed write
 * is reported so the caller can keep blocking instead of assuming success.
 */
export function saveShellHazardResolutions(
  agentDir: string,
  workspaceId: string,
  resolutions: readonly ShellHazardResolution[],
): { ok: boolean; error?: string } {
  if (!workspaceId) return { ok: false, error: "missing workspace id" };
  const fp = shellHazardResolutionsPath(agentDir);
  try {
    fs.mkdirSync(agentDir, { recursive: true });
    const current = loadShellHazardResolutions(agentDir);
    const merged = [...(current.workspaces[workspaceId] ?? [])];
    for (const res of resolutions) {
      if (!res || typeof res.hazardId !== "string" || !res.hazardId) continue;
      if (merged.some((r) => r.hazardId === res.hazardId)) continue;
      merged.push(res);
    }
    current.workspaces[workspaceId] = merged.slice(-MAX_RESOLUTIONS_PER_WORKSPACE);
    const next: ShellHazardResolutionsFile = {
      version: 1,
      workspaces: current.workspaces,
      savedAt: Date.now(),
    };
    // Verify the payload round-trips BEFORE touching durable storage.
    const text = JSON.stringify(next);
    if (!parseResolutionsFile(text)) {
      return { ok: false, error: "serialized resolution store failed validation" };
    }
    const tmp = `${fp}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, text, "utf8");
    if (fs.existsSync(fp)) {
      try {
        fs.copyFileSync(fp, `${fp}.bak`);
      } catch {
        /* backup is best-effort; the tmp+rename still stands */
      }
      fs.renameSync(tmp, fp);
    } else {
      fs.renameSync(tmp, fp);
    }
    // Verify the write is readable and parseable at its final path.
    const verify = parseResolutionsFile(fs.readFileSync(fp, "utf8"));
    if (!verify) {
      return { ok: false, error: "post-write verification failed; hazard stays blocked" };
    }
    return { ok: true };
  } catch (e: unknown) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
