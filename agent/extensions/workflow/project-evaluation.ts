// Workflow Extension - integrated project evaluation and corrective work.
//
// Green local rows are not delivery. The explicit evaluation state maps the
// goal criteria to evidence on the INTEGRATED candidate, keeps unknown,
// unsupported, waived, failed and verified outcomes apart, and turns a
// confirmed gap into bounded corrective work with deduplication, a recovery
// budget and oscillation detection. A skipped milestone, a research report or
// a helper-only pass is never proof.
import { createHash } from "node:crypto";

export const PROJECT_EVALUATION_VERSION = 1 as const;

export type EvaluationOutcome =
  | "verified"
  | "failed"
  | "unknown"
  | "unsupported"
  | "waived";

export interface EvaluationCandidate {
  projectRevision: number;
  workspace: string;
  candidateDigest: string;
}

export interface EvaluationCriterion {
  id: string;
  text: string;
  source: "user" | "host" | "plan";
  check?: { kind: "command" | "path" | "coverage" | "journey"; detail?: string };
}

export type EvidenceOrigin =
  | "integrated-check"
  | "row-check"
  | "director-judgment"
  | "research-report"
  | "helper-test"
  | "milestone-skip";

export interface EvaluationEvidence {
  criterionId: string;
  outcome: EvaluationOutcome;
  detail?: string;
  evidence: string[];
  at: number;
  origin: EvidenceOrigin;
  candidate: EvaluationCandidate;
  waiver?: { reason: string; by: string };
}

export interface ProjectEvaluation {
  version: typeof PROJECT_EVALUATION_VERSION;
  candidate: EvaluationCandidate;
  at: number;
  state: "evaluating" | "complete" | "incomplete" | "blocked";
  criteria: EvaluationCriterion[];
  evidence: EvaluationEvidence[];
  outcomes: Record<string, EvaluationOutcome>;
  summary: {
    verified: number;
    failed: number;
    unknown: number;
    unsupported: number;
    waived: number;
  };
  gaps: Array<{ criterionId: string; outcome: EvaluationOutcome; text: string }>;
}

function bounded(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function sameCandidate(a: EvaluationCandidate, b: EvaluationCandidate): boolean {
  return (
    a.projectRevision === b.projectRevision &&
    a.workspace === b.workspace &&
    a.candidateDigest === b.candidateDigest
  );
}

// Proof-like origins only: a skipped milestone, a research report or a
// helper-only pass can never establish a criterion.
function originCanProve(
  origin: EvidenceOrigin,
  criterion: EvaluationCriterion,
): boolean {
  if (origin === "research-report" || origin === "milestone-skip") return false;
  if (origin === "helper-test") return false;
  if (criterion.check !== undefined) {
    // An integrated journey check is proved only by host-observed integrated
    // evidence on the same candidate; a green component row cannot satisfy it.
    if (criterion.check.kind === "journey") {
      return origin === "integrated-check";
    }
    return origin === "integrated-check" || origin === "row-check";
  }
  return origin === "integrated-check" || origin === "director-judgment";
}

const WORST: readonly EvaluationOutcome[] = [
  "failed",
  "unknown",
  "unsupported",
  "waived",
  "verified",
];

export function evaluateProject(input: {
  candidate: EvaluationCandidate;
  criteria: readonly EvaluationCriterion[];
  evidence: readonly EvaluationEvidence[];
  at?: number;
}): ProjectEvaluation {
  const at = input.at ?? Date.now();
  const outcomes: Record<string, EvaluationOutcome> = {};
  const gaps: ProjectEvaluation["gaps"] = [];
  for (const criterion of input.criteria) {
    const current = input.evidence.filter(
      (entry) =>
        entry.criterionId === criterion.id &&
        sameCandidate(entry.candidate, input.candidate) &&
        originCanProve(entry.origin, criterion),
    );
    let outcome: EvaluationOutcome;
    if (current.length === 0) {
      outcome = "unknown";
    } else {
      outcome = WORST.find((candidate) =>
        current.some((entry) => entry.outcome === candidate),
      )!;
      const waived = current.find((entry) => entry.outcome === "waived");
      if (outcome === "waived" && !waived?.waiver?.reason) {
        outcome = "unknown";
      }
    }
    outcomes[criterion.id] = outcome;
    if (outcome === "failed" || outcome === "unknown" || outcome === "unsupported") {
      gaps.push({ criterionId: criterion.id, outcome, text: criterion.text });
    }
  }
  if (input.criteria.length === 0) {
    gaps.push({
      criterionId: "criteria",
      outcome: "unknown",
      text: "no acceptance criteria were declared; delivery cannot be proved",
    });
  }
  const summary = {
    verified: 0,
    failed: 0,
    unknown: 0,
    unsupported: 0,
    waived: 0,
  };
  for (const outcome of Object.values(outcomes)) summary[outcome] += 1;
  return {
    version: PROJECT_EVALUATION_VERSION,
    candidate: input.candidate,
    at,
    state: gaps.length === 0 ? "complete" : "incomplete",
    criteria: [...input.criteria],
    evidence: [...input.evidence],
    outcomes,
    summary,
    gaps,
  };
}

// ── Corrective work ───────────────────────────────────────────────

export interface CorrectiveHistoryEntry {
  fingerprint: string;
  milestoneRef?: string;
  at: number;
  outcome: "attempted" | "resolved";
}

export function correctiveFingerprint(text: string): string {
  return createHash("sha256")
    .update(bounded(text, 500).toLowerCase())
    .digest("hex")
    .slice(0, 16);
}

// Decide what one gap becomes. It never expands the product silently: the
// milestone text is the gap itself, and repeated or oscillating findings stop
// with an explanation instead of an infinite roadmap.
export function planCorrectiveWork(input: {
  gapText: string;
  history: readonly CorrectiveHistoryEntry[];
  recoveryBudget?: number;
}): {
  action: "add" | "dedupe" | "stop";
  fingerprint: string;
  milestoneText?: string;
  reason: string;
} {
  const budget = Math.max(1, input.recoveryBudget ?? 3);
  const fingerprint = correctiveFingerprint(input.gapText);
  const matching = input.history.filter(
    (entry) => entry.fingerprint === fingerprint,
  );
  if (matching.some((entry) => entry.outcome === "resolved")) {
    return {
      action: "dedupe",
      fingerprint,
      reason: "this finding was already resolved; no new milestone is added",
    };
  }
  if (matching.length >= budget) {
    return {
      action: "stop",
      fingerprint,
      reason: `the same finding was attempted ${matching.length} times without resolving; a human decision or a different approach is required`,
    };
  }
  const recent = input.history.slice(-4).map((entry) => entry.fingerprint);
  if (
    recent.length === 4 &&
    recent[0] === recent[2] &&
    recent[1] === recent[3] &&
    recent[0] !== recent[1]
  ) {
    return {
      action: "stop",
      fingerprint,
      reason:
        "corrective work is oscillating between two findings; stop and explain instead of looping",
    };
  }
  return {
    action: "add",
    fingerprint,
    milestoneText: `Corrective: ${bounded(input.gapText, 300)}`,
    reason:
      "a confirmed gap becomes one bounded corrective milestone rechecked through the native loop",
  };
}

// ── Integrated journey ───────────────────────────────────────────

export interface JourneyCheck {
  name: string;
  kind: "frontend" | "backend" | "integrated" | "compatibility" | "policy" | "performance";
  passed: boolean;
  evidence?: string[];
}

// A journey passes only when every integrated check passes: separate green
// component tests cannot mask a failing integrated journey.
export function evaluateJourney(
  checks: readonly JourneyCheck[],
): { verdict: "pass" | "fail"; failing: string[]; reason: string } {
  const failing = checks
    .filter((check) => !check.passed)
    .map((check) => `${check.kind}:${check.name}`);
  const hasIntegrated = checks.some((check) => check.kind === "integrated");
  if (!hasIntegrated) {
    return {
      verdict: "fail",
      failing,
      reason: "no integrated journey check exists; component tests alone prove nothing",
    };
  }
  if (failing.length > 0) {
    return {
      verdict: "fail",
      failing,
      reason: `the integrated candidate fails: ${failing.join(", ")}`,
    };
  }
  return { verdict: "pass", failing: [], reason: "every integrated check passed" };
}

// ── Delivery report ──────────────────────────────────────────────

export function deliveryReport(evaluation: ProjectEvaluation): string {
  const lines = [
    `Project evaluation (${evaluation.state}) for candidate ${evaluation.candidate.candidateDigest.slice(0, 12)} at project revision ${evaluation.candidate.projectRevision}:`,
    `${evaluation.summary.verified} verified, ${evaluation.summary.failed} failed, ${evaluation.summary.unknown} unknown, ${evaluation.summary.unsupported} unsupported, ${evaluation.summary.waived} waived.`,
  ];
  if (evaluation.gaps.length > 0) {
    lines.push(
      "Remaining gaps:",
      ...evaluation.gaps
        .slice(0, 12)
        .map((gap) => `- [${gap.outcome}] ${gap.criterionId}: ${gap.text}`),
    );
  }
  lines.push(
    evaluation.state === "complete"
      ? "Delivery is supported by current integrated evidence."
      : "Delivery is NOT established: the gaps above need corrective work or an explicit human decision.",
  );
  return lines.join("\n");
}

// ── Future AppPilot feedback contract ────────────────────────────

export const APP_PILOT_FEEDBACK_CONTRACT = {
  version: 1 as const,
  future: true as const,
  direction: "AppPilot -> Director",
  fields: [
    "persona",
    "journey",
    "steps",
    "expected",
    "actual",
    "severity",
    "evidenceRefs",
    "uncertainty",
  ] as const,
  authority:
    "feedback only: it is never an approval, a permission or a substitute for deterministic checks",
} as const;

export function appPilotFeedbackContract(): typeof APP_PILOT_FEEDBACK_CONTRACT {
  return APP_PILOT_FEEDBACK_CONTRACT;
}


/** Restore one persisted project evaluation fail-closed (bounded shape). */
export function restoreProjectEvaluation(raw: unknown): ProjectEvaluation | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (value.version !== PROJECT_EVALUATION_VERSION) return undefined;
  if (!value.candidate || typeof value.candidate !== "object") return undefined;
  const candidate = value.candidate as Record<string, unknown>;
  if (
    typeof candidate.projectRevision !== "number" ||
    typeof candidate.workspace !== "string" ||
    typeof candidate.candidateDigest !== "string"
  ) {
    return undefined;
  }
  if (
    value.state !== "evaluating" &&
    value.state !== "complete" &&
    value.state !== "incomplete" &&
    value.state !== "blocked"
  ) {
    return undefined;
  }
  if (!Array.isArray(value.criteria) || !Array.isArray(value.evidence)) return undefined;
  if (!value.outcomes || typeof value.outcomes !== "object") return undefined;
  if (!value.summary || typeof value.summary !== "object") return undefined;
  if (!Array.isArray(value.gaps)) return undefined;
  return {
    version: PROJECT_EVALUATION_VERSION,
    candidate: {
      projectRevision: candidate.projectRevision,
      workspace: candidate.workspace,
      candidateDigest: candidate.candidateDigest,
    },
    at: typeof value.at === "number" ? value.at : 0,
    state: value.state,
    criteria: value.criteria as EvaluationCriterion[],
    evidence: value.evidence as EvaluationEvidence[],
    outcomes: value.outcomes as Record<string, EvaluationOutcome>,
    summary: value.summary as ProjectEvaluation["summary"],
    gaps: value.gaps as ProjectEvaluation["gaps"],
  };
}
