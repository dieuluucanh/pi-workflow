import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_KICKOFF_CHARS,
  MAX_REPAIR_CHARS,
  ORCHESTRATOR_CHILD_ENTRY,
  ORCHESTRATOR_CHILD_VERSION,
  OrchestratorKickoffOverflowError,
  WORKFLOW_CHILD_ENTRY,
  WORKFLOW_CHILD_VERSION,
  buildDirectorOrchestratorKickoff,
  buildOrchestratorChildKickoff,
  buildOrchestratorChildSystemPrompt,
  buildPlannerChildKickoff,
  isOrchestratorKickoffOverflow,
  parseOrchestratorChildContext,
  readOrchestratorChildContext,
  readWorkflowChildContext,
  writeWorkflowChildEntry,
  type OrchestratorChildContext,
} from "./orchestrator-child-contract.ts";
import type { WorkflowChildContext } from "./session-lineage.ts";

const context: OrchestratorChildContext = {
  version: ORCHESTRATOR_CHILD_VERSION,
  hardConstraints: [],
  forbiddenTools: [],
  shellQuarantine: false,
  runId: "run-1",
  taskId: "task-1",
  attemptId: "attempt-1",
  ref: "1",
  total: 2,
  parentSessionRef: "parent",
  mode: "build",
  mayOrchestrate: false,
  workspace: {
    id: "D",
    root: "C:/work/D",
    primary: false,
  },
  createdAt: 1,
};

test("child context accepts an optional workspace and rejects a malformed one", () => {
  const parsed = parseOrchestratorChildContext(context);
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.reason);
  if (!parsed.ok) return;
  assert.equal(parsed.context.workspace?.id, "D");
  assert.equal(parsed.context.workspace?.root, "C:/work/D");
  const invalid = parseOrchestratorChildContext({ ...context, workspace: { id: "D" } });
  assert.equal(invalid.ok, false);
});

test("child context fails closed on an older prompt-contract version", () => {
  const parsed = parseOrchestratorChildContext({ ...context, version: 1 });
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  assert.match(parsed.reason, /unsupported orchestrator-child version 1/);
});

const V2_PAYLOAD = {
  version: 2,
  runId: "run-1",
  taskId: "task-1",
  attemptId: "attempt-1",
  ref: "1",
  total: 2,
  parentSessionRef: "parent",
  mode: "build",
  mayOrchestrate: false,
  workspace: { id: "D", root: "C:/work/D", primary: false },
  createdAt: 1,
};

test("a v2 child context normalizes to canonical v3 with legacy contract defaults", () => {
  const parsed = parseOrchestratorChildContext(V2_PAYLOAD);
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.reason);
  if (!parsed.ok) return;
  assert.equal(parsed.context.version, ORCHESTRATOR_CHILD_VERSION);
  assert.equal(parsed.source, "entry");
  assert.deepEqual(parsed.context.hardConstraints, []);
  assert.deepEqual(parsed.context.forbiddenTools, []);
  assert.equal(parsed.context.shellQuarantine, false);
  assert.equal(parsed.context.workspace?.id, "D", "existing host policy/workspace is preserved");
  assert.equal(parsed.context.mayOrchestrate, false);
});

test("a v3 context round-trips all three contract fields through both marker forms", () => {
  const v3 = {
    ...V2_PAYLOAD,
    version: 3,
    hardConstraints: ["No shell.", "Only edit src/d.ts."],
    forbiddenTools: ["Bash", "write", "bash"],
    shellQuarantine: true,
  };
  const parsed = parseOrchestratorChildContext(v3);
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.reason);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.context.hardConstraints, [
    "No shell.",
    "Only edit src/d.ts.",
  ]);
  assert.deepEqual(parsed.context.forbiddenTools, ["bash", "write"]);
  assert.equal(parsed.context.shellQuarantine, true);

  const fromEntry = readOrchestratorChildContext([
    { type: "custom", customType: ORCHESTRATOR_CHILD_ENTRY, data: v3 },
  ]);
  assert.equal(fromEntry.ok, true, fromEntry.ok ? "" : fromEntry.reason);
  if (fromEntry.ok) {
    assert.equal(fromEntry.source, "entry");
    assert.deepEqual(fromEntry.context, parsed.context);
  }

  const fromMessage = readOrchestratorChildContext([
    {
      type: "message",
      message: {
        customType: ORCHESTRATOR_CHILD_ENTRY,
        content: [{ type: "text", text: JSON.stringify(v3) }],
      },
    },
  ]);
  assert.equal(fromMessage.ok, true, fromMessage.ok ? "" : fromMessage.reason);
  if (fromMessage.ok) {
    assert.equal(fromMessage.source, "message");
    assert.deepEqual(fromMessage.context, parsed.context);
  }
});

test("malformed v3 contract fields are refused for both marker forms", () => {
  const malformed = [
    { ...context, hardConstraints: "No shell" },
    { ...context, forbiddenTools: ["ok", 3] },
    { ...context, shellQuarantine: "yes" },
    { ...context, hardConstraints: undefined },
    { ...context, shellQuarantine: undefined },
  ];
  for (const payload of malformed) {
    const entry = parseOrchestratorChildContext(payload);
    assert.equal(entry.ok, false, JSON.stringify(payload));
    const message = readOrchestratorChildContext([
      {
        type: "message",
        message: {
          customType: ORCHESTRATOR_CHILD_ENTRY,
          content: [{ type: "text", text: JSON.stringify(payload) }],
        },
      },
    ]);
    assert.equal(message.ok, false, JSON.stringify(payload));
  }
});

test("unknown child versions are refused for both marker forms", () => {
  const unknown = { ...V2_PAYLOAD, version: 4 };
  const entry = parseOrchestratorChildContext(unknown);
  assert.equal(entry.ok, false);
  if (!entry.ok) assert.match(entry.reason, /unsupported orchestrator-child version 4/);
  const message = readOrchestratorChildContext([
    {
      type: "message",
      message: {
        customType: ORCHESTRATOR_CHILD_ENTRY,
        content: [{ type: "text", text: JSON.stringify(unknown) }],
      },
    },
  ]);
  assert.equal(message.ok, false);
  if (!message.ok) assert.match(message.reason, /unsupported orchestrator-child version 4/);
});

test("child system prompt names only its own root", () => {
  const prompt = buildOrchestratorChildSystemPrompt(context);
  assert.match(prompt, /C:\/work\/D/);
  assert.match(prompt, /Other roots belong to other rows/);
  assert.doesNotMatch(prompt, /C:\/work\/W/, "a later row's root is not advertised");
  assert.doesNotMatch(prompt, /frozen row/i);
  assert.doesNotMatch(prompt, /parent verifies and accepts/i);
});

test("kickoff carries the row root and the parent instruction, with no acceptance sections", () => {
  const kickoff = buildOrchestratorChildKickoff({
    context,
    row: {
      ref: "1",
      text: "Implement D",
      instruction: "Touch only src/d.ts.",
      workspace: { id: "D", root: "C:/work/D" },
    },
  });
  assert.match(kickoff, /## Workspace/);
  assert.match(kickoff, /Root: C:\/work\/D/);
  assert.match(kickoff, /## Parent instructions\nTouch only src\/d\.ts\./);
  assert.match(kickoff, /parent trusts your report/i);
  assert.doesNotMatch(kickoff, /Acceptance checks/);
  assert.doesNotMatch(kickoff, /Expected files/);
  assert.doesNotMatch(kickoff, /Run roots:/);
});

test("a repair round names the concrete blocker without claiming acceptance", () => {
  const kickoff = buildOrchestratorChildKickoff({
    context,
    row: { ref: "1", text: "Implement D" },
    repair: "typecheck failed at src/d.ts:12",
  });
  assert.match(kickoff, /## Repair round/);
  assert.match(kickoff, /typecheck failed at src\/d\.ts:12/);
  assert.doesNotMatch(kickoff, /acceptance/i);
});

test("the contract tells the child how to record a policy-blocked step", () => {
  const system = buildOrchestratorChildSystemPrompt(context);
  assert.match(system, /workflow\.commitPolicy: never/);
  assert.match(system, /never mark it completed/);
  assert.match(system, /`cancelled`/);
  assert.match(system, /## Not done/);

  const kickoff = buildOrchestratorChildKickoff({
    context,
    row: { ref: "1", text: "Implement D" },
  });
  assert.match(
    kickoff,
    /every step you did NOT complete with the reason \(policy or otherwise\)/,
  );
  assert.match(kickoff, /mark it `cancelled` with the policy named/);
  assert.match(kickoff, /## Not done/);
  assert.doesNotMatch(kickoff, /acceptance/i);
});

function baseKickoffLength(): number {
  return buildOrchestratorChildKickoff({
    context,
    row: { ref: "1", text: "" },
  }).length;
}

function kickoffWithTotal(total: number): string {
  return buildOrchestratorChildKickoff({
    context,
    row: { ref: "1", text: "x".repeat(total - baseKickoffLength()) },
  });
}

function overflowFrom(
  input: Parameters<typeof buildOrchestratorChildKickoff>[0],
): OrchestratorKickoffOverflowError {
  try {
    buildOrchestratorChildKickoff(input);
  } catch (error: unknown) {
    assert.equal(isOrchestratorKickoffOverflow(error), true);
    return error as OrchestratorKickoffOverflowError;
  }
  assert.fail("the kickoff should have been refused");
}

test("the assembled total is exact at 12000 and just over is refused, never sliced", () => {
  const atLimit = kickoffWithTotal(MAX_KICKOFF_CHARS);
  assert.equal(atLimit.length, MAX_KICKOFF_CHARS);
  assert.doesNotMatch(atLimit, /truncated|…/);

  const overflow = overflowFrom({
    context,
    row: {
      ref: "1",
      text: "x".repeat(MAX_KICKOFF_CHARS + 1 - baseKickoffLength()),
    },
  });
  assert.equal(overflow.reason, "kickoff");
  assert.equal(overflow.actual, MAX_KICKOFF_CHARS + 1);
  assert.equal(overflow.allowed, MAX_KICKOFF_CHARS);
  assert.equal(
    overflow.sections.reduce((sum, section) => sum + section.chars, 0),
    overflow.actual,
    "section sizes include framing/delimiters and sum to the delivered size",
  );
  assert.equal(
    overflow.message,
    `Assembled kickoff is ${MAX_KICKOFF_CHARS + 1} characters; maximum is 12000. Section sizes: ${overflow.sections.map((section) => `${section.name} ${section.chars}`).join(", ")}. Shorten instructions/repair or split future work; nothing was dispatched.`,
  );
  assert.doesNotMatch(overflow.message, /instructionFile/);
  assert.doesNotMatch(overflow.message, /truncated/);
});

test("a repair is delivered whole at 4000 characters and refused at 4001", () => {
  const accepted = buildOrchestratorChildKickoff({
    context,
    row: { ref: "1", text: "Implement D" },
    repair: "r".repeat(MAX_REPAIR_CHARS),
  });
  assert.ok(accepted.includes("r".repeat(MAX_REPAIR_CHARS)));
  assert.doesNotMatch(accepted, /truncated/);

  const refused = overflowFrom({
    context,
    row: { ref: "1", text: "Implement D" },
    repair: "r".repeat(MAX_REPAIR_CHARS + 1),
  });
  assert.equal(refused.reason, "repair");
  assert.equal(refused.repairActual, MAX_REPAIR_CHARS + 1);
  assert.equal(refused.repairAllowed, MAX_REPAIR_CHARS);
  assert.match(
    refused.message,
    new RegExp(`^Repair text is ${MAX_REPAIR_CHARS + 1} characters; maximum is ${MAX_REPAIR_CHARS}\\.`),
  );
  assert.match(refused.message, /nothing was dispatched/);
  assert.equal(
    refused.sections.reduce((sum, section) => sum + section.chars, 0),
    refused.actual,
  );
});

test("hard constraints render first, before row text, instruction and protocol", () => {
  const kickoff = buildOrchestratorChildKickoff({
    context,
    row: {
      ref: "1",
      text: "Implement D",
      instruction: "Touch only src/d.ts.",
      hardConstraints: ["No shell.", "Only edit src/d.ts."],
    },
  });
  const constraints = kickoff.indexOf("## Hard constraints");
  assert.ok(constraints >= 0);
  assert.ok(constraints < kickoff.indexOf("## Your row"));
  assert.ok(constraints < kickoff.indexOf("## Parent instructions"));
  assert.ok(constraints < kickoff.indexOf("## Protocol"));
  assert.match(kickoff, /- No shell\./);
  assert.match(kickoff, /- Only edit src\/d\.ts\./);
});

test("long row, workspace, constraints and protocol contributions are counted", () => {
  const longWorkspace: OrchestratorChildContext = {
    ...context,
    workspace: { id: "D", root: `C:/${"w".repeat(3_000)}`, primary: false },
  };
  const overflow = overflowFrom({
    context: longWorkspace,
    row: {
      ref: "1",
      text: "r".repeat(4_000),
      instruction: "i".repeat(3_500),
      hardConstraints: ["c".repeat(4_000)],
    },
  });
  assert.ok(overflow.actual > MAX_KICKOFF_CHARS);
  const chars = (name: string) =>
    overflow.sections.find((section) => section.name === name)?.chars ?? 0;
  assert.ok(chars("hardConstraints") > 4_000);
  assert.ok(chars("row") > 4_000);
  assert.ok(chars("instruction") > 3_500);
  assert.ok(chars("workspace") > 3_000);
  assert.ok(chars("protocol") > 500);
  assert.equal(
    overflow.sections.reduce((sum, section) => sum + section.chars, 0),
    overflow.actual,
  );
});

test("an instruction above the advisory threshold is delivered unchanged when the kickoff fits", () => {
  const instruction = `BEGIN\n${"i".repeat(8_100)}\nEND`;
  const kickoff = buildOrchestratorChildKickoff({
    context,
    row: { ref: "1", text: "Implement D", instruction },
  });
  assert.ok(kickoff.length <= MAX_KICKOFF_CHARS);
  assert.ok(kickoff.includes(instruction), "the whole instruction is present");
  assert.doesNotMatch(kickoff, /advisory threshold/i, "the warning is not child prompt text");
});

test("commitPolicy is additive: old v3 markers inherit, never is explicit, invalid refuses", () => {
  const inherited = parseOrchestratorChildContext({
    ...V2_PAYLOAD,
    version: 3,
    hardConstraints: [],
    forbiddenTools: [],
    shellQuarantine: false,
  });
  assert.equal(inherited.ok, true, inherited.ok ? "" : inherited.reason);
  if (inherited.ok) assert.equal(inherited.context.commitPolicy, "inherit");

  const never = parseOrchestratorChildContext({
    ...V2_PAYLOAD,
    version: 3,
    hardConstraints: [],
    forbiddenTools: [],
    shellQuarantine: false,
    commitPolicy: "never",
  });
  assert.equal(never.ok, true, never.ok ? "" : never.reason);
  if (never.ok) assert.equal(never.context.commitPolicy, "never");

  const invalid = parseOrchestratorChildContext({
    ...V2_PAYLOAD,
    version: 3,
    hardConstraints: [],
    forbiddenTools: [],
    shellQuarantine: false,
    commitPolicy: "sometimes",
  });
  assert.equal(invalid.ok, false);
});

const plannerLineage: WorkflowChildContext = {
  version: WORKFLOW_CHILD_VERSION,
  role: "planner",
  depth: 1,
  mode: "plan",
  mayReview: true,
  reviewRequired: true,
  mayOrchestrate: false,
  maySpawn: ["reviewer"],
  rootSessionId: "root-1",
  parentSessionId: "root-1",
  milestoneRef: "2",
  createdAt: 1,
};

test("workflow-child v1 writes/reads and a v3 marker falls back to a builder", () => {
  const writes: Array<{ customType: string; data?: unknown }> = [];
  writeWorkflowChildEntry(
    {
      appendCustomEntry(customType: string, data?: unknown): string {
        writes.push({ customType, data });
        return "entry";
      },
    },
    plannerLineage,
  );
  assert.equal(writes[0]?.customType, WORKFLOW_CHILD_ENTRY);
  const read = readWorkflowChildContext([
    { type: "custom", customType: WORKFLOW_CHILD_ENTRY, data: writes[0]?.data },
  ]);
  assert.equal(read.ok, true);
  if (read.ok) {
    assert.equal(read.context.role, "planner");
    assert.equal(read.context.reviewRequired, true);
    assert.equal(read.source, "entry");
  }

  const legacy = readWorkflowChildContext([
    { type: "custom", customType: ORCHESTRATOR_CHILD_ENTRY, data: context },
  ]);
  assert.equal(legacy.ok, true);
  if (legacy.ok) {
    assert.equal(legacy.context.role, "builder");
    assert.equal(legacy.context.depth, 1);
    assert.equal(legacy.context.mode, "build");
  }
});

test("planner and director-orchestrator kickoffs are bounded and role-specific", () => {
  const planner = buildPlannerChildKickoff({
    milestoneRef: "2",
    milestoneText: "Plan milestone 2",
    roadmapPath: "/project/.pi/plans/roadmap.md",
    reviewRequired: true,
  });
  assert.match(planner, /Director is your only interlocutor/);
  assert.match(planner, /plan_revision_done/);
  assert.match(planner, /plan_ready/);

  const orch = buildDirectorOrchestratorKickoff({
    planPath: "/project/.pi/plans/plan-2.md",
    planHash: "abc",
    milestoneRef: "2",
    milestoneText: "Execute plan 2",
  });
  assert.match(orch, /orchestrator_start/);
  assert.match(orch, /run_end/);

  assert.throws(
    () =>
      buildPlannerChildKickoff({
        milestoneRef: "2",
        milestoneText: "x".repeat(MAX_KICKOFF_CHARS + 1),
        roadmapPath: "/p.md",
        reviewRequired: false,
      }),
    (error: unknown) =>
      isOrchestratorKickoffOverflow(error as never) &&
      (error as OrchestratorKickoffOverflowError).reason === "kickoff",
  );
});
