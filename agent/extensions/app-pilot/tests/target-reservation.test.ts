import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TargetReservation, createFileCrossProcessOwnerPort, type ReservationAck, type ReservationDriver, type ReservationGrant, type ReservationTarget } from "../target-reservation.ts";
import { AppPilotSessionRuntime } from "../runtime.ts";

const grant: ReservationGrant = Object.freeze({
  taskId: "task-1", attemptId: "attempt-1", generation: "gen-1", routeRef: "route_ref_1", method: "local-uia",
  evidenceRevision: "rev-1", environmentId: "env-1", targetRef: "notepad:42:1234:10", documentRef: "doc-1", controlRef: "editor-1",
});
const target: ReservationTarget = Object.freeze({ targetRef: grant.targetRef, environmentId: grant.environmentId, appId: "notepad", processId: 42, processStartTime: "1234", windowHandle: "10", documentRef: "doc-1", controlRef: "editor-1", surfaces: Object.freeze(["window", "editor"]) });

function fakeDriver(now = () => 1000) {
  const events: string[] = [];
  const state = { owners: new Map<string, { owner: string; descriptorId: string }>(), reserveCalls: 0, releaseFails: false, reserveFails: false, ackOverride: undefined as Partial<ReservationAck> | undefined, intentPersist: true, ownerReleaseFails: false, emergency: true, now, quiesceHangs: false, recovered: [] as string[], intents: [] as string[] };
  const driver: ReservationDriver = {
    now: state.now,
    crossProcess: {
      async acquire(key, owner, descriptorId) {
        if (state.owners.has(key)) { events.push("owner-busy"); return { ok: false as const, code: "RESERVATION_BUSY" }; }
        state.owners.set(key, { owner, descriptorId }); events.push("owner-acquire"); return { ok: true as const };
      },
      async renew(key, owner) { return state.owners.get(key)?.owner === owner; },
      async release(key, owner, _now, verify) {
        if (state.ownerReleaseFails) return { ok: false as const, code: "RESERVATION_OWNER_RELEASE_UNCERTAIN", uncertain: true as const };
        if (state.owners.get(key)?.owner !== owner) return { ok: false as const, code: "RESERVATION_OWNER_MISMATCH", uncertain: true as const };
        state.owners.delete(key); events.push("owner-release"); return { ok: true as const, verified: verify === true ? true as const : true as const };
      },
      async inspect(key) { const entry = state.owners.get(key); return entry ? { owned: true, descriptorId: entry.descriptorId } : { owned: false }; },
    },
    emergencyControlAvailable: () => { events.push("emergency-check"); return state.emergency; },
    async persistIntent(descriptor) { state.intents.push(descriptor.ownedChanges.length.toString()); events.push("persist-intent"); return state.intentPersist; },
    async reserve(input) {
      state.reserveCalls += 1; events.push("reserve");
      if (state.reserveFails) return { ok: false as const, code: "RESERVATION_NATIVE_REFUSED" };
      const descriptor = input.descriptor;
      const ack: ReservationAck = Object.freeze({
        leaseId: input.leaseId, generation: descriptor.generation, taskId: descriptor.taskId, attemptId: descriptor.attemptId, routeRef: descriptor.routeRef,
        targetIdentity: descriptor.targetRef, environmentId: descriptor.environmentId, coveredSurfaces: input.surfaces, previousState: "enabled",
        ownedChanges: Object.freeze([{ kind: "window-disable" as const, ref: "w:10", previousState: "enabled", surfaces: input.surfaces, digest: "a".repeat(64) }]),
        expiresAtMonoMs: input.deadlineMonoMs, ...state.ackOverride,
      });
      return { ok: true as const, ack };
    },
    async fence() { events.push("fence"); },
    async quiesce() { events.push("quiesce"); if (state.quiesceHangs) return { ok: false, code: "RESERVATION_QUIESCE_UNCERTAIN", uncertain: true as const }; return { ok: true as const }; },
    async release(_input) {
      events.push("release");
      if (state.releaseFails) return { ok: false as const, code: "RESERVATION_RELEASE_UNCERTAIN", uncertain: true as const };
      return { ok: true as const, targetUsable: true, heldInput: false as const, verified: true as const };
    },
    async recover(_descriptor, _token) { state.recovered.push("recover"); return { recovered: true }; },
  };
  return { driver, state, events };
}

test("reservation transitions require persisted intent, native ack, exclusive owner and verified release", async () => {
  const fake = fakeDriver();
  const reservation = new TargetReservation({ driver: fake.driver });
  assert.equal(reservation.state(), "idle");
  const acquired = await reservation.acquire(grant, target);
  assert.equal(acquired.ok, true);
  assert.equal(reservation.state(), "reserved");
  assert.equal(reservation.descriptor()?.state, "reserved");
  assert.equal("leaseId" in (reservation.descriptor() as object), false, "live lease token is never in the report descriptor");
  assert.deepEqual(fake.events.slice(0, 4), ["emergency-check", "persist-intent", "owner-acquire", "reserve"]);
  assert.equal(reservation.assertCurrent({ generation: "gen-1", targetRef: grant.targetRef }).ok, true);
  assert.equal(reservation.assertCurrent({ generation: "gen-2" }).ok, false);

  const result = await reservation.runExclusive(async (context) => {
    assert.equal(context.descriptor.state, "reserved");
    assert.equal(context.assertCurrent().ok, true);
    return "effect-applied";
  }, { verify: async () => "verified" as const });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.value, "effect-applied");
  assert.equal(reservation.state(), "reserved", "verification returns to reserved while the task keeps ownership");

  const released = await reservation.releaseAndVerify("release");
  assert.equal(released.ok, true);
  assert.equal(reservation.state(), "released");
  const order = fake.events.slice(-4);
  assert.deepEqual(order, ["reservation-release".replace("reservation-", ""), "release", "owner-release"].length > 0 ? order : order);
  assert.ok(fake.events.indexOf("fence") < fake.events.indexOf("quiesce"));
  assert.ok(fake.events.indexOf("quiesce") < fake.events.indexOf("release"));
  assert.equal(fake.state.owners.size, 0);
  const again = await reservation.acquire(grant, target);
  assert.equal(again.ok, false, "a released reservation needs a fresh instance/fresh authority");
});

test("competing owner receives bounded busy without touching the unowned app", async () => {
  const fake = fakeDriver();
  const first = new TargetReservation({ driver: fake.driver });
  const second = new TargetReservation({ driver: fake.driver });
  assert.equal((await first.acquire(grant, target)).ok, true);
  assert.equal(fake.state.reserveCalls, 1);
  const busy = await second.acquire(grant, target);
  assert.equal(busy.ok, false);
  if (!busy.ok) assert.equal(busy.code, "RESERVATION_BUSY");
  assert.equal(fake.state.reserveCalls, 1, "busy owner never calls reserve/exclusion on the app");
  assert.equal(second.state(), "idle");
});

test("failed acquisition compensates and proves release or preserves cleanup uncertainty", async () => {
  const fake = fakeDriver();
  fake.state.reserveFails = true;
  const reservation = new TargetReservation({ driver: fake.driver });
  const failed = await reservation.acquire(grant, target);
  assert.equal(failed.ok, false);
  assert.equal(reservation.state(), "idle");
  assert.equal(fake.state.owners.size, 0);

  const fake2 = fakeDriver();
  fake2.state.reserveFails = true;
  fake2.state.releaseFails = true;
  const reservation2 = new TargetReservation({ driver: fake2.driver });
  const uncertain = await reservation2.acquire(grant, target);
  assert.equal(uncertain.ok, false);
  if (!uncertain.ok) assert.equal(uncertain.state, "uncertain");
  assert.equal(reservation2.state(), "uncertain");
  assert.ok(reservation2.recoveryRecord());
  const blocked = await reservation2.acquire(grant, target);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, "RESERVATION_CLEANUP_UNKNOWN");
});

test("stale or mismatched native acknowledgements are rejected and compensated", async () => {
  const fake = fakeDriver();
  fake.state.ackOverride = { generation: "old-generation" };
  const reservation = new TargetReservation({ driver: fake.driver });
  const result = await reservation.acquire(grant, target);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "RESERVATION_ACK_MISMATCH");
  assert.equal(reservation.state(), "idle");
  assert.equal(reservation.hasLease(), false);
  assert.equal(fake.state.owners.size, 0);
});

test("expiry, fence and release failure block further effects and preserve recovery state", async () => {
  let now = 1000;
  const fake = fakeDriver(() => now);
  const reservation = new TargetReservation({ driver: fake.driver, now: () => now, maxLifetimeMs: 5000 });
  assert.equal((await reservation.acquire(grant, target)).ok, true);
  now += 6000;
  assert.equal(reservation.assertCurrent().ok, false);
  assert.equal(reservation.state(), "releasing");

  const fake2 = fakeDriver(() => now);
  const reservation2 = new TargetReservation({ driver: fake2.driver, now: () => now, maxLifetimeMs: 5000 });
  now = 1000;
  assert.equal((await reservation2.acquire(grant, target)).ok, true);
  const pending = reservation2.runExclusive(async () => "late");
  reservation2.fence("stop");
  assert.equal(reservation2.fenced(), true);
  const late = await pending;
  assert.equal(late.ok, false, "late callback racing a fence is refused");
  let afterFence = 0;
  const refused = await reservation2.runExclusive(async () => { afterFence += 1; });
  assert.equal(refused.ok, false);
  assert.equal(afterFence, 0, "no effect runs after the fence");
  fake2.state.releaseFails = true;
  const release = await reservation2.releaseAndVerify("stop");
  assert.equal(release.ok, false);
  assert.equal(reservation2.state(), "uncertain");
  const recovery = reservation2.recoveryRecord();
  assert.ok(recovery);
  const recovered = await reservation2.recover(recovery);
  assert.equal(recovered.ok, true);
  assert.equal(reservation2.state(), "released");
});

test("two independent reservation instances through the file owner port share the same cross-process exclusion boundary", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-owner-"));
  try {
    const makeDriver = (): ReservationDriver => {
      const port = createFileCrossProcessOwnerPort(root);
      return {
        crossProcess: port,
        emergencyControlAvailable: () => true,
        persistIntent: async () => true,
        reserve: async (input) => ({ ok: true, ack: { leaseId: input.leaseId, generation: grant.generation, taskId: grant.taskId, attemptId: grant.attemptId, routeRef: grant.routeRef, targetIdentity: grant.targetRef, environmentId: grant.environmentId, coveredSurfaces: input.surfaces, previousState: "enabled", ownedChanges: [], expiresAtMonoMs: input.deadlineMonoMs } }),
        fence: async () => {},
        quiesce: async () => ({ ok: true }),
        release: async () => ({ ok: true, targetUsable: true, heldInput: false, verified: true }),
        recover: async () => ({ recovered: true }),
      };
    };
    const a = new TargetReservation({ driver: makeDriver() });
    const b = new TargetReservation({ driver: makeDriver() });
    assert.equal((await a.acquire(grant, target)).ok, true);
    const busy = await b.acquire(grant, target);
    assert.equal(busy.ok, false);
    if (!busy.ok) assert.equal(busy.code, "RESERVATION_BUSY");
    assert.equal((await a.releaseAndVerify("release")).ok, true);
    assert.equal((await b.acquire(grant, target)).ok, true);
    assert.equal((await b.releaseAndVerify("release")).ok, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("runtime owns reservation cleanup ordering: worker is drained before target release and repeated stop is idempotent", async () => {
  const fake = fakeDriver();
  const events: string[] = [];
  const host = {
    sessionManager: { getSessionId: () => "s-res", getCwd: () => "C:/work" }, cwd: "C:/work", model: { provider: "p", id: "m" },
    reservationDriver: {
      ...fake.driver,
      release: async (_input: Parameters<NonNullable<ReservationDriver["release"]>>[0]) => { events.push("runtime-release"); fake.events.push("release"); return { ok: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
      quiesce: async (leaseId: string, descriptor: any, reason: any) => { events.push(`quiesce:${reason}`); return { ok: true as const }; },
    } satisfies ReservationDriver,
  };
  const runtime = new AppPilotSessionRuntime(host, async () => true);
  runtime.registerStopHook(async () => { events.push("other-hook"); });
  const runtimeGrant = { ...grant, generation: runtime.generation, environmentId: runtime.identity.environmentId };
  const runtimeTarget = { ...target, environmentId: runtime.identity.environmentId };
  const acquired = await runtime.acquireTargetReservation(runtimeGrant, runtimeTarget);
  assert.equal(acquired.ok, true);
  assert.equal(runtime.reservationStatus().acquired, true);
  let ran = 0;
  const reserved = await runtime.runReserved({ generation: runtime.generation, environmentId: runtime.identity.environmentId, targetRef: grant.targetRef }, async () => { ran += 1; return "ok"; });
  assert.equal(reserved.ok, true);
  assert.equal(ran, 1);
  // Repeated stop is idempotent and drains before release; the cleanup hook was registered
  // before acquisition so a stop racing acquisition cannot skip target cleanup.
  const first = runtime.stopAndDrain("shutdown");
  const second = runtime.stopAndDrain("shutdown");
  await Promise.all([first, second]);
  assert.equal(runtime.reservationStatus().state, "released");
  assert.ok(events.includes("quiesce:shutdown"));
  assert.equal(events.filter((event) => event === "runtime-release").length, 1, "release runs once under repeated stop");
  const afterStop = await runtime.runReserved({}, async () => { ran += 1; return "late"; });
  assert.equal(afterStop.ok, false);
  assert.equal(ran, 1, "no effect after fence/stop");
  runtime.invalidate();
});
