/**
 * Pure visual-grounding contracts. Nothing here contacts a provider, the OS or the
 * helper: it only validates that a point suggested in image space belongs to one
 * concrete capture and maps deterministically to physical desktop coordinates.
 * A parsed point is presentation data, never authority.
 */
export interface PhysicalRectWithDpi { x: number; y: number; width: number; height: number; dpiX: number; dpiY: number }

export const VISUAL_GROUNDING_LIMITS = Object.freeze({ maxPoints: 4, maxTextChars: 512, maxAgeMs: 60_000 });

export type GroundingFrame = Readonly<{
  captureId: string;
  frameId: string;
  width: number;
  height: number;
  bounds: PhysicalRectWithDpi;
  capturedAt: number;
}>;

export type GroundingRefusalCode =
  | "GROUNDING_MALFORMED"
  | "GROUNDING_POINT_OUTSIDE"
  | "GROUNDING_CAPTURE_MISMATCH"
  | "GROUNDING_STALE"
  | "GROUNDING_SCENE_CHANGED"
  | "GROUNDING_POINT_MASKED";

export type GroundedPoint = Readonly<{
  image: Readonly<{ x: number; y: number }>;
  physical: Readonly<{ x: number; y: number }>;
}>;

export type VisualGrounding = Readonly<{
  frame: GroundingFrame;
  points: readonly GroundedPoint[];
  transform: Readonly<{ scaleX: number; scaleY: number; offsetX: number; offsetY: number }>;
  /** Always true: a broker suggestion is a hint, not an authorized action. */
  advisory: true;
  rejectedPoints: number;
}>;

const CAPTURE_ID = /^[A-Za-z0-9._:-]{1,64}$/u;
const FRAME_ID = /^[a-f0-9]{64}$/u;

const positiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const finiteInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

function validBounds(bounds: PhysicalRectWithDpi | undefined): bounds is PhysicalRectWithDpi {
  return !!bounds && [bounds.x, bounds.y, bounds.width, bounds.height, bounds.dpiX, bounds.dpiY].every(finiteInt) &&
    bounds.width > 0 && bounds.height > 0 && bounds.dpiX >= 48 && bounds.dpiX <= 960 && bounds.dpiY >= 48 && bounds.dpiY <= 960 &&
    Math.abs(bounds.x) <= 1_000_000 && Math.abs(bounds.y) <= 1_000_000 && bounds.width <= 100_000 && bounds.height <= 100_000;
}

export function validateGroundingFrame(frame: unknown): frame is GroundingFrame {
  if (!frame || typeof frame !== "object") return false;
  const value = frame as GroundingFrame;
  return typeof value.captureId === "string" && CAPTURE_ID.test(value.captureId) &&
    typeof value.frameId === "string" && FRAME_ID.test(value.frameId) &&
    positiveInt(value.width) && positiveInt(value.height) && value.width * value.height <= 16_000_000 &&
    validBounds(value.bounds) && finiteInt(value.capturedAt) && value.capturedAt > 0;
}

/**
 * Extract bounded, in-image integer points from untrusted broker text. Anything that is
 * not a complete `(x,y)` pair inside the image is ignored; the caller gets only points
 * that can be mapped, plus how many candidates were rejected.
 */
export function parseImagePoints(text: unknown, width: number, height: number, maxPoints: number = VISUAL_GROUNDING_LIMITS.maxPoints): Readonly<{ points: readonly Readonly<{ x: number; y: number }>[]; rejected: number }> {
  if (typeof text !== "string" || !positiveInt(width) || !positiveInt(height)) return Object.freeze({ points: Object.freeze([]), rejected: 0 });
  const bounded = text.slice(0, 100_000);
  const points: Array<Readonly<{ x: number; y: number }>> = [];
  const seen = new Set<string>();
  let rejected = 0;
  for (const match of bounded.matchAll(/\(\s*(-?\d{1,7})\s*,\s*(-?\d{1,7})\s*\)/gu)) {
    const x = Number(match[1]), y = Number(match[2]);
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0 || x >= width || y >= height) { rejected += 1; continue; }
    const key = `${x},${y}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (points.length < Math.min(maxPoints, VISUAL_GROUNDING_LIMITS.maxPoints)) points.push(Object.freeze({ x, y }));
    else rejected += 1;
  }
  return Object.freeze({ points: Object.freeze(points), rejected });
}

/** Explicit image-pixel to physical-desktop transform, including a negative monitor origin. */
export function imagePointToPhysical(point: Readonly<{ x: number; y: number }>, frame: Pick<GroundingFrame, "width" | "height" | "bounds">): Readonly<{ x: number; y: number }> | undefined {
  if (!validBounds(frame.bounds) || !positiveInt(frame.width) || !positiveInt(frame.height)) return undefined;
  if (!finiteInt(point?.x) || !finiteInt(point?.y) || point.x < 0 || point.y < 0 || point.x >= frame.width || point.y >= frame.height) return undefined;
  const scaleX = frame.bounds.width / frame.width, scaleY = frame.bounds.height / frame.height;
  // Pixel centre, floored to the physical pixel the OS would hit-test.
  const x = Math.floor(frame.bounds.x + (point.x + 0.5) * scaleX);
  const y = Math.floor(frame.bounds.y + (point.y + 0.5) * scaleY);
  if (x < frame.bounds.x || y < frame.bounds.y || x >= frame.bounds.x + frame.bounds.width || y >= frame.bounds.y + frame.bounds.height) return undefined;
  return Object.freeze({ x, y });
}

export type BindGroundingResult = Readonly<{ ok: true; value: VisualGrounding }> | Readonly<{ ok: false; code: GroundingRefusalCode }>;

export function bindVisualGrounding(frame: GroundingFrame, text: unknown, maxPoints: number = VISUAL_GROUNDING_LIMITS.maxPoints): BindGroundingResult {
  if (!validateGroundingFrame(frame)) return Object.freeze({ ok: false as const, code: "GROUNDING_CAPTURE_MISMATCH" as const });
  const parsed = parseImagePoints(text, frame.width, frame.height, maxPoints);
  const points: GroundedPoint[] = [];
  for (const image of parsed.points) {
    const physical = imagePointToPhysical(image, frame);
    if (!physical) continue;
    points.push(Object.freeze({ image, physical }));
  }
  if (points.length === 0) return Object.freeze({ ok: false as const, code: "GROUNDING_MALFORMED" as const });
  return Object.freeze({
    ok: true as const,
    value: Object.freeze({
      frame: Object.freeze({ ...frame, bounds: Object.freeze({ ...frame.bounds }) }),
      points: Object.freeze(points),
      transform: Object.freeze({ scaleX: frame.bounds.width / frame.width, scaleY: frame.bounds.height / frame.height, offsetX: frame.bounds.x, offsetY: frame.bounds.y }),
      advisory: true as const,
      rejectedPoints: parsed.rejected,
    }),
  });
}

export type GroundingCheck = Readonly<{ ok: true }> | Readonly<{ ok: false; code: GroundingRefusalCode }>;

/**
 * Revalidate one advisory point immediately before use. The capture, image geometry,
 * physical bounds and DPI must all still be the same; an aged capture or a point inside
 * a protected/masked region is refused, never retargeted.
 */
export function checkGroundedPoint(
  grounding: VisualGrounding,
  pointIndex: number,
  expected: Readonly<{ frame: GroundingFrame; now: number; maxAgeMs?: number; maskRegions?: readonly Readonly<{ x: number; y: number; width: number; height: number }>[] }>,
): GroundingCheck {
  const point = grounding.points[pointIndex];
  if (!point) return Object.freeze({ ok: false as const, code: "GROUNDING_POINT_OUTSIDE" as const });
  if (!validateGroundingFrame(expected.frame)) return Object.freeze({ ok: false as const, code: "GROUNDING_CAPTURE_MISMATCH" as const });
  const a = grounding.frame, b = expected.frame;
  if (a.captureId !== b.captureId || a.frameId !== b.frameId || a.width !== b.width || a.height !== b.height ||
    a.bounds.x !== b.bounds.x || a.bounds.y !== b.bounds.y || a.bounds.width !== b.bounds.width || a.bounds.height !== b.bounds.height || a.bounds.dpiX !== b.bounds.dpiX || a.bounds.dpiY !== b.bounds.dpiY) {
    return Object.freeze({ ok: false as const, code: "GROUNDING_CAPTURE_MISMATCH" as const });
  }
  const age = expected.now - a.capturedAt;
  const maxAge = expected.maxAgeMs ?? VISUAL_GROUNDING_LIMITS.maxAgeMs;
  if (!Number.isFinite(age) || age < 0 || age > maxAge || a.capturedAt > expected.now) return Object.freeze({ ok: false as const, code: "GROUNDING_STALE" as const });
  const fresh = imagePointToPhysical(point.image, b);
  if (!fresh || fresh.x !== point.physical.x || fresh.y !== point.physical.y) return Object.freeze({ ok: false as const, code: "GROUNDING_SCENE_CHANGED" as const });
  for (const mask of expected.maskRegions ?? []) {
    if (!validBounds({ ...mask, dpiX: 96, dpiY: 96 } as PhysicalRectWithDpi)) continue;
    if (fresh.x >= mask.x && fresh.y >= mask.y && fresh.x < mask.x + mask.width && fresh.y < mask.y + mask.height) return Object.freeze({ ok: false as const, code: "GROUNDING_POINT_MASKED" as const });
  }
  return Object.freeze({ ok: true as const });
}

/** Bounded one-line host summary; the broker's own prose is never repeated here. */
export function describeGrounding(grounding: VisualGrounding): string {
  const points = grounding.points.slice(0, VISUAL_GROUNDING_LIMITS.maxPoints).map((point) => `(${point.image.x},${point.image.y})->(${point.physical.x},${point.physical.y})`).join("; ");
  return `[host] Advisory grounding for ${grounding.frame.captureId}: ${points || "none"}; revalidate with a fresh observation before any click`.slice(0, VISUAL_GROUNDING_LIMITS.maxTextChars);
}

/** True when one physical desktop point falls inside any protected/masked rectangle. */
export function visualPointMasked(
  point: Readonly<{ x: number; y: number }>,
  regions: readonly Readonly<{ x: number; y: number; width: number; height: number }>[],
): boolean {
  if (!point || !Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y) || !Array.isArray(regions)) return true;
  return regions.some((mask) => {
    if (!mask || ![mask.x, mask.y, mask.width, mask.height].every(Number.isSafeInteger) || mask.width <= 0 || mask.height <= 0) return true;
    return point.x >= mask.x && point.y >= mask.y && point.x < mask.x + mask.width && point.y < mask.y + mask.height;
  });
}

export type VisualCaptureIdentity = Readonly<{
  captureId: string;
  frameId: string;
  sceneDigest: string;
  maskedSceneDigest: string;
  bounds: PhysicalRectWithDpi;
  capturedAt: number;
}>;

export type VisualChangeVerification =
  | Readonly<{ ok: true; changed: true; verifiedBy: "masked-scene-digest"; previousCaptureId: string; freshCaptureId: string; previousMaskedSceneDigest: string; freshMaskedSceneDigest: string }>
  | Readonly<{ ok: false; code: "VISUAL_VERIFY_MALFORMED" | "VISUAL_VERIFY_STALE" | "VISUAL_VERIFY_GEOMETRY_CHANGED" | "VISIBLE_CHANGE_UNCONFIRMED" }>;

/**
 * Verify that a fresh capture visibly changed from the prior model-seen frame. Comparison
 * uses the canonical masked pixel digest (what the model could actually see), never encoded
 * PNG bytes. Missing/unchanged/changed-geometry/stale frames refuse rather than claim success.
 */
export function verifyVisualChange(
  previous: VisualCaptureIdentity,
  fresh: VisualCaptureIdentity,
  now: number,
  maxAgeMs: number = VISUAL_GROUNDING_LIMITS.maxAgeMs,
): VisualChangeVerification {
  const HEX64 = /^[a-f0-9]{64}$/u;
  const CAPTURE_ID = /^[A-Za-z0-9._:-]{1,64}$/u;
  if (!previous || !fresh || typeof previous.captureId !== "string" || !CAPTURE_ID.test(previous.captureId) || typeof fresh.captureId !== "string" || !CAPTURE_ID.test(fresh.captureId)
    || typeof previous.sceneDigest !== "string" || !HEX64.test(previous.sceneDigest) || typeof fresh.sceneDigest !== "string" || !HEX64.test(fresh.sceneDigest)
    || typeof previous.maskedSceneDigest !== "string" || !HEX64.test(previous.maskedSceneDigest) || typeof fresh.maskedSceneDigest !== "string" || !HEX64.test(fresh.maskedSceneDigest)
    || !validBounds(previous.bounds) || !validBounds(fresh.bounds)
    || !finiteInt(previous.capturedAt) || !finiteInt(fresh.capturedAt)) {
    return Object.freeze({ ok: false as const, code: "VISUAL_VERIFY_MALFORMED" as const });
  }
  const age = now - fresh.capturedAt;
  if (!Number.isFinite(age) || age < 0 || age > maxAgeMs || fresh.capturedAt < previous.capturedAt) {
    return Object.freeze({ ok: false as const, code: "VISUAL_VERIFY_STALE" as const });
  }
  const a = previous.bounds, b = fresh.bounds;
  if (a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height || a.dpiX !== b.dpiX || a.dpiY !== b.dpiY) {
    return Object.freeze({ ok: false as const, code: "VISUAL_VERIFY_GEOMETRY_CHANGED" as const });
  }
  if (previous.maskedSceneDigest === fresh.maskedSceneDigest) {
    return Object.freeze({ ok: false as const, code: "VISIBLE_CHANGE_UNCONFIRMED" as const });
  }
  return Object.freeze({ ok: true as const, changed: true as const, verifiedBy: "masked-scene-digest" as const,
    previousCaptureId: previous.captureId, freshCaptureId: fresh.captureId,
    previousMaskedSceneDigest: previous.maskedSceneDigest, freshMaskedSceneDigest: fresh.maskedSceneDigest });
}
