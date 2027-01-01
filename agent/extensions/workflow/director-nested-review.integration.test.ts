/**
 * Registered Director tool boundary: both Director dispatch paths forward the
 * live root provider surface into the isolated child runtime.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import workflowExtension from "./index.ts";
import {
  makeFakeCtx,
  makeFakePi,
  fakeSdk,
  supportedParentToolSurface,
} from "./test-support.ts";
import { planHash } from "./utils.ts";
import { createDirectorRun } from "./director-run.ts";
import { reduceDirectorSupervisor } from "./director-supervisor.ts";
import { createDirectorChildController } from "./director-child-controller.ts";

interface FakeProviderRuntime {
  ids: string[];
  configs: Map<string, unknown>;
  natives: Map<string, unknown>;
  registerProvider(id: string, config: unknown): void;
  registerNativeProvider(provider: Record<string, unknown>): void;
  getRegisteredProviderIds(): string[];
  getRegisteredProviderConfig(id: string): unknown;
  getRegisteredNativeProvider(id: string): unknown;
  hasConfiguredAuth(id: string): boolean;
  checkAuth(id: string): unknown;
}

function makeRuntime(): FakeProviderRuntime {
  const runtime: FakeProviderRuntime = {
    ids: [],
    configs: new Map(),
    natives: new Map(),
    registerProvider(id, config) {
      if (!runtime.ids.includes(id)) runtime.ids.push(id);
      runtime.configs.set(id, config);
    },
    registerNativeProvider(provider) {
      const id = String(provider.id ?? "");
      if (id && !runtime.ids.includes(id)) runtime.ids.push(id);
      if (id) runtime.natives.set(id, provider);
    },
    getRegisteredProviderIds: () => [...runtime.ids],
    getRegisteredProviderConfig: (id) => runtime.configs.get(id),
    getRegisteredNativeProvider: (id) => runtime.natives.get(id),
    hasConfiguredAuth: (id) => runtime.ids.includes(id),
    checkAuth: (id) => (runtime.ids.includes(id) ? { token: "dummy" } : undefined),
  };
  return runtime;
}

const ROOT_PROVIDER = "opencode-go";
const ROOT_NATIVE = { id: ROOT_PROVIDER, marker: "root-extension-provider" };

function fixture(options: { rowStatus: "pending" | "approved" | "plan_ready_failed" }) {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "wf-nested-review-int-")),
  );
  const cwd = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(path.join(cwd, ".pi", "plans"), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd,
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.com",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.com",
      },
    });
  git(["init", "-q"]);
  fs.writeFileSync(path.join(cwd, "README.md"), "# fixture\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "baseline"]);

  const roadmapPath = path.join(
    cwd,
    ".pi",
    "plans",
    "2026-12-28-0100-fixture-director-roadmap.md",
  );
  const roadmap = "# Roadmap\n\n### M1 — one\n\nDo one thing.\n";
  fs.writeFileSync(roadmapPath, roadmap, "utf8");
  const planPath = path.join(
    cwd,
    ".pi",
    "plans",
    "2026-12-28-0101-fixture-plan.md",
  );
  const plan = "# Plan: fixture\n\n## Steps\n\n1. Do the thing.\n";
  fs.writeFileSync(planPath, plan, "utf8");

  const run = {
    version: 2,
    runId: "director-fixture",
    roadmapPath,
    roadmapHash: planHash(roadmap),
    gate: "roadmap",
    phase: "running",
    reviewRequired: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    rows: [
      {
        ref: "1",
        text: "M1 — one",
        status:
          options.rowStatus === "plan_ready_failed"
            ? "plan_ready"
            : options.rowStatus,
        ...(options.rowStatus === "approved"
          ? {
              planPath,
              planHash: planHash(plan),
              planHashBody: planHash(plan),
              reviewVerdict: "approved",
            }
          : options.rowStatus === "plan_ready_failed"
            ? {
                planPath,
                planHash: planHash(plan),
                planHashBody: planHash(plan),
                reviewVerdict: "failed",
                reviewRetries: 0,
                review: {
                  verdict: "failed",
                  source: "handoff",
                  at: Date.now(),
                  modelLabel: "opencode-go/muse-spark-1.2-contributor",
                  failure: {
                    kind: "bootstrap",
                    reason: "reviewer model not in the model registry",
                    at: Date.now(),
                  },
                },
              }
            : {}),
        plannerAttempts: options.rowStatus === "approved" ? 1 : 0,
        orchestratorAttempts: 0,
        feedbackRounds: 0,
        questions: 0,
        attempts: [],
      },
    ],
  };
  const branch = [
    {
      type: "custom",
      customType: "workflow",
      id: "seed-workflow",
      data: {
        mode: "director",
        enabled: false,
        executing: false,
        directorIntent: false,
        directorRun: run,
      },
    },
  ];
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const made = makeFakeCtx({
    cwd,
    hasUI: true,
    mode: "tui",
    branch,
    sessionId: "director-root",
  });
  const rootSurface = {
    getRegisteredProviderIds: () => [ROOT_PROVIDER],
    getRegisteredProviderConfig: () => undefined,
    getRegisteredNativeProvider: (id: string) =>
      id === ROOT_PROVIDER ? ROOT_NATIVE : undefined,
  };
  (made.ctx as Record<string, unknown>).modelRegistry = {
    ...rootSurface,
    find: (provider: string, id: string) =>
      provider === ROOT_PROVIDER ? { provider, id } : undefined,
    current: () => ({ provider: ROOT_PROVIDER, id: "muse-spark-1.2-contributor", thinking: "low" }),
  };

  const runtimes: FakeProviderRuntime[] = [];
  const { sdk, capture } = fakeSdk({});
  (sdk as { ModelRuntime: { create: () => Promise<unknown> } }).ModelRuntime.create =
    async () => {
      const rt = makeRuntime();
      runtimes.push(rt);
      return rt;
    };
  const originalCreate = (sdk as { createAgentSession: (o: any) => Promise<any> }).createAgentSession;
  (sdk as { createAgentSession: (o: any) => Promise<any> }).createAgentSession =
    async (opts: any) => {
      const created = await originalCreate(opts);
      // The real extension loader registers the workflow tools; the fake SDK
      // reports the exact requested allowlist so the child bootstrap admits.
      capture.activeTools = [...(opts.tools ?? [])];
      const session = created.session as Record<string, unknown>;
      session.prompt = (text: string) => {
        capture.prompts.push(String(text));
        return new Promise<void>(() => {});
      };
      session.getCallableToolNames = () => [...capture.activeTools];
      session.getAllTools = () =>
        capture.activeTools.map((name) => ({
          name,
          description: name,
          parameters: {},
          exposure: "direct",
          sourceInfo: { path: "builtin", source: "builtin", scope: "user" },
        }));
      return {
        ...created,
        extensionsResult: {
          extensions: [{ path: path.join(import.meta.dirname, "index.ts") }],
        },
      };
    };
  return {
    pi,
    ctx: made.ctx,
    cwd,
    agentDir,
    root,
    runtimes,
    capture,
    sdk,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

async function callTool(
  fx: ReturnType<typeof fixture>,
  name: string,
  params: Record<string, unknown> = {},
) {
  await workflowExtension(fx.pi as never, {
    parentToolSurface: supportedParentToolSurface() as never,
    loadSdk: async () => fx.sdk as never,
    directorContinuity: { delayMs: 5 },
  });
  await fx.pi.emit("session_start", { reason: "startup" }, fx.ctx);
  const tool = fx.pi.tools[name];
  assert.ok(tool, `${name} registered`);
  const result = (await tool.execute(
    `call-${name}`,
    params,
    undefined,
    undefined,
    fx.ctx,
  )) as { content: Array<{ text?: string }>; details?: Record<string, unknown> };
  return {
    text: result.content.map((b) => b.text ?? "").join("\n"),
    code: result.details?.code,
  };
}

test("registered director_dispatch forwards root provider registrations to the Planner child", async () => {
  const fx = fixture({ rowStatus: "pending" });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = fx.agentDir;
  try {
    const result = await callTool(fx, "director_dispatch");
    assert.equal(result.code, undefined, result.text);
    assert.ok(fx.runtimes.length >= 1, "a child ModelRuntime was created");
    const childRuntime = fx.runtimes[0]!;
    assert.deepEqual(childRuntime.getRegisteredProviderIds(), [ROOT_PROVIDER]);
    assert.deepEqual(
      childRuntime.getRegisteredNativeProvider(ROOT_PROVIDER),
      ROOT_NATIVE,
    );
    assert.ok(fx.capture.prompts.length >= 1, "the Planner was prompted once");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fx.cleanup();
  }
});

test("registered director_approve forwards root provider registrations to the Orchestrator child", async () => {
  const fx = fixture({ rowStatus: "approved" });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = fx.agentDir;
  try {
    const result = await callTool(fx, "director_approve");
    assert.equal(result.code, undefined, result.text);
    assert.ok(fx.runtimes.length >= 1, "an Orchestrator ModelRuntime was created");
    const childRuntime = fx.runtimes[0]!;
    assert.deepEqual(childRuntime.getRegisteredProviderIds(), [ROOT_PROVIDER]);
    assert.deepEqual(
      childRuntime.getRegisteredNativeProvider(ROOT_PROVIDER),
      ROOT_NATIVE,
    );
    assert.ok(fx.capture.prompts.length >= 1, "the Orchestrator was prompted once");
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fx.cleanup();
  }
});

function latestRootRun(fx: ReturnType<typeof fixture>) {
  for (let i = fx.pi.entries.length - 1; i >= 0; i -= 1) {
    const data = fx.pi.entries[i]?.data as
      | { directorRun?: { rows?: Array<Record<string, unknown>> } }
      | undefined;
    if (data?.directorRun) return data.directorRun;
  }
  return undefined;
}

test("cold exact-plan re-review routes the bound file through /review and charges one retry", async () => {
  const fx = fixture({ rowStatus: "plan_ready_failed" });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = fx.agentDir;
  try {
    const result = await callTool(fx, "director_resume", {});
    assert.equal(result.code, undefined, result.text);
    assert.ok(fx.capture.prompts.length >= 1, "the fresh Planner was prompted");
    const prompt = fx.capture.prompts.at(-1) ?? "";
    assert.match(prompt, /^\/review\s+/);
    assert.ok(prompt.includes(path.join(fx.cwd, ".pi", "plans", "2026-12-28-0101-fixture-plan.md")));
    const run = latestRootRun(fx);
    const row = run?.rows?.[0];
    assert.equal(row?.status, "planner");
    assert.equal(row?.plannerAttempts, 1);
    assert.equal(row?.reviewRetries, 1);
    assert.equal(row?.feedbackRounds, 0);
    assert.equal(row?.planPath, path.join(fx.cwd, ".pi", "plans", "2026-12-28-0101-fixture-plan.md"));
    // The plan body bytes were preserved until an explicit revision request.
    assert.equal(
      fs.readFileSync(String(row?.planPath), "utf8"),
      "# Plan: fixture\n\n## Steps\n\n1. Do the thing.\n",
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fx.cleanup();
  }
});

test("Supervisor exact-plan re-review transition preserves the plan and consumes a plan decision", () => {
  const run = createDirectorRun({
    runId: "r1",
    roadmapPath: "/p/roadmap.md",
    roadmapHash: "rh",
    gate: "roadmap",
  });
  run.rows.push({
    ref: "1",
    text: "One",
    status: "plan_ready",
    planPath: "/p/plan.md",
    planHash: "whole",
    planHashBody: "body",
    reviewVerdict: "failed",
    reviewRetries: 1,
    reviewAttempts: 0,
    plannerAttempts: 1,
    orchestratorAttempts: 0,
    feedbackRounds: 2,
    questions: 0,
    attempts: [],
    previousPlan: undefined as never,
  });
  const record = {
    version: 1 as const,
    revision: 0,
    run,
    pendingDecision: {
      id: "d1",
      ref: "1",
      kind: "review_failure" as const,
      responses: ["re-review", "retry", "revise", "skip"],
      delivery: { attempts: 0, state: "pending" as const },
      createdAt: 1,
    },
  };
  const applied = reduceDirectorSupervisor(record as never, {
    type: "plan_re_review_readmitted",
    ref: "1",
    decisionId: "d1",
    response: "re-review",
    decisionActor: "model",
    at: 2,
  } as never);
  assert.equal(applied.ok, true);
  if (!applied.ok) return;
  assert.equal(applied.record.pendingDecision, undefined);
  const row = applied.record.run.rows[0]!;
  assert.equal(row.planPath, "/p/plan.md");
  assert.equal(row.planHash, "whole");
  assert.equal(row.planHashBody, "body");
  assert.equal(row.reviewVerdict, "failed");
  assert.equal(row.reviewRetries, 1);
  assert.equal(row.feedbackRounds, 2);
  assert.equal(row.previousPlan?.path, "/p/plan.md");

  const controller = createDirectorChildController();
  controller.begin("planner", "1");
  controller.markStarted();
  controller.markPlanReady("whole");
  assert.equal(controller.reviewRetry().ok, true);
  assert.equal(controller.state().feedbackRounds, 0);
  assert.equal(controller.state().reviewRetries, 1);
});
