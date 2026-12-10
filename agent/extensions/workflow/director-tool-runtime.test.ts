/**
 * Workflow Extension — Director tool input validation tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { validateDirectorToolInput } from "./director-tool-runtime.ts";

test("director_start normalizes milestone text and notes", () => {
  const result = validateDirectorToolInput("director_start", {
    milestones: [{ text: "  One  ", notes: " done when green " }],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.value.milestones, [
      { text: "One", notes: "done when green" },
    ]);
  }
});

test("director_start refuses an empty milestone list", () => {
  const result = validateDirectorToolInput("director_start", {
    milestones: [],
  });
  assert.equal(result.ok, false);
});

test("director_answer requires at least one non-empty answer", () => {
  assert.equal(
    validateDirectorToolInput("director_answer", { answers: [] }).ok,
    false,
  );
  assert.equal(
    validateDirectorToolInput("director_answer", { answers: ["  "] }).ok,
    false,
  );
  const ok = validateDirectorToolInput("director_answer", {
    questionId: "q-1",
    answers: ["SQLite"],
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.value.questionId, "q-1");
    assert.deepEqual(ok.value.answers, ["SQLite"]);
  }
});

test("destructive tools require their reason/notes", () => {
  assert.equal(validateDirectorToolInput("director_feedback", {}).ok, false);
  assert.equal(validateDirectorToolInput("director_skip", {}).ok, false);
  assert.equal(validateDirectorToolInput("director_abort", {}).ok, false);
  assert.equal(
    validateDirectorToolInput("director_skip", { reason: "blocked" }).ok,
    true,
  );
});

test("read-only/approval tools accept an empty object", () => {
  for (const name of [
    "director_dispatch",
    "director_approve",
    "director_status",
    "director_review",
  ] as const) {
    assert.equal(validateDirectorToolInput(name, {}).ok, true, name);
  }
});
