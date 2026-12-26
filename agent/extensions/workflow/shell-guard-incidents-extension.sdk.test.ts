/**
 * Shell guard incident regressions — real registered hooks + real SDK abort.
 *
 * Step 1 of the 2026-12-26 recovery plan. Drives the workflow extension's
 * ACTUAL `tool_call` / `tool_result` / `tool_execution_end` handlers and the
 * registered `/shell-guard` command through the fake Pi host, using the
 * sanitized incident lifecycle shape (result + end, no structured exit).
 * Separately drives the real SDK bash tool definition with an actual abort
 * signal on a short-lived fixture process and captures what the guard can
 * observe from that backend (baseline for steps 2/6).
 *
 * [BASELINE] tests document current defective behavior first; the
 * [DESIRED] comments name the step that flips them.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";

import workflowExtension from "./index.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakePi,
  submitThenFinish,
  tmpProject,
  REWRITTEN_PLAN,
} from "./test-support.ts";

// Keep fixtures local: importing a *.test.ts module would re-register its
// tests under this file's run.
const POLL_COMMAND =
  "sleep 110 && grep -E \"DONE|exit=\" build/test-output.log | tail -n 40";

async function boot() {
  const { root, cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, ".pi", "settings.json"),
    JSON.stringify({ workflow: { commitPolicy: { mode: "never" } } }, null, 2),
  );
  const { sdk } = fakeSdk({ pass1: submitThenFinish(REWRITTEN_PLAN) });
  const pi = makeFakePi();
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    plannotatorRequestTimeoutMs: 50,
    plannotatorRecoveryTimeoutMs: 50,
    isTerminalHost: () => true,
  });
  const fake = makeFakeCtx({ cwd, hasUI: true, idle: true });
  await pi.emit("session_start", { reason: "startup" }, fake.ctx);
  const cleanup = () => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  };
  return { pi, ctx: fake.ctx, fake, cwd, cleanup };
}

async function callTool(
  pi: any,
  ctx: any,
  toolCallId: string,
  command: string,
  timeout?: number,
) {
  const input: Record<string, unknown> = { command };
  if (timeout !== undefined) input.timeout = timeout;
  const results = await pi.emit(
    "tool_call",
    { type: "tool_call", toolName: "bash", toolCallId, input },
    ctx,
  );
  const blocks = results.filter((r: unknown) => r !== undefined);
  return { input, block: blocks.at(-1) };
}

function abortedResult(toolCallId: string, command: string, timeout: number) {
  return {
    type: "tool_result",
    toolName: "bash",
    toolCallId,
    input: { command, timeout },
    isError: true,
    aborted: true,
    durationMs: 64_998,
    content: [{ type: "text", text: "Command aborted" }],
  };
}

test("incident A at the host: cancelled poll restricts the workspace through the real hooks", async () => {
  const { pi, ctx, cleanup } = await boot();
  try {
    const prepared = await callTool(pi, ctx, "poll-1", POLL_COMMAND, 125);
    assert.equal(prepared.block, undefined, "poll is admitted with its deadline");

    await pi.emit("tool_result", abortedResult("poll-1", POLL_COMMAND, 125), ctx);
    // record 837: the same call also settles through tool_execution_end.
    await pi.emit(
      "tool_execution_end",
      { type: "tool_execution_end", toolName: "bash", toolCallId: "poll-1" },
      ctx,
    );

    // The next build probe is refused before launch — the incident's 13 refusals.
    const blocked = await callTool(pi, ctx, "build-1", "npm run build");
    assert.equal(blocked.block?.block, true);
    assert.match(String(blocked.block?.reason), /unconfirmed-cleanup/);

    // `/shell-guard reset` cannot clear it (correct for hazards)…
    await pi.commands["shell-guard"].handler("reset", ctx);
    const still = await callTool(pi, ctx, "build-2", "npm run build");
    assert.equal(still.block?.block, true);

    // [STEP 5] `/shell-guard status` lists the hazard id, trigger, age,
    // scope, affected call and the recovery path, and the `reconcile` verb
    // exists. The old build showed only provenance:scope with nothing to
    // act on.
    const statusText: string[] = [];
    const statusCtx = {
      ...ctx,
      ui: {
        ...ctx.ui,
        notify: (message: string) => statusText.push(message),
      },
    };
    await pi.commands["shell-guard"].handler("status", statusCtx);
    const report = statusText.join("\n");
    assert.match(report, /unconfirmed-cleanup/);
    assert.match(report, /outstanding hazards/);
    assert.match(report, /r1 ·/);
    assert.match(report, /call poll-1/);
    assert.match(report, /\/shell-guard reconcile r1/);

    // Safe reads remain available even in the old build (invariant to keep).
    const ok = await callTool(pi, ctx, "tail-1", "tail -n 20 build/test-output.log");
    assert.equal(ok.block, undefined);
  } finally {
    cleanup();
  }
});

test("incident A refusal guidance is host-visible for later probes", async () => {
  const { pi, ctx, cleanup } = await boot();
  try {
    await callTool(pi, ctx, "poll-2", POLL_COMMAND, 125);
    await pi.emit("tool_result", abortedResult("poll-2", POLL_COMMAND, 125), ctx);
    // The refusal evidence remains host-visible through guidance:
    const blocked = await callTool(pi, ctx, "version-1", "npm --version");
    assert.equal(blocked.block?.block, true);
    assert.match(String(blocked.block?.reason), /restricted until cleanup/);
  } finally {
    cleanup();
  }
});

test("incident A recovery: /shell-guard reconcile retires the exact hazard on operator confirmation", async () => {
  const { pi, ctx, cwd, cleanup } = await boot();
  try {
    await callTool(pi, ctx, "poll-r", POLL_COMMAND, 125);
    await pi.emit("tool_result", abortedResult("poll-r", POLL_COMMAND, 125), ctx);
    await pi.emit(
      "tool_execution_end",
      { type: "tool_execution_end", toolName: "bash", toolCallId: "poll-r" },
      ctx,
    );
    assert.equal((await callTool(pi, ctx, "b1", "npm run build")).block?.block, true);

    // Interactive rejection keeps everything enforced, applies no transition.
    const rejecting = makeFakeCtx({ cwd, hasUI: true, idle: true, confirmAnswer: false });
    await pi.commands["shell-guard"].handler("reconcile r1", rejecting.ctx);
    assert.equal((await callTool(pi, ctx, "b2", "npm run build")).block?.block, true);

    // Unknown ids and wrong arity refuse without touching state.
    await pi.commands["shell-guard"].handler("reconcile nope", ctx);
    await pi.commands["shell-guard"].handler("reconcile", ctx);
    assert.equal((await callTool(pi, ctx, "b2c", "npm run build")).block?.block, true);

    // Operator confirmation retires exactly r1; build is re-admitted.
    await pi.commands["shell-guard"].handler("reconcile r1", ctx);
    const admitted = await callTool(pi, ctx, "b3", "npm run build");
    assert.equal(admitted.block, undefined, "build re-admitted after operator reconciliation");
  } finally {
    cleanup();
  }
});

test("incident A recovery: reconcile is refused for a live (non-idle) parent", async () => {
  const { pi, ctx, cwd, cleanup } = await boot();
  try {
    await callTool(pi, ctx, "poll-i", POLL_COMMAND, 125);
    await pi.emit("tool_result", abortedResult("poll-i", POLL_COMMAND, 125), ctx);
    await pi.emit(
      "tool_execution_end",
      { type: "tool_execution_end", toolName: "bash", toolCallId: "poll-i" },
      ctx,
    );
    const busy = makeFakeCtx({ cwd, hasUI: true, idle: false });
    await pi.commands["shell-guard"].handler("reconcile r1", busy.ctx);
    assert.equal((await callTool(pi, ctx, "b1", "npm run build")).block?.block, true);
  } finally {
    cleanup();
  }
});

// ── Real SDK abort capture (records what the guard can actually observe) ─

const node = JSON.stringify(process.execPath);
const bashTool = createBashToolDefinition(process.cwd());
const sdkCtx = {
  cwd: process.cwd(),
  model: undefined,
  thinkingLevel: undefined,
  sessionManager: {
    getSessionId: () => "incident-sdk-test",
    getSessionFile: () => undefined,
  },
};

test(
  "real SDK: mid-flight abort surfaces only as text; no structured exit, no cleanup proof",
  { timeout: 30_000 },
  async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 400);
    let error: Error | undefined;
    try {
      await bashTool.execute(
        "sdk-abort-1",
        { command: `${node} -e "setTimeout(() => {}, 60000)"`, timeout: 30 },
        controller.signal,
        undefined as never,
        sdkCtx as never,
      );
    } catch (e) {
      error = e as Error;
    } finally {
      clearTimeout(timer);
    }
    assert.ok(error, "the aborted call rejects");
    assert.match(error.message, /Command aborted/);
    // [BASELINE capture] the host-visible failure is a plain Error with text;
    // there is no structured exit code and nothing proves tree termination.
    // A generic abort result cannot distinguish teardown paths.
    assert.equal((error as any).exitCode, undefined);
  },
);

test(
  "real SDK: a signal already aborted before spawn produces the SAME text (indistinguishable)",
  { timeout: 30_000 },
  async () => {
    const controller = new AbortController();
    controller.abort(); // pre-spawn abort
    let error: Error | undefined;
    try {
      await bashTool.execute(
        "sdk-abort-2",
        { command: `${node} -e "setTimeout(() => {}, 60000)"`, timeout: 30 },
        controller.signal,
        undefined as never,
        sdkCtx as never,
      );
    } catch (e) {
      error = e as Error;
    }
    assert.ok(error);
    assert.match(error.message, /Command aborted/);
    // [BASELINE capture] nothing-launched and launched-then-killed yield the
    // same observation — the root reason the guard cannot today separate
    // `not-launched` from `unconfirmed-cleanup` without an execution adapter
    // (steps 2/6).
  },
);
