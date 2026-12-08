/**
 * Workflow Extension — Director commit bridge.
 *
 * A nested Orchestrator never touches Git. It records a bounded
 * `DirectorCommitRequest` on the row; the Director applies that request after
 * the milestone settles. The request is validated twice (protocol + path
 * safety) before the shared `applyRowCommit` runs.
 */

import path from "node:path";

import {
  parseDirectorCommitRequest,
  type DirectorCommitRequest,
} from "./director-protocol.ts";
import {
  applyRowCommit,
  type RowCommitExec,
  type RowCommitOutcome,
} from "./row-commit.ts";

const MAX_PATHS = 200;

/** A bounded reason the request must not be applied, or undefined. */
export function unsafeCommitRequest(
  request: DirectorCommitRequest,
): string | undefined {
  if (request.paths.length === 0) return "no paths";
  if (request.paths.length > MAX_PATHS) return "too many paths";
  for (const entry of request.paths) {
    if (path.isAbsolute(entry)) return `absolute path ${entry}`;
    if (entry.split(/[\\/]/).includes("..")) {
      return `path escapes the repo: ${entry}`;
    }
  }
  return undefined;
}

export async function applyDirectorCommit(
  raw: unknown,
  exec: RowCommitExec,
  now: () => number = Date.now,
): Promise<RowCommitOutcome> {
  const parsed = parseDirectorCommitRequest(raw);
  if (!parsed.ok) {
    return {
      state: "skipped",
      reason: "invalid_request",
      at: now(),
      note: `No commit: ${parsed.reason}.`,
    };
  }
  const request = parsed.value;
  const unsafe = unsafeCommitRequest(request);
  if (unsafe) {
    return {
      state: "skipped",
      reason: "unsafe_request",
      at: now(),
      note: `No commit: ${unsafe}.`,
    };
  }
  return applyRowCommit(
    {
      repoRoot: request.repoRoot,
      paths: request.paths,
      message: request.message,
      baselineHead: request.baselineHead,
      head: request.head,
      baselineDirty: request.baselineDirty,
    },
    exec,
    now,
  );
}
