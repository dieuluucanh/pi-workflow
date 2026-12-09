/**
 * Retained-coordinator host admission.
 *
 * The one-shot print/JSON refusal must stay for a real root host and for every
 * non-Orchestrator child, while a host-established retained Orchestrator child
 * is allowed. No `hasUI` spoofing and no bind-mode change is involved.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { admitOrchestratorHost } from "./orchestrator-host-admission.ts";

const root = {
  hasUI: false,
  mode: "print",
  childBinding: "none" as const,
  lineageRole: undefined,
  depth: 0,
};

test("a root one-shot print/JSON host is still refused", () => {
  const result = admitOrchestratorHost(root);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "build_tools_unsupported_host");
});

test("a persistent host is admitted", () => {
  assert.equal(admitOrchestratorHost({ ...root, hasUI: true }).ok, true);
  assert.equal(
    admitOrchestratorHost({ ...root, mode: "rpc", hasUI: false }).ok,
    true,
  );
});

test("a retained in-process Orchestrator child is admitted", () => {
  const result = admitOrchestratorHost({
    hasUI: false,
    mode: "print",
    childBinding: "in-process",
    lineageRole: "orchestrator",
    depth: 1,
  });
  assert.equal(result.ok, true);
});

test("a Planner or Builder child cannot use the retained exception", () => {
  for (const role of ["planner", "builder"] as const) {
    const result = admitOrchestratorHost({
      hasUI: false,
      mode: "print",
      childBinding: "in-process",
      lineageRole: role,
      depth: 1,
    });
    assert.equal(result.ok, false);
    if (result.ok) continue;
    assert.equal(result.code, "build_tools_unsupported_host");
  }
});

test("an Orchestrator lineage without a parent depth is not retained", () => {
  const result = admitOrchestratorHost({
    hasUI: false,
    mode: "print",
    childBinding: "in-process",
    lineageRole: "orchestrator",
    depth: 0,
  });
  assert.equal(result.ok, false);
});

test("an inferred orchestrator label without the host binding is refused", () => {
  const result = admitOrchestratorHost({
    hasUI: false,
    mode: "json",
    childBinding: "none",
    lineageRole: "orchestrator",
    depth: 2,
  });
  assert.equal(result.ok, false);
});
