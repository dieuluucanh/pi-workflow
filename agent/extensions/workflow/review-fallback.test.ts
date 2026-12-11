/**
 * Derived review fallback composition.
 *
 * The primary reviewer is resolved through the effective (profile-overlaid)
 * roles; this helper must use the same effective roles for the recovery chain
 * instead of resurrecting base roles.json models. It returns only the derived
 * list; `buildReviewerAttempts` still owns the base + explicit ordering.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { buildReviewerAttempts, reviewFallbackModels } from "./review.ts";

const COMMAND_CODE = "command-code";
const COMMAND_MODEL = "deepseek/deepseek-v4.1-flash";

test("a profile that pins every role to one provider collapses to one attempt", () => {
  const list = reviewFallbackModels({
    parentModel: {
      provider: COMMAND_CODE,
      id: COMMAND_MODEL,
      thinking: "high",
      source: "parent",
    },
    reviewerRole: {
      provider: COMMAND_CODE,
      id: COMMAND_MODEL,
      thinking: "max",
      source: "profile:CommandCode",
    },
    plannerRole: {
      provider: COMMAND_CODE,
      id: COMMAND_MODEL,
      thinking: "max",
      source: "profile:CommandCode",
    },
  });
  assert.deepEqual(list, [
    {
      provider: COMMAND_CODE,
      id: COMMAND_MODEL,
      thinking: "high",
      source: "parent",
    },
  ]);
});

test("a mixed profile keeps the effective planner source", () => {
  const list = reviewFallbackModels({
    parentModel: {
      provider: COMMAND_CODE,
      id: COMMAND_MODEL,
      thinking: "high",
      source: "parent",
    },
    reviewerRole: {
      provider: COMMAND_CODE,
      id: COMMAND_MODEL,
      thinking: "max",
      source: "profile:CommandCode",
    },
    plannerRole: {
      provider: "openai-codex",
      id: "gpt-6.2-sol",
      thinking: "xhigh",
      source: "role:planner",
    },
  });
  assert.deepEqual(list, [
    {
      provider: COMMAND_CODE,
      id: COMMAND_MODEL,
      thinking: "high",
      source: "parent",
    },
    {
      provider: "openai-codex",
      id: "gpt-6.2-sol",
      thinking: "xhigh",
      source: "role:planner",
    },
  ]);
});

test("clampThinking receives each candidate and its result is kept", () => {
  const seen: string[] = [];
  const list = reviewFallbackModels({
    reviewerRole: {
      provider: "p",
      id: "reviewer",
      thinking: "max",
      source: "role:reviewer",
    },
    plannerRole: {
      provider: "p",
      id: "planner",
      thinking: "xhigh",
      source: "role:planner",
    },
    clampThinking: (model) => {
      seen.push(`${model.provider}/${model.id}`);
      return "low";
    },
  });
  assert.deepEqual(seen, ["p/reviewer", "p/planner"]);
  assert.deepEqual(
    list.map((model) => model.thinking),
    ["low", "low"],
  );
});

test("buildReviewerAttempts keeps the explicit fallback and dedupes", () => {
  const attempts = buildReviewerAttempts({
    base: {
      provider: COMMAND_CODE,
      id: COMMAND_MODEL,
      thinking: "max",
      source: "profile:CommandCode",
    },
    explicitFallback: {
      provider: "opencode-go",
      id: "deepseek-v4.1-flash",
      thinking: "max",
      source: "explicit",
    },
    fallbacks: [
      {
        provider: COMMAND_CODE,
        id: COMMAND_MODEL,
        thinking: "high",
        source: "parent",
      },
      {
        provider: "openai-codex",
        id: "gpt-6.2-sol",
        thinking: "xhigh",
        source: "role:planner",
      },
    ],
  });
  assert.deepEqual(
    attempts.map((model) => `${model.provider}/${model.id} (${model.source})`),
    [
      `${COMMAND_CODE}/${COMMAND_MODEL} (profile:CommandCode)`,
      "opencode-go/deepseek-v4.1-flash (explicit)",
      "openai-codex/gpt-6.2-sol (role:planner)",
    ],
  );
});
