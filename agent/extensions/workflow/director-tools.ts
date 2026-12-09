/**
 * Workflow Extension — Director parent tools.
 *
 * The names are the single source the mode's active tool list and the tool
 * registry use. The specs are JSON-Schema-shaped (the host consumes them via
 * `Type.Unsafe`), so this module stays free of runtime imports.
 */

export interface DirectorToolParameterSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: readonly string[];
  additionalProperties: false;
}

export type DirectorToolName =
  | "director_start"
  | "director_dispatch"
  | "director_answer"
  | "director_feedback"
  | "director_approve"
  | "director_accept"
  | "director_status"
  | "director_retry"
  | "director_skip"
  | "director_abort"
  | "director_steer";

export interface DirectorToolSpec {
  name: DirectorToolName;
  description: string;
  parameters: DirectorToolParameterSchema;
}

const STRING = (description: string): Record<string, unknown> => ({
  type: "string",
  description,
});

const MILESTONE: Record<string, unknown> = {
  type: "object",
  properties: {
    text: STRING("One milestone/phase, independently plannable."),
    notes: STRING("Optional acceptance hints for the Planner."),
  },
  required: ["text"],
  additionalProperties: false,
};

export const DIRECTOR_TOOLS: readonly DirectorToolSpec[] = [
  {
    name: "director_start",
    description:
      "Bind the approved Director roadmap as milestone rows. Call only after the human approved the roadmap. Each milestone becomes one Planner dispatch; the run and the parent TODO list are created here.",
    parameters: {
      type: "object",
      properties: {
        milestones: {
          type: "array",
          description: "One entry per roadmap milestone, in order.",
          items: MILESTONE,
          minItems: 1,
        },
      },
      required: ["milestones"],
      additionalProperties: false,
    },
  },
  {
    name: "director_dispatch",
    description:
      "Dispatch the Planner child for the current milestone. Returns the settled state (question_pending, plan_ready, failed or timeout). One Planner at a time.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "director_answer",
    description:
      "Answer the Planner's open question and resume the same child. The answers go to the Planner; they are not a human escalation. Returns the next settled state.",
    parameters: {
      type: "object",
      properties: {
        questionId: STRING("The open question id, when known."),
        answers: {
          type: "array",
          description: "One answer per question, in order.",
          items: { type: "string" },
          minItems: 1,
        },
      },
      required: ["answers"],
      additionalProperties: false,
    },
  },
  {
    name: "director_feedback",
    description:
      "Send bounded feedback to the retained Planner and wait for a revised plan_ready. Does not execute anything.",
    parameters: {
      type: "object",
      properties: {
        notes: STRING("Concrete, bounded feedback for the Planner."),
      },
      required: ["notes"],
      additionalProperties: false,
    },
  },
  {
    name: "director_approve",
    description:
      "Approve the delivered plan (whole-file hash must match) and dispatch the Orchestrator child for this milestone. With gate=milestone the tool renders the human approve/feedback sheet first.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "director_accept",
    description:
      "Close the current milestone after a run_end report whose rows are all terminal. Applies the child's bounded commit requests through the Director bridge, then advances.",
    parameters: {
      type: "object",
      properties: {
        notes: STRING("Optional acceptance note recorded on the milestone."),
      },
      additionalProperties: false,
    },
  },
  {
    name: "director_status",
    description:
      "Read-only Director status: phase, milestones, current child and caps. Mutates nothing.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "director_retry",
    description:
      "Start a fresh Planner or Orchestrator for the current milestone with the prior progress in its kickoff. Recovery, never acceptance.",
    parameters: {
      type: "object",
      properties: {
        instructions: STRING("Optional bounded repair for the fresh child."),
      },
      additionalProperties: false,
    },
  },
  {
    name: "director_skip",
    description:
      "Close the current milestone as UNDONE with a reason. Never marks it accepted. Dependents are not started.",
    parameters: {
      type: "object",
      properties: {
        reason: STRING("Why the milestone is undone."),
      },
      required: ["reason"],
      additionalProperties: false,
    },
  },
  {
    name: "director_abort",
    description:
      "Abort the live Director child and leave the run resumable. Never accepts a milestone.",
    parameters: {
      type: "object",
      properties: {
        reason: STRING("Why the child is being stopped."),
      },
      required: ["reason"],
      additionalProperties: false,
    },
  },
  {
    name: "director_steer",
    description:
      "Send one bounded instruction to the live Director child. While it is running the message steers the current turn; while it is paused the message is queued and delivered by /director resume. Refused when no child is live.",
    parameters: {
      type: "object",
      properties: {
        text: STRING("Concrete instruction for the child (bounded)."),
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
];

export const DIRECTOR_TOOL_NAMES: readonly DirectorToolName[] =
  DIRECTOR_TOOLS.map((tool) => tool.name);
