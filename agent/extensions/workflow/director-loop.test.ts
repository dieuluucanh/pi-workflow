/**
 * Workflow Extension — Director tool runtime loop tests.
 *
 * The runtime routes each tool to an injected port after validation and the
 * eligibility gate. No session, model or filesystem is touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createDirectorToolRuntime,
  type DirectorToolPorts,
  type DirectorToolResult,
} from "./director-tool-runtime.ts";

function harness(over: Partial<DirectorToolPorts> = {}) {
  const calls: Array<{ name: string; args?: unknown }> = [];
  const ok = (text: string): DirectorToolResult => ({ ok: true, text });
  const ports: DirectorToolPorts = {
    eligibility: () => undefined,
    start: async (input) => {
      calls.push({ name: "start", args: input });
      return ok("started");
    },
    dispatch: async () => {
      calls.push({ name: "dispatch" });
      return ok("question_pending");
    },
    answer: async (input) => {
      calls.push({ name: "answer", args: input });
      return ok("plan_ready");
    },
    feedback: async (input) => {
      calls.push({ name: "feedback", args: input });
      return ok("running");
    },
    approve: async () => {
      calls.push({ name: "approve" });
      return ok("approved");
    },
    accept: async (input) => {
      calls.push({ name: "accept", args: input });
      return ok("accepted");
    },
    status: () => {
      calls.push({ name: "status" });
      return ok("status");
    },
    review: async () => {
      calls.push({ name: "review" });
      return ok("review");
    },
    delegateReview: async (input) => {
      calls.push({ name: "delegateReview", args: input });
      return ok("delegated");
    },
    resume: async (input) => {
      calls.push({ name: "resume", args: input });
      return ok("resumed");
    },
    retry: async (input) => {
      calls.push({ name: "retry", args: input });
      return ok("retry");
    },
    skip: async (input) => {
      calls.push({ name: "skip", args: input });
      return ok("skip");
    },
    abort: async (input) => {
      calls.push({ name: "abort", args: input });
      return ok("abort");
    },
    steer: async (input) => {
      calls.push({ name: "steer", args: input });
      return ok("steer");
    },
    reviseRoadmap: async (input) => {
      calls.push({ name: "reviseRoadmap", args: input });
      return ok("revised");
    },
    ...over,
  };
  return { runtime: createDirectorToolRuntime(ports), calls };
}

test("the runtime exposes all sixteen Director tools", () => {
  const { runtime } = harness();
  assert.deepEqual([...runtime.names].sort(), [
    "director_abort",
    "director_accept",
    "director_answer",
    "director_approve",
    "director_delegate_review",
    "director_dispatch",
    "director_feedback",
    "director_research",
    "director_resume",
    "director_retry",
    "director_review",
    "director_revise_roadmap",
    "director_skip",
    "director_start",
    "director_status",
    "director_steer",
  ]);
});

test("delegate-review validates and routes its milestone ref", async () => {
  const { runtime, calls } = harness();
  assert.equal(
    (await runtime.call("director_delegate_review", { ref: "2" })).text,
    "delegated",
  );
  assert.deepEqual(calls, [{ name: "delegateReview", args: { ref: "2" } }]);
  const invalid = await runtime.call("director_delegate_review", {});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "invalid_input");
});

test("revise-roadmap validates operations and routes them to its port", async () => {
  const { runtime, calls } = harness();
  const result = await runtime.call("director_revise_roadmap", {
    cause: "integration failure",
    operations: [{ op: "add", text: "Repair the integration defect" }],
  });
  assert.equal(result.text, "revised");
  assert.deepEqual(calls, [
    {
      name: "reviseRoadmap",
      args: {
        cause: "integration failure",
        operations: [{ op: "add", text: "Repair the integration defect" }],
      },
    },
  ]);
  // A missing cause or an empty operation list never reaches the port.
  for (const params of [
    { operations: [{ op: "add", text: "x" }] },
    { cause: "x", operations: [] },
    { cause: "x", operations: [{ op: "unknown" }] },
  ]) {
    const invalid = await runtime.call("director_revise_roadmap", params);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, "invalid_input");
  }
  assert.equal(calls.length, 1, "no invalid call reached the port");
});

test("the loop routes dispatch → answer → feedback to its port", async () => {
  const { runtime, calls } = harness();
  assert.equal(
    (await runtime.call("director_start", { milestones: [{ text: "Storage" }] }))
      .ok,
    true,
  );
  assert.equal(
    (await runtime.call("director_dispatch", {})).text,
    "question_pending",
  );
  assert.equal(
    (await runtime.call("director_answer", { answers: ["Postgres"] })).text,
    "plan_ready",
  );
  assert.equal(
    (await runtime.call("director_feedback", { notes: "tighten" })).text,
    "running",
  );
  assert.deepEqual(
    calls.map((call) => call.name),
    ["start", "dispatch", "answer", "feedback"],
  );
  assert.deepEqual(calls[2]?.args, { answers: ["Postgres"] });
});

test("invalid input and eligibility refusals never call a port", async () => {
  const { runtime, calls } = harness({
    eligibility: (name) =>
      name === "director_dispatch" ? "no run is bound" : undefined,
  });
  const invalid = await runtime.call("director_start", { milestones: [] });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "invalid_input");

  const refused = await runtime.call("director_dispatch", {});
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "not_eligible");
  assert.match(refused.text, /no run/);
  assert.equal(calls.length, 0);
});
