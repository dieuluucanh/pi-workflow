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
  createOrchestratorBuildChild,
  createWorkflowChild,
  orchestratorChildTools,
  resolveOrchestratorChildToolPolicy,
} from "./orchestrator-child-session.ts";
import { HOST_REFUSAL_CODES } from "./orchestrator-evidence.ts";
import {
  childCapabilities,
  type WorkflowChildContext,
} from "./session-lineage.ts";
import { supportedParentToolSurface } from "./test-support.ts";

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
  assert.ok((policy.selection.tools ?? []).includes("bash"));
  assert.ok((policy.selection.tools ?? []).includes("explore"));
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
    assert.equal((policy.selection.tools ?? []).includes(tool), false, `${tool} removed`);
  }
  assert.equal(policy.selection.requiredTools.includes("bash"), false);
  assert.ok(policy.selection.requiredTools.includes("workflow_todo"));
  assert.ok((policy.selection.tools ?? []).includes("workflow_todo"));
  assert.ok((policy.selection.tools ?? []).includes("my-extension-tool"));
  assert.ok(policy.selection.forbiddenTools.includes("bash"));
  assert.ok(policy.selection.forbiddenTools.includes("powershell"));
  assert.equal(policy.selection.shellQuarantine, true);
  for (const required of policy.selection.requiredTools) {
    assert.ok((policy.selection.tools ?? []).includes(required), required);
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

test("prose can only raise a diagnostic, never change the row contract", () => {
  // The incident's scoped clause is ordinary prose: it must NOT be read as a
  // total ban; the declared contract stays the only permission source.
  assert.equal(
    findUnstructuredNoShellDirective(
      "Use read/edit/write or grep tools for source (no shell search writes or sed/cat).",
    ),
    undefined,
  );
  assert.equal(findUnstructuredNoShellDirective("Implement the row. ANY shell is forbidden."), undefined);
  assert.equal(findUnstructuredNoShellDirective("Do not run commands; edit the files only."), undefined);
  assert.equal(findUnstructuredNoShellDirective("Document the shell command in the README."), undefined);
  assert.equal(findUnstructuredNoShellDirective(undefined), undefined);
  assert.deepEqual(findUnstructuredNoShellDirective("No shell."), {
    line: 1,
    directive: "No shell.",
  });
  assert.deepEqual(
    findUnstructuredNoShellDirective("Step one\nno shell\nStep three"),
    { line: 2, directive: "no shell" },
  );
  for (const example of [
    "```text\nNo shell.\n```",
    "> No shell.",
    "    No shell.",
    '"No shell."',
    "log: No shell.",
    "transcript:\nNo shell.\nmore",
  ]) {
    assert.equal(
      findUnstructuredNoShellDirective(example),
      undefined,
      `an example/quote/log must not become a directive: ${example}`,
    );
  }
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

const SELF_EXTENSION_PATH = "/fake/workflow/index.ts";

/**
 * A recording SDK seam. `dropTools` simulates an allowlist that lost a required
 * tool so the generic missing-required-tool check is exercised for real.
 */
function fakeChildSdk(input: { dropTools?: readonly string[] } = {}) {
  const captured = {
    createCalls: 0,
    requestedTools: [] as string[],
    requestedExcludeTools: [] as string[],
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
        getCallableToolNames: () => [...captured.activeTools],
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
    parentToolSurface: supportedParentToolSurface({
      tools: ["my-extension-tool"],
    }),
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
  assert.ok(captured.requestedExcludeTools.includes("bash"));
  assert.ok(captured.requestedExcludeTools.includes("explore"));
  assert.ok(captured.requestedTools.includes("workflow_todo"));
  assert.equal(captured.activeTools.includes("bash"), false);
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
  assert.ok(captured.activeTools.includes("bash"));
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
  assert.equal(
    orchestratorChildToolRefusal(context, "questionnaire"),
    undefined,
    "questionnaire is a normal Build capability, scoped to the child's UI",
  );
  assert.doesNotMatch(
    buildOrchestratorChildKickoff({
      context,
      row: { ref: "1", text: "Edit src/a.ts only." },
    }),
    /Use read\/edit\/write\/bash/i,
  );
});

test("a declared no-shell row exposes disabled-tool facts with stable codes", () => {
  const policy = resolveOrchestratorChildToolPolicy({ contract: NO_SHELL });
  assert.ok(policy.ok);
  const facts = policy.selection.disabledFacts;
  const bash = facts.find((fact) => fact.tool === "bash");
  const explore = facts.find((fact) => fact.tool === "explore");
  assert.equal(bash?.source, "declared_contract");
  assert.equal(bash?.code, HOST_REFUSAL_CODES.rowContractForbiddenTool);
  assert.equal(
    facts.find((fact) => fact.tool === "powershell")?.code,
    HOST_REFUSAL_CODES.rowContractNoShell,
  );
  assert.equal(
    explore?.code,
    HOST_REFUSAL_CODES.rowContractNoShellExplore,
  );
  const ordinary = resolveOrchestratorChildToolPolicy({
    contract: emptyOrchestratorChildContract(),
  });
  assert.ok(ordinary.ok);
  assert.deepEqual(ordinary.selection.disabledFacts, []);
});

function lineage(
  role: "planner" | "orchestrator" | "builder",
): WorkflowChildContext {
  const caps = childCapabilities(role);
  return {
    version: 1,
    role,
    depth: role === "builder" ? 2 : 1,
    mode: caps.mode,
    mayReview: caps.mayReview,
    mayOrchestrate: caps.mayOrchestrate,
    maySpawn: caps.maySpawn,
    rootSessionId: "root-1",
    parentSessionId: "root-1",
    createdAt: 1,
  };
}

test("createWorkflowChild: the role entry points refuse before creating anything", async () => {
  const planner = await createWorkflowChild({
    role: "planner",
    lineage: lineage("planner"),
    cwd: process.cwd(),
    agentDir: process.cwd(),
    modelRef: { provider: "p", id: "m" },
    findModel: () => ({ provider: "p", id: "m" }),
    selfExtensionPath: "/test/workflow/index.ts",
  });
  assert.equal(planner.ok, false);
  assert.equal(planner.code, "build_tools_unavailable");

  const builder = await createWorkflowChild({
    role: "builder",
    lineage: lineage("builder"),
    cwd: process.cwd(),
    agentDir: process.cwd(),
    modelRef: { provider: "p", id: "m" },
    findModel: () => ({ provider: "p", id: "m" }),
    selfExtensionPath: "/test/workflow/index.ts",
  });
  assert.equal(builder.ok, false);
  assert.equal(builder.code, "contract_missing");
});
