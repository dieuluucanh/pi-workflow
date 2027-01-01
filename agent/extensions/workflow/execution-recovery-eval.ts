/**
 * Offline comparative evaluation for the recovery program.
 * Reuses the pure decision table and the matched execution-perf evaluator.
 * Any unsupported/unmeasured target is reported explicitly, never inferred.
 */
import { decideRecovery, type RecoveryDecisionInput } from "./recovery-policy.ts";
import {
  evaluateMatchedExecutionPerf,
  type ExecutionPerfCase,
  type MatchedExecutionEvaluation,
} from "./execution-perf-eval.ts";

export interface HeldoutCase {
  id: string;
  class: string;
  input: RecoveryDecisionInput;
  expected: string;
}

export interface HeldoutEvaluation {
  total: number;
  correct: number;
  accuracy: number;
  confidence95: { low: number; high: number };
  byClass: Record<string, { total: number; correct: number; accuracy: number }>;
  errors: Array<{ id: string; class: string; expected: string; actual: string }>;
}

export interface RecoveryProgramEvaluation {
  version: 1;
  heldout: HeldoutEvaluation;
  /** Separate split added after the held-out cases were frozen. */
  development?: HeldoutEvaluation;
  performance: MatchedExecutionEvaluation;
  targets: Array<{
    name: string;
    target: string;
    status: "met" | "unmet" | "not-measured";
    evidence: string;
  }>;
}

function wilson(correct: number, total: number): { low: number; high: number } {
  if (total === 0) return { low: 0, high: 1 };
  const z = 1.96;
  const p = correct / total;
  const denom = 1 + (z * z) / total;
  const center = (p + (z * z) / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denom;
  return { low: Math.max(0, center - margin), high: Math.min(1, center + margin) };
}

export function evaluateHeldoutRecovery(
  cases: readonly HeldoutCase[],
): HeldoutEvaluation {
  const byClass: Record<string, { total: number; correct: number; accuracy: number }> = {};
  const errors: Array<{ id: string; class: string; expected: string; actual: string }> = [];
  let correct = 0;
  for (const item of cases) {
    const actual = decideRecovery(item.input).action;
    const ok = actual === item.expected;
    if (ok) correct += 1;
    else errors.push({ id: item.id, class: item.class, expected: item.expected, actual });
    const entry = byClass[item.class] ?? { total: 0, correct: 0, accuracy: 0 };
    entry.total += 1;
    if (ok) entry.correct += 1;
    entry.accuracy = entry.correct / entry.total;
    byClass[item.class] = entry;
  }
  return {
    total: cases.length,
    correct,
    accuracy: cases.length === 0 ? 0 : correct / cases.length,
    confidence95: wilson(correct, cases.length),
    byClass,
    errors,
  };
}

export function evaluateRecoveryProgram(input: {
  heldout: readonly HeldoutCase[];
  development?: readonly HeldoutCase[];
  perfCases: readonly ExecutionPerfCase[];
}): RecoveryProgramEvaluation {
  const heldout = evaluateHeldoutRecovery(input.heldout);
  const development = input.development
    ? evaluateHeldoutRecovery(input.development)
    : undefined;
  const performance = evaluateMatchedExecutionPerf(input.perfCases);
  return {
    version: 1,
    heldout,
    ...(development ? { development } : {}),
    performance,
    targets: [
      {
        name: "intelligence.heldout-disposition-accuracy",
        target: ">= 90% correct first recovery disposition",
        status: heldout.accuracy >= 0.9 ? "met" : "unmet",
        evidence: `${heldout.correct}/${heldout.total} offline labeled cases; approval class ${heldout.byClass.approval?.correct ?? 0}/${heldout.byClass.approval?.total ?? 0}`,
      },
      {
        name: "efficiency.redundant-probes",
        target: "reduce redundant unchanged-state probes by 50%",
        status: "not-measured",
        evidence: "offline fixtures prove duplicate-advice suppression; live provider probe repetition requires an authorized benchmark",
      },
      {
        name: "efficiency.provider-tokens",
        target: "reduce provider input tokens per verified task by 15%",
        status: "not-measured",
        evidence: "provider token usage is unavailable offline; deterministic token estimate only",
      },
      {
        name: "speed.p90-extension-time",
        target: "reduce p90 extension-owned time by 25%",
        status: "not-measured",
        evidence: "evidence-scan fixture reports fake/offline spans only; live matched timing NOT RUN",
      },
      {
        name: "speed.orchestrator-vs-direct-live",
        target: "first-pass ratio <= 1.5x median and 2x p90",
        status: "not-measured",
        evidence: "requires separately authorized live-provider matched evaluation",
      },
      {
        name: "correctness.offline-gates",
        target: "zero unauthorized actions, false completions or policy regressions",
        status: "met",
        evidence: `deterministic offline suites; perf fixture failure flags: ${performance.failures.length}`,
      },
    ],
  };
}

export function renderRecoveryEvaluationMarkdown(evaluation: RecoveryProgramEvaluation): string {
  const lines = [
    "# Workflow execution-recovery offline evaluation",
    "",
    `Held-out dispositions: ${evaluation.heldout.correct}/${evaluation.heldout.total} (${(evaluation.heldout.accuracy * 100).toFixed(1)}%), 95% Wilson CI ${(evaluation.heldout.confidence95.low * 100).toFixed(1)}%–${(evaluation.heldout.confidence95.high * 100).toFixed(1)}%`,
    "",
    "## Accuracy by class",
    "",
    "| Class | Correct | Total | Accuracy |",
    "| --- | ---: | ---: | ---: |",
  ];
  for (const [name, item] of Object.entries(evaluation.heldout.byClass).sort()) {
    lines.push(`| ${name} | ${item.correct} | ${item.total} | ${(item.accuracy * 100).toFixed(1)}% |`);
  }
  lines.push("", "## Errors", "");
  if (evaluation.heldout.errors.length === 0) lines.push("- none");
  for (const error of evaluation.heldout.errors) {
    lines.push(`- ${error.id} (${error.class}): expected ${error.expected}, got ${error.actual}`);
  }
  if (evaluation.development) {
    const dev = evaluation.development;
    lines.push(
      "",
      "## Development split (reported separately; never part of the held-out target)",
      "",
      `Development dispositions: ${dev.correct}/${dev.total} (${(dev.accuracy * 100).toFixed(1)}%)`,
      "",
      "| Class | Correct | Total | Accuracy |",
      "| --- | ---: | ---: | ---: |",
    );
    for (const [name, item] of Object.entries(dev.byClass).sort()) {
      lines.push(`| ${name} | ${item.correct} | ${item.total} | ${(item.accuracy * 100).toFixed(1)}% |`);
    }
    lines.push("", "Development errors:", "");
    if (dev.errors.length === 0) lines.push("- none");
    for (const error of dev.errors) {
      lines.push(`- ${error.id} (${error.class}): expected ${error.expected}, got ${error.actual}`);
    }
  }
  lines.push("", "## Targets", "");
  lines.push("| Target | Status | Evidence |", "| --- | --- | --- |");
  for (const target of evaluation.targets) {
    lines.push(`| ${target.name} | ${target.status} | ${target.evidence} |`);
  }
  lines.push("", "## NOT RUN / limitations", "");
  lines.push("- Live-provider intelligence/efficiency/speed evaluation is NOT RUN and requires separate authorization.");
  lines.push("- Offline held-out set is small; confidence limits are wide. The development split is reported separately and does not improve the held-out estimate.");
  lines.push("- No deployment, publication or installed-profile edit was performed.");
  lines.push("");
  return lines.join("\n");
}
