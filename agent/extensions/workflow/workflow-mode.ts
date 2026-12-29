/**
 * Workflow Extension — mode controller and state codec.
 *
 * Plan / Build / Default used to be three local variables plus three local
 * functions inside the extension factory. This module owns the parts that can
 * be decided without a host:
 *
 *   - the tool policy for each mode (which tools stay active),
 *   - the Tab/Ctrl+Alt+P cycle order,
 *   - the semantic role each mode maps to (planner/builder/default),
 *   - reading and writing the persisted `workflow` session entry, including
 *     the legacy `enabled`/`executing` booleans from older sessions.
 *
 * What deliberately stays in `index.ts`: anything that needs Pi's live host —
 * `ctx.ui`, `pi.setActiveTools`, model registry, Review turn ownership and the
 * handoff. Those are effects, and they are ordered by the controller there.
 *
 * Keeping the codec here matters for upgrades: a session written by 0.13 must
 * restore identically, and a session written by the orchestrator build must
 * remain readable by an older Workflow that only knows `mode`.
 */

import type { TodoItem } from "./utils.ts";
import { ORCHESTRATOR_TOOL_NAMES } from "./orchestrator-tools.ts";
import {
  PLAN_ACCEPTANCE_MANIFEST_TOOL_NAME,
  PLAN_REVISION_TOOL_NAME,
} from "./plan-revision.ts";
import { DIRECTOR_TOOL_NAMES } from "./director-tools.ts";

/** `null` is Default (workflow off). Orchestrator is in the ordinary cycle. */
export type WorkflowMode = "plan" | "build" | "orchestrator" | "director" | null;

export const WORKFLOW_MODES: readonly WorkflowMode[] = ["plan", "build", "orchestrator", "director", null];

export function isWorkflowMode(value: unknown): value is WorkflowMode {
  return (
    value === "plan" ||
    value === "build" ||
    value === "orchestrator" ||
    value === "director" ||
    value === null
  );
}

// ── Tool policy ──────────────────────────────────────────────────────

/**
 * Tools Plan mode keeps active. `edit`/`write` are INCLUDED on purpose: the
 * `tool_call` gate refuses them outside `.pi/plans/`, and a blocked tool that
 * is active can explain why. Deactivating them would turn a helpful refusal
 * into "unknown tool".
 *
 * `plan_revision_done` is Plan-only: it is the Planner↔Reviewer loop's child
 * report, and the tool itself refuses when no revision turn is pending, so
 * Build/Default never need it. See `NORMAL_MODE_TOOLS`.
 */
export const PLAN_MODE_TOOLS = [
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "explore",
  "questionnaire",
  "workflow_todo",
  PLAN_REVISION_TOOL_NAME,
  PLAN_ACCEPTANCE_MANIFEST_TOOL_NAME,
] as const;

/**
 * Tools Orchestrator keeps active. The parent has full Build permissions —
 * edit/write/bash are available because delegation is a prompt convention, not
 * a permission cage — PLUS the parent orchestration tools.
 */
const PLANNER_ONLY_TOOLS: ReadonlySet<string> = new Set([
  PLAN_REVISION_TOOL_NAME,
  PLAN_ACCEPTANCE_MANIFEST_TOOL_NAME,
]);

export const ORCHESTRATOR_MODE_TOOLS = [
  ...PLAN_MODE_TOOLS.filter((name) => !PLANNER_ONLY_TOOLS.has(name)),
  ...ORCHESTRATOR_TOOL_NAMES,
] as const;

/**
 * Bound Director execution keeps only bounded inspection, questions and the
 * host-managed Director controls. Model shell, file writes, Explorer and
 * unmanaged third-party tools are deliberately absent; the execution gate
 * also denies them when a host reactivates a deferred tool.
 */
/** The one Director tool that is safe during authoring (a proposal only). */
export const DIRECTOR_ROSTER_TOOL_NAME = "director_propose_roster" as const;

export const DIRECTOR_INSPECTION_MODE_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "questionnaire",
] as const;

export const DIRECTOR_MODE_TOOLS = [
  ...DIRECTOR_INSPECTION_MODE_TOOLS,
  ...DIRECTOR_TOOL_NAMES,
] as const;

const DIRECTOR_EXECUTION_TOOL_SET: ReadonlySet<string> = new Set(
  DIRECTOR_MODE_TOOLS,
);

/** Fail closed for any tool outside the bound Director coordination surface. */
export function directorExecutionToolRefusal(
  toolName: string,
): { reason: string } | undefined {
  if (DIRECTOR_EXECUTION_TOOL_SET.has(toolName)) return undefined;
  return {
    reason:
      `Director execution containment: \`${toolName}\` is not available during a bound run. ` +
      "Use the registered Director controls or bounded read-only inspection; " +
      "shell, file mutation, Explorer and unclassified third-party tools are denied. " +
      "Use native re-review or ask the operator to change profile/model.",
  };
}

/** Director authoring: Plan's tool surface plus exactly the roster proposal. */
export const DIRECTOR_AUTHORING_MODE_TOOLS = [
  ...PLAN_MODE_TOOLS,
  DIRECTOR_ROSTER_TOOL_NAME,
] as const;

/**
 * Tools Build (the normal state) ensures are present. `plan_revision_done` is
 * the one Plan-only exception: it answers a Planner revision turn, which only
 * exists inside the Plan↔Review loop.
 */
export const NORMAL_MODE_TOOLS: readonly string[] = PLAN_MODE_TOOLS.filter(
  (name) => !PLANNER_ONLY_TOOLS.has(name),
);

/** Tools Plan removes from an inherited set before re-adding its own. */
export const PLAN_DISABLED_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);

const MANAGED_TOOLS: ReadonlySet<string> = new Set([
  ...PLAN_MODE_TOOLS,
  ...NORMAL_MODE_TOOLS,
  ...ORCHESTRATOR_TOOL_NAMES,
  ...DIRECTOR_TOOL_NAMES,
  DIRECTOR_ROSTER_TOOL_NAME,
]);

/** Coordinator / roster tools that must never leak into ordinary Plan. */
const COORDINATOR_TOOLS: ReadonlySet<string> = new Set([
  ...ORCHESTRATOR_TOOL_NAMES,
  ...DIRECTOR_TOOL_NAMES,
  DIRECTOR_ROSTER_TOOL_NAME,
]);

export function isCoordinatorTool(name: string): boolean {
  return COORDINATOR_TOOLS.has(name);
}

function unique(names: readonly string[]): string[] {
  return [...new Set(names)];
}

/**
 * Active tools for Plan mode. Preserves unmanaged tools the host activated
 * (e.g. a third-party extension's tool) — a mode switch must never silently
 * remove a capability the user enabled.
 */
export function planModeTools(active: readonly string[]): string[] {
  // Strip inherited coordinator tools (Director/Orchestrator/roster): entering
  // Plan from Director or Orchestrator must not keep advertising them. Base
  // tools keep their inherited order; PLAN_MODE_TOOLS is appended as before.
  return unique([
    ...active.filter(
      (name) => !PLAN_DISABLED_TOOLS.has(name) && !isCoordinatorTool(name),
    ),
    ...PLAN_MODE_TOOLS,
  ]);
}

/** Active tools for Director AUTHORING: Plan surface + roster proposal only. */
export function directorAuthoringModeTools(active: readonly string[]): string[] {
  return unique([
    ...planModeTools(active).filter((name) => name !== DIRECTOR_ROSTER_TOOL_NAME),
    ...DIRECTOR_AUTHORING_MODE_TOOLS,
  ]);
}

/** Active tools for Orchestrator: the full Build set plus the parent tools. */
export function orchestratorModeTools(active: readonly string[]): string[] {
  return unique([
    ...ORCHESTRATOR_MODE_TOOLS,
    ...active.filter((name) => !MANAGED_TOOLS.has(name)),
  ]);
}

/**
 * Active tools for Director EXECUTION. Unmanaged capabilities are not
 * inherited: an unclassified third-party tool could mutate the very records
 * that govern recovery. The active list and execution gate share one set.
 */
export function directorModeTools(_active: readonly string[]): string[] {
  return unique(DIRECTOR_MODE_TOOLS);
}

/**
 * Active tools for Build/Default. The workflow-managed names are placed first
 * and in a stable order so a persisted/debugged tool list is reproducible.
 */
export function buildModeTools(active: readonly string[]): string[] {
  return unique([
    ...NORMAL_MODE_TOOLS,
    ...active.filter((name) => !MANAGED_TOOLS.has(name)),
  ]);
}

/** True when a tool is one the workflow manages (and therefore reorders). */
export function isManagedTool(name: string): boolean {
  return MANAGED_TOOLS.has(name);
}

// ── Cycle and role mapping ───────────────────────────────────────────

/**
 * Tab / Ctrl+Alt+P order for ordinary sessions:
 * Default → Plan → Orchestrator → Build → Default.
 *
 * `null` is Default (workflow off). Orchestrator sits before Build because
 * approving a plan hands execution to the orchestrator by default; Tab still
 * reaches Build in one more press for reproducible manual transitions.
 */
export const MODE_CYCLE_ORDER: readonly WorkflowMode[] = [
  null,
  "plan",
  "orchestrator",
  "build",
];

/**
 * Terminal ring: Default → Director → Plan → Orchestrator → Build → Default.
 *
 * Director leads because a Terminal user drafts a roadmap first; Desktop keeps
 * `MODE_CYCLE_ORDER`/`MODE_PRESENTATION` unchanged. The host decision lives in
 * `index.ts` (`sessionModeCycleOrder`), the only allowlisted env reader.
 */
export const TERMINAL_MODE_CYCLE_ORDER: readonly WorkflowMode[] = [
  null,
  "director",
  "plan",
  "orchestrator",
  "build",
];

/** Pure ring selector: Terminal hosts get Director, every other host keeps it. */
export function modeCycleOrderFor(isTerminalHost: boolean): readonly WorkflowMode[] {
  return isTerminalHost ? TERMINAL_MODE_CYCLE_ORDER : MODE_CYCLE_ORDER;
}


/** Tab / Ctrl+Alt+P order: Default → Plan → Orchestrator → Build → Default. */
export function cycleMode(
  current: WorkflowMode,
  direction: 1 | -1 = 1,
  order: readonly WorkflowMode[] = MODE_CYCLE_ORDER,
): WorkflowMode {
  const ring = order.length > 0 ? order : MODE_CYCLE_ORDER;
  const index = ring.indexOf(current);
  if (index < 0) {
    // A mode this build does not understand (or an empty ring) resolves to
    // the first entry rather than guessing an index.
    return ring[0] ?? null;
  }
  const next = (index + direction + ring.length) % ring.length;
  return ring[next] ?? null;
}

export type ModeRole = "planner" | "builder" | "orchestrator" | "director" | null;

/**
 * The policy-facing projection of the visible mode.
 *
 * Director has two phases:
 *
 *   - AUTHORING (no validated bound `DirectorRun`): the Director is drafting and
 *     reviewing a roadmap. It must carry Plan's tool/shell/write authority, so
 *     every policy consumer receives `"plan"`.
 *   - EXECUTION (any validated bound run, including `complete`/`interrupted`):
 *     the mode keeps its real identity and the Director's contained envelope.
 *
 * The ACTUAL mode stays authoritative for persistence, the badge, the model
 * binding (`roleForMode`) and commands. Only authority decisions project.
 */
export function policyModeForMode(
  mode: WorkflowMode,
  hasBoundDirectorRun: boolean,
): WorkflowMode {
  if (mode === "director" && !hasBoundDirectorRun) return "plan";
  return mode;
}

/** True when the visible Director mode has no validated bound run yet. */
export function isDirectorAuthoring(
  mode: WorkflowMode,
  hasBoundDirectorRun: boolean,
): boolean {
  return mode === "director" && !hasBoundDirectorRun;
}

/**
 * The persisted `directorIntent` is DERIVED, never authoritative: true only
 * for an unbound Director authoring session. A bound run (including a run
 * being committed) or any other visible mode derives false, so a stale flag
 * from an earlier Director visit cannot turn Plan into a roadmap.
 */
export function deriveDirectorIntent(
  mode: WorkflowMode,
  hasBoundDirectorRun: boolean,
): boolean {
  return isDirectorAuthoring(mode, hasBoundDirectorRun);
}

/**
 * True for the ambiguous legacy encoding: explicit Plan + a stale intent.
 * Older builds (and the Director→Plan intent leak) persisted a Director draft
 * as `plan` + `directorIntent: true`. Modern Director drafts are explicit
 * `director` mode, so this pair is only ever legacy/stale evidence.
 */
export function isAmbiguousDirectorDraft(
  mode: WorkflowMode,
  directorIntent: boolean | undefined,
  hasBoundDirectorRun: boolean,
): boolean {
  return mode === "plan" && directorIntent === true && !hasBoundDirectorRun;
}

/** The semantic role a mode activates (the model binding lives in roles.ts). */
export function roleForMode(mode: WorkflowMode): ModeRole {
  if (mode === "plan") return "planner";
  if (mode === "build") return "builder";
  if (mode === "orchestrator") return "orchestrator";
  if (mode === "director") return "director";
  return null;
}

/**
 * Invariant: TODO rows are EXECUTION state, and they are live only outside
 * Plan mode.
 *
 * Plan mode, every review round, every Planner revision turn and every pending
 * handoff are plan-editing phases. In those phases no execution prompt is
 * delivered, no `[TODO …]` footer decorates a tool result, no TODO context
 * reminder is injected, `[DONE:n]` does not complete a step, no stale-list
 * warning fires and no step is auto-committed. Build (and every mode that can
 * execute: Orchestrator and Default) is the execution phase.
 *
 * This is the single predicate for that decision: call sites must ask it
 * instead of comparing against `"plan"` again, so changing the execution-phase
 * boundary stays one edit.
 */
export function todoExecutionLive(mode: WorkflowMode): boolean {
  return mode !== "plan";
}

/** Footer/status label for a mode, independent of a host's theme. */
export function modeLabel(mode: WorkflowMode): string {
  if (mode === "plan") return "plan";
  if (mode === "build") return "build";
  if (mode === "orchestrator") return "orchestrator";
  if (mode === "director") return "director";
  return "default";
}

// ── Canonical presentation ───────────────────────────────────────────

/** Stable key for the command that enters a mode. `null` is Default. */
export type ModePresentationKey = "default" | "plan" | "orchestrator" | "build" | "director";

export type ModePresentationTone = "neutral" | "accent" | "info" | "warning";

/**
 * One row per mode, shared by every presentation surface. The two labels are
 * deliberately separate:
 *
 *   - `composerLabel` is the existing composer/status identity and includes
 *     the glyph (`⏸ plan`, `▶ build`, `🧭 orchestrator`, `◦ default`). It is
 *     byte-for-byte the label the composer and footer already render, so a
 *     host menu must never silently replace it with the clean name.
 *   - `menuLabel` is the clean `Default`/`Plan`/`Orchestrator`/`Build` name a
 *     menu or button should show.
 *
 * `commands` is a preference list: the first registered name wins. Plan has a
 * fallback because pi-code may own `/plan` while `/workflow` stays free.
 */
export interface ModePresentation {
  mode: WorkflowMode;
  key: ModePresentationKey;
  composerLabel: string;
  menuLabel: string;
  tone: ModePresentationTone;
  /** Position in `MODE_CYCLE_ORDER`, ascending. */
  order: number;
  commands: readonly string[];
  description: string;
}

/** Canonical presentation, in the same order as `MODE_CYCLE_ORDER`. */
export const MODE_PRESENTATION: readonly ModePresentation[] = [
  {
    mode: null,
    key: "default",
    composerLabel: "◦ default",
    menuLabel: "Default",
    tone: "neutral",
    order: 0,
    commands: ["default"],
    description: "Switch to Default mode (workflow off)",
  },
  {
    mode: "plan",
    key: "plan",
    composerLabel: "⏸ plan",
    menuLabel: "Plan",
    tone: "warning",
    order: 1,
    commands: ["plan", "workflow"],
    description: "Switch to Plan mode",
  },
  {
    mode: "orchestrator",
    key: "orchestrator",
    composerLabel: "🧭 orchestrator",
    menuLabel: "Orchestrator",
    tone: "info",
    order: 2,
    commands: ["orchestrator"],
    description: "Switch to Orchestrator mode",
  },
  {
    mode: "build",
    key: "build",
    composerLabel: "▶ build",
    menuLabel: "Build",
    tone: "accent",
    order: 3,
    commands: ["build"],
    description: "Switch to Build mode",
  },
];

/** The one presentation row for a mode; unknown modes fall back to Default. */
export const DIRECTOR_MODE_PRESENTATION: ModePresentation = {
  mode: "director",
  key: "director",
  composerLabel: "🎬 director",
  menuLabel: "Director",
  tone: "info",
  order: 4,
  commands: ["director"],
  description: "Switch to Director mode (roadmap, planner, orchestrator)",
};

export function modePresentation(mode: WorkflowMode): ModePresentation {
  if (mode === "director") return DIRECTOR_MODE_PRESENTATION;
  return (
    MODE_PRESENTATION.find((entry) => entry.mode === mode) ??
    MODE_PRESENTATION[0]!
  );
}


// ── Persisted state codec ────────────────────────────────────────────

/**
 * The durable part of the `workflow` custom entry this module understands.
 * Other fields (todos, handoff correlation, …) are owned by their features.
 */
export type OrchestratorView = "auto" | "parent" | "child";

export interface WorkflowStateFields {
  mode: WorkflowMode;
  /** Legacy mirrors, still written for older readers. */
  enabled: boolean;
  executing: boolean;
  toolsBeforePlanMode?: string[];
  planFile?: string;
  todos?: TodoItem[];
  /**
   * Which TODO panel the pinned widget shows while Orchestrator runs. Decoded
   * here or it silently resets to `auto` on every reload.
   */
  orchestratorView?: OrchestratorView;
  /** Director authoring intent: `/director` entered Plan mode for a roadmap. */
  directorIntent?: boolean;
  /** The durable Director run record (validated by `restoreDirectorRun`). */
  directorRun?: unknown;
}

export interface DecodedWorkflowEntry {
  mode: WorkflowMode;
  /** The entry used the pre-`mode` `enabled`/`executing` booleans. */
  legacy: boolean;
  toolsBeforePlanMode?: string[];
  planFile?: string;
  orchestratorView?: OrchestratorView;
  /**
   * Present when the entry carried a boolean — `false` included. Absent keeps
   * the value restored from an earlier entry (a legacy entry cannot clear it).
   */
  directorIntent?: boolean;
  directorRun?: unknown;
  /**
   * The entry carried an explicit `null` for `directorRun`: a durable CLEAR
   * marker that must reset a run restored from an earlier entry.
   */
  directorRunCleared?: true;
}

/**
 * Decodes one persisted entry.
 *
 * `previous` carries the mode restored from an earlier entry: a legacy entry
 * with neither boolean must NOT reset the mode (that was the pre-fix behaviour
 * and would lose a plan/build selection on resume).
 *
 * Returns `undefined` for a non-object payload, so a corrupt entry is skipped
 * rather than clearing state.
 */
export function decodeWorkflowEntry(
  data: unknown,
  previous: WorkflowMode = null,
): DecodedWorkflowEntry | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;

  let mode: WorkflowMode;
  let legacy = false;
  // The canonical shape is identified by the PRESENCE of `mode`, including
  // `mode: null` for Default. Checking the value's type instead would classify
  // our own `{mode: null}` output as legacy and mislabel it.
  if ("mode" in record) {
    // An unknown string is a newer mode this build does not understand: treat
    // it as Default rather than crashing or guessing. Orchestrator is the
    // current opt-in mode; older readers still see Default.
    mode =
      record.mode === "plan"
        ? "plan"
        : record.mode === "build"
          ? "build"
          : record.mode === "orchestrator"
            ? "orchestrator"
            : record.mode === "director"
              ? "director"
              : null;
  } else if (typeof record.enabled === "boolean" || typeof record.executing === "boolean") {
    legacy = true;
    if (record.enabled === true) mode = "plan";
    else if (record.executing === true) mode = "build";
    else mode = previous;
  } else {
    mode = previous;
  }

  const toolsBeforePlanMode = Array.isArray(record.toolsBeforePlanMode)
    ? record.toolsBeforePlanMode.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  const planFile =
    typeof record.planFile === "string" && record.planFile.length > 0
      ? record.planFile
      : undefined;

  const orchestratorView =
    record.orchestratorView === "child" ||
    record.orchestratorView === "parent" ||
    record.orchestratorView === "auto"
      ? record.orchestratorView
      : undefined;
  // Tri-state: a PRESENT boolean is authoritative (`false` clears an earlier
  // intent); absent leaves an earlier entry's value alone.
  const directorIntent =
    typeof record.directorIntent === "boolean"
      ? record.directorIntent
      : undefined;
  // `persistState` always writes `directorRun: run ?? null`, so an explicit
  // `null` is the durable clear marker for "no bound run".
  const directorRunCleared =
    "directorRun" in record && record.directorRun === null
      ? (true as const)
      : undefined;
  const directorRun =
    record.directorRun !== null &&
    typeof record.directorRun === "object" &&
    !Array.isArray(record.directorRun)
      ? record.directorRun
      : undefined;

  return {
    mode,
    legacy,
    ...(toolsBeforePlanMode === undefined ? {} : { toolsBeforePlanMode }),
    ...(planFile === undefined ? {} : { planFile }),
    ...(orchestratorView === undefined ? {} : { orchestratorView }),
    ...(directorIntent === undefined ? {} : { directorIntent }),
    ...(directorRun === undefined ? {} : { directorRun }),
    ...(directorRunCleared === undefined ? {} : { directorRunCleared }),
  };
}

/**
 * The fields written on every persist. `enabled`/`executing` are kept for
 * readers written before the `mode` field existed; they are derived, never
 * authoritative.
 */
export function encodeWorkflowMode(
  mode: WorkflowMode,
  orchestratorView?: OrchestratorView,
): Pick<WorkflowStateFields, "mode" | "enabled" | "executing"> &
  Partial<Pick<WorkflowStateFields, "orchestratorView">> {
  return {
    mode,
    enabled: mode === "plan",
    executing: mode === "build",
    ...(orchestratorView === undefined ? {} : { orchestratorView }),
  };
}
