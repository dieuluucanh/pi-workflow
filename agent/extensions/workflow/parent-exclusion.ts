/**
 * Workflow Extension — parent/child worktree exclusion (pure).
 *
 * The Orchestrator parent has full Build permissions, but a worktree may have
 * only one writer. While an in-process Build child is starting, running or
 * settling, the parent may read, inspect and use its TODO list, but it must not
 * mutate the same root. The managed child itself is exempt: it owns the
 * worktree. After the child settles or is paused, the parent is allowed again.
 *
 * The decision is pure and exported so it can be unit-tested without a live
 * child. When the command classifier cannot prove a shell command is
 * read-only, the answer is "refuse".
 */

import { FILE_WRITE_TOOLS } from "./edit-policy.ts";
import { analyzeCommand } from "./permissions.ts";
import type { OrchestratorChildPhase } from "./orchestrator-child-controller.ts";
import { ORCHESTRATOR_CHILD_OWNED_PHASES } from "./orchestrator-child-controller.ts";

/**
 * Child phases in which the child owns the worktree.
 *
 * `reported` is included deliberately: the child/session is retained warm for a
 * bounded continuation, so a parent mutation would race that continuation and
 * make the child's retained context stale. Release (accept or fresh retry)
 * first. `paused` stays excluded: a paused child is not writing, and the parent
 * may inspect/fix between rounds. The shared controller predicate is the
 * authority for "owned"; this gate narrows it to exclusive writers.
 */
export const EXCLUSIVE_CHILD_PHASES: readonly OrchestratorChildPhase[] =
  ORCHESTRATOR_CHILD_OWNED_PHASES.filter((phase) => phase !== "paused");

export interface ParentMutationInput {
  /** False for the managed child (identity set) — it is never refused. */
  parent: boolean;
  /** True when this session has a bound Orchestrator run. */
  hasRun: boolean;
  childPhase?: OrchestratorChildPhase;
  /** True while a durable parent-run user pause fences advancement/mutation. */
  userPaused?: boolean;
  toolName: string;
  /** The `command` input for `bash`; ignored for other tools. */
  command?: unknown;
}

export type ParentMutationDecision =
  | { refuse: false }
  | { refuse: true; reason: string };

export const PARENT_MUTATION_REFUSAL =
  "A Build child owns this worktree (including a report-ready warm child). Wait for its report, continue/accept it, or run /orchestrator pause or /orchestrator abort before editing.";

function refuse(): ParentMutationDecision {
  return { refuse: true, reason: PARENT_MUTATION_REFUSAL };
}

/**
 * True unless every shell segment is provably non-mutating.
 *
 * `git add/commit/push` is not classified as a file write (the commit policy
 * owns it) but it still changes the repository the child is working in, so it
 * counts as a mutation here.
 */
export function shellCommandMayMutate(command: unknown): boolean {
  if (typeof command !== "string" || !command.trim()) return true;
  const analysis = analyzeCommand(command);
  if (analysis.mutating) return true;
  if (analysis.forbiddenSyntax) return true;
  return analysis.segments.some((segment) => segment.gitCommit !== null);
}

export function parentMutationRefusal(
  input: ParentMutationInput,
): ParentMutationDecision {
  if (!input.parent || !input.hasRun) return { refuse: false };
  const tool = input.toolName.trim().toLowerCase();
  const mutating =
    FILE_WRITE_TOOLS.includes(tool) ||
    tool === "powershell" ||
    (tool === "bash" && shellCommandMayMutate(input.command));
  if (input.userPaused === true && mutating) {
    return {
      refuse: true,
      reason:
        "The Orchestrator run is paused by the user; mutations, commits and other advancing effects are fenced until an explicit /orchestrator resume or orchestrator_resume. The pause was kept.",
    };
  }
  if (!input.childPhase || !EXCLUSIVE_CHILD_PHASES.includes(input.childPhase)) {
    return { refuse: false };
  }
  if (mutating) return refuse();
  return { refuse: false };
}

// ── Parent custody fence ─────────────────────────────────────────────
//
// The point-in-time `parentMutationRefusal` check is not enough for SDK
// parallel tool batches: every `tool_call` preparation runs before any
// execution, so a `write` prepared while the child is idle can execute beside
// a child admitted by a later `dispatch` in the same batch. The fence reserves
// the parent's intent to mutate at preparation, and child admission re-checks
// it synchronously. Reservations are process-local and never persisted.

export interface CustodyReservation {
  toolCallId: string;
  toolName: string;
  /** Canonical worktree, or `*` for a conservative session-wide reservation. */
  scope: string;
  generation: number;
  at: number;
}

export interface CustodyFence {
  /**
   * Reserve a mutation before execution. Fails when an overlapping reservation
   * exists (any `*` overlaps everything) or the generation is stale.
   */
  reserve(input: {
    toolCallId: string;
    toolName: string;
    scope?: string;
    generation?: number;
  }): { ok: true; reservation: CustodyReservation } | { ok: false; reason: string };
  /** Release exactly one reservation (idempotent). */
  release(toolCallId: string): void;
  /** True while any reservation overlaps this scope. */
  held(scope?: string): boolean;
  /** Invalidate outstanding reservations (branch/run/session change). */
  invalidate(): void;
  generation(): number;
  reservations(): readonly CustodyReservation[];
}

export function custodyScope(root: string | undefined): string {
  if (!root || !root.trim()) return "*";
  return root.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export const PARENT_CUSTODY_REFUSAL =
  "Another parent tool is still executing against this worktree. Wait for it to finish, then retry; nothing was changed.";

export function createParentCustodyFence(
  now: () => number = Date.now,
): CustodyFence {
  let gen = 0;
  const active = new Map<string, CustodyReservation>();

  const overlaps = (left: string, right: string): boolean =>
    left === "*" || right === "*" || left === right;

  return {
    reserve(input) {
      if (input.generation !== undefined && input.generation !== gen) {
        return { ok: false, reason: PARENT_CUSTODY_REFUSAL };
      }
      const scope = custodyScope(input.scope);
      for (const entry of active.values()) {
        if (overlaps(entry.scope, scope)) {
          return { ok: false, reason: PARENT_CUSTODY_REFUSAL };
        }
      }
      const reservation: CustodyReservation = {
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        scope,
        generation: gen,
        at: now(),
      };
      active.set(input.toolCallId, reservation);
      return { ok: true, reservation };
    },
    release(toolCallId) {
      active.delete(toolCallId);
    },
    held(scope) {
      const target = custodyScope(scope);
      for (const entry of active.values()) {
        if (overlaps(entry.scope, target)) return true;
      }
      return false;
    },
    invalidate() {
      gen += 1;
      active.clear();
    },
    generation() {
      return gen;
    },
    reservations() {
      return [...active.values()];
    },
  };
}
