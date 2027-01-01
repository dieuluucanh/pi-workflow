/**
 * Parent tool-surface composition unit tests.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  buildParentToolComposition,
  isDirectorTool,
  parentToolNames,
  parentToolPolicyForRole,
  toChildToolDefinition,
  validateChildToolSurface,
  type ParentToolSurface,
} from "./parent-tool-composition.ts";
import { supportedParentToolSurface } from "./test-support.ts";

const surface: ParentToolSurface = supportedParentToolSurface({
  tools: ["my-extension-tool"],
});

test("parentToolNames separates active direct from callable names", () => {
  const names = parentToolNames(surface);
  assert.ok(names.activeDirect.includes("read"));
  assert.ok(names.callable.includes("read"));
  assert.equal(names.activeDirect.includes("orchestrator_start"), true);
  assert.equal(names.callable.includes("orchestrator_start"), true);
});

test("a captured surface builds a child plan and a stable generation", () => {
  const names = parentToolNames(surface);
  const plan = buildParentToolComposition(surface, {
    root: surface.cwd,
    selfPath: "/test/workflow/index.ts",
    allowNames: ["read", "bash", "workflow_todo", "questionnaire"],
    allowCallable: names.callable,
    requiredTools: ["read", "bash", "workflow_todo"],
    modelRef: { provider: "p", id: "builder" },
    contractKey: "contract",
  });
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.ok(plan.plan.activeDirect.includes("read"));
  assert.ok(plan.plan.callable.includes("read"));
  assert.ok(plan.plan.requiredTools.includes("workflow_todo"));
  assert.ok(plan.plan.extensionPaths.includes("/test/workflow/index.ts"));
  assert.match(plan.plan.generation, /^[0-9a-f]{64}$/);
});

test("a missing surface refuses before a child exists", () => {
  const result = buildParentToolComposition(undefined, {
    root: "/project",
    selfPath: "/test/workflow/index.ts",
    allowNames: ["read"],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "build_tools_unavailable");
});

test("the child validation catches a missing callable tool", () => {
  const names = parentToolNames(surface);
  const built = buildParentToolComposition(surface, {
    root: surface.cwd,
    selfPath: "/test/workflow/index.ts",
    allowNames: ["read", "workflow_todo"],
    allowCallable: names.callable,
    requiredTools: ["read", "workflow_todo"],
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;
  const validated = validateChildToolSurface({
    plan: built.plan,
    activeTools: ["read", "workflow_todo"],
    callableTools: ["read", "workflow_todo"],
  });
  assert.equal(validated.ok, false);
  if (validated.ok) return;
  assert.match(validated.reason, /missing parent callable tool/);
});

test("role-aware parent policy derives each child from the parent surface", () => {
  const planner = parentToolPolicyForRole("planner", surface);
  assert.ok(planner.activeDirect.includes("edit"));
  assert.ok(planner.activeDirect.includes("write"));
  assert.ok(planner.activeDirect.includes("my-extension-tool"));
  assert.ok(planner.activeDirect.includes("plan_revision_done"));
  assert.ok(planner.activeDirect.includes("questionnaire"));
  assert.equal(
    planner.activeDirect.some((name) => name.startsWith("orchestrator_")),
    false,
  );
  assert.equal(
    planner.activeDirect.some((name) => name.startsWith("director_")),
    false,
  );
  assert.ok(planner.excluded.includes("orchestrator_start"));

  const orchestrator = parentToolPolicyForRole("orchestrator", surface);
  assert.ok(orchestrator.activeDirect.includes("edit"));
  assert.ok(orchestrator.activeDirect.includes("write"));
  assert.ok(orchestrator.activeDirect.includes("my-extension-tool"));
  assert.ok(orchestrator.activeDirect.includes("orchestrator_start"));
  assert.equal(orchestrator.activeDirect.includes("plan_revision_done"), false);
  assert.equal(
    orchestrator.activeDirect.some((name) => name.startsWith("director_")),
    false,
  );

  const builder = parentToolPolicyForRole("builder", surface);
  assert.ok(builder.activeDirect.includes("edit"));
  assert.ok(builder.activeDirect.includes("my-extension-tool"));
  assert.ok(builder.activeDirect.includes("workflow_todo"));
  assert.equal(
    builder.activeDirect.some((name) => name.startsWith("orchestrator_")),
    false,
  );
  assert.equal(builder.activeDirect.includes("plan_revision_done"), false);
  assert.deepEqual(builder.required, ["workflow_todo"]);

  assert.equal(isDirectorTool("director_start"), true);
  assert.equal(isDirectorTool("read"), false);
});

test("the adapter takes exposure from ToolInfo, not AgentTool", () => {
  const info = surface.info.find((entry) => entry.name === "read");
  assert.ok(info);
  const tool = surface.tools.find((entry) => entry.name === "read");
  assert.ok(tool);
  const adapted = toChildToolDefinition(tool, info);
  assert.equal(adapted.name, "read");
  assert.equal(adapted.exposure, "direct");
  assert.equal((adapted.execute as (...args: unknown[]) => unknown).length, 5);
});

test("composed Orchestrator surface keeps its native coordinator tools", () => {
  const names = parentToolNames(surface);
  const policy = parentToolPolicyForRole("orchestrator", surface);
  const built = buildParentToolComposition(surface, {
    role: "orchestrator",
    root: surface.cwd,
    selfPath: "/test/workflow/index.ts",
    allowNames: policy.activeDirect,
    allowCallable: policy.callable,
    requiredTools: policy.required,
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;
  // The regression this pins: the composer used to strip every orchestrator_*
  // name after the role policy added it, so the child could only emit prose.
  assert.ok(built.plan.activeDirect.includes("orchestrator_start"));
  assert.ok(built.plan.activeDirect.includes("orchestrator_dispatch"));
  assert.ok(built.plan.callable.includes("orchestrator_accept"));
  assert.ok(built.plan.requiredTools.includes("orchestrator_accept"));
  assert.equal(built.plan.requiredTools.includes("plan_revision_done"), false);
  assert.equal(built.plan.role, "orchestrator");

  const validated = validateChildToolSurface({
    plan: built.plan,
    activeTools: policy.required,
    callableTools: built.plan.callable,
  });
  assert.equal(validated.ok, true);
  if (validated.ok) return;
});

test("composed Planner surface keeps plan_revision_done active", () => {
  const names = parentToolNames(surface);
  const policy = parentToolPolicyForRole("planner", surface);
  const built = buildParentToolComposition(surface, {
    role: "planner",
    root: surface.cwd,
    selfPath: "/test/workflow/index.ts",
    allowNames: policy.activeDirect,
    allowCallable: policy.callable,
    requiredTools: policy.required,
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.ok(built.plan.activeDirect.includes("plan_revision_done"));
  assert.ok(built.plan.requiredTools.includes("plan_revision_done"));
  assert.equal(
    built.plan.activeDirect.some((name) => name.startsWith("orchestrator_")),
    false,
  );
});

test("composed Builder surface never gains coordinator tools", () => {
  const names = parentToolNames(surface);
  const policy = parentToolPolicyForRole("builder", surface);
  const built = buildParentToolComposition(surface, {
    role: "builder",
    root: surface.cwd,
    selfPath: "/test/workflow/index.ts",
    allowNames: [
      ...policy.activeDirect,
      "orchestrator_start",
      "plan_revision_done",
    ],
    allowCallable: [...policy.callable, "orchestrator_start"],
    requiredTools: policy.required,
  });
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.equal(
    built.plan.activeDirect.some((name) => name.startsWith("orchestrator_")),
    false,
  );
  assert.equal(built.plan.activeDirect.includes("plan_revision_done"), false);
});

test("a role contract that loses a required tool refuses before prompting", () => {
  const built = buildParentToolComposition(surface, {
    role: "planner",
    root: surface.cwd,
    selfPath: "/test/workflow/index.ts",
    allowNames: ["read", "workflow_todo"],
    requiredTools: ["read", "workflow_todo"],
  });
  assert.equal(built.ok, false);
  if (built.ok) return;
  assert.equal(built.code, "build_tools_incomplete");
  assert.match(built.reason, /plan_revision_done/);
});
