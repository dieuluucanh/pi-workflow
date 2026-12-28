/**
 * Review failure provenance: the 429/quota, timeout, stall and bootstrap
 * classes must never be mistaken for a content rejection.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  classifyReviewFailureKind,
  isModelSwitchWorthyFailure,
  isQuotaLimit,
  isRecoverableProviderFailure,
} from "./review-recovery.ts";

test("review recovery: quota/429 is a provider failure and is not retryable", () => {
  assert.equal(
    classifyReviewFailureKind(
      "the reviewer's provider failed after 0 retry attempt(s) on opencode-go/deepseek-v4.1-flash (max): 429: {\"type\":\"GoUsageLimitError\"}",
      true,
    ),
    "provider",
  );
  assert.equal(
    isRecoverableProviderFailure(
      '429: {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly)"}',
    ),
    false,
  );
  assert.equal(isRecoverableProviderFailure("no api key found"), false);
});

test("review recovery: timeout, stall, abort and bootstrap are distinct kinds", () => {
  assert.equal(
    classifyReviewFailureKind(
      "the reviewer did not finish within 300s and submitted no plan",
      false,
    ),
    "timeout",
  );
  assert.equal(
    classifyReviewFailureKind(
      "the reviewer produced no event for 180s on command-code/deepseek",
      false,
    ),
    "stalled",
  );
  assert.equal(classifyReviewFailureKind("aborted before start", false), "aborted");
  assert.equal(
    classifyReviewFailureKind("no reviewer model configured", false),
    "bootstrap",
  );
  assert.equal(classifyReviewFailureKind("something unexpected", false), "unknown");
});

test("review recovery: a transient transport failure is retryable", () => {
  assert.equal(isRecoverableProviderFailure("overloaded"), true);
  assert.equal(isRecoverableProviderFailure("connection refused"), true);
  assert.equal(isRecoverableProviderFailure("stream ended without a response"), true);
});

test("review recovery: every quota spelling is model-switch-worthy", () => {
  const quota = [
    '429: {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly, resets in 12d)"}',
    '{"type":"FreeUsageLimitError"}',
    "Monthly usage limit reached",
    "available balance",
    "insufficient_quota",
    "out of budget",
    "quota exceeded",
    "billing hard limit reached",
    "subscription_sharing_usage_limit_exceeded",
    "subscription_sharing_workplace_individual_usage_limit_exceeded",
    '{"code": 1308}',
  ];
  for (const text of quota) {
    assert.equal(isQuotaLimit(text), true, text);
    assert.equal(isModelSwitchWorthyFailure(text), true, text);
  }
  assert.equal(
    isRecoverableProviderFailure(
      '429: {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly)"}',
    ),
    false,
    "a quota error is not retryable on the same model",
  );
  assert.equal(isModelSwitchWorthyFailure("overloaded"), true);
});

test("review recovery: aborts and deterministic request errors never advance", () => {
  for (const text of [
    "aborted by user",
    "no api key found",
    "model x not found",
    "invalid_request_error",
    "context window exceeded",
    "prompt too long",
  ]) {
    assert.equal(isQuotaLimit(text), false, text);
    assert.equal(isModelSwitchWorthyFailure(text), false, text);
  }
});


test("missing registration is bootstrap and sanitize removes secrets/multiline", async () => {
  const { sanitizeReviewErrorText } = await import("./review-recovery.ts");
  assert.equal(
    classifyReviewFailureKind(
      "reviewer model command-code/deepseek is not in the model registry — run /role set reviewer",
      false,
    ),
    "bootstrap",
  );
  assert.equal(
    classifyReviewFailureKind("the reviewer session has no usable auth for provider x", false),
    "bootstrap",
  );
  assert.equal(classifyReviewFailureKind("shell guard stopped the review: x", false), "shell_guard");
  const safe = sanitizeReviewErrorText(
    "Authorization: Bearer sk-secret-123456\nX-Api-Key: abc123\nline two",
  );
  assert.equal(/sk-secret|abc123|\n/.test(safe), false);
  assert.match(safe, /\[redacted\]/);
});
