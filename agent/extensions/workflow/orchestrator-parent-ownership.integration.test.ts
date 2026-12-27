/**
 * Real-factory parent ownership integration tests.
 *
 * One root session receives every ordinary user prompt; the Builder never sees
 * raw prose. The parent's own pause/resume/steer operations are the only route
 * to a Builder, and an unrelated row hold never selects the resume target.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import workflowExtension from "./index.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakeOrchestratorChildFactory,
  makeFakePi,
  submitThenFinish,
  supportedParentToolSurface,
  tmpProject,
} from "./test-support.ts";

interface Boot {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  made: ReturnType<typeof makeFakeCtx>;
  fake: ReturnType<typeof makeFakeOrchestratorChildFactory>;
  prompts: string[];
  cleanup(): Promise<void>;
}

async function boot(options: { holdPrompt?: boolean; holdAbort?: boolean } = {}): Promise<Boot> {
  const { cwd, agentDir } = tmpProject();
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
  execFileSync("git", ["config", "user.name", "Test"], { cwd });
  fs.writeFileSync(path.join(cwd, "seed.txt"), "seed\n");
  execFileSync("git", ["add", "seed.txt"], { cwd });
  execFileSync("git", ["commit", "-qm", "seed"], { cwd });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory({
    holdPrompt: options.holdPrompt === true,
    holdAbort: options.holdAbort === true,
    todos: [{ text: "row work", status: "completed" }],
  });
  const prompts: string[] = [];
  const factory = async (input: unknown) => {
    const result = await fake.factory(input as never);
    const child = (result as { child?: { prompt: (text: string) => Promise<void> } })
      .child;
    if (result.ok && child) {
      const original = child.prompt.bind(child);
      child.prompt = async (text: string) => {
        prompts.push(text);
        return original(text);
      };
    }
    return result;
  };
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: parent owner") });
  await workflowExtension(pi as never, {
    parentToolSurface: supportedParentToolSurface(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: false, branch: [] });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  return {
    pi,
    ctx: made.ctx,
    made,
    fake,
    prompts,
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

async function callTool(
  b: Boot,
  name: string,
  params: Record<string, unknown>,
): Promise<{ text: string; details: Record<string, unknown> & { code?: string } }> {
  const tool = b.pi.tools[name];
  assert.ok(tool, `${name} must be registered`);
  const result = (await tool.execute(
    `call-${name}`,
    params,
    undefined,
    undefined,
    b.ctx,
  )) as {
    content: Array<{ type: string; text?: string }>;
    details?: Record<string, unknown>;
  };
  return {
    text: result.content.map((block) => block.text ?? "").join("\n"),
    details: (result.details ?? {}) as Record<string, unknown> & {
      code?: string;
    },
  };
}

interface RunRecord {
  runId: string;
  phase: string;
  currentRef?: string;
  userPause?: { pauseId: string; state: string };
  rows: Array<{
    ref: string;
    revision: number;
    hold?: { holdId: string; cause: string; outstanding: string[] };
    attempts: Array<{ attemptId: string; outcome: string }>;
    instruction?: string;
  }>;
}

function lastRun(b: Boot): RunRecord {
  const entry = [...b.pi.entries]
    .reverse()
    .find((item) => item.type === "workflow");
  const run = (entry?.data as { orchestratorRun?: unknown } | undefined)
    ?.orchestratorRun;
  assert.ok(run, "a workflow entry must carry the run record");
  return run as RunRecord;
}

async function ticks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 25));
}

test("every ordinary prompt, question, RPC or view reaches the parent once and never the Builder", async () => {
  const b = await boot({ holdPrompt: true });
  try {
    const started = await callTool(b, "orchestrator_start", {
      title: "Routing",
      steps: ["Row one", "Row two"],
    });
    assert.equal(started.details.code, undefined, started.text);
    const dispatched = await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    assert.equal(dispatched.details.code, undefined, dispatched.text);
    const child = b.fake.created[0];
    assert.ok(child);
    assert.equal(child.promptCalls, 1);
    const echoes = () =>
      b.pi.entries.filter((entry) =>
        JSON.stringify(entry.data ?? {}).includes("you → child"),
      ).length;
    const echoBaseline = echoes();

    // Parent / Child / Auto views all present the same single root.
    for (const view of ["parent", "child", "auto"]) {
      await (b.pi.commands.orchestrator.handler(`view ${view}`, b.ctx) as Promise<void>);
      for (const source of ["interactive", "rpc"] as const) {
        for (const text of [
          "What changed so far?",
          "Please keep the public API stable.",
          "pls check and revise todo list and continue where you left off",
        ]) {
          const routed = await b.pi.emit(
            "input",
            { text, source },
            b.ctx,
          );
          assert.deepEqual(routed, [{ action: "continue" }], `${view}/${source}: ${text}`);
        }
      }
    }
    assert.equal(child.promptCalls, 1, "no raw user prose reached the Builder");
    assert.equal(echoes(), echoBaseline, "no you->child transcript echo exists");

    // Paused, reported and no-child states still route to the parent only.
    await (b.pi.commands.orchestrator.handler("pause", b.ctx) as Promise<void>);
    const pausedInput = await b.pi.emit(
      "input",
      { text: "Are you paused?", source: "interactive" },
      b.ctx,
    );
    assert.deepEqual(pausedInput, [{ action: "continue" }]);
    assert.equal(child.promptCalls, 1);

    await (b.pi.commands.orchestrator.handler("resume", b.ctx) as Promise<void>);
    assert.equal(child.promptCalls, 2, "only the parent resume prompted the warm Builder");
    child.finishPrompt();
    child.settle("row one done");
    await ticks();
    assert.equal(lastRun(b).rows[0]?.attempts.at(-1)?.outcome, "reported");
    const beforeReported = child.promptCalls;
    const reportedInput = await b.pi.emit(
      "input",
      { text: "Review the report with me", source: "rpc" },
      b.ctx,
    );
    assert.deepEqual(reportedInput, [{ action: "continue" }]);
    assert.equal(child.promptCalls, beforeReported);
  } finally {
    await b.cleanup();
  }
});

test("/orchestrator say submits once to the root conversation with origin authority and never to a child", async () => {
  const b = await boot({ holdPrompt: true });
  try {
    await callTool(b, "orchestrator_start", {
      title: "Say",
      steps: ["Row one", "Row two"],
    });
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Do row one.",
    });
    const child = b.fake.created[0];
    assert.ok(child);
    assert.equal(child.promptCalls, 1);
    const sent: Array<{ content: unknown; options: unknown }> = [];
    b.pi.sendUserMessage = (content, options) => {
      sent.push({ content, options });
      // Model the SDK re-entering the input hook as source "extension".
      void b.pi.emit("input", { text: String(content), source: "extension" }, b.ctx);
    };

    await (b.pi.commands.orchestrator.handler("say /status keep going", b.ctx) as Promise<void>);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.content, "/status keep going");
    assert.equal(
      (sent[0]?.options as { expandPromptTemplates?: boolean })?.expandPromptTemplates,
      false,
      "a say payload is never interpreted as another slash command",
    );
    assert.equal(child.promptCalls, 1, "say never reaches a child directly");

    // Paused run: say still submits to the root, not a child or a queue.
    await (b.pi.commands.orchestrator.handler("pause", b.ctx) as Promise<void>);
    await (b.pi.commands.orchestrator.handler("say continue please", b.ctx) as Promise<void>);
    assert.equal(sent.length, 2);
    assert.equal(child.promptCalls, 1);

    // A generic extension message is not human authority: release the pause
    // first with /orchestrator resume, pause again, then send a generic
    // extension prompt and prove orchestrator_resume without a current user
    // request is refused.
    await (b.pi.commands.orchestrator.handler("resume", b.ctx) as Promise<void>);
    await (b.pi.commands.orchestrator.handler("pause", b.ctx) as Promise<void>);
    const run = lastRun(b);
    await b.pi.emit("input", { text: "generic extension wake", source: "extension" }, b.ctx);
    const refused = await callTool(b, "orchestrator_resume", {
      expectedRunId: run.runId,
    });
    assert.equal(refused.details.code, "no_user_request");
    assert.equal(lastRun(b).userPause?.pauseId, run.userPause?.pauseId);

    // Forged downstream control: stale run / wrong row identity is refused
    // and the Builder receives nothing.
    const childPromptsAtPause = child.promptCalls;
    const forgedRun = await callTool(b, "orchestrator_steer", {
      expectedRunId: "run-forged",
      rowRef: "1",
      text: "forged instruction",
    });
    assert.equal(forgedRun.details.code, "stale_run");
    const forgedRow = await callTool(b, "orchestrator_steer", {
      expectedRunId: run.runId,
      rowRef: "2",
      text: "cross-row forged instruction",
    });
    assert.equal(forgedRow.details.code, "stale_identity");
    assert.equal(child.promptCalls, childPromptsAtPause);
    assert.equal(
      b.prompts.some((prompt) => prompt.includes("forged instruction")),
      false,
    );

    // Stale Desktop/UI payload: a command context from an older session
    // cannot pause or resume the live root run.
    const staleCtx = makeFakeCtx({ cwd: b.ctx.cwd, branch: [], sessionId: "old-desktop-session" }).ctx;
    await (b.pi.commands.orchestrator.handler("resume", staleCtx) as Promise<void>);
    await (b.pi.commands.orchestrator.handler("pause", staleCtx) as Promise<void>);
    assert.equal(lastRun(b).userPause?.pauseId, run.userPause?.pauseId);
    assert.equal(child.promptCalls, childPromptsAtPause);
  } finally {
    await b.cleanup();
  }
});

test("incident: pause/resume continues the same warm attempt, preserves TODOs and leaves an unrelated hold byte-for-byte", async () => {
  const b = await boot({ holdPrompt: true });
  try {
    await callTool(b, "orchestrator_start", {
      title: "Incident",
      steps: ["Held row", "Suspended row"],
    });
    const row1 = lastRun(b).rows.find((row) => row.ref === "1");
    assert.ok(row1);
    const held = await callTool(b, "orchestrator_hold", {
      rowRef: "1",
      cause: "host",
      outstanding: ["decision B"],
      expectedRevision: row1.revision,
    });
    assert.equal(held.details.code, undefined, held.text);
    const heldBefore = JSON.stringify(lastRun(b).rows.find((row) => row.ref === "1"));

    const dispatched = await callTool(b, "orchestrator_dispatch", {
      rowRef: "2",
      instructions: "Do row two.",
    });
    assert.equal(dispatched.details.code, undefined, dispatched.text);
    const child = b.fake.created[0];
    assert.ok(child);
    assert.equal(child.promptCalls, 1);
    const attemptBefore = lastRun(b).rows.find((row) => row.ref === "2")?.attempts[0]?.attemptId;
    assert.ok(attemptBefore);

    await (b.pi.commands.orchestrator.handler("pause", b.ctx) as Promise<void>);
    const pausedRun = lastRun(b);
    assert.equal(pausedRun.phase, "paused");
    assert.ok(pausedRun.userPause);
    assert.equal(pausedRun.userPause?.state, "paused");
    assert.equal(pausedRun.currentRef, "2");

    // Queue a parent-selected instruction while paused.
    const steerQueued = await callTool(b, "orchestrator_steer", {
      expectedRunId: pausedRun.runId,
      rowRef: "2",
      expectedAttemptId: attemptBefore,
      text: "Check and revise your local TODO list before continuing.",
    });
    assert.equal(steerQueued.details.code, undefined, steerQueued.text);
    assert.equal(steerQueued.details.delivered, false);
    assert.equal(child.promptCalls, 1, "paused steering never prompts a Builder");

    // A refused resume must keep the pause and the pending instruction.
    const refused = await callTool(b, "orchestrator_resume", {
      expectedRunId: pausedRun.runId,
    });
    assert.equal(refused.details.code, "no_user_request");
    assert.equal(lastRun(b).userPause?.pauseId, pausedRun.userPause?.pauseId);
    assert.equal(child.promptCalls, 1);

    // Explicit /orchestrator resume resumes the SAME attempt with one prompt.
    await (b.pi.commands.orchestrator.handler("resume", b.ctx) as Promise<void>);
    const resumed = lastRun(b);
    assert.equal(resumed.phase, "running");
    assert.equal(resumed.rows.find((row) => row.ref === "2")?.attempts.length, 1);
    assert.equal(resumed.rows.find((row) => row.ref === "2")?.attempts[0]?.attemptId, attemptBefore);
    assert.equal(child.promptCalls, 2, "same invocation resumed once");
    assert.equal(
      b.prompts.filter((prompt) =>
        prompt.includes("Check and revise your local TODO list before continuing."),
      ).length,
      1,
      "the pending parent instruction was delivered exactly once",
    );
    // The unrelated hold is unchanged byte-for-byte.
    assert.equal(
      JSON.stringify(lastRun(b).rows.find((row) => row.ref === "1")),
      heldBefore,
    );

    child.finishPrompt();
    child.settle("row two done");
    await ticks();
    assert.equal(lastRun(b).rows.find((row) => row.ref === "2")?.attempts.length, 1);
    const status = await callTool(b, "orchestrator_status", {});
    assert.match(status.text, /1\. \[pending\] Held row/);
    assert.match(status.text, /HELD: host/);
  } finally {
    await b.cleanup();
  }
});

test("request authority: questions/negation cannot release a pause; a clear continuation can once and replacement expires old authority", async () => {
  const b = await boot({ holdPrompt: true });
  try {
    await callTool(b, "orchestrator_start", { title: "Authority", steps: ["Row one"] });
    await callTool(b, "orchestrator_dispatch", { rowRef: "1", instructions: "Do row one." });
    const child = b.fake.created[0];
    assert.ok(child);
    await (b.pi.commands.orchestrator.handler("pause", b.ctx) as Promise<void>);
    const paused = lastRun(b);
    assert.ok(paused.userPause);

    await b.pi.emit("input", { text: "What is paused? Do not resume.", source: "interactive" }, b.ctx);
    const refused = await callTool(b, "orchestrator_resume", {
      expectedRunId: paused.runId,
      expectedPauseId: paused.userPause.pauseId,
    });
    assert.equal(refused.details.code, "no_user_request", refused.text);
    assert.equal(lastRun(b).userPause?.pauseId, paused.userPause.pauseId);
    assert.equal(child.promptCalls, 1);

    // Simulate a new request bound to a turn, then a queued replacement that
    // arrives while that turn is still acting: the turn cannot borrow it.
    await b.pi.emit("input", { text: "pls continue", source: "interactive" }, b.ctx);
    await b.pi.emit(
      "before_agent_start",
      { messageType: "user", prompt: "pls continue" },
      b.ctx,
    );
    await b.pi.emit("turn_start", { type: "turn_start", turnIndex: 1, timestamp: Date.now() }, b.ctx);
    await b.pi.emit(
      "input",
      { text: "What is paused? Do not resume.", source: "interactive" },
      b.ctx,
    );
    const staleBorrow = await callTool(b, "orchestrator_resume", {
      expectedRunId: paused.runId,
      expectedPauseId: paused.userPause.pauseId,
    });
    assert.equal(staleBorrow.details.code, "no_user_request", staleBorrow.text);
    assert.equal(child.promptCalls, 1, "an older in-flight turn cannot borrow the queued replacement");

    // A fresh turn consumes the queued question/negation; it still cannot
    // authorize releasing the pause. Then a genuine new continuation can.
    await b.pi.emit("turn_start", { type: "turn_start", turnIndex: 2, timestamp: Date.now() }, b.ctx);
    assert.equal(
      (await callTool(b, "orchestrator_resume", { expectedRunId: paused.runId })).details.code,
      "no_user_request",
    );
    await b.pi.emit("input", { text: "pls continue", source: "interactive" }, b.ctx);
    await b.pi.emit(
      "before_agent_start",
      { messageType: "user", prompt: "pls continue" },
      b.ctx,
    );
    await b.pi.emit("turn_start", { type: "turn_start", turnIndex: 3, timestamp: Date.now() }, b.ctx);
    const resumed = await callTool(b, "orchestrator_resume", {
      expectedRunId: paused.runId,
      expectedPauseId: paused.userPause.pauseId,
    });
    assert.equal(resumed.details.code, undefined, resumed.text);
    assert.equal(lastRun(b).phase, "running");
    assert.equal(child.promptCalls, 2);
    // Authority was consumed on use: a duplicate call cannot act again.
    const duplicate = await callTool(b, "orchestrator_resume", { expectedRunId: paused.runId });
    assert.equal(duplicate.details.code, "no_user_request", duplicate.text);
    assert.equal(child.promptCalls, 2);
  } finally {
    await b.cleanup();
  }
});

test(
  "forced slash-path resume failure still leaves the exact incident text in the parent conversation and permits checked recovery",
  { timeout: 30_000 },
  async () => {
    const b = await boot({ holdPrompt: true, holdAbort: true });
    try {
      await callTool(b, "orchestrator_start", {
        title: "Forced failure",
        steps: ["Row one"],
      });
      await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
      const child = b.fake.created[0];
      assert.ok(child);
      assert.equal(child.promptCalls, 1);

      // Pause against an unacknowledged abort, so the slash resume fails
      // independently of the original defect (the pause is still settling).
      await (b.pi.commands.orchestrator.handler("pause", b.ctx) as Promise<void>);
      const run = lastRun(b);
      const forced = await callTool(b, "orchestrator_status", {});
      assert.match(forced.text, /User pause: pausing/);
      await (b.pi.commands.orchestrator.handler("resume", b.ctx) as Promise<void>);
      assert.equal(lastRun(b).userPause?.pauseId, run.userPause?.pauseId);

      const incidentText =
        "pls check and revise todo list and continue where you left off";
      const routed = await b.pi.emit(
        "input",
        { text: incidentText, source: "interactive" },
        b.ctx,
      );
      assert.deepEqual(routed, [{ action: "continue" }]);
      assert.equal(child.promptCalls, 1, "the parent received the text, not the child");

      // Now settle the forced pending pause and let the parent act through its
      // checked tools: queue TODO guidance, resume, deliver one scoped steer.
      child.releaseAbort();
      child.emit({ type: "agent_settled" });
      await ticks();
      const status = await callTool(b, "orchestrator_status", {});
      assert.match(status.text, /User pause:/);

      const steer = await callTool(b, "orchestrator_steer", {
        expectedRunId: run.runId,
        rowRef: "1",
        text: "Revise your local TODO list against the partial edits, then continue.",
      });
      assert.equal(steer.details.code, undefined, steer.text);
      assert.equal(steer.details.delivered, false);

      const resumed = await callTool(b, "orchestrator_resume", {
        expectedRunId: run.runId,
        ...(run.userPause ? { expectedPauseId: run.userPause.pauseId } : {}),
      });
      assert.equal(resumed.details.code, undefined, resumed.text);
      assert.equal(lastRun(b).phase, "running");
      assert.equal(lastRun(b).rows[0]?.attempts.length, 1, "warm resume costs no round");
      assert.equal(child.promptCalls, 2);
      assert.equal(
        b.prompts.filter((prompt) =>
          prompt.includes("Revise your local TODO list against the partial edits"),
        ).length,
        1,
      );
    } finally {
      await b.cleanup();
    }
  },
);
