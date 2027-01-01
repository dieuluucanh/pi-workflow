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
  fauxToolCall,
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


/**
 * Incident regression: real work inside ONE open row, across several normal
 * assistant stops, must not be classified as stagnation. The durable-only
 * counter in the pinned controller saw an unchanged DONE set and paused on the
 * third boundary, forcing a human nudge. Native write/bash calls and their
 * real fixture effects are the evidence path here.
 */
test(
  "real SDK: productive work inside one open row keeps the same run going",
  { timeout: 120_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "fixture-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, "# Plan: fixture\n\n## Steps\n\n1. alpha\n2. beta\n3. gamma\n4. delta\n");
    const target = path.join(cwd, "value.txt");
    fs.writeFileSync(target, "0\n");
    fs.writeFileSync(path.join(cwd, "check.mjs"), "process.exit(0);\n");

    const previousAgent = process.env.PI_CODING_AGENT_DIR;
    const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

    const workflowExtension = (await import("./index.ts")).default;
    const faux = fauxProvider();
    const modelRuntime = await ModelRuntime.create();
    modelRuntime.registerNativeProvider(faux.provider);

    const stop = (text: string) => fauxAssistantMessage(text);
    const call = (name: string, args: Record<string, unknown>) =>
      fauxAssistantMessage([fauxToolCall(name, args as any)]);
    // The request right after the third consecutive unchanged-DONE boundary.
    const requestsAfterThirdBoundary: any[] = [];
    faux.setResponses([
      stop("Row one done. [DONE:1]"),
      stop("Row two done. [DONE:2]"),
      call("read", { path: target }),
      call("write", { path: target, content: "1\n" }),
      stop("slice 1 complete"),
      call("read", { path: target }),
      call("write", { path: target, content: "2\n" }),
      call("bash", { command: "node check.mjs" }),
      stop("slice 2 complete"),
      call("read", { path: target }),
      call("write", { path: target, content: "3\n" }),
      call("bash", { command: "node check.mjs" }),
      stop("slice 3 complete"),
      (context: any) => {
        requestsAfterThirdBoundary.push(context.messages);
        return call("read", { path: target });
      },
      call("write", { path: target, content: "4\n" }),
      call("bash", { command: "node check.mjs" }),
      stop("slice 4 complete"),
      stop("Row three done. [DONE:3]"),
      stop("Row four done. [DONE:4]"),
      stop("all work complete"),
    ]);

    const rows = ["alpha row", "beta row", "gamma row", "delta row"];
    const sessionManager = SessionManager.inMemory(cwd);
    sessionManager.appendCustomEntry("workflow", {
      mode: "build",
      enabled: false,
      executing: true,
      todos: rows.map((text, index) => ({
        step: index + 1,
        text,
        completed: false,
        status: "pending",
        ref: String(index + 1),
        label: String(index + 1),
        source: "agent",
      })),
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

    const settingsManager = SettingsManager.inMemory(
      { compaction: { enabled: false }, retry: { enabled: false } },
      { projectTrusted: true },
    );
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      model: faux.getModel(),
      resourceLoader,
      sessionManager,
      settingsManager,
      tools: ["read", "write", "bash"],
    });

    try {
      await session.bindExtensions({ mode: "print" });
      const before = faux.state.callCount;
      // One real human resume: the only nudge in this trace.
      await session.prompt("continue the current TODO list");
      const requests = faux.state.callCount - before;

      // The writes really executed before any assertion about continuation.
      assert.notEqual(
        fs.readFileSync(target, "utf8"),
        "0\n",
        "native writes executed in the fixture",
      );
      assert.ok(
        requests >= 17,
        `one resume carried the run through every productive boundary (requests: ${requests})`,
      );
      assert.equal(
        requestsAfterThirdBoundary.length,
        1,
        "the request after the third unchanged-DONE boundary happened",
      );
      const continuedRequest = JSON.stringify(requestsAfterThirdBoundary[0]);
      assert.match(
        continuedRequest,
        /DIRECT BUILD CONTINUATION/,
        "the next provider request carries the continuation instruction",
      );

      const branch = session.sessionManager.getBranch() as any[];
      const workflowEntries = branch.filter(
        (entry) => entry.type === "custom" && entry.customType === "workflow",
      );
      const last = workflowEntries[workflowEntries.length - 1] as any;
      const todos = Array.isArray(last?.data?.todos) ? last.data.todos : [];
      assert.equal(todos.length, 4, "the approved roster survived");
      assert.equal(
        todos.filter((item: any) => item.completed === true).length,
        4,
        "every row finished without a second human prompt",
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

/**
 * Explicit verification binding: a row-scoped check in the approved Markdown
 * plan cannot be evaded by `[DONE:n]` prose, and a receipt goes stale when a
 * later relevant change lands. Only the current, successful invocation counts.
 */
test(
  "real SDK: an explicit plan check gates its row and a stale receipt does not",
  { timeout: 120_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "fixture-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(
      planPath,
      "# Plan: fixture\n\n## Steps\n\n1. alpha\n2. beta\n\n## Verification\n\n### Row 2\n\n- `node check.mjs`\n",
    );
    const target = path.join(cwd, "value.txt");
    fs.writeFileSync(target, "0\n");
    fs.writeFileSync(path.join(cwd, "check.mjs"), "process.exit(0);\n");

    const previousAgent = process.env.PI_CODING_AGENT_DIR;
    const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

    const workflowExtension = (await import("./index.ts")).default;
    const faux = fauxProvider();
    const modelRuntime = await ModelRuntime.create();
    modelRuntime.registerNativeProvider(faux.provider);
    const stop = (text: string) => fauxAssistantMessage(text);
    const call = (name: string, args: Record<string, unknown>) =>
      fauxAssistantMessage([fauxToolCall(name, args as any)]);
    faux.setResponses([
      stop("Row one done. [DONE:1]"),
      stop("Row two done. [DONE:2]"), // premature: no check yet
      call("bash", { command: "node check.mjs" }),
      call("write", { path: target, content: "changed\n" }), // makes it stale
      stop("Row two done again. [DONE:2]"),
      call("bash", { command: "node check.mjs" }),
      stop("Row two verified. [DONE:2]"),
      stop("all work complete"),
    ]);

    const sessionManager = SessionManager.inMemory(cwd);
    sessionManager.appendCustomEntry("workflow", {
      mode: "build",
      enabled: false,
      executing: true,
      todos: ["alpha row", "beta row"].map((text, index) => ({
        step: index + 1,
        text,
        completed: false,
        status: "pending",
        ref: String(index + 1),
        label: String(index + 1),
        source: "agent",
      })),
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
      settingsManager: SettingsManager.inMemory(
        { compaction: { enabled: false }, retry: { enabled: false } },
        { projectTrusted: true },
      ),
      tools: ["read", "write", "bash"],
    });

    try {
      await session.bindExtensions({ mode: "print" });
      await session.prompt("continue the current TODO list");
      const branch = session.sessionManager.getBranch() as any[];
      const blocks = branch.filter(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "workflow-build-verification-block",
      );
      assert.ok(blocks.length >= 2, "premature and stale closures were reverted");
      const workflowEntries = branch.filter(
        (entry) => entry.type === "custom" && entry.customType === "workflow",
      );
      const last = workflowEntries[workflowEntries.length - 1] as any;
      const todos = Array.isArray(last?.data?.todos) ? last.data.todos : [];
      assert.equal(
        todos.filter((item: any) => item.completed === true).length,
        2,
        "the row closed only after the current check passed",
      );
      assert.equal(fs.readFileSync(target, "utf8"), "changed\n");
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

/**
 * A valid draft is not an accepted continuation: a later boundary handler can
 * veto it and the host then makes no further provider request. The persisted
 * draft and the diagnostic must keep those states distinct.
 */
test(
  "real SDK: a host-vetoed continuation draft starts no request",
  { timeout: 90_000 },
  async () => {
    const { cwd, agentDir, root } = tmpProject();
    const sessionDir = path.join(root, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    const planPath = path.join(cwd, ".pi", "plans", "fixture-plan.md");
    fs.mkdirSync(path.dirname(planPath), { recursive: true });
    fs.writeFileSync(planPath, "# Plan: fixture\n\n## Steps\n\n1. alpha\n");

    const previousAgent = process.env.PI_CODING_AGENT_DIR;
    const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;

    const workflowExtension = (await import("./index.ts")).default;
    const faux = fauxProvider();
    const modelRuntime = await ModelRuntime.create();
    modelRuntime.registerNativeProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage("made a change without closing the row"),
      fauxAssistantMessage("must never be requested"),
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
        // Registered after Workflow: the host's last override wins.
        (pi) =>
          pi.on("agent_before_settle", async () => ({ continue: false })),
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
      settingsManager: SettingsManager.inMemory(
        { compaction: { enabled: false }, retry: { enabled: false } },
        { projectTrusted: true },
      ),
      tools: ["read"],
    });

    try {
      await session.bindExtensions({ mode: "print" });
      const before = faux.state.callCount;
      await session.prompt("continue the current TODO list");
      assert.equal(
        faux.state.callCount - before,
        1,
        "the veto prevented the extra provider request",
      );
      const branch = session.sessionManager.getBranch() as any[];
      const drafts = branch.filter(
        (entry) =>
          entry.type === "custom_message" &&
          entry.customType === BUILD_CONTINUE_CUSTOM_TYPE,
      );
      assert.equal(drafts.length, 1, "the proposed draft is still persisted");
      const boundaries = branch.filter(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "workflow-build-boundary",
      );
      const proposed = boundaries.filter(
        (entry: any) => entry.data?.proposed === true,
      );
      assert.equal(proposed.length, 1);
      assert.equal(proposed[0].data.observed, false);
      assert.equal(
        boundaries.some(
          (entry: any) =>
            entry.data?.phase === "continuation-observed",
        ),
        false,
        "no request means no observed continuation",
      );
      const settled = boundaries.find(
        (entry: any) => entry.data?.phase === "settled",
      ) as any;
      assert.equal(settled.data.nextRequest, "proposed-not-observed");
      assert.equal(settled.data.settlement, "open-work");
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

function sdkLengthMessage(responseId: string) {
  return {
    ...fauxAssistantMessage("x".repeat(256), {
      stopReason: "length",
      responseId,
    }),
    rawStopReason: "length",
  };
}

async function bootSdkLengthFixture(responses: any[], withWrite = false) {
  const { cwd, agentDir, root } = tmpProject();
  const sessionDir = path.join(root, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const planPath = path.join(cwd, ".pi", "plans", "length-fixture.md");
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.writeFileSync(planPath, "# Plan: synthetic length fixture\n\n## Steps\n\n1. recover\n");
  const target = path.join(cwd, "value.txt");
  fs.writeFileSync(target, "before\n");
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousSessions = process.env.PI_CODING_AGENT_SESSION_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionDir;
  const workflowExtension = (await import("./index.ts")).default;
  const faux = fauxProvider({
    models: [{ id: "length-fixture", contextWindow: 524_288, maxTokens: 64 }],
  });
  const modelRuntime = await ModelRuntime.create();
  modelRuntime.registerNativeProvider(faux.provider);
  faux.setResponses(responses);
  const sessionManager = SessionManager.inMemory(cwd);
  sessionManager.appendCustomEntry("workflow", {
    mode: "build",
    enabled: false,
    executing: true,
    todos: [{
      step: 1,
      text: "recover row",
      completed: false,
      status: "pending",
      ref: "1",
      label: "1",
      source: "agent",
    }],
    todoRevision: 1,
    planFile: planPath,
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    extensionFactories: [(pi) => workflowExtension(pi as never, { isTerminalHost: () => false })],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader,
    sessionManager,
    settingsManager: SettingsManager.inMemory(
      { compaction: { enabled: false }, retry: { enabled: false } },
      { projectTrusted: true },
    ),
    tools: withWrite ? ["write"] : ["read"],
  });
  return {
    session,
    faux,
    target,
    cleanup() {
      session.dispose();
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousSessions === undefined)
        delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessions;
    },
  };
}

test(
  "real SDK: one cap-hit recovery executes one fresh complete edit",
  { timeout: 90_000 },
  async () => {
    let recoveryContext: any[] = [];
    const fixture = await bootSdkLengthFixture([
      sdkLengthMessage("synthetic-sdk-length-1"),
      (context: any) => {
        recoveryContext = context.messages;
        return fauxAssistantMessage([
          fauxToolCall("write", { path: "value.txt", content: "recovered\n" } as any),
        ]);
      },
      fauxAssistantMessage("Row one done. [DONE:1]"),
      fauxAssistantMessage("must not be requested"),
    ], true);
    try {
      await fixture.session.bindExtensions({ mode: "print" });
      const before = fixture.faux.state.callCount;
      await fixture.session.prompt("continue the current TODO list");
      assert.equal(fixture.faux.state.callCount - before, 3);
      assert.equal(fs.readFileSync(fixture.target, "utf8"), "recovered\n");
      const serialized = JSON.stringify(recoveryContext);
      assert.equal(
        serialized.match(/\[DIRECT BUILD CONTINUATION — SAME RUN\]/g)?.length ?? 0,
        1,
        "the recovery directive appears exactly once in the next model context",
      );
      assert.match(serialized, /previous response reached its output limit/);
      const branch = fixture.session.sessionManager.getBranch() as any[];
      assert.equal(
        branch.filter((entry) => entry.customType === "workflow-length-recovery").length,
        1,
      );
      const boundaries = branch.filter((entry) => entry.customType === "workflow-build-boundary");
      assert.ok(boundaries.some((entry) =>
        entry.data?.reason === "length-recovery" &&
        entry.data?.terminal?.outputTokens === 64 &&
        entry.data?.terminal?.configuredMaxTokens === 64 &&
        entry.data?.terminal?.toolCallCount === 0
      ));
    } finally {
      fixture.cleanup();
    }
  },
);

test(
  "real SDK: truncated calls get only the host failure follow-up, never a duplicate recovery",
  { timeout: 90_000 },
  async () => {
    // Use unique sentinels: random session IDs can contain short strings such
    // as "bad", which must not cause a false positive in this assertion.
    const sensitivePath = "sensitive-value.txt";
    const sensitiveContent = "SENSITIVE_TOOL_ARGUMENT_9f27";
    const sensitiveProse = "SENSITIVE_RESPONSE_PROSE_9f27";
    const call = fauxToolCall("write", {
      path: sensitivePath,
      content: sensitiveContent,
    } as any);
    const toolText = `write:${JSON.stringify(call.arguments)}`;
    const message = {
      ...fauxAssistantMessage(
        [
          { type: "text", text: "x".repeat(256 - toolText.length - 1) },
          call,
        ] as any,
        { stopReason: "length", responseId: "synthetic-sdk-truncated" },
      ),
      rawStopReason: "length",
    };
    const fixture = await bootSdkLengthFixture([
      message,
      fauxAssistantMessage("Row one done. [DONE:1]"),
      fauxAssistantMessage(sensitiveProse),
    ], true);
    try {
      await fixture.session.bindExtensions({ mode: "print" });
      const before = fixture.faux.state.callCount;
      await fixture.session.prompt("continue the current TODO list");
      assert.equal(
        fixture.faux.state.callCount - before,
        2,
        "one host follow-up is allowed; Workflow adds no duplicate",
      );
      assert.equal(fs.readFileSync(fixture.target, "utf8"), "before\n");
      const branch = fixture.session.sessionManager.getBranch() as any[];
      assert.equal(
        branch.filter((entry) => entry.customType === "workflow-length-recovery").length,
        0,
      );
      assert.equal(
        branch.filter((entry) => entry.customType === BUILD_CONTINUE_CUSTOM_TYPE).length,
        0,
      );
      const diagnostics = branch.filter((entry) =>
        entry.customType === "workflow-build-boundary" ||
        entry.customType === "workflow-length-recovery"
      );
      const serializedDiagnostics = JSON.stringify(diagnostics);
      for (const sensitive of [sensitivePath, sensitiveContent, sensitiveProse]) {
        assert.equal(
          serializedDiagnostics.includes(sensitive),
          false,
          `diagnostics must not persist ${sensitive}`,
        );
      }
    } finally {
      fixture.cleanup();
    }
  },
);

test(
  "real SDK: a second cutoff pauses without a request storm or duplicate draft",
  { timeout: 90_000 },
  async () => {
    const fixture = await bootSdkLengthFixture([
      sdkLengthMessage("synthetic-sdk-length-1"),
      sdkLengthMessage("synthetic-sdk-length-2"),
      fauxAssistantMessage("must not be requested"),
    ]);
    try {
      await fixture.session.bindExtensions({ mode: "print" });
      const before = fixture.faux.state.callCount;
      await fixture.session.prompt("continue the current TODO list");
      assert.equal(fixture.faux.state.callCount - before, 2);
      const branch = fixture.session.sessionManager.getBranch() as any[];
      assert.equal(
        branch.filter((entry) => entry.customType === "workflow-length-recovery").length,
        1,
      );
      assert.equal(
        branch.filter((entry) => entry.customType === BUILD_CONTINUE_CUSTOM_TYPE).length,
        1,
      );
      assert.ok(branch.some((entry) =>
        entry.customType === "workflow-build-boundary" &&
        entry.data?.reason === "length" &&
        entry.data?.lengthRecovery?.recoveryExhausted === true
      ));
    } finally {
      fixture.cleanup();
    }
  },
);