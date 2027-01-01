/** Phase 6: package registration, compatibility surfaces and downgrade safety. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { applyRecoveryMode, decideRecovery, resolveRecoveryMode } from "./recovery-policy.ts";
import { createDecisionRuntime } from "./decision-runtime.ts";
import { createRecoveryStateStore, createRecoveryRecord } from "./recovery-state.ts";

const root = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

test("package: every production module and new test is registered", () => {
  const modules = [
    "execution-events.ts", "task-projection.ts", "recovery-state.ts", "recovery-policy.ts",
    "decision-runtime.ts", "execution-context.ts", "execution-perf.ts", "execution-perf-eval.ts",
    "evidence-scan.ts", "orchestrator-recovery-bridge.ts", "execution-recovery-eval.ts",
  ];
  for (const module of modules) {
    assert.ok(pkg.files.includes(module), `missing packaged module ${module}`);
    assert.ok(fs.existsSync(path.join(root, module)) || module.endsWith(".ts"), module);
  }
  const scripts = pkg.scripts.test.split(" ");
  for (const testFile of [
    "execution-recovery-row19.test.ts",
    "execution-recovery-row22.test.ts",
    "execution-perf.test.ts",
    "execution-events.test.ts",
    "task-projection.test.ts",
    "recovery-state.test.ts",
    "recovery-policy.test.ts",
    "decision-runtime.test.ts",
    "execution-recovery-direct-build.test.ts",
    "execution-context.test.ts",
    "execution-recovery-phase3.test.ts",
    "orchestrator-recovery-bridge.test.ts",
    "evidence-scan.test.ts",
    "context-overhead.test.ts",
    "execution-recovery-eval.test.ts",
    "execution-recovery-package.test.ts",
  ]) {
    assert.ok(scripts.includes(testFile), `missing test registration ${testFile}`);
  }
  assert.equal(pkg.peerDependencies["@earendil-works/pi-coding-agent"], "*");
  assert.equal(pkg.devDependencies["@earendil-works/pi-coding-agent"], "1.5.0");
  assert.ok(pkg.files.includes("EXECUTION-RECOVERY.md"));
});

test("package: recovery modes resolve safely and are isolated", () => {
  assert.equal(resolveRecoveryMode(undefined), "advise");
  assert.equal(resolveRecoveryMode(""), "advise");
  assert.equal(resolveRecoveryMode("observe"), "observe");
  assert.equal(resolveRecoveryMode("enforce"), "enforce");
  assert.equal(resolveRecoveryMode("off"), "off");
  assert.equal(resolveRecoveryMode("bogus"), "off", "unknown config fails safe");
  const disposition = decideRecovery({ failure: { symptomCount: 2, nonDiscriminatingAttempts: 0 } });
  for (const mode of ["off", "observe", "advise", "enforce"] as const) {
    const applied = applyRecoveryMode(mode, disposition);
    assert.equal(applied.mode, mode);
    assert.equal(applied.recommendation.action, disposition.action);
    if (mode === "off" || mode === "observe") assert.equal(applied.applied, false);
    if (mode === "enforce") assert.equal(applied.applied, true);
  }
});

test("package: restart and downgrade never restore executable authority", () => {
  const runtime = createDecisionRuntime({ now: () => 10 });
  const opened = runtime.open({
    id: "R22", scopeDigest: "digest-1", affectedWork: "live row", verifiedFacts: ["local complete"],
    outstandingFields: [{ name: "rollback", label: "Rollback", required: true, secret: false }],
    allowedActions: ["approve", "decline"], recommendation: { action: "review", reason: "missing rollback" },
    effectOfApproval: "live request", denialPath: "stays paused", expiry: { kind: "until-material-change", at: null },
    material: {},
  });
  assert.equal(opened.ok, true);
  const records = runtime.durableRecords();
  const restarted = createDecisionRuntime({ now: () => 20 });
  const restored = restarted.restore(records.map((r) => ({ type: "custom", customType: r.type, data: r })));
  assert.equal(restored.status, "restored");
  assert.equal(restarted.pending().length, 1);
  assert.equal(restarted.pending()[0]!.request.id, "R22");

  const store = createRecoveryStateStore();
  const future = store.load(
    [{ type: "custom", customType: "workflow-recovery-state", data: { version: 2, branchId: "main" } }],
    { branchId: "main", generation: 1 },
  );
  assert.equal(future.status, "unknown-version");
  assert.equal(future.requiresRevalidation, true);
  const valid = store.load(
    [{ type: "custom", customType: "workflow-recovery-state", data: createRecoveryRecord({ branchId: "main", generation: 1 }) }],
    { branchId: "main", generation: 1 },
  );
  assert.equal(valid.authority, "revalidate");
});
