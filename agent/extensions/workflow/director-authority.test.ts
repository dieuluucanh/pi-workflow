/**
 * Director persisted authority envelope (pure).
 *
 * The newest PRESENT authority on the selected branch decides; an older valid
 * record is never a fallback behind a malformed newest one.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyDirectorAuthority,
  encodeDirectorSupervisorEnvelope,
  selectNewestDirectorAuthority,
} from "./director-authority.ts";

function entry(directorRun: unknown): unknown {
  return {
    type: "custom",
    customType: "workflow",
    data: { mode: "director", directorRun },
  };
}

test("classify: absent, clear, legacy, supervisor and unreadable are distinct", () => {
  assert.equal(classifyDirectorAuthority(undefined).kind, "none");
  assert.equal(classifyDirectorAuthority(null).kind, "clear");
  assert.equal(classifyDirectorAuthority({ version: 2, rows: [] }).kind, "legacy");
  const envelope = encodeDirectorSupervisorEnvelope({ version: 1 });
  assert.deepEqual(envelope, {
    version: 3,
    engine: "supervisor",
    record: { version: 1 },
  });
  assert.equal(classifyDirectorAuthority(envelope).kind, "supervisor");
  // A present non-object and an unknown version never become "absent".
  for (const raw of ["x", [], 0, { version: 99 }, { version: 3 }]) {
    assert.equal(
      classifyDirectorAuthority(raw).kind,
      "unreadable",
      `${JSON.stringify(raw)} must be unreadable`,
    );
  }
});

test("newest present authority wins over an older valid record", () => {
  const legacy = { version: 2, runId: "old" };
  assert.equal(
    selectNewestDirectorAuthority([entry(legacy)]).kind,
    "legacy",
  );
  const cleared = selectNewestDirectorAuthority([entry(legacy), entry(null)]);
  assert.equal(cleared.kind, "clear");

  // A malformed newest entry blocks: it never falls through to the old run.
  const blocked = selectNewestDirectorAuthority([
    entry(legacy),
    entry({ version: 77 }),
  ]);
  assert.equal(blocked.kind, "unreadable");

  // Branch order, not content, decides.
  const supervisor = encodeDirectorSupervisorEnvelope({ version: 1 });
  const newest = selectNewestDirectorAuthority([
    entry(supervisor),
    entry(legacy),
  ]);
  assert.equal(newest.kind, "legacy");

  // Entries that do not mention the field are not authority at all.
  assert.equal(
    selectNewestDirectorAuthority([
      entry(legacy),
      { type: "custom", customType: "workflow", data: { mode: "plan" } },
    ]).kind,
    "legacy",
  );
  assert.equal(selectNewestDirectorAuthority([]).kind, "none");
});
