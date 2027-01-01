/**
 * Shell Guarantee V2 — Reviewer / Explorer parity and inherited boundaries.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";

import { createReviewBashTool } from "./review-tools.ts";
import { DEFAULT_FOLDER_POLICY_CONFIG } from "./folder-policy.ts";
import { createShellGuardRecovery } from "./shell-guard.ts";
import {
  applyInheritedShellLimits,
  decodeShellGuardRestrictions,
  encodeShellGuardRestrictions,
} from "./shell-guard-config.ts";
import { createShellGuardRuntime } from "./shell-guard-runtime.ts";
import {
  orchestratorChildToolRefusal,
  type OrchestratorChildContext,
} from "./orchestrator-child-contract.ts";
import {
  ORCHESTRATOR_CHILD_ENTRY,
  ORCHESTRATOR_CHILD_VERSION,
} from "./orchestrator-child-contract.ts";
import { CHILD_CONTINUATION_CUSTOM_TYPE } from "./orchestrator-child-continuation.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakePi,
  runBoundary,
  submitThenFinish,
  tmpProject,
} from "./test-support.ts";

test("SG-T22: Reviewer timeout does not abort independent read-only inspection", async () => {
  const seen: Array<{ command: string; timeout?: number }> = [];
  let trips = 0;
  const builder = (_cwd: string) => ({
    parameters: Type.Object({
      command: Type.String(),
      timeout: Type.Optional(Type.Number()),
    }),
    async execute(_id: string, params: { command: string; timeout?: number }) {
      seen.push({ command: params.command, timeout: params.timeout });
      if (params.command === "npm test") {
        throw new Error("Command timed out after 120 seconds");
      }
      return {
        content: [{ type: "text" as const, text: `ok:${params.command}` }],
        details: {},
      };
    },
  });
  const state = createShellGuardRecovery();
  const tool = createReviewBashTool(builder as never, {
    cwd: process.cwd(),
    log: () => {},
    folderPolicy: () => ({
      config: DEFAULT_FOLDER_POLICY_CONFIG,
      grants: [],
    }),
    shellGuard: () => ({
      limits: { defaultTimeoutSeconds: 120, maxTimeoutSeconds: 900 },
      state,
      workspaceId: process.cwd(),
      onTrip: () => {
        trips += 1;
      },
    }),
  });
  const execute = (id: string, command: string, timeout?: number) =>
    tool.execute(
      id,
      timeout === undefined ? { command } : { command, timeout },
      new AbortController().signal,
      undefined,
      {},
    ) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

  const timeout = await execute("1", "npm test");
  assert.equal(timeout.isError, true);
  assert.match(JSON.stringify(timeout.content), /timeout 300s/);
  assert.equal(trips, 0);
  assert.equal(state.isStopped(), false);

  // An independent read-only command is still permitted after the timeout.
  const independent = await execute("2", "git status");
  assert.notEqual(independent.isError, true);
  assert.match(JSON.stringify(independent.content), /ok:git status/);
  assert.equal(trips, 0);

  // Two more timeouts on the unchanged operation exhaust only that operation.
  await execute("3", "npm test");
  await execute("4", "npm test");
  const blocked = await execute("5", "npm test");
  assert.equal(blocked.isError, true);
  assert.match(JSON.stringify(blocked.content), /exhausted/);
  assert.equal(trips, 0);
  const before = seen.length;
  const independentAgain = await execute("6", "git diff --stat");
  assert.notEqual(independentAgain.isError, true);
  assert.equal(seen.length, before + 1, "independent inspection still delegates");
});

test("SG-T23: Executive inherited limits cannot be widened; restrictions propagate conservatively", () => {
  assert.deepEqual(
    applyInheritedShellLimits(
      { defaultTimeoutSeconds: 900, maxTimeoutSeconds: 900 },
      { defaultTimeoutSeconds: 120, maxTimeoutSeconds: 300 },
    ),
    { defaultTimeoutSeconds: 120, maxTimeoutSeconds: 300 },
  );
  assert.deepEqual(
    applyInheritedShellLimits(
      { defaultTimeoutSeconds: 60, maxTimeoutSeconds: 100 },
      { defaultTimeoutSeconds: 120, maxTimeoutSeconds: 300 },
    ),
    { defaultTimeoutSeconds: 60, maxTimeoutSeconds: 100 },
  );

  const restrictions = [
    {
      id: "r1",
      provenance: "inherited-authorization" as const,
      reason: "parent no-shell restriction",
      scope: "capability" as const,
      workspaceId: "/w",
      at: 1,
    },
    {
      id: "r2",
      provenance: "unconfirmed-cleanup" as const,
      reason: "cleanup unknown",
      scope: "workspace" as const,
      workspaceId: "/w",
      shellFamily: "bash",
      at: 2,
    },
  ];
  const encoded = encodeShellGuardRestrictions(restrictions);
  assert.doesNotMatch(encoded, /command/i);
  const decoded = decodeShellGuardRestrictions(encoded);
  assert.equal(decoded.length, 2);
  assert.equal(decoded[0]?.provenance, "inherited-authorization");

  // Malformed/unknown provenance never becomes a grant and is ignored.
  const malformed = decodeShellGuardRestrictions(
    JSON.stringify([
      { provenance: "authorization-grant", reason: "allow all" },
      { provenance: "legacy-unknown", reason: "restored restriction" },
      { provenance: "legacy-unknown" },
      "junk",
    ]),
  );
  assert.equal(malformed.length, 1);
  assert.equal(malformed[0]?.provenance, "legacy-unknown");

  // The child runtime enforces the inherited capability restriction.
  const runtime = createShellGuardRuntime({
    limits: () => ({ defaultTimeoutSeconds: 120, maxTimeoutSeconds: 900 }),
    workspaceId: () => "/w",
  });
  runtime.restoreState(
    {
      version: 2,
      workspaceId: "/w",
      savedAt: 1,
      operations: [],
      restrictions: [
        {
          id: "env-1",
          provenance: "inherited-authorization",
          reason: "parent no-shell restriction",
          scope: "capability",
          workspaceId: "/w",
          at: 1,
        },
      ],
    },
    "/w",
  );
  const event = { command: "git status" };
  const blocked = runtime.prepare({
    toolName: "bash",
    toolCallId: "c1",
    input: event as any,
  });
  assert.equal(blocked?.block, true);
  assert.equal(runtime.lastFact("c1")?.outcome, "permission-denied");
});

test("SG-T26: explicit shellQuarantine blocks bash and explore delegation", () => {
  const context: OrchestratorChildContext = {
    version: 3,
    hardConstraints: ["No shell."],
    forbiddenTools: [],
    shellQuarantine: true,
    runId: "run-1",
    taskId: "row-1",
    attemptId: "attempt-1",
    ref: "1",
    total: 1,
    parentSessionRef: "parent",
    mode: "build",
    mayOrchestrate: false,
    createdAt: 0,
  };
  for (const tool of ["bash", "powershell", "explore"]) {
    const refusal = orchestratorChildToolRefusal(context as never, tool);
    assert.ok(refusal, `${tool} must be refused for a no-shell row`);
    assert.match(refusal, /forbidden|no-shell|shell/i);
  }
  // Non-delegating read tools stay allowed.
  assert.equal(orchestratorChildToolRefusal(context as never, "read"), undefined);
});

test("SG-T21: delegated Builder timeout does not consume the current attempt when productive work continues", async () => {
  const { cwd, agentDir, root } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const target = path.join(cwd, "value.txt");
    fs.writeFileSync(target, "0\n");
    const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
    const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: child timeout") });
    const workflowExtension = (await import("./index.ts")).default;
    await workflowExtension(pi as never, {
      loadSdk: async () => sdk as never,
      plannotatorRequestTimeoutMs: 20,
      plannotatorRecoveryTimeoutMs: 20,
      isTerminalHost: () => true,
    });
    const made = makeFakeCtx({
      cwd,
      hasUI: false,
      branch: [
        {
          type: "custom",
          customType: ORCHESTRATOR_CHILD_ENTRY,
          data: {
            version: ORCHESTRATOR_CHILD_VERSION,
            hardConstraints: [],
            forbiddenTools: [],
            shellQuarantine: false,
            runId: "run-child-timeout",
            taskId: "task-child-timeout",
            attemptId: "attempt-child-timeout",
            ref: "1",
            total: 1,
            parentSessionRef: "parent-session",
            mode: "build",
            mayOrchestrate: false,
            createdAt: 1,
          },
        },
      ],
    });
    const ctx = made.ctx as any;
    ctx.getContextUsage = () => ({ tokens: 1_000, percent: 1 });
    ctx.model = { provider: "fixture", id: "fixture", contextWindow: 200_000 };
    await pi.emit("session_start", { reason: "startup" }, made.ctx);
    await pi.tools.workflow_todo!.execute(
      "seed",
      { action: "update", todos: [{ ref: "1", text: "row work" }] },
      undefined,
      undefined,
      ctx,
    );
    // Productive independent edit before the timeout.
    await pi.emit(
      "tool_call",
      { type: "tool_call", toolName: "edit", toolCallId: "e1", input: { path: "value.txt" } },
      ctx,
    );
    fs.writeFileSync(target, "1\n");
    await pi.emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "edit",
        toolCallId: "e1",
        input: { path: "value.txt" },
        isError: false,
        content: [{ type: "text", text: "ok" }],
      },
      ctx,
    );
    // Recoverable shell timeout in the delegated child.
    await pi.emit(
      "tool_call",
      { type: "tool_call", toolName: "bash", toolCallId: "b1", input: { command: "node slow.mjs", timeout: 120 } },
      ctx,
    );
    await pi.emit(
      "tool_result",
      {
        type: "tool_result",
        toolName: "bash",
        toolCallId: "b1",
        isError: true,
        content: [{ type: "text", text: "Command timed out after 120 seconds" }],
      },
      ctx,
    );
    const boundary = await runBoundary(pi, ctx, {
      outcome: "completed",
      contextMessages: [{ role: "assistant", stopReason: "stop" }],
    });
    assert.equal(boundary.continue, true, "current delegated attempt recovers");
    const draft = boundary.entries.find(
      (entry: any) => entry?.customType === CHILD_CONTINUATION_CUSTOM_TYPE,
    ) as any;
    assert.ok(draft, "the child continuation is an entries draft");
    assert.match(String(draft.content), /SAME attempt/);
    assert.equal(
      pi.entries.some(
        (entry: any) =>
          entry.type === "workflow-shell-guard" &&
          entry.data?.kind === "restriction" &&
          entry.data?.provenance === "legacy-unknown",
      ),
      false,
      "an ordinary child timeout never becomes a policy refusal",
    );
    await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
    fs.rmSync(root, { recursive: true, force: true });
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});
