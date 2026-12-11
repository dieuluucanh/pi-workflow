/**
 * Live reviewer model switch contract (plan step 2).
 *
 * The reviewer is a warm, isolated session. A profile/role switch must reach
 * it in place. These tests pin the two surfaces that were missing:
 *   - a child that cannot resolve the requested model itself must accept the
 *     object the PARENT registry resolved;
 *   - a thinking-level-only change is a real change, even when the child does
 *     not report a current level.
 *
 * Failing tests intentionally: the fixes belong to a later row.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { createReviewRuntime } from "./review-runtime.ts";
import { createReviewIdleWatch, type ReviewIdleWatchInput } from "./review-idle-watch.ts";
import { DEFAULT_REVIEW_MODE_CONFIG } from "./review.ts";
import { fakeSdk, makeFakeClock, submitThenFinish } from "./test-support.ts";
import type { WorktreePrepared } from "./worktree-session.ts";

const MODEL = { provider: "parent-provider", id: "reviewer-model", thinking: "high" };

interface HarnessOptions {
  /** Model the fake session reports via `currentModel()`. */
  currentModel?: { provider: string; id: string; thinking?: string } | undefined;
  /** Whether the child's modelRuntime can resolve a model by itself. */
  registryKnowsModel?: boolean;
  /** Optional worktree seam. */
  worktree?: { prepare: () => WorktreePrepared };
}

function makeRuntime(opts: HarnessOptions = {}) {
  const { sdk, capture } = fakeSdk({
    registryModels: opts.registryKnowsModel !== false,
  });
  const findModelCalls: Array<{ provider: string; id: string }> = [];
  const originalCreate = (sdk as { createAgentSession: (o: unknown) => Promise<unknown> }).createAgentSession;
  (sdk as { createAgentSession: (o: unknown) => Promise<unknown> }).createAgentSession =
    async (o: unknown) => {
      const created = (await originalCreate(o)) as { session: unknown };
      // The fake otherwise mirrors the launch model; override it so the test
      // controls what `currentModel()` sees at switch time.
      capture.currentModel = opts.currentModel;
      if (opts.currentModel) {
        // The fake's `thinkingLevel` getter otherwise keeps the launch level,
        // and the child wrapper falls back to it when the model has none. Make
        // the override authoritative so "unknown thinking" stays unknown.
        Object.defineProperty(created.session as object, "thinkingLevel", {
          configurable: true,
          get: () => opts.currentModel?.thinking,
        });
      }
      return created;
    };
  const parentModel = { provider: MODEL.provider, id: MODEL.id };
  const deps = {
    cwd: "/tmp/review-runtime-test",
    agentDir: "/tmp/review-runtime-test-agent",
    config: () => DEFAULT_REVIEW_MODE_CONFIG,
    reviewerModel: () => MODEL,
    findModel: (provider: string, id: string) => {
      findModelCalls.push({ provider, id });
      return provider === parentModel.provider && id === parentModel.id
        ? parentModel
        : undefined;
    },
    planPath: () => undefined,
    readPlan: () => undefined,
    contextEntries: () => [],
    promptText: () => "review",
    runExplore: async () => "",
    writePlan: () => ({ ok: false, error: "not used" }),
    log: () => {},
    notify: () => {},
    loadSdk: async () => sdk,
    ...(opts.worktree === undefined ? {} : { worktree: opts.worktree }),
  } as unknown as Parameters<typeof createReviewRuntime>[0];
  return { runtime: createReviewRuntime(deps), capture, findModelCalls };
}

test("switchModel: a child with no current model accepts the parent-resolved model", async () => {
  const { runtime, capture, findModelCalls } = makeRuntime({
    currentModel: undefined,
    registryKnowsModel: false,
  });
  assert.equal(await runtime.ensureStarted(), true);

  const result = await runtime.switchModel(MODEL);

  assert.equal(result.ok, true, result.error);
  assert.equal(result.changed, true);
  // The parent resolves the model before handing it to a child whose own
  // registry cannot resolve it.
  assert.deepEqual(findModelCalls, [
    { provider: MODEL.provider, id: MODEL.id },
  ]);
  assert.deepEqual(capture.setModelCalls, [
    { provider: MODEL.provider, id: MODEL.id, thinking: MODEL.thinking },
  ]);
});

test("switchModel: same provider/id with an unknown current thinking applies the level", async () => {
  const { runtime, capture } = makeRuntime({
    currentModel: { provider: MODEL.provider, id: MODEL.id },
  });
  assert.equal(await runtime.ensureStarted(), true);

  const result = await runtime.switchModel(MODEL);

  assert.equal(result.ok, true, result.error);
  assert.equal(result.changed, true);
  assert.equal(result.model?.thinking, MODEL.thinking);
  assert.deepEqual(capture.setModelCalls, [
    { provider: MODEL.provider, id: MODEL.id, thinking: MODEL.thinking },
  ]);
});

test("worktree: prepare/finalize on success and accepted teardown is first-wins", async () => {
  const calls: string[] = [];
  let finalized: string | undefined;
  const prepared = {
    node: {} as never,
    sessionManager: () => ({
      getSessionFile: () => "C:\\sessions\\review.jsonl",
    }),
    finalize: (file?: string) => {
      finalized = file;
      calls.push(`finalize:${file ?? ""}`);
      return {} as never;
    },
    release: (status: string) => {
      calls.push(`release:${status}`);
    },
  } as unknown as WorktreePrepared;
  const { runtime } = makeRuntime({ worktree: { prepare: () => prepared } });
  assert.equal(await runtime.ensureStarted(), true);
  assert.equal(finalized, "C:\\sessions\\review.jsonl");
  await runtime.teardown("accepted");
  assert.ok(calls.includes("release:accepted"));
  await runtime.teardown("cancelled");
  assert.equal(
    calls.filter((call) => call === "release:accepted").length,
    1,
  );
  assert.equal(calls.includes("release:cancelled"), false);
});

test("a throwing worktree prepare degrades to the in-memory reviewer", async () => {
  const { runtime, capture } = makeRuntime({
    worktree: {
      prepare: () => {
        throw new Error("disk full");
      },
    },
  });
  // The reviewer does not need the node/session file: the round must start and
  // no worktree `SessionManager.create` may run for it.
  assert.equal(await runtime.ensureStarted(), true);
  assert.deepEqual(capture.sessionManagerCreates, []);
});

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("waitFor timeout");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("idle watch: events keep the pass alive; true silence stalls with the last event", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { sdk, capture } = fakeSdk({
    pass1: async () => {
      await held;
    },
  });
  const clock = makeFakeClock();
  const watches: Array<ReturnType<typeof createReviewIdleWatch>> = [];
  const runtime = createReviewRuntime({
    cwd: "/tmp/review-runtime-test",
    agentDir: "/tmp/review-runtime-test-agent",
    config: () => ({
      ...DEFAULT_REVIEW_MODE_CONFIG,
      enabled: true,
      idleTimeoutMs: 60_000,
      timeoutMs: 0,
      passes: 1,
      verify: false,
    }),
    reviewerModel: () => MODEL,
    findModel: (provider: string, id: string) =>
      provider === MODEL.provider && id === MODEL.id ? { provider, id } : undefined,
    planPath: () => "/tmp/review-runtime-test/plan.md",
    readPlan: () => "# Plan\n",
    contextEntries: () => [],
    promptText: () => "review",
    runExplore: async () => "",
    writePlan: () => ({ ok: true, path: "/tmp/review-runtime-test/plan.md" }),
    log: () => {},
    notify: () => {},
    loadSdk: async () => sdk,
    idleWatchFactory: (input: ReviewIdleWatchInput) => {
      const watch = createReviewIdleWatch({
        ...input,
        now: clock.now,
        setTimer: clock.setTimer,
      });
      watches.push(watch);
      return watch;
    },
  } as unknown as Parameters<typeof createReviewRuntime>[0]);
  const round = runtime.runRound({
    planText: "# Plan\n",
    planPath: "/tmp/review-runtime-test/plan.md",
    round: 1,
  });
  try {
    await waitFor(() => capture.prompts.length === 1);
    assert.equal(watches.length, 1);
    for (let i = 0; i < 4; i += 1) {
      capture.emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "…" },
      });
      clock.advance(40_000);
    }
    let finished = false;
    void round.then(() => {
      finished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(finished, false);

    clock.advance(60_000);
    const result = await round;
    assert.equal(result.ok, false);
    assert.equal(result.state?.failure?.kind, "stalled");
    assert.equal(result.state?.failure?.lastEvent, "message_update");
  } finally {
    release();
  }
});

test("a quota failure advances to the fallback model and records its source", async () => {
  const { sdk, capture } = fakeSdk({
    failPrompts: [
      '429: {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (monthly)"}',
    ],
    pass1: submitThenFinish("# Plan\n"),
  });
  const fallback = {
    provider: "opencode-go",
    id: "deepseek-v4.1-flash",
    thinking: "max",
    source: "role:reviewer",
  };
  const runtime = createReviewRuntime({
    cwd: "/tmp/review-runtime-test",
    agentDir: "/tmp/review-runtime-test-agent",
    config: () => ({
      ...DEFAULT_REVIEW_MODE_CONFIG,
      enabled: true,
      idleTimeoutMs: 0,
      timeoutMs: 0,
      passes: 1,
      verify: false,
    }),
    reviewerModel: () => MODEL,
    fallbackReviewerModels: () => [fallback],
    findModel: (provider: string, id: string) =>
      (provider === MODEL.provider && id === MODEL.id) ||
      (provider === fallback.provider && id === fallback.id)
        ? { provider, id }
        : undefined,
    planPath: () => "/tmp/review-runtime-test/plan.md",
    readPlan: () => "# Plan\n",
    contextEntries: () => [],
    promptText: () => "review",
    runExplore: async () => "",
    writePlan: () => ({ ok: true, path: "/tmp/review-runtime-test/plan.md" }),
    log: () => {},
    notify: () => {},
    loadSdk: async () => sdk,
  } as unknown as Parameters<typeof createReviewRuntime>[0]);
  const result = await runtime.runRound({
    planText: "# Plan\n",
    planPath: "/tmp/review-runtime-test/plan.md",
    round: 1,
  });
  assert.equal(capture.prompts.length, 2);
  assert.equal(capture.createdWith?.provider, fallback.provider);
  assert.equal(result.ok, true);
  assert.equal(
    result.state.modelLabel,
    `${fallback.provider}/${fallback.id}`,
  );
  assert.equal(result.state.modelSource, "role:reviewer");
  assert.ok(
    result.state.recoveryAttempts?.some((entry) =>
      entry.includes("role:reviewer"),
    ),
  );
});
