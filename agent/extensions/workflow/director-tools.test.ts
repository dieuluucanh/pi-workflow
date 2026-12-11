/**
 * Workflow Extension — Director tool schema tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { DIRECTOR_TOOLS, DIRECTOR_TOOL_NAMES } from "./director-tools.ts";

test("Director exposes all thirteen uniquely named tools", () => {
  assert.equal(DIRECTOR_TOOL_NAMES.length, 13);
  assert.equal(new Set(DIRECTOR_TOOL_NAMES).size, 13);
  assert.equal(DIRECTOR_TOOLS.length, 13);
  for (const tool of DIRECTOR_TOOLS) {
    assert.equal(tool.parameters.type, "object");
    assert.equal(tool.parameters.additionalProperties, false);
    assert.equal(typeof tool.description, "string");
  }
});

test("the required fields are the destructive/structural ones", () => {
  const byName = new Map(DIRECTOR_TOOLS.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.get("director_start")?.parameters.required, [
    "milestones",
  ]);
  assert.deepEqual(byName.get("director_answer")?.parameters.required, [
    "answers",
  ]);
  assert.deepEqual(byName.get("director_feedback")?.parameters.required, [
    "notes",
  ]);
  assert.deepEqual(byName.get("director_skip")?.parameters.required, [
    "reason",
  ]);
  assert.deepEqual(byName.get("director_abort")?.parameters.required, [
    "reason",
  ]);
  assert.equal(byName.get("director_approve")?.parameters.required, undefined);
  assert.equal(byName.get("director_status")?.parameters.required, undefined);
  assert.equal(byName.get("director_review")?.parameters.required, undefined);
  assert.deepEqual(byName.get("director_delegate_review")?.parameters.required, [
    "ref",
  ]);
});
