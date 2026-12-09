import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalNativeGrantWire, NativeGrantWireVerifier, signNativeGrantWire, verifyNativeGrantWire, type NativeGrantWire } from "../native-grant-wire.ts";

const key = Uint8Array.from({ length: 32 }, (_, i) => i);
const message: NativeGrantWire = { version: 2, session: "s", task: "t", attempt: "a", environment: "e", generation: "g", workerPid: 7, workerStartUtcTicks: "9223372036854775807", app: "app", processId: 42, processStartUtcTicks: "9223372036854775806", provider: "p", model: "m", purpose: "discovery", operation: "observe", windowHandle: "0", frameId: "", frame: "f", x: 0, y: 0, width: 0, height: 0, dpiX: 0, dpiY: 0, capturedAtUtcTicks: "0", payload: "{}", payloadDigest: "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a", nonce: "0123456789abcdef0123456789abcdef", sequence: 1, issuedAtMs: 1000, expiresAtMs: 2000 };
const signature = "b0eff36edb3600ac72a07103d4eca7fa86f584a5e31efa99d224bcf4a46f1e33";
const binding = { session: "s", task: "t", attempt: "a", environment: "e", generation: "g", workerPid: 7, workerStartUtcTicks: "9223372036854775807" };

test("canonical authenticated wire matches shared large-process-start golden vector", () => {
  assert.equal(canonicalNativeGrantWire(message), '[2,"s","t","a","e","g",7,"9223372036854775807","app",42,"9223372036854775806","p","m","discovery","observe","0","","f",0,0,0,0,0,0,"0","{}","44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a","0123456789abcdef0123456789abcdef",1,1000,2000]');
  assert.equal(signNativeGrantWire(message, key), "b0eff36edb3600ac72a07103d4eca7fa86f584a5e31efa99d224bcf4a46f1e33");
  assert.equal(verifyNativeGrantWire(message, signature, key), true);
  assert.equal(verifyNativeGrantWire({ ...message, operation: "delete" }, signature, key), false);
  assert.equal(verifyNativeGrantWire({ ...message, payload: "{\"operation\":\"capture\"}" }, signature, key), false, "payload tampering is bound to the signed digest and canonical MAC");
  const changedPayload = "{\"operation\":\"capture\"}";
  const changedDigest = createHash("sha256").update(changedPayload).digest("hex");
  assert.equal(verifyNativeGrantWire({ ...message, payload: changedPayload, payloadDigest: changedDigest }, signature, key), false, "a changed payload plus matching digest still invalidates the canonical signature");
});

test("canonical wire keeps Unicode, quotes, backslashes and separators byte-stable across JS and .NET", () => {
  const payload = JSON.stringify({ operation: "type", x: 0, y: 0, endX: 0, endY: 0, amount: 0, text: "a\"b\\c😀漢\u2028\u00a0\ufeff", chord: null, waitMs: 0 });
  const unicode: NativeGrantWire = { ...message, app: "C:/应用/😀/\"A\"\\B", frame: "look/😀\\漢\u2028\u2029", payload, payloadDigest: createHash("sha256").update(payload, "utf8").digest("hex") };
  // Shared literal also asserted by the .NET verifier golden test.
  const expected = '[2,"s","t","a","e","g",7,"9223372036854775807","C:/应用/😀/\\"A\\"\\\\B",42,"9223372036854775806","p","m","discovery","observe","0","","look/😀\\\\漢\u2028\u2029",0,0,0,0,0,0,"0",' + JSON.stringify(payload) + ',"' + unicode.payloadDigest + '","0123456789abcdef0123456789abcdef",1,1000,2000]';
  assert.equal(canonicalNativeGrantWire(unicode), expected);
  assert.equal(verifyNativeGrantWire(unicode, signNativeGrantWire(unicode, key), key), true);
});

test("unpaired UTF-16 surrogates are rejected before signing instead of producing an unadmittable MAC", () => {
  for (const bad of ["\ud800", "\udc00", "a\ud800b", "\ud800\ud800"]) {
    const candidate = { ...message, app: bad };
    assert.throws(() => signNativeGrantWire(candidate, key), /invalid native grant wire/u, `signed lone surrogate ${JSON.stringify(bad)}`);
  }
  const badPayload = "{\"text\":\"\ud800\"}";
  assert.throws(() => signNativeGrantWire({ ...message, payload: badPayload, payloadDigest: createHash("sha256").update(badPayload, "utf8").digest("hex") }, key), /invalid native grant wire/u);
});

test("private wire verification binds owner/task/environment and rejects forgery, replay, expiry, and excessive lifetime", () => {
  let now = 1000;
  const verifier = new NativeGrantWireVerifier(key, binding, () => now, 1000);
  assert.equal(verifier.accept(message, "0".repeat(64)), false);
  assert.equal(verifier.accept({ ...message, task: "other" }, signature), false);
  assert.equal(verifier.accept(message, signature), true);
  assert.equal(verifier.accept(message, signature), false, "replayed sequence is rejected");
  assert.equal(verifier.accept({ ...message, sequence: 2 }, signature), false, "sequence modification invalidates signature");
  const second = { ...message, sequence: 2, nonce: "1123456789abcdef0123456789abcdef" };
  assert.equal(verifier.accept(second, signNativeGrantWire(second, key)), true);
  now = 3000;
  const expired = { ...message, sequence: 3, issuedAtMs: 1000, expiresAtMs: 2000, nonce: "2123456789abcdef0123456789abcdef" };
  assert.equal(verifier.accept(expired, signNativeGrantWire(expired, key)), false);
  const tooLong = { ...message, sequence: 3, issuedAtMs: now, expiresAtMs: now + 1001, nonce: "3123456789abcdef0123456789abcdef" };
  assert.equal(verifier.accept(tooLong, signNativeGrantWire(tooLong, key)), false);
});
