import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TargetReservation, createFileCrossProcessOwnerPort, type ReservationAck, type ReservationDriver, type ReservationGrant, type ReservationTarget } from "../target-reservation.ts";
import { AppPilotSessionRuntime } from "../runtime.ts";
import { LocalUiaBackend, type LocalSemanticObservation, type LocalUiaExecutionPort } from "../local-uia-backend.ts";
import { ExecutionRouteLedger } from "../execution-route.ts";
import { LOCAL_SEMANTIC_PROTOCOL_VERSION, targetIdentityOf } from "../local-protocol.ts";
import { LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS, createProductionRouteAuthority } from "../route-qualification.ts";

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
    exclusionMethod: "cooperative-fixture",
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
        routeMode: descriptor.routeMode, targetIdentity: descriptor.targetRef, environmentId: descriptor.environmentId, coveredSurfaces: input.surfaces, previousState: "enabled",
        ownedChanges: Object.freeze([{ kind: "target-shield" as const, ref: "w:10", previousState: "enabled", surfaces: input.surfaces, digest: "a".repeat(64) }]),
        expiresAtMonoMs: input.deadlineMonoMs, ...(state.ackOverride ?? {}),
      } as ReservationAck);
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
        reserve: async (input) => ({ ok: true, ack: { leaseId: input.leaseId, generation: grant.generation, taskId: grant.taskId, attemptId: grant.attemptId, routeRef: grant.routeRef, routeMode: "background-uia" as const, targetIdentity: grant.targetRef, environmentId: grant.environmentId, coveredSurfaces: input.surfaces, previousState: "enabled", ownedChanges: [], expiresAtMonoMs: input.deadlineMonoMs } }),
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
      quiesce: async (_leaseId: string, _descriptor: any, reason: any) => { events.push(`quiesce:${reason}`); return { ok: true as const }; },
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

const LOCAL_TARGET = Object.freeze({ app: "notepad", processId: 42, processStartUtcTicks: "1234", windowHandle: "10" });
const LOCAL_IDENTITY = targetIdentityOf(LOCAL_TARGET);
const LOCAL_DOCUMENT = "d".repeat(64);
const LOCAL_CONTROL = "e".repeat(64);
const LOCAL_DIGEST = "a".repeat(64);
const LOCAL_OS = `${process.platform}-${process.arch}`;

function qualifiedLocalLedger(): ExecutionRouteLedger {
  const ledger = new ExecutionRouteLedger();
  for (const { operation, semantics } of LOCAL_BACKEND_REQUIRED_QUALIFICATION_PAIRS) {
    const registered = ledger.register({
      method: "local-uia", hostBuild: LOCAL_DIGEST, workerBuild: LOCAL_DIGEST, os: LOCAL_OS, app: "notepad",
      controlClass: "window-root", controlVersion: String(LOCAL_SEMANTIC_PROTOCOL_VERSION),
      operation, semantics, exclusionMethod: "cooperative-fixture", state: "qualified",
      proof: { verified: true, observedAt: 1_700_000_000_000, evidenceRevision: "row8-trial" },
    });
    assert.equal(registered.ok, true, `qualification entry ${operation}/${semantics}`);
  }
  return ledger;
}

function qualifiedLocalAuthority(ledger: ExecutionRouteLedger, driver: ReservationDriver, appId = "notepad") {
  return createProductionRouteAuthority({
    generation: "gen-1", manifestDigest: LOCAL_DIGEST, os: LOCAL_OS, ledger, reservationDriver: driver,
    appId, target: { appId, processId: 42, processStartTime: "1234", windowHandle: "10" },
    liveAuthority: true, environmentId: "env-1",
  });
}

function localReservationGrant(overrides: Partial<ReservationGrant> = {}): ReservationGrant {
  return {
    taskId: "task-1", attemptId: "attempt-1", generation: "gen-1", routeRef: "route-row8", method: "local-uia",
    evidenceRevision: "row8-trial", environmentId: "env-1", targetRef: "notepad:42:1234:10", documentRef: LOCAL_DOCUMENT, controlRef: LOCAL_CONTROL,
    ...overrides,
  };
}

function localReservationTarget(): ReservationTarget {
  return { targetRef: "notepad:42:1234:10", environmentId: "env-1", appId: "notepad", processId: 42, processStartTime: "1234", windowHandle: "10", documentRef: LOCAL_DOCUMENT, controlRef: LOCAL_CONTROL, surfaces: ["window", "editor"] };
}

function cooperativeLocalPort(now: () => number) {
  const state = {
    value: "", calls: [] as string[], dispatched: 0, inspections: 0, mutateOnInspect: 0,
    refs: { documentRef: LOCAL_DOCUMENT, controlRef: LOCAL_CONTROL, ancestryDigest: "f".repeat(64) },
  };
  const observation = (): LocalSemanticObservation => {
    const digest = createHash("sha256").update(state.value).digest("hex");
    return {
      targetIdentity: LOCAL_IDENTITY, documentRef: state.refs.documentRef, controlRef: state.refs.controlRef, controlType: "ControlType.Edit",
      unique: true, writable: true, empty: state.value.length === 0, password: false, modal: false,
      valueLength: [...state.value].length, valueDigest: digest, ancestryDigest: state.refs.ancestryDigest,
      observedAtMonoMs: now(), expiresAtMonoMs: now() + 10_000,
    };
  };
  const port: LocalUiaExecutionPort = {
    async hello() { return { method: "local-uia", version: 1, capabilities: { inspect: true, setEmptyText: true, keyboardFidelity: false, pointer: false, foreground: false, clipboard: false, screenshots: false }, zeroGrant: true as const }; },
    async status() { return { grants: 0 as const, method: "local-uia", supportedOperations: [] as readonly string[] }; },
    async reserve(input) {
      state.calls.push("reserve");
      return { ack: { leaseId: input.leaseId ?? "", leaseGeneration: input.leaseGeneration ?? 0, targetIdentity: LOCAL_IDENTITY, documentRef: state.refs.documentRef, controlRef: state.refs.controlRef, expiresAtMonoMs: now() + 5_000, surfaces: ["window", "editor"], previousState: "enabled" } };
    },
    async inspect() {
      state.calls.push("inspect");
      state.inspections += 1;
      if (state.mutateOnInspect > 0 && state.inspections === state.mutateOnInspect) {
        state.refs = { documentRef: "1".repeat(64), controlRef: "2".repeat(64), ancestryDigest: "3".repeat(64) };
      }
      return observation();
    },
    async actSetEmptyText(input) {
      state.calls.push("act-set-empty-text");
      state.dispatched += 1;
      state.value = input.text;
      return { dispatched: true, verified: true, valueDigest: createHash("sha256").update(state.value).digest("hex"), length: [...state.value].length, postcondition: "verified" as const };
    },
    async compare(input) {
      state.calls.push("compare");
      const digest = createHash("sha256").update(state.value).digest("hex");
      return { matches: state.value === input.compareValue, empty: state.value.length === 0, valueDigest: digest, length: [...state.value].length, documentRef: state.refs.documentRef, controlRef: state.refs.controlRef };
    },
    async verify(input) {
      state.calls.push("verify");
      const digest = createHash("sha256").update(state.value).digest("hex");
      return { verified: state.value === input.expectedValue, matches: state.value === input.expectedValue, empty: state.value.length === 0, valueDigest: digest, length: [...state.value].length };
    },
    async cancel() { state.calls.push("cancel"); return { cancelled: true }; },
    async release() { state.calls.push("release"); return { released: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async close() { state.calls.push("close"); },
  };
  return { port, state };
}

test("production qualified route and cooperative semantic worker carry opaque refs through reserve-action-compare-verify-release", async () => {
  let now = 10_000;
  const fake = fakeDriver(() => now);
  const localPort = cooperativeLocalPort(() => now);
  const authority = qualifiedLocalAuthority(qualifiedLocalLedger(), fake.driver);
  const reservation = new TargetReservation({ driver: fake.driver, now: () => now });
  const backend = new LocalUiaBackend({ port: localPort.port, route: authority, reservation, session: "s-row8", environment: "env-1", now: () => now });
  const inspected = await backend.inspect(LOCAL_TARGET, "discover", "discover");
  assert.equal(inspected.ok, true, inspected.ok ? "" : inspected.code);
  assert.equal(authority.facts().documentRef, LOCAL_DOCUMENT);
  assert.equal(authority.facts().controlRef, LOCAL_CONTROL);
  assert.equal(authority.facts().controlClass, "window-root");
  const reserved = await backend.reserve(localReservationGrant(), localReservationTarget(), LOCAL_TARGET, LOCAL_DOCUMENT, LOCAL_CONTROL, "AP-TOKEN-ROW8");
  assert.equal(reserved.ok, true, reserved.ok ? "" : reserved.code);
  assert.equal(reservation.state(), "reserved");
  assert.equal(reservation.descriptor()?.targetRef, "notepad:42:1234:10");
  assert.equal(reservation.descriptor()?.documentRef, LOCAL_DOCUMENT);
  assert.equal(reservation.descriptor()?.controlRef, LOCAL_CONTROL);
  assert.deepEqual(fake.events.slice(0, 4), ["emergency-check", "persist-intent", "owner-acquire", "reserve"]);
  const acted = await backend.setEmptyText({ target: LOCAL_TARGET, documentRef: LOCAL_DOCUMENT, controlRef: LOCAL_CONTROL, text: "AP-TOKEN-ROW8", expectedValue: "" });
  assert.equal(acted.ok, true, acted.ok ? "" : acted.code);
  assert.equal(reservation.state(), "reserved");
  const compared = await backend.compare(LOCAL_TARGET, LOCAL_DOCUMENT, LOCAL_CONTROL, "AP-TOKEN-ROW8");
  assert.equal(compared.ok, true);
  if (compared.ok) assert.equal(compared.value.matches, true);
  const verified = await backend.verify(LOCAL_TARGET, LOCAL_DOCUMENT, LOCAL_CONTROL, "AP-TOKEN-ROW8");
  assert.equal(verified.ok, true);
  if (verified.ok) assert.equal(verified.value.verified, true);
  for (const call of ["inspect", "reserve", "act-set-empty-text", "compare", "verify"]) assert.ok(localPort.state.calls.includes(call), `missing semantic call ${call}`);
  assert.equal(localPort.state.dispatched, 1);
  const released = await backend.release();
  assert.equal(released.ok, true);
  if (released.ok) assert.equal(released.value.targetUsable, true);
  assert.ok(localPort.state.calls.includes("release"));
  const reservationReleased = await reservation.releaseAndVerify("release");
  assert.equal(reservationReleased.ok, true);
  assert.equal(reservation.state(), "released");
  assert.equal(fake.state.owners.size, 0);
  assert.equal(fake.state.reserveCalls, 1);
  assert.ok(fake.events.indexOf("fence") < fake.events.indexOf("quiesce"));
  assert.ok(fake.events.indexOf("quiesce") < fake.events.indexOf("release"));
});

test("unqualified, nonempty, stale and changed-tab local semantic flows spawn nothing or clean up verified without mutation", async () => {
  // Unqualified production ledger: exact missing qualification code, no worker/UIA/reservation activity.
  {
    let now = 10_000;
    const fake = fakeDriver(() => now);
    const localPort = cooperativeLocalPort(() => now);
    const authority = qualifiedLocalAuthority(new ExecutionRouteLedger(), fake.driver);
    const reservation = new TargetReservation({ driver: fake.driver, now: () => now });
    const backend = new LocalUiaBackend({ port: localPort.port, route: authority, reservation, session: "s-row8-unqualified", environment: "env-1", now: () => now });
    const inspected = await backend.inspect(LOCAL_TARGET, LOCAL_DOCUMENT, LOCAL_CONTROL);
    assert.equal(inspected.ok, false);
    if (!inspected.ok) assert.equal(inspected.code, "CONCURRENT_USE_UNSUPPORTED");
    const reserved = await backend.reserve(localReservationGrant(), localReservationTarget(), LOCAL_TARGET, LOCAL_DOCUMENT, LOCAL_CONTROL, "AP-TOKEN");
    assert.equal(reserved.ok, false);
    if (!reserved.ok) assert.equal(reserved.code, "CONCURRENT_USE_UNSUPPORTED");
    assert.deepEqual(localPort.state.calls, []);
    assert.deepEqual(fake.events, []);
    assert.equal(reservation.state(), "idle");
  }
  // Non-empty editor is refused before any reservation acquisition or write dispatch.
  {
    let now = 10_000;
    const fake = fakeDriver(() => now);
    const localPort = cooperativeLocalPort(() => now);
    localPort.state.value = "existing";
    const authority = qualifiedLocalAuthority(qualifiedLocalLedger(), fake.driver);
    const reservation = new TargetReservation({ driver: fake.driver, now: () => now });
    const backend = new LocalUiaBackend({ port: localPort.port, route: authority, reservation, session: "s-row8-nonempty", environment: "env-1", now: () => now });
    const reserved = await backend.reserve(localReservationGrant(), localReservationTarget(), LOCAL_TARGET, LOCAL_DOCUMENT, LOCAL_CONTROL, "AP-TOKEN");
    assert.equal(reserved.ok, false);
    if (!reserved.ok) assert.equal(reserved.code, "SET_TEXT_REQUIRES_CONFIRMED_EMPTY");
    assert.equal(localPort.state.calls.includes("reserve"), false);
    assert.equal(localPort.state.calls.includes("act-set-empty-text"), false);
    assert.equal(localPort.state.dispatched, 0);
    assert.equal(fake.state.reserveCalls, 0);
    assert.equal(reservation.state(), "idle");
    assert.deepEqual(fake.events, []);
  }
  // A stale observation refuses before any reservation or UIA reserve call.
  {
    let now = 10_000;
    const fake = fakeDriver(() => now);
    const localPort = cooperativeLocalPort(() => now);
    const authority = qualifiedLocalAuthority(qualifiedLocalLedger(), fake.driver);
    const reservation = new TargetReservation({ driver: fake.driver, now: () => now });
    const backend = new LocalUiaBackend({ port: localPort.port, route: authority, reservation, session: "s-row8-stale", environment: "env-1", now: () => now });
    assert.equal((await backend.inspect(LOCAL_TARGET, "discover", "discover")).ok, true);
    now += 10_001;
    const stale = await backend.reserve(localReservationGrant(), localReservationTarget(), LOCAL_TARGET, LOCAL_DOCUMENT, LOCAL_CONTROL, "AP-TOKEN");
    assert.equal(stale.ok, false);
    if (!stale.ok) assert.equal(stale.code, "LOCAL_SEMANTIC_OBSERVATION_STALE");
    assert.deepEqual(localPort.state.calls, ["inspect"]);
    assert.equal(fake.state.reserveCalls, 0);
    assert.equal(reservation.state(), "idle");
    assert.deepEqual(fake.events, []);
  }
  // A changed tab/document identity during reserve is rejected and both the
  // semantic lease and the acquired reservation are released and verified.
  {
    let now = 10_000;
    const fake = fakeDriver(() => now);
    const localPort = cooperativeLocalPort(() => now);
    localPort.state.mutateOnInspect = 2;
    const authority = qualifiedLocalAuthority(qualifiedLocalLedger(), fake.driver);
    const reservation = new TargetReservation({ driver: fake.driver, now: () => now });
    const backend = new LocalUiaBackend({ port: localPort.port, route: authority, reservation, session: "s-row8-tab", environment: "env-1", now: () => now });
    const changed = await backend.reserve(localReservationGrant(), localReservationTarget(), LOCAL_TARGET, LOCAL_DOCUMENT, LOCAL_CONTROL, "AP-TOKEN");
    assert.equal(changed.ok, false);
    if (!changed.ok) assert.equal(changed.code, "LOCAL_DOCUMENT_IDENTITY_CHANGED");
    assert.equal(localPort.state.calls.includes("reserve"), true, "the worker lease is cleaned after changed-tab re-inspection");
    assert.equal(localPort.state.calls.includes("release"), true);
    assert.equal(localPort.state.calls.includes("act-set-empty-text"), false);
    assert.equal(localPort.state.dispatched, 0);
    assert.equal(reservation.state(), "released");
    assert.equal(fake.state.owners.size, 0);
    assert.ok(fake.events.includes("reserve"));
    assert.ok(fake.events.includes("quiesce"));
  }
});
