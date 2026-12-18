import test from "node:test";
import assert from "node:assert/strict";
import { APP_PILOT_CONTRACT_VERSION } from "../contracts.ts";
import { AppPilotStandaloneTaskService, type AppPilotStandaloneHostFacts } from "../standalone-task.ts";
import { AppPilotSupportTrace, SupportDiagnosticsStore } from "../support-trace.ts";
import { parseAppPilotCommand } from "../connected-session.ts";

const IDENTITY = { rootId: "root", taskId: "task", attemptId: "attempt", sessionId: "session", environmentId: "env" };
const TARGET = { target: { appId: "fixture", targetId: "fixture-main", executable: "C:/Apps/fixture.exe", processId: 1234, processStartTime: "638000000000000000" }, executableDigest: "a".repeat(64) };
const DESTINATION = { provider: "provider-a", model: "vision-a", origin: null };
function planInput() {
  return {
    contractVersion: APP_PILOT_CONTRACT_VERSION, planId: "plan-1", revision: 1,
    target: { appId: "fixture", targetId: "fixture-main", executableDigest: "a".repeat(64), intent: "Verify the fixture." },
    destination: { provider: "provider-a", model: "vision-a", origin: null },
    steps: [{ stepId: "step-1", targetIntent: "Capture the fixture.", expectedPostconditions: ["capture delivered"], actionCeiling: ["capture", "observe"], effectCeiling: ["capture"], timeCeilingMs: 30_000 }],
    timeCeilingMs: 60_000,
  };
}
function setup(confirm: (prompt: any) => Promise<boolean> = async () => true) {
  const host: AppPilotStandaloneHostFacts = { identity: IDENTITY as never, branchId: "branch-1", generation: "gen-1", config: { contractVersion: APP_PILOT_CONTRACT_VERSION, enabled: true, maxActionsPerSession: 100, evidenceRetentionDays: 7, evidenceMaxMiB: 100 }, role: "standalone", destination: DESTINATION, target: () => TARGET };
  return new AppPilotStandaloneTaskService(host, confirm, () => 10_000);
}

test("approval and one-use confirmations are revalidated after every await and stale handles are discarded", async () => {
  let release!: (value: boolean) => void;
  const service = setup(async () => await new Promise<boolean>((resolve) => { release = resolve; }));
  assert.equal(service.propose(planInput()).ok, true);
  const pending = service.approve({ kind: "scope" });
  await new Promise((resolve) => setImmediate(resolve));
  service.stop("host stopped during prompt");
  release(true);
  const result = await pending;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "APPROVAL_STALE");
  assert.equal(service.report().plan?.status, "awaiting-approval");
  assert.equal(service.report().approvals.includes("scope"), false);

  let releaseEffect!: (value: boolean) => void;
  const effectService = setup(async (prompt) => {
    if (prompt.kind === "input" || prompt.kind === "disclosure") return await new Promise<boolean>((resolve) => { releaseEffect = resolve; });
    return true;
  });
  assert.equal(effectService.propose(planInput()).ok, true);
  assert.equal((await effectService.approve({ kind: "scope" })).ok, true);
  assert.equal((await effectService.approve({ kind: "plan" })).ok, true);
  assert.equal(effectService.startStep("step-1").ok, true);
  const pendingEffect = effectService.proposeEffect({ effect: "capture", operation: "capture", stepId: "step-1", exactAction: "capture:provider-a/vision-a" });
  for (let i = 0; i < 50 && !releaseEffect; i++) await new Promise((resolve) => setTimeout(resolve, 1));
  effectService.stop("stop during one-use prompt");
  releaseEffect(true);
  const stale = await pendingEffect;
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "APPROVAL_STALE");
});

test("bounded run record carries predicates, ids, budgets, receipts, final state, expiry and cleanup and survives stop", async () => {
  const service = setup();
  assert.equal(service.propose(planInput()).ok, true);
  assert.equal((await service.approve({ kind: "scope" })).ok, true);
  assert.equal((await service.approve({ kind: "plan" })).ok, true);
  assert.equal(service.startStep("step-1").ok, true);
  const proposed = await service.proposeEffect({ effect: "capture", operation: "capture", stepId: "step-1", exactAction: "capture:provider-a/vision-a" });
  assert.equal(proposed.ok, true);
  const gate = service.gateEffect({ effect: "capture", operation: "capture", stepId: "step-1", exactAction: "capture:provider-a/vision-a" });
  assert.equal(gate.ok, true);
  if (gate.ok) { service.noteOutcome(gate.value.receipt!.receiptId, "delivered", "CAPTURE_DELIVERED"); service.notePostcondition(gate.value.receipt!.receiptId, "step-1", "delivered"); }
  assert.equal(service.completeStep("step-1").ok, true);
  const report = service.report();
  assert.equal(report.plan?.status, "completed");
  assert.equal(report.runRecord.finalState.goalVerified, false, "a delivered capture never verifies the goal from step count/status alone");
  assert.equal(report.runRecord.finalState.goalOutcome, "partial");
  assert.equal(report.runRecord.requestId.startsWith("req-"), true);
  assert.equal(report.runRecord.attemptId, "attempt");
  assert.equal(report.runRecord.targetAlias, "fixture");
  assert.equal(report.runRecord.route.provider, "provider-a");
  assert.deepEqual(report.runRecord.expectedPredicates, ["capture delivered"]);
  assert.equal(report.runRecord.actionReceipts.length, 2);
  assert.equal(report.runRecord.evidenceExpiry.observedAt, 10_000);
  assert.equal(report.runRecord.cleanup.state, "pending");
  service.stop("emergency");
  const stopped = service.report();
  assert.equal(stopped.status, "stopped");
  assert.equal(stopped.runRecord.stopped, true);
  assert.equal(stopped.runRecord.actionReceipts.length, 2, "sanitized final evidence survives stop");
  assert.equal(JSON.stringify(stopped).includes("C:/Apps/fixture.exe"), false, "run record reports target alias, not a path");
});

test("human-only diagnostics export is bounded/redacted, keeps first cause and parses /app-pilot diagnostics last", () => {
  assert.deepEqual(parseAppPilotCommand("diagnostics last"), { kind: "diagnostics", which: "last" });
  const trace = new AppPilotSupportTrace({ enabled: true, runId: "run-1", attemptId: "attempt-1", buildId: "build-1", expectedBuildId: "build-1", role: "standalone" });
  const canaryPath = "C:/secret/customer-document.txt";
  const alias = trace.handleAlias("handle", canaryPath);
  assert.ok(alias);
  trace.record({ category: "guardian", kind: "GUARDIAN_LOST", stage: "GUARDIAN", code: "GUARDIAN_LOST", failed: true, workerExit: "lost" });
  trace.record({ category: "authority", kind: "RUNTIME_INVALIDATED", stage: "LIFECYCLE", invalidationCause: "GUARDIAN_LOST", reservation: "lost" });
  trace.record({ category: "lifecycle", kind: "TOOL_ENTRY", stage: "PROPOSE", action: "propose" });
  const store = new SupportDiagnosticsStore(2);
  const report = trace.report();
  store.append(report); store.append(trace.report());
  assert.equal(store.size(), 2);
  const exported = JSON.stringify(store.exportLast());
  assert.equal(exported.includes(canaryPath), false, "raw path/handle alias source never appears");
  assert.equal(exported.includes("customer-document"), false);
  assert.match(exported, /GUARDIAN_LOST/u);
  assert.match(exported, /localOnly/u);
  const first = report.firstFailure;
  assert.deepEqual([first?.category, first?.code], ["guardian", "GUARDIAN_LOST"]);
  assert.equal(report.earliestInvalidationCause, "GUARDIAN_LOST");
});
