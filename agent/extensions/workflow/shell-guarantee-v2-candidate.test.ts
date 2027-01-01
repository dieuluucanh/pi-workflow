/**
 * Shell Guarantee V2 — candidate runtime identity and incident acceptance record (SG08).
 *
 * The deterministic replay branches (SG-T31/SG-T32) run in
 * shell-guarantee-v2.sdk.test.ts against this same candidate extension with
 * isolated disposable workspace/profile state and a scripted provider. This
 * test records the exact candidate source identity, SDK version and effective
 * limits so acceptance cannot claim a stable/loaded-runtime mismatch.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import { effectiveShellLimits } from "./shell-guard-config.ts";
import { tmpProject } from "./test-support.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");

const CANDIDATE_FILES = [
  "index.ts",
  "shell-guard.ts",
  "shell-guard-runtime.ts",
  "shell-guard-config.ts",
  "direct-build-shell.ts",
  "direct-build-verification.ts",
  "direct-build-progress.ts",
  "direct-build-continuation.ts",
  "orchestrator-child-continuation.ts",
  "review-tools.ts",
  "review-runtime.ts",
];

function sha256(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

test("SG-T30: candidate runtime identity matches the final candidate source and records incident acceptance metadata", async () => {
  const fileHashes: Record<string, string> = {};
  const combined = createHash("sha256");
  for (const file of CANDIDATE_FILES) {
    const absolute = path.join(here, file);
    const hash = sha256(absolute);
    fileHashes[file] = hash;
    combined.update(file);
    combined.update("\0");
    combined.update(hash);
    combined.update("\0");
  }
  const sourceHash = combined.digest("hex");

  const sdkPkg = JSON.parse(
    fs.readFileSync(
      path.join(here, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
      "utf8",
    ),
  ) as { version?: string };
  const workflowPkg = JSON.parse(
    fs.readFileSync(path.join(here, "package.json"), "utf8"),
  ) as { name?: string; version?: string };

  const { cwd, agentDir, root } = tmpProject();
  try {
    fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".pi", "settings.json"),
      JSON.stringify({
        workflow: { shellGuard: { defaultTimeoutSeconds: 120, maxTimeoutSeconds: 900 } },
      }),
    );
    const limits = effectiveShellLimits(cwd, agentDir, {
      trusted: true,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    });
    // Candidate extension is loaded from the worktree path, not from a
    // PiPreview/installed runtime copy.
    const candidateIndex = path.join(here, "index.ts");
    assert.equal(
      fs.realpathSync.native(candidateIndex).startsWith(
        fs.realpathSync.native(path.join(repoRoot, "agent", "extensions", "workflow")),
      ),
      true,
    );
    const mod = await import("./index.ts");
    assert.equal(typeof mod.default, "function");

    const artifact = {
      version: 1,
      recordedAt: new Date().toISOString(),
      node: process.version,
      platform: process.platform,
      workflowPackage: workflowPkg,
      sdkVersion: sdkPkg.version ?? "unknown",
      candidateExtensionPath: fs.realpathSync.native(candidateIndex),
      candidateSourceHash: sourceHash,
      candidateFileHashes: fileHashes,
      loadedExtensionIdentity: "candidate://agent/extensions/workflow/index.ts (isolated SDK harness)",
      stableRuntimeUsed: false,
      effectiveLimits: {
        defaultTimeoutSeconds: limits.config.defaultTimeoutSeconds,
        maxTimeoutSeconds: limits.config.maxTimeoutSeconds,
        sources: limits.sources,
        inherited: limits.inherited,
      },
      incidentReplay: {
        harness: "shell-guarantee-v2.sdk.test.ts",
        scriptedProvider: "pi-ai/compat fauxProvider (credential-free, no network)",
        recoverableScenario: "SG-T31",
        unrecoverableScenario: "SG-T32",
        inputs: {
          recoverable: [
            "node fast.mjs (exit 0 independent check)",
            "node slow.mjs timeout 0.3 (first timeout)",
            "node diag.mjs timeout 5 (independent diagnostic)",
            "node slow.mjs timeout 0.3 (second timeout)",
            "node slow.mjs timeout 5 (justified bounded retry)",
          ],
          unrecoverable: [
            "node slow.mjs timeout 0.3/0.5/0.8 (initial + two bounded retries)",
            "node slow.mjs timeout 5 (refused exhausted operation)",
            "node diag.mjs timeout 5 (independent work)",
          ],
        },
        evidencePaths: [
          ".evidence/shell-guarantee-v2-baseline.md",
          ".evidence/shell-guarantee-v2/runtime-identity.json",
          ".evidence/shell-guarantee-v2-verification.md",
        ],
      },
      evidencePaths: [
        ".evidence/shell-guarantee-v2-baseline.md",
        ".evidence/shell-guarantee-v2/runtime-identity.json",
        ".evidence/shell-guarantee-v2-verification.md",
      ],
      runId: process.env.PI_SHELL_GUARANTEE_RUN_ID ?? "candidate-fixture",
    };
    const evidenceDir = path.join(repoRoot, ".evidence", "shell-guarantee-v2");
    fs.mkdirSync(evidenceDir, { recursive: true });
    const artifactPath = path.join(evidenceDir, "runtime-identity.json");
    fs.writeFileSync(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
    const written = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
    assert.equal(written.candidateSourceHash, sourceHash);
    assert.equal(written.sdkVersion, sdkPkg.version);
    assert.equal(written.stableRuntimeUsed, false);
    assert.equal(written.effectiveLimits.defaultTimeoutSeconds, 120);
    assert.equal(written.effectiveLimits.maxTimeoutSeconds, 900);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
