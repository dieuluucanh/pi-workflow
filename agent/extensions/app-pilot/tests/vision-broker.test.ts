import { test } from "node:test";
import assert from "node:assert/strict";

import { APP_PILOT_VISION_TERMS, createVisionBroker, type VisionCapture, type VisionTransport } from "../vision-broker.ts";

const config = { endpoint: "https://broker.example.test/v1/chat/completions", model: "vision-1", provider: "provider-v" };
const capture: VisionCapture = {
  bytes: Buffer.from("redacted-png"),
  sha256: "a".repeat(64), frameId: "b".repeat(64), observedFrameId: "c".repeat(64),
  bounds: { x: 0, y: 0, width: 10, height: 10 }, privacyMaskTag: "pm_0123456789abcdef",
};
const onlyText = JSON.stringify({ choices: [{ message: { role: "assistant", content: "A Save button is at (12, 30)." } }] });

function broker(overrides: Partial<Parameters<typeof createVisionBroker>[0]> = {}, transport?: VisionTransport) {
  let calls = 0;
  const deps = {
    config, apiKey: "test-key",
    capture: async () => capture,
    consent: async () => true,
    authorize: () => true,
    transport: transport ?? (async () => { calls++; return { status: 200, body: onlyText }; }),
    now: () => 1_000,
    ...overrides,
  } as Parameters<typeof createVisionBroker>[0];
  const instance = createVisionBroker(deps);
  return { describe: instance.describe, calls: () => calls };
}

test("an unconfigured or invalid broker refuses without any request", async () => {
  for (const overrides of [{ config: undefined }, { config: { ...config, endpoint: "http://broker.example.test/v1/chat/completions" } }, { apiKey: undefined }]) {
    let called = false;
    const deps: any = { config, apiKey: "k", capture: async () => capture, consent: async () => true, authorize: () => true, transport: async () => { called = true; return { status: 200, body: onlyText }; }, ...overrides };
    const result = await createVisionBroker(deps).describe({ captureId: "ev_" + "d".repeat(32) });
    assert.equal(result.ok, false);
    assert.equal(called, false);
  }
});

test("a denied disclosure, a consumed capture and a lost authority never write the image", async () => {
  const denied = broker({ consent: async () => false });
  const refused = await denied.describe({ captureId: "ev_" + "d".repeat(32) });
  assert.equal(refused.ok, false); assert.equal((refused as any).code, "DISCLOSURE_DECLINED"); assert.equal(denied.calls(), 0);

  const allowed = broker();
  const first = await allowed.describe({ captureId: "ev_" + "e".repeat(32) });
  assert.equal(first.ok, true); assert.equal(allowed.calls(), 1);
  assert.match((first as any).text, /trust="untrusted"/);
  assert.equal((first as any).text.includes("base64"), false);
  const replay = await allowed.describe({ captureId: "ev_" + "e".repeat(32) });
  assert.equal(replay.ok, false); assert.equal((replay as any).code, "LEASE_CONSUMED"); assert.equal(allowed.calls(), 1);

  let authorized = true;
  const revoked: VisionTransport = async (request) => { if (!request.afterTls()) throw new Error("authority lost"); return { status: 200, body: onlyText }; };
  const lost = broker({ authorize: () => authorized, transport: revoked });
  authorized = false;
  const lostResult = await lost.describe({ captureId: "ev_" + "f".repeat(32) });
  assert.equal(lostResult.ok, false); assert.equal((lostResult as any).code, "AUTHORITY_DENIED"); assert.equal(lost.calls(), 0);
});

test("only bounded plain text is returned; tool calls, media and oversized bodies are refused", async () => {
  for (const body of [
    JSON.stringify({ choices: [{ message: { content: "ok", tool_calls: [{ id: "x" }] } }] }),
    JSON.stringify({ choices: [{ message: { content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] } }] }),
    JSON.stringify({ choices: [{ message: { content: "x".repeat(20_000) } }] }),
    "not json",
  ]) {
    const b = broker({}, async () => ({ status: 200, body }));
    const result = await b.describe({ captureId: "ev_" + "a".repeat(32) });
    assert.equal(result.ok, false);
    assert.equal(result.ok ? "" : result.code.startsWith("VISION_RESPONSE_") || result.code === "VISION_RESPONSE_INVALID" || result.code === "VISION_RESPONSE_TOO_LARGE" || result.code === "VISION_RESPONSE_UNSUPPORTED", true);
  }
  const redirect = broker({}, async () => ({ status: 302, body: "" }));
  const redirected = await redirect.describe({ captureId: "ev_" + "9".repeat(32) });
  assert.equal(redirected.ok, false); assert.equal((redirected as any).code, "VISION_HTTP_ERROR");
  const ok = broker();
  const result = await ok.describe({ captureId: "ev_" + "1".repeat(32) });
  assert.equal(result.ok, true);
  assert.match((result as any).text, new RegExp(`terms="${APP_PILOT_VISION_TERMS.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  assert.equal((result as any).receipt.responseChars, "A Save button is at (12, 30).".length);
});

test("host-owned broker consumption survives per-tool-call broker reconstruction", async () => {
  const shared = new Set<string>();
  const first = broker({ consumed: shared });
  const captureId = "ev_" + "7".repeat(32);
  assert.equal((await first.describe({ captureId })).ok, true);
  const second = broker({ consumed: shared });
  const replay = await second.describe({ captureId });
  assert.equal(replay.ok, false);
  assert.equal(replay.ok ? "" : replay.code, "LEASE_CONSUMED");
  assert.equal(second.calls(), 0, "a reconstructed broker must not send a second disclosure");
  const fresh = "ev_" + "8".repeat(32);
  assert.equal((await second.describe({ captureId: fresh })).ok, true, "a fresh capture remains allowed");
});
