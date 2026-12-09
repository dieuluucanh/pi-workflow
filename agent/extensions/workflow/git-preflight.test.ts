/**
 * Git readiness + candidate-path policy.
 *
 * Pure: every probe is injected. No repository is created or touched, and the
 * synthetic paths are obviously fake (no real credential file names).
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  evaluateGitPreflight,
  isAbsolutePath,
  validateCandidatePaths,
} from "./git-preflight.ts";

const HEAD = "777133ba35ef91708479ba59db9634ff53d73ae4";

test("preflight: an unborn repository is a typed blocker, not a commit", () => {
  const result = evaluateGitPreflight({ repoRoot: "/repo", head: undefined });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "unborn");
  assert.match(result.reason, /reviewed, human-owned baseline/);
});

test("preflight: a readable HEAD with a clean index passes", () => {
  const result = evaluateGitPreflight({
    repoRoot: "/repo",
    head: HEAD,
    stagedPaths: ["src/a.ts"],
    unmergedPaths: [],
  });
  assert.equal(result.ok, true);
});

test("preflight: an unreadable HEAD is distinct from unborn", () => {
  const result = evaluateGitPreflight({
    repoRoot: "/repo",
    head: undefined,
    headError: "fatal: not a git repository",
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "head_unreadable");
  assert.match(result.reason, /not a git repository/);
});

test("preflight: an unmerged index blocks before staging", () => {
  const result = evaluateGitPreflight({
    repoRoot: "/repo",
    head: HEAD,
    unmergedPaths: ["src/a.ts"],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "unmerged_index");
  assert.equal(result.path, "src/a.ts");
});

test("preflight: a protected staged path is reported by policy, not by name", () => {
  const protectedReason = (entry: string) =>
    entry.startsWith("vault/")
      ? "sensitive pattern **/vault/**"
      : undefined;
  const result = evaluateGitPreflight({
    repoRoot: "/repo",
    head: HEAD,
    stagedPaths: ["src/a.ts", "vault/store.json"],
    protectedReason,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "protected_path");
  assert.equal(result.path, "vault/store.json");
  assert.match(result.reason, /\*\*\/vault\/\*\*/);
});

test("preflight: a relocated harness path is caught by the same policy", () => {
  const excludedReason = (entry: string) =>
    entry.startsWith("runtime/") ? "harness root" : undefined;
  const result = evaluateGitPreflight({
    repoRoot: "/repo",
    head: HEAD,
    stagedPaths: ["runtime/harness.json"],
    excludedReason,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "excluded_path");
});

test("candidate paths: absolute and escaping paths are refused", () => {
  assert.equal(isAbsolutePath("C:/outside.ts"), true);
  assert.equal(isAbsolutePath("/outside.ts"), true);
  assert.equal(isAbsolutePath("src/a.ts"), false);
  const absolute = validateCandidatePaths({ paths: ["C:/outside.ts"] });
  assert.equal(absolute.ok, false);
  if (absolute.ok) return;
  assert.equal(absolute.code, "absolute_path");
  const escape = validateCandidatePaths({ paths: ["../outside.ts"] });
  assert.equal(escape.ok, false);
  if (escape.ok) return;
  assert.equal(escape.code, "path_escape");
});

test("candidate paths: the same policy rejects protected targets", () => {
  const result = validateCandidatePaths({
    paths: ["src/a.ts", "vault/store.json"],
    protectedReason: (entry) =>
      entry.startsWith("vault/") ? "sensitive pattern **/vault/**" : undefined,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "protected_path");
  assert.equal(result.path, "vault/store.json");
});

test("candidate paths: a valid exact list is deduplicated", () => {
  const result = validateCandidatePaths({
    paths: ["src/a.ts", "src/a.ts", "src/b.ts"],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.paths, ["src/a.ts", "src/b.ts"]);
});
