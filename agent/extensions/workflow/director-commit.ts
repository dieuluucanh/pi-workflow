/**
 * Workflow Extension — Director commit bridge.
 *
 * A nested Orchestrator never touches Git. It records a bounded
 * `DirectorCommitRequest` on the row; the Director applies that request after
 * the milestone settles. The request is validated twice (protocol + path
 * safety) before the shared `applyRowCommit` runs.
 */

import {
  parseDirectorCommitRequest,
  type DirectorCommitRequest,
} from "./director-protocol.ts";
import {
  applyRowCommit,
  type RowCommitExec,
  type RowCommitOutcome,
} from "./row-commit.ts";
import {
  GIT_PREFLIGHT_MAX_PATHS,
  validateCandidatePaths,
  type CandidatePathPolicy,
} from "./git-preflight.ts";

/**
 * A bounded reason the request must not be applied, or undefined.
 *
 * Path safety delegates to the ONE shared candidate-path policy; the policy
 * predicates (sensitive/excluded/uncertain) are supplied by the host root.
 */
export function unsafeCommitRequest(
  request: DirectorCommitRequest,
  policy: CandidatePathPolicy = {},
): string | undefined {
  const result = validateCandidatePaths({
    paths: request.paths,
    maxPaths: GIT_PREFLIGHT_MAX_PATHS,
    ...policy,
  });
  return result.ok ? undefined : result.reason;
}

export async function applyDirectorCommit(
  raw: unknown,
  exec: RowCommitExec,
  now: () => number = Date.now,
  policy: CandidatePathPolicy = {},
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
  const unsafe = unsafeCommitRequest(request, policy);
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

export interface ReconciledCommitGroup {
  repoRoot: string;
  baselineHead: string;
  paths: string[];
  baselineDirty: string[];
  message: string;
  requestIndexes: number[];
}

export type ReconcileResult =
  | { ok: true; groups: ReconciledCommitGroup[] }
  | {
      ok: false;
      code:
        | "invalid_request"
        | "unsafe_request"
        | "ambiguous_candidate"
        | "too_many_paths";
      reason: string;
    };

/**
 * Reconcile a milestone's deferred requests BEFORE any staging.
 *
 * Requests sharing a repository AND baseline become ONE candidate with the
 * union of their paths: applying them one by one against the same baseline is
 * impossible because the first commit moves HEAD. Two different baselines for
 * the same repository are ambiguous and refuse the whole set. A single unsafe
 * path refuses the whole set, so no repository receives a partial candidate.
 */
export function reconcileDirectorCommitRequests(
  raws: readonly unknown[],
  policy: CandidatePathPolicy = {},
): ReconcileResult {
  const parsedRequests: DirectorCommitRequest[] = [];
  for (const raw of raws) {
    const parsed = parseDirectorCommitRequest(raw);
    if (!parsed.ok) {
      return {
        ok: false,
        code: "invalid_request",
        reason: `No commit: ${parsed.reason}.`,
      };
    }
    parsedRequests.push(parsed.value);
  }
  const groups = new Map<string, ReconciledCommitGroup>();
  const baselineByRepo = new Map<string, string>();
  for (const [index, request] of parsedRequests.entries()) {
    const safety = validateCandidatePaths({
      paths: request.paths,
      maxPaths: GIT_PREFLIGHT_MAX_PATHS,
      ...policy,
    });
    if (!safety.ok) {
      return {
        ok: false,
        code: "unsafe_request",
        reason: `No commit: ${safety.reason}.`,
      };
    }
    const repo = request.repoRoot.trim();
    const knownBaseline = baselineByRepo.get(repo);
    if (knownBaseline !== undefined && knownBaseline !== request.baselineHead) {
      return {
        ok: false,
        code: "ambiguous_candidate",
        reason:
          "No commit: deferred requests for one repository disagree on the baseline HEAD; reconcile them before accepting.",
      };
    }
    baselineByRepo.set(repo, request.baselineHead);
    const key = `${repo}\u0000${request.baselineHead}`;
    const existing = groups.get(key);
    if (existing) {
      existing.paths = [...new Set([...existing.paths, ...request.paths])];
      existing.baselineDirty = [
        ...new Set([...existing.baselineDirty, ...request.baselineDirty]),
      ];
      existing.requestIndexes.push(index);
      existing.message = `${existing.message}; ${request.message}`.slice(0, 500);
    } else {
      groups.set(key, {
        repoRoot: repo,
        baselineHead: request.baselineHead,
        paths: [...request.paths],
        baselineDirty: [...request.baselineDirty],
        message: request.message,
        requestIndexes: [index],
      });
    }
  }
  for (const group of groups.values()) {
    if (group.paths.length > GIT_PREFLIGHT_MAX_PATHS) {
      return {
        ok: false,
        code: "too_many_paths",
        reason: "No commit: the reconciled candidate exceeds the path bound.",
      };
    }
  }
  return { ok: true, groups: [...groups.values()] };
}

export interface AppliedCommitRequest {
  request: DirectorCommitRequest;
  outcome: RowCommitOutcome;
}

/**
 * Apply a reconciled batch. All candidates are validated before the first
 * write; a write failure stops later repositories and records the exact
 * outcome, so a partially applied batch is never replayed blindly.
 */
export async function applyDirectorCommitBatch(
  raws: readonly unknown[],
  exec: RowCommitExec,
  now: () => number = Date.now,
  policy: CandidatePathPolicy = {},
): Promise<AppliedCommitRequest[]> {
  const parsed = raws.map((raw) => parseDirectorCommitRequest(raw));
  if (parsed.some((entry) => !entry.ok)) {
    return raws.flatMap((_raw, index) => {
      const entry = parsed[index];
      const request =
        entry && entry.ok
          ? entry.value
          : ({ repoRoot: "", paths: [], baselineDirty: [] } as never);
      return [
        {
          request,
          outcome: {
            state: "skipped" as const,
            reason: "invalid_request",
            at: now(),
            note: `No commit: ${entry && !entry.ok ? entry.reason : "invalid request"}.`,
          },
        },
      ];
    });
  }
  const reconciled = reconcileDirectorCommitRequests(raws, policy);
  if (!reconciled.ok) {
    return parsed.flatMap((entry) => {
      if (!entry.ok) return [];
      return [
        {
          request: entry.value,
          outcome: {
            state: "skipped" as const,
            reason: reconciled.code,
            at: now(),
            note: reconciled.reason,
          },
        },
      ];
    });
  }
  const results = new Map<number, RowCommitOutcome>();
  let stopped = false;
  for (const group of reconciled.groups) {
    if (stopped) {
      for (const index of group.requestIndexes) {
        results.set(index, {
          state: "skipped",
          reason: "batch_stopped",
          at: now(),
          note:
            "No commit: an earlier candidate in this batch failed; later repositories were not written.",
        });
      }
      continue;
    }
    const outcome = await applyRowCommit(
      {
        repoRoot: group.repoRoot,
        paths: group.paths,
        message: group.message,
        baselineHead: group.baselineHead,
        head: group.baselineHead,
        baselineDirty: group.baselineDirty,
      },
      exec,
      now,
    );
    for (const index of group.requestIndexes) {
      results.set(index, outcome);
    }
    if (outcome.state !== "committed") stopped = true;
  }
  return parsed.flatMap((entry, index) => {
    if (!entry.ok) return [];
    const outcome = results.get(index);
    if (!outcome) return [];
    return [{ request: entry.value, outcome }];
  });
}
