/**
 * Row 3: one centralized existing-local operation/semantics mapping drives the
 * registered tool gates and LocalUiaBackend. A qualified local support entry
 * must see the same exact support key from both sides.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { decideExecutionRoute, ExecutionRouteLedger, supportKeyOf, type Need, type RouteFacts } from "../execution-route.ts";
import {
  LOCAL_BACKEND_ROUTE_OPERATIONS,
  localRouteForBackendOperation,
  localRouteForOperation,
  localRouteForToolOperation,
  type LocalRouteMapping,
} from "../local-route-mapping.ts";

const DIGEST = "a".repeat(64);
const FACTS: RouteFacts = Object.freeze({
  hostBuild: DIGEST, workerBuild: DIGEST, os: "win32-x64", app: "notepad",
  controlClass: "window-root", controlVersion: "1", exclusionMethod: "per-window-enablewindow",
  liveAuthority: true, environmentId: "env-route-3", generation: "gen-route-3",
  targetRef: "notepad:42:1234:10",
});

function needFor(mapping: LocalRouteMapping): Need {
  return {
    place: "existing-local",
    operation: mapping.operation,
    semantics: mapping.semantics,
    targetRef: "notepad:42:1234:10",
    environmentId: "env-route-3",
    generation: "gen-route-3",
  };
}

function entryFor(mapping: LocalRouteMapping) {
  return {
    method: "local-uia",
    hostBuild: DIGEST, workerBuild: DIGEST, os: "win32-x64", app: "notepad",
    controlClass: "window-root", controlVersion: "1",
    operation: mapping.operation, semantics: mapping.semantics,
    exclusionMethod: "per-window-enablewindow",
    state: "qualified",
    proof: { verified: true, observedAt: 1, evidenceRevision: "rev-route-3" },
  };
}

test("tool gate and LocalUiaBackend needs produce the same qualified local support key", () => {
  const pairs = [
    { tool: "observe", backend: "inspect", expected: { operation: "inspect", semantics: "inspect", mode: "background-uia" } },
    { tool: "setText", backend: "act-set-empty-text", expected: { operation: "act-set-empty-text", semantics: "set-empty-text", mode: "background-uia" } },
  ] as const;
  for (const pair of pairs) {
    const toolMapping = localRouteForToolOperation(pair.tool);
    const backendMapping = localRouteForBackendOperation(pair.backend);
    assert.deepEqual(toolMapping, pair.expected, `tool mapping for ${pair.tool}`);
    assert.deepEqual(backendMapping, pair.expected, `backend mapping for ${pair.backend}`);
    assert.deepEqual(toolMapping, backendMapping, `${pair.tool} and ${pair.backend} must agree`);

    const toolNeed = needFor(toolMapping!);
    const backendNeed = needFor(backendMapping!);
    const toolKey = supportKeyOf({
      method: "local-uia", hostBuild: FACTS.hostBuild, workerBuild: FACTS.workerBuild, os: FACTS.os,
      app: FACTS.app, controlClass: FACTS.controlClass, controlVersion: FACTS.controlVersion,
      operation: toolNeed.operation, semantics: toolNeed.semantics, exclusionMethod: FACTS.exclusionMethod,
    });
    const backendKey = supportKeyOf({
      method: "local-uia", hostBuild: FACTS.hostBuild, workerBuild: FACTS.workerBuild, os: FACTS.os,
      app: FACTS.app, controlClass: FACTS.controlClass, controlVersion: FACTS.controlVersion,
      operation: backendNeed.operation, semantics: backendNeed.semantics, exclusionMethod: FACTS.exclusionMethod,
    });
    assert.ok(toolKey);
    assert.equal(toolKey, backendKey, "tool and backend needs must resolve the same exact support key");

    const ledger = new ExecutionRouteLedger();
    assert.equal(ledger.register(entryFor(pair.expected)).ok, true);
    const toolDecision = decideExecutionRoute(toolNeed, FACTS, ledger);
    const backendDecision = decideExecutionRoute(backendNeed, FACTS, ledger);
    assert.equal(toolDecision.allowed, true, `qualified entry must admit tool ${pair.tool}`);
    assert.equal(backendDecision.allowed, true, `qualified entry must admit backend ${pair.backend}`);
    if (toolDecision.allowed) {
      assert.equal(toolDecision.mode, "background-uia");
      assert.equal(toolDecision.needsForegroundApproval, false);
    }
  }
});

test("physical, pointer and lifecycle actions map explicitly without collapsing their support keys", () => {
  const toolRoutes = [
    ["observe", "inspect", "inspect", "background-uia"],
    ["setText", "act-set-empty-text", "set-empty-text", "background-uia"],
    ["type", "type", "keystrokes", "foreground-takeover"],
    ["chord", "chord", "keystrokes", "foreground-takeover"],
    ["move", "move", "pointer", "foreground-takeover"],
    ["click", "click", "pointer", "foreground-takeover"],
    ["doubleClick", "doubleClick", "pointer", "foreground-takeover"],
    ["rightClick", "rightClick", "pointer", "foreground-takeover"],
    ["drag", "drag", "pointer", "foreground-takeover"],
    ["scroll", "scroll", "pointer", "foreground-takeover"],
    ["focus", "focus", "lifecycle", "foreground-takeover"],
    ["wait", "wait", "lifecycle", "foreground-takeover"],
    ["close", "close", "lifecycle", "foreground-takeover"],
    ["detach", "detach", "lifecycle", "foreground-takeover"],
    ["capture", "capture", "inspect", "background-uia"],
    ["launch", "launch", "lifecycle", "foreground-takeover"],
  ] as const;
  for (const [tool, operation, semantics, mode] of toolRoutes) {
    assert.deepEqual(localRouteForToolOperation(tool), { operation, semantics, mode }, `mapping for ${tool}`);
  }
  const backendRoutes = [
    ["inspect", "inspect", "inspect", "background-uia"],
    ["reserve", "reserve", "lifecycle", "background-uia"],
    ["act-set-empty-text", "act-set-empty-text", "set-empty-text", "background-uia"],
    ["compare", "compare", "inspect", "background-uia"],
    ["verify", "verify", "inspect", "background-uia"],
    ["invoke", "invoke", "invoke", "background-uia"],
    ["toggle", "toggle", "toggle", "background-uia"],
    ["select", "select", "select", "background-uia"],
    ["expand-collapse", "expand-collapse", "expand-collapse", "background-uia"],
    ["set-value", "set-value", "set-value", "background-uia"],
    ["act-scroll", "act-scroll", "scroll", "background-uia"],
    ["read", "read", "read", "background-uia"],
    ["act-wait", "act-wait", "wait", "background-uia"],
  ] as const;
  for (const [backend, operation, semantics, mode] of backendRoutes) {
    assert.deepEqual(localRouteForBackendOperation(backend), { operation, semantics, mode }, `backend mapping for ${backend}`);
  }
  assert.deepEqual(LOCAL_BACKEND_ROUTE_OPERATIONS, ["inspect", "reserve", "act-set-empty-text", "compare", "verify", "invoke", "toggle", "select", "expand-collapse", "set-value", "act-scroll", "read", "act-wait"]);
  for (const tool of ["invoke", "toggle", "select", "expand", "collapse", "setValue", "semantic-scroll"]) {
    const mapped = localRouteForToolOperation(tool);
    assert.ok(mapped && mapped.mode === "background-uia", `semantic tool mapping for ${tool}`);
  }
});

test("the mapping table is closed: unknown, isolated/worker and release/cancel names never infer a route", () => {
  for (const unknown of ["unknown-operation", "", "observe ", "OBSERVE", "set-text", "hello", "capabilities", "attach", "receipt", "heartbeat", "release", "cancel"]) {
    assert.equal(localRouteForOperation(unknown), undefined, `unexpected mapping for ${JSON.stringify(unknown)}`);
    assert.equal(localRouteForToolOperation(unknown), undefined, `unexpected tool mapping for ${JSON.stringify(unknown)}`);
  }
  assert.equal(localRouteForBackendOperation("release"), undefined);
  assert.equal(localRouteForBackendOperation("cancel"), undefined);
  assert.equal(localRouteForBackendOperation("observe"), undefined, "tool aliases are not backend route operations");
  assert.equal(localRouteForBackendOperation("setText"), undefined, "tool aliases are not backend route operations");
});
