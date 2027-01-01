/**
 * Direct Build explicit verification binding — pure unit tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  classifyInputComparison,
  describeOpenVerification,
  dispositionFor,
  normalizeVerificationCommand,
  parseVerificationPlan,
  planWideOutstanding,
  rowVerificationBlockers,
  summarizeVerification,
  type VerificationObligation,
  type VerificationReceipt,
} from "./direct-build-verification.ts";

const PLAN = [
  "# Plan: fixture",
  "",
  "## Steps",
  "",
  "1. implement alpha",
  "2. implement beta",
  "",
  "## Verification",
  "",
  "```bash",
  "npm run typecheck",
  "npm test",
  "# a comment is not a command",
  "```",
  "",
  "### Row 2",
  "",
  "- `npm run focused`",
  "",
  "- Row 2: `npm run other`",
  "- `npm run optional-check` (optional)",
  "- `<placeholder command>`",
  "- WAIVED: `npm run legacy` -- replaced by the new suite",
  "",
  "## Notes",
  "",
  "```bash",
  "not-a-gate",
  "```",
].join("\n");

function obligation(over: Partial<VerificationObligation> = {}): VerificationObligation {
  return { id: "v1", command: "npm test", rowRefs: [], source: "verification", ...over };
}

function receipt(over: Partial<VerificationReceipt> = {}): VerificationReceipt {
  return {
    obligationId: "v1",
    invocationId: "call-1",
    exitCode: 0,
    passed: true,
    workspaceRevision: "rev-1",
    ...over,
  };
}

test("verification: only explicit required commands are gates", () => {
  const parsed = parseVerificationPlan(PLAN);
  assert.deepEqual(
    parsed.obligations.map((o) => [o.command, o.rowRefs]),
    [
      ["npm run typecheck", []],
      ["npm test", []],
      ["npm run focused", ["2"]],
      ["npm run other", ["2"]],
    ],
  );
  // Optional, placeholder and commented lines are advisory.
  assert.ok(!parsed.obligations.some((o) => o.command.includes("optional")));
  // The Notes section is outside `## Verification`.
  assert.ok(!parsed.obligations.some((o) => o.command === "not-a-gate"));
});

test("verification: an explicit plan waiver is recorded, not a gate", () => {
  const parsed = parseVerificationPlan(PLAN);
  assert.deepEqual(parsed.waivers, [
    { command: "npm run legacy", reason: "replaced by the new suite" },
  ]);
});

test("verification: a plan without the section has no gates", () => {
  assert.deepEqual(parseVerificationPlan("# Plan\n\n## Steps\n\n1. do it\n"), {
    obligations: [],
    waivers: [],
    setup: [],
  });
});

test("verification: command identity is whitespace-normalised only", () => {
  assert.equal(normalizeVerificationCommand("  $ npm   test  "), "npm test");
});

test("verification: missing, stale, failed, blocked and waived dispositions", () => {
  const gate = obligation();
  assert.equal(dispositionFor(gate, [], "rev-1"), "outstanding");
  assert.equal(dispositionFor(gate, [receipt()], "rev-1"), "passed");
  assert.equal(
    dispositionFor(gate, [receipt()], "rev-2"),
    "outstanding",
    "a later relevant change makes the receipt stale",
  );
  assert.equal(
    dispositionFor(gate, [receipt({ passed: false, exitCode: 1 })], "rev-1"),
    "failed",
  );
  assert.equal(
    dispositionFor(gate, [], "rev-1", new Set(["v1"])),
    "blocked",
  );
  assert.equal(
    dispositionFor(gate, [], "rev-1", new Set(), [
      { command: "npm test", reason: "not applicable" },
    ]),
    "waived",
  );
});

test("verification: row gates and plan-wide gates are separate", () => {
  const rowGate = obligation({ id: "v2", command: "npm run focused", rowRefs: ["2"] });
  const wideGate = obligation({ id: "v1", command: "npm test" });
  const receipts = [receipt({ obligationId: "v1" })];
  assert.deepEqual(
    rowVerificationBlockers({
      rowRef: "2",
      obligations: [rowGate, wideGate],
      receipts,
      currentRevision: "rev-1",
    }).map((o) => o.id),
    ["v2"],
  );
  assert.deepEqual(
    planWideOutstanding({
      obligations: [rowGate, wideGate],
      receipts,
      currentRevision: "rev-1",
    }),
    [],
  );
});

test("verification: the summary counts real dispositions and lists open gates", () => {
  const summary = summarizeVerification({
    obligations: [
      obligation({ id: "v1" }),
      obligation({ id: "v2", command: "npm run focused", rowRefs: ["2"] }),
      obligation({ id: "v3", command: "npm run legacy" }),
    ],
    receipts: [receipt({ obligationId: "v1" })],
    currentRevision: "rev-1",
    waivers: [{ command: "npm run legacy", reason: "replaced" }],
  });
  assert.equal(summary.passed, 1);
  assert.equal(summary.waived, 1);
  assert.equal(summary.outstanding, 1);
  assert.deepEqual(summary.open.map((o) => o.id), ["v2"]);
  assert.deepEqual(summary.passedIds, ["v1"]);
  assert.deepEqual(summary.openIds, ["v2"]);
  assert.equal(summary.dispositions.v1, "passed");
  assert.equal(summary.dispositions.v3, "waived");
  assert.match(describeOpenVerification(summary.open), /v2/);
});

test("verification: setup commands are not gates", () => {
  const plan = [
    "## Verification",
    "",
    "```bash",
    "mkdir -p .pi/tmp-fixture",
    "cp a.txt b.txt",
    "npm test",
    "```",
  ].join("\n");
  const parsed = parseVerificationPlan(plan);
  assert.deepEqual(parsed.obligations.map((o) => o.command), ["npm test"]);
  assert.deepEqual(parsed.setup, ["mkdir -p .pi/tmp-fixture", "cp a.txt b.txt"]);
});

test("verification: the disposable marker and the bounded prose fallback mark only named commands", () => {
  const markerPlan = [
    "## Verification",
    "",
    "- `npm run check:policy`",
    "- `npm test`",
    "",
    "- REQUIRES-DISPOSABLE-ENV: `check:policy`",
  ].join("\n");
  const marked = parseVerificationPlan(markerPlan);
  assert.equal(marked.obligations[0].requiresDisposableEnv, true);
  assert.equal(marked.obligations[1].requiresDisposableEnv, undefined);

  const prosePlan = [
    "## Verification",
    "",
    "- `npm run check:policy`",
    "- `npm run check:read-policy`",
    "- `npm test`",
    "",
    "`check:policy` / `check:read-policy` may write global settings: run them only with disposable policy settings.",
  ].join("\n");
  const prose = parseVerificationPlan(prosePlan);
  assert.equal(prose.obligations[0].requiresDisposableEnv, true);
  assert.equal(prose.obligations[1].requiresDisposableEnv, true);
  assert.equal(prose.obligations[2].requiresDisposableEnv, undefined);
});

test("verification: describeOpenVerification never silently hides obligations after six", () => {
  const obligations = Array.from({ length: 8 }, (_, i) => ({
    id: `v${i + 1}`,
    command: `npm run check${i + 1}`,
    rowRefs: [] as string[],
    source: "verification",
  }));
  const text = describeOpenVerification(obligations);
  assert.match(text, /v8/);
  assert.doesNotMatch(text, /v9/);
  const limited = describeOpenVerification(obligations, { limit: 3, totalOpen: 8 });
  assert.match(limited, /\+5 more, 8 open/);
});

// ── Step 9: explicit coverage outcomes (no null-as-change shortcut) ────

test("IC1: a complete, empty git delta accepts the check in a huge repo", () => {
  const r = classifyInputComparison({
    baselineKind: "git",
    deltaAvailable: true,
    deltaComplete: true,
    changedPathCount: 0,
    // No fingerprint at all: the bounded scan refused on size — irrelevant
    // because the git baseline covered the inputs.
    fingerprintBefore: null,
    fingerprintAfter: null,
  });
  assert.deepEqual(r, { result: "unchanged" });
});

test("IC2: a proven delta over the union reports changed, distinctly", () => {
  const r = classifyInputComparison({
    baselineKind: "git",
    deltaAvailable: true,
    deltaComplete: true,
    changedPathCount: 2,
  });
  assert.equal(r.result, "changed");
});

test("IC3: a truncated/unreadable git delta is INCOMPLETE, never changed and never unchanged", () => {
  const r = classifyInputComparison({
    baselineKind: "git",
    deltaAvailable: true,
    deltaComplete: false,
    deltaReason: "the dirty path list was truncated",
    changedPathCount: 0,
  });
  assert.equal(r.result, "incomplete");
  assert.match(r.reason ?? "", /truncated/);
});

test("IC4: an over-large plain workspace is incomplete with a safe reason", () => {
  const r = classifyInputComparison({
    baselineKind: "plain",
    fingerprintBefore: null,
    fingerprintCoverageBefore: "incomplete",
    fingerprintIncompleteReason:
      "the workspace exceeds the bounded 400-file content scan",
  });
  assert.equal(r.result, "incomplete");
  assert.match(r.reason ?? "", /400-file/);
});

test("IC5: matching complete fingerprints accept; differing ones fail", () => {
  assert.deepEqual(
    classifyInputComparison({
      fingerprintBefore: "abc",
      fingerprintAfter: "abc",
      fingerprintCoverageBefore: "complete",
      fingerprintCoverageAfter: "complete",
    }),
    { result: "unchanged" },
  );
  assert.equal(
    classifyInputComparison({
      fingerprintBefore: "abc",
      fingerprintAfter: "abd",
      fingerprintCoverageBefore: "complete",
      fingerprintCoverageAfter: "complete",
    }).result,
    "changed",
  );
});

test("IC6: an unreadable relevant file is incomplete, not a silent pass", () => {
  const r = classifyInputComparison({
    fingerprintBefore: "abc",
    fingerprintAfter: "abc",
    fingerprintCoverageBefore: "complete",
    fingerprintCoverageAfter: "incomplete",
    fingerprintIncompleteReason: "1 relevant file(s) could not be read within policy",
  });
  assert.equal(r.result, "incomplete");
});
