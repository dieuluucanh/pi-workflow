/**
 * Workflow Extension — Orchestrator attempt evidence (pure, host-observed).
 *
 * The child report may not be another self-report field. This module turns
 * facts the TRUSTED HOST observed into bounded evidence:
 *
 *   - an immutable attempt baseline captured after admission validation and
 *     before any child work (git HEAD + the pre-existing dirty path set and
 *     read-only content/state fingerprints), so the report can name paths that
 *     changed during THIS attempt instead of every pre-existing dirty file;
 *   - the commands the child actually executed, with the SDK's structured
 *     result status (never the model's prose or a convenient `isError:false`);
 *   - the checks that did not run, with the reason, split into Workflow policy
 *     refusals and everything else.
 *
 * Everything is injected through a narrow git port and plain event objects, so
 * the module is dependency-free and unit-tested without a child session. It
 * never runs the child's shell itself and never snapshots ignored/private
 * files: `git status --porcelain` does not list ignored paths unless asked, and
 * it is never asked. Baseline dirty paths are fingerprinted read-only with
 * `git hash-object --no-filters` (no `-w`, no filters, no content returned), and
 * a host path-policy guard prevents reading sensitive/excluded/out-of-root
 * paths; an unreadable path becomes an explicit coverage gap, never an
 * un-attributed silent success.
 *
 * Documented shapes used here (pi-coding-agent docs):
 *   `tool_execution_start` → { toolCallId, toolName, args }
 *   `tool_execution_end`   → { toolCallId, toolName, result, isError, durationMs }
 * `durationMs` is absent when the tool did not run, which is the documented
 * signal for a blocked/refused call. `result.structuredContent.exit_code` is
 * the built-in shell tool's structured exit status; `content[].text` is output,
 * never proof of exit 0.
 */

import { isPolicyRefusal } from "./orchestrator-report.ts";

/**
 * Presentation bounds. These are NOT capture limits: a report/detail page may
 * show 200 rows while the full host-observed baseline/delta is retained.
 */
export const MAX_BASELINE_PATHS = 200;
export const MAX_CHANGED_PATHS = 200;
/**
 * Capture bounds. The baseline/delta must be able to attribute an attempt in a
 * repository with a large pre-existing dirty tree; a report-sized window used
 * to truncate the capture itself. Exceeding a real capture bound still yields
 * explicit incomplete coverage, never `complete: true`.
 */
export const MAX_CAPTURE_PATHS = 10_000;
export const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;
/** Overall wall-clock budget for one baseline capture/delta collection. */
export const MAX_CAPTURE_MS = 120_000;
/** One `git hash-object --stdin-paths` call handles this many safe paths. */
export const FINGERPRINT_BATCH_SIZE = 200;
/**
 * Structured retention is bounded by the finite child tool-call budget, not a
 * presentation-sized window. A failed first check must survive 40+ later
 * successes; `retainObservedCommands` still reports exact omission counts if a
 * future host allows more calls than this.
 */
export const MAX_OBSERVED_COMMANDS = 400;
export const MAX_COMMAND_CHARS = 240;
export const MAX_COMMAND_DETAIL_CHARS = 240;
export const MAX_SKIPPED_CHECKS = 400;

export interface EvidenceGitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/** A bounded, synchronous git port (the host supplies its own runner). */
export type EvidenceGit = (
  args: readonly string[],
  stdin?: string,
) => EvidenceGitResult;

export interface AttemptBaselineEntry {
  path: string;
  /** Porcelain v1 two-column status code, e.g. " M" or "??". */
  code: string;
  /**
   * Comparable content/state fingerprint observed read-only at baseline time.
   * `sha:<blob>` is `git hash-object --no-filters` (never written);
   * `state:missing` is a path the status already reports as deleted. Omitted
   * for a legacy baseline or a path that could not be observed.
   */
  fingerprint?: string;
  /** Why a baseline fingerprint could not be established (coverage gap). */
  fingerprintError?: string;
}

/** Coverage of the baseline fingerprints (not the status path list itself). */
export interface BaselineFingerprintCoverage {
  total: number;
  hashed: number;
  missingState: number;
  unreadable: number;
  truncated: boolean;
}

/**
 * Pre-work snapshot. `git` is a real work tree, `plain` a declared non-git
 * root, `unavailable` a git root whose baseline could not be read. Only `git`
 * permits changed-file evidence; the other kinds keep acceptance unevaluated.
 */
export interface AttemptBaseline {
  kind: "git" | "plain" | "unavailable";
  root: string;
  capturedAt: number;
  head?: string;
  dirty: AttemptBaselineEntry[];
  dirtyTruncated: boolean;
  /** Absent on a legacy/plain/unavailable baseline: comparison is incomplete. */
  fingerprints?: BaselineFingerprintCoverage;
  reason?: string;
}

/** Explicit completeness of a baseline-to-final comparison. */
export interface BaselineCoverage {
  complete: boolean;
  reasons: string[];
  baselineDirty: number;
  fingerprinted: number;
  unreadable: number;
  unchangedDirty: number;
  sameStatusChanged: number;
  restoredOrRemoved: number;
  /** Final paths that could not be safely attributed (e.g. truncated baseline). */
  unattributed: number;
  truncated: boolean;
}

export interface BaselineDelta {
  available: boolean;
  reason?: string;
  changedPaths: string[];
  truncated: boolean;
  preExistingDirtyCount: number;
  baselineHead?: string;
  head?: string;
  /** Paths committed between the baseline HEAD and the current HEAD. */
  committedPaths: string[];
  /**
   * Whether the comparison established complete coverage. A `false` here MUST
   * block row evaluation even when a checklist looks satisfied.
   */
  coverage: BaselineCoverage;
}

export type ObservedCommandStatus =
  | "exit"
  | "error"
  | "cancelled"
  | "timed_out"
  | "not_run"
  | "unknown";

export interface PendingCommand {
  id: string;
  tool: string;
  command: string;
  commandTruncated: boolean;
  redacted: boolean;
  observedAt: number;
  /** Monotonic start order within the attempt (proof ordering). */
  seq?: number;
  /** The row root/cwd the invocation ran in, when the host recorded it. */
  workspace?: string;
}

export interface ObservedCommand extends PendingCommand {
  status: ObservedCommandStatus;
  exitCode?: number;
  durationMs?: number;
  detail?: string;
}

/** Why a host-observed check could not run, as trusted structured data. */
export type SkippedCheckSource =
  | "declared_contract"
  | "legacy_restriction"
  | "host_policy"
  | "shell_guard"
  | "capability"
  | "command_failure"
  | "unknown";

/** Shared reason codes for a host refusal (never parsed from model prose). */
export const HOST_REFUSAL_CODES = {
  rowContractForbiddenTool: "row_contract_forbidden_tool",
  rowContractNoShell: "row_contract_no_shell",
  rowContractNoShellExplore: "row_contract_no_shell_explore",
  rowContractOrchestration: "row_contract_orchestration",
  hostCommitPolicy: "host_commit_policy",
  hostFolderPolicy: "host_folder_policy",
  hostWritePolicy: "host_write_policy",
  hostReadPolicy: "host_read_policy",
  shellGuardLatched: "shell_guard_latched",
  capabilityMissing: "capability_missing",
  legacyUnknown: "legacy_unknown",
} as const;

export type HostRefusalCode =
  (typeof HOST_REFUSAL_CODES)[keyof typeof HOST_REFUSAL_CODES];

/** A checked-but-not-run step, with the observed reason. */
export interface SkippedCheck {
  check: string;
  reason: string;
  /** True only for a refusal produced by a Workflow policy gate. */
  policy: boolean;
  /** Trusted provenance. Absent on a pre-upgrade snapshot: legacy/unknown. */
  source?: SkippedCheckSource;
  /** Stable host reason code (see HOST_REFUSAL_CODES). */
  code?: string;
  /** Tool/action the host refused, when it was a specific call. */
  tool?: string;
  action?: string;
  /** The acceptance criterion item this refusal affects, when known. */
  criterionId?: string;
  /** The effective row-contract identity at refusal time. */
  contractKey?: string;
  /** Bounded, non-authoritative remediation hint for the parent. */
  remediation?: string;
}

/** A refusal the trusted host observed, in the same shape as a skipped check. */
export type HostRefusalFact = Partial<
  Pick<
    SkippedCheck,
    | "source"
    | "code"
    | "tool"
    | "action"
    | "criterionId"
    | "contractKey"
    | "remediation"
  >
> & {
  check: string;
  reason: string;
  /** Workflow policy gate? Defaults to true for a host refusal. */
  policy?: boolean;
};

interface ToolEvent {
  type?: unknown;
  toolCallId?: unknown;
  toolName?: unknown;
  args?: unknown;
  result?: unknown;
  isError?: unknown;
  durationMs?: unknown;
}

function clean(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

const COMMAND_TOOLS = new Set(["bash", "powershell"]);
const MUTATION_TOOLS = new Set(["write", "edit"]);

/** True for the shell tools whose executions are command evidence. */
export function isCommandTool(toolName: unknown): boolean {
  return typeof toolName === "string" && COMMAND_TOOLS.has(toolName);
}

/**
 * Redact obvious inline credentials from a captured command. The report never
 * copies tool output; this only keeps a secret out of the parent's context when
 * the child typed it on the command line. A change is labelled `redacted`.
 */
export function redactCommandText(text: string): { text: string; redacted: boolean } {
  let redacted = false;
  const out = text
    .replace(
      /\b((?:[A-Za-z0-9]+_)*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY)\s*=\s*)([^\s'"]+)/g,
      (_match, prefix: string) => {
        redacted = true;
        return `${prefix}[redacted]`;
      },
    )
    .replace(
      /(--?(?:token|password|passwd|secret|api-key|apikey|auth)(?:=\s*|\s+))([^\s'"]+)/gi,
      (_match, prefix: string) => {
        redacted = true;
        return `${prefix}[redacted]`;
      },
    )
    .replace(/\b(Bearer\s+)([A-Za-z0-9._~+/-]{8,})/g, (_match, prefix: string) => {
      redacted = true;
      return `${prefix}[redacted]`;
    });
  return { text: out, redacted };
}

/** Parse `git status --porcelain=v1 -z` with explicit rename-origin handling. */
export function parsePorcelainPaths(
  stdout: string,
  max = MAX_CAPTURE_PATHS,
): { entries: AttemptBaselineEntry[]; truncated: boolean } {
  const entries: AttemptBaselineEntry[] = [];
  let truncated = false;
  const tokens = String(stdout ?? "").split("\0");
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    // `XY PATH`; rename/copy entries also emit a bare origin path token, which
    // is the SAME path history and must not become a second changed file.
    const code = token.slice(0, 2);
    if (token.length < 4 || token[2] !== " ") continue;
    const path = token.slice(3).trim();
    if (!path) continue;
    const renameOrCopy = code[0] === "R" || code[0] === "C";
    if (entries.length >= max) {
      truncated = true;
      if (renameOrCopy) index += 1;
      continue;
    }
    entries.push({ path, code });
    if (renameOrCopy) index += 1;
  }
  return { entries, truncated };
}

function parseNameOnly(stdout: string): string[] {
  return String(stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * A discriminated result, not a boolean plus an optional error. `ok:false`
 * always carries the non-empty failure reason (the empty-output fallback is
 * assigned HERE), so callers can pass `status.error` as a complete reason
 * without a cast or a non-null assertion.
 */
type StatusReadResult =
  | {
      ok: true;
      entries: AttemptBaselineEntry[];
      truncated: boolean;
      truncationReason?: string;
    }
  | {
      ok: false;
      entries: AttemptBaselineEntry[];
      truncated: boolean;
      error: string;
    };

function readStatus(
  runGit: EvidenceGit,
  maxPaths = MAX_CAPTURE_PATHS,
): StatusReadResult {
  const status = runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!status.ok) {
    return {
      ok: false,
      entries: [],
      truncated: false,
      error: clean(status.stderr || status.stdout, 200) || "git status failed",
    };
  }
  const bytesExceeded = status.stdout.length > MAX_CAPTURE_BYTES;
  const parsed = parsePorcelainPaths(status.stdout, maxPaths);
  const truncated = parsed.truncated || bytesExceeded;
  const truncationReason = bytesExceeded
    ? `the git status output exceeded the ${MAX_CAPTURE_BYTES}-byte capture budget`
    : parsed.truncated
      ? `the git status path list exceeded the ${maxPaths}-path capture budget`
      : undefined;
  return {
    ok: true,
    entries: parsed.entries,
    truncated,
    ...(truncationReason ? { truncationReason } : {}),
  };
}

function readHead(runGit: EvidenceGit): string | undefined {
  const head = runGit(["rev-parse", "HEAD"]);
  if (!head.ok) return undefined;
  const sha = clean(head.stdout, 64);
  return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : undefined;
}

/**
 * A relative path from `git status` is only fingerprinted when it cannot escape
 * the row root. Absolute/drive paths and `..` segments are refused.
 */
function isSafeRepoPath(path: string): boolean {
  if (!path || path.startsWith("/") || path.startsWith("\\")) return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  return !path.split(/[\\/]/).some((segment) => segment === "..");
}

function emptyFingerprintCoverage(): BaselineFingerprintCoverage {
  return {
    total: 0,
    hashed: 0,
    missingState: 0,
    unreadable: 0,
    truncated: false,
  };
}

/**
 * Read-only, filter-free content observation for one baseline path.
 *
 * `git hash-object` without `-w` never writes an object; `--no-filters` keeps
 * clean/smudge filters (which could execute user code) out of the path. A path
 * already reported deleted has a comparable `state:missing` fingerprint
 * instead of a spurious read failure.
 */
function fingerprintEntry(
  entry: AttemptBaselineEntry,
  runGit: EvidenceGit,
  isPathAllowed?: (path: string) => boolean,
): AttemptBaselineEntry {
  const result: AttemptBaselineEntry = { ...entry };
  const blocked = blockedFingerprintReason(result, isPathAllowed);
  if (blocked) {
    result.fingerprintError = blocked;
    return result;
  }
  if (result.code.includes("D")) {
    result.fingerprint = "state:missing";
    return result;
  }
  const observed = hashOnePath(result.path, runGit);
  if (observed.fingerprint) result.fingerprint = observed.fingerprint;
  else result.fingerprintError = observed.error;
  return result;
}

/** Why a path must not be read/fingerprinted, or undefined when it is safe. */
function blockedFingerprintReason(
  entry: AttemptBaselineEntry,
  isPathAllowed?: (path: string) => boolean,
): string | undefined {
  if (!isSafeRepoPath(entry.path)) {
    return "the path is not safely inside the repository root";
  }
  if (!isPathAllowed) return undefined;
  try {
    return isPathAllowed(entry.path) === true
      ? undefined
      : "the path is excluded or sensitive under host policy";
  } catch {
    return "the host path policy could not be evaluated";
  }
}

function hashOnePath(
  path: string,
  runGit: EvidenceGit,
): { fingerprint?: string; error?: string } {
  const hash = runGit(["hash-object", "--no-filters", "--", path]);
  const sha = clean(hash.stdout, 80);
  if (hash.ok && /^[0-9a-f]{7,64}$/i.test(sha)) {
    return { fingerprint: `sha:${sha}` };
  }
  return {
    error: clean(hash.stderr || hash.stdout, 200) || "git hash-object failed",
  };
}

function fingerprintBaselineEntries(
  entries: readonly AttemptBaselineEntry[],
  runGit: EvidenceGit,
  isPathAllowed?: (path: string) => boolean,
  now: () => number = Date.now,
): { entries: AttemptBaselineEntry[]; coverage: BaselineFingerprintCoverage } {
  const coverage = emptyFingerprintCoverage();
  const startedAt = now();
  const out: AttemptBaselineEntry[] = entries.map((entry) => ({ ...entry }));
  const batchable: number[] = [];
  const singles: number[] = [];
  out.forEach((entry, index) => {
    coverage.total += 1;
    const blocked = blockedFingerprintReason(entry, isPathAllowed);
    if (blocked) {
      entry.fingerprintError = blocked;
      return;
    }
    if (entry.code.includes("D")) {
      entry.fingerprint = "state:missing";
      return;
    }
    // `--stdin-paths` is newline-delimited; an unusual filename containing a
    // newline is hashed one path at a time so it cannot shift the batch.
    if (/\r|\n/.test(entry.path)) singles.push(index);
    else batchable.push(index);
  });

  let budgetExceeded = false;
  for (let offset = 0; offset < batchable.length; offset += FINGERPRINT_BATCH_SIZE) {
    if (now() - startedAt > MAX_CAPTURE_MS) {
      budgetExceeded = true;
      break;
    }
    const slice = batchable.slice(offset, offset + FINGERPRINT_BATCH_SIZE);
    const paths = slice.map((index) => out[index]!.path);
    const result = runGit(
      ["hash-object", "--no-filters", "--stdin-paths"],
      `${paths.join("\n")}\n`,
    );
    const lines = result.ok ? result.stdout.trim().split(/\r?\n/) : [];
    if (result.ok && lines.length === paths.length) {
      slice.forEach((index, position) => {
        const sha = clean(lines[position], 80);
        if (/^[0-9a-f]{7,64}$/i.test(sha)) out[index]!.fingerprint = `sha:${sha}`;
        else out[index]!.fingerprintError = "git hash-object returned no object id";
      });
      continue;
    }
    // A batch failure is not allowed to hide a readable path: retry each path
    // in this slice individually and record the real per-path error.
    for (const index of slice) {
      const observed = hashOnePath(out[index]!.path, runGit);
      if (observed.fingerprint) out[index]!.fingerprint = observed.fingerprint;
      else out[index]!.fingerprintError = observed.error;
    }
  }
  for (const index of singles) {
    if (now() - startedAt > MAX_CAPTURE_MS) {
      budgetExceeded = true;
      break;
    }
    const observed = hashOnePath(out[index]!.path, runGit);
    if (observed.fingerprint) out[index]!.fingerprint = observed.fingerprint;
    else out[index]!.fingerprintError = observed.error;
  }
  if (budgetExceeded) {
    coverage.truncated = true;
    for (const entry of out) {
      if (!entry.fingerprint && !entry.fingerprintError) {
        entry.fingerprintError = `the fingerprint capture exceeded the ${MAX_CAPTURE_MS}ms budget`;
      }
    }
  }
  for (const entry of out) {
    if (entry.fingerprint?.startsWith("sha:")) coverage.hashed += 1;
    else if (entry.fingerprint === "state:missing") coverage.missingState += 1;
    else coverage.unreadable += 1;
  }
  return { entries: out, coverage };
}

function unavailableCoverage(
  baseline: AttemptBaseline,
  reason: string,
): BaselineCoverage {
  return {
    complete: false,
    reasons: [reason],
    baselineDirty: baseline.dirty.length,
    fingerprinted: baseline.fingerprints?.hashed ?? 0,
    unreadable: baseline.fingerprints?.unreadable ?? baseline.dirty.length,
    unchangedDirty: 0,
    sameStatusChanged: 0,
    restoredOrRemoved: 0,
    unattributed: 0,
    truncated: baseline.dirtyTruncated,
  };
}

/**
 * Capture the immutable attempt baseline.
 *
 * A declared plain root is never probed with git: it is reported as `plain`
 * and the report says changed-file evidence is unavailable. A git root whose
 * status cannot be read is `unavailable` with the refusal text — never an
 * empty "nothing changed" success.
 */
export function captureAttemptBaseline(input: {
  root: string;
  kind?: "git" | "plain";
  runGit: EvidenceGit;
  now?: number;
  maxPaths?: number;
  /** Host path-policy guard: false means the path must not be read. */
  isPathAllowed?: (path: string) => boolean;
}): AttemptBaseline {
  const root = String(input.root ?? "").trim();
  const capturedAt = input.now ?? Date.now();
  if (!root) {
    return {
      kind: "unavailable",
      root,
      capturedAt,
      dirty: [],
      dirtyTruncated: false,
      reason: "the row root is unknown",
    };
  }
  if (input.kind === "plain") {
    return {
      kind: "plain",
      root,
      capturedAt,
      dirty: [],
      dirtyTruncated: false,
      reason: "the row root is a plain (non-git) workspace",
    };
  }
  const maxPaths = input.maxPaths ?? MAX_CAPTURE_PATHS;
  const status = readStatus(input.runGit, maxPaths);
  if (!status.ok) {
    return {
      kind: "unavailable",
      root,
      capturedAt,
      dirty: [],
      dirtyTruncated: false,
      reason: status.error,
    };
  }
  const entries = status.entries.slice(0, maxPaths);
  const fingerprinted = fingerprintBaselineEntries(
    entries,
    input.runGit,
    input.isPathAllowed,
    () => input.now ?? Date.now(),
  );
  const dirtyTruncated =
    status.truncated ||
    entries.length < status.entries.length ||
    fingerprinted.coverage.truncated;
  fingerprinted.coverage.truncated = dirtyTruncated;
  const head = readHead(input.runGit);
  return {
    kind: "git",
    root,
    capturedAt,
    ...(head ? { head } : {}),
    dirty: fingerprinted.entries,
    dirtyTruncated,
    fingerprints: fingerprinted.coverage,
    ...(head ? {} : { reason: "git HEAD could not be read" }),
  };
}

/**
 * Compare the live work tree with the attempt baseline.
 *
 * The comparison is over the UNION of baseline and final dirty paths, not the
 * final XY status alone: a path whose code is unchanged is compared by its
 * read-only content fingerprint, a baseline-dirty path that disappears is
 * changed (restored to clean or removed), and a final path absent from the
 * baseline is this attempt's work. Untouched pre-existing dirty paths stay
 * `preExistingDirtyCount`, never attributed to the attempt.
 *
 * When any observation is incomplete (status/HEAD/diff failure, truncated
 * path list, no baseline fingerprint, a path the host forbids reading) the
 * returned `coverage.complete` is false and its reasons are retained so the
 * report can refuse to call the delta complete.
 */
export function collectBaselineDelta(input: {
  baseline: AttemptBaseline;
  runGit: EvidenceGit;
  maxPaths?: number;
  isPathAllowed?: (path: string) => boolean;
}): BaselineDelta {
  const baseline = input.baseline;
  if (baseline.kind !== "git") {
    const reason =
      baseline.reason ??
      (baseline.kind === "plain"
        ? "the row root is a plain (non-git) workspace"
        : "the attempt baseline is unavailable");
    return {
      available: false,
      reason,
      changedPaths: [],
      truncated: false,
      preExistingDirtyCount: baseline.dirty.length,
      ...(baseline.head ? { baselineHead: baseline.head } : {}),
      committedPaths: [],
      coverage: unavailableCoverage(baseline, reason),
    };
  }
  const maxPaths = input.maxPaths ?? MAX_CAPTURE_PATHS;
  const status = readStatus(input.runGit, maxPaths);
  if (!status.ok) {
    return {
      available: false,
      reason: status.error,
      changedPaths: [],
      truncated: false,
      preExistingDirtyCount: baseline.dirty.length,
      ...(baseline.head ? { baselineHead: baseline.head } : {}),
      committedPaths: [],
      coverage: unavailableCoverage(baseline, status.error),
    };
  }

  const before = new Map(baseline.dirty.map((entry) => [entry.path, entry]));
  const finalByPath = new Map(
    status.entries.map((entry) => [entry.path, entry]),
  );
  const changed: string[] = [];
  const coverage: BaselineCoverage = {
    complete: false,
    reasons: [],
    baselineDirty: baseline.dirty.length,
    fingerprinted: baseline.fingerprints?.hashed ?? 0,
    unreadable: baseline.fingerprints?.unreadable ?? 0,
    unchangedDirty: 0,
    sameStatusChanged: 0,
    restoredOrRemoved: 0,
    unattributed: 0,
    truncated: status.truncated || baseline.dirtyTruncated,
  };
  let suppressedReasons = 0;
  const addReason = (text: string): void => {
    if (coverage.reasons.length < 8) coverage.reasons.push(text);
    else suppressedReasons += 1;
  };
  const addChanged = (path: string): void => {
    if (changed.includes(path)) return;
    if (changed.length >= maxPaths) {
      coverage.truncated = true;
      addReason(`the changed-path list was truncated at ${maxPaths} paths`);
      return;
    }
    changed.push(path);
  };

  if (!baseline.fingerprints) {
    addReason(
      "the attempt baseline has no comparable fingerprints (legacy or unreadable baseline)",
    );
  } else {
    if (baseline.fingerprints.truncated) {
      addReason("the attempt baseline path list was truncated");
    }
    if (baseline.fingerprints.unreadable > 0) {
      addReason(
        `${baseline.fingerprints.unreadable} baseline path(s) could not be fingerprinted read-only`,
      );
    }
  }
  if (status.truncated) {
    addReason(
      status.truncationReason ?? "the final git status path list was truncated",
    );
  }
  if (!baseline.head) {
    addReason("the attempt baseline did not record a HEAD revision");
  }

  for (const entry of baseline.dirty) {
    const final = finalByPath.get(entry.path);
    if (!final) {
      addChanged(entry.path);
      coverage.restoredOrRemoved += 1;
      continue;
    }
    if (final.code !== entry.code) {
      addChanged(entry.path);
      coverage.sameStatusChanged += 1;
      continue;
    }
    if (!entry.fingerprint) {
      coverage.unreadable += 1;
      addReason(
        `the baseline fingerprint for ${clean(entry.path, 160)} is unavailable`,
      );
      continue;
    }
    const observed = fingerprintEntry(
      { ...entry, code: final.code, fingerprint: undefined, fingerprintError: undefined },
      input.runGit,
      input.isPathAllowed,
    );
    if (observed.fingerprintError || !observed.fingerprint) {
      coverage.unreadable += 1;
      addReason(
        `the final fingerprint for ${clean(entry.path, 160)} is unavailable${observed.fingerprintError ? ` (${clean(observed.fingerprintError, 120)})` : ""}`,
      );
      continue;
    }
    if (observed.fingerprint === entry.fingerprint) {
      coverage.unchangedDirty += 1;
      continue;
    }
    addChanged(entry.path);
    coverage.sameStatusChanged += 1;
  }

  for (const entry of status.entries) {
    if (before.has(entry.path)) continue;
    if (baseline.dirtyTruncated) {
      // A truncated baseline cannot tell a genuinely new path from a
      // pre-existing dirty path that was never listed. Do not claim it.
      coverage.unattributed += 1;
      addReason(
        "the final path list contains paths the truncated baseline could not classify",
      );
      continue;
    }
    addChanged(entry.path);
  }

  const head = readHead(input.runGit);
  const committedPaths: string[] = [];
  if (baseline.head && !head) {
    addReason("the final HEAD revision could not be read");
  } else if (baseline.head && head && head !== baseline.head) {
    const diff = input.runGit([
      "diff",
      "--name-only",
      "--no-renames",
      baseline.head,
      head,
    ]);
    if (!diff.ok) {
      addReason(
        `the committed-path diff failed: ${clean(diff.stderr || diff.stdout, 160) || "unknown error"}`,
      );
    } else {
      for (const path of parseNameOnly(diff.stdout)) {
        if (committedPaths.length >= maxPaths) {
          coverage.truncated = true;
          addReason(`the committed-path list was truncated at ${maxPaths} paths`);
          continue;
        }
        if (!committedPaths.includes(path)) committedPaths.push(path);
      }
    }
  }
  for (const path of committedPaths) addChanged(path);

  if (suppressedReasons > 0) {
    coverage.reasons.push(`… ${suppressedReasons} more coverage gap(s)`);
  }
  coverage.complete = coverage.reasons.length === 0 && !coverage.truncated;
  return {
    available: true,
    changedPaths: changed,
    truncated: coverage.truncated,
    preExistingDirtyCount: coverage.unchangedDirty,
    ...(baseline.head ? { baselineHead: baseline.head } : {}),
    ...(head ? { head } : {}),
    committedPaths,
    coverage,
  };
}

function commandArgs(event: ToolEvent): Record<string, unknown> {
  return asRecord(event.args);
}

/** The command text a shell tool call will execute, bounded and redacted. */
export function commandFromStart(
  event: unknown,
  now: number = Date.now(),
  max = MAX_COMMAND_CHARS,
): PendingCommand | undefined {
  const record = asRecord(event) as ToolEvent;
  if (record.type !== undefined && record.type !== "tool_execution_start") return undefined;
  const tool = typeof record.toolName === "string" ? record.toolName : "";
  if (!isCommandTool(tool)) return undefined;
  const raw = commandArgs(record).command;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const normalized = raw.replace(/\s+/g, " ").trim();
  const redacted = redactCommandText(normalized);
  const clipped = redacted.text.slice(0, max);
  const id =
    typeof record.toolCallId === "string" && record.toolCallId.trim()
      ? record.toolCallId.trim()
      : "";
  return {
    // A call without a toolCallId still has a real identity; the caller adds
    // its own stable fallback when it stores the pending observation.
    id,
    tool,
    command: clipped,
    commandTruncated: clipped.length < redacted.text.length,
    redacted: redacted.redacted,
    observedAt: now,
  };
}

function readExitCode(result: unknown): number | undefined {
  const record = asRecord(result);
  const structured = asRecord(record.structuredContent);
  const details = asRecord(record.details);
  for (const candidate of [
    structured.exit_code,
    structured.exitCode,
    details.exitCode,
    record.exitCode,
  ]) {
    // Validate instead of coercing: a fractional/out-of-range/NaN status is
    // malformed evidence, not a convenient success (0.5 must not become 0).
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate >= 0 &&
      candidate <= 255
    ) {
      return candidate;
    }
  }
  return undefined;
}

function readFlag(result: unknown, names: readonly string[]): boolean {
  const record = asRecord(result);
  const structured = asRecord(record.structuredContent);
  const details = asRecord(record.details);
  for (const source of [record, structured, details]) {
    for (const name of names) {
      if (source[name] === true) return true;
    }
  }
  return false;
}

function resultText(result: unknown): string {
  const record = asRecord(result);
  if (Array.isArray(record.content)) {
    const text = record.content
      .map((block) => {
        const entry = asRecord(block);
        return entry.type === "text" && typeof entry.text === "string"
          ? entry.text
          : "";
      })
      .join(" ")
      .trim();
    if (text) return text;
  }
  if (typeof record.output === "string" && record.output.trim()) {
    return record.output.trim();
  }
  return "";
}

/**
 * Finalise one started command with the SDK's structured result.
 *
 * `durationMs === undefined` means the tool did not run (blocked/refused), the
 * documented signal. Missing structured status is `unknown`, never exit 0.
 */
export function commandFromEnd(
  pending: PendingCommand,
  event: unknown,
  _now: number = Date.now(),
): ObservedCommand {
  const record = asRecord(event) as ToolEvent;
  const result = record.result;
  const durationMs =
    typeof record.durationMs === "number" && Number.isFinite(record.durationMs)
      ? Math.max(0, Math.trunc(record.durationMs))
      : undefined;
  const cancelled = readFlag(result, ["cancelled"]);
  const timedOut = readFlag(result, ["timedOut", "timed_out"]);
  const exitCode = readExitCode(result);
  const text = resultText(result);
  const isError = record.isError === true;
  const base: ObservedCommand = {
    ...pending,
    status: "unknown",
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
  if (durationMs === undefined) {
    // Documented: the tool never executed. The refusal text is the reason.
    return {
      ...base,
      status: "not_run",
      ...(text ? { detail: clean(text, MAX_COMMAND_DETAIL_CHARS) } : {}),
    };
  }
  if (cancelled) {
    return {
      ...base,
      status: "cancelled",
      ...(text ? { detail: clean(text, MAX_COMMAND_DETAIL_CHARS) } : {}),
    };
  }
  if (timedOut) {
    return {
      ...base,
      status: "timed_out",
      ...(text ? { detail: clean(text, MAX_COMMAND_DETAIL_CHARS) } : {}),
    };
  }
  // The shell reports abort/timeout by throwing; Pi keeps the generated status
  // text in the error result. That text is produced by the host tool, not the
  // model, but it is still not a structured exit code.
  if (/Command timed out\b/i.test(text)) {
    return { ...base, status: "timed_out", detail: clean(text, MAX_COMMAND_DETAIL_CHARS) };
  }
  if (/\bCommand aborted\b/i.test(text)) {
    return { ...base, status: "cancelled", detail: clean(text, MAX_COMMAND_DETAIL_CHARS) };
  }
  // An explicit tool failure is non-passing even when the structured exit
  // field is a zero (or a malformed field the validator rejected). Only a
  // genuinely successful tool result may carry exit 0.
  if (isError && (exitCode === undefined || exitCode === 0)) {
    return {
      ...base,
      status: "error",
      ...(text ? { detail: clean(text, MAX_COMMAND_DETAIL_CHARS) } : {}),
    };
  }
  if (exitCode !== undefined) {
    return {
      ...base,
      status: "exit",
      ...(exitCode === 0
        ? {}
        : { detail: clean(text, MAX_COMMAND_DETAIL_CHARS) || `exit ${exitCode}` }),
    };
  }
  return {
    ...base,
    status: isError ? "error" : "unknown",
    ...(text ? { detail: clean(text, MAX_COMMAND_DETAIL_CHARS) } : {}),
  };
}

/** A started command whose end was never observed (abort/release mid-call). */
export function unfinishedCommand(
  pending: PendingCommand,
  now: number = Date.now(),
  status: ObservedCommandStatus = "unknown",
): ObservedCommand {
  return { ...pending, status, observedAt: pending.observedAt || now };
}

/** Exact retention accounting for a bounded structured collection. */
export interface EvidenceRetention {
  observed: number;
  retained: number;
  omitted: number;
  truncated: boolean;
}

export interface RetainedCommands extends EvidenceRetention {
  commands: ObservedCommand[];
}

export interface RetainedSkippedChecks extends EvidenceRetention {
  checks: SkippedCheck[];
}

function retentionOf(
  observed: number,
  retained: number,
): EvidenceRetention {
  const omitted = Math.max(0, observed - retained);
  return {
    observed,
    retained,
    omitted,
    truncated: omitted > 0,
  };
}

function commandPassedStrictly(command: ObservedCommand): boolean {
  return command.status === "exit" && command.exitCode === 0;
}

/**
 * Dedupe by real call identity, keep execution order and retain the complete
 * finite-budget record. If a caller supplies a smaller bound, non-passing
 * results are preserved first so a failure can never be silently evicted by
 * later successes; the exact omission count is returned alongside the list.
 */
export function retainObservedCommands(
  commands: readonly ObservedCommand[],
  max = MAX_OBSERVED_COMMANDS,
): RetainedCommands {
  const seen = new Set<string>();
  const out: ObservedCommand[] = [];
  for (const command of commands) {
    if (!command || typeof command.command !== "string") continue;
    const key = command.id.includes(":")
      ? command.id
      : `${command.id}:${command.tool}:${command.command}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(command);
  }
  const limit = Math.max(1, Math.trunc(max));
  let retained = out;
  if (out.length > limit) {
    const keep = new Set<number>();
    for (let index = 0; index < out.length && keep.size < limit; index += 1) {
      if (!commandPassedStrictly(out[index]!)) keep.add(index);
    }
    for (
      let index = out.length - 1;
      index >= 0 && keep.size < limit;
      index -= 1
    ) {
      keep.add(index);
    }
    retained = out.filter((_command, index) => keep.has(index));
  }
  return {
    ...retentionOf(out.length, retained.length),
    commands: retained,
  };
}

/** Backwards-compatible list view; retention counts come from the function above. */
export function normalizeObservedCommands(
  commands: readonly ObservedCommand[],
  max = MAX_OBSERVED_COMMANDS,
): ObservedCommand[] {
  return retainObservedCommands(commands, max).commands;
}

/** A successful mutation, used for plain-root evidence and mutation counts. */
export interface ObservedMutation {
  path: string;
  tool: string;
  observedAt: number;
}

/** A successful `write`/`edit` execution, with the path the call targeted. */
export function mutationFromEnd(
  event: unknown,
  now: number = Date.now(),
): ObservedMutation | undefined {
  const record = asRecord(event) as ToolEvent;
  const tool = typeof record.toolName === "string" ? record.toolName : "";
  if (!MUTATION_TOOLS.has(tool)) return undefined;
  // A blocked call does not run: absent durationMs is the documented signal.
  if (typeof record.durationMs !== "number") return undefined;
  if (record.isError === true) return undefined;
  const args = commandArgs(record);
  const raw = args.path ?? args.file ?? args.filePath ?? args.file_path;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  return { path: clean(raw, 240), tool, observedAt: now };
}

/**
 * Derived skipped checks. Only `not_run` commands are skipped; a nonzero exit
 * ran and failed, which is different evidence. Policy refusals are labelled so
 * the parent can tell an external gate from in-scope unfinished work.
 *
 * `hostFacts` are trusted refusals the host observed directly (a blocked tool
 * call, an absent tool, a shell-guard latch). They come first because they can
 * explain work that never produced a command event.
 */
export function retainSkippedChecks(
  commands: readonly ObservedCommand[],
  max = MAX_SKIPPED_CHECKS,
  hostFacts: readonly HostRefusalFact[] = [],
): RetainedSkippedChecks {
  const all: SkippedCheck[] = [];
  for (const fact of hostFacts) {
    const check = clean(fact.check, 240);
    const reason = clean(fact.reason, 400);
    if (!check || !reason) continue;
    all.push({
      check,
      reason,
      policy: fact.policy !== false,
      ...(fact.source ? { source: fact.source } : {}),
      ...(fact.code ? { code: clean(fact.code, 80) } : {}),
      ...(fact.tool ? { tool: clean(fact.tool, 80) } : {}),
      ...(fact.action ? { action: clean(fact.action, 80) } : {}),
      ...(fact.criterionId ? { criterionId: clean(fact.criterionId, 80) } : {}),
      ...(fact.contractKey ? { contractKey: clean(fact.contractKey, 400) } : {}),
      ...(fact.remediation
        ? { remediation: clean(fact.remediation, 240) }
        : {}),
    });
  }
  for (const command of commands) {
    if (command.status !== "not_run") continue;
    const reason = command.detail || "the tool call was refused before execution";
    all.push({
      check: `${command.tool} \`${command.command}\``,
      reason,
      policy: isPolicyRefusal(reason),
      source: "host_policy",
      code: HOST_REFUSAL_CODES.legacyUnknown,
      tool: command.tool,
    });
  }
  const limit = Math.max(1, Math.trunc(max));
  const checks = all.slice(0, limit);
  return {
    ...retentionOf(all.length, checks.length),
    checks,
  };
}

/** List view; retention counts come from `retainSkippedChecks`. */
export function skippedChecksFromCommands(
  commands: readonly ObservedCommand[],
  max = MAX_SKIPPED_CHECKS,
  hostFacts: readonly HostRefusalFact[] = [],
): SkippedCheck[] {
  return retainSkippedChecks(commands, max, hostFacts).checks;
}

/** Structured evidence retained with the attempt so prose bounds lose nothing. */
export interface OrchestratorAttemptEvidence {
  capturedAt: number;
  baseline: AttemptBaseline;
  delta: BaselineDelta;
  commands: ObservedCommand[];
  /** Exact counts when a finite bound had to omit command records. */
  commandRetention?: EvidenceRetention;
  mutations: ObservedMutation[];
  mutationRetention?: EvidenceRetention;
  skipped: SkippedCheck[];
  skippedRetention?: EvidenceRetention;
  notes: string[];
}
