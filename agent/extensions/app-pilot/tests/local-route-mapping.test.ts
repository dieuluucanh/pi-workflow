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
    { tool: "observe", backend: "inspect", expected: { operation: "inspect", semantics: "inspect" } },
    { tool: "setText", backend: "act-set-empty-text", expected: { operation: "act-set-empty-text", semantics: "set-empty-text" } },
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
  }
});

test("physical, pointer and lifecycle actions map explicitly without collapsing their support keys", () => {
  const toolRoutes = [
    ["observe", "inspect", "inspect"],
    ["setText", "act-set-empty-text", "set-empty-text"],
    ["type", "type", "keystrokes"],
    ["chord", "chord", "keystrokes"],
    ["move", "move", "pointer"],
    ["click", "click", "pointer"],
    ["doubleClick", "doubleClick", "pointer"],
    ["rightClick", "rightClick", "pointer"],
    ["drag", "drag", "pointer"],
    ["scroll", "scroll", "pointer"],
    ["focus", "focus", "lifecycle"],
    ["wait", "wait", "lifecycle"],
    ["close", "close", "lifecycle"],
    ["detach", "detach", "lifecycle"],
    ["capture", "capture", "inspect"],
    ["launch", "launch", "lifecycle"],
  ] as const;
  for (const [tool, operation, semantics] of toolRoutes) {
    assert.deepEqual(localRouteForToolOperation(tool), { operation, semantics }, `mapping for ${tool}`);
  }
  const backendRoutes = [
    ["inspect", "inspect", "inspect"],
    ["reserve", "reserve", "lifecycle"],
    ["act-set-empty-text", "act-set-empty-text", "set-empty-text"],
    ["compare", "compare", "inspect"],
    ["verify", "verify", "inspect"],
  ] as const;
  for (const [backend, operation, semantics] of backendRoutes) {
    assert.deepEqual(localRouteForBackendOperation(backend), { operation, semantics }, `backend mapping for ${backend}`);
  }
  assert.deepEqual(LOCAL_BACKEND_ROUTE_OPERATIONS, ["inspect", "reserve", "act-set-empty-text", "compare", "verify"]);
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
