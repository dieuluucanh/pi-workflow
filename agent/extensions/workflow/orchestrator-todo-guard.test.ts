/**
 * Exclusive acceptance path for bound Orchestrator rows (`workflow_todo`
 * bypass routes). These are production rules, not a test-only reimplementation:
 * `index.ts` applies the same functions to done/toggle/update/clear.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  boundRowCompletionRefusalText,
  boundRowMayBeCompleted,
  boundRunClearRefusal,
  boundRunUpdateRefusal,
  directorClearRefusal,
  directorCompletionRefusalText,
  directorMilestoneMayBeCompleted,
  directorTagCompletionAllowed,
  directorUpdateRefusal,
  rowAcceptanceCoversLatestAttempt,
  rowTagCompletionAllowed,
} from "./orchestrator-todo-guard.ts";
import {
  acceptRow,
  createOrchestratorRun,
  recordDispatch,
  recordReport,
  startAttempt,
  type OrchestratorRun,
  type OrchestratorRunRow,
} from "./orchestrator-run.ts";
import type { TodoItem } from "./utils.ts";
import {
  DIRECTOR_RUN_VERSION,
  type DirectorMilestone,
  type DirectorMilestoneStatus,
  type DirectorRun,
} from "./director-run.ts";

function reportedRow(): { run: OrchestratorRun; row: OrchestratorRunRow } {
  const created = createOrchestratorRun({
    title: "guard",
    steps: ["row one", "row two"],
    now: 1,
  });
  const dispatched = recordDispatch(created, {
    rowRef: "1",
    instruction: "go",
    attemptId: "a1",
    now: 2,
  });
  const reported = recordReport(dispatched, {
    rowRef: "1",
    report: "Status: ok",
    attemptId: "a1",
    now: 3,
  });
  return { run: reported, row: reported.rows[0]! };
}

function acceptedRun(): { run: OrchestratorRun; row: OrchestratorRunRow } {
  const { run, row } = reportedRow();
  const accepted = acceptRow(run, {
    rowRef: "1",
    expectedRevision: row.revision,
    attemptId: "a1",
    evidence: ["tests pass"],
    items: [{ id: "tests", text: "tests pass", state: "satisfied", check: { kind: "coverage" } }],
    now: 4,
  });
  assert.equal(accepted.accepted, true);
  return { run: accepted.run, row: accepted.run.rows[0]! };
}

function item(overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    step: 1,
    text: "row one",
    completed: false,
    status: "pending",
    ref: "1",
    label: "1",
    id: "stable-1",
    ...overrides,
  };
}

test("guard: an unaccepted report does not cover the latest attempt", () => {
  const { row } = reportedRow();
  assert.equal(rowAcceptanceCoversLatestAttempt(row), false);
  assert.equal(boundRowMayBeCompleted(row), false);
});

test("guard: accepted covers the latest attempt and report", () => {
  const { row } = acceptedRun();
  assert.equal(row.acceptance.status, "accepted");
  assert.equal(rowAcceptanceCoversLatestAttempt(row), true);
  assert.equal(boundRowMayBeCompleted(row), true);
});

test("guard: an accepted row cannot be retried or continued; recovery is a linked row", () => {
  const { run } = acceptedRun();
  assert.throws(
    () =>
      startAttempt(run, {
        rowRef: "1",
        instruction: "repair",
        attemptId: "a2",
        now: 5,
      }),
    /accepted and immutable/,
    "an accepted row is terminal; a newer attempt would silently stale the receipt",
  );
  const row = run.rows[0]!;
  assert.equal(row.acceptance.status, "accepted");
  assert.equal(rowAcceptanceCoversLatestAttempt(row), true);
});

test("guard: update cannot newly complete, remove or rebind a bound row", () => {
  const { row } = reportedRow();
  const currentItems = [item()];

  const completed = boundRunUpdateRefusal({
    runId: "run-1",
    rows: [row],
    currentItems,
    nextItems: [item({ status: "completed", completed: true })],
  });
  assert.match(String(completed), /orchestrator_accept/);
  assert.match(String(completed), /cannot bypass acceptance/);

  const removed = boundRunUpdateRefusal({
    runId: "run-1",
    rows: [row],
    currentItems,
    nextItems: [],
  });
  assert.match(String(removed), /cannot be removed or renumbered/);

  const retexted = boundRunUpdateRefusal({
    runId: "run-1",
    rows: [row],
    currentItems,
    nextItems: [item({ text: "a different deliverable" })],
  });
  assert.match(String(retexted), /replace the binding/);

  const rebound = boundRunUpdateRefusal({
    runId: "run-1",
    rows: [row],
    currentItems,
    nextItems: [item({ id: "another-id" })],
  });
  assert.match(String(rebound), /replace the binding/);

  assert.equal(
    boundRunUpdateRefusal({
      runId: "run-1",
      rows: [row],
      currentItems,
      nextItems: [item({ status: "in_progress" })],
    }),
    undefined,
    "an ordinary in-progress update stays allowed",
  );
});

test("guard: an accepted completed row survives a faithful update", () => {
  const { row } = acceptedRun();
  const completedItem = item({ status: "completed", completed: true });
  assert.equal(
    boundRunUpdateRefusal({
      runId: "run-1",
      rows: [row],
      currentItems: [completedItem],
      nextItems: [completedItem],
    }),
    undefined,
  );
});

test("guard: ordinary unbound TODOs are untouched by the rules", () => {
  const ordinary = item({ ref: "3", id: "ordinary", text: "unrelated task" });
  assert.equal(
    boundRunUpdateRefusal({
      runId: "run-1",
      rows: [],
      currentItems: [ordinary],
      nextItems: [{ ...ordinary, status: "completed", completed: true }],
    }),
    undefined,
  );
});

test("guard: the refusal names the exact acceptance identities", () => {
  const { row } = reportedRow();
  const text = boundRowCompletionRefusalText({
    action: "done",
    row,
    runId: "run-1",
  });
  assert.match(text, /expectedRunId run-1/);
  assert.match(text, /expectedAttemptId a1/);
  assert.match(text, new RegExp(`expectedRevision ${row.revision}`));
  assert.match(text, /not the TODO-list revision/);
  assert.match(text, /cancellation stays available/);
});

test("guard: clear and [DONE] prose tags cannot bypass acceptance", () => {
  assert.match(boundRunClearRefusal("run-1"), /Clear refused: run run-1/);
  const { row } = reportedRow();
  assert.equal(
    rowTagCompletionAllowed(row, "pending", "completed"),
    false,
    "a prose DONE tag cannot complete an unaccepted bound row",
  );
  assert.equal(
    rowTagCompletionAllowed(row, "completed", "completed"),
    true,
    "an already-completed item is not a new completion",
  );
  assert.equal(
    rowTagCompletionAllowed(row, "pending", "pending"),
    true,
  );
  const accepted = acceptedRun().row;
  assert.equal(rowTagCompletionAllowed(accepted, "pending", "completed"), true);
});

function directorMilestone(
  status: DirectorMilestoneStatus = "planner",
): DirectorMilestone {
  return {
    ref: "1",
    text: "Storage",
    status,
    plannerAttempts: 0,
    orchestratorAttempts: 0,
    feedbackRounds: 0,
    questions: 0,
    attempts: [],
  };
}

function directorRun(
  status: DirectorMilestoneStatus = "planner",
): DirectorRun {
  return {
    version: DIRECTOR_RUN_VERSION,
    runId: "director-1",
    roadmapPath: "/work/.pi/plans/roadmap-director.md",
    roadmapHash: "h",
    gate: "roadmap",
    phase: "running",
    rows: [directorMilestone(status)],
    createdAt: 1,
    updatedAt: 1,
  };
}

test("director milestones close only through accept/skip", () => {
  assert.equal(directorMilestoneMayBeCompleted(directorMilestone("planner")), false);
  assert.equal(directorMilestoneMayBeCompleted(directorMilestone("accepted")), true);
  assert.equal(directorMilestoneMayBeCompleted(directorMilestone("skipped")), true);
  assert.equal(
    directorTagCompletionAllowed(directorMilestone("planner"), "pending", "completed"),
    false,
  );
  assert.equal(
    directorTagCompletionAllowed(directorMilestone("accepted"), "pending", "completed"),
    true,
  );
  assert.match(
    directorClearRefusal("director-1"),
    /Clear refused: Director run director-1/,
  );
  assert.match(
    directorCompletionRefusalText({
      action: "done",
      runId: "director-1",
      milestone: directorMilestone(),
    }),
    /director_accept/,
  );
});

test("director update refuses removal, retext and premature completion", () => {
  const run = directorRun();
  const current = [item()];
  assert.match(
    directorUpdateRefusal({
      runId: run.runId,
      run,
      currentItems: current,
      nextItems: [],
    }) ?? "",
    /cannot be removed/,
  );
  assert.match(
    directorUpdateRefusal({
      runId: run.runId,
      run,
      currentItems: current,
      nextItems: [item({ text: "renamed" })],
    }) ?? "",
    /changing its text/,
  );
  assert.match(
    directorUpdateRefusal({
      runId: run.runId,
      run,
      currentItems: current,
      nextItems: [item({ status: "completed", completed: true })],
    }) ?? "",
    /closes only through/,
  );
  assert.equal(
    directorUpdateRefusal({
      runId: run.runId,
      run,
      currentItems: current,
      nextItems: [item({ status: "in_progress" })],
    }),
    undefined,
  );
});
