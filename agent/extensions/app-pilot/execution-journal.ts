/**
 * Durable execution journal and custody barrier for AppPilot attempts.
 *
 * Store layout (all elements opaque; no user content is ever persisted):
 *   <journalRoot>/<r-xxxxxxxxxxxxxxxxxxxxxxxx>/<a-xxxxxxxxxxxxxxxxxxxxxxxx>/
 *     0001.intent.json
 *     0002.terminal.json
 *     0003.drain.json
 *   <journalRoot>/.writer.lock              fixed writer lock (native port)
 *   <journalRoot>/.reconciliation/m-*.json  bounded reconciliation markers
 *
 * The TypeScript side implements the record schema, admission/global accounting,
 * recovery classification and the fail-closed effect gate. The Win32 publication
 * contract below can only be satisfied by an injected native provider:
 *
 *   lock    CreateFileW(no sharing) + LockFileEx(LOCKFILE_EXCLUSIVE_LOCK |
 *           LOCKFILE_FAIL_IMMEDIATELY), fixed file, never deleted on release
 *   create  CreateFileW(CREATE_NEW | FILE_FLAG_WRITE_THROUGH), same volume/dir
 *   flush   FlushFileBuffers
 *   publish MoveFileExW(MOVEFILE_WRITE_THROUGH) without MOVEFILE_REPLACE_EXISTING
 *           and without MOVEFILE_COPY_ALLOWED
 *
 * Node exposes none of those primitives (libuv's rename uses REPLACE_EXISTING and
 * fs.open has no share-mode/LockFileEx binding). The built-in fallback port is
 * therefore explicitly `qualified: false`: it still provides an atomic no-replace
 * publish (same-directory NTFS hard link), write-through data flush (fsync) and a
 * create-new writer lease, but it cannot prove durable name publication or
 * crash-safe advisory locking. Effect authority stays disabled unless a native
 * provider AND a separately supplied qualification proof are present.
 */
import { createHash, randomBytes } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  stat,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import type {
  TaskCustody,
  TaskCustodyAdmission,
  TaskCustodyOutcome,
} from "./task-lifecycle.ts";

export const APP_PILOT_JOURNAL_SCHEMA = 1 as const;
export const APP_PILOT_JOURNAL_CONTRACT = "app-pilot-execution-journal-v1" as const;

/** Supported non-elevated local NTFS tuple this contract is written against. */
export const JOURNAL_SUPPORTED_TUPLE = Object.freeze({
  os: "win32" as const,
  osBuild: "10.0.26300",
  filesystem: "NTFS" as const,
  storage: "local-fixed" as const,
  elevation: "non-elevated" as const,
});

export const JOURNAL_LIMITS = Object.freeze({
  retentionMs: 7 * 24 * 60 * 60 * 1000,
  attemptMaxBytes: 2 * 1024 * 1024,
  attemptMaxRecords: 2_000,
  sharedMaxBytes: 64 * 1024 * 1024,
  maxRecordBytes: 8 * 1024,
  maxMarkerBytes: 4 * 1024,
  maxEvidenceRefs: 8,
  maxIntentLifetimeMs: 60 * 60 * 1000,
  defaultIntentLifetimeMs: 5 * 60 * 1000,
  maxIdLength: 512,
});

/** Worst-case bytes reserved before admission: intent + terminal + drain + marker. */
export const JOURNAL_RESERVATION_BYTES = JOURNAL_LIMITS.maxRecordBytes * 3 + JOURNAL_LIMITS.maxMarkerBytes;

const RECORD_FILES = ["0001.intent.json", "0002.terminal.json", "0003.drain.json"] as const;
const RECORD_TYPES = ["intent", "terminal", "drain"] as const;
type JournalRecordType = (typeof RECORD_TYPES)[number];
const RECORD_NAME_RE = /^(\d{4})\.(intent|terminal|drain)\.json$/;
const TEMP_NAME_RE = /^\.[a-z]+-[a-f0-9]{16}\.tmp$/;
const RUN_TAG_RE = /^r-[a-f0-9]{24}$/;
const ATTEMPT_TAG_RE = /^a-[a-f0-9]{24}$/;
const LOCK_NAME = ".writer.lock";
export const JOURNAL_LOCK_FILE = LOCK_NAME;
const RECONCILIATION_DIR = ".reconciliation";
const MARKER_NAME_RE = /^m-[a-f0-9]{24}\.json$/;

export type JournalOutcome = "completed" | "refused" | "failed" | "uncertain" | "cancelled" | "expired" | "takeover" | "reload" | "fork" | "shutdown";
export type JournalDelivery = "none" | "not-delivered" | "no-input" | "delivered" | "uncertain";
export type JournalAck = "drained" | "cleanup-uncertain" | "not-supported";

const OUTCOMES: readonly JournalOutcome[] = Object.freeze(["completed", "refused", "failed", "uncertain", "cancelled", "expired", "takeover", "reload", "fork", "shutdown"]);
const DELIVERIES: readonly JournalDelivery[] = Object.freeze(["none", "not-delivered", "no-input", "delivered", "uncertain"]);
const ACKS: readonly JournalAck[] = Object.freeze(["drained", "cleanup-uncertain", "not-supported"]);
const CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const EVIDENCE_REF_RE = /^(?:ev_[a-f0-9]{32}|[a-z]{2}_[a-z0-9]{8,40})$/;
const OPAQUE_INPUT_RE = /^[\x20-\x7e]{0,512}$/;

export type JournalBlockedCode =
  | "JOURNAL_CLOSED"
  | "JOURNAL_FENCED"
  | "JOURNAL_NATIVE_PORT_UNAVAILABLE"
  | "JOURNAL_WRITER_BUSY"
  | "JOURNAL_LOCK_OWNERSHIP_LOST"
  | "JOURNAL_STORE_UNCLASSIFIABLE"
  | "JOURNAL_STORE_REDIRECTED"
  | "JOURNAL_STORE_OWNER_ACL_UNVERIFIED"
  | "JOURNAL_ATTEMPT_CAP_EXCEEDED"
  | "JOURNAL_CAP_REACHED"
  | "JOURNAL_CUSTODY_HELD"
  | "JOURNAL_RECORD_EXISTS"
  | "JOURNAL_INVALID_RECORD"
  | "JOURNAL_UNKNOWN_RECEIPT"
  | "JOURNAL_OUT_OF_ORDER"
  | "JOURNAL_PUBLICATION_FAILED"
  | "JOURNAL_MARKER_FAILED"
  | "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY"
  | "JOURNAL_QUALIFICATION_MISSING"
  | "JOURNAL_QUALIFICATION_MISMATCH"
  | "JOURNAL_DIGEST_MISMATCH"
  | "JOURNAL_ACKNOWLEDGEMENT_CONFLICT"
  | "JOURNAL_ACKNOWLEDGEMENT_REPLAY"
  | "JOURNAL_INTENT_EXPIRED"
  | "JOURNAL_NO_DURABLE_INTENT"
  | "JOURNAL_STALE_RECEIPT"
  | "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN"
  | "JOURNAL_ACKNOWLEDGEMENT_REPLAY";

/** One durable custody barrier as reported by a read-only inspection. */
export type JournalHold = Readonly<{
  code: JournalBlockedCode | "JOURNAL_TORN_WRITE" | "JOURNAL_UNCLASSIFIABLE_METADATA";
  run: string | null;
  attempt: string | null;
  ref: string;
}>;

export class JournalError extends Error {
  readonly code: JournalBlockedCode;
  constructor(code: JournalBlockedCode, message: string) {
    super(`${code}: ${message}`);
    this.code = code;
    this.name = "JournalError";
  }
}

/** Native-provider contract needed for a qualified journal. */
export const WIN32_JOURNAL_NATIVE_CONTRACT = Object.freeze({
  contract: "app-pilot-journal-native-v1" as const,
  lock: Object.freeze({
    api: "LockFileEx" as const,
    open: "CreateFileW" as const,
    shareMode: "none" as const,
    flags: Object.freeze(["LOCKFILE_EXCLUSIVE_LOCK", "LOCKFILE_FAIL_IMMEDIATELY"] as const),
    failMode: "immediate" as const,
    fixedFile: true,
    deletedOnRelease: false,
  }),
  create: Object.freeze({
    api: "CreateFileW" as const,
    disposition: "CREATE_NEW" as const,
    flags: Object.freeze(["FILE_FLAG_WRITE_THROUGH"] as const),
    sameVolumeTemp: true,
  }),
  flush: Object.freeze({ api: "FlushFileBuffers" as const }),
  publish: Object.freeze({
    api: "MoveFileExW" as const,
    flags: Object.freeze(["MOVEFILE_WRITE_THROUGH"] as const),
    replaceExisting: false,
    copyAllowed: false,
    crossVolume: false,
  }),
});

export type JournalNativeDescription = Readonly<{
  lock: "win32-lockfileex" | "portable-create-new";
  publish: "win32-movefileex-write-through" | "portable-hardlink-no-replace";
  flush: "win32-flushfilebuffers" | "node-fsync";
  writeThrough: boolean;
  noReplace: boolean;
  lockFilePersistent: boolean;
  ownerAclVerified: boolean;
}>;

export type JournalFileHandle = Readonly<{ path: string; token: unknown }>;
export type JournalLockHandle = Readonly<{ path: string; token: string }>;
/** Host-reported Win32/storage facts; never a durability proof by itself. */
export type JournalNativeProbe = Readonly<{
  protocol: "app-pilot-journal-host-v1";
  osBuild: string;
  filesystem: string;
  driveType: string;
  volume: string;
  primitives: Readonly<{ lockFileEx: boolean; createFileW: boolean; flushFileBuffers: boolean; moveFileExW: boolean; writeThrough: boolean; noReplace: boolean }>;
}>;

/** All filesystem/Win32 work goes through this port so the contract is testable and replaceable. */
export type JournalNativePort = Readonly<{
  readonly contract: "app-pilot-journal-native-v1";
  readonly kind: "win32" | "portable";
  readonly description: JournalNativeDescription;
  acquireWriterLock(lockPath: string): Promise<JournalLockHandle>;
  releaseWriterLock(handle: JournalLockHandle): Promise<void>;
  createExclusive(filePath: string): Promise<JournalFileHandle>;
  writeAll(file: JournalFileHandle, bytes: Uint8Array): Promise<void>;
  flushFile(file: JournalFileHandle): Promise<void>;
  closeFile(file: JournalFileHandle): Promise<void>;
  publishNoReplace(tempPath: string, finalPath: string): Promise<"published" | "exists">;
  remove(filePath: string): Promise<void>;
  readBounded(filePath: string, maxBytes: number): Promise<Buffer>;
  list(directory: string): Promise<readonly { name: string; kind: "file" | "directory" | "symlink" | "other"; size: number }[]>;
  stat(filePath: string): Promise<{ kind: "file" | "directory" | "symlink" | "other"; size: number; mtimeMs: number } | undefined>;
  /** Win32 host only: attested primitives and storage facts for diagnostics/qualification evidence. */
  probe?(storePath: string): Promise<JournalNativeProbe>;
  /** Win32 host only: live owner/DACL proof for the store root; false when unverified. */
  verifyOwnerAcl?(storePath: string): Promise<Readonly<{ verified: boolean; code: string }>>;
  /** Release the host process/handles. The fixed lock file itself is never deleted. */
  close?(): Promise<void>;
}>;

export type JournalQualification = Readonly<{
  contract: "app-pilot-journal-publication-v1";
  os: "win32";
  osBuild: string;
  filesystem: "NTFS";
  storage: "local-fixed";
  elevation: "non-elevated";
  volume: string;
  noReplace: "proved";
  atomicPublish: "proved";
  writeThrough: "proved";
  flushFileBuffers: "proved";
  ownerAcl: "proved";
  crashTest: "proved";
  provedAt: number;
  evidenceRef: string;
}>;

const QUALIFICATION_KEYS = ["contract", "os", "osBuild", "filesystem", "storage", "elevation", "volume", "noReplace", "atomicPublish", "writeThrough", "flushFileBuffers", "ownerAcl", "crashTest", "provedAt", "evidenceRef"] as const;

/** A qualification is only accepted when an external proof record matches the supported tuple. */
export function validateJournalQualification(value: unknown): JournalQualification | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  if (Object.keys(source).length !== QUALIFICATION_KEYS.length || QUALIFICATION_KEYS.some((key) => !Object.hasOwn(source, key))) return undefined;
  if (source.contract !== "app-pilot-journal-publication-v1" || source.os !== JOURNAL_SUPPORTED_TUPLE.os || source.osBuild !== JOURNAL_SUPPORTED_TUPLE.osBuild || source.filesystem !== JOURNAL_SUPPORTED_TUPLE.filesystem || source.storage !== JOURNAL_SUPPORTED_TUPLE.storage || source.elevation !== JOURNAL_SUPPORTED_TUPLE.elevation) return undefined;
  for (const key of ["noReplace", "atomicPublish", "writeThrough", "flushFileBuffers", "ownerAcl", "crashTest"] as const) if (source[key] !== "proved") return undefined;
  if (typeof source.volume !== "string" || !/^[A-Za-z0-9._:-]{1,64}$/.test(source.volume) || !Number.isSafeInteger(source.provedAt) || (source.provedAt as number) < 1 || typeof source.evidenceRef !== "string" || !/^jr_[a-z0-9]{8,40}$/.test(source.evidenceRef)) return undefined;
  // SAFETY: every qualification field above was shape/enum/tuple-checked; the cast only
  // restores the literal types erased by the `Record<string, unknown>` lookup.
  return Object.freeze({ ...(source as unknown as JournalQualification) });
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}
function fileKind(value: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): "file" | "directory" | "symlink" | "other" {
  if (value.isSymbolicLink()) return "symlink";
  if (value.isFile()) return "file";
  if (value.isDirectory()) return "directory";
  return "other";
}
function sha256(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }

/**
 * Built-in fallback port. Atomic no-replace publish uses a same-directory NTFS hard
 * link (CreateHardLinkW) so an existing name is never replaced; it is NOT a
 * MOVEFILE_WRITE_THROUGH publication and its name durability is unproven. The
 * writer lease is a create-new sentinel with dead-owner takeover, not LockFileEx.
 * This port therefore always reports `qualified: false` for effect authority.
 */
export function createNodeJournalNativePort(options: { now?: () => number; staleLockMs?: number } = {}): JournalNativePort {
  const now = options.now ?? Date.now;
  const staleLockMs = options.staleLockMs ?? 3_000;

  async function readLockOwner(lockPath: string): Promise<{ pid: number; token: string; ageMs: number } | undefined> {
    try {
      const info = await lstat(lockPath);
      if (!info.isFile() || info.isSymbolicLink()) return { pid: -1, token: "", ageMs: Number.POSITIVE_INFINITY };
      const bytes = await readFile(lockPath);
      if (bytes.byteLength > 1024) return { pid: -1, token: "", ageMs: now() - info.mtimeMs };
      const parsed = JSON.parse(bytes.toString("utf8")) as { pid?: unknown; token?: unknown };
      if (typeof parsed.pid !== "number" || typeof parsed.token !== "string") return { pid: -1, token: "", ageMs: now() - info.mtimeMs };
      return { pid: parsed.pid, token: parsed.token, ageMs: Math.max(0, now() - info.mtimeMs) };
    } catch { return undefined; }
  }

  async function stealIfDead(lockPath: string): Promise<boolean> {
    const stealPath = `${lockPath}.steal`;
    let claimed = false;
    try {
      const sentinel = await open(stealPath, "wx", 0o600);
      await sentinel.close();
      claimed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await lstat(stealPath).catch(() => undefined);
      if (info && now() - info.mtimeMs > staleLockMs * 4) { await unlink(stealPath).catch(() => {}); }
      return false;
    }
    try {
      const owner = await readLockOwner(lockPath);
      if (!owner) {
        // A just-created lock may not have its owner written yet. Never steal a fresh sentinel:
        // only an old unreadable lock is treated as abandoned, which preserves one writer.
        const info = await lstat(lockPath).catch(() => undefined);
        if (!info || now() - info.mtimeMs < staleLockMs) return false;
        await unlink(lockPath).catch(() => {});
        return true;
      }
      if (!pidAlive(owner.pid) && owner.ageMs >= staleLockMs) { await unlink(lockPath).catch(() => {}); return true; }
      return false;
    } finally {
      if (claimed) await unlink(stealPath).catch(() => {});
    }
  }

  return Object.freeze({
    contract: "app-pilot-journal-native-v1" as const,
    kind: "portable" as const,
    description: Object.freeze({
      lock: "portable-create-new" as const,
      publish: "portable-hardlink-no-replace" as const,
      flush: "node-fsync" as const,
      writeThrough: false,
      noReplace: true,
      lockFilePersistent: false,
      ownerAclVerified: false,
    }),
    async acquireWriterLock(lockPath: string): Promise<JournalLockHandle> {
      const token = randomBytes(16).toString("hex");
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const handle = await open(lockPath, "wx", 0o600);
          try {
            await handle.writeFile(JSON.stringify({ schema: 1, pid: process.pid, token, at: now() }));
            await handle.sync();
          } finally { await handle.close(); }
          // A concurrent stealer can unlink a just-created lock; the creator must confirm the
          // path still names its own token or it never reports ownership.
          const ownership = await readLockOwner(lockPath);
          if (!ownership || ownership.token !== token || ownership.pid !== process.pid) throw new JournalError("JOURNAL_WRITER_BUSY", "writer lease was taken during creation");
          return Object.freeze({ path: lockPath, token });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const stolen = await stealIfDead(lockPath);
          if (!stolen) throw new JournalError("JOURNAL_WRITER_BUSY", "another process holds the protected store writer lock");
        }
      }
      throw new JournalError("JOURNAL_WRITER_BUSY", "another process holds the protected store writer lock");
    },
    async releaseWriterLock(handle: JournalLockHandle): Promise<void> {
      const owner = await readLockOwner(handle.path);
      if (owner && owner.token && owner.token !== handle.token) throw new JournalError("JOURNAL_LOCK_OWNERSHIP_LOST", "writer lease was taken over before release");
      await unlink(handle.path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    },
    async createExclusive(filePath: string): Promise<JournalFileHandle> {
      const handle = await open(filePath, "wx", 0o600);
      return Object.freeze({ path: filePath, token: handle });
    },
    async writeAll(file: JournalFileHandle, bytes: Uint8Array): Promise<void> { await (file.token as FileHandle).writeFile(bytes); },
    async flushFile(file: JournalFileHandle): Promise<void> { await (file.token as FileHandle).sync(); },
    async closeFile(file: JournalFileHandle): Promise<void> { await (file.token as FileHandle).close(); },
    async publishNoReplace(tempPath: string, finalPath: string): Promise<"published" | "exists"> {
      if (path.dirname(tempPath) !== path.dirname(finalPath)) throw new JournalError("JOURNAL_PUBLICATION_FAILED", "publication must stay in the same directory");
      try { await link(tempPath, finalPath); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") return "exists";
        throw new JournalError("JOURNAL_PUBLICATION_FAILED", `no-replace publication failed (${String(code ?? "unknown")})`);
      }
      await unlink(tempPath).catch(() => { /* a leftover hard link is cleaned by recovery classification */ });
      return "published";
    },
    async remove(filePath: string): Promise<void> {
      await unlink(filePath).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    },
    async readBounded(filePath: string, maxBytes: number): Promise<Buffer> {
      const info = await lstat(filePath);
      if (!info.isFile() || info.isSymbolicLink() || info.size < 1 || info.size > maxBytes) throw new JournalError("JOURNAL_STORE_UNCLASSIFIABLE", "journal record is not a bounded regular file");
      const handle = await open(filePath, "r");
      try {
        const before = await handle.stat();
        if (!before.isFile() || before.size !== info.size) throw new JournalError("JOURNAL_STORE_UNCLASSIFIABLE", "journal record changed before read");
        const bytes = await handle.readFile();
        const after = await handle.stat();
        if (after.size !== before.size || bytes.byteLength !== after.size) throw new JournalError("JOURNAL_STORE_UNCLASSIFIABLE", "journal record changed during read");
        return bytes;
      } finally { await handle.close(); }
    },
    async list(directory: string) {
      const entries = await readdir(directory, { withFileTypes: true });
      return entries.map((entry) => ({ name: entry.name, kind: fileKind(entry), size: 0 }));
    },
    async stat(filePath: string) {
      try { const info = await lstat(filePath); return { kind: fileKind(info), size: info.size, mtimeMs: info.mtimeMs }; }
      catch { return undefined; }
    },
    async verifyOwnerAcl(): Promise<Readonly<{ verified: boolean; code: string }>> { return Object.freeze({ verified: false, code: "PORTABLE_PORT" }); },
  });
}

export type JournalWin32PortOptions = Readonly<{ executable: string; timeoutMs?: number; /** Canonical store root; every host path must stay under it. */ root?: string }>;

/** Internal refusal carrying the bounded host code; never exposed as a raw payload. */
class JournalHostRefusal extends Error {
  readonly code: string;
  constructor(hostCode: string) { super(`journal host refused (${hostCode})`); this.code = hostCode; this.name = "JournalHostRefusal"; }
}

type HostResponse = { readonly v?: unknown; readonly id?: unknown; readonly ok?: unknown; readonly code?: unknown } & Record<string, unknown>;
type PendingCall = { resolve(value: HostResponse): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };
const HOST_MAX_FRAME = 256 * 1024;
const HOST_PROTOCOL = "app-pilot-journal-host-v1";

/**
 * Win32 journal host client. The host is a separately versioned, bounded stdio
 * process that owns only the four required primitives; this client never substitutes
 * a normal rename, cross-volume copy or elevated access. It stays unqualified for
 * effect authority until an external crash/ACL proof is supplied.
 */
export function createWin32JournalNativePort(options: JournalWin32PortOptions): JournalNativePort {
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 60_000) throw new TypeError("journal host timeout is out of bounds");
  let child: ChildProcessWithoutNullStreams | undefined;
  let starting: Promise<ChildProcessWithoutNullStreams> | undefined;
  let buffer = Buffer.alloc(0);
  let nextId = 0;
  let locked = false;
  let closed = false;
  let probed: JournalNativeProbe | undefined;
  let stderr = "";
  const pending = new Map<number, PendingCall>();

  const failPending = (error: Error): void => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    pending.clear();
  };
  const onExit = (): void => { failPending(new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", `journal host exited (${stderr.slice(-120) || "no stderr"})`)); child = undefined; starting = undefined; locked = false; };

  function onData(chunk: Buffer): void {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32BE(0);
      if (length < 1 || length > HOST_MAX_FRAME) { failPending(new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", "journal host frame exceeds its bound")); child?.kill(); return; }
      if (buffer.length < 4 + length) return;
      const body = buffer.subarray(4, 4 + length);
      buffer = buffer.subarray(4 + length);
      let parsed: HostResponse;
      try { parsed = JSON.parse(body.toString("utf8")) as HostResponse; } catch { failPending(new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", "journal host returned malformed JSON")); child?.kill(); return; }
      const id = typeof parsed.id === "number" ? parsed.id : 0;
      const entry = pending.get(id);
      if (!entry) continue;
      clearTimeout(entry.timer); pending.delete(id); entry.resolve(parsed);
    }
  }

  async function assertExecutable(executable: string): Promise<void> {
    if (typeof executable !== "string" || !path.isAbsolute(executable)) throw new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", "journal host path must be absolute");
    const info = await lstat(executable).catch(() => undefined);
    if (!info || !info.isFile() || info.isSymbolicLink() || info.size < 1024) throw new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", "journal host executable is missing or unsafe");
    const handle = await open(executable, "r");
    try {
      const signature = Buffer.alloc(2);
      await handle.read(signature, 0, 2, 0);
      if (signature[0] !== 0x4d || signature[1] !== 0x5a) throw new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", "journal host executable is not a Windows image");
    } finally { await handle.close(); }
  }

  function send(proc: ChildProcessWithoutNullStreams, op: string, fields: Record<string, unknown>): Promise<HostResponse> {
    const id = ++nextId;
    const body = Buffer.from(JSON.stringify({ v: 1, id, op, ...fields }), "utf8");
    if (body.length < 1 || body.length > HOST_MAX_FRAME) return Promise.reject(new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", "journal host request exceeds its bound"));
    const frame = Buffer.allocUnsafe(body.length + 4);
    frame.writeUInt32BE(body.length, 0); body.copy(frame, 4);
    return new Promise<HostResponse>((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", "journal host request timed out")); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(frame, (error) => {
        if (!error) return;
        const entry = pending.get(id);
        if (!entry) return;
        clearTimeout(entry.timer); pending.delete(id); entry.reject(error);
      });
    });
  }

  async function ensure(): Promise<ChildProcessWithoutNullStreams> {
    if (closed) throw new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", "journal host was closed");
    if (child) return child;
    if (starting) return starting;
    if (process.platform !== "win32") throw new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", "Win32 journal host is only available on Windows");
    starting = (async () => {
      await assertExecutable(options.executable);
      const proc = spawn(options.executable, options.root ? ["--root", options.root] : [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false }) as ChildProcessWithoutNullStreams;
      child = proc;
      proc.stdout.on("data", onData);
      proc.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-1024); });
      proc.once("error", (error: Error) => failPending(new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", `journal host failed to start: ${error.message.slice(0, 120)}`)));
      proc.once("exit", onExit);
      let hello: HostResponse;
      try { hello = await send(proc, "hello", {}); }
      catch (error) { proc.kill(); child = undefined; throw error; }
      if (hello.ok !== true || hello.protocol !== HOST_PROTOCOL) { proc.kill(); child = undefined; throw new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", "journal host protocol mismatch"); }
      return proc;
    })();
    try { return await starting; } finally { starting = undefined; }
  }

  async function call(op: string, fields: Record<string, unknown>): Promise<HostResponse> {
    const response = await send(await ensure(), op, fields);
    if (response.ok !== true) throw new JournalHostRefusal(typeof response.code === "string" ? response.code : "HOST_FAILURE");
    return response;
  }
  function failure(error: unknown, code: JournalBlockedCode): never {
    if (error instanceof JournalHostRefusal) throw new JournalError(code, `journal host refused (${error.code})`);
    if (error instanceof JournalError) throw error;
    throw new JournalError(code, "journal host operation failed");
  }

  return Object.freeze({
    contract: "app-pilot-journal-native-v1" as const,
    kind: "win32" as const,
    description: Object.freeze({
      lock: "win32-lockfileex" as const,
      publish: "win32-movefileex-write-through" as const,
      flush: "win32-flushfilebuffers" as const,
      writeThrough: true,
      noReplace: true,
      lockFilePersistent: true,
      ownerAclVerified: false,
    }),
    async acquireWriterLock(lockPath: string): Promise<JournalLockHandle> {
      if (locked) {
        // Reconcile a previous unlock that did not complete; never assume it succeeded.
        try { await call("unlock", {}); locked = false; }
        catch { throw new JournalError("JOURNAL_WRITER_BUSY", "this journal host still owns the writer lock"); }
      }
      try { await call("lock", { path: lockPath }); }
      catch (error) { if (error instanceof JournalHostRefusal && (error.code === "WRITER_BUSY" || error.code === "LOCK_ALREADY_HELD")) throw new JournalError("JOURNAL_WRITER_BUSY", "another process holds the protected store writer lock"); failure(error, "JOURNAL_NATIVE_PORT_UNAVAILABLE"); }
      locked = true;
      return Object.freeze({ path: lockPath, token: randomBytes(16).toString("hex") });
    },
    async releaseWriterLock(): Promise<void> {
      if (!locked) return;
      // Keep ownership recorded until the host confirms the unlock: a failed RPC means the
      // LockFileEx lease may still be held, and pretending otherwise wedges every later writer.
      try { await call("unlock", {}); locked = false; }
      catch (error) {
        if (error instanceof JournalHostRefusal) throw new JournalError("JOURNAL_WRITER_BUSY", "the protected store writer lock could not be released");
        throw error;
      }
    },
    async createExclusive(filePath: string): Promise<JournalFileHandle> {
      try {
        const response = await call("open", { path: filePath });
        if (typeof response.handle !== "number") throw new JournalError("JOURNAL_PUBLICATION_FAILED", "journal host returned no file handle");
        return Object.freeze({ path: filePath, token: Object.freeze({ id: response.handle }) });
      } catch (error) { if (error instanceof JournalHostRefusal && error.code === "EXISTS") throw new JournalError("JOURNAL_RECORD_EXISTS", "journal host refused an existing name"); failure(error, "JOURNAL_PUBLICATION_FAILED"); }
    },
    async writeAll(file: JournalFileHandle, bytes: Uint8Array): Promise<void> {
      try { await call("write", { handle: handleId(file), data: Buffer.from(bytes).toString("base64") }); }
      catch (error) { failure(error, "JOURNAL_PUBLICATION_FAILED"); }
    },
    async flushFile(file: JournalFileHandle): Promise<void> {
      try { await call("flush", { handle: handleId(file) }); }
      catch (error) { failure(error, "JOURNAL_PUBLICATION_FAILED"); }
    },
    async closeFile(file: JournalFileHandle): Promise<void> {
      await call("close", { handle: handleId(file) }).catch(() => { /* the host also closes handles on exit */ });
    },
    async publishNoReplace(tempPath: string, finalPath: string): Promise<"published" | "exists"> {
      try { await call("publish", { temp: tempPath, final: finalPath }); return "published"; }
      catch (error) {
        if (error instanceof JournalHostRefusal && error.code === "EXISTS") return "exists";
        failure(error, "JOURNAL_PUBLICATION_FAILED");
      }
    },
    async remove(filePath: string): Promise<void> {
      await call("remove", { path: filePath }).catch(() => { /* absent files are already removed */ });
    },
    async readBounded(filePath: string, maxBytes: number): Promise<Buffer> {
      try {
        const response = await call("read", { path: filePath, max: maxBytes });
        if (typeof response.data !== "string") throw new JournalError("JOURNAL_STORE_UNCLASSIFIABLE", "journal host returned no data");
        const bytes = Buffer.from(response.data, "base64");
        if (bytes.byteLength < 1 || bytes.byteLength > maxBytes) throw new JournalError("JOURNAL_STORE_UNCLASSIFIABLE", "journal host read exceeded its bound");
        return bytes;
      } catch (error) { failure(error, "JOURNAL_STORE_UNCLASSIFIABLE"); }
    },
    async list(directory: string) {
      try {
        const response = await call("list", { path: directory });
        if (!Array.isArray(response.entries)) throw new JournalError("JOURNAL_STORE_UNCLASSIFIABLE", "journal host returned no directory entries");
        return response.entries.map((entry) => {
          const row = entry as Record<string, unknown>;
          if (typeof row.name !== "string" || !["file", "directory", "symlink", "other"].includes(String(row.kind))) throw new JournalError("JOURNAL_STORE_UNCLASSIFIABLE", "journal host returned an invalid entry");
          return Object.freeze({ name: row.name, kind: row.kind as "file" | "directory" | "symlink" | "other", size: typeof row.size === "number" ? row.size : 0 });
        });
      } catch (error) { failure(error, "JOURNAL_STORE_UNCLASSIFIABLE"); }
    },
    async stat(filePath: string) {
      try {
        const response = await call("stat", { path: filePath });
        if (response.exists !== true) return undefined;
        if (!["file", "directory", "symlink", "other"].includes(String(response.kind))) throw new JournalError("JOURNAL_STORE_UNCLASSIFIABLE", "journal host returned an invalid file kind");
        return Object.freeze({ kind: response.kind as "file" | "directory" | "symlink" | "other", size: typeof response.size === "number" ? response.size : 0, mtimeMs: typeof response.mtimeMs === "number" ? response.mtimeMs : 0 });
      } catch (error) { failure(error, "JOURNAL_STORE_UNCLASSIFIABLE"); }
    },
    async probe(storePath: string): Promise<JournalNativeProbe> {
      if (probed) return probed;
      try {
        const response = await call("probe", { path: storePath });
        if (response.protocol !== HOST_PROTOCOL || !response.primitives || typeof response.primitives !== "object") throw new JournalError("JOURNAL_NATIVE_PORT_UNAVAILABLE", "journal host probe is incomplete");
        const primitives = response.primitives as Record<string, unknown>;
        probed = Object.freeze({
          protocol: HOST_PROTOCOL,
          osBuild: String(response.osBuild ?? ""),
          filesystem: String(response.filesystem ?? ""),
          driveType: String(response.driveType ?? ""),
          volume: String(response.volume ?? ""),
          primitives: Object.freeze({ lockFileEx: primitives.lockFileEx === true, createFileW: primitives.createFileW === true, flushFileBuffers: primitives.flushFileBuffers === true, moveFileExW: primitives.moveFileExW === true, writeThrough: primitives.writeThrough === true, noReplace: primitives.noReplace === true }),
        });
        return probed;
      } catch (error) { failure(error, "JOURNAL_NATIVE_PORT_UNAVAILABLE"); }
    },
    async verifyOwnerAcl(storePath: string): Promise<Readonly<{ verified: boolean; code: string }>> {
      try {
        const response = await call("acl", { path: storePath });
        return Object.freeze({ verified: response.ownerAclVerified === true, code: typeof response.reason === "string" ? response.reason : "ACL_UNVERIFIABLE" });
      } catch (error) { return failure(error, "JOURNAL_STORE_OWNER_ACL_UNVERIFIED") as never; }
    },
    async close(): Promise<void> {
      closed = true;
      if (!child) return;
      const proc = child;
      // Bound the shutdown request: a wedged host must not delay the kill path.
      await Promise.race([send(proc, "shutdown", {}).catch(() => {}), new Promise<void>((resolve) => { const timer = setTimeout(resolve, 250); timer.unref?.(); })]);
      proc.stdin.end();
      await new Promise<void>((resolve) => { const timer = setTimeout(() => { proc.kill(); resolve(); }, 1_000); proc.once("exit", () => { clearTimeout(timer); resolve(); }); });
      child = undefined;
    },
  });
}

function handleId(file: JournalFileHandle): number {
  const token = file.token as { id?: unknown } | undefined;
  if (!token || typeof token.id !== "number" || !Number.isSafeInteger(token.id)) throw new JournalError("JOURNAL_PUBLICATION_FAILED", "journal file handle is invalid");
  return token.id;
}

export type JournalBinding = Readonly<{
  session: string;
  task: string;
  generation: string;
  target: string;
  route: string;
  branch: string;
  descriptor: string;
}>;

export type JournalIntentInput = Readonly<{
  run: string;
  attempt: string;
  binding: JournalBinding;
  evidenceRefs?: readonly string[];
  lifetimeMs?: number;
}>;

export type JournalIntentReceipt = Readonly<{
  run: string;
  attempt: string;
  sequence: 1;
  digest: string;
  receiptId: string;
  admittedAt: number;
  expiresAt: number;
  reservedBytes: number;
  durable: boolean;
  qualified: boolean;
  blocker: JournalBlockedCode | null;
}>;

export type JournalTerminalInput = Readonly<{
  outcome: JournalOutcome;
  delivery: JournalDelivery;
  code: string;
  evidenceRefs?: readonly string[];
}>;

export type JournalDrainInput = Readonly<{
  ack: JournalAck;
  released: boolean;
  code: string;
}>;

export type JournalAttemptState = Readonly<{
  run: string;
  attempt: string;
  status: "empty" | "open" | "undrained" | "settled" | "torn" | "corrupt";
  records: readonly { record: JournalRecordType; sequence: number; digest: string; issuedAt: number; code: string }[];
  /** Terminal outcome/delivery when a terminal record exists (optional for older readers). */
  terminal?: Readonly<{ code: string; outcome: JournalOutcome | null; delivery: JournalDelivery | null }> | null;
  bytes: number;
  reservationBytes: number;
  released: boolean;
  codes: readonly string[];
}>;

export type JournalStoreState = Readonly<{
  schema: 1;
  scannedAt: number;
  rootDigest: string;
  /** False only for a read-only inspection of a root that does not exist yet. */
  storePresent: boolean;
  attempts: readonly JournalAttemptState[];
  holds: readonly JournalHold[];
  /** The actual admission barrier (ack-filtered holds); unlike custody, an acknowledged hold is excluded. */
  admission: Readonly<{ blocked: boolean; holds: readonly JournalHold[] }>;
  usedBytes: number;
  reservedBytes: number;
  tempBytes: number;
  markerBytes: number;
  custody: "clear" | "held";
  effectsAllowed: boolean;
  blockers: readonly string[];
}>;

type JournalRecord = Readonly<{
  schema: 1;
  record: JournalRecordType;
  sequence: number;
  run: string;
  attempt: string;
  issuedAt: number;
  expiresAt: number;
  code: string;
  binding: JournalBinding;
  writer: string;
  evidenceRefs: readonly string[];
  reservation: Readonly<{ bytes: number; records: number; maxRecords: number }> | null;
  outcome: JournalOutcome | null;
  delivery: JournalDelivery | null;
  ack: JournalAck | null;
  released: boolean | null;
  digest: string;
}>;

type Scan = Readonly<{
  attempts: readonly JournalAttemptState[];
  holds: readonly JournalHold[];
  /** Held attempts whose outcome a human explicitly acknowledged as unknown. */
  acknowledged: ReadonlySet<string>;
  usedBytes: number;
  reservedBytes: number;
  /** Actual record bytes that are already covered by an outstanding reservation. */
  reservedOwnBytes: number;
  tempBytes: number;
  markerBytes: number;
}>;

type InternalReceipt = Readonly<{
  public: JournalIntentReceipt;
  token: string;
  writer: string;
  terminalDigest?: string;
  drained: boolean;
}>;

function boundedInput(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length > JOURNAL_LIMITS.maxIdLength || !OPAQUE_INPUT_RE.test(value)) throw new JournalError("JOURNAL_INVALID_RECORD", `${label} must be a bounded editable identifier`);
  return value;
}
function opaque(value: string): string { return sha256(value); }
function journalTag(prefix: "r" | "a", value: string): string { return `${prefix}-${sha256(value).slice(0, 24)}`; }
function code(value: unknown): string {
  if (typeof value !== "string" || !CODE_RE.test(value)) throw new JournalError("JOURNAL_INVALID_RECORD", "journal code is not bounded uppercase");
  return value;
}
function evidenceRefs(value: unknown): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > JOURNAL_LIMITS.maxEvidenceRefs || value.some((item) => typeof item !== "string" || !EVIDENCE_REF_RE.test(item))) throw new JournalError("JOURNAL_INVALID_RECORD", "evidence references must be bounded opaque IDs");
  return Object.freeze([...value]);
}
function timestamp(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 9_000_000_000_000_000) throw new JournalError("JOURNAL_INVALID_RECORD", `${label} is not a bounded timestamp`);
  return value as number;
}
function bindingRecord(value: unknown): JournalBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new JournalError("JOURNAL_INVALID_RECORD", "binding is not an object");
  const source = value as Record<string, unknown>;
  const keys = ["session", "task", "generation", "target", "route", "branch", "descriptor"] as const;
  if (Object.keys(source).length !== keys.length || keys.some((key) => !Object.hasOwn(source, key))) throw new JournalError("JOURNAL_INVALID_RECORD", "binding has an unexpected shape");
  return Object.freeze({
    session: boundedHash(source.session, "binding.session"),
    task: boundedHash(source.task, "binding.task"),
    generation: boundedHash(source.generation, "binding.generation"),
    target: boundedHash(source.target, "binding.target"),
    route: boundedHash(source.route, "binding.route"),
    branch: boundedHash(source.branch, "binding.branch"),
    descriptor: boundedHash(source.descriptor, "binding.descriptor"),
  });
}
function boundedHash(value: unknown, label: string): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) throw new JournalError("JOURNAL_INVALID_RECORD", `${label} is not an opaque hash`);
  return value;
}
/** Raw identifiers never reach disk; every binding value is stored as SHA-256. */
function bindingFromInput(value: JournalBinding): JournalBinding {
  return Object.freeze({
    session: opaque(boundedInput(value?.session, "binding.session")),
    task: opaque(boundedInput(value?.task, "binding.task")),
    generation: opaque(boundedInput(value?.generation, "binding.generation")),
    target: opaque(boundedInput(value?.target, "binding.target")),
    route: opaque(boundedInput(value?.route, "binding.route")),
    branch: opaque(boundedInput(value?.branch, "binding.branch")),
    descriptor: opaque(boundedInput(value?.descriptor, "binding.descriptor")),
  });
}

function recordBody(record: Omit<JournalRecord, "digest">): string {
  return JSON.stringify({
    schema: record.schema,
    record: record.record,
    sequence: record.sequence,
    run: record.run,
    attempt: record.attempt,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
    code: record.code,
    binding: {
      session: record.binding.session,
      task: record.binding.task,
      generation: record.binding.generation,
      target: record.binding.target,
      route: record.binding.route,
      branch: record.binding.branch,
      descriptor: record.binding.descriptor,
    },
    writer: record.writer,
    evidenceRefs: [...record.evidenceRefs],
    reservation: record.reservation ? { bytes: record.reservation.bytes, records: record.reservation.records, maxRecords: record.reservation.maxRecords } : null,
    outcome: record.outcome,
    delivery: record.delivery,
    ack: record.ack,
    released: record.released,
  });
}
function sealRecord(record: Omit<JournalRecord, "digest">): JournalRecord {
  return Object.freeze({ ...record, digest: sha256(recordBody(record)) });
}
function parseRecord(bytes: Buffer, expectedRun: string, expectedAttempt: string, expectedSequence: number, expectedType: JournalRecordType): JournalRecord {
  let raw: unknown;
  try { raw = JSON.parse(bytes.toString("utf8")); } catch { throw new JournalError("JOURNAL_INVALID_RECORD", "journal record is not valid JSON"); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new JournalError("JOURNAL_INVALID_RECORD", "journal record is not an object");
  const source = raw as Record<string, unknown>;
  const keys = ["schema", "record", "sequence", "run", "attempt", "issuedAt", "expiresAt", "code", "binding", "writer", "evidenceRefs", "reservation", "outcome", "delivery", "ack", "released", "digest"] as const;
  if (Object.keys(source).length !== keys.length || keys.some((key) => !Object.hasOwn(source, key))) throw new JournalError("JOURNAL_INVALID_RECORD", "journal record has an unexpected shape");
  if (source.schema !== 1 || source.record !== expectedType || source.sequence !== expectedSequence) throw new JournalError("JOURNAL_INVALID_RECORD", "journal record type or sequence mismatch");
  if (source.run !== expectedRun || source.attempt !== expectedAttempt) throw new JournalError("JOURNAL_INVALID_RECORD", "journal record binding mismatch");
  const parsed: Omit<JournalRecord, "digest"> = {
    schema: 1,
    record: expectedType,
    sequence: expectedSequence,
    run: expectedRun,
    attempt: expectedAttempt,
    issuedAt: timestamp(source.issuedAt, "issuedAt"),
    expiresAt: timestamp(source.expiresAt, "expiresAt"),
    code: code(source.code),
    binding: bindingRecord(source.binding),
    writer: boundedHash(source.writer, "writer"),
    evidenceRefs: evidenceRefs(source.evidenceRefs),
    reservation: null,
    outcome: null,
    delivery: null,
    ack: null,
    released: null,
  };
  let reservation: JournalRecord["reservation"] = null;
  let outcome: JournalRecord["outcome"] = null;
  let delivery: JournalRecord["delivery"] = null;
  let ack: JournalRecord["ack"] = null;
  let released: JournalRecord["released"] = null;
  if (parsed.expiresAt < parsed.issuedAt || parsed.expiresAt - parsed.issuedAt > JOURNAL_LIMITS.maxIntentLifetimeMs) throw new JournalError("JOURNAL_INVALID_RECORD", "journal record lifetime is out of bounds");
  if (expectedType === "intent") {
    const rawReservation = source.reservation;
    if (!rawReservation || typeof rawReservation !== "object" || Array.isArray(rawReservation)) throw new JournalError("JOURNAL_INVALID_RECORD", "intent reservation is missing");
    const r = rawReservation as Record<string, unknown>;
    if (Object.keys(r).length !== 3 || !Number.isSafeInteger(r.bytes) || (r.bytes as number) < 1 || (r.bytes as number) > JOURNAL_LIMITS.sharedMaxBytes || !Number.isSafeInteger(r.records) || (r.records as number) < 1 || (r.records as number) > JOURNAL_LIMITS.attemptMaxRecords || r.maxRecords !== JOURNAL_LIMITS.attemptMaxRecords) throw new JournalError("JOURNAL_INVALID_RECORD", "intent reservation is out of bounds");
    if (source.outcome !== null || source.delivery !== null || source.ack !== null || source.released !== null) throw new JournalError("JOURNAL_INVALID_RECORD", "intent carries terminal fields");
    reservation = Object.freeze({ bytes: r.bytes as number, records: r.records as number, maxRecords: r.maxRecords });
  } else if (expectedType === "terminal") {
    if (source.reservation !== null || source.ack !== null || source.released !== null) throw new JournalError("JOURNAL_INVALID_RECORD", "terminal carries intent/drain fields");
    if (typeof source.outcome !== "string" || !OUTCOMES.includes(source.outcome as JournalOutcome) || typeof source.delivery !== "string" || !DELIVERIES.includes(source.delivery as JournalDelivery)) throw new JournalError("JOURNAL_INVALID_RECORD", "terminal outcome/delivery is invalid");
    outcome = source.outcome as JournalOutcome;
    delivery = source.delivery as JournalDelivery;
  } else {
    if (source.reservation !== null || source.outcome !== null || source.delivery !== null || typeof source.ack !== "string" || !ACKS.includes(source.ack as JournalAck) || typeof source.released !== "boolean") throw new JournalError("JOURNAL_INVALID_RECORD", "drain record is invalid");
    ack = source.ack as JournalAck;
    released = source.released;
  }
  const sealed = sealRecord({ ...parsed, reservation, outcome, delivery, ack, released });
  if (source.digest !== sealed.digest) throw new JournalError("JOURNAL_INVALID_RECORD", "journal record digest mismatch");
  return sealed;
}

/**
 * Acknowledgement markers are versioned independently of the attempt records.
 * Schema 2 binds the human acknowledgement to the exact last record digest of
 * the attempt it acknowledges; a schema-1 marker (or a schema-2 marker whose
 * digest no longer matches) is retained as evidence but never clears admission.
 */
function markerDigest(content: Omit<MarkerV1, "digest">): string {
  return sha256(JSON.stringify({ schema: 1, run: content.run, attempt: content.attempt, code: content.code, createdAt: content.createdAt, reservationBytes: content.reservationBytes, sequence: content.sequence }));
}
function markerDigestV2(content: Omit<MarkerV2, "digest">): string {
  return sha256(JSON.stringify({ schema: 2, run: content.run, attempt: content.attempt, code: content.code, createdAt: content.createdAt, reservationBytes: content.reservationBytes, sequence: content.sequence, recordDigest: content.recordDigest }));
}
type MarkerV1 = Readonly<{ schema: 1; run: string | null; attempt: string | null; code: string; createdAt: number; reservationBytes: number; sequence: number; digest: string }>;
type MarkerV2 = Readonly<{ schema: 2; run: string | null; attempt: string | null; code: string; createdAt: number; reservationBytes: number; sequence: number; recordDigest: string; digest: string }>;
type Marker = MarkerV1 | MarkerV2;

export class AppPilotExecutionJournal {
  readonly root: string;
  readonly lockPath: string;
  readonly #port: JournalNativePort;
  readonly #qualification: JournalQualification | undefined;
  readonly #limits: typeof JOURNAL_LIMITS;
  readonly #now: () => number;
  readonly #receipts = new Map<string, InternalReceipt>();
  #fenced: { reason: string; at: number } | undefined;
  #closed = false;
  /** Construction-time beta policy; never a per-effect caller flag. */
  readonly #betaEffects: boolean;
  #acknowledged = new Set<string>();
  /** Live owner/DACL proof from the native host; never a configuration or fixture claim. */
  #aclVerified = false;

  constructor(root: string, options: { nativePort?: JournalNativePort; qualification?: unknown; betaUnqualifiedEffects?: boolean; now?: () => number; limits?: Partial<Pick<typeof JOURNAL_LIMITS, "sharedMaxBytes" | "attemptMaxBytes" | "attemptMaxRecords" | "retentionMs">> } = {}) {
    if (typeof root !== "string" || !path.isAbsolute(root)) throw new TypeError("journal root must be an absolute protected directory");
    this.root = path.resolve(root);
    this.lockPath = path.join(this.root, LOCK_NAME);
    this.#port = options.nativePort ?? createNodeJournalNativePort();
    this.#betaEffects = options.betaUnqualifiedEffects === true;
    if (options.qualification !== undefined) {
      const qualification = validateJournalQualification(options.qualification);
      if (!qualification) throw new TypeError("journal qualification is invalid or does not prove the supported tuple");
      this.#qualification = qualification;
    }
    const limits = { ...JOURNAL_LIMITS, ...options.limits };
    if (!Number.isSafeInteger(limits.sharedMaxBytes) || limits.sharedMaxBytes < JOURNAL_RESERVATION_BYTES || !Number.isSafeInteger(limits.attemptMaxBytes) || limits.attemptMaxBytes < JOURNAL_RESERVATION_BYTES || !Number.isSafeInteger(limits.attemptMaxRecords) || limits.attemptMaxRecords < 3 || !Number.isSafeInteger(limits.retentionMs) || limits.retentionMs < 1000 || limits.retentionMs > JOURNAL_LIMITS.retentionMs) throw new TypeError("journal limits are out of bounds");
    this.#limits = Object.freeze(limits);
    this.#now = options.now ?? Date.now;
  }

  get qualification(): JournalQualification | undefined { return this.#qualification; }

  /** Construction-time policy: beta effects are still not durable/qualified. */
  get betaEffectsEnabled(): boolean { return this.#betaEffects; }

  /**
   * Passive port/qualification classification for diagnostics. It performs no I/O,
   * opens no store and never claims that a clear store exists; `qualified` is only
   * the configured port+proof tuple that admission will additionally re-check.
   */
  describe(): Readonly<{ port: "win32" | "portable"; qualified: boolean; writeThrough: boolean; noReplace: boolean; lockFilePersistent: boolean; ownerAclVerified: boolean }> {
    const description = this.#port.description;
    const qualified = this.#qualification !== undefined && this.#port.kind === "win32" && description.writeThrough && description.noReplace && description.lockFilePersistent && this.#aclVerified;
    return Object.freeze({ port: this.#port.kind, qualified, writeThrough: description.writeThrough, noReplace: description.noReplace, lockFilePersistent: description.lockFilePersistent, ownerAclVerified: this.#aclVerified });
  }

  /**
   * Bootstrap the store root and prove the live security tuple before the writer lock is taken.
   * A supplied qualification is bound to the actual OS build, filesystem, fixed volume and
   * owner-only DACL; anything mismatched refuses admission rather than trusting a record.
   */
  async #proveStore(): Promise<void> {
    if (this.#port.kind !== "win32") return;
    const proof = this.#port.verifyOwnerAcl
      ? await this.#port.verifyOwnerAcl(this.root).catch(() => Object.freeze({ verified: false, code: "ACL_UNVERIFIABLE" }))
      : Object.freeze({ verified: this.#port.description.ownerAclVerified === true, code: this.#port.description.ownerAclVerified ? "OWNER_ONLY_DACL" : "ACL_UNPROVED" });
    this.#aclVerified = proof.verified;
    if (!proof.verified) throw new JournalError("JOURNAL_STORE_OWNER_ACL_UNVERIFIED", `owner ACL proof failed (${proof.code})`);
    if (this.#qualification && this.#port.probe) {
      const probe = await this.#port.probe(this.root).catch(() => undefined);
      if (!probe) throw new JournalError("JOURNAL_QUALIFICATION_MISMATCH", "the live journal host tuple could not be probed");
      const q = this.#qualification;
      if (probe.osBuild !== q.osBuild || probe.filesystem !== q.filesystem || probe.volume !== q.volume || q.storage !== "local-fixed" || probe.driveType !== "Fixed") throw new JournalError("JOURNAL_QUALIFICATION_MISMATCH", "the live store tuple does not match the qualification record");
    }
  }

  /** Read-only classification of the protected store; serialized under the writer lock. */
  async inspect(options: Readonly<{ readOnly?: boolean }> = {}): Promise<JournalStoreState> {
    this.#assertOpen();
    const readOnly = options.readOnly === true;
    if (readOnly) {
      const info = await this.#port.stat(this.root).catch(() => undefined);
      if (!info || info.kind !== "directory") return this.#missingState();
    }
    if (!readOnly) await this.#ensureRoot();
    await this.#proveStore();
    return this.#withWriter(async () => {
      if (!readOnly) await this.#ensureRoot();
      const scan = await this.#scanLocked(readOnly);
      return this.#state(scan);
    });
  }

  /**
   * Admit one attempt. Under the writer lock: classify the whole store, refuse any
   * unresolved custody/marker, account reservations and capsules, then durably
   * publish sequence 1. Nothing is written before the barrier passes.
   */
  async admitIntent(input: JournalIntentInput): Promise<JournalIntentReceipt> {
    this.#assertOpen();
    if (this.#fenced) throw new JournalError("JOURNAL_FENCED", "execution journal is fenced");
    await this.#ensureRoot();
    await this.#proveStore();
    const runSource = boundedInput(input?.run, "run");
    const attemptSource = boundedInput(input?.attempt, "attempt");
    const run = journalTag("r", runSource);
    const attempt = journalTag("a", `${runSource}\u0000${attemptSource}`);
    const binding = bindingFromInput(input?.binding);
    const refs = evidenceRefs(input?.evidenceRefs);
    const lifetime = input?.lifetimeMs ?? JOURNAL_LIMITS.defaultIntentLifetimeMs;
    if (!Number.isSafeInteger(lifetime) || lifetime < 1 || lifetime > JOURNAL_LIMITS.maxIntentLifetimeMs) throw new JournalError("JOURNAL_INVALID_RECORD", "intent lifetime is out of bounds");
    const token = randomBytes(32).toString("hex");
    const writer = sha256(token);
    const admittedAt = this.#now();
    const expiresAt = admittedAt + lifetime;
    const reservation = Object.freeze({ bytes: JOURNAL_RESERVATION_BYTES, records: 3, maxRecords: JOURNAL_LIMITS.attemptMaxRecords });

    return this.#withWriter(async () => {
      await this.#ensureRoot();
      let scan = await this.#scanLocked();
      scan = await this.#retentionSweep(scan);
      const barriers = [...scan.holds, ...scan.attempts.filter((state) => (state.status === "open" || state.status === "undrained") && !scan.acknowledged.has(`${state.run}/${state.attempt}`)).map((state) => ({ code: "JOURNAL_CUSTODY_HELD" as const, run: state.run, attempt: state.attempt, ref: state.records.at(-1)?.digest ?? state.attempt }))];
      if (barriers.length) throw new JournalError("JOURNAL_CUSTODY_HELD", `unresolved custody blocks admission (${barriers[0]!.code})`);
      if (scan.usedBytes - scan.reservedOwnBytes + scan.reservedBytes + reservation.bytes > this.#limits.sharedMaxBytes) throw new JournalError("JOURNAL_CAP_REACHED", "shared journal cap including outstanding reservations would be exceeded");

      const attemptDirectory = path.join(this.root, run, attempt);
      await this.#ensureAttemptDirectory(attemptDirectory);
      const existing = await this.#port.stat(path.join(attemptDirectory, RECORD_FILES[0]));
      if (existing) throw new JournalError("JOURNAL_RECORD_EXISTS", "intent record already exists; never overwrite an immutable sequence");

      const record = sealRecord({ schema: 1, record: "intent", sequence: 1, run, attempt, issuedAt: admittedAt, expiresAt, code: "INTENT_ADMITTED", binding, writer, evidenceRefs: refs, reservation, outcome: null, delivery: null, ack: null, released: null });
      await this.#publishRecord(attemptDirectory, RECORD_FILES[0], record);
      const published = await this.#readRecord(path.join(attemptDirectory, RECORD_FILES[0]), run, attempt, 1, "intent");
      if (published.digest !== record.digest) throw new JournalError("JOURNAL_PUBLICATION_FAILED", "intent read-back digest mismatch");

      const qualified = this.#port.kind === "win32" && this.#qualification !== undefined && this.#port.description.writeThrough && this.#port.description.noReplace && this.#port.description.lockFilePersistent && this.#aclVerified;
      const publicReceipt: JournalIntentReceipt = Object.freeze({
        run, attempt, sequence: 1 as const, digest: record.digest,
        receiptId: sha256(`${run}\u0000${attempt}\u0000${record.digest}\u0000${writer}`),
        admittedAt, expiresAt, reservedBytes: reservation.bytes, durable: qualified, qualified,
        blocker: qualified ? null : "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY",
      });
      this.#receipts.set(publicReceipt.receiptId, { public: publicReceipt, token, writer, drained: false });
      return publicReceipt;
    });
  }

  /** Durable terminal receipt. A failed append leaves the intent open and custody retained. */
  async appendTerminal(receipt: JournalIntentReceipt, input: JournalTerminalInput): Promise<{ digest: string; durable: boolean }> {
    this.#assertOpen();
    const internal = this.#internalReceipt(receipt);
    if (internal.terminalDigest) throw new JournalError("JOURNAL_OUT_OF_ORDER", "terminal receipt was already published");
    if (typeof input?.outcome !== "string" || !OUTCOMES.includes(input.outcome) || typeof input.delivery !== "string" || !DELIVERIES.includes(input.delivery)) throw new JournalError("JOURNAL_INVALID_RECORD", "terminal outcome/delivery is invalid");
    const terminalCode = code(input.code);
    const refs = evidenceRefs(input.evidenceRefs);
    const issuedAt = this.#now();
    // A terminal receipt is still truthful after the effect lease expired (the effect
    // gate already fences new work); refusing it would strand custody permanently.

    return this.#withWriter(async () => {
      const attemptDirectory = path.join(this.root, receipt.run, receipt.attempt);
      await this.#assertAttemptDirectory(attemptDirectory);
      const intent = await this.#readRecord(path.join(attemptDirectory, RECORD_FILES[0]), receipt.run, receipt.attempt, 1, "intent");
      if (intent.digest !== receipt.digest || intent.writer !== internal.writer) throw new JournalError("JOURNAL_UNKNOWN_RECEIPT", "intent receipt no longer matches the protected store");
      if (await this.#port.stat(path.join(attemptDirectory, RECORD_FILES[2]))) throw new JournalError("JOURNAL_OUT_OF_ORDER", "drain exists without the expected terminal ordering");
      if (await this.#port.stat(path.join(attemptDirectory, RECORD_FILES[1]))) throw new JournalError("JOURNAL_OUT_OF_ORDER", "terminal receipt already exists");
      const record = sealRecord({ schema: 1, record: "terminal", sequence: 2, run: receipt.run, attempt: receipt.attempt, issuedAt, expiresAt: Math.min(receipt.expiresAt + JOURNAL_LIMITS.maxIntentLifetimeMs, issuedAt + JOURNAL_LIMITS.maxIntentLifetimeMs), code: terminalCode, binding: intent.binding, writer: internal.writer, evidenceRefs: refs, reservation: null, outcome: input.outcome, delivery: input.delivery, ack: null, released: null });
      try {
        await this.#publishRecord(attemptDirectory, RECORD_FILES[1], record);
        const published = await this.#readRecord(path.join(attemptDirectory, RECORD_FILES[1]), receipt.run, receipt.attempt, 2, "terminal");
        if (published.digest !== record.digest) throw new JournalError("JOURNAL_PUBLICATION_FAILED", "terminal read-back digest mismatch");
      } catch (error) {
        await this.#writeMarker(receipt.run, receipt.attempt, "JOURNAL_PUBLICATION_FAILED", receipt.reservedBytes, 2).catch(() => {});
        throw error;
      }
      const updated: InternalReceipt = { ...internal, terminalDigest: record.digest };
      this.#receipts.set(receipt.receiptId, updated);
      return { digest: record.digest, durable: receipt.durable };
    });
  }

  /** A durable `drained` record releases the reservation under the lock; it never restores authority. */
  async appendDrain(receipt: JournalIntentReceipt, input: JournalDrainInput): Promise<{ digest: string; released: boolean; durable: boolean }> {
    this.#assertOpen();
    const internal = this.#internalReceipt(receipt);
    if (typeof input?.ack !== "string" || !ACKS.includes(input.ack) || typeof input.released !== "boolean" || input.released !== (input.ack === "drained")) throw new JournalError("JOURNAL_INVALID_RECORD", "drain acknowledgement must match release state");
    const drainCode = code(input.code);
    if (!internal.terminalDigest) throw new JournalError("JOURNAL_OUT_OF_ORDER", "drain cannot precede a durable terminal receipt");
    const issuedAt = this.#now();

    return this.#withWriter(async () => {
      const attemptDirectory = path.join(this.root, receipt.run, receipt.attempt);
      await this.#assertAttemptDirectory(attemptDirectory);
      const intent = await this.#readRecord(path.join(attemptDirectory, RECORD_FILES[0]), receipt.run, receipt.attempt, 1, "intent");
      const terminal = await this.#readRecord(path.join(attemptDirectory, RECORD_FILES[1]), receipt.run, receipt.attempt, 2, "terminal");
      if (intent.digest !== receipt.digest || intent.writer !== internal.writer || terminal.digest !== internal.terminalDigest) throw new JournalError("JOURNAL_UNKNOWN_RECEIPT", "custody receipt no longer matches the protected store");
      if (await this.#port.stat(path.join(attemptDirectory, RECORD_FILES[2]))) throw new JournalError("JOURNAL_OUT_OF_ORDER", "drain receipt was already published");
      const record = sealRecord({ schema: 1, record: "drain", sequence: 3, run: receipt.run, attempt: receipt.attempt, issuedAt, expiresAt: issuedAt + JOURNAL_LIMITS.maxIntentLifetimeMs, code: drainCode, binding: intent.binding, writer: internal.writer, evidenceRefs: Object.freeze([]), reservation: null, outcome: null, delivery: null, ack: input.ack, released: input.released });
      try {
        await this.#publishRecord(attemptDirectory, RECORD_FILES[2], record);
        const published = await this.#readRecord(path.join(attemptDirectory, RECORD_FILES[2]), receipt.run, receipt.attempt, 3, "drain");
        if (published.digest !== record.digest) throw new JournalError("JOURNAL_PUBLICATION_FAILED", "drain read-back digest mismatch");
      } catch (error) {
        await this.#writeMarker(receipt.run, receipt.attempt, "JOURNAL_PUBLICATION_FAILED", 0, 3).catch(() => {});
        throw error;
      }
      if (input.released) {
        await this.#removeMarker(receipt.run, receipt.attempt);
        this.#receipts.set(receipt.receiptId, { ...internal, drained: true });
      } else {
        await this.#writeMarker(receipt.run, receipt.attempt, "JOURNAL_CUSTODY_HELD", 0, 3).catch(() => {});
      }
      return { digest: record.digest, released: input.released, durable: receipt.durable };
    });
  }

  /**
   * Effect authority requires a durable/qualified intent ACK, an unexpired lease and
   * an unfenced journal. A drain never restores this permission.
   */
  effectDecision(receipt?: JournalIntentReceipt): { allowed: boolean; reason: string } {
    if (this.#closed) return { allowed: false, reason: "JOURNAL_CLOSED" };
    if (this.#fenced) return { allowed: false, reason: "JOURNAL_FENCED" };
    if (!receipt) return { allowed: false, reason: "JOURNAL_NO_DURABLE_INTENT" };
    const internal = this.#receipts.get(receipt.receiptId);
    if (!internal || internal.public.digest !== receipt.digest) return { allowed: false, reason: "JOURNAL_STALE_RECEIPT" };
    if (internal.drained) return { allowed: false, reason: "JOURNAL_NO_DURABLE_INTENT" };
    if (this.#acknowledged.has(`${receipt.run}/${receipt.attempt}`)) return { allowed: false, reason: "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN" };
    const hostOk = this.#port.kind === "win32" && this.#port.description.writeThrough && this.#port.description.noReplace && this.#port.description.lockFilePersistent && this.#aclVerified;
    if (!hostOk) return { allowed: false, reason: "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY" };
    if (this.#now() >= receivingExpiry(internal.public)) return { allowed: false, reason: "JOURNAL_INTENT_EXPIRED" };
    if (this.#betaEffects) return { allowed: true, reason: "JOURNAL_BETA_UNQUALIFIED_EFFECT" };
    if (!this.#qualification || !internal.public.durable || !internal.public.qualified) return { allowed: false, reason: "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY" };
    return { allowed: true, reason: "JOURNAL_INTENT_DURABLE" };
  }

  /** Explicit human acknowledgment that a held attempt's outcome is unknown. It never settles the
   * attempt, never removes its records, and never authorizes another effect on it. */
  async acknowledgeUnknownAttempt(input: Readonly<{ run: string; attempt: string; expectedRecordDigest: string; confirmation: string }>): Promise<Readonly<{ acknowledged: true; run: string; attempt: string; recordDigest: string; held: true }>> {
    this.#assertOpen();
    if (this.#fenced) throw new JournalError("JOURNAL_FENCED", "execution journal is fenced");
    if (!/^[a-f0-9]{64}$/u.test(input.expectedRecordDigest)) throw new JournalError("JOURNAL_INVALID_RECORD", "custody acknowledgment requires the exact record digest");
    const expected = `ACKNOWLEDGE UNKNOWN ${input.run}/${input.attempt}`;
    if (typeof input.confirmation !== "string" || input.confirmation !== expected) throw new JournalError("JOURNAL_INVALID_RECORD", "custody acknowledgment requires the exact typed phrase");
    await this.#proveStore();
    return this.#withWriter(async () => {
      const scan = await this.#scanLocked();
      const attempt = scan.attempts.find((state) => state.run === input.run && state.attempt === input.attempt && (state.status === "open" || state.status === "undrained"));
      if (!attempt) throw new JournalError("JOURNAL_UNKNOWN_RECEIPT", "no held attempt matches this acknowledgment");
      const recordDigest = attempt.records.at(-1)?.digest;
      if (!recordDigest) throw new JournalError("JOURNAL_UNKNOWN_RECEIPT", "the held attempt has no verifiable record digest");
      if (recordDigest !== input.expectedRecordDigest) throw new JournalError("JOURNAL_DIGEST_MISMATCH", "the held attempt last record digest changed; refresh the operator view");
      if (scan.holds.some((hold) => hold.run === input.run && hold.attempt === input.attempt && hold.code !== "JOURNAL_CUSTODY_HELD")) throw new JournalError("JOURNAL_CUSTODY_HELD", "torn, corrupt or unclassifiable metadata for this attempt cannot be acknowledged");
      const markers = await this.#port.list(path.join(this.root, RECONCILIATION_DIR)).catch(() => []);
      for (const marker of markers) {
        if (marker.kind !== "file" || !MARKER_NAME_RE.test(marker.name)) continue;
        const parsed = await this.#readMarker(path.join(this.root, RECONCILIATION_DIR, marker.name)).catch(() => undefined);
        if (!parsed || parsed.run !== input.run || parsed.attempt !== input.attempt || parsed.code !== "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN") continue;
        if (parsed.schema === 2 && parsed.recordDigest === recordDigest) throw new JournalError("JOURNAL_ACKNOWLEDGEMENT_REPLAY", "this attempt was already acknowledged");
        if (parsed.schema === 2) throw new JournalError("JOURNAL_ACKNOWLEDGEMENT_CONFLICT", "a different digest-bound acknowledgement already exists for this attempt");
      }
      await this.#writeMarker(input.run, input.attempt, "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN", 0, 0, recordDigest);
      const verified = await this.#scanLocked();
      if (!verified.acknowledged.has(`${input.run}/${input.attempt}`)) throw new JournalError("JOURNAL_PUBLICATION_FAILED", "the acknowledgement marker was not classified for this attempt");
      return Object.freeze({ acknowledged: true as const, run: input.run, attempt: input.attempt, recordDigest, held: true as const });
    });
  }

  fence(reason: string): void {
    if (typeof reason !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(reason)) throw new JournalError("JOURNAL_INVALID_RECORD", "fence reason is not a bounded code");
    this.#fenced = { reason: reason.toUpperCase(), at: this.#now() };
  }
  get fencedReason(): string | undefined { return this.#fenced?.reason; }

  async close(): Promise<void> {
    this.#closed = true;
    this.#receipts.clear();
    await this.#port.close?.().catch(() => { /* host shutdown is best effort; stdin EOF also closes it */ });
  }

  #assertOpen(): void { if (this.#closed) throw new JournalError("JOURNAL_CLOSED", "execution journal is closed"); }
  #internalReceipt(receipt: JournalIntentReceipt): InternalReceipt {
    const internal = receipt && typeof receipt.receiptId === "string" ? this.#receipts.get(receipt.receiptId) : undefined;
    if (!internal || internal.public.digest !== receipt.digest || internal.public.run !== receipt.run || internal.public.attempt !== receipt.attempt) throw new JournalError("JOURNAL_UNKNOWN_RECEIPT", "no admitted receipt owns this journal attempt");
    return internal;
  }

  async #withWriter<T>(operation: () => Promise<T>): Promise<T> {
    const handle = await this.#port.acquireWriterLock(this.lockPath);
    try { return await operation(); }
    finally { await this.#port.releaseWriterLock(handle).catch(() => { /* ownership loss is surfaced by the next admission */ }); }
  }

  async #ensureRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await lstat(this.root).catch(() => undefined);
    if (!info || !info.isDirectory() || info.isSymbolicLink()) throw new JournalError("JOURNAL_STORE_REDIRECTED", "journal root is not a plain directory");
    const resolved = path.resolve(await realpath(this.root));
    if (resolved.toLowerCase() !== this.root.toLowerCase()) throw new JournalError("JOURNAL_STORE_REDIRECTED", "journal root resolves through a redirect");
    if (process.platform !== "win32") {
      await chmod(this.root, 0o700).catch(() => {});
      const mode = (await stat(this.root)).mode;
      if ((mode & 0o077) !== 0) throw new JournalError("JOURNAL_STORE_OWNER_ACL_UNVERIFIED", "journal root is accessible to other users");
    }
  }

  async #ensureAttemptDirectory(directory: string): Promise<void> {
    const runDirectory = path.dirname(directory);
    for (const target of [runDirectory, directory]) {
      await mkdir(target, { recursive: true, mode: 0o700 });
      const info = await lstat(target);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new JournalError("JOURNAL_STORE_REDIRECTED", "journal attempt path is not a plain directory");
      if (process.platform !== "win32") await chmod(target, 0o700).catch(() => {});
    }
    if (path.dirname(directory) !== runDirectory || path.dirname(runDirectory) !== this.root) throw new JournalError("JOURNAL_STORE_REDIRECTED", "journal attempt path escaped the protected root");
  }
  async #assertAttemptDirectory(directory: string): Promise<void> {
    const info = await lstat(directory).catch(() => undefined);
    if (!info || !info.isDirectory() || info.isSymbolicLink()) throw new JournalError("JOURNAL_STORE_UNCLASSIFIABLE", "journal attempt directory is missing or redirected");
    if (path.dirname(directory) !== path.join(this.root, path.basename(path.dirname(directory))) || path.dirname(path.dirname(directory)) !== this.root) throw new JournalError("JOURNAL_STORE_REDIRECTED", "journal attempt path escaped the protected root");
  }

  async #publishRecord(attemptDirectory: string, name: string, record: JournalRecord): Promise<void> {
    await this.#assertAttemptDirectory(attemptDirectory);
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    if (bytes.byteLength > JOURNAL_LIMITS.maxRecordBytes) throw new JournalError("JOURNAL_INVALID_RECORD", "journal record exceeds the fixed record bound");
    const temp = path.join(attemptDirectory, `.${record.record}-${randomBytes(8).toString("hex")}.tmp`);
    const handle = await this.#port.createExclusive(temp);
    try {
      await this.#port.writeAll(handle, bytes);
      await this.#port.flushFile(handle);
    } finally { await this.#port.closeFile(handle).catch(() => {}); }
    const outcome = await this.#port.publishNoReplace(temp, path.join(attemptDirectory, name)).catch(async (error: unknown) => {
      // This owner created the temp and the record was not published; remove it so a
      // same-owner retry is not misclassified as a torn crash write. A process crash
      // still leaves the temp behind for recovery to classify.
      await this.#port.remove(temp).catch(() => {});
      throw error;
    });
    if (outcome === "exists") {
      await this.#port.remove(temp).catch(() => {});
      throw new JournalError("JOURNAL_RECORD_EXISTS", "immutable journal sequence already exists");
    }
  }

  async #readRecord(file: string, run: string, attempt: string, sequence: number, type: JournalRecordType): Promise<JournalRecord> {
    const bytes = await this.#port.readBounded(file, JOURNAL_LIMITS.maxRecordBytes);
    return parseRecord(bytes, run, attempt, sequence, type);
  }

  async #scanLocked(readOnly = false): Promise<Scan> {
    const holds: JournalHold[] = [];
    const attempts: JournalAttemptState[] = [];
    const acknowledged = new Set<string>();
    let usedBytes = 0, reservedBytes = 0, reservedOwnBytes = 0, tempBytes = 0, markerBytes = 0;
    const rootEntries = await this.#port.list(this.root).catch(() => undefined);
    if (!rootEntries) throw new JournalError("JOURNAL_STORE_UNCLASSIFIABLE", "journal root cannot be listed");
    const lockInfo = await this.#port.stat(this.lockPath);
    if (lockInfo && lockInfo.kind !== "file") holds.push({ code: "JOURNAL_UNCLASSIFIABLE_METADATA", run: null, attempt: null, ref: sha256(LOCK_NAME) });
    const reconciliationInfo = await this.#port.stat(path.join(this.root, RECONCILIATION_DIR));
    if (reconciliationInfo && reconciliationInfo.kind !== "directory") holds.push({ code: "JOURNAL_UNCLASSIFIABLE_METADATA", run: null, attempt: null, ref: sha256(RECONCILIATION_DIR) });
    for (const entry of rootEntries) {
      if (entry.name === LOCK_NAME || entry.name === RECONCILIATION_DIR) continue;
      const runPath = path.join(this.root, entry.name);
      if (entry.kind !== "directory" || !RUN_TAG_RE.test(entry.name)) { holds.push({ code: "JOURNAL_UNCLASSIFIABLE_METADATA", run: null, attempt: null, ref: sha256(entry.name) }); continue; }
      const runEntries = await this.#port.list(runPath).catch(() => undefined);
      if (!runEntries) { holds.push({ code: "JOURNAL_UNCLASSIFIABLE_METADATA", run: entry.name, attempt: null, ref: sha256(entry.name) }); continue; }
      for (const attemptEntry of runEntries) {
        const attemptPath = path.join(runPath, attemptEntry.name);
        if (attemptEntry.kind !== "directory" || !ATTEMPT_TAG_RE.test(attemptEntry.name)) { holds.push({ code: "JOURNAL_UNCLASSIFIABLE_METADATA", run: entry.name, attempt: null, ref: sha256(attemptEntry.name) }); continue; }
        const attemptEntries = await this.#port.list(attemptPath).catch(() => undefined);
        if (!attemptEntries) { holds.push({ code: "JOURNAL_STORE_UNCLASSIFIABLE", run: entry.name, attempt: attemptEntry.name, ref: sha256(attemptEntry.name) }); continue; }
        const state = await this.#classifyAttempt(entry.name, attemptEntry.name, attemptPath, attemptEntries, holds, readOnly);
        attempts.push(state.state);
        usedBytes += state.bytes;
        reservedBytes += state.reservationBytes;
        if (state.state.status === "open" || state.state.status === "undrained") reservedOwnBytes += state.bytes;
        tempBytes += state.tempBytes;
      }
    }
    const markerDirectory = path.join(this.root, RECONCILIATION_DIR);
    const markers = await this.#port.list(markerDirectory).catch(() => []);
    for (const marker of markers) {
      const markerPath = path.join(markerDirectory, marker.name);
      if (marker.kind !== "file" || !MARKER_NAME_RE.test(marker.name)) { holds.push({ code: "JOURNAL_UNCLASSIFIABLE_METADATA", run: null, attempt: null, ref: sha256(marker.name) }); continue; }
      markerBytes += (await this.#port.stat(markerPath))?.size ?? 0;
      const parsed = await this.#readMarker(markerPath).catch(() => undefined);
      if (!parsed) { holds.push({ code: "JOURNAL_UNCLASSIFIABLE_METADATA", run: null, attempt: null, ref: sha256(marker.name) }); continue; }
      const matching = attempts.find((state) => state.run === parsed.run && state.attempt === parsed.attempt);
      if (matching && matching.status === "settled" && matching.released) { if (!readOnly) await this.#port.remove(markerPath).catch(() => {}); continue; }
      if (parsed.code === "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN" && parsed.run && parsed.attempt && matching && (matching.status === "open" || matching.status === "undrained")) {
        // Only a digest-bound acknowledgement of the exact last published record clears
        // admission. A schema-1 marker or a schema-2 marker whose recordDigest no longer
        // matches is retained as evidence; the attempt's own custody hold stays in force.
        const lastRecordDigest = matching.records.at(-1)?.digest;
        if (parsed.schema === 2 && lastRecordDigest !== undefined && parsed.recordDigest === lastRecordDigest) { acknowledged.add(`${parsed.run}/${parsed.attempt}`); continue; }
        continue;
      }
      holds.push({ code: "JOURNAL_CUSTODY_HELD", run: parsed.run, attempt: parsed.attempt, ref: parsed.digest });
    }
    this.#acknowledged = acknowledged;
    const visibleHolds = holds.filter((hold) => !(hold.code === "JOURNAL_CUSTODY_HELD" && hold.run && hold.attempt && acknowledged.has(`${hold.run}/${hold.attempt}`)));
    return Object.freeze({ attempts: Object.freeze(attempts), holds: Object.freeze(visibleHolds), acknowledged: Object.freeze(acknowledged), usedBytes, reservedBytes, reservedOwnBytes, tempBytes, markerBytes });
  }

  async #classifyAttempt(run: string, attempt: string, directory: string, entries: readonly { name: string; kind: string; size: number }[], holds: JournalHold[], readOnly = false): Promise<{ state: JournalAttemptState; bytes: number; reservationBytes: number; tempBytes: number }> {
    const records = new Map<number, JournalRecord>();
    const temps: { name: string; size: number }[] = [];
    let bytes = 0, tempBytes = 0, other = false;
    for (const entry of entries) {
      const match = RECORD_NAME_RE.exec(entry.name);
      if (match && entry.kind === "file") {
        const sequence = Number(match[1]);
        const type = match[2] as JournalRecordType;
        if (sequence < 1 || sequence > 3 || records.has(sequence)) { other = true; continue; }
        try {
          const size = (await this.#port.stat(path.join(directory, entry.name)))?.size ?? 0;
          const record = await this.#readRecord(path.join(directory, entry.name), run, attempt, sequence, type);
          records.set(sequence, record);
          bytes += size;
        } catch { other = true; }
        continue;
      }
      if (TEMP_NAME_RE.test(entry.name) && entry.kind === "file") { const size = (await this.#port.stat(path.join(directory, entry.name)))?.size ?? 0; temps.push({ name: entry.name, size }); tempBytes += size; bytes += size; continue; }
      other = true;
    }
    const ordered = [...records.values()].sort((a, b) => a.sequence - b.sequence);
    const codes: string[] = [];
    let status: JournalAttemptState["status"] = "empty";
    let reservationBytes = 0, released = false;
    if (other || (records.size && (ordered.length !== records.size || ordered.some((record, index) => record.sequence !== index + 1 || record.record !== RECORD_TYPES[index])))) {
      status = "corrupt"; codes.push("JOURNAL_UNCLASSIFIABLE_METADATA"); reservationBytes = records.get(1)?.reservation?.bytes ?? 0;
      holds.push({ code: "JOURNAL_UNCLASSIFIABLE_METADATA", run, attempt, ref: sha256(`${run}/${attempt}`) });
    } else if (records.size === 0) {
      status = "empty";
    } else if (records.size === 1) {
      status = "open"; reservationBytes = records.get(1)!.reservation!.bytes; codes.push("JOURNAL_CUSTODY_HELD");
      holds.push({ code: "JOURNAL_CUSTODY_HELD", run, attempt, ref: records.get(1)!.digest });
    } else if (records.size === 2) {
      status = "undrained"; reservationBytes = records.get(1)!.reservation!.bytes; codes.push("JOURNAL_CUSTODY_HELD");
      holds.push({ code: "JOURNAL_CUSTODY_HELD", run, attempt, ref: records.get(2)!.digest });
    } else {
      const drain = records.get(3)!;
      released = drain.released === true;
      status = released ? "settled" : "undrained";
      if (!released) { codes.push("JOURNAL_CUSTODY_HELD"); holds.push({ code: "JOURNAL_CUSTODY_HELD", run, attempt, ref: drain.digest }); }
      if (released) reservationBytes = 0; else reservationBytes = records.get(1)!.reservation!.bytes;
    }
    if (temps.length) {
      const published = new Set([...records.values()].map((record) => record.digest));
      for (const temp of temps) {
        const digest = await this.#tempDigest(path.join(directory, temp.name));
        if (digest && published.has(digest.digest)) { if (!readOnly) await this.#port.remove(path.join(directory, temp.name)).catch(() => {}); bytes -= temp.size; tempBytes -= temp.size; continue; }
        status = status === "settled" ? "torn" : status === "empty" ? "torn" : status;
        codes.push("JOURNAL_TORN_WRITE");
        holds.push({ code: "JOURNAL_TORN_WRITE", run, attempt, ref: sha256(temp.name) });
      }
    }
    if (status === "torn" && records.size === 0) { reservationBytes = 0; }
    const totalSize = ordered.reduce((sum, record) => sum + JSON.stringify(record).length, 0);
    if (bytes > this.#limits.attemptMaxBytes || entries.length > this.#limits.attemptMaxRecords || totalSize > this.#limits.attemptMaxBytes) {
      status = "corrupt"; codes.push("JOURNAL_ATTEMPT_CAP_EXCEEDED");
      holds.push({ code: "JOURNAL_ATTEMPT_CAP_EXCEEDED", run, attempt, ref: sha256(`${run}/${attempt}`) });
    }
    return Object.freeze({
      state: Object.freeze({ run, attempt, status, records: Object.freeze(ordered.map((record) => Object.freeze({ record: record.record, sequence: record.sequence, digest: record.digest, issuedAt: record.issuedAt, code: record.code }))), terminal: records.get(2) ? Object.freeze({ code: records.get(2)!.code, outcome: records.get(2)!.outcome, delivery: records.get(2)!.delivery }) : null, bytes, reservationBytes, released, codes: Object.freeze(codes) }),
      bytes, reservationBytes, tempBytes,
    });
  }

  async #tempDigest(file: string): Promise<{ digest: string; type: JournalRecordType; sequence: number } | undefined> {
    try {
      const bytes = await this.#port.readBounded(file, JOURNAL_LIMITS.maxRecordBytes);
      const raw = JSON.parse(bytes.toString("utf8")) as { record?: unknown; sequence?: unknown };
      if (!raw || typeof raw.record !== "string" || !RECORD_TYPES.includes(raw.record as JournalRecordType) || !Number.isSafeInteger(raw.sequence)) return undefined;
      const run = path.basename(path.dirname(path.dirname(file)));
      const attempt = path.basename(path.dirname(file));
      const record = parseRecord(bytes, run, attempt, raw.sequence as number, raw.record as JournalRecordType);
      return { digest: record.digest, type: record.record, sequence: record.sequence };
    } catch { return undefined; }
  }

  async #retentionSweep(scan: Scan): Promise<Scan> {
    const now = this.#now();
    let removed = false;
    for (const attempt of scan.attempts) {
      if (attempt.status !== "settled" || !attempt.released) continue;
      const drainedAt = attempt.records.at(-1)?.issuedAt ?? 0;
      if (now - drainedAt < this.#limits.retentionMs) continue;
      const directory = path.join(this.root, attempt.run, attempt.attempt);
      for (const name of RECORD_FILES) await this.#port.remove(path.join(directory, name)).catch(() => {});
      await this.#removeMarker(attempt.run, attempt.attempt);
      removed = true;
    }
    return removed ? this.#scanLocked() : scan;
  }

  #state(scan: Scan): JournalStoreState {
    const acknowledgedHolds = scan.attempts.filter((attempt) => (attempt.status === "open" || attempt.status === "undrained") && scan.acknowledged.has(`${attempt.run}/${attempt.attempt}`)).map((attempt) => ({ code: "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN" as const, run: attempt.run, attempt: attempt.attempt, ref: attempt.records.at(-1)?.digest ?? attempt.attempt }));
    const holds = [...scan.holds, ...acknowledgedHolds];
    const blockers = [...new Set(holds.map((hold) => hold.code))];
    const hostOk = this.#port.kind === "win32" && this.#port.description.writeThrough && this.#port.description.noReplace && this.#port.description.lockFilePersistent && this.#aclVerified;
    const effectsAllowed = hostOk && (this.#betaEffects || this.#qualification !== undefined) && scan.holds.length === 0;
    return Object.freeze({
      schema: 1 as const,
      scannedAt: this.#now(),
      rootDigest: sha256(this.root),
      attempts: scan.attempts,
      holds,
      admission: Object.freeze({ blocked: scan.holds.length > 0, holds: Object.freeze([...scan.holds]) }),
      usedBytes: scan.usedBytes,
      reservedBytes: scan.reservedBytes,
      tempBytes: scan.tempBytes,
      markerBytes: scan.markerBytes,
      custody: holds.length ? "held" : "clear",
      effectsAllowed,
      blockers: Object.freeze(blockers),
      storePresent: true,
    });
  }

  #missingState(): JournalStoreState {
    return Object.freeze({
      schema: 1 as const,
      scannedAt: this.#now(),
      rootDigest: sha256(this.root),
      attempts: Object.freeze([]),
      holds: Object.freeze([]),
      admission: Object.freeze({ blocked: false, holds: Object.freeze([]) }),
      usedBytes: 0,
      reservedBytes: 0,
      tempBytes: 0,
      markerBytes: 0,
      custody: "clear" as const,
      effectsAllowed: false,
      blockers: Object.freeze([]),
      storePresent: false,
    });
  }

  async #writeMarker(run: string | null, attempt: string | null, reason: string, reservationBytes: number, sequence: number, recordDigest?: string): Promise<void> {
    const directory = path.join(this.root, RECONCILIATION_DIR);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new JournalError("JOURNAL_STORE_REDIRECTED", "reconciliation directory is redirected");
    const createdAt = this.#now();
    // Publication-failure markers stay schema 1 (they carry no attempt identity proof).
    // A human acknowledgement is schema 2 and binds the exact acknowledged record digest.
    const marker: Marker = recordDigest === undefined
      ? Object.freeze({ schema: 1 as const, run, attempt, code: code(reason), createdAt, reservationBytes, sequence, digest: markerDigest({ schema: 1, run, attempt, code: code(reason), createdAt, reservationBytes, sequence }) })
      : Object.freeze({ schema: 2 as const, run, attempt, code: code(reason), createdAt, reservationBytes, sequence, recordDigest, digest: markerDigestV2({ schema: 2, run, attempt, code: code(reason), createdAt, reservationBytes, sequence, recordDigest }) });
    const name = `m-${sha256(`${String(run)}\u0000${String(attempt)}\u0000${reason}\u0000${recordDigest === undefined ? "v1" : `v2:${recordDigest}`}`).slice(0, 24)}.json`;
    const temp = path.join(directory, `.marker-${randomBytes(8).toString("hex")}.tmp`);
    const target = path.join(directory, name);
    const bytes = Buffer.from(JSON.stringify(marker), "utf8");
    if (bytes.byteLength > JOURNAL_LIMITS.maxMarkerBytes) throw new JournalError("JOURNAL_MARKER_FAILED", "reconciliation marker exceeds its bound");
    const handle = await this.#port.createExclusive(temp);
    try { await this.#port.writeAll(handle, bytes); await this.#port.flushFile(handle); }
    finally { await this.#port.closeFile(handle).catch(() => {}); }
    const outcome = await this.#port.publishNoReplace(temp, target);
    if (outcome === "exists") await this.#port.remove(temp).catch(() => {});
  }

  async #readMarker(file: string): Promise<Marker> {
    const bytes = await this.#port.readBounded(file, JOURNAL_LIMITS.maxMarkerBytes);
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    const baseKeys = ["schema", "run", "attempt", "code", "createdAt", "reservationBytes", "sequence", "digest"] as const;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("marker shape");
    const keys = parsed.schema === 2 ? [...baseKeys, "recordDigest"] : [...baseKeys];
    if (Object.keys(parsed).length !== keys.length || keys.some((key) => !Object.hasOwn(parsed, key))) throw new Error("marker shape");
    if ((parsed.schema !== 1 && parsed.schema !== 2) || (parsed.run !== null && (typeof parsed.run !== "string" || !RUN_TAG_RE.test(parsed.run))) || (parsed.attempt !== null && (typeof parsed.attempt !== "string" || !ATTEMPT_TAG_RE.test(parsed.attempt))) || typeof parsed.code !== "string" || !CODE_RE.test(parsed.code) || !Number.isSafeInteger(parsed.createdAt) || !Number.isSafeInteger(parsed.reservationBytes) || !Number.isSafeInteger(parsed.sequence) || typeof parsed.digest !== "string") throw new Error("marker values");
    if (parsed.schema === 2) {
      if (typeof parsed.recordDigest !== "string" || !/^[a-f0-9]{64}$/u.test(parsed.recordDigest)) throw new Error("marker values");
      const content = { schema: 2 as const, run: parsed.run as string | null, attempt: parsed.attempt as string | null, code: parsed.code, createdAt: parsed.createdAt as number, reservationBytes: parsed.reservationBytes as number, sequence: parsed.sequence as number, recordDigest: parsed.recordDigest };
      if (parsed.digest !== markerDigestV2(content)) throw new Error("marker digest");
      return Object.freeze({ ...content, digest: parsed.digest });
    }
    const content = { schema: 1 as const, run: parsed.run as string | null, attempt: parsed.attempt as string | null, code: parsed.code, createdAt: parsed.createdAt as number, reservationBytes: parsed.reservationBytes as number, sequence: parsed.sequence as number };
    if (parsed.digest !== markerDigest(content)) throw new Error("marker digest");
    return Object.freeze({ ...content, digest: parsed.digest });
  }

  async #removeMarker(run: string, attempt: string): Promise<void> {
    const directory = path.join(this.root, RECONCILIATION_DIR);
    const entries = await this.#port.list(directory).catch(() => []);
    for (const entry of entries) {
      if (!MARKER_NAME_RE.test(entry.name)) continue;
      const parsed = await this.#readMarker(path.join(directory, entry.name)).catch(() => undefined);
      if (parsed && parsed.run === run && parsed.attempt === attempt) await this.#port.remove(path.join(directory, entry.name)).catch(() => {});
    }
  }
}

function receivingExpiry(receipt: JournalIntentReceipt): number { return receipt.expiresAt; }

/**
 * Trusted-host construction for the protected journal, shared by the task runtime and the
 * operator-only `/app-pilot journal` command so both resolve the same configured root,
 * packaged host and beta policy. Construction performs no I/O and grants no authority.
 */
export type AppPilotJournalOptions = Readonly<{
  root: string;
  nativePort?: JournalNativePort;
  /** Packaged JournalHost executable; used only when no explicit port is supplied. */
  hostPath?: string;
  qualification?: unknown;
  betaUnqualifiedEffects?: boolean;
  now?: () => number;
  limits?: Partial<Pick<typeof JOURNAL_LIMITS, "sharedMaxBytes" | "attemptMaxBytes" | "attemptMaxRecords" | "retentionMs">>;
}>;
export function openAppPilotExecutionJournal(options: AppPilotJournalOptions): AppPilotExecutionJournal {
  if (!options || typeof options.root !== "string") throw new TypeError("journal root is required");
  const root = path.resolve(options.root);
  const nativePort = options.nativePort ?? (options.hostPath ? createWin32JournalNativePort({ executable: options.hostPath, root }) : undefined);
  return new AppPilotExecutionJournal(root, {
    ...(nativePort ? { nativePort } : {}),
    ...(options.qualification === undefined ? {} : { qualification: options.qualification }),
    betaUnqualifiedEffects: options.betaUnqualifiedEffects === true,
    ...(options.now ? { now: options.now } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
  });
}

export type JournalCustodyBinding = Readonly<{
  run: string;
  attempt: string;
  session: string;
  task: string;
  generation: string;
  target: string;
  route: string;
  branch: string;
  descriptor: string;
}>;

/** Adapter that gives `task-lifecycle.ts` a single admitted-writer custody seam. */
export class AppPilotJournalCustody implements TaskCustody {
  readonly #journal: AppPilotExecutionJournal;
  readonly #binding: () => JournalCustodyBinding;
  readonly #receipts = new Map<string, JournalIntentReceipt>();
  #receipt: JournalIntentReceipt | undefined;
  #terminal = false;

  constructor(journal: AppPilotExecutionJournal, binding: () => JournalCustodyBinding) {
    this.#journal = journal;
    this.#binding = binding;
  }

  async admit(descriptor: Readonly<{ path: string; transportIdentity: string }>): Promise<TaskCustodyAdmission> {
    const binding = this.#binding();
    const receipt = await this.#journal.admitIntent({
      run: binding.run,
      attempt: `${binding.attempt}:${binding.generation}`,
      binding: {
        session: binding.session,
        task: binding.task,
        generation: binding.generation,
        target: binding.target,
        route: binding.route,
        branch: binding.branch,
        descriptor: `${binding.descriptor}:${descriptor.transportIdentity}`,
      },
    });
    this.#receipt = receipt;
    this.#receipts.set(receipt.receiptId, receipt);
    this.#terminal = false;
    return Object.freeze({ id: receipt.receiptId, durable: receipt.durable, replayable: false });
  }

  async terminal(admission: TaskCustodyAdmission, outcome: TaskCustodyOutcome, terminalCode: string): Promise<void> {
    const receipt = this.#receipts.get(admission.id);
    if (!receipt || this.#terminal) return;
    await this.#journal.appendTerminal(receipt, terminalFromLifecycle(outcome, terminalCode));
    this.#terminal = true;
  }

  async drain(admission: TaskCustodyAdmission, ack: "drained" | "cleanup-uncertain" | "not-supported"): Promise<void> {
    const receipt = this.#receipts.get(admission.id);
    if (!receipt || !this.#terminal) return;
    await this.#journal.appendDrain(receipt, { ack, released: ack === "drained", code: ack === "drained" ? "CUSTODY_DRAINED" : ack === "cleanup-uncertain" ? "CUSTODY_DRAIN_UNCERTAIN" : "CUSTODY_DRAIN_UNSUPPORTED" });
    if (ack === "drained") this.#receipts.delete(admission.id);
  }

  effectDecision(): { allowed: boolean; reason: string } { return this.#journal.effectDecision(this.#receipt); }
  fence(reason: TaskCustodyOutcome): void { this.#journal.fence(reason.toUpperCase()); }
  get receipt(): JournalIntentReceipt | undefined { return this.#receipt; }
}

export function createJournalCustody(journal: AppPilotExecutionJournal, binding: () => JournalCustodyBinding): AppPilotJournalCustody {
  return new AppPilotJournalCustody(journal, binding);
}

function journalOutcome(outcome: TaskCustodyOutcome): JournalOutcome {
  if (outcome === "clean") return "completed";
  if (outcome === "blocked") return "failed";
  return outcome;
}
function journalDelivery(outcome: TaskCustodyOutcome): JournalDelivery {
  // `blocked` is a pre-effect refusal. The lifecycle promotes a blocked outcome to uncertain
  // when an operation boundary was crossed, so only `uncertain` can mean uncertain delivery.
  return outcome === "uncertain" ? "uncertain" : "none";
}
export function terminalFromLifecycle(outcome: TaskCustodyOutcome, terminalCode: string): JournalTerminalInput {
  return { outcome: journalOutcome(outcome), delivery: journalDelivery(outcome), code: code(terminalCode) };
}
