/**
 * Workflow footer segments (2026-10-31 UI plan, step 10).
 *
 * The extension used to publish one long `workflow` status containing the mode,
 * progress, profile/role, commit/write policy and review text. Desktop hosts can
 * only lay an arbitrary status string out as one column, and terminal Pi wraps
 * the same line less efficiently. This module builds short, stable segments so
 * each can be its own footer column.
 *
 * `workflow` stays the mode/progress string: it is what the Desktop parser
 * (`src/shared/workflow-mode.ts`) and existing terminal Pi users already know.
 * The other keys are additive.
 */

import type {
  ChildModelRef,
  ChildRuntimeStats,
} from "./child-stats.ts";
import {
  childPhaseWord,
  formatChildStatusLine,
  modelRefFromLabel,
  sanitizeStatLine,
} from "./child-stats.ts";
import { orchestratorChildOwned } from "./orchestrator-child-controller.ts";
import { orchestratorBlockedLabel } from "./orchestrator-activity.ts";
import type { OrchestratorChildPhase } from "./orchestrator-child-controller.ts";
import { DIRECTOR_MODE_PRESENTATION } from "./workflow-mode.ts";

export const WORKFLOW_STATUS_KEYS = {
  mode: "workflow",
  profile: "workflow-profile",
  policy: "workflow-policy",
  review: "workflow-review",
  todos: "workflow-todos",
  orchestrator: "workflow-orchestrator",
  director: "workflow-director",
} as const;

export interface WorkflowStatusInput {
  mode: "build" | "plan" | "orchestrator" | "director" | null;
  /**
   * The exclusive Review turn. `running|paused|handoff` replaces the author
   * mode in the segment; `transition` is internal and renders as running.
   */
  reviewPhase?: "idle" | "running" | "paused" | "handoff" | "transition" | null;
  /**
   * A pending plan handoff that did not come from a reviewer. Rendered as a
   * sub-state of the active mode (e.g. `⏸ plan — handoff pending`), never as
   * Review: Review Mode off must not look like Review.
   */
  handoffPending?: boolean;
  done: number;
  total: number;
  stale?: boolean;
  profileLabel?: string;
  roleLabel?: string;
  commitMode: string;
  /** Only Default mode has a write policy; null/undefined omits it. */
  writeMode?: string | null;
  /** Shared read/write/commit folder scope; null/undefined omits it. */
  folderMode?: string | null;
  /**
   * The saved handoff execution RECOMMENDATION. Visible so the user knows what
   * the next chooser will suggest; it never executes anything by itself.
   */
  handoffDestination?: "orchestrator" | "build" | "director";
  /**
   * Which handoff stage is active: a plan review awaiting a decision, an
   * approved plan awaiting its execution choice, or a route being applied.
   */
  handoffStage?: "review-pending" | "approved" | "routing";
  /** Orchestrator run state, when one is bound to this session. */
  orchestration?: {
    phase: string;
    blockedReason?: string;
    nextTaskId?: string;
    child?: {
      ref: string;
      total: number;
      /**
       * The child's authoritative phase. These display surfaces never accept an
       * arbitrary string: an unknown phase must be resolved at the controller
       * boundary, not silently treated as owned/reported here.
       */
      phase: OrchestratorChildPhase;
      /**
       * A pause request is still settling. The line says `pausing`, never a
       * premature `paused`.
       */
      pausePending?: boolean;
      /** Provider backoff: the line says `retrying`, not `running`. */
      retrying?: boolean;
      /** Launch/live model label (`provider/id`), kept for older readers. */
      model?: string;
      /** The structured model ref, when the child can report one. */
      modelRef?: ChildModelRef;
      /** Context usage and cumulative tokens, when observable. */
      stats?: ChildRuntimeStats;
      thinking?: string;
      /** Elapsed ACTIVE time; the caller freezes it on pause. */
      elapsedMs?: number;
      lastTool?: string;
      todoDone?: number;
      todoTotal?: number;
    };
    view?: "auto" | "parent" | "child";
    /** Local provider outage facts shared with the composer/root view. */
    providerOutage?: {
      line: string;
      local: string;
    };
  };
  /** Director run state, when one is bound to this session. */
  director?: {
    phase: string;
    currentRef?: string;
    total: number;
    accepted: number;
    skipped: number;
    failed: number;
    /** Derived at read time: a durable failed row with no live child. */
    blocked?: boolean;
    /** True while an owned descendant (Build/Orchestrator) is still active. */
    activeDescendants?: boolean;
    /** The exact operator verb, e.g. `/director retry`. */
    nextAction?: string;
  };
}

export interface WorkflowStatusSegments {
  mode: string;
  profile: string;
  policy: string;
  /** Empty unless an orchestrator run/decision is worth surfacing. */
  orchestrator: string;
  /** Present only while a Director run is bound. */
  director?: string;
}

/**
 * The Orchestrator footer segment. View-aware on purpose:
 *
 *   - `parent`  → the run's own state (phase/next) plus a one-glance child
 *     phase hint (`child running`), never a row counter;
 *   - `child` / live `auto` → the child's own telemetry line (model, context,
 *     tokens, elapsed) that the composer border deliberately does not show;
 *   - no child → the run line (historical behaviour).
 *
 * Progress (`Builder n/m`, `n/m todos`) belongs to the pinned TODO pane, so it
 * never appears here. Always exactly one line: the child formatter sanitizes
 * control characters, and the blocked reason is clipped.
 */
export function buildOrchestrationSegment(
  orchestration: WorkflowStatusInput["orchestration"],
): string {
  if (!orchestration) return "";
  if (orchestration.providerOutage) {
    return [orchestration.providerOutage.line, orchestration.providerOutage.local]
      .map((part) => sanitizeStatLine(part).slice(0, 180))
      .filter(Boolean)
      .join(" · ");
  }
  const blocked = orchestration.blockedReason
    ? `${orchestratorBlockedLabel(orchestration.blockedReason)}: ${sanitizeStatLine(
        orchestration.blockedReason,
      )
        .replace(/^Aborted:\s*/i, "")
        .slice(0, 120)}`
    : "";
  const runLine =
    `run ${orchestration.phase}` +
    (orchestration.nextTaskId ? ` · next ${orchestration.nextTaskId}` : "");
  const child = orchestration.child;
  if (!child) {
    return [runLine, blocked].filter(Boolean).join(" · ");
  }
  const live = orchestratorChildOwned(child.phase);
  const view = orchestration.view ?? "auto";
  // A parent view stays about the RUN; the child is a one-glance hint. `auto`
  // and `child` show the child's own telemetry (the whole point of the toggle).
  const showChild = live && (view === "child" || view === "auto");
  if (!showChild) {
    const hint = `child ${childPhaseWord(child)}`;
    return [runLine, hint, blocked].filter(Boolean).join(" · ");
  }
  const model =
    child.modelRef ?? (child.model ? modelRefFromLabel(child.model) : undefined);
  const line = formatChildStatusLine({
    phase: child.phase,
    ...(child.pausePending === undefined
      ? {}
      : { pausePending: child.pausePending }),
    ...(child.retrying === undefined ? {} : { retrying: child.retrying }),
    ...(model ? { model } : {}),
    ...(child.stats ? { stats: child.stats } : {}),
    ...(child.elapsedMs === undefined ? {} : { elapsedMs: child.elapsedMs }),
  });
  return [line, blocked].filter(Boolean).join(" · ");
}

/** Split an older `provider/id` label into a structured ref. */

/** The Director footer segment: phase, current milestone, settle counts. */
export function buildDirectorSegment(
  director: WorkflowStatusInput["director"],
): string {
  if (!director) return "";
  // A blocked run must not keep saying `running`: the durable row is failed
  // and no child is live. The verb is part of the segment so the footer names
  // the recovery action instead of only the symptom.
  // A durable pause must never read as "nothing is happening" while the
  // nested tree is executing. The root keeps the pause fact but names the
  // live child instead of claiming a stopped run.
  const phase = director.blocked
    ? "interrupted"
    : director.activeDescendants === true && director.phase === "paused"
      ? "working"
      : director.phase;
  const parts = [`🎬 ${phase}`];
  if (director.activeDescendants === true && director.phase === "paused") {
    parts.push("child running");
  }
  if (director.currentRef) parts.push(`milestone ${director.currentRef}`);
  parts.push(`${director.accepted}/${director.total} accepted`);
  if (director.skipped > 0) parts.push(`${director.skipped} skipped`);
  if (director.failed > 0) parts.push(`${director.failed} failed`);
  if (director.blocked && director.nextAction) parts.push(director.nextAction);
  return parts.join(" · ");
}

export function buildWorkflowStatusSegments(
  input: WorkflowStatusInput,
): WorkflowStatusSegments {
  const done = Number.isFinite(input.done) ? Math.max(0, input.done) : 0;
  const total = Number.isFinite(input.total) ? Math.max(0, input.total) : 0;
  const stale = input.stale ? " ⚠" : "";
  const profile = [input.profileLabel ?? "", input.roleLabel ?? ""]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" | ");
  const policy =
    `commits:${input.commitMode}` +
    (input.writeMode ? ` · writes:${input.writeMode}` : "") +
    (input.folderMode ? ` · folders:${input.folderMode}` : "");

  let mode: string;
  const phase = input.reviewPhase ?? "idle";
  if (phase !== "idle") {
    // The mode segment is deliberately free of `n/m` and pass details: the
    // Desktop's progress parser must not read review progress as plan steps.
    const base =
      phase === "paused"
        ? "🔍 review — paused"
        : phase === "handoff"
          ? "🔍 review — awaiting decision"
          : "🔍 review";
    mode = base;
  } else {
    let base: string;
    if (input.mode === "build") {
      base = total > 0 ? `▶ build ${done}/${total}${stale}` : `▶ build${stale}`;
    } else if (input.mode === "plan") {
      base = total > 0 ? `⏸ plan ${done}/${total}${stale}` : `⏸ plan${stale}`;
    } else if (input.mode === "orchestrator") {
      base =
        total > 0
          ? `🧭 orchestrator ${done}/${total}${stale}`
          : `🧭 orchestrator${stale}`;
    } else if (input.mode === "director") {
      const label = DIRECTOR_MODE_PRESENTATION.composerLabel;
      base = total > 0 ? `${label} ${done}/${total}${stale}` : `${label}${stale}`;
    } else if (total > 0) {
      // The default mode must stay parseable by the Desktop badge decoder.
      base = `◦ ${done}/${total}${stale}`;
    } else {
      base = `◦ commits:${input.commitMode}${stale}`;
    }
    const stageSuffix =
      input.handoffStage === "approved"
        ? " — execution choice pending"
        : input.handoffStage === "routing"
          ? " — applying execution"
          : input.handoffPending || input.handoffStage === "review-pending"
            ? " — handoff pending"
            : "";
    mode = `${base}${stageSuffix}`;
  }

  const orchestrator = buildOrchestrationSegment(input.orchestration);
  const director = buildDirectorSegment(input.director);

  return {
    mode,
    profile,
    policy,
    orchestrator,
    ...(director ? { director } : {}),
  };
}

/** Sets a status only while it has text; `undefined` removes a stale key. */
export function setWorkflowStatus(
  ui: { setStatus?: (key: string, text: string | undefined) => void },
  key: string,
  text: string,
): void {
  ui.setStatus?.(key, text.length > 0 ? text : undefined);
}

/**
 * Sets a string-line widget only while it has lines; `[]` removes it.
 *
 * String lines (never a component factory) keep the widget portable: Terminal's
 * `setExtensionWidget` renders them directly, and Desktop's UI port hands arrays
 * to its native widget strip. `undefined` (not an empty array) is what actually
 * unmounts it.
 */
export function setWorkflowWidget(
  ui:
    | {
        setWidget?: (
          key: string,
          lines: string[] | undefined,
          options?: { placement?: "aboveEditor" | "belowEditor" },
        ) => void;
      }
    | undefined,
  key: string,
  lines: readonly string[],
  options?: { placement?: "aboveEditor" | "belowEditor" },
): void {
  ui?.setWidget?.(key, lines.length > 0 ? [...lines] : undefined, options);
}
