/**
 * Parent tool descriptor tests.
 *
 * The model sees seven tools: start, dispatch, continue, status, retry, abort
 * and accept. `orchestrator_accept` is the only row-closing path for a bound
 * run row; the generic `workflow_todo` surface cannot complete or replace one.
 * `orchestrator_continue` is a bounded same-session repair round, never
 * acceptance and never a fresh child. The removed frozen-row/expected-files
 * DSL stays prohibited.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_STEPS,
  ORCHESTRATOR_TOOL_NAMES,
  ORCHESTRATOR_TOOLS,
  TOOLS_SCHEMA_VERSION,
  type OrchestratorToolName,
} from "./orchestrator-tools.ts";
import { normalizeToolSteps } from "./orchestrator-tool-runtime.ts";

test("the parent tool surface is exactly the fourteen model tools", () => {
  assert.deepEqual([...ORCHESTRATOR_TOOL_NAMES], [
    "orchestrator_start",
    "orchestrator_dispatch",
    "orchestrator_continue",
    "orchestrator_status",
    "orchestrator_resume",
    "orchestrator_steer",
    "orchestrator_retry",
    "orchestrator_abort",
    "orchestrator_accept",
    "orchestrator_release",
    "orchestrator_skip",
    "orchestrator_hold",
    "orchestrator_resume_row",
    "orchestrator_recover",
  ]);
  assert.deepEqual(
    ORCHESTRATOR_TOOLS.map((tool) => tool.name),
    [...ORCHESTRATOR_TOOL_NAMES],
  );
  assert.equal(TOOLS_SCHEMA_VERSION, 11);
});

test("every descriptor is bounded, closed and has a description", () => {
  for (const tool of ORCHESTRATOR_TOOLS) {
    assert.equal(tool.bounded, true, tool.name);
    assert.ok(tool.description.trim().length > 0, tool.name);
    assert.equal(tool.parameters.type, "object", tool.name);
    assert.equal(tool.parameters.additionalProperties, false, tool.name);
  }
});

/**
 * The old guard was one blanket regex over every description; it is replaced by
 * this deliberate pair so the contract can move without weakening it:
 *
 *   - the removed frozen-row/expected-files DSL stays prohibited, and
 *   - revision/evidence-bound acceptance vocabulary is allowed — but only where
 *     it is the real contract (`orchestrator_accept`, and the `acceptance` row
 *     field of `orchestrator_start`), never as a generic "the child said done".
 */
test("the removed frozen-row/expected-files DSL stays prohibited per descriptor", () => {
  const removedDsl = /frozen row|expected files/i;
  for (const tool of ORCHESTRATOR_TOOLS) {
    assert.doesNotMatch(tool.description, removedDsl, tool.name);
  }
  // Acceptance wording is permitted on the acceptance gate, in its bound form.
  const accept = ORCHESTRATOR_TOOLS.find(
    (tool) => tool.name === "orchestrator_accept",
  );
  assert.ok(accept);
  assert.match(accept.description, /row revision/i);
  assert.match(accept.description, /evidence/i);
  assert.doesNotMatch(accept.description, removedDsl);
  // Every other descriptor keeps its own bound wording, not acceptance prose.
  for (const tool of ORCHESTRATOR_TOOLS) {
    if (tool.name === "orchestrator_accept") continue;
    assert.doesNotMatch(
      tool.description,
      /the report is accepted|accepts the row|marks the row done without/i,
      tool.name,
    );
  }
});

test("accept advertises the identity/revision/evidence contract and no bypass", () => {
  const accept = ORCHESTRATOR_TOOLS.find(
    (tool) => tool.name === "orchestrator_accept",
  );
  assert.ok(accept);
  assert.deepEqual(accept.parameters.required, [
    "rowRef",
    "expectedRunId",
    "expectedAttemptId",
    "expectedRevision",
    "evidenceSummary",
  ]);
  const revision = accept.parameters.properties.expectedRevision as {
    type: string;
    description: string;
  };
  assert.equal(revision.type, "integer");
  assert.match(revision.description, /row revision/i);
  assert.match(revision.description, /NOT the workflow_todo list revision/i);
  const attempt = accept.parameters.properties.expectedAttemptId as {
    type: string[];
    description: string;
  };
  assert.deepEqual(attempt.type, ["string", "null"]);
  assert.match(attempt.description, /identity-less migrated legacy row/i);
  const override = accept.parameters.properties.overrideReason as {
    description: string;
  };
  assert.match(override.description, /host-recorded user decision/i);
  assert.match(accept.description, /never authorization/i);
  assert.doesNotMatch(accept.description, /frozen row|expected files/i);
});

test("descriptors state their real guarantee, not a blanket acceptance claim", () => {
  const byName = new Map(ORCHESTRATOR_TOOLS.map((tool) => [tool.name, tool]));
  const guarantees: Array<[OrchestratorToolName, RegExp]> = [
    ["orchestrator_start", /REVIEW-ONLY/i],
    ["orchestrator_dispatch", /decision maker/i],
    ["orchestrator_continue", /never accepts a row/i],
    ["orchestrator_status", /Read-only/i],
    ["orchestrator_resume", /shared decision table|never clear an unrelated row hold/i],
    ["orchestrator_steer", /raw user prompt is never copied automatically/i],
    ["orchestrator_retry", /recovery, not acceptance/i],
    ["orchestrator_abort", /never marks the row done/i],
    ["orchestrator_accept", /row revision/i],
    ["orchestrator_release", /report-ready|custody|never spends a work round/i],
    ["orchestrator_hold", /nonterminal hold|never marks the row done/i],
    ["orchestrator_resume_row", /starts no child|spends no round/i],
    ["orchestrator_recover", /linked recovery|launches nothing/i],
    ["orchestrator_skip", /never marked completed|never marks it done|UNDONE/i],
  ];
  // Exactly one guarantee entry per registered descriptor: a new tool cannot
  // slip through without its own deliberate wording assertion.
  assert.deepEqual(
    guarantees.map(([name]) => name).sort(),
    [...ORCHESTRATOR_TOOL_NAMES].sort(),
  );
  for (const [name, pattern] of guarantees) {
    assert.match(String(byName.get(name)?.description), pattern, name);
  }
});

test("status advertises the bounded overview and paged retained-evidence detail", () => {
  const status = ORCHESTRATOR_TOOLS.find(
    (tool) => tool.name === "orchestrator_status",
  );
  assert.ok(status);
  assert.match(status.description, /Read-only/i);
  assert.match(status.description, /retained attempt evidence/i);
  assert.match(status.description, /never falls back to a different row/i);
  const properties = status.parameters.properties as Record<
    string,
    { type?: string; minimum?: number; maximum?: number; description?: string }
  >;
  for (const name of ["rowRef", "attemptId", "page", "pageSize"]) {
    assert.ok(properties[name], `status advertises ${name}`);
    assert.ok(properties[name]?.description, `status describes ${name}`);
  }
  assert.equal(properties.page?.type, "integer");
  assert.equal(properties.page?.minimum, 1);
  assert.equal(properties.pageSize?.maximum, 50);
  assert.deepEqual(status.parameters.required, []);
  assert.equal(status.parameters.additionalProperties, false);
});

test("start advertises workspaces and the string-or-object step union", () => {
  const start = ORCHESTRATOR_TOOLS.find((tool) => tool.name === "orchestrator_start");
  assert.ok(start);
  const steps = start.parameters.properties.steps as {
    items: { oneOf: Array<{ type: string; properties?: Record<string, unknown> }> };
  };
  assert.deepEqual(
    steps.items.oneOf.map((entry) => entry.type),
    ["string", "object"],
  );
  assert.ok(steps.items.oneOf[1]?.properties?.text);
  assert.ok(steps.items.oneOf[1]?.properties?.workspace);
  assert.ok(
    steps.items.oneOf[1]?.properties?.acceptance,
    "a row carries its acceptance criteria",
  );
  const workspaces = start.parameters.properties.workspaces as {
    items: { required: string[] };
  };
  assert.deepEqual(workspaces.items.required, ["path"]);
  assert.match(String(start.description), /one step per plan row/i);
});

test("dispatch advertises rowRef, instructions and a declared cwd", () => {
  const dispatch = ORCHESTRATOR_TOOLS.find((tool) => tool.name === "orchestrator_dispatch");
  assert.ok(dispatch);
  const cwd = dispatch.parameters.properties.cwd as { description: string };
  assert.match(cwd.description, /declared workspace id or an absolute root/i);
  assert.deepEqual(dispatch.parameters.required, ["instructions"]);
  assert.match(String(dispatch.description), /attempt_cap/);
});

/**
 * The advisory threshold is a WARNING, never a refusal limit. The descriptors
 * must say so, because the model reads them and a descriptor that claimed a
 * hard 8000-character cap would contradict the authoritative 12000-character
 * kickoff gate in `orchestrator-child-contract.ts`.
 */
test("a long instruction only warns: no descriptor claims a hard threshold refusal", () => {
  const byName = new Map(ORCHESTRATOR_TOOLS.map((tool) => [tool.name, tool]));
  const retryable = ORCHESTRATOR_TOOLS.filter(
    (tool) =>
      tool.name === "orchestrator_dispatch" || tool.name === "orchestrator_retry",
  );
  assert.equal(retryable.length, 2, "dispatch and retry both take instructions");
  const cont = byName.get("orchestrator_continue");
  assert.ok(cont);
  for (const tool of retryable) {
    const instructions = tool.parameters.properties.instructions as {
      description: string;
      maxLength?: number;
    };
    assert.equal(instructions.maxLength, undefined, `${tool.name} has no hard cap`);
    assert.match(instructions.description, /warn/i, tool.name);
    assert.match(instructions.description, /8000/, tool.name);
    assert.match(instructions.description, /12000/, tool.name);
  }
  // The only bounded instruction field is the separate repair channel, and even
  // there the assembled kickoff stays the authoritative gate.
  const repair = cont.parameters.properties.repair as { description: string };
  assert.match(repair.description, /assembled kickoff is the authoritative size gate/i);
  // No descriptor may promise refusal at the advisory threshold.
  for (const tool of ORCHESTRATOR_TOOLS) {
    assert.doesNotMatch(
      tool.description,
      /refuses? (an )?instructions? (above|over) 8000/i,
      tool.name,
    );
  }
});

test("continue advertises a bounded same-session repair, never acceptance or a fresh child", () => {
  const cont = ORCHESTRATOR_TOOLS.find(
    (tool) => tool.name === "orchestrator_continue",
  );
  assert.ok(cont);
  assert.deepEqual(cont.parameters.required, []);
  assert.deepEqual(Object.keys(cont.parameters.properties).sort(), [
    "repair",
    "rowRef",
  ]);
  const repair = cont.parameters.properties.repair as {
    type: string;
    maxLength: number;
  };
  assert.equal(repair.type, "string");
  assert.equal(repair.maxLength, 4_000);
  assert.match(cont.description, /SAME retained Build child/);
  assert.match(cont.description, /new work round/);
  assert.match(cont.description, /never accepts a row/i);
  assert.match(cont.description, /orchestrator_retry \(fresh\)/i);
  assert.doesNotMatch(cont.description, /frozen row|expected files/i);
});

test("retry names a row and a stored instruction, never a frozen task", () => {
  const retry = ORCHESTRATOR_TOOLS.find((tool) => tool.name === "orchestrator_retry");
  assert.ok(retry);
  assert.ok(retry.parameters.properties.rowRef);
  assert.ok(
    retry.parameters.properties.instructions,
    "a retry can amend the instruction for the next attempt",
  );
  assert.equal(retry.parameters.properties.taskId, undefined);
  assert.match(retry.description, /stored instruction/i);
  assert.match(retry.description, /amend/i);
  assert.doesNotMatch(retry.description, /frozen/i);
});

test("abort requires a reason and never claims acceptance", () => {
  const abort = ORCHESTRATOR_TOOLS.find((tool) => tool.name === "orchestrator_abort");
  assert.ok(abort);
  assert.deepEqual(abort.parameters.required, ["reason"]);
  const reason = abort.parameters.properties.reason as { description: string };
  assert.match(reason.description, /why the child must stop/i);
  assert.match(abort.description, /retryable/i);
  assert.match(abort.description, /preserved/i);
  assert.doesNotMatch(abort.description, /accept/i);
});

test("normalizeToolSteps accepts strings and {text, workspace}", () => {
  assert.deepEqual(
    normalizeToolSteps([
      "  First   step ",
      { text: "Second step", workspace: " B " },
      { text: "   " },
      "   ",
      42,
      null,
    ]),
    ["First step", { text: "Second step", workspace: "B" }],
  );
  assert.equal(normalizeToolSteps("nope"), undefined);
  assert.equal(normalizeToolSteps([]), undefined);
});

test("normalizeToolSteps bounds a large step list", () => {
  const many = Array.from({ length: MAX_STEPS + 5 }, (_, index) => `step ${index}`);
  assert.equal(normalizeToolSteps(many)?.length, MAX_STEPS);
});
