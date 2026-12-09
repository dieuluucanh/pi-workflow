import assert from "node:assert/strict";
import test from "node:test";
import { AppPilotTaskLifecycle, type LifecycleHost, type TaskLifecycleClient, type TaskLifecycleScheduler } from "../task-lifecycle.ts";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function setup(overrides: Partial<LifecycleHost<TaskLifecycleClient>> = {}, scheduler?: TaskLifecycleScheduler) {
  const client: TaskLifecycleClient = { closeSafely: async () => true };
  const host: LifecycleHost<TaskLifecycleClient> = {
    preflight: async () => {},
    isLive: () => true,
    start: async () => client,
    initialize: async () => {},
    fence: () => {},
    ...overrides,
  };
  return { lifecycle: new AppPilotTaskLifecycle({ host, deadlineMs: 1000, scheduler }), client };
}

test("clean drain cancels its deadline timer", { timeout: 3000 }, async () => {
  let deadline: (() => void) | undefined;
  let cancelled = false;
  const scheduler: TaskLifecycleScheduler = {
    setTimeout(callback) { deadline = callback; return 1 as unknown as ReturnType<typeof setTimeout>; },
    clearTimeout() { cancelled = true; },
  };
  const { lifecycle } = setup({}, scheduler);
  await lifecycle.stopAndDrain();
  assert.equal(cancelled, true);
  if (!cancelled) deadline?.();
  assert.equal(lifecycle.status().phase, "clean");
});

test("runOwned queued before stop never invokes its factory", { timeout: 3000 }, async () => {
  const { lifecycle } = setup();
  let invoked = false;
  const operation = lifecycle.runOwned(() => { invoked = true; });
  const stopping = lifecycle.stopAndDrain();
  await assert.rejects(operation, /fenced before operation began/);
  await stopping;
  assert.equal(invoked, false);
  assert.equal(lifecycle.status().phase, "clean");
});

test("loss of trusted liveness blocks a deferred operation", { timeout: 3000 }, async () => {
  let live = true;
  const { lifecycle } = setup({ isLive: () => live });
  let invoked = false;
  const operation = lifecycle.runOwned(() => { invoked = true; });
  live = false;
  await assert.rejects(operation, /no longer live/);
  assert.equal(invoked, false);
  assert.equal(lifecycle.status().ownershipUncertain, true);
  await assert.rejects(lifecycle.stopAndDrain());
  assert.equal(lifecycle.status().phase, "blocked");
});

test("same descriptor cannot return a startup handle after clean stop", { timeout: 3000 }, async () => {
  const { lifecycle } = setup();
  await lifecycle.stopAndDrain();
  await assert.rejects(lifecycle.start({ path: "helper", transportIdentity: "transport" }), /fenced/);
});

test("reentrant host fence observes the already-published stop promise", { timeout: 3000 }, async () => {
  let lifecycle!: AppPilotTaskLifecycle<TaskLifecycleClient>;
  let fromFence: Promise<void> | undefined;
  const host: LifecycleHost<TaskLifecycleClient> = {
    preflight: async () => {},
    isLive: () => true,
    start: async () => ({ closeSafely: async () => true }),
    initialize: async () => {},
    fence: () => { fromFence = lifecycle.stopAndDrain(); },
  };
  lifecycle = new AppPilotTaskLifecycle({ host, deadlineMs: 1000 });
  const stop = lifecycle.stopAndDrain();
  assert.equal(fromFence, stop);
  await stop;
});

test("cleanup hook reentrant stop is refused without awaiting a cycle", { timeout: 3000 }, async () => {
  const { lifecycle } = setup();
  lifecycle.registerCleanup(() => lifecycle.stopAndDrain());
  await assert.rejects(lifecycle.stopAndDrain(), /cleanup hook returned its own stop promise/);
  assert.equal(lifecycle.status().phase, "blocked");
});

test("late already-started operation stays tracked and invalidates clean status", { timeout: 3000 }, async () => {
  const { lifecycle } = setup();
  await lifecycle.stopAndDrain();
  const pending = deferred<void>();
  lifecycle.trackExisting(pending.promise);
  assert.equal(lifecycle.status().phase, "blocked");
  assert.equal(lifecycle.status().pendingOperations, 1);
  assert.equal(lifecycle.status().ownershipUncertain, true);
  pending.resolve();
});
