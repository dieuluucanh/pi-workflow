/**
 * Shared child turn boundary — the role-neutral half of short admission.
 *
 * Synthetic handles only: no SDK session, provider or filesystem.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { startChildTurn } from "./child-turn.ts";
import { launchDirectorTurn } from "./director-turn.ts";

function manualClock() {
  let t = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => t,
    advance(ms: number) {
      const target = t + ms;
      for (let guard = 0; guard < 100; guard += 1) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        timers.delete(id);
        t = timer.at;
        timer.run();
      }
      t = target;
    },
    setTimer(run: () => void, ms: number) {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(1, ms), run });
      return { cancel: () => timers.delete(id) };
    },
  };
}

function fakeChild(script: {
  settle?: "sync" | "async" | "never";
  reject?: string;
}) {
  const listeners = new Set<(event: unknown) => void>();
  const prompted: string[] = [];
  let aborted = 0;
  return {
    prompted,
    aborted: () => aborted,
    emit(event: unknown) {
      for (const listener of [...listeners]) listener(event);
    },
    child: {
      subscribe(listener: (event: unknown) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      appendTurnBinding() {
        return true;
      },
      prompt(text: string) {
        prompted.push(text);
        if (script.reject) return Promise.reject(new Error(script.reject));
        if (script.settle === "sync") {
          for (const listener of [...listeners]) listener({ type: "agent_settled" });
        }
        if (script.settle === "async") {
          queueMicrotask(() => {
            for (const listener of [...listeners]) listener({ type: "agent_settled" });
          });
        }
        // A real prompt resolves only when its turn ends; the "never" fake
        // models a turn that is still running (the timeout owns it).
        return script.settle === "never"
          ? new Promise<void>(() => {})
          : Promise.resolve();
      },
      async abort() {
        aborted += 1;
      },
    },
  };
}

test("a settle inside prompt() is not lost", async () => {
  const fake = fakeChild({ settle: "sync" });
  const handle = startChildTurn({
    child: fake.child,
    text: "go",
    attempt: { attemptId: "a1", turnToken: "a1.1" },
    stallTimeoutMs: 60_000,
  });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, "settled");
  assert.equal(outcome.attemptId, "a1");
  assert.equal(outcome.turnToken, "a1.1");
});

test("the launch returns before a delayed settle", async () => {
  const fake = fakeChild({ settle: "async" });
  const handle = startChildTurn({
    child: fake.child,
    text: "go",
    attempt: { attemptId: "a2", turnToken: "a2.1" },
    stallTimeoutMs: 60_000,
  });
  assert.equal(fake.prompted.length, 1, "the prompt was launched immediately");
  assert.equal(await handle.outcome.then((o) => o.kind), "settled");
});

test("a rejected prompt settles once as rejected", async () => {
  const fake = fakeChild({ reject: "provider down" });
  const handle = startChildTurn({
    child: fake.child,
    text: "go",
    attempt: { attemptId: "a3", turnToken: "a3.1" },
    stallTimeoutMs: 60_000,
  });
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, "rejected");
  if (outcome.kind !== "rejected") return;
  assert.match(outcome.error, /provider down/);
});

test("a silent turn stalls and aborts the child", async () => {
  const clock = manualClock();
  const fake = fakeChild({ settle: "never" });
  const handle = startChildTurn({
    child: fake.child,
    text: "go",
    attempt: { attemptId: "a4", turnToken: "a4.1" },
    stallTimeoutMs: 61_000,
    shellMaxTimeoutSeconds: 1,
    now: clock.now,
    setTimer: clock.setTimer,
  });
  clock.advance(61_000);
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, "stalled");
  assert.equal(fake.aborted(), 1);
});

test("a child event renews the silence window", async () => {
  const clock = manualClock();
  const fake = fakeChild({ settle: "never" });
  const handle = startChildTurn({
    child: fake.child,
    text: "go",
    attempt: { attemptId: "a4b", turnToken: "a4b.1" },
    stallTimeoutMs: 61_000,
    shellMaxTimeoutSeconds: 1,
    now: clock.now,
    setTimer: clock.setTimer,
  });
  clock.advance(30_000);
  fake.emit({ type: "tool_execution_start" });
  clock.advance(30_000);
  assert.equal(fake.aborted(), 0, "the note renewed the window");
  clock.advance(31_000);
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, "stalled");
});

test("an explicit abort settles the turn as aborted, once", async () => {
  const fake = fakeChild({ settle: "never" });
  const handle = startChildTurn({
    child: fake.child,
    text: "go",
    attempt: { attemptId: "a5", turnToken: "a5.1" },
    stallTimeoutMs: 61_000,
  });
  await handle.abort();
  const outcome = await handle.outcome;
  assert.equal(outcome.kind, "aborted");
  assert.equal(fake.aborted(), 1);
});

test("the Director adapter records admission before the prompt", () => {
  const fake = fakeChild({ settle: "async" });
  const order: string[] = [];
  const result = launchDirectorTurn({
    child: fake.child,
    text: "kickoff",
    admission: {
      ref: "1",
      role: "planner",
      attemptId: "a6",
      turnToken: "a6.1",
      warm: false,
    },
    binding: {
      version: 1,
      rootSessionId: "root",
      childKey: "child-1",
      role: "planner",
      milestoneRef: "1",
      attemptId: "a6",
      turnToken: "a6.1",
      revision: 0,
      at: Date.now(),
    },
    stallTimeoutMs: 60_000,
    runtime: {
      onAdmitted: () => {
        order.push("admitted");
      },
      onOutcome: () => {
        order.push("outcome");
      },
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(order, ["admitted"]);
  assert.equal(fake.prompted.length, 1);
});

test("the Director adapter refuses without recording an admission", () => {
  const fake = fakeChild({ settle: "async" });
  let admitted = 0;
  const result = launchDirectorTurn({
    child: fake.child,
    text: "kickoff",
    admission: {
      ref: "1",
      role: "planner",
      attemptId: "",
      turnToken: "",
      warm: false,
    },
    binding: {
      version: 1,
      rootSessionId: "root",
      childKey: "child-1",
      role: "planner",
      milestoneRef: "1",
      attemptId: "",
      turnToken: "",
      revision: 0,
      at: Date.now(),
    },
    stallTimeoutMs: 60_000,
    runtime: {
      onAdmitted: () => {
        admitted += 1;
      },
      onOutcome: () => {},
    },
  });
  assert.equal(result.ok, false);
  assert.equal(admitted, 0);
  assert.equal(fake.prompted.length, 0);
});
