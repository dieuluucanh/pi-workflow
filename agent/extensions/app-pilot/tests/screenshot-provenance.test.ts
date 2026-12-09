import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ScreenshotProvenanceLedger } from "../screenshot-provenance.ts";

function png(width = 2, height = 2): string {
  const bytes = Buffer.alloc(24);
  Buffer.from("89504e470d0a1a0a", "hex").copy(bytes, 0);
  bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20);
  return bytes.toString("base64");
}
const owner = "task-a", session = "session-a", provider = "provider-a", model = "vision-a";

test("provenance is hash-only durable and requires a live exact owner/session/model for projection", () => {
  const ledger = new ScreenshotProvenanceLedger(), encoded = png(), entries: unknown[] = [];
  const record = ledger.record(encoded, owner, session, provider, model, "retention-disclosure-v1", (_type, data) => entries.push({ type: "custom", customType: "app-pilot-screenshot-v1", data }));
  assert.equal(entries.length, 1); assert.equal(record.sha256.length, 64); assert.equal(JSON.stringify(entries).includes(encoded), false);
  const image = { type: "image", data: encoded, mimeType: "image/png" };
  const text = { type: "text", text: "tool-result text" };
  const tool = { role: "toolResult", toolCallId: "call-1", toolName: "app_pilot_capture", content: [text, image], details: { safe: true } };
  const projected = ledger.guard([tool], owner, session, provider, model, () => true);
  assert.deepEqual((projected[0] as any).content, [text, image]);
  ledger.revoke();
  const suppressed = ledger.guard([tool], owner, session, provider, model, () => false)[0] as any;
  assert.deepEqual(suppressed.content[0], text); assert.match(suppressed.content[1].text, /withheld 1 screenshot/); assert.deepEqual(suppressed.details, tool.details); assert.equal(suppressed.toolCallId, "call-1");
  const restored = new ScreenshotProvenanceLedger(); restored.restore(entries);
  const restoredResult = restored.guard([tool], owner, session, provider, model, () => true)[0] as any;
  assert.equal(restoredResult.content.some((part: any) => part.type === "image"), false, "restore never restores live disclosure authority");
});

test("failed provenance persistence does not authorize or retain an in-memory disclosure record", () => {
  const ledger = new ScreenshotProvenanceLedger(), encoded = png();
  assert.throws(() => ledger.record(encoded, owner, session, provider, model, "terms-v1", () => { throw new Error("persistence failed"); }), /persistence failed/);
  assert.equal(ledger.provenanceFor(createHashHex(encoded)), undefined);
  assert.equal(ledger.recordsFor(session).length, 0);
});
function createHashHex(encoded: string): string { return createHash("sha256").update(Buffer.from(encoded, "base64")).digest("hex"); }

test("provider/model/session mismatch, immutable same-byte captures, malformed and oversized images fail closed", () => {
  const ledger = new ScreenshotProvenanceLedger(), encoded = png();
  ledger.record(encoded, owner, session, provider, model, "terms-v1");
  const tool = { role: "toolResult", content: [{ type: "image", data: encoded, mimeType: "image/png" }] };
  for (const [sid, prov, mid] of [[session, provider, "other-model"], ["other-session", provider, model], [session, "other-provider", model]]) {
    const result = ledger.guard([tool], owner, sid, prov, mid, () => true)[0] as any;
    assert.equal(result.content.some((part: any) => part.type === "image"), false);
  }
  const distinctOwner = ledger.record(encoded, "other-owner", session, provider, model, "terms-v1");
  assert.notEqual(distinctOwner.captureId, ledger.recordsFor(session)[0]!.captureId, "identical redacted pixel bytes retain immutable per-capture identities");
  assert.throws(() => ledger.record("not-base64!!", owner, session, provider, model, "terms-v1"));
  assert.throws(() => ledger.record(png(10001, 2), owner, session, provider, model, "terms-v1"), /dimensions/);
  assert.throws(() => ledger.record("A".repeat(6 * 1024 * 1024 + 4), owner, session, provider, model, "terms-v1"), /malformed or oversized/);
  const payload = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${encoded}` } }, { type: "text", text: "keep me" }] }], tools: [] };
  const guarded = ledger.guardPayload(payload, owner, session, provider, model, () => false);
  assert.match(JSON.stringify(guarded), /screenshot withheld/); assert.match(JSON.stringify(guarded), /keep me/); assert.doesNotMatch(JSON.stringify(guarded), new RegExp(encoded));
});

test("unknown image blocks remain untouched and owned image removal preserves call/result pairing and text", () => {
  const ledger = new ScreenshotProvenanceLedger(), owned = png(), foreign = png(3, 2);
  ledger.record(owned, owner, session, provider, model, "terms-v1");
  const messages = [
    { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "app_pilot_capture", arguments: {} }] },
    { role: "toolResult", toolCallId: "call-1", toolName: "app_pilot_capture", content: [{ type: "text", text: "capture text" }, { type: "image", data: owned, mimeType: "image/png" }] },
    { role: "user", content: [{ type: "image", data: foreign, mimeType: "image/png" }] },
  ];
  const projected = ledger.guard(messages, owner, "different-session", provider, model, () => false);
  assert.equal((projected[0] as any).content[0].id, "call-1");
  const result = (projected[1] as any);
  assert.equal(result.toolCallId, "call-1"); assert.equal(result.content[0].text, "capture text"); assert.match(result.content[1].text, /withheld/);
  assert.deepEqual((projected[2] as any).content[0], { type: "image", data: foreign, mimeType: "image/png" });
});
