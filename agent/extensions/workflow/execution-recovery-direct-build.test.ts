/**
 * Direct Build pause/resume with the structured decision runtime (fake host).
 * Proves: structured pause surfaces one durable pending decision, malformed
 * requests fall back readably, generic consent never authorizes, and no
 * provider request runs before explicit host-observed authorization.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  fakeSdk,
  makeFakeCtx,
  makeFakePi,
  runBoundary,
  submitThenFinish,
  tmpProject,
} from "./test-support.ts";

const row22 = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "fixtures/row22-approval.fake.json"), "utf8"),
).configuration;

async function boot() {
  const { cwd, agentDir, root } = tmpProject();
  const sessionDir = path.join(root, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk, capture } = fakeSdk({ pass1: submitThenFinish("# Plan: synthetic") });
  const workflowExtension = (await import("./index.ts")).default;
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: false, branch: [], idle: true });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  const ctx = made.ctx as any;
  ctx.getContextUsage = () => ({ tokens: 1_000, percent: 1 });
  ctx.model = { provider: "fixture", id: "fixture", contextWindow: 200_000 };
  return {
    pi,
    ctx,
    capture,
    notifies: made.notifies,
    entriesOf(type: string) {
      return pi.entries.filter((entry) => entry.type === type);
    },
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, ctx);
      } catch {
        /* best effort */
      }
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousSessions === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessions;
    },
  };
}

test("Direct Build: structured pause surfaces exact missing fields and one durable pending decision", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.pi.tools.workflow_todo!.execute(
      "seed",
      { action: "update", todos: [{ text: "row one" }, { text: "row two" }] },
      undefined,
      undefined,
      booted.ctx,
    );
    const result: any = await booted.pi.tools.workflow_todo!.execute(
      "pause",
      {
        action: "pause",
        text: "live acceptance requires decisions",
        step: 2,
        request: row22,
      },
      undefined,
      undefined,
      booted.ctx,
    );
    const text = result.content.map((item: any) => item.text ?? "").join("\n");
    assert.match(text, /Decision R22 is waiting for your decision/);
    assert.match(text, /rollback, operator/);
    assert.match(text, /Still needed: Known-good rollback reference; Operator handle/);
    assert.match(text, /Approval effect/);
    assert.equal(result.details?.requestId, "R22");
    assert.equal(result.details?.decisionPending, true);
    assert.equal(
      result.details?.todos?.filter((item: any) => item.completed).length,
      0,
      "pause never mutates rows",
    );
    assert.equal(booted.entriesOf("workflow-pending-decision").length, 1);
    assert.ok(
      booted.notifies.some(({ message }) => /Headless decision R22/.test(message)),
      "the parent-owned presenter is exercised from the tool path",
    );
    assert.equal(booted.capture.prompts.length, 0, "no automatic provider request runs");

    const boundary = await runBoundary(booted.pi, booted.ctx, { outcome: "completed", contextMessages: [{ role: "assistant", stopReason: "stop" }] });
    assert.equal(boundary.continue, false, "a pending decision pauses the loop");
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: malformed structured request falls back readably without authority", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.pi.tools.workflow_todo!.execute(
      "seed",
      { action: "update", todos: [{ text: "row one" }] },
      undefined,
      undefined,
      booted.ctx,
    );
    const result: any = await booted.pi.tools.workflow_todo!.execute(
      "pause",
      { action: "pause", text: "needs operator", request: { id: "", scopeDigest: "" } },
      undefined,
      undefined,
      booted.ctx,
    );
    const text = result.content.map((item: any) => item.text ?? "").join("\n");
    assert.match(text, /Request correction/);
    assert.match(text, /scopeDigest|request id/i);
    assert.equal(result.details?.decisionPending, undefined);
    assert.equal(booted.entriesOf("workflow-pending-decision").length, 0);
    assert.equal(booted.capture.prompts.length, 0);
  } finally {
    await booted.cleanup();
  }
});

test("Direct Build: exact host reply routes before generic resume; pending survives restore", async () => {
  const booted = await boot();
  try {
    await booted.pi.commands.build!.handler("", booted.ctx);
    await booted.pi.tools.workflow_todo!.execute(
      "seed",
      { action: "update", todos: [{ text: "row one" }, { text: "row two" }] },
      undefined,
      undefined,
      booted.ctx,
    );
    // An advisory cost cap keeps this a routing test; a model-supplied
    // hardCostControl is ignored, which decision-runtime.test.ts covers.
    const enforceable = {
      ...row22,
      material: { ...row22.material, costCapUsd: 1 },
    };
    await booted.pi.tools.workflow_todo!.execute(
      "pause",
      { action: "pause", text: "live acceptance requires decisions", step: 2, request: enforceable },
      undefined,
      undefined,
      booted.ctx,
    );
    // Generic consent never resolves a pending decision.
    const genericResults = (await booted.pi.emit(
      "input",
      { text: "go ahead", source: "interactive" },
      booted.ctx,
    )) as any[];
    assert.notEqual(genericResults[0]?.action, "handled", "generic consent is not a decision reply");
    assert.equal(booted.capture.prompts.length, 0);
    // Partial explicit edit preserves fields and leaves one pending decision.
    const partialResults = (await booted.pi.emit(
      "input",
      { text: "Edit settings for request R22 rollback=rb-known-good-42", source: "interactive" },
      booted.ctx,
    )) as any[];
    assert.equal(partialResults[0]?.action, "handled");
    assert.ok(booted.notifies.some(({ message }) => /Decision R22: partial/.test(message)));
    assert.equal(booted.capture.prompts.length, 0);
    // Explicit approval with the remaining field is authorized once, still no
    // automatic provider request.
    const approvedResults = (await booted.pi.emit(
      "input",
      { text: "Approve request R22 operator=operator-7", source: "interactive" },
      booted.ctx,
    )) as any[];
    assert.equal(approvedResults[0]?.action, "handled");
    assert.ok(booted.notifies.some(({ message }) => /Decision R22: approved/.test(message)));
    assert.equal(booted.capture.prompts.length, 0, "approval is separate from execution");
  } finally {
    await booted.cleanup();
  }
});
