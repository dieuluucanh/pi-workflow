/**
 * Director short admission — deterministic end-to-end seams.
 *
 * No provider, SDK session or filesystem Git object is created. The fake child
 * models the ONE property that matters here: the launch returns while the turn
 * is still running, and completion arrives as a single fenced wake.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { launchDirectorTurn } from "./director-turn.ts";
import {
  DIRECTOR_RUN_VERSION,
  beginPlanner,
  bindMilestones,
  closeDirectorMilestone,
  createDirectorRun,
  restoreDirectorRunOutcome,
} from "./director-run.ts";

function controlledChild() {
  const listeners = new Set<(event: unknown) => void>();
  let settleTurn: (() => void) | undefined;
  return {
    child: {
      subscribe(listener: (event: unknown) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      appendTurnBinding() {
        return true;
      },
      prompt() {
        // The turn stays live until the test explicitly settles it.
        return new Promise<void>((resolve) => {
          settleTurn = () => {
            for (const listener of [...listeners]) {
              listener({ type: "agent_settled" });
            }
            resolve();
          };
        });
      },
      async abort() {},
    },
    settle() {
      settleTurn?.();
    },
  };
}

test("dispatch returns after admission while the child is still live", async () => {
  const fake = controlledChild();
  const admissions: string[] = [];
  const outcomes: string[] = [];
  const launched = launchDirectorTurn({
    child: fake.child,
    text: "kickoff",
    admission: {
      ref: "1",
      role: "planner",
      attemptId: "a1",
      turnToken: "a1.1",
      warm: false,
    },
    binding: {
      version: 1,
      rootSessionId: "root",
      childKey: "child-1",
      role: "planner",
      milestoneRef: "1",
      attemptId: "a1",
      turnToken: "a1.1",
      revision: 0,
      at: Date.now(),
    },
    timeoutMs: 30_000,
    runtime: {
      onAdmitted: (admission) => {
        admissions.push(admission.attemptId);
      },
      onOutcome: (outcome) => {
        outcomes.push(outcome.kind);
      },
    },
  });
  assert.equal(launched.ok, true);
  assert.deepEqual(admissions, ["a1"]);
  // The tool already returned; nothing settled yet and no wake fired.
  assert.deepEqual(outcomes, []);
  fake.settle();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(outcomes, ["settled"]);
});

test("one settled turn produces exactly one recorded decision", async () => {
  const fake = controlledChild();
  let decisions = 0;
  launchDirectorTurn({
    child: fake.child,
    text: "kickoff",
    admission: {
      ref: "1",
      role: "orchestrator",
      attemptId: "a2",
      turnToken: "a2.1",
      warm: false,
    },
    binding: {
      version: 1,
      rootSessionId: "root",
      childKey: "child-1",
      role: "orchestrator",
      milestoneRef: "1",
      attemptId: "a2",
      turnToken: "a2.1",
      revision: 0,
      at: Date.now(),
    },
    timeoutMs: 30_000,
    runtime: {
      onAdmitted: () => {},
      onOutcome: () => {
        decisions += 1;
      },
    },
  });
  fake.settle();
  fake.settle();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(decisions, 1);
});

test("a second accept finds no awaiting milestone (no duplicate receipt)", () => {
  const run = createDirectorRun({
    runId: "director-accept",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    roadmapHash: "h",
    gate: "roadmap",
  });
  const bound = bindMilestones(run, [{ text: "F0" }], { maxMilestones: 4 });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const approved = beginPlanner(bound.value, "1", { maxPlannerAttempts: 3 }, {
    attemptId: "a1",
  });
  assert.equal(approved.ok, true);
  if (!approved.ok) return;
  const closed = closeDirectorMilestone(approved.value, "1", {
    status: "accepted",
  });
  // The second accept path selects only a row in `orchestrator` status, so a
  // closed milestone cannot be accepted again.
  const awaiting = closed.rows.find((row) => row.status === "orchestrator");
  assert.equal(awaiting, undefined);
  assert.equal(closed.phase, "complete");
});

test("a reload restores the decision but never starts a child", () => {
  const run = createDirectorRun({
    runId: "director-reload",
    roadmapPath: "/work/.pi/plans/roadmap.md",
    roadmapHash: "h",
    gate: "roadmap",
  });
  const bound = bindMilestones(run, [{ text: "F0" }], { maxMilestones: 4 });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  const begun = beginPlanner(
    bound.value,
    "1",
    { maxPlannerAttempts: 3 },
    { attemptId: "orch-1" },
  );
  assert.equal(begun.ok, true);
  if (!begun.ok) return;
  const persisted = JSON.parse(
    JSON.stringify({ ...begun.value, phase: "paused" }),
  ) as unknown;
  const restored = restoreDirectorRunOutcome(persisted);
  assert.equal(restored.kind, "restored");
  if (restored.kind !== "restored") return;
  assert.equal(restored.run.version, DIRECTOR_RUN_VERSION);
  assert.equal(restored.run.rows[0]?.currentAttemptId, "orch-1");
  // Restore is a read: no child, no attempt increment, no success. A v2 live
  // turn cannot survive the restore, so it is interrupted (never a ghost the
  // dispatcher would skip).
  assert.equal(restored.run.rows[0]?.plannerAttempts, 1);
  assert.equal(restored.run.rows[0]?.status, "interrupted");
});
