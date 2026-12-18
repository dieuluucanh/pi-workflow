import { test } from "node:test";
import assert from "node:assert/strict";
import { HUMAN_INPUT_ACTIONS, classifySendInput, decideInput, type InputProbe } from "../input.ts";
import { WINDOWS_HUMAN_INPUT_ACTIONS, canonicalWindowsInputPayload, windowsHumanInputAction } from "../windows-backend.ts";

const base: InputProbe = { authorized: true, security: "safe", targetId: "pid-start-hwnd", observedTargetId: "pid-start-hwnd", frameId: "frame-1", observedFrameId: "frame-1", capturedAt: 1000, now: 1500, bounds: { x: -100, y: 20, width: 300, height: 200 }, observedBounds: { x: -100, y: 20, width: 300, height: 200 }, dpiX: 144, dpiY: 144, observedDpiX: 144, observedDpiY: 144, foreground: true, modal: "none", visible: true, minimized: false };
const allowed = (intent: Parameters<typeof decideInput>[1]) => decideInput(base, intent);

test("input checks authorization, target lifetime, frame age, geometry and DPI before gesture", () => {
  assert.deepEqual(decideInput({ ...base, authorized: false }, { action: "click", point: { x: 1, y: 1 } }), { allowed: false, code: "NO_LIVE_INPUT_GRANT" });
  assert.equal(decideInput({ ...base, targetId: "reused" }, { action: "click", point: { x: 1, y: 1 } }).code, "STALE_OR_REUSED_WINDOW_HANDLE");
  assert.equal(decideInput({ ...base, now: 7001 }, { action: "click", point: { x: 1, y: 1 } }).code, "STALE_INPUT_FRAME");
  assert.equal(decideInput({ ...base, observedBounds: { ...base.bounds, x: -99 } }, { action: "click", point: { x: 1, y: 1 } }).code, "INPUT_GEOMETRY_CHANGED");
  assert.equal(decideInput({ ...base, observedDpiX: 192 }, { action: "click", point: { x: 1, y: 1 } }).code, "INPUT_GEOMETRY_CHANGED");
});

test("focus drift, modal changes, lock/disconnect/elevation and unknown security block", () => {
  assert.equal(decideInput({ ...base, foreground: false }, { action: "click", point: { x: 1, y: 1 } }).code, "FOREGROUND_DRIFT");
  assert.equal(decideInput({ ...base, foreground: false }, { action: "focus" }).allowed, true);
  for (const modal of ["unapproved", "unknown"] as const) assert.equal(decideInput({ ...base, modal }, { action: "click", point: { x: 1, y: 1 } }).code, "UNAPPROVED_OR_UNKNOWN_MODAL");
  for (const security of ["locked", "disconnected", "secure-desktop", "elevated", "unknown"] as const) assert.equal(decideInput({ ...base, security }, { action: "click", point: { x: 1, y: 1 } }).allowed, false);
});

test("pointer bounds, scroll, Unicode text, chords, waits and target state are bounded", () => {
  assert.equal(allowed({ action: "click", point: { x: -100, y: 20 } }).allowed, true);
  assert.equal(allowed({ action: "click", point: { x: 200, y: 20 } }).code, "INPUT_POINT_OUT_OF_BOUNDS");
  assert.equal(allowed({ action: "drag", point: { x: 0, y: 30 }, end: { x: 300, y: 30 } }).code, "INPUT_POINT_OUT_OF_BOUNDS");
  assert.equal(allowed({ action: "scroll", point: { x: 0, y: 30 }, amount: 1200 }).allowed, true);
  assert.equal(allowed({ action: "scroll", point: { x: 0, y: 30 }, amount: 1201 }).code, "SCROLL_LIMIT");
  assert.equal(allowed({ action: "type", text: "héllo 漢字 😀" }).allowed, true);
  assert.equal(allowed({ action: "type", text: "line 1\n\tline 2" }).allowed, true);
  assert.equal(allowed({ action: "type", text: "line 1\rline 2" }).code, "TEXT_LIMIT_OR_CONTROL_CHARACTER");
  assert.equal(allowed({ action: "type", text: "x".repeat(2049) }).code, "TEXT_LIMIT_OR_CONTROL_CHARACTER");
  assert.equal(allowed({ action: "chord", chord: ["CTRL", "V"] }).allowed, true);
  assert.equal(allowed({ action: "chord", chord: ["CTRL", "N"] }).allowed, true);
  assert.equal(allowed({ action: "chord", chord: ["ENTER"] }).allowed, true);
  assert.equal(allowed({ action: "chord", chord: ["ALT"] }).code, "CHORD_NOT_APPROVED");
  assert.equal(allowed({ action: "chord", chord: ["CTRL", "ALT", "DELETE"] }).code, "CHORD_NOT_APPROVED");
  assert.equal(allowed({ action: "wait", waitMs: 5001 }).code, "WAIT_LIMIT");
  assert.equal(decideInput({ ...base, visible: false }, { action: "move", point: { x: 0, y: 30 } }).code, "TARGET_NOT_INTERACTIVE");
});

test("partial and zero SendInput are uncertain and must never be replayed", () => {
  assert.equal(classifySendInput(8, 8), "delivered");
  assert.equal(classifySendInput(8, 0), "uncertain");
  assert.equal(classifySendInput(8, 3), "uncertain");
  assert.equal(classifySendInput(0, 0), "uncertain");
});

test("setText is excluded from human input policy and rejected by window payload framing", () => {
  assert.equal((HUMAN_INPUT_ACTIONS as readonly string[]).includes("setText"), false);
  assert.equal((WINDOWS_HUMAN_INPUT_ACTIONS as readonly string[]).includes("setText"), false);
  assert.equal(windowsHumanInputAction("setText"), false);
  assert.deepEqual(decideInput(base, { action: "setText", text: "token" }), { allowed: false, code: "INPUT_ACTION_UNSUPPORTED" });
  assert.throws(() => canonicalWindowsInputPayload({ action: "setText", text: "token" }), /bounded native input/);
});
