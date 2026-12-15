/**
 * Direct Build continuation — real SDK (credential-free faux provider).
 *
 * Proves the PRODUCTION Workflow boundary, not a mock: a restored Build session
 * with an existing TODO list, resumed by a human prompt, keeps working after a
 * normal "stop" and causes further provider requests in the SAME host run.
 *
 * The TODO list is seeded through the documented persisted `workflow` entry
 * (the restore path a reload uses), so no provider tool call is required.
 *
 * Isolation: `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` point at the
 * fixture's temporary trees BEFORE the Workflow module is imported, so a real
 * user profile is never read (the SDK `agentDir` option alone is not enough).
 * No network provider, no user settings/session and no real UI.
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
} from "@earendil-works/pi-ai/compat";

import { tmpProject } from "./test-support.ts";
import { BUILD_CONTINUE_CUSTOM_TYPE } from "./direct-build-continuation.ts";

test(
  "real SDK: a resumed Build keeps working after a normal stop",
  { timeout: 60_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "fixture-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, "# Plan: fixture\n\n## Steps\n\n1. alpha\n2. beta\n");

    const previousAgent = process.env.PI_CODING_AGENT_DIR;
    const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

    const workflowExtension = (await import("./index.ts")).default;
    const faux = fauxProvider();
    const modelRuntime = await ModelRuntime.create();
    modelRuntime.registerNativeProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage("Row one is done. [DONE:1]"),
      fauxAssistantMessage("Row two is done. [DONE:2]"),
      fauxAssistantMessage("nothing further"),
    ]);

    // A restored Build session: two open rows, an attached plan. This is a
    // REAL file-backed manager in the disposable session directory (not
    // SessionManager.inMemory), so append read-back and reopen are exercised.
    const sessionManager = SessionManager.create(cwd, sessionDir);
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
        {
          step: 2,
          text: "beta row",
          completed: false,
          status: "pending",
          ref: "2",
          label: "2",
          source: "agent",
        },
      ],
      todoRevision: 1,
      planFile: planPath,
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
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
      tools: ["read"],
    });

    try {
      await session.bindExtensions({ mode: "print" });

      const callsBefore = faux.state.callCount;
      // A real human resume request: this arms the bounded continuation.
      await session.prompt("continue the current TODO list");
      const requests = faux.state.callCount - callsBefore;

      assert.ok(
        requests >= 2,
        `the resumed run caused further provider requests (got ${requests})`,
      );

      const branch = session.sessionManager.getBranch() as any[];
      const drafts = branch.filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === BUILD_CONTINUE_CUSTOM_TYPE,
      );
      assert.ok(
        drafts.length >= 1,
        "the boundary appended one continuation instruction",
      );

      const workflowEntries = branch.filter(
        (entry) => entry.type === "custom" && entry.customType === "workflow",
      );
      const last = workflowEntries[workflowEntries.length - 1] as any;
      const todos = Array.isArray(last?.data?.todos) ? last.data.todos : [];
      assert.equal(todos.length, 2, "the execution list survived the continuation");
      assert.equal(
        todos.filter((item: any) => item.completed === true).length,
        2,
        "the continuation finished the remaining rows in the same run",
      );

      // Reopen the SAME file-backed session through the public SDK entry and
      // read the durable entries back: the append is on disk, not memory-only.
      const sessionFile = sessionManager.getSessionFile();
      assert.ok(sessionFile, "the file-backed manager has a session file");
      assert.ok(fs.existsSync(sessionFile), "the session file exists on disk");
      const reopened = SessionManager.open(sessionFile);
      const reopenedWorkflow = (reopened.getBranch() as any[]).filter(
        (entry) =>
          entry.type === "custom" && entry.customType === "workflow",
      );
      const reopenedLast = reopenedWorkflow[reopenedWorkflow.length - 1] as any;
      assert.deepEqual(
        reopenedLast?.data?.todos,
        JSON.parse(JSON.stringify(last?.data?.todos)),
        "the reopened session reads back the exact appended workflow state",
      );
    } finally {
      session.dispose();
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousSessions === undefined)
        delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessions;
    }
  },
);

