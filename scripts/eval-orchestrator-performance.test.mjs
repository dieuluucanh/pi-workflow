/**
 * eval-orchestrator-performance.mjs — CLI contract.
 *
 * Read-only, deterministic, documented exit codes, and a baseline assertion
 * that names the diverging field. No SDK, provider or session is launched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const SCRIPT = join(ROOT, "scripts", "eval-orchestrator-performance.mjs");
const FIXTURE = join(
  ROOT,
  "agent",
  "extensions",
  "workflow",
  "fixtures",
  "orchestrator-perf.fake.json",
);

function run(args) {
  try {
    const stdout = execFileSync(
      process.execPath,
      ["--experimental-transform-types", SCRIPT, ...args],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: typeof error.status === "number" ? error.status : -1,
      stdout: String(error.stdout ?? ""),
      stderr: String(error.stderr ?? ""),
    };
  }
}

function tmp() {
  return mkdtempSync(join(tmpdir(), "orchestrator-perf-eval-"));
}

test("fixture: exit 0, writes both outputs, and is byte-stable", () => {
  const dir = tmp();
  const first = join(dir, "first.json");
  const firstMd = join(dir, "first.md");
  const second = join(dir, "second.json");
  const secondMd = join(dir, "second.md");
  const one = run([
    FIXTURE,
    "--json",
    first,
    "--markdown",
    firstMd,
  ]);
  assert.equal(one.status, 0, one.stderr);
  const two = run([
    FIXTURE,
    "--json",
    second,
    "--markdown",
    secondMd,
  ]);
  assert.equal(two.status, 0, two.stderr);
  assert.equal(readFileSync(first, "utf8"), readFileSync(second, "utf8"));
  assert.equal(readFileSync(firstMd, "utf8"), readFileSync(secondMd, "utf8"));
  const evaluation = JSON.parse(readFileSync(first, "utf8"));
  assert.equal(evaluation.clockKind, "fake");
  assert.equal(evaluation.totals.events, 9);
  assert.ok(
    evaluation.dataQuality.some((note) => /fake clock/.test(note)),
    "the report states the fake clock",
  );
  const markdown = readFileSync(firstMd, "utf8");
  assert.match(markdown, /## NOT RUN/);
  assert.match(markdown, /never launches a session/);
});

test("baseline: the same export matches and exits 0", () => {
  const result = run([FIXTURE, "--baseline", FIXTURE]);
  assert.equal(result.status, 0, result.stderr);
});

test("baseline: a changed export exits 1 and names the diverging field", () => {
  const dir = tmp();
  const mutated = join(dir, "mutated.json");
  const raw = JSON.parse(readFileSync(FIXTURE, "utf8"));
  const snapshot = raw.events.find(
    (event) => event.phase === "snapshot.append",
  );
  snapshot.ms = 999;
  snapshot.exclusiveMs = 999;
  writeFileSync(mutated, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
  const result = run([mutated, "--baseline", FIXTURE]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /baseline mismatch/);
  assert.match(result.stderr, /snapshot\.append/);
  assert.match(result.stderr, /totalMs/);
});

test("--print emits the same deterministic evaluation on stdout", () => {
  const result = run([FIXTURE, "--print"]);
  assert.equal(result.status, 0, result.stderr);
  const evaluation = JSON.parse(result.stdout);
  assert.equal(evaluation.version, 1);
  assert.ok(Array.isArray(evaluation.stages));
});

test("exit codes: 2 for an unknown flag, 3 for an unreadable input", () => {
  const unknown = run([FIXTURE, "--not-a-flag"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown argument/);
  const missing = run([join(tmp(), "does-not-exist.json")]);
  assert.equal(missing.status, 3);
  assert.match(missing.stderr, /cannot read/);
  const usage = run([]);
  assert.equal(usage.status, 2);
});
