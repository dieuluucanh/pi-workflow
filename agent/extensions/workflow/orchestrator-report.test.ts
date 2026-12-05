/**
 * Orchestrator child report contract.
 *
 * The report is the parent's only reliable signal that a settle is complete,
 * blocked by policy (external) or unfinished (in scope). These tests pin the
 * deterministic `Status:`/`Row acceptance:`/`Suggested:` table, the evidence
 * classification and the bounding:
 *
 *   - a 100 % child task-local TODO list is NOT an accepted row;
 *   - an empty/legacy/unconfigured checklist and absent evidence never become
 *     vacuous success;
 *   - `Suggested: Complete` needs an evaluated row, every required check
 *     satisfied and real current-attempt evidence;
 *   - failed/unknown/skipped checks and policy-only vs mixed blockers stay
 *     honest;
 *   - identity/revision and hard constraints are never truncated, while only
 *     the prose summary/evidence excerpts are bounded inside 12k.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_REPORT_DELIVERY_CHARS,
  MAX_REPORT_POLICY_CHARS,
  MAX_REPORT_SUMMARY_CHARS,
  NOT_EVALUATED_GUIDANCE,
  boundReportForDelivery,
  buildChildReport,
  evaluateRowAcceptance,
  isPolicyRefusal,
  normalizePolicyRefusals,
  suggestChildAction,
  summarizeChildTodos,
  type ChildChecklistItem,
  type ChildReportEvidence,
  type RowAcceptanceEvaluation,
} from "./orchestrator-report.ts";
import type { TodoItem } from "./utils.ts";
import {
  commandFromEnd,
  commandFromStart,
  type ObservedCommand,
} from "./orchestrator-evidence.ts";

function todo(
  step: number,
  text: string,
  status: "pending" | "in_progress" | "completed" | "cancelled",
): TodoItem {
  return {
    step,
    text,
    status,
    completed: status === "completed",
  };
}

function command(
  overrides: Partial<ObservedCommand> & { id: string },
): ObservedCommand {
  return {
    tool: "bash",
    command: "npm test",
    commandTruncated: false,
    redacted: false,
    observedAt: 1,
    status: "exit",
    exitCode: 0,
    durationMs: 1_200,
    ...overrides,
  };
}

function gitEvidence(
  overrides: Partial<ChildReportEvidence> = {},
): ChildReportEvidence {
  return {
    baseline: { kind: "git", root: "/repo", head: "a".repeat(40) },
    changedPaths: ["src/a.ts"],
    coverage: {
      complete: true,
      reasons: [],
      baselineDirty: 0,
      fingerprinted: 0,
      unreadable: 0,
      unchangedDirty: 0,
      sameStatusChanged: 1,
      restoredOrRemoved: 0,
      unattributed: 0,
      truncated: false,
    },
    commands: [command({ id: "call-1" })],
    mutations: [{ path: "src/a.ts", tool: "edit", observedAt: 1 }],
    skipped: [],
    ...overrides,
  };
}

function satisfiedChecklist(
  items: ChildChecklistItem[] = [
    { id: "tests", text: "npm test passes", state: "satisfied" },
  ],
): ChildChecklistItem[] {
  return items;
}

test("summary counts completed, cancelled and open items in list order", () => {
  const summary = summarizeChildTodos([
    todo(1, "Read the code", "completed"),
    todo(2, "Write the change", "in_progress"),
    todo(3, "Commit the change (blocked: commitPolicy=never)", "cancelled"),
    todo(4, "Update the docs", "pending"),
  ]);
  assert.deepEqual(
    {
      total: summary.total,
      completed: summary.completed,
      cancelled: summary.cancelled,
      open: summary.open,
    },
    { total: 4, completed: 1, cancelled: 1, open: 2 },
  );
  assert.deepEqual(summary.cancelledItems, [
    { step: 3, text: "Commit the change (blocked: commitPolicy=never)" },
  ]);
  assert.deepEqual(summary.openItems, [
    { step: 2, text: "Write the change" },
    { step: 4, text: "Update the docs" },
  ]);
});

test("summary tolerates legacy items, bad text and a missing list", () => {
  assert.equal(summarizeChildTodos(undefined).total, 0);
  const summary = summarizeChildTodos([
    { step: 1, text: "  legacy   done ", completed: true } as TodoItem,
    { step: 2, text: "   ", completed: false } as TodoItem,
    null as unknown as TodoItem,
  ]);
  assert.equal(summary.completed, 1);
  assert.equal(summary.open, 0, "an empty-text item is not work");
  assert.equal(summary.total, 3);
});

test("policy refusal detection matches only the workflow gates", () => {
  for (const text of [
    "Commit policy is 'never' (workflow.commitPolicy): `git add` is blocked.",
    "Folder policy: `secrets/` is excluded by workflow.folderPolicy.excludePaths",
    "Write policy (workflow.writePolicy) could not be evaluated",
    "Read policy 'ask': the user declined this read",
    "Permission policy 'ask': the user declined this write",
    "Shell guard: the request budget is exhausted",
  ]) {
    assert.equal(isPolicyRefusal(text), true, text);
  }
  for (const text of [
    "TypeError: x is not a function",
    "Test Files 1 failed | 4 passed",
    "Command exited with code 1",
    "The commit policy is never, so I stopped", // mid-sentence prose is not a gate refusal
    "",
  ]) {
    assert.equal(isPolicyRefusal(text), false, text);
  }
  assert.equal(isPolicyRefusal(undefined), false);
});

test("policy refusals are deduped, bounded and keep the most recent", () => {
  const long = `Commit policy is 'never': ${"x".repeat(500)}`;
  const normalized = normalizePolicyRefusals([
    "Commit policy is 'never': first",
    "Commit policy is 'never': first",
    "Folder policy: second",
    long,
    "Write policy: fourth",
  ]);
  assert.equal(normalized.length, 3);
  assert.equal(normalized[0], "Folder policy: second");
  assert.equal(normalized[1]?.startsWith("Commit policy is 'never': xxx"), true);
  assert.equal(normalized[1]?.length, MAX_REPORT_POLICY_CHARS);
  assert.equal(normalized[2], "Write policy: fourth");
  assert.deepEqual(normalizePolicyRefusals(undefined), []);
});

test("a 100 % child TODO slice is NOT an accepted row", () => {
  const report = buildChildReport({
    outcome: "settled",
    summary: "All my task-local TODOs are done, so the row is complete.",
    todos: [
      todo(1, "Read the code", "completed"),
      todo(2, "Write the slice", "completed"),
      todo(3, "Run the focused test", "completed"),
    ],
    // No parent row checklist: the child's own 100 % list cannot supply one.
    evidence: gitEvidence(),
    identity: {
      runId: "run-1",
      rowRef: "2",
      attemptId: "a2",
      revision: 6,
    },
  });
  assert.match(report, /^Todos: 3\/3 completed · 0 cancelled · 0 open$/m);
  assert.match(report, /^Row acceptance: review required/m);
  assert.match(report, /no machine checklist is configured/);
  assert.match(report, /^Checklist: not configured/m);
  assert.match(report, /^Suggested: Child slice finished; row acceptance awaits the PARENT's review/m);
  assert.doesNotMatch(report, /^Suggested: Complete\./m);
});

test("an empty, legacy or evidence-less report is never vacuous success", () => {
  const empty = buildChildReport({
    outcome: "settled",
    summary: "",
    todos: [],
  });
  assert.match(empty, /^Row acceptance: not evaluated/m);
  assert.match(empty, /no current-attempt evidence was collected/);
  assert.match(empty, /no child TODO list was reported/);
  assert.match(empty, /no current-attempt evidence was collected/);
  assert.doesNotMatch(empty, /^Suggested: Complete\./m);

  const legacyChecklist = buildChildReport({
    outcome: "settled",
    summary: "legacy row done",
    todos: [todo(1, "done", "completed")],
    checklist: [],
    evidence: gitEvidence({ baseline: { kind: "unavailable", reason: "legacy" } }),
  });
  assert.match(legacyChecklist, /^Row acceptance: not evaluated/m);
  assert.match(legacyChecklist, /attempt baseline is unavailable/);
  assert.doesNotMatch(legacyChecklist, /^Suggested: Complete\./m);

  const noEvidence = buildChildReport({
    outcome: "settled",
    summary: "done",
    todos: [todo(1, "done", "completed")],
    checklist: satisfiedChecklist(),
    evidence: gitEvidence({ changedPaths: [], commands: [], mutations: [] }),
  });
  assert.match(noEvidence, /no current-attempt evidence was observed/);
  assert.doesNotMatch(noEvidence, /^Suggested: Complete\./m);
});

test("a satisfied checklist with real correlated evidence is evaluated and complete", () => {
  const report = buildChildReport({
    outcome: "settled",
    summary: "Implemented and verified the row.",
    todos: [
      todo(1, "Implement", "completed"),
      todo(2, "Verify", "completed"),
    ],
    checklist: satisfiedChecklist([
      { id: "code", text: "the handler exists", state: "satisfied" },
      { id: "tests", text: "focused tests pass", state: "satisfied" },
    ]),
    evidence: gitEvidence({
      changedPaths: ["src/handler.ts", "src/handler.test.ts"],
      commands: [
        command({ id: "call-1", command: "npm test", status: "exit", exitCode: 0 }),
      ],
    }),
    identity: { runId: "run-1", rowRef: "2", attemptId: "a2", revision: 9 },
  });
  assert.match(report, /^Row acceptance: evaluated — 2\/2 required row checks satisfied$/m);
  assert.match(report, /^Checklist: code=satisfied/m);
  assert.match(report, /^Identity: run=run-1 row=2 attempt=a2 revision=9$/m);
  assert.match(
    report,
    /^Suggested: Complete\. Run the plan's verification for this row if it applies, then call orchestrator_accept/m,
  );
});

test("failed, unknown and non-policy skipped checks block acceptance", () => {
  const failed = buildChildReport({
    outcome: "settled",
    summary: "tests failed",
    todos: [todo(1, "Run tests", "completed")],
    checklist: satisfiedChecklist(),
    evidence: gitEvidence({
      commands: [command({ id: "c1", status: "exit", exitCode: 1 })],
    }),
  });
  assert.match(failed, /^Row acceptance: not evaluated/m);
  assert.match(failed, /observed command failed/);
  assert.doesNotMatch(failed, /^Suggested: Complete\./m);

  const unknown = buildChildReport({
    outcome: "settled",
    summary: "ran something",
    todos: [todo(1, "Run tests", "completed")],
    checklist: satisfiedChecklist(),
    evidence: gitEvidence({
      commands: [
        command({ id: "c1", status: "unknown", exitCode: undefined, durationMs: 10 }),
      ],
    }),
  });
  assert.match(unknown, /^Row acceptance: not evaluated/m);
  assert.match(unknown, /unknown, cancelled or errored result/);

  const skipped = buildChildReport({
    outcome: "settled",
    summary: "could not run",
    todos: [todo(1, "Run tests", "completed")],
    checklist: satisfiedChecklist(),
    evidence: gitEvidence({
      commands: [
        command({
          id: "c1",
          status: "not_run",
          exitCode: undefined,
          durationMs: undefined,
          detail: "the tool is not available in this child",
        }),
      ],
      skipped: [
        {
          check: "bash `npm test`",
          reason: "the tool is not available in this child",
          policy: false,
        },
      ],
    }),
  });
  assert.match(skipped, /^Row acceptance: not evaluated/m);
  assert.match(skipped, /skipped for a non-policy reason/);
  assert.match(skipped, /Skipped\/blocked checks \(1\)/);
});

test("policy-only blockers are external; mixed blockers are in-scope", () => {
  const commitSkip = {
    check: "bash `git commit -m done`",
    reason:
      "Commit policy is 'never' (workflow.commitPolicy): `git add` is blocked.",
    policy: true,
  };
  const policyOnly = buildChildReport({
    outcome: "settled",
    summary: "Code done; commit is policy-blocked.",
    todos: [todo(1, "Implement", "completed")],
    checklist: satisfiedChecklist(),
    evidence: gitEvidence({
      skipped: [commitSkip],
      commands: [
        command({
          id: "c1",
          command: "git commit -m done",
          status: "not_run",
          exitCode: undefined,
          durationMs: undefined,
          detail: commitSkip.reason,
        }),
      ],
    }),
    policyRefusals: [commitSkip.reason],
  });
  assert.match(policyOnly, /^Row acceptance: evaluated/m);
  assert.match(policyOnly, /^Suggested: External blocker \(policy\)/m);
  assert.doesNotMatch(policyOnly, /^Suggested: Complete\./m);

  const mixed = buildChildReport({
    outcome: "settled",
    summary: "Code done, commit blocked, one test still failing.",
    todos: [
      todo(1, "Implement", "completed"),
      todo(2, "Fix the failing test", "pending"),
    ],
    checklist: satisfiedChecklist([
      { id: "tests", text: "focused tests pass", state: "pending" },
    ]),
    evidence: gitEvidence({
      skipped: [commitSkip],
      commands: [
        command({ id: "c1", command: "npm test", status: "exit", exitCode: 1 }),
      ],
    }),
    policyRefusals: [commitSkip.reason],
  });
  assert.match(mixed, /^Row acceptance: not evaluated/m);
  assert.match(mixed, /^Suggested: Child slice finished; row acceptance NOT evaluated/m);
  assert.match(mixed, /record the policy refusal as an external deviation/);
});

test("the suggested action table never promotes a slice to Complete", () => {
  const empty = summarizeChildTodos([]);
  const complete = summarizeChildTodos([todo(1, "a", "completed")]);
  const open = summarizeChildTodos([todo(1, "Write", "in_progress")]);
  const refused = [
    "Commit policy is 'never': blocked",
  ];
  const satisfiedEval: RowAcceptanceEvaluation = {
    status: "evaluated",
    reasons: [],
    checklistConfigured: true,
    required: 1,
    satisfied: 1,
    waived: 0,
    pending: 0,
    machineRequired: 1,
    machinePending: 0,
    reviewRequired: 0,
    reviewPending: [],
    unsatisfied: [],
    evidenceAvailable: true,
    commandsPassed: 1,
    commandsFailed: 0,
    commandsUnknown: 0,
    skipped: 0,
    policySkipped: 0,
    coverageComplete: true,
    coverageReasons: [],
    commandsObserved: 1,
    commandsRetained: 1,
    commandsOmitted: 0,
    skippedObserved: 0,
    skippedRetained: 0,
    skippedOmitted: 0,
    externalBlocker: false,
    inScopeBlocker: false,
    diagnostics: [],
  };
  const notEvaluatedEval: RowAcceptanceEvaluation = {
    ...satisfiedEval,
    status: "not_evaluated",
    reasons: ["no row acceptance checklist is configured"],
    checklistConfigured: false,
    required: 0,
    satisfied: 0,
  };

  assert.match(
    suggestChildAction("settled", complete, [], notEvaluatedEval),
    new RegExp(NOT_EVALUATED_GUIDANCE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  );
  assert.equal(
    suggestChildAction("settled", complete, [], satisfiedEval),
    "Complete. Run the plan's verification for this row if it applies, then call orchestrator_accept with the report's run/attempt ids and ROW revision. No routine user approval is needed.",
  );
  assert.match(
    suggestChildAction("settled", complete, refused, {
      ...satisfiedEval,
      externalBlocker: true,
      policySkipped: 1,
    }),
    /External blocker \(policy\)\. Do not re-dispatch/,
  );
  assert.match(
    suggestChildAction("settled", open, [], {
      ...notEvaluatedEval,
      inScopeBlocker: true,
      reasons: ["1 child step is still open"],
    }),
    /Unfinished in-scope work remains: repair the row/,
  );
  assert.match(
    suggestChildAction("failed", open, refused, satisfiedEval),
    /The child did not complete/,
  );
  assert.match(
    suggestChildAction("aborted", empty, [], notEvaluatedEval),
    /The child did not complete/,
  );
});

test("evaluation keeps pending, waived and stale-attempt distinctions", () => {
  const base = {
    outcome: "settled" as const,
    todos: summarizeChildTodos([todo(1, "done", "completed")]),
    evidence: gitEvidence(),
  };
  const pending = evaluateRowAcceptance({
    ...base,
    checklist: [
      { id: "a", text: "a", state: "satisfied", machine: true },
      { id: "b", text: "b", state: "pending", machine: true },
    ],
  });
  assert.equal(pending.status, "not_evaluated");
  assert.equal(pending.pending, 1);
  assert.equal(pending.unsatisfied.length, 1);
  assert.equal(pending.machinePending, 1);

  const waived = evaluateRowAcceptance({
    ...base,
    checklist: [{ id: "a", text: "a", state: "waived", machine: true }],
  });
  assert.equal(waived.status, "evaluated");
  assert.equal(waived.waived, 1);

  const reviewOnly = evaluateRowAcceptance({
    ...base,
    checklist: [{ id: "a", text: "a", state: "pending" }],
  });
  assert.equal(reviewOnly.status, "review_required");
  assert.equal(reviewOnly.reviewPending.length, 1);
  assert.equal(reviewOnly.machinePending, 0);

  const plainRoot = evaluateRowAcceptance({
    ...base,
    checklist: satisfiedChecklist(),
    evidence: gitEvidence({ baseline: { kind: "plain", root: "/repo" } }),
  });
  assert.equal(plainRoot.status, "not_evaluated");
  assert.match(plainRoot.reasons.join(" "), /plain \(non-git\) workspace/);

  const unsettled = evaluateRowAcceptance({
    ...base,
    outcome: "aborted",
    checklist: satisfiedChecklist(),
  });
  assert.equal(unsettled.status, "not_evaluated");
  assert.equal(unsettled.inScopeBlocker, false, "a failure has its own branch");
});

test("missing or incomplete baseline coverage blocks evaluated and Complete", () => {
  const missingCoverage = buildChildReport({
    outcome: "settled",
    summary: "done",
    todos: [todo(1, "done", "completed")],
    checklist: satisfiedChecklist(),
    evidence: gitEvidence({ coverage: undefined }),
  });
  assert.match(missingCoverage, /^Row acceptance: not evaluated/m);
  assert.match(missingCoverage, /coverage was not recorded/);
  assert.match(missingCoverage, /^Evidence coverage: incomplete/m);
  assert.doesNotMatch(missingCoverage, /^Suggested: Complete\./m);

  const incomplete = buildChildReport({
    outcome: "settled",
    summary: "done",
    todos: [todo(1, "done", "completed")],
    checklist: satisfiedChecklist(),
    evidence: gitEvidence({
      coverage: {
        complete: false,
        reasons: ["the final git status path list was truncated"],
        baselineDirty: 1,
        fingerprinted: 1,
        unreadable: 0,
        unchangedDirty: 0,
        sameStatusChanged: 1,
        restoredOrRemoved: 0,
        unattributed: 0,
        truncated: true,
      },
    }),
  });
  assert.match(incomplete, /^Row acceptance: not evaluated/m);
  assert.match(incomplete, /final git status path list was truncated/);
  assert.doesNotMatch(incomplete, /^Suggested: Complete\./m);
});

test("omitted command or skipped outcomes block the row even when visible checks pass", () => {
  const commands = [
    command({ id: "c0", command: "npm test", status: "exit", exitCode: 1 }),
    ...Array.from({ length: 39 }, (_v, index) =>
      command({ id: `c${index + 1}`, command: `npm test -- ${index}` }),
    ),
  ];
  const report = buildChildReport({
    outcome: "settled",
    summary: "everything passed",
    todos: [todo(1, "done", "completed")],
    checklist: satisfiedChecklist(),
    evidence: gitEvidence({
      commands,
      commandRetention: {
        observed: 45,
        retained: 40,
        omitted: 5,
        truncated: true,
      },
      skipped: [
        {
          check: "bash `npm run lint`",
          reason: "the tool is not available",
          policy: false,
        },
      ],
      skippedRetention: {
        observed: 2,
        retained: 1,
        omitted: 1,
        truncated: true,
      },
    }),
  });
  assert.match(report, /^Row acceptance: not evaluated/m);
  assert.match(report, /coverage is incomplete/);
  assert.match(report, /commands 40\/45 retained, 5 omitted/);
  assert.match(report, /5 observed command outcome\(s\) were omitted/);
  assert.match(report, /1 skipped-check outcome\(s\) were omitted/);
  assert.match(report, /npm test` → exit 1/, "the early failure stays visible");
  assert.doesNotMatch(report, /^Suggested: Complete\./m);
});

test("per-checklist-item states are visible in the never-truncated front block", () => {
  const report = buildChildReport({
    outcome: "settled",
    summary: "partial",
    todos: [todo(1, "done", "completed")],
    checklist: [
      { id: "code", text: "implementation exists", state: "satisfied" },
      { id: "tests", text: "tests pass", state: "pending" },
      { id: "docs", text: "docs updated", state: "waived" },
    ],
    evidence: gitEvidence(),
  });
  assert.match(report, /^Checklist: .*code=satisfied/m);
  assert.match(report, /tests=pending/);
  assert.match(report, /docs=waived/);
  assert.match(report, /^Row acceptance: review required/m);
});

test("identity, acceptance and hard constraints survive summary bounding", () => {
  const longPath = `src/${"deep/".repeat(20)}file.ts`;
  const report = buildChildReport({
    outcome: "settled",
    summary: "s".repeat(MAX_REPORT_SUMMARY_CHARS + 5_000),
    todos: [
      todo(1, "Implement the row", "completed"),
      todo(2, "Verify the row", "completed"),
    ],
    checklist: satisfiedChecklist([
      { id: "code", text: "the implementation exists", state: "satisfied" },
    ]),
    hardConstraints: ["No shell.", "Only edit src/a.ts."],
    evidence: gitEvidence({
      changedPaths: Array.from({ length: 60 }, (_v, index) => `${longPath}#${index}`),
      commands: Array.from({ length: 40 }, (_v, index) =>
        command({ id: `c${index}`, command: `npm test -- ${index}` }),
      ),
    }),
    identity: {
      runId: "run-very-long-identifier",
      rowRef: "7",
      attemptId: "row-7-attempt-abcdef",
      revision: 42,
    },
  });
  assert.ok(
    report.length <= MAX_REPORT_DELIVERY_CHARS,
    `report is ${report.length} chars`,
  );
  assert.match(report, /^Status: settled$/m);
  assert.match(report, /^Identity: run=run-very-long-identifier row=7 attempt=row-7-attempt-abcdef revision=42$/m);
  assert.match(report, /^Row acceptance: evaluated/m);
  assert.match(report, /^Checklist: code=satisfied/m);
  assert.match(report, /^Hard constraints: No shell\. \| Only edit src\/a\.ts\.$/m);
  assert.match(report, /^Todos: 2\/2 completed · 0 cancelled · 0 open$/m);
  assert.match(report, /^Suggested: /m);
  assert.match(report, /## Child summary/);
  assert.match(report, /\[truncated:/, "a visible truncation marker is required");
});

test("the delivery bound never cuts the structured block", () => {
  const frontBlock = [
    "Status: settled",
    "Identity: run=r1 row=1 attempt=a1 revision=3",
    "Row acceptance: not evaluated — no row acceptance checklist is configured",
    "Checklist: not configured (no row acceptance items)",
    "Hard constraints: No shell.",
    "Todos: 1/1 completed · 0 cancelled · 0 open",
    "Cancelled: —",
    "Open: —",
    "Evidence: changed 1 file · commands 1 (1 exit0, 0 failed, 0 not passing) · skipped 0 (policy 0) · mutations 1",
    "Skipped/blocked checks: 1 policy — commit blocked",
    `Suggested: ${NOT_EVALUATED_GUIDANCE} (no row acceptance checklist is configured).`,
  ].join("\n");
  const report = `${frontBlock}\n\n## Attempt evidence\n- src/a.ts\n\n## Child summary\n${"s".repeat(20_000)}`;
  const bounded = boundReportForDelivery(report);
  assert.ok(bounded.length <= MAX_REPORT_DELIVERY_CHARS);
  assert.ok(bounded.startsWith(frontBlock), "the front block is unchanged");
  assert.match(bounded, /## Child summary/);
  assert.match(bounded, /\[truncated:/);
});

test("a huge evidence excerpt is bounded with counts kept in the front block", () => {
  const report = buildChildReport({
    outcome: "settled",
    summary: "done",
    todos: [todo(1, "done", "completed")],
    checklist: satisfiedChecklist(),
    evidence: gitEvidence({
      changedPaths: Array.from({ length: 200 }, (_v, index) => `src/file-${index}.ts`),
      commands: Array.from({ length: 40 }, (_v, index) =>
        command({ id: `c${index}`, command: `npm test -- ${index}` }),
      ),
    }),
  });
  assert.ok(report.length <= MAX_REPORT_DELIVERY_CHARS);
  assert.match(
    report,
    /^Evidence: changed 200 files · commands 40 \(40 exit0, 0 failed, 0 not passing\)/m,
  );
  assert.match(report, /more changed files \(retained in the run record\)/);
});

test("a redacted command is labelled and never echoed as a secret", () => {
  const pending = commandFromStart(
    {
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "curl --token supersecretvalue https://example.test" },
    },
    1,
  );
  assert.ok(pending);
  const observed = commandFromEnd(
    pending,
    {
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "bash",
      isError: false,
      durationMs: 5,
      result: { structuredContent: { exit_code: 0 } },
    },
    2,
  );
  assert.equal(observed.redacted, true);
  const report = buildChildReport({
    outcome: "settled",
    summary: "done",
    todos: [todo(1, "done", "completed")],
    checklist: satisfiedChecklist(),
    evidence: gitEvidence({ commands: [observed] }),
  });
  assert.match(report, /\[command redacted\]/);
  assert.doesNotMatch(report, /supersecretvalue/);
});
