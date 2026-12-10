/**
 * Workflow Extension — `/worktree` command surface.
 *
 * Pure parsing/help/completions. The command handler in `index.ts` supplies the
 * current identity and store; this module never reads a file or a session.
 * The feature is read-only by design: ancestors can inspect, but accept/close
 * stays with the direct parent's existing domain tools.
 */

import { sanitizeWorktreeId } from "./worktree-model.ts";

export const WORKTREE_VERBS = ["open", "status", "tree", "show", "help"] as const;

export type WorktreeVerb = (typeof WORKTREE_VERBS)[number];

export interface WorktreeInvocation {
  verb: WorktreeVerb;
  /** Present only for `show`. */
  nodeId?: string;
}

export type WorktreeParseResult =
  | { ok: true; value: WorktreeInvocation }
  | { ok: false; error: string };

export interface WorktreeCompletionItem {
  value: string;
  label: string;
  description?: string;
}

const VERB_DESCRIPTIONS: Record<WorktreeVerb, string> = {
  open: "live tree + owner-routed pause/resume/steer; abort is whole-run on the direct child or child-scoped on a nested row",
  status: "full/active-path status of this session's worktree (not the compact projection)",
  tree: "full indented tree (max 40 rows)",
  show: "detail for one node (read-only)",
  help: "show this help",
};

/** Parse `/worktree [open|status|tree|show <nodeId>|help]`. Never throws. */
export function parseWorktreeInvocation(args: string): WorktreeParseResult {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { ok: true, value: { verb: "open" } };
  const rawVerb = (tokens[0] ?? "").toLowerCase();
  if (rawVerb === "help" || rawVerb === "--help" || rawVerb === "-h") {
    if (tokens.length > 1) return { ok: false, error: "help takes no arguments" };
    return { ok: true, value: { verb: "help" } };
  }
  if (rawVerb === "open" || rawVerb === "status" || rawVerb === "tree") {
    if (tokens.length > 1) {
      return { ok: false, error: `${rawVerb} takes no arguments` };
    }
    return { ok: true, value: { verb: rawVerb } };
  }
  if (rawVerb === "show") {
    if (tokens.length < 2) {
      return { ok: false, error: "show requires a node id" };
    }
    if (tokens.length > 2) {
      return { ok: false, error: "show takes exactly one node id" };
    }
    const nodeId = sanitizeWorktreeId(tokens[1]);
    if (!nodeId) {
      return { ok: false, error: `invalid node id: ${String(tokens[1])}` };
    }
    return { ok: true, value: { verb: "show", nodeId } };
  }
  return {
    ok: false,
    error: `unknown worktree verb "${String(tokens[0])}"; expected status, tree, show or help`,
  };
}

export function formatWorktreeHelp(): string {
  return [
    "/worktree — session worktree (read-only)",
    "  /worktree                 live tree + pause/resume/abort/steer overlay",
    "                             p pause  r resume  a abort  s steer  e details  Esc close",
    "                             a is whole-run on the direct child; on a nested row it stops only that session/round through its parent.",
    "  /worktree status          full/active-path status of this session's tree",
    "  /worktree tree            full indented tree (max 40 rows)",
    "  /worktree show <nodeId>   detail for one node (read-only)",
    "  /worktree help            this help",
    "",
    "On by default: set workflow.worktree.enabled=false to opt back into the",
    "legacy in-memory reviewer/builder path.",
    "Ancestors can inspect; accept/close stays with the direct parent session.",
  ].join("\n");
}

export function disabledWorktreeNotice(): string {
  return [
    "Session worktree is disabled (workflow.worktree.enabled=false).",
    "Reviewer and Build children run in-memory again; Director children still",
    "persist their own session file for reports.",
  ].join("\n");
}

/**
 * Completion items. Verbs are offered for the first token; `show ` offers the
 * node ids the caller passes (the command handler reads the current store).
 */
export function worktreeCompletionItems(
  prefix: string,
  nodeIds: readonly string[] = [],
): WorktreeCompletionItem[] {
  const text = prefix.replace(/^\s+/, "");
  const firstSpace = text.indexOf(" ");
  if (firstSpace === -1) {
    const needle = text.toLowerCase();
    return WORKTREE_VERBS.filter((verb) => verb.startsWith(needle)).map(
      (verb) => ({
        value: verb,
        label: verb,
        description: VERB_DESCRIPTIONS[verb],
      }),
    );
  }
  const verb = text.slice(0, firstSpace).toLowerCase();
  if (verb !== "show") return [];
  const nodeNeedle = text.slice(firstSpace + 1).toLowerCase();
  return [...new Set(nodeIds)]
    .filter((nodeId) => nodeId.toLowerCase().startsWith(nodeNeedle))
    .sort()
    .map((nodeId) => ({ value: `show ${nodeId}`, label: nodeId }));
}
