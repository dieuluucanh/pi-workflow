/**
 * Workflow Extension — Director start and execution prompt.
 *
 * Pure start validation: the approved roadmap text must still hash to the
 * recorded `roadmapHash`, and only a `ready` run can bind milestones. The
 * execution prompt is prose the mode adds; the tools remain the only actions.
 */

import { planHash } from "./utils.ts";
import {
  bindMilestones,
  type DirectorRun,
  type DirectorRunCaps,
  type DirectorRunValidation,
} from "./director-run.ts";

export interface DirectorStartInput {
  run: DirectorRun;
  /** The roadmap text re-read from disk at start time. */
  roadmapText: string;
  milestones: readonly { text: string; notes?: string }[];
  caps: Pick<DirectorRunCaps, "maxMilestones">;
}

export function startDirectorRun(
  input: DirectorStartInput,
): DirectorRunValidation<DirectorRun> {
  if (input.run.phase !== "ready") {
    return { ok: false, reason: `the Director run is ${input.run.phase}, not ready` };
  }
  if (planHash(input.roadmapText) !== input.run.roadmapHash) {
    return {
      ok: false,
      reason:
        "the roadmap changed after the human approved it; present the handoff again before binding milestones",
    };
  }
  return bindMilestones(input.run, input.milestones, input.caps);
}

/** The `before_agent_start` Director mission. Bounded, prose-only. */
export const DIRECTOR_EXECUTION_PROMPT = [
  "[DIRECTOR MODE] You own the approved roadmap and work one milestone at a time.",
  "",
  "Loop:",
  "1. director_dispatch starts the Planner for the current milestone.",
  "2. Planner questions arrive through director_answer. Answer from the roadmap and record the assumption in the milestone notes; do not relay routine implementation questions to the human.",
  "3. When the plan is ready, director_approve dispatches the Orchestrator for this milestone. With gate=milestone, the tool renders the human approve/feedback sheet.",
  "4. director_accept closes the milestone after the child's run_end evidence and applies its bounded commit requests. director_skip closes a milestone UNDONE; it is never accepted.",
  "",
  "Rules:",
  "- Delegate implementation by default. You keep the full Build-equivalent capability to inspect, verify, unblock and commit; while a child is live the custody gate blocks mutations.",
  "- Accept only from the child's run_end evidence, never from prose.",
  "- Record every assumption in the milestone notes.",
  "- Never edit project sources as a substitute for a milestone; do not commit a child's work yourself.",
  "- One child at a time. A reload interrupts the run; /director retry starts a fresh child.",
].join("\n");
