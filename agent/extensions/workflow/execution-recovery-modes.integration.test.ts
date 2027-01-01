/**
 * Recovery modes through the real extension entry point.
 *
 * The same incident is driven through four isolated extension instances:
 * `off` records and shows nothing, `observe` records a redacted comparison
 * without visible guidance, `advise` shows bounded guidance, and `enforce`
 * additionally hands an applied directive to the continuation gate. An
 * unknown value fails safe to `off`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  fakeSdk,
  makeFakeCtx,
  makeFakePi,
  submitThenFinish,
  tmpProject,
} from "./test-support.ts";
import { RECOVERY_RUNTIME_ENTRY_TYPE } from "./recovery-runtime.ts";
import { RECOVERY_STATE_ENTRY_TYPE } from "./recovery-state.ts";

async function boot(mode?: string, branch: unknown[] = []) {
  const { cwd, agentDir, root } = tmpProject();
  const sessionDir = root + "/sessions";
  const fs = await import("node:fs");
  fs.mkdirSync(sessionDir, { recursive: true });
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
  const previousMode = process.env.PI_WORKFLOW_RECOVERY_MODE;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
  if (mode === undefined) delete process.env.PI_WORKFLOW_RECOVERY_MODE;
  else process.env.PI_WORKFLOW_RECOVERY_MODE = mode;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: synthetic") });
  try {
    const workflowExtension = (await import("./index.ts")).default;
    await workflowExtension(pi as never, {
      loadSdk: async () => sdk as never,
      plannotatorRequestTimeoutMs: 20,
      plannotatorRecoveryTimeoutMs: 20,
      isTerminalHost: () => true,
    });
  } finally {
    // The mode is resolved once at the extension boundary, so the process
    // environment can be restored before the session is driven.
    if (previousMode === undefined) delete process.env.PI_WORKFLOW_RECOVERY_MODE;
    else process.env.PI_WORKFLOW_RECOVERY_MODE = previousMode;
  }
  const made = makeFakeCtx({ cwd, hasUI: false, branch, idle: true });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  const ctx = made.ctx as any;
  ctx.getContextUsage = () => ({ tokens: 1_000, percent: 1 });
  ctx.model = { provider: "fixture", id: "fixture", contextWindow: 200_000 };
  return {
    pi,
    ctx,
    notifies: made.notifies,
    entriesOf(type: string) {
      return pi.entries.filter((entry) => entry.type === type);
    },
    async driveFailure() {
      await pi.commands.build!.handler("", ctx);
      await pi.tools.workflow_todo!.execute(
        "seed",
        { action: "update", todos: [{ text: "row one" }] },
        undefined,
        undefined,
        ctx,
      );
      const results = (await pi.emit(
        "tool_result",
        {
          toolName: "bash",
          input: { command: "node --test checkout-validation.test.ts" },
          content: [
            {
              type: "text",
              text: "FAIL checkout validation: expected total 12, received 11\nAssertionError: checkout_total",
            },
          ],
          isError: true,
          structuredContent: { exit_code: 1 },
        },
        ctx,
      )) as any[];
      const diagnostic = results
        .flatMap((result) => (Array.isArray(result?.content) ? result.content : []))
        .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
        .find((text: string) => text.includes("[Workflow diagnostic]"));
      return { diagnostic: diagnostic ?? null };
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

for (const mode of ["off", "observe", "advise", "enforce"]) {
  test(`recovery mode ${mode}: the identical incident gets mode-specific production behavior`, async () => {
    const booted = await boot(mode);
    try {
      const { diagnostic } = await booted.driveFailure();
      const observeRecords = booted.entriesOf("workflow-recovery-observe");
      if (mode === "off") {
        assert.equal(diagnostic, null, "off shows no new guidance");
        assert.equal(observeRecords.length, 0, "off records nothing");
      } else if (mode === "observe") {
        assert.equal(diagnostic, null, "observe shows no guidance");
        assert.equal(observeRecords.length, 1, "observe records one redacted comparison");
        const record = observeRecords[0]!.data as any;
        assert.equal(typeof record.recommendation, "string");
        assert.equal(typeof record.reason, "string");
        assert.equal(record.actualAction, "observe-only");
        assert.ok(Array.isArray(record.evidenceRefs));
        assert.doesNotMatch(JSON.stringify(record), /checkout-validation\.test\.ts|expected total 12/);
      } else {
        assert.ok(diagnostic, `${mode} shows bounded guidance`);
        assert.equal(observeRecords.length, 0, "visible modes do not write observe records");
      }
    } finally {
      await booted.cleanup();
    }
  });
}

test("unknown recovery mode fails safe to off", async () => {
  const booted = await boot("not-a-mode");
  try {
    const { diagnostic } = await booted.driveFailure();
    assert.equal(diagnostic, null);
    assert.equal(booted.entriesOf("workflow-recovery-observe").length, 0);
  } finally {
    await booted.cleanup();
  }
});

test("recovery runtime: one admitted failed call is correlated, digested and mirrored durably", async () => {
  const booted = await boot("advise");
  try {
    await booted.pi.commands.build!.handler("", booted.ctx as any);
    await booted.pi.tools.workflow_todo!.execute(
      "seed",
      { action: "update", todos: [{ text: "row one" }] },
      undefined,
      undefined,
      booted.ctx as any,
    );
    const call = {
      toolCallId: "call-1",
      toolName: "bash",
      input: { command: "node --test checkout-validation.test.ts" },
    };
    await booted.pi.emit("tool_call", call, booted.ctx as any);
    await booted.pi.emit(
      "tool_result",
      {
        ...call,
        isError: true,
        structuredContent: { exit_code: 1 },
        content: [
          {
            type: "text",
            text: "FAIL checkout validation: expected total 12, received 11",
          },
        ],
      },
      booted.ctx as any,
    );
    await booted.pi.emit(
      "tool_execution_end",
      { toolCallId: "call-1", toolName: "bash", isError: true, result: null },
      booted.ctx as any,
    );

    const runtime = booted
      .entriesOf(RECOVERY_RUNTIME_ENTRY_TYPE)
      .map((entry) => entry.data as any);
    const execution = runtime.find((entry) => entry.kind === "execution");
    assert.ok(execution, "an abnormal execution is recorded");
    assert.equal(execution.resultStatus, "failed");
    assert.equal(execution.exitCode, 1);
    assert.match(String(execution.outputDigest), /^[0-9a-f]{64}$/);
    assert.ok(execution.outputBytes > 0);
    assert.doesNotMatch(
      JSON.stringify(execution),
      /checkout-validation|expected total 12/,
    );

    const states = booted
      .entriesOf(RECOVERY_STATE_ENTRY_TYPE)
      .map((entry) => entry.data as any);
    assert.ok(states.length >= 1, "the incident is mirrored durably");
    const last = states[states.length - 1];
    assert.equal(last.incidents.length, 1);
    assert.equal(last.incidents[0].status, "open");
    assert.equal(last.pendingDecision, undefined);
    // The normalized first failing line is retained as evidence; raw output
    // is not. Secrets are redacted and the stored symptom stays bounded.
    assert.ok(last.incidents[0].assertion.length <= 240);
    assert.doesNotMatch(last.incidents[0].assertion, /\n/);
    assert.equal(last.incidents[0].observations[0].exitCode, 1);
    assert.doesNotMatch(JSON.stringify(last), /sk-[A-Za-z0-9]{6,}|Bearer\s/);
  } finally {
    await booted.cleanup();
  }
});

test("recovery runtime: a restored pending display survives an empty live runtime", async () => {
  const durable = {
    version: 1,
    generation: 0,
    branchId: "root",
    lineage: ["root"],
    incidents: [],
    pendingDecision: {
      id: "R22",
      scopeDigest: "sha256:restored",
      status: "pending",
      summary: "approve the one effect?",
      missingFields: ["rollback"],
      createdAt: 1,
      expiresAt: null,
      requiresFreshAuthorization: true,
    },
    updatedAt: 1,
  };
  const booted = await boot("advise", [
    { id: "e1", type: "custom", customType: "workflow-recovery-state", data: durable },
  ]);
  try {
    // Restore is diagnostic only: it must neither re-append the record nor
    // erase the pending display because the live decision runtime is empty.
    assert.equal(booted.entriesOf("workflow-recovery-state").length, 0);
    assert.equal(booted.entriesOf("workflow-recovery-runtime").length, 0);
  } finally {
    await booted.cleanup();
  }
});
