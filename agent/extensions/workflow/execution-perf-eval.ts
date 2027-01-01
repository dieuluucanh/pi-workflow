/**
 * Workflow Extension — matched Direct Build vs Orchestrator evaluation.
 *
 * Reuses orchestrator-perf-eval.ts (no second telemetry backend). Adds the
 * execution-program questions: matched mode/startup buckets, evidence cost,
 * time to first useful action, time to actionable pause, verified completion
 * and unsuccessful runs kept in the sample.
 */
import {
  importPerfDocument,
  type PerfDocument,
} from "./orchestrator-perf.ts";
import {
  evaluatePerfDocument,
  type PerfEvaluation,
} from "./orchestrator-perf-eval.ts";

export interface ExecutionPerfCase {
  id: string;
  path: "direct-build" | "orchestrator";
  startupTemperature: "cold" | "warm" | "unknown";
  status: "run" | "not-run";
  document: PerfDocument;
}

export interface ExecutionPerfCell {
  path: "direct-build" | "orchestrator";
  startupTemperature: "cold" | "warm" | "unknown";
  runs: number;
  verifiedCompletions: number;
  unsuccessful: number;
  unknownSpans: number;
  firstUsefulActionP50: number | null;
  firstUsefulActionP90: number | null;
  actionablePauseP50: number | null;
  evidenceBytes: number | null;
  evidenceUnknown: number | null;
  parentAcceptanceObserved: number;
  evaluation: PerfEvaluation;
}

export interface MatchedExecutionEvaluation {
  version: 1;
  clockKinds: string[];
  totalRuns: number;
  cells: ExecutionPerfCell[];
  missingSpans: string[];
  failures: string[];
}

function percentile(values: number[], fraction: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(fraction * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

export function evaluateMatchedExecutionPerf(
  cases: readonly ExecutionPerfCase[],
): MatchedExecutionEvaluation {
  const usable = cases.filter((item) => item.status === "run");
  const cells: ExecutionPerfCell[] = [];
  const missingSpans = new Set<string>();
  for (const path of ["direct-build", "orchestrator"] as const) {
    for (const startup of ["cold", "warm", "unknown"] as const) {
      const matching = usable.filter(
        (item) => item.path === path && item.startupTemperature === startup,
      );
      if (matching.length === 0) continue;
      const documents = matching.map((item) => item.document);
      // Aggregate over all matching documents by concatenating their events.
      const combined: PerfDocument = {
        version: documents[0]!.version,
        enabled: true,
        clockKind: documents[0]!.clockKind,
        events: documents.flatMap((doc) => doc.events),
        dropped: documents.reduce((sum, doc) => sum + doc.dropped, 0),
        open: documents.reduce((sum, doc) => sum + doc.open, 0),
      };
      const evaluation = evaluatePerfDocument(combined);
      const firstAction = [];
      const pause = [];
      let evidenceBytes = 0;
      let bytesKnown = false;
      let evidenceUnknown = 0;
      let parentAcceptance = 0;
      for (const doc of documents) {
        for (const event of doc.events) {
          if (event.phase === "input.first-action" && typeof event.ms === "number") {
            firstAction.push(event.ms);
          }
          if (
            (event.phase === "settle.visible-decision" ||
              event.phase === "decision.resume") &&
            typeof event.ms === "number"
          ) {
            pause.push(event.ms);
          }
          if (event.phase === "evidence.scan" || event.phase === "fingerprint.after") {
            if (typeof event.bytes === "number") {
              evidenceBytes += event.bytes;
              bytesKnown = true;
            }
            evidenceUnknown += event.metrics?.unknown ?? 0;
          }
          if (event.phase === "parent.accept" && event.outcome === "ok") {
            parentAcceptance += 1;
          }
        }
        for (const phase of [
          "input.first-action",
          "settle.visible-decision",
        ] as const) {
          if (!doc.events.some((event) => event.phase === phase)) {
            missingSpans.add(`${path}:${startup}:${phase}`);
          }
        }
      }
      cells.push({
        path,
        startupTemperature: startup,
        runs: documents.length,
        verifiedCompletions: documents.filter(
          (doc) =>
            doc.execution?.verifiedCompletion === true &&
            !doc.execution?.unsuccessful,
        ).length,
        unsuccessful: documents.filter(
          (doc) => doc.execution?.unsuccessful === true,
        ).length,
        unknownSpans: evaluation.totals.unknownDuration,
        firstUsefulActionP50: percentile(firstAction, 0.5),
        firstUsefulActionP90: percentile(firstAction, 0.9),
        actionablePauseP50: percentile(pause, 0.5),
        evidenceBytes: bytesKnown ? evidenceBytes : null,
        evidenceUnknown: evidenceUnknown > 0 ? evidenceUnknown : null,
        parentAcceptanceObserved: parentAcceptance,
        evaluation,
      });
    }
  }
  const failures: string[] = [];
  for (const item of cases) {
    if (item.status === "not-run") failures.push(`${item.id}: not run`);
    try {
      if (!importPerfDocument(item.document)) {
        failures.push(`${item.id}: unsupported document`);
      }
    } catch (error) {
      failures.push(`${item.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const cell of cells) {
    if (cell.runs > 0 && cell.unknownSpans > 0) {
      failures.push(`${cell.path}/${cell.startupTemperature}: ${cell.unknownSpans} unknown span duration(s)`);
    }
  }
  return {
    version: 1,
    clockKinds: [...new Set(usable.map((item) => item.document.clockKind))].sort(),
    totalRuns: usable.length,
    cells,
    missingSpans: [...missingSpans].sort(),
    failures,
  };
}

export function importExecutionFixture(value: unknown): ExecutionPerfCase[] | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { cases?: unknown };
  if (!Array.isArray(raw.cases)) return null;
  const cases: ExecutionPerfCase[] = [];
  for (const entry of raw.cases) {
    if (!entry || typeof entry !== "object") return null;
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== "string") return null;
    if (item.path !== "direct-build" && item.path !== "orchestrator") return null;
    if (
      item.startupTemperature !== "cold" &&
      item.startupTemperature !== "warm" &&
      item.startupTemperature !== "unknown"
    ) {
      return null;
    }
    if (item.status === "not-run") {
      cases.push({
        id: item.id,
        path: item.path,
        startupTemperature: item.startupTemperature,
        status: "not-run",
        document: {
          version: 1,
          enabled: false,
          clockKind: "unavailable",
          events: [],
          dropped: 0,
          open: 0,
        },
      });
      continue;
    }
    const document = importPerfDocument(item.document);
    if (!document) return null;
    cases.push({
      id: item.id,
      path: item.path,
      startupTemperature: item.startupTemperature,
      status: "run",
      document,
    });
  }
  return cases;
}

export function renderMatchedExecutionMarkdown(
  evaluation: MatchedExecutionEvaluation,
): string {
  const lines = [
    "# Matched Direct Build vs Orchestrator evaluation",
    "",
    `Clock kinds: ${evaluation.clockKinds.join(", ") || "none"} · runs: ${evaluation.totalRuns}`,
    "",
    "| Mode | Startup | Runs | Verified | Unsuccessful | Unknown spans | First action p50 | First action p90 | Pause p50 | Evidence bytes | Parent accepts |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  const fmt = (value: number | null) => (value === null ? "unknown" : `${value}`);
  for (const cell of evaluation.cells) {
    lines.push(
      `| ${cell.path} | ${cell.startupTemperature} | ${cell.runs} | ${cell.verifiedCompletions} | ${cell.unsuccessful} | ${cell.unknownSpans} | ${fmt(cell.firstUsefulActionP50)} | ${fmt(cell.firstUsefulActionP90)} | ${fmt(cell.actionablePauseP50)} | ${fmt(cell.evidenceBytes)} | ${cell.parentAcceptanceObserved} |`,
    );
  }
  lines.push("", "## Missing spans", "");
  for (const span of evaluation.missingSpans) lines.push(`- ${span}`);
  if (evaluation.missingSpans.length === 0) lines.push("- none");
  lines.push("", "## Failures / NOT RUN", "");
  for (const failure of evaluation.failures) lines.push(`- ${failure}`);
  if (evaluation.failures.length === 0) lines.push("- none");
  lines.push(
    "",
    "## NOT RUN",
    "",
    "- Live-provider matched timing is NOT RUN and requires separate authorization.",
    "- Offline fake-clock spans are deterministic test values, not wall-clock estimates.",
    "",
  );
  return lines.join("\n");
}
