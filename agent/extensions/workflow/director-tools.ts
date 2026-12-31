import {
  PRODUCT_ENVIRONMENT_INTAKE_PARAMETER_SCHEMA,
  PRODUCT_ENVIRONMENT_PARAMETER_SCHEMA,
} from "./product-environment.ts";

/**
 * Workflow Extension — Director parent tools.
 *
 * The names are the single source the mode's active tool list and the tool
 * registry use. The specs are JSON-Schema-shaped (the host consumes them via
 * `Type.Unsafe`); the environment schema is shared with the pure contract decoder.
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
  | "director_review"
  | "director_delegate_review"
  | "director_resume"
  | "director_retry"
  | "director_skip"
  | "director_abort"
  | "director_steer"
  | "director_research"
  | "director_revise_roadmap";

/** Structured product companion accepted by the authoring proposal surface. */
export const DIRECTOR_PRODUCT_BRIEF_PARAMETER_SCHEMA = {
  type: "object",
  properties: {
    mission: { type: "string" },
    targetRoles: { type: "array", items: { type: "string" } },
    topJobs: { type: "array", items: { type: "string" } },
    exceptions: { type: "array", items: { type: "string" } },
    constraints: { type: "array", items: { type: "string" } },
    exclusions: { type: "array", items: { type: "string" } },
    installationTarget: { type: "string" },
    supportedInstallationTarget: { type: "string" },
    deliveryTarget: { type: "string" },
    authorizedResources: { type: "array", items: { type: "string" } },
    priorities: { type: "array", items: { type: "string" } },
    assumptions: { type: "array", items: { type: "string" } },
    unresolvedDecisions: { type: "array", items: { type: "string" } },
    budget: { type: "string" },
    /** Optional immutable environment contract bound into the brief digest. */
    environment: PRODUCT_ENVIRONMENT_PARAMETER_SCHEMA,
    /** Founder answers are expanded and digest-bound before the handoff. */
    environmentIntake: PRODUCT_ENVIRONMENT_INTAKE_PARAMETER_SCHEMA,
    outcomes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          statement: { type: "string" },
          criticality: { type: "string", enum: ["required", "exploratory"] },
          role: { type: "string" },
          preconditions: { type: "array", items: { type: "string" } },
          expectedChanges: { type: "array", items: { type: "string" } },
          verification: {
            type: "string",
            enum: ["automated", "manual", "observed", "exploratory"],
          },
          dependsOn: { type: "array", items: { type: "string" } },
          milestoneIds: { type: "array", items: { type: "string" } },
        },
        required: ["id", "statement"],
        additionalProperties: false,
      },
    },
  },
  required: ["mission", "outcomes"],
  additionalProperties: false,
} as const;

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
        rosterBodyHash: {
          type: "string",
          description:
            "Optional body identity the roster was proposed beside at the human gate; when supplied it must equal the approved roadmap hash.",
        },
      },
      required: ["milestones"],
      additionalProperties: false,
    },
  },
  {
    name: "director_dispatch",
    description:
      "Admit one Planner turn for the current milestone and return after ADMISSION. A recorded decision wakes you with the next action (answer, approve, retry); do not poll director_status. One Planner at a time.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "director_answer",
    description:
      "Answer the Planner's open question exactly once and admit the warm reply turn. The answers go to the Planner; they are not a human escalation. Returns after admission; the next decision wakes you.",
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
      "Send bounded feedback to the retained Planner and admit the warm revision turn. Does not execute anything; returns after admission and wakes you when the revised plan (or another question) is ready.",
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
      "Approve the delivered plan (the Reviewer's approved verdict and whole-file hash must match) and admit the Orchestrator child. With gate=milestone the human approve/deny sheet runs first. Returns after admission; a run_end decision wakes you.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "director_accept",
    description:
      "Close the current milestone after the recorded run_end settlement where every nested row is accepted. Records verified completion and advances the loop; it does NOT stage or commit (the root keeps its own /commit). A stale, disposed or open row is refused, and any legacy commit-request payload is ignored with a typed note.",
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
      "Read-only Director status: phase, milestones, current child, observed counts and the next legal action. Mutates nothing.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "director_review",
    description:
      "Review the Director roadmap/high-level plan with the Reviewer. The review is writable: Reviewer Revisions are appended to the roadmap and the Director may revise the roadmap body. Not for child plans. A completed review changes the roadmap hash; a bound run then requires the roadmap_changed/fresh-session recovery.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "director_delegate_review",
    description:
      "Delegate a manual /review to the retained Planner child for one plan_ready milestone. The child runs its own Planner-to-Reviewer flow and its Reviewer appends revisions to the child plan; the root does not review the child plan. The child's next plan_ready report records the result. Use director_status to list milestone refs.",
    parameters: {
      type: "object",
      properties: {
        ref: STRING("Milestone ref from director_status, e.g. 1."),
      },
      required: ["ref"],
      additionalProperties: false,
    },
  },
  {
    name: "director_resume",
    description:
      "Resume the failed or paused child session for a milestone instead of resetting it. Warm resume continues the recorded session on the current profile model; with no retained child it reopens or re-admits the recorded plan. One resume per attempt. Use director_status to see which session is blocking.",
    parameters: {
      type: "object",
      properties: {
        ref: STRING("Optional milestone ref; defaults to the current row."),
        session: STRING("Optional recorded session or node id to resume."),
      },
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
  {
    name: "director_research",
    description:
      "Request bounded read-only research for one question (authoring or execution). The Researcher is an isolated leaf: it cannot implement, approve, complete a row or accept a milestone. One request is live at a time; the answer arrives as a decision wake.",
    parameters: {
      type: "object",
      properties: {
        question: STRING("The exact bounded question (never a secret)."),
        kind: STRING("'authoring' (pre-run) or 'execution' (bound work)."),
        questionId: STRING("The open Planner/Director question this answers."),
        ref: STRING("The milestone ref when the research belongs to one."),
        returnAction: STRING("A safe action linked to the original question."),
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
  {
    name: "director_revise_roadmap",
    description:
      "Append ONE roadmap revision through the Supervisor: add, split, combine, reorder, replace or retire milestones after an integration failure or an approved goal change. Accepted outcomes are never rewritten; corrective milestones get fresh stable ids and rows. Refused while an operation or decision is pending.",
    parameters: {
      type: "object",
      properties: {
        cause: STRING("Why the roadmap is changing (bounded, recorded)."),
        operations: {
          type: "array",
          description:
            "Ordered operations: {op:'add',text,dependsOn?}, {op:'split',id,into:[{text}]}, {op:'combine',ids,text}, {op:'reorder',order}, {op:'replace',id,text}, {op:'retire',id,reason}.",
          minItems: 1,
          items: { type: "object" },
        },
        evidence: {
          type: "array",
          description: "Optional evidence references (paths, receipts).",
          items: { type: "string" },
        },
      },
      required: ["cause", "operations"],
      additionalProperties: false,
    },
  },
];

export const DIRECTOR_TOOL_NAMES: readonly DirectorToolName[] =
  DIRECTOR_TOOLS.map((tool) => tool.name);
