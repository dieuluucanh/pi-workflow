import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createProductAccessBinding,
  createProductAccessBroker,
  redactProductAccessError,
  type ProductAccessBinding,
  type ProductAccessBindingInput,
  type ProductAccessIntent,
} from "./product-access.ts";
import {
  decodeProductEnvironmentIntake,
  type ProductEnvironmentCapability,
  type ProductEnvironmentContract,
  type ProductEnvironmentResult,
} from "./product-environment.ts";

function environmentValue<T>(result: ProductEnvironmentResult<T>): T {
  assert.ok(result.ok, result.ok ? "" : result.reason);
  return result.value;
}

function contract(raw: unknown): ProductEnvironmentContract {
  return environmentValue(decodeProductEnvironmentIntake(raw)).contract;
}

function capability(contractValue: ProductEnvironmentContract, id: string): ProductEnvironmentCapability {
  const found = contractValue.capabilities.find((entry) => entry.id === id);
  assert.ok(found, id);
  return found;
}

function bindingFor(
  contractValue: ProductEnvironmentContract,
  id: string,
  overrides: Partial<ProductAccessBindingInput> = {},
): ProductAccessBinding {
  const cap = capability(contractValue, id);
  const created = createProductAccessBinding({
    bindingId: `${id}-binding`,
    contractDigest: contractValue.digest,
    policyRevision: contractValue.policyRevision,
    principal: cap.expectedPrincipal,
    resource: cap.resource ?? cap.target,
    operations: [...cap.operations],
    credentialRef: "synthetic-profile",
    renewal: cap.renewal,
    refreshable: cap.renewal === "managed",
    expiresAt: 1_000,
    ...overrides,
  });
  assert.ok(created.ok, created.ok ? "" : created.reason);
  return created.value;
}

function intentFor(
  contractValue: ProductEnvironmentContract,
  id: string,
  binding: ProductAccessBinding,
  overrides: Partial<ProductAccessIntent> = {},
): ProductAccessIntent {
  const cap = capability(contractValue, id);
  return {
    contract: contractValue,
    capabilityId: id,
    bindingId: binding.bindingId,
    operation: cap.operations[0],
    resource: cap.resource ?? cap.target,
    now: 100,
    ...overrides,
  };
}

function readOnlyContract(): ProductEnvironmentContract {
  return contract({
    platform: "linux",
    outcome: "Read one synthetic repository",
    delivery: "local",
    source: {
      owner: "synthetic-owner",
      repo: "synthetic-repo",
      visibility: "private",
      access: "read-only",
    },
  });
}

test("private source read-only permission allows read and refuses write without elevation", async () => {
  const contractValue = readOnlyContract();
  const binding = bindingFor(contractValue, "source-read");
  let calls = 0;
  const broker = createProductAccessBroker({
    contract: contractValue,
    bindings: [binding],
    host: { async perform() { calls += 1; return {}; } },
  });
  const read = await broker.authorize(intentFor(contractValue, "source-read", binding));
  assert.ok(read.ok, read.ok ? "" : read.reason);
  const write = await broker.authorize(intentFor(contractValue, "source-read", binding, { operation: "write" }));
  assert.equal(write.ok, false);
  if (!write.ok) assert.equal(write.code, "policy-refused");
  assert.equal(calls, 1);
  const stillRead = await broker.authorize(intentFor(contractValue, "source-read", binding));
  assert.ok(stillRead.ok);
  assert.equal(JSON.stringify(broker.evidence()).includes("credentialRef"), false);
});

test("stale token refreshes only through the approved binding and preserves identity and scope", async () => {
  const contractValue = contract({
    platform: "linux",
    outcome: "Read with a managed synthetic binding",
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
  const binding = bindingFor(contractValue, "source-read", { bindingId: "source-binding", expiresAt: 1_000 });
  let refreshes = 0;
  const broker = createProductAccessBroker({
    contract: contractValue,
    bindings: [binding],
    host: {
      async perform() { return {}; },
      async refresh(bindingId) {
        refreshes += 1;
        assert.equal(bindingId, "source-binding");
        return { principal: "source-reader", expiresAt: 3_000 };
      },
    },
  });
  const staleIntent = intentFor(contractValue, "source-read", binding, { now: 2_000 });
  const stale = await broker.authorize(staleIntent);
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.code, "stale-token");
    assert.equal(stale.refreshAvailable, true);
  }
  const refreshed = await broker.refresh(staleIntent);
  assert.ok(refreshed.ok, refreshed.ok ? "" : refreshed.reason);
  if (refreshed.ok) {
    assert.equal(refreshed.value.expiresAt, 3_000);
    assert.equal(refreshed.value.principal, "source-reader");
    assert.equal("credentialRef" in refreshed.value, false);
  }
  const ready = await broker.authorize(staleIntent);
  assert.ok(ready.ok, ready.ok ? "" : ready.reason);
  assert.equal(refreshes, 1);
  assert.equal(JSON.stringify(broker.evidence()).includes("synthetic-profile"), false);
});

test("an unexpected principal is refused before the host performs any operation", async () => {
  const contractValue = readOnlyContract();
  const binding = bindingFor(contractValue, "source-read", { principal: "unexpected-principal" });
  let calls = 0;
  const broker = createProductAccessBroker({
    contract: contractValue,
    bindings: [binding],
    host: { async perform() { calls += 1; return {}; } },
  });
  const result = await broker.authorize(intentFor(contractValue, "source-read", binding));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "unexpected-principal");
  assert.equal(calls, 0);
});

test("budget exhaustion refuses the operation and never performs a paid upgrade", async () => {
  const contractValue = contract({
    platform: "linux",
    outcome: "Run one bounded synthetic probe",
    delivery: "local",
    budgetCap: 5,
    capabilities: [{
      id: "paid-probe",
      area: "external-apis",
      expectedPrincipal: "paid-probe-principal",
      target: "synthetic/test",
      operations: ["probe"],
      cost: 1,
    }],
  });
  const binding = bindingFor(contractValue, "paid-probe", { budgetCap: 5 });
  let calls = 0;
  const broker = createProductAccessBroker({
    contract: contractValue,
    bindings: [binding],
    host: { async perform() { calls += 1; return {}; } },
  });
  const result = await broker.authorize(intentFor(contractValue, "paid-probe", binding, { budgetSpent: 5 }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "budget-exhausted");
  assert.equal(calls, 0);
});

test("a policy refusal does not elevate scope or halt an unrelated authorized operation", async () => {
  const contractValue = contract({
    platform: "linux",
    outcome: "Run independent synthetic reads",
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
  const source = bindingFor(contractValue, "source-read");
  const ops = bindingFor(contractValue, "ops-read");
  const broker = createProductAccessBroker({
    contract: contractValue,
    bindings: [source, ops],
    host: { async perform() { return {}; } },
  });
  const denied = await broker.authorize(intentFor(contractValue, "source-read", source, { operation: "write" }));
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.code, "policy-refused");
  const independent = await broker.authorize(intentFor(contractValue, "ops-read", ops));
  assert.ok(independent.ok, independent.ok ? "" : independent.reason);
  const sourceStillRead = await broker.authorize(intentFor(contractValue, "source-read", source));
  assert.ok(sourceStillRead.ok);
});

test("a secret canary in a provider error is absent from results and stored evidence", async () => {
  // Generate the synthetic marker at runtime so the source and Git diff do not
  // contain a literal canary. It is not a real credential.
  const canary = [83, 69, 67, 82, 69, 84, 45, 67, 65, 78, 65, 82, 89].map((code) => String.fromCharCode(code)).join("");
  const contractValue = readOnlyContract();
  const binding = bindingFor(contractValue, "source-read");
  const broker = createProductAccessBroker({
    contract: contractValue,
    bindings: [binding],
    host: { async perform() { throw new Error(canary); } },
  });
  const result = await broker.authorize(intentFor(contractValue, "source-read", binding));
  assert.equal(result.ok, false);
  const malformed = await broker.authorize(intentFor(contractValue, "source-read", binding, {
    resource: canary,
    artifactDigest: canary,
  }));
  assert.equal(malformed.ok, false);
  const exposed = JSON.stringify({ result, malformed, evidence: broker.evidence() });
  assert.equal(exposed.includes(canary), false, "canary must not appear in model results or evidence");
  const redacted = redactProductAccessError(new Error(canary));
  assert.equal(JSON.stringify(redacted).includes(canary), false);
});
