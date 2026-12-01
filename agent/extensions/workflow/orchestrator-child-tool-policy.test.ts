/**
 * Orchestrator Build child tool policy + bootstrap factory (row 5).
 *
 * Dependency-light: it imports only the contract and the child-session factory,
 * with an INJECTED recording SDK seam. That seam is not a provider and not a
 * live SDK session — it proves the real production factory/policy functions run
 * and what they request, not that a live child completes work. Live-provider
 * and visible-terminal acceptance remains NOT RUN.
 *
 * Covered here:
 *   - the ordinary (no-contract) child keeps bash and the legacy required set;
 *   - a row contract narrows the allowlist AND the required set together, with
 *     effectiveRequired ⊆ effectiveTools;
 *   - `workflow_todo` is mandatory and its exclusion is refused;
 *   - a no-shell contract still STARTS a child (no missing-required-bash
 *     refusal) and writes the explicit v3 bootstrap payload;
 *   - a genuinely missing effective-required tool still fails bootstrap;
 *   - the execution gate denies shell/explore/forbidden tools even if they were
 *     reactivated, and the no-shell prompt never tells the child to use bash.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ORCHESTRATOR_CHILD_VERSION,
  applyNoShellContract,
  buildOrchestratorChildKickoff,
  buildOrchestratorChildSystemPrompt,
  childContractKey,
  detectNoShellInstruction,
  emptyOrchestratorChildContract,
  orchestratorChildToolRefusal,
  type OrchestratorChildContext,
  type OrchestratorChildContract,
} from "./orchestrator-child-contract.ts";
import {
  createOrchestratorBuildChild,
  orchestratorChildTools,
  resolveOrchestratorChildToolPolicy,
} from "./orchestrator-child-session.ts";

const NO_SHELL: OrchestratorChildContract = {
  hardConstraints: ["No shell."],
  forbiddenTools: ["bash"],
  shellQuarantine: true,
};

function ordinaryContext(): OrchestratorChildContext {
  return {
    version: ORCHESTRATOR_CHILD_VERSION,
    ...emptyOrchestratorChildContract(),
    runId: "run-1",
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

function childContext(contract: OrchestratorChildContract): OrchestratorChildContext {
  return { ...ordinaryContext(), ...contract };
}

test("the ordinary child keeps bash and the legacy required set", () => {
  const policy = resolveOrchestratorChildToolPolicy();
  assert.equal(policy.ok, true);
  if (!policy.ok) return;
  assert.ok(policy.selection.tools.includes("bash"));
  assert.ok(policy.selection.tools.includes("explore"));
  assert.ok(policy.selection.requiredTools.includes("bash"));
  assert.ok(policy.selection.requiredTools.includes("workflow_todo"));
  assert.equal(policy.selection.shellQuarantine, false);
  assert.deepEqual(policy.selection.forbiddenTools, []);
  assert.deepEqual(orchestratorChildTools(["bash"]).includes("bash"), true);
});

test("a no-shell contract narrows the allowlist and the required set together", () => {
  const policy = resolveOrchestratorChildToolPolicy({
    contract: NO_SHELL,
    extraTools: ["bash", "powershell", "explore", "my-extension-tool"],
  });
  assert.equal(policy.ok, true);
  if (!policy.ok) return;
  for (const tool of ["bash", "powershell", "explore"]) {
    assert.equal(policy.selection.tools.includes(tool), false, `${tool} removed`);
  }
  assert.equal(policy.selection.requiredTools.includes("bash"), false);
  assert.ok(policy.selection.requiredTools.includes("workflow_todo"));
  assert.ok(policy.selection.tools.includes("workflow_todo"));
  assert.ok(policy.selection.tools.includes("my-extension-tool"));
  assert.ok(policy.selection.forbiddenTools.includes("bash"));
  assert.ok(policy.selection.forbiddenTools.includes("powershell"));
  assert.equal(policy.selection.shellQuarantine, true);
  for (const required of policy.selection.requiredTools) {
    assert.ok(policy.selection.tools.includes(required), required);
  }
  assert.equal(orchestratorChildTools([], NO_SHELL).includes("bash"), false);
  assert.equal(orchestratorChildTools([], NO_SHELL).includes("explore"), false);
});

test("a contract that excludes workflow_todo is refused, never widened", () => {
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

test("dispatch prose maps only an explicit no-shell rule into the contract", () => {
  assert.equal(detectNoShellInstruction("Implement the row. ANY shell is forbidden."), true);
  assert.equal(detectNoShellInstruction("Do not run commands; edit the files only."), true);
  assert.equal(detectNoShellInstruction("There is no shell in this design."), true);
  assert.equal(
    detectNoShellInstruction("Document the shell command in the README."),
    false,
    "an unrelated mention never quarantines the row",
  );
  assert.equal(detectNoShellInstruction(undefined), false);
  const mapped = applyNoShellContract(emptyOrchestratorChildContract());
  assert.equal(mapped.shellQuarantine, true);
  assert.ok(mapped.forbiddenTools.includes("bash"));
  assert.notEqual(
    childContractKey(emptyOrchestratorChildContract()),
    childContractKey(mapped),
    "a toolset-changing amendment has a different identity",
  );
});

const SELF_EXTENSION_PATH = "/fake/workflow/index.ts";

/**
 * A recording SDK seam. `dropTools` simulates an allowlist that lost a required
 * tool so the generic missing-required-tool check is exercised for real.
 */
function fakeChildSdk(input: { dropTools?: readonly string[] } = {}) {
  const captured = {
    createCalls: 0,
    requestedTools: [] as string[],
    activeTools: [] as string[],
    entries: [] as Array<{ type: string; data: unknown }>,
    prompts: [] as string[],
    disposed: 0,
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
    createAgentSession: async (options: { tools?: string[] }) => {
      captured.createCalls += 1;
      captured.requestedTools = [...(options.tools ?? [])];
      captured.activeTools = captured.requestedTools.filter(
        (tool) => !(input.dropTools ?? []).includes(tool),
      );
      const session = {
        subscribe: () => () => {},
        prompt: async (text: string) => {
          captured.prompts.push(text);
        },
        followUp: async () => {},
        abort: async () => {},
        isStreaming: false,
        dispose: () => {
          captured.disposed += 1;
        },
        getActiveToolNames: () => [...captured.activeTools],
        modelRuntime: {
          getModel: (provider: string, id: string) => ({ provider, id }),
        },
      };
      return {
        session,
        extensionsResult: { extensions: [{ path: SELF_EXTENSION_PATH }] },
      };
    },
  };
  return { sdk, captured };
}

function factoryInput(context: OrchestratorChildContext, sdk: unknown) {
  return {
    context,
    cwd: "/project",
    agentDir: "/agent",
    modelRef: { provider: "p", id: "builder" },
    findModel: () => ({ provider: "p", id: "builder" }),
    selfExtensionPath: SELF_EXTENSION_PATH,
    extraTools: ["bash", "explore", "my-extension-tool"],
    loadSdk: async () => sdk,
  };
}

test("a no-shell row STARTS without a missing-required-bash refusal", async () => {
  const { sdk, captured } = fakeChildSdk();
  const result = await createOrchestratorBuildChild(
    factoryInput(childContext(NO_SHELL), sdk),
  );
  assert.equal(result.ok, true, result.error);
  assert.equal(captured.createCalls, 1);
  assert.equal(captured.requestedTools.includes("bash"), false);
  assert.equal(captured.requestedTools.includes("explore"), false);
  assert.ok(captured.requestedTools.includes("workflow_todo"));
  const entry = captured.entries.find(
    (item) => item.type === "workflow-orchestrator-child",
  );
  assert.ok(entry, "the v3 child context entry was written");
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

test("an ordinary row still STARTS with bash and writes empty contract fields", async () => {
  const { sdk, captured } = fakeChildSdk();
  const result = await createOrchestratorBuildChild(factoryInput(ordinaryContext(), sdk));
  assert.equal(result.ok, true, result.error);
  assert.ok(captured.requestedTools.includes("bash"));
  const entry = captured.entries.find(
    (item) => item.type === "workflow-orchestrator-child",
  );
  assert.ok(entry);
  const data = entry.data as Record<string, unknown>;
  assert.equal(data.version, 3);
  assert.deepEqual(data.hardConstraints, []);
  assert.deepEqual(data.forbiddenTools, []);
  assert.equal(data.shellQuarantine, false);
});

test("a missing effective-required tool still fails bootstrap", async () => {
  const { sdk, captured } = fakeChildSdk({ dropTools: ["workflow_todo"] });
  const result = await createOrchestratorBuildChild(
    factoryInput(childContext(NO_SHELL), sdk),
  );
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /workflow_todo/);
  assert.equal(captured.createCalls, 1);
});

test("a contract that excludes workflow_todo never creates a child", async () => {
  const { sdk, captured } = fakeChildSdk();
  const result = await createOrchestratorBuildChild(
    factoryInput(
      childContext({
        hardConstraints: [],
        forbiddenTools: ["workflow_todo"],
        shellQuarantine: false,
      }),
      sdk,
    ),
  );
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /workflow_todo/);
  assert.equal(captured.createCalls, 0, "refused before the SDK seam");
});

test("the execution gate denies shell and explore even if reactivated", () => {
  const context = childContext(NO_SHELL);
  for (const tool of ["bash", "powershell", "explore"]) {
    const refusal = orchestratorChildToolRefusal(context, tool);
    assert.ok(refusal, tool);
    assert.match(refusal, /^Permission policy:/, "the report classifier recognises it");
  }
  assert.equal(orchestratorChildToolRefusal(context, "read"), undefined);
  assert.equal(orchestratorChildToolRefusal(context, "workflow_todo"), undefined);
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
  assert.match(
    orchestratorChildToolRefusal(context, "orchestrator_start") ?? "",
    /^Permission policy:/,
  );
  assert.match(
    orchestratorChildToolRefusal(context, "questionnaire") ?? "",
    /^Permission policy:/,
  );
  assert.doesNotMatch(
    buildOrchestratorChildKickoff({
      context,
      row: { ref: "1", text: "Edit src/a.ts only." },
    }),
    /Use read\/edit\/write\/bash/i,
  );
});
