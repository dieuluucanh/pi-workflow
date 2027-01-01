#!/usr/bin/env node
/**
 * Offline matched-workload qualification with the real clock.
 *
 * Every measurement uses disposable temp directories and deterministic doubles.
 * Live-provider planning/review/operator-wait/token spans are reported as NOT
 * RUN, never as zeroes or estimates. No user profile, credentials or network
 * are touched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const load = (name) => import(pathToFileURL(path.resolve(root, name)).href);
const {
  scanEvidenceReference,
  scanWorkspaceEvidence,
  scanWorkspaceEvidenceAsync,
} = await load("evidence-scan.ts");
const workflow = (await load("index.ts")).default;
const {
  fakeSdk,
  makeFakeCtx,
  makeFakeOrchestratorChildFactory,
  makeFakePi,
  submitThenFinish,
  supportedParentToolSurface,
  tmpProject,
} = await load("test-support.ts");

function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(fraction * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

function summarize(samples) {
  return {
    samples: samples.length,
    failures: samples.filter((sample) => !sample.ok).length,
    p50Ms: percentile(samples.filter((s) => s.ok).map((s) => s.ms).filter(Number.isFinite), 0.5),
    p90Ms: percentile(samples.filter((s) => s.ok).map((s) => s.ms).filter(Number.isFinite), 0.9),
    minMs: Math.min(...samples.filter((s) => s.ok).map((s) => s.ms)),
    maxMs: Math.max(...samples.filter((s) => s.ok).map((s) => s.ms)),
  };
}

function makeTree(count) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-qual-match-"));
  for (let i = 0; i < count; i += 1) {
    const sub = path.join(dir, "d" + String(i % 10));
    if (!fs.existsSync(sub)) fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, `f${i}.txt`), `content-${i}`);
  }
  return dir;
}

function readFile(rootDir) {
  return (rel) => {
    try {
      const abs = path.join(rootDir, rel);
      const st = fs.lstatSync(abs);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 1_000_000) return null;
      return { rel, bytes: fs.readFileSync(abs) };
    } catch {
      return null;
    }
  };
}

async function measureEvidence() {
  const sizes = [400, 401];
  const out = [];
  for (const size of sizes) {
    const dir = makeTree(size);
    try {
      const samples = [];
      let unknown = 0;
      let complete = 0;
      let bytes = 0;
      for (let i = 0; i < 10; i += 1) {
        const t0 = performance.now();
        try {
          const result = scanWorkspaceEvidence({
            root: dir,
            read: readFile(dir),
            policyKey: "offline-qualification",
          });
          const ms = performance.now() - t0;
          samples.push({ ok: true, ms });
          if (result.coverage.complete) complete += 1;
          unknown += result.coverage.unknownFiles;
          bytes = result.coverage.bytes;
        } catch (error) {
          samples.push({ ok: false, ms: performance.now() - t0 });
          throw error;
        }
      }
      const refT0 = performance.now();
      const ref = scanEvidenceReference({ root: dir, read: readFile(dir) });
      const referenceMs = performance.now() - refT0;
      let cancelled = null;
      if (size === 401) {
        const t0 = performance.now();
        const controller = new AbortController();
        controller.abort();
        const result = await scanWorkspaceEvidenceAsync({
          root: dir,
          read: readFile(dir),
          signal: controller.signal,
          policyKey: "offline-qualification",
        });
        cancelled = {
          ms: performance.now() - t0,
          reason: result.coverage.reason,
          fingerprint: result.fingerprint,
        };
      }
      out.push({
        files: size,
        ...summarize(samples),
        completeSamples: complete,
        unknownFilesTotal: unknown,
        bytes,
        referenceMs,
        referenceFingerprint: ref.fingerprint,
        cancelled,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const controlDir = makeTree(400);
  try {
    let concurrentDetected = false;
    const result = scanWorkspaceEvidence({
      root: controlDir,
      read: (rel) => {
        const result = readFile(controlDir)(rel);
        if (rel.endsWith("f1.txt")) {
          fs.writeFileSync(path.join(controlDir, rel), "changed-during-read-longer");
        }
        return result;
      },
      policyKey: "offline-qualification",
    });
    concurrentDetected = result.coverage.unstable === true && result.fingerprint === null;
    const first = scanWorkspaceEvidence({ root: controlDir, read: readFile(controlDir), policyKey: "p" });
    fs.writeFileSync(path.join(controlDir, "d1", "f1.txt"), "second-content");
    const second = scanWorkspaceEvidence({ root: controlDir, read: readFile(controlDir), policyKey: "p" });
    const staleFingerprintRejected = first.fingerprint !== null && second.fingerprint !== null && first.fingerprint !== second.fingerprint;
    return {
      evidence: out,
      controls: {
        concurrentEditDetected: concurrentDetected,
        staleFingerprintRejected,
      },
    };
  } finally {
    fs.rmSync(controlDir, { recursive: true, force: true });
  }
}

async function measureExtensionSample(nested) {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const { root: dir, cwd, agentDir } = tmpProject();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const t0 = performance.now();
  try {
    const pi = makeFakePi({ activeTools: ["read", "write", "edit", "bash"] });
    const fake = makeFakeOrchestratorChildFactory({
      settleOnPrompt: true,
      todos: [{ text: "row one", status: "completed" }],
      summary: "row one complete",
    });
    const { sdk } = fakeSdk({ pass1: submitThenFinish("# Plan: perf") });
    await workflow(pi, {
      parentToolSurface: supportedParentToolSurface(),
      loadSdk: async () => sdk,
      createOrchestratorChild: fake.factory,
      plannotatorRequestTimeoutMs: 20,
      plannotatorRecoveryTimeoutMs: 20,
      isTerminalHost: () => true,
    });
    const made = makeFakeCtx({ cwd, hasUI: false, branch: [] });
    await pi.emit("session_start", { reason: "startup" }, made.ctx);
    await pi.commands.orchestrator.handler("", made.ctx);
    const start = pi.tools.orchestrator_start;
    if (!start) throw new Error("orchestrator_start missing");
    const started = await start.execute(
      "qual-start",
      { title: "qualification", steps: ["row one"] },
      undefined,
      undefined,
      made.ctx,
    );
    const startText = (started?.content ?? []).map((b) => b.text ?? "").join("\n");
    if (!/created with 1 row/.test(startText)) throw new Error(`start failed: ${startText}`);
    if (nested) {
      const dispatch = pi.tools.orchestrator_dispatch;
      if (!dispatch) throw new Error("orchestrator_dispatch missing");
      const dispatched = await dispatch.execute(
        "qual-dispatch",
        { rowRef: "1", instructions: "Do row one." },
        undefined,
        undefined,
        made.ctx,
      );
      const dispatchText = (dispatched?.content ?? []).map((b) => b.text ?? "").join("\n");
      if (/could not start|was not dispatched|refus/i.test(dispatchText)) {
        throw new Error(`dispatch failed: ${dispatchText}`);
      }
    }
    const ms = performance.now() - t0;
    try {
      await pi.emit("session_shutdown", { reason: "quit" }, made.ctx);
    } catch {
      /* cleanup */
    }
    return { ok: true, ms };
  } catch (error) {
    return { ok: false, ms: performance.now() - t0, error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

async function measureWorkloads() {
  const ordinary = [];
  const nested = [];
  for (let i = 0; i < 8; i += 1) {
    ordinary.push(await measureExtensionSample(false));
    nested.push(await measureExtensionSample(true));
  }
  return {
    cells: [
      {
        path: "ordinary-orchestrator-setup",
        startupTemperature: "cold",
        description: "factory boot + session_start + /orchestrator + orchestrator_start (deterministic host, no provider)",
        ...summarize(ordinary),
      },
      {
        path: "nested-child-dispatch",
        startupTemperature: "cold",
        description: "same setup + orchestrator_dispatch creating one deterministic in-process Build child",
        ...summarize(nested),
      },
    ],
    errors: [...ordinary, ...nested].filter((s) => !s.ok).map((s) => s.error),
  };
}

const evidence = await measureEvidence();
const workloads = await measureWorkloads();
const output = {
  version: 1,
  generatedAt: new Date().toISOString(),
  clockKind: "real",
  candidate: {
    cwd: root,
    package: JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version,
    node: process.version,
    platform: process.platform,
  },
  workloadDefinitions: {
    ordinary: "boot + session_start + /orchestrator + orchestrator_start",
    nested: "ordinary + orchestrator_dispatch into one deterministic in-process Build child",
    matched: true,
    sampleSizePerCell: 8,
  },
  workloads,
  evidence,
  humanInterruptions: 0,
  tokenAvailability: "unavailable-offline",
  unknownOrNotMeasured: [
    "live provider planning",
    "live model review",
    "live operator wait",
    "live wake latency",
    "provider token availability",
  ],
  limitations: [
    "Real-clock offline measurements use deterministic SDK/child doubles; they are not live-provider timing.",
    "Planning, review, operator wait, wake and token measurements remain NOT RUN and are listed separately, never as zeroes.",
    "Worktree 400/401 evidence scans cover bounded coverage, concurrent edits, stale fingerprints and cancellation; they do not measure live network retrieval.",
    "Baseline comparison at old HEAD is unavailable in this uncommitted worktree; no sibling checkout or installed profile was touched.",
  ],
};
const jsonIndex = process.argv.indexOf("--json");
if (jsonIndex >= 0 && process.argv[jsonIndex + 1]) {
  fs.mkdirSync(path.dirname(path.resolve(process.argv[jsonIndex + 1])), { recursive: true });
  fs.writeFileSync(process.argv[jsonIndex + 1], `${JSON.stringify(output, null, 2)}\n`);
}
console.log(JSON.stringify(output, null, 2));
process.exit(
  workloads.errors.length === 0 &&
    evidence.controls.concurrentEditDetected &&
    evidence.controls.staleFingerprintRejected
    ? 0
    : 1,
);
