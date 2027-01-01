/**
 * Supervisor durable store read-back.
 *
 * A void `appendEntry` is not proof of a durable write: these tests pin the
 * classification of confirmed / memory-only / ambiguous appends and the
 * newest-present authority read that never falls back through a malformed value.
 */

import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  isManagerAncestor,
  observeSupervisorAuthority,
  readSessionFileTail,
  verifySupervisorAppend,
} from "./director-supervisor-store.ts";
import { encodeDirectorSupervisorEnvelope } from "./director-authority.ts";
import {
  createDirectorSupervisorRecord,
  type DirectorSupervisorRecord,
} from "./director-supervisor.ts";
import { bindMilestones, createDirectorRun } from "./director-run.ts";

function record(): DirectorSupervisorRecord {
  const bound = bindMilestones(
    createDirectorRun({
      runId: "run-store",
      roadmapPath: "/w/.pi/plans/r.md",
      roadmapHash: "h",
      gate: "roadmap",
      createdAt: 1,
    }),
    [{ text: "one" }, { text: "two" }],
    { maxMilestones: 4 },
  );
  if (!bound.ok) throw new Error(bound.reason);
  return createDirectorSupervisorRecord(bound.value);
}

function workflowEntry(id: string, authority: unknown) {
  return { type: "custom", customType: "workflow", id, data: { directorRun: authority } };
}

function tempSession(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-supervisor-store-"));
  const file = path.join(dir, "session.jsonl");
  fs.writeFileSync(
    file,
    lines
      .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
      .join("\n") + "\n",
  );
  return file;
}

function manager(entries: any[], sessionFile?: string) {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return {
    getBranch: () => entries,
    getLeafId: () => entries.at(-1)?.id ?? null,
    getEntry: (id: string) => byId.get(id),
    getSessionFile: () => sessionFile,
  };
}

test("the file tail reports complete entries and a torn tail separately", () => {
  const file = tempSession([{ id: "e1" }, '{"id":"e2"']);
  const tail = readSessionFileTail(file);
  assert.deepEqual(tail?.entries, [{ id: "e1" }]);
  assert.equal(tail?.tornTail, true);
  assert.equal(tail?.truncated, false);
  // A bounded read from the middle is reported as truncated, not as absence.
  const bounded = readSessionFileTail(file, 8);
  assert.equal(bounded?.truncated, true);
});

test("an append is confirmed only when the manager and the file agree", () => {
  const authority = encodeDirectorSupervisorEnvelope(record());
  const file = tempSession([workflowEntry("e1", authority)]);
  const confirmed = verifySupervisorAppend(
    manager([workflowEntry("e1", authority)], file),
    "e1",
    authority,
  );
  assert.equal(confirmed.kind, "confirmed");
  // No session file: the manager contract is the best possible evidence.
  assert.equal(
    verifySupervisorAppend(manager([workflowEntry("e1", authority)]), "e1", authority)
      .kind,
    "confirmed",
  );
});

test("a manager-only append is memory-only, never adopted", () => {
  const authority = encodeDirectorSupervisorEnvelope(record());
  const file = tempSession([workflowEntry("e0", authority)]);
  const verified = verifySupervisorAppend(
    manager([workflowEntry("e0", authority), workflowEntry("e1", authority)], file),
    "e1",
    authority,
  );
  assert.equal(verified.kind, "memory_only");
});

test("a torn file tail is ambiguous, not absent", () => {
  const authority = encodeDirectorSupervisorEnvelope(record());
  const file = tempSession([workflowEntry("e0", authority), '{"id":"e1"']);
  const verified = verifySupervisorAppend(
    manager([workflowEntry("e1", authority)], file),
    "e1",
    authority,
  );
  assert.equal(verified.kind, "ambiguous");
});

test("a manager entry with different authority is ambiguous", () => {
  const authority = encodeDirectorSupervisorEnvelope(record());
  const other = encodeDirectorSupervisorEnvelope({
    ...record(),
    revision: 99,
  });
  const verified = verifySupervisorAppend(
    manager([workflowEntry("e1", other)]),
    "e1",
    authority,
  );
  assert.equal(verified.kind, "ambiguous");
});

test("observe returns the newest branch authority and never an older one", () => {
  const older = record();
  const newer = { ...record(), revision: 7 };
  const branch = [
    workflowEntry("e1", encodeDirectorSupervisorEnvelope(older)),
    workflowEntry("e2", encodeDirectorSupervisorEnvelope(newer)),
  ];
  assert.equal(observeSupervisorAuthority(manager(branch))?.revision, 7);

  // A newer present but unreadable value blocks: the file's older valid
  // record must not be read through it.
  const file = tempSession([
    workflowEntry("e1", encodeDirectorSupervisorEnvelope(older)),
  ]);
  const malformed = [
    ...branch,
    workflowEntry("e3", { version: 99, engine: "supervisor" }),
  ];
  assert.equal(observeSupervisorAuthority(manager(malformed, file), file), undefined);
});

test("observe falls back to the file only when no branch is readable", () => {
  const authority = encodeDirectorSupervisorEnvelope(record());
  const file = tempSession([workflowEntry("e1", authority)]);
  assert.equal(observeSupervisorAuthority({}, file)?.revision, 0);
});

test("the branch anchor must still be an ancestor of the current leaf", () => {
  const entries = [
    { id: "a", parentId: null },
    { id: "b", parentId: "a" },
    { id: "c", parentId: "b" },
  ];
  const mgr = manager(entries);
  assert.equal(isManagerAncestor(mgr, "a", "c"), true);
  assert.equal(isManagerAncestor(mgr, "c", "c"), true);
  assert.equal(isManagerAncestor(mgr, "x", "c"), false);
});
