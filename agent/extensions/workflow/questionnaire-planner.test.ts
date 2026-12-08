/**
 * Workflow Extension — Planner questionnaire routing tests.
 *
 * The Planner child records its questions on its own session; the Director
 * reads them later. These tests cover the record/find helpers the index branch
 * uses, without creating a live child.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  WORKFLOW_QUESTION_ENTRY,
  buildWorkflowQuestion,
  findOpenQuestion,
} from "./director-protocol.ts";

const item = {
  question: "Which database?",
  options: [{ label: "SQLite" }, { label: "Postgres" }],
};

function record(id: string, status: "open" | "answered" = "open") {
  const base = buildWorkflowQuestion({
    id,
    rootSessionId: "root-1",
    childKey: "planner-abc123",
    milestoneRef: "2",
    questions: [item],
    createdAt: 1,
  });
  return status === "open" ? base : { ...base, status };
}

test("a planner question is recorded as a workflow-child-question", () => {
  const entries = [
    { type: "custom", customType: WORKFLOW_QUESTION_ENTRY, data: record("q-1") },
  ];
  assert.equal(findOpenQuestion(entries, "planner-abc123")?.id, "q-1");
  assert.equal(findOpenQuestion(entries, "planner-other"), undefined);
  assert.equal(WORKFLOW_QUESTION_ENTRY, "workflow-child-question");
});

test("an answered question is ignored; an older open one still resolves", () => {
  const entries = [
    { type: "custom", customType: WORKFLOW_QUESTION_ENTRY, data: record("q-1") },
    {
      type: "custom",
      customType: WORKFLOW_QUESTION_ENTRY,
      data: record("q-2", "answered"),
    },
  ];
  assert.equal(findOpenQuestion(entries, "planner-abc123")?.id, "q-1");
});

test("an invalid question is refused before it can be recorded", () => {
  assert.throws(
    () =>
      buildWorkflowQuestion({
        id: "q-1",
        rootSessionId: "root-1",
        childKey: "planner-abc123",
        questions: [{ question: "Q?", options: [{ label: "only" }] }],
        createdAt: 1,
      }),
    /invalid question item/,
  );
});
