/**
 * Fresh human-approved, view-bound privacy map for one native capture.
 *
 * This module is pure and dependency-free on purpose: it is compiled into the hosted
 * payload closure (which only exposes `node:crypto`, `node:https`, `node:stream` and the
 * Pi AI compat adapter) and it performs no I/O.
 *
 * A map is only ever built from host-owned native inspection facts plus an explicit
 * human approval. Captured text, accessibility labels and pixels are observation data and
 * are refused as authority: a map may never carry a destination, approval flag, catalog
 * entry, plan revision, scope or grant handle.
 */

export const APP_PILOT_PRIVACY_MAP_VERSION = 1 as const;
/** Maximum age of the native inspection facts and of the human approval at first use. */
export const APP_PILOT_PRIVACY_MAP_MAX_AGE_MS = 5_000;
/** A capture is stored and disclosed inside one bounded admission window. */
export const APP_PILOT_PRIVACY_MAP_MAX_LIFETIME_MS = 60_000;
export const APP_PILOT_NATIVE_PRIVACY_COVERAGE = "uia-only" as const;
export const APP_PILOT_NATIVE_PRIVACY_UNCERTAINTY = "non-hwnd-overlay-and-custom-canvas-coverage-unknown" as const;
export const APP_PILOT_HUMAN_PRIVACY_COVERAGE = "human-defined-app-regions" as const;

export type PrivacyRect = Readonly<{ x: number; y: number; width: number; height: number }>;
export type PrivacyBounds = Readonly<{ x: number; y: number; width: number; height: number; dpiX: number; dpiY: number }>;
export type PrivacyViewIdentity = Readonly<{
  appId: string;
  processId: number;
  processStartTime: string;
  windowHandle: string;
}>;
export type NativePrivacyMap = Readonly<{
  version: 1;
  frameId: string;
  capturedAtUtcTicks: string;
  bounds: PrivacyBounds;
  regions: readonly PrivacyRect[];
  coverage: typeof APP_PILOT_NATIVE_PRIVACY_COVERAGE;
  uncertainty: typeof APP_PILOT_NATIVE_PRIVACY_UNCERTAINTY;
  /** Host clock reading for the native inspection facts. */
  observedAt: number;
}>;
export type HumanPrivacyApproval = Readonly<{
  approvalId: string;
  windowHandle: string;
  bounds: PrivacyBounds;
  regions: readonly PrivacyRect[];
  coverage: typeof APP_PILOT_HUMAN_PRIVACY_COVERAGE;
  approvedAt: number;
  expiresAt: number;
  view?: PrivacyViewIdentity;
}>;
export type ApprovedPrivacyMap = Readonly<{
  version: 1;
  approvalId: string;
  view?: PrivacyViewIdentity;
  frameId: string;
  capturedAtUtcTicks: string;
  bounds: PrivacyBounds;
  nativeRegions: readonly PrivacyRect[];
  humanRegions: readonly PrivacyRect[];
  /** Union of native protected rectangles and the human mask, in physical desktop pixels. */
  regions: readonly PrivacyRect[];
  /** Stable drift detector over the exact view/geometry/regions. Not a MAC. */
  maskTag: string;
  coverage: Readonly<{
    native: typeof APP_PILOT_NATIVE_PRIVACY_COVERAGE;
    uncertainty: typeof APP_PILOT_NATIVE_PRIVACY_UNCERTAINTY;
    human: typeof APP_PILOT_HUMAN_PRIVACY_COVERAGE;
  }>;
  issuedAt: number;
  expiresAt: number;
}>;

export const PRIVACY_MAP_FAILURES = Object.freeze([
  "PRIVACY_MAP_MISSING",
  "PRIVACY_MAP_STALE",
  "PRIVACY_MAP_INCOMPLETE",
  "PRIVACY_COVERAGE_UNKNOWN",
  "PRIVACY_MAP_GEOMETRY_INVALID",
  "PRIVACY_MAP_REGION_OUTSIDE_FRAME",
  "PRIVACY_MAP_APPROVAL_INVALID",
  "PRIVACY_MAP_APPROVAL_EXPIRED",
  "PRIVACY_MAP_MASK_DRIFT",
  "PRIVACY_MAP_VIEW_CHANGED",
  "PRIVACY_MAP_FIELD_UNKNOWN",
  "OBSERVATION_NOT_AUTHORITY",
] as const);
export type PrivacyMapFailure = (typeof PRIVACY_MAP_FAILURES)[number];
export type PrivacyMapResult =
  | Readonly<{ ok: true; map: ApprovedPrivacyMap }>
  | Readonly<{ ok: false; code: PrivacyMapFailure; reason: string }>;

const NATIVE_FIELDS = ["version", "frameId", "capturedAtUtcTicks", "bounds", "regions", "coverage", "uncertainty", "observedAt"] as const;
const APPROVAL_FIELDS = ["approvalId", "windowHandle", "bounds", "regions", "coverage", "approvedAt", "expiresAt", "view"] as const;
const BOUNDS_FIELDS = ["x", "y", "width", "height", "dpiX", "dpiY"] as const;
const VIEW_FIELDS = ["appId", "processId", "processStartTime", "windowHandle"] as const;
/**
 * Fields that would turn an observation, an approval or a routing decision into map input.
 * The list is deliberately broad: unknown keys are refused anyway, and these get the
 * specific non-authority code so callers cannot mistake the refusal for a typo.
 */
const AUTHORITY_FIELDS = new Set([
  "destination", "requesturl", "url", "uri", "origin", "endpoint", "host", "provider", "model", "bearer", "apikey", "account",
  "approval", "approved", "authorized", "authorization", "grant", "handle", "scope", "consent", "permission",
  "plan", "planrevision", "revision", "stepplan", "catalog", "catalogrevision", "launch", "entry",
  "text", "label", "labels", "observation", "renderedtext", "pixels", "image", "bytes", "ocr", "title",
]);

function fail(code: PrivacyMapFailure, reason: string): PrivacyMapResult {
  return Object.freeze({ ok: false as const, code, reason });
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function fieldSet(value: Readonly<Record<string, unknown>>, allowed: readonly string[]): PrivacyMapResult | undefined {
  for (const key of Object.keys(value)) {
    if (AUTHORITY_FIELDS.has(key.toLowerCase())) {
      return fail("OBSERVATION_NOT_AUTHORITY", `captured observation field '${key}' cannot become privacy-map authority`);
    }
    if (!allowed.includes(key)) return fail("PRIVACY_MAP_FIELD_UNKNOWN", `unknown privacy-map field '${key}'`);
  }
  return undefined;
}
function isSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}
function validOpaqueText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);
}
function validBounds(value: unknown): value is PrivacyBounds {
  const row = record(value);
  if (!row) return false;
  if (fieldSet(row, BOUNDS_FIELDS)) return false;
  if (![row.x, row.y, row.width, row.height, row.dpiX, row.dpiY].every(isSafeInt)) return false;
  const width = row.width as number, height = row.height as number;
  return width > 0 && height > 0 && width <= 100_000 && height <= 100_000
    && Math.abs(row.x as number) <= 1_000_000 && Math.abs(row.y as number) <= 1_000_000
    && (row.dpiX as number) >= 48 && (row.dpiX as number) <= 960 && (row.dpiY as number) >= 48 && (row.dpiY as number) <= 960;
}
function validRect(value: unknown): value is PrivacyRect {
  const row = record(value);
  return !!row && Object.keys(row).length === 4 && ["x", "y", "width", "height"].every((key) => isSafeInt(row[key]))
    && (row.width as number) > 0 && (row.height as number) > 0 && (row.width as number) <= 100_000 && (row.height as number) <= 100_000
    && Math.abs(row.x as number) <= 1_000_000 && Math.abs(row.y as number) <= 1_000_000;
}
function inside(region: PrivacyRect, bounds: PrivacyBounds): boolean {
  return region.x >= bounds.x && region.y >= bounds.y
    && region.x + region.width <= bounds.x + bounds.width && region.y + region.height <= bounds.y + bounds.height;
}
function canonicalRegions(regions: readonly PrivacyRect[]): readonly PrivacyRect[] {
  const key = (r: PrivacyRect) => `${r.x},${r.y},${r.width},${r.height}`;
  const seen = new Set<string>();
  const result: PrivacyRect[] = [];
  for (const region of [...regions].sort((a, b) => a.x - b.x || a.y - b.y || a.width - b.width || a.height - b.height)) {
    const id = key(region);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(Object.freeze({ x: region.x, y: region.y, width: region.width, height: region.height }));
  }
  return Object.freeze(result);
}
function validView(value: unknown): value is PrivacyViewIdentity {
  const row = record(value);
  if (!row) return false;
  if (fieldSet(row, VIEW_FIELDS)) return false;
  return validOpaqueText(row.appId, 128) && isSafeInt(row.processId) && row.processId > 0
    && (typeof row.processStartTime === "string" ? /^\d{1,24}$/.test(row.processStartTime) : isSafeInt(row.processStartTime))
    && validOpaqueText(row.windowHandle, 64);
}
/** Stable, dependency-free drift detector over the exact bound facts. Not a MAC. */
export function privacyMaskTag(input: {
  frameId: string;
  capturedAtUtcTicks: string;
  bounds: PrivacyBounds;
  nativeRegions: readonly PrivacyRect[];
  humanRegions: readonly PrivacyRect[];
  approvalId: string;
  view?: PrivacyViewIdentity;
}): string {
  const canonical = JSON.stringify([
    APP_PILOT_PRIVACY_MAP_VERSION, input.frameId, input.capturedAtUtcTicks, input.approvalId,
    input.bounds.x, input.bounds.y, input.bounds.width, input.bounds.height, input.bounds.dpiX, input.bounds.dpiY,
    input.view ? [input.view.appId, input.view.processId, input.view.processStartTime, input.view.windowHandle] : null,
    canonicalRegions(input.nativeRegions).map((r) => [r.x, r.y, r.width, r.height]),
    canonicalRegions(input.humanRegions).map((r) => [r.x, r.y, r.width, r.height]),
  ]);
  let a = 0x811c9dc5, b = 0x01000193;
  for (let index = 0; index < canonical.length; index++) {
    const code = canonical.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x85ebca6b) >>> 0;
  }
  return `pm_${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}
/** Mask rectangles relative to the capture origin, ready for the PNG sanitizer. */
export function privacyMaskRegions(map: ApprovedPrivacyMap): readonly PrivacyRect[] {
  return Object.freeze(map.regions.map((region) => Object.freeze({
    x: region.x - map.bounds.x, y: region.y - map.bounds.y, width: region.width, height: region.height,
  })));
}

/**
 * Build one fresh map. Every refusal is explicit: missing, stale, incomplete or unknown
 * coverage never degrades into a partial map.
 */
export function createApprovedPrivacyMap(input: {
  native: NativePrivacyMap;
  approval: HumanPrivacyApproval;
  view?: PrivacyViewIdentity;
  now?: number;
}): PrivacyMapResult {
  const outer = record(input);
  if (!outer) return fail("PRIVACY_MAP_MISSING", "no privacy-map input was supplied");
  const unknownOuter = Object.keys(outer).filter((key) => !["native", "approval", "view", "now"].includes(key));
  if (unknownOuter.length) return fail("PRIVACY_MAP_FIELD_UNKNOWN", `unknown privacy-map input field '${unknownOuter[0]}'`);
  const native = record(outer.native);
  const approval = record(outer.approval);
  if (!native || !approval) return fail("PRIVACY_MAP_INCOMPLETE", "both the native inspection map and the human approval are required");
  const nativeFields = fieldSet(native, NATIVE_FIELDS);
  if (nativeFields) return nativeFields;
  const approvalFields = fieldSet(approval, APPROVAL_FIELDS);
  if (approvalFields) return approvalFields;
  if (outer.view !== undefined) {
    const viewRow = record(outer.view);
    if (!viewRow) return fail("PRIVACY_MAP_INCOMPLETE", "the view identity is malformed");
    const viewFields = fieldSet(viewRow, VIEW_FIELDS);
    if (viewFields) return viewFields;
    if (!validView(viewRow)) return fail("PRIVACY_MAP_INCOMPLETE", "the view identity is incomplete");
  }
  if (native.version !== APP_PILOT_PRIVACY_MAP_VERSION) return fail("PRIVACY_MAP_INCOMPLETE", "unsupported native privacy-map version");
  if (typeof native.frameId !== "string" || !/^[a-f0-9]{64}$/i.test(native.frameId)) return fail("PRIVACY_MAP_INCOMPLETE", "the native frame identity is missing or malformed");
  if (typeof native.capturedAtUtcTicks !== "string" || !/^\d{1,24}$/.test(native.capturedAtUtcTicks)) return fail("PRIVACY_MAP_INCOMPLETE", "the native capture timestamp is missing or malformed");
  if (!validBounds(native.bounds)) return fail("PRIVACY_MAP_GEOMETRY_INVALID", "the native capture geometry is invalid");
  if (!Array.isArray(native.regions) || native.regions.length > 256 || !native.regions.every(validRect)) return fail("PRIVACY_MAP_INCOMPLETE", "the native protected-region list is missing, oversized or malformed");
  if (native.coverage !== APP_PILOT_NATIVE_PRIVACY_COVERAGE || native.uncertainty !== APP_PILOT_NATIVE_PRIVACY_UNCERTAINTY) {
    return fail("PRIVACY_COVERAGE_UNKNOWN", "the native inspection must declare its exact UIA-only coverage and its overlay/custom-canvas uncertainty");
  }
  if (!isSafeInt(native.observedAt)) return fail("PRIVACY_MAP_INCOMPLETE", "the native inspection has no observation time");
  if (approval.coverage !== APP_PILOT_HUMAN_PRIVACY_COVERAGE) return fail("PRIVACY_COVERAGE_UNKNOWN", "the human approval must declare the exact app-specific region coverage");
  if (!validOpaqueText(approval.approvalId, 128)) return fail("PRIVACY_MAP_APPROVAL_INVALID", "the human approval identity is missing or malformed");
  if (!validOpaqueText(approval.windowHandle, 64)) return fail("PRIVACY_MAP_APPROVAL_INVALID", "the human approval is not bound to a window");
  if (!validBounds(approval.bounds)) return fail("PRIVACY_MAP_GEOMETRY_INVALID", "the human approval geometry is invalid");
  if (!Array.isArray(approval.regions) || approval.regions.length < 1 || approval.regions.length > 256 || !approval.regions.every(validRect)) {
    return fail("PRIVACY_MAP_INCOMPLETE", "a fresh non-empty human app-specific mask is required");
  }
  if (!isSafeInt(approval.approvedAt) || !isSafeInt(approval.expiresAt) || approval.expiresAt <= approval.approvedAt) {
    return fail("PRIVACY_MAP_APPROVAL_INVALID", "the human approval lifetime is invalid");
  }
  if (approval.view !== undefined && !validView(approval.view)) {
    const approvalView = record(approval.view);
    const viewFieldFailure = approvalView ? fieldSet(approvalView, VIEW_FIELDS) : fail("PRIVACY_MAP_INCOMPLETE", "the approved view identity is malformed");
    if (viewFieldFailure) return viewFieldFailure;
    return fail("PRIVACY_MAP_INCOMPLETE", "the approved view identity is incomplete");
  }

  const bounds = Object.freeze({ x: native.bounds.x, y: native.bounds.y, width: native.bounds.width, height: native.bounds.height, dpiX: native.bounds.dpiX, dpiY: native.bounds.dpiY });
  if (JSON.stringify(approval.bounds) !== JSON.stringify(bounds)) return fail("PRIVACY_MAP_GEOMETRY_INVALID", "the human mask is bound to different window geometry or DPI");
  if (approval.windowHandle !== (outer.view ? (outer.view as PrivacyViewIdentity).windowHandle : approval.windowHandle)) {
    return fail("PRIVACY_MAP_VIEW_CHANGED", "the approved window does not match the observed view");
  }
  if (approval.view && outer.view && JSON.stringify(approval.view) !== JSON.stringify(outer.view)) {
    return fail("PRIVACY_MAP_VIEW_CHANGED", "the approved view identity does not match the observed view");
  }
  const view = (outer.view as PrivacyViewIdentity | undefined) ?? approval.view;
  const viewGeometry = approval.view ?? view;
  if (viewGeometry && approval.windowHandle !== viewGeometry.windowHandle) return fail("PRIVACY_MAP_VIEW_CHANGED", "the approved window does not match the approved view");

  for (const region of [...native.regions, ...approval.regions]) {
    if (!inside(region, bounds)) return fail("PRIVACY_MAP_REGION_OUTSIDE_FRAME", "a protected or human-approved mask region lies outside the capture frame");
  }

  const now = isSafeInt(outer.now) ? outer.now : Date.now();
  if (now - native.observedAt > APP_PILOT_PRIVACY_MAP_MAX_AGE_MS || native.observedAt - now > 1_000) {
    return fail("PRIVACY_MAP_STALE", "the native inspection facts are stale or from the future");
  }
  if (now - approval.approvedAt > APP_PILOT_PRIVACY_MAP_MAX_AGE_MS || approval.approvedAt - now > 1_000) {
    return fail("PRIVACY_MAP_STALE", "the human privacy approval is stale or from the future");
  }
  if (now >= approval.expiresAt) return fail("PRIVACY_MAP_APPROVAL_EXPIRED", "the human privacy approval has expired");
  if (approval.expiresAt - now > APP_PILOT_PRIVACY_MAP_MAX_LIFETIME_MS) return fail("PRIVACY_MAP_APPROVAL_INVALID", "the human privacy approval exceeds the bounded admission lifetime");
  if (approval.expiresAt < native.observedAt) return fail("PRIVACY_MAP_APPROVAL_EXPIRED", "the human approval predates the capture");

  const nativeRegions = canonicalRegions(native.regions);
  const humanRegions = canonicalRegions(approval.regions);
  const regions = canonicalRegions([...nativeRegions, ...humanRegions]);
  const maskTag = privacyMaskTag({ frameId: native.frameId.toLowerCase(), capturedAtUtcTicks: native.capturedAtUtcTicks, bounds, nativeRegions, humanRegions, approvalId: approval.approvalId, ...(view ? { view } : {}) });
  const map: ApprovedPrivacyMap = Object.freeze({
    version: APP_PILOT_PRIVACY_MAP_VERSION,
    approvalId: approval.approvalId,
    ...(view ? { view: Object.freeze({ ...view }) } : {}),
    frameId: native.frameId.toLowerCase(),
    capturedAtUtcTicks: native.capturedAtUtcTicks,
    bounds,
    nativeRegions,
    humanRegions,
    regions,
    maskTag,
    coverage: Object.freeze({ native: APP_PILOT_NATIVE_PRIVACY_COVERAGE, uncertainty: APP_PILOT_NATIVE_PRIVACY_UNCERTAINTY, human: APP_PILOT_HUMAN_PRIVACY_COVERAGE }),
    issuedAt: now,
    expiresAt: approval.expiresAt,
  });
  return Object.freeze({ ok: true as const, map });
}

/**
 * Recheck the exact geometry, native protected regions and mask before storage or provider
 * use. `current` carries only live host facts; an observation, label or text value is
 * refused as authority. A map that no longer matches its own mask tag is drifted, even if
 * the caller supplies no fresh facts.
 */
export function recheckPrivacyMap(map: ApprovedPrivacyMap | undefined, current: {
  view?: PrivacyViewIdentity;
  native?: NativePrivacyMap;
  approval?: HumanPrivacyApproval;
  now?: number;
} = {}): PrivacyMapResult {
  if (!map || typeof map !== "object" || Array.isArray(map)) return fail("PRIVACY_MAP_MISSING", "no approved privacy map is bound to this capture");
  if (map.version !== APP_PILOT_PRIVACY_MAP_VERSION) return fail("PRIVACY_MAP_INCOMPLETE", "unsupported approved privacy-map version");
  if (!validBounds(map.bounds)) return fail("PRIVACY_MAP_GEOMETRY_INVALID", "the bound capture geometry is invalid");
  if (!Array.isArray(map.nativeRegions) || !Array.isArray(map.humanRegions) || !Array.isArray(map.regions)) return fail("PRIVACY_MAP_INCOMPLETE", "the bound mask lists are missing");
  if (!validOpaqueText(map.approvalId, 128) || typeof map.maskTag !== "string" || !/^pm_[a-f0-9]{16}$/.test(map.maskTag)) return fail("PRIVACY_MAP_APPROVAL_INVALID", "the bound approval or mask tag is malformed");
  if (map.humanRegions.length < 1) return fail("PRIVACY_MAP_INCOMPLETE", "a fresh non-empty human mask is still required");
  const recomputed = privacyMaskTag({ frameId: map.frameId, capturedAtUtcTicks: map.capturedAtUtcTicks, bounds: map.bounds, nativeRegions: map.nativeRegions, humanRegions: map.humanRegions, approvalId: map.approvalId, ...(map.view ? { view: map.view } : {}) });
  if (recomputed !== map.maskTag) return fail("PRIVACY_MAP_MASK_DRIFT", "the stored mask no longer matches its bound tag");
  if (![...map.nativeRegions, ...map.humanRegions].every(validRect)) return fail("PRIVACY_MAP_GEOMETRY_INVALID", "a stored mask region is malformed");
  if (![...map.nativeRegions, ...map.humanRegions].every((region) => inside(region, map.bounds))) return fail("PRIVACY_MAP_REGION_OUTSIDE_FRAME", "a stored mask region no longer lies inside the capture frame");

  const outer = record(current);
  if (!outer) return fail("PRIVACY_MAP_INCOMPLETE", "the live privacy recheck context is malformed");
  const unknownOuter = Object.keys(outer).filter((key) => !["view", "native", "approval", "now"].includes(key));
  if (unknownOuter.length) {
    const authority = AUTHORITY_FIELDS.has(unknownOuter[0].toLowerCase());
    return fail(authority ? "OBSERVATION_NOT_AUTHORITY" : "PRIVACY_MAP_FIELD_UNKNOWN", `unknown privacy recheck field '${unknownOuter[0]}'`);
  }
  const now = isSafeInt(outer.now) ? outer.now : Date.now();
  if (now >= map.expiresAt) return fail("PRIVACY_MAP_APPROVAL_EXPIRED", "the approved privacy map has expired");
  if (now - map.issuedAt > APP_PILOT_PRIVACY_MAP_MAX_LIFETIME_MS || map.issuedAt - now > 1_000) return fail("PRIVACY_MAP_STALE", "the approved privacy map is outside its freshness window");

  if (outer.view !== undefined) {
    const viewRow = record(outer.view);
    if (!viewRow) return fail("PRIVACY_MAP_INCOMPLETE", "the live view identity is malformed");
    const viewFields = fieldSet(viewRow, VIEW_FIELDS);
    if (viewFields) return viewFields;
    if (!validView(viewRow)) return fail("PRIVACY_MAP_INCOMPLETE", "the live view identity is incomplete");
    if (!map.view || JSON.stringify(viewRow) !== JSON.stringify(map.view)) return fail("PRIVACY_MAP_VIEW_CHANGED", "the observed view changed after the privacy map was approved");
  }
  if (outer.approval !== undefined) {
    const approvalRow = record(outer.approval);
    if (!approvalRow) return fail("PRIVACY_MAP_APPROVAL_INVALID", "the live approval is malformed");
    const approvalFields = fieldSet(approvalRow, APPROVAL_FIELDS);
    if (approvalFields) return approvalFields;
    if (approvalRow.approvalId !== map.approvalId || approvalRow.coverage !== APP_PILOT_HUMAN_PRIVACY_COVERAGE
      || !validBounds(approvalRow.bounds) || JSON.stringify(approvalRow.bounds) !== JSON.stringify(map.bounds)
      || !Array.isArray(approvalRow.regions) || JSON.stringify(canonicalRegions(approvalRow.regions as PrivacyRect[])) !== JSON.stringify(map.humanRegions)) {
      return fail("PRIVACY_MAP_APPROVAL_INVALID", "the live human approval no longer matches the bound mask");
    }
    if (!isSafeInt(approvalRow.expiresAt) || now >= approvalRow.expiresAt) return fail("PRIVACY_MAP_APPROVAL_EXPIRED", "the live human approval has expired");
  }
  if (outer.native !== undefined) {
    const nativeRow = record(outer.native);
    if (!nativeRow) return fail("PRIVACY_MAP_INCOMPLETE", "the live native inspection is malformed");
    const nativeFields = fieldSet(nativeRow, NATIVE_FIELDS);
    if (nativeFields) return nativeFields;
    if (nativeRow.version !== APP_PILOT_PRIVACY_MAP_VERSION || typeof nativeRow.frameId !== "string"
      || nativeRow.frameId.toLowerCase() !== map.frameId || nativeRow.capturedAtUtcTicks !== map.capturedAtUtcTicks
      || !validBounds(nativeRow.bounds) || JSON.stringify(nativeRow.bounds) !== JSON.stringify(map.bounds)
      || nativeRow.coverage !== APP_PILOT_NATIVE_PRIVACY_COVERAGE || nativeRow.uncertainty !== APP_PILOT_NATIVE_PRIVACY_UNCERTAINTY
      || !Array.isArray(nativeRow.regions) || JSON.stringify(canonicalRegions(nativeRow.regions as PrivacyRect[])) !== JSON.stringify(map.nativeRegions)) {
      return fail("PRIVACY_MAP_MASK_DRIFT", "the live native protected regions or capture geometry changed");
    }
    if (!isSafeInt(nativeRow.observedAt) || now - nativeRow.observedAt > APP_PILOT_PRIVACY_MAP_MAX_AGE_MS || nativeRow.observedAt - now > 1_000) {
      return fail("PRIVACY_MAP_STALE", "the live native inspection facts are stale or from the future");
    }
  }
  return Object.freeze({ ok: true as const, map });
}

/** Non-throwing boolean view for transport/evidence call sites: absence never authorizes. */
export function privacyMapAllows(map: ApprovedPrivacyMap | undefined, current: Parameters<typeof recheckPrivacyMap>[1] = {}): boolean {
  try { return recheckPrivacyMap(map, current).ok; } catch { return false; }
}
