/**
 * Review failure provenance: the 429/quota, timeout, stall and bootstrap
 * classes must never be mistaken for a content rejection.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  classifyReviewFailureKind,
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
