/**
 * The shared per-row work-round budget authority (row 9).
 *
 * These tests load the REAL `orchestrator-admission.ts` together with the real
 * run model (`createOrchestratorRun`, `recordReportIfCurrent`,
 * `recordFailureIfCurrent`, `restoreOrchestratorRun`, `acceptRow`). They are
 * dependency-light by design: the module is pure, so the cap semantics,
 * history accounting and refusal payload are proven without an SDK.
 *
 * The real-extension integration proof (all public routes reaching the SAME
 * cap, held-child retention through a cap refusal, operator fallback) lives in
 * `orchestrator-attempt-cap-integration.test.ts`; a pass here is not that
 * proof, and neither suite claims live-provider acceptance.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  ATTEMPT_CAP_CODE,
  admitWorkRound,
  describeRemainingAcceptance,
  describeRoundHistory,
  pauseRunAtAttemptCap,
  resolveRowRoundBudget,
  ROUND_FEASIBILITY_CODES,
  rowFeasibilityRefusal,
} from "./orchestrator-admission.ts";
import {
  acceptRow,
  createOrchestratorRun,
  latestAttempt,
  recordFailureIfCurrent,
  recordReportIfCurrent,
  restoreOrchestratorRun,
  runRow,
  type OrchestratorRun,
} from "./orchestrator-run.ts";

function freshRun(now = 1): OrchestratorRun {
  return createOrchestratorRun({
    title: "attempt cap",
    steps: ["row one", "row two"],
    now,
  });
}

function admit(
  run: OrchestratorRun,
  input: Partial<Parameters<typeof admitWorkRound>[0]> = {},
) {
  return admitWorkRound({
    run,
    rowRef: "1",
    kind: "fresh",
    maxAttemptsPerRow: 5,
    instruction: "do the row",
    sessionId: "session-1",
    now: 10,
    ...input,
  });
}

/** Charge `count` rounds on row 1, mixing fresh and continue kinds. */
function charge(run: OrchestratorRun, count: number): OrchestratorRun {
  let next = run;
  for (let index = 0; index < count; index += 1) {
    const kind = index === 0 || index % 2 === 0 ? "fresh" : "continue";
    const result = admit(next, {
      kind,
      instruction: `round ${index + 1}`,
      now: 10 + index,
    });
    assert.equal(result.ok, true, `round ${index + 1} must be admitted`);
    next = result.run;
  }
  return next;
}

test("cap: the initial fresh round plus four mixed rounds are allowed, the sixth is refused", () => {
  const afterFour = charge(freshRun(), 4);
  const fifth = admit(afterFour, { kind: "fresh", now: 30 });
  assert.equal(fifth.ok, true);
  const budget = resolveRowRoundBudget(runRow(fifth.run, "1"), 5);
  assert.equal(budget.used, 5);
  assert.equal(budget.remaining, 0);
  assert.equal(budget.fresh, 3, "initial fresh + two fresh retries");
  assert.equal(budget.continue, 2, "two continue rounds draw the same budget");

  const sixth = admit(fifth.run, { kind: "fresh", now: 31 });
  assert.equal(sixth.ok, false);
  assert.equal(sixth.code, ATTEMPT_CAP_CODE);
  assert.equal(sixth.cap, true);
  assert.equal(sixth.run.phase, "paused");
  assert.match(sixth.run.blockedReason ?? "", /row 1/);
  assert.match(sixth.run.blockedReason ?? "", /5-round attempt cap/);
  // No silent extra attempt: the refusal changed neither history nor revision.
  assert.equal(runRow(sixth.run, "1")?.attempts.length, 5);
  assert.equal(runRow(sixth.run, "1")?.revision, runRow(fifth.run, "1")?.revision);
});

test("cap: fresh retries and post-report continues share one history, never resetting it", () => {
  const run = charge(freshRun(), 5);
  for (const kind of ["fresh", "continue"] as const) {
    const refused = admit(run, { kind, now: 40 });
    assert.equal(refused.ok, false, `${kind} must not reset the budget`);
    assert.equal(refused.code, ATTEMPT_CAP_CODE);
    assert.equal(runRow(refused.run, "1")?.attempts.length, 5);
  }
  // An attempt id is unique per round: a continue reuses the session, not the id.
  const ids = runRow(run, "1")?.attempts.map((attempt) => attempt.attemptId) ?? [];
  assert.equal(new Set(ids).size, 5);
  assert.equal(runRow(run, "1")?.attempts[1]?.sessionId, "session-1");
});

test("cap: each row has its own budget and shares only the effective limit", () => {
  const capped = admit(charge(freshRun(), 5), { now: 40 });
  assert.equal(capped.ok, false);
  const rowTwo = resolveRowRoundBudget(runRow(capped.run, "2"), 5);
  assert.equal(rowTwo.state, "ok");
  assert.equal(rowTwo.used, 0, "row 2 is untouched by row 1's cap");
  assert.equal(rowTwo.remaining, 5);
  const admitted = admit(capped.run, { rowRef: "2", now: 41 });
  assert.equal(admitted.ok, true, "a different row still admits its first round");
});

test("cap: the effective limit is read per admission (lowered and raised)", () => {
  const run = charge(freshRun(), 1);
  const lowered = admit(run, { maxAttemptsPerRow: 1, now: 20 });
  assert.equal(lowered.ok, false);
  assert.equal(lowered.code, ATTEMPT_CAP_CODE);
  assert.match(lowered.text, /maxAttemptsPerRow=1/);

  // A user-raised setting is honoured at the NEXT admission only: no reset.
  let raised = freshRun();
  for (let index = 0; index < 8; index += 1) {
    const result = admit(raised, { maxAttemptsPerRow: 8, now: 50 + index });
    assert.equal(result.ok, true, `round ${index + 1} admitted under max 8`);
    raised = result.run;
  }
  const afterRaise = admit(raised, { maxAttemptsPerRow: 8, now: 60 });
  assert.equal(afterRaise.ok, false, "the raised cap is still a cap");
  assert.equal(resolveRowRoundBudget(runRow(afterRaise.run, "1"), 8).used, 8);
});

test("cap: an unvalidated/invalid limit fails closed instead of disabling the cap", () => {
  const run = charge(freshRun(), 1);
  for (const invalid of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 0, -3]) {
    const budget = resolveRowRoundBudget(runRow(run, "1"), invalid);
    assert.equal(budget.max, 1, `limit ${String(invalid)} fails closed to 1`);
    assert.equal(budget.state, "at_cap");
  }
});

test("cap: an ordinary pause/resume of the same invocation consumes no round", () => {
  const run = charge(freshRun(), 3);
  const before = resolveRowRoundBudget(runRow(run, "1"), 5);
  // Pause/resume never calls this module: the row is the same object and the
  // budget is unchanged when the invocation resumes.
  const afterResume = resolveRowRoundBudget(runRow(run, "1"), 5);
  assert.equal(afterResume.used, before.used);
  assert.equal(afterResume.remaining, 2);
  assert.deepEqual(
    afterResume.rounds.map((round) => round.attemptId),
    before.rounds.map((round) => round.attemptId),
  );
});

test("cap: a guard refusal consumes nothing and never pauses the run", () => {
  const run = charge(freshRun(), 4);
  const refused = admit(run, {
    now: 30,
    guard: () => ({ ok: false as const, code: "busy", text: "a child is already running" }),
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "busy");
  assert.equal(refused.cap, false);
  assert.equal(refused.run.phase, run.phase, "a busy refusal must not pause the run");
  assert.equal(runRow(refused.run, "1")?.attempts.length, 4);
  assert.equal(runRow(refused.run, "1")?.revision, runRow(run, "1")?.revision);
});

test("cap: concurrent near-cap admissions cannot double-charge or launch two fifth rounds", () => {
  const run = charge(freshRun(), 4);
  // Two requests that both observed 4/5 used race to commit. The first charges
  // synchronously; the second re-reads the CURRENT run and is refused.
  const first = admit(run, { now: 70 });
  const second = admit((first as { run: OrchestratorRun }).run, { now: 71 });
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.code, ATTEMPT_CAP_CODE);
  assert.equal(
    ((first as { run: OrchestratorRun }).run.rows[0]?.attempts ?? []).length,
    5,
    "exactly one fifth round exists",
  );
  assert.equal(((second as { run: OrchestratorRun }).run.rows[0]?.attempts ?? []).length, 5);
});

test("cap: a duplicate attempt identity is refused without consuming a round", () => {
  const run = charge(freshRun(), 2);
  const existing = runRow(run, "1")?.attempts[0]?.attemptId;
  assert.ok(existing);
  const duplicate = admit(run, { attemptId: existing, now: 30 });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, "record_failed");
  assert.equal(duplicate.cap, false);
  assert.equal(runRow(run, "1")?.attempts.length, 2);
});

test("cap: a provider failure after launch is charged once and never double-counted", () => {
  const started = admit(freshRun(), { now: 10 });
  assert.equal(started.ok, true);
  const attemptId = (started as { attempt: { attemptId: string } }).attempt.attemptId;
  const failed = recordFailureIfCurrent((started as { run: OrchestratorRun }).run, {
    rowRef: "1",
    attemptId,
    reason: "provider retry budget exhausted",
    now: 11,
  });
  assert.equal(failed.recorded, true);
  const row = runRow(failed.run, "1");
  assert.equal(row?.attempts.length, 1, "the launched round is ONE round, not two");
  assert.equal(latestAttempt(row)?.outcome, "failed");
  const budget = resolveRowRoundBudget(row, 1);
  assert.equal(budget.state, "at_cap");
});

test("cap: preflight-style refusals never reach admission, so nothing is consumed", () => {
  const run = freshRun();
  const budget = resolveRowRoundBudget(runRow(run, "1"), 5);
  assert.equal(budget.used, 0);
  assert.equal(budget.remaining, 5);
  // An unknown row is refused before any history read/charge.
  const unknown = admit(run, { rowRef: "99" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "invalid");
  assert.equal(run.rows.every((row) => row.attempts.length === 0), true);
});

test("cap: a migrated row keeps its UNKNOWN history; it is never zero-filled or bypassed", () => {
  const legacy = restoreOrchestratorRun({
    schemaVersion: 1,
    runId: "run-legacy-cap",
    title: "legacy cap",
    phase: "idle",
    rows: [{ ref: "1", text: "One", instruction: "Go", lastReport: "old report" }],
  });
  assert.ok(legacy);
  const row = runRow(legacy, "1");
  assert.equal(row?.attemptsUnknown, true);

  for (const maxAttemptsPerRow of [5, 100]) {
    const refused = admit(legacy, { maxAttemptsPerRow, now: 20 });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, ATTEMPT_CAP_CODE);
    assert.equal(refused.budget.unknown, true);
    assert.equal(refused.budget.used, 0);
    assert.equal(refused.budget.state, "unknown_history");
    assert.match(refused.text, /history|unknown/i);
    assert.doesNotMatch(refused.text, /0\/\d+ used/, "unknown is not presented as zero");
    // No historical attempt was manufactured by the refusal.
    assert.equal(runRow(refused.run, "1")?.attempts.length, 0);
    assert.equal(runRow(refused.run, "1")?.attemptsUnknown, true);
  }
  // Acceptance remains the available exit (see the acceptance test below).
  const refuseForAcceptance = admit(legacy, { now: 21 });
  assert.equal(refuseForAcceptance.ok, false);
  assert.equal(refuseForAcceptance.cap, true);
  assert.match(
    refuseForAcceptance.text,
    /accept the row through orchestrator_accept only if its current report is genuinely complete with real evidence/i,
  );
});

test("cap: the persisted history survives a reload and the cap still applies", () => {
  const run = charge(freshRun(), 5);
  const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(run)) as unknown);
  assert.ok(restored);
  const budget = resolveRowRoundBudget(runRow(restored, "1"), 5);
  assert.equal(budget.used, 5);
  const refused = admit(restored, { now: 40 });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, ATTEMPT_CAP_CODE);
  // The load itself must not reset or renumber the history.
  assert.deepEqual(
    runRow(restored, "1")?.attempts.map((attempt) => attempt.attemptId),
    runRow(run, "1")?.attempts.map((attempt) => attempt.attemptId),
  );
});

test("cap: the refusal names used/max, kinds, remaining acceptance and the audit command", () => {
  const run = charge(freshRun(), 5);
  const refused = admit(run, { now: 40 });
  assert.equal(refused.ok, false);
  assert.match(refused.text, /Row 1 reached its work-round cap/);
  assert.match(refused.text, /5\/5 used; fresh 3, continue 2/);
  assert.match(refused.text, /maxAttemptsPerRow=5/);
  assert.match(refused.text, /Remaining acceptance:/);
  assert.match(refused.text, /scripts\/audit-orchestrator-loops\.mjs/);
  assert.match(refused.text, /accept the row through orchestrator_accept only if its current report is genuinely complete with evidence/);
  assert.match(refused.text, /orchestrator_skip/);
  assert.match(refused.text, /raised workflow\.orchestrator\.maxAttemptsPerRow/);
  assert.match(refused.text, /no round is added silently and nothing is auto-accepted/i);
});

test("cap: remaining acceptance items are listed without changing them", () => {
  const run = createOrchestratorRun({
    title: "checklist",
    steps: [
      {
        text: "row one",
        acceptance: [
          { id: "tests", text: "targeted tests pass" },
          { id: "docs", text: "docs updated" },
        ],
      },
      "row two",
    ],
    now: 1,
  });
  const row = runRow(run, "1");
  assert.ok(row);
  assert.equal(row.acceptance.items.length, 2);
  const text = describeRemainingAcceptance(row);
  assert.match(text, /2 of 2 acceptance items are not satisfied/);
  assert.match(text, /tests: targeted tests pass/);
  assert.match(text, /docs: docs updated/);
  const refused = admit(charge(run, 5), { now: 40 });
  assert.equal(refused.ok, false);
  assert.deepEqual(
    runRow(refused.run, "1")?.acceptance.items,
    row.acceptance.items,
    "the cap never edits the checklist",
  );
});

test("cap: the refusal preserves the report, acceptance state and row revision", () => {
  const five = charge(freshRun(), 5);
  const lastId = runRow(five, "1")?.attempts[4]?.attemptId;
  assert.ok(lastId);
  const reported = recordReportIfCurrent(five, {
    rowRef: "1",
    attemptId: lastId,
    report: "Status: slice complete\nSuggested: review",
    now: 40,
  });
  assert.equal(reported.recorded, true);
  const before = runRow(reported.run, "1");
  const refused = admit(reported.run, { kind: "continue", now: 41 });
  assert.equal(refused.ok, false);
  const after = runRow(refused.run, "1");
  assert.equal(after?.lastReport, before?.lastReport);
  assert.equal(after?.lastReportAt, before?.lastReportAt);
  assert.equal(after?.revision, before?.revision);
  assert.deepEqual(after?.acceptance, before?.acceptance);
  assert.equal(refused.run.phase, "paused");
});

test("cap: acceptance/abort stay available and a cap never fabricates either", () => {
  const five = charge(freshRun(), 5);
  const lastId = runRow(five, "1")?.attempts[4]?.attemptId;
  assert.ok(lastId);
  const reported = recordReportIfCurrent(five, {
    rowRef: "1",
    attemptId: lastId,
    report: "Status: done\nRow acceptance: evaluated",
    now: 40,
  }).run;
  const capped = admit(reported, { now: 41 });
  assert.equal(capped.ok, false);
  const row = runRow(capped.run, "1");
  // The cap itself accepts/cancels nothing.
  assert.notEqual(row?.acceptance.status, "accepted");
  assert.notEqual(capped.run.phase, "completed");
  assert.notEqual(capped.run.phase, "cancelled");
  // A later explicit acceptance with a satisfied checklist still works.
  const checked = {
    ...capped.run,
    rows: capped.run.rows.map((candidate) =>
      candidate.ref === "1"
        ? {
            ...candidate,
            acceptance: {
              ...candidate.acceptance,
              items: [
                {
                  id: "evidence",
                  text: "explicit evidence",
                  state: "satisfied" as const,
                },
              ],
            },
          }
        : candidate,
    ),
  };
  const accepted = acceptRow(checked, {
    rowRef: "1",
    expectedRevision: runRow(checked, "1")?.revision ?? 0,
    attemptId: lastId,
    evidence: ["reviewed"],
    reviews: [{ itemId: "evidence", rationale: "reviewed the explicit evidence" }],
    now: 50,
  });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.run.phase, "paused", "acceptance does not silently unpause");
});

test("cap: describeRoundHistory and pauseRunAtAttemptCap are consistent", () => {
  const run = charge(freshRun(), 5);
  const budget = resolveRowRoundBudget(runRow(run, "1"), 5);
  assert.match(describeRoundHistory(budget), /5\/5 used; fresh 3, continue 2; last: fresh running/);
  const paused = pauseRunAtAttemptCap(run, runRow(run, "1"), budget, 99);
  assert.equal(paused.phase, "paused");
  assert.equal(paused.updatedAt, 99);
  assert.match(paused.blockedReason ?? "", /row 1 reached the 5-round attempt cap/);
  // The row is byte-identical: no revision, attempt, report or TODO change.
  assert.deepEqual(paused.rows, run.rows);
});

test("feasibility: a declared no-shell row with a required command check is refused pre-charge", () => {
  const refusal = rowFeasibilityRefusal({
    rowRef: "2",
    shellQuarantine: true,
    forbiddenTools: ["bash"],
    tools: ["read", "grep", "find", "ls", "edit", "write", "workflow_todo"],
    checks: [
      { id: "tests", check: { kind: "command" } },
      { id: "review", check: undefined },
    ],
  });
  assert.ok(refusal);
  assert.equal(refusal.code, ROUND_FEASIBILITY_CODES.noShellRequiredCommand);
  assert.equal(refusal.source, "declared_contract");
  assert.equal(refusal.criterionId, "tests");
  assert.match(refusal.text, /no round was charged/i);

  // Without a command criterion, a source-only row is feasible.
  assert.equal(
    rowFeasibilityRefusal({
      rowRef: "2",
      shellQuarantine: true,
      forbiddenTools: ["bash"],
      tools: ["read", "grep"],
      checks: [{ id: "review" }],
    }),
    undefined,
  );
});

test("feasibility: a guard refusal carries its typed fact and consumes no round", () => {
  const run = freshRun();
  const refusal = {
    source: "declared_contract" as const,
    code: ROUND_FEASIBILITY_CODES.noShellRequiredCommand,
    text: "Row 1 requires a command check but declares no shell.",
    remediation: "Declare shell or add a permitted check.",
    criterionId: "tests",
  };
  const result = admit(run, {
    guard: () => ({
      ok: false,
      code: ROUND_FEASIBILITY_CODES.noShellRequiredCommand,
      text: refusal.text,
      refusal,
    }),
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.refusal?.code, ROUND_FEASIBILITY_CODES.noShellRequiredCommand);
  assert.equal(result.refusal?.criterionId, "tests");
  assert.equal(result.cap, false);
  assert.equal(runRow(result.run, "1")?.attempts.length, 0);
  assert.equal(runRow(result.run, "1")?.revision, runRow(run, "1")?.revision);
});
