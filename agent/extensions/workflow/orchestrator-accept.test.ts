/**
 * Production acceptance-gate tests (`orchestrator_accept`).
 *
 * The gate itself is exercised through `createAcceptanceService` and the real
 * `recordReportIfCurrent` / `acceptRow` transitions, with in-memory host ports.
 * The fake confirmation port is a COMPONENT test of the recorded-authorization
 * contract, not proof of live human consent.
 *
 * Covered: valid evidence, every identity/revision mismatch, stale report after
 * retry/continue, no/unknown evidence, list-revision changes across an await,
 * concurrent accepts, owned-child/report-in-flight refusal, release-before-
 * commit, callback races, forged/denied/unavailable overrides, a scoped
 * authorized override, legacy null identity (including "never synthesize").
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createAcceptanceService,
  describeOutstandingRequiredChecks,
  evaluateAcceptanceCriteria,
  type AcceptancePorts,
  type AcceptanceRequest,
  type AcceptanceUserDecision,
} from "./orchestrator-accept.ts";
import {
  recordReportIfCurrent,
  restoreOrchestratorRun,
  setRowAcceptanceChecklist,
  setRowHold,
  startAttempt,
  type OrchestratorAttemptTodoSummary,
  type OrchestratorRun,
  type OrchestratorRunAcceptanceCriterion,
} from "./orchestrator-run.ts";
import type { OrchestratorAttemptEvidence } from "./orchestrator-evidence.ts";

const CHILD_TODOS: OrchestratorAttemptTodoSummary = {
  total: 2,
  completed: 2,
  cancelled: 0,
  open: 0,
  cancelledItems: [],
  openItems: [],
};

const CRITERIA: OrchestratorRunAcceptanceCriterion[] = [
  {
    id: "tests",
    text: "the test command passes",
    check: { kind: "command", match: "npm test", exitCode: 0 },
  },
  {
    id: "file",
    text: "src/a.ts changed",
    check: { kind: "path", path: "src/a.ts" },
  },
];

function attemptEvidence(
  overrides: {
    changedPaths?: string[];
    commands?: OrchestratorAttemptEvidence["commands"];
    coverageComplete?: boolean;
  } = {},
): OrchestratorAttemptEvidence {
  return {
    capturedAt: 10,
    baseline: {
      kind: "git",
      root: "C:/repo/main",
      capturedAt: 1,
      head: "a".repeat(40),
      dirty: [],
      dirtyTruncated: false,
      fingerprints: {
        total: 0,
        hashed: 0,
        missingState: 0,
        unreadable: 0,
        truncated: false,
      },
    },
    delta: {
      available: true,
      changedPaths: overrides.changedPaths ?? ["src/a.ts"],
      truncated: false,
      preExistingDirtyCount: 0,
      committedPaths: [],
      coverage: {
        complete: overrides.coverageComplete ?? true,
        reasons:
          overrides.coverageComplete === false
            ? ["the baseline comparison was truncated"]
            : [],
        baselineDirty: 0,
        fingerprinted: 0,
        unreadable: 0,
        unchangedDirty: 0,
        sameStatusChanged: 0,
        restoredOrRemoved: 0,
        unattributed: 0,
        truncated: overrides.coverageComplete === false,
      },
    },
    commands:
      overrides.commands ??
      [
        {
          id: "c1",
          tool: "bash",
          command: "npm test",
          status: "exit",
          exitCode: 0,
          durationMs: 12,
          observedAt: 13,
          redacted: false,
          commandTruncated: false,
        },
      ],
    mutations: [{ path: "src/a.ts", tool: "edit", observedAt: 12 }],
    skipped: [],
    notes: [],
  };
}

interface HarnessState {
  run: OrchestratorRun | undefined;
  phase: string;
  todoRevision: number;
  commits: Array<{ run: OrchestratorRun; rowRef: string; atCommitPhase: string }>;
  releases: Array<{ runId: string; rowRef: string; attemptId: string | null }>;
  authCalls: Array<{
    runId: string;
    rowRef: string;
    attemptId: string | null;
    revision: number;
    reason: string;
  }>;
  releaseResult?: { ok: true; released: boolean } | { ok: false; code: string; text: string };
  authResult?: AcceptanceUserDecision;
  authHook?: (input: { revision: number }) => Promise<void> | void;
  bindingHook?: () => void;
}

function prepared(options: {
  criteria?: OrchestratorRunAcceptanceCriterion[];
  evidence?: OrchestratorAttemptEvidence | undefined;
  record?: boolean;
  todos?: OrchestratorAttemptTodoSummary;
} = {}): {
  state: HarnessState;
  service: ReturnType<typeof createAcceptanceService>;
  request: AcceptanceRequest;
  ports: AcceptancePorts;
} {
  const created = {
    schemaVersion: 10 as const,
    runId: "run-accept",
    title: "acceptance",
    rows: [
      {
        ref: "1",
        text: "row one",
        revision: 0,
        attempts: [],
        acceptance: {
          status: "pending" as const,
          items: (options.criteria ?? CRITERIA).map((criterion, index) => ({
            id:
              typeof criterion === "string"
                ? String(index + 1)
                : (criterion.id ?? String(index + 1)),
            text: typeof criterion === "string" ? criterion : criterion.text,
            state: "pending" as const,
            ...(typeof criterion === "string" || !criterion.check
              ? {}
              : { check: criterion.check }),
          })),
          evidence: [],
        },
        contract: { hardConstraints: [], forbiddenTools: [], shellQuarantine: false },
      },
    ],
    phase: "idle" as const,
    createdAt: 1,
    updatedAt: 1,
  } satisfies OrchestratorRun;
  const started = startAttempt(created, {
    rowRef: "1",
    instruction: "do the row",
    attemptId: "a1",
    now: 2,
  });
  let run = started.run;
  const evidence = options.evidence ?? attemptEvidence();
  const todos = options.todos ?? CHILD_TODOS;
  if (options.record !== false) {
    const row = run.rows[0]!;
    const evaluation = evaluateAcceptanceCriteria({
      items: row.acceptance.items,
      evidence,
      todos,
      outcome: "settled",
    });
    const recorded = recordReportIfCurrent(run, {
      rowRef: "1",
      render: () => "Status: recorded",
      evidence,
      attemptId: "a1",
      todos,
      acceptance: { items: evaluation.items, evidence: evaluation.evidence },
      now: 3,
    });
    run = recorded.run;
  }
  const row = run.rows[0]!;
  const state: HarnessState = {
    run,
    phase: "idle",
    todoRevision: 7,
    commits: [],
    releases: [],
    authCalls: [],
  };
  const ports: AcceptancePorts = {
    run: () => state.run,
    commit: (next, rowRef) => {
      state.commits.push({ run: next, rowRef, atCommitPhase: state.phase });
      state.run = next;
    },
    now: () => 100,
    childPhase: () => state.phase,
    releaseForAcceptance: async (input) => {
      state.releases.push(input);
      if (state.releaseResult) return state.releaseResult;
      state.phase = "idle";
      return { ok: true, released: true };
    },
    todoBinding: (ref) => {
      state.bindingHook?.();
      return { revision: state.todoRevision, rowRef: ref, completed: false };
    },
    requestUserAuthorization: async (input) => {
      state.authCalls.push({
        runId: input.runId,
        rowRef: input.rowRef,
        attemptId: input.attemptId,
        revision: input.revision,
        reason: input.reason,
      });
      await state.authHook?.({ revision: input.revision });
      return (
        state.authResult ?? {
          authorized: true,
          decisionId: "host-decision-1",
          authorizedAt: 50,
          reason: input.reason,
        }
      );
    },
  };
  return {
    state,
    service: createAcceptanceService(ports),
    ports,
    request: {
      rowRef: "1",
      expectedRunId: run.runId,
      expectedAttemptId: "a1",
      expectedRevision: row.revision,
      evidenceSummary: "reviewed the retained attempt evidence",
    },
  };
}

// ── valid evidence + identity ─────────────────────────────────────────

test("accept: current identity, report and evidence-backed checks commit once", async () => {
  const h = prepared();
  const outcome = await h.service.accept(h.request);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(h.state.commits.length, 1);
  assert.equal(h.state.commits[0]?.rowRef, "1");
  assert.equal(outcome.row.acceptance.status, "accepted");
  assert.equal(outcome.row.acceptance.acceptedRevision, h.request.expectedRevision);
  assert.equal(outcome.row.acceptance.acceptedAttemptId, "a1");
  assert.equal(outcome.evaluation?.evaluated, true);
  assert.deepEqual(outcome.details.checks, {
    required: 2,
    satisfied: 2,
    machineRequired: 2,
    reviewRequired: 0,
    evaluated: true,
  });
  assert.equal(outcome.details.attemptId, "a1");
  assert.equal(outcome.details.validatedRevision, h.request.expectedRevision);
});

test("accept: every identity and revision mismatch is refused without mutating", async () => {
  const h = prepared();
  const staleRun = await h.service.accept({
    ...h.request,
    expectedRunId: "run-other",
  });
  assert.equal(staleRun.ok, false);
  if (!staleRun.ok) assert.equal(staleRun.code, "stale_run");

  const staleRevision = await h.service.accept({
    ...h.request,
    expectedRevision: h.request.expectedRevision - 1,
  });
  assert.equal(staleRevision.ok, false);
  if (!staleRevision.ok) assert.equal(staleRevision.code, "stale_revision");

  const staleAttempt = await h.service.accept({
    ...h.request,
    expectedAttemptId: "a0",
  });
  assert.equal(staleAttempt.ok, false);
  if (!staleAttempt.ok) assert.equal(staleAttempt.code, "stale_attempt");

  const nullAttempt = await h.service.accept({
    ...h.request,
    expectedAttemptId: null,
  });
  assert.equal(nullAttempt.ok, false);
  if (!nullAttempt.ok) assert.equal(nullAttempt.code, "missing_attempt_id");

  assert.equal(h.state.commits.length, 0, "no refusal may mutate the run");
});

test("accept: a missing report and a stale report after a retry are refused", async () => {
  const missing = prepared({ record: false });
  const missingOutcome = await missing.service.accept(missing.request);
  assert.equal(missingOutcome.ok, false);
  if (!missingOutcome.ok) assert.equal(missingOutcome.code, "report_missing");

  const h = prepared();
  const retried = startAttempt(h.state.run!, {
    rowRef: "1",
    instruction: "another round",
    attemptId: "a2",
    now: 20,
  }).run;
  h.state.run = retried;
  const stale = await h.service.accept(h.request);
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "stale_revision");
  assert.equal(h.state.commits.length, 0);
});

test("accept: a checklist change after the report makes the report stale", async () => {
  const h = prepared();
  h.state.run = setRowAcceptanceChecklist(h.state.run!, {
    rowRef: "1",
    items: [
      { id: "tests", text: "the test command passes", state: "satisfied" },
      { id: "file", text: "src/a.ts changed", state: "satisfied" },
    ],
    now: 30,
  });
  const row = h.state.run!.rows[0]!;
  const stale = await h.service.accept({
    ...h.request,
    expectedRevision: row.revision,
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "report_stale");
  assert.equal(h.state.commits.length, 0);
});

test("accept: duplicate acceptance never mutates the record again", async () => {
  const h = prepared();
  const first = await h.service.accept(h.request);
  assert.equal(first.ok, true);
  const committed = h.state.run!;
  const second = await h.service.accept({
    ...h.request,
    expectedRevision: committed.rows[0]!.revision,
  });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, "already_accepted");
  assert.equal(h.state.commits.length, 1);
});

// ── evidence quality ─────────────────────────────────────────────────

test("accept: unknown/incomplete evidence and pending checks stay NOT EVALUATED", async () => {
  const unknown = prepared({
    evidence: attemptEvidence({
      commands: [
        {
          id: "c1",
          tool: "bash",
          command: "npm test",
          status: "unknown",
          observedAt: 11,
          redacted: false,
          commandTruncated: false,
        },
      ],
    }),
  });
  const unknownOutcome = await unknown.service.accept(unknown.request);
  assert.equal(unknownOutcome.ok, false);
  if (!unknownOutcome.ok) assert.equal(unknownOutcome.code, "evidence_not_evaluated");

  const coverage = prepared({
    evidence: attemptEvidence({ coverageComplete: false }),
  });
  const coverageOutcome = await coverage.service.accept(coverage.request);
  assert.equal(coverageOutcome.ok, false);
  if (!coverageOutcome.ok) assert.equal(coverageOutcome.code, "evidence_not_evaluated");

  const stringOnly = prepared({ criteria: ["tests pass"] });
  const stringOutcome = await stringOnly.service.accept(stringOnly.request);
  assert.equal(stringOutcome.ok, false);
  if (!stringOutcome.ok) assert.equal(stringOutcome.code, "reviews_missing");

  const openTodos = prepared({
    todos: {
      total: 2,
      completed: 1,
      cancelled: 0,
      open: 1,
      cancelledItems: [],
      openItems: [{ step: 2, text: "still open" }],
    },
  });
  const openOutcome = await openTodos.service.accept(openTodos.request);
  assert.equal(openOutcome.ok, false);
  if (!openOutcome.ok) assert.equal(openOutcome.code, "evidence_not_evaluated");
  assert.equal(unknown.state.commits.length + coverage.state.commits.length, 0);
});

test("accept: the model's evidence summary is recorded but never proof", async () => {
  const h = prepared({
    criteria: [
      {
        id: "tests",
        text: "the test command passes",
        check: { kind: "command", match: "npm run never-ran", exitCode: 0 },
      },
    ],
  });
  const outcome = await h.service.accept({
    ...h.request,
    evidenceSummary: "I ran npm run never-ran and it passed with exit 0",
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "evidence_not_evaluated");
  assert.equal(h.state.commits.length, 0);
});

test("accept: the TODO-list revision is independent from the row revision", async () => {
  const h = prepared();
  h.state.phase = "reported";
  h.ports.releaseForAcceptance = async (input) => {
    h.state.releases.push(input);
    // A list change races the acceptance while it awaits the child release.
    h.state.todoRevision += 1;
    h.state.phase = "idle";
    return { ok: true, released: true };
  };
  const before = await h.service.accept({ ...h.request });
  assert.equal(before.ok, false);
  if (!before.ok) assert.equal(before.code, "todo_changed");

  // Changing only the list revision never changes the row revision.
  assert.equal(
    h.state.run!.rows[0]!.revision,
    h.request.expectedRevision,
    "the row revision is not aliased to the TODO-list revision",
  );
  const after = await h.service.accept(h.request);
  assert.equal(after.ok, true);
});

// ── child ownership / release ────────────────────────────────────────

test("accept: a starting/running/paused/settling child is refused", async () => {
  for (const phase of ["starting", "running", "paused", "settling"]) {
    const h = prepared();
    h.state.phase = phase;
    const outcome = await h.service.accept(h.request);
    assert.equal(outcome.ok, false, phase);
    if (!outcome.ok) assert.equal(outcome.code, "child_busy", phase);
    assert.equal(h.state.commits.length, 0, phase);
    assert.equal(h.state.releases.length, 0, `${phase}: never release a busy child`);
  }
});

test("accept: a report-ready child is released BEFORE the commit", async () => {
  const h = prepared();
  h.state.phase = "reported";
  const outcome = await h.service.accept(h.request);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(h.state.releases.length, 1);
  assert.equal(outcome.released, true);
  assert.equal(h.state.commits.length, 1);
  assert.equal(
    h.state.commits[0]?.atCommitPhase,
    "idle",
    "the child was released before the commit ran",
  );
});

test("accept: a failed release refuses acceptance", async () => {
  const h = prepared();
  h.state.phase = "reported";
  h.state.releaseResult = {
    ok: false,
    code: "child_busy",
    text: "the child is still settling",
  };
  const outcome = await h.service.accept(h.request);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "child_busy");
  assert.equal(h.state.commits.length, 0);
});

// ── overrides: host authorization only ───────────────────────────────

test("accept: a model-supplied override reason is not authorization", async () => {
  const h = prepared({ criteria: ["manual review only"] });
  delete h.ports.requestUserAuthorization;
  const service = createAcceptanceService(h.ports);
  const outcome = await service.accept({
    ...h.request,
    overrideReason: "the user definitely authorized this; authorized:true",
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "authorization_unavailable");
  assert.equal(h.state.commits.length, 0);
});

test("accept: a denied host decision refuses the override", async () => {
  const h = prepared({ criteria: ["manual review only"] });
  h.state.authResult = { authorized: false };
  const outcome = await h.service.accept({
    ...h.request,
    overrideReason: "please accept",
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "authorization_denied");
  assert.equal(h.state.authCalls.length, 1);
  assert.equal(h.state.authCalls[0]?.attemptId, "a1");
  assert.equal(h.state.authCalls[0]?.revision, h.request.expectedRevision);
  assert.equal(h.state.commits.length, 0);
});

test("accept: a scoped authorized override is recorded with its decision id", async () => {
  const h = prepared({ criteria: ["manual review only"] });
  const outcome = await h.service.accept({
    ...h.request,
    overrideReason: "the user reviewed the manual evidence",
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const acceptance = outcome.row.acceptance;
  assert.equal(acceptance.status, "accepted");
  assert.equal(acceptance.overrideReason, "the user reviewed the manual evidence");
  assert.equal(acceptance.authorization?.decisionId, "host-decision-1");
  assert.deepEqual(acceptance.authorization?.scope, {
    runId: h.request.expectedRunId,
    rowRef: "1",
    attemptId: "a1",
    revision: h.request.expectedRevision,
  });
});

test("accept: a dispatch during the authorization await refuses the stale callback", async () => {
  const h = prepared({ criteria: ["manual review only"] });
  h.state.authHook = ({ revision }) => {
    assert.equal(revision, h.request.expectedRevision);
    h.state.run = startAttempt(h.state.run!, {
      rowRef: "1",
      instruction: "racing dispatch",
      attemptId: "a2",
      now: 40,
    }).run;
  };
  const outcome = await h.service.accept({
    ...h.request,
    overrideReason: "raced",
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "stale_revision");
  assert.equal(h.state.commits.length, 0);
});

test("accept: concurrent calls serialize so only one commits", async () => {
  const h = prepared();
  const [first, second] = await Promise.all([
    h.service.accept(h.request),
    h.service.accept(h.request),
  ]);
  const outcomes = [first, second];
  assert.equal(outcomes.filter((outcome) => outcome.ok).length, 1);
  assert.equal(h.state.commits.length, 1);
  const failed = outcomes.find((outcome) => !outcome.ok);
  assert.ok(failed && !failed.ok);
  assert.equal(
    failed.code === "stale_revision" || failed.code === "already_accepted",
    true,
    `unexpected second-call refusal: ${failed.code}`,
  );
});

// ── legacy identity-less migration ──────────────────────────────────

function legacyRun(): OrchestratorRun {
  const restored = restoreOrchestratorRun({
    schemaVersion: 1,
    runId: "run-legacy",
    title: "legacy",
    phase: "completed",
    rows: [{ ref: "1", text: "One", lastReport: "Done", lastReportAt: 7 }],
    createdAt: 1,
    updatedAt: 2,
  });
  assert.ok(restored);
  return restored;
}

test("accept: an identity-less legacy row needs null + an authorized override", async () => {
  const h = prepared({ record: false });
  h.state.run = legacyRun();
  const request: AcceptanceRequest = {
    rowRef: "1",
    expectedRunId: "run-legacy",
    expectedAttemptId: null,
    expectedRevision: 0,
    evidenceSummary: "migrated legacy report reviewed",
    overrideReason: "the user authorized the legacy acceptance",
  };
  const outcome = await h.service.accept(request);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(outcome.attemptId, undefined);
  assert.equal(outcome.row.attempts.length, 0, "never synthesize an attempt id");
  assert.equal(outcome.row.acceptance.acceptedAttemptId, undefined);
  assert.equal(outcome.row.acceptance.acceptedRevision, 0);
  assert.equal(outcome.row.acceptance.authorization?.scope.attemptId, null);
  assert.equal(outcome.details.attemptId, null);
});

test("accept: a legacy override without the host decision port fails closed", async () => {
  const h = prepared({ record: false });
  h.state.run = legacyRun();
  delete h.ports.requestUserAuthorization;
  const service = createAcceptanceService(h.ports);
  const outcome = await service.accept({
    rowRef: "1",
    expectedRunId: "run-legacy",
    expectedAttemptId: null,
    expectedRevision: 0,
    evidenceSummary: "migrated legacy report reviewed",
  });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "authorization_unavailable");
  assert.equal(h.state.commits.length, 0);
});

test("accept: null identity is refused for a row that has a real attempt", async () => {
  const h = prepared();
  const outcome = await h.service.accept({ ...h.request, expectedAttemptId: null });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "missing_attempt_id");
  assert.equal(h.state.commits.length, 0);
});

test("accept: an owned child without a release port is refused", async () => {
  const h = prepared();
  h.state.phase = "reported";
  delete h.ports.releaseForAcceptance;
  const service = createAcceptanceService(h.ports);
  const outcome = await service.accept(h.request);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "child_owned");
  assert.equal(h.state.commits.length, 0);
});

// ── Parent-owned ordinary acceptance (no routine human prompt) ────────────

test("accept: a no-checklist row is closed by the parent's own decision with ZERO user prompts", async () => {
  const h = prepared({ criteria: [] });
  const outcome = await h.service.accept(h.request);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.equal(h.state.authCalls.length, 0, "routine acceptance never asks the user");
  assert.equal(h.state.releases.length, 0, "no idle child is released");
  assert.equal(outcome.row.acceptance.status, "accepted");
  assert.equal(outcome.row.acceptance.decision?.kind, "parent_review");
  assert.equal(outcome.row.acceptance.decision?.wholeRow, true);
  assert.equal(outcome.details.decision, "parent_review");
  assert.equal(outcome.row.acceptance.authorization, undefined);
});

test("accept: a qualitative criterion passes with the parent's review and no user prompt", async () => {
  const h = prepared({
    criteria: [{ id: "ux", text: "the empty state matches the row's UX" }],
  });
  const refused = await h.service.accept(h.request);
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "reviews_missing");
  assert.equal(h.state.releases.length, 0, "a review refusal leaves the warm child usable");
  assert.equal(h.state.authCalls.length, 0);

  const accepted = await h.service.accept({
    ...h.request,
    reviews: [{ itemId: "ux", rationale: "I read the empty-state rendering and it matches." }],
  });
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  assert.equal(h.state.authCalls.length, 0);
  assert.equal(accepted.row.acceptance.decision?.kind, "parent_review");
  assert.deepEqual(
    accepted.row.acceptance.decision?.reviews.map((review) => review.itemId),
    ["ux"],
  );
  assert.equal(accepted.row.acceptance.items[0]?.state, "satisfied");
});

test("accept: a machine-checkable criterion cannot be satisfied or waived by a review", async () => {
  const h = prepared(); // two machine checks
  const attempted = await h.service.accept({
    ...h.request,
    reviews: [{ itemId: "tests", rationale: "I believe it passed." }],
  });
  assert.equal(attempted.ok, false);
  if (!attempted.ok) assert.equal(attempted.code, "review_not_allowed");
  assert.equal(h.state.authCalls.length, 0);
  assert.equal(h.state.commits.length, 0);
});

test("accept: a review refusal leaves the report-ready warm child untouched", async () => {
  const h = prepared({ criteria: [{ id: "ux", text: "the row's UX is right" }] });
  h.state.phase = "reported";
  const outcome = await h.service.accept(h.request);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "reviews_missing");
  assert.equal(h.state.releases.length, 0, "nothing is released before a rejectable check");
  assert.equal(h.state.authCalls.length, 0, "a parent review is not a user prompt");
  assert.equal(h.state.commits.length, 0);
});

test("accept: a genuinely failed machine check refuses without a user prompt", async () => {
  const h = prepared({
    evidence: attemptEvidence({
      commands: [
        {
          id: "c1",
          tool: "bash",
          command: "npm test",
          status: "exit",
          exitCode: 1,
          durationMs: 12,
          observedAt: 11,
          redacted: false,
          commandTruncated: false,
        },
      ],
    }),
  });
  const outcome = await h.service.accept(h.request);
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "evidence_not_evaluated");
  assert.equal(h.state.authCalls.length, 0);
  assert.equal(h.state.releases.length, 0);
  assert.equal(h.state.commits.length, 0);
});

test("accept: the parent decision provenance records the validated identity and machine snapshot", async () => {
  const h = prepared({ criteria: [] });
  const outcome = await h.service.accept(h.request);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const decision = outcome.row.acceptance.decision;
  assert.ok(decision);
  assert.equal(decision.validatedRevision, h.request.expectedRevision);
  assert.equal(decision.attemptId, "a1");
  assert.deepEqual(decision.machine, {
    required: 0,
    satisfied: 0,
    pending: 0,
    coverageComplete: true,
    coverageObserved: true,
  });
});

test("accept: a retired typed Git row is held for review, never accepted", async () => {
  const h = prepared();
  const first = "a".repeat(40);
  const source = "b".repeat(40);
  const run1 = h.state.run as OrchestratorRun;
  h.state.run = {
    ...run1,
    rows: run1.rows.map((row) =>
      row.ref === "1"
        ? {
            ...row,
            requiredGit: { branch: "main", firstParent: first, source },
          }
        : row,
    ),
  };
  const outcome = await h.service.accept({ ...h.request, overrideReason: "please" });
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.code, "legacy_git_obligation");
  assert.equal(h.state.commits.length, 0, "nothing is committed or accepted");

  // A corrupt/undecodable record is salvaged with a Git repair reason and held
  // the same way.
  const h2 = prepared();
  const run2 = h2.state.run as OrchestratorRun;
  h2.state.run = {
    ...run2,
    rows: run2.rows.map((row) =>
      row.ref === "1"
        ? {
            ...row,
            repairReason: "The required Git artifact could not be restored: requiredGit.branch is missing.",
          }
        : row,
    ),
  };
  const corrupt = await h2.service.accept(h2.request);
  assert.equal(corrupt.ok, false);
  if (!corrupt.ok) assert.equal(corrupt.code, "legacy_git_obligation");
});

test("accept: a held row is refused before the retained child is released", async () => {
  const h = prepared();
  const held = setRowHold(h.state.run!, {
    rowRef: "1",
    cause: "custody",
    outstanding: ["parent_custody_release"],
    now: 50,
  });
  h.state.run = held;
  h.state.phase = "reported";
  const outcome = await h.service.accept({
    ...h.request,
    expectedRevision: held.rows[0]!.revision,
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "row_held");
  assert.deepEqual(h.state.releases, [], "a precondition refusal must not release the child");
  assert.equal(h.state.commits.length, 0);
});

// ── Outstanding required checks (plan row 15) ────────────────────────

test("outstanding checks: a masked invocation never satisfies the criterion", () => {
  const line = describeOutstandingRequiredChecks({
    items: [
      {
        id: "tests",
        text: "npm test passes",
        state: "pending",
        check: { kind: "command", match: "npm test", exitCode: 0 },
      },
      { id: "review", text: "Parent reviews", state: "pending" },
    ],
    evidence: attemptEvidence({
      changedPaths: [],
      commands: [
        {
          id: "c1",
          tool: "bash",
          command: "npm test | tail",
          status: "exit",
          exitCode: 0,
          observedAt: 11,
          redacted: false,
          commandTruncated: false,
        },
      ],
    }),
  });
  assert.match(line ?? "", /tests \(command\)/);
  assert.doesNotMatch(line ?? "", /review/);
});

test("outstanding checks: none when the only machine check is satisfied", () => {
  const line = describeOutstandingRequiredChecks({
    items: [
      {
        id: "tests",
        text: "npm test passes",
        state: "pending",
        check: { kind: "command", match: "npm test", exitCode: 0 },
      },
      { id: "review", text: "Parent reviews", state: "pending" },
    ],
    evidence: attemptEvidence({
      changedPaths: [],
      commands: [
        {
          id: "c1",
          tool: "bash",
          command: "npm test",
          status: "exit",
          exitCode: 0,
          observedAt: 13,
          redacted: false,
          commandTruncated: false,
        },
      ],
    }),
  });
  assert.equal(line, undefined);
});

test("outstanding checks: no checklist is undefined", () => {
  assert.equal(
    describeOutstandingRequiredChecks({ items: [], evidence: undefined }),
    undefined,
  );
});
