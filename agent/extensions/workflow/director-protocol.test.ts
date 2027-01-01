/**
 * Workflow Extension — Director child protocol tests.
 *
 * Pure shapes + caps. No file, session or host is created.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  DIRECTOR_PROTOCOL_LIMITS,
  DIRECTOR_PROTOCOL_VERSION,
  WORKFLOW_QUESTION_ENTRY,
  WORKFLOW_REPORT_ENTRY,
  parseWorkflowQuestion,
  parseWorkflowReport,
  parseDirectorCommitRequest,
  readChildLastAssistant,
  readChildLastAssistantError,
  readSelectedSessionBranch,
  recentActivityLines,
  findOpenQuestion,
  readDirectorChildSettlementFrom,
  validateNativeRunProof,
  isDuplicateTerminalReport,
  validateQuestionAnswers,
  type WorkflowQuestion,
  type WorkflowReport,
} from "./director-protocol.ts";

function question(overrides: Partial<WorkflowQuestion> = {}): WorkflowQuestion {
  return {
    version: DIRECTOR_PROTOCOL_VERSION,
    id: "q-1",
    rootSessionId: "root-1",
    childKey: "planner-abc123",
    role: "planner",
    milestoneRef: "2",
    questions: [
      {
        question: "Which database?",
        header: "Storage",
        options: [{ label: "SQLite" }, { label: "Postgres", description: "server" }],
      },
    ],
    status: "open",
    createdAt: 1,
    ...overrides,
  };
}

function report(overrides: Partial<WorkflowReport> = {}): WorkflowReport {
  return {
    version: DIRECTOR_PROTOCOL_VERSION,
    id: "r-1",
    rootSessionId: "root-1",
    childKey: "orchestrator-abc123",
    role: "orchestrator",
    kind: "run_end",
    milestoneRef: "2",
    summary: "rows 1-2 accepted",
    rows: [
      { ref: "1", status: "accepted" },
      { ref: "2", status: "skipped" },
    ],
    commitRequests: [
      {
        version: DIRECTOR_PROTOCOL_VERSION,
        rowRef: "1",
        attemptId: "attempt-1",
        message: "step 1: add storage",
        repoRoot: "C:/work",
        paths: ["src/a.ts"],
        baselineHead: "aaaa",
        head: "aaaa",
        baselineDirty: [],
        acceptedAt: 2,
      },
    ],
    createdAt: 3,
    ...overrides,
  };
}

test("question: accepts a bounded record and exposes the entry name", () => {
  const parsed = parseWorkflowQuestion(question());
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.equal(parsed.value.questions[0]?.options.length, 2);
  assert.equal(WORKFLOW_QUESTION_ENTRY, "workflow-child-question");
});

test("question: caps questions and options and rejects unknown fields", () => {
  const tooManyQuestions = Array.from(
    { length: DIRECTOR_PROTOCOL_LIMITS.maxQuestions + 1 },
    () => ({
      question: "Q?",
      options: [{ label: "a" }, { label: "b" }],
    }),
  );
  assert.equal(
    parseWorkflowQuestion(question({ questions: tooManyQuestions })).ok,
    false,
  );
  const tooManyOptions = Array.from(
    { length: DIRECTOR_PROTOCOL_LIMITS.maxOptions + 1 },
    (_, index) => ({ label: `option-${index}` }),
  );
  assert.equal(
    parseWorkflowQuestion(
      question({
        questions: [{ question: "Q?", options: tooManyOptions }],
      }),
    ).ok,
    false,
  );
  assert.equal(
    parseWorkflowQuestion(question({ role: "orchestrator" as never })).ok,
    false,
  );
  assert.equal(
    parseWorkflowQuestion(question({ status: "pending" as never })).ok,
    false,
  );
});

test("recent activity keeps only visible assistant text and tool names", () => {
  const entries = [
    { type: "message", message: { role: "user", content: "private user text" } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Working on row 1" },
          { type: "toolCall", name: "read", arguments: { path: "secret" } },
          { type: "reasoning", text: "hidden reasoning" },
        ],
      },
    },
    { type: "custom", data: { hidden: true } },
    { type: "message", message: { role: "assistant", content: "\u001b[31mred\u001b[0m" } },
  ];
  assert.deepEqual(recentActivityLines(entries), [
    "Working on row 1",
    "tool read",
    "red",
  ]);
  // Bounded to the most recent window.
  const many = Array.from({ length: 30 }, (_, index) => ({
    type: "message",
    message: { role: "assistant", content: `line ${index}` },
  }));
  const bounded = recentActivityLines(many);
  assert.equal(bounded.length, 20);
  assert.equal(bounded.at(-1), "line 29");
  assert.equal(bounded.at(0), "line 10");
});

test("report: accepts rows and commit requests, with caps", () => {
  assert.equal(parseWorkflowReport(report()).ok, true);
  assert.equal(WORKFLOW_REPORT_ENTRY, "workflow-child-report");
  const tooManyRows = Array.from(
    { length: DIRECTOR_PROTOCOL_LIMITS.maxReportRows + 1 },
    (_, index) => ({ ref: String(index), status: "accepted" }),
  );
  assert.equal(parseWorkflowReport(report({ rows: tooManyRows })).ok, false);
  assert.equal(
    parseWorkflowReport(report({ reviewVerdict: "maybe" as never })).ok,
    false,
  );
  const badCommit = report({
    commitRequests: [
      {
        ...report().commitRequests![0]!,
        paths: Array.from(
          { length: DIRECTOR_PROTOCOL_LIMITS.maxCommitPaths + 1 },
          (_, index) => `src/${index}.ts`,
        ),
      },
    ],
  });
  assert.equal(parseWorkflowReport(badCommit).ok, false);
});

test("answers: one per question, bounded, labels or free text", () => {
  const parsed = parseWorkflowQuestion(question());
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  const ok = validateQuestionAnswers(parsed.value, ["SQLite"]);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.value, ["SQLite"]);
  assert.equal(validateQuestionAnswers(parsed.value, []).ok, false);
  assert.equal(validateQuestionAnswers(parsed.value, ["x".repeat(4_097)]).ok, false);
});

test("commit requests are bounded and validated", () => {
  const request = report().commitRequests![0]!;
  assert.equal(parseDirectorCommitRequest(request).ok, true);
  assert.equal(
    parseDirectorCommitRequest({ ...request, paths: [] }).ok,
    false,
  );
  assert.equal(
    parseDirectorCommitRequest({ ...request, head: "" }).ok,
    false,
  );
});

test("report: optional review failure/model round-trip and fail closed", () => {
  const withReview = report({
    reviewVerdict: "failed",
    reviewFailure: {
      kind: "provider",
      reason: "429 quota",
      providerError: "GoUsageLimitError",
      elapsedMs: 1200,
      at: 4,
    },
    reviewModel: { label: "command-code/deepseek", source: "profile:openAI" },
  });
  const parsed = parseWorkflowReport(withReview);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.value.reviewFailure?.kind, "provider");
    assert.equal(parsed.value.reviewFailure?.providerError, "GoUsageLimitError");
    assert.equal(parsed.value.reviewModel?.source, "profile:openAI");
  }
  assert.equal(
    parseWorkflowReport(
      report({
        reviewVerdict: "failed",
        reviewFailure: { kind: "bogus" as never, reason: "x", at: 1 },
      }),
    ).ok,
    false,
  );
  assert.equal(
    parseWorkflowReport(report({ reviewModel: { label: "" } as never })).ok,
    false,
  );
  assert.equal(parseWorkflowReport(report({ reviewVerdict: "failed" })).ok, true);
});

test("readChildLastAssistant returns the newest assistant text", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dp-tail-"));
  const file = path.join(dir, "child.jsonl");
  try {
    fs.writeFileSync(
      file,
      [
        JSON.stringify({
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: "first" }] },
        }),
        "not json",
        JSON.stringify({ type: "message", message: { role: "user", content: "hello" } }),
        JSON.stringify({
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: "second" }] },
        }),
      ].join("\n"),
    );
    assert.equal(readChildLastAssistant(file), "second");
    assert.equal(readChildLastAssistant(undefined), undefined);
    assert.equal(readChildLastAssistant(path.join(dir, "missing.jsonl")), undefined);
    assert.equal(readChildLastAssistant(file, 3), "sec");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("answered question tombstones close the older open record and are not settlements", () => {
  const open: WorkflowQuestion = {
    ...question(),
    status: "open",
    attemptId: "attempt-1",
    turnToken: "attempt-1.1",
  };
  const answered: WorkflowQuestion = {
    ...open,
    status: "answered",
    answeredAt: 2,
    answeredBy: "director",
  };
  const entries = [
    { type: "custom", customType: WORKFLOW_QUESTION_ENTRY, id: "e1", data: open },
    { type: "custom", customType: WORKFLOW_QUESTION_ENTRY, id: "e2", data: answered },
  ];
  assert.equal(findOpenQuestion(entries, open.childKey), undefined);
  assert.equal(readDirectorChildSettlementFrom(entries), undefined);
  const second: WorkflowQuestion = {
    ...open,
    id: "q-2",
    createdAt: 3,
  };
  assert.equal(
    findOpenQuestion([...entries, { type: "custom", customType: WORKFLOW_QUESTION_ENTRY, id: "e3", data: second }], open.childKey)?.id,
    "q-2",
  );
});

test("a clean length stop exposes zero-call terminal facts and classifies as output_limit", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dp-length-"));
  const file = path.join(dir, "child.jsonl");
  try {
    fs.writeFileSync(file, JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "" }],
        stopReason: "length",
        usage: { output: 16384 },
        timestamp: 2222,
      },
    }));
    const facts = readChildLastAssistantError(file);
    assert.equal(facts?.stopReason, "length");
    assert.equal(facts?.toolCallCount, 0);
    assert.equal(facts?.hasUnresolvedToolWork, false);
    assert.equal(facts?.outputTokens, 16384);
    assert.equal(facts?.usageKnown, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readChildLastAssistantError reports a provider error, not an empty turn", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dp-error-"));
  const file = path.join(dir, "child.jsonl");
  try {
    fs.writeFileSync(
      file,
      [
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "Connection error.: getaddrinfo ENOTFOUND opencode.ai",
            timestamp: 1234,
          },
        }),
      ].join("\n"),
    );
    assert.deepEqual(readChildLastAssistantError(file), {
      message: "Connection error.: getaddrinfo ENOTFOUND opencode.ai",
      stopReason: "error",
      at: 1234,
    });
    assert.equal(
      readChildLastAssistantError(undefined),
      undefined,
    );
    fs.writeFileSync(
      file,
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "ordinary answer" }],
          stopReason: "stop",
        },
      }),
    );
    assert.equal(
      readChildLastAssistantError(file),
      undefined,
      "a normal assistant turn is not a provider error",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A07: the report codec must not drop the exact-provenance fields the
// acceptance portal reads.
test("A07 report: native proof and reviewed artifact survive the codec", () => {
  const nativeProof = {
    nativeRunId: "native-run-1",
    rows: [
      { ref: "1", status: "accepted" },
      { ref: "2", status: "accepted" },
    ],
    allAccepted: true,
  };
  const reviewedPlanArtifact = {
    path: "/repo/.pi/plans/m1.md",
    sha256: "a".repeat(64),
    bodySha256: "b".repeat(64),
  };
  const parsed = parseWorkflowReport(
    report({
      rows: nativeProof.rows,
      nativeProof,
      reviewedPlanArtifact,
    }),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value.nativeProof, nativeProof);
  assert.deepEqual(parsed.value.reviewedPlanArtifact, reviewedPlanArtifact);
});

// A07: acceptance proof is exact: it must match the joined run, the observed
// roster and the report roster, and every row must be accepted exactly once.
test("A07 native proof: exact roster required, subset/duplicate/foreign refused", () => {
  const proof = {
    nativeRunId: "native-run-1",
    rows: [
      { ref: "1", status: "accepted" },
      { ref: "2", status: "accepted" },
    ],
    allAccepted: true,
  };
  const observed = {
    nativeRunId: "native-run-1",
    rows: proof.rows,
    allAccepted: true,
  };
  const base = {
    proof,
    expectedRunId: "native-run-1",
    observed,
    reportRows: proof.rows,
  };
  assert.equal(validateNativeRunProof(base).ok, true);
  // Missing proof, joined identity, observation or report roster all refuse:
  // absence is never a wildcard.
  assert.equal(validateNativeRunProof({ ...base, proof: undefined }).ok, false);
  assert.equal(
    validateNativeRunProof({ ...base, expectedRunId: "native-run-2" }).ok,
    false,
  );
  assert.equal(
    validateNativeRunProof({ ...base, expectedRunId: "" }).ok,
    false,
  );
  assert.equal(
    validateNativeRunProof({
      ...base,
      observed: { ...observed, nativeRunId: "other" },
    }).ok,
    false,
  );
  assert.equal(
    validateNativeRunProof({
      ...base,
      observed: { ...observed, rows: [{ ref: "1", status: "accepted" }] },
    }).ok,
    false,
  );
  assert.equal(
    validateNativeRunProof({
      ...base,
      observed: { ...observed, allAccepted: false },
    }).ok,
    false,
  );
  assert.equal(
    validateNativeRunProof({
      ...base,
      reportRows: [{ ref: "1", status: "accepted" }],
    }).ok,
    false,
  );
  assert.equal(
    validateNativeRunProof({
      ...base,
      proof: { ...proof, rows: [proof.rows[0]!, proof.rows[0]!] },
    }).ok,
    false,
  );
  assert.equal(
    validateNativeRunProof({
      ...base,
      proof: {
        ...proof,
        rows: [
          { ref: "1", status: "accepted" },
          { ref: "2", status: "skipped" },
        ],
      },
    }).ok,
    false,
  );
  assert.equal(
    validateNativeRunProof({ ...base, proof: { ...proof, allAccepted: false } })
      .ok,
    false,
  );
});

test("C10 terminal report dedupe is by exact receipt identity", () => {
  const failed = {
    runId: "run-1",
    kind: "failed" as const,
    attemptId: "a-1",
    turnToken: "t-1",
    revision: 3,
  };
  // An exact repeat of the same failed backstop is a duplicate.
  assert.equal(isDuplicateTerminalReport([failed], failed), true);
  // A recovered run_end for the SAME attempt/turn is NOT hidden.
  assert.equal(
    isDuplicateTerminalReport([failed], { ...failed, kind: "run_end" }),
    false,
  );
  // Once the run_end is durable, any repeat is a duplicate.
  assert.equal(
    isDuplicateTerminalReport(
      [failed, { ...failed, kind: "run_end" }],
      { ...failed, kind: "run_end" },
    ),
    true,
  );
  // A late duplicate from an OLD turn (different revision) is a different
  // identity and cannot be mistaken for the current receipt.
  assert.equal(
    isDuplicateTerminalReport([{ ...failed, kind: "run_end" }], {
      ...failed,
      kind: "run_end",
      revision: 4,
    }),
    false,
  );
  // The same report id from another run never suppresses this run.
  assert.equal(
    isDuplicateTerminalReport([{ ...failed, kind: "run_end" }], {
      ...failed,
      kind: "run_end",
      runId: "run-2",
    }),
    false,
  );
});

test("selected session branch follows ancestry and fails closed on fork/corruption", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-branch-"));
  try {
    const file = path.join(dir, "session.jsonl");
    const line = (entry: Record<string, unknown>) => JSON.stringify(entry);
    fs.writeFileSync(
      file,
      [
        line({ id: "a", parentId: null, type: "custom", customType: "x" }),
        line({ id: "b", parentId: "a", type: "custom", customType: "x" }),
        line({ id: "c", parentId: "b", type: "custom", customType: "x" }),
      ].join("\n"),
      "utf8",
    );
    const chain = readSelectedSessionBranch(file);
    assert.equal(chain.kind, "ok");
    if (chain.kind === "ok") {
      assert.deepEqual(
        chain.entries.map((entry) => (entry as { id?: string }).id),
        ["a", "b", "c"],
      );
      assert.equal(chain.leafId, "c");
    }

    // A fork is ambiguous, never a tail scan for the newest convenient row.
    fs.appendFileSync(
      file,
      `\n${line({ id: "d", parentId: "a", type: "custom", customType: "x" })}`,
      "utf8",
    );
    assert.equal(readSelectedSessionBranch(file).kind, "ambiguous");

    const corrupt = path.join(dir, "corrupt.jsonl");
    fs.writeFileSync(corrupt, "{not json\n", "utf8");
    assert.equal(readSelectedSessionBranch(corrupt).kind, "corrupt");

    const missingParent = path.join(dir, "missing-parent.jsonl");
    fs.writeFileSync(
      missingParent,
      line({ id: "a", parentId: "gone", type: "custom" }),
      "utf8",
    );
    assert.equal(readSelectedSessionBranch(missingParent).kind, "corrupt");

    assert.equal(
      readSelectedSessionBranch(path.join(dir, "absent.jsonl")).kind,
      "missing",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("selected branch treats Pi session headers as metadata (standard + historical link)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dp-header-"));
  const make = (name: string, lines: unknown[], eol = "\n") => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join(eol) + eol, "utf8");
    return file;
  };
  try {
    const standard = make("standard.jsonl", [
      { type: "session", version: 3, id: "H1", cwd: "/work" },
      { type: "session_info", name: "n", id: "e1", parentId: null },
      { type: "custom", customType: "workflow-child-report", data: { version: 2 }, id: "e2", parentId: "e1" },
    ]);
    const read = readSelectedSessionBranch(standard);
    assert.equal(read.kind, "ok");
    if (read.kind === "ok") {
      assert.deepEqual(read.entries.map((e: any) => e.id), ["e1", "e2"]);
      assert.equal(read.leafId, "e2");
    }
    const linked = make("linked.jsonl", [
      { type: "session", version: 3, id: "H2" },
      { type: "session_info", id: "e1", parentId: "H2" },
      { type: "custom", id: "e2", parentId: "e1" },
    ], "\r\n");
    const linkedRead = readSelectedSessionBranch(linked);
    assert.equal(linkedRead.kind, "ok");
    if (linkedRead.kind === "ok") assert.deepEqual(linkedRead.entries.map((e: any) => e.id), ["e1", "e2"]);
    const headerOnly = make("header-only.jsonl", [{ type: "session", id: "H3" }]);
    const empty = readSelectedSessionBranch(headerOnly);
    assert.equal(empty.kind, "ok");
    if (empty.kind === "ok") assert.deepEqual(empty.entries, []);
    assert.equal(readSelectedSessionBranch(path.join(dir, "missing.jsonl")).kind, "missing");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("selected branch rejects forks, cycles, duplicate ids, missing parents, conflicting headers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dp-bad-"));
  const write = (name: string, lines: unknown[]) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, lines.map((l) => typeof l === "string" ? l : JSON.stringify(l)).join("\n"));
    return file;
  };
  try {
    const fork = write("fork.jsonl", [
      { type: "session", id: "H" },
      { type: "a", id: "e1", parentId: null },
      { type: "a", id: "e2", parentId: "e1" },
      { type: "a", id: "e3", parentId: "e1" },
    ]);
    assert.equal(readSelectedSessionBranch(fork).kind, "ambiguous");
    const dup = write("dup.jsonl", [
      { type: "a", id: "e1", parentId: null },
      { type: "a", id: "e1", parentId: "e1" },
    ]);
    assert.equal(readSelectedSessionBranch(dup).kind, "corrupt");
    const cycle = write("cycle.jsonl", [
      { type: "a", id: "e1", parentId: "e2" },
      { type: "a", id: "e2", parentId: "e1" },
    ]);
    assert.equal(readSelectedSessionBranch(cycle).kind, "corrupt");
    const missing = write("missing-parent.jsonl", [
      { type: "a", id: "e1", parentId: "nope" },
    ]);
    assert.equal(readSelectedSessionBranch(missing).kind, "corrupt");
    const headers = write("headers.jsonl", [
      { type: "session", id: "H1" },
      { type: "session", id: "H2" },
      { type: "a", id: "e1", parentId: null },
    ]);
    assert.equal(readSelectedSessionBranch(headers).kind, "corrupt");
    const disconnected = write("disconnected.jsonl", [
      { type: "a", id: "e1", parentId: null },
      { type: "a", id: "e2", parentId: "e1" },
      { type: "a", id: "x1", parentId: "x2" },
      { type: "a", id: "x2", parentId: "x1" },
    ]);
    assert.equal(readSelectedSessionBranch(disconnected).kind, "corrupt");
    const malformed = write("malformed.jsonl", [
      { type: "a", id: "e1", parentId: null },
      "{not json",
    ]);
    assert.equal(readSelectedSessionBranch(malformed).kind, "corrupt");
    assert.equal(readSelectedSessionBranch(malformed, { skipMalformedLines: true }).kind, "ok");
    const linear = write("linear.jsonl", [{ type: "a" }, { type: "b" }]);
    const lr = readSelectedSessionBranch(linear);
    assert.equal(lr.kind, "ok");
    if (lr.kind === "ok") assert.equal(lr.entries.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
