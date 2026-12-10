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
export function validateImageBounds(width: number, height: number, byteLength: number): void {
  if (![width, height, byteLength].every(Number.isSafeInteger) || width <= 0 || height <= 0 || width * height > OBSERVATION_LIMITS.maxImagePixels || byteLength <= 0 || byteLength > OBSERVATION_LIMITS.maxImageBytes) throw new Error("image exceeds safe bounds");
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
