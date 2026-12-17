/** Recovery state: bounded, versioned, branch-local, never executable. */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  boundRecoveryRecord,
  createRecoveryRecord,
  createRecoveryStateStore,
  RECOVERY_STATE_ENTRY_TYPE,
  RECOVERY_STATE_VERSION,
  type RecoveryStateRecord,
} from "./recovery-state.ts";

function record(branchId = "main", generation = 2, extra: Partial<RecoveryStateRecord> = {}): RecoveryStateRecord {
  return {
    ...createRecoveryRecord({ branchId, generation, lineage: branchId === "child" ? ["main", "child"] : [branchId] }),
    incidents: [
      {
        id: "inc-1",
        symptomKey: "approval_timeout",
        failureClass: "timeout",
        assertion: "approval presentation",
        stage: "approval",
        expectedOutcome: "dialog appears",
        observations: [{ inputRevision: "rev-1", at: 10, maskedExit: true, exitCode: 1 }],
        nonDiscriminatingAttempts: 1,
        status: "open",
      },
    ],
    ...extra,
  };
}

test("recovery state: save and reload restores bounded history without authority", () => {
  const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
  const store = createRecoveryStateStore({
    appendEntry: (type, data) => {
      entries.push({ type: "custom", customType: type, data });
    },
    now: () => 42,
  });
  const saved = store.save(record());
  assert.equal(saved.ok, true);
  assert.equal(entries[0]!.customType, RECOVERY_STATE_ENTRY_TYPE);
  const loaded = store.load(entries, { branchId: "main", generation: 2 });
  assert.equal(loaded.status, "restored");
  assert.equal(loaded.authority, "revalidate");
  assert.equal(loaded.requiresRevalidation, true);
  assert.equal(loaded.record?.incidents.length, 1);
  assert.equal(loaded.record?.updatedAt, 42);
  assert.equal("authority" in (loaded.record as object), false);
});

test("recovery state: append failure marks state unsaved and blocks privileged action", () => {
  const store = createRecoveryStateStore({
    appendEntry: () => {
      throw new Error("disk full");
    },
  });
  const saved = store.save(record());
  assert.equal(saved.ok, false);
  assert.equal(saved.unsaved, true);
  assert.match(saved.reason ?? "", /recovery state not saved/);
  assert.equal(store.unsaved(), true);
  assert.equal(store.canPrivilegedAction(), false);
  const loaded = store.load([], { branchId: "main", generation: 2 });
  assert.equal(loaded.status, "unsaved");
  assert.equal(loaded.requiresRevalidation, true);
});

test("recovery state: compaction and reload use the latest bounded record", () => {
  const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
  const store = createRecoveryStateStore({
    appendEntry: (type, data) => {
      entries.push({ type: "custom", customType: type, data });
    },
  });
  store.save(record("main", 2));
  const updated = record("main", 3);
  updated.incidents.push({
    ...updated.incidents[0]!,
    id: "inc-2",
    symptomKey: "second",
  });
  store.save(updated);
  // Compaction keeps only the newest entry.
  const compacted = [entries[1]!];
  const loaded = store.load(compacted, { branchId: "main", generation: 3 });
  assert.equal(loaded.status, "restored");
  assert.equal(loaded.record?.generation, 3);
  assert.equal(loaded.record?.incidents.length, 2);
});

test("recovery state: rewind to ancestor restores; sibling branch does not", () => {
  const entries = [
    { type: "custom", customType: RECOVERY_STATE_ENTRY_TYPE, data: record("main", 2) },
    { type: "custom", customType: RECOVERY_STATE_ENTRY_TYPE, data: record("sibling", 2) },
    { type: "custom", customType: RECOVERY_STATE_ENTRY_TYPE, data: record("child", 2) },
  ];
  const store = createRecoveryStateStore();
  // Rewound to main: main's own entry is visible; sibling/child are not.
  const rewind = store.load(entries, { branchId: "main", generation: 3 });
  assert.equal(rewind.status, "restored");
  assert.equal(rewind.record?.branchId, "main");
  // Sibling branch has no lineage link to main.
  const sibling = store.load(entries, { branchId: "other", generation: 3, lineage: ["other"] });
  assert.equal(sibling.status, "branch-mismatch");
  // Child branch can see its ancestor main, but not the sibling.
  const child = store.load(
    [{ type: "custom", customType: RECOVERY_STATE_ENTRY_TYPE, data: record("main", 2) }],
    { branchId: "child", generation: 3, lineage: ["main", "child"] },
  );
  assert.equal(child.status, "restored");
  assert.equal(child.record?.branchId, "main");
});

test("recovery state: unknown versions and newer generations require revalidation", () => {
  const store = createRecoveryStateStore();
  const unknown = store.load(
    [{ type: "custom", customType: RECOVERY_STATE_ENTRY_TYPE, data: { version: 99, branchId: "main" } }],
    { branchId: "main", generation: 2 },
  );
  assert.equal(unknown.status, "unknown-version");
  assert.equal(unknown.requiresRevalidation, true);
  const future = store.load(
    [{ type: "custom", customType: RECOVERY_STATE_ENTRY_TYPE, data: record("main", 9) }],
    { branchId: "main", generation: 2 },
  );
  assert.equal(future.status, "stale-generation");
  assert.equal(future.requiresRevalidation, true);
});

test("recovery state: storage is bounded and secrets/raw output are redacted", () => {
  const input: RecoveryStateRecord = {
    version: RECOVERY_STATE_VERSION,
    generation: 1,
    branchId: "main",
    lineage: Array.from({ length: 120 }, (_, i) => `branch-${i}`),
    incidents: Array.from({ length: 30 }, (_, i) => ({
      id: `inc-${i}`,
      symptomKey: `symptom ${i}`,
      failureClass: "timeout",
      assertion: "api_key=sk-abcdefghijklmnopqrstuvwxyz",
      stage: "approval Bearer abcdefghijklmnop",
      expectedOutcome: "ok",
      observations: Array.from({ length: 9 }, (_, j) => ({
        inputRevision: `rev-${j}`,
        at: j,
        maskedExit: false,
        exitCode: 1,
      })),
      nonDiscriminatingAttempts: 0,
      status: "open" as const,
    })),
    pendingDecision: {
      id: "R22",
      scopeDigest: "digest",
      status: "pending",
      summary: "password=hunter2 -----BEGIN PRIVATE KEY-----abc",
      missingFields: ["rollback", "operator"],
      createdAt: 1,
      expiresAt: 2,
      requiresFreshAuthorization: true,
    },
    updatedAt: 5,
  };
  const bounded = boundRecoveryRecord(input);
  assert.equal(bounded.incidents.length, 16);
  assert.ok(bounded.incidents.every((incident) => incident.observations.length === 4));
  assert.ok(bounded.lineage.length <= 64);
  const serialized = JSON.stringify(bounded);
  assert.equal(serialized.includes("sk-abcdefghijklmnopqrstuvwxyz"), false);
  assert.equal(serialized.includes("Bearer abcdefghijklmnop"), false);
  assert.equal(serialized.includes("hunter2"), false);
  assert.equal(serialized.includes("PRIVATE KEY"), false);
  assert.equal(bounded.pendingDecision?.requiresFreshAuthorization, true);
});
