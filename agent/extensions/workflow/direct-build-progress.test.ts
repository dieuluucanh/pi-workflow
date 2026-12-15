/**
 * Direct Build progress evidence ledger — pure unit tests.
 *
 * Pins the decision that a boundary is productive only from independently
 * observed net-new facts, never from activity, counts, captions or churn.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { createProgressLedger } from "./direct-build-progress.ts";

test("progress: a fresh content state is meaningful; a repeated one is not", () => {
  const ledger = createProgressLedger();
  const first = ledger.observe({
    rowRef: "3",
    evidence: [{ kind: "content", key: "src/a.ts", state: "h1" }],
  });
  assert.equal(first.meaningful, true);
  assert.deepEqual(first.reasons, ["implementation"]);

  const again = ledger.observe({
    rowRef: "3",
    evidence: [{ kind: "content", key: "src/a.ts", state: "h1" }],
  });
  assert.equal(again.meaningful, false);
  assert.deepEqual(again.repeated, ["content:src/a.ts"]);

  const changed = ledger.observe({
    rowRef: "3",
    evidence: [{ kind: "content", key: "src/a.ts", state: "h2" }],
  });
  assert.equal(changed.meaningful, true);
});

test("progress: A/B/A oscillation and a revert are not net-new work", () => {
  const ledger = createProgressLedger();
  const observe = (state: string) =>
    ledger.observe({
      rowRef: "3",
      evidence: [{ kind: "content", key: "src/a.ts", state }],
    });
  assert.equal(observe("A").meaningful, true);
  assert.equal(observe("B").meaningful, true);
  assert.equal(observe("A").meaningful, false, "returning to A is not progress");
  assert.equal(observe("B").meaningful, false, "B was already seen");
});

test("progress: unchanged green checks do not renew; a changed outcome does", () => {
  const ledger = createProgressLedger();
  const check = (state: string, inputRevision: string) =>
    ledger.observe({
      rowRef: "3",
      evidence: [
        { kind: "check", key: "npm test", state, inputRevision },
      ],
    });
  assert.equal(check("pass", "r1").meaningful, true);
  assert.equal(
    check("pass", "r1").meaningful,
    false,
    "same green is repeated",
  );
  assert.equal(
    check("fail:1", "r1").meaningful,
    true,
    "new failure is diagnosis",
  );
  assert.equal(
    check("pass", "r2").meaningful,
    true,
    "repair verified after a new revision",
  );
});

test("progress: a real content change makes a rerun of the same check fresh", () => {
  const ledger = createProgressLedger();
  ledger.observe({
    rowRef: "3",
    evidence: [{ kind: "check", key: "npm test", state: "pass", inputRevision: "r1" }],
  });
  ledger.observe({
    rowRef: "3",
    evidence: [{ kind: "content", key: "src/a.ts", state: "h2" }],
  });
  const rerun = ledger.observe({
    rowRef: "3",
    evidence: [{ kind: "check", key: "npm test", state: "pass", inputRevision: "r2" }],
  });
  assert.equal(rerun.meaningful, true);
});

test("progress: no arbitrary per-path content-state cap across boundaries", () => {
  const ledger = createProgressLedger();
  for (let i = 0; i < 12; i += 1) {
    const record = ledger.observe({
      rowRef: "3",
      evidence: [{ kind: "content", key: "src/a.ts", state: `h${i}` }],
    });
    assert.equal(record.meaningful, true, `edit ${i}`);
    assert.deepEqual(record.reasons, ["implementation"]);
  }
});

test("progress: same exit code with different output is new diagnosis; unchanged output is repeated", () => {
  const ledger = createProgressLedger();
  const run = (outcomeDigest: string) =>
    ledger.observe({
      rowRef: "3",
      evidence: [
        { kind: "check", key: "npm test", state: "fail:1", outcomeDigest, inputRevision: "r1" },
      ],
    });
  assert.equal(run("d1").meaningful, true);
  assert.equal(run("d1").meaningful, false, "unchanged diagnostic output is repeated");
  assert.equal(run("d2").meaningful, true, "different output with the same exit is new diagnosis");
});

test("progress: the same pass at the same revision is repeated; docs are documentation not implementation", () => {
  const ledger = createProgressLedger();
  const pass = (inputRevision: string) =>
    ledger.observe({
      rowRef: "3",
      evidence: [{ kind: "check", key: "npm test", state: "pass", inputRevision }],
    });
  assert.equal(pass("r1").meaningful, true);
  assert.equal(pass("r1").meaningful, false);
  const docs = ledger.observe({
    rowRef: "3",
    evidence: [{ kind: "documentation", key: "docs/notes.md", state: "h1" }],
  });
  assert.deepEqual(docs.reasons, ["documentation"]);
});

test("progress: two rows editing the same path both earn implementation; 10 rows same check pass", () => {
  const ledger = createProgressLedger();
  for (const row of ["1", "2"]) {
    const record = ledger.observe({
      rowRef: row,
      evidence: [{ kind: "content", key: "src/a.ts", state: `h-${row}` }],
    });
    assert.equal(record.meaningful, true, `row ${row} edit`);
    assert.deepEqual(record.reasons, ["implementation"]);
  }
  for (let row = 1; row <= 10; row += 1) {
    const record = ledger.observe({
      rowRef: String(row),
      evidence: [{ kind: "check", key: "npm test", state: "pass", inputRevision: "r1" }],
    });
    assert.equal(record.meaningful, true, `row ${row} check`);
    assert.deepEqual(record.reasons, ["verification"]);
  }
});

test("progress: only a newly accepted stable row id is row completion", () => {
  const ledger = createProgressLedger();
  const record = ledger.observe({ rowRef: "3", completedIds: ["3"] });
  assert.equal(record.meaningful, true);
  assert.deepEqual(record.reasons, ["row-completed"]);
});

test("progress: read-only discovery is bounded and deduplicated", () => {
  const ledger = createProgressLedger({ maxDiscoveryPerRow: 2 });
  const read = (key: string) =>
    ledger.observe({
      rowRef: "3",
      evidence: [{ kind: "discovery", key, state: "d" }],
    });
  assert.equal(read("a.ts").meaningful, true);
  assert.equal(read("a.ts").meaningful, false, "the same read is not new");
  assert.equal(read("b.ts").meaningful, true);
  assert.equal(read("c.ts").meaningful, false, "the allowance is finite");
});

test("progress: blocked and unknown facts never become progress", () => {
  const ledger = createProgressLedger();
  const record = ledger.observe({
    rowRef: "3",
    blocked: ["write:error"],
    unknown: ["missing-exit-status"],
  });
  assert.equal(record.meaningful, false);
  assert.deepEqual(record.blocked, ["write:error"]);
  assert.deepEqual(record.unknown, ["missing-exit-status"]);
});

test("progress: a new row starts a fresh bounded history", () => {
  const ledger = createProgressLedger();
  ledger.observe({
    rowRef: "3",
    evidence: [{ kind: "content", key: "src/a.ts", state: "h1" }],
  });
  ledger.observe({ rowRef: "4" });
  const inRow4 = ledger.observe({
    rowRef: "4",
    evidence: [{ kind: "content", key: "src/a.ts", state: "h1" }],
  });
  assert.equal(inRow4.meaningful, true);
  assert.equal(inRow4.rowRef, "4");
});

test("progress: memory stays bounded across many facts", () => {
  const ledger = createProgressLedger({
    maxIdentities: 4,
    maxPaths: 2,
    pathHistory: 3,
  });
  for (let i = 0; i < 20; i += 1) {
    ledger.observe({
      rowRef: "3",
      evidence: [
        { kind: "content", key: `src/${i}.ts`, state: `h${i}` },
        { kind: "diagnosis", key: "type", state: `d${i}` },
      ],
    });
  }
  const snapshot = ledger.snapshot();
  assert.ok(snapshot.accepted <= 4, "identity memory is bounded");
  assert.ok(snapshot.paths <= 2, "path memory is bounded");
});
