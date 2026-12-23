/**
 * Director loop stabilization — deterministic regressions.
 *
 * These tests cover the pure contract that the incident exposed: the host turn
 * binding written before every prompt, v2 settlement classification (unbound is
 * not legacy), warm-turn ledger hygiene, roadmap-bound milestone identity,
 * retained-coordinator admission, and the preflight index refusal.
 *
 * No provider, no live session and no private profile is used.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import test from "node:test";

import {
  WORKFLOW_TURN_BINDING_ENTRY,
  parseDirectorTurnBinding,
  readNewestTurnBinding,
  type DirectorTurnBinding,
} from "./session-lineage.ts";
import {
  DIRECTOR_PROTOCOL_VERSION,
  buildWorkflowQuestion,
  buildWorkflowReport,
  classifyDirectorSettlement,
} from "./director-protocol.ts";
import {
  closeDirectorMilestone,
  createDirectorRun,
  firstUnresolvedRow,
  interruptRun,
  retryDirectorRow,
  type DirectorMilestone,
  type DirectorRun,
} from "./director-run.ts";
import { bindRoadmapMilestones, startDirectorRun, DIRECTOR_EXECUTION_PROMPT } from "./director-start.ts";
import {
  exhaustedDecisionIsObsolete,
  launchDirectorTurn,
  observeDirectorSettlement,
} from "./director-turn.ts";
import { admitOrchestratorHost } from "./orchestrator-host-admission.ts";
import { evaluateGitPreflight } from "./git-preflight.ts";
import { tmpProject } from "./test-support.ts";
import { createDirectorChildController } from "./director-child-controller.ts";
import { orchestratorLineageFor } from "./director-child-controller.ts";
import { createOrchestratorContinuity } from "./orchestrator-continuity.ts";
import { DIRECTOR_TOOLS } from "./director-tools.ts";

function binding(overrides: Partial<DirectorTurnBinding> = {}): DirectorTurnBinding {
  return {
    version: 1,
    rootSessionId: "root-1",
    childKey: "planner-1",
    role: "planner",
    runId: "run-1",
    rowRef: "1",
    milestoneRef: "1",
    attemptId: "1-planner-1",
    turnToken: "1-planner-1.1",
    revision: 0,
    at: 1_000,
    ...overrides,
  };
}

function bindingEntry(
  data: unknown,
  id = "entry-1",
): Record<string, unknown> {
  return { type: "custom", customType: WORKFLOW_TURN_BINDING_ENTRY, id, data };
}

function row(overrides: Partial<DirectorMilestone> = {}): DirectorMilestone {
  return {
    ref: "1",
    text: "F0 — Foundation",
    status: "pending",
    plannerAttempts: 0,
    orchestratorAttempts: 0,
    feedbackRounds: 0,
    questions: 0,
    attempts: [],
    ...overrides,
  };
}

function run(rows: DirectorMilestone[], overrides: Partial<DirectorRun> = {}): DirectorRun {
  return {
    version: 2,
    runId: "director-test",
    roadmapPath: ".pi/plans/2026-12-09-1222-director-loop-stabilization.md",
    roadmapHash: "abc",
    gate: "roadmap",
    phase: "running",
    rows,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

type ReportInput = Parameters<typeof buildWorkflowReport>[0];

function report(overrides: Partial<ReportInput> = {}): ReportInput {
  return {
    version: DIRECTOR_PROTOCOL_VERSION,
    id: "plan-1",
    rootSessionId: "root-1",
    childKey: "planner-1",
    role: "planner",
    kind: "plan_ready",
    milestoneRef: "1",
    summary: "ready",
    createdAt: 1_000,
    attemptId: "1-planner-1",
    turnToken: "1-planner-1.1",
    ...overrides,
  } as ReportInput;
}

// ── turn binding ────────────────────────────────────────────────────

test("turn binding: a valid newest binding is read", () => {
  const read = readNewestTurnBinding([bindingEntry(binding())]);
  assert.equal(read.kind, "ok");
  assert.equal(read.kind === "ok" && read.binding.turnToken, "1-planner-1.1");
});

test("turn binding: missing and invalid are distinct; invalid never falls back", () => {
  const missing = readNewestTurnBinding([{ type: "message" }]);
  assert.equal(missing.kind, "missing");

  const invalid = readNewestTurnBinding([
    bindingEntry(binding(), "old"),
    bindingEntry({ ...binding(), version: 9, turnToken: "stale" }, "new"),
  ]);
  assert.equal(invalid.kind, "invalid");

  const bad = parseDirectorTurnBinding({ ...binding(), attemptId: "" });
  assert.equal(bad.ok, false);
});

// ── settlement classification ───────────────────────────────────────

const expectation = {
  rootSessionId: "root-1",
  childKey: "planner-1",
  milestoneRef: "1",
  role: "planner" as const,
  attemptId: "1-planner-1",
  turnToken: "1-planner-1.1",
  kinds: ["plan_ready", "failed"] as const,
};

function classified(raw: ReportInput) {
  const record = buildWorkflowReport(raw);
  return classifyDirectorSettlement({ kind: "report", report: record }, expectation);
}

test("classification: a v2 record without attempt/turn is unbound, not legacy", () => {
  assert.equal(
    classified(report({ attemptId: undefined, turnToken: undefined })),
    "unbound",
  );
});

test("classification: foreign child and absent milestone are refused", () => {
  assert.equal(classified(report({ childKey: "someone-else" })), "wrong_child");
  assert.equal(classified(report({ milestoneRef: undefined })), "wrong_milestone");
});

test("classification: the current record wins, a consumed turn is a duplicate", () => {
  assert.equal(classified(report()), "current");
  assert.equal(
    classifyDirectorSettlement(
      { kind: "report", report: buildWorkflowReport(report()) },
      { ...expectation, consumedTurnToken: "1-planner-1.1" },
    ),
    "duplicate_turn",
  );
});

test("classification: a question for a scoped milestone keeps the same fence", () => {
  const question = buildWorkflowQuestion({
    id: "q-1",
    rootSessionId: "root-1",
    childKey: "planner-1",
    milestoneRef: "1",
    questions: [{ question: "Which fixture?", options: [{ label: "A" }, { label: "B" }] }],
    createdAt: 1_000,
    attemptId: "1-planner-1",
    turnToken: "1-planner-1.1",
  });
  assert.equal(
    classifyDirectorSettlement({ kind: "question", question }, expectation),
    "current",
  );
});

// ── admission writes the binding before the prompt ─────────────────

function fakeChild(options: { writable?: boolean } = {}) {
  const order: string[] = [];
  const listeners = new Set<(event: unknown) => void>();
  let settle: (() => void) | undefined;
  const child = {
    ...(options.writable === false
      ? {}
      : {
          appendTurnBinding(value: unknown) {
            const parsed = parseDirectorTurnBinding(value);
            assert.equal(parsed.ok, true);
            order.push("binding");
            return true;
          },
        }),
    subscribe(listener: (event: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    prompt() {
      order.push("prompt");
      return new Promise<void>((resolve) => {
        settle = () => {
          for (const listener of [...listeners]) listener({ type: "agent_settled" });
          resolve();
        };
      });
    },
    async abort() {},
  };
  return {
    child,
    order,
    emit: (event: unknown) => {
      for (const listener of [...listeners]) listener(event);
    },
    settle: () => settle?.(),
  };
}

test("admission writes the binding before the prompt", () => {
  const fake = fakeChild();
  const result = launchDirectorTurn({
    child: fake.child,
    text: "kickoff",
    admission: {
      ref: "1",
      role: "planner",
      attemptId: "1-planner-1",
      turnToken: "1-planner-1.1",
      warm: false,
    },
    binding: binding(),
    stallTimeoutMs: 61_000,
    runtime: {
      onAdmitted: () => fake.order.push("admitted"),
      onOutcome: () => {},
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(fake.order, ["binding", "admitted", "prompt"]);
});

test("admission refuses a pre-change child that cannot record the binding", () => {
  const fake = fakeChild({ writable: false });
  let admitted = 0;
  const result = launchDirectorTurn({
    child: fake.child,
    text: "kickoff",
    admission: {
      ref: "1",
      role: "planner",
      attemptId: "1-planner-1",
      turnToken: "1-planner-1.1",
      warm: true,
    },
    binding: binding(),
    stallTimeoutMs: 61_000,
    runtime: {
      onAdmitted: () => {
        admitted += 1;
      },
      onOutcome: () => {},
    },
  });
  assert.equal(result.ok, false);
  assert.equal(admitted, 0);
  assert.deepEqual(fake.order, []);
});

// ── retained nested observation ────────────────────────────────────

test("retained observation re-checks across turns and settles once", () => {
  const fake = fakeChild();
  const checks: string[] = [];
  let settled = 0;
  let waiting = 2;
  observeDirectorSettlement({
    child: fake.child,
    attempt: { attemptId: "1-orchestrator-1", turnToken: "1-orchestrator-1.1" },
    stallTimeoutMs: 61_000,
    isProgressing: () => false,
    check: () => {
      checks.push(`check-${waiting}`);
      if (waiting > 0) {
        waiting -= 1;
        return { waiting: true, text: "still working" };
      }
      return { waiting: false, text: "terminal" };
    },
    onSettled: () => {
      settled += 1;
    },
    setTimer: () => ({ cancel: () => {} }),
  });
  assert.deepEqual(checks, ["check-2"]);
  fake.emit({ type: "agent_settled" });
  assert.deepEqual(checks, ["check-2", "check-1"]);
  fake.emit({ type: "agent_settled" });
  assert.deepEqual(checks, ["check-2", "check-1", "check-0"]);
  fake.emit({ type: "agent_settled" });
  assert.equal(settled, 1);
});

test("a dropped settle still reconciles from the bounded sample, exactly once", () => {
  const fake = fakeChild();
  const sched = manualScheduler();
  let checks = 0;
  let settled = 0;
  let terminal = false;
  observeDirectorSettlement({
    child: fake.child,
    attempt: { attemptId: "1-orchestrator-6", turnToken: "1-orchestrator-6.1" },
    stallTimeoutMs: 600_000,
    isProgressing: () => false,
    check: () => {
      checks += 1;
      return terminal
        ? { waiting: false, text: "terminal receipt" }
        : { waiting: true, text: "still working" };
    },
    onSettled: () => {
      settled += 1;
    },
    now: sched.now,
    setTimer: sched.setTimer,
    sampleMs: 1_000,
  });
  // The outer settle/wake event is dropped: no agent_settled is ever emitted.
  sched.advance(1_000);
  assert.equal(checks, 2, "the initial check plus one sample re-read the branch");
  terminal = true;
  sched.advance(1_000);
  assert.equal(settled, 1, "the sample settled on the durable receipt");
  sched.advance(600_000);
  assert.equal(settled, 1, "exactly one settlement, never a duplicate");
  assert.equal(checks, 3, "no further check runs after settlement");
});

test("a superseded observer finishes without a stall or error outcome", () => {
  const fake = fakeChild();
  const outcomes: string[] = [];
  observeDirectorSettlement({
    child: fake.child,
    attempt: { attemptId: "1-orchestrator-1", turnToken: "1-orchestrator-1.1" },
    stallTimeoutMs: 61_000,
    isProgressing: () => false,
    check: () => ({
      waiting: false,
      outcome: "superseded",
      text: "the observed turn was superseded",
    }),
    onSettled: (result) => {
      outcomes.push(result.outcome ?? "none");
    },
    setTimer: () => ({ cancel: () => {} }),
  });
  fake.emit({ type: "agent_settled" });
  assert.deepEqual(outcomes, ["superseded"]);
});

test("an exhausted nudge is obsolete while the child still owns work", () => {
  assert.equal(
    exhaustedDecisionIsObsolete({
      activeDescendants: true,
      forwardMotion: false,
      terminalReport: false,
    }),
    true,
  );
  assert.equal(
    exhaustedDecisionIsObsolete({
      activeDescendants: false,
      forwardMotion: true,
      terminalReport: false,
    }),
    true,
  );
  assert.equal(
    exhaustedDecisionIsObsolete({
      activeDescendants: false,
      forwardMotion: false,
      terminalReport: true,
    }),
    true,
  );
  assert.equal(
    exhaustedDecisionIsObsolete({
      activeDescendants: false,
      forwardMotion: false,
      terminalReport: false,
    }),
    false,
    "only a genuinely dead decision may pause",
  );
});

function manualScheduler() {
  let t = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => t,
    advance(ms: number) {
      const target = t + ms;
      for (let guard = 0; guard < 1_000; guard += 1) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        timers.delete(id);
        t = timer.at;
        timer.run();
      }
      t = target;
    },
    setTimer(run: () => void, ms: number) {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(1, ms), run });
      return { cancel: () => timers.delete(id) };
    },
  };
}

test("the incident shape stalls exactly once: retained child, no live descendant", () => {
  const fake = fakeChild();
  const sched = manualScheduler();
  const results: Array<{ outcome?: string; waiting: boolean }> = [];
  // The durable shape: run running, waitingFor "nested Build work", custody
  // released, no live Build child. `isProgressing` is false because no depth>=1
  // node is starting/running/settling (the retained self does not count).
  observeDirectorSettlement({
    child: fake.child,
    attempt: { attemptId: "1-orchestrator-3", turnToken: "1-orchestrator-3.1" },
    stallTimeoutMs: 60_000,
    shellMaxTimeoutSeconds: 1,
    isProgressing: () => false,
    check: () => ({ waiting: true, text: "waiting on nested Build work" }),
    onSettled: (result) => results.push(result),
    now: sched.now,
    setTimer: sched.setTimer,
    sampleMs: 1_000,
  });
  sched.advance(60_999);
  assert.equal(results.length, 0);
  sched.advance(2);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.outcome, "stalled");
  sched.advance(600_000);
  assert.equal(results.length, 1, "a stalled observer fires once");
});

test("an actively working descendant suspends the stall clock", () => {
  const fake = fakeChild();
  const sched = manualScheduler();
  const results: Array<{ outcome?: string; waiting: boolean }> = [];
  let active = true;
  observeDirectorSettlement({
    child: fake.child,
    attempt: { attemptId: "1-orchestrator-4", turnToken: "1-orchestrator-4.1" },
    stallTimeoutMs: 60_000,
    shellMaxTimeoutSeconds: 1,
    isProgressing: () => active,
    check: () => ({ waiting: true, text: "waiting on nested Build work" }),
    onSettled: (result) => results.push(result),
    now: sched.now,
    setTimer: sched.setTimer,
    sampleMs: 1_000,
  });
  sched.advance(180_000);
  assert.equal(results.length, 0, "a working descendant is not a stall");
  active = false;
  sched.advance(62_000);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.outcome, "stalled");
});

test("a report that arrives first settles normally, not as a stall", () => {
  const fake = fakeChild();
  const sched = manualScheduler();
  const results: Array<{ outcome?: string; text: string }> = [];
  observeDirectorSettlement({
    child: fake.child,
    attempt: { attemptId: "1-orchestrator-5", turnToken: "1-orchestrator-5.1" },
    stallTimeoutMs: 60_000,
    shellMaxTimeoutSeconds: 1,
    isProgressing: () => false,
    check: () => ({ waiting: false, text: "terminal report" }),
    onSettled: (result) => results.push(result),
    now: sched.now,
    setTimer: sched.setTimer,
    sampleMs: 1_000,
  });
  assert.deepEqual(results, [{ waiting: false, text: "terminal report" }]);
  sched.advance(600_000);
  assert.equal(results.length, 1);
});

test("a report written while paused is current for the paused turn and stale after a new token", () => {
  // The 11:23 incident: the .2 report landed while the Director was paused;
  // resuming minted .3 before reading it, so the settlement was discarded as
  // stale_attempt. The drain must therefore classify with the PAUSED attempt
  // and turn, before any resume mints a new token.
  const record = {
    kind: "report" as const,
    report: buildWorkflowReport(
      report({
        role: "orchestrator",
        kind: "failed",
        childKey: "orchestrator-2",
        attemptId: "1-orchestrator-2",
        turnToken: "1-orchestrator-2.2",
      }),
    ),
  };
  const expected = {
    rootSessionId: "root-1",
    milestoneRef: "1",
    childKey: "orchestrator-2",
    role: "orchestrator" as const,
    attemptId: "1-orchestrator-2",
    turnToken: "1-orchestrator-2.2",
    kinds: ["run_end", "failed"] as const,
  };
  assert.equal(classifyDirectorSettlement(record, expected), "current");
  assert.equal(
    classifyDirectorSettlement(record, {
      ...expected,
      turnToken: "1-orchestrator-2.3",
    }),
    "stale_attempt",
  );
});

// ── ledger transitions ─────────────────────────────────────────────

test("retry clears stale report, cursor, tokens and wait; attempts are preserved", () => {
  const run1 = run([
    row({
      status: "failed",
      plannerAttempts: 2,
      attempts: [
        { attemptId: "1-planner-2", role: "planner", turnToken: "1-planner-2.1", revision: 0, at: 1 },
      ],
      currentAttemptId: "1-planner-2",
      currentTurnToken: "1-planner-2.1",
      consumedTurnToken: "1-planner-2.1",
      settlementCursor: "entry-9",
      waitingFor: "nested Build work",
      lastReport: buildWorkflowReport(report()),
      planPath: undefined,
    }),
  ]);
  const retried = retryDirectorRow(run1, "1", { role: "planner" });
  assert.equal(retried.ok, true);
  const row1 = retried.ok ? retried.value.rows[0] : undefined;
  assert.equal(row1?.status, "pending");
  assert.equal(row1?.lastReport, undefined);
  assert.equal(row1?.settlementCursor, undefined);
  assert.equal(row1?.currentTurnToken, undefined);
  assert.equal(row1?.consumedTurnToken, undefined);
  assert.equal(row1?.waitingFor, undefined);
  assert.equal(row1?.plannerAttempts, 2);
  assert.equal(row1?.attempts.length, 1);
});

test("interruptRun preserves accepted rows and interrupts only live turns", () => {
  const interrupted = interruptRun(
    run([
      row({ ref: "1", status: "accepted" }),
      row({ ref: "2", status: "planner" }),
      row({ ref: "3", status: "plan_ready" }),
    ], { currentRef: "1" }),
  );
  assert.equal(interrupted.rows[0].status, "accepted");
  assert.equal(interrupted.rows[1].status, "interrupted");
  assert.equal(interrupted.rows[2].status, "plan_ready");
  assert.equal(interrupted.currentRef, undefined);
  assert.equal(interrupted.phase, "interrupted");
});

test("close clears the current ref so the next picker cannot revisit it", () => {
  const closed = closeDirectorMilestone(
    run([
      row({ ref: "1", status: "orchestrator" }),
      row({ ref: "2", status: "pending" }),
    ], { currentRef: "1" }),
    "1",
    { status: "accepted" },
  );
  assert.equal(closed.currentRef, undefined);
  assert.equal(closed.rows[0].status, "accepted");
  assert.equal(firstUnresolvedRow(closed)?.ref, "2");
  const all = closeDirectorMilestone(closed, "2", { status: "skipped" });
  // A12: terminal is not delivered. Skipping the last milestone keeps its
  // UNDONE history and closes the run incomplete.
  assert.equal(all.phase, "incomplete");
  const delivered = closeDirectorMilestone(closed, "2", {
    status: "accepted",
  });
  assert.equal(delivered.phase, "complete");
});

// ── warm turns mint a new identity ────────────────────────────────

test("answer, feedback and resume each mint a distinct turn token", () => {
  const controller = createDirectorChildController();
  controller.begin("planner", "1", {
    attemptId: "1-planner-1",
    turnToken: "1-planner-1.1",
  });
  controller.markStarted();
  const first = controller.state().turnToken;
  controller.markQuestion("q-1");
  controller.answer();
  const afterAnswer = controller.state().turnToken;
  assert.notEqual(afterAnswer, first);
  assert.equal(controller.state().phase, "running");

  controller.markPaused();
  controller.markResumed();
  const afterResume = controller.state().turnToken;
  assert.notEqual(afterResume, afterAnswer);
  assert.equal(controller.state().phase, "running");
});

test("a paused resume is the only phase that mints a new turn", () => {
  const controller = createDirectorChildController();
  controller.begin("orchestrator", "1", {
    attemptId: "1-orchestrator-1",
    turnToken: "1-orchestrator-1.1",
  });
  controller.markStarted();
  assert.equal(controller.markResumed().ok, false);
  controller.markPaused();
  assert.equal(controller.markResumed().ok, true);
  assert.match(controller.state().turnToken ?? "", /\.2$/);
});

// ── roadmap-bound milestone identity ───────────────────────────────

const ROADMAP = [
  "# Roadmap",
  "",
  "## F0 — Foundation",
  "",
  "Boot the strict monorepo and freeze the contracts.",
  "",
  "## F1 — Chat spine",
  "",
  "Workspaces, sessions and persistence.",
  "",
  "## Unresolved findings",
  "",
  "F0 — Foundation appears again in this appendix and is not authority.",
].join("\n");

test("roadmap binding accepts the documented summary-plus-details shape", () => {
  const created = createDirectorRun({
    runId: "director-test",
    roadmapPath: ".pi/plans/roadmap.md",
    roadmapHash: "abc",
    gate: "roadmap",
  });
  const bound = bindRoadmapMilestones(created, ROADMAP, [
    { text: "F0 — Foundation" },
    { text: "F1 — Chat spine" },
  ]);
  assert.equal(bound.ok, true);
  assert.deepEqual(
    bound.ok ? bound.value.rows.map((entry) => entry.ref) : [],
    ["1", "2"],
  );
});

test("roadmap binding refuses duplicate, reordered and missing proposals", () => {
  const created = createDirectorRun({
    runId: "director-test",
    roadmapPath: ".pi/plans/roadmap.md",
    roadmapHash: "abc",
    gate: "roadmap",
  });
  const duplicate = bindRoadmapMilestones(created, ROADMAP, [
    { text: "F0 — Foundation" },
    { text: "F0 — Foundation" },
  ]);
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.ok ? "" : duplicate.reason, /repeats/);

  const reordered = bindRoadmapMilestones(created, ROADMAP, [
    { text: "F1 — Chat spine" },
    { text: "F0 — Foundation" },
  ]);
  assert.equal(reordered.ok, false);
  assert.match(reordered.ok ? "" : reordered.reason, /reverses/);

  const missing = bindRoadmapMilestones(created, ROADMAP, [
    { text: "F9 — Not in the roadmap" },
  ]);
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.reason, /not quoted/);
});

test("start refuses a roadmap that changed after approval", () => {
  const created = createDirectorRun({
    runId: "director-test",
    roadmapPath: ".pi/plans/roadmap.md",
    roadmapHash: "not-the-hash",
    gate: "roadmap",
  });
  const started = startDirectorRun({
    run: created,
    roadmapText: ROADMAP,
    milestones: [{ text: "F0 — Foundation" }],
    caps: { maxMilestones: 12 },
  });
  assert.equal(started.ok, false);
});

// ── continuity is generation-scoped ───────────────────────────────

test("a wake from an older session generation cannot fire after a newer one", () => {
  const timers: Array<{ run: () => void; cancel(): void }> = [];
  const sent: string[] = [];
  const coordinator = createOrchestratorContinuity({
    send: (value) => sent.push(value),
    isIdle: () => true,
    delayMs: 10,
    maxRetries: 5,
    schedule: (run) => {
      const timer = { run, cancel() {} };
      timers.push(timer);
      return timer;
    },
  });
  coordinator.wake({
    key: {
      sessionGeneration: "gen-1",
      runId: "run-1",
      rowRef: "1",
      attemptId: "a1",
      revision: 0,
      actionKind: "pending:1",
    },
    fingerprint: "old",
    send: () => sent.push("old-decision"),
    nudge: "old nudge",
  });
  coordinator.wake({
    key: {
      sessionGeneration: "gen-2",
      runId: "run-1",
      rowRef: "1",
      attemptId: "a2",
      revision: 1,
      actionKind: "plan_ready:2",
    },
    fingerprint: "new",
    send: () => sent.push("new-decision"),
    nudge: "new nudge",
  });
  // Only the newest pending timer can fire; a timer created by a later
  // re-arm must not be drained by this loop.
  const initial = [...timers];
  for (const timer of initial) timer.run();
  assert.equal(sent.filter((value) => value === "old-decision").length, 1);
  assert.equal(sent.filter((value) => value === "new-decision").length, 1);
  assert.equal(sent.filter((value) => value === "old nudge").length, 0);
  assert.equal(coordinator.pending()?.key.sessionGeneration, "gen-2");
});

// ── producer → branch → parent fence ─────────────────────────────

test("incident harness: a bound producer record settles; an unbound one does not", () => {
  const project = tmpProject();
  assert.ok(project.cwd.length > 0);
  const entries: unknown[] = [];
  const manager = {
    appendCustomEntry(customType: string, data?: unknown) {
      entries.push({
        type: "custom",
        customType,
        id: `entry-${entries.length + 1}`,
        data,
      });
    },
    getBranch() {
      return entries;
    },
  };
  // The parent writes the turn binding BEFORE the prompt.
  manager.appendCustomEntry(WORKFLOW_TURN_BINDING_ENTRY, binding());
  const read = readNewestTurnBinding(manager.getBranch());
  assert.equal(read.kind, "ok");
  if (read.kind !== "ok") return;

  // The producer resolves the newest binding from its own branch at emit time.
  const emitted = buildWorkflowReport({
    ...report(),
    attemptId: read.binding.attemptId,
    turnToken: read.binding.turnToken,
  });
  manager.appendCustomEntry("workflow-child-report", emitted);
  assert.equal(
    classifyDirectorSettlement({ kind: "report", report: emitted }, expectation),
    "current",
  );

  // The incident record: a v2 record with no binding never settles.
  const unbound = buildWorkflowReport({ ...report(), attemptId: undefined, turnToken: undefined });
  assert.equal(
    classifyDirectorSettlement({ kind: "report", report: unbound }, expectation),
    "unbound",
  );
});

// ── acceptance never promises a Git write ─────────────────────────

test("acceptance wording never promises a commit and the batch applier is not wired", () => {
  assert.match(DIRECTOR_EXECUTION_PROMPT, /does not stage or commit/);
  assert.doesNotMatch(
    DIRECTOR_EXECUTION_PROMPT,
    /applies the milestone's bounded commit requests/,
  );
  const accept = DIRECTOR_TOOLS.find((tool) => tool.name === "director_accept");
  assert.ok(accept);
  assert.match(accept?.description ?? "", /does NOT stage or commit/);
  // Only the shared accepted-row helper may write Git. Director acceptance must
  // not reach the deferred batch applier in this version.
  const source = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /applyDirectorCommitBatch\(/);
  assert.doesNotMatch(source, /from "\.\/director-commit\.ts"/);
});

// ── admission + preflight ──────────────────────────────────────────

test("a retained print-mode orchestrator child is admitted; a root is not", () => {
  const lineage = orchestratorLineageFor({
    cwd: "/repo",
    agentDir: "/agent",
    modelRef: { provider: "test", id: "model" },
    findModel: () => undefined,
    selfExtensionPath: "/ext/index.ts",
    rootSessionId: "root-1",
    parentSessionId: "root-1",
    milestoneRef: "1",
    milestoneText: "F0",
    planPath: ".pi/plans/f0.md",
    planHash: "abc",
    runId: "run-1",
    rowRef: "1",
    attemptId: "1-orchestrator-1",
  });
  assert.equal(lineage.role, "orchestrator");
  assert.equal(lineage.mayOrchestrate, true);
  assert.equal(lineage.runId, "run-1");
  assert.equal(lineage.rowRef, "1");
  assert.equal(lineage.attemptId, "1-orchestrator-1");

  // The binder derives `in-process` from the host-written lineage, and the
  // admission helper still requires an orchestrator at depth > 0.
  const retained = admitOrchestratorHost({
    hasUI: false,
    mode: "print",
    childBinding: "in-process",
    lineageRole: lineage.role,
    depth: lineage.depth,
  });
  assert.equal(retained.ok, true);
  const root = admitOrchestratorHost({
    hasUI: false,
    mode: "print",
    childBinding: "none",
    lineageRole: undefined,
    depth: 0,
  });
  assert.equal(root.ok, false);
});

test("an unreadable Git index is a blocker, not a clean index", () => {
  const blocked = evaluateGitPreflight({
    repoRoot: "/repo",
    head: "deadbeef",
    indexError: "git ls-files -u failed",
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.ok ? "" : blocked.code, "unmerged_index");
});
