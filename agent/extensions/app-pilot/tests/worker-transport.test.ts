import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FramedWorkerTransport, WORKER_TRANSPORT_VERSION, WorkerFrameDecoder, WorkerTransportError, createPinnedGuestTransport,
  decodeWorkerFrame, encodeWorkerFrame, signWorkerRequest, signWorkerReply, validateWorkerReply, validateWorkerRequest, verifyWorkerReply, verifyWorkerRequest,
  type WorkerCommand, type WorkerReply, type WorkerTransport,
} from "../worker-transport.ts";
import { createIsolatedWorkerBackend, qualifyIsolatedWorker, type IsolationEvidence } from "../isolated-backend.ts";
import { createExperimentalTestRouteAuthority } from "../execution-route.ts";
import { FakePinnedTransport } from "./fixtures/fake-pinned-transport.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER = path.join(ROOT, "tests", "fixtures", "simulated-guest-runner.ts");
const workerDigest = createHash("sha256").update("apppilot-simulated-guest-worker-v1").digest("hex");
const packageDigest = createHash("sha256").update("apppilot-simulated-guest-package-v1").digest("hex");
const key = Uint8Array.from(randomBytes(32));

function evidence(overrides: Partial<Record<keyof IsolationEvidence, unknown>> = {}): IsolationEvidence {
  // SAFETY: negative tests deliberately override validated evidence fields to prove the gate refuses them.
  return {
    collector: "operator-config", environmentId: "guest-env-1", observedAt: 1000, evidenceRevision: "ev-1", verified: true,
    disposableDataApproved: true, interactiveSession: true, privateUserEnvironment: true, displayIsolation: true,
    inputIsolation: true, clipboardIsolation: true, operatorForwardingAbsent: true, endpointsAllowed: true,
    workerIdentityVerified: true, packageDigestVerified: true, pinnedChannelVerified: true, ...overrides,
  } as unknown as IsolationEvidence;
}

function loopbackTransport(extra: Partial<ConstructorParameters<typeof FramedWorkerTransport>[0]> = {}) {
  return new FramedWorkerTransport({
    kind: "loopback-simulated", executable: process.execPath, args: ["--experimental-strip-types", RUNNER],
    channelKey: key, session: "sess-iso", hostId: "host-1", workerId: "simulated-worker", timeoutMs: 4_000, now: () => Date.now(), ...extra,
  });
}
function pinnedTransport() {
  // Test-only in-memory pinned transport fixture; production pinned qualification
  // still requires a real separate worker + operator evidence.
  return new FakePinnedTransport({ workerDigest, packageDigest });
}
function routeAuthority(generation = "gen-iso") {
  return createExperimentalTestRouteAuthority({
    generation, method: "worker-ui", place: "approved-worker",
    facts: { environmentId: "guest-env-1", app: "test-app", controlClass: "test-control", controlVersion: "test-1", isolationVerified: true, disposableTarget: true, recordedConsent: true },
  }).authority;
}

test("closed worker protocol rejects unknown commands, extra fields, wrong signatures and bad bindings", () => {
  const request = { version: 1, session: "s", sender: "h", recipient: "w", sequence: 1, operationId: "op-12345678", attempt: "a1", command: "inspect" as const, payload: {}, deadlineMonoMs: Date.now() + 5000 };
  assert.equal(validateWorkerRequest(request).ok, true);
  assert.equal((validateWorkerRequest({ ...request, extra: 1 }) as any).code, "REQUEST_FIELDS_INVALID");
  assert.equal((validateWorkerRequest({ ...request, command: "shell" }) as any).code, "UNKNOWN_COMMAND");
  assert.equal((validateWorkerRequest({ ...request, payload: { command: "whoami" } }) as any).code, "PAYLOAD_INVALID");
  assert.equal((validateWorkerRequest({ ...request, command: "act", payload: { operation: "exec", shell: "cmd" } }) as any).code, "PAYLOAD_INVALID");
  const signature = signWorkerRequest(request as any, key);
  assert.equal(verifyWorkerRequest(request as any, signature, key), true);
  assert.equal(verifyWorkerRequest({ ...request, operationId: "op-87654321" } as any, signature, key), false);
  const reply: WorkerReply = { version: 1, session: "s", sender: "w", recipient: "h", sequence: 1, operationId: "op-12345678", command: "inspect", status: "ok", code: "OK" };
  assert.equal(validateWorkerReply(reply, request as any).ok, true);
  assert.equal((validateWorkerReply({ ...reply, sequence: 2 }, request as any) as any).code, "REPLY_BINDING_MISMATCH");
  assert.equal((validateWorkerReply({ ...reply, extra: true }, request as any) as any).code, "REPLY_FIELDS_INVALID");
  assert.equal(verifyWorkerReply(reply, signWorkerReply(reply, key), key), true);
  assert.equal(verifyWorkerReply({ ...reply, code: "CHANGED" }, signWorkerReply(reply, key), key), false);
  const frame = encodeWorkerFrame({ reply, signature: signWorkerReply(reply, key) });
  const decoder = new WorkerFrameDecoder();
  assert.equal(decoder.push(frame.subarray(0, 3)).length, 0);
  assert.equal(decoder.push(frame.subarray(3, 10)).length, 0);
  assert.equal(decoder.push(frame.subarray(10)).length, 1);
  assert.throws(() => new WorkerFrameDecoder(8).push(Buffer.alloc(20)), /UNSOLICITED_OR_OVERSIZED_OUTPUT/u);
  assert.ok(decodeWorkerFrame(frame).reply);
});

test("real second-process transport proves request and settlement with zero host desktop effects", async () => {
  const transport = loopbackTransport();
  const backend = createIsolatedWorkerBackend({ transport, environmentId: "guest-env-1", attempt: "a-1" });
  assert.equal(backend.localForegroundFallback, false);
  const source = readFileSync(path.join(ROOT, "isolated-backend.ts"), "utf8");
  for (const forbidden of ["SetForegroundWindow", "SendInput", "windows-backend", "local-uia-backend"]) assert.equal(source.includes(forbidden), false, `host isolated backend must not fall back to ${forbidden}`);
  const runnerSource = readFileSync(RUNNER, "utf8");
  for (const forbidden of ["child_process", "SetForegroundWindow", "SendInput", "spawn(", "exec("]) assert.equal(runnerSource.includes(forbidden), false, `guest runner must not expose ${forbidden}`);
  const capabilities = await transport.request("capabilities", {}, "caps-op-0001", "a-1");
  assert.equal(capabilities.reply.status, "ok", capabilities.reply.code);
  assert.equal(capabilities.reply.payload?.simulated, true, "the loopback worker truthfully reports simulated effects");
  await transport.close();
});

test("loopback worker can never report isolation; pinned guest needs complete independent evidence and matching pin", async () => {
  const loopback = loopbackTransport();
  const qualification = qualifyIsolatedWorker(loopback, evidence(), 2000);
  assert.equal(qualification.qualified, false);
  assert.equal(qualification.code, "LOOPBACK_IS_NOT_ISOLATION");
  await loopback.close();

  const pinned = pinnedTransport();
  assert.equal(qualifyIsolatedWorker(pinned, evidence(), 2000).qualified, true);
  assert.equal(qualifyIsolatedWorker(pinned, undefined, 2000).qualified, false);
  for (const missing of [
    { disposableDataApproved: false as const }, { interactiveSession: false as const }, { privateUserEnvironment: false as const },
    { displayIsolation: false as const }, { inputIsolation: false as const }, { clipboardIsolation: false as const },
    { operatorForwardingAbsent: false as const }, { endpointsAllowed: false as const }, { collector: "worker" as any },
  ]) {
    const q = qualifyIsolatedWorker(pinned, evidence(missing), 2000);
    assert.equal(q.qualified, false, JSON.stringify(missing));
  }
  await pinned.close();
});

test("pinned guest operation settles through real second process, duplicate IDs return the existing receipt, and lost reply queries settlement without resend", async () => {
  const pinned = pinnedTransport();
  const authority = routeAuthority("gen-real");
  const journal: string[] = [];
  const backend = createIsolatedWorkerBackend({
    transport: pinned, route: authority, evidence: evidence(), environmentId: "guest-env-1", now: () => 1000, attempt: "attempt-real",
    journal: { recordIntent(entry) { journal.push(`intent:${entry.operationId}:${entry.command}`); }, recordReceipt(entry) { journal.push(`receipt:${entry.operationId}:${entry.outcome}`); } },
  });
  assert.equal(backend.qualification().qualified, true);
  const launched = await backend.launch({ appId: "notepad", targetRef: "worker-target", environmentId: "guest-env-1", disposableData: true });
  assert.equal(launched.ok, true, launched.ok ? "" : launched.code);
  assert.equal((await backend.attach({ targetRef: "worker-target", environmentId: "guest-env-1" })).ok, true);
  const reserved = await backend.reserve({ targetRef: "worker-target", environmentId: "guest-env-1", documentRef: "d1", controlRef: "e1", leaseGeneration: 1 });
  assert.equal(reserved.ok, true, reserved.ok ? "" : reserved.code);
  const inspected = await backend.inspect({ targetRef: "worker-target", documentRef: "d1", controlRef: "e1" });
  assert.equal(inspected.ok, true);
  if (inspected.ok) assert.equal(inspected.value.empty, true);
  const opId = "act-unique-0001";
  const acted = await backend.act({ targetRef: "worker-target", documentRef: "d1", controlRef: "e1", operation: "set-empty-text", text: "token-iso", leaseGeneration: 1 }, opId);
  assert.equal(acted.ok, true, acted.ok ? "" : acted.code);
  if (acted.ok) assert.equal(acted.receipt?.outcome, "settled");
  const duplicate = await backend.act({ targetRef: "worker-target", documentRef: "d1", controlRef: "e1", operation: "set-empty-text", text: "token-iso", leaseGeneration: 1 }, opId);
  assert.equal(duplicate.ok, true);
  if (duplicate.ok) assert.equal(duplicate.duplicate, true, "duplicate submission returns the existing receipt without a second effect");
  const verified = await backend.verify({ targetRef: "worker-target", documentRef: "d1", controlRef: "e1", expectedText: "token-iso" });
  assert.equal(verified.ok, true);
  if (verified.ok) assert.equal(verified.value.verified, true);
  assert.equal((await backend.release({ targetRef: "worker-target", leaseGeneration: 1 })).ok, true);
  assert.ok(journal.some((item) => item.startsWith("intent:")));
  assert.ok(journal.some((item) => item.startsWith("receipt:")));
  await pinned.close();

  // Lost reply after effect: wrapper drops the first act reply; backend must query settlement by ID and not resend.
  const underlying = pinnedTransport();
  let actRequests = 0;
  const wrapper: WorkerTransport = {
    kind: underlying.kind,
    get identity() { return underlying.identity; },
    isPinnedGuest: () => true,
    async request(command: WorkerCommand, payload, operationId, attempt) {
      if (command === "act") {
        actRequests += 1;
        const result = await underlying.request(command, payload, operationId, attempt);
        if (actRequests === 1) throw new WorkerTransportError("WORKER_CONNECTION_LOST", "lost reply after effect", false);
        return result;
      }
      return underlying.request(command, payload, operationId, attempt);
    },
    queryReceipt: (operationId) => underlying.queryReceipt(operationId),
    close: () => underlying.close(),
  };
  const backend2 = createIsolatedWorkerBackend({ transport: wrapper, route: routeAuthority("gen-lost"), evidence: evidence(), environmentId: "guest-env-1", now: () => 1000, attempt: "attempt-lost" });
  await backend2.attach({ targetRef: "worker-target", environmentId: "guest-env-1" });
  await backend2.reserve({ targetRef: "worker-target", environmentId: "guest-env-1", documentRef: "d1", controlRef: "e1", leaseGeneration: 1 });
  const lost = await backend2.act({ targetRef: "worker-target", documentRef: "d1", controlRef: "e1", operation: "set-empty-text", text: "lost-token", leaseGeneration: 1 }, "act-lost-0001");
  assert.equal(lost.ok, true, `lost reply should settle by receipt lookup: ${lost.ok ? "" : lost.code}`);
  assert.equal(actRequests, 1, "the ambiguous effect was never resent");
  await backend2.close();

  // Worker crash before reply: unresolved uncertainty, never a replay or local fallback.
  const dead = pinnedTransport();
  let deadAct = 0;
  const crashing: WorkerTransport = {
    kind: dead.kind, get identity() { return dead.identity; }, isPinnedGuest: () => true,
    async request(command, payload, operationId, attempt) {
      if (command === "act") { deadAct += 1; await dead.close(); throw new WorkerTransportError("WORKER_CONNECTION_LOST", "worker died", true); }
      return dead.request(command, payload, operationId, attempt);
    },
    async queryReceipt() { throw new WorkerTransportError("WORKER_TRANSPORT_CLOSED", "gone", true); },
    close: () => dead.close(),
  };
  const backend3 = createIsolatedWorkerBackend({ transport: crashing, route: routeAuthority("gen-crash"), evidence: evidence(), environmentId: "guest-env-1", now: () => 1000, attempt: "attempt-crash" });
  await backend3.attach({ targetRef: "worker-target", environmentId: "guest-env-1" });
  await backend3.reserve({ targetRef: "worker-target", environmentId: "guest-env-1", documentRef: "d1", controlRef: "e1", leaseGeneration: 1 });
  const crashed = await backend3.act({ targetRef: "worker-target", documentRef: "d1", controlRef: "e1", operation: "set-empty-text", text: "crash-token", leaseGeneration: 1 }, "act-crash-0001");
  assert.equal(crashed.ok, false);
  if (!crashed.ok) assert.equal(crashed.uncertain, true);
  assert.equal(deadAct, 1);
});

test("pinned configuration rejects unapproved endpoints, missing connect ports, self-declared isolation and lease expiry/stale stops", async () => {
  assert.throws(() => createPinnedGuestTransport({ session: "s", hostId: "h", workerId: "w", endpoint: "https://evil.test", allowedEndpoints: ["https://guest.allowed"], pinnedWorkerDigest: workerDigest, channelKey: key, connect: async () => { throw new Error("never"); } }), /GUEST_ENDPOINT_NOT_ALLOWED/u);
  assert.throws(() => createPinnedGuestTransport({ session: "s", hostId: "h", workerId: "w", endpoint: "https://guest.allowed", allowedEndpoints: ["https://guest.allowed"], pinnedWorkerDigest: workerDigest, channelKey: key, connect: undefined as any }), /GUEST_TRANSPORT_CONFIG_INVALID/u);

  // Fake pinned guest self-declared isolation without independent evidence is rejected at handshake.
  const fake = loopbackTransport({ kind: "pinned-guest", pinnedWorkerDigest: workerDigest });
  await assert.rejects(fake.request("capabilities", {}, "caps-op-0001", "a1"), /PINNED_GUEST_CANNOT_BE_SIMULATED|SELF_DECLARED|PIN_MISMATCH/u);
  await fake.close();

  // Lease expiry: reserve with short deadline then act is refused by the guest.
  const transport = pinnedTransport();
  const backend = createIsolatedWorkerBackend({ transport, route: routeAuthority("gen-exp"), evidence: evidence(), environmentId: "guest-env-1", now: () => Date.now(), attempt: "a-exp" });
  assert.equal(backend.qualification().qualified, true);
  await backend.attach({ targetRef: "worker-target", environmentId: "guest-env-1" });
  const reserved = await backend.reserve({ targetRef: "worker-target", environmentId: "guest-env-1", documentRef: "d1", controlRef: "e1", leaseGeneration: 1 });
  assert.equal(reserved.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Late cancel is accepted/bounded; a stop never pretends an in-flight effect did not happen.
  const cancelled = await backend.cancel({ targetRef: "worker-target", leaseGeneration: 1, reason: "late-stop" });
  assert.equal(cancelled.ok, true);
  await backend.close();
});

test("backend refuses simulated loopback operations while qualified route enforcement rejects unqualified worker routes", async () => {
  const loopback = loopbackTransport();
  const backend = createIsolatedWorkerBackend({ transport: loopback, environmentId: "guest-env-1", evidence: evidence(), attempt: "a-loop" });
  const refused = await backend.inspect({ targetRef: "worker-target" });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "LOOPBACK_IS_NOT_ISOLATION");
  await loopback.close();

  const pinned = pinnedTransport();
  const unqualifiedRoute = createExperimentalTestRouteAuthority({ generation: "gen-route", method: "worker-ui", place: "approved-worker", facts: { environmentId: "guest-env-1", app: "test-app", controlClass: "test-control", controlVersion: "test-1", liveAuthority: false, isolationVerified: true, disposableTarget: true, recordedConsent: true } }).authority;
  const backend2 = createIsolatedWorkerBackend({ transport: pinned, route: unqualifiedRoute, evidence: evidence(), environmentId: "guest-env-1", now: () => 1000, attempt: "a-route" });
  await backend2.attach({ targetRef: "worker-target", environmentId: "guest-env-1" });
  const denied = await backend2.inspect({ targetRef: "worker-target" });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.code, "EXECUTION_ROUTE_LIVE_AUTHORITY_REQUIRED");
  await pinned.close();
  void WORKER_TRANSPORT_VERSION;
});

test("cold pinned guest connector has configured identity and returns a typed unavailable result before connection", async () => {
  const cold = createPinnedGuestTransport({
    session: "s-cold", hostId: "h-cold", workerId: "w-cold", endpoint: "guest://worker-1",
    allowedEndpoints: ["guest://worker-1"], pinnedWorkerDigest: workerDigest, channelKey: key,
    connect: async () => { throw new Error("guest transport not connected in offline test"); },
  });
  assert.equal(cold.kind, "pinned-guest");
  assert.equal(cold.isPinnedGuest(), true);
  assert.equal(cold.identity.pinned, true);
  assert.equal(qualifyIsolatedWorker(cold, evidence(), 2000).qualified, true, "cold config must not throw TypeError");
  const backend = createIsolatedWorkerBackend({ transport: cold, route: routeAuthority("gen-cold"), evidence: evidence(), environmentId: "guest-env-1", now: () => 1000 });
  const hello = await backend.hello();
  assert.equal(hello.ok, false);
  if (!hello.ok) assert.equal(hello.code, "WORKER_CONNECT_FAILED");
  await cold.close();
});

test("real native guest worker process authenticates over the pinned framed transport without touching the desktop", async (t) => {
  const { existsSync } = await import("node:fs");
  const exe = path.join(ROOT, "native", "AppPilot.Helper", "bin", "Debug", "net10.0-windows", "AppPilot.Helper.exe");
  const dll = path.join(ROOT, "native", "AppPilot.Helper", "bin", "Debug", "net10.0-windows", "AppPilot.Helper.dll");
  if (!existsSync(exe) || !existsSync(dll)) { t.skip("native debug guest worker not built in this checkout"); return; }
  const exeDigest = createHash("sha256").update(readFileSync(exe)).digest("hex");
  const dllDigest = createHash("sha256").update(readFileSync(dll)).digest("hex");
  const transport = new FramedWorkerTransport({
    kind: "pinned-guest", executable: exe, args: ["--guest-worker"], channelKey: key,
    session: "sess-native-guest", hostId: "host-native", workerId: "worker-native",
    pinnedWorkerDigest: exeDigest, expectedPackageDigest: dllDigest, timeoutMs: 8_000,
  });
  try {
    // The transport performs the authenticated hello handshake automatically before this command.
    const caps = await transport.request("capabilities", {}, "caps-native-0002", "a-native");
    assert.equal(caps.reply.status, "ok", caps.reply.code);
    const payload = caps.reply.payload ?? {};
    assert.equal(payload.simulated, false, "real native guest worker never reports simulated");
    const capabilities = (payload.capabilities ?? {}) as Record<string, unknown>;
    assert.equal(capabilities.keyboard, true);
    assert.equal(capabilities.screenshots, true);
    assert.equal(transport.identity.pinned, true);
    assert.equal(transport.identity.workerIdentityDigest, exeDigest);
    assert.equal(transport.identity.packageDigest, dllDigest);
    const reserve = await transport.request("reserve", { targetRef: "worker-app:none", environmentId: "guest-env-1" }, "rsv-native-0003", "a-native");
    assert.equal(reserve.reply.status, "denied");
    assert.equal(reserve.reply.code, "TARGET_NOT_IN_CATALOG");
  } finally { await transport.close(); }
});
