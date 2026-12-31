/**
 * Director authoring phase (plan step 1).
 *
 * The visible Director mode has two phases. Without a validated bound run it
 * is AUTHORING a roadmap and must carry Plan's authority: `.pi/plans/` writes
 * only, verification-only shell, read-only TODOs, no `director_*` instruments.
 * A bound run keeps the full Director envelope (proven by the pure projection
 * and tool-set tests in workflow-mode.test.ts).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";

import workflowExtension from "./index.ts";
import { HANDOFF_APPROVE_LABEL } from "./handoff-view.ts";
import { getUtcDateTimePrefix, planHash } from "./utils.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakePi,
  submitThenFinish,
  tmpProject,
} from "./test-support.ts";

async function boot(over: { hasUI?: boolean; customAnswer?: unknown } = {}) {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: x") });
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    // Terminal host: the five-mode ring puts Director first.
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: over.hasUI === true,
    branch: [],
    ...(over.customAnswer === undefined
      ? {}
      : { customAnswer: over.customAnswer }),
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  return {
    pi,
    ctx: made.ctx,
    cwd,
    notifies: made.notifies,
    fake: made,
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* shutdown is best-effort in the fake host */
      }
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    },
  };
}

function persistedMode(pi: ReturnType<typeof makeFakePi>) {
  const entry = [...pi.entries].reverse().find((item) => item.type === "workflow");
  return (entry?.data as { mode?: string | null } | undefined)?.mode ?? null;
}

function persistedDirector(pi: ReturnType<typeof makeFakePi>) {
  const entry = [...pi.entries].reverse().find((item) => item.type === "workflow");
  return entry?.data as
    | { directorIntent?: boolean; directorRun?: unknown }
    | undefined;
}

let callSeq = 0;

function toolCall(
  pi: ReturnType<typeof makeFakePi>,
  ctx: unknown,
  toolName: string,
  input: Record<string, unknown>,
) {
  const handlers = pi.handlers.get("tool_call") ?? [];
  assert.ok(handlers.length > 0, "tool_call handler registered");
  return handlers[0](
    { toolName, toolCallId: `a${++callSeq}`, input },
    ctx,
  ) as Promise<{ block?: boolean; reason?: string } | undefined>;
}

/** Tab once from Default on a Terminal host: Default → Director (authoring). */
async function enterDirectorAuthoring(
  pi: ReturnType<typeof makeFakePi>,
  ctx: unknown,
) {
  const shortcut = pi.shortcuts.tab;
  assert.ok(shortcut, "Tab shortcut registered");
  await shortcut.handler(ctx);
}

test("authoring: Tab enters a VISIBLE Director that carries Plan tools", async () => {
  const b = await boot();
  try {
    await enterDirectorAuthoring(b.pi, b.ctx);
    assert.equal(persistedMode(b.pi), "director", "the mode is Director, not Plan");
    assert.equal(persistedDirector(b.pi)?.directorIntent, true);
    assert.equal(persistedDirector(b.pi)?.directorRun ?? null, null);

    const active = b.pi.getActiveTools();
    assert.ok(active.includes("plan_revision_done"), "Plan's revision tool is active");
    assert.ok(active.includes("workflow_todo"));
    // The one deliberate exception: the non-executing roster proposal
    // surface. Every Director INSTRUMENT (anything that acts on a run) stays
    // inactive before a validated run.
    assert.deepEqual(
      active.filter((name) => name.startsWith("director_")),
      ["director_propose_roster"],
      "only the authoring proposal surface is active before a validated run",
    );
    // Mode entry starts no work.
    assert.deepEqual(b.pi.sent, []);
  } finally {
    await b.cleanup();
  }
});

test("authoring: source writes are blocked, .pi/plans/ writes are allowed", async () => {
  const b = await boot();
  try {
    await enterDirectorAuthoring(b.pi, b.ctx);

    const source = await toolCall(b.pi, b.ctx, "write", {
      path: "src/app.ts",
      content: "nope",
    });
    assert.equal(source?.block, true, "source writes must be refused");
    assert.match(String(source?.reason), /Plan mode: write blocked/);

    const plan = await toolCall(b.pi, b.ctx, "write", {
      path: ".pi/plans/2026-12-08-1300-director-roadmap.md",
      content: "# Roadmap",
    });
    assert.notEqual(plan?.block, true, "a roadmap write is allowed");

    const outside = await toolCall(b.pi, b.ctx, "edit", {
      path: "README.md",
      oldText: "a",
      newText: "b",
    });
    assert.equal(outside?.block, true, "edits outside .pi/plans/ are refused");
  } finally {
    await b.cleanup();
  }
});

test("authoring: mutating shell is refused, verification shell passes", async () => {
  const b = await boot();
  try {
    await enterDirectorAuthoring(b.pi, b.ctx);

    const rm = await toolCall(b.pi, b.ctx, "bash", { command: "rm -rf src" });
    assert.equal(rm?.block, true, "mutating shell must be refused");
    assert.match(String(rm?.reason), /planner role/);

    const ls = await toolCall(b.pi, b.ctx, "bash", { command: "ls" });
    assert.notEqual(ls?.block, true, "read-only shell stays available");

    const tsc = await toolCall(b.pi, b.ctx, "bash", {
      command: "npm run typecheck",
    });
    assert.notEqual(tsc?.block, true, "verification commands stay available");

    const redirect = await toolCall(b.pi, b.ctx, "bash", {
      command: "echo hi > src/app.ts",
    });
    assert.equal(redirect?.block, true, "shell cannot write source files");
  } finally {
    await b.cleanup();
  }
});

test("authoring: TODOs are read-only and execution indicators stay off", async () => {
  const b = await boot();
  try {
    await enterDirectorAuthoring(b.pi, b.ctx);
    const todo = (b.pi.tools as any).workflow_todo;
    assert.ok(todo, "workflow_todo registered");

    const added = await todo.execute(
      "t-add",
      { action: "add", text: "implement the roadmap" },
      undefined,
      undefined,
      b.ctx,
    );
    assert.equal(added.isError, true, "authoring never creates execution rows");

    const listed = await todo.execute(
      "t-list",
      { action: "list" },
      undefined,
      undefined,
      b.ctx,
    );
    assert.equal(listed.isError ?? false, false, "listing stays available");
  } finally {
    await b.cleanup();
  }
});

test("authoring: Director instruments refuse before a validated run", async () => {
  const b = await boot();
  try {
    await enterDirectorAuthoring(b.pi, b.ctx);
    const status = (b.pi.tools as any).director_status;
    assert.ok(status, "director tools stay registered (truthful refusal)");
    const result = await status.execute("t-status", {}, undefined, undefined, b.ctx);
    assert.match(
      JSON.stringify(result),
      /No Director roadmap is bound|No Director run is bound|Director tools are available only/,
    );
    const dispatch = (b.pi.tools as any).director_dispatch;
    const refused = await dispatch.execute(
      "t-dispatch",
      {},
      undefined,
      undefined,
      b.ctx,
    );
    assert.match(
      JSON.stringify(refused),
      /No Director roadmap is bound|No Director run is bound|Director tools are available only/,
    );
    assert.deepEqual(b.pi.sent, [], "a refused tool creates no turn");
  } finally {
    await b.cleanup();
  }
});

test("authoring: a Desktop host keeps the four-mode ring (no Director on Tab)", async () => {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: x") });
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    isTerminalHost: () => false,
  });
  const made = makeFakeCtx({ cwd, hasUI: false, branch: [] });
  try {
    await pi.emit("session_start", { reason: "startup" }, made.ctx);
    await pi.shortcuts.tab.handler(made.ctx);
    assert.equal(persistedMode(pi), "plan", "Desktop Tab still goes to Plan");
  } finally {
    try {
      await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
    } catch {
      /* best effort */
    }
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

// ── Review loop in the authoring phase (plan step 2) ─────────────────

/** Boot with Review Mode on and a roadmap already on disk. */
async function bootReviewAuthoring() {
  const { root, cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  fs.mkdirSync(path.join(cwd, ".pi", "plans"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, ".pi", "settings.json"),
    JSON.stringify(
      {
        workflow: {
          commitPolicy: { mode: "never" },
          reviewMode: {
            enabled: true,
            rounds: 1,
            passes: 1,
            maxRevisions: 3,
            timeoutMs: 10_000,
            providerRecovery: "off",
            fallbackOnError: "skip",
          },
        },
      },
      null,
      2,
    ),
  );
  const planPath = path.join(
    cwd,
    ".pi",
    "plans",
    `${getUtcDateTimePrefix()}-director-roadmap.md`,
  );
  const planText = "# Roadmap: one milestone\n\n## Steps\n\n1. Do the thing.\n";
  fs.writeFileSync(planPath, planText, "utf8");
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: loop") });
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: false, branch: [], idle: false });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  return {
    pi,
    ctx: made.ctx,
    cwd,
    planPath,
    planText,
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* best effort */
      }
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    },
  };
}

test("authoring: a submitted roadmap reaches Review and stays in Director mode", async () => {
  const b = await bootReviewAuthoring();
  try {
    await enterDirectorAuthoring(b.pi, b.ctx);
    assert.equal(persistedMode(b.pi), "director");

    // The Planner wrote the roadmap in this run, then the run ended.
    await b.pi.emit(
      "tool_result",
      { toolName: "write", isError: false, input: { path: b.planPath } },
      b.ctx,
    );
    await b.pi.emit(
      "agent_end",
      {
        type: "agent_end",
        willRetry: false,
        messages: [
          {
            role: "assistant",
            content: [{ type: "text", text: b.planText }],
          },
        ],
      },
      b.ctx,
    );

    // Review was ADMITTED (Plan-only admission would have skipped it) and the
    // revise round produced the usual single Planner revision follow-up.
    const followUps = b.pi.sent.filter(
      (send) => (send.options as { deliverAs?: string } | undefined)?.deliverAs === "followUp",
    );
    assert.equal(followUps.length, 1, "one revision follow-up from the review loop");
    assert.match(String(followUps[0]!.content), /Planner revision — round 1 of 3/);
    // The visible mode never fell back to Plan for the revision turn.
    assert.equal(persistedMode(b.pi), "director");
  } finally {
    await b.cleanup();
  }
});

test("authoring: the mission names Director authoring, never execution", async () => {
  const b = await bootReviewAuthoring();
  try {
    await enterDirectorAuthoring(b.pi, b.ctx);
    const results = (await b.pi.emit(
      "before_agent_start",
      { type: "before_agent_start", messageType: "user", prompt: "write the roadmap" },
      b.ctx,
    )) as any[];
    const message = results.find((r) => r?.message)?.message;
    assert.ok(message, "the authoring mission is injected");
    assert.equal(message.customType, "workflow-plan-context");
    assert.match(String(message.content), /DIRECTOR MODE ACTIVE/);
    assert.match(String(message.content), /-director-/);
    assert.doesNotMatch(
      String(message.content),
      /DIRECTOR EXECUTION|director_start with the milestones/,
      "the execution mission is reserved for a bound run",
    );

    // A stale execution prompt from another phase is filtered out.
    const filtered = (await b.pi.emit(
      "context",
      {
        messages: [
          { role: "user", content: "hi" },
          { customType: "workflow-director-context", role: "custom", content: "old" },
        ],
      },
      b.ctx,
    )) as any[];
    const kept = filtered
      .flatMap((r: any) => r?.messages ?? [])
      .filter((m: any) => m?.customType === "workflow-director-context");
    assert.deepEqual(kept, [], "no execution context while authoring");
  } finally {
    await b.cleanup();
  }
});

test("ordinary Plan control: the same loop still runs in Plan mode", async () => {
  const b = await bootReviewAuthoring();
  try {
    // No Tab: Default → /plan keeps the ordinary Plan flow.
    await b.pi.commands.plan.handler("", b.ctx);
    assert.equal(persistedMode(b.pi), "plan");
    await b.pi.emit(
      "tool_result",
      { toolName: "write", isError: false, input: { path: b.planPath } },
      b.ctx,
    );
    await b.pi.emit(
      "agent_end",
      {
        type: "agent_end",
        willRetry: false,
        messages: [
          { role: "assistant", content: [{ type: "text", text: b.planText }] },
        ],
      },
      b.ctx,
    );
    assert.equal(persistedMode(b.pi), "plan");
    const followUps = b.pi.sent.filter(
      (send) => (send.options as { deliverAs?: string } | undefined)?.deliverAs === "followUp",
    );
    assert.equal(followUps.length, 1, "ordinary Plan review is unchanged");
  } finally {
    await b.cleanup();
  }
});

// ── One approval → automatic Director start (plan step 3) ────────────

function approveAnswer() {
  return {
    answers: [{ answer: HANDOFF_APPROVE_LABEL, wasCustom: false }],
    cancelled: false,
  };
}

/** Persisted handoff decision, if any. */
function persistedDecision(pi: ReturnType<typeof makeFakePi>) {
  const entry = [...pi.entries].reverse().find((item) => item.type === "workflow");
  return (entry?.data as { pendingHandoffDecision?: any } | undefined)
    ?.pendingHandoffDecision;
}

function handoffRoutes(pi: ReturnType<typeof makeFakePi>) {
  return pi.entries.filter((item) => item.type === "workflow-handoff-route");
}

function followUps(pi: ReturnType<typeof makeFakePi>) {
  return pi.sent.filter(
    (send) =>
      (send.options as { deliverAs?: string } | undefined)?.deliverAs ===
      "followUp",
  );
}

/** Authoring Director → written roadmap → run end → native approval modal. */
async function approveRoadmap(
  b: Awaited<ReturnType<typeof boot>>,
  planPath: string,
  product?: unknown,
) {
  await enterDirectorAuthoring(b.pi, b.ctx);
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.writeFileSync(planPath, ROADMAP_TEXT, "utf8");
  await b.pi.emit(
    "tool_result",
    { toolName: "write", isError: false, input: { path: planPath } },
    b.ctx,
  );
  if (product !== undefined) {
    const proposal = (b.pi.tools as any).director_propose_roster;
    const proposed = await proposal.execute(
      "t-product-proposal",
      { milestones: [{ text: "milestone one" }], product },
      undefined,
      undefined,
      b.ctx,
    );
    assert.notEqual(proposed.details?.ok, false, JSON.stringify(proposed.details));
  }
  await b.pi.emit(
    "agent_end",
    {
      type: "agent_end",
      willRetry: false,
      messages: [
        { role: "assistant", content: [{ type: "text", text: ROADMAP_TEXT }] },
      ],
    },
    b.ctx,
  );
}

const ROADMAP_TEXT =
  "# Roadmap: one milestone\n\n## Steps\n\n1. milestone one\n";

test("handoff: approving a roadmap starts Director with ZERO execution chooser", async () => {
  const b = await boot({ hasUI: true, customAnswer: approveAnswer() });
  try {
    const planPath = path.join(
      b.cwd,
      ".pi",
      "plans",
      `${getUtcDateTimePrefix()}-director-roadmap.md`,
    );
    await approveRoadmap(b, planPath);

    // Exactly ONE modal: the plan approval question. No Build/Orchestrator chooser.
    assert.equal(
      (b.fake as any).customs.length,
      1,
      "only the approval question is shown",
    );
    assert.equal(persistedMode(b.pi), "director", "same session, Director mode");
    const director = persistedDirector(b.pi) as any;
    assert.equal(director?.directorRun?.phase, "ready");
    assert.equal(director?.directorRun?.roadmapPath, planPath);
    assert.equal(director?.directorRun?.roadmapHash, planHash(ROADMAP_TEXT));
    assert.equal(director?.directorIntent, false, "authoring intent is consumed");

    // One receipt, one kickoff follow-up, no duplicate.
    const routes = handoffRoutes(b.pi);
    assert.equal(routes.length, 1);
    assert.equal((routes[0]!.data as any).route, "director-start");
    const sends = followUps(b.pi);
    assert.equal(sends.length, 1, "exactly one Director kickoff");
    assert.match(String(sends[0]!.content), /director_start/);

    // director_start binds milestones to the SAME run created at approval.
    const start = (b.pi.tools as any).director_start;
    const result = await start.execute(
      "t-start",
      { milestones: [{ text: "milestone one" }] },
      undefined,
      undefined,
      b.ctx,
    );
    const runAfter = (persistedDirector(b.pi) as any).directorRun;
    assert.equal(runAfter.phase, "running");
    assert.deepEqual(
      runAfter.rows.map((row: any) => row.text),
      ["milestone one"],
    );
    assert.equal(runAfter.runId, director?.directorRun?.runId, "same run id");
    assert.match(JSON.stringify(result), /started with 1 milestone/);
    assert.equal((result as any).details?.runId, runAfter.runId);
    assert.equal((result as any).details?.rows, 1);
  } finally {
    await b.cleanup();
  }
});

test("handoff: a misnamed Director draft is retired, never routed", async () => {
  const b = await boot({ hasUI: true, customAnswer: approveAnswer() });
  try {
    const planPath = path.join(
      b.cwd,
      ".pi",
      "plans",
      `${getUtcDateTimePrefix()}-plain-roadmap.md`,
    );
    await approveRoadmap(b, planPath);

    assert.equal((b.fake as any).customs.length, 1, "still no execution chooser");
    assert.deepEqual(followUps(b.pi), [], "nothing was started");
    assert.equal(handoffRoutes(b.pi).length, 0, "no route receipt");
    const decision = persistedDecision(b.pi);
    assert.equal(decision?.state, "superseded", "the decision is retired");
    assert.equal((persistedDirector(b.pi) as any).directorRun ?? null, null);
    assert.equal(persistedMode(b.pi), "director", "stays in Director authoring");
    assert.ok(
      b.notifies.some((n) => /Not a Director roadmap/.test(n.message)),
      "the user is told how to re-present it",
    );
  } finally {
    await b.cleanup();
  }
});

test("handoff: a running Director refuses Tab, Ctrl+Alt+P and /workflow-cycle", async () => {
  const b = await boot({ hasUI: true, customAnswer: approveAnswer() });
  try {
    const planPath = path.join(
      b.cwd,
      ".pi",
      "plans",
      `${getUtcDateTimePrefix()}-director-roadmap.md`,
    );
    await approveRoadmap(b, planPath);
    const start = (b.pi.tools as any).director_start;
    await start.execute(
      "t-start",
      { milestones: [{ text: "milestone one" }] },
      undefined,
      undefined,
      b.ctx,
    );
    assert.equal((persistedDirector(b.pi) as any).directorRun.phase, "running");

    await b.pi.shortcuts.tab.handler(b.ctx);
    await b.pi.shortcuts["ctrl+alt+p"].handler(b.ctx);
    await b.pi.commands["workflow-cycle"].handler("", b.ctx);

    assert.equal(persistedMode(b.pi), "director", "the live run owns the session");
    assert.ok(
      b.notifies.some((n) => /Director run owns this session/.test(n.message)),
      "the refusal explains the owner",
    );
  } finally {
    await b.cleanup();
  }
});

// ── Restore: phase without unearned authority (plan step 4) ──────────

/** A structurally valid persisted DirectorRun for the restore codec. */
function directorRunRecord(phase: string) {
  return {
    version: 1,
    runId: "director-restored",
    roadmapPath: "C:/work/.pi/plans/2026-12-08-1400-director-roadmap.md",
    roadmapHash: "a".repeat(64),
    gate: "roadmap",
    phase,
    rows: [
      {
        ref: "1",
        text: "milestone one",
        status: "pending",
        plannerAttempts: 0,
        orchestratorAttempts: 0,
        feedbackRounds: 0,
        questions: 0,
      },
    ],
    createdAt: 1,
    updatedAt: 1,
  };
}

function workflowEntry(data: Record<string, unknown>) {
  return { type: "custom", customType: "workflow", data };
}

/** Boot a session against a pre-seeded branch (reload/rebind). */
async function bootRestored(branch: unknown[]) {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: x") });
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: false, branch });
  await pi.emit("session_start", { reason: "reload" }, made.ctx);
  return {
    pi,
    ctx: made.ctx,
    fake: made,
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* best effort */
      }
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    },
  };
}

/** Last value the extension published under a status key. */
function lastStatus(made: any, key: string): string {
  const calls = (made?.statusCalls ?? []).filter((c: any) => c.key === key);
  if (calls.length === 0) return "";
  const value = calls[calls.length - 1].value;
  return typeof value === "string" ? value : "";
}

function executionToolsActive(pi: ReturnType<typeof makeFakePi>) {
  const active = pi.getActiveTools();
  return (
    active.some((name) => name.startsWith("director_")) &&
    !active.includes("plan_revision_done")
  );
}

function authoringToolsActive(pi: ReturnType<typeof makeFakePi>) {
  const active = pi.getActiveTools();
  const directorTools = active.filter((name) => name.startsWith("director_"));
  return (
    active.includes("plan_revision_done") &&
    // Director authoring carries exactly one Director surface: the
    // non-executing roster proposal. Every run-acting instrument stays off.
    directorTools.length === 1 &&
    directorTools[0] === "director_propose_roster"
  );
}

test("restore: a saved Director draft comes back as authoring, not execution", async () => {
  const b = await bootRestored([
    workflowEntry({
      mode: "director",
      directorIntent: true,
      directorRun: null,
    }),
  ]);
  try {
    assert.match(lastStatus(b.fake, "workflow"), /director/);
    assert.equal(lastStatus(b.fake, "workflow-director"), "", "no bound run");
    assert.equal(authoringToolsActive(b.pi), true, "Plan authority, no instruments");
    assert.deepEqual(b.pi.sent, [], "a restore never sends a prompt");
  } finally {
    await b.cleanup();
  }
});

test("restore: an ambiguous legacy Plan+intent pair stays Plan and offers /director", async () => {
  const b = await bootRestored([
    workflowEntry({ mode: "plan", directorIntent: true, directorRun: null }),
  ]);
  try {
    // Modern explicit Plan wins over the stale intent: the incident reload
    // restored visible Director from this exact Plan+flag pair; it must not
    // auto-promote. The roadmap file on disk is preserved, not launched.
    // (Passive restore appends no workflow entry, so the live status strip is
    // the observation; normalized state persists at the next regular write.)
    assert.match(lastStatus(b.fake, "workflow"), /plan/);
    assert.doesNotMatch(lastStatus(b.fake, "workflow"), /director/);
    assert.equal(lastStatus(b.fake, "workflow-director"), "", "no bound run");
    // No Director instrument or roster proposal leaks into ordinary Plan.
    assert.equal(
      b.pi.getActiveTools().some((name) => name.startsWith("director_")),
      false,
    );
    assert.deepEqual(b.pi.sent, [], "no kickoff on a passive restore");
    // The preserved draft is resumed by an explicit /director, never silently.
    assert.ok(
      (b.fake.notifies ?? []).some((n: { message?: string }) =>
        /\/director/.test(n.message ?? ""),
      ),
      "the user is told how to resume the Director draft",
    );
  } finally {
    await b.cleanup();
  }
});

test("restore: a newer cleared record resets an earlier draft", async () => {
  const b = await bootRestored([
    workflowEntry({ mode: "director", directorIntent: true, directorRun: null }),
    workflowEntry({ mode: "plan", directorIntent: false, directorRun: null }),
  ]);
  try {
    assert.match(lastStatus(b.fake, "workflow"), /plan/, "the clear wins");
    assert.equal(lastStatus(b.fake, "workflow-director"), "");
    assert.equal(
      b.pi.getActiveTools().some((name) => name.startsWith("director_")),
      false,
    );
  } finally {
    await b.cleanup();
  }
});

test("restore: a completed or interrupted run keeps execution tools", async () => {
  for (const phase of ["complete", "interrupted"] as const) {
    const b = await bootRestored([
      workflowEntry({
        mode: "director",
        directorIntent: false,
        directorRun: directorRunRecord(phase),
      }),
    ]);
    try {
      assert.match(lastStatus(b.fake, "workflow"), /director/, phase);
      assert.match(
        lastStatus(b.fake, "workflow-director"),
        new RegExp(phase),
        `${phase} is bound`,
      );
      assert.equal(executionToolsActive(b.pi), true, `${phase} is execution`);
      assert.deepEqual(b.pi.sent, [], `${phase} never auto-starts`);
    } finally {
      await b.cleanup();
    }
  }
});

test("restore: a running record is interrupted and never auto-starts", async () => {
  const b = await bootRestored([
    workflowEntry({
      mode: "director",
      directorIntent: false,
      directorRun: directorRunRecord("running"),
    }),
  ]);
  try {
    assert.match(
      lastStatus(b.fake, "workflow-director"),
      /interrupted/,
      "a live run is interrupted on restore",
    );
    assert.equal(executionToolsActive(b.pi), true);
    assert.deepEqual(b.pi.sent, [], "no kickoff, no child");
  } finally {
    await b.cleanup();
  }
});

test("restore: an unreadable run grants no execution authority", async () => {
  const b = await bootRestored([
    workflowEntry({
      mode: "director",
      directorIntent: false,
      directorRun: { version: 99, runId: "x" },
    }),
  ]);
  try {
    assert.equal(lastStatus(b.fake, "workflow-director"), "", "no bound run");
    assert.equal(authoringToolsActive(b.pi), true, "falls back to authoring tools");
    // No run-acting Director instrument; the roster proposal is the sole
    // Director surface in authoring and is not an execution tool.
    assert.equal(
      b.pi.getActiveTools().some(
        (name) => name.startsWith("director_") && name !== "director_propose_roster",
      ),
      false,
    );
  } finally {
    await b.cleanup();
  }
});

test("restore: an approved-and-selected Director handoff resumes passively", async () => {
  const b = await bootRestored([
    workflowEntry({
      mode: "director",
      directorIntent: false,
      directorRun: null,
      pendingHandoffDecision: {
        version: 3,
        decisionId: "handoff-1234abcd",
        planPath: "C:/work/.pi/plans/2026-12-08-1400-director-roadmap.md",
        planHash: "a".repeat(64),
        sessionRef: "session-a",
        reviewCycleId: 4,
        source: "auto",
        presenter: "native",
        reviewOwned: false,
        origin: "director",
        destination: "director",
        state: "approved",
        createdAt: 1,
        updatedAt: 2,
        receipts: [],
      },
    }),
  ]);
  try {
    assert.match(
      lastStatus(b.fake, "workflow"),
      /execution choice pending/,
      "the approved roadmap waits for an explicit resume",
    );
    assert.equal(authoringToolsActive(b.pi), true, "no run exists yet");
    assert.deepEqual(b.pi.sent, [], "a restore never kicks off");
    assert.equal(
      handoffRoutes(b.pi).length,
      0,
      "no route receipt is fabricated",
    );
  } finally {
    await b.cleanup();
  }
});

// ── Director first in both model editors (plan step 6) ───────────────

const PICKER_THEME = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  strikethrough: (text: string) => text,
  dim: (text: string) => text,
  selectList: {},
};

/** Capture what a `ctx.ui.custom` view renders, then cancel it. */
async function renderCustom(
  ctx: any,
  invoke: () => Promise<unknown>,
): Promise<string[]> {
  const lines: string[] = [];
  const original = ctx.ui.custom;
  ctx.ui.custom = async (factory: any) => {
    const view = factory(
      { terminal: { rows: 48, columns: 140 }, requestRender() {} },
      PICKER_THEME,
      { matches: () => false, getKeys: () => [] },
      () => {},
    );
    lines.push(...view.render(140));
    return null;
  };
  try {
    await invoke();
  } finally {
    ctx.ui.custom = original;
  }
  return lines;
}

/** Capture the custom overlay view so a test can drive it with handleInput. */
async function captureCustomView(
  ctx: any,
  width: number,
  invoke: () => Promise<unknown>,
): Promise<any> {
  let captured: any;
  const original = ctx.ui.custom;
  ctx.ui.custom = async (factory: any) => {
    captured = factory(
      { terminal: { rows: 48, columns: width }, requestRender() {} },
      PICKER_THEME,
      { matches: () => false, getKeys: () => [] },
      () => {},
    );
    // Return a cancelled result so the command finishes and restores ctx.ui.
    return null;
  };
  try {
    await invoke();
  } finally {
    ctx.ui.custom = original;
  }
  return captured;
}

function assertLinesWithinWidth(lines: string[], width: number, label: string) {
  for (const line of lines) {
    assert.ok(
      visibleWidth(line) <= width,
      `${label}: line exceeds width ${width} (${visibleWidth(line)}): ${JSON.stringify(line)}`,
    );
  }
}

test("profile editor narrow width: Tab pages the tab strip and reveals both save tabs", async () => {
  const width = 64;
  const b = await boot({ hasUI: true });
  try {
    (b.ctx as any).scopedModels = [{ model: { provider: "p", id: "m" } }];
    const view = await captureCustomView(b.ctx, width, () =>
      b.pi.commands.profile.handler("create demo", b.ctx),
    );
    assert.ok(view, "profile editor view must be captured");
    const rendered: string[] = [];
    let sawSaveActivate = false;
    let sawSaveOnly = false;
    let sawRightMarker = false;
    for (let step = 0; step < 14; step++) {
      const lines = view.render(width);
      assertLinesWithinWidth(lines, width, `profile editor step ${step}`);
      const tabLine = lines.find((line: string) => line.includes("→"));
      assert.ok(tabLine, `profile editor step ${step}: active tab row must render`);
      if (tabLine.includes("Save & activate")) sawSaveActivate = true;
      if (tabLine.includes("Save only")) {
        sawSaveOnly = true;
        assert.ok(
          tabLine.includes("‹"),
          `Save only must be on a paged tab row with a left marker: ${JSON.stringify(tabLine)}`,
        );
      }
      if (tabLine.includes("›")) sawRightMarker = true;
      rendered.push(tabLine);
      view.handleInput("\t");
    }
    assert.ok(sawSaveActivate, `Save & activate tab must be reachable: ${JSON.stringify(rendered)}`);
    assert.ok(sawSaveOnly, `Save only tab must be reachable: ${JSON.stringify(rendered)}`);
    assert.ok(sawRightMarker, `a right paging marker must appear at narrow width: ${JSON.stringify(rendered)}`);
  } finally {
    await b.cleanup();
  }
});

test("role picker narrow width: Tab pages the tab strip and reveals Submit", async () => {
  const width = 56;
  const b = await boot({ hasUI: true });
  try {
    (b.ctx as any).scopedModels = [{ model: { provider: "p", id: "m" } }];
    const view = await captureCustomView(b.ctx, width, () =>
      b.pi.commands.role.handler("config", b.ctx),
    );
    assert.ok(view, "role picker view must be captured");
    let sawSubmit = false;
    for (let step = 0; step < 14; step++) {
      const lines = view.render(width);
      assertLinesWithinWidth(lines, width, `role picker step ${step}`);
      const tabLine = lines.find((line: string) => line.includes("→"));
      assert.ok(tabLine, `role picker step ${step}: active tab row must render`);
      if (tabLine.includes("Submit")) {
        sawSubmit = true;
        assert.ok(
          tabLine.includes("‹"),
          `Submit must be on a paged tab row with a left marker: ${JSON.stringify(tabLine)}`,
        );
      }
      view.handleInput("\t");
    }
    assert.ok(sawSubmit, "Submit tab must be reachable at narrow width");
  } finally {
    await b.cleanup();
  }
});

test("role picker: Director tab precedes Planner, and the rest keep order", async () => {
  const b = await boot({ hasUI: true });
  try {
    (b.ctx as any).scopedModels = [{ model: { provider: "p", id: "m" } }];
    const lines = await renderCustom(b.ctx, () =>
      b.pi.commands.role.handler("", b.ctx),
    );
    const tabs = lines.find(
      (line) => line.includes("director") && line.includes("planner"),
    );
    assert.ok(tabs, "the tab row renders both roles");
    assert.ok(
      tabs!.indexOf("director") < tabs!.indexOf("planner"),
      "Director is the first tab",
    );
    assert.ok(!tabs!.includes("Submit") || tabs!.indexOf("Submit") > tabs!.indexOf("director"));
  } finally {
    await b.cleanup();
  }
});

test("profile editor: Director tab precedes Planner and Default stays last", async () => {
  const b = await boot({ hasUI: true });
  try {
    (b.ctx as any).scopedModels = [{ model: { provider: "p", id: "m" } }];
    const lines = await renderCustom(b.ctx, () =>
      b.pi.commands.profile.handler("create demo", b.ctx),
    );
    const tabs = lines.find(
      (line) => line.includes("director") && line.includes("planner"),
    );
    assert.ok(tabs, "the tab row renders both roles");
    assert.ok(
      tabs!.indexOf("director") < tabs!.indexOf("planner"),
      "Director is the first tab",
    );
    const defaultIdx = tabs!.indexOf("default");
    if (defaultIdx >= 0) {
      assert.ok(
        defaultIdx > tabs!.indexOf("planner"),
        "Default stays after the roles",
      );
    }
  } finally {
    await b.cleanup();
  }
});

test("handoff: one product brief approval binds the Supervisor run", async () => {
  const b = await boot({ hasUI: true, customAnswer: approveAnswer() });
  try {
    fs.mkdirSync(path.join(b.cwd, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(b.cwd, ".pi", "settings.json"),
      JSON.stringify({
        workflow: {
          director: {
            engine: "supervisor",
            gate: "roadmap",
            product: { enabled: true },
          },
        },
      }),
      "utf8",
    );
    const planPath = path.join(
      b.cwd,
      ".pi",
      "plans",
      `${getUtcDateTimePrefix()}-director-roadmap.md`,
    );
    await approveRoadmap(b, planPath, {
      mission: "Ship the command line product",
      targetRoles: ["operator"],
      topJobs: ["install and restart"],
      constraints: ["Keep the change local"],
      exclusions: ["Cloud deployment"],
      installationTarget: "workspace",
      deliveryTarget: "workspace",
      authorizedResources: ["workspace"],
      priorities: ["observable installation and restart"],
      assumptions: ["The workspace is the supported target"],
      outcomes: [
        {
          id: "install",
          statement: "Install the CLI",
          criticality: "required",
          verification: "automated",
        },
        {
          id: "restart",
          statement: "Restart the CLI successfully",
          criticality: "required",
          verification: "observed",
          dependsOn: ["install"],
        },
      ],
    });

    assert.equal((b.fake as any).customs.length, 1, "one combined approval");
    const director = persistedDirector(b.pi) as any;
    const run = director?.directorRun?.record?.run ?? director?.directorRun;
    assert.equal(run?.phase, "running", JSON.stringify({ notifies: b.notifies, director }));
    assert.equal(run?.project?.productBrief?.brief?.mission, "Ship the command line product");
    assert.deepEqual(run?.project?.goal?.successCriteria, [
      "Install the CLI",
      "Restart the CLI successfully",
    ]);
    assert.equal(run?.rows?.length, 1);
    assert.equal(handoffRoutes(b.pi).length, 1);
    assert.equal(run?.project?.approval?.limits?.engine, "supervisor");
    assert.equal(run?.project?.approval?.limits?.gate, "roadmap");
  } finally {
    await b.cleanup();
  }
});

test("handoff: engine=supervisor refuses to start without the approved pair", async () => {
  const b = await boot({ hasUI: true, customAnswer: approveAnswer() });
  try {
    fs.mkdirSync(path.join(b.cwd, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(b.cwd, ".pi", "settings.json"),
      JSON.stringify({ workflow: { director: { engine: "supervisor" } } }),
      "utf8",
    );
    const planPath = path.join(
      b.cwd,
      ".pi",
      "plans",
      `${getUtcDateTimePrefix()}-director-roadmap.md`,
    );
    await approveRoadmap(b, planPath);
    assert.equal(persistedMode(b.pi), "director");
    const entry = [...b.pi.entries]
      .reverse()
      .find((item) => item.type === "workflow");
    const envelope = (entry?.data as { directorRun?: any })?.directorRun;
    // A missing pair starts nothing: no Supervisor run is created. The v3
    // envelope itself is covered by the Supervisor admission tests.
    assert.equal(envelope, null, "no Supervisor run without the roster");
    // The legacy mechanical start prompt is not sent over the Supervisor lane.
    assert.equal(
      followUps(b.pi).some((send) =>
        String(send.content).includes("Call director_start"),
      ),
      false,
    );
  } finally {
    await b.cleanup();
  }
});
