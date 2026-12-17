/**
 * Workflow Extension — Director roadmap revisions.
 *
 * The approved roadmap bytes are immutable. Everything after approval is an
 * APPEND-ONLY revision:
 *
 * - the original roster identity (`approved`) is kept separate from the
 *   current execution revision (`effectiveOrder` + active specs);
 * - each revision links the previous effective digest, the current goal
 *   digest, its actor, cause, evidence and affected ids;
 * - retired and replaced milestones stay in history forever;
 * - an accepted outcome is never rewritten: the caller passes the ids that
 *   are locked (accepted or in flight) and the operations refuse them.
 *
 * Revision ids are `roadmap-<revision>-<digest12>`: replaying the same
 * revision is idempotent, and a different body at the same revision is a
 * conflict that is never applied twice.
 *
 * Pure: no session, filesystem, child or clock (the caller supplies `at`).
 */

import { createHash } from "node:crypto";

import { canonicalProjectJson, milestoneIdentity } from "./director-project.ts";

export const DIRECTOR_ROADMAP_LOG_VERSION = 1 as const;

export const DIRECTOR_ROADMAP_LIMITS = {
  maxMilestones: 50,
  maxSpecs: 200,
  maxRevisions: 100,
  maxText: 4_000,
  maxNotes: 2_000,
  maxReason: 1_000,
  maxEvidence: 20,
} as const;

export interface DirectorMilestoneSpec {
  /** Stable id: survives reorder, split and replacement. */
  id: string;
  text: string;
  notes?: string;
  dependsOn: string[];
  origin: "approved" | "corrective";
  retired?: { at: number; reason: string; revisionId: string };
  /** Successor ids when this spec was split, combined or replaced. */
  replacedBy?: string[];
}

export type DirectorRoadmapOperation =
  | {
      op: "add";
      text: string;
      notes?: string;
      dependsOn?: string[];
      /** Optional explicit id; derived from the text when omitted. */
      id?: string;
    }
  | { op: "split"; id: string; into: Array<{ text: string; notes?: string }> }
  | { op: "combine"; ids: string[]; text: string; notes?: string }
  | { op: "reorder"; order: string[] }
  | { op: "replace"; id: string; text: string; notes?: string }
  | { op: "retire"; id: string; reason: string };

export interface DirectorRoadmapRevision {
  /** 1-based after approval; revision 0 is the approved roster itself. */
  revision: number;
  id: string;
  digest: string;
  /** Effective-state digest this revision applies on top of. */
  previousDigest: string;
  /** Goal revision digest current when the revision was made. */
  goalDigest: string;
  actor: "human" | "director";
  cause: string;
  evidence: string[];
  operations: DirectorRoadmapOperation[];
  /** Every id whose outcome may be impacted (touched plus dependents). */
  affectedIds: string[];
  effectiveOrder: string[];
  at: number;
}

export interface DirectorRoadmapLog {
  version: typeof DIRECTOR_ROADMAP_LOG_VERSION;
  /** The immutable approved identity: refs are the original order. */
  approved: { digest: string; ids: string[] };
  /** Every spec ever created, including retired ones (append-only). */
  specs: DirectorMilestoneSpec[];
  revisions: DirectorRoadmapRevision[];
  /** The current execution order of ACTIVE specs. */
  effectiveOrder: string[];
  /** Digest of the current effective state (order + active specs). */
  headDigest: string;
}

export type DirectorRoadmapRefusal =
  | "invalid_operation"
  | "unknown_milestone"
  | "retired_milestone"
  | "locked_milestone"
  | "dependent_outcomes"
  | "dependency_cycle"
  | "revision_conflict"
  | "revision_gap"
  | "obsolete_base"
  | "budget_exceeded"
  | "unreadable";

export type DirectorRoadmapResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: DirectorRoadmapRefusal; reason: string };

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function bounded(
  value: unknown,
  max: number,
  field: string,
): { ok: true; text: string } | { ok: false; reason: string } {
  const textValue = String(value ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!textValue) return { ok: false, reason: `${field} is empty` };
  if (textValue.length > max) {
    return { ok: false, reason: `${field} exceeds ${max} characters` };
  }
  return { ok: true, text: textValue };
}

function activeSpecs(log: DirectorRoadmapLog): DirectorMilestoneSpec[] {
  return log.specs.filter((spec) => spec.retired === undefined);
}

function specById(log: DirectorRoadmapLog, id: string): DirectorMilestoneSpec | undefined {
  return log.specs.find((spec) => spec.id === id);
}

/**
 * Digest of one effective state: the ACTIVE spec material plus the order.
 * Retired specs are history; a later revision is still chained by digest.
 */
export function roadmapStateDigest(
  order: readonly string[],
  specs: readonly DirectorMilestoneSpec[],
): string {
  const active = specs
    .filter((spec) => spec.retired === undefined)
    .map((spec) => [spec.id, spec.text, spec.notes ?? "", spec.dependsOn] as const);
  return sha256(canonicalProjectJson({ order, specs: active }));
}

/** Build the approved baseline (revision 0) from the bound roster. */
export function createRoadmapLog(input: {
  approvedDigest: string;
  milestones: readonly { id?: string; text: string; notes?: string }[];
  dependencies?: Record<string, string[]>;
}): DirectorRoadmapResult<DirectorRoadmapLog> {
  if (input.milestones.length === 0) {
    return { ok: false, code: "invalid_operation", reason: "the roster is empty" };
  }
  if (input.milestones.length > DIRECTOR_ROADMAP_LIMITS.maxMilestones) {
    return {
      ok: false,
      code: "budget_exceeded",
      reason: `more than ${DIRECTOR_ROADMAP_LIMITS.maxMilestones} milestones`,
    };
  }
  const specs: DirectorMilestoneSpec[] = [];
  for (const [index, milestone] of input.milestones.entries()) {
    const textValue = bounded(
      milestone.text,
      DIRECTOR_ROADMAP_LIMITS.maxText,
      `milestone ${index + 1}`,
    );
    if (!textValue.ok) {
      return { ok: false, code: "invalid_operation", reason: textValue.reason };
    }
    const id = milestone.id ?? milestoneIdentity(milestone.text);
    if (specs.some((spec) => spec.id === id)) {
      return {
        ok: false,
        code: "invalid_operation",
        reason: `duplicate milestone id ${id}`,
      };
    }
    specs.push({
      id,
      text: textValue.text,
      ...(milestone.notes === undefined ? {} : { notes: milestone.notes }),
      dependsOn: [],
      origin: "approved",
    });
  }
  for (const [id, deps] of Object.entries(input.dependencies ?? {})) {
    const spec = specs.find((candidate) => candidate.id === id);
    if (!spec) {
      return {
        ok: false,
        code: "unknown_milestone",
        reason: `dependencies for unknown milestone ${id}`,
      };
    }
    for (const dep of deps) {
      if (!specs.some((candidate) => candidate.id === dep)) {
        return {
          ok: false,
          code: "unknown_milestone",
          reason: `${id} depends on unknown milestone ${dep}`,
        };
      }
    }
    spec.dependsOn = [...new Set(deps)];
  }
  const order = specs.map((spec) => spec.id);
  const cycle = findCycle(specs);
  if (cycle) {
    return { ok: false, code: "dependency_cycle", reason: `dependency cycle: ${cycle}` };
  }
  return {
    ok: true,
    value: {
      version: DIRECTOR_ROADMAP_LOG_VERSION,
      approved: { digest: input.approvedDigest, ids: order },
      specs,
      revisions: [],
      effectiveOrder: order,
      headDigest: roadmapStateDigest(order, specs),
    },
  };
}

function findCycle(specs: readonly DirectorMilestoneSpec[]): string | undefined {
  const active = new Map(
    specs
      .filter((spec) => spec.retired === undefined)
      .map((spec) => [spec.id, spec.dependsOn] as const),
  );
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string, trail: string[]): string | undefined => {
    const seen = state.get(id);
    if (seen === "done") return undefined;
    if (seen === "visiting") return [...trail, id].join(" -> ");
    state.set(id, "visiting");
    for (const dep of active.get(id) ?? []) {
      if (!active.has(dep)) continue;
      const cycle = visit(dep, [...trail, id]);
      if (cycle) return cycle;
    }
    state.set(id, "done");
    return undefined;
  };
  for (const id of active.keys()) {
    const cycle = visit(id, []);
    if (cycle) return cycle;
  }
  return undefined;
}

/** Direct active dependents of one id. */
function dependentsOf(specs: readonly DirectorMilestoneSpec[], id: string): string[] {
  return specs
    .filter(
      (spec) => spec.retired === undefined && spec.dependsOn.includes(id),
    )
    .map((spec) => spec.id);
}

function revisionDigest(input: {
  revision: number;
  previousDigest: string;
  goalDigest: string;
  operations: DirectorRoadmapOperation[];
  effectiveOrder: string[];
}): string {
  return sha256(
    canonicalProjectJson({
      revision: input.revision,
      previousDigest: input.previousDigest,
      goalDigest: input.goalDigest,
      operations: input.operations,
      effectiveOrder: input.effectiveOrder,
    }),
  );
}

/**
 * Apply one revision.
 *
 * `lockedIds` are outcomes that may not be rewritten (accepted rows, live
 * attempts). `baseRevision` is the revision the caller observed: an obsolete
 * base is refused, and a replay of an already applied revision is a no-op.
 */
export function applyRoadmapRevision(
  log: DirectorRoadmapLog,
  input: {
    operations: readonly DirectorRoadmapOperation[];
    actor: "human" | "director";
    cause: string;
    goalDigest: string;
    evidence?: readonly string[];
    lockedIds?: readonly string[];
    baseRevision?: number;
    revision?: number;
    at: number;
  },
): DirectorRoadmapResult<{
  log: DirectorRoadmapLog;
  revision: DirectorRoadmapRevision;
  applied: boolean;
}> {
  const next = input.revision ?? log.revisions.length + 1;
  // Replay first: the same revision id with the same semantic body is a
  // no-op even though the effective state has moved on since it was applied.
  const existing = log.revisions.find((revision) => revision.revision === next);
  if (existing !== undefined) {
    const sameBody =
      existing.goalDigest === input.goalDigest &&
      canonicalProjectJson(existing.operations) ===
        canonicalProjectJson(input.operations);
    if (sameBody) {
      return { ok: true, value: { log, revision: existing, applied: false } };
    }
    return {
      ok: false,
      code: "revision_conflict",
      reason: `revision ${next} already exists with a different body`,
    };
  }
  if (input.baseRevision !== undefined && input.baseRevision !== log.revisions.length) {
    return {
      ok: false,
      code: "obsolete_base",
      reason: `the change targets revision ${input.baseRevision} but ${log.revisions.length} is current`,
    };
  }
  if (next > log.revisions.length + 1) {
    return {
      ok: false,
      code: "revision_gap",
      reason: `revision ${next} skips ${log.revisions.length + 1}`,
    };
  }
  const cause = bounded(input.cause, DIRECTOR_ROADMAP_LIMITS.maxReason, "cause");
  if (!cause.ok) {
    return { ok: false, code: "invalid_operation", reason: cause.reason };
  }
  const goalDigest = bounded(input.goalDigest, 128, "goal digest");
  if (!goalDigest.ok) {
    return { ok: false, code: "invalid_operation", reason: goalDigest.reason };
  }
  const evidence = (input.evidence ?? []).map((entry) => String(entry).trim()).filter(Boolean);
  if (evidence.length > DIRECTOR_ROADMAP_LIMITS.maxEvidence) {
    return {
      ok: false,
      code: "invalid_operation",
      reason: `more than ${DIRECTOR_ROADMAP_LIMITS.maxEvidence} evidence entries`,
    };
  }
  if (input.operations.length === 0) {
    return { ok: false, code: "invalid_operation", reason: "the revision has no operations" };
  }
  const locked = new Set(input.lockedIds ?? []);

  // Work on copies; a refused operation leaves the input untouched.
  const specs: DirectorMilestoneSpec[] = log.specs.map((spec) => ({
    ...spec,
    dependsOn: [...spec.dependsOn],
    ...(spec.replacedBy === undefined ? {} : { replacedBy: [...spec.replacedBy] }),
  }));
  let order = [...log.effectiveOrder];
  const revisionId = `roadmap-${next}`; // finalized after the digest
  const affected = new Set<string>();
  const byId = (id: string) => specs.find((spec) => spec.id === id);
  const active = (id: string): DirectorMilestoneSpec | undefined => {
    const spec = byId(id);
    return spec !== undefined && spec.retired === undefined ? spec : undefined;
  };
  const retire = (spec: DirectorMilestoneSpec, reason: string, successors: string[]) => {
    spec.retired = { at: input.at, reason, revisionId };
    if (successors.length > 0) spec.replacedBy = successors;
    order = order.filter((id) => id !== spec.id);
    affected.add(spec.id);
  };
  const mint = (text: string, notes: string | undefined, origin: "corrective"): string => {
    let id = milestoneIdentity(text);
    for (let suffix = 2; byId(id) !== undefined; suffix += 1) {
      id = `${milestoneIdentity(text)}-${suffix}`;
    }
    specs.push({
      id,
      text,
      ...(notes === undefined ? {} : { notes }),
      dependsOn: [],
      origin,
    });
    return id;
  };
  const rewire = (from: string, to: string[]) => {
    for (const spec of specs) {
      if (spec.retired !== undefined || !spec.dependsOn.includes(from)) continue;
      spec.dependsOn = [
        ...new Set(spec.dependsOn.flatMap((dep) => (dep === from ? to : [dep]))),
      ];
      affected.add(spec.id);
    }
  };
  const requireUnlocked = (id: string, verb: string):
    | { ok: true; spec: DirectorMilestoneSpec }
    | { ok: false; code: DirectorRoadmapRefusal; reason: string } => {
    const spec = byId(id);
    if (!spec) {
      return { ok: false, code: "unknown_milestone", reason: `${verb}: unknown milestone ${id}` };
    }
    if (spec.retired !== undefined) {
      return { ok: false, code: "retired_milestone", reason: `${verb}: milestone ${id} is retired` };
    }
    if (locked.has(id)) {
      return {
        ok: false,
        code: "locked_milestone",
        reason: `${verb}: milestone ${id} has an accepted or live outcome and is never rewritten`,
      };
    }
    return { ok: true, spec };
  };

  for (const [index, operation] of input.operations.entries()) {
    const where = `operation ${index + 1} (${operation.op})`;
    if (operation.op === "add") {
      const text = bounded(operation.text, DIRECTOR_ROADMAP_LIMITS.maxText, "milestone text");
      if (!text.ok) {
        return { ok: false, code: "invalid_operation", reason: `${where}: ${text.reason}` };
      }
      const deps = [...new Set(operation.dependsOn ?? [])];
      for (const dep of deps) {
        if (!active(dep)) {
          return {
            ok: false,
            code: "unknown_milestone",
            reason: `${where}: dependency ${dep} is unknown or retired`,
          };
        }
      }
      if (operation.id !== undefined) {
        if (byId(operation.id)) {
          return {
            ok: false,
            code: "invalid_operation",
            reason: `${where}: id ${operation.id} already exists`,
          };
        }
        specs.push({
          id: operation.id,
          text: text.text,
          ...(operation.notes === undefined ? {} : { notes: operation.notes }),
          dependsOn: deps,
          origin: "corrective",
        });
        order.push(operation.id);
        affected.add(operation.id);
      } else {
        const id = mint(text.text, operation.notes, "corrective");
        const spec = byId(id);
        if (spec) spec.dependsOn = deps;
        order.push(id);
        affected.add(id);
      }
      continue;
    }
    if (operation.op === "split") {
      const target = requireUnlocked(operation.id, where);
      if (!target.ok) return target;
      if (operation.into.length < 2) {
        return {
          ok: false,
          code: "invalid_operation",
          reason: `${where}: a split needs at least two parts`,
        };
      }
      const successors: string[] = [];
      for (const part of operation.into) {
        const text = bounded(part.text, DIRECTOR_ROADMAP_LIMITS.maxText, "milestone text");
        if (!text.ok) {
          return { ok: false, code: "invalid_operation", reason: `${where}: ${text.reason}` };
        }
        const id = mint(text.text, part.notes, "corrective");
        successors.push(id);
      }
      for (const id of successors) {
        const spec = byId(id);
        if (spec) spec.dependsOn = [...target.spec.dependsOn];
      }
      // Chain the parts in order so the original outcome is delivered whole.
      for (let index = 1; index < successors.length; index += 1) {
        const spec = byId(successors[index] as string);
        if (spec) spec.dependsOn = [successors[index - 1] as string];
      }
      rewire(target.spec.id, successors);
      retire(target.spec, `split into ${successors.join(", ")}`, successors);
      order.push(...successors);
      for (const id of successors) affected.add(id);
      continue;
    }
    if (operation.op === "combine") {
      const ids = [...new Set(operation.ids)];
      if (ids.length < 2) {
        return {
          ok: false,
          code: "invalid_operation",
          reason: `${where}: combine needs at least two milestones`,
        };
      }
      const targets: DirectorMilestoneSpec[] = [];
      for (const id of ids) {
        const target = requireUnlocked(id, where);
        if (!target.ok) return target;
        targets.push(target.spec);
      }
      const text = bounded(operation.text, DIRECTOR_ROADMAP_LIMITS.maxText, "milestone text");
      if (!text.ok) {
        return { ok: false, code: "invalid_operation", reason: `${where}: ${text.reason}` };
      }
      const id = mint(text.text, operation.notes, "corrective");
      const spec = byId(id);
      if (spec) {
        spec.dependsOn = [
          ...new Set(
            targets.flatMap((target) =>
              target.dependsOn.filter((dep) => !ids.includes(dep)),
            ),
          ),
        ];
      }
      for (const target of targets) {
        rewire(target.id, [id]);
        retire(target, `combined into ${id}`, [id]);
      }
      order.push(id);
      affected.add(id);
      continue;
    }
    if (operation.op === "reorder") {
      const activeIds = specs
        .filter((spec) => spec.retired === undefined)
        .map((spec) => spec.id);
      const wanted = [...new Set(operation.order)];
      if (
        wanted.length !== activeIds.length ||
        wanted.some((id) => !activeIds.includes(id)) ||
        activeIds.some((id) => !wanted.includes(id))
      ) {
        return {
          ok: false,
          code: "invalid_operation",
          reason: `${where}: the order must name every active milestone exactly once`,
        };
      }
      // A dependency may never move after its dependent in the display order.
      const position = new Map(wanted.map((id, index) => [id, index]));
      for (const spec of specs) {
        if (spec.retired !== undefined) continue;
        for (const dep of spec.dependsOn) {
          const depAt = position.get(dep);
          const at = position.get(spec.id);
          if (depAt !== undefined && at !== undefined && depAt > at) {
            return {
              ok: false,
              code: "invalid_operation",
              reason: `${where}: ${dep} must precede its dependent ${spec.id}`,
            };
          }
        }
      }
      order = wanted;
      continue;
    }
    if (operation.op === "replace") {
      const target = requireUnlocked(operation.id, where);
      if (!target.ok) return target;
      const text = bounded(operation.text, DIRECTOR_ROADMAP_LIMITS.maxText, "milestone text");
      if (!text.ok) {
        return { ok: false, code: "invalid_operation", reason: `${where}: ${text.reason}` };
      }
      // The stable id is the outcome slot; only its brief changes, and the
      // changed spec is marked for revalidation.
      target.spec.text = text.text;
      if (operation.notes !== undefined) target.spec.notes = operation.notes;
      affected.add(target.spec.id);
      for (const dependent of dependentsOf(specs, target.spec.id)) affected.add(dependent);
      continue;
    }
    // retire
    const target = requireUnlocked(operation.id, where);
    if (!target.ok) return target;
    const reason = bounded(operation.reason, DIRECTOR_ROADMAP_LIMITS.maxReason, "reason");
    if (!reason.ok) {
      return { ok: false, code: "invalid_operation", reason: `${where}: ${reason.reason}` };
    }
    const dependents = dependentsOf(specs, target.spec.id).filter(
      (id) => !locked.has(id),
    );
    if (dependents.length > 0) {
      return {
        ok: false,
        code: "dependent_outcomes",
        reason: `${where}: ${target.spec.id} still has active dependents: ${dependents.join(", ")}`,
      };
    }
    retire(target.spec, reason.text, []);
    continue;
  }

  const activeCount = specs.filter((spec) => spec.retired === undefined).length;
  if (activeCount > DIRECTOR_ROADMAP_LIMITS.maxMilestones) {
    return {
      ok: false,
      code: "budget_exceeded",
      reason: `more than ${DIRECTOR_ROADMAP_LIMITS.maxMilestones} active milestones`,
    };
  }
  if (specs.length > DIRECTOR_ROADMAP_LIMITS.maxSpecs) {
    return {
      ok: false,
      code: "budget_exceeded",
      reason: `more than ${DIRECTOR_ROADMAP_LIMITS.maxSpecs} specs in history`,
    };
  }
  if (log.revisions.length >= DIRECTOR_ROADMAP_LIMITS.maxRevisions) {
    return {
      ok: false,
      code: "budget_exceeded",
      reason: `more than ${DIRECTOR_ROADMAP_LIMITS.maxRevisions} revisions`,
    };
  }
  const cycle = findCycle(specs);
  if (cycle) {
    return { ok: false, code: "dependency_cycle", reason: `dependency cycle: ${cycle}` };
  }
  const digest = revisionDigest({
    revision: next,
    previousDigest: log.headDigest,
    goalDigest: goalDigest.text,
    operations: [...input.operations],
    effectiveOrder: order,
  });
  const id = `roadmap-${next}-${digest.slice(0, 12)}`;
  for (const spec of specs) {
    if (spec.retired?.revisionId === "roadmap-" + next) spec.retired.revisionId = id;
  }

  const revision: DirectorRoadmapRevision = {
    revision: next,
    id,
    digest,
    previousDigest: log.headDigest,
    goalDigest: goalDigest.text,
    actor: input.actor,
    cause: cause.text,
    evidence,
    operations: input.operations.map((operation) => ({ ...operation })),
    affectedIds: [...affected],
    effectiveOrder: order,
    at: input.at,
  };
  return {
    ok: true,
    value: {
      log: {
        ...log,
        specs,
        revisions: [...log.revisions, revision],
        effectiveOrder: order,
        headDigest: roadmapStateDigest(order, specs),
      },
      revision,
      applied: true,
    },
  };
}

/** Active specs in effective order (the execution projection). */
export function activeRoadmapSpecs(
  log: DirectorRoadmapLog,
): DirectorMilestoneSpec[] {
  const byId = new Map(log.specs.map((spec) => [spec.id, spec] as const));
  return log.effectiveOrder
    .map((id) => byId.get(id))
    .filter((spec): spec is DirectorMilestoneSpec => spec !== undefined);
}

/** Ids whose outcome a revision may have invalidated. */
export function impactedByRevision(
  revision: DirectorRoadmapRevision,
): string[] {
  return [...new Set(revision.affectedIds)];
}

/** The row fields the projection reads and keeps (structural, no import). */
export interface ProjectableRoadmapRow {
  ref: string;
  text: string;
  milestoneId?: string;
  status: string;
  needsRevalidation?: { revisionId: string; at: number };
}

/**
 * Project the NEXT log onto the run's rows.
 *
 * - Existing rows keep their refs and their evidence. An accepted or skipped
 *   row is returned untouched: a revision never rewrites a past acceptance.
 * - A row whose spec was retired but is still open is closed by `retireRow`
 *   (the caller decides the truthful status, e.g. skipped with a note).
 * - A replaced spec updates its row's text only while the row is still open.
 * - New specs are appended with fresh refs in effective order.
 */
export function projectRoadmapRevision<Row extends ProjectableRoadmapRow>(
  input: {
    rows: readonly Row[];
    /** The log AFTER the revision (revisions' last entry is this one). */
    log: DirectorRoadmapLog;
    revision: DirectorRoadmapRevision;
    at: number;
    createRow: (spec: DirectorMilestoneSpec, ref: string) => Row;
    retireRow: (row: Row, spec: DirectorMilestoneSpec, at: number) => Row;
  },
): Row[] {
  const byId = new Map(input.log.specs.map((spec) => [spec.id, spec] as const));
  const affected = new Set(input.revision.affectedIds);
  const represented = new Set<string>();
  const rows = input.rows.map((row) => {
    const id = row.milestoneId ?? milestoneIdentity(row.text);
    const spec = byId.get(id);
    if (spec === undefined) return row;
    represented.add(id);
    if (row.status === "accepted" || row.status === "skipped") return row;
    if (spec.retired !== undefined) {
      return input.retireRow(row, spec, input.at);
    }
    if (spec.text !== row.text) {
      return {
        ...row,
        text: spec.text,
        ...(affected.has(id)
          ? { needsRevalidation: { revisionId: input.revision.id, at: input.at } }
          : {}),
      };
    }
    if (affected.has(id)) {
      return {
        ...row,
        needsRevalidation: { revisionId: input.revision.id, at: input.at },
      };
    }
    return row;
  });
  let nextRef =
    rows.reduce((max, row) => Math.max(max, Number(row.ref) || 0), 0) + 1;
  for (const id of input.log.effectiveOrder) {
    if (represented.has(id)) continue;
    const spec = byId.get(id);
    if (spec === undefined) continue;
    rows.push(input.createRow(spec, String(nextRef)));
    nextRef += 1;
  }
  return rows;
}

/** Fail-closed restore: a present but broken log is never "no log". */
export function restoreRoadmapLog(
  raw: unknown,
):
  | { kind: "none" }
  | { kind: "unreadable"; reason: string }
  | { kind: "restored"; log: DirectorRoadmapLog } {
  if (raw === undefined || raw === null) return { kind: "none" };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "unreadable", reason: "the roadmap log is not an object" };
  }
  const value = raw as Record<string, unknown>;
  if (value.version !== DIRECTOR_ROADMAP_LOG_VERSION) {
    return {
      kind: "unreadable",
      reason: `unsupported roadmap log version ${String(value.version)}`,
    };
  }
  if (!Array.isArray(value.specs) || !Array.isArray(value.revisions)) {
    return { kind: "unreadable", reason: "the roadmap log is missing specs/revisions" };
  }
  const specs: DirectorMilestoneSpec[] = [];
  for (const entry of value.specs) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { kind: "unreadable", reason: "invalid roadmap spec" };
    }
    const spec = entry as Record<string, unknown>;
    const id = typeof spec.id === "string" ? spec.id : "";
    const text = typeof spec.text === "string" ? spec.text : "";
    if (!id || !text) {
      return { kind: "unreadable", reason: "a roadmap spec has no id or text" };
    }
    if (specs.some((candidate) => candidate.id === id)) {
      return { kind: "unreadable", reason: `duplicate roadmap spec ${id}` };
    }
    const dependsOn = Array.isArray(spec.dependsOn)
      ? spec.dependsOn.filter((dep): dep is string => typeof dep === "string")
      : [];
    specs.push({
      id,
      text,
      ...(typeof spec.notes === "string" ? { notes: spec.notes } : {}),
      dependsOn,
      origin: spec.origin === "approved" ? "approved" : "corrective",
      ...(spec.retired && typeof spec.retired === "object"
        ? {
            retired: spec.retired as NonNullable<DirectorMilestoneSpec["retired"]>,
          }
        : {}),
      ...(Array.isArray(spec.replacedBy)
        ? {
            replacedBy: spec.replacedBy.filter(
              (entryId): entryId is string => typeof entryId === "string",
            ),
          }
        : {}),
    });
  }
  const revisions: DirectorRoadmapRevision[] = [];
  for (const entry of value.revisions) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { kind: "unreadable", reason: "invalid roadmap revision" };
    }
    const revision = entry as Record<string, unknown>;
    const expected = revisions.length + 1;
    if (revision.revision !== expected) {
      return { kind: "unreadable", reason: `roadmap revision ${expected} is missing` };
    }
    if (
      typeof revision.id !== "string" ||
      typeof revision.digest !== "string" ||
      typeof revision.previousDigest !== "string" ||
      !Array.isArray(revision.operations) ||
      !Array.isArray(revision.effectiveOrder)
    ) {
      return { kind: "unreadable", reason: `roadmap revision ${expected} is malformed` };
    }
    const previous = revisions[revisions.length - 1];
    if (previous !== undefined && revision.previousDigest !== previous.digest) {
      return {
        kind: "unreadable",
        reason: `roadmap revision ${expected} does not link its predecessor`,
      };
    }
    revisions.push(revision as unknown as DirectorRoadmapRevision);
  }
  const effectiveOrder = Array.isArray(value.effectiveOrder)
    ? value.effectiveOrder.filter((entry): entry is string => typeof entry === "string")
    : [];
  const active = new Set(
    specs.filter((spec) => spec.retired === undefined).map((spec) => spec.id),
  );
  if (
    effectiveOrder.length !== active.size ||
    effectiveOrder.some((id) => !active.has(id))
  ) {
    return {
      kind: "unreadable",
      reason: "the effective order does not match the active specs",
    };
  }
  if (
    typeof value.headDigest !== "string" ||
    value.headDigest !== roadmapStateDigest(effectiveOrder, specs)
  ) {
    return { kind: "unreadable", reason: "the roadmap head digest does not match" };
  }
  const approved = value.approved as Record<string, unknown> | undefined;
  if (
    !approved ||
    typeof approved.digest !== "string" ||
    !Array.isArray(approved.ids)
  ) {
    return { kind: "unreadable", reason: "the approved roadmap identity is missing" };
  }
  return {
    kind: "restored",
    log: {
      version: DIRECTOR_ROADMAP_LOG_VERSION,
      approved: {
        digest: approved.digest,
        ids: approved.ids.filter((id): id is string => typeof id === "string"),
      },
      specs,
      revisions,
      effectiveOrder,
      headDigest: value.headDigest,
    },
  };
}
