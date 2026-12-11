import test from "node:test";
import assert from "node:assert/strict";
import { AppPilotTaskLifecycle, type HelperDescriptor, type LifecycleHost, type TaskCustody, type TaskCustodyAdmission, type TaskCustodyOutcome, type TaskLifecycleClient } from "../task-lifecycle.ts";

type Signals = { entered: Promise<void>; release(): void };
function signal(): Signals {
  let release!: () => void;
  const entered = new Promise<void>(resolve => { release = resolve; });
  return { entered, release };
}
function descriptor(path = "trusted-helper.exe"): HelperDescriptor { return { path, transportIdentity: "host-transport-v1" }; }
class RecordingClient implements TaskLifecycleClient {
  closeCalls = 0;
  closeResult = true;
  closeFailure: Error | undefined;
  closeSafely(_timeoutMs: number): Promise<boolean> {
    this.closeCalls++;
    return Promise.resolve().then(() => {
      if (this.closeFailure) throw this.closeFailure;
      return this.closeResult;
    });
  }
}
function host(overrides: Partial<LifecycleHost<RecordingClient>> = {}, client = new RecordingClient()): LifecycleHost<RecordingClient> & { client: RecordingClient; calls: string[] } {
  const calls: string[] = [];
  return {
    client, calls,
    preflight: async () => { calls.push("preflight"); },
    isLive: () => true,
    start: async () => { calls.push("start"); return client; },
    initialize: async () => { calls.push("initialize"); },
    fence: () => { calls.push("fence"); },
    ...overrides,
  };
}
function lifecycle(h: LifecycleHost<RecordingClient>, deadlineMs = 500): AppPilotTaskLifecycle<RecordingClient> {
  return new AppPilotTaskLifecycle({ host: h, deadlineMs, closeTimeoutMs: Math.min(100, deadlineMs) });
}
const timeout = { timeout: 3_000 };

test("constructor is passive and explicit start owns one pinned attempt", timeout, async () => {
  const h = host();
  const owner = lifecycle(h);
  assert.deepEqual(h.calls, []);
  assert.equal(owner.status().phase, "starting");
  const first = owner.start(descriptor());
  assert.equal(owner.start(descriptor()), first);
  await first;
  assert.deepEqual(h.calls, ["preflight", "start", "initialize"]);
  await owner.stopAndDrain();
  assert.equal(h.client.closeCalls, 1);
  await assert.rejects(owner.start(descriptor("other.exe")), /pinned|fenced/);
});

test("stop during deferred preflight fences before any start callback", timeout, async () => {
  const entered = signal(), release = signal();
  const h = host({ preflight: async () => { entered.release(); await release.entered; } });
  const owner = lifecycle(h);
  const startup = owner.start(descriptor());
  await entered.entered;
  const stopping = owner.stopAndDrain();
  release.release();
  await assert.rejects(startup, /stopped during preflight/);
  await stopping;
  assert.equal(h.calls.includes("start"), false);
  assert.equal(owner.status().phase, "clean");
});

test("late client is captured, safely closed, and actual guardian ACK retained", timeout, async () => {
  const entered = signal(), release = signal(), client = new RecordingClient();
  const h = host({ start: async () => { entered.release(); await release.entered; return client; } }, client);
  const owner = lifecycle(h);
  const startup = owner.start(descriptor());
  await entered.entered;
  const stopping = owner.stopAndDrain();
  release.release();
  await assert.rejects(startup, /stopped during helper start/);
  await stopping;
  assert.equal(client.closeCalls, 1);
  assert.equal(owner.status().ownershipUncertain, false);
});

test("captured client initialization failure is clean only after true close ACK", timeout, async () => {
  const client = new RecordingClient();
  const h = host({ initialize: async () => { throw new Error("initialize failed"); } }, client);
  const owner = lifecycle(h);
  await assert.rejects(owner.start(descriptor()), /initialize failed/);
  await owner.stopAndDrain();
  assert.equal(client.closeCalls, 1);
  assert.equal(owner.status().phase, "clean");
});

test("possible spawn without returned handle is blocked as unverifiable", timeout, async () => {
  const entered = signal(), release = signal();
  const h = host({ start: async () => { entered.release(); await release.entered; throw new Error("lost start result"); } });
  const owner = lifecycle(h);
  const startup = owner.start(descriptor());
  await entered.entered;
  const stopping = owner.stopAndDrain();
  release.release();
  await assert.rejects(startup, /lost start result/);
  await assert.rejects(stopping, /unverifiable/);
  assert.equal(owner.status().ownershipUncertain, true);
  assert.equal(owner.status().phase, "blocked");
});

test("false or rejected safe-close acknowledgement blocks shutdown", timeout, async t => {
  for (const name of ["false", "rejected"] as const) {
    await t.test(name, async () => {
      const client = new RecordingClient();
      if (name === "false") client.closeResult = false;
      else client.closeFailure = new Error("guardian lost");
      const h = host({}, client), owner = lifecycle(h);
      await owner.start(descriptor());
      await assert.rejects(owner.stopAndDrain());
      assert.equal(owner.status().phase, "blocked");
      assert.equal(owner.status().ownershipUncertain, true);
    });
  }
});

test("active owned operation delays cleanup until its actual completion", timeout, async () => {
  const entered = signal(), release = signal(), hookEntered = signal();
  const h = host(), owner = lifecycle(h);
  const operation = owner.runOwned(async () => { entered.release(); await release.entered; });
  await entered.entered;
  owner.registerCleanup(() => { hookEntered.release(); });
  const stopping = owner.stopAndDrain();
  await assert.rejects(owner.runOwned(async () => {}), /fenced/);
  await assert.rejects(owner.start(descriptor()), /fenced/);
  assert.equal(owner.status().pendingOperations, 1);
  release.release();
  await operation;
  await hookEntered.entered;
  await stopping;
  assert.equal(owner.status().phase, "clean");
});

test("hook failure and direct reentrant stop are bounded failures", timeout, async () => {
  const h = host(), owner = lifecycle(h);
  await owner.start(descriptor());
  owner.registerCleanup(() => { throw new Error("cleanup failed"); });
  owner.registerCleanup(() => owner.stopAndDrain());
  await assert.rejects(owner.stopAndDrain(), /cleanup failed|own stop promise/);
  assert.equal(owner.status().phase, "blocked");
});

test("repeated stop returns the same public promise and closes a client once", timeout, async () => {
  const h = host(), owner = lifecycle(h);
  await owner.start(descriptor());
  const first = owner.stopAndDrain();
  const second = owner.stopAndDrain();
  assert.equal(first, second);
  await first;
  assert.equal(h.client.closeCalls, 1);
});

function startupError(ownership: "no-spawn" | "closed" | "unproven" | undefined): Error {
  const error = new Error("fixture startup failed");
  if (ownership) Object.defineProperty(error, "startupOwnership", { value: ownership, enumerable: false, configurable: true });
  return error;
}

test("a proved no-spawn or closed startup failure drains cleanly", timeout, async () => {
  for (const ownership of ["no-spawn", "closed"] as const) {
    const stages: string[] = [];
    const h = host({ start: async () => { throw startupError(ownership); }, onStage: (stage) => { stages.push(stage); } });
    const owner = lifecycle(h);
    await assert.rejects(owner.start(descriptor()));
    assert.equal(owner.status().ownershipUncertain, false, `${ownership} ownership is proved`);
    assert.equal(owner.status().failureStage, "worker-spawn");
    await owner.stopAndDrain();
    assert.ok(stages.includes("drain"), "the bounded drain still runs");
    assert.equal(owner.status().phase, "clean");
  }
});

test("an unproved spawned startup failure latches uncertainty and retains stage", timeout, async () => {
  for (const ownership of ["unproven", undefined] as const) {
    const h = host({ start: async () => { throw startupError(ownership); } });
    const owner = lifecycle(h);
    await assert.rejects(owner.start(descriptor()));
    assert.equal(owner.status().ownershipUncertain, true);
    assert.equal(owner.status().failureStage, "worker-spawn");
    await assert.rejects(owner.stopAndDrain(), /unverifiable|uncertain/);
    assert.equal(owner.status().phase, "blocked");
  }
});

test("journal admission failure is named at its own stage and is not a spawn", timeout, async () => {
  const h = host({
    onStage: () => {},
  });
  const owner = new AppPilotTaskLifecycle<RecordingClient>({
    host: h,
    deadlineMs: 500,
    closeTimeoutMs: 100,
    custody: {
      admit: async () => { throw new Error("JOURNAL_CUSTODY_HELD"); },
      terminal: async () => {},
      drain: async () => {},
      fence: () => {},
    },
  });
  await assert.rejects(owner.start(descriptor()), /custody blocked/);
  assert.equal(owner.status().failureStage, "journal-admission");
  assert.equal(h.calls.includes("start"), false, "no spawn follows a refused admission");
});

test("a journal admission refusal carries its bounded code and stage to the caller", timeout, async () => {
  const h = host();
  const owner = new AppPilotTaskLifecycle<RecordingClient>({
    host: h,
    deadlineMs: 500,
    closeTimeoutMs: 100,
    custody: {
      admit: async () => { throw Object.assign(new Error("unresolved custody blocks admission"), { code: "JOURNAL_CUSTODY_HELD" }); },
      terminal: async () => {},
      drain: async () => {},
      fence: () => {},
    },
  });
  await assert.rejects(owner.start(descriptor()), (error: unknown) => {
    assert.equal((error as { code?: string }).code, "JOURNAL_CUSTODY_HELD");
    assert.equal((error as { stage?: string }).stage, "journal-admission");
    return true;
  });
});

test("a terminal publication failure keeps custody and reports blocked, never clean", timeout, async () => {
  let terminalCalls = 0;
  const owner = new AppPilotTaskLifecycle<RecordingClient>({
    host: host(),
    deadlineMs: 500,
    closeTimeoutMs: 100,
    custody: {
      admit: async () => ({ id: "custody-1", durable: true, replayable: false }),
      terminal: async () => { terminalCalls++; throw new Error("journal terminal publication failed"); },
      drain: async () => {},
      fence: () => {},
    },
  });
  await owner.start(descriptor());
  await assert.rejects(owner.stopAndDrain(), /terminal publication failed/);
  assert.equal(terminalCalls, 1);
  assert.equal(owner.status().phase, "blocked", "an unpublished terminal receipt is not a clean shutdown");
});

function custodyRecorder(): { calls: string[]; custody: TaskCustody } {
  const calls: string[] = [];
  return {
    calls,
    custody: {
      admit: async () => ({ id: "custody-1", durable: true, replayable: false }),
      terminal: async (_admission: TaskCustodyAdmission, outcome: TaskCustodyOutcome) => { calls.push(`terminal:${outcome}`); },
      drain: async (_admission: TaskCustodyAdmission, ack: "drained" | "cleanup-uncertain" | "not-supported") => { calls.push(`drain:${ack}`); },
      fence: () => {},
    },
  };
}

test("a captured-client grant-init failure drains blocked after a proved close", timeout, async () => {
  const client = new RecordingClient();
  const rec = custodyRecorder();
  const owner = new AppPilotTaskLifecycle<RecordingClient>({
    host: host({ initialize: async () => { throw new Error("grant-init failed"); } }, client),
    deadlineMs: 500,
    closeTimeoutMs: 100,
    custody: rec.custody,
  });
  await assert.rejects(owner.start(descriptor()), /grant-init failed/);
  assert.equal(await owner.drainFailedStart(), true);
  assert.equal(client.closeCalls, 1);
  assert.deepEqual(rec.calls, ["terminal:blocked", "drain:drained"]);
});

test("a captured-client grant-init failure with an unproved close stays held", timeout, async () => {
  const client = new RecordingClient();
  client.closeResult = false;
  const rec = custodyRecorder();
  const owner = new AppPilotTaskLifecycle<RecordingClient>({
    host: host({ initialize: async () => { throw new Error("grant-init failed"); } }, client),
    deadlineMs: 500,
    closeTimeoutMs: 100,
    custody: rec.custody,
  });
  await assert.rejects(owner.start(descriptor()), /grant-init failed/);
  assert.equal(await owner.drainFailedStart(), false);
  assert.deepEqual(rec.calls, ["terminal:blocked"]);
});

test("a no-client unproved spawn refuses to drain", timeout, async () => {
  const rec = custodyRecorder();
  const owner = new AppPilotTaskLifecycle<RecordingClient>({
    host: host({ start: async () => { throw startupError("unproven"); } }),
    deadlineMs: 500,
    closeTimeoutMs: 100,
    custody: rec.custody,
  });
  await assert.rejects(owner.start(descriptor()));
  assert.equal(await owner.drainFailedStart(), false);
  assert.deepEqual(rec.calls, ["terminal:uncertain"]);
});

test("a clean drain after a dispatched effect publishes shutdown, never uncertain", timeout, async () => {
  const rec = custodyRecorder();
  const owner = new AppPilotTaskLifecycle<RecordingClient>({ host: host(), deadlineMs: 500, closeTimeoutMs: 100, custody: rec.custody });
  await owner.start(descriptor());
  await owner.runOwned(async () => undefined);
  await owner.stopAndDrain("shutdown");
  assert.ok(rec.calls.includes("terminal:shutdown"));
  assert.equal(rec.calls.includes("terminal:uncertain"), false);
  assert.ok(rec.calls.includes("drain:drained"));
});
