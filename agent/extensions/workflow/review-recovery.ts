/**
 * Review Mode — provider recovery classification.
 *
 * The SDK already owns the retryable-provider-error table
 * (`isRetryableAssistantError`). Reusing it keeps Review Mode aligned with the
 * agent's own retry policy instead of maintaining a second regex that drifts
 * when a gateway adds a new transient-error spelling.
 *
 * Same-model retries are the child SDK's job (`workflow.reviewMode.providerRetries`);
 * this module decides only whether the NEXT MODEL is worth trying. A quota or
 * billing exhaustion is non-retryable for the same model but is exactly the
 * case where another provider/model can succeed, so it is model-switch-worthy.
 *
 * A few failures are explicitly not recoverable by switching models:
 * user aborts, missing auth, model-not-found, invalid requests and context
 * overflow (the latter can be a different, larger-context model, but it is not
 * a stream cut and must not loop through the fallback chain).
 */

import {
  isRetryableAssistantError,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { isAbortStopText } from "./review.ts";
import type { ReviewFailureKind } from "./review.ts";

const NON_RECOVERABLE_PATTERNS: readonly RegExp[] = [
  /\bno api key\b/i,
  /\bmodel\b.*\bnot\b.*\bfound\b/i,
  /\binvalid[_\s-]?request\b/i,
  /\bcontext\b.*\b(?:overflow|too long|window exceeded)\b/i,
  /\bprompt\b.*\btoo long\b/i,
];

/**
 * Quota/account/billing exhaustion. These are the SDK's NON-retryable limit
 * spellings (`pi-ai` retry table) plus the subscription-sharing codes. They
 * must NOT be retried on the same model, but they are the strongest reason to
 * try the next model in the chain.
 */
const QUOTA_LIMIT_PATTERNS: readonly RegExp[] = [
  /GoUsageLimitError/i,
  /FreeUsageLimitError/i,
  /Monthly usage limit reached/i,
  /available balance/i,
  /insufficient_quota/i,
  /out of budget/i,
  /quota exceeded/i,
  /\bbilling\b/i,
  /subscription_sharing_usage_limit_exceeded/i,
  /subscription_sharing_workplace_individual_usage_limit_exceeded/i,
  /"code"\s*:\s*"?1308(?![0-9])/i,
];

/**
 * True when the failure is a quota/account/billing limit (non-retryable on the
 * same model, but worth switching models). Aborts and the deterministic
 * request/auth/model errors stay non-recoverable even if they mention a limit.
 */
export function isQuotaLimit(message: string | undefined): boolean {
  const text = String(message ?? "").trim();
  if (!text) return false;
  if (isAbortStopText(text)) return false;
  if (NON_RECOVERABLE_PATTERNS.some((pattern) => pattern.test(text))) {
    return false;
  }
  return QUOTA_LIMIT_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * True when the failure is worth trying the NEXT model. The SDK's transient
 * set is reused for stream cuts/overloads; quota exhaustion is added because a
 * different provider/account can succeed where this one cannot.
 */
export function isModelSwitchWorthyFailure(
  message: string | undefined,
): boolean {
  return isRecoverableProviderFailure(message) || isQuotaLimit(message);
}

function asAssistantError(message: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "reviewer",
    model: "reviewer",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  } as unknown as AssistantMessage;
}

/**
 * True when the reviewer's failed run is a transient provider/transport failure
 * worth another model. Delegates the transient table to the SDK; only the
 * deterministic non-recoverable shapes above short-circuit it.
 */
export function isRecoverableProviderFailure(message: string | undefined): boolean {
  const text = String(message ?? "").trim();
  if (!text) return false;
  // One abort table for the whole extension: a host cancellation, a cancelled
  // backoff or a provider-side abort is never worth another model.
  if (isAbortStopText(text)) return false;
  if (NON_RECOVERABLE_PATTERNS.some((pattern) => pattern.test(text))) return false;
  try {
    return isRetryableAssistantError(asAssistantError(text));
  } catch {
    return false;
  }
}

/**
 * Classify a failed review round for durable provenance. A missing verdict is
 * an infrastructure failure; this never invents a content judgement.
 */
export function classifyReviewFailureKind(
  reason: string,
  hasProviderError: boolean,
): ReviewFailureKind {
  const text = String(reason ?? "");
  if (/did not finish within/i.test(text)) return "timeout";
  if (/produced no event/i.test(text)) return "stalled";
  if (/^aborted|aborted before start|startup cancelled/i.test(text)) {
    return "aborted";
  }
  if (/shell guard/i.test(text)) return "shell_guard";
  if (
    /no reviewer model|reviewer session unavailable|no plan path|failed to start|no usable auth|not in the model registry|reviewer tools are not active|could not load the pi sdk|cannot host the|required review|review was skipped|did not produce a verdict/i.test(
      text,
    )
  ) {
    return "bootstrap";
  }
  if (hasProviderError || /provider failed|could not prompt/i.test(text)) {
    return "provider";
  }
  return "unknown";
}

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bAuthorization\s*:\s*Bearer\s+[^\s,;]+/gi, "Authorization: Bearer [redacted]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]"],
  [
    /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password|credential|x-auth-token|x-api-key)\b\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1=[redacted]",
  ],
  [/\bsk-[A-Za-z0-9_-]{6,}\b/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{8,}\b/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[redacted]"],
];

/**
 * Sanitize and bound a runtime/provider error before it is stored or shown.
 * Collapses multiline payloads and removes common credential shapes (headers,
 * bearer tokens, key assignments and known token prefixes). Never throws.
 */
export function sanitizeReviewErrorText(
  input: unknown,
  max: number = 1_000,
): string {
  const raw =
    input instanceof Error
      ? input.message
      : typeof input === "string"
        ? input
        : input === undefined || input === null
          ? ""
          : String(input);
  let text = raw.replace(/\r\n?/g, "\n");
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    try {
      text = text.replace(pattern, replacement);
    } catch {
      /* a malformed diagnostic must never break its own sanitizer */
    }
  }
  text = text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cap = Math.max(1, Math.trunc(max));
  return text.length <= cap ? text : `${text.slice(0, cap - 1).trimEnd()}…`;
}
