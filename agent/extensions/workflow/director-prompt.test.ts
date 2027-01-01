/**
 * Workflow Extension — Director roadmap authoring prompt tests.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { DIRECTOR_ROADMAP_NOTE } from "./session-lineage.ts";

test("the Director roadmap note names the structure and handoff", () => {
  assert.match(DIRECTOR_ROADMAP_NOTE, /independently plannable/);
  assert.match(DIRECTOR_ROADMAP_NOTE, /non-goals/);
  assert.match(DIRECTOR_ROADMAP_NOTE, /-director-/);
  assert.match(DIRECTOR_ROADMAP_NOTE, /Planner/);
  assert.match(DIRECTOR_ROADMAP_NOTE, /Orchestrator/);
  assert.match(DIRECTOR_ROADMAP_NOTE, /review/);
});
