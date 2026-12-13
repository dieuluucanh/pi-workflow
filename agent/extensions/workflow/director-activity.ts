/**
 * Workflow Extension — pure composer projection for the Director root.
 *
 * The Director's direct child is a separate Workflow session, so the root
 * composer must project its own activity line. This module decides text and
 * Esc ownership only; the editor owns rendering and the host wiring owns the
 * lifecycle. It mirrors `orchestrator-activity.ts` so both modes share one
 * composer seam.
 *
 * Esc rules:
 *   - an active child turn (`starting`/`running`) or a pending question can be
 *     paused, so Esc requests the Director-wide pause;
 *   - a retained/held child (`paused`, `plan_ready`, `run_end`) swallows Esc so
 *     a repeat press can never become a resume/continue/abort;
 *   - a failed/timed-out/disposed child passes Esc to the host;
 *   - while the durable run is paused, Esc is swallowed (use `/director resume`).
 */

import type { DirectorChildPhase } from "./director-child-controller.ts";
import type { WorkflowMode } from "./workflow-mode.ts";

export type DirectorEscAction = "pause" | "swallow" | "pass";

export interface DirectorActivityInput {
  /** Durable run phase, when a run is bound. */
  runPhase?: string;
  /** The live direct child phase, when one is bound. */
  childPhase?: DirectorChildPhase;
  /** The focused Workflow editor can route Esc. */
  escAvailable?: boolean;
  /** The snapshot belongs to the current run/child. */
  owned?: boolean;
}

export interface DirectorActivity {
  /** Wide, unstyled border line (theme applied by the editor). */
  line: string;
  /** Hint-free border line for narrow terminals. */
  compact: string;
  /** True while the child is doing work (drives the spinner). */
  busy: boolean;
  /** True only for a warm paused/holding child. */
  paused: boolean;
  /** How the focused composer must treat Esc. */
  esc: DirectorEscAction;
}

const STATUS_CMD = "/director status";
const RESUME_CMD = "/director resume to continue";

/** Which pause route owns a consumed composer Esc. */
export function composerPauseOwner(
  mode: WorkflowMode,
): "director" | "orchestrator" | "none" {
  if (mode === "director") return "director";
  if (mode === "orchestrator") return "orchestrator";
  return "none";
}

/** Project the current run/child onto the Director root composer. */
export function directorActivity(
  input: DirectorActivityInput,
): DirectorActivity | undefined {
  if (input.owned === false) return undefined;
  const escAvailable = input.escAvailable === true;
  const pauseHint = escAvailable ? "ESC or /director pause" : "/director pause";
  const pauseCompact = escAvailable ? "ESC to pause" : "/director pause";

  // The durable Director-wide pause wins over any child phase: resume is the
  // only route, and Esc must not abort the root turn.
  if (input.runPhase === "paused") {
    return {
      line: `Paused · ${RESUME_CMD} · ${STATUS_CMD}`,
      compact: "Paused · /director resume",
      busy: false,
      paused: true,
      esc: "swallow",
    };
  }

  const phase = input.childPhase;
  switch (phase) {
    case "starting":
      return {
        line: `Starting… · ${pauseHint} · ${STATUS_CMD}`,
        compact: "Starting…",
        busy: true,
        paused: false,
        esc: "pause",
      };
    case "running":
      return {
        line: `Working · ${pauseHint} · ${STATUS_CMD}`,
        compact: `Working · ${pauseCompact}`,
        busy: true,
        paused: false,
        esc: "pause",
      };
    case "paused":
      return {
        line: `Paused · ${RESUME_CMD} · ${STATUS_CMD}`,
        compact: "Paused · /director resume",
        busy: false,
        paused: true,
        esc: "swallow",
      };
    case "question_pending":
      // A pending question owns no turn, but the pause is legal and preserves
      // the question, so Esc must not fall through to the host abort.
      return {
        line: `Question pending · ${pauseHint} · answer with director_answer`,
        compact: `Question pending · ${pauseCompact}`,
        busy: false,
        paused: false,
        esc: "pause",
      };
    case "plan_ready":
      return {
        line: `Plan ready · /director delegate-review or /director retry · ${STATUS_CMD}`,
        compact: "Plan ready · delegate-review|retry",
        busy: false,
        paused: false,
        esc: "swallow",
      };
    case "run_end":
      return {
        line: `Report ready · /director retry · ${STATUS_CMD}`,
        compact: "Report ready · /director retry",
        busy: false,
        paused: false,
        esc: "swallow",
      };
    case "failed":
      return {
        line: `Failed · /director resume to continue · /director retry for a fresh attempt · ${STATUS_CMD}`,
        compact: "Failed · /director resume|retry",
        busy: false,
        paused: false,
        esc: "pass",
      };
    case "timeout":
      return {
        line: `Timed out · /director retry or /director abort · ${STATUS_CMD}`,
        compact: "Timed out · /director retry",
        busy: false,
        paused: false,
        esc: "pass",
      };
    default:
      // idle/disposed/undefined: no Director surface owns the composer.
      return undefined;
  }
}
