/**
 * Shell execution supervisor — pure ledger + REAL Windows/POSIX local
 * operations tests (recovery plan step 6).
 *
 * The supervised wrapper must preserve the base behavior exactly (same
 * rejections/messages) and attest ONLY what it observes. Automatic release
 * must be OFF unless a backend is explicitly proven; none is by default.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";

import {
  createShellExecSupervisor,
  type ShellExecRecord,
} from "./shell-exec-supervisor.ts";

const node = JSON.stringify(process.execPath);

type Ops = {
  exec: (
    command: string,
    cwd: string,
    options: unknown,
  ) => Promise<{ exitCode: number | null }>;
};

function base(): Ops {
  return createLocalBashOperations() as unknown as Ops;
}

test("S01: a settled run records the REAL exit; attestation is settled-exit", async () => {
  const sup = createShellExecSupervisor();
  const h = sup.begin({
    toolCallId: "tc-1",
    workspaceId: "C:/w",
    command: "node -e x",
  });
  const wrapped = h.operations(base());
  const outcome = await wrapped.exec(
    `${node} -e "process.exit(3)"`,
    process.cwd(),
    { onData: () => {} },
  );
  assert.equal(outcome.exitCode, 3);
  const record = sup.record(h.token) as ShellExecRecord;
  assert.equal(record.launched, true);
  assert.equal(record.settlement, "exit");
  assert.equal(record.exitCode, 3);
  assert.equal(record.attestation, "settled-exit");
});

test("S02: a signal already aborted BEFORE handoff is a positive not-launched refusal", async () => {
  const sup = createShellExecSupervisor();
  const h = sup.begin({
    toolCallId: "tc-2",
    workspaceId: "C:/w",
    command: "anything",
  });
  let baseCalled = false;
  const spy: Ops = {
    exec: async () => {
      baseCalled = true;
      return { exitCode: 0 };
    },
  };
  const wrapped = h.operations(spy);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () =>
      wrapped.exec("node -e 1", process.cwd(), {
        onData: () => {},
        signal: controller.signal,
      }),
    /aborted/,
  );
  assert.equal(baseCalled, false, "nothing reached the base operations");
  const record = sup.record(h.token) as ShellExecRecord;
  assert.equal(record.launched, false);
  assert.equal(record.attestation, "pre-spawn-refusal");
});

test(
  "S03: a real mid-flight abort rethrows the base shape and stays tree-UNPROVEN",
  { timeout: 30_000 },
  async () => {
    const sup = createShellExecSupervisor();
    const h = sup.begin({
      toolCallId: "tc-3",
      workspaceId: "C:/w",
      command: "long wait",
    });
    const wrapped = h.operations(base());
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 400);
    let error: Error | undefined;
    try {
      await wrapped.exec(
        `${node} -e "setTimeout(() => {}, 60000)"`,
        process.cwd(),
        { onData: () => {}, signal: controller.signal },
      );
    } catch (e) {
      error = e as Error;
    } finally {
      clearTimeout(timer);
    }
    assert.ok(error);
    assert.match(error.message, /aborted/i, "base rejection shape preserved");
    const record = sup.record(h.token) as ShellExecRecord;
    assert.equal(record.launched, true);
    assert.equal(record.settlement, "aborted");
    assert.equal(
      record.attestation,
      "aborted-tree-unproven",
      "a sent abort NEVER attests tree termination",
    );
  },
);

test("S04: automatic confirmation is OFF without a proven backend; bindings are per-call", async () => {
  const sup = createShellExecSupervisor();
  assert.deepEqual(sup.autoConfirmBackends(), []);
  // Two concurrent begins get distinct, execution-local handoffs.
  const a = sup.begin({ toolCallId: "a", workspaceId: "C:/w", command: "a" });
  const b = sup.begin({ toolCallId: "b", workspaceId: "C:/w", command: "b" });
  assert.notEqual(a.token, b.token);
  let aCalled = 0;
  let bCalled = 0;
  const spyA: Ops = {
    exec: async () => {
      aCalled += 1;
      return { exitCode: 0 };
    },
  };
  const spyB: Ops = {
    exec: async () => {
      bCalled += 1;
      return { exitCode: 0 };
    },
  };
  // No shared “last call” slot: each wrapper records to its OWN token even
  // when executed in interleaved order.
  const wa = a.operations(spyA);
  const wb = b.operations(spyB);
  await Promise.all([
    wa.exec("a", process.cwd(), {}),
    wb.exec("b", process.cwd(), {}),
  ]);
  assert.equal(aCalled, 1);
  assert.equal(bCalled, 1);
  assert.equal(sup.record(a.token)?.toolCallId, "a");
  assert.equal(sup.record(b.token)?.toolCallId, "b");
  assert.equal(sup.record(a.token)?.attestation, "settled-exit");
  assert.equal(sup.record(b.token)?.attestation, "settled-exit");
});
