/**
 * Workflow Extension — Orchestrator child transcript UI.
 *
 * The child is in-process, so its visible record is a display-only custom entry
 * stream in the PARENT transcript, exactly like Review Mode. Nothing here enters
 * LLM context and nothing opens a window/tab.
 */

import type { EntryRenderer, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { ReviewLineKind } from "./review.ts";
import {
  createReviewEntryComponent,
  formatReviewTranscriptLines,
} from "./review-ui.ts";
import type { OrchestratorChildState } from "./orchestrator-child-controller.ts";
import {
  formatChildProgress,
  formatChildStatusLine,
  modelRefFromLabel,
} from "./child-stats.ts";

export const ORCHESTRATOR_CHILD_BAND_ENTRY = "workflow-orchestrator-child-band";
export const ORCHESTRATOR_CHILD_TRANSCRIPT_ENTRY =
  "workflow-orchestrator-child-transcript";

export interface OrchestratorChildBandData {
  runId: string;
  taskId: string;
  ref: string;
  total: number;
  phase: "start" | "done" | "failed" | "paused" | "aborted";
  model?: string;
  detail?: string;
}

export interface OrchestratorChildTranscriptData {
  runId: string;
  taskId: string;
  ref: string;
  total: number;
  lines: Array<{ kind: ReviewLineKind; text: string }>;
}

export interface ChildEntryRendererHost {
  registerEntryRenderer<T = unknown>(
    customType: string,
    renderer: EntryRenderer<T>,
  ): void;
}

function colorFor(phase: OrchestratorChildBandData["phase"]): ThemeColor {
  if (phase === "failed" || phase === "aborted") return "error";
  if (phase === "paused") return "warning";
  if (phase === "done") return "success";
  return "accent";
}

/** One readable band line, e.g. `▌ BUILD CHILD 2/7 · task-2 · running`. */
export function formatOrchestratorChildBand(
  data: OrchestratorChildBandData | undefined,
  theme: {
    fg(color: ThemeColor, text: string): string;
    bold(text: string): string;
  },
): string[] {
  if (!data) return [];
  const label =
    data.phase === "start"
      ? "BUILD CHILD"
      : data.phase === "done"
        ? "CHILD DONE"
        : data.phase === "failed"
          ? "CHILD BLOCKED"
          : data.phase === "paused"
            ? "CHILD PAUSED"
            : "CHILD ABORTED";
  const color = colorFor(data.phase);
  const title = theme.fg(color, theme.bold(`▌ ${label}`));
  const bits = [`${data.ref}/${data.total}`, data.taskId];
  if (data.model) bits.push(data.model);
  if (data.detail) bits.push(data.detail.slice(0, 200));
  return [title + theme.fg("muted", `  ${bits.filter(Boolean).join(" · ")}`)];
}

export function formatOrchestratorChildTranscript(
  data: OrchestratorChildTranscriptData | undefined,
  theme: Parameters<typeof formatReviewTranscriptLines>[1],
): string[] {
  return formatReviewTranscriptLines(data?.lines, theme);
}

/**
 * Register once at extension load. Re-registering overwrites, so `/reload` is
 * idempotent (same contract as Review's renderers).
 */
export function registerOrchestratorChildRenderers(
  host: ChildEntryRendererHost,
): void {
  host.registerEntryRenderer<OrchestratorChildBandData>(
    ORCHESTRATOR_CHILD_BAND_ENTRY,
    (entry, _options, theme) =>
      createReviewEntryComponent(
        formatOrchestratorChildBand(entry?.data, theme),
      ),
  );
  host.registerEntryRenderer<OrchestratorChildTranscriptData>(
    ORCHESTRATOR_CHILD_TRANSCRIPT_ENTRY,
    (entry, _options, theme) =>
      createReviewEntryComponent(
        formatOrchestratorChildTranscript(entry?.data, theme),
      ),
  );
}

/**
 * Footer/status text; one bounded, truthful line.
 *
 * Shares `formatChildStatusLine`, so the footer, the pinned panel, the operator
 * text and the host contributions can never disagree about the child's phase,
 * model, context or todos. No options: this is a one-row surface, so the row
 * pointer and the child's own todo counter stay out of it (the pinned TODO pane
 * owns progress). `childPhaseWord` owns `settling → verifying` and
 * `paused + pausePending → pausing`.
 */
export function formatOrchestratorChildStatus(
  state: OrchestratorChildState | undefined,
  now: number = Date.now(),
): string {
  if (!state || state.phase === "idle" || state.phase === "disposed") {
    return "";
  }
  const model =
    state.stats?.model ?? modelRefFromLabel(state.modelLabel);
  const elapsedMs =
    state.startedAt === undefined
      ? undefined
      : Math.max(0, (state.pausedAt ?? now) - state.startedAt);
  return formatChildStatusLine({
    phase: state.phase,
    ...(state.pausePending === undefined
      ? {}
      : { pausePending: state.pausePending }),
    ...(state.retrying === undefined ? {} : { retrying: state.retrying }),
    ...(model ? { model } : {}),
    ...(state.stats ? { stats: state.stats } : {}),
    ...(elapsedMs === undefined ? {} : { elapsedMs }),
  });
}

/**
 * A RELEASED child is `idle` with a task id: the report landed and the session
 * has been released (accept/retry/grace expiry), but its final task-local list
 * is still worth showing. A `reported` child is NOT settled here — it is still
 * owned/warm and the activity surface presents it as `report ready`.
 *
 * Shared by the pinned panel (`childPanelActive`) and the status line so the
 * two surfaces cannot disagree about whether a settle happened.
 */
export function orchestratorChildSettled(
  state: { phase?: string; taskId?: string } | undefined,
): boolean {
  return (
    state?.phase === "idle" &&
    typeof state.taskId === "string" &&
    state.taskId.length > 0
  );
}

/** The compact detail carried by the historical child band (model excluded). */
export function formatOrchestratorChildProgress(
  state: OrchestratorChildState | undefined,
): string {
  if (!state || state.phase === "idle" || state.phase === "disposed") {
    return "";
  }
  return formatChildProgress({
    ...(state.lastTool ? { lastTool: state.lastTool } : {}),
    todoDone: state.todos.filter((item) => item.completed).length,
    todoTotal: state.todos.length,
  });
}
