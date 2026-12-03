/**
 * Orchestrator command-criterion matching (pure).
 *
 * A row's machine check is about ONE command intent, not a substring of shell
 * text. A check must be proved by a standalone invocation whose argv matches at
 * the executable-token boundary. `echo "npm test"`, a quoted argument, an
 * unrelated chained segment, or a pipeline whose exit status belongs to the
 * last element (`npm test | tail`) is not proof.
 *
 * Legacy checks (`{ match }`) keep working: the match string is tokenized and
 * compared as an argv prefix, so an older persisted criterion keeps its meaning
 * without becoming an arbitrary substring search.
 */

import { scanShell } from "./shell-text.ts";

export type CommandMatchKind = "argv" | "legacy" | "masked" | "none";

export interface CommandCriterionIdentity {
  /** Structured argv criterion (preferred). */
  argv?: readonly string[];
  /** Legacy command text; tokenized into argv for matching. */
  match?: string;
}

export interface CommandMatchResult {
  kind: CommandMatchKind;
  /** Why a compound/masked command cannot prove the criterion. */
  reason?: string;
}

function normalizeWord(value: string): string {
  // Windows paths are case-insensitive; the argv choice itself is not.
  return process.platform === "win32" ? value.replace(/\\/g, "/").toLowerCase() : value.replace(/\\/g, "/");
}

function criterionArgv(
  criterion: CommandCriterionIdentity,
): { argv: string[]; kind: "argv" | "legacy" } | { reason: string } {
  if (Array.isArray(criterion.argv) && criterion.argv.length > 0) {
    if (criterion.argv.some((word) => typeof word !== "string" || !word)) {
      return { reason: "the criterion argv is malformed" };
    }
    return { argv: [...criterion.argv], kind: "argv" };
  }
  const text = typeof criterion.match === "string" ? criterion.match.trim() : "";
  if (!text) return { reason: "no command identity is configured" };
  const scan = scanShell(text);
  if (scan.segments.length !== 1 || scan.segments[0]?.next !== undefined) {
    return {
      reason:
        "the legacy command match is not a single standalone command; re-declare it with a structured argv",
    };
  }
  const words = scan.segments[0].words.map((word) => word.value);
  if (words.length === 0) return { reason: "the legacy command match is empty" };
  return { argv: words, kind: "legacy" };
}

/**
 * Classify whether `command` is a standalone invocation of the criterion.
 *
 * `masked` means the text is compound/piped: the host's single exit status does
 * not belong to the checked command, so it can never satisfy the criterion.
 */
export function classifyCommandMatch(
  command: string,
  criterion: CommandCriterionIdentity,
): CommandMatchResult {
  const wanted = criterionArgv(criterion);
  if ("reason" in wanted) return { kind: "none", reason: wanted.reason };
  const scan = scanShell(command);
  if (scan.segments.length === 0) return { kind: "none" };
  if (scan.segments.length > 1 || scan.segments[0]?.next !== undefined) {
    return {
      kind: "masked",
      reason:
        "the checked command was part of a compound/pipelined invocation, so its exit status cannot be attributed",
    };
  }
  const argv = scan.segments[0].words.map((word) => normalizeWord(word.value));
  const expected = wanted.argv.map(normalizeWord);
  if (argv.length < expected.length) return { kind: "none" };
  for (const [index, word] of expected.entries()) {
    if (argv[index] !== word) return { kind: "none" };
  }
  // A shell redirection does not change the exit status of the command.
  return { kind: wanted.kind };
}
