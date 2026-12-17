#!/usr/bin/env node
/**
 * Offline evidence-path profiler (disposable temp directories only).
 * Measures reference and optimized scans at 50, 399, 400, 401 and virtual
 * 5,000-file sizes, records p50, p90, bytes, unknown evidence and cancellation
 * latency. Never calls a provider or reads the user profile.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const moduleUrl = pathToFileURL(path.resolve(process.cwd(), "evidence-scan.ts")).href;
const { scanEvidenceReference, scanWorkspaceEvidence, scanWorkspaceEvidenceAsync } = await import(moduleUrl);

function pct(values, f) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(f * s.length) - 1))];
}

function makeTree(count) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-profile-"));
  for (let i = 0; i < count; i += 1) {
    const dir = path.join(root, "d" + String(i % 10));
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `f${i}.txt`), `content-${i}`);
  }
  return root;
}

function readFile(root) {
  return (rel) => {
    const abs = path.join(root, rel);
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 1_000_000) return null;
    return { rel, bytes: fs.readFileSync(abs) };
  };
}

function measure(root, iterations = 3) {
  const samples = { reference: [], optimized: [], async: [], bytes: [], unknown: [], cancellationMs: [] };
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    const ref = scanEvidenceReference({ root, read: readFile(root) });
    samples.reference.push(performance.now() - t0);
    const t1 = performance.now();
    const opt = scanWorkspaceEvidence({ root, read: readFile(root), policyKey: "profile-v1" });
    samples.optimized.push(performance.now() - t1);
    samples.bytes.push(opt.coverage.bytes);
    samples.unknown.push(opt.coverage.unknownFiles);
    assertSameReference(ref, opt);
  }
  return samples;
}

function assertSameReference(ref, opt) {
  if (ref.fingerprint !== opt.fingerprint) {
    throw new Error(`optimized scan diverged: ref=${ref.fingerprint} opt=${opt.fingerprint}`);
  }
}

async function measureAsync(root, iterations = 2) {
  const out = [];
  for (let i = 0; i < iterations; i += 1) {
    const t = performance.now();
    const result = await scanWorkspaceEvidenceAsync({ root, read: readFile(root), policyKey: "profile-v1", yieldEvery: 5 });
    out.push({ ms: performance.now() - t, coverage: result.coverage });
  }
  return out;
}

const sizes = [50, 399, 400, 401];
const results = [];
for (const size of sizes) {
  const root = makeTree(size);
  try {
    const m = measure(root);
    const asyncM = await measureAsync(root);
    results.push({
      files: size,
      p50OptimizedMs: pct(m.optimized, 0.5),
      p90OptimizedMs: pct(m.optimized, 0.9),
      p50ReferenceMs: pct(m.reference, 0.5),
      p90ReferenceMs: pct(m.reference, 0.9),
      p90AsyncMs: pct(asyncM.map((x) => x.ms), 0.9),
      bytes: m.bytes[0],
      unknown: m.unknown[0],
      pendingCancelMs: null,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Virtual 5,000-file reference/optimized comparison using a shared fixture
// directory of 5,000 empty files created in a disposable tree (bounded by
// scan maxFiles so both return null without inventing a pass).
{
  const root = makeTree(5000);
  try {
    const read = readFile(root);
    const t0 = performance.now();
    const ref = scanEvidenceReference({ root, read });
    const t1 = performance.now();
    const opt = scanWorkspaceEvidence({ root, read, policyKey: "profile-v1" });
    const t2 = performance.now();
    results.push({
      files: 5000,
      p50OptimizedMs: t2 - t1,
      p90OptimizedMs: t2 - t1,
      p50ReferenceMs: t1 - t0,
      p90ReferenceMs: t1 - t0,
      bytes: opt.coverage.bytes,
      unknown: opt.coverage.unknownFiles,
      optimizedFingerprint: opt.fingerprint,
      referenceFingerprint: ref.fingerprint,
      completeCoverage: opt.coverage.complete,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Cancellation latency on a bounded async scan.
{
  const root = makeTree(401);
  try {
    const controller = new AbortController();
    controller.abort();
    const t0 = performance.now();
    const result = await scanWorkspaceEvidenceAsync({ root, read: readFile(root), signal: controller.signal });
    results.push({
      files: 401,
      cancellationMs: performance.now() - t0,
      cancelledFingerprint: result.fingerprint,
      cancelledReason: result.coverage.reason,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const output = {
  version: 1,
  clockKind: "real",
  generatedAt: new Date().toISOString(),
  note: "Disposable temp directories; offline only; p50/p90 over small iteration counts.",
  results,
};
const jsonIndex = process.argv.indexOf("--json");
if (jsonIndex >= 0 && process.argv[jsonIndex + 1]) {
  fs.mkdirSync(path.dirname(path.resolve(process.argv[jsonIndex + 1])), { recursive: true });
  fs.writeFileSync(process.argv[jsonIndex + 1], `${JSON.stringify(output, null, 2)}\n`);
}
console.log(JSON.stringify(output, null, 2));
