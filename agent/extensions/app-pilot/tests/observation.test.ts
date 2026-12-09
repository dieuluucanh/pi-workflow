import { test } from "node:test";
import assert from "node:assert/strict";
import { authorizeObservation, boundSnapshot, intersect, mapToMonitorPhysical, OBSERVATION_LIMITS, validateImageBounds } from "../observation.ts";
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
