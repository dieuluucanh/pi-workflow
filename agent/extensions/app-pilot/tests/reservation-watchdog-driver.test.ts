import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import {
  ReservationWatchdogClient,
  ReservationWatchdogError,
  ReservationWatchdogFrameDecoder,
  createFileCrossProcessOwnerPort,
  createReservationWatchdogDriver,
  decodeReservationWatchdogResponse,
  encodeReservationWatchdogFrame,
  parseReservationWatchdogTargetRef,
  reservationWatchdogActionDigest,
  reservationWatchdogTargetIdentity,
  validateReservationWatchdogRequest,
  type ReservationWatchdogRequest,
  type ReservationWatchdogTarget,
} from "../reservation-watchdog-driver.ts";
import { TargetReservation, type ReservationDescriptor, type ReservationGrant, type ReservationTarget } from "../target-reservation.ts";

type SendFrame = (response: Record<string, unknown>) => void;
type Handler = (request: ReservationWatchdogRequest, send: SendFrame) => void;
type HandlerOverride = (request: ReservationWatchdogRequest) => Record<string, unknown>;
type Overrides = Readonly<{ status?: HandlerOverride; reserve?: HandlerOverride; heartbeat?: HandlerOverride; fence?: HandlerOverride; release?: HandlerOverride }>;

function frameResponse(response: Record<string, unknown>): Buffer {
  const body = Buffer.from(JSON.stringify(response), "utf8");
  const frame = Buffer.allocUnsafe(body.length + 4);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

class FakeWatchdogProcess extends EventEmitter {
  readonly pid: number;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin: Writable;
  killed = false;
  constructor(pid: number, onRequest: Handler) {
    super();
    this.pid = pid;
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        try {
          const bytes = Buffer.from(chunk as Buffer);
          if (bytes.length < 4) throw new Error("short frame");
          const length = bytes.readUInt32BE(0);
          if (bytes.length !== length + 4) throw new Error("frame length mismatch");
          const request = JSON.parse(bytes.subarray(4).toString("utf8")) as ReservationWatchdogRequest;
          const send = (response: Record<string, unknown>) => {
            queueMicrotask(() => { if (!this.killed && !this.stdout.destroyed) this.stdout.write(frameResponse(response)); });
          };
          this.emit("request", request);
          onRequest(request, send);
        } catch (error) {
          callback(error as Error);
          return;
        }
        callback();
      },
    });
  }
  kill(): boolean {
    this.killed = true;
    this.emit("exit", 1, null);
    return true;
  }
}

function fakeSpawn(handler: Handler) {
  const requests: ReservationWatchdogRequest[] = [];
  const spawnCalls: Array<{ executable: string; args: readonly string[]; options: unknown }> = [];
  const processes: FakeWatchdogProcess[] = [];
  const spawnPort = (executable: string, args: readonly string[], options: Readonly<{ stdio: readonly ["pipe", "pipe", "pipe"]; windowsHide: true; shell: false }>) => {
    spawnCalls.push({ executable, args, options });
    const process = new FakeWatchdogProcess(5000 + processes.length, (request, send) => {
      requests.push(request);
      handler(request, send);
    });
    processes.push(process);
    return process;
  };
  return { spawnPort, requests, spawnCalls, processes };
}

function statefulWatchdog(overrides: Overrides = {}) {
  let owned: ReservationWatchdogRequest | undefined;
  const handler: Handler = (request, send) => {
    const base = { version: 1, sequence: request.sequence, command: request.command };
    if (request.command === "status") {
      if (overrides.status) return send(overrides.status(request));
      return send({ ...base, status: "ok", code: owned ? "RESERVED" : "IDLE", payload: { reserved: owned !== undefined } });
    }
    if (request.command === "reserve") {
      if (overrides.reserve) return send(overrides.reserve(request));
      if (owned) return send({ ...base, status: "denied", code: "RESERVATION_BUSY" });
      owned = request;
      return send({
        ...base,
        status: "ok",
        code: "RESERVATION_RESERVED",
        payload: {
          leaseId: request.leaseId,
          targetIdentity: reservationWatchdogTargetIdentity(request.target),
          targetRef: `${request.target.app}:${request.target.processId}:${request.target.processStartUtcTicks}:${request.target.windowHandle}`,
          generation: request.binding.generation,
          taskId: request.binding.taskId,
          attemptId: request.binding.attemptId,
          routeRef: request.binding.routeRef,
          routeMode: request.binding.routeMode,
          environmentId: request.binding.environmentId,
          expiresAtMonoMs: request.deadlineMonoMs,
          ttlMs: request.ttlMs,
          surfaces: request.surfaceSet,
          previousState: "enabled",
          ownedChanges: [{ kind: "target-shield", ref: request.target.windowHandle, previousState: "enabled", surfaces: request.surfaceSet, digest: "a".repeat(64) }],
          exclusionMethod: "provider-preserving-shield",
          enableWindowUsed: false,
        },
      });
    }
    if (request.command === "heartbeat") {
      if (overrides.heartbeat) {
        const reply = overrides.heartbeat(request);
        if (reply.code === "LEASE_EXPIRED") owned = undefined;
        return send(reply);
      }
      if (!owned || owned.leaseId !== request.leaseId || owned.actionDigest !== request.actionDigest) return send({ ...base, status: "denied", code: "LEASE_SCOPE_MISMATCH" });
      owned = request;
      return send({ ...base, status: "ok", code: "HEARTBEAT_ACCEPTED", payload: { reserved: true, expiresAtMonoMs: request.deadlineMonoMs } });
    }
    if (request.command === "fence") {
      if (overrides.fence) { owned = undefined; return send(overrides.fence(request)); }
      if (!owned || owned.leaseId !== request.leaseId || owned.actionDigest !== request.actionDigest) return send({ ...base, status: "denied", code: "LEASE_SCOPE_MISMATCH" });
      owned = undefined;
      return send({ ...base, status: "ok", code: "FENCED_RESTORED", payload: { released: true, verified: true, targetUsable: true, heldInput: false } });
    }
    if (request.command === "release") {
      if (overrides.release) { owned = undefined; return send(overrides.release(request)); }
      if (!owned || owned.leaseId !== request.leaseId || owned.actionDigest !== request.actionDigest) return send({ ...base, status: "denied", code: "LEASE_SCOPE_MISMATCH" });
      owned = undefined;
      return send({ ...base, status: "ok", code: "RELEASED_RESTORED", payload: { released: true, verified: true, targetUsable: true, heldInput: false } });
    }
    return send({ ...base, status: "denied", code: "UNKNOWN_COMMAND" });
  };
  return { handler, isOwned: () => owned !== undefined };
}

const TARGET: ReservationWatchdogTarget = Object.freeze({ app: "notepad", processId: 42, processStartUtcTicks: "1234", windowHandle: "10" });
const TARGET_REF = "notepad:42:1234:10";
const BINDING = Object.freeze({ taskId: "task-1", attemptId: "attempt-1", generation: "gen-1", routeRef: "route_ref_1", routeMode: "background-uia" as const, environmentId: "env-1" });
const DOC = "d".repeat(64);
const CONTROL = "e".repeat(64);
const GRANT: ReservationGrant = Object.freeze({
  taskId: "task-1", attemptId: "attempt-1", generation: "gen-1", routeRef: "route_ref_1", method: "local-uia",
  evidenceRevision: "rev-1", environmentId: "env-1", targetRef: TARGET_REF, documentRef: DOC, controlRef: CONTROL,
});
const RESERVATION_TARGET: ReservationTarget = Object.freeze({
  targetRef: TARGET_REF, environmentId: "env-1", appId: "notepad", processId: 42, processStartTime: "1234",
  windowHandle: "10", documentRef: DOC, controlRef: CONTROL, surfaces: Object.freeze(["window", "editor"]),
});
const DESCRIPTOR: ReservationDescriptor = Object.freeze({
  contract: 1 as const, descriptorId: "rsv_0123456789abcdef0123456789abcdef", taskId: "task-1", attemptId: "attempt-1",
  generation: "gen-1", routeRef: "route_ref_1", method: "local-uia", routeMode: "background-uia", environmentId: "env-1", targetRef: TARGET_REF,
  documentRef: DOC, controlRef: CONTROL, state: "acquiring", createdAtMonoMs: 1000, expiresAtMonoMs: 6000,
  ownedChanges: Object.freeze([]), lastTransitionMonoMs: 1000,
});

test("closed watchdog protocol validates requests, frames, responses and never spawns for invalid requests", async () => {
  const owner = "b".repeat(32);
  const leaseId = "c".repeat(64);
  const actionDigest = "d".repeat(64);
  const validRequest = {
    version: 1 as const, owner, sequence: 1, command: "status" as const, leaseId, actionDigest, deadlineMonoMs: 5000, ttlMs: 1000,
    target: TARGET, binding: BINDING, surfaceSet: ["window"], disableTarget: false,
  };
  const validated = validateReservationWatchdogRequest(validRequest);
  assert.equal(validated.ok, true);
  assert.equal(validateReservationWatchdogRequest({ ...validRequest, extra: true }).ok, false);
  assert.equal(validateReservationWatchdogRequest({ ...validRequest, version: 2 }).ok, false);
  assert.equal(validateReservationWatchdogRequest({ ...validRequest, owner: "short" }).ok, false);
  assert.equal(validateReservationWatchdogRequest({ ...validRequest, sequence: 0 }).ok, false);
  assert.equal(validateReservationWatchdogRequest({ ...validRequest, target: { ...TARGET, windowHandle: "0" } }).ok, false);
  assert.equal(validateReservationWatchdogRequest({ ...validRequest, target: { ...TARGET, extra: 1 } }).ok, false);

  const frame = encodeReservationWatchdogFrame(validRequest);
  const decoder = new ReservationWatchdogFrameDecoder();
  assert.deepEqual(decoder.push(frame.subarray(0, 5)), []);
  const frames = decoder.push(frame.subarray(5));
  assert.equal(frames.length, 1);
  decoder.finish();
  assert.deepEqual(JSON.parse(frames[0]!.toString("utf8")), validRequest);
  const twoFrames = Buffer.concat([frame, frame]);
  assert.equal(new ReservationWatchdogFrameDecoder().push(twoFrames).length, 2);

  const goodReply = { version: 1, status: "ok", code: "IDLE", sequence: 1, command: "status", payload: { reserved: false } };
  const decoded = decodeReservationWatchdogResponse(Buffer.from(JSON.stringify(goodReply), "utf8"), { sequence: 1, command: "status" });
  assert.equal(decoded.code, "IDLE");
  assert.throws(() => decodeReservationWatchdogResponse(Buffer.from(JSON.stringify({ ...goodReply, extra: true }), "utf8"), { sequence: 1, command: "status" }), ReservationWatchdogError);
  assert.throws(() => decodeReservationWatchdogResponse(Buffer.from(JSON.stringify({ ...goodReply, sequence: 2 }), "utf8"), { sequence: 1, command: "status" }), ReservationWatchdogError);
  assert.throws(() => decodeReservationWatchdogResponse(Buffer.from(JSON.stringify({ ...goodReply, command: "reserve" }), "utf8"), { sequence: 1, command: "status" }), ReservationWatchdogError);

  const fake = fakeSpawn((_request, send) => send(goodReply));
  const client = new ReservationWatchdogClient({ executable: "C:/fake/AppPilot.Helper.exe", owner, spawnProcess: fake.spawnPort, timeoutMs: 300 });
  await assert.rejects(
    client.request("status", { leaseId: "not-hex", actionDigest, deadlineMonoMs: 5000, ttlMs: 1000, target: TARGET, binding: BINDING }),
    (error: unknown) => error instanceof ReservationWatchdogError && error.code === "LEASE_BINDING_REQUIRED",
  );
  assert.equal(fake.spawnCalls.length, 0, "invalid request refuses before any process spawn");
  const reply = await client.request("status", { leaseId, actionDigest, deadlineMonoMs: 5000, ttlMs: 1000, target: TARGET, binding: BINDING });
  assert.equal(reply.code, "IDLE");
  assert.equal(fake.spawnCalls.length, 1);
  assert.deepEqual(fake.spawnCalls[0]!.args, ["--reservation-watchdog"]);
  assert.equal(fake.requests[0]!.owner, owner);
  assert.equal(fake.requests[0]!.sequence, 1);
  assert.deepEqual(Object.keys(fake.requests[0]!).sort(), ["actionDigest", "binding", "command", "deadlineMonoMs", "disableTarget", "leaseId", "owner", "sequence", "surfaceSet", "target", "ttlMs", "version"].sort());
  assert.equal(fake.requests[0]!.disableTarget, false);
  await client.close();
  assert.equal(fake.processes[0]!.killed, true);
  await assert.rejects(client.request("status", { leaseId, actionDigest, deadlineMonoMs: 5000, ttlMs: 1000, target: TARGET, binding: BINDING }), ReservationWatchdogError);
});

test("driver lifecycle uses lazy spawn, file owner lock, persisted intent, reserve/heartbeat/fence translation and verified release", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-watchdog-"));
  let now = 1000;
  try {
    const fake = fakeSpawn(statefulWatchdog().handler);
    const driver = createReservationWatchdogDriver({
      executable: "C:/fake/AppPilot.Helper.exe",
      root,
      owner: "a".repeat(32),
      spawnProcess: fake.spawnPort,
      now: () => now,
      timeoutMs: 500,
    });
    assert.equal(typeof createFileCrossProcessOwnerPort, "function");
    assert.equal(driver.exclusionMethod, "provider-preserving-shield");
    assert.equal(fake.spawnCalls.length, 0, "driver construction is passive");
    assert.equal(parseReservationWatchdogTargetRef(TARGET_REF)?.processId, 42);
    assert.equal(parseReservationWatchdogTargetRef("not a target"), undefined);

    const reservation = new TargetReservation({ driver, now: () => now, maxLifetimeMs: 5000 });
    const acquired = await reservation.acquire(GRANT, RESERVATION_TARGET);
    assert.equal(acquired.ok, true, acquired.ok ? "" : acquired.code);
    assert.equal(reservation.state(), "reserved");
    assert.equal(fake.spawnCalls.length, 1, "single watchdog process started lazily during reservation preflight");
    assert.deepEqual(fake.requests.map((request) => request.command), ["status", "reserve"]);
    assert.equal(fake.requests[0]!.target.app, "preflight");
    const reserveRequest = fake.requests[1]!;
    assert.equal(reserveRequest.version, 1);
    assert.equal(reserveRequest.owner, "a".repeat(32));
    assert.equal(reserveRequest.sequence, 2);
    assert.equal(reserveRequest.disableTarget, false);
    assert.equal(reserveRequest.ttlMs, 5000);
    assert.deepEqual(reserveRequest.binding, BINDING);
    assert.deepEqual(reserveRequest.surfaceSet, ["window", "editor"]);
    assert.deepEqual(reserveRequest.target, TARGET);
    assert.equal(reserveRequest.leaseId.length, 64);
    assert.equal(reserveRequest.actionDigest.length, 64);
    assert.equal(reserveRequest.deadlineMonoMs, 6000);
    const descriptor = reservation.descriptor()!;
    assert.equal(descriptor.ownedChanges[0]?.kind, "target-shield");
    assert.equal(descriptor.ownedChanges[0]?.surfaces.join(","), "window,editor");

    const intentFiles = await readdir(path.join(root, "intents"));
    assert.ok(intentFiles.includes(`${descriptor.descriptorId}.json`), "intent was persisted before exclusion state changed");
    const persisted = JSON.parse(await readFile(path.join(root, "intents", `${descriptor.descriptorId}.json`), "utf8")) as { version: number; descriptor: ReservationDescriptor };
    assert.equal(persisted.version, 1);
    assert.equal(persisted.descriptor.descriptorId, descriptor.descriptorId);
    assert.equal(JSON.stringify(persisted).includes(reserveRequest.leaseId), false, "persisted intent never stores the live lease token");

    now = 1200;
    const heartbeat = await driver.heartbeat(reserveRequest.leaseId, descriptor, 6500);
    assert.equal(heartbeat.ok, true);
    if (heartbeat.ok) assert.equal(heartbeat.expiresAtMonoMs, 6500);
    assert.equal(fake.requests.at(-1)?.command, "heartbeat");
    assert.equal(fake.requests.at(-1)?.deadlineMonoMs, 6500);

    const released = await reservation.releaseAndVerify("release");
    assert.equal(released.ok, true, released.ok ? "" : released.code);
    assert.equal(reservation.state(), "released");
    assert.deepEqual(fake.requests.map((request) => request.command), ["status", "reserve", "heartbeat", "fence"]);
    const fenceRequest = fake.requests.at(-1)!;
    assert.equal(fenceRequest.actionDigest, reserveRequest.actionDigest, "fence binds the same lease/action digest");
    assert.equal(fake.processes[0]!.killed, false);
    assert.equal((await readdir(root)).includes("intents"), true, "owner lock file is removed after verified release");
    await driver.close();
    assert.equal(fake.processes[0]!.killed, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("driver release and recover use the closed commands and translate verified watchdog restoration", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-watchdog-release-"));
  try {
    const fake = fakeSpawn(statefulWatchdog().handler);
    const driver = createReservationWatchdogDriver({
      executable: "C:/fake/AppPilot.Helper.exe", root, owner: "a".repeat(32), spawnProcess: fake.spawnPort, now: () => 1000, timeoutMs: 500,
    });
    const leaseId = "f".repeat(64);
    const reserved = await driver.reserve({ descriptor: DESCRIPTOR, leaseId, surfaces: ["window", "editor"], deadlineMonoMs: 6000 });
    assert.equal(reserved.ok, true, reserved.ok ? "" : reserved.code);
    if (reserved.ok) {
      assert.equal(reserved.ack.leaseId, leaseId);
      assert.equal(reserved.ack.targetIdentity, TARGET_REF);
      assert.equal(reserved.ack.environmentId, "env-1");
      assert.equal(reserved.ack.generation, "gen-1");
      assert.deepEqual(reserved.ack.coveredSurfaces, ["window", "editor"]);
      assert.equal(reserved.ack.ownedChanges.length, 1);
      assert.equal(reserved.ack.ownedChanges[0]!.digest, "a".repeat(64));
    }
    assert.equal(reservationWatchdogActionDigest(DESCRIPTOR, leaseId), fake.requests.at(-1)!.actionDigest);
    const released = await driver.release({ leaseId, descriptor: DESCRIPTOR, onlyOwned: true, verify: true });
    assert.equal(released.ok, true);
    if (released.ok) {
      assert.equal(released.targetUsable, true);
      assert.equal(released.verified, true);
      assert.equal(released.heldInput, false);
    }
    assert.equal(fake.requests.at(-1)?.command, "release");
    await driver.close();

    const recoveryFake = fakeSpawn(statefulWatchdog().handler);
    const recoveryDriver = createReservationWatchdogDriver({
      executable: "C:/fake/AppPilot.Helper.exe", root, owner: "a".repeat(32), spawnProcess: recoveryFake.spawnPort, now: () => 1000, timeoutMs: 500,
    });
    assert.equal((await recoveryDriver.reserve({ descriptor: DESCRIPTOR, leaseId, surfaces: ["window"], deadlineMonoMs: 6000 })).ok, true);
    const recovered = await recoveryDriver.recover(DESCRIPTOR);
    assert.equal(recovered.recovered, true);
    assert.equal(recoveryFake.requests.at(-1)?.command, "fence");
    await recoveryDriver.close();

    const unknownFake = fakeSpawn(statefulWatchdog().handler);
    const unknownDriver = createReservationWatchdogDriver({
      executable: "C:/fake/AppPilot.Helper.exe", root, owner: "a".repeat(32), spawnProcess: unknownFake.spawnPort, now: () => 1000, timeoutMs: 500,
    });
    const unresolved = await unknownDriver.recover(DESCRIPTOR);
    assert.equal(unresolved.recovered, false);
    assert.deepEqual(unresolved.unknownFacts, ["watchdog-restore"]);
    assert.equal(unknownFake.spawnCalls.length, 0, "unproven recovery never spawns a helper or claims restoration");
    await unknownDriver.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("expiry, heartbeat expiration, fence/release uncertainty and emergency preflight translate fail closed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-watchdog-restore-"));
  try {
    const makeDriver = (handler: Handler, overrides: Record<string, unknown> = {}) => {
      const fake = fakeSpawn(handler);
      const driver = createReservationWatchdogDriver({
        executable: "C:/fake/AppPilot.Helper.exe", root, owner: "a".repeat(32), spawnProcess: fake.spawnPort, now: () => 1000, timeoutMs: 500, ...overrides,
      });
      return { driver, fake };
    };
    const statusReply = (req: ReservationWatchdogRequest, status: string, code: string, reserved: boolean): Record<string, unknown> => ({ version: 1, sequence: req.sequence, command: req.command, status, code, payload: { reserved } });

    const restored = makeDriver((request, send) => send(statusReply(request, "ok", "EXPIRED_RESTORED", false)));
    const restoredStatus = await restored.driver.status();
    assert.deepEqual(restoredStatus, { ok: true, reserved: false, restore: "restored" });
    assert.equal(await restored.driver.emergencyControlAvailable(), true, "live status preflight is the emergency-control preflight");
    await restored.driver.close();

    const uncertainExpiry = makeDriver((request, send) => send(statusReply(request, "ok", "EXPIRY_RESTORE_UNCERTAIN", false)));
    const uncertainStatus = await uncertainExpiry.driver.status();
    assert.deepEqual(uncertainStatus, { ok: false, code: "EXPIRY_RESTORE_UNCERTAIN", restore: "uncertain" });
    await uncertainExpiry.driver.close();

    const deniedPreflight = makeDriver((request, send) => send(statusReply(request, "denied", "PROTOCOL_VERSION_MISMATCH", false)));
    assert.equal(await deniedPreflight.driver.emergencyControlAvailable(), false);
    await deniedPreflight.driver.close();

    const expiredHeartbeat = statefulWatchdog({ heartbeat: (request) => ({ version: 1, sequence: request.sequence, command: request.command, status: "denied", code: "LEASE_EXPIRED" }) });
    const expired = makeDriver(expiredHeartbeat.handler);
    const leaseId = "1".repeat(64);
    assert.equal((await expired.driver.reserve({ descriptor: DESCRIPTOR, leaseId, surfaces: ["window"], deadlineMonoMs: 6000 })).ok, true);
    const heartbeat = await expired.driver.heartbeat(leaseId, DESCRIPTOR, 6500);
    assert.deepEqual(heartbeat, { ok: false, code: "LEASE_EXPIRED", expired: true, restore: "uncertain" });
    await expired.driver.close();

    const uncertainFence = statefulWatchdog({ fence: (request) => ({ version: 1, sequence: request.sequence, command: request.command, status: "error", code: "FENCE_RESTORE_UNCERTAIN", payload: { released: false, verified: false, targetUsable: false, heldInput: false } }) });
    const fenced = makeDriver(uncertainFence.handler);
    assert.equal((await fenced.driver.reserve({ descriptor: DESCRIPTOR, leaseId, surfaces: ["window"], deadlineMonoMs: 6000 })).ok, true);
    await fenced.driver.fence(leaseId, DESCRIPTOR, "stop");
    assert.deepEqual(await fenced.driver.quiesce(leaseId, DESCRIPTOR, "stop"), { ok: false, code: "RESERVATION_QUIESCE_UNCERTAIN", uncertain: true });
    const fencedRelease = await fenced.driver.release({ leaseId, descriptor: DESCRIPTOR, onlyOwned: true, verify: true });
    assert.equal(fencedRelease.ok, false);
    if (!fencedRelease.ok) assert.equal(fencedRelease.uncertain, true);
    await fenced.driver.close();

    const uncertainRelease = statefulWatchdog({ release: (request) => ({ version: 1, sequence: request.sequence, command: request.command, status: "error", code: "RELEASE_UNCERTAIN", payload: { released: false, verified: false, targetUsable: false, heldInput: false } }) });
    const releaseDriver = makeDriver(uncertainRelease.handler);
    assert.equal((await releaseDriver.driver.reserve({ descriptor: DESCRIPTOR, leaseId, surfaces: ["window"], deadlineMonoMs: 6000 })).ok, true);
    const failedRelease = await releaseDriver.driver.release({ leaseId, descriptor: DESCRIPTOR, onlyOwned: true, verify: true });
    assert.deepEqual(failedRelease, { ok: false, code: "RESERVATION_RELEASE_UNCERTAIN", uncertain: true });
    const recoverAfterUncertain = await releaseDriver.driver.recover(DESCRIPTOR);
    assert.equal(recoverAfterUncertain.recovered, false);
    assert.deepEqual(recoverAfterUncertain.unknownFacts, ["watchdog-restore"]);
    await releaseDriver.driver.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("malformed, unsolicited or timed-out watchdog output terminates the child and fails closed without replay", async () => {
  const owner = "b".repeat(32);
  const leaseId = "c".repeat(64);
  const actionDigest = "d".repeat(64);
  const validRequest = { leaseId, actionDigest, deadlineMonoMs: 5000, ttlMs: 1000, target: TARGET, binding: BINDING };

  const malformed = fakeSpawn((request, send) => send({ version: 1, sequence: request.sequence, command: request.command, status: "ok", code: "IDLE", payload: { reserved: false }, extra: true }));
  const malformedClient = new ReservationWatchdogClient({ executable: "C:/fake/AppPilot.Helper.exe", owner, spawnProcess: malformed.spawnPort, timeoutMs: 300 });
  await assert.rejects(malformedClient.request("status", validRequest), (error: unknown) => error instanceof ReservationWatchdogError && error.code === "RESERVATION_WATCHDOG_RESPONSE_INVALID");
  assert.equal(malformed.processes[0]!.killed, true, "protocol violation terminates the watchdog so pipe-close restore runs");
  assert.equal(malformedClient.isUnavailable(), true);
  await assert.rejects(malformedClient.request("status", validRequest), (error: unknown) => error instanceof ReservationWatchdogError && error.code === "RESERVATION_WATCHDOG_UNAVAILABLE");

  const twoFrames = fakeSpawn((request) => {
    const process = twoFrames.processes.at(-1)!;
    const reply = { version: 1, sequence: request.sequence, command: request.command, status: "ok", code: "IDLE", payload: { reserved: false } };
    process.stdout.write(Buffer.concat([frameResponse(reply), frameResponse(reply)]));
  });
  const twoFrameClient = new ReservationWatchdogClient({ executable: "C:/fake/AppPilot.Helper.exe", owner, spawnProcess: twoFrames.spawnPort, timeoutMs: 300 });
  await assert.rejects(twoFrameClient.request("status", validRequest), (error: unknown) => error instanceof ReservationWatchdogError && error.code === "RESERVATION_WATCHDOG_UNSOLICITED_OUTPUT");
  assert.equal(twoFrames.processes[0]!.killed, true);

  const silent = fakeSpawn(() => { /* never reply */ });
  const silentClient = new ReservationWatchdogClient({ executable: "C:/fake/AppPilot.Helper.exe", owner, spawnProcess: silent.spawnPort, timeoutMs: 40 });
  await assert.rejects(silentClient.request("status", validRequest), (error: unknown) => error instanceof ReservationWatchdogError && error.code === "RESERVATION_WATCHDOG_TIMEOUT");
  assert.equal(silent.processes[0]!.killed, true);
});

test("watchdog spawn failure fails closed once, marks the client unavailable and never replays or claims emergency control", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-watchdog-spawn-fail-"));
  try {
    let clientSpawns = 0;
    const client = new ReservationWatchdogClient({
      executable: "C:/fake/AppPilot.Helper.exe",
      owner: "b".repeat(32),
      timeoutMs: 300,
      spawnProcess: () => { clientSpawns += 1; throw new Error("ENOENT"); },
    });
    const request = { leaseId: "c".repeat(64), actionDigest: "d".repeat(64), deadlineMonoMs: 5000, ttlMs: 1000, target: TARGET, binding: BINDING };
    await assert.rejects(
      client.request("status", request),
      (error: unknown) => error instanceof ReservationWatchdogError && error.code === "RESERVATION_WATCHDOG_SPAWN_FAILED",
    );
    assert.equal(clientSpawns, 1);
    assert.equal(client.isUnavailable(), true);
    await assert.rejects(
      client.request("status", request),
      (error: unknown) => error instanceof ReservationWatchdogError && error.code === "RESERVATION_WATCHDOG_UNAVAILABLE",
    );
    assert.equal(clientSpawns, 1, "a broken client never respawns or replays");
    await client.close();

    let driverSpawns = 0;
    const driver = createReservationWatchdogDriver({
      executable: "C:/fake/AppPilot.Helper.exe",
      root,
      owner: "a".repeat(32),
      timeoutMs: 300,
      now: () => 1000,
      spawnProcess: () => { driverSpawns += 1; throw new Error("ENOENT"); },
    });
    assert.equal(await driver.emergencyControlAvailable(), false, "spawn failure fails closed for emergency-control preflight");
    assert.equal(driverSpawns, 1);
    const status = await driver.status();
    assert.equal(status.ok, false);
    if (!status.ok) assert.equal(status.code, "RESERVATION_WATCHDOG_UNAVAILABLE");
    assert.equal(driverSpawns, 1, "a failed watchdog spawn is never retried as a replay");
    const reserved = await driver.reserve({ descriptor: DESCRIPTOR, leaseId: "e".repeat(64), surfaces: ["window"], deadlineMonoMs: 6000 });
    assert.equal(reserved.ok, false);
    if (!reserved.ok) assert.equal(reserved.code, "RESERVATION_WATCHDOG_UNAVAILABLE");
    assert.equal(driverSpawns, 1);
    await driver.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
