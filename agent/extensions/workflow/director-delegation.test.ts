/**
 * M10 - durable Director delegation.
 *
 * A delegation is a record plus a runtime dispatcher. These tests prove the
 * record is validated and digest-bound, narrowing never widens, and each
 * permitted effect gets one fresh single-use identity that a reload can never
 * replay while the spent budget survives.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  assessDelegationOperation,
  createDelegationDispatcher,
  createDirectorDelegation,
  narrowDirectorDelegation,
  restoreDelegationState,
  revokeDirectorDelegation,
  type DirectorDelegation,
  type DirectorDelegationDurableState,
} from "./director-delegation.ts";

const NOW = 1_000;

function makeDelegation(
  over: { operations?: Array<{ operation: any; maxCount?: number; maxCostUsd?: number }>; restrictions?: string[]; expiresAt?: number } = {},
): DirectorDelegation {
  const created = createDirectorDelegation({
    id: "del-1",
    principal: "human-owner",
    runId: "run-1",
    goalDigest: "sha256:goal",
    operations: over.operations ?? [
      { operation: "workspace-write", maxCount: 2 },
      { operation: "provider-call", maxCostUsd: 5 },
    ],
    ...(over.restrictions ? { restrictions: over.restrictions } : {}),
    expiresAt: over.expiresAt ?? NOW + 60_000,
    now: NOW,
  });
  assert.equal(created.ok, true);
  return (created as { ok: true; delegation: DirectorDelegation }).delegation;
}

function makeState(
  delegation: DirectorDelegation,
): DirectorDelegationDurableState {
  return { version: 1, delegation, budget: {}, updatedAt: NOW };
}

test("delegation: creation is validated, never guessed", () => {
  for (const input of [
    { id: "", principal: "p", runId: "r", goalDigest: "g", operations: [{ operation: "workspace-write" }], expiresAt: NOW + 1, now: NOW },
    { id: "d", principal: "", runId: "r", goalDigest: "g", operations: [{ operation: "workspace-write" }], expiresAt: NOW + 1, now: NOW },
    { id: "d", principal: "p", runId: "r", goalDigest: "g", operations: [{ operation: "workspace-write" }], expiresAt: NOW, now: NOW },
    { id: "d", principal: "p", runId: "r", goalDigest: "g", operations: [], expiresAt: NOW + 1, now: NOW },
    { id: "d", principal: "p", runId: "r", goalDigest: "g", operations: [{ operation: "nope" }], expiresAt: NOW + 1, now: NOW },
    { id: "d", principal: "p", runId: "r", goalDigest: "g", operations: [{ operation: "workspace-write" }, { operation: "workspace-write" }], expiresAt: NOW + 1, now: NOW },
    { id: "d", principal: "p", runId: "r", goalDigest: "g", operations: [{ operation: "workspace-write", maxCount: -1 }], expiresAt: NOW + 1, now: NOW },
  ] as any[]) {
    assert.equal(createDirectorDelegation(input).ok, false);
  }
});

test("delegation: the material digest is stable and tampering is refused", () => {
  const delegation = makeDelegation();
  const state = makeState(delegation);
  assert.equal(restoreDelegationState(state).ok, true);
  const tampered = {
    ...state,
    delegation: { ...delegation, operations: [{ operation: "release" }] },
  };
  const restored = restoreDelegationState(tampered);
  assert.equal(restored.ok, false);
  assert.equal((restored as any).code, "material-changed");
  assert.equal(
    restoreDelegationState({ ...state, version: 99 }).ok,
    false,
    "a future version is unreadable, never silently accepted",
  );
});

test("delegation: narrowing removes or lowers, never widens", () => {
  const delegation = makeDelegation({
    operations: [
      { operation: "workspace-write", maxCount: 3, maxCostUsd: 4 },
      { operation: "child-dispatch", maxCount: 2 },
    ],
  });
  const lowered = narrowDirectorDelegation(delegation, {
    lowerLimits: { "workspace-write": { maxCount: 1, maxCostUsd: 2 } },
    addRestrictions: ["no release"],
  });
  assert.equal(lowered.ok, true);
  const narrowed = (lowered as any).delegation as DirectorDelegation;
  assert.equal(
    narrowed.operations.find((o) => o.operation === "workspace-write")?.maxCount,
    1,
  );
  assert.ok(narrowed.restrictions.includes("no release"));
  assert.equal(
    narrowDirectorDelegation(delegation, {
      lowerLimits: { "workspace-write": { maxCount: 9 } },
    }).ok,
    false,
    "raising a limit is refused",
  );
  assert.equal(
    narrowDirectorDelegation(delegation, { expiresAt: delegation.expiresAt + 1 }).ok,
    false,
    "extending the expiry is refused",
  );
  assert.equal(
    narrowDirectorDelegation(delegation, {
      removeOperations: ["workspace-write", "child-dispatch"],
    }).ok,
    false,
    "narrowing cannot empty the delegation",
  );
});

test("delegation: revocation, expiry, branch and restrictions all refuse", () => {
  const delegation = makeDelegation();
  const state = makeState(delegation);
  assert.equal(
    assessDelegationOperation(state, {
      operation: "workspace-write",
      now: NOW + 1,
    }).ok,
    true,
  );
  assert.equal(
    assessDelegationOperation(state, {
      operation: "workspace-write",
      now: delegation.expiresAt,
    }).ok,
    false,
  );
  assert.equal(
    assessDelegationOperation(state, {
      operation: "workspace-write",
      now: NOW + 1,
      branchId: "other",
    }).ok,
    true,
    "an unscoped delegation applies to every branch",
  );
  const revoked = makeState(revokeDirectorDelegation(delegation, "steering", NOW + 2));
  const refused = assessDelegationOperation(revoked, {
    operation: "workspace-write",
    now: NOW + 3,
  });
  assert.equal(refused.ok, false);
  assert.equal((refused as any).code, "revoked");
  const restricted = makeState(makeDelegation({ restrictions: ["no network"] }));
  const restrictedResult = assessDelegationOperation(restricted, {
    operation: "workspace-write",
    now: NOW + 1,
  });
  assert.equal(restrictedResult.ok, false);
  assert.equal((restrictedResult as any).code, "restricted");
  assert.equal(
    assessDelegationOperation(state, { operation: "release", now: NOW + 1 }).ok,
    false,
    "an operation outside the grant is refused",
  );
});

test("delegation dispatcher: one fresh identity per effect, no replay", () => {
  const state = makeState(makeDelegation());
  const dispatcher = createDelegationDispatcher(state);
  const first = dispatcher.reserve({
    operation: "workspace-write",
    now: NOW + 1,
  });
  assert.equal(first.ok, true);
  const dispatchId = (first as any).dispatchId as string;
  assert.equal(
    dispatcher.commit(dispatchId, { outcome: "launched" }).ok,
    true,
  );
  assert.equal(
    dispatcher.commit(dispatchId, { outcome: "launched" }).ok,
    false,
    "a dispatch identity is single-use",
  );
  assert.equal(dispatcher.durable().budget["workspace-write"]?.count, 1);
  assert.equal(dispatcher.durable().budget["workspace-write"]?.spent, 0);
});

test("delegation dispatcher: unknown launch reconciles before retry", () => {
  const state = makeState(makeDelegation());
  const dispatcher = createDelegationDispatcher(state);
  const reserved = dispatcher.reserve({
    operation: "provider-call",
    costUsd: 2,
    now: NOW + 1,
  });
  assert.equal(reserved.ok, true);
  const id = (reserved as any).dispatchId as string;
  const uncertain = dispatcher.commit(id, { outcome: "unknown" });
  assert.equal(uncertain.status, "reconcile-required");
  assert.equal(
    dispatcher.release(id).ok,
    false,
    "an uncertain dispatch cannot be silently released",
  );
  assert.equal(dispatcher.reconcile(id, "launched").ok, true);
  assert.equal(dispatcher.durable().budget["provider-call"]?.spent, 2);
});

test("delegation dispatcher: hard cap is never satisfied by an unknown cost", () => {
  const state = makeState(makeDelegation());
  const dispatcher = createDelegationDispatcher(state);
  const reserved = dispatcher.reserve({
    operation: "provider-call",
    now: NOW + 1,
    requiresHardCost: true,
  });
  assert.equal(reserved.ok, false);
  assert.equal((reserved as any).code, "cost-unknown");
});

test("delegation dispatcher: a reload keeps spent budget and drops in-flight ids", () => {
  const state = makeState(makeDelegation());
  const dispatcher = createDelegationDispatcher(state);
  const first = dispatcher.reserve({
    operation: "workspace-write",
    now: NOW,
  });
  dispatcher.commit((first as any).dispatchId, { outcome: "launched" });
  const durable = dispatcher.durable();
  const restored = restoreDelegationState(JSON.parse(JSON.stringify(durable)));
  assert.equal(restored.ok, true);
  const reloaded = createDelegationDispatcher((restored as any).state);
  assert.equal(
    reloaded.commit((first as any).dispatchId, { outcome: "launched" }).ok,
    false,
    "an old dispatch id is unknown after reload, never replayed",
  );
  assert.equal(reloaded.durable().budget["workspace-write"]?.count, 1);
});

test("delegation: two milestones share one scope until the aggregate limit", () => {
  const state = makeState(
    makeDelegation({
      operations: [{ operation: "child-dispatch", maxCount: 2 }],
    }),
  );
  const dispatcher = createDelegationDispatcher(state);
  const milestone1 = dispatcher.reserve({
    operation: "child-dispatch",
    now: NOW,
  });
  assert.equal(milestone1.ok, true);
  dispatcher.commit((milestone1 as any).dispatchId, { outcome: "launched" });
  const milestone2 = dispatcher.reserve({
    operation: "child-dispatch",
    now: NOW,
  });
  assert.equal(milestone2.ok, true);
  dispatcher.commit((milestone2 as any).dispatchId, { outcome: "launched" });
  const exhausted = dispatcher.reserve({
    operation: "child-dispatch",
    now: NOW,
  });
  assert.equal(exhausted.ok, false);
  assert.equal((exhausted as any).code, "budget-exhausted");
});

test("delegation: overlapping reservations cannot exceed the aggregate cap", () => {
  const state = makeState(
    makeDelegation({
      operations: [{ operation: "provider-call", maxCostUsd: 3 }],
    }),
  );
  const dispatcher = createDelegationDispatcher(state);
  const first = dispatcher.reserve({
    operation: "provider-call",
    costUsd: 2,
    now: NOW,
  });
  assert.equal(first.ok, true);
  const overlapping = dispatcher.reserve({
    operation: "provider-call",
    costUsd: 2,
    now: NOW,
  });
  assert.equal(overlapping.ok, false, "reserved cost counts against the cap");
});

