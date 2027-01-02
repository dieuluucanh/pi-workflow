/**
 * Direct Build continuation policy — pure unit tests.
 *
 * No host, no SDK, no filesystem: these pin the classifier, the budget
 * accounting and the settlement decision that `index.ts` wires to Pi.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BUILD_CONTINUATION_LIMITS,
  BUILD_LENGTH_RECOVERY_DIRECTIVE,
  buildContinuationDraft,
  buildMissionBlock,
  buildPauseNotice,
  createBuildContinuationController,
  detectBuildContinuationIntent,
  readTerminalAssistantFacts,
  isExplicitTodoListRequest,
  type BoundaryFacts,
  type BuildScopeSnapshot,
} from "./direct-build-continuation.ts";

function scope(over: Partial<BuildScopeSnapshot> = {}): BuildScopeSnapshot {
  return {
    mode: "build",
    owner: "ordinary",
    planPath: "C:/tmp/plan.md",
    totalRows: 16,
    remainingRows: 6,
    firstOpenRef: "11",
    doneSignature: "1|2|3|4|5|6|7|8|9|10",
    sessionRef: "session-a",
    generation: 3,
    branchId: "branch-a",
    firstOpenId: "row-11",
    planHash: "plan-hash",
    interactive: true,
    ...over,
  };
}

function facts(over: Partial<BoundaryFacts> = {}): BoundaryFacts {
  return {
    outcome: "completed",
    stopReason: "stop",
    hasPendingMessages: false,
    continueAlreadyRequested: false,
    usageTokens: 1_000,
    contextLimitTokens: 100_000,
    nowMs: 1_000,
    pausedReason: null,
    ...over,
  };
}

// ── intent classifier ────────────────────────────────────────────────

test("intent: the four transcript phrasings arm the current list", () => {
  for (const text of [
    "pls continue working in direct build mode",
    "pls continue working on remaining steps to complete the plan",
    "pls continue where you left off",
    "pls continue where you left off and complete all steps, do not stop by each step",
    "continue the current TODO list",
  ]) {
    assert.equal(detectBuildContinuationIntent(text), "resume", text);
  }
});

test("intent: bare, quoted, negated, questioning and one-step text never arm", () => {
  for (const text of [
    "continue",
    "yes",
    "sure",
    "can you continue?",
    "how do I continue the build?",
    "please do not continue the remaining steps",
    "don't finish the plan",
    '"continue working in direct build mode"',
    "he said 'continue the todos' in the log",
  ]) {
    assert.equal(detectBuildContinuationIntent(text), null, text);
  }
  assert.equal(
    detectBuildContinuationIntent("only the next step of the build"),
    "one-step",
  );
  assert.equal(
    detectBuildContinuationIntent("just finish this row"),
    "one-step",
  );
});

test("intent: slash commands and empty input are ignored", () => {
  assert.equal(detectBuildContinuationIntent("/build"), null);
  assert.equal(
    detectBuildContinuationIntent(
      "/tmp/project/.pi/plans/fixture-plan.md\npls continue working on this plan",
    ),
    "resume",
  );
  assert.equal(
    detectBuildContinuationIntent(
      "/review /tmp/project/.pi/plans/fixture-plan.md",
    ),
    null,
  );
  assert.equal(detectBuildContinuationIntent("   "), null);
  assert.equal(isExplicitTodoListRequest("continue the current TODO list"), true);
  assert.equal(isExplicitTodoListRequest("keep going"), false);
});

// ── controller: arming and gating ────────────────────────────────────

test("controller: unarmed yields without any stop accounting", () => {
  const c = createBuildContinuationController();
  const decision = c.decide(scope(), facts());
  assert.equal(decision.action, "yield");
  assert.equal(c.counters().continuations, 0);
});

test("controller: arm is per-scope and survives progress", () => {
  const c = createBuildContinuationController();
  c.arm(scope(), 0);
  const first = c.decide(scope({ remainingRows: 6 }), facts({ nowMs: 10 }));
  assert.equal(first.action, "continue");
  if (first.action !== "continue") return;
  assert.equal(first.progressed, false, "first boundary has no baseline progress");
  assert.equal(first.reason, "recover");

  const second = c.decide(
    scope({ remainingRows: 5, doneSignature: "1|..|11" }),
    facts({ nowMs: 20 }),
  );
  assert.equal(second.action, "continue");
  if (second.action !== "continue") return;
  assert.equal(second.progressed, true);
  assert.equal(c.counters().noProgress, 0);
});

test("controller: mode, owner and scope identity changes stop", () => {
  const c = createBuildContinuationController();
  c.arm(scope(), 0);
  assert.equal(
    (c.decide(scope({ mode: "plan" }), facts()) as { reason?: string }).reason,
    "mode-left-build",
  );

  const c2 = createBuildContinuationController();
  c2.arm(scope(), 0);
  assert.equal(
    (c2.decide(scope({ owner: "worker" }), facts()) as { reason?: string }).reason,
    "foreign-owner",
  );

  const c3 = createBuildContinuationController();
  c3.arm(scope(), 0);
  assert.equal(
    (c3.decide(scope({ generation: 4 }), facts()) as { reason?: string }).reason,
    "scope-changed",
  );
  assert.equal(
    (c3.decide(scope({ planPath: "C:/tmp/other.md" }), facts()) as { reason?: string }).reason,
    "scope-changed",
  );
});

test("controller: abort, error, length, pause and queued human work stop", () => {
  const cases: Array<[Partial<BoundaryFacts>, string]> = [
    [{ outcome: "aborted" }, "aborted"],
    [{ stopReason: "aborted" }, "aborted"],
    [{ outcome: "error" }, "error"],
    [{ stopReason: "length" }, "length"],
    [{ pausedReason: "waiting for a credential" }, "paused-by-model"],
    [{ hasPendingMessages: true }, "user-work-pending"],
  ];
  for (const [over, reason] of cases) {
    const c = createBuildContinuationController();
    c.arm(scope(), 0);
    const decision = c.decide(scope(), facts(over));
    assert.equal(decision.action, "stop", reason);
    assert.equal((decision as { reason: string }).reason, reason);
  }
});

test("controller: a prior handler's continuation request yields", () => {
  const c = createBuildContinuationController();
  c.arm(scope(), 0);
  const decision = c.decide(scope(), facts({ continueAlreadyRequested: true }));
  assert.equal(decision.action, "yield");
  assert.equal((decision as { reason: string }).reason, "already-continuing");
});

// ── controller: budgets ──────────────────────────────────────────────

test("controller: three barren boundaries pause at the third", () => {
  const c = createBuildContinuationController();
  c.arm(scope(), 0);
  const outcomes = [0, 1, 2].map((i) =>
    c.decide(scope(), facts({ nowMs: 10 + i })),
  );
  assert.deepEqual(
    outcomes.map((o) => o.action),
    ["continue", "continue", "stop"],
  );
  assert.equal(
    (outcomes[2] as { reason: string }).reason,
    "no-progress-cap",
  );
});

test("controller: an explicit operator budget stops, not a default cap", () => {
  const c = createBuildContinuationController({
    ...BUILD_CONTINUATION_LIMITS,
    maxContinuations: 2,
    maxNoProgressContinuations: 10,
  });
  c.arm(scope(), 0);
  let sig = "a";
  assert.equal(c.decide(scope({ doneSignature: sig }), facts({ nowMs: 1 })).action, "continue");
  sig = "b";
  assert.equal(c.decide(scope({ doneSignature: sig }), facts({ nowMs: 2 })).action, "continue");
  const capped = c.decide(scope({ doneSignature: "c" }), facts({ nowMs: 3 }));
  assert.equal((capped as { reason: string }).reason, "budget-exhausted");

  const slow = createBuildContinuationController({
    ...BUILD_CONTINUATION_LIMITS,
    maxElapsedMs: 100,
  });
  slow.arm(scope(), 0);
  assert.equal(
    (slow.decide(scope(), facts({ nowMs: 500 })) as { reason: string }).reason,
    "budget-exhausted",
  );
});

test("controller: unknown or exhausted context headroom pauses", () => {
  for (const over of [
    { usageTokens: null },
    { contextLimitTokens: null },
    { usageTokens: 90_000, contextLimitTokens: 100_000 },
  ]) {
    const c = createBuildContinuationController();
    c.arm(scope(), 0);
    const decision = c.decide(scope(), facts(over));
    assert.equal(decision.action, "stop");
    assert.equal((decision as { reason: string }).reason, "context-budget");
  }
});

test("controller: cancelled-only lists yield instead of continuing", () => {
  const c = createBuildContinuationController();
  c.arm(scope({ remainingRows: 0, firstOpenRef: null }), 0);
  const decision = c.decide(scope({ remainingRows: 0, firstOpenRef: null }), facts());
  assert.equal(decision.action, "yield");
  assert.equal((decision as { reason: string }).reason, "no-open-work");
});

// ── completion ───────────────────────────────────────────────────────

test("completion: only a settled, fully-done list completes", () => {
  const c = createBuildContinuationController();
  assert.equal(
    c.completion(scope({ remainingRows: 0 }), { aborted: false, outcome: "completed" }).settled,
    true,
  );
  assert.equal(
    c.completion(scope({ remainingRows: 0 }), { aborted: true, outcome: "aborted" }).settled,
    false,
  );
  assert.equal(
    c.completion(scope({ remainingRows: 2 }), { aborted: false, outcome: "completed" }).reason,
    "open-work",
  );
  assert.equal(
    c.completion(scope({ totalRows: 0, remainingRows: 0 }), {
      aborted: false,
      outcome: "completed",
    }).reason,
    "empty-list",
  );
});

// ── text ─────────────────────────────────────────────────────────────

test("text: mission and draft carry the scope without replaying the plan", () => {
  const mission = buildMissionBlock({
    planPath: "C:/tmp/plan.md",
    remainingRows: 6,
    firstOpenRef: "11",
  });
  assert.match(mission, /\[BUILD MODE — authorized execution\]/);
  assert.match(mission, /First open row: 11/);
  assert.match(mission, /do not recreate or reorder it/i);

  const draft = buildContinuationDraft({
    planPath: "C:/tmp/plan.md",
    remainingRows: 5,
    firstOpenRef: "11",
    recover: true,
    lastReason: null,
  });
  assert.match(draft, /\[DIRECT BUILD CONTINUATION — SAME RUN\]/);
  assert.match(draft, /Take a smaller step/);
  assert.doesNotMatch(draft, /^# Plan/m);
});

test("text: pause notices name the reason and the remaining work", () => {
  const notice = buildPauseNotice({
    reason: "context-budget",
    done: 9,
    remaining: 7,
    firstOpenRef: "10",
    detail: null,
  });
  assert.match(notice, /Direct Build paused — context-budget/);
  assert.match(notice, /9 done, 7 open/);
  assert.match(notice, /\/compact/);
});

test("controller: 45 productive boundaries across 90+ minutes never stop", () => {
  const c = createBuildContinuationController();
  c.arm(scope(), 0);
  const productive = (nowMs: number) =>
    facts({
      nowMs,
      evidence: {
        rowRef: "3",
        meaningful: true,
        reasons: ["implementation"],
        accepted: ["content:src/a.ts"],
        repeated: [],
        blocked: [],
        unknown: [],
      },
    });
  // 45 boundaries, three minutes apart: far beyond the old 90-minute stop.
  for (let i = 1; i <= 45; i += 1) {
    const decision = c.decide(scope(), productive(i * 3 * 60_000));
    assert.equal(decision.action, "continue", `boundary ${i}`);
  }
  assert.equal(c.counters().continuations, 45);
  assert.equal(c.counters().noProgress, 0);
});

test("controller: evidence-free boundaries stay barren even if captions move", () => {
  const c = createBuildContinuationController();
  c.arm(scope(), 0);
  const barren = () =>
    facts({
      evidence: {
        rowRef: "3",
        meaningful: false,
        reasons: [],
        accepted: [],
        repeated: [],
        blocked: [],
        unknown: [],
      },
    });
  // A changed DONE caption and a lower open count (cancellation) are not work.
  assert.equal(
    c.decide(scope({ doneSignature: "edited caption", remainingRows: 5 }), barren()).action,
    "continue",
  );
  assert.equal(
    c.decide(scope({ doneSignature: "edited again", remainingRows: 4 }), barren()).action,
    "continue",
  );
  const third = c.decide(scope({ remainingRows: 3 }), barren());
  assert.equal(third.action, "stop");
  assert.equal((third as { reason: string }).reason, "no-progress-cap");
});

test("completion: cancelled required work is incomplete, not success", () => {
  const c = createBuildContinuationController();
  const cancelledScope = scope({ totalRows: 3, remainingRows: 0, cancelledRows: 1 });
  c.arm(cancelledScope, 0);
  const decision = c.completion(cancelledScope, {
    aborted: false,
    outcome: "completed",
  });
  assert.equal(decision.settled, false);
  assert.equal(decision.reason, "cancelled-work");
  assert.equal(decision.cancelled, 1);
});

test("controller: a stop reason survives disarm for truthful reporting", () => {
  const c = createBuildContinuationController();
  c.arm(scope(), 0);
  c.disarm("no-progress-cap");
  assert.equal(c.lastStopReason(), "no-progress-cap");
  // A new arm clears the retained reason.
  c.arm(scope(), 0);
  assert.equal(c.lastStopReason(), null);
});

// ── obligation-aware verification recovery ───────────────────────────

test("controller: stagnant verification-only boundaries stop on the third with verification-stalled", () => {
  const c = createBuildContinuationController();
  const s = scope({
    remainingRows: 0,
    firstOpenRef: null,
    outstandingVerification: 1,
    passedObligationIds: [],
    openObligationIds: ["v1"],
  });
  c.arm(s, 0);
  const stagnant = (i: number) =>
    facts({
      nowMs: 10 + i,
      evidence: {
        rowRef: null,
        meaningful: true,
        reasons: ["verification"],
        accepted: [],
        repeated: [],
        blocked: [],
        unknown: [],
      },
    });
  assert.equal(c.decide(s, stagnant(0)).action, "continue");
  assert.equal(c.decide(s, stagnant(1)).action, "continue");
  const third = c.decide(s, stagnant(2));
  assert.equal(third.action, "stop");
  assert.equal((third as { reason: string }).reason, "verification-stalled");
});

test("controller: genuine implementation and diagnostic progress continue past the recovery limit", () => {
  const c = createBuildContinuationController();
  const s = scope({
    remainingRows: 0,
    firstOpenRef: null,
    outstandingVerification: 1,
    passedObligationIds: [],
    openObligationIds: ["v1"],
  });
  c.arm(s, 0);
  const evidence = (reason: "implementation" | "diagnosis") =>
    facts({
      evidence: {
        rowRef: "3",
        meaningful: true,
        reasons: [reason],
        accepted: [],
        repeated: [],
        blocked: [],
        unknown: [],
      },
    });
  for (let i = 0; i < 5; i += 1) {
    assert.equal(c.decide(s, evidence("implementation")).action, "continue");
  }
  for (let i = 0; i < 5; i += 1) {
    assert.equal(c.decide(s, evidence("diagnosis")).action, "continue");
  }
});

test("controller: losing and regaining the same pass at the same epoch does not renew recovery", () => {
  const c = createBuildContinuationController({
    ...BUILD_CONTINUATION_LIMITS,
    maxVerificationRecovery: 2,
  });
  const base = { remainingRows: 0, firstOpenRef: null, outstandingVerification: 1 };
  const open = scope({ ...base, passedObligationIds: [], openObligationIds: ["v1"] });
  const passed = scope({ ...base, passedObligationIds: ["v1"], openObligationIds: [] });
  c.arm(open, 0);
  const stagnant = facts({
    evidence: {
      rowRef: null,
      meaningful: true,
      reasons: ["verification"],
      accepted: [],
      repeated: [],
      blocked: [],
      unknown: [],
    },
  });
  // first pass credits and clears the counter
  assert.equal(c.decide(passed, stagnant).action, "continue");
  // lost once (used = 1)
  assert.equal(c.decide(open, stagnant).action, "continue");
  // regained at the same epoch (no reset), then lost again -> used = 2 -> stop
  assert.equal(c.decide(passed, stagnant).action, "continue");
  const stopped = c.decide(open, stagnant);
  assert.equal(stopped.action, "stop");
  assert.equal((stopped as { reason: string }).reason, "verification-stalled");
});

test("controller: a pass after genuine implementation work resets the recovery counter", () => {
  const c = createBuildContinuationController({
    ...BUILD_CONTINUATION_LIMITS,
    maxVerificationRecovery: 2,
  });
  const open = scope({
    remainingRows: 0,
    firstOpenRef: null,
    outstandingVerification: 1,
    passedObligationIds: [],
    openObligationIds: ["v1"],
  });
  c.arm(open, 0);
  const stagnant = facts({
    evidence: {
      rowRef: null,
      meaningful: true,
      reasons: ["verification"],
      accepted: [],
      repeated: [],
      blocked: [],
      unknown: [],
    },
  });
  const work = facts({
    evidence: {
      rowRef: "3",
      meaningful: true,
      reasons: ["implementation"],
      accepted: [],
      repeated: [],
      blocked: [],
      unknown: [],
    },
  });
  assert.equal(c.decide(open, stagnant).action, "continue"); // used 1
  assert.equal(c.decide(open, work).action, "continue"); // genuine -> used 0
  assert.equal(c.decide(open, stagnant).action, "continue"); // used 1
  const second = c.decide(open, stagnant); // used 2 -> stop
  assert.equal(second.action, "stop");
  assert.equal((second as { reason: string }).reason, "verification-stalled");
});

test("completion: distinguishes implementation completion from verified completion", () => {
  const c = createBuildContinuationController();
  const implementationDone = c.completion(
    scope({ totalRows: 2, remainingRows: 0, outstandingVerification: 1 }),
    { aborted: false, outcome: "completed" },
  );
  assert.equal(implementationDone.settled, false);
  assert.equal(implementationDone.reason, "verification-outstanding");
  assert.equal(implementationDone.implementationComplete, true);
  assert.equal(implementationDone.verified, false);
  const verified = c.completion(
    scope({ totalRows: 2, remainingRows: 0, outstandingVerification: 0 }),
    { aborted: false, outcome: "completed" },
  );
  assert.equal(verified.settled, true);
  assert.equal(verified.implementationComplete, true);
  assert.equal(verified.verified, true);
});

// ── output-limit recovery ────────────────────────────────────────

function incidentTerminal(over: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    content: [{ type: "text", text: "synthetic progress" }],
    usage: { output: 16_384, reasoning: 3_801, totalTokens: 519_348 },
    stopReason: "length",
    rawStopReason: "length",
    responseId: "synthetic-response-1",
    timestamp: 1,
    ...over,
  };
}

function terminalFacts(over: Record<string, unknown> = {}) {
  return readTerminalAssistantFacts(incidentTerminal(), {
    fresh: true,
    configuredMaxTokens: 16_384,
    contextUsageTokens: 519_348,
    contextLimitTokens: 1_048_576,
    usageIncludesOutput: true,
    hasUnresolvedToolWork: false,
    ...over,
  })!;
}

function lengthFacts(over: Partial<BoundaryFacts> = {}): BoundaryFacts {
  return facts({
    stopReason: "length",
    usageTokens: 519_348,
    contextLimitTokens: 1_048_576,
    terminalAssistant: terminalFacts(),
    lengthRecovery: { automaticEnabled: true },
    ...over,
  });
}

function lengthScope(over: Partial<BuildScopeSnapshot> = {}): BuildScopeSnapshot {
  return scope({
    totalRows: 11,
    remainingRows: 7,
    firstOpenRef: "5",
    firstOpenId: "row-5",
    ...over,
  });
}

test("length facts: sanitized terminal usage and zero-call evidence stay distinct", () => {
  const terminal = terminalFacts();
  assert.equal(terminal.identity, "response:synthetic-response-1");
  assert.equal(terminal.outputTokens, 16_384);
  assert.equal(terminal.reasoningTokens, 3_801);
  assert.equal(terminal.configuredMaxTokens, 16_384);
  assert.equal(terminal.toolCallCount, 0);
  assert.equal(terminal.hasUnresolvedToolWork, false);
  assert.equal(terminal.usageIncludesOutput, true);
});

test("controller: one eligible cap hit recovers once per stable row and scope", () => {
  const c = createBuildContinuationController();
  const s = lengthScope();
  c.arm(s, 0);
  const first = c.decide(s, lengthFacts());
  assert.equal(first.action, "continue");
  assert.equal((first as any).reason, "length-recovery");
  assert.equal((first as any).lengthRecovery, true);

  // A human resume creates a new arm, not a new recovery budget.
  c.arm(s, 10);
  const second = c.decide(s, lengthFacts({
    terminalAssistant: terminalFacts({ identity: "synthetic-response-2" }),
  }));
  assert.equal(second.action, "stop");
  assert.equal((second as any).reason, "length");
  assert.equal((second as any).lengthRecovery.recoveryExhausted, true);

  // Genuine row advancement has a fresh independent latch.
  c.arm(lengthScope({ firstOpenRef: "6", firstOpenId: "row-6" }), 20);
  assert.equal(c.decide(lengthScope({ firstOpenRef: "6", firstOpenId: "row-6" }), lengthFacts()).action, "continue");
});

test("controller: length recovery fails closed for ambiguous or unresolved evidence", () => {
  const cases: Array<[Partial<BoundaryFacts>, string]> = [
    [{ terminalAssistant: terminalFacts({ configuredMaxTokens: null }) }, "length"],
    [{ terminalAssistant: terminalFacts({ outputTokens: 16_000 }) }, "length"],
    [{ terminalAssistant: terminalFacts({ fresh: false }) }, "length"],
    [{ terminalAssistant: terminalFacts({ identity: null }) }, "length"],
    [{ terminalAssistant: terminalFacts({ toolCallCount: 1, hasUnresolvedToolWork: true }) }, "length"],
    [{ hasPendingMessages: true }, "user-work-pending"],
    [{ lengthRecovery: { automaticEnabled: false } }, "length"],
  ];
  for (const [over, reason] of cases) {
    const c = createBuildContinuationController();
    const s = lengthScope();
    c.arm(s, 0);
    const decision = c.decide(s, lengthFacts(over));
    assert.equal(decision.action, "stop", JSON.stringify(over));
    assert.equal((decision as any).reason, reason);
  }
  const yielded = createBuildContinuationController();
  yielded.arm(lengthScope(), 0);
  const existing = yielded.decide(
    lengthScope(),
    lengthFacts({ continueAlreadyRequested: true }),
  );
  assert.equal(existing.action, "yield");
  assert.equal((existing as any).reason, "already-continuing");
});

test("controller: incident usage needs compaction in a 512K window but fits 1M", () => {
  const small = createBuildContinuationController();
  const ss = lengthScope();
  small.arm(ss, 0);
  const paused = small.decide(ss, lengthFacts({
    contextLimitTokens: 524_288,
    terminalAssistant: terminalFacts({ contextLimitTokens: 524_288 }),
  }));
  assert.equal(paused.action, "stop");
  assert.equal((paused as any).reason, "context-budget");
  assert.equal((paused as any).lengthRecovery.contextPressure, true);

  const large = createBuildContinuationController();
  large.arm(ss, 0);
  assert.equal(large.decide(ss, lengthFacts()).action, "continue");
});

test("text: length directive and pause notice are actionable without inventing counts", () => {
  const draft = buildContinuationDraft({
    planPath: "C:/tmp/plan.md",
    remainingRows: 7,
    firstOpenRef: "5",
    recover: false,
    lastReason: null,
    lengthRecovery: true,
  });
  assert.ok(draft.includes(BUILD_LENGTH_RECOVERY_DIRECTIVE));
  const notice = buildPauseNotice({
    reason: "length",
    done: 4,
    remaining: 7,
    firstOpenRef: "5",
    detail: null,
    length: {
      outputTokens: 16_384,
      configuredMaxTokens: 16_384,
      toolCallCount: 0,
      recoveryExhausted: false,
      contextPressure: false,
      disabled: false,
    },
  });
  assert.match(notice, /16,384 output tokens/);
  assert.match(notice, /no tool call/);
  assert.match(notice, /small, anchored edit/);
  const exhausted = buildPauseNotice({
    reason: "length",
    done: 4,
    remaining: 7,
    firstOpenRef: "5",
    detail: null,
    length: { outputTokens: null, configuredMaxTokens: null, toolCallCount: null, recoveryExhausted: true, contextPressure: false, disabled: false },
  });
  assert.match(exhausted, /automatic length recovery is exhausted/i);
});

test("controller: incident replay allows one automatic retry across two human resumes", () => {
  const c = createBuildContinuationController();
  const s = lengthScope();
  const decisions: any[] = [];
  c.arm(s, 0);
  for (const [index, accepted] of [27, 3, 0].entries()) {
    if (index > 0) c.arm(s, index * 10);
    decisions.push(c.decide(s, lengthFacts({
      evidence: {
        rowRef: "5",
        meaningful: true,
        reasons: ["implementation"],
        accepted: Array.from({ length: accepted }, () => "synthetic-edit"),
        repeated: [],
        blocked: [],
        unknown: [],
      },
      terminalAssistant: terminalFacts({ identity: `response:replay-${index}` }),
    })));
  }
  assert.deepEqual(decisions.map((decision) => decision.action), ["continue", "stop", "stop"]);
  assert.equal(decisions[0].reason, "length-recovery");
  assert.equal(decisions[1].lengthRecovery.recoveryExhausted, true);
  assert.equal(decisions[2].lengthRecovery.recoveryExhausted, true);
  assert.equal(c.completion(s, { aborted: false, outcome: "completed" }).verified, false);
});

test("controller: restored reservation survives reload and fails closed on invalid evidence", () => {
  const first = createBuildContinuationController();
  const s = lengthScope();
  first.arm(s, 0);
  assert.equal(first.decide(s, lengthFacts()).action, "continue");
  const key = first.lengthRecoveryKey(s);
  assert.ok(key);

  const reloaded = createBuildContinuationController();
  reloaded.restoreLengthRecovery({ key: key!, sourceTurnKey: "response:old" });
  reloaded.arm(s, 0);
  const duplicate = reloaded.decide(s, lengthFacts({
    terminalAssistant: terminalFacts({ identity: "response:new" }),
  }));
  assert.equal(duplicate.action, "stop");
  assert.equal((duplicate as any).lengthRecovery.recoveryExhausted, true);

  for (const over of [
    { outputTokens: Number.NaN },
    { contextUsageTokens: Number.NaN },
    { usageIncludesOutput: false },
    { effectiveMaxTokens: 8_192 },
  ]) {
    const c = createBuildContinuationController();
    c.arm(s, 0);
    assert.equal(c.decide(s, lengthFacts({ terminalAssistant: terminalFacts(over) })).action, "stop");
  }
});

test("controller: verification-only, non-interactive and changed scopes never auto-recover", () => {
  const verification = lengthScope({
    remainingRows: 0,
    firstOpenRef: null,
    firstOpenId: null,
    outstandingVerification: 1,
    openObligationIds: ["v1"],
  });
  const c = createBuildContinuationController();
  c.arm(verification, 0);
  assert.equal(c.decide(verification, lengthFacts()).action, "stop");

  const nonInteractive = createBuildContinuationController();
  const ns = lengthScope({ interactive: false });
  nonInteractive.arm(ns, 0);
  assert.equal(nonInteractive.decide(ns, lengthFacts()).action, "stop");

  const changed = createBuildContinuationController();
  changed.arm(lengthScope(), 0);
  assert.equal(
    (changed.decide(lengthScope({ branchId: "branch-b" }), lengthFacts()) as any).reason,
    "scope-changed",
  );
  assert.equal(
    (changed.decide(lengthScope({ planHash: "new-plan" }), lengthFacts()) as any).reason,
    "scope-changed",
  );

  const budget = createBuildContinuationController({
    ...BUILD_CONTINUATION_LIMITS,
    maxContinuations: 0,
  });
  budget.arm(lengthScope(), 0);
  assert.equal((budget.decide(lengthScope(), lengthFacts()) as any).reason, "budget-exhausted");
});

test("intent: whole-utterance go-ahead consent arms; proposals never authorize", () => {
  for (const text of [
    "pls go ahead",
    "go ahead.",
    "please proceed",
    "keep going",
    "carry on",
    "do it",
  ]) {
    assert.equal(detectBuildContinuationIntent(text), "resume", text);
  }
  for (const text of [
    "pls propose TODO list first",
    "draft the plan",
    "show me the TODO list",
    "please do it after you finish the report",
    "I will do it later",
  ]) {
    assert.equal(detectBuildContinuationIntent(text), null, text);
  }
});
