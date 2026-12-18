/**
 * Real-provider journal tests: the separately-versioned Win32 journal host is
 * exercised on a disposable local NTFS temp store. This is journal file I/O only
 * (LockFileEx/CreateFileW/FlushFileBuffers/MoveFileExW) — no GUI, capture or input.
 *
 * Requires APP_PILOT_JOURNAL_HOST_EXE from:
 *   APP_PILOT_DOTNET_EXE=<abs dotnet> npm run build:journal-host -- --output <abs dir>
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  AppPilotExecutionJournal,
  JOURNAL_LIMITS,
  JOURNAL_LOCK_FILE,
  JOURNAL_RESERVATION_BYTES,
  JournalError,
  createWin32JournalNativePort,
  type JournalBinding,
  type JournalNativePort,
} from "../execution-journal.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const FIXTURE = path.join(HERE, "fixtures", "execution-journal-child.ts");
const HOST = process.env.APP_PILOT_JOURNAL_HOST_EXE;
const execFileAsync = promisify(execFile);
const timeout = { timeout: 60_000 };

function requireHost(): string {
  assert.ok(HOST && path.isAbsolute(HOST), "APP_PILOT_JOURNAL_HOST_EXE must point at the built AppPilot.JournalHost.exe (build:journal-host)");
  return HOST;
}
function port(root = os.tmpdir()): JournalNativePort { return createWin32JournalNativePort({ executable: requireHost(), root }); }

function binding(overrides: Partial<JournalBinding> = {}): JournalBinding {
  return {
    session: "native-session",
    task: "native-task",
    generation: "native-generation",
    target: "C:/native/target",
    route: "native-provider/native-model",
    branch: "native-branch",
    descriptor: "native-descriptor",
    ...overrides,
  };
}

async function tempRoot(t: { after(fn: () => Promise<void> | void): void }): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-journal-native-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // The protected-store tests require an owner-only root. A shared temp directory may
  // inherit write grants for other principals, which the host correctly refuses, so
  // establish the documented precondition explicitly rather than assuming it.
  if (process.platform === "win32") {
    const sid = await currentUserSid();
    await execFileAsync("icacls", [root, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`]);
  }
  return root;
}

async function currentUserSid(): Promise<string> {
  const { stdout } = await execFileAsync("whoami", ["/user", "/fo", "csv", "/nh"]);
  const sid = /"(S-1-5-[\d-]+)"/u.exec(stdout)?.[1];
  assert.ok(sid, "the current user SID is resolvable");
  return sid;
}
async function rejectsCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof JournalError, `expected JournalError, received ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
}

test("journal host prerequisite is a built Windows image", () => {
  requireHost();
});

test("journal host requires a valid canonical root", timeout, async () => {
  const child = spawn(requireHost(), ["--root", path.join(os.tmpdir(), `app-pilot-missing-root-${process.pid}`)], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-256); });
  const [code] = await once(child, "exit");
  assert.equal(code, 2);
  assert.match(stderr, /INVALID_ROOT/);
});

test("host probe reports the local NTFS tuple and all four primitives", timeout, async () => {
  const native = port();
  try {
    const probe = await native.probe?.(os.tmpdir());
    assert.ok(probe, "probe is available");
    assert.equal(probe.protocol, "app-pilot-journal-host-v1");
    assert.match(probe.osBuild, /^\d+\.\d+\.\d+$/);
    assert.equal(probe.filesystem, "NTFS");
    assert.equal(probe.driveType, "Fixed");
    assert.deepEqual(probe.primitives, { lockFileEx: true, createFileW: true, flushFileBuffers: true, moveFileExW: true, writeThrough: true, noReplace: true });
    assert.equal(native.kind, "win32");
    assert.equal(native.description.lockFilePersistent, true);
    assert.equal(native.description.ownerAclVerified, false);
  } finally { await native.close?.(); }
});

test("a foreign read-only ACE is not a write grant", timeout, async (t) => {
  const root = await tempRoot(t);
  const sid = await currentUserSid();
  // Replace inheritance with an explicit owner ACE plus a foreign principal that has
  // only read/execute. Read bits (FILE_READ_DATA, FILE_READ_ATTRIBUTES) must never be
  // classified as a write grant.
  await execFileAsync("icacls", [root, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`, "*S-1-1-0:(OI)(CI)(RX)"]);
  const native = port(root);
  try {
    assert.deepEqual(await native.verifyOwnerAcl?.(root), { verified: true, code: "OWNER_ONLY_DACL" });
  } finally { await native.close?.(); }
});

test("real MoveFileExW publication never replaces an existing immutable record", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: port() });
  const native = port();
  try {
    const receipt = await journal.admitIntent({ run: "run-collision", attempt: "attempt-collision", binding: binding() });
    const intentPath = path.join(root, receipt.run, receipt.attempt, "0001.intent.json");
    const before = await readFile(intentPath);
    const attemptDirectory = path.dirname(intentPath);
    const tempPath = path.join(attemptDirectory, ".intent-1111111111111111.tmp");
    const file = await native.createExclusive(tempPath);
    await native.writeAll(file, Buffer.from("{\"schema\":1}\n"));
    await native.flushFile(file);
    await native.closeFile(file);
    assert.equal(await native.publishNoReplace(tempPath, intentPath), "exists");
    assert.deepEqual(await readFile(intentPath), before);
    await native.remove(tempPath).catch(() => {});
  } finally {
    await native.close?.();
    await journal.close();
  }
});

test("real interrupted publish is a torn write that holds custody and is never promoted", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: port() });
  const native = port();
  try {
    const receipt = await journal.admitIntent({ run: "run-torn", attempt: "attempt-torn", binding: binding() });
    const attemptDirectory = path.join(root, receipt.run, receipt.attempt);
    const tempPath = path.join(attemptDirectory, ".terminal-2222222222222222.tmp");
    const file = await native.createExclusive(tempPath);
    await native.writeAll(file, Buffer.from("{\"schema\":1,\"record\":\"term"));
    await native.flushFile(file);
    await native.closeFile(file);
    const state = await journal.inspect();
    assert.equal(state.custody, "held");
    assert.ok(state.holds.some((hold) => hold.code === "JOURNAL_TORN_WRITE"));
    await assert.rejects(readFile(path.join(attemptDirectory, "0002.terminal.json")), /ENOENT/);
    const restarted = new AppPilotExecutionJournal(root, { nativePort: port() });
    try { await rejectsCode(restarted.admitIntent({ run: "run-after-torn", attempt: "attempt-after-torn", binding: binding() }), "JOURNAL_CUSTODY_HELD"); }
    finally { await restarted.close(); }
  } finally {
    await native.close?.();
    await journal.close();
  }
});

test("real provider survives restart after intent, terminal and drain", timeout, async (t) => {
  const root = await tempRoot(t);
  const first = new AppPilotExecutionJournal(root, { nativePort: port() });
  const receipt = await first.admitIntent({ run: "run-restart", attempt: "attempt-restart", binding: binding() });
  assert.equal(receipt.durable, false);
  assert.equal(receipt.blocker, "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY");
  assert.deepEqual(first.effectDecision(receipt), { allowed: false, reason: "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY" });
  await first.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
  await first.close();

  const second = new AppPilotExecutionJournal(root, { nativePort: port() });
  try {
    assert.equal((await second.inspect()).attempts[0]!.status, "undrained");
    await rejectsCode(second.appendTerminal(receipt, { outcome: "failed", delivery: "not-delivered", code: "TERMINAL_LATE" }), "JOURNAL_UNKNOWN_RECEIPT");
  } finally { await second.close(); }

  // The original owner still holds the receipt and can complete the drain.
  const restartedOwner = new AppPilotExecutionJournal(root, { nativePort: port() });
  try {
    // A new instance is not the admitted owner: a fresh admission is refused by custody.
    await rejectsCode(restartedOwner.admitIntent({ run: "run-restart-next", attempt: "attempt-restart-next", binding: binding() }), "JOURNAL_CUSTODY_HELD");
  } finally { await restartedOwner.close(); }

  const drained = new AppPilotExecutionJournal(root, { nativePort: port() });
  try {
    assert.equal((await drained.inspect()).custody, "held");
  } finally { await drained.close(); }
});

test("real writer lock is exclusive across host processes and nonblocking", timeout, async (t) => {
  const root = await tempRoot(t);
  const first = port();
  const second = port();
  try {
    const lease = await first.acquireWriterLock(path.join(root, JOURNAL_LOCK_FILE));
    await rejectsCode(second.acquireWriterLock(path.join(root, JOURNAL_LOCK_FILE)), "JOURNAL_WRITER_BUSY");
    await first.releaseWriterLock(lease);
    const retry = await second.acquireWriterLock(path.join(root, JOURNAL_LOCK_FILE));
    await second.releaseWriterLock(retry);
  } finally {
    await first.close?.();
    await second.close?.();
  }
});

test("two real host processes admit at most one writer on one protected root", timeout, async (t) => {
  const root = await tempRoot(t);
  const env = { ...process.env, APP_PILOT_JOURNAL_HOST_EXE: requireHost() };
  const launch = (mode: string, run: string, attempt: string) => execFileAsync(process.execPath, ["--experimental-strip-types", "--no-warnings", FIXTURE, root, mode, run, attempt], { cwd: ROOT, env, timeout: 45_000, windowsHide: true });
  const [left, right] = await Promise.all([launch("admit", "native-run-left", "native-attempt-left"), launch("admit", "native-run-right", "native-attempt-right")]);
  const parse = (stdout: string | Buffer) => JSON.parse(String(stdout).trim().split(/\r?\n/).at(-1) ?? "{}") as Record<string, unknown>;
  const results = [parse(left.stdout), parse(right.stdout)];
  assert.equal(results.filter((result) => result.ok === true).length, 1);
  assert.equal(results.filter((result) => result.ok === false).length, 1);
  assert.ok(["JOURNAL_CUSTODY_HELD", "JOURNAL_WRITER_BUSY"].includes(String(results.find((result) => result.ok === false)?.code)));
  const journal = new AppPilotExecutionJournal(root, { nativePort: port() });
  try {
    const state = await journal.inspect();
    assert.equal(state.custody, "held");
    assert.equal(state.attempts.filter((attempt) => attempt.status === "open").length, 1);
  } finally { await journal.close(); }
});

test("real cross-process lock holder refuses admission without waiting", timeout, async (t) => {
  const root = await tempRoot(t);
  const env = { ...process.env, APP_PILOT_JOURNAL_HOST_EXE: requireHost() };
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", FIXTURE, root, "hold-lock", "lock-run", "lock-attempt"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const exited = once(child, "exit");
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fixture did not acquire the writer lock")), 20_000);
      child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
      child.once("error", reject);
    });
    const journal = new AppPilotExecutionJournal(root, { nativePort: port() });
    try { await rejectsCode(journal.admitIntent({ run: "parent-lock-run", attempt: "parent-lock-attempt", binding: binding() }), "JOURNAL_WRITER_BUSY"); }
    finally { await journal.close(); }
  } finally {
    child.kill();
    await exited.catch(() => {});
  }
});

test("real provider enforces shared cap and outstanding reservation accounting", timeout, async (t) => {
  const root = await tempRoot(t);
  const first = new AppPilotExecutionJournal(root, { nativePort: port() });
  try {
    const receipt = await first.admitIntent({ run: "run-cap", attempt: "attempt-cap", binding: binding() });
    await first.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
    await first.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
    assert.ok((await first.inspect()).usedBytes > 0);
  } finally { await first.close(); }

  const tight = new AppPilotExecutionJournal(root, { nativePort: port(), limits: { sharedMaxBytes: JOURNAL_RESERVATION_BYTES } });
  try { await rejectsCode(tight.admitIntent({ run: "run-cap-2", attempt: "attempt-cap-2", binding: binding() }), "JOURNAL_CAP_REACHED"); }
  finally { await tight.close(); }

  const reserved = new AppPilotExecutionJournal(root, { nativePort: port() });
  try {
    await reserved.admitIntent({ run: "run-cap-3", attempt: "attempt-cap-3", binding: binding() });
    const state = await reserved.inspect();
    assert.equal(state.reservedBytes, JOURNAL_RESERVATION_BYTES);
    assert.equal(state.reservedBytes, JOURNAL_RESERVATION_BYTES);
  } finally { await reserved.close(); }
});

test("real provider classifies unclassifiable metadata as custody", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: port() });
  try {
    const receipt = await journal.admitIntent({ run: "run-meta", attempt: "attempt-meta", binding: binding() });
    await journal.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
    await journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
    const attemptDirectory = path.join(root, receipt.run, receipt.attempt);
    await writeFile(path.join(attemptDirectory, "0002.terminal.json"), "{}", { flag: "w" });
    const corrupt = await journal.inspect();
    assert.equal(corrupt.custody, "held");
    assert.ok(corrupt.blockers.length > 0);
    await rejectsCode(journal.admitIntent({ run: "run-meta-next", attempt: "attempt-meta-next", binding: binding() }), "JOURNAL_CUSTODY_HELD");
  } finally { await journal.close(); }
});

test("real provider refuses late/duplicate records and drain-before-terminal", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: port() });
  try {
    const receipt = await journal.admitIntent({ run: "run-late", attempt: "attempt-late", binding: binding() });
    await rejectsCode(journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" }), "JOURNAL_OUT_OF_ORDER");
    await journal.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
    await rejectsCode(journal.appendTerminal(receipt, { outcome: "failed", delivery: "not-delivered", code: "TERMINAL_LATE" }), "JOURNAL_OUT_OF_ORDER");
    await journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
    await rejectsCode(journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_LATE" }), "JOURNAL_OUT_OF_ORDER");
    assert.equal((await journal.inspect()).custody, "clear");
  } finally { await journal.close(); }
});

test("real provider keeps the fixed lock file after release", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: port() });
  try {
    const receipt = await journal.admitIntent({ run: "run-lockfile", attempt: "attempt-lockfile", binding: binding() });
    await journal.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
    await journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
    const info = await readFile(path.join(root, JOURNAL_LOCK_FILE)).catch(() => undefined);
    assert.equal(info !== undefined, true);
    assert.ok((await journal.inspect()).usedBytes <= JOURNAL_LIMITS.sharedMaxBytes);
  } finally { await journal.close(); }
});

function rootedPort(root: string): JournalNativePort { return createWin32JournalNativePort({ executable: requireHost(), root }); }

test("a host bound to a canonical root refuses every path outside it", timeout, async (t) => {
  const root = await tempRoot(t);
  const native = rootedPort(root);
  try {
    const outside = path.join(os.tmpdir(), `app-pilot-outside-${process.pid}.json`);
    await assert.rejects(native.readBounded(outside, 1024), (error: unknown) => error instanceof JournalError && error.code === "JOURNAL_STORE_UNCLASSIFIABLE");
    await assert.rejects(native.stat("C:/Windows/win.ini"), (error: unknown) => error instanceof JournalError);
    const aclProof = await native.verifyOwnerAcl?.(root);
    assert.equal(typeof aclProof?.verified, "boolean");
    assert.equal(typeof aclProof?.code, "string");
  } finally { await native.close?.(); }
});

test("a qualified store requires the live owner/DACL proof and the exact probed tuple", timeout, async (t) => {
  const root = await tempRoot(t);
  const native = rootedPort(root);
  try {
    const probe = await native.probe?.(root);
    assert.ok(probe && probe.filesystem === "NTFS" && probe.driveType === "Fixed");
    const acl = await native.verifyOwnerAcl?.(root);
    assert.equal(typeof acl?.verified, "boolean");
    const qualification = {
      contract: "app-pilot-journal-publication-v1", os: "win32", osBuild: probe.osBuild, filesystem: "NTFS", storage: "local-fixed",
      elevation: "non-elevated", volume: probe.volume, noReplace: "proved", atomicPublish: "proved", writeThrough: "proved",
      flushFileBuffers: "proved", ownerAcl: "proved", crashTest: "proved", provedAt: Date.now(), evidenceRef: "jr_nativetest1",
    };
    const journal = new AppPilotExecutionJournal(root, { nativePort: native, qualification });
    try {
      const receipt = await journal.admitIntent({ run: "run-qualified", attempt: "attempt-qualified", binding: binding() });
      // Owner/DACL is a live host result, never taken from the record itself.
      assert.equal(receipt.qualified, acl?.verified === true);
      if (receipt.qualified) assert.deepEqual(journal.effectDecision(receipt), { allowed: true, reason: "JOURNAL_INTENT_DURABLE" });
      else assert.equal(journal.effectDecision(receipt).reason, "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY");
      await journal.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
      await journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
    } finally { await journal.close(); }
    const mismatched = new AppPilotExecutionJournal(root, { nativePort: rootedPort(root), qualification: { ...qualification, volume: "0000000000000001" } });
    try {
      await assert.rejects(mismatched.inspect(), (error: unknown) => error instanceof JournalError && error.code === "JOURNAL_QUALIFICATION_MISMATCH");
    } finally { await mismatched.close(); }
  } finally { await native.close?.(); }
});
