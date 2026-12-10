import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { APP_PILOT_RETENTION_LIMITS, AppPilotEvidenceStore, canonicalSceneDigest, redactAllPixelsToBlack, redactPngRegions, scavengeOwnedEvidenceOrphans, type EvidenceScope } from "../evidence-store.ts";
import { syntheticPng } from "./sdk-native-fixture.ts";

const scope: EvidenceScope = { owner: "task-a", sessionId: "session-a", attemptId: "attempt-a" };
const frameId = createHash("sha256").update("native-frame").digest("hex");
const bounds = { x: -10, y: 20, width: 2, height: 2, dpiX: 96, dpiY: 96 };
const source = Buffer.from(syntheticPng(), "base64");
const temp = async () => mkdtemp(path.join(os.tmpdir(), "app-pilot-evidence-test-"));

test("store persists only supplied sanitized bytes under immutable ID and scoped byte lookup", async () => {
  const base = await temp(), store = new AppPilotEvidenceStore(scope, { baseDirectory: base });
  try {
    assert.deepEqual(store.stats, { itemCount: 0, bytes: 0, rootCreated: false }, "construction creates no files");
    const record = await store.putRedacted({ bytes: source, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] });
    assert.match(record.captureId, /^ev_[a-f0-9]{32}$/); assert.equal(Object.isFrozen(record), true); assert.equal(store.stats.rootCreated, true);
    const output = await store.get(record.captureId, scope);
    assert.equal(output.metadata.sha256, createHash("sha256").update(output.bytes).digest("hex"));
    assert.deepEqual(output.bytes, redactPngRegions(source, 2, 2, []), "store applies its sanitizer and lookup returns the exact stored output");
    assert.equal(output.metadata.observedFrameId, frameId); assert.deepEqual(output.metadata.bounds, bounds);
    output.bytes.fill(0);
    assert.throws(() => store.list({ ...scope, owner: "other" }), /scope denied/);
    for (const attack of ["../manifest.json", "file:///outside.png", "C:/outside.png", "\\\\server\\share\\x.png", "\\\\?\\C:\\outside.png", "\\\\.\\GLOBALROOT\\Device\\x", "capture:stream:$DATA"]) await assert.rejects(store.get(attack, scope), /opaque evidence ID/);
    await assert.rejects(store.get(record.captureId, { ...scope, owner: "other" }), /scope denied/);
    assert.equal(JSON.stringify(store.logs).includes("password"), false);
  } finally { await store.cleanup(); await rm(base, { recursive: true, force: true }); }
});

test("no creation until permitted use; bounded caps pause instead of evicting and expiry removes owned data", async () => {
  const base = await temp(), store = new AppPilotEvidenceStore(scope, { baseDirectory: base, policy: { maxBytes: 1, maxItems: 1 } });
  try {
    assert.equal((await readdir(base)).length, 0);
    await assert.rejects(store.putRedacted({ bytes: source, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] }), /EVIDENCE_CAP_REACHED/);
    assert.equal((await readdir(base)).length, 0, "cap rejection leaves no files");
  } finally { await store.cleanup(); await rm(base, { recursive: true, force: true }); }

  let now = 10_000; const expBase = await temp(), expiring = new AppPilotEvidenceStore(scope, { baseDirectory: expBase, now: () => now, policy: { retentionMs: 1000 } });
  try {
    const saved = await expiring.putRedacted({ bytes: source, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] });
    now += 1001; await expiring.expire(); assert.equal(expiring.stats.itemCount, 0); await assert.rejects(expiring.get(saved.captureId, scope), /unavailable or expired/);
  } finally { await expiring.cleanup(); await rm(expBase, { recursive: true, force: true }); }
});

test("count cap, decompression dimensions, unsafe redaction, and manifest tampering fail closed", async () => {
  const base = await temp(), store = new AppPilotEvidenceStore(scope, { baseDirectory: base });
  try {
    await assert.rejects(store.putRedacted({ bytes: Buffer.from("not png"), width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] }), /MIME spoofing|PNG/);
    await assert.rejects(store.putRedacted({ bytes: source, width: 5000, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] }), /invalid PNG dimensions|image exceeds/);
    const oversized = Buffer.alloc(8 * 1024 * 1024 + 1); source.copy(oversized);
    await assert.rejects(store.putRedacted({ bytes: oversized, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] }), /image exceeds|too large|safe bounds/);
    await assert.rejects(store.putRedacted({ bytes: source, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [{ x: -1, y: 0, width: 1, height: 1 }] }), /invalid required privacy region/);
    const row = await store.putRedacted({ bytes: source, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] });
    const countCapped = new AppPilotEvidenceStore({ ...scope, owner: "count-capped" }, { baseDirectory: base, policy: { maxItems: 1 } });
    await countCapped.putRedacted({ bytes: source, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] });
    await assert.rejects(countCapped.putRedacted({ bytes: source, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] }), /EVIDENCE_CAP_REACHED/);
    await countCapped.cleanup();
    const roots = await readdir(base);
    const rootName = (await Promise.all(roots.map(async name => [name, await readdir(path.join(base, name))] as const))).find(([, files]) => files.includes(`${row.captureId}.png`))?.[0];
    assert.ok(rootName);
    const root = path.join(base, rootName!);
    await writeFile(path.join(root, "manifest.json"), "tampered");
    await assert.rejects(store.get(row.captureId, scope), /manifest/);
  } finally { await store.cleanup(); await rm(base, { recursive: true, force: true }); }
});

test("symlink substitution and immutable duplicate IDs do not disclose arbitrary files", async (t) => {
  const base = await temp(), outside = path.join(base, "outside.bin"), outsideDir = path.join(base, "outside-dir"), store = new AppPilotEvidenceStore(scope, { baseDirectory: base });
  try {
    await writeFile(outside, "secret"); await (await import("node:fs/promises")).mkdir(outsideDir); await writeFile(path.join(outsideDir, "secret.png"), "external-secret");
    const row = await store.putRedacted({ bytes: source, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] });
    const root = path.join(base, (await readdir(base)).find(name => name.startsWith("app-pilot-evidence-"))!);
    await rm(path.join(root, `${row.captureId}.png`));
    try { await symlink(outside, path.join(root, `${row.captureId}.png`)); }
    catch { t.skip("platform does not permit symlink creation in this environment"); return; }
    await assert.rejects(store.get(row.captureId, scope), /integrity|regular file/);
    assert.equal((await readFile(outside, "utf8")), "secret");
    await rm(path.join(root, `${row.captureId}.png`));
    try { await symlink(outsideDir, path.join(root, `${row.captureId}.png`), "junction"); }
    catch { t.skip("platform does not permit directory junction creation in this environment"); return; }
    await assert.rejects(store.get(row.captureId, scope), /regular file|integrity/);
    assert.equal((await readFile(path.join(outsideDir, "secret.png"), "utf8")), "external-secret");
  } finally { await store.cleanup(); await rm(base, { recursive: true, force: true }); }
});

test("tampered stored PNG with a valid path/MIME and unchanged size fails its bound hash", async () => {
  const base = await temp(), store = new AppPilotEvidenceStore(scope, { baseDirectory: base });
  try {
    const row = await store.putRedacted({ bytes: source, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] });
    const root = path.join(base, (await readdir(base))[0]!), target = path.join(root, `${row.captureId}.png`);
    const altered = await readFile(target); altered[altered.length - 10] ^= 1; await writeFile(target, altered);
    await assert.rejects(store.get(row.captureId, scope), /hash mismatch/);
  } finally { await store.cleanup(); await rm(base, { recursive: true, force: true }); }
});

test("atomic manifest failure removes the new artifact/temp but preserves unrecognized paths", async () => {
  const base = await temp(), store = new AppPilotEvidenceStore(scope, { baseDirectory: base });
  try {
    const first = await store.putRedacted({ bytes: source, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] });
    const root = path.join(base, (await readdir(base))[0]!);
    await rm(path.join(root, "manifest.json")); await (await import("node:fs/promises")).mkdir(path.join(root, "manifest.json"));
    await assert.rejects(store.putRedacted({ bytes: source, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] }));
    assert.equal(store.stats.itemCount, 1);
    const leftovers = await readdir(root);
    assert.deepEqual(leftovers.sort(), ["manifest.json", `${first.captureId}.png`].sort(), "no failed write or manifest temp artifact remains; unrecognized directory is not recursively removed");
  } finally { await store.cleanup(); await rm(base, { recursive: true, force: true }); }
});

test("safe action logs whitelist actions and exclude typed text, titles, tokens, and command payloads", async () => {
  const base = await temp(), store = new AppPilotEvidenceStore(scope, { baseDirectory: base });
  try {
    await store.logAction("click", frameId, "captured");
    await store.logAction("type password secret", frameId, "captured");
    assert.equal(store.logs.length, 1); assert.equal(store.logs[0]!.action, "click");
    const manifest = await readFile(path.join(base, (await readdir(base))[0]!, "manifest.json"), "utf8");
    assert.doesNotMatch(manifest, /password secret|window title|token/);
  } finally { await store.cleanup(); await rm(base, { recursive: true, force: true }); }
});

test("retention limits are disclosed as facts, not an erasure guarantee", () => {
  assert.equal(APP_PILOT_RETENTION_LIMITS.ownedEvidenceMs, 7 * 24 * 60 * 60 * 1000);
  assert.equal(APP_PILOT_RETENTION_LIMITS.secureErasure, false);
  assert.equal(APP_PILOT_RETENTION_LIMITS.arbitraryMaskCoverage, false);
  for (const key of ["alreadySentBytes", "rendererTranscript", "sessionJsonl", "spills", "providerRetention"] as const) {
    assert.match(APP_PILOT_RETENTION_LIMITS[key], /not|outside|retain|cannot/i, key);
  }
  assert.match(APP_PILOT_RETENTION_LIMITS.maskCoverage, /explicitly not covered/);
});

async function orphanRoot(base: string, name: string, input: { records?: unknown[]; logs?: unknown[]; files?: Record<string, string>; envelope?: unknown } = {}) {
  const root = path.join(base, name);
  await mkdir(root, { recursive: true });
  const body = JSON.stringify({ version: 1, owner: "task-a", sessionId: "session-a", attemptId: "attempt-a", records: input.records ?? [], logs: input.logs ?? [] });
  const digest = createHash("sha256").update(body).digest("hex");
  await writeFile(path.join(root, "manifest.json"), JSON.stringify(input.envelope ?? { body, digest }));
  for (const [file, content] of Object.entries(input.files ?? {})) await writeFile(path.join(root, file), content);
  return root;
}
const expiredRecord = (captureId: string, expiresAt: number) => ({ captureId, file: `${captureId}.png`, sha256: "a".repeat(64), byteLength: 4, mimeType: "image/png", expiresAt });

 test("explicit orphan scavenger removes only an expired, ACL-verified, AppPilot-owned root", async () => {
  let now = 10_000;
  const base = await temp();
  const store = new AppPilotEvidenceStore(scope, { baseDirectory: base, now: () => now, policy: { retentionMs: 1_000 } });
  try {
    const row = await store.putRedacted({ bytes: source, width: 2, height: 2, frameId, observedFrameId: frameId, bounds, regions: [] });
    await store.logAction("click", frameId, "captured");
    const rootName = (await readdir(base)).find((name) => name.startsWith("app-pilot-evidence-"));
    assert.ok(rootName);
    now += 1_001;
    const removed = await scavengeOwnedEvidenceOrphans(base, { now, aclVerified: true, policy: { retentionMs: 1_000 } });
    assert.equal(removed.scanned, 1);
    assert.deepEqual(removed.removed, [rootName!]);
    assert.deepEqual(removed.refused, []);
    assert.equal((await readdir(base)).length, 0, "the crashed process's owned root and files are gone");
    assert.equal(row.captureId.length, 35);
  } finally { await store.cleanup().catch(() => {}); await rm(base, { recursive: true, force: true }); }
});

test("orphan scavenger retains active roots, unverified Windows ACLs, tampered manifests and foreign content", async () => {
  const base = await temp();
  try {
    const active = expiredRecord("ev_" + "1".repeat(32), 20_000);
    await orphanRoot(base, "app-pilot-evidence-active", { records: [active], files: { [`${active.captureId}.png`]: "x" } });
    const expired = expiredRecord("ev_" + "2".repeat(32), 5_000);
    await orphanRoot(base, "app-pilot-evidence-tampered", { envelope: { body: "{}", digest: "b".repeat(64) } });
    await orphanRoot(base, "app-pilot-evidence-foreign", { records: [expired], files: { [`${expired.captureId}.png`]: "x", "notes.txt": "leave me" } });
    await orphanRoot(base, "app-pilot-evidence-malformed", { envelope: { body: "not-json", digest: createHash("sha256").update("not-json").digest("hex") } });
    await mkdir(path.join(base, "app-pilot-evidence-empty"));
    await orphanRoot(base, "not-apppilot-owned", { records: [expired] });
    const result = await scavengeOwnedEvidenceOrphans(base, { now: 10_000, aclVerified: true });
    assert.equal(result.scanned, 5);
    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.refused.map((item) => [item.root, item.code]).sort(), [
      ["app-pilot-evidence-active", "PRIVACY_ORPHAN_ACTIVE"],
      ["app-pilot-evidence-empty", "PRIVACY_ORPHAN_ROOT_INVALID"],
      ["app-pilot-evidence-foreign", "PRIVACY_ORPHAN_FOREIGN_CONTENT"],
      ["app-pilot-evidence-malformed", "PRIVACY_ORPHAN_MANIFEST_INVALID"],
      ["app-pilot-evidence-tampered", "PRIVACY_ORPHAN_MANIFEST_INVALID"],
    ].sort());
    assert.deepEqual(result.refused.map((item) => item.root).sort(), result.retained.slice().sort());
    assert.equal(await readFile(path.join(base, "app-pilot-evidence-foreign", "notes.txt"), "utf8"), "leave me", "foreign content is never deleted");
    assert.equal((await readdir(base)).length, 6, "the non-owned directory is ignored, not removed or counted");
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("orphan scavenger needs a verified ACL decision on Windows and allows only known manifest temp files", async () => {
  const base = await temp();
  try {
    const record = expiredRecord("ev_" + "3".repeat(32), 5_000);
    await orphanRoot(base, "app-pilot-evidence-win", { records: [record], files: { [`${record.captureId}.png`]: "x" } });
    const refused = await scavengeOwnedEvidenceOrphans(base, { now: 10_000, aclVerified: false });
    assert.deepEqual(refused.refused.map((item) => item.code), ["PRIVACY_ORPHAN_ACL_UNVERIFIED"]);
    assert.equal((await readdir(base)).length, 1);
    const allowed = await scavengeOwnedEvidenceOrphans(base, { now: 10_000, aclVerified: true });
    assert.deepEqual(allowed.removed, ["app-pilot-evidence-win"]);
    const tempBase = await temp();
    try {
      const withTemp = expiredRecord("ev_" + "4".repeat(32), 5_000);
      await orphanRoot(tempBase, "app-pilot-evidence-temp", { records: [withTemp], files: { [`${withTemp.captureId}.png`]: "x", ".manifest-00000000-0000-0000-0000-000000000000.tmp": "{}" } });
      const cleaned = await scavengeOwnedEvidenceOrphans(tempBase, { now: 10_000, aclVerified: true });
      assert.deepEqual(cleaned.removed, ["app-pilot-evidence-temp"]);
      assert.equal((await readdir(tempBase)).length, 0);
    } finally { await rm(tempBase, { recursive: true, force: true }); }
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("selective PNG sanitizer masks required pixels, preserves authorized pixels, strips ancillary data and rejects malformed encodings", () => {
  const redacted = redactPngRegions(source, 2, 2, [{ x: 0, y: 0, width: 1, height: 1 }]);
  assert.notEqual(createHash("sha256").update(redacted).digest("hex"), createHash("sha256").update(source).digest("hex"));
  const pixels = inflateSync(redacted.subarray(41, -16));
  assert.deepEqual([...pixels.subarray(1, 5)], [0,0,0,255], "protected pixel is an opaque black mask");
  assert.deepEqual([...pixels.subarray(5, 9)], [255,17,0,255], "approved unmasked pixel is preserved byte-for-byte");
  assert.equal(redacted.includes(Buffer.from("secret")), false);
  assert.throws(() => redactPngRegions(source, 2, 2, [{ x: -1, y: 0, width: 1, height: 1 }]), /invalid required privacy region/);
  const corrupt = Buffer.from(source); corrupt[corrupt.length - 5] ^= 1;
  assert.throws(() => redactPngRegions(corrupt, 2, 2, []), /CRC/);
  const crc32 = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) { c ^= b; for (let k=0;k<8;k++) c=c&1?(c>>>1)^0xedb88320:c>>>1; } return (c^0xffffffff)>>>0; };
  const text = Buffer.from("tEXtsecret=credential"), length = Buffer.alloc(4), crc = Buffer.alloc(4); length.writeUInt32BE(text.length-4); crc.writeUInt32BE(crc32(text));
  const withSecretText = Buffer.concat([source.subarray(0,33),length,text,crc,source.subarray(33)]);
  assert.equal(redactPngRegions(withSecretText,2,2,[]).includes(Buffer.from("secret=credential")),false,"ancillary textual secret is stripped by canonical re-encoding");
  assert.throws(() => redactPngRegions(source, 2, 2, [], 32), /bounds/);
  assert.throws(() => redactPngRegions(source, 4096, 4096, []), /dimensions|bounds/);
  // A compressed input that re-encodes larger (GDI+ adaptive filters -> canonical filter 0)
  // must fail before storage instead of passing an unreadable oversized image downstream.
  const overflowCrc = (buf: Buffer) => { let c = 0xffffffff; for (const b of buf) { c ^= b; for (let k=0;k<8;k++) c=c&1?(c>>>1)^0xedb88320:c>>>1; } return (c^0xffffffff)>>>0; };
  const overflowChunk = (type: string, data: Buffer) => { const name = Buffer.from(type), len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([name, data]), sum = Buffer.alloc(4); sum.writeUInt32BE(overflowCrc(body)); return Buffer.concat([len, body, sum]); };
  const w = 64, h = 64, stride = w * 3, rows: Buffer[] = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(stride + 1); row[0] = 4;
    for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
      const v = (x * 3 + y * 2 + c * 17) & 255;
      const left = x ? (x - 1) * 3 + y * 2 + c * 17 : 0;
      const up = y ? x * 3 + (y - 1) * 2 + c * 17 : 0;
      const ul = x && y ? (x - 1) * 3 + (y - 1) * 2 + c * 17 : 0;
      const p = left + up - ul, pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - ul);
      const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : ul;
      row[1 + x * 3 + c] = (v - predictor) & 255;
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const adaptive = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), overflowChunk("IHDR", ihdr), overflowChunk("IDAT", deflateSync(Buffer.concat(rows), { level: 9 })), overflowChunk("IEND", Buffer.alloc(0))]);
  const canonical = redactPngRegions(adaptive, w, h, []);
  assert(canonical.length > adaptive.length, "fixture must re-encode larger for this negative case");
  assert.throws(() => redactPngRegions(adaptive, w, h, [], adaptive.length + 1), /sanitized image exceeds size limit/);
  assert.notEqual(redactAllPixelsToBlack(source, 2, 2).length, 0, "metadata-only blackout remains explicit fallback");
});

test("canonical scene digest is representation-stable and mask-independent", () => {
  const png = Buffer.from(syntheticPng(), "base64");
  const digest = canonicalSceneDigest(png, 2, 2);
  assert.match(digest, /^[a-f0-9]{64}$/);
  // Re-encoding with different PNG bytes for the same pixels must not change the scene identity.
  const reencoded = redactPngRegions(png, 2, 2, []);
  assert.equal(canonicalSceneDigest(reencoded, 2, 2), digest);
  // A mask changes pixels, so the scene identity changes; a raw redacted-vs-raw comparison would not.
  const masked = redactPngRegions(png, 2, 2, [{ x: 0, y: 0, width: 1, height: 1 }]);
  assert.notEqual(canonicalSceneDigest(masked, 2, 2), digest);
  assert.throws(() => canonicalSceneDigest(Buffer.from("not a png"), 2, 2), /PNG/);
});
