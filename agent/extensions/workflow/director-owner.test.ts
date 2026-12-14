import assert from "node:assert/strict";
import test from "node:test";

import {
  captureDirectorOwner,
  directorOwnerKey,
  directorOwnerMatches,
} from "./director-owner.ts";

test("an exact owner matches its own observation", () => {
  const owner = captureDirectorOwner({
    runId: "run-1",
    ref: "1",
    attemptId: "1-planner-1",
    turnToken: "1-planner-1.1",
    childKey: "child-a",
  });
  assert.equal(
    directorOwnerMatches(owner, {
      runId: "run-1",
      ref: "1",
      attemptId: "1-planner-1",
      turnToken: "1-planner-1.1",
      childKey: "child-a",
    }),
    true,
  );
});

test("a successor attempt, turn, run, ref or child never inherits the owner", () => {
  const owner = captureDirectorOwner({
    runId: "run-1",
    ref: "1",
    attemptId: "1-planner-1",
    turnToken: "1-planner-1.1",
    childKey: "child-a",
  });
  const base = {
    runId: "run-1",
    ref: "1",
    attemptId: "1-planner-1",
    turnToken: "1-planner-1.1",
    childKey: "child-a",
  };
  for (const change of [
    { runId: "run-2" },
    { ref: "2" },
    { attemptId: "1-planner-2" },
    { turnToken: "1-planner-1.2" },
    { childKey: "child-b" },
  ]) {
    assert.equal(
      directorOwnerMatches(owner, { ...base, ...change }),
      false,
      `mismatch must be detected for ${JSON.stringify(change)}`,
    );
  }
});

test("a missing observation field is a mismatch, not a wildcard", () => {
  const owner = captureDirectorOwner({
    runId: "run-1",
    ref: "1",
    attemptId: "1-planner-1",
    turnToken: "1-planner-1.1",
  });
  assert.equal(directorOwnerMatches(owner, { ref: "1" }), false);
  assert.equal(
    directorOwnerMatches(owner, {
      runId: "run-1",
      ref: "1",
      attemptId: "1-planner-1",
    }),
    false,
  );
});

test("undefined identities match only undefined", () => {
  const owner = captureDirectorOwner({ ref: "1" });
  assert.equal(directorOwnerMatches(owner, { ref: "1" }), true);
  assert.equal(
    directorOwnerMatches(owner, { ref: "1", attemptId: "late" }),
    false,
  );
});

test("the owner key names the exact run/ref/attempt/turn", () => {
  assert.equal(
    directorOwnerKey({
      runId: "run-1",
      ref: "1",
      attemptId: "a",
      turnToken: "a.1",
    }),
    "run-1/1/a/a.1",
  );
  assert.equal(directorOwnerKey({ ref: "1" }), "-/1/-/-");
});
