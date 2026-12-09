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
