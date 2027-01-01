/**
 * Workflow Extension — Director tool input validation tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createDirectorToolRuntime,
  validateDirectorToolInput,
  type DirectorToolPorts,
} from "./director-tool-runtime.ts";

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

test("in-flight Director calls coalesce identical requests and conflict on different instructions", async () => {
  let release: (() => void) | undefined;
  let releaseRetry: (() => void) | undefined;
  let dispatches = 0;
  let retries = 0;
  const ports: DirectorToolPorts = {
    eligibility: () => undefined,
    start: async () => ({ ok: true, text: "started" }),
    dispatch: async () => {
      dispatches += 1;
      await new Promise<void>((resolve) => { release = resolve; });
      return { ok: true, text: "admitted", details: { turnToken: "t1" } };
    },
    answer: async () => ({ ok: true, text: "ok" }),
    feedback: async () => ({ ok: true, text: "ok" }),
    approve: async () => ({ ok: true, text: "ok" }),
    accept: async () => ({ ok: true, text: "ok" }),
    status: () => ({ ok: true, text: "idle" }),
    review: async () => ({ ok: true, text: "ok" }),
    delegateReview: async () => ({ ok: true, text: "ok" }),
    reviseRoadmap: async () => ({ ok: true, text: "ok" }),
    resume: async () => ({ ok: true, text: "ok" }),
    retry: async () => {
      retries += 1;
      await new Promise<void>((resolve) => { releaseRetry = resolve; });
      return { ok: true, text: "reset" };
    },
    skip: async () => ({ ok: true, text: "ok" }),
    abort: async () => ({ ok: true, text: "ok" }),
    steer: async () => ({ ok: true, text: "ok" }),
  };
  const runtime = createDirectorToolRuntime(ports);
  const first = runtime.call("director_dispatch", {});
  const duplicate = runtime.call("director_dispatch", {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  release?.();
  const [a, b] = await Promise.all([first, duplicate]);
  assert.equal(dispatches, 1, "one admission only");
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.match(b.text, /coalesced into director_dispatch#1/);
  assert.equal((b.details as { coalesced?: boolean }).coalesced, true);

  const retryA = runtime.call("director_retry", { instructions: "fix A" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const retryB = await runtime.call("director_retry", { instructions: "fix B" });
  assert.equal(retryB.ok, false);
  assert.equal(retryB.code, "duplicate_conflict");
  releaseRetry?.();
  assert.equal((await retryA).ok, true);
  assert.equal(retries, 1, "conflicting call charged no second effect");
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
