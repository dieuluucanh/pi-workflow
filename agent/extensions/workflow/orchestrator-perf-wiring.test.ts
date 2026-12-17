/**
 * Recorder wiring: the gate is default-off and the factory seams emit spans.
 *
 * Deterministic doubles only. No provider, no credentials, no live session.
 * The full dispatch/accept trace lives in the factory integration test; this
 * file proves the switch and a real seam (the durable snapshot append) without
 * a model.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import workflowExtension from "./index.ts";
import {
  createPerfRecorder,
  createPerfRecorderFromEnv,
  exportPerfDocument,
  PERF_RECORDER_ENV,
} from "./orchestrator-perf.ts";
import {
  fakeSdk,
  makeFakeCtx,
  makeFakeOrchestratorChildFactory,
  makeFakePi,
  submitThenFinish,
  tmpProject,
  supportedParentToolSurface,
} from "./test-support.ts";

test("gate: absent or non-1 is off, exactly 1 is on", () => {
  for (const env of [
    {},
    { [PERF_RECORDER_ENV]: "0" },
    { [PERF_RECORDER_ENV]: "" },
    { [PERF_RECORDER_ENV]: "true" },
  ]) {
    const recorder = createPerfRecorderFromEnv(env);
    assert.equal(recorder.enabled, false);
    assert.deepEqual(recorder.snapshot().events, []);
    assert.equal(exportPerfDocument(recorder.snapshot()).includes('"events":[]'), true);
  }
  const on = createPerfRecorderFromEnv({ [PERF_RECORDER_ENV]: "1" });
  assert.equal(on.enabled, true);
});

interface Seam {
  pi: ReturnType<typeof makeFakePi>;
  ctx: ReturnType<typeof makeFakeCtx>["ctx"];
  cwd: string;
}

async function withSeam<T>(
  deps: Parameters<typeof workflowExtension>[1],
  fn: (seam: Seam) => Promise<T>,
): Promise<T> {
  const { cwd, agentDir } = tmpProject();
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
  const fake = makeFakeOrchestratorChildFactory();
  const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: seam") });
  await workflowExtension(pi as never, {
    parentToolSurface: supportedParentToolSurface(),
    loadSdk: async () => sdk as never,
    createOrchestratorChild: fake.factory as never,
    plannotatorRequestTimeoutMs: 20,
    plannotatorRecoveryTimeoutMs: 20,
    isTerminalHost: () => true,
    ...deps,
  });
  const made = makeFakeCtx({ cwd, hasUI: false, branch: [] });
  await pi.emit("session_start", { reason: "startup" }, made.ctx);
  await (pi.commands.orchestrator.handler("", made.ctx) as Promise<void>);
  try {
    return await fn({ pi, ctx: made.ctx, cwd });
  } finally {
    try {
      await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
    } catch {
      /* shutdown is best-effort in the fake host */
    }
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
}

async function startRun(seam: Seam): Promise<void> {
  const tool = seam.pi.tools.orchestrator_start;
  assert.ok(tool, "orchestrator_start must be registered");
  const result = (await tool.execute(
    "call-start",
    { steps: ["First", "Second", "Third"] },
    undefined,
    undefined,
    seam.ctx,
  )) as { content: Array<{ type: string; text?: string }> };
  const text = result.content.map((block) => block.text ?? "").join("\n");
  assert.match(text, /created with 3 row/);
}

test("default off: the wired factory records nothing and writes no file", async () => {
  const previousGate = process.env[PERF_RECORDER_ENV];
  const previousCwd = process.cwd();
  const { cwd } = tmpProject();
  delete process.env[PERF_RECORDER_ENV];
  process.chdir(cwd);
  try {
    await withSeam({}, async (seam) => {
      await startRun(seam);
      assert.equal(
        fs.existsSync(path.join(cwd, ".pi", "tmp-orchestrator-perf")),
        false,
        "a disabled recorder writes no export",
      );
    });
  } finally {
    process.chdir(previousCwd);
    if (previousGate === undefined) delete process.env[PERF_RECORDER_ENV];
    else process.env[PERF_RECORDER_ENV] = previousGate;
  }
});

test("gate on: the durable snapshot seam records a bounded, text-free event", async () => {
  let clock = 1_000;
  const recorder = createPerfRecorder({
    enabled: true,
    clock: { kind: "fake", now: () => (clock += 5) },
  });
  await withSeam({ perfRecorder: recorder }, async (seam) => {
    await startRun(seam);
    const dispatch = seam.pi.tools.orchestrator_dispatch;
    assert.ok(dispatch, "orchestrator_dispatch must be registered");
    const dispatched = (await dispatch.execute(
      "call-dispatch",
      { rowRef: "1", instructions: "Do row one." },
      undefined,
      undefined,
      seam.ctx,
    )) as { content?: Array<{ text?: string }> };
    const dispatchText = (dispatched.content ?? [])
      .map((block) => block.text ?? "")
      .join("\n");
    assert.doesNotMatch(
      dispatchText,
      /could not start|was not dispatched|refus/i,
      dispatchText,
    );
    const document = recorder.snapshot();
    const appended = document.events.filter(
      (event) => event.phase === "snapshot.append",
    );
    assert.ok(appended.length >= 1, "the snapshot append seam emitted a span");
    assert.equal(appended[0].count, 1);
    assert.ok(
      appended.some((event) => event.refs?.runId),
      "a snapshot append names the run",
    );
    const bootstrap = document.events.filter(
      (event) => event.phase === "child.bootstrap",
    );
    assert.ok(
      bootstrap.length >= 1,
      `the dispatch seam emitted a bootstrap span (dispatch: ${dispatchText})`,
    );
    assert.notEqual(bootstrap[0].ms, null, "the real clock measured the span");
    assert.ok(bootstrap[0].refs?.rowRef, "the bootstrap span names the row");
    assert.equal(document.clockKind, "fake");
    const serialized = exportPerfDocument(document);
    assert.equal(serialized.includes("First"), false, "no row text is recorded");
    assert.equal(serialized.includes("steps"), false, "no tool input is recorded");
  });
});
