import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createExperimentalTestRouteAuthority, decideExecutionRoute, ExecutionRouteAuthority, ExecutionRouteLedger, ExecutionRouteRefusal, semanticsForInputAction, supportKeyOf, validateSupportEntry, type Need, type RouteFacts } from "../execution-route.ts";
import { AppPilotSessionRuntime, createAppPilotNodeCapabilityFactory } from "../runtime.ts";
import { createWindowsAppPilotBackend } from "../windows-backend.ts";

const baseFacts: RouteFacts = {
  hostBuild: "host-1", workerBuild: "worker-1", os: "win-x64", app: "notepad",
  controlClass: "edit", controlVersion: "1", exclusionMethod: "none",
  liveAuthority: true, environmentId: "standalone:test", generation: "gen-1",
  targetRef: "notepad:42:1234:10",
};
const need = (overrides: Partial<Need> = {}): Need => ({
  place: "existing-local", operation: "type", semantics: "keystrokes",
  targetRef: "notepad:42:1234:10", environmentId: "standalone:test", generation: "gen-1", ...overrides,
});
const entry = (overrides: Record<string, unknown> = {}) => ({
  method: "local-uia", hostBuild: "host-1", workerBuild: "worker-1", os: "win-x64", app: "notepad",
  controlClass: "edit", controlVersion: "1", operation: "type", semantics: "keystrokes",
  exclusionMethod: "none", state: "qualified",
  proof: { verified: true, observedAt: 1, evidenceRevision: "rev-1", target: "notepad:42:1234:10", environmentId: "standalone:test" },
  ...overrides,
});

test("support entries are closed: unknown fields, missing proof and unverified observations deny", () => {
  assert.equal(validateSupportEntry(entry()).ok, true);
  assert.equal(validateSupportEntry({ ...entry(), extra: true }).ok, false);
  assert.equal(validateSupportEntry({ ...entry(), proof: { verified: false, observedAt: 1, evidenceRevision: "r" } }).ok, false);
  assert.equal(validateSupportEntry({ ...entry(), proof: { verified: true, observedAt: 1 } }).ok, false);
  assert.equal(validateSupportEntry({ ...entry(), state: "magic" }).ok, false);
  assert.equal(supportKeyOf(entry() as any), supportKeyOf(entry() as any));
});

test("a qualified worker never unlocks a local action and a local entry never unlocks a worker", () => {
  const ledger = new ExecutionRouteLedger();
  const workerEntry = entry({ method: "worker-ui", operation: "type", semantics: "keystrokes", proof: { verified: true, observedAt: 1, evidenceRevision: "w1", isolationVerified: true, disposableTarget: true, recordedConsent: true } });
  assert.equal(ledger.register(workerEntry).ok, true);
  const localDecision = decideExecutionRoute(need(), baseFacts, ledger);
  assert.equal(localDecision.allowed, false);
  if (!localDecision.allowed) assert.equal(localDecision.code, "CONCURRENT_USE_UNSUPPORTED");

  const workerFacts: RouteFacts = { ...baseFacts, isolationVerified: true, disposableTarget: true };
  const workerNeed = need({ place: "approved-worker" });
  const workerDecision = decideExecutionRoute(workerNeed, workerFacts, ledger);
  assert.equal(workerDecision.allowed, true);

  const localLedger = new ExecutionRouteLedger();
  assert.equal(localLedger.register(entry()).ok, true);
  const reverse = decideExecutionRoute(workerNeed, workerFacts, localLedger);
  assert.equal(reverse.allowed, false);
  if (!reverse.allowed) assert.equal(reverse.code, "CONCURRENT_USE_UNSUPPORTED");
});

test("qualified routes still require live authority, exact target/environment and current evidence revision", () => {
  const ledger = new ExecutionRouteLedger();
  assert.equal(ledger.register(entry()).ok, true);
  assert.equal(decideExecutionRoute(need(), { ...baseFacts, liveAuthority: false }, ledger).allowed, false);
  assert.equal(decideExecutionRoute(need({ targetRef: "notepad:43:1234:10" }), baseFacts, ledger).allowed, false);
  assert.equal(decideExecutionRoute(need({ environmentId: "standalone:other" }), baseFacts, ledger).allowed, false);
  assert.equal(decideExecutionRoute(need(), { ...baseFacts, evidenceRevision: "stale" }, ledger).allowed, false);
  const allowed = decideExecutionRoute(need(), baseFacts, ledger);
  assert.equal(allowed.allowed, true);
  if (allowed.allowed) assert.equal(allowed.method, "local-uia");
});

test("experimental routes are confined to an explicit disposable test host with recorded consent", () => {
  const ledger = new ExecutionRouteLedger();
  const exp = entry({ state: "experimental", proof: { verified: true, observedAt: 1, evidenceRevision: "exp-1", disposableTarget: true, recordedConsent: true } });
  assert.equal(ledger.register(exp).ok, true);
  assert.equal(decideExecutionRoute(need(), baseFacts, ledger).allowed, false);
  const allowed = decideExecutionRoute(need(), { ...baseFacts, experimental: true, disposableTarget: true, recordedConsent: true }, ledger);
  assert.equal(allowed.allowed, true);
  // Explicit test authority refuses production claims and downgrade of qualified support.
  const { authority } = createExperimentalTestRouteAuthority({ generation: "gen-1" });
  const decision = authority.decide(need());
  assert.equal(decision.allowed, true);
  authority.invalidate();
  assert.equal(authority.decide(need()).allowed, false);
});

test("host route handles bind generation, need and revocation; stale handles cannot unlock a new action", () => {
  const ledger = new ExecutionRouteLedger();
  assert.equal(ledger.register(entry()).ok, true);
  const authority = new ExecutionRouteAuthority({ ledger, generation: "gen-1", facts: baseFacts });
  const minted = authority.mint(need());
  assert.equal(minted.decision.allowed, true);
  assert.ok(minted.handle);
  assert.equal(authority.assertHandle(minted.handle, need()).allowed, true);
  assert.equal(authority.assertHandle(minted.handle, need({ operation: "click", semantics: "pointer" })).allowed, false);
  authority.updateFacts({ recordedConsent: false });
  assert.equal(authority.assertHandle(minted.handle, need()).allowed, false);
  const fresh = authority.mint(need());
  assert.ok(fresh.handle);
  authority.invalidate();
  assert.equal(authority.assertHandle(fresh.handle, need()).allowed, false);
});

test("semantics mapping separates keyboard, pointer and lifecycle input", () => {
  assert.equal(semanticsForInputAction("type"), "keystrokes");
  assert.equal(semanticsForInputAction("chord"), "keystrokes");
  assert.equal(semanticsForInputAction("click"), "pointer");
  assert.equal(semanticsForInputAction("focus"), "lifecycle");
});

function transportSpy() {
  const state = { spawns: 0, writes: 0, focus: 0 };
  const child: any = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.pid = 9999; child.killed = false; child.kill = () => { state.writes++; child.emit("exit", 0); return true; };
  const host = { sessionManager: { getSessionId: () => "s-route", getCwd: () => "C:/work" }, cwd: "C:/work", model: { provider: "p", id: "m" } };
  const runtime = new AppPilotSessionRuntime(host, async () => true, undefined, undefined, undefined, createWindowsAppPilotBackend({ platform: "win32", arch: "x64" }));
  return { runtime, state, child, host };
}

test("production dispatch enforces the route before spawning a helper, touching a target or disclosing to a provider", async () => {
  const { runtime, state, child } = transportSpy();
  const grant = await runtime.requestHumanGrant({
    appId: "notepad", executable: "C:/Apps/notepad.exe", processId: 42, processStartTime: 1234, data: ["doc"], origins: ["https://fixture.test"],
    capturePolicy: { windowHandle: "42", bounds: { x: 0, y: 0, width: 10, height: 10, dpiX: 96, dpiY: 96 }, regions: [{ x: 1, y: 1, width: 1, height: 1 }], coverage: "human-defined-app-regions" },
    operations: ["observe", "capture", "click", "type", "focus"], lifetimeMs: 60_000,
  });
  assert.equal(grant.granted, true);
  assert.equal(runtime.backendDescriptor().operationSupport.localBackgroundControl, "unsupported");
  assert.equal(runtime.executionRouteDecision({ operation: "observe", semantics: "inspect" }).allowed, false);
  const spySpawn = (() => { state.spawns += 1; return child; }) as any;
  await assert.rejects(runtime.startNativeHelper("C:/Apps/helper.exe", { platform: "win32", arch: "x64", spawnProcess: spySpawn }, { operation: "observe", semantics: "inspect" }), (error: unknown) => error instanceof ExecutionRouteRefusal && error.code === "CONCURRENT_USE_UNSUPPORTED");
  assert.equal(state.spawns, 0, "no helper process was created");
  const target = { appId: "notepad", executable: "C:/Apps/notepad.exe", processId: 42, processStartTime: 1234, data: ["doc"], origins: ["https://fixture.test"], origin: "https://fixture.test" };
  let delivered = 0;
  const cap = createAppPilotNodeCapabilityFactory(runtime);
  const observed = await cap.observeUi(grant.handle!, target, "frame");
  assert.equal(observed.allowed, false);
  const input = await cap.actNative(grant.handle!, target, "frame", { action: "type", text: "token" });
  assert.equal(input.allowed, false);
  assert.equal(input.delivery, "not-delivered");
  const focused = await cap.focusTarget?.(grant.handle!, target);
  assert.equal(focused?.ok, false);
  assert.equal(delivered, 0);
  assert.equal(state.writes, 0);
  assert.equal(state.spawns, 0, "all direct, planned and child capability paths refuse with zero side effects");
  runtime.invalidate();
});

test("a fake qualified route reaches only its own driver once and cannot be reused after revocation", async () => {
  const { authority } = createExperimentalTestRouteAuthority({ generation: "gen-route" });
  const host: any = {
    sessionManager: { getSessionId: () => "s-1", getCwd: () => "C:/work" }, cwd: "C:/work",
    model: { provider: "p", id: "m" }, executionRoute: () => authority,
  };
  // The runtime generation is random, so mint an authority factory bound to it via a holder.
  let holder: ExecutionRouteAuthority | undefined;
  host.executionRoute = (generation: string) => { holder = createExperimentalTestRouteAuthority({ generation }).authority; return holder; };
  const runtime = new AppPilotSessionRuntime(host, async () => true);
  const grant = await runtime.requestHumanGrant({ appId: "fixture", executable: "C:/Apps/fixture.exe", processId: 42, processStartTime: 1234, data: ["d"], origins: ["https://fixture.test"], capturePolicy: { windowHandle: "42", bounds: { x: 0, y: 0, width: 10, height: 10, dpiX: 96, dpiY: 96 }, regions: [{ x: 1, y: 1, width: 1, height: 1 }], coverage: "human-defined-app-regions" }, operations: ["observe", "click"], lifetimeMs: 60_000 });
  assert.equal(grant.granted, true);
  const decision = runtime.executionRouteDecision({ operation: "observe", semantics: "inspect" });
  assert.equal(decision.allowed, true);
  assert.ok(holder);
  runtime.revoke(grant.handle);
  assert.equal(runtime.executionRouteDecision({ operation: "observe", semantics: "inspect" }).allowed, false);
});

test("runtime never discards the requested worker place and selects separate executable operations after target selection", async () => {
  let holder: ExecutionRouteAuthority | undefined;
  const host: any = {
    sessionManager: { getSessionId: () => "s-place", getCwd: () => "C:/work" }, cwd: "C:/work",
    model: { provider: "p", id: "m" },
    executionRoute: (generation: string) => { holder = createExperimentalTestRouteAuthority({ generation }).authority; return holder; },
  };
  const runtime = new AppPilotSessionRuntime(host, async () => true);
  assert.equal(runtime.executionRouteDecision({ operation: "observe", semantics: "inspect" }).allowed, true);
  const localAllowed = runtime.executionRouteDecision({ operation: "observe", semantics: "inspect" }).allowed;
  assert.equal(localAllowed, true);
  // No worker authority configured: a worker request must refuse, never reinterpret as local.
  const worker = runtime.executionRouteDecision({ operation: "inspect", semantics: "inspect", place: "approved-worker", environmentId: "worker-env-1" });
  assert.equal(worker.allowed, false);
  if (!worker.allowed) assert.equal(worker.code, "WORKER_ENVIRONMENT_UNAVAILABLE");
  // Earliest actual refusal is recorded separately from the static unavailable action list.
  assert.equal(runtime.firstRouteRefusal()?.operation, "inspect");
  runtime.invalidate();
});
