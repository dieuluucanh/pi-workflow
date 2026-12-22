/**
 * Centralized existing-local operation/semantics mapping.
 *
 * Registered tool route gates and LocalUiaBackend both resolve their route
 * Need through this one closed table so a qualified local support entry matches
 * the same exact support key on the tool gate and the backend dispatch.
 *
 * - tool observe / backend inspect -> { operation: "inspect", semantics: "inspect" }
 * - literal setText / act-set-empty-text -> { operation: "act-set-empty-text", semantics: "set-empty-text" }
 * - physical type/chord keep the concrete operation name with semantics "keystrokes"
 * - pointer and lifecycle operations are listed explicitly
 * - LocalUiaBackend keeps inspect, reserve, act-set-empty-text, compare, verify;
 *   release()/cancel() perform no route check and are intentionally absent.
 *
 * Isolated-backend/worker-ui operation names are out of scope for this mapping
 * refactor. Unknown operations never infer a route or reuse another operation's
 * support key.
 */
import type { Semantics } from "./execution-route.ts";

export type RouteMode = "background-uia" | "foreground-takeover";
/** Foreground takeover interrupts operator input and therefore requires explicit approval. */
export const needsForegroundApproval = (mode: RouteMode): boolean => mode === "foreground-takeover";
export const routeModeForSemantics = (semantics: Semantics): RouteMode => semantics === "inspect" || semantics === "set-empty-text" || semantics === "invoke" || semantics === "toggle" || semantics === "select" || semantics === "expand-collapse" || semantics === "set-value" || semantics === "scroll" || semantics === "read" || semantics === "wait" ? "background-uia" : "foreground-takeover";

export type LocalRouteMapping = Readonly<{ operation: string; semantics: Semantics; mode: RouteMode }>;

export const LOCAL_BACKEND_ROUTE_OPERATIONS = Object.freeze([
  "inspect",
  "reserve",
  "act-set-empty-text",
  "compare",
  "verify",
  "invoke",
  "toggle",
  "select",
  "expand-collapse",
  "set-value",
  "act-scroll",
  "read",
  "act-wait",
] as const);
export type LocalBackendRouteOperation = (typeof LOCAL_BACKEND_ROUTE_OPERATIONS)[number];

const POINTER_OPERATIONS = ["move", "click", "doubleClick", "rightClick", "drag", "scroll"] as const;
const LIFECYCLE_OPERATIONS = ["focus", "wait", "close", "detach"] as const;

const route = (operation: string, semantics: Semantics, mode: RouteMode = routeModeForSemantics(semantics)): LocalRouteMapping => Object.freeze({ operation, semantics, mode });

const LOCAL_ROUTES: Readonly<Record<string, LocalRouteMapping>> = Object.freeze({
  // Background UIA observation and local semantic verification stay target-addressed.
  observe: route("inspect", "inspect", "background-uia"),
  inspect: route("inspect", "inspect", "background-uia"),
  capture: route("capture", "inspect", "background-uia"),
  probe: route("probe", "inspect", "background-uia"),
  // Launch is a lifecycle effect; it is not silently routed as a background click.
  launch: route("launch", "lifecycle", "foreground-takeover"),
  startNativeHelper: route("startNativeHelper", "lifecycle", "foreground-takeover"),
  // Literal confirmed-empty text uses the background UIA semantic path. Physical
  // typing and chords remain foreground-takeover and are never substituted with setText.
  setText: route("act-set-empty-text", "set-empty-text", "background-uia"),
  "act-set-empty-text": route("act-set-empty-text", "set-empty-text", "background-uia"),
  type: route("type", "keystrokes", "foreground-takeover"),
  chord: route("chord", "keystrokes", "foreground-takeover"),
  // Local semantic reservation and verification operations are background/target-addressed.
  reserve: route("reserve", "lifecycle", "background-uia"),
  compare: route("compare", "inspect", "background-uia"),
  verify: route("verify", "inspect", "background-uia"),
  // Model-facing node-addressed background semantic actions (closed UIA patterns).
  invoke: route("invoke", "invoke", "background-uia"),
  toggle: route("toggle", "toggle", "background-uia"),
  select: route("select", "select", "background-uia"),
  expand: route("expand-collapse", "expand-collapse", "background-uia"),
  collapse: route("expand-collapse", "expand-collapse", "background-uia"),
  "expand-collapse": route("expand-collapse", "expand-collapse", "background-uia"),
  setValue: route("set-value", "set-value", "background-uia"),
  "set-value": route("set-value", "set-value", "background-uia"),
  "semantic-scroll": route("act-scroll", "scroll", "background-uia"),
  "act-scroll": route("act-scroll", "scroll", "background-uia"),
  read: route("read", "read", "background-uia"),
  "semantic-wait": route("act-wait", "wait", "background-uia"),
  "act-wait": route("act-wait", "wait", "background-uia"),
  // Pointer input actions physically take the foreground input desktop.
  ...Object.fromEntries(POINTER_OPERATIONS.map((operation) => [operation, route(operation, "pointer", "foreground-takeover")])),
  // Lifecycle input actions (focus/wait/close/detach) are foreground-takeover operations.
  ...Object.fromEntries(LIFECYCLE_OPERATIONS.map((operation) => [operation, route(operation, "lifecycle", "foreground-takeover")])),
});

/** Closed operation list owned by this single mapping table. */
export const LOCAL_ROUTE_OPERATIONS: readonly string[] = Object.freeze(Object.keys(LOCAL_ROUTES));

/** Resolve one explicitly listed existing-local operation; unknown names return undefined. */
export function localRouteForOperation(operation: unknown): LocalRouteMapping | undefined {
  return typeof operation === "string" && Object.hasOwn(LOCAL_ROUTES, operation) ? LOCAL_ROUTES[operation] : undefined;
}

/** Resolve a registered tool gate operation through the same closed table. */
export function localRouteForToolOperation(operation: unknown): LocalRouteMapping | undefined {
  return localRouteForOperation(operation);
}

/** Resolve one closed LocalUiaBackend route operation; release/cancel are not route operations. */
export function localRouteForBackendOperation(operation: unknown): LocalRouteMapping | undefined {
  return typeof operation === "string" && (LOCAL_BACKEND_ROUTE_OPERATIONS as readonly string[]).includes(operation)
    ? LOCAL_ROUTES[operation]
    : undefined;
}

/** One host-owned mode-selection output extending the same closed operation table. */
export type RouteModeSelection = Readonly<{
  allowed: boolean;
  mode: RouteMode;
  needsForegroundApproval: boolean;
  reason: string;
  operation: string | null;
  semantics: Semantics | null;
  backgroundCompatible: boolean;
}>;

export type RouteModeProbe = Readonly<{ available: boolean; reason?: string }>;

/** True when the mapping routes this operation/semantics through the background UIA surface first. */
export function isBackgroundCompatible(operation: unknown, semantics?: Semantics): boolean {
  const mapped = localRouteForOperation(operation);
  const mode = mapped?.mode ?? (semantics ? routeModeForSemantics(semantics) : undefined);
  return mode === "background-uia";
}

/**
 * Unified mode router extending the existing operation->route mapping. A background-compatible
 * action probes the live target's background UIA surface first; an unavailable surface selects
 * foreground-takeover with needsForegroundApproval, unless the caller requested background-only
 * (in which case no silent upgrade is allowed). Foreground-only semantics always select
 * foreground-takeover with the approval requirement attached.
 */
export function selectRouteMode(input: Readonly<{
  operation?: unknown;
  semantics?: Semantics;
  /** Live host probe of the target's background UIA surface for this action. */
  backgroundProbe?: RouteModeProbe;
  /** Never silently upgrade a background-only request to foreground takeover. */
  backgroundOnly?: boolean;
  /** False when no explicit foreground-takeover approval/lease is available. */
  foregroundApproval?: boolean;
}>): RouteModeSelection {
  const operation = typeof input?.operation === "string" ? input.operation : undefined;
  const mapped = operation === undefined ? undefined : localRouteForOperation(operation);
  if (operation !== undefined && !mapped) {
    return Object.freeze({ allowed: false, mode: "background-uia", needsForegroundApproval: false, reason: "EXECUTION_ROUTE_NEED_INVALID", operation: operation ?? null, semantics: input?.semantics ?? null, backgroundCompatible: false });
  }
  const semantics = mapped?.semantics ?? input?.semantics ?? null;
  const semanticMode = mapped?.mode ?? (input?.semantics ? routeModeForSemantics(input.semantics) : undefined);
  if (!semanticMode) {
    return Object.freeze({ allowed: false, mode: "background-uia", needsForegroundApproval: false, reason: "EXECUTION_ROUTE_NEED_INVALID", operation: operation ?? null, semantics: null, backgroundCompatible: false });
  }
  if (semanticMode === "foreground-takeover") {
    const allowed = input?.foregroundApproval !== false;
    return Object.freeze({ allowed, mode: "foreground-takeover", needsForegroundApproval: true, reason: allowed ? "FOREGROUND_ONLY_SEMANTICS" : "FOREGROUND_APPROVAL_REQUIRED", operation: operation ?? null, semantics, backgroundCompatible: false });
  }
  const probe = input?.backgroundProbe;
  if (!probe || probe.available !== false) {
    return Object.freeze({ allowed: true, mode: "background-uia", needsForegroundApproval: false, reason: probe?.available === true ? "BACKGROUND_UIA_AVAILABLE" : "BACKGROUND_UIA_NOT_PROBED", operation: operation ?? null, semantics, backgroundCompatible: true });
  }
  if (input?.backgroundOnly === true) {
    return Object.freeze({ allowed: false, mode: "background-uia", needsForegroundApproval: false, reason: "BACKGROUND_ONLY_REFUSED", operation: operation ?? null, semantics, backgroundCompatible: true });
  }
  const allowed = input?.foregroundApproval !== false;
  return Object.freeze({ allowed, mode: "foreground-takeover", needsForegroundApproval: true, reason: allowed ? (probe.reason ?? "BACKGROUND_SURFACE_UNAVAILABLE") : "FOREGROUND_APPROVAL_REQUIRED", operation: operation ?? null, semantics, backgroundCompatible: true });
}
