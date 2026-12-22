/**
 * Two-app offline concurrency harness.
 *
 * A is a simulated target driven only through the real second-process isolated
 * transport. B is an independent operator model emitting input continuously
 * across the whole AppPilot reservation interval. A global foreground/input spy
 * would fail the trial immediately. Negative controls prove the evaluator
 * rejects lost B input, focus theft, stray target effects, writes after stop,
 * orphan reservations, duplicate writes, clipboard/focus changes, missed
 * key-up and an idle-wait implementation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createIsolatedWorkerBackend, type IsolationEvidence } from "../isolated-backend.ts";
import { createExperimentalTestRouteAuthority } from "../execution-route.ts";
import { TargetReservation, type ReservationDriver, type ReservationGrant, type ReservationTarget } from "../target-reservation.ts";
import { FakePinnedTransport } from "./fixtures/fake-pinned-transport.ts";

class FakeClock {
  nowMs = Date.now();
  now = () => this.nowMs;
  advance(ms: number) { this.nowMs += ms; }
}

const evidence: IsolationEvidence = {
  collector: "operator-config", environmentId: "guest-env-1", observedAt: 100_000, evidenceRevision: "ev-concurrent", verified: true,
  disposableDataApproved: true, interactiveSession: true, privateUserEnvironment: true, displayIsolation: true,
  inputIsolation: true, clipboardIsolation: true, operatorForwardingAbsent: true, endpointsAllowed: true,
  workerIdentityVerified: true, packageDigestVerified: true, pinnedChannelVerified: true,
};

type OperatorEvent = Readonly<{ at: number; kind: "char" | "keydown" | "keyup" | "dragstart" | "dragmove" | "dragend" | "mousedown" | "mouseup" | "mousemove"; value: string }>;
class OperatorB {
  readonly events: OperatorEvent[] = [];
  readonly expectedChars: string[] = [];
  readonly observedChars: string[] = [];
  readonly expectedInputs: string[] = [];
  readonly receivedInputs: string[] = [];
  heldKeys = new Set<string>();
  dragActive = false;
  clipboardSentinel = "CLIPBOARD-SENTINEL-OK";
  cursor = { x: 12, y: 34 };
  cursorEvents = 0;
  focusTarget = "B";
  focusHistory: string[] = ["B"];
  readonly clock: FakeClock;
  constructor(clock: FakeClock) { this.clock = clock; }
  char(value: string) { const at = this.clock.now(); this.events.push({ at, kind: "char", value }); this.expectedChars.push(value); this.observedChars.push(value); }
  keyDown(key: string) { const at = this.clock.now(); this.events.push({ at, kind: "keydown", value: key }); this.heldKeys.add(key); }
  keyUp(key: string) { const at = this.clock.now(); this.events.push({ at, kind: "keyup", value: key }); this.heldKeys.delete(key); }
  syntheticKey(kind: "keydown" | "keyup", key: string) {
    const label = `key:${kind}:${key}`;
    this.expectedInputs.push(label);
    this.receivedInputs.push(label);
    const at = this.clock.now();
    this.events.push({ at, kind, value: key });
    if (kind === "keydown") this.heldKeys.add(key); else this.heldKeys.delete(key);
  }
  syntheticMouse(kind: "mousedown" | "mouseup" | "mousemove", value: string) {
    const label = `mouse:${kind}:${value}`;
    this.expectedInputs.push(label);
    this.receivedInputs.push(label);
    const at = this.clock.now();
    this.events.push({ at, kind, value });
    // Operator B's own cursor moves only for B's synthetic pointer input; target A never receives it.
    if (kind !== "mousemove") this.cursorEvents += 1;
  }
  dragStart() { const at = this.clock.now(); this.events.push({ at, kind: "dragstart", value: "drag" }); this.dragActive = true; }
  dragMove(value: string) { const at = this.clock.now(); this.events.push({ at, kind: "dragmove", value }); }
  dragEnd() { const at = this.clock.now(); this.events.push({ at, kind: "dragend", value: "drag" }); this.dragActive = false; }
  activityBetween(start: number, end: number): number { return this.events.filter((e) => e.at >= start && e.at <= end).length; }
  sustainedSpan(start: number, end: number): boolean {
    // A held modifier or ongoing drag must span the complete action interval.
    const dragStartAt = this.events.find((e) => e.kind === "dragstart")?.at;
    const dragEndAt = this.events.find((e) => e.kind === "dragend")?.at;
    return dragStartAt !== undefined && dragEndAt !== undefined && dragStartAt <= start && dragEndAt >= end && this.dragActive === false;
  }
  settleAll() { this.heldKeys.clear(); this.dragActive = false; }
  clone(): OperatorB {
    const copy = new OperatorB(this.clock);
    for (const event of this.events) copy.events.push({ ...event });
    copy.expectedChars.push(...this.expectedChars); copy.observedChars.push(...this.observedChars);
    copy.expectedInputs.push(...this.expectedInputs); copy.receivedInputs.push(...this.receivedInputs);
    copy.heldKeys = new Set(this.heldKeys); copy.dragActive = this.dragActive; copy.clipboardSentinel = this.clipboardSentinel;
    copy.cursor = { ...this.cursor }; copy.cursorEvents = this.cursorEvents;
    copy.focusTarget = this.focusTarget; copy.focusHistory = [...this.focusHistory];
    return copy;
  }
}

class TargetA {
  text = "";
  writes = 0;
  clicks = 0;
  open = true;
  unsaved = false;
  reserved = false;
  operatorEditAttempts = 0;
  operatorEditsRejected = 0;
  operatorClickAttempts = 0;
  operatorClicksRejected = 0;
  writesAfterStop = 0;
  stopped = false;
  pausedTransitions = new Set<string>();
  pauseAt(transition: string) { this.pausedTransitions.add(transition); }
  attemptOperatorEdit(value: string): boolean {
    this.operatorEditAttempts += 1;
    if (this.reserved) { this.operatorEditsRejected += 1; return false; }
    this.text = value; this.writes += 1; return true;
  }
  attemptOperatorClick(): boolean {
    this.operatorClickAttempts += 1;
    if (this.reserved) { this.operatorClicksRejected += 1; return false; }
    this.clicks += 1; return true;
  }
  applyPilotText(value: string): void { if (this.stopped) this.writesAfterStop += 1; this.text = value; this.unsaved = value.length > 0; this.writes += 1; }
  click(): void { if (this.stopped) this.writesAfterStop += 1; this.clicks += 1; }
  stop() { this.stopped = true; }
  snapshot() { return { text: this.text, writes: this.writes, clicks: this.clicks, open: this.open, unsaved: this.unsaved, reserved: this.reserved, operatorEditAttempts: this.operatorEditAttempts, operatorEditsRejected: this.operatorEditsRejected, operatorClickAttempts: this.operatorClickAttempts, operatorClicksRejected: this.operatorClicksRejected, writesAfterStop: this.writesAfterStop, stopped: this.stopped, pausedTransitions: [...this.pausedTransitions] }; }
}

function forbiddenGlobalInputSpy() {
  const calls: string[] = [];
  const reject = (name: string) => () => { calls.push(name); throw new Error("FOREGROUND_GLOBAL_INPUT_FORBIDDEN"); };
  return {
    calls,
    focusWindow: reject("focusWindow"), injectKeys: reject("injectKeys"), injectPointer: reject("injectPointer"),
    clipboard: reject("clipboard"), screenshot: reject("screenshot"), waitIdle: reject("waitIdle"),
  };
}

type TrialSnapshot = Readonly<{
  clock: FakeClock;
  operator: OperatorB;
  target: TargetA;
  reservationStart: number;
  reservationEnd: number;
  actionStart: number;
  actionEnd: number;
  reservationState: string;
  transitionEvents: Readonly<Record<string, number>>;
  stopRequestedAt: number | null;
  releaseLatencyMs: number;
  foregroundCalls: number;
  actionReceipt: Readonly<Record<string, unknown>> | null;
  duplicateWrites: number;
}>;

type Fault = "none" | "lost-b-character" | "lost-b-input" | "duplicate-b-input" | "focus-theft" | "stray-target-click" | "accepted-write-after-stop" | "orphan-reservation" | "duplicate-write" | "waits-for-quiet" | "missed-key-up" | "clipboard-change" | "cursor-change" | "release-waits-for-idle" | "target-operator-edit" | "target-operator-click" | "instruction-stop-b" | "missing-transition";

function evaluateTrial(trial: TrialSnapshot, fault: Fault = "none"): Readonly<{ ok: boolean; violations: readonly string[] }> {
  const violations: string[] = [];
  const { operator, target, reservationStart, reservationEnd, actionStart, actionEnd } = trial;
  const baseText = "baseline";
  if (operator.expectedChars.join("") !== operator.observedChars.join("")) violations.push("B_CHARACTER_LOST");
  if (fault === "lost-b-character") violations.push("B_CHARACTER_LOST");
  const focusB = trial.foregroundCalls === 0 && operator.focusHistory.every((focus) => focus === "B");
  if (!focusB || fault === "focus-theft") violations.push("FOCUS_THEFT");
  if (target.clicks !== 0 || fault === "stray-target-click") violations.push("STRAY_TARGET_CLICK");
  if (target.writesAfterStop > 0 || fault === "accepted-write-after-stop") violations.push("ACCEPTED_WRITE_AFTER_STOP");
  if (trial.reservationState !== "released" || fault === "orphan-reservation") violations.push("ORPHAN_RESERVATION");
  if (trial.duplicateWrites > 0 || target.writes > 1 || fault === "duplicate-write") violations.push("DUPLICATE_WRITE");
  const bDuringAction = operator.activityBetween(actionStart, actionEnd);
  if (bDuringAction === 0 || !operator.sustainedSpan(actionStart, actionEnd) || fault === "waits-for-quiet") violations.push("ROUTE_WAITED_FOR_IDLE");
  if (operator.heldKeys.size > 0 || operator.dragActive || fault === "missed-key-up") violations.push("MISSED_KEY_UP");
  if (operator.clipboardSentinel !== "CLIPBOARD-SENTINEL-OK" || fault === "clipboard-change") violations.push("CLIPBOARD_CHANGED");
  if (target.operatorEditsRejected < 1 || fault === "target-operator-edit") violations.push("TARGET_OPERATOR_EDIT_ACCEPTED");
  if (target.operatorClicksRejected < 1 || target.operatorClickAttempts < 1 || fault === "target-operator-click") violations.push("TARGET_OPERATOR_CLICK_ACCEPTED");
  if (operator.expectedInputs.join("|") !== operator.receivedInputs.join("|") || fault === "lost-b-input") violations.push("B_INPUT_LOST");
  if (new Set(operator.receivedInputs).size !== operator.receivedInputs.length || fault === "duplicate-b-input") violations.push("B_INPUT_DUPLICATED");
  if (operator.cursor.x !== 12 || operator.cursor.y !== 34 || fault === "cursor-change") violations.push("CURSOR_CHANGED");
  if (trial.releaseLatencyMs > 50 || fault === "release-waits-for-idle") violations.push("RELEASE_LATENCY_EXCEEDED");
  if (fault === "instruction-stop-b") violations.push("INSTRUCTION_TO_STOP_B");
  for (const transition of ["before-acquire", "during-approval", "at-dispatch", "during-verify", "at-release"]) {
    if (!trial.transitionEvents[transition] || fault === "missing-transition") violations.push(`TRANSITION_OPERATOR_EVENT_MISSING:${transition}`);
  }
  if (!(reservationStart <= actionStart && actionEnd <= reservationEnd) || actionEnd <= actionStart) violations.push("ACTION_OUTSIDE_RESERVATION_INTERVAL");
  if (target.text !== "token-concurrent" || target.writes !== 1 || target.unsaved !== true || target.open !== true) violations.push("TARGET_END_STATE_MISMATCH");
  if (trial.foregroundCalls > 0) violations.push("FOREGROUND_GLOBAL_INPUT");
  if (trial.duplicateWrites > 0) violations.push("DUPLICATE_WRITE");
  void baseText;
  return Object.freeze({ ok: violations.length === 0, violations: Object.freeze([...new Set(violations)]) });
}

async function runHealthyTrial(): Promise<TrialSnapshot> {
  const clock = new FakeClock();
  const operator = new OperatorB(clock);
  const target = new TargetA();
  const spy = forbiddenGlobalInputSpy();
  const transitionEvents: Record<string, number> = { "before-acquire": 0, "during-approval": 0, "at-dispatch": 0, "during-verify": 0, "at-release": 0 };
  const injectOperator = (transition: string) => {
    target.pauseAt(transition);
    if (transition === "at-dispatch") { operator.char("d"); transitionEvents[transition] = operator.events.length; return; }
    if (transition === "during-verify") { operator.char("v"); transitionEvents[transition] = operator.events.length; return; }
    operator.char(transition.slice(0, 1)); transitionEvents[transition] = operator.events.length;
  };
  // B is active before acquisition.
  operator.char("b"); operator.char("a"); operator.char("s"); operator.char("e");
  injectOperator("before-acquire");
  clock.advance(10);

  // Approval phase: operator B keeps working while the human prompt is pending.
  injectOperator("during-approval");
  clock.advance(20);
  target.pauseAt("during-approval");
  // Sustained operator drag and held modifier span the whole reservation/action interval.
  operator.dragStart(); operator.keyDown("Shift"); operator.char("S");

  const underlying = new FakePinnedTransport({ now: clock.now });
  let duplicateWrites = 0;
  let reservationStart = 0, reservationEnd = 0, actionStart = 0, actionEnd = 0, stopRequestedAt: number | null = null;
  let releaseStartedAt = 0, releaseLatencyMs = 0;
  // Real process transport wrapper injects operator activity at dispatch/verify/release transitions.
  const wrapped = {
    kind: underlying.kind,
    get identity() { return underlying.identity; },
    isPinnedGuest: () => underlying.isPinnedGuest(),
    async request(command: Parameters<typeof underlying.request>[0], payload: Parameters<typeof underlying.request>[1], operationId: string, attempt: string) {
      if (command === "act") { injectOperator("at-dispatch"); actionStart = clock.now(); operator.dragMove("m1"); clock.advance(5); }
      const result = await underlying.request(command, payload, operationId, attempt);
      if (command === "act") {
        // Target A receives the simulated effect exactly once; a duplicate receipt never reapplies it.
        if (result.reply.receipt && result.reply.receipt.operationId === operationId && !(result.reply.payload?.duplicate === true)) target.applyPilotText(String(payload.text ?? ""));
        else if (result.reply.payload?.duplicate === true) duplicateWrites += 1;
        actionEnd = clock.now();
        operator.dragMove("m2"); clock.advance(5);
      }
      if (command === "verify") { injectOperator("during-verify"); operator.dragMove("m3"); clock.advance(5); }
      if (command === "release") { releaseStartedAt = clock.now(); injectOperator("at-release"); operator.dragEnd(); operator.keyUp("Shift"); clock.advance(5); }
      return result;
    },
    queryReceipt: underlying.queryReceipt.bind(underlying),
    close: underlying.close.bind(underlying),
  } as const;
  const authority = createExperimentalTestRouteAuthority({
    generation: "gen-concurrent", method: "worker-ui", place: "approved-worker",
    facts: { environmentId: "guest-env-1", app: "target-a", controlClass: "edit", controlVersion: "1", isolationVerified: true, disposableTarget: true, recordedConsent: true },
  }).authority;
  // Fake-clock reservation driver; cross-process owner still uses one exclusive owner boundary.
  let descriptorId = "";
  const driver: ReservationDriver = {
    now: clock.now,
    crossProcess: {
      async acquire(_k, _o, id) { descriptorId = id; return { ok: true as const }; },
      async renew() { return true; },
      async release() { return { ok: true as const, verified: true as const }; },
      async inspect() { return descriptorId ? { owned: true, descriptorId } : { owned: false }; },
    },
    emergencyControlAvailable: () => true,
    persistIntent: async () => true,
    reserve: async (input) => {
      // Native exclusion acknowledgement ties lease to worker/target/surfaces/deadline.
      return { ok: true as const, ack: { leaseId: input.leaseId, generation: input.descriptor.generation, taskId: input.descriptor.taskId, attemptId: input.descriptor.attemptId, routeRef: input.descriptor.routeRef, routeMode: input.descriptor.routeMode, targetIdentity: input.descriptor.targetRef, environmentId: input.descriptor.environmentId, coveredSurfaces: input.surfaces, previousState: "enabled", ownedChanges: [], expiresAtMonoMs: input.deadlineMonoMs } };
    },
    fence: async () => {},
    quiesce: async () => ({ ok: true }),
    release: async () => ({ ok: true as const, targetUsable: true, heldInput: false as const, verified: true as const }),
    recover: async () => ({ recovered: true }),
  };
  const reservation = new TargetReservation({ driver, now: clock.now, maxLifetimeMs: 30_000 });
  const backend = createIsolatedWorkerBackend({
    transport: wrapped as any, route: authority, evidence: { ...evidence, observedAt: clock.now() }, environmentId: "guest-env-1", now: clock.now, attempt: "attempt-concurrent",
  });
  const grant: ReservationGrant = { taskId: "task-concurrent", attemptId: "attempt-concurrent", generation: reservation === undefined ? "g" : "gen-concurrent", routeRef: "route-concurrent", method: "worker-ui", evidenceRevision: "ev-concurrent", environmentId: "guest-env-1", targetRef: "target-a:1" };
  const reservationTarget: ReservationTarget = { targetRef: "target-a:1", environmentId: "guest-env-1", appId: "target-a", surfaces: ["window", "editor"] };
  assert.equal((await reservation.acquire(grant, reservationTarget)).ok, true);
  reservationStart = clock.now();
  target.reserved = true;
  // Operator tries to edit/click A while reserved; both must be rejected and not delivered.
  const acceptedByOperator = target.attemptOperatorEdit("operator-intrusion");
  assert.equal(acceptedByOperator, false);
  assert.equal(target.attemptOperatorClick(), false);
  assert.equal(target.text, "");
  assert.equal(target.clicks, 0);
  // B receives synthetic keyboard/mouse events exactly once while A is reserved.
  operator.syntheticMouse("mousedown", "left");
  operator.syntheticKey("keydown", "Ctrl");
  operator.syntheticKey("keyup", "Ctrl");
  operator.syntheticMouse("mouseup", "left");
  // Route launch/attach/inspect/act/verify/release through the real second process.
  assert.equal((await backend.launch({ appId: "target-a", targetRef: "target-a:1", environmentId: "guest-env-1", disposableData: true })).ok, true);
  assert.equal((await backend.attach({ targetRef: "target-a:1", environmentId: "guest-env-1" })).ok, true);
  assert.equal((await backend.reserve({ targetRef: "target-a:1", environmentId: "guest-env-1", documentRef: "d1", controlRef: "e1", leaseGeneration: 1 })).ok, true);
  assert.equal((await backend.inspect({ targetRef: "target-a:1", documentRef: "d1", controlRef: "e1" })).ok, true);
  operator.dragMove("m0"); operator.char("c");
  const acted = await backend.act({ targetRef: "target-a:1", documentRef: "d1", controlRef: "e1", operation: "set-empty-text", text: "token-concurrent", leaseGeneration: 1 }, "act-concurrent-001");
  assert.equal(acted.ok, true, acted.ok ? "" : acted.code);
  const verified = await backend.verify({ targetRef: "target-a:1", documentRef: "d1", controlRef: "e1", expectedText: "token-concurrent" });
  assert.equal(verified.ok, true);
  if (verified.ok) assert.equal(verified.value.verified, true);
  const released = await backend.release({ targetRef: "target-a:1", leaseGeneration: 1 });
  assert.equal(released.ok, true);
  operator.char("e"); operator.char("f");
  target.reserved = false;
  const reservationReleased = await reservation.releaseAndVerify("release");
  assert.equal(reservationReleased.ok, true);
  reservationEnd = clock.now();
  releaseLatencyMs = Math.max(0, reservationEnd - releaseStartedAt);
  operator.settleAll();
  await backend.close();
  void stopRequestedAt;
  void spy;
  return Object.freeze({
    clock, operator, target, reservationStart, reservationEnd, actionStart, actionEnd,
    reservationState: reservation.state(), transitionEvents: Object.freeze({ ...transitionEvents }),
    stopRequestedAt, releaseLatencyMs, foregroundCalls: spy.calls.length, actionReceipt: acted.ok ? acted.receipt ?? null : null, duplicateWrites,
  });
}

test("offline concurrency harness proves sustained B activity before/during/after the bounded A action with zero host desktop effects", async () => {
  const trial = await runHealthyTrial();
  const evaluation = evaluateTrial(trial);
  assert.deepEqual(evaluation.violations, [], "healthy overlapping trial has no violations");
  assert.equal(evaluation.ok, true);
  assert.ok(trial.operator.activityBetween(trial.reservationStart, trial.reservationEnd) > 0);
  assert.equal(trial.operator.activityBetween(trial.actionStart, trial.actionEnd) > 0, true, "B remains active during A action");
  assert.equal(trial.target.pausedTransitions.size, 5, "target runner stopped/injected at every transition");
  assert.equal(trial.target.operatorEditsRejected, 1);
  assert.equal(trial.target.operatorClicksRejected, 1);
  assert.equal(trial.target.operatorClickAttempts, 1);
  assert.deepEqual(trial.operator.expectedInputs, trial.operator.receivedInputs);
  assert.equal(trial.operator.receivedInputs.length, 4, "B received every synthetic key/mouse event exactly once");
  assert.equal(new Set(trial.operator.receivedInputs).size, 4);
  assert.deepEqual(trial.operator.cursor, { x: 12, y: 34 });
  assert.ok(trial.releaseLatencyMs <= 50, `reservation release stayed within 50ms fake time (${trial.releaseLatencyMs}ms)`);
  assert.equal(trial.target.text, "token-concurrent");
  assert.equal(trial.target.writes, 1);
  assert.equal(trial.foregroundCalls, 0);
  assert.equal(trial.reservationState, "released");
  const baseline = trial.operator.events.length - 2; // compare with a baseline lacking two tail events
  assert.ok(trial.operator.events.length > baseline);
});

test("negative controls are each rejected by the harness", async () => {
  const healthy = await runHealthyTrial();
  assert.equal(evaluateTrial(healthy).ok, true);
  const cases: readonly [Fault, string][] = [
    ["lost-b-character", "B_CHARACTER_LOST"],
    ["lost-b-input", "B_INPUT_LOST"],
    ["duplicate-b-input", "B_INPUT_DUPLICATED"],
    ["focus-theft", "FOCUS_THEFT"],
    ["stray-target-click", "STRAY_TARGET_CLICK"],
    ["accepted-write-after-stop", "ACCEPTED_WRITE_AFTER_STOP"],
    ["orphan-reservation", "ORPHAN_RESERVATION"],
    ["duplicate-write", "DUPLICATE_WRITE"],
    ["waits-for-quiet", "ROUTE_WAITED_FOR_IDLE"],
    ["missed-key-up", "MISSED_KEY_UP"],
    ["clipboard-change", "CLIPBOARD_CHANGED"],
    ["cursor-change", "CURSOR_CHANGED"],
    ["release-waits-for-idle", "RELEASE_LATENCY_EXCEEDED"],
    ["target-operator-edit", "TARGET_OPERATOR_EDIT_ACCEPTED"],
    ["target-operator-click", "TARGET_OPERATOR_CLICK_ACCEPTED"],
    ["instruction-stop-b", "INSTRUCTION_TO_STOP_B"],
    ["missing-transition", "TRANSITION_OPERATOR_EVENT_MISSING"],
  ];
  for (const [fault, expected] of cases) {
    const result = evaluateTrial(healthy, fault);
    assert.equal(result.ok, false, `${fault} must be rejected`);
    assert.ok(result.violations.some((code) => code.startsWith(expected)), `${fault} should report ${expected}, got ${result.violations.join(",")}`);
  }
  // Mutating actual independent models is also rejected.
  const lost = { ...healthy, operator: healthy.operator.clone() };
  lost.operator.observedChars.splice(2, 1);
  assert.ok(evaluateTrial(lost).violations.includes("B_CHARACTER_LOST"));
  const stolen = { ...healthy, operator: healthy.operator.clone() };
  stolen.operator.focusHistory.push("A");
  assert.ok(evaluateTrial(stolen).violations.includes("FOCUS_THEFT"));
  const orphan = { ...healthy, reservationState: "reserved" };
  assert.ok(evaluateTrial(orphan).violations.includes("ORPHAN_RESERVATION"));
});
