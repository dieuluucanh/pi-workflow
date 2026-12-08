/**
 * Workflow Extension — shared accepted-row commit helper tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { applyRowCommit } from "./row-commit.ts";

const input = {
  repoRoot: "/repo",
  paths: ["src/a.ts"],
  message: "step 1: storage",
  baselineHead: "h1",
  head: "h1",
  baselineDirty: [],
};

function fakeGit(
  options: {
    head?: string;
    newHead?: string;
    failAdd?: boolean;
    failCommit?: boolean;
    unreadable?: boolean;
  } = {},
) {
  const calls: string[][] = [];
  let revs = 0;
  const exec = (args: string[]) => {
    calls.push(args);
    if (args[0] === "rev-parse") {
      if (options.unreadable) {
        return { exitCode: 1, stdout: "", stderr: "bad revision" };
      }
      revs += 1;
      return {
        exitCode: 0,
        stdout: `${revs === 1 ? (options.head ?? "h1") : (options.newHead ?? "h2")}\n`,
        stderr: "",
      };
    }
    if (args[0] === "add") {
      return {
        exitCode: options.failAdd ? 1 : 0,
        stdout: "",
        stderr: options.failAdd ? "add failed" : "",
      };
    }
    if (args[0] === "commit") {
      return {
        exitCode: options.failCommit ? 1 : 0,
        stdout: "",
        stderr: options.failCommit ? "commit failed" : "",
      };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { exec, calls };
}

test("applyRowCommit commits a bounded path set", async () => {
  const git = fakeGit();
  const outcome = await applyRowCommit(input, git.exec, () => 5);
  assert.equal(outcome.state, "committed");
  assert.equal(outcome.head, "h2");
  assert.deepEqual(outcome.paths, ["src/a.ts"]);
  assert.deepEqual(
    git.calls.map((args) => args[0]),
    ["rev-parse", "add", "commit", "rev-parse"],
  );
});

test("a moved or unreadable HEAD is never committed", async () => {
  const moved = fakeGit();
  const a = await applyRowCommit({ ...input, head: "h2" }, moved.exec);
  assert.equal(a.state, "uncommitted");
  assert.equal(a.reason, "head_moved");
  assert.equal(moved.calls.length, 0);

  const unreadable = fakeGit({ unreadable: true });
  const b = await applyRowCommit(input, unreadable.exec);
  assert.equal(b.state, "uncommitted");
  assert.equal(b.reason, "head_unreadable");
});

test("baseline-dirty paths are excluded; no paths is a skip", async () => {
  const git = fakeGit();
  const outcome = await applyRowCommit(
    { ...input, baselineDirty: ["src/a.ts"] },
    git.exec,
  );
  assert.equal(outcome.state, "skipped");
  assert.equal(outcome.reason, "no_paths");
  assert.equal(git.calls.length, 0);
});

test("a failed add or commit leaves the row uncommitted", async () => {
  const add = await applyRowCommit(input, fakeGit({ failAdd: true }).exec);
  assert.equal(add.state, "uncommitted");
  assert.equal(add.reason, "git_add_failed");

  const commit = await applyRowCommit(input, fakeGit({ failCommit: true }).exec);
  assert.equal(commit.state, "uncommitted");
  assert.equal(commit.reason, "git_commit_failed");
});
