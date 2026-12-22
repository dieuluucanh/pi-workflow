/** Pure observation contracts and geometry helpers. This module never contacts the OS. */
export const OBSERVATION_LIMITS = Object.freeze({
  maxSnapshotNodes: 256,
  maxSnapshotDepth: 12,
  maxTextChars: 512,
  maxImageBytes: 8 * 1024 * 1024,
  maxImagePixels: 16_000_000,
  maxMonitors: 32,
});

export interface Rect { x: number; y: number; width: number; height: number }
export interface MonitorGeometry { id: string; bounds: Rect; scaleX: number; scaleY: number; dpiX: number; dpiY: number }

const finite = (n: number) => Number.isFinite(n);
export function validateRect(r: Rect): Rect {
  if (![r.x, r.y, r.width, r.height].every(finite) || r.width <= 0 || r.height <= 0 || Math.abs(r.x) > 1_000_000 || Math.abs(r.y) > 1_000_000 || r.width > 100_000 || r.height > 100_000) throw new Error("invalid physical rectangle");
  return { ...r };
}
export function validateMonitor(m: MonitorGeometry): MonitorGeometry {
  validateRect(m.bounds);
  if (!m.id || m.id.length > 128 || ![m.scaleX, m.scaleY, m.dpiX, m.dpiY].every(finite) || m.scaleX <= 0 || m.scaleY <= 0 || m.dpiX < 48 || m.dpiX > 960 || m.dpiY < 48 || m.dpiY > 960) throw new Error("invalid monitor geometry");
  return { ...m, bounds: { ...m.bounds } };
}
export function intersect(a: Rect, b: Rect): Rect | undefined {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y), right = Math.min(a.x + a.width, b.x + b.width), bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : undefined;
}
/** Coordinates are already physical desktop pixels. Negative monitor origins are preserved. */
export function mapToMonitorPhysical(point: { x: number; y: number }, monitor: MonitorGeometry): { x: number; y: number } {
  validateMonitor(monitor);
  if (!finite(point.x) || !finite(point.y)) throw new Error("invalid point");
  return { x: monitor.bounds.x + point.x * monitor.scaleX, y: monitor.bounds.y + point.y * monitor.scaleY };
}
export function boundSnapshot<T extends { depth: number; text?: string; password?: boolean }>(nodes: readonly T[]): T[] {
  const result: T[] = [];
  for (const node of nodes) {
    if (result.length >= OBSERVATION_LIMITS.maxSnapshotNodes) break;
    if (!Number.isInteger(node.depth) || node.depth < 0 || node.depth > OBSERVATION_LIMITS.maxSnapshotDepth) continue;
    result.push({ ...node, ...(node.text === undefined ? {} : { text: node.password ? "[REDACTED]" : node.text.slice(0, OBSERVATION_LIMITS.maxTextChars) }) });
  }
  return result;
}
/**
 * One model-visible semantic UIA node. `id` is an opaque, view-generation-scoped
 * handle and the only way the model may refer to the node later; the host keeps
 * the mapping. Bounded labels/roles/states/capabilities are exposed as untrusted
 * presentation data under the semantic disclosure policy below; password and
 * secret values are always redacted and never rendered.
 */
export type ObservationNodeEntry = Readonly<{
  id: string;
  depth: number;
  controlType: string;
  bounds: Rect | null;
  password: boolean;
  offscreen: boolean;
  role?: string;
  label?: string;
  states?: readonly string[];
  patterns?: readonly string[];
  editable?: boolean;
  readOnly?: boolean;
  valueRedacted?: boolean;
}>;

/** Semantic observation disclosure policy (replaces the earlier non-text-only contract). */
export const SEMANTIC_OBSERVATION_DISCLOSURE = Object.freeze({
  version: 2,
  exposes: Object.freeze(["role", "controlType", "boundedLabel", "bounds", "states", "patterns", "editable", "readOnly", "modal", "sceneRevision", "truncation"]),
  redacts: Object.freeze(["password-values", "secret-values", "raw-process-handles", "raw-window-handles"]),
  untrusted: true,
} as const);

export const OBSERVATION_PAGE_LIMITS = Object.freeze({ defaultLimit: 40, maxLimit: 120, minBudget: 256 });

export interface ObservationPageOptions {
  /** Case-insensitive substring matched against bounded role/control type/label presentation data only; never a value. */
  query?: string;
  /** Offset into the filtered list. Invalid or stale offsets are clamped, never guessed. */
  cursor?: number;
  limit?: number;
  /** Maximum characters the rendered node lines may occupy. */
  budget: number;
}

export interface ObservationPage {
  lines: readonly string[];
  /** Index of the first returned node in the filtered list. */
  offset: number;
  returned: number;
  /** Nodes in this view. */
  total: number;
  /** Nodes matching the query. */
  matched: number;
  /** Offset of the next page, or null when this page reaches the end of the filtered list. */
  nextCursor: number | null;
  /** True when the query was applied to every node in the view. */
  queryComplete: boolean;
  /** True when every matching node was returned within the text budget and limit. */
  modelTextComplete: boolean;
}

const clampInt = (value: unknown, min: number, max: number, fallback: number): number =>
  typeof value === "number" && Number.isSafeInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;

export function matchesObservationQuery(entry: ObservationNodeEntry, query: string | undefined): boolean {
  const needle = query?.trim().toLowerCase();
  if (!needle) return true;
  return entry.controlType.toLowerCase().includes(needle) || (entry.role?.toLowerCase().includes(needle) ?? false) || (entry.label?.toLowerCase().includes(needle) ?? false);
}

/**
 * Deterministic, bounded page over one already-authorized observation view. It never
 * generates a partial node id: a line is either emitted whole or left for the next page.
 * Filtering and paging are pure; completeness flags describe this projection only, not
 * native traversal or privacy coverage.
 */
export function renderObservationPage(entries: readonly ObservationNodeEntry[], options: ObservationPageOptions): ObservationPage {
  const matchedEntries = entries.filter((entry) => matchesObservationQuery(entry, options.query));
  const limit = clampInt(options.limit, 1, OBSERVATION_PAGE_LIMITS.maxLimit, OBSERVATION_PAGE_LIMITS.defaultLimit);
  const offset = clampInt(options.cursor, 0, matchedEntries.length, 0);
  const budget = Math.max(OBSERVATION_PAGE_LIMITS.minBudget, Math.floor(options.budget));
  const lines: string[] = [];
  let index = offset;
  let used = 0;
  while (index < matchedEntries.length && lines.length < limit) {
    const node = matchedEntries[index];
    const safeLabel = node.label === undefined ? "" : ` "${node.label.slice(0, OBSERVATION_LIMITS.maxTextChars).replaceAll('"', "'")}"`;
    const stateText = node.states && node.states.length > 0 ? ` [${node.states.join(",")}]` : "";
    const capabilityText = node.patterns && node.patterns.length > 0 ? ` patterns=${node.patterns.join(",")}` : "";
    const editableText = node.editable === true ? " editable" : node.readOnly === true ? " readonly" : "";
    const line = `${node.id} ${node.role ? `${node.role}:` : ""}${node.controlType}@d${node.depth}${safeLabel}${node.bounds ? ` ${node.bounds.x},${node.bounds.y} ${node.bounds.width}x${node.bounds.height}` : ""}${stateText}${capabilityText}${editableText}${node.offscreen ? " offscreen" : ""}${node.password ? " password" : ""}${node.valueRedacted ? " value=redacted" : ""}`;
    // Always allow one line so a tiny budget cannot produce an empty, non-advancing page.
    if (lines.length > 0 && used + line.length + 2 > budget) break;
    lines.push(line);
    used += line.length + 2;
    index += 1;
  }
  const nextCursor = index < matchedEntries.length ? index : null;
  return Object.freeze({
    lines: Object.freeze(lines),
    offset,
    returned: lines.length,
    total: entries.length,
    matched: matchedEntries.length,
    nextCursor,
    queryComplete: true,
    modelTextComplete: nextCursor === null,
  });
}

/* ------------------------------------------------------------------ */
/* Explicit projection coverage                                        */
/* ------------------------------------------------------------------ */

export const OBSERVATION_COVERAGE_VERSION = 2 as const;
/** Fields the bounded semantic projection never carries, by design (password/secret values and raw handles are always redacted). */
export const OBSERVATION_OMITTED_FIELDS = Object.freeze(["raw-value-text", "raw-process-handles", "raw-window-handles", "password-values"] as const);
export type ObservationCoverage = Readonly<{
  version: typeof OBSERVATION_COVERAGE_VERSION;
  schemaVersion: AppPilotUiObservation["version"];
  nativeTree: "complete" | "truncated" | "blocked";
  modelText: "complete" | "paged";
  query: "complete" | "partial";
  returned: number;
  matched: number;
  total: number;
  /** Never projected: raw value text, raw process/window handles and password values. */
  omittedFields: readonly string[];
  /** Cut short by the native traversal budget. */
  truncatedFields: readonly string[];
  /** Could not be read at all because native traversal was blocked. */
  unavailableFields: readonly string[];
  privacyCoverage: "bounded-semantic-uia-redacted";
}>;

/**
 * Describe one observation projection honestly. Omission by design, truncation
 * by a native limit and unavailability because of a blocked tree are reported
 * in separate fields; a paged model text is not truncation because every page is
 * reachable through the same view.
 */
export function reportObservationCoverage(
  observation: Readonly<{ truncated: boolean; blockedReason: string | null }>,
  page: Pick<ObservationPage, "queryComplete" | "modelTextComplete" | "returned" | "matched" | "total">,
): ObservationCoverage {
  const nativeTree = observation.blockedReason !== null ? "blocked" as const : observation.truncated ? "truncated" as const : "complete" as const;
  return Object.freeze({
    version: OBSERVATION_COVERAGE_VERSION,
    schemaVersion: 1 as const,
    nativeTree,
    modelText: page.modelTextComplete ? "complete" as const : "paged" as const,
    query: page.queryComplete ? "complete" as const : "partial" as const,
    returned: page.returned,
    matched: page.matched,
    total: page.total,
    omittedFields: OBSERVATION_OMITTED_FIELDS,
    truncatedFields: Object.freeze(nativeTree === "truncated" ? ["native-tree-tail"] : []),
    unavailableFields: Object.freeze(nativeTree === "blocked" ? ["native-tree"] : []),
    privacyCoverage: "bounded-semantic-uia-redacted" as const,
  });
}

export function validateImageBounds(width: number, height: number, byteLength: number): void {
  if (![width, height, byteLength].every(Number.isSafeInteger) || width <= 0 || height <= 0 || width * height > OBSERVATION_LIMITS.maxImagePixels || byteLength <= 0 || byteLength > OBSERVATION_LIMITS.maxImageBytes) throw new Error("image exceeds safe bounds");
}

export type FreshObservationMatch =
  | Readonly<{ status: "matched" }>
  | Readonly<{ status: "gone"; code: "NODE_GONE" }>
  | Readonly<{ status: "changed"; code: "NODE_CHANGED" }>
  | Readonly<{ status: "ambiguous"; code: "NODE_AMBIGUOUS"; count: number }>;

/**
 * Re-resolve one previously seen node against a fresh observation of the same approved
 * window. Matching is exact on every model-visible structural field; the function never
 * retargets to a nearby control. Zero exact matches is `changed` when a same-role,
 * same-depth node moved and `gone` otherwise; more than one exact match is ambiguous.
 */
export function matchFreshObservationNode(
  fresh: readonly AppPilotUiNode[],
  target: Readonly<Pick<AppPilotUiNode, "controlType" | "depth" | "bounds" | "password" | "offscreen">>,
): FreshObservationMatch {
  const same = (node: AppPilotUiNode): boolean =>
    node.controlType === target.controlType && node.depth === target.depth && node.password === target.password && node.offscreen === target.offscreen &&
    ((node.bounds === null && target.bounds === null) ||
      (node.bounds !== null && target.bounds !== null && node.bounds.x === target.bounds.x && node.bounds.y === target.bounds.y && node.bounds.width === target.bounds.width && node.bounds.height === target.bounds.height));
  const exact = fresh.filter(same);
  if (exact.length === 1) return Object.freeze({ status: "matched" as const });
  if (exact.length > 1) return Object.freeze({ status: "ambiguous" as const, code: "NODE_AMBIGUOUS" as const, count: exact.length });
  const moved = fresh.some((node) => node.controlType === target.controlType && node.depth === target.depth);
  return moved ? Object.freeze({ status: "changed" as const, code: "NODE_CHANGED" as const }) : Object.freeze({ status: "gone" as const, code: "NODE_GONE" as const });
}

/* ------------------------------------------------------------------ */
/* Target/frame/expiry-bound node verification                          */
/* ------------------------------------------------------------------ */

/**
 * One verified node handle. The handle is opaque to the model; the host keeps the
 * ancestry, the exact target identity and the observation time so a later fresh
 * view can be checked against the same control.
 */
export const OBSERVATION_BINDING_VERSION = 1;
export type ObservationAncestryEntry = Readonly<{ depth: number; controlType: string }>;
export type ObservationAncestry = readonly ObservationAncestryEntry[];

/**
 * Infer the pre-order ancestor chain of every node from the flat, depth-tagged
 * native traversal. A depth gap leaves that entry's ancestry undefined rather than
 * inventing a parent; an undefined ancestry is never used to accept a match.
 */
export function inferObservationAncestry(
  nodes: readonly Readonly<{ depth: number; controlType: string }>[],
): readonly (ObservationAncestry | undefined)[] {
  const stack: ObservationAncestryEntry[] = [];
  return nodes.map((node) => {
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= node.depth) stack.pop();
    const contiguous = node.depth === 0 ? stack.length === 0 : stack.length > 0 && stack[stack.length - 1]!.depth === node.depth - 1;
    const ancestry = contiguous ? Object.freeze(stack.map((entry) => Object.freeze({ depth: entry.depth, controlType: entry.controlType }))) : undefined;
    stack.push(Object.freeze({ depth: node.depth, controlType: node.controlType }));
    return ancestry;
  });
}

export type ObservationBindingTarget = Readonly<{
  controlType: string;
  depth: number;
  bounds: Rect | null;
  password: boolean;
  offscreen: boolean;
  ancestry: ObservationAncestry | undefined;
}>;

export type ObservationBindingCheck =
  | Readonly<{ status: "matched" }>
  | Readonly<{ status: "expired"; code: "BINDING_EXPIRED" }>
  | Readonly<{ status: "target-changed"; code: "TARGET_CHANGED" }>
  | Readonly<{ status: "geometry-changed"; code: "WINDOW_GEOMETRY_CHANGED" }>
  | Readonly<{ status: "mode-changed"; code: "WINDOW_MODE_CHANGED" }>
  | Readonly<{ status: "occluded"; code: "WINDOW_OCCLUDED" }>
  | Readonly<{ status: "incomplete"; code: "OBSERVATION_INCOMPLETE" }>
  | Readonly<{ status: "gone"; code: "NODE_GONE" }>
  | Readonly<{ status: "changed"; code: "NODE_CHANGED" }>
  | Readonly<{ status: "ambiguous"; code: "NODE_AMBIGUOUS"; count: number }>;

export type ObservationBindingInput = Readonly<{
  /** Fresh bounded observation of the same approved window, taken immediately before dispatch. */
  fresh: AppPilotUiObservation;
  target: ObservationBindingTarget;
  /** Identity that grounded the original view. */
  expectedIdentity: Readonly<{ appId: string; processStartTime: string }>;
  /** Identity of the fresh observation; must be the same live process lifetime. */
  freshIdentity: Readonly<{ appId: string; processStartTime: string }>;
  expectedWindow: Readonly<{ bounds: Rect; dpiX: number; dpiY: number }>;
  observedAt: number;
  now: number;
  maxAgeMs: number;
}>;

const sameRect = (a: Rect, b: Rect): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
const sameAncestry = (a: ObservationAncestry, b: ObservationAncestry): boolean =>
  a.length === b.length && a.every((entry, index) => entry.depth === b[index]!.depth && entry.controlType === b[index]!.controlType);

/**
 * Verify one previously seen node immediately before dispatch. The check is
 * fail-closed: expired, retargeted, moved, resized, minimized, cloaked, occluded or
 * incomplete observations never yield `matched`, and a duplicate is resolved only by
 * an ancestry chain that is present and equal on both sides.
 */
export function checkObservationBinding(input: ObservationBindingInput): ObservationBindingCheck {
  const { fresh, target } = input;
  const age = input.now - input.observedAt;
  if (!Number.isSafeInteger(age) || age < 0 || age > input.maxAgeMs) return Object.freeze({ status: "expired" as const, code: "BINDING_EXPIRED" as const });
  if (input.expectedIdentity.appId !== input.freshIdentity.appId || input.expectedIdentity.processStartTime !== input.freshIdentity.processStartTime) {
    return Object.freeze({ status: "target-changed" as const, code: "TARGET_CHANGED" as const });
  }
  if (fresh.window.minimized || fresh.window.cloaked) return Object.freeze({ status: "mode-changed" as const, code: "WINDOW_MODE_CHANGED" as const });
  if (!fresh.window.visible || !fresh.window.foreground) return Object.freeze({ status: "occluded" as const, code: "WINDOW_OCCLUDED" as const });
  if (!sameRect(fresh.window.bounds, input.expectedWindow.bounds) || fresh.window.dpiX !== input.expectedWindow.dpiX || fresh.window.dpiY !== input.expectedWindow.dpiY) {
    return Object.freeze({ status: "geometry-changed" as const, code: "WINDOW_GEOMETRY_CHANGED" as const });
  }
  if (fresh.truncated || fresh.blockedReason !== null) return Object.freeze({ status: "incomplete" as const, code: "OBSERVATION_INCOMPLETE" as const });

  const ancestries = inferObservationAncestry(fresh.nodes);
  const exact = fresh.nodes
    .map((node, index) => ({ node, ancestry: ancestries[index] }))
    .filter(({ node }) =>
      node.controlType === target.controlType && node.depth === target.depth && node.password === target.password && node.offscreen === target.offscreen &&
      ((node.bounds === null && target.bounds === null) ||
        (node.bounds !== null && target.bounds !== null && sameRect(node.bounds, target.bounds))));
  if (exact.length === 1) {
    const candidate = exact[0]!;
    if (target.ancestry && candidate.ancestry && !sameAncestry(target.ancestry, candidate.ancestry)) {
      return Object.freeze({ status: "changed" as const, code: "NODE_CHANGED" as const });
    }
    return Object.freeze({ status: "matched" as const });
  }
  if (exact.length > 1) {
    if (target.ancestry) {
      const byAncestry = exact.filter(({ ancestry }) => ancestry && sameAncestry(target.ancestry!, ancestry));
      if (byAncestry.length === 1) return Object.freeze({ status: "matched" as const });
    }
    return Object.freeze({ status: "ambiguous" as const, code: "NODE_AMBIGUOUS" as const, count: exact.length });
  }
  const moved = fresh.nodes.some((node) => node.controlType === target.controlType && node.depth === target.depth);
  return moved ? Object.freeze({ status: "changed" as const, code: "NODE_CHANGED" as const }) : Object.freeze({ status: "gone" as const, code: "NODE_GONE" as const });
}

/** The row-6 grant provider is absent. A transport handshake is not observation authority. */
export function authorizeObservation(_task: unknown, _target: unknown): { allowed: false; code: "NO_LIVE_OBSERVATION_GRANT" } {
  return { allowed: false, code: "NO_LIVE_OBSERVATION_GRANT" };
}

/**
 * Non-text, bounded projection of one authenticated native discovery snapshot.
 * Names, titles, values, paths, device ids and any extra field are never copied;
 * the projection is rebuilt field-by-field so an unexpected native field cannot
 * leak through a spread. It is untrusted presentation data, not authority.
 */
export type AppPilotUiNode = Readonly<{ depth: number; controlType: string; bounds: Rect | null; password: boolean; offscreen: boolean }>;
export type AppPilotUiObservation = Readonly<{
  version: 1;
  window: Readonly<{ bounds: Rect; dpiX: number; dpiY: number; visible: boolean; minimized: boolean; foreground: boolean; cloaked: boolean }>;
  nodes: readonly AppPilotUiNode[];
  coordinateSpace: "physical-desktop";
  truncated: boolean;
  blockedReason: string | null;
  coverage: "non-text-uia";
}>;

const UI_CONTROL_TYPE = /^[A-Za-z][A-Za-z0-9.]{0,127}$/u;
const BLOCKED_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;

function plain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function uiRect(value: unknown): Rect | null {
  if (!plain(value)) return null;
  const { x, y, width, height } = value as Record<string, unknown>;
  if (![x, y, width, height].every((v) => typeof v === "number" && Number.isSafeInteger(v))) return null;
  if (Math.abs(x as number) > 1_000_000 || Math.abs(y as number) > 1_000_000 || (width as number) <= 0 || (height as number) <= 0 || (width as number) > 100_000 || (height as number) > 100_000) return null;
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}
/** True only for a rectangle fully inside the observed window bounds. */
function inScope(bounds: Rect | null, window: Rect): boolean {
  if (!bounds) return true;
  return bounds.x >= window.x && bounds.y >= window.y && bounds.x + bounds.width <= window.x + window.width && bounds.y + bounds.height <= window.y + window.height;
}

export function projectUiObservation(discovery: unknown): AppPilotUiObservation | undefined {
  if (!plain(discovery) || !plain(discovery.observation)) return undefined;
  const snapshot = discovery.observation;
  if (!plain(snapshot.window)) return undefined;
  const window = snapshot.window;
  const bounds = uiRect(window.bounds);
  const monitor = plain(window.monitor) ? window.monitor : undefined;
  const dpiX = monitor && typeof monitor.dpiX === "number" ? monitor.dpiX : undefined;
  const dpiY = monitor && typeof monitor.dpiY === "number" ? monitor.dpiY : undefined;
  if (!bounds || !dpiX || !dpiY || !Number.isSafeInteger(dpiX) || !Number.isSafeInteger(dpiY) || dpiX < 48 || dpiX > 960 || dpiY < 48 || dpiY > 960) return undefined;
  if (![window.visible, window.minimized, window.foreground, window.cloaked].every((v) => typeof v === "boolean")) return undefined;
  if (!Array.isArray(snapshot.nodes) || snapshot.nodes.length > OBSERVATION_LIMITS.maxSnapshotNodes) return undefined;
  const nodes: AppPilotUiNode[] = [];
  for (const node of snapshot.nodes) {
    if (!plain(node)) continue;
    const depth = node.depth;
    const controlType = node.controlType;
    if (!Number.isInteger(depth) || (depth as number) < 0 || (depth as number) > OBSERVATION_LIMITS.maxSnapshotDepth) continue;
    if (typeof controlType !== "string" || !UI_CONTROL_TYPE.test(controlType)) continue;
    const nodeBounds = node.bounds === undefined ? null : uiRect(node.bounds);
    if (node.bounds !== undefined && !nodeBounds) continue;
    if (!inScope(nodeBounds, bounds)) continue;
    if (typeof node.isPassword !== "boolean" || typeof node.isOffscreen !== "boolean") continue;
    nodes.push(Object.freeze({ depth: depth as number, controlType: controlType.slice(0, 128), bounds: nodeBounds ? Object.freeze(nodeBounds) : null, password: node.isPassword, offscreen: node.isOffscreen }));
    if (nodes.length >= OBSERVATION_LIMITS.maxSnapshotNodes) break;
  }
  const truncated = snapshot.truncated === true;
  const blockedReason = typeof snapshot.blockedReason === "string" && BLOCKED_CODE.test(snapshot.blockedReason) ? snapshot.blockedReason : null;
  return Object.freeze({
    version: 1 as const,
    window: Object.freeze({ bounds: Object.freeze(bounds), dpiX, dpiY, visible: window.visible as boolean, minimized: window.minimized as boolean, foreground: window.foreground as boolean, cloaked: window.cloaked as boolean }),
    nodes: Object.freeze(nodes),
    coordinateSpace: "physical-desktop" as const,
    truncated,
    blockedReason,
    coverage: "non-text-uia" as const,
  });
}
