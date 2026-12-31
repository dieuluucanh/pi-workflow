/**
 * Product outcome -> reviewed requirement -> integrated evidence bindings.
 *
 * This module is deliberately pure at its mapping/validation boundaries. The
 * trusted host supplies frozen runner definitions and host observations; a
 * project settings file or a model-written acceptance item is never authority
 * to execute a new command. All product release decisions fail closed when a
 * requirement, artifact, check, or candidate identity is missing or changed.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  acceptanceCriteriaFromManifest,
  parseAcceptanceManifest,
  validateAcceptanceManifestCoverage,
  validateAcceptanceManifestRoster,
  type AcceptanceManifest,
  type AcceptanceManifestRequirement,
} from "./acceptance-manifest.ts";
import {
  deriveProductCandidateDigest,
  evaluateProject,
  parseProductArtifactReference,
  parseProductCandidateCompanion,
  parseProductOutcomeIndex,
  productOutcomeIndexDigest,
  type EvaluationCandidate,
  type EvaluationCriterion,
  type EvaluationEvidence,
  type ProductArtifactReference,
  type ProductCandidateCompanion,
  type ProductCandidateMetadata,
  type ProductOutcomeBinding,
  type ProductOutcomeCheckBinding,
  type ProductOutcomeIndex,
  type ProductRequirementBinding,
  type ProjectEvaluation,
} from "./project-evaluation.ts";
import type { DirectorMilestone, DirectorRun } from "./director-run.ts";
import type { DirectorMilestoneSpec } from "./director-roadmap.ts";

export const PRODUCT_RUNNER_REGISTRY_VERSION = 1 as const;
export const PRODUCT_EVIDENCE_BATCH_VERSION = 1 as const;

export type ProductValidation<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string };

function ok<T>(value: T): ProductValidation<T> {
  return { ok: true, value };
}

function no<T>(reason: string): ProductValidation<T> {
  return { ok: false, reason };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) =>
    `${JSON.stringify(key)}:${canonicalJson(record[key])}`,
  ).join(",")}}`;
}

function hashText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function text(value: unknown, max = 2_000): string | undefined {
  if (typeof value !== "string") return undefined;
  const result = value.trim();
  if (!result || result.length > max) return undefined;
  for (let index = 0; index < result.length; index += 1) {
    const code = result.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return undefined;
  }
  return result;
}

function digest(value: unknown): string | undefined {
  const result = text(value, 64);
  return result && /^[a-f0-9]{64}$/.test(result) ? result : undefined;
}

function normalizeCwd(value: string): string {
  const resolved = path.resolve(value);
  const normalized = resolved.replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function normalizeRelative(input: unknown): string | undefined {
  if (typeof input !== "string" || input.length === 0 || input.length > 2_000 || input.includes("\0")) {
    return undefined;
  }
  const portable = input.replaceAll("\\", "/");
  if (portable.startsWith("/") || /^[A-Za-z]:\//.test(portable) || /^[A-Za-z]:$/.test(portable)) {
    return undefined;
  }
  const parts = portable.split("/");
  if (parts.some((part) => part === "..")) return undefined;
  const normalized = parts.filter((part) => part.length > 0 && part !== ".").join("/");
  return normalized.length > 0 ? normalized : undefined;
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative.length > 0 && relative !== ".." && !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative);
}

/** A manifest plus the exact host-side plan/roster facts used to validate it. */
export interface ProductManifestContext {
  milestoneId: string;
  manifest: AcceptanceManifest;
  /** Exact reviewed step texts, when the host has them available. */
  steps?: readonly string[];
  /** Exact whole-plan bytes, when available, for planSha256 verification. */
  planText?: string;
  planBodyText?: string;
  /** Actual host cwd to compare with a command requirement's reviewed cwd. */
  cwd?: string;
  /** Optional native rows for exact manifest coverage validation. */
  rows?: readonly {
    ref: string;
    acceptance: { items: ReadonlyArray<{ id: string; text: string; check?: unknown }> };
  }[];
}

export interface ProductOutcomeInput {
  outcomeId: string;
  text: string;
  required?: boolean;
  checks: readonly {
    checkId: string;
    milestoneId: string;
    requirementId: string;
    artifactDigest?: string;
  }[];
}

interface ReviewedRequirement {
  context: ProductManifestContext;
  manifest: AcceptanceManifest;
  requirement: AcceptanceManifestRequirement;
}

function reviewedRequirements(
  contexts: readonly ProductManifestContext[],
): ProductValidation<Map<string, ReviewedRequirement>> {
  if (!Array.isArray(contexts) || contexts.length === 0 || contexts.length > 100) {
    return no("at least one reviewed milestone manifest is required");
  }
  const result = new Map<string, ReviewedRequirement>();
  const milestoneIds = new Set<string>();
  for (const context of contexts) {
    const milestoneId = text(context?.milestoneId, 200);
    if (!milestoneId || milestoneIds.has(milestoneId)) {
      return no("milestone ids must be present and unique");
    }
    milestoneIds.add(milestoneId);
    const parsed = parseAcceptanceManifest(context.manifest);
    if (!parsed.ok) return no(`invalid manifest for ${milestoneId}: ${parsed.reason}`);
    const manifest = parsed.value;
    if (manifest.milestoneId !== undefined && manifest.milestoneId !== milestoneId) {
      return no(`manifest milestone identity changed for ${milestoneId}`);
    }
    if (context.steps !== undefined) {
      const roster = validateAcceptanceManifestRoster(manifest, context.steps);
      if (!roster.ok) return no(roster.reason);
    }
    if (context.planText !== undefined && hashText(context.planText) !== manifest.planSha256) {
      return no(`plan bytes changed for ${milestoneId}`);
    }
    if (context.planBodyText !== undefined && manifest.planBodySha256 !== undefined &&
        hashText(context.planBodyText) !== manifest.planBodySha256) {
      return no(`plan body bytes changed for ${milestoneId}`);
    }
    if (context.rows !== undefined) {
      const coverage = validateAcceptanceManifestCoverage(manifest, context.rows);
      if (!coverage.ok) return no(coverage.reason);
      const projected = acceptanceCriteriaFromManifest(manifest);
      for (const requirement of manifest.requirements) {
        if (requirement.verification?.kind !== "command") continue;
        const criterion = projected.find((entry) => entry.id === requirement.id);
        const check = criterion?.check;
        if (check?.kind !== "command" ||
            canonicalJson(check.argv) !== canonicalJson(requirement.verification.argv) ||
            check.exitCode !== requirement.verification.exitCode) {
          return no(`native command projection changed for ${milestoneId}/${requirement.id}`);
        }
        // The native acceptance projection intentionally has no cwd field;
        // the product binding retains it and checks it separately below.
      }
    }
    for (const requirement of manifest.requirements) {
      if (context.cwd !== undefined && requirement.verification?.kind === "command" &&
          normalizeCwd(context.cwd) !== normalizeCwd(requirement.verification.cwd)) {
        return no(`host cwd does not match reviewed cwd for ${milestoneId}/${requirement.id}`);
      }
      const key = `${milestoneId}\0${requirement.id}`;
      if (result.has(key)) return no(`duplicate reviewed requirement ${key}`);
      result.set(key, { context, manifest, requirement });
    }
  }
  return ok(result);
}

function bindingFor(
  reviewed: ReviewedRequirement,
  checkId: string,
  artifactDigest?: string,
): ProductOutcomeCheckBinding {
  const { context, manifest, requirement } = reviewed;
  return {
    checkId,
    requirement: {
      milestoneId: context.milestoneId,
      planSha256: manifest.planSha256,
      manifestDigest: manifest.digest,
      requirementId: requirement.id,
      stepRef: requirement.stepRef,
      stepText: requirement.stepText,
      ...(requirement.sourceSpan === undefined ? {} : { sourceSpan: requirement.sourceSpan }),
      ...(requirement.dependsOn === undefined ? {} : { dependsOn: [...requirement.dependsOn] }),
      ...(requirement.verification === undefined ? {} : { verification: requirement.verification }),
      ...(requirement.exceptions === undefined ? {} : { exceptions: [...requirement.exceptions] }),
      ...(artifactDigest === undefined ? {} : { artifactDigest }),
    },
  };
}

/**
 * Create an index from explicit outcome/check mappings. Every reviewed
 * requirement in the supplied contexts must be covered; no goal is deleted to
 * make an incomplete matrix valid.
 */
export function createProductOutcomeIndex(input: {
  outcomes: readonly ProductOutcomeInput[];
  manifests: readonly ProductManifestContext[];
}): ProductValidation<ProductOutcomeIndex> {
  const reviewedResult = reviewedRequirements(input.manifests);
  if (!reviewedResult.ok) return reviewedResult;
  const reviewed = reviewedResult.value;
  if (!Array.isArray(input.outcomes) || input.outcomes.length === 0 || input.outcomes.length > 100) {
    return no("a bounded non-empty outcome set is required");
  }
  const outcomes: ProductOutcomeBinding[] = [];
  const outcomeIds = new Set<string>();
  const checkIds = new Set<string>();
  const requirementOwners = new Map<string, string>();
  for (const outcome of input.outcomes) {
    const outcomeId = text(outcome?.outcomeId, 100);
    const outcomeText = text(outcome?.text);
    const required = outcome?.required !== false;
    if (!outcomeId || !outcomeText || outcomeIds.has(outcomeId) || !Array.isArray(outcome.checks)) {
      return no("outcome ids and text must be present and unique");
    }
    outcomeIds.add(outcomeId);
    if (!required && outcome.checks.length !== 0) {
      return no(`exploratory outcome ${outcomeId} cannot have mandatory checks`);
    }
    if (required && (outcome.checks.length === 0 || outcome.checks.length > 100)) {
      return no(`required outcome ${outcomeId} needs one or more mandatory checks`);
    }
    const checks: ProductOutcomeCheckBinding[] = [];
    for (const check of outcome.checks) {
      const checkId = text(check?.checkId, 200);
      const milestoneId = text(check?.milestoneId, 200);
      const requirementId = text(check?.requirementId, 100);
      if (!checkId || !milestoneId || !requirementId || checkIds.has(checkId)) {
        return no(`invalid or duplicate check id ${String(check?.checkId ?? "")}`);
      }
      checkIds.add(checkId);
      const key = `${milestoneId}\0${requirementId}`;
      const found = reviewed.get(key);
      if (!found) return no(`check ${checkId} names an unknown reviewed requirement`);
      const owner = requirementOwners.get(key);
      if (owner !== undefined && owner !== outcomeId) {
        return no(`reviewed requirement ${key} is assigned to more than one outcome`);
      }
      requirementOwners.set(key, outcomeId);
      const artifactDigest = check.artifactDigest === undefined ? undefined : digest(check.artifactDigest);
      if (check.artifactDigest !== undefined && !artifactDigest) {
        return no(`check ${checkId} has an invalid artifact digest`);
      }
      checks.push(bindingFor(found, checkId, artifactDigest));
    }
    outcomes.push({ outcomeId, text: outcomeText, required, aggregation: "all-required", checks });
  }
  for (const key of reviewed.keys()) {
    if (!requirementOwners.has(key)) return no(`reviewed requirement ${key} is not bound to an outcome`);
  }
  if (!outcomes.some((outcome) => outcome.required)) return no("at least one required outcome is needed");
  const body = { version: 1 as const, outcomes };
  const parsed = parseProductOutcomeIndex({ ...body, digest: productOutcomeIndexDigest(body) });
  return parsed ? ok(parsed) : no("the outcome index did not pass its strict decoder");
}

/** Revalidate an index against the actual reviewed manifests and host facts. */
export function validateProductOutcomeIndex(
  raw: unknown,
  contexts: readonly ProductManifestContext[],
): ProductValidation<ProductOutcomeIndex> {
  const parsed = parseProductOutcomeIndex(raw);
  if (!parsed) return no("malformed product outcome index");
  const reviewedResult = reviewedRequirements(contexts);
  if (!reviewedResult.ok) return reviewedResult;
  const reviewed = reviewedResult.value;
  const seenRequirements = new Set<string>();
  const seenChecks = new Set<string>();
  for (const outcome of parsed.outcomes) {
    for (const check of outcome.checks) {
      if (seenChecks.has(check.checkId)) return no(`duplicate check ${check.checkId}`);
      seenChecks.add(check.checkId);
      const binding = check.requirement;
      const key = `${binding.milestoneId}\0${binding.requirementId}`;
      const found = reviewed.get(key);
      if (!found) return no(`index names missing reviewed requirement ${key}`);
      const expected = bindingFor(found, check.checkId, binding.artifactDigest).requirement;
      // artifactDigest is product metadata, not a reviewed requirement field;
      // every actual requirement field must still match exactly.
      const { artifactDigest: _actualArtifact, ...actualRequirement } = expected;
      const { artifactDigest: _boundArtifact, ...boundRequirement } = binding;
      if (canonicalJson(actualRequirement) !== canonicalJson(boundRequirement)) {
        return no(`index weakened or substituted reviewed requirement ${key}`);
      }
      if (seenRequirements.has(key)) return no(`reviewed requirement ${key} is duplicated`);
      seenRequirements.add(key);
    }
  }
  for (const key of reviewed.keys()) {
    if (!seenRequirements.has(key)) return no(`reviewed requirement ${key} is omitted`);
  }
  return ok(parsed);
}

/** Pure M17 corrective additions are execution work, not new reviewed product
 * obligations. A split/combine/replacement successor (or any dependent
 * successor) stays in the reviewed roster so recovery cannot narrow coverage. */
function isEvaluationCorrectiveSpec(run: DirectorRun, spec: DirectorMilestoneSpec): boolean {
  if (spec.origin !== "corrective" || spec.dependsOn.length > 0) return false;
  const log = run.roadmapLog;
  if (!log || log.specs.some((other) => other.replacedBy?.includes(spec.id))) return false;
  return log.revisions.some((revision) => revision.operations.some((operation) =>
    operation.op === "add" &&
    (operation.id === spec.id || (operation.id === undefined && operation.text === spec.text))
  ));
}

function reviewedProductRows(run: DirectorRun): DirectorMilestone[] {
  const specs = new Map((run.roadmapLog?.specs ?? []).map((spec) => [spec.id, spec] as const));
  return run.rows.filter((row) => {
    const spec = row.milestoneId === undefined ? undefined : specs.get(row.milestoneId);
    return spec === undefined || !isEvaluationCorrectiveSpec(run, spec);
  });
}

/** Derive a product index from the approved brief and reviewed milestone rows. */
export function productOutcomeIndexForRun(run: DirectorRun): ProductValidation<ProductOutcomeIndex> {
  const brief = run.project?.productBrief?.brief;
  if (!brief) return no("the run has no approved product brief");
  const contexts: ProductManifestContext[] = [];
  for (const row of reviewedProductRows(run)) {
    if (!row.milestoneId || !row.acceptanceManifest) {
      return no(`milestone ${row.ref} has no stable reviewed manifest binding`);
    }
    contexts.push({ milestoneId: row.milestoneId, manifest: row.acceptanceManifest });
  }
  const outcomes: ProductOutcomeInput[] = brief.requiredOutcomes.map((outcome) => ({
    outcomeId: outcome.id,
    text: outcome.statement,
    required: true,
    checks: contexts
      .filter((context) => outcome.milestoneIds.includes(context.milestoneId))
      .flatMap((context) => {
        const manifest = contexts.find((entry) => entry.milestoneId === context.milestoneId)!.manifest;
        return manifest.requirements.map((requirement) => ({
          checkId: requirement.id,
          milestoneId: context.milestoneId,
          requirementId: requirement.id,
        }));
      }),
  }));
  for (const outcome of brief.requiredOutcomes) {
    if (outcome.milestoneIds.length === 0) {
      return no(`required outcome ${outcome.id} has no reviewed milestone binding`);
    }
    for (const milestoneId of outcome.milestoneIds) {
      if (!contexts.some((context) => context.milestoneId === milestoneId)) {
        return no(`required outcome ${outcome.id} names unknown milestone ${milestoneId}`);
      }
    }
  }
  return createProductOutcomeIndex({ outcomes, manifests: contexts });
}

export function productScenarioDigest(run: DirectorRun): string {
  const brief = run.project?.productBrief?.brief;
  return hashText(canonicalJson({
    productBrief: brief?.digest ?? null,
    manifests: reviewedProductRows(run).map((row) => ({
      milestoneId: row.milestoneId ?? null,
      planSha256: row.acceptanceManifest?.planSha256 ?? null,
      manifestDigest: row.acceptanceManifest?.digest ?? null,
    })),
  }));
}

/** Validate product companion and manifest bindings after a restore. */
export function validateProductEvaluationForRun(
  run: DirectorRun,
  evaluation: ProjectEvaluation,
): ProductValidation<true> {
  if (!evaluation.product) return ok(true);
  const companion = parseProductCandidateCompanion(evaluation.product);
  if (!companion) return no("malformed product candidate companion");
  if (companion.candidateDigest !== evaluation.candidate.candidateDigest ||
      companion.metadata.goalRevision !== evaluation.candidate.projectRevision ||
      !run.project || run.project.goal.revision !== companion.metadata.goalRevision ||
      run.project.goal.digest !== companion.metadata.goalDigest) {
    return no("product candidate is stale or belongs to another goal");
  }
  const contexts: ProductManifestContext[] = [];
  for (const row of reviewedProductRows(run)) {
    if (!row.milestoneId || !row.acceptanceManifest) {
      return no(`milestone ${row.ref} is missing its reviewed manifest; product proof is unknown`);
    }
    if (row.reviewedPlanArtifact && row.reviewedPlanArtifact.sha256 !== row.acceptanceManifest.planSha256) {
      return no(`manifest substitution detected for milestone ${row.ref}`);
    }
    contexts.push({
      milestoneId: row.milestoneId,
      manifest: row.acceptanceManifest,
    });
  }
  const validated = validateProductOutcomeIndex(companion.outcomeIndex, contexts);
  if (!validated.ok) return validated;
  const required = companion.outcomeIndex.outcomes.filter((outcome) => outcome.required);
  if (evaluation.criteria.length !== required.length) return no("product criteria do not match the outcome index");
  for (const outcome of required) {
    const criterion = evaluation.criteria.find((entry) => entry.id === outcome.outcomeId);
    if (!criterion || criterion.aggregation !== "all-required" ||
        canonicalJson(criterion.checkIds) !== canonicalJson(outcome.checks.map((check) => check.checkId))) {
      return no(`product criterion ${outcome.outcomeId} does not match its mandatory checks`);
    }
  }
  return ok(true);
}

// ── Immutable candidate and bounded content snapshots ─────────────────────

export interface ProductFileIdentity {
  path: string;
  size: number;
  sha256: string;
}

export interface ProductContentManifest {
  digest: string;
  files: ProductFileIdentity[];
}

/**
 * Hash every authorized input, streaming large files and rejecting missing,
 * escaping, duplicate, symlink, or changing inputs. Output paths are excluded
 * from the source hash and must be supplied by the trusted host.
 */
export function fingerprintProductFiles(input: {
  root: string;
  files: readonly string[];
  outputPaths?: readonly string[];
  maxFiles?: number;
  maxBytes?: number;
}): ProductValidation<ProductContentManifest> {
  const root = path.resolve(input.root);
  const maxFiles = input.maxFiles ?? 10_000;
  const maxBytes = input.maxBytes ?? 1_073_741_824;
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 100_000 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 8_589_934_592) {
    return no("invalid product snapshot bounds");
  }
  if (!Array.isArray(input.files) || input.files.length === 0 || input.files.length > maxFiles) {
    return no("the authorized input set is empty or too large");
  }
  const outputs = (input.outputPaths ?? []).map((entry) => normalizeRelative(entry));
  if (outputs.some((entry) => entry === undefined)) return no("invalid output path");
  const outputSet = new Set(outputs as string[]);
  const seen = new Set<string>();
  const identities: ProductFileIdentity[] = [];
  let totalBytes = 0;
  for (const rawPath of input.files) {
    const relative = normalizeRelative(rawPath);
    if (!relative || seen.has(relative)) return no(`unsafe or duplicate input path ${String(rawPath)}`);
    seen.add(relative);
    if ([...outputSet].some((output) => relative === output || relative.startsWith(`${output}/`))) continue;
    const absolute = path.resolve(root, ...relative.split("/"));
    if (!isWithin(root, absolute)) return no(`input escapes the authorized root: ${relative}`);
    let before: fs.Stats;
    try {
      before = fs.lstatSync(absolute);
    } catch {
      return no(`missing product input: ${relative}`);
    }
    if (before.isSymbolicLink() || !before.isFile()) return no(`unsafe product input: ${relative}`);
    if (totalBytes + before.size > maxBytes) return no("product snapshot exceeds its byte bound");
    totalBytes += before.size;
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(absolute, "r");
      for (;;) {
        const read = fs.readSync(descriptor, buffer, 0, buffer.length, null);
        if (read === 0) break;
        hash.update(buffer.subarray(0, read));
      }
    } catch {
      return no(`unreadable product input: ${relative}`);
    } finally {
      if (descriptor !== undefined) {
        try { fs.closeSync(descriptor); } catch { /* best effort */ }
      }
    }
    let after: fs.Stats;
    try { after = fs.statSync(absolute); } catch { return no(`product input disappeared: ${relative}`); }
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.isSymbolicLink()) {
      return no(`product input changed during snapshot: ${relative}`);
    }
    identities.push({ path: relative, size: before.size, sha256: hash.digest("hex") });
  }
  if (identities.length === 0) return no("no authorized product inputs remain after output exclusion");
  identities.sort((a, b) => a.path.localeCompare(b.path));
  const body = { version: 1 as const, files: identities };
  return ok({ digest: hashText(canonicalJson(body)), files: identities });
}

export function createProductCandidate(input: {
  projectRevision: number;
  workspace: string;
  metadata: ProductCandidateMetadata;
  outcomeIndex: ProductOutcomeIndex;
  artifact?: ProductArtifactReference;
}): ProductValidation<{ candidate: EvaluationCandidate; companion: ProductCandidateCompanion }> {
  const workspace = text(input.workspace, 2_000);
  if (!workspace || !Number.isSafeInteger(input.projectRevision) || input.projectRevision < 1 ||
      input.metadata.goalRevision !== input.projectRevision) {
    return no("invalid product candidate identity");
  }
  const index = parseProductOutcomeIndex(input.outcomeIndex);
  if (!index || input.metadata.outcomeIndexDigest !== index.digest) {
    return no("product candidate outcome index is invalid or stale");
  }
  const candidateDigest = deriveProductCandidateDigest(input.projectRevision, input.metadata);
  const companion = parseProductCandidateCompanion({
    version: 1,
    candidateDigest,
    metadata: input.metadata,
    outcomeIndex: index,
    ...(input.artifact === undefined ? {} : { artifact: input.artifact }),
  });
  if (!companion) return no("product candidate metadata is invalid");
  return ok({
    candidate: { projectRevision: input.projectRevision, workspace, candidateDigest },
    companion,
  });
}

export function createProductCandidateFromFiles(input: {
  root: string;
  files: readonly string[];
  outputPaths?: readonly string[];
  projectRevision: number;
  workspace: string;
  metadata: Omit<ProductCandidateMetadata, "contentManifestDigest">;
  outcomeIndex: ProductOutcomeIndex;
  artifact?: ProductArtifactReference;
}): ProductValidation<{
  candidate: EvaluationCandidate;
  companion: ProductCandidateCompanion;
  contentManifest: ProductContentManifest;
}> {
  const fingerprint = fingerprintProductFiles({
    root: input.root,
    files: input.files,
    ...(input.outputPaths === undefined ? {} : { outputPaths: input.outputPaths }),
  });
  if (!fingerprint.ok) return fingerprint;
  const created = createProductCandidate({
    projectRevision: input.projectRevision,
    workspace: input.workspace,
    metadata: { ...input.metadata, contentManifestDigest: fingerprint.value.digest },
    outcomeIndex: input.outcomeIndex,
    ...(input.artifact === undefined ? {} : { artifact: input.artifact }),
  });
  return created.ok ? ok({ ...created.value, contentManifest: fingerprint.value }) : created;
}

// ── Trusted host runner registry ──────────────────────────────────────────

export interface ProductRunnerDefinition {
  checkId: string;
  argv: string[];
  cwd: string;
  expectedExitCode: number;
  expectedOutputSha256?: string;
  permittedBinary: string;
  checkerRevision: string;
}

export interface ProductRunnerRegistry {
  version: typeof PRODUCT_RUNNER_REGISTRY_VERSION;
  definitions: ProductRunnerDefinition[];
  fixtureRevision: string;
  policyDigest: string;
  digest: string;
}

function onlyFields(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const entry of Object.values(value as Record<string, unknown>)) freeze(entry);
    Object.freeze(value);
  }
  return value;
}

export function createProductRunnerRegistry(input: {
  definitions: readonly ProductRunnerDefinition[];
  fixtureRevision: string;
  policyDigest: string;
}): ProductValidation<ProductRunnerRegistry> {
  if (!Array.isArray(input.definitions) || input.definitions.length === 0 || input.definitions.length > 100) {
    return no("a bounded non-empty runner registry is required");
  }
  const fixtureRevision = text(input.fixtureRevision, 200);
  const policyDigest = digest(input.policyDigest);
  if (!fixtureRevision || !policyDigest) return no("invalid fixture or policy identity");
  const definitions: ProductRunnerDefinition[] = [];
  const ids = new Set<string>();
  for (const raw of input.definitions) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
        !onlyFields(raw as Record<string, unknown>, [
          "checkId", "argv", "cwd", "expectedExitCode", "expectedOutputSha256", "permittedBinary", "checkerRevision",
        ])) {
      return no("runner definition has an unsupported shape");
    }
    const checkId = text(raw?.checkId, 200);
    const cwd = text(raw?.cwd, 1_000);
    const permittedBinary = text(raw?.permittedBinary, 1_000);
    const checkerRevision = text(raw?.checkerRevision, 200);
    if (!checkId || ids.has(checkId) || !cwd || !path.isAbsolute(cwd) || !permittedBinary || !checkerRevision ||
        !Array.isArray(raw.argv) || raw.argv.length === 0 || raw.argv.length > 100) {
      return no(`invalid runner definition ${String(raw?.checkId ?? "")}`);
    }
    ids.add(checkId);
    const argv: string[] = [];
    for (const entry of raw.argv) {
      const word = text(entry, 300);
      if (!word) return no(`invalid argv for ${checkId}`);
      argv.push(word);
    }
    if (argv[0] !== permittedBinary) return no(`permitted binary does not match argv for ${checkId}`);
    const expectedExitCode = raw.expectedExitCode;
    if (typeof expectedExitCode !== "number" || !Number.isSafeInteger(expectedExitCode) ||
        expectedExitCode < 0 || expectedExitCode > 255) return no(`invalid expected exit for ${checkId}`);
    const expectedOutputSha256 = raw.expectedOutputSha256 === undefined ? undefined : digest(raw.expectedOutputSha256);
    if (raw.expectedOutputSha256 !== undefined && !expectedOutputSha256) {
      return no(`invalid expected output identity for ${checkId}`);
    }
    definitions.push({
      checkId,
      argv,
      cwd,
      expectedExitCode,
      ...(expectedOutputSha256 === undefined ? {} : { expectedOutputSha256 }),
      permittedBinary,
      checkerRevision,
    });
  }
  definitions.sort((a, b) => a.checkId.localeCompare(b.checkId));
  const body = { version: PRODUCT_RUNNER_REGISTRY_VERSION, definitions, fixtureRevision, policyDigest };
  return ok(freeze({ ...body, digest: hashText(canonicalJson(body)) }));
}

/** Read a bounded registry from the trusted host, never from the build checkout. */
export function readProductRunnerRegistry(input: {
  filePath: string;
  workspace: string;
  maxBytes?: number;
}): ProductValidation<ProductRunnerRegistry> {
  const workspace = path.resolve(input.workspace);
  const filePath = path.resolve(input.filePath);
  if (filePath === workspace || isWithin(workspace, filePath)) {
    return no("the trusted runner registry must be outside the writable build checkout");
  }
  const maxBytes = input.maxBytes ?? 1_048_576;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16_777_216) {
    return no("invalid runner registry read bound");
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return no("runner registry is missing or too large");
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parseProductRunnerRegistry(parsed);
  } catch {
    return no("runner registry is unreadable");
  }
}

export function parseProductRunnerRegistry(raw: unknown): ProductValidation<ProductRunnerRegistry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return no("runner registry is not an object");
  const value = raw as Record<string, unknown>;
  if (!onlyFields(value, ["version", "definitions", "fixtureRevision", "policyDigest", "digest"])) {
    return no("runner registry has an unsupported shape");
  }
  const created = createProductRunnerRegistry({
    definitions: value.definitions as ProductRunnerDefinition[],
    fixtureRevision: value.fixtureRevision as string,
    policyDigest: value.policyDigest as string,
  });
  if (!created.ok) return created;
  if (value.version !== PRODUCT_RUNNER_REGISTRY_VERSION || value.digest !== created.value.digest) {
    return no("runner registry identity or digest mismatch");
  }
  return created;
}

export function resolveProductRunner(
  rawRegistry: ProductRunnerRegistry,
  binding: ProductOutcomeCheckBinding,
  metadata: ProductCandidateMetadata,
  actualCwd: string,
): ProductValidation<ProductRunnerDefinition> {
  const registry = parseProductRunnerRegistry(rawRegistry);
  if (!registry.ok) return registry;
  const definition = registry.value.definitions.find((entry) => entry.checkId === binding.checkId);
  if (!definition) return no(`check ${binding.checkId} is not in the trusted host registry`);
  if (definition.checkerRevision !== metadata.checkerRevision ||
      registry.value.fixtureRevision !== metadata.fixtureRevision ||
      registry.value.policyDigest !== metadata.policyDigest ||
      registry.value.digest !== metadata.runnerRegistryDigest) {
    return no(`runner policy or checker revision changed for ${binding.checkId}`);
  }
  if (normalizeCwd(definition.cwd) !== normalizeCwd(actualCwd)) return no(`runner cwd changed for ${binding.checkId}`);
  const reviewed = binding.requirement.verification;
  if (reviewed?.kind === "command" && normalizeCwd(reviewed.cwd) !== normalizeCwd(actualCwd)) {
    return no(`reviewed and actual cwd differ for ${binding.checkId}`);
  }
  return ok(definition);
}

/** Argv-only, no-shell invocation description; the host supplies safe env. */
export function productRunnerInvocation(
  definition: ProductRunnerDefinition,
): { argv: string[]; cwd: string; env: Record<string, never> } {
  return freeze({ argv: [...definition.argv], cwd: definition.cwd, env: {} });
}

// ── Host observations -> one fresh evaluation batch ───────────────────────

export type ProductHostResult =
  | "passed"
  | "assertion-failed"
  | "runner-failed"
  | "unsupported"
  | "unknown"
  | "user-feedback";

export interface ProductHostObservation {
  checkId: string;
  batchId: string;
  candidateDigest: string;
  result: ProductHostResult;
  detail?: string;
  /** Opaque evidence refs only; raw argv and secret-bearing output are forbidden. */
  evidence?: readonly string[];
  at?: number;
  cwd?: string;
  artifact?: ProductArtifactReference;
  /** Host-observed output digest, compared with the frozen registry expectation. */
  outputSha256?: string;
}

export function productBatchId(
  candidate: EvaluationCandidate,
  companion: ProductCandidateCompanion,
): string {
  return hashText(canonicalJson({
    version: PRODUCT_EVIDENCE_BATCH_VERSION,
    candidateDigest: candidate.candidateDigest,
    scenarioDigest: companion.metadata.scenarioDigest,
    checkerRevision: companion.metadata.checkerRevision,
    runnerRegistryDigest: companion.metadata.runnerRegistryDigest,
    outcomeIndexDigest: companion.outcomeIndex.digest,
  }));
}

function evidenceRef(value: unknown): string | undefined {
  const result = text(value, 200);
  return result && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(result) ? result : undefined;
}

function observationEvidence(
  observation: ProductHostObservation,
  outcome: EvaluationEvidence["outcome"],
  kind: EvaluationEvidence["observation"],
  detail: string | undefined,
  refs: string[],
  artifact: ProductArtifactReference | undefined,
  candidate: EvaluationCandidate,
): EvaluationEvidence {
  return {
    criterionId: "product-batch",
    outcome,
    ...(detail === undefined ? {} : { detail }),
    evidence: refs,
    at: observation.at ?? 0,
    origin: observation.result === "user-feedback" ? "user-feedback" : "integrated-check",
    candidate,
    checkId: observation.checkId,
    batchId: observation.batchId,
    observation: kind,
    ...(artifact === undefined ? {} : { artifact }),
  };
}

function unknownObservation(
  observation: ProductHostObservation,
  candidate: EvaluationCandidate,
  criterionId: string,
  reason: string,
): EvaluationEvidence {
  return {
    ...observationEvidence(observation, "unknown", "unknown", reason, [], undefined, candidate),
    criterionId,
  };
}

/** Translate one actual host observation without trusting user prose. */
export function productEvidenceFromObservation(input: {
  observation: ProductHostObservation;
  candidate: EvaluationCandidate;
  companion: ProductCandidateCompanion;
  now?: number;
  expectedOutputSha256?: string;
}): ProductValidation<EvaluationEvidence> {
  const companion = parseProductCandidateCompanion(input.companion);
  if (!companion) return no("malformed product companion");
  if (input.candidate.candidateDigest !== companion.candidateDigest ||
      input.observation.candidateDigest !== input.candidate.candidateDigest ||
      input.observation.batchId !== productBatchId(input.candidate, companion)) {
    return no("stale candidate or batch observation");
  }
  let outcome: ProductOutcomeBinding | undefined;
  let check: ProductOutcomeCheckBinding | undefined;
  for (const candidateOutcome of companion.outcomeIndex.outcomes) {
    const found = candidateOutcome.checks.find((entry) => entry.checkId === input.observation.checkId);
    if (found) {
      outcome = candidateOutcome;
      check = found;
      break;
    }
  }
  if (!outcome || !check || !outcome.required) return no(`orphaned check ${input.observation.checkId}`);
  const observation = input.observation;
  const refs: string[] = [];
  for (const entry of observation.evidence ?? []) {
    const ref = evidenceRef(entry);
    if (!ref) return no(`unsafe evidence ref for ${observation.checkId}`);
    refs.push(ref);
  }
  const artifact = observation.artifact === undefined ? undefined : parseProductArtifactReference(observation.artifact);
  if (observation.artifact !== undefined && !artifact) return no(`invalid artifact for ${observation.checkId}`);
  const outputSha256 = observation.outputSha256 === undefined ? undefined : digest(observation.outputSha256);
  if (observation.outputSha256 !== undefined && !outputSha256) return no(`invalid output digest for ${observation.checkId}`);
  const detail = observation.detail === undefined ? undefined : text(observation.detail, 500);
  if (observation.detail !== undefined && !detail) return no(`invalid detail for ${observation.checkId}`);
  if (check.requirement.verification?.kind === "command") {
    if (!observation.cwd || normalizeCwd(observation.cwd) !== normalizeCwd(check.requirement.verification.cwd)) {
      return ok(unknownObservation(observation, input.candidate, outcome.outcomeId, "actual host cwd does not match the reviewed command cwd"));
    }
  }
  let resultOutcome: EvaluationEvidence["outcome"];
  let kind: EvaluationEvidence["observation"];
  switch (observation.result) {
    case "passed": resultOutcome = "verified"; kind = "verified"; break;
    case "assertion-failed": resultOutcome = "failed"; kind = "assertion-failed"; break;
    case "runner-failed": resultOutcome = "unknown"; kind = "runner-failed"; break;
    case "unsupported": resultOutcome = "unsupported"; kind = "unsupported"; break;
    case "unknown": resultOutcome = "unknown"; kind = "unknown"; break;
    case "user-feedback": resultOutcome = "unknown"; kind = "user-feedback"; break;
  }
  const now = input.now ?? observation.at ?? Date.now();
  const companionArtifact = companion.artifact;
  const artifactIsCurrent = companionArtifact !== undefined &&
    companionArtifact.sha256 === companion.metadata.artifactDigest &&
    (companionArtifact.expiresAt === undefined || companionArtifact.expiresAt >= now) &&
    artifact?.sha256 === companion.metadata.artifactDigest &&
    (artifact.expiresAt === undefined || artifact.expiresAt >= now);
  if (observation.result === "passed" && !artifactIsCurrent) {
    return ok(unknownObservation(observation, input.candidate, outcome.outcomeId, "required artifact is missing, expired, or does not match the candidate identity"));
  }
  if (observation.result === "passed" && check.requirement.artifactDigest !== undefined &&
      artifact?.sha256 !== check.requirement.artifactDigest) {
    return ok(unknownObservation(observation, input.candidate, outcome.outcomeId, "required artifact is missing or does not match the reviewed identity"));
  }
  if (observation.result === "passed" && input.expectedOutputSha256 !== undefined &&
      outputSha256 !== input.expectedOutputSha256) {
    return ok(unknownObservation(observation, input.candidate, outcome.outcomeId, "observed output does not match the frozen expected output"));
  }
  const translated = observationEvidence(observation, resultOutcome, kind, detail, refs, artifact, input.candidate);
  return ok({ ...translated, criterionId: outcome.outcomeId });
}

function criteriaForIndex(index: ProductOutcomeIndex): EvaluationCriterion[] {
  return index.outcomes.filter((outcome) => outcome.required).map((outcome) => ({
    id: outcome.outcomeId,
    text: outcome.text,
    source: "plan" as const,
    check: { kind: "journey" as const },
    checkIds: outcome.checks.map((check) => check.checkId),
    aggregation: "all-required" as const,
  }));
}

/**
 * Evaluate only observations from the current candidate/batch. Older failed
 * attempts stay in history and cannot become current evidence. Any malformed
 * current observation becomes an explicit unknown batch gap.
 */
export function evaluateProductBatch(input: {
  candidate: EvaluationCandidate;
  companion: ProductCandidateCompanion;
  observations: readonly ProductHostObservation[];
  at?: number;
  /** Frozen host registry expectations keyed by check ID. */
  expectedOutputs?: Readonly<Record<string, string>>;
}): ProductValidation<ProjectEvaluation> {
  const companion = parseProductCandidateCompanion(input.companion);
  if (!companion) return no("malformed product companion");
  if (input.candidate.candidateDigest !== companion.candidateDigest ||
      input.candidate.projectRevision !== companion.metadata.goalRevision) {
    return no("stale product candidate");
  }
  const batchId = productBatchId(input.candidate, companion);
  const at = input.at ?? Date.now();
  const evidence: EvaluationEvidence[] = [];
  for (const observation of input.observations) {
    // Prior attempts are history, not a second current batch.
    if (observation.candidateDigest !== input.candidate.candidateDigest || observation.batchId !== batchId) {
      continue;
    }
    const translated = productEvidenceFromObservation({
      observation,
      candidate: input.candidate,
      companion,
      now: at,
      expectedOutputSha256: input.expectedOutputs?.[observation.checkId],
    });
    if (translated.ok) {
      evidence.push(translated.value);
    } else {
      evidence.push(unknownObservation(observation, input.candidate, "product-batch", translated.reason));
    }
  }
  return ok(evaluateProject({
    candidate: input.candidate,
    criteria: criteriaForIndex(companion.outcomeIndex),
    evidence,
    at,
    strict: true,
    batchId,
    product: companion,
  }));
}
