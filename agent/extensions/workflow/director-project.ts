/**
 * Workflow Extension — Director project record.
 *
 * The approved goal is not the same thing as the strategy that delivers it.
 * This module owns the versioned project record that keeps them apart:
 *
 * - ONE immutable goal revision chain. A revision is append-only: an id is
 *   `goal-<revision>-<digest12>`, and replaying the same revision with the same
 *   content is idempotent while a different content at the same revision is
 *   refused. Approved bytes are never edited in place.
 * - The delegated authority reference (the exact approval that bound it).
 * - The roadmap source identity: the digest of the exact approved bytes, the
 *   ordered STABLE milestone ids (derived from the milestone text, so a
 *   reorder never renames a milestone) and their dependency references.
 *
 * Pure: no session, filesystem, child or clock. The caller supplies `at`.
 */

import { createHash } from "node:crypto";

export const DIRECTOR_PROJECT_VERSION = 1 as const;

/** Bounds: a project record is a brief, not a transcript. */
export const DIRECTOR_PROJECT_LIMITS = {
  maxGoalHistory: 64,
  maxStatement: 8_000,
  maxListItem: 2_000,
  maxListItems: 64,
  maxMilestones: 50,
  maxSource: 1_000,
} as const;

export type DirectorProjectActor = "human" | "director";

/** The material goal content a human or the Director authored. */
export interface DirectorGoalContent {
  /** The goal in the author's own words. */
  statement: string;
  constraints: string[];
  successCriteria: string[];
  exclusions: string[];
  priorities: string[];
  budget?: string;
  unresolvedDecisions: string[];
}

/** One immutable goal revision in the append-only chain. */
export interface DirectorGoalRevision extends DirectorGoalContent {
  /** Monotonic, 1-based. */
  revision: number;
  /** `goal-<revision>-<digest12>`: stable and idempotent. */
  id: string;
  /** sha256 over the canonical {revision, previous, content}. */
  digest: string;
  /** The goal digest this revision supersedes (absent for revision 1). */
  previous?: string;
  actor: DirectorProjectActor;
  /** What produced it, e.g. `handoff/<decisionId>` or `steering/<turnId>`. */
  source: string;
  at: number;
}

/** The exact approved roadmap identity a run is bound to. */
export interface DirectorRoadmapIdentity {
  path: string;
  /**
   * The host's exact identity for the approved bytes. Today that is the
   * 8-hex `planHash`; a 64-hex sha256 artifact is accepted when available.
   */
  digest: string;
  /** Ordered stable milestone ids (roster order). */
  milestoneIds: string[];
  /** Dependency references keyed by milestone id. */
  dependencies: Record<string, string[]>;
}

/** The one approval that delegated authority for this project. */
export interface DirectorApprovalProvenance {
  decisionId: string;
  /** The roadmap body hash the human approved. */
  planHash: string;
  /** Canonical roster identity, when the approval bound a roster. */
  rosterSha256?: string;
  approvedAt: number;
  approvedBy?: string;
  /**
   * The authority limits in force when the approval was granted (the
   * resolved Director configuration). A later steering edit is assessed
   * against these, never against an imagined default.
   */
  limits?: {
    gate?: string;
    maxMilestones?: number;
    engine?: string;
    reviewRequired?: boolean;
  };
}

export interface DirectorProjectRecord {
  version: typeof DIRECTOR_PROJECT_VERSION;
  projectId: string;
  /** The current goal revision (always the newest history entry). */
  goal: DirectorGoalRevision;
  /** Append-only history, oldest first, ending with `goal`. */
  goalHistory: DirectorGoalRevision[];
  roadmap: DirectorRoadmapIdentity;
  approval: DirectorApprovalProvenance;
}

export type DirectorProjectResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: DirectorProjectRefusal; reason: string };

export type DirectorProjectRefusal =
  | "invalid_goal"
  | "invalid_roadmap"
  | "revision_conflict"
  | "revision_gap"
  | "approval_mismatch"
  | "unreadable";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Stable JSON: object keys sorted, arrays keep their order. */
export function canonicalProjectJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalProjectJson(entry)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalProjectJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * A stable milestone id derived from the milestone text alone.
 *
 * Refs (`1`, `2`, …) are positions in the current roster; this id survives a
 * reorder, split or correction, so history can always name the same outcome.
 */
export function milestoneIdentity(text: string): string {
  const normalized = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\s+/g, " ")
    .trim();
  return `m-${sha256(normalized).slice(0, 16)}`;
}

function cleanList(value: readonly string[] | undefined, field: string): string[] {
  const entries = (value ?? [])
    .map((entry) =>
      String(entry ?? "")
        .replace(/\r\n/g, "\n")
        .trim(),
    )
    .filter((entry) => entry.length > 0);
  if (entries.length > DIRECTOR_PROJECT_LIMITS.maxListItems) {
    throw new Error(`${field} has more than ${DIRECTOR_PROJECT_LIMITS.maxListItems} entries`);
  }
  for (const entry of entries) {
    if (entry.length > DIRECTOR_PROJECT_LIMITS.maxListItem) {
      throw new Error(`${field} entry exceeds ${DIRECTOR_PROJECT_LIMITS.maxListItem} characters`);
    }
  }
  return [...new Set(entries)];
}

function normalizeGoalContent(
  content: DirectorGoalContent,
): DirectorGoalContent | string {
  const statement = String(content.statement ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!statement) return "the goal statement is empty";
  if (statement.length > DIRECTOR_PROJECT_LIMITS.maxStatement) {
    return `the goal statement exceeds ${DIRECTOR_PROJECT_LIMITS.maxStatement} characters`;
  }
  try {
    const budget = content.budget?.trim();
    return {
      statement,
      constraints: cleanList(content.constraints, "constraints"),
      successCriteria: cleanList(content.successCriteria, "success criteria"),
      exclusions: cleanList(content.exclusions, "exclusions"),
      priorities: cleanList(content.priorities, "priorities"),
      ...(budget ? { budget } : {}),
      unresolvedDecisions: cleanList(
        content.unresolvedDecisions,
        "unresolved decisions",
      ),
    };
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function goalDigest(input: {
  revision: number;
  previous?: string;
  content: DirectorGoalContent;
}): string {
  return sha256(
    canonicalProjectJson({
      previous: input.previous,
      revision: input.revision,
      content: input.content,
    }),
  );
}

/** Build one immutable goal revision (no chain validation). */
export function createGoalRevision(input: {
  revision: number;
  content: DirectorGoalContent;
  actor: DirectorProjectActor;
  source: string;
  previous?: string;
  at: number;
}): DirectorProjectResult<DirectorGoalRevision> {
  const normalized = normalizeGoalContent(input.content);
  if (typeof normalized === "string") {
    return { ok: false, code: "invalid_goal", reason: normalized };
  }
  if (
    !Number.isInteger(input.revision) ||
    input.revision < 1 ||
    input.revision > DIRECTOR_PROJECT_LIMITS.maxGoalHistory
  ) {
    return {
      ok: false,
      code: "invalid_goal",
      reason: `goal revision must be 1..${DIRECTOR_PROJECT_LIMITS.maxGoalHistory}`,
    };
  }
  if (input.revision === 1 && input.previous !== undefined) {
    return {
      ok: false,
      code: "invalid_goal",
      reason: "the first goal revision has no predecessor",
    };
  }
  if (input.revision > 1 && !input.previous) {
    return {
      ok: false,
      code: "invalid_goal",
      reason: "a later goal revision must link its predecessor",
    };
  }
  const source = String(input.source ?? "").trim();
  if (!source || source.length > DIRECTOR_PROJECT_LIMITS.maxSource) {
    return {
      ok: false,
      code: "invalid_goal",
      reason: `the goal source must be 1..${DIRECTOR_PROJECT_LIMITS.maxSource} characters`,
    };
  }
  const digest = goalDigest({
    revision: input.revision,
    ...(input.previous === undefined ? {} : { previous: input.previous }),
    content: normalized,
  });
  return {
    ok: true,
    value: {
      ...normalized,
      revision: input.revision,
      id: `goal-${input.revision}-${digest.slice(0, 12)}`,
      digest,
      ...(input.previous === undefined ? {} : { previous: input.previous }),
      actor: input.actor,
      source,
      at: input.at,
    },
  };
}

/** Validate a roadmap identity: unique ids, known dependencies, no cycles. */
export function validateRoadmapIdentity(
  roadmap: DirectorRoadmapIdentity,
): DirectorProjectResult<DirectorRoadmapIdentity> {
  const path = String(roadmap.path ?? "").trim();
  const digest = String(roadmap.digest ?? "").trim();
  if (!path) {
    return { ok: false, code: "invalid_roadmap", reason: "the roadmap path is empty" };
  }
  if (!/^[a-f0-9]{8,64}$/i.test(digest)) {
    return {
      ok: false,
      code: "invalid_roadmap",
      reason: "the roadmap digest must be a hexadecimal identity",
    };
  }
  const ids = roadmap.milestoneIds.map((entry) => String(entry ?? "").trim());
  if (ids.length === 0) {
    return {
      ok: false,
      code: "invalid_roadmap",
      reason: "the roadmap has no milestone ids",
    };
  }
  if (ids.length > DIRECTOR_PROJECT_LIMITS.maxMilestones) {
    return {
      ok: false,
      code: "invalid_roadmap",
      reason: `the roadmap has more than ${DIRECTOR_PROJECT_LIMITS.maxMilestones} milestones`,
    };
  }
  const unique = new Set(ids);
  if (unique.size !== ids.length) {
    return {
      ok: false,
      code: "invalid_roadmap",
      reason: "milestone ids must be unique",
    };
  }
  const dependencies: Record<string, string[]> = {};
  for (const [id, deps] of Object.entries(roadmap.dependencies ?? {})) {
    if (!unique.has(id)) {
      return {
        ok: false,
        code: "invalid_roadmap",
        reason: `dependency entry for unknown milestone ${id}`,
      };
    }
    const cleaned = cleanList(deps, `dependencies of ${id}`);
    for (const dep of cleaned) {
      if (!unique.has(dep)) {
        return {
          ok: false,
          code: "invalid_roadmap",
          reason: `milestone ${id} depends on unknown milestone ${dep}`,
        };
      }
      if (dep === id) {
        return {
          ok: false,
          code: "invalid_roadmap",
          reason: `milestone ${id} depends on itself`,
        };
      }
    }
    if (cleaned.length > 0) dependencies[id] = cleaned;
  }
  // Cycle detection over the declared dependency graph (DFS with colors).
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string, trail: string[]): string | undefined => {
    const seen = state.get(id);
    if (seen === "done") return undefined;
    if (seen === "visiting") return [...trail, id].join(" -> ");
    state.set(id, "visiting");
    for (const dep of dependencies[id] ?? []) {
      const cycle = visit(dep, [...trail, id]);
      if (cycle) return cycle;
    }
    state.set(id, "done");
    return undefined;
  };
  for (const id of ids) {
    const cycle = visit(id, []);
    if (cycle) {
      return {
        ok: false,
        code: "invalid_roadmap",
        reason: `dependency cycle: ${cycle}`,
      };
    }
  }
  return {
    ok: true,
    value: { path, digest, milestoneIds: ids, dependencies },
  };
}

/** Build the first project record for one approved roadmap. */
export function createDirectorProjectRecord(input: {
  projectId: string;
  goal: DirectorGoalRevision;
  roadmap: DirectorRoadmapIdentity;
  approval: DirectorApprovalProvenance;
}): DirectorProjectResult<DirectorProjectRecord> {
  const revision = input.goal;
  if (revision.revision !== 1) {
    return {
      ok: false,
      code: "invalid_goal",
      reason: "a new project starts at goal revision 1",
    };
  }
  const projectId = String(input.projectId ?? "").trim();
  if (!projectId) {
    return { ok: false, code: "invalid_goal", reason: "the project id is empty" };
  }
  const roadmap = validateRoadmapIdentity(input.roadmap);
  if (!roadmap.ok) return roadmap;
  const decisionId = String(input.approval.decisionId ?? "").trim();
  const planHash = String(input.approval.planHash ?? "").trim();
  if (!decisionId || !planHash) {
    return {
      ok: false,
      code: "approval_mismatch",
      reason: "the approval needs a decision id and the approved plan hash",
    };
  }
  if (planHash !== roadmap.value.digest) {
    return {
      ok: false,
      code: "approval_mismatch",
      reason: "the approval does not bind the roadmap digest it is attached to",
    };
  }
  return {
    ok: true,
    value: {
      version: DIRECTOR_PROJECT_VERSION,
      projectId,
      goal: revision,
      goalHistory: [revision],
      roadmap: roadmap.value,
      approval: {
        decisionId,
        planHash,
        ...(input.approval.rosterSha256 === undefined
          ? {}
          : { rosterSha256: input.approval.rosterSha256 }),
        approvedAt: input.approval.approvedAt,
        ...(input.approval.approvedBy === undefined
          ? {}
          : { approvedBy: input.approval.approvedBy }),
        ...(input.approval.limits === undefined
          ? {}
          : {
              limits: {
                ...(input.approval.limits.gate === undefined
                  ? {}
                  : { gate: input.approval.limits.gate }),
                ...(input.approval.limits.maxMilestones === undefined
                  ? {}
                  : { maxMilestones: input.approval.limits.maxMilestones }),
                ...(input.approval.limits.engine === undefined
                  ? {}
                  : { engine: input.approval.limits.engine }),
                ...(input.approval.limits.reviewRequired === undefined
                  ? {}
                  : { reviewRequired: input.approval.limits.reviewRequired }),
              },
            }),
      },
    },
  };
}

/**
 * Append one goal revision.
 *
 * Idempotent: the SAME next revision with the SAME digest is a no-op replay
 * (`applied: false`). A different content at an existing revision, or a
 * revision that skips a number, is refused: the chain is never rewritten.
 */
export function reviseDirectorGoal(
  record: DirectorProjectRecord,
  input: {
    content: DirectorGoalContent;
    actor: DirectorProjectActor;
    source: string;
    at: number;
    /** Target revision; defaults to the next one. A replay uses the same one. */
    revision?: number;
  },
): DirectorProjectResult<{ record: DirectorProjectRecord; applied: boolean }> {
  const next = input.revision ?? record.goal.revision + 1;
  if (next > record.goal.revision + 1) {
    return {
      ok: false,
      code: "revision_gap",
      reason: `goal revision ${next} skips the next revision ${record.goal.revision + 1}`,
    };
  }
  if (next <= record.goal.revision) {
    const existing = record.goalHistory.find((entry) => entry.revision === next);
    if (existing === undefined) {
      return {
        ok: false,
        code: "revision_gap",
        reason: `goal revision ${next} is not in the history`,
      };
    }
    const created = createGoalRevision({
      revision: next,
      content: input.content,
      actor: input.actor,
      source: input.source,
      ...(existing.previous === undefined ? {} : { previous: existing.previous }),
      at: input.at,
    });
    if (created.ok && created.value.digest === existing.digest) {
      return { ok: true, value: { record, applied: false } };
    }
    return {
      ok: false,
      code: "revision_conflict",
      reason: `goal revision ${next} already exists with different content`,
    };
  }
  if (record.goalHistory.length >= DIRECTOR_PROJECT_LIMITS.maxGoalHistory) {
    return {
      ok: false,
      code: "revision_conflict",
      reason: `the goal history is full (${DIRECTOR_PROJECT_LIMITS.maxGoalHistory})`,
    };
  }
  const created = createGoalRevision({
    revision: next,
    content: input.content,
    actor: input.actor,
    source: input.source,
    previous: record.goal.digest,
    at: input.at,
  });
  if (!created.ok) return created;
  if (created.value.previous !== record.goal.digest) {
    return {
      ok: false,
      code: "revision_gap",
      reason: "the new goal revision does not link the current goal",
    };
  }
  return {
    ok: true,
    value: {
      record: {
        ...record,
        goal: created.value,
        goalHistory: [...record.goalHistory, created.value],
      },
      applied: true,
    },
  };
}

/**
 * Does this project still match the exact draft an action is about to start?
 *
 * An approval of an older draft can never start a newer one: the roadmap
 * digest, the roster identity and the ordered milestone ids must all match.
 */
export function projectApprovalMatches(
  record: DirectorProjectRecord,
  observed: {
    planHash: string;
    rosterSha256?: string;
    milestoneIds?: readonly string[];
  },
): DirectorProjectResult<true> {
  if (observed.planHash !== record.approval.planHash) {
    return {
      ok: false,
      code: "approval_mismatch",
      reason: "the roadmap changed after it was approved",
    };
  }
  if (observed.planHash !== record.roadmap.digest) {
    return {
      ok: false,
      code: "approval_mismatch",
      reason: "the approved plan hash does not bind the project roadmap",
    };
  }
  if (
    record.approval.rosterSha256 !== undefined &&
    observed.rosterSha256 !== undefined &&
    record.approval.rosterSha256 !== observed.rosterSha256
  ) {
    return {
      ok: false,
      code: "approval_mismatch",
      reason: "the milestone roster changed after it was approved",
    };
  }
  if (observed.milestoneIds !== undefined) {
    const observedIds = observed.milestoneIds.map((id) => String(id));
    if (
      observedIds.length !== record.roadmap.milestoneIds.length ||
      observedIds.some((id, index) => id !== record.roadmap.milestoneIds[index])
    ) {
      return {
        ok: false,
        code: "approval_mismatch",
        reason: "the ordered milestone ids changed after they were approved",
      };
    }
  }
  return { ok: true, value: true };
}

function stringList(raw: unknown, field: string): string[] | string {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return `${field} must be an array`;
  const values: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") return `${field} must contain only strings`;
    values.push(entry);
  }
  if (values.length > DIRECTOR_PROJECT_LIMITS.maxListItems) {
    return `${field} has too many entries`;
  }
  return values;
}

function restoreGoalRevision(raw: unknown): DirectorGoalRevision | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return "goal revision is not an object";
  }
  const value = raw as Record<string, unknown>;
  const revision = value.revision;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) {
    return "goal revision number is invalid";
  }
  const statement = typeof value.statement === "string" ? value.statement : "";
  const fields: Array<[string, unknown]> = [
    ["constraints", value.constraints],
    ["successCriteria", value.successCriteria],
    ["exclusions", value.exclusions],
    ["priorities", value.priorities],
    ["unresolvedDecisions", value.unresolvedDecisions],
  ];
  const lists: Record<string, string[]> = {};
  for (const [field, list] of fields) {
    const parsed = stringList(list, field);
    if (typeof parsed === "string") return parsed;
    lists[field] = parsed;
  }
  const created = createGoalRevision({
    revision,
    content: {
      statement,
      constraints: lists.constraints ?? [],
      successCriteria: lists.successCriteria ?? [],
      exclusions: lists.exclusions ?? [],
      priorities: lists.priorities ?? [],
      ...(typeof value.budget === "string" ? { budget: value.budget } : {}),
      unresolvedDecisions: lists.unresolvedDecisions ?? [],
    },
    actor: value.actor === "human" ? "human" : "director",
    source: typeof value.source === "string" ? value.source : "",
    ...(typeof value.previous === "string" ? { previous: value.previous } : {}),
    at: typeof value.at === "number" && Number.isFinite(value.at) ? value.at : 0,
  });
  if (!created.ok) return created.reason;
  // The digest is derived, never trusted from the file: a rewritten digest is
  // unreadable authority, not a new revision.
  if (value.digest !== created.value.digest || value.id !== created.value.id) {
    return `goal revision ${revision} does not match its recorded identity`;
  }
  return created.value;
}

/**
 * Fail-closed restore of a persisted project record.
 *
 * `none` means an older run without the field: it is history with no new
 * rights. Anything present but unrecognized is `unreadable`; it is never
 * silently dropped or reinterpreted.
 */
export function restoreDirectorProject(
  raw: unknown,
):
  | { kind: "none" }
  | { kind: "unreadable"; reason: string }
  | { kind: "restored"; project: DirectorProjectRecord } {
  if (raw === undefined || raw === null) return { kind: "none" };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "unreadable", reason: "the project record is not an object" };
  }
  const value = raw as Record<string, unknown>;
  if (value.version !== DIRECTOR_PROJECT_VERSION) {
    return {
      kind: "unreadable",
      reason: `unsupported project record version ${String(value.version)}`,
    };
  }
  const projectId =
    typeof value.projectId === "string" ? value.projectId.trim() : "";
  if (!projectId) return { kind: "unreadable", reason: "invalid project id" };
  if (!Array.isArray(value.goalHistory) || value.goalHistory.length === 0) {
    return { kind: "unreadable", reason: "the goal history is missing" };
  }
  const history: DirectorGoalRevision[] = [];
  for (const entry of value.goalHistory) {
    const restored = restoreGoalRevision(entry);
    if (typeof restored === "string") {
      return { kind: "unreadable", reason: restored };
    }
    const expected = history.length + 1;
    if (restored.revision !== expected) {
      return {
        kind: "unreadable",
        reason: `goal history skips revision ${expected}`,
      };
    }
    const previous = history[history.length - 1];
    if (previous !== undefined && restored.previous !== previous.digest) {
      return {
        kind: "unreadable",
        reason: `goal revision ${restored.revision} does not link its predecessor`,
      };
    }
    history.push(restored);
  }
  const goal = history[history.length - 1] as DirectorGoalRevision;
  // The projected `goal` is authority too: it may never disagree with the
  // chain it claims to be the head of.
  if (value.goal !== undefined) {
    const restoredGoal = restoreGoalRevision(value.goal);
    if (typeof restoredGoal === "string") {
      return { kind: "unreadable", reason: restoredGoal };
    }
    if (restoredGoal.digest !== goal.digest) {
      return {
        kind: "unreadable",
        reason: "the current goal does not match the goal history head",
      };
    }
  }
  const roadmapRaw = value.roadmap;
  if (!roadmapRaw || typeof roadmapRaw !== "object" || Array.isArray(roadmapRaw)) {
    return { kind: "unreadable", reason: "the roadmap identity is missing" };
  }
  const roadmapValue = roadmapRaw as Record<string, unknown>;
  const ids = Array.isArray(roadmapValue.milestoneIds)
    ? roadmapValue.milestoneIds.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : [];
  const dependencies: Record<string, string[]> = {};
  if (roadmapValue.dependencies !== undefined) {
    if (
      !roadmapValue.dependencies ||
      typeof roadmapValue.dependencies !== "object" ||
      Array.isArray(roadmapValue.dependencies)
    ) {
      return { kind: "unreadable", reason: "invalid roadmap dependencies" };
    }
    for (const [key, deps] of Object.entries(
      roadmapValue.dependencies as Record<string, unknown>,
    )) {
      const parsed = stringList(deps, `dependencies of ${key}`);
      if (typeof parsed === "string") {
        return { kind: "unreadable", reason: parsed };
      }
      dependencies[key] = parsed;
    }
  }
  const roadmap = validateRoadmapIdentity({
    path: typeof roadmapValue.path === "string" ? roadmapValue.path : "",
    digest: typeof roadmapValue.digest === "string" ? roadmapValue.digest : "",
    milestoneIds: ids,
    dependencies,
  });
  if (!roadmap.ok) {
    return { kind: "unreadable", reason: roadmap.reason };
  }
  const approvalRaw = value.approval;
  if (!approvalRaw || typeof approvalRaw !== "object" || Array.isArray(approvalRaw)) {
    return { kind: "unreadable", reason: "the approval provenance is missing" };
  }
  const approvalValue = approvalRaw as Record<string, unknown>;
  const decisionId =
    typeof approvalValue.decisionId === "string"
      ? approvalValue.decisionId.trim()
      : "";
  const planHash =
    typeof approvalValue.planHash === "string" ? approvalValue.planHash : "";
  const approvedAt =
    typeof approvalValue.approvedAt === "number" &&
    Number.isFinite(approvalValue.approvedAt)
      ? approvalValue.approvedAt
      : undefined;
  if (!decisionId || !planHash || approvedAt === undefined) {
    return { kind: "unreadable", reason: "invalid approval provenance" };
  }
  const project: DirectorProjectRecord = {
    version: DIRECTOR_PROJECT_VERSION,
    projectId,
    goal,
    goalHistory: history,
    roadmap: roadmap.value,
    approval: {
      decisionId,
      planHash,
      ...(typeof approvalValue.rosterSha256 === "string"
        ? { rosterSha256: approvalValue.rosterSha256 }
        : {}),
      approvedAt,
      ...(typeof approvalValue.approvedBy === "string"
        ? { approvedBy: approvalValue.approvedBy }
        : {}),
      ...(() => {
        const limitsRaw = approvalValue.limits;
        if (!limitsRaw || typeof limitsRaw !== "object" || Array.isArray(limitsRaw)) {
          return {};
        }
        const limits = limitsRaw as Record<string, unknown>;
        const restored: NonNullable<DirectorApprovalProvenance["limits"]> = {};
        if (typeof limits.gate === "string") restored.gate = limits.gate;
        if (
          typeof limits.maxMilestones === "number" &&
          Number.isFinite(limits.maxMilestones)
        ) {
          restored.maxMilestones = limits.maxMilestones;
        }
        if (typeof limits.engine === "string") restored.engine = limits.engine;
        if (typeof limits.reviewRequired === "boolean") {
          restored.reviewRequired = limits.reviewRequired;
        }
        return Object.keys(restored).length === 0 ? {} : { limits: restored };
      })(),
    },
  };
  const matches = projectApprovalMatches(project, {
    planHash: project.approval.planHash,
    ...(project.approval.rosterSha256 === undefined
      ? {}
      : { rosterSha256: project.approval.rosterSha256 }),
    milestoneIds: project.roadmap.milestoneIds,
  });
  if (!matches.ok) return { kind: "unreadable", reason: matches.reason };
  return { kind: "restored", project };
}
