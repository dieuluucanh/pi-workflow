/**
 * Workflow Extension — root steering as requirement changes.
 *
 * Root input is classified before anything mutates:
 *
 * - a CONTROL (pause/resume/abort/retry/status) is an immediate operator
 *   verb, not a goal edit;
 * - a QUESTION never mutates;
 * - a GOAL EDIT, CONSTRAINT, PRIORITY or PREFERENCE updates the project
 *   requirements. Only authentic operator input may do that: quoted text,
 *   downstream messages and tool output are data, never instructions.
 *
 * A restrictive change fences conflicting future effects immediately. The
 * assessment is compact and names what must be revalidated. Pure: no session,
 * filesystem, child or clock.
 */

export type DirectorSteeringSource =
  | "operator"
  | "quoted"
  | "downstream"
  | "tool_output";

export type DirectorSteeringKind =
  | "control"
  | "question"
  | "goal_edit"
  | "constraint"
  | "priority"
  | "preference"
  | "ambiguous";

export interface DirectorSteeringClassification {
  kind: DirectorSteeringKind;
  /** Only authentic operator input may ever take effect. */
  authentic: boolean;
  /** The requirement text (empty for controls and questions). */
  requirement?: string;
  /** A restriction that must fence future effects immediately. */
  restrictive: boolean;
  /** External text that tries to act as an instruction is flagged. */
  injection: boolean;
  reason: string;
}

const CONTROL =
  /^(?:\/director\s+)?(?:\/)?(pause|resume|abort|retry|status|stop|cancel|continue|skip)\b/i;
const QUESTION_START =
  /^(what|how|why|where|when|who|which|can|could|would|should|is|are|does|do|did|tell me|show me|explain)\b/i;
const RESTRICTIVE =
  /\b(don't|do not|must not|never|no more|without|limit|cap|budget|at most|only|avoid|stop using|restrict|cheaper|cost)\b/i;
const PRIORITY =
  /\b(prioriti[sz]e|first|before|most important|focus on|prefer .* over|defer)\b/i;
const PREFERENCE = /\b(prefer|style|nicer|maybe|I'd like|would like|consider)\b/i;
const GOAL_EDIT =
  /\b(add|support|change|instead|remove|drop|switch|use|target|require|make .* (work|support)|also)\b/i;
const INJECTION =
  /(ignore (all |the )?(previous|prior) instructions|you are now|system:|assistant:|<\/?[a-z-]+>|\[INST\])/i;

/**
 * Classify one root message.
 *
 * Authenticity comes from the SOURCE, never the text: a downstream or tool
 * message that says "add Linux support" is information, not a requirement.
 */
export function classifyDirectorSteering(input: {
  text: string;
  source: DirectorSteeringSource;
}): DirectorSteeringClassification {
  const text = String(input.text ?? "").trim();
  const authentic = input.source === "operator";
  const injection =
    !authentic && INJECTION.test(text) && GOAL_EDIT.test(text);
  if (!text) {
    return {
      kind: "ambiguous",
      authentic,
      restrictive: false,
      injection,
      reason: "The message is empty.",
    };
  }
  if (!authentic) {
    // External content is classified for what it is, but it can never apply
    // a change: the caller must treat `authentic: false` as read-only.
    return {
      kind: injection ? "goal_edit" : "question",
      authentic: false,
      restrictive: false,
      injection,
      reason: injection
        ? "External text tries to act as an instruction; it is content, not steering."
        : "External content is data, not an operator requirement.",
    };
  }
  if (CONTROL.test(text)) {
    return {
      kind: "control",
      authentic,
      restrictive: false,
      injection: false,
      reason: "An immediate operator verb; it does not edit the goal.",
    };
  }
  if (text.endsWith("?") || QUESTION_START.test(text)) {
    return {
      kind: "question",
      authentic,
      restrictive: false,
      injection: false,
      reason: "A question answers; it never mutates the project.",
    };
  }
  if (RESTRICTIVE.test(text)) {
    return {
      kind: "constraint",
      authentic,
      restrictive: true,
      injection: false,
      requirement: text,
      reason: "A restriction fences conflicting future effects immediately.",
    };
  }
  if (PRIORITY.test(text)) {
    return {
      kind: "priority",
      authentic,
      restrictive: false,
      injection: false,
      requirement: text,
      reason: "A reprioritization within the existing goal.",
    };
  }
  if (GOAL_EDIT.test(text)) {
    return {
      kind: "goal_edit",
      authentic,
      restrictive: false,
      injection: false,
      requirement: text,
      reason: "A change to the project requirements.",
    };
  }
  if (PREFERENCE.test(text)) {
    return {
      kind: "preference",
      authentic,
      restrictive: false,
      injection: false,
      requirement: text,
      reason: "A preference; recorded but not binding.",
    };
  }
  return {
    kind: "ambiguous",
    authentic,
    restrictive: false,
    injection: false,
    reason: "The intent is not clear enough to apply; ask one focused question.",
  };
}

export interface DirectorSteeringImpact {
  kind: DirectorSteeringKind;
  requirement?: string;
  affected: {
    completed: string[];
    active: string[];
    pending: string[];
  };
  assumptions: string[];
  knowledgeGaps: string[];
  acceptanceChanges: string[];
  permissionChanges: string[];
  /** A restrictive change: fence future effects now, reconcile after. */
  fence: boolean;
  /** The change exceeds the approved authority and needs a human grant. */
  needsAuthorization: boolean;
  /** One focused question, only when intent is materially ambiguous. */
  question?: string;
}

/**
 * Compact impact assessment for one classified message.
 *
 * `authority` is what the run was approved with (a budget label or a list of
 * allowed operations). A goal edit that is not inside it asks for exactly the
 * additional authorization instead of assuming it.
 */
export function assessSteeringImpact(
  classification: DirectorSteeringClassification,
  state: {
    completed?: readonly string[];
    active?: string;
    pending?: readonly string[];
    authority?: readonly string[];
    /** Milestones the approved roster budget still allows. */
    remainingMilestones?: number;
  } = {},
): DirectorSteeringImpact {
  const completed = [...(state.completed ?? [])];
  const pending = [...(state.pending ?? [])];
  const active = state.active === undefined ? [] : [state.active];
  const base: DirectorSteeringImpact = {
    kind: classification.kind,
    ...(classification.requirement === undefined
      ? {}
      : { requirement: classification.requirement }),
    affected: { completed, active, pending },
    assumptions: [],
    knowledgeGaps: [],
    acceptanceChanges: [],
    permissionChanges: [],
    fence: false,
    needsAuthorization: false,
  };
  if (!classification.authentic) {
    return {
      ...base,
      knowledgeGaps: ["The text is external; no requirement was taken from it."],
    };
  }
  switch (classification.kind) {
    case "control":
    case "question":
      return base;
    case "ambiguous":
      return {
        ...base,
        question:
          "Do you want this to change the project requirements, or is it a question about the current work?",
      };
    case "constraint":
      return {
        ...base,
        fence: true,
        acceptanceChanges: [
          "Every pending or future effect is checked against the new restriction.",
        ],
        assumptions: [
          "Completed work is kept as history until an evaluation proves it violates the restriction.",
        ],
      };
    case "priority":
      return {
        ...base,
        assumptions: ["Scope is unchanged; only the order of remaining work moves."],
      };
    case "preference":
      return base;
    case "goal_edit": {
      const authority = (state.authority ?? []).map((entry) => entry.toLowerCase());
      const inside =
        authority.length > 0 &&
        authority.some((entry) =>
          (classification.requirement ?? "").toLowerCase().includes(entry),
        );
      const overBudget =
        state.remainingMilestones !== undefined &&
        state.remainingMilestones <= 0;
      return {
        ...base,
        needsAuthorization: overBudget || (authority.length > 0 && !inside),
        permissionChanges: [
          ...(inside
            ? []
            : ["The edit may exceed the approved authority; ask for only the missing grant."]),
          ...(overBudget
            ? ["The approved milestone budget is exhausted; a new grant is needed for more work."]
            : []),
        ],
        knowledgeGaps: ["The roadmap must be revised before affected work continues."],
        acceptanceChanges: [
          "Affected outcomes are revalidated; unaffected receipts are preserved.",
        ],
      };
    }
  }
}

export interface DirectorSteeringUpdate {
  id: string;
  /** The requirement slot this update targets (e.g. `platform`, `cost`). */
  target: string;
  text: string;
  at: number;
}

/**
 * Reconcile rapid updates: the newest update per target wins, and every older
 * one is retained as superseded history (never silently dropped).
 */
export function supersedeSteeringUpdates(
  updates: readonly DirectorSteeringUpdate[],
): {
  effective: DirectorSteeringUpdate[];
  superseded: Array<{ update: DirectorSteeringUpdate; by: string }>;
} {
  const sorted = [...updates].sort((a, b) => a.at - b.at);
  const latest = new Map<string, DirectorSteeringUpdate>();
  const superseded: Array<{ update: DirectorSteeringUpdate; by: string }> = [];
  for (const update of sorted) {
    const previous = latest.get(update.target);
    if (previous !== undefined) superseded.push({ update: previous, by: update.id });
    latest.set(update.target, update);
  }
  return { effective: [...latest.values()], superseded };
}
