/**
 * Phase 1 S01/S04 — real-SDK delegated Build child continuation.
 *
 * Loads the candidate Workflow extension in a real Pi SDK session seeded with
 * an in-process Orchestrator child marker and an open child TODO. A normal
 * final with productive observed work must return an `entries` custom_message
 * continuation draft that is visible in the next provider request (never a
 * top-level `message`, which SDK 1.5.0 ignores).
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
import {
  ORCHESTRATOR_CHILD_ENTRY,
  ORCHESTRATOR_CHILD_VERSION,
} from "./orchestrator-child-contract.ts";
import { CHILD_CONTINUATION_CUSTOM_TYPE } from "./orchestrator-child-continuation.ts";

test(
  "real SDK: delegated Builder child continues with an entries custom_message visible to the next provider request",
  { timeout: 120_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const target = path.join(cwd, "value.txt");
    fs.writeFileSync(target, "0\n");

    const previousAgent = process.env.PI_CODING_AGENT_DIR;
    const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

    const workflowExtension = (await import("./index.ts")).default;
    const faux = fauxProvider();
    const modelRuntime = await ModelRuntime.create();
    modelRuntime.registerNativeProvider(faux.provider);
    const call = (name: string, args: Record<string, unknown>) =>
      fauxAssistantMessage([fauxToolCall(name, args as any)]);
    const stop = (text: string) => fauxAssistantMessage(text);
    const requests: any[][] = [];
    faux.setResponses([
      call("write", { path: target, content: "1\n" }),
      stop("Attempt checkpoint before the open item is finished."),
      (context: any) => {
        requests.push(context.messages);
        // Second boundary: finish and settle cleanly.
        return call("workflow_todo", { action: "done", step: 1 });
      },
      stop("Attempt complete."),
      stop("extra noop"),
    ]);

    const sessionManager = SessionManager.inMemory(cwd);
    sessionManager.appendCustomEntry(ORCHESTRATOR_CHILD_ENTRY, {
      version: ORCHESTRATOR_CHILD_VERSION,
      hardConstraints: [],
      forbiddenTools: [],
      shellQuarantine: false,
      runId: "run-child-sdk",
      taskId: "task-child-sdk",
      attemptId: "attempt-child-sdk",
      ref: "1",
      total: 1,
      parentSessionRef: "parent-session",
      mode: "build",
      mayOrchestrate: false,
      createdAt: 1,
    });
    sessionManager.appendCustomEntry("workflow", {
      mode: "build",
      enabled: false,
      executing: true,
      todos: [
        {
          step: 1,
          text: "child open row",
          completed: false,
          status: "pending",
          ref: "1",
          label: "1",
          source: "agent",
        },
      ],
      todoRevision: 1,
      planFile: null,
    });

    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      extensionFactories: [
        (pi) => workflowExtension(pi as never, { isTerminalHost: () => false }),
      ],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      model: faux.getModel(),
      resourceLoader,
      sessionManager,
      settingsManager: SettingsManager.inMemory(
        { compaction: { enabled: false }, retry: { enabled: false } },
        { projectTrusted: true },
      ),
      tools: ["read", "write", "workflow_todo"],
    });

    try {
      await session.bindExtensions({ mode: "print" });
      await session.prompt("Work the assigned child row.");
      const branch = session.sessionManager.getBranch() as any[];
      const drafts = branch.filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === CHILD_CONTINUATION_CUSTOM_TYPE,
      );
      assert.ok(drafts.length >= 1, "child continuation is an entries custom_message draft");
      const draftText = drafts.map((entry: any) => String(entry.content)).join("\n");
      assert.match(draftText, /SAME attempt/);
      assert.ok(requests.length >= 1, "the host made the next provider request");
      assert.match(
        JSON.stringify(requests[0]),
        /SAME attempt|child open row/,
        "the next provider request contains the continuation instruction",
      );
      assert.equal(fs.readFileSync(target, "utf8"), "1\n");
    } finally {
      session.dispose();
      fs.rmSync(root, { recursive: true, force: true });
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousSessions === undefined)
        delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessions;
    }
  },
);
