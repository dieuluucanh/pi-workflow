import test from "node:test";
import assert from "node:assert/strict";

import { classifyOrchestratorUserRequest } from "./orchestrator-request.ts";

test("request classifier recognizes clear continuations but never auto-authorizes questions, negation or quoted commands", () => {
  for (const text of [
    "pls continue",
    "continue where you left off",
    "please continue where you left off",
    "go on",
    "keep going",
    "resume",
  ]) {
    const c = classifyOrchestratorUserRequest(text);
    assert.equal(c.authorizesRecovery, true, text);
  }
  for (const text of [
    "What is paused?",
    "What is paused? Do not resume.",
    "do not resume",
    "don't continue yet",
    "stop",
    "`pls continue`",
    '"continue where you left off"',
    "is it done?",
  ]) {
    const c = classifyOrchestratorUserRequest(text);
    assert.equal(c.authorizesRecovery, false, text);
  }
  assert.equal(classifyOrchestratorUserRequest("What is paused? Do not resume.").kind, "negation");
  assert.equal(classifyOrchestratorUserRequest('"continue"').kind, "quoted_command");
  assert.equal(classifyOrchestratorUserRequest("please read the prior session first, then continue").requiresPrerequisiteCheck, true);
  assert.equal(classifyOrchestratorUserRequest("pls continue").requiresPrerequisiteCheck, false);
});
