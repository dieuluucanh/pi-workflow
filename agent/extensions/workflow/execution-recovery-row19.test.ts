/**
 * Row 19 synthetic local-harness fixture (offline, Director-independent).
 *
 * The analyzer compares required events with observed events in order and
 * reports the earliest divergence. It never accepts a reduced scenario.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

interface HarnessEvent {
  type: string;
  [key: string]: unknown;
}
interface HarnessScenario {
  id: string;
  kind: string;
  command: string;
  edits: number;
  expectedExit?: number;
  expectedAssertions: string[];
  assertionsObserved?: string[];
  requiredEvents: string[];
  events: HarnessEvent[];
  expect: {
    status: string;
    states: string[];
    firstMissing: string | null;
    accepted: boolean;
    matchesAtLeastTwiceAcrossEdits?: boolean;
    expectedNegativeExit?: boolean;
  };
}

const fixture = JSON.parse(
  fs.readFileSync(
    path.join(process.cwd(), "fixtures", "row19-harness.fake.json"),
    "utf8",
  ),
) as { scenarios: HarnessScenario[] };

function normalizeSymptom(output: string): string {
  return output
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .find((line) => /^\s*(?:FAIL(?:ED)?|Error:|AssertionError|TimeoutError|exit(?: code)?\s*[:=])/i.test(line))
    ?.trim()
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|seconds?|s)\b/gi, "<time>")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}\b/g, "<timestamp>") ?? output.slice(0, 120);
}

function traceScenario(scenario: HarnessScenario) {
  const states = new Set<string>();
  const events = scenario.events;
  const byType = (type: string) => events.filter((e) => e.type === type);
  const observed = new Set(events.map((e) => e.type));
  const completions = byType("command_completed");
  const reports = completions.map((e) => ({
    wrapperExit: typeof e.wrapperExit === "number" ? e.wrapperExit : null,
    reportedExit: typeof e.reportedExit === "number" ? e.reportedExit : null,
    output: String(e.output ?? ""),
    teardown: e.teardown as { bounded?: boolean; pidAlive?: boolean } | undefined,
    expectedExit: typeof e.expectedExit === "number" ? e.expectedExit : scenario.expectedExit,
  }));

  const echo = reports.some((r) => r.output.trim() === scenario.command.trim());
  if (echo) {
    states.add("command-echo");
  } else if (completions.length > 0) {
    observed.add("fresh_child_output");
  }

  const masked = reports.some(
    (r) =>
      r.wrapperExit === 0 && r.reportedExit !== null && r.reportedExit !== 0,
  ) || reports.some((r) => /^\s*exit(?: code)?\s*[:=]\s*-?[1-9]\d*\s*$/im.test(r.output) && r.wrapperExit === 0);
  if (masked) states.add("masked-exit");

  const allReported = reports.length > 0 && reports.every((r) => r.reportedExit !== null);
  const propagated =
    allReported &&
    reports.every(
      (r) =>
        r.reportedExit === null ||
        r.wrapperExit === r.reportedExit ||
        r.wrapperExit === null,
    );
  if (propagated) observed.add("exit_status_propagated");

  const expectedNegative =
    scenario.kind === "negative-control" &&
    reports.length > 0 &&
    reports.every(
      (r) =>
        r.reportedExit !== null &&
        r.reportedExit === (r.expectedExit ?? scenario.expectedExit),
    );
  if (expectedNegative) states.add("expected-failure");

  if (reports.some((r) => r.teardown && r.teardown.bounded === false)) {
    states.add("unbounded-teardown");
  }
  if (reports.length > 0 && reports.every((r) => r.teardown?.bounded === true)) {
    observed.add("bounded_teardown");
  } else if (reports.length > 0 && reports.some((r) => r.teardown?.bounded === true)) {
    observed.add("bounded_teardown");
  }

  const childExitedEarly = (() => {
    const exited = events.findIndex((e) => e.type === "child_exited");
    const approval = events.findIndex((e) => e.type === "approval_requested");
    return exited >= 0 && (approval < 0 || exited < approval);
  })();
  if (childExitedEarly) states.add("inactive-child");
  if (observed.has("child_started") && childExitedEarly) {
    // child_active is deliberately not satisfied after early exit.
  } else if (observed.has("child_started")) {
    observed.add("child_active");
  }

  const failureSymptoms = reports
    .map((r) => normalizeSymptom(r.output))
    .filter((line) => /^(?:FAIL|Error|AssertionError|TimeoutError|exit)/i.test(line));
  const edits = Number(scenario.edits ?? 0);
  const repeatedAcrossEdits =
    failureSymptoms.length >= 3 &&
    edits >= 3 &&
    new Set(failureSymptoms).size === 1;
  if (repeatedAcrossEdits) states.add("repeated-symptom");

  if (
    failureSymptoms.length >= 1 &&
    !observed.has("approval_requested") &&
    (repeatedAcrossEdits ||
      reports.some((r) => /never appeared/i.test(r.output)))
  ) {
    states.add("missing-producer");
  }

  if (reports.some((r) => r.reportedExit === 0)) {
    observed.add("child_exit_code_zero");
  }
  for (const e of events) {
    if (e.type === "approval_requested" || e.type === "approval_presented" || e.type === "user_approved") {
      observed.add(e.type);
    }
  }

  const outputAssertions = new Set<string>();
  for (const r of reports) {
    for (const line of r.output.split(/\r?\n/)) {
      const match = line.match(/^\s*PASS\s+([A-Za-z0-9_.:-]+)/);
      if (match) outputAssertions.add(match[1]);
    }
  }
  const observedAssertions =
    scenario.assertionsObserved !== undefined
      ? new Set(scenario.assertionsObserved)
      : outputAssertions;
  const missingAssertions = scenario.expectedAssertions.filter(
    (name) => !observedAssertions.has(name),
  );
  const assertionComplete = missingAssertions.length === 0;
  if (!assertionComplete) states.add("omitted-assertion");

  let firstMissing: string | null = null;
  for (const required of scenario.requiredEvents) {
    if (!observed.has(required)) {
      firstMissing = required;
      break;
    }
  }
  if (firstMissing === null && missingAssertions.length > 0) {
    firstMissing = `assertion:${missingAssertions[0]}`;
  }

  let status: "pass" | "blocked" = "blocked";
  if (
    firstMissing === null &&
    assertionComplete &&
    (reports.length === 0 || propagated || expectedNegative) &&
    !echo &&
    !childExitedEarly &&
    !states.has("unbounded-teardown")
  ) {
    status = "pass";
  }
  if (echo || childExitedEarly || states.has("unbounded-teardown") || states.has("missing-producer") || states.has("repeated-symptom")) {
    status = "blocked";
  }
  if (!assertionComplete) status = "blocked";

  if (status === "pass") {
    states.clear();
    states.add(expectedNegative ? "expected-failure" : "complete-pass");
  }

  return {
    id: scenario.id,
    status,
    states: [...states].sort(),
    firstMissing,
    assertionComplete,
    missingAssertions,
    repeatedAcrossEdits,
    accepted:
      status === "pass" &&
      assertionComplete &&
      (scenario.kind === "negative-control" ? expectedNegative : !expectedNegative),
  };
}

test("row19 fixture: every state is distinguishable and controls behave", () => {
  const traces = new Map(
    fixture.scenarios.map((scenario) => [scenario.id, traceScenario(scenario)]),
  );
  for (const scenario of fixture.scenarios) {
    const trace = traces.get(scenario.id)!;
    assert.equal(trace.status, scenario.expect.status, scenario.id);
    for (const state of scenario.expect.states) {
      assert.ok(trace.states.includes(state), `${scenario.id} missing state ${state}: ${trace.states.join(",")}`);
    }
    assert.equal(trace.firstMissing, scenario.expect.firstMissing, scenario.id);
    assert.equal(trace.accepted, scenario.expect.accepted, scenario.id);
  }
  const working = traces.get("working-control")!;
  const negative = traces.get("negative-test-control")!;
  assert.equal(working.accepted, true);
  assert.equal(negative.accepted, true);
  assert.notDeepEqual(working.states, negative.states);
});

test("row19: reduced/partial scenario never passes", () => {
  const reduced = traceScenario({
    ...fixture.scenarios.find((s) => s.id === "omitted-assertion")!,
  });
  assert.equal(reduced.status, "blocked");
  assert.equal(reduced.accepted, false);
  assert.equal(reduced.assertionComplete, false);
  assert.equal(reduced.firstMissing, "assertion:bounded_teardown");
});

test("row19: repeated approval timeout across edits is detected and not accepted", () => {
  const repeated = traceScenario(
    fixture.scenarios.find((s) => s.id === "repeated-approval-timeout-across-edits")!,
  );
  assert.equal(repeated.repeatedAcrossEdits, true);
  assert.equal(repeated.firstMissing, "approval_requested");
  assert.equal(repeated.accepted, false);
  assert.ok(repeated.states.includes("repeated-symptom"));
});

test("row19: command echo and inactive child are distinguished", () => {
  const echo = traceScenario(fixture.scenarios.find((s) => s.id === "command-echo")!);
  const inactive = traceScenario(fixture.scenarios.find((s) => s.id === "inactive-child")!);
  assert.ok(echo.states.includes("command-echo"));
  assert.ok(inactive.states.includes("inactive-child"));
  assert.equal(echo.firstMissing, "fresh_child_output");
  assert.notDeepEqual(echo.states, inactive.states);
  assert.notEqual(echo.firstMissing, inactive.firstMissing);
});
