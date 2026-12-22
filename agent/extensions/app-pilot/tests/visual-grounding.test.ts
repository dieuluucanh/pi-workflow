import test from "node:test";
import assert from "node:assert/strict";
import { bindVisualGrounding, checkGroundedPoint, describeGrounding, imagePointToPhysical, parseImagePoints, validateGroundingFrame, verifyVisualChange, visualPointMasked, type GroundingFrame, type VisualCaptureIdentity } from "../visual-grounding.ts";

const frame: GroundingFrame = Object.freeze({
  captureId: "ev_0123456789abcdef0123456789abcdef",
  frameId: "a".repeat(64),
  width: 100,
  height: 50,
  bounds: Object.freeze({ x: -1920, y: 0, width: 200, height: 100, dpiX: 144, dpiY: 144 }),
  capturedAt: 1_000,
});

test("image points are bounded to the image, deduplicated and capped", () => {
  const parsed = parseImagePoints("click (10,20) then (10, 20) and (99,49); bad (-1,5), (100,5), (1,2)", 100, 50, 2);
  assert.deepEqual(parsed.points, [{ x: 10, y: 20 }, { x: 99, y: 49 }]);
  assert.equal(parsed.rejected, 3, "out-of-image and over-limit candidates are rejected, not clamped");
  assert.deepEqual(parseImagePoints(undefined, 10, 10).points, []);
});

test("the explicit transform preserves a negative monitor origin and scales to physical pixels", () => {
  assert.deepEqual(imagePointToPhysical({ x: 0, y: 0 }, frame), { x: -1919, y: 1 });
  assert.deepEqual(imagePointToPhysical({ x: 99, y: 49 }, frame), { x: -1721, y: 99 });
  assert.equal(imagePointToPhysical({ x: 100, y: 0 }, frame), undefined);
});

test("grounding binds one capture and refuses malformed or mismatched frames", () => {
  assert.equal(validateGroundingFrame(frame), true);
  assert.equal(validateGroundingFrame({ ...frame, frameId: "nope" }), false);
  assert.equal(validateGroundingFrame({ ...frame, bounds: { ...frame.bounds, dpiX: 0 } }), false);
  const bound = bindVisualGrounding(frame, "Save is at (50,25)");
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  assert.equal(bound.value.advisory, true);
  assert.deepEqual(bound.value.points[0]?.image, { x: 50, y: 25 });
  assert.deepEqual(bound.value.transform, { scaleX: 2, scaleY: 2, offsetX: -1920, offsetY: 0 });
  assert.match(describeGrounding(bound.value), /Advisory grounding/);
  assert.equal(bindVisualGrounding(frame, "no coordinates here").ok, false);

  const point = bound.value;
  assert.deepEqual(checkGroundedPoint(point, 0, { frame, now: 2_000 }), { ok: true });
  assert.deepEqual(checkGroundedPoint(point, 0, { frame: { ...frame, captureId: "ev_ffffffffffffffffffffffffffffffff" }, now: 2_000 }), { ok: false, code: "GROUNDING_CAPTURE_MISMATCH" });
  assert.deepEqual(checkGroundedPoint(point, 0, { frame, now: 1_000 + 60_001 }), { ok: false, code: "GROUNDING_STALE" });
  assert.deepEqual(checkGroundedPoint(point, 0, { frame: { ...frame, bounds: { ...frame.bounds, width: 201 } }, now: 2_000 }), { ok: false, code: "GROUNDING_CAPTURE_MISMATCH" });
  assert.deepEqual(checkGroundedPoint(point, 0, { frame, now: 2_000, maskRegions: [{ x: -1820, y: 45, width: 10, height: 10 }] }), { ok: false, code: "GROUNDING_POINT_MASKED" });
  assert.deepEqual(checkGroundedPoint(point, 3, { frame, now: 2_000 }), { ok: false, code: "GROUNDING_POINT_OUTSIDE" });
});

test("visual change proof compares the masked scene and refuses stale/geometry changes or unchanged frames", () => {
  const base: VisualCaptureIdentity = { captureId: "ev_" + "1".repeat(32), frameId: "a".repeat(64), sceneDigest: "b".repeat(64), maskedSceneDigest: "c".repeat(64), bounds: { x: -1920, y: 0, width: 200, height: 100, dpiX: 144, dpiY: 144 }, capturedAt: 1_000 };
  const fresh = { ...base, captureId: "ev_" + "2".repeat(32), sceneDigest: "d".repeat(64), maskedSceneDigest: "e".repeat(64), capturedAt: 2_000 };
  assert.equal(verifyVisualChange(base, fresh, 2_500).ok, true);
  assert.equal(verifyVisualChange(base, { ...fresh, maskedSceneDigest: base.maskedSceneDigest }, 2_500).ok, false);
  assert.equal(verifyVisualChange(base, { ...fresh, bounds: { ...fresh.bounds, dpiX: 120 } }, 2_500).ok, false);
  assert.equal(verifyVisualChange(base, fresh, 2_000 + 60_001).ok, false);
  assert.equal(visualPointMasked({ x: -1900, y: 10 }, [{ x: -1920, y: 0, width: 50, height: 20 }]), true);
  assert.equal(visualPointMasked({ x: -1850, y: 10 }, [{ x: -1920, y: 0, width: 50, height: 20 }]), false);
  assert.equal(visualPointMasked({ x: 0, y: 0 }, [{ x: 0, y: 0, width: 0, height: 1 }]), true);
});
