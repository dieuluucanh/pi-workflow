/**
 * Workflow Extension — Director start and execution prompt.
 *
 * Pure start validation: the approved roadmap text must still hash to the
 * recorded `roadmapHash`, and only a `ready` run can bind milestones. The
 * execution prompt is prose the mode adds; the tools remain the only actions.
 */

import { planHash, stripReviewAppendix } from "./utils.ts";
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
  /** Run-level review entitlement captured once at start. */
  reviewRequired?: boolean;
}

/** Whitespace/line-ending normalization only: words and punctuation survive. */
function normalizeMilestoneText(value: string): string {
  return stripReviewAppendix(String(value ?? ""))
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Bind the model's milestone proposals to the human-approved roadmap body.
 *
 * This is deliberately NOT a plan engine: no headings are parsed, no schema is
 * introduced and no new section rule exists. Each proposal must quote the
 * approved body; the first eligible occurrence at or after the previous one is
 * its canonical position. Repeated copies of the same text (summary, detail,
 * acceptance) are the same milestone, not a second row.
 */
export function bindRoadmapMilestones(
  run: DirectorRun,
  roadmapText: string,
  milestones: readonly { text: string; notes?: string }[],
): DirectorRunValidation<DirectorRun> {
  const body = normalizeMilestoneText(roadmapText);
  if (!body) return { ok: false, reason: "the approved roadmap body is empty" };
  if (milestones.length === 0) {
    return { ok: false, reason: "at least one milestone is required" };
  }
  const seen = new Set<string>();
  const spans: Array<{ text: string; notes?: string; start: number; end: number }> = [];
  let searchFrom = 0;
  for (const [index, milestone] of milestones.entries()) {
    const excerpt = normalizeMilestoneText(milestone.text);
    if (!excerpt) {
      return { ok: false, reason: `milestone ${index + 1} has no valid text` };
    }
    if (seen.has(excerpt)) {
      return {
        ok: false,
        reason: `milestone ${index + 1} repeats an earlier milestone identity; quote a distinct, longer span of the approved roadmap`,
      };
    }
    const start = body.indexOf(excerpt, searchFrom);
    if (start < 0) {
      const anywhere = body.indexOf(excerpt);
      return {
        ok: false,
        reason:
          anywhere < 0
            ? `milestone ${index + 1} is not quoted from the approved roadmap body`
            : `milestone ${index + 1} reverses the roadmap order; quote it in the approved order`,
      };
    }
    const end = start + excerpt.length;
    seen.add(excerpt);
    spans.push({
      text: milestone.text.trim(),
      ...(milestone.notes === undefined ? {} : { notes: milestone.notes }),
      start,
      end,
    });
    searchFrom = end;
  }
  // Refs come from canonical source positions, never the model's array order.
  const ordered = [...spans].sort((a, b) => a.start - b.start);
  return bindMilestones(
    run,
    ordered.map((span) => ({
      text: span.text,
      ...(span.notes === undefined ? {} : { notes: span.notes }),
    })),
    { maxMilestones: run.rows.length === 0 ? 50 : 50 },
  );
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
  const bound = bindRoadmapMilestones(
    input.run,
    input.roadmapText,
    input.milestones,
  );
  if (!bound.ok) return bound;
  if (bound.value.rows.length > input.caps.maxMilestones) {
    return {
      ok: false,
      reason: `at most ${input.caps.maxMilestones} milestones are allowed`,
    };
  }
  return {
    ok: true,
    value: {
      ...bound.value,
      ...(input.reviewRequired === undefined
        ? {}
        : { reviewRequired: input.reviewRequired }),
    },
  };
}

/** The `before_agent_start` Director mission. Bounded, prose-only. */
export const DIRECTOR_EXECUTION_PROMPT = [
  "[DIRECTOR MODE] You own the approved roadmap and work one milestone at a time.",
  "",
  "Mission: drive the roadmap to delivery. The engine advances mechanical transitions; you make only the semantic decisions that need judgment.",
  "",
  "Semantic decisions (each wake names the exact decision and legal actions):",
  "- Planner question → director_answer from the roadmap and record the assumption. Routine implementation questions are not relayed to the human.",
  "- Ready plan → assess it against the milestone. director_approve accepts the exact reviewed plan, or ask for a targeted revision.",
  "- run_end receipt → judge the verification evidence. director_accept records a verified milestone; it does not stage or commit (the root keeps its own /commit). Retry on the exact plan, or close the milestone UNDONE.",
  "- Typed failure → diagnose it from the situation brief. Retry only when the route or evidence actually changed; otherwise ask the operator for the missing credential/action.",
  "",
  "The first admission is director_dispatch for the current milestone; it returns BEFORE the child finishes, so end your turn after it.",
  "",
  "Rules:",
  "- Do NOT poll director_status after an admission. The durable decision wake names the exact next action; polling burns turns and cannot make the child finish.",
  "- A wake that says the child is waiting on its own Build work is not a failure: do not re-dispatch it.",
  "- Delegate implementation by default. You keep the full Build-equivalent capability to inspect, verify and unblock, plus the root's own commit path; while a child is live the custody gate blocks mutations.",
  "- Accept only from recorded run_end evidence where every nested row is accepted. A disposed or open row is not completion; review, retry, or close the milestone UNDONE with director_skip.",
  "- A forbidden command, a shell quarantine, a role restriction and a provider billing error are NOT runtime bugs: fix the command/policy/account, do not retry the same call.",
  "- One child at a time. A reload interrupts the run; /director retry starts a fresh child (or retries the Orchestrator on the same approved plan).",
].join("\n");
