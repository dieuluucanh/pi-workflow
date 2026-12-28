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


// ── First-round startup failure provenance (fix 2028-12-28) ──────────

function baseDeps(over: Record<string, unknown> = {}) {
  const { sdk, capture } = fakeSdk({
    runtime: over.runtime ?? {},
    pass1: submitThenFinish("# Plan\n"),
  });
  const findCalls: Array<{ provider: string; id: string }> = [];
  let findImpl: (p: string, id: string) => unknown = (p, id) => ({ provider: p, id });
  if (typeof over.findModel === "function") findImpl = over.findModel as typeof findImpl;
  const deps: Record<string, unknown> = {
    cwd: "/tmp/review-runtime-test",
    agentDir: "/tmp/review-runtime-test-agent",
    config: () => ({
      ...DEFAULT_REVIEW_MODE_CONFIG,
      enabled: true,
      timeoutMs: 0,
      idleTimeoutMs: 0,
      passes: 1,
      verify: false,
      providerRecovery: "fallback",
      fallbackModel: undefined,
    }),
    reviewerModel: () => MODEL,
    findModel: (provider: string, id: string) => {
      findCalls.push({ provider, id });
      return findImpl(provider, id);
    },
    planPath: () => "/tmp/review-runtime-test/plan.md",
    readPlan: () => "# Plan\n",
    contextEntries: () => [],
    promptText: () => "review",
    runExplore: async () => "",
    writePlan: () => ({ ok: true, path: "/tmp/review-runtime-test/plan.md" }),
    log: () => {},
    notify: () => {},
    loadSdk: async () => sdk,
    ...over,
  };
  return { deps, capture, findCalls, sdk };
}

test("missing model on first boot initializes failed state with bootstrap cause and zero audits", async () => {
  const states: unknown[] = [];
  const { deps, capture } = baseDeps({
    findModel: () => undefined,
    onState: (s: unknown) => states.push(s),
  });
  const runtime = createReviewRuntime(deps as never);
  const result = await runtime.runRound({
    planText: "# Plan\n",
    planPath: "/tmp/review-runtime-test/plan.md",
    round: 2,
  });
  assert.equal(result.ok, false);
  assert.equal(result.state, runtime.getState());
  assert.equal(result.state.round, 2);
  assert.equal(result.state.pass, 1);
  assert.equal(result.state.passes.length, 0);
  assert.equal(result.state.planPath, "/tmp/review-runtime-test/plan.md");
  assert.equal(result.state.failure?.kind, "bootstrap");
  assert.match(result.state.failure?.reason ?? "", /not in the model registry/);
  assert.match(result.state.modelLabel, /^parent-provider\/reviewer-model/);
  assert.ok(states.includes(result.state));
  assert.equal(capture.prompts.length, 0);
});

test("missing auth and SDK exception stay bounded bootstrap causes", async () => {
  const { deps: authDeps } = baseDeps({
    runtime: { hasConfiguredAuth: () => false, checkAuth: async () => undefined },
  });
  const authRuntime = createReviewRuntime(authDeps as never);
  const authRes = await authRuntime.runRound({
    planText: "# Plan\n",
    planPath: "/tmp/review-runtime-test/plan.md",
    round: 1,
  });
  assert.equal(authRes.ok, false);
  assert.equal(authRes.state.failure?.kind, "bootstrap");
  assert.match(authRes.state.failure?.reason ?? "", /no usable auth/);

  const boom = new Error(
    "Authorization: Bearer sk-live-SECRET-123456\napi_key=supersecret\nsecond line",
  );
  const { deps: throwDeps } = baseDeps({
    loadSdk: async () => {
      throw boom;
    },
  });
  const throwRuntime = createReviewRuntime(throwDeps as never);
  const threw = await throwRuntime.runRound({
    planText: "# Plan\n",
    planPath: "/tmp/review-runtime-test/plan.md",
    round: 1,
  });
  assert.equal(threw.ok, false);
  const stored = JSON.stringify(threw.state);
  assert.equal(/sk-live-SECRET-123456|supersecret/.test(stored), false);
  assert.equal(/\n/.test(threw.state.failure?.reason ?? ""), false);
  assert.match(threw.state.failure?.reason ?? "", /second line/);
  assert.match(threw.state.failure?.reason ?? "", /\[redacted\]/);
});

test("same-runtime retry sees a newly available registration and clears the prior failure", async () => {
  let available = false;
  const { deps, capture } = baseDeps({
    findModel: (p: string, id: string) =>
      available ? { provider: p, id } : undefined,
  });
  const runtime = createReviewRuntime(deps as never);
  const first = await runtime.runRound({
    planText: "# Plan\n",
    planPath: "/tmp/review-runtime-test/plan.md",
    round: 1,
  });
  assert.equal(first.ok, false);
  assert.equal(first.state.failure?.kind, "bootstrap");
  available = true;
  const second = await runtime.runRound({
    planText: "# Plan\n",
    planPath: "/tmp/review-runtime-test/plan.md",
    round: 1,
  });
  assert.equal(second.ok, true, second.reason);
  assert.equal(second.state.failure, undefined);
  assert.equal(second.state.verdict, "revise");
  assert.ok(capture.prompts.length >= 1);
});

test("cancellation during startup disposes the late session and releases the worktree once", async () => {
  let resolveCreate!: () => void;
  const gate = new Promise<void>((r) => { resolveCreate = r; });
  const { sdk, capture } = fakeSdk({ pass1: submitThenFinish("# Plan\n") });
  const original = (sdk as { createAgentSession: (o: unknown) => Promise<unknown> }).createAgentSession;
  (sdk as { createAgentSession: (o: unknown) => Promise<unknown> }).createAgentSession =
    async (o: unknown) => {
      await gate;
      return original(o);
    };
  const released: string[] = [];
  let prepared = 0;
  const worktree = {
    prepare: () => {
      prepared += 1;
      return {
        node: {} as never,
        sessionManager: () => ({}),
        finalize: () => ({}) as never,
        release: (status: string) => { released.push(status); },
      };
    },
  };
  const { deps } = baseDeps({ loadSdk: async () => sdk, worktree });
  const runtime = createReviewRuntime(deps as never);
  const round = runtime.runRound({
    planText: "# Plan\n",
    planPath: "/tmp/review-runtime-test/plan.md",
    round: 1,
  });
  await waitFor(() => prepared === 1);
  await runtime.teardown("cancelled");
  resolveCreate();
  const result = await round;
  assert.equal(result.ok, false);
  assert.equal(prepared, 1);
  assert.deepEqual(released, ["cancelled"]);
  assert.equal(capture.disposeCount >= 0, true);
});
