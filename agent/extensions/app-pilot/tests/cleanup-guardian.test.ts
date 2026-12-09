import { test } from "node:test";
import assert from "node:assert/strict";
import { CleanupGuardian, stopWorkerSafely, type HeldInput } from "../cleanup-guardian.ts";

const identity = { owner: "owner-a", session: "session-a", generation: 1 };
class FakeAdapter {
  released: HeldInput[][] = []; terminated = 0; releaseOk = true; wait?: Promise<void>;
  async release(inputs: readonly HeldInput[]) { this.released.push([...inputs]); if (this.wait) await this.wait; return this.releaseOk; }
  async terminateWorker() { this.terminated++; }
}
const input = (kind: HeldInput["kind"], code: string): HeldInput => ({ kind, code });

test("independent guardian releases confirmed key/button holds after worker death, including drag and chord prefixes", async () => {
  for (const holds of [[input("key", "CTRL")], [input("button", "LEFT")], [input("button", "LEFT"), input("key", "SHIFT")]]) {
    const adapter = new FakeAdapter(); const g = new CleanupGuardian(identity, adapter);
    for (const held of holds) g.acknowledge(identity, held, true);
    const result = await stopWorkerSafely(g, "worker-death");
    assert.equal(result.clean, true); assert.deepEqual(adapter.released[0], holds); assert.equal(adapter.terminated, 1);
  }
});

test("partial delivery cleans only confirmed prefix; pre-response crash is uncertain and never guesses", async () => {
  const adapter = new FakeAdapter(); const g = new CleanupGuardian(identity, adapter);
  g.acknowledge(identity, input("key", "CTRL"), true);
  const partial = await g.cleanup(identity, "partial");
  assert.equal(partial.clean, true); assert.deepEqual(adapter.released[0], [input("key", "CTRL")]);
  const adapter2 = new FakeAdapter(); const crashed = new CleanupGuardian(identity, adapter2);
  crashed.markDeliveryUncertain(identity);
  const uncertain = await crashed.cleanup(identity, "worker-death");
  assert.equal(uncertain.code, "INPUT_DELIVERY_UNCERTAIN_MANUAL_RECOVERY"); assert.deepEqual(adapter2.released, []);
});

test("cancellation, timeout, duplicate cleanup, stale response, startup/loss, baseline and bounded shutdown fail closed", async () => {
  const baselineGuardian = new CleanupGuardian(identity, new FakeAdapter(), [input("key", "SHIFT")]);
  assert.throws(() => baselineGuardian.acknowledge(identity, input("key", "SHIFT"), true), /BASELINE_INPUT_CONFLICT/);
  const adapter = new FakeAdapter(); const g = new CleanupGuardian(identity, adapter);
  assert.throws(() => g.acknowledge({ ...identity, generation: 2 }, input("key", "A"), true), /STALE_GUARDIAN_GENERATION/);
  g.acknowledge(identity, input("key", "A"), true);
  const [a, b] = await Promise.all([g.cleanup(identity, "cancel"), g.cleanup(identity, "timeout")]);
  assert.deepEqual(a, b); assert.equal(adapter.terminated, 1); assert.equal(adapter.released.length, 1);
  assert.throws(() => g.acknowledge(identity, input("key", "B"), true), /GUARDIAN_NOT_READY/);
  const lost = new CleanupGuardian(identity, new FakeAdapter()); lost.ownerLost(); assert.equal(lost.ready, false);
  assert.throws(() => new CleanupGuardian(identity, adapter, Array(17).fill(input("key", "A"))), /BASELINE_INPUT_LIMIT/);
  await assert.rejects(stopWorkerSafely(new CleanupGuardian(identity, adapter), "owner-death", 6000), /GUARDIAN_DEADLINE_LIMIT/);
});

test("guardian acknowledgement timeout reports manual recovery, never claims cleanup", async () => {
  const adapter = new FakeAdapter(); let finish!: () => void;
  adapter.wait = new Promise<void>(resolve => { finish = resolve; });
  const g = new CleanupGuardian(identity, adapter); g.acknowledge(identity, input("button", "LEFT"), true);
  const result = await stopWorkerSafely(g, "timeout", 5);
  assert.equal(result.code, "GUARDIAN_ACK_TIMEOUT_MANUAL_RECOVERY"); finish();
  await new Promise(resolve => setTimeout(resolve, 0)); assert.equal(adapter.terminated, 1);
});
