/**
 * Lifecycle recovery contract (run ledger + admission authority).
 *
 * These are the incident regression fixtures: replacement must follow the run
 * record rather than TODO settlement, a temporary wait must be a hold (not a
 * terminal disposition), an unproven stop must stay visible, a schema-v8 record
 * must still restore, and recovery must append a linked row that inherits the
 * shared round budget.
 *
 * They are dependency-light by design (the pure ledger and admission modules).
 * The registered-path/tool integration proof lives in the later suites; a pass
 * here is not live-provider acceptance.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  beginStop,
  clearRowHold,
  createOrchestratorRun,
  createSuccessorRunForRecovery,
  validateObligationRosterCoverage,
  LOGICAL_ROW_MAX_ROWS,
  ORCHESTRATOR_RUN_SCHEMA_VERSION,
  recordRecoveryRow,
  recordReport,
  recordStopRecheck,
  restoreOrchestratorRun,
  restoreOrchestratorRunOutcome,
  rowAuthority,
  rowActionRefusal,
  runAcceptsNewStart,
  runRow,
  runRowsSettledByAuthority,
  setRowDisposition,
  setRowHold,
  startAttempt,
  type OrchestratorRun,
  type OrchestratorRunRow,
} from "./orchestrator-run.ts";
import { resolveRowRoundBudget } from "./orchestrator-admission.ts";

function freshRun(now = 1): OrchestratorRun {
  return createOrchestratorRun({
    title: "lifecycle recovery",
    steps: ["row one", "row two"],
    now,
  });
}

function report(run: OrchestratorRun, rowRef = "1"): OrchestratorRun {
  const started = startAttempt(run, {
    rowRef,
    instruction: "do the row",
    attemptId: `a-${rowRef}`,
    now: 2,
  });
  return recordReport(started.run, {
    rowRef,
    attemptId: `a-${rowRef}`,
    report: "work finished; parent review pending",
    now: 3,
  });
}

function accept(row: OrchestratorRunRow): OrchestratorRunRow {
  return { ...row, acceptance: { ...row.acceptance, status: "accepted" as const } };
}

function acceptedRun(run: OrchestratorRun): OrchestratorRun {
  return { ...run, rows: run.rows.map(accept) };
}

function dispose(run: OrchestratorRun, rowRef = "1"): OrchestratorRun {
  const row = runRow(run, rowRef);
  assert.ok(row);
  return setRowDisposition(run, {
    rowRef,
    kind: "unresolved",
    reason: "temporary custody wait was closed as undone",
    basis: "manual",
    now: 10,
  });
}

test("replacement: TODO settlement is never enough; the run record decides", () => {
  const run = freshRun();
  assert.equal(runAcceptsNewStart(run), false, "open rows keep the record");

  const reported = report(run);
  assert.equal(rowAuthority(runRow(reported, "1")), "reported");
  assert.equal(
    runAcceptsNewStart(reported),
    false,
    "an unreviewed report must not be replaceable, even if its TODO was cancelled",
  );

  const accepted = acceptedRun(run);
  assert.equal(runRowsSettledByAuthority(accepted), true);
  assert.equal(runAcceptsNewStart(accepted), true);
  assert.equal(runAcceptsNewStart(accepted, { childLive: true }), false);

  assert.equal(runAcceptsNewStart({ ...accepted, phase: "stopping" }), false);
  assert.equal(
    runAcceptsNewStart({ ...run, phase: "completed" }),
    true,
    "a terminal run is replaceable",
  );
});

test("admission: a closed row is refused by the shared row gate", () => {
  const disposed = dispose(freshRun());
  const held = setRowHold(freshRun(), {
    rowRef: "1",
    cause: "custody",
    outstanding: ["parent_custody_release"],
    now: 5,
  });
  const accepted = acceptedRun(freshRun());

  for (const run of [disposed, held, accepted]) {
    const row = runRow(run, "1");
    assert.ok(rowActionRefusal(run, row), `${rowAuthority(row)} rows are refused`);
    assert.throws(
      () => startAttempt(run, { rowRef: "1", instruction: "again", now: 20 }),
      /closed|accepted|held/,
    );
  }
});

test("hold: durable, identity-bound and nonterminal", () => {
  const held = setRowHold(freshRun(), {
    rowRef: "1",
    cause: "custody",
    outstanding: ["parent_custody_release"],
    now: 5,
  });
  const row = runRow(held, "1");
  assert.ok(row?.hold);
  assert.equal(rowAuthority(row), "held");
  assert.equal(row.disposition, undefined, "a hold is not a disposition");
  assert.equal(row.attempts.length, 0, "a hold creates no attempt");
  assert.equal(held.phase, "idle", "a hold does not stop the run");

  const stale = clearRowHold(held, { rowRef: "1", expectHoldId: "hold-wrong" });
  assert.equal(stale.ok, false);
  assert.ok(runRow(stale.run, "1")?.hold, "a stale clear changes nothing");

  const cleared = clearRowHold(held, { rowRef: "1", expectHoldId: row.hold.holdId });
  assert.equal(cleared.ok, true);
  assert.equal(runRow(cleared.run, "1")?.hold, undefined);
  assert.equal(rowAuthority(runRow(cleared.run, "1")), "open");
});

test("stop: intent is persisted, uncertainty stays visible, proof seals once", () => {
  const run = freshRun();
  const stopping = beginStop(run, {
    intentId: "stop-1",
    source: "operator_stop",
    childSessionId: "child-1",
    now: 30,
  });
  assert.equal(stopping.phase, "stopping");
  assert.equal(stopping.stopIntent?.state, "pending_drain");
  assert.equal(runAcceptsNewStart(stopping), false);

  const uncertain = recordStopRecheck(stopping, {
    intentId: "stop-1",
    evidence: { result: "uncertain", detail: "abort timed out" },
    now: 31,
  });
  assert.equal(uncertain.phase, "stopping");
  assert.equal(uncertain.stopIntent?.state, "reconciliation_required");
  assert.equal(uncertain.stopReceipt, undefined);

  const wrongIntent = recordStopRecheck(uncertain, {
    intentId: "stop-other",
    evidence: { result: "drained" },
    now: 32,
  });
  assert.equal(wrongIntent, uncertain, "a different intent cannot seal the run");

  const drained = recordStopRecheck(uncertain, {
    intentId: "stop-1",
    evidence: { result: "drained" },
    now: 33,
  });
  assert.equal(drained.phase, "cancelled");
  assert.equal(drained.stopIntent, undefined);
  assert.equal(drained.stopReceipt?.result, "drained");
  assert.equal(drained.stopReceipt?.childSessionId, "child-1");
});

test("restore: v9 round trip, v8 compatibility, future/unknown records stay visible", () => {
  const run = freshRun();
  const roundTrip = restoreOrchestratorRun(JSON.parse(JSON.stringify(run)));
  assert.equal(roundTrip?.schemaVersion, ORCHESTRATOR_RUN_SCHEMA_VERSION);

  const v8 = {
    ...JSON.parse(JSON.stringify(run)),
    schemaVersion: 8,
  };
  const restoredV8 = restoreOrchestratorRun(v8);
  assert.equal(restoredV8?.schemaVersion, 10);
  assert.equal(restoredV8?.phase, "idle");

  const future = restoreOrchestratorRunOutcome({ ...v8, schemaVersion: 11 });
  assert.equal(future.kind, "unreadable");

  const unknownPhase = restoreOrchestratorRun({ ...v8, phase: "awaiting-magic" });
  assert.equal(unknownPhase?.phase, "interrupted");
  assert.equal(unknownPhase?.phaseUnsupported, "awaiting-magic");
  assert.equal(runAcceptsNewStart(unknownPhase!), false);

  const stopping = beginStop(run, { intentId: "stop-9", source: "shutdown", now: 40 });
  const restoredStopping = restoreOrchestratorRun(
    JSON.parse(JSON.stringify(stopping)),
  );
  assert.equal(restoredStopping?.phase, "stopping");
  assert.equal(restoredStopping?.stopIntent?.state, "reconciliation_required");
});

test("recovery: linked row keeps history and inherits the shared round budget", () => {
  let run = freshRun();
  for (let index = 0; index < 5; index += 1) {
    run = startAttempt(run, {
      rowRef: "1",
      instruction: `round ${index + 1}`,
      attemptId: `a${index}`,
      now: 100 + index,
    }).run;
  }
  const closed = dispose(run);
  const source = runRow(closed, "1");
  assert.ok(source);
  const sourceAttempt = source.attempts[source.attempts.length - 1]?.attemptId ?? null;

  const recovered = recordRecoveryRow(closed, {
    sourceRunId: closed.runId,
    sourceRef: "1",
    sourceAttemptId: sourceAttempt,
    sourceRevision: source.revision,
    remainingWork: "finish the outstanding checks",
    now: 200,
  });
  assert.equal(recovered.ok, true);
  if (!recovered.ok) return;
  const row = recovered.row;
  assert.equal(row.ref, "3");
  assert.equal(row.attempts.length, 0);
  assert.equal(row.lineage?.source?.ref, "1");
  assert.equal(row.lineage?.observedRounds, 5);
  assert.equal(rowAuthority(row), "open");
  const budget = resolveRowRoundBudget(row, 5);
  assert.equal(budget.used, 5);
  assert.equal(budget.state, "at_cap", "a new ref is never a fresh budget");

  const duplicate = recordRecoveryRow(recovered.run, {
    sourceRunId: closed.runId,
    sourceRef: "1",
    sourceAttemptId: sourceAttempt,
    sourceRevision: source.revision,
    remainingWork: "again",
    now: 201,
  });
  assert.equal(duplicate.ok, false);

  const stale = recordRecoveryRow(closed, {
    sourceRunId: closed.runId,
    sourceRef: "1",
    sourceAttemptId: "not-the-attempt",
    sourceRevision: source.revision,
    remainingWork: "finish",
    now: 202,
  });
  assert.equal(stale.ok, false);

  const openSource = recordRecoveryRow(freshRun(), {
    sourceRunId: freshRun().runId,
    sourceRef: "1",
    sourceAttemptId: null,
    sourceRevision: 0,
    remainingWork: "finish",
  });
  assert.equal(openSource.ok, false);

  assert.equal(LOGICAL_ROW_MAX_ROWS, 256);
});

test("recovery: a sealed successor preserves the full obligation roster with verification-only rows", () => {
  const created = createOrchestratorRun({
    title: "sealed",
    planPath: "/work/.pi/plans/plan.md",
    steps: [
      { text: "row one", acceptance: [{ id: "R1", text: "first check", check: { kind: "coverage" } }] },
      { text: "row two", acceptance: [{ id: "R2", text: "second check", check: { kind: "coverage" } }] },
    ],
    now: 1,
  });
  const sealed: OrchestratorRun = {
    ...created,
    phase: "incomplete",
    rows: created.rows.map((row, index) =>
      index === 0
        ? { ...row, status: "accepted" as const, acceptance: { ...row.acceptance, status: "accepted" as const } }
        : { ...row, disposition: { kind: "unresolved" as const, reason: "gap", basis: "manual" as const, at: 2, decidedRevision: row.revision } },
    ),
  };
  const recovered = createSuccessorRunForRecovery(sealed, {
    sourceRunId: sealed.runId,
    sourceRef: "2",
    sourceAttemptId: null,
    sourceRevision: sealed.rows[1]!.revision,
    remainingWork: "repair the remaining obligation",
    now: 3,
  });
  assert.equal(recovered.ok, true);
  if (!recovered.ok) return;
  assert.equal(recovered.run.rows.length, 2, "the full original roster is preserved");
  assert.equal(recovered.row.ref, "2");
  assert.equal(recovered.run.obligationRoster?.length, 2);
  assert.match(recovered.run.rows[0]?.text ?? "", /verification-only/);
  assert.equal(validateObligationRosterCoverage(recovered.run).ok, true);
  const tampered = JSON.parse(JSON.stringify(recovered.run));
  tampered.rows[0].acceptance.items = [];
  assert.equal(validateObligationRosterCoverage(tampered).ok, false);
  const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(recovered.run)));
  assert.equal(restored?.obligationRoster?.length, 2);
});

test("recovery: an unknown-history source stays unknown", () => {
  const closed = dispose({
    ...freshRun(),
    rows: freshRun().rows.map((row, index) =>
      index === 0 ? { ...row, attemptsUnknown: true } : row,
    ),
  });
  const source = runRow(closed, "1");
  assert.ok(source);
  const recovered = recordRecoveryRow(closed, {
    sourceRunId: closed.runId,
    sourceRef: "1",
    sourceAttemptId: null,
    sourceRevision: source.revision,
    remainingWork: "finish",
    now: 300,
  });
  assert.equal(recovered.ok, true);
  if (!recovered.ok) return;
  assert.equal(recovered.row.lineage?.unknownHistory, true);
  const budget = resolveRowRoundBudget(recovered.row, 5);
  assert.equal(budget.state, "unknown_history");
});

test("prerequisites: declared edges are validated, never silently dropped", () => {
  assert.throws(
    () =>
      createOrchestratorRun({
        steps: [{ text: "second", dependsOn: ["2"] }],
      }),
    /not an earlier row/,
  );
  assert.throws(
    () =>
      createOrchestratorRun({
        steps: ["one", { text: "second", dependsOn: ["x"] }],
      }),
    /not a row number/,
  );
  const ok = createOrchestratorRun({
    steps: ["one", { text: "second", dependsOn: ["1"] }],
  });
  assert.deepEqual(ok.rows[1]?.dependsOn, ["1"]);

  const restored = restoreOrchestratorRun(JSON.parse(JSON.stringify(ok)));
  assert.deepEqual(restored?.rows[1]?.dependsOn, ["1"]);

  const broken = JSON.parse(JSON.stringify(ok));
  broken.rows[1].dependsOn = ["9"];
  const repaired = restoreOrchestratorRun(broken);
  assert.match(repaired?.rows[1]?.repairReason ?? "", /prerequisite/);
  assert.equal(
    rowActionRefusal(repaired!, repaired!.rows[1]),
    `Row 2 needs reconciliation before it can run: ${repaired!.rows[1]!.repairReason}`,
  );
});

test("prerequisites: a dependent row waits for authoritative acceptance", () => {
  const run = createOrchestratorRun({
    steps: ["one", { text: "second", dependsOn: ["1"] }],
    now: 1,
  });
  const dependent = runRow(run, "2")!;
  const waiting = rowActionRefusal(run, dependent);
  assert.match(waiting ?? "", /waits for declared prerequisite 1/);

  const reported = report(run, "1");
  assert.match(
    rowActionRefusal(reported, runRow(reported, "2")) ?? "",
    /waits for declared prerequisite 1/,
    "a report is not acceptance",
  );

  const accepted = {
    ...reported,
    rows: reported.rows.map((row) => (row.ref === "1" ? accept(row) : row)),
  };
  assert.equal(rowActionRefusal(accepted, runRow(accepted, "2")), undefined);

  const held = setRowHold(run, {
    rowRef: "1",
    cause: "prerequisite",
    outstanding: ["external_token"],
    now: 4,
  });
  assert.match(
    rowActionRefusal(held, runRow(held, "2")) ?? "",
    /waits for declared prerequisite 1/,
    "a held prerequisite is a wait, not a pass",
  );
});

test("tools: the hold and row-resume ports are registered for the parent", async () => {
  const { ORCHESTRATOR_TOOL_NAMES, ORCHESTRATOR_TOOLS } = await import(
    "./orchestrator-tools.ts"
  );
  assert.ok(ORCHESTRATOR_TOOL_NAMES.includes("orchestrator_hold"));
  assert.ok(ORCHESTRATOR_TOOL_NAMES.includes("orchestrator_resume_row"));
  const hold = ORCHESTRATOR_TOOLS.find((tool) => tool.name === "orchestrator_hold");
  assert.deepEqual(hold?.parameters.required, [
    "rowRef",
    "cause",
    "outstanding",
    "expectedRevision",
  ]);
  const resume = ORCHESTRATOR_TOOLS.find(
    (tool) => tool.name === "orchestrator_resume_row",
  );
  assert.deepEqual(resume?.parameters.required, [
    "rowRef",
    "expectedHoldId",
    "expectedRevision",
  ]);
  assert.ok(ORCHESTRATOR_TOOL_NAMES.includes("orchestrator_resume"));
  assert.ok(ORCHESTRATOR_TOOL_NAMES.includes("orchestrator_steer"));
});
