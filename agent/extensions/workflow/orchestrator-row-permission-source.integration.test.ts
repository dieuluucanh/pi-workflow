/**
 * Incident regression: row tool permissions come ONLY from the declared row
 * contract, never from dispatch prose.
 *
 * The 2026-12-02 Orchestrator run (row 6) dispatched an instruction that said
 * "no shell search writes or sed/cat" and also required shell verification.
 * Dispatch mapped that scoped clause to `shellQuarantine`, persisted it with
 * `setRowContract`, and a corrected fresh retry inherited the ban. The row then
 * had no way to run its checks and the parent stopped for the user.
 *
 * This suite loads the REAL extension factory and the fake in-process child, so
 * the assertions run through the production dispatch/retry path:
 *
 *   - a scoped clause never mutates the persisted row contract or the child's
 *     toolset (no `shellQuarantine`, no forbidden tools);
 *   - a clean fresh retry does not inherit a prose-derived ban;
 *   - an exact standalone `No shell.` line with no structured declaration is
 *     refused at preflight without a child, attempt or revision change;
 *   - quoted/fenced/log/scoped variants are ordinary prose;
 *   - a declared `shellQuarantine` still removes shell and refuses it at the
 *     execution gate (the intentional restriction is preserved).
 *
 * NOT RUN without the local `@earendil-works/*` packages: importing `index.ts`
 * fails at module resolution there. Hermetic host coverage, not live-provider
 * acceptance.
 */

import assert from "node:assert/strict";
import test from "node:test";

import workflowExtension from "./index.ts";
import { orchestratorChildToolRefusal } from "./orchestrator-child-contract.ts";
import { resolveOrchestratorChildToolPolicy } from "./orchestrator-child-session.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakeOrchestratorChildFactory,
  makeFakePi,
  submitThenFinish,
  tmpProject,
  type FakeOrchestratorChildOptions,
  supportedBuildCompositionPort,
} from "./test-support.ts";

interface Boot {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  fake: ReturnType<typeof makeFakeOrchestratorChildFactory>;
  prompts: string[];
  cwd: string;
  cleanup(): Promise<void>;
}

async function boot(options: FakeOrchestratorChildOptions = {}): Promise<Boot> {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const prompts: string[] = [];
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory({
    ...options,
    onPrompt: (text, session) => {
      prompts.push(text);
      return options.onPrompt?.(text, session);
    },
  });
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: permission source") });
  await workflowExtension(pi as never, {
    buildComposition: supportedBuildCompositionPort(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: fake.factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
  });
  const made = makeFakeCtx({ cwd, hasUI: false, branch: [] });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  return {
    pi,
    ctx: made.ctx,
    fake,
    prompts,
    cwd,
    async cleanup() {
      try {
        await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
      } catch {
        /* shutdown is best-effort in the fake host */
      }
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    },
  };
}

interface ToolResult {
  text: string;
  details: Record<string, unknown> & { code?: string };
}

async function callTool(
  b: Boot,
  name: string,
  params: Record<string, unknown>,
): Promise<ToolResult> {
  const tool = b.pi.tools[name];
  assert.ok(tool, `${name} must be registered`);
  const result = (await tool.execute(
    `call-${name}`,
    params,
    undefined,
    undefined,
    b.ctx,
  )) as {
    content: Array<{ type: string; text?: string }>;
    details?: Record<string, unknown>;
  };
  return {
    text: result.content.map((block) => block.text ?? "").join("\n"),
    details: (result.details ?? {}) as ToolResult["details"],
  };
}

interface RowContract {
  hardConstraints: string[];
  forbiddenTools: string[];
  shellQuarantine: boolean;
}

interface PersistedRow {
  ref: string;
  revision: number;
  contract: RowContract;
  attempts: Array<{ attemptId: string; kind: string; outcome?: string }>;
  lastReport?: string;
}

interface PersistedRun {
  runId: string;
  phase: string;
  rows: PersistedRow[];
}

function lastRun(b: Boot): PersistedRun {
  const entry = [...b.pi.entries]
    .reverse()
    .find((item) => item.type === "workflow");
  const run = (entry?.data as { orchestratorRun?: unknown } | undefined)
    ?.orchestratorRun;
  assert.ok(run, "a workflow entry must carry the run record");
  return run as PersistedRun;
}

async function settleTicks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 25));
}

async function startOneRow(b: Boot, step: unknown = "Implement row one"): Promise<void> {
  const started = await callTool(b, "orchestrator_start", {
    title: "Permission source",
    steps: [step],
  });
  assert.match(started.text, /created with 1 row/);
}

async function settleCurrent(b: Boot, summary: string): Promise<void> {
  const child = b.fake.created[b.fake.created.length - 1];
  assert.ok(child, "a fake child exists");
  child.settle(summary);
  await settleTicks();
}

const SCOPED_INSTRUCTION =
  "Use read/edit/write or grep tools for source (no shell search writes or sed/cat). " +
  "Then run the unpiped Node test batch, typecheck, package closure and git diff --check.";

function assertUnrestricted(row: PersistedRow, label: string): void {
  assert.equal(
    row.contract.shellQuarantine,
    false,
    `${label}: prose must never set shellQuarantine`,
  );
  assert.deepEqual(
    row.contract.forbiddenTools,
    [],
    `${label}: prose must never add forbidden tools`,
  );
}

test("scoped no-shell prose never narrows the declared row contract", async () => {
  const b = await boot({ holdPrompt: true });
  try {
    await startOneRow(b);
    const revisionBefore = lastRun(b).rows[0]!.revision;

    const dispatched = await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: SCOPED_INSTRUCTION,
    });
    assert.match(dispatched.text, /Dispatched row 1\/1/);

    const row = lastRun(b).rows[0]!;
    assertUnrestricted(row, "first dispatch");
    assert.equal(
      row.revision,
      revisionBefore + 1,
      "only the attempt start may bump the revision; no contract amendment",
    );
    assert.doesNotMatch(
      b.prompts[0] ?? "",
      /shell-quarantined/i,
      "the child must keep shell when the row never declared a restriction",
    );
  } finally {
    await b.cleanup();
  }
});

test("a clean fresh retry does not inherit a prose-derived ban", async () => {
  const b = await boot({ holdPrompt: true });
  try {
    await startOneRow(b);
    await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: SCOPED_INSTRUCTION,
    });
    await settleCurrent(b, "first report");

    const retried = await callTool(b, "orchestrator_retry", {
      rowRef: "1",
      instructions: "Run the focused tests and report their native exit status.",
    });
    assert.match(retried.text, /Dispatched row 1\/1/);

    const row = lastRun(b).rows[0]!;
    assertUnrestricted(row, "fresh retry");
    assert.equal(row.attempts.length, 2, "the retry is a new work round");
    assert.equal(b.prompts.length, 2, "a fresh child was prompted once");
    assert.doesNotMatch(
      b.prompts[1] ?? "",
      /shell-quarantined/i,
      "a clean retry must restore shell on the same row",
    );
  } finally {
    await b.cleanup();
  }
});

test("an exact standalone prose-only ban is refused without any side effect", async () => {
  const b = await boot({ holdPrompt: true });
  try {
    await startOneRow(b);
    const before = lastRun(b);
    const revisionBefore = before.rows[0]!.revision;
    const attemptsBefore = before.rows[0]!.attempts.length;

    const dispatched = await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "No shell.\nImplement the row and report what you changed.",
    });
    assert.equal(
      dispatched.details.code,
      "unstructured_no_shell",
      "a bare prose ban is a typed preflight refusal, not a silent permission change",
    );
    assert.match(dispatched.text, /shellQuarantine/);
    assert.match(dispatched.text, /forbiddenTools/);

    const after = lastRun(b);
    assert.equal(b.fake.startCount, 0, "no Build child was created");
    assert.equal(after.rows[0]!.attempts.length, attemptsBefore);
    assert.equal(after.rows[0]!.revision, revisionBefore);
    assertUnrestricted(after.rows[0]!, "refused preflight");
  } finally {
    await b.cleanup();
  }
});

test("quoted, fenced, log-marked and scoped variants are ordinary prose", async () => {
  const variants = [
    "The report said \"No shell.\" Quote it, then run the checks yourself.",
    "```text\nNo shell.\n```\nRun the checks yourself.",
    "> No shell.\nRun the checks yourself.",
    "log: No shell.\nRun the checks yourself.",
    "Do not use a shell for source search writes; run the tests afterwards.",
  ];
  for (const [index, instruction] of variants.entries()) {
    const b = await boot({ settleOnPrompt: true });
    try {
      await startOneRow(b);
      const dispatched = await callTool(b, "orchestrator_dispatch", {
        rowRef: "1",
        instructions: `${instruction} (variant ${index})`,
      });
      assert.match(
        dispatched.text,
        /Dispatched row 1\/1/,
        `variant ${index} must not be refused: ${dispatched.text}`,
      );
      assertUnrestricted(lastRun(b).rows[0]!, `variant ${index}`);
      assert.doesNotMatch(b.prompts[0] ?? "", /shell-quarantined/i);
    } finally {
      await b.cleanup();
    }
  }
});

test("a declared shellQuarantine row still loses and refuses shell", async () => {
  const b = await boot({ holdPrompt: true });
  try {
    await startOneRow(b, {
      text: "Source-only row",
      shellQuarantine: true,
      hardConstraints: ["No shell."],
    });
    const dispatched = await callTool(b, "orchestrator_dispatch", {
      rowRef: "1",
      instructions: "Review the source and report findings.",
    });
    assert.match(dispatched.text, /Dispatched row 1\/1/);

    const row = lastRun(b).rows[0]!;
    assert.equal(row.contract.shellQuarantine, true);
    assert.match(b.prompts[0] ?? "", /shell-quarantined/i);

    const policy = resolveOrchestratorChildToolPolicy({ contract: row.contract });
    assert.ok(policy.ok);
    assert.equal((policy.selection.tools ?? []).includes("bash"), false);
    assert.equal(policy.selection.requiredTools.includes("bash"), false);
    assert.equal((policy.selection.tools ?? []).includes("explore"), false);

    const refusal = orchestratorChildToolRefusal(
      {
        version: 3,
        runId: lastRun(b).runId,
        taskId: "row-1",
        attemptId: row.attempts[0]!.attemptId,
        ref: "1",
        total: 1,
        parentSessionRef: "parent",
        mode: "build",
        mayOrchestrate: false,
        ...row.contract,
        createdAt: 0,
      },
      "bash",
    );
    assert.match(refusal ?? "", /forbidden by this row's contract/);
  } finally {
    await b.cleanup();
  }
});
