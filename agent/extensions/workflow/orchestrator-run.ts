/**
 * Workflow Extension — model-driven Orchestrator run record.
 *
 * The approved plan is the source document. The parent model reads it and
 * supplies the numbered steps; this module remembers which row is dispatched,
 * its work-round attempt history and the child's last report. It is deliberately
 * not an event-sourced journal: the session entry is the durable record and a
 * reload restores the last snapshot.
 *
 * Schema v2 adds per-row attempt history, an acceptance foundation and a row
 * revision. The revision is the row's own monotonic state, never the
 * `workflow_todo` list revision. A v1 snapshot migrates explicitly: legacy
 * rows keep their text, status and report, their attempt count is UNKNOWN and
 * their acceptance is `not_evaluated` — never an invented successful attempt.
 */

import {
  parseDirectorCommitRequest,
  type DirectorCommitRequest,
} from "./director-protocol.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  normalizeOrchestratorChildContract,
  parseOrchestratorChildContract,
  type OrchestratorCommitPolicy,
} from "./orchestrator-child-contract.ts";
import type {
  OrchestratorAttemptEvidence,
  SkippedCheck,
  SkippedCheckSource,
} from "./orchestrator-evidence.ts";
import { HOST_REFUSAL_CODES } from "./orchestrator-evidence.ts";
import { scanShell } from "./shell-text.ts";
import {
  acceptanceCriteriaFromManifest,
  parseAcceptanceManifest,
  validateAcceptanceManifestCoverage,
  validateAcceptanceManifestRoster,
  type AcceptanceManifest,
} from "./acceptance-manifest.ts";

const SKIPPED_SOURCES: ReadonlySet<string> = new Set([
  "declared_contract",
  "legacy_restriction",
  "host_policy",
  "shell_guard",
  "capability",
  "command_failure",
  "unknown",
]);

function isSkippedSource(value: unknown): value is SkippedCheckSource {
  return typeof value === "string" && SKIPPED_SOURCES.has(value);
}

export const ORCHESTRATOR_RUN_SCHEMA_VERSION = 10 as const;
/** Snapshot shapes this module still loads (v1 pre-attempt, v2 pre-parent-review). */
export const ORCHESTRATOR_RUN_LEGACY_SCHEMA_VERSION = 1 as const;
export const ORCHESTRATOR_RUN_V2_SCHEMA_VERSION = 2 as const;
export const ORCHESTRATOR_RUN_V3_SCHEMA_VERSION = 3 as const;
export const ORCHESTRATOR_RUN_V4_SCHEMA_VERSION = 4 as const;
export const ORCHESTRATOR_RUN_V5_SCHEMA_VERSION = 5 as const;
export const ORCHESTRATOR_RUN_V6_SCHEMA_VERSION = 6 as const;
export const ORCHESTRATOR_RUN_V7_SCHEMA_VERSION = 7 as const;
export const ORCHESTRATOR_RUN_V8_SCHEMA_VERSION = 8 as const;
export const ORCHESTRATOR_RUN_V9_SCHEMA_VERSION = 9 as const;
/**
 * The schema that introduced actionable parent Git handoffs. Pinned so a later
 * schema bump does not reclassify existing handoffs as archive-only.
 */
export const ORCHESTRATOR_GIT_HANDOFF_MIN_SCHEMA_VERSION =
  ORCHESTRATOR_RUN_V8_SCHEMA_VERSION;
/** Every schema version this module can migrate to the current shape. */
const RESTORABLE_RUN_SCHEMA_VERSIONS: readonly number[] = [
  ORCHESTRATOR_RUN_LEGACY_SCHEMA_VERSION,
  ORCHESTRATOR_RUN_V2_SCHEMA_VERSION,
  ORCHESTRATOR_RUN_V3_SCHEMA_VERSION,
  ORCHESTRATOR_RUN_V4_SCHEMA_VERSION,
  ORCHESTRATOR_RUN_V5_SCHEMA_VERSION,
  ORCHESTRATOR_RUN_V6_SCHEMA_VERSION,
  ORCHESTRATOR_RUN_V7_SCHEMA_VERSION,
  ORCHESTRATOR_RUN_V8_SCHEMA_VERSION,
  ORCHESTRATOR_RUN_V9_SCHEMA_VERSION,
  ORCHESTRATOR_RUN_SCHEMA_VERSION,
];

/** One bounded recovery chain: a closed row plus its linked successors. */
export const LOGICAL_ROW_MAX_ROWS = 256;

export type OrchestratorAttemptKind = "fresh" | "continue";

/**
 * Why an attempt ended without a report. Distinguishing a host/infrastructure
 * failure from a real code failure is what lets the parent stop rewriting
 * instructions for a blocker no instruction can fix.
 */
export type OrchestratorFailureKind =
  | "bootstrap"
  | "provider"
  | "execution_timeout"
  | "stalled"
  | "tool_budget"
  | "report_timeout"
  | "policy"
  | "operator_stop"
  | "unknown";

const FAILURE_KINDS: ReadonlySet<string> = new Set([
  "bootstrap",
  "provider",
  "execution_timeout",
  "stalled",
  "tool_budget",
  "report_timeout",
  "policy",
  "operator_stop",
  "unknown",
]);

/** True when the failure is host/infrastructure, not a code-quality miss. */
export function isHostFailureKind(
  kind: OrchestratorFailureKind | undefined,
): boolean {
  return (
    kind === "bootstrap" ||
    kind === "provider" ||
    kind === "execution_timeout" ||
    kind === "stalled" ||
    kind === "tool_budget" ||
    kind === "report_timeout"
  );
}

/**
 * `unknown` is reserved for historical attempt records that predate identity
 * capture. New rows never invent it; a migrated v1 row has no attempt entry at
 * all and is flagged `attemptsUnknown` instead.
 */
export type OrchestratorAttemptOutcome =
  | "running"
  | "reported"
  | "failed"
  | "aborted"
  | "unknown";

/** A report's origin, retained so a stale callback can be rejected. */
export interface OrchestratorReportIdentity {
  runId: string;
  rowRef: string;
  attemptId: string;
  /** Row revision the report was recorded against. */
  revision: number;
  recordedAt: number;
}

/** One work round. A continue round reuses `sessionId` but not `attemptId`. */
export interface OrchestratorAttempt {
  attemptId: string;
  /** Retained child session for a continue round (and the original fresh one). */
  sessionId?: string;
  kind: OrchestratorAttemptKind;
  instruction: string;
  startedAt: number;
  endedAt?: number;
  outcome: OrchestratorAttemptOutcome;
  /** Present once this attempt produced a recorded report. */
  report?: OrchestratorReportIdentity;
  /** Failure/abort reason, kept with the attempt that ended. */
  reason?: string;
  /** Typed cause of a failed attempt (host vs code). Absent on legacy rows. */
  failureKind?: OrchestratorFailureKind;
  /**
   * Host-observed evidence for THIS attempt. Retained structured so a bounded
   * report excerpt never destroys the baseline, changed paths, command results
   * or skipped-check reasons.
   */
  evidence?: OrchestratorAttemptEvidence;
  /** The child's final task-local TODO counts, captured with the report. */
  todos?: OrchestratorAttemptTodoSummary;
}

/**
 * The child's own list, recorded as observed data. It can only BLOCK a row
 * (open work), never satisfy a row check: a 100 % child TODO list is not row
 * acceptance evidence.
 */
export interface OrchestratorAttemptTodoSummary {
  total: number;
  completed: number;
  cancelled: number;
  open: number;
  cancelledItems: Array<{ step: number; text: string }>;
  openItems: Array<{ step: number; text: string }>;
}

export type OrchestratorAcceptanceStatus =
  | "pending"
  | "accepted"
  | "not_evaluated";

export type OrchestratorAcceptanceItemState =
  | "pending"
  | "satisfied"
  | "waived";

/**
 * A machine-checkable acceptance requirement. Evidence decides its state; a
 * model-supplied "satisfied" string never does. An item without a check stays
 * `pending` (not evaluated) and cannot pass the normal acceptance gate.
 */
export type OrchestratorAcceptanceCheck =
  | {
      kind: "command";
      /** Legacy text identity; tokenized and compared as an argv prefix. */
      match?: string;
      /** Preferred structured identity; must equal the invocation's argv. */
      argv?: string[];
      exitCode: number;
    }
  | { kind: "path"; path: string }
  | { kind: "coverage" };

export interface OrchestratorAcceptanceItem {
  id: string;
  text: string;
  state: OrchestratorAcceptanceItemState;
  check?: OrchestratorAcceptanceCheck;
  /**
   * Restore-time diagnostic: the historical check and its evidence are intact,
   * but its future command executable is unavailable on the current host
   * (PATH/cwd changed). It never removes or rewrites the historical evidence.
   */
  unavailableReason?: string;
}

/**
 * A HOST-recorded user decision. It is produced by a real confirmation port and
 * scoped to one run/row/attempt/revision; the model's `overrideReason` or an
 * `authorized:true` flag alone is never authorization.
 */
export interface OrchestratorAcceptanceAuthorization {
  /** Host decision identity, not a model-supplied token. */
  decisionId: string;
  authorizedAt: number;
  reason: string;
  scope: {
    runId: string;
    rowRef: string;
    /** null only for an identity-less migrated legacy row. */
    attemptId: string | null;
    revision: number;
  };
  reviewedItemIds?: string[];
}

/**
 * The parent's recorded judgment for one review-only (no machine `check`)
 * criterion. It is audit provenance of the PARENT's decision, never host
 * evidence and never a human permission.
 */
export interface OrchestratorAcceptanceReview {
  /** Review-only criterion id. Empty for a diagnostic acknowledgement. */
  itemId: string;
  /** Bounded diagnostic id (`todo:<step>` / `command:<n>`), when acknowledged. */
  diagnosticId?: string;
  rationale: string;
}

/** A real Git artifact the approved row must produce (e.g. an exact merge). */
export interface OrchestratorRequiredGit {
  /** Target branch the artifact must land on. */
  branch: string;
  /** Expected first-parent commit (the branch HEAD at prepare time). */
  firstParent: string;
  /** Commit merged in as the second parent. */
  source: string;
}

/** Durable parent commit outcome for an accepted row (never child state). */
export type OrchestratorCommitOutcome =
  | { state: "pending"; at: number }
  | { state: "deferred"; at: number }
  | { state: "committed"; head: string; paths: string[]; at: number }
  | { state: "no_change"; at: number }
  | { state: "uncommitted"; reason: string; at: number }
  | { state: "failed"; reason: string; at: number };

/**
 * Parent-only required-merge handoff phases. Every phase that can be observed
 * across a reload is durable; the child never reads or writes any of them.
 *
 * - `prepare_intent`  — persisted BEFORE the merge write, so a partial write is
 *                       recoverable as observed state instead of "nothing ran".
 * - `prepared`        — the exact open merge was verified after prepare.
 * - `verified_pending_git` — the row's work was verified; the merge is unproven.
 * - `pending_consent` — a reviewed candidate waits for the one `ask` decision.
 * - `write_intent`    — persisted BEFORE the merge commit.
 * - `artifact_verified` — a proof receipt exists (the row still needs its
 *                       acceptance gate; this phase is never acceptance).
 * - `stopped`         — policy/UI/user refused; nothing was written.
 * - `repair_needed`   — state could not be reconciled safely; operator review.
 */
export type OrchestratorGitHandoffPhase =
  | "prepare_intent"
  | "prepared"
  | "verified_pending_git"
  | "pending_consent"
  | "write_intent"
  | "artifact_verified"
  | "stopped"
  | "repair_needed";

/** One exact staged path of the reviewed candidate tree. */
export interface OrchestratorReviewedPath {
  path: string;
  /** Octal file mode as Git stores it (`100644`, `100755`, `120000`, `160000`). */
  mode: string;
  /** Blob/tree object id written to the index for this path. */
  blob: string;
}

/** The reviewed, reload-safe candidate a finalize is authorized against. */
export interface OrchestratorReviewedSnapshot {
  repoRoot: string;
  branch: string;
  head: string;
  mergeHead: string;
  /** The exact tree the reviewed index would produce. */
  tree: string;
  paths: OrchestratorReviewedPath[];
  at: number;
}

/**
 * The host decision that authorized one live write. It records provenance only;
 * it is never reusable authority and is never replayed after a reload.
 */
export interface OrchestratorConsentScope {
  decisionId: string;
  policy: "allow" | "ask";
  reviewedAt: number;
  at: number;
}

/** Parent-only required-merge handoff state. Never child authority. */
export interface OrchestratorGitHandoff {
  phase: OrchestratorGitHandoffPhase;
  attemptId?: string;
  revision?: number;
  mergeHead?: string;
  candidate?: string[];
  /** Parent reviews recorded at verification, replayed by finalize. */
  reviews?: OrchestratorAcceptanceReview[];
  preparedAt?: number;
  verifiedAt?: number;
  /**
   * Legacy (v7) proof. Kept as historical evidence only: it has no authorized
   * tree, so a migrated record is held in `repair_needed` and cannot mint a
   * receipt or silently retry.
   */
  proof?: { head: string; firstParent: string; secondParent: string; at: number };
  /** Legacy (v7) intent; never treated as the v8 write intent. */
  commitIntent?: { candidate: string[]; at: number };
  /** Exact merged-clean state observed after prepare (v8). */
  prepareFingerprint?: {
    branch: string;
    head: string;
    mergeHead: string;
    at: number;
  };
  /** The reviewed candidate the next write is authorized against (v8). */
  reviewedSnapshot?: OrchestratorReviewedSnapshot;
  /** Provenance of the host decision for the current reviewed candidate. */
  consentScope?: OrchestratorConsentScope;
  /** Persisted BEFORE the first live Git mutation. */
  writeIntent?: {
    operation: "merge_commit";
    tree: string;
    firstParent: string;
    secondParent: string;
    branch: string;
    at: number;
  };
  /** Proved artifact: commit, tree, exact parents and cleared merge state. */
  artifactProof?: {
    head: string;
    tree: string;
    firstParent: string;
    secondParent: string;
    branch: string;
    at: number;
  };
  /** Why the handoff cannot proceed without operator review. */
  repairReason?: string;
}

/** Host-evaluated machine-check snapshot retained with a decision. */
export interface OrchestratorAcceptanceMachineSnapshot {
  required: number;
  satisfied: number;
  pending: number;
  coverageComplete: boolean;
  /**
   * True only when authoritative evidence for the row's checks was actually
   * evaluated. Older receipts omit it; absence never means "complete".
   */
  coverageObserved?: boolean;
}

/**
 * Decision provenance. `parent_review` records the Orchestrator parent's own
 * judgment (ordinary acceptance); `human_exception` records a genuine
 * host-authorized exception, kept distinct from the `authorization` receipt.
 */
export interface OrchestratorAcceptanceDecision {
  kind: "parent_review" | "human_exception";
  decidedAt: number;
  validatedRevision: number;
  attemptId: string | null;
  /** True for a no-checklist row reviewed against its own text. */
  wholeRow?: boolean;
  reviews: OrchestratorAcceptanceReview[];
  machine: OrchestratorAcceptanceMachineSnapshot;
}

/**
 * Persisted acceptance foundation. Row 7 adds the tool and the full gate; this
 * shape is here so a run can carry a checklist, evidence and the identity an
 * acceptance was granted against without re-shaping the snapshot later.
 */
export interface OrchestratorRowAcceptance {
  status: OrchestratorAcceptanceStatus;
  items: OrchestratorAcceptanceItem[];
  evidence: string[];
  acceptedAt?: number;
  /** The row revision that was validated when acceptance was granted. */
  acceptedRevision?: number;
  acceptedAttemptId?: string;
  overrideReason?: string;
  /** The host-recorded user decision behind an override, when one was used. */
  authorization?: OrchestratorAcceptanceAuthorization;
  /** Provenance of the ordinary parent decision (or the human exception). */
  decision?: OrchestratorAcceptanceDecision;
  /** A migrated legacy row: its checks were never evaluated. */
  legacy?: boolean;
}

/**
 * Per-row execution contract. These are the restriction SOURCE for the child
 * tool allowlist/required set and the execution gate; they are not global
 * settings and can only narrow the host's own policies.
 */
export interface OrchestratorRowContract {
  hardConstraints: string[];
  forbiddenTools: string[];
  shellQuarantine: boolean;
  /** `never` blocks the parent's automatic commit for this row. */
  commitPolicy?: OrchestratorCommitPolicy;
}

export type OrchestratorRunPhase =
  | "idle"
  | "running"
  | "paused"
  | "interrupted"
  | "stopping"
  | "cancelled"
  | "completed"
  | "incomplete";

/**
 * The authoritative lifecycle of one row. Settlement is derived from the run
 * record only: a TODO item, a child phase or a report label never decides it.
 */
export type OrchestratorRowAuthority =
  | "open"
  | "reported"
  | "held"
  | "accepted"
  | "disposed";

export type OrchestratorStopSource =
  | "operator_stop"
  | "shutdown"
  | "mode_exit"
  | "session_rebind";

export type OrchestratorStopEvidence =
  | "no_child"
  | "drained"
  | "uncertain";

/** The persisted intent of one in-flight run stop. Live handles stay in memory. */
export interface OrchestratorRunStopIntent {
  intentId: string;
  requestedAt: number;
  source: OrchestratorStopSource;
  runId: string;
  sessionId?: string;
  childSessionId?: string;
  handleGeneration?: number;
  state: "pending_drain" | "reconciliation_required";
  lastRecheck?: { at: number; result: OrchestratorStopEvidence; detail?: string };
  reason?: string;
}

/** Written once when a stop is proven for the matching intent. */
export interface OrchestratorRunStopReceipt {
  intentId: string;
  runId: string;
  childSessionId?: string;
  at: number;
  result: "no_child" | "drained";
}

export type OrchestratorHoldCause =
  | "custody"
  | "preflight"
  | "host"
  | "prerequisite";

/**
 * A durable, nonterminal wait on one row. It is not an attempt, a disposition
 * or a receipt, and clearing it never starts work by itself.
 */
export interface OrchestratorRunHold {
  holdId: string;
  cause: OrchestratorHoldCause;
  ref: string;
  attemptId: string | null;
  rowRevision: number;
  outstanding: string[];
  recheck: "orchestrator_resume_row" | "/orchestrator resume";
  heldAt: number;
  note?: string;
}

/** One row's place in a recovery chain. Identity is never the display ref. */
export interface OrchestratorRunLineage {
  logicalId: string;
  source?: {
    runId: string;
    ref: string;
    attemptId: string | null;
    revision: number;
    kind: "accepted" | "undone";
  };
  /** Rounds already spent by predecessor rows of this logical chain. */
  observedRounds: number;
  /** A predecessor's historical round count is unknowable. */
  unknownHistory: boolean;
  recoveredAt?: number;
}

/** Set on a successor run created to recover work from a sealed run. */
export interface OrchestratorObligationRosterEntry {
  sourceRunId: string;
  sourceRef: string;
  text: string;
  outcome: "accepted" | "undone" | "verification_only";
  requiredItemIds: string[];
}

export interface OrchestratorRunRecoveredFrom {
  runId: string;
  ref: string;
  attemptId: string | null;
  revision: number;
  logicalId: string;
}

export type OrchestratorWorkspaceKind = "git" | "plain";

/** One resolved repository root a run may target. */
export interface OrchestratorRunWorkspace {
  /** Short alias used by the model, the operator and the tool input. */
  id: string;
  /** Absolute repository root. */
  root: string;
  /** `git` when the root is a git work tree, `plain` otherwise. */
  kind: OrchestratorWorkspaceKind;
  /** Root as the user declared it, for display. */
  displayPath: string;
  /** Exactly one workspace is the session root. */
  primary: boolean;
}

/** How a settled row ended without acceptance. Never a completion receipt. */
export type OrchestratorRowDispositionKind =
  | "policy_undone"
  | "dependency_blocked"
  | "unresolved";

export interface OrchestratorRowDisposition {
  kind: OrchestratorRowDispositionKind;
  reason: string;
  /** Where the decision came from: a recorded report or pre-charge facts. */
  basis: "report" | "preflight" | "manual";
  at: number;
  attemptId?: string;
  /** The row revision the parent decided against (before the bump). */
  decidedRevision: number;
  remainingChecks?: string[];
}

export interface OrchestratorRunRow {
  /** Display ref, stable for the life of the run: "1".."N". */
  ref: string;
  text: string;
  /** The parent's latest instruction for this row, reused on a retry. */
  instruction?: string;
  /** The child's final summary for the last dispatch. */
  lastReport?: string;
  lastReportAt?: number;
  /** Declared workspace this row targets; other roots belong to other rows. */
  workspaceId?: string;
  /** Absolute child cwd for this row; the row workspace root by default. */
  cwd?: string;
  /**
   * Monotonic row revision, independent of the `workflow_todo` list revision.
   * New rows start at 0; every authoritative attempt/report/failure/abort,
   * acceptance and instruction/contract change increments it exactly once.
   */
  revision: number;
  /** Work-round history, oldest first. A v1 row migrates with no entries. */
  attempts: OrchestratorAttempt[];
  /** True only for a migrated row whose pre-v2 attempt count is unknown. */
  attemptsUnknown?: boolean;
  /** Persisted acceptance checklist and evidence foundation. */
  acceptance: OrchestratorRowAcceptance;
  /** Per-row execution restrictions enforced by the child tool/execution gates. */
  contract: OrchestratorRowContract;
  /** Declared earlier-row prerequisites. Absent means no declared prerequisite. */
  dependsOn?: string[];
  /** A settled-but-unaccepted row: policy-undone/dependency-blocked/unresolved. */
  disposition?: OrchestratorRowDisposition;
  /** A durable, nonterminal wait. Absent means no hold. */
  hold?: OrchestratorRunHold;
  /** The row's place in a recovery chain, when it is a linked successor. */
  lineage?: OrchestratorRunLineage;
  /** A real Git artifact this row's approved outcome requires. */
  requiredGit?: OrchestratorRequiredGit;
  /** Parent-only required-merge handoff state. */
  gitHandoff?: OrchestratorGitHandoff;
  /** Durable result of the parent's accepted-row commit attempt. */
  commitOutcome?: OrchestratorCommitOutcome;
  /** A nested orchestrator's bounded request for the Director to commit. */
  commitRequest?: DirectorCommitRequest;
  /**
   * Set when persisted state could not be reconciled safely on restore. It is
   * visible in status and blocks acceptance/handoff until an operator reviews
   * the row; it is never a silent downgrade to an ordinary row.
   */
  repairReason?: string;
}

/** A start-time acceptance criterion the evaluator can check against evidence. */
export type OrchestratorRunAcceptanceCriterion =
  | string
  | {
      id?: string;
      text: string;
      check?: OrchestratorAcceptanceCheck;
    };

/** A step is either plain text or text tagged with a declared workspace id. */
export interface OrchestratorRunStepObject {
  text: string;
  workspace?: string;
  /** Row-scoped restrictions; absent fields are the empty defaults. */
  hardConstraints?: readonly string[];
  forbiddenTools?: readonly string[];
  shellQuarantine?: boolean;
  /** `never` skips the parent's automatic acceptance commit for this row. */
  commitPolicy?: OrchestratorCommitPolicy;
  /** Persisted row acceptance criteria; absent means no checklist configured. */
  acceptance?: readonly OrchestratorRunAcceptanceCriterion[];
  /** Earlier row refs this row needs. Omitted means no declared prerequisite. */
  dependsOn?: readonly string[];
  /** A real Git artifact this row requires the parent to produce. */
  requiredGit?: OrchestratorRequiredGit;
}

export type OrchestratorRunStep = string | OrchestratorRunStepObject;

export type OrchestratorUserPauseSource =
  | "operator_pause"
  | "composer_escape"
  | "host_pause"
  | "overlay";

/**
 * A durable USER pause of the whole run, separate from row holds, attempt-cap
 * pauses, interruption and stop. A write here records the pause fence before
 * any await; live suspended-owner identities stay in memory.
 */
export interface OrchestratorRunUserPause {
  pauseId: string;
  requestedAt: number;
  source: OrchestratorUserPauseSource;
  state: "pausing" | "paused";
  settledAt?: number;
  reason?: string;
}

export interface OrchestratorRun {
  schemaVersion: typeof ORCHESTRATOR_RUN_SCHEMA_VERSION;
  runId: string;
  planPath?: string;
  /** Reviewed requirements and canonical digest bound to this exact roster. */
  acceptanceManifest?: AcceptanceManifest;
  title: string;
  rows: OrchestratorRunRow[];
  /** Resolved roots the model declared at start time. */
  workspaces?: OrchestratorRunWorkspace[];
  currentRef?: string;
  childSessionId?: string;
  phase: OrchestratorRunPhase;
  /** Why the run stopped: a child error/abort or a lost reload. */
  blockedReason?: string;
  /** The persisted intent of a stop that is not yet proven. */
  stopIntent?: OrchestratorRunStopIntent;
  /** Written only after a stop was proven for the matching intent. */
  stopReceipt?: OrchestratorRunStopReceipt;
  /** Raw unrecognized persisted phase value, retained for the operator. */
  phaseUnsupported?: string;
  /** Set on a successor run created by linked recovery. */
  recoveredFrom?: OrchestratorRunRecoveredFrom;
  /** Full original obligation roster preserved across linked recovery. */
  obligationRoster?: OrchestratorObligationRosterEntry[];
  /** A durable USER pause of parent work, separate from holds/stop/cap. */
  userPause?: OrchestratorRunUserPause;
  createdAt: number;
  updatedAt: number;
}

export interface CreateOrchestratorRunInput {
  title?: string;
  planPath?: string;
  acceptanceManifest?: AcceptanceManifest;
  steps: readonly OrchestratorRunStep[];
  workspaces?: readonly OrchestratorRunWorkspace[];
  now?: number;
}

function cleanText(value: unknown): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Non-negative safe-integer revision gate used by creation and restore. */
export function isRowRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function nextRevision(revision: number): number {
  if (!isRowRevision(revision)) return 1;
  return revision >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : revision + 1;
}

function emptyAcceptance(legacy = false): OrchestratorRowAcceptance {
  return {
    status: legacy ? "not_evaluated" : "pending",
    items: [],
    evidence: [],
    ...(legacy ? { legacy: true } : {}),
  };
}

function emptyContract(): OrchestratorRowContract {
  return {
    hardConstraints: [],
    forbiddenTools: [],
    shellQuarantine: false,
    commitPolicy: "inherit",
  };
}

/** Bounded, de-duplicated, whitespace-normalized evidence lines. */
function uniqueEvidence(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const text = cleanText(value).slice(0, 300);
    if (text && !out.includes(text)) out.push(text);
    if (out.length >= 100) break;
  }
  return out;
}

function mergeEvidence(
  existing: readonly string[],
  incoming: readonly string[],
): string[] {
  return uniqueEvidence([...existing, ...incoming]);
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function sameContract(
  left: OrchestratorRowContract,
  right: OrchestratorRowContract,
): boolean {
  return (
    left.shellQuarantine === right.shellQuarantine &&
    left.commitPolicy === right.commitPolicy &&
    sameStringList(left.hardConstraints, right.hardConstraints) &&
    sameStringList(left.forbiddenTools, right.forbiddenTools)
  );
}

function sameAcceptanceItems(
  left: readonly OrchestratorAcceptanceItem[],
  right: readonly OrchestratorAcceptanceItem[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (item, index) =>
        item.id === right[index]?.id &&
        item.text === right[index]?.text &&
        item.state === right[index]?.state &&
        sameAcceptanceCheck(item.check, right[index]?.check),
    )
  );
}

function sameAcceptanceCheck(
  left: OrchestratorAcceptanceCheck | undefined,
  right: OrchestratorAcceptanceCheck | undefined,
): boolean {
  if (!left || !right) return left === right;
  if (left.kind !== right.kind) return false;
  if (left.kind === "command" && right.kind === "command") {
    return (
      left.match === right.match &&
      left.exitCode === right.exitCode &&
      JSON.stringify(left.argv ?? []) === JSON.stringify(right.argv ?? [])
    );
  }
  if (left.kind === "path" && right.kind === "path") {
    return left.path === right.path;
  }
  return true;
}

const MAX_ACCEPTANCE_ITEMS = 50;
const MAX_ACCEPTANCE_MATCH_CHARS = 300;

// Commands a shell interprets itself: they have no executable file on PATH.
const SHELL_WORDS = new Set([
  "cd",
  "echo",
  "exit",
  "export",
  "false",
  "mkdir",
  "pwd",
  "rem",
  "set",
  "test",
  "true",
  "type",
  "where",
]);

/**
 * A declared command check must be runnable on THIS host: a bare word that is
 * neither a shell word nor an executable on PATH (for example `OK` meant as an
 * output match) could never be verified, and the row contract is immutable
 * after admission.
 */
function isExecutableProgram(program: string, cwd?: string): boolean {
  const candidate = program.trim();
  if (!candidate || candidate.startsWith("-")) return false;
  const isFile = (filePath: string): boolean => {
    try {
      return fs.statSync(filePath).isFile();
    } catch {
      return false;
    }
  };
  const extensions =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((entry) => entry.trim())
          .filter(Boolean)
      : [""];
  const withExtensions = (base: string): boolean => {
    if (isFile(base)) return true;
    if (process.platform === "win32") {
      for (const extension of extensions) {
        if (isFile(base + extension) || isFile(base + extension.toLowerCase())) {
          return true;
        }
      }
    }
    return false;
  };
  if (/[\\/]/.test(candidate)) {
    const resolved = path.isAbsolute(candidate)
      ? candidate
      : path.resolve(cwd ?? process.cwd(), candidate);
    return withExtensions(resolved);
  }
  if (SHELL_WORDS.has(candidate.toLowerCase())) return true;
  // A local script declared relative to the working directory is executable
  // without a PATH entry (only a missing file fails).
  if (withExtensions(path.resolve(cwd ?? process.cwd(), candidate))) return true;
  for (const dir of String(process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    if (withExtensions(path.join(dir, candidate))) return true;
  }
  return false;
}

/** Quote-aware command words for structural checks (argv preferred). */
function acceptanceCommandWords(
  match: string | undefined,
  argv: readonly string[] | undefined,
): string[] {
  if (Array.isArray(argv) && argv.length > 0) return [...argv];
  const text = match ?? "";
  if (!text) return [];
  try {
    const scan = scanShell(text);
    if (scan.segments.length === 1 && scan.segments[0]) {
      return scan.segments[0].words.map((word) => word.value);
    }
  } catch {
    /* fall through to a conservative whitespace tokenizer */
  }
  return text.split(/\s+/).filter(Boolean);
}

/** Explicit restore diagnostic when a persisted command cannot execute now. */
export function acceptanceCheckUnavailableReason(
  check: OrchestratorAcceptanceCheck | undefined,
  cwd?: string,
): string | undefined {
  if (!check || check.kind !== "command") return undefined;
  const words = acceptanceCommandWords(check.match, check.argv);
  const program = words[0] ?? "";
  if (program && isExecutableProgram(program, cwd)) return undefined;
  return `required command executable ${
    program ? `\`${program}\`` : "(missing)"
  } is not available on this host (PATH or working directory may have changed); historical evidence is preserved, but a future execution needs the tool restored or a reviewed revision`;
}

/**
 * Parse a supplied check, refusing anything the evaluator cannot verify.
 *
 * This is the single authoritative decoder for acceptance checks: the parent
 * tool boundary (`orchestrator-tool-runtime.ts`) and the persisted-row restore
 * path both go through it, so a criterion can only reach a run when the
 * evaluator can actually check it against host-observed evidence.
 */
export function parseAcceptanceCheck(
  value: unknown,
  options: { requireExecutable?: boolean; cwd?: string } = {},
): OrchestratorAcceptanceCheck | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      'check must be an object with a supported kind; example: {kind:"command", argv:["node","--test","tests/example.test.ts"], exitCode:0}',
    );
  }
  const record = value as Record<string, unknown>;
  const rejectUnknown = (allowed: readonly string[]): void => {
    const unknown = Object.keys(record).filter((key) => !allowed.includes(key));
    if (unknown.length > 0) {
      throw new Error(
        `check has unsupported field(s) ${unknown.map((key) => `\`${key}\``).join(", ")} for kind \`${String(record.kind)}\`; supported fields: ${allowed.join(", ")}. Output assertions are separate and unsupported here. Example: {kind:"command", argv:["node","--test","tests/example.test.ts"], exitCode:0}`,
      );
    }
  };
  if (record.kind === "command") {
    rejectUnknown(["kind", "match", "argv", "exitCode"]);
    const hasMatch = record.match !== undefined;
    const hasArgv = record.argv !== undefined;
    if (hasMatch && hasArgv) {
      throw new Error(
        'a command check must use ONE representation: structured `argv` OR legacy `match`, never both. Example: {kind:"command", argv:["node","--test","tests/example.test.ts"], exitCode:0}',
      );
    }
    let match: string | undefined;
    if (hasMatch) {
      if (typeof record.match !== "string") {
        throw new Error("a command check `match` must be a non-empty string");
      }
      match = cleanText(record.match).slice(0, MAX_ACCEPTANCE_MATCH_CHARS);
      if (!match) throw new Error("a command check requires a non-empty `match` or `argv`");
    }
    let argv: string[] | undefined;
    if (hasArgv) {
      if (!Array.isArray(record.argv) || record.argv.length === 0) {
        throw new Error("a command check `argv` must be a non-empty array of strings");
      }
      if (record.argv.length > 100) {
        throw new Error("a command check `argv` is bounded to 100 tokens");
      }
      const words: string[] = [];
      for (const word of record.argv) {
        if (typeof word !== "string") {
          throw new Error("every `argv` token must be a string");
        }
        const cleaned = word.trim();
        if (!cleaned) {
          throw new Error("empty or whitespace-only `argv` tokens are refused");
        }
        if (cleaned.length > MAX_ACCEPTANCE_MATCH_CHARS) {
          throw new Error("an `argv` token exceeds the 300 character bound");
        }
        words.push(cleaned);
      }
      argv = words;
    }
    if (!match && (!argv || argv.length === 0)) {
      throw new Error(
        'a command check requires a non-empty `match` or `argv`; example: {kind:"command", argv:["node","--test","tests/example.test.ts"], exitCode:0}',
      );
    }
    const exitCode = record.exitCode === undefined ? 0 : record.exitCode;
    if (
      typeof exitCode !== "number" ||
      !Number.isSafeInteger(exitCode) ||
      exitCode < 0 ||
      exitCode > 255
    ) {
      throw new Error("a command check exitCode must be an integer 0..255");
    }
    const programWords = acceptanceCommandWords(match, argv);
    const program = programWords[0] ?? "";
    if (
      options.requireExecutable !== false &&
      !isExecutableProgram(program, options.cwd)
    ) {
      throw new Error(
        `command check \`${programWords.join(" ").slice(0, 120)}\` names ${
          program ? `\`${program}\`` : "no program"
        }, which is not an executable command on this host; declare an explicit argv (for example {kind:"command", argv:["node","--test","tests/example.test.ts"], exitCode:0}) or use a path/review criterion`,
      );
    }
    return {
      kind: "command",
      ...(match ? { match } : {}),
      ...(argv && argv.length > 0 ? { argv } : {}),
      exitCode,
    };
  }
  if (record.kind === "path") {
    rejectUnknown(["kind", "path"]);
    if (typeof record.path !== "string") {
      throw new Error("a path check requires a non-empty `path`");
    }
    const path = cleanText(record.path).slice(0, 500);
    if (!path) throw new Error("a path check requires a non-empty `path`");
    return { kind: "path", path };
  }
  if (record.kind === "coverage") {
    rejectUnknown(["kind"]);
    return { kind: "coverage" };
  }
  throw new Error(
    'check.kind must be "command", "path" or "coverage"; example: {kind:"command", argv:["node","--test","tests/example.test.ts"], exitCode:0}',
  );
}

/**
 * Decode one persisted check structurally. Current executable availability is
 * deliberately NOT a schema requirement: a missing tool / changed PATH must
 * never discard a persisted row or its evidence. Malformed structure still
 * fails closed.
 */
function restoreAcceptanceCheck(
  value: unknown,
): OrchestratorAcceptanceCheck | undefined {
  try {
    return parseAcceptanceCheck(value, { requireExecutable: false });
  } catch {
    return undefined;
  }
}

function acceptanceCriterionRecord(
  raw: OrchestratorRunAcceptanceCriterion,
): { id?: unknown; text?: unknown; check?: unknown } | undefined {
  if (typeof raw === "string") return { text: raw };
  if (raw && typeof raw === "object") {
    return raw as { id?: unknown; text?: unknown; check?: unknown };
  }
  return undefined;
}

function normalizeAcceptanceCriteria(
  criteria: readonly OrchestratorRunAcceptanceCriterion[] | undefined,
): OrchestratorAcceptanceItem[] {
  if (!Array.isArray(criteria)) return [];
  const items: OrchestratorAcceptanceItem[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of criteria.entries()) {
    if (items.length >= MAX_ACCEPTANCE_ITEMS) break;
    const record = acceptanceCriterionRecord(raw);
    const text = cleanText(record?.text);
    if (!text) continue;
    const requestedId = cleanText(record?.id);
    let id = requestedId || String(index + 1);
    if (seen.has(id)) id = `${id}-${index + 1}`;
    while (seen.has(id)) id = `${id}-x`;
    seen.add(id);
    const check = parseAcceptanceCheck(record?.check);
    items.push({ id, text, state: "pending", ...(check ? { check } : {}) });
  }
  return items;
}

function normalizeRequiredGit(value: unknown): OrchestratorRequiredGit | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const branch = cleanText(record.branch).slice(0, 200);
  const firstParent = cleanText(record.firstParent).slice(0, 80);
  const source = cleanText(record.source).slice(0, 80);
  if (!branch || !firstParent || !source) return undefined;
  return { branch, firstParent, source };
}

function normalizeStep(step: OrchestratorRunStep): {
  text: string;
  workspace?: string;
  contract: OrchestratorRowContract;
  acceptance: OrchestratorAcceptanceItem[];
  dependsOn: string[];
  requiredGit?: OrchestratorRequiredGit;
} {
  if (typeof step === "string") {
    return {
      text: cleanText(step),
      contract: emptyContract(),
      acceptance: [],
      dependsOn: [],
    };
  }
  if (!step || typeof step !== "object") {
    return { text: "", contract: emptyContract(), acceptance: [], dependsOn: [] };
  }
  const text = cleanText((step as { text?: unknown }).text);
  const workspace = cleanText((step as { workspace?: unknown }).workspace);
  const dependsOn = Array.isArray((step as { dependsOn?: unknown }).dependsOn)
    ? ((step as { dependsOn?: unknown[] }).dependsOn ?? []).map((ref) =>
        cleanText(ref),
      )
    : [];
  const parsed = normalizeOrchestratorChildContract({
    hardConstraints: step.hardConstraints,
    forbiddenTools: step.forbiddenTools,
    shellQuarantine: step.shellQuarantine,
    commitPolicy: (step as { commitPolicy?: unknown }).commitPolicy,
  });
  if (!parsed.ok) {
    // Never silently discard a supplied restriction: an invalid row contract
    // refuses the start instead of creating a wider row than asked for.
    throw new Error(
      `Step${text ? ` \"${text.slice(0, 80)}\"` : ""} has an invalid row contract: ${parsed.reason}.`,
    );
  }
  let acceptance: OrchestratorAcceptanceItem[];
  try {
    acceptance = normalizeAcceptanceCriteria(step.acceptance);
  } catch (error) {
    throw new Error(
      `Step${text ? ` \"${text.slice(0, 80)}\"` : ""} has an invalid acceptance criterion: ${
        error instanceof Error ? error.message : String(error)
      }.`,
    );
  }
  const requiredGit = normalizeRequiredGit(
    (step as { requiredGit?: unknown }).requiredGit,
  );
  return {
    text,
    ...(workspace ? { workspace } : {}),
    contract: {
      hardConstraints: [...parsed.contract.hardConstraints],
      forbiddenTools: [...parsed.contract.forbiddenTools],
      shellQuarantine: parsed.contract.shellQuarantine,
      commitPolicy: parsed.contract.commitPolicy,
    },
    acceptance,
    dependsOn,
    ...(requiredGit ? { requiredGit } : {}),
  };
}

/** Keep exactly one primary workspace so a run always has a default root. */
function ensureSinglePrimary(
  workspaces: readonly OrchestratorRunWorkspace[],
): OrchestratorRunWorkspace[] {
  const found = workspaces.findIndex((workspace) => workspace.primary);
  const primaryIndex = found === -1 ? 0 : found;
  return workspaces.map((workspace, index) =>
    workspace.primary === (index === primaryIndex)
      ? workspace
      : { ...workspace, primary: index === primaryIndex },
  );
}

/**
 * Normalize the model-supplied steps into rows with stable refs.
 * A step that names an undeclared workspace is refused, not guessed.
 */
function buildRows(
  steps: readonly OrchestratorRunStep[],
  byId: Map<string, OrchestratorRunWorkspace>,
  primary: OrchestratorRunWorkspace | undefined,
): OrchestratorRunRow[] {
  const rows: OrchestratorRunRow[] = [];
  for (const raw of steps) {
    const step = normalizeStep(raw);
    if (!step.text) continue;
    const ref = String(rows.length + 1);
    const workspace = step.workspace
      ? byId.get(step.workspace)
      : primary;
    if (step.workspace && !workspace) {
      const known = [...byId.keys()].join(", ") || "none declared";
      throw new Error(
        `Unknown workspace "${step.workspace}" on step ${ref}; declared workspaces: ${known}.`,
      );
    }
    // Declared prerequisites are validated, never silently dropped: a dropped
    // edge would make a dependent row look independent.
    const dependsOn: string[] = [];
    for (const dep of step.dependsOn) {
      if (!/^\d+$/.test(dep) || Number(dep) < 1) {
        throw new Error(
          `Step ${ref} declares prerequisite "${dep}", which is not a row number; fix dependsOn and retry.`,
        );
      }
      if (Number(dep) >= Number(ref)) {
        throw new Error(
          `Step ${ref} declares prerequisite ${dep}, which is not an earlier row; fix dependsOn and retry.`,
        );
      }
      if (!dependsOn.includes(dep)) dependsOn.push(dep);
    }
    rows.push({
      ref,
      text: step.text,
      ...(workspace ? { workspaceId: workspace.id, cwd: workspace.root } : {}),
      revision: 0,
      attempts: [],
      acceptance:
        step.acceptance.length > 0
          ? {
              status: "pending" as const,
              items: step.acceptance,
              evidence: [],
            }
          : emptyAcceptance(),
      contract: step.contract,
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      ...(step.requiredGit ? { requiredGit: step.requiredGit } : {}),
    });
  }
  return rows;
}

export function createOrchestratorRun(
  input: CreateOrchestratorRunInput,
): OrchestratorRun {
  const now = input.now ?? Date.now();
  const workspaces = input.workspaces?.length
    ? ensureSinglePrimary(input.workspaces)
    : undefined;
  const byId = new Map<string, OrchestratorRunWorkspace>();
  for (const workspace of workspaces ?? []) {
    const id = cleanText(workspace.id);
    if (!id) throw new Error("Every declared workspace needs a non-empty id.");
    if (byId.has(id)) {
      throw new Error(`Duplicate workspace id "${id}"; each root needs its own alias.`);
    }
    byId.set(id, workspace);
  }
  const primary = workspaces?.find((workspace) => workspace.primary);
  const rows = buildRows(input.steps, byId, primary);
  if (input.acceptanceManifest) {
    const roster = validateAcceptanceManifestRoster(
      input.acceptanceManifest,
      rows.map((row) => row.text),
    );
    if (!roster.ok) throw new Error(roster.reason);
    const criteria = acceptanceCriteriaFromManifest(input.acceptanceManifest);
    for (const row of rows) {
      const additions = criteria.filter((criterion) => {
        const requirement = input.acceptanceManifest!.requirements.find((item) => item.id === criterion.id)!;
        return requirement.stepRef === row.ref;
      });
      const ids = new Set(row.acceptance.items.map((item) => item.id));
      for (const addition of additions) {
        if (ids.has(addition.id)) throw new Error(`duplicate acceptance requirement id ${addition.id}`);
        ids.add(addition.id);
      }
      row.acceptance = {
        ...row.acceptance,
        status: "pending",
        items: [
          ...row.acceptance.items,
          ...additions.map((criterion) => ({ ...criterion, state: "pending" as const })),
        ],
      };
    }
    const coverage = validateAcceptanceManifestCoverage(input.acceptanceManifest, rows);
    if (!coverage.ok) throw new Error(coverage.reason);
  }
  const title = (input.title ?? "").trim() || "Orchestrator work";
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "run";
  return {
    schemaVersion: ORCHESTRATOR_RUN_SCHEMA_VERSION,
    runId: `run-${now.toString(36)}-${slug}`,
    ...(input.planPath ? { planPath: input.planPath } : {}),
    ...(input.acceptanceManifest ? { acceptanceManifest: input.acceptanceManifest } : {}),
    title,
    rows,
    ...(workspaces ? { workspaces } : {}),
    phase: "idle",
    createdAt: now,
    updatedAt: now,
  };
}

export function migrateRunToV9(run: OrchestratorRun): OrchestratorRun {
  return { ...run, schemaVersion: ORCHESTRATOR_RUN_SCHEMA_VERSION };
}

function touch(
  run: OrchestratorRun,
  patch: Partial<OrchestratorRun>,
  at: number = Date.now(),
): OrchestratorRun {
  return {
    ...run,
    ...patch,
    updatedAt: at,
  };
}

function clearBlockedReason(run: OrchestratorRun): OrchestratorRun {
  if (!("blockedReason" in run)) return run;
  const { blockedReason: _drop, ...rest } = run;
  return rest;
}

let attemptSequence = 0;

/**
 * A per-work-round identity. It is unique even when a continue round reuses the
 * retained child session: the round is new, the session is not.
 */
export function nextAttemptId(rowRef: string, now: number = Date.now()): string {
  attemptSequence += 1;
  return `row-${String(rowRef)}-attempt-${now.toString(36)}-${attemptSequence.toString(36)}`;
}

/** The newest work round, or undefined for a row that never recorded one. */
export function latestAttempt(
  row: OrchestratorRunRow | undefined,
): OrchestratorAttempt | undefined {
  return row && row.attempts.length > 0
    ? row.attempts[row.attempts.length - 1]
    : undefined;
}

/** How many attempts were actually observed (zero for an unmigrated unknown). */
export function knownAttemptCount(row: OrchestratorRunRow | undefined): number {
  return row?.attempts.length ?? 0;
}

export interface StartAttemptInput {
  rowRef: string;
  instruction: string;
  /** Caller-supplied identity; generated when omitted. */
  attemptId?: string;
  /** Defaults to `fresh`; `continue` keeps the retained session. */
  kind?: OrchestratorAttemptKind;
  /** Retained child session. Required for a continue round. */
  sessionId?: string;
  /** Legacy dispatch alias for `sessionId`. */
  childSessionId?: string;
  workspaceId?: string;
  cwd?: string;
  /** Defaults to true for a fresh round and false for a continue round. */
  updateInstruction?: boolean;
  now?: number;
}

export interface StartAttemptResult {
  run: OrchestratorRun;
  attempt: OrchestratorAttempt;
}

/**
 * Begin one work round. Exactly one row-revision increment covers starting the
 * attempt, storing its instruction and (for a fresh dispatch) the session.
 * A duplicate attempt id is refused instead of silently reusing identity.
 */
export function startAttempt(
  run: OrchestratorRun,
  input: StartAttemptInput,
): StartAttemptResult {
  const rowRef = cleanText(input.rowRef);
  const row = runRow(run, rowRef);
  if (!row) throw new Error(`Unknown row ${rowRef}; cannot start an attempt.`);
  const refusal = rowActionRefusal(run, row);
  if (refusal) throw new Error(refusal);
  const kind = input.kind ?? "fresh";
  const latest = latestAttempt(row);
  const sessionId = cleanText(input.sessionId ?? input.childSessionId) ||
    (kind === "continue" ? cleanText(latest?.sessionId) : "");
  if (kind === "continue" && !sessionId) {
    throw new Error(
      `Row ${rowRef} has no retained session; start a fresh attempt instead of continuing.`,
    );
  }
  const at = input.now ?? Date.now();
  let attemptId = cleanText(input.attemptId);
  if (attemptId && row.attempts.some((attempt) => attempt.attemptId === attemptId)) {
    throw new Error(
      `Attempt id "${attemptId}" already exists on row ${rowRef}; every work round needs a unique id.`,
    );
  }
  if (!attemptId) {
    attemptId = nextAttemptId(rowRef, at);
    while (row.attempts.some((attempt) => attempt.attemptId === attemptId)) {
      attemptId = nextAttemptId(rowRef, at);
    }
  }
  const attempt: OrchestratorAttempt = {
    attemptId,
    ...(sessionId ? { sessionId } : {}),
    kind,
    instruction: input.instruction,
    startedAt: at,
    outcome: "running",
  };
  // Only one round runs at a time. A retry/continue that starts while an old
  // round still says `running` supersedes it; the history records the end
  // without a second revision bump.
  const previousAttempts = row.attempts.map((candidate) =>
    candidate.outcome === "running"
      ? {
          ...candidate,
          outcome: "aborted" as const,
          endedAt: at,
          reason: "superseded by a new work round",
        }
      : candidate,
  );
  const updateInstruction = input.updateInstruction ?? kind === "fresh";
  const revision = nextRevision(row.revision);
  const base = clearBlockedReason(run);
  const retainedSessionId = cleanText(input.childSessionId ?? sessionId);
  return {
    run: touch(
      base,
      {
        phase: "running",
        currentRef: rowRef,
        ...(retainedSessionId ? { childSessionId: retainedSessionId } : {}),
        rows: base.rows.map((candidate) =>
          candidate.ref === rowRef
            ? {
                ...candidate,
                revision,
                attempts: [...previousAttempts, attempt],
                ...(updateInstruction ? { instruction: input.instruction } : {}),
                ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
                ...(input.cwd ? { cwd: input.cwd } : {}),
              }
            : candidate,
        ),
      },
      at,
    ),
    attempt,
  };
}

export function recordDispatch(
  run: OrchestratorRun,
  input: {
    rowRef: string;
    instruction: string;
    attemptId?: string;
    childSessionId?: string;
    sessionId?: string;
    workspaceId?: string;
    cwd?: string;
    now?: number;
  },
): OrchestratorRun {
  return startAttempt(run, { ...input, kind: "fresh" }).run;
}

export type OrchestratorEventRefusal =
  | "unknown_row"
  | "stale_attempt"
  | "duplicate_attempt"
  | "row_disposed";

export interface RecordEventResult {
  run: OrchestratorRun;
  recorded: boolean;
  stale?: boolean;
  reason?: OrchestratorEventRefusal;
  attemptId?: string;
}

export interface RecordReportInput {
  rowRef: string;
  /** Pre-rendered report. Used when `render` is absent or throws. */
  report?: string;
  /**
   * Render the canonical report from the identity the recording transition
   * produced. This is how the report quotes the RECORDED row revision instead
   * of the revision observed before recording, without a second revision bump.
   */
  render?: (identity: OrchestratorReportIdentity) => string;
  /** Host-observed evidence for this attempt, retained structurally. */
  evidence?: OrchestratorAttemptEvidence;
  /** The child's final task-local TODO counts, captured with the report. */
  todos?: OrchestratorAttemptTodoSummary;
  /**
   * Checklist/evidence transition computed from THIS attempt's evidence. It is
   * applied inside the same transition that records the report, so the report's
   * canonical revision covers the evaluated states (never a second bump).
   */
  acceptance?: {
    items: readonly OrchestratorAcceptanceItem[];
    evidence: readonly string[];
  };
  /** The attempt this callback belongs to; a mismatch is refused as stale. */
  attemptId?: string;
  /** Used only when the dispatch was never recorded (settle-before-dispatch). */
  sessionId?: string;
  instruction?: string;
  startedAt?: number;
  now?: number;
}

/**
 * Render the report once, for the already-decided identity. A renderer failure
 * is contained: the pre-rendered text is used, then a minimal identity-only
 * block. Nothing is ever persisted as an empty report.
 */
function renderReportText(
  input: { report?: string; render?: (identity: OrchestratorReportIdentity) => string },
  identity: OrchestratorReportIdentity,
): string {
  if (input.render) {
    try {
      const rendered = input.render(identity);
      if (typeof rendered === "string" && rendered.trim()) return rendered;
    } catch {
      /* fall through to the pre-rendered text */
    }
  }
  if (typeof input.report === "string") {
    return input.report.trim()
      ? input.report
      : `${fallbackReportText(identity)}\n(no report text was supplied)`;
  }
  return fallbackReportText(identity);
}

function fallbackReportText(identity: OrchestratorReportIdentity): string {
  return [
    "Status: recorded",
    `Identity: run=${identity.runId} row=${identity.rowRef} attempt=${identity.attemptId} revision=${identity.revision}`,
    "Row acceptance: not evaluated — the report could not be rendered",
    "Suggested: Read the retained attempt record before marking the row done.",
  ].join("\n");
}

/**
 * Record a settle report against its originating attempt. A callback for an
 * older attempt, or a duplicate callback for the attempt that already reported,
 * is ignored and does not bump the row revision: the latest round wins.
 */
export function recordReportIfCurrent(
  run: OrchestratorRun,
  input: RecordReportInput,
): RecordEventResult {
  const rowRef = cleanText(input.rowRef);
  const row = runRow(run, rowRef);
  if (!row) return { run, recorded: false, reason: "unknown_row" };
  // A disposed row is terminal: a late report cannot mutate it or its evidence.
  if (row.disposition) {
    return {
      run,
      recorded: false,
      stale: true,
      reason: "row_disposed",
      ...(row.disposition.attemptId
        ? { attemptId: row.disposition.attemptId }
        : {}),
    };
  }
  const latest = latestAttempt(row);
  const reportedAttemptId = cleanText(input.attemptId);
  if (reportedAttemptId && latest && latest.attemptId !== reportedAttemptId) {
    return {
      run,
      recorded: false,
      stale: true,
      reason: "stale_attempt",
      attemptId: reportedAttemptId,
    };
  }
  if (latest?.report) {
    return {
      run,
      recorded: false,
      stale: true,
      reason: "duplicate_attempt",
      attemptId: latest.attemptId,
    };
  }
  const at = input.now ?? Date.now();
  let attempts = row.attempts;
  let attemptId = reportedAttemptId || latest?.attemptId;
  if (!latest && reportedAttemptId) {
    // The child settled before the dispatch could be recorded. Keep the real
    // report and materialize its observed round instead of losing either.
    const recovered: OrchestratorAttempt = {
      attemptId: reportedAttemptId,
      ...(cleanText(input.sessionId ?? run.childSessionId)
        ? { sessionId: cleanText(input.sessionId ?? run.childSessionId) }
        : {}),
      kind: "fresh",
      instruction: input.instruction ?? row.instruction ?? row.text,
      startedAt: input.startedAt ?? at,
      outcome: "reported",
      endedAt: at,
    };
    attempts = [...attempts, recovered];
    attemptId = reportedAttemptId;
  }
  const revision = nextRevision(row.revision);
  const report: OrchestratorReportIdentity | undefined = attemptId
    ? { runId: run.runId, rowRef, attemptId, revision, recordedAt: at }
    : undefined;
  const reportText = report
    ? renderReportText(input, report)
    : "Status: record_rejected\nSuggested: The report had no attempt identity; retry the row.";
  const nextAttempts = report
    ? attempts.map((attempt) =>
        attempt.attemptId === report.attemptId
          ? {
              ...attempt,
              outcome: "reported" as const,
              endedAt: at,
              report,
              ...(input.evidence ? { evidence: input.evidence } : {}),
              ...(input.todos ? { todos: input.todos } : {}),
            }
          : attempt,
      )
    : attempts;
  const evaluationItems = input.acceptance
    ? normalizeAcceptanceItems(input.acceptance.items)
    : undefined;
  const evaluationEvidence = input.acceptance
    ? uniqueEvidence(input.acceptance.evidence)
    : [];
  return {
    run: touch(
      clearBlockedReason(run),
      {
        // A user pause stays effective through settlement: record the report
        // once without clearing the root pause fence.
        phase: run.userPause ? "paused" : "idle",
        rows: run.rows.map((candidate) =>
          candidate.ref === rowRef
            ? {
                ...candidate,
                revision,
                attempts: nextAttempts,
                acceptance: input.acceptance
                  ? {
                      ...candidate.acceptance,
                      items: evaluationItems ?? candidate.acceptance.items,
                      evidence: mergeEvidence(
                        candidate.acceptance.evidence,
                        evaluationEvidence,
                      ),
                    }
                  : candidate.acceptance,
                lastReport: reportText,
                lastReportAt: at,
              }
            : candidate,
        ),
      },
      at,
    ),
    recorded: true,
    ...(attemptId ? { attemptId } : {}),
  };
}

export function recordReport(
  run: OrchestratorRun,
  input: RecordReportInput,
): OrchestratorRun {
  return recordReportIfCurrent(run, input).run;
}

/**
 * Record a dispatch unless the row already reported after the attempt started.
 *
 * `dispatchOrchestratorRow` awaits child creation and prompt admission before
 * it can record the dispatch. A child that settles inside that window has
 * already written the report; recording against the pre-await snapshot would
 * overwrite it (the 2026-11-24 session lost row 1's report that way). The
 * settle wins: return the live record untouched and tell the caller.
 */
export function recordDispatchIfNotReported(
  run: OrchestratorRun,
  input: {
    rowRef: string;
    instruction: string;
    attemptId?: string;
    childSessionId?: string;
    sessionId?: string;
    workspaceId?: string;
    cwd?: string;
    /** Wall-clock captured before the child was created/admitted. */
    startedAt: number;
  },
): { run: OrchestratorRun; recorded: boolean } {
  const row = runRow(run, input.rowRef);
  if (
    row?.lastReportAt !== undefined &&
    Number.isFinite(row.lastReportAt) &&
    row.lastReportAt >= input.startedAt
  ) {
    return { run, recorded: false };
  }
  return { run: recordDispatch(run, input), recorded: true };
}

export interface RecordAbortInput {
  rowRef: string;
  report?: string;
  render?: (identity: OrchestratorReportIdentity) => string;
  evidence?: OrchestratorAttemptEvidence;
  reason: string;
  attemptId?: string;
  now?: number;
}

/**
 * The parent (or the operator) stopped the live child. The row stays retryable
 * and an existing settle report is never overwritten by the abort note. A
 * stale abort callback is ignored, and every recorded abort bumps revision.
 */
export function recordAbortIfCurrent(
  run: OrchestratorRun,
  input: RecordAbortInput,
): RecordEventResult {
  const rowRef = cleanText(input.rowRef);
  const row = runRow(run, rowRef);
  if (!row) return { run, recorded: false, reason: "unknown_row" };
  if (row.disposition) {
    return { run, recorded: false, stale: true, reason: "row_disposed" };
  }
  const latest = latestAttempt(row);
  const abortedAttemptId = cleanText(input.attemptId);
  if (abortedAttemptId && latest && latest.attemptId !== abortedAttemptId) {
    return {
      run,
      recorded: false,
      stale: true,
      reason: "stale_attempt",
      attemptId: abortedAttemptId,
    };
  }
  const at = input.now ?? Date.now();
  const reason = cleanText(input.reason) || "child aborted";
  const revision = nextRevision(row.revision);
  const keepsReport = row.lastReport !== undefined;
  const attemptId = abortedAttemptId || latest?.attemptId;
  // A settle report already on the attempt is authoritative; an abort after
  // it is a run-level stop, not a new attempt outcome. Otherwise the round that
  // was aborted is recorded as such, while an older row report stays visible.
  const endsAttempt = latest !== undefined && latest.report === undefined;
  const report: OrchestratorReportIdentity | undefined =
    attemptId && endsAttempt && !keepsReport
      ? { runId: run.runId, rowRef, attemptId, revision, recordedAt: at }
      : undefined;
  const reportText = report
    ? renderReportText(input, report)
    : undefined;
  return {
    run: touch(
      run,
      {
        phase: "paused",
        blockedReason: `Aborted: ${reason}`,
        rows: run.rows.map((candidate) =>
          candidate.ref === rowRef
            ? {
                ...candidate,
                revision,
                attempts: candidate.attempts.map((attempt) =>
                  attempt.attemptId === attemptId && endsAttempt
                    ? {
                        ...attempt,
                        outcome: "aborted" as const,
                        endedAt: at,
                        reason,
                        ...(report ? { report } : {}),
                        ...(input.evidence ? { evidence: input.evidence } : {}),
                      }
                    : attempt,
                ),
                ...(keepsReport || reportText === undefined
                  ? {}
                  : { lastReport: reportText, lastReportAt: at }),
              }
            : candidate,
        ),
      },
      at,
    ),
    recorded: true,
    ...(attemptId ? { attemptId } : {}),
  };
}

export function recordAbort(
  run: OrchestratorRun,
  input: RecordAbortInput,
): OrchestratorRun {
  return recordAbortIfCurrent(run, input).run;
}

export interface RecordFailureInput {
  rowRef: string;
  report?: string;
  render?: (identity: OrchestratorReportIdentity) => string;
  evidence?: OrchestratorAttemptEvidence;
  reason: string;
  /** Host/infrastructure vs code cause; stored with the failed attempt. */
  failureKind?: OrchestratorFailureKind;
  attemptId?: string;
  now?: number;
}

/**
 * A child failure is not a normal settle: keep the row retryable, name the
 * reason and record the report so a reload still explains what happened. A
 * stale failure callback is ignored; a recorded failure always bumps revision.
 */
export function recordFailureIfCurrent(
  run: OrchestratorRun,
  input: RecordFailureInput,
): RecordEventResult {
  const rowRef = cleanText(input.rowRef);
  const row = runRow(run, rowRef);
  if (!row) return { run, recorded: false, reason: "unknown_row" };
  if (row.disposition) {
    return { run, recorded: false, stale: true, reason: "row_disposed" };
  }
  const latest = latestAttempt(row);
  const failedAttemptId = cleanText(input.attemptId);
  if (failedAttemptId && latest && latest.attemptId !== failedAttemptId) {
    return {
      run,
      recorded: false,
      stale: true,
      reason: "stale_attempt",
      attemptId: failedAttemptId,
    };
  }
  const at = input.now ?? Date.now();
  const reason = cleanText(input.reason) || "the child failed";
  const revision = nextRevision(row.revision);
  const attemptId = failedAttemptId || latest?.attemptId;
  const report: OrchestratorReportIdentity | undefined = attemptId
    ? { runId: run.runId, rowRef, attemptId, revision, recordedAt: at }
    : undefined;
  const reportText = report
    ? renderReportText(input, report)
    : "Status: failed\nSuggested: The attempt had no identity; retry the row.";
  return {
    run: touch(
      run,
      {
        phase: run.userPause ? "paused" : "interrupted",
        blockedReason: reason,
        rows: run.rows.map((candidate) =>
          candidate.ref === rowRef
            ? {
                ...candidate,
                revision,
                attempts: candidate.attempts.map((attempt) =>
                  attempt.attemptId === attemptId
                      ? {
                        ...attempt,
                        outcome: "failed" as const,
                        endedAt: at,
                        reason,
                        ...(input.failureKind
                          ? { failureKind: input.failureKind }
                          : {}),
                        ...(report ? { report } : {}),
                        ...(input.evidence ? { evidence: input.evidence } : {}),
                      }
                    : attempt,
                ),
                lastReport: reportText,
                lastReportAt: at,
              }
            : candidate,
        ),
      },
      at,
    ),
    recorded: true,
    ...(attemptId ? { attemptId } : {}),
  };
}

export function recordFailure(
  run: OrchestratorRun,
  input: RecordFailureInput,
): OrchestratorRun {
  return recordFailureIfCurrent(run, input).run;
}

/** Change the stored instruction without starting a round. One increment. */
export function setRowInstruction(
  run: OrchestratorRun,
  input: { rowRef: string; instruction: string; now?: number },
): OrchestratorRun {
  const rowRef = cleanText(input.rowRef);
  const row = runRow(run, rowRef);
  if (!row || row.instruction === input.instruction) return run;
  const revision = nextRevision(row.revision);
  return touch(
    run,
    {
      rows: run.rows.map((candidate) =>
        candidate.ref === rowRef
          ? { ...candidate, revision, instruction: input.instruction }
          : candidate,
      ),
    },
    input.now,
  );
}

function normalizeContract(contract: OrchestratorRowContract): OrchestratorRowContract {
  const unique = (values: readonly string[]): string[] => {
    const out: string[] = [];
    for (const value of values) {
      const clean = String(value ?? "").trim();
      if (clean && !out.includes(clean)) out.push(clean);
    }
    return out;
  };
  return {
    hardConstraints: unique(contract.hardConstraints),
    forbiddenTools: unique(contract.forbiddenTools),
    shellQuarantine: contract.shellQuarantine === true,
    commitPolicy: contract.commitPolicy === "never" ? "never" : "inherit",
  };
}

/** Replace the row contract. No change means no revision bump. */
export function setRowContract(
  run: OrchestratorRun,
  input: { rowRef: string; contract: OrchestratorRowContract; now?: number },
): OrchestratorRun {
  const rowRef = cleanText(input.rowRef);
  const row = runRow(run, rowRef);
  if (!row) return run;
  const contract = normalizeContract(input.contract);
  if (sameContract(row.contract, contract)) return run;
  const revision = nextRevision(row.revision);
  return touch(
    run,
    {
      rows: run.rows.map((candidate) =>
        candidate.ref === rowRef ? { ...candidate, revision, contract } : candidate,
      ),
    },
    input.now,
  );
}

function normalizeAcceptanceItems(
  items: readonly OrchestratorAcceptanceItem[],
): OrchestratorAcceptanceItem[] {
  const out: OrchestratorAcceptanceItem[] = [];
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    if (out.length >= MAX_ACCEPTANCE_ITEMS) break;
    let id = cleanText(item.id) || String(index + 1);
    if (seen.has(id)) id = `${id}-${index + 1}`;
    while (seen.has(id)) id = `${id}-x`;
    seen.add(id);
    const check = parseAcceptanceCheck(item.check);
    out.push({
      id,
      text: cleanText(item.text),
      state: item.state,
      ...(check ? { check } : {}),
    });
  }
  return out;
}

/** Set an authoritative undone disposition. One revision bump. */
export function setRowDisposition(
  run: OrchestratorRun,
  input: {
    rowRef: string;
    kind: OrchestratorRowDispositionKind;
    reason: string;
    basis: "report" | "preflight" | "manual";
    attemptId?: string;
    remainingChecks?: readonly string[];
    now?: number;
  },
): OrchestratorRun {
  const rowRef = cleanText(input.rowRef);
  const row = runRow(run, rowRef);
  if (!row) return run;
  const reason = cleanText(input.reason).slice(0, 2_000);
  if (!reason) return run;
  const disposition: OrchestratorRowDisposition = {
    kind: input.kind,
    reason,
    basis: input.basis,
    at: input.now ?? Date.now(),
    decidedRevision: row.revision,
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    ...(input.remainingChecks && input.remainingChecks.length > 0
      ? {
          remainingChecks: input.remainingChecks
            .map((item) => cleanText(item))
            .filter(Boolean)
            .slice(0, 50),
        }
      : {}),
  };
  return touch(
    run,
    {
      rows: run.rows.map((candidate) =>
        candidate.ref === rowRef
          ? { ...candidate, revision: nextRevision(candidate.revision), disposition }
          : candidate,
      ),
    },
    input.now,
  );
}

/**
 * Transitively mark declared dependents of a disposed row as
 * `dependency_blocked`. Only explicit `dependsOn` edges are followed; a
 * plain-string run has no declared edges, so every later row stays eligible
 * (the user's "report it undone and continue next step" rule).
 */
export function recordDependentDispositions(
  run: OrchestratorRun,
  now: number = Date.now(),
): OrchestratorRun {
  let next = run;
  for (const row of run.rows) {
    if (row.disposition) continue;
    const blockedBy = (row.dependsOn ?? []).find(
      (dep) => runRow(next, dep)?.disposition !== undefined,
    );
    if (!blockedBy) continue;
    const dep = runRow(next, blockedBy);
    next = setRowDisposition(next, {
      rowRef: row.ref,
      kind: "dependency_blocked",
      reason: `Declared prerequisite row ${blockedBy} is ${dep?.disposition?.kind ?? "undone"}: ${dep?.disposition?.reason ?? "no reason recorded"}. This row was not attempted and its checks did not run.`,
      basis: "preflight",
      now,
    });
  }
  return next;
}

export function setRowAcceptanceChecklist(
  run: OrchestratorRun,
  input: {
    rowRef: string;
    items: readonly OrchestratorAcceptanceItem[];
    now?: number;
  },
): OrchestratorRun {
  const rowRef = cleanText(input.rowRef);
  const row = runRow(run, rowRef);
  if (!row) return run;
  const items = normalizeAcceptanceItems(input.items);
  if (sameAcceptanceItems(row.acceptance.items, items)) return run;
  const revision = nextRevision(row.revision);
  return touch(
    run,
    {
      rows: run.rows.map((candidate) =>
        candidate.ref === rowRef
          ? {
              ...candidate,
              revision,
              acceptance: { ...candidate.acceptance, items },
            }
          : candidate,
      ),
    },
    input.now,
  );
}

export type AcceptRowRefusal =
  | "unknown_row"
  | "stale_revision"
  | "stale_attempt"
  | "report_missing"
  | "evidence_required"
  | "authorization_required"
  | "authorization_invalid"
  | "checklist_incomplete"
  | "checklist_missing"
  | "reviews_missing"
  | "reviews_invalid"
  | "review_not_allowed"
  | "already_accepted"
  | "missing_attempt_id"
  | "report_stale"
  | "identity_mismatch"
  | "row_disposed"
  | "row_held"
  | "repair_required"
  | "stop_unproved";

/** Bounds for a parent's review-only acceptance rationale. */
export const MAX_ACCEPTANCE_REVIEWS = 50;
export const MAX_ACCEPTANCE_REVIEW_CHARS = 2_000;

export interface AcceptRowInput {
  rowRef: string;
  /** Must equal the current row revision; a stale acceptance is refused. */
  expectedRevision: number;
  /**
   * The latest attempt's id. `null` is allowed ONLY for an identity-less
   * migrated legacy row, and then only with a host-recorded authorization.
   */
  attemptId?: string | null;
  /** Audit summary of the evidence; it is NEVER proof by itself. */
  evidence?: readonly string[];
  /** Checklist states produced by the evaluator from this attempt's evidence. */
  items?: readonly OrchestratorAcceptanceItem[];
  /** Parent reviews for criteria that have no machine `check`. */
  reviews?: readonly OrchestratorAcceptanceReview[];
  overrideReason?: string;
  /** Host-recorded user authorization; `authorized: true` is not accepted. */
  authorization?: OrchestratorAcceptanceAuthorization;
  now?: number;
}

export interface AcceptRowResult {
  run: OrchestratorRun;
  accepted: boolean;
  refusal?: AcceptRowRefusal;
  rowRevision: number;
  attemptId?: string;
}

/** True when a host authorization is well-formed and scoped to this exact event. */
export function acceptanceAuthorizationMatches(
  authorization: OrchestratorAcceptanceAuthorization | undefined,
  scope: OrchestratorAcceptanceAuthorization["scope"],
): boolean {
  if (!authorization || typeof authorization !== "object") return false;
  const decisionId = cleanText(authorization.decisionId);
  if (!decisionId) return false;
  if (
    typeof authorization.authorizedAt !== "number" ||
    !Number.isFinite(authorization.authorizedAt)
  ) {
    return false;
  }
  const reason = cleanText(authorization.reason);
  if (!reason) return false;
  const authorizationScope = authorization.scope;
  if (!authorizationScope || typeof authorizationScope !== "object") return false;
  return (
    authorizationScope.runId === scope.runId &&
    authorizationScope.rowRef === scope.rowRef &&
    authorizationScope.attemptId === scope.attemptId &&
    authorizationScope.revision === scope.revision
  );
}

/**
 * Normalize the parent's review-only rationale entries. Malformed input is
 * dropped here; `validateParentReviews` turns a resulting gap into a refusal.
 */
export function normalizeAcceptanceReviews(
  value: unknown,
): OrchestratorAcceptanceReview[] {
  if (!Array.isArray(value)) return [];
  const out: OrchestratorAcceptanceReview[] = [];
  const seen = new Set<string>();
  for (const raw of value.slice(0, MAX_ACCEPTANCE_REVIEWS)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as {
      itemId?: unknown;
      diagnosticId?: unknown;
      rationale?: unknown;
    };
    const itemId = cleanText(record.itemId).slice(0, 80);
    const diagnosticId = cleanText(record.diagnosticId).slice(0, 80);
    const rationale = cleanText(record.rationale).slice(
      0,
      MAX_ACCEPTANCE_REVIEW_CHARS,
    );
    // Exactly one target: a review-only criterion or a diagnostic. Mixed or
    // empty entries are dropped; the adapter reports them before this point.
    if (!rationale) continue;
    if (itemId && diagnosticId) continue;
    if (!itemId && !diagnosticId) continue;
    const key = itemId || `diagnostic:${diagnosticId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ itemId, ...(diagnosticId ? { diagnosticId } : {}), rationale });
  }
  return out;
}

function machineAcceptanceSnapshot(
  items: readonly OrchestratorAcceptanceItem[],
  coverageObserved = true,
): OrchestratorAcceptanceMachineSnapshot {
  const machine = items.filter((item) => item.check !== undefined);
  const pending = machine.filter((item) => item.state === "pending").length;
  return {
    required: machine.length,
    satisfied: machine.filter(
      (item) => item.state === "satisfied" || item.state === "waived",
    ).length,
    pending,
    // Truthful coverage: complete only when the checks were observed AND
    // nothing is left pending. Never a hardcoded `true`.
    coverageComplete: coverageObserved && pending === 0,
    coverageObserved,
  };
}

/**
 * Validate parent reviews against the row's review-only criteria. A review can
 * never satisfy or waive a machine-checkable requirement.
 */
function validateParentReviews(
  items: readonly OrchestratorAcceptanceItem[],
  reviews: readonly OrchestratorAcceptanceReview[],
): { ok: true } | { ok: false; code: AcceptRowRefusal; detail: string } {
  const reviewItems = items.filter((item) => item.check === undefined);
  const reviewIds = new Set(reviewItems.map((item) => item.id));
  const seen = new Set<string>();
  // Diagnostic acknowledgements (`diagnosticId`) never target a criterion and
  // are evaluated against the report's optional observations, not here.
  for (const review of reviews.filter((entry) => entry.itemId)) {
    if (!reviewIds.has(review.itemId)) {
      return {
        ok: false,
        code: "review_not_allowed",
        detail: `review for \`${review.itemId}\` is not a review-only criterion; a machine-checkable requirement is decided only by host evidence`,
      };
    }
    if (seen.has(review.itemId)) {
      return {
        ok: false,
        code: "reviews_invalid",
        detail: `duplicate review for \`${review.itemId}\``,
      };
    }
    seen.add(review.itemId);
  }
  const missing = reviewItems.filter((item) => !seen.has(item.id));
  if (missing.length > 0) {
    return {
      ok: false,
      code: "reviews_missing",
      detail: `no parent review was recorded for ${missing
        .map((item) => `\`${item.id}\``)
        .join(", ")}`,
    };
  }
  return { ok: true };
}

/**
 * The row acceptance gate. It validates the exact run/row/attempt/revision,
 * requires the latest attempt's own recorded report, and accepts only when the
 * evaluator marked every required item satisfied against THIS attempt's
 * evidence — or when a host-recorded user authorization permits an override.
 * A migrated legacy report alone is never evidence and never invents an
 * attempt identity.
 */
export function acceptRow(run: OrchestratorRun, input: AcceptRowInput): AcceptRowResult {
  const rowRef = cleanText(input.rowRef);
  const row = runRow(run, rowRef);
  if (!row) return { run, accepted: false, refusal: "unknown_row", rowRevision: 0 };
  // An authoritative undone disposition is terminal: a late report or a new
  // revision must never turn it into an acceptance receipt.
  if (row.disposition) {
    return {
      run,
      accepted: false,
      refusal: "row_disposed",
      rowRevision: row.revision,
    };
  }
  if (row.hold) {
    return {
      run,
      accepted: false,
      refusal: "row_held",
      rowRevision: row.revision,
    };
  }
  if (row.repairReason) {
    return {
      run,
      accepted: false,
      refusal: "repair_required",
      rowRevision: row.revision,
    };
  }
  if (stopIsUnproved(run)) {
    return {
      run,
      accepted: false,
      refusal: "stop_unproved",
      rowRevision: row.revision,
    };
  }
  if (!isRowRevision(input.expectedRevision) || input.expectedRevision !== row.revision) {
    return {
      run,
      accepted: false,
      refusal: "stale_revision",
      rowRevision: row.revision,
    };
  }
  const latest = latestAttempt(row);
  const legacyIdentityLess =
    row.acceptance.legacy === true && row.attempts.length === 0;
  const suppliedAttempt = input.attemptId;
  let acceptedAttemptId: string | undefined;
  if (suppliedAttempt === null || suppliedAttempt === undefined) {
    if (suppliedAttempt === undefined) {
      return {
        run,
        accepted: false,
        refusal: "missing_attempt_id",
        rowRevision: row.revision,
      };
    }
    // `null` is legal only for a migrated row that genuinely has no identity.
    if (!legacyIdentityLess) {
      return {
        run,
        accepted: false,
        refusal: "missing_attempt_id",
        rowRevision: row.revision,
      };
    }
  } else {
    if (typeof suppliedAttempt !== "string" || !suppliedAttempt.trim()) {
      return {
        run,
        accepted: false,
        refusal: "missing_attempt_id",
        rowRevision: row.revision,
        ...(latest ? { attemptId: latest.attemptId } : {}),
      };
    }
    if (!latest) {
      return {
        run,
        accepted: false,
        refusal: "report_missing",
        rowRevision: row.revision,
      };
    }
    if (latest.attemptId !== suppliedAttempt.trim()) {
      return {
        run,
        accepted: false,
        refusal: "stale_attempt",
        rowRevision: row.revision,
        attemptId: latest.attemptId,
      };
    }
    if (latest.outcome !== "reported" || !latest.report) {
      return {
        run,
        accepted: false,
        refusal: "report_missing",
        rowRevision: row.revision,
        attemptId: latest.attemptId,
      };
    }
    if (
      latest.report.runId !== run.runId ||
      latest.report.rowRef !== rowRef ||
      latest.report.attemptId !== latest.attemptId
    ) {
      return {
        run,
        accepted: false,
        refusal: "identity_mismatch",
        rowRevision: row.revision,
        attemptId: latest.attemptId,
      };
    }
    acceptedAttemptId = latest.attemptId;
  }

  // Duplicate acceptance never mutates the record again. Checked BEFORE the
  // report-revision staleness test because acceptance itself bumps the row
  // revision while the report keeps the validated revision.
  if (
    row.acceptance.status === "accepted" &&
    row.acceptance.acceptedAt !== undefined &&
    row.acceptance.acceptedRevision !== undefined &&
    (acceptedAttemptId === undefined
      ? row.acceptance.legacy === true &&
        row.acceptance.acceptedAttemptId === undefined
      : row.acceptance.acceptedAttemptId === acceptedAttemptId &&
        latest?.report?.revision === row.acceptance.acceptedRevision)
  ) {
    return {
      run,
      accepted: false,
      refusal: "already_accepted",
      rowRevision: row.revision,
      ...(acceptedAttemptId ? { attemptId: acceptedAttemptId } : {}),
    };
  }

  // A checklist/evidence change after the report bumps the row revision; the
  // old report then cannot be accepted as if it were current.
  if (
    acceptedAttemptId !== undefined &&
    latest?.report &&
    latest.report.revision !== row.revision
  ) {
    return {
      run,
      accepted: false,
      refusal: "report_stale",
      rowRevision: row.revision,
      attemptId: acceptedAttemptId,
    };
  }

  if (row.lastReport === undefined) {
    return {
      run,
      accepted: false,
      refusal: "report_missing",
      rowRevision: row.revision,
      ...(acceptedAttemptId ? { attemptId: acceptedAttemptId } : {}),
    };
  }

  const scope = {
    runId: run.runId,
    rowRef,
    attemptId: acceptedAttemptId ?? null,
    revision: row.revision,
  };
  const authorization =
    input.authorization !== undefined && acceptanceAuthorizationMatches(input.authorization, scope)
      ? input.authorization
      : undefined;
  if (input.authorization !== undefined && !authorization) {
    return {
      run,
      accepted: false,
      refusal: "authorization_invalid",
      rowRevision: row.revision,
      ...(acceptedAttemptId ? { attemptId: acceptedAttemptId } : {}),
    };
  }
  const overrideReason = cleanText(input.overrideReason).slice(0, 500);
  const authorizationReason = cleanText(authorization?.reason).slice(0, 500);
  const useOverride =
    authorization !== undefined && (overrideReason.length > 0 || authorizationReason.length > 0);
  const overrideText = overrideReason || authorizationReason;
  if (legacyIdentityLess && !useOverride) {
    // The preserved legacy report is not evidence; a new report or an
    // explicitly authorized override is required.
    return {
      run,
      accepted: false,
      refusal: authorization ? "authorization_required" : "evidence_required",
      rowRevision: row.revision,
    };
  }

  const normalizedItems = normalizeAcceptanceItems(input.items ?? row.acceptance.items);
  let items = normalizedItems;
  const evidence = uniqueEvidence(input.evidence ?? []);
  const reviews = normalizeAcceptanceReviews(input.reviews);
  const at = input.now ?? Date.now();
  let decision: OrchestratorAcceptanceDecision;
  if (!useOverride) {
    // Machine criteria are host-evaluated and cannot be waived by the parent.
    const machineUnresolved = items.filter(
      (item) =>
        item.check !== undefined &&
        item.state !== "satisfied" &&
        item.state !== "waived",
    );
    if (machineUnresolved.length > 0) {
      return {
        run,
        accepted: false,
        refusal: "checklist_incomplete",
        rowRevision: row.revision,
        ...(acceptedAttemptId ? { attemptId: acceptedAttemptId } : {}),
      };
    }
    const reviewValidation = validateParentReviews(items, reviews);
    if (!reviewValidation.ok) {
      return {
        run,
        accepted: false,
        refusal: reviewValidation.code,
        rowRevision: row.revision,
        ...(acceptedAttemptId ? { attemptId: acceptedAttemptId } : {}),
      };
    }
    if (reviewValidation.ok && items.some((item) => item.check === undefined)) {
      // A recorded parent review sets the qualitative item's accepted state.
      items = items.map((item) =>
        item.check === undefined ? { ...item, state: "satisfied" } : item,
      );
    }
    if (evidence.length === 0) {
      return {
        run,
        accepted: false,
        refusal: "evidence_required",
        rowRevision: row.revision,
        ...(acceptedAttemptId ? { attemptId: acceptedAttemptId } : {}),
      };
    }
    decision = {
      kind: "parent_review",
      decidedAt: at,
      validatedRevision: row.revision,
      attemptId: acceptedAttemptId ?? null,
      ...(items.length === 0 ? { wholeRow: true } : {}),
      reviews,
      machine: machineAcceptanceSnapshot(items),
    };
  } else {
    decision = {
      kind: "human_exception",
      decidedAt: at,
      validatedRevision: row.revision,
      attemptId: acceptedAttemptId ?? null,
      ...(items.length === 0 ? { wholeRow: true } : {}),
      reviews,
      machine: machineAcceptanceSnapshot(items),
    };
  }

  const revision = nextRevision(row.revision);
  return {
    run: touch(
      run,
      {
        rows: run.rows.map((candidate) =>
          candidate.ref === rowRef
            ? {
                ...candidate,
                revision,
                acceptance: {
                  ...candidate.acceptance,
                  status: "accepted",
                  items,
                  evidence: mergeEvidence(candidate.acceptance.evidence, evidence),
                  acceptedAt: at,
                  acceptedRevision: row.revision,
                  ...(acceptedAttemptId
                    ? { acceptedAttemptId }
                    : {}),
                  ...(useOverride
                    ? {
                        overrideReason: overrideText,
                        ...(authorization ? { authorization } : {}),
                      }
                    : {}),
                  decision,
                },
              }
            : candidate,
        ),
      },
      at,
    ),
    accepted: true,
    rowRevision: revision,
    ...(acceptedAttemptId ? { attemptId: acceptedAttemptId } : {}),
  };
}


export function setRunPhase(
  run: OrchestratorRun,
  phase: OrchestratorRunPhase,
): OrchestratorRun {
  // `paused` and `interrupted` are recovery states: their reason must survive
  // the operator's follow-up `setPhase` call after an abort/failure.
  const base =
    phase === "interrupted" || phase === "paused"
      ? run
      : clearBlockedReason(run);
  const withoutPause =
    isTerminalRunPhase(phase) && base.userPause !== undefined
      ? (({ userPause: _drop, ...rest }) => rest)(base)
      : base;
  return touch(withoutPause, { phase });
}

/**
 * Phases that end a run. A terminal run is sealed: dispatch, retry and resume
 * must not revive it, and a new `orchestrator_start` replaces the record
 * instead. Kept as a tuple so the operator and `index.ts` share one list.
 */
export const TERMINAL_RUN_PHASES = ["completed", "cancelled", "incomplete"] as const;

export type TerminalRunPhase = (typeof TERMINAL_RUN_PHASES)[number];

/** True when the phase no longer admits dispatch, retry or resume. */
export function isTerminalRunPhase(
  phase: OrchestratorRunPhase | undefined,
): phase is TerminalRunPhase {
  return (TERMINAL_RUN_PHASES as readonly (OrchestratorRunPhase | undefined)[]).includes(
    phase,
  );
}

/** True once a row has an authoritative undone disposition. */
export function rowDisposed(
  row: OrchestratorRunRow | undefined,
): boolean {
  return row?.disposition !== undefined;
}

/**
 * True when the run has at least one row and every row ref is settled by TODO
 * status. Display/auto-completion only: admission uses the authority predicate.
 */
export function runRowsSettled(
  run: OrchestratorRun,
  isSettled: (ref: string) => boolean,
): boolean {
  return run.rows.length > 0 && run.rows.every((row) => isSettled(row.ref));
}

/** The authoritative lifecycle of one row, from the run record alone. */
export function rowAuthority(
  row: OrchestratorRunRow | undefined,
): OrchestratorRowAuthority {
  if (!row) return "open";
  if (row.disposition) return "disposed";
  if (row.acceptance.status === "accepted") return "accepted";
  if (row.hold) return "held";
  const latest = latestAttempt(row);
  if (latest && latest.outcome === "reported" && row.lastReport !== undefined) {
    return "reported";
  }
  return "open";
}

/**
 * True when every row is closed by the run record: accepted or committed
 * disposition. A settled TODO list is deliberately not enough.
 */
export function runRowsSettledByAuthority(run: OrchestratorRun): boolean {
  return (
    run.rows.length > 0 &&
    run.rows.every((row) => {
      const authority = rowAuthority(row);
      return authority === "accepted" || authority === "disposed";
    })
  );
}

/** One native row reduced to its authority classification. */
export interface OrchestratorRunRowClassification {
  ref: string;
  authority: OrchestratorRowAuthority;
  /** True when the row carries a committed undone disposition. */
  disposed: boolean;
  dispositionKind?: OrchestratorRowDispositionKind;
  /** The flattened roster status: the disposition kind, else the authority. */
  status: string;
}

/**
 * One pure native classification of a run's rows, shared by closure, active
 * work and reporting. It is derived from the run record alone (never the
 * mutable TODO list), so a flattened status string can never be mistaken for
 * open work: a disposed row is closed, and only open/reported/held rows are
 * outstanding. `outstanding` is the positive-evidence count a parent waits
 * on; `rosterClosed` is the negative proof that nothing is left to do.
 */
export interface OrchestratorRunClassification {
  rows: OrchestratorRunRowClassification[];
  total: number;
  accepted: number;
  disposed: number;
  open: number;
  reported: number;
  held: number;
  /** Rows still needing an owner action: open + reported + held. */
  outstanding: number;
  /** True when every row is closed (accepted or disposed) and there is one. */
  rosterClosed: boolean;
}

export function classifyOrchestratorRun(
  run: OrchestratorRun | undefined,
): OrchestratorRunClassification {
  const rows = run?.rows ?? [];
  const classified: OrchestratorRunRowClassification[] = rows.map(
    (row): OrchestratorRunRowClassification => {
      const authority = rowAuthority(row);
      const dispositionKind = row.disposition?.kind;
      return {
        ref: row.ref,
        authority,
        disposed: row.disposition !== undefined,
        ...(dispositionKind === undefined ? {} : { dispositionKind }),
        status: String(dispositionKind ?? authority),
      };
    },
  );
  let accepted = 0;
  let disposed = 0;
  let open = 0;
  let reported = 0;
  let held = 0;
  for (const row of classified) {
    if (row.authority === "accepted") accepted += 1;
    else if (row.authority === "disposed") disposed += 1;
    else if (row.authority === "open") open += 1;
    else if (row.authority === "reported") reported += 1;
    else if (row.authority === "held") held += 1;
  }
  return {
    rows: classified,
    total: classified.length,
    accepted,
    disposed,
    open,
    reported,
    held,
    outstanding: open + reported + held,
    rosterClosed:
      classified.length > 0 && accepted + disposed === classified.length,
  };
}

/**
 * Whether a new run may replace this record.
 *
 * A live child, an unproven stop or an unreadable run always blocks. Otherwise
 * only a terminal phase or a run whose rows are settled by the run record may
 * be replaced: cancelling a bound TODO must never discard an unreviewed report.
 */
export function runAcceptsNewStart(
  run: OrchestratorRun,
  options: { childLive?: boolean } = {},
): boolean {
  if (options.childLive) return false;
  if (run.phase === "stopping") return false;
  if (run.phaseUnsupported !== undefined) return false;
  if (run.phase === "interrupted" && run.stopIntent !== undefined) return false;
  return isTerminalRunPhase(run.phase) || runRowsSettledByAuthority(run);
}

/** True while a persisted stop intent still needs proof or reconciliation. */
export function stopIsUnproved(run: OrchestratorRun | undefined): boolean {
  if (!run) return false;
  if (run.phase === "stopping") return true;
  return (
    run.phase === "interrupted" &&
    run.stopIntent?.state === "reconciliation_required"
  );
}

/**
 * Persist the intent of a stop before any awaited teardown. One live stop per
 * run: a second request keeps the existing intent instead of replacing it.
 */
export function beginStop(
  run: OrchestratorRun,
  input: {
    intentId: string;
    source: OrchestratorStopSource;
    sessionId?: string;
    childSessionId?: string;
    handleGeneration?: number;
    now?: number;
    reason?: string;
  },
): OrchestratorRun {
  if (isTerminalRunPhase(run.phase)) return run;
  const intentId = cleanText(input.intentId);
  if (!intentId) return run;
  if (run.stopIntent) return run;
  const at = input.now ?? Date.now();
  const intent: OrchestratorRunStopIntent = {
    intentId,
    requestedAt: at,
    source: input.source,
    runId: run.runId,
    state: "pending_drain",
    ...(input.sessionId ? { sessionId: cleanText(input.sessionId) } : {}),
    ...(input.childSessionId
      ? { childSessionId: cleanText(input.childSessionId) }
      : {}),
    ...(typeof input.handleGeneration === "number"
      ? { handleGeneration: input.handleGeneration }
      : {}),
    ...(input.reason ? { reason: cleanText(input.reason).slice(0, 500) } : {}),
  };
  return touch(
    run,
    {
      phase: "stopping",
      stopIntent: intent,
      blockedReason:
        cleanText(input.reason) || "a stop was requested for this run",
    },
    at,
  );
}

/**
 * Record the outcome of one proof-producing stop recheck. Only a matching
 * intent may change the run, and only proven evidence may seal it `cancelled`.
 */
export function recordStopRecheck(
  run: OrchestratorRun,
  input: {
    intentId: string;
    evidence: { result: OrchestratorStopEvidence; detail?: string };
    now?: number;
  },
): OrchestratorRun {
  const intent = run.stopIntent;
  if (!intent || intent.intentId !== cleanText(input.intentId)) return run;
  if (isTerminalRunPhase(run.phase)) return run;
  const at = input.now ?? Date.now();
  const lastRecheck = {
    at,
    result: input.evidence.result,
    ...(input.evidence.detail
      ? { detail: cleanText(input.evidence.detail).slice(0, 500) }
      : {}),
  };
  if (input.evidence.result === "uncertain") {
    return touch(
      run,
      {
        phase: run.phase === "stopping" ? "stopping" : "interrupted",
        stopIntent: { ...intent, state: "reconciliation_required", lastRecheck },
        blockedReason:
          "the stop could not prove that host-owned work stopped; reconcile before starting anything new",
      },
      at,
    );
  }
  const { stopIntent: _dropIntent, ...rest } = run;
  return touch(
    rest,
    {
      phase: "cancelled",
      stopReceipt: {
        intentId: intent.intentId,
        runId: run.runId,
        ...(intent.childSessionId ? { childSessionId: intent.childSessionId } : {}),
        at,
        result: input.evidence.result,
      },
    },
    at,
  );
}

/** True while a durable USER pause fence is held on this run. */
export function userPauseActive(run: OrchestratorRun | undefined): boolean {
  return run?.userPause !== undefined;
}

/** Establish the durable user-pause fence BEFORE any awaited quiesce. */
export function beginUserPause(
  run: OrchestratorRun,
  input: {
    pauseId: string;
    source: OrchestratorUserPauseSource;
    reason?: string;
    now?: number;
  },
): OrchestratorRun {
  if (isTerminalRunPhase(run.phase)) return run;
  const at = input.now ?? Date.now();
  return touch(
    run,
    {
      phase: "paused",
      userPause: {
        pauseId: cleanText(input.pauseId),
        requestedAt: at,
        source: input.source,
        state: "pausing",
        ...(input.reason
          ? { reason: cleanText(input.reason).slice(0, 500) }
          : {}),
      },
    },
    at,
  );
}

/** Mark the exact user pause acknowledged/settled; idempotent on a match. */
export function settleUserPause(
  run: OrchestratorRun,
  input: { pauseId: string; now?: number },
): OrchestratorRun {
  const pause = run.userPause;
  if (!pause || pause.pauseId !== cleanText(input.pauseId)) return run;
  if (pause.state === "paused") return run;
  const at = input.now ?? Date.now();
  return touch(
    run,
    { userPause: { ...pause, state: "paused", settledAt: at } },
    at,
  );
}

/** Clear the exact user pause, optionally writing the next phase. */
export function clearUserPause(
  run: OrchestratorRun,
  input: { pauseId?: string; phase?: OrchestratorRunPhase; now?: number } = {},
): OrchestratorRun {
  const pause = run.userPause;
  if (!pause) return input.phase ? touch(run, { phase: input.phase }, input.now) : run;
  if (input.pauseId && pause.pauseId !== cleanText(input.pauseId)) return run;
  const { userPause: _drop, ...rest } = run;
  return touch(
    rest,
    input.phase ? { phase: input.phase } : {},
    input.now,
  );
}

/** Persist a durable nonterminal hold on one row. */
export function setRowHold(
  run: OrchestratorRun,
  input: {
    rowRef: string;
    cause: OrchestratorHoldCause;
    outstanding: readonly string[];
    note?: string;
    now?: number;
  },
): OrchestratorRun {
  const rowRef = cleanText(input.rowRef);
  const row = runRow(run, rowRef);
  if (!row) return run;
  if (row.disposition || row.acceptance.status === "accepted") return run;
  if (input.cause === "prerequisite") {
    const edges = row.dependsOn ?? [];
    const valid =
      edges.length > 0 &&
      edges.every((dep) => {
        const refNum = Number(dep);
        return (
          /^\d+$/.test(dep) &&
          refNum > 0 &&
          refNum < Number(row.ref) &&
          runRow(run, dep) !== undefined
        );
      });
    if (!valid) return run;
  }
  const at = input.now ?? Date.now();
  const revision = nextRevision(row.revision);
  const hold: OrchestratorRunHold = {
    holdId: `hold-${run.runId}-${rowRef}-${revision}`,
    cause: input.cause,
    ref: rowRef,
    attemptId: latestAttempt(row)?.attemptId ?? null,
    rowRevision: row.revision,
    outstanding: [...new Set(input.outstanding.map((item) => cleanText(item)))].filter(
      Boolean,
    ),
    recheck: "orchestrator_resume_row",
    heldAt: at,
    ...(input.note ? { note: cleanText(input.note).slice(0, 500) } : {}),
  };
  return touch(
    run,
    {
      rows: run.rows.map((candidate) =>
        candidate.ref === rowRef
          ? { ...candidate, revision, hold }
          : candidate,
      ),
    },
    at,
  );
}

/** Clear a hold only when the caller names the exact identity it reviewed. */
export function clearRowHold(
  run: OrchestratorRun,
  input: { rowRef: string; expectHoldId: string; now?: number },
): { run: OrchestratorRun; ok: boolean; reason?: string } {
  const row = runRow(run, cleanText(input.rowRef));
  if (!row?.hold) return { run, ok: false, reason: "that row is not held" };
  if (row.hold.holdId !== input.expectHoldId) {
    return {
      run,
      ok: false,
      reason: `the hold changed (current ${row.hold.holdId}); re-read the row and retry`,
    };
  }
  const at = input.now ?? Date.now();
  const { hold: _drop, ...rest } = row;
  return {
    run: touch(
      run,
      {
        rows: run.rows.map((candidate) =>
          candidate.ref === row.ref
            ? { ...rest, revision: nextRevision(row.revision) }
            : candidate,
        ),
      },
      at,
    ),
    ok: true,
  };
}

/** Why a row cannot be dispatched, retried or resumed right now. */
export function rowActionRefusal(
  run: OrchestratorRun,
  row: OrchestratorRunRow | undefined,
): string | undefined {
  if (!row) return "Unknown row.";
  if (row.disposition) {
    return `Row ${row.ref} is closed (${row.disposition.kind}). Closed work is never reopened; use orchestrator_recover for an approved linked row.`;
  }
  if (row.acceptance.status === "accepted") {
    return `Row ${row.ref} is already accepted and immutable; use orchestrator_recover for remaining approved work.`;
  }
  if (row.repairReason) {
    return `Row ${row.ref} needs reconciliation before it can run: ${row.repairReason}`;
  }
  if (row.hold) {
    return `Row ${row.ref} is held (${row.hold.cause}: ${row.hold.outstanding.join(", ") || "waiting"}). Use orchestrator_resume_row to recheck.`;
  }
  const unmet = (row.dependsOn ?? []).filter((dep) => {
    const depRow = runRow(run, dep);
    return !depRow || rowAuthority(depRow) !== "accepted";
  });
  if (unmet.length > 0) {
    return `Row ${row.ref} waits for declared prerequisite ${unmet.join(", ")} to be accepted; a report or a settled TODO is not acceptance.`;
  }
  if (stopIsUnproved(run)) {
    return "The run has an unproven stop intent; reconcile it before starting more work.";
  }
  return undefined;
}

export interface RecoveryRequest {
  sourceRunId: string;
  sourceRef: string;
  sourceAttemptId: string | null;
  sourceRevision: number;
  remainingWork: string;
  now?: number;
}

export type RecoveryRefusalCode =
  | "invalid_request"
  | "unknown_source"
  | "stale_source"
  | "source_open"
  | "duplicate_recovery"
  | "row_limit"
  | "scope_requires_operator";

export type RecoveryResult =
  | { ok: true; run: OrchestratorRun; row: OrchestratorRunRow }
  | { ok: false; code: RecoveryRefusalCode; reason: string };

const RECOVERY_TEXT_MAX = 4_000;

export const ORCHESTRATOR_OBLIGATION_ROSTER_LIMIT = 200;

function recoveryRow(
  run: OrchestratorRun,
  source: OrchestratorRunRow,
  remainingWork: string,
  at: number,
  sourceRunId: string = run.runId,
): OrchestratorRunRow {
  const latest = latestAttempt(source)?.attemptId ?? null;
  const authority = rowAuthority(source);
  const kind = authority === "accepted" ? "accepted" : "undone";
  const logicalId =
    source.lineage?.logicalId ?? `logical-${sourceRunId}-${source.ref}`;
  const items = source.acceptance.items.map((item) => ({
    ...item,
    state: "pending" as const,
  }));
  return {
    ref: String(run.rows.length + 1),
    text: `[recovery ${sourceRunId}/${source.ref}] ${remainingWork}`,
    ...(source.workspaceId ? { workspaceId: source.workspaceId } : {}),
    ...(source.cwd ? { cwd: source.cwd } : {}),
    revision: 0,
    attempts: [],
    acceptance:
      items.length > 0
        ? { status: "pending" as const, items, evidence: [] }
        : emptyAcceptance(),
    contract: {
      hardConstraints: [...source.contract.hardConstraints],
      forbiddenTools: [...source.contract.forbiddenTools],
      shellQuarantine: source.contract.shellQuarantine,
      ...(source.contract.commitPolicy
        ? { commitPolicy: source.contract.commitPolicy }
        : {}),
    },
    ...(source.dependsOn && source.dependsOn.length > 0
      ? { dependsOn: [...source.dependsOn] }
      : {}),
    ...(source.requiredGit ? { requiredGit: { ...source.requiredGit } } : {}),
    lineage: {
      logicalId,
      source: {
        runId: sourceRunId,
        ref: source.ref,
        attemptId: latest,
        revision: source.revision,
        kind,
      },
      observedRounds:
        (source.lineage?.observedRounds ?? 0) + source.attempts.length,
      unknownHistory:
        source.attemptsUnknown === true || source.lineage?.unknownHistory === true,
      recoveredAt: at,
    },
  };
}

function validateRecoverySource(
  run: OrchestratorRun,
  input: RecoveryRequest,
): { row: OrchestratorRunRow; remainingWork: string } | { code: RecoveryRefusalCode; reason: string } {
  const sourceRef = cleanText(input.sourceRef);
  const remainingWork = cleanText(input.remainingWork).slice(0, RECOVERY_TEXT_MAX);
  if (!sourceRef || !remainingWork) {
    return {
      code: "invalid_request",
      reason: "Recovery needs the exact source row ref and a bounded remaining-work request.",
    };
  }
  if (run.runId !== cleanText(input.sourceRunId)) {
    return { code: "unknown_source", reason: "That run is not the current run record." };
  }
  if (stopIsUnproved(run)) {
    return {
      code: "scope_requires_operator",
      reason: "The run has an unproven stop intent; reconcile it before creating recovery work.",
    };
  }
  const source = runRow(run, sourceRef);
  if (!source) {
    return { code: "unknown_source", reason: `Row ${sourceRef} does not exist in this run.` };
  }
  const latest = latestAttempt(source)?.attemptId ?? null;
  if (source.revision !== input.sourceRevision || latest !== input.sourceAttemptId) {
    return {
      code: "stale_source",
      reason: `Row ${sourceRef} changed (revision ${source.revision}, attempt ${latest ?? "none"}); re-read it and retry.`,
    };
  }
  const authority = rowAuthority(source);
  if (authority !== "accepted" && authority !== "disposed") {
    return {
      code: "source_open",
      reason: `Row ${sourceRef} is not closed (${authority}); continue or hold it instead of recovering it.`,
    };
  }
  const logicalId =
    source.lineage?.logicalId ?? `logical-${run.runId}-${source.ref}`;
  const chain = run.rows.filter(
    (candidate) =>
      (candidate.lineage?.logicalId ??
        `logical-${run.runId}-${candidate.ref}`) === logicalId,
  );
  if (chain.length >= LOGICAL_ROW_MAX_ROWS) {
    return {
      code: "row_limit",
      reason: `This logical chain already has ${chain.length} rows; the bounded limit is ${LOGICAL_ROW_MAX_ROWS}.`,
    };
  }
  if (chain.some((candidate) => candidate.lineage?.source?.ref === source.ref)) {
    return {
      code: "duplicate_recovery",
      reason: `Row ${sourceRef} already has a linked recovery row.`,
    };
  }
  if (
    chain.some((candidate) => {
      const state = rowAuthority(candidate);
      return state === "open" || state === "reported" || state === "held";
    })
  ) {
    return {
      code: "duplicate_recovery",
      reason: "This logical chain already has a live successor; finish or close it first.",
    };
  }
  return { row: source, remainingWork };
}

/** Append one linked recovery row to the current run. Registers only. */
export function recordRecoveryRow(
  run: OrchestratorRun,
  input: RecoveryRequest,
): RecoveryResult {
  const checked = validateRecoverySource(run, input);
  if (!("row" in checked)) return { ok: false, ...checked };
  const at = input.now ?? Date.now();
  const row = recoveryRow(run, checked.row, checked.remainingWork, at);
  return { ok: true, run: touch(run, { rows: [...run.rows, row] }, at), row };
}

/**
 * Create a linked successor run for work that was closed in a sealed run. The
 * old record is retained untouched; the new run carries one open recovery row
 * and the source identity in `recoveredFrom`.
 */
export function createSuccessorRunForRecovery(
  sourceRun: OrchestratorRun,
  input: RecoveryRequest,
): RecoveryResult {
  if (!isTerminalRunPhase(sourceRun.phase)) {
    return {
      ok: false,
      code: "invalid_request",
      reason: "A successor run is only for a sealed run; recover inside the active run instead.",
    };
  }
  const checked = validateRecoverySource(sourceRun, input);
  if (!("row" in checked)) return { ok: false, ...checked };
  if ((checked.row.dependsOn ?? []).length > 0) {
    return {
      ok: false,
      code: "scope_requires_operator",
      reason:
        "The closed row declares prerequisites that only exist in the sealed run; recover inside an approved active run or get the remaining scope approved again.",
    };
  }
  const at = input.now ?? Date.now();
  const steps = sourceRun.rows.map((sourceRow) => {
    const selected = sourceRow.ref === checked.row.ref;
    const criteria = sourceRow.acceptance.items.map((item) => ({
      id: item.id,
      text: item.text,
      ...(item.check ? { check: item.check } : {}),
    }));
    return {
      text: selected
        ? `[recovery ${sourceRun.runId}/${sourceRow.ref}] ${checked.remainingWork}`
        : `[verification-only ${sourceRun.runId}/${sourceRow.ref}] Revalidate ${sourceRow.text}`,
      ...(sourceRow.workspaceId ? { workspace: sourceRow.workspaceId } : {}),
      ...(sourceRow.contract.hardConstraints.length > 0
        ? { hardConstraints: sourceRow.contract.hardConstraints }
        : {}),
      ...(sourceRow.contract.forbiddenTools.length > 0
        ? { forbiddenTools: sourceRow.contract.forbiddenTools }
        : {}),
      ...(sourceRow.contract.shellQuarantine ? { shellQuarantine: true } : {}),
      ...(sourceRow.contract.commitPolicy
        ? { commitPolicy: sourceRow.contract.commitPolicy }
        : {}),
      ...(criteria.length > 0 ? { acceptance: criteria } : {}),
      ...(sourceRow.dependsOn && sourceRow.dependsOn.length > 0
        ? { dependsOn: sourceRow.dependsOn }
        : {}),
    };
  });
  const successor = createOrchestratorRun({
    title: `${sourceRun.title} (recovery)`,
    ...(sourceRun.planPath ? { planPath: sourceRun.planPath } : {}),
    steps,
    ...(sourceRun.workspaces ? { workspaces: sourceRun.workspaces } : {}),
    now: at,
  });
  let selectedRow: OrchestratorRunRow | undefined;
  const rows = successor.rows.map((createdRow, index) => {
    const sourceRow = sourceRun.rows[index];
    if (!sourceRow) return createdRow;
    const selected = sourceRow.ref === checked.row.ref;
    const sourceAuthority = rowAuthority(sourceRow);
    const logicalId =
      sourceRow.lineage?.logicalId ?? `logical-${sourceRun.runId}-${sourceRow.ref}`;
    const lineage = {
      logicalId,
      source: {
        runId: sourceRun.runId,
        ref: sourceRow.ref,
        attemptId: latestAttempt(sourceRow)?.attemptId ?? null,
        revision: sourceRow.revision,
        kind: (sourceAuthority === "accepted" ? "accepted" : "undone") as "accepted" | "undone",
      },
      observedRounds: (sourceRow.lineage?.observedRounds ?? 0) + sourceRow.attempts.length,
      unknownHistory:
        sourceRow.attemptsUnknown === true || sourceRow.lineage?.unknownHistory === true,
      recoveredAt: at,
    };
    const row: OrchestratorRunRow = { ...createdRow, lineage };
    if (selected) selectedRow = row;
    return row;
  });
  if (!selectedRow) {
    return {
      ok: false,
      code: "unknown_source",
      reason: "The source row could not be preserved in the recovery roster.",
    };
  }
  const obligationRoster: OrchestratorObligationRosterEntry[] = sourceRun.rows.map((sourceRow) => {
    const authority = rowAuthority(sourceRow);
    return {
      sourceRunId: sourceRun.runId,
      sourceRef: sourceRow.ref,
      text: sourceRow.text,
      outcome:
        sourceRow.ref === checked.row.ref
          ? "undone"
          : authority === "accepted"
            ? "accepted"
            : "verification_only",
      requiredItemIds: sourceRow.acceptance.items.map((item) => item.id),
    };
  });
  const run = touch(
    successor,
    {
      rows,
      obligationRoster,
      recoveredFrom: {
        runId: sourceRun.runId,
        ref: checked.row.ref,
        attemptId: latestAttempt(checked.row)?.attemptId ?? null,
        revision: checked.row.revision,
        logicalId: selectedRow.lineage?.logicalId ?? `logical-${sourceRun.runId}-${checked.row.ref}`,
      },
    },
    at,
  );
  return { ok: true, run, row: selectedRow };
}

/**
 * The reload lost the in-process child, or the child reported an error/abort.
 * The run stays resumable through `/orchestrator retry`.
 */
export function markRunInterrupted(
  run: OrchestratorRun,
  input: { now?: number; reason?: string } = {},
): OrchestratorRun {
  return {
    ...run,
    phase: "interrupted",
    blockedReason:
      cleanText(input.reason) || "the in-process child did not survive the reload",
    updatedAt: input.now ?? Date.now(),
  };
}

/** The workspace a row targets, or undefined when the run declares none. */
export function workspaceForRow(
  run: OrchestratorRun,
  row: OrchestratorRunRow | undefined,
): OrchestratorRunWorkspace | undefined {
  const id = row?.workspaceId;
  if (id) {
    const declared = run.workspaces?.find((workspace) => workspace.id === id);
    if (declared) return declared;
  }
  if (!row?.cwd) return undefined;
  return run.workspaces?.find((workspace) => workspace.root === row.cwd);
}

export function validateObligationRosterCoverage(run: OrchestratorRun):
  | { ok: true }
  | { ok: false; reason: string } {
  if (!run.obligationRoster) return { ok: true };
  for (const entry of run.obligationRoster) {
    const matches = run.rows.filter(
      (row) =>
        row.lineage?.source?.runId === entry.sourceRunId &&
        row.lineage?.source?.ref === entry.sourceRef,
    );
    if (matches.length !== 1) {
      return {
        ok: false,
        reason: `original obligation ${entry.sourceRunId}/${entry.sourceRef} is not represented exactly once in the current roster`,
      };
    }
    const ids = new Set(matches[0]!.acceptance.items.map((item) => item.id));
    for (const id of entry.requiredItemIds) {
      if (!ids.has(id)) {
        return {
          ok: false,
          reason: `original obligation ${entry.sourceRunId}/${entry.sourceRef} is missing required check ${id}`,
        };
      }
    }
  }
  return { ok: true };
}

export function runRow(run: OrchestratorRun, ref: string): OrchestratorRunRow | undefined {
  return run.rows.find((row) => row.ref === String(ref));
}

/** Next row that is not completed in the TODO list. */
export function nextPendingRow(
  run: OrchestratorRun,
  isCompleted: (ref: string) => boolean,
): OrchestratorRunRow | undefined {
  return run.rows.find((row) => !isCompleted(row.ref));
}

/** Drop corrupt workspace entries instead of failing the whole restore. */
function restoreWorkspaces(value: unknown): OrchestratorRunWorkspace[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const workspaces: OrchestratorRunWorkspace[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const workspace = entry as Partial<OrchestratorRunWorkspace>;
    const id = typeof workspace.id === "string" ? workspace.id.trim() : "";
    const root = typeof workspace.root === "string" ? workspace.root.trim() : "";
    if (!id || !root || seen.has(id)) continue;
    seen.add(id);
    workspaces.push({
      id,
      root,
      kind: workspace.kind === "git" ? "git" : "plain",
      displayPath:
        typeof workspace.displayPath === "string" && workspace.displayPath.trim()
          ? workspace.displayPath
          : root,
      primary: workspace.primary === true,
    });
  }
  return workspaces.length > 0 ? ensureSinglePrimary(workspaces) : undefined;
}

function isRestorableAttemptOutcome(value: unknown): value is OrchestratorAttemptOutcome {
  return (
    value === "running" ||
    value === "reported" ||
    value === "failed" ||
    value === "aborted" ||
    value === "unknown"
  );
}

function isRestorableAcceptanceStatus(
  value: unknown,
): value is OrchestratorAcceptanceStatus {
  return value === "pending" || value === "accepted" || value === "not_evaluated";
}

function isRestorableAcceptanceItemState(
  value: unknown,
): value is OrchestratorAcceptanceItemState {
  return value === "pending" || value === "satisfied" || value === "waived";
}

/** Validate a report identity against the run/row/attempt it claims to belong to. */
function restoreReportIdentity(
  value: unknown,
  runId: string,
  rowRef: string,
  attemptId: string,
): OrchestratorReportIdentity | undefined {
  if (!value || typeof value !== "object") return undefined;
  const report = value as Partial<OrchestratorReportIdentity>;
  if (report.runId !== runId || report.rowRef !== rowRef) return undefined;
  if (report.attemptId !== attemptId) return undefined;
  if (!isRowRevision(report.revision)) return undefined;
  if (typeof report.recordedAt !== "number" || !Number.isFinite(report.recordedAt)) {
    return undefined;
  }
  return {
    runId,
    rowRef,
    attemptId,
    revision: report.revision,
    recordedAt: report.recordedAt,
  };
}

/** True for a plain object; the one narrowing step every restored record needs. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Restore retained baseline-comparison coverage. Absent coverage (v1/early v2)
 * is honestly incomplete; a claimed-complete record is only complete when the
 * retained fingerprints and truncation flags actually support it.
 */
function restoreAttemptCoverage(
  value: unknown,
  fingerprints: OrchestratorAttemptEvidence["baseline"]["fingerprints"],
  dirtyLength: number,
  dirtyTruncated: boolean,
): OrchestratorAttemptEvidence["delta"]["coverage"] | undefined {
  if (value === undefined) {
    return {
      complete: false,
      reasons: ["the retained attempt evidence predates baseline coverage recording"],
      baselineDirty: dirtyLength,
      fingerprinted: fingerprints?.hashed ?? 0,
      unreadable: fingerprints?.unreadable ?? dirtyLength,
      unchangedDirty: 0,
      sameStatusChanged: 0,
      restoredOrRemoved: 0,
      unattributed: 0,
      truncated: dirtyTruncated,
    };
  }
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.complete !== "boolean" ||
    !Array.isArray(record.reasons) ||
    record.reasons.some((reason) => typeof reason !== "string") ||
    typeof record.baselineDirty !== "number" ||
    typeof record.fingerprinted !== "number" ||
    typeof record.unreadable !== "number" ||
    typeof record.unchangedDirty !== "number" ||
    typeof record.sameStatusChanged !== "number" ||
    typeof record.restoredOrRemoved !== "number" ||
    typeof record.unattributed !== "number" ||
    typeof record.truncated !== "boolean"
  ) {
    return undefined;
  }
  const reasons = record.reasons as string[];
  const claimedComplete =
    record.complete === true &&
    fingerprints !== undefined &&
    record.truncated === false &&
    reasons.length === 0;
  return {
    // A record without comparable baseline fingerprints (or with truncation
    // gaps) cannot prove a complete comparison, even if a stored flag said so.
    complete: claimedComplete,
    reasons:
      record.complete === true && !claimedComplete
        ? [
            ...(fingerprints === undefined
              ? ["the retained baseline has no comparable fingerprints"]
              : []),
            ...(record.truncated === true
              ? ["the retained baseline comparison was truncated"]
              : []),
            ...(reasons.length === 0
              ? ["the retained baseline comparison coverage was inconsistent"]
              : []),
            ...reasons,
          ]
        : [...reasons],
    baselineDirty: record.baselineDirty as number,
    fingerprinted: record.fingerprinted as number,
    unreadable: record.unreadable as number,
    unchangedDirty: record.unchangedDirty as number,
    sameStatusChanged: record.sameStatusChanged as number,
    restoredOrRemoved: record.restoredOrRemoved as number,
    unattributed: record.unattributed as number,
    truncated: record.truncated as boolean,
  };
}

/**
 * Restore retained attempt evidence. It is host-observed data, but it crosses
 * the session-entry boundary, so every field is re-checked and a malformed
 * record is dropped rather than trusted or used to fabricate acceptance.
 */
function restoreAttemptEvidence(
  value: unknown,
): OrchestratorAttemptEvidence | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<OrchestratorAttemptEvidence>;
  if (typeof record.capturedAt !== "number" || !Number.isFinite(record.capturedAt)) {
    return undefined;
  }
  const baseline = record.baseline as Record<string, unknown> | undefined;
  if (!baseline || typeof baseline !== "object") return undefined;
  const kind = baseline.kind;
  if (kind !== "git" && kind !== "plain" && kind !== "unavailable") return undefined;
  if (typeof baseline.root !== "string") return undefined;
  if (!Array.isArray(baseline.dirty)) return undefined;
  const dirty: Array<{
    path: string;
    code: string;
    fingerprint?: string;
    fingerprintError?: string;
  }> = [];
  for (const entry of baseline.dirty) {
    if (!entry || typeof entry !== "object") return undefined;
    const item = entry as {
      path?: unknown;
      code?: unknown;
      fingerprint?: unknown;
      fingerprintError?: unknown;
    };
    if (typeof item.path !== "string" || typeof item.code !== "string") return undefined;
    if (item.fingerprint !== undefined && typeof item.fingerprint !== "string") {
      return undefined;
    }
    if (
      item.fingerprintError !== undefined &&
      typeof item.fingerprintError !== "string"
    ) {
      return undefined;
    }
    dirty.push({
      path: item.path,
      code: item.code,
      ...(typeof item.fingerprint === "string"
        ? { fingerprint: item.fingerprint }
        : {}),
      ...(typeof item.fingerprintError === "string"
        ? { fingerprintError: item.fingerprintError }
        : {}),
    });
  }
  if (typeof baseline.dirtyTruncated !== "boolean") return undefined;
  let fingerprints: OrchestratorAttemptEvidence["baseline"]["fingerprints"];
  if (baseline.fingerprints !== undefined) {
    if (!baseline.fingerprints || typeof baseline.fingerprints !== "object") {
      return undefined;
    }
    const value = baseline.fingerprints as Record<string, unknown>;
    if (
      typeof value.total !== "number" ||
      typeof value.hashed !== "number" ||
      typeof value.missingState !== "number" ||
      typeof value.unreadable !== "number" ||
      !Number.isInteger(value.total) ||
      !Number.isInteger(value.hashed) ||
      !Number.isInteger(value.missingState) ||
      !Number.isInteger(value.unreadable) ||
      value.total < 0 ||
      value.hashed < 0 ||
      value.missingState < 0 ||
      value.unreadable < 0 ||
      typeof value.truncated !== "boolean"
    ) {
      return undefined;
    }
    fingerprints = {
      total: value.total,
      hashed: value.hashed,
      missingState: value.missingState,
      unreadable: value.unreadable,
      truncated: value.truncated,
    };
  }
  const delta = record.delta as Record<string, unknown> | undefined;
  if (!delta || typeof delta !== "object") return undefined;
  if (typeof delta.available !== "boolean") return undefined;
  if (!Array.isArray(delta.changedPaths)) return undefined;
  if (delta.changedPaths.some((path) => typeof path !== "string")) return undefined;
  if (typeof delta.truncated !== "boolean") return undefined;
  if (typeof delta.preExistingDirtyCount !== "number") return undefined;
  if (!Array.isArray(delta.committedPaths)) return undefined;
  const parseRetention = (input: unknown) => {
    if (!input || typeof input !== "object") return undefined;
    const entry = input as Record<string, unknown>;
    if (
      typeof entry.observed !== "number" ||
      typeof entry.retained !== "number" ||
      typeof entry.omitted !== "number" ||
      !Number.isInteger(entry.observed) ||
      !Number.isInteger(entry.retained) ||
      !Number.isInteger(entry.omitted) ||
      entry.observed < 0 ||
      entry.retained < 0 ||
      entry.retained > entry.observed ||
      entry.omitted !== entry.observed - entry.retained ||
      typeof entry.truncated !== "boolean" ||
      entry.truncated !== entry.omitted > 0
    ) {
      return undefined;
    }
    return {
      observed: entry.observed,
      retained: entry.retained,
      omitted: entry.omitted,
      truncated: entry.truncated,
    };
  };
  const coverage = restoreAttemptCoverage(
    delta.coverage,
    fingerprints,
    dirty.length,
    baseline.dirtyTruncated,
  );
  if (!coverage) return undefined;
  const commandRetention =
    record.commandRetention === undefined
      ? undefined
      : parseRetention(record.commandRetention);
  if (record.commandRetention !== undefined && !commandRetention) return undefined;
  const mutationRetention =
    record.mutationRetention === undefined
      ? undefined
      : parseRetention(record.mutationRetention);
  if (record.mutationRetention !== undefined && !mutationRetention) return undefined;
  const skippedRetention =
    record.skippedRetention === undefined
      ? undefined
      : parseRetention(record.skippedRetention);
  if (record.skippedRetention !== undefined && !skippedRetention) return undefined;
  const commands = record.commands;
  if (!Array.isArray(commands)) return undefined;
  for (const command of commands) {
    if (!isRecord(command)) return undefined;
    const entry = command;
    if (typeof entry.id !== "string" || typeof entry.tool !== "string") return undefined;
    if (typeof entry.command !== "string" || typeof entry.status !== "string") {
      return undefined;
    }
    if (typeof entry.observedAt !== "number") return undefined;
    if (typeof entry.redacted !== "boolean") return undefined;
    if (typeof entry.commandTruncated !== "boolean") return undefined;
    if (entry.exitCode !== undefined && typeof entry.exitCode !== "number") {
      return undefined;
    }
    if (entry.durationMs !== undefined && typeof entry.durationMs !== "number") {
      return undefined;
    }
    if (entry.detail !== undefined && typeof entry.detail !== "string") return undefined;
  }
  const mutations = record.mutations;
  if (!Array.isArray(mutations)) return undefined;
  for (const mutation of mutations) {
    if (!isRecord(mutation)) return undefined;
    const entry = mutation;
    if (typeof entry.path !== "string" || typeof entry.tool !== "string") return undefined;
    if (typeof entry.observedAt !== "number") return undefined;
  }
  const skipped = record.skipped;
  if (!Array.isArray(skipped)) return undefined;
  const restoredSkipped: SkippedCheck[] = [];
  for (const check of skipped) {
    if (!isRecord(check)) return undefined;
    const entry = check;
    if (typeof entry.check !== "string" || typeof entry.reason !== "string") {
      return undefined;
    }
    if (typeof entry.policy !== "boolean") return undefined;
    // Pre-upgrade snapshots carry only {check, reason, policy}. They are kept
    // for display with explicit legacy/unknown provenance: their historical
    // flag is never trusted policy proof and never discards the attempt.
    const source = isSkippedSource(entry.source) ? entry.source : "unknown";
    const legacy = !isSkippedSource(entry.source);
    const optional = (value: unknown): string | undefined =>
      typeof value === "string" && value.trim() ? value : undefined;
    const code =
      optional(entry.code) ??
      (legacy ? HOST_REFUSAL_CODES.legacyUnknown : undefined);
    restoredSkipped.push({
      check: entry.check,
      reason: entry.reason,
      policy: entry.policy,
      source,
      ...(code ? { code } : {}),
      ...(optional(entry.tool) ? { tool: optional(entry.tool) } : {}),
      ...(optional(entry.action) ? { action: optional(entry.action) } : {}),
      ...(optional(entry.criterionId)
        ? { criterionId: optional(entry.criterionId) }
        : {}),
      ...(optional(entry.contractKey)
        ? { contractKey: optional(entry.contractKey) }
        : {}),
      ...(optional(entry.remediation)
        ? { remediation: optional(entry.remediation) }
        : {}),
    });
  }
  const notes = record.notes;
  if (!Array.isArray(notes) || notes.some((note) => typeof note !== "string")) {
    return undefined;
  }
  return {
    capturedAt: record.capturedAt,
    baseline: {
      kind,
      root: baseline.root,
      capturedAt:
        typeof baseline.capturedAt === "number" ? baseline.capturedAt : record.capturedAt,
      ...(typeof baseline.head === "string" ? { head: baseline.head } : {}),
      dirty,
      dirtyTruncated: baseline.dirtyTruncated,
      ...(fingerprints ? { fingerprints } : {}),
      ...(typeof baseline.reason === "string" ? { reason: baseline.reason } : {}),
    },
    delta: {
      available: delta.available,
      ...(typeof delta.reason === "string" ? { reason: delta.reason } : {}),
      changedPaths: delta.changedPaths as string[],
      truncated: delta.truncated,
      preExistingDirtyCount: delta.preExistingDirtyCount,
      ...(typeof delta.baselineHead === "string"
        ? { baselineHead: delta.baselineHead }
        : {}),
      ...(typeof delta.head === "string" ? { head: delta.head } : {}),
      committedPaths: delta.committedPaths as string[],
      coverage,
    },
    commands: commands as OrchestratorAttemptEvidence["commands"],
    ...(commandRetention ? { commandRetention } : {}),
    mutations: mutations as OrchestratorAttemptEvidence["mutations"],
    ...(mutationRetention ? { mutationRetention } : {}),
    skipped: restoredSkipped,
    ...(skippedRetention ? { skippedRetention } : {}),
    notes: notes as string[],
  };
}

function restoreTodoSummary(
  value: unknown,
): OrchestratorAttemptTodoSummary | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const count = (input: unknown): number | undefined =>
    typeof input === "number" && Number.isSafeInteger(input) && input >= 0
      ? input
      : undefined;
  const total = count(record.total);
  const completed = count(record.completed);
  const cancelled = count(record.cancelled);
  const open = count(record.open);
  if (
    total === undefined ||
    completed === undefined ||
    cancelled === undefined ||
    open === undefined ||
    completed + cancelled + open !== total
  ) {
    return undefined;
  }
  const parseItems = (input: unknown) => {
    if (!Array.isArray(input)) return undefined;
    const out: Array<{ step: number; text: string }> = [];
    for (const entry of input) {
      if (!entry || typeof entry !== "object") return undefined;
      const item = entry as { step?: unknown; text?: unknown };
      if (typeof item.step !== "number" || !Number.isSafeInteger(item.step)) {
        return undefined;
      }
      if (typeof item.text !== "string") return undefined;
      out.push({ step: item.step, text: item.text });
    }
    return out;
  };
  const cancelledItems = parseItems(record.cancelledItems);
  const openItems = parseItems(record.openItems);
  if (!cancelledItems || !openItems) return undefined;
  return { total, completed, cancelled, open, cancelledItems, openItems };
}

function restoreAttempt(
  value: unknown,
  runId: string,
  rowRef: string,
): OrchestratorAttempt | undefined {
  if (!value || typeof value !== "object") return undefined;
  const attempt = value as Partial<OrchestratorAttempt>;
  const attemptId = typeof attempt.attemptId === "string" ? attempt.attemptId.trim() : "";
  if (!attemptId) return undefined;
  if (attempt.kind !== "fresh" && attempt.kind !== "continue") return undefined;
  if (typeof attempt.instruction !== "string") return undefined;
  if (typeof attempt.startedAt !== "number" || !Number.isFinite(attempt.startedAt)) {
    return undefined;
  }
  if (
    attempt.endedAt !== undefined &&
    (typeof attempt.endedAt !== "number" || !Number.isFinite(attempt.endedAt))
  ) {
    return undefined;
  }
  if (!isRestorableAttemptOutcome(attempt.outcome)) return undefined;
  if (attempt.sessionId !== undefined && typeof attempt.sessionId !== "string") {
    return undefined;
  }
  if (attempt.reason !== undefined && typeof attempt.reason !== "string") {
    return undefined;
  }
  const failureKind =
    typeof attempt.failureKind === "string" &&
    FAILURE_KINDS.has(attempt.failureKind)
      ? (attempt.failureKind as OrchestratorFailureKind)
      : undefined;
  const report =
    attempt.report === undefined
      ? undefined
      : restoreReportIdentity(attempt.report, runId, rowRef, attemptId);
  if (attempt.report !== undefined && !report) return undefined;
  const evidence =
    attempt.evidence === undefined
      ? undefined
      : restoreAttemptEvidence(attempt.evidence);
  if (attempt.evidence !== undefined && !evidence) return undefined;
  const todos =
    attempt.todos === undefined ? undefined : restoreTodoSummary(attempt.todos);
  if (attempt.todos !== undefined && !todos) return undefined;
  if (attempt.outcome === "reported" && !report) return undefined;
  if (attempt.outcome === "running" && report) return undefined;
  if (attempt.outcome === "unknown" && report) return undefined;
  return {
    attemptId,
    ...(typeof attempt.sessionId === "string" ? { sessionId: attempt.sessionId } : {}),
    kind: attempt.kind,
    instruction: attempt.instruction,
    startedAt: attempt.startedAt,
    ...(typeof attempt.endedAt === "number" ? { endedAt: attempt.endedAt } : {}),
    outcome: attempt.outcome,
    ...(report ? { report } : {}),
    ...(typeof attempt.reason === "string" ? { reason: attempt.reason } : {}),
    ...(failureKind ? { failureKind } : {}),
    ...(evidence ? { evidence } : {}),
    ...(todos ? { todos } : {}),
  };
}

function restoreAttempts(
  value: unknown,
  runId: string,
  rowRef: string,
): OrchestratorAttempt[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const attempts: OrchestratorAttempt[] = [];
  for (const entry of value) {
    const attempt = restoreAttempt(entry, runId, rowRef);
    if (!attempt || seen.has(attempt.attemptId)) return undefined;
    seen.add(attempt.attemptId);
    attempts.push(attempt);
  }
  return attempts;
}

function restoreAuthorization(
  value: unknown,
): OrchestratorAcceptanceAuthorization | undefined {
  if (!value || typeof value !== "object") return undefined;
  const authorization = value as Partial<OrchestratorAcceptanceAuthorization>;
  const decisionId =
    typeof authorization.decisionId === "string" ? authorization.decisionId.trim() : "";
  if (!decisionId) return undefined;
  if (
    typeof authorization.authorizedAt !== "number" ||
    !Number.isFinite(authorization.authorizedAt)
  ) {
    return undefined;
  }
  const reason =
    typeof authorization.reason === "string" ? authorization.reason.trim() : "";
  if (!reason) return undefined;
  const scope = authorization.scope;
  if (!scope || typeof scope !== "object") return undefined;
  if (typeof scope.runId !== "string" || !scope.runId.trim()) return undefined;
  if (typeof scope.rowRef !== "string" || !scope.rowRef.trim()) return undefined;
  if (scope.attemptId !== null && typeof scope.attemptId !== "string") {
    return undefined;
  }
  if (!isRowRevision(scope.revision)) return undefined;
  const reviewedItemIds = Array.isArray(authorization.reviewedItemIds)
    ? authorization.reviewedItemIds.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : undefined;
  return {
    decisionId,
    authorizedAt: authorization.authorizedAt,
    reason,
    scope: {
      runId: scope.runId,
      rowRef: scope.rowRef,
      attemptId: scope.attemptId,
      revision: scope.revision,
    },
    ...(reviewedItemIds && reviewedItemIds.length > 0
      ? { reviewedItemIds }
      : {}),
  };
}

function restoreAcceptanceDecision(
  value: unknown,
): OrchestratorAcceptanceDecision | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.kind !== "parent_review" && record.kind !== "human_exception") {
    return undefined;
  }
  if (typeof record.decidedAt !== "number" || !Number.isFinite(record.decidedAt)) {
    return undefined;
  }
  if (!isRowRevision(record.validatedRevision)) return undefined;
  if (record.attemptId !== null && typeof record.attemptId !== "string") {
    return undefined;
  }
  if (record.wholeRow !== undefined && typeof record.wholeRow !== "boolean") {
    return undefined;
  }
  const reviews = normalizeAcceptanceReviews(record.reviews);
  if (Array.isArray(record.reviews) && reviews.length !== record.reviews.length) {
    return undefined;
  }
  const machine = record.machine;
  if (!machine || typeof machine !== "object") return undefined;
  const snapshot = machine as Record<string, unknown>;
  const count = (input: unknown): number | undefined =>
    typeof input === "number" && Number.isSafeInteger(input) && input >= 0
      ? input
      : undefined;
  if (
    count(snapshot.required) === undefined ||
    count(snapshot.satisfied) === undefined ||
    count(snapshot.pending) === undefined ||
    typeof snapshot.coverageComplete !== "boolean"
  ) {
    return undefined;
  }
  return {
    kind: record.kind,
    decidedAt: record.decidedAt,
    validatedRevision: record.validatedRevision,
    attemptId: record.attemptId as string | null,
    ...(record.wholeRow === true ? { wholeRow: true } : {}),
    reviews,
    machine: {
      required: snapshot.required as number,
      satisfied: snapshot.satisfied as number,
      pending: snapshot.pending as number,
      coverageComplete: snapshot.coverageComplete as boolean,
      // Optional addition: older receipts omit it; never infer "observed".
      ...(typeof snapshot.coverageObserved === "boolean"
        ? { coverageObserved: snapshot.coverageObserved }
        : {}),
    },
  };
}

function restoreAcceptance(value: unknown): OrchestratorRowAcceptance | undefined {
  if (value === undefined) return emptyAcceptance();
  if (!value || typeof value !== "object") return undefined;
  const acceptance = value as Partial<OrchestratorRowAcceptance>;
  if (!isRestorableAcceptanceStatus(acceptance.status)) return undefined;
  if (!Array.isArray(acceptance.items)) return undefined;
  if (!Array.isArray(acceptance.evidence)) return undefined;
  const items: OrchestratorAcceptanceItem[] = [];
  const seen = new Set<string>();
  for (const entry of acceptance.items) {
    if (!entry || typeof entry !== "object") return undefined;
    const item = entry as Partial<OrchestratorAcceptanceItem>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!id || !text || seen.has(id) || !isRestorableAcceptanceItemState(item.state)) {
      return undefined;
    }
    let check: OrchestratorAcceptanceCheck | undefined;
    if (item.check !== undefined) {
      check = restoreAcceptanceCheck(item.check);
      if (!check) return undefined;
    }
    seen.add(id);
    const unavailableReason = acceptanceCheckUnavailableReason(check);
    items.push({
      id,
      text,
      state: item.state,
      ...(check ? { check } : {}),
      ...(unavailableReason ? { unavailableReason } : {}),
    });
  }
  const evidence: string[] = [];
  for (const entry of acceptance.evidence) {
    if (typeof entry !== "string") return undefined;
    evidence.push(entry);
  }
  if (acceptance.acceptedAt !== undefined && !Number.isFinite(acceptance.acceptedAt)) {
    return undefined;
  }
  if (
    acceptance.acceptedRevision !== undefined &&
    !isRowRevision(acceptance.acceptedRevision)
  ) {
    return undefined;
  }
  if (
    acceptance.acceptedAttemptId !== undefined &&
    typeof acceptance.acceptedAttemptId !== "string"
  ) {
    return undefined;
  }
  if (acceptance.overrideReason !== undefined && typeof acceptance.overrideReason !== "string") {
    return undefined;
  }
  if (acceptance.legacy !== undefined && typeof acceptance.legacy !== "boolean") {
    return undefined;
  }
  const authorization =
    acceptance.authorization === undefined
      ? undefined
      : restoreAuthorization(acceptance.authorization);
  if (acceptance.authorization !== undefined && !authorization) return undefined;
  const decision = restoreAcceptanceDecision(acceptance.decision);
  if (acceptance.decision !== undefined && !decision) return undefined;
  return {
    status: acceptance.status,
    items,
    evidence,
    ...(typeof acceptance.acceptedAt === "number" ? { acceptedAt: acceptance.acceptedAt } : {}),
    ...(isRowRevision(acceptance.acceptedRevision)
      ? { acceptedRevision: acceptance.acceptedRevision }
      : {}),
    ...(typeof acceptance.acceptedAttemptId === "string"
      ? { acceptedAttemptId: acceptance.acceptedAttemptId }
      : {}),
    ...(typeof acceptance.overrideReason === "string"
      ? { overrideReason: acceptance.overrideReason }
      : {}),
    ...(authorization ? { authorization } : {}),
    ...(decision ? { decision } : {}),
    ...(acceptance.legacy === true ? { legacy: true } : {}),
  };
}

function restoreContract(value: unknown): OrchestratorRowContract | undefined {
  if (value === undefined) return emptyContract();
  const parsed = parseOrchestratorChildContract(value);
  if (!parsed.ok) return undefined;
  return {
    hardConstraints: [...parsed.contract.hardConstraints],
    forbiddenTools: [...parsed.contract.forbiddenTools],
    shellQuarantine: parsed.contract.shellQuarantine,
    commitPolicy: parsed.contract.commitPolicy,
  };
}

function restoreRow(
  entry: unknown,
  workspaceIds: ReadonlySet<string>,
  options: { runId: string; legacy: boolean; schemaVersion: number },
): OrchestratorRunRow | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const row = entry as Partial<OrchestratorRunRow>;
  if (typeof row.text !== "string" || !row.text.trim()) return undefined;
  const ref = String(row.ref ?? "").trim();
  if (!ref) return undefined;
  const workspaceId =
    typeof row.workspaceId === "string" && workspaceIds.has(row.workspaceId)
      ? row.workspaceId
      : undefined;
  const base = {
    ref,
    text: row.text,
    ...(typeof row.instruction === "string" ? { instruction: row.instruction } : {}),
    ...(typeof row.lastReport === "string" ? { lastReport: row.lastReport } : {}),
    ...(typeof row.lastReportAt === "number" ? { lastReportAt: row.lastReportAt } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(typeof row.cwd === "string" ? { cwd: row.cwd } : {}),
  };
  if (options.legacy) {
    // A v1 row never recorded attempts. Preserve its status/report text, but
    // mark the count unknown and acceptance not evaluated: no invented ids,
    // no invented evidence and no silently trusted report.
    return {
      ...base,
      revision: 0,
      attempts: [],
      attemptsUnknown: true,
      acceptance: emptyAcceptance(true),
      contract: emptyContract(),
    };
  }
  if (!isRowRevision(row.revision)) return undefined;
  if (row.attemptsUnknown !== undefined && typeof row.attemptsUnknown !== "boolean") {
    return undefined;
  }
  const attempts = restoreAttempts(row.attempts, options.runId, ref);
  if (!attempts) return undefined;
  const acceptance = restoreAcceptance(row.acceptance);
  if (!acceptance) return undefined;
  const contract = restoreContract(row.contract);
  if (!contract) return undefined;
  const latest = attempts.length > 0 ? attempts[attempts.length - 1] : undefined;
  if (latest?.report && base.lastReport === undefined) return undefined;
  const dependsOn = Array.isArray((row as { dependsOn?: unknown }).dependsOn)
    ? ((row as { dependsOn?: unknown[] }).dependsOn ?? [])
        .map((ref) => String(ref ?? "").trim())
        .filter(
          (dep) =>
            /^\d+$/.test(dep) && Number(dep) > 0 && Number(dep) < Number(ref),
        )
    : [];
  const rawDependsOn = Array.isArray((row as { dependsOn?: unknown }).dependsOn)
    ? ((row as { dependsOn?: unknown[] }).dependsOn ?? []).map((ref) =>
        String(ref ?? "").trim(),
      )
    : [];
  const invalidEdge =
    rawDependsOn.length !== dependsOn.length ||
    new Set(rawDependsOn).size !== rawDependsOn.length;
  const hold = restoreHold((row as { hold?: unknown }).hold, ref);
  const lineage = restoreLineage((row as { lineage?: unknown }).lineage);
  const disposition = restoreDisposition(
    (row as { disposition?: unknown }).disposition,
  );
  // ── Required-Git obligations, handoff state and commit outcome ──────
  // These fields must survive every reload: dropping them would turn a
  // required merge row into an ordinary accept-able one. Anything that cannot
  // be reconciled is preserved as `repair_needed` with a visible reason.
  const rawRequiredGit = row.requiredGit;
  let requiredGit: OrchestratorRequiredGit | undefined;
  let repairReason: string | undefined;
  if (rawRequiredGit !== undefined) {
    const parsed = restoreRequiredGit(rawRequiredGit);
    if (parsed.ok) requiredGit = parsed.value;
    else repairReason = `The required Git artifact could not be restored: ${parsed.reason}.`;
  }
  let gitHandoff: OrchestratorGitHandoff | undefined;
  if (row.gitHandoff !== undefined) {
    const parsed = restoreGitHandoff(row.gitHandoff, options.schemaVersion);
    if (parsed.ok) {
      gitHandoff = parsed.value;
      if (parsed.value.repairReason) repairReason = parsed.value.repairReason;
    } else {
      repairReason = `The Git handoff state could not be restored: ${parsed.reason}.`;
    }
  }
  let commitOutcome: OrchestratorCommitOutcome | undefined;
  if (row.commitOutcome !== undefined) {
    const parsed = restoreCommitOutcome(row.commitOutcome);
    if (parsed.ok) commitOutcome = parsed.value;
    else repairReason = `The commit outcome could not be restored: ${parsed.reason}.`;
  }
  let commitRequest: DirectorCommitRequest | undefined;
  if (row.commitRequest !== undefined) {
    const parsed = parseDirectorCommitRequest(row.commitRequest);
    if (parsed.ok) commitRequest = parsed.value;
    else repairReason = `The commit request could not be restored: ${parsed.reason}.`;
  }
  if (invalidEdge) {
    repairReason =
      repairReason ??
      `Row ${ref} has a malformed or non-earlier declared prerequisite; the dependency graph was not applied. Fix dependsOn before running this row.`;
  }
  return {
    ...base,
    revision: row.revision,
    attempts,
    ...(row.attemptsUnknown === true ? { attemptsUnknown: true } : {}),
    acceptance,
    contract,
    ...(dependsOn.length > 0 ? { dependsOn: [...new Set(dependsOn)] } : {}),
    ...(disposition ? { disposition } : {}),
    ...(hold ? { hold } : {}),
    ...(lineage ? { lineage } : {}),
    ...(requiredGit ? { requiredGit } : {}),
    ...(gitHandoff ? { gitHandoff } : {}),
    ...(commitOutcome ? { commitOutcome } : {}),
    ...(commitRequest ? { commitRequest } : {}),
    ...(repairReason ? { repairReason } : {}),
  };
}

function restoreDisposition(
  value: unknown,
): OrchestratorRowDisposition | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (
    kind !== "policy_undone" &&
    kind !== "dependency_blocked" &&
    kind !== "unresolved"
  ) {
    return undefined;
  }
  if (typeof record.reason !== "string" || !record.reason.trim()) {
    return undefined;
  }
  if (typeof record.at !== "number" || !isRowRevision(record.decidedRevision)) {
    return undefined;
  }
  const basis =
    record.basis === "report" ||
    record.basis === "preflight" ||
    record.basis === "manual"
      ? record.basis
      : "report";
  const remainingChecks = Array.isArray(record.remainingChecks)
    ? record.remainingChecks.filter(
        (item): item is string => typeof item === "string",
      )
    : [];
  return {
    kind,
    reason: record.reason,
    basis,
    at: record.at,
    decidedRevision: record.decidedRevision,
    ...(typeof record.attemptId === "string"
      ? { attemptId: record.attemptId }
      : {}),
    ...(remainingChecks.length > 0
      ? { remainingChecks: remainingChecks.slice(0, 50) }
      : {}),
  };
}


const GIT_HANDOFF_PHASES: readonly OrchestratorGitHandoffPhase[] = [
  "prepare_intent",
  "prepared",
  "verified_pending_git",
  "pending_consent",
  "write_intent",
  "artifact_verified",
  "stopped",
  "repair_needed",
];

const FULL_COMMIT_ID = /^[0-9a-f]{40}$/;

function isCommitId(value: unknown): value is string {
  return typeof value === "string" && FULL_COMMIT_ID.test(value);
}

function isObjectId(value: unknown): value is string {
  // Trees may be SHA-256 in a compatible repository; accept both widths.
  return (
    typeof value === "string" &&
    (/^[0-9a-f]{40}$/.test(value) || /^[0-9a-f]{64}$/.test(value))
  );
}

function isIsoPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4096 &&
    !value.startsWith("/") &&
    !/^[A-Za-z]:[\\/]/.test(value) &&
    !value.split("/").includes("..")
  );
}

/** Validate the declared required Git artifact. */
export function restoreRequiredGit(
  value: unknown,
): { ok: true; value: OrchestratorRequiredGit } | { ok: false; reason: string } {
  if (!value || typeof value !== "object") {
    return { ok: false, reason: "requiredGit is not an object" };
  }
  const record = value as Record<string, unknown>;
  const { branch, firstParent, source } = record;
  if (typeof branch !== "string" || !branch.trim()) {
    return { ok: false, reason: "requiredGit.branch is missing" };
  }
  if (!isCommitId(firstParent)) {
    return { ok: false, reason: "requiredGit.firstParent is not a full commit id" };
  }
  if (!isCommitId(source)) {
    return { ok: false, reason: "requiredGit.source is not a full commit id" };
  }
  const extra = Object.keys(record).filter(
    (key) => key !== "branch" && key !== "firstParent" && key !== "source",
  );
  if (extra.length > 0) {
    return {
      ok: false,
      reason: `requiredGit has unknown field(s): ${extra.slice(0, 5).join(", ")}`,
    };
  }
  return { ok: true, value: { branch, firstParent, source } };
}

/** Validate the durable result of a parent accepted-row commit. */
export function restoreCommitOutcome(
  value: unknown,
): { ok: true; value: OrchestratorCommitOutcome } | { ok: false; reason: string } {
  if (!value || typeof value !== "object") {
    return { ok: false, reason: "commitOutcome is not an object" };
  }
  const record = value as Record<string, unknown>;
  const at = record.at;
  if (typeof at !== "number" || !Number.isFinite(at)) {
    return { ok: false, reason: "commitOutcome.at is not a timestamp" };
  }
  switch (record.state) {
    case "pending":
      return { ok: true, value: { state: "pending", at } };
    case "deferred":
      return { ok: true, value: { state: "deferred", at } };
    case "no_change":
      return { ok: true, value: { state: "no_change", at } };
    case "committed": {
      if (!isCommitId(record.head)) {
        return { ok: false, reason: "commitOutcome.head is not a full commit id" };
      }
      const paths = record.paths;
      if (!Array.isArray(paths) || !paths.every(isIsoPath)) {
        return { ok: false, reason: "commitOutcome.paths is not a path list" };
      }
      return {
        ok: true,
        value: { state: "committed", head: record.head, paths: [...paths], at },
      };
    }
    case "uncommitted":
    case "failed":
      return {
        ok: true,
        value: {
          state: record.state,
          reason: typeof record.reason === "string" ? record.reason : "unknown",
          at,
        },
      };
    default:
      return { ok: false, reason: "commitOutcome.state is unknown" };
  }
}

function restoreReviewedSnapshot(
  value: unknown,
): OrchestratorReviewedSnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.repoRoot !== "string" || !record.repoRoot.trim()) return undefined;
  if (typeof record.branch !== "string" || !record.branch.trim()) return undefined;
  if (!isCommitId(record.head) || !isCommitId(record.mergeHead)) return undefined;
  if (!isObjectId(record.tree)) return undefined;
  if (typeof record.at !== "number" || !Number.isFinite(record.at)) return undefined;
  if (!Array.isArray(record.paths) || record.paths.length === 0) return undefined;
  const paths: OrchestratorReviewedPath[] = [];
  const seen = new Set<string>();
  for (const entry of record.paths) {
    if (!entry || typeof entry !== "object") return undefined;
    const item = entry as Record<string, unknown>;
    if (!isIsoPath(item.path) || seen.has(item.path)) return undefined;
    if (typeof item.mode !== "string" || !/^[0-7]{6}$/.test(item.mode)) return undefined;
    if (!isObjectId(item.blob)) return undefined;
    seen.add(item.path);
    paths.push({ path: item.path, mode: item.mode, blob: item.blob });
  }
  return {
    repoRoot: record.repoRoot,
    branch: record.branch,
    head: record.head,
    mergeHead: record.mergeHead,
    tree: record.tree,
    paths,
    at: record.at,
  };
}

/**
 * Restore one durable handoff. A record that cannot be reconciled is never
 * dropped (that would turn a required row into an ordinary accept-able one) and
 * never upgraded into a proof: it is held in `repair_needed` with a reason.
 */
export function restoreGitHandoff(
  value: unknown,
  schemaVersion: number,
): { ok: true; value: OrchestratorGitHandoff } | { ok: false; reason: string } {
  if (!value || typeof value !== "object") {
    return { ok: false, reason: "gitHandoff is not an object" };
  }
  const record = value as Record<string, unknown>;
  const rawPhase = record.phase;
  if (typeof rawPhase !== "string") {
    return { ok: false, reason: "gitHandoff.phase is missing" };
  }
  const legacy = schemaVersion < ORCHESTRATOR_GIT_HANDOFF_MIN_SCHEMA_VERSION;
  const attemptId =
    typeof record.attemptId === "string" && record.attemptId.trim()
      ? record.attemptId
      : undefined;
  const revision = isRowRevision(record.revision) ? record.revision : undefined;
  const mergeHead = isCommitId(record.mergeHead) ? record.mergeHead : undefined;
  const candidate = Array.isArray(record.candidate)
    ? record.candidate.filter(isIsoPath)
    : undefined;
  const preparedAt =
    typeof record.preparedAt === "number" ? record.preparedAt : undefined;
  const verifiedAt =
    typeof record.verifiedAt === "number" ? record.verifiedAt : undefined;
  const base: OrchestratorGitHandoff = {
    phase: "repair_needed",
    ...(attemptId ? { attemptId } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(mergeHead ? { mergeHead } : {}),
    ...(candidate ? { candidate } : {}),
    ...(preparedAt !== undefined ? { preparedAt } : {}),
    ...(verifiedAt !== undefined ? { verifiedAt } : {}),
  };

  if (legacy && rawPhase === "proof") {
    return {
      ok: true,
      value: {
        ...base,
        phase: "repair_needed",
        ...(record.proof && typeof record.proof === "object"
          ? { proof: record.proof as OrchestratorGitHandoff["proof"] }
          : {}),
        repairReason:
          "Legacy proof has no authorized tree binding; it is preserved as historical evidence and needs operator review.",
      },
    };
  }
  if (legacy && rawPhase === "prepared") {
    return {
      ok: true,
      value: {
        ...base,
        phase: "repair_needed",
        repairReason:
          "Legacy prepared checkpoint has no verification fingerprint; re-run the read-only preflight and re-review before finalizing.",
      },
    };
  }
  if (!GIT_HANDOFF_PHASES.includes(rawPhase as OrchestratorGitHandoffPhase)) {
    return { ok: false, reason: `gitHandoff.phase ${rawPhase} is unknown` };
  }
  const phase = rawPhase as OrchestratorGitHandoffPhase;
  if (phase === "verified_pending_git" && legacy) {
    // The phase is meaningful, but a v7 `candidate`/`commitIntent` is not
    // current verification. Keep the phase and require a fresh review.
    return {
      ok: true,
      value: {
        ...base,
        phase,
        repairReason:
          "Legacy verified checkpoint needs a fresh candidate review and consent before any Git write.",
      },
    };
  }
  const reviewedSnapshot = restoreReviewedSnapshot(record.reviewedSnapshot);
  if (record.reviewedSnapshot !== undefined && !reviewedSnapshot) {
    return { ok: true, value: { ...base, phase: "repair_needed", repairReason: "reviewedSnapshot is malformed" } };
  }
  let consentScope: OrchestratorConsentScope | undefined;
  if (record.consentScope !== undefined) {
    const scope = record.consentScope as Record<string, unknown>;
    if (
      !scope ||
      typeof scope !== "object" ||
      typeof scope.decisionId !== "string" ||
      !scope.decisionId.trim() ||
      (scope.policy !== "allow" && scope.policy !== "ask") ||
      typeof scope.reviewedAt !== "number" ||
      typeof scope.at !== "number"
    ) {
      return { ok: true, value: { ...base, phase: "repair_needed", repairReason: "consentScope is malformed" } };
    }
    consentScope = {
      decisionId: scope.decisionId,
      policy: scope.policy,
      reviewedAt: scope.reviewedAt,
      at: scope.at,
    };
  }
  let writeIntent: OrchestratorGitHandoff["writeIntent"];
  if (record.writeIntent !== undefined) {
    const intent = record.writeIntent as Record<string, unknown>;
    if (
      !intent ||
      typeof intent !== "object" ||
      intent.operation !== "merge_commit" ||
      !isObjectId(intent.tree) ||
      !isCommitId(intent.firstParent) ||
      !isCommitId(intent.secondParent) ||
      typeof intent.branch !== "string" ||
      typeof intent.at !== "number"
    ) {
      return { ok: true, value: { ...base, phase: "repair_needed", repairReason: "writeIntent is malformed" } };
    }
    writeIntent = {
      operation: "merge_commit",
      tree: intent.tree,
      firstParent: intent.firstParent,
      secondParent: intent.secondParent,
      branch: intent.branch,
      at: intent.at,
    };
  }
  let artifactProof: OrchestratorGitHandoff["artifactProof"];
  if (record.artifactProof !== undefined) {
    const proof = record.artifactProof as Record<string, unknown>;
    if (
      !proof ||
      typeof proof !== "object" ||
      !isCommitId(proof.head) ||
      !isObjectId(proof.tree) ||
      !isCommitId(proof.firstParent) ||
      !isCommitId(proof.secondParent) ||
      typeof proof.branch !== "string" ||
      typeof proof.at !== "number"
    ) {
      return { ok: true, value: { ...base, phase: "repair_needed", repairReason: "artifactProof is malformed" } };
    }
    artifactProof = {
      head: proof.head,
      tree: proof.tree,
      firstParent: proof.firstParent,
      secondParent: proof.secondParent,
      branch: proof.branch,
      at: proof.at,
    };
  }
  let prepareFingerprint: OrchestratorGitHandoff["prepareFingerprint"];
  if (record.prepareFingerprint !== undefined) {
    const fingerprint = record.prepareFingerprint as Record<string, unknown>;
    if (
      !fingerprint ||
      typeof fingerprint !== "object" ||
      typeof fingerprint.branch !== "string" ||
      !isCommitId(fingerprint.head) ||
      !isCommitId(fingerprint.mergeHead) ||
      typeof fingerprint.at !== "number"
    ) {
      return { ok: true, value: { ...base, phase: "repair_needed", repairReason: "prepareFingerprint is malformed" } };
    }
    prepareFingerprint = {
      branch: fingerprint.branch,
      head: fingerprint.head,
      mergeHead: fingerprint.mergeHead,
      at: fingerprint.at,
    };
  }
  const reviews = Array.isArray(record.reviews)
    ? normalizeAcceptanceReviews(record.reviews)
    : undefined;
  const repairReason =
    typeof record.repairReason === "string" && record.repairReason.trim()
      ? record.repairReason.trim()
      : undefined;
  if (phase === "artifact_verified" && (!artifactProof || !writeIntent)) {
    return {
      ok: true,
      value: {
        ...base,
        phase: "repair_needed",
        ...(artifactProof ? { artifactProof } : {}),
        repairReason:
          "artifact_verified needs both a write intent and a proved artifact; the record is incomplete.",
      },
    };
  }
  if (phase === "pending_consent" && !reviewedSnapshot) {
    return {
      ok: true,
      value: { ...base, phase: "repair_needed", repairReason: "pending_consent has no reviewed snapshot" },
    };
  }
  if (phase === "write_intent" && (!writeIntent || !reviewedSnapshot)) {
    return {
      ok: true,
      value: {
        ...base,
        phase: "repair_needed",
        ...(writeIntent ? { writeIntent } : {}),
        ...(reviewedSnapshot ? { reviewedSnapshot } : {}),
        repairReason: "write_intent has no reviewed snapshot or write intent",
      },
    };
  }
  return {
    ok: true,
    value: {
      ...base,
      phase,
      ...(reviews && reviews.length > 0 ? { reviews } : {}),
      ...(prepareFingerprint ? { prepareFingerprint } : {}),
      ...(reviewedSnapshot ? { reviewedSnapshot } : {}),
      ...(consentScope ? { consentScope } : {}),
      ...(writeIntent ? { writeIntent } : {}),
      ...(artifactProof ? { artifactProof } : {}),
      ...(repairReason ? { repairReason } : {}),
    },
  };
}

/**
 * Preserve a Git-bearing row that could not be fully reconciled. Dropping it
 * would hide a required merge/handoff after a reload; the row is kept with a
 * visible repair reason so acceptance and handoff refuse it explicitly.
 */
function salvageGitRow(entry: unknown): OrchestratorRunRow | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const row = entry as Partial<OrchestratorRunRow>;
  if (typeof row.text !== "string" || !row.text.trim()) return undefined;
  const ref = String(row.ref ?? "").trim();
  if (!ref) return undefined;
  const carriesGit =
    row.requiredGit !== undefined ||
    row.gitHandoff !== undefined ||
    row.commitOutcome !== undefined;
  if (!carriesGit) return undefined;
  const parsedRequired =
    row.requiredGit === undefined ? undefined : restoreRequiredGit(row.requiredGit);
  const parsedHandoff =
    row.gitHandoff === undefined
      ? undefined
      : restoreGitHandoff(row.gitHandoff, ORCHESTRATOR_RUN_SCHEMA_VERSION);
  const reason =
    parsedRequired && !parsedRequired.ok
      ? `The required Git artifact could not be restored: ${parsedRequired.reason}.`
      : parsedHandoff && !parsedHandoff.ok
        ? `The Git handoff state could not be restored: ${parsedHandoff.reason}.`
        : "The persisted row could not be fully reconciled; review it before accepting or finalizing.";
  return {
    ref,
    text: row.text,
    revision: isRowRevision(row.revision) ? row.revision : 0,
    attempts: [],
    acceptance: emptyAcceptance(true),
    contract: emptyContract(),
    ...(parsedRequired && parsedRequired.ok ? { requiredGit: parsedRequired.value } : {}),
    ...(parsedHandoff && parsedHandoff.ok ? { gitHandoff: parsedHandoff.value } : {}),
    repairReason: reason,
  };
}

function restorePhase(value: unknown): {
  phase: OrchestratorRunPhase;
  unsupportedPhase?: string;
} {
  if (value === undefined || value === null) return { phase: "idle" };
  if (
    value === "idle" ||
    value === "running" ||
    value === "paused" ||
    value === "completed" ||
    value === "incomplete" ||
    value === "interrupted" ||
    value === "stopping" ||
    value === "cancelled"
  ) {
    return { phase: value };
  }
  // An unrecognized phase is never coerced to `idle`: keep it visible and
  // non-terminal so the gate cannot silently replace the run.
  return { phase: "interrupted", unsupportedPhase: String(value) };
}

function restoreStopEvidence(value: unknown): OrchestratorStopEvidence | undefined {
  return value === "no_child" || value === "drained" || value === "uncertain"
    ? value
    : undefined;
}

function restoreStopIntent(
  value: unknown,
  runId: string,
): OrchestratorRunStopIntent | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<OrchestratorRunStopIntent>;
  const intentId = typeof record.intentId === "string" ? record.intentId.trim() : "";
  const source =
    record.source === "operator_stop" ||
    record.source === "shutdown" ||
    record.source === "mode_exit" ||
    record.source === "session_rebind"
      ? record.source
      : undefined;
  if (!intentId || !source) return undefined;
  if (record.runId !== runId) return undefined;
  if (record.state !== "pending_drain" && record.state !== "reconciliation_required") {
    return undefined;
  }
  const lastRecheck =
    record.lastRecheck && typeof record.lastRecheck === "object"
      ? (() => {
          const at = (record.lastRecheck as { at?: unknown }).at;
          const result = restoreStopEvidence(
            (record.lastRecheck as { result?: unknown }).result,
          );
          if (typeof at !== "number" || result === undefined) return undefined;
          const detail = (record.lastRecheck as { detail?: unknown }).detail;
          return {
            at,
            result,
            ...(typeof detail === "string" && detail.trim()
              ? { detail: detail.slice(0, 500) }
              : {}),
          };
        })()
      : undefined;
  return {
    intentId,
    requestedAt:
      typeof record.requestedAt === "number" ? record.requestedAt : Date.now(),
    source,
    runId,
    ...(typeof record.sessionId === "string"
      ? { sessionId: record.sessionId }
      : {}),
    ...(typeof record.childSessionId === "string"
      ? { childSessionId: record.childSessionId }
      : {}),
    ...(typeof record.handleGeneration === "number"
      ? { handleGeneration: record.handleGeneration }
      : {}),
    state: record.state,
    ...(lastRecheck ? { lastRecheck } : {}),
    ...(typeof record.reason === "string" && record.reason.trim()
      ? { reason: record.reason.slice(0, 500) }
      : {}),
  };
}

function restoreStopReceipt(
  value: unknown,
  runId: string,
): OrchestratorRunStopReceipt | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<OrchestratorRunStopReceipt>;
  const intentId = typeof record.intentId === "string" ? record.intentId.trim() : "";
  if (!intentId || record.runId !== runId) return undefined;
  if (record.result !== "no_child" && record.result !== "drained") return undefined;
  if (typeof record.at !== "number") return undefined;
  return {
    intentId,
    runId,
    ...(typeof record.childSessionId === "string"
      ? { childSessionId: record.childSessionId }
      : {}),
    at: record.at,
    result: record.result,
  };
}

function restoreHold(
  value: unknown,
  ref: string,
): OrchestratorRunHold | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<OrchestratorRunHold>;
  if (typeof record.holdId !== "string" || !record.holdId.trim()) return undefined;
  const cause =
    record.cause === "custody" ||
    record.cause === "preflight" ||
    record.cause === "host" ||
    record.cause === "prerequisite"
      ? record.cause
      : undefined;
  if (!cause) return undefined;
  if (record.ref !== ref) return undefined;
  const outstanding = Array.isArray(record.outstanding)
    ? record.outstanding
        .filter((item): item is string => typeof item === "string" && item.trim() !== "")
        .slice(0, 20)
    : [];
  const recheck =
    record.recheck === "orchestrator_resume_row" ||
    record.recheck === "/orchestrator resume"
      ? record.recheck
      : "orchestrator_resume_row";
  return {
    holdId: record.holdId,
    cause,
    ref,
    attemptId:
      typeof record.attemptId === "string" && record.attemptId.trim()
        ? record.attemptId
        : null,
    rowRevision:
      typeof record.rowRevision === "number" ? record.rowRevision : 0,
    outstanding,
    recheck,
    heldAt: typeof record.heldAt === "number" ? record.heldAt : Date.now(),
    ...(typeof record.note === "string" && record.note.trim()
      ? { note: record.note.slice(0, 500) }
      : {}),
  };
}

function restoreLineage(value: unknown): OrchestratorRunLineage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<OrchestratorRunLineage>;
  const logicalId =
    typeof record.logicalId === "string" ? record.logicalId.trim() : "";
  if (!logicalId) return undefined;
  const source = record.source;
  const restoredSource =
    source &&
    typeof source === "object" &&
    typeof source.runId === "string" &&
    typeof source.ref === "string" &&
    (source.kind === "accepted" || source.kind === "undone") &&
    typeof source.revision === "number"
      ? {
          runId: source.runId,
          ref: source.ref,
          attemptId:
            typeof source.attemptId === "string" && source.attemptId.trim()
              ? source.attemptId
              : null,
          revision: source.revision,
          kind: source.kind,
        }
      : undefined;
  return {
    logicalId,
    ...(restoredSource ? { source: restoredSource } : {}),
    observedRounds:
      typeof record.observedRounds === "number" && record.observedRounds >= 0
        ? Math.floor(record.observedRounds)
        : 0,
    unknownHistory: record.unknownHistory === true,
    ...(typeof record.recoveredAt === "number"
      ? { recoveredAt: record.recoveredAt }
      : {}),
  };
}

function restoreRecoveredFrom(value: unknown): OrchestratorRunRecoveredFrom | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<OrchestratorRunRecoveredFrom>;
  if (
    typeof record.runId !== "string" ||
    typeof record.ref !== "string" ||
    typeof record.revision !== "number" ||
    typeof record.logicalId !== "string"
  ) {
    return undefined;
  }
  return {
    runId: record.runId,
    ref: record.ref,
    attemptId:
      typeof record.attemptId === "string" && record.attemptId.trim()
        ? record.attemptId
        : null,
    revision: record.revision,
    logicalId: record.logicalId,
  };
}

export function restoreOrchestratorRun(value: unknown): OrchestratorRun | undefined {
  const outcome = restoreOrchestratorRunOutcome(value);
  return outcome.kind === "restored" ? outcome.run : undefined;
}

export type OrchestratorRunRestoreOutcome =
  | { kind: "none" }
  | { kind: "restored"; run: OrchestratorRun }
  | { kind: "unreadable"; reason: string; version?: number };

/**
 * Distinguish "no run" from the case where this build cannot read a run. A
 * pre-fix build rejects a v9 record and would otherwise treat the session as
 * run-less; the session-restore paths must refuse to start over an unreadable
 * record.
 */
export function restoreOrchestratorRunOutcome(
  value: unknown,
): OrchestratorRunRestoreOutcome {
  if (value === undefined || value === null) return { kind: "none" };
  if (typeof value !== "object") {
    return { kind: "unreadable", reason: "the persisted run is not an object" };
  }
  const version = (value as { schemaVersion?: unknown }).schemaVersion;
  if (typeof version !== "number") {
    return { kind: "unreadable", reason: "the persisted run has no schema version" };
  }
  if (!RESTORABLE_RUN_SCHEMA_VERSIONS.includes(version)) {
    return {
      kind: "unreadable",
      reason: `the persisted run is schema v${version}; this build reads v1–v${ORCHESTRATOR_RUN_SCHEMA_VERSION}`,
      version,
    };
  }
  const run = restoreOrchestratorRunValue(value, version);
  return run
    ? { kind: "restored", run }
    : {
        kind: "unreadable",
        reason: "the persisted run could not be reconciled",
        version,
      };
}

function restoreUserPause(value: unknown): OrchestratorRunUserPause | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const pauseId =
    typeof record.pauseId === "string" ? record.pauseId.trim() : "";
  if (!pauseId) return undefined;
  const source = record.source;
  if (
    source !== "operator_pause" &&
    source !== "composer_escape" &&
    source !== "host_pause" &&
    source !== "overlay"
  ) {
    return undefined;
  }
  if (record.state !== "pausing" && record.state !== "paused") return undefined;
  const requestedAt =
    typeof record.requestedAt === "number" && Number.isFinite(record.requestedAt)
      ? record.requestedAt
      : undefined;
  if (requestedAt === undefined) return undefined;
  const settledAt =
    typeof record.settledAt === "number" && Number.isFinite(record.settledAt)
      ? record.settledAt
      : undefined;
  const reason =
    typeof record.reason === "string" && record.reason.trim()
      ? record.reason.trim().slice(0, 500)
      : undefined;
  return {
    pauseId,
    requestedAt,
    source,
    state: record.state,
    ...(settledAt === undefined ? {} : { settledAt }),
    ...(reason === undefined ? {} : { reason }),
  };
}

function restoreOrchestratorRunValue(
  value: unknown,
  version: number,
): OrchestratorRun | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<OrchestratorRun>;
  const legacy = version === ORCHESTRATOR_RUN_LEGACY_SCHEMA_VERSION;
  if (typeof record.runId !== "string" || !record.runId.trim()) return undefined;
  const runId = record.runId;
  if (!Array.isArray(record.rows)) return undefined;
  // Older records have no workspaces at all; they must still restore.
  const workspaces = restoreWorkspaces(record.workspaces);
  const workspaceIds = new Set(workspaces?.map((workspace) => workspace.id) ?? []);
  const rows: OrchestratorRunRow[] = [];
  for (const entry of record.rows) {
    const restored = restoreRow(entry, workspaceIds, {
      runId,
      legacy,
      schemaVersion: version,
    });
    if (restored) {
      rows.push(restored);
      continue;
    }
    // Never drop a row that carries Git state: a dropped required-merge row is
    // exactly how a handoff becomes silently invisible after a reload.
    const salvaged = salvageGitRow(entry);
    if (salvaged) {
      rows.push(salvaged);
      continue;
    }
    // A malformed/ambiguous persisted row must never silently disappear into
    // a partially decoded "successfully restored" roster. Return a safe
    // unreadable-run result so the restore path refuses to start over it.
    return undefined;
  }
  if (rows.length === 0 || rows.length !== record.rows.length) return undefined;
  let acceptanceManifest: AcceptanceManifest | undefined;
  if (record.acceptanceManifest !== undefined) {
    const parsedManifest = parseAcceptanceManifest(record.acceptanceManifest);
    if (!parsedManifest.ok) return undefined;
    acceptanceManifest = parsedManifest.value;
    const roster = validateAcceptanceManifestRoster(
      acceptanceManifest,
      rows.map((row) => row.text),
    );
    if (!roster.ok) return undefined;
    const coverage = validateAcceptanceManifestCoverage(acceptanceManifest, rows);
    if (!coverage.ok) return undefined;
  }
  const restoredPhase = restorePhase(record.phase);
  const phase = restoredPhase.phase;
  let stopIntent = restoreStopIntent(record.stopIntent, runId);
  let blockedReason =
    typeof record.blockedReason === "string" && record.blockedReason.trim()
      ? record.blockedReason
      : undefined;
  if (restoredPhase.unsupportedPhase !== undefined) {
    blockedReason = `Unrecognized persisted run phase "${restoredPhase.unsupportedPhase}"; reconcile it before starting anything new.`;
  }
  if (phase === "stopping") {
    // The live handles did not survive the reload. Keep the intent inspectable
    // and require an explicit proof-producing recheck for the same intent.
    stopIntent = {
      ...(stopIntent ?? {
        intentId: `stop-recovered-${runId}`,
        requestedAt:
          typeof record.updatedAt === "number" ? record.updatedAt : Date.now(),
        source: "session_rebind" as const,
        runId,
      }),
      state: "reconciliation_required",
    };
    blockedReason =
      blockedReason ??
      "a stop was in flight when this session reloaded; reconcile it before starting anything new";
  } else if (phase === "interrupted" && stopIntent) {
    stopIntent = { ...stopIntent, state: "reconciliation_required" };
  }
  const stopReceipt =
    phase === "cancelled" ? restoreStopReceipt(record.stopReceipt, runId) : undefined;
  const recoveredFrom = restoreRecoveredFrom(record.recoveredFrom);
  let obligationRoster: OrchestratorObligationRosterEntry[] | undefined;
  if (record.obligationRoster !== undefined) {
    if (!Array.isArray(record.obligationRoster) || record.obligationRoster.length > 200) return undefined;
    obligationRoster = [];
    for (const entry of record.obligationRoster) {
      if (!entry || typeof entry !== "object") return undefined;
      const value = entry as Partial<OrchestratorObligationRosterEntry>;
      if (
        typeof value.sourceRunId !== "string" ||
        typeof value.sourceRef !== "string" ||
        typeof value.text !== "string" ||
        (value.outcome !== "accepted" && value.outcome !== "undone" && value.outcome !== "verification_only") ||
        !Array.isArray(value.requiredItemIds) ||
        !value.requiredItemIds.every((id) => typeof id === "string")
      ) return undefined;
      obligationRoster.push({
        sourceRunId: value.sourceRunId,
        sourceRef: value.sourceRef,
        text: value.text,
        outcome: value.outcome,
        requiredItemIds: [...value.requiredItemIds],
      });
    }
  }
  const userPause =
    phase === "paused" ? restoreUserPause(record.userPause) : undefined;
  return migrateRunToV9({
    schemaVersion: ORCHESTRATOR_RUN_SCHEMA_VERSION,
    runId,
    ...(typeof record.planPath === "string" ? { planPath: record.planPath } : {}),
    ...(acceptanceManifest ? { acceptanceManifest } : {}),
    title: typeof record.title === "string" && record.title.trim() ? record.title : "Orchestrator work",
    rows,
    ...(workspaces ? { workspaces } : {}),
    ...(typeof record.currentRef === "string" ? { currentRef: record.currentRef } : {}),
    ...(typeof record.childSessionId === "string"
      ? { childSessionId: record.childSessionId }
      : {}),
    phase,
    ...(blockedReason ? { blockedReason } : {}),
    ...(stopIntent ? { stopIntent } : {}),
    ...(stopReceipt ? { stopReceipt } : {}),
    ...(restoredPhase.unsupportedPhase !== undefined
      ? { phaseUnsupported: restoredPhase.unsupportedPhase }
      : {}),
    ...(recoveredFrom ? { recoveredFrom } : {}),
    ...(obligationRoster ? { obligationRoster } : {}),
    ...(userPause ? { userPause } : {}),
    createdAt: typeof record.createdAt === "number" ? record.createdAt : Date.now(),
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : Date.now(),
  });
}
