/** Pure fail-closed input policy shared by deterministic tests; it has no OS or grant provider. */
import type { Rect } from "./observation.ts";

export type HumanInputAction = "focus" | "move" | "click" | "doubleClick" | "rightClick" | "drag" | "scroll" | "type" | "chord" | "setText" | "wait" | "close" | "detach";
export type SemanticPlanAction = "invoke" | "toggle" | "select" | "expand" | "collapse" | "setValue";
/** Native human-path actions only. setText is a local semantic action and is deliberately excluded. */
export const HUMAN_INPUT_ACTIONS: readonly HumanInputAction[] = Object.freeze(["focus", "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord", "wait", "close", "detach"]);
export interface InputProbe {
  authorized: boolean;
  security: "safe" | "locked" | "disconnected" | "secure-desktop" | "elevated" | "unknown";
  targetId: string; observedTargetId: string; frameId: string; observedFrameId: string;
  capturedAt: number; now: number; bounds: Rect; observedBounds: Rect; dpiX: number; dpiY: number; observedDpiX: number; observedDpiY: number;
  foreground: boolean; modal: "none" | "approved-target" | "unapproved" | "unknown";
  visible: boolean; minimized: boolean;
}
export interface InputIntent { action: HumanInputAction | SemanticPlanAction; point?: { x: number; y: number }; end?: { x: number; y: number }; text?: string; chord?: string[]; amount?: number; waitMs?: number; nodeId?: string; value?: string; option?: string }
export type InputDecision = { allowed: boolean; code: string };
const pointInside = (p: { x: number; y: number }, r: Rect) => Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= r.x && p.y >= r.y && p.x < r.x + r.width && p.y < r.y + r.height;
const chords = new Set(["CTRL+A", "CTRL+C", "CTRL+N", "CTRL+V", "CTRL+X", "CTRL+Z", "CTRL+Y", "SHIFT+TAB"]);
const singleKeys = new Set(["ENTER", "TAB", "ESC", "BACKSPACE", "DELETE", "HOME", "END", "LEFT", "RIGHT", "UP", "DOWN", "A", "C", "V", "X", "Z", "Y", "F2"]);
export function decideInput(probe: InputProbe, intent: InputIntent): InputDecision {
  // Fail closed for anything outside the native human-action vocabulary, including setText:
  // literal text is handled only by the target-addressed local semantic path, never this policy.
  if (!(HUMAN_INPUT_ACTIONS as readonly string[]).includes(intent.action)) return { allowed: false, code: "INPUT_ACTION_UNSUPPORTED" };
  if (!probe.authorized) return { allowed: false, code: "NO_LIVE_INPUT_GRANT" };
  if (probe.security !== "safe") return { allowed: false, code: probe.security === "locked" ? "SESSION_LOCKED" : probe.security === "disconnected" ? "SESSION_DISCONNECTED" : probe.security === "secure-desktop" ? "SECURE_DESKTOP" : probe.security === "elevated" ? "ELEVATED_PROCESS_BLOCKED" : "SECURITY_CONTEXT_UNVERIFIABLE" };
  if (!probe.visible || probe.minimized) return { allowed: false, code: "TARGET_NOT_INTERACTIVE" };
  if (probe.targetId !== probe.observedTargetId) return { allowed: false, code: "STALE_OR_REUSED_WINDOW_HANDLE" };
  if (!probe.frameId || probe.frameId !== probe.observedFrameId || probe.now - probe.capturedAt < 0 || probe.now - probe.capturedAt > 5000) return { allowed: false, code: "STALE_INPUT_FRAME" };
  if (JSON.stringify(probe.bounds) !== JSON.stringify(probe.observedBounds) || probe.dpiX !== probe.observedDpiX || probe.dpiY !== probe.observedDpiY) return { allowed: false, code: "INPUT_GEOMETRY_CHANGED" };
  if (probe.modal === "unapproved" || probe.modal === "unknown") return { allowed: false, code: "UNAPPROVED_OR_UNKNOWN_MODAL" };
  if (intent.action !== "focus" && intent.action !== "detach" && !probe.foreground) return { allowed: false, code: "FOREGROUND_DRIFT" };
  if (["move", "click", "doubleClick", "rightClick", "drag", "scroll"].includes(intent.action) && (!intent.point || !pointInside(intent.point, probe.bounds))) return { allowed: false, code: "INPUT_POINT_OUT_OF_BOUNDS" };
  if (intent.action === "drag" && (!intent.end || !pointInside(intent.end, probe.bounds))) return { allowed: false, code: "INPUT_POINT_OUT_OF_BOUNDS" };
  if (intent.action === "scroll" && (!Number.isInteger(intent.amount) || !intent.amount || Math.abs(intent.amount!) > 1200)) return { allowed: false, code: "SCROLL_LIMIT" };
  if (intent.action === "type" && (!intent.text || intent.text.length > 512 || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(intent.text))) return { allowed: false, code: "TEXT_LIMIT_OR_CONTROL_CHARACTER" };
  if (intent.action === "chord" && (!intent.chord || !(intent.chord.length === 1 ? singleKeys.has(intent.chord[0].toUpperCase()) : chords.has(intent.chord.map(x => x.toUpperCase()).join("+"))))) return { allowed: false, code: "CHORD_NOT_APPROVED" };
  if (intent.action === "wait" && (!Number.isInteger(intent.waitMs) || intent.waitMs! < 0 || intent.waitMs! > 5000)) return { allowed: false, code: "WAIT_LIMIT" };
  return { allowed: true, code: "INPUT_APPROVED" };
}
export type DeliveryCertainty = "not-delivered" | "delivered" | "uncertain";
export function classifySendInput(expected: number, accepted: number): DeliveryCertainty {
  if (!Number.isInteger(expected) || !Number.isInteger(accepted) || expected < 1 || accepted < 0 || accepted > expected) return "uncertain";
  if (accepted === expected) return "delivered";
  // SendInput's zero return can still mean UIPI blocking, so it is not safe to replay.
  return "uncertain";
}
