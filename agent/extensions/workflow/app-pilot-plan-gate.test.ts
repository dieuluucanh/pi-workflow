/**
 * AppPilot tool gate tests.
 *
 * The rule is an allowlist: every `app_pilot_*` name that is not one of the five
 * passive/emergency controls is refused while Plan or a review round owns the
 * turn. These tests pin the five safe controls, the six blocked names, the
 * unknown/future-name denial, and the non-Plan paths where the gate stays out
 * of the way.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  APPPILOT_SAFE_CONTROL_TOOLS,
  appPilotPlanToolRefusal,
  isAppPilotTool,
} from "./app-pilot-plan-gate.ts";

const BLOCKED = [
  "app_pilot_plan",
  "app_pilot_propose",
  "app_pilot_step",
  "app_pilot_observe",
  "app_pilot_capture",
  "app_pilot_input",
] as const;

test("the allowlist is exactly the five passive/emergency controls", () => {
  assert.deepEqual([...APPPILOT_SAFE_CONTROL_TOOLS].sort(), [
    "app_pilot_apps",
    "app_pilot_evidence",
    "app_pilot_report",
    "app_pilot_status",
    "app_pilot_stop",
  ]);
});

test("Plan refuses every non-safe AppPilot tool, including the authority trio", () => {
  for (const toolName of BLOCKED) {
    const reason = appPilotPlanToolRefusal({ mode: "plan", toolName });
    assert.equal(typeof reason, "string", `${toolName} must be refused in Plan`);
    assert.match(reason!, /Plan mode cannot act on the desktop/);
    assert.match(reason!, new RegExp(toolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("Plan refuses a future or renamed AppPilot tool by default", () => {
  for (const toolName of ["app_pilot_shell", "app_pilot_dragdrop", "app_pilot_plan_v2"]) {
    assert.equal(
      typeof appPilotPlanToolRefusal({ mode: "plan", toolName }),
      "string",
      `${toolName} must be denied by the allowlist`,
    );
  }
});

test("Plan still allows the five safe controls", () => {
  for (const toolName of APPPILOT_SAFE_CONTROL_TOOLS) {
    assert.equal(
      appPilotPlanToolRefusal({ mode: "plan", toolName }),
      undefined,
      `${toolName} must stay available in Plan`,
    );
  }
});

test("a reviewer-owned Build or Orchestrator turn refuses the same non-safe names", () => {
  for (const mode of ["build", "orchestrator"] as const) {
    for (const toolName of ["app_pilot_plan", "app_pilot_propose", "app_pilot_step"]) {
      const reason = appPilotPlanToolRefusal({ mode, toolName, reviewerOwned: true });
      assert.equal(typeof reason, "string", `${mode}/${toolName} must be refused`);
      assert.match(reason!, /reviewer-owned turn cannot mutate AppPilot/);
    }
    for (const toolName of APPPILOT_SAFE_CONTROL_TOOLS) {
      assert.equal(
        appPilotPlanToolRefusal({ mode, toolName, reviewerOwned: true }),
        undefined,
        `${mode}/${toolName} must stay available during review`,
      );
    }
  }
});

test("a normal Build/Orchestrator/Default turn is not gated", () => {
  for (const mode of ["build", "orchestrator", null] as const) {
    for (const toolName of [...BLOCKED, ...APPPILOT_SAFE_CONTROL_TOOLS]) {
      assert.equal(
        appPilotPlanToolRefusal({ mode, toolName, reviewerOwned: false }),
        undefined,
        `${String(mode)}/${toolName} must be allowed outside Plan/review`,
      );
    }
  }
});

test("non-AppPilot tools are ignored entirely", () => {
  for (const toolName of ["read", "bash", "workflow_todo", "app_pilot", "app_pilotx"]) {
    assert.equal(appPilotPlanToolRefusal({ mode: "plan", toolName }), undefined);
  }
  assert.equal(appPilotPlanToolRefusal({ mode: "plan", toolName: "  " }), undefined);
});

test("isAppPilotTool is exact about the namespace prefix", () => {
  assert.equal(isAppPilotTool("app_pilot_status"), true);
  assert.equal(isAppPilotTool("  app_pilot_capture  "), true);
  assert.equal(isAppPilotTool("app_pilot"), false);
  assert.equal(isAppPilotTool("app_pilotx"), false);
  assert.equal(isAppPilotTool(null), false);
});
