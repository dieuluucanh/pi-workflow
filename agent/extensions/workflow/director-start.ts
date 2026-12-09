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
  "Loop (short admission — the tool returns BEFORE the child finishes):",
  "1. director_dispatch admits the Planner for the current milestone, then END YOUR TURN.",
  "2. A recorded decision wakes you: a Planner question → director_answer (same pattern: admit, end turn, await the next wake); a ready plan → director_approve.",
  "3. director_approve admits the Orchestrator, then ends your turn. With gate=milestone it first renders the human approve/deny sheet.",
  "4. A run_end wake → director_accept. It consumes the recorded, validated settlement and applies the milestone's bounded commit requests through the root policy.",
  "",
  "Rules:",
  "- Do NOT poll director_status after an admission. Wait for the decision wake; polling burns turns and cannot make the child finish.",
  "- A wake names the exact next action. If a wake says the child is waiting on its own Build work, do not treat that as a failure and do not re-dispatch.",
  "- Answer from the roadmap and record the assumption in the milestone notes; do not relay routine implementation questions to the human.",
  "- Delegate implementation by default. You keep the full Build-equivalent capability to inspect, verify, unblock and commit; while a child is live the custody gate blocks mutations.",
  "- Accept only from the recorded run_end evidence where every nested row is accepted. A disposed or open row is not completion; review, retry, or close the milestone UNDONE with director_skip.",
  "- A forbidden command, a shell quarantine, a role restriction and a provider billing error are NOT runtime bugs: fix the command/policy/account, do not retry the same call.",
  "- One child at a time. A reload interrupts the run; /director retry starts a fresh child (or retries the Orchestrator on the same approved plan).",
].join("\n");
