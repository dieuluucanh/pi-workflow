/**
 * Workflow Extension — Director tree control.
 *
 * ONE capability matrix and ONE memory-only scope ledger for every surface that
 * controls a Director tree: `/director pause|resume`, the `/worktree` overlay,
 * and any owner-routed steering. The overlay/slash commands must never infer
 * permission from a row's stored status or role text.
 *
 * Composition, not duplication:
 *   - `director-child-controller.ts` owns the direct child's `paused` phase.
 *   - the Build controller owns the Builder's phase.
 *   - `pausedReview` / `reviewGatePhase` own Review parking.
 *   - `directorCustodyReleases` owns destructive release.
 * This module only records which pause scopes hold which nodes, and answers
 * "may this action run?" / "what may resume, in what order?".
 *
 * The ledger is memory-only. A reload marks the run interrupted; stale holds
 * are not revived.
 */

import type { NestedRunRole } from "./director-nested-run-port.ts";

/** The four controls the overlay and the slash verbs share. */
export type TreeControlAction = "pause" | "resume" | "abort" | "steer";

/** How the selected row relates to this session's authority. */
export type TreeRowKind = "root" | "direct" | "nested" | "historical" | "foreign";

export type TreeRefusalCode =
  | "not_owned"
  | "historical"
  | "foreign"
  | "ineligible_phase"
  | "enclosing_hold"
  | "not_paused"
  | "ambiguous_resume"
  | "settling";

export interface TreeActionInput {
  action: TreeControlAction;
  rowKind: TreeRowKind;
  /** Owner phase when known (`running`, `paused`, `reported`, ...). */
  phase?: string;
  /** True when the selected node is a coordinator this session owns. */
  coordinator?: boolean;
  /** True when a Director-wide (global) scope is held. */
  directorHold?: boolean;
  /** True when this node is held by an independent subtree/leaf scope. */
  independentHold?: boolean;
  /** True when an enclosing (ancestor) scope holds this node. */
  enclosingHold?: boolean;
  /** True when the node's pause acknowledgement is still pending. */
  settling?: boolean;
}

export type TreeActionDecision =
  | {
      ok: true;
      action: TreeControlAction;
      /** Pause: global scope for `/director`, subtree for a coordinator, leaf. */
      scope?: "global" | "subtree" | "leaf";
      /** Resume: release only the exact anchor. */
      anchor?: string;
      reason: string;
    }
  | { ok: false; code: TreeRefusalCode; reason: string };

const ACTIVE_PHASES = new Set(["starting", "running"]);

/**
 * The single capability matrix. Every surface resolves an action through this
 * function; a refusal names WHY so the overlay can render it instead of
 * silently ignoring a key.
 */
export function resolveTreeAction(input: TreeActionInput): TreeActionDecision {
  if (input.rowKind === "historical") {
    return {
      ok: false,
      code: "historical",
      reason: "This row is history; its session is not live.",
    };
  }
  if (input.rowKind === "foreign") {
    return {
      ok: false,
      code: "foreign",
      reason: "Another session owns this node.",
    };
  }
  if (input.rowKind !== "root" && input.rowKind !== "direct" && input.rowKind !== "nested") {
    return {
      ok: false,
      code: "not_owned",
      reason: "This node is not controllable from here.",
    };
  }

  if (input.action === "pause") {
    if (input.rowKind === "root") {
      return {
        ok: true,
        action: "pause",
        scope: "global",
        reason: "Pause every active owned session.",
      };
    }
    if (input.phase !== undefined && !ACTIVE_PHASES.has(input.phase)) {
      return {
        ok: false,
        code: "ineligible_phase",
        reason: `The session is ${input.phase}; only a starting/running session can be paused.`,
      };
    }
    return {
      ok: true,
      action: "pause",
      scope: input.coordinator === true ? "subtree" : "leaf",
      reason:
        input.coordinator === true
          ? "Pause this coordinator and its subtree."
          : "Pause this leaf session.",
    };
  }

  if (input.action === "resume") {
    if (input.settling === true) {
      return {
        ok: false,
        code: "settling",
        reason: "The pause has not been acknowledged yet; resume is refused.",
      };
    }
    if (input.rowKind !== "root" && input.independentHold !== true) {
      return {
        ok: false,
        code: "not_paused",
        reason: "This session is not held by a pause this session owns.",
      };
    }
    if (input.enclosingHold === true && input.rowKind !== "root") {
      return {
        ok: false,
        code: "enclosing_hold",
        reason: "An enclosing pause still holds this node.",
      };
    }
    return {
      ok: true,
      action: "resume",
      ...(input.rowKind === "root" ? {} : { anchor: "self" }),
      reason:
        input.rowKind === "root"
          ? "Release the Director-wide pause."
          : "Release this pause scope.",
    };
  }

  if (input.action === "abort") {
    if (input.rowKind === "direct") {
      return {
        ok: true,
        action: "abort",
        reason: "Abort the whole Director run (confirmation required).",
      };
    }
    if (input.rowKind === "nested") {
      return {
        ok: true,
        action: "abort",
        reason: "Abort this nested session/round through its parent.",
      };
    }
    return {
      ok: false,
      code: "not_owned",
      reason:
        "Abort is the whole Director run on the direct child, or that nested session on a nested row.",
    };
  }

  // steer
  if (input.rowKind === "root") {
    return {
      ok: false,
      code: "not_owned",
      reason: "Steer a child session, not the Director root.",
    };
  }
  if (input.phase !== undefined && !ACTIVE_PHASES.has(input.phase) && input.phase !== "paused") {
    return {
      ok: false,
      code: "ineligible_phase",
      reason: `The session is ${input.phase}; steering never starts an idle turn.`,
    };
  }
  return {
    ok: true,
    action: "steer",
    reason: "Route the note through the owning parent.",
  };
}

/** Which actions a row offers, for the overlay's hint line. */
export function availableTreeActions(input: Omit<TreeActionInput, "action">): TreeControlAction[] {
  return (["pause", "resume", "abort", "steer"] as const).filter(
    (action) => resolveTreeAction({ ...input, action }).ok,
  );
}

/** A held scope: which nodes it suspended and its lifecycle. */
export interface TreePauseScope {
  scopeId: string;
  kind: "global" | "subtree" | "leaf";
  /** `root` for the Director-wide scope, else the anchor node key. */
  anchor: string;
  nodeKeys: string[];
  createdAt: number;
  state: "pausing" | "paused" | "resuming" | "failed";
}

export interface TreeControlState {
  scopes: TreePauseScope[];
  /** Bumped on every acquire/release; gates stale async work. */
  generation: number;
}

export function createTreeControlState(): TreeControlState {
  return { scopes: [], generation: 0 };
}

export interface AcquireScopeInput {
  kind: "global" | "subtree" | "leaf";
  anchor: string;
  nodeKeys: readonly string[];
  now?: number;
}

export type AcquireScopeResult =
  | { ok: true; scope: TreePauseScope; joined: boolean }
  | { ok: false; code: "already_held"; reason: string; scope: TreePauseScope };

/**
 * Acquire (or join) one pause scope. A duplicate request for the same
 * anchor/kind joins the existing scope instead of aborting twice.
 */
export function acquireTreeScope(
  state: TreeControlState,
  input: AcquireScopeInput,
): AcquireScopeResult {
  const existing = state.scopes.find(
    (scope) =>
      scope.kind === input.kind && scope.anchor === input.anchor,
  );
  if (existing) {
    for (const key of input.nodeKeys) {
      if (!existing.nodeKeys.includes(key)) existing.nodeKeys.push(key);
    }
    return { ok: true, scope: existing, joined: true };
  }
  const scope: TreePauseScope = {
    scopeId: `${input.kind}:${input.anchor || "root"}:${(state.generation += 1)}`,
    kind: input.kind,
    anchor: input.anchor,
    nodeKeys: [...new Set(input.nodeKeys)],
    createdAt: input.now ?? Date.now(),
    state: "pausing",
  };
  state.scopes.push(scope);
  return { ok: true, scope, joined: false };
}

/** Mark a scope's acknowledgement result. */
export function settleTreeScope(
  state: TreeControlState,
  scopeId: string,
  settled: boolean,
): void {
  const scope = state.scopes.find((candidate) => candidate.scopeId === scopeId);
  if (!scope) return;
  scope.state = settled ? "paused" : "failed";
}

export interface ResumePlan {
  /** Scopes released by this request, in the order they are released. */
  scopes: TreePauseScope[];
  /** True when a bare resume is unambiguous. */
  ok: boolean;
  /** Anchors the operator may choose when ambiguous. */
  anchors?: string[];
  reason: string;
}

/**
 * The resume order the operator contract fixes: the Director-wide scope first,
 * then a single independent pause. Anything else is ambiguous and names its
 * anchors instead of guessing.
 */
export function planTreeResume(
  state: TreeControlState,
  target?: string,
): ResumePlan {
  const live = state.scopes.filter(
    (scope) => scope.state === "pausing" || scope.state === "paused",
  );
  if (target !== undefined && target !== "root") {
    const scope = live.find(
      (candidate) => candidate.anchor === target || candidate.scopeId === target,
    );
    if (!scope) {
      return {
        scopes: [],
        ok: false,
        reason: `No pause is anchored at ${target}.`,
      };
    }
    const enclosing = live.find(
      (candidate) =>
        candidate !== scope &&
        (candidate.kind === "global" ||
          (candidate.kind === "subtree" &&
            candidate.nodeKeys.some((key) => scope.nodeKeys.includes(key)))),
    );
    if (enclosing) {
      return {
        scopes: [],
        ok: false,
        reason: `An enclosing pause (${enclosing.scopeId}) still holds ${target}; release it first.`,
        anchors: [enclosing.anchor],
      };
    }
    return {
      scopes: [scope],
      ok: true,
      reason: `Release the pause anchored at ${target}.`,
    };
  }
  const global = live.find((scope) => scope.kind === "global");
  if (global) {
    return {
      scopes: [global],
      ok: true,
      reason: "Release the Director-wide pause.",
    };
  }
  if (live.length === 1) {
    return {
      scopes: [live[0] as TreePauseScope],
      ok: true,
      reason: "Release the only independent pause.",
    };
  }
  if (live.length === 0) {
    return { scopes: [], ok: false, reason: "Nothing is paused." };
  }
  return {
    scopes: [],
    ok: false,
    reason: "Multiple independent pauses; name one to resume.",
    anchors: live.map((scope) => scope.anchor),
  };
}

/** Remove released scopes and bump the generation. */
export function releaseTreeScopes(
  state: TreeControlState,
  scopes: readonly TreePauseScope[],
): void {
  const ids = new Set(scopes.map((scope) => scope.scopeId));
  state.scopes = state.scopes.filter((scope) => !ids.has(scope.scopeId));
  state.generation += 1;
}

/** True while a node is held by any live scope (an enclosing hold). */
export function nodeHeldBy(
  state: TreeControlState,
  key: string,
  exceptScopeId?: string,
): TreePauseScope | undefined {
  return state.scopes.find(
    (scope) =>
      scope.scopeId !== exceptScopeId &&
      (scope.state === "pausing" || scope.state === "paused") &&
      scope.nodeKeys.includes(key),
  );
}

/** A row's owning scope labels, for display-only pause ownership. */
export function scopeLabelsFor(
  state: TreeControlState,
  key: string,
): string[] {
  return state.scopes
    .filter((scope) => scope.nodeKeys.includes(key))
    .map((scope) =>
      scope.kind === "global"
        ? "Director-wide pause"
        : `pause ${scope.kind}:${scope.anchor}`,
    );
}

/**
 * Find a live hold by any of a row's identities. An enclosing global/subtree
 * scope wins over a leaf scope anchored at the row, so the hint and
 * `resolveOverlayAction` agree with `planTreeResume`'s enclosing-hold refusal.
 */
export function nodeHeldByAny(
  state: TreeControlState,
  keys: readonly (string | undefined)[],
): TreePauseScope | undefined {
  const present = keys.filter((key): key is string => key !== undefined && key !== "");
  let fallback: TreePauseScope | undefined;
  for (const key of present) {
    const scope = nodeHeldBy(state, key);
    if (!scope) continue;
    if (
      scope.kind === "global" ||
      (scope.kind === "subtree" && !present.includes(scope.anchor))
    ) {
      return scope;
    }
    fallback = fallback ?? scope;
  }
  return fallback;
}

/** Deduplicated labels for a row whose id and session id differ. */
export function scopeLabelsForAny(
  state: TreeControlState,
  keys: readonly (string | undefined)[],
): string[] {
  const labels = new Set<string>();
  for (const key of keys) {
    if (key === undefined || key === "") continue;
    for (const label of scopeLabelsFor(state, key)) labels.add(label);
  }
  return [...labels];
}

/** Roles a coordinator may own; used for the compact view's nested rows. */
export const TREE_CHILD_ROLES: readonly NestedRunRole[] = ["reviewer", "builder"];

/** The one live-phase list shared by the compact filter and tree control. */
export const COMPACT_LIVE_PHASES = [
  "starting",
  "running",
  "pausing",
  "paused",
  "settling",
] as const;

/** A node counts as live in compact mode only while it can still act. */
export function isCompactLivePhase(phase: string | undefined): boolean {
  return (
    phase !== undefined &&
    (COMPACT_LIVE_PHASES as readonly string[]).includes(phase)
  );
}

/**
 * True when an automatic owner wake may still be delivered to Pi.
 *
 * The guarantee starts at the synchronous pause fence: once the run/child is
 * paused (or a newer epoch owns the decision), a scheduled Workflow callback
 * must not call `sendMessage`. A wake already handed to Pi BEFORE the fence
 * cannot be recalled (there is no supported selective dequeue), which is why
 * the mutation fences — not this predicate — keep an already-started turn
 * from advancing held work.
 */
export function shouldDeliverAutomaticWake(input: {
  runPhase?: string;
  childPhase?: string;
  /** Epoch captured when the wake was scheduled. */
  scheduledEpoch: number;
  /** Current epoch at the send boundary. */
  currentEpoch: number;
}): boolean {
  if (input.runPhase === "paused" || input.childPhase === "paused") return false;
  return input.scheduledEpoch === input.currentEpoch;
}
