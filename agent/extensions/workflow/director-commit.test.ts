/**
 * Workflow Extension — Director commit bridge tests.
 *
 * The bridge validates the nested orchestrator's request and applies it with
 * the shared row-commit helper. Git is injected: no repository is touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { applyDirectorCommit, unsafeCommitRequest } from "./director-commit.ts";

function request(over: Record<string, unknown> = {}) {
  return {
    version: 1,
    rowRef: "1",
    attemptId: "attempt-1",
    message: "step 1: storage",
    repoRoot: "/repo",
    paths: ["src/a.ts"],
    baselineHead: "h1",
    head: "h1",
    baselineDirty: [],
    acceptedAt: 1,
    ...over,
  };
}

function fakeGit(
  options: {
    head?: string;
    newHead?: string;
    failAdd?: boolean;
    failCommit?: boolean;
  } = {},
) {
  const head = options.head ?? "h1";
  const newHead = options.newHead ?? "h2";
  const calls: string[][] = [];
  let revs = 0;
  const exec = (args: string[]) => {
    calls.push(args);
    if (args[0] === "rev-parse") {
      revs += 1;
      return {
        exitCode: 0,
        stdout: `${revs === 1 ? head : newHead}\n`,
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

test("a bounded request is committed through the shared helper", async () => {
  const git = fakeGit();
  const outcome = await applyDirectorCommit(request(), git.exec, () => 10);
  assert.equal(outcome.state, "committed");
  assert.equal(outcome.head, "h2");
  assert.deepEqual(outcome.paths, ["src/a.ts"]);
  assert.deepEqual(
    git.calls.map((args) => args[0]),
    ["rev-parse", "add", "commit", "rev-parse"],
  );
});

test("a moved HEAD is never committed", async () => {
  const git = fakeGit();
  const outcome = await applyDirectorCommit(
    request({ head: "h2" }),
    git.exec,
  );
  assert.equal(outcome.state, "uncommitted");
  assert.equal(outcome.reason, "head_moved");
  assert.equal(git.calls.length, 0);
});

test("an invalid or unsafe request is skipped before Git runs", async () => {
  const git = fakeGit();
  const invalid = await applyDirectorCommit(
    request({ version: 99 }),
    git.exec,
  );
  assert.equal(invalid.state, "skipped");
  assert.equal(invalid.reason, "invalid_request");

  const unsafe = await applyDirectorCommit(
    request({ paths: ["../outside.ts"] }),
    git.exec,
  );
  assert.equal(unsafe.state, "skipped");
  assert.equal(unsafe.reason, "unsafe_request");

  const absolute = await applyDirectorCommit(
    request({ paths: ["C:/outside.ts"] }),
    git.exec,
  );
  assert.equal(absolute.state, "skipped");
  assert.equal(git.calls.length, 0);
});

test("baseline-dirty paths are excluded; all-dirty is a no_paths skip", async () => {
  const git = fakeGit();
  const outcome = await applyDirectorCommit(
    request({ baselineDirty: ["src/a.ts"] }),
    git.exec,
  );
  assert.equal(outcome.state, "skipped");
  assert.equal(outcome.reason, "no_paths");
  assert.equal(unsafeCommitRequest({
    version: 1,
    rowRef: "1",
    attemptId: "a",
    message: "m",
    repoRoot: "/repo",
    paths: [],
    baselineHead: "h",
    head: "h",
    baselineDirty: [],
    acceptedAt: 1,
  }), "no paths");
});

test("a failed git add/commit leaves the request uncommitted", async () => {
  const add = await applyDirectorCommit(request(), fakeGit({ failAdd: true }).exec);
  assert.equal(add.state, "uncommitted");
  assert.equal(add.reason, "git_add_failed");

  const commit = await applyDirectorCommit(
    request(),
    fakeGit({ failCommit: true }).exec,
  );
  assert.equal(commit.state, "uncommitted");
  assert.equal(commit.reason, "git_commit_failed");
});
