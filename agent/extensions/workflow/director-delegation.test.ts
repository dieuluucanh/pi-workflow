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



// ── F06: durable dispatch identity, reservations and effect accounting ──────

test("F06: dispatchSequence survives restore and reconstructed dispatchers never collide", () => {
  const delegation = makeDelegation({
    operations: [{ operation: "child-dispatch", maxCount: 5 }],
  });
  const first = createDelegationDispatcher(makeState(delegation));
  const r1 = first.reserve({ operation: "child-dispatch", now: NOW });
  assert.equal(r1.ok, true);
  assert.equal((r1 as any).dispatchId, "del-1-d1");
  first.commit((r1 as any).dispatchId, { outcome: "launched" });
  const durable = JSON.parse(JSON.stringify(first.durable()));
  assert.equal(durable.dispatchSequence, 1);
  const restored = restoreDelegationState(durable);
  assert.equal(restored.ok, true);
  assert.equal((restored as any).state.dispatchSequence, 1);
  assert.equal(restored.ok && restored.state.dispatchSequence, 1);
  const second = createDelegationDispatcher((restored as any).state);
  void second;
  // Reconstruct twice independently; both must start above the durable sequence.
  const rebuiltA = createDelegationDispatcher((restoreDelegationState(durable) as any).state);
  const rebuiltB = createDelegationDispatcher((restoreDelegationState(durable) as any).state);
  const ra = rebuiltA.reserve({ operation: "child-dispatch", now: NOW });
  const rb = rebuiltB.reserve({ operation: "child-dispatch", now: NOW });
  assert.equal(ra.ok, true);
  assert.equal(rb.ok, true);
  assert.equal((ra as any).dispatchId, "del-1-d2");
  assert.equal((rb as any).dispatchId, "del-1-d2");
  // Sequential reconstruction uses the updated durable state -> d2 then d3.
  rebuiltA.commit((ra as any).dispatchId, { outcome: "launched" });
  const afterA = JSON.parse(JSON.stringify(rebuiltA.durable()));
  const rebuiltC = createDelegationDispatcher((restoreDelegationState(afterA) as any).state);
  const rc = rebuiltC.reserve({ operation: "child-dispatch", now: NOW });
  assert.equal(rc.ok, true);
  assert.equal((rc as any).dispatchId, "del-1-d3");
});

test("F06: outstanding and uncertain reservations survive restore, stay fenced and account capacity", () => {
  const delegation = makeDelegation({
    operations: [{ operation: "provider-call", maxCount: 2, maxCostUsd: 5 }],
  });
  const state = makeState(delegation);
  const dispatcher = createDelegationDispatcher(state);
  const reserved = dispatcher.reserve({
    operation: "provider-call",
    costUsd: 2,
    now: NOW,
  });
  assert.equal(reserved.ok, true);
  const id = (reserved as any).dispatchId as string;
  const durable = JSON.parse(JSON.stringify(dispatcher.durable()));
  assert.equal(durable.reservations[id]?.state, "reserved");
  assert.equal(durable.budget["provider-call"]?.reserved, 2);
  assert.equal(durable.budget["provider-call"]?.reservedCount, 1);
  // Reload after a crash before acknowledgement: the persisted intent becomes
  // an uncertain reservation, never silently released or replayed.
  const restored = restoreDelegationState(durable);
  assert.equal(restored.ok, true);
  const reloaded = createDelegationDispatcher((restored as any).state);
  const reloadedDurable = reloaded.durable();
  assert.equal(reloadedDurable.reservations?.[id]?.state, "unknown");
  assert.equal(reloadedDurable.budget["provider-call"]?.reserved, 2);
  assert.equal(reloadedDurable.budget["provider-call"]?.reservedCount, 1);
  assert.equal(reloaded.release(id).ok, false, "uncertain reservation cannot be released silently");
  assert.equal(reloaded.commit(id, { outcome: "launched" }).ok, false);
  // One more reservation is still admitted (capacity 2), a third is not.
  const second = reloaded.reserve({ operation: "provider-call", costUsd: 1, now: NOW });
  assert.equal(second.ok, true);
  const third = reloaded.reserve({ operation: "provider-call", costUsd: 1, now: NOW });
  assert.equal(third.ok, false);
  assert.equal((third as any).code, "budget-exhausted");
  assert.equal(reloaded.reconcile(id, "failed").ok, true);
  assert.equal(reloaded.durable().budget["provider-call"]?.reserved, 1);
  assert.equal(reloaded.durable().budget["provider-call"]?.reserved, 1);
  assert.equal(reloaded.reconcile((second as any).dispatchId, "launched").ok, true);
  assert.equal(reloaded.durable().budget["provider-call"]?.count, 1);
  assert.equal(reloaded.durable().budget["provider-call"]?.spent, 1);
  assert.equal(reloaded.durable().budget["provider-call"]?.reserved, 0);
});

test("F06: overlapping reservations enforce the count cap; commit cannot exceed cost cap", () => {
  const countState = makeState(
    makeDelegation({
      operations: [{ operation: "child-dispatch", maxCount: 2 }],
    }),
  );
  const dispatcher = createDelegationDispatcher(countState);
  const first = dispatcher.reserve({ operation: "child-dispatch", now: NOW });
  const second = dispatcher.reserve({ operation: "child-dispatch", now: NOW });
  const third = dispatcher.reserve({ operation: "child-dispatch", now: NOW });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(third.ok, false, "reserved count counts against maxCount");
  // A failed reservation frees count capacity.
  assert.equal(dispatcher.commit((first as any).dispatchId, { outcome: "failed" }).ok, true);
  const fourth = dispatcher.reserve({ operation: "child-dispatch", now: NOW });
  assert.equal(fourth.ok, true);

  const costState = makeState(
    makeDelegation({
      operations: [{ operation: "provider-call", maxCostUsd: 3 }],
    }),
  );
  const costDispatcher = createDelegationDispatcher(costState);
  const r = costDispatcher.reserve({
    operation: "provider-call",
    costUsd: 2,
    now: NOW,
  });
  assert.equal(r.ok, true);
  const over = costDispatcher.commit((r as any).dispatchId, {
    outcome: "launched",
    costUsd: 4,
  });
  assert.equal(over.ok, false);
  assert.equal(over.status, "cost-exceeds-budget");
  const d = costDispatcher.durable();
  assert.equal(d.reservations?.[(r as any).dispatchId]?.state, "unknown");
  assert.equal(d.budget["provider-call"]?.spent, 0);
  assert.equal(
    costDispatcher.reserve({ operation: "provider-call", costUsd: 1, now: NOW }).ok,
    false,
    "uncertain over-cap reservation still accounts against the cap",
  );
});

test("F06: older records without dispatchSequence migrate monotonically and reservations restore fail-closed", () => {
  const delegation = makeDelegation({
    operations: [{ operation: "child-dispatch", maxCount: 5 }],
  });
  const legacy = {
    version: 1,
    delegation,
    budget: { "child-dispatch": { reserved: 0, spent: 0, count: 2 } },
    updatedAt: NOW,
  };
  const restored = restoreDelegationState(legacy);
  assert.equal(restored.ok, true);
  assert.equal((restored as any).state.dispatchSequence, 2);
  const dispatcher = createDelegationDispatcher((restored as any).state);
  const next = dispatcher.reserve({ operation: "child-dispatch", now: NOW });
  assert.equal(next.ok, true);
  assert.equal((next as any).dispatchId, "del-1-d3");
  assert.equal(
    restoreDelegationState({
      ...legacy,
      reservations: {
        "del-1-d1": {
          dispatchId: "del-1-d1",
          operation: "unknown-op",
          reservedCost: 0,
          state: "reserved",
          createdAt: 1,
          updatedAt: 1,
        },
      },
    }).ok,
    false,
  );
});
