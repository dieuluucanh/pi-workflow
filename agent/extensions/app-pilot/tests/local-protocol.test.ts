import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LOCAL_SEMANTIC_COMMANDS, LOCAL_SEMANTIC_FOREGROUND_COMMANDS, LOCAL_SEMANTIC_METHOD, LOCAL_SEMANTIC_PROTOCOL_VERSION,
  LocalSemanticFrameDecoder, LocalSemanticVerifier, canonicalLocalSemanticRequest, decodeLocalSemanticFrame, encodeLocalSemanticFrame,
  receiptFor, signLocalSemanticRequest, targetIdentityOf, validateLocalSemanticEnvelope, validateLocalSemanticRequest,
  validateLocalSemanticResponse, verifyLocalSemanticRequest, type LocalSemanticRequest,
} from "../local-protocol.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = JSON.parse(readFileSync(path.join(ROOT, "tests", "fixtures", "local-semantic-vectors.json"), "utf8")) as { key: string; requests: { name: string; request: LocalSemanticRequest; canonical: string; signature?: string }[] };
const key = Uint8Array.from(Buffer.from(fixture.key, "hex"));
const target = { app: "notepad", processId: 42, processStartUtcTicks: "1234", windowHandle: "10" };
const base = (): LocalSemanticRequest => ({
  version: LOCAL_SEMANTIC_PROTOCOL_VERSION, session: "s1", owner: "a".repeat(32), sequence: 2, command: "inspect",
  method: LOCAL_SEMANTIC_METHOD, environment: "env1", operation: "inspect", target, documentRef: "doc-1", controlRef: "editor-1", deadlineMonoMs: 5000,
});

test("cross-language golden vectors canonicalize and sign identically", () => {
  for (const vector of fixture.requests) {
    assert.equal(canonicalLocalSemanticRequest(vector.request), vector.canonical);
    if (vector.signature) {
      assert.equal(signLocalSemanticRequest(vector.request, key), vector.signature);
      assert.equal(verifyLocalSemanticRequest(vector.request, vector.signature, key), true);
      assert.equal(verifyLocalSemanticRequest({ ...vector.request, payload: { text: "changed" } }, vector.signature, key), false);
    }
  }
  assert.equal(validateLocalSemanticRequest(base()).ok, true);
  assert.equal(targetIdentityOf(target).length, 64);
});

test("closed protocol rejects extra fields, wrong method, unknown commands, foreground commands and old versions", () => {
  assert.equal((validateLocalSemanticRequest({ ...base(), extra: 1 }) as any).code, "EXTRA_FIELD");
  assert.equal((validateLocalSemanticRequest({ ...base(), method: "worker-ui" }) as any).code, "METHOD_MISMATCH");
  assert.equal((validateLocalSemanticRequest({ ...base(), command: "foreground-click" }) as any).code, "UNKNOWN_COMMAND");
  assert.equal((validateLocalSemanticRequest({ ...base(), command: "type" }) as any).code, "UNKNOWN_COMMAND");
  assert.equal((validateLocalSemanticRequest({ ...base(), version: 0 }) as any).code, "PROTOCOL_VERSION_MISMATCH");
  for (const forbidden of LOCAL_SEMANTIC_FOREGROUND_COMMANDS) {
    assert.equal((validateLocalSemanticRequest({ ...base(), command: forbidden }) as any).ok, false, `${forbidden} is never accepted`);
  }
  assert.equal((validateLocalSemanticRequest({ ...base(), target: { ...target, processId: 0 } }) as any).code, "TARGET_INVALID");
  assert.equal((validateLocalSemanticEnvelope({ request: base(), channelKey: "not-hex" }) as any).code, "KEY_INVALID");
  assert.equal((validateLocalSemanticRequest({ ...base(), payload: { text: "x", extra: true } }) as any).code, "PAYLOAD_INVALID");
});

test("verifier enforces sequence replay, expiry, method, binding and signature", () => {
  const now = 1000;
  const verifier = new LocalSemanticVerifier({ key, session: "s1", owner: "a".repeat(32), now: () => now });
  const hello: LocalSemanticRequest = { ...base(), sequence: 1, command: "hello", operation: "handshake", deadlineMonoMs: 5000 };
  const acceptedHello = verifier.accept({ request: hello, channelKey: Buffer.from(key).toString("hex") });
  assert.equal(acceptedHello.ok, true);
  const request: LocalSemanticRequest = { ...base(), command: "reserve", operation: "reserve", leaseId: "b".repeat(64), leaseGeneration: 1, actionDigest: "c".repeat(64), deadlineMonoMs: 5000 };
  const signed = { request, signature: signLocalSemanticRequest(request, key) };
  assert.equal(verifier.accept(signed).ok, true);
  assert.equal((verifier.accept(signed) as any).code, "REPLAY_REJECTED", "replay is refused");
  const next = { ...request, sequence: 3, method: "worker-ui" as any };
  assert.equal((verifier.accept({ request: next, signature: signLocalSemanticRequest({ ...request, sequence: 3 }, key) }) as any).code, "METHOD_MISMATCH");
  const expired = { ...request, sequence: 3, deadlineMonoMs: 999 };
  assert.equal((verifier.accept({ request: expired, signature: signLocalSemanticRequest(expired, key) }) as any).code, "DEADLINE_EXPIRED");
  const unsigned = { ...request, sequence: 3 };
  assert.equal((verifier.accept({ request: unsigned }) as any).code, "AUTHENTICATION_FAILED");
  verifier.close();
});

test("response validation rejects unsolicited extra fields, cross-route receipts and oversized frames", () => {
  const request: LocalSemanticRequest = base();
  const receipt = receiptFor(request);
  const response = { version: LOCAL_SEMANTIC_PROTOCOL_VERSION, session: "s1", owner: request.owner, sequence: 2, command: "inspect", method: "local-uia", status: "ok", code: "LOCAL_SEMANTIC_OBSERVED", receipt };
  assert.equal(validateLocalSemanticResponse(response, request).ok, true);
  assert.equal((validateLocalSemanticResponse({ ...response, extra: 1 }, request) as any).code, "RESPONSE_INVALID");
  assert.equal((validateLocalSemanticResponse({ ...response, receipt: { ...receipt, environment: "other" } }, request) as any).code, "CROSS_ROUTE_RECEIPT");
  assert.equal((validateLocalSemanticResponse({ ...response, receipt: { ...receipt, sequence: 3 } }, request) as any).code, "CROSS_ROUTE_RECEIPT");
  assert.equal((validateLocalSemanticResponse({ ...response, command: "compare" }, request) as any).code, "RESPONSE_BINDING_MISMATCH");
  const frame = encodeLocalSemanticFrame(response);
  assert.deepEqual(decodeLocalSemanticFrame(frame), response);
  const decoder = new LocalSemanticFrameDecoder();
  assert.equal(decoder.push(frame.subarray(0, 2)).length, 0);
  assert.equal(decoder.push(frame.subarray(2)).length, 1);
  assert.throws(() => encodeLocalSemanticFrame({ big: "x".repeat(70 * 1024) }), /frame size/u);
  assert.throws(() => new LocalSemanticFrameDecoder(16).push(Buffer.alloc(30)), /exceeds frame limit/u);
  assert.ok(LOCAL_SEMANTIC_COMMANDS.includes("act-set-empty-text"));
  for (const command of ["invoke", "toggle", "select", "expand-collapse", "set-value", "scroll", "read", "wait"]) assert.ok(LOCAL_SEMANTIC_COMMANDS.includes(command as never), `${command} is a closed v2 background command`);
});

test("v2 node-bound semantic commands enforce payload/node/scene binding, replay and receipts", () => {
  const now = 1000;
  const verifier = new LocalSemanticVerifier({ key, session: "s1", owner: "a".repeat(32), now: () => now });
  assert.equal(verifier.accept({ request: { ...base(), sequence: 1, command: "hello", operation: "handshake", deadlineMonoMs: 5000 }, channelKey: Buffer.from(key).toString("hex") }).ok, true);
  const nodeRequest = (overrides: Record<string, unknown> = {}): LocalSemanticRequest => ({
    ...base(), sequence: 2, command: "set-value", operation: "set-value", documentRef: "doc-1", controlRef: "editor-1",
    sceneRevision: "1".repeat(64), nodeRef: "2".repeat(64), targetIdentity: targetIdentityOf(target),
    leaseId: "b".repeat(64), leaseGeneration: 1, actionDigest: "c".repeat(64), payload: { value: "new", expectedValue: "old" }, deadlineMonoMs: 5000, ...overrides,
  } as LocalSemanticRequest);
  const request = nodeRequest();
  const signed = (r: LocalSemanticRequest) => ({ request: r, signature: signLocalSemanticRequest(r, key) });
  assert.equal(verifier.accept(signed(request)).ok, true);
  assert.equal((verifier.accept(signed(request)) as any).code, "REPLAY_REJECTED");
  const missingNode = nodeRequest({ sequence: 3, nodeRef: undefined });
  assert.equal((verifier.accept(signed(missingNode)) as any).code, "NODE_REFERENCE_REQUIRED");
  const missingScene = nodeRequest({ sequence: 3, sceneRevision: undefined });
  assert.equal((verifier.accept(signed(missingScene)) as any).code, "SCENE_BINDING_REQUIRED");
  const missingOld = nodeRequest({ sequence: 3, payload: { value: "new" } });
  assert.equal((validateLocalSemanticRequest(missingOld) as any).code, "PAYLOAD_INVALID");
  const scrollRequest: LocalSemanticRequest = { ...nodeRequest({ sequence: 4, command: "scroll", operation: "act-scroll", payload: { amount: 120, action: "vertical" } }) } as LocalSemanticRequest;
  assert.equal((validateLocalSemanticRequest(scrollRequest) as any).ok, true);
  assert.equal((validateLocalSemanticRequest({ ...scrollRequest, payload: { amount: 0 } }) as any).code, "PAYLOAD_INVALID");
  assert.equal((validateLocalSemanticRequest({ ...scrollRequest, extra: true }) as any).code, "EXTRA_FIELD");
  const receipt = receiptFor(request);
  const response = { version: LOCAL_SEMANTIC_PROTOCOL_VERSION, session: "s1", owner: request.owner, sequence: request.sequence, command: request.command, method: "local-uia", status: "ok", code: "LOCAL_SEMANTIC_VALUE_VERIFIED", receipt };
  assert.equal(validateLocalSemanticResponse(response, request).ok, true);
  assert.equal((validateLocalSemanticResponse({ ...response, receipt: undefined }, request) as any).code, "RECEIPT_INVALID");
  assert.equal((validateLocalSemanticResponse({ ...response, receipt: { ...receipt, actionDigest: undefined } }, request) as any).code, "CROSS_ROUTE_RECEIPT");
  assert.equal((validateLocalSemanticResponse({ ...response, receipt: { ...receipt, actionDigest: "d".repeat(64) } }, request) as any).code, "CROSS_ROUTE_RECEIPT");
  assert.equal((validateLocalSemanticResponse({ ...response, command: "invoke" }, request) as any).code, "RESPONSE_BINDING_MISMATCH");
  verifier.close();
});
