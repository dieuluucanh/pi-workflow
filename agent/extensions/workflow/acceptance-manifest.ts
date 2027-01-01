/**
 * Versioned reviewed acceptance companion.
 *
 * Markdown remains the readable plan. This small structured record binds the
 * exact reviewed bytes to the roster and the proof that may be evaluated. It
 * is deliberately independent of the Markdown parser: no heading or shell
 * snippet is interpreted as authority.
 */

import { createHash } from "node:crypto";

export const ACCEPTANCE_MANIFEST_VERSION = 1 as const;
export const MAX_ACCEPTANCE_MANIFEST_REQUIREMENTS = 100;

export type AcceptanceManifestVerification =
  | { kind: "command"; cwd: string; argv: string[]; exitCode: number }
  | { kind: "path"; path: string }
  | { kind: "coverage" }
  | { kind: "review"; reviewId: string };

export interface AcceptanceManifestRequirement {
  id: string;
  stepRef: string;
  stepText: string;
  outcome: string;
  sourceSpan?: string;
  dependsOn?: string[];
  verification?: AcceptanceManifestVerification;
  exceptions?: string[];
}

export interface AcceptanceManifest {
  version: typeof ACCEPTANCE_MANIFEST_VERSION;
  planPath: string;
  planSha256: string;
  planBodySha256?: string;
  planHash?: string;
  planHashBody?: string;
  roadmapRevision?: number;
  milestoneId?: string;
  reviewDecision: "approved";
  requirements: AcceptanceManifestRequirement[];
  digest: string;
}

export type AcceptanceManifestValidation =
  | { ok: true; value: AcceptanceManifest }
  | { ok: false; reason: string };

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const result = value.trim();
  return result.length > 0 && result.length <= max ? result : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function onlyFields(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function normalizeVerification(value: unknown): AcceptanceManifestVerification | undefined | null {
  if (value === undefined) return undefined;
  const raw = record(value);
  if (!raw) return null;
  if (raw.kind === "command") {
    if (!onlyFields(raw, ["kind", "cwd", "argv", "exitCode"])) return null;
    const cwd = text(raw.cwd, 1_000);
    const exitCode = raw.exitCode;
    if (!cwd || !Array.isArray(raw.argv) || raw.argv.length === 0 || raw.argv.length > 100) return null;
    const argv: string[] = [];
    for (const word of raw.argv) {
      const cleaned = text(word, 300);
      if (!cleaned) return null;
      argv.push(cleaned);
    }
    if (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255) return null;
    return { kind: "command", cwd, argv, exitCode };
  }
  if (raw.kind === "path") {
    if (!onlyFields(raw, ["kind", "path"])) return null;
    const path = text(raw.path, 500);
    return path ? { kind: "path", path } : null;
  }
  if (raw.kind === "coverage") {
    return onlyFields(raw, ["kind"]) ? { kind: "coverage" } : null;
  }
  if (raw.kind === "review") {
    if (!onlyFields(raw, ["kind", "reviewId"])) return null;
    const reviewId = text(raw.reviewId, 200);
    return reviewId ? { kind: "review", reviewId } : null;
  }
  return null;
}

function normalizeRequirement(value: unknown): AcceptanceManifestRequirement | undefined {
  const raw = record(value);
  if (!raw || !onlyFields(raw, [
    "id", "stepRef", "stepText", "outcome", "sourceSpan", "dependsOn", "verification", "exceptions",
  ])) return undefined;
  const id = text(raw.id, 100);
  const stepRef = text(raw.stepRef, 20);
  const stepText = text(raw.stepText, 2_000);
  const outcome = text(raw.outcome, 2_000);
  if (!id || !stepRef || !/^\d+$/.test(stepRef) || Number(stepRef) < 1 || !stepText || !outcome) return undefined;
  const sourceSpan = raw.sourceSpan === undefined ? undefined : text(raw.sourceSpan, 500);
  if (raw.sourceSpan !== undefined && !sourceSpan) return undefined;
  let dependsOn: string[] | undefined;
  if (raw.dependsOn !== undefined) {
    if (!Array.isArray(raw.dependsOn) || raw.dependsOn.length > 50) return undefined;
    dependsOn = [];
    const seen = new Set<string>();
    for (const entry of raw.dependsOn) {
      const dep = text(entry, 20);
      if (!dep || !/^\d+$/.test(dep) || Number(dep) < 1 || Number(dep) >= Number(stepRef) || seen.has(dep)) return undefined;
      seen.add(dep);
      dependsOn.push(dep);
    }
  }
  const verification = normalizeVerification(raw.verification);
  if (verification === null) return undefined;
  let exceptions: string[] | undefined;
  if (raw.exceptions !== undefined) {
    if (!Array.isArray(raw.exceptions) || raw.exceptions.length > 20) return undefined;
    exceptions = [];
    const seen = new Set<string>();
    for (const entry of raw.exceptions) {
      const exception = text(entry, 500);
      if (!exception || seen.has(exception)) return undefined;
      seen.add(exception);
      exceptions.push(exception);
    }
  }
  return {
    id,
    stepRef,
    stepText,
    outcome,
    ...(sourceSpan ? { sourceSpan } : {}),
    ...(dependsOn ? { dependsOn: [...dependsOn].sort((a, b) => Number(a) - Number(b)) } : {}),
    ...(verification ? { verification } : {}),
    ...(exceptions ? { exceptions: [...exceptions].sort() } : {}),
  };
}

function canonical(value: Omit<AcceptanceManifest, "digest">): string {
  return JSON.stringify({
    version: value.version,
    planPath: value.planPath,
    planSha256: value.planSha256,
    ...(value.planBodySha256 ? { planBodySha256: value.planBodySha256 } : {}),
    ...(value.planHash ? { planHash: value.planHash } : {}),
    ...(value.planHashBody ? { planHashBody: value.planHashBody } : {}),
    ...(value.roadmapRevision !== undefined ? { roadmapRevision: value.roadmapRevision } : {}),
    ...(value.milestoneId ? { milestoneId: value.milestoneId } : {}),
    reviewDecision: value.reviewDecision,
    requirements: [...value.requirements]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((requirement) => ({
        id: requirement.id,
        stepRef: requirement.stepRef,
        stepText: requirement.stepText,
        outcome: requirement.outcome,
        ...(requirement.sourceSpan ? { sourceSpan: requirement.sourceSpan } : {}),
        ...(requirement.dependsOn ? { dependsOn: requirement.dependsOn } : {}),
        ...(requirement.verification ? { verification: requirement.verification } : {}),
        ...(requirement.exceptions ? { exceptions: requirement.exceptions } : {}),
      })),
  });
}

function digestOf(value: Omit<AcceptanceManifest, "digest">): string {
  return sha256(canonical(value));
}

export function parseAcceptanceManifest(raw: unknown): AcceptanceManifestValidation {
  const value = record(raw);
  if (!value || !onlyFields(value, [
    "version", "planPath", "planSha256", "planBodySha256", "planHash", "planHashBody",
    "roadmapRevision", "milestoneId", "reviewDecision", "requirements", "digest",
  ])) return { ok: false, reason: "acceptance manifest has an unsupported shape" };
  if (value.version !== ACCEPTANCE_MANIFEST_VERSION) return { ok: false, reason: "unsupported acceptance manifest version" };
  const planPath = text(value.planPath, 1_000);
  const planSha256 = text(value.planSha256, 64);
  const planBodySha256 = value.planBodySha256 === undefined ? undefined : text(value.planBodySha256, 64);
  const planHash = value.planHash === undefined ? undefined : text(value.planHash, 200);
  const planHashBody = value.planHashBody === undefined ? undefined : text(value.planHashBody, 200);
  const milestoneId = value.milestoneId === undefined ? undefined : text(value.milestoneId, 200);
  const digest = text(value.digest, 64);
  if (!planPath || !planSha256 || !/^[a-f0-9]{64}$/.test(planSha256) ||
      (planBodySha256 && !/^[a-f0-9]{64}$/.test(planBodySha256)) ||
      (value.planBodySha256 !== undefined && !planBodySha256) ||
      (value.planHash !== undefined && !planHash) ||
      (value.planHashBody !== undefined && !planHashBody) ||
      (value.milestoneId !== undefined && !milestoneId) || !digest || !/^[a-f0-9]{64}$/.test(digest)) {
    return { ok: false, reason: "invalid acceptance manifest identity" };
  }
  if (value.reviewDecision !== "approved") return { ok: false, reason: "acceptance manifest requires an approved review decision" };
  let roadmapRevision: number | undefined;
  if (value.roadmapRevision !== undefined) {
    if (typeof value.roadmapRevision !== "number" || !Number.isSafeInteger(value.roadmapRevision) || value.roadmapRevision < 0) {
      return { ok: false, reason: "invalid roadmap revision" };
    }
    roadmapRevision = value.roadmapRevision;
  }
  if (!Array.isArray(value.requirements) || value.requirements.length === 0 || value.requirements.length > MAX_ACCEPTANCE_MANIFEST_REQUIREMENTS) {
    return { ok: false, reason: "acceptance manifest requirements must be a bounded non-empty array" };
  }
  const requirements: AcceptanceManifestRequirement[] = [];
  const ids = new Set<string>();
  for (const entry of value.requirements) {
    const requirement = normalizeRequirement(entry);
    if (!requirement || ids.has(requirement.id)) return { ok: false, reason: "missing or duplicate requirement id" };
    ids.add(requirement.id);
    requirements.push(requirement);
  }
  const normalized: Omit<AcceptanceManifest, "digest"> = {
    version: ACCEPTANCE_MANIFEST_VERSION,
    planPath,
    planSha256,
    ...(planBodySha256 ? { planBodySha256 } : {}),
    ...(planHash ? { planHash } : {}),
    ...(planHashBody ? { planHashBody } : {}),
    ...(roadmapRevision !== undefined ? { roadmapRevision } : {}),
    ...(milestoneId ? { milestoneId } : {}),
    reviewDecision: "approved",
    requirements,
  };
  if (digestOf(normalized) !== digest) return { ok: false, reason: "acceptance manifest digest mismatch" };
  return { ok: true, value: { ...normalized, digest } };
}

export function createAcceptanceManifest(input: {
  planPath: string;
  planText: string;
  planBodyText?: string;
  planHash?: string;
  planHashBody?: string;
  roadmapRevision?: number;
  milestoneId?: string;
  requirements: readonly AcceptanceManifestRequirement[];
}): AcceptanceManifest {
  const body: Omit<AcceptanceManifest, "digest"> = {
    version: ACCEPTANCE_MANIFEST_VERSION,
    planPath: input.planPath,
    planSha256: sha256(input.planText),
    ...(input.planBodyText === undefined ? {} : { planBodySha256: sha256(input.planBodyText) }),
    ...(input.planHash ? { planHash: input.planHash } : {}),
    ...(input.planHashBody ? { planHashBody: input.planHashBody } : {}),
    ...(input.roadmapRevision === undefined ? {} : { roadmapRevision: input.roadmapRevision }),
    ...(input.milestoneId ? { milestoneId: input.milestoneId } : {}),
    reviewDecision: "approved",
    requirements: input.requirements.map((requirement) => ({ ...requirement })),
  };
  const parsed = parseAcceptanceManifest({ ...body, digest: digestOf(body) });
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

export function validateAcceptanceManifestRoster(
  manifest: AcceptanceManifest,
  steps: readonly (string | { text: string })[],
): { ok: true } | { ok: false; reason: string } {
  const normalizedSteps = steps.map((step) =>
    (typeof step === "string" ? step : step.text).replace(/\s+/g, " ").trim(),
  );
  const covered = new Set<string>();
  for (const requirement of manifest.requirements) {
    const index = Number(requirement.stepRef) - 1;
    if (index < 0 || index >= normalizedSteps.length) return { ok: false, reason: `requirement ${requirement.id} names missing step ${requirement.stepRef}` };
    if (normalizedSteps[index] !== requirement.stepText.replace(/\s+/g, " ").trim()) {
      return { ok: false, reason: `requirement ${requirement.id} substituted step ${requirement.stepRef} text` };
    }
    covered.add(requirement.stepRef);
    for (const dependency of requirement.dependsOn ?? []) {
      if (Number(dependency) >= index + 1) return { ok: false, reason: `requirement ${requirement.id} has a non-earlier dependency` };
    }
  }
  for (let index = 0; index < normalizedSteps.length; index += 1) {
    if (!covered.has(String(index + 1))) return { ok: false, reason: `step ${index + 1} has no reviewed requirement` };
  }
  return { ok: true };
}

/** Exact row-level coverage: no missing, duplicate, extra or weakened items. */
export function validateAcceptanceManifestCoverage(
  manifest: AcceptanceManifest,
  rows: readonly {
    ref: string;
    acceptance: { items: ReadonlyArray<{ id: string; text: string; check?: unknown }> };
  }[],
): { ok: true } | { ok: false; reason: string } {
  const expected = acceptanceCriteriaFromManifest(manifest);
  for (const row of rows) {
    const wanted = expected.filter((criterion) =>
      manifest.requirements.find((requirement) => requirement.id === criterion.id)?.stepRef === row.ref,
    );
    const actual = row.acceptance.items;
    if (actual.length !== wanted.length) {
      return { ok: false, reason: `row ${row.ref} acceptance coverage differs from the reviewed manifest` };
    }
    const seen = new Set<string>();
    for (const criterion of wanted) {
      const matches = actual.filter((item) => item.id === criterion.id);
      if (matches.length !== 1 || seen.has(criterion.id)) {
        return { ok: false, reason: `row ${row.ref} has missing or duplicate requirement ${criterion.id}` };
      }
      seen.add(criterion.id);
      const item = matches[0]!;
      if (item.text !== criterion.text || JSON.stringify(item.check ?? null) !== JSON.stringify(criterion.check ?? null)) {
        return { ok: false, reason: `row ${row.ref} weakened requirement ${criterion.id}` };
      }
    }
    for (const item of actual) {
      if (!wanted.some((criterion) => criterion.id === item.id)) {
        return { ok: false, reason: `row ${row.ref} contains unreviewed acceptance item ${item.id}` };
      }
    }
  }
  return { ok: true };
}

/** Convert the companion to the existing native acceptance-item contract. */
export function acceptanceCriteriaFromManifest(
  manifest: AcceptanceManifest,
): Array<{ id: string; text: string; check?: { kind: "command"; argv: string[]; exitCode: number } | { kind: "path"; path: string } | { kind: "coverage" } }> {
  return manifest.requirements.map((requirement) => {
    const verification = requirement.verification;
    return {
      id: requirement.id,
      text: requirement.outcome,
      ...(verification?.kind === "command"
        ? { check: { kind: "command" as const, argv: verification.argv, exitCode: verification.exitCode } }
        : verification?.kind === "path"
          ? { check: { kind: "path" as const, path: verification.path } }
          : verification?.kind === "coverage"
            ? { check: { kind: "coverage" as const } }
            : {}),
    };
  });
}
