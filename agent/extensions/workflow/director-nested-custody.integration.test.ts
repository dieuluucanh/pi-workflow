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
  WORKFLOW_REPORT_ENTRY,
} from "./director-protocol.ts";
import { readNewestTurnBinding } from "./session-lineage.ts";
import { exactArtifactHash, planHash, splitReviewerAppendix } from "./utils.ts";
import { logicalIndexFingerprint } from "./git-preflight.ts";
import {
  makeFakeCtx,
  makeFakeOrchestratorChildFactory,
  makeFakePi,
  supportedParentToolSurface,
} from "./test-support.ts";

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
function createPassiveManager(sessionId: string): Record<string, unknown> {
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
    getSessionFile: () => undefined,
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
    const raw: Record<string, unknown> = {
      isStreaming: false,
      subscribe(listener: (event: unknown) => void) {
        child.listeners.add(listener);
        return () => child.listeners.delete(listener);
      },
      async prompt(text: string) {
        if (disposed) return;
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
      ) => createPassiveManager(options?.id ?? `hosted-${++counter}`),
      inMemory: (_cwd: string, options?: { id?: string }) =>
        createPassiveManager(options?.id ?? `hosted-${++counter}`),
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
      const pi = makeFakePi({
        activeTools: Array.isArray(options.tools)
          ? (options.tools as string[])
          : undefined,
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
    phase: "running",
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
      },
    },
  ];
  made.ctx.sessionManager.getBranch = () => branch;
  made.ctx.sessionManager.buildContextEntries = () => branch;
  made.ctx.sessionManager.getLeafEntry = () => branch.at(-1);

  const hosted = makeHostedSdk({
    agentDir,
    cwd,
    selfPath: path.join(process.cwd(), "index.ts"),
    parentToolSurface: supportedParentToolSurface(),
    script: input.script,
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
  continuity?: { delayMs?: number; schedule?: (run: () => void, delayMs: number) => { cancel(): void } },
): Promise<void> {
  await workflowExtension(fixture.pi as never, {
    parentToolSurface: supportedParentToolSurface() as never,
    isTerminalHost: () => true,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    // Exercise the deterministic Director continuity seam: no test waits 30 s.
    directorContinuity: { delayMs: 10, ...continuity },
    loadSdk: async () => fixture.hosted.sdk as never,
  });
  await fixture.pi.emit("session_start", { reason: "startup" }, fixture.ctx);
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

/** Run a registered tool on a hosted child instance. */
async function callChildTool(
  child: HostedChild,
  name: string,
  params: Record<string, unknown> = {},
): Promise<{ text: string; details: Record<string, unknown> }> {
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
      prompts.some((text) => text.includes("Re-review the exact persisted plan")),
      "the child received the review-only kickoff",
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
 * Script a terminal Planner report bound to the admitted turn. This is the
 * test's stand-in for the Planner's own model turn: it writes the same v2
 * record the production Planner writes, on the child's real branch.
 */
function appendPlannerPlanReport(
  child: HostedChild,
  input: {
    planPath: string;
    reviewVerdict?: "approved" | "rejected" | "off";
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
): Promise<void> {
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
  const build = buildChild.created.at(-1);
  assert.ok(build, "the Orchestrator dispatched a Build child");
  build.emit({
    type: "tool_execution_end",
    toolCallId: "edit-1",
    toolName: "edit",
    args: { path: "src/row-work.ts" },
    durationMs: 1,
    isError: false,
  });
  build.settle("The authored slice is complete.");
  await ticks();
  const run = childOrchestratorRun(child);
  const row = run.rows[0]!;
  const attempt = row.attempts.at(-1)!;
  const accepted = await callChildTool(child, "orchestrator_accept", {
    rowRef: "1",
    expectedRunId: run.runId,
    expectedAttemptId: attempt.attemptId,
    expectedRevision: row.revision,
    evidenceSummary: "read the report and the retained attempt evidence",
  });
  assert.equal(accepted.details.code, undefined, accepted.text);
  assert.equal(
    childOrchestratorRun(child).phase,
    "completed",
    "the native Orchestrator run is complete before its terminal report",
  );
}

test("two-milestone trace: host progression drives both milestones with no mechanical verb", async () => {
  // The script runs after the fixture exists, so it reads the seeded plan path
  // through this binding rather than closing over an uninitialized value.
  let scriptedPlanPath = "";
  const buildChild = makeFakeOrchestratorChildFactory({
    settleOnPrompt: false,
    todos: [{ text: "row work", status: "completed" }],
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
        await driveOrchestratorToAcceptedRun(child, buildChild);
      }
    },
  });
  scriptedPlanPath = fixture.planPath;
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

    // ── Milestone 1 ────────────────────────────────────────────────
    // The host admits M1's Planner with no director_dispatch call.
    await waitForChildren(1);
    assert.equal(
      recordNow()?.run?.rows?.[0]?.status,
      "plan_ready",
      "the scripted Planner report is the CURRENT settlement, not a failure",
    );
    assert.equal(
      recordNow()?.pendingDecision?.kind,
      "plan_assessment",
      "the plan decision is recorded",
    );

    // The semantic decision (not a mechanical verb) admits the Orchestrator.
    const approved = await callTool(fixture, "director_approve");
    assert.equal(approved.details.code, undefined, approved.text);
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

    const accepted1 = await callTool(fixture, "director_accept");
    assert.equal(accepted1.details.code, undefined, accepted1.text);
    assert.equal(recordNow()?.run?.rows?.[0]?.status, "accepted");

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
  let scriptedPlanPath = fixture.planPath;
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
  let scriptedPlanPath = fixture.planPath;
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
  let scriptedPlanPath = fixture.planPath;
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
    await new Promise((resolve) => setTimeout(resolve, 200));

    const persisted = rootWorkflowState(fixture).directorRun;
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
  } finally {
    second?.cleanup();
    fixture.cleanup();
  }
});
