// Workflow Extension - research quality and independent Director assessment.
//
// Selection is off/focused Explorer/Researcher with a hard budget (time,
// calls, retrievals, tokens, cost); an inherited limit can only be stricter.
// A report is assessed MECHANICALLY before the Director decides: fabricated
// citations, version conflicts, duplicate sources, inaccessible evidence and
// confident-but-unsupported claims are named, and a critical unknown stays
// unresolved instead of being talked away by confident prose.
import {
  validateResearchCitation,
  type ResearchRegistry,
} from "./research-evidence.ts";
import type { ResearcherReport } from "./researcher-leaf.ts";

export const RESEARCH_BUDGET_TIERS = [
  "quick",
  "standard",
  "deep",
  "extended",
] as const;

export type ResearchBudgetTier = (typeof RESEARCH_BUDGET_TIERS)[number];

export interface ResearchBudget {
  calls: number;
  retrievals: number;
  tokens: number;
  costUsd: number;
  ms: number;
}

// Upper bounds per tier. A request can only lower them.
export const RESEARCH_BUDGET_CEILINGS: Record<ResearchBudgetTier, ResearchBudget> = {
  quick: { calls: 4, retrievals: 2, tokens: 20_000, costUsd: 0.05, ms: 60_000 },
  standard: { calls: 10, retrievals: 6, tokens: 60_000, costUsd: 0.25, ms: 180_000 },
  deep: { calls: 20, retrievals: 12, tokens: 150_000, costUsd: 0.75, ms: 420_000 },
  extended: { calls: 40, retrievals: 24, tokens: 300_000, costUsd: 2, ms: 900_000 },
};

function clampBudget(
  base: ResearchBudget,
  next: Partial<ResearchBudget> | undefined,
): ResearchBudget {
  if (!next) return { ...base };
  const take = (key: keyof ResearchBudget): number => {
    const value = next[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      return base[key];
    }
    return Math.min(base[key], value);
  };
  return {
    calls: take("calls"),
    retrievals: take("retrievals"),
    tokens: take("tokens"),
    costUsd: take("costUsd"),
    ms: take("ms"),
  };
}

// The tier sets the ceiling; a request lowers it; an inherited limit lowers it again.
export function resolveResearchBudget(input: {
  tier?: ResearchBudgetTier;
  requested?: Partial<ResearchBudget>;
  inherited?: Partial<ResearchBudget>;
}): ResearchBudget {
  const tier = input.tier ?? "standard";
  return clampBudget(
    clampBudget(RESEARCH_BUDGET_CEILINGS[tier], input.requested),
    input.inherited,
  );
}

export type ResearchMode = "off" | "explorer" | "researcher";

// Avoid routine research for local facts: ordinary tools answer them.
export function selectResearchMode(input: {
  localFact: boolean;
  crossFile?: boolean;
  external?: boolean;
  budgetAvailable?: boolean;
}): { mode: ResearchMode; reason: string } {
  if (input.localFact && input.external !== true) {
    return {
      mode: "off",
      reason: "a local fact is answered by the ordinary read/search tools",
    };
  }
  if (input.external === true) {
    if (input.budgetAvailable === false) {
      return {
        mode: "off",
        reason: "no research budget remains; answer locally and record the unknown",
      };
    }
    return {
      mode: "researcher",
      reason: "the question needs external sources or evidence",
    };
  }
  return {
    mode: "explorer",
    reason:
      input.crossFile === true
        ? "the question spans several local files"
        : "focused local exploration is cheaper than full research",
  };
}

export interface ResearchIssue {
  code: string;
  detail: string;
  critical: boolean;
}

export type ResearchAssessmentDecision =
  | "accept"
  | "accept-partial"
  | "refine"
  | "reject";

export interface ResearchAssessment {
  decision: ResearchAssessmentDecision;
  rationale: string;
  issues: ResearchIssue[];
  // Unknowns that stay unresolved regardless of the decision.
  unresolved: string[];
  budgetRemaining: ResearchBudget;
  refinedQuestion?: string;
  requiredLocalValidation: string[];
}

function remainingBudget(
  budget: ResearchBudget,
  used: Partial<ResearchBudget> | undefined,
): ResearchBudget {
  const rest = (key: keyof ResearchBudget): number =>
    Math.max(0, budget[key] - (used?.[key] ?? 0));
  return {
    calls: rest("calls"),
    retrievals: rest("retrievals"),
    tokens: rest("tokens"),
    costUsd: rest("costUsd"),
    ms: rest("ms"),
  };
}

const CONFIDENT_PROSE =
  /\b(definitely|always|never|proves?|guaranteed|obviously|certainly)\b/i;

// Mechanical validation of the report material before the Director decides.
// It never approves implementation and never replaces the project's tests.
export function assessResearchReport(input: {
  report: ResearcherReport;
  registry: ResearchRegistry;
  budget: ResearchBudget;
  used?: Partial<ResearchBudget>;
  currentSdkVersion?: string;
  requiredValidation?: string[];
}): ResearchAssessment {
  const issues: ResearchIssue[] = [];
  const report = input.report;
  for (const citation of report.citations) {
    const target = /^src-[0-9a-f]{12}$/.test(citation)
      ? { sourceId: citation }
      : { url: citation.split(/\s+/)[0] ?? "" };
    const validated = validateResearchCitation(input.registry, target);
    if (!validated.ok) {
      issues.push({
        code:
          validated.code === "forged" ? "forged-citation" : "fabricated-citation",
        detail: `${citation}: ${validated.reason}`,
        critical: true,
      });
    }
  }
  // Evidence attached to an individual finding is provenance too. Checking
  // only the report-level Citations section would let a fabricated source
  // slide through when a caller disables domain ingestion.
  for (const finding of report.findings) {
    for (const evidence of finding.evidence) {
      const value = String(evidence ?? "").trim();
      const target = /^src-[0-9a-f]{12}(?:\s|$)/.test(value)
        ? { sourceId: value.split(/\s+/)[0] }
        : /^https?:\/\//i.test(value)
          ? { url: value.split(/\s+/)[0] }
          : undefined;
      if (!target) continue;
      const validated = validateResearchCitation(input.registry, target);
      if (!validated.ok) {
        issues.push({
          code: validated.code === "forged" ? "forged-citation" : "fabricated-citation",
          detail: `${finding.claim}: ${validated.reason}`,
          critical: true,
        });
      }
    }
  }
  for (const finding of report.findings) {
    if (finding.evidence.length === 0) {
      issues.push({
        code: "unsupported-claim",
        detail: finding.claim,
        critical: true,
      });
      continue;
    }
    if (
      finding.confidence === "high" &&
      finding.evidence.length < 2 &&
      CONFIDENT_PROSE.test(finding.claim)
    ) {
      issues.push({
        code: "persuasive-unsupported",
        detail: finding.claim,
        critical: false,
      });
    }
  }
  // Version conflicts: one canonical URL observed with different content.
  const byUrl = new Map<string, Set<string>>();
  for (const source of input.registry.sources) {
    const digests = byUrl.get(source.url) ?? new Set<string>();
    digests.add(source.contentDigest);
    byUrl.set(source.url, digests);
  }
  for (const [url, digests] of byUrl) {
    if (digests.size > 1) {
      issues.push({
        code: "version-conflict",
        detail: `${url} has ${digests.size} observed versions; decide which applies`,
        critical: true,
      });
    }
  }
  // Duplicate mirrors: same content under different URLs is not extra evidence.
  const byDigest = new Map<string, Set<string>>();
  for (const source of input.registry.sources) {
    const urls = byDigest.get(source.contentDigest) ?? new Set<string>();
    urls.add(source.url);
    byDigest.set(source.contentDigest, urls);
  }
  for (const [digest, urls] of byDigest) {
    if (urls.size > 1) {
      issues.push({
        code: "duplicate-source",
        detail: `${urls.size} mirrors share content ${digest.slice(0, 12)}; count it once`,
        critical: false,
      });
    }
  }
  for (const reference of input.registry.references) {
    if (reference.kind !== "inaccessible") continue;
    issues.push({
      code: "inaccessible-evidence",
      detail: `${reference.text}${reference.reason ? ` (${reference.reason})` : ""}`,
      critical: false,
    });
  }
  if (
    input.currentSdkVersion !== undefined &&
    input.registry.sources.some(
      (source) =>
        source.version !== undefined &&
        source.version !== input.currentSdkVersion,
    )
  ) {
    issues.push({
      code: "outdated-guidance",
      detail: `a source describes a different SDK; recheck against ${input.currentSdkVersion}`,
      critical: true,
    });
  }
  const remaining = remainingBudget(input.budget, input.used);
  const unresolved = [...report.uncertainties];
  const critical = issues.filter((issue) => issue.critical);
  const canRefine = remaining.calls > 0 && remaining.ms > 0;
  const decision: ResearchAssessmentDecision =
    critical.length > 0
      ? canRefine
        ? "refine"
        : "reject"
      : issues.length > 0 || unresolved.length > 0
        ? "accept-partial"
        : "accept";
  const rationale =
    decision === "accept"
      ? "every material claim cites verified evidence and no critical unknown remains"
      : decision === "accept-partial"
        ? "the evidence is verified, but noncritical gaps or unknowns remain; partial coverage is accepted with them unresolved"
        : decision === "refine"
          ? `critical issues remain and ${remaining.calls} call(s) of budget are available for one targeted refinement`
          : "critical issues remain and no research budget is left";
  const refinedQuestion =
    decision === "refine"
      ? `Resolve these before answering again: ${critical
          .map((issue) => `${issue.code} (${issue.detail})`)
          .join("; ")}. Reuse the existing sources where they are still current.`
      : undefined;
  return {
    decision,
    rationale,
    issues,
    unresolved,
    budgetRemaining: remaining,
    ...(refinedQuestion === undefined ? {} : { refinedQuestion }),
    requiredLocalValidation: [
      ...(input.requiredValidation ?? []),
      "the implementation's actual project tests must still prove the result",
    ],
  };
}

// The Director's independent decision over a mechanical assessment. It never
// approves implementation: a refinement is another bounded research round.
export function directorResearchDecision(input: {
  assessment: ResearchAssessment;
  director: {
    accept?: boolean;
    requestRefinement?: string;
    reject?: boolean;
    partialCoverageRationale?: string;
  };
}): {
  decision: ResearchAssessmentDecision;
  rationale: string;
  keepsCriticalUnknowns: boolean;
} {
  const { assessment, director } = input;
  if (director.reject === true) {
    return {
      decision: "reject",
      rationale:
        director.partialCoverageRationale ??
        "the Director rejected the report; no conclusion is adopted",
      keepsCriticalUnknowns: true,
    };
  }
  if (director.requestRefinement !== undefined) {
    const hasBudget =
      assessment.budgetRemaining.calls > 0 && assessment.budgetRemaining.ms > 0;
    return {
      decision: hasBudget ? "refine" : "reject",
      rationale: hasBudget
        ? `the Director asked for a refinement: ${director.requestRefinement.slice(0, 200)}`
        : "a refinement was requested but no research budget remains",
      keepsCriticalUnknowns: true,
    };
  }
  if (
    assessment.decision === "accept-partial" &&
    director.accept === true &&
    director.partialCoverageRationale !== undefined
  ) {
    return {
      decision: "accept-partial",
      rationale: director.partialCoverageRationale.slice(0, 300),
      keepsCriticalUnknowns: true,
    };
  }
  if (director.accept === true && assessment.decision !== "reject") {
    return {
      decision: assessment.decision === "accept" ? "accept" : "accept-partial",
      rationale: assessment.rationale,
      keepsCriticalUnknowns: assessment.unresolved.length > 0,
    };
  }
  return {
    decision: "refine",
    rationale: "the Director has not accepted the report yet",
    keepsCriticalUnknowns: true,
  };
}
