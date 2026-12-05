/**
 * Workflow Extension — the Orchestrator child transcript/status formatters.
 *
 * The status string is shared by the footer, the operator text and the host
 * contributions, so these tests pin the truth it must never lose: the child's
 * identity, the model that actually runs, context, tokens, elapsed time and its
 * local todo counters — on exactly one line.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatOrchestratorChildProgress,
  formatOrchestratorChildStatus,
  isTodoChildAvailable,
  type TodoChildLaunchClaim,
} from "./orchestrator-child-view.ts";
import type { OrchestratorChildState } from "./orchestrator-child-controller.ts";

function state(over: Partial<OrchestratorChildState> = {}): OrchestratorChildState {
  return {
    phase: "running",
    taskId: "task-2",
    attemptId: "a1",
    sessionId: "s1",
    ref: "2",
    total: 7,
    modelLabel: "open/muse-spark",
    startedAt: 1_000,
    todos: [],
    ...over,
  };
}

test("child status: idle and disposed render nothing", () => {
  assert.equal(formatOrchestratorChildStatus(undefined), "");
  assert.equal(formatOrchestratorChildStatus(state({ phase: "idle" })), "");
  assert.equal(formatOrchestratorChildStatus(state({ phase: "disposed" })), "");
});

test("a released child is NOT available to the panel", () => {
  const epoch = { sessionGeneration: 1, branchGeneration: 0 };
  const claim: TodoChildLaunchClaim = {
    runId: "run-1",
    ref: "2",
    launchAttemptId: "a1",
    epoch,
  };
  assert.equal(isTodoChildAvailable(undefined, "run-1", claim, epoch), false);
  assert.equal(
    isTodoChildAvailable({ phase: "running", ref: "2", attemptId: "a1" }, "run-1", claim, epoch),
    true,
    "the current owned launch keeps the child panel",
  );
  assert.equal(
    isTodoChildAvailable({ phase: "reported", ref: "2", attemptId: "a2" }, "run-1", claim, epoch),
    true,
    "a retained report stays visible even after a Continue round records a new attempt",
  );
  assert.equal(
    isTodoChildAvailable({ phase: "idle", ref: "2", attemptId: "a1" }, "run-1", claim, epoch),
    false,
    "a released snapshot is never the panel again",
  );
  assert.equal(
    isTodoChildAvailable({ phase: "disposed", ref: "2", attemptId: "a1" }, "run-1", claim, epoch),
    false,
  );
  assert.equal(
    isTodoChildAvailable({ phase: "starting", ref: "2", attemptId: "a1" }, "run-1", claim, epoch),
    true,
    "starting is matched before its attempt reaches the ledger",
  );
  assert.equal(
    isTodoChildAvailable({ phase: "starting", ref: "2", attemptId: "other" }, "run-1", claim, epoch),
    false,
  );
  assert.equal(
    isTodoChildAvailable({ phase: "running", ref: "2", attemptId: "a1" }, "run-2", claim, epoch),
    false,
    "another bound run cannot show this child",
  );
  assert.equal(
    isTodoChildAvailable({ phase: "running", ref: "3", attemptId: "a1" }, "run-1", claim, epoch),
    false,
  );
  assert.equal(
    isTodoChildAvailable(
      { phase: "running", ref: "2", attemptId: "a1" },
      "run-1",
      claim,
      { ...epoch, sessionGeneration: 2 },
    ),
    false,
    "a new session lifetime detaches the claim",
  );
  assert.equal(
    isTodoChildAvailable(
      { phase: "running", ref: "2", attemptId: "a1" },
      "run-1",
      claim,
      { ...epoch, branchGeneration: 1 },
    ),
    false,
    "a rewind detaches TODO presentation even for a still-owned child",
  );
  assert.equal(
    isTodoChildAvailable({ phase: "running", ref: "2", attemptId: "a1" }, "run-1", undefined, epoch),
    false,
    "without a launch claim there is no presentation ownership",
  );
});

test("child status: carries phase, model, stats and elapsed without counters", () => {
  const line = formatOrchestratorChildStatus(
    state({
      stats: {
        model: { provider: "open", id: "muse-spark", thinking: "high" },
        tokens: {
          input: 12_000,
          output: 3_000,
          cacheRead: 0,
          cacheWrite: 0,
          total: 15_000,
        },
        context: { tokens: 86_000, contextWindow: 200_000, percent: 43 },
      },
      todos: [
        { step: 1, text: "a", completed: true },
        { step: 2, text: "b", completed: true },
        { step: 3, text: "c", completed: false },
        { step: 4, text: "d", completed: false },
        { step: 5, text: "e", completed: false },
      ],
    }),
    84_000, // now
  );
  assert.equal(
    line,
    "child running · open/muse-spark · ctx 43% (86k/200k) · ↑12k ↓3.0k · 01:23",
  );
  assert.doesNotMatch(line, /\d+\/\d+/, "no row pointer");
  assert.doesNotMatch(line, /todos/, "no child todo counter");
  assert.equal(line.includes("\n"), false);
});

test("child status: a paused child freezes elapsed at pausedAt", () => {
  const line = formatOrchestratorChildStatus(
    state({ phase: "paused", pausedAt: 61_000 }),
    999_000,
  );
  assert.equal(line, "child paused · open/muse-spark · 01:00");
});

test("child status: a pause still settling says pausing, not paused", () => {
  assert.equal(
    formatOrchestratorChildStatus(
      state({ phase: "paused", pausePending: true, pausedAt: 61_000 }),
      999_000,
    ),
    "child pausing · open/muse-spark · 01:00",
  );
});

test("child status: a provider retry says retrying, not running", () => {
  assert.equal(
    formatOrchestratorChildStatus(state({ retrying: true }), 84_000),
    "child retrying · open/muse-spark · 01:23",
  );
});

test("child status: settling is reported as verifying", () => {
  assert.equal(
    formatOrchestratorChildStatus(state({ phase: "settling", startedAt: 0 }), 5_000),
    "child verifying · open/muse-spark · 00:05",
  );
});

test("child status: without stats it keeps the model and nothing invented", () => {
  assert.equal(
    formatOrchestratorChildStatus(
      state({
        startedAt: undefined,
        todos: [{ step: 1, text: "a", completed: true }],
      }),
    ),
    "child running · open/muse-spark",
  );
});

test("child progress: the compact band detail names the tool and todos", () => {
  assert.equal(
    formatOrchestratorChildProgress(
      state({
        lastTool: "read src/app.ts",
        todos: [
          { step: 1, text: "a", completed: true },
          { step: 2, text: "b", completed: true },
          { step: 3, text: "c", completed: false },
        ],
      }),
    ),
    "read src/app.ts · 2/3 todos",
  );
  assert.equal(formatOrchestratorChildProgress(undefined), "");
  assert.equal(
    formatOrchestratorChildProgress(state({ phase: "disposed" })),
    "",
  );
});

test("child status: hostile content stays on one bounded line", () => {
  const line = formatOrchestratorChildStatus(
    state({
      modelLabel: "open/mod\nel",
      lastTool: "tool\twith\ttabs",
      todos: [{ step: 1, text: "a\nb", completed: false }],
    }),
  );
  assert.equal(/[\r\n\t]/.test(line), false);
  assert.ok(line.length < 160, `bounded: ${line.length}`);
});

// ── Warm/released guidance: only an owned launch owns the panel ───────

test("a report-ready child is warm, while a released one detaches", () => {
  const epoch = { sessionGeneration: 4, branchGeneration: 2 };
  const claim: TodoChildLaunchClaim = {
    runId: "run-1",
    ref: "2",
    launchAttemptId: "a1",
    epoch,
  };
  assert.equal(
    isTodoChildAvailable({ phase: "reported", ref: "2", attemptId: "a1" }, "run-1", claim, epoch),
    true,
    "a retained report is still the current launch",
  );
  assert.equal(
    isTodoChildAvailable({ phase: "idle", ref: "2", attemptId: "a1" }, "run-1", claim, epoch),
    false,
    "release hands the panel back immediately",
  );
  assert.equal(
    isTodoChildAvailable({ phase: "running", ref: "2", attemptId: "a1" }, "run-1", claim, {
      sessionGeneration: 4,
      branchGeneration: 3,
    }),
    false,
  );
});

test("a report-ready child keeps its whole status line, without settle wording", () => {
  const line = formatOrchestratorChildStatus(state({ phase: "reported" }));
  assert.match(line, /report ready/);
  assert.doesNotMatch(line, /settled|released|idle/i);
});

test("a paused child stays paused, not reported or released", () => {
  const line = formatOrchestratorChildStatus(
    state({ phase: "paused", pausedAt: 4_000 }),
  );
  assert.match(line, /paused/);
  assert.doesNotMatch(line, /report ready|settled|released/i);
});
