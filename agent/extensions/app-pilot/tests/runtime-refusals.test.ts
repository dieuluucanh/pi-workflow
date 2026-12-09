/** Runtime-wrapper refusal regressions that need no helper, native transport, capture, or real UI.
 *
 * These cases exercise only the public in-memory consent/runtime seams. A fenced guarded pipeline must
 * never run its prepare/act body, and a retired runtime keeps the established dead-grant reason
 * (NO_LIVE_GRANT) instead of relabelling it as an identity fence. Every case is finite and deterministic.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { AppPilotSessionRuntime } from "../runtime.ts";
import { runGuardedAppPilotEffect } from "../enforcement.ts";
import type { AppPilotTaskIdentity } from "../contracts.ts";

const task: AppPilotTaskIdentity = { rootId: "root-runtime-refusal", taskId: "task-runtime-refusal", attemptId: "attempt-runtime-refusal", sessionId: "session-runtime-refusal", environmentId: "env-runtime-refusal" };
const capturePolicy = { windowHandle: "42", bounds: { x: 0, y: 0, width: 10, height: 10, dpiX: 96, dpiY: 96 }, regions: [{ x: 1, y: 1, width: 1, height: 1 }], coverage: "human-defined-app-regions" as const };
const grantRequest = { appId: "fixture", executable: "C:/Apps/fixture.exe", processId: 42, processStartTime: 1234, data: ["fixture-data"], capturePolicy, origins: ["https://fixture.test"], operations: ["observe", "capture", "click"] as const, lifetimeMs: 60_000 };
const context = { effect: "native-action" as const, operation: "click" as const, appId: "fixture", executable: "C:/Apps/fixture.exe", processId: 42, processStartTime: 1234, provider: "provider-a", model: "vision-a", origin: "https://fixture.test", data: ["fixture-data"] };

function runtimeFixture(): AppPilotSessionRuntime {
  const host = { sessionManager: { getSessionId: () => task.sessionId, getCwd: () => "C:/fixture" }, cwd: "C:/fixture", model: { provider: "provider-a", id: "vision-a" } };
  return new AppPilotSessionRuntime(host, async () => true, () => true, task);
}

test("a fenced guarded pipeline never runs its prepare/act body and preserves the refusal reason", { timeout: 5_000 }, async () => {
  let prepared = 0, acted = 0;
  const result = await runGuardedAppPilotEffect(
    async () => ({ allowed: false as const, reason: "NO_LIVE_GRANT" }),
    { ...context, task },
    async () => { prepared++; return "prepared"; },
    async () => { acted++; },
  );
  assert.deepEqual(result, { allowed: false, reason: "NO_LIVE_GRANT" });
  assert.equal(prepared, 0, "preparation never runs under a fenced check");
  assert.equal(acted, 0, "no effect body runs under a fenced check");
});

test("unknown runtime handles are refused before any guarded body runs", { timeout: 5_000 }, async () => {
  const runtime = runtimeFixture();
  let prepared = 0, acted = 0;
  const result = await runtime.adapter.run(context, Object.freeze({}), async () => { prepared++; return "prepared"; }, async () => { acted++; });
  assert.deepEqual(result, { allowed: false, reason: "UNKNOWN_RUNTIME_HANDLE" });
  assert.equal(prepared, 0);
  assert.equal(acted, 0);
});

test("a retired runtime keeps the revoked-grant reason and never runs the fenced pipeline body", { timeout: 5_000 }, async () => {
  const runtime = runtimeFixture();
  const issued = await runtime.requestHumanGrant(grantRequest);
  assert.equal(issued.granted, true);
  assert.ok(issued.handle);
  assert.equal((await runtime.adapter.authorize(context, issued.handle!)).allowed, true, "the fixture starts from a live grant");
  runtime.revoke(issued.handle);
  await runtime.stopAndDrain();

  let bodyRan = 0;
  const revokedReason = await runtime.runOwnedForLifecycle(async () => { bodyRan++; return "ran"; }, () => runtime.retiredReason(issued.handle, context));
  assert.equal(revokedReason, "NO_LIVE_GRANT", "an already-revoked grant keeps its established grant reason");
  const absentReason = await runtime.runOwnedForLifecycle(async () => { bodyRan++; return "ran"; }, () => runtime.retiredReason(undefined, context));
  assert.equal(absentReason, "STALE_RUNTIME_IDENTITY", "a pipeline with no consultable dead grant stays an identity fence");
  assert.equal(bodyRan, 0, "neither refusal executes the pipeline body");
});
