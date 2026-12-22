import { test } from "node:test";
import assert from "node:assert/strict";
import { authorizeObservation, boundSnapshot, checkObservationBinding, inferObservationAncestry, intersect, mapToMonitorPhysical, matchFreshObservationNode, OBSERVATION_LIMITS, OBSERVATION_OMITTED_FIELDS, OBSERVATION_PAGE_LIMITS, renderObservationPage, reportObservationCoverage, validateImageBounds, type AppPilotUiNode, type AppPilotUiObservation, type ObservationNodeEntry } from "../observation.ts";
import { resolveWindowsObservedIdentity, validateWindowsLaunchDescriptor, windowsCaptureBlockReason, windowsFrameId, type WindowsProcessWindowIdentity } from "../windows-backend.ts";

const monitor = { id: "left", bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleX: 1.5, scaleY: 1.5, dpiX: 144, dpiY: 144 };
const identity: WindowsProcessWindowIdentity = { pid: 42, processStartTime: 1234, hwnd: "0x101", identity: { kind: "win32", canonicalId: "C:/APP.EXE", executable: "C:/app.exe" } };
test("physical geometry preserves negative origins and per-monitor scale and tracks moved frames", () => {
  assert.deepEqual(mapToMonitorPhysical({ x: 100, y: 50 }, monitor), { x: -1770, y: 75 });
  assert.deepEqual(mapToMonitorPhysical({ x: 100, y: 50 }, { ...monitor, id: "right", bounds: { x: 0, y: 0, width: 2560, height: 1440 }, scaleX: 2, scaleY: 2, dpiX: 192, dpiY: 192 }), { x: 200, y: 100 });
  assert.deepEqual(intersect({ x: -100, y: 10, width: 80, height: 40 }, { x: -50, y: 0, width: 80, height: 100 }), { x: -50, y: 10, width: 30, height: 40 });
  const base = windowsFrameId(identity, { x: -100, y: 0, width: 50, height: 50 }, 100);
  assert.notEqual(windowsFrameId(identity, { x: 0, y: 0, width: 50, height: 50 }, 100), base, "movement changes frame identity");
  assert.notEqual(windowsFrameId(identity, { x: -100, y: 0, width: 50, height: 50 }, 101), base, "new observation invalidates prior frame");
  assert.notEqual(windowsFrameId({ ...identity, processStartTime: 9999 }, { x: -100, y: 0, width: 50, height: 50 }, 100), base, "PID reuse is bound to process start time");
});
test("observation policy denies without a trusted live grant regardless of handshake-like claims", () => {
  assert.deepEqual(authorizeObservation({ grant: true, authorized: true }, identity), { allowed: false, code: "NO_LIVE_OBSERVATION_GRANT" });
});
test("injected identity lookup verifies Win32 paths and packaged AUMIDs or returns precise unsupported results", () => {
  assert.deepEqual(resolveWindowsObservedIdentity({ kind: "win32", executable: "C:/Apps/fixture.exe" }).identity?.canonicalId, "C:\\APPS\\FIXTURE.EXE");
  assert.deepEqual(resolveWindowsObservedIdentity({ kind: "win32", executable: "fixture.exe" }), { blocked: "WIN32_EXECUTABLE_IDENTITY_UNVERIFIABLE" });
  assert.deepEqual(resolveWindowsObservedIdentity({ kind: "packaged", lookupAvailable: false, packageFamily: "Vendor.App_abc", applicationUserModelId: "Vendor.App" }), { blocked: "PACKAGED_IDENTITY_UNAVAILABLE" });
  assert.deepEqual(resolveWindowsObservedIdentity({ kind: "packaged", lookupAvailable: true, packageFamily: "Vendor.App_abc", applicationUserModelId: "Vendor.App!Main" }).identity?.canonicalId, "PACKAGE:Vendor.App!Main");
  assert.deepEqual(resolveWindowsObservedIdentity({ kind: "packaged", lookupAvailable: true, packageFamily: "Vendor.App_abc" }), { blocked: "PACKAGED_IDENTITY_UNAVAILABLE" });
});
test("launch descriptors are narrow and non-executing; identities require canonical executable/package fields", () => {
  assert.deepEqual(validateWindowsLaunchDescriptor({ appId: "fixture.test", kind: "registered-app", executable: "C:/fixture.exe", args: ["--safe"] }).args, ["--safe"]);
  assert.throws(() => validateWindowsLaunchDescriptor({ appId: "../../cmd", kind: "registered-app", args: [] }), /invalid/);
  assert.throws(() => validateWindowsLaunchDescriptor({ appId: "fixture", kind: "registered-app", args: Array(17).fill("x") }), /invalid/);
  assert.equal(identity.identity.canonicalId, "C:/APP.EXE");
});
test("UIA snapshots bound nodes/depth/text and redact password text", () => {
  const nodes = boundSnapshot([
    { depth: 0, text: "x".repeat(600) },
    { depth: 1, text: "secret", password: true },
    { depth: OBSERVATION_LIMITS.maxSnapshotDepth + 1, text: "ignored" },
    ...Array.from({ length: OBSERVATION_LIMITS.maxSnapshotNodes + 20 }, (_, i) => ({ depth: 2, text: String(i) })),
  ]);
  assert.equal(nodes.length, OBSERVATION_LIMITS.maxSnapshotNodes);
  assert.equal(nodes[0].text?.length, OBSERVATION_LIMITS.maxTextChars);
  assert.equal(nodes[1].text, "[REDACTED]");
});
test("injected observation decisions fail closed for visibility, occlusion, protected content and security", () => {
  const safe = { securityContext: "safe" as const, packagedIdentity: "verified" as const, visible: true, foreground: true, overlap: "clear" as const, captureAvailable: true };
  assert.equal(windowsCaptureBlockReason({ ...safe, stale: true }), "STALE_OR_REUSED_WINDOW_HANDLE");
  assert.equal(windowsCaptureBlockReason({ ...safe, minimized: true }), "WINDOW_MINIMIZED");
  assert.equal(windowsCaptureBlockReason({ ...safe, visible: false }), "WINDOW_NOT_VISIBLE_OR_UNVERIFIABLE");
  assert.equal(windowsCaptureBlockReason({ ...safe, foreground: false }), "WRONG_FOREGROUND_OR_OCCLUDED");
  assert.equal(windowsCaptureBlockReason({ ...safe, overlap: "covered" }), "WINDOW_OCCLUDED");
  assert.equal(windowsCaptureBlockReason({ ...safe, overlap: "unknown" }), "OCCLUSION_UNVERIFIABLE");
  assert.equal(windowsCaptureBlockReason({ ...safe, protectedContent: true }), "PROTECTED_CONTENT");
  assert.equal(windowsCaptureBlockReason({ ...safe, captureAvailable: false }), "CAPTURE_UNAVAILABLE");
  assert.equal(windowsCaptureBlockReason({ ...safe, securityContext: "unknown" }), "SECURITY_CONTEXT_UNVERIFIABLE");
  assert.equal(windowsCaptureBlockReason({ ...safe, securityContext: "locked" }), "SESSION_LOCKED");
  assert.equal(windowsCaptureBlockReason({ ...safe, securityContext: "secure-desktop" }), "SECURE_DESKTOP");
  assert.equal(windowsCaptureBlockReason({ ...safe, securityContext: "integrity-mismatch" }), "INTEGRITY_MISMATCH");
  assert.equal(windowsCaptureBlockReason({ ...safe, packagedIdentity: "unavailable" }), "PACKAGED_IDENTITY_UNAVAILABLE");
  assert.equal(windowsCaptureBlockReason({ ...safe, packagedIdentity: "unknown" }), "PACKAGED_IDENTITY_UNVERIFIABLE");
  assert.equal(windowsCaptureBlockReason({ ...safe, before: { pid: 1, processStartTime: 2, hwnd: "h", bounds: { x: 0, y: 0, width: 10, height: 10 }, dpiX: 96, dpiY: 96 }, after: { pid: 1, processStartTime: 2, hwnd: "h", bounds: { x: 1, y: 0, width: 10, height: 10 }, dpiX: 120, dpiY: 120 } }), "FRAME_CHANGED_DURING_CAPTURE");
  assert.equal(windowsCaptureBlockReason({ ...safe, before: { pid: 1, processStartTime: 2, hwnd: "h", bounds: { x: 0, y: 0, width: 10, height: 10 }, dpiX: 96, dpiY: 96 }, after: { pid: 2, processStartTime: 3, hwnd: "h", bounds: { x: 0, y: 0, width: 10, height: 10 }, dpiX: 96, dpiY: 96 } }), "FRAME_CHANGED_DURING_CAPTURE");
  assert.equal(windowsCaptureBlockReason(safe), undefined);
});
test("capture rejects unavailable-sized and oversized images instead of manufacturing success", () => {
  assert.throws(() => validateImageBounds(0, 40, 100), /safe bounds/);
  assert.throws(() => validateImageBounds(5000, 5000, 100), /safe bounds/);
  assert.throws(() => validateImageBounds(10, 10, OBSERVATION_LIMITS.maxImageBytes + 1), /safe bounds/);
  assert.doesNotThrow(() => validateImageBounds(100, 100, 1024));
});

const entry = (index: number, controlType = "ControlType.Button", bounds: ObservationNodeEntry["bounds"] = { x: index, y: index, width: 10, height: 10 }): ObservationNodeEntry =>
  Object.freeze({ id: `n_${String(index).padStart(16, "0")}`, depth: index % 13, controlType, bounds, password: false, offscreen: false });

test("observation paging advances deterministically and never repeats or drops a node", () => {
  const entries = Array.from({ length: 5 }, (_, index) => entry(index));
  const first = renderObservationPage(entries, { limit: 2, budget: 10_000 });
  assert.deepEqual([first.offset, first.returned, first.total, first.matched, first.nextCursor], [0, 2, 5, 5, 2]);
  assert.equal(first.modelTextComplete, false);
  const second = renderObservationPage(entries, { cursor: first.nextCursor!, limit: 2, budget: 10_000 });
  assert.deepEqual([second.offset, second.returned, second.nextCursor], [2, 2, 4]);
  const third = renderObservationPage(entries, { cursor: second.nextCursor!, limit: 2, budget: 10_000 });
  assert.deepEqual([third.offset, third.returned, third.nextCursor], [4, 1, null]);
  assert.equal(third.modelTextComplete, true);
  const seen = [...first.lines, ...second.lines, ...third.lines];
  assert.equal(new Set(seen.map((line) => line.split(" ")[0])).size, 5);
});

test("observation paging emits only whole IDs and stays within the text budget", () => {
  const entries = Array.from({ length: 20 }, (_, index) => entry(index));
  const full = renderObservationPage(entries, { limit: 20, budget: 10_000 });
  const budget = full.lines.slice(0, 6).reduce((sum, line) => sum + line.length + 2, 0);
  assert.ok(budget > OBSERVATION_PAGE_LIMITS.minBudget);
  const page = renderObservationPage(entries, { limit: 20, budget });
  assert.equal(page.returned, 6);
  const ids = new Set(entries.map((node) => node.id));
  for (const line of page.lines) assert.ok(ids.has(line.split(" ")[0]!), "every emitted ID is complete and resolvable");
  assert.ok(page.lines.join("; ").length <= budget);
  assert.equal(page.nextCursor, 6);
});

test("observation paging filters by control type, clamps stale cursors and always advances", () => {
  const entries = [entry(0, "ControlType.Button"), entry(1, "ControlType.Edit"), entry(2, "ControlType.Button")];
  const filtered = renderObservationPage(entries, { query: "button", budget: 10_000 });
  assert.deepEqual([filtered.total, filtered.matched, filtered.returned], [3, 2, 2]);
  assert.equal(filtered.queryComplete, true);
  const labelled = [{ ...entry(0, "ControlType.Button"), role: "button", label: "Save order", states: ["enabled"], patterns: ["invoke"], editable: false, readOnly: false }];
  const byLabel = renderObservationPage(labelled, { query: "save order", budget: 10_000 });
  assert.deepEqual([byLabel.matched, byLabel.returned], [1, 1]);
  assert.match(byLabel.lines[0]!, /Save order/u);
  assert.match(byLabel.lines[0]!, /\[enabled\]/u);
  assert.match(byLabel.lines[0]!, /patterns=invoke/u);
  const clamped = renderObservationPage(entries, { cursor: 99, budget: 10_000 });
  assert.deepEqual([clamped.offset, clamped.returned, clamped.nextCursor], [3, 0, null]);
  const tiny = renderObservationPage(entries, { budget: 1 });
  assert.ok(tiny.returned >= 1, "a tiny budget still returns one whole line");
  assert.equal(tiny.nextCursor, tiny.returned < entries.length ? tiny.returned : null);
  assert.ok(entries.some((node) => node.id === tiny.lines[0]!.split(" ")[0]));
  assert.ok(OBSERVATION_PAGE_LIMITS.minBudget > 0);
});

test("fresh node matching is exact: it never retargets, and duplicates are ambiguous", () => {
  const target = entry(1, "ControlType.Button", { x: 10, y: 20, width: 30, height: 40 });
  const other = entry(2, "ControlType.Edit", { x: 100, y: 200, width: 50, height: 10 });
  assert.equal(matchFreshObservationNode([other, target], target).status, "matched");

  const moved = { ...target, bounds: { x: 12, y: 20, width: 30, height: 40 } };
  const changed = matchFreshObservationNode([other, moved], target);
  assert.deepEqual([changed.status, (changed as any).code], ["changed", "NODE_CHANGED"]);

  const gone = matchFreshObservationNode([other], target);
  assert.deepEqual([gone.status, (gone as any).code], ["gone", "NODE_GONE"]);

  const duplicate = matchFreshObservationNode([target, { ...target }], target);
  assert.deepEqual([duplicate.status, (duplicate as any).code, (duplicate as any).count], ["ambiguous", "NODE_AMBIGUOUS", 2]);

  const nowPassword = matchFreshObservationNode([{ ...target, password: true }], target);
  assert.equal(nowPassword.status, "changed", "a password change is never treated as the same control");
});

const uiNode = (depth: number, controlType: string, bounds: AppPilotUiNode["bounds"] = { x: 0, y: 0, width: 10, height: 10 }): AppPilotUiNode =>
  Object.freeze({ depth, controlType, bounds, password: false, offscreen: false });
const uiObservation = (nodes: readonly AppPilotUiNode[], window: Partial<AppPilotUiObservation["window"]> = {}): AppPilotUiObservation => Object.freeze({
  version: 1,
  window: Object.freeze({ bounds: { x: 0, y: 0, width: 800, height: 600 }, dpiX: 96, dpiY: 96, visible: true, minimized: false, foreground: true, cloaked: false, ...window }),
  nodes: Object.freeze([...nodes]),
  coordinateSpace: "physical-desktop",
  truncated: false,
  blockedReason: null,
  coverage: "non-text-uia",
});
const bindingArgs = (fresh: AppPilotUiObservation, target: ReturnType<typeof uiNode>, ancestry: ReturnType<typeof inferObservationAncestry>[number]) => ({
  fresh,
  target: { ...target, ancestry },
  expectedIdentity: { appId: "fixture.app", processStartTime: "1234" },
  freshIdentity: { appId: "fixture.app", processStartTime: "1234" },
  expectedWindow: { bounds: { x: 0, y: 0, width: 800, height: 600 }, dpiX: 96, dpiY: 96 },
  observedAt: 1_000,
  now: 2_000,
  maxAgeMs: 60_000,
});

test("ancestry inference follows the pre-order depth stack and never invents a parent across a gap", () => {
  const ancestries = inferObservationAncestry([uiNode(0, "Window"), uiNode(1, "Panel"), uiNode(2, "Button"), uiNode(2, "Edit"), uiNode(1, "Toolbar"), uiNode(2, "Button"), uiNode(3, "Text")]);
  assert.deepEqual(ancestries[0], []);
  assert.deepEqual(ancestries[2], [{ depth: 0, controlType: "Window" }, { depth: 1, controlType: "Panel" }]);
  assert.deepEqual(ancestries[3], [{ depth: 0, controlType: "Window" }, { depth: 1, controlType: "Panel" }], "a sibling edit keeps the same parent chain");
  assert.deepEqual(ancestries[5], [{ depth: 0, controlType: "Window" }, { depth: 1, controlType: "Toolbar" }], "a new branch replaces the previous depth-1 node");
  assert.deepEqual(ancestries[6], [{ depth: 0, controlType: "Window" }, { depth: 1, controlType: "Toolbar" }, { depth: 2, controlType: "Button" }]);
  assert.equal(inferObservationAncestry([uiNode(0, "Window"), uiNode(2, "Button")])[1], undefined, "a depth gap is unverifiable, not guessed");
});

test("bound node verification resolves duplicates only by an equal ancestry chain", () => {
  const target = uiNode(2, "Button");
  const ancestry = inferObservationAncestry([uiNode(0, "Window"), uiNode(1, "Panel"), target])[2];
  const duplicate = uiObservation([uiNode(0, "Window"), uiNode(1, "Toolbar"), uiNode(2, "Button"), uiNode(1, "Panel"), uiNode(2, "Button")]);
  assert.equal(checkObservationBinding(bindingArgs(duplicate, target, ancestry)).status, "matched");
  const ambiguous = uiObservation([uiNode(0, "Window"), uiNode(1, "Toolbar"), uiNode(2, "Button"), uiNode(1, "Toolbar"), uiNode(2, "Button")]);
  assert.deepEqual(checkObservationBinding(bindingArgs(ambiguous, target, ancestry)), { status: "ambiguous", code: "NODE_AMBIGUOUS", count: 2 });
  const replaced = uiObservation([uiNode(0, "Window"), uiNode(1, "Toolbar"), uiNode(2, "Button")]);
  assert.deepEqual(checkObservationBinding(bindingArgs(replaced, target, ancestry)), { status: "changed", code: "NODE_CHANGED" });
  assert.equal(checkObservationBinding(bindingArgs(duplicate, target, undefined)).status, "ambiguous", "without an ancestry chain duplicates stay ambiguous");
});

test("bound node verification refuses expired, retargeted, resized, hidden or incomplete views", () => {
  const target = uiNode(2, "Button");
  const fresh = uiObservation([uiNode(0, "Window"), uiNode(1, "Panel"), target]);
  const base = bindingArgs(fresh, target, inferObservationAncestry([uiNode(0, "Window"), uiNode(1, "Panel"), target])[2]);
  const code = (input: Parameters<typeof checkObservationBinding>[0]) => {
    const checked = checkObservationBinding(input);
    return checked.status === "matched" ? "matched" : checked.code;
  };
  assert.equal(code({ ...base, observedAt: 1_000, now: 61_001 }), "BINDING_EXPIRED");
  assert.equal(code({ ...base, observedAt: 2_000, now: 1_000 }), "BINDING_EXPIRED", "a future observation timestamp is not fresh");
  assert.equal(code({ ...base, freshIdentity: { appId: "other.app", processStartTime: "1234" } }), "TARGET_CHANGED");
  assert.equal(code({ ...base, freshIdentity: { appId: "fixture.app", processStartTime: "9999" } }), "TARGET_CHANGED", "PID reuse is a different target");
  assert.equal(code({ ...base, fresh: uiObservation([uiNode(0, "Window"), uiNode(1, "Panel"), target], { minimized: true }) }), "WINDOW_MODE_CHANGED");
  assert.equal(code({ ...base, fresh: uiObservation([uiNode(0, "Window"), uiNode(1, "Panel"), target], { cloaked: true }) }), "WINDOW_MODE_CHANGED");
  assert.equal(code({ ...base, fresh: uiObservation([uiNode(0, "Window"), uiNode(1, "Panel"), target], { foreground: false }) }), "WINDOW_OCCLUDED");
  assert.equal(code({ ...base, fresh: uiObservation([uiNode(0, "Window"), uiNode(1, "Panel"), target], { visible: false }) }), "WINDOW_OCCLUDED");
  assert.equal(code({ ...base, fresh: uiObservation([uiNode(0, "Window"), uiNode(1, "Panel"), target], { bounds: { x: 10, y: 0, width: 800, height: 600 } }) }), "WINDOW_GEOMETRY_CHANGED");
  assert.equal(code({ ...base, fresh: uiObservation([uiNode(0, "Window"), uiNode(1, "Panel"), target], { dpiX: 120 }) }), "WINDOW_GEOMETRY_CHANGED");
  assert.equal(code({ ...base, fresh: { ...fresh, truncated: true } }), "OBSERVATION_INCOMPLETE");
  assert.equal(code({ ...base, fresh: { ...fresh, blockedReason: "TREE_BUDGET_EXCEEDED" } }), "OBSERVATION_INCOMPLETE");
  assert.equal(code({ ...base, fresh: uiObservation([uiNode(0, "Window"), uiNode(1, "Panel"), uiNode(2, "Button", { x: 5, y: 5, width: 10, height: 10 })]) }), "NODE_CHANGED");
  assert.equal(code({ ...base, fresh: uiObservation([uiNode(0, "Window")]) }), "NODE_GONE");
});

test("observation coverage separates omission by design, truncation and unavailability", () => {
  const page = { queryComplete: true, modelTextComplete: true, returned: 2, matched: 3, total: 5 };
  const complete = reportObservationCoverage({ truncated: false, blockedReason: null }, page);
  assert.equal(complete.nativeTree, "complete");
  assert.deepEqual(complete.omittedFields, ["raw-value-text", "raw-process-handles", "raw-window-handles", "password-values"]);
  assert.deepEqual(complete.truncatedFields, []);
  assert.deepEqual(complete.unavailableFields, []);
  assert.deepEqual([complete.returned, complete.matched, complete.total], [2, 3, 5]);
  assert.equal(complete.modelText, "complete");

  const truncated = reportObservationCoverage({ truncated: true, blockedReason: null }, { ...page, modelTextComplete: false });
  assert.equal(truncated.nativeTree, "truncated");
  assert.deepEqual(truncated.truncatedFields, ["native-tree-tail"]);
  assert.deepEqual(truncated.unavailableFields, []);
  assert.equal(truncated.modelText, "paged", "paging is not native truncation");

  const blocked = reportObservationCoverage({ truncated: false, blockedReason: "TREE_BUDGET_EXCEEDED" }, page);
  assert.equal(blocked.nativeTree, "blocked");
  assert.deepEqual(blocked.truncatedFields, []);
  assert.deepEqual(blocked.unavailableFields, ["native-tree"]);
  assert.equal(blocked.privacyCoverage, "bounded-semantic-uia-redacted");
  assert.equal(OBSERVATION_OMITTED_FIELDS.includes("bounds" as never), false, "bounds are projected and are not reported as omitted");
});
