/**
 * Row 12 — pinned Microsoft Edge Stable target probe.
 *
 * The real OS UIA ValuePattern reader and window observer are not provisioned in this row, so
 * production containment is BLOCKED. These cases test the pinned identity, the isolated launch
 * plan, origin parsing and drift refusal against synthetic fixtures only: a fixture can never
 * claim containment and can never become an input target view. No browser is started, no window
 * enumerated, no CDP/scripting/input and no network destination is used.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { bindInputToApprovedStep, type AppPilotInputBindingPolicy } from "../input-binding.ts";
import {
  APP_PILOT_EDGE_TARGET_VERSION,
  EDGE_CONTAINMENT,
  EDGE_CONTAINMENT_STATUS,
  EDGE_STABLE_EXECUTABLES,
  EDGE_STABLE_PRODUCT,
  buildIsolatedEdgeLaunchPlan,
  compareEdgeTargetDrift,
  createEdgeOriginPolicy,
  createWindowsEdgeTargetProbe,
  edgeSnapshotToInputView,
  parseLoopbackErpOrigin,
  readEdgeTargetSnapshot,
  verifyPinnedEdgeStable,
  type EdgeStableIdentity,
  type EdgeTargetSnapshot,
  type EdgeWindowObserver,
  type TrustedChromeReader,
  type VerifiedEdgeWindow,
} from "../edge-target.ts";
import { APP_PILOT_CONTRACT_VERSION, captureAppPilotLiveBinding, sealAppPilotPlan, type AppPilotLiveBinding } from "../contracts.ts";
import { canonicalWindowsInputPayload } from "../windows-backend.ts";

const ORIGIN = "http://127.0.0.1:5173";
const EXE = EDGE_STABLE_EXECUTABLES[1];
const IMAGE = "a".repeat(64);
const TICKS = "638000000000000000";
const RECT = Object.freeze({ x: 10, y: 20, width: 1200, height: 800 });

function identity(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { product: EDGE_STABLE_PRODUCT, channel: "stable", executable: EXE, imageSha256: IMAGE, signer: "Microsoft Corporation", fileVersion: "131.0.2903.86", ...overrides };
}

function pinnedIdentity(): EdgeStableIdentity {
  const verified = verifyPinnedEdgeStable(identity());
  if (!verified.ok) assert.fail(`fixture identity refused: ${verified.code}`);
  return verified.identity;
}

function verifiedWindow(): VerifiedEdgeWindow {
  const policy = createEdgeOriginPolicy(ORIGIN);
  if (!policy.ok) assert.fail(`fixture origin refused: ${policy.code}`);
  return Object.freeze({
    windowHandle: "0x00EDGE",
    processId: 4321,
    processStartTime: TICKS,
    identity: pinnedIdentity(),
    profileDirectory: "C:\\Temp\\pi-edge-profile-1",
    surfaceGeneration: "edge-gen-1",
    originPolicy: policy.policy,
  });
}

type Reading = ReturnType<TrustedChromeReader["read"]>;

function reader(overrides: Partial<Reading> = {}, provenance: TrustedChromeReader["provenance"] = "synthetic-fixture"): TrustedChromeReader {
  return Object.freeze({
    provenance,
    read(window: VerifiedEdgeWindow): Reading {
      return Object.freeze({ source: "uia-value-pattern", windowHandle: window.windowHandle, processId: window.processId, processStartTime: window.processStartTime, value: `${ORIGIN}/erp/orders/1042`, readAt: 1_000, ...overrides });
    },
  });
}

type State = ReturnType<EdgeWindowObserver["observe"]>;

function observer(overrides: Partial<State> = {}, provenance: EdgeWindowObserver["provenance"] = "synthetic-fixture"): EdgeWindowObserver {
  return Object.freeze({
    provenance,
    observe(window: VerifiedEdgeWindow): State {
      return Object.freeze({
        windowHandle: window.windowHandle,
        processId: window.processId,
        processStartTime: window.processStartTime,
        surfaceGeneration: window.surfaceGeneration,
        tabId: "tab-1",
        tabCount: 1,
        contentRect: { ...RECT },
        dpiX: 96,
        dpiY: 96,
        foreground: true,
        modal: "none" as const,
        visible: true,
        minimized: false,
        frameId: "edge-frame-1",
        capturedAt: 1_000,
        ...overrides,
      });
    },
  });
}

function snapshot(): EdgeTargetSnapshot {
  const result = readEdgeTargetSnapshot(verifiedWindow(), reader(), observer());
  if (!result.ok) assert.fail(`fixture snapshot refused: ${result.code}`);
  return result.snapshot;
}

function assertEdgeRefused(result: { ok: boolean; code?: string }, code: string): void {
  assert.equal(result.ok, false, `expected refusal ${code}`);
  assert.equal(result.code, code);
  if (result.ok === false && "containmentProven" in result) assert.equal(result.containmentProven, false);
}

test("only a pinned Microsoft Edge Stable identity is accepted", () => {
  const verified = verifyPinnedEdgeStable(identity());
  assert.ok(verified.ok);
  assert.equal(verified.identity.executable, EXE);
  assert.equal(verified.identity.channel, "stable");

  assertEdgeRefused(verifyPinnedEdgeStable(identity({ product: "Google Chrome" })), "EDGE_BROWSER_UNSUPPORTED");
  for (const channel of ["beta", "dev", "canary", "Beta", ""]) assertEdgeRefused(verifyPinnedEdgeStable(identity({ channel })), "EDGE_CHANNEL_UNSUPPORTED");
  assertEdgeRefused(verifyPinnedEdgeStable(identity({ executable: "C:\\Tools\\msedge.exe" })), "EDGE_EXECUTABLE_OUTSIDE_PIN");
  assertEdgeRefused(verifyPinnedEdgeStable(identity({ executable: "msedge.exe" })), "EDGE_EXECUTABLE_OUTSIDE_PIN");
  assertEdgeRefused(verifyPinnedEdgeStable(identity({ imageSha256: "not-a-digest" })), "EDGE_IMAGE_DIGEST_INVALID");
  assertEdgeRefused(verifyPinnedEdgeStable(identity({ signer: "Contoso" })), "EDGE_SIGNER_MISMATCH");
  assertEdgeRefused(verifyPinnedEdgeStable(identity({ fileVersion: "" })), "EDGE_IDENTITY_UNVERIFIED");
});

test("isolated Edge launch is one fresh visible window, one tab, one loopback ERP origin, no extra capability", () => {
  const plan = buildIsolatedEdgeLaunchPlan({ identity: pinnedIdentity(), profileDirectory: "C:\\Temp\\pi-edge-profile-1", origin: ORIGIN, freshProfile: true });
  assert.ok(plan.ok);
  assert.equal(plan.plan.executable, EXE);
  assert.equal(plan.plan.windowCount, 1);
  assert.equal(plan.plan.tabCount, 1);
  assert.equal(plan.plan.origin, ORIGIN);
  assert.deepEqual(plan.plan.containment, EDGE_CONTAINMENT);
  assert.equal(plan.plan.args.filter((arg) => /^https?:/u.test(arg)).length, 1, "exactly one destination");
  for (const flag of ["--remote-debugging-port=9222", "--remote-debugging-pipe", "--remote-allow-origins", "--auto-open-devtools-for-tabs", "--headless", "--disable-web-security"]) {
    assert.ok(!plan.plan.args.includes(flag));
  }
  assert.equal(EDGE_CONTAINMENT.cdp, false);
  assert.equal(EDGE_CONTAINMENT.browserScripting, false);
  assert.equal(EDGE_CONTAINMENT.browserChromeInput, false);
  assert.equal(EDGE_CONTAINMENT.download, false);
  assert.equal(EDGE_CONTAINMENT.newDestination, false);
  assert.equal(EDGE_CONTAINMENT.profileReuse, false);

  assertEdgeRefused(buildIsolatedEdgeLaunchPlan({ identity: pinnedIdentity(), profileDirectory: "C:\\Temp\\pi-edge-profile-1", origin: ORIGIN, freshProfile: true, userArgs: ["--remote-debugging-port=9222"] }), "EDGE_LAUNCH_ARGUMENT_REFUSED");
  assertEdgeRefused(buildIsolatedEdgeLaunchPlan({ identity: pinnedIdentity(), profileDirectory: "C:\\Temp\\pi-edge-profile-1", origin: ORIGIN, freshProfile: false }), "EDGE_PROFILE_NOT_FRESH");
  assertEdgeRefused(buildIsolatedEdgeLaunchPlan({ identity: pinnedIdentity(), profileDirectory: "C:\\Users\\Lenovo\\AppData\\Local\\Microsoft\\Edge\\User Data", origin: ORIGIN, freshProfile: true }), "EDGE_PROFILE_NOT_ISOLATED");
  assertEdgeRefused(buildIsolatedEdgeLaunchPlan({ identity: pinnedIdentity(), profileDirectory: "relative-profile", origin: ORIGIN, freshProfile: true }), "EDGE_PROFILE_NOT_ISOLATED");
  assertEdgeRefused(buildIsolatedEdgeLaunchPlan({ identity: pinnedIdentity(), profileDirectory: "C:\\Temp\\pi-edge-profile-1", origin: "https://127.0.0.1:5173", freshProfile: true }), "ORIGIN_OUTSIDE_SCOPE");
});

test("the trusted-chrome value must parse to the complete dedicated loopback origin", () => {
  assert.deepEqual(parseLoopbackErpOrigin(`${ORIGIN}/erp/orders/1042?tab=lines#total`), { ok: true, origin: ORIGIN });
  assert.deepEqual(parseLoopbackErpOrigin(ORIGIN), { ok: true, origin: ORIGIN });

  assertEdgeRefused(parseLoopbackErpOrigin(""), "ORIGIN_INCOMPLETE");
  assertEdgeRefused(parseLoopbackErpOrigin("127.0.0.1:5173"), "ORIGIN_INCOMPLETE");
  assertEdgeRefused(parseLoopbackErpOrigin("http://127.0.0.1/"), "ORIGIN_INCOMPLETE");
  assertEdgeRefused(parseLoopbackErpOrigin(`${ORIGIN} ${ORIGIN}`), "AMBIGUOUS_ORIGIN");
  assertEdgeRefused(parseLoopbackErpOrigin(`${ORIGIN} https://outside.example/`), "AMBIGUOUS_ORIGIN");
  assertEdgeRefused(parseLoopbackErpOrigin("http://127.0.0.1:5173 http://127.0.0.1:5174"), "AMBIGUOUS_ORIGIN");
  assertEdgeRefused(parseLoopbackErpOrigin("https://127.0.0.1:5173"), "ORIGIN_OUTSIDE_SCOPE");
  assertEdgeRefused(parseLoopbackErpOrigin("http://localhost:5173"), "ORIGIN_OUTSIDE_SCOPE");
  assertEdgeRefused(parseLoopbackErpOrigin("http://user:pass@127.0.0.1:5173"), "ORIGIN_OUTSIDE_SCOPE");
  for (const value of ["file:///C:/secrets.txt", "data:text/html,hi", "javascript:alert(1)", "view-source:http://127.0.0.1:5173", "about:blank"]) {
    assertEdgeRefused(parseLoopbackErpOrigin(value), "ORIGIN_OUTSIDE_SCOPE");
  }
});

test("production containment is blocked: no UIA reader, no probe, no substitute", () => {
  assert.equal(EDGE_CONTAINMENT_STATUS.status, "blocked");
  assert.equal(EDGE_CONTAINMENT_STATUS.code, "UNAVAILABLE_EDGE_TARGET_PROBE");
  const probe = createWindowsEdgeTargetProbe();
  assert.equal(probe.status.status, "blocked");
  assert.equal(probe.status.code, "UNAVAILABLE_EDGE_TARGET_PROBE");
  assertEdgeRefused(probe.read(verifiedWindow()), "UNAVAILABLE_EDGE_TARGET_PROBE");

  // A fixture-only probe is still not containment proof.
  const fixturePorts = createWindowsEdgeTargetProbe({ reader: reader(), observer: observer() });
  assert.equal(fixturePorts.status.status, "blocked");
  assertEdgeRefused(fixturePorts.read(verifiedWindow()), "UNAVAILABLE_EDGE_TARGET_PROBE");
});

test("a synthetic fixture snapshot is never containment proof and never becomes an input view", () => {
  const fixture = snapshot();
  assert.equal(fixture.version, APP_PILOT_EDGE_TARGET_VERSION);
  assert.equal(fixture.origin, ORIGIN);
  assert.equal(fixture.tabId, "tab-1");
  assert.equal(fixture.containmentProven, false);
  assert.equal(fixture.badge, "edge-stable-fixture-unproven");
  assertEdgeRefused(edgeSnapshotToInputView(fixture, { viewId: "view-1", stepId: "step-open", appId: "erp", targetId: "erp-main" }), "EDGE_CONTAINMENT_UNPROVEN");
});

test("OS-labelled ports prove containment and produce a bindable Edge input view (test-only ports)", () => {
  const osReader = reader({}, "os-uia-value-pattern");
  const osObserver = observer({}, "os-uia-window");
  const provenProbe = createWindowsEdgeTargetProbe({ reader: osReader, observer: osObserver });
  assert.equal(provenProbe.status.status, "probe-configured");
  const read = provenProbe.read(verifiedWindow());
  assert.ok(read.ok);
  assert.equal(read.snapshot.containmentProven, true);
  assert.equal(read.snapshot.badge, "edge-stable-isolated-proven");

  const view = edgeSnapshotToInputView(read.snapshot, { viewId: "view-edge-1", stepId: "step-open", appId: "erp", targetId: "erp-main" });
  assert.ok(view.ok);
  assert.equal(view.view.surface, "edge-browser");
  assert.equal(view.view.surfaceId, "tab-1");
  assert.equal(view.view.origin, ORIGIN);
  assert.equal(view.view.containment, "proven");

  // The binding logic accepts the proven Edge view; this asserts contract wiring only, not live containment.
  const planResult = sealAppPilotPlan({
    contractVersion: APP_PILOT_CONTRACT_VERSION,
    planId: "plan-erp",
    revision: 1,
    target: { appId: "erp", targetId: "erp-main", executableDigest: "a".repeat(64), intent: "Open the approved order." },
    destination: { provider: "provider-a", model: "vision-a", origin: "https://fixture.test" },
    steps: [{ stepId: "step-open", targetIntent: "Open the order form.", expectedPostconditions: ["Order form is visible"], actionCeiling: ["observe", "click"], effectCeiling: ["capture", "native-action"], timeCeilingMs: 30_000 }],
    timeCeilingMs: 60_000,
  });
  assert.ok(planResult.ok);
  const bindingResult = captureAppPilotLiveBinding({
    contractVersion: APP_PILOT_CONTRACT_VERSION,
    ownerId: "owner-1",
    task: { rootId: "root-1", taskId: "task-1", attemptId: "attempt-1", sessionId: "session-1", environmentId: "env-1" },
    branchId: "branch-1",
    generation: "gen-1",
    config: { contractVersion: APP_PILOT_CONTRACT_VERSION, enabled: true, maxActionsPerSession: 100, evidenceRetentionDays: 7, evidenceMaxMiB: 100 },
    role: "product-user",
    target: { appId: "erp", targetId: "erp-main", executable: "C:/Apps/erp.exe", processId: read.snapshot.processId, processStartTime: read.snapshot.processStartTime },
    destination: { provider: "provider-a", model: "vision-a", origin: "https://fixture.test" },
  });
  assert.ok(bindingResult.ok);
  const policy: AppPilotInputBindingPolicy = Object.freeze({ allowedSurfaces: Object.freeze(["edge-browser"] as const), browserOrigin: ORIGIN, backend: "windows-native-helper/v2", guardian: "guardian-gen-1" });
  const bound = bindInputToApprovedStep({
    plan: planResult.plan,
    binding: bindingResult.binding as AppPilotLiveBinding,
    scopeDigest: "b".repeat(64),
    activeStepId: "step-open",
    view: view.view,
    intent: { action: "click", point: { x: 100, y: 200 } },
    payload: canonicalWindowsInputPayload({ action: "click", point: { x: 100, y: 200 } }),
    policy,
    now: 1_500,
  });
  assert.ok(bound.ok);
  assert.equal(bound.proposal.surface, "edge-browser");

  // The fixture path stays refused even with a matching policy.
  const unproven = bindInputToApprovedStep({
    plan: planResult.plan,
    binding: bindingResult.binding as AppPilotLiveBinding,
    scopeDigest: "b".repeat(64),
    activeStepId: "step-open",
    view: { ...view.view, containment: "unproven" },
    intent: { action: "click", point: { x: 100, y: 200 } },
    payload: canonicalWindowsInputPayload({ action: "click", point: { x: 100, y: 200 } }),
    policy,
    now: 1_500,
  });
  assertEdgeRefused(unproven, "EDGE_CONTAINMENT_UNPROVEN");
});

test("tab, origin, geometry, DPI, frame and window-lifetime drift are refused", () => {
  const base = snapshot();
  assert.equal(compareEdgeTargetDrift(base, base), undefined);
  const cases: Array<[EdgeTargetSnapshot, string]> = [
    [{ ...base, tabId: "tab-2" }, "TAB_DRIFT"],
    [{ ...base, origin: "http://127.0.0.1:5174" }, "ORIGIN_DRIFT"],
    [{ ...base, contentRect: { ...RECT, width: 1201 } }, "GEOMETRY_DRIFT"],
    [{ ...base, dpiX: 144 }, "DPI_DRIFT"],
    [{ ...base, frameId: "edge-frame-2" }, "FRAME_CHANGED"],
    [{ ...base, surfaceGeneration: "edge-gen-2" }, "EDGE_SURFACE_REUSED"],
    [{ ...base, windowHandle: "0x00EDGE2" }, "EDGE_WINDOW_LIFETIME_CHANGED"],
    [{ ...base, processId: 4322 }, "EDGE_WINDOW_LIFETIME_CHANGED"],
    [{ ...base, processStartTime: "638000000000000001" }, "EDGE_WINDOW_LIFETIME_CHANGED"],
    [{ ...base, capturedAt: 999 }, "FRAME_CHANGED"],
  ];
  for (const [after, code] of cases) {
    const refusal = compareEdgeTargetDrift(base, after);
    assert.ok(refusal, `expected drift ${code}`);
    assert.equal(refusal!.code, code);
  }
});

test("the probe refuses a second tab, a modal, focus loss, a reused surface or a foreign origin", () => {
  assertEdgeRefused(readEdgeTargetSnapshot(verifiedWindow(), reader(), observer({ tabCount: 2 })), "EDGE_TAB_COUNT_INVALID");
  assertEdgeRefused(readEdgeTargetSnapshot(verifiedWindow(), reader(), observer({ modal: "unapproved" })), "MODAL_STATE_CHANGED");
  assertEdgeRefused(readEdgeTargetSnapshot(verifiedWindow(), reader(), observer({ foreground: false })), "FOCUS_DRIFT");
  assertEdgeRefused(readEdgeTargetSnapshot(verifiedWindow(), reader(), observer({ visible: false })), "FOCUS_DRIFT");
  assertEdgeRefused(readEdgeTargetSnapshot(verifiedWindow(), reader(), observer({ minimized: true })), "FOCUS_DRIFT");
  assertEdgeRefused(readEdgeTargetSnapshot(verifiedWindow(), reader(), observer({ surfaceGeneration: "edge-gen-2" })), "EDGE_SURFACE_REUSED");
  assertEdgeRefused(readEdgeTargetSnapshot(verifiedWindow(), reader({ windowHandle: "0x00OTHER" }), observer()), "EDGE_WINDOW_LIFETIME_CHANGED");
  assertEdgeRefused(readEdgeTargetSnapshot(verifiedWindow(), reader({ source: "window-title" as never }), observer()), "EDGE_UIA_SOURCE_INVALID");
  assertEdgeRefused(readEdgeTargetSnapshot(verifiedWindow(), reader({ value: "http://127.0.0.1:5174/erp" }), observer()), "ORIGIN_OUTSIDE_SCOPE");
  assertEdgeRefused(readEdgeTargetSnapshot(verifiedWindow(), reader({ value: "ERP — Orders" }), observer()), "AMBIGUOUS_ORIGIN");
  assertEdgeRefused(readEdgeTargetSnapshot(verifiedWindow(), reader({ value: "ERP-Orders" }), observer()), "ORIGIN_INCOMPLETE");
  assertEdgeRefused(readEdgeTargetSnapshot(verifiedWindow(), reader(), observer({ contentRect: { ...RECT, width: 0 } })), "GEOMETRY_DRIFT");

  // The window policy itself can never allow a second destination.
  assertEdgeRefused(
    readEdgeTargetSnapshot({ ...verifiedWindow(), originPolicy: { origin: ORIGIN, allowedDestinations: [ORIGIN, "https://outside.example"] } }, reader(), observer()),
    "EDGE_DESTINATION_REFUSED",
  );
});
