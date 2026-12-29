/**
 * Workflow Extension — Director failure semantics.
 *
 * A dispatch no longer refuses on a per-row counter; a phase timeout settles
 * the child and is retryable. No SDK session, provider or terminal is touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createDirectorChildController,
  dispatchOrchestratorChild,
  dispatchPlannerChild,
} from "./director-child-controller.ts";
import type { CreateOrchestratorChildResult } from "./orchestrator-child-session.ts";
import {
  classifyDirectorFailure,
  isStaleHostBundleError,
} from "./director-failure.ts";

const created: CreateOrchestratorChildResult = {
  ok: true,
  child: { sessionFile: "/tmp/child.jsonl" } as never,
  generation: "g",
  composition: { generation: "g" } as never,
};

function common() {
  return {
    cwd: "/work",
    agentDir: "/agent",
    modelRef: { provider: "p", id: "m" },
    findModel: () => ({ provider: "p", id: "m" }),
    selfExtensionPath: "/test/workflow/index.ts",
    rootSessionId: "root-1",
    parentSessionId: "root-1",
  };
}

function planner(overrides: Record<string, unknown> = {}) {
  return {
    ...common(),
    milestoneRef: "2",
    milestoneText: "Plan milestone 2",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    reviewRequired: true,
    questionsAsked: 0,
    create: async () => created,
    ...overrides,
  } as Parameters<typeof dispatchPlannerChild>[0];
}

function orchestrator(overrides: Record<string, unknown> = {}) {
  return {
    ...common(),
    milestoneRef: "2",
    milestoneText: "Plan milestone 2",
    planPath: "/p.md",
    planHash: "h",
    create: async () => created,
    ...overrides,
  } as Parameters<typeof dispatchOrchestratorChild>[0];
}

test("large observed counts never refuse a dispatch", async () => {
  let calls = 0;
  const create = async () => {
    calls += 1;
    return created;
  };
  const plannerResult = await dispatchPlannerChild(
    planner({ questionsAsked: 40, create }),
  );
  assert.equal(plannerResult.ok, true);
  const orchestratorResult = await dispatchOrchestratorChild(
    orchestrator({ create }),
  );
  assert.equal(orchestratorResult.ok, true);
  assert.equal(calls, 2);
});

test("an explicit timeout settles the child and retry is one more attempt", () => {
  let clock = 0;
  const controller = createDirectorChildController({
    now: () => clock,
    retentionMs: 100,
  });
  controller.begin("planner", "2");
  controller.markStarted();
  clock = 21;
  assert.equal(controller.markTimeout().ok, true);
  assert.equal(controller.state().settlement, "timeout");
  assert.equal(controller.retained(120), true);
  assert.equal(controller.retained(122), false);

  assert.equal(controller.retry().ok, true);
  assert.equal(controller.state().phase, "starting");
  assert.equal(controller.state().attempts, 1);
  assert.equal(controller.state().settlement, "none");
});

// ---------------------------------------------------------------------------
// Failure classification (director-failure.ts)
// ---------------------------------------------------------------------------

test("a weekly usage limit is quota, not a retryable rate limit", () => {
  const result = classifyDirectorFailure({
    message:
      '429: {"message":"You\'ve reached your weekly usage limit for your plan. Your limit resets at 2026-12-14T13:48:27.819Z.","type":"rate_limit_error","code":"RATE_LIMITED"}',
  });
  assert.equal(result.kind, "quota");
  assert.equal(result.retryable, false);
  assert.equal(result.requiresRestart, false);
  assert.match(result.resumeHint, /\/director resume/);
});

test("a bare 429 stays transient", () => {
  const result = classifyDirectorFailure({ message: "429 Too Many Requests" });
  assert.equal(result.kind, "transient");
  assert.equal(result.retryable, true);
});

test("auth, model and context failures are typed", () => {
  assert.equal(
    classifyDirectorFailure({ message: "401 Unauthorized: invalid api key" })
      .kind,
    "auth",
  );
  assert.equal(
    classifyDirectorFailure({ message: "model foo/bar not found" }).kind,
    "model_missing",
  );
  assert.equal(
    classifyDirectorFailure({ message: "context_length_exceeded" }).kind,
    "context_overflow",
  );
});

test("a stale host bundle requires a restart and names both chunks", () => {
  const message =
    "Cannot find module 'C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\chunks\\openai-responses-AVMLOXIQ.js' imported from C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\chunks\\chunk-6FED4JSS.js";
  assert.equal(isStaleHostBundleError(message), true);
  const result = classifyDirectorFailure({ message });
  assert.equal(result.kind, "host_bundle_stale");
  assert.equal(result.requiresRestart, true);
  assert.equal(result.retryable, false);
  assert.match(result.resumeHint, /Restart Pi/);
  assert.match(result.operatorHint, /openai-responses-AVMLOXIQ\.js/);
  assert.match(result.operatorHint, /chunk-6FED4JSS\.js/);
});

test("a missing non-host module is not a stale host bundle", () => {
  assert.equal(
    isStaleHostBundleError(
      "Cannot find module './local-thing.js' imported from /app/index.js",
    ),
    false,
  );
});

test("5xx and network errors are transient", () => {
  assert.equal(
    classifyDirectorFailure({ message: "503 Service Unavailable" }).kind,
    "transient",
  );
  assert.equal(
    classifyDirectorFailure({ message: "read ECONNRESET" }).kind,
    "transient",
  );
});

test("a typed settlement code classifies as protocol", () => {
  const result = classifyDirectorFailure({
    message: "the Planner settled without a current report",
    code: "no_report",
  });
  assert.equal(result.kind, "protocol");
  assert.equal(result.retryable, false);
});

test("a generic message is unknown but still bounded", () => {
  assert.equal(
    classifyDirectorFailure({ message: "output limit", stopReason: "length" }).kind,
    "output_limit",
  );
  const result = classifyDirectorFailure({ message: "something odd" });
  assert.equal(result.kind, "unknown");
  assert.equal(result.resumeHint.length > 0, true);
});
