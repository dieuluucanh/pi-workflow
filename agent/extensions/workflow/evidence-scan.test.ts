/** Evidence scan optimization: explicit coverage, no false pass, parity. */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  createEvidenceScanCache,
  scanEvidenceReference,
  scanWorkspaceEvidence,
  scanWorkspaceEvidenceAsync,
} from "./evidence-scan.ts";

function tree(count: number, extra: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-scan-test-"));
  for (let i = 0; i < count; i += 1) {
    const dir = path.join(root, "src");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `f${i}.txt`), `content-${i}`);
  }
  for (const [rel, content] of Object.entries(extra)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

const readRoot = (root: string) => (rel: string) => {
  try {
    const abs = path.join(root, rel);
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 1_000_000) return null;
    return { rel, bytes: fs.readFileSync(abs) };
  } catch {
    return null;
  }
};

test("evidence scan: optimized matches reference on complete workspaces and detects untracked/deletion", () => {
  const root = tree(3, { "untracked.txt": "new" });
  try {
    const ref = scanEvidenceReference({ root, read: readRoot(root) });
    const opt = scanWorkspaceEvidence({ root, read: readRoot(root), policyKey: "p1" });
    assert.equal(opt.fingerprint, ref.fingerprint);
    assert.equal(opt.coverage.complete, true);
    assert.equal(opt.coverage.files, 4);
    assert.equal(opt.coverage.bytes, ref.bytes);
    const deleted = scanWorkspaceEvidence({
      root,
      read: readRoot(root),
      policyKey: "p1",
      previousPaths: ["src/f0.txt", "src/removed.txt"],
    });
    assert.deepEqual(deleted.deletedPaths, ["src/removed.txt"]);
    assert.equal(deleted.fingerprint, null, "deletion invalidates the snapshot");
    assert.equal(deleted.coverage.complete, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evidence scan: hidden roots ignored and policy changes do not reuse stale metadata", () => {
  const root = tree(2, { ".git/HEAD": "ref", "node_modules/x.js": "x" });
  try {
    const opt = scanWorkspaceEvidence({ root, read: readRoot(root), policyKey: "p1" });
    assert.equal(opt.coverage.files, 2);
    const cache = createEvidenceScanCache();
    const first = scanWorkspaceEvidence({ root, read: readRoot(root), policyKey: "p1" }, cache);
    fs.writeFileSync(path.join(root, "src/new.txt"), "added");
    const second = scanWorkspaceEvidence(
      { root, read: readRoot(root), policyKey: "p2", ignored: ["src"] },
      cache,
    );
    assert.equal(first.coverage.complete, true);
    assert.equal(second.coverage.files, 0, "policy/ignore change uses a new scoped listing");
    assert.equal(second.coverage.policyKey, "p2");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evidence scan: unreadable and unstable snapshots are unknown, never a false pass", () => {
  const root = tree(2);
  try {
    const partial = scanWorkspaceEvidence({
      root,
      read: (rel) => (rel.endsWith("f0.txt") ? null : readRoot(root)(rel)),
      policyKey: "p1",
    });
    assert.equal(partial.fingerprint, null);
    assert.equal(partial.coverage.complete, false);
    assert.ok(partial.coverage.unknownFiles >= 1);
    assert.ok(partial.unknownPaths.includes("src/f0.txt"));

    let reads = 0;
    const unstable = scanWorkspaceEvidence({
      root,
      read: (rel) => {
        reads += 1;
        const result = readRoot(root)(rel);
        if (rel.endsWith("f1.txt")) {
          fs.writeFileSync(path.join(root, rel), "changed-during-scan");
        }
        return result;
      },
      policyKey: "p1",
    });
    assert.equal(unstable.fingerprint, null);
    assert.equal(unstable.coverage.unstable, true);
    assert.ok(reads > 0);

    const overCap = scanWorkspaceEvidence({
      root,
      read: readRoot(root),
      maxFiles: 1,
      policyKey: "p1",
    });
    assert.equal(overCap.fingerprint, null);
    assert.equal(overCap.coverage.truncated, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("evidence scan: async cancellation is bounded and leaves no fingerprint", async () => {
  const root = tree(10);
  try {
    const controller = new AbortController();
    controller.abort();
    const cancelled = await scanWorkspaceEvidenceAsync({
      root,
      read: readRoot(root),
      signal: controller.signal,
      policyKey: "p1",
    });
    assert.equal(cancelled.fingerprint, null);
    assert.equal(cancelled.coverage.reason, "cancelled");
    const complete = await scanWorkspaceEvidenceAsync({
      root,
      read: readRoot(root),
      policyKey: "p1",
      yieldEvery: 2,
    });
    const ref = scanEvidenceReference({ root, read: readRoot(root) });
    assert.equal(complete.fingerprint, ref.fingerprint);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
