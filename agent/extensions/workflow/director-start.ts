/**
 * Workflow Extension — Director start and execution prompt.
 *
 * Pure start validation: the approved roadmap text must still hash to the
 * recorded `roadmapHash`, and only a `ready` run can bind milestones. The
 * execution prompt is prose the mode adds; the tools remain the only actions.
 */

import { createHash } from "node:crypto";

import { planHash, stripReviewAppendix } from "./utils.ts";
import {
  createDirectorProductBriefBinding,
  milestoneIdentity,
  validateDirectorProductBriefBinding,
  validateDirectorProductBriefMilestoneIds,
  type DirectorProductBriefBinding,
  type DirectorProjectResult,
} from "./director-project.ts";
import { createRoadmapLog } from "./director-roadmap.ts";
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
  /**
   * Body identity the roster was proposed beside at the human gate, when the
   * proposal came from an approved handoff pair. A mismatch never binds.
   */
  rosterBodyHash?: string;
  /** Exact structured companion approved beside the roadmap and roster. */
  productBrief?: DirectorProductBriefBinding;
}

/** Whitespace/line-ending normalization only: words and punctuation survive. */
function normalizeMilestoneText(value: string): string {
  return stripReviewAppendix(String(value ?? ""))
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

export interface DirectorRosterIdentity {
  version: 1;
  count: number;
  /** sha256 over the ordered, normalized material fields. */
  sha256: string;
}

/**
 * Canonical identity of a proposed roster. Order is material and every
 * material field participates: a reorder always mints a new identity, while a
 * cosmetic whitespace/line-ending edit does not.
 */
export function canonicalRosterIdentity(
  roster: readonly { text: string; notes?: string }[],
): DirectorRosterIdentity {
  const canonical = roster.map((entry) => [
    normalizeMilestoneText(entry.text),
    normalizeMilestoneText(entry.notes ?? ""),
  ]);
  const sha256 = createHash("sha256")
    .update(JSON.stringify({ version: 1, roster: canonical }))
    .digest("hex");
  return { version: 1, count: roster.length, sha256 };
}

/**
 * Validate a structured roster proposal before it can be presented for
 * approval. Nonempty, bounded, unique and intrinsically ordered; the roadmap
 * quote/position check is `bindRoadmapMilestones`' job (this is not a heading
 * parser).
 */
/** Bounded material fields: a roster entry is a quote, not a plan copy. */
const MAX_ROSTER_TEXT = 4_000;
const MAX_ROSTER_NOTES = 2_000;

export function validateRosterProposal(
  roster: readonly { text: string; notes?: string }[],
  caps: Pick<DirectorRunCaps, "maxMilestones">,
):
  | { ok: true; identity: DirectorRosterIdentity }
  | { ok: false; reason: string } {
  if (roster.length === 0) {
    return { ok: false, reason: "at least one milestone is required" };
  }
  if (roster.length > caps.maxMilestones) {
    return {
      ok: false,
      reason: `at most ${caps.maxMilestones} milestones are allowed`,
    };
  }
  const seen = new Set<string>();
  for (const [index, entry] of roster.entries()) {
    const text = normalizeMilestoneText(entry.text);
    if (!text) {
      return {
        ok: false,
        reason: `milestone ${index + 1} has no valid text`,
      };
    }
    if (seen.has(text)) {
      return {
        ok: false,
        reason: `milestone ${index + 1} repeats an earlier milestone identity`,
      };
    }
    if (text.length > MAX_ROSTER_TEXT) {
      return {
        ok: false,
        reason: `milestone ${index + 1} text exceeds ${MAX_ROSTER_TEXT} characters`,
      };
    }
    if ((entry.notes ?? "").length > MAX_ROSTER_NOTES) {
      return {
        ok: false,
        reason: `milestone ${index + 1} notes exceed ${MAX_ROSTER_NOTES} characters`,
      };
    }
    seen.add(text);
  }
  return { ok: true, identity: canonicalRosterIdentity(roster) };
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
/**
 * Order a structured roster against the free-form body it quotes.
 *
 * Each proposal must quote the body; the first eligible occurrence at or after
 * the previous one is its canonical position. Repeated copies of the same text
 * are the same milestone, not a second row. No heading is parsed and no schema
 * is introduced: this is the same rule the binder has always used.
 */
export function orderRosterAgainstBody(
  roadmapText: string,
  milestones: readonly { text: string; notes?: string }[],
): DirectorRunValidation<Array<{ text: string; notes?: string }>> {
  const body = normalizeMilestoneText(roadmapText);
  if (!body) return { ok: false, reason: "the roadmap body is empty" };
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
        reason: `milestone ${index + 1} repeats an earlier milestone identity; quote a distinct, longer span of the roadmap`,
      };
    }
    const start = body.indexOf(excerpt, searchFrom);
    if (start < 0) {
      const anywhere = body.indexOf(excerpt);
      return {
        ok: false,
        reason:
          anywhere < 0
            ? `milestone ${index + 1} is not quoted from the roadmap body`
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
  return {
    ok: true,
    value: ordered.map((span) => ({
      text: span.text,
      ...(span.notes === undefined ? {} : { notes: span.notes }),
    })),
  };
}

/** Bind a decoded brief to the exact roadmap bytes and ordered roster. */
export function bindDirectorProductBrief(input: {
  brief: unknown;
  planText: string;
  roster: readonly { text: string; notes?: string }[];
  deliveryTarget?: string;
  outcomeIds?: string[];
}): ReturnType<typeof createDirectorProductBriefBinding> {
  if (input.roster.length === 0) {
    return {
      ok: false,
      code: "invalid_product_brief",
      reason: "a product brief requires an approved milestone roster",
    };
  }
  const binding = createDirectorProductBriefBinding({
    brief: input.brief,
    planHash: planHash(input.planText),
    rosterSha256: canonicalRosterIdentity(input.roster).sha256,
    ...(input.deliveryTarget === undefined ? {} : { deliveryTarget: input.deliveryTarget }),
    ...(input.outcomeIds === undefined ? {} : { outcomeIds: input.outcomeIds }),
  });
  if (!binding.ok) return binding;
  const milestoneBinding = validateDirectorProductBriefMilestoneIds(
    binding.value,
    input.roster.map((entry) => milestoneIdentity(entry.text)),
  );
  if (!milestoneBinding.ok) return milestoneBinding;
  return binding;
}

/** Revalidate an observed companion before a route or start consumes it. */
export function validateObservedDirectorProductBrief(
  observed: DirectorProductBriefBinding | undefined,
  expected: DirectorProductBriefBinding | undefined,
  input: { planHash: string; rosterSha256: string },
): DirectorProjectResult<DirectorProductBriefBinding | undefined> {
  if (expected === undefined) {
    return observed === undefined
      ? { ok: true, value: undefined }
      : {
          ok: false,
          code: "approval_mismatch",
          reason: "a product brief was supplied for a legacy run",
        };
  }
  if (observed === undefined) {
    return {
      ok: false,
      code: "approval_mismatch",
      reason: "the approved product brief is missing",
    };
  }
  const parsed = validateDirectorProductBriefBinding(observed);
  if (!parsed.ok) return parsed;
  if (
    parsed.value.brief.digest !== expected.brief.digest ||
    parsed.value.planHash !== expected.planHash ||
    parsed.value.rosterSha256 !== expected.rosterSha256 ||
    parsed.value.deliveryTarget !== expected.deliveryTarget ||
    parsed.value.planHash !== input.planHash ||
    parsed.value.rosterSha256 !== input.rosterSha256 ||
    parsed.value.outcomeIds.some((id, index) => id !== expected.outcomeIds[index]) ||
    parsed.value.outcomeIds.length !== expected.outcomeIds.length
  ) {
    return {
      ok: false,
      code: "approval_mismatch",
      reason: "the product brief no longer matches the exact approved plan, roster and outcome order",
    };
  }
  return parsed;
}

export function bindRoadmapMilestones(
  run: DirectorRun,
  roadmapText: string,
  milestones: readonly { text: string; notes?: string }[],
): DirectorRunValidation<DirectorRun> {
  const ordered = orderRosterAgainstBody(roadmapText, milestones);
  if (!ordered.ok) return ordered;
  return bindMilestones(run, ordered.value, {
    maxMilestones: run.rows.length === 0 ? 50 : 50,
  });
}

export function startDirectorRun(
  input: DirectorStartInput,
): DirectorRunValidation<DirectorRun> {
  if (input.run.phase !== "ready") {
    return { ok: false, reason: `the Director run is ${input.run.phase}, not ready` };
  }
  // The versioned project record binds the approved goal and roadmap. A
  // start against different bytes, roster or milestone order is a stale
  // draft: it never binds the newer work.
  if (input.run.project !== undefined) {
    const project = input.run.project;
    if (planHash(input.roadmapText) !== project.roadmap.digest) {
      return {
        ok: false,
        reason:
          "the roadmap changed after the project was approved; present the handoff again before binding milestones",
      };
    }
    const roster = canonicalRosterIdentity(input.milestones);
    if (
      project.approval.rosterSha256 !== undefined &&
      project.approval.rosterSha256 !== roster.sha256
    ) {
      return {
        ok: false,
        reason:
          "the milestone roster changed after it was approved; propose the exact pair again before starting",
      };
    }
    const ids = input.milestones.map((milestone) =>
      milestoneIdentity(milestone.text),
    );
    if (
      ids.length !== project.roadmap.milestoneIds.length ||
      ids.some((id, index) => id !== project.roadmap.milestoneIds[index])
    ) {
      return {
        ok: false,
        reason:
          "the ordered milestone ids changed after they were approved; propose the exact pair again before starting",
      };
    }
  }
  if (input.run.project?.productBrief !== undefined) {
    const projectBrief = input.run.project.productBrief;
    const observed = input.productBrief ?? projectBrief;
    const checked = validateObservedDirectorProductBrief(
      observed,
      projectBrief,
      {
        planHash: planHash(input.roadmapText),
        rosterSha256: canonicalRosterIdentity(input.milestones).sha256,
      },
    );
    if (!checked.ok) return checked;
    if (
      input.run.project.approval.limits?.engine !== "supervisor" ||
      input.run.project.approval.limits?.gate !== "roadmap"
    ) {
      return {
        ok: false,
        reason: "a product run must retain its approved Supervisor and roadmap gate",
      };
    }
    const milestoneBinding = validateDirectorProductBriefMilestoneIds(
      projectBrief,
      input.run.project.roadmap.milestoneIds,
    );
    if (!milestoneBinding.ok) return milestoneBinding;
  } else if (input.productBrief !== undefined) {
    return {
      ok: false,
      reason: "a product brief cannot be added to a legacy run",
    };
  }
  if (planHash(input.roadmapText) !== input.run.roadmapHash) {
    return {
      ok: false,
      reason:
        "the roadmap changed after the human approved it; present the handoff again before binding milestones",
    };
  }
  // The roster is bound to the exact bytes the human approved: a roster from a
  // different body identity never binds, even when the milestone quotes match.
  if (
    input.rosterBodyHash !== undefined &&
    input.rosterBodyHash !== planHash(input.roadmapText)
  ) {
    return {
      ok: false,
      reason:
        "the roster was proposed beside a different roadmap body; present the pair again",
    };
  }
  // The structured proposal is validated before it can be presented or bound.
  const proposal = validateRosterProposal(input.milestones, input.caps);
  if (!proposal.ok) return proposal;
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
  // Fresh binding creates the immutable revision-0 roadmap log through the
  // same authority transition as the project and roster. Without it every
  // later roadmap revision is refused with `no_roadmap_log`.
  const approvedDigest =
    input.run.project?.roadmap.digest ?? planHash(input.roadmapText);
  const log = createRoadmapLog({
    approvedDigest,
    milestones: input.milestones.map((milestone) => ({
      id: milestoneIdentity(milestone.text),
      text: milestone.text,
      ...(milestone.notes === undefined ? {} : { notes: milestone.notes }),
    })),
  });
  if (!log.ok) {
    return { ok: false, reason: `${log.code}: ${log.reason}` };
  }
  return {
    ok: true,
    value: {
      ...bound.value,
      roadmapLog: log.value,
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
  "- Delegate implementation by default. During a bound run you have bounded read-only inspection and host-managed Director controls only; shell, file mutation, Explorer and unclassified third-party tools are denied. Native children and the operator retain implementation and Git authority.",
  "- Accept only from recorded run_end evidence where every nested row is accepted. A disposed or open row is not completion; review, retry, or close the milestone UNDONE with director_skip.",
  "- A forbidden command, a shell quarantine, a role restriction and a provider billing error are NOT runtime bugs: fix the command/policy/account, do not retry the same call.",
  "- One child at a time. A reload interrupts the run; /director retry starts a fresh child (or retries the Orchestrator on the same approved plan).",
].join("\n");
