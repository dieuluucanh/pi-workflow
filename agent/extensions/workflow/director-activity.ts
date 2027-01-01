/**
 * Workflow Extension — pure composer projection for the Director root.
 *
 * Mirrors `orchestrator-activity.ts`: the Director root's own activity is shown
 * first, while the direct child/tree state stays independent. Esc ownership
 * follows the child/run transition and is not coupled to the spinner choice.
 */

import type { DirectorChildPhase } from "./director-child-controller.ts";
import type { WorkflowMode } from "./workflow-mode.ts";
import {
  composeRootComposerActivity,
  type ComposerWorkFacts,
  type RootActivityInput,
} from "./composer-activity.ts";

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
  /** Current root-session activity (the user-facing Director turn). */
  rootActivity?: RootActivityInput;
  /** Legacy boolean form kept for callers that only know busy/not-busy. */
  parentWorking?: boolean;
}

export interface DirectorActivity {
  /** Wide, unstyled border line (theme applied by the editor). */
  line: string;
  /** Hint-free border line for narrow terminals. */
  compact: string;
  /** True while the root or the child is visibly working (drives spinner). */
  busy: boolean;
  /** True only for a warm paused/holding child or run pause. */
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

/** Project the current root/run/child onto the Director root composer. */
export function directorActivity(
  input: DirectorActivityInput,
): DirectorActivity | undefined {
  if (input.owned === false) return undefined;
  const escAvailable = input.escAvailable === true;
  const pauseHint = escAvailable ? "ESC or /director pause" : "/director pause";
  const pauseCompact = escAvailable ? "ESC to pause" : "/director pause";
  const root: RootActivityInput =
    input.rootActivity !== undefined
      ? input.rootActivity
      : input.parentWorking === true
        ? "working"
        : "ready";
  const compose = (work: ComposerWorkFacts): DirectorActivity => {
    const composed = composeRootComposerActivity({
      actor: "Director",
      root,
      work,
    });
    return {
      line: composed.line,
      compact: composed.compact,
      busy: composed.busy,
      paused: composed.paused,
      esc: composed.esc,
    };
  };

  // The durable Director-wide pause wins over any child phase: resume is the
  // only route, and Esc must not abort the root turn.
  if (input.runPhase === "paused") {
    return compose({
      state: "Run paused",
      compact: "Run paused",
      guidance: `${RESUME_CMD} · ${STATUS_CMD}`,
      paused: true,
      executionBusy: false,
      esc: "swallow",
    });
  }

  const phase = input.childPhase;
  switch (phase) {
    case "starting":
      return compose({
        state: "Child starting",
        compact: "Child starting",
        readyLead: "Child starting",
        guidance: `${pauseHint} · ${STATUS_CMD}`,
        paused: false,
        executionBusy: true,
        esc: "pause",
      });
    case "running":
      return compose({
        state: "Child running",
        compact: "Child running",
        readyLead: "Child working",
        readyLeadCompact: "Child working",
        guidance: `${pauseHint} · ${STATUS_CMD}`,
        paused: false,
        executionBusy: true,
        esc: "pause",
      });
    case "paused":
      return compose({
        state: "Child paused",
        compact: "Child paused",
        guidance: `${RESUME_CMD} · ${STATUS_CMD}`,
        paused: true,
        executionBusy: false,
        esc: "swallow",
      });
    case "question_pending":
      // A pending question owns no turn, but the pause is legal and preserves
      // the question, so Esc must not fall through to the host abort.
      return compose({
        state: "Question pending",
        compact: "Question pending",
        readyLead: "Question pending",
        guidance: `${pauseHint} · answer with director_answer`,
        paused: false,
        executionBusy: false,
        esc: "pause",
      });
    case "plan_ready":
      return compose({
        state: "Plan ready",
        compact: "Plan ready",
        guidance: `/director delegate-review or /director retry · ${STATUS_CMD}`,
        paused: false,
        executionBusy: false,
        esc: "swallow",
      });
    case "run_end":
      return compose({
        state: "Report ready",
        compact: "Report ready",
        guidance: `/director retry · ${STATUS_CMD}`,
        paused: false,
        executionBusy: false,
        esc: "swallow",
      });
    case "failed":
      return compose({
        state: "Child failed",
        compact: "Child failed",
        readyLead: "Child failed",
        guidance: `/director resume to continue · /director retry for a fresh attempt · ${STATUS_CMD}`,
        paused: false,
        executionBusy: false,
        esc: "pass",
      });
    case "timeout":
      return compose({
        state: "Child timed out",
        compact: "Child timed out",
        readyLead: "Child timed out",
        guidance: `/director retry or /director abort · ${STATUS_CMD}`,
        paused: false,
        executionBusy: false,
        esc: "pass",
      });
    default:
      // idle/disposed/undefined: no Director surface owns the composer.
      void pauseCompact;
      return undefined;
  }
}
