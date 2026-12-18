/**
 * M11 - project memory across milestone boundaries.
 *
 * Facts carry provenance, applicability, revision and supersession; stale,
 * superseded and foreign facts never govern current work; briefs are bounded
 * and role-specific; restore is fail-closed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  applicableFacts,
  buildMemoryBrief,
  createMemoryRecord,
  invalidateMemory,
  isCurrentFact,
  recordMemoryFact,
  restoreMemoryRecord,
  type DirectorMemoryRecord,
} from "./director-memory.ts";

function emptyRecord(): DirectorMemoryRecord {
  const created = createMemoryRecord({ projectId: "project-1", at: 1 });
  assert.equal(created.ok, true);
  return (created as any).value;
}

test("memory: creation and fact validation", () => {
  assert.equal(createMemoryRecord({ projectId: "" }).ok, false);
  const record = emptyRecord();
  assert.equal(
    recordMemoryFact(record, { kind: "decision", text: "", provenance: "p" }).ok,
    false,
  );
  assert.equal(
    recordMemoryFact(record, { kind: "decision", text: "x", provenance: "" }).ok,
    false,
  );
  assert.equal(
    recordMemoryFact(record, {
      kind: "decision",
      text: "use token sk-live-abcdef123",
      provenance: "p",
    }).ok,
    false,
    "a secret-looking fact is refused",
  );
  assert.equal(
    recordMemoryFact(record, { kind: "nope" as never, text: "x", provenance: "p" }).ok,
    false,
  );
});

test("memory: identical facts are idempotent", () => {
  const record = emptyRecord();
  const first = recordMemoryFact(record, {
    kind: "constraint",
    text: "Linux support is required",
    provenance: "steering/1",
    applicability: { goalRevision: 1 },
  });
  assert.equal(first.ok, true);
  const next = (first as any).value.record as DirectorMemoryRecord;
  const again = recordMemoryFact(next, {
    kind: "constraint",
    text: "Linux support is required",
    provenance: "steering/2",
    applicability: { goalRevision: 1 },
  });
  assert.equal(again.ok, true);
  assert.equal((again as any).value.record.revision, next.revision);
});

test("memory: supersession keeps history but hides the old fact", () => {
  const record = emptyRecord();
  const first = recordMemoryFact(record, {
    kind: "decision",
    text: "use provider A",
    provenance: "approval/1",
  }) as any;
  const second = recordMemoryFact(first.value.record, {
    kind: "decision",
    text: "use provider B",
    provenance: "steering/2",
    supersedes: first.value.fact.id,
  }) as any;
  assert.equal(second.ok, true);
  const current = applicableFacts(second.value.record, {});
  assert.deepEqual(
    current.map((fact) => fact.text),
    ["use provider B"],
  );
  assert.equal(
    second.value.record.facts.some(
      (fact: any) => fact.text === "use provider A",
    ),
    true,
    "history is kept",
  );
  // Superseding a superseded fact is refused.
  assert.equal(
    recordMemoryFact(second.value.record, {
      kind: "decision",
      text: "use provider C",
      provenance: "steering/3",
      supersedes: first.value.fact.id,
    }).ok,
    false,
  );
});

test("memory: a scope change invalidates only the affected facts", () => {
  let record = emptyRecord();
  for (const input of [
    { kind: "constraint" as const, text: "goal-bound", applicability: { goalRevision: 1 } },
    { kind: "risk" as const, text: "sdk-bound", applicability: { sdk: "1.5.0" } },
    { kind: "outcome" as const, text: "milestone-2", applicability: { milestoneRef: "2" } },
    { kind: "dependency" as const, text: "workspace-bound", applicability: { workspace: "/w" } },
  ]) {
    const recorded = recordMemoryFact(record, {
      ...input,
      provenance: "fixture",
    });
    assert.equal(recorded.ok, true);
    record = (recorded as any).value.record;
  }
  const goalChange = invalidateMemory(
    record,
    { kind: "goal", previous: 1 },
    "goal revised",
    10,
  );
  assert.deepEqual(goalChange.invalidated, ["fact-1"]);
  const texts = applicableFacts(goalChange.record, {}).map((fact) => fact.text);
  assert.deepEqual(texts, ["sdk-bound", "milestone-2", "workspace-bound"]);
  const sdkChange = invalidateMemory(
    goalChange.record,
    { kind: "sdk", previous: "1.5.0" },
    "sdk upgraded",
    11,
  );
  assert.deepEqual(sdkChange.invalidated, ["fact-2"]);
  // An unrelated change invalidates nothing.
  const unrelated = invalidateMemory(
    sdkChange.record,
    { kind: "workspace", previous: "/other" },
    "other workspace",
    12,
  );
  assert.deepEqual(unrelated.invalidated, []);
});

test("memory: applicability matches named scope only", () => {
  const record = emptyRecord();
  const bound = recordMemoryFact(record, {
    kind: "decision",
    text: "milestone two decision",
    provenance: "p",
    applicability: { milestoneRef: "2", workspace: "/w" },
  }) as any;
  const facts = bound.value.record;
  assert.equal(applicableFacts(facts, { milestoneRef: "2", workspace: "/w" }).length, 1);
  assert.equal(applicableFacts(facts, { milestoneRef: "3" }).length, 0);
  assert.equal(applicableFacts(facts, { workspace: "/other" }).length, 0);
  // An unnamed scope field cannot disqualify the fact.
  assert.equal(applicableFacts(facts, {}).length, 1);
});

test("memory: briefs are role-specific, bounded and honest when empty", () => {
  const empty = buildMemoryBrief(emptyRecord(), {
    role: "planner",
    scope: {},
  });
  assert.match(empty, /No established facts apply to this scope/);
  assert.match(empty, /Missing information is not a decision/);

  let record = emptyRecord();
  const recorded = recordMemoryFact(record, {
    kind: "constraint",
    text: "keep the workspace isolated",
    provenance: "steering/1",
    applicability: { goalRevision: 2 },
  }) as any;
  record = recorded.value.record;
  const brief = buildMemoryBrief(record, {
    role: "reviewer",
    scope: { goalRevision: 2 },
    maxChars: 400,
  });
  assert.ok(brief.length <= 400);
  assert.match(brief, /### constraint/);
  assert.match(brief, /source: steering\/1/);
  // A foreign goal revision is excluded entirely.
  const foreign = buildMemoryBrief(record, {
    role: "planner",
    scope: { goalRevision: 3 },
  });
  assert.match(foreign, /No established facts/);
});

test("memory: restore is fail-closed", () => {
  const record = emptyRecord();
  const recorded = recordMemoryFact(record, {
    kind: "outcome",
    text: "milestone one accepted",
    provenance: "accept/1",
  }) as any;
  const restored = restoreMemoryRecord(
    JSON.parse(JSON.stringify(recorded.value.record)),
  );
  assert.equal(restored.ok, true);
  assert.equal((restored as any).value.facts.length, 1);
  assert.equal(restoreMemoryRecord({ version: 9, projectId: "p", facts: [] }).ok, false);
  assert.equal(
    restoreMemoryRecord({
      version: 1,
      projectId: "p",
      facts: [{ id: "f", kind: "decision", text: "sk-live-abcdef", provenance: "p" }],
    }).ok,
    false,
    "a persisted secret is refused, not displayed",
  );
  assert.equal(restoreMemoryRecord("nope").ok, false);
  // History survives restoration; the supersession link is intact.
  const a = recordMemoryFact(record, { kind: "decision", text: "a", provenance: "p" }) as any;
  const b = recordMemoryFact(a.value.record, {
    kind: "decision",
    text: "b",
    provenance: "p",
    supersedes: a.value.fact.id,
  }) as any;
  const roundTrip = restoreMemoryRecord(JSON.parse(JSON.stringify(b.value.record))) as any;
  assert.equal(roundTrip.value.facts.length, 2);
  assert.equal(applicableFacts(roundTrip.value, {}).length, 1);
  assert.equal(isCurrentFact(roundTrip.value, roundTrip.value.facts[0]), false);
});

