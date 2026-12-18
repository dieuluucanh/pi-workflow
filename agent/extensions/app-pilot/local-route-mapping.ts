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

export type LocalRouteMapping = Readonly<{ operation: string; semantics: Semantics }>;

export const LOCAL_BACKEND_ROUTE_OPERATIONS = Object.freeze([
  "inspect",
  "reserve",
  "act-set-empty-text",
  "compare",
  "verify",
] as const);
export type LocalBackendRouteOperation = (typeof LOCAL_BACKEND_ROUTE_OPERATIONS)[number];

const POINTER_OPERATIONS = ["move", "click", "doubleClick", "rightClick", "drag", "scroll"] as const;
const LIFECYCLE_OPERATIONS = ["focus", "wait", "close", "detach"] as const;

const route = (operation: string, semantics: Semantics): LocalRouteMapping => Object.freeze({ operation, semantics });

const LOCAL_ROUTES: Readonly<Record<string, LocalRouteMapping>> = Object.freeze({
  // Tool effect boundaries and the local semantic inspect operation.
  observe: route("inspect", "inspect"),
  inspect: route("inspect", "inspect"),
  capture: route("capture", "inspect"),
  launch: route("launch", "lifecycle"),
  probe: route("probe", "inspect"),
  startNativeHelper: route("startNativeHelper", "lifecycle"),
  // Literal text vs physical keyboard semantics.
  setText: route("act-set-empty-text", "set-empty-text"),
  "act-set-empty-text": route("act-set-empty-text", "set-empty-text"),
  type: route("type", "keystrokes"),
  chord: route("chord", "keystrokes"),
  // Local semantic reservation and verification operations.
  reserve: route("reserve", "lifecycle"),
  compare: route("compare", "inspect"),
  verify: route("verify", "inspect"),
  // Pointer input actions.
  ...Object.fromEntries(POINTER_OPERATIONS.map((operation) => [operation, route(operation, "pointer")])),
  // Lifecycle input actions.
  ...Object.fromEntries(LIFECYCLE_OPERATIONS.map((operation) => [operation, route(operation, "lifecycle")])),
});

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
