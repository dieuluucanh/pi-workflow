/**
 * Workflow Extension — project knowledge across milestone boundaries.
 *
 * ONE project-scoped memory record: accepted decisions, constraints,
 * unresolved assumptions, dependencies, completed outcomes, receipts and
 * risks. Every fact carries provenance, applicability, freshness, the record
 * revision it was written at and an optional supersession link.
 *
 * The record is durable and fail-closed on restore. Briefs are derived from
 * the CURRENT applicable facts only: a stale, superseded or foreign fact never
 * governs current work, and a role brief never copies a whole transcript.
 */

export const DIRECTOR_MEMORY_VERSION = 1 as const;

export const DIRECTOR_FACT_KINDS = [
  "decision",
  "constraint",
  "assumption",
  "dependency",
  "outcome",
  "receipt",
  "risk",
] as const;

export type DirectorFactKind = (typeof DIRECTOR_FACT_KINDS)[number];

/** What a fact applies to. An absent field means "any". */
export interface DirectorFactApplicability {
  goalRevision?: number;
  /** Exact milestone scope (legacy/explicit single-milestone applicability). */
  milestoneRef?: string;
  /** The milestone that produced this fact. */
  producedByMilestoneRef?: string;
  /** Every milestone this fact applies to (producer + dependents). */
  appliesToMilestoneRefs?: string[];
  sdk?: string;
  workspace?: string;
  planHash?: string;
  evidence?: string;
  /** Integrated candidate identity when the fact depends on a workspace state. */
  candidate?: string;
  /** Branch provenance, when scoped. */
  branch?: string;
}

export interface DirectorMemoryFact {
  id: string;
  kind: DirectorFactKind;
  /** Bounded, secret-free statement. */
  text: string;
  /** Who/what produced it, e.g. `approval/handoff-1` or `steering/42`. */
  provenance: string;
  at: number;
  /** The memory revision this fact was recorded at. */
  revision: number;
  applicability: DirectorFactApplicability;
  /** A fact this one replaces (the older fact stays as history). */
  supersedes?: string;
  invalidatedAt?: number;
  invalidatedReason?: string;
}

export interface DirectorMemoryRecord {
  version: typeof DIRECTOR_MEMORY_VERSION;
  projectId: string;
  revision: number;
  /** Append-only history; current facts are the live, unsuperseded tail. */
  facts: DirectorMemoryFact[];
  updatedAt: number;
}

export type DirectorMemoryResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; reason: string };

const MAX_FACT_TEXT = 600;
const MAX_FACTS = 300;
const MAX_BRIEF_CHARS = 1_600;
const SECRET_LIKE =
  /\bsk-[A-Za-z0-9_-]{6,}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{6,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

function boundedText(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function normalizeApplicability(value: unknown): DirectorFactApplicability {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const out: DirectorFactApplicability = {};
  if (
    typeof raw.goalRevision === "number" &&
    Number.isFinite(raw.goalRevision) &&
    raw.goalRevision >= 0
  ) {
    out.goalRevision = Math.floor(raw.goalRevision);
  }
  for (const key of [
    "milestoneRef",
    "producedByMilestoneRef",
    "sdk",
    "workspace",
    "planHash",
    "evidence",
    "candidate",
    "branch",
  ] as const) {
    const field = raw[key];
    if (typeof field === "string" && field.trim()) {
      out[key] = boundedText(field, 240);
    }
  }
  if (Array.isArray(raw.appliesToMilestoneRefs)) {
    const refs = [
      ...new Set(
        raw.appliesToMilestoneRefs
          .map((entry) => boundedText(entry, 40))
          .filter(Boolean),
      ),
    ].slice(0, 200);
    if (refs.length > 0) out.appliesToMilestoneRefs = refs;
  }
  return out;
}

function isKind(value: unknown): value is DirectorFactKind {
  return (
    typeof value === "string" &&
    (DIRECTOR_FACT_KINDS as readonly string[]).includes(value)
  );
}

export function createMemoryRecord(input: {
  projectId: string;
  at?: number;
}): DirectorMemoryResult<DirectorMemoryRecord> {
  const projectId = boundedText(input.projectId, 200);
  if (!projectId) {
    return { ok: false, code: "invalid", reason: "a memory record needs a project id" };
  }
  return {
    ok: true,
    value: {
      version: DIRECTOR_MEMORY_VERSION,
      projectId,
      revision: 0,
      facts: [],
      updatedAt: input.at ?? Date.now(),
    },
  };
}

/** A fact is current when it is neither invalidated nor replaced by a live fact. */
export function isCurrentFact(
  record: DirectorMemoryRecord,
  fact: DirectorMemoryFact,
): boolean {
  if (fact.invalidatedAt !== undefined) return false;
  return !record.facts.some(
    (candidate) =>
      candidate.supersedes === fact.id &&
      candidate.invalidatedAt === undefined,
  );
}

/**
 * Record one fact. An identical current fact is idempotent. Superseding an
 * unknown or already-invalidated fact is refused instead of silently linking.
 */
export function recordMemoryFact(
  record: DirectorMemoryRecord,
  input: {
    kind: DirectorFactKind;
    text: string;
    provenance: string;
    applicability?: DirectorFactApplicability;
    supersedes?: string;
    at?: number;
  },
): DirectorMemoryResult<{ record: DirectorMemoryRecord; fact: DirectorMemoryFact }> {
  if (!isKind(input.kind)) {
    return { ok: false, code: "invalid", reason: "unknown fact kind" };
  }
  const text = boundedText(input.text, MAX_FACT_TEXT);
  if (!text) {
    return { ok: false, code: "invalid", reason: "a fact needs bounded text" };
  }
  if (SECRET_LIKE.test(text)) {
    return { ok: false, code: "secret", reason: "the fact looks like a secret" };
  }
  const provenance = boundedText(input.provenance, 200);
  if (!provenance) {
    return { ok: false, code: "invalid", reason: "a fact needs provenance" };
  }
  const applicability = normalizeApplicability(input.applicability ?? {});
  if (input.supersedes !== undefined) {
    const target = record.facts.find((fact) => fact.id === input.supersedes);
    if (!target || !isCurrentFact(record, target)) {
      return {
        ok: false,
        code: "supersede",
        reason: "only a current fact can be superseded",
      };
    }
  }
  const duplicate = record.facts.find(
    (fact) =>
      isCurrentFact(record, fact) &&
      fact.kind === input.kind &&
      fact.text === text &&
      JSON.stringify(fact.applicability) === JSON.stringify(applicability),
  );
  if (duplicate) return { ok: true, value: { record, fact: duplicate } };
  if (record.facts.length >= MAX_FACTS) {
    return { ok: false, code: "full", reason: "the memory record is full" };
  }
  const revision = record.revision + 1;
  const fact: DirectorMemoryFact = {
    id: `fact-${revision}`,
    kind: input.kind,
    text,
    provenance,
    at: input.at ?? Date.now(),
    revision,
    applicability,
    ...(input.supersedes === undefined ? {} : { supersedes: input.supersedes }),
  };
  return {
    ok: true,
    value: {
      record: {
        ...record,
        revision,
        facts: [...record.facts, fact],
        updatedAt: fact.at,
      },
      fact,
    },
  };
}

export type MemoryChangeKind = "goal" | "sdk" | "workspace" | "plan" | "evidence" | "candidate" | "branch";

/**
 * Invalidate every current fact whose applicability names a changed scope.
 * Unrelated facts (other milestones, other workspaces) stay current.
 */
export function invalidateMemory(
  record: DirectorMemoryRecord,
  change: {
    kind: MemoryChangeKind;
    /** The old value the fact was recorded against (invalidate facts with it). */
    previous?: string | number;
  },
  reason: string,
  at: number = Date.now(),
): { record: DirectorMemoryRecord; invalidated: string[] } {
  const invalidated: string[] = [];
  const facts = record.facts.map((fact) => {
    if (!isCurrentFact(record, fact)) return fact;
    const key: keyof DirectorFactApplicability =
      change.kind === "goal"
        ? "goalRevision"
        : change.kind === "plan"
          ? "planHash"
          : change.kind;
    const value = fact.applicability[key] as string | number | undefined;
    if (value === undefined) return fact;
    if (change.previous !== undefined && value !== change.previous) return fact;
    invalidated.push(fact.id);
    return {
      ...fact,
      invalidatedAt: at,
      invalidatedReason: boundedText(reason, 200) || "scope changed",
    };
  });
  if (invalidated.length === 0) return { record, invalidated };
  return {
    record: {
      ...record,
      revision: record.revision + 1,
      facts,
      updatedAt: at,
    },
    invalidated,
  };
}

export interface MemoryScope {
  goalRevision?: number;
  milestoneRef?: string;
  sdk?: string;
  workspace?: string;
  planHash?: string;
  evidence?: string;
  candidate?: string;
  branch?: string;
}

/**
 * Facts that may govern work in this scope. A field the scope does not name
 * cannot disqualify a fact; a field both name must be equal.
 */
export function applicableFacts(
  record: DirectorMemoryRecord,
  scope: MemoryScope,
): DirectorMemoryFact[] {
  return record.facts.filter((fact) => {
    if (!isCurrentFact(record, fact)) return false;
    for (const [key, value] of Object.entries(scope)) {
      if (value === undefined) continue;
      if (key === "milestoneRef") {
        const target = String(value);
        // Dependency-aware applicability: a fact explicitly applicable to the
        // target milestone (producer + dependents) passes even when its
        // producer is an earlier milestone. An unrelated sibling fact without
        // that applicability list stays excluded.
        if (
          Array.isArray(fact.applicability.appliesToMilestoneRefs) &&
          fact.applicability.appliesToMilestoneRefs.includes(target)
        ) {
          continue;
        }
        const explicit = fact.applicability.milestoneRef;
        const producer = fact.applicability.producedByMilestoneRef;
        if (explicit !== undefined && explicit !== target) return false;
        if (producer !== undefined && producer !== target) return false;
        continue;
      }
      const required = fact.applicability[
        key as keyof DirectorFactApplicability
      ] as string | number | undefined;
      if (required === undefined) continue;
      if (required !== value) return false;
    }
    return true;
  });
}

export type MemoryBriefRole = "planner" | "reviewer" | "orchestrator" | "director";

/**
 * A bounded, role-specific brief from the CURRENT facts only. It says
 * explicitly when nothing is established, instead of inventing context, and
 * never copies a transcript.
 */
export function buildMemoryBrief(
  record: DirectorMemoryRecord,
  input: {
    role: MemoryBriefRole;
    scope: MemoryScope;
    maxChars?: number;
  },
): string {
  const max = Math.min(input.maxChars ?? MAX_BRIEF_CHARS, MAX_BRIEF_CHARS);
  const facts = applicableFacts(record, input.scope);
  if (facts.length === 0) {
    return "## Project memory\nNo established facts apply to this scope. Missing information is not a decision: ask the Director if you need one.";
  }
  const order: DirectorFactKind[] =
    input.role === "reviewer"
      ? ["constraint", "decision", "risk", "receipt", "assumption", "dependency", "outcome"]
      : ["constraint", "decision", "assumption", "risk", "dependency", "outcome", "receipt"];
  const lines: string[] = ["## Project memory (current facts only)"];
  for (const kind of order) {
    const group = facts.filter((fact) => fact.kind === kind);
    if (group.length === 0) continue;
    lines.push(`### ${kind}`);
    for (const fact of group) {
      lines.push(
        `- ${fact.text} [source: ${fact.provenance}; rev ${fact.revision}${fact.applicability.milestoneRef ? `; milestone ${fact.applicability.milestoneRef}` : ""}]`,
      );
    }
  }
  const text = lines.join("\n");
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Restore a persisted record fail-closed. */
export function restoreMemoryRecord(
  raw: unknown,
): DirectorMemoryResult<DirectorMemoryRecord> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "unreadable", reason: "the memory record is not an object" };
  }
  const value = raw as Record<string, any>;
  if (value.version !== DIRECTOR_MEMORY_VERSION) {
    return {
      ok: false,
      code: "unreadable",
      reason: `unsupported memory version ${String(value.version)}`,
    };
  }
  const projectId = boundedText(value.projectId, 200);
  if (!projectId) {
    return { ok: false, code: "unreadable", reason: "the memory record has no project id" };
  }
  if (!Array.isArray(value.facts) || value.facts.length > MAX_FACTS) {
    return { ok: false, code: "unreadable", reason: "invalid memory facts" };
  }
  const facts: DirectorMemoryFact[] = [];
  for (const entry of value.facts) {
    if (!entry || typeof entry !== "object") {
      return { ok: false, code: "unreadable", reason: "invalid memory fact" };
    }
    const fact = entry as Record<string, any>;
    const text = boundedText(fact.text, MAX_FACT_TEXT);
    if (!isKind(fact.kind) || !text || typeof fact.id !== "string") {
      return { ok: false, code: "unreadable", reason: "invalid memory fact" };
    }
    if (SECRET_LIKE.test(text)) {
      return { ok: false, code: "secret", reason: "a memory fact looks like a secret" };
    }
    facts.push({
      id: fact.id,
      kind: fact.kind,
      text,
      provenance: boundedText(fact.provenance, 200) || "unknown",
      at: typeof fact.at === "number" ? fact.at : 0,
      revision: typeof fact.revision === "number" ? fact.revision : 0,
      applicability: normalizeApplicability(fact.applicability),
      ...(typeof fact.supersedes === "string" ? { supersedes: fact.supersedes } : {}),
      ...(typeof fact.invalidatedAt === "number"
        ? { invalidatedAt: fact.invalidatedAt }
        : {}),
      ...(typeof fact.invalidatedReason === "string"
        ? { invalidatedReason: fact.invalidatedReason }
        : {}),
    });
  }
  return {
    ok: true,
    value: {
      version: DIRECTOR_MEMORY_VERSION,
      projectId,
      revision: typeof value.revision === "number" ? value.revision : facts.length,
      facts,
      updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    },
  };
}
