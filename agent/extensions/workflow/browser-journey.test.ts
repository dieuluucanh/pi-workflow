import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BrowserJourneyAdapter,
  BrowserJourneyFrameDecoder,
  BROWSER_JOURNEY_LIMITS,
  encodeBrowserJourneyFrame,
  validateBrowserJourneyRequest,
  type BrowserJourneyRequest,
  type BrowserJourneyResponse,
  type BrowserJourneyTransport,
} from "./browser-journey.ts";

const ORIGIN = "http://127.0.0.1:4123";
const BUILD = "test-build";

function reply(
  request: BrowserJourneyRequest,
  value: unknown,
  token = request.observationToken,
): BrowserJourneyResponse {
  return {
    version: 1,
    jobId: request.jobId,
    sequence: request.sequence,
    observationToken: token,
    deadline: request.deadline,
    operation: request.operation,
    ok: true,
    value,
  };
}

function defaultValue(request: BrowserJourneyRequest): unknown {
  switch (request.operation) {
    case "prepare":
      return {
        ready: true,
        build: request.payload.expectedBuild,
        origin: new URL(String(request.payload.origin)).origin,
      };
    case "observe":
      return {
        url: ORIGIN,
        text: "Receipt desk Log in",
        elements: [{ id: "login-submit", text: "Log in", visible: true }],
      };
    case "act": return { accepted: true };
    case "reset": return { reset: true };
    case "stop": return { stopped: true };
    case "dispose": return { disposed: true };
  }
}

function harness(
  handler?: (request: BrowserJourneyRequest) => unknown | Promise<unknown>,
): {
  transport: BrowserJourneyTransport;
  requests: BrowserJourneyRequest[];
  disposed: () => number;
} {
  const requests: BrowserJourneyRequest[] = [];
  let disposeCount = 0;
  return {
    requests,
    disposed: () => disposeCount,
    transport: {
      async request(request) {
        requests.push(request);
        if (handler) return handler(request);
        const token = request.operation === "prepare" || request.operation === "reset"
          ? `token-${request.sequence}`
          : request.observationToken;
        return reply(request, defaultValue(request), token);
      },
      async dispose() { disposeCount += 1; },
    },
  };
}

function adapter(
  transport: BrowserJourneyTransport,
  options: { timeoutMs?: number; limits?: Partial<typeof BROWSER_JOURNEY_LIMITS> } = {},
): BrowserJourneyAdapter {
  return new BrowserJourneyAdapter({
    transport,
    jobId: "job-row8-test",
    observationToken: "initial-token",
    timeoutMs: options.timeoutMs ?? 1_000,
    limits: options.limits,
  });
}

async function prepare(client: BrowserJourneyAdapter): Promise<void> {
  const result = await client.prepare({ origin: ORIGIN, expectedBuild: BUILD });
  assert.equal(result.ok, true);
}

test("all six lifecycle operations carry bound envelopes and monotonic sequences", async () => {
  const h = harness();
  const client = adapter(h.transport);
  await prepare(client);
  assert.equal((await client.observe()).ok, true);
  assert.equal((await client.act({ action: "click", elementId: "login-submit" })).ok, true);
  assert.equal((await client.reset({ freshContext: true })).ok, true);
  assert.equal((await client.stop()).ok, true);
  assert.equal((await client.dispose()).ok, true);
  assert.deepEqual(h.requests.map((request) => request.operation), [
    "prepare", "observe", "act", "reset", "stop", "dispose",
  ]);
  h.requests.forEach((request, index) => {
    assert.equal(request.version, 1);
    assert.equal(request.jobId, "job-row8-test");
    assert.equal(request.sequence, index + 1);
    assert.equal(typeof request.observationToken, "string");
    assert.ok(request.observationToken.length > 0);
    assert.ok(request.deadline > 0);
  });
  assert.equal(h.disposed(), 1);
});

test("stale elements, duplicate actions and denied origins are rejected before dispatch", async () => {
  const h = harness();
  const client = adapter(h.transport);
  await prepare(client);
  await client.observe();
  assert.equal((await client.act({ action: "click", elementId: "login-submit" })).ok, true);
  const count = h.requests.length;
  const duplicate = await client.act({ action: "click", elementId: "login-submit" });
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.code, "duplicate_action");
  assert.equal(h.requests.length, count);
  await client.reset();
  const stale = await client.act({ action: "click", elementId: "login-submit" });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "stale_element");
  const denied = await client.act({ action: "navigate", url: "https://example.invalid/" });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.code, "origin_denied");
  assert.equal(h.requests.length, count + 1, "only reset reached the transport");
  await client.dispose();
});

test("oversized action input and capture data are refused", async () => {
  const h = harness((request) => {
    if (request.operation === "observe") {
      return reply(request, {
        url: ORIGIN,
        text: "capture",
        elements: [],
        capture: "x".repeat(BROWSER_JOURNEY_LIMITS.maxCaptureBytes + 1),
      }, request.observationToken);
    }
    return reply(request, defaultValue(request));
  });
  const client = adapter(h.transport, {
    limits: { maxFrameBytes: 128 * 1024, maxCaptureBytes: 1_024 },
  });
  await prepare(client);
  const oversizedAction = await client.act({
    action: "fill",
    elementId: "login-submit",
    value: "x".repeat(5_000),
  });
  assert.equal(oversizedAction.ok, false);
  assert.equal(h.requests.length, 1);
  const capture = await client.observe();
  assert.equal(capture.ok, false);
  if (!capture.ok) assert.equal(capture.code, "capture_too_large");
  await client.dispose();
});

test("startup deadline expires and disposal still cleans the owned transport", async () => {
  const h = harness(() => new Promise(() => undefined));
  const client = adapter(h.transport, { timeoutMs: 10 });
  const result = await client.prepare({ origin: ORIGIN, expectedBuild: BUILD });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "deadline_exceeded");
  await client.dispose();
  assert.equal(h.disposed(), 1);
});

test("stale response tokens and unexpected request fields fail closed", async () => {
  const h = harness((request) => {
    const token = request.operation === "observe" ? "wrong-token" : request.observationToken;
    return reply(request, defaultValue(request), token);
  });
  const client = adapter(h.transport);
  await prepare(client);
  const observed = await client.observe();
  assert.equal(observed.ok, false);
  if (!observed.ok) assert.equal(observed.code, "stale_observation");
  await client.dispose();
  const invalid = validateBrowserJourneyRequest({ version: 1, unexpected: true });
  assert.equal(invalid.ok, false);
});

test("dispose retries transport cleanup without repeating the protocol action", async () => {
  const h = harness();
  let attempts = 0;
  h.transport.dispose = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("temporary cleanup failure");
  };
  const client = adapter(h.transport);
  await prepare(client);
  const first = await client.dispose();
  assert.equal(first.ok, false);
  if (!first.ok) assert.equal(first.code, "cleanup_error");
  const second = await client.dispose();
  assert.equal(second.ok, true);
  assert.equal(attempts, 2);
  assert.deepEqual(h.requests.map((request) => request.operation), ["prepare", "dispose"]);
});

test("length-prefixed frames enforce byte and step bounds", () => {
  const value = { hello: "world" };
  const encoded = encodeBrowserJourneyFrame(value);
  const decoder = new BrowserJourneyFrameDecoder(1_024, 2_048, 2);
  const frames = decoder.push(encoded);
  assert.equal(frames.length, 1);
  assert.deepEqual(JSON.parse(frames[0]!.toString("utf8")), value);
  assert.throws(() => decoder.push(Buffer.alloc(BROWSER_JOURNEY_LIMITS.maxFrameBytes + 5)));
  const stepDecoder = new BrowserJourneyFrameDecoder(1_024, 4_096, 1);
  stepDecoder.push(encoded);
  assert.throws(() => stepDecoder.push(encoded));
});
