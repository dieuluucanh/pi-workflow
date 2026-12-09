/**
 * Director reliability — pinned regression matrix.
 *
 * The incident audit found that Director's guarantees were asserted in tests
 * that never exercised the composed child or the durable settlement. This file
 * owns the minimized, synthetic reproduction matrix
 * (`fixtures/director-reliability.json`) and the protocol-level regressions
 * that must never silently degrade to `no_report`.
 *
 * Every case here is invented input. No live session, profile, credential,
 * token or Git object is read or copied.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DIRECTOR_PROTOCOL_VERSION,
  WORKFLOW_QUESTION_ENTRY,
  WORKFLOW_REPORT_ENTRY,
  classifyDirectorSettlement,
  buildWorkflowReport,
  parseWorkflowReport,
  readDirectorChildSettlement,
  reportRowsAllAccepted,
  readDirectorChildSettlementFrom,
  settlementCursor,
} from "./director-protocol.ts";
import {
  DIRECTOR_RUN_VERSION,
  beginPlanner,
  approveMilestone,
  bindMilestones,
  beginOrchestrator,
  createDirectorRun,
  failMilestone,
  planDelivered,
  retryDirectorRow,
  recordAttemptOutcome,
  restoreDirectorRunOutcome,
} from "./director-run.ts";

interface MatrixCase {
  id: string;
  area: string;
  synthetic: boolean;
  reproduction: string;
  expectation: string;
  owner: string;
}

function matrix(): { version: number; cases: MatrixCase[] } {
  const file = new URL("./fixtures/director-reliability.json", import.meta.url);
  return JSON.parse(fs.readFileSync(file, "utf8")) as {
    version: number;
    cases: MatrixCase[];
  };
}

const AREAS = [
  "settlement",
  "role-tools",
  "admission",
  "lifecycle",
  "review",
  "git",
  "acceptance",
  "recovery",
  "checkpoint",
] as const;

test("matrix: every case is synthetic, owned by a plan step and unique", () => {
  const { version, cases } = matrix();
  assert.equal(version, 1);
  assert.ok(cases.length >= 10, "the matrix must cover every incident area");
  const ids = new Set<string>();
  for (const entry of cases) {
    assert.equal(entry.synthetic, true, `${entry.id} must be synthetic`);
    assert.ok(entry.reproduction.trim().length > 20, `${entry.id} names a reproduction`);
    assert.ok(entry.expectation.trim().length > 20, `${entry.id} names an expectation`);
    assert.match(entry.owner, /^step-\d+$/, `${entry.id} names its owning plan step`);
    assert.ok(!ids.has(entry.id), `duplicate case ${entry.id}`);
    ids.add(entry.id);
  }
});

test("matrix: every area the audit named has at least one case", () => {
  const { cases } = matrix();
  const covered = new Set(cases.map((entry) => entry.area));
  for (const area of AREAS) {
    assert.ok(covered.has(area), `no synthetic case covers ${area}`);
  }
});

test("matrix: no case carries live profile, credential or repository data", () => {
  const text = fs.readFileSync(
    new URL("./fixtures/director-reliability.json", import.meta.url),
    "utf8",
  );
  // Absolute Windows/POSIX profile paths, credential file names and token
  // shapes must never reach a checked-in fixture.
  assert.doesNotMatch(text, /[A-Za-z]:\\Users\\/);
  assert.doesNotMatch(text, /\/Users\/[^\s"]+\//);
  assert.doesNotMatch(text, /auth\.json|models-store\.json/);
  assert.doesNotMatch(text, /\bBearer\s+[A-Za-z0-9._-]{8,}/);
  assert.doesNotMatch(text, /sk-[A-Za-z0-9]{16,}/);
});

test("settlement: a non-persisted child yields no settlement, never a report", () => {
  // The incident's confirmed failure: the child wrote its report into an
  // in-memory manager, so the parent had no file to read. Absence must stay
  // absence; the caller turns it into a typed failure.
  assert.equal(readDirectorChildSettlement(undefined), undefined);
  assert.equal(readDirectorChildSettlement(""), undefined);
  assert.equal(
    readDirectorChildSettlement(path.join(os.tmpdir(), "director-missing.jsonl")),
    undefined,
  );
});

test("settlement: malformed JSON is skipped and a recognized bad record is typed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "director-settle-"));
  const clean = path.join(dir, "clean.jsonl");
  fs.writeFileSync(
    clean,
    [
      "{not json",
      JSON.stringify({ type: "message", message: { role: "assistant", content: "prose only" } }),
    ].join("\n"),
    "utf8",
  );
  assert.equal(readDirectorChildSettlement(clean), undefined);

  // A recognized record with a bad v2 shape is surfaced as malformed, not as
  // "nothing happened": silence would become the next no_report.
  const bad = path.join(dir, "bad.jsonl");
  fs.writeFileSync(
    bad,
    JSON.stringify({
      type: "custom",
      id: "e1",
      customType: WORKFLOW_REPORT_ENTRY,
      data: { version: DIRECTOR_PROTOCOL_VERSION },
    }) + "\n",
    "utf8",
  );
  const record = readDirectorChildSettlement(bad);
  assert.equal(record?.kind, "malformed");
});

test("protocol v2: v1 is history only and an unknown version is refused", () => {
  assert.equal(DIRECTOR_PROTOCOL_VERSION, 2);
  const legacy = parseWorkflowReport({
    version: 1,
    id: "report-old",
    rootSessionId: "root",
    childKey: "planner-1",
    role: "planner",
    kind: "plan_ready",
    summary: "old plan",
    createdAt: 1,
  });
  assert.equal(legacy.ok, false);
  if (legacy.ok) return;
  assert.match(legacy.reason, /history only/);

  const future = parseWorkflowReport({
    version: 99,
    id: "report-future",
    rootSessionId: "root",
    childKey: "planner-1",
    role: "planner",
    kind: "plan_ready",
    summary: "future",
    createdAt: 1,
  });
  assert.equal(future.ok, false);
  if (future.ok) return;
  assert.match(future.reason, /unsupported report version 99/);
});

test("settlement: the cursor skips a consumed question and an old report", () => {
  const question = {
    type: "custom",
    id: "e1",
    customType: WORKFLOW_QUESTION_ENTRY,
    data: {
      version: DIRECTOR_PROTOCOL_VERSION,
      id: "q-1",
      rootSessionId: "root",
      childKey: "planner-1",
      role: "planner",
      milestoneRef: "1",
      questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }],
      status: "open",
      createdAt: 1,
      attemptId: "a1",
      turnToken: "a1.1",
    },
  };
  const report = {
    type: "custom",
    id: "e2",
    customType: WORKFLOW_REPORT_ENTRY,
    data: {
      version: DIRECTOR_PROTOCOL_VERSION,
      id: "r-1",
      rootSessionId: "root",
      childKey: "planner-1",
      role: "planner",
      kind: "plan_ready",
      milestoneRef: "1",
      planPath: "/p.md",
      planHash: "h",
      summary: "ready",
      createdAt: 2,
      attemptId: "a1",
      turnToken: "a1.1",
    },
  };
  assert.equal(settlementCursor([question, report]), "e2");
  // Nothing new after the report; the answered question must not replay.
  assert.equal(
    readDirectorChildSettlementFrom([question, report], { afterEntryId: "e2" }),
    undefined,
  );
});

test("settlement: classification fences attempts, turns and kinds", () => {
  const report = {
    type: "custom",
    id: "e2",
    customType: WORKFLOW_REPORT_ENTRY,
    data: {
      version: DIRECTOR_PROTOCOL_VERSION,
      id: "r-1",
      rootSessionId: "root",
      childKey: "planner-1",
      role: "planner",
      kind: "plan_ready",
      milestoneRef: "1",
      planPath: "/p.md",
      planHash: "h",
      summary: "ready",
      createdAt: 2,
      attemptId: "a2",
      turnToken: "a2.1",
    },
  };
  const record = readDirectorChildSettlementFrom([report]);
  const base = {
    rootSessionId: "root",
    milestoneRef: "1",
    role: "planner" as const,
    attemptId: "a2",
    turnToken: "a2.1",
  };
  assert.equal(
    classifyDirectorSettlement(record, { ...base, kinds: ["plan_ready"] }),
    "current",
  );
  assert.equal(
    classifyDirectorSettlement(record, {
      ...base,
      attemptId: "a1",
      kinds: ["plan_ready"],
    }),
    "stale_attempt",
  );
  assert.equal(
    classifyDirectorSettlement(record, {
      ...base,
      consumedTurnToken: "a2.1",
      kinds: ["plan_ready"],
    }),
    "duplicate_turn",
  );
  assert.equal(
    classifyDirectorSettlement(record, {
      ...base,
      role: "orchestrator",
      kinds: ["run_end"],
    }),
    "wrong_role",
  );
  assert.equal(
    classifyDirectorSettlement(record, {
      ...base,
      kinds: ["run_end"],
    }),
    "wrong_kind",
  );
});

test("protocol v2: a v1 question is legacy, an unknown version is unsupported", () => {
  const legacy = {
    type: "custom",
    id: "e1",
    customType: WORKFLOW_QUESTION_ENTRY,
    data: { version: 1, id: "q-1" },
  };
  const record = readDirectorChildSettlementFrom([legacy]);
  assert.equal(record?.kind, "legacy");

  const future = {
    type: "custom",
    id: "e2",
    customType: WORKFLOW_QUESTION_ENTRY,
    data: { version: 77, id: "q-1" },
  };
  const unsupported = readDirectorChildSettlementFrom([future]);
  assert.equal(unsupported?.kind, "unsupported");
  if (unsupported?.kind !== "unsupported") return;
  assert.equal(unsupported.version, 77);
});

test("run v2: a v1 record migrates to history and interrupts open rows", () => {
  const v1 = {
    version: 1,
    runId: "director-1",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    roadmapHash: "h",
    gate: "roadmap",
    phase: "running",
    rows: [
      {
        ref: "1",
        text: "done",
        status: "accepted",
        plannerAttempts: 1,
        orchestratorAttempts: 1,
        feedbackRounds: 0,
        questions: 0,
      },
      {
        ref: "2",
        text: "open",
        status: "orchestrator",
        plannerAttempts: 1,
        orchestratorAttempts: 1,
        feedbackRounds: 0,
        questions: 0,
        // v1 dropped every outcome field; it must not become authority.
        lastReport: { kind: "run_end" },
        commitOutcome: { state: "committed", at: 1 },
      },
    ],
    currentRef: "2",
    createdAt: 1,
    updatedAt: 2,
  };
  const outcome = restoreDirectorRunOutcome(v1);
  assert.equal(outcome.kind, "restored");
  if (outcome.kind !== "restored") return;
  assert.equal(outcome.legacy, true);
  assert.equal(outcome.run.version, DIRECTOR_RUN_VERSION);
  const [done, open] = outcome.run.rows;
  assert.equal(done?.status, "accepted");
  assert.equal(done?.attempts.length, 0);
  assert.equal(open?.status, "interrupted");
  assert.equal(open?.lastReport, undefined);
  assert.equal(open?.commitOutcome, undefined);
});

test("run v2: an unknown version is unreadable and keeps its version", () => {
  const outcome = restoreDirectorRunOutcome({
    version: 99,
    runId: "director-1",
  });
  assert.equal(outcome.kind, "unreadable");
  if (outcome.kind !== "unreadable") return;
  assert.equal(outcome.version, 99);
  assert.match(outcome.reason, /unsupported director run version 99/);
});

test("run v2: attempt identity and outcome fields round-trip", () => {
  const run = createDirectorRun({
    runId: "director-1",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    roadmapHash: "h",
    gate: "roadmap",
  });
  const bound = bindMilestones(run, [{ text: "F0" }], { maxMilestones: 4 });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(bound.value, "1", { maxPlannerAttempts: 3 }, {
    attemptId: "a1",
  });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  assert.equal(begun.value.rows[0]?.currentAttemptId, "a1");
  assert.equal(begun.value.rows[0]?.currentTurnToken, "a1.1");
  const recorded = recordAttemptOutcome(begun.value, "1", {
    attemptId: "a1",
    outcome: "reported",
  });
  const outcome = restoreDirectorRunOutcome(JSON.parse(JSON.stringify(recorded)));
  assert.equal(outcome.kind, "restored");
  if (outcome.kind !== "restored") return;
  const row = outcome.run.rows[0]!;
  assert.equal(row.currentAttemptId, "a1");
  assert.equal(row.attempts[0]?.outcome, "reported");
});

test("run v2: a stale attempt cannot rewrite the current outcome", () => {
  const run = createDirectorRun({
    runId: "director-2",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    roadmapHash: "h",
    gate: "roadmap",
  });
  const bound = bindMilestones(run, [{ text: "F0" }], { maxMilestones: 4 });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(bound.value, "1", { maxPlannerAttempts: 3 }, {
    attemptId: "a2",
  });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const stale = recordAttemptOutcome(begun.value, "1", {
    attemptId: "a1",
    outcome: "failed",
  });
  assert.equal(stale.rows[0]?.attempts[0]?.outcome, undefined);
});

test("retry by role keeps a reviewed plan for an Orchestrator retry", () => {
  const run = createDirectorRun({
    runId: "director-retry",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    roadmapHash: "h",
    gate: "roadmap",
  });
  const bound = bindMilestones(run, [{ text: "F0" }], { maxMilestones: 4 });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const planner = beginPlanner(bound.value, "1", { maxPlannerAttempts: 3 }, {
    attemptId: "a1",
  });
  assert.equal(planner.ok, true);
  if (!planner.ok) return;
  const delivered = planDelivered(planner.value, "1", {
    planPath: "/work/.pi/plans/f0.md",
    planHash: "h1",
    reviewVerdict: "approved",
    report: buildWorkflowReport({
      id: "r1",
      rootSessionId: "root",
      childKey: "planner-1",
      role: "planner",
      kind: "plan_ready",
      planPath: "/work/.pi/plans/f0.md",
      planHash: "h1",
      reviewVerdict: "approved",
      summary: "ready",
      createdAt: 1,
    }),
  });
  assert.equal(delivered.ok, true);
  if (!delivered.ok) return;
  const approved = approveMilestone(delivered.value, "1");
  assert.equal(approved.ok, true);
  if (!approved.ok) return;
  const orchestrator = beginOrchestrator(
    approved.value,
    "1",
    { attemptId: "attempt-orch" },
    { maxOrchestratorAttempts: 2 },
  );
  assert.equal(orchestrator.ok, true);
  if (!orchestrator.ok) return;
  const failed = failMilestone(orchestrator.value, "1", "no report");
  assert.equal(failed.ok, true);
  if (!failed.ok) return;
  const retried = retryDirectorRow(failed.value, "1", {
    role: "orchestrator",
    preservePlan: true,
  });
  assert.equal(retried.ok, true);
  if (!retried.ok) return;
  const row = retried.value.rows[0]!;
  assert.equal(row.status, "approved");
  assert.equal(row.planHash, "h1");
  assert.equal(row.reviewVerdict, "approved");
  // The attempt budget is not reset.
  assert.equal(row.orchestratorAttempts, 1);
});

test("retry by role restarts the Planner when authority is missing", () => {
  const run = createDirectorRun({
    runId: "director-retry-2",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    roadmapHash: "h",
    gate: "roadmap",
  });
  const bound = bindMilestones(run, [{ text: "F0" }], { maxMilestones: 4 });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(bound.value, "1", { maxPlannerAttempts: 3 }, {
    attemptId: "a1",
  });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const retried = retryDirectorRow(begun.value, "1", {
    role: "planner",
  });
  assert.equal(retried.ok, true);
  if (!retried.ok) return;
  assert.equal(retried.value.rows[0]?.status, "pending");
});

test("approval is non-executable without an approved verdict", () => {
  const run = createDirectorRun({
    runId: "director-verdict",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    roadmapHash: "h",
    gate: "roadmap",
  });
  const bound = bindMilestones(run, [{ text: "F0" }], { maxMilestones: 4 });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(bound.value, "1", { maxPlannerAttempts: 3 }, {
    attemptId: "a1",
  });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const delivered = planDelivered(begun.value, "1", {
    planPath: "/work/.pi/plans/f0.md",
    planHash: "h1",
    reviewVerdict: "rejected",
    report: buildWorkflowReport({
      id: "r-rejected",
      rootSessionId: "root",
      childKey: "planner-1",
      role: "planner",
      kind: "plan_ready",
      planPath: "/work/.pi/plans/f0.md",
      planHash: "h1",
      reviewVerdict: "rejected",
      summary: "ready",
      createdAt: 1,
    }),
  });
  assert.equal(delivered.ok, true);
  if (!delivered.ok) return;
  const refused = approveMilestone(delivered.value, "1");
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.match(refused.reason, /not an executable approval/);

  const approved = planDelivered(begun.value, "1", {
    planPath: "/work/.pi/plans/f0.md",
    planHash: "h1",
    reviewVerdict: "approved",
    report: buildWorkflowReport({
      id: "r-approved",
      rootSessionId: "root",
      childKey: "planner-1",
      role: "planner",
      kind: "plan_ready",
      planPath: "/work/.pi/plans/f0.md",
      planHash: "h1",
      reviewVerdict: "approved",
      summary: "ready",
      createdAt: 1,
    }),
  });
  assert.equal(approved.ok, true);
  if (!approved.ok) return;
  assert.equal(approveMilestone(approved.value, "1").ok, true);
});

test("approval rejects a missing verdict in roadmap-gate mode", () => {
  const run = createDirectorRun({
    runId: "director-verdict-2",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    roadmapHash: "h",
    gate: "roadmap",
  });
  const bound = bindMilestones(run, [{ text: "F0" }], { maxMilestones: 4 });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(bound.value, "1", { maxPlannerAttempts: 3 }, {
    attemptId: "a1",
  });
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const delivered = planDelivered(begun.value, "1", {
    planPath: "/work/.pi/plans/f0.md",
    planHash: "h1",
    reviewVerdict: "failed",
    report: buildWorkflowReport({
      id: "r-failed",
      rootSessionId: "root",
      childKey: "planner-1",
      role: "planner",
      kind: "plan_ready",
      planPath: "/work/.pi/plans/f0.md",
      planHash: "h1",
      summary: "ready",
      createdAt: 1,
    }),
  });
  assert.equal(delivered.ok, true);
  if (!delivered.ok) return;
  assert.equal(approveMilestone(delivered.value, "1").ok, false);
});

test("acceptance: only an all-accepted terminal report is proof", () => {
  const report = (rows: Array<{ ref: string; status: string }>) =>
    buildWorkflowReport({
      id: "r",
      rootSessionId: "root",
      childKey: "orchestrator-1",
      role: "orchestrator",
      kind: "run_end",
      milestoneRef: "1",
      summary: "s",
      rows,
      createdAt: 1,
    });
  assert.equal(reportRowsAllAccepted(report([{ ref: "1", status: "accepted" }])), true);
  assert.equal(
    reportRowsAllAccepted(
      report([
        { ref: "1", status: "accepted" },
        { ref: "2", status: "skipped" },
      ]),
    ),
    false,
  );
  assert.equal(
    reportRowsAllAccepted(report([{ ref: "1", status: "pending" }])),
    false,
  );
  assert.equal(reportRowsAllAccepted(report([])), false);
  // A failed report is never a completion receipt.
  assert.equal(
    reportRowsAllAccepted({
      ...report([{ ref: "1", status: "accepted" }]),
      kind: "failed",
    }),
    false,
  );
});
