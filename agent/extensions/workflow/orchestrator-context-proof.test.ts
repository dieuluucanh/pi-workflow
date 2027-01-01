/**
 * Narrow supported context proof (plan row 14).
 *
 * Public session APIs only: the exact kickoff entry must still be in the active
 * branch with no compaction/summary after it. A missing API, a missing entry or
 * a disqualifying entry is a typed refusal, never a guess. Usage is NOT part of
 * the proof: `stats().context` remains the single usage surface.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { wrapAgentSession } from "./in-process-child.ts";

function rawSession(
  branch: unknown[],
  options: { noManager?: boolean } = {},
) {
  return {
    subscribe: () => () => {},
    prompt: async () => {},
    followUp: async () => {},
    abort: async () => {},
    isStreaming: false,
    dispose: () => {},
    ...(options.noManager
      ? {}
      : { sessionManager: { getBranch: () => branch } }),
  };
}

test("unsupported without a public branch API", () => {
  const session = wrapAgentSession(
    rawSession([], { noManager: true }),
    "open/m",
    "s1",
  );
  assert.deepEqual(session.contextProof?.(), {
    proved: false,
    reason: "unsupported",
  });
});

test("no-kickoff before the first prompt is recorded", () => {
  const session = wrapAgentSession(
    rawSession([{ type: "message", message: { role: "user", content: "hi" } }]),
    "open/m",
    "s1",
  );
  assert.equal(session.contextProof?.().reason, "no-kickoff");
});

test("proved when the exact kickoff entry is in the branch", async () => {
  const branch = [
    {
      id: "e1",
      type: "message",
      message: { role: "user", content: "KICKOFF TEXT" },
    },
  ];
  const session = wrapAgentSession(rawSession(branch), "open/m", "s1");
  await session.prompt("KICKOFF TEXT");
  const proof = session.contextProof?.();
  assert.ok(proof);
  assert.equal(proof.proved, true);
  assert.equal(proof.reason, "ok");
  assert.equal(proof.branchLeafId, "e1");
  assert.equal(
    "contextUsage" in proof,
    false,
    "usage stays in stats().context",
  );
});

test("compaction after the kickoff is refused", async () => {
  const branch = [
    {
      id: "e1",
      type: "message",
      message: { role: "user", content: "KICKOFF TEXT" },
    },
    { id: "e2", type: "compaction" },
  ];
  const session = wrapAgentSession(rawSession(branch), "open/m", "s1");
  await session.prompt("KICKOFF TEXT");
  assert.equal(session.contextProof?.().reason, "compacted");
});

test("a removed kickoff or a reset branch is no-kickoff", async () => {
  const branch: unknown[] = [];
  const session = wrapAgentSession(rawSession(branch), "open/m", "s1");
  await session.prompt("KICKOFF TEXT");
  assert.equal(session.contextProof?.().reason, "no-kickoff");
  branch.push({
    type: "message",
    message: { role: "assistant", content: "other" },
  });
  assert.equal(session.contextProof?.().reason, "no-kickoff");
});

test("a disposed session cannot claim a proof", async () => {
  const branch = [
    {
      id: "e1",
      type: "message",
      message: { role: "user", content: "KICKOFF TEXT" },
    },
  ];
  const session = wrapAgentSession(rawSession(branch), "open/m", "s1");
  await session.prompt("KICKOFF TEXT");
  session.dispose();
  assert.deepEqual(session.contextProof?.(), {
    proved: false,
    reason: "unsupported",
  });
});
