/**
 * Shell Guarantee V2 — durable hazard resolution & restore safety (step 4).
 *
 * Stale snapshots cannot resurrect resolved hazards; stale resolutions
 * cannot clear newer hazards; typed single-use host evidence is the only
 * model-invisible path to retire one; and capacity overflow retains a
 * conservative block instead of silently dropping ownership.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  createShellGuardRecovery,
  OVERFLOW_RESTRICTION_ID,
  type ShellHazardEvidence,
} from "./shell-guard.ts";
import { createShellGuardRuntime } from "./shell-guard-runtime.ts";
import {
  loadShellHazardResolutions,
  saveShellHazardResolutions,
  shellHazardResolutionsPath,
} from "./shell-guard-config.ts";

const WS = "C:/fixtures/durable-ws";

function makeRuntime() {
  let clock = 1_766_716_800_000;
  const runtime = createShellGuardRuntime({
    limits: () => ({ defaultTimeoutSeconds: 120, maxTimeoutSeconds: 900 }),
    workspaceId: () => WS,
    now: () => clock,
  });
  return {
    runtime,
    advance: (ms: number) => {
      clock += ms;
    },
    cancel(toolCallId: string, command = "npm test") {
      runtime.prepare(
        { toolName: "bash", toolCallId, input: { command, timeout: 300 } },
        { workspaceId: WS },
      );
      runtime.observeResult({
        toolName: "bash",
        toolCallId,
        input: { command },
        isError: true,
        aborted: true,
        durationMs: 1000,
        content: [{ type: "text", text: "Command aborted" }],
      });
    },
  };
}

function supervisorProof(hazardId: string, nonce: string): ShellHazardEvidence {
  return {
    kind: "supervisor-proof",
    hazardId,
    workspaceId: WS,
    at: 1_766_716_900_000,
    nonce,
    supervisorRef: `sup-${hazardId}`,
  };
}

test("D01: a resolved hazard never resurrects from a stale pre-resolution snapshot", () => {
  const h = makeRuntime();
  h.cancel("inv-a");
  assert.equal(h.runtime.restrictions().length, 1);
  const stale = h.runtime.exportState(WS, 1);
  // Resolve it with typed supervisor evidence.
  const ok = h.runtime.resolveHazardWithEvidence(supervisorProof("r1", "n-1"));
  assert.equal(ok.ok, true);
  assert.equal(h.runtime.restrictions().length, 0);
  // Replaying the STALE snapshot (as a rewind or re-adopt would) cannot
  // bring the retired hazard back: its exact identity is durably resolved.
  h.runtime.restoreState(stale, WS);
  assert.equal(h.runtime.restrictions().length, 0);
});

test("D02: stale resolutions never clear a NEWER hazard; ids are never reused", () => {
  const h = makeRuntime();
  h.cancel("inv-a");
  h.runtime.resolveHazardWithEvidence(supervisorProof("r1", "n-1"));
  const resolved = h.runtime.exportState(WS, 2);
  // A fresh cancellation gets a NEW unique id (watermark past r1).
  h.cancel("inv-b");
  const hazards = h.runtime.restrictions();
  assert.equal(hazards.length, 1);
  assert.notEqual(hazards[0]!.id, "r1");
  assert.equal(hazards[0]!.invocationId, "inv-b");
  // Replaying the resolution-bearing snapshot keeps the new hazard enforced.
  h.runtime.restoreState(resolved, WS);
  assert.equal(h.runtime.restrictions().length, 1);
  assert.equal(h.runtime.restrictions()[0]!.invocationId, "inv-b");
  // And a fresh runtime fed only that snapshot mints ids past the watermark.
  const fresh = makeRuntime();
  fresh.runtime.restoreState(resolved, WS);
  fresh.cancel("inv-c");
  const newIds = fresh.runtime.restrictions().map((r) => r.id);
  assert.ok(!newIds.includes("r1"), "r1 was resolved; it must never be re-minted");
});

test("D03: typed evidence is single-use, scoped and kind-checked", () => {
  const h = makeRuntime();
  h.cancel("inv-a");
  // Wrong workspace is refused and the hazard stays.
  const wrongWs = h.runtime.resolveHazardWithEvidence({
    ...supervisorProof("r1", "n-ws"),
    workspaceId: "C:/other",
  });
  assert.equal(wrongWs.ok, false);
  assert.match(String(wrongWs.reason), /workspace/);
  // Supervisor proof must carry its ownership reference.
  const noRef = h.runtime.resolveHazardWithEvidence({
    kind: "supervisor-proof",
    hazardId: "r1",
    workspaceId: WS,
    at: 1,
    nonce: "n-noref",
  });
  assert.equal(noRef.ok, false);
  // Operator confirmation needs a trusted identity.
  const anonOperator = h.runtime.resolveHazardWithEvidence({
    kind: "operator-confirmation",
    hazardId: "r1",
    workspaceId: WS,
    at: 1,
    nonce: "n-anon",
  });
  assert.equal(anonOperator.ok, false);
  // A valid proof retires it…
  assert.equal(h.runtime.resolveHazardWithEvidence(supervisorProof("r1", "n-ok")).ok, true);
  // …and replaying the same nonce can never mint a second retirement.
  h.cancel("inv-z");
  // (new hazard has a fresh id; prove the nonce itself is consumed even for
  // a hypothetical id)
  const replay = h.runtime.resolveHazardWithEvidence(supervisorProof("r1", "n-ok"));
  assert.equal(replay.ok, false);
  assert.equal(h.runtime.restrictions().length, 1, "the new hazard is untouched");
});

test("D04: legacy v2 records still restore; foreign/unknown versions are ignored", () => {
  const v2 = {
    version: 2,
    workspaceId: WS,
    restrictions: [
      {
        id: "r7",
        provenance: "legacy-unknown",
        reason: "legacy quarantine",
        scope: "capability",
        workspaceId: WS,
        at: 5,
      },
    ],
    operations: [],
    savedAt: 5,
  };
  const h = makeRuntime();
  h.runtime.restoreState(v2, WS);
  assert.equal(h.runtime.restrictions().length, 1);
  const foreign = { ...v2, workspaceId: "C:/elsewhere" };
  h.runtime.restoreState(foreign, WS);
  assert.equal(h.runtime.restrictions().length, 1);
  // A version this build cannot interpret is ignored (never a grant, never
  // a crash).
  h.runtime.restoreState({ version: 99, workspaceId: WS }, WS);
  assert.equal(h.runtime.restrictions().length, 1);
});

test("D05: capacity overflow retains a conservative block, never silent loss", () => {
  const guard = createShellGuardRecovery();
  for (let i = 0; i < 70; i += 1) {
    guard.addRestriction({
      provenance: "unconfirmed-cleanup",
      reason: `unconfirmed cleanup ${i}`,
      scope: "workspace",
      workspaceId: WS,
      invocationId: `inv-${i}`,
      origin: "observed",
    });
  }
  const all = guard.restrictions();
  assert.ok(all.length <= 64);
  assert.ok(
    all.some((r) => r.id === OVERFLOW_RESTRICTION_ID),
    "an overflow block is retained while records were evicted",
  );
  // The retained overflow still blocks mutating work.
  assert.ok(
    guard.restrictionFor({ workspaceId: WS, mutating: true }),
    "overflow keeps conflicting work blocked",
  );
});

test("D06: durable resolution store is additive, atomic and torn-write tolerant", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sg-res-"));
  try {
    const h = makeRuntime();
    h.cancel("inv-a");
    h.runtime.resolveHazardWithEvidence(supervisorProof("r1", "n-1"));
    const first = saveShellHazardResolutions(dir, WS, h.runtime.resolutions());
    assert.equal(first.ok, true);
    const fp = shellHazardResolutionsPath(dir);
    assert.ok(fs.existsSync(fp));
    // A second durable change rotates the previous good copy into .bak.
    h.cancel("inv-b");
    h.runtime.resolveHazardWithEvidence(supervisorProof("r2", "n-2"));
    const second = saveShellHazardResolutions(dir, WS, h.runtime.resolutions());
    assert.equal(second.ok, true);
    assert.ok(fs.existsSync(`${fp}.bak`), "the previous good copy is kept as .bak");

    // A torn main file reconciles from the backup (which holds at least r1).
    fs.writeFileSync(fp, "{\"version\": 1, \"workspa", "utf8");
    const reconciled = loadShellHazardResolutions(dir);
    assert.ok(reconciled.workspaces[WS]?.some((r) => r.hazardId === "r1"));
    // Both copies unreadable: store starts EMPTY — never a grant, hazards
    // stay enforced.
    fs.writeFileSync(`${fp}.bak`, "", "utf8");
    fs.writeFileSync(fp, "garbage", "utf8");
    const none = loadShellHazardResolutions(dir);
    assert.equal(Object.keys(none.workspaces).length, 0);

    // A fresh runtime + durable store refuses the stale snapshot even when
    // the snapshot itself carries no resolution records at all.
    const stale = {
      version: 2,
      workspaceId: WS,
      restrictions: [
        {
          id: "r1",
          provenance: "unconfirmed-cleanup",
          reason: "unconfirmed cleanup after user-cancelled",
          scope: "workspace",
          workspaceId: WS,
          invocationId: "inv-a",
          at: 1,
        },
      ],
      operations: [],
      savedAt: 1,
    };
    const fresh = makeRuntime();
    fresh.runtime.adoptResolutions(reconciled.workspaces[WS]);
    fresh.runtime.restoreState(stale, WS);
    assert.equal(fresh.runtime.restrictions().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("D07: a live hazard survives a rewind that replays an older snapshot", () => {
  const h = makeRuntime();
  // Old snapshot (no hazards) == the branch point we will rewind to.
  const oldSnapshot = h.runtime.exportState(WS, 1);
  // Live hazard created after the branch point.
  h.cancel("inv-live");
  h.runtime.restoreState(oldSnapshot, WS); // rewind replay
  assert.equal(h.runtime.restrictions().length, 1);
  assert.equal(h.runtime.restrictions()[0]!.invocationId, "inv-live");
});
