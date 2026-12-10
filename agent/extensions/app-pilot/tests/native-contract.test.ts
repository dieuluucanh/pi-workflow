import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { packageRoot, pinnedDotnet, requireContractAssembly } from "../scripts/native-contract-host.mjs";
import { AppPilotClient, encodeFrame, FrameDecoder, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES } from "../protocol.ts";
import { decodeCapture, decodeDiscovery, decodeGuardianReply, decodeWorkerResponse, NATIVE_PRIVACY_COVERAGE, NATIVE_PROTOCOL_VERSION, type GuardianArm, type GuardianIdentity, type Request } from "../native-wire.ts";
import { signNativeGrantWire, type NativeGrantWire } from "../native-grant-wire.ts";
import { NativeGuardianClient } from "../native-guardian-client.ts";

// A missing host is a suite failure, even when the SDK is also absent. No transport fallback.
const dll = requireContractAssembly();
const dotnet = pinnedDotnet();
const version = NATIVE_PROTOCOL_VERSION;
const owner = "a".repeat(64), sessionId = "contract-session";
const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const task = { rootId: "root", taskId: "task", attemptId: "attempt", sessionId, environmentId: "environment" };
const generation = "contract-generation", targetTicks = "9223372036854775806", frameTicks = "9223372036854775807";
const windowHandle = "18446744073709551615", tag = "fedcba9876543210";
const spawned = (mode?: string) => spawn(dotnet, ["exec", dll, ...(mode ? [mode] : [])], { cwd: packageRoot, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], shell: false });
const spawnCompiled = ((_executable: string, args: string[]) => spawned(args[0])) as typeof spawn;

class Pipe {
  readonly child: ChildProcessWithoutNullStreams;
  readonly done: Promise<[number | null, NodeJS.Signals | null]>;
  readonly #frames: AsyncGenerator<Buffer, void>;
  readonly #maximum: number;
  #id = 0;
  constructor(mode?: string) {
    this.child = spawned(mode);
    this.#maximum = mode ? 4096 : MAX_RESPONSE_BYTES;
    this.#frames = this.#read();
    this.child.stderr.resume();
    this.done = once(this.child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
  }
  async *#read(): AsyncGenerator<Buffer, void> {
    const decoder = new FrameDecoder(this.#maximum);
    for await (const chunk of this.child.stdout) for (const frame of decoder.push(chunk)) yield frame;
    decoder.finish();
  }
  close() { this.child.stdin.destroy(); this.child.kill(); }
  async next() {
    const result = await this.#frames.next();
    assert(!result.done, "compiled host closed before replying");
    return result.value;
  }
  async request(operation: Request["operation"], payload?: object, overrides: { version?: number; owner?: string; sessionId?: string } = {}) {
    const req = { version, id: `r${++this.#id}`, operation, owner, sessionId, ...(payload ? { payload } : {}), ...overrides };
    const frame = encodeFrame(req);
    // Intentionally fragment the first frame's header and avoid assuming OS write boundaries.
    if (this.#id === 1) { this.child.stdin.write(frame.subarray(0, 2)); this.child.stdin.write(frame.subarray(2)); }
    else this.child.stdin.write(frame);
    const bytes = await this.next();
    return { reply: decodeWorkerResponse(bytes, req), bytes, req };
  }
}

function grant(workerPid: number, workerStartUtcTicks: string, sequence: number, patch: Partial<NativeGrantWire> = {}): NativeGrantWire {
  const now = Date.now(), payload = patch.payload ?? "{}";
  return { version: 2, session: sessionId, task: task.taskId, attempt: task.attemptId, environment: task.environmentId, generation,
    workerPid, workerStartUtcTicks, app: "synthetic-target", processId: 42, processStartUtcTicks: targetTicks, provider: "test", model: "fixture",
    purpose: "discovery", operation: "observe", windowHandle: "0", frameId: "", frame: "observed-intent", x: 0, y: 0, width: 0, height: 0,
    dpiX: 0, dpiY: 0, capturedAtUtcTicks: "0", nonce: sequence.toString(16).padStart(32, "0"), sequence, issuedAtMs: now, expiresAtMs: now + 10_000,
    ...patch, payload, payloadDigest: createHash("sha256").update(payload).digest("hex") };
}
async function init(pipe: Pipe) {
  const { reply, bytes } = await pipe.request("handshake");
  const { workerStartUtcTicks: ticks } = reply.payload as { workerStartUtcTicks: string };
  assert(BigInt(ticks) > BigInt(Number.MAX_SAFE_INTEGER));
  assert.equal(bytes.toString(), `{"version":2,"id":"r1","status":"ok","code":"HANDSHAKE_OK","owner":"${owner}","sessionId":"${sessionId}","payload":{"workerStartUtcTicks":"${ticks}"}}`);
  const workerPid = pipe.child.pid!;
  const binding = { version, owner, session: sessionId, task: task.taskId, attempt: task.attemptId, environment: task.environmentId, generation, workerPid, workerStartUtcTicks: ticks,
    guardianGeneration: 7, guardianTag: tag, guardianPid: 100, guardianStartUtcTicks: targetTicks, key: key.toString("hex") };
  assert.equal((await pipe.request("grant-init", { ...binding, version: 1 })).reply.code, "GRANT_INITIALIZATION_REJECTED");
  assert.equal((await pipe.request("grant-init", { ...binding, workerStartUtcTicks: Number(ticks) })).reply.code, "GRANT_INITIALIZATION_REJECTED");
  assert.equal((await pipe.request("grant-init", binding)).reply.code, "GRANT_CHANNEL_READY");
  return (sequence: number, changes?: Partial<NativeGrantWire>) => grant(workerPid, ticks, sequence, changes);
}
function envelope(message: NativeGrantWire, guardianArm?: GuardianArm) {
  return { message, signature: signNativeGrantWire(message, key), ...(guardianArm ? { guardianArm } : {}) };
}

const keys = (v: object) => Object.keys(v).sort();
const bounds = { x: -5, y: 2, width: 1, height: 1 };
const monitor = { device: "synthetic", bounds: { x: -100, y: 0, width: 200, height: 100 }, dpiX: 144, dpiY: 120 };

test("real worker frames: exact identity/geometry, separate signed discovery and capture, lossless ticks and one-use frame", { timeout: 12_000 }, async t => {
  const pipe = new Pipe(); t.after(() => pipe.close());
  const make = await init(pipe);
  const command = make(1);
  const { reply, bytes, req } = await pipe.request("grant-admission", envelope(command));
  const duplicate = bytes.toString().replace('"outcome":"observed"', '"outcome":"refused","outcome":"observed"');
  assert.notEqual(duplicate, bytes.toString());
  assert.throws(() => decodeWorkerResponse(Buffer.from(duplicate), req), /malformed JSON/);
  assert.deepEqual(reply.admission, { kind: "observation", outcome: "observed", consumedSequence: 1, stagedGuardianSequence: null });
  const discovery = decodeDiscovery(reply.payload, false, command);
  assert(discovery?.target);
  const target = discovery.target;
  assert.deepEqual(target, { ...bounds, frameId: target.frameId, windowHandle, dpiX: 144, dpiY: 120, capturedAtUtcTicks: target.capturedAtUtcTicks });
  assert(BigInt(target.capturedAtUtcTicks) > BigInt(Number.MAX_SAFE_INTEGER));
  assert.deepEqual(discovery.observation, {
    window: { identity: { processId: 42, processStartUtcTicks: targetTicks, windowHandle, app: { kind: "win32", canonicalId: command.app, executable: command.app, verified: true } },
      title: "[REDACTED]", visible: true, minimized: false, foreground: true, cloaked: false, bounds, monitor },
    nodes: [{ depth: 0, controlType: "ControlType.Edit", name: "[REDACTED]", isPassword: true, isOffscreen: false, bounds }], truncated: false,
  });
  const capture = make(2, { ...target, purpose: "observed-target", operation: "capture" });
  const image = (await pipe.request("grant-admission", envelope(capture))).reply;
  assert.deepEqual(image.admission, { kind: "observation", outcome: "observed", consumedSequence: 2, stagedGuardianSequence: null });
  const decoded = decodeCapture(image.payload, target);
  assert(decoded);
  assert.deepEqual(keys(image.payload as object), ["bounds", "bytes", "capturedAtUtcTicks", "frameId", "height", "mimeType", "monitor", "privacyCoverage", "privacyMapVersion", "protectedRegions", "width"]);
  assert.equal(decoded.capturedAtUtcTicks, frameTicks);
  assert.equal(decoded.frameId, "b".repeat(64));
  assert.deepEqual(decoded.privacyMap.regions, [bounds]);
  assert.equal(decodeCapture({ ...image.payload as object, capturedAtUtcTicks: Number(frameTicks) }, target), undefined);
  assert.equal(decodeCapture({ ...image.payload as object, CapturedAtUtcTicks: frameTicks }, target), undefined);
  // Coverage labels are trusted constants, never a helper-claimed free-form string.
  for (const coverage of ["full", "uia-only", NATIVE_PRIVACY_COVERAGE.toUpperCase(), "", undefined]) {
    assert.equal(decodeCapture({ ...image.payload as object, privacyCoverage: coverage }, target), undefined, `accepted coverage label ${String(coverage)}`);
  }
  // Discovery node geometry is a real rectangle (positive size, bounded), not four integers.
  for (const badBounds of [{ x: 0, y: 0, width: 0, height: 10 }, { x: 0, y: 0, width: -5, height: 10 }, { x: 0, y: 0, width: 100_001, height: 10 }, { x: 0, y: 0, width: 10 }]) {
    assert.equal(decodeDiscovery({ ...reply.payload as object, observation: { ...(reply.payload as any).observation, nodes: [{ ...(reply.payload as any).observation.nodes[0], bounds: badBounds }] } }, false, command), undefined, `accepted node bounds ${JSON.stringify(badBounds)}`);
  }
  const reused = (await pipe.request("grant-admission", envelope(make(3, { ...target, purpose: "observed-target", operation: "capture" })))).reply;
  assert.equal(reused.code, "NATIVE_OBSERVATION_BLOCKED");
  assert.deepEqual(reused.admission, { kind: "observation", outcome: "refused", consumedSequence: 3, stagedGuardianSequence: null });
  assert.equal((await pipe.request("shutdown")).reply.code, "SHUTDOWN");
  assert.deepEqual(await pipe.done, [0, null]);
});

test("real worker refuses replay, skipped sequence, wrong scope, stale deadlines and malformed envelope without consuming sequence", { timeout: 12_000 }, async t => {
  const pipe = new Pipe(); t.after(() => pipe.close());
  const make = await init(pipe);
  const command = make(1, { app: "synthetic-refused" });
  for (const wire of [make(2), make(1, { issuedAtMs: Date.now() - 10_000, expiresAtMs: Date.now() - 1 }), make(1, { task: "different" })]) {
    const refused = (await pipe.request("grant-admission", envelope(wire))).reply;
    assert.equal(refused.code, "AUTHENTICATED_GRANT_REJECTED");
    assert.equal(refused.admission?.consumedSequence, null);
  }
  for (const message of [{ ...command, ProcessStartUtcTicks: targetTicks }, { ...command, processStartUtcTicks: Number(targetTicks) }, { ...command, width: undefined }]) {
    const result = (await pipe.request("grant-admission", { ...envelope(command), message })).reply;
    assert.equal(result.code, "INVALID_GRANT_ENVELOPE");
    assert.deepEqual(result.admission, { kind: "unknown", outcome: "refused", consumedSequence: null, stagedGuardianSequence: null });
  }
  const issued = (await pipe.request("grant-admission", envelope(command))).reply;
  assert.equal(issued.code, "NATIVE_OBSERVATION_BLOCKED"); assert.equal(issued.admission?.consumedSequence, 1);
  const replay = (await pipe.request("grant-admission", envelope(command))).reply;
  assert.equal(replay.code, "AUTHENTICATED_GRANT_REJECTED"); assert.equal(replay.admission?.consumedSequence, null);
  for (const [sequence, app, reason, count] of [[2, "synthetic-truncated", "UIA_SNAPSHOT_INCOMPLETE", 256], [3, "synthetic-byte-limit", "UIA_BYTE_LIMIT", 0]] as const) {
    const result = (await pipe.request("grant-admission", envelope(make(sequence, { app })))).reply;
    assert.deepEqual(result.admission, { kind: "observation", outcome: "truncated", consumedSequence: sequence, stagedGuardianSequence: null });
    const decoded = decodeDiscovery(result.payload, true) as { observation: { blockedReason: string; nodes: object[] }; target?: unknown };
    assert(decoded); assert.equal(decoded.target, undefined); assert.equal(decoded.observation.blockedReason, reason); assert.equal(decoded.observation.nodes.length, count);
  }
  assert.equal((await pipe.request("grant-admission", envelope(make(4)))).reply.admission?.consumedSequence, 4);
});

test("real worker distinguishes pre-effect refusal, successful no-input, delivered, and uncertain delivery/cleanup", { timeout: 12_000 }, async t => {
  const cases = [
    ["synthetic-refused", "refused", "denied", "NATIVE_INPUT_BLOCKED"], ["synthetic-no-input", "no-input", "ok", "NO_INPUT"],
    ["synthetic-target", "delivered", "ok", "INPUT_DELIVERED"], ["synthetic-uncertain", "uncertain", "error", "SENDINPUT_PARTIAL_UNCERTAIN"],
    ["synthetic-cleanup-uncertain", "uncertain", "error", "INPUT_DELIVERY_OR_CLEANUP_UNCERTAIN"],
  ] as const;
  for (const [app, outcome, status, code] of cases) {
    const pipe = new Pipe(); t.after(() => pipe.close());
    const make = await init(pipe);
    const input = make(1, { app, purpose: "input", operation: "input", frameId: "b".repeat(64), windowHandle, ...bounds, dpiX: 144, dpiY: 120, capturedAtUtcTicks: frameTicks, payload: '{"operation":"click","x":-5,"y":2}' });
    const noArm = (await pipe.request("grant-admission", envelope(input))).reply;
    assert.equal(noArm.code, "GUARDIAN_ARM_REJECTED");
    assert.deepEqual(noArm.admission, { kind: "input", outcome: "refused", consumedSequence: 1, stagedGuardianSequence: null });
    const next = { ...input, sequence: 2 };
    const arm = { generation: 7, sequence: 1, grantSequence: next.sequence, action: "click", frameId: next.frameId, payloadDigest: next.payloadDigest, tag };
    const reply = (await pipe.request("grant-admission", envelope(next, arm))).reply;
    // Delivered input carries the host read-back state; it never implies the step goal.
    assert.deepEqual(reply.admission, { kind: "input", outcome, consumedSequence: 2, stagedGuardianSequence: 1, ...(outcome === "delivered" ? { postcondition: "unverified" } : {}) });
    assert.equal(reply.status, status); assert.equal(reply.code, code); assert.equal(reply.payload, undefined);
    if (outcome === "uncertain") assert.deepEqual(await pipe.done, [4, null]);
    else { await pipe.request("shutdown"); assert.deepEqual(await pipe.done, [0, null]); }
  }
});

test("real guardian frames pin process ticks and exact arm; reject replay and distinguish clean from uncertain stop", { timeout: 12_000 }, async t => {
  const pipe = new Pipe("--input-guardian"); t.after(() => pipe.close());
  const control: GuardianIdentity = { version, owner, session: sessionId, generation: 7, ownerPid: process.pid, ownerStartUtcTicks: "0", workerPid: 42, workerStartUtcTicks: targetTicks };
  pipe.child.stdin.write(encodeFrame({ ...control, command: "arm" }, 4096));
  const ready = decodeGuardianReply(await pipe.next(), control);
  assert.deepEqual(ready, { version, status: "ready", code: "GUARDIAN_READY", owner, session: sessionId, generation: 7, tag,
    guardianPid: pipe.child.pid, guardianStartUtcTicks: ready.guardianStartUtcTicks, ownerStartUtcTicks: "9223372036854775805", workerStartUtcTicks: targetTicks });
  assert(BigInt(ready.guardianStartUtcTicks!) > BigInt(Number.MAX_SAFE_INTEGER));
  const arm = { ...control, ownerStartUtcTicks: ready.ownerStartUtcTicks, command: "arm-sequence", sequence: 1, action: "click", frameId: "frame", grantSequence: 2, payloadDigest: "a".repeat(64) };
  pipe.child.stdin.write(encodeFrame(arm, 4096));
  assert.deepEqual(decodeGuardianReply(await pipe.next(), control), { version, status: "armed", code: "INPUT_ARMED", owner, session: sessionId, generation: 7,
    consumedSequence: 1, action: "click", frameId: "frame", grantSequence: 2, payloadDigest: arm.payloadDigest });
  pipe.child.stdin.write(encodeFrame(arm, 4096));
  const replay = decodeGuardianReply(await pipe.next(), control);
  assert.equal(replay.code, "ARM_REJECTED"); assert.equal(replay.consumedSequence, undefined);
  assert.deepEqual(await pipe.done, [4, null]);
  for (const [name, clean] of [[sessionId, true], ["cleanup-uncertain", false]] as const) {
    const client = await NativeGuardianClient.start(dll, name, owner, 42, targetTicks, 7, 2500, spawnCompiled, "win32", "x64");
    assert.equal(client.injectionTag, tag);
    assert.equal(await client.armSequence(1, "click", "frame", "a".repeat(64), 2), true);
    assert.equal(await client.prepareStop("owner-close", 2500), clean);
  }
});

test("incompatible version is refused before dispatch; malformed/oversized/truncated frames fail bounded", { timeout: 12_000 }, async t => {
  const pipe = new Pipe(); t.after(() => pipe.close());
  const reply = (await pipe.request("grant-admission", undefined, { version: 1 })).reply;
  assert.equal(reply.code, "INCOMPATIBLE_PROTOCOL_VERSION");
  assert.deepEqual(reply.admission, { kind: "unknown", outcome: "refused", consumedSequence: null, stagedGuardianSequence: null });
  assert.deepEqual(await pipe.done, [2, null]);
  const req = { version, id: "r1", operation: "handshake", owner, sessionId };
  const badLength = Buffer.alloc(4); badLength.writeUInt32BE(MAX_REQUEST_BYTES + 1);
  const malformed = [Buffer.alloc(4), badLength, Buffer.from([0, 0, 0]), Buffer.from([0, 0, 0, 10, 123]), Buffer.from([0, 0, 0, 1, 0xff]),
    encodeFrame({ ...req, payload: null }), encodeFrame({ ...req, Owner: owner }), encodeFrame({ ...req, id: undefined }),
    rawFrame(JSON.stringify(req).replace('"id":', '"id":"duplicate","id":'))];
  for (const bytes of malformed) {
    const run = spawnSync(dotnet, ["exec", dll], { cwd: packageRoot, input: bytes, timeout: 3000, windowsHide: true });
    assert.ifError(run.error); assert.equal(run.status, 4); assert.deepEqual(run.stdout, Buffer.alloc(0)); assert.deepEqual(run.stderr, Buffer.alloc(0));
  }
  const invalidGuardian = { version, owner, session: sessionId, generation: 7, ownerPid: process.pid, ownerStartUtcTicks: "0", workerPid: 42, workerStartUtcTicks: targetTicks, command: "arm" };
  for (const fault of [{ version: 1 }, { workerStartUtcTicks: Number(targetTicks) }, { Owner: owner }]) {
    const run = spawnSync(dotnet, ["exec", dll, "--input-guardian"], { cwd: packageRoot, input: encodeFrame({ ...invalidGuardian, ...fault }, 4096), timeout: 3000, windowsHide: true });
    assert.ifError(run.error); assert.equal(run.status, 4); assert.deepEqual(run.stdout, Buffer.alloc(0));
  }
});
function rawFrame(text: string) {
  const body = Buffer.from(text), header = Buffer.alloc(4); header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

test("production Node client times out a real pending framed observation and does not accept a late receipt", { timeout: 10_000 }, async t => {
  let worker: ChildProcessWithoutNullStreams | undefined;
  const spawnProcess = (() => { worker = spawned(); return worker; }) as unknown as typeof spawn;
  const client = await AppPilotClient.start({ executable: dll, sessionId, platform: "win32", arch: "x64", spawnProcess, deadlineMs: 1500 });
  t.after(() => client.close());
  const closed = once(worker!, "close");
  await client.initializeGrantChannel(task, generation);
  const msg = grant(client.processId!, client.workerStartUtcTicks, 1, { app: "synthetic-late" });
  await assert.rejects(client.submitAuthenticatedGrant(msg), /deadline exceeded/);
  await closed;
  await assert.rejects(client.submitAuthenticatedGrant(msg), /not initialized/);
});

test("separate isolated package fixture with no compiled host exits nonzero and prints a build hint", { timeout: 10_000 }, () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "app-pilot-contract-no-host-"));
  try {
    mkdirSync(path.join(scratch, "tests")); mkdirSync(path.join(scratch, "scripts"));
    writeFileSync(path.join(scratch, "package.json"), '{"type":"module"}');
    for (const file of ["tests/native-contract.test.ts", "scripts/native-contract-host.mjs", "protocol.ts", "native-wire.ts", "observation.ts", "native-grant-wire.ts", "native-platforms.ts", "native-assets.ts", "native-guardian-client.ts"]) {
      copyFileSync(path.join(packageRoot, file), path.join(scratch, file));
    }
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // Make this a separate runner, not a child of this test harness.
    const probe = spawnSync(process.execPath, ["--experimental-strip-types", "--test", "tests/native-contract.test.ts"], { cwd: scratch, env, timeout: 7500, encoding: "utf8", windowsHide: true });
    assert.ifError(probe.error); assert.equal(probe.status, 1);
    assert.match(probe.stdout + probe.stderr, /Missing or unsafe compiled AppPilot contract host.*run npm run build:native-contract/i);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});
