/**
 * Command-criterion identity and relevance.
 *
 * A machine check is about one command intent, not a substring. These tests
 * pin the failure modes the incident exposed: pipes masking the real status,
 * `echo`/quoted text matching a criterion, an old pass surviving a later
 * mutation, and an unrelated probe vetoing a different proven check.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { classifyCommandMatch } from "./orchestrator-command-match.ts";
import { evaluateAcceptanceCriteria } from "./orchestrator-accept.ts";
import { buildChildReport } from "./orchestrator-report.ts";
import type { OrchestratorAttemptEvidence } from "./orchestrator-evidence.ts";
import type { OrchestratorAcceptanceItem } from "./orchestrator-run.ts";

function evidence(
  commands: OrchestratorAttemptEvidence["commands"],
  mutations: OrchestratorAttemptEvidence["mutations"] = [],
): OrchestratorAttemptEvidence {
  return {
    capturedAt: 20,
    baseline: {
      kind: "git",
      root: "C:/repo",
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
      changedPaths: ["src/a.ts"],
      truncated: false,
      preExistingDirtyCount: 0,
      committedPaths: [],
      coverage: {
        complete: true,
        reasons: [],
        baselineDirty: 0,
        fingerprinted: 0,
        unreadable: 0,
        unchangedDirty: 0,
        sameStatusChanged: 0,
        restoredOrRemoved: 0,
        unattributed: 0,
        truncated: false,
      },
    },
    commands,
    mutations,
    skipped: [],
    notes: [],
  };
}

function cmd(
  command: string,
  overrides: Partial<OrchestratorAttemptEvidence["commands"][number]> = {},
): OrchestratorAttemptEvidence["commands"][number] {
  return {
    id: overrides.id ?? command,
    tool: "bash",
    command,
    status: "exit",
    exitCode: 0,
    durationMs: 5,
    observedAt: 10,
    redacted: false,
    commandTruncated: false,
    ...overrides,
  };
}

const TESTS_CHECK: OrchestratorAcceptanceItem = {
  id: "tests",
  text: "npm test passes",
  state: "pending",
  check: { kind: "command", match: "npm test", exitCode: 0 },
};

test("criterion identity is argv, not a substring of shell text", () => {
  assert.equal(
    classifyCommandMatch("npm test", { match: "npm test" }).kind,
    "legacy",
  );
  assert.equal(
    classifyCommandMatch("npm test -- --runInBand", { match: "npm test" }).kind,
    "legacy",
    "trailing args keep the same intent",
  );
  assert.equal(
    classifyCommandMatch('echo "npm test"', { match: "npm test" }).kind,
    "none",
    "a quoted argument is not an invocation",
  );
  assert.equal(
    classifyCommandMatch("npm test | tail -5", { match: "npm test" }).kind,
    "masked",
  );
  assert.equal(
    classifyCommandMatch("echo ok && npm test", { match: "npm test" }).kind,
    "masked",
  );
  assert.equal(
    classifyCommandMatch("npm run test", { match: "npm test" }).kind,
    "none",
  );
  assert.equal(
    classifyCommandMatch("npm test", { argv: ["npm", "test"] }).kind,
    "argv",
  );
});

test("an earlier failure replaced by a later pass is satisfied", () => {
  const result = evaluateAcceptanceCriteria({
    items: [TESTS_CHECK],
    outcome: "settled",
    todos: undefined,
    evidence: evidence([
      cmd("npm test", { id: "a", status: "exit", exitCode: 1, seq: 1 }),
      cmd("npm test", { id: "b", status: "exit", exitCode: 0, seq: 2 }),
    ]),
  });
  assert.equal(result.machineSatisfied, true);
  assert.equal(result.itemResults[0]?.state, "satisfied");
});

test("a later failure supersedes an earlier pass", () => {
  const result = evaluateAcceptanceCriteria({
    items: [TESTS_CHECK],
    outcome: "settled",
    todos: undefined,
    evidence: evidence([
      cmd("npm test", { id: "a", seq: 1 }),
      cmd("npm test", { id: "b", status: "exit", exitCode: 1, seq: 2 }),
    ]),
  });
  assert.equal(result.machineSatisfied, false);
  assert.match(result.itemResults[0]?.reason ?? "", /did not exit 0/);
});

test("a pass before the last mutation is stale and must be rerun", () => {
  const result = evaluateAcceptanceCriteria({
    items: [TESTS_CHECK],
    outcome: "settled",
    todos: undefined,
    evidence: evidence(
      [cmd("npm test", { id: "a", observedAt: 10 })],
      [{ path: "src/a.ts", tool: "edit", observedAt: 15 }],
    ),
  });
  assert.equal(result.machineSatisfied, false);
  assert.match(result.itemResults[0]?.reason ?? "", /before the last observed mutation/);
});

test("a masked pipeline is never proof even when it printed success", () => {
  const result = evaluateAcceptanceCriteria({
    items: [{ ...TESTS_CHECK, check: { kind: "command", argv: ["npm", "test"], exitCode: 0 } }],
    outcome: "settled",
    todos: undefined,
    evidence: evidence([
      cmd("npm test 2>&1 | tail -5", { id: "a", exitCode: 0 }),
    ]),
  });
  assert.equal(result.machineSatisfied, false);
  assert.match(result.itemResults[0]?.reason ?? "", /compound\/pipelined/);
});

test("a declared nonzero exit can be satisfied", () => {
  const result = evaluateAcceptanceCriteria({
    items: [
      {
        ...TESTS_CHECK,
        check: { kind: "command", match: "git diff --exit-code", exitCode: 1 },
      },
    ],
    outcome: "settled",
    todos: undefined,
    evidence: evidence([
      cmd("git diff --exit-code", { id: "a", status: "exit", exitCode: 1 }),
    ]),
  });
  assert.equal(result.machineSatisfied, true);
});

test("an unrelated failed probe does not veto a proven declared check", () => {
  const report = buildChildReport({
    outcome: "settled",
    summary: "ran the row",
    todos: [{ step: 1, text: "Run the row", completed: true, status: "completed" }],
    checklist: [
      {
        id: "tests",
        text: "npm test passes",
        state: "satisfied",
        machine: true,
        check: { kind: "command", match: "npm test", exitCode: 0 },
      },
    ],
    evidence: {
      baseline: { kind: "git", root: "C:/repo", head: "a".repeat(40) },
      changedPaths: ["src/a.ts"],
      changedPathsTruncated: false,
      preExistingDirty: 0,
      coverage: {
        complete: true,
        reasons: [],
        baselineDirty: 0,
        fingerprinted: 0,
        unreadable: 0,
        unchangedDirty: 0,
        sameStatusChanged: 0,
        restoredOrRemoved: 0,
        unattributed: 0,
        truncated: false,
      },
      commands: [
        cmd("grep -n missing src/a.ts", { id: "g", status: "exit", exitCode: 1 }),
        cmd("npm test", { id: "t", seq: 2 }),
      ],
      mutations: [],
      skipped: [],
      notes: [],
    },
  });
  assert.match(report, /incidental command did not exit 0/);
  assert.doesNotMatch(report, /required command failed/);
});

test("a declared failing check still blocks", () => {
  const report = buildChildReport({
    outcome: "settled",
    summary: "ran the row",
    todos: [{ step: 1, text: "Run the row", completed: true, status: "completed" }],
    checklist: [
      {
        id: "tests",
        text: "npm test passes",
        state: "pending",
        machine: true,
        check: { kind: "command", match: "npm test", exitCode: 0 },
      },
    ],
    evidence: {
      baseline: { kind: "git", root: "C:/repo", head: "a".repeat(40) },
      changedPaths: ["src/a.ts"],
      changedPathsTruncated: false,
      preExistingDirty: 0,
      coverage: {
        complete: true,
        reasons: [],
        baselineDirty: 0,
        fingerprinted: 0,
        unreadable: 0,
        unchangedDirty: 0,
        sameStatusChanged: 0,
        restoredOrRemoved: 0,
        unattributed: 0,
        truncated: false,
      },
      commands: [cmd("npm test", { id: "t", status: "exit", exitCode: 1 })],
      mutations: [],
      skipped: [],
      notes: [],
    },
  });
  assert.match(report, /required command failed/);
  assert.match(report, /^Row acceptance: not evaluated/m);
});
