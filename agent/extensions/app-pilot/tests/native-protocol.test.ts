import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AppPilotClient, encodeFrame, FrameDecoder, GUARDIAN_START_DEADLINE_MS, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, parseRequest, startupRefusalGuidance } from "../protocol.ts";
import { buildNative } from "../native-build.ts";
import { NativeGuardianClient } from "../native-guardian-client.ts";
import { NativeGrantWireVerifier, type NativeGrantWire } from "../native-grant-wire.ts";
import { decodeGuardianReply, decodeInputFrameProbe, NATIVE_PROTOCOL_VERSION, type GrantInitialization, type GuardianArm } from "../native-wire.ts";

const req = (overrides: Record<string, unknown> = {}) => ({ version: NATIVE_PROTOCOL_VERSION, id: "id_1", operation: "status", sessionId: "session", owner: "a".repeat(64), ...overrides });
const requestBytes = (value: unknown) => { const frame = encodeFrame(value); return frame.subarray(4); };

test("bounded length-prefix framing handles split, coalesced, boundary, malformed, oversized and truncated frames", () => {
  const one = encodeFrame(req(), MAX_REQUEST_BYTES);
  const decoder = new FrameDecoder(MAX_REQUEST_BYTES);
  assert.deepEqual(decoder.push(one.subarray(0, 2)), []);
  assert.equal(JSON.parse(decoder.push(one.subarray(2))[0].toString()).id, "id_1");
  assert.equal(new FrameDecoder(MAX_REQUEST_BYTES).push(Buffer.concat([one, one])).length, 2);
  assert.throws(() => encodeFrame("x".repeat(MAX_REQUEST_BYTES), MAX_REQUEST_BYTES), /frame size/);
  const huge = Buffer.alloc(4); huge.writeUInt32BE(MAX_REQUEST_BYTES + 1);
  assert.throws(() => new FrameDecoder(MAX_REQUEST_BYTES).push(huge), /invalid frame length/);
  const partial = new FrameDecoder(MAX_REQUEST_BYTES); partial.push(one.subarray(0, 5)); assert.throws(() => partial.finish(), /truncated/);
  assert.throws(() => parseRequest(Buffer.from("{")), /malformed JSON/);
  assert.throws(() => parseRequest(requestBytes(req({ extra: true }))), /unknown request field/);
  assert.throws(() => encodeFrame("x".repeat(MAX_RESPONSE_BYTES), MAX_RESPONSE_BYTES - 1), /frame size/);
});

test("closed protocol enums and version/session/owner mismatches fail closed", () => {
  assert.throws(() => parseRequest(requestBytes(req({ operation: "run" }))), /invalid request/);
  assert.throws(() => parseRequest(requestBytes(req({ version: 1 }))), /invalid request/);
  assert.throws(() => parseRequest(requestBytes(req({ owner: "bad" }))), /invalid request/);
});

class FakeChild extends EventEmitter {
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough(); pid = 4321; killed = false;
  stdio = [this.stdin, this.stdout, this.stderr];
  grantVerifier: NativeGrantWireVerifier | undefined;
  readonly operations: string[] = [];
  constructor(mode: "normal" | "silent" | "owner-mismatch" | "session-mismatch" | "version-mismatch" | "extra-response-field" | "eof" | "late" | "oversized" | "hang-observe" = "normal") {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      if (mode === "silent") return;
      if (mode === "eof") { this.stdout.end(); return; }
      const decoder = new FrameDecoder(MAX_REQUEST_BYTES);
      const message = parseRequest(decoder.push(chunk)[0]);
      this.operations.push(message.operation);
      if (mode === "oversized") { this.stdout.write(Buffer.alloc(MAX_RESPONSE_BYTES + 5)); return; }
      if (mode === "hang-observe" && message.operation !== "handshake") return;
      const answer = { version: mode === "version-mismatch" ? 1 : NATIVE_PROTOCOL_VERSION, id: message.id, owner: mode === "owner-mismatch" ? "b".repeat(64) : message.owner, sessionId: mode === "session-mismatch" ? "other-session" : message.sessionId, ...(mode === "extra-response-field" ? { Status: "ok" } : {}) };
      const reply = (value: Record<string, unknown>) => this.stdout.write(encodeFrame({ ...answer, ...value }, MAX_RESPONSE_BYTES));
      if (message.operation === "grant-init") {
        const init = message.payload as GrantInitialization, key = Buffer.from(init.key, "hex");
        this.grantVerifier = new NativeGrantWireVerifier(key, init); key.fill(0);
        reply({ status: "ok", code: "GRANT_CHANNEL_READY" }); return;
      }
      if (message.operation === "grant-admission") {
        const envelope = message.payload as { message: NativeGrantWire; signature: string; guardianArm?: GuardianArm };
        const accepted = this.grantVerifier?.accept(envelope.message, envelope.signature);
        reply({ status: "denied", code: accepted ? "SIGNATURE_ADMITTED_NOT_AUTHORIZED" : "AUTHENTICATED_GRANT_REJECTED", admission: {
          kind: envelope.message.purpose === "input" ? "input" : "observation", outcome: "refused",
          consumedSequence: accepted ? envelope.message.sequence : null, stagedGuardianSequence: accepted ? envelope.guardianArm?.sequence ?? null : null } }); return;
      }
      const send = () => {
        if (message.operation === "handshake") return reply({ status: "ok", code: "HANDSHAKE_OK", payload: { workerStartUtcTicks: "9223372036854775807" } });
        if (message.operation === "status") return reply({ status: "ok", code: "ZERO_GRANT_SKELETON", payload: { grants: 0, supportedOperations: [] } });
        return reply({ status: "not-implemented", code: "OPERATION_NOT_IMPLEMENTED" });
      };
      if (mode === "late") setTimeout(send, 40); else send();
    });
  }
  kill() { this.killed = true; this.emit("exit", 0); return true; }
}

const fakeSpawn = (child: FakeChild) => (() => child) as any;
class FakeGuardianChild extends EventEmitter {
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough(); pid = 9876; killed = false;
  readonly mismatch: boolean;
  readonly badSequence: boolean;
  readonly silentArm: boolean;
  readonly dieOnArm: boolean;
  readonly lateArm: boolean;
  readonly badContext: boolean;
  readonly readyFault: string;
  onControl?: (command: string) => void;
  constructor(mismatch = false, badSequence = false, silentArm = false, dieOnArm = false, lateArm = false, badContext = false, readyFault = "") {
    super(); this.mismatch = mismatch; this.badSequence = badSequence; this.silentArm = silentArm; this.dieOnArm = dieOnArm; this.lateArm = lateArm; this.badContext = badContext; this.readyFault = readyFault;
    this.stdin.on("data", (frame: Buffer) => {
      const length = frame.readUInt32BE(0); const control = JSON.parse(frame.subarray(4, 4 + length).toString());
      this.onControl?.(control.command);
      const base = { version: this.mismatch ? 1 : NATIVE_PROTOCOL_VERSION, owner: control.owner, session: control.session, generation: control.generation };
      const send = (reply: Record<string, unknown>) => this.stdout.write(encodeFrame({ ...base, ...reply }, 4096));
      if (control.command === "arm") {
        assert.equal(control.ownerStartUtcTicks, "0");
        assert.equal(typeof control.workerStartUtcTicks, "string");
        if (this.readyFault === "registration") { send({ status: "error", code: "EMERGENCY_HOTKEY_REGISTRATION_FAILED" }); return; }
        if (this.readyFault === "baseline") { send({ status: "error", code: "GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT_11_12" }); return; }
        send({ status: "ready", code: "GUARDIAN_READY", generation: this.readyFault === "generation" ? control.generation + 1 : control.generation,
          tag: this.readyFault === "tag" ? "bad" : "0123456789abcdef", guardianPid: this.readyFault === "pid" ? this.pid + 1 : this.pid,
          guardianStartUtcTicks: this.readyFault === "start" ? "0" : "638999999999999999", ownerStartUtcTicks: "638999999999999991",
          workerStartUtcTicks: this.readyFault === "worker" ? "638999999999999990" : control.workerStartUtcTicks });
        return;
      }
      assert.equal(control.ownerStartUtcTicks, "638999999999999991");
      if (control.command === "arm-sequence") {
        if (this.silentArm) return;
        if (this.dieOnArm) { this.stdout.end(); this.emit("exit", 1); return; }
        const arm = () => send({ status: "armed", code: "INPUT_ARMED", consumedSequence: this.badSequence ? control.sequence + 1 : control.sequence,
          action: this.badContext ? "drag" : control.action, frameId: control.frameId, grantSequence: control.grantSequence, payloadDigest: control.payloadDigest });
        if (this.lateArm) setTimeout(arm, 40); else arm();
      } else if (control.command === "heartbeat") send({ status: "alive", code: "GUARDIAN_HEARTBEAT" });
      else send({ status: "stopped", code: "CLEANUP_COMPLETE", held: 0 });
    });
  }
  kill() { this.killed = true; this.emit("exit", 0); return true; }
}
const startGuardian = (session: string, owner: string, generation: number, child: FakeGuardianChild) => NativeGuardianClient.start("helper.exe", session, owner, 4321, "9223372036854775807", generation, 100, (() => child) as any, "win32", "x64");

test("client handshake binds owner/session, rejects mismatch, honors deadline, and cleans up", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-proto-")); const helper = path.join(dir, "helper.exe");
  try {
    const { writeFile } = await import("node:fs/promises"); await writeFile(helper, "MZ fake transport placeholder");
    const child = new FakeChild();
    const client = await AppPilotClient.start({ executable: helper, sessionId: "s-1", platform: "win32", arch: "x64", spawnProcess: fakeSpawn(child) });
    assert.equal(client.processId, 4321);
    const status = await client.request("status"); assert.equal(status.code, "ZERO_GRANT_SKELETON");
    client.close(); assert.equal(child.killed, true); assert.equal(child.stdin.destroyed, true); assert.equal(child.stdout.destroyed, true);
    for (const mode of ["owner-mismatch", "session-mismatch", "version-mismatch", "extra-response-field"] as const) {
      await assert.rejects(AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", spawnProcess: fakeSpawn(new FakeChild(mode)) }), /handshake.*mismatch|invalid helper response/);
    }
    const eof = new FakeChild("eof");
    await assert.rejects(AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", spawnProcess: fakeSpawn(eof) }), /closed stdout/);
    assert.equal(eof.killed, true);
    const silent = new FakeChild("silent");
    await assert.rejects(AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", deadlineMs: 10, spawnProcess: fakeSpawn(silent) }), /deadline/);
    assert.equal(silent.killed, true);
    const late = new FakeChild("late");
    await assert.rejects(AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", deadlineMs: 10, spawnProcess: fakeSpawn(late) }), /deadline/);
    assert.equal(late.killed, true, "deadline terminates the owned helper process");
    assert.equal(late.stdout.listenerCount("data"), 0, "late completion listener is discarded");
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(late.stdout.listenerCount("data"), 0, "late frame cannot be accepted after timeout");
    const alreadyCancelled = new AbortController(); alreadyCancelled.abort();
    await assert.rejects(AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", signal: alreadyCancelled.signal }), /cancelled/);
    const oversized = new FakeChild("oversized");
    await assert.rejects(AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", spawnProcess: fakeSpawn(oversized) }), /frame limit/);
    assert.equal(oversized.killed, true, "malformed/oversized worker output terminates the helper");
    const hanging = new FakeChild("hang-observe");
    const supervised = await AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", deadlineMs: 1000, spawnProcess: fakeSpawn(hanging) });
    const observationAbort = new AbortController();
    const observation = supervised.request("observe", { target: "approved-fixture" }, observationAbort.signal);
    setTimeout(() => observationAbort.abort(), 10);
    await assert.rejects(observation, /cancelled/);
    assert.equal(hanging.killed, true, "cancelled observation terminates its isolated helper");
    assert.equal(hanging.stdout.listenerCount("data"), 0, "cancellation releases response listeners");
    const hungBackend = new FakeChild("hang-observe");
    const deadlineClient = await AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", deadlineMs: 15, spawnProcess: fakeSpawn(hungBackend) });
    await assert.rejects(deadlineClient.request("capture", { target: "approved-fixture" }), /deadline/);
    assert.equal(hungBackend.killed, true, "hard observation deadline kills the helper, not just the awaiting promise");
    assert.equal(hungBackend.stdout.listenerCount("data"), 0, "deadline releases response listeners");
    const controller = new AbortController(); controller.abort();
    await assert.rejects(AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", signal: controller.signal }), /cancelled/);
    await assert.rejects(AppPilotClient.start({ executable: helper, sessionId: "s", platform: "linux", arch: "x64" }), /Windows x64/);
    await assert.rejects(AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "arm64" }), /Windows x64/);
    await assert.rejects(AppPilotClient.start({ executable: path.join(dir, "missing.exe"), sessionId: "s", platform: "win32", arch: "x64" }), /outside the trusted package asset location/);
    const corrupt = path.join(dir, "corrupt.exe"); await writeFile(corrupt, "not a PE file");
    await assert.rejects(AppPilotClient.start({ executable: corrupt, sessionId: "s", platform: "win32", arch: "x64" }), /outside the trusted package asset location/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("private native grant initialization and signed admission bind owner/task/worker and reject replay", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-auth-")); const helper = path.join(dir, "helper.exe");
  try {
    const { writeFile } = await import("node:fs/promises"); await writeFile(helper, "MZ fake");
    const child = new FakeChild();
    const client = await AppPilotClient.start({ executable: helper, sessionId: "session-a", platform: "win32", arch: "x64", spawnProcess: fakeSpawn(child) });
    const task = { rootId: "root", taskId: "task", attemptId: "attempt", sessionId: "session-a", environmentId: "env" };
    await client.initializeGrantChannel(task, "generation-a");
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(child.grantVerifier, "owner/session-bound framed init request initialized native session verifier");
    assert.equal(child.stdio.length, 3, "worker transport uses only owned stdin/stdout/stderr, no assumed extra descriptor slots");
    const wire: NativeGrantWire = { version: 2, session: "session-a", task: "task", attempt: "attempt", environment: "env", generation: "generation-a", workerPid: 4321, workerStartUtcTicks: "9223372036854775807", app: "app", processId: 42, processStartUtcTicks: "9223372036854775806", provider: "p", model: "m", purpose: "discovery", operation: "observe", windowHandle: "0", frameId: "", frame: "frame", x: 0, y: 0, width: 0, height: 0, dpiX: 0, dpiY: 0, capturedAtUtcTicks: "0", payload: "{}", payloadDigest: "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a", nonce: "0123456789abcdef0123456789abcdef", sequence: 1, issuedAtMs: Date.now(), expiresAtMs: Date.now() + 5000 };
    const admitted = await client.submitAuthenticatedGrant(wire);
    assert.equal(admitted.code, "SIGNATURE_ADMITTED_NOT_AUTHORIZED");
    await assert.rejects(client.submitAuthenticatedGrant(wire), /identity or sequence mismatch/, "issuer refuses replay before transport");
    const wrong = { ...wire, sequence: 2, generation: "other" };
    await assert.rejects(client.submitAuthenticatedGrant(wrong), /identity or sequence mismatch/);
    client.invalidateGrantChannel(); assert.equal(child.killed, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("input grant admission orders real guardian READY/ARM acknowledgement before authenticated helper submission", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-arm-order-")); const helper = path.join(dir, "helper.exe");
  try {
    const { writeFile } = await import("node:fs/promises"); await writeFile(helper, "MZ fake");
    const order: string[] = [], child = new FakeChild(), guardianChild = new FakeGuardianChild();
    guardianChild.onControl = command => order.push(`guardian:${command}`);
    const controller = await startGuardian("session-a", "a".repeat(64), 11, guardianChild);
    const guardian = { isReady: controller.isReady.bind(controller), generation: controller.generation, injectionTag: controller.injectionTag, armSequence: controller.armSequence.bind(controller), prepareStop: controller.prepareStop.bind(controller) };
    const originalOperation = child.operations.push.bind(child.operations);
    child.operations.push = ((...items: string[]) => { for (const item of items) order.push(`worker:${item}`); return originalOperation(...items); }) as typeof child.operations.push;
    const client = await AppPilotClient.start({ executable: helper, sessionId: "session-a", platform: "win32", arch: "x64", spawnProcess: fakeSpawn(child), cleanupGuardian: guardian });
    // Real NativeGuardianClient framing/controller and real AppPilotClient signed grant path are exercised; OS processes are injected fakes.
    const task = { rootId: "root", taskId: "task", attemptId: "attempt", sessionId: "session-a", environmentId: "env" };
    await client.initializeGrantChannel(task, "generation-a");
    const base: NativeGrantWire = { version: 2, session: "session-a", task: "task", attempt: "attempt", environment: "env", generation: "generation-a", workerPid: 4321, workerStartUtcTicks: "9223372036854775807", app: "C:/fixture.exe", processId: 42, processStartUtcTicks: "9223372036854775806", provider: "p", model: "m", purpose: "input", operation: "input", windowHandle: "123", frameId: "frame-1", frame: "frame", x: 0, y: 0, width: 100, height: 100, dpiX: 96, dpiY: 96, capturedAtUtcTicks: "9223372036854775806", payload: JSON.stringify({ operation: "click", x: 20, y: 30 }), payloadDigest: "", nonce: "0123456789abcdef0123456789abcdef", sequence: 1, issuedAtMs: Date.now(), expiresAtMs: Date.now() + 5000 };
    const { createHash } = await import("node:crypto"); const wire = { ...base, payloadDigest: createHash("sha256").update(base.payload).digest("hex") };
    // Capture each worker control operation at its actual transport boundary.
    child.operations.splice(0, child.operations.length);
    const result = await client.submitAuthenticatedGrant(wire);
    assert.equal(result.code, "SIGNATURE_ADMITTED_NOT_AUTHORIZED");
    assert.ok(order.indexOf("guardian:arm-sequence") < order.indexOf("worker:grant-admission"), "worker admission follows exact per-action guardian acknowledgement");
    assert.deepEqual(child.operations.slice(-1), ["grant-admission"], "signed grant reaches worker only after arm acknowledgement");
    client.invalidateGrantChannel(); await controller.prepareStop("owner-close", 100);

    const failedWorker = new FakeChild();
    const failedGuardian = await startGuardian("session-a", "b".repeat(64), 12, new FakeGuardianChild(false, true));
    const failedClient = await AppPilotClient.start({ executable: helper, sessionId: "session-a", platform: "win32", arch: "x64", spawnProcess: fakeSpawn(failedWorker), cleanupGuardian: { isReady: failedGuardian.isReady.bind(failedGuardian), generation: failedGuardian.generation, injectionTag: failedGuardian.injectionTag, armSequence: failedGuardian.armSequence.bind(failedGuardian), prepareStop: failedGuardian.prepareStop.bind(failedGuardian) } });
    await failedClient.initializeGrantChannel(task, "generation-a");
    await assert.rejects(failedClient.submitAuthenticatedGrant(wire), /did not acknowledge exact signed input arm/);
    assert.equal(failedWorker.operations.includes("grant-admission"), false, "failed arm acknowledgement prevents signed input dispatch");
    await failedGuardian.prepareStop("worker-error", 100);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("guardian idle loss callback propagates to runtime owner without waiting for another command", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-guardian-loss-")); const helper = path.join(dir, "helper.exe");
  try {
    const { writeFile } = await import("node:fs/promises"); await writeFile(helper, "MZ fake");
    const child = new FakeChild(); let lost!: () => void; let stopped = 0;
    const client = await AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", spawnProcess: fakeSpawn(child), onGuardianStop: () => stopped++, cleanupGuardian: { isReady: () => true, onLost: handler => { lost = handler; }, prepareStop: async () => true } });
    assert.equal(typeof lost, "function"); lost(); assert.equal(stopped, 1, "hotkey/takeover/crash signal can invalidate grants while idle");
    client.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("input fails closed without ready guardian and failure termination waits for guardian acknowledgement", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-guardian-")); const helper = path.join(dir, "helper.exe");
  try {
    const { writeFile } = await import("node:fs/promises"); await writeFile(helper, "MZ fake");
    const unguarded = await AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", spawnProcess: fakeSpawn(new FakeChild()) });
    await assert.rejects(unguarded.request("input"), /cleanup guardian is not ready/); assert.equal(unguarded.processId, 4321); unguarded.close();
    const events: string[] = []; let ready = true;
    const child = new FakeChild("hang-observe");
    const guarded = await AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", deadlineMs: 20, spawnProcess: fakeSpawn(child), cleanupGuardian: { isReady: () => ready, prepareStop: async reason => { events.push(`cleanup:${reason}:killed=${child.killed}`); ready = false; return true; } } });
    const pending = guarded.request("capture"); await assert.rejects(pending, /deadline/);
    assert.deepEqual(events, ["cleanup:deadline:killed=false"]); assert.equal(child.killed, true);
    const noLongerReady = new FakeChild();
    const blocked = await AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", spawnProcess: fakeSpawn(noLongerReady), cleanupGuardian: { isReady: () => false, prepareStop: async () => true } });
    await assert.rejects(blocked.request("input"), /cleanup guardian is not ready/); blocked.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("production guardian client validates native READY identity/casing and bounded stop acknowledgement", async () => {
  const valid = new FakeGuardianChild();
  const guardian = await startGuardian("session-5", "a".repeat(64), 5, valid);
  assert.equal(guardian.isReady(), true); assert.equal(guardian.injectionTag, "0123456789abcdef");
  const digest = "a".repeat(64);
  assert.equal(await guardian.armSequence(1, "click", "frame-1", digest, 1, 100), true);
  assert.equal(await guardian.armSequence(2, "click", "frame-1", digest, 2, 100), true);
  let heartbeatCount = 0; valid.onControl = command => { if (command === "heartbeat") heartbeatCount++; };
  await new Promise(resolve => setTimeout(resolve, 2100));
  assert.ok(heartbeatCount >= 1, "independent owner sends bounded heartbeat while idle");
  assert.equal(guardian.isReady(), true);
  assert.equal(await guardian.prepareStop("owner-close", 100), true); assert.equal(valid.killed, true);
  const staleAck = await startGuardian("session-5", "a".repeat(64), 7, new FakeGuardianChild(false, true));
  assert.equal(await staleAck.armSequence(1, "click", "frame-1", digest, 1, 100), false, "wrong sequence acknowledgement is rejected");
  assert.equal(staleAck.isReady(), false, "wrong context acknowledgement permanently invalidates guardian binding");
  await staleAck.prepareStop("worker-error", 100);
  const missingArmAck = await startGuardian("session-5", "a".repeat(64), 8, new FakeGuardianChild(false, false, true));
  assert.equal(await missingArmAck.armSequence(1, "drag", "frame-2", digest, 1, 20), false, "missing arm acknowledgement times out closed");
  assert.equal(missingArmAck.isReady(), false, "timed-out guardian generation cannot be reused");
  await missingArmAck.prepareStop("worker-error", 20);
  const late = await startGuardian("session-5", "a".repeat(64), 81, new FakeGuardianChild(false, false, false, false, true));
  assert.equal(await late.armSequence(1, "click", "frame-4", digest, 1, 5), false, "late arm acknowledgement is not accepted after deadline");
  assert.equal(late.isReady(), false, "late ack cannot revive invalidated generation");
  await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(late.isReady(), false);
  await late.prepareStop("worker-error", 20);
  const deadPipe = await startGuardian("session-5", "a".repeat(64), 9, new FakeGuardianChild(false, false, false, true));
  assert.equal(await deadPipe.armSequence(1, "click", "frame-3", digest, 1, 100), false, "guardian pipe death fails the in-flight arm closed");
  assert.equal(deadPipe.isReady(), false, "dead guardian pipe cannot authorize later input");
  await deadPipe.prepareStop("worker-error", 20);
  const failedRegistration = new FakeGuardianChild(false, false, false, false, false, false, "registration");
  await assert.rejects(startGuardian("session-5", "d".repeat(64), 88, failedRegistration), /EMERGENCY_HOTKEY_REGISTRATION_FAILED/);
  assert.equal(failedRegistration.killed, true, "global emergency-stop registration failure is reported and helper guardian is discarded");
  const mismatch = new FakeGuardianChild(true);
  await assert.rejects(startGuardian("session-5", "a".repeat(64), 6, mismatch), /GUARDIAN_REPLY_/);
  assert.equal(mismatch.killed, true);
  for (const fault of ["generation", "tag", "pid", "start", "worker"]) {
    const badReady = new FakeGuardianChild(false, false, false, false, false, false, fault);
    await assert.rejects(startGuardian("session-5", "a".repeat(64), 82, badReady), /GUARDIAN_REPLY_/);
    assert.equal(badReady.killed, true);
  }
  const wrongContext = await startGuardian("session-5", "a".repeat(64), 83, new FakeGuardianChild(false, false, false, false, false, true));
  assert.equal(await wrongContext.armSequence(1, "click", "frame-5", digest, 1, 100), false, "wrong acknowledged action/frame/payload context fails closed");
  assert.equal(wrongContext.isReady(), false); await wrongContext.prepareStop("worker-error", 100);
  const lostChild = new FakeGuardianChild();
  const lost = await startGuardian("session-5", "c".repeat(64), 84, lostChild);
  let lostNotices = 0; lost.onLost(() => lostNotices++); lostChild.kill();
  assert.equal(lost.isReady(), false); assert.equal(lostNotices, 1, "idle guardian/helper crash reaches runtime loss observer exactly once");
});

test("input-frame probe payload carries only the exact target and foreground fact", () => {
  const target = { frameId: "b".repeat(64), windowHandle: "42", x: -1, y: 2, width: 100, height: 80, dpiX: 144, dpiY: 120, capturedAtUtcTicks: "638000000000000000" };
  const probe = decodeInputFrameProbe({ target, foreground: true });
  assert.equal(probe?.target.windowHandle, "42");
  assert.equal(probe?.foreground, true);
  assert.equal(decodeInputFrameProbe({ target, foreground: true, extra: 1 }), undefined);
  assert.equal(decodeInputFrameProbe({ target }), undefined);
  assert.equal(decodeInputFrameProbe({ target: { ...target, frameId: "bad" }, foreground: true }), undefined);
  assert.equal(decodeInputFrameProbe({ target: { ...target, dpiX: 0 }, foreground: true }), undefined);
});

test("guardian startup reports bounded timeout/refusal diagnostics", async () => {
  class SilentGuardian extends EventEmitter {
    stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough(); pid = 9876; killed = false;
    constructor() { super(); this.stdin.resume(); }
    kill() { this.killed = true; this.emit("exit", 0); return true; }
  }
  const silent = new SilentGuardian();
  await assert.rejects(
    NativeGuardianClient.start("helper.exe", "session-a", "a".repeat(64), 4321, "9223372036854775807", 90, 25, (() => silent) as any, "win32", "x64"),
    (error: any) => error.startupCode === "GUARDIAN_ACK_TIMEOUT" && error.startupOwnership === "unproven" && error.retryable === true,
  );
  assert.equal(silent.killed, true, "timed-out guardian process is discarded");
  const refusal = new FakeGuardianChild(false, false, false, false, false, false, "registration");
  await assert.rejects(
    startGuardian("session-a", "b".repeat(64), 91, refusal),
    (error: any) => error.startupCode === "EMERGENCY_HOTKEY_REGISTRATION_FAILED" && error.startupOwnership === "unproven" && typeof error.retryable === "boolean",
  );
  assert.equal(refusal.killed, true, "refused guardian process is discarded");
  const baseline = new FakeGuardianChild(false, false, false, false, false, false, "baseline");
  await assert.rejects(
    startGuardian("session-a", "c".repeat(64), 92, baseline),
    (error: any) => error.startupCode === "GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT_11_12" && error.startupOwnership === "unproven",
  );
  assert.equal(baseline.killed, true, "baseline-conflict guardian process is discarded");
  assert.match(startupRefusalGuidance("GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT_11_12") ?? "", /release every held keyboard key and mouse button/u);
  const identity = { version: NATIVE_PROTOCOL_VERSION, owner: "a".repeat(64), session: "session-a", generation: 7, ownerPid: 1, ownerStartUtcTicks: "1", workerPid: 42, workerStartUtcTicks: "9223372036854775807" } as const;
  const baseReply = { version: NATIVE_PROTOCOL_VERSION, status: "error", code: "GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT_11_12", owner: identity.owner, session: identity.session, generation: identity.generation };
  assert.equal(decodeGuardianReply(Buffer.from(JSON.stringify(baseReply)), identity).code, "GUARDIAN_SETUP_BASELINE_INPUT_CONFLICT_11_12");
  for (const bad of ["BAD:COLON", "A".repeat(65), "lowercase_code"]) {
    assert.throws(() => decodeGuardianReply(Buffer.from(JSON.stringify({ ...baseReply, code: bad })), identity), /GUARDIAN_REPLY_CODE_INVALID/);
  }
});

test("guardian startup budget is independent and a proved worker exit closes cleanly without a guardian", async () => {
  assert.equal(GUARDIAN_START_DEADLINE_MS, 15_000, "the guardian gets its own budget instead of the 5s request deadline");
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-pilot-close-")); const helper = path.join(dir, "helper.exe");
  try {
    const { writeFile } = await import("node:fs/promises"); await writeFile(helper, "MZ fake");
    const child = new FakeChild();
    const client = await AppPilotClient.start({ executable: helper, sessionId: "s", platform: "win32", arch: "x64", spawnProcess: fakeSpawn(child) });
    assert.equal(await client.closeSafely(50), true, "a proved worker exit is clean when no guardian was created");
    assert.equal(child.killed, true);
    class ExitGuardian extends EventEmitter {
      stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough(); pid = 9877; killed = false;
      constructor() { super(); setTimeout(() => this.emit("close"), 5); }
      kill() { this.killed = true; this.emit("exit", 0); return true; }
    }
    const exiting = new ExitGuardian();
    await assert.rejects(
      NativeGuardianClient.start("helper.exe", "s", "a".repeat(64), 4321, "9223372036854775807", 92, 100, (() => exiting) as any, "win32", "x64"),
      (error: any) => error.startupCode === "GUARDIAN_EXITED" && error.startupOwnership === "unproven" && error.retryable === true,
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("development native build reports unsupported host, missing SDK, and publish failure", () => {
  assert.match(buildNative({ cwd: ".", project: "p", output: "o", platform: "linux", arch: "x64" }).message, /Windows x64/);
  let prepared = false;
  const missing = buildNative({ cwd: ".", project: "p", output: "o", platform: "win32", arch: "x64", prepareOutput: () => { prepared = true; }, run: (() => ({ error: Object.assign(new Error("not found"), { code: "ENOENT" }), status: null, signal: null, pid: 1, output: [] })) as any });
  assert.equal(missing.status, 2); assert.match(missing.message, /SDK 10\.0\.405/); assert.equal(prepared, false, "missing SDK does not clear generated output");
  const failed = buildNative({ cwd: ".", project: "p", output: "o", platform: "win32", arch: "x64", run: ((_command: string, args: string[]) => args[0] === "--version" ? { status: 0, stdout: "10.0.405", signal: null, pid: 1, output: [] } : { status: 1, signal: null, pid: 1, output: [] }) as any });
  assert.equal(failed.status, 1); assert.match(failed.message, /publish failed/);
});

test("native lifecycle integration is skipped unless a real published executable is present", async (t) => {
  const executable = process.env.APP_PILOT_HELPER_EXE;
  if (!executable) { t.skip("APP_PILOT_HELPER_EXE not set; no built native executable available"); return; }
  const client = await AppPilotClient.start({ executable, sessionId: "native-test", safeStatusOnly: true });
  try { const result = await client.request("status"); assert.equal(result.code, "ZERO_GRANT_SKELETON"); assert.equal((result.payload as any).grants, 0); }
  finally { client.close(); }
});
