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
  type ChildSessionControl,
} from "./child-session-control.ts";

function fakeChild(over: Partial<ChildSessionControl> = {}) {
  const calls: Array<{ name: string; text?: string }> = [];
  let listener: ((event: unknown) => void) | undefined;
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
      listener = next;
      return () => {
        unsubscribed += 1;
        listener = undefined;
      };
    },
    ...over,
  };
  return {
    child,
    calls,
    emit(event: unknown) {
      listener?.(event);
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
