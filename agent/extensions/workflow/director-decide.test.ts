/**
 * Director semantic decision surface: ONE table for stages, actors, legal
 * responses and the tools that carry them.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  directorDecisionAllows,
  directorDecisionResponses,
  directorDecisionSurface,
} from "./director-decide.ts";
import { DIRECTOR_TOOLS } from "./director-tools.ts";

const KINDS = [
  "question",
  "plan_assessment",
  "result_assessment",
  "review_failure",
  "ambiguous_failure",
  "human_gate",
] as const;

test("every decision kind has one complete surface", () => {
  for (const kind of KINDS) {
    const surface = directorDecisionSurface(kind);
    assert.equal(surface.kind, kind);
    assert.ok(surface.actions.length > 0, `${kind} advertises actions`);
    assert.ok(surface.tools.length > 0, `${kind} has a tool surface`);
    assert.ok(surface.actors.length > 0, `${kind} has an actor`);
    assert.equal(
      new Set(surface.actions).size,
      surface.actions.length,
      `${kind} has distinct actions`,
    );
  }
});

test("a human gate is answered by the operator only", () => {
  assert.equal(directorDecisionAllows("human_gate", "operator", "approve"), true);
  assert.equal(directorDecisionAllows("human_gate", "model", "approve"), false);
  assert.equal(directorDecisionAllows("human_gate", "operator", "accept"), false);
});

test("an action must be advertised for that kind and actor", () => {
  assert.deepEqual(
    [...directorDecisionResponses("result_assessment")],
    ["accept", "retry", "skip"],
  );
  assert.equal(
    directorDecisionAllows("result_assessment", "model", "accept"),
    true,
  );
  assert.equal(
    directorDecisionAllows("result_assessment", "model", "approve"),
    false,
  );
  assert.deepEqual(
    [...directorDecisionResponses("question")],
    ["answer"],
  );
});

test("every advertised decision tool is a real registered Director tool", () => {
  const registered = new Set<string>(DIRECTOR_TOOLS.map((tool) => tool.name));
  for (const kind of KINDS) {
    for (const tool of directorDecisionSurface(kind).tools) {
      assert.ok(
        registered.has(tool),
        `${kind} advertises ${tool}, which the extension registers`,
      );
    }
  }
});
