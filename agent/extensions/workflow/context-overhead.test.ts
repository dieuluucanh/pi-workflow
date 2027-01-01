/** Phase 5 context/child overhead: immutable cache, boundaries, coalescing. */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createDisplayChangeCoalescer,
  createImmutablePolicyCache,
  estimateContextTokens,
  mergeRecoveryContext,
  preserveConversationBoundaries,
} from "./execution-context.ts";
import { createCoalescedNotifier, chooseChildRecoveryRoute } from "./orchestrator-recovery-bridge.ts";

test("context overhead: immutable policy cache builds once cold, reuses warm, invalidates on policy change", () => {
  const cache = createImmutablePolicyCache<string, string>({ maxEntries: 4 });
  let builds = 0;
  const build = () => {
    builds += 1;
    return "policy block";
  };
  const coldStart = performance.now();
  const cold = cache.getOrCompute("system", "policy-v1", build);
  const coldMs = performance.now() - coldStart;
  const warmStart = performance.now();
  const warm = cache.getOrCompute("system", "policy-v1", build);
  const warmMs = performance.now() - warmStart;
  assert.equal(cold.hit, false);
  assert.equal(warm.hit, true);
  assert.equal(builds, 1);
  assert.equal(warm.value, "policy block");
  assert.ok(coldMs >= 0 && warmMs >= 0);
  const changed = cache.getOrCompute("system", "policy-v2", build);
  assert.equal(changed.hit, false);
  assert.equal(builds, 2);
  assert.deepEqual(cache.stats(), { hits: 1, misses: 2, entries: 1 });
});

test("context overhead: token estimate reflects deduplicated context, no extra text for normal pass", () => {
  const deduped = "Recovery: inspect approval_requested";
  assert.equal(estimateContextTokens(""), 0);
  assert.ok(estimateContextTokens(deduped) > 0);
  const steering = "User steering: keep every assertion.";
  const once = mergeRecoveryContext(steering, deduped);
  const twice = mergeRecoveryContext(once, deduped);
  assert.equal(twice, once, "duplicate context does not grow tokens");
  assert.ok(estimateContextTokens(twice) < estimateContextTokens(once + "\n" + deduped));
});

test("context overhead: preserves tool pairs, steering and review boundaries", () => {
  const messages = [
    { role: "user", content: "Keep the assertion set." },
    { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "bash" }] },
    { role: "toolResult", toolCallId: "call-1", content: "ok" },
    { role: "custom", customType: "workflow-build-context", content: "x" },
    { role: "custom", customType: "workflow-build-context", content: "x" },
    { role: "toolResult", toolCallId: "orphan", content: "drop" },
    { role: "user", content: "review boundary note" },
  ];
  const kept = preserveConversationBoundaries(messages);
  assert.equal(kept.filter((m) => m.role === "toolResult").length, 1);
  assert.equal(kept.find((m) => m.role === "toolResult")?.toolCallId, "call-1");
  assert.equal(kept.filter((m) => m.customType === "workflow-build-context").length, 1);
  assert.equal(kept.filter((m) => m.role === "user").length, 2);
  assert.equal(kept.some((m) => m.toolCallId === "orphan"), false);
});

test("context overhead: coalesces display changes and avoids duplicate parent wakeups", () => {
  const coalescer = createDisplayChangeCoalescer();
  assert.equal(coalescer.update("status", { row: "1", phase: "running" }), true);
  assert.equal(coalescer.update("status", { row: "1", phase: "running" }), false);
  assert.equal(coalescer.update("status", { row: "1", phase: "reported" }), true);
  assert.equal(coalescer.changes().length, 1, "the later update coalesces the same key");
  assert.deepEqual(coalescer.changes()[0], { key: "status", value: { row: "1", phase: "reported" } });
  const wake = createCoalescedNotifier();
  const route = chooseChildRecoveryRoute({
    current: {
      runId: "r1", rowRef: "1", attemptId: "a2", generation: 2,
      packetKey: "p1", contractKey: "c1", planHash: "h1",
      model: "m", tools: "read", workspace: "w",
    },
    previous: {
      attemptId: "a1", packetKey: "p1", contractKey: "c1", planHash: "h1",
      model: "m", tools: "read", workspace: "w", status: "reported",
      reportReceived: true, retriesUsed: 1,
    },
    custody: "released",
  });
  assert.equal(route.route, "warm-repair");
  assert.equal(wake.shouldNotify("report:a2"), true);
  assert.equal(wake.shouldNotify("report:a2"), false);
  assert.equal(wake.suppressed(), 1);
});
