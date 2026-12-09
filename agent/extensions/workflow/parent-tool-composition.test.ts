/**
 * Parent tool-surface composition unit tests.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  buildParentToolComposition,
  parentToolNames,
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

test("a path-sourced AppPilot tool is loaded into the child and kept in its allowlist", () => {
  const base = supportedParentToolSurface({ tools: ["app_pilot_status"] });
  const surfaceWithAppPilot: ParentToolSurface = {
    ...base,
    info: base.info.map((entry) =>
      entry.name === "app_pilot_status"
        ? {
            ...entry,
            sourceInfo: {
              path: "/test/app-pilot/index.ts",
              source: "test",
              scope: "user",
              origin: "top-level",
            } as never,
          }
        : entry,
    ) as never,
    activeTools: [...base.activeTools, "app_pilot_status"],
  };
  const names = parentToolNames(surfaceWithAppPilot);
  assert.ok(names.activeDirect.includes("app_pilot_status"));
  const result = buildParentToolComposition(surfaceWithAppPilot, {
    root: surfaceWithAppPilot.cwd,
    selfPath: "/test/workflow/index.ts",
    allowNames: names.activeDirect,
    allowCallable: names.callable,
    requiredTools: ["workflow_todo", "app_pilot_status"],
    modelRef: { provider: "p", id: "builder" },
    contractKey: "contract",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(result.plan.extensionPaths.includes("/test/app-pilot/index.ts"));
  assert.ok(result.plan.activeDirect.includes("app_pilot_status"));
  assert.ok(result.plan.requiredTools.includes("app_pilot_status"));
});
