/**
 * Director recovery projection — pure, read-time.
 *
 * The incident's saved state is `phase: "running"` with a failed row and no
 * live child. The footer/status must say blocked and name the verb without a
 * write and without the memory-only auto-stop.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { createDirectorRun } from "./director-run.ts";
import {
  directorLegalActions,
  directorRecoveryLine,
  directorRecoveryState,
  renderSituationBrief,
  situationBrief,
} from "./director-recovery.ts";

function run(
  statuses: Array<{ status: string; notes?: string }>,
  phase = "running",
) {
  const base = createDirectorRun({
    runId: "run-1",
    roadmapPath: "roadmap.md",
    roadmapHash: "hash",
    gate: "roadmap",
  });
  return {
    ...base,
    phase: phase as typeof base.phase,
    rows: statuses.map((entry, index) => ({
      ref: String(index + 1),
      text: `milestone ${index + 1}`,
      status: entry.status as never,
      plannerAttempts: 0,
      orchestratorAttempts: 0,
      feedbackRounds: 0,
      questions: 0,
      attempts: [],
      ...(entry.notes === undefined ? {} : { notes: entry.notes }),
    })),
  };
}

test("the incident shape is blocked at read time with no write and no stop", () => {
  const state = directorRecoveryState(
    run([
      { status: "failed", notes: "the child produced no activity for 20 minutes" },
      { status: "pending" },
    ]),
  );
  assert.equal(state.blocked, true);
  assert.equal(state.ref, "1");
  assert.match(state.reason ?? "", /no activity/);
  assert.equal(state.nextAction, "/director retry");
  assert.equal(directorRecoveryLine(state), "/director retry");
});

test("a failed row with a live child is mid-settlement, not blocked", () => {
  const state = directorRecoveryState(
    run([{ status: "failed", notes: "settling" }]),
    { childPhase: "running" },
  );
  assert.equal(state.blocked, false);
});

test("an in-memory auto-stop names the review verb", () => {
  const state = directorRecoveryState(run([{ status: "pending" }]), {
    autoStop: {
      ref: "1",
      action: "review",
      reason: "the exact-artifact review failed",
    },
  });
  assert.equal(state.blocked, true);
  assert.equal(state.nextAction, "/director review");
});

test("a recovery pause names /director resume with the recorded session", () => {
  const base = run(
    [
      { status: "failed", notes: "weekly usage limit" },
      { status: "pending" },
    ],
    "paused",
  );
  const withPause = {
    ...base,
    rows: base.rows.map((row, index) =>
      index === 0
        ? ({
            ...row,
            pause: {
              source: "failure",
              kind: "quota",
              reason: "weekly usage limit",
              attemptId: "a1",
              sessionId: "wt-root-orchestrator-abc",
              at: 1,
            },
            attempts: [
              {
                attemptId: "a1",
                role: "orchestrator",
                turnToken: "a1.1",
                revision: 0,
                sessionId: "wt-root-orchestrator-abc",
                at: 1,
              },
            ],
          } as never)
        : row,
    ),
  };
  const state = directorRecoveryState(withPause);
  assert.equal(state.blocked, true);
  assert.equal(state.sessionId, "wt-root-orchestrator-abc");
  assert.equal(state.nextAction, "/director resume wt-root-orchestrator-abc");
});

test("a completed run is never blocked", () => {
  const state = directorRecoveryState(
    run([{ status: "accepted" }, { status: "skipped" }], "complete"),
  );
  assert.equal(state.blocked, false);
  assert.equal(directorRecoveryLine(state), undefined);
});

test("the situation brief names the cause, the session and executable verbs", () => {
  const base = run([{ status: "plan_ready" }]);
  const row = {
    ...base.rows[0]!,
    reviewVerdict: "failed" as const,
    review: {
      verdict: "failed" as const,
      source: "handoff" as const,
      at: 1,
      modelLabel: "opencode-go/subq-savant-1.4-free",
      failure: {
        kind: "provider" as const,
        reason: "stream ended before a terminal response event",
        at: 1,
      },
    },
  };
  const brief = situationBrief({ ...base, rows: [row] });
  assert.ok(brief);
  assert.equal(brief.ref, "1");
  assert.equal(brief.model, "opencode-go/subq-savant-1.4-free");
  assert.ok(
    brief.legalActions.some((action) => action.verb === "director_retry"),
  );
  const text = renderSituationBrief(brief);
  assert.match(text, /milestone 1/);
  assert.match(text, /actions:/);
});

test("a paused run lists only runnable verbs", () => {
  const base = run([{ status: "failed" }], "paused");
  assert.deepEqual(
    directorLegalActions(base.rows[0]!, {
      paused: true,
      hasSession: false,
    }).map((action) => action.verb),
    ["director_resume", "director_skip", "director_abort"],
  );
});


test("specific failure reason survives an automatic-stop summary", () => {
  const base = run([{ status: "plan_ready" }]);
  const row = {
    ...base.rows[0]!,
    reviewVerdict: "failed" as const,
    review: {
      verdict: "failed" as const,
      source: "handoff" as const,
      at: 1,
      modelLabel: "m",
      failure: { kind: "bootstrap" as const, reason: "specific provider cause", at: 1 },
    },
  };
  const brief = situationBrief(
    { ...base, rows: [row] },
    {
      childPhase: "plan_ready",
      autoStop: {
        ref: "1",
        action: "delegate-review",
        reason: "automatic stop summary",
      },
    },
  );
  assert.ok(brief);
  assert.match(brief.reason ?? "", /specific provider cause/);
  assert.match(brief.reason ?? "", /automatic stop summary/);
});
