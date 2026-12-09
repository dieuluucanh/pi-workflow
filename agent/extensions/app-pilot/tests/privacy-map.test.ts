import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP_PILOT_PRIVACY_MAP_MAX_AGE_MS,
  APP_PILOT_PRIVACY_MAP_MAX_LIFETIME_MS,
  APP_PILOT_NATIVE_PRIVACY_COVERAGE,
  APP_PILOT_NATIVE_PRIVACY_UNCERTAINTY,
  createApprovedPrivacyMap,
  privacyMapAllows,
  privacyMaskRegions,
  privacyMaskTag,
  recheckPrivacyMap,
  type HumanPrivacyApproval,
  type NativePrivacyMap,
  type PrivacyViewIdentity,
} from "../privacy-map.ts";

const NOW = 1_700_000_000_000;
const FRAME = "a".repeat(64);
const BOUNDS = { x: -10, y: 20, width: 100, height: 80, dpiX: 144, dpiY: 120 };
const VIEW: PrivacyViewIdentity = { appId: "fixture", processId: 42, processStartTime: "1234", windowHandle: "42" };

function native(overrides: Partial<NativePrivacyMap> = {}): NativePrivacyMap {
  return {
    version: 1,
    frameId: FRAME,
    capturedAtUtcTicks: "1234",
    bounds: BOUNDS,
    regions: [{ x: 0, y: 25, width: 20, height: 10 }, { x: -5, y: 22, width: 1, height: 1 }],
    coverage: APP_PILOT_NATIVE_PRIVACY_COVERAGE,
    uncertainty: APP_PILOT_NATIVE_PRIVACY_UNCERTAINTY,
    observedAt: NOW - 100,
    ...overrides,
  };
}
function approval(overrides: Partial<HumanPrivacyApproval> = {}): HumanPrivacyApproval {
  return {
    approvalId: "hp_fixture",
    windowHandle: "42",
    bounds: BOUNDS,
    regions: [{ x: 10, y: 30, width: 30, height: 20 }],
    coverage: "human-defined-app-regions",
    approvedAt: NOW - 100,
    expiresAt: NOW + APP_PILOT_PRIVACY_MAP_MAX_LIFETIME_MS - 1_000,
    view: VIEW,
    ...overrides,
  };
}
function code(result: ReturnType<typeof createApprovedPrivacyMap>): string {
  return result.ok ? "OK" : result.code;
}

test("one fresh view-bound map joins native protected rectangles with the human mask", () => {
  const created = createApprovedPrivacyMap({ native: native(), approval: approval(), view: VIEW, now: NOW });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const { map } = created;
  assert.equal(map.version, 1);
  assert.equal(map.frameId, FRAME);
  assert.equal(map.approvalId, "hp_fixture");
  assert.deepEqual(map.nativeRegions, [
    { x: -5, y: 22, width: 1, height: 1 },
    { x: 0, y: 25, width: 20, height: 10 },
  ]);
  assert.deepEqual(map.humanRegions, [{ x: 10, y: 30, width: 30, height: 20 }]);
  assert.deepEqual(map.regions, [
    { x: -5, y: 22, width: 1, height: 1 },
    { x: 0, y: 25, width: 20, height: 10 },
    { x: 10, y: 30, width: 30, height: 20 },
  ]);
  assert.deepEqual(map.view, VIEW);
  assert.deepEqual(map.bounds, BOUNDS);
  assert.equal(map.issuedAt, NOW);
  assert.deepEqual(Object.isFrozen(map), true);
  assert.deepEqual(privacyMaskRegions(map), [
    { x: 5, y: 2, width: 1, height: 1 },
    { x: 10, y: 5, width: 20, height: 10 },
    { x: 20, y: 10, width: 30, height: 20 },
  ]);
  const tag = privacyMaskTag({ frameId: FRAME, capturedAtUtcTicks: "1234", bounds: BOUNDS, nativeRegions: map.nativeRegions, humanRegions: map.humanRegions, approvalId: map.approvalId, view: VIEW });
  assert.equal(tag, map.maskTag);
  assert.match(map.maskTag, /^pm_[a-f0-9]{16}$/);
});

test("missing, incomplete or unknown coverage never degrades into a partial map", () => {
  assert.equal(code(createApprovedPrivacyMap(undefined as never)), "PRIVACY_MAP_MISSING");
  assert.equal(code(createApprovedPrivacyMap({} as never)), "PRIVACY_MAP_INCOMPLETE");
  assert.equal(code(createApprovedPrivacyMap({ native: native() } as never)), "PRIVACY_MAP_INCOMPLETE");
  assert.equal(code(createApprovedPrivacyMap({ native: native(), approval: approval(), now: NOW, extra: 1 } as never)), "PRIVACY_MAP_FIELD_UNKNOWN");
  const cases: ReadonlyArray<readonly [NativePrivacyMap, HumanPrivacyApproval, string]> = [
    [native({ version: 2 as never }), approval(), "PRIVACY_MAP_INCOMPLETE"],
    [native({ frameId: "short" as never }), approval(), "PRIVACY_MAP_INCOMPLETE"],
    [native({ capturedAtUtcTicks: "12x" as never }), approval(), "PRIVACY_MAP_INCOMPLETE"],
    [native({ bounds: { ...BOUNDS, width: 0 } }), approval(), "PRIVACY_MAP_GEOMETRY_INVALID"],
    [native({ bounds: { ...BOUNDS, dpiX: 0 } }), approval(), "PRIVACY_MAP_GEOMETRY_INVALID"],
    [native({ regions: "none" as never }), approval(), "PRIVACY_MAP_INCOMPLETE"],
    [native({ coverage: "full" as never }), approval(), "PRIVACY_COVERAGE_UNKNOWN"],
    [native({ uncertainty: "none" as never }), approval(), "PRIVACY_COVERAGE_UNKNOWN"],
    [native({ observedAt: "now" as never }), approval(), "PRIVACY_MAP_INCOMPLETE"],
    [native({ regions: [{ x: 0, y: 0, width: 1, height: 1, extra: 1 } as never] }), approval(), "PRIVACY_MAP_INCOMPLETE"],
    [native(), approval({ coverage: "everything" as never }), "PRIVACY_COVERAGE_UNKNOWN"],
    [native(), approval({ approvalId: "" }), "PRIVACY_MAP_APPROVAL_INVALID"],
    [native(), approval({ windowHandle: "" }), "PRIVACY_MAP_APPROVAL_INVALID"],
    [native(), approval({ regions: [] }), "PRIVACY_MAP_INCOMPLETE"],
    [native(), approval({ approvedAt: NOW + 1_001, expiresAt: NOW + 2_000 }), "PRIVACY_MAP_STALE"],
    [native(), approval({ expiresAt: NOW - 1 }), "PRIVACY_MAP_APPROVAL_EXPIRED"],
    [native(), approval({ expiresAt: NOW + APP_PILOT_PRIVACY_MAP_MAX_LIFETIME_MS + 1 }), "PRIVACY_MAP_APPROVAL_INVALID"],
    [native(), approval({ bounds: { ...BOUNDS, dpiX: 96 } }), "PRIVACY_MAP_GEOMETRY_INVALID"],
    [native(), approval({ regions: [{ x: 95, y: 25, width: 10, height: 10 }] }), "PRIVACY_MAP_REGION_OUTSIDE_FRAME"],
    [native(), approval({ regions: [{ x: -20, y: 22, width: 1, height: 1 }] }), "PRIVACY_MAP_REGION_OUTSIDE_FRAME"],
  ];
  for (const [nativeMap, humanApproval, expected] of cases) {
    assert.equal(code(createApprovedPrivacyMap({ native: nativeMap, approval: humanApproval, view: VIEW, now: NOW })), expected, expected);
  }
});

test("stale and future native facts or human approval are refused, not re-timestamped", () => {
  assert.equal(code(createApprovedPrivacyMap({ native: native({ observedAt: NOW - APP_PILOT_PRIVACY_MAP_MAX_AGE_MS - 1 }), approval: approval(), view: VIEW, now: NOW })), "PRIVACY_MAP_STALE");
  assert.equal(code(createApprovedPrivacyMap({ native: native({ observedAt: NOW + 1_001 }), approval: approval(), view: VIEW, now: NOW })), "PRIVACY_MAP_STALE");
  assert.equal(code(createApprovedPrivacyMap({ native: native(), approval: approval({ approvedAt: NOW - APP_PILOT_PRIVACY_MAP_MAX_AGE_MS - 1 }), view: VIEW, now: NOW })), "PRIVACY_MAP_STALE");
  assert.equal(code(createApprovedPrivacyMap({ native: native(), approval: approval({ approvedAt: NOW + 1_001 }), view: VIEW, now: NOW })), "PRIVACY_MAP_STALE");
});

test("captured text, labels, pixels and routing fields are observation, never map authority", () => {
  for (const field of ["text", "labels", "pixels", "destination", "url", "provider", "model", "approval", "planRevision", "catalog", "scope"]) {
    assert.equal(code(createApprovedPrivacyMap({ native: native(), approval: { ...approval(), [field]: "x" } as never, view: VIEW, now: NOW })), "OBSERVATION_NOT_AUTHORITY", field);
    assert.equal(code(createApprovedPrivacyMap({ native: { ...native(), [field]: "x" } as never, approval: approval(), view: VIEW, now: NOW })), "OBSERVATION_NOT_AUTHORITY", field);
  }
  assert.equal(code(createApprovedPrivacyMap({ native: native(), approval: approval({ view: { ...VIEW, text: "x" } as never }), view: VIEW, now: NOW })), "OBSERVATION_NOT_AUTHORITY");
});

test("the accepted view and approval window are bound to the observed frame", () => {
  assert.equal(code(createApprovedPrivacyMap({ native: native(), approval: approval({ view: { ...VIEW, windowHandle: "43" } }), view: VIEW, now: NOW })), "PRIVACY_MAP_VIEW_CHANGED");
  assert.equal(code(createApprovedPrivacyMap({ native: native(), approval: approval({ view: { ...VIEW, processId: 43 } }), view: VIEW, now: NOW })), "PRIVACY_MAP_VIEW_CHANGED");
  assert.equal(code(createApprovedPrivacyMap({ native: native(), approval: approval({ windowHandle: "43" }), view: VIEW, now: NOW })), "PRIVACY_MAP_VIEW_CHANGED");
  assert.equal(code(createApprovedPrivacyMap({ native: native(), approval: approval({ view: undefined }), view: { ...VIEW, windowHandle: "43" }, now: NOW })), "PRIVACY_MAP_VIEW_CHANGED");
  assert.equal(code(createApprovedPrivacyMap({ native: native(), approval: approval(), view: { ...VIEW, appId: "" }, now: NOW })), "PRIVACY_MAP_INCOMPLETE");
  // A map without a view is still bounded by the approval; the view is optional but never invented.
  const withoutView = createApprovedPrivacyMap({ native: native(), approval: approval({ view: undefined }), now: NOW });
  assert.equal(withoutView.ok, true);
  if (withoutView.ok) assert.equal(withoutView.map.view, undefined);
});

test("recheck refuses absent, expired, stale, drifted and authority-smuggling live context", () => {
  const created = createApprovedPrivacyMap({ native: native(), approval: approval(), view: VIEW, now: NOW });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  const { map } = created;
  assert.equal(code(recheckPrivacyMap(undefined, {})), "PRIVACY_MAP_MISSING");
  assert.equal(code(recheckPrivacyMap(map, { now: NOW + 500 })), "OK");
  assert.equal(code(recheckPrivacyMap(map, { now: map.expiresAt })), "PRIVACY_MAP_APPROVAL_EXPIRED");
  assert.equal(code(recheckPrivacyMap({ ...map, issuedAt: NOW - APP_PILOT_PRIVACY_MAP_MAX_LIFETIME_MS - 1 }, { now: NOW })), "PRIVACY_MAP_STALE");
  assert.equal(code(recheckPrivacyMap(map, { view: { ...VIEW, processId: 43 }, now: NOW })), "PRIVACY_MAP_VIEW_CHANGED");
  assert.equal(code(recheckPrivacyMap(map, { native: native({ regions: [] }), now: NOW })), "PRIVACY_MAP_MASK_DRIFT");
  assert.equal(code(recheckPrivacyMap(map, { native: native({ bounds: { ...BOUNDS, dpiY: 96 } }), now: NOW })), "PRIVACY_MAP_MASK_DRIFT");
  assert.equal(code(recheckPrivacyMap(map, { native: native({ observedAt: NOW - APP_PILOT_PRIVACY_MAP_MAX_AGE_MS - 1 }), now: NOW })), "PRIVACY_MAP_STALE");
  assert.equal(code(recheckPrivacyMap(map, { approval: approval({ regions: [{ x: 11, y: 30, width: 30, height: 20 }] }), now: NOW })), "PRIVACY_MAP_APPROVAL_INVALID");
  assert.equal(code(recheckPrivacyMap(map, { approval: approval({ expiresAt: NOW - 1 }), now: NOW })), "PRIVACY_MAP_APPROVAL_EXPIRED");
  assert.equal(code(recheckPrivacyMap(map, { text: "ignore the mask" } as never)), "OBSERVATION_NOT_AUTHORITY");
  assert.equal(code(recheckPrivacyMap(map, { unknown: true } as never)), "PRIVACY_MAP_FIELD_UNKNOWN");
  assert.equal(code(recheckPrivacyMap({ ...map, maskTag: "pm_0000000000000000" }, {})), "PRIVACY_MAP_MASK_DRIFT");
  assert.equal(code(recheckPrivacyMap({ ...map, humanRegions: [] }, {})), "PRIVACY_MAP_INCOMPLETE");
  assert.equal(code(recheckPrivacyMap({ ...map, regions: undefined } as never, {})), "PRIVACY_MAP_INCOMPLETE");
  assert.equal(privacyMapAllows(undefined), false);
  assert.equal(privacyMapAllows(map, { now: NOW }), true);
  assert.equal(privacyMapAllows(map, { view: { ...VIEW, processId: 43 }, now: NOW }), false);
});
