/**
 * One live Orchestrator mission (plan row 10).
 *
 * The context filter keeps exactly the newest `workflow-orchestrator-context`
 * entry: one accumulated mission per turn must not stay in provider input.
 * BTW notes already ride inside that entry, so narrowing cannot lose them.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import workflowExtension from "./index.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakeOrchestratorChildFactory,
  makeFakePi,
  submitThenFinish,
  tmpProject,
  supportedParentToolSurface,
} from "./test-support.ts";
import { ORCHESTRATOR_CONTEXT_ENTRY } from "./orchestrator-mission.ts";

async function boot(orchestrator: boolean) {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory();
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: context") });
  await workflowExtension(pi as never, {
    parentToolSurface: supportedParentToolSurface(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: fake.factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: false, branch: [] });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  if (orchestrator) {
    await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  }
  return {
    pi,
    ctx: made.ctx,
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

async function mission(
  seam: Awaited<ReturnType<typeof boot>>,
): Promise<{ role: string; customType: string; content: string } | undefined> {
  const results = await seam.pi.emit(
    "before_agent_start",
    { prompt: "next", messages: [] },
    seam.ctx,
  );
  const injected = results[0] as
    | { message?: { customType?: string; content?: string } }
    | undefined;
  const message = injected?.message;
  if (!message?.customType) return undefined;
  return {
    role: "custom",
    customType: message.customType,
    content: message.content ?? "",
  };
}

test("same-scope follow-ups emit the mission once and keep it in place", async () => {
  const seam = await boot(true);
  try {
    const transcript: Array<{
      role: string;
      customType?: string;
      content: string;
      details?: unknown;
    }> = [];
    const emitted: Array<{
      role: string;
      customType?: string;
      content: string;
      details?: unknown;
    }> = [];
    for (let index = 0; index < 25; index += 1) {
      const results = (await seam.pi.emit(
        "before_agent_start",
        { prompt: "next", messages: [] },
        seam.ctx,
      )) as any[];
      const message = results.find((result) => result?.message)?.message;
      if (message?.customType) {
        const entry = {
          role: "custom",
          customType: message.customType,
          content: message.content ?? "",
          details: message.details,
        };
        emitted.push(entry);
        transcript.push(entry);
      }
      transcript.push({ role: "user", content: `follow-up ${index}` });
    }
    assert.equal(
      emitted.length,
      1,
      "identical ordinary follow-ups in one scope emit one mission",
    );
    const contextResults = await seam.pi.emit(
      "context",
      { messages: transcript },
      seam.ctx,
    );
    const filtered = contextResults[0] as {
      messages: Array<{ role?: string; customType?: string; content?: string }>;
    };
    const missions = filtered.messages.filter(
      (entry) => entry.customType === ORCHESTRATOR_CONTEXT_ENTRY,
    );
    assert.equal(missions.length, 1, "the mission is kept where it was emitted");
    assert.equal(missions[0].content, emitted[0].content);
    assert.equal(
      filtered.messages.filter((m) => m.role === "user").length,
      25,
      "ordinary follow-up user messages are preserved",
    );
  } finally {
    await seam.cleanup();
  }
});

test("BTW notes are delivered in push order and never duplicated into the mission", async () => {
  const seam = await boot(true);
  try {
    await (seam.pi.commands.btw.handler("first note", seam.ctx) as Promise<void>);
    await (seam.pi.commands.btw.handler("second note", seam.ctx) as Promise<void>);
    const delivered = seam.pi.sent.map((entry) => JSON.stringify(entry.content));
    assert.equal(delivered.length, 2, "each note is delivered exactly once");
    assert.ok(delivered[0].includes("first note"));
    assert.ok(delivered[1].includes("second note"));

    const entry = await mission(seam);
    assert.ok(entry);
    assert.equal(
      entry.content.includes("first note"),
      false,
      "a live-delivered note is not re-injected into the mission",
    );

    const contextResults = await seam.pi.emit(
      "context",
      {
        messages: [
          { ...entry, content: `${entry.content}\nstale` },
          { role: "user", content: "a user message" },
          {
            role: "custom",
            customType: "workflow-orchestrator-report",
            content: "a report tuple",
          },
          entry,
        ],
      },
      seam.ctx,
    );
    const filtered = contextResults[0] as {
      messages: Array<{ customType?: string; content?: string }>;
    };
    const missions = filtered.messages.filter(
      (candidate) => candidate.customType === ORCHESTRATOR_CONTEXT_ENTRY,
    );
    assert.equal(missions.length, 1, "only the newest mission survives");
    assert.equal(
      missions[0].content?.includes("stale"),
      false,
      "the stale mission is dropped",
    );
    assert.ok(
      filtered.messages.some((message) => message.content === "a user message"),
      "a user message is never dropped",
    );
    assert.ok(
      filtered.messages.some(
        (message) => message.customType === "workflow-orchestrator-report",
      ),
      "a report tuple is never dropped",
    );
  } finally {
    await seam.cleanup();
  }
});

test("a non-orchestrator turn drops every orchestrator mission", async () => {
  const seam = await boot(false);
  try {
    const stale = {
      role: "custom",
      customType: ORCHESTRATOR_CONTEXT_ENTRY,
      content: "stale mission",
    };
    const contextResults = await seam.pi.emit(
      "context",
      { messages: [stale, stale] },
      seam.ctx,
    );
    const filtered = contextResults[0] as {
      messages: Array<{ customType?: string }>;
    };
    assert.equal(
      filtered.messages.filter(
        (entry) => entry.customType === ORCHESTRATOR_CONTEXT_ENTRY,
      ).length,
      0,
    );
  } finally {
    await seam.cleanup();
  }
});
