/**
 * Orchestrator / related-session parity seams (Workflow plan step 33).
 *
 * These are the parts of the current in-process contract that had no dedicated
 * test: the Builder model/source bootstrap, the exact child tool allowlist, the
 * dispatch lifecycle (duplicate launch, stale launch, host/provider failure,
 * pause/resume/abort/close) and the child-visibility projection.
 *
 * Everything here is hermetic and fake-port based. The real staged artifact and
 * the authenticated Desktop related-session bridge are exercised separately
 * (`tests/host/workflow-artifact-parity.test.ts` in Desktop); live provider and
 * visible-terminal acceptance remains **NOT RUN** in
 * `docs/orchestrator-live-acceptance.md`. A fixture pass here is not live
 * acceptance.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createOrchestratorChildController,
  type OrchestratorChildController,
  type OrchestratorChildState,
} from "./orchestrator-child-controller.ts";
import { orchestratorChildTools, resolveOrchestratorChildToolPolicy, createOrchestratorBuildChild } from "./orchestrator-child-session.ts";
import {
  ORCHESTRATOR_CHILD_VERSION,
  buildOrchestratorChildKickoff,
  buildOrchestratorChildSystemPrompt,
  childContractKey,
  emptyOrchestratorChildContract,
  findUnstructuredNoShellDirective,
  orchestratorChildToolRefusal,
  type OrchestratorChildContext,
  type OrchestratorChildContract,
} from "./orchestrator-child-contract.ts";
import {
  formatOrchestratorChildBand,
  formatOrchestratorChildStatus,
  type OrchestratorChildBandData,
} from "./orchestrator-child-view.ts";
import { resolveModelPlan } from "./orchestrator-model-plan.ts";
import { parentToolNames } from "./parent-tool-composition.ts";
import { supportedParentToolSurface } from "./test-support.ts";
import type { InProcessChildSession } from "./in-process-child.ts";

// ── Fakes ─────────────────────────────────────────────────────────────

interface FakeChild extends InProcessChildSession {
  emit(event: unknown): void;
  disposed: number;
  aborted: number;
  prompts: string[];
}

function fakeChild(id = "child-session-1"): FakeChild {
  let listener: ((event: unknown) => void) | undefined;
  let disposed = 0;
  const child: FakeChild = {
    sessionId: id,
    modelLabel: "pi/builder-model",
    disposed: 0,
    aborted: 0,
    prompts: [],
    subscribe(next) {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
    async prompt(text) {
      child.prompts.push(text);
    },
    async followUp() {
      /* no-op */
    },
    async abort() {
      child.aborted += 1;
    },
    isStreaming() {
      return false;
    },
    dispose() {
      disposed += 1;
      child.disposed = disposed;
    },
    emit(event) {
      listener?.(event);
    },
  };
  return child;
}

const START = {
  taskId: "task-1",
  attemptId: "attempt-1",
  ref: "1",
  total: 2,
  sessionId: "sdk-session",
};

function binding() {
  const children: FakeChild[] = [];
  const settles: Array<{ taskId: string; attemptId: string }> = [];
  const errors: Array<{ taskId: string; attemptId: string; error: string }> = [];
  const aborted: Array<{ taskId: string; attemptId: string; reason: string }> = [];
  const states: OrchestratorChildState[] = [];
  let createCalls = 0;
  let createResult: () => Promise<{
    ok: boolean;
    child?: FakeChild;
    modelLabel?: string;
    error?: string;
  }> = async () => {
    const child = fakeChild(`child-${children.length + 1}`);
    children.push(child);
    return { ok: true, child, modelLabel: child.modelLabel };
  };
  const controller: OrchestratorChildController = createOrchestratorChildController({
    create: async () => {
      createCalls += 1;
      return createResult();
    },
    buildPrompt: (input) =>
      `row ${input.ref}/${input.total} ${input.taskId}${input.repair ? ` repair:${input.repair}` : ""}`,
    stallTimeoutMs: 61_000,
    onSettled: (event) => {
      settles.push({ taskId: event.taskId, attemptId: event.attemptId });
    },
    onError: (event) => {
      errors.push(event);
    },
    onAborted: (event) => {
      aborted.push(event);
    },
    onState: (state) => {
      states.push(state);
    },
  });
  return {
    controller,
    children,
    settles,
    errors,
    aborted,
    states,
    createCalls: () => createCalls,
    setCreate(next: typeof createResult) {
      createResult = next;
    },
  };
}

// ── Source/model bootstrap ────────────────────────────────────────────

test("the Builder role wins the bootstrap, including its thinking level", () => {
  const plan = resolveModelPlan({
    role: "builder",
    roleName: "Builder",
    roleModel: { provider: "open", id: "builder-model", thinking: "high" },
    fallbackModel: { provider: "pi", id: "main-model", contextWindow: 10, maxOutputTokens: 2 },
  });
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.deepEqual(plan.launch, {
    provider: "open",
    id: "builder-model",
    thinking: "high",
  });
});

test("a missing role provider falls back to the session model instead of an empty provider", () => {
  // The historical dispatch bug: `provider: ""` won and the child never
  // bootstrapped. An incomplete role must not win.
  const plan = resolveModelPlan({
    role: "builder",
    roleName: "Builder",
    roleModel: { provider: "", id: "stale" },
    fallbackModel: { provider: "pi", id: "main-model", contextWindow: 64, maxOutputTokens: 8 },
  });
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.deepEqual(plan.launch, { provider: "pi", id: "main-model" });
});

test("the session model never borrows the Builder's thinking level", () => {
  const plan = resolveModelPlan({
    role: "orchestrator",
    roleName: "Orchestrator",
    roleModel: null,
    fallbackModel: { provider: "pi", id: "main-model", contextWindow: 64, maxOutputTokens: 8 },
  });
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.equal("thinking" in plan.launch, false);
});

test("no role and no session model refuses before anything is dispatched", () => {
  const plan = resolveModelPlan({
    role: "builder",
    roleName: "Builder",
    roleModel: { provider: "", id: "" },
    fallbackModel: null,
  });
  assert.equal(plan.ok, false);
  if (plan.ok) return;
  assert.equal(plan.code, "no_model");
  assert.match(plan.error, /Builder model is required/);
});

// ── Child authority boundary ──────────────────────────────────────────

test("the legacy child allowlist can never orchestrate or arm the parent questionnaire", () => {
  const tools = orchestratorChildTools([
    "orchestrator_start",
    "orchestrator_status",
    "orchestrator_retry",
    "questionnaire",
    "read",
    "my-extension-tool",
  ]);
  for (const required of [
    "read",
    "bash",
    "edit",
    "write",
    "grep",
    "find",
    "ls",
    "workflow_todo",
    "explore",
  ]) {
    assert.ok(tools.includes(required), `child keeps ${required}`);
  }
  assert.ok(tools.includes("my-extension-tool"), "non-owning extra tools stay");
  assert.equal(tools.includes("questionnaire"), false);
  assert.equal(
    tools.filter((name) => name.startsWith("orchestrator_")).length,
    0,
    "a child may never start its own orchestration",
  );
  assert.equal(new Set(tools).size, tools.length, "the list is deduped");
});

test("the ordinary row keeps bash and the legacy required set", () => {
  const policy = resolveOrchestratorChildToolPolicy();
  assert.equal(policy.ok, true);
  if (!policy.ok) return;
  assert.ok((policy.selection.tools ?? []).includes("bash"));
  assert.ok((policy.selection.tools ?? []).includes("explore"));
  assert.ok(policy.selection.requiredTools.includes("bash"));
  assert.ok(policy.selection.requiredTools.includes("workflow_todo"));
  assert.equal(policy.selection.shellQuarantine, false);
  assert.deepEqual(policy.selection.forbiddenTools, []);
});

const NO_SHELL: OrchestratorChildContract = {
  hardConstraints: ["No shell."],
  forbiddenTools: ["bash"],
  shellQuarantine: true,
};

test("a no-shell contract narrows the allowlist AND the required set", () => {
  const policy = resolveOrchestratorChildToolPolicy({
    contract: NO_SHELL,
    extraTools: ["bash", "powershell", "explore", "my-extension-tool"],
  });
  assert.equal(policy.ok, true);
  if (!policy.ok) return;
  for (const tool of ["bash", "powershell", "explore"]) {
    assert.equal((policy.selection.tools ?? []).includes(tool), false, `${tool} removed`);
  }
  assert.equal(policy.selection.requiredTools.includes("bash"), false);
  assert.ok(policy.selection.requiredTools.includes("workflow_todo"));
  assert.ok((policy.selection.tools ?? []).includes("workflow_todo"));
  assert.ok((policy.selection.tools ?? []).includes("my-extension-tool"));
  assert.ok(policy.selection.forbiddenTools.includes("bash"));
  assert.ok(policy.selection.forbiddenTools.includes("powershell"));
  assert.equal(policy.selection.shellQuarantine, true);
  // effectiveRequired must be a subset of the effective allowlist
  for (const required of policy.selection.requiredTools) {
    assert.ok((policy.selection.tools ?? []).includes(required), required);
  }
  // The exported legacy helper is contract-aware too.
  const tools = orchestratorChildTools(["bash", "explore"], NO_SHELL);
  assert.equal(tools.includes("bash"), false);
  assert.equal(tools.includes("explore"), false);
});

test("a contract that forbids workflow_todo is refused, not silently widened", () => {
  const rejected = resolveOrchestratorChildToolPolicy({
    contract: {
      hardConstraints: [],
      forbiddenTools: ["workflow_todo"],
      shellQuarantine: false,
    },
  });
  assert.equal(rejected.ok, false);
  if (rejected.ok) return;
  assert.match(rejected.error, /workflow_todo/);
  assert.throws(
    () =>
      orchestratorChildTools([], {
        hardConstraints: [],
        forbiddenTools: ["workflow_todo"],
        shellQuarantine: false,
      }),
    /workflow_todo/,
  );
});

test("dispatch prose is diagnostic-only and never maps into the row contract", () => {
  assert.equal(
    findUnstructuredNoShellDirective("Implement row 6 (no shell search writes or sed/cat)."),
    undefined,
    "the incident's scoped clause is not a total ban",
  );
  assert.equal(findUnstructuredNoShellDirective("Implement the row. ANY shell is forbidden."), undefined);
  assert.equal(findUnstructuredNoShellDirective("Do not run commands; edit the files only."), undefined);
  assert.equal(findUnstructuredNoShellDirective(undefined), undefined);
  assert.deepEqual(findUnstructuredNoShellDirective("No shell."), {
    line: 1,
    directive: "No shell.",
  });
  assert.equal(findUnstructuredNoShellDirective("```\nNo shell.\n```"), undefined);
  assert.notEqual(
    childContractKey(emptyOrchestratorChildContract()),
    childContractKey({
      hardConstraints: [],
      forbiddenTools: ["bash"],
      shellQuarantine: true,
    }),
    "a declared restriction still changes the toolset identity",
  );
});

function childContext(contract: OrchestratorChildContract): OrchestratorChildContext {
  return {
    version: ORCHESTRATOR_CHILD_VERSION,
    ...contract,
    runId: "run-parity",
    taskId: "task-1",
    attemptId: "attempt-1",
    ref: "1",
    total: 1,
    parentSessionRef: "parent",
    mode: "build",
    mayOrchestrate: false,
    createdAt: 1,
  };
}

/**
 * A dependency-light SDK seam for the real `createOrchestratorBuildChild`.
 * It records what the production factory requests; it is NOT a provider or a
 * live child. `dropTools` simulates an allowlist that lost a required tool.
 */
function fakeChildSdk(input: {
  selfExtensionPath: string;
  dropTools?: readonly string[];
}) {
  const captured = {
    createCalls: 0,
    requestedTools: [] as string[],
    requestedExcludeTools: [] as string[],
    activeTools: [] as string[],
    entries: [] as Array<{ type: string; data: unknown }>,
  };
  const sdk = {
    ModelRuntime: {
      create: async () => ({ hasConfiguredAuth: () => true }),
    },
    DefaultResourceLoader: class {
      async reload() {}
    },
    SessionManager: {
      inMemory: () => ({
        appendCustomEntry: (type: string, data: unknown) => {
          captured.entries.push({ type, data });
        },
      }),
    },
    SettingsManager: { inMemory: () => ({}) },
    createAgentSession: async (options: {
      tools?: string[];
      excludeTools?: string[];
    }) => {
      captured.createCalls += 1;
      captured.requestedTools = [...(options.tools ?? [])];
      captured.requestedExcludeTools = [...(options.excludeTools ?? [])];
      const excluded = new Set(options.excludeTools ?? []);
      captured.activeTools = captured.requestedTools
        .filter((tool) => !excluded.has(tool))
        .filter((tool) => !(input.dropTools ?? []).includes(tool));
      const session = {
        subscribe: () => () => {},
        prompt: async () => {},
        followUp: async () => {},
        abort: async () => {},
        isStreaming: false,
        dispose: () => {},
        getActiveToolNames: () => [...captured.activeTools],
        getCallableToolNames: () => [...captured.activeTools],
        modelRuntime: { getModel: (provider: string, id: string) => ({ provider, id }) },
      };
      return {
        session,
        extensionsResult: { extensions: [{ path: input.selfExtensionPath }] },
      };
    },
  };
  return { sdk, captured };
}

test("a no-shell row STARTS without a missing-required-bash refusal", async () => {
  const selfExtensionPath = "/fake/workflow/index.ts";
  const { sdk, captured } = fakeChildSdk({ selfExtensionPath });
  const result = await createOrchestratorBuildChild({
    context: childContext(NO_SHELL),
    cwd: "/project",
    agentDir: "/agent",
    modelRef: { provider: "p", id: "builder" },
    findModel: () => ({ provider: "p", id: "builder" }),
    selfExtensionPath,
    parentToolSurface: supportedParentToolSurface({ tools: ["my-extension-tool"] }),
    loadSdk: async () => sdk,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(captured.createCalls, 1);
  assert.ok(captured.requestedExcludeTools.includes("bash"));
  assert.ok(captured.requestedExcludeTools.includes("explore"));
  assert.ok(captured.requestedTools.includes("workflow_todo"));
  assert.equal(captured.activeTools.includes("bash"), false);
  // The bootstrap payload is the v3 writer: all three fields are explicit.
  const entry = captured.entries.find((item) => item.type === "workflow-orchestrator-child");
  assert.ok(entry, "the child context entry was written");
  const data = entry.data as Record<string, unknown>;
  assert.equal(data.version, 3);
  assert.deepEqual(data.hardConstraints, ["No shell."]);
  assert.deepEqual(data.forbiddenTools, ["bash"]);
  assert.equal(data.shellQuarantine, true);
  assert.doesNotMatch(
    buildOrchestratorChildSystemPrompt(childContext(NO_SHELL)),
    /read\/edit\/write\/bash/i,
    "a no-shell child is not told to use bash",
  );
});

test("a missing effective-required tool still fails bootstrap", async () => {
  const selfExtensionPath = "/fake/workflow/index.ts";
  const { sdk, captured } = fakeChildSdk({
    selfExtensionPath,
    dropTools: ["workflow_todo"],
  });
  const result = await createOrchestratorBuildChild({
    context: childContext(NO_SHELL),
    cwd: "/project",
    agentDir: "/agent",
    modelRef: { provider: "p", id: "builder" },
    findModel: () => ({ provider: "p", id: "builder" }),
    selfExtensionPath,
    parentToolSurface: supportedParentToolSurface({ tools: ["my-extension-tool"] }),
    loadSdk: async () => sdk,
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /workflow_todo/);
  assert.equal(captured.createCalls, 1);
});

test("the execution gate denies shell and explore even if they are reactivated", () => {
  const context = childContext(NO_SHELL);
  for (const tool of ["bash", "powershell", "explore"]) {
    const refusal = orchestratorChildToolRefusal(context, tool);
    assert.ok(refusal, tool);
    assert.match(refusal, /^Permission policy:/, "the report classifier recognises it");
  }
  assert.equal(orchestratorChildToolRefusal(context, "read"), undefined);
  assert.equal(orchestratorChildToolRefusal(context, "workflow_todo"), undefined);
  // A forbidden non-shell tool is denied the same way.
  assert.match(
    orchestratorChildToolRefusal(
      childContext({
        hardConstraints: [],
        forbiddenTools: ["write"],
        shellQuarantine: false,
      }),
      "write",
    ) ?? "",
    /forbidden by this row's contract/,
  );
  // Orchestration stays banned for every child; questionnaire is a normal
  // Build capability scoped to the child's own UI bridge.
  assert.match(orchestratorChildToolRefusal(context, "orchestrator_start") ??"", /^Permission policy:/);
  assert.equal(orchestratorChildToolRefusal(context, "questionnaire"), undefined);
  assert.doesNotMatch(
    buildOrchestratorChildKickoff({
      context,
      row: { ref: "1", text: "Edit src/a.ts only." },
    }),
    /Use read\/edit\/write\/bash/i,
  );
});

// ── Dispatch lifecycle ────────────────────────────────────────────────

test("a duplicate launch while a child is active creates nothing twice", async () => {
  const b = binding();
  const first = await b.controller.start(START);
  assert.equal(first.ok, true);
  assert.equal(b.createCalls(), 1);
  assert.equal(b.children.length, 1);

  const second = await b.controller.start({ ...START, attemptId: "attempt-2" });
  assert.equal(second.ok, false);
  assert.match(second.error ?? "", /already active/);
  assert.equal(b.createCalls(), 1, "no second child session was created");
  assert.equal(b.children.length, 1);
});

test("a stale launch is refused and its half-created child is disposed", async () => {
  const b = binding();
  let resolveCreate:
    | ((value: {
        ok: boolean;
        child?: FakeChild;
        modelLabel?: string;
        error?: string;
      }) => void)
    | undefined;
  b.setCreate(
    () =>
      new Promise((resolve) => {
        resolveCreate = resolve;
      }),
  );
  const started = b.controller.start(START);
  // A reload/abort/navigation supersedes the in-flight launch.
  await b.controller.dispose();
  const late = fakeChild("late-child");
  resolveCreate?.({ ok: true, child: late, modelLabel: late.modelLabel });
  const result = await started;
  assert.equal(result.ok, false);
  assert.equal(result.error, "superseded");
  assert.equal(late.disposed, 1, "the orphaned session is released");
  assert.equal(b.states.at(-1)?.phase, "disposed");
});

test("a host/provider failure is reported honestly and never settles as success", async () => {
  const b = binding();
  b.setCreate(async () => ({
    ok: false,
    error: "Builder provider open is not configured: nothing was dispatched.",
  }));
  const result = await b.controller.start(START);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /nothing was dispatched/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(b.settles.length, 0, "no settle/report is journaled");
  assert.equal(b.errors.length, 1);
  assert.equal(b.errors[0]?.taskId, "task-1");
  assert.equal(b.errors[0]?.attemptId, "attempt-1");
  assert.equal(b.controller.state().phase, "disposed");
});

test("interrupt, resume and close control the warm child exactly once", async () => {
  const b = binding();
  assert.equal((await b.controller.start(START)).ok, true);
  const child = b.children[0]!;

  assert.equal(await b.controller.pause(), true);
  assert.equal(child.aborted, 1);
  assert.equal(b.controller.state().phase, "paused");

  const queued = await b.controller.deliver("also cover the stale grant");
  assert.deepEqual(queued, { ok: true, queued: true });

  assert.equal(await b.controller.resume(), true);
  assert.equal(b.controller.state().phase, "running");
  assert.match(child.prompts.at(-1) ?? "", /stale grant/);

  child.emit({ type: "agent_end", messages: [{ role: "assistant", content: "done" }] });
  child.emit({ type: "agent_settled" });
  assert.equal(b.settles.length, 1);
  assert.equal(b.settles[0]?.attemptId, "attempt-1");
  child.emit({ type: "agent_settled" });
  assert.equal(b.settles.length, 1, "a duplicate settle is ignored");

  // A settled child is released, so a later abort has no live work to report.
  await b.controller.abort("user aborted");
  assert.equal(b.aborted.length, 0);
  assert.equal(b.controller.state().phase, "disposed");
});

test("prose is refused when no child runs and never starts a parent turn", async () => {
  const b = binding();
  const refused = await b.controller.deliver("hello");
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? "", /no running child/);
  assert.equal(b.createCalls(), 0, "no session was created by a prose send");
});

// ── Child visibility (display-only projection) ────────────────────────

test("child visibility is a bounded display projection with no context injection", () => {
  assert.equal(formatOrchestratorChildStatus(undefined), "");
  assert.equal(
    formatOrchestratorChildStatus({ phase: "idle", todos: [] }),
    "",
  );
  const running = formatOrchestratorChildStatus({
    phase: "running",
    ref: "2",
    total: 3,
    modelLabel: "builder/model",
    lastTool: "edit",
    todos: [
      { step: 1, text: "a", completed: true },
      { step: 2, text: "b", completed: false },
    ],
  });
  // The row pointer, the tool echo and the child's todo counter are the pinned
  // TODO pane's and the transcript band's job, not this one-line status.
  assert.equal(running, "child running · builder/model");
  assert.equal(
    formatOrchestratorChildStatus({ phase: "paused", ref: "1", total: 2, todos: [] }),
    "child paused",
  );

  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const detail = "x".repeat(300);
  const band: OrchestratorChildBandData = {
    runId: "run-1",
    taskId: "task-2",
    ref: "2",
    total: 3,
    phase: "start",
    model: "pi/builder-model",
    detail,
  };
  const line = formatOrchestratorChildBand(band, theme).join("\n");
  assert.match(line, /BUILD CHILD/);
  assert.match(line, /2\/3 · task-2 · pi\/builder-model/);
  assert.ok(line.includes("x".repeat(200)), "detail is kept up to the bound");
  assert.equal(line.includes("x".repeat(201)), false, "detail is truncated");
  assert.deepEqual(formatOrchestratorChildBand(undefined, theme), []);
});

test("the parent surface keeps questionnaire and host tools", () => {
  const surface = supportedParentToolSurface();
  const names = parentToolNames(surface);
  const policy = resolveOrchestratorChildToolPolicy({
    parentToolSurface: true,
    activeDirect: names.activeDirect,
    callable: names.callable,
  });
  assert.equal(policy.ok, true);
  if (!policy.ok) return;
  assert.ok(policy.selection.tools?.includes("questionnaire"));
  assert.deepEqual(policy.selection.excludeTools, []);
  assert.ok(policy.selection.requiredTools.includes("workflow_todo"));
  assert.equal(
    orchestratorChildToolRefusal(
      {
        version: 3,
        runId: "r",
        taskId: "t",
        attemptId: "a",
        ref: "1",
        total: 1,
        parentSessionRef: "p",
        mode: "build",
        mayOrchestrate: false,
        hardConstraints: [],
        forbiddenTools: [],
        shellQuarantine: false,
        createdAt: 0,
      },
      "questionnaire",
    ),
    undefined,
    "questionnaire is a normal Build capability, scoped to the child's UI",
  );
});

test("a parent-surface no-shell row removes every shell-capable route", () => {
  const surface = supportedParentToolSurface();
  const names = parentToolNames(surface);
  const policy = resolveOrchestratorChildToolPolicy({
    parentToolSurface: true,
    activeDirect: names.activeDirect,
    callable: names.callable,
    contract: {
      hardConstraints: ["No shell."],
      forbiddenTools: [],
      shellQuarantine: true,
    },
  });
  assert.equal(policy.ok, true);
  if (!policy.ok) return;
  for (const tool of ["bash", "powershell", "explore"]) {
    assert.ok(policy.selection.excludeTools.includes(tool), `${tool} excluded`);
  }
  assert.equal(policy.selection.requiredTools.includes("bash"), false);
});

test("a persisted worktree manager receives its identity and the orchestrator marker", async () => {
  const selfExtensionPath = "/fake/workflow/index.ts";
  const { sdk } = fakeChildSdk({ selfExtensionPath });
  const entries: Array<{ type: string; data: unknown }> = [];
  const manager = {
    appendCustomEntry(type: string, data?: unknown): string {
      entries.push({ type, data });
      return `entry-${entries.length}`;
    },
    getSessionFile: () => "C:\\sessions\\builder.jsonl",
  };
  // The prepared factory appends the immutable identity before creation; the
  // builder adds only its own marker on top.
  manager.appendCustomEntry("worktree-node", { nodeId: "builder-abc123" });

  const result = await createOrchestratorBuildChild({
    context: childContext(NO_SHELL),
    cwd: "/project",
    agentDir: "/agent",
    modelRef: { provider: "p", id: "builder" },
    findModel: () => ({ provider: "p", id: "builder" }),
    selfExtensionPath,
    parentToolSurface: supportedParentToolSurface({
      tools: ["my-extension-tool"],
    }),
    sessionManager: () => manager,
    sessionId: "wt-root-builder-abc123",
    loadSdk: async () => sdk,
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(
    entries.filter((entry) => entry.type === "worktree-node").length,
    1,
  );
  assert.equal(
    entries.filter((entry) => entry.type === "workflow-orchestrator-child")
      .length,
    1,
  );
  assert.equal(result.child?.sessionFile, "C:\\sessions\\builder.jsonl");
});
