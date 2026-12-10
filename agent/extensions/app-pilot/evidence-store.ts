import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rename, rmdir, unlink, writeFile, chmod, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { validateImageBounds } from "./observation.ts";

export const APP_PILOT_EVIDENCE_TERMS = "app-pilot-evidence-privacy-v3" as const;
export const DEFAULT_EVIDENCE_POLICY = Object.freeze({ retentionMs: 7 * 24 * 60 * 60 * 1000, maxBytes: 500 * 1024 * 1024, maxItems: 500, maxImageBytes: 8 * 1024 * 1024, maxDimensions: 4096 });
/**
 * Retention and erasure limits that AppPilot can and cannot own. These are disclosure
 * facts, not a guarantee: already-sent bytes, renderer/host transcripts, session JSONL,
 * spills and provider-side copies are outside AppPilot's custody and are never erased by
 * revoke, expiry or orphan scavenging.
 */
export const APP_PILOT_RETENTION_LIMITS = Object.freeze({
  version: "app-pilot-retention-limits-v1",
  ownedEvidenceMs: DEFAULT_EVIDENCE_POLICY.retentionMs,
  ownedEvidence: "AppPilot-owned redacted evidence files: best-effort retention bounded to 7 days and the configured byte/item caps; revoke/expiry deletes them only while this process still runs its cleanup, and a crash-orphaned root needs the explicit scavenger.",
  alreadySentBytes: "Bytes already written to a provider socket, TLS buffers or an operating-system network path cannot be recalled or erased by AppPilot.",
  rendererTranscript: "Pi Desktop/Terminal renderer buffers, scrollback and any visible pixels are outside AppPilot custody and are not erased.",
  sessionJsonl: "The SDK/host session JSONL, snapshots, exports and fork copies retain whatever was persisted there; AppPilot removes neither the file nor its records.",
  spills: "Host/tool/process spill files and crash dumps are outside AppPilot custody.",
  providerRetention: "Model providers may retain prompts, images and logs under their own policies; AppPilot cannot prove or enforce provider-side deletion.",
  secureErasure: false,
  arbitraryMaskCoverage: false,
  maskCoverage: "Required masks cover UIA-observed protected regions plus the fresh human-approved app-specific regions only. Overlays, custom canvases, secure OS surfaces and unobserved content are explicitly not covered.",
});
export type EvidenceScavengeCode = "PRIVACY_ORPHAN_ACL_UNVERIFIED" | "PRIVACY_ORPHAN_MANIFEST_INVALID" | "PRIVACY_ORPHAN_ACTIVE" | "PRIVACY_ORPHAN_FOREIGN_CONTENT" | "PRIVACY_ORPHAN_ROOT_INVALID";
export type EvidenceScavengeResult = Readonly<{
  scanned: number;
  removed: readonly string[];
  retained: readonly string[];
  refused: readonly Readonly<{ root: string; code: EvidenceScavengeCode }>[];
}>;
export type EvidenceScope = Readonly<{ owner: string; sessionId: string; attemptId: string }>;
export type EvidenceMetadata = Readonly<{ captureId: string; sha256: string; byteLength: number; mimeType: "image/png"; width: number; height: number; frameId: string; observedFrameId: string; bounds: Readonly<{ x: number; y: number; width: number; height: number; dpiX: number; dpiY: number }>; actionId: string; outcome: "captured" | "blocked" | "failed"; createdAt: number; expiresAt: number }>;
export type SafeActionLog = Readonly<{ actionId: string; action: "observe" | "capture" | "focus" | "move" | "click" | "doubleClick" | "rightClick" | "drag" | "scroll" | "type" | "chord" | "wait" | "close" | "detach"; frameId: string; outcome: "captured" | "blocked" | "failed"; createdAt: number }>;
type DiskRecord = EvidenceMetadata & { file: string };
export type EvidencePolicy = Readonly<{ retentionMs: number; maxBytes: number; maxItems: number; maxImageBytes: number; maxDimensions: number }>;

/** Run/task-owned evidence. It persists only output from a verified redactor; source pixels are never written. */
export class AppPilotEvidenceStore {
  readonly #scope: EvidenceScope;
  readonly #policy: EvidencePolicy;
  readonly #now: () => number;
  readonly #base: string;
  readonly #records = new Map<string, DiskRecord>();
  readonly #logs = new Map<string, SafeActionLog>();
  #root?: string;
  #closed = false;
  #usedBytes = 0;
  #manifestDigest?: string;
  #expiryTimer?: NodeJS.Timeout;

  constructor(scope: EvidenceScope, options: { baseDirectory?: string; policy?: Partial<EvidencePolicy>; now?: () => number } = {}) {
    if (![scope?.owner, scope?.sessionId, scope?.attemptId].every((s) => typeof s === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(s))) throw new TypeError("invalid trusted evidence scope");
    const policy = { ...DEFAULT_EVIDENCE_POLICY, ...options.policy };
    if (!Number.isSafeInteger(policy.retentionMs) || policy.retentionMs < 1_000 || policy.retentionMs > DEFAULT_EVIDENCE_POLICY.retentionMs || !Number.isSafeInteger(policy.maxBytes) || policy.maxBytes < 1 || policy.maxBytes > DEFAULT_EVIDENCE_POLICY.maxBytes || !Number.isSafeInteger(policy.maxItems) || policy.maxItems < 1 || policy.maxItems > DEFAULT_EVIDENCE_POLICY.maxItems || !Number.isSafeInteger(policy.maxImageBytes) || policy.maxImageBytes < 64 || policy.maxImageBytes > DEFAULT_EVIDENCE_POLICY.maxImageBytes || !Number.isSafeInteger(policy.maxDimensions) || policy.maxDimensions < 1 || policy.maxDimensions > DEFAULT_EVIDENCE_POLICY.maxDimensions) throw new TypeError("evidence policy exceeds finite defaults");
    this.#scope = Object.freeze({ ...scope }); this.#policy = Object.freeze(policy); this.#now = options.now ?? Date.now; this.#base = path.resolve(options.baseDirectory ?? os.tmpdir());
  }

  async putRedacted(input: { bytes: Uint8Array; width: number; height: number; frameId: string; observedFrameId: string; bounds: EvidenceMetadata["bounds"]; regions: readonly { x: number; y: number; width: number; height: number }[]; actionId?: string }): Promise<EvidenceMetadata> {
    this.#assertOpen(); await this.expire();
    const source = Buffer.from(input.bytes); let bytes: Buffer;
    try {
      validatePng(source, input.width, input.height, this.#policy);
      // A caller cannot claim redaction: storage applies the required masks itself before any write.
      bytes = redactPngRegions(source, input.width, input.height, input.regions, this.#policy.maxImageBytes);
    } finally { source.fill(0); }
    validatePng(bytes, input.width, input.height, this.#policy);
    if (!/^[a-f0-9]{64}$/i.test(input.frameId) || !/^[a-f0-9]{64}$/i.test(input.observedFrameId) || !validBounds(input.bounds)) throw new Error("invalid native frame correlation metadata");
    const captureId = `ev_${randomUUID().replaceAll("-", "")}`;
    const actionId = input.actionId && /^[A-Za-z0-9._:-]{1,128}$/.test(input.actionId) ? input.actionId : `action_${randomUUID().replaceAll("-", "")}`;
    const now = this.#now(), sha256 = createHash("sha256").update(bytes).digest("hex");
    const record: DiskRecord = Object.freeze({ captureId, sha256, byteLength: bytes.byteLength, mimeType: "image/png", width: input.width, height: input.height, frameId: input.frameId.toLowerCase(), observedFrameId: input.observedFrameId.toLowerCase(), bounds: Object.freeze({ ...input.bounds }), actionId, outcome: "captured", createdAt: now, expiresAt: now + this.#policy.retentionMs, file: `${captureId}.png` });
    if (this.#records.has(captureId)) throw new Error("immutable evidence ID collision");
    if (this.#records.size + 1 > this.#policy.maxItems || this.#usedBytes + bytes.byteLength > this.#policy.maxBytes) throw new Error("EVIDENCE_CAP_REACHED: capture paused without deleting active evidence");
    await this.#ensureRoot();
    const full = this.#ownedPath(record.file);
    try {
      await writeFile(full, bytes, { flag: "wx", mode: 0o600, flush: true });
      this.#records.set(captureId, record); this.#usedBytes += bytes.byteLength;
      this.#logs.set(actionId, Object.freeze({ actionId, action: "capture", frameId: input.frameId.toLowerCase(), outcome: "captured", createdAt: now }));
      await this.#persistManifest(); this.#scheduleExpiry();
      return publicRecord(record);
    } catch (error) {
      this.#records.delete(captureId); this.#logs.delete(actionId); this.#usedBytes -= bytes.byteLength;
      await unlink(full).catch(() => {});
      throw error;
    } finally { bytes.fill(0); }
  }

  /** Lookup is opaque-ID + trusted runtime scope only; never accepts a path or URL. */
  async get(captureId: string, scope: EvidenceScope): Promise<{ metadata: EvidenceMetadata; bytes: Buffer }> {
    this.#assertScope(scope); await this.expire();
    if (!/^ev_[a-f0-9]{32}$/.test(captureId)) throw new Error("invalid opaque evidence ID");
    const row = this.#records.get(captureId); if (!row) throw new Error("evidence unavailable or expired");
    await this.#assertManifest();
    const full = this.#ownedPath(row.file);
    const bytes = await readOwnedFile(full, this.#policy.maxImageBytes);
    if (bytes.byteLength !== row.byteLength) { bytes.fill(0); throw new Error("evidence file integrity or type check failed"); }
    try {
      validatePng(bytes, row.width, row.height, this.#policy);
      if (createHash("sha256").update(bytes).digest("hex") !== row.sha256 || bytes.byteLength !== row.byteLength) throw new Error("evidence hash mismatch");
      return { metadata: publicRecord(row), bytes };
    } catch (error) { bytes.fill(0); throw error; }
  }

  list(scope: EvidenceScope): EvidenceMetadata[] { this.#assertScope(scope); this.#assertOpen(); return [...this.#records.values()].map(publicRecord); }
  async logAction(action: string, frameId: string, outcome: "captured" | "blocked" | "failed"): Promise<void> {
    this.#assertOpen();
    const allowed = ["observe", "capture", "focus", "move", "click", "doubleClick", "rightClick", "drag", "scroll", "type", "chord", "wait", "close", "detach"] as const;
    if (!(allowed as readonly string[]).includes(action) || !/^[a-f0-9]{64}$/i.test(frameId) || !["captured", "blocked", "failed"].includes(outcome)) return;
    if (this.#logs.size >= this.#policy.maxItems) throw new Error("EVIDENCE_CAP_REACHED: action log cap reached");
    const row = Object.freeze({ actionId: `action_${randomUUID().replaceAll("-", "")}`, action: action as SafeActionLog["action"], frameId: frameId.toLowerCase(), outcome, createdAt: this.#now() });
    this.#logs.set(row.actionId, row); await this.#ensureRoot(); await this.#persistManifest(); this.#scheduleExpiry();
  }
  get logs(): readonly SafeActionLog[] { this.#assertOpen(); return [...this.#logs.values()]; }
  async cleanup(): Promise<void> {
    if (this.#closed) return; this.#closed = true;
    if (this.#expiryTimer) clearTimeout(this.#expiryTimer); this.#expiryTimer = undefined;
    const root = this.#root, ownedFiles = [...this.#records.values()].map((r) => r.file); this.#records.clear(); this.#logs.clear(); this.#usedBytes = 0;
    if (!root) return;
    await assertOwnedRoot(root, this.#base);
    // Delete only exact filenames this live instance created/registered; never recursively delete unknown files.
    for (const file of ownedFiles) await unlink(this.#ownedPath(file)).catch(() => {});
    await unlink(path.join(root, "manifest.json")).catch(() => {});
    await rmdir(root).catch(() => {});
    this.#root = undefined;
  }
  async revoke(): Promise<void> { await this.cleanup(); }
  async dispose(): Promise<void> { await this.cleanup(); }
  get stats(): Readonly<{ itemCount: number; bytes: number; rootCreated: boolean }> { return Object.freeze({ itemCount: this.#records.size, bytes: this.#usedBytes, rootCreated: !!this.#root }); }

  async expire(): Promise<void> {
    this.#assertOpen(); const now = this.#now(); let changed = false;
    for (const [id, row] of this.#records) if (row.expiresAt <= now) {
      await unlink(this.#ownedPath(row.file)).catch(() => {}); this.#records.delete(id); this.#usedBytes -= row.byteLength; changed = true;
    }
    for (const [id, row] of this.#logs) if (row.createdAt + this.#policy.retentionMs <= now) { this.#logs.delete(id); changed = true; }
    if (this.#root && changed) await this.#persistManifest();
    if (this.#records.size || this.#logs.size) this.#scheduleExpiry();
  }
  #scheduleExpiry(): void {
    if (this.#closed) return;
    if (this.#expiryTimer) clearTimeout(this.#expiryTimer);
    const deadlines = [...this.#records.values()].map((row) => row.expiresAt).concat([...this.#logs.values()].map((row) => row.createdAt + this.#policy.retentionMs));
    if (!deadlines.length) return;
    this.#expiryTimer = setTimeout(() => { this.#expiryTimer = undefined; void this.expire().catch(() => { /* cleanup is best-effort; next use retries expiry */ }); }, Math.max(1, Math.min(...deadlines) - this.#now()));
    this.#expiryTimer.unref?.();
  }
  async #ensureRoot(): Promise<void> {
    if (this.#root) { await assertOwnedRoot(this.#root, this.#base); return; }
    await mkdir(this.#base, { recursive: true }); const root = await mkdtemp(path.join(this.#base, "app-pilot-evidence-"));
    await chmodPrivate(root); this.#root = root;
  }
  #ownedPath(filename: string): string {
    if (!this.#root || path.basename(filename) !== filename || !/^ev_[a-f0-9]{32}\.png$/.test(filename) && filename !== "manifest.json") throw new Error("invalid evidence-owned filename");
    const full = path.join(this.#root, filename); if (path.dirname(full) !== this.#root) throw new Error("evidence path escaped private root"); return full;
  }
  async #persistManifest(): Promise<void> {
    if (!this.#root) return;
    await assertOwnedRoot(this.#root, this.#base);
    const body = JSON.stringify({ version: 1, owner: this.#scope.owner, sessionId: this.#scope.sessionId, attemptId: this.#scope.attemptId, records: [...this.#records.values()], logs: [...this.#logs.values()] });
    const digest = createHash("sha256").update(body).digest("hex");
    const final = this.#ownedPath("manifest.json"), temp = path.join(this.#root, `.manifest-${randomUUID()}.tmp`);
    try { await writeFile(temp, JSON.stringify({ body, digest }), { flag: "wx", mode: 0o600, flush: true }); await rename(temp, final); this.#manifestDigest = digest; }
    catch (error) { await unlink(temp).catch(() => {}); throw error; }
  }
  async #assertManifest(): Promise<void> {
    if (!this.#root || !this.#manifestDigest) throw new Error("evidence manifest unavailable");
    await assertOwnedRoot(this.#root, this.#base);
    let parsed: any; try { const bytes = await readOwnedFile(this.#ownedPath("manifest.json"), 2 * 1024 * 1024); parsed = JSON.parse(bytes.toString("utf8")); bytes.fill(0); } catch { throw new Error("evidence manifest tampered or unreadable"); }
    if (typeof parsed?.body !== "string" || parsed.digest !== this.#manifestDigest || createHash("sha256").update(parsed.body).digest("hex") !== parsed.digest) throw new Error("evidence manifest integrity check failed");
  }
  #assertScope(scope: EvidenceScope): void { this.#assertOpen(); if (!scope || scope.owner !== this.#scope.owner || scope.sessionId !== this.#scope.sessionId || scope.attemptId !== this.#scope.attemptId) throw new Error("evidence scope denied"); }
  #assertOpen(): void { if (this.#closed) throw new Error("evidence store is closed"); }
}

/** Strict, bounded PNG sanitizer for native-produced 8-bit RGB/RGBA non-interlaced images. */
export function redactPngRegions(input: Uint8Array, width: number, height: number, regions: readonly { x: number; y: number; width: number; height: number }[], maxBytes = DEFAULT_EVIDENCE_POLICY.maxImageBytes): Buffer {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > 16_000_000) throw new Error("unsafe image dimensions");
  const decoded = decodeSafePng(Buffer.from(input), width, height, maxBytes);
  try {
    for (const r of regions) {
      if (!r || ![r.x,r.y,r.width,r.height].every(Number.isSafeInteger) || r.width <= 0 || r.height <= 0 || r.x < 0 || r.y < 0 || r.x + r.width > width || r.y + r.height > height) throw new Error("UNSAFE_CAPTURE_BLOCKED: invalid required privacy region");
      for (let y = r.y; y < r.y + r.height; y++) for (let x = r.x; x < r.x + r.width; x++) { const p = (y * width + x) * decoded.channels; decoded.pixels.fill(0, p, p + decoded.channels); if (decoded.channels === 4) decoded.pixels[p + 3] = 255; }
    }
    const raw = Buffer.alloc((width * decoded.channels + 1) * height);
    for (let y=0;y<height;y++) { const off=y*(width*decoded.channels+1); raw[off]=0; decoded.pixels.copy(raw,off+1,y*width*decoded.channels,(y+1)*width*decoded.channels); }
    const ihdr=Buffer.alloc(13); ihdr.writeUInt32BE(width,0); ihdr.writeUInt32BE(height,4); ihdr[8]=8; ihdr[9]=decoded.channels===3?2:6;
    const output=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),pngChunk("IHDR",ihdr),pngChunk("IDAT",deflateSync(raw,{level:6})),pngChunk("IEND",Buffer.alloc(0))]);
    raw.fill(0); if(output.length>maxBytes) { output.fill(0); throw new Error("UNSAFE_CAPTURE_BLOCKED: sanitized image exceeds size limit"); } return output;
  } finally { decoded.pixels.fill(0); }
}
/**
 * Canonical scene identity over decoded, opaque RGB pixels.
 *
 * This is the only representation both the model-seen view and the fresh
 * pre-dispatch frame hash: encoded PNG bytes are never compared, and a redacted
 * capture is never compared to a raw one. Alpha is dropped so a uniform alpha
 * change cannot look like a scene change; masks are applied by the caller when a
 * masked representation is required. A missing, unsupported or tampered PNG
 * throws instead of yielding a digest.
 */
export function canonicalSceneDigest(input: Uint8Array, width: number, height: number): string {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height > 16_000_000) {
    throw new Error("UNSAFE_CAPTURE_BLOCKED: scene digest bounds invalid");
  }
  const decoded = decodeSafePng(Buffer.from(input), width, height, DEFAULT_EVIDENCE_POLICY.maxImageBytes);
  const rgb = Buffer.alloc(width * height * 3);
  try {
    for (let source = 0, target = 0; source < decoded.pixels.length; source += decoded.channels, target += 3) {
      rgb[target] = decoded.pixels[source] ?? 0;
      rgb[target + 1] = decoded.pixels[source + 1] ?? 0;
      rgb[target + 2] = decoded.pixels[source + 2] ?? 0;
    }
    return createHash("sha256").update(`app-pilot-scene-v1\0${width}x${height}\0`, "utf8").update(rgb).digest("hex");
  } finally {
    rgb.fill(0);
    decoded.pixels.fill(0);
  }
}

/** Explicit whole-blackout fallback; callers must label it metadata-only. */
export function redactAllPixelsToBlack(input: Uint8Array, width: number, height: number): Buffer {
  const decoded=decodeSafePng(Buffer.from(input),width,height,DEFAULT_EVIDENCE_POLICY.maxImageBytes);
  try { decoded.pixels.fill(0); const raw=Buffer.alloc((width*decoded.channels+1)*height); for(let y=0;y<height;y++) raw[y*(width*decoded.channels+1)]=0; for(let y=0;y<height;y++) decoded.pixels.copy(raw,y*(width*decoded.channels+1)+1,y*width*decoded.channels,(y+1)*width*decoded.channels); const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(width,0);ihdr.writeUInt32BE(height,4);ihdr[8]=8;ihdr[9]=decoded.channels===3?2:6;const output=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),pngChunk("IHDR",ihdr),pngChunk("IDAT",deflateSync(raw)),pngChunk("IEND",Buffer.alloc(0))]);raw.fill(0);return output; } finally { decoded.pixels.fill(0); }
}
type DecodedPng={pixels:Buffer;channels:3|4};
function decodeSafePng(bytes:Buffer,width:number,height:number,maxBytes:number):DecodedPng {
  if(bytes.length>maxBytes||!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1||width*height>16_000_000) throw new Error("UNSAFE_CAPTURE_BLOCKED: PNG bounds invalid");
  const sig=Buffer.from([137,80,78,71,13,10,26,10]);
  if(!bytes.subarray(0,8).equals(sig)) throw new Error("UNSAFE_CAPTURE_BLOCKED: PNG signature invalid");
  let at=8,seenHeader=false,seenEnd=false;
  const idats:Buffer[]=[];
  let idatBytes=0,channels:3|4=4;
  while(at<bytes.length){
    if(at+12>bytes.length) throw new Error("UNSAFE_CAPTURE_BLOCKED: truncated PNG chunk");
    const len=bytes.readUInt32BE(at);
    if(len>maxBytes||at+12+len>bytes.length) throw new Error("UNSAFE_CAPTURE_BLOCKED: PNG chunk bounds invalid");
    const type=bytes.toString("ascii",at+4,at+8),data=bytes.subarray(at+8,at+8+len);
    if(crc32(bytes.subarray(at+4,at+8+len))!==bytes.readUInt32BE(at+8+len)) throw new Error("UNSAFE_CAPTURE_BLOCKED: PNG CRC mismatch");
    if(!seenHeader){
      if(type!=="IHDR"||len!==13||data.readUInt32BE(0)!==width||data.readUInt32BE(4)!==height||data[8]!==8||![2,6].includes(data[9]??-1)||data[10]!==0||data[11]!==0||data[12]!==0) throw new Error("UNSAFE_CAPTURE_BLOCKED: unsupported PNG encoding");
      channels=data[9]===2?3:4;seenHeader=true;
    } else if(type==="IDAT"){
      if(seenEnd||idatBytes+len>maxBytes) throw new Error("UNSAFE_CAPTURE_BLOCKED: PNG IDAT bounds invalid");
      idats.push(Buffer.from(data));idatBytes+=len;
    } else if(type==="IEND"){
      if(len!==0||at+12!==bytes.length) throw new Error("UNSAFE_CAPTURE_BLOCKED: PNG trailing/polyglot data");
      seenEnd=true;at+=12;break;
    } else if(type.charCodeAt(0)>=65&&type.charCodeAt(0)<=90){
      throw new Error("UNSAFE_CAPTURE_BLOCKED: unknown critical PNG chunk");
    }
    at+=12+len;
  }
  const stride=width*channels,expected=(stride+1)*height;
  if(!seenHeader||!seenEnd||!idats.length||expected>64*1024*1024) throw new Error("UNSAFE_CAPTURE_BLOCKED: incomplete PNG");
  let inflated:Buffer;
  try{inflated=inflateSync(Buffer.concat(idats),{maxOutputLength:expected});}catch{throw new Error("UNSAFE_CAPTURE_BLOCKED: PNG inflate failed or exceeded bounds");}
  if(inflated.length!==expected){inflated.fill(0);throw new Error("UNSAFE_CAPTURE_BLOCKED: PNG decoded length mismatch");}
  const pixels=Buffer.alloc(stride*height);
  for(let y=0;y<height;y++){
    const rowStart=y*(stride+1),filter=inflated[rowStart]??0;
    if(filter>4){inflated.fill(0);pixels.fill(0);throw new Error("UNSAFE_CAPTURE_BLOCKED: unsupported PNG filter");}
    for(let x=0;x<stride;x++){
      const raw=inflated[rowStart+1+x]??0;
      const left=x>=channels?pixels[y*stride+x-channels]??0:0;
      const up=y?pixels[(y-1)*stride+x]??0:0;
      const upperLeft=y&&x>=channels?pixels[(y-1)*stride+x-channels]??0:0;
      pixels[y*stride+x]=(raw+pngPredictor(filter,left,up,upperLeft))&255;
    }
  }
  inflated.fill(0);
  return{pixels,channels};
}
function pngPredictor(filter:number,left:number,up:number,upperLeft:number):number {
  if(filter===1) return left;
  if(filter===2) return up;
  if(filter===3) return Math.floor((left+up)/2);
  if(filter!==4) return 0;
  const estimate=left+up-upperLeft;
  const distanceLeft=Math.abs(estimate-left),distanceUp=Math.abs(estimate-up),distanceUpperLeft=Math.abs(estimate-upperLeft);
  if(distanceLeft<=distanceUp&&distanceLeft<=distanceUpperLeft) return left;
  if(distanceUp<=distanceUpperLeft) return up;
  return upperLeft;
}
function pngChunk(type: string, data: Buffer): Buffer { const name = Buffer.from(type), length = Buffer.alloc(4); length.writeUInt32BE(data.length); const crcInput = Buffer.concat([name, data]), crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(crcInput)); return Buffer.concat([length, crcInput, crc]); }
function crc32(buf: Buffer): number { let c = 0xffffffff; for (const b of buf) { c ^= b; for (let k=0;k<8;k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; } return (c ^ 0xffffffff) >>> 0; }
function validatePng(bytes: Buffer, width: number, height: number, policy: EvidencePolicy): void { validateImageBounds(width, height, bytes.byteLength); if (bytes.byteLength > policy.maxImageBytes || width > policy.maxDimensions || height > policy.maxDimensions) throw new Error("image exceeds evidence MIME, dimension, or size bounds"); validatePngHeader(bytes, width, height); }
function validatePngHeader(bytes: Uint8Array, width: number, height: number): void { const b = Buffer.from(bytes); if (b.length < 33 || b.subarray(0,8).toString("hex") !== "89504e470d0a1a0a" || b.toString("ascii",12,16) !== "IHDR" || b.readUInt32BE(16) !== width || b.readUInt32BE(20) !== height || b[24] !== 8 || ![2,6].includes(b[25])) throw new Error("MIME spoofing or invalid PNG dimensions/format"); }
function validBounds(b: EvidenceMetadata["bounds"]): boolean { return !!b && [b.x,b.y,b.width,b.height,b.dpiX,b.dpiY].every(Number.isSafeInteger) && b.width > 0 && b.height > 0 && b.width <= 100_000 && b.height <= 100_000 && Math.abs(b.x) <= 1_000_000 && Math.abs(b.y) <= 1_000_000 && b.dpiX >= 48 && b.dpiX <= 960 && b.dpiY >= 48 && b.dpiY <= 960; }
function publicRecord(row: DiskRecord): EvidenceMetadata { const { file: _file, ...safe } = row; return Object.freeze({ ...safe, bounds: Object.freeze({ ...safe.bounds }) }); }
async function readOwnedFile(file: string, maxBytes: number): Promise<Buffer> {
  const pre = await lstat(file); if (!pre.isFile() || pre.isSymbolicLink() || pre.size < 1 || pre.size > maxBytes) throw new Error("owned path is not a bounded regular file");
  const noFollow = process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
  const handle = await open(file, constants.O_RDONLY | noFollow);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size < 1 || before.size > maxBytes) throw new Error("owned file is not a bounded regular file");
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino || bytes.byteLength !== after.size) { bytes.fill(0); throw new Error("owned file changed during read"); }
    const pathInfo = await lstat(file); if (!pathInfo.isFile() || pathInfo.isSymbolicLink()) { bytes.fill(0); throw new Error("owned path was replaced during read"); }
    return bytes;
  } finally { await handle.close(); }
}
async function chmodPrivate(file: string): Promise<void> { await chmod(file, 0o700); }
async function assertOwnedRoot(root: string, base: string): Promise<void> { const realBase = await realpath(base); const info = await lstat(root), real = await realpath(root); if (!info.isDirectory() || info.isSymbolicLink() || path.dirname(real) !== realBase || path.basename(real) !== path.basename(root) || !path.basename(root).startsWith("app-pilot-evidence-")) throw new Error("evidence root boundary/symlink validation failed"); }

const MANIFEST_TEMP = /^\.manifest-[A-Za-z0-9-]{1,64}\.tmp$/;

/**
 * Explicit scavenger for evidence roots left behind by a crashed or killed process.
 *
 * It only ever deletes exact AppPilot-owned filenames inside a directory that the caller
 * can still prove is a real, non-redirected `app-pilot-evidence-*` child of the base. It
 * refuses unknown content, an unreadable/tampered manifest, a still-active root, and (on
 * Windows) any root without an externally supplied ACL attestation. No recursive delete,
 * no path from a model/tool, no secure-erasure claim.
 */
export async function scavengeOwnedEvidenceOrphans(baseDirectory: string, options: { now?: number; policy?: Partial<EvidencePolicy>; aclVerified?: boolean } = {}): Promise<EvidenceScavengeResult> {
  const base = path.resolve(baseDirectory);
  let realBase: string;
  try { realBase = await realpath(base); } catch { return Object.freeze({ scanned: 0, removed: Object.freeze([]), retained: Object.freeze([]), refused: Object.freeze([]) }); }
  const now = options.now ?? Date.now();
  const policy = { ...DEFAULT_EVIDENCE_POLICY, ...options.policy };
  // Windows ACL ownership is a qualification input, not something this module infers.
  const aclVerified = options.aclVerified ?? process.platform !== "win32";
  const entries = await readdir(realBase, { withFileTypes: true });
  const removed: string[] = [], retained: string[] = [];
  const refused: { root: string; code: EvidenceScavengeCode }[] = [];
  const refuse = (root: string, code: EvidenceScavengeCode) => { refused.push(Object.freeze({ root, code })); retained.push(root); };
  for (const entry of entries) {
    if (!entry.name.startsWith("app-pilot-evidence-") || !entry.isDirectory() || entry.isSymbolicLink()) continue;
    const root = path.join(realBase, entry.name);
    try {
      const info = await lstat(root);
      if (!info.isDirectory() || info.isSymbolicLink() || path.dirname(await realpath(root)) !== realBase) { refuse(entry.name, "PRIVACY_ORPHAN_ROOT_INVALID"); continue; }
      if (!aclVerified) { refuse(entry.name, "PRIVACY_ORPHAN_ACL_UNVERIFIED"); continue; }
      const manifest = await readOwnedFile(path.join(root, "manifest.json"), 2 * 1024 * 1024);
      let parsed: unknown;
      try { parsed = JSON.parse(manifest.toString("utf8")); } finally { manifest.fill(0); }
      const envelope = parsed as { body?: unknown; digest?: unknown } | undefined;
      if (!envelope || typeof envelope.body !== "string" || typeof envelope.digest !== "string"
        || createHash("sha256").update(envelope.body).digest("hex") !== envelope.digest) { refuse(entry.name, "PRIVACY_ORPHAN_MANIFEST_INVALID"); continue; }
      let body: { version?: unknown; owner?: unknown; sessionId?: unknown; attemptId?: unknown; records?: unknown; logs?: unknown };
      try { body = JSON.parse(envelope.body); } catch { refuse(entry.name, "PRIVACY_ORPHAN_MANIFEST_INVALID"); continue; }
      const ownedFiles = new Set(["manifest.json"]);
      let expired = true;
      if (!body || body.version !== 1 || typeof body.owner !== "string" || typeof body.sessionId !== "string" || typeof body.attemptId !== "string"
        || !/^[A-Za-z0-9._:-]{1,128}$/.test(body.owner) || !/^[A-Za-z0-9._:-]{1,128}$/.test(body.sessionId) || !/^[A-Za-z0-9._:-]{1,128}$/.test(body.attemptId)
        || !Array.isArray(body.records) || !Array.isArray(body.logs)) { refuse(entry.name, "PRIVACY_ORPHAN_MANIFEST_INVALID"); continue; }
      for (const row of body.records as unknown[]) {
        const record = row as { captureId?: unknown; file?: unknown; sha256?: unknown; byteLength?: unknown; expiresAt?: unknown } | undefined;
        if (!record || typeof record.captureId !== "string" || !/^ev_[a-f0-9]{32}$/.test(record.captureId) || record.file !== `${record.captureId}.png`
          || typeof record.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(record.sha256)
          || !Number.isSafeInteger(record.byteLength) || !Number.isSafeInteger(record.expiresAt)) { expired = false; refuse(entry.name, "PRIVACY_ORPHAN_MANIFEST_INVALID"); break; }
        ownedFiles.add(record.file);
        if ((record.expiresAt as number) > now) expired = false;
      }
      if (refused.some((item) => item.root === entry.name)) continue;
      for (const row of body.logs as unknown[]) {
        const log = row as { createdAt?: unknown } | undefined;
        if (!log || !Number.isSafeInteger(log.createdAt)) { refuse(entry.name, "PRIVACY_ORPHAN_MANIFEST_INVALID"); break; }
        if ((log.createdAt as number) + policy.retentionMs > now) expired = false;
      }
      if (refused.some((item) => item.root === entry.name)) continue;
      if (!expired) { refuse(entry.name, "PRIVACY_ORPHAN_ACTIVE"); continue; }
      const files = await readdir(root, { withFileTypes: true });
      const foreign = files.find((file) => !(file.isFile() && !file.isSymbolicLink() && (ownedFiles.has(file.name) || MANIFEST_TEMP.test(file.name))));
      if (foreign) { refuse(entry.name, "PRIVACY_ORPHAN_FOREIGN_CONTENT"); continue; }
      for (const file of files) await unlink(path.join(root, file.name)).catch(() => {});
      await rmdir(root).catch(() => {});
      const stillThere = await lstat(root).then(() => true, () => false);
      if (stillThere) refuse(entry.name, "PRIVACY_ORPHAN_FOREIGN_CONTENT"); else removed.push(entry.name);
    } catch { refuse(entry.name, "PRIVACY_ORPHAN_ROOT_INVALID"); }
  }
  return Object.freeze({ scanned: entries.filter((entry) => entry.name.startsWith("app-pilot-evidence-")).length,
    removed: Object.freeze(removed), retained: Object.freeze(retained), refused: Object.freeze(refused) });
}
