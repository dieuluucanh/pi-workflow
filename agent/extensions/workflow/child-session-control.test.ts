/**
 * Workflow Extension — raw child-session control tests.
 *
 * The module deliberately holds only raw calls: no phase policy. These tests
 * pin the raw behaviour and the bounded pause wait, including its immediate
 * (not-streaming) path so a normal pause never sleeps for the full budget.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  abortChildSession,
  followUpChildSession,
  promptChildSession,
  waitForChildPauseSettlement,
  requestChildStop,
  type ChildSessionControl,
} from "./child-session-control.ts";

function fakeChild(over: Partial<ChildSessionControl> = {}) {
  const calls: Array<{ name: string; text?: string }> = [];
  // A real child supports several subscribers (the evidence listener and the
  // late-acknowledgement listener coexist); a single-slot fake would starve
  // the first one.
  const listeners = new Set<(event: unknown) => void>();
  let unsubscribed = 0;
  let streaming = false;
  const child: ChildSessionControl = {
    async prompt(text) {
      calls.push({ name: "prompt", text });
    },
    async followUp(text) {
      calls.push({ name: "followUp", text });
    },
    async abort() {
      calls.push({ name: "abort" });
    },
    isStreaming: () => streaming,
    subscribe: (next) => {
      listeners.add(next);
      return () => {
        unsubscribed += 1;
        listeners.delete(next);
      };
    },
    ...over,
  };
  return {
    child,
    calls,
    emit(event: unknown) {
      for (const listener of [...listeners]) listener(event);
    },
    setStreaming(value: boolean) {
      streaming = value;
    },
    unsubscribed: () => unsubscribed,
  };
}

test("raw calls reach the child unchanged", async () => {
  const fake = fakeChild();
  await promptChildSession(fake.child, "go");
  await followUpChildSession(fake.child, "later");
  await abortChildSession(fake.child);
  assert.deepEqual(fake.calls, [
    { name: "prompt", text: "go" },
    { name: "followUp", text: "later" },
    { name: "abort" },
  ]);
});

test("abort is best-effort: a throwing abort still resolves", async () => {
  const fake = fakeChild({
    abort: async () => {
      throw new Error("already gone");
    },
  });
  await abortChildSession(fake.child);
});

test("the pause wait resolves immediately when the child is not streaming", async () => {
  const fake = fakeChild();
  const started = Date.now();
  assert.equal(await waitForChildPauseSettlement(fake.child, 5_000), true);
  assert.equal(Date.now() - started < 500, true);
  assert.equal(fake.unsubscribed(), 0);
});

test("the pause wait resolves on agent_settled and unsubscribes", async () => {
  const fake = fakeChild();
  fake.setStreaming(true);
  const pending = waitForChildPauseSettlement(fake.child, 5_000);
  fake.emit({ type: "tool_execution_start" });
  fake.emit({ type: "agent_settled", aborted: true });
  assert.equal(await pending, true);
  assert.equal(fake.unsubscribed(), 1);
});

test("the pause wait returns false on its bounded timeout and unsubscribes", async () => {
  const fake = fakeChild();
  fake.setStreaming(true);
  const started = Date.now();
  assert.equal(await waitForChildPauseSettlement(fake.child, 250), false);
  assert.equal(Date.now() - started >= 200, true);
  assert.equal(fake.unsubscribed(), 1);
});

test("requestChildStop subscribes before the request and reports settled", async () => {
  const fake = fakeChild();
  fake.setStreaming(true);
  const request = requestChildStop(fake.child, { timeoutMs: 5_000 });
  assert.deepEqual(fake.calls, [{ name: "abort" }]);
  fake.emit({ type: "agent_settled", aborted: true });
  assert.deepEqual(await request.evidence, { status: "settled" });
});

test("a bounded timeout reports pausing with the blocking tools, not success", async () => {
  // A host whose abort never acknowledges (a tool ignoring the signal) is the
  // honest "still working" case; the bound reports pausing, never success.
  const fake = fakeChild({
    abort: () => new Promise<void>(() => {}),
  });
  fake.setStreaming(true);
  const request = requestChildStop(fake.child, {
    timeoutMs: 250,
    pendingToolCalls: () => ["bash: npm test"],
  });
  const evidence = await request.evidence;
  assert.equal(evidence.status, "pausing");
  if (evidence.status === "pausing") {
    assert.deepEqual(evidence.blocking, ["bash: npm test"]);
  }
});

test("a late acknowledgement upgrades a pausing evidence exactly once", async () => {
  const fake = fakeChild({
    abort: () => new Promise<void>(() => {}),
  });
  fake.setStreaming(true);
  const request = requestChildStop(fake.child, { timeoutMs: 250 });
  assert.equal((await request.evidence).status, "pausing");
  fake.emit({ type: "agent_settled", aborted: true });
  assert.equal(await request.settledLater, true);
});

test("a superseded turn reports unconfirmed, never settled", async () => {
  const fake = fakeChild();
  fake.setStreaming(true);
  let current = true;
  const request = requestChildStop(fake.child, {
    timeoutMs: 5_000,
    isCurrent: () => current,
  });
  current = false;
  fake.emit({ type: "agent_settled", aborted: true });
  assert.deepEqual(await request.evidence, { status: "unconfirmed" });
});

test("a non-streaming child is settled without waiting", async () => {
  const fake = fakeChild();
  const started = Date.now();
  const request = requestChildStop(fake.child, { timeoutMs: 5_000 });
  assert.deepEqual(await request.evidence, { status: "settled" });
  assert.equal(Date.now() - started < 500, true);
});
