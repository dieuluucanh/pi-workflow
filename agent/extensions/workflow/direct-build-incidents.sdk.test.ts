/**
 * Direct Build incident regressions — real SDK lifecycle, real tool results.
 *
 * Two attached incidents:
 *   1. 01a27522: an empty restored list, a human prompt naming a plan, a list
 *      published in the same run, and a later human resume. The run must arm,
 *      and every continuation/boundary record must carry the named plan path.
 *   2. 01a2750c: verification obligations were never recognized because the
 *      model wrapped the declared command (`cd ... &&`, pipes, redirects).
 *      Wrapped valid runs must record receipts; failed runs must record failed
 *      receipts; masked pipelines must never pass; setup commands are not
 *      gates; an exhausted recovery stops with `verification-stalled`.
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

function bashPath(p: string): string {
  return p.replace(/\\/g, "/");
}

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

test(
  "incident 01a27522: same-run list publication arms and keeps the named plan across a later resume",
  { timeout: 120_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "fixture-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, "# Plan: fixture\n\n## Steps\n\n1. alpha\n2. beta\n");

    await withEnv(agentDir, sessionDir, async (workflowExtension) => {
      const faux = fauxProvider();
      const modelRuntime = await ModelRuntime.create();
      modelRuntime.registerNativeProvider(faux.provider);
      const call = (name: string, args: Record<string, unknown>) =>
        fauxAssistantMessage([fauxToolCall(name, args as any)]);
      const stop = (text: string) => fauxAssistantMessage(text);
      faux.setResponses([
        // first prompt: publish the list, then stop (boundary should continue)
        call("workflow_todo", {
          action: "update",
          todos: [{ text: "alpha row" }, { text: "beta row" }],
        }),
        stop("list published"),
        // another normal stop, then a genuine pause so the run settles with an
        // open row and a later human resume can re-arm it.
        call("workflow_todo", { action: "pause", text: "waiting for input" }),
        stop("paused"),
        // later resume: finish both rows
        stop("Row one done. [DONE:1]"),
        stop("Row two done. [DONE:2]"),
        stop("all done"),
        stop("noop"),
        stop("noop"),
      ]);

      const sessionManager = SessionManager.inMemory(cwd);
      sessionManager.appendCustomEntry("workflow", {
        mode: "build",
        enabled: false,
        executing: true,
        todos: [],
        todoRevision: 0,
        planFile: null,
      });
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir,
        extensionFactories: [
          (pi) =>
            workflowExtension(pi as never, { isTerminalHost: () => false }),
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
        tools: ["read", "write", "bash", "workflow_todo"],
      });

      try {
        await session.bindExtensions({ mode: "print" });
        await session.prompt(
          `${planPath}\npls examine current status and continue working on this plan`,
        );
        let branch = session.sessionManager.getBranch() as any[];
        const firstContinuation = entriesOfType(
          branch,
          "workflow-build-continuation",
        );
        assert.ok(
          firstContinuation.length >= 1,
          "the same-run list publication armed continuation",
        );
        assert.equal(
          firstContinuation[0]?.data?.planPath,
          planPath,
          "the continuation entry carries the prompt-named plan path",
        );
        const firstBoundary = entriesOfType(branch, "workflow-build-boundary").find(
          (entry: any) => entry.data?.phase === "boundary",
        );
        assert.equal(
          firstBoundary?.data?.plan,
          planPath,
          "the boundary diagnostic carries the plan path (not null)",
        );

        await session.prompt("pls continue where you left off");
        branch = session.sessionManager.getBranch() as any[];
        const continuations = entriesOfType(
          branch,
          "workflow-build-continuation",
        );
        assert.ok(
          continuations.length >= 2,
          "the later human resume re-armed continuation",
        );
        assert.equal(
          continuations[continuations.length - 1]?.data?.planPath,
          planPath,
          "the later resume keeps the original plan path",
        );
        const boundaries = entriesOfType(
          branch,
          "workflow-build-boundary",
        ).filter((entry: any) => entry.data?.phase === "boundary");
        assert.ok(
          boundaries.some((entry: any) => entry.data?.decision === "continue"),
          "the boundary continued on the named plan",
        );
        assert.ok(
          boundaries.every((entry: any) => entry.data?.plan === planPath),
          "every boundary record carries the plan path",
        );
      } finally {
        session.dispose();
      }
    });
  },
);

test(
  "incident 01a2750c: wrapped verification runs record receipts; masked failures never pass; setup is not a gate",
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
        "# Plan: fixture",
        "",
        "## Steps",
        "",
        "1. alpha",
        "",
        "## Verification",
        "",
        "```bash",
        "mkdir -p .pi/tmp-fixture",
        "cp a.txt b.txt",
        "node check.mjs",
        "node fail.mjs",
        "```",
        "",
        "`node check.mjs` and `node fail.mjs` may write settings: run them only with disposable policy settings.",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(cwd, "check.mjs"), "process.exit(0);\n");
    fs.writeFileSync(path.join(cwd, "fail.mjs"), "console.error('boom'); process.exit(1);\n");
    const disposable = bashPath(path.join(root, "disposable-agent"));
    fs.mkdirSync(disposable, { recursive: true });

    await withEnv(agentDir, sessionDir, async (workflowExtension) => {
      const faux = fauxProvider();
      const modelRuntime = await ModelRuntime.create();
      modelRuntime.registerNativeProvider(faux.provider);
      const call = (name: string, args: Record<string, unknown>) =>
        fauxAssistantMessage([fauxToolCall(name, args as any)]);
      const stop = (text: string) => fauxAssistantMessage(text);
      const envPrefix = `PI_CODING_AGENT_DIR=${disposable}`;
      faux.setResponses([
        call("workflow_todo", { action: "done", step: 1 }),
        // wrapped valid pass
        call("bash", {
          command: `cd ${bashPath(cwd)} && ${envPrefix} node check.mjs`,
        }),
        // masked failure (pipeline exit 0) — must never pass
        call("bash", {
          command: `${envPrefix} node fail.mjs 2>&1 | tail -1`,
        }),
        // exact failure — must record a failed receipt
        call("bash", { command: `${envPrefix} node fail.mjs` }),
        stop("checks attempted"),
        stop("noop"),
        stop("noop"),
        stop("noop"),
        stop("noop"),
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
          (pi) =>
            workflowExtension(pi as never, { isTerminalHost: () => false }),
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
        tools: ["read", "write", "bash", "workflow_todo"],
      });

      try {
        await session.bindExtensions({ mode: "print" });
        await session.prompt("continue the current TODO list");
        const branch = session.sessionManager.getBranch() as any[];
        const receipts = entriesOfType(
          branch,
          "workflow-build-verification-receipt",
        );
        assert.ok(
          receipts.some(
            (entry: any) =>
              entry.data?.exitCode === 0 &&
              entry.data?.passed === true &&
              entry.data?.masked === undefined &&
              entry.data?.blocked === undefined,
          ),
          "the wrapped exact check recorded a passing receipt",
        );
        assert.ok(
          receipts.some(
            (entry: any) =>
              entry.data?.exitCode === 1 && entry.data?.passed === false,
          ),
          "the failed exact check recorded a failed receipt",
        );
        assert.ok(
          !receipts.some(
            (entry: any) =>
              entry.data?.exitCode === 0 &&
              entry.data?.passed === true &&
              entry.data?.masked === true,
          ),
          "the masked pipeline never recorded a pass",
        );
        const drafts = branch.filter(
          (entry: any) =>
            entry.type === "custom_message" &&
            entry.customType === "workflow-build-continue",
        );
        assert.ok(drafts.length >= 1, "a continuation draft was produced");
        const draftText = drafts.map((entry: any) => String(entry.content)).join("\n");
        assert.match(
          draftText,
          /node fail\.mjs/,
          "the draft names the still-open failed obligation",
        );
        assert.ok(
          !draftText.includes("mkdir -p"),
          "setup commands are not listed as verification obligations",
        );
      } finally {
        session.dispose();
      }
    });
  },
);

test(
  "incident 01a2750c: a shell-mediated documentation write stales a passing receipt",
  { timeout: 120_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "fixture-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(
      planPath,
      "# Plan: fixture\n\n## Verification\n\n```bash\nnode check.mjs\n```\n",
    );
    fs.writeFileSync(path.join(cwd, "check.mjs"), "process.exit(0);\n");
    fs.mkdirSync(path.join(cwd, "docs"), { recursive: true });

    await withEnv(agentDir, sessionDir, async (workflowExtension) => {
      const faux = fauxProvider();
      const modelRuntime = await ModelRuntime.create();
      modelRuntime.registerNativeProvider(faux.provider);
      const call = (name: string, args: Record<string, unknown>) =>
        fauxAssistantMessage([fauxToolCall(name, args as any)]);
      const stop = (text: string) => fauxAssistantMessage(text);
      faux.setResponses([
        call("workflow_todo", { action: "done", step: 1 }),
        call("bash", { command: "node check.mjs" }),
        call("bash", { command: "echo note >> docs/note.md" }),
        stop("checks attempted"),
        stop("noop"),
        stop("noop"),
        stop("noop"),
        stop("noop"),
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
          (pi) =>
            workflowExtension(pi as never, { isTerminalHost: () => false }),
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
        tools: ["read", "write", "bash", "workflow_todo"],
      });

      try {
        await session.bindExtensions({ mode: "print" });
        await session.prompt("continue the current TODO list");
        const branch = session.sessionManager.getBranch() as any[];
        const receipts = entriesOfType(
          branch,
          "workflow-build-verification-receipt",
        );
        assert.ok(
          receipts.some(
            (entry: any) =>
              entry.data?.exitCode === 0 && entry.data?.passed === true,
          ),
          "the exact check recorded a passing receipt",
        );
        const boundaries = entriesOfType(
          branch,
          "workflow-build-boundary",
        ).filter((entry: any) => entry.data?.phase === "boundary");
        assert.ok(
          boundaries.some(
            (entry: any) =>
              Array.isArray(entry.data?.openIds) &&
              entry.data.openIds.includes("v1") &&
              Array.isArray(entry.data?.passedIds) &&
              !entry.data.passedIds.includes("v1"),
          ),
          "the shell-mediated docs write staled the passing receipt",
        );
      } finally {
        session.dispose();
      }
    });
  },
);
