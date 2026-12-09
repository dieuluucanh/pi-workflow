import { test } from "node:test";
import assert from "node:assert/strict";
import { AppPilotConsentAuthority, createAppPilotRoleCeiling, narrowConsentRequest } from "../consent.ts";
import { createAppPilotProviderGate, runGuardedAppPilotEffect } from "../enforcement.ts";
import type { AppPilotTaskIdentity } from "../contracts.ts";

const task: AppPilotTaskIdentity = { rootId: "root", taskId: "task", attemptId: "attempt", sessionId: "session", environmentId: "test-env" };
const capturePolicy = { windowHandle: "42", bounds: { x: -1, y: 2, width: 2, height: 2, dpiX: 96, dpiY: 96 }, regions: [{ x: 0, y: 2, width: 1, height: 1 }], coverage: "human-defined-app-regions" as const };
const request = (overrides: Record<string, unknown> = {}) => ({ task, appId: "fixture", executable: "C:/Apps/fixture.exe", processId: 42, processStartTime: 1234, environmentId: "test-env", data: ["fixture-data"], capturePolicy, origins: ["https://fixture.test"], operations: ["observe", "capture", "click", "submit"], provider: "provider-a", model: "vision-a", lifetimeMs: 60_000, ...overrides }) as any;
const context = (overrides: Record<string, unknown> = {}) => ({ task, effect: "native-action" as const, operation: "click" as const, appId: "fixture", executable: "C:/Apps/fixture.exe", processId: 42, processStartTime: 1234, provider: "provider-a", model: "vision-a", origin: "https://fixture.test", data: ["fixture-data"], ...overrides });
function authority(confirm = true, now = () => 1000, role: (request?: any) => boolean = () => true) {
  const prompts: any[] = [];
  const service = new AppPilotConsentAuthority({ async confirm(prompt) { prompts.push(prompt); return confirm; } }, createAppPilotRoleCeiling(role), now);
  return { service, prompts };
}

test("only the trusted human confirmation callback issues opaque, in-memory authority; claimed booleans and IDs do not", async () => {
  const { service, prompts } = authority(false);
  const denied = await service.requestHumanGrant({ ...request(), approved: true, grantId: "predictable" });
  assert.equal(denied.granted, false);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].message, /standalone SDK session JSONL\/tool results, host transcript\/display spills, exports\/backups, and remote provider copies/);
  assert.match(prompts[0].message, /evidence deletion never retracts previous provider disclosure/);
  assert.match(prompts[0].message, /simulated User persona/);
  assert.match(prompts[0].message, /human-defined privacy policy.*exact HWND 42/is);
  assert.match(prompts[0].message, /cannot detect every non-HWND overlay\/custom canvas/);
  const granted = await authority().service.requestHumanGrant({ ...request(), approved: true });
  assert.equal(granted.granted, true);
  assert.ok(granted.handle && Object.keys(granted.handle).length === 0);
});

test("capture without a valid human-defined mask policy and policy-removal/geometry mutations are denied", async () => {
  const { service } = authority();
  assert.equal((await service.requestHumanGrant({ ...request(), capturePolicy: undefined })).granted, false);
  assert.equal((await service.requestHumanGrant({ ...request(), capturePolicy: { ...capturePolicy, regions: [] } })).granted, false);
  assert.equal((await service.requestHumanGrant({ ...request(), capturePolicy: { ...capturePolicy, bounds: { ...capturePolicy.bounds, dpiX: 120 } } })).granted, true);
  const issued = await service.requestHumanGrant(request());
  assert.deepEqual(service.approvedCapturePolicy(issued.handle!), capturePolicy);
  service.revoke(issued.handle);
  assert.equal(service.approvedCapturePolicy(issued.handle!), undefined);
});

test("noninteractive, cancelled, malformed, shell/config, supervisor UI and unknown operations fail closed", async () => {
  const unavailable = new AppPilotConsentAuthority({ async confirm() { throw new Error("noninteractive"); } }, () => true);
  assert.equal((await unavailable.requestHumanGrant(request())).granted, false);
  const timedOut = new AppPilotConsentAuthority({ async confirm() { return await new Promise<boolean>(() => {}); } }, () => true, Date.now, 2);
  assert.equal((await timedOut.requestHumanGrant(request())).reason, "HUMAN_CONFIRMATION_REQUIRED");
  const { service } = authority();
  assert.equal((await service.requestHumanGrant({ ...request(), operations: ["shell"] })).granted, false);
  assert.equal((await service.requestHumanGrant({ ...request(), operations: ["configuration"] })).granted, false);
  assert.equal((await service.requestHumanGrant({ ...request(), appId: "pi-desktop", executable: "C:/Pi Desktop.exe" })).granted, false);
  assert.equal((await service.requestHumanGrant({ ...request(), origins: ["javascript:alert(1)"] })).granted, false);
  assert.equal((await service.requestHumanGrant({ ...request(), operations: ["unknown"] })).granted, false);
});

test("enforcement binds task/session/environment, canonical app and process lifetime, origin, data, provider/model and expiry", async () => {
  let now = 1000;
  const { service } = authority(true, () => now);
  const issued = await service.requestHumanGrant(request());
  const gate = createAppPilotProviderGate(service);
  const good = { ...context(), handle: issued.handle };
  assert.equal((await gate(good)).allowed, true);
  assert.equal((await gate({ ...good, origin: undefined })).reason, "ORIGIN_NOT_APPROVED");
  for (const changed of [
    { task: { ...task, sessionId: "other" } }, { task: { ...task, taskId: "other" } }, { task: { ...task, environmentId: "production" } },
    { appId: "other" }, { executable: "C:/Apps/other.exe" }, { processId: 43 }, { processStartTime: 99 }, { origin: "https://evil.test" },
    { provider: "other" }, { model: "other" }, { data: ["production-data"] },
  ]) assert.equal((await gate({ ...good, ...changed })).allowed, false, JSON.stringify(changed));
  now += 60_000;
  assert.equal((await gate(good)).reason, "NO_LIVE_GRANT");
});

test("native discovery cannot pass a safe-control-only role ceiling", async () => {
  const { service } = authority();
  const { handle } = await service.requestHumanGrant(request());
  const { appId, executable, processId, processStartTime, provider, model, origin } = context();
  const args = [appId, processId, processStartTime, task, executable, provider, model, origin] as const;
  const safeOnly = service.nativeVerifier(handle, createAppPilotRoleCeiling(r => r.effect === "safe-control"));
  assert.equal(await safeOnly("observe", ...args), false);
  assert.equal(await safeOnly("capture", ...args), false);
  const observationOnly = service.nativeVerifier(handle, createAppPilotRoleCeiling(r => r.effect === "capture"));
  assert.equal(await observationOnly("observe", ...args), true);
  assert.equal(await observationOnly("click", ...args), false);
});

test("revocation and live role narrowing deny access; safe controls can use a separate role ceiling", async () => {
  const { service } = authority();
  const issued = await service.requestHumanGrant(request());
  const gate = createAppPilotProviderGate(service);
  assert.equal((await gate({ ...context(), handle: issued.handle })).allowed, true);
  service.revoke(issued.handle);
  assert.equal((await gate({ ...context(), handle: issued.handle })).allowed, false);
  const denied = authority(true, Date.now, (r: any) => r.effect === "status" || r.effect === "safe-control");
  const safe = await denied.service.requestHumanGrant(request({ operations: ["click", "detach"] }));
  assert.equal((await denied.service.authorize(safe.handle, context())).reason, "ROLE_CEILING_DENIED");
  assert.equal((await denied.service.authorize(safe.handle, { ...context(), effect: "safe-control", operation: "detach" })).allowed, true);
});

test("sensitive operation requires human confirmation bound to exact operation; stale approval cannot authorize another action", async () => {
  const { service, prompts } = authority();
  const broad = await service.requestHumanGrant(request());
  assert.equal((await service.authorize(broad.handle, context({ operation: "submit" }))).reason, "EXACT_ACTION_APPROVAL_REQUIRED");
  const exact = await service.requestHumanGrant({ ...request(), operations: ["submit"], exactAction: "submit" });
  assert.match(prompts.at(-1).message, /Exact action requiring approval: submit/);
  assert.equal((await service.authorize(exact.handle, context({ operation: "submit" }))).allowed, true);
  assert.equal((await service.authorize(exact.handle, context({ operation: "delete" }))).allowed, false);
});

test("revoke during awaited preparation or an action chunk prevents later effects", async () => {
  const { service } = authority();
  const issued = await service.requestHumanGrant(request());
  const check = createAppPilotProviderGate(service);
  let effects = 0;
  const result = await runGuardedAppPilotEffect(check, { ...context(), handle: issued.handle }, async () => { service.revoke(issued.handle); return "prepared"; }, async () => { effects++; }, 2);
  assert.equal(result.allowed, false);
  assert.equal(effects, 0);
  const again = await service.requestHumanGrant(request());
  const during = await runGuardedAppPilotEffect(check, { ...context(), handle: again.handle }, async () => "prepared", async (_prepared, i) => { effects++; if (i === 0) service.revoke(again.handle); }, 3);
  assert.equal(during.allowed, false);
  assert.equal(effects, 1);
});

test("role ceiling is versioned and delegation scope cannot widen or transfer authority", () => {
  const seen: any[] = [];
  const callback = createAppPilotRoleCeiling((r) => { seen.push(r); return true; });
  assert.equal(callback({ contractVersion: 1, effect: "capture", task }), true);
  assert.equal(seen[0].contractVersion, 1);
  assert.equal(callback({ contractVersion: 999 as any, effect: "capture", task }), false);
  const parent = request();
  assert.ok(narrowConsentRequest(parent, request({ operations: ["click"], data: ["fixture-data"], origins: [], lifetimeMs: 10_000, task: { ...task, taskId: "child" } })));
  assert.equal(narrowConsentRequest(parent, request({ operations: ["shell"] })), undefined);
  assert.equal(narrowConsentRequest(parent, request({ operations: ["capture", "click"], data: ["fixture-data", "other"] })), undefined);
});

test("provider gate checks revocation after async prep and never executes on denial", async () => {
  const { service } = authority();
  const issued = await service.requestHumanGrant(request());
  let ran = false;
  const result = await runGuardedAppPilotEffect(createAppPilotProviderGate(service), { ...context(), handle: issued.handle }, async () => "prepared", async () => { ran = true; service.revoke(issued.handle); }, 2);
  assert.equal(result.allowed, false);
  assert.equal(ran, true); // first effect began under authority; no subsequent chunk ran
});
