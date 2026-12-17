/**
 * Workflow Extension — attempt-scoped child continuation policy (pure).
 *
 * One boundary only: before an in-process Build child settles into a normal
 * final, decide whether that SAME child and attempt still holds authorized open
 * work with demonstrated progress. This is not repair after a report, not
 * auto-acceptance and not a second orchestrator:
 *
 *   - it binds run/row/attempt/generation/contract/root, so a stale callback is
 *     ignored instead of continuing a newer round;
 *   - it stops on any user/policy/model/context/pending-message blocker;
 *   - it stops when nothing progressed since the last boundary (no-progress);
 *   - it caps itself so one attempt cannot loop forever;
 *   - it never fabricates a report and never marks a row accepted.
 *
 * Host-free and side-effect free: `index.ts` owns the live facts and the SDK
 * boundary; this module only returns a decision.
 */

import type { ProgressRecord } from "./direct-build-progress.ts";

export const CHILD_CONTINUATION_CUSTOM_TYPE = "workflow-child-continue";
/** No arbitrary per-attempt boundary cap; healthy work is bounded by progress/authorized limits. */
export const MAX_CHILD_CONTINUATIONS = Number.POSITIVE_INFINITY;

export interface ChildContinuationIdentity {
  runId: string;
  rowRef: string;
  attemptId: string;
  /** Local monotonic boundary counter for this child invocation. */
  generation: number;
  contractKey: string;
  root: string;
}

export interface ChildTodoSnapshot {
  total: number;
  completed: number;
  open: readonly { ref?: string; text: string }[];
  /** Content digest of the whole local list (statuses included). */
  digest: string;
}

export interface ChildContinuationBoundary extends ChildContinuationIdentity {
  completed: number;
  digest: string;
}

export interface ChildContinuationBlockers {
  /** The user stopped or paused the invocation. */
  userStopped: boolean;
  /** A policy refusal (commit/folder/read/write/shell) ended the work. */
  policyRefusal: boolean;
  /** Host messages are queued; the next turn belongs to them. */
  pendingMessages: boolean;
  /** The context window is effectively exhausted. */
  contextLimited: boolean;
  /** The model/provider reported a blocker. */
  modelBlocked: boolean;
}

export interface ChildContinuationInput {
  identity: ChildContinuationIdentity;
  todos: ChildTodoSnapshot;
  lastBoundary?: ChildContinuationBoundary;
  continuationsUsed: number;
  blockers: ChildContinuationBlockers;
  /** Independently observed productive evidence since the last boundary. */
  evidence?: ProgressRecord | null;
  /** Production requires evidence even at the first boundary. */
  requireEvidence?: boolean;
}

export type ChildContinuationDecision =
  | {
      action: "continue";
      reason: "productive-open-work";
      text: string;
      boundary: ChildContinuationBoundary;
    }
  | {
      action: "stop";
      reason:
        | "no-open-work"
        | "blocker"
        | "no-progress"
        | "cap"
        | "stale"
        | "unsupported";
    };

function sameIdentity(
  boundary: ChildContinuationBoundary,
  identity: ChildContinuationIdentity,
): boolean {
  return (
    boundary.runId === identity.runId &&
    boundary.rowRef === identity.rowRef &&
    boundary.attemptId === identity.attemptId &&
    boundary.generation === identity.generation &&
    boundary.contractKey === identity.contractKey &&
    boundary.root === identity.root
  );
}

function blockerName(blockers: ChildContinuationBlockers): string | undefined {
  if (blockers.userStopped) return "the user stopped or paused";
  if (blockers.policyRefusal) return "a policy refusal";
  if (blockers.pendingMessages) return "queued host messages";
  if (blockers.contextLimited) return "the context window limit";
  if (blockers.modelBlocked) return "a model/provider blocker";
  return undefined;
}

/** The bounded continuation instruction; never includes a prompt or command. */
export function childContinuationText(open: readonly { text: string }[]): string {
  const names = open
    .slice(0, 5)
    .map((item) => item.text.trim().slice(0, 80))
    .filter(Boolean);
  return [
    "[continuation] Your final answer did not close this attempt: the row still has open local work.",
    names.length > 0 ? `Open item(s): ${names.join("; ")}.` : "",
    "Continue the SAME attempt and the SAME task-local TODO list. Do not create, clear or reset the list; keep one item in progress.",
    "The original elapsed, tool and request limits still apply and are not replenished. Do not claim acceptance and do not fabricate a report.",
    "If the remaining work is genuinely blocked, settle and report the exact blocker; otherwise finish the open item(s) and settle.",
  ]
    .filter(Boolean)
    .join(" ");
}

export function decideChildContinuation(
  input: ChildContinuationInput,
): ChildContinuationDecision {
  // A boundary recorded for a different round is stale, never adopted.
  if (input.lastBoundary && !sameIdentity(input.lastBoundary, input.identity)) {
    return { action: "stop", reason: "stale" };
  }
  if (blockerName(input.blockers) !== undefined) {
    return { action: "stop", reason: "blocker" };
  }
  if (input.todos.open.length === 0) {
    return { action: "stop", reason: "no-open-work" };
  }
  if (input.continuationsUsed >= MAX_CHILD_CONTINUATIONS) {
    return { action: "stop", reason: "cap" };
  }
  const productive = input.evidence?.meaningful === true;
  if (input.requireEvidence === true && !productive) {
    const firstBoundary = !input.lastBoundary;
    const unchangedTodo =
      firstBoundary ||
      (input.todos.completed <= input.lastBoundary!.completed &&
        input.todos.digest === input.lastBoundary!.digest);
    if (unchangedTodo) return { action: "stop", reason: "no-progress" };
  } else if (
    !productive &&
    input.lastBoundary &&
    input.todos.completed <= input.lastBoundary.completed &&
    input.todos.digest === input.lastBoundary.digest
  ) {
    return { action: "stop", reason: "no-progress" };
  }
  return {
    action: "continue",
    reason: "productive-open-work",
    text: childContinuationText(input.todos.open),
    boundary: {
      ...input.identity,
      completed: input.todos.completed,
      digest: input.todos.digest,
    },
  };
}
