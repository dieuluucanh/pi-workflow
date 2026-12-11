/**
 * Workflow Extension — `workflow.orchestrator` execution limits.
 *
 * The Orchestrator has bounded waits and a bounded work-round budget. They are
 * user-owned settings, not literals in the execution path, and they live beside
 * the other workflow policy blocks instead of inventing a new settings
 * location:
 *
 *   { "workflow": { "orchestrator": {
 *       "childTimeoutMs": 2700000,
 *       "gitTimeoutMs": 60000,
 *       "maxAttemptsPerRow": 5,
 *       "continueGraceMs": 900000,
 *       "maxInstructionChars": 8000
 *   } } }
 *
 * `maxInstructionChars` is an ADVISORY warning threshold only. It never
 * rejects, trims or clamps an instruction: the authoritative total kickoff
 * budget (12,000 characters) lives in the child-contract builder. A warning is
 * diagnostic text for the tool result, not a delivery gate.
 *
 * Precedence is the same as `workflow.handoff`/`workflow.reviewMode`: defaults
 * < global < project, merged field by field. Each value has a finite bound:
 * the timeout fields clamp to the shell guard's hard cap, while the new
 * attempt/grace/instruction fields use their own documented ceilings. A
 * non-numeric or non-positive value is ignored WITH a diagnostic instead of
 * being silently treated as the default. This module is the only reader of the
 * settings key (`readOrchestratorLimits`), so the execution path never parses
 * settings itself.
 *
 * Free of Pi/TUI imports (the defaults it re-exports are plain constants) so
 * coercion, merge, provenance, diagnostics and the disk round-trip can be
 * unit-tested against temporary directories.
 */

import * as fs from "node:fs";

import { reviewConfigPaths, WORKFLOW_SETTINGS_KEY } from "./review.ts";
import { DEFAULT_CHILD_TIMEOUT_MS } from "./orchestrator-child-controller.ts";
import { DEFAULT_GIT_TIMEOUT_MS } from "./git-bounded.ts";
import { HARD_MAX_SHELL_TIMEOUT_SECONDS } from "./shell-guard.ts";
import {
  DEFAULT_STALL_TIMEOUT_MS,
  MAX_STALL_TIMEOUT_MS,
  MIN_STALL_TIMEOUT_MS,
} from "./stall-watch.ts";

/** Nested key under `workflow` in settings.json. */
export const ORCHESTRATOR_SETTINGS_KEY = "orchestrator";

/** A JSON object parsed from an untrusted source. */
export type JsonObject = Record<string, unknown>;

/** Five total started work rounds per row, including the initial fresh one. */
export const DEFAULT_MAX_ATTEMPTS_PER_ROW = 5;
/** Retain a reported child this long before a continue must go fresh. */
export const DEFAULT_CONTINUE_GRACE_MS = 900_000;
/** Advisory-only instruction-length warning threshold (never a rejection cap). */
export const DEFAULT_MAX_INSTRUCTION_CHARS = 8_000;

/** Sensible finite ceilings; a larger value is clamped, never widened. */
export const MAX_ATTEMPTS_PER_ROW_CEILING = 100;
export const MAX_INSTRUCTION_CHARS_CEILING = 1_000_000;

export interface OrchestratorLimits {
  /**
   * Silence window for one Build turn. NOT a total-turn budget: a productive
   * child may run as long as it keeps emitting events. The effective window is
   * raised to the session's shell cap plus margin by the shared watch.
   */
  stallTimeoutMs: number;
  /**
   * Deprecated and inert: the old total-turn budget. Retained only so an
   * existing settings file round-trips without a diagnostic; no path enforces
   * it. Use `stallTimeoutMs`.
   */
  childTimeoutMs: number;
  /** Bound on one `git` invocation in the workspace resolver path. */
  gitTimeoutMs: number;
  /** Total started work rounds per row, including the initial fresh one. */
  maxAttemptsPerRow: number;
  /** Retention window for a reported child before a continue must go fresh. */
  continueGraceMs: number;
  /** Advisory instruction-length warning threshold; never a delivery limit. */
  maxInstructionChars: number;
}

export const ORCHESTRATOR_LIMIT_KEYS = [
  "stallTimeoutMs",
  "childTimeoutMs",
  "gitTimeoutMs",
  "maxAttemptsPerRow",
  "continueGraceMs",
  "maxInstructionChars",
] as const;
export type OrchestratorLimitKey = (typeof ORCHESTRATOR_LIMIT_KEYS)[number];

export const DEFAULT_ORCHESTRATOR_LIMITS: Readonly<OrchestratorLimits> = {
  stallTimeoutMs: DEFAULT_STALL_TIMEOUT_MS,
  childTimeoutMs: DEFAULT_CHILD_TIMEOUT_MS,
  gitTimeoutMs: DEFAULT_GIT_TIMEOUT_MS,
  maxAttemptsPerRow: DEFAULT_MAX_ATTEMPTS_PER_ROW,
  continueGraceMs: DEFAULT_CONTINUE_GRACE_MS,
  maxInstructionChars: DEFAULT_MAX_INSTRUCTION_CHARS,
};

interface LimitBound {
  /** Inclusive floor; every limit is a positive whole number. */
  min: number;
  /** Inclusive ceiling; a bigger value is clamped to it. */
  max: number;
  unit: "milliseconds" | "seconds" | "attempts" | "characters";
}

const LIMIT_BOUNDS: Readonly<Record<OrchestratorLimitKey, LimitBound>> = {
  stallTimeoutMs: {
    min: MIN_STALL_TIMEOUT_MS,
    max: MAX_STALL_TIMEOUT_MS,
    unit: "milliseconds",
  },
  childTimeoutMs: {
    min: 1,
    max: HARD_MAX_SHELL_TIMEOUT_SECONDS * 1_000,
    unit: "milliseconds",
  },
  gitTimeoutMs: {
    min: 1,
    max: HARD_MAX_SHELL_TIMEOUT_SECONDS * 1_000,
    unit: "milliseconds",
  },
  maxAttemptsPerRow: {
    min: 1,
    max: MAX_ATTEMPTS_PER_ROW_CEILING,
    unit: "attempts",
  },
  continueGraceMs: {
    min: 1,
    // The bounded 15-minute retention window is also the ceiling.
    max: DEFAULT_CONTINUE_GRACE_MS,
    unit: "milliseconds",
  },
  maxInstructionChars: {
    min: 1,
    max: MAX_INSTRUCTION_CHARS_CEILING,
    unit: "characters",
  },
};

/** Which settings scope supplied a field's effective value. */
export type OrchestratorLimitScopeSource = "default" | "global" | "project";

/** One ignored setting, so the caller can tell the user what was wrong. */
export interface OrchestratorLimitDiagnostic {
  scope: "global" | "project";
  key: OrchestratorLimitKey | "verificationTimeoutSeconds";
  value: unknown;
  message: string;
}

export interface ResolvedOrchestratorLimits {
  config: OrchestratorLimits;
  sources: {
    global: boolean;
    project: boolean;
    childTimeout: OrchestratorLimitScopeSource;
    gitTimeout: OrchestratorLimitScopeSource;
    maxAttempts: OrchestratorLimitScopeSource;
    continueGrace: OrchestratorLimitScopeSource;
    maxInstructionChars: OrchestratorLimitScopeSource;
  };
  diagnostics: OrchestratorLimitDiagnostic[];
}

interface LimitRead {
  value: number;
  invalid?: { value: unknown; reason: string };
}

function isJsonObject(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Read one limit. Missing keeps the base; a finite positive number is floored
 * and clamped to the hard cap; everything else keeps the base AND reports why.
 */
function readLimit(
  raw: unknown,
  key: OrchestratorLimitKey,
  base: number,
): LimitRead {
  if (raw === undefined) return { value: base };
  const bound = LIMIT_BOUNDS[key];
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return {
      value: base,
      invalid: {
        value: raw,
        reason: `must be a positive whole number of ${bound.unit}`,
      },
    };
  }
  const whole = Math.floor(raw);
  if (whole < bound.min) {
    return {
      value: base,
      invalid: {
        value: raw,
        reason: `must be greater than 0 ${bound.unit}`,
      },
    };
  }
  return { value: Math.min(whole, bound.max) };
}

/**
 * Coerce an untrusted `workflow.orchestrator` fragment onto a base config.
 * Missing/invalid fields keep `base`; high values are clamped, never widened
 * past the shell guard's hard cap. Never throws.
 */
export function coerceOrchestratorLimits(
  raw: unknown,
  base: OrchestratorLimits = DEFAULT_ORCHESTRATOR_LIMITS as OrchestratorLimits,
): OrchestratorLimits {
  if (!isJsonObject(raw)) return { ...base };
  const out: OrchestratorLimits = { ...base };
  for (const key of ORCHESTRATOR_LIMIT_KEYS) {
    out[key] = readLimit(raw[key], key, base[key]).value;
  }
  return out;
}

/** Diagnostic text for one invalid value, used by both read and tests. */
export function orchestratorLimitDiagnosticMessage(
  key: OrchestratorLimitKey,
  raw: unknown,
  reason: string,
): string {
  return `workflow.orchestrator.${key} ${reason}; ignoring ${JSON.stringify(raw)}`;
}

/**
 * Every ignored value in one raw fragment. A missing key or a valid number
 * yields no diagnostic; invalid values keep the fallback silently only in
 * `coerceOrchestratorLimits`, never without this report.
 */
export function orchestratorLimitDiagnostics(
  raw: unknown,
  scope: "global" | "project",
): OrchestratorLimitDiagnostic[] {
  if (!isJsonObject(raw)) return [];
  const out: OrchestratorLimitDiagnostic[] = [];
  for (const key of ORCHESTRATOR_LIMIT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const read = readLimit(
      raw[key],
      key,
      DEFAULT_ORCHESTRATOR_LIMITS[key],
    );
    if (!read.invalid) continue;
    out.push({
      scope,
      key,
      value: read.invalid.value,
      message: orchestratorLimitDiagnosticMessage(
        key,
        read.invalid.value,
        read.invalid.reason,
      ),
    });
  }
  return out;
}

/** Extract the `workflow.orchestrator` fragment from a raw settings object. */
export function extractOrchestratorRaw(settings: unknown): JsonObject | undefined {
  if (!isJsonObject(settings)) return undefined;
  const wf = settings[WORKFLOW_SETTINGS_KEY];
  if (!isJsonObject(wf)) return undefined;
  const raw = wf[ORCHESTRATOR_SETTINGS_KEY];
  return isJsonObject(raw) ? raw : undefined;
}

/**
 * Merge global then project fragments; project wins field by field, global
 * wins over defaults. Same precedence as `workflow.handoff`.
 */
export function mergeOrchestratorLimits(
  globalRaw: unknown,
  projectRaw: unknown,
): OrchestratorLimits {
  const fromGlobal = coerceOrchestratorLimits(globalRaw);
  return coerceOrchestratorLimits(projectRaw, fromGlobal);
}

function hasField(raw: JsonObject | undefined, key: OrchestratorLimitKey): boolean {
  return !!raw && Object.prototype.hasOwnProperty.call(raw, key);
}

/** Field provenance: project > global > default. */
export function orchestratorFieldSourceOf(
  globalRaw: JsonObject | undefined,
  projectRaw: JsonObject | undefined,
  key: OrchestratorLimitKey,
): OrchestratorLimitScopeSource {
  if (hasField(projectRaw, key)) return "project";
  if (hasField(globalRaw, key)) return "global";
  return "default";
}

function readJsonSafe(fp: string): JsonObject | undefined {
  try {
    if (!fs.existsSync(fp)) return undefined;
    const parsed: unknown = JSON.parse(fs.readFileSync(fp, "utf8"));
    return isJsonObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Settings file locations, shared with Review Mode and the other blocks. */
export function orchestratorConfigPaths(
  cwd: string,
  agentDir: string,
): { global: string; project: string } {
  return reviewConfigPaths(cwd, agentDir);
}

/**
 * Resolve the effective limits from disk. Never throws — a corrupt or missing
 * file falls back to defaults. The result names every ignored value.
 */
export function readOrchestratorLimits(
  cwd: string,
  agentDir: string,
): ResolvedOrchestratorLimits {
  const paths = orchestratorConfigPaths(cwd, agentDir);
  const globalRaw = extractOrchestratorRaw(readJsonSafe(paths.global));
  const projectRaw = extractOrchestratorRaw(readJsonSafe(paths.project));
  return {
    config: mergeOrchestratorLimits(globalRaw, projectRaw),
    sources: {
      global: globalRaw !== undefined,
      project: projectRaw !== undefined,
      childTimeout: orchestratorFieldSourceOf(globalRaw, projectRaw, "childTimeoutMs"),
      gitTimeout: orchestratorFieldSourceOf(globalRaw, projectRaw, "gitTimeoutMs"),
      maxAttempts: orchestratorFieldSourceOf(globalRaw, projectRaw, "maxAttemptsPerRow"),
      continueGrace: orchestratorFieldSourceOf(globalRaw, projectRaw, "continueGraceMs"),
      maxInstructionChars: orchestratorFieldSourceOf(
        globalRaw,
        projectRaw,
        "maxInstructionChars",
      ),
    },
    diagnostics: [
      ...orchestratorLimitDiagnostics(globalRaw, "global"),
      ...orchestratorLimitDiagnostics(projectRaw, "project"),
      ...deprecatedVerificationTimeoutDiagnostics(globalRaw, "global"),
      ...deprecatedVerificationTimeoutDiagnostics(projectRaw, "project"),
    ],
  };
}

/**
 * A removed setting must not be silently ignored. A user who still has
 * `workflow.orchestrator.verificationTimeoutSeconds` sees one diagnostic; the
 * value no longer bounds anything because verification is ordinary bash.
 */
export function deprecatedVerificationTimeoutDiagnostics(
  raw: unknown,
  scope: "global" | "project",
): OrchestratorLimitDiagnostic[] {
  if (!isJsonObject(raw) || !Object.prototype.hasOwnProperty.call(raw, "verificationTimeoutSeconds")) {
    return [];
  }
  return [
    {
      scope,
      key: "verificationTimeoutSeconds",
      value: raw.verificationTimeoutSeconds,
      message:
        "workflow.orchestrator.verificationTimeoutSeconds is no longer used; verification runs as ordinary bash and is bounded by the shell guard",
    },
  ];
}

/**
 * Advisory instruction-length warning. Returns `undefined` when the
 * instruction is at or below the threshold. The threshold NEVER refuses
 * delivery; row 4's assembled-kickoff builder owns the only size gate.
 */
export function orchestratorInstructionWarning(
  instruction: string,
  config: OrchestratorLimits = DEFAULT_ORCHESTRATOR_LIMITS,
): string | undefined {
  const length = instruction.length;
  const threshold = config.maxInstructionChars;
  if (!Number.isFinite(threshold) || length <= threshold) return undefined;
  return `Instruction length ${length} exceeds advisory threshold ${threshold}; delivery is decided by the full 12000-character kickoff budget.`;
}

/** One-line display, used by status output and diagnostics. */
export function describeOrchestratorLimits(config: OrchestratorLimits): string {
  return [
    `stall ${Math.round(config.stallTimeoutMs / 1_000)}s`,
    `git ${Math.round(config.gitTimeoutMs / 1_000)}s`,
    `attempts ${config.maxAttemptsPerRow}/row`,
    `continue grace ${Math.round(config.continueGraceMs / 1_000)}s`,
    `instruction warn ${config.maxInstructionChars}`,
  ].join(" · ");
}
