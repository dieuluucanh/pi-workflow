/**
 * Shell Guarantee V2 — persistence, scope, migration, reset and status (SG07).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";

import {
  fakeSdk,
  makeFakeCtx,
  makeFakePi,
  submitThenFinish,
  tmpProject,
} from "./test-support.ts";
import {
  shellCommandDigest,
  shellOperationKey,
} from "./shell-guard.ts";

async function boot(input: {
  branch: unknown[];
  agentDir: string;
  cwd: string;
  root: string;
}) {
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = input.agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: persistence") });
  const workflowExtension = (await import("./index.ts")).default;
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd: input.cwd,
    hasUI: true,
    idle: true,
    branch: input.branch,
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  return {
    pi,
    ctx: made.ctx,
    notifies: made.notifies,
    async call(toolCallId: string, command: string) {
      return pi.emit(
        "tool_call",
        {
          type: "tool_call",
          toolName: "bash",
          toolCallId,
          input: { command },
        },
        made.ctx,
      );
    },
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* best effort */
      }
      fs.rmSync(input.root, { recursive: true, force: true });
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
    },
  };
}

test("SG-T24/T30: restored v2 state is workspace-scoped and retains exhausted operations", async () => {
  const { cwd, agentDir, root } = tmpProject();
  const ws = fs.realpathSync.native(cwd);
  const cmd = "node verify.mjs";
  const opKey = `${shellOperationKey("bash", cmd)}:${ws}:session`;
  const digest = shellCommandDigest(cmd);
  const state = {
    version: 2,
    workspaceId: ws,
    savedAt: 1,
    restrictions: [],
    operations: [
      {
        key: opKey,
        tool: "bash",
        workspaceId: ws,
        failures: 3,
        timeouts: 3,
        recoverySuggestions: 2,
        exhausted: true,
        exhaustedReason: "bounded timeout recovery attempts exhausted",
        lastTimeoutSeconds: 750,
        suggestedTimeoutSeconds: undefined,
        lastInputDigest: digest,
        seenInputDigests: [digest],
        cleanup: "confirmed",
        lastAt: 1,
      },
    ],
  };
  const b = await boot({
    cwd,
    agentDir,
    root,
    branch: [
      {
        type: "custom",
        customType: "workflow",
        data: { mode: "build", shellGuardState: state },
      },
    ],
  });
  try {
    const blocked = await b.call("op1", cmd);
    assert.ok(
      blocked.some((r: any) =>
        String(r?.reason ?? "").includes("recovery for this unchanged shell operation is exhausted"),
      ),
      `restored exhausted operation is retained across restart/compaction: ${JSON.stringify(blocked)}`,
    );
    const independent = await b.call("op2", "git status");
    assert.equal(
      independent.some((r: any) => r?.block === true),
      false,
      "independent shell stays available after restore",
    );
  } finally {
    await b.cleanup();
  }

  // A foreign workspace record never changes this workspace's permissions.
  const { cwd: cwd2, agentDir: agentDir2, root: root2 } = tmpProject();
  const foreign = await boot({
    cwd: cwd2,
    agentDir: agentDir2,
    root: root2,
    branch: [
      {
        type: "custom",
        customType: "workflow",
        data: {
          mode: "build",
          shellGuardState: {
            version: 2,
            workspaceId: "/foreign-workspace",
            savedAt: 1,
            operations: [],
            restrictions: [
              {
                id: "foreign",
                provenance: "authorization",
                reason: "foreign restriction must not cross workspaces",
                scope: "capability",
                workspaceId: "/foreign-workspace",
                at: 1,
              },
            ],
          },
        },
      },
    ],
  });
  try {
    const allowed = await foreign.call("f1", "git status");
    assert.equal(
      allowed.some((r: any) => r?.block === true),
      false,
      "foreign workspace restriction is ignored",
    );
  } finally {
    await foreign.cleanup();
  }
});

test("SG-T27/T28: ambiguous legacy quarantine stays restricted; reset preserves it and reports provenance", async () => {
  const { cwd, agentDir, root } = tmpProject();
  const b = await boot({
    cwd,
    agentDir,
    root,
    branch: [
      {
        type: "custom",
        customType: "workflow",
        data: {
          mode: "build",
          shellQuarantine: {
            reason: "legacy opaque restriction with unknown origin",
            commandHash: "deadbeef",
            at: 1,
          },
        },
      },
    ],
  });
  try {
    const blocked = await b.call("l1", "git status");
    assert.ok(
      blocked.some((r: any) => r?.block === true),
      "unknown-origin legacy restriction remains blocking",
    );
    await b.pi.commands["shell-guard"].handler("reset", b.ctx);
    const afterReset = await b.call("l2", "git status");
    assert.ok(
      afterReset.some((r: any) => r?.block === true),
      "reset never clears an ambiguous legacy restriction",
    );
    await b.pi.emit(
      "input",
      { text: "new user task", source: "interactive" },
      b.ctx,
    );
    const afterPrompt = await b.call("l3", "git status");
    assert.ok(
      afterPrompt.some((r: any) => r?.block === true),
      "a new user prompt does not erase the restriction",
    );
    await b.pi.commands["shell-guard"].handler("status", b.ctx);
    const status = b.notifies.map((n) => n.message).join("\n");
    assert.match(status, /legacy-unknown/);
    assert.doesNotMatch(status, /one changed approach, then quarantine/);
  } finally {
    await b.cleanup();
  }
});

test("SG-T27: old positively identified two-strike quarantine is not silently migrated without reconciliation", async () => {
  const { cwd, agentDir, root } = tmpProject();
  const b = await boot({
    cwd,
    agentDir,
    root,
    branch: [
      {
        type: "custom",
        customType: "workflow",
        data: {
          mode: "build",
          shellQuarantine: {
            reason: "a second shell-guard failure occurred in the same execution",
            at: 1,
          },
        },
      },
    ],
  });
  try {
    const blocked = await b.call("o1", "git status");
    assert.ok(
      blocked.some((r: any) => r?.block === true),
      "legacy two-strike latch remains restricted until cleanup reconciliation",
    );
    await b.pi.commands["shell-guard"].handler("reset", b.ctx);
    const stillBlocked = await b.call("o2", "git status");
    assert.ok(stillBlocked.some((r: any) => r?.block === true));
  } finally {
    await b.cleanup();
  }
});

test("SG-T27: reset retains an active cleanup hazard and still allows read-only diagnostics", async () => {
  const { cwd, agentDir, root } = tmpProject();
  const b = await boot({ cwd, agentDir, root, branch: [] });
  try {
    await b.call("h1", "npm test");
    await b.pi.emit(
      "tool_execution_end",
      {
        type: "tool_execution_end",
        toolName: "bash",
        toolCallId: "h1",
        isError: true,
        result: {
          content: [{ type: "text", text: "Command timed out after 120 seconds" }],
          isError: true,
        },
      },
      b.ctx,
    );
    await b.pi.commands["shell-guard"].handler("reset", b.ctx);
    const mutating = await b.call("h2", "npm install");
    assert.ok(
      mutating.some((r: any) => r?.block === true),
      "active cleanup hazard survives reset",
    );
    const readOnly = await b.call("h3", "git status");
    assert.equal(
      readOnly.some((r: any) => r?.block === true),
      false,
      "read-only diagnostics remain available",
    );
    await b.pi.commands["shell-guard"].handler("status", b.ctx);
    const status = b.notifies.map((n) => n.message).join("\n");
    assert.match(status, /unconfirmed-cleanup/);
    // Recovery history (including recorded cleanup states) is cleared by reset;
    // the restriction itself stays listed with its id and a next action
    // (step 5 replaced the bare "active restriction:" line with the full
    // hazard report).
    assert.match(status, /outstanding hazards \(1\)/);
    assert.match(status, /cleanup could not be confirmed after/);
    assert.match(status, /\/shell-guard reconcile/);
  } finally {
    await b.cleanup();
  }
});
