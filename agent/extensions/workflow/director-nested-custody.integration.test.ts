/**
 * Director nested custody / settlement — integration fixture.
 *
 * The real failure this pins: a Director root inspected the ROOT instance's
 * `orchestratorRun` closure to decide whether its retained Orchestrator child
 * was still waiting on nested Build work. The child is a SECOND real Workflow
 * factory call with its own closure, so the root never saw the run and failed
 * the milestone, then released custody while the nested Builder kept writing.
 *
 * This harness boots the real `workflowExtension` factory separately for the
 * root and for every in-process child. The SDK boundary is a controllable
 * double (model/provider, message scheduling, manager storage), but the role
 * composition, ledger encoding, native tools, settlement and teardown code are
 * the production modules. It is NOT the live SDK/Terminal smoke.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import workflowExtension from "./index.ts";
import { createOrchestratorBuildChild } from "./orchestrator-child-session.ts";
import {
  buildWorkflowReport,
  WORKFLOW_QUESTION_ENTRY,
  WORKFLOW_REPORT_ENTRY,
} from "./director-protocol.ts";
import { readNewestTurnBinding } from "./session-lineage.ts";
import {
  attachNestedRunReader,
  readNestedRunLease,
  revokeNestedRunPort,
} from "./director-nested-run-port.ts";
import { exactArtifactHash, planHash, splitReviewerAppendix } from "./utils.ts";
import { logicalIndexFingerprint } from "./git-preflight.ts";
import {
  makeFakeCtx,
  makeFakeOrchestratorChildFactory,
  makeFakePi,
  supportedParentToolSurface,
} from "./test-support.ts";
import { createDirectorDelegation } from "./director-delegation.ts";
import {
  createDirectorProjectRecord,
  createGoalRevision,
  milestoneIdentity,
} from "./director-project.ts";
import { createRoadmapLog } from "./director-roadmap.ts";
import {
  createResearchRegistry,
  recordResearchSource,
} from "./research-evidence.ts";

// ── Controllable multi-session SDK double ─────────────────────────────

interface HostedChild {
  sessionId: string;
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  entries: Array<Record<string, unknown>>;
  leafId?: string;
  listeners: Set<(event: unknown) => void>;
  raw: Record<string, unknown>;
  selfPath: string;
  /**
   * How the hosted double reports the end of a prompt:
   * - `auto` (default): emit `agent_settled` as soon as the script returns.
   * - `manual`: hold it until the test calls `settle(child)`.
   * - `suppress`: never emit it (a dropped settle).
   * - `aborted`: emit an aborted settle payload.
   */
  settleMode: "auto" | "manual" | "suppress" | "aborted";
  /** Emit the held settle (manual mode) with the current mode's payload. */
  settle(): void;
  /** Model each prompt request started on (provider request-level evidence). */
  requestedToolCalls: string[];
  requestModels: Array<{
    provider: string;
    id: string;
    thinking?: string;
    text: string;
  }>;
  /** Model switches requested through the wrapped session / child pi. */
  modelSwitches: Array<{
    provider: string;
    id: string;
    thinking?: string;
  }>;
}

interface HostedSdk {
  sdk: {
    ModelRuntime: { create: () => Promise<unknown> };
    DefaultResourceLoader: new (options: Record<string, unknown>) => {
      reload?: () => Promise<void>;
    };
    SessionManager: {
      inMemory: (cwd: string, options?: { id?: string }) => unknown;
    };
    SettingsManager: { inMemory: () => unknown };
    createAgentSession: (options: Record<string, unknown>) => Promise<{
      session?: unknown;
      extensionsResult?: unknown;
    }>;
  };
  /** Every child created through the double, in creation order. */
  children: HostedChild[];
  /** Per-session script run on `prompt()`; may be async. */
  script: (child: HostedChild, text: string) => Promise<void> | void;
  /** Resolve the test's created children by session id. */
  byId(sessionId: string): HostedChild | undefined;
  /** Resolve once no hosted child prompt/script is in flight. */
  waitUntilIdle(): Promise<void>;
}

function entryList(
  entries: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return entries;
}

/** One live manager: its entries are the same array the child branch reads. */
function createPassiveManager(
  sessionId: string,
  sessionFile?: string,
): Record<string, unknown> {
  const entries: Array<Record<string, unknown>> = [];
  const manager: Record<string, unknown> = {
    __entries: entries,
    getSessionId: () => sessionId,
    getBranch: () => entries,
    getLeafId: () => entries.at(-1)?.id,
    appendCustomEntry(customType: string, data?: unknown) {
      const id = `e-${entries.length + 1}`;
      entries.push({ type: "custom", customType, data, id });
      return id;
    },
    appendSessionInfo: () => "info",
    getSessionFile: () => sessionFile,
    buildContextEntries: () => entries,
    getLeafEntry: () => entries.at(-1),
  };
  return manager;
}

/**
 * Build a fake SDK that hosts REAL Workflow factory calls. The manager handed
 * to `createAgentSession` is the one the caller already populated (lineage
 * written by `createWorkflowChild`), so the child extension's session_start
 * reads the same immutable lineage the production child would.
 */
function makeHostedSdk(input: {
  agentDir: string;
  cwd: string;
  selfPath: string;
  parentToolSurface: unknown;
  script: (child: HostedChild, text: string) => Promise<void> | void;
  /** Optional Build-child transport for the hosted Orchestrator's rows. */
  createOrchestratorChild?: (childInput: unknown) => Promise<unknown>;
  /** Optional durable session-file binding for warm/saved recovery fixtures. */
  sessionFileFor?: (sessionId: string) => string;
}): HostedSdk {
  const children: HostedChild[] = [];
  let counter = 0;
  let inFlight = 0;
  const idleWaiters: Array<() => void> = [];
  const promoteIdle = (): void => {
    if (inFlight !== 0) return;
    for (const waiter of idleWaiters.splice(0)) waiter();
  };

  const createRawSession = (
    child: HostedChild,
  ): Record<string, unknown> => {
    let streaming = false;
    let disposed = false;
    const currentModel = () => child.pi.getCurrentModel?.();
    const raw: Record<string, unknown> = {
      isStreaming: false,
      get model() {
        const model = currentModel();
        return model ? { ...model } : undefined;
      },
      get thinkingLevel() {
        return child.pi.getThinkingLevel?.() ?? "medium";
      },
      modelRuntime: {
        getModel: (provider: string, id: string) => ({ provider, id }),
      },
      setModel: async (model: { provider?: string; id?: string }) => {
        if (!model?.provider || !model?.id) return;
        child.modelSwitches.push({
          provider: model.provider,
          id: model.id,
        });
        child.pi.setModel({ provider: model.provider, id: model.id });
      },
      setThinkingLevel: (level: string) => {
        child.pi.setThinkingLevel?.(level);
      },
      subscribe(listener: (event: unknown) => void) {
        child.listeners.add(listener);
        return () => child.listeners.delete(listener);
      },
      async prompt(text: string) {
        if (disposed) return;
        const requested = currentModel();
        if (requested) {
          child.requestModels.push({
            provider: requested.provider,
            id: requested.id,
            ...(requested.thinking ? { thinking: requested.thinking } : {}),
            text,
          });
        }
        streaming = true;
        raw.isStreaming = true;
        inFlight += 1;
        try {
          await input.script(child, text);
        } finally {
          streaming = false;
          raw.isStreaming = false;
          inFlight -= 1;
          const emitSettle = (): void => {
            for (const listener of [...child.listeners]) {
              try {
                listener(
                  child.settleMode === "aborted"
                    ? { type: "agent_settled", aborted: true }
                    : { type: "agent_settled" },
                );
              } catch {
                /* listener failures are the host's concern */
              }
            }
          };
          if (child.settleMode === "auto" || child.settleMode === "aborted") {
            emitSettle();
          }
          promoteIdle();
        }
      },
      async followUp(text: string) {
        await (raw.prompt as (value: string) => Promise<void>)(text);
      },
      async abort() {
        streaming = false;
        raw.isStreaming = false;
      },
      get isStreamingFlag() {
        return streaming;
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        child.listeners.clear();
      },
      getActiveToolNames() {
        return child.pi.getActiveTools();
      },
      getCallableToolNames() {
        return [
          ...new Set([...child.pi.getActiveTools(), ...Object.keys(child.pi.tools)]),
        ];
      },
      getAllTools() {
        return [];
      },
      async bindExtensions() {
        /* the child extension is already instantiated by this double */
      },
    };
    return raw;
  };

  const sdk = {
    ModelRuntime: { create: async () => ({}) },
    DefaultResourceLoader: class {
      async reload() {}
    },
    SessionManager: {
      create: (
        _cwd: string,
        _sessionsDir?: string,
        options?: { id?: string; parentSession?: string },
      ) => {
        const id = options?.id ?? `hosted-${++counter}`;
        return createPassiveManager(id, input.sessionFileFor?.(id));
      },
      inMemory: (_cwd: string, options?: { id?: string }) => {
        const id = options?.id ?? `hosted-${++counter}`;
        return createPassiveManager(id, input.sessionFileFor?.(id));
      },
    },
    SettingsManager: { inMemory: () => ({}) },
    async createAgentSession(options: Record<string, unknown>) {
      const manager = options.sessionManager as {
        getSessionId?: () => string;
        getBranch?: () => Array<Record<string, unknown>>;
        getLeafId?: () => string | undefined;
        appendCustomEntry?: (type: string, data?: unknown) => string;
        getSessionFile?: () => string | undefined;
        appendSessionInfo?: (name: string) => string;
      };
      const sessionId =
        typeof manager.getSessionId === "function"
          ? String(manager.getSessionId())
          : `hosted-${++counter}`;
      const entries = entryList(
        (typeof manager.getBranch === "function"
          ? manager.getBranch()
          : []) as Array<Record<string, unknown>>,
      );
      const launchModel = options.model as
        | { provider?: string; id?: string; thinking?: string }
        | undefined;
      const pi = makeFakePi({
        activeTools: Array.isArray(options.tools)
          ? (options.tools as string[])
          : undefined,
        ...(launchModel?.provider && launchModel?.id
          ? {
              model: {
                provider: launchModel.provider,
                id: launchModel.id,
                ...(launchModel.thinking
                  ? { thinking: launchModel.thinking }
                  : {}),
              },
            }
          : {}),
        ...(typeof options.thinkingLevel === "string"
          ? { thinkingLevel: options.thinkingLevel }
          : {}),
      });
      const made = makeFakeCtx({
        cwd: input.cwd,
        hasUI: false,
        mode: "rpc",
        branch: entries,
        sessionId,
      });
      // Keep the SAME manager the caller created: the nested-run lease is
      // stamped on it, so the child extension must see it here.
      (made.ctx as Record<string, unknown>).sessionManager = manager;

      const child: HostedChild = {
        sessionId,
        pi,
        ctx: made.ctx,
        entries,
        leafId: entries.at(-1)?.id as string | undefined,
        listeners: new Set(),
        raw: {},
        selfPath: input.selfPath,
        settleMode: "auto",
        requestedToolCalls: [],
        requestModels: [],
        modelSwitches: [],
        settle() {
          for (const listener of [...child.listeners]) {
            try {
              listener({ type: "agent_settled" });
            } catch {
              /* listener failures are the host's concern */
            }
          }
        },
      };
      children.push(child);
      const raw = createRawSession(child);
      child.raw = raw;

      // Boot the REAL extension factory for this child instance.
      await workflowExtension(pi as never, {
        parentToolSurface: input.parentToolSurface as never,
        isTerminalHost: () => true,
        plannotatorRequestTimeoutMs: 20,
        plannotatorRecoveryTimeoutMs: 20,
        loadSdk: async () => sdk as never,
        createOrchestratorChild: ((childInput: Parameters<
          typeof createOrchestratorBuildChild
        >[0]) =>
          input.createOrchestratorChild
            ? input.createOrchestratorChild(childInput)
            : createOrchestratorBuildChild({
                ...childInput,
                loadSdk: async () => sdk as never,
              })) as never,
        selfExtensionPath: input.selfPath,
      });
      await pi.emit("session_start", { reason: "startup" }, made.ctx);

      return {
        session: raw,
        extensionsResult: { extensions: [{ path: input.selfPath }] },
      };
    },
  };

  return {
    sdk,
    children,
    script: input.script,
    byId(sessionId) {
      return children.find((child) => child.sessionId === sessionId);
    },
    waitUntilIdle() {
      if (inFlight === 0) return Promise.resolve();
      return new Promise<void>((resolve) => idleWaiters.push(resolve));
    },
  };
}

// ── Root fixture ───────────────────────────────────────────────────────

interface DirectorRoot {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  made: ReturnType<typeof makeFakeCtx>;
  cwd: string;
  agentDir: string;
  roadmapPath: string;
  planPath: string;
  run: Record<string, unknown>;
  hosted: HostedSdk;
  cleanup(): void;
}

function git(cwd: string, args: string[]): void {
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
}

function writeDirectorRootFixture(input: {
  script: (child: HostedChild, text: string) => Promise<void> | void;
  row?: Record<string, unknown>;
  piOptions?: Parameters<typeof makeFakePi>[0];
  createOrchestratorChild?: (childInput: unknown) => Promise<unknown>;
  /** Durable delegation seeded exactly as a resumed approval would hold it. */
  delegation?: Record<string, unknown> | null;
  /** Give hosted children real disposable session-file paths. */
  fileBackedSessions?: boolean;
  /** Run phase used to exercise lifecycle-independent containment. */
  phase?: string;
}): DirectorRoot {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-nested-custody-"));
  const cwd = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(path.join(cwd, ".pi", "plans"), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  git(cwd, ["init", "-q"]);
  fs.writeFileSync(path.join(cwd, "README.md"), "# fixture\n", "utf8");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", "baseline"]);

  const roadmapPath = path.join(
    cwd,
    ".pi",
    "plans",
    "2026-12-09-1400-fixture-director-roadmap.md",
  );
  const roadmap = ["# Roadmap", "", "## Milestones", "", "### M1 — one", "", "Quoted milestone one.", ""].join("\n");
  fs.writeFileSync(roadmapPath, roadmap, "utf8");

  const planPath = path.join(
    cwd,
    ".pi",
    "plans",
    "2026-12-09-1400-f0-foundation.md",
  );
  const plan = ["# Plan: fixture", "", "## Steps", "", "1. Do the thing.", ""].join("\n");
  fs.writeFileSync(planPath, plan, "utf8");

  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({
    activeTools: ["read", "write", "edit", "bash"],
    ...input.piOptions,
  });
  const made = makeFakeCtx({
    cwd,
    hasUI: true,
    mode: "tui",
    branch: [],
    sessionId: "director-root",
  });
  (made.ctx as Record<string, unknown>).modelRegistry = {
    find: (provider: string, id: string) => ({ provider, id }),
    current: () => ({ provider: "fixture", id: "model", thinking: "high" }),
  };

  const run = {
    version: 2,
    runId: "director-fixture",
    roadmapPath,
    roadmapHash: planHash(roadmap),
    gate: "roadmap",
    phase: input.phase ?? "running",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    rows: [
      {
        ref: "1",
        text: "M1 — one",
        status: "plan_ready",
        planPath,
        planHash: planHash(plan),
        planHashBody: planHash(plan),
        reviewVerdict: "approved",
        plannerAttempts: 1,
        orchestratorAttempts: 0,
        feedbackRounds: 0,
        questions: 0,
        attempts: [
          {
            attemptId: "1-planner-1",
            role: "planner",
            turnToken: "1-planner-1.1",
            revision: 0,
            outcome: "reported",
            at: Date.now(),
          },
        ],
        currentAttemptId: "1-planner-1",
        currentTurnToken: "1-planner-1.1",
        ...input.row,
      },
    ],
  };

  // Seed the durable Director entry exactly as a resumed session would hold it.
  const branch: Array<Record<string, unknown>> = [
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
        ...(input.delegation === undefined
          ? {}
          : { directorDelegation: input.delegation }),
      },
    },
  ];
  made.ctx.sessionManager.getBranch = () => branch;
  made.ctx.sessionManager.buildContextEntries = () => branch;
  made.ctx.sessionManager.getLeafEntry = () => branch.at(-1);

  const hosted = makeHostedSdk({
    agentDir,
    cwd,
    selfPath: path.join(import.meta.dirname, "index.ts"),
    parentToolSurface: supportedParentToolSurface(),
    script: input.script,
    ...(input.fileBackedSessions
      ? {
          sessionFileFor: (sessionId: string) =>
            path.join(agentDir, "sessions", `${sessionId}.jsonl`),
        }
      : {}),
    ...(input.createOrchestratorChild === undefined
      ? {}
      : { createOrchestratorChild: input.createOrchestratorChild }),
  });

  return {
    pi,
    ctx: made.ctx,
    made,
    cwd,
    agentDir,
    roadmapPath,
    planPath,
    run,
    hosted,
    cleanup() {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

async function bootRoot(
  fixture: DirectorRoot,
  options?: {
    delayMs?: number;
    schedule?: (run: () => void, delayMs: number) => { cancel(): void };
    settlement?: {
      sampleMs?: number;
      setTimer?: (run: () => void, ms: number) => { cancel(): void };
      now?: () => number;
      reconcileGraceMs?: number;
    };
    deps?: Record<string, unknown>;
  },
): Promise<void> {
  const { settlement, deps, ...continuity } = options ?? {};
  await workflowExtension(fixture.pi as never, {
    parentToolSurface: supportedParentToolSurface() as never,
    isTerminalHost: () => true,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    // Exercise the deterministic Director continuity seam: no test waits 30 s.
    directorContinuity: { delayMs: 10, ...continuity },
    ...(settlement === undefined ? {} : { directorSettlement: settlement }),
    ...(deps ?? {}),
    loadSdk: async () => fixture.hosted.sdk as never,
  });
  await fixture.pi.emit("session_start", { reason: "startup" }, fixture.ctx);
}

/** Deterministic timer queue for the settlement observer seam. */
function manualScheduler() {
  let t = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => t,
    advance(ms: number) {
      const target = t + ms;
      for (let guard = 0; guard < 1_000; guard += 1) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        timers.delete(id);
        t = timer.at;
        timer.run();
      }
      t = target;
    },
    setTimer(run: () => void, ms: number) {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(1, ms), run });
      return { cancel: () => timers.delete(id) };
    },
  };
}

async function callTool(
  fixture: DirectorRoot,
  name: string,
  params: Record<string, unknown> = {},
): Promise<{ text: string; details: Record<string, unknown> }> {
  const tool = fixture.pi.tools[name];
  assert.ok(tool, `${name} must be registered`);
  const result = (await tool.execute(
    `c-${name}`,
    params,
    undefined,
    undefined,
    fixture.ctx,
  )) as {
    content: Array<{ type: string; text?: string }>;
    details?: Record<string, unknown>;
  };
  return {
    text: result.content.map((block) => block.text ?? "").join("\n"),
    details: (result.details ?? {}) as Record<string, unknown>,
  };
}

let rootHookCallId = 0;

/** Invoke the production model-tool admission hook without executing the tool. */
async function callRootToolHook(
  fixture: DirectorRoot,
  toolName: string,
  input: Record<string, unknown>,
  toolCallId = `root-hook-${++rootHookCallId}`,
): Promise<{ block?: boolean; reason?: string } | undefined> {
  const handlers = fixture.pi.handlers.get("tool_call") ?? [];
  assert.ok(handlers.length > 0, "root tool_call hook registered");
  return handlers[0](
    { toolName, toolCallId, input },
    fixture.ctx,
  ) as Promise<{ block?: boolean; reason?: string } | undefined>;
}

/** Run a registered tool on a hosted child instance. */
async function callChildTool(
  child: HostedChild,
  name: string,
  params: Record<string, unknown> = {},
): Promise<{ text: string; details: Record<string, unknown> }> {
  child.requestedToolCalls.push(name);
  const tool = child.pi.tools[name];
  assert.ok(tool, `${name} must be registered on the hosted child`);
  const result = (await tool.execute(
    `cc-${name}`,
    params,
    undefined,
    undefined,
    child.ctx,
  )) as {
    content: Array<{ type: string; text?: string }>;
    details?: Record<string, unknown>;
  };
  return {
    text: result.content.map((block) => block.text ?? "").join("\n"),
    details: (result.details ?? {}) as Record<string, unknown>,
  };
}

test("M19.1 containment: bound Director cannot mutate control records through any model tool on either lane", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    const fixture = writeDirectorRootFixture({ script: () => {} });
    try {
      if (lane === "supervisor") {
        const branch = fixture.ctx.sessionManager.getBranch() as Array<{
          data: Record<string, unknown>;
        }>;
        branch[0]!.data.directorRun = {
          version: 3,
          engine: "supervisor",
          record: { version: 1, revision: 0, run: fixture.run },
        };
      }
      await bootRoot(fixture);
      const active = fixture.pi.getActiveTools();
      for (const tool of [
        "bash",
        "powershell",
        "edit",
        "write",
        "multi_edit",
        "apply_patch",
        "explore",
        "third_party_mutator",
      ]) {
        assert.equal(active.includes(tool), false, `${lane}: ${tool} inactive`);
      }
      for (const tool of ["read", "grep", "find", "ls", "director_status"]) {
        assert.ok(active.includes(tool), `${lane}: ${tool} remains available`);
      }

      const protectedFiles = [
        path.join(fixture.agentDir, "sessions", "root.jsonl"),
        path.join(fixture.agentDir, "worktrees", "root", "nodes", "node.json"),
        path.join(fixture.agentDir, "receipts", "receipt.json"),
        path.join(fixture.agentDir, "runtime.json"),
        path.join(fixture.agentDir, "profiles", "default.json"),
        path.join(fixture.agentDir, "settings.json"),
        path.join(fixture.agentDir, "auth.json"),
        path.join(fixture.cwd, "agent", "extensions", "workflow", "index.ts"),
        fixture.roadmapPath,
        fixture.planPath,
      ];
      for (const file of protectedFiles) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (!fs.existsSync(file)) fs.writeFileSync(file, "original\n", "utf8");
      }
      const before = protectedFiles.map((file) => fs.readFileSync(file, "utf8"));
      const mutationCalls: Array<[
        string,
        (target: string) => Record<string, unknown>,
      ]> = [
        ["write", (target) => ({ path: target, content: "tampered" })],
        ["edit", (target) => ({ path: target, oldText: "original", newText: "tampered" })],
        ["bash", (target) => ({ command: `node -e "require('fs').writeFileSync('${target}', 'tampered')"` })],
        ["powershell", (target) => ({ command: `Set-Content '${target}' tampered` })],
        ["multi_edit", (target) => ({ edits: [{ path: target, oldText: "original", newText: "tampered" }] })],
        ["apply_patch", (target) => ({ path: target, patch: "tampered" })],
        ["ast_grep_replace", (target) => ({ paths: [target], replacement: "tampered" })],
        ["ast_grep_rewrite", (target) => ({ paths: [target], rewrite: "tampered" })],
        ["explore", (target) => ({ message: `inspect ${target}`, tools: ["write"] })],
        ["third_party_mutator", (target) => ({ path: target, content: "tampered" })],
      ];
      for (const [tool, input] of mutationCalls) {
        for (const target of protectedFiles) {
          const result = await callRootToolHook(fixture, tool, input(target));
          assert.equal(
            result?.block,
            true,
            `${lane}: ${tool} must be refused for ${target}: ${result?.reason ?? "allowed"}`,
          );
        }
      }
      assert.deepEqual(
        protectedFiles.map((file) => fs.readFileSync(file, "utf8")),
        before,
        `${lane}: no protected bytes changed`,
      );
      assert.notEqual(
        (await callRootToolHook(fixture, "read", { path: fixture.planPath }))?.block,
        true,
        `${lane}: bounded inspection remains available`,
      );
      assert.notEqual(
        (await callRootToolHook(fixture, "director_status", {}))?.block,
        true,
        `${lane}: host diagnostics remain available`,
      );
      fixture.pi.appendEntry("workflow-host-append", { lane, ok: true });
      assert.equal(
        fixture.pi.entries.at(-1)?.type,
        "workflow-host-append",
        `${lane}: authorized host appends still work`,
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test("M19.1 containment: every bound phase is contained and Director admissions share the custody fence", async () => {
  for (const phase of ["ready", "running", "paused", "complete", "incomplete", "interrupted"]) {
    const fixture = writeDirectorRootFixture({ script: () => {}, phase });
    try {
      await bootRoot(fixture);
      assert.equal(fixture.pi.getActiveTools().includes("bash"), false, phase);
      assert.equal(fixture.pi.getActiveTools().includes("write"), false, phase);
      assert.equal(
        (await callRootToolHook(fixture, "bash", { command: "ls" }))?.block,
        true,
        `${phase}: opaque shell is denied even when read-only-looking`,
      );
    } finally {
      fixture.cleanup();
    }
  }

  const fixture = writeDirectorRootFixture({ script: () => {} });
  try {
    await bootRoot(fixture);
    const firstId = "m19-batch-mutation";
    assert.notEqual(
      (await callRootToolHook(
        fixture,
        "director_revise_roadmap",
        { cause: "fixture", operations: [{ op: "add", text: "fixture" }] },
        firstId,
      ))?.block,
      true,
      "the first host-managed mutation may be prepared",
    );
    const overlapping = await callRootToolHook(
      fixture,
      "director_dispatch",
      {},
      "m19-batch-dispatch",
    );
    assert.equal(overlapping?.block, true, "same-batch child admission is refused");
    assert.match(String(overlapping?.reason), /parent tool|another parent/i);
    await fixture.pi.emit(
      "tool_result",
      { toolCallId: firstId, toolName: "director_revise_roadmap", input: {}, result: {} },
      fixture.ctx,
    );
    assert.notEqual(
      (await callRootToolHook(fixture, "director_dispatch", {}, "m19-batch-after-release"))?.block,
      true,
      "admission resumes after the original effect releases",
    );
  } finally {
    fixture.cleanup();
  }
});

/** The newest `workflow` entry the root persisted. */
function rootWorkflowState(fixture: DirectorRoot): Record<string, unknown> {
  // `persistState` appends through `pi.appendEntry`, not the branch array the
  // fixture seeded. Read the newest appended entry first, then the seed.
  for (let index = fixture.pi.entries.length - 1; index >= 0; index -= 1) {
    const entry = fixture.pi.entries[index];
    if (entry?.type !== "workflow") continue;
    const data = entry.data as Record<string, unknown> | undefined;
    if (data && "directorRun" in data) return data;
  }
  const branch = fixture.ctx.sessionManager.getBranch() as Array<
    Record<string, unknown>
  >;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const data = branch[index]?.data as Record<string, unknown> | undefined;
    if (data && "directorRun" in data) return data;
  }
  return {};
}

/**
 * A normalized, comparable Director trace: persisted run transitions plus the
 * ordered host side effects (tool surface changes and sends). It records
 * identity and ordering, not timestamps or model prose, so a baseline stays
 * stable across a loaded suite while still exposing a changed progression.
 */
function captureDirectorTrace(fixture: DirectorRoot): string[] {
  const trace: string[] = [];
  for (const entry of fixture.pi.entries) {
    if (entry.type !== "workflow") continue;
    const data = entry.data as {
      directorRun?: {
        phase?: string;
        rows?: Array<{ ref?: string; status?: string }>;
      };
    };
    const run = data.directorRun;
    if (!run) {
      trace.push("persist:no-run");
      continue;
    }
    const rows = (run.rows ?? [])
      .map((row) => `${row.ref}:${row.status}`)
      .join(",");
    trace.push(`persist:${run.phase ?? "?"}[${rows}]`);
  }
  for (const step of fixture.pi.timeline) {
    if (step.kind === "send") {
      const content = step.content as { customType?: string } | undefined;
      trace.push(`send:${content?.customType ?? "user"}`);
    } else {
      trace.push(`tools:${step.tools.length}`);
    }
  }
  return trace;
}

/** The approved plan path carried by a hosted child's lineage entry. */
function childPlanPath(child: HostedChild): string | undefined {
  for (const entry of child.entries) {
    const data = entry.data as Record<string, unknown> | undefined;
    if (entry.customType === "workflow-child" && typeof data?.planPath === "string") {
      return data.planPath;
    }
  }
  return undefined;
}

/** Bind the exact plan bytes and the current HEAD/index to the seeded row. */
function seedPlanProvenance(fixture: DirectorRoot): void {
  const text = fs.readFileSync(fixture.planPath, "utf8");
  const sha256 = exactArtifactHash(text);
  const bodySha256 = exactArtifactHash(splitReviewerAppendix(text).body);
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fixture.cwd,
    encoding: "utf8",
  }).trim();
  const listing = execFileSync("git", ["ls-files", "-s", "-z"], {
    cwd: fixture.cwd,
    encoding: "utf8",
  });
  const row = (fixture.run as { rows: Array<Record<string, unknown>> }).rows[0]!;
  row.reviewedPlanArtifact = {
    path: fixture.planPath,
    sha256,
    bodySha256,
  };
  row.repoBaselines = [
    {
      root: fixture.cwd,
      head,
      indexFingerprint: logicalIndexFingerprint(listing),
    },
  ];
}

/** Approve the bound plan and let the retained Orchestrator child run. */
async function approveAndRun(fixture: DirectorRoot): Promise<void> {
  const approve = await callTool(fixture, "director_approve");
  assert.equal(
    approve.details.code,
    undefined,
    `director_approve must admit: ${approve.text}`,
  );
  // Wait for the hosted child's turn script to actually finish. This is
  // deterministic (no fixed sleep) and survives a loaded full-suite run.
  await fixture.hosted.waitUntilIdle();
  await new Promise((resolve) => setTimeout(resolve, 20));
}

// ── Tests ──────────────────────────────────────────────────────────────

test("a retained Orchestrator that dispatches Build work waits instead of failing", async () => {
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      const started = await callChildTool(child, "orchestrator_start", {
        title: "nested",
        planPath: childPlanPath(child),
        steps: ["row one", "row two"],
      });
      assert.match(started.text, /created with/);
      const dispatched = await callChildTool(child, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
      assert.match(dispatched.text, /Dispatched row 1/);
    },
  });
  try {
    await bootRoot(fixture);
    await approveAndRun(fixture);

    const state = rootWorkflowState(fixture);
    const directorRun = state.directorRun as
      | { phase?: string; rows?: Array<Record<string, unknown>> }
      | undefined;
    assert.ok(directorRun, "the root persisted its Director run");
    assert.notEqual(
      directorRun.rows?.[0]?.status,
      "failed",
      "a child waiting on its own Build work is not a missing report",
    );
    assert.equal(directorRun.phase, "running");
    assert.equal(
      directorRun.rows?.[0]?.waitingFor,
      "nested Build work",
      "the wait is recorded from the child's own live projection",
    );
    // The dispatcher's own turn must not be followed by a Director wake while
    // the retained Orchestrator owns the nested Build work.
    const directorWakes = fixture.pi.sent.filter(
      (entry) =>
        (entry.content as { customType?: string } | undefined)?.customType ===
        "workflow-director-decision",
    );
    assert.equal(
      directorWakes.length,
      0,
      "no Director decision wake while the Orchestrator/Build work is running",
    );
    const builder = fixture.hosted.children.find((child) =>
      child.entries.some(
        (entry) =>
          entry.customType === "workflow-child" &&
          (entry.data as { role?: string } | undefined)?.role === "builder",
      ),
    );
    assert.ok(
      builder,
      "the Orchestrator dispatched a real Build child in its own instance",
    );
  } finally {
    fixture.cleanup();
  }
});

test("accepted-rows-only idle Orchestrator settles tracking_lost on legacy and supervisor lanes", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    const buildChild = makeFakeOrchestratorChildFactory({
      settleOnPrompt: false,
      todos: [{ text: "row one", status: "completed" }],
    });
    const fixture = writeDirectorRootFixture({
      createOrchestratorChild: buildChild.factory as never,
      script: async (child) => {
        if (childRole(child) !== "orchestrator") return;
        const started = await callChildTool(child, "orchestrator_start", {
          title: "nested",
          planPath: childPlanPath(child),
          steps: ["row one", "row two"],
        });
        assert.match(started.text, /created with/, started.text);
        const dispatched = await callChildTool(child, "orchestrator_dispatch", {
          rowRef: "1",
          instructions: "Do row one.",
        });
        assert.equal(dispatched.details.code, undefined, dispatched.text);
        const build = buildChild.created.at(-1);
        assert.ok(build, "the Orchestrator dispatched one Build child");
        build.emit({
          type: "tool_execution_end",
          toolCallId: "edit-1",
          toolName: "edit",
          args: { path: "src/row-1.ts" },
          durationMs: 1,
          isError: false,
        });
        build.settle("The authored slice for row 1 is complete.");
        await ticks();
        const run = childOrchestratorRun(child);
        const row = run.rows.find((candidate) => candidate.ref === "1")!;
        const attempt = row.attempts.at(-1)!;
        const accepted = await callChildTool(child, "orchestrator_accept", {
          rowRef: "1",
          expectedRunId: run.runId,
          expectedAttemptId: attempt.attemptId,
          expectedRevision: row.revision,
          evidenceSummary: "read the report and the retained attempt evidence",
        });
        assert.equal(accepted.details.code, undefined, accepted.text);
      },
    });
    try {
      if (lane === "supervisor") {
        const branch = fixture.ctx.sessionManager.getBranch() as Array<{
          data: Record<string, unknown>;
        }>;
        branch[0]!.data.directorRun = {
          version: 3,
          engine: "supervisor",
          record: {
            version: 1,
            revision: 0,
            run: { ...fixture.run, phase: "ready" },
          },
        };
      }
      await bootRoot(fixture, {
        // This regression asserts the immediate tracking_lost classification;
        // keep the separate bounded-nudge exhaustion timer out of the window.
        schedule: () => ({ cancel() {} }),
        // No reconciliation grace: this is the genuinely dead shape.
        settlement: { reconcileGraceMs: 0 },
      });
      await approveAndRun(fixture);
      await ticks();
      const state = rootWorkflowState(fixture);
      const run =
        lane === "supervisor"
          ? ((state.directorRun as {
              record?: {
                run?: {
                  phase?: string;
                  rows?: Array<Record<string, unknown>>;
                };
              };
            }).record?.run)
          : (state.directorRun as {
              phase?: string;
              rows?: Array<Record<string, unknown>>;
            });
      assert.equal(run?.phase, "paused", `${lane}: the idle shape pauses`);
      const row = run?.rows?.[0];
      assert.equal(row?.status, "failed", `${lane}: it is not silently waiting`);
      const pause = row?.pause as { kind?: string } | undefined;
      assert.equal(
        pause?.kind,
        "tracking_lost",
        `${lane}: accepted rows alone do not justify waiting forever`,
      );
      if (lane === "legacy") {
        const wakes = fixture.pi.sent.filter(
          (entry) =>
            (entry.content as { customType?: string } | undefined)
              ?.customType === "workflow-director-decision",
        );
        assert.ok(wakes.length >= 1, "legacy surfaces one decision wake");
        assert.match(
          String(
            (wakes.at(-1)?.content as { content?: string } | undefined)
              ?.content ?? "",
          ),
          /tracking_lost/,
        );
      }
    } finally {
      fixture.cleanup();
    }
  }
});

test("a completed Orchestrator run hands off its report instead of pausing the root", async () => {
  const buildChild = makeFakeOrchestratorChildFactory({
    settleOnPrompt: false,
    todos: [{ text: "row one", status: "completed" }],
  });
  const fixture = writeDirectorRootFixture({
    createOrchestratorChild: buildChild.factory as never,
    script: async (child) => {
      if (childRole(child) !== "orchestrator") return;
      // Accepts its only row, so every native row is closed and the native run
      // is complete; the Orchestrator's run_end report has not been written yet.
      await driveOrchestratorToAcceptedRun(child, buildChild, ["1"]);
    },
  });
  try {
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      settlement: { reconcileGraceMs: 60_000, now: () => 1_000 },
    });
    await approveAndRun(fixture);
    await ticks();
    const state = rootWorkflowState(fixture);
    const run = state.directorRun as
      | { phase?: string; rows?: Array<Record<string, unknown>> }
      | undefined;
    assert.equal(
      run?.phase,
      "running",
      "a completed row roster is not a lost Orchestrator",
    );
    const row = run?.rows?.[0] as
      | {
          status?: string;
          waitingFor?: string;
          nativeReceipt?: { allAccepted?: boolean; nativeRunId?: string };
        }
      | undefined;
    assert.equal(row?.status, "orchestrator");
    assert.equal(row?.waitingFor, undefined);
    assert.equal(row?.nativeReceipt?.allAccepted, true);
    assert.ok(row?.nativeReceipt?.nativeRunId);
  } finally {
    fixture.cleanup();
  }
});

// ── Incident 2026-12-23: sealed incomplete mixed-roster handoff ────────
//
// The recorded incident: the Orchestrator sealed its native run
// `incomplete` with a mixed roster (accepted + disposed, zero open), its
// sealing tool result published the `failed` terminal report, and the root
// read the disposed roster rows as live nested work because the port
// flattens dispositions into status strings (`row.status !== "accepted"`).
// The closed failure waited for the full silence window instead of one
// durable assessment, the stall path replaced the native reason with a
// generic diagnostic, and the retry was blocked by the still-"live"
// controller. The tests below pin the repaired contract on both engines:
// one failure decision on the first settled event or bounded sample, zero
// stall budget charged, no success receipt, and an unblocked recovery.

/** One row's fate in the incident-shaped native trace. */
type IncidentRowFate =
  | { kind: "accept" }
  | {
      kind: "dispose";
      /** `preflight`: never dispatched; `report`: closed after a reported Builder. */
      basis: "preflight" | "report";
      dispositionKind: "policy_undone" | "dependency_blocked" | "unresolved";
      reason: string;
      remainingChecks?: string[];
    };

async function dispatchIncidentRow(
  child: HostedChild,
  buildChild: ReturnType<typeof makeFakeOrchestratorChildFactory>,
  rowRef: string,
  onMutation?: () => void,
): Promise<void> {
  const dispatched = await callChildTool(child, "orchestrator_dispatch", {
    rowRef,
    instructions: `Do row ${rowRef}.`,
  });
  assert.equal(dispatched.details.code, undefined, dispatched.text);
  const build = buildChild.created.at(-1);
  assert.ok(
    build,
    `the Orchestrator dispatched a Build child for row ${rowRef}`,
  );
  build.emit({
    type: "tool_execution_end",
    toolCallId: `edit-${rowRef}`,
    toolName: "edit",
    args: { path: `src/row-${rowRef}.ts` },
    durationMs: 1,
    isError: false,
  });
  onMutation?.();
  build.settle(`The authored slice for row ${rowRef} is complete.`);
  await ticks();
}

async function acceptIncidentRow(child: HostedChild, rowRef: string): Promise<void> {
  const run = childOrchestratorRun(child);
  const row = run.rows.find((candidate) => candidate.ref === rowRef)!;
  const attempt = row.attempts.at(-1)!;
  const accepted = await callChildTool(child, "orchestrator_accept", {
    rowRef,
    expectedRunId: run.runId,
    expectedAttemptId: attempt.attemptId,
    expectedRevision: row.revision,
    evidenceSummary: "read the report and the retained attempt evidence",
  });
  assert.equal(accepted.details.code, undefined, accepted.text);
}

async function disposeIncidentRow(
  child: HostedChild,
  fate: Extract<IncidentRowFate, { kind: "dispose" }>,
  rowRef: string,
): Promise<void> {
  const run = childOrchestratorRun(child);
  const row = run.rows.find((candidate) => candidate.ref === rowRef)!;
  const attempt = row.attempts.at(-1);
  const skipped = await callChildTool(child, "orchestrator_skip", {
    rowRef,
    expectedRunId: run.runId,
    expectedAttemptId:
      fate.basis === "preflight" ? null : (attempt?.attemptId ?? null),
    expectedRevision: row.revision,
    kind: fate.dispositionKind,
    reason: fate.reason,
    remainingChecks: fate.remainingChecks ?? [
      fate.basis === "preflight"
        ? "the check that never ran"
        : "the remaining check",
    ],
  });
  assert.equal(skipped.details.code, undefined, skipped.text);
}

/**
 * Drive a hosted Orchestrator through a mixed native roster. When the last
 * row closes, the native run seals and its terminal tool result publishes
 * the report (a `failed` record for any mixed or open roster).
 */
async function driveIncidentRoster(
  child: HostedChild,
  buildChild: ReturnType<typeof makeFakeOrchestratorChildFactory>,
  fates: readonly IncidentRowFate[],
  expectPhase: "incomplete" | "completed",
): Promise<void> {
  const rowRefs = fates.map((_, index) => String(index + 1));
  const started = await callChildTool(child, "orchestrator_start", {
    title: "nested",
    planPath: childPlanPath(child),
    steps: rowRefs.map((ref) => `row ${ref}`),
  });
  assert.match(started.text, /created with/, started.text);
  for (const [index, fate] of fates.entries()) {
    const rowRef = rowRefs[index]!;
    if (fate.kind === "dispose") {
      if (fate.basis === "report") {
        await dispatchIncidentRow(child, buildChild, rowRef);
      }
      await disposeIncidentRow(child, fate, rowRef);
      continue;
    }
    await dispatchIncidentRow(child, buildChild, rowRef);
    await acceptIncidentRow(child, rowRef);
  }
  assert.equal(
    childOrchestratorRun(child).phase,
    expectPhase,
    `the native roster seals ${expectPhase}`,
  );
}

/** The terminal reports (run_end/failed) a hosted child published. */
function childTerminalReports(
  child: HostedChild,
): Array<Record<string, unknown>> {
  return child.entries
    .filter(
      (entry) => entry.customType === WORKFLOW_REPORT_ENTRY,
    )
    .map((entry) => entry.data as Record<string, unknown>)
    .filter((data) => data.kind === "failed" || data.kind === "run_end");
}

/** The committed Director run of one engine lane, plus its decision. */
function laneSnapshot(
  fixture: DirectorRoot,
  lane: "legacy" | "supervisor",
): {
  phase?: string;
  rows?: Array<Record<string, unknown>>;
  pendingDecision?: { id?: string; kind?: string; ref?: string };
} {
  const state = rootWorkflowState(fixture);
  if (lane === "supervisor") {
    const envelope = state.directorRun as {
      record?: {
        run?: { phase?: string; rows?: Array<Record<string, unknown>> };
        pendingDecision?: {
          id?: string;
          kind?: string;
          ref?: string;
        };
      };
    };
    return {
      phase: envelope.record?.run?.phase,
      rows: envelope.record?.run?.rows,
      pendingDecision: envelope.record?.pendingDecision,
    };
  }
  const run = state.directorRun as {
    phase?: string;
    rows?: Array<Record<string, unknown>>;
  };
  return { phase: run?.phase, rows: run?.rows };
}

function orchestratorChildOf(fixture: DirectorRoot): HostedChild {
  const child = fixture.hosted.children.find(
    (candidate) => childRole(candidate) === "orchestrator",
  );
  assert.ok(child, "the root admitted exactly one Orchestrator");
  return child;
}

/** Poll a bounded window for an asynchronously recorded decision. */
async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

/**
 * The closed-failure contract: the row is failed on the record, never a
 * wait for nested work, and no success receipt was minted.
 */
function assertClosedFailureDelivered(
  fixture: DirectorRoot,
  lane: "legacy" | "supervisor",
): void {
  const row = laneSnapshot(fixture, lane).rows?.[0] as
    | {
        status?: string;
        waitingFor?: string;
        nativeReceipt?: unknown;
        pause?: { kind?: string };
      }
    | undefined;
  assert.ok(row, `${lane}: the milestone row exists`);
  assert.notEqual(
    row.waitingFor,
    "nested work after failed report",
    `${lane}: a fully closed mixed roster (accepted + disposed, zero open) with no executing descendant is a delivered failure, never a wait for nested work`,
  );
  assert.equal(
    row.status,
    "failed",
    `${lane}: the sealed incomplete outcome persists the failure on the first settled read`,
  );
  assert.equal(
    row.nativeReceipt,
    undefined,
    `${lane}: a closed incomplete outcome never mints a success receipt`,
  );
  assert.ok(
    row.pause?.kind !== "stalled" && row.pause?.kind !== "tracking_lost",
    `${lane}: no stall or tracking failure is charged for a delivered report`,
  );
}

/** One recovery decision exists for the delivered failure. */
async function assertOneDecisionDelivered(
  fixture: DirectorRoot,
  lane: "legacy" | "supervisor",
): Promise<void> {
  if (lane === "legacy") {
    const wakes = fixture.pi.sent.filter(
      (entry) =>
        (entry.content as { customType?: string } | undefined)
          ?.customType === "workflow-director-decision",
    );
    assert.equal(
      wakes.length,
      1,
      "legacy: the closed failure delivers exactly one recovery decision wake",
    );
    const last = wakes[0]?.content as { content?: string } | undefined;
    assert.match(
      String(last?.content ?? ""),
      /failed|incomplete|undone/i,
      "the wake names the recorded failure",
    );
    return;
  }
  const recorded = await waitFor(
    () => laneSnapshot(fixture, lane).pendingDecision !== undefined,
  );
  assert.ok(
    recorded,
    "supervisor: the closed failure records one failure-specific decision",
  );
  assert.equal(laneSnapshot(fixture, lane).pendingDecision?.ref, "1");
}

/**
 * Zero stall budget: advancing the full silence window past a delivered
 * failure changes nothing — no stall pause, no re-classification, no blind
 * restart.
 */
async function assertNoStallCharge(
  fixture: DirectorRoot,
  lane: "legacy" | "supervisor",
  sched: ReturnType<typeof manualScheduler>,
): Promise<void> {
  const before = laneSnapshot(fixture, lane);
  const decisionId = before.pendingDecision?.id;
  sched.advance(25 * 60_000);
  await ticks();
  const after = laneSnapshot(fixture, lane);
  assert.equal(
    after.rows?.[0]?.status,
    before.rows?.[0]?.status,
    `${lane}: the silence window never re-classifies a delivered failure`,
  );
  assert.notEqual(
    after.phase,
    "paused",
    `${lane}: no stall pause is recorded for a delivered failure`,
  );
  if (lane === "supervisor") {
    assert.equal(
      after.pendingDecision?.id,
      decisionId,
      "the decision identity is stable across the silence window",
    );
  }
  assert.equal(
    fixture.hosted.children.filter(
      (child) => childRole(child) === "orchestrator",
    ).length,
    1,
    `${lane}: no blind restart is admitted after the delivered failure`,
  );
}

function seedSupervisorLane(fixture: DirectorRoot): void {
  const branch = fixture.ctx.sessionManager.getBranch() as Array<{
    data: Record<string, unknown>;
  }>;
  branch[0]!.data.directorRun = {
    version: 3,
    engine: "supervisor",
    record: {
      version: 1,
      revision: 0,
      run: { ...fixture.run, phase: "ready" },
    },
  };
}

test("incident 2026-12-23: a sealed incomplete mixed roster delivers one failure decision on both lanes", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    const sched = manualScheduler();
    const buildChild = makeFakeOrchestratorChildFactory({
      settleOnPrompt: false,
      todos: [{ text: "row one", status: "completed" }],
    });
    const fixture = writeDirectorRootFixture({
      createOrchestratorChild: buildChild.factory as never,
      script: async (child) => {
        if (childRole(child) !== "orchestrator") return;
        // The minimal incident shape: accept, close undone at preflight
        // (no Builder attempt), accept. The run seals `incomplete` and the
        // sealing tool result publishes the `failed` report.
        await driveIncidentRoster(
          child,
          buildChild,
          [
            { kind: "accept" },
            {
              kind: "dispose",
              basis: "preflight",
              dispositionKind: "unresolved",
              reason: "the required path check was authored against the wrong root",
            },
            { kind: "accept" },
          ],
          "incomplete",
        );
      },
    });
    try {
      if (lane === "supervisor") seedSupervisorLane(fixture);
      await bootRoot(fixture, {
        schedule: () => ({ cancel() {} }),
        settlement: {
          sampleMs: 1_000,
          setTimer: sched.setTimer,
          now: sched.now,
          reconcileGraceMs: 0,
        },
      });
      await approveAndRun(fixture);
      await ticks();

      // Child-side premise: the terminal record is one exact `failed`
      // report over the closed mixed roster.
      const orchestratorChild = orchestratorChildOf(fixture);
      const reports = childTerminalReports(orchestratorChild);
      assert.equal(
        reports.filter((report) => report.kind === "failed").length,
        1,
        `${lane}: exactly one failed terminal report exists`,
      );
      const failedReport = reports.find(
        (report) => report.kind === "failed",
      )!;
      const proof = failedReport.nativeProof as
        | { allAccepted?: boolean }
        | undefined;
      assert.equal(
        proof?.allAccepted,
        false,
        `${lane}: the failed report never claims acceptance`,
      );
      const roster = failedReport.rows as Array<{
        ref: string;
        status: string;
      }>;
      assert.deepEqual(
        roster.map((row) => row.status),
        ["accepted", "unresolved", "accepted"],
        `${lane}: the report roster carries the closed dispositions`,
      );

      // Root-side contract: the closed failure is delivered immediately.
      assertClosedFailureDelivered(fixture, lane);
      await assertOneDecisionDelivered(fixture, lane);
      await assertNoStallCharge(fixture, lane, sched);

      // The response must consume the delivered decision and own the next
      // admission on BOTH engines. Before the Step 5 fix, Supervisor retry
      // reset the row but left its result_assessment pending forever.
      await waitFor(() => {
        const row = laneSnapshot(fixture, lane).rows?.[0] as
          | { custodyBlocker?: { phase?: string } }
          | undefined;
        return (
          row?.custodyBlocker === undefined ||
          row.custodyBlocker.phase === "released"
        );
      });
      const retried = await callTool(fixture, "director_retry");
      assert.equal(
        retried.details.code,
        undefined,
        `${lane}: the delivered failure decision must admit recovery: ${retried.text}`,
      );
      if (lane === "supervisor") {
        const consumed = await waitFor(
          () => laneSnapshot(fixture, lane).pendingDecision === undefined,
        );
        assert.ok(
          consumed,
          "supervisor: retry consumes the exact result assessment atomically",
        );
        assert.notEqual(
          laneSnapshot(fixture, lane).rows?.[0]?.status,
          "failed",
          "supervisor: retry resets the failed row instead of wedging it",
        );
      } else {
        const wakesAfterRetry = fixture.pi.sent.filter(
          (entry) =>
            (entry.content as { customType?: string } | undefined)
              ?.customType === "workflow-director-decision",
        );
        assert.ok(
          wakesAfterRetry.length > 1,
          "legacy: retry schedules the next actionable decision instead of only resetting the row",
        );
      }
    } finally {
      fixture.cleanup();
    }
  }
});

test("incident 2026-12-23: the report-based disposition variant settles the same closed failure", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    const sched = manualScheduler();
    const buildChild = makeFakeOrchestratorChildFactory({
      settleOnPrompt: false,
      todos: [{ text: "row one", status: "completed" }],
    });
    const fixture = writeDirectorRootFixture({
      createOrchestratorChild: buildChild.factory as never,
      script: async (child) => {
        if (childRole(child) !== "orchestrator") return;
        // The report-based variant: row 2 ran a Builder that reported, then
        // was closed policy-undone with its exact attempt identity.
        await driveIncidentRoster(
          child,
          buildChild,
          [
            { kind: "accept" },
            {
              kind: "dispose",
              basis: "report",
              dispositionKind: "policy_undone",
              reason: "workflow.commitPolicy: never forbade the required commit",
            },
            { kind: "accept" },
          ],
          "incomplete",
        );
      },
    });
    try {
      if (lane === "supervisor") seedSupervisorLane(fixture);
      await bootRoot(fixture, {
        schedule: () => ({ cancel() {} }),
        settlement: {
          sampleMs: 1_000,
          setTimer: sched.setTimer,
          now: sched.now,
          reconcileGraceMs: 0,
        },
      });
      await approveAndRun(fixture);
      await ticks();

      const orchestratorChild = orchestratorChildOf(fixture);
      const reports = childTerminalReports(orchestratorChild);
      assert.equal(
        reports.filter((report) => report.kind === "failed").length,
        1,
        `${lane}: exactly one failed terminal report exists`,
      );
      const roster = reports.find(
        (report) => report.kind === "failed",
      )!.rows as Array<{ ref: string; status: string }>;
      assert.deepEqual(
        roster.map((row) => row.status),
        ["accepted", "policy_undone", "accepted"],
        `${lane}: the reported disposition is carried, not flattened into open work`,
      );

      assertClosedFailureDelivered(fixture, lane);
      await assertOneDecisionDelivered(fixture, lane);
      await assertNoStallCharge(fixture, lane, sched);
    } finally {
      fixture.cleanup();
    }
  }
});

test("incident 2026-12-23: the real 11/2/0 roster delivers one failure decision", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    const sched = manualScheduler();
    const buildChild = makeFakeOrchestratorChildFactory({
      settleOnPrompt: false,
      todos: [{ text: "row one", status: "completed" }],
    });
    // The incident's actual shape: 11 accepted, 2 dependency-blocked at
    // preflight, 0 open. Thirteen rows keeps the synthetic trace small but
    // the count contract exact.
    const fates: IncidentRowFate[] = [
      { kind: "accept" },
      { kind: "accept" },
      { kind: "accept" },
      { kind: "accept" },
      {
        kind: "dispose",
        basis: "preflight",
        dispositionKind: "dependency_blocked",
        reason: "the live consented measurement was never recorded",
      },
      { kind: "accept" },
      { kind: "accept" },
      { kind: "accept" },
      { kind: "accept" },
      { kind: "accept" },
      { kind: "accept" },
      {
        kind: "dispose",
        basis: "preflight",
        dispositionKind: "dependency_blocked",
        reason: "the successor run produced no output to verify",
      },
      { kind: "accept" },
    ];
    const fixture = writeDirectorRootFixture({
      createOrchestratorChild: buildChild.factory as never,
      script: async (child) => {
        if (childRole(child) !== "orchestrator") return;
        await driveIncidentRoster(child, buildChild, fates, "incomplete");
      },
    });
    try {
      if (lane === "supervisor") seedSupervisorLane(fixture);
      await bootRoot(fixture, {
        schedule: () => ({ cancel() {} }),
        settlement: {
          sampleMs: 1_000,
          setTimer: sched.setTimer,
          now: sched.now,
          reconcileGraceMs: 0,
        },
      });
      await approveAndRun(fixture);
      await ticks();

      const orchestratorChild = orchestratorChildOf(fixture);
      const sealed = childOrchestratorRun(orchestratorChild);
      assert.equal(sealed.rows.length, 13, `${lane}: thirteen native rows`);
      assert.equal(
        sealed.rows.filter((row) => row.attempts.length > 0).length,
        11,
        `${lane}: eleven rows ran a Builder attempt`,
      );
      const failedReport = childTerminalReports(orchestratorChild).find(
        (report) => report.kind === "failed",
      );
      assert.ok(failedReport, `${lane}: the failed terminal report exists`);
      const roster = failedReport.rows as Array<{
        ref: string;
        status: string;
      }>;
      assert.equal(
        roster.filter((row) => row.status === "accepted").length,
        11,
        `${lane}: eleven accepted`,
      );
      assert.equal(
        roster.filter((row) => row.status !== "accepted").length,
        2,
        `${lane}: two closed dispositions, zero open`,
      );

      assertClosedFailureDelivered(fixture, lane);
      await assertOneDecisionDelivered(fixture, lane);
      await assertNoStallCharge(fixture, lane, sched);
    } finally {
      fixture.cleanup();
    }
  }
});

test("incident 2026-12-23 control: an all-accepted roster advances exactly once with a receipt", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    const sched = manualScheduler();
    const buildChild = makeFakeOrchestratorChildFactory({
      settleOnPrompt: false,
      todos: [{ text: "row one", status: "completed" }],
    });
    const fixture = writeDirectorRootFixture({
      createOrchestratorChild: buildChild.factory as never,
      script: async (child) => {
        if (childRole(child) !== "orchestrator") return;
        // The negative control: every row accepted seals `completed`, the
        // terminal report is a `run_end` receipt, and the fix for the closed
        // failure must not turn this success into a failure.
        await driveIncidentRoster(
          child,
          buildChild,
          [{ kind: "accept" }, { kind: "accept" }, { kind: "accept" }],
          "completed",
        );
      },
    });
    try {
      if (lane === "supervisor") seedSupervisorLane(fixture);
      await bootRoot(fixture, {
        schedule: () => ({ cancel() {} }),
        settlement: {
          sampleMs: 1_000,
          setTimer: sched.setTimer,
          now: sched.now,
          reconcileGraceMs: 0,
        },
      });
      await approveAndRun(fixture);
      await ticks();

      const orchestratorChild = orchestratorChildOf(fixture);
      const reports = childTerminalReports(orchestratorChild);
      assert.equal(
        reports.filter((report) => report.kind === "run_end").length,
        1,
        `${lane}: exactly one run_end receipt exists`,
      );
      assert.equal(
        reports.filter((report) => report.kind === "failed").length,
        0,
        `${lane}: an all-accepted roster never publishes a failed report`,
      );

      const snapshot = laneSnapshot(fixture, lane);
      const row = snapshot.rows?.[0] as
        | {
            status?: string;
            waitingFor?: string;
            nativeReceipt?: { allAccepted?: boolean; nativeRunId?: string };
          }
        | undefined;
      assert.ok(row, `${lane}: the milestone row exists`);
      assert.equal(
        row.status,
        "orchestrator",
        `${lane}: a completed roster is not a failure`,
      );
      assert.equal(row.waitingFor, undefined);
      assert.equal(
        row.nativeReceipt?.allAccepted,
        true,
        `${lane}: the validated receipt is recorded`,
      );
      assert.ok(row.nativeReceipt?.nativeRunId);
      assert.notEqual(snapshot.phase, "paused");

      if (lane === "legacy") {
        const wakes = fixture.pi.sent.filter(
          (entry) =>
            (entry.content as { customType?: string } | undefined)
              ?.customType === "workflow-director-decision",
        );
        assert.equal(
          wakes.length,
          1,
          "legacy: the receipt advances exactly once",
        );
        const wake = wakes[0]?.content as { content?: string } | undefined;
        assert.match(
          String(wake?.content ?? ""),
          /run_end|director_accept/,
          "the wake is the assessment handoff, not a failure",
        );
      } else {
        const recorded = await waitFor(
          () =>
            laneSnapshot(fixture, lane).pendingDecision?.kind ===
            "result_assessment",
        );
        assert.ok(
          recorded,
          "supervisor: the receipt records exactly one result assessment",
        );
      }

      await assertNoStallCharge(fixture, lane, sched);
      assert.equal(
        fixture.hosted.children.filter(
          (child) => childRole(child) === "orchestrator",
        ).length,
        1,
        `${lane}: the control admits no second Orchestrator`,
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test("incident 2026-12-23: explicit resume reconciles a saved failed predecessor once on the selected branch", async () => {
  const savedDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-saved-child-"));
  const savedFile = path.join(savedDir, "child.jsonl");
  try {
    // Produce a real sealed-incomplete child branch through the registered
    // Orchestrator tools, then persist that branch's own entries to a file.
    const buildChild = makeFakeOrchestratorChildFactory({
      settleOnPrompt: false,
      todos: [{ text: "row one", status: "completed" }],
    });
    const producer = writeDirectorRootFixture({
      createOrchestratorChild: buildChild.factory as never,
      script: async (child) => {
        if (childRole(child) !== "orchestrator") return;
        await driveIncidentRoster(
          child,
          buildChild,
          [
            { kind: "accept" },
            {
              kind: "dispose",
              basis: "preflight",
              dispositionKind: "unresolved",
              reason: "the required check was authored against the wrong root",
            },
            { kind: "accept" },
          ],
          "incomplete",
        );
      },
    });
    try {
      await bootRoot(producer, { schedule: () => ({ cancel() {} }) });
      await approveAndRun(producer);
      await ticks();
      const child = orchestratorChildOf(producer);
      // The branch doubles keep custom manager entries and persisted workflow
      // snapshots in separate arrays; the real session file has both.
      fs.writeFileSync(
        savedFile,
        [...child.entries, ...child.pi.entries]
          .map((entry) => JSON.stringify(entry))
          .join("\n"),
        "utf8",
      );
    } finally {
      producer.cleanup();
    }

    const fixture = writeDirectorRootFixture({
      row: {
        status: "failed",
        orchestratorAttempts: 1,
        attempts: [
          {
            attemptId: "1-orchestrator-1",
            role: "orchestrator",
            turnToken: "1-orchestrator-1.1",
            revision: 0,
            sessionFile: savedFile,
            nodeId: "orchestrator-current",
            at: 1,
          },
        ],
        currentAttemptId: "1-orchestrator-1",
        currentTurnToken: "1-orchestrator-1.1",
        // Stale released provenance from an older attempt must never select
        // its node or session for the current attempt's resume.
        custodyBlocker: {
          attemptId: "1-orchestrator-0",
          turnToken: "1-orchestrator-0.1",
          childSessionId: "old-cad2d5-session",
          nodeId: "orchestrator-cad2d5",
          phase: "released",
          reason: "earlier attempt",
          since: 1,
        },
      },
      script: async () => {},
    });
    try {
      await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
      const resumed = await callTool(fixture, "director_resume");
      assert.equal(resumed.details.code, undefined, resumed.text);
      assert.match(resumed.text, /Recovered the failed terminal Orchestrator report/);
      const row = laneSnapshot(fixture, "legacy").rows?.[0] as
        | {
            status?: string;
            consumedTurnToken?: string;
            nativeReceipt?: unknown;
            lastReport?: { kind?: string; nativeProof?: { disposed?: unknown[] } };
          }
        | undefined;
      assert.equal(row?.status, "failed");
      assert.equal(row?.consumedTurnToken, "1-orchestrator-1.1");
      assert.equal(row?.nativeReceipt, undefined);
      assert.equal(row?.lastReport?.kind, "failed");
      assert.equal(
        row?.lastReport?.nativeProof?.disposed?.length,
        1,
        "the saved closed disposition detail is preserved for assessment",
      );
      assert.equal(fixture.hosted.children.length, 0, "no new child is admitted");
      assert.ok(
        fixture.pi.sent.some(
          (entry) =>
            (entry.content as { customType?: string } | undefined)
              ?.customType === "workflow-director-decision",
        ),
        "the reconciled failure delivers one assessment decision",
      );
    } finally {
      fixture.cleanup();
    }
  } finally {
    fs.rmSync(savedDir, { recursive: true, force: true });
  }
});

test("M19.1 incident reproduction: a retained controller and late ten-row report converge on both lanes", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    const buildChild = makeFakeOrchestratorChildFactory({
      settleOnPrompt: false,
      todos: [{ text: "row one", status: "completed" }],
    });
    let mutations = 0;
    const onMutation = () => { mutations += 1; };
    const fixture = writeDirectorRootFixture({
      fileBackedSessions: true,
      createOrchestratorChild: buildChild.factory as never,
      script: async (child) => {
        if (childRole(child) !== "orchestrator") return;
        const started = await callChildTool(child, "orchestrator_start", {
          title: "nested",
          planPath: childPlanPath(child),
          steps: Array.from({ length: 10 }, (_, index) => `row ${index + 1}`),
        });
        assert.match(started.text, /created with/, started.text);
        await dispatchIncidentRow(child, buildChild, "1", onMutation);
        await acceptIncidentRow(child, "1");
        const second = await callChildTool(child, "orchestrator_dispatch", {
          rowRef: "2",
          instructions: "Leave this Builder active until the late report.",
        });
        assert.equal(second.details.code, undefined, second.text);
        // Model a dropped terminal callback while the controller remains
        // retained. The saved branch is completed by the test below.
        child.settleMode = "suppress";
      },
    });
    try {
      const rows = (fixture.run as { rows: Array<Record<string, unknown>> }).rows;
      rows.push({
        ref: "2",
        text: "M1 — two",
        status: "pending",
        plannerAttempts: 0,
        orchestratorAttempts: 0,
        feedbackRounds: 0,
        questions: 0,
        attempts: [],
      });
      const roadmap = [
        "# Roadmap",
        "",
        "## Milestones",
        "",
        "### M1 — one",
        "",
        "Quoted milestone one.",
        "",
        "### M1 — two",
        "",
        "Quoted milestone two.",
        "",
      ].join("\n");
      fs.writeFileSync(fixture.roadmapPath, roadmap, "utf8");
      fixture.run.roadmapHash = planHash(roadmap);

      // Dirty tracked, untracked and staged inputs are part of the fixture,
      // not something a recovery may silently clean or stage.
      fs.appendFileSync(path.join(fixture.cwd, "README.md"), "dirty tracked\n", "utf8");
      fs.writeFileSync(path.join(fixture.cwd, "untracked.txt"), "keep me\n", "utf8");
      fs.writeFileSync(path.join(fixture.cwd, "staged.txt"), "keep staged\n", "utf8");
      git(fixture.cwd, ["add", "staged.txt"]);
      seedPlanProvenance(fixture);
      const statusBefore = execFileSync("git", ["status", "--porcelain"], {
        cwd: fixture.cwd,
        encoding: "utf8",
      });
      const stagedBefore = execFileSync("git", ["diff", "--cached"], {
        cwd: fixture.cwd,
        encoding: "utf8",
      });
      const dirtyBytesBefore = [
        fs.readFileSync(path.join(fixture.cwd, "README.md"), "utf8"),
        fs.readFileSync(path.join(fixture.cwd, "untracked.txt"), "utf8"),
        fs.readFileSync(path.join(fixture.cwd, "staged.txt"), "utf8"),
      ];

      if (lane === "supervisor") seedSupervisorLane(fixture);
      const sched = manualScheduler();
      await bootRoot(fixture, {
        schedule: () => ({ cancel() {} }),
        settlement: {
          sampleMs: 1_000,
          setTimer: sched.setTimer,
          now: sched.now,
          reconcileGraceMs: 90_000,
        },
      });
      await approveAndRun(fixture);
      await ticks();
      const child = orchestratorChildOf(fixture);
      const sessionFile = (child.ctx.sessionManager as {
        getSessionFile?: () => string | undefined;
      }).getSessionFile?.();
      assert.ok(sessionFile, `${lane}: hosted controller has a durable session file`);
      assert.equal(childOrchestratorRun(child).rows.length, 10);
      assert.equal(childTerminalReports(child).length, 0);
      assert.equal(buildChild.created.length, 2);
      const admissionsBefore = fixture.hosted.children.filter(
        (candidate) => childRole(candidate) === "orchestrator",
      ).length;
      const promptsBefore = child.requestModels.length;
      const toolCallsBefore = child.requestedToolCalls.length;
      assert.equal(admissionsBefore, 1);
      assert.equal(promptsBefore, 1);
      assert.equal(toolCallsBefore, 4);

      // Finish the active Builder and close the remaining rows late. Rows 1–8
      // are accepted; rows 9–10 retain explicit required-check obligations.
      const secondBuild = buildChild.created[1];
      assert.ok(secondBuild);
      secondBuild.emit({
        type: "tool_execution_end",
        toolCallId: "edit-2-late",
        toolName: "edit",
        args: { path: "src/row-2-late.ts" },
        durationMs: 1,
        isError: false,
      });
      mutations += 1;
      secondBuild.settle("The late row two report is ready.");
      await ticks();
      await acceptIncidentRow(child, "2");
      for (const ref of ["3", "4", "5", "6", "7", "8"]) {
        await dispatchIncidentRow(child, buildChild, ref, onMutation);
        await acceptIncidentRow(child, ref);
      }
      const requiredChecks = [
        "node scripts/check-package-closure.mjs --packages workflow",
        "npm --prefix agent/extensions/workflow run check:read-policy",
      ];
      await disposeIncidentRow(child, {
        kind: "dispose",
        basis: "preflight",
        dispositionKind: "dependency_blocked",
        reason: "the required package check is outside this repair's authority",
        remainingChecks: [requiredChecks[0]!],
      }, "9");
      await disposeIncidentRow(child, {
        kind: "dispose",
        basis: "preflight",
        dispositionKind: "dependency_blocked",
        reason: "the read-policy check is still unknown",
        remainingChecks: [requiredChecks[1]!],
      }, "10");
      assert.equal(childOrchestratorRun(child).phase, "incomplete");
      const reports = childTerminalReports(child);
      assert.equal(reports.filter((report) => report.kind === "failed").length, 1);
      assert.equal(reports.filter((report) => report.kind === "run_end").length, 0);
      const failed = reports.find((report) => report.kind === "failed")!;
      assert.equal((failed.nativeProof as { allAccepted?: boolean }).allAccepted, false);
      assert.match(JSON.stringify(failed.nativeProof), /check-package-closure/);
      assert.match(JSON.stringify(failed.nativeProof), /check:read-policy/);
      assert.equal(mutations, 8);
      assert.equal(buildChild.created.length, 8);
      assert.equal(child.requestedToolCalls.length, 19);

      // Persist the exact late branch, then use the saved-resume path while
      // the original controller is still retained. This is the incident's
      // expected-red reproduction; M19.3 owns the production transition fix.
      fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
      fs.writeFileSync(
        sessionFile,
        [...child.entries, ...child.pi.entries]
          .map((entry) => JSON.stringify(entry))
          .join("\n"),
        "utf8",
      );
      sched.advance(1_000);
      await ticks();
      const resumed = await callTool(fixture, "director_resume");
      assert.equal(
        resumed.details.code,
        undefined,
        `${lane}: the late exact report must be reconciled before retry: ${resumed.text}`,
      );
      assert.match(resumed.text, /Recovered the failed terminal Orchestrator report/);
      assertClosedFailureDelivered(fixture, lane);
      await assertOneDecisionDelivered(fixture, lane);
      const snapshot = laneSnapshot(fixture, lane);
      assert.equal(snapshot.rows?.[1]?.status, "pending");
      assert.equal(snapshot.rows?.[0]?.nativeReceipt, undefined);
      assert.equal(
        fixture.hosted.children.filter((candidate) => childRole(candidate) === "orchestrator").length,
        1,
        `${lane}: no automatic replacement child`,
      );
      assert.equal(child.requestModels.length, promptsBefore);
      assert.equal(fixture.hosted.children.length, admissionsBefore);
      const custody = snapshot.rows?.[0]?.custodyBlocker as { phase?: string } | undefined;
      assert.ok(!custody || custody.phase === "released", `${lane}: late report release is verified`);
      const retried = await callTool(fixture, "director_retry");
      assert.equal(
        retried.details.code,
        undefined,
        `${lane}: a deliberate retry is legal after exact reconciliation: ${retried.text}`,
      );
      assert.equal(
        fixture.hosted.children.filter((candidate) => childRole(candidate) === "orchestrator").length,
        1,
        `${lane}: retry resets only; it does not launch a replacement`,
      );
      assert.equal(
        execFileSync("git", ["status", "--porcelain"], { cwd: fixture.cwd, encoding: "utf8" }),
        statusBefore,
      );
      assert.equal(
        execFileSync("git", ["diff", "--cached"], { cwd: fixture.cwd, encoding: "utf8" }),
        stagedBefore,
      );
      assert.deepEqual([
        fs.readFileSync(path.join(fixture.cwd, "README.md"), "utf8"),
        fs.readFileSync(path.join(fixture.cwd, "untracked.txt"), "utf8"),
        fs.readFileSync(path.join(fixture.cwd, "staged.txt"), "utf8"),
      ], dirtyBytesBefore);
    } finally {
      fixture.cleanup();
    }
  }
});

test("incident 2026-12-23 ordering: a dropped settle and a deduped agent_end backstop are discovered by the bounded sample exactly once", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    const sched = manualScheduler();
    const buildChild = makeFakeOrchestratorChildFactory({
      settleOnPrompt: false,
      todos: [{ text: "row one", status: "completed" }],
    });
    const turns = new Map<HostedChild, number>();
    const fixture = writeDirectorRootFixture({
      createOrchestratorChild: buildChild.factory as never,
      script: async (child) => {
        if (childRole(child) !== "orchestrator") return;
        const turn = (turns.get(child) ?? 0) + 1;
        turns.set(child, turn);
        if (turn === 1) {
          // Turn 1 ends with the run still open (one accepted, two open), so
          // the root settles into its retained observer instead of a
          // terminal report.
          const started = await callChildTool(child, "orchestrator_start", {
            title: "nested",
            planPath: childPlanPath(child),
            steps: ["row one", "row two", "row three"],
          });
          assert.match(started.text, /created with/, started.text);
          await dispatchIncidentRow(child, buildChild, "1");
          await acceptIncidentRow(child, "1");
          return;
        }
        // Turn 2 closes the roster (row 2 undone at preflight), seals the
        // run, publishes the failed report through the sealing tool result,
        // and DROPS the outer settle: only the bounded sample can read the
        // terminal record.
        const run = childOrchestratorRun(child);
        assert.ok(
          run.phase === "idle" || run.phase === "running",
          `turn 2 starts from the open run (got ${String(run.phase)})`,
        );
        await disposeIncidentRow(
          child,
          {
            kind: "dispose",
            basis: "preflight",
            dispositionKind: "unresolved",
            reason: "the required measurement was never consented",
          },
          "2",
        );
        await dispatchIncidentRow(child, buildChild, "3");
        await acceptIncidentRow(child, "3");
        assert.equal(
          childOrchestratorRun(child).phase,
          "incomplete",
          "the roster seals incomplete",
        );
        child.settleMode = "suppress";
      },
    });
    try {
      if (lane === "supervisor") seedSupervisorLane(fixture);
      await bootRoot(fixture, {
        schedule: () => ({ cancel() {} }),
        settlement: {
          sampleMs: 1_000,
          setTimer: sched.setTimer,
          now: sched.now,
          // A positive grace keeps the normal between-turn gap a bounded
          // wait instead of an immediate tracking failure, so the retained
          // observer is still armed when turn 2 seals the run.
          reconcileGraceMs: 90_000,
        },
      });
      await approveAndRun(fixture);
      await ticks();

      const orchestratorChild = orchestratorChildOf(fixture);
      assert.equal(turns.get(orchestratorChild), 1, "turn 1 ran once");
      await (
        orchestratorChild.raw as {
          followUp: (text: string) => Promise<void>;
        }
      ).followUp("The remaining rows are closed; finish the native run.");
      await fixture.hosted.waitUntilIdle();
      await ticks();
      assert.ok(
        (turns.get(orchestratorChild) ?? 0) >= 2,
        "turn 2 closed the roster",
      );

      // The child's own agent_end backstop must dedupe against the report
      // the sealing tool result already published: one exact terminal record.
      await orchestratorChild.pi.emit(
        "agent_end",
        {},
        orchestratorChild.ctx,
      );
      assert.equal(
        childTerminalReports(orchestratorChild).filter(
          (report) => report.kind === "failed",
        ).length,
        1,
        `${lane}: the agent_end backstop does not duplicate the terminal report`,
      );

      // The dropped settle: the bounded sample reads the failed report and
      // delivers the closed failure without charging the silence window.
      sched.advance(1_000);
      await ticks();
      assertClosedFailureDelivered(fixture, lane);
      await assertOneDecisionDelivered(fixture, lane);

      // Further samples and the full silence window change nothing: the
      // delivered failure is stable and no second decision or child appears.
      sched.advance(1_000);
      sched.advance(25 * 60_000);
      await ticks();
      assertClosedFailureDelivered(fixture, lane);
      assert.equal(
        fixture.hosted.children.filter(
          (child) => childRole(child) === "orchestrator",
        ).length,
        1,
        `${lane}: no blind restart is admitted after the delivered failure`,
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test("pause/resume restores a waiting Orchestrator without a redundant prompt", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    const buildChild = makeFakeOrchestratorChildFactory({
      settleOnPrompt: false,
      todos: [{ text: "row one", status: "completed" }],
    });
    const orchestratorPrompts: string[] = [];
    let orchestratorChildRef: HostedChild | undefined;
    const fixture = writeDirectorRootFixture({
      createOrchestratorChild: buildChild.factory as never,
      script: async (child, text) => {
        if (childRole(child) !== "orchestrator") return;
        orchestratorChildRef = child;
        orchestratorPrompts.push(text);
        const turn = orchestratorPrompts.length;
        if (turn === 1) {
          const started = await callChildTool(child, "orchestrator_start", {
            title: "nested",
            planPath: childPlanPath(child),
            steps: ["row one", "row two"],
          });
          assert.match(started.text, /created with/, started.text);
          const first = await callChildTool(child, "orchestrator_dispatch", {
            rowRef: "1",
            instructions: "Do row one.",
          });
          assert.equal(first.details.code, undefined, first.text);
          const build1 = buildChild.created[0];
          assert.ok(build1, "row one has a Build child");
          build1.emit({
            type: "tool_execution_end",
            toolCallId: "edit-1",
            toolName: "edit",
            args: { path: "src/row-1.ts" },
            durationMs: 1,
            isError: false,
          });
          build1.settle("Row one is complete.");
          await ticks();
          const run = childOrchestratorRun(child);
          const row1 = run.rows.find((candidate) => candidate.ref === "1")!;
          const accepted = await callChildTool(child, "orchestrator_accept", {
            rowRef: "1",
            expectedRunId: run.runId,
            expectedAttemptId: row1.attempts.at(-1)!.attemptId,
            expectedRevision: row1.revision,
            evidenceSummary: "reviewed the row one report",
          });
          assert.equal(accepted.details.code, undefined, accepted.text);
          // Leave row two actively running in its Build child: the incident
          // shape has accepted native rows plus an owned active descendant.
          const second = await callChildTool(child, "orchestrator_dispatch", {
            rowRef: "2",
            instructions: "Do row two.",
          });
          assert.equal(second.details.code, undefined, second.text);
          return;
        }
        // Turn two runs after the Director resumes the waiting child. Finish
        // the remaining accepted row and let the terminal report settle the
        // SAME attempt/turn token that was preserved across the pause.
        await ticks();
        const run = childOrchestratorRun(child);
        const row2 = run.rows.find((candidate) => candidate.ref === "2")!;
        const accepted = await callChildTool(child, "orchestrator_accept", {
          rowRef: "2",
          expectedRunId: run.runId,
          expectedAttemptId: row2.attempts.at(-1)!.attemptId,
          expectedRevision: row2.revision,
          evidenceSummary: "reviewed the row two report",
        });
        assert.equal(accepted.details.code, undefined, accepted.text);
      },
    });
    try {
      if (lane === "supervisor") {
        const branch = fixture.ctx.sessionManager.getBranch() as Array<{
          data: Record<string, unknown>;
        }>;
        branch[0]!.data.directorRun = {
          version: 3,
          engine: "supervisor",
          record: {
            version: 1,
            revision: 0,
            run: { ...fixture.run, phase: "ready" },
          },
        };
      }
      await bootRoot(fixture);
      await approveAndRun(fixture);
      await ticks();
      assert.equal(orchestratorPrompts.length, 1);
      const firstRun = childOrchestratorRun(orchestratorChildRef!);
      assert.ok(
        firstRun.rows[0]?.attempts.at(-1)?.attemptId,
        "row one was accepted before the active row",
      );

      const build2 = buildChild.created[1];
      assert.ok(build2, "row two has a Build child");
      assert.equal(build2.promptCalls, 1);

      await fixture.pi.commands["director"].handler("pause", fixture.ctx);
      const pausedState = rootWorkflowState(fixture);
      const pausedRun = lane === "supervisor"
        ? ((pausedState.directorRun as { record?: { run?: { phase?: string } } }).record?.run)
        : (pausedState.directorRun as { phase?: string });
      assert.equal(pausedRun?.phase, "paused", `${lane}: pause recorded`);

      await fixture.pi.commands["director"].handler("resume", fixture.ctx);
      await ticks();
      const resumedState = rootWorkflowState(fixture);
      const resumedRun = lane === "supervisor"
        ? ((resumedState.directorRun as {
            record?: {
              run?: {
                phase?: string;
                rows?: Array<Record<string, unknown>>;
              };
            };
          }).record?.run)
        : (resumedState.directorRun as {
            phase?: string;
            rows?: Array<Record<string, unknown>>;
          });
      assert.equal(resumedRun?.phase, "running", `${lane}: resume restored run`);
      assert.notEqual(
        resumedRun?.rows?.[0]?.status,
        "failed",
        `${lane}: no false waiting/tracking refusal`,
      );
      assert.equal(
        orchestratorPrompts.length,
        1,
        `${lane}: the waiting Orchestrator was not sent a redundant prompt`,
      );
      assert.equal(
        build2.promptCalls,
        2,
        `${lane}: the paused Builder was resumed exactly once`,
      );

      // The resumed Build report drives the SAME turn token; the terminal
      // report is therefore current, not stale_attempt.
      build2.emit({
        type: "tool_execution_end",
        toolCallId: "edit-2",
        toolName: "edit",
        args: { path: "src/row-2.ts" },
        durationMs: 1,
        isError: false,
      });
      build2.settle("Row two is complete.");
      await ticks();
      await (
        orchestratorChildRef!.raw as { followUp: (text: string) => Promise<void> }
      ).followUp("The resumed Build row settled; finish the native run.");
      await ticks();
      await fixture.hosted.waitUntilIdle();
      await ticks();
      const finalState = rootWorkflowState(fixture);
      const finalRun = lane === "supervisor"
        ? ((finalState.directorRun as {
            record?: {
              run?: {
                phase?: string;
                rows?: Array<Record<string, unknown>>;
              };
            };
          }).record?.run)
        : (finalState.directorRun as {
            phase?: string;
            rows?: Array<Record<string, unknown>>;
          });
      assert.notEqual(
        finalRun?.rows?.[0]?.status,
        "failed",
        `${lane}: the eventual report is current, not stale`,
      );
      assert.equal(
        typeof (finalRun?.rows?.[0]?.nativeReceipt as { nativeRunId?: unknown } | undefined)
          ?.nativeRunId,
        "string",
        `${lane}: the terminal report recorded its exact native receipt`,
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test("direct pause with no retained descendant resumes with the role-correct warm continuation", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    for (const role of ["planner", "orchestrator"] as const) {
      const prompts: string[] = [];
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fixture = writeDirectorRootFixture({
        ...(role === "planner"
          ? {
              row: {
                status: "pending",
                plannerAttempts: 0,
                attempts: [],
                currentAttemptId: undefined,
                currentTurnToken: undefined,
                planPath: undefined,
                planHash: undefined,
                planHashBody: undefined,
                reviewVerdict: undefined,
              },
            }
          : {}),
        script: async (child, text) => {
          if (childRole(child) !== role) return;
          prompts.push(text);
          if (prompts.length === 1) await gate;
        },
      });
      const notices: string[] = [];
      const ui = fixture.ctx.ui as {
        notify?: (text: string, level?: string) => void;
      };
      const originalNotify = ui.notify;
      ui.notify = (text, level) => {
        notices.push(text);
        originalNotify?.(text, level);
      };
      try {
        if (lane === "supervisor") {
          const branch = fixture.ctx.sessionManager.getBranch() as Array<{
            data: Record<string, unknown>;
          }>;
          branch[0]!.data.directorRun = {
            version: 3,
            engine: "supervisor",
            record: {
              version: 1,
              revision: 0,
              run: { ...fixture.run, phase: "ready" },
            },
          };
        }
        await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
        const started = await callTool(
          fixture,
          role === "orchestrator" ? "director_approve" : "director_dispatch",
        );
        assert.equal(started.details.code, undefined, started.text);
        await ticks();
        assert.equal(prompts.length, 1, `${role}/${lane}: first prompt admitted`);

        await fixture.pi.commands["director"].handler("pause", fixture.ctx);
        release?.();
        await fixture.hosted.waitUntilIdle();
        await ticks();
        const pausedState = rootWorkflowState(fixture);
        const pausedRun =
          lane === "supervisor"
            ? (pausedState.directorRun as { record?: { run?: { phase?: string } } })
                .record?.run
            : (pausedState.directorRun as { phase?: string });
        assert.equal(pausedRun?.phase, "paused", `${role}/${lane}: paused`);

        await fixture.pi.commands["director"].handler("resume", fixture.ctx);
        await ticks();
        assert.equal(
          prompts.length,
          2,
          `${role}/${lane}: one warm prompt (notices: ${notices.join(" | ")})`,
        );
        const expected =
          role === "orchestrator"
            ? "Continue the assigned row from where you stopped. Keep your task-local TODO list current, then finish with the row report."
            : "Continue the assigned milestone from where you stopped. Finish with plan_ready or a question.";
        assert.equal(prompts[1], expected, `${role}/${lane}: role-correct continuation`);
      } finally {
        release?.();
        fixture.cleanup();
      }
    }
  }
});

test("one queued steer is delivered exactly once by a warm resume", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    for (const role of ["planner", "orchestrator"] as const) {
      const prompts: string[] = [];
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fixture = writeDirectorRootFixture({
        ...(role === "planner"
          ? {
              row: {
                status: "pending",
                plannerAttempts: 0,
                attempts: [],
                currentAttemptId: undefined,
                currentTurnToken: undefined,
                planPath: undefined,
                planHash: undefined,
                planHashBody: undefined,
                reviewVerdict: undefined,
              },
            }
          : {}),
        script: async (child, text) => {
          if (childRole(child) !== role) return;
          prompts.push(text);
          if (prompts.length === 1) await gate;
        },
      });
      try {
        if (lane === "supervisor") {
          const branch = fixture.ctx.sessionManager.getBranch() as Array<{
            data: Record<string, unknown>;
          }>;
          branch[0]!.data.directorRun = {
            version: 3,
            engine: "supervisor",
            record: {
              version: 1,
              revision: 0,
              run: { ...fixture.run, phase: "ready" },
            },
          };
        }
        await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
        const started = await callTool(
          fixture,
          role === "orchestrator" ? "director_approve" : "director_dispatch",
        );
        assert.equal(started.details.code, undefined, started.text);
        await ticks();
        await fixture.pi.commands["director"].handler("pause", fixture.ctx);
        const queued = `Queued instruction for the ${role}.`;
        const steered = await callTool(fixture, "director_steer", {
          text: queued,
        });
        assert.equal(
          steered.details.code,
          undefined,
          `${role}/${lane}: steer queued while paused: ${steered.text}`,
        );
        release?.();
        await fixture.hosted.waitUntilIdle();
        await ticks();
        await fixture.pi.commands["director"].handler("resume", fixture.ctx);
        await ticks();
        assert.equal(prompts.length, 2, `${role}/${lane}: exactly one warm prompt`);
        assert.equal(prompts[1], queued, `${role}/${lane}: queued steer delivered once`);
      } finally {
        release?.();
        fixture.cleanup();
      }
    }
  }
});

test("a missing or mismatched nested projection falls back to the warm continuation", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    for (const variant of ["absent", "mismatched"] as const) {
      const buildChild = makeFakeOrchestratorChildFactory({
        settleOnPrompt: false,
        todos: [{ text: "row one", status: "completed" }],
      });
      const orchestratorPrompts: string[] = [];
      let orchestratorChildRef: HostedChild | undefined;
      const fixture = writeDirectorRootFixture({
        createOrchestratorChild: buildChild.factory as never,
        script: async (child, text) => {
          if (childRole(child) !== "orchestrator") return;
          orchestratorChildRef = child;
          orchestratorPrompts.push(text);
          if (orchestratorPrompts.length !== 1) return;
          const started = await callChildTool(child, "orchestrator_start", {
            title: "nested",
            planPath: childPlanPath(child),
            steps: ["row one"],
          });
          assert.match(started.text, /created with/, started.text);
          const dispatched = await callChildTool(child, "orchestrator_dispatch", {
            rowRef: "1",
            instructions: "Do row one.",
          });
          assert.equal(dispatched.details.code, undefined, dispatched.text);
        },
      });
      try {
        if (lane === "supervisor") {
          const branch = fixture.ctx.sessionManager.getBranch() as Array<{
            data: Record<string, unknown>;
          }>;
          branch[0]!.data.directorRun = {
            version: 3,
            engine: "supervisor",
            record: {
              version: 1,
              revision: 0,
              run: { ...fixture.run, phase: "ready" },
            },
          };
        }
        await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
        await approveAndRun(fixture);
        await ticks();
        const orchestrator = orchestratorChildRef;
        assert.ok(orchestrator, `${variant}/${lane}: hosted Orchestrator exists`);
        const build = buildChild.created[0];
        assert.ok(build, `${variant}/${lane}: Build child exists`);
        await fixture.pi.commands["director"].handler("pause", fixture.ctx);

        const lease = readNestedRunLease(
          (orchestrator.ctx as { sessionManager?: unknown }).sessionManager,
        );
        assert.ok(lease, `${variant}/${lane}: Orchestrator lease exists`);
        if (variant === "absent") {
          assert.equal(attachNestedRunReader(lease, () => undefined), true);
        } else {
          assert.equal(
            attachNestedRunReader(lease, () => ({
              sampledAt: Date.now(),
              pendingWork: false,
              pendingWake: false,
              activeWork: false,
              owesReceipt: false,
              childPhase: "paused",
              identity: { attemptId: "wrong-attempt" },
            })),
            true,
          );
        }

        await fixture.pi.commands["director"].handler("resume", fixture.ctx);
        await ticks();
        assert.equal(
          orchestratorPrompts.length,
          2,
          `${variant}/${lane}: warm continuation is used instead of waiting restore`,
        );
        assert.equal(
          orchestratorPrompts[1],
          "Continue the assigned row from where you stopped. Keep your task-local TODO list current, then finish with the row report.",
          `${variant}/${lane}: Orchestrator fallback text`,
        );
        assert.equal(
          build.promptCalls,
          2,
          `${variant}/${lane}: the paused Builder was still resumed once`,
        );
      } finally {
        fixture.cleanup();
      }
    }
  }
});

test("a report produced at the pause boundary is drained exactly once before any new turn", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    const prompts: string[] = [];
    let childRef: HostedChild | undefined;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = writeDirectorRootFixture({
      row: {
        status: "pending",
        plannerAttempts: 0,
        attempts: [],
        currentAttemptId: undefined,
        currentTurnToken: undefined,
        planPath: undefined,
        planHash: undefined,
        planHashBody: undefined,
        reviewVerdict: undefined,
      },
      script: async (child, text) => {
        if (childRole(child) !== "planner") return;
        childRef = child;
        prompts.push(text);
        if (prompts.length === 1) await gate;
      },
    });
    try {
      if (lane === "supervisor") {
        const branch = fixture.ctx.sessionManager.getBranch() as Array<{
          data: Record<string, unknown>;
        }>;
        branch[0]!.data.directorRun = {
          version: 3,
          engine: "supervisor",
          record: {
            version: 1,
            revision: 0,
            run: { ...fixture.run, phase: "ready" },
          },
        };
      }
      await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
      const started = await callTool(fixture, "director_dispatch");
      assert.equal(started.details.code, undefined, started.text);
      await ticks();
      assert.equal(prompts.length, 1, `${lane}: one admitted Planner prompt`);

      await fixture.pi.commands["director"].handler("pause", fixture.ctx);
      release?.();
      await fixture.hosted.waitUntilIdle();
      await ticks();
      assert.ok(childRef, `${lane}: hosted Planner exists`);
      // The child writes a terminal report after the pause but before resume.
      appendPlannerPlanReport(childRef, { planPath: fixture.planPath });

      await fixture.pi.commands["director"].handler("resume", fixture.ctx);
      await ticks();
      const state = rootWorkflowState(fixture);
      const run =
        lane === "supervisor"
          ? ((state.directorRun as {
              record?: {
                run?: { rows?: Array<Record<string, unknown>>; phase?: string };
                pendingDecision?: { kind?: string };
              };
            }).record)
          : undefined;
      const rows =
        lane === "supervisor"
          ? run?.run?.rows
          : (state.directorRun as { rows?: Array<Record<string, unknown>> })
              ?.rows;
      assert.equal(
        rows?.[0]?.status,
        "plan_ready",
        `${lane}: the boundary report was recorded once`,
      );
      assert.equal(
        prompts.length,
        1,
        `${lane}: the drained report never starts a new turn`,
      );
      if (lane === "supervisor") {
        assert.equal(
          run?.pendingDecision?.kind,
          "plan_assessment",
          "the drained report delivered one semantic decision",
        );
      } else {
        const wakes = fixture.pi.sent.filter(
          (entry) =>
            (entry.content as { customType?: string } | undefined)
              ?.customType === "workflow-director-decision",
        );
        assert.equal(
          wakes.length,
          1,
          "the drained report delivered exactly one Director wake",
        );
      }
    } finally {
      release?.();
      fixture.cleanup();
    }
  }
});

test("pause while a report decision is pending re-arms without a duplicate initial send", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    const buildChild = makeFakeOrchestratorChildFactory({
      onPrompt: async () => {
        throw new Error("builder failed before work");
      },
    });
    const orchestratorPrompts: string[] = [];
    let orchestratorChildRef: HostedChild | undefined;
    const fixture = writeDirectorRootFixture({
      createOrchestratorChild: buildChild.factory as never,
      script: async (child, text) => {
        if (childRole(child) !== "orchestrator") return;
        orchestratorChildRef = child;
        orchestratorPrompts.push(text);
        if (orchestratorPrompts.length !== 1) return;
        const started = await callChildTool(child, "orchestrator_start", {
          title: "nested",
          planPath: childPlanPath(child),
          steps: ["row one"],
        });
        assert.match(started.text, /created with/, started.text);
        await callChildTool(child, "orchestrator_dispatch", {
          rowRef: "1",
          instructions: "Do row one.",
        });
        await ticks();
      },
    });
    try {
      if (lane === "supervisor") {
        const branch = fixture.ctx.sessionManager.getBranch() as Array<{
          data: Record<string, unknown>;
        }>;
        branch[0]!.data.directorRun = {
          version: 3,
          engine: "supervisor",
          record: {
            version: 1,
            revision: 0,
            run: { ...fixture.run, phase: "ready" },
          },
        };
      }
      await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
      await approveAndRun(fixture);
      await ticks();
      const orchestrator = orchestratorChildRef;
      assert.ok(orchestrator, `${lane}: hosted Orchestrator exists`);
      const reportSends = () =>
        orchestrator.pi.sent.filter(
          (entry) =>
            (entry.content as { customType?: string } | undefined)
              ?.customType === "workflow-orchestrator-report",
        );
      assert.equal(
        reportSends().length,
        1,
        `${lane}: the failed Build report armed one initial wake`,
      );
      assert.equal(orchestratorPrompts.length, 1, `${lane}: dispatch turn only`);

      const notices: string[] = [];
      const ui = fixture.ctx.ui as {
        notify?: (text: string, level?: string) => void;
      };
      const originalNotify = ui.notify;
      ui.notify = (text, level) => {
        notices.push(text);
        originalNotify?.(text, level);
      };
      await fixture.pi.commands["director"].handler("pause", fixture.ctx);
      const pausedState = rootWorkflowState(fixture);
      const pausedRun =
        lane === "supervisor"
          ? (pausedState.directorRun as { record?: { run?: { phase?: string } } })
              .record?.run
          : (pausedState.directorRun as { phase?: string });
      assert.equal(pausedRun?.phase, "paused", `${lane}: paused`);
      assert.equal(
        reportSends().length,
        1,
        `${lane}: parking does not resend the initial report wake`,
      );

      await fixture.pi.commands["director"].handler("resume", fixture.ctx);
      await ticks();
      const resumedState = rootWorkflowState(fixture);
      const resumedRun =
        lane === "supervisor"
          ? (resumedState.directorRun as {
              record?: { run?: { phase?: string } };
            }).record?.run
          : (resumedState.directorRun as { phase?: string });
      assert.equal(resumedRun?.phase, "running", `${lane}: resume proceeded`);
      assert.ok(
        !notices.some((text) => /waiting on nested|registered wake|owed receipt/i.test(text)),
        `${lane}: no false waiting refusal (${notices.join(" | ")})`,
      );
      assert.equal(
        reportSends().length,
        1,
        `${lane}: re-arm never repeats the initial report send`,
      );
      assert.equal(
        orchestratorPrompts.length,
        2,
        `${lane}: warm continuation admitted once`,
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test("a reported-but-unaccepted nested row at the pause boundary blocks resume once", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    const buildChild = makeFakeOrchestratorChildFactory({
      settleOnPrompt: false,
      todos: [{ text: "row one", status: "completed" }],
    });
    const orchestratorPrompts: string[] = [];
    let orchestratorChildRef: HostedChild | undefined;
    const fixture = writeDirectorRootFixture({
      createOrchestratorChild: buildChild.factory as never,
      script: async (child, text) => {
        if (childRole(child) !== "orchestrator") return;
        orchestratorChildRef = child;
        orchestratorPrompts.push(text);
        if (orchestratorPrompts.length !== 1) return;
        const started = await callChildTool(child, "orchestrator_start", {
          title: "nested",
          planPath: childPlanPath(child),
          steps: ["row one"],
        });
        assert.match(started.text, /created with/, started.text);
        const dispatched = await callChildTool(child, "orchestrator_dispatch", {
          rowRef: "1",
          instructions: "Do row one.",
        });
        assert.equal(dispatched.details.code, undefined, dispatched.text);
        const build = buildChild.created[0];
        assert.ok(build, "the Orchestrator dispatched one Build child");
        build.emit({
          type: "tool_execution_end",
          toolCallId: "edit-1",
          toolName: "edit",
          args: { path: "src/row-1.ts" },
          durationMs: 1,
          isError: false,
        });
        build.settle("Row one is complete.");
        await ticks();
        // Deliberately leave the row reported but unaccepted.
      },
    });
    try {
      if (lane === "supervisor") {
        const branch = fixture.ctx.sessionManager.getBranch() as Array<{
          data: Record<string, unknown>;
        }>;
        branch[0]!.data.directorRun = {
          version: 3,
          engine: "supervisor",
          record: {
            version: 1,
            revision: 0,
            run: { ...fixture.run, phase: "ready" },
          },
        };
      }
      await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
      await approveAndRun(fixture);
      await ticks();
      const orchestrator = orchestratorChildRef;
      assert.ok(orchestrator, `${lane}: hosted Orchestrator exists`);
      const reportSends = () =>
        orchestrator.pi.sent.filter(
          (entry) =>
            (entry.content as { customType?: string } | undefined)
              ?.customType === "workflow-orchestrator-report",
        );
      assert.equal(
        reportSends().length,
        1,
        `${lane}: one report was recorded and armed one wake`,
      );
      await fixture.pi.commands["director"].handler("pause", fixture.ctx);

      const notices: string[] = [];
      const ui = fixture.ctx.ui as {
        notify?: (text: string, level?: string) => void;
      };
      const originalNotify = ui.notify;
      ui.notify = (text, level) => {
        notices.push(text);
        originalNotify?.(text, level);
      };
      await fixture.pi.commands["director"].handler("resume", fixture.ctx);
      await ticks();
      const state = rootWorkflowState(fixture);
      const run =
        lane === "supervisor"
          ? (state.directorRun as { record?: { run?: { phase?: string } } })
              .record?.run
          : (state.directorRun as { phase?: string });
      assert.equal(run?.phase, "paused", `${lane}: the owed receipt keeps the hold`);
      assert.ok(
        notices.some((text) => /owed receipt|waiting on nested/i.test(text)),
        `${lane}: the refusal names the owed receipt (${notices.join(" | ")})`,
      );
      assert.equal(
        orchestratorPrompts.length,
        1,
        `${lane}: no warm prompt while the report is unaccepted`,
      );
      assert.equal(
        reportSends().length,
        1,
        `${lane}: the report is never duplicated`,
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test("reload while paused never resurrects the memory-only scope", async () => {
  for (const lane of ["legacy", "supervisor"] as const) {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = writeDirectorRootFixture({
      script: async (child) => {
        if (childRole(child) === "orchestrator") await gate;
      },
    });
    let second: DirectorRoot | undefined;
    try {
      if (lane === "supervisor") {
        const branch = first.ctx.sessionManager.getBranch() as Array<{
          data: Record<string, unknown>;
        }>;
        branch[0]!.data.directorRun = {
          version: 3,
          engine: "supervisor",
          record: {
            version: 1,
            revision: 0,
            run: { ...first.run, phase: "ready" },
          },
        };
      }
      await bootRoot(first, { schedule: () => ({ cancel() {} }) });
      const approved = await callTool(first, "director_approve");
      assert.equal(approved.details.code, undefined, approved.text);
      await ticks();
      await first.pi.commands["director"].handler("pause", first.ctx);
      const persisted = rootWorkflowState(first).directorRun;
      assert.ok(persisted, `${lane}: the paused run is persisted`);
      release?.();
      await first.hosted.waitUntilIdle();
      await ticks();

      second = writeDirectorRootFixture({ script: async () => {} });
      const secondBranch = second.ctx.sessionManager.getBranch() as Array<{
        data: Record<string, unknown>;
      }>;
      secondBranch[0]!.data.directorRun = persisted;
      const notices: string[] = [];
      const ui = second.ctx.ui as {
        notify?: (text: string, level?: string) => void;
      };
      const originalNotify = ui.notify;
      ui.notify = (text, level) => {
        notices.push(text);
        originalNotify?.(text, level);
      };
      await bootRoot(second, { schedule: () => ({ cancel() {} }) });
      assert.equal(
        second.hosted.children.length,
        0,
        `${lane}: reload starts no child automatically`,
      );
      await second.pi.commands["director"].handler("status", second.ctx);
      assert.ok(
        notices.some((text) =>
          /phase interrupted|blocked — the last attempt did not produce a terminal report/i.test(
            text,
          ),
        ),
        `${lane}: the paused phase is normalized to interrupted (${notices.join(" | ")})`,
      );
      assert.ok(
        !notices.some((text) => /phase paused/i.test(text)),
        `${lane}: reload never presents the paused phase as live (${notices.join(" | ")})`,
      );
      notices.length = 0;
      await second.pi.commands["director"].handler("resume", second.ctx);
      assert.ok(
        !notices.some((text) => /still waiting on its resumed nested work/i.test(text)),
        `${lane}: reload does not replay the memory-only tree resume (${notices.join(" | ")})`,
      );
    } finally {
      release?.();
      second?.cleanup();
      first.cleanup();
    }
  }
});

test("a Builder pausePending keeps the Director pause pausing and refuses resume", async () => {
  const buildChild = makeFakeOrchestratorChildFactory({
    settleOnPrompt: false,
    holdAbort: true,
  });
  const fixture = writeDirectorRootFixture({
    createOrchestratorChild: buildChild.factory as never,
    script: async (child) => {
      if (childRole(child) !== "orchestrator") return;
      const started = await callChildTool(child, "orchestrator_start", {
        title: "nested",
        planPath: childPlanPath(child),
        steps: ["row one"],
      });
      assert.match(started.text, /created with/, started.text);
      const dispatched = await callChildTool(child, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
      assert.equal(dispatched.details.code, undefined, dispatched.text);
    },
  });
  try {
    await bootRoot(fixture);
    await approveAndRun(fixture);
    await ticks();
    const build = buildChild.created[0];
    assert.ok(build, "the dispatched Build child exists");
    const notices: string[] = [];
    const ui = fixture.ctx.ui as {
      notify?: (text: string, level?: string) => void;
    };
    const originalNotify = ui.notify;
    ui.notify = (text, level) => {
      notices.push(text);
      originalNotify?.(text, level);
    };
    await fixture.pi.commands["director"].handler("pause", fixture.ctx);
    assert.ok(
      notices.some((text) => /Still pausing/.test(text)),
      `the pause names its pausing blocker: ${notices.join(" | ")}`,
    );
    const paused = rootWorkflowState(fixture).directorRun as {
      phase?: string;
      rows?: Array<Record<string, unknown>>;
    };
    assert.equal(paused.phase, "paused");
    await fixture.pi.commands["director"].handler("resume", fixture.ctx);
    await ticks();
    assert.ok(
      notices.some((text) => /still pausing/i.test(text)),
      "resume refuses and names the pausing blocker",
    );
    assert.equal(build.promptCalls, 1, "no resume prompt before acknowledgement");
    const still = rootWorkflowState(fixture).directorRun as { phase?: string };
    assert.equal(still.phase, "paused");
    build.releaseAbort();
    await ticks();
  } finally {
    fixture.cleanup();
  }
});

test("a refused nested-owner resume keeps the scope paused with owner_resume_refused", async () => {
  const buildChild = makeFakeOrchestratorChildFactory({ settleOnPrompt: false });
  const fixture = writeDirectorRootFixture({
    createOrchestratorChild: buildChild.factory as never,
    script: async (child) => {
      if (childRole(child) !== "orchestrator") return;
      await callChildTool(child, "orchestrator_start", {
        title: "nested",
        planPath: childPlanPath(child),
        steps: ["row one"],
      });
      const dispatched = await callChildTool(child, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
      assert.equal(dispatched.details.code, undefined, dispatched.text);
    },
  });
  try {
    await bootRoot(fixture);
    await approveAndRun(fixture);
    await ticks();
    const orchestrator = fixture.hosted.children.find(
      (child) => childRole(child) === "orchestrator",
    );
    assert.ok(orchestrator, "the retained Orchestrator exists");
    const build = buildChild.created[0];
    assert.ok(build, "the active Build child exists");
    await fixture.pi.commands["director"].handler("pause", fixture.ctx);
    const notice: string[] = [];
    const ui = fixture.ctx.ui as {
      notify?: (text: string, level?: string) => void;
    };
    const originalNotify = ui.notify;
    ui.notify = (text, level) => {
      notice.push(text);
      originalNotify?.(text, level);
    };
    const lease = readNestedRunLease(
      (orchestrator.ctx as { sessionManager?: unknown }).sessionManager,
    );
    assert.ok(lease, "the hosted Orchestrator has a nested lease");
    revokeNestedRunPort(lease);
    await fixture.pi.commands["director"].handler("resume", fixture.ctx);
    await ticks();
    const run = rootWorkflowState(fixture).directorRun as { phase?: string };
    assert.equal(run.phase, "paused", "owner refusal keeps the scope paused");
    assert.equal(build.promptCalls, 1, "no resumed Build prompt on owner refusal");
    assert.ok(
      notice.some((text) => /owner .* refused/i.test(text)),
      `the refusal names the owner: ${notice.join(" | ")}`,
    );
  } finally {
    fixture.cleanup();
  }
});

test("an abort drains the retained child and clears the custody blocker", async () => {
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      await callChildTool(child, "orchestrator_start", {
        title: "nested",
        planPath: childPlanPath(child),
        steps: ["row one"],
      });
      const dispatched = await callChildTool(child, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
      assert.match(dispatched.text, /Dispatched row 1/);
    },
  });
  try {
    await bootRoot(fixture);
    await approveAndRun(fixture);
    const child = fixture.hosted.children.find((entry) =>
      entry.entries.some((item) =>
        (item.data as { role?: string } | undefined)?.role === "orchestrator",
      ),
    );
    assert.ok(child, "the Orchestrator child exists");

    const aborted = await callTool(fixture, "director_abort", {
      reason: "operator abort",
    });
    assert.match(aborted.text, /aborted/i);
    // Give the scoped drain its bounded wait.
    await new Promise((resolve) => setTimeout(resolve, 80));

    const state = rootWorkflowState(fixture);
    const directorRun = state.directorRun as
      | { phase?: string; rows?: Array<Record<string, unknown>> }
      | undefined;
    assert.equal(directorRun?.phase, "interrupted");
    const blocker = directorRun?.rows?.[0]?.custodyBlocker as
      | { phase?: string }
      | undefined;
    assert.ok(
      blocker === undefined || blocker.phase === "released",
      "a verified drain resolves the blocker (released provenance, never active)",
    );

    const status = await callTool(fixture, "director_status");
    assert.doesNotMatch(status.text, /CUSTODY (RELEASING|UNCONFIRMED)/);
  } finally {
    fixture.cleanup();
  }
});

test("root abort: no successor write after the abort and no resurrection on resume", async () => {
  // The Orchestrator dispatches Build work and stays retained (waiting), so
  // the root abort happens while a child is live.
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      await callChildTool(child, "orchestrator_start", {
        title: "nested",
        planPath: childPlanPath(child),
        steps: ["row one"],
      });
      await callChildTool(child, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
    },
  });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 4,
        run: { ...fixture.run, phase: "ready" },
      },
    };
    await bootRoot(fixture);
    const approved = await callTool(fixture, "director_approve");
    assert.equal(approved.details.code, undefined, approved.text);
    await fixture.hosted.waitUntilIdle();
    await new Promise((resolve) => setTimeout(resolve, 80));

    const aborted = await callTool(fixture, "director_abort", {
      reason: "operator abort",
    });
    assert.match(aborted.text, /abort/i);
    await new Promise((resolve) => setTimeout(resolve, 80));

    const envelope = () =>
      rootWorkflowState(fixture).directorRun as {
        version?: number;
        record?: {
          revision?: number;
          run?: { phase?: string };
          activeOperation?: unknown;
        };
      };
    const afterAbort = envelope();
    assert.equal(afterAbort.version, 3);
    assert.equal(
      afterAbort.record?.run?.phase,
      "interrupted",
      "the aborted root is truthfully interrupted",
    );
    const revisionAfterAbort = afterAbort.record?.revision;
    assert.equal(typeof revisionAfterAbort, "number");
    assert.equal(
      afterAbort.record?.activeOperation,
      undefined,
      "the abort settles its operation",
    );

    // Negative: nothing writes a successor after the terminal abort.
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(
      envelope().record?.revision,
      revisionAfterAbort,
      "no successor write after the abort",
    );

    // Negative: an operator resume never resurrects the aborted run.
    const childrenBefore = fixture.hosted.children.length;
    await (fixture.pi.commands.director.handler(
      "resume",
      fixture.ctx,
    ) as Promise<void>);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(
      fixture.hosted.children.length,
      childrenBefore,
      "resume launches nothing after an abort",
    );
    assert.equal(
      envelope().record?.run?.phase,
      afterAbort.record?.run?.phase,
      "resume never resurrects the aborted run",
    );
  } finally {
    fixture.cleanup();
  }
});

test("director_dispatch no longer resets a failed row implicitly", async () => {
  const fixture = writeDirectorRootFixture({
    row: { status: "failed", notes: "prior failure" },
    script: async () => {},
  });
  try {
    await bootRoot(fixture);
    const dispatched = await callTool(fixture, "director_dispatch");
    assert.equal(dispatched.details.code, "retry_required");
    assert.equal(fixture.hosted.children.length, 0, "nothing was created");
    const state = rootWorkflowState(fixture);
    const row = (state.directorRun as { rows?: Array<Record<string, unknown>> })
      ?.rows?.[0];
    assert.equal(row?.status, "failed", "the row was not implicitly reset");
  } finally {
    fixture.cleanup();
  }
});

test("plan step 3.2: a transient child failure is retryable and never relaunches the same identity", async () => {
  let turns = 0;
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      turns += 1;
      // A rejected prompt, not a settled turn: the outer settle is dropped.
      child.settleMode = "suppress";
      throw new Error("503 Service Unavailable");
    },
  });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 4,
        run: { ...fixture.run, phase: "ready" },
      },
    };
    await bootRoot(fixture);
    const approved = await callTool(fixture, "director_approve");
    assert.equal(approved.details.code, undefined, approved.text);
    await fixture.hosted.waitUntilIdle();
    await new Promise((resolve) => setTimeout(resolve, 120));
    await ticks();

    const record = (rootWorkflowState(fixture).directorRun as {
      record?: {
        run?: { phase?: string; rows?: Array<Record<string, unknown>> };
        hold?: { kind?: string; failureKind?: string };
        pendingDecision?: { kind?: string };
      };
    }).record;
    const row = record?.run?.rows?.[0];
    // A transient provider failure pauses the run with a retryable class.
    assert.equal(record?.run?.phase, "paused");
    assert.equal(
      (row?.pause as { kind?: string } | undefined)?.kind,
      "transient",
    );
    assert.equal(
      (row?.lastFailure as { kind?: string } | undefined)?.kind,
      "transient",
    );
    assert.notEqual(row?.status, "accepted");
    assert.equal(
      fixture.hosted.children.filter((child) => childRole(child) === "orchestrator")
        .length,
      1,
      "exactly one launch for the admitted identity",
    );
    const launches = fixture.hosted.children.length;
    await ticks();
    assert.equal(
      fixture.hosted.children.length,
      launches,
      "a transient failure never relaunches automatically",
    );
    assert.equal(turns, 1, "the failing turn ran once");

    // Retryable: the operator retry verb is admitted for the transient class.
    const retried = await callTool(fixture, "director_retry");
    assert.notEqual(
      retried.details.code,
      "not_admitted",
      `transient failures are retryable: ${retried.text}`,
    );
  } finally {
    fixture.cleanup();
  }
});

test("a failed settlement stops automatic repetition until the operator retries", async () => {
  const fixture = writeDirectorRootFixture({
    row: { status: "pending" },
    script: async () => {},
  });
  try {
    await bootRoot(fixture);
    const dispatched = await callTool(fixture, "director_dispatch");
    assert.equal(
      dispatched.details.code,
      undefined,
      `director_dispatch must admit: ${dispatched.text}`,
    );
    await fixture.hosted.waitUntilIdle();
    await new Promise((resolve) => setTimeout(resolve, 80));

    const state = rootWorkflowState(fixture);
    const row = (state.directorRun as { rows?: Array<Record<string, unknown>> })
      ?.rows?.[0];
    assert.equal(row?.status, "failed", "a typed settlement failure fails the row");
    const wakes = fixture.pi.sent.filter(
      (entry) =>
        (entry.content as { customType?: string } | undefined)?.customType ===
        "workflow-director-decision",
    );
    assert.equal(
      wakes.length,
      1,
      "a typed failure wakes the Director with the recorded decision",
    );
    assert.equal(
      (rootWorkflowState(fixture).directorRun as { phase?: string }).phase,
      "paused",
      "the delivered decision leaves the run paused (resumable)",
    );

    const modelRetry = await callTool(fixture, "director_retry");
    assert.equal(modelRetry.details.code, "not_eligible");
    const pausedRun = rootWorkflowState(fixture).directorRun as {
      phase?: string;
      rows?: Array<Record<string, unknown>>;
    };
    assert.equal(pausedRun.phase, "paused", "a resumable failure pauses the run");
    const pause = pausedRun.rows?.[0]?.pause as
      | { reason?: unknown }
      | undefined;
    assert.equal(
      typeof pause?.reason,
      "string",
      "the pause records why it stopped",
    );
    assert.equal(
      ((rootWorkflowState(fixture).directorRun as { rows?: Array<Record<string, unknown>> })
        ?.rows?.[0]?.status),
      "failed",
      "a refused model retry mutates nothing",
    );

    await (fixture.pi.commands.director.handler("retry", fixture.ctx) as Promise<void>);
    const afterHost = rootWorkflowState(fixture);
    const hostRow = (afterHost.directorRun as { rows?: Array<Record<string, unknown>> })
      ?.rows?.[0];
    // The fixture row carries an approved plan, so the host retry preserves it
    // and resets to `approved` (a pending row would be a Planner retry).
    assert.ok(
      hostRow?.status === "pending" || hostRow?.status === "approved",
      `the host verb reset the row once (got ${String(hostRow?.status)})`,
    );
    const afterHostRetry = await callTool(fixture, "director_retry");
    assert.notEqual(
      afterHostRetry.details.code,
      "operator_recovery_required",
      "the host verb released the memory-only stop",
    );
  } finally {
    fixture.cleanup();
  }
});

test("a host retry schedules host progression and admits the recovered row", async () => {
  const fixture = writeDirectorRootFixture({
    row: {
      status: "pending",
      planPath: undefined,
      planHash: undefined,
      planHashBody: undefined,
      reviewVerdict: undefined,
    },
    script: async () => {},
  });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    const seed = branch[0]!.data.directorRun as Record<string, unknown>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: { version: 1, revision: 3, run: { ...seed, phase: "ready" } },
    };
    await bootRoot(fixture);
    const dispatched = await callTool(fixture, "director_dispatch");
    assert.equal(dispatched.details.code, undefined, dispatched.text);
    await fixture.hosted.waitUntilIdle();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const paused = rootWorkflowState(fixture).directorRun as {
      record?: { run?: { phase?: string } };
    };
    assert.equal(
      paused.record?.run?.phase,
      "paused",
      "the failed row pauses the run",
    );

    await (fixture.pi.commands.director.handler(
      "retry",
      fixture.ctx,
    ) as Promise<void>);
    const launchesBefore = fixture.hosted.children.length;
    await ticks();
    assert.ok(
      fixture.hosted.children.length > launchesBefore,
      "host progression admits the recovered row with no mechanical verb",
    );
  } finally {
    fixture.cleanup();
  }
});

test("a restored old-2/2 row recovers through the host verb without a reset attempt", async () => {
  const fixture = writeDirectorRootFixture({
    row: {
      status: "failed",
      orchestratorAttempts: 2,
      notes: "prior F0 failure",
    },
    script: async () => {},
  });
  try {
    seedPlanProvenance(fixture);
    await bootRoot(fixture);
    assert.equal(fixture.hosted.children.length, 0, "restore starts no child");
    assert.equal(
      fixture.pi.sent.filter(
        (entry) =>
          (entry.content as { customType?: string } | undefined)?.customType ===
          "workflow-director-decision",
      ).length,
      0,
      "restore schedules no automatic wake",
    );

    await (fixture.pi.commands.director.handler(
      "retry",
      fixture.ctx,
    ) as Promise<void>);
    let state = rootWorkflowState(fixture);
    let row = (state.directorRun as { rows?: Array<Record<string, unknown>> })
      ?.rows?.[0];
    assert.equal(row?.status, "approved");
    assert.equal(
      row?.orchestratorAttempts,
      2,
      "the host retry reserves no new attempt",
    );
    assert.equal(row?.planPath, fixture.planPath, "the artifact is preserved");
    assert.equal(fixture.hosted.children.length, 0, "the host retry launches nothing");

    const approve = await callTool(fixture, "director_approve");
    assert.equal(
      approve.details.code,
      undefined,
      `director_approve must admit above the old cap: ${approve.text}`,
    );
    await fixture.hosted.waitUntilIdle();
    state = rootWorkflowState(fixture);
    row = (state.directorRun as { rows?: Array<Record<string, unknown>> })
      ?.rows?.[0];
    assert.equal(
      row?.orchestratorAttempts,
      3,
      "approve admits exactly one new Orchestrator above the old ceiling",
    );
    assert.equal(fixture.hosted.children.length, 1, "exactly one new child");
  } finally {
    fixture.cleanup();
  }
});

test("unresolved custody wins over provenance for an old-2/2 row", async () => {
  const fixture = writeDirectorRootFixture({
    row: {
      status: "failed",
      orchestratorAttempts: 2,
      custodyBlocker: {
        attemptId: "1-orchestrator-2",
        turnToken: "1-orchestrator-2.1",
        childSessionId: "orchestrator-detached",
        phase: "unconfirmed",
        reason: "descendant release could not be verified",
        since: Date.now(),
      },
    },
    script: async () => {},
  });
  try {
    await bootRoot(fixture);
    const retried = await callTool(fixture, "director_retry");
    assert.equal(retried.details.code, "custody_release_pending");
    assert.match(retried.text, /\/director abort/);
    const row = (
      rootWorkflowState(fixture).directorRun as {
        rows?: Array<Record<string, unknown>>;
      }
    )?.rows?.[0];
    assert.equal(row?.status, "failed", "custody refusal mutates nothing");
    assert.equal(row?.orchestratorAttempts, 2);
    assert.equal(fixture.hosted.children.length, 0);

    // Plan step 3.11: while custody is unconfirmed no successor writer runs
    // and no closure is admitted; the blocker stays surfaced.
    const skipped = await callTool(fixture, "director_skip", {
      reason: "operator wants to close it",
    });
    assert.equal(
      skipped.details.code,
      "custody_release_unconfirmed",
      skipped.text,
    );
    const stillOpen = (
      rootWorkflowState(fixture).directorRun as {
        rows?: Array<Record<string, unknown>>;
      }
    )?.rows?.[0];
    assert.equal(
      stillOpen?.status,
      "failed",
      "an unconfirmed drain never closes the row",
    );
    assert.equal(fixture.hosted.children.length, 0, "no successor is admitted");
    const status = await callTool(fixture, "director_status");
    assert.match(status.text, /CUSTODY|unconfirmed/i);
  } finally {
    fixture.cleanup();
  }
});

test("operator abort confirms an unverified drain and aborts through the Supervisor record", async () => {
  const fixture = writeDirectorRootFixture({
    row: {
      status: "failed",
      orchestratorAttempts: 2,
      currentAttemptId: "1-orchestrator-2",
      currentTurnToken: "1-orchestrator-2.1",
      custodyBlocker: {
        attemptId: "1-orchestrator-2",
        turnToken: "1-orchestrator-2.1",
        childSessionId: "orchestrator-detached",
        phase: "unconfirmed",
        reason: "descendant release could not be verified",
        since: Date.now(),
      },
    },
    script: async () => {},
  });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    const seed = branch[0]!.data.directorRun as Record<string, unknown>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: { version: 1, revision: 3, run: seed },
    };
    await bootRoot(fixture);

    // The bounded retry verb is no longer fenced by engine name: custody is
    // the only refusal left on this row.
    const retried = await callTool(fixture, "director_retry");
    assert.notEqual(retried.details.code, "supervisor_lifecycle_unavailable");
    assert.equal(retried.details.code, "custody_release_pending");
    const command = fixture.pi.commands["director"];
    assert.ok(command, "the /director command is registered");
    await command.handler("abort", fixture.ctx);

    assert.equal(
      fixture.made.confirms.length,
      1,
      "the operator is asked exactly once",
    );
    assert.match(fixture.made.confirms[0]!.message, /orchestrator-detached/);

    const envelope = rootWorkflowState(fixture).directorRun as {
      record?: {
        run?: { phase?: string; rows?: Array<Record<string, unknown>> };
      };
    };
    const row = envelope.record?.run?.rows?.[0];
    const blocker = row?.custodyBlocker as Record<string, unknown> | undefined;
    assert.equal(blocker?.phase, "released");
    assert.equal(typeof blocker?.confirmedBy, "string");
    assert.equal(
      envelope.record?.run?.phase,
      "interrupted",
      "the typed abort transition ran",
    );
  } finally {
    fixture.cleanup();
  }
});

test("a 2/2 row without exact provenance refuses in place and skips UNDONE", async () => {
  const fixture = writeDirectorRootFixture({
    row: { status: "failed", orchestratorAttempts: 2 },
    script: async () => {},
  });
  try {
    await bootRoot(fixture);
    const retried = await callTool(fixture, "director_retry");
    assert.equal(retried.details.code, "legacy_provenance_missing");
    let row = (
      rootWorkflowState(fixture).directorRun as {
        rows?: Array<Record<string, unknown>>;
      }
    )?.rows?.[0];
    assert.equal(row?.status, "failed");
    assert.equal(row?.orchestratorAttempts, 2);
    assert.equal(fixture.hosted.children.length, 0);

    const skipped = await callTool(fixture, "director_skip", {
      reason: "operator closes F0 UNDONE",
    });
    assert.match(skipped.text, /skipped UNDONE/);
    row = (
      rootWorkflowState(fixture).directorRun as {
        rows?: Array<Record<string, unknown>>;
      }
    )?.rows?.[0];
    assert.equal(row?.status, "skipped");
    assert.equal(fixture.hosted.children.length, 0, "no recovery child or receipt");
  } finally {
    fixture.cleanup();
  }
});

test("changed exact bytes refuse a same-plan recovery", async () => {
  const fixture = writeDirectorRootFixture({
    row: { status: "failed", orchestratorAttempts: 2 },
    script: async () => {},
  });
  try {
    seedPlanProvenance(fixture);
    await bootRoot(fixture);
    fs.appendFileSync(fixture.planPath, "\n<!-- changed after review -->\n");
    const retried = await callTool(fixture, "director_retry");
    assert.equal(retried.details.code, "plan_changed");
    const row = (
      rootWorkflowState(fixture).directorRun as {
        rows?: Array<Record<string, unknown>>;
      }
    )?.rows?.[0];
    assert.equal(row?.status, "failed");
    assert.equal(row?.orchestratorAttempts, 2);
    assert.equal(
      fixture.hosted.children.length,
      0,
      "no launch from the drifted artifact",
    );
  } finally {
    fixture.cleanup();
  }
});

test("a moved Git baseline refuses a same-plan recovery", async () => {
  const fixture = writeDirectorRootFixture({
    row: { status: "failed", orchestratorAttempts: 2 },
    script: async () => {},
  });
  try {
    seedPlanProvenance(fixture);
    await bootRoot(fixture);
    fs.writeFileSync(path.join(fixture.cwd, "NEXT.md"), "next\n", "utf8");
    git(fixture.cwd, ["add", "NEXT.md"]);
    git(fixture.cwd, ["commit", "-q", "-m", "baseline drift"]);
    const retried = await callTool(fixture, "director_retry");
    assert.equal(retried.details.code, "baseline_drift");
    const row = (
      rootWorkflowState(fixture).directorRun as {
        rows?: Array<Record<string, unknown>>;
      }
    )?.rows?.[0];
    assert.equal(row?.status, "failed");
    assert.equal(row?.orchestratorAttempts, 2);
    assert.equal(
      fixture.hosted.children.length,
      0,
      "no launch from the moved baseline",
    );
  } finally {
    fixture.cleanup();
  }
});

test("hosted root and child are separate real factory closures", async () => {
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      // A real native Orchestrator admission, exactly as the session did.
      const started = await callChildTool(child, "orchestrator_start", {
        title: "nested",
        planPath: childPlanPath(child),
        steps: ["row one", "row two"],
      });
      assert.match(started.text, /row/);
    },
  });
  try {
    await bootRoot(fixture);
    // The root restored its Director run and is in Director mode.
    const status = await callTool(fixture, "director_status");
    assert.match(status.text, /director-fixture/);
    assert.match(status.text, /1\. M1 — one/);

    await approveAndRun(fixture);

    // The child exists as its own real factory instance.
    assert.equal(fixture.hosted.children.length, 1, "one Orchestrator child");
    const child = fixture.hosted.children[0]!;
    assert.notEqual(child.pi.tools, fixture.pi.tools, "separate tool tables");

    // The child holds its OWN native run; the root closure holds none.
    const childStatus = await callChildTool(child, "orchestrator_status");
    assert.match(childStatus.text, /nested|row one/);

    // The root's Director tool view must not claim to own that run. This is the
    // wrong-instance seam the P0 fix removes.
    const rootState = rootWorkflowState(fixture);
    assert.equal(
      rootState.orchestratorRun ?? null,
      null,
      "the root closure must not own the nested Orchestrator run",
    );
  } finally {
    fixture.cleanup();
  }
});

test("a reloaded failed plan re-admits the Planner for an in-place re-review", async () => {
  const prompts: string[] = [];
  let releaseChild: (() => void) | undefined;
  const childGate = new Promise<void>((resolve) => {
    releaseChild = resolve;
  });
  const fixture = writeDirectorRootFixture({
    row: {
      reviewVerdict: "failed",
      reviewRetries: 0,
      attempts: [
        {
          attemptId: "1-planner-1",
          role: "planner",
          turnToken: "1-planner-1.1",
          revision: 0,
          outcome: "reported",
          nodeId: "planner-4ef194",
          at: Date.now(),
        },
      ],
    },
    script: async (_child, text) => {
      prompts.push(text);
      // Stay parked so the row is inspected while the turn is still admitted.
      await childGate;
    },
  });
  try {
    await bootRoot(fixture);
    const seeded = (
      rootWorkflowState(fixture).directorRun as {
        rows?: Array<Record<string, unknown>>;
      }
    )?.rows?.[0];
    const planPath = seeded?.planPath as string;
    const planHashValue = seeded?.planHash as string;

    const resumed = await callTool(fixture, "director_resume");
    assert.equal(
      resumed.details.code,
      undefined,
      `director_resume must admit a re-review: ${resumed.text}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.equal(
      fixture.hosted.children.length,
      1,
      "one Planner child was re-admitted",
    );
    assert.ok(
      prompts.some(
        (text) =>
          /^\/review\s+/.test(text) &&
          (typeof planPath !== "string" || text.includes(planPath)),
      ),
      "the child received the bound-file /review command",
    );

    const row = (
      rootWorkflowState(fixture).directorRun as {
        rows?: Array<Record<string, unknown>>;
      }
    )?.rows?.[0];
    assert.equal(row?.status, "planner");
    assert.equal(row?.plannerAttempts, 2, "exactly one new attempt");
    assert.equal(row?.reviewRetries, 1, "the admitted round was charged once");
    assert.equal(row?.planPath, planPath, "plan identity is preserved");
    assert.equal(row?.planHash, planHashValue, "plan identity is preserved");
    assert.equal(row?.reviewVerdict, "failed", "the failed verdict stays history");
    assert.deepEqual(row?.previousPlan, { path: planPath, hash: planHashValue });
    const attempts = row?.attempts as Array<{ role?: string }>;
    assert.equal(
      attempts.filter((attempt) => attempt.role === "planner").length,
      2,
    );
    releaseChild?.();
    await fixture.hosted.waitUntilIdle();
  } finally {
    releaseChild?.();
    fixture.cleanup();
  }
});

test("legacy Director progression trace baseline is reproducible", async () => {
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      await callChildTool(child, "orchestrator_start", {
        title: "nested",
        planPath: childPlanPath(child),
        steps: ["row one", "row two"],
      });
      await callChildTool(child, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: "Do row one.",
      });
    },
  });
  try {
    await bootRoot(fixture);
    // Restore is passive: the seeded run is readable, and booting does not
    // write a new run record.
    const restored = rootWorkflowState(fixture).directorRun as {
      phase?: string;
      rows?: Array<{ status?: string }>;
    };
    assert.equal(restored.phase, "running");
    assert.equal(restored.rows?.[0]?.status, "plan_ready");
    assert.deepEqual(
      captureDirectorTrace(fixture).filter((step) => step.startsWith("persist:")),
      [],
      "boot writes no run",
    );

    await approveAndRun(fixture);
    const trace = captureDirectorTrace(fixture);

    // Approval persists the admission and only then prompts the child.
    const admitted = trace.findIndex((step) =>
      step.startsWith("persist:running[1:orchestrator]"),
    );
    assert.ok(
      admitted >= 0,
      `admission is persisted: ${JSON.stringify(trace)}`,
    );
    const orchestrator = fixture.hosted.children.find((child) =>
      child.entries.some(
        (entry) =>
          entry.customType === "workflow-child" &&
          (entry.data as { role?: string } | undefined)?.role ===
            "orchestrator",
      ),
    );
    assert.ok(orchestrator, "one Orchestrator child was admitted");
    // A persisted admission is never followed by a second independent writer:
    // the run's phase/row projection is stable after the child starts.
    const persisted = trace.filter((step) => step.startsWith("persist:"));
    assert.deepEqual(
      persisted.slice(admitted),
      persisted.slice(admitted).map(() => "persist:running[1:orchestrator]"),
      "one writer owns the row after admission",
    );
    // The trace is a function of persisted state and ordered effects, not of
    // wall-clock time: re-reading it changes nothing.
    assert.deepEqual(captureDirectorTrace(fixture), trace);
  } finally {
    fixture.cleanup();
  }
});

test("a Supervisor envelope restores passively and fences the legacy lane", async () => {
  const fixture = writeDirectorRootFixture({ script: async () => {} });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    const seed = branch[0]!.data.directorRun as Record<string, unknown>;
    const record = {
      version: 1 as const,
      revision: 3,
      run: seed,
    };
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record,
    };
    await bootRoot(fixture);

    // Passive restore: nothing is launched or prompted on load.
    assert.equal(fixture.hosted.children.length, 0);
    assert.equal(fixture.pi.sent.length, 0);

    const status = await callTool(fixture, "director_status");
    assert.doesNotMatch(status.text, /could not be read/i);

    // The operation-admission route is shared with the Supervisor record; the
    // old blanket engine fence no longer refuses it by name.
    const dispatched = await callTool(fixture, "director_dispatch");
    assert.notEqual(
      dispatched.details.code,
      "supervisor_lifecycle_unavailable",
    );
    assert.equal(fixture.hosted.children.length, 0);

    // An unreadable newest envelope blocks instead of falling back.
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: { version: 99, revision: 0 },
    };
    const second = writeDirectorRootFixture({ script: async () => {} });
    try {
      const secondBranch = second.ctx.sessionManager.getBranch() as Array<{
        data: Record<string, unknown>;
      }>;
      secondBranch[0]!.data.directorRun = branch[0]!.data.directorRun;
      await bootRoot(second);
      const blocked = await callTool(second, "director_status");
      assert.match(blocked.text, /could not be read/i);
      const refused = await callTool(second, "director_dispatch");
      assert.match(refused.text, /could not be read/i);
    } finally {
      second.cleanup();
    }
  } finally {
    fixture.cleanup();
  }
});

/** A durable delegation seeded into the resumed workflow entry. */
function delegationFixture(
  operations: Array<{ operation: any; maxCount?: number; maxCostUsd?: number }>,
): Record<string, unknown> {
  const created = createDirectorDelegation({
    id: "delegation-fixture",
    principal: "human",
    runId: "director-fixture",
    goalDigest: "sha256:fixture-goal",
    operations,
    expiresAt: Date.now() + 60 * 60 * 1000,
    now: Date.now(),
  });
  assert.equal(created.ok, true);
  return {
    version: 1,
    delegation: (created as { delegation: unknown }).delegation,
    budget: {},
    updatedAt: Date.now(),
  };
}

test("delegation: an operation outside the captured delegation is refused before any child", async () => {
  const fixture = writeDirectorRootFixture({
    script: async () => {},
    delegation: delegationFixture([{ operation: "workspace-read" }]),
  });
  try {
    seedPlanProvenance(fixture);
    await bootRoot(fixture);
    const approve = await callTool(fixture, "director_approve");
    assert.equal(approve.details.code, "operation-not-delegated", approve.text);
    assert.match(approve.text, /Ask the human for a new, specific authorization/);
    assert.equal(
      fixture.hosted.children.length,
      0,
      "a refused delegation dispatches nothing",
    );
  } finally {
    fixture.cleanup();
  }
});

test("delegation: a covered dispatch is charged once and persisted", async () => {
  const fixture = writeDirectorRootFixture({
    script: async () => {},
    delegation: delegationFixture([
      { operation: "child-dispatch", maxCount: 1 },
    ]),
  });
  try {
    seedPlanProvenance(fixture);
    await bootRoot(fixture);
    const approve = await callTool(fixture, "director_approve");
    assert.equal(approve.details.code, undefined, approve.text);
    await fixture.hosted.waitUntilIdle();
    const persisted = [...fixture.pi.entries]
      .reverse()
      .find(
        (entry) =>
          entry.type === "workflow" &&
          (entry.data as any)?.directorDelegation !== undefined,
      )?.data as any;
    assert.ok(persisted?.directorDelegation, "the delegation is persisted");
    const used = persisted.directorDelegation.budget["child-dispatch"];
    assert.equal(used?.count, 1, "exactly one dispatch was charged");
  } finally {
    fixture.cleanup();
  }
});

test("research: one Director request is admitted, settled once and wakes the decision path", async () => {
  let release!: (value: unknown) => void;
  const launched: Array<{ id: string; question: string }> = [];
  const fixture = writeDirectorRootFixture({
    script: async () => {},
  });
  try {
    await bootRoot(fixture, {
      deps: {
        researchLauncher: ({ operation }: any) => {
          launched.push({ id: operation.id, question: operation.question });
          return new Promise((resolve) => {
            release = resolve;
          });
        },
      },
    });
    const first = await callTool(fixture, "director_research", {
      question: "where is the settle hook?",
      ref: "1",
    });
    assert.equal(first.details.code, undefined, first.text);
    assert.match(first.text, /Research research-1 started/);
    // One live owner: a second request waits for the first receipt.
    const busy = await callTool(fixture, "director_research", {
      question: "another question",
    });
    assert.equal(busy.details.code, "busy");
    assert.equal(launched.length, 1);
    release({
      ok: true,
      report: {
        question: "where is the settle hook?",
        findings: [
          { claim: "index.ts", evidence: ["index.ts:1"], confidence: "high" },
        ],
        alternatives: [],
        uncertainties: [],
        citations: [],
      },
    });
    await ticks();
    const wakes = fixture.pi.sent.filter(
      (entry: any) =>
        entry.content?.customType === "workflow-director-decision",
    );
    assert.equal(wakes.length, 1, "exactly one semantic wake through the decision path");
    assert.match(
      JSON.stringify(wakes),
      /Return action: /,
      "the wake names the one legal return action",
    );
    const rowAfter = (
      rootWorkflowState(fixture).directorRun as {
        rows?: Array<{ status?: string }>;
      }
    )?.rows?.[0];
    assert.equal(
      rowAfter?.status,
      "plan_ready",
      "a research settlement never triggers a premature plan review",
    );
    const durable = fixture.pi.entries.filter(
      (entry) => entry.type === "workflow-research-operation",
    );
    assert.ok(durable.length >= 2, "admission and receipt are durable before/after launch");
  } finally {
    fixture.cleanup();
  }
});

test("F09: a silently lost research append refuses admission with zero launches", async () => {
  let launches = 0;
  const fixture = writeDirectorRootFixture({
    script: async () => {},
    piOptions: {
      appendEntryFault: (type) =>
        type === "workflow-research-operation" ? "silent" : undefined,
    },
  });
  try {
    await bootRoot(fixture, {
      deps: {
        researchLauncher: async () => {
          launches += 1;
          return {
            ok: true,
            report: {
              question: "q",
              findings: [{ claim: "c", evidence: ["e"], confidence: "high" }],
              alternatives: [],
              uncertainties: [],
              citations: [],
            },
          };
        },
      },
    });
    const result = await callTool(fixture, "director_research", {
      question: "where is the settle hook?",
      ref: "1",
    });
    assert.notEqual(result.details.code, undefined);
    assert.match(result.text, /not admitted|durably recorded|nothing was launched/i);
    assert.equal(launches, 0, "no unauthorized leaf launch after lost append");
  } finally {
    fixture.cleanup();
  }
});

test("F09: a delegation without child-dispatch refuses research before launcher", async () => {
  let launches = 0;
  const fixture = writeDirectorRootFixture({
    script: async () => {},
    delegation: delegationFixture([{ operation: "workspace-read" }]),
  });
  try {
    await bootRoot(fixture, {
      deps: {
        researchLauncher: async () => {
          launches += 1;
          return {
            ok: true,
            report: {
              question: "q",
              findings: [{ claim: "c", evidence: ["e"], confidence: "high" }],
              alternatives: [],
              uncertainties: [],
              citations: [],
            },
          };
        },
      },
    });
    await callTool(fixture, "director_research", {
      question: "where is the settle hook?",
      ref: "1",
    });
    await ticks();
    assert.equal(launches, 0, "delegation refusal prevents launcher/leaf creation");
    const ops = fixture.pi.entries.filter(
      (entry) => entry.type === "workflow-research-operation",
    );
    const last = ops.at(-1)?.data as any;
    assert.equal(last?.operation?.phase, "failed");
    assert.equal(last?.operation?.failure?.kind, "authority");
  } finally {
    fixture.cleanup();
  }
});

test("research: a local fixture fault never triggers research", async () => {
  const fixture = writeDirectorRootFixture({ script: async () => {} });
  try {
    await bootRoot(fixture);
    await fixture.pi.emit(
      "tool_result",
      {
        toolCallId: "local-1",
        toolName: "bash",
        input: { command: "node local-fixture.mjs" },
        isError: true,
        structuredContent: { exit_code: 1 },
        content: [{ type: "text", text: "local fixture failed" }],
      },
      fixture.ctx,
    );
    assert.equal(
      fixture.pi.entries.filter(
        (entry) => entry.type === "workflow-research-operation",
      ).length,
      0,
      "ordinary local repair never dispatches web research",
    );
  } finally {
    fixture.cleanup();
  }
});

test("evaluation: a skipped milestone never counts as delivery", async () => {
  const fixture = writeDirectorRootFixture({
    script: async () => {},
    row: { status: "skipped" },
  });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = { ...fixture.run, phase: "incomplete" };
    await bootRoot(fixture);
    const status = await callTool(fixture, "director_status");
    assert.match(status.text, /Delivery is NOT established/);
    assert.match(status.text, /\[unknown\] 1/);
  } finally {
    fixture.cleanup();
  }
});

test("evaluation: accepted rows alone never establish integrated delivery", async () => {
  const fixture = writeDirectorRootFixture({
    script: async () => {},
    row: { status: "accepted" },
  });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = { ...fixture.run, phase: "complete" };
    await bootRoot(fixture);
    const status = await callTool(fixture, "director_status");
    assert.match(status.text, /Delivery is NOT established/);
    assert.match(status.text, /\[unknown\] 1/);
  } finally {
    fixture.cleanup();
  }
});


test("a Supervisor-bound Planner is admitted and settled through the record", async () => {
  const fixture = writeDirectorRootFixture({
    row: {
      status: "pending",
      plannerAttempts: 0,
      attempts: [],
      currentAttemptId: undefined,
      currentTurnToken: undefined,
      planPath: undefined,
      planHash: undefined,
      planHashBody: undefined,
      reviewVerdict: undefined,
    },
    script: async () => {},
  });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 4,
        run: { ...fixture.run, phase: "ready" },
      },
    };
    await bootRoot(fixture);
    const dispatched = await callTool(fixture, "director_dispatch");
    assert.equal(
      dispatched.details.code,
      undefined,
      `dispatch must admit through the record: ${dispatched.text}`,
    );
    await fixture.hosted.waitUntilIdle();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const envelope = rootWorkflowState(fixture).directorRun as {
      version?: number;
      record?: { revision?: number; activeOperation?: unknown };
    };
    assert.equal(
      envelope.version,
      3,
      "the Supervisor envelope stays authoritative",
    );
    assert.equal(
      envelope.record?.activeOperation,
      undefined,
      "the admitted operation was settled before a successor could start",
    );
  } finally {
    fixture.cleanup();
  }
});

test("a Supervisor-bound Orchestrator is admitted and settled through the record", async () => {
  const fixture = writeDirectorRootFixture({ script: async () => {} });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 4,
        run: { ...fixture.run, phase: "ready" },
      },
    };
    await bootRoot(fixture);
    const approved = await callTool(fixture, "director_approve");
    assert.equal(
      approved.details.code,
      undefined,
      `approve must admit through the record: ${approved.text}`,
    );
    await fixture.hosted.waitUntilIdle();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const envelope = rootWorkflowState(fixture).directorRun as {
      version?: number;
      record?: { revision?: number; activeOperation?: unknown };
    };
    assert.equal(envelope.version, 3);
    assert.equal(
      envelope.record?.activeOperation,
      undefined,
      "the Orchestrator operation was settled before a successor could start",
    );
  } finally {
    fixture.cleanup();
  }
});

test("a failed Supervisor commit runs no effect and keeps the old authority", async () => {
  const fixture = writeDirectorRootFixture({
    script: async () => {},
    row: { status: "plan_ready" },
    piOptions: {
      // Fault only the abort's Supervisor commit (an envelope carrying the
      // interrupted hold), not the custody persists that precede it.
      appendEntryFault: (_type, data) => {
        const record = (
          data as {
            directorRun?: {
              version?: number;
              record?: { hold?: { kind?: string } };
            };
          }
        )?.directorRun;
        return record?.version === 3 &&
          record.record?.hold?.kind === "interrupted"
          ? "before"
          : undefined;
      },
    },
  });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 4,
        // `ready` is not interrupted by passive restore, so abort reaches the
        // Supervisor dispatch boundary instead of the terminal no-op.
        run: { ...fixture.run, phase: "ready" },
      },
    };
    await bootRoot(fixture);
    const before = fixture.pi.entries.length;
    const aborted = await callTool(fixture, "director_abort", {
      reason: "stop",
    });
    assert.equal(aborted.details.code, "commit_unconfirmed");
    // Nothing ran, and no Supervisor envelope was durably written after the
    // failed commit.
    const committedRevisions = fixture.pi.entries
      .slice(before)
      .flatMap((entry) => {
        const envelope = (
          entry.data as {
            directorRun?: {
              version?: number;
              record?: { revision?: number; hold?: { kind?: string } };
            };
          }
        )?.directorRun;
        // Only the abort's own envelope: custody persists that precede the
        // dispatch carry a different hold (or none) and are not the failed
        // transition under test.
        if (
          envelope?.version !== 3 ||
          envelope.record?.hold?.kind !== "interrupted"
        ) {
          return [];
        }
        return envelope.record?.revision ?? [];
      })
      .filter((revision) => typeof revision === "number");
    assert.deepEqual(
      committedRevisions,
      [],
      "the aborted transition was never durably committed",
    );
  } finally {
    fixture.cleanup();
  }
});

test("an after-write Supervisor append failure launches nothing", async () => {
  // The fake records the entry in memory and then reports the write failed.
  // Production has no trusted read-back, so the runtime must fail closed:
  // no launch effect, no in-memory advance, a typed refusal to the caller.
  const fixture = writeDirectorRootFixture({
    script: async () => {},
    piOptions: {
      appendEntryFault: (_type, data) => {
        const envelope = (
          data as {
            directorRun?: {
              version?: number;
              record?: { activeOperation?: unknown };
            };
          }
        )?.directorRun;
        return envelope?.version === 3 &&
          envelope.record?.activeOperation !== undefined
          ? "after"
          : undefined;
      },
    },
  });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 0,
        run: { ...fixture.run, phase: "ready", rows: [] },
      },
    };
    await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
    const started = await callTool(fixture, "director_start", {
      milestones: [{ text: "Quoted milestone one." }],
    });
    assert.equal(started.details.code, undefined, started.text);
    const deadline = Date.now() + 1_000;
    while (fixture.hosted.children.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await ticks();
    // A prepared child handle may exist, but the committed launch effect is
    // the only thing allowed to prompt it.
    assert.equal(
      fixture.hosted.children.filter((child) => child.pi.sent.length > 0).length,
      0,
      "an unconfirmed commit never runs its launch effect",
    );
    // The ambiguous write is never replayed: exactly one Supervisor envelope
    // carrying the admitted operation was appended (the fault fires after
    // that one write); later successful appends cannot retry it.
    const envelopes = fixture.pi.entries
      .map(
        (entry) =>
          (
            entry.data as {
              directorRun?: {
                version?: number;
                record?: { revision?: number; activeOperation?: unknown };
              };
            }
          )?.directorRun,
      )
      .filter((envelope) => envelope?.version === 3);
    const ambiguous = envelopes.filter(
      (envelope) => envelope?.record?.activeOperation !== undefined,
    );
    assert.equal(ambiguous.length, 1, "the ambiguous append is not retried");
    // Fail closed: the unconfirmed write never becomes the in-memory authority.
    const authority = (
      rootWorkflowState(fixture).directorRun as {
        record?: { revision?: number; activeOperation?: unknown };
      }
    ).record;
    assert.equal(
      authority?.activeOperation,
      undefined,
      "no operation is admitted from an unconfirmed write",
    );
    // Revision equality is not identity: a later legal transition may reuse
    // the same revision number, so the proof is that the unconfirmed record
    // (with its active operation) never became the authority.
    assert.notDeepEqual(
      authority,
      ambiguous[0]?.record,
      "the unconfirmed record is never adopted",
    );
  } finally {
    fixture.cleanup();
  }
});

test("host progression admits the first Planner with no mechanical model verb", async () => {
  const fixture = writeDirectorRootFixture({ script: async () => {} });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    // A fresh authorized run: ready, no bound rows. The Supervisor record is
    // the only authority; nothing else may dispatch.
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 0,
        run: { ...fixture.run, phase: "ready", rows: [] },
      },
    };
    await bootRoot(fixture);
    // Passive restore: no child is launched just because a run was loaded.
    assert.equal(fixture.hosted.children.length, 0);

    const started = await callTool(fixture, "director_start", {
      milestones: [{ text: "Quoted milestone one." }],
    });
    assert.equal(
      started.details.code,
      undefined,
      `director_start must bind the approved roster: ${started.text}`,
    );

    // The host, not the model, admits the Planner: the test never calls
    // director_dispatch.
    const deadline = Date.now() + 2_000;
    while (fixture.hosted.children.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      fixture.hosted.children.length,
      1,
      "host progression admitted exactly one Planner",
    );
    const planner = fixture.hosted.children[0]!;
    assert.ok(
      planner.entries.some(
        (entry) =>
          entry.customType === "workflow-child" &&
          (entry.data as { role?: string } | undefined)?.role === "planner",
      ),
      "the admitted child is the Planner",
    );
    await fixture.hosted.waitUntilIdle();
  } finally {
    fixture.cleanup();
  }
});

/**
 * The admitted turn binding the host wrote to a hosted child's branch. It is
 * the only identity a scripted terminal report may claim: a report built from
 * anything else is stale/foreign by construction.
 */
function childTurnBinding(child: HostedChild): {
  rootSessionId: string;
  childKey: string;
  role: "planner" | "orchestrator";
  attemptId: string;
  turnToken: string;
  milestoneRef?: string;
} {
  const read = readNewestTurnBinding(child.entries);
  assert.equal(
    read.kind,
    "ok",
    `the child branch carries the admitted turn binding (got ${read.kind})`,
  );
  if (read.kind !== "ok") throw new Error("unreachable");
  return read.binding;
}

/**
 * Script a Planner question bound to the admitted turn (the same v2 record
 * shape the production questionnaire tool appends).
 */
function appendPlannerQuestion(
  child: HostedChild,
  input: { id: string; text: string },
): void {
  const admitted = childTurnBinding(child);
  const question = {
    version: 2,
    id: input.id,
    rootSessionId: admitted.rootSessionId,
    childKey: admitted.childKey,
    role: "planner",
    ...(admitted.milestoneRef === undefined
      ? {}
      : { milestoneRef: admitted.milestoneRef }),
    questions: [
      {
        question: input.text,
        header: "Decision",
        options: [{ label: "keep" }, { label: "change" }],
      },
    ],
    status: "open",
    createdAt: Date.now(),
    attemptId: admitted.attemptId,
    turnToken: admitted.turnToken,
  };
  const manager = child.ctx.sessionManager as {
    appendCustomEntry?: (type: string, data?: unknown) => unknown;
  };
  assert.equal(typeof manager.appendCustomEntry, "function");
  manager.appendCustomEntry!(WORKFLOW_QUESTION_ENTRY, question);
}

/**
 * Script a terminal Planner report bound to the admitted turn. This is the
 * test's stand-in for the Planner's own model turn: it writes the same v2
 * record the production Planner writes, on the child's real branch.
 */
function appendPlannerPlanReport(
  child: HostedChild,
  input: {
    planPath: string;
    reviewVerdict?: "approved" | "rejected" | "off" | "failed";
    /** Deliberately wrong identity, for the stale/foreign matrix cases. */
    overrides?: { attemptId?: string; turnToken?: string; childKey?: string };
  },
): void {
  const admitted = childTurnBinding(child);
  const binding = { ...admitted, ...input.overrides };
  const planText = fs.readFileSync(input.planPath, "utf8");
  const report = buildWorkflowReport({
    id: `plan-${binding.attemptId}`,
    rootSessionId: binding.rootSessionId,
    childKey: binding.childKey,
    role: "planner",
    kind: "plan_ready",
    ...(binding.milestoneRef === undefined
      ? {}
      : { milestoneRef: binding.milestoneRef }),
    planPath: input.planPath,
    planHash: planHash(planText),
    planHashBody: planHash(splitReviewerAppendix(planText).body),
    reviewVerdict: input.reviewVerdict ?? "approved",
    summary: "The plan is ready for the milestone.",
    createdAt: Date.now(),
    attemptId: binding.attemptId,
    turnToken: binding.turnToken,
  });
  const manager = child.ctx.sessionManager as {
    appendCustomEntry?: (type: string, data?: unknown) => unknown;
  };
  assert.equal(typeof manager.appendCustomEntry, "function");
  manager.appendCustomEntry!(WORKFLOW_REPORT_ENTRY, report);
}

/** The managed role written in a hosted child's lineage entry. */
function childRole(child: HostedChild): string | undefined {
  return (
    child.entries.find((entry) => entry.customType === "workflow-child")
      ?.data as { role?: string } | undefined
  )?.role;
}

/** The newest Orchestrator run a hosted child persisted. */
function childOrchestratorRun(child: HostedChild): {
  runId: string;
  phase: string;
  rows: Array<{
    ref: string;
    revision: number;
    attempts: Array<{ attemptId: string }>;
  }>;
} {
  for (let index = child.pi.entries.length - 1; index >= 0; index -= 1) {
    const entry = child.pi.entries[index];
    if (entry?.type !== "workflow") continue;
    const run = (entry.data as { orchestratorRun?: unknown }).orchestratorRun;
    if (run) {
      return run as ReturnType<typeof childOrchestratorRun>;
    }
  }
  throw new Error("the hosted Orchestrator persisted no run");
}

/** Let a hosted child's settle/report pipeline run to completion. */
async function ticks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 25));
}

/**
 * Drive a hosted Orchestrator child through its OWN public tools: start one
 * row, dispatch the Build child, settle it with an authored edit, then accept
 * the row. The Build transport is the deterministic fake; the Orchestrator,
 * its run ledger, acceptance gate and terminal report are the real factory.
 */
async function driveOrchestratorToAcceptedRun(
  child: HostedChild,
  buildChild: ReturnType<typeof makeFakeOrchestratorChildFactory>,
  rowRefs: string[] = ["1"],
): Promise<void> {
  const started = await callChildTool(child, "orchestrator_start", {
    title: "nested",
    planPath: childPlanPath(child),
    steps: rowRefs.map((ref) => `row ${ref}`),
  });
  assert.match(started.text, /created with/, started.text);
  for (const rowRef of rowRefs) {
    const dispatched = await callChildTool(child, "orchestrator_dispatch", {
      rowRef,
      instructions: `Do row ${rowRef}.`,
    });
    assert.equal(dispatched.details.code, undefined, dispatched.text);
    const build = buildChild.created.at(-1);
    assert.ok(build, `the Orchestrator dispatched a Build child for row ${rowRef}`);
    build.emit({
      type: "tool_execution_end",
      toolCallId: `edit-${rowRef}`,
      toolName: "edit",
      args: { path: `src/row-${rowRef}.ts` },
      durationMs: 1,
      isError: false,
    });
    build.settle(`The authored slice for row ${rowRef} is complete.`);
    await ticks();
    const run = childOrchestratorRun(child);
    const row = run.rows.find((candidate) => candidate.ref === rowRef)!;
    const attempt = row.attempts.at(-1)!;
    const accepted = await callChildTool(child, "orchestrator_accept", {
      rowRef,
      expectedRunId: run.runId,
      expectedAttemptId: attempt.attemptId,
      expectedRevision: row.revision,
      evidenceSummary: "read the report and the retained attempt evidence",
    });
    assert.equal(accepted.details.code, undefined, accepted.text);
  }
  assert.equal(
    childOrchestratorRun(child).phase,
    "completed",
    "the native Orchestrator run is complete before its terminal report",
  );
}

test("plan step 3.1: a dropped settle reconciles from the bounded sample exactly once", async () => {
  const sched = manualScheduler();
  const buildChild = makeFakeOrchestratorChildFactory({
    settleOnPrompt: false,
    todos: [{ text: "row one", status: "completed" }],
  });
  const turns = new Map<HostedChild, number>();
  let scriptedPlanPath = "";
  const fixture = writeDirectorRootFixture({
    createOrchestratorChild: buildChild.factory as never,
    script: async (child) => {
      if (childRole(child) === "planner") {
        appendPlannerPlanReport(child, { planPath: scriptedPlanPath });
        return;
      }
      if (childRole(child) !== "orchestrator") return;
      const turn = (turns.get(child) ?? 0) + 1;
      turns.set(child, turn);
      if (turn === 1) {
        await callChildTool(child, "orchestrator_start", {
          title: "nested",
          planPath: childPlanPath(child),
          steps: ["row one"],
        });
        const dispatched = await callChildTool(child, "orchestrator_dispatch", {
          rowRef: "1",
          instructions: "Do row one.",
        });
        assert.equal(dispatched.details.code, undefined, dispatched.text);
        return;
      }
      // The nested run is terminal now. Finish the acceptance and DROP the
      // outer settle: only the bounded sample can reconcile it.
      const run = childOrchestratorRun(child);
      const row = run.rows.find((candidate) => candidate.ref === "1")!;
      const attempt = row.attempts.at(-1)!;
      const accepted = await callChildTool(child, "orchestrator_accept", {
        rowRef: "1",
        expectedRunId: run.runId,
        expectedAttemptId: attempt.attemptId,
        expectedRevision: row.revision,
        evidenceSummary: "reviewed the retained attempt evidence",
      });
      assert.equal(accepted.details.code, undefined, accepted.text);
      child.settleMode = "suppress";
    },
  });
  scriptedPlanPath = fixture.planPath;
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 0,
        run: { ...fixture.run, phase: "ready", rows: [] },
      },
    };
    await bootRoot(fixture, {
      settlement: { sampleMs: 1_000, setTimer: sched.setTimer },
    });
    const started = await callTool(fixture, "director_start", {
      milestones: [{ text: "Quoted milestone one." }],
    });
    assert.equal(started.details.code, undefined, started.text);
    const deadline = Date.now() + 3_000;
    while (fixture.hosted.children.length < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await fixture.hosted.waitUntilIdle();
    await ticks();
    const approved = await callTool(fixture, "director_approve");
    assert.equal(approved.details.code, undefined, approved.text);
    while (fixture.hosted.children.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await fixture.hosted.waitUntilIdle();
    await ticks();
    assert.equal(
      fixture.hosted.children.filter((child) => childRole(child) === "orchestrator")
        .length,
      1,
      "the Orchestrator is admitted once",
    );

    // The Build child completes, then the Orchestrator is woken for its
    // second turn (the same follow-up the nested-run controller sends).
    const build = buildChild.created.at(-1);
    assert.ok(build, "the Orchestrator dispatched one Build child");
    build.emit({
      type: "tool_execution_end",
      toolCallId: "edit-1",
      toolName: "edit",
      args: { path: "src/row-1.ts" },
      durationMs: 1,
      isError: false,
    });
    build.settle("The authored slice is complete.");
    await ticks();
    const orchestratorChild = fixture.hosted.children.find(
      (child) => childRole(child) === "orchestrator",
    )!;
    await (
      orchestratorChild.raw as { followUp: (text: string) => Promise<void> }
    ).followUp("The Build row settled; finish the native run.");
    await ticks();
    await fixture.hosted.waitUntilIdle();
    await ticks();
    assert.equal(turns.get(orchestratorChild), 2, "the Orchestrator woke once");

    // The outer settle was dropped. The bounded sample re-reads the branch.
    sched.advance(1_000);
    await ticks();
    const record = () =>
      (rootWorkflowState(fixture).directorRun as {
        record?: {
          run?: { rows?: Array<Record<string, unknown>> };
          pendingDecision?: { id?: string; kind?: string };
        };
      }).record;
    assert.equal(
      typeof (record()?.run?.rows?.[0]?.nativeReceipt as { nativeRunId?: unknown } | undefined)
        ?.nativeRunId,
      "string",
      "the sample records the exact native receipt",
    );
    assert.equal(
      record()?.pendingDecision?.kind,
      "result_assessment",
      "exactly one result assessment is requested",
    );
    const decisionId = record()?.pendingDecision?.id;

    // Further samples never duplicate the decision or relaunch the child.
    sched.advance(1_000);
    sched.advance(1_000);
    await ticks();
    assert.equal(
      record()?.pendingDecision?.id,
      decisionId,
      "the decision is not duplicated",
    );
    assert.equal(
      fixture.hosted.children.filter((child) => childRole(child) === "orchestrator")
        .length,
      1,
      "no second Orchestrator launch",
    );
  } finally {
    fixture.cleanup();
  }
});

test("two-milestone trace: host progression drives both milestones with no mechanical verb", async () => {
  // The script runs after the fixture exists, so it reads the seeded plan path
  // through this binding rather than closing over an uninitialized value.
  let scriptedPlanPath = "";
  const plannerPrompts = new Map<HostedChild, number>();
  const buildChild = makeFakeOrchestratorChildFactory({
    settleOnPrompt: false,
    todos: [
      { text: "row one", status: "completed" },
      { text: "row two", status: "completed" },
    ],
    summary: "The authored slice is complete.",
  });
  const fixture = writeDirectorRootFixture({
    createOrchestratorChild: buildChild.factory as never,
    script: async (child) => {
      const role = childRole(child);
      if (role === "planner") {
        const turn = (plannerPrompts.get(child) ?? 0) + 1;
        plannerPrompts.set(child, turn);
        const milestone = childTurnBinding(child).milestoneRef;
        if (milestone === "1" && turn === 1) {
          appendPlannerQuestion(child, {
            id: "question-m1-1",
            text: "Which storage should milestone one use?",
          });
          return;
        }
        if (milestone === "1" && turn === 3) {
          // The targeted revision changes the artifact, so the fresh review
          // verdict must be bound to different exact bytes.
          fs.appendFileSync(
            scriptedPlanPath,
            "\n## Revision\n\nTightened acceptance criteria.\n",
            "utf8",
          );
        }
        appendPlannerPlanReport(child, {
          planPath: scriptedPlanPath,
          // The first M1 delivery failed review, so the Director's targeted
          // notes are a legal semantic revision rather than a stale approval.
          ...(milestone === "1" && turn === 2
            ? { reviewVerdict: "failed" as const }
            : {}),
        });
        return;
      }
      if (role === "orchestrator") {
        await driveOrchestratorToAcceptedRun(child, buildChild, ["1", "2"]);
      }
    },
  });
  scriptedPlanPath = fixture.planPath;
  const humanGatePrompts: unknown[] = [];
  (
    fixture.ctx.ui as {
      select: (title: string, options: unknown[]) => Promise<unknown>;
    }
  ).select = async (title, options) => {
    humanGatePrompts.push({ title, options });
    return "Approve";
  };
  try {
    // A two-milestone roadmap, approved as one artifact.
    const roadmap = [
      "# Roadmap",
      "",
      "## Milestones",
      "",
      "### M1 — one",
      "",
      "Quoted milestone one.",
      "",
      "### M2 — two",
      "",
      "Quoted milestone two.",
      "",
    ].join("\n");
    fs.writeFileSync(fixture.roadmapPath, roadmap, "utf8");
    fs.writeFileSync(
      path.join(fixture.agentDir, "settings.json"),
      `${JSON.stringify({ workflow: { commitPolicy: { mode: "never" } } }, null, 2)}\n`,
      "utf8",
    );
    fixture.run.roadmapHash = planHash(roadmap);
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 0,
        run: { ...fixture.run, phase: "ready", rows: [] },
      },
    };
    // The test is the Director model here: the bounded nudge timer must not
    // exhaust a decision before the test's semantic verb answers it.
    await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });

    const started = await callTool(fixture, "director_start", {
      milestones: [
        { text: "Quoted milestone one." },
        { text: "Quoted milestone two." },
      ],
    });
    assert.equal(started.details.code, undefined, started.text);

    const waitForChildren = async (count: number): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (fixture.hosted.children.length < count && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await fixture.hosted.waitUntilIdle();
      await ticks();
    };
    const recordNow = () =>
      (rootWorkflowState(fixture).directorRun as {
        record?: {
          run?: {
            phase?: string;
            rows?: Array<Record<string, unknown>>;
          };
          pendingDecision?: { kind?: string };
        };
      }).record;
    assert.equal(
      (recordNow()?.run as { gate?: string } | undefined)?.gate,
      "roadmap",
      "the roadmap gate is the one human approval for the whole roster",
    );

    // ── Milestone 1 ────────────────────────────────────────────────
    // The host admits M1's Planner with no director_dispatch call.
    await waitForChildren(1);
    assert.equal(
      recordNow()?.run?.rows?.[0]?.status,
      "planner",
      "the Planner opened a question instead of delivering a plan",
    );
    assert.equal(
      recordNow()?.pendingDecision?.kind,
      "question",
      "the question is a durable semantic decision before its response",
    );
    const plannerLaunches = fixture.hosted.children.filter(
      (child) => childRole(child) === "planner",
    ).length;
    const answered = await callTool(fixture, "director_answer", {
      questionId: "question-m1-1",
      answers: ["keep"],
    });
    assert.equal(answered.details.code, undefined, answered.text);
    await fixture.hosted.waitUntilIdle();
    await ticks();
    assert.equal(
      fixture.hosted.children.filter((child) => childRole(child) === "planner")
        .length,
      plannerLaunches,
      "the warm answer reused the admitted Planner identity",
    );
    assert.equal(
      recordNow()?.run?.rows?.[0]?.status,
      "plan_ready",
      "the warm Planner delivered its plan on the same child",
    );
    assert.equal(
      recordNow()?.pendingDecision?.kind,
      "plan_assessment",
      "the plan decision is recorded",
    );

    // ── Targeted revision + native re-review ──────────────────────
    // The durable decision exists BEFORE the response, the warm Planner gets
    // the revision, and the re-review verdict is bound to the new exact bytes.
    const planHashBeforeRevision = recordNow()?.run?.rows?.[0]?.planHash;
    const decisionBeforeRevision = (
      recordNow()?.pendingDecision as { id?: string } | undefined
    )?.id;
    assert.ok(planHashBeforeRevision, "the reviewed plan has an exact hash");
    assert.ok(decisionBeforeRevision, "the plan decision has a durable id");
    const revised = await callTool(fixture, "director_feedback", {
      notes: "Tighten the acceptance criteria and keep the roster.",
    });
    assert.equal(revised.details.code, undefined, revised.text);
    await fixture.hosted.waitUntilIdle();
    await ticks();
    assert.equal(
      fixture.hosted.children.filter((child) => childRole(child) === "planner")
        .length,
      plannerLaunches,
      "the targeted revision reused the warm Planner identity",
    );
    const revisedRow = recordNow()?.run?.rows?.[0];
    assert.equal(revisedRow?.status, "plan_ready", "the revised plan is ready");
    assert.notEqual(
      revisedRow?.planHash,
      planHashBeforeRevision,
      "the revised artifact is a new exact identity",
    );
    assert.equal(
      revisedRow?.reviewVerdict,
      "approved",
      "the revised artifact carries a fresh review verdict",
    );
    assert.equal(
      revisedRow?.planHashBody,
      planHash(
        splitReviewerAppendix(fs.readFileSync(scriptedPlanPath, "utf8")).body,
      ),
      "the re-review verdict is bound to the exact revised bytes",
    );
    assert.equal(
      revisedRow?.feedbackRounds,
      1,
      "the revision round was charged exactly once",
    );
    const decisionAfterRevision = recordNow()?.pendingDecision as
      | { id?: string; kind?: string }
      | undefined;
    assert.equal(decisionAfterRevision?.kind, "plan_assessment");
    assert.notEqual(
      decisionAfterRevision?.id,
      decisionBeforeRevision,
      "the revision produced a fresh durable decision",
    );

    // The semantic decision (not a mechanical verb) admits the Orchestrator.
    const approved = await callTool(fixture, "director_approve");
    assert.equal(approved.details.code, undefined, approved.text);
    assert.equal(
      recordNow()?.pendingDecision,
      undefined,
      "approval consumed the exact plan decision",
    );
    await waitForChildren(2);
    assert.deepEqual(
      fixture.hosted.children.map(childRole),
      ["planner", "orchestrator"],
      "the host admitted the Orchestrator after the plan decision",
    );

    // The Orchestrator child finished its accepted native run. The retained
    // observer re-checks on a settled event (its sample interval is 30 s), so
    // deliver one deterministically instead of waiting on wall-clock time.
    fixture.hosted.children[1]!.settle();
    await ticks();
    // The terminal run_end was joined to an independently observed receipt.
    const row1 = recordNow()?.run?.rows?.[0];
    assert.equal(row1?.status, "orchestrator", "the row awaits acceptance");
    assert.equal(
      typeof (row1?.nativeReceipt as { nativeRunId?: unknown } | undefined)
        ?.nativeRunId,
      "string",
      "the native receipt is recorded from the observed run",
    );

    assert.equal(
      recordNow()?.pendingDecision?.kind,
      "result_assessment",
      "the terminal receipt requests exactly one result assessment",
    );
    const accepted1 = await callTool(fixture, "director_accept");
    assert.equal(accepted1.details.code, undefined, accepted1.text);
    assert.equal(recordNow()?.run?.rows?.[0]?.status, "accepted");
    assert.equal(
      recordNow()?.pendingDecision,
      undefined,
      "acceptance consumed the exact decision",
    );

    // ── Milestone 2 ────────────────────────────────────────────────
    // Progression admits the next ordered milestone with no model verb.
    await waitForChildren(3);
    assert.equal(childRole(fixture.hosted.children[2]!), "planner");
    assert.equal(
      recordNow()?.run?.rows?.[1]?.status,
      "plan_ready",
      "the second milestone's Planner settled through the same path",
    );
    const approved2 = await callTool(fixture, "director_approve");
    assert.equal(approved2.details.code, undefined, approved2.text);
    await waitForChildren(4);
    assert.equal(childRole(fixture.hosted.children[3]!), "orchestrator");
    const accepted2 = await callTool(fixture, "director_accept");
    assert.equal(accepted2.details.code, undefined, accepted2.text);
    await ticks();

    const final = recordNow();
    assert.deepEqual(
      final?.run?.rows?.map((row) => row.status),
      ["accepted", "accepted"],
      "both milestones are accepted",
    );
    for (const row of final?.run?.rows ?? []) {
      const roles = (
        (row.attempts as Array<{ role?: string }> | undefined) ?? []
      ).map((attempt) => attempt.role);
      assert.equal(
        roles.filter((role) => role === "planner").length,
        1,
        "exactly one Planner launch per admitted identity",
      );
      assert.equal(
        roles.filter((role) => role === "orchestrator").length,
        1,
        "exactly one Orchestrator launch per admitted identity",
      );
    }
    assert.equal(
      final?.run?.phase,
      "complete",
      "the run is explicitly finalized from the ledger",
    );
    // Zero mechanical verbs: the test never called dispatch/start after the
    // approved roster, and the host admitted every operation itself.
    assert.equal(
      fixture.hosted.children.filter((child) => childRole(child) === "planner")
        .length,
      2,
      "exactly one Planner per milestone",
    );
    assert.equal(
      humanGatePrompts.length,
      0,
      "roadmap gate: no per-milestone human gate is presented",
    );
  } finally {
    fixture.cleanup();
  }
});

test("milestone gate: a human deny is durable, launches nothing and is not re-presented", async () => {
  let scriptedPlanPath = "";
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      if (childRole(child) !== "planner") return;
      appendPlannerPlanReport(child, { planPath: scriptedPlanPath });
    },
  });
  scriptedPlanPath = fixture.planPath;
  const presented: Array<{ title: string; options: unknown[] }> = [];
  (
    fixture.ctx.ui as {
      select: (title: string, options: unknown[]) => Promise<unknown>;
    }
  ).select = async (title, options) => {
    presented.push({ title, options });
    return "Deny";
  };
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 0,
        run: { ...fixture.run, phase: "ready", gate: "milestone", rows: [] },
      },
    };
    await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
    const started = await callTool(fixture, "director_start", {
      milestones: [{ text: "Quoted milestone one." }],
    });
    assert.equal(started.details.code, undefined, started.text);
    const deadline = Date.now() + 5_000;
    while (fixture.hosted.children.length < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await fixture.hosted.waitUntilIdle();
    await ticks();
    const recordNow = () =>
      (rootWorkflowState(fixture).directorRun as {
        record?: {
          run?: { phase?: string; rows?: Array<Record<string, unknown>> };
          hold?: { kind?: string; reason?: string };
        };
      }).record;
    assert.equal(
      recordNow()?.run?.rows?.[0]?.status,
      "plan_ready",
      "the plan is still awaiting the human decision",
    );
    assert.equal(
      (recordNow() as { pendingDecision?: { kind?: string } })?.pendingDecision
        ?.kind,
      "plan_assessment",
      "the exact plan decision is pending before the gate answer",
    );
    const denied = await callTool(fixture, "director_approve");
    assert.equal(denied.details.code, "denied", denied.text);
    assert.equal(presented.length, 1, "the human gate was presented once");
    assert.deepEqual(presented[0]?.options, ["Approve", "Deny"]);
    assert.equal(
      recordNow()?.hold?.kind,
      "operator_pause",
      "the deny is recorded as a durable operator hold",
    );
    assert.match(
      recordNow()?.hold?.reason ?? "",
      /denied by the operator/,
      "the hold carries the exact deny reason",
    );
    assert.equal(
      fixture.hosted.children.filter(
        (child) => childRole(child) === "orchestrator",
      ).length,
      0,
      "a denied gate launches no Orchestrator",
    );
    // More opportunities to progress do not re-present the same gate.
    await ticks();
    await ticks();
    assert.equal(presented.length, 1, "the denied gate is not re-presented");
    const aborted = await callTool(fixture, "director_abort", {
      reason: "operator denied the milestone gate",
    });
    assert.equal(aborted.details.code, undefined, aborted.text);
    assert.match(
      String(recordNow()?.run?.phase),
      /interrupted|aborted/,
      "the operator closes the parked run truthfully",
    );
  } finally {
    fixture.cleanup();
  }
});

test("milestone gate: each milestone waits for its own exact human approval", async () => {
  let scriptedPlanPath = "";
  const buildChild = makeFakeOrchestratorChildFactory({
    settleOnPrompt: false,
    todos: [{ text: "row one", status: "completed" }],
    summary: "The authored slice is complete.",
  });
  const fixture = writeDirectorRootFixture({
    createOrchestratorChild: buildChild.factory as never,
    script: async (child) => {
      const role = childRole(child);
      if (role === "planner") {
        appendPlannerPlanReport(child, { planPath: scriptedPlanPath });
        return;
      }
      if (role === "orchestrator") {
        await driveOrchestratorToAcceptedRun(child, buildChild, ["1"]);
      }
    },
  });
  scriptedPlanPath = fixture.planPath;
  const presented: Array<{ title: string; options: unknown[] }> = [];
  (
    fixture.ctx.ui as {
      select: (title: string, options: unknown[]) => Promise<unknown>;
    }
  ).select = async (title, options) => {
    presented.push({ title, options });
    return "Approve";
  };
  try {
    const roadmap = [
      "# Roadmap",
      "",
      "## Milestones",
      "",
      "### M1 — one",
      "",
      "Quoted milestone one.",
      "",
      "### M2 — two",
      "",
      "Quoted milestone two.",
      "",
    ].join("\n");
    fs.writeFileSync(fixture.roadmapPath, roadmap, "utf8");
    fs.writeFileSync(
      path.join(fixture.agentDir, "settings.json"),
      `${JSON.stringify({ workflow: { commitPolicy: { mode: "never" } } }, null, 2)}\n`,
      "utf8",
    );
    fixture.run.roadmapHash = planHash(roadmap);
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 0,
        run: { ...fixture.run, phase: "ready", gate: "milestone", rows: [] },
      },
    };
    await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
    const started = await callTool(fixture, "director_start", {
      milestones: [
        { text: "Quoted milestone one." },
        { text: "Quoted milestone two." },
      ],
    });
    assert.equal(started.details.code, undefined, started.text);
    const waitForChildren = async (count: number): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (fixture.hosted.children.length < count && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await fixture.hosted.waitUntilIdle();
      await ticks();
    };
    const recordNow = () =>
      (rootWorkflowState(fixture).directorRun as {
        record?: {
          run?: { phase?: string; rows?: Array<Record<string, unknown>> };
          pendingDecision?: { kind?: string };
        };
      }).record;
    const orchestrators = () =>
      fixture.hosted.children.filter(
        (child) => childRole(child) === "orchestrator",
      ).length;

    await waitForChildren(1);
    assert.equal(
      recordNow()?.pendingDecision?.kind,
      "plan_assessment",
      "the plan decision is pending before the gate answer",
    );
    assert.equal(orchestrators(), 0, "nothing is admitted while the gate waits");
    const approve1 = await callTool(fixture, "director_approve");
    assert.equal(approve1.details.code, undefined, approve1.text);
    await waitForChildren(2);
    assert.equal(childRole(fixture.hosted.children[1]!), "orchestrator");
    assert.equal(presented.length, 1, "the first milestone asked once");

    fixture.hosted.children[1]!.settle();
    await ticks();
    const accept1 = await callTool(fixture, "director_accept");
    assert.equal(accept1.details.code, undefined, accept1.text);

    // The second milestone is admitted by the host, but its gate waits again.
    await waitForChildren(3);
    assert.equal(childRole(fixture.hosted.children[2]!), "planner");
    assert.equal(
      recordNow()?.pendingDecision?.kind,
      "plan_assessment",
      "the second milestone has its own pending decision",
    );
    assert.equal(
      presented.length,
      1,
      "no second gate is presented before the second approval",
    );
    assert.equal(orchestrators(), 1, "no second Orchestrator yet");
    const approve2 = await callTool(fixture, "director_approve");
    assert.equal(approve2.details.code, undefined, approve2.text);
    await waitForChildren(4);
    assert.equal(presented.length, 2, "the second milestone asked again");
    assert.equal(orchestrators(), 2);

    // Settle and close the second Orchestrator so no live child (or open
    // handle) outlives the test.
    fixture.hosted.children[3]!.settle();
    await ticks();
    const accept2 = await callTool(fixture, "director_accept");
    assert.equal(accept2.details.code, undefined, accept2.text);
    assert.equal(recordNow()?.run?.phase, "complete");
  } finally {
    fixture.cleanup();
  }
});

test("matrix: a stale/foreign Planner report is a typed refusal, never a plan", async () => {
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      if (childRole(child) !== "planner") return;
      // Right shape, wrong turn: the report cannot settle this attempt.
      appendPlannerPlanReport(child, {
        planPath: scriptedPlanPath,
        overrides: { turnToken: "1-planner-1.999" },
      });
    },
  });
  const scriptedPlanPath = fixture.planPath;
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 0,
        run: { ...fixture.run, phase: "ready", rows: [] },
      },
    };
    await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
    const started = await callTool(fixture, "director_start", {
      milestones: [{ text: "Quoted milestone one." }],
    });
    assert.equal(started.details.code, undefined, started.text);
    const deadline = Date.now() + 3_000;
    while (fixture.hosted.children.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await fixture.hosted.waitUntilIdle();
    await ticks();

    const record = (rootWorkflowState(fixture).directorRun as {
      record?: {
        run?: { rows?: Array<Record<string, unknown>> };
        pendingDecision?: { kind?: string };
      };
    }).record;
    assert.notEqual(
      record?.run?.rows?.[0]?.status,
      "plan_ready",
      "a stale turn never delivers a plan",
    );
    assert.notEqual(
      record?.pendingDecision?.kind,
      "plan_assessment",
      "no plan decision is recorded from a stale settlement",
    );
    assert.equal(
      fixture.hosted.children.length,
      1,
      "no Orchestrator is admitted from a stale settlement",
    );
    assert.equal(
      (rootWorkflowState(fixture).directorRun as { record?: { run?: { phase?: string } } })
        .record?.run?.phase,
      "paused",
      "the refusal is a durable recoverable pause, not a silent wait",
    );
  } finally {
    fixture.cleanup();
  }
});

test("matrix: a skipped milestone finalizes the run incomplete, never complete", async () => {
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      if (childRole(child) === "planner") {
        appendPlannerPlanReport(child, { planPath: scriptedPlanPath });
      }
    },
  });
  const scriptedPlanPath = fixture.planPath;
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 0,
        run: { ...fixture.run, phase: "ready", rows: [] },
      },
    };
    await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
    const started = await callTool(fixture, "director_start", {
      milestones: [{ text: "Quoted milestone one." }],
    });
    assert.equal(started.details.code, undefined, started.text);
    const deadline = Date.now() + 3_000;
    while (fixture.hosted.children.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await fixture.hosted.waitUntilIdle();
    await ticks();

    const skipped = await callTool(fixture, "director_skip", {
      reason: "operator closes the milestone UNDONE",
    });
    assert.equal(skipped.details.code, undefined, skipped.text);
    await ticks();
    const record = (rootWorkflowState(fixture).directorRun as {
      record?: { run?: { phase?: string; rows?: Array<Record<string, unknown>> } };
    }).record;
    assert.equal(record?.run?.rows?.[0]?.status, "skipped");
    assert.equal(
      record?.run?.phase,
      "incomplete",
      "a skipped milestone is terminal UNDONE, never accepted",
    );
    // Negative: the closed row is not silently re-opened or advanced.
    const childrenAfterSkip = fixture.hosted.children.length;
    const dispatched = await callTool(fixture, "director_dispatch");
    assert.notEqual(
      dispatched.details.code,
      undefined,
      "a skipped row admits no dispatch",
    );
    assert.equal(
      fixture.hosted.children.length,
      childrenAfterSkip,
      "no successor is launched after the skip",
    );
  } finally {
    fixture.cleanup();
  }
});

test("matrix: an exhausted decision survives a restart as a typed hold", async () => {
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      if (childRole(child) === "planner") {
        appendPlannerPlanReport(child, { planPath: scriptedPlanPath });
      }
    },
  });
  const scriptedPlanPath = fixture.planPath;
  let second: DirectorRoot | undefined;
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 0,
        run: { ...fixture.run, phase: "ready", rows: [] },
      },
    };
    // The bounded nudge timer runs: nothing answers the decision, as when the
    // Director model never acts.
    await bootRoot(fixture);
    const started = await callTool(fixture, "director_start", {
      milestones: [{ text: "Quoted milestone one." }],
    });
    assert.equal(started.details.code, undefined, started.text);
    const deadline = Date.now() + 3_000;
    while (fixture.hosted.children.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const exhaustionDeadline = Date.now() + 3_000;
    let persisted = rootWorkflowState(fixture).directorRun;
    while (Date.now() < exhaustionDeadline) {
      const envelope = persisted as {
        record?: { hold?: { kind?: string } };
      };
      if (envelope.record?.hold?.kind === "recoverable_failure") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
      persisted = rootWorkflowState(fixture).directorRun;
    }
    assert.ok(persisted, "the envelope is persisted");
    const record = persisted as {
      record?: {
        hold?: { kind?: string; failureKind?: string };
        pendingDecision?: { delivery?: { state?: string } };
      };
    };
    assert.equal(record.record?.hold?.kind, "recoverable_failure");
    assert.equal(
      record.record?.hold?.failureKind,
      "decision_delivery_exhausted",
    );
    assert.equal(
      record.record?.pendingDecision?.delivery?.state,
      "exhausted",
      "the spent deliveries are recorded, not reset",
    );

    // Restart: a second factory boots from the persisted authority.
    second = writeDirectorRootFixture({ script: async () => {} });
    const secondBranch = second.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    secondBranch[0]!.data.directorRun = persisted;
    await bootRoot(second, { schedule: () => ({ cancel() {} }) });
    assert.equal(second.hosted.children.length, 0, "restore stays passive");
    const restored = (rootWorkflowState(second).directorRun as {
      record?: {
        hold?: { kind?: string; failureKind?: string };
        pendingDecision?: { delivery?: { state?: string } };
      };
    }).record;
    assert.equal(restored?.hold?.failureKind, "decision_delivery_exhausted");
    assert.equal(restored?.pendingDecision?.delivery?.state, "exhausted");

    // ── operator rearm (plan step 3.3) ───────────────────────────
    // `/director resume` is the only writer that may rearm an exhausted
    // decision: the exact decision stays durable and its spent deliveries are
    // preserved, never reset.
    const restoredDecision = (rootWorkflowState(second).directorRun as {
      record?: {
        pendingDecision?: { id?: string; delivery?: { attempts?: number } };
      };
    }).record?.pendingDecision;
    assert.equal(typeof restoredDecision?.id, "string");
    const spent = restoredDecision?.delivery?.attempts ?? 0;
    assert.ok(spent > 0, "the exhausted decision recorded spent deliveries");
    // A passively restored live run is first lifted out of its interruption
    // view (the same operator-only resume), then the exhausted decision is
    // rearmed. The first call may still refuse the row-level resume; the lift
    // itself is committed.
    await callTool(second, "director_resume");
    await ticks();
    assert.notEqual(
      (rootWorkflowState(second).directorRun as {
        record?: { run?: { phase?: string } };
      }).record?.run?.phase,
      "interrupted",
      "the explicit resume lifts the restored interruption",
    );
    const rearm = await callTool(second, "director_resume");
    assert.equal(rearm.details.code, undefined, rearm.text);
    await ticks();
    const rearmed = (rootWorkflowState(second).directorRun as {
      record?: {
        hold?: { failureKind?: string };
        pendingDecision?: {
          id?: string;
          delivery?: { attempts?: number; state?: string };
        };
      };
    }).record;
    assert.equal(
      rearmed?.pendingDecision?.id,
      restoredDecision?.id,
      "rearm keeps the exact durable decision",
    );
    assert.ok(
      (rearmed?.pendingDecision?.delivery?.attempts ?? 0) >= spent,
      "rearm preserves the spent delivery attempts",
    );
    assert.notEqual(
      rearmed?.pendingDecision?.delivery?.state,
      "exhausted",
      "rearm schedules exactly one more delivery",
    );
    assert.notEqual(rearmed?.hold?.failureKind, "decision_delivery_exhausted");

    // Negative: a second resume cannot deliver the same decision again.
    const attemptsAfterRearm = rearmed?.pendingDecision?.delivery?.attempts;
    await callTool(second, "director_resume");
    await ticks();
    const afterSecond = (rootWorkflowState(second).directorRun as {
      record?: { pendingDecision?: { delivery?: { attempts?: number } } };
    }).record;
    assert.equal(
      afterSecond?.pendingDecision?.delivery?.attempts,
      attemptsAfterRearm,
      "a late/second callback cannot rearm or deliver again",
    );
  } finally {
    second?.cleanup();
    fixture.cleanup();
  }
});

test("passive restore never rewrites a live Supervisor record", async () => {
  const fixture = writeDirectorRootFixture({ script: async () => {} });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: {
        version: 1,
        revision: 4,
        run: { ...fixture.run, phase: "running" },
      },
    };
    await bootRoot(fixture);
    const revisions = fixture.pi.entries.flatMap((entry) => {
      const envelope = (
        entry.data as {
          directorRun?: { version?: number; record?: { revision?: number } };
        }
      )?.directorRun;
      return envelope?.version === 3 ? [envelope.record?.revision] : [];
    });
    assert.deepEqual(
      revisions.filter((revision) => (revision ?? 0) > 4),
      [],
      "hydration must adopt the persisted authority, never append a new revision",
    );
    // Passive adoption may keep the seeded revision in memory without
    // re-appending it; it never advances the persisted authority.
    assert.ok(
      revisions.every((revision) => (revision ?? 0) <= 4),
      "hydration never advances the persisted revision",
    );
    // It stays readable and blocked rather than starting work.
    const status = await callTool(fixture, "director_status");
    assert.doesNotMatch(status.text, /could not be read/i);
    assert.equal(fixture.hosted.children.length, 0);
    assert.equal(fixture.pi.sent.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("reload/reopen boundaries: passive restore, exact resume and retention", async () => {
  const fixture = writeDirectorRootFixture({ script: async () => {} });
  try {
    const baseRun = { ...fixture.run, phase: "running" };
    const planRow = (baseRun as unknown as { rows: Array<Record<string, unknown>> }).rows[0]!;
    const nativeReceipt = {
      nativeRunId: "native-boundary",
      rows: [
        { ref: "1", status: "accepted" },
        { ref: "2", status: "accepted" },
      ],
      allAccepted: true,
      attemptId: "1-orchestrator-1",
      turnToken: "1-orchestrator-1.1",
      sampledAt: 5,
    };
    const pendingDecision = (attempts: number, state: "pending" | "sent") => ({
      id: "decision-boundary",
      ref: "1",
      kind: "plan_assessment" as const,
      createdAt: 1,
      responses: ["approve", "revise", "skip"],
      evidenceRevision: "evidence-sha",
      delivery: {
        attempts,
        state,
        ...(state === "sent" ? { lastAttemptId: "delivery-2" } : {}),
      },
    });

    const cases: Array<{
      name: string;
      record: Record<string, unknown>;
      receipt?: typeof nativeReceipt;
      delivery?: { attempts: number; state?: string };
    }> = [
      {
        name: "commit->effect",
        record: {
          version: 1,
          revision: 10,
          run: baseRun,
          pendingDecision: pendingDecision(0, "pending"),
          hold: { kind: "model_decision", decisionId: "decision-boundary" },
        },
        delivery: { attempts: 0 },
      },
      {
        name: "pending-response",
        record: {
          version: 1,
          revision: 11,
          run: baseRun,
          pendingDecision: pendingDecision(2, "sent"),
          hold: { kind: "model_decision", decisionId: "decision-boundary" },
        },
        delivery: { attempts: 2, state: "sent" },
      },
      {
        name: "receipt->closure",
        record: {
          version: 1,
          revision: 12,
          run: {
            ...baseRun,
            rows: [
              {
                ...planRow,
                status: "orchestrator",
                currentAttemptId: "1-orchestrator-1",
                currentTurnToken: "1-orchestrator-1.1",
                nativeReceipt,
              },
            ],
          },
        },
        receipt: nativeReceipt,
      },
    ];

    for (const boundary of cases) {
      const persisted = {
        version: 3,
        engine: "supervisor",
        record: boundary.record,
      };
      const second = writeDirectorRootFixture({ script: async () => {} });
      try {
        const branch = second.ctx.sessionManager.getBranch() as Array<{
          data: Record<string, unknown>;
        }>;
        branch[0]!.data.directorRun = structuredClone(persisted);
        await bootRoot(second, { schedule: () => ({ cancel() {} }) });

        // ── passive restore ────────────────────────────────────────
        assert.equal(second.hosted.children.length, 0, `${boundary.name}: no launch`);
        assert.equal(second.pi.sent.length, 0, `${boundary.name}: no prompt`);
        const revisions = second.pi.entries.flatMap((entry) => {
          const envelope = (
            entry.data as {
              directorRun?: { version?: number; record?: { revision?: number } };
            }
          )?.directorRun;
          return envelope?.version === 3 ? [envelope.record?.revision ?? 0] : [];
        });
        const seededRevision = Number(boundary.record.revision);
        assert.ok(
          revisions.every((revision) => revision <= seededRevision),
          `${boundary.name}: hydration never advances the persisted revision`,
        );

        const restored = (rootWorkflowState(second).directorRun as {
          record?: Record<string, any>;
        }).record;
        if (boundary.delivery) {
          assert.equal(
            restored?.pendingDecision?.id,
            "decision-boundary",
            `${boundary.name}: the pending decision is retained`,
          );
          assert.equal(
            restored?.pendingDecision?.delivery?.attempts,
            boundary.delivery.attempts,
            `${boundary.name}: the delivery budget is retained`,
          );
          assert.equal(
            restored?.pendingDecision?.evidenceRevision,
            "evidence-sha",
            `${boundary.name}: the decision evidence identity is retained`,
          );
        }
        if (boundary.receipt) {
          assert.deepEqual(
            restored?.run?.rows?.[0]?.nativeReceipt,
            boundary.receipt,
            `${boundary.name}: the native receipt is retained`,
          );
        }

        // ── exact resume ──────────────────────────────────────────
        await (second.pi.commands.director.handler(
          "resume",
          second.ctx,
        ) as Promise<void>);
        await ticks();
        const after = (rootWorkflowState(second).directorRun as {
          record?: Record<string, any>;
        }).record;
        if (boundary.delivery) {
          assert.equal(
            after?.pendingDecision?.id,
            "decision-boundary",
            `${boundary.name}: resume never discards the exact decision`,
          );
          assert.ok(
            (after?.pendingDecision?.delivery?.attempts ?? 0) >=
              boundary.delivery.attempts,
            `${boundary.name}: resume preserves the spent delivery budget`,
          );
        }
        if (boundary.receipt) {
          assert.equal(
            after?.run?.rows?.[0]?.nativeReceipt?.nativeRunId,
            boundary.receipt.nativeRunId,
            `${boundary.name}: resume retains the native receipt`,
          );
          assert.notEqual(
            after?.run?.rows?.[0]?.status,
            "accepted",
            `${boundary.name}: resume never accepts a row without a decision`,
          );
          // The host reconciled the restored receipt into exactly one result
          // assessment instead of refusing at the row-level resume verb.
          assert.equal(
            after?.pendingDecision?.kind,
            "result_assessment",
            `${boundary.name}: exactly one result assessment is requested`,
          );
          assert.notEqual(
            after?.pendingDecision?.id,
            "decision-boundary",
            `${boundary.name}: the restored decision is never resurrected`,
          );
          assert.equal(
            after?.activeOperation,
            undefined,
            `${boundary.name}: no fresh write-capable operation is admitted`,
          );
        }
        assert.equal(
          second.hosted.children.length,
          0,
          `${boundary.name}: resume admits no new child identity`,
        );
      } finally {
        second.cleanup();
      }
    }
  } finally {
    fixture.cleanup();
  }
});


test("F11: unified credential-free journey covers authoring review research revision corrective work and delivery", async () => {
  let scriptedPlanPath = "";
  const plannerTurns = new Map<HostedChild, number>();
  let orchestratorLaunches = 0;
  let researchLaunches = 0;
  const buildChild = makeFakeOrchestratorChildFactory({
    settleOnPrompt: false,
    todos: [
      { text: "row one", status: "completed" },
      { text: "row two", status: "completed" },
      { text: "row three", status: "completed" },
      { text: "row four", status: "completed" },
    ],
    summary: "The authored slice is complete.",
  });
  const fixture = writeDirectorRootFixture({
    createOrchestratorChild: buildChild.factory as never,
    script: async (child) => {
      const role = childRole(child);
      if (role === "planner") {
        const turn = (plannerTurns.get(child) ?? 0) + 1;
        plannerTurns.set(child, turn);
        const ref = childTurnBinding(child).milestoneRef;
        if (ref === "1" && turn === 1) {
          appendPlannerQuestion(child, {
            id: "question-f11-1",
            text: "Which storage should milestone one use?",
          });
          return;
        }
        if (ref === "1" && turn === 2) {
          appendPlannerPlanReport(child, {
            planPath: scriptedPlanPath,
            reviewVerdict: "failed",
          });
          return;
        }
        if (ref === "1" && turn === 3) {
          fs.appendFileSync(
            scriptedPlanPath,
            "\n## Revision\n\nTightened acceptance criteria.\n",
            "utf8",
          );
        }
        appendPlannerPlanReport(child, {
          planPath: scriptedPlanPath,
          reviewVerdict: "approved",
        });
        return;
      }
      if (role === "orchestrator") {
        orchestratorLaunches += 1;
        const index = orchestratorLaunches;
        fs.mkdirSync(path.join(fixture.cwd, "src"), { recursive: true });
        fs.writeFileSync(
          path.join(fixture.cwd, "src", "app.txt"),
          index >= 3 ? "integrated-ok\n" : "broken\n",
        );
        await driveOrchestratorToAcceptedRun(
          child,
          buildChild,
          index <= 2 ? ["1", "2", "3", "4"] : ["1"],
        );
      }
    },
  });
  scriptedPlanPath = fixture.planPath;
  try {
    fs.mkdirSync(path.join(fixture.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(fixture.cwd, "src", "app.txt"), "broken\n");
    fs.writeFileSync(
      path.join(fixture.cwd, "check-integrated.mjs"),
      `import fs from "node:fs"; process.exit(fs.readFileSync("src/app.txt","utf8").trim()==="integrated-ok"?0:1);\n`,
    );
    const roadmap = [
      "# Roadmap",
      "",
      "## Milestones",
      "",
      "### M1 — one",
      "",
      "Quoted milestone one.",
      "",
      "### M2 — two",
      "",
      "Quoted milestone two.",
      "",
    ].join("\n");
    fs.writeFileSync(fixture.roadmapPath, roadmap, "utf8");
    fs.writeFileSync(
      path.join(fixture.agentDir, "settings.json"),
      JSON.stringify({
        workflow: {
          commitPolicy: { mode: "never" },
          director: {
            gate: "roadmap",
            maxMilestones: 6,
            integrationChecks: [
              {
                id: "journey",
                text: "integrated journey works",
                argv: [process.execPath, "check-integrated.mjs"],
                exitCode: 0,
              },
            ],
          },
        },
      }),
      "utf8",
    );
    const goal = createGoalRevision({
      revision: 1,
      content: {
        statement: "ship the unified journey product",
        constraints: [],
        successCriteria: ["integrated journey works"],
        exclusions: [],
        priorities: [],
        unresolvedDecisions: [],
      },
      actor: "human",
      source: "handoff/1",
      at: 1,
    });
    assert.ok(goal.ok);
    const roster = [{ text: "M1 — one" }, { text: "M2 — two" }];
    const project = createDirectorProjectRecord({
      projectId: "project-f11",
      goal: goal.value,
      roadmap: {
        path: fixture.roadmapPath,
        digest: planHash(roadmap),
        milestoneIds: roster.map((entry) => milestoneIdentity(entry.text)),
        dependencies: {},
      },
      approval: {
        decisionId: "handoff-f11",
        planHash: planHash(roadmap),
        approvedAt: 1,
        limits: { gate: "roadmap", maxMilestones: 6, engine: "supervisor", reviewRequired: false },
      },
    });
    assert.ok(project.ok);
    const log = createRoadmapLog({
      approvedDigest: planHash(roadmap),
      milestones: roster.map((entry) => ({
        id: milestoneIdentity(entry.text),
        text: entry.text,
      })),
    });
    assert.ok(log.ok);
    fs.writeFileSync(
      path.join(fixture.agentDir, "settings.json"),
      JSON.stringify({
        workflow: {
          commitPolicy: { mode: "never" },
          director: {
            gate: "roadmap",
            maxMilestones: 6,
            integrationChecks: [
              {
                id: "journey",
                text: "integrated journey works",
                argv: [process.execPath, "check-integrated.mjs"],
                exitCode: 0,
              },
            ],
          },
        },
      }),
      "utf8",
    );
    const seededRun = {
      ...fixture.run,
      phase: "ready",
      gate: "roadmap",
      roadmapHash: planHash(roadmap),
      rows: [],
      project: project.value,
      roadmapLog: log.value,
    };
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: { version: 1, revision: 0, run: seededRun },
    };
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchLauncher: async ({ operation }: any) => {
          researchLaunches += 1;
          return {
            ok: true,
            report: {
              question: operation.question,
              findings: [
                {
                  claim: "the fixture README is the project baseline",
                  evidence: ["README.md:1"],
                  confidence: "high",
                },
              ],
              alternatives: [],
              uncertainties: [],
              citations: [],
            },
          };
        },
      },
    });
    const started = await callTool(fixture, "director_start", {
      milestones: roster,
    });
    assert.equal(started.details.code, undefined, started.text);
    const waitForChildren = async (count: number): Promise<void> => {
      const deadline = Date.now() + 6_000;
      while (fixture.hosted.children.length < count && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await fixture.hosted.waitUntilIdle();
      await ticks();
    };
    const recordNow = () =>
      (rootWorkflowState(fixture).directorRun as {
        record?: {
          run?: {
            phase?: string;
            rows?: Array<Record<string, any>>;
            project?: any;
            projectEvaluation?: { state?: string };
            evaluationHistory?: unknown[];
            correctiveHistory?: unknown[];
          };
          pendingDecision?: { kind?: string; id?: string };
          hold?: { reason?: string };
        };
      }).record;
    const status = async () => callTool(fixture, "director_status");

    await waitForChildren(1);
    assert.equal(recordNow()?.pendingDecision?.kind, "question");
    // Human goal update while the Planner question is pending.
    await fixture.pi.commands.director.handler(
      "steer Add Linux support to the CLI.",
      fixture.ctx,
    );
    assert.equal(
      recordNow()?.run?.project?.goal?.revision,
      2,
      "human steering recorded a durable goal revision",
    );
    // The goal update fences open work for revalidation while preserving the
    // accepted roster; the roadmap revision is exercised at the later safe
    // corrective boundary when the run has no owning prompt or operation.
    const answered = await callTool(fixture, "director_answer", {
      questionId: "question-f11-1",
      answers: ["keep"],
    });
    assert.equal(answered.details.code, undefined, answered.text);
    await fixture.hosted.waitUntilIdle();
    await ticks();
    assert.equal(recordNow()?.pendingDecision?.kind, "plan_assessment");
    const failedPlan = recordNow()?.run?.rows?.[0]?.planHash;
    const feedback = await callTool(fixture, "director_feedback", {
      notes: "Tighten the acceptance criteria and keep the roster.",
    });
    assert.equal(feedback.details.code, undefined, feedback.text);
    await fixture.hosted.waitUntilIdle();
    await ticks();
    assert.notEqual(recordNow()?.run?.rows?.[0]?.planHash, failedPlan);
    assert.equal(recordNow()?.run?.rows?.[0]?.reviewVerdict, "approved");
    const approve1 = await callTool(fixture, "director_approve");
    assert.equal(approve1.details.code, undefined, approve1.text);
    await waitForChildren(2);
    assert.equal(childRole(fixture.hosted.children[1]!), "orchestrator");
    fixture.hosted.children[1]!.settle();
    await ticks();
    assert.equal(recordNow()?.pendingDecision?.kind, "result_assessment");
    const accept1 = await callTool(fixture, "director_accept");
    assert.equal(accept1.details.code, undefined, accept1.text);

    // ── Milestone 2 ────────────────────────────────────────────────
    await waitForChildren(3);
    assert.equal(childRole(fixture.hosted.children[2]!), "planner");
    const approve2 = await callTool(fixture, "director_approve");
    assert.equal(approve2.details.code, undefined, approve2.text);
    await waitForChildren(4);
    assert.equal(childRole(fixture.hosted.children[3]!), "orchestrator");
    fixture.hosted.children[3]!.settle();
    await ticks();
    const accept2 = await callTool(fixture, "director_accept");
    assert.equal(accept2.details.code, undefined, accept2.text);

    // ── Integrated failure → durable corrective work ───────────────
    const deadline = Date.now() + 5_000;
    while (fixture.hosted.children.length < 5 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await fixture.hosted.waitUntilIdle();
    await ticks();
    const afterGap = recordNow();
    assert.equal(afterGap?.run?.phase, "running");
    assert.equal(afterGap?.run?.projectEvaluation?.state, "incomplete");
    assert.equal(afterGap?.run?.rows?.length, 3);
    assert.match(String(afterGap?.run?.rows?.[2]?.text), /^Corrective:/);
    assert.equal(childRole(fixture.hosted.children[4]!), "planner");
    const approveFix = await callTool(fixture, "director_approve");
    assert.equal(approveFix.details.code, undefined, approveFix.text);
    const fixDeadline = Date.now() + 5_000;
    while (fixture.hosted.children.length < 6 && Date.now() < fixDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await fixture.hosted.waitUntilIdle();
    await ticks();
    assert.equal(childRole(fixture.hosted.children[5]!), "orchestrator");
    fixture.hosted.children[5]!.settle();
    await ticks();
    const acceptFix = await callTool(fixture, "director_accept");
    assert.equal(acceptFix.details.code, undefined, acceptFix.text);
    await ticks();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await ticks();
    const final = recordNow();
    assert.equal(final?.run?.projectEvaluation?.state, "complete");
    assert.equal(final?.run?.phase, "complete");
    assert.ok(final?.run?.rows?.every((row) => row.status === "accepted"));
    assert.ok((final?.run?.evaluationHistory ?? []).length >= 2);
    assert.ok((final?.run?.correctiveHistory ?? []).length >= 1);
    assert.ok(
      fixture.hosted.children.filter((child) => childRole(child) === "orchestrator")
        .length >= 3,
      "three Orchestrator runs executed (M1, M2, corrective)",
    );
    const acceptedBuilders = buildChild.created.length;
    assert.ok(
      acceptedBuilders >= 9,
      "at least eight accepted Builder rows plus corrective work",
    );
    // Budgeted offline research runs once through the durable research ledger.
    const research = await callTool(fixture, "director_research", {
      question: "Which evidence proves the integrated candidate?",
      ref: final?.run?.rows?.[2]?.ref ?? "3",
      returnAction: "director_status",
    });
    assert.equal(research.details.code, undefined, research.text);
    await ticks();
    assert.equal(researchLaunches, 1);
    const durableResearch = fixture.pi.entries.filter(
      (entry) => entry.type === "workflow-research-operation",
    );
    assert.ok(durableResearch.length >= 2);
    const report = await status();
    assert.match(report.text, /Delivery is supported by current integrated evidence/);
    assert.match(report.text, /accepted/i);
  } finally {
    fixture.cleanup();
  }
});

test("F10: two-component integrated failure drives durable evaluation and corrective work", async () => {
  let scriptedPlanPath = "";
  const buildChild = makeFakeOrchestratorChildFactory({
    settleOnPrompt: false,
    todos: [{ text: "repair the integrated join", status: "completed" }],
    summary: "integrated join repaired",
  });
  const fixture = writeDirectorRootFixture({
    createOrchestratorChild: buildChild.factory as never,
    script: async (child) => {
      const role = childRole(child);
      if (role === "planner") {
        appendPlannerPlanReport(child, { planPath: scriptedPlanPath });
        return;
      }
      if (role === "orchestrator") {
        fs.writeFileSync(path.join(fixture.cwd, "src", "app.txt"), "integrated-ok\n");
        await driveOrchestratorToAcceptedRun(child, buildChild, ["1"]);
      }
    },
  });
  scriptedPlanPath = fixture.planPath;
  try {
    fs.mkdirSync(path.join(fixture.cwd, "src"), { recursive: true });
    fs.writeFileSync(path.join(fixture.cwd, "src", "app.txt"), "broken\n");
    fs.writeFileSync(
      path.join(fixture.cwd, "check-integrated.mjs"),
      `import fs from "node:fs"; process.exit(fs.readFileSync("src/app.txt","utf8").trim()==="integrated-ok"?0:1);\n`,
    );
    const roadmap = [
      "# Roadmap",
      "",
      "## Milestones",
      "",
      "### M1 — one",
      "",
      "Quoted milestone one.",
      "",
      "### M2 — two",
      "",
      "Quoted milestone two.",
      "",
    ].join("\n");
    fs.writeFileSync(fixture.roadmapPath, roadmap, "utf8");
    fs.writeFileSync(
      path.join(fixture.agentDir, "settings.json"),
      JSON.stringify({
        workflow: {
          commitPolicy: { mode: "never" },
          director: {
            integrationChecks: [
              {
                id: "journey",
                text: "integrated journey works",
                argv: [process.execPath, "check-integrated.mjs"],
                exitCode: 0,
              },
            ],
          },
        },
      }),
      "utf8",
    );
    const goal = createGoalRevision({
      revision: 1,
      content: {
        statement: "ship the two-component product",
        constraints: [],
        successCriteria: ["integrated journey works"],
        exclusions: [],
        priorities: [],
        unresolvedDecisions: [],
      },
      actor: "human",
      source: "handoff/1",
      at: 1,
    });
    assert.ok(goal.ok);
    const roster = [{ text: "M1 — one" }, { text: "M2 — two" }];
    const project = createDirectorProjectRecord({
      projectId: "project-1",
      goal: goal.value,
      roadmap: {
        path: fixture.roadmapPath,
        digest: planHash(roadmap),
        milestoneIds: roster.map((entry) => milestoneIdentity(entry.text)),
        dependencies: {},
      },
      approval: {
        decisionId: "handoff-1",
        planHash: planHash(roadmap),
        approvedAt: 1,
      },
    });
    assert.ok(project.ok);
    const log = createRoadmapLog({
      approvedDigest: planHash(roadmap),
      milestones: roster.map((entry) => ({
        id: milestoneIdentity(entry.text),
        text: entry.text,
      })),
    });
    assert.ok(log.ok);
    const planText = fs.readFileSync(fixture.planPath, "utf8");
    const baseRow = (fixture.run.rows as Array<Record<string, unknown>>)[0]!;
    const row1 = {
      ...baseRow,
      status: "accepted",
      milestoneId: milestoneIdentity("M1 — one"),
    };
    const row2 = {
      ...baseRow,
      ref: "2",
      text: "M2 — two",
      status: "accepted",
      milestoneId: milestoneIdentity("M2 — two"),
      planPath: fixture.planPath,
      planHash: planHash(planText),
      planHashBody: planHash(planText),
    };
    const seededRun = {
      ...fixture.run,
      phase: "running",
      roadmapHash: planHash(roadmap),
      rows: [row1, row2],
      project: project.value,
      roadmapLog: log.value,
    };
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = {
      version: 3,
      engine: "supervisor",
      record: { version: 1, revision: 0, run: seededRun },
    };
    await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
    // Explicit resume triggers host progression in this restored fixture.
    await callTool(fixture, "director_resume");
    await new Promise((resolve) => setTimeout(resolve, 60));
    await ticks();
    const recordNow = () =>
      (rootWorkflowState(fixture).directorRun as {
        record?: {
          run?: {
            phase?: string;
            rows?: Array<{ ref?: string; status?: string; text?: string }>;
            projectEvaluation?: { state?: string };
            evaluationHistory?: unknown[];
          };
          hold?: { reason?: string };
        };
      }).record;
    const afterFirst = recordNow();
    assert.equal(afterFirst?.run?.projectEvaluation?.state, "incomplete");
    assert.equal(afterFirst?.run?.phase, "running", "Director remains undelivered");
    assert.equal(
      afterFirst?.run?.rows?.length,
      3,
      "a bounded corrective milestone was added",
    );
    assert.match(String(afterFirst?.run?.rows?.[2]?.text), /^Corrective:/);
    assert.ok((afterFirst?.run?.evaluationHistory ?? []).length >= 1);
    // The corrective row is admitted through the normal reviewed loop.
    const deadline = Date.now() + 3_000;
    while (fixture.hosted.children.length < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await fixture.hosted.waitUntilIdle();
    await ticks();
    // Approve its plan and accept its run_end through the regular tools.
    const approved = await callTool(fixture, "director_approve");
    assert.equal(approved.details.code, undefined, approved.text);
    const twoDeadline = Date.now() + 3_000;
    while (fixture.hosted.children.length < 2 && Date.now() < twoDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await fixture.hosted.waitUntilIdle();
    await ticks();
    const accepted = await callTool(fixture, "director_accept");
    assert.equal(accepted.details.code, undefined, accepted.text);
    await ticks();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await ticks();
    const final = recordNow();
    assert.equal(final?.run?.projectEvaluation?.state, "complete");
    assert.equal(final?.run?.phase, "complete");
    assert.ok((final?.run?.evaluationHistory ?? []).length >= 2);
    const report = await callTool(fixture, "director_status");
    assert.match(report.text, /Delivery is supported by current integrated evidence/);
  } finally {
    fixture.cleanup();
  }
});

// ── Incident 2026-12-23: Director profile switch must reach nested Builder ──

test("a root profile switch reaches an active nested Builder and waiting Orchestrator without a restart", async () => {
  let releaseBuilder: (() => void) | undefined;
  const builderHold = new Promise<void>((resolve) => {
    releaseBuilder = resolve;
  });
  const profile = (name: string, provider: string, id: string, builderThinking: string) => ({
    name,
    description: `${name} profile`,
    roles: {
      director: { provider, id, thinking: "xhigh" },
      planner: { provider, id, thinking: "xhigh" },
      orchestrator: { provider, id, thinking: "xhigh" },
      builder: { provider, id, thinking: builderThinking },
      reviewer: { provider, id, thinking: "high" },
      explorer: { provider, id, thinking: "low" },
    },
  });
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      const role = childRole(child);
      if (role === "orchestrator") {
        const started = await callChildTool(child, "orchestrator_start", {
          title: "nested",
          planPath: childPlanPath(child),
          steps: ["row one"],
        });
        assert.match(started.text, /created with/, started.text);
        const dispatched = await callChildTool(child, "orchestrator_dispatch", {
          rowRef: "1",
          instructions: "Do row one.",
        });
        assert.equal(dispatched.details.code, undefined, dispatched.text);
        return;
      }
      if (role === "builder") {
        await builderHold;
      }
    },
  });
  try {
    fs.writeFileSync(
      path.join(fixture.agentDir, "profiles.json"),
      JSON.stringify(
        {
          version: 1,
          profiles: [
            profile("A", "ai-z8", "mistral-5-nano", "high"),
            profile("B", "ai-z8", "qwen4", "high"),
          ],
        },
        null,
        2,
      ),
      "utf8",
    );
    await bootRoot(fixture, { schedule: () => ({ cancel() {} }) });
    await fixture.pi.commands["profile"].handler("use A", fixture.ctx);
    await ticks();
    const approve = await callTool(fixture, "director_approve");
    assert.equal(approve.details.code, undefined, approve.text);
    const deadline = Date.now() + 4_000;
    while (
      !fixture.hosted.children.some((child) => childRole(child) === "builder") &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await ticks();
    const orchestrator = fixture.hosted.children.find(
      (child) => childRole(child) === "orchestrator",
    );
    const builder = fixture.hosted.children.find(
      (child) => childRole(child) === "builder",
    );
    assert.ok(orchestrator, "the Orchestrator child exists");
    assert.ok(builder, "the nested Builder child exists");
    assert.equal(orchestrator.pi.getCurrentModel?.()?.id, "mistral-5-nano");
    assert.equal(builder.pi.getCurrentModel?.()?.id, "mistral-5-nano");
    const orchestratorSession = orchestrator.sessionId;
    const builderSession = builder.sessionId;
    const orchestratorRequestsBefore = orchestrator.requestModels.length;
    const builderRequestsBefore = builder.requestModels.length;

    await fixture.pi.commands["profile"].handler("use B", fixture.ctx);
    await ticks();

    assert.equal(fixture.pi.getCurrentModel?.()?.id, "qwen4");
    assert.equal(fixture.pi.getCurrentModel?.()?.thinking, "xhigh");
    assert.equal(
      orchestrator.pi.getCurrentModel?.()?.id,
      "qwen4",
      "the waiting Orchestrator switched in place",
    );
    assert.equal(orchestrator.pi.getCurrentModel?.()?.thinking, "xhigh");
    assert.equal(
      builder.pi.getCurrentModel?.()?.id,
      "qwen4",
      "the active nested Builder switched in place",
    );
    assert.equal(builder.pi.getCurrentModel?.()?.thinking, "high");
    assert.equal(orchestrator.sessionId, orchestratorSession, "same Orchestrator session");
    assert.equal(builder.sessionId, builderSession, "same Builder session");
    assert.equal(
      orchestrator.requestModels.length,
      orchestratorRequestsBefore,
      "switching alone never prompts the Orchestrator",
    );
    assert.equal(
      builder.requestModels.length,
      builderRequestsBefore,
      "switching alone never prompts the Builder",
    );
    const audit = fixture.pi.entries
      .filter((entry) => entry.type === "workflow-model-switch")
      .map((entry) => entry.data as Record<string, unknown>);
    assert.ok(
      audit.some(
        (entry) =>
          entry.outcome === "applied" &&
          typeof entry.revision === "number" &&
          (entry.ownerRole === "orchestrator" || entry.scope === "director-child"),
      ),
      `the Orchestrator switch is audited: ${JSON.stringify(audit)}`,
    );
    assert.ok(
      audit.some(
        (entry) =>
          entry.ownerRole === "builder" || entry.scope === "builder-child",
      ),
      `the Builder switch is audited: ${JSON.stringify(audit)}`,
    );

    // Finish the Builder: the next eligible Orchestrator request must use B.
    releaseBuilder?.();
    await builderHold;
    await ticks();
    await ticks();
    if (orchestrator.requestModels.length > orchestratorRequestsBefore) {
      const next = orchestrator.requestModels[orchestratorRequestsBefore]!;
      assert.equal(next.provider, "ai-z8");
      assert.equal(next.id, "qwen4", "the next Orchestrator request uses B");
    }
  } finally {
    releaseBuilder?.();
    fixture.cleanup();
  }
});

const hostResearchReport = {
  question: "When is a receipt complete?",
  findings: [{ claim: "a partial receipt leaves the order open", evidence: ["docs:12"], confidence: "high" }],
  alternatives: [],
  uncertainties: [],
  citations: [],
};

test("research host: a reviewed receipt persists review without execution authority", async () => {
  const fixture = writeDirectorRootFixture({ script: async () => {} });
  try {
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchLauncher: async () => ({ ok: true, report: hostResearchReport }),
        researchReview: () => ({ decision: "accept", rationale: "reviewed synthetic source" }),
      },
    });
    const requested = await callTool(fixture, "director_research", {
      question: "When is a receipt complete?",
      ref: "1",
    });
    assert.equal(requested.details.code, undefined, requested.text);
    await ticks();
    const operations = fixture.pi.entries
      .filter((entry) => entry.type === "workflow-research-operation")
      .map((entry) => (entry.data as any).operation);
    const settled = operations.at(-1);
    assert.ok(settled, "the real owner persisted the report receipt");
    assert.equal(settled.phase, "reported");
    assert.equal(settled.review.decision, "accept");
    assert.equal(settled.review.reviewer, "director");
    assert.ok(settled.pendingReturn, "the return remains pending until its own admission");
    assert.equal(settled.consumption, undefined, "receipt review is not consumption");
    const row = (rootWorkflowState(fixture).directorRun as any).rows[0];
    assert.equal(row.status, "plan_ready");
    assert.equal(row.nativeReceipt, undefined, "research cannot create a native receipt");
    const wakes = fixture.pi.sent.filter((entry: any) => entry.content?.customType === "workflow-director-decision");
    assert.equal(wakes.length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("research host: unavailable model and disabled authority are capability results", async () => {
  for (const mode of ["model", "authority"] as const) {
    let launches = 0;
    const fixture = writeDirectorRootFixture({ script: async () => {} });
    try {
      await bootRoot(fixture, {
        schedule: () => ({ cancel() {} }),
        deps: mode === "authority"
          ? {
              researchPolicyAuthorized: false,
              researchLauncher: async () => {
                launches += 1;
                return { ok: false as const, kind: "model", error: "no researcher model is configured" };
              },
            }
          : {},
      });
      await callTool(fixture, "director_research", { question: "external rule?", ref: "1" });
      await ticks();
      const operation = fixture.pi.entries
        .filter((entry) => entry.type === "workflow-research-operation")
        .map((entry) => (entry.data as any).operation)
        .at(-1);
      assert.equal(operation.phase, "failed");
      assert.equal(operation.failure.kind, mode);
      assert.equal(launches, 0);
      assert.equal(fixture.hosted.children.length, 0, "no researcher or fallback child was created");
      assert.equal(operation.review, undefined, "a capability failure is not a reviewed conclusion");
    } finally {
      fixture.cleanup();
    }
  }
});

test("research host: queued custody launches once after the Planner settlement", async () => {
  let releasePlanner!: () => void;
  const plannerHold = new Promise<void>((resolve) => { releasePlanner = resolve; });
  let launches = 0;
  const fixture = writeDirectorRootFixture({
    row: {
      status: "pending",
      plannerAttempts: 0,
      attempts: [],
      currentAttemptId: undefined,
      currentTurnToken: undefined,
      planPath: undefined,
      planHash: undefined,
      planHashBody: undefined,
      reviewVerdict: undefined,
    },
    script: async (child) => {
      if (childRole(child) === "planner") await plannerHold;
    },
  });
  try {
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchLauncher: async () => {
          launches += 1;
          return { ok: true, report: hostResearchReport };
        },
      },
    });
    const dispatched = await callTool(fixture, "director_dispatch");
    assert.equal(dispatched.details.code, undefined, dispatched.text);
    const deadline = Date.now() + 3_000;
    while (fixture.hosted.children.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const planner = fixture.hosted.children[0];
    assert.ok(planner, "the real Planner owns the active turn");
    const queued = await callTool(fixture, "director_research", {
      question: "When is a receipt complete?",
      ref: "1",
    });
    assert.match(queued.text, /queued/i, queued.text);
    assert.equal(launches, 0, "custody prevents launch");
    appendPlannerPlanReport(planner, { planPath: fixture.planPath });
    releasePlanner();
    await fixture.hosted.waitUntilIdle();
    await ticks();
    assert.equal(launches, 1, "the verified Planner settlement releases exactly one queued operation");
  } finally {
    releasePlanner?.();
    fixture.cleanup();
  }
});

test("research host: pre-approval authoring has no research path or child", async () => {
  const fixture = writeDirectorRootFixture({ script: async () => {} });
  try {
    const branch = fixture.ctx.sessionManager.getBranch() as Array<{
      data: Record<string, unknown>;
    }>;
    branch[0]!.data.directorRun = null;
    branch[0]!.data.directorIntent = true;
    let launches = 0;
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchLauncher: async () => {
          launches += 1;
          return { ok: true as const, report: hostResearchReport };
        },
      },
    });
    assert.equal(fixture.pi.getActiveTools().includes("director_research"), false);
    const result = await callTool(fixture, "director_research", {
      kind: "authoring",
      question: "external rule?",
    });
    assert.match(result.text, /Pre-approval research is not exposed/);
    assert.equal(launches, 0);
    assert.equal(
      fixture.pi.entries.filter((entry) => entry.type === "workflow-research-operation").length,
      0,
    );
  } finally {
    fixture.cleanup();
  }
});

test("research host: bound authoring research keeps the exact draft basis", async () => {
  const fixture = writeDirectorRootFixture({ script: async () => {} });
  try {
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchLauncher: async () => ({ ok: true as const, report: hostResearchReport }),
        researchReview: () => ({ decision: "accept" as const, rationale: "reviewed draft source" }),
      },
    });
    const requested = await callTool(fixture, "director_research", {
      kind: "authoring",
      question: "Which receipt rule applies to this draft?",
      ref: "1",
    });
    assert.equal(requested.details.code, undefined, requested.text);
    await ticks();
    const operation = fixture.pi.entries
      .filter((entry) => entry.type === "workflow-research-operation")
      .map((entry) => (entry.data as any).operation)
      .at(-1);
    assert.equal(operation.identity.phase, "pre-run");
    assert.equal(operation.identity.draftGeneration, 0);
    assert.equal(operation.identity.draftHash, fixture.run.roadmapHash);
    assert.equal(operation.identity.runId, undefined);
    assert.equal(operation.identity.attemptId, undefined);
    const row = (rootWorkflowState(fixture).directorRun as any).rows[0];
    assert.equal(row.nativeReceipt, undefined);
  } finally {
    fixture.cleanup();
  }
});

test("research host: one bounded refinement reuses the request budget", async () => {
  let launches = 0;
  const fixture = writeDirectorRootFixture({ script: async () => {} });
  try {
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchMaxRounds: 1,
        researchLauncher: async () => {
          launches += 1;
          return { ok: true as const, report: hostResearchReport };
        },
        researchReview: () => launches === 1
          ? { decision: "refine" as const, rationale: "check the source once more" }
          : { decision: "accept" as const, rationale: "refined source accepted" },
      },
    });
    await callTool(fixture, "director_research", {
      question: "When is a receipt complete?",
      ref: "1",
    });
    await ticks();
    await ticks();
    assert.equal(launches, 2);
    const operations = fixture.pi.entries
      .filter((entry) => entry.type === "workflow-research-operation")
      .map((entry) => (entry.data as any).operation);
    const first = operations.filter((operation) => operation.id === "research-1").at(-1);
    const second = operations.filter((operation) => operation.id === "research-2").at(-1);
    assert.equal(first.review.decision, "refine");
    assert.equal(first.pendingReturn, undefined);
    assert.equal(second.review.decision, "accept");
    assert.equal(second.budget.rounds, 1);
    assert.equal(second.usedBudget.calls, 1);
    assert.equal(second.consumption, undefined);
    const row = (rootWorkflowState(fixture).directorRun as any).rows[0];
    assert.equal(row.nativeReceipt, undefined);
  } finally {
    fixture.cleanup();
  }
});

test("research host: steering cancels the live request and a late callback has no effect", async () => {
  let releaseResearch!: (value: unknown) => void;
  const researchHold = new Promise((resolve) => { releaseResearch = resolve; });
  let releaseOrchestrator!: () => void;
  const orchestratorHold = new Promise<void>((resolve) => { releaseOrchestrator = resolve; });
  let orchestratorTurns = 0;
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      if (childRole(child) === "orchestrator") {
        orchestratorTurns += 1;
        if (orchestratorTurns === 1) await orchestratorHold;
      }
    },
  });
  try {
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchLauncher: () => researchHold as Promise<any>,
      },
    });
    const requested = await callTool(fixture, "director_research", {
      question: "When is a receipt complete?",
      ref: "1",
    });
    assert.equal(requested.details.code, undefined, requested.text);
    const approved = await callTool(fixture, "director_approve");
    assert.equal(approved.details.code, undefined, approved.text);
    const deadline = Date.now() + 3_000;
    while (fixture.hosted.children.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const steered = await callTool(fixture, "director_steer", {
      text: "change the receipt rule before the next turn",
    });
    assert.equal(steered.details.code, undefined, steered.text);
    releaseResearch({ ok: true, report: hostResearchReport });
    await ticks();
    const operation = fixture.pi.entries
      .filter((entry) => entry.type === "workflow-research-operation")
      .map((entry) => (entry.data as any).operation)
      .at(-1);
    assert.equal(operation.phase, "cancelled");
    assert.equal(operation.receipt, undefined);
    assert.equal(operation.review, undefined);
    assert.equal(operation.consumption, undefined);
    const row = (rootWorkflowState(fixture).directorRun as any).rows[0];
    assert.equal(row.nativeReceipt, undefined);
    assert.notEqual(row.status, "accepted");
  } finally {
    releaseResearch?.({ ok: false, error: "cleanup" });
    releaseOrchestrator?.();
    fixture.cleanup();
  }
});

test("research host: pause holds the wake and resume delivers it once", async () => {
  let releaseResearch!: (value: unknown) => void;
  const researchHold = new Promise((resolve) => { releaseResearch = resolve; });
  let releaseOrchestrator!: () => void;
  const orchestratorHold = new Promise<void>((resolve) => { releaseOrchestrator = resolve; });
  let orchestratorTurns = 0;
  const fixture = writeDirectorRootFixture({
    script: async (child) => {
      if (childRole(child) === "orchestrator") {
        orchestratorTurns += 1;
        if (orchestratorTurns === 1) await orchestratorHold;
      }
    },
  });
  const researchWakes = () => fixture.pi.sent.filter((entry: any) =>
    entry.content?.customType === "workflow-director-decision" &&
    JSON.stringify(entry.content).includes("wake-research-1"),
  );
  try {
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchLauncher: () => researchHold as Promise<any>,
        researchReview: () => ({ decision: "accept" as const, rationale: "reviewed after resume" }),
      },
    });
    await callTool(fixture, "director_research", {
      question: "When is a receipt complete?",
      ref: "1",
    });
    const approved = await callTool(fixture, "director_approve");
    assert.equal(approved.details.code, undefined, approved.text);
    const deadline = Date.now() + 3_000;
    while (fixture.hosted.children.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await fixture.pi.commands["director"].handler("pause", fixture.ctx);
    assert.equal((rootWorkflowState(fixture).directorRun as any).phase, "paused");
    releaseResearch({ ok: true, report: hostResearchReport });
    await ticks();
    const held = fixture.pi.entries
      .filter((entry) => entry.type === "workflow-research-operation")
      .map((entry) => (entry.data as any).operation)
      .at(-1);
    assert.ok(held.receipt);
    assert.equal(held.receipt.deliveredAt, undefined);
    assert.equal(held.review, undefined);
    assert.equal(researchWakes().length, 0);
    await fixture.pi.commands["director"].handler("resume", fixture.ctx);
    await ticks();
    const delivered = fixture.pi.entries
      .filter((entry) => entry.type === "workflow-research-operation")
      .map((entry) => (entry.data as any).operation)
      .at(-1);
    assert.ok(delivered.review);
    assert.equal(delivered.receipt.deliveredAt !== undefined, true);
    assert.equal(researchWakes().length, 1);
    await fixture.pi.commands["director"].handler("resume", fixture.ctx);
    await ticks();
    assert.equal(
      researchWakes().length,
      1,
      "a repeated resume never repeats the research wake",
    );
  } finally {
    releaseResearch?.({ ok: false, error: "cleanup" });
    releaseOrchestrator?.();
    fixture.cleanup();
  }
});

test("research host: interrupted restore fences the old callback without relaunch", async () => {
  let releaseResearch!: (value: unknown) => void;
  const researchHold = new Promise((resolve) => { releaseResearch = resolve; });
  const first = writeDirectorRootFixture({ script: async () => {} });
  try {
    await bootRoot(first, {
      schedule: () => ({ cancel() {} }),
      deps: { researchLauncher: () => researchHold as Promise<any> },
    });
    await callTool(first, "director_research", {
      question: "When is a receipt complete?",
      ref: "1",
    });
    const saved = first.pi.entries.filter((entry) => entry.type === "workflow-research-operation");
    assert.ok(saved.some((entry) => (entry.data as any).operation.phase === "running"));
    const second = writeDirectorRootFixture({ script: async () => {} });
    try {
      const branch = second.ctx.sessionManager.getBranch() as Array<Record<string, unknown>>;
      for (const entry of saved) {
        branch.push({
          type: "custom",
          customType: "workflow-research-operation",
          data: entry.data,
        });
      }
      let launches = 0;
      await bootRoot(second, {
        schedule: () => ({ cancel() {} }),
        deps: {
          researchLauncher: async () => {
            launches += 1;
            return { ok: true as const, report: hostResearchReport };
          },
        },
      });
      const restored = second.pi.entries
        .filter((entry) => entry.type === "workflow-research-operation")
        .map((entry) => (entry.data as any).operation)
        .at(-1);
      assert.equal(restored.phase, "failed");
      assert.equal(restored.failure.kind, "interrupted");
      assert.equal(launches, 0);
      const before = second.pi.entries.length;
      releaseResearch({ ok: true, report: hostResearchReport });
      await ticks();
      assert.equal(second.pi.entries.length, before, "the stale callback changes no restored host state");
    } finally {
      second.cleanup();
    }
  } finally {
    releaseResearch?.({ ok: false, error: "cleanup" });
    first.cleanup();
  }
});

test("research host: consumed domain evidence reaches only the scoped Planner brief", async () => {
  const recorded = recordResearchSource(createResearchRegistry({ projectId: "p" }), {
    url: "https://docs.example.com/receipts",
    title: "Receipt semantics",
    body: "A partial receipt leaves the order open until all units arrive.",
    retrievedAt: 100,
    version: "2026-01",
    locator: "section 2",
  });
  assert.equal(recorded.ok, true);
  const registry = (recorded as any).registry;
  const sourceId = (recorded as any).source.sourceId;
  const report = {
    ...hostResearchReport,
    findings: [{
      claim: "receipt: a partial receipt leaves the order open",
      evidence: ["section 2"],
      confidence: "high" as const,
    }],
    citations: [sourceId],
  };
  let plannerTurns = 0;
  const fixture = writeDirectorRootFixture({
    row: {
      status: "pending",
      plannerAttempts: 0,
      attempts: [],
      currentAttemptId: undefined,
      currentTurnToken: undefined,
      planPath: undefined,
      planHash: undefined,
      planHashBody: undefined,
      reviewVerdict: undefined,
    },
    script: async (child) => {
      if (childRole(child) === "planner") {
        plannerTurns += 1;
        if (plannerTurns === 1) appendPlannerPlanReport(child, { planPath: fixture.planPath, reviewVerdict: "rejected" });
      }
    },
  });
  try {
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchRegistry: registry,
        researchLauncher: async () => ({ ok: true as const, report }),
        researchReview: () => ({ decision: "accept" as const, rationale: "reviewed synthetic receipt source" }),
      },
    });
    const dispatched = await callTool(fixture, "director_dispatch");
    assert.equal(dispatched.details.code, undefined, dispatched.text);
    await fixture.hosted.waitUntilIdle();
    await ticks();
    const requested = await callTool(fixture, "director_research", {
      question: "When is a receipt complete?",
      ref: "1",
    });
    assert.equal(requested.details.code, undefined, requested.text);
    await ticks();
    const feedback = await callTool(fixture, "director_feedback", {
      notes: "apply the reviewed partial-receipt rule",
    });
    assert.equal(feedback.details.code, undefined, feedback.text);
    await ticks();
    const operation = fixture.pi.entries
      .filter((entry) => entry.type === "workflow-research-operation")
      .map((entry) => (entry.data as any).operation)
      .at(-1);
    assert.equal(operation.review.decision, "accept");
    assert.ok(operation.consumption);
    assert.equal(operation.consumption.consumedBy, "director-feedback");
    const planner = fixture.hosted.children.find((child) => childRole(child) === "planner");
    assert.ok(planner);
    const prompts = planner.requestModels.map((entry) => entry.text).join("\n");
    assert.match(prompts, /Reviewed research domain constraints/);
    assert.match(prompts, /partial receipt leaves the order open/);
    assert.doesNotMatch(prompts, /https:\/\/docs\.example\.com\/receipts/);
  } finally {
    fixture.cleanup();
  }
});

test("research host: critical provenance and source conflicts reject adoption", async () => {
  for (const mode of ["fabricated", "conflict"] as const) {
    const first = recordResearchSource(createResearchRegistry({ projectId: "p" }), {
      url: "https://docs.example.com/receipt",
      body: mode === "conflict" ? "partial receipt stays open" : "receipt rule",
      retrievedAt: 100,
    });
    assert.equal(first.ok, true);
    let registry = (first as any).registry;
    const sourceId = (first as any).source.sourceId;
    if (mode === "conflict") {
      const second = recordResearchSource(registry, {
        url: "https://docs.example.com/receipt",
        body: "partial receipt completes the order",
        retrievedAt: 101,
      });
      assert.equal(second.ok, true);
      registry = (second as any).registry;
    }
    const fixture = writeDirectorRootFixture({ script: async () => {} });
    try {
      await bootRoot(fixture, {
        schedule: () => ({ cancel() {} }),
        deps: {
          researchMaxRounds: 0,
          researchRegistry: registry,
          researchLauncher: async () => ({
            ok: true as const,
            report: {
              ...hostResearchReport,
              citations: [mode === "fabricated" ? "src-000000000000" : sourceId],
            },
          }),
          researchReview: () => ({ decision: "accept" as const, rationale: "confident but invalid" }),
        },
      });
      await callTool(fixture, "director_research", {
        question: "When is a receipt complete?",
        ref: "1",
      });
      await ticks();
      const operation = fixture.pi.entries
        .filter((entry) => entry.type === "workflow-research-operation")
        .map((entry) => (entry.data as any).operation)
        .at(-1);
      assert.equal(operation.review.decision, "reject");
      assert.deepEqual(operation.review.acceptedScope, []);
      assert.equal(operation.review.domain, undefined);
      assert.equal(operation.consumption, undefined);
      if (mode === "fabricated") {
        assert.ok(operation.review.assessment.issues.some((issue: any) => issue.code === "fabricated-citation"));
      } else {
        assert.ok(operation.review.assessment.issues.some((issue: any) => issue.code === "version-conflict"));
      }
      const row = (rootWorkflowState(fixture).directorRun as any).rows[0];
      assert.equal(row.nativeReceipt, undefined);
    } finally {
      fixture.cleanup();
    }
  }
});

test("research host: partial acceptance retains unknowns without consuming a return", async () => {
  const recorded = recordResearchSource(createResearchRegistry({ projectId: "p" }), {
    url: "https://docs.example.com/receipt",
    body: "partial receipt stays open",
    retrievedAt: 100,
  });
  assert.equal(recorded.ok, true);
  const fixture = writeDirectorRootFixture({ script: async () => {} });
  try {
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchRegistry: (recorded as any).registry,
        researchLauncher: async () => ({
          ok: true as const,
          report: {
            ...hostResearchReport,
            citations: [(recorded as any).source.sourceId],
            uncertainties: ["one source is unavailable"],
          },
        }),
        researchReview: () => ({
          decision: "accept-partial" as const,
          rationale: "partial coverage",
          partialCoverageRationale: "the missing source does not affect this milestone",
        }),
      },
    });
    await callTool(fixture, "director_research", {
      question: "When is a receipt complete?",
      ref: "1",
    });
    await ticks();
    const operation = fixture.pi.entries
      .filter((entry) => entry.type === "workflow-research-operation")
      .map((entry) => (entry.data as any).operation)
      .at(-1);
    assert.equal(operation.review.decision, "accept-partial");
    assert.deepEqual(operation.review.unresolved, ["one source is unavailable"]);
    assert.ok(operation.review.domain);
    assert.equal(operation.consumption, undefined);
    const row = (rootWorkflowState(fixture).directorRun as any).rows[0];
    assert.equal(row.nativeReceipt, undefined);
  } finally {
    fixture.cleanup();
  }
});

test("research host: answered question consumes research once and duplicate is fenced", async () => {
  let plannerTurns = 0;
  const fixture = writeDirectorRootFixture({
    row: {
      status: "pending",
      plannerAttempts: 0,
      attempts: [],
      currentAttemptId: undefined,
      currentTurnToken: undefined,
      planPath: undefined,
      planHash: undefined,
      planHashBody: undefined,
      reviewVerdict: undefined,
    },
    script: async (child) => {
      if (childRole(child) === "planner") {
        plannerTurns += 1;
        if (plannerTurns === 1) appendPlannerQuestion(child, { id: "q-1", text: "Which receipt rule applies?" });
      }
    },
  });
  try {
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchLauncher: async () => ({ ok: true as const, report: hostResearchReport }),
        researchReview: () => ({ decision: "accept" as const, rationale: "reviewed answer source" }),
      },
    });
    const dispatched = await callTool(fixture, "director_dispatch");
    assert.equal(dispatched.details.code, undefined, dispatched.text);
    await fixture.hosted.waitUntilIdle();
    await ticks();
    const requested = await callTool(fixture, "director_research", {
      question: "When is a receipt complete?",
      questionId: "q-1",
      ref: "1",
    });
    assert.equal(requested.details.code, undefined, requested.text);
    await ticks();
    const answered = await callTool(fixture, "director_answer", {
      questionId: "q-1",
      answers: ["keep"],
    });
    assert.equal(answered.details.code, undefined, answered.text);
    await ticks();
    const operation = fixture.pi.entries
      .filter((entry) => entry.type === "workflow-research-operation")
      .map((entry) => (entry.data as any).operation)
      .at(-1);
    assert.equal(operation.review.decision, "accept");
    assert.equal(operation.consumption.consumedBy, "director-answer");
    const planner = fixture.hosted.children.find((child) => childRole(child) === "planner");
    assert.ok(planner);
    const answeredReceipts = () => planner.entries.filter((entry) =>
      entry.customType === WORKFLOW_QUESTION_ENTRY && (entry.data as any).status === "answered",
    );
    assert.equal(answeredReceipts().length, 1);
    const duplicate = await callTool(fixture, "director_answer", {
      questionId: "q-1",
      answers: ["change"],
    });
    assert.notEqual(duplicate.details.code, undefined);
    assert.equal(answeredReceipts().length, 1);
    assert.equal(
      fixture.pi.entries.filter((entry) => entry.type === "workflow-research-operation" && (entry.data as any).operation.consumption).length,
      1,
    );
  } finally {
    fixture.cleanup();
  }
});

test("research host: failed answer tombstone invalidates the research continuation", async () => {
  let plannerTurns = 0;
  const fixture = writeDirectorRootFixture({
    row: {
      status: "pending",
      plannerAttempts: 0,
      attempts: [],
      currentAttemptId: undefined,
      currentTurnToken: undefined,
      planPath: undefined,
      planHash: undefined,
      planHashBody: undefined,
      reviewVerdict: undefined,
    },
    script: async (child) => {
      if (childRole(child) === "planner") {
        plannerTurns += 1;
        if (plannerTurns === 1) appendPlannerQuestion(child, { id: "q-1", text: "Which receipt rule applies?" });
      }
    },
  });
  try {
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchLauncher: async () => ({ ok: true as const, report: hostResearchReport }),
        researchReview: () => ({ decision: "accept" as const, rationale: "reviewed answer source" }),
      },
    });
    await callTool(fixture, "director_dispatch");
    await fixture.hosted.waitUntilIdle();
    await ticks();
    await callTool(fixture, "director_research", {
      question: "When is a receipt complete?",
      questionId: "q-1",
      ref: "1",
    });
    await ticks();
    const planner = fixture.hosted.children.find((child) => childRole(child) === "planner");
    assert.ok(planner);
    const manager = planner.ctx.sessionManager as any;
    const original = manager.appendCustomEntry;
    manager.appendCustomEntry = (type: string, data: unknown) => {
      if (type === WORKFLOW_QUESTION_ENTRY && (data as any).status === "answered") return undefined;
      return original(type, data);
    };
    const failed = await callTool(fixture, "director_answer", {
      questionId: "q-1",
      answers: ["keep"],
    });
    assert.equal(failed.details.code, "question_receipt_failed");
    const operation = fixture.pi.entries
      .filter((entry) => entry.type === "workflow-research-operation")
      .map((entry) => (entry.data as any).operation)
      .at(-1);
    assert.equal(operation.pendingReturn, undefined);
    assert.equal(operation.consumption, undefined);
    assert.ok(operation.invalidatedReturn);
  } finally {
    fixture.cleanup();
  }
});

test("research host: approved registry provenance survives restart", async () => {
  const recorded = recordResearchSource(createResearchRegistry({ projectId: "p" }), {
    url: "https://docs.example.com/receipt",
    body: "partial receipt stays open",
    retrievedAt: 100,
  });
  assert.equal(recorded.ok, true);
  const registry = (recorded as any).registry;
  const sourceId = (recorded as any).source.sourceId;
  const first = writeDirectorRootFixture({ script: async () => {} });
  try {
    await bootRoot(first, {
      schedule: () => ({ cancel() {} }),
      deps: { researchRegistry: registry },
    });
    const saved = first.pi.entries.find((entry) => entry.type === "workflow-research-registry");
    assert.ok(saved, "the host persisted the approved registry");
    const second = writeDirectorRootFixture({ script: async () => {} });
    try {
      const branch = second.ctx.sessionManager.getBranch() as Array<Record<string, unknown>>;
      branch.push({
        type: "custom",
        customType: "workflow-research-registry",
        data: saved.data,
      });
      await bootRoot(second, {
        schedule: () => ({ cancel() {} }),
        deps: {
          researchLauncher: async () => ({
            ok: true as const,
            report: {
              ...hostResearchReport,
              citations: [sourceId],
            },
          }),
          researchReview: () => ({ decision: "accept" as const, rationale: "restored source accepted" }),
        },
      });
      await callTool(second, "director_research", {
        question: "When is a receipt complete?",
        ref: "1",
      });
      await ticks();
      const operation = second.pi.entries
        .filter((entry) => entry.type === "workflow-research-operation")
        .map((entry) => (entry.data as any).operation)
        .at(-1);
      assert.equal(operation.review.decision, "accept");
      assert.equal(operation.review.domain.facts[0].source.sourceId, sourceId);
    } finally {
      second.cleanup();
    }
  } finally {
    first.cleanup();
  }
});

test("research host: competing domain claims retain conflict history for one outcome", async () => {
  const recorded = recordResearchSource(createResearchRegistry({ projectId: "p" }), {
    url: "https://docs.example.com/receipt",
    body: "synthetic receipt semantics",
    retrievedAt: 100,
  });
  assert.equal(recorded.ok, true);
  const sourceId = (recorded as any).source.sourceId;
  let launches = 0;
  const fixture = writeDirectorRootFixture({ script: async () => {} });
  try {
    await bootRoot(fixture, {
      schedule: () => ({ cancel() {} }),
      deps: {
        researchRegistry: (recorded as any).registry,
        researchLauncher: async () => {
          launches += 1;
          return {
            ok: true as const,
            report: {
              ...hostResearchReport,
              findings: [{
                claim: launches === 1
                  ? "receipt: a partial receipt leaves the order open"
                  : "receipt: a partial receipt completes the order",
                evidence: ["section 2"],
                confidence: "high" as const,
              }],
              citations: [sourceId],
            },
          };
        },
        researchReview: () => ({ decision: "accept" as const, rationale: "reviewed competing source" }),
      },
    });
    for (let index = 0; index < 2; index += 1) {
      await callTool(fixture, "director_research", {
        question: "When is a receipt complete?",
        ref: "1",
      });
      await ticks();
    }
    const operations = fixture.pi.entries
      .filter((entry) => entry.type === "workflow-research-operation")
      .map((entry) => (entry.data as any).operation);
    const second = operations.filter((operation) => operation.id === "research-2").at(-1);
    assert.equal(second.review.decision, "accept");
    assert.equal(second.review.domain.facts.length, 2);
    assert.ok(second.review.domain.conflicts.length > 0);
    assert.ok(second.review.domain.facts.some((fact: any) => fact.status === "conflict"));
    const row = (rootWorkflowState(fixture).directorRun as any).rows[0];
    assert.equal(row.nativeReceipt, undefined);
  } finally {
    fixture.cleanup();
  }
});
