/**
 * M3 background reservation and provider-preserving exclusion tests.
 *
 * Everything is synthetic/injected: no live desktop window, native helper spawn,
 * input hook, or live fixture is executed here. Native policy/state-machine tests
 * live in Concurrency.Tests; the opt-in live EnableWindow/UIA fixture evaluation
 * lives in Observation.Tests --reservation-provider-fixture.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { TargetReservation, acknowledgementsMatch, type ReservationAck, type ReservationDescriptor, type ReservationDriver, type ReservationGrant, type ReservationTarget } from "../target-reservation.ts";
import {
  RESERVATION_WATCHDOG_EXCLUSION_METHOD,
  createReservationWatchdogDriver,
  validateReservationWatchdogBinding,
  reservationWatchdogTargetIdentity,
  validateReservationWatchdogRequest,
  type ReservationWatchdogRequest,
} from "../reservation-watchdog-driver.ts";
import { AppPilotSessionRuntime } from "../runtime.ts";
import { LocalUiaBackend, type LocalSemanticObservation, type LocalUiaExecutionPort } from "../local-uia-backend.ts";
import { ExecutionRouteLedger } from "../execution-route.ts";
import { LOCAL_SEMANTIC_PROTOCOL_VERSION, targetIdentityOf, type LocalSemanticTarget } from "../local-protocol.ts";
import { LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS } from "../route-qualification.ts";
import { createExperimentalTestRouteAuthority } from "../execution-route.ts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const OS = `${process.platform}-${process.arch}`;
const TARGET_LOCAL: LocalSemanticTarget = Object.freeze({ app: "notepad", processId: 4242, processStartUtcTicks: "639323863735457172", windowHandle: "77" });
const TARGET_REF = "notepad:4242:639323863735457172:77";
const GRANT: ReservationGrant = Object.freeze({
  taskId: "task-m3", attemptId: "attempt-m3", generation: "gen-m3", routeRef: "route_ref_m3", method: "local-uia",
  routeMode: "background-uia", evidenceRevision: "rev-m3", environmentId: "env-m3", targetRef: TARGET_REF, documentRef: HASH_A, controlRef: HASH_B,
});
const TARGET: ReservationTarget = Object.freeze({
  targetRef: TARGET_REF, environmentId: "env-m3", appId: "notepad", processId: 4242, processStartTime: TARGET_LOCAL.processStartUtcTicks,
  windowHandle: "77", documentRef: HASH_A, controlRef: HASH_B, surfaces: Object.freeze(["window", "semantic-tree"]),
});

function fakeDriver(options: Readonly<{ releaseFails?: boolean; releaseDeferred?: boolean; recoverOk?: boolean }> = {}) {
  const events: string[] = [];
  const state = {
    owners: new Map<string, { owner: string; descriptorId: string }>(),
    intents: [] as ReservationDescriptor[],
    reserveInputs: [] as Parameters<ReservationDriver["reserve"]>[0][],
    releaseCalls: 0,
    fenceCalls: 0,
    now: 1000,
    resolveRelease: undefined as (() => void) | undefined,
  };
  const driver: ReservationDriver = {
    now: () => state.now,
    exclusionMethod: "provider-preserving-shield",
    crossProcess: {
      async acquire(key, owner, descriptorId) {
        if (state.owners.has(key)) return { ok: false as const, code: "RESERVATION_BUSY" };
        state.owners.set(key, { owner, descriptorId }); events.push("owner-acquire"); return { ok: true as const };
      },
      async renew(key, owner) { return state.owners.get(key)?.owner === owner; },
      async release(key, owner) {
        if (state.owners.get(key)?.owner !== owner) return { ok: false as const, code: "RESERVATION_OWNER_MISMATCH", uncertain: true as const };
        state.owners.delete(key); events.push("owner-release"); return { ok: true as const, verified: true as const };
      },
      async inspect(key) { const entry = state.owners.get(key); return entry ? { owned: true, descriptorId: entry.descriptorId } : { owned: false }; },
    },
    emergencyControlAvailable: () => true,
    async persistIntent(descriptor) { state.intents.push(descriptor); events.push("persist-intent"); return true; },
    async reserve(input) {
      state.reserveInputs.push(input); events.push("reserve");
      const descriptor = input.descriptor;
      const ack: ReservationAck = Object.freeze({
        leaseId: input.leaseId, generation: descriptor.generation, taskId: descriptor.taskId, attemptId: descriptor.attemptId,
        routeRef: descriptor.routeRef, routeMode: descriptor.routeMode, targetIdentity: descriptor.targetRef, environmentId: descriptor.environmentId,
        coveredSurfaces: input.surfaces, previousState: "enabled",
        ownedChanges: Object.freeze([{ kind: "target-shield" as const, ref: "win:77", previousState: "enabled", surfaces: input.surfaces, digest: HASH_A }]),
        expiresAtMonoMs: input.deadlineMonoMs,
      });
      return { ok: true as const, ack };
    },
    async fence() { state.fenceCalls += 1; events.push("fence"); },
    async quiesce() { events.push("quiesce"); return { ok: true as const }; },
    async release() {
      state.releaseCalls += 1; events.push("release-start");
      if (options.releaseDeferred) await new Promise<void>((resolve) => { state.resolveRelease = resolve; });
      if (options.releaseFails) { events.push("release-uncertain"); return { ok: false as const, code: "RESERVATION_RELEASE_UNCERTAIN", uncertain: true as const }; }
      events.push("release-verified");
      return { ok: true as const, targetUsable: true, heldInput: false as const, verified: true as const };
    },
    async recover() { events.push("recover"); return options.recoverOk === false ? { recovered: false as const, code: "RESERVATION_RECOVERY_FAILED", unknownFacts: ["watchdog-restore"] as const } : { recovered: true as const }; },
  };
  return { driver, state, events };
}

function frameResponse(response: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(response), "utf8");
  const frame = Buffer.allocUnsafe(body.length + 4);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

class FakeWatchdogProcess extends EventEmitter {
  readonly pid = 7000;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  killed = false;
  constructor(onRequest: (request: ReservationWatchdogRequest, send: (response: Record<string, unknown>) => void) => void) {
    super();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        const bytes = Buffer.from(chunk as Buffer);
        const length = bytes.readUInt32BE(0);
        const request = JSON.parse(bytes.subarray(4, length + 4).toString("utf8")) as ReservationWatchdogRequest;
        onRequest(request, (response) => queueMicrotask(() => { if (!this.killed) this.stdout.write(frameResponse(response)); }));
        callback();
      },
    });
  }
  kill() { this.killed = true; this.emit("exit", 1, null); return true; }
}

test("M3 descriptor binds route mode, persists intent before exclusion and refuses legacy EnableWindow mode", async () => {
  const fake = fakeDriver();
  const reservation = new TargetReservation({ driver: fake.driver, now: () => fake.state.now, maxLifetimeMs: 5000 });
  const acquired = await reservation.acquire(GRANT, TARGET);
  assert.equal(acquired.ok, true, acquired.ok ? "" : acquired.code);
  assert.equal(reservation.descriptor()?.routeMode, "background-uia");
  assert.equal(fake.state.intents[0]?.routeMode, "background-uia", "persisted intent carries route mode");
  assert.equal(fake.state.intents[0]?.state, "acquiring", "intent persisted before exclusion");
  assert.deepEqual(fake.events.slice(0, 3), ["persist-intent", "owner-acquire", "reserve"], "intent precedes owner and native exclusion");
  const ack = fake.state.reserveInputs[0]!;
  assert.equal(ack.descriptor.routeMode, "background-uia");
  assert.equal(ack.surfaces.includes("semantic-tree"), true);
  assert.ok(fake.events.indexOf("persist-intent") < fake.events.indexOf("reserve"));
  const current = reservation.assertCurrent({ routeMode: "background-uia" });
  assert.equal(current.ok, true);
  assert.equal(reservation.assertCurrent({ routeMode: "foreground-takeover" }).ok, false, "mode drift is refused before dispatch");
  assert.equal(acknowledgementsMatch({
    leaseId: "1".repeat(64), generation: GRANT.generation, taskId: GRANT.taskId, attemptId: GRANT.attemptId, routeRef: GRANT.routeRef,
    routeMode: "background-uia", targetIdentity: GRANT.targetRef, environmentId: GRANT.environmentId, coveredSurfaces: ["window"], previousState: "enabled",
    ownedChanges: [], expiresAtMonoMs: 2000,
  }, { leaseId: "1".repeat(64), generation: GRANT.generation, taskId: GRANT.taskId, attemptId: GRANT.attemptId, routeRef: GRANT.routeRef, routeMode: "foreground-takeover", targetIdentity: GRANT.targetRef, environmentId: GRANT.environmentId, nowMonoMs: 1000, deadlineMonoMs: 5000 }), false, "stale route mode acknowledgement is rejected");

  // The production watchdog driver refuses the legacy EnableWindow toggle before any spawn.
  let spawns = 0;
  const driver = createReservationWatchdogDriver({
    executable: "C:/fake/AppPilot.Helper.exe", owner: "a".repeat(32), timeoutMs: 300, now: () => 1000,
    disableTarget: true, spawnProcess: () => { spawns += 1; throw new Error("must not spawn"); },
    crossProcess: {
      async acquire() { return { ok: true as const }; }, async renew() { return true; },
      async release() { return { ok: true as const, verified: true as const }; }, async inspect() { return { owned: false }; },
    },
  });
  const refused = await driver.reserve({ descriptor: { ...reservation.descriptor()!, state: "acquiring" }, leaseId: "a".repeat(64), surfaces: ["window"], deadlineMonoMs: 6000 });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "ENABLEWINDOW_EXCLUSION_FORBIDDEN");
  assert.equal(spawns, 0, "legacy EnableWindow request never spawns the helper");
  assert.equal(driver.exclusionMethod, RESERVATION_WATCHDOG_EXCLUSION_METHOD);
  await driver.close();
});

test("M3 watchdog request binds route mode, task/attempt/generation/route/environment and monotonic ttl; foreground mode refuses local backend", async () => {
  const binding = { taskId: "t", attemptId: "a", generation: "g", routeRef: "r", routeMode: "background-uia" as const, environmentId: "env" };
  assert.equal(validateReservationWatchdogBinding(binding).ok, true);
  assert.equal(validateReservationWatchdogBinding({ ...binding, routeMode: "bogus" }).ok, false);
  const base = {
    version: 1 as const, owner: "b".repeat(32), sequence: 1, command: "reserve" as const, leaseId: "c".repeat(64), actionDigest: "d".repeat(64),
    deadlineMonoMs: 6000, ttlMs: 5000, target: { app: "notepad", processId: 42, processStartUtcTicks: "1234", windowHandle: "10" },
    binding, surfaceSet: ["window", "semantic-tree"], disableTarget: false,
  };
  assert.equal(validateReservationWatchdogRequest(base).ok, true);
  assert.equal(validateReservationWatchdogRequest({ ...base, binding: { ...binding, routeMode: "foreground-takeover" } }).ok, true, "foreground mode is bound, not silently rewritten");
  assert.equal(validateReservationWatchdogRequest({ ...base, binding: { ...binding, taskId: "" } }).ok, false);
  assert.equal(validateReservationWatchdogRequest({ ...base, ttlMs: 0 }).ok, false);
  assert.equal(validateReservationWatchdogRequest({ ...base, ttlMs: 60_001 }).ok, false);

  const authority = createExperimentalTestRouteAuthority({ generation: "gen-m3", facts: { environmentId: "env-m3" } }).authority;
  let portCalls = 0;
  const port: LocalUiaExecutionPort = {
    async hello() { return { method: "local-uia", version: 2, capabilities: {}, zeroGrant: true as const }; },
    async status() { return { grants: 0 as const, method: "local-uia", supportedOperations: [] }; },
    async reserve() { portCalls += 1; throw new Error("must not reserve"); },
    async inspect() { portCalls += 1; throw new Error("must not inspect"); },
    async actSetEmptyText() { portCalls += 1; throw new Error("must not act"); },
    async compare() { portCalls += 1; throw new Error("must not compare"); },
    async verify() { portCalls += 1; throw new Error("must not verify"); },
    async cancel() { portCalls += 1; return { cancelled: true }; },
    async release() { portCalls += 1; return { released: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async close() { portCalls += 1; },
  };
  const reservation = new TargetReservation({ driver: fakeDriver().driver, now: () => 1000 });
  const backend = new LocalUiaBackend({ port, route: authority, reservation, session: "s-m3", environment: "env-m3", now: () => 1000 });
  const refused = await backend.reserve({ ...GRANT, routeMode: "foreground-takeover" }, TARGET, TARGET_LOCAL, HASH_A, HASH_B, "token");
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "RESERVATION_MODE_UNSUPPORTED");
  assert.equal(portCalls, 0, "foreground reservation mode never touches the background semantic worker");
  assert.equal(reservation.state(), "idle");
});

test("M3 expiry synchronously fences the driver and blocks later dispatch; failed cleanup blocks automation until reconciled", async () => {
  const fake = fakeDriver();
  const reservation = new TargetReservation({ driver: fake.driver, now: () => fake.state.now, maxLifetimeMs: 5000 });
  assert.equal((await reservation.acquire(GRANT, TARGET)).ok, true);
  fake.state.now += 6000;
  const expired = reservation.assertCurrent();
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.code, "RESERVATION_EXPIRED");
  assert.equal(reservation.fenced(), true, "expiry synchronously fences the reservation");
  assert.ok(fake.state.fenceCalls >= 1, "expiry synchronously calls driver fence");
  let dispatched = 0;
  const late = await reservation.runExclusive(async () => { dispatched += 1; });
  assert.equal(late.ok, false);
  assert.equal(dispatched, 0, "no effect dispatches after expiry fence");

  const uncertainFake = fakeDriver({ releaseFails: true });
  const uncertain = new TargetReservation({ driver: uncertainFake.driver, now: () => uncertainFake.state.now, maxLifetimeMs: 5000 });
  assert.equal((await uncertain.acquire(GRANT, TARGET)).ok, true);
  const failed = await uncertain.releaseAndVerify("stop");
  assert.equal(failed.ok, false);
  assert.equal(uncertain.state(), "uncertain");
  const blocked = await uncertain.acquire(GRANT, TARGET);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, "RESERVATION_CLEANUP_UNKNOWN");
  const recovered = await uncertain.recover(uncertain.recoveryRecord());
  assert.equal(recovered.ok, true);
  assert.equal(uncertain.state(), "released");
  assert.equal(uncertainFake.events.includes("recover"), true);
});

test("M3 late callbacks from lease A cannot release or fence a successor lease B", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-m3-watchdog-"));
  let leaseA: ReservationWatchdogRequest | undefined;
  let leaseB: ReservationWatchdogRequest | undefined;
  const commands: string[] = [];
  const spawn = () => new FakeWatchdogProcess((request, send) => {
    commands.push(`${request.command}:${request.leaseId === "a".repeat(64) ? "A" : "B"}`);
    const base = { version: 1, sequence: request.sequence, command: request.command };
    if (request.command === "reserve") {
      if (leaseA && !leaseB) return send({ ...base, status: "denied", code: "RESERVATION_BUSY" });
      if (!leaseA) leaseA = request; else leaseB = request;
      return send({
        ...base, status: "ok", code: "RESERVATION_RESERVED",
        payload: {
          leaseId: request.leaseId, targetIdentity: reservationWatchdogTargetIdentity(request.target), targetRef: TARGET_REF,
          generation: request.binding.generation, taskId: request.binding.taskId, attemptId: request.binding.attemptId,
          routeRef: request.binding.routeRef, routeMode: request.binding.routeMode, environmentId: request.binding.environmentId,
          expiresAtMonoMs: request.deadlineMonoMs, ttlMs: request.ttlMs, surfaces: request.surfaceSet, previousState: "enabled",
          ownedChanges: [{ kind: "target-shield", ref: request.target.windowHandle, previousState: "enabled", surfaces: request.surfaceSet, digest: HASH_A }],
          exclusionMethod: "provider-preserving-shield", enableWindowUsed: false,
        },
      });
    }
    const owned = leaseB ?? leaseA;
    if (request.command === "release" || request.command === "fence") {
      if (!owned || request.leaseId !== owned.leaseId || request.actionDigest !== owned.actionDigest) return send({ ...base, status: "denied", code: "LEASE_SCOPE_MISMATCH" });
      if (request.leaseId === leaseA?.leaseId) leaseA = undefined; else leaseB = undefined;
      const code = request.command === "fence" ? "FENCED_RESTORED" : "RELEASED_RESTORED";
      return send({ ...base, status: "ok", code, payload: { released: true, verified: true, targetUsable: true, heldInput: false } });
    }
    if (request.command === "heartbeat") {
      if (!owned || request.leaseId !== owned.leaseId || request.actionDigest !== owned.actionDigest) return send({ ...base, status: "denied", code: "LEASE_SCOPE_MISMATCH" });
      return send({ ...base, status: "ok", code: "HEARTBEAT_ACCEPTED", payload: { reserved: true, expiresAtMonoMs: request.deadlineMonoMs } });
    }
    return send({ ...base, status: "ok", code: "IDLE", payload: { reserved: false } });
  });
  try {
    const descriptorA: ReservationDescriptor = {
      contract: 1, descriptorId: "rsv_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", taskId: "tA", attemptId: "aA", generation: "gA", routeRef: "rA", method: "local-uia",
      routeMode: "background-uia", environmentId: "env-m3", targetRef: TARGET_REF, documentRef: HASH_A, controlRef: HASH_B,
      state: "acquiring", createdAtMonoMs: 1000, expiresAtMonoMs: 6000, ownedChanges: [], lastTransitionMonoMs: 1000,
    };
    const descriptorB: ReservationDescriptor = {
      ...descriptorA, descriptorId: "rsv_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", taskId: "tB", attemptId: "aB", generation: "gB", routeRef: "rB",
    };
    // Use a resolver that maps the two target refs; both target the same structured identity so only the lease changes.
    const driver = createReservationWatchdogDriver({
      executable: "C:/fake/AppPilot.Helper.exe", root, owner: "a".repeat(32), spawnProcess: spawn as never, now: () => 1000, timeoutMs: 500,
    });
    const launchedA = await driver.reserve({ descriptor: descriptorA, leaseId: "a".repeat(64), surfaces: ["window"], deadlineMonoMs: 6000 });
    assert.equal(launchedA.ok, true, launchedA.ok ? "" : launchedA.code);
    const releasedA = await driver.release({ leaseId: "a".repeat(64), descriptor: descriptorA, onlyOwned: true, verify: true });
    assert.equal(releasedA.ok, true, releasedA.ok ? "" : releasedA.code);
    const launchedB = await driver.reserve({ descriptor: descriptorB, leaseId: "b".repeat(64), surfaces: ["window"], deadlineMonoMs: 6000 });
    assert.equal(launchedB.ok, true, launchedB.ok ? "" : launchedB.code);
    const beforeLate = commands.length;
    const lateReleaseA = await driver.release({ leaseId: "a".repeat(64), descriptor: descriptorA, onlyOwned: true, verify: true });
    assert.equal(lateReleaseA.ok, true, "idempotent late release of already-released lease A is locally absorbed");
    assert.equal(commands.length, beforeLate, "late release of lease A sends no watchdog command");
    const staleDescriptor = await driver.release({ leaseId: "b".repeat(64), descriptor: descriptorA, onlyOwned: true, verify: true });
    assert.equal(staleDescriptor.ok, false);
    if (!staleDescriptor.ok) assert.equal(staleDescriptor.code, "RESERVATION_LEASE_SCOPE_MISMATCH");
    assert.equal(commands.length, beforeLate, "mismatched descriptor cannot release successor lease B");
    const heartbeatB = await driver.heartbeat("b".repeat(64), descriptorB, 6500);
    assert.equal(heartbeatB.ok, true, heartbeatB.ok ? "" : heartbeatB.code);
    const releasedB = await driver.release({ leaseId: "b".repeat(64), descriptor: descriptorB, onlyOwned: true, verify: true });
    assert.equal(releasedB.ok, true);
    await driver.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

function qualifiedLedger(): ExecutionRouteLedger {
  const ledger = new ExecutionRouteLedger();
  for (const { operation, semantics } of LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS) {
    const registered = ledger.register({
      method: "local-uia", hostBuild: HASH_A, workerBuild: HASH_A, os: OS, app: "notepad",
      controlClass: "window-root", controlVersion: String(LOCAL_SEMANTIC_PROTOCOL_VERSION),
      operation, semantics, exclusionMethod: "provider-preserving-shield", state: "qualified",
      proof: { verified: true, observedAt: 1_700_000_000_000, evidenceRevision: "m3-trial" },
    });
    assert.equal(registered.ok, true);
  }
  return ledger;
}

function observationPort(events: string[]) {
  const state = { closeCalls: 0 };
  const observation = (): LocalSemanticObservation => ({
    targetIdentity: targetIdentityOf(TARGET_LOCAL), documentRef: HASH_A, controlRef: HASH_B, controlType: "ControlType.Edit",
    unique: true, writable: true, empty: true, password: false, modal: false, valueLength: 0,
    valueDigest: "e".repeat(64), ancestryDigest: "f".repeat(64), observedAtMonoMs: Date.now(), expiresAtMonoMs: Date.now() + 60_000,
  });
  const port: LocalUiaExecutionPort = {
    async hello() { return { method: "local-uia", version: 2, capabilities: {}, zeroGrant: true as const }; },
    async status() { return { grants: 0 as const, method: "local-uia", supportedOperations: [] }; },
    async reserve() { events.push("worker-reserve"); throw new Error("reservation must be refused before worker reserve"); },
    async inspect() { events.push("worker-inspect"); return observation(); },
    async actSetEmptyText() { events.push("worker-act"); return { dispatched: true, verified: true, valueDigest: "e".repeat(64), length: 0, postcondition: "verified" as const }; },
    async compare() { return { matches: true, empty: true, valueDigest: "e".repeat(64), length: 0, documentRef: HASH_A, controlRef: HASH_B }; },
    async verify() { return { verified: true, matches: true, empty: true, valueDigest: "e".repeat(64), length: 0 }; },
    async cancel() { events.push("worker-cancel"); return { cancelled: true }; },
    async release() { events.push("worker-release"); return { released: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async close() { state.closeCalls += 1; events.push("worker-close"); },
  };
  return { port, state };
}

test("M3 runtime stopAndDrain orders worker cancel before exclusion release and keeps the worker alive until release verification", async () => {
  const fake = fakeDriver({ releaseDeferred: true });
  const events: string[] = [];
  const port = observationPort(events);
  const ledger = qualifiedLedger();
  events.push("reservation-event");
  const runtime = new AppPilotSessionRuntime({
    sessionManager: { getSessionId: () => "session-m3", getCwd: () => "C:/work" }, cwd: "C:/work", model: { provider: "provider-a", id: "vision-a" },
    routeLedger: ledger, nativeAssetManifestDigest: HASH_A, reservationDriver: {
      ...fake.driver,
      release: async (input) => { events.push("reservation-release-hook"); const result = await fake.driver.release(input); events.push("reservation-release-verified"); return result; },
      quiesce: async (leaseId, descriptor, reason) => { events.push("reservation-quiesce"); return fake.driver.quiesce(leaseId, descriptor, reason); },
    } satisfies ReservationDriver,
    localSemanticPort: () => port.port,
  }, async () => true);
  runtime.updateExecutionRouteFacts({ app: "notepad", targetRef: TARGET_REF, documentRef: HASH_A, controlRef: HASH_B, liveAuthority: true } as never);
  const inspected = await runtime.localSemanticInspect(TARGET_LOCAL);
  assert.equal(inspected.ok, true, inspected.ok ? "" : inspected.code);
  const runtimeGrant = { ...GRANT, generation: runtime.generation, environmentId: runtime.identity.environmentId };
  const runtimeTarget = { ...TARGET, environmentId: runtime.identity.environmentId };
  assert.equal((await runtime.acquireTargetReservation(runtimeGrant, runtimeTarget)).ok, true);
  const stop = runtime.stopAndDrain("shutdown");
  for (let i = 0; i < 200 && !fake.events.includes("release-start"); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(fake.events.includes("release-start"), `release hook started (fake=${fake.events.join(",")}, events=${events.join(",")}, state=${runtime.reservationStatus().state})`);
  assert.equal(port.state.closeCalls, 0, "worker port stays alive while release verification is pending");
  assert.equal(events.includes("worker-close"), false);
  assert.ok(events.indexOf("reservation-quiesce") < events.indexOf("reservation-release-hook"));
  assert.ok(events.indexOf("reservation-release-hook") >= 0);
  fake.state.resolveRelease?.();
  await stop;
  assert.equal(port.state.closeCalls, 1, "worker closes only after release verification");
  assert.ok(events.indexOf("reservation-release-verified") >= 0);
  assert.ok(events.indexOf("reservation-release-verified") < events.indexOf("worker-close"));
  assert.equal(runtime.reservationStatus().state, "released");
  runtime.invalidate();
});

test("M3 uncertain runtime cleanup blocks subsequent automation until reconcileTargetReservation succeeds", async () => {
  const fake = fakeDriver({ releaseFails: true });
  const runtime = new AppPilotSessionRuntime({
    sessionManager: { getSessionId: () => "session-m3-uncertain", getCwd: () => "C:/work" }, cwd: "C:/work", model: { provider: "provider-a", id: "vision-a" },
    reservationDriver: fake.driver,
  }, async () => true);
  const runtimeGrant = { ...GRANT, generation: runtime.generation, environmentId: runtime.identity.environmentId };
  const runtimeTarget = { ...TARGET, environmentId: runtime.identity.environmentId };
  assert.equal((await runtime.acquireTargetReservation(runtimeGrant, runtimeTarget)).ok, true);
  const failedStop = await runtime.stopAndDrain("cancelled").then(() => undefined, (error: unknown) => error);
  assert.ok(failedStop instanceof Error, "uncertain release fails the drain");
  assert.equal(runtime.reservationStatus().state, "uncertain");
  const blocked = await runtime.acquireTargetReservation(runtimeGrant, runtimeTarget);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.ok(["RESERVATION_CLEANUP_UNKNOWN", "STALE_RUNTIME_IDENTITY"].includes(blocked.code), `unexpected block code ${blocked.code}`);
  assert.equal(runtime.reservationStatus().state, "uncertain");
  assert.equal(await runtime.reconcileTargetReservation().then((result) => result.ok), true);
  assert.equal(runtime.reservationStatus().state, "released");
  runtime.invalidate();
});
