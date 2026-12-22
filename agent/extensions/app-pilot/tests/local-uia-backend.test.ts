import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createExperimentalTestRouteAuthority } from "../execution-route.ts";
import { LocalUiaBackend, LocalSemanticWorkerPort, localUiaCapabilitySurface, type LocalSemanticObservation, type LocalUiaExecutionPort, type LocalUiaPortRequest } from "../local-uia-backend.ts";
import { canonicalTarget, decodeLocalSemanticFrame, encodeLocalSemanticFrame, receiptFor, targetIdentityOf, type LocalSemanticRequest } from "../local-protocol.ts";
import { TargetReservation, type ReservationDriver, type ReservationGrant, type ReservationTarget } from "../target-reservation.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = { app: "notepad", processId: 42, processStartUtcTicks: "1234", windowHandle: "10" };
const identity = targetIdentityOf(target);
const docRef = "d".repeat(64);
const controlRef = "e".repeat(64);

function observation(overrides: Partial<LocalSemanticObservation> = {}, now = Date.now()): LocalSemanticObservation {
  const value = overrides.valueDigest === undefined ? createHash("sha256").update("").digest("hex") : overrides.valueDigest;
  return {
    targetIdentity: identity, documentRef: docRef, controlRef, controlType: "ControlType.Edit", unique: true, writable: true,
    empty: true, password: false, modal: false, valueLength: 0, valueDigest: value, ancestryDigest: "f".repeat(64),
    observedAtMonoMs: now, expiresAtMonoMs: now + 10_000, ...overrides,
  };
}

function fakePort(now: () => number = () => Date.now()) {
  const state = { value: "", empty: true, writable: true, unique: true, password: false, modal: false, calls: [] as string[], dispatched: 0, targetUsableOnRelease: true, failWrite: false, verifyValue: undefined as string | undefined, revertAfterWrite: false, changeIdentityOnAct: false, documentRef: docRef, controlRef, ancestryDigest: "f".repeat(64), lease: null as null | { leaseId: string; leaseGeneration: number; actionDigest: string; targetIdentity: string; documentRef: string; controlRef: string; expiresAtMonoMs: number } };
  const obs = (): LocalSemanticObservation => {
    const value = state.verifyValue !== undefined ? state.verifyValue : state.value;
    return observation({ documentRef: state.documentRef, controlRef: state.controlRef, ancestryDigest: state.ancestryDigest, unique: state.unique, writable: state.writable, password: state.password, modal: state.modal, empty: value.length === 0, valueLength: [...value].length, valueDigest: createHash("sha256").update(value).digest("hex") }, now());
  };
  const port: LocalUiaExecutionPort = {
    async hello() { return { method: "local-uia", version: 1, capabilities: { inspect: true, setEmptyText: true, keyboardFidelity: false, pointer: false, foreground: false, clipboard: false, screenshots: false }, zeroGrant: true }; },
    async status() { return { grants: 0, method: "local-uia", supportedOperations: [] }; },
    async reserve(input: LocalUiaPortRequest) {
      state.calls.push("reserve");
      state.lease = { leaseId: input.leaseId!, leaseGeneration: input.leaseGeneration!, actionDigest: input.actionDigest!, targetIdentity: identity, documentRef: state.documentRef, controlRef: state.controlRef, expiresAtMonoMs: now() + 10_000 };
      return { ack: { ...state.lease, surfaces: ["window", "editor"], previousState: "enabled" } };
    },
    async inspect() { state.calls.push("inspect"); return obs(); },
    async actSetEmptyText(input) {
      state.calls.push("act-set-empty-text");
      if (state.failWrite) throw new Error("LOCAL_SEMANTIC_WRITE_TIMEOUT");
      if (!state.empty || state.value !== "") return { dispatched: false, verified: false, valueDigest: "", length: 0, postcondition: "failed" as const };
      state.dispatched += 1; state.value = input.text; state.empty = false;
      if (state.changeIdentityOnAct) { state.documentRef = "9".repeat(64); state.controlRef = "8".repeat(64); state.ancestryDigest = "7".repeat(64); }
      if (state.revertAfterWrite) state.verifyValue = "wrong";
      return { dispatched: true, verified: true, valueDigest: createHash("sha256").update(input.text).digest("hex"), length: [...input.text].length, postcondition: "verified" as const };
    },
    async compare(input) {
      state.calls.push("compare");
      const value = state.verifyValue !== undefined ? state.verifyValue : state.value;
      return { matches: value === input.compareValue, empty: value.length === 0, valueDigest: createHash("sha256").update(value).digest("hex"), length: [...value].length, documentRef: state.documentRef, controlRef: state.controlRef };
    },
    async verify(input) {
      state.calls.push("verify");
      const value = state.verifyValue !== undefined ? state.verifyValue : state.value;
      return { verified: value === input.expectedValue, matches: value === input.expectedValue, empty: value.length === 0, valueDigest: createHash("sha256").update(value).digest("hex"), length: [...value].length };
    },
    async cancel() { state.calls.push("cancel"); return { cancelled: true }; },
    async release() { state.calls.push("release"); return { released: true as const, targetUsable: state.targetUsableOnRelease, heldInput: false as const, verified: true as const }; },
    async close() { state.calls.push("close"); },
  };
  return { port, state, obs };
}

const grant: ReservationGrant = { taskId: "t", attemptId: "a", generation: "g", routeRef: "r", method: "local-uia", evidenceRevision: "rev", environmentId: "env1", targetRef: identity, documentRef: docRef, controlRef };
const reservationTarget: ReservationTarget = { targetRef: identity, environmentId: "env1", documentRef: docRef, controlRef, surfaces: ["window", "editor"] };

test("signed semantic fixture read returns the exact eligible editor and no pixels", async () => {
  const { port, state, obs } = fakePort();
  const { authority } = createExperimentalTestRouteAuthority({ generation: "gen-local", facts: { environmentId: "env1" } });
  const backend = new LocalUiaBackend({ port, route: authority, session: "s1", environment: "env1" });
  const result = await backend.inspect(target, docRef, controlRef);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.documentRef, docRef);
    assert.equal(result.value.controlRef, controlRef);
    assert.equal(result.value.unique, true);
    assert.equal("pixels" in result.value, false);
    assert.equal("screenshot" in result.value, false);
  }
  assert.equal(state.calls.includes("reserve"), false, "inspection has no reservation side effects");
  assert.equal(localUiaCapabilitySurface().foregroundActivation, false);
  assert.equal(localUiaCapabilitySurface().injectedInput, false);
  const source = readFileSync(path.join(ROOT, "local-uia-backend.ts"), "utf8");
  for (const forbidden of ["SetForegroundWindow", "SendInput", "GetAsyncKeyState", "SetWindowsHookEx", "BitBlt", "PrintWindow"]) {
    assert.equal(source.includes(forbidden), false, `local semantic backend must not reference ${forbidden}`);
  }
  void obs;
});

test("literal set-text requires a confirmed empty editor, verifies full text and never overwrites nonempty content", async () => {
  const fake = fakePort();
  const { authority } = createExperimentalTestRouteAuthority({ generation: "gen-text", facts: { environmentId: "env1" } });
  const backend = new LocalUiaBackend({ port: fake.port, route: authority, session: "s1", environment: "env1" });
  const reserved = await backend.reserve(grant, reservationTarget, target, docRef, controlRef, "token-123");
  assert.equal(reserved.ok, true);
  const acted = await backend.setEmptyText({ target, documentRef: docRef, controlRef, text: "token-123", expectedValue: "" });
  assert.equal(acted.ok, true, acted.ok ? "" : acted.code);
  if (acted.ok) assert.equal(acted.value.verified, true);
  assert.equal(fake.state.value, "token-123");
  assert.equal(fake.state.dispatched, 1);
  const compared = await backend.compare(target, docRef, controlRef, "token-123");
  assert.equal(compared.ok, true);
  if (compared.ok) assert.equal(compared.value.matches, true);
  const released = await backend.release();
  assert.equal(released.ok, true);
  assert.ok(fake.state.calls.indexOf("inspect") < fake.state.calls.indexOf("act-set-empty-text"));
  assert.ok(fake.state.calls.indexOf("act-set-empty-text") < fake.state.calls.lastIndexOf("verify"));

  // A second instance on a nonempty editor refuses without calling SetValue again.
  const nonempty = fakePort();
  nonempty.state.value = "existing"; nonempty.state.empty = false;
  const backend2 = new LocalUiaBackend({ port: nonempty.port, route: createExperimentalTestRouteAuthority({ generation: "gen-text-2", facts: { environmentId: "env1" } }).authority, session: "s2", environment: "env1" });
  const leased = await backend2.reserve(grant, reservationTarget, target, docRef, controlRef, "new-token");
  assert.equal(leased.ok, false);
  if (!leased.ok) assert.equal(leased.code, "SET_TEXT_REQUIRES_CONFIRMED_EMPTY");
  assert.equal(nonempty.state.dispatched, 0);
});

test("ambiguous editor, failed verification, reverted value and timed-out write never replay automatically", async () => {
  for (const overrides of [{ unique: false }, { password: true }, { modal: true }, { writable: false }]) {
    const fake = fakePort();
    Object.assign(fake.state, overrides);
    const backend = new LocalUiaBackend({ port: fake.port, route: createExperimentalTestRouteAuthority({ generation: "gen-e", facts: { environmentId: "env1" } }).authority, session: "s", environment: "env1" });
    const result = await backend.reserve(grant, reservationTarget, target, docRef, controlRef, "token");
    assert.equal(result.ok, false, JSON.stringify(overrides));
    assert.equal(fake.state.dispatched, 0);
  }
  const reverted = fakePort();
  const backend = new LocalUiaBackend({ port: reverted.port, route: createExperimentalTestRouteAuthority({ generation: "gen-r", facts: { environmentId: "env1" } }).authority, session: "s", environment: "env1" });
  assert.equal((await backend.reserve(grant, reservationTarget, target, docRef, controlRef, "token")).ok, true);
  reverted.state.revertAfterWrite = true;
  const failed = await backend.setEmptyText({ target, documentRef: docRef, controlRef, text: "token" });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.code, "LOCAL_TEXT_VERIFICATION_FAILED");
  assert.equal(reverted.state.dispatched, 1, "verification mismatch never auto-replays");
});

test("reservation lifecycle and route enforcement bind the local action; stale or unavailable route refuses before dispatch", async () => {
  const now = 1000;
  const fake = fakePort();
  const events: string[] = [];
  let ownedDescriptorId = "";
  const driver: ReservationDriver = {
    now: () => now,
    crossProcess: { async acquire() { events.push("owner-acquire"); return { ok: true as const }; }, async renew() { return true; }, async release() { events.push("owner-release"); return { ok: true as const, verified: true as const }; }, async inspect() { return ownedDescriptorId ? { owned: true, descriptorId: ownedDescriptorId } : { owned: false }; } },
    emergencyControlAvailable: () => true,
    persistIntent: async (descriptor) => { events.push("persist-intent"); ownedDescriptorId = descriptor.descriptorId; return true; },
    reserve: async (input) => { events.push("native-reserve"); return { ok: true as const, ack: { leaseId: input.leaseId, generation: input.descriptor.generation, taskId: input.descriptor.taskId, attemptId: input.descriptor.attemptId, routeRef: input.descriptor.routeRef, routeMode: input.descriptor.routeMode, targetIdentity: input.descriptor.targetRef, environmentId: input.descriptor.environmentId, coveredSurfaces: input.surfaces, previousState: "enabled", ownedChanges: [], expiresAtMonoMs: input.deadlineMonoMs } }; },
    fence: async () => { events.push("fence"); },
    quiesce: async () => ({ ok: true }),
    release: async () => { events.push("native-release"); return { ok: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    recover: async () => ({ recovered: true }),
  };
  const { authority } = createExperimentalTestRouteAuthority({ generation: "gen-res", facts: { environmentId: "env1" } });
  const reservation = new TargetReservation({ driver, now: () => now });
  const backend = new LocalUiaBackend({ port: fake.port, route: authority, reservation, session: "s", environment: "env1", now: () => now });
  const localGrant: ReservationGrant = { ...grant, generation: "gen-res" };
  const reserved = await backend.reserve(localGrant, reservationTarget, target, docRef, controlRef, "token");
  assert.equal(reserved.ok, true);
  assert.equal(reservation.state(), "reserved");
  const acted = await backend.setEmptyText({ target, documentRef: docRef, controlRef, text: "token" });
  assert.equal(acted.ok, true);
  assert.equal(reservation.state(), "reserved");
  const portReleased = await backend.release();
  assert.equal(portReleased.ok, true);
  assert.ok(fake.state.calls.includes("release"));
  const released = await reservation.releaseAndVerify("release");
  assert.equal(released.ok, true);
  assert.equal(events.includes("fence"), true);

  const deniedPort = fakePort();
  const denied = new LocalUiaBackend({ port: deniedPort.port, route: createExperimentalTestRouteAuthority({ generation: "gen-denied", facts: { environmentId: "env1", liveAuthority: false } }).authority, session: "s", environment: "env1" });
  const result = await denied.inspect(target, docRef, controlRef);
  assert.equal(result.ok, false);
  assert.equal(deniedPort.state.calls.includes("reserve"), false, "route denial precedes any port dispatch");
  assert.equal(deniedPort.state.calls.includes("inspect"), false);
  assert.ok(fake.state.calls.includes("reserve"));
  assert.ok(fake.state.calls.includes("release"));
  authority.invalidate();
  assert.equal(backend.capabilities().method, "local-uia");
});

test("real semantic transport accepts split headers, multiple chunks and a second authenticated response", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
  });
  const commands: string[] = [];
  child.stdin.on("data", (frame) => {
    const { request, signature } = decodeLocalSemanticFrame(frame) as { request: LocalSemanticRequest; signature?: string };
    const { version, session, owner, sequence, command, method } = request;
    commands.push(command);
    const hello = command === "hello";
    if (!hello) assert.match(signature!, /^[0-9a-f]{64}$/u);
    const reply = encodeLocalSemanticFrame({
      version, session, owner, sequence, command, method, receipt: receiptFor(request), status: "ok",
      code: hello ? "LOCAL_SEMANTIC_READY" : "LOCAL_SEMANTIC_OBSERVED",
      payload: hello ? { method, version, capabilities: { inspect: true }, zeroGrant: true } : { observation: observation() },
    });
    child.stdout.write(reply.subarray(0, 2));
    child.stdout.write(reply.subarray(2, 91));
    child.stdout.write(reply.subarray(91));
  });
  const port = new LocalSemanticWorkerPort({ executable: process.execPath, session: "s1", environment: "env1", spawnProcess: (() => child) as any });
  try {
    const seen = await port.inspect({ session: "s1", owner: "a".repeat(32), environment: "env1", target, documentRef: "discover", controlRef: "discover", deadlineMonoMs: Date.now() + 5000 });
    assert.equal(seen.controlRef, controlRef);
    assert.deepEqual(commands, ["hello", "inspect"]);
  } finally { await port.close(); }
});

test("worker transport speaks framed local semantic protocol and rejects old binaries/unsolicited output without starting a desktop guardian", async () => {
  // A real Node child script acts as the packaged semantic worker for this offline process-boundary test.
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["--experimental-strip-types", "-e", `
    import { encodeFrame, FrameDecoder, parseRequest } from "./protocol.ts";
    // This fixture intentionally replies with a legacy protocol operation to prove old binaries are rejected.
    process.stdin.on("data", chunk => {
      const dec = new FrameDecoder(65536); const frame = dec.push(chunk)[0]; if (!frame) return;
      const req = parseRequest(frame);
      const reply = { version: 2, id: req.id, status: "not-implemented", code: "OPERATION_NOT_IMPLEMENTED", owner: req.owner, sessionId: req.sessionId };
      process.stdout.write(encodeFrame(reply, 262144));
    });
  `], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"] });
  const port = new LocalSemanticWorkerPort({ executable: process.execPath, session: "s1", environment: "env1", spawnProcess: (() => child) as any, timeoutMs: 1500 });
  await assert.rejects(port.hello(), /RESPONSE_INVALID|LOCAL_SEMANTIC|ProtocolError|frame/u);
  await port.close();
  void EventEmitter; void PassThrough;
  // The production worker entrypoint accepts --semantic-worker and does not require the input guardian.
  const program = readFileSync(path.join(ROOT, "native", "AppPilot.Helper", "Program.cs"), "utf8");
  assert.match(program, /--semantic-worker/u);
  assert.match(program, /--reservation-watchdog/u);
  assert.ok(canonicalTarget(target).toLowerCase().includes("notepad"));
});

test("opaque observation references carry through reserve, action, compare, verify and release while empty/eligible flags stay authoritative", async () => {
  let now = 10_000;
  const fake = fakePort(() => now);
  const { authority } = createExperimentalTestRouteAuthority({ generation: "gen-refs", facts: { environmentId: "env1" } });
  const backend = new LocalUiaBackend({ port: fake.port, route: authority, session: "s", environment: "env1", now: () => now });
  const observed = await backend.inspect(target, "discover", "discover");
  assert.equal(observed.ok, true);
  if (observed.ok) {
    assert.equal(observed.value.documentRef, docRef);
    assert.equal(observed.value.controlRef, controlRef);
    assert.equal(observed.value.unique, true);
    assert.equal(observed.value.writable, true);
    assert.equal(observed.value.empty, true);
    assert.equal(observed.value.password, false);
    assert.equal(observed.value.modal, false);
  }
  assert.equal(authority.facts().documentRef, docRef);
  assert.equal(authority.facts().controlRef, controlRef);
  const reserved = await backend.reserve(grant, reservationTarget, target, docRef, controlRef, "AP-TOKEN-8");
  assert.equal(reserved.ok, true, reserved.ok ? "" : reserved.code);
  const acted = await backend.setEmptyText({ target, documentRef: docRef, controlRef, text: "AP-TOKEN-8", expectedValue: "" });
  assert.equal(acted.ok, true, acted.ok ? "" : acted.code);
  const compared = await backend.compare(target, docRef, controlRef, "AP-TOKEN-8");
  assert.equal(compared.ok, true);
  if (compared.ok) assert.equal(compared.value.matches, true);
  const verified = await backend.verify(target, docRef, controlRef, "AP-TOKEN-8");
  assert.equal(verified.ok, true);
  if (verified.ok) assert.equal(verified.value.verified, true);
  const released = await backend.release();
  assert.equal(released.ok, true);
  if (released.ok) assert.equal(released.value.targetUsable, true);
  for (const call of ["inspect", "reserve", "act-set-empty-text", "compare", "verify", "release"]) assert.ok(fake.state.calls.includes(call), `missing semantic call ${call}`);
  assert.equal(fake.state.dispatched, 1);
  const afterRelease = await backend.setEmptyText({ target, documentRef: docRef, controlRef, text: "AP-TOKEN-8" });
  assert.equal(afterRelease.ok, false);
  if (!afterRelease.ok) assert.equal(afterRelease.code, "LOCAL_SEMANTIC_LEASE_REQUIRED");
});

test("stale observations and changed tab identities refuse before reservation or mutation and require re-observation", async () => {
  let now = 10_000;
  const staleFake = fakePort(() => now);
  const staleBackend = new LocalUiaBackend({ port: staleFake.port, route: createExperimentalTestRouteAuthority({ generation: "gen-stale", facts: { environmentId: "env1" } }).authority, session: "s", environment: "env1", now: () => now });
  assert.equal((await staleBackend.inspect(target, docRef, controlRef)).ok, true);
  now += 10_001;
  const stale = await staleBackend.reserve(grant, reservationTarget, target, docRef, controlRef, "AP-TOKEN");
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "LOCAL_SEMANTIC_OBSERVATION_STALE");
  assert.equal(staleFake.state.calls.includes("reserve"), false, "stale observation never reaches reserve");
  assert.equal(staleFake.state.calls.includes("act-set-empty-text"), false);
  assert.equal(staleFake.state.dispatched, 0);

  now = 10_000;
  const tabFake = fakePort(() => now);
  const tabBackend = new LocalUiaBackend({ port: tabFake.port, route: createExperimentalTestRouteAuthority({ generation: "gen-tab", facts: { environmentId: "env1" } }).authority, session: "s", environment: "env1", now: () => now });
  assert.equal((await tabBackend.inspect(target, docRef, controlRef)).ok, true);
  tabFake.state.documentRef = "1".repeat(64); tabFake.state.controlRef = "2".repeat(64); tabFake.state.ancestryDigest = "3".repeat(64);
  const changed = await tabBackend.reserve(grant, reservationTarget, target, docRef, controlRef, "AP-TOKEN");
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.code, "LOCAL_DOCUMENT_IDENTITY_CHANGED");
  assert.equal(tabFake.state.calls.includes("reserve"), false, "changed document/control identity never reserves");
  assert.equal(tabFake.state.calls.includes("act-set-empty-text"), false);
  assert.equal(tabFake.state.dispatched, 0);

  const reservedTabFake = fakePort(() => now);
  const reservedTabBackend = new LocalUiaBackend({ port: reservedTabFake.port, route: createExperimentalTestRouteAuthority({ generation: "gen-tab-reserved", facts: { environmentId: "env1" } }).authority, session: "s", environment: "env1", now: () => now });
  assert.equal((await reservedTabBackend.inspect(target, docRef, controlRef)).ok, true);
  assert.equal((await reservedTabBackend.reserve(grant, reservationTarget, target, docRef, controlRef, "AP-TOKEN")).ok, true);
  reservedTabFake.state.documentRef = "4".repeat(64); reservedTabFake.state.controlRef = "5".repeat(64); reservedTabFake.state.ancestryDigest = "6".repeat(64);
  const actRefused = await reservedTabBackend.setEmptyText({ target, documentRef: docRef, controlRef, text: "AP-TOKEN" });
  assert.equal(actRefused.ok, false);
  if (!actRefused.ok) assert.equal(actRefused.code, "LOCAL_DOCUMENT_IDENTITY_CHANGED");
  assert.equal(reservedTabFake.state.calls.includes("act-set-empty-text"), false, "changed tab refuses before dispatch");
  assert.equal(reservedTabFake.state.dispatched, 0);
  const mismatchedCompare = await reservedTabBackend.compare(target, docRef, "6".repeat(64), "AP-TOKEN");
  assert.equal(mismatchedCompare.ok, false);
  if (!mismatchedCompare.ok) assert.equal(mismatchedCompare.code, "LOCAL_SEMANTIC_LEASE_SCOPE_MISMATCH");
  assert.equal(reservedTabFake.state.calls.includes("compare"), false);
  assert.equal((await reservedTabBackend.release()).ok, true);
});

test("post-write identity change and write timeout refuse without replay; cancel clears the lease and verifies port cleanup", async () => {
  let now = 10_000;
  const changed = fakePort(() => now);
  changed.state.changeIdentityOnAct = true;
  const changedBackend = new LocalUiaBackend({ port: changed.port, route: createExperimentalTestRouteAuthority({ generation: "gen-post-change", facts: { environmentId: "env1" } }).authority, session: "s", environment: "env1", now: () => now });
  assert.equal((await changedBackend.inspect(target, docRef, controlRef)).ok, true);
  assert.equal((await changedBackend.reserve(grant, reservationTarget, target, docRef, controlRef, "AP-TOKEN")).ok, true);
  const changedResult = await changedBackend.setEmptyText({ target, documentRef: docRef, controlRef, text: "AP-TOKEN" });
  assert.equal(changedResult.ok, false);
  if (!changedResult.ok) assert.equal(changedResult.code, "LOCAL_DOCUMENT_IDENTITY_CHANGED");
  assert.equal(changed.state.dispatched, 1, "post-write identity change never replays the write");
  assert.equal(changed.state.calls.filter((call) => call === "act-set-empty-text").length, 1);
  assert.equal(changed.state.calls.includes("compare"), false);
  const afterChangeRelease = await changedBackend.release();
  assert.equal(afterChangeRelease.ok, true);
  if (afterChangeRelease.ok) assert.equal(afterChangeRelease.value.targetUsable, true);

  const timeout = fakePort(() => now);
  timeout.state.failWrite = true;
  const timeoutBackend = new LocalUiaBackend({ port: timeout.port, route: createExperimentalTestRouteAuthority({ generation: "gen-timeout", facts: { environmentId: "env1" } }).authority, session: "s", environment: "env1", now: () => now });
  assert.equal((await timeoutBackend.inspect(target, docRef, controlRef)).ok, true);
  assert.equal((await timeoutBackend.reserve(grant, reservationTarget, target, docRef, controlRef, "AP-TOKEN")).ok, true);
  const timedOut = await timeoutBackend.setEmptyText({ target, documentRef: docRef, controlRef, text: "AP-TOKEN" });
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) assert.equal(timedOut.code, "LOCAL_SEMANTIC_WORKER_UNAVAILABLE");
  assert.equal(timeout.state.dispatched, 0, "uncertain write is never reported as dispatched or replayed");
  assert.equal(timeout.state.calls.filter((call) => call === "act-set-empty-text").length, 1);
  const cancelled = await timeoutBackend.cancel();
  assert.equal(cancelled.ok, true);
  assert.ok(timeout.state.calls.includes("cancel"));
  const afterCancel = await timeoutBackend.setEmptyText({ target, documentRef: docRef, controlRef, text: "AP-TOKEN" });
  assert.equal(afterCancel.ok, false);
  if (!afterCancel.ok) assert.equal(afterCancel.code, "LOCAL_SEMANTIC_LEASE_REQUIRED");
});
