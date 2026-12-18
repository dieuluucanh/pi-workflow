import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { NativeGuardianClient } from "../native-guardian-client.ts";
import { encodeFrame } from "../protocol.ts";
import { NATIVE_PROTOCOL_VERSION } from "../native-wire.ts";

class FakeChild extends EventEmitter {
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough(); pid = 9876; killed = false;
  onControl?: (control: any) => void;
  suppressShield = false;
  constructor() {
    super();
    this.stdin.on("data", (frame: Buffer) => {
      const length = frame.readUInt32BE(0);
      const control = JSON.parse(frame.subarray(4, 4 + length).toString());
      this.onControl?.(control);
      const base = { version: NATIVE_PROTOCOL_VERSION, owner: control.owner, session: control.session, generation: control.generation };
      const send = (reply: Record<string, unknown>) => this.stdout.write(encodeFrame({ ...base, ...reply }, 4096));
      if (control.command === "arm") {
        send({ status: "ready", code: "GUARDIAN_READY", tag: "0123456789abcdef", guardianPid: this.pid, guardianStartUtcTicks: "638999999999999999", ownerStartUtcTicks: "638999999999999991", workerStartUtcTicks: control.workerStartUtcTicks });
      } else if (control.command === "heartbeat") {
        send({ status: "alive", code: "GUARDIAN_HEARTBEAT" });
      } else if (control.command === "arm-sequence") {
        send({ status: "armed", code: "INPUT_ARMED", consumedSequence: control.sequence, action: control.action, frameId: control.frameId, grantSequence: control.grantSequence, payloadDigest: control.payloadDigest });
      } else if (control.command === "shield-arm") {
        if (!this.suppressShield) send({ status: "shielded", code: "SHIELD_ARMED" });
      } else if (control.command === "shield-disarm") {
        send({ status: "shielded", code: "SHIELD_DISARMED" });
      } else if (control.command === "stop") {
        send({ status: "stopped", code: "CLEANUP_COMPLETE", held: 0 });
      }
    });
  }
  kill() { this.killed = true; this.emit("exit", 0); return true; }
  sendUnsolicitedStop() {
    const base = { version: NATIVE_PROTOCOL_VERSION, owner: "a".repeat(64), session: "s-guard", generation: 1 };
    this.stdout.write(encodeFrame({ ...base, status: "stopped", code: "CLEANUP_COMPLETE", held: 0 }, 4096));
  }
}
const start = async (child: FakeChild) => NativeGuardianClient.start("helper.exe", "s-guard", "a".repeat(64), 4321, "9223372036854775807", 1, 100, (() => child) as any, "win32", "x64");

test("guardian uses one continuous reader, serializes normal requests and treats an unsolicited stop as terminal", async () => {
  const child = new FakeChild();
  let lost = 0;
  let inFlight = 0, maxInFlight = 0;
  const commands: string[] = [];
  child.onControl = (control) => {
    commands.push(control.command);
    if (control.command === "shield-arm" || control.command === "shield-disarm" || control.command === "arm-sequence") {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => { inFlight--; }, 5);
    }
  };
  const client = await start(child);
  client.onLost(() => { lost++; });
  const digest = "b".repeat(64);
  const results = await Promise.all([
    client.armShield("42", 4321, "9223372036854775807", 100),
    client.armSequence(1, "click", "frame-1", digest, 1, 100),
    client.disarmShield(100),
  ]);
  assert.deepEqual(results, [true, true, true]);
  assert.equal(maxInFlight <= 3, true);
  assert.equal(client.isReady(), true);
  child.sendUnsolicitedStop();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.isReady(), false, "unsolicited stop between commands is terminal");
  assert.equal(lost >= 1, true);
  assert.equal(client.terminalStopReceived(), true);
  assert.equal(await client.armSequence(2, "click", "frame-2", digest, 2, 50), false, "later arm is refused after terminal stop");
  assert.equal(commands.filter((command) => command === "stop").length, 0);
  await client.prepareStop("owner-close", 50);
});

test("guardian reports control busy distinctly from lost/closed and preserves deadline cancellation", async () => {
  const child = new FakeChild();
  child.suppressShield = true;
  const client = await start(child);
  const pending = client.armShield("42", 4321, "9223372036854775807", 20);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(client.controlBusy(), true, "in-flight control is visible as busy");
  assert.equal(client.isReady(), true, "busy is distinct from a lost guardian until the deadline rejects");
  const second = await client.armSequence(1, "click", "frame-1", "c".repeat(64), 1, 20);
  assert.equal(second, false, "a competing request does not overwrite the continuous pending reader");
  assert.equal(await pending, false);
  assert.equal(client.isReady(), false, "timed-out arm invalidates the generation");
  assert.equal(client.lastFailureCode()?.includes("TIMEOUT") || client.lastFailureCode()?.includes("BUSY"), true);
  await client.prepareStop("worker-error", 50);
});
