/**
 * Workflow Extension — pure composer projection for an Orchestrator root.
 *
 * The root session is the only user-facing conversation. The owned Build child
 * is a separate AgentSession, so the composer shows two independent facts:
 * what the ROOT is doing (ready/working/interrupted/failed) and the separate
 * execution/work state (Builder running/paused/aborted, report ready, hold,
 * stop). Esc ownership belongs to the child/run transition and never changes
 * just because the root is busy or because a spinner is drawn.
 */

import type {
  OrchestratorChildPhase,
  OrchestratorChildState,
} from "./orchestrator-child-controller.ts";
import {
  orchestratorChildLive,
  orchestratorChildReported,
} from "./orchestrator-child-controller.ts";
import {
  composeRootComposerActivity,
  normalizeRootActivity,
  type ComposerWorkFacts,
  type RootActivityInput,
} from "./composer-activity.ts";
import {
  providerLocalControlLine,
  providerUnavailableLine,
} from "./provider-health.ts";

export type OrchestratorEscAction = "pause" | "swallow" | "pass";

export interface OrchestratorActivityInput {
  /** Durable run phase, when a run is bound. */
  runPhase?: string;
  blockedReason?: string;
  /** Persisted stop-intent state, when a stop is in flight or unresolved. */
  stopIntentState?: "pending_drain" | "reconciliation_required";
  /** Raw unrecognized persisted phase, when the record could not be read. */
  phaseUnsupported?: string;
  /** The first row on a durable hold, when no child owns it. */
  heldRowRef?: string;
  /**
   * Live child snapshot; `undefined` when no child owns execution.
   *
   * Deliberately narrow: phase plus the transient flags the copy needs. The
   * border must not have access to the tool label or the row counters.
   */
  child?:
    | (Pick<OrchestratorChildState, "phase" | "pausePending" | "retrying"> & {
        lastError?: string;
      })
    | undefined;
  /** A forwarded child permission dialog is waiting for the user. */
  awaitingDialog?: boolean;
  /** The focused Workflow editor can route Esc. */
  escAvailable?: boolean;
  /**
   * The snapshot belongs to the current run/attempt. A stale callback from a
   * previous child must never present Working.
   */
  owned?: boolean;
  /** Current root-session activity (the user-facing Orchestrator turn). */
  rootActivity?: RootActivityInput;
  /** Legacy boolean form kept for callers that only know busy/not-busy. */
  parentWorking?: boolean;
  /** Bounded provider outage facts shared from the outage health record. */
  providerOutage?: {
    status?: number;
    kind?: string;
    route?: string;
    shared: boolean;
    rowRef?: string;
    roundsUsed?: number;
    roundsMax?: number;
    lastProductiveRound?: number;
  };
}

export interface OrchestratorActivity {
  /** Wide, unstyled border line (theme applied by the editor). */
  line: string;
  /** Hint-free border line for narrow terminals. */
  compact: string;
  /** True while the root or the child is visibly working (drives spinner). */
  busy: boolean;
  /** True only for a warm paused child. */
  paused: boolean;
  /** How the focused composer must treat Esc. */
  esc: OrchestratorEscAction;
}

const PAUSE_CMD = "/orchestrator pause (Pause run)";
const PAUSE_HINT_ESC = "ESC or /orchestrator pause (Pause run)";
const PAUSE_COMPACT_ESC = "ESC to pause run";
const PAUSE_COMPACT_CMD = "/orchestrator pause";
const RESUME_CMD = "Resume run (/orchestrator resume)";
const ABORT_CMD = "/orchestrator abort to stop";
const FRESH_CMD = "/orchestrator retry starts a fresh child";

function childLive(phase: OrchestratorChildPhase | undefined): boolean {
  return orchestratorChildLive(phase);
}

/** Decide what Esc means for the focused composer. */
export function orchestratorEscAction(
  input: OrchestratorActivityInput,
): OrchestratorEscAction {
  if (input.owned === false) return "pass";
  const phase = input.child?.phase;
  if (orchestratorChildReported(phase)) return "swallow";
  if (!childLive(phase)) return "pass";
  if (phase === "starting" || phase === "running") {
    if (input.awaitingDialog === true) return "swallow";
    return "pause";
  }
  // paused (including the pause-pending window), settling and reported all
  // consume Esc: a repeat press must never become an implicit resume, continue
  // or abort.
  return "swallow";
}

function rootFor(input: OrchestratorActivityInput): RootActivityInput {
  if (input.rootActivity !== undefined) return input.rootActivity;
  return input.parentWorking === true ? "working" : "ready";
}

export function orchestratorBlockedLabel(reason: string): string {
  return /^\s*aborted\b/i.test(reason) ? "Builder aborted" : "Builder blocked";
}

/** Project the current root/run/child onto the composer. */
export function orchestratorActivity(
  input: OrchestratorActivityInput,
): OrchestratorActivity | undefined {
  if (input.owned === false) return undefined;
  const child = input.child;
  const phase = child?.phase;
  const escAvailable = input.escAvailable === true;
  const pauseHint = escAvailable ? PAUSE_HINT_ESC : PAUSE_CMD;
  const pauseCompact = escAvailable ? PAUSE_COMPACT_ESC : PAUSE_COMPACT_CMD;
  const esc = orchestratorEscAction(input);
  const tail: Omit<ComposerWorkFacts, "state" | "compact" | "esc"> = {};

  const root = rootFor(input) ?? "ready";
  const rootStatus = typeof root === "string" ? root : root.status;
  const compose = (work: ComposerWorkFacts): OrchestratorActivity => {
    const composed = composeRootComposerActivity({
      actor: "Orchestrator",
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

  // Shared route exhaustion is a local outage state, not Working and not a
  // user pause. It remains visible until a successful request clears it.
  const outage = input.providerOutage;
  if (outage && outage.shared && rootStatus !== "working") {
    const liveChild = child !== undefined && childLive(phase);
    const outageLine = providerUnavailableLine({
      ...(outage.status === undefined ? {} : { status: outage.status }),
      ...(outage.kind === undefined ? {} : { kind: outage.kind as never }),
      ...(outage.rowRef === undefined ? {} : { rowRef: outage.rowRef }),
      childRunning: liveChild,
      shared: true,
    });
    const local = providerLocalControlLine({
      ...(outage.route === undefined ? {} : { route: outage.route }),
      ...(outage.roundsUsed === undefined ? {} : { roundsUsed: outage.roundsUsed }),
      ...(outage.roundsMax === undefined ? {} : { roundsMax: outage.roundsMax }),
      ...(outage.lastProductiveRound === undefined
        ? {}
        : { lastProductiveRound: outage.lastProductiveRound }),
    });
    return {
      line: `${outageLine} · ${local}`,
      compact: outageLine,
      busy: false,
      paused: false,
      esc: "pass",
    };
  }

  // A stop is never rendered as successful/idle/cancelled until proved.
  if (
    input.runPhase === "stopping" ||
    input.phaseUnsupported !== undefined ||
    (input.runPhase === "interrupted" &&
      input.stopIntentState === "reconciliation_required")
  ) {
    const live = child !== undefined && childLive(child.phase);
    return compose({
      state: live ? "Stop pending · draining Builder" : "Stop pending · reconciliation required",
      compact: "Stop pending",
      guidance: live
        ? `/orchestrator status${escAvailable ? " · ESC follows the host" : ""}`
        : "/orchestrator stop rechecks the same intent · /orchestrator status",
      rootVerb: "answering",
      paused: false,
      executionBusy: false,
      esc: "swallow",
    });
  }

  if (child && orchestratorChildReported(phase)) {
    return compose({
      state: "Report ready",
      compact: "Report ready",
      guidance: `warm child retained · ${RESUME_CMD} · ${FRESH_CMD}`,
      paused: false,
      executionBusy: false,
      esc: "swallow",
    });
  }

  if (child && childLive(phase)) {
    if (phase === "starting") {
      return compose({
        state: "Builder starting",
        compact: "Builder starting",
        readyLead: "Builder starting",
        guidance: `${pauseHint} · ${ABORT_CMD}`,
        paused: false,
        executionBusy: true,
        esc,
      });
    }
    if (phase === "running") {
      if (input.awaitingDialog === true) {
        return compose({
          state: "Builder waiting",
          compact: "Builder waiting",
          readyLead: "Builder waiting",
          guidance: `answer the dialog · ${ABORT_CMD}`,
          paused: false,
          executionBusy: false,
          esc: "swallow",
        });
      }
      if (child.retrying === true) {
        return compose({
          state: "Builder retrying…",
          compact: "Builder retrying…",
          readyLead: "Builder retrying…",
          readyLeadCompact: "Builder retrying…",
          guidance: `${pauseHint} · ${ABORT_CMD}`,
          paused: false,
          executionBusy: true,
          esc: "pause",
        });
      }
      return compose({
        state: "Builder running",
        compact: "Builder running",
        readyLead: "Builder working",
        readyLeadCompact: "Builder working",
        guidance: `${pauseHint} · ${ABORT_CMD}`,
        paused: false,
        executionBusy: true,
        esc: "pause",
      });
    }
    if (phase === "paused") {
      if (child.pausePending === true) {
        return compose({
          state: "Builder pausing…",
          compact: "Builder pausing…",
          readyLead: "Builder pausing…",
          guidance: ABORT_CMD,
          paused: false,
          executionBusy: false,
          esc: "swallow",
        });
      }
      return compose({
        state: "Builder paused",
        compact: "Builder paused",
        guidance: `${RESUME_CMD} · ${ABORT_CMD}`,
        paused: true,
        executionBusy: false,
        esc: "swallow",
      });
    }
    // settling / verifying
    return compose({
      state: "Builder verifying",
      compact: "Builder verifying",
      readyLead: "Builder verifying",
      guidance: ABORT_CMD,
      paused: false,
      executionBusy: false,
      esc: "swallow",
    });
  }

  // No live child. Recovery states are guidance, not a Working claim.
  if (input.heldRowRef) {
    return compose({
      state: `Row ${input.heldRowRef} held`,
      compact: `Row ${input.heldRowRef} held`,
      guidance: "recheck with orchestrator_resume_row when verified · /orchestrator status",
      paused: false,
      executionBusy: false,
      esc: "pass",
    });
  }
  if (input.blockedReason) {
    const label = orchestratorBlockedLabel(input.blockedReason);
    const reason = input.blockedReason.replace(/\s+/g, " ").trim().slice(0, 120);
    if (label === "Builder aborted") {
      return compose({
        state: label,
        compact: label,
        guidance: "ask me to continue · /orchestrator status",
        paused: false,
        executionBusy: false,
        esc: "pass",
      });
    }
    return compose({
      state: `${label}${reason ? ` — ${reason}` : ""}`,
      compact: label,
      guidance: "ask me to continue · /orchestrator status",
      paused: false,
      executionBusy: false,
      esc: "pass",
    });
  }
  if (input.runPhase === "paused") {
    return compose({
      state: "Run paused",
      compact: "Run paused",
      guidance: `prompts still reach the parent · Resume run (/orchestrator resume) · ${FRESH_CMD} · /orchestrator status`,
      paused: false,
      executionBusy: false,
      esc: "pass",
    });
  }
  void tail;
  void normalizeRootActivity;
  return undefined;
}
