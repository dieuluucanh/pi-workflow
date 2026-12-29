/**
 * Workflow Extension — Orchestrator child controller.
 *
 * The controller owns one in-process Build child: start/settle/pause/resume and
 * now live model switching + telemetry. These tests pin the parts that are easy
 * to get subtly wrong:
 *
 *   - a `/profile`-driven switch reaches a RUNNING child and never disposes it;
 *   - a switch refused by the SDK/auth keeps the child and the row untouched;
 *   - a switch that raced `prepare()` is reconciled before the first prompt,
 *     and a refused prepared switch is replaced by a fresh child;
 *   - resume does not prompt until an in-flight switch has finished;
 *   - pause freezes elapsed and settle still publishes stats.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createOrchestratorChildController,
  formatDeadlineNudge,
  type ChildSettledInput,
  type CreateChildInput,
  type OrchestratorChildOp,
  type OrchestratorChildState,
} from "./orchestrator-child-controller.ts";
import { OrchestratorKickoffOverflowError } from "./orchestrator-child-contract.ts";
import type { InProcessChildSession } from "./in-process-child.ts";
import type { ChildModelRef } from "./child-stats.ts";

interface FakeChildOptions {
  model?: ChildModelRef;
  /** Undefined means "this session cannot switch models". */
  setModel?: (
    provider: string,
    id: string,
    thinking?: string,
  ) => Promise<{ ok: true; model: ChildModelRef } | { ok: false; error: string }>;
  stats?: {
    model?: ChildModelRef;
    tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
    context?: { tokens: number | null; contextWindow: number; percent: number | null };
  };
}

function makeChild(options: FakeChildOptions = {}) {
  const calls = {
    prompts: [] as string[],
    aborts: 0,
    disposes: 0,
    setModels: [] as Array<{ provider: string; id: string; thinking?: string }>,
  };
  const listeners: Array<(event: unknown) => void> = [];
  let streaming = false;
  let disposed = false;
  let model: ChildModelRef | undefined = options.model
    ? { ...options.model }
    : undefined;
  const child: InProcessChildSession = {
    sessionId: "fake-session",
    get modelLabel() {
      return model ? `${model.provider}/${model.id}` : "fake/model";
    },
    subscribe(listener) {
      listeners.push(listener);
      return () => {
        const i = listeners.indexOf(listener);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    async prompt(text) {
      calls.prompts.push(text);
      streaming = true;
    },
    async followUp(text) {
      calls.prompts.push(text);
    },
    async abort() {
      calls.aborts += 1;
      streaming = false;
    },
    isStreaming() {
      return streaming && !disposed;
    },
    dispose() {
      calls.disposes += 1;
      disposed = true;
      streaming = false;
      listeners.length = 0;
    },
    currentModel() {
      return model ? { ...model } : undefined;
    },
    stats() {
      if (!options.stats) return model ? { model: { ...model } } : undefined;
      return {
        ...(options.stats.model ? { model: { ...options.stats.model } } : {}),
        ...(options.stats.tokens ? { tokens: { ...options.stats.tokens } } : {}),
        ...(options.stats.context ? { context: { ...options.stats.context } } : {}),
      };
    },
  };
  if (options.setModel) {
    child.setModel = async (provider, id, thinking) => {
      calls.setModels.push({ provider, id, ...(thinking ? { thinking } : {}) });
      const result = await options.setModel!(provider, id, thinking);
      if (result.ok) model = { ...result.model };
      return result;
    };
  }
  return {
    child,
    calls,
    emit: (event: unknown) => {
      for (const listener of [...listeners]) listener(event);
    },
    setStreaming: (value: boolean) => {
      streaming = value;
    },
  };
}

const BASE = {
  sessionId: "s1",
  taskId: "task-1",
  attemptId: "a1",
  ref: "1",
  total: 1,
};

/** A controller whose ports are all no-ops; tests override what they need. */
function makeController(over: {
  create?: () => Promise<{
    ok: boolean;
    child?: InProcessChildSession;
    modelLabel?: string;
    error?: string;
  }>;
  desiredModel?: () => { provider: string; id: string; thinking?: string } | undefined;
  onSettled?: (input: ChildSettledInput) => void | Promise<void>;
  settleReportTimeoutMs?: number;
  continueGraceMs?: number;
  buildPrompt?: (input: { attemptId: string; repair?: string }) => string;
} = {}) {
  const states: OrchestratorChildState[] = [];
  const ops: Array<{ kind: string; text: string }> = [];
  const settled: unknown[] = [];
  const errors: string[] = [];
  const aborted: unknown[] = [];
  let creates = 0;
  const controller = createOrchestratorChildController({
    create: async () => {
      creates += 1;
      return over.create ? over.create() : (() => {
        const fake = makeChild();
        return { ok: true, child: fake.child, modelLabel: "fake/model" };
      })();
    },
    buildPrompt: over.buildPrompt ?? (() => "kickoff"),
    onState: (state: OrchestratorChildState) => states.push(state),
    onOps: (list: OrchestratorChildOp[]) =>
      ops.push(...list.map((op) => ({ kind: op.kind, text: op.text }))),
    onSettled: (input: ChildSettledInput) => {
      settled.push(input);
      return over.onSettled?.(input);
    },
    onError: ({ error }: { error: string }) => {
      errors.push(error);
    },
    onAborted: (input: unknown) => {
      aborted.push(input);
    },
    ...(over.desiredModel ? { desiredModel: over.desiredModel } : {}),
    ...(over.settleReportTimeoutMs === undefined
      ? {}
      : { settleReportTimeoutMs: over.settleReportTimeoutMs }),
    ...(over.continueGraceMs === undefined
      ? {}
      : { continueGraceMs: over.continueGraceMs }),
    now: () => 1_000,
  } as never);
  return {
    controller,
    states,
    ops,
    settled,
    errors,
    aborted,
    creates: () => creates,
  };
}

test("controller: a live switch reaches a RUNNING child without disposing it", async () => {
  const fake = makeChild({
    model: { provider: "old", id: "m", thinking: "low" },
    setModel: async (provider, id, thinking) => ({
      ok: true,
      model: { provider, id, ...(thinking ? { thinking } : {}) },
    }),
  });
  const { controller, states, ops } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "old/m" }),
  });
  await controller.start(BASE);
  const result = await controller.applyModel({
    provider: "new",
    id: "m2",
    thinking: "high",
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.deepEqual(fake.calls.setModels, [
    { provider: "new", id: "m2", thinking: "high" },
  ]);
  assert.equal(fake.calls.disposes, 0, "a switch never disposes the child");
  assert.equal(fake.calls.aborts, 0, "a switch never aborts the child");
  assert.equal(controller.state().phase, "running");
  assert.equal(controller.state().modelLabel, "new/m2");
  assert.equal(controller.state().thinking, "high");
  assert.ok(
    ops.some((op) => op.text.includes("model → new/m2 (high)")),
    "the transcript records the switch",
  );
  assert.equal(states.at(-1)?.modelLabel, "new/m2");
});

test("controller: switching to the same model is a no-op", async () => {
  const fake = makeChild({
    model: { provider: "open", id: "m", thinking: "high" },
    setModel: async (provider, id, thinking) => ({
      ok: true,
      model: { provider, id, ...(thinking ? { thinking } : {}) },
    }),
  });
  const { controller } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "open/m" }),
  });
  await controller.start(BASE);
  const result = await controller.applyModel({
    provider: "open",
    id: "m",
    thinking: "high",
  });
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(fake.calls.setModels.length, 0);
});

test("controller: a refused switch keeps the child and reports the error", async () => {
  const fake = makeChild({
    model: { provider: "old", id: "m" },
    setModel: async () => ({ ok: false, error: "No API key for provider" }),
  });
  const { controller } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "old/m" }),
  });
  await controller.start(BASE);
  const result = await controller.applyModel({ provider: "new", id: "m2" });
  assert.equal(result.ok, false);
  assert.match(String(result.error), /No API key/);
  assert.equal(controller.state().phase, "running", "the row is not blocked");
  assert.equal(controller.state().modelLabel, "old/m");
  assert.equal(fake.calls.disposes, 0);
});

test("controller: an unsupported session refuses the switch by name", async () => {
  const fake = makeChild({ model: { provider: "old", id: "m" } });
  const { controller } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "old/m" }),
  });
  await controller.start(BASE);
  const result = await controller.applyModel({ provider: "new", id: "m2" });
  assert.equal(result.ok, false);
  assert.match(String(result.error), /cannot switch models/);
});

test("controller: applyModel with no child is a clean refusal", async () => {
  const { controller } = makeController();
  const result = await controller.applyModel({ provider: "new", id: "m2" });
  assert.equal(result.ok, false);
  assert.match(String(result.error), /no child is active/);
});

test("controller: a finishing child is not switched", async () => {
  const fake = makeChild({ model: { provider: "old", id: "m" } });
  const { controller } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "old/m" }),
  });
  await controller.start(BASE);
  fake.emit({ type: "agent_settled" });
  const result = await controller.applyModel({ provider: "new", id: "m2" });
  assert.equal(result.ok, false);
  assert.match(String(result.error), /finishing/);
});

test("controller: a switch that raced prepare() is applied before the first prompt", async () => {
  const fake = makeChild({
    model: { provider: "old", id: "m" },
    setModel: async (provider, id, thinking) => ({
      ok: true,
      model: { provider, id, ...(thinking ? { thinking } : {}) },
    }),
  });
  const { controller, creates } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "old/m" }),
    desiredModel: () => ({ provider: "new", id: "m2", thinking: "high" }),
  });
  await controller.prepare(BASE);
  // The profile switched between prepare() and start().
  const started = await controller.start(BASE);
  assert.equal(started.ok, true);
  assert.deepEqual(fake.calls.setModels, [
    { provider: "new", id: "m2", thinking: "high" },
  ]);
  assert.equal(creates(), 1, "the prepared child was reused, not recreated");
  assert.equal(fake.calls.prompts.length, 1);
  assert.equal(controller.state().modelLabel, "new/m2");
});

test("controller: a refused prepared switch falls back to a fresh child", async () => {
  const first = makeChild({
    model: { provider: "old", id: "m" },
    setModel: async () => ({ ok: false, error: "not in the child registry" }),
  });
  const second = makeChild({ model: { provider: "new", id: "m2" } });
  let created = 0;
  const { controller } = makeController({
    create: async () => {
      created += 1;
      return created === 1
        ? { ok: true, child: first.child, modelLabel: "old/m" }
        : { ok: true, child: second.child, modelLabel: "new/m2" };
    },
    desiredModel: () => ({ provider: "new", id: "m2" }),
  });
  await controller.prepare(BASE);
  const started = await controller.start(BASE);
  assert.equal(started.ok, true);
  assert.equal(created, 2, "a refused prepared switch is replaced");
  assert.equal(first.calls.disposes, 1, "the unusable prepared child is released");
  assert.equal(second.calls.prompts.length, 1);
  assert.equal(controller.state().modelLabel, "new/m2");
});

test("controller: resume waits for an in-flight switch before prompting", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fake = makeChild({
    model: { provider: "old", id: "m" },
    setModel: async (provider, id, thinking) => {
      await gate;
      return { ok: true, model: { provider, id, ...(thinking ? { thinking } : {}) } };
    },
  });
  // The desired model changes AFTER the child started: otherwise `start()`
  // would reconcile into the same gated switch and never reach the test body.
  let desired: { provider: string; id: string; thinking?: string } | undefined;
  const { controller } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "old/m" }),
    desiredModel: () => desired,
  });
  await controller.start(BASE);
  await controller.pause();
  assert.equal(controller.state().pausedAt, 1_000, "pause freezes elapsed");

  desired = { provider: "new", id: "m2" };
  const switching = controller.applyModel({ provider: "new", id: "m2" });
  const resuming = controller.resume();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(
    fake.calls.prompts.length,
    1,
    "resume must not prompt while the switch is still in flight",
  );

  release();
  await switching;
  assert.equal(await resuming, true);
  assert.equal(fake.calls.prompts.length, 2, "the resume prompt lands after the switch");
  assert.equal(controller.state().pausedAt, undefined);
  assert.equal(controller.state().phase, "running");
});

test("controller: pause freezes elapsed and resume clears it", async () => {
  const fake = makeChild({ model: { provider: "open", id: "m" } });
  const { controller } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "open/m" }),
  });
  await controller.start(BASE);
  assert.equal(controller.state().pausedAt, undefined);
  await controller.pause();
  assert.equal(controller.state().phase, "paused");
  assert.equal(controller.state().pausedAt, 1_000);
  assert.equal(await controller.resume(), true);
  assert.equal(controller.state().pausedAt, undefined);
});

test("controller: settle publishes the child's stats", async () => {
  const fake = makeChild({
    model: { provider: "open", id: "m", thinking: "high" },
    stats: {
      model: { provider: "open", id: "m", thinking: "high" },
      tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150 },
      context: { tokens: 1_000, contextWindow: 200_000, percent: 0.5 },
    },
  });
  const { controller, states, settled } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "open/m" }),
  });
  await controller.start(BASE);
  fake.emit({ type: "message_end", message: { role: "assistant", content: [] } });
  const withStats = states.filter((state) => state.stats !== undefined);
  assert.ok(withStats.length > 0, "stats are published");
  const last = withStats.at(-1)!;
  assert.equal(last.stats?.context?.percent, 0.5);
  assert.equal(last.stats?.tokens?.total, 150);
  assert.equal(last.thinking, "high");

  fake.emit({ type: "agent_settled" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(settled.length, 1, "settle still runs");
  assert.equal(
    controller.state().phase,
    "reported",
    "a recorded report retains the child warmly instead of releasing it",
  );
  assert.equal(controller.ownsChild(), true, "reported is an owned phase");
  assert.equal(fake.calls.disposes, 0, "the retained session is not disposed");
  const release = await controller.releaseForAcceptance("a1");
  assert.deepEqual(release, { ok: true, released: true });
  assert.equal(fake.calls.disposes, 1, "release disposes the retained session");
  assert.equal(controller.state().phase, "idle");
});

test("controller: report wake is delivered only after the controller enters reported", async () => {
  const fake = makeChild();
  const states: string[] = [];
  let phaseInSettle: string | undefined;
  let phaseInReported: string | undefined;
  let disposeInReported = -1;
  const controller = createOrchestratorChildController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
    buildPrompt: () => "kickoff",
    onState: (state) => {
      if (states.at(-1) !== state.phase) states.push(state.phase);
    },
    onSettled: () => {
      phaseInSettle = controller.state().phase;
      return undefined;
    },
    onReported: () => {
      phaseInReported = controller.state().phase;
      disposeInReported = fake.calls.disposes;
    },
  });
  await controller.start(BASE);
  fake.emit({ type: "agent_settled" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(phaseInSettle, "settling");
  assert.equal(phaseInReported, "reported");
  assert.equal(disposeInReported, 0);
  assert.deepEqual(states, ["starting", "running", "settling", "reported"]);
  assert.equal((await controller.releaseForAcceptance("a1")).ok, true);
  assert.equal(fake.calls.disposes, 1);
});

test("controller: the settle event carries the final todos and policy refusals", async () => {
  const fake = makeChild({ model: { provider: "open", id: "m" } });
  const { controller, settled } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "open/m" }),
  });
  await controller.start(BASE);
  fake.emit({
    type: "tool_execution_end",
    toolName: "workflow_todo",
    isError: false,
    result: {
      details: {
        todos: [
          { step: 1, text: "Write the change", status: "completed" },
          {
            step: 2,
            text: "Commit (blocked: commitPolicy=never)",
            status: "cancelled",
          },
        ],
      },
    },
  });
  fake.emit({
    type: "tool_execution_end",
    toolName: "bash",
    isError: true,
    result: {
      content: [
        {
          type: "text",
          text: "Commit policy is 'never' (workflow.commitPolicy): `git add` is blocked.",
        },
      ],
    },
  });
  fake.emit({ type: "agent_end", messages: [{ role: "assistant", content: "done" }] });
  fake.emit({ type: "agent_settled" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  const input = settled[0] as ChildSettledInput;
  assert.equal(input.todos.length, 2);
  assert.equal(input.todos[1]?.status, "cancelled");
  assert.equal(input.policyRefusals.length, 1);
  assert.match(input.policyRefusals[0] ?? "", /Commit policy is 'never'/);
});

test("controller: validated empty TODO snapshot clears the parent view, malformed snapshot keeps it", async () => {
  const fake = makeChild();
  const { controller, states } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "open/m" }),
  });
  await controller.start(BASE);
  fake.emit({
    type: "tool_execution_end",
    toolName: "workflow_todo",
    isError: false,
    result: { details: { todos: [{ step: 1, text: "keep me", status: "pending" }] } },
  });
  assert.equal(controller.state().todos.length, 1);
  fake.emit({
    type: "tool_execution_end",
    toolName: "workflow_todo",
    isError: false,
    result: { details: { todos: [] } },
  });
  assert.deepEqual(controller.state().todos, []);
  assert.equal(states.at(-1)?.todos.length, 0);
  // Omitted details are not an explicit clear.
  fake.emit({
    type: "tool_execution_end",
    toolName: "workflow_todo",
    isError: false,
    result: { details: {} },
  });
  assert.deepEqual(controller.state().todos, []);
});

test("controller: a hung settle report fails, releases and never wedges settling", async () => {
  const fake = makeChild();
  const { controller, errors } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
    settleReportTimeoutMs: 20,
    onSettled: () => new Promise<void>(() => {}),
  });
  await controller.start(BASE);
  fake.emit({ type: "agent_settled" });
  assert.equal(controller.state().phase, "settling");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(controller.state().phase, "disposed");
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? "", /report was not recorded/);
  assert.equal(fake.calls.disposes, 1);
});

test("controller: stats reads are bounded and the final read is not skipped", async () => {
  let reads = 0;
  const fake = makeChild({
    model: { provider: "open", id: "m" },
    stats: {
      model: { provider: "open", id: "m" },
      context: { tokens: 10, contextWindow: 100, percent: 10 },
    },
  });
  const original = fake.child.stats!;
  fake.child.stats = () => {
    reads += 1;
    return original();
  };
  const { controller, states } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "open/m" }),
  });
  await controller.start(BASE);
  const readsAfterStart = reads;
  assert.ok(readsAfterStart >= 1, "start takes one read");
  const before = states.length;
  // A burst of entries used to probe O(entries) stats on every event.
  for (let index = 0; index < 20; index += 1) {
    fake.emit({ type: "entry_appended", entry: { type: "message" } });
  }
  fake.emit({ type: "message_end", message: {} });
  assert.equal(
    reads,
    readsAfterStart,
    "entry/message events are not a stats boundary",
  );
  assert.equal(
    states.length - before,
    0,
    "an unchanged stats snapshot is not republished",
  );
  // A completed turn reads once; settlement takes the final exact read.
  fake.emit({ type: "agent_end", messages: [] });
  assert.equal(reads, readsAfterStart + 1, "agent_end probes once");
  fake.emit({ type: "agent_settled" });
  assert.equal(
    reads,
    readsAfterStart + 2,
    "settlement takes the final exact read",
  );
});

// ── Pause/resume safety (deferred child, repeated Esc) ───────────────

interface DeferredChild {
  sessionId: string;
  modelLabel: string;
  promptCalls: number;
  abortCalls: number;
  disposeCalls: number;
  subscribe(listener: (event: unknown) => void): () => void;
  prompt(text: string): Promise<void>;
  followUp(text: string): Promise<void>;
  abort(): Promise<void>;
  isStreaming(): boolean;
  dispose(): void;
  emit(event: unknown): void;
  finishPrompt(): void;
  releaseAbort(): void;
  rejectPrompt(error: Error): void;
}

function makeDeferredChild(holdAbort = false): DeferredChild {
  const listeners = new Set<(event: unknown) => void>();
  let promptResolve: (() => void) | undefined;
  let promptReject: ((error: Error) => void) | undefined;
  let abortResolve: (() => void) | undefined;
  let disposed = false;
  const child: DeferredChild = {
    sessionId: "fake-session",
    modelLabel: "builder/fake",
    promptCalls: 0,
    abortCalls: 0,
    disposeCalls: 0,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prompt() {
      child.promptCalls += 1;
      return new Promise<void>((resolve, reject) => {
        promptResolve = resolve;
        promptReject = reject;
      });
    },
    async followUp() {
      await child.prompt("");
    },
    abort() {
      child.abortCalls += 1;
      if (!holdAbort) return Promise.resolve();
      return new Promise<void>((resolve) => {
        abortResolve = resolve;
      });
    },
    isStreaming() {
      return !disposed;
    },
    dispose() {
      child.disposeCalls += 1;
      disposed = true;
      listeners.clear();
    },
    emit(event) {
      for (const listener of [...listeners]) listener(event);
    },
    finishPrompt() {
      const resolve = promptResolve;
      promptResolve = undefined;
      resolve?.();
    },
    releaseAbort() {
      const resolve = abortResolve;
      abortResolve = undefined;
      resolve?.();
    },
    rejectPrompt(error) {
      const reject = promptReject;
      promptReject = undefined;
      reject?.(error);
    },
  };
  return child;
}

function makeDeferredHarness(options: { timeoutMs?: number; createDeferred?: boolean; holdAbort?: boolean; continueGraceMs?: number } = {}) {
  const child = makeDeferredChild(options.holdAbort === true);
  const states: OrchestratorChildState[] = [];
  const errors: string[] = [];
  const aborted: string[] = [];
  let settled = 0;
  let create: ((value: { ok: true; child: DeferredChild; modelLabel: string }) => void) | undefined;
  const controller = createOrchestratorChildController({
    create: (_input: CreateChildInput) => {
      if (options.createDeferred === true) {
        return new Promise((resolve) => {
          create = resolve as never;
        });
      }
      return Promise.resolve({ ok: true, child, modelLabel: child.modelLabel });
    },
    buildPrompt: () => "do the row",
    onState: (state) => states.push(state),
    onError: ({ error }) => {
      errors.push(error);
    },
    onAborted: ({ reason }) => {
      aborted.push(reason);
    },
    onSettled: () => {
      settled += 1;
    },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.continueGraceMs === undefined
      ? {}
      : { continueGraceMs: options.continueGraceMs }),
  });
  return {
    controller,
    child,
    states,
    errors,
    aborted,
    settled: () => settled,
    resolveCreate() {
      create?.({ ok: true, child, modelLabel: child.modelLabel });
    },
  };
}

async function waitForDeferred(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const deferredStartInput: CreateChildInput = {
  sessionId: "session-1",
  taskId: "task-1",
  attemptId: "attempt-1",
  ref: "1",
  total: 3,
};

test("repeated pause aborts once and keeps the warm child", async () => {
  const h = makeDeferredHarness();
  const running = h.controller.start(deferredStartInput);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");

  const first = h.controller.pause();
  const second = await h.controller.pause();
  assert.equal(second, false, "a pause already owns the invocation");
  assert.equal(await first, true);
  assert.equal(h.child.abortCalls, 1);
  assert.equal(h.child.disposeCalls, 0);
  assert.equal(h.controller.state().phase, "paused");
  assert.equal(h.controller.state().pausePending, false);

  // A late settlement from the paused run must not settle the row.
  h.child.emit({ type: "agent_settled" });
  assert.equal(h.settled(), 0);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.aborted, []);
  assert.equal(h.child.disposeCalls, 0);
  h.child.finishPrompt();
  await running;
});

test("a paused child is not failed by the old execution deadline", async () => {
  const h = makeDeferredHarness({ timeoutMs: 60 });
  const running = h.controller.start(deferredStartInput);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  await h.controller.pause();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(h.controller.state().phase, "paused");
  assert.deepEqual(h.errors, []);
  assert.equal(h.child.disposeCalls, 0);
  h.child.finishPrompt();
  await running;
});

test("a pause during child creation never prompts or leaks the session", async () => {
  const h = makeDeferredHarness({ createDeferred: true });
  const running = h.controller.start(deferredStartInput);
  await waitForDeferred(() => h.controller.state().phase === "starting", "starting");
  assert.equal(await h.controller.pause(), true);
  h.resolveCreate();
  await running;
  assert.equal(h.child.promptCalls, 0);
  assert.equal(h.child.disposeCalls, 0);
  assert.equal(h.controller.state().phase, "paused");
});

test("a paused prompt rejection is not reported as a child failure", async () => {
  const h = makeDeferredHarness();
  const running = h.controller.start(deferredStartInput);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  await h.controller.pause();
  h.child.rejectPrompt(new Error("aborted by pause"));
  await new Promise((resolve) => setTimeout(resolve, 5));
  const result = await running;
  assert.equal(result.ok, true);
  assert.deepEqual(h.errors, []);
  assert.equal(h.child.disposeCalls, 0);
});

test("start is a short admission and returns while the prompt is held", async () => {
  const h = makeDeferredHarness();
  const result = await h.controller.start(deferredStartInput);
  assert.equal(result.ok, true);
  assert.equal(h.controller.state().phase, "running");
  assert.equal(h.child.promptCalls, 1);
  h.child.finishPrompt();
  await new Promise((resolve) => setTimeout(resolve, 5));
});

test("a prompt rejection after admission reports one failure and releases", async () => {
  const h = makeDeferredHarness();
  const result = await h.controller.start(deferredStartInput);
  assert.equal(result.ok, true);
  h.child.rejectPrompt(new Error("network down"));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0] ?? "", /network down/);
  assert.equal(h.controller.state().phase, "disposed");
  assert.equal(h.child.disposeCalls, 1);
});

test("resume is a short admission and waits for pause settlement", async () => {
  const h = makeDeferredHarness({ holdAbort: true });
  const running = h.controller.start(deferredStartInput);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");

  const pausing = h.controller.pause();
  await waitForDeferred(() => h.controller.state().phase === "paused", "paused");
  const resuming = h.controller.resume();
  // The resume must not prompt before the abort settles.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.child.promptCalls, 1);

  h.child.releaseAbort();
  await pausing;
  assert.equal(await resuming, true);
  assert.equal(h.child.promptCalls, 2, "resume started exactly one new prompt");
  assert.equal(h.controller.state().phase, "running");
  assert.equal(h.child.disposeCalls, 0);

  // Admission returns while the resumed prompt is still pending.
  h.child.emit({ type: "agent_settled" });
  assert.equal(h.settled(), 1);
  // The original (pre-pause) prompt intentionally stays pending: the fake
  // abort does not reject it, exactly like an SDK abort that settles the run.
  void running;
});

test("a resumed child can be paused again without escalating", async () => {
  const h = makeDeferredHarness();
  const running = h.controller.start(deferredStartInput);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  await h.controller.pause();
  h.child.emit({ type: "agent_settled" });
  assert.equal(await h.controller.resume(), true);
  await waitForDeferred(() => h.controller.state().phase === "running", "resumed");

  assert.equal(await h.controller.pause(), true);
  assert.equal(h.child.abortCalls, 2);
  assert.equal(h.child.disposeCalls, 0);
  assert.deepEqual(h.aborted, []);
  void running;
});

test("a provider retry is visible without failing the row", async () => {
  const h = makeDeferredHarness();
  const running = h.controller.start(deferredStartInput);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  h.child.emit({ type: "auto_retry_start", errorMessage: "429" });
  assert.equal(h.controller.state().retrying, true);
  assert.equal(h.controller.state().phase, "running");
  h.child.emit({ type: "auto_retry_end", success: true });
  assert.equal(h.controller.state().retrying, false);
  assert.deepEqual(h.errors, []);
  h.child.finishPrompt();
  await running;
});

test("an explicit abort still reports the destructive callback once", async () => {
  const h = makeDeferredHarness();
  const running = h.controller.start(deferredStartInput);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  await h.controller.abort("user abort");
  assert.equal(h.child.abortCalls, 1);
  assert.equal(h.child.disposeCalls, 1);
  assert.deepEqual(h.aborted, ["user abort"]);
  assert.equal(h.controller.state().phase, "disposed");
  h.child.finishPrompt();
  await running;
});

// ── thinking-only live switches (profile/role plan step) ─────────────

test("controller: a thinking-only change reaches a RUNNING child with the same provider/id", async () => {
  const fake = makeChild({
    model: { provider: "p", id: "m" },
    setModel: async (provider, id, thinking) => ({
      ok: true,
      model: { provider, id, ...(thinking ? { thinking } : {}) },
    }),
  });
  const { controller, ops } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "p/m" }),
  });
  await controller.start(BASE);
  const result = await controller.applyModel({
    provider: "p",
    id: "m",
    thinking: "high",
  });
  assert.deepEqual(result, {
    ok: true,
    changed: true,
    model: { provider: "p", id: "m", thinking: "high" },
  });
  assert.deepEqual(fake.calls.setModels, [{ provider: "p", id: "m", thinking: "high" }]);
  assert.equal(controller.state().thinking, "high");
  assert.ok(
    ops.some((op) => op.text.includes("p/m (high)")),
    `onOps must fire a notice for the applied level (saw ${JSON.stringify(ops)})`,
  );
});

test("controller: a thinking-only change reaches a PREPARED child", async () => {
  const fake = makeChild({
    model: { provider: "p", id: "m" },
    setModel: async (provider, id, thinking) => ({
      ok: true,
      model: { provider, id, ...(thinking ? { thinking } : {}) },
    }),
  });
  const { controller } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "p/m" }),
  });
  await controller.prepare(BASE);
  const result = await controller.applyModel({
    provider: "p",
    id: "m",
    thinking: "xhigh",
  });
  assert.deepEqual(result, {
    ok: true,
    changed: true,
    model: { provider: "p", id: "m", thinking: "xhigh" },
  });
  assert.deepEqual(fake.calls.setModels, [{ provider: "p", id: "m", thinking: "xhigh" }]);
});

test("controller: a thinking-only desired-model change is applied while STARTING", async () => {
  const fake = makeChild({
    model: { provider: "p", id: "m" },
    setModel: async (provider, id, thinking) => ({
      ok: true,
      model: { provider, id, ...(thinking ? { thinking } : {}) },
    }),
  });
  let desired: { provider: string; id: string; thinking?: string } | undefined = {
    provider: "p",
    id: "m",
  };
  const { controller } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "p/m" }),
    desiredModel: () => desired,
  });
  await controller.prepare(BASE);
  // The profile switch lands between prepare() and start().
  desired = { provider: "p", id: "m", thinking: "medium" };
  const started = await controller.start(BASE);
  assert.equal(started.ok, true);
  assert.deepEqual(fake.calls.setModels, [{ provider: "p", id: "m", thinking: "medium" }]);
  assert.equal(controller.state().thinking, "medium");
});

test("controller: a refused thinking switch keeps the child and warns with both labels", async () => {
  const fake = makeChild({
    model: { provider: "p", id: "m", thinking: "low" },
    setModel: async () => ({ ok: false, error: "level not supported" }),
  });
  const { controller, ops } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "p/m" }),
  });
  await controller.start(BASE);
  const result = await controller.applyModel({
    provider: "p",
    id: "m",
    thinking: "high",
  });
  assert.equal(result.ok, false);
  assert.equal(controller.state().phase, "running", "a refusal keeps the child");
  assert.equal(fake.calls.disposes, 0);
  assert.ok(
    ops.some(
      (op) => op.text.includes("p/m (low)") && op.text.includes("p/m (high)"),
    ),
    `the refusal notice must name the kept and requested labels (saw ${JSON.stringify(ops)})`,
  );
});

function overflowError(): OrchestratorKickoffOverflowError {
  return new OrchestratorKickoffOverflowError({
    reason: "kickoff",
    actual: 12_001,
    allowed: 12_000,
    sections: [{ name: "row", chars: 12_001 }],
    message:
      "Assembled kickoff is 12001 characters; maximum is 12000. Section sizes: row 12001. Shorten instructions/repair or split future work; nothing was dispatched.",
  });
}

test("controller: a kickoff overflow is refused before adoption or prompt", async () => {
  const fake = makeChild();
  const { controller } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
    buildPrompt: () => {
      throw overflowError();
    },
  });
  assert.equal((await controller.prepare(BASE)).ok, true);
  const started = await controller.start(BASE);
  assert.equal(started.ok, false);
  assert.equal(started.code, "instruction_too_long");
  assert.match(String(started.error), /maximum is 12000/);
  assert.equal(fake.calls.prompts.length, 0, "nothing reached the child");
  assert.equal(fake.calls.disposes, 0, "the prepared session is not adopted");
  assert.equal(controller.state().phase, "idle", "no running/attempt state was published");
});

test("controller: an oversized repair leaves the held paused child untouched", async () => {
  let overflow = false;
  const fake = makeChild();
  const { controller } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
    buildPrompt: () => {
      if (overflow) throw overflowError();
      return "kickoff";
    },
  });
  await controller.start(BASE);
  await controller.pause();
  assert.equal(controller.state().phase, "paused");
  const abortsAfterPause = fake.calls.aborts;

  overflow = true;
  const refused = await controller.reenter("r".repeat(4_001));
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "instruction_too_long");
  assert.equal(controller.state().phase, "paused", "the held child stays paused");
  assert.equal(fake.calls.prompts.length, 1, "no repair prompt was submitted");
  assert.equal(fake.calls.aborts, abortsAfterPause, "the held child was not aborted");
  assert.equal(fake.calls.disposes, 0, "the held child was not released");

  overflow = false;
  const admitted = await controller.reenter("short repair");
  assert.equal(admitted.ok, true);
  assert.equal(controller.state().phase, "running");
  assert.equal(fake.calls.prompts.length, 2);
  assert.equal(fake.calls.prompts[1], "kickoff");
});

// ── Attempt evidence from documented tool events ─────────────────────

function settledTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

test("controller: recorded tool events become structured attempt evidence", async () => {
  const fake = makeChild();
  const { controller, settled } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
  });
  await controller.start(BASE);
  fake.emit({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "npm test" },
  });
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    isError: false,
    durationMs: 10,
    result: { structuredContent: { exit_code: 0 } },
  });
  // A duplicate end for the same real call identity must not double-count.
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    isError: false,
    durationMs: 10,
    result: { structuredContent: { exit_code: 0 } },
  });
  fake.emit({
    type: "tool_execution_start",
    toolCallId: "c2",
    toolName: "bash",
    args: { command: "npm run typecheck" },
  });
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "c2",
    toolName: "bash",
    isError: true,
    durationMs: 20,
    result: { structuredContent: { exit_code: 2 } },
  });
  fake.emit({
    type: "tool_execution_start",
    toolCallId: "c3",
    toolName: "bash",
    args: { command: "git commit -m done" },
  });
  // Documented: durationMs absent = the tool did not run (blocked).
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "c3",
    toolName: "bash",
    isError: true,
    result: {
      content: [
        {
          type: "text",
          text: "Commit policy is 'never' (workflow.commitPolicy): `git add` is blocked.",
        },
      ],
    },
  });
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "m1",
    toolName: "edit",
    isError: false,
    durationMs: 4,
    args: { path: "src/a.ts" },
  });
  fake.emit({ type: "agent_end", messages: [{ role: "assistant", content: "done" }] });
  fake.emit({ type: "agent_settled" });
  await settledTick();

  const input = settled[0] as ChildSettledInput;
  assert.equal(input.evidence.attemptId, "a1");
  assert.equal(input.evidence.commands.length, 3, "the duplicate is deduped");
  const byId = new Map(input.evidence.commands.map((c) => [c.id, c]));
  assert.equal(byId.get("c1")?.status, "exit");
  assert.equal(byId.get("c1")?.exitCode, 0);
  assert.equal(byId.get("c2")?.status, "exit");
  assert.equal(byId.get("c2")?.exitCode, 2);
  assert.equal(byId.get("c3")?.status, "not_run");
  assert.equal(input.evidence.skipped.length, 1);
  assert.equal(input.evidence.skipped[0]?.policy, true);
  assert.deepEqual(
    input.evidence.mutations.map((m) => m.path),
    ["src/a.ts"],
  );
});

test("controller: a missing result status stays unknown, never exit 0", async () => {
  const fake = makeChild();
  const { controller, settled } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
  });
  await controller.start(BASE);
  fake.emit({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "echo done" },
  });
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    isError: false,
    durationMs: 3,
    result: { content: [{ type: "text", text: "done" }] },
  });
  fake.emit({ type: "agent_settled" });
  await settledTick();
  const input = settled[0] as ChildSettledInput;
  assert.equal(input.evidence.commands[0]?.status, "unknown");
  assert.equal(input.evidence.commands[0]?.exitCode, undefined);
});

test("controller: an aborted in-flight command is cancelled evidence", async () => {
  const fake = makeChild();
  const { controller, aborted } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
  });
  await controller.start(BASE);
  fake.emit({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "npm test" },
  });
  await controller.abort("parent stop");
  assert.equal(aborted.length, 1);
  const input = aborted[0] as {
    evidence: { attemptId: string; commands: Array<{ status: string; id: string }> };
  };
  assert.equal(input.evidence.attemptId, "a1");
  assert.equal(input.evidence.commands.length, 1);
  assert.equal(input.evidence.commands[0]?.status, "cancelled");
});

test("controller: an explicit failure with exit 0 is not passing evidence", async () => {
  const fake = makeChild();
  const { controller, settled } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
  });
  await controller.start(BASE);
  fake.emit({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "npm test" },
  });
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    isError: true,
    durationMs: 3,
    result: { structuredContent: { exit_code: 0 } },
  });
  fake.emit({ type: "agent_settled" });
  await settledTick();
  const input = settled[0] as ChildSettledInput;
  assert.equal(input.evidence.commands[0]?.status, "error");
  assert.equal(input.evidence.commands[0]?.exitCode, 0);
  assert.equal(input.evidence.commandRetention?.omitted, 0);
});

test("controller: an early failure survives more than 40 later successes", async () => {
  const fake = makeChild();
  const { controller, settled } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
  });
  await controller.start(BASE);
  for (let index = 0; index < 45; index += 1) {
    const id = `c${index}`;
    fake.emit({
      type: "tool_execution_start",
      toolCallId: id,
      toolName: "bash",
      args: { command: index === 0 ? "npm test" : `npm test -- ${index}` },
    });
    fake.emit({
      type: "tool_execution_end",
      toolCallId: id,
      toolName: "bash",
      isError: index === 0,
      durationMs: 2,
      result: { structuredContent: { exit_code: index === 0 ? 1 : 0 } },
    });
  }
  fake.emit({ type: "agent_settled" });
  await settledTick();
  const input = settled[0] as ChildSettledInput;
  assert.equal(input.evidence.commands.length, 45);
  assert.equal(input.evidence.commands[0]?.status, "exit");
  assert.equal(input.evidence.commands[0]?.exitCode, 1);
  assert.equal(input.evidence.commandRetention?.observed, 45);
  assert.equal(input.evidence.commandRetention?.omitted, 0);
  assert.equal(input.evidence.commandRetention?.truncated, false);
});

test("controller: a new attempt starts with empty evidence", async () => {
  const fake = makeChild();
  const { controller, settled } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
  });
  await controller.start(BASE);
  fake.emit({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "npm test" },
  });
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    isError: false,
    durationMs: 3,
    result: { structuredContent: { exit_code: 0 } },
  });
  fake.emit({ type: "agent_settled" });
  await settledTick();
  await controller.start({ ...BASE, attemptId: "a2", sessionId: "s2" });
  assert.equal(controller.state().phase, "running");
  fake.emit({ type: "agent_settled" });
  await settledTick();
  const second = settled[1] as ChildSettledInput;
  assert.equal(second.evidence.attemptId, "a2");
  assert.equal(second.evidence.commands.length, 0);
});

// ── Acceptance release seam (row 7) ──────────────────────────────────

test("controller: releaseForAcceptance refuses a working child, then is idempotent when idle", async () => {
  const harness = makeDeferredHarness();
  void harness.controller.start(BASE);
  await waitForDeferred(
    () => harness.controller.state().phase === "running",
    "running",
  );
  assert.equal(harness.controller.ownsChild(), true);
  const stale = await harness.controller.releaseForAcceptance("another-attempt");
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "stale_attempt");
  const busy = await harness.controller.releaseForAcceptance("a1");
  assert.equal(busy.ok, false);
  if (!busy.ok) assert.equal(busy.code, "child_busy");
  assert.match(String(busy.text), /report|running/i);

  harness.child.finishPrompt();
  harness.child.emit({ type: "agent_settled" });
  await waitForDeferred(
    () => harness.controller.state().phase === "reported",
    "reported",
  );
  assert.equal(harness.controller.ownsChild(), true);
  const released = await harness.controller.releaseForAcceptance("a1");
  assert.deepEqual(released, { ok: true, released: true });
  assert.equal(harness.controller.state().phase, "idle");
  assert.equal(harness.controller.ownsChild(), false);
  const again = await harness.controller.releaseForAcceptance("a1");
  assert.deepEqual(again, { ok: true, released: false });
});

// ── Row 8: post-report warm retention and continuation ───────────────

test("controller: a recorded report admits a NEW round on the SAME child", async () => {
  const h = makeDeferredHarness();
  void h.controller.start(BASE);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  h.child.finishPrompt();
  h.child.emit({ type: "agent_settled" });
  await waitForDeferred(() => h.controller.state().phase === "reported", "reported");
  assert.equal(h.settled(), 1);
  assert.equal(h.child.disposeCalls, 0, "the session is retained, not released");
  assert.equal(h.controller.state().attemptId, "a1");

  // A late event from the reported round must not reach the next round.
  h.child.emit({
    type: "tool_execution_start",
    toolCallId: "late",
    toolName: "bash",
    args: { command: "echo late" },
  });

  const continued = await h.controller.reenter("finish the remaining check", {
    attemptId: "a2",
  });
  assert.deepEqual(continued, { ok: true, attemptId: "a2" });
  assert.equal(h.controller.state().phase, "running");
  assert.equal(h.controller.state().attemptId, "a2");
  assert.equal(h.child.promptCalls, 2, "the same child was re-prompted");
  assert.equal(h.child.disposeCalls, 0);
  assert.equal(h.settled(), 1, "the old report is not re-emitted");

  h.child.finishPrompt();
  h.child.emit({ type: "agent_settled" });
  await waitForDeferred(() => h.controller.state().phase === "reported", "reported 2");
  assert.equal(h.settled(), 2);
  const rounds = (await Promise.resolve(h.controller.state())).attemptId;
  assert.equal(rounds, "a2");
});

test("controller: reported continuation needs a new attempt id", async () => {
  const h = makeDeferredHarness();
  void h.controller.start(BASE);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  h.child.finishPrompt();
  h.child.emit({ type: "agent_settled" });
  await waitForDeferred(() => h.controller.state().phase === "reported", "reported");
  const refused = await h.controller.reenter("repair");
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "phase");
  assert.equal(h.controller.state().phase, "reported");
  assert.equal(h.child.promptCalls, 1);
  assert.equal(h.child.disposeCalls, 0);
});

test("controller: grace expiry releases once and refuses continuation", async () => {
  const h = makeDeferredHarness({ continueGraceMs: 25 });
  void h.controller.start(BASE);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  h.child.finishPrompt();
  h.child.emit({ type: "agent_settled" });
  await waitForDeferred(() => h.controller.state().phase === "reported", "reported");
  await waitForDeferred(() => h.controller.state().phase === "idle", "expiry release");
  assert.equal(h.child.disposeCalls, 1, "the held session is disposed exactly once");
  assert.equal(h.controller.state().lastRelease?.reason, "grace_expired");
  assert.equal(h.controller.state().lastRelease?.attemptId, "a1");
  assert.equal(h.controller.ownsChild(), false);
  assert.equal(h.settled(), 1, "the recorded report is preserved");

  const refused = await h.controller.reenter("repair", { attemptId: "a2" });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "phase");
  assert.equal(h.child.promptCalls, 1, "no prompt after release");
  assert.equal(h.child.disposeCalls, 1, "release stays idempotent");
});

test("controller: a continue disarms the retention timer (no newer-round release)", async () => {
  const h = makeDeferredHarness({ continueGraceMs: 30 });
  void h.controller.start(BASE);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  h.child.finishPrompt();
  h.child.emit({ type: "agent_settled" });
  await waitForDeferred(() => h.controller.state().phase === "reported", "reported");
  const continued = await h.controller.reenter("repair", { attemptId: "a2" });
  assert.equal(continued.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(h.controller.state().phase, "running", "a stale timer never releases");
  assert.equal(h.child.disposeCalls, 0);
  await h.controller.dispose();
  assert.equal(h.controller.state().phase, "disposed");
});

test("controller: oversized continue leaves the reported child and its window intact", async () => {
  let overflow = false;
  const fake = makeChild();
  const { controller } = makeController({
    continueGraceMs: 60_000,
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
    buildPrompt: () => {
      if (overflow) throw overflowError();
      return "kickoff";
    },
  });
  await controller.start(BASE);
  fake.emit({ type: "agent_settled" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(controller.state().phase, "reported");
  const continueUntil = controller.state().continueUntil;
  overflow = true;
  const refused = await controller.reenter("r".repeat(4_001), { attemptId: "a2" });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "instruction_too_long");
  assert.equal(controller.state().phase, "reported");
  assert.equal(controller.state().attemptId, "a1");
  assert.equal(controller.state().continueUntil, continueUntil, "the grace deadline is not extended");
  assert.equal(fake.calls.prompts.length, 1);
  assert.equal(fake.calls.disposes, 0);
});

test("controller: a continue prompt rejection reports exactly once and releases", async () => {
  const h = makeDeferredHarness();
  void h.controller.start(BASE);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  h.child.finishPrompt();
  h.child.emit({ type: "agent_settled" });
  await waitForDeferred(() => h.controller.state().phase === "reported", "reported");
  const continued = await h.controller.reenter("repair", { attemptId: "a2" });
  assert.equal(continued.ok, true);
  h.child.rejectPrompt(new Error("provider exploded"));
  await waitForDeferred(() => h.errors.length === 1, "one failure");
  await waitForDeferred(() => h.controller.state().phase === "disposed", "released");
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0]!, /provider exploded/);
  assert.equal(h.child.disposeCalls, 1);
  assert.equal(h.settled(), 1, "the old report is not rewritten");
});

test("controller: a fresh start releases a reported child before creating another", async () => {
  const h = makeDeferredHarness();
  void h.controller.start(BASE);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  h.child.finishPrompt();
  h.child.emit({ type: "agent_settled" });
  await waitForDeferred(() => h.controller.state().phase === "reported", "reported");
  const started = await h.controller.start({ ...BASE, attemptId: "a2", sessionId: "s2" });
  assert.equal(started.ok, true);
  assert.equal(h.controller.state().phase, "running");
  assert.equal(h.controller.state().attemptId, "a2");
  assert.equal(h.child.disposeCalls, 1, "the reported session was released first");
  assert.equal(h.controller.state().lastRelease, undefined, "the new round cleared release history");
});

test("controller: dispose clears retention so a stale timer cannot publish idle later", async () => {
  const h = makeDeferredHarness({ continueGraceMs: 30 });
  void h.controller.start(BASE);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  h.child.finishPrompt();
  h.child.emit({ type: "agent_settled" });
  await waitForDeferred(() => h.controller.state().phase === "reported", "reported");
  await h.controller.dispose();
  assert.equal(h.controller.state().phase, "disposed");
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(h.controller.state().phase, "disposed", "the timer was cleared on dispose");
  assert.equal(h.controller.state().lastRelease?.reason, "dispose");
});

test("controller: releaseReported is idempotent and keeps the recorded report", async () => {
  const h = makeDeferredHarness();
  void h.controller.start(BASE);
  await waitForDeferred(() => h.controller.state().phase === "running", "running");
  h.child.finishPrompt();
  h.child.emit({ type: "agent_settled" });
  await waitForDeferred(() => h.controller.state().phase === "reported", "reported");
  assert.equal(h.controller.releaseReported("accept"), true);
  assert.equal(h.controller.releaseReported("accept"), false);
  assert.equal(h.controller.state().phase, "idle");
  assert.equal(h.controller.state().lastRelease?.reason, "accept");
  assert.equal(h.settled(), 1);
  assert.equal(h.child.disposeCalls, 1);
});

// ── Row 8 repair: continuation admission/fence/identity races ────────

interface RoundPromptHandle {
  text: string;
  settle(): void;
  reject(error: Error): void;
}

/**
 * A child that keeps ONE deferred per prompt, so an old round's promise can be
 * rejected after a newer round already started. It also exposes the exact
 * subscriber callbacks the controller installed, modelling SDK work that was
 * already queued when the old round was abandoned.
 */
function makeRoundChild(
  options: {
    model?: ChildModelRef;
    setModel?: (
      provider: string,
      id: string,
      thinking?: string,
    ) => Promise<
      { ok: true; model: ChildModelRef } | { ok: false; error: string }
    >;
    /** 1-based prompt index that settles synchronously INSIDE `prompt()`. */
    settleOnPrompt?: number;
    /** 1-based prompt index whose call returns an already-rejected promise. */
    rejectOnPrompt?: number;
    /** 1-based prompt index whose call throws synchronously. */
    throwOnPrompt?: number;
  } = {},
) {
  const listeners: Array<(event: unknown) => void> = [];
  const prompts: RoundPromptHandle[] = [];
  const order: string[] = [];
  const calls = {
    aborts: 0,
    disposes: 0,
    setModels: [] as Array<{ provider: string; id: string; thinking?: string }>,
  };
  let model: ChildModelRef | undefined = options.model
    ? { ...options.model }
    : undefined;
  const emit = (event: unknown): void => {
    for (const listener of [...listeners]) listener(event);
  };
  const child: InProcessChildSession = {
    sessionId: "round-session",
    get modelLabel() {
      return model ? `${model.provider}/${model.id}` : "fake/model";
    },
    subscribe(listener) {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    prompt(text) {
      const index = prompts.length + 1;
      order.push(`prompt:${index}`);
      if (options.throwOnPrompt === index) {
        prompts.push({ text, settle: () => {}, reject: () => {} });
        throw new Error("prompt construction exploded");
      }
      if (options.rejectOnPrompt === index) {
        prompts.push({ text, settle: () => {}, reject: () => {} });
        return Promise.reject(new Error("provider exploded"));
      }
      const launched = new Promise<void>((resolve, reject) => {
        prompts.push({ text, settle: resolve, reject });
      });
      if (options.settleOnPrompt === index) {
        // A synchronous settle lands while the controller is still inside
        // `prompt()`: the admission record must already exist.
        emit({ type: "agent_settled" });
      }
      return launched;
    },
    async followUp(text) {
      await child.prompt(text);
    },
    async abort() {
      calls.aborts += 1;
    },
    isStreaming() {
      return false;
    },
    dispose() {
      calls.disposes += 1;
      listeners.length = 0;
    },
    currentModel() {
      return model ? { ...model } : undefined;
    },
    stats() {
      return model ? { model: { ...model } } : undefined;
    },
  };
  if (options.setModel) {
    child.setModel = async (provider, id, thinking) => {
      calls.setModels.push({ provider, id, ...(thinking ? { thinking } : {}) });
      const result = await options.setModel!(provider, id, thinking);
      if (result.ok) model = { ...result.model };
      return result;
    };
  }
  return {
    child,
    calls,
    order,
    prompts,
    emit,
    listener: (index: number) => listeners[index],
    listenerCount: () => listeners.length,
  };
}

test("controller: a prompt that settles synchronously reports the ADMITTED new round", async () => {
  const fake = makeRoundChild({ settleOnPrompt: 2 });
  const { controller, settled } = makeController({
    continueGraceMs: 60_000,
    create: async () => ({
      ok: true,
      child: fake.child,
      modelLabel: fake.child.modelLabel,
    }),
  });
  await controller.start(BASE);
  fake.emit({ type: "agent_settled" });
  await waitForDeferred(() => controller.state().phase === "reported", "reported a1");
  assert.equal(settled.length, 1);

  const admitted: string[] = [];
  const continued = await controller.reenter("repair", {
    attemptId: "a2",
    admit: ({ attemptId }) => {
      admitted.push(attemptId);
      fake.order.push(`admit:${attemptId}`);
      return { ok: true };
    },
  });
  await waitForDeferred(() => controller.state().phase === "reported", "reported a2");
  assert.deepEqual(continued, { ok: true, attemptId: "a2" });
  assert.deepEqual(admitted, ["a2"], "the round is admitted exactly once");
  assert.deepEqual(
    fake.order.slice(-2),
    ["admit:a2", "prompt:2"],
    "the round is recorded BEFORE the prompt can emit anything",
  );
  assert.equal(controller.state().attemptId, "a2");
  assert.equal(settled.length, 2, "the fast settlement reported the new round once");
  const second = settled[1] as ChildSettledInput;
  assert.equal(second.attemptId, "a2");
  assert.equal(second.evidence.attemptId, "a2");
  assert.equal(second.toolCalls, 0);
  assert.equal(fake.calls.disposes, 0, "the session stays retained warm");
});

test("controller: an immediately rejected continue prompt fails exactly one NEW round", async () => {
  const fake = makeRoundChild({ rejectOnPrompt: 2 });
  const { controller, settled, errors } = makeController({
    continueGraceMs: 60_000,
    create: async () => ({
      ok: true,
      child: fake.child,
      modelLabel: fake.child.modelLabel,
    }),
  });
  await controller.start(BASE);
  fake.emit({ type: "agent_settled" });
  await waitForDeferred(() => controller.state().phase === "reported", "reported a1");

  const admitted: string[] = [];
  const continued = await controller.reenter("repair", {
    attemptId: "a2",
    admit: ({ attemptId }) => {
      admitted.push(attemptId);
      return { ok: true };
    },
  });
  assert.deepEqual(continued, { ok: true, attemptId: "a2" });
  await waitForDeferred(() => errors.length === 1, "one failure");
  await waitForDeferred(() => controller.state().phase === "disposed", "released");
  assert.deepEqual(admitted, ["a2"]);
  assert.equal(errors.length, 1, "the rejection is reported exactly once");
  assert.match(errors[0]!, /provider exploded/);
  assert.equal(settled.length, 1, "the old recorded report is untouched");
  assert.equal(fake.calls.disposes, 1);
  assert.equal(controller.state().attemptId, "a2");
});

test("controller: a synchronously throwing continue prompt fails the admitted round once", async () => {
  const fake = makeRoundChild({ throwOnPrompt: 2 });
  const { controller, settled, errors } = makeController({
    continueGraceMs: 60_000,
    create: async () => ({
      ok: true,
      child: fake.child,
      modelLabel: fake.child.modelLabel,
    }),
  });
  await controller.start(BASE);
  fake.emit({ type: "agent_settled" });
  await waitForDeferred(() => controller.state().phase === "reported", "reported a1");

  const admitted: string[] = [];
  const continued = await controller.reenter("repair", {
    attemptId: "a2",
    admit: ({ attemptId }) => {
      admitted.push(attemptId);
      return { ok: true };
    },
  });
  assert.equal(continued.ok, false);
  if (!continued.ok) assert.equal(continued.code, "prompt_failed");
  assert.deepEqual(admitted, ["a2"], "the round was recorded before the prompt threw");
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /prompt construction exploded/);
  assert.equal(settled.length, 1, "the old report is not rewritten");
  assert.equal(fake.calls.disposes, 1);
  assert.equal(controller.state().phase, "disposed");
});


test("controller: a refused or throwing admission leaves the reported child intact", async () => {
  const fake = makeRoundChild();
  const { controller } = makeController({
    continueGraceMs: 60_000,
    create: async () => ({
      ok: true,
      child: fake.child,
      modelLabel: fake.child.modelLabel,
    }),
  });
  await controller.start(BASE);
  fake.emit({ type: "agent_settled" });
  await waitForDeferred(() => controller.state().phase === "reported", "reported a1");
  const continueUntil = controller.state().continueUntil;

  const refused = await controller.reenter("repair", {
    attemptId: "a2",
    admit: () => ({ ok: false, code: "stale", text: "the run changed" }),
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.code, "stale");
    assert.match(refused.text, /the run changed/);
  }
  const threw = await controller.reenter("repair", {
    attemptId: "a3",
    admit: () => {
      throw new Error("run persistence exploded");
    },
  });
  assert.equal(threw.ok, false);
  if (!threw.ok) {
    assert.equal(threw.code, "record_failed");
    assert.match(threw.text, /run persistence exploded/);
  }
  assert.equal(controller.state().phase, "reported");
  assert.equal(controller.state().attemptId, "a1");
  assert.equal(controller.state().continueUntil, continueUntil, "the window is not extended");
  assert.equal(fake.prompts.length, 1, "no prompt was sent");
  assert.equal(fake.calls.disposes, 0);
});

test("controller: a continue waits through the model lane and prompts once on the desired model", async () => {
  let desired: { provider: string; id: string; thinking?: string } | undefined = {
    provider: "old",
    id: "m",
  };
  let releaseSwitch:
    | ((result: { ok: true; model: ChildModelRef }) => void)
    | undefined;
  const fake = makeRoundChild({
    model: { provider: "old", id: "m" },
    setModel: () =>
      new Promise((resolve) => {
        releaseSwitch = (result) => resolve(result);
      }),
  });
  const { controller } = makeController({
    continueGraceMs: 60_000,
    desiredModel: () => desired,
    create: async () => ({
      ok: true,
      child: fake.child,
      modelLabel: fake.child.modelLabel,
    }),
  });
  await controller.start(BASE);
  assert.equal(fake.calls.setModels.length, 0, "the launch model is already desired");
  fake.emit({ type: "agent_settled" });
  await waitForDeferred(() => controller.state().phase === "reported", "reported a1");

  desired = { provider: "new", id: "m2" };
  const admitted: string[] = [];
  const pending = controller.reenter("repair", {
    attemptId: "a2",
    admit: ({ attemptId }) => {
      admitted.push(attemptId);
      return { ok: true };
    },
  });
  await waitForDeferred(() => fake.calls.setModels.length === 1, "the switch is requested");
  assert.equal(fake.prompts.length, 1, "no prompt while the model switch is in flight");
  assert.deepEqual(admitted, [], "no round is consumed before validation finishes");
  assert.equal(controller.state().phase, "reported", "the child stays report-ready during the switch");

  releaseSwitch!({ ok: true, model: { provider: "new", id: "m2" } });
  const continued = await pending;
  assert.deepEqual(continued, { ok: true, attemptId: "a2" });
  assert.equal(fake.calls.setModels.length, 1, "the switch is not repeated");
  assert.deepEqual(admitted, ["a2"], "exactly one admission");
  assert.equal(fake.prompts.length, 2, "exactly one prompt after the switch");
  assert.equal(controller.state().modelLabel, "new/m2");
  assert.equal(controller.state().phase, "running");
});

test("controller: expiry during a model wait refuses without prompting or consuming a round", async () => {
  let desired: { provider: string; id: string } | undefined = {
    provider: "old",
    id: "m",
  };
  let releaseSwitch: (() => void) | undefined;
  const fake = makeRoundChild({
    model: { provider: "old", id: "m" },
    setModel: () =>
      new Promise((resolve) => {
        releaseSwitch = () =>
          resolve({ ok: true, model: { provider: "new", id: "m2" } });
      }),
  });
  const { controller } = makeController({
    continueGraceMs: 30,
    desiredModel: () => desired,
    create: async () => ({
      ok: true,
      child: fake.child,
      modelLabel: fake.child.modelLabel,
    }),
  });
  await controller.start(BASE);
  fake.emit({ type: "agent_settled" });
  await waitForDeferred(() => controller.state().phase === "reported", "reported a1");

  desired = { provider: "new", id: "m2" };
  const admitted: string[] = [];
  const pending = controller.reenter("repair", {
    attemptId: "a2",
    admit: ({ attemptId }) => {
      admitted.push(attemptId);
      return { ok: true };
    },
  });
  await waitForDeferred(() => fake.calls.setModels.length === 1, "the switch is requested");
  await waitForDeferred(() => controller.state().phase === "idle", "grace expiry");
  assert.equal(fake.calls.disposes, 1, "expiry released the held child once");
  releaseSwitch!();
  const refused = await pending;
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "superseded");
  assert.equal(fake.prompts.length, 1, "never prompted a released child");
  assert.deepEqual(admitted, [], "no round was consumed");
});

test("controller: a replacement child during the model wait refuses the stale continue", async () => {
  let desired: { provider: string; id: string } | undefined = {
    provider: "old",
    id: "m",
  };
  let releaseSwitch: (() => void) | undefined;
  const first = makeRoundChild({
    model: { provider: "old", id: "m" },
    setModel: () =>
      new Promise((resolve) => {
        releaseSwitch = () =>
          resolve({ ok: true, model: { provider: "new", id: "m2" } });
      }),
  });
  // The replacement already runs the desired model, so its own start needs no
  // switch (and therefore never queues behind the pending lane work).
  const second = makeRoundChild({ model: { provider: "new", id: "m2" } });
  let created = 0;
  const { controller } = makeController({
    continueGraceMs: 60_000,
    desiredModel: () => desired,
    create: async () => {
      created += 1;
      const child = created === 1 ? first.child : second.child;
      return { ok: true, child, modelLabel: child.modelLabel };
    },
  });
  await controller.start(BASE);
  first.emit({ type: "agent_settled" });
  await waitForDeferred(() => controller.state().phase === "reported", "reported a1");

  desired = { provider: "new", id: "m2" };
  const admitted: string[] = [];
  const pending = controller.reenter("repair", {
    attemptId: "a2",
    admit: ({ attemptId }) => {
      admitted.push(attemptId);
      return { ok: true };
    },
  });
  await waitForDeferred(() => first.calls.setModels.length === 1, "the switch is requested");

  const replaced = await controller.start({
    ...BASE,
    attemptId: "a3",
    sessionId: "s3",
    contractKey: "different-contract",
  });
  assert.equal(replaced.ok, true);
  assert.equal(controller.state().contractKey, "different-contract");
  assert.equal(first.calls.disposes, 1, "the retained child was released by the new round");

  releaseSwitch!();
  const refused = await pending;
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "superseded");
  assert.deepEqual(admitted, [], "the stale round was never admitted");
  assert.equal(first.prompts.length, 1, "the released child was never prompted");
  assert.equal(second.prompts.length, 1, "only the replacement's own start prompted");
});

test("controller: a stale old-round callback and prompt rejection cannot touch the new round", async () => {
  const fake = makeRoundChild();
  const { controller, settled, errors } = makeController({
    continueGraceMs: 60_000,
    create: async () => ({
      ok: true,
      child: fake.child,
      modelLabel: fake.child.modelLabel,
    }),
  });
  await controller.start(BASE);
  const staleListener = fake.listener(0);
  assert.ok(staleListener, "the first round had a subscriber");
  fake.emit({
    type: "tool_execution_start",
    toolCallId: "c1",
    toolName: "bash",
    args: { command: "npm test a1" },
  });
  fake.emit({
    type: "agent_end",
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: "OLD ROUND SUMMARY" }],
      },
    ],
  });
  fake.emit({ type: "agent_settled" });
  await waitForDeferred(() => controller.state().phase === "reported", "reported a1");
  assert.equal(settled.length, 1);
  const oldPrompt = fake.prompts[0];
  assert.ok(oldPrompt);

  const continued = await controller.reenter("repair", { attemptId: "a2" });
  assert.deepEqual(continued, { ok: true, attemptId: "a2" });
  assert.equal(fake.prompts.length, 2);

  // SDK work that was already queued for the old round arrives now.
  staleListener({ type: "agent_settled" });
  staleListener({
    type: "tool_execution_start",
    toolCallId: "c2",
    toolName: "bash",
    args: { command: "npm test stale" },
  });
  staleListener({
    type: "agent_end",
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: "OLD LATE SUMMARY" }],
      },
    ],
  });
  staleListener({
    type: "auto_retry_end",
    success: false,
    finalError: "old provider died",
  });
  // The old prompt's late rejection must not fail the new round either.
  oldPrompt.reject(new Error("old round exploded"));
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(controller.state().phase, "running");
  assert.equal(controller.state().attemptId, "a2");
  assert.deepEqual(errors, [], "the stale failure never failed the new round");
  assert.equal(controller.state().lastError, undefined);
  assert.equal(settled.length, 1, "the stale round woke nobody");
  assert.equal(fake.calls.disposes, 0);

  // The new round still settles normally, with ITS evidence and summary only.
  fake.emit({
    type: "agent_end",
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: "A2 SUMMARY" }],
      },
    ],
  });
  fake.prompts[1]!.settle();
  fake.emit({ type: "agent_settled" });
  await waitForDeferred(() => controller.state().phase === "reported", "reported a2");
  assert.equal(settled.length, 2);
  const second = settled[1] as ChildSettledInput;
  assert.equal(second.attemptId, "a2");
  assert.equal(second.evidence.attemptId, "a2");
  assert.equal(second.evidence.commands.length, 0, "the stale command was fenced");
  assert.equal(second.toolCalls, 0, "the stale tool call was fenced");
  assert.equal(second.summary, "A2 SUMMARY");
});

test("controller: an in-flight live model switch blocks the continue prompt until it settles", async () => {
  let releaseSwitch:
    | ((result: { ok: true; model: ChildModelRef }) => void)
    | undefined;
  const fake = makeRoundChild({
    model: { provider: "old", id: "m" },
    setModel: () =>
      new Promise((resolve) => {
        releaseSwitch = (result) => resolve(result);
      }),
  });
  const { controller } = makeController({
    continueGraceMs: 60_000,
    create: async () => ({
      ok: true,
      child: fake.child,
      modelLabel: fake.child.modelLabel,
    }),
  });
  await controller.start(BASE);
  fake.emit({ type: "agent_settled" });
  await waitForDeferred(() => controller.state().phase === "reported", "reported a1");

  const switching = controller.applyModel({ provider: "new", id: "m2" });
  await waitForDeferred(() => fake.calls.setModels.length === 1, "the live switch is requested");
  const admitted: string[] = [];
  const pending = controller.reenter("repair", {
    attemptId: "a2",
    admit: ({ attemptId }) => {
      admitted.push(attemptId);
      return { ok: true };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(fake.prompts.length, 1, "no prompt while a live switch is in flight");
  assert.deepEqual(admitted, [], "no round is consumed while the lane is busy");

  releaseSwitch!({ ok: true, model: { provider: "new", id: "m2" } });
  await switching;
  const continued = await pending;
  assert.deepEqual(continued, { ok: true, attemptId: "a2" });
  assert.equal(fake.prompts.length, 2, "exactly one prompt after the switch settles");
  assert.equal(fake.calls.setModels.length, 1, "the switch is not repeated");
  assert.deepEqual(admitted, ["a2"]);
  assert.equal(controller.state().modelLabel, "new/m2");
});

test("controller: stop and abort release a reported child once and keep the report", async () => {
  // `stop` is the operator/tool release path; `abort` is the parent's. Both must
  // clean up the warm window without disposing a second time or dropping the
  // recorded report.
  const stops = makeDeferredHarness();
  void stops.controller.start(BASE);
  await waitForDeferred(() => stops.controller.state().phase === "running", "running");
  stops.child.finishPrompt();
  stops.child.emit({ type: "agent_settled" });
  await waitForDeferred(() => stops.controller.state().phase === "reported", "reported");
  assert.equal(stops.controller.releaseReported("stop"), true);
  assert.equal(stops.controller.releaseReported("stop"), false, "idempotent");
  assert.equal(stops.controller.state().phase, "idle");
  assert.equal(stops.controller.state().lastRelease?.reason, "stop");
  assert.equal(stops.child.disposeCalls, 1);
  assert.equal(stops.controller.state().continueUntil, undefined);
  assert.equal(stops.settled(), 1, "the recorded report is preserved");
  const refused = await stops.controller.reenter("repair", { attemptId: "a2" });
  assert.equal(refused.ok, false);
  await stops.controller.dispose();

  const aborted = makeDeferredHarness();
  void aborted.controller.start(BASE);
  await waitForDeferred(() => aborted.controller.state().phase === "running", "running");
  aborted.child.finishPrompt();
  aborted.child.emit({ type: "agent_settled" });
  await waitForDeferred(() => aborted.controller.state().phase === "reported", "reported");
  await aborted.controller.abort("parent stop");
  assert.equal(aborted.controller.state().phase, "disposed");
  assert.equal(aborted.controller.state().continueUntil, undefined);
  assert.equal(aborted.child.disposeCalls, 1, "released exactly once");
  assert.equal(aborted.settled(), 1, "abort never rewrites the landed report");
});

test("controller: SDK-shaped write/edit ends join starts, dedupe ends and ignore errors", async () => {
  const fake = makeChild();
  const { controller, settled } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
  });
  await controller.start(BASE);
  // SDK shape: arguments are on the start; the end has no args.
  fake.emit({
    type: "tool_execution_start",
    toolCallId: "m1",
    toolName: "edit",
    args: { path: "src/a.ts" },
  });
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "m1",
    toolName: "edit",
    isError: false,
    durationMs: 5,
  });
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "m1",
    toolName: "edit",
    isError: false,
    durationMs: 5,
  });
  // Out-of-order parallel calls still join by call id.
  fake.emit({
    type: "tool_execution_start",
    toolCallId: "m2",
    toolName: "write",
    args: { path: "src/b.ts" },
  });
  fake.emit({
    type: "tool_execution_start",
    toolCallId: "m3",
    toolName: "write",
    args: { path: "src/c.ts" },
  });
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "m3",
    toolName: "write",
    isError: false,
    durationMs: 2,
  });
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "m2",
    toolName: "write",
    isError: false,
    durationMs: 3,
  });
  // Denied/errored and unproved calls never become mutations.
  fake.emit({
    type: "tool_execution_start",
    toolCallId: "m4",
    toolName: "edit",
    args: { path: "src/denied.ts" },
  });
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "m4",
    toolName: "edit",
    isError: true,
    durationMs: 1,
  });
  fake.emit({
    type: "tool_execution_end",
    toolCallId: "m5",
    toolName: "edit",
    isError: false,
    durationMs: 1,
  });
  fake.emit({ type: "agent_end", messages: [{ role: "assistant", content: "done" }] });
  fake.emit({ type: "agent_settled" });
  await settledTick();
  const input = settled[0] as ChildSettledInput;
  assert.deepEqual(input.evidence.mutations.map((m) => m.path).sort(), ["src/a.ts", "src/b.ts", "src/c.ts"]);
  assert.equal(input.evidence.mutationRetention?.observed, 3);
});

test("controller: an error-only assistant message fails once without a retry event", async () => {
  const fake = makeChild();
  const { controller, errors, settled } = makeController({
    create: async () => ({ ok: true, child: fake.child, modelLabel: "fake/model" }),
  });
  await controller.start(BASE);
  fake.emit({
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 503 service unavailable" },
  });
  fake.emit({
    type: "agent_end",
    messages: [{ role: "assistant", stopReason: "error", errorMessage: "HTTP 503 service unavailable" }],
  });
  fake.emit({ type: "agent_settled" });
  await settledTick();
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? "", /HTTP 503/);
  assert.equal(settled.length, 0, "an error-only settlement is not a completion report");
  assert.equal(controller.state().phase, "disposed");
});

// ── Deadline nudge composition (plan row 15) ─────────────────────────

test("deadline nudge names the outstanding check and never fails a quiet child", () => {
  const text = formatDeadlineNudge({
    leftSeconds: 30,
    activeSeconds: 120,
    progressAgeSeconds: 12,
    advisory: "Outstanding required check(s): tests (command).",
  });
  assert.match(text, /Outstanding required check\(s\): tests \(command\)/);
  assert.match(text, /last observed progress 12s ago/);
  assert.match(text, /is NOT a failure/);
  assert.match(text, /do not replace a broad required check/);
  assert.match(text, /do not start another broad suite/i);
});

test("deadline nudge states unknown progress instead of inventing one", () => {
  const text = formatDeadlineNudge({ leftSeconds: 10, activeSeconds: 5 });
  assert.match(text, /no progress observed yet/);
  assert.doesNotMatch(text, /Outstanding required check/);
});
