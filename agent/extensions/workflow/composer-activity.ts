/**
 * Workflow Extension — shared root activity reader and pure composer.
 *
 * The user always talks to the root session. This module keeps the root's own
 * activity separate from the owned Builder/Planner execution state, and turns
 * those two facts into one truthful composer line. It is deliberately pure on
 * the composer side and side-effect free on the reader side; the host owns
 * lifecycle events and repainting.
 */

export type RootActivityStatus = "ready" | "working" | "interrupted" | "failed" | "unavailable";
export type RootActivitySource = "host" | "lifecycle" | "default";

export interface RootActivityState {
  status: RootActivityStatus;
  source: RootActivitySource;
}

/** Mutable transient tracker owned by one root extension instance. */
export interface RootActivityTracker {
  /** Fallback lifecycle proof used only when the host has no usable isIdle. */
  active: boolean;
  /** Last low-level turn outcome, cleared on a new run or settlement. */
  outcome?: "completed" | "aborted" | "error";
  /** Bumped on teardown/rebind so late events from the old generation are ignored. */
  generation: number;
}

export type RootActivityInput =
  | RootActivityStatus
  | RootActivityState
  | undefined;

export interface RootActivityHostContext {
  isIdle?: () => boolean;
  signal?: AbortSignal;
}

export function createRootActivityTracker(): RootActivityTracker {
  return { active: false, generation: 0 };
}

export function noteRootStarted(tracker: RootActivityTracker): void {
  tracker.active = true;
  tracker.outcome = undefined;
}

export function noteRootTurnOutcome(
  tracker: RootActivityTracker,
  outcome: unknown,
): void {
  if (outcome === "aborted" || outcome === "error" || outcome === "completed") {
    tracker.outcome = outcome;
  }
}

export function noteRootSettled(
  tracker: RootActivityTracker,
  _aborted = false,
): void {
  tracker.active = false;
  tracker.outcome = undefined;
}

/** Reset all transient root activity (reload, session switch, teardown). */
export function resetRootActivityTracker(tracker: RootActivityTracker): void {
  tracker.generation += 1;
  tracker.active = false;
  tracker.outcome = undefined;
}

function outcomeStatus(
  outcome: RootActivityTracker["outcome"],
): RootActivityStatus {
  if (outcome === "aborted") return "interrupted";
  if (outcome === "error") return "failed";
  return "working";
}

/**
 * Read the root activity with the host's public signal first. A missing or
 * throwing `isIdle` (or a non-boolean return) falls back to lifecycle start /
 * settlement evidence, never to typed text or queued-message state.
 */
export function readRootActivity(
  ctx: RootActivityHostContext | undefined,
  tracker: RootActivityTracker,
): RootActivityState {
  let idle: boolean | undefined;
  try {
    if (ctx && typeof ctx.isIdle === "function") {
      const value = ctx.isIdle();
      if (typeof value === "boolean") idle = value;
    }
  } catch {
    idle = undefined;
  }

  if (idle === false) {
    return {
      status: outcomeStatus(tracker.outcome),
      source: "host",
    };
  }
  if (idle === true) {
    return { status: "ready", source: "host" };
  }
  // No usable host boolean: use the live abort signal when the public context
  // exposes one, then the explicit lifecycle fallback.
  try {
    if (ctx?.signal && !ctx.signal.aborted) {
      return { status: outcomeStatus(tracker.outcome), source: "lifecycle" };
    }
  } catch {
    /* display-only */
  }
  if (tracker.active) {
    return { status: outcomeStatus(tracker.outcome), source: "lifecycle" };
  }
  return {
    status: tracker.outcome === "aborted"
      ? "interrupted"
      : tracker.outcome === "error"
        ? "failed"
        : "ready",
    source: "default",
  };
}

export function normalizeRootActivity(value: RootActivityInput): RootActivityState {
  if (typeof value === "string") return { status: value, source: "default" };
  if (value && typeof value === "object") return value;
  return { status: "ready", source: "default" };
}

export type RootEscAction = "pause" | "swallow" | "pass";

/** Facts describing the independent execution/work state. */
export interface ComposerWorkFacts {
  /** Wide work-state phrase after the root prefix, e.g. "Builder paused". */
  state: string;
  /** Compact work-state phrase, e.g. "Builder paused". */
  compact: string;
  /** Additional full guidance (controls / commands). */
  guidance?: string;
  /**
   * Lead used instead of "Actor ready · state" when only the child is active,
   * e.g. "Builder working".
   */
  readyLead?: string;
  /** Compact lead matching `readyLead`. */
  readyLeadCompact?: string;
  /** Root verb while active; "answering" is used for a pending stop. */
  rootVerb?: "working" | "answering";
  /** Warm paused/holding work state. */
  paused?: boolean;
  /** True only while execution itself is doing work (spinner when root ready). */
  executionBusy?: boolean;
  /** How the focused composer owns Esc, independent of the spinner. */
  esc: RootEscAction;
}

export interface RootComposerFacts {
  actor: "Orchestrator" | "Director";
  root: RootActivityInput;
  work: ComposerWorkFacts;
}

export interface RootComposerActivity {
  line: string;
  compact: string;
  busy: boolean;
  paused: boolean;
  esc: RootEscAction;
  /** Snapshot fact retained for callers/tests; never persisted. */
  rootStatus: RootActivityStatus;
}

function appendGuidance(
  base: string,
  guidance: string | undefined,
): string {
  return guidance ? `${base} · ${guidance}` : base;
}

/** Compose one root/actor line from the root activity and work facts. */
export function composeRootComposerActivity(
  input: RootComposerFacts,
): RootComposerActivity {
  const root = normalizeRootActivity(input.root);
  const { actor, work } = input;
  const paused = work.paused === true;
  const executionBusy = work.executionBusy === true;

  if (root.status === "working") {
    const verb = work.rootVerb ?? "working";
    return {
      line: appendGuidance(
        `${actor} ${verb} · ${work.state}`,
        work.guidance,
      ),
      compact: `${actor} ${verb} · ${work.compact}`,
      busy: true,
      paused,
      esc: work.esc,
      rootStatus: root.status,
    };
  }

  if (root.status === "unavailable") {
    return {
      line: appendGuidance(`Parent unavailable · ${work.state}`, work.guidance),
      compact: `Parent unavailable · ${work.compact}`,
      busy: executionBusy,
      paused,
      esc: work.esc,
      rootStatus: root.status,
    };
  }

  if (root.status === "interrupted" || root.status === "failed") {
    const prefix =
      root.status === "interrupted"
        ? "Parent reply interrupted"
        : "Parent request failed";
    const compactPrefix =
      root.status === "interrupted" ? "Parent interrupted" : "Parent failed";
    return {
      line: appendGuidance(`${prefix} · ${work.state}`, work.guidance),
      compact: `${compactPrefix} · ${work.compact}`,
      busy: executionBusy,
      paused,
      esc: work.esc,
      rootStatus: root.status,
    };
  }

  // Root is ready. If only the execution is active, label that actor directly
  // ("Builder working") instead of claiming the root is working.
  if (work.readyLead) {
    return {
      line: appendGuidance(work.readyLead, work.guidance),
      compact: work.readyLeadCompact ?? work.readyLead,
      busy: executionBusy,
      paused,
      esc: work.esc,
      rootStatus: root.status,
    };
  }
  return {
    line: appendGuidance(`${actor} ready · ${work.state}`, work.guidance),
    compact: `${actor} ready · ${work.compact}`,
    busy: executionBusy,
    paused,
    esc: work.esc,
    rootStatus: root.status,
  };
}
