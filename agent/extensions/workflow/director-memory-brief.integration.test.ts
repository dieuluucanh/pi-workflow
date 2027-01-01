/**
 * M11 - the Planner brief through the real Director child dispatch.
 *
 * `dispatchPlannerChild` is the production entry point the Director uses; only
 * the child factory is a fake. The brief must carry the CURRENT applicable
 * facts, never a superseded, invalidated or foreign one, and must stay bounded
 * across dependent milestones.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";

import { dispatchPlannerChild } from "./director-child-controller.ts";
import {
  buildMemoryBrief,
  createMemoryRecord,
  invalidateMemory,
  recordMemoryFact,
  type DirectorMemoryRecord,
} from "./director-memory.ts";
import { tmpProject } from "./test-support.ts";

function emptyMemory(): DirectorMemoryRecord {
  const created = createMemoryRecord({ projectId: "project-1", at: 1 });
  assert.equal(created.ok, true);
  return (created as any).value;
}

function remember(
  record: DirectorMemoryRecord,
  input: {
    kind: "decision" | "constraint" | "risk" | "outcome" | "dependency";
    text: string;
    applicability?: Record<string, string | number>;
  },
): DirectorMemoryRecord {
  const recorded = recordMemoryFact(record, {
    kind: input.kind,
    text: input.text,
    provenance: "fixture",
    ...(input.applicability === undefined
      ? {}
      : { applicability: input.applicability }),
    at: 10,
  });
  assert.equal(recorded.ok, true);
  return (recorded as any).value.record;
}

async function dispatchWithBrief(
  memoryBrief: string | undefined,
): Promise<string> {
  const { cwd, agentDir } = tmpProject();
  fs.mkdirSync(agentDir, { recursive: true });
  const created: unknown[] = [];
  const result = await dispatchPlannerChild({
    cwd,
    agentDir,
    modelRef: { provider: "fixture", id: "model" },
    findModel: () => undefined,
    selfExtensionPath: "/test/workflow/index.ts",
    rootSessionId: "root-1",
    parentSessionId: "root-1",
    milestoneRef: "2",
    milestoneText: "Build the API",
    roadmapPath: "/p/roadmap.md",
    reviewRequired: false,
    questionsAsked: 0,
    ...(memoryBrief === undefined ? {} : { memoryBrief }),
    create: async (input) => {
      created.push(input);
      return {
        ok: true,
        child: { sessionId: "child-1" } as any,
        modelLabel: "fixture/model",
      } as any;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(created.length, 1, "one Planner child was created");
  return (result as any).kickoff as string;
}

test("brief: the dispatched Planner kickoff carries the current memory only", async () => {
  let memory = emptyMemory();
  memory = remember(memory, {
    kind: "constraint",
    text: "Linux support is required",
    applicability: { goalRevision: 1 },
  });
  memory = remember(memory, {
    kind: "decision",
    text: "use provider A",
    applicability: { goalRevision: 1 },
  });
  const superseded = memory.facts.find((fact) => fact.text === "use provider A")!;
  const replacement = recordMemoryFact(memory, {
    kind: "decision",
    text: "use provider B",
    provenance: "fixture",
    applicability: { goalRevision: 1 },
    supersedes: superseded.id,
    at: 11,
  });
  assert.equal(replacement.ok, true);
  memory = (replacement as any).value.record;
  memory = remember(memory, {
    kind: "outcome",
    text: "sibling branch detail",
    applicability: { milestoneRef: "9" },
  });

  const brief = buildMemoryBrief(memory, {
    role: "planner",
    scope: { goalRevision: 1, milestoneRef: "2" },
  });
  const kickoff = await dispatchWithBrief(brief);
  assert.match(kickoff, /## Project memory \(current facts only\)/);
  assert.match(kickoff, /Linux support is required/);
  assert.match(kickoff, /use provider B/);
  assert.doesNotMatch(kickoff, /use provider A/, "a superseded fact never governs");
  assert.doesNotMatch(kickoff, /sibling branch detail/, "foreign history is not copied");
});

test("brief: without memory the kickoff has no memory section", async () => {
  const kickoff = await dispatchWithBrief(undefined);
  assert.doesNotMatch(kickoff, /## Project memory/);
});

test("brief: an invalidated SDK constraint is replaced across three dependent milestones", async () => {
  let memory = emptyMemory();
  memory = remember(memory, {
    kind: "constraint",
    text: "SDK 1.5.0 has no agent_before_settle",
    applicability: { sdk: "1.5.0" },
  });
  memory = remember(memory, {
    kind: "outcome",
    text: "milestone one accepted",
    applicability: { milestoneRef: "1" },
  });
  const sizes: number[] = [];
  for (const milestone of ["1", "2", "3"]) {
    const brief = buildMemoryBrief(memory, {
      role: "planner",
      scope: { milestoneRef: milestone },
    });
    sizes.push(brief.length);
    assert.ok(brief.length <= 1_600, "the brief stays bounded");
  }
  // The SDK changes: the old claim is invalidated and the new one recorded.
  const changed = invalidateMemory(
    memory,
    { kind: "sdk", previous: "1.5.0" },
    "SDK upgraded to 1.6.0",
    20,
  );
  memory = changed.record;
  assert.deepEqual(changed.invalidated, ["fact-1"]);
  memory = remember(memory, {
    kind: "constraint",
    text: "SDK 1.6.0 requires the new settle hook",
    applicability: { sdk: "1.6.0" },
  });
  const current = buildMemoryBrief(memory, {
    role: "planner",
    scope: { milestoneRef: "3" },
  });
  assert.doesNotMatch(current, /SDK 1\.5\.0 has no agent_before_settle/);
  assert.match(current, /SDK 1\.6\.0 requires the new settle hook/);
  assert.match(
    buildMemoryBrief(memory, { role: "planner", scope: {} }),
    /milestone one accepted/,
    "completed outcomes are kept",
  );
});

