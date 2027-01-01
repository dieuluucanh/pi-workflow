/**
 * Workflow Extension — shell hang guard (pure)
 *
 * The 2026-11-20 erp-atom incident: two `python - <<'EOF'` probes with an
 * EMPTY heredoc body, no `timeout`, and a grep after them. The shell calls
 * waited 52m27s and 21m56s until the user aborted them. The commands were
 * valid Bash — the defect was an unbounded foreground wait, not malformed
 * syntax.
 *
 * This module owns the parts that need no Pi runtime so they are cheap to
 * test and impossible to accidentally make network-dependent:
 *
 *   - finite timeout normalization (120s default, 900s ceiling, 3600s hard cap)
 *   - a narrow recognizer for DIRECT interpreter-stdin commands whose heredoc
 *     body is provably empty (fail-open on anything ambiguous)
 *   - a request-scoped recovery budget: one changed approach, then stop
 *
 * It is deliberately NOT a shell parser. `shell-text.ts` already owns the
 * quote-aware view the policy gates use; that scanner does not model heredoc
 * bodies and its splitter is intentionally non-POSIX. The recognizer below is
 * conservative: it only blocks when every step is unambiguous. Anything else
 * (multiple heredocs, `<<-`, escaped delimiters, `-c`/`-m`) is reported as
 * `unknown` and keeps the finite deadline instead of being refused.
 */

import { createHash } from "node:crypto";
import { tokenizeWords } from "./shell-text.ts";

/** Shell tools this guard owns. `review_bash` is the reviewer's wrapper. */
export type ShellGuardToolName = "bash" | "powershell" | "review_bash";

export const SHELL_GUARD_TOOL_NAMES: readonly ShellGuardToolName[] = [
  "bash",
  "powershell",
  "review_bash",
];

/** True for the tool names the guard normalizes. */
export function isGuardedShellTool(name: unknown): name is ShellGuardToolName {
  return (
    typeof name === "string" &&
    (SHELL_GUARD_TOOL_NAMES as readonly string[]).includes(name)
  );
}

// ── Limits ────────────────────────────────────────────────────────────

export interface ShellLimits {
  /** Deadline used when the model omits `timeout`. */
  defaultTimeoutSeconds: number;
  /** Largest value an explicit `timeout` may request. */
  maxTimeoutSeconds: number;
}

export const DEFAULT_SHELL_TIMEOUT_SECONDS = 120;
export const DEFAULT_SHELL_MAX_TIMEOUT_SECONDS = 900;
/**
 * Deliberate user configuration may raise the ceiling, but never remove it.
 * A finite bound is the whole point; there is no `0`/`unlimited` escape.
 */
export const HARD_MAX_SHELL_TIMEOUT_SECONDS = 3_600;

export const DEFAULT_SHELL_LIMITS: Readonly<ShellLimits> = {
  defaultTimeoutSeconds: DEFAULT_SHELL_TIMEOUT_SECONDS,
  maxTimeoutSeconds: DEFAULT_SHELL_MAX_TIMEOUT_SECONDS,
};

/** Clamp one limit to `[1, HARD_MAX]`; non-finite input returns `fallback`. */
export function clampShellSeconds(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  const whole = Math.trunc(n);
  if (whole < 1) return fallback;
  return Math.min(HARD_MAX_SHELL_TIMEOUT_SECONDS, whole);
}

/**
 * Repair a pair so `default <= max`. Pure and total; never returns a
 * non-finite, zero, or above-hard-cap value.
 */
export function normalizeShellLimits(
  limits: Partial<ShellLimits> | undefined,
  base: ShellLimits = DEFAULT_SHELL_LIMITS as ShellLimits,
): ShellLimits {
  const max = clampShellSeconds(limits?.maxTimeoutSeconds, base.maxTimeoutSeconds);
  const def = clampShellSeconds(limits?.defaultTimeoutSeconds, base.defaultTimeoutSeconds);
  return {
    defaultTimeoutSeconds: Math.min(def, max),
    maxTimeoutSeconds: Math.max(max, Math.min(def, max)),
  };
}

// ── Timeout normalization ─────────────────────────────────────────────

export type ShellTimeoutNormalization =
  | {
      ok: true;
      timeoutSeconds: number;
      /** `explicit` kept the model's value; `default` supplied one. */
      source: "explicit" | "default";
      /** The model asked for more than the effective ceiling. */
      capped: boolean;
    }
  | { ok: false; error: string };

/**
 * Normalize a shell tool's `timeout` input.
 *
 * Pi's bash schema accepts a finite positive number of seconds and arms its
 * process-tree cancellation only when one is present. A missing value gets the
 * configured default; an explicit value is capped, never widened; an invalid
 * value is refused instead of running unbounded.
 */
export function normalizeShellTimeout(
  input: unknown,
  limits: ShellLimits,
  tool: string = "shell",
): ShellTimeoutNormalization {
  const raw = (input as { timeout?: unknown } | null | undefined)?.timeout;
  const effective = normalizeShellLimits(limits);
  if (raw === undefined || raw === null) {
    return {
      ok: true,
      timeoutSeconds: effective.defaultTimeoutSeconds,
      source: "default",
      capped: false,
    };
  }
  let value = NaN;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string" && raw.trim() !== "") {
    value = Number(raw);
  }
  if (!Number.isFinite(value) || value <= 0) {
    return {
      ok: false,
      error:
        `shell guard: ${tool} timeout must be a finite number of seconds greater than 0 ` +
        `(received ${typeof raw === "string" ? JSON.stringify(raw.slice(0, 40)) : String(raw)}). ` +
        `Omit timeout to use the ${effective.defaultTimeoutSeconds}s default.`,
    };
  }
  if (value > effective.maxTimeoutSeconds) {
    return {
      ok: true,
      timeoutSeconds: effective.maxTimeoutSeconds,
      source: "explicit",
      capped: true,
    };
  }
  return { ok: true, timeoutSeconds: value, source: "explicit", capped: false };
}

/** Human-readable limits line used by `/shell-guard` and notices. */
export function describeShellLimits(limits: ShellLimits): string {
  const effective = normalizeShellLimits(limits);
  return `${effective.defaultTimeoutSeconds}s default · ${effective.maxTimeoutSeconds}s maximum per shell call`;
}

// ── Empty interpreter-probe recognizer ────────────────────────────────

export type EmptyProbeDetection =
  | {
      kind: "empty-probe";
      interpreter: string;
      delimiter: string;
      operator: string;
    }
  | { kind: "none" }
  | { kind: "unknown"; reason: string };

interface HeredocOperator {
  start: number;
  /** Offset where the delimiter token starts (after `<<` + spaces). */
  delimiterStart: number;
  /** End of the delimiter token. */
  end: number;
  delimiter: string;
  delimiterQuoted: boolean;
  /** `<<-`, `<<<`, or a malformed token. */
  unsupported?: string;
  /** Index of the last top-level separator before this operator. */
  statementStart: number;
}

/** Python executables we recognize as direct interpreters. */
const PYTHON_RE = /^(?:python(?:3(?:\.\d+)*)?|py)$/i;

function baseCommandName(word: string): string {
  const normalized = word.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return base.toLowerCase().replace(/\.exe$/, "");
}

function isPythonExecutable(word: string): boolean {
  return PYTHON_RE.test(baseCommandName(word));
}

/**
 * Scan for unquoted heredoc operators while tracking the last top-level
 * separator (`;`, newline, `|`, `&`). Quoted and backslash-escaped `<` never
 * count. The scan is total and never throws.
 */
function scanHeredocOperators(command: string): HeredocOperator[] {
  const ops: HeredocOperator[] = [];
  let quote: '"' | "'" | undefined;
  let lastSeparator = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i++;
        continue;
      }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      lastSeparator = i + 1;
      continue;
    }
    if (ch !== "<" || command[i + 1] !== "<") continue;

    const operator: HeredocOperator = {
      start: i,
      delimiterStart: i + 2,
      end: i + 2,
      delimiter: "",
      delimiterQuoted: false,
      statementStart: lastSeparator,
    };

    if (command[i + 2] === "<") {
      operator.unsupported = "here-string `<<<`";
      ops.push(operator);
      continue;
    }
    if (command[i + 2] === "-") {
      operator.unsupported = "tab-stripped heredoc `<<-`";
      ops.push(operator);
      continue;
    }

    let j = i + 2;
    while (j < command.length && (command[j] === " " || command[j] === "\t")) {
      j++;
    }
    operator.delimiterStart = j;
    if (j >= command.length || command[j] === "\n") {
      operator.unsupported = "a heredoc without a delimiter";
      ops.push(operator);
      continue;
    }

    const first = command[j];
    if (first === "'" || first === '"') {
      let k = j + 1;
      let value = "";
      let escaped = false;
      let closed = false;
      while (k < command.length) {
        const c = command[k];
        if (escaped) {
          value += c;
          escaped = false;
          k++;
          continue;
        }
        if (c === "\\") {
          escaped = true;
          k++;
          continue;
        }
        if (c === first) {
          closed = true;
          k++;
          break;
        }
        if (c === "\n") break;
        value += c;
        k++;
      }
      if (!closed || escaped || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
        operator.unsupported = "a quoted heredoc delimiter";
        ops.push(operator);
        continue;
      }
      operator.delimiter = value;
      operator.delimiterQuoted = true;
      operator.end = k;
      ops.push(operator);
      i = k - 1;
      continue;
    }

    let k = j;
    let value = "";
    while (k < command.length && !/[\s;&|<>()]/.test(command[k])) {
      value += command[k];
      k++;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
      operator.unsupported = "a heredoc delimiter that is not a simple word";
      ops.push(operator);
      continue;
    }
    operator.delimiter = value;
    operator.end = k;
    ops.push(operator);
    i = k - 1;
  }
  return ops;
}

/** Words in a statement slice, with leading `VAR=value` assignments removed. */
function statementWords(command: string, op: HeredocOperator): string[] {
  const slice = command.slice(op.statementStart, op.start);
  const { words } = tokenizeWords(slice);
  const values = words.map((w) => w.value);
  while (values.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(values[0] ?? "")) {
    values.shift();
  }
  return values;
}

/** Is this invocation running a stdin script (`python -` / bare `python`)? */
function isStdinScriptInvocation(args: readonly string[]): boolean {
  if (args.some((a) => a === "-c" || a.startsWith("-c") || a === "-m" || a.startsWith("-m"))) {
    return false;
  }
  const positional = args.filter((a) => !a.startsWith("-") || a === "-");
  if (positional.length > 1) return false;
  const only = positional[0];
  if (only === undefined) return true;
  return only === "-";
}

/**
 * Detect a direct interpreter-stdin command whose heredoc body is provably
 * empty. Only an unambiguous empty body is blocked; everything else returns
 * `none` (not a probe) or `unknown` (leave it to the finite deadline).
 */
export function detectEmptyInterpreterProbe(
  command: unknown,
): EmptyProbeDetection {
  if (typeof command !== "string" || !command.trim()) return { kind: "none" };

  const ops = scanHeredocOperators(command);
  if (ops.length === 0) return { kind: "none" };
  if (ops.length > 1) {
    return { kind: "unknown", reason: "multiple heredocs in one command" };
  }
  const op = ops[0]!;
  if (op.unsupported) {
    return { kind: "unknown", reason: op.unsupported };
  }

  const words = statementWords(command, op);
  const executable = words[0] ?? "";
  if (!isPythonExecutable(executable)) return { kind: "none" };
  if (!isStdinScriptInvocation(words.slice(1))) return { kind: "none" };

  const lineEnd = command.indexOf("\n", op.end);
  if (lineEnd === -1) {
    return { kind: "unknown", reason: "heredoc has no body line" };
  }
  const lines = command.slice(lineEnd + 1).split("\n");
  let terminator = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, "");
    if (line === op.delimiter) {
      terminator = i;
      break;
    }
  }
  if (terminator === -1) {
    return { kind: "unknown", reason: "heredoc terminator not found" };
  }
  const body = lines.slice(0, terminator);
  if (body.some((line) => line.trim() !== "")) {
    return { kind: "none" };
  }

  return {
    kind: "empty-probe",
    interpreter: baseCommandName(executable),
    delimiter: op.delimiter,
    operator: op.delimiterQuoted ? `<<'${op.delimiter}'` : `<<${op.delimiter}`,
  };
}

/** Actionable refusal text for an empty probe. */
export function emptyProbeReason(hit: Extract<EmptyProbeDetection, { kind: "empty-probe" }>): string {
  return [
    `shell guard: empty interpreter probe refused — \`${hit.interpreter} - ${hit.operator}\` has an empty stdin script.`,
    "Nothing was launched. This is not a syntax error: the heredoc is valid but the interpreter has no code to run.",
    "Run the intended `grep`/`read` directly, or provide a non-empty script. Do not repeat this probe.",
  ].join(" ");
}

// ── Structured execution facts ────────────────────────────────────────

export type ShellOutcome =
  | "success"
  | "non-zero-exit"
  | "timeout"
  | "invalid-arguments"
  | "empty-probe"
  | "permission-denied"
  | "user-cancelled"
  | "guard-refused"
  | "executor-unavailable"
  | "unknown";

export type CleanupState = "not-launched" | "confirmed" | "unconfirmed" | "unknown";

export interface ShellExecutionFact {
  executionId: string;
  operationId: string;
  invocationId: string;
  workspaceId: string;
  shellFamily: string;
  outcome: ShellOutcome;
  exitCode?: number;
  timeoutSeconds?: number;
  durationMs?: number;
  launched: boolean | "unknown";
  cancellationRequested: boolean | "unknown";
  /**
   * Cause of a requested cancellation, recorded ONLY when an observation
   * supports it: a settled native deadline is `timeout`; a bare abort event
   * is `unknown` (the host does not say who pressed what). A human stop is
   * recorded as `human` only when the host attests it.
   */
  cancellationSource?: "human" | "host" | "timeout" | "unknown";
  /** Which observation class produced this fact (never printed output alone). */
  evidenceSource?: "structured" | "event" | "text" | "host" | "none";
  /** Conservative write-risk computed at admission for this invocation. */
  effectRisk?: "none" | "possible" | "unknown";
  cleanup: CleanupState;
  partialEffects: "none" | "possible" | "unknown";
  outcomeDigest?: string;
}

export interface ShellOutcomeObservation {
  exitCode?: number;
  isError?: boolean;
  text?: string;
  aborted?: boolean;
  launched?: boolean;
  /** True when the native executor settled with a deadline error. */
  nativeDeadline?: boolean;
}

export interface ShellOutcomeClassification {
  outcome: ShellOutcome;
  exitCode?: number;
  cleanup: CleanupState;
  partialEffects: "none" | "possible" | "unknown";
  cancellationRequested: boolean | "unknown";
  cancellationSource?: "human" | "host" | "timeout" | "unknown";
  launched: boolean | "unknown";
  source: "structured" | "text" | "event" | "none";
}

/** Bounded digest of normalized output/command text (never stored raw). */
export function shellTextDigest(text: unknown): string {
  if (typeof text !== "string") return "";
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
}

/**
 * Quote-aware semantic identity for a command. Whitespace outside quotes is
 * collapsed; quoted contents are preserved exactly. Volatile unquoted tokens
 * (UUIDs, long hex IDs, timestamps, temp/log names, pid-like numbers) are
 * masked so log filenames or unique call IDs cannot manufacture a new
 * operation. This is intentionally conservative, not a shell parser.
 */
export function normalizeShellIdentity(command: unknown): string {
  if (typeof command !== "string") return "";
  const input = command.slice(0, 4_000);
  const { words } = tokenizeWords(input);
  if (words.length > 0) {
    const parts = words.map((word) => {
      if (word.quoting !== "none") return word.raw;
      let value = word.value;
      // Preserve literal flag/program names; mask only obvious volatile IDs.
      value = value.replace(
        /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
        "<uuid>",
      );
      value = value.replace(/\b[0-9a-f]{16,}\b/gi, "<hex>");
      value = value.replace(
        /\b\d{4}-\d{2}-\d{2}[T_-]\d{2}[:.-]\d{2}[:.-]\d{2}(?:\.\d+)?Z?\b/g,
        "<time>",
      );
      value = value.replace(/\b\d{10,}\b/g, "<num>");
      value = value.replace(/\b\d+\.\d+\.\d+\b/g, "<num>");
      const base = value.replace(/\\/g, "/").split("/").pop() ?? value;
      if (
        /(^|[/._-])(?:tmp|temp|log|logs|trace|debug)([/._-]|$)/i.test(base) ||
        /\.(?:log|out|trace)$/i.test(base)
      ) {
        value = "<artifact>";
      }
      return value;
    });
    return parts.join(" ").slice(0, 2_000);
  }
  return input.replace(/\s+/g, " ").trim().slice(0, 2_000);
}

/** Stable operation key for one shell command family. */
export function shellOperationKey(tool: string, command: unknown): string {
  const normalized = normalizeShellIdentity(command);
  const family = String(tool ?? "shell").toLowerCase();
  return `op:${family}:${shellTextDigest(normalized)}`;
}

/** Bounded digest of the command's relevant input identity. */
export function shellCommandDigest(command: unknown): string {
  return shellTextDigest(normalizeShellIdentity(command));
}

export function classifyShellOutcome(
  observation: ShellOutcomeObservation,
): ShellOutcomeClassification {
  const exitCode =
    typeof observation.exitCode === "number" &&
    Number.isFinite(observation.exitCode)
      ? observation.exitCode
      : undefined;
  const text = typeof observation.text === "string" ? observation.text : "";
  // Authoritative structured exit status wins over any printed timeout text.
  if (exitCode !== undefined) {
    return {
      outcome: exitCode === 0 ? "success" : "non-zero-exit",
      exitCode,
      cleanup: "confirmed",
      partialEffects: exitCode === 0 ? "none" : "possible",
      cancellationRequested: false,
      launched: true,
      source: "structured",
    };
  }
  if (observation.aborted === true) {
    // A bare abort request proves a cancellation was requested; it proves
    // NOTHING about who requested it or whether the tree terminated.
    return {
      outcome: "user-cancelled",
      cleanup: "unknown",
      partialEffects: "unknown",
      cancellationRequested: true,
      cancellationSource: "unknown",
      launched: observation.launched ?? true,
      source: "event",
    };
  }
  if (observation.isError !== true) {
    return {
      outcome: "success",
      cleanup: "confirmed",
      partialEffects: "none",
      cancellationRequested: false,
      launched: observation.launched ?? true,
      source: "event",
    };
  }
  if (/empty interpreter probe refused/i.test(text)) {
    return {
      outcome: "empty-probe",
      cleanup: "not-launched",
      partialEffects: "none",
      cancellationRequested: false,
      launched: false,
      source: "text",
    };
  }
  if (
    /Invalid timeout|timeout must be a finite number|greater than 0|maximum is \d+ seconds/i.test(
      text,
    )
  ) {
    return {
      outcome: "invalid-arguments",
      cleanup: "not-launched",
      partialEffects: "none",
      cancellationRequested: false,
      launched: false,
      source: "text",
    };
  }
  if (/\b(permission denied|not permitted|EACCES|EPERM)\b/i.test(text)) {
    return {
      outcome: "permission-denied",
      cleanup: "not-launched",
      partialEffects: "none",
      cancellationRequested: false,
      launched: false,
      source: "text",
    };
  }
  // Text fallbacks are reachable ONLY for error results (the success branch
  // above returns first) and only for well-defined host status suffixes.
  // Printed output can never produce a positive cleanup claim.
  if (/\bCommand aborted\b/.test(text) && !/timed out/i.test(text)) {
    return {
      outcome: "user-cancelled",
      cleanup: "unknown",
      partialEffects: "unknown",
      cancellationRequested: true,
      cancellationSource: "unknown",
      launched: observation.launched ?? true,
      source: "text",
    };
  }
  if (
    /Command timed out after \d+(?:\.\d+)? seconds/.test(text) &&
    !/Command exited with code \d+/.test(text)
  ) {
    // The native executor rejects its promise only after requesting process-tree
    // cancellation and observing the child close; an event that did not settle
    // through the native result path remains unknown cleanup.
    const confirmed = observation.nativeDeadline === true;
    return {
      outcome: "timeout",
      cleanup: confirmed ? "confirmed" : "unknown",
      partialEffects: "unknown",
      cancellationRequested: true,
      cancellationSource: "timeout",
      launched: observation.launched ?? true,
      source: "text",
    };
  }
  if (
    // Only the host's own executor-availability failures qualify. An
    // application-level `ENOENT` inside program output is an ordinary
    // program failure, not proof that the shell executor is broken.
    /No bash shell found|No PowerShell executable|Working directory does not exist|executor unavailable|spawn .* ENOENT/i.test(
      text,
    )
  ) {
    return {
      outcome: "executor-unavailable",
      cleanup: "not-launched",
      partialEffects: "none",
      cancellationRequested: false,
      launched: "unknown",
      source: "text",
    };
  }
  return {
    outcome: "unknown",
    cleanup: "unknown",
    partialEffects: "unknown",
    cancellationRequested: "unknown",
    launched: observation.launched ?? "unknown",
    source: "none",
  };
}

// ── Operation-scoped recovery and restrictions ────────────────────────

export type ShellGuardFailureKind =
  | "timeout"
  | "empty-probe"
  | "invalid-timeout";

export type ShellGuardFailureScope = "invocation" | "operation" | "capability";

export type ShellRestrictionProvenance =
  | "authorization"
  | "inherited-authorization"
  | "executor-health"
  | "unconfirmed-cleanup"
  | "legacy-unknown";

export interface ShellRestriction {
  id: string;
  provenance: ShellRestrictionProvenance;
  reason: string;
  scope: "operation" | "capability" | "workspace" | "resource";
  workspaceId?: string;
  shellFamily?: string;
  operationKey?: string;
  commandHash?: string;
  at: number;
  /** True for a positively identified old two-strike reliability latch. */
  migratableReliability?: boolean;
  /**
   * The invocation that created this hazard. A cleanup hazard without one is
   * a legacy aggregate: it may represent several coalesced calls and can only
   * be retired by explicit, scoped operator evidence — never by proving one
   * arbitrary teardown.
   */
  invocationId?: string;
  /** Owning execution identity (one guard runtime instance). */
  executionId?: string;
  /** Owning session identity when the host supplies one. */
  sessionId?: string;
  /** How this record came to exist in this runtime. */
  origin?: "observed" | "restored" | "inherited" | "legacy";
  /** Durable supervisor reference when a supervisor proved ownership. */
  supervisorRef?: string;
}

export interface ShellOperationSnapshot {
  key: string;
  tool: string;
  workspaceId?: string;
  failures: number;
  timeouts: number;
  recoverySuggestions: number;
  exhausted: boolean;
  exhaustedReason?: string;
  lastTimeoutSeconds?: number;
  suggestedTimeoutSeconds?: number;
  lastInputDigest?: string;
  seenInputDigests: string[];
  cleanup?: CleanupState;
  lastAt?: number;
}

export interface ShellGuardFailure {
  kind: ShellGuardFailureKind;
  /** Quote-aware normalized command identity used only for recovery history. */
  fingerprint: string;
  at: number;
}

export interface ShellGuardRecoveryInput {
  kind: ShellGuardFailureKind;
  command: unknown;
  at?: number;
  tool?: string;
  operationKey?: string;
  inputDigest?: string;
  timeoutSeconds?: number;
  effectiveMax?: number;
  workspaceId?: string;
  cleanup?: CleanupState;
}

export type ShellGuardDecision =
  | {
      action: "continue";
      scope: ShellGuardFailureScope;
      failures: number;
      duplicate: boolean;
      reason: string;
      operationKey?: string;
      exhausted?: boolean;
      suggestedTimeoutSeconds?: number;
      timeoutSeconds?: number;
      cleanup?: CleanupState;
    }
  | {
      action: "stop";
      scope: ShellGuardFailureScope;
      failures: number;
      duplicate?: boolean;
      reason: string;
      operationKey?: string;
      exhausted?: boolean;
      reasonCode?: string;
      cleanup?: CleanupState;
    };

export interface ShellRestrictionInput {
  provenance: ShellRestrictionProvenance;
  reason: string;
  scope?: ShellRestriction["scope"];
  workspaceId?: string;
  shellFamily?: string;
  operationKey?: string;
  commandHash?: string;
  at?: number;
  migratableReliability?: boolean;
  invocationId?: string;
  executionId?: string;
  sessionId?: string;
  origin?: ShellRestriction["origin"];
  supervisorRef?: string;
  id?: string;
}

export interface ShellGuardPersistedStateV2 {
  version: 2;
  workspaceId: string;
  restrictions: ShellRestriction[];
  operations: ShellOperationSnapshot[];
  savedAt: number;
}

/**
 * Durable resolution record for a retired hazard. Keyed by the exact owner
 * (workspace) and hazard (unique id, plus the invocation binding when one
 * exists), so a stale snapshot cannot resurrect it — and because ids are
 * never reused (watermark), a stale record can never clear a newer hazard.
 */
export interface ShellHazardResolution {
  hazardId: string;
  provenance: ShellRestrictionProvenance;
  workspaceId?: string;
  invocationId?: string;
  at: number;
  kind: "supervisor-proof" | "operator-confirmation" | "legacy-resolve";
  /** Bounded digest of the typed evidence; never the raw evidence. */
  evidenceDigest: string;
  /** Trusted interactive operator identity (operator confirmations only). */
  confirmedBy?: string;
}

/** Single-use, typed host evidence for retiring one exact hazard. */
export interface ShellHazardEvidence {
  kind: "supervisor-proof" | "operator-confirmation";
  hazardId: string;
  workspaceId: string;
  at: number;
  /** Opaque single-use nonce minted by the trusted host surface. */
  nonce: string;
  /** Required for supervisor-proof: the supervisor ownership reference. */
  supervisorRef?: string;
  /** Required for operator-confirmation: trusted operator identity. */
  confirmedBy?: string;
}

export interface ShellGuardPersistedStateV3 {
  version: 3;
  workspaceId: string;
  restrictions: ShellRestriction[];
  operations: ShellOperationSnapshot[];
  resolutions: ShellHazardResolution[];
  /** Highest hazard id ever minted/restored; ids are never reused. */
  restrictionWatermark: number;
  savedAt: number;
}

export interface ShellGuardRecovery {
  isStopped(): boolean;
  stoppedReason(): string | undefined;
  /** Restore a durable restriction (legacy signature: unknown provenance). */
  quarantine(input: {
    reason: string;
    command?: string;
    at?: number;
    workspaceId?: string;
    provenance?: ShellRestrictionProvenance;
    scope?: ShellRestriction["scope"];
    migratableReliability?: boolean;
  }): void;
  addRestriction(input: ShellRestrictionInput): ShellRestriction;
  resolveRestriction(id: string, evidence: string): boolean;
  /**
   * Retire one exact hazard with validated, typed, SINGLE-USE host
   * evidence. Free-form model text can never resolve a hazard through this
   * path; the legacy string-evidence resolver remains only for
   * non-hazard bookkeeping and is itself protected by durable records.
   */
  resolveHazardWithEvidence(evidence: ShellHazardEvidence): {
    ok: boolean;
    reason?: string;
    retired?: ShellRestriction;
  };
  resolutions(): ShellHazardResolution[];
  /** Adopt durable resolution records from an out-of-band store. */
  adoptResolutions(records: unknown): number;
  /**
   * Retire the cleanup hazard owned by exactly one invocation. Returns the
   * retired restriction, or undefined when no invocation-owned hazard
   * matches (a legacy aggregate never matches).
   */
  resolveCleanupForInvocation(
    invocationId: string,
    evidence: string,
  ): ShellRestriction | undefined;
  restrictions(): ShellRestriction[];
  restrictionFor(input: {
    workspaceId?: string;
    shellFamily?: string;
    operationKey?: string;
    mutating?: boolean;
  }): ShellRestriction | undefined;
  recordFailure(input: ShellGuardRecoveryInput): ShellGuardDecision;
  operationState(operationKey: string): ShellOperationSnapshot | undefined;
  isOperationExhausted(operationKey: string, inputDigest?: string): boolean;
  operations(): ShellOperationSnapshot[];
  reset(reason?: string): void;
  snapshot(): {
    failures: number;
    stopped: boolean;
    stoppedReason?: string;
    kinds: ShellGuardFailureKind[];
    operations: number;
    exhaustedOperations: string[];
    restrictions: number;
    cleanup: CleanupState[];
    resolutions?: number;
  };
  exportState(workspaceId: string, now?: number): ShellGuardPersistedStateV3;
  restoreState(state: unknown, workspaceId: string): void;
}

/** Stable, bounded compatibility fingerprint (quote-aware normalized). */
export function shellFingerprint(command: unknown): string {
  const normalized = normalizeShellIdentity(command);
  return normalized.slice(0, 2_000);
}

const MAX_OPERATION_HISTORY = 128;
const MAX_SEEN_INPUTS = 8;
const MAX_TOTAL_FAILURES = 1_000;
const MAX_RECOVERY_SUGGESTIONS = 2;
const MAX_RESTRICTIONS = 64;
/** Synthetic conservative block retained under capacity overflow. */
export const OVERFLOW_RESTRICTION_ID = "overflow";

function syncRestrictionSeq(
  id: string,
  current: number,
): number {
  const m = /^r(\d+)$/.exec(id);
  if (!m) return current;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > current ? n : current;
}

function isTimeoutAtMax(
  timeoutSeconds: number | undefined,
  effectiveMax: number | undefined,
): boolean {
  if (
    typeof timeoutSeconds !== "number" ||
    typeof effectiveMax !== "number" ||
    !Number.isFinite(timeoutSeconds) ||
    !Number.isFinite(effectiveMax)
  ) {
    return false;
  }
  return timeoutSeconds >= effectiveMax;
}

function nextSuggestedTimeout(
  timeoutSeconds: number | undefined,
  effectiveMax: number | undefined,
): number | undefined {
  if (
    typeof timeoutSeconds !== "number" ||
    !Number.isFinite(timeoutSeconds) ||
    timeoutSeconds <= 0
  ) {
    return undefined;
  }
  const cap =
    typeof effectiveMax === "number" && Number.isFinite(effectiveMax) && effectiveMax > 0
      ? Math.min(effectiveMax, HARD_MAX_SHELL_TIMEOUT_SECONDS)
      : HARD_MAX_SHELL_TIMEOUT_SECONDS;
  const suggested = Math.min(Math.ceil(timeoutSeconds * 2.5), cap);
  return suggested > timeoutSeconds ? suggested : undefined;
}

/**
 * Operation-scoped recovery: there is no request-wide two-strike latch.
 * Invocation errors refuse only that invocation; a timeout may be retried at
 * most twice on the same unchanged operation with an advisory escalation;
 * capability restrictions are separate and only set by authorization or an
 * unresolved process/resource hazard.
 */
export function createShellGuardRecovery(): ShellGuardRecovery {
  const operations = new Map<string, ShellOperationSnapshot>();
  const restrictions: ShellRestriction[] = [];
  let failures: ShellGuardFailure[] = [];
  let restrictionSeq = 0;
  // Durable resolution records (step 4): a retired hazard's exact identity
  // is remembered so a stale snapshot cannot resurrect it. Ids are never
  // reused (restrictionSeq is a watermark), so a stale record can never
  // clear a newer hazard either.
  const MAX_RESOLUTIONS = 256;
  const resolvedHazards: ShellHazardResolution[] = [];
  const consumedNonces = new Set<string>();

  const resolutionForId = (hazardId: string): ShellHazardResolution | undefined =>
    resolvedHazards.find((res) => res.hazardId === hazardId);

  const pushResolution = (res: ShellHazardResolution): void => {
    if (resolvedHazards.some((r) => r.hazardId === res.hazardId)) return;
    resolvedHazards.push(res);
    while (resolvedHazards.length > MAX_RESOLUTIONS) resolvedHazards.shift();
  };

  const isSupersededByResolution = (input: {
    id?: string;
    provenance: ShellRestrictionProvenance;
    workspaceId?: string;
    invocationId?: string;
  }): boolean => {
    if (!input.id) return false;
    const res = resolutionForId(input.id);
    if (!res) return false;
    if (res.provenance !== input.provenance) return false;
    if (res.workspaceId && input.workspaceId && res.workspaceId !== input.workspaceId) {
      return false;
    }
    if (res.invocationId && input.invocationId && res.invocationId !== input.invocationId) {
      return false;
    }
    return true;
  };

  function touchOperation(snapshot: ShellOperationSnapshot): void {
    operations.delete(snapshot.key);
    operations.set(snapshot.key, snapshot);
    while (operations.size > MAX_OPERATION_HISTORY) {
      const oldest = operations.keys().next().value;
      if (oldest === undefined) break;
      operations.delete(oldest);
    }
  }

  function restoreOperation(raw: any): ShellOperationSnapshot | undefined {
    if (!raw || typeof raw !== "object") return undefined;
    if (typeof raw.key !== "string" || !raw.key) return undefined;
    const seen = Array.isArray(raw.seenInputDigests)
      ? raw.seenInputDigests
          .filter((d: unknown): d is string => typeof d === "string" && d.length > 0)
          .slice(-MAX_SEEN_INPUTS)
      : [];
    return {
      key: raw.key.slice(0, 300),
      tool: typeof raw.tool === "string" ? raw.tool.slice(0, 40) : "shell",
      ...(typeof raw.workspaceId === "string"
        ? { workspaceId: raw.workspaceId.slice(0, 500) }
        : {}),
      failures: Number.isFinite(raw.failures) ? Math.max(0, Math.trunc(raw.failures)) : 0,
      timeouts: Number.isFinite(raw.timeouts) ? Math.max(0, Math.trunc(raw.timeouts)) : 0,
      recoverySuggestions: Number.isFinite(raw.recoverySuggestions)
        ? Math.max(0, Math.trunc(raw.recoverySuggestions))
        : 0,
      exhausted: raw.exhausted === true,
      ...(typeof raw.exhaustedReason === "string"
        ? { exhaustedReason: raw.exhaustedReason.slice(0, 300) }
        : {}),
      ...(typeof raw.lastTimeoutSeconds === "number" &&
      Number.isFinite(raw.lastTimeoutSeconds)
        ? { lastTimeoutSeconds: raw.lastTimeoutSeconds }
        : {}),
      ...(typeof raw.suggestedTimeoutSeconds === "number" &&
      Number.isFinite(raw.suggestedTimeoutSeconds)
        ? { suggestedTimeoutSeconds: raw.suggestedTimeoutSeconds }
        : {}),
      ...(typeof raw.lastInputDigest === "string"
        ? { lastInputDigest: raw.lastInputDigest.slice(0, 100) }
        : {}),
      seenInputDigests: seen,
      ...(raw.cleanup === "not-launched" ||
      raw.cleanup === "confirmed" ||
      raw.cleanup === "unconfirmed" ||
      raw.cleanup === "unknown"
        ? { cleanup: raw.cleanup as CleanupState }
        : {}),
      ...(typeof raw.lastAt === "number" && Number.isFinite(raw.lastAt)
        ? { lastAt: raw.lastAt }
        : {}),
    };
  }

  function activeRestrictionFor(input: {
    workspaceId?: string;
    shellFamily?: string;
    operationKey?: string;
    mutating?: boolean;
  }): ShellRestriction | undefined {
    return restrictions.find((r) => {
      if (r.scope === "operation") {
        return Boolean(input.operationKey && r.operationKey === input.operationKey);
      }
      if (r.scope === "resource") {
        return Boolean(
          input.operationKey && r.operationKey && r.operationKey === input.operationKey,
        );
      }
      if (r.provenance === "unconfirmed-cleanup") {
        // Unknown-cleanup hazards restrict conflicting (mutating) operations
        // on the affected workspace; independent read-only diagnostics stay
        // available. Shared workspace effects are matched ACROSS tool
        // families: a bash-tree hazard must not let a PowerShell writer
        // start beside it.
        if (input.mutating !== true) return false;
        if (r.workspaceId && input.workspaceId && r.workspaceId !== input.workspaceId) {
          return false;
        }
        return true;
      }
      if (r.workspaceId && input.workspaceId && r.workspaceId !== input.workspaceId) {
        return false;
      }
      if (r.shellFamily && input.shellFamily && r.shellFamily !== input.shellFamily) {
        return false;
      }
      return true;
    });
  }

  return {
    isStopped: () =>
      restrictions.some(
        (r) =>
          r.provenance === "authorization" ||
          r.provenance === "inherited-authorization" ||
          r.provenance === "executor-health" ||
          r.provenance === "unconfirmed-cleanup" ||
          r.provenance === "legacy-unknown",
      ),
    stoppedReason: () => restrictions[0]?.reason,

    addRestriction(input) {
      const at = typeof input.at === "number" ? input.at : Date.now();
      // Identity dedup. Two independent invocations are two hazards even
      // when provenance/scope/reason/workspace match exactly; proving one
      // teardown must never silently clear the other. Dedup is limited to:
      //  1. the exact durable id (re-admitting a persisted record),
      //  2. the same bound invocation (re-observing one invocation),
      //  3. the identical identity-less durable aggregate (legacy quarantine
      //     or inherited record: no invocation exists, so the full durable
      //     identity including its recorded reason IS the record).
      const existing = restrictions.find((r) => {
        if (
          input.id &&
          r.id === input.id &&
          r.provenance === input.provenance &&
          (r.workspaceId ?? "") === (input.workspaceId ?? "")
        ) {
          return true;
        }
        if (
          input.invocationId &&
          r.invocationId === input.invocationId &&
          r.provenance === input.provenance
        ) {
          return true;
        }
        return (
          !input.invocationId &&
          !input.id &&
          r.provenance === input.provenance &&
          r.scope === (input.scope ?? (input.operationKey ? "operation" : "capability")) &&
          (r.workspaceId ?? "") === (input.workspaceId ?? "") &&
          (r.operationKey ?? "") === (input.operationKey ?? "") &&
          !r.invocationId &&
          (r.reason ?? "") === input.reason
        );
      });
      if (existing) return existing;
      // A record whose exact hazard was already resolved is never resurrected
      // by a stale snapshot or a re-adopted aggregate.
      if (
        isSupersededByResolution({
          id: input.id,
          provenance: input.provenance,
          workspaceId: input.workspaceId,
          invocationId: input.invocationId,
        })
      ) {
        const projected: ShellRestriction = {
          id: input.id!,
          provenance: input.provenance,
          reason: input.reason.slice(0, 400),
          scope: input.scope ?? (input.operationKey ? "operation" : "capability"),
          at: at,
          origin: input.origin,
        };
        return projected;
      }
      const legacyAggregate =
        input.provenance === "unconfirmed-cleanup" && !input.invocationId;
      // A requested id is honored only while free AND not previously
      // resolved; otherwise a fresh unique id is minted past the watermark.
      const requestedId =
        input.id &&
        !restrictions.some((r) => r.id === input.id) &&
        !resolutionForId(input.id)
          ? input.id
          : undefined;
      const restriction: ShellRestriction = {
        id: (() => {
          if (requestedId) {
            restrictionSeq = syncRestrictionSeq(requestedId, restrictionSeq);
            return requestedId;
          }
          let candidate = `r${++restrictionSeq}`;
          while (resolutionForId(candidate)) candidate = `r${++restrictionSeq}`;
          return candidate;
        })(),
        provenance: input.provenance,
        reason: input.reason.slice(0, 400),
        scope: input.scope ?? (input.operationKey ? "operation" : "capability"),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.shellFamily ? { shellFamily: input.shellFamily } : {}),
        ...(input.operationKey ? { operationKey: input.operationKey } : {}),
        ...(input.commandHash ? { commandHash: input.commandHash } : {}),
        at,
        ...(input.migratableReliability ? { migratableReliability: true } : {}),
        ...(input.invocationId ? { invocationId: input.invocationId } : {}),
        ...(input.executionId ? { executionId: input.executionId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.origin
          ? { origin: input.origin }
          : legacyAggregate
            ? { origin: "legacy" as const }
            : {}),
        ...(input.supervisorRef ? { supervisorRef: input.supervisorRef } : {}),
      };
      restrictions.push(restriction);
      if (restrictions.length > MAX_RESTRICTIONS) {
        // Backpressure, not silent loss: evict the oldest EVICTABLE record
        // but collapse its unresolved ownership into one conservative
        // overflow block for the workspace. Ownership is never dropped just
        // because the record table is full; if only protected records
        // remain, the NEW addition is refused instead of an eviction.
        let guard = 0;
        while (restrictions.length > MAX_RESTRICTIONS && guard++ < MAX_RESTRICTIONS + 2) {
          const victimIndex = restrictions.findIndex(
            (r) =>
              r.provenance !== "authorization" &&
              r.provenance !== "inherited-authorization" &&
              r.origin !== "inherited" &&
              r.id !== OVERFLOW_RESTRICTION_ID,
          );
          if (victimIndex < 0) {
            const self = restrictions.findIndex((r) => r === restriction);
            if (self >= 0) restrictions.splice(self, 1);
            break;
          }
          const victim = restrictions.splice(victimIndex, 1)[0]!;
          if (
            victim.provenance === "unconfirmed-cleanup" ||
            victim.provenance === "executor-health" ||
            victim.provenance === "legacy-unknown"
          ) {
            const ws = victim.workspaceId;
            if (!restrictions.some((r) => r.id === OVERFLOW_RESTRICTION_ID)) {
              restrictions.unshift({
                id: OVERFLOW_RESTRICTION_ID,
                provenance: "legacy-unknown",
                reason:
                  "shell guard capacity overflow: unresolved hazard records exceeded the bounded table; a conservative workspace block is retained until an operator reconciles it",
                scope: ws ? "workspace" : "capability",
                ...(ws ? { workspaceId: ws } : {}),
                at: victim.at,
                origin: "observed",
              });
            }
          }
        }
      }
      return restriction;
    },

    resolveRestriction(id, evidence) {
      if (typeof evidence !== "string" || evidence.trim().length === 0) return false;
      const index = restrictions.findIndex((r) => r.id === id);
      if (index < 0) return false;
      // Explicit authorization/inherited permissions are never resolved by a
      // model or generic reset; only independently recorded operator evidence
      // can retire an operational hazard. Authorization is enforced elsewhere.
      if (
        restrictions[index]!.provenance === "authorization" ||
        restrictions[index]!.provenance === "inherited-authorization"
      ) {
        return false;
      }
      // A child runtime never releases its parent's block: a restriction the
      // parent handed down stays enforced here even if the child "resolves"
      // its local copy. The parent retires its own record.
      if (restrictions[index]!.origin === "inherited") {
        return false;
      }
      const [retired] = restrictions.splice(index, 1);
      pushResolution({
        hazardId: retired!.id,
        provenance: retired!.provenance,
        ...(retired!.workspaceId ? { workspaceId: retired!.workspaceId } : {}),
        ...(retired!.invocationId ? { invocationId: retired!.invocationId } : {}),
        at: Date.now(),
        kind: "legacy-resolve",
        evidenceDigest: shellTextDigest(evidence),
      });
      return true;
    },

    resolveHazardWithEvidence(evidence) {
      const fail = (reason: string) => ({ ok: false as const, reason });
      if (!evidence || typeof evidence !== "object") return fail("malformed evidence");
      const {
        kind,
        hazardId,
        workspaceId,
        at,
        nonce,
        supervisorRef,
        confirmedBy,
      } = evidence;
      if (kind !== "supervisor-proof" && kind !== "operator-confirmation") {
        return fail("unknown evidence kind");
      }
      if (typeof hazardId !== "string" || !hazardId) return fail("missing hazard id");
      if (typeof workspaceId !== "string" || !workspaceId) return fail("missing workspace");
      if (typeof nonce !== "string" || nonce.trim().length === 0) {
        return fail("missing single-use nonce");
      }
      if (typeof at !== "number" || !Number.isFinite(at)) return fail("missing evidence time");
      const index = restrictions.findIndex((r) => r.id === hazardId);
      if (index < 0) return fail("no such hazard");
      const hazard = restrictions[index]!;
      if (
        hazard.provenance === "authorization" ||
        hazard.provenance === "inherited-authorization"
      ) {
        return fail("authorization is never resolvable by evidence");
      }
      if (hazard.origin === "inherited") {
        return fail("a child cannot release its parent's block");
      }
      if (hazard.workspaceId && hazard.workspaceId !== workspaceId) {
        return fail("evidence workspace does not match the hazard scope");
      }
      if (kind === "supervisor-proof") {
        if (!hazard.invocationId) {
          return fail("an invocation-less aggregate hazard needs operator confirmation");
        }
        if (typeof supervisorRef !== "string" || !supervisorRef) {
          return fail("supervisor proof must carry its ownership reference");
        }
        if (hazard.supervisorRef && hazard.supervisorRef !== supervisorRef) {
          return fail("supervisor reference does not match the hazard");
        }
      } else {
        if (typeof confirmedBy !== "string" || confirmedBy.trim().length === 0) {
          return fail("operator confirmation requires a trusted operator identity");
        }
      }
      if (consumedNonces.has(nonce)) return fail("evidence nonce already consumed");
      const [retired] = restrictions.splice(index, 1);
      pushResolution({
        hazardId: retired!.id,
        provenance: retired!.provenance,
        ...(retired!.workspaceId ? { workspaceId: retired!.workspaceId } : {}),
        ...(retired!.invocationId ? { invocationId: retired!.invocationId } : {}),
        at,
        kind,
        evidenceDigest: shellTextDigest(`${kind}|${hazardId}|${nonce}`),
        ...(kind === "operator-confirmation" && typeof confirmedBy === "string"
          ? { confirmedBy: confirmedBy.slice(0, 120) }
          : {}),
      });
      consumedNonces.add(nonce);
      while (consumedNonces.size > 512) {
        const oldest = consumedNonces.values().next().value as string | undefined;
        if (oldest === undefined) break;
        consumedNonces.delete(oldest);
      }
      return { ok: true, retired };
    },

    resolutions: () => resolvedHazards.map((r) => ({ ...r })),

    adoptResolutions(records) {
      if (!Array.isArray(records)) return 0;
      let adopted = 0;
      for (const item of records.slice(0, MAX_RESOLUTIONS)) {
        if (!item || typeof item !== "object") continue;
        const raw = item as Record<string, unknown>;
        if (typeof raw.hazardId !== "string" || !raw.hazardId) continue;
        const provenance = raw.provenance as ShellRestrictionProvenance;
        if (
          provenance !== "authorization" &&
          provenance !== "inherited-authorization" &&
          provenance !== "executor-health" &&
          provenance !== "unconfirmed-cleanup" &&
          provenance !== "legacy-unknown"
        ) {
          continue;
        }
        if (resolvedHazards.some((r) => r.hazardId === raw.hazardId)) continue;
        resolvedHazards.push({
          hazardId: raw.hazardId,
          provenance,
          ...(typeof raw.workspaceId === "string"
            ? { workspaceId: raw.workspaceId.slice(0, 500) }
            : {}),
          ...(typeof raw.invocationId === "string"
            ? { invocationId: raw.invocationId.slice(0, 200) }
            : {}),
          at: typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : Date.now(),
          kind:
            raw.kind === "supervisor-proof" ||
            raw.kind === "operator-confirmation" ||
            raw.kind === "legacy-resolve"
              ? raw.kind
              : "legacy-resolve",
          evidenceDigest:
            typeof raw.evidenceDigest === "string"
              ? String(raw.evidenceDigest).slice(0, 80)
              : "",
          ...(typeof raw.confirmedBy === "string"
            ? { confirmedBy: raw.confirmedBy.slice(0, 120) }
            : {}),
        });
        adopted += 1;
      }
      while (resolvedHazards.length > MAX_RESOLUTIONS) resolvedHazards.shift();
      return adopted;
    },

    resolveCleanupForInvocation(invocationId, evidence) {
      if (
        typeof invocationId !== "string" ||
        !invocationId ||
        typeof evidence !== "string" ||
        evidence.trim().length === 0
      ) {
        return undefined;
      }
      const index = restrictions.findIndex(
        (r) =>
          r.provenance === "unconfirmed-cleanup" &&
          r.invocationId === invocationId &&
          r.origin !== "inherited",
      );
      if (index < 0) return undefined;
      const [retired] = restrictions.splice(index, 1);
      pushResolution({
        hazardId: retired!.id,
        provenance: retired!.provenance,
        ...(retired!.workspaceId ? { workspaceId: retired!.workspaceId } : {}),
        invocationId,
        at: Date.now(),
        kind: "supervisor-proof",
        evidenceDigest: shellTextDigest(evidence),
      });
      return retired;
    },

    restrictions: () => restrictions.map((r) => ({ ...r })),

    restrictionFor(input) {
      const found = activeRestrictionFor(input);
      return found ? { ...found } : undefined;
    },

    recordFailure({
      kind,
      command,
      at,
      tool,
      operationKey,
      inputDigest,
      timeoutSeconds,
      effectiveMax,
      workspaceId,
      cleanup,
    }) {
      const now = typeof at === "number" ? at : Date.now();
      const normalized = normalizeShellIdentity(command);
      const fingerprint = normalized.slice(0, 2_000);
      const digest = inputDigest ?? shellTextDigest(normalized);
      const opKey = operationKey ?? shellOperationKey(tool ?? "shell", command);
      failures.push({ kind, fingerprint, at: now });
      if (failures.length > MAX_TOTAL_FAILURES) failures = failures.slice(-MAX_TOTAL_FAILURES);

      // Invocation-scoped refusals never disable shell or exhaust a healthy
      // operation. They are recorded for bounded diagnostics only.
      if (kind === "empty-probe" || kind === "invalid-timeout") {
        const existing = operations.get(opKey);
        if (existing) {
          existing.failures += 1;
          existing.lastAt = now;
          touchOperation(existing);
        }
        return {
          action: "stop",
          scope: "invocation",
          failures: 1,
          reason:
            kind === "empty-probe"
              ? "the empty interpreter probe was refused before launch"
              : "the timeout argument was invalid, so nothing was launched",
          operationKey: opKey,
        };
      }

      // Timeout: bounded operation-local recovery.
      const entry = operations.get(opKey) ?? {
        key: opKey,
        tool: tool ?? "shell",
        ...(workspaceId ? { workspaceId } : {}),
        failures: 0,
        timeouts: 0,
        recoverySuggestions: 0,
        exhausted: false,
        seenInputDigests: [],
      };
      const sameInput =
        !entry.lastInputDigest || !digest || entry.lastInputDigest === digest;
      const duplicate = entry.seenInputDigests.includes(digest);
      if (entry.exhausted) {
        const repairedInput =
          Boolean(digest) &&
          entry.lastInputDigest !== undefined &&
          entry.lastInputDigest !== digest;
        if (!repairedInput) {
          entry.failures += 1;
          entry.lastAt = now;
          touchOperation(entry);
          return {
            action: "stop",
            scope: "operation",
            failures: entry.failures,
            duplicate: true,
            exhausted: true,
            operationKey: opKey,
            reason:
              "recovery for this unchanged shell operation is exhausted; independent commands remain available",
            reasonCode: "operation-exhausted",
            ...(cleanup ? { cleanup } : {}),
          };
        }
        if (duplicate) {
          entry.failures += 1;
          entry.lastAt = now;
          touchOperation(entry);
          return {
            action: "stop",
            scope: "operation",
            failures: entry.failures,
            duplicate: true,
            exhausted: true,
            operationKey: opKey,
            reason:
              "this input state already exhausted recovery for the operation; no cycle renewal is allowed",
            reasonCode: "operation-input-cycle",
            ...(cleanup ? { cleanup } : {}),
          };
        }
        // Observed relevant input repair may reopen within authority/cycle
        // controls. New invocation/attempt IDs alone never reach this branch.
        entry.exhausted = false;
        entry.exhaustedReason = undefined;
        entry.timeouts = 0;
        entry.recoverySuggestions = 0;
        entry.lastInputDigest = digest;
        entry.seenInputDigests.push(digest);
        if (entry.seenInputDigests.length > MAX_SEEN_INPUTS) entry.seenInputDigests.shift();
      } else if (!sameInput && digest) {
        if (duplicate) {
          // A/B/A or repeated prior input is a cycle, not progress.
          entry.exhausted = true;
          entry.exhaustedReason = "input-state cycle";
          entry.failures += 1;
          entry.timeouts += 1;
          entry.lastAt = now;
          entry.lastInputDigest = digest;
          entry.cleanup = cleanup;
          touchOperation(entry);
          return {
            action: "stop",
            scope: "operation",
            failures: entry.failures,
            duplicate: true,
            exhausted: true,
            operationKey: opKey,
            reason:
              "this input state already failed for the operation; a repeated input cycle cannot renew recovery",
            reasonCode: "operation-input-cycle",
            ...(cleanup ? { cleanup } : {}),
          };
        }
        entry.timeouts = 0;
        entry.recoverySuggestions = 0;
        entry.exhausted = false;
        entry.exhaustedReason = undefined;
        entry.lastInputDigest = digest;
        entry.seenInputDigests.push(digest);
        if (entry.seenInputDigests.length > MAX_SEEN_INPUTS) entry.seenInputDigests.shift();
      } else if (digest && !entry.lastInputDigest) {
        entry.lastInputDigest = digest;
        if (!entry.seenInputDigests.includes(digest)) entry.seenInputDigests.push(digest);
      }

      entry.failures += 1;
      entry.timeouts += 1;
      entry.lastAt = now;
      const previousTimeout =
        Math.max(
          entry.lastTimeoutSeconds ?? 0,
          typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds)
            ? timeoutSeconds
            : 0,
          entry.suggestedTimeoutSeconds ?? 0,
        ) || DEFAULT_SHELL_TIMEOUT_SECONDS;
      entry.lastTimeoutSeconds = previousTimeout;
      if (cleanup) entry.cleanup = cleanup;
      if (workspaceId) entry.workspaceId = workspaceId;
      entry.tool = tool ?? entry.tool;
      const cap =
        typeof effectiveMax === "number" && Number.isFinite(effectiveMax)
          ? Math.min(effectiveMax, HARD_MAX_SHELL_TIMEOUT_SECONDS)
          : undefined;
      if (isTimeoutAtMax(previousTimeout, cap)) {
        entry.exhausted = true;
        entry.exhaustedReason = "timeout is already at the effective maximum";
        entry.suggestedTimeoutSeconds = undefined;
        touchOperation(entry);
        return {
          action: "stop",
          scope: "operation",
          failures: entry.failures,
          duplicate,
          exhausted: true,
          operationKey: opKey,
          timeoutSeconds: previousTimeout,
          reason:
            "the command timed out at the effective maximum timeout; no escalation is possible for this operation",
          reasonCode: "timeout-at-maximum",
          ...(cleanup ? { cleanup } : {}),
        };
      }
      if (entry.timeouts >= MAX_RECOVERY_SUGGESTIONS + 1) {
        // Initial failure + two recovery attempts already failed.
        entry.exhausted = true;
        entry.exhaustedReason = "bounded timeout recovery attempts exhausted";
        entry.suggestedTimeoutSeconds = undefined;
        touchOperation(entry);
        return {
          action: "stop",
          scope: "operation",
          failures: entry.failures,
          duplicate,
          exhausted: true,
          operationKey: opKey,
          timeoutSeconds: previousTimeout,
          reason:
            "this unchanged operation exhausted its two bounded timeout recovery attempts; independent commands remain available",
          reasonCode: "operation-exhausted",
          ...(cleanup ? { cleanup } : {}),
        };
      }
      const suggested = nextSuggestedTimeout(previousTimeout, cap);
      if (suggested === undefined) {
        entry.exhausted = true;
        entry.exhaustedReason = "no further timeout escalation is available";
        entry.suggestedTimeoutSeconds = undefined;
        touchOperation(entry);
        return {
          action: "stop",
          scope: "operation",
          failures: entry.failures,
          duplicate,
          exhausted: true,
          operationKey: opKey,
          timeoutSeconds: previousTimeout,
          reason:
            "no further timeout escalation is available for this operation; independent commands remain available",
          reasonCode: "timeout-no-escalation",
          ...(cleanup ? { cleanup } : {}),
        };
      }
      entry.recoverySuggestions += 1;
      entry.suggestedTimeoutSeconds = suggested;
      touchOperation(entry);
      return {
        action: "continue",
        scope: "operation",
        failures: entry.failures,
        duplicate,
        exhausted: false,
        operationKey: opKey,
        timeoutSeconds: previousTimeout,
        suggestedTimeoutSeconds: suggested,
        cleanup,
        reason:
          "the command hit the enforced deadline; do not replay blindly. Reconcile cleanup/partial state, then a justified bounded retry may use the suggested timeout",
      };
    },

    operationState(operationKey) {
      const entry = operations.get(operationKey);
      return entry
        ? { ...entry, seenInputDigests: [...entry.seenInputDigests] }
        : undefined;
    },

    isOperationExhausted(operationKey, inputDigest) {
      const entry = operations.get(operationKey);
      if (!entry || !entry.exhausted) return false;
      if (!inputDigest || !entry.lastInputDigest) return true;
      return entry.lastInputDigest === inputDigest;
    },

    operations: () =>
      [...operations.values()].map((entry) => ({
        ...entry,
        seenInputDigests: [...entry.seenInputDigests],
      })),

    quarantine({
      reason,
      command,
      at,
      workspaceId,
      provenance,
      scope,
      migratableReliability,
    }) {
      const commandHash =
        command === undefined ? undefined : shellCommandDigest(command);
      const knownReliability =
        migratableReliability ??
        /same shell command failed again|second shell-guard failure|repeated shell failure/i.test(
          reason,
        );
      this.addRestriction({
        provenance: provenance ?? "legacy-unknown",
        reason,
        scope: scope ?? (commandHash ? "operation" : "capability"),
        ...(workspaceId ? { workspaceId } : {}),
        ...(commandHash ? { commandHash } : {}),
        ...(typeof at === "number" ? { at } : {}),
        ...(knownReliability ? { migratableReliability: true } : {}),
      });
    },

    reset() {
      // Only eligible recovery history is cleared. Restrictions (authorization,
      // inherited permissions, cleanup hazards, legacy unknown) remain.
      operations.clear();
      failures = [];
    },

    snapshot() {
      const exhausted = [...operations.values()]
        .filter((entry) => entry.exhausted)
        .map((entry) => entry.key);
      const snapshot: {
        failures: number;
        stopped: boolean;
        stoppedReason?: string;
        kinds: ShellGuardFailureKind[];
        operations: number;
        exhaustedOperations: string[];
        restrictions: number;
        cleanup: CleanupState[];
        resolutions?: number;
      } = {
        failures: failures.length,
        stopped: restrictions.length > 0,
        kinds: failures.slice(-50).map((f) => f.kind),
        operations: operations.size,
        exhaustedOperations: exhausted.slice(0, 20),
        restrictions: restrictions.length,
        cleanup: [...operations.values()]
          .map((entry) => entry.cleanup)
          .filter((c): c is CleanupState => c !== undefined)
          .slice(-20),
      };
      if (restrictions.length > 0) snapshot.stoppedReason = restrictions[0]!.reason;
      snapshot.resolutions = resolvedHazards.length;
      return snapshot;
    },

    exportState(workspaceId, now) {
      return {
        version: 3,
        workspaceId,
        restrictions: restrictions
          .filter((r) => !r.workspaceId || r.workspaceId === workspaceId)
          .map((r) => ({ ...r })),
        operations: [...operations.values()]
          .filter((entry) => !entry.workspaceId || entry.workspaceId === workspaceId)
          .map((entry) => ({ ...entry, seenInputDigests: [...entry.seenInputDigests] })),
        resolutions: resolvedHazards.map((r) => ({ ...r })),
        restrictionWatermark: restrictionSeq,
        savedAt: typeof now === "number" ? now : Date.now(),
      };
    },

    restoreState(state, workspaceId) {
      if (!state || typeof state !== "object") return;
      const raw = state as any;
      if (
        (raw.version !== 2 && raw.version !== 3) ||
        typeof workspaceId !== "string" ||
        !workspaceId
      ) {
        return;
      }
      // Scope restore to this workspace; foreign or malformed records are
      // ignored (never permissions, never cross-workspace history).
      if (raw.workspaceId !== workspaceId) return;
      // v3: hydrate durable resolution records FIRST, so a restriction that
      // was already resolved anywhere cannot be resurrected by this (possibly
      // stale) snapshot. Resolutions are additive and never expire.
      if (raw.version === 3) {
        this.adoptResolutions(raw.resolutions);
        if (
          typeof raw.restrictionWatermark === "number" &&
          Number.isFinite(raw.restrictionWatermark) &&
          raw.restrictionWatermark > restrictionSeq
        ) {
          restrictionSeq = Math.trunc(raw.restrictionWatermark);
        }
      }
      if (Array.isArray(raw.restrictions)) {
        for (const item of raw.restrictions.slice(0, MAX_RESTRICTIONS)) {
          if (!item || typeof item !== "object") continue;
          const provenance = item.provenance;
          if (
            provenance !== "authorization" &&
            provenance !== "inherited-authorization" &&
            provenance !== "executor-health" &&
            provenance !== "unconfirmed-cleanup" &&
            provenance !== "legacy-unknown"
          ) {
            continue;
          }
          if (item.workspaceId && item.workspaceId !== workspaceId) continue;
          if (typeof item.reason !== "string" || !item.reason) continue;
          this.addRestriction({
            ...(typeof item.id === "string" ? { id: item.id } : {}),
            provenance,
            reason: item.reason,
            scope:
              item.scope === "operation" ||
              item.scope === "capability" ||
              item.scope === "workspace" ||
              item.scope === "resource"
                ? item.scope
                : "capability",
            ...(typeof item.workspaceId === "string"
              ? { workspaceId: item.workspaceId }
              : { workspaceId }),
            ...(typeof item.shellFamily === "string"
              ? { shellFamily: item.shellFamily }
              : {}),
            ...(typeof item.operationKey === "string"
              ? { operationKey: item.operationKey }
              : {}),
            ...(typeof item.commandHash === "string"
              ? { commandHash: item.commandHash }
              : {}),
            ...(typeof item.at === "number" ? { at: item.at } : {}),
            ...(item.migratableReliability === true
              ? { migratableReliability: true }
              : {}),
            ...(typeof item.invocationId === "string"
              ? { invocationId: item.invocationId }
              : {}),
            ...(typeof item.executionId === "string"
              ? { executionId: item.executionId }
              : {}),
            ...(typeof item.sessionId === "string"
              ? { sessionId: item.sessionId }
              : {}),
            ...(typeof item.supervisorRef === "string"
              ? { supervisorRef: item.supervisorRef }
              : {}),
            origin:
              item.origin === "inherited"
                ? "inherited"
                : item.origin === "legacy" ||
                    typeof item.invocationId !== "string"
                  ? "legacy"
                  : "restored",
          });
        }
      }
      if (Array.isArray(raw.operations)) {
        for (const item of raw.operations.slice(0, MAX_OPERATION_HISTORY)) {
          const restored = restoreOperation(item);
          if (!restored) continue;
          if (restored.workspaceId && restored.workspaceId !== workspaceId) continue;
          touchOperation({
            ...restored,
            workspaceId: restored.workspaceId ?? workspaceId,
          });
        }
      }
    },
  };
}

/** True only for the old request-wide two-strike reliability latch. */
export function isLegacyReliabilityQuarantineReason(reason: unknown): boolean {
  if (typeof reason !== "string") return false;
  return /same shell command failed again|second shell-guard failure|repeated shell failure/i.test(
    reason,
  );
}

/**
 * Restore/migrate an old `shellQuarantine` record.
 *
 * Unknown-origin records stay restricted (`legacy-unknown`). A positively
 * identified old two-strike reliability latch may only be retired after
 * cleanup reconciliation evidence is supplied; absent evidence it remains
 * restricted and marked migratable. Explicit authorization is never
 * reinterpreted as a reliability latch.
 */
export function restoreLegacyShellQuarantine(
  guard: ShellGuardRecovery,
  input: {
    reason: string;
    commandHash?: string;
    at?: number;
    workspaceId?: string;
    provenance?: ShellRestrictionProvenance;
    migratableReliability?: boolean;
    cleanupReconciled?: boolean;
  },
): { migrated: boolean; restriction?: ShellRestriction } {
  if (
    input.provenance === "authorization" ||
    input.provenance === "inherited-authorization"
  ) {
    const restriction = guard.addRestriction({
      provenance: input.provenance,
      reason: input.reason,
      scope: "capability",
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.commandHash ? { commandHash: input.commandHash } : {}),
      at: input.at,
    });
    return { migrated: false, restriction };
  }
  const reliability =
    input.migratableReliability === true ||
    isLegacyReliabilityQuarantineReason(input.reason);
  if (reliability && input.cleanupReconciled === true) {
    // The old two-strike latch was reliability-only and cleanup has been
    // reconciled. Do not silently carry a global prohibition across.
    return { migrated: true };
  }
  const restriction = guard.addRestriction({
    provenance: input.provenance ?? "legacy-unknown",
    reason: input.reason,
    scope: "capability",
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.commandHash ? { commandHash: input.commandHash } : {}),
    at: input.at,
    ...(reliability ? { migratableReliability: true } : {}),
  });
  return { migrated: false, restriction };
}

/** Guidance appended to a shell result after a guard failure. */
export function shellFailureGuidance(
  kind: ShellGuardFailureKind,
  decision: ShellGuardDecision,
): string {
  if (decision.scope === "invocation") {
    const what =
      kind === "invalid-timeout"
        ? "The shell timeout value was invalid, so nothing ran."
        : "The empty interpreter probe was refused before launch.";
    return [
      "",
      "",
      `[shell guard: ${what} No shell capability was disabled; fix this invocation.]`,
      "Do not replay the same invalid invocation. Run a valid bounded command instead.",
    ].join("\n");
  }
  if (decision.action === "stop") {
    return [
      "",
      "",
      `[shell guard: this operation is exhausted (${decision.reasonCode ?? decision.reason}).]`,
      "Independent shell commands remain available. Do not replay or repeat this unchanged operation; inspect partial effects, change the approach or relevant inputs, or report the exact blocker.",
      "Do not mark a shell-dependent obligation passed; this refusal is not a verification receipt.",
    ].join("\n");
  }
  if (kind === "timeout") {
    const suggested =
      typeof decision.suggestedTimeoutSeconds === "number"
        ? ` A justified bounded retry after reconciling cleanup and partial state may use timeout ${decision.suggestedTimeoutSeconds}s (advisory only; never blindly replay consequential actions).`
        : "";
    const cleanup = decision.cleanup ? ` Cleanup state: ${decision.cleanup}.` : "";
    return [
      "",
      "",
      `[shell guard: the command hit the enforced deadline and was cancelled.${cleanup} It may have produced partial effects and partial output; Do not replay it blindly.${suggested}]`,
      "Independent diagnostic commands remain available. Inspect partial state first; timeout escalation is not implementation progress.",
    ].join("\n");
  }
  return [
    "",
    "",
    `[shell guard: ${decision.reason}.]`,
    "Do not replay it unchanged; use a different, bounded approach. Independent shell commands remain available.",
  ].join("\n");
}

/**
 * Narrow compatibility classifier for Pi's native deadline message. A generic
 * abort (user Esc) and unrelated errors must not consume the guard budget.
 */
export function classifyShellFailureText(
  text: unknown,
): ShellGuardFailureKind | undefined {
  if (typeof text !== "string") return undefined;
  if (/Command exited with code \d+/.test(text)) return undefined;
  if (/Command timed out after \d+(?:\.\d+)? seconds/.test(text)) {
    return "timeout";
  }
  return undefined;
}

/** The recovery failure budget is operation-scoped, not request-wide. */
export const SHELL_GUARD_AUDIT_ENTRY = "workflow-shell-guard";
