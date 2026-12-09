/**
 * Workflow Extension — the live AppPilot role/mode ceiling provider.
 *
 * AppPilot (the independent `@dieulc/app-pilot` package) owns grants, native
 * safety and the *versioned* host seam below. Workflow supplies the live
 * authority behind that seam. This module imports no AppPilot internals; it
 * validates the public structural request (`contractVersion`, `effect`,
 * `operation`) and answers with the CURRENT Workflow mode/role at the moment of
 * the effect. Either extension may load first; AppPilot re-reads the registry
 * on every effect, so no mode/role value is cached or model-spoofable.
 *
 * Registry contract (owned by AppPilot, mirrored structurally here):
 *
 *   globalThis[Symbol.for("@dieulc/pi/live-role-ceiling/v1")] = {
 *     version: 1,
 *     entries: [{ sessionId(): string | undefined, ceiling(request): boolean }],
 *   }
 *
 * AppPilot denies when `matches.length !== 1`, so this module keeps exactly one
 * entry per live session and replaces a stale entry for the same session on
 * rebind/reload (a reloaded instance never leaves a dead closure serving).
 *
 * Operation classes:
 *
 *   - `capture-or-observe` — screenshot / observation disclosure. Selected by
 *     OPERATION first, so an `observe` request cannot be smuggled through the
 *     safe-control effect.
 *   - `native-action` — focus/move/click/drag/type/… .
 *   - `safe-status` — status / grant listing / evidence metadata.
 *   - `safe-stop` — `detach` / `wait` (emergency stop, harmless wait).
 *   - `unknown` — anything else, denied.
 *
 * Rules:
 *   - safe status/stop stay permitted in every mode and role (emergency exit).
 *   - Plan denies capture/native-action: a planning phase does not touch the UI.
 *   - A reviewer-owned turn denies capture/native-action even when the visible
 *     mode is Build/Orchestrator, because the review owner owns the turn.
 *   - Planner / Explorer / Reviewer roles deny them too.
 *   - A forced `/role` selection must be an execution role and never lifts a
 *     restricted mode.
 *   - Build / Orchestrator and ordinary Default are allowed; everything else
 *     fails closed.
 *
 * The Director port adds `"director"` to `WorkflowMode` and to the denial
 * branch below. It is deliberately absent here: comparing against `"director"`
 * would be a TS2367 error against this base's mode union.
 */

import type { WorkflowMode } from "./workflow-mode.ts";

/** AppPilot's public ceiling contract axis (mirrored, not imported). */
export const APPPILOT_CEILING_CONTRACT_VERSION = 1 as const;
/** Cross-extension registry key; the shape is public/structural. */
export const LIVE_ROLE_CEILING_REGISTRY_KEY = Symbol.for(
  "@dieulc/pi/live-role-ceiling/v1",
);
export const LIVE_ROLE_CEILING_REGISTRY_VERSION = 1 as const;
/** Version of this provider's own decision contract. */
export const WORKFLOW_APPPILOT_CEILING_VERSION = 1 as const;

export type AppPilotOperationClass =
  | "capture-or-observe"
  | "native-action"
  | "safe-status"
  | "safe-stop"
  | "unknown";

export type AppPilotEffectName =
  | "status"
  | "safe-control"
  | "capture"
  | "native-action";

/** The semantic role a mode activates, plus the live review-ownership signal. */
export type WorkflowLiveRole =
  | "planner"
  | "builder"
  | "orchestrator"
  | "explorer"
  | "reviewer"
  | null;

export interface WorkflowAppPilotLiveState {
  readonly mode: WorkflowMode;
  readonly role: WorkflowLiveRole;
  /** Forced `/role` selection, intersected with the mode. */
  readonly forcedRole?: string | null;
  /** True while a review round owns this session's turn. */
  readonly reviewerOwned?: boolean;
  readonly sessionId: string | undefined;
}

export type AppPilotCeilingReason =
  | "ALLOWED_SAFE_OPERATION"
  | "ALLOWED_EXECUTION_ROLE"
  | "ALLOWED_ORDINARY_DEFAULT"
  | "DENIED_NO_LIVE_SESSION"
  | "DENIED_MODE_PLAN"
  | "DENIED_REVIEW_OWNER"
  | "DENIED_ROLE_PLANNER"
  | "DENIED_ROLE_EXPLORER"
  | "DENIED_ROLE_REVIEWER"
  | "DENIED_FORCED_ROLE"
  | "DENIED_UNKNOWN_OPERATION"
  | "DENIED_INVALID_CONTRACT"
  | "DENIED_MODE_RESTRICTED";

export interface AppPilotCeilingDecision {
  readonly allowed: boolean;
  readonly reason: AppPilotCeilingReason;
  readonly classification: AppPilotOperationClass;
  readonly mode: WorkflowMode;
  readonly role: WorkflowLiveRole;
  readonly reviewerOwned: boolean;
}

const OBSERVE_OPERATIONS = new Set(["observe", "capture"]);
const SAFE_STOP_OPERATIONS = new Set(["detach", "wait"]);
const INPUT_OPERATIONS = new Set([
  "focus",
  "move",
  "click",
  "doubleClick",
  "rightClick",
  "drag",
  "scroll",
  "type",
  "chord",
  "wait",
  "close",
  "detach",
  "navigate",
  "submit",
  "delete",
  "download",
  "shell",
  "configuration",
]);
const EFFECTS = new Set<string>(["status", "safe-control", "capture", "native-action"]);
const MAX_OPERATION_CHARS = 64;

/** Exact operation → class table. A name is never classified by prefix. */
export const APPPILOT_OPERATION_CLASSES: Readonly<
  Record<string, AppPilotOperationClass>
> = Object.freeze({
  observe: "capture-or-observe",
  capture: "capture-or-observe",
  status: "safe-status",
  detach: "safe-stop",
  wait: "safe-stop",
  focus: "native-action",
  move: "native-action",
  click: "native-action",
  doubleClick: "native-action",
  rightClick: "native-action",
  drag: "native-action",
  scroll: "native-action",
  type: "native-action",
  chord: "native-action",
  close: "native-action",
  navigate: "native-action",
  submit: "native-action",
  delete: "native-action",
  download: "native-action",
  shell: "native-action",
  configuration: "native-action",
});

const RESTRICTED_ROLES: ReadonlySet<string> = new Set([
  "planner",
  "explorer",
  "reviewer",
]);
/** Execution roles a forced `/role` may select. `build` is a mode, not a role. */
const FORCED_EXECUTION_ROLES = new Set<string>(["builder", "orchestrator"]);

/**
 * Anything that can carry the versioned registry symbol. Tests pass a scratch
 * object so publishing never touches the real process-global registry.
 */
export interface LiveRoleCeilingHost {
  [key: symbol]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseRequest(
  request: unknown,
): Readonly<{ effect: string; operation?: string }> | undefined {
  if (!isRecord(request)) return undefined;
  if (request.contractVersion !== APPPILOT_CEILING_CONTRACT_VERSION) return undefined;
  const effect = request.effect;
  if (typeof effect !== "string" || !EFFECTS.has(effect)) return undefined;
  const operation = request.operation;
  if (
    operation !== undefined &&
    (typeof operation !== "string" ||
      operation.length === 0 ||
      operation.length > MAX_OPERATION_CHARS)
  ) {
    return undefined;
  }
  return Object.freeze({
    effect,
    ...(operation === undefined ? {} : { operation }),
  });
}

/**
 * Classifies one ceiling request. `effect` alone is never trusted to be safe:
 * an `observe` operation stays a disclosure class even under `safe-control`.
 */
export function classifyAppPilotRequest(
  request: unknown,
): AppPilotOperationClass {
  const parsed = parseRequest(request);
  if (!parsed) return "unknown";
  const { effect, operation } = parsed;
  if (operation && OBSERVE_OPERATIONS.has(operation)) return "capture-or-observe";
  if (effect === "capture") return "capture-or-observe";
  if (operation && SAFE_STOP_OPERATIONS.has(operation)) return "safe-stop";
  if (effect === "status") return "safe-status";
  if (effect === "native-action") {
    return operation && INPUT_OPERATIONS.has(operation) ? "native-action" : "unknown";
  }
  // safe-control
  if (operation && SAFE_STOP_OPERATIONS.has(operation)) return "safe-stop";
  return operation && INPUT_OPERATIONS.has(operation) ? "native-action" : "unknown";
}

/** The ONE decision function; pure and total. Never throws. */
export function decideAppPilotCeiling(
  state: WorkflowAppPilotLiveState,
  request: unknown,
): AppPilotCeilingDecision {
  const classification = classifyAppPilotRequest(request);
  const reviewerOwned = state.reviewerOwned === true;
  const base = {
    classification,
    mode: state.mode,
    role: state.role,
    reviewerOwned,
  } as const;
  const allow = (reason: AppPilotCeilingReason): AppPilotCeilingDecision =>
    Object.freeze({ allowed: true, reason, ...base });
  const deny = (reason: AppPilotCeilingReason): AppPilotCeilingDecision =>
    Object.freeze({ allowed: false, reason, ...base });

  if (classification === "unknown") {
    return deny(parseRequest(request) ? "DENIED_UNKNOWN_OPERATION" : "DENIED_INVALID_CONTRACT");
  }
  // The emergency exit is never gated by mode, role or review ownership.
  if (classification === "safe-status" || classification === "safe-stop") {
    return allow("ALLOWED_SAFE_OPERATION");
  }
  if (!state.sessionId) return deny("DENIED_NO_LIVE_SESSION");
  if (state.mode === "plan") return deny("DENIED_MODE_PLAN");
  if (reviewerOwned) return deny("DENIED_REVIEW_OWNER");
  if (state.role && RESTRICTED_ROLES.has(state.role)) {
    if (state.role === "planner") return deny("DENIED_ROLE_PLANNER");
    if (state.role === "explorer") return deny("DENIED_ROLE_EXPLORER");
    return deny("DENIED_ROLE_REVIEWER");
  }
  if (state.forcedRole) {
    const forced = state.forcedRole.trim().toLowerCase();
    if (!FORCED_EXECUTION_ROLES.has(forced)) return deny("DENIED_FORCED_ROLE");
    // A forced role never lifts Plan; the mode check above already denied it,
    // so no second comparison is needed (and a second one would be dead code).
  }
  if (state.role === "builder" || state.role === "orchestrator") {
    return allow("ALLOWED_EXECUTION_ROLE");
  }
  if (state.mode === null && state.role === null && !state.forcedRole) {
    return allow("ALLOWED_ORDINARY_DEFAULT");
  }
  // Unknown or unhandled role/mode combinations fail closed.
  return deny("DENIED_MODE_RESTRICTED");
}

/** A structural mirror of AppPilot's registry entry. */
export interface LiveRoleCeilingRegistryEntry {
  readonly sessionId: () => string | undefined;
  readonly ceiling: (request: unknown) => boolean;
}

export interface LiveRoleCeilingRegistry {
  readonly version: typeof LIVE_ROLE_CEILING_REGISTRY_VERSION;
  entries: LiveRoleCeilingRegistryEntry[];
}

export interface PublishSessionLiveCeilingInput {
  readonly sessionId: string;
  readonly live: () => WorkflowAppPilotLiveState;
  /** Registry host; tests inject a scratch object. Default: globalThis. */
  readonly target?: LiveRoleCeilingHost;
}

/** True when a value is the documented registry shape. */
function isRegistry(value: unknown): value is LiveRoleCeilingRegistry {
  return (
    isRecord(value) &&
    value.version === LIVE_ROLE_CEILING_REGISTRY_VERSION &&
    Array.isArray(value.entries)
  );
}

/**
 * Publishes exactly one ceiling entry for this session.
 *
 * Reload/rebind safe: an entry whose `sessionId()` already equals this session
 * is removed first, so a previous instance's dead closure cannot keep serving
 * (AppPilot denies on `matches.length !== 1`). A malformed or foreign registry
 * is never overwritten — AppPilot then fails closed, which is the safe outcome.
 *
 * Returns an idempotent unpublish.
 */
export function publishSessionLiveCeiling(
  input: PublishSessionLiveCeilingInput,
): () => void {
  const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  if (!sessionId) throw new TypeError("a live session id is required");
  if (typeof input.live !== "function") throw new TypeError("a live state provider is required");
  // SAFETY: the registry is published on the process-global object exactly as
  // AppPilot reads it. `globalThis` is an object that can carry the symbol key;
  // every value read back is re-validated by `isRegistry` before use.
  const store: LiveRoleCeilingHost = input.target ??
    (globalThis as unknown as LiveRoleCeilingHost);

  const existing = store[LIVE_ROLE_CEILING_REGISTRY_KEY];
  let registry: LiveRoleCeilingRegistry;
  if (existing === undefined) {
    registry = { version: LIVE_ROLE_CEILING_REGISTRY_VERSION, entries: [] };
    store[LIVE_ROLE_CEILING_REGISTRY_KEY] = registry;
  } else if (isRegistry(existing)) {
    registry = existing;
  } else {
    // A foreign/malformed registry is not ours to repair; AppPilot fails closed.
    return () => undefined;
  }

  // Drop any stale entry for this same session (reload/rebind) before adding.
  for (let index = registry.entries.length - 1; index >= 0; index -= 1) {
    const entry = registry.entries[index];
    let owner: string | undefined;
    try {
      owner = entry.sessionId();
    } catch {
      owner = undefined;
    }
    if (owner === sessionId) registry.entries.splice(index, 1);
  }

  const entry: LiveRoleCeilingRegistryEntry = Object.freeze({
    // The published id is authoritative, never the live state's: live state can
    // lag or be shared while booting, and two entries claiming one id would make
    // AppPilot deny on `matches.length !== 1` (or let one session unpublish the
    // other's entry).
    sessionId: () => sessionId,
    ceiling: (request: unknown): boolean => {
      try {
        return decideAppPilotCeiling(input.live(), request).allowed;
      } catch {
        return false;
      }
    },
  });
  registry.entries.push(entry);

  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const index = registry.entries.indexOf(entry);
    if (index >= 0) registry.entries.splice(index, 1);
    if (
      registry.entries.length === 0 &&
      store[LIVE_ROLE_CEILING_REGISTRY_KEY] === registry
    ) {
      delete store[LIVE_ROLE_CEILING_REGISTRY_KEY];
    }
  };
}

/** Current entry count for one session (diagnostics/tests). */
export function countSessionCeilings(
  sessionId: string,
  target?: LiveRoleCeilingHost,
): number {
  // SAFETY: `globalThis` is the process-global object AppPilot reads the same
  // symbol key from; it always carries symbol-indexed properties. Any value
  // read back is re-validated by `isRegistry` before an entry is touched.
  const host: LiveRoleCeilingHost =
    target ?? (globalThis as unknown as LiveRoleCeilingHost);
  const value = host[LIVE_ROLE_CEILING_REGISTRY_KEY];
  if (!isRegistry(value)) return 0;
  return value.entries.filter((entry) => {
    try {
      return entry.sessionId() === sessionId;
    } catch {
      return false;
    }
  }).length;
}
