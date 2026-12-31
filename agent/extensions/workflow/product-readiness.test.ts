import assert from "node:assert/strict";
import { test } from "node:test";

import {
  evaluateProductReadiness,
  renderProductReadinessMessages,
  type ProductReadinessObservation,
} from "./product-readiness.ts";
import {
  decodeProductEnvironmentIntake,
  type ProductEnvironmentContract,
  type ProductEnvironmentResult,
} from "./product-environment.ts";

function valueOf<T>(result: ProductEnvironmentResult<T>): T {
  assert.ok(result.ok, result.ok ? "" : result.reason);
  return result.value;
}

function contract(raw: unknown): ProductEnvironmentContract {
  return valueOf(decodeProductEnvironmentIntake(raw)).contract;
}

function localContract(): ProductEnvironmentContract {
  return contract({ platform: "linux", outcome: "Local only", delivery: "local" });
}

function privateContract(): ProductEnvironmentContract {
  return contract({
    platform: "linux",
    outcome: "Private read",
    delivery: "local",
    source: {
      owner: "synthetic-owner",
      repo: "synthetic-repo",
      visibility: "private",
      access: "read-only",
      bindingId: "source-binding",
    },
    credentialRefs: [{
      bindingId: "source-binding",
      profileRef: "synthetic-profile",
      expectedPrincipal: "source-reader",
    }],
  });
}

function observation(capabilityId: string, extra: Partial<ProductReadinessObservation> = {}): ProductReadinessObservation {
  return { capabilityId, ...extra };
}

test("local-only readiness has zero cloud questions and no blocked delivery", () => {
  const report = valueOf(evaluateProductReadiness(localContract(), []));
  assert.equal(report.cloudQuestions, 0);
  assert.equal(report.blocked, false);
  assert.equal(report.deliveryBlocked, false);
  assert.deepEqual(report.capabilities, []);
});

test("private source read-only observation is ready without write permission", () => {
  const contractValue = privateContract();
  const report = valueOf(evaluateProductReadiness(contractValue, [
    observation("source-read", { principal: "source-reader", tokenValid: true }),
  ]));
  assert.equal(report.capabilities[0]?.state, "ready");
  assert.deepEqual(contractValue.capabilities[0]?.operations, ["read"]);
  assert.equal(report.blocked, false);
});

test("protected production stays reviewer-blocked until the named reviewer is present", () => {
  const contractValue = contract({
    platform: "linux",
    outcome: "Protected production",
    delivery: "production",
    protectedReviewer: "release-manager",
    managedEnvironment: true,
  });
  const blocked = valueOf(evaluateProductReadiness(contractValue, [
    observation("deploy-approved-artifact", { tokenValid: true }),
  ]));
  assert.equal(blocked.capabilities[0]?.state, "reviewer-required");
  assert.equal(blocked.mandatoryReviewer, true);
  assert.equal(blocked.planningHalted, false);
  assert.ok(blocked.unattendedAlternatives.length > 0);
  const ready = valueOf(evaluateProductReadiness(contractValue, [
    observation("deploy-approved-artifact", { tokenValid: true, reviewer: "release-manager" }),
  ]));
  assert.equal(ready.capabilities[0]?.state, "ready");
  assert.equal(ready.mandatoryReviewer, false);
});

test("stale token becomes ready only after an approved refresh observation", () => {
  const contractValue = privateContract();
  const stale = valueOf(evaluateProductReadiness(contractValue, [
    observation("source-read", { principal: "source-reader", tokenValid: false }),
  ]));
  assert.equal(stale.capabilities[0]?.state, "stale-token");
  assert.deepEqual(stale.refreshRequired, ["source-read"]);
  assert.equal(stale.capabilities[0]?.retryable, true);
  const refreshed = valueOf(evaluateProductReadiness(contractValue, [
    observation("source-read", { principal: "source-reader", tokenValid: false, refreshed: true }),
  ]));
  assert.equal(refreshed.capabilities[0]?.state, "ready");
  assert.deepEqual(refreshed.refreshRequired, []);
});

test("missing Windows computer-use capability names the smallest missing operation and milestone", () => {
  const contractValue = contract({
    platform: "windows",
    outcome: "Use a synthetic Windows browser",
    delivery: "local",
    capabilities: [{
      id: "windows-browser",
      area: "computer-use",
      expectedPrincipal: "windows-user",
      target: "windows-browser-session",
      operations: ["probe"],
    }],
  });
  const report = valueOf(evaluateProductReadiness(contractValue, [
    observation("windows-browser", { hostCapability: false }),
  ]));
  assert.equal(report.capabilities[0]?.state, "missing-capability");
  assert.equal(report.capabilities[0]?.missingOperation, "windows-browser-session");
  assert.equal(report.capabilities[0]?.milestone, "windows-browser");
});

test("an unavailable vault after reboot is not retried as a login", () => {
  const report = valueOf(evaluateProductReadiness(privateContract(), [
    observation("source-read", { vaultAvailable: false, rebooted: true }),
  ]));
  assert.equal(report.capabilities[0]?.state, "vault-unavailable");
  assert.equal(report.capabilities[0]?.missingOperation, "vault-unlock-after-reboot");
  assert.equal(report.capabilities[0]?.retryable, false);
});

test("unexpected principal and budget exhaustion are non-retryable policy states", () => {
  const principal = valueOf(evaluateProductReadiness(privateContract(), [
    observation("source-read", { principal: "unexpected-principal", tokenValid: true }),
  ]));
  assert.equal(principal.capabilities[0]?.state, "unexpected-principal");
  assert.equal(principal.capabilities[0]?.retryable, false);
  const budgetContract = contract({
    platform: "linux",
    outcome: "Bounded synthetic probe",
    delivery: "local",
    budgetCap: 5,
    capabilities: [{
      id: "paid-probe",
      area: "external-apis",
      expectedPrincipal: "paid-probe-principal",
      target: "synthetic/test",
      operations: ["probe"],
    }],
  });
  const budget = valueOf(evaluateProductReadiness(budgetContract, [
    observation("paid-probe", { budgetSpent: 5 }),
  ]));
  assert.equal(budget.capabilities[0]?.state, "budget-exhausted");
  assert.equal(budget.capabilities[0]?.retryable, false);
});

test("secret canary in an error is absent from model messages and stored evidence", () => {
  const canary = [67, 65, 78, 65, 82, 89, 45, 83, 69, 67, 82, 69, 84].map((code) => String.fromCharCode(code)).join("");
  const report = valueOf(evaluateProductReadiness(privateContract(), [
    observation("source-read", { error: new Error(canary) }),
  ]));
  assert.equal(report.capabilities[0]?.state, "provider-error");
  const malformedOperation = valueOf(evaluateProductReadiness(privateContract(), [
    observation("source-read", { hostCapability: false, missingOperation: canary }),
  ]));
  const exposed = JSON.stringify({
    messages: renderProductReadinessMessages(report),
    evidence: report.evidence,
    malformedOperation,
  });
  assert.equal(exposed.includes(canary), false, "canary must not cross the model or evidence boundary");
  assert.equal(malformedOperation.capabilities[0]?.missingOperation, "read");
});

test("policy refusal leaves unrelated planning running and does not elevate permissions", () => {
  const contractValue = contract({
    platform: "linux",
    outcome: "Independent synthetic reads",
    delivery: "local",
    capabilities: [
      {
        id: "source-read",
        area: "source-control",
        expectedPrincipal: "source-reader",
        target: "synthetic-owner/synthetic-repo",
        operations: ["read"],
      },
      {
        id: "ops-read",
        area: "operations",
        expectedPrincipal: "ops-reader",
        target: "synthetic/health",
        operations: ["read-health"],
      },
    ],
  });
  const report = valueOf(evaluateProductReadiness(contractValue, [
    observation("source-read", { state: "policy-refused" }),
    observation("ops-read", { state: "ready", principal: "ops-reader" }),
  ]));
  assert.equal(report.capabilities.find((entry) => entry.capabilityId === "source-read")?.state, "policy-refused");
  assert.equal(report.capabilities.find((entry) => entry.capabilityId === "ops-read")?.state, "ready");
  assert.equal(report.planningHalted, false);
  assert.equal(report.unrelatedPlanning, "continue");
  assert.deepEqual(contractValue.capabilities[0]?.operations, ["read"]);
});
