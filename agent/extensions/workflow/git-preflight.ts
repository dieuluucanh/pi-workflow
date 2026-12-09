/**
 * Workflow Extension — read-only Git readiness + candidate-path policy.
 *
 * One module owns the questions every Git-writing lane must answer BEFORE it
 * stages anything:
 *
 *   - is there a readable HEAD (an unborn repository cannot host a baseline),
 *   - is the index conflicted,
 *   - is any candidate path protected by the resolved sensitive/folder/harness
 *     policy,
 *   - is a candidate absolute, escaping, or outside the resolved root.
 *
 * Pure: the caller injects the observed values and the policy predicates. The
 * same refusal set is used by the Director preflight, the Director commit
 * bridge and the accepted-row commit path, so a second filter cannot drift.
 */

export const GIT_PREFLIGHT_MAX_PATHS = 200;

export type GitPreflightCode =
  | "no_repo"
  | "unborn"
  | "head_unreadable"
  | "unmerged_index"
  | "protected_path"
  | "excluded_path"
  | "uncertain_path"
  | "custody_conflict";

export type GitPreflightResult =
  | {
      ok: true;
      head: string;
      /**
       * Logical index identity (path/mode/blob/stage), not mtime: a later
       * change means the admitted baseline moved.
       */
      indexFingerprint: string;
    }
  | { ok: false; code: GitPreflightCode; reason: string; path?: string };

/**
 * Stable fingerprint of the logical index. Accepts `git ls-files -s -z`
 * entries ("<mode> <oid> <stage>\t<path>\0"). Order-independent; ignores
 * stat-cache churn and file mtimes.
 */
export function logicalIndexFingerprint(listing: string): string {
  const parts = String(listing ?? "")
    .split("\0")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf("\t");
      if (tab < 0) return entry;
      return `${entry.slice(0, tab)} ${entry.slice(tab + 1)}`;
    })
    .sort();
  let h = 0x811c9dc5;
  const text = parts.join("\n");
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `idx-${(h >>> 0).toString(16).padStart(8, "0")}-${text.length}`;
}

export interface GitPreflightInput {
  /** The repository the lane would write to. */
  repoRoot: string;
  /** The resolved HEAD, or undefined when the repository has no commit yet. */
  head: string | undefined;
  /** Why HEAD could not be read, when a read failed for another reason. */
  headError?: string;
  /** Why the index could not be read; a failed probe is never a clean index. */
  indexError?: string;
  /** Paths currently staged in the index. */
  stagedPaths?: readonly string[];
  /** Unmerged index entries (`git ls-files -u`). */
  unmergedPaths?: readonly string[];
  /** A predicate returning a reason when the path is protected by policy. */
  protectedReason?: (path: string) => string | undefined;
  /** A predicate returning a reason when the path is excluded by scope. */
  excludedReason?: (path: string) => string | undefined;
  /** A host-reported custody conflict (another owner holds the worktree). */
  custodyConflict?: string;
  /** `git ls-files -s -z` output for the logical index identity. */
  indexListing?: string;
  /** Why the logical index could not be listed (separate from staged paths). */
  indexListingError?: string;
}

/**
 * Decide whether an execution lane may produce a Git baseline. A blocker is
 * reported, never worked around: no placeholder commit, no bulk staging.
 */
export function evaluateGitPreflight(
  input: GitPreflightInput,
): GitPreflightResult {
  if (!input.repoRoot.trim()) {
    return {
      ok: false,
      code: "no_repo",
      reason: "the repository root is empty; no baseline can be verified",
    };
  }
  if (input.custodyConflict) {
    return {
      ok: false,
      code: "custody_conflict",
      reason: input.custodyConflict,
    };
  }
  if (input.head === undefined) {
    if (input.headError) {
      return {
        ok: false,
        code: "head_unreadable",
        reason: `HEAD could not be read: ${input.headError}`,
      };
    }
    return {
      ok: false,
      code: "unborn",
      reason:
        "the repository has no commit yet; the Director Git lane needs a reviewed, human-owned baseline before it can record evidence",
    };
  }
  if (!/^[0-9a-f]{4,64}$/i.test(input.head.trim())) {
    return {
      ok: false,
      code: "head_unreadable",
      reason: "HEAD did not resolve to a commit object",
    };
  }
  if (input.indexError) {
    return {
      ok: false,
      code: "unmerged_index",
      reason: `the Git index could not be read: ${input.indexError}`,
    };
  }
  const unmerged = input.unmergedPaths ?? [];
  if (unmerged.length > 0) {
    return {
      ok: false,
      code: "unmerged_index",
      reason: `the index has ${unmerged.length} unmerged path(s); resolve the conflict first`,
      ...(unmerged[0] === undefined ? {} : { path: unmerged[0] }),
    };
  }
  const staged = [...new Set(input.stagedPaths ?? [])].slice(
    0,
    GIT_PREFLIGHT_MAX_PATHS,
  );
  for (const path of staged) {
    const protectedReason = input.protectedReason?.(path);
    if (protectedReason) {
      return {
        ok: false,
        code: "protected_path",
        reason: `a staged path is protected by policy: ${protectedReason}`,
        path,
      };
    }
    const excludedReason = input.excludedReason?.(path);
    if (excludedReason) {
      return {
        ok: false,
        code: "excluded_path",
        reason: `a staged path is excluded by policy: ${excludedReason}`,
        path,
      };
    }
  }
  if (input.indexListingError) {
    return {
      ok: false,
      code: "unmerged_index",
      reason: `the logical Git index could not be read: ${input.indexListingError}`,
    };
  }
  return {
    ok: true,
    head: input.head.trim(),
    indexFingerprint: logicalIndexFingerprint(input.indexListing ?? ""),
  };
}

/** One admitted repository baseline (primary or a declared secondary root). */
export interface RepoBaseline {
  root: string;
  head: string;
  indexFingerprint: string;
}

export type RepoBaselineDrift =
  | { ok: true }
  | { ok: false; root: string; reason: string };

/**
 * Compare the frozen baselines with currently observed repository identities.
 * Every root the run will touch must still match, including secondary roots
 * declared after the primary was admitted. Pure: performs no Git work.
 */
export function compareRepoBaselines(
  baselines: readonly RepoBaseline[],
  observed: ReadonlyMap<string, RepoBaseline | undefined>,
): RepoBaselineDrift {
  for (const baseline of baselines) {
    const current = observed.get(baseline.root);
    if (!current) {
      return {
        ok: false,
        root: baseline.root,
        reason: "the admitted repository is no longer readable or resolvable",
      };
    }
    if (current.head !== baseline.head) {
      return {
        ok: false,
        root: baseline.root,
        reason: "HEAD moved since admission",
      };
    }
    if (current.indexFingerprint !== baseline.indexFingerprint) {
      return {
        ok: false,
        root: baseline.root,
        reason: "the logical index changed since admission",
      };
    }
  }
  return { ok: true };
}

/** The host-supplied predicates a candidate path must satisfy. */
export interface CandidatePathPolicy {
  maxPaths?: number;
  protectedReason?: (path: string) => string | undefined;
  excludedReason?: (path: string) => string | undefined;
  uncertain?: (path: string) => boolean;
}

export type CandidatePathRefusalCode =
  | "no_paths"
  | "too_many_paths"
  | "absolute_path"
  | "path_escape"
  | "protected_path"
  | "excluded_path"
  | "uncertain_path";

export type CandidatePathResult =
  | { ok: true; paths: string[] }
  | {
      ok: false;
      code: CandidatePathRefusalCode;
      reason: string;
      path?: string;
    };

/**
 * The ONE candidate-path policy. Validates literal, canonical-safe paths and
 * applies the resolved policy predicates. Mutates nothing.
 */
export function validateCandidatePaths(input: {
  paths: readonly string[];
  maxPaths?: number;
  protectedReason?: (path: string) => string | undefined;
  excludedReason?: (path: string) => string | undefined;
  uncertain?: (path: string) => boolean;
}): CandidatePathResult {
  const maxPaths = Math.min(
    input.maxPaths ?? GIT_PREFLIGHT_MAX_PATHS,
    GIT_PREFLIGHT_MAX_PATHS,
  );
  if (input.paths.length === 0) {
    return { ok: false, code: "no_paths", reason: "no paths" };
  }
  if (input.paths.length > maxPaths) {
    return {
      ok: false,
      code: "too_many_paths",
      reason: "too many paths",
    };
  }
  const paths: string[] = [];
  for (const raw of input.paths) {
    const path = raw.trim();
    if (!path) {
      return { ok: false, code: "no_paths", reason: "an empty path was requested" };
    }
    if (isAbsolutePath(path)) {
      return {
        ok: false,
        code: "absolute_path",
        reason: `absolute path ${path}`,
        path,
      };
    }
    if (path.split(/[\\/]/).includes("..")) {
      return {
        ok: false,
        code: "path_escape",
        reason: `path escapes the repository: ${path}`,
        path,
      };
    }
    if (!paths.includes(path)) paths.push(path);
  }
  for (const path of paths) {
    if (input.uncertain?.(path)) {
      return {
        ok: false,
        code: "uncertain_path",
        reason: `the target could not be resolved safely: ${path}`,
        path,
      };
    }
    const protectedReason = input.protectedReason?.(path);
    if (protectedReason) {
      return {
        ok: false,
        code: "protected_path",
        reason: `path is protected by policy: ${protectedReason}`,
        path,
      };
    }
    const excludedReason = input.excludedReason?.(path);
    if (excludedReason) {
      return {
        ok: false,
        code: "excluded_path",
        reason: `path is excluded by policy: ${excludedReason}`,
        path,
      };
    }
  }
  return { ok: true, paths };
}

/** Windows drive letters, UNC roots and POSIX roots. */
export function isAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") || path.startsWith("/");
}
