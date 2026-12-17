/**
 * Workflow Extension — deterministic Orchestrator performance aggregation.
 *
 * This module owns NO IO: it takes a validated recorder document and returns a
 * stable evaluation object plus its markdown rendering. The CLI wrapper
 * (`scripts/eval-orchestrator-performance.mjs`) owns argv, files and exit
 * codes, exactly like the other offline evidence tool in this repo.
 *
 * Honesty rules:
 *   - a missing duration stays `null` (unknown), never `0`;
 *   - real, fake and unavailable clocks are reported separately, never pooled;
 *   - wall-clock intervals are labelled as observed spans, never as proven
 *     provider compute;
 *   - the evaluation contains no timestamps, so the same document always
 *     produces byte-identical output.
 */

import {
  ORCHESTRATOR_PERF_VERSION,
  type PerfDocument,
  type PerfEvent,
  type PerfOutcome,
  type PerfPhase,
  type PerfReason,
} from "./orchestrator-perf.ts";

/** Fixed phase order: the export and aggregate never depend on map order. */
export const PERF_PHASES: readonly PerfPhase[] = [
  "child.dispatch",
  "child.initial",
  "child.repair",
  "child.retry",
  "child.bootstrap",
  "child.report",
  "child.first-effect",
  "child.first-check",
  "provider.request",
  "provider.retry",
  "provider.backoff",
  "tool.call",
  "check.required",
  "check.repeat",
  "evidence.git",
  "evidence.checkpoint",
  "snapshot.serialize",
  "snapshot.append",
  "snapshot.restore",
  "stats.read",
  "parent.wake",
  "parent.action",
  "parent.accept",
  "parent.commit",
  "operator.wait",
  "run.outcome",
  "direct.startup",
  "direct.continuation",
  "input.first-action",
  "shell.admission",
  "fingerprint.before",
  "fingerprint.after",
  "evidence.scan",
  "evidence.apply",
  "projection",
  "report.parent-action",
  "settle.visible-decision",
  "decision.resume",
];

export const PERF_REASONS: readonly PerfReason[] = [
  "budget",
  "timeout",
  "cap",
  "policy",
  "unsupported",
  "stale",
  "no-progress",
  "paused",
  "aborted",
  "provider-error",
  "tool-error",
  "check-failed",
  "check-masked",
  "unchanged-state",
  "unknown",
];

export const PERF_OUTCOMES: readonly PerfOutcome[] = [
  "ok",
  "failed",
  "timeout",
  "cancelled",
  "unknown",
];

/** The report's stage grouping. Every phase belongs to exactly one stage. */
export const PERF_STAGES: Readonly<Record<string, readonly PerfPhase[]>> = {
  dispatch: ["child.dispatch", "child.initial", "child.retry"],
  repair: ["child.repair"],
  bootstrap: ["child.bootstrap"],
  report: ["child.report"],
  checks: ["check.required", "check.repeat", "child.first-check"],
  effects: ["child.first-effect"],
  provider: ["provider.request", "provider.retry", "provider.backoff"],
  tools: ["tool.call"],
  evidence: ["evidence.git", "evidence.checkpoint"],
  snapshots: [
    "snapshot.serialize",
    "snapshot.append",
    "snapshot.restore",
  ],
  stats: ["stats.read"],
  parent: ["parent.wake", "parent.action", "parent.accept", "parent.commit"],
  waits: ["operator.wait"],
  outcome: ["run.outcome"],
  execution: [
    "direct.startup",
    "direct.continuation",
    "input.first-action",
    "shell.admission",
    "fingerprint.before",
    "fingerprint.after",
    "evidence.scan",
    "evidence.apply",
    "projection",
    "report.parent-action",
    "settle.visible-decision",
    "decision.resume",
  ],
};

export interface PerfPhaseAggregate {
  phase: PerfPhase;
  count: number;
  /** Events whose `ms` is a real number. */
  known: number;
  /** Events whose `ms` is null. */
  unknown: number;
  totalMs: number | null;
  exclusiveMs: number | null;
  p50Ms: number | null;
  p90Ms: number | null;
  bytes: number | null;
}

export interface PerfStageAggregate {
  stage: string;
  count: number;
  known: number;
  unknown: number;
  exclusiveMs: number | null;
}

export interface PerfDivergence {
  scope: "stage" | "phase";
  name: string;
  field: "count" | "totalMs" | "exclusiveMs" | "known" | "unknown";
  current: number | null;
  baseline: number | null;
}

export interface PerfEvaluation {
  version: typeof ORCHESTRATOR_PERF_VERSION;
  clockKind: PerfDocument["clockKind"];
  enabled: boolean;
  totals: {
    events: number;
    dropped: number;
    open: number;
    unknownDuration: number;
  };
  phases: PerfPhaseAggregate[];
  stages: PerfStageAggregate[];
  outcomes: Record<string, number>;
  reasons: Record<string, number>;
  /** Union of overlapping child dispatch/repair/retry intervals; null when unknown. */
  activeChildIntervals: { count: number; ms: number | null };
  /** run.outcome events with an `ok` outcome. */
  firstPassSuccess: number;
  /** `check.repeat` events: a repeated check in an unchanged state. */
  repeatedCheckSignatures: number;
  dataQuality: string[];
}

function percentile(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(fraction * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

function sumKnown(values: readonly (number | null)[]): number | null {
  let total = 0;
  let known = 0;
  for (const value of values) {
    if (value === null) continue;
    total += value;
    known += 1;
  }
  return known === 0 ? null : total;
}

function aggregatePhase(
  phase: PerfPhase,
  events: readonly PerfEvent[],
): PerfPhaseAggregate | null {
  const matching = events.filter((event) => event.phase === phase);
  if (matching.length === 0) return null;
  const knownValues = matching
    .map((event) => event.ms)
    .filter((value): value is number => value !== null);
  return {
    phase,
    count: matching.length,
    known: knownValues.length,
    unknown: matching.length - knownValues.length,
    totalMs: sumKnown(matching.map((event) => event.ms)),
    exclusiveMs: sumKnown(matching.map((event) => event.exclusiveMs)),
    p50Ms: percentile(knownValues, 0.5),
    p90Ms: percentile(knownValues, 0.9),
    bytes: sumKnown(matching.map((event) => event.bytes ?? null)),
  };
}

function countBy<T extends string>(
  events: readonly PerfEvent[],
  keys: readonly T[],
  pick: (event: PerfEvent) => string | undefined,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of keys) counts[key] = 0;
  for (const event of events) {
    const key = pick(event);
    if (key !== undefined && key in counts) counts[key] += 1;
  }
  return counts;
}

export function evaluatePerfDocument(document: PerfDocument): PerfEvaluation {
  const events = document.events;
  const phases = PERF_PHASES.map((phase) =>
    aggregatePhase(phase, events),
  ).filter((value): value is PerfPhaseAggregate => value !== null);

  const stages: PerfStageAggregate[] = [];
  for (const [stage, members] of Object.entries(PERF_STAGES)) {
    const matching = events.filter((event) => members.includes(event.phase));
    if (matching.length === 0) continue;
    const knownValues = matching
      .map((event) => event.exclusiveMs)
      .filter((value): value is number => value !== null);
    stages.push({
      stage,
      count: matching.length,
      known: knownValues.length,
      unknown: matching.length - knownValues.length,
      exclusiveMs: sumKnown(knownValues),
    });
  }

  const childPhases: readonly PerfPhase[] = [
    "child.initial",
    "child.repair",
    "child.retry",
  ];
  const childEvents = events.filter((event) =>
    childPhases.includes(event.phase),
  );
  const childIntervals = childEvents.map((event) => ({
    start: event.startedAt,
    end: event.endedAt,
    ms: event.ms,
  }));
  let childMs: number | null = null;
  if (childIntervals.length > 0) {
    if (
      childIntervals.some(
        (span) =>
          span.ms === null ||
          span.start === null ||
          span.end === null ||
          span.end < span.start,
      )
    ) {
      childMs = null;
    } else {
      const sorted = childIntervals
        .map((span) => ({ start: span.start as number, end: span.end as number }))
        .sort((a, b) => a.start - b.start || a.end - b.end);
      let total = 0;
      let currentStart = sorted[0]!.start;
      let currentEnd = sorted[0]!.end;
      for (const span of sorted.slice(1)) {
        if (span.start <= currentEnd) {
          currentEnd = Math.max(currentEnd, span.end);
        } else {
          total += currentEnd - currentStart;
          currentStart = span.start;
          currentEnd = span.end;
        }
      }
      total += currentEnd - currentStart;
      childMs = Math.max(0, total);
    }
  }

  const unknownDuration = events.filter((event) => event.ms === null).length;
  const dataQuality: string[] = [];
  if (document.clockKind === "unavailable") {
    dataQuality.push(
      "clock unavailable: durations are unknown and every ms total is null",
    );
  }
  if (document.clockKind === "fake") {
    dataQuality.push(
      "fake clock: durations are deterministic test values, not wall clock",
    );
  }
  if (document.dropped > 0) {
    dataQuality.push(
      `${document.dropped} event(s) were refused by the recorder capacity bound; the export is a prefix`,
    );
  }
  if (document.open > 0) {
    dataQuality.push(
      `${document.open} span(s) never ended; their exclusive time is unknown`,
    );
  }
  if (unknownDuration > 0) {
    dataQuality.push(
      `${unknownDuration} event(s) have an unknown duration and are excluded from ms totals, never counted as zero`,
    );
  }
  if (events.length === 0) dataQuality.push("the document contains no events");
  dataQuality.push(
    "observed spans are wall-clock intervals, not proven provider compute",
  );

  return {
    version: ORCHESTRATOR_PERF_VERSION,
    clockKind: document.clockKind,
    enabled: document.enabled,
    totals: {
      events: events.length,
      dropped: document.dropped,
      open: document.open,
      unknownDuration,
    },
    phases,
    stages,
    outcomes: countBy(events, PERF_OUTCOMES, (event) => event.outcome),
    reasons: countBy(events, PERF_REASONS, (event) => event.reason),
    activeChildIntervals: { count: childEvents.length, ms: childMs },
    firstPassSuccess: events.filter(
      (event) => event.phase === "run.outcome" && event.outcome === "ok",
    ).length,
    repeatedCheckSignatures: events.filter(
      (event) => event.phase === "check.repeat",
    ).length,
    dataQuality,
  };
}

function formatMs(value: number | null): string {
  return value === null ? "unknown" : `${value} ms`;
}

/** Stable markdown: no timestamps and no source-dependent ordering. */
export function renderPerfMarkdown(
  evaluation: PerfEvaluation,
  label: string,
): string {
  const lines: string[] = [];
  lines.push(`# Orchestrator performance evaluation — ${label}`);
  lines.push("");
  lines.push(
    `Clock: \`${evaluation.clockKind}\` · recorder: ${evaluation.enabled ? "enabled" : "disabled"} · events: ${evaluation.totals.events} · dropped: ${evaluation.totals.dropped} · open: ${evaluation.totals.open}`,
  );
  lines.push("");
  lines.push("## Stages");
  lines.push("");
  lines.push("| Stage | Events | Unknown | Exclusive ms |");
  lines.push("| --- | ---: | ---: | ---: |");
  for (const stage of evaluation.stages) {
    lines.push(
      `| ${stage.stage} | ${stage.count} | ${stage.unknown} | ${formatMs(stage.exclusiveMs)} |`,
    );
  }
  lines.push("");
  lines.push("## Phases");
  lines.push("");
  lines.push("| Phase | Events | p50 | p90 | Exclusive ms | Bytes |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const phase of evaluation.phases) {
    lines.push(
      `| ${phase.phase} | ${phase.count} | ${formatMs(phase.p50Ms)} | ${formatMs(phase.p90Ms)} | ${formatMs(phase.exclusiveMs)} | ${phase.bytes === null ? "unknown" : phase.bytes} |`,
    );
  }
  lines.push("");
  lines.push("## Counts");
  lines.push("");
  lines.push(
    `- active child intervals: ${evaluation.activeChildIntervals.count} (${formatMs(evaluation.activeChildIntervals.ms)})`,
  );
  lines.push(`- first-pass outcomes: ${evaluation.firstPassSuccess}`);
  lines.push(
    `- repeated check signatures in an unchanged state: ${evaluation.repeatedCheckSignatures}`,
  );
  lines.push(
    `- outcomes: ${PERF_OUTCOMES.map((outcome) => `${outcome}=${evaluation.outcomes[outcome] ?? 0}`).join(", ")}`,
  );
  lines.push(
    `- reasons: ${PERF_REASONS.filter((reason) => (evaluation.reasons[reason] ?? 0) > 0)
      .map((reason) => `${reason}=${evaluation.reasons[reason]}`)
      .join(", ") || "none"}`,
  );
  lines.push("");
  lines.push("## Data quality");
  lines.push("");
  for (const note of evaluation.dataQuality) lines.push(`- ${note}`);
  lines.push("");
  lines.push("## NOT RUN");
  lines.push("");
  lines.push(
    "- real-provider latency and quality evidence: requires a separately authorized isolated live run; this offline evaluation never launches a session, SDK or provider.",
  );
  lines.push(
    "- the <= 1.5x median / <= 2x p90 first-pass target: unverified without an adequately powered live evaluation.",
  );
  lines.push("");
  return lines.join("\n");
}

/** Compare two evaluations field by field; empty means identical. */
export function comparePerfEvaluations(
  current: PerfEvaluation,
  baseline: PerfEvaluation,
): PerfDivergence[] {
  const divergences: PerfDivergence[] = [];
  const currentPhases = new Map(current.phases.map((phase) => [phase.phase, phase]));
  const baselinePhases = new Map(
    baseline.phases.map((phase) => [phase.phase, phase]),
  );
  const phaseNames = new Set([
    ...current.phases.map((phase) => phase.phase),
    ...baseline.phases.map((phase) => phase.phase),
  ]);
  for (const name of PERF_PHASES) {
    if (!phaseNames.has(name)) continue;
    const left = currentPhases.get(name);
    const right = baselinePhases.get(name);
    for (const field of ["count", "known", "unknown", "totalMs", "exclusiveMs"] as const) {
      const leftValue = (left?.[field] ?? null) as number | null;
      const rightValue = (right?.[field] ?? null) as number | null;
      if (leftValue !== rightValue) {
        divergences.push({
          scope: "phase",
          name,
          field,
          current: leftValue,
          baseline: rightValue,
        });
      }
    }
  }
  const currentStages = new Map(current.stages.map((stage) => [stage.stage, stage]));
  const baselineStages = new Map(baseline.stages.map((stage) => [stage.stage, stage]));
  for (const [stage, right] of baselineStages) {
    const left = currentStages.get(stage);
    for (const field of ["count", "known", "unknown", "exclusiveMs"] as const) {
      const leftValue = (left?.[field] ?? null) as number | null;
      const rightValue = right[field] as number | null;
      if (leftValue !== rightValue) {
        divergences.push({
          scope: "stage",
          name: stage,
          field,
          current: leftValue,
          baseline: rightValue,
        });
      }
    }
  }
  for (const [stage, left] of currentStages) {
    if (baselineStages.has(stage)) continue;
    divergences.push({
      scope: "stage",
      name: stage,
      field: "count",
      current: left.count,
      baseline: null,
    });
  }
  return divergences;
}
