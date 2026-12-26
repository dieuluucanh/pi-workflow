/**
 * Shell Guarantee V2 — real SDK integration (SG05 incident replay).
 *
 * Uses the real Pi SDK lifecycle with a credential-free scripted provider and
 * disposable workspace/profile state. No saved credentials, live provider or
 * real project is touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/compat";

import { tmpProject } from "./test-support.ts";

async function withEnv<T>(
  agentDir: string,
  sessionDir: string,
  fn: (workflowExtension: any) => Promise<T>,
): Promise<T> {
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
  try {
    const workflowExtension = (await import("./index.ts")).default;
    return await fn(workflowExtension);
  } finally {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    if (previousSessions === undefined)
      delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessions;
  }
}

function entriesOfType(branch: any[], type: string): any[] {
  return branch.filter(
    (entry) => entry.type === "custom" && entry.customType === type,
  );
}

function customMessages(branch: any[], customType: string): any[] {
  return branch.filter(
    (entry) =>
      entry.type === "custom_message" && entry.customType === customType,
  );
}

async function bootSession(input: {
  cwd: string;
  agentDir: string;
  sessionDir: string;
  workflowExtension: any;
  planPath: string;
  responses: any[];
}) {
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create();
  modelRuntime.registerNativeProvider(faux.provider);
  faux.setResponses(input.responses);

  const sessionManager = SessionManager.inMemory(input.cwd);
  sessionManager.appendCustomEntry("workflow", {
    mode: "build",
    enabled: false,
    executing: true,
    todos: [
      {
        step: 1,
        text: "alpha row",
        completed: false,
        status: "pending",
        ref: "1",
        label: "1",
        source: "agent",
      },
    ],
    todoRevision: 1,
    planFile: input.planPath,
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: input.cwd,
    agentDir: input.agentDir,
    extensionFactories: [
      (pi) =>
        input.workflowExtension(pi as never, { isTerminalHost: () => false }),
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: input.cwd,
    agentDir: input.agentDir,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader,
    sessionManager,
    settingsManager: SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    }),
    tools: ["read", "write", "bash", "workflow_todo"],
  });
  await session.bindExtensions({ mode: "print" });
  return { session, faux };
}

test(
  "SG-T31: December 15 recoverable path — timeout, independent diagnostic, bounded retry, verified completion",
  { timeout: 120_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "fixture-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(
      planPath,
      [
        "# Plan: shell guarantee fixture",
        "",
        "## Steps",
        "",
        "1. alpha",
        "",
        "## Verification",
        "",
        "- `node fast.mjs`",
        "- `node slow.mjs`",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(cwd, "fast.mjs"), "console.log('fast-ok');\n");
    fs.writeFileSync(
      path.join(cwd, "slow.mjs"),
      "setTimeout(() => { console.log('slow-ok'); }, 900);\n",
    );
    fs.writeFileSync(path.join(cwd, "diag.mjs"), "console.log('diag-ok');\n");

    await withEnv(agentDir, sessionDir, async (workflowExtension) => {
      const call = (name: string, args: Record<string, unknown>) =>
        fauxAssistantMessage([fauxToolCall(name, args as any)]);
      const stop = (text: string) => fauxAssistantMessage(text);
      const requestsAfterTimeout: any[] = [];
      const { session } = await bootSession({
        cwd,
        agentDir,
        sessionDir,
        workflowExtension,
        planPath,
        responses: [
          call("workflow_todo", { action: "done", step: 1 }),
          call("bash", { command: "node fast.mjs", timeout: 5 }),
          // Required long-running verification operation hits a short deadline.
          call("bash", { command: "node slow.mjs", timeout: 0.3 }),
          // Next provider request after the recoverable timeout (actual trace).
          (context: any) => {
            requestsAfterTimeout.push(context.messages);
            // Independent diagnostic shell calls still succeed.
            return call("bash", { command: "node diag.mjs", timeout: 5 });
          },
          // Second timeout on the same operation.
          call("bash", { command: "node slow.mjs", timeout: 0.3 }),
          // Justified bounded retry (actual normal shell lifecycle) succeeds.
          call("bash", { command: "node slow.mjs", timeout: 5 }),
          stop("All verification checks passed."),
          // Defensive extra responses if a continuation were proposed.
          stop("noop-1"),
          stop("noop-2"),
          stop("noop-3"),
        ],
      });
      try {
        const before = session.sessionManager.getBranch().length;
        await session.prompt("continue the current TODO list");
        const branch = session.sessionManager.getBranch() as any[];

        const receipts = entriesOfType(
          branch,
          "workflow-build-verification-receipt",
        );
        assert.ok(
          receipts.some(
            (entry: any) =>
              entry.data?.command === "node fast.mjs" &&
              entry.data?.passed === true &&
              entry.data?.exitCode === 0 &&
              entry.data?.blocked === undefined,
          ),
          "independent successful check received a passing receipt",
        );
        assert.ok(
          receipts.some(
            (entry: any) =>
              entry.data?.command === "node slow.mjs" &&
              entry.data?.passed === true &&
              entry.data?.exitCode === 0 &&
              entry.data?.blocked === undefined,
          ),
          "justified bounded retry received a passing receipt",
        );
        assert.ok(
          receipts.some(
            (entry: any) =>
              entry.data?.command === "node slow.mjs" &&
              typeof entry.data?.blocked === "string" &&
              entry.data.blocked.startsWith("shell-timeout"),
          ),
          "timed-out operation was recorded as blocked, never as a pass",
        );

        const guardEntries = entriesOfType(branch, "workflow-shell-guard");
        const facts = guardEntries
          .map((entry: any) => entry.data?.fact)
          .filter(Boolean);
        const timeoutFacts = facts.filter((fact: any) => fact.outcome === "timeout");
        assert.ok(timeoutFacts.length >= 2, "both timeouts emitted structured facts");
        assert.ok(
          timeoutFacts.every((fact: any) => fact.cleanup === "confirmed"),
          "native settled timeout facts report cleanup truthfully",
        );
        assert.ok(
          facts.some(
            (fact: any) =>
              fact.workspaceId === fs.realpathSync.native(cwd) &&
              fact.shellFamily === "bash" &&
              typeof fact.operationId === "string" &&
              typeof fact.invocationId === "string",
          ),
          "facts carry operation/invocation/workspace/shell lineage",
        );
        assert.ok(
          !guardEntries.some(
            (entry: any) =>
              entry.data?.kind === "restriction" &&
              (entry.data?.provenance === "legacy-unknown" ||
                entry.data?.provenance === "authorization"),
          ),
          "ordinary timeouts never create a global authorization/legacy quarantine",
        );
        assert.ok(
          facts.some(
            (fact: any) =>
              fact.outcome === "success" &&
              guardEntries.some(
                (entry: any) => entry.data?.fact?.invocationId === fact.invocationId,
              ),
          ),
          "independent diagnostic shell call succeeded",
        );

        const diagnostics = entriesOfType(branch, "workflow-build-boundary");
        const settled = diagnostics.find(
          (entry: any) => entry.data?.phase === "settled",
        );
        assert.ok(settled, "one settlement diagnostic was recorded");
        assert.equal(settled.data?.settled, true);
        assert.equal(settled.data?.verified, true);
        assert.equal(settled.data?.implementationComplete, true);

        const drafts = customMessages(branch, "workflow-build-continue");
        // The recovery happened inside the single run without operator reset
        // or a futile continuation loop; a continuation draft is allowed only
        // if the run stopped before verified completion.
        assert.ok(
          drafts.length === 0 || settled.data?.verified === true,
          "verified completion did not require operator reset",
        );
        assert.ok(branch.length > before + 10);
        assert.ok(
          requestsAfterTimeout.length === 1,
          "exactly one next provider request followed the recoverable timeout",
        );
        const afterTimeoutText = JSON.stringify(requestsAfterTimeout[0]);
        assert.match(afterTimeoutText, /Command timed out after 0\.3 seconds/);
        assert.match(afterTimeoutText, /timeout 300s|Do not replay/);
      } finally {
        session.dispose();
      }
    });
  },
);

test(
  "SG-T32: unrecoverable operation settles incomplete once; independent work stays allowed",
  { timeout: 120_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "unrecoverable-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(
      planPath,
      [
        "# Plan: shell guarantee unrecoverable fixture",
        "",
        "## Steps",
        "",
        "1. alpha",
        "",
        "## Verification",
        "",
        "- `node slow.mjs`",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(cwd, "slow.mjs"),
      "setTimeout(() => { console.log('too-late'); }, 30000);\n",
    );
    fs.writeFileSync(path.join(cwd, "diag.mjs"), "console.log('independent-ok');\n");

    await withEnv(agentDir, sessionDir, async (workflowExtension) => {
      const call = (name: string, args: Record<string, unknown>) =>
        fauxAssistantMessage([fauxToolCall(name, args as any)]);
      const stop = (text: string) => fauxAssistantMessage(text);
      const { session } = await bootSession({
        cwd,
        agentDir,
        sessionDir,
        workflowExtension,
        planPath,
        responses: [
          call("workflow_todo", { action: "done", step: 1 }),
          // initial + two bounded recovery attempts for the unchanged operation
          call("bash", { command: "node slow.mjs", timeout: 0.3 }),
          call("bash", { command: "node slow.mjs", timeout: 0.5 }),
          call("bash", { command: "node slow.mjs", timeout: 0.8 }),
          stop("blocked after retries"),
          // next boundary: independent work still allowed even though the
          // exhausted operation is refused without launching.
          call("bash", { command: "node slow.mjs", timeout: 5 }),
          call("bash", { command: "node diag.mjs", timeout: 5 }),
          stop("independent work done; required check still blocked"),
          stop("no permitted advancing action remains"),
          stop("noop-1"),
          stop("noop-2"),
          stop("noop-3"),
        ],
      });
      try {
        await session.prompt("continue the current TODO list");
        const branch = session.sessionManager.getBranch() as any[];

        const receipts = entriesOfType(
          branch,
          "workflow-build-verification-receipt",
        );
        assert.ok(
          !receipts.some(
            (entry: any) =>
              entry.data?.command === "node slow.mjs" &&
              entry.data?.passed === true,
          ),
          "an unrecoverable timed-out check never yields a passing receipt",
        );

        const guardEntries = entriesOfType(branch, "workflow-shell-guard");
        const facts = guardEntries
          .map((entry: any) => entry.data?.fact)
          .filter(Boolean);
        assert.ok(
          facts.filter((fact: any) => fact.outcome === "timeout").length === 3,
          "three bounded timeout outcomes were recorded (initial + two retries)",
        );
        assert.ok(
          facts.some(
            (fact: any) =>
              fact.outcome === "guard-refused" &&
              fact.invocationId !== undefined &&
              guardEntries.some(
                (entry: any) =>
                  entry.data?.kind === "operation-blocked" &&
                  entry.data?.invocationId === fact.invocationId,
              ),
          ),
          "the fourth unchanged attempt was refused before launch (guard-refused), without a duplicate timeout",
        );
        assert.ok(
          facts.some((fact: any) => fact.outcome === "success"),
          "independent diagnostic shell work still succeeded",
        );

        const diagnostics = entriesOfType(branch, "workflow-build-boundary");
        const stopBoundaries = diagnostics.filter(
          (entry: any) =>
            entry.data?.phase === "boundary" &&
            entry.data?.decision === "stop",
        );
        assert.equal(
          stopBoundaries.length,
          1,
          "no permitted advancing action settles exactly once",
        );
        assert.match(
          String(stopBoundaries[0]?.data?.reason),
          /verification-stalled|no-progress-cap/,
        );
        const settled = diagnostics.filter(
          (entry: any) => entry.data?.phase === "settled",
        );
        assert.ok(settled.length <= 1);
        if (settled.length === 1) {
          assert.equal(settled[0].data?.settled, false);
          assert.equal(settled[0].data?.verified, false);
          assert.ok((settled[0].data?.openIds ?? []).includes("v1"));
        }
        const continuations = customMessages(branch, "workflow-build-continue");
        assert.ok(
          continuations.length <= 3,
          `bounded non-progress produces no futile continuation loop (got ${continuations.length})`,
        );
      } finally {
        session.dispose();
      }
    });
  },
);

test(
  "SG-T17: Direct Build boundary continuation after a recoverable timeout reaches the next provider request",
  { timeout: 120_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "continuation-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(
      planPath,
      "# Plan: continuation fixture\n\n## Verification\n\n- `node slow.mjs`\n",
    );
    fs.writeFileSync(
      path.join(cwd, "slow.mjs"),
      "setTimeout(() => { console.log('slow-ok'); }, 900);\n",
    );
    await withEnv(agentDir, sessionDir, async (workflowExtension) => {
      const call = (name: string, args: Record<string, unknown>) =>
        fauxAssistantMessage([fauxToolCall(name, args as any)]);
      const stop = (text: string) => fauxAssistantMessage(text);
      const continuationRequests: any[] = [];
      const { session } = await bootSession({
        cwd,
        agentDir,
        sessionDir,
        workflowExtension,
        planPath,
        responses: [
          call("bash", { command: "node slow.mjs", timeout: 0.3 }),
          stop("timed out waiting for the check"),
          (context: any) => {
            continuationRequests.push(context.messages);
            return call("bash", { command: "node slow.mjs", timeout: 5 });
          },
          call("workflow_todo", { action: "done", step: 1 }),
          stop("All work and checks complete."),
          stop("noop-1"),
          stop("noop-2"),
          stop("noop-3"),
        ],
      });
      try {
        await session.prompt("continue the current TODO list");
        const branch = session.sessionManager.getBranch() as any[];
        const drafts = customMessages(branch, "workflow-build-continue");
        assert.ok(drafts.length >= 1, "a Direct Build continuation draft was proposed");
        assert.ok(continuationRequests.length >= 1, "the host issued a next provider request");
        const visible = JSON.stringify(continuationRequests[0]);
        assert.match(
          visible,
          /DIRECT BUILD CONTINUATION|previous boundary produced no independently verified progress/,
          "the next provider request sees the actual continuation instruction",
        );
        const receipts = entriesOfType(
          branch,
          "workflow-build-verification-receipt",
        );
        assert.ok(
          receipts.some(
            (entry: any) =>
              entry.data?.command === "node slow.mjs" &&
              entry.data?.passed === true &&
              entry.data?.exitCode === 0,
          ),
        );
        const settled = entriesOfType(
          branch,
          "workflow-build-boundary",
        ).find((entry: any) => entry.data?.phase === "settled");
        assert.ok(settled);
        assert.equal(settled.data?.verified, true);
      } finally {
        session.dispose();
      }
    });
  },
);

test(
  "SG-T29: timed-out mutating check never passes and stales earlier affected evidence",
  { timeout: 120_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "stale-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(
      planPath,
      "# Plan: stale fixture\n\n## Verification\n\n- `node fast.mjs`\n- `node mutate.mjs`\n",
    );
    fs.writeFileSync(path.join(cwd, "fast.mjs"), "console.log('fast-ok');\n");
    fs.writeFileSync(
      path.join(cwd, "mutate.mjs"),
      "import * as fs from 'node:fs'; fs.writeFileSync('input.txt', Date.now() + ''); setTimeout(() => {}, 30000);\n",
    );
    await withEnv(agentDir, sessionDir, async (workflowExtension) => {
      const call = (name: string, args: Record<string, unknown>) =>
        fauxAssistantMessage([fauxToolCall(name, args as any)]);
      const stop = (text: string) => fauxAssistantMessage(text);
      const { session } = await bootSession({
        cwd,
        agentDir,
        sessionDir,
        workflowExtension,
        planPath,
        responses: [
          call("workflow_todo", { action: "done", step: 1 }),
          call("bash", { command: "node fast.mjs", timeout: 5 }),
          call("bash", { command: "node mutate.mjs", timeout: 0.25 }),
          stop("checks attempted"),
          stop("noop-1"),
          stop("noop-2"),
          stop("noop-3"),
        ],
      });
      try {
        await session.prompt("continue the current TODO list");
        const branch = session.sessionManager.getBranch() as any[];
        const receipts = entriesOfType(
          branch,
          "workflow-build-verification-receipt",
        );
        assert.ok(
          receipts.some(
            (entry: any) =>
              entry.data?.command === "node fast.mjs" &&
              entry.data?.passed === true,
          ),
          "the independent fast check passed before the mutating timeout",
        );
        assert.ok(
          receipts.some(
            (entry: any) =>
              entry.data?.command === "node mutate.mjs" &&
              typeof entry.data?.blocked === "string" &&
              (entry.data.blocked.startsWith("shell-timeout") ||
                entry.data.blocked === "mutating-inputs"),
          ),
          `the timed-out mutating check is blocked, never passed: ${JSON.stringify(receipts.map((entry: any) => entry.data))}`,
        );
        assert.ok(
          !receipts.some(
            (entry: any) =>
              entry.data?.command === "node mutate.mjs" &&
              entry.data?.passed === true,
          ),
        );
        const diagnostics = entriesOfType(branch, "workflow-build-boundary");
        const stale = diagnostics.some(
          (entry: any) =>
            Array.isArray(entry.data?.openIds) &&
            entry.data.openIds.includes("v1") &&
            Array.isArray(entry.data?.passedIds) &&
            !entry.data.passedIds.includes("v1"),
        );
        assert.ok(
          stale,
          "the fast receipt is stale after the timed-out mutating check (possible workspace mutation invalidates affected evidence)",
        );
      } finally {
        session.dispose();
      }
    });
  },
);

test(
  "SG-T14/T16: missing-result timeout creates unknown cleanup hazard in the workflow extension",
  { timeout: 60_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "cleanup-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(
      planPath,
      "# Plan: fixture\n\n## Verification\n\n- `node slow.mjs`\n",
    );
    fs.writeFileSync(path.join(cwd, "slow.mjs"), "setTimeout(() => {}, 30000);\n");

    // This test drives the real extension tool hooks through the fake host for
    // deterministic event-shape coverage (end without result). Real-SDK
    // timeout lifecycle is covered by SG-T31/SG-T32 above.
    const { default: workflowExtension } = await import("./index.ts");
    const fakeSdkModule = await import("./test-support.ts");
    const previousAgent = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      const { sdk } = fakeSdkModule.fakeSdk({
        pass1: fakeSdkModule.submitThenFinish("# Plan: fixture"),
      });
      const pi = fakeSdkModule.makeFakePi();
      await workflowExtension(pi as never, {
        loadSdk: async () => sdk as never,
        plannotatorRequestTimeoutMs: 20,
        plannotatorRecoveryTimeoutMs: 20,
        isTerminalHost: () => true,
      });
      const made = fakeSdkModule.makeFakeCtx({ cwd, hasUI: true, idle: true });
      await pi.emit("session_start", { reason: "startup" }, made.ctx);
      await pi.emit(
        "tool_call",
        {
          type: "tool_call",
          toolName: "bash",
          toolCallId: "haz-1",
          input: { command: "npm test", timeout: 120 },
        },
        made.ctx,
      );
      await pi.emit(
        "tool_execution_end",
        {
          type: "tool_execution_end",
          toolName: "bash",
          toolCallId: "haz-1",
          isError: true,
          result: {
            content: [{ type: "text", text: "Command timed out after 120 seconds" }],
            isError: true,
          },
        },
        made.ctx,
      );
      const blockedMutation = await pi.emit(
        "tool_call",
        {
          type: "tool_call",
          toolName: "bash",
          toolCallId: "mut-1",
          input: { command: "npm install" },
        },
        made.ctx,
      );
      assert.ok(
        blockedMutation.some((r: any) => r?.block === true),
        "conflicting mutating shell is blocked after unknown cleanup",
      );
      const readOnly = await pi.emit(
        "tool_call",
        {
          type: "tool_call",
          toolName: "bash",
          toolCallId: "ro-1",
          input: { command: "git status" },
        },
        made.ctx,
      );
      assert.ok(
        !readOnly.some((r: any) => r?.block === true),
        "independent read-only diagnostic remains available",
      );
      const status: string[] = [];
      made.ctx.ui.notify = (message: string) => status.push(message);
      await pi.commands["shell-guard"].handler("status", made.ctx);
      const text = status.join("\n");
      assert.match(text, /unconfirmed-cleanup/);
      assert.match(text, /cleanup states: .*unknown/);
    } finally {
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
    }
  },
);
