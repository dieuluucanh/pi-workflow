/**
 * Workflow Extension — immutable reviewed verification obligations.
 *
 * Machine-checkable obligations declared in an Orchestrator execution
 * breakdown are bound into a versioned, canonical contract. The contract
 * survives rejected starts and reloads so a later model call cannot silently
 * remove, weaken, substitute or reorder away proof that it already declared.
 *
 * This module is pure except for optional plan-file hashing of an explicit
 * reviewed plan path. It never parses arbitrary Markdown prose to invent
 * obligations: only explicit acceptance criteria with a machine `check` bind.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  parseAcceptanceCheck,
  type OrchestratorAcceptanceCheck,
} from "./orchestrator-run.ts";
import { scanShell } from "./shell-text.ts";

export const VERIFICATION_OBLIGATION_SCHEMA_VERSION = 1 as const;

export type CanonicalVerificationCheck =
  | { kind: "command"; argv: string[]; exitCode: number }
  | { kind: "path"; path: string }
  | { kind: "coverage" };

export interface VerificationObligation {
  /** Stable identity within the step (criterion id/text + occurrence). */
  criterionId: string;
  text: string;
  check: CanonicalVerificationCheck;
  checkDigest: string;
  /** Declared verification scope (row-level machine evidence). */
  scope: "row";
  workspace?: string;
}

export interface StepVerificationObligations {
  stepKey: string;
  stepText: string;
  workspace?: string;
  obligations: VerificationObligation[];
}

export interface VerificationObligationContract {
  version: typeof VERIFICATION_OBLIGATION_SCHEMA_VERSION;
  contractId: string;
  planPath?: string;
  planDigest?: string;
  title?: string;
  steps: StepVerificationObligations[];
  createdAt: number;
}

export interface VerificationObligationProposal {
  contract?: VerificationObligationContract;
  /** True when at least one criterion declared a machine check. */
  hasMachineCriteria: boolean;
  /** Criteria whose check could not be structurally decoded. */
  malformedCriteria: Array<{ stepText: string; criterionText: string }>;
}

function normalizeText(value: unknown): string {
  return typeof value === "string"
    ? value.replace(/\s+/g, " ").trim()
    : "";
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Structural canonical check decoder (availability is deliberately separate). */
export function canonicalizeCheck(
  raw: unknown,
): { check: CanonicalVerificationCheck; digest: string } | undefined {
  let parsed: OrchestratorAcceptanceCheck | undefined;
  // Use the same structural decoder as persisted restore. Admission still
  // validates executable availability through parseAcceptanceCheck's default.
  try {
    parsed = (
      parseAcceptanceCheck as (
        value: unknown,
        options?: { requireExecutable?: boolean; cwd?: string },
      ) => OrchestratorAcceptanceCheck | undefined
    )(raw, { requireExecutable: false });
  } catch {
    return undefined;
  }
  if (!parsed) return undefined;
  if (parsed.kind === "command") {
    let argv: string[];
    if (Array.isArray(parsed.argv) && parsed.argv.length > 0) {
      argv = [...parsed.argv];
    } else {
      const text = parsed.match ?? "";
      let words: string[] = [];
      try {
        const scan = scanShell(text);
        if (scan.segments.length === 1 && scan.segments[0]) {
          words = scan.segments[0].words.map((word) => word.value);
        }
      } catch {
        /* fall through to whitespace tokenization */
      }
      if (words.length === 0) words = text.split(/\s+/).filter(Boolean);
      argv = words;
    }
    if (argv.length === 0) return undefined;
    const check: CanonicalVerificationCheck = {
      kind: "command",
      argv,
      exitCode: parsed.exitCode,
    };
    return { check, digest: sha256(stableJson(check)) };
  }
  if (parsed.kind === "path") {
    const normalized = parsed.path.replace(/\\/g, "/").replace(/^\.\//, "");
    const check: CanonicalVerificationCheck = {
      kind: "path",
      path: normalized,
    };
    return { check, digest: sha256(stableJson(check)) };
  }
  const check: CanonicalVerificationCheck = { kind: "coverage" };
  return { check, digest: sha256(stableJson(check)) };
}

/** Hash an explicitly reviewed plan file when readable, without mutating it. */
function planFileDigest(
  planPath: string | undefined,
  cwd?: string,
): string | undefined {
  if (!planPath) return undefined;
  try {
    const resolved = path.isAbsolute(planPath)
      ? planPath
      : path.resolve(cwd ?? process.cwd(), planPath);
    return sha256(fs.readFileSync(resolved, "utf8"));
  } catch {
    return undefined;
  }
}

function stepKeyFor(text: string, occurrence: number): string {
  return `${text}#${occurrence}`;
}

function criterionKeyFor(
  id: string,
  text: string,
  occurrence: number,
): string {
  const base = id ? `id:${id}` : `text:${text}`;
  return `${base}#${occurrence}`;
}

/**
 * Extract explicit machine obligations from a raw `orchestrator_start` steps
 * input. Review-only criteria (no `check`) are not turned into machine
 * obligations; malformed checks are reported separately.
 */
export function extractVerificationObligations(
  rawSteps: unknown,
  options: { planPath?: string; title?: string; cwd?: string; now?: number } = {},
): VerificationObligationProposal {
  if (!Array.isArray(rawSteps)) {
    return { hasMachineCriteria: false, malformedCriteria: [] };
  }
  const stepOccurrences = new Map<string, number>();
  const steps: StepVerificationObligations[] = [];
  const malformedCriteria: Array<{ stepText: string; criterionText: string }> = [];
  let hasMachineCriteria = false;
  for (const entry of rawSteps) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const stepText = normalizeText(record.text);
    if (!stepText) continue;
    const stepOccurrence = stepOccurrences.get(stepText) ?? 0;
    stepOccurrences.set(stepText, stepOccurrence + 1);
    const workspace = normalizeText(record.workspace);
    if (!Array.isArray(record.acceptance)) continue;
    const criterionOccurrences = new Map<string, number>();
    const obligations: VerificationObligation[] = [];
    for (const criterion of record.acceptance) {
      if (!criterion || typeof criterion !== "object" || Array.isArray(criterion)) {
        continue;
      }
      const item = criterion as Record<string, unknown>;
      if (item.check === undefined) continue;
      hasMachineCriteria = true;
      const text = normalizeText(item.text);
      const id = normalizeText(item.id);
      const base = id || `text:${text}`;
      const occurrence = criterionOccurrences.get(base) ?? 0;
      criterionOccurrences.set(base, occurrence + 1);
      const canonical = canonicalizeCheck(item.check);
      if (!canonical) {
        malformedCriteria.push({ stepText, criterionText: text });
        continue;
      }
      obligations.push({
        criterionId: criterionKeyFor(id, text, occurrence),
        text,
        check: canonical.check,
        checkDigest: canonical.digest,
        scope: "row",
        ...(workspace ? { workspace } : {}),
      });
    }
    if (obligations.length > 0) {
      steps.push({
        stepKey: stepKeyFor(stepText, stepOccurrence),
        stepText,
        ...(workspace ? { workspace } : {}),
        obligations,
      });
    }
  }
  if (steps.length === 0) {
    return { hasMachineCriteria, malformedCriteria };
  }
  const body = {
    version: VERIFICATION_OBLIGATION_SCHEMA_VERSION,
    ...(options.planPath ? { planPath: options.planPath } : {}),
    ...(options.title ? { title: options.title } : {}),
    steps,
  };
  const contractId = sha256(stableJson(body));
  const planDigest = planFileDigest(options.planPath, options.cwd);
  return {
    contract: {
      ...body,
      ...(planDigest ? { planDigest } : {}),
      contractId,
      createdAt: options.now ?? Date.now(),
    },
    hasMachineCriteria,
    malformedCriteria,
  };
}

export function restoreVerificationObligationContract(
  value: unknown,
): VerificationObligationContract | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.version !== VERIFICATION_OBLIGATION_SCHEMA_VERSION) return undefined;
  if (typeof record.contractId !== "string" || !record.contractId) return undefined;
  if (!Array.isArray(record.steps)) return undefined;
  const steps: StepVerificationObligations[] = [];
  for (const rawStep of record.steps) {
    if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) {
      return undefined;
    }
    const step = rawStep as Record<string, unknown>;
    if (typeof step.stepText !== "string" || typeof step.stepKey !== "string") {
      return undefined;
    }
    if (!Array.isArray(step.obligations)) return undefined;
    const obligations: VerificationObligation[] = [];
    for (const rawObligation of step.obligations) {
      if (
        !rawObligation ||
        typeof rawObligation !== "object" ||
        Array.isArray(rawObligation)
      ) {
        return undefined;
      }
      const obligation = rawObligation as Record<string, unknown>;
      if (
        typeof obligation.criterionId !== "string" ||
        typeof obligation.text !== "string" ||
        typeof obligation.checkDigest !== "string" ||
        obligation.scope !== "row"
      ) {
        return undefined;
      }
      const canonical = canonicalizeCheck(obligation.check);
      if (!canonical || canonical.digest !== obligation.checkDigest) return undefined;
      obligations.push({
        criterionId: obligation.criterionId,
        text: obligation.text,
        check: canonical.check,
        checkDigest: canonical.digest,
        scope: "row",
        ...(typeof obligation.workspace === "string" && obligation.workspace
          ? { workspace: obligation.workspace }
          : {}),
      });
    }
    steps.push({
      stepKey: step.stepKey,
      stepText: step.stepText,
      ...(typeof step.workspace === "string" && step.workspace
        ? { workspace: step.workspace }
        : {}),
      obligations,
    });
  }
  if (steps.length === 0) return undefined;
  return {
    version: VERIFICATION_OBLIGATION_SCHEMA_VERSION,
    contractId: record.contractId,
    ...(typeof record.planPath === "string" && record.planPath
      ? { planPath: record.planPath }
      : {}),
    ...(typeof record.planDigest === "string" && record.planDigest
      ? { planDigest: record.planDigest }
      : {}),
    ...(typeof record.title === "string" && record.title
      ? { title: record.title }
      : {}),
    steps,
    createdAt:
      typeof record.createdAt === "number" && Number.isFinite(record.createdAt)
        ? record.createdAt
        : 0,
  };
}

export type ObligationComparison =
  | { ok: true; scopeReset?: boolean }
  | { ok: false; code: "obligation_dropped" | "obligation_changed" | "obligation_review_required"; message: string };

function normalizePlanPath(planPath: string | undefined): string | undefined {
  return planPath && planPath.trim() ? planPath.trim() : undefined;
}

/**
 * Compare a new start proposal with the bound contract. Reordering steps or
 * criteria never weakens the contract because obligations are matched by
 * stable identity. Any different argv/exit code/path/scope is a material
 * substitution; only an explicit different reviewed plan path creates a new
 * independent contract.
 */
export function compareVerificationObligations(
  bound: VerificationObligationContract,
  proposal: VerificationObligationProposal,
  options: { planPath?: string; cwd?: string } = {},
): ObligationComparison {
  const nextPlanPath = normalizePlanPath(options.planPath);
  const boundPlanPath = normalizePlanPath(bound.planPath);
  if (nextPlanPath !== undefined && nextPlanPath !== boundPlanPath) {
    return { ok: true, scopeReset: true };
  }
  if (boundPlanPath !== undefined && nextPlanPath === undefined) {
    return {
      ok: false,
      code: "obligation_review_required",
      message: `The bound reviewed plan ${boundPlanPath} was omitted from the new start proposal. Restore the exact reviewed plan and obligations, or start an independent reviewed plan; nothing was started.`,
    };
  }
  if (nextPlanPath !== undefined && nextPlanPath === boundPlanPath && bound.planDigest) {
    const currentDigest = planFileDigest(nextPlanPath, options.cwd);
    if (currentDigest !== undefined && currentDigest !== bound.planDigest) {
      return {
        ok: false,
        code: "obligation_review_required",
        message: `The reviewed plan ${nextPlanPath} changed after its verification obligations were bound. Obtain a fresh review/revision before starting; nothing was started.`,
      };
    }
  }
  if (proposal.malformedCriteria.length > 0) {
    const first = proposal.malformedCriteria[0]!;
    return {
      ok: false,
      code: "obligation_changed",
      message: `The required machine check for "${first.criterionText.slice(0, 120)}" on step "${first.stepText.slice(0, 80)}" is malformed or substituted. Restore the exact reviewed check; nothing was started.`,
    };
  }
  const proposedSteps = proposal.contract?.steps ?? [];
  for (const boundStep of bound.steps) {
    const matches = proposedSteps.filter(
      (step) => step.stepText === boundStep.stepText,
    );
    // Match by step text; for duplicate step text use the first unmatched
    // occurrence carrying the required obligations.
    const candidates = matches.length > 0 ? matches : [];
    for (const required of boundStep.obligations) {
      const found = candidates.some((candidate) =>
        candidate.obligations.some(
          (item) =>
            item.criterionId === required.criterionId &&
            item.text === required.text &&
            item.checkDigest === required.checkDigest &&
            (item.workspace ?? "") === (required.workspace ?? ""),
        ),
      );
      if (found) continue;
      const textPresent = candidates.some((candidate) =>
        candidate.obligations.some(
          (item) =>
            item.criterionId === required.criterionId && item.text === required.text,
        ),
      );
      if (!textPresent) {
        // Distinguish wholly absent machine criteria from a changed check.
        const sameTextAnywhere = candidates.some((candidate) =>
          candidate.obligations.some(
            (item) =>
              item.criterionId === required.criterionId &&
              item.text === required.text,
          ),
        );
        if (sameTextAnywhere) {
          return {
            ok: false,
            code: "obligation_changed",
            message: `The required machine check "${required.text.slice(0, 120)}" on step "${boundStep.stepText.slice(0, 80)}" was substituted with a different executable/argv/exit/scope. Restore the exact reviewed check or revise the reviewed plan; nothing was started.`,
          };
        }
        return {
          ok: false,
          code: "obligation_dropped",
          message: `The required machine check "${required.text.slice(0, 120)}" disappeared from step "${boundStep.stepText.slice(0, 80)}" after a rejected start. Changing the next tool arguments cannot remove required proof: restore the exact reviewed machine check or revise the reviewed plan. Nothing was started.`,
        };
      }
      return {
        ok: false,
        code: "obligation_changed",
        message: `The required machine check "${required.text.slice(0, 120)}" on step "${boundStep.stepText.slice(0, 80)}" was materially changed (executable, argv, expected exit, path, criterion identity, workspace or scope). Restore the exact reviewed check or obtain a reviewed revision; nothing was started.`,
      };
    }
  }
  return { ok: true };
}

/** True when a proposal declares the same obligation set (canonical identity). */
export function verificationObligationDigest(
  contract: VerificationObligationContract,
): string {
  return contract.contractId;
}
