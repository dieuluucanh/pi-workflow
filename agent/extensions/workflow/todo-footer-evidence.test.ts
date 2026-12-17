/**
 * Workflow Extension — passive TODO footer must not destroy shell evidence
 *
 * Run with: node --test todo-footer-evidence.test.ts
 *
 * The extension runner drops `structuredContent` whenever a `tool_result`
 * handler returns a content-only patch (it may no longer match the replaced
 * content). The shell tools record `exit_code` inside `structuredContent`, so
 * a content-only footer patch turned every footer-carrying bash call into an
 * "unknown" command in Orchestrator attempt evidence — and `evaluateRowAcceptance`
 * refuses unknown evidence, which made every row unacceptimable even when the
 * work and its verification were real.
 *
 * The footer must carry the original structured result with the patched content.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import workflowExtension from "./index.ts";
import { makeFakeCtx, makeFakePi, tmpProject } from "./test-support.ts";

async function bootBuildWithTodo() {
  const { root, cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), "{}\n", "utf8");
  const pi = makeFakePi();
  await workflowExtension(pi as never, {
    loadSdk: async () => ({}) as never,
  });
  const { ctx } = makeFakeCtx({
    cwd,
    hasUI: true,
    projectTrusted: true,
  });
  await pi.emit("session_start", { reason: "startup" }, ctx);
  const build = pi.commands.build;
  assert.ok(build, "/build command registered");
  await build.handler("", ctx);
  const todo = (pi.tools as any).workflow_todo;
  assert.ok(todo, "workflow_todo tool registered");
  await todo.execute(
    "todo-setup",
    { action: "add", text: "probe step" },
    undefined,
    undefined,
    ctx,
  );
  await pi.emit("turn_start", { turnIndex: 1, timestamp: Date.now() }, ctx);
  const cleanup = async () => {
    try {
      await pi.emit("session_shutdown", {}, ctx);
    } catch {
      /* best effort */
    }
    fs.rmSync(root, { recursive: true, force: true });
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previous;
    }
  };
  return { pi, ctx, cleanup };
}

test("todo footer: a bash content patch preserves structuredContent.exit_code", async () => {
  const b = await bootBuildWithTodo();
  try {
    const structuredContent = {
      output: "ok\n",
      truncated: false,
      exit_code: 0,
      wall_time_seconds: 0.1,
    };
    const details = { truncation: { truncated: false } };
    const results = (await b.pi.emit(
      "tool_result",
      {
        toolName: "bash",
        toolCallId: "c1",
        isError: false,
        input: { command: "node --test canonical-document.test.ts" },
        content: [{ type: "text", text: "ok" }],
        structuredContent,
        details,
      },
      b.ctx,
    )) as Array<Record<string, unknown> | undefined>;
    const patch = results.find(
      (entry) => entry && Array.isArray((entry as any).content),
    ) as
      | {
          content: Array<{ type: string; text?: string }>;
          structuredContent?: Record<string, unknown>;
        }
      | undefined;
    assert.ok(patch, "the footer handler must patch the result");
    const text = patch.content
      .map((block) => (block.type === "text" ? String(block.text ?? "") : ""))
      .join("\n");
    assert.match(text, /\[TODO \d+\/1 /, "the footer is still appended");
    assert.deepEqual(
      patch.structuredContent,
      structuredContent,
      "structuredContent (exit_code) must survive the content patch",
    );
  } finally {
    await b.cleanup();
  }
});

test("todo footer: a failed bash result is not patched", async () => {
  const b = await bootBuildWithTodo();
  try {
    const results = (await b.pi.emit(
      "tool_result",
      {
        toolName: "bash",
        toolCallId: "c2",
        isError: true,
        input: { command: "node --test missing.test.ts" },
        content: [{ type: "text", text: "exit 1" }],
        structuredContent: { output: "exit 1", exit_code: 1 },
        details: {},
      },
      b.ctx,
    )) as Array<Record<string, unknown> | undefined>;
    assert.equal(
      results.some(
        (entry) =>
          entry &&
          Array.isArray((entry as any).content) &&
          JSON.stringify((entry as any).content).includes("[TODO "),
      ),
      false,
      "a failed result must not receive the success footer",
    );
  } finally {
    await b.cleanup();
  }
});

test("Build detects a masked PTY failure across edits and preserves shell evidence", async () => {
  const b = await bootBuildWithTodo();
  try {
    const run = async (output: string, id: string) => {
      const structuredContent = { output, exit_code: 0 };
      const results = await b.pi.emit("tool_result", {
        toolName: "bash", toolCallId: id, input: { command: "run " + id },
        content: [{ type: "text", text: output }], isError: false,
        structuredContent, details: {},
      }, b.ctx);
      const patch = results.find((r: any) =>
        r?.content?.some((p: any) => p.text?.includes("[Workflow diagnostic]")),
      ) as any;
      if (patch) assert.deepEqual(patch.structuredContent, structuredContent);
      return patch?.content.at(-1).text ?? "";
    };
    const failure = "exit: 1\nFAIL approval presentation: never appeared within 10s";
    assert.match(await run(failure, "a"), /nonzero exit/);
    await b.pi.emit("tool_result", {
      toolName: "edit", toolCallId: "edit1", input: { path: "driver.ts" },
      content: [{ type: "text", text: "edited" }], isError: false, details: {},
    }, b.ctx);
    await b.pi.emit("turn_start", { turnIndex: 2, timestamp: Date.now() }, b.ctx);
    assert.match(await run(failure.replace("10s", "20s"), "b"), /first missing event/);
    assert.equal(await run(failure, "c"), "");
    assert.match(await run("exit: 1\nPASS status", "d"), /teardown/);
    assert.equal(await run("exit: 0\nPASS approval", "e"), "");
    assert.doesNotMatch(await run(failure, "f"), /Repeated/);
  } finally {
    await b.cleanup();
  }
});
