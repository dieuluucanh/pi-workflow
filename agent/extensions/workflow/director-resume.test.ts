/**
 * Director resume-target resolution — pure, ordered and ambiguous-safe.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { createDirectorRun, type DirectorMilestone, type DirectorRun } from "./director-run.ts";
import {
  resolveDirectorChildModelPlan,
  resolveDirectorResumeTarget,
} from "./director-resume.ts";

function run(
  rows: Array<Partial<DirectorMilestone>>,
  phase: DirectorRun["phase"] = "running",
): DirectorRun {
  const base = createDirectorRun({
    runId: "run-1",
    roadmapPath: "/work/.pi/plans/roadmap-director.md",
    roadmapHash: "hash",
    gate: "roadmap",
    createdAt: 1,
  });
  return {
    ...base,
    phase,
    rows: rows.map((entry, index) => ({
      ref: String(index + 1),
      text: `milestone ${index + 1}`,
      status: "pending",
      plannerAttempts: 0,
      orchestratorAttempts: 0,
      feedbackRounds: 0,
      questions: 0,
      attempts: [],
      ...entry,
    })),
  };
}

test("a retained child for the recorded attempt is a warm resume", () => {
  const target = resolveDirectorResumeTarget(
    run([
      {
        status: "failed",
        pause: {
          source: "failure",
          kind: "quota",
          reason: "weekly usage limit",
          attemptId: "a1",
          sessionId: "wt-root-orchestrator-abc",
          at: 2,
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
      },
    ]),
    {
      live: {
        attemptId: "a1",
        turnToken: "a1.1",
        sessionId: "wt-root-orchestrator-abc",
        phase: "paused",
      },
    },
  );
  assert.equal(target.ok, true);
  if (!target.ok) return;
  assert.equal(target.mode, "warm");
  assert.equal(target.ref, "1");
  assert.equal(target.role, "orchestrator");
  assert.equal(target.sessionId, "wt-root-orchestrator-abc");
});

test("a saved session file with no live child is reopened", () => {
  const target = resolveDirectorResumeTarget(
    run([
      {
        status: "failed",
        attempts: [
          {
            attemptId: "a1",
            role: "planner",
            turnToken: "a1.1",
            revision: 0,
            sessionId: "wt-root-planner-abc",
            sessionFile: "/agent/worktrees/root/sessions/child.jsonl",
            at: 1,
          },
        ],
      },
    ]),
  );
  assert.equal(target.ok, true);
  if (!target.ok) return;
  assert.equal(target.mode, "reopen");
  assert.equal(target.sessionFile, "/agent/worktrees/root/sessions/child.jsonl");
});

test("a recorded plan with no session is re-admitted", () => {
  const target = resolveDirectorResumeTarget(
    run([
      {
        status: "failed",
        planPath: "/work/.pi/plans/f0.md",
        planHash: "h",
        orchestratorAttempts: 1,
      },
    ]),
  );
  assert.equal(target.ok, true);
  if (!target.ok) return;
  assert.equal(target.mode, "readmit");
  assert.equal(target.role, "orchestrator");
});

test("an Orchestrator with neither session nor plan refuses re-admission", () => {
  const target = resolveDirectorResumeTarget(
    run([{ status: "failed", orchestratorAttempts: 1 }]),
  );
  assert.equal(target.ok, false);
  if (target.ok) return;
  assert.equal(target.code, "resume_plan_missing");
});

test("an explicit id must name exactly one current milestone", () => {
  const base = run([
    { status: "failed", attempts: [{ attemptId: "a1", role: "planner", turnToken: "a1.1", revision: 0, sessionId: "s1", at: 1 }] },
    { status: "pending", attempts: [{ attemptId: "a2", role: "planner", turnToken: "a2.1", revision: 0, sessionId: "s2", at: 2 }] },
  ]);
  const current = resolveDirectorResumeTarget(base, { sessionId: "s1" });
  assert.equal(current.ok, true);
  if (!current.ok) return;
  assert.equal(current.ref, "1");

  const later = resolveDirectorResumeTarget(base, { sessionId: "s2" });
  assert.equal(later.ok, false);
  if (later.ok) return;
  assert.equal(later.code, "resume_target_not_current");
});

test("an id matching two rows is ambiguous, an unknown id is refused", () => {
  const duplicated = run([
    { status: "failed", attempts: [{ attemptId: "a1", role: "planner", turnToken: "a1.1", revision: 0, sessionId: "shared", at: 1 }] },
    { status: "pending", attempts: [{ attemptId: "a2", role: "planner", turnToken: "a2.1", revision: 0, sessionId: "shared", at: 2 }] },
  ]);
  const ambiguous = resolveDirectorResumeTarget(duplicated, { sessionId: "shared" });
  assert.equal(ambiguous.ok, false);
  if (ambiguous.ok) return;
  assert.equal(ambiguous.code, "resume_target_ambiguous");
  assert.match(ambiguous.reason, /1, 2/);

  const unknown = resolveDirectorResumeTarget(duplicated, { sessionId: "nope" });
  assert.equal(unknown.ok, false);
  if (unknown.ok) return;
  assert.equal(unknown.code, "resume_target_unknown");
});

test("a tree entry maps an id to its milestone ref", () => {
  const target = resolveDirectorResumeTarget(
    run([
      {
        status: "failed",
        planPath: "/work/.pi/plans/f0.md",
        planHash: "h",
        attempts: [{ attemptId: "a1", role: "orchestrator", turnToken: "a1.1", revision: 0, sessionId: "s1", at: 1 }],
      },
    ]),
    {
      sessionId: "nested-session",
      tree: [{ key: "builder-1", sessionId: "nested-session", ref: "1" }],
    },
  );
  assert.equal(target.ok, true);
  if (!target.ok) return;
  assert.equal(target.ref, "1");
});

test("a terminal run is never resumed", () => {
  const incomplete = resolveDirectorResumeTarget(
    run([{ status: "failed" }], "incomplete"),
  );
  assert.equal(incomplete.ok, false);
  if (incomplete.ok) return;
  assert.equal(incomplete.code, "director_run_incomplete");
});

test("the Director child model plan maps Planner to builder and names the role", () => {
  const planner = resolveDirectorChildModelPlan({
    kind: "planner",
    roleModel: { provider: "p", id: "m", thinking: "high" },
  });
  assert.equal(planner.ok, true);
  if (!planner.ok) return;
  assert.deepEqual(planner.launch, {
    provider: "p",
    id: "m",
    thinking: "high",
  });

  const fallback = resolveDirectorChildModelPlan({
    kind: "orchestrator",
    fallbackModel: {
      provider: "f",
      id: "g",
      contextWindow: 10,
      maxOutputTokens: 2,
    },
  });
  assert.equal(fallback.ok, true);
  if (!fallback.ok) return;
  assert.equal(fallback.launch.provider, "f");

  const missing = resolveDirectorChildModelPlan({ kind: "planner" });
  assert.equal(missing.ok, false);
  if (missing.ok) return;
  assert.match(missing.error, /Planner model is required/);
});

test("the newest attempt wins even when only it recorded a node id", () => {
  const target = resolveDirectorResumeTarget(
    run([
      {
        status: "failed",
        attempts: [
          {
            attemptId: "a1",
            role: "planner",
            turnToken: "a1.1",
            revision: 0,
            sessionId: "old-session",
            sessionFile: "/agent/old.jsonl",
            at: 1,
          },
          {
            attemptId: "a2",
            role: "planner",
            turnToken: "a2.1",
            revision: 0,
            nodeId: "planner-new",
            at: 2,
          },
        ],
      },
    ]),
    {
      nodeIdentity: (nodeId) =>
        nodeId === "planner-new"
          ? { sessionId: "new-session", sessionFile: "/agent/new.jsonl" }
          : undefined,
    },
  );
  assert.equal(target.ok, true);
  if (!target.ok) return;
  assert.equal(target.sessionId, "new-session");
  assert.equal(target.sessionFile, "/agent/new.jsonl");
  assert.equal(target.nodeId, "planner-new");
});

test("a persisted failed review resolves to re-review, never reopen", () => {
  const target = resolveDirectorResumeTarget(
    run([
      {
        status: "plan_ready",
        reviewVerdict: "failed",
        planPath: "/work/.pi/plans/f0.md",
        planHash: "whole",
        planHashBody: "body",
        attempts: [
          {
            attemptId: "a1",
            role: "planner",
            turnToken: "a1.1",
            revision: 0,
            sessionId: "wt-root-planner-abc",
            sessionFile: "/agent/worktrees/root/sessions/child.jsonl",
            at: 1,
          },
        ],
      },
    ]),
  );
  assert.equal(target.ok, true);
  if (!target.ok) return;
  // A saved session file would normally mean reopen; the failed verdict wins.
  assert.equal(target.mode, "re-review");
  assert.equal(target.role, "planner");
  assert.equal(target.planPath, "/work/.pi/plans/f0.md");
  assert.equal(target.planHash, "whole");
  assert.equal(target.planHashBody, "body");
});
