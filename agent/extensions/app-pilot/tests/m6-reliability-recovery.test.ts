/**
 * M6 native reliability, bounded loop/recovery semantics, mapped failure scenarios,
 * performance bounds and simulated-evidence boundaries.
 *
 * Everything here is offline/synthetic: injectable ports, clocks, file locks and
 * source-contract checks only. No live desktop, helper spawn, real input, capture,
 * provider request or live fixture is executed.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_PILOT_CONTRACT_VERSION } from "../contracts.ts";
import { APP_PILOT_UNCERTAIN_COOLDOWN_MS, AppPilotStandaloneTaskService, type AppPilotStandaloneHostFacts } from "../standalone-task.ts";
import {
  TargetReservation,
  acknowledgementsMatch,
  createFileCrossProcessOwnerPort,
  type ReservationDriver,
  type ReservationGrant,
  type ReservationTarget,
} from "../target-reservation.ts";
import { decideInput, type InputProbe } from "../input.ts";
import { checkObservationBinding, projectUiObservation, type AppPilotUiObservation } from "../observation.ts";
import { resolveActiveVision } from "../connected-vision.ts";
import { AppPilotTaskLifecycle } from "../task-lifecycle.ts";
import { capabilityRowsFor, claimExistingWindowSupport, refuseKeyboardSemantics } from "../local-notepad-proof.ts";
import { createRuntimeLocalRouteSupport } from "../route-qualification.ts";

const TICKS = "639323863735457172";
const DIGEST = "a".repeat(64);
const TARGET_BINDING = Object.freeze({
  target: Object.freeze({ appId: "erp", targetId: "erp-main", executable: "C:/Apps/erp.exe", processId: 1234, processStartTime: "638000000000000000" }),
  executableDigest: DIGEST,
});
const DESTINATION = Object.freeze({ provider: "provider-a", model: "vision-a", origin: null });
const IDENTITY = Object.freeze({ rootId: "root-m6", taskId: "task-m6", attemptId: "attempt-m6", sessionId: "session-m6", environmentId: "env-m6" });
const TARGET_REF = `notepad:4242:${TICKS}:77`;

function setupService(options: Readonly<{ maxActions?: number; now?: number }> = {}) {
  let now = options.now ?? 1_000;
  const prompts: any[] = [];
  const host: AppPilotStandaloneHostFacts = {
    identity: IDENTITY as never, branchId: "branch-m6", generation: "gen-m6",
    config: { contractVersion: APP_PILOT_CONTRACT_VERSION, enabled: true, maxActionsPerSession: options.maxActions ?? 100, evidenceRetentionDays: 7, evidenceMaxMiB: 100 },
    role: "standalone", destination: DESTINATION, target: () => TARGET_BINDING,
  };
  const service = new AppPilotStandaloneTaskService(host, async (prompt) => { prompts.push(prompt); return true; }, () => now);
  return { service, prompts, advance(ms: number) { now += ms; } };
}

function simplePlan(overrides: Record<string, unknown> = {}) {
  return {
    contractVersion: APP_PILOT_CONTRACT_VERSION, planId: "plan-m6", revision: 1,
    target: { appId: "erp", targetId: "erp-main", executableDigest: DIGEST, intent: "Bounded observe/effect loop" },
    destination: { provider: "provider-a", model: "vision-a", origin: null },
    steps: [{ stepId: "step-1", targetIntent: "Observe the target.", expectedPostconditions: ["Capture delivered"], actionCeiling: ["observe"], effectCeiling: ["capture"], timeCeilingMs: 30_000 }],
    timeCeilingMs: 30_000,
    ...overrides,
  };
}

async function startSimple(fixture: ReturnType<typeof setupService>, plan = simplePlan()) {
  assert.equal(fixture.service.propose(plan).ok, true);
  assert.equal((await fixture.service.approve({ kind: "scope" })).ok, true);
  assert.equal((await fixture.service.approve({ kind: "plan" })).ok, true);
  assert.equal(fixture.service.startStep("step-1").ok, true);
}

function probe(overrides: Partial<InputProbe> = {}): InputProbe {
  return {
    authorized: true, security: "safe", targetId: "notepad:4242:77", observedTargetId: "notepad:4242:77",
    frameId: "frame-1", observedFrameId: "frame-1", capturedAt: 1_000, now: 1_100,
    bounds: { x: 0, y: 0, width: 100, height: 80 }, observedBounds: { x: 0, y: 0, width: 100, height: 80 },
    dpiX: 96, dpiY: 96, observedDpiX: 96, observedDpiY: 96,
    foreground: true, modal: "none", visible: true, minimized: false,
    ...overrides,
  };
}

function uiObservation(overrides: Partial<AppPilotUiObservation> = {}): AppPilotUiObservation {
  return {
    version: 1,
    window: { bounds: { x: 0, y: 0, width: 100, height: 80 }, dpiX: 96, dpiY: 96, visible: true, minimized: false, foreground: true, cloaked: false },
    nodes: [{ depth: 0, controlType: "ControlType.Window", bounds: { x: 0, y: 0, width: 100, height: 80 }, password: false, offscreen: false }],
    coordinateSpace: "physical-desktop", truncated: false, blockedReason: null, coverage: "non-text-uia",
    ...overrides,
  };
}

function reservationDriver() {
  const owners = new Map<string, string>();
  const events: string[] = [];
  const state = { releaseCalls: 0, releaseDeferred: undefined as (() => void) | undefined, releaseGate: undefined as Promise<void> | undefined };
  const driver: ReservationDriver = {
    exclusionMethod: "provider-preserving-shield",
    crossProcess: {
      async acquire(key, _owner, descriptorId) { if (owners.has(key)) return { ok: false as const, code: "RESERVATION_BUSY" }; owners.set(key, descriptorId); events.push("owner-acquire"); return { ok: true as const }; },
      async renew(key) { return owners.has(key); },
      async release(key) { owners.delete(key); events.push("owner-release"); return { ok: true as const, verified: true as const }; },
      async inspect(key) { const descriptorId = owners.get(key); return descriptorId ? { owned: true, descriptorId } : { owned: false }; },
    },
    emergencyControlAvailable: () => true,
    async persistIntent(descriptor) { owners.set("intent", descriptor.descriptorId); events.push("persist-intent"); return true; },
    async reserve(input) {
      events.push("reserve");
      return { ok: true as const, ack: {
        leaseId: input.leaseId, generation: input.descriptor.generation, taskId: input.descriptor.taskId, attemptId: input.descriptor.attemptId,
        routeRef: input.descriptor.routeRef, routeMode: input.descriptor.routeMode, targetIdentity: input.descriptor.targetRef,
        environmentId: input.descriptor.environmentId, coveredSurfaces: input.surfaces, previousState: "enabled", ownedChanges: [], expiresAtMonoMs: input.deadlineMonoMs,
      } };
    },
    async fence() { events.push("fence"); },
    async quiesce() { events.push("quiesce"); return { ok: true as const }; },
    async release() {
      state.releaseCalls += 1; events.push("release");
      if (state.releaseGate) await state.releaseGate;
      return { ok: true as const, targetUsable: true, heldInput: false as const, verified: true as const };
    },
    async recover() { events.push("recover"); return { recovered: true as const }; },
  };
  return { driver, events, owners, state };
}

const RESERVATION_GRANT: ReservationGrant = Object.freeze({
  taskId: "task-m6", attemptId: "attempt-m6", generation: "gen-m6", routeRef: "route_ref_m6", method: "local-uia",
  routeMode: "background-uia", evidenceRevision: "rev-m6", environmentId: "env-m6", targetRef: TARGET_REF, documentRef: "d".repeat(64), controlRef: "e".repeat(64),
});
const RESERVATION_TARGET: ReservationTarget = Object.freeze({
  targetRef: TARGET_REF, environmentId: "env-m6", appId: "notepad", processId: 4242, processStartTime: TICKS,
  windowHandle: "77", documentRef: "d".repeat(64), controlRef: "e".repeat(64), surfaces: ["window", "semantic-tree"],
});

test("M6 bounded loop enforces action budget, step no-progress, plan time ceiling, uncertain no-replay and sanitized terminal record", async () => {
  // Action/effect budget: exactly maxActionsPerSession authorizations, then a clean bounded refusal.
  {
    const fixture = setupService({ maxActions: 2 });
    await startSimple(fixture);
    const first = fixture.service.gateEffect({ effect: "capture", operation: "observe", stepId: "step-1" });
    const second = fixture.service.gateEffect({ effect: "capture", operation: "observe", stepId: "step-1" });
    const third = fixture.service.gateEffect({ effect: "capture", operation: "observe", stepId: "step-1" });
    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(third.ok, false);
    if (!third.ok) assert.equal(third.code, "SESSION_ACTION_CAP");
    assert.equal(fixture.service.report().receipts.length, 2, "a capped effect creates no extra receipt");
  }

  // Step no-progress ceiling: elapsed active step time transitions once to failed and refuses replay.
  {
    const fixture = setupService();
    await startSimple(fixture, simplePlan({ timeCeilingMs: 60_000 }));
    fixture.advance(30_001);
    const refused = fixture.service.gateEffect({ effect: "capture", operation: "observe", stepId: "step-1" });
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.code, "PLAN_NO_PROGRESS");
    fixture.service.noteOutcome(null, "refused", "PLAN_NO_PROGRESS");
    const report = fixture.service.report();
    assert.equal(report.plan?.status, "failed");
    assert.equal(report.runRecord.finalState.goalOutcome, "failed");
    assert.equal(report.runRecord.cleanup.state, "clean");
    const before = report.receipts.length;
    const replay = fixture.service.gateEffect({ effect: "capture", operation: "observe", stepId: "step-1" });
    assert.equal(replay.ok, false);
    if (!replay.ok) assert.equal(replay.code, "PLAN_NOT_RUNNING");
    assert.equal(fixture.service.report().receipts.length, before, "failed loop never auto-retries or adds receipts");
    fixture.service.stop("operator stop after loop failure");
    const stopped = fixture.service.report();
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.runRecord.stopped, true);
    assert.equal(stopped.runRecord.actionReceipts.length, before, "sanitized run record survives failure and stop");
    assert.equal(JSON.stringify(stopped).includes("C:/Apps/erp.exe"), false, "run record excludes executable paths");
  }

  // Plan time ceiling across two steps: progress resets step window but not total plan ceiling.
  {
    const twoStepPlan = simplePlan({
      timeCeilingMs: 20_000,
      steps: [
        { stepId: "step-1", targetIntent: "Observe one.", expectedPostconditions: ["One delivered"], actionCeiling: ["observe"], effectCeiling: ["capture"], timeCeilingMs: 10_000 },
        { stepId: "step-2", targetIntent: "Observe two.", expectedPostconditions: ["Two delivered"], actionCeiling: ["observe"], effectCeiling: ["capture"], timeCeilingMs: 10_000 },
      ],
    });
    const fixture = setupService();
    await startSimple(fixture, twoStepPlan);
    const gated = fixture.service.gateEffect({ effect: "capture", operation: "observe", stepId: "step-1" });
    assert.equal(gated.ok, true);
    if (gated.ok) {
      const receipt = gated.value.receipt!;
      fixture.service.noteOutcome(receipt.receiptId, "delivered", "CAPTURE_DELIVERED");
      fixture.service.notePostcondition(receipt.receiptId, "step-1", "delivered");
    }
    assert.equal(fixture.service.completeStep("step-1").ok, true);
    fixture.advance(10_500);
    assert.equal(fixture.service.startStep("step-2").ok, true, "step two starts inside plan ceiling");
    fixture.advance(9_600);
    const expired = fixture.service.gateEffect({ effect: "capture", operation: "observe", stepId: "step-2" });
    assert.equal(expired.ok, false);
    if (!expired.ok) assert.equal(expired.code, "PLAN_TIME_CEILING_EXCEEDED");
    assert.equal(fixture.service.report().plan?.status, "failed");
  }

  // Uncertain delivery: never replayed, blocked plan, cooldown and uncertain cleanup preserved through stop.
  {
    const fixture = setupService();
    await startSimple(fixture);
    const gated = fixture.service.gateEffect({ effect: "capture", operation: "observe", stepId: "step-1" });
    assert.equal(gated.ok, true);
    if (gated.ok) fixture.service.noteOutcome(gated.value.receipt!.receiptId, "uncertain", "NATIVE_INPUT_UNCERTAIN");
    const uncertain = fixture.service.report();
    assert.equal(uncertain.plan?.status, "blocked");
    assert.equal(uncertain.runRecord.cleanup.state, "uncertain");
    assert.equal(fixture.service.diagnostics().cooldown.active, true);
    const before = fixture.service.report().receipts.length;
    const replay = fixture.service.gateEffect({ effect: "capture", operation: "observe", stepId: "step-1" });
    assert.equal(replay.ok, false, "blocked uncertain plan refuses replay");
    assert.equal(fixture.service.report().receipts.length, before, "no replay dispatch or receipt was created");
    fixture.service.stop("emergency stop after uncertain delivery");
    const stopped = fixture.service.report();
    assert.equal(stopped.runRecord.cleanup.state, "uncertain", "stop never downgrades cleanup uncertainty");
    assert.equal(stopped.runRecord.actionReceipts.length, before, "receipt record survives uncertain stop");
    fixture.advance(APP_PILOT_UNCERTAIN_COOLDOWN_MS);
    assert.equal(fixture.service.diagnostics().cooldown.active, false, "cooldown is bounded");
  }
});

test("M6 mapped failure scenarios: app exit, target replacement, modal, DPI/monitor change, model switch and stale reinspection", async () => {
  // App exit / hidden window and target replacement refuse before any stale action.
  assert.equal(decideInput(probe({ visible: false }), { action: "click", point: { x: 10, y: 10 } }).code, "TARGET_NOT_INTERACTIVE");
  assert.equal(decideInput(probe({ minimized: true }), { action: "click", point: { x: 10, y: 10 } }).code, "TARGET_NOT_INTERACTIVE");
  assert.equal(decideInput(probe({ observedTargetId: "notepad:4243:77" }), { action: "click", point: { x: 10, y: 10 } }).code, "STALE_OR_REUSED_WINDOW_HANDLE");
  assert.equal(decideInput(probe({ observedTargetId: "notepad:4242:78" }), { action: "click", point: { x: 10, y: 10 } }).code, "STALE_OR_REUSED_WINDOW_HANDLE");
  // Modal appearing and unknown modal state.
  assert.equal(decideInput(probe({ modal: "unapproved" }), { action: "click", point: { x: 10, y: 10 } }).code, "UNAPPROVED_OR_UNKNOWN_MODAL");
  assert.equal(decideInput(probe({ modal: "unknown" }), { action: "click", point: { x: 10, y: 10 } }).code, "UNAPPROVED_OR_UNKNOWN_MODAL");
  // DPI/monitor geometry change and stale frame.
  assert.equal(decideInput(probe({ observedDpiX: 120 }), { action: "click", point: { x: 10, y: 10 } }).code, "INPUT_GEOMETRY_CHANGED");
  assert.equal(decideInput(probe({ observedBounds: { x: -1920, y: 0, width: 100, height: 80 } }), { action: "click", point: { x: 10, y: 10 } }).code, "INPUT_GEOMETRY_CHANGED");
  assert.equal(decideInput(probe({ capturedAt: 0, now: 6_000 }), { action: "click", point: { x: 10, y: 10 } }).code, "STALE_INPUT_FRAME");
  // Secure desktop / elevated process refusal.
  assert.equal(decideInput(probe({ security: "secure-desktop" }), { action: "type", text: "x" }).code, "SECURE_DESKTOP");
  assert.equal(decideInput(probe({ security: "elevated" }), { action: "type", text: "x" }).code, "ELEVATED_PROCESS_BLOCKED");

  const baseFresh = uiObservation();
  const bindingInput = {
    fresh: baseFresh, target: { controlType: "ControlType.Window", depth: 0, bounds: { x: 0, y: 0, width: 100, height: 80 }, password: false, offscreen: false, ancestry: [] },
    expectedIdentity: { appId: "notepad", processStartTime: TICKS }, freshIdentity: { appId: "notepad", processStartTime: TICKS },
    expectedWindow: { bounds: { x: 0, y: 0, width: 100, height: 80 }, dpiX: 96, dpiY: 96 }, observedAt: 1_000, now: 1_500, maxAgeMs: 5_000,
  };
  const bindingCode = (input: Parameters<typeof checkObservationBinding>[0]) => { const result = checkObservationBinding(input); return result.status === "matched" ? "MATCHED" : result.code; };
  assert.equal(bindingCode(bindingInput), "MATCHED");
  assert.equal(bindingCode({ ...bindingInput, freshIdentity: { appId: "notepad", processStartTime: "639323863735457999" } }), "TARGET_CHANGED");
  assert.equal(bindingCode({ ...bindingInput, fresh: uiObservation({ window: { ...baseFresh.window, dpiX: 120 } }) }), "WINDOW_GEOMETRY_CHANGED");
  assert.equal(bindingCode({ ...bindingInput, fresh: uiObservation({ window: { ...baseFresh.window, minimized: true } }) }), "WINDOW_MODE_CHANGED");
  assert.equal(bindingCode({ ...bindingInput, fresh: uiObservation({ window: { ...baseFresh.window, foreground: false } }) }), "WINDOW_OCCLUDED");
  assert.equal(bindingCode({ ...bindingInput, fresh: uiObservation({ truncated: true }) }), "OBSERVATION_INCOMPLETE");
  assert.equal(bindingCode({ ...bindingInput, fresh: uiObservation({ nodes: [...baseFresh.nodes, ...baseFresh.nodes] }) }), "NODE_AMBIGUOUS");
  assert.equal(projectUiObservation({ observation: { window: { bounds: { x: 0, y: 0, width: 100, height: 80 }, monitor: { dpiX: 0, dpiY: 96 }, visible: true, minimized: false, foreground: true, cloaked: false }, nodes: [] } }), undefined, "invalid DPI observation refused");

  // Model/provider switch follows the active image model and routes refuse a mismatched destination.
  const modelA = { provider: "provider-a", id: "vision-a", input: ["text", "image"], api: "openai-completions", baseUrl: "https://a.example.test/v1" };
  const modelB = { provider: "provider-b", id: "vision-b", input: ["text", "image"], api: "openai-completions", baseUrl: "https://b.example.test/v1" };
  const keys = new Map([["provider-a", "key-a"], ["provider-b", "key-b"]]);
  const activeA = await resolveActiveVision({ model: modelA, getApiKeyForProvider: async (provider) => keys.get(provider) });
  const activeB = await resolveActiveVision({ model: modelB, getApiKeyForProvider: async (provider) => keys.get(provider) });
  assert.equal(activeA.ok, true);
  assert.equal(activeB.ok, true);
  if (activeA.ok && activeB.ok) {
    assert.deepEqual(activeA.vision, { endpoint: "https://a.example.test/v1/chat/completions", provider: "provider-a", model: "vision-a" });
    assert.deepEqual(activeB.vision, { endpoint: "https://b.example.test/v1/chat/completions", provider: "provider-b", model: "vision-b" });
  }
  assert.equal((await resolveActiveVision({ model: { ...modelA, input: ["text"] }, getApiKeyForProvider: async () => "key" })).ok, false);

  const fixture = setupService();
  await startSimple(fixture);
  const mismatched = fixture.service.routeBoundary("provider-b", "vision-b");
  assert.equal(mismatched.ok, false);
  if (!mismatched.ok) assert.equal(mismatched.code, "DESTINATION_MISMATCH");
});

test("M6 second process, competing reservation owner, late successor callback and stop/cancel/timeout domain recovery", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-m6-owner-"));
  try {
    const port = createFileCrossProcessOwnerPort(root);
    const key = "b".repeat(64), ownerA = "a".repeat(64), ownerB = "c".repeat(64);
    assert.equal((await port.acquire(key, ownerA, "descriptor-a", 1_000)).ok, true);
    const busy = await port.acquire(key, ownerB, "descriptor-b", 1_000);
    assert.deepEqual(busy, { ok: false, code: "RESERVATION_BUSY" }, "second Pi process sharing agent dir receives bounded busy");
    assert.equal((await port.inspect(key)).descriptorId, "descriptor-a");
    const wrongRelease = await port.release(key, ownerB, 1_000, true);
    assert.equal(wrongRelease.ok, false);
    if (!wrongRelease.ok) assert.equal(wrongRelease.code, "RESERVATION_OWNER_MISMATCH");
    assert.equal((await port.release(key, ownerA, 1_000, true)).ok, true);
    assert.equal((await port.acquire(key, ownerB, "descriptor-b", 1_001)).ok, true, "successor acquires after verified release");
    // Stale dead-owner lock is reclaimed once without polling.
    const staleKey = "d".repeat(64);
    writeFileSync(path.join(root, `${staleKey}.lock`), JSON.stringify({ ownerDigest: "e".repeat(64), descriptorId: "dead", createdAt: 1, pid: 2_147_000_000 }));
    assert.equal((await port.acquire(staleKey, ownerA, "descriptor-c", 1_002)).ok, true, "dead-owner lock is reclaimed without waiting for quiet");
  } finally { rmSync(root, { recursive: true, force: true }); }

  // Competing reservation owner + late callback racing successor.
  const firstDriver = reservationDriver();
  const first = new TargetReservation({ driver: firstDriver.driver, now: () => 1_000, maxLifetimeMs: 5_000 });
  const acquired = await first.acquire(RESERVATION_GRANT, RESERVATION_TARGET);
  assert.equal(acquired.ok, true, acquired.ok ? "" : acquired.code);
  const second = new TargetReservation({ driver: firstDriver.driver, now: () => 1_000, maxLifetimeMs: 5_000 });
  const busy = await second.acquire(RESERVATION_GRANT, RESERVATION_TARGET);
  assert.equal(busy.ok, false);
  if (!busy.ok) assert.equal(busy.code, "RESERVATION_BUSY", "competing reservation owner receives bounded busy");
  assert.equal((await first.releaseAndVerify("release")).ok, true);
  const successor = new TargetReservation({ driver: firstDriver.driver, now: () => 1_000, maxLifetimeMs: 5_000 });
  assert.equal((await successor.acquire(RESERVATION_GRANT, RESERVATION_TARGET)).ok, true);
  first.fence("cancel");
  assert.equal((await first.releaseAndVerify("cancel")).ok, true, "old released instance is terminal and idempotent");
  assert.equal(successor.assertCurrent().ok, true, "late callback from lease A never releases/fences successor lease B");
  assert.equal(firstDriver.state.releaseCalls, 1, "late callback dispatched no second driver release");
  assert.equal((await successor.releaseAndVerify("release")).ok, true);

  // Stale acknowledgement rejection (generation/route/mode/lease mismatch).
  const expectedAck = { leaseId: "1".repeat(64), generation: "gen-m6", taskId: "t", attemptId: "a", routeRef: "route_ref_m6", routeMode: "background-uia" as const, targetIdentity: TARGET_REF, environmentId: "env-m6", nowMonoMs: 1000, deadlineMonoMs: 5000 };
  const ackBase = { leaseId: "1".repeat(64), generation: "gen-m6", taskId: "t", attemptId: "a", routeRef: "route_ref_m6", routeMode: "background-uia" as const, targetIdentity: TARGET_REF, environmentId: "env-m6", coveredSurfaces: ["window"], previousState: "enabled", ownedChanges: [], expiresAtMonoMs: 4000 };
  assert.equal(acknowledgementsMatch(ackBase, expectedAck), true);
  assert.equal(acknowledgementsMatch({ ...ackBase, generation: "gen-old" }, expectedAck), false);
  assert.equal(acknowledgementsMatch({ ...ackBase, routeMode: "foreground-takeover" }, expectedAck), false);
  assert.equal(acknowledgementsMatch({ ...ackBase, expiresAtMonoMs: 999 }, expectedAck), false);

  // Stop/cancel/failure during a deferred reservation action: never reports success; release verifies target usable.
  const actionDriver = reservationDriver();
  const reservation = new TargetReservation({ driver: actionDriver.driver, now: () => 1_000, maxLifetimeMs: 5_000 });
  assert.equal((await reservation.acquire(RESERVATION_GRANT, RESERVATION_TARGET)).ok, true);
  let releaseAction!: () => void;
  const actionGate = new Promise<void>((resolve) => { releaseAction = resolve; });
  const action = reservation.runExclusive(async () => { await actionGate; return "acted"; });
  reservation.fence("cancel");
  releaseAction();
  const cancelled = await action;
  assert.equal(cancelled.ok, false);
  if (!cancelled.ok) assert.equal(cancelled.code, "RESERVATION_FENCED");
  const released = await reservation.releaseAndVerify("cancel");
  assert.equal(released.ok, true, "cancelled action still verifies release");

  const failureReservation = new TargetReservation({ driver: reservationDriver().driver, now: () => 1_000, maxLifetimeMs: 5_000 });
  assert.equal((await failureReservation.acquire(RESERVATION_GRANT, RESERVATION_TARGET)).ok, true);
  const failed = await failureReservation.runExclusive(async () => { throw new Error("INPUT_TIMEOUT"); });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.code, "INPUT_TIMEOUT");
  assert.equal(failureReservation.state(), "reserved", "failed action keeps reservation for explicit verified release");
  assert.equal((await failureReservation.releaseAndVerify("release")).ok, true);

  // /reload or shutdown path: queued/cancelled work never starts; repeated stop returns one clean terminal promise.
  const lifecycle = new AppPilotTaskLifecycle<{ closeSafely(timeoutMs: number): Promise<boolean> }>({
    host: { preflight: async () => {}, isLive: () => true, start: async () => ({ closeSafely: async () => true }), initialize: async () => {}, fence: () => {} },
    deadlineMs: 1_000,
  });
  let ran = 0, hooks = 0;
  lifecycle.registerCleanup(() => { hooks += 1; });
  const queued = lifecycle.runOwned(() => { ran += 1; });
  const stopA = lifecycle.stopAndDrain("reload");
  const stopB = lifecycle.stopAndDrain("reload");
  assert.equal(stopA, stopB, "repeated stop returns the single terminal promise");
  await assert.rejects(queued, /fenced/u);
  await stopA;
  assert.equal(ran, 0, "queued launch/input/capture work never runs after reload/stop");
  assert.equal(hooks, 1, "cleanup runs once");
  assert.equal(lifecycle.status().phase, "clean");
  assert.equal(lifecycle.status().ownershipUncertain, false);

  // Worker/helper failure during startup: unproved spawn latches uncertain blocked cleanup (no false clean).
  const crash = new AppPilotTaskLifecycle<{ closeSafely(timeoutMs: number): Promise<boolean> }>({
    host: {
      preflight: async () => {}, isLive: () => true, initialize: async () => {}, fence: () => {},
      start: async () => { throw Object.assign(new Error("worker pipe closed"), { startupOwnership: "unproven" }); },
    },
    deadlineMs: 500,
  });
  await assert.rejects(crash.start({ path: "helper", transportIdentity: "transport" }));
  await assert.rejects(crash.stopAndDrain("shutdown"));
  assert.equal(crash.status().phase, "blocked");
  assert.equal(crash.status().ownershipUncertain, true);
});

test("M6 latency/release bounds and no idle-wait or polling-for-quiet policy in reservation/action paths", async () => {
  // Fast pure policy evaluation bound.
  const decisionStart = performance.now();
  for (let i = 0; i < 1_000; i++) {
    assert.equal(decideInput(probe({ modal: i % 2 === 0 ? "none" : "unapproved" }), { action: "click", point: { x: 10, y: 10 } }).allowed, i % 2 === 0);
  }
  assert.ok(performance.now() - decisionStart < 1_000, "1000 bounded input-policy decisions complete under 1s");

  // Reservation acquire/release latency with an injectable driver; no busy wait.
  const fake = reservationDriver();
  const reservation = new TargetReservation({ driver: fake.driver, now: () => 1_000, maxLifetimeMs: 5_000 });
  const acquireStart = performance.now();
  assert.equal((await reservation.acquire(RESERVATION_GRANT, RESERVATION_TARGET)).ok, true);
  const releaseStart = performance.now();
  assert.equal((await reservation.releaseAndVerify("release")).ok, true);
  assert.ok(performance.now() - acquireStart < 500, "reservation acquire latency stays bounded");
  assert.ok(performance.now() - releaseStart < 500, "reservation release latency stays bounded");
  assert.ok(fake.events.indexOf("quiesce") < fake.events.indexOf("release"), "quiesce precedes release");

  // Expiry fences synchronously (no wait for a poll interval).
  const expiring = reservationDriver();
  let expiringNow = 1_000;
  const expiringReservation = new TargetReservation({ driver: expiring.driver, now: () => expiringNow, maxLifetimeMs: 5_000 });
  assert.equal((await expiringReservation.acquire(RESERVATION_GRANT, RESERVATION_TARGET)).ok, true);
  expiringNow = 6_001;
  const expiredStart = performance.now();
  const expired = expiringReservation.assertCurrent();
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.code, "RESERVATION_EXPIRED");
  assert.ok(performance.now() - expiredStart < 100, "expiry fence is synchronous and bounded");
  assert.ok(expiring.events.includes("fence"), "expiry dispatches the driver fence immediately");

  const root = path.resolve(import.meta.dirname, "..");
  const source = (file: string) => readFileSync(path.join(root, file), "utf8");
  const reservationSource = source("target-reservation.ts");
  assert.doesNotMatch(reservationSource, /setTimeout|setInterval|Atomics\.wait/u, "reservation path has no waiting/polling primitives");
  const backendSource = source("local-uia-backend.ts");
  assert.doesNotMatch(backendSource, /setInterval|idle|quiet/iu, "local semantic backend has no polling-for-quiet");
  assert.match(backendSource, /LOCAL_SEMANTIC_WORKER_TIMEOUT/u);
  assert.match(backendSource, /deadlineMonoMs: this\.#now\(\) \+ 5_000/u, "semantic observation/action timeouts are explicitly bounded");
  const standaloneSource = source("standalone-task.ts");
  assert.doesNotMatch(standaloneSource, /setTimeout|setInterval|while\s*\(/u, "loop/authority service performs no idle waiting");
  const runtimeSource = source("runtime.ts");
  assert.doesNotMatch(runtimeSource, /setInterval|waitForQuiet|pollForQuiet/iu, "runtime contains no polling-for-quiet loop");
  assert.match(runtimeSource, /const HANDOFF_WAIT_MS = 10_000;/u);
  assert.match(runtimeSource, /const HANDOFF_POLL_MS = 250;/u, "handoff retry is bounded and explicit, never a wait-for-idle loop");
});

test("M6 simulated fixture and test-only providers never qualify as real desktop evidence", () => {
  for (const row of capabilityRowsFor("notepad")) {
    assert.equal(claimExistingWindowSupport(row), false, `notepad row ${row.version} must not be qualified by fixture/offline evidence`);
  }
  const fixture = capabilityRowsFor("cooperative-fixture")[0]!;
  assert.equal(fixture.appId, "cooperative-fixture");
  assert.equal(claimExistingWindowSupport(fixture), true, "fixture row only demonstrates the adapter contract for its own app id");
  assert.equal(capabilityRowsFor("notepad").some((row) => row.appId === "cooperative-fixture"), false);

  assert.equal(refuseKeyboardSemantics("notepad").code, "TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING");
  const support = createRuntimeLocalRouteSupport({ os: `${process.platform}-${process.arch}` });
  assert.equal(support.diagnostics.status, "unavailable", "unverified native bundle cannot qualify production local routes");
  assert.equal(support.diagnostics.reason, "NATIVE_ASSET_UNVERIFIED");

  const root = path.resolve(import.meta.dirname, "..");
  const indexSource = readFileSync(path.join(root, "index.ts"), "utf8");
  assert.doesNotMatch(indexSource, /local-notepad-proof|Fixture\.App|cooperative-fixture/u, "production tool composition must not import test-only fixture simulators");
  const fixtureSource = readFileSync(path.join(root, "native", "Fixture.App", "Program.cs"), "utf8");
  assert.match(fixtureSource, /fixture-canvas/u);
  assert.match(fixtureSource, /fixture-delayed-button/u);
  assert.match(fixtureSource, /fixture-revert-editor/u);
  assert.match(fixtureSource, /fixture-token-a/u);
  assert.match(fixtureSource, /--simulate-protected/u);
});
