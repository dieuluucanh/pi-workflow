/**
 * Prefix invariance across tool rounds (offline, real Pi runtime).
 *
 * The production workflow extension is loaded through the real Pi SDK
 * (`createAgentSession` + `DefaultResourceLoader`) and driven by a scripted
 * faux provider through ten tool rounds. Every provider call's real context
 * (after `ExtensionRunner.emitContext` + `convertToLlm`) is serialized with the
 * real OpenAI Completions adapter through a mocked `fetch` transport.
 *
 * Contract: for each consecutive pair of provider requests,
 * `bodies[i].messages` is a prefix of `bodies[i+1].messages`, and the system
 * text, ordered tool definitions, model, reasoning effort and output limit are
 * unchanged. The first differing index + roles are reported on failure.
 *
 * Credential-free: `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR` point
 * at a disposable fixture tree and the only transport is a mock.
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
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";

import { tmpProject } from "./test-support.ts";
import { BUILD_MISSION_CUSTOM_TYPE } from "./direct-build-continuation.ts";

const OPENAI_MODEL = {
  id: "fixture-openai",
  name: "fixture-openai",
  provider: "fixture",
  api: "openai-completions",
  baseUrl: "https://fixture.invalid/v1",
  reasoning: true,
  input: ["text"],
  output: ["text"],
  contextWindow: 200_000,
  maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as any;

const SSE_OK =
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"fixture-openai","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n' +
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"fixture-openai","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
  "data: [DONE]\n\n";

interface CapturedBody {
  model?: string;
  max_tokens?: number;
  reasoning_effort?: string;
  messages: any[];
  tools?: any[];
}

async function serializeBody(context: any): Promise<CapturedBody> {
  let rawBody = "";
  const mockFetch = async (_url: any, init: any) => {
    rawBody = String(init?.body ?? "");
    return new Response(SSE_OK, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  const stream = streamSimple(
    OPENAI_MODEL,
    {
      systemPrompt: context.systemPrompt ?? "",
      messages: context.messages ?? [],
      tools: context.tools ?? [],
    } as any,
    {
      apiKey: "fixture",
      fetch: mockFetch,
      reasoning: "high",
      maxTokens: 1024,
    } as any,
  );
  for await (const _event of stream) {
    /* drain */
  }
  assert.ok(rawBody, "the mock transport captured a serialized body");
  return JSON.parse(rawBody) as CapturedBody;
}

function firstDiff(
  prev: CapturedBody,
  next: CapturedBody,
): { index: number; prevRole?: string; nextRole?: string } | null {
  // Prefix property: every message of the previous request must exist at the
  // same index in the next request with identical serialized bytes. Appended
  // trailing messages (assistant/tool results/guidance) are allowed.
  if (next.messages.length < prev.messages.length) {
    return {
      index: next.messages.length,
      prevRole: prev.messages[next.messages.length]?.role,
      nextRole: undefined,
    };
  }
  for (let index = 0; index < prev.messages.length; index += 1) {
    const a = prev.messages[index];
    const b = next.messages[index];
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      return { index, prevRole: a?.role, nextRole: b?.role };
    }
  }
  return null;
}

test(
  "prefix invariance: ten tool rounds keep every serialized message at its position",
  { timeout: 120_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "fixture-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(
      planPath,
      "# Plan: fixture\n\n## Steps\n\n1. alpha\n2. beta\n3. gamma\n4. delta\n",
    );
    const dataFile = path.join(cwd, "fixture.txt");
    fs.writeFileSync(dataFile, "fixture data\n");

    const previousAgent = process.env.PI_CODING_AGENT_DIR;
    const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

    const workflowExtension = (await import("./index.ts")).default;
    const faux = fauxProvider();
    const modelRuntime = await ModelRuntime.create();
    modelRuntime.registerNativeProvider(faux.provider);

    const captured: any[] = [];
    const toolResponse = () => (context: any) => {
      captured.push({
        systemPrompt: context.systemPrompt,
        messages: structuredClone(context.messages ?? []),
        tools: structuredClone(context.tools ?? []),
      });
      return fauxAssistantMessage([
        fauxToolCall("read", { path: dataFile }),
      ]);
    };
    // Ten scripted tool rounds, then a final plain response.
    faux.setResponses([
      ...Array.from({ length: 10 }, () => toolResponse()),
      fauxAssistantMessage("done"),
    ]);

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
        {
          step: 3,
          text: "gamma row",
          completed: false,
          status: "pending",
          ref: "3",
          label: "3",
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
      await session.prompt("continue the current TODO list");

      assert.ok(
        captured.length >= 10,
        `captured ${captured.length} provider requests (need at least 10 tool rounds)`,
      );

      const bodies: CapturedBody[] = [];
      for (const context of captured) {
        bodies.push(await serializeBody(context));
      }

      // Hold the request envelope constant across rounds.
      const first = bodies[0];
      for (let index = 1; index < bodies.length; index += 1) {
        assert.equal(bodies[index].model, first.model, "model is stable");
        assert.equal(
          bodies[index].max_tokens,
          first.max_tokens,
          "output limit is stable",
        );
        assert.equal(
          bodies[index].reasoning_effort,
          first.reasoning_effort,
          "reasoning effort is stable",
        );
        assert.deepEqual(
          bodies[index].tools,
          first.tools,
          "ordered tool definitions are stable",
        );
      }

      // Prefix invariance across every consecutive pair.
      let breaks = 0;
      const failures: string[] = [];
      const transitions = Math.min(10, bodies.length - 1);
      for (let index = 0; index < transitions; index += 1) {
        const diff = firstDiff(bodies[index], bodies[index + 1]);
        if (diff) {
          breaks += 1;
          failures.push(
            `transition ${index + 1}->${index + 2}: first differing index ${diff.index} (roles ${diff.prevRole} -> ${diff.nextRole})`,
          );
        }
      }
      assert.equal(
        breaks,
        0,
        `expected 0/10 prefix breaks; got ${breaks}\n${failures.join("\n")}`,
      );

      // The mission anchor is one live message, never re-inserted at the tail.
      const messageText = (message: any): string =>
        typeof message?.content === "string"
          ? message.content
          : Array.isArray(message?.content)
            ? message.content
                .map((block: any) =>
                  typeof block === "string"
                    ? block
                    : (block?.text ?? ""),
                )
                .join("\n")
            : "";
      const missionMessages = bodies[bodies.length - 1].messages.filter(
        (message: any) =>
          messageText(message).includes(
            "[BUILD MODE — authorized execution]",
          ),
      );
      assert.ok(
        missionMessages.length >= 1,
        "the anchored Build mission is present in the serialized history",
      );
      assert.ok(
        missionMessages.length <= 2,
        `the mission is not duplicated per request (found ${missionMessages.length})`,
      );

      // The session keeps the emitted guidance; the projection never mutates it.
      const branch = session.sessionManager.getBranch() as any[];
      const emittedMissions = branch.filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === BUILD_MISSION_CUSTOM_TYPE,
      );
      assert.equal(
        emittedMissions.length,
        1,
        "exactly one mission is persisted for the live scope",
      );

      // At least one reminder must have been emitted during ten rounds.
      const reminders = branch.filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === "workflow-todo-context",
      );
      assert.ok(
        reminders.length >= 1,
        "the throttled reminder was emitted at a safe turn_end boundary",
      );
      // The emitted guidance carries provenance for the projection.
      for (const guidance of [...emittedMissions, ...reminders]) {
        assert.equal(
          guidance.details?.workflowGuidance?.v,
          1,
          "emitted guidance carries provenance details",
        );
      }

      // Reading the same state twice yields identical serialized projections.
      const lastContext = captured[captured.length - 1];
      const a = await serializeBody({
        systemPrompt: lastContext.systemPrompt,
        messages: structuredClone(lastContext.messages),
        tools: structuredClone(lastContext.tools),
      });
      const b = await serializeBody({
        systemPrompt: lastContext.systemPrompt,
        messages: structuredClone(lastContext.messages),
        tools: structuredClone(lastContext.tools),
      });
      assert.deepEqual(a, b, "identical state projects identically");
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
