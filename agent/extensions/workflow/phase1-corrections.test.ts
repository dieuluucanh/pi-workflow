/**
 * Phase 1 corrections — focused pure tests for the audited defects.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { createProgressLedger } from "./direct-build-progress.ts";
import { matchVerificationCommand } from "./direct-build-shell.ts";
import {
  acceptedKnownVerificationFailure,
  KNOWN_VERIFY_ERROR_LINE,
  parseVerificationPlan,
} from "./direct-build-verification.ts";
import { branchIdentity, shouldAppendSnapshot } from "./orchestrator-snapshot.ts";
import {
  ORCHESTRATOR_CHILD_VERSION,
  buildOrchestratorChildKickoff,
  type OrchestratorChildContext,
} from "./orchestrator-child-contract.ts";
import { createPerfRecorder, ORCHESTRATOR_PERF_VERSION } from "./orchestrator-perf.ts";
import { evaluatePerfDocument } from "./orchestrator-perf-eval.ts";
import { tmpProject } from "./test-support.ts";

test("phase1 shell: quote-aware argv and disallowed env overrides", () => {
  const { root, cwd } = tmpProject();
  const tmpdir = path.join(root, "tmp");
  fs.mkdirSync(tmpdir, { recursive: true });
  const quoted = [{ id: "q", command: `node -e "console.log('ok')"` }];
  const matched = matchVerificationCommand(
    `node -e "console.log('ok')"`,
    quoted,
    { cwd, tmpdir, shell: "bash" } as any,
  );
  assert.equal(matched.matched, true);

  const base = [{ id: "v1", command: "npm test" }];
  const disallowed = matchVerificationCommand(
    "PATH=/tmp/bin npm test",
    base,
    { cwd, tmpdir, shell: "bash" } as any,
  );
  assert.equal(disallowed.matched, false);

  const ps = matchVerificationCommand(
    `cd ${cwd.replace(/\\/g, "/")} && npm test`,
    base,
    { cwd, tmpdir, shell: "powershell" } as any,
  );
  assert.equal(ps.matched, false);
});

test("phase1 shell: duplicate obligations are ambiguous rather than silently reusing one", () => {
  const { root, cwd } = tmpProject();
  const tmpdir = path.join(root, "tmp");
  fs.mkdirSync(tmpdir, { recursive: true });
  const duplicate = [
    { id: "v1", command: "npm test", rowRefs: [] },
    { id: "v2", command: "npm test", rowRefs: ["2"] },
  ];
  const result = matchVerificationCommand("npm test", duplicate as any, {
    cwd,
    tmpdir,
    shell: "bash",
  } as any);
  assert.equal(result.matched, false);
  if (!result.matched) assert.equal(result.reason, "ambiguous");
});

test("phase1 verification: temp setup/cleanup lines are setup, not command gates", () => {
  const parsed = parseVerificationPlan(
    [
      "## Verification",
      "",
      "```bash",
      'tmp="$(mktemp -d)"',
      'wintmp="$(cygpath -w "$tmp")"',
      'mkdir -p "$tmp/.pi/agent"',
      "npm test",
      'rm -rf "$tmp"',
      "```",
    ].join("\n"),
  );
  assert.deepEqual(parsed.obligations.map((o) => o.command), ["npm test"]);
  assert.ok(parsed.setup?.some((line) => line.startsWith('tmp="$(mktemp -d)"')));
  assert.ok(parsed.setup?.some((line) => line.startsWith("rm -rf")));
});

test("phase1 verification: only the sole documented verify false positive is accepted", () => {
  const command = "npm run verify -- --packages workflow";
  const known = `     ${KNOWN_VERIFY_ERROR_LINE}`;
  assert.equal(acceptedKnownVerificationFailure(command, 1, known), true);
  assert.equal(
    acceptedKnownVerificationFailure(command, 1, `${known}\n     ✗ other.ts: import "x" is not declared in dependencies`),
    false,
  );
  assert.equal(acceptedKnownVerificationFailure(command, 0, known), false);
});

test("phase1 verification: explicit unsupported verification prose is reported, never dropped", () => {
  const parsed = parseVerificationPlan(
    [
      "## Verification",
      "",
      "- `npm test`",
      "- Manually inspect the rendered result in the desktop app.",
      "- The operator must confirm the deployment dashboard is green.",
    ].join("\n"),
  );
  assert.ok(parsed.obligations.some((o) => o.command === "npm test"));
  assert.ok(
    (parsed as any).unsupported?.length >= 2,
    "explicit manual requirements must be represented",
  );
});

test("phase1 progress: reopening and re-closing the same completed row is not new progress", () => {
  const ledger = createProgressLedger();
  const first = ledger.observe({ rowRef: "1", completedIds: ["1"] });
  assert.equal(first.meaningful, true);
  const reopened = ledger.observe({ rowRef: "2" });
  assert.equal(reopened.meaningful, false);
  const reclosed = ledger.observe({ rowRef: "2", completedIds: ["1"] });
  assert.equal(reclosed.meaningful, false);
});

test("phase1 snapshot: workflow-only branch rewind is a different branch and unknown always appends", () => {
  const branchA = [
    { type: "message", id: "m1" },
    { type: "workflow", customType: "workflow", id: "w1", data: { todos: ["a"] } },
  ];
  const branchB = [
    { type: "message", id: "m1" },
    { type: "workflow", customType: "workflow", id: "w2", data: { todos: ["b"] } },
  ];
  assert.notEqual(branchIdentity(branchA), branchIdentity(branchB));
  assert.equal(shouldAppendSnapshot({ key: "same", identity: "unknown" }, "unknown", "same"), true);
});

test("phase1 child contract: acceptance command renders canonical argv and expected exit", () => {
  const context: OrchestratorChildContext = {
    version: ORCHESTRATOR_CHILD_VERSION,
    hardConstraints: [],
    forbiddenTools: [],
    shellQuarantine: false,
    runId: "run-1",
    taskId: "task-1",
    attemptId: "attempt-1",
    ref: "1",
    total: 1,
    parentSessionRef: "parent",
    mode: "build",
    mayOrchestrate: false,
    createdAt: 1,
  };
  const kickoff = buildOrchestratorChildKickoff({
    context,
    row: {
      ref: "1",
      text: "Run checks",
      acceptance: [
        {
          id: "a1",
          text: "tests pass",
          state: "pending",
          check: { kind: "command", argv: ["npm", "test"], exitCode: 0 },
        } as any,
      ],
    },
  });
  assert.match(kickoff, /argv/i);
  assert.match(kickoff, /npm/);
  assert.match(kickoff, /exit/i);
});

test("phase1 perf: record with measured duration has true start and end timestamps", () => {
  let now = 1_000;
  const recorder = createPerfRecorder({
    enabled: true,
    clock: { kind: "fake", now: () => now },
  });
  recorder.record("tool.call", { durationMs: 250, outcome: "ok" } as any);
  now = 1_300;
  const event = recorder.snapshot().events[0]!;
  assert.equal(event.endedAt, 1_000);
  assert.equal(event.startedAt, 750);
  assert.equal(event.ms, 250);
});

test("phase1 perf eval: overlapping child intervals count their union once", () => {
  const document = {
    version: ORCHESTRATOR_PERF_VERSION,
    enabled: true,
    clockKind: "fake" as const,
    events: [
      {
        spanId: "s1",
        phase: "child.initial" as const,
        outcome: "ok" as const,
        startedAt: 0,
        endedAt: 1_000,
        ms: 1_000,
        exclusiveMs: 1_000,
      },
      {
        spanId: "s2",
        phase: "child.repair" as const,
        outcome: "ok" as const,
        startedAt: 500,
        endedAt: 1_500,
        ms: 1_000,
        exclusiveMs: 1_000,
      },
    ],
    dropped: 0,
    open: 0,
  };
  const evaluation = evaluatePerfDocument(document);
  assert.equal(evaluation.activeChildIntervals.count, 2);
  assert.equal(evaluation.activeChildIntervals.ms, 1_500);
});
