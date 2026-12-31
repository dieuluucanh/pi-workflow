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

import {
  createProductEnvironmentContract,
  decodeProductEnvironmentContract,
  renderProductEnvironmentPreview,
  type ProductEnvironmentContract,
} from "./product-environment.ts";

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
  /** Structured brief identity approved beside the exact plan and roster. */
  productBriefSha256?: string;
  deliveryTarget?: string;
  outcomeIds?: string[];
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
  /** Validated opt-in product companion; absent on legacy projects. */
  productBrief?: DirectorProductBriefBinding;
}

export type DirectorProjectResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: DirectorProjectRefusal; reason: string };

export type DirectorProjectRefusal =
  | "invalid_goal"
  | "invalid_roadmap"
  | "invalid_product_brief"
  | "revision_conflict"
  | "revision_gap"
  | "approval_mismatch"
  | "unreadable";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export const DIRECTOR_PRODUCT_BRIEF_VERSION = 1 as const;
export const DIRECTOR_PRODUCT_BRIEF_LIMITS = {
  maxOutcomes: 64,
  maxListItems: 64,
  maxText: 2_000,
  maxMission: 8_000,
  maxId: 96,
} as const;

export type DirectorProductVerification =
  | "automated"
  | "manual"
  | "observed"
  | "exploratory";

export interface DirectorProductOutcome {
  id: string;
  statement: string;
  criticality: "required" | "exploratory";
  role?: string;
  preconditions: string[];
  expectedChanges: string[];
  verification: DirectorProductVerification;
  dependsOn: string[];
  /** Stable milestone ids when the outcome is assigned to the roster. */
  milestoneIds: string[];
}

export interface DirectorProductBrief {
  version: typeof DIRECTOR_PRODUCT_BRIEF_VERSION;
  mission: string;
  targetRoles: string[];
  topJobs: string[];
  exceptions: string[];
  constraints: string[];
  exclusions: string[];
  installationTarget: string;
  authorizedResources: string[];
  priorities: string[];
  requiredOutcomes: DirectorProductOutcome[];
  exploratoryHypotheses: DirectorProductOutcome[];
  assumptions: string[];
  unresolvedDecisions: string[];
  deliveryTarget: string;
  budget?: string;
  /** Optional public environment contract, digest-bound with this brief. */
  environment?: ProductEnvironmentContract;
  /** sha256 over the normalized brief without this field. */
  digest: string;
}

export interface DirectorProductBriefBinding {
  version: typeof DIRECTOR_PRODUCT_BRIEF_VERSION;
  brief: DirectorProductBrief;
  planHash: string;
  rosterSha256: string;
  deliveryTarget: string;
  /** Required outcomes first, then hypotheses, in the presented order. */
  outcomeIds: string[];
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
function productText(
  value: unknown,
  field: string,
  max: number = DIRECTOR_PRODUCT_BRIEF_LIMITS.maxText,
): string {
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (!normalized) throw new Error(`${field} must not be blank`);
  if (normalized.length > max) {
    throw new Error(`${field} exceeds ${max} characters`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(normalized)) {
    throw new Error(`${field} contains control characters`);
  }
  return normalized;
}

function productList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  if (value.length > DIRECTOR_PRODUCT_BRIEF_LIMITS.maxListItems) {
    throw new Error(`${field} exceeds ${DIRECTOR_PRODUCT_BRIEF_LIMITS.maxListItems} entries`);
  }
  return value.map((entry, index) => productText(entry, `${field}[${index}]`));
}

function productRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function productOutcome(
  raw: unknown,
  fallbackCriticality: "required" | "exploratory",
  position: number,
): DirectorProductOutcome {
  if (!productRecord(raw)) throw new Error(`outcome ${position + 1} must be an object`);
  const id = productText(raw.id, `outcome ${position + 1} id`, DIRECTOR_PRODUCT_BRIEF_LIMITS.maxId);
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id)) {
    throw new Error(`outcome ${position + 1} id is invalid`);
  }
  const criticality = raw.criticality ?? fallbackCriticality;
  if (criticality !== "required" && criticality !== "exploratory") {
    throw new Error(`outcome ${id} has invalid criticality`);
  }
  const verification = raw.verification ?? (criticality === "exploratory" ? "exploratory" : "observed");
  if (!["automated", "manual", "observed", "exploratory"].includes(String(verification))) {
    throw new Error(`outcome ${id} has invalid verification class`);
  }
  if (criticality === "required" && verification === "exploratory") {
    throw new Error(`required outcome ${id} cannot be exploratory`);
  }
  const role = raw.role === undefined ? undefined : productText(raw.role, `outcome ${id} role`);
  return {
    id,
    statement: productText(raw.statement ?? raw.outcome, `outcome ${id} statement`, DIRECTOR_PRODUCT_BRIEF_LIMITS.maxText),
    criticality,
    ...(role === undefined ? {} : { role }),
    preconditions: productList(raw.preconditions, `outcome ${id} preconditions`),
    expectedChanges: productList(raw.expectedChanges, `outcome ${id} expected changes`),
    verification: verification as DirectorProductVerification,
    dependsOn: productList(raw.dependsOn, `outcome ${id} dependencies`),
    milestoneIds: productList(raw.milestoneIds, `outcome ${id} milestone ids`),
  };
}

function productBriefContent(brief: DirectorProductBrief): Omit<DirectorProductBrief, "digest"> {
  const { digest: _digest, ...content } = brief;
  void _digest;
  return content;
}

/** Hash the normalized structured content, never the approved Markdown bytes. */
export function directorProductBriefDigest(
  brief: DirectorProductBrief | Omit<DirectorProductBrief, "digest">,
): string {
  return sha256(canonicalProjectJson(productBriefContent(brief as DirectorProductBrief)));
}

/**
 * Decode one bounded product brief. No array is sliced and no blank required
 * outcome is discarded: malformed input is refused before it can be presented.
 */
export function decodeDirectorProductBrief(
  raw: unknown,
): DirectorProjectResult<DirectorProductBrief> {
  try {
    if (!productRecord(raw)) throw new Error("product brief must be an object");
    const goal: Record<string, unknown> = productRecord(raw.goal) ? raw.goal : {};
    const mission = productText(
      raw.mission ?? goal.statement,
      "product mission",
      DIRECTOR_PRODUCT_BRIEF_LIMITS.maxMission,
    );
    const deliveryTarget = productText(
      raw.deliveryTarget ?? raw.installationTarget ?? "workspace",
      "delivery target",
    );
    const installationTarget = productText(
      raw.installationTarget ?? raw.supportedInstallationTarget ?? deliveryTarget,
      "installation target",
    );
    let requiredRaw: unknown[];
    let exploratoryRaw: unknown[];
    if (raw.outcomes !== undefined) {
      if (!Array.isArray(raw.outcomes)) throw new Error("outcomes must be an array");
      if (
        raw.requiredOutcomes !== undefined ||
        raw.exploratoryHypotheses !== undefined ||
        raw.hypotheses !== undefined
      ) {
        throw new Error("use outcomes or separate outcome sets, not both");
      }
      requiredRaw = raw.outcomes.filter(
        (entry) => !productRecord(entry) || (entry.criticality ?? "required") === "required",
      );
      exploratoryRaw = raw.outcomes.filter(
        (entry) => productRecord(entry) && entry.criticality === "exploratory",
      );
      if (requiredRaw.length + exploratoryRaw.length !== raw.outcomes.length) {
        throw new Error("outcome criticality is invalid");
      }
    } else {
      const goalCriteria = goal.successCriteria;
      requiredRaw = (raw.requiredOutcomes ??
        (Array.isArray(goalCriteria)
          ? goalCriteria.map((statement, index) => ({
              id: `outcome-${index + 1}`,
              statement,
              criticality: "required",
            }))
          : [])) as unknown[];
      exploratoryRaw = (raw.exploratoryHypotheses ?? raw.hypotheses ?? []) as unknown[];
    }
    if (!Array.isArray(requiredRaw) || !Array.isArray(exploratoryRaw)) {
      throw new Error("outcome sets must be arrays");
    }
    if (requiredRaw.length === 0) throw new Error("at least one required outcome is mandatory");
    if (requiredRaw.length + exploratoryRaw.length > DIRECTOR_PRODUCT_BRIEF_LIMITS.maxOutcomes) {
      throw new Error(`at most ${DIRECTOR_PRODUCT_BRIEF_LIMITS.maxOutcomes} outcomes are allowed`);
    }
    const requiredOutcomes = requiredRaw.map((entry, index) =>
      productOutcome(entry, "required", index),
    );
    const exploratoryHypotheses = exploratoryRaw.map((entry, index) =>
      productOutcome(entry, "exploratory", requiredRaw.length + index),
    );
    if (requiredOutcomes.some((entry) => entry.criticality !== "required")) {
      throw new Error("requiredOutcomes contains an exploratory outcome");
    }
    if (exploratoryHypotheses.some((entry) => entry.criticality !== "exploratory")) {
      throw new Error("exploratoryHypotheses contains a required outcome");
    }
    const outcomes = [...requiredOutcomes, ...exploratoryHypotheses];
    const ids = new Set<string>();
    for (const outcome of outcomes) {
      if (ids.has(outcome.id)) throw new Error(`duplicate outcome id ${outcome.id}`);
      ids.add(outcome.id);
    }
    for (const outcome of outcomes) {
      for (const dependency of outcome.dependsOn) {
        if (!ids.has(dependency)) {
          throw new Error(`outcome ${outcome.id} depends on unknown outcome ${dependency}`);
        }
        if (dependency === outcome.id) throw new Error(`outcome ${outcome.id} depends on itself`);
      }
    }
    const state = new Map<string, "visiting" | "done">();
    const visit = (id: string): void => {
      const current = state.get(id);
      if (current === "done") return;
      if (current === "visiting") throw new Error(`outcome dependency cycle at ${id}`);
      state.set(id, "visiting");
      const outcome = outcomes.find((entry) => entry.id === id);
      for (const dependency of outcome?.dependsOn ?? []) visit(dependency);
      state.set(id, "done");
    };
    for (const outcome of outcomes) visit(outcome.id);
    let environment: ProductEnvironmentContract | undefined;
    if (raw.environment !== undefined && raw.environmentIntake !== undefined) {
      return {
        ok: false,
        code: "invalid_product_brief",
        reason: "use environment or environmentIntake, not both",
      };
    }
    if (raw.environmentIntake !== undefined) {
      const createdEnvironment = createProductEnvironmentContract(raw.environmentIntake);
      if (!createdEnvironment.ok) {
        return {
          ok: false,
          code: "invalid_product_brief",
          reason: `environment intake: ${createdEnvironment.reason}`,
        };
      }
      environment = createdEnvironment.value;
    } else if (raw.environment !== undefined) {
      const decodedEnvironment = decodeProductEnvironmentContract(raw.environment);
      if (!decodedEnvironment.ok) {
        return {
          ok: false,
          code: "invalid_product_brief",
          reason: `environment contract: ${decodedEnvironment.reason}`,
        };
      }
      environment = decodedEnvironment.value;
    }
    const content: Omit<DirectorProductBrief, "digest"> = {
      version: DIRECTOR_PRODUCT_BRIEF_VERSION,
      mission,
      targetRoles: productList(raw.targetRoles, "target roles"),
      topJobs: productList(raw.topJobs, "top jobs"),
      exceptions: productList(raw.exceptions, "exceptions"),
      constraints: productList(raw.constraints ?? goal.constraints, "constraints"),
      exclusions: productList(raw.exclusions ?? goal.exclusions, "exclusions"),
      installationTarget,
      authorizedResources: productList(raw.authorizedResources, "authorized resources"),
      priorities: productList(raw.priorities ?? goal.priorities, "priorities"),
      requiredOutcomes,
      exploratoryHypotheses,
      assumptions: productList(raw.assumptions, "assumptions"),
      unresolvedDecisions: productList(
        raw.unresolvedDecisions ?? goal.unresolvedDecisions,
        "unresolved decisions",
      ),
      deliveryTarget,
      ...(environment === undefined ? {} : { environment }),
      ...(raw.budget === undefined && goal.budget === undefined
        ? {}
        : { budget: productText(raw.budget ?? goal.budget, "budget") }),
    };
    const digest = directorProductBriefDigest(content);
    if (raw.digest !== undefined && raw.digest !== digest) {
      throw new Error("product brief digest does not match its content");
    }
    return { ok: true, value: { ...content, digest } };
  } catch (error) {
    return {
      ok: false,
      code: "invalid_product_brief",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Alias for callers that use parser terminology. */
export const parseDirectorProductBrief = decodeDirectorProductBrief;

/** Validate and normalize the exact plan+roster+brief approval companion. */
export function validateDirectorProductBriefBinding(
  raw: unknown,
): DirectorProjectResult<DirectorProductBriefBinding> {
  if (!productRecord(raw)) {
    return { ok: false, code: "invalid_product_brief", reason: "product binding must be an object" };
  }
  const decoded = decodeDirectorProductBrief(raw.brief);
  if (!decoded.ok) return decoded;
  const planHash = productText(raw.planHash, "product binding plan hash", 128);
  if (!/^[a-f0-9]{8,64}$/i.test(planHash)) {
    return { ok: false, code: "invalid_product_brief", reason: "product binding plan hash is invalid" };
  }
  const rosterSha256 = productText(raw.rosterSha256, "product binding roster hash", 128);
  if (!/^[a-f0-9]{64}$/i.test(rosterSha256)) {
    return { ok: false, code: "invalid_product_brief", reason: "product binding roster hash is invalid" };
  }
  const deliveryTarget = productText(raw.deliveryTarget, "product binding delivery target");
  if (deliveryTarget !== decoded.value.deliveryTarget) {
    return { ok: false, code: "invalid_product_brief", reason: "delivery target changed after preview" };
  }
  const expectedIds = [
    ...decoded.value.requiredOutcomes,
    ...decoded.value.exploratoryHypotheses,
  ].map((entry) => entry.id);
  const outcomeIds = raw.outcomeIds === undefined
    ? expectedIds
    : productList(raw.outcomeIds, "outcome ids");
  if (outcomeIds.length !== expectedIds.length || outcomeIds.some((id, index) => id !== expectedIds[index])) {
    return { ok: false, code: "invalid_product_brief", reason: "ordered outcome ids changed after preview" };
  }
  return {
    ok: true,
    value: {
      version: DIRECTOR_PRODUCT_BRIEF_VERSION,
      brief: decoded.value,
      planHash,
      rosterSha256,
      deliveryTarget,
      outcomeIds,
    },
  };
}

export function validateDirectorProductBriefMilestoneIds(
  binding: DirectorProductBriefBinding,
  milestoneIds: readonly string[],
): DirectorProjectResult<true> {
  const known = new Set(milestoneIds);
  for (const outcome of [
    ...binding.brief.requiredOutcomes,
    ...binding.brief.exploratoryHypotheses,
  ]) {
    for (const id of outcome.milestoneIds) {
      if (!known.has(id)) {
        return {
          ok: false,
          code: "invalid_product_brief",
          reason: `outcome ${outcome.id} references unknown milestone ${id}`,
        };
      }
    }
  }
  return { ok: true, value: true };
}

export function createDirectorProductBriefBinding(input: {
  brief: unknown;
  planHash: string;
  rosterSha256: string;
  deliveryTarget?: string;
  outcomeIds?: string[];
}): DirectorProjectResult<DirectorProductBriefBinding> {
  return validateDirectorProductBriefBinding({
    brief: input.brief,
    planHash: input.planHash,
    rosterSha256: input.rosterSha256,
    deliveryTarget: input.deliveryTarget ?? (productRecord(input.brief) ? input.brief.deliveryTarget : undefined),
    ...(input.outcomeIds === undefined ? {} : { outcomeIds: input.outcomeIds }),
  });
}

/** Reuse the existing immutable goal content contract for the brief mission. */
export function directorProductBriefGoalContent(
  brief: DirectorProductBrief,
): DirectorGoalContent {
  return {
    statement: brief.mission,
    constraints: cleanList(brief.constraints, "constraints"),
    successCriteria: cleanList(
      brief.requiredOutcomes.map((entry) => entry.statement),
      "success criteria",
    ),
    exclusions: cleanList(brief.exclusions, "exclusions"),
    priorities: cleanList(brief.priorities, "priorities"),
    ...(brief.budget === undefined ? {} : { budget: brief.budget }),
    unresolvedDecisions: cleanList(brief.unresolvedDecisions, "unresolved decisions"),
  };
}

/** Render the complete approved companion for the existing approval surface. */
export function renderDirectorProductBrief(brief: DirectorProductBrief): string[] {
  const outcomeLines = (outcome: DirectorProductOutcome): string => [
    `${outcome.id} [${outcome.criticality}; ${outcome.verification}] ${outcome.statement}`,
    ...(outcome.role === undefined ? [] : [`  role: ${outcome.role}`]),
    ...(outcome.preconditions.length === 0
      ? []
      : [`  preconditions: ${outcome.preconditions.join("; ")}`]),
    ...(outcome.expectedChanges.length === 0
      ? []
      : [`  expected changes: ${outcome.expectedChanges.join("; ")}`]),
    ...(outcome.dependsOn.length === 0 ? [] : [`  depends on: ${outcome.dependsOn.join(", ")}`]),
    ...(outcome.milestoneIds.length === 0
      ? []
      : [`  milestones: ${outcome.milestoneIds.join(", ")}`]),
  ].join("\n");
  return [
    `Product mission: ${brief.mission}`,
    `Delivery target: ${brief.deliveryTarget} (installation: ${brief.installationTarget})`,
    ...(brief.environment === undefined ? [] : renderProductEnvironmentPreview(brief.environment)),
    `Brief digest: ${brief.digest}`,
    ...(brief.targetRoles.length === 0 ? [] : [`Target roles: ${brief.targetRoles.join("; ")}`]),
    ...(brief.topJobs.length === 0 ? [] : [`Top jobs: ${brief.topJobs.join("; ")}`]),
    ...(brief.exceptions.length === 0 ? [] : [`Exceptions: ${brief.exceptions.join("; ")}`]),
    ...(brief.constraints.length === 0 ? [] : [`Constraints: ${brief.constraints.join("; ")}`]),
    ...(brief.exclusions.length === 0 ? [] : [`Exclusions: ${brief.exclusions.join("; ")}`]),
    ...(brief.authorizedResources.length === 0
      ? []
      : [`Authorized resources: ${brief.authorizedResources.join("; ")}`]),
    ...(brief.priorities.length === 0 ? [] : [`Priorities: ${brief.priorities.join("; ")}`]),
    "Required outcomes:",
    ...brief.requiredOutcomes.map(outcomeLines),
    ...(brief.exploratoryHypotheses.length === 0
      ? []
      : ["Exploratory hypotheses (not required):", ...brief.exploratoryHypotheses.map(outcomeLines)]),
    ...(brief.assumptions.length === 0 ? [] : [`Assumptions: ${brief.assumptions.join("; ")}`]),
    ...(brief.unresolvedDecisions.length === 0
      ? []
      : [`Unresolved decisions: ${brief.unresolvedDecisions.join("; ")}`]),
    "Authority: one approval covers the exact roadmap, ordered roster and structured brief above; no later owner message is required for in-scope implementation.",
  ];
}

/** Select only outcomes relevant to one milestone for existing child context. */
export function directorProductMilestoneContext(input: {
  brief: DirectorProductBrief;
  milestoneId?: string;
  constraints?: readonly string[];
  currentGoal?: DirectorGoalContent;
}): { text: string; constraints: string[] } {
  const relevant = (outcome: DirectorProductOutcome): boolean =>
    input.milestoneId === undefined ||
    outcome.milestoneIds.length === 0 ||
    outcome.milestoneIds.includes(input.milestoneId);
  const required = input.brief.requiredOutcomes.filter(relevant);
  const hypotheses = input.brief.exploratoryHypotheses.filter(relevant);
  const constraints = [...new Set([
    ...input.brief.constraints,
    ...(input.constraints ?? []),
    ...(input.currentGoal?.constraints ?? []),
  ])];
  const originalCriteria = input.brief.requiredOutcomes.length;
  const currentCriteria = (input.currentGoal?.successCriteria ?? []).filter(
    (_criterion, index) =>
      index >= originalCriteria || relevant(input.brief.requiredOutcomes[index]!),
  );
  const lines = [
    `Product mission: ${input.brief.mission}`,
    `Delivery/installation target: ${input.brief.deliveryTarget} / ${input.brief.installationTarget}`,
    ...(constraints.length === 0 ? [] : [`Constraints: ${constraints.join("; ")}`]),
    ...(required.length === 0 && currentCriteria.length === 0
      ? []
      : [
          "Relevant required outcomes:",
          ...required.map((entry) => `${entry.id}: ${entry.statement} [${entry.verification}]`),
          ...currentCriteria.map((criterion) => `goal-criterion: ${criterion}`),
        ]),
    ...(hypotheses.length === 0
      ? []
      : ["Exploratory hypotheses (not required):", ...hypotheses.map((entry) => `${entry.id}: ${entry.statement}`)]),
    ...(input.brief.assumptions.length === 0 ? [] : [`Assumptions: ${input.brief.assumptions.join("; ")}`]),
    "Carry the relevant outcome IDs and verification classes into the milestone plan acceptance manifest for the existing Orchestrator → Builder chain.",
  ];
  return { text: lines.join("\n"), constraints };
}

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
  productBrief?: DirectorProductBriefBinding;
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
  const productBrief = input.productBrief === undefined
    ? undefined
    : validateDirectorProductBriefBinding(input.productBrief);
  if (productBrief !== undefined && !productBrief.ok) return productBrief;
  if (
    productBrief?.ok === true &&
    (productBrief.value.planHash !== planHash ||
      productBrief.value.rosterSha256 !== input.approval.rosterSha256)
  ) {
    return {
      ok: false,
      code: "approval_mismatch",
      reason: "the product brief is not bound to the approved plan and roster",
    };
  }
  if (
    productBrief?.ok === true &&
    ((input.approval.productBriefSha256 !== undefined &&
      input.approval.productBriefSha256 !== productBrief.value.brief.digest) ||
      (input.approval.deliveryTarget !== undefined &&
        input.approval.deliveryTarget !== productBrief.value.deliveryTarget) ||
      (input.approval.outcomeIds !== undefined &&
        (input.approval.outcomeIds.length !== productBrief.value.outcomeIds.length ||
          input.approval.outcomeIds.some((id, index) => id !== productBrief.value.outcomeIds[index]))))
  ) {
    return {
      ok: false,
      code: "approval_mismatch",
      reason: "the approval metadata does not match the product brief",
    };
  }
  if (productBrief?.ok === true) {
    const milestoneBinding = validateDirectorProductBriefMilestoneIds(
      productBrief.value,
      roadmap.value.milestoneIds,
    );
    if (!milestoneBinding.ok) return milestoneBinding;
    const expected = directorProductBriefGoalContent(productBrief.value.brief);
    if (
      revision.statement !== expected.statement ||
      canonicalProjectJson(revision.constraints) !== canonicalProjectJson(expected.constraints) ||
      canonicalProjectJson(revision.successCriteria) !== canonicalProjectJson(expected.successCriteria) ||
      canonicalProjectJson(revision.exclusions) !== canonicalProjectJson(expected.exclusions) ||
      canonicalProjectJson(revision.priorities) !== canonicalProjectJson(expected.priorities) ||
      canonicalProjectJson(revision.unresolvedDecisions) !== canonicalProjectJson(expected.unresolvedDecisions)
    ) {
      return {
        ok: false,
        code: "approval_mismatch",
        reason: "the immutable goal does not match the approved product brief",
      };
    }
  }
  if (
    productBrief === undefined &&
    (input.approval.productBriefSha256 !== undefined ||
      input.approval.deliveryTarget !== undefined ||
      input.approval.outcomeIds !== undefined)
  ) {
    return {
      ok: false,
      code: "approval_mismatch",
      reason: "product approval metadata requires a validated product brief",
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
      ...(productBrief?.ok === true ? { productBrief: productBrief.value } : {}),
      approval: {
        decisionId,
        planHash,
        ...(input.approval.rosterSha256 === undefined
          ? {}
          : { rosterSha256: input.approval.rosterSha256 }),
        ...(productBrief?.ok === true
          ? {
              productBriefSha256: productBrief.value.brief.digest,
              deliveryTarget: productBrief.value.deliveryTarget,
              outcomeIds: [...productBrief.value.outcomeIds],
            }
          : {}),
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
    productBriefSha256?: string;
    deliveryTarget?: string;
    outcomeIds?: readonly string[];
    productBrief?: DirectorProductBriefBinding;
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
  const expectedBriefSha = record.productBrief?.brief.digest ??
    record.approval.productBriefSha256;
  if (
    record.productBrief === undefined &&
    (record.approval.productBriefSha256 !== undefined ||
      record.approval.deliveryTarget !== undefined ||
      record.approval.outcomeIds !== undefined)
  ) {
    return {
      ok: false,
      code: "approval_mismatch",
      reason: "product approval metadata requires a validated product brief",
    };
  }
  if (record.productBrief !== undefined) {
    if (expectedBriefSha === undefined || observed.productBriefSha256 !== expectedBriefSha) {
      return {
        ok: false,
        code: "approval_mismatch",
        reason: "the product brief changed after it was approved",
      };
    }
    if (
      observed.deliveryTarget !== undefined &&
      observed.deliveryTarget !== record.productBrief.deliveryTarget
    ) {
      return {
        ok: false,
        code: "approval_mismatch",
        reason: "the delivery target changed after it was approved",
      };
    }
    if (
      observed.outcomeIds !== undefined &&
      (observed.outcomeIds.length !== record.productBrief.outcomeIds.length ||
        observed.outcomeIds.some((id, index) => id !== record.productBrief!.outcomeIds[index]))
    ) {
      return {
        ok: false,
        code: "approval_mismatch",
        reason: "the ordered outcome ids changed after they were approved",
      };
    }
    if (observed.productBrief !== undefined) {
      const observedBrief = validateDirectorProductBriefBinding(observed.productBrief);
      if (
        !observedBrief.ok ||
        observedBrief.value.brief.digest !== expectedBriefSha ||
        observedBrief.value.planHash !== record.productBrief.planHash ||
        observedBrief.value.rosterSha256 !== record.productBrief.rosterSha256 ||
        observedBrief.value.deliveryTarget !== record.productBrief.deliveryTarget ||
        observedBrief.value.outcomeIds.length !== record.productBrief.outcomeIds.length ||
        observedBrief.value.outcomeIds.some((id, index) => id !== record.productBrief!.outcomeIds[index])
      ) {
        return {
          ok: false,
          code: "approval_mismatch",
          reason: "the structured product brief no longer matches its approved digest, plan, roster or outcome order",
        };
      }
    }
  } else if (
    observed.productBrief !== undefined ||
    observed.productBriefSha256 !== undefined ||
    observed.deliveryTarget !== undefined ||
    observed.outcomeIds !== undefined
  ) {
    return {
      ok: false,
      code: "approval_mismatch",
      reason: "a product brief was observed on a legacy project",
    };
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
  const productBrief = value.productBrief === undefined
    ? undefined
    : validateDirectorProductBriefBinding(value.productBrief);
  if (productBrief !== undefined && !productBrief.ok) {
    return { kind: "unreadable", reason: productBrief.reason };
  }
  const productBriefSha256 = typeof approvalValue.productBriefSha256 === "string"
    ? approvalValue.productBriefSha256
    : undefined;
  const deliveryTarget = typeof approvalValue.deliveryTarget === "string"
    ? approvalValue.deliveryTarget
    : undefined;
  const outcomeIds = approvalValue.outcomeIds === undefined
    ? undefined
    : stringList(approvalValue.outcomeIds, "approval outcome ids");
  if (typeof outcomeIds === "string") {
    return { kind: "unreadable", reason: outcomeIds };
  }
  const hasProductApprovalMetadata =
    approvalValue.productBriefSha256 !== undefined ||
    approvalValue.deliveryTarget !== undefined ||
    approvalValue.outcomeIds !== undefined;
  if (
    (productBrief?.ok === true) !== hasProductApprovalMetadata ||
    (productBrief?.ok === true &&
      (productBriefSha256 !== productBrief.value.brief.digest ||
        deliveryTarget !== productBrief.value.deliveryTarget ||
        outcomeIds === undefined ||
        outcomeIds.length !== productBrief.value.outcomeIds.length ||
        outcomeIds.some((id, index) => id !== productBrief.value.outcomeIds[index])))
  ) {
    return { kind: "unreadable", reason: "product brief approval metadata is inconsistent" };
  }
  const project: DirectorProjectRecord = {
    version: DIRECTOR_PROJECT_VERSION,
    projectId,
    goal,
    goalHistory: history,
    roadmap: roadmap.value,
    ...(productBrief?.ok === true ? { productBrief: productBrief.value } : {}),
    approval: {
      decisionId,
      planHash,
      ...(typeof approvalValue.rosterSha256 === "string"
        ? { rosterSha256: approvalValue.rosterSha256 }
        : {}),
      ...(productBriefSha256 === undefined ? {} : { productBriefSha256 }),
      ...(deliveryTarget === undefined ? {} : { deliveryTarget }),
      ...(outcomeIds === undefined ? {} : { outcomeIds }),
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
    ...(project.productBrief === undefined
      ? {}
      : {
          productBriefSha256: project.productBrief.brief.digest,
          deliveryTarget: project.productBrief.deliveryTarget,
          outcomeIds: project.productBrief.outcomeIds,
          productBrief: project.productBrief,
        }),
  });
  if (!matches.ok) return { kind: "unreadable", reason: matches.reason };
  return { kind: "restored", project };
}
