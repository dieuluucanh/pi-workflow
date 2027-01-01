/**
 * Workflow Extension — Director failure classification.
 *
 * One pure classifier shared by the Director settlement path, the recovery
 * projection and the root stale-bundle watch. It only describes a failure; it
 * never retries, pauses or mutates a run.
 *
 * The quota vocabulary is the Review Mode predicate (`isQuotaLimit`) so both
 * modes agree on what "the provider is exhausted" means. Everything else stays
 * local: a bare 429 is transient, a missing content-hashed host chunk is not.
 */

import { isQuotaLimit } from "./review-recovery.ts";

export type DirectorFailureKind =
  | "quota"
  | "auth"
  | "model_missing"
  | "host_bundle_stale"
  | "context_overflow"
  | "output_limit"
  | "transient"
  | "protocol"
  | "unknown";

export interface DirectorFailureClassification {
  kind: DirectorFailureKind;
  /** A same-child retry may succeed (transient provider/network failures). */
  retryable: boolean;
  /** Only a fresh Pi process can repair this (stale host bundle). */
  requiresRestart: boolean;
  /** One short operator action, e.g. "switch profile, then /director resume". */
  resumeHint: string;
  /** Why the action is needed, including the named chunks when known. */
  operatorHint: string;
}

export interface DirectorFailureInput {
  message?: string;
  stopReason?: string;
  /** A typed settlement code (`no_report`, `tracking_lost`, ...). */
  code?: string;
}

const AUTH_PATTERNS: readonly RegExp[] = [
  /\b401\b/,
  /\b403\b/,
  /unauthorized/i,
  /forbidden/i,
  /invalid[ _-]?api[ _-]?key/i,
  /incorrect api key/i,
  /missing api key/i,
  /no api key/i,
  /authentication (failed|error)/i,
  /permission denied/i,
];

const MODEL_MISSING_PATTERNS: readonly RegExp[] = [
  /model[^\n]{0,80}(not found|does not exist|unknown|unavailable)/i,
  /unknown model/i,
  /no such model/i,
  /model_not_found/i,
  /\b404\b[^\n]{0,80}model/i,
];

const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /context[ _-]?length[ _-]?exceeded/i,
  /maximum context/i,
  /context window/i,
  /too many tokens/i,
  /token limit exceeded/i,
  /prompt is too long/i,
];

const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /\b(429|500|502|503|504)\b/,
  /rate[ _-]?limit/i,
  /overloaded/i,
  /temporarily unavailable/i,
  /service unavailable/i,
  /ECONNRESET/,
  /ECONNREFUSED/,
  /ETIMEDOUT/,
  /ENOTFOUND/,
  /EAI_AGAIN/,
  /fetch failed/i,
  /network error/i,
  /\btimed? ?out\b/i,
  /socket hang up/i,
  /stream (closed|error)/i,
];

const PROTOCOL_CODES: readonly RegExp[] = [
  /no_report/,
  /stale_settlement/,
  /tracking_lost/,
  /malformed/,
  /unbound/,
  /legacy/,
  /unsupported/,
  /wrong_/,
  /duplicate_turn/,
  /child_failed/,
  /^state$/,
];

function firstMatch(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/** Quota spellings the Review predicate does not carry yet (weekly/plan limits). */
const EXTRA_QUOTA_PATTERNS: readonly RegExp[] = [
  /usage limit/i,
  /plan limit/i,
  /limit resets? at/i,
];

/**
 * True when a module-resolution error names a content-hashed chunk of the
 * installed Pi host bundle. That shape means the running process loaded an
 * older bundle than the one now on disk: no in-process retry can repair it.
 */
export function isStaleHostBundleError(message: string | undefined): boolean {
  const text = message ?? "";
  if (
    !/Cannot find module|ERR_MODULE_NOT_FOUND|Failed to resolve module/i.test(
      text,
    )
  ) {
    return false;
  }
  if (!/pi-coding-agent/i.test(text)) return false;
  return /[\\/](dist|bundle)[\\/]/i.test(text) && /[\\/]chunks[\\/]/i.test(text);
}

/** The chunk names in a stale-bundle error, for a bounded operator message. */
export function staleHostBundleChunks(
  message: string | undefined,
): { missing?: string; importedFrom?: string } {
  const text = message ?? "";
  if (!isStaleHostBundleError(text)) return {};
  const missing = /Cannot find module '([^']+)'/.exec(text)?.[1];
  const importedFrom = /imported from ([^\s'"]+)/.exec(text)?.[1];
  const name = (value: string | undefined): string | undefined => {
    if (!value) return undefined;
    const parts = value.split(/[\\/]/);
    return parts[parts.length - 1] || undefined;
  };
  return {
    ...(name(missing) === undefined ? {} : { missing: name(missing) }),
    ...(name(importedFrom) === undefined
      ? {}
      : { importedFrom: name(importedFrom) }),
  };
}

/** Classify one failure message/code. Pure and total. */
export function classifyDirectorFailure(
  input: DirectorFailureInput,
): DirectorFailureClassification {
  const text = `${input.message ?? ""}`.trim();
  const code = `${input.code ?? ""}`.trim();

  if (isStaleHostBundleError(text)) {
    const chunks = staleHostBundleChunks(text);
    const named =
      chunks.missing === undefined
        ? ""
        : ` Missing chunk: ${chunks.missing}${
            chunks.importedFrom === undefined
              ? ""
              : ` (imported from ${chunks.importedFrom})`
          }.`;
    return {
      kind: "host_bundle_stale",
      retryable: false,
      requiresRestart: true,
      resumeHint: "Restart Pi, then run /director resume.",
      operatorHint: `Pi's running process is using a stale bundle after an update.${named} A provider/model switch cannot repair it.`,
    };
  }
  if (isQuotaLimit(text) || firstMatch(EXTRA_QUOTA_PATTERNS, text)) {
    return {
      kind: "quota",
      retryable: false,
      requiresRestart: false,
      resumeHint:
        "Switch to a healthy profile/model, then run /director resume.",
      operatorHint:
        "The provider quota for this model is exhausted; retrying the same model cannot succeed.",
    };
  }
  if (firstMatch(AUTH_PATTERNS, text)) {
    return {
      kind: "auth",
      retryable: false,
      requiresRestart: false,
      resumeHint:
        "Fix the provider credentials or switch profile, then run /director resume.",
      operatorHint: "The provider refused the credentials.",
    };
  }
  if (firstMatch(MODEL_MISSING_PATTERNS, text)) {
    return {
      kind: "model_missing",
      retryable: false,
      requiresRestart: false,
      resumeHint:
        "Set an available model for the role (/role set or /profile), then run /director resume.",
      operatorHint: "The selected model is not in the provider catalogue.",
    };
  }
  if (firstMatch(CONTEXT_OVERFLOW_PATTERNS, text)) {
    return {
      kind: "context_overflow",
      retryable: false,
      requiresRestart: false,
      resumeHint: "Compact or narrow the task, then run /director retry.",
      operatorHint: "The child context exceeds the model window.",
    };
  }
  if (input.stopReason === "length") {
    return {
      kind: "output_limit",
      retryable: true,
      requiresRestart: false,
      resumeHint:
        "Continue the same child with a smaller next task; a second cutoff pauses for /director resume.",
      operatorHint: "The model hit its per-turn output token limit.",
    };
  }
  if (firstMatch(TRANSIENT_PATTERNS, text)) {
    return {
      kind: "transient",
      retryable: true,
      requiresRestart: false,
      resumeHint:
        "Retry when the provider recovers; /director resume continues the same child.",
      operatorHint: "A transient provider or network failure.",
    };
  }
  if (code !== "" && firstMatch(PROTOCOL_CODES, code)) {
    return {
      kind: "protocol",
      retryable: false,
      requiresRestart: false,
      resumeHint: "Inspect /director status, then run /director retry.",
      operatorHint: `The child did not produce a usable settlement (${code}).`,
    };
  }
  if (code !== "" && firstMatch(PROTOCOL_CODES, text)) {
    return {
      kind: "protocol",
      retryable: false,
      requiresRestart: false,
      resumeHint: "Inspect /director status, then run /director retry.",
      operatorHint: "The child did not produce a usable settlement.",
    };
  }
  return {
    kind: "unknown",
    retryable: false,
    requiresRestart: false,
    resumeHint: "Inspect /director status, then /director resume or retry.",
    operatorHint:
      text === "" ? "The child failed without a message." : text.slice(0, 300),
  };
}
