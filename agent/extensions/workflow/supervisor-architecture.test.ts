/**
 * Architecture guard — the Supervisor lane has ONE authority and ONE driver.
 *
 * This is the row-9 guard from the Supervisor finalization plan. It is a
 * static guard over the production source plus a small reducer contract
 * check, so a future edit cannot quietly reintroduce:
 *
 *   1. a reachable reducer bypass (a second writer of the authority);
 *   2. a second durable decision channel;
 *   3. a per-revision Runtime replacement;
 *   4. an independent recovery driver next to host progression.
 *
 * It intentionally does NOT assert that the legacy rollback lane is gone: the
 * legacy lane is retained while live parity is unproven. It asserts that the
 * Supervisor lane cannot be driven or mutated by it.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createDirectorSupervisorRecord,
  reduceDirectorSupervisor,
} from "./director-supervisor.ts";
import { bindMilestones, createDirectorRun } from "./director-run.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RAW_INDEX = fs.readFileSync(path.join(HERE, "index.ts"), "utf8");

/** Strip comments so prose mentioning an identifier is never an assignment. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

const INDEX = stripComments(RAW_INDEX);

/** The body of one top-level (`  function`) declaration in index.ts. */
function declarationBody(source: string, name: string): string {
  const head = new RegExp(`^  (?:async )?function ${name}\\(`, "m").exec(source);
  assert.ok(head, `index.ts has no function ${name}`);
  const start = head.index;
  const rest = source.slice(start + head[0].length);
  const next = /^  (?:async )?function /m.exec(rest);
  return source.slice(start, start + head[0].length + (next?.index ?? rest.length));
}

/** Assignment sites (`x = ...`) of an identifier, ignoring `===`/`==`. */
function assignmentSites(source: string, identifier: string): number[] {
  const sites: number[] = [];
  const re = new RegExp(`\\b${identifier}\\s*=(?!=)`, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) sites.push(match.index);
  return sites;
}

function ownerOf(source: string, offset: number): string | undefined {
  let owner: string | undefined;
  const head = /^ {2}(?:async )?function ([A-Za-z0-9_]+)\(/gm;
  let match: RegExpExecArray | null;
  while ((match = head.exec(source)) !== null) {
    if (match.index > offset) break;
    owner = match[1];
  }
  return owner;
}

test("architecture guard: zero reachable reducer bypasses", () => {
  // Every in-memory write of the embedded run view belongs to the ONE writer
  // helper or to passive restore. A new direct assignment elsewhere is a
  // bypass of the typed channel.
  const runSites = assignmentSites(INDEX, "directorRun");
  const runOwners = runSites.map((offset) => ownerOf(INDEX, offset));
  assert.deepEqual(
    [...new Set(runOwners)].sort(),
    ["applyDirectorBranchEntry", "commitDirectorRun", "supervisorRuntimeFor"],
    `unexpected directorRun writer(s): ${runOwners.join(", ")}`,
  );

  // Every write of the canonical record belongs to the runtime's store
  // append, passive restore or the one fresh-run bind. Nothing else may
  // replace the authority.
  const recordSites = assignmentSites(INDEX, "directorSupervisorRecord");
  const recordOwners = recordSites.map((offset) => ownerOf(INDEX, offset));
  assert.deepEqual(
    [...new Set(recordOwners)].sort(),
    [
      "applyDirectorBranchEntry",
      "commitDirectorRun",
      "enterDirectorRoute",
      "supervisorRuntimeFor",
    ],
    `unexpected directorSupervisorRecord writer(s): ${recordOwners.join(", ")}`,
  );

  // The legacy writer cannot persist on the Supervisor lane: its only
  // persistence goes through the runtime store.
  const commit = declarationBody(INDEX, "commitDirectorRun");
  assert.equal(commit.includes("persistState("), false);
  assert.ok(
    commit.includes('record.run.phase === "interrupted"'),
    "commitDirectorRun must keep the terminal-only clear guard",
  );
});

test("architecture guard: one durable decision channel", () => {
  // The reducer event is produced by exactly one function.
  const producers = assignmentSites(INDEX, "x").length; // keep helper used
  void producers;
  const matches = [...INDEX.matchAll(/type:\s*"decision_recorded"/g)];
  assert.equal(
    matches.length,
    1,
    "exactly one decision_recorded producer is allowed in index.ts",
  );
  assert.equal(
    ownerOf(INDEX, matches[0].index ?? 0),
    "recordSupervisorDecision",
    "the only decision_recorded producer must be recordSupervisorDecision",
  );
  // No other production module writes a decision event.
  for (const file of fs.readdirSync(HERE)) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    if (file === "index.ts" || file === "director-supervisor.ts") continue;
    const source = fs.readFileSync(path.join(HERE, file), "utf8");
    assert.equal(
      source.includes('"decision_recorded"'),
      false,
      `${file} produces a second decision channel`,
    );
  }

  // The reducer itself admits at most one pending decision.
  const bound = bindMilestones(
    createDirectorRun({
      runId: "arch-run",
      roadmapPath: "/work/.pi/plans/roadmap.md",
      roadmapHash: "h",
      gate: "roadmap",
      createdAt: 1,
    }),
    [{ text: "Storage" }],
    { maxMilestones: 4 },
  );
  assert.ok(bound.ok);
  const base = createDirectorSupervisorRecord(bound.value);
  const first = reduceDirectorSupervisor(base, {
    type: "decision_recorded",
    decision: {
      id: "d-1",
      ref: "1",
      kind: "plan_assessment",
      responses: ["approve"],
      createdAt: 2,
    },
    at: 2,
  });
  assert.ok(first.ok && first.changed);
  const second = reduceDirectorSupervisor(first.record, {
    type: "decision_recorded",
    decision: {
      id: "d-2",
      ref: "1",
      kind: "result_assessment",
      responses: ["accept"],
      createdAt: 3,
    },
    at: 3,
  });
  assert.equal(second.ok, false, "a second pending decision must be refused");
});

test("architecture guard: no Runtime replacement per revision", () => {
  // Exactly ONE construction site, inside the lazy accessor. A revision does
  // not recreate the runtime; only a session/branch/mode boundary disposes it.
  const constructions = [...INDEX.matchAll(/createDirectorSupervisorRuntime\(/g)];
  assert.equal(constructions.length, 1);
  assert.equal(ownerOf(INDEX, constructions[0].index ?? 0), "supervisorRuntimeFor");

  const runtimeSites = assignmentSites(INDEX, "directorSupervisorRuntime");
  const runtimeOwners = runtimeSites.map((offset) => ownerOf(INDEX, offset));
  assert.deepEqual(
    [...new Set(runtimeOwners)].sort(),
    ["disposeDirectorSupervisorRuntime", "supervisorRuntimeFor"],
    `unexpected runtime owner(s): ${runtimeOwners.join(", ")}`,
  );

  const disposeSites = [...INDEX.matchAll(/disposeDirectorSupervisorRuntime\(\)/g)];
  const disposeOwners = disposeSites.map((match) => ownerOf(INDEX, match.index ?? 0));
  assert.deepEqual(
    [...new Set(disposeOwners)].sort(),
    [
      "advanceDirectorRuntimeGeneration",
      "applyDirectorBranchEntry",
      "disposeDirectorSupervisorRuntime",
    ],
    `unexpected dispose caller(s): ${disposeOwners.join(", ")}`,
  );
});

test("architecture guard: no independent recovery driver", () => {
  // Host progression is the ONE Supervisor scheduler: one microtask drain,
  // and a signal during a tick is a recheck, not a second driver.
  const progressCalls = [...INDEX.matchAll(/directorProgressNext\(\)/g)];
  assert.equal(progressCalls.length, 2, "one declaration plus one scheduled call");
  const callOwners = progressCalls.map((match) => ownerOf(INDEX, match.index ?? 0));
  assert.deepEqual(callOwners.sort(), ["directorProgressNext", "scheduleDirectorProgress"]);

  // The legacy wake chain is fenced at its single entry, and the ONLY legal
  // Supervisor delivery is the committed decision effect.
  const wake = declarationBody(INDEX, "wakeDirectorWithDecision");
  const gate = wake.indexOf('directorEngineBound === "supervisor"');
  const send = wake.indexOf("coordinator.wake(");
  assert.ok(gate >= 0 && send > gate, "the Supervisor gate must precede the wake");
  const supervisorDeliveries = [...INDEX.matchAll(/supervisorDelivery:\s*true/g)];
  assert.equal(
    supervisorDeliveries.length,
    1,
    "only the committed delivery effect may bypass the Supervisor wake fence",
  );
  assert.equal(
    ownerOf(INDEX, supervisorDeliveries[0].index ?? 0),
    "supervisorRuntimeFor",
  );
});
