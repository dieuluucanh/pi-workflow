/**
 * Workflow Extension — Director semantic decision surface.
 *
 * ONE table for what each pending decision means: its stage, who may answer
 * it, the legal response tokens and the tools that carry them. Status, tools,
 * command adapters and the UI read this table instead of re-listing the same
 * strings at every call site.
 *
 * A response token is the durable vocabulary stored on the pending decision;
 * a tool name is the surface that produces it. Human gates are operator-only
 * and are never answerable by the model.
 */

import type { DirectorDecisionKind } from "./director-supervisor.ts";

export type DirectorDecisionActor = "model" | "operator" | "host";

export type DirectorDecisionStage =
  | "clarification"
  | "planner"
  | "orchestrator"
  | "review"
  | "acceptance";

export interface DirectorDecisionSurface {
  kind: DirectorDecisionKind;
  stage: DirectorDecisionStage;
  /** Who may produce the response, in preference order. */
  actors: readonly DirectorDecisionActor[];
  /** Canonical response tokens, in display order. */
  actions: readonly string[];
  /** Tools that may carry a response for this decision. */
  tools: readonly string[];
}

const SURFACES: Record<DirectorDecisionKind, DirectorDecisionSurface> = {
  question: {
    kind: "question",
    stage: "clarification",
    actors: ["model", "operator"],
    actions: ["answer"],
    tools: ["director_answer"],
  },
  plan_assessment: {
    kind: "plan_assessment",
    stage: "planner",
    actors: ["model", "operator"],
    actions: ["approve", "revise", "skip"],
    tools: ["director_approve", "director_feedback", "director_skip"],
  },
  result_assessment: {
    kind: "result_assessment",
    stage: "acceptance",
    actors: ["model", "operator"],
    actions: ["accept", "retry", "skip"],
    tools: ["director_accept", "director_retry", "director_skip"],
  },
  review_failure: {
    kind: "review_failure",
    stage: "review",
    actors: ["model", "operator"],
    actions: ["re-review", "retry", "revise", "skip"],
    tools: [
      "director_delegate_review",
      "director_retry",
      "director_feedback",
      "director_skip",
    ],
  },
  ambiguous_failure: {
    kind: "ambiguous_failure",
    stage: "orchestrator",
    actors: ["model", "operator"],
    actions: ["retry", "abort", "skip"],
    tools: ["director_retry", "director_abort", "director_skip"],
  },
  human_gate: {
    kind: "human_gate",
    stage: "acceptance",
    actors: ["operator"],
    actions: ["approve", "deny"],
    tools: ["director_approve", "director_abort"],
  },
};

export function directorDecisionSurface(
  kind: DirectorDecisionKind,
): DirectorDecisionSurface {
  return SURFACES[kind];
}

/** The durable response vocabulary for one decision kind. */
export function directorDecisionResponses(
  kind: DirectorDecisionKind,
): readonly string[] {
  return SURFACES[kind].actions;
}

/** True only for an advertised action from an authorized actor. */
export function directorDecisionAllows(
  kind: DirectorDecisionKind,
  actor: DirectorDecisionActor,
  response: string,
): boolean {
  const surface = SURFACES[kind];
  return surface.actors.includes(actor) && surface.actions.includes(response);
}
