/**
 * Workflow Extension — shared accepted-row commit helper.
 *
 * Pi-free: the caller injects the Git executor and the clock. The Director's
 * commit bridge and any future accepted-row path use ONE implementation, so a
 * second Git path cannot drift. A failure leaves acceptance intact.
 */

export interface RowCommitGitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type RowCommitExec = (
  args: string[],
  cwd: string,
) => Promise<RowCommitGitResult> | RowCommitGitResult;

export interface RowCommitInput {
  repoRoot: string;
  paths: string[];
  message: string;
  baselineHead: string;
  head: string;
  baselineDirty: string[];
}

export interface RowCommitOutcome {
  state: "committed" | "uncommitted" | "skipped";
  reason?: string;
  head?: string;
  paths?: string[];
  at: number;
  note: string;
}

function note(value: string, max = 400): string {
  return value.replace(/\s+/g, " ").trim().slice(0, max);
}

export async function applyRowCommit(
  input: RowCommitInput,
  exec: RowCommitExec,
  now: () => number = Date.now,
): Promise<RowCommitOutcome> {
  if (input.head !== input.baselineHead) {
    return {
      state: "uncommitted",
      reason: "head_moved",
      at: now(),
      note: "No commit: HEAD moved after the attempt baseline.",
    };
  }
  const baselineDirty = new Set(input.baselineDirty);
  const paths = [...new Set(input.paths)].filter(
    (entry) => entry && !baselineDirty.has(entry),
  );
  if (paths.length === 0) {
    return {
      state: "skipped",
      reason: "no_paths",
      at: now(),
      note: "No commit: no row-owned paths remain after baseline-dirty paths are excluded.",
    };
  }
  const live = await exec(["rev-parse", "HEAD"], input.repoRoot);
  if (live.exitCode !== 0) {
    return {
      state: "uncommitted",
      reason: "head_unreadable",
      at: now(),
      note: "No commit: the current HEAD could not be verified.",
    };
  }
  if (live.stdout.trim() !== input.baselineHead) {
    return {
      state: "uncommitted",
      reason: "head_moved",
      at: now(),
      note: "No commit: HEAD moved after the attempt baseline.",
    };
  }
  const add = await exec(["add", "--", ...paths], input.repoRoot);
  if (add.exitCode !== 0) {
    return {
      state: "uncommitted",
      reason: "git_add_failed",
      at: now(),
      note: `No commit: git add failed: ${note(add.stderr)}`,
    };
  }
  const commit = await exec(
    ["commit", "-m", input.message, "--", ...paths],
    input.repoRoot,
  );
  if (commit.exitCode !== 0) {
    return {
      state: "uncommitted",
      reason: "git_commit_failed",
      at: now(),
      note: `No commit: git commit failed: ${note(commit.stderr)}`,
    };
  }
  const after = await exec(["rev-parse", "HEAD"], input.repoRoot);
  return {
    state: "committed",
    ...(after.exitCode === 0 ? { head: after.stdout.trim() } : {}),
    paths,
    at: now(),
    note: `Committed ${paths.length} path(s).`,
  };
}
