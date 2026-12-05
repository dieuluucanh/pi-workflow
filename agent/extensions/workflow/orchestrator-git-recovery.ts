/**
 * Workflow Extension — explicit recovery of a merge left open by a terminal
 * Orchestrator run.
 *
 * The incident this module answers: a run ended `incomplete` with an approved
 * merge still open in the worktree, and the run-bound handoff correctly refuses
 * to act for a terminal run. There is no safe way to "un-terminate" that run
 * without rewriting history, so recovery is a SEPARATE record:
 *
 *  - it is keyed to the exact sealed run/row/attempt/revision and the exact
 *    repository/branch/parents;
 *  - it never accepts the row, never restarts the merge, never charges a work
 *    round and never dispatches a later row;
 *  - `preview` is read-only, `adopt` requires a real host user decision, and
 *    `finalize` proves one exact two-parent commit and records a Git receipt.
 *
 * Everything in this file is pure data handling. Git reads/writes live in the
 * host adapter; this module decides what a valid record and a valid reviewed
 * candidate look like.
 */

import { createHash } from "node:crypto";

export const GIT_RECOVERY_ENTRY_TYPE = "workflow-git-recovery";
export const GIT_RECOVERY_RECORD_VERSION = 1 as const;

export type GitRecoveryPhase =
  | "reviewed"
  | "pending_consent"
  | "write_intent"
  | "artifact_verified"
  | "stopped"
  | "repair_needed";

/** One staged path of the exact candidate tree. */
export interface GitRecoveryPath {
  path: string;
  mode: string;
  blob: string;
}

/** The reviewed candidate a later write is authorized against. */
export interface GitRecoveryReviewed {
  mergeHead: string;
  tree: string;
  paths: GitRecoveryPath[];
  at: number;
}

/** The exact sealed identity recovery may act for. */
export interface GitRecoveryIdentity {
  runId: string;
  rowRef: string;
  attemptId: string | null;
  revision: number;
  repoRoot: string;
  branch: string;
  firstParent: string;
  source: string;
}

export interface GitRecoveryConsent {
  decisionId: string;
  policy: "allow" | "ask";
  reviewedAt: number;
  at: number;
}

export interface GitRecoveryWriteIntent {
  tree: string;
  firstParent: string;
  secondParent: string;
  branch: string;
  at: number;
}

export interface GitRecoveryProof {
  head: string;
  tree: string;
  firstParent: string;
  secondParent: string;
  branch: string;
  at: number;
}

/** A durable, session-visible recovery record. Never a run row. */
export interface GitRecoveryRecord {
  version: typeof GIT_RECOVERY_RECORD_VERSION;
  phase: GitRecoveryPhase;
  identity: GitRecoveryIdentity;
  createdAt: number;
  updatedAt: number;
  previewToken?: string;
  reviewed?: GitRecoveryReviewed;
  consent?: GitRecoveryConsent;
  writeIntent?: GitRecoveryWriteIntent;
  proof?: GitRecoveryProof;
  receipt?: { head: string; tree: string; at: number };
  repairReason?: string;
}

const PHASES: readonly GitRecoveryPhase[] = [
  "reviewed",
  "pending_consent",
  "write_intent",
  "artifact_verified",
  "stopped",
  "repair_needed",
];

const COMMIT_ID = /^[0-9a-f]{40}$/;
const OBJECT_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const PATH_MODE = /^[0-7]{6}$/;

function isCommitId(value: unknown): value is string {
  return typeof value === "string" && COMMIT_ID.test(value);
}

function isObjectId(value: unknown): value is string {
  return typeof value === "string" && OBJECT_ID.test(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** A canonical repository-relative path, never absolute and never escaping. */
export function isCanonicalPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > 4096) return false;
  if (value.includes("\0")) return false;
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value)) return false;
  if (value.startsWith(":(") || value.startsWith(":/")) return false;
  return !value.split("/").includes("..");
}

function restorePaths(value: unknown): GitRecoveryPath[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const paths: GitRecoveryPath[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return undefined;
    const record = entry as Record<string, unknown>;
    if (!isCanonicalPath(record.path) || seen.has(record.path)) return undefined;
    if (typeof record.mode !== "string" || !PATH_MODE.test(record.mode)) return undefined;
    if (!isObjectId(record.blob)) return undefined;
    seen.add(record.path);
    paths.push({ path: record.path, mode: record.mode, blob: record.blob });
  }
  return paths.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Restore one persisted recovery record. A record that cannot be reconciled is
 * returned as `repair_needed` with a reason instead of being dropped: a dropped
 * record could let a later call silently skip the reviewed-candidate fence.
 */
export function restoreGitRecoveryRecord(
  value: unknown,
): { ok: true; record: GitRecoveryRecord } | { ok: false; reason: string } {
  if (!value || typeof value !== "object") {
    return { ok: false, reason: "the recovery record is not an object" };
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== GIT_RECOVERY_RECORD_VERSION) {
    return { ok: false, reason: "the recovery record version is unknown" };
  }
  const identity = restoreIdentity(raw.identity);
  if (!identity) {
    return { ok: false, reason: "the recovery identity is incomplete" };
  }
  const phase = raw.phase;
  if (typeof phase !== "string" || !PHASES.includes(phase as GitRecoveryPhase)) {
    return { ok: false, reason: "the recovery phase is unknown" };
  }
  const createdAt = isTimestamp(raw.createdAt) ? raw.createdAt : undefined;
  const updatedAt = isTimestamp(raw.updatedAt) ? raw.updatedAt : createdAt;
  if (createdAt === undefined) {
    return { ok: false, reason: "the recovery record has no creation time" };
  }
  const record: GitRecoveryRecord = {
    version: GIT_RECOVERY_RECORD_VERSION,
    phase: phase as GitRecoveryPhase,
    identity,
    createdAt,
    updatedAt: updatedAt ?? createdAt,
  };
  if (typeof raw.previewToken === "string" && raw.previewToken.trim()) {
    record.previewToken = raw.previewToken;
  }
  const reviewed = restoreReviewed(raw.reviewed);
  const failedField = { field: "" as string };
  if (raw.reviewed !== undefined) {
    if (!reviewed) {
      failedField.field = "reviewed";
    } else {
      record.reviewed = reviewed;
    }
  }
  if (raw.consent !== undefined) {
    const consent = raw.consent as Record<string, unknown>;
    if (
      !consent ||
      typeof consent !== "object" ||
      typeof consent.decisionId !== "string" ||
      !consent.decisionId.trim() ||
      (consent.policy !== "allow" && consent.policy !== "ask") ||
      !isTimestamp(consent.reviewedAt) ||
      !isTimestamp(consent.at)
    ) {
      failedField.field = failedField.field || "consent";
    } else {
      record.consent = {
        decisionId: consent.decisionId,
        policy: consent.policy,
        reviewedAt: consent.reviewedAt,
        at: consent.at,
      };
    }
  }
  if (raw.writeIntent !== undefined) {
    const intent = raw.writeIntent as Record<string, unknown>;
    if (
      !intent ||
      typeof intent !== "object" ||
      !isObjectId(intent.tree) ||
      !isCommitId(intent.firstParent) ||
      !isCommitId(intent.secondParent) ||
      typeof intent.branch !== "string" ||
      !isTimestamp(intent.at)
    ) {
      failedField.field = failedField.field || "writeIntent";
    } else {
      record.writeIntent = {
        tree: intent.tree,
        firstParent: intent.firstParent,
        secondParent: intent.secondParent,
        branch: intent.branch,
        at: intent.at,
      };
    }
  }
  if (raw.proof !== undefined) {
    const proof = raw.proof as Record<string, unknown>;
    if (
      !proof ||
      typeof proof !== "object" ||
      !isCommitId(proof.head) ||
      !isObjectId(proof.tree) ||
      !isCommitId(proof.firstParent) ||
      !isCommitId(proof.secondParent) ||
      typeof proof.branch !== "string" ||
      !isTimestamp(proof.at)
    ) {
      failedField.field = failedField.field || "proof";
    } else {
      record.proof = {
        head: proof.head,
        tree: proof.tree,
        firstParent: proof.firstParent,
        secondParent: proof.secondParent,
        branch: proof.branch,
        at: proof.at,
      };
    }
  }
  if (raw.receipt !== undefined) {
    const receipt = raw.receipt as Record<string, unknown>;
    if (
      !receipt ||
      typeof receipt !== "object" ||
      !isCommitId(receipt.head) ||
      !isObjectId(receipt.tree) ||
      !isTimestamp(receipt.at)
    ) {
      failedField.field = failedField.field || "receipt";
    } else {
      record.receipt = { head: receipt.head, tree: receipt.tree, at: receipt.at };
    }
  }
  if (failedField.field) {
    return {
      ok: true,
      record: {
        ...record,
        phase: "repair_needed",
        repairReason: `The persisted recovery field \`${failedField.field}\` is malformed; review the merge again before any write.`,
      },
    };
  }
  if (typeof raw.repairReason === "string" && raw.repairReason.trim()) {
    record.repairReason = raw.repairReason.trim();
  }
  if (record.phase === "pending_consent" && !record.reviewed) {
    return {
      ok: true,
      record: {
        ...record,
        phase: "repair_needed",
        repairReason: "The pending-consent recovery record has no reviewed candidate.",
      },
    };
  }
  if (record.phase === "write_intent" && (!record.reviewed || !record.writeIntent)) {
    return {
      ok: true,
      record: {
        ...record,
        phase: "repair_needed",
        repairReason: "The write-intent recovery record is incomplete.",
      },
    };
  }
  if (record.phase === "artifact_verified" && (!record.proof || !record.writeIntent)) {
    return {
      ok: true,
      record: {
        ...record,
        phase: "repair_needed",
        repairReason: "The verified recovery record has no proved artifact.",
      },
    };
  }
  return { ok: true, record };
}

function restoreIdentity(value: unknown): GitRecoveryIdentity | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.runId !== "string" || !raw.runId.trim()) return undefined;
  if (typeof raw.rowRef !== "string" || !raw.rowRef.trim()) return undefined;
  if (raw.attemptId !== null && typeof raw.attemptId !== "string") return undefined;
  if (
    typeof raw.revision !== "number" ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 0
  ) {
    return undefined;
  }
  if (typeof raw.repoRoot !== "string" || !raw.repoRoot.trim()) return undefined;
  if (typeof raw.branch !== "string" || !raw.branch.trim()) return undefined;
  if (!isCommitId(raw.firstParent) || !isCommitId(raw.source)) return undefined;
  return {
    runId: raw.runId,
    rowRef: raw.rowRef,
    attemptId: raw.attemptId,
    revision: raw.revision,
    repoRoot: raw.repoRoot,
    branch: raw.branch,
    firstParent: raw.firstParent,
    source: raw.source,
  };
}

function restoreReviewed(value: unknown): GitRecoveryReviewed | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (!isCommitId(raw.mergeHead) || !isObjectId(raw.tree)) return undefined;
  if (!isTimestamp(raw.at)) return undefined;
  const paths = restorePaths(raw.paths);
  if (!paths) return undefined;
  return { mergeHead: raw.mergeHead, tree: raw.tree, paths, at: raw.at };
}

/** True when two identities name the same sealed run/row/attempt/revision. */
export function sameRecoverySource(
  left: GitRecoveryIdentity,
  right: GitRecoveryIdentity,
): boolean {
  return (
    left.runId === right.runId &&
    left.rowRef === right.rowRef &&
    left.attemptId === right.attemptId &&
    left.revision === right.revision
  );
}

/** True when two identities name the same repository/branch/parents. */
export function sameRecoveryTarget(
  left: GitRecoveryIdentity,
  right: GitRecoveryIdentity,
): boolean {
  return (
    left.repoRoot === right.repoRoot &&
    left.branch === right.branch &&
    left.firstParent === right.firstParent &&
    left.source === right.source
  );
}

/** What a live read-only preflight observed. */
export interface GitRecoveryObservation {
  repoRoot: string;
  gitDir: string;
  branch: string;
  head: string;
  mergeHead: string;
  /** True when a rebase/cherry-pick/revert/am sequencer operation is present. */
  foreignOperation: boolean;
  /** Unmerged (stage>0) paths from `git ls-files -u`. */
  unmerged: string[];
  /** The exact staged candidate the review would commit. */
  tree: string;
  paths: GitRecoveryPath[];
  /** True when a bounded read was truncated: the candidate cannot be trusted. */
  truncated: boolean;
}

/**
 * A stable token over the exact identity + observed candidate. A later write
 * must present the same token, so a branch/HEAD/MERGE_HEAD/worktree drift after
 * review invalidates consent instead of silently committing different content.
 */
export function gitRecoveryPreviewToken(
  identity: GitRecoveryIdentity,
  observation: GitRecoveryObservation,
): string {
  const payload = JSON.stringify({
    identity: [
      identity.runId,
      identity.rowRef,
      identity.attemptId,
      identity.revision,
      identity.repoRoot,
      identity.branch,
      identity.firstParent,
      identity.source,
    ],
    observation: [
      observation.repoRoot,
      observation.gitDir,
      observation.branch,
      observation.head,
      observation.mergeHead,
      observation.foreignOperation,
      observation.unmerged,
      observation.tree,
      observation.paths.map((entry) => [entry.path, entry.mode, entry.blob]),
      observation.truncated,
    ],
  });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/** Why a previewed merge may not be adopted/finalized. */
export function recoveryObservationRefusal(
  identity: GitRecoveryIdentity,
  observation: GitRecoveryObservation,
): string | undefined {
  if (observation.truncated) {
    return "A bounded Git read was truncated, so the candidate cannot be shown or verified.";
  }
  if (observation.foreignOperation) {
    return "A rebase/cherry-pick/revert/am operation is in progress; recovery only accepts an open merge.";
  }
  if (observation.branch !== identity.branch) {
    return `Expected branch ${identity.branch}, found ${observation.branch || "unknown"}.`;
  }
  if (observation.head !== identity.firstParent) {
    return `Expected branch HEAD ${identity.firstParent}, found ${observation.head || "unknown"}.`;
  }
  if (!observation.mergeHead) {
    return "No merge is in progress (MERGE_HEAD is absent).";
  }
  if (observation.mergeHead !== identity.source) {
    return `The open merge brings in ${observation.mergeHead}, not the approved source ${identity.source}.`;
  }
  if (observation.paths.length === 0) {
    return "The reviewed candidate has no paths; nothing can be proved.";
  }
  const unmerged = new Set(observation.unmerged);
  if (unmerged.size > 0) {
    return `${unmerged.size} path(s) are still unmerged: ${[...unmerged]
      .sort()
      .slice(0, 8)
      .join(", ")}.`;
  }
  const escaped = observation.paths.filter((entry) => !isCanonicalPath(entry.path));
  if (escaped.length > 0) {
    return `The candidate contains non-canonical path(s): ${escaped
      .slice(0, 5)
      .map((entry) => entry.path)
      .join(", ")}.`;
  }
  return undefined;
}

/**
 * The exact staged paths of the reviewed candidate, derived from `ls-files -s`.
 * Only stage-0 entries are returned; an unmerged entry is reported separately so
 * the caller refuses instead of staging a partial resolution.
 */
export function parseStageEntries(
  stdout: string,
): { staged: GitRecoveryPath[]; unmerged: string[] } {
  const staged: GitRecoveryPath[] = [];
  const unmerged = new Set<string>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const match = /^(\d{6}) ([0-9a-f]{40,64}) ([0-3])\t(.+)$/.exec(line);
    if (!match) continue;
    const [, mode, blob, stage, rawPath] = match;
    const path = rawPath.replace(/\r$/, "");
    if (stage === "0") {
      if (isCanonicalPath(path)) staged.push({ path, mode, blob });
    } else {
      unmerged.add(path);
    }
  }
  staged.sort((a, b) => a.path.localeCompare(b.path));
  return { staged, unmerged: [...unmerged].sort() };
}

/**
 * One live merge commit at a time, process-wide and keyed by repository root.
 * The lease covers the staging+commit section only; consent is revalidated
 * immediately before it, so a concurrent route cannot commit a different
 * candidate from the same worktree.
 */
const ACTIVE_COMMITS = new Set<string>();

function leaseKey(root: string): string {
  // Git reports forward slashes; a host cwd may use backslashes or different
  // casing. Normalize so two routes to the same worktree share one lease.
  return root.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function tryAcquireCommitLease(root: string): (() => void) | undefined {
  const key = leaseKey(root);
  if (!key || ACTIVE_COMMITS.has(key)) return undefined;
  ACTIVE_COMMITS.add(key);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    ACTIVE_COMMITS.delete(key);
  };
}

/** Test-only: whether a repository currently holds the commit lease. */
export function commitLeaseHeld(root: string): boolean {
  return ACTIVE_COMMITS.has(leaseKey(root));
}

/** The previous value of an append-only recovery record, when it still binds. */
export function recoveryRecordStillBinds(
  record: GitRecoveryRecord,
  identity: GitRecoveryIdentity,
): boolean {
  return sameRecoverySource(record.identity, identity) && sameRecoveryTarget(record.identity, identity);
}
