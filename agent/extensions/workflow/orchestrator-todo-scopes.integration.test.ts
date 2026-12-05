/**
 * Parent vs delegated TODO scopes — real-factory restore.
 *
 * A legacy snapshot kept one `todos` list that mirrored the run rows. Restoring
 * it must populate the delegation list (not the parent's), must not copy
 * cancelled delegation rows into parent work, and must keep the sealed run
 * bytes intact. A v1 `todoScopes` snapshot restores both lists independently.
 */

import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";

import workflowExtension from "./index.ts";
import { fakeSdk, makeFakeCtx, makeFakePi, submitThenFinish, tmpProject } from "./test-support.ts";
import { createOrchestratorRun, setRowDisposition, setRunPhase } from "./orchestrator-run.ts";

interface Booted {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  cleanup(): Promise<void>;
}

async function bootWithEntry(entry: unknown): Promise<Booted> {
  const { root, cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n", "utf8");
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: scopes") });
  await workflowExtension(pi as never, {
    loadSdk: async () => sdk as never,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: true,
    branch: [{ type: "custom", customType: "workflow", data: entry }],
  });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator as { handler: Function }).handler("", made.ctx);
  return {
    pi,
    ctx: made.ctx,
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* best effort */
      }
      fs.rmSync(root, { recursive: true, force: true });
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    },
  };
}

function sealedRun(): ReturnType<typeof createOrchestratorRun> {
  let run = createOrchestratorRun({ title: "scopes", steps: ["one", "two"], now: 1 });
  run = setRowDisposition(run, {
    rowRef: "1",
    kind: "unresolved",
    reason: "cap",
    basis: "manual",
    now: 2,
  });
  run = setRunPhase(run, "incomplete");
  return run;
}

async function todoText(b: Booted): Promise<string> {
  const out = (await b.pi.tools.workflow_todo.execute("t", { action: "list" })) as {
    content: Array<{ text: string }>;
  };
  return out.content.map((entry) => entry.text).join("\n");
}

test("a legacy snapshot keeps delegation rows out of the parent list", async () => {
  const run = sealedRun();
  const legacyTodos = [
    { step: 1, text: "Land the merge", status: "cancelled" },
    { step: 2, text: "Downstream", status: "pending" },
  ];
  const b = await bootWithEntry({
    mode: "orchestrator",
    todos: legacyTodos,
    todoRevision: 2,
    orchestratorRun: run,
  });
  try {
    const text = await todoText(b);
    assert.doesNotMatch(text, /Land the merge/, "cancelled delegation rows are not parent TODOs");
    assert.doesNotMatch(text, /Downstream/, "delegation rows are not parent TODOs");
    // The parent may start ordinary work without touching the sealed run.
    const add = (await b.pi.tools.workflow_todo.execute("a", {
      action: "add",
      text: "Resolve the approved merge here",
    })) as { content: Array<{ text: string }> };
    assert.match(add.content.map((entry) => entry.text).join("\n"), /Resolve the approved merge/);
    const status = (await b.pi.tools.orchestrator_status.execute("s", {})) as {
      content: Array<{ text: string }>;
    };
    assert.match(status.content.map((entry) => entry.text).join("\n"), /incomplete/);
  } finally {
    await b.cleanup();
  }
});

test("a v1 todoScopes snapshot restores both lists independently", async () => {
  const run = sealedRun();
  const b = await bootWithEntry({
    mode: "orchestrator",
    orchestratorRun: run,
    todoScopes: {
      version: 1,
      parent: {
        items: [{ step: 1, text: "Parent task", status: "pending" }],
        revision: 1,
      },
      delegated: {
        runId: run.runId,
        items: [
          { step: 1, text: "Delegated one", status: "cancelled" },
          { step: 2, text: "Delegated two", status: "pending" },
        ],
        revision: 2,
      },
    },
  });
  try {
    const text = await todoText(b);
    assert.match(text, /Parent task/);
    assert.doesNotMatch(text, /Delegated one/);
    assert.doesNotMatch(text, /Delegated two/);
  } finally {
    await b.cleanup();
  }
});

test("a delegated list bound to a different run is refused, not guessed", async () => {
  const run = sealedRun();
  const b = await bootWithEntry({
    mode: "orchestrator",
    orchestratorRun: run,
    todoScopes: {
      version: 1,
      parent: { items: [], revision: 0 },
      delegated: {
        runId: "run-other",
        items: [{ step: 1, text: "Wrong run row", status: "pending" }],
        revision: 1,
      },
    },
  });
  try {
    const text = await todoText(b);
    assert.doesNotMatch(text, /Wrong run row/);
    const status = (await b.pi.tools.orchestrator_status.execute("s", {})) as {
      content: Array<{ text: string }>;
    };
    assert.match(
      status.content.map((entry) => entry.text).join("\n"),
      /does not match the restored run|delegation TODO list/i,
    );
  } finally {
    await b.cleanup();
  }
});
