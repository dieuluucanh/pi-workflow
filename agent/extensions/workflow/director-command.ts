/**
 * Workflow Extension — `/director` command grammar.
 *
 * One shape, shared with `/review` and `/orchestrator`: a verb table, a parser,
 * help text and prefix-based argument completions. This module is PURE — no Pi,
 * TUI, filesystem or live ports.
 *
 * The registered slash-entry description carries the usage line, so typing
 * `/director` shows the available verbs before a space (Pi's autocomplete only
 * calls `getArgumentCompletions` after one). After a space, the same table is
 * filtered by prefix, with no eligibility ranking.
 */

import {
  splitCommandHead,
  stripOneQuotePair,
  suggestVerb,
} from "./command-text.ts";
import {
  joinArgumentValue,
  suppressExactArgumentMatch,
  type ArgumentCompletion,
} from "./utils.ts";

export const DIRECTOR_COMMAND_NAME = "director" as const;

export type DirectorVerb =
  | "status"
  | "pause"
  | "resume"
  | "review"
  | "delegate-review"
  | "retry"
  | "abort"
  | "skip"
  | "steer"
  | "start"
  | "help";

export type DirectorVerbGroup = "run" | "control" | "help";

export interface DirectorVerbSpec {
  readonly name: DirectorVerb;
  readonly usage: string;
  readonly summary: string;
  readonly group: DirectorVerbGroup;
  /** The argument shape, for completion descriptions. */
  readonly args?: string;
}

export const DIRECTOR_VERBS: readonly DirectorVerbSpec[] = [
  {
    name: "status",
    usage: "/director status",
    summary: "Show the bound run, milestone and owned tree.",
    group: "run",
  },
  {
    name: "start",
    usage: "/director",
    summary: "Author a roadmap or start the bound Director run.",
    group: "run",
  },
  {
    name: "pause",
    usage: "/director pause",
    summary: "Pause every active owned session (subtree, bottom-up).",
    group: "control",
  },
  {
    name: "resume",
    usage: "/director resume [session-id|node-id]",
    summary:
      "Continue a paused or failed child; with no id, the latest failed session.",
    group: "control",
    args: "[session-id|node-id]",
  },
  {
    name: "review",
    usage: "/director review",
    summary:
      "Review the Director roadmap/high-level plan (writable; appends Reviewer Revisions).",
    group: "control",
  },
  {
    name: "delegate-review",
    usage: "/director delegate-review [milestone-ref]",
    summary:
      "Delegate a manual /review to the retained Planner child for one plan_ready milestone.",
    group: "control",
    args: "[milestone-ref]",
  },
  {
    name: "retry",
    usage: "/director retry",
    summary:
      "Reset the current milestone under the recovery preflight (launches no child).",
    group: "control",
  },
  {
    name: "abort",
    usage: "/director abort",
    summary: "Abort the whole run (drains owned descendants).",
    group: "control",
  },
  {
    name: "skip",
    usage: "/director skip",
    summary: "Close the current milestone as skipped.",
    group: "control",
  },
  {
    name: "steer",
    usage: "/director steer <text>",
    summary: "Deliver one bounded note to the live child.",
    group: "control",
    args: "<text>",
  },
  {
    name: "help",
    usage: "/director help [verb]",
    summary: "Show this help.",
    group: "help",
    args: "[verb]",
  },
];

export const DIRECTOR_DESCRIPTION =
  "Director mode: author a roadmap, then dispatch Planner/Orchestrator children. " +
  "Verbs: " +
  DIRECTOR_VERBS.map((spec) => spec.name).join("|") +
  " — /director pause|resume to hold or continue the whole owned tree.";

const VERB_NAMES = DIRECTOR_VERBS.map((spec) => spec.name);

export type DirectorInvocation =
  | { kind: "default" }
  | { kind: "verb"; verb: DirectorVerb; arg?: string };

/** Parse `/director [verb] [arg]`. Pure and total. */
export function parseDirectorCommand(raw: unknown): DirectorInvocation {
  const head = splitCommandHead(raw);
  if (head.head.length === 0) return { kind: "default" };
  const verb = head.head.toLowerCase() as DirectorVerb;
  if (!VERB_NAMES.includes(verb)) {
    // An unknown token is NOT silently ignored: the handler reports the
    // suggestion/usage instead of running a different action.
    return { kind: "default" };
  }
  const arg = stripOneQuotePair(head.rest).trim();
  return {
    kind: "verb",
    verb,
    ...(arg ? { arg } : {}),
  };
}

/**
 * True when the input is an unknown alphabetic first token (a typo). The
 * handler reports `suggestDirectorVerb` and the usage instead of acting.
 */
export function directorUnknownVerb(raw: unknown): string | undefined {
  const head = splitCommandHead(raw);
  if (head.head.length === 0) return undefined;
  if (VERB_NAMES.includes(head.head.toLowerCase() as DirectorVerb)) {
    return undefined;
  }
  return head.head;
}

/** Nearest known verb for a typo, or undefined for a non-command token. */
export function suggestDirectorVerb(token: unknown): string | undefined {
  return suggestVerb(token, VERB_NAMES)?.verb;
}

/** Grouped help lines. */
export function directorHelpLines(verb?: string): string[] {
  const groups: Array<{ title: string; group: DirectorVerbGroup }> = [
    { title: "Run", group: "run" },
    { title: "Control", group: "control" },
    { title: "Help", group: "help" },
  ];
  const wanted = verb?.trim().toLowerCase();
  const specs =
    wanted && VERB_NAMES.includes(wanted as DirectorVerb)
      ? DIRECTOR_VERBS.filter((spec) => spec.name === wanted)
      : DIRECTOR_VERBS;
  const lines: string[] = ["Director commands:"];
  for (const entry of groups) {
    const inGroup = specs.filter((spec) => spec.group === entry.group);
    if (inGroup.length === 0) continue;
    lines.push("", `${entry.title}:`);
    for (const spec of inGroup) {
      lines.push(`  ${spec.usage}`);
      lines.push(`    ${spec.summary}`);
    }
  }
  return lines;
}

export interface DirectorCompletionOptions {
  /** Node keys the run currently owns (resume arguments). */
  anchors?: readonly string[];
  /** Plan-ready milestone refs (delegate-review arguments). */
  milestones?: readonly string[];
}

/**
 * Prefix-filtered completions for the argument position. All verbs are
 * offered regardless of runtime eligibility (the handler refuses an illegal
 * one with a typed reason); `resume`/`review` additionally complete node ids,
 * and `steer` returns nothing (free text).
 */
export function directorCompletionItems(
  prefix: string,
  options: DirectorCompletionOptions = {},
): ArgumentCompletion[] {
  const text = prefix ?? "";
  const head = splitCommandHead(text);
  const first = head.head.toLowerCase();
  const exactVerb = VERB_NAMES.find((name) => name === first);

  if (exactVerb === undefined) {
    const items: ArgumentCompletion[] = DIRECTOR_VERBS.filter((spec) =>
      spec.name.startsWith(first),
    ).map((spec) => ({
      value: spec.name,
      label: spec.name,
      description: `${spec.usage} — ${spec.summary}`,
    }));
    return suppressExactArgumentMatch(
      items.map((item) => item.value),
      first,
    )
      ? []
      : items;
  }
  if (exactVerb === "steer" || exactVerb === "review") return [];
  if (exactVerb === "resume") {
    const rest = head.rest.trim();
    const anchors = options.anchors ?? [];
    const items = anchors
      .filter((anchor) => anchor.startsWith(rest))
      .map((anchor) => ({
        value: joinArgumentValue(`${exactVerb} `, anchor),
        label: anchor,
        description: `Pause anchor ${anchor}`,
      }));
    return suppressExactArgumentMatch(
      items.map((item) => item.value),
      text,
    )
      ? []
      : items;
  }
  if (exactVerb === "delegate-review") {
    const rest = head.rest.trim();
    const milestones = options.milestones ?? [];
    const items = milestones
      .filter((ref) => ref.startsWith(rest))
      .map((ref) => ({
        value: joinArgumentValue(`${exactVerb} `, ref),
        label: ref,
        description: `Review milestone ${ref}`,
      }));
    return suppressExactArgumentMatch(
      items.map((item) => item.value),
      text,
    )
      ? []
      : items;
  }
  if (exactVerb === "help") {
    const rest = head.rest.trim();
    const items = DIRECTOR_VERBS.filter((spec) =>
      spec.name.startsWith(rest),
    ).map((spec) => ({
      value: joinArgumentValue("help ", spec.name),
      label: spec.name,
      description: spec.summary,
    }));
    return suppressExactArgumentMatch(
      items.map((item) => item.value),
      text,
    )
      ? []
      : items;
  }
  return [];
}
