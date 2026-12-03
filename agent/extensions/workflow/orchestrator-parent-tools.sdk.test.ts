/**
 * Real-SDK parent-tool adapter test.
 *
 * Proves the adapted `customTools` definition receives the real
 * `ExtensionToolContext` (the fifth runtime argument) on the installed SDK. The
 * full parent-surface capture/gate path is covered by the hermetic integration
 * tests; this test is the real-SDK proof for the adapter itself.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";

import { toChildToolDefinition } from "./parent-tool-composition.ts";
import { tmpProject } from "./test-support.ts";

test(
  "real SDK: a shared tool definition receives the child ExtensionToolContext",
  { timeout: 60_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const previousAgent = process.env.PI_CODING_AGENT_DIR;
    const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
    try {
      const {
        createAgentSession,
        DefaultResourceLoader,
        ModelRuntime,
        SessionManager,
        SettingsManager,
      } = await import("@earendil-works/pi-coding-agent");
      const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import(
        "@earendil-works/pi-ai/compat"
      );

      const seen: string[] = [];
      const agentTool = {
        name: "parent-tool",
        label: "Parent tool",
        description: "reads the child context cwd",
        parameters: {},
        execute: (
          _id: string,
          _params: unknown,
          _signal: unknown,
          _onUpdate: unknown,
          ctx: unknown,
        ) => {
          const cwdSeen = String((ctx as { cwd?: unknown } | undefined)?.cwd ?? "");
          seen.push(cwdSeen);
          return { content: [{ type: "text" as const, text: cwdSeen }] };
        },
      };
      const info = {
        name: "parent-tool",
        description: "reads the child context cwd",
        parameters: {},
        exposure: "direct",
        sourceInfo: {
          path: "<sdk:parent-tool>",
          source: "sdk",
          scope: "user",
          origin: "top-level",
        },
      };
      const adapted = toChildToolDefinition(agentTool as never, info as never);

      const faux = fauxProvider();
      const modelRuntime = await ModelRuntime.create();
      modelRuntime.registerNativeProvider(faux.provider);
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall("parent-tool", {})]),
        fauxAssistantMessage("done"),
      ]);
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir,
        noExtensions: true,
      });
      await loader.reload();
      const { session } = await createAgentSession({
        cwd,
        agentDir,
        modelRuntime,
        model: faux.getModel(),
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(cwd),
        settingsManager: SettingsManager.inMemory({
          compaction: { enabled: false },
          retry: { enabled: false },
        }),
        tools: ["parent-tool"],
        customTools: [adapted as never],
      });
      try {
        await session.bindExtensions({ mode: "print" });
        await session.prompt("call the parent tool");
        assert.deepEqual(seen, [cwd]);
      } finally {
        session.dispose?.();
      }
    } finally {
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousSessions === undefined)
        delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessions;
    }
  },
);
