/**
 * Workflow Extension — pure resume-target resolution for the Director.
 *
 * `/director resume` has two jobs: release a live pause scope (handled by the
 * tree-control ledger) and recover a row that stopped on a failure. This module
 * answers only the second: which row/attempt/session should continue, and by
 * which route (warm child, reopened session file, or a fresh admission on the
 * same reviewed plan).
 *
 * It is pure and total: the caller owns custody, model reconciliation and the
 * actual launch. An id that matches more than one row is refused, never guessed.
 */

import {
  firstUnresolvedRow,
  type DirectorAttempt,
  type DirectorMilestone,
  type DirectorRun,
} from "./director-run.ts";
import {
  resolveModelPlan,
  type ModelLimits,
  type ModelLimitsLookup,
  type ModelPlanRef,
  type ModelPlanResult,
} from "./orchestrator-model-plan.ts";

export interface DirectorResumeLiveChild {
  attemptId: string;
  turnToken: string;
  sessionId?: string;
  nodeId?: string;
  phase: string;
}

export interface DirectorResumeTreeEntry {
  key: string;
  sessionId?: string;
  nodeId?: string;
  ref?: string;
}

export interface DirectorResumeTargetInput {
  /** Explicit session/node id from `/director resume <id>`. */
  sessionId?: string;
  /** The currently bound direct child, when one is retained. */
  live?: DirectorResumeLiveChild;
  /** Owned worktree nodes, for ids that live below the direct child. */
  tree?: readonly DirectorResumeTreeEntry[];
  /**
   * Durable node lookup: a newest attempt may record only its node id. The
   * caller maps that id to the stored session identity; never guessed here.
   */
  nodeIdentity?: (nodeId: string) =>
    | { sessionId?: string; sessionFile?: string }
    | undefined;
}

export type DirectorResumeTarget =
  | {
      ok: true;
      mode: "warm" | "reopen" | "readmit" | "re-review";
      ref: string;
      role: "planner" | "orchestrator";
      attempt?: DirectorAttempt;
      sessionId?: string;
      sessionFile?: string;
      nodeId?: string;
      /** Exact persisted plan identity for the re-review route. */
      planPath?: string;
      planHash?: string;
      planHashBody?: string;
      reason: string;
    }
  | { ok: false; code: string; reason: string };

function terminalRun(run: DirectorRun): DirectorResumeTarget | undefined {
  if (run.phase === "complete") {
    return { ok: false, code: "director_run_complete", reason: "The run is complete; there is nothing to resume." };
  }
  if (run.phase === "incomplete") {
    return {
      ok: false,
      code: "director_run_incomplete",
      reason:
        "This run closed with UNDONE work and is terminal. Start a separately authorized new Director run with a fresh reviewed admission.",
    };
  }
  return undefined;
}

function roleFor(
  row: DirectorMilestone,
  attempt: DirectorAttempt | undefined,
): "planner" | "orchestrator" {
  // A failed review is a Planner problem: the only producer of a new verdict
  // is the Planner's own handoff review. Never route it to the Orchestrator.
  if (row.status === "plan_ready" && row.reviewVerdict === "failed") {
    return "planner";
  }
  if (attempt) return attempt.role;
  if (row.status === "planner") return "planner";
  if (
    row.status === "orchestrator" ||
    row.status === "approved" ||
    row.status === "plan_ready"
  ) {
    return row.orchestratorAttempts > 0 || row.planPath !== undefined
      ? "orchestrator"
      : "planner";
  }
  return row.orchestratorAttempts > 0 ? "orchestrator" : "planner";
}

/** Session identity recorded on the row, newest attempt first. */
function sessionIdentity(
  row: DirectorMilestone,
  nodeIdentity?: (nodeId: string) =>
    | { sessionId?: string; sessionFile?: string }
    | undefined,
): {
  sessionId?: string;
  sessionFile?: string;
  nodeId?: string;
  attempt?: DirectorAttempt;
} {
  // The NEWEST attempt is the authority, even when it recorded only a node id:
  // an older attempt's session must never be resumed in its place. A pause or
  // blocker record participates only when it names the SAME attempt; a stale
  // mixed record (an old node or session beside the current attempt) is never
  // allowed to rewrite the current identity.
  const attempt = row.attempts[row.attempts.length - 1];
  const attemptId = attempt?.attemptId;
  const matchingPause =
    row.pause !== undefined &&
    (attemptId === undefined || row.pause.attemptId === attemptId)
      ? row.pause
      : undefined;
  const matchingBlocker =
    row.custodyBlocker !== undefined &&
    (attemptId === undefined ||
      row.custodyBlocker.attemptId === attemptId)
      ? row.custodyBlocker
      : undefined;
  const nodeId =
    attempt?.nodeId ?? matchingPause?.nodeId ?? matchingBlocker?.nodeId;
  const looked = nodeId === undefined ? undefined : nodeIdentity?.(nodeId);
  const sessionId =
    attempt?.sessionId ??
    matchingPause?.sessionId ??
    matchingBlocker?.childSessionId ??
    looked?.sessionId;
  const sessionFile =
    attempt?.sessionFile ?? matchingPause?.sessionFile ?? looked?.sessionFile;
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(sessionFile === undefined ? {} : { sessionFile }),
    ...(nodeId === undefined ? {} : { nodeId }),
    ...(attempt === undefined ? {} : { attempt }),
  };
}

/** Every row ref an explicit id names, deduplicated. */
function refsForId(
  run: DirectorRun,
  target: string,
  tree: readonly DirectorResumeTreeEntry[],
): string[] {
  const refs = new Set<string>();
  for (const row of run.rows) {
    const newest = row.attempts[row.attempts.length - 1];
    const newestId = newest?.attemptId;
    const matchingPause =
      row.pause !== undefined &&
      (newestId === undefined || row.pause.attemptId === newestId)
        ? row.pause
        : undefined;
    const matchingBlocker =
      row.custodyBlocker !== undefined &&
      (newestId === undefined || row.custodyBlocker.attemptId === newestId)
        ? row.custodyBlocker
        : undefined;
    const legacyRowNode =
      row.attempts.length === 0
        ? row.plannerNodeId === target || row.orchestratorNodeId === target
        : false;
    const matches =
      matchingPause?.sessionId === target ||
      matchingPause?.nodeId === target ||
      matchingBlocker?.childSessionId === target ||
      matchingBlocker?.nodeId === target ||
      legacyRowNode ||
      row.attempts.some(
        (attempt) =>
          attempt.sessionId === target || attempt.nodeId === target,
      );
    if (matches) refs.add(row.ref);
  }
  for (const entry of tree) {
    if (
      entry.ref !== undefined &&
      (entry.key === target ||
        entry.sessionId === target ||
        entry.nodeId === target)
    ) {
      refs.add(entry.ref);
    }
  }
  return [...refs];
}

/**
 * Resolve the model a Director child should run on from the CURRENT profile.
 *
 * The model-plan resolver only knows the two execution roles, so a Planner
 * maps to its nearest execution role (`builder`, the Read/Explore-capable
 * role) and the error text still says "Planner". An Orchestrator maps to
 * `orchestrator` directly.
 */
export function resolveDirectorChildModelPlan(input: {
  kind: "planner" | "orchestrator";
  roleModel?: ModelPlanRef | null;
  fallbackModel?: ModelLimits | null;
  lookupLimits?: (ref: {
    provider: string;
    id: string;
  }) => ModelLimitsLookup | undefined;
}): ModelPlanResult {
  return resolveModelPlan({
    role: input.kind === "planner" ? "builder" : "orchestrator",
    roleName: input.kind === "planner" ? "Planner" : "Orchestrator",
    roleModel: input.roleModel,
    fallbackModel: input.fallbackModel,
    lookupLimits: input.lookupLimits,
  });
}

/**
 * Resolve one resume target. With no id it addresses the first unresolved row;
 * with an id it must name exactly one row, and that row must still be the first
 * unresolved one (milestones stay ordered).
 */
export function resolveDirectorResumeTarget(
  run: DirectorRun,
  input: DirectorResumeTargetInput = {},
): DirectorResumeTarget {
  const terminal = terminalRun(run);
  if (terminal) return terminal;
  const first = firstUnresolvedRow(run);
  if (!first) {
    return {
      ok: false,
      code: "no_open_milestone",
      reason: "No open milestone can be resumed.",
    };
  }

  let row = first;
  if (input.sessionId !== undefined) {
    const target = input.sessionId.trim();
    if (!target) {
      return { ok: false, code: "resume_target_unknown", reason: "An empty resume id is not a target." };
    }
    const refs = refsForId(run, target, input.tree ?? []);
    if (refs.length === 0) {
      return {
        ok: false,
        code: "resume_target_unknown",
        reason: `No owned attempt, pause or worktree node matches ${target}.`,
      };
    }
    if (refs.length > 1) {
      return {
        ok: false,
        code: "resume_target_ambiguous",
        reason: `${target} matches more than one milestone (${refs.join(", ")}); name the milestone ref instead.`,
      };
    }
    const matched = run.rows.find((candidate) => candidate.ref === refs[0]);
    if (!matched) {
      return {
        ok: false,
        code: "resume_target_unknown",
        reason: `No milestone record for ${target}.`,
      };
    }
    if (matched.ref !== first.ref) {
      return {
        ok: false,
        code: "resume_target_not_current",
        reason: `Milestone ${matched.ref} is not the first unresolved milestone (${first.ref}); milestones stay ordered.`,
      };
    }
    row = matched;
  }

  const identity = sessionIdentity(row, input.nodeIdentity);
  const role = roleFor(row, identity.attempt);
  const live = input.live;
  const warm =
    live !== undefined &&
    identity.attempt !== undefined &&
    live.attemptId === identity.attempt.attemptId &&
    live.phase !== "disposed" &&
    live.phase !== "idle";

  if (warm) {
    return {
      ok: true,
      mode: "warm",
      ref: row.ref,
      role,
      attempt: identity.attempt,
      ...(live?.sessionId ?? identity.sessionId
        ? { sessionId: live?.sessionId ?? identity.sessionId }
        : {}),
      ...(identity.sessionFile ? { sessionFile: identity.sessionFile } : {}),
      ...(live?.nodeId ?? identity.nodeId
        ? { nodeId: live?.nodeId ?? identity.nodeId }
        : {}),
      reason: `Continue the retained ${role} child for milestone ${row.ref}.`,
    };
  }

  // A failed verdict is never handled by reopen: reopen re-admits the plan and
  // then calls approve, which refuses a failed verdict. Re-review wins.
  if (row.status === "plan_ready" && row.reviewVerdict === "failed") {
    return {
      ok: true,
      mode: "re-review",
      ref: row.ref,
      role: "planner",
      ...(identity.attempt === undefined ? {} : { attempt: identity.attempt }),
      ...(identity.sessionId === undefined
        ? {}
        : { sessionId: identity.sessionId }),
      ...(identity.sessionFile === undefined
        ? {}
        : { sessionFile: identity.sessionFile }),
      ...(identity.nodeId === undefined ? {} : { nodeId: identity.nodeId }),
      ...(row.planPath === undefined ? {} : { planPath: row.planPath }),
      ...(row.planHash === undefined ? {} : { planHash: row.planHash }),
      ...(row.planHashBody === undefined
        ? {}
        : { planHashBody: row.planHashBody }),
      reason: `Re-review the exact plan for milestone ${row.ref} after a failed review.`,
    };
  }

  if (identity.sessionFile !== undefined) {
    return {
      ok: true,
      mode: "reopen",
      ref: row.ref,
      role,
      ...(identity.attempt === undefined ? {} : { attempt: identity.attempt }),
      ...(identity.sessionId === undefined
        ? {}
        : { sessionId: identity.sessionId }),
      sessionFile: identity.sessionFile,
      ...(identity.nodeId === undefined ? {} : { nodeId: identity.nodeId }),
      reason: `Reopen the saved ${role} session for milestone ${row.ref}.`,
    };
  }

  if (role === "orchestrator" && row.planPath === undefined) {
    return {
      ok: false,
      code: "resume_plan_missing",
      reason: `Milestone ${row.ref} has no reviewed plan to re-admit; run /director retry for a Planner attempt.`,
    };
  }
  return {
    ok: true,
    mode: "readmit",
    ref: row.ref,
    role,
    ...(identity.attempt === undefined ? {} : { attempt: identity.attempt }),
    ...(identity.sessionId === undefined ? {} : { sessionId: identity.sessionId }),
    reason: `Re-admit the ${role} for milestone ${row.ref} on its recorded plan.`,
  };
}
