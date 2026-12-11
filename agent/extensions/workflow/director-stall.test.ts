/**
 * Director stall recovery decision — pure matrix.
 *
 * A stall is never acceptance and never an unbounded replay: at most one
 * automatic retry per row, only after accepted nested progress and a verified
 * custody release. Every refusal is a truthful operator stop.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  decideDirectorStall,
  settlementHasAcceptedRows,
} from "./director-stall.ts";
import {
  DIRECTOR_PROTOCOL_VERSION,
  type DirectorChildSettlementRecord,
} from "./director-protocol.ts";

function report(rows: Array<{ ref: string; status: string }>): DirectorChildSettlementRecord {
  return {
    kind: "report",
    report: {
      version: DIRECTOR_PROTOCOL_VERSION,
      id: "r1",
      rootSessionId: "root",
      childKey: "child",
      role: "orchestrator",
      kind: "failed",
      summary: "incomplete",
      rows,
      createdAt: 1,
    },
  };
}

test("accepted nested work is the only progress signal", () => {
  assert.equal(settlementHasAcceptedRows(report([{ ref: "1", status: "accepted" }])), true);
  assert.equal(settlementHasAcceptedRows(report([{ ref: "1", status: "open" }])), false);
  assert.equal(settlementHasAcceptedRows(undefined), false);
  assert.equal(
    settlementHasAcceptedRows({ kind: "legacy", recordKind: "report", version: 1 }),
    false,
    "legacy history is never progress",
  );
});

test("progress + first unresolved + released custody + unused recovery retries", () => {
  const decision = decideDirectorStall({
    progress: true,
    recovered: false,
    firstUnresolved: true,
    custodyReleased: true,
    reason: "no activity for 20 minutes",
  });
  assert.equal(decision.action, "retry");
  assert.match(decision.reason, /automatic recovery is authorized/);
});

test("no accepted progress stops instead of replaying", () => {
  const decision = decideDirectorStall({
    progress: false,
    recovered: false,
    firstUnresolved: true,
    custodyReleased: true,
    reason: "no activity for 20 minutes",
  });
  assert.equal(decision.action, "stop");
  assert.match(decision.reason, /no accepted nested work/);
});

test("a second stall in the same row stops", () => {
  const decision = decideDirectorStall({
    progress: true,
    recovered: true,
    firstUnresolved: true,
    custodyReleased: true,
    reason: "no activity for 20 minutes",
  });
  assert.equal(decision.action, "stop");
  assert.match(decision.reason, /already used/);
});

test("an unverified custody release stops and names it", () => {
  const decision = decideDirectorStall({
    progress: true,
    recovered: false,
    firstUnresolved: true,
    custodyReleased: false,
    reason: "no activity",
    custodyText: "drain unconfirmed",
  });
  assert.equal(decision.action, "stop");
  assert.match(decision.reason, /custody release is unverified/);
  assert.match(decision.reason, /drain unconfirmed/);
});

test("a stalled row that is not first unresolved never resets another row", () => {
  const decision = decideDirectorStall({
    progress: true,
    recovered: false,
    firstUnresolved: false,
    custodyReleased: true,
    reason: "no activity",
  });
  assert.equal(decision.action, "stop");
  assert.match(decision.reason, /not the first unresolved row/);
});
