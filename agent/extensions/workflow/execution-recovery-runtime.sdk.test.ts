/**
 * Recovery runtime through the REAL pinned SDK.
 *
 * Boots the default Workflow export in a disposable Git project with an
 * initial commit and a credential-free scripted provider. A real bash tool
 * call fails; the runtime must correlate it, store only a digest and mirror
 * the open incident durably. No user profile, network provider or preview
 * install is touched.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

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

test(
  "real SDK: a failed bash call becomes a digested execution and a durable incident",
  { timeout: 120_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "fixture-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, "# Plan: fixture\n\n## Steps\n\n1. alpha\n");
    fs.writeFileSync(
      path.join(cwd, "fail.mjs"),
      'console.error("AssertionError: checkout total expected 12 received 11");\nprocess.exit(1);\n',
    );
    execFileSync("git", ["init"], { cwd, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd });
    execFileSync("git", ["config", "user.name", "Fixture"], { cwd });
    execFileSync("git", ["add", "."], { cwd });
    execFileSync("git", ["commit", "-m", "initial"], { cwd, stdio: "ignore" });

    const previousAgent = process.env.PI_CODING_AGENT_DIR;
    const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

    const workflowExtension = (await import("./index.ts")).default;
    const faux = fauxProvider();
    const modelRuntime = await ModelRuntime.create();
    modelRuntime.registerNativeProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "node fail.mjs" } as any)]),
      fauxAssistantMessage("The check failed; stopping here."),
    ]);

    const sessionManager = SessionManager.inMemory(cwd);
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
      tools: ["bash", "read"],
    });

    try {
      await session.bindExtensions({ mode: "print" });
      await session.prompt("fix the failing check");
      const branch = session.sessionManager.getBranch() as any[];
      const runtimeEntries = branch.filter(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "workflow-recovery-runtime",
      );
      const execution = runtimeEntries
        .map((entry) => entry.data)
        .find((data: any) => data?.kind === "execution");
      assert.ok(execution, "a real failed call produced an execution entry");
      assert.equal(execution.resultStatus, "failed");
      assert.match(String(execution.outputDigest), /^[0-9a-f]{64}$/);
      assert.doesNotMatch(
        JSON.stringify(execution),
        /checkout total expected 12 received 11/,
      );

      const stateEntries = branch.filter(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "workflow-recovery-state",
      );
      assert.ok(stateEntries.length >= 1, "the incident is mirrored durably");
      const last = stateEntries[stateEntries.length - 1]!.data as any;
      assert.equal(last.incidents.length, 1);
      assert.equal(last.incidents[0].status, "open");
      assert.equal(last.pendingDecision, undefined);

      const projection = runtimeEntries
        .map((entry) => entry.data)
        .find((data: any) => data?.kind === "projection");
      assert.ok(projection, "the live projection is published");
      assert.ok(Array.isArray(projection.unresolved));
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
