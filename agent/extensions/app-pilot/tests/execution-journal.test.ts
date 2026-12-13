import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  APP_PILOT_JOURNAL_SCHEMA,
  AppPilotExecutionJournal,
  JOURNAL_LIMITS,
  JOURNAL_LOCK_FILE,
  JOURNAL_RESERVATION_BYTES,
  JournalError,
  WIN32_JOURNAL_NATIVE_CONTRACT,
  createNodeJournalNativePort,
  terminalFromLifecycle,
  validateJournalQualification,
  type JournalBinding,
  type JournalIntentReceipt,
  type JournalNativePort,
  type JournalQualification,
} from "../execution-journal.ts";
import { AppPilotTaskLifecycle, type HelperDescriptor, type LifecycleHost, type TaskCustody, type TaskCustodyAdmission, type TaskCustodyOutcome, type TaskLifecycleClient } from "../task-lifecycle.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const FIXTURE = path.join(HERE, "fixtures", "execution-journal-child.ts");

test("a blocked lifecycle terminal records no delivery; uncertain stays uncertain", () => {
  assert.deepEqual(terminalFromLifecycle("blocked", "LIFECYCLE_START_FAILED"), { outcome: "failed", delivery: "none", code: "LIFECYCLE_START_FAILED" });
  assert.deepEqual(terminalFromLifecycle("uncertain", "LIFECYCLE_START_FAILED"), { outcome: "uncertain", delivery: "uncertain", code: "LIFECYCLE_START_FAILED" });
  assert.deepEqual(terminalFromLifecycle("shutdown", "LIFECYCLE_CLEAN"), { outcome: "shutdown", delivery: "none", code: "LIFECYCLE_CLEAN" });
});
const execFileAsync = promisify(execFile);
const timeout = { timeout: 20_000 };

function binding(overrides: Partial<JournalBinding> = {}): JournalBinding {
  return {
    session: "session-alpha",
    task: "task-alpha",
    generation: "generation-1",
    target: "C:/work/target",
    route: "fixture-provider/fixture-model",
    branch: "feature/journal",
    descriptor: "descriptor-1",
    ...overrides,
  };
}

function qualification(overrides: Partial<JournalQualification> = {}): JournalQualification {
  return {
    contract: "app-pilot-journal-publication-v1",
    os: "win32",
    osBuild: "10.0.26300",
    filesystem: "NTFS",
    storage: "local-fixed",
    elevation: "non-elevated",
    volume: "volume-fixture",
    noReplace: "proved",
    atomicPublish: "proved",
    writeThrough: "proved",
    flushFileBuffers: "proved",
    ownerAcl: "proved",
    crashTest: "proved",
    provedAt: 1_800_000_000_000,
    evidenceRef: "jr_row10fixture",
    ...overrides,
  };
}

/** Test-only "win32" provider: same reachable primitives, but attests the qualified flags. */
function qualifiedPort(inner: JournalNativePort = createNodeJournalNativePort({ staleLockMs: 50 })): JournalNativePort {
  return {
    ...inner,
    kind: "win32",
    description: {
      ...inner.description,
      lock: "win32-lockfileex",
      publish: "win32-movefileex-write-through",
      flush: "win32-flushfilebuffers",
      writeThrough: true,
      noReplace: true,
      lockFilePersistent: true,
      ownerAclVerified: true,
    },
    async verifyOwnerAcl() { return Object.freeze({ verified: true, code: "OWNER_ONLY_DACL" }); },
  };
}

function failingTerminalPort(inner: JournalNativePort = createNodeJournalNativePort({ staleLockMs: 50 })): JournalNativePort {
  let failed = false;
  return {
    ...inner,
    async publishNoReplace(tempPath: string, finalPath: string) {
      if (!failed && path.basename(finalPath).includes("terminal")) {
        failed = true;
        throw new JournalError("JOURNAL_PUBLICATION_FAILED", "injected terminal publication failure");
      }
      return inner.publishNoReplace(tempPath, finalPath);
    },
  };
}

async function tempRoot(t: { after(fn: () => Promise<void> | void): void }): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "app-pilot-journal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof JournalError && error.code === code;
}
async function rejectsCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof JournalError, `expected JournalError, received ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
}

async function walk(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walk(full));
    } else {
      files.push(full);
    }
  }
  return files;
}
async function storeText(root: string): Promise<string> {
  return (await Promise.all((await walk(root)).map((file) => readFile(file, "utf8")))).join("\n");
}
async function storeDigest(root: string): Promise<string> {
  const hash = createHash("sha256");
  for (const file of (await walk(root)).sort()) {
    hash.update(path.relative(root, file)).update(await readFile(file));
  }
  return hash.digest("hex");
}

test("admission publishes one intent under the writer lock and blocks a second writer", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  const receipt = await journal.admitIntent({ run: "run-one", attempt: "attempt-one", binding: binding() });
  assert.equal(receipt.sequence, APP_PILOT_JOURNAL_SCHEMA);
  assert.equal(receipt.durable, false);
  assert.equal(receipt.qualified, false);
  assert.equal(receipt.blocker, "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY");
  const state = await journal.inspect();
  assert.equal(state.attempts.length, 1);
  assert.equal(state.attempts[0]!.status, "open");
  assert.equal(state.custody, "held");
  assert.equal(state.reservedBytes, JOURNAL_RESERVATION_BYTES);
  assert.ok(state.usedBytes > 0);
  assert.ok(state.attempts[0]!.records[0]!.digest.match(/^[a-f0-9]{64}$/));
  const files = await walk(root);
  assert.ok(files.some((file) => file.endsWith("0001.intent.json")));
  assert.ok(!files.some((file) => file.endsWith("0002.terminal.json")));

  const second = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  await rejectsCode(second.admitIntent({ run: "run-two", attempt: "attempt-two", binding: binding() }), "JOURNAL_CUSTODY_HELD");
  assert.equal((await second.inspect()).custody, "held");
});

test("terminal and drain receipts settle the attempt and release the reservation without restoring authority", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: qualifiedPort(), qualification: qualification() });
  const receipt = await journal.admitIntent({ run: "run-settle", attempt: "attempt-settle", binding: binding() });
  assert.equal(receipt.durable, true);
  assert.equal(receipt.qualified, true);
  assert.deepEqual(journal.effectDecision(receipt), { allowed: true, reason: "JOURNAL_INTENT_DURABLE" });

  await journal.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
  const undrained = await journal.inspect();
  assert.equal(undrained.attempts[0]!.status, "undrained");
  assert.equal(undrained.attempts[0]!.terminal?.outcome, "completed");
  assert.equal(undrained.attempts[0]!.terminal?.delivery, "delivered");
  assert.equal(undrained.custody, "held");
  assert.equal(undrained.reservedBytes, JOURNAL_RESERVATION_BYTES);

  const drained = await journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
  assert.equal(drained.released, true);
  const settled = await journal.inspect();
  assert.equal(settled.attempts[0]!.status, "settled");
  assert.equal(settled.attempts[0]!.released, true);
  assert.equal(settled.custody, "clear");
  assert.equal(settled.reservedBytes, 0);
  assert.equal(settled.effectsAllowed, true);
  assert.equal(journal.effectDecision(receipt).allowed, false);
  assert.equal(journal.effectDecision(receipt).reason, "JOURNAL_NO_DURABLE_INTENT");
});

test("an expired intent fences new effects but still records a truthful terminal and drain", timeout, async (t) => {
  const root = await tempRoot(t);
  let now = 1_800_000_000_000;
  const journal = new AppPilotExecutionJournal(root, { nativePort: qualifiedPort(), qualification: qualification(), now: () => now });
  const receipt = await journal.admitIntent({ run: "run-expiry", attempt: "attempt-expiry", binding: binding(), lifetimeMs: 1_000 });
  assert.equal(journal.effectDecision(receipt).allowed, true);
  now += 1_001;
  assert.equal(journal.effectDecision(receipt).allowed, false);
  assert.equal(journal.effectDecision(receipt).reason, "JOURNAL_INTENT_EXPIRED");
  await journal.appendTerminal(receipt, { outcome: "expired", delivery: "none", code: "INTENT_EXPIRED" });
  await journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
  assert.equal((await journal.inspect()).custody, "clear");
});

test("a fenced journal refuses new admission and effect authority", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: qualifiedPort(), qualification: qualification() });
  const receipt = await journal.admitIntent({ run: "run-fence", attempt: "attempt-fence", binding: binding() });
  journal.fence("takeover");
  assert.equal(journal.effectDecision(receipt).allowed, false);
  assert.equal(journal.effectDecision(receipt).reason, "JOURNAL_FENCED");
  await rejectsCode(journal.admitIntent({ run: "run-fence-two", attempt: "attempt-fence-two", binding: binding() }), "JOURNAL_FENCED");
  assert.equal(journal.fencedReason, "TAKEOVER");
});

test("the built-in Node port is explicitly unqualified for Win32 effect authority", timeout, async (t) => {
  const root = await tempRoot(t);
  const port = createNodeJournalNativePort();
  assert.equal(port.kind, "portable");
  assert.equal(port.description.writeThrough, false);
  assert.equal(port.description.lockFilePersistent, false);
  assert.equal(port.description.publish, "portable-hardlink-no-replace");
  assert.deepEqual(WIN32_JOURNAL_NATIVE_CONTRACT.lock.flags, ["LOCKFILE_EXCLUSIVE_LOCK", "LOCKFILE_FAIL_IMMEDIATELY"]);
  assert.equal(WIN32_JOURNAL_NATIVE_CONTRACT.publish.api, "MoveFileExW");
  assert.equal(WIN32_JOURNAL_NATIVE_CONTRACT.publish.replaceExisting, false);
  assert.equal(WIN32_JOURNAL_NATIVE_CONTRACT.publish.copyAllowed, false);
  assert.equal(WIN32_JOURNAL_NATIVE_CONTRACT.create.disposition, "CREATE_NEW");

  const journal = new AppPilotExecutionJournal(root, { nativePort: port });
  const receipt = await journal.admitIntent({ run: "run-portable", attempt: "attempt-portable", binding: binding() });
  assert.equal(receipt.durable, false);
  assert.deepEqual(journal.effectDecision(receipt), { allowed: false, reason: "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY" });
});

test("qualification is only accepted from an exact external proof of the supported tuple", () => {
  const accepted = validateJournalQualification(qualification());
  assert.ok(accepted);
  assert.equal(accepted.osBuild, "10.0.26300");
  assert.equal(validateJournalQualification({ ...qualification(), osBuild: "10.0.19045" }), undefined);
  assert.equal(validateJournalQualification({ ...qualification(), filesystem: "exFAT" }), undefined);
  assert.equal(validateJournalQualification({ ...qualification(), noReplace: "claimed" }), undefined);
  assert.equal(validateJournalQualification({ ...qualification(), extra: true }), undefined);
  assert.throws(() => new AppPilotExecutionJournal(path.resolve("fixture-root"), { qualification: { ...qualification(), crashTest: "missing" } }), /qualification/);
  assert.throws(() => new AppPilotExecutionJournal("relative-root"), /absolute/);
});

test("drain cannot precede a terminal receipt and late results are refused", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  const receipt = await journal.admitIntent({ run: "run-order", attempt: "attempt-order", binding: binding() });
  await rejectsCode(journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" }), "JOURNAL_OUT_OF_ORDER");
  const forged = { ...receipt, receiptId: "f".repeat(64) } as JournalIntentReceipt;
  await rejectsCode(journal.appendTerminal(forged, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" }), "JOURNAL_UNKNOWN_RECEIPT");
  await journal.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
  await rejectsCode(journal.appendTerminal(receipt, { outcome: "failed", delivery: "not-delivered", code: "TERMINAL_LATE" }), "JOURNAL_OUT_OF_ORDER");
  await journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
  await rejectsCode(journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_LATE" }), "JOURNAL_OUT_OF_ORDER");
  const state = await journal.inspect();
  assert.deepEqual(state.attempts[0]!.records.map((record) => record.record), ["intent", "terminal", "drain"]);
});

test("torn writes hold custody and duplicate leftover temps of committed records are cleaned", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  const receipt = await journal.admitIntent({ run: "run-torn", attempt: "attempt-torn", binding: binding() });
  await journal.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
  await journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
  const attemptDirectory = path.join(root, receipt.run, receipt.attempt);

  await writeFile(path.join(attemptDirectory, ".intent-0123456789abcdef.tmp"), "{ truncated", { flag: "wx" });
  const torn = await journal.inspect();
  assert.equal(torn.custody, "held");
  assert.ok(torn.holds.some((hold) => hold.code === "JOURNAL_TORN_WRITE"));
  await rejectsCode(new AppPilotExecutionJournal(root).admitIntent({ run: "run-after-torn", attempt: "a", binding: binding() }), "JOURNAL_CUSTODY_HELD");
  await unlink(path.join(attemptDirectory, ".intent-0123456789abcdef.tmp"));

  const intentBytes = await readFile(path.join(attemptDirectory, "0001.intent.json"), "utf8");
  const duplicate = path.join(attemptDirectory, ".intent-fedcba9876543210.tmp");
  await writeFile(duplicate, intentBytes, { flag: "wx" });
  const cleaned = await journal.inspect();
  assert.equal(cleaned.custody, "clear");
  await assert.rejects(readFile(duplicate), /ENOENT/);
});

test("unclassifiable metadata, corrupt records and redirected roots block admission", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  const receipt = await journal.admitIntent({ run: "run-metadata", attempt: "attempt-metadata", binding: binding() });
  await journal.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
  await journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
  const attemptDirectory = path.join(root, receipt.run, receipt.attempt);
  await writeFile(path.join(attemptDirectory, "0002.terminal.json"), JSON.stringify({ schema: 1 }), { flag: "w" });
  const corrupt = await journal.inspect();
  assert.equal(corrupt.custody, "held");
  assert.ok(corrupt.holds.some((hold) => hold.code === "JOURNAL_UNCLASSIFIABLE_METADATA" || hold.code === "JOURNAL_INVALID_RECORD" || hold.code === "JOURNAL_STORE_UNCLASSIFIABLE" || hold.code === "JOURNAL_TORN_WRITE"));
  await rejectsCode(new AppPilotExecutionJournal(root).admitIntent({ run: "run-corrupt-next", attempt: "a", binding: binding() }), "JOURNAL_CUSTODY_HELD");

  await writeFile(path.join(root, "unexpected.txt"), "noise", { flag: "wx" });
  const unclassifiable = await journal.inspect();
  assert.ok(unclassifiable.holds.some((hold) => hold.code === "JOURNAL_UNCLASSIFIABLE_METADATA"));
});

test("a redirected journal root is refused", timeout, async (t) => {
  const base = await tempRoot(t);
  const realRoot = path.join(base, "real-journal");
  await mkdir(realRoot);
  const linked = path.join(base, "linked-journal");
  try { await symlink(realRoot, linked, "junction"); }
  catch { t.skip("directory links are unavailable without the required Windows privilege"); return; }
  const journal = new AppPilotExecutionJournal(linked, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  await rejectsCode(journal.inspect(), "JOURNAL_STORE_REDIRECTED");
});

test("restart after an intent retains custody and can never infer success", timeout, async (t) => {
  const root = await tempRoot(t);
  const first = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  const receipt = await first.admitIntent({ run: "run-restart", attempt: "attempt-restart", binding: binding() });
  const before = await storeDigest(root);

  const restarted = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  const state = await restarted.inspect();
  assert.equal(state.custody, "held");
  assert.equal(state.attempts[0]!.status, "open");
  await rejectsCode(restarted.admitIntent({ run: "run-restart", attempt: "attempt-restart", binding: binding() }), "JOURNAL_CUSTODY_HELD");
  await rejectsCode(restarted.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" }), "JOURNAL_UNKNOWN_RECEIPT");
  assert.equal(await storeDigest(root), before);
});

test("a failed post-effect terminal append retains custody and a same-owner retry can settle", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: failingTerminalPort() });
  const receipt = await journal.admitIntent({ run: "run-append", attempt: "attempt-append", binding: binding() });
  await assert.rejects(journal.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" }), (error: unknown) => isCode(error, "JOURNAL_PUBLICATION_FAILED"));
  const held = await journal.inspect();
  assert.equal(held.custody, "held");
  assert.equal(held.attempts[0]!.status, "open");
  const markers = await walk(path.join(root, ".reconciliation")).catch(() => []);
  assert.ok(markers.length >= 1);
  await rejectsCode(new AppPilotExecutionJournal(root).admitIntent({ run: "run-append-next", attempt: "a", binding: binding() }), "JOURNAL_CUSTODY_HELD");

  await journal.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
  await journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
  const settled = await journal.inspect();
  assert.equal(settled.custody, "clear");
  assert.equal(settled.attempts[0]!.status, "settled");
  assert.equal(await walk(path.join(root, ".reconciliation")).catch(() => []).then((files) => files.length), 0);
});

test("restart after a durable drain sees a clear store and a new owner must admit fresh", timeout, async (t) => {
  const root = await tempRoot(t);
  const first = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  const receipt = await first.admitIntent({ run: "run-drained", attempt: "attempt-drained", binding: binding() });
  await first.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
  await first.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });

  const restarted = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  assert.equal((await restarted.inspect()).custody, "clear");
  assert.equal(restarted.effectDecision(receipt).allowed, false);
  const next = await restarted.admitIntent({ run: "run-drained-next", attempt: "attempt-drained-next", binding: binding() });
  assert.ok(next.receiptId);
  assert.equal((await restarted.inspect()).custody, "held");
});

test("shared cap accounts outstanding reservations, temp files and committed records", timeout, async (t) => {
  const root = await tempRoot(t);
  const first = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  const receipt = await first.admitIntent({ run: "run-cap", attempt: "attempt-cap", binding: binding() });
  await first.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
  await first.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
  const committed = await first.inspect();
  assert.ok(committed.usedBytes > 0);
  assert.equal(committed.reservedBytes, 0);

  const tight = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }), limits: { sharedMaxBytes: JOURNAL_RESERVATION_BYTES } });
  await rejectsCode(tight.admitIntent({ run: "run-cap-2", attempt: "attempt-cap-2", binding: binding() }), "JOURNAL_CAP_REACHED");

  const reserved = await first.admitIntent({ run: "run-cap-3", attempt: "attempt-cap-3", binding: binding() });
  const state = await first.inspect();
  assert.equal(state.reservedBytes, JOURNAL_RESERVATION_BYTES);
  assert.equal(state.custody, "held");
  await rejectsCode(new AppPilotExecutionJournal(root).admitIntent({ run: "run-cap-4", attempt: "attempt-cap-4", binding: binding() }), "JOURNAL_CUSTODY_HELD");
  await first.appendTerminal(reserved, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
  await first.appendDrain(reserved, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
});

test("retention prunes only settled attempts and never unresolved custody", timeout, async (t) => {
  const base = 1_800_000_000_000;
  const root = await tempRoot(t);
  const settled = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }), now: () => base });
  const receipt = await settled.admitIntent({ run: "run-retention", attempt: "attempt-retention", binding: binding() });
  await settled.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
  await settled.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });

  const later = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }), now: () => base + JOURNAL_LIMITS.retentionMs + 1 });
  const swept = await later.admitIntent({ run: "run-retention-next", attempt: "attempt-retention-next", binding: binding() });
  assert.ok(swept.receiptId);
  const state = await later.inspect();
  const old = state.attempts.find((attempt) => attempt.run === receipt.run && attempt.attempt === receipt.attempt);
  assert.equal(old?.status, "empty");
  await later.appendTerminal(swept, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
  await later.appendDrain(swept, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });

  const unresolvedRoot = await tempRoot(t);
  const open = new AppPilotExecutionJournal(unresolvedRoot, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }), now: () => base });
  await open.admitIntent({ run: "run-unresolved", attempt: "attempt-unresolved", binding: binding() });
  const aged = new AppPilotExecutionJournal(unresolvedRoot, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }), now: () => base + JOURNAL_LIMITS.retentionMs + 1 });
  const held = await aged.inspect();
  assert.equal(held.attempts[0]!.status, "open");
  await rejectsCode(aged.admitIntent({ run: "run-after-unresolved", attempt: "a", binding: binding() }), "JOURNAL_CUSTODY_HELD");
});

test("raw run/task/route/title text is hashed and never written; evidence refs stay opaque", timeout, async (t) => {
  const root = await tempRoot(t);
  const journal = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  const receipt = await journal.admitIntent({
    run: "https://example.invalid/secret-run-title",
    attempt: "typed-text-hunter2",
    binding: binding({ task: "page-title-confidential", target: "https://erp.invalid/account", route: "provider/secret-model", branch: "branch-secret", descriptor: "descriptor-secret" }),
    evidenceRefs: ["ev_0123456789abcdef0123456789abcdef"],
  });
  const text = await storeText(root);
  for (const raw of ["example.invalid", "secret-run-title", "typed-text-hunter2", "page-title-confidential", "erp.invalid", "secret-model", "branch-secret", "descriptor-secret"]) assert.ok(!text.includes(raw), `raw value leaked: ${raw}`);
  assert.ok(text.includes(receipt.digest));
  assert.match(text, /"task":"[a-f0-9]{64}"/);
  await rejectsCode(journal.admitIntent({ run: "run-ref", attempt: "attempt-ref", binding: binding(), evidenceRefs: ["https://example.invalid/evidence"] }), "JOURNAL_INVALID_RECORD");
  await rejectsCode(journal.admitIntent({ run: "x".repeat(600), attempt: "attempt-long", binding: binding() }), "JOURNAL_INVALID_RECORD");
});

test("the writer lock is nonblocking and a held lease is reported as busy", timeout, async (t) => {
  const root = await tempRoot(t);
  const port = createNodeJournalNativePort({ staleLockMs: 50 });
  const journal = new AppPilotExecutionJournal(root, { nativePort: port });
  const lease = await port.acquireWriterLock(path.join(root, JOURNAL_LOCK_FILE));
  await rejectsCode(journal.admitIntent({ run: "run-lock", attempt: "attempt-lock", binding: binding() }), "JOURNAL_WRITER_BUSY");
  await port.releaseWriterLock(lease);
  const receipt = await journal.admitIntent({ run: "run-lock", attempt: "attempt-lock", binding: binding() });
  assert.ok(receipt.receiptId);
});

async function runFixture(root: string, mode: string, run: string, attempt: string): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync(process.execPath, ["--experimental-strip-types", "--no-warnings", FIXTURE, root, mode, run, attempt], { cwd: ROOT, timeout: 30_000, windowsHide: true });
  const line = String(stdout).trim().split(/\r?\n/).at(-1) ?? "";
  return JSON.parse(line) as Record<string, unknown>;
}

test("two processes sharing one protected root admit at most one writer", timeout, async (t) => {
  const root = await tempRoot(t);
  const [left, right] = await Promise.all([
    runFixture(root, "admit", "process-run-left", "process-attempt-left"),
    runFixture(root, "admit", "process-run-right", "process-attempt-right"),
  ]);
  const successes = [left, right].filter((result) => result.ok === true);
  const refusals = [left, right].filter((result) => result.ok === false);
  assert.ok(successes.length <= 1, "at most one writer may admit");
  assert.ok(refusals.length >= 1);
  assert.ok(["JOURNAL_CUSTODY_HELD", "JOURNAL_WRITER_BUSY"].includes(String(refusals[0]!.code)));
  const journal = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  const state = await journal.inspect();
  // Custody follows the observed admission, not timing: an admitted attempt stays open and
  // holds custody; with no admitted writer there is nothing to hold.
  assert.equal(state.custody, successes.length === 1 ? "held" : "clear");
  assert.ok(state.attempts.filter((attempt) => attempt.status === "open").length <= 1);
});

test("eight concurrent processes still admit at most one writer", timeout, async (t) => {
  const root = await tempRoot(t);
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => runFixture(root, "admit", `stress-run-${index}`, `stress-attempt-${index}`)));
  assert.ok(results.filter((result) => result.ok === true).length <= 1, "at most one concurrent writer may admit");
  const journal = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  const state = await journal.inspect();
  assert.ok(state.attempts.filter((attempt) => attempt.status === "open").length <= 1, "no duplicate admission is created under contention");
  await journal.close();
});

test("a cross-process crafted holder blocks a second admitted writer", timeout, async (t) => {
  const root = await tempRoot(t);
  const result = await runFixture(root, "admit", "cross-run", "cross-attempt");
  assert.equal(result.ok, true);
  const journal = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  const state = await journal.inspect();
  assert.equal(state.custody, "held");
  assert.equal(state.attempts[0]!.status, "open");
  await rejectsCode(journal.admitIntent({ run: "parent-run", attempt: "parent-attempt", binding: binding() }), "JOURNAL_CUSTODY_HELD");
});

test("a cross-process held writer lock refuses admission without waiting", timeout, async (t) => {
  const root = await tempRoot(t);
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", FIXTURE, root, "hold-lock", "lock-run", "lock-attempt"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const exited = once(child, "exit");
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fixture did not acquire the writer lock")), 10_000);
      child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
      child.once("error", reject);
    });
    const journal = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
    await rejectsCode(journal.admitIntent({ run: "parent-lock-run", attempt: "parent-lock-attempt", binding: binding() }), "JOURNAL_WRITER_BUSY");
  } finally {
    child.kill();
    await exited.catch(() => {});
  }
});

class RecordingCustody implements TaskCustody {
  readonly calls: string[] = [];
  admitResult: "ok" | "fail" = "ok";
  drainFailure = false;
  admit(_descriptor: HelperDescriptor): Promise<TaskCustodyAdmission> {
    this.calls.push("admit");
    if (this.admitResult === "fail") return Promise.reject(new JournalError("JOURNAL_CUSTODY_HELD", "fixture custody refusal"));
    return Promise.resolve({ id: "admission-1", durable: true, replayable: false });
  }
  terminal(_admission: TaskCustodyAdmission, outcome: TaskCustodyOutcome, _code: string): Promise<void> { this.calls.push(`terminal:${outcome}`); return Promise.resolve(); }
  drain(_admission: TaskCustodyAdmission, ack: "drained" | "cleanup-uncertain" | "not-supported"): Promise<void> { this.calls.push(`drain:${ack}`); return this.drainFailure ? Promise.reject(new Error("fixture drain failure")) : Promise.resolve(); }
  fence(reason: TaskCustodyOutcome): void { this.calls.push(`fence:${reason}`); }
}

class Client implements TaskLifecycleClient { closeSafely(): Promise<boolean> { return Promise.resolve(true); } }
function lifecycleHost(calls: string[]): LifecycleHost<Client> {
  return {
    preflight: async () => { calls.push("preflight"); },
    isLive: () => true,
    start: async () => { calls.push("start"); return new Client(); },
    initialize: async () => { calls.push("initialize"); },
    fence: () => { calls.push("host-fence"); },
  };
}

test("read-only inspection does not create or mutate a missing store", timeout, async (t) => {
  const root = path.join(await tempRoot(t), "missing");
  const journal = new AppPilotExecutionJournal(root, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }) });
  try {
    const state = await journal.inspect({ readOnly: true });
    assert.equal(state.storePresent, false);
    assert.equal(state.custody, "clear");
    await assert.rejects(stat(root), /ENOENT/);
  } finally { await journal.close(); }
});

test("read-only inspection never removes a duplicate temp; a normal inspection may", timeout, async (t) => {
  const root = await tempRoot(t);
  const port = createNodeJournalNativePort({ staleLockMs: 50 });
  const journal = new AppPilotExecutionJournal(root, { nativePort: port });
  try {
    const receipt = await journal.admitIntent({ run: "run-readonly", attempt: "attempt-readonly", binding: binding() });
    const intentPath = path.join(root, receipt.run, receipt.attempt, "0001.intent.json");
    const bytes = await readFile(intentPath);
    const tempPath = path.join(root, receipt.run, receipt.attempt, ".intent-3333333333333333.tmp");
    const file = await port.createExclusive(tempPath);
    await port.writeAll(file, bytes);
    await port.flushFile(file);
    await port.closeFile(file);

    const readOnly = await journal.inspect({ readOnly: true });
    assert.equal(readOnly.storePresent, true);
    assert.equal(readOnly.attempts[0]!.status, "open");
    assert.deepEqual(await readFile(tempPath), bytes, "read-only inspection must not delete cleanup evidence");

    await journal.inspect();
    await assert.rejects(readFile(tempPath), /ENOENT/);
  } finally { await journal.close(); }
});

test("an unverified owner ACL refuses read-only inspection with its bounded reason", timeout, async (t) => {
  const root = await tempRoot(t);
  const base = createNodeJournalNativePort({ staleLockMs: 50 });
  const port = {
    ...base,
    kind: "win32" as const,
    description: Object.freeze({ ...base.description, writeThrough: true, noReplace: true, lockFilePersistent: true, ownerAclVerified: false }),
    async verifyOwnerAcl() { return Object.freeze({ verified: false, code: "WRITE_GRANT_TO_FOREIGN_PRINCIPAL" }); },
  };
  const journal = new AppPilotExecutionJournal(root, { nativePort: port });
  try {
    await assert.rejects(journal.inspect({ readOnly: true }), (error: unknown) => error instanceof JournalError && error.code === "JOURNAL_STORE_OWNER_ACL_UNVERIFIED" && /WRITE_GRANT_TO_FOREIGN_PRINCIPAL/u.test(error.message));
    await assert.rejects(readdir(path.join(root, ".reconciliation")), /ENOENT/);
  } finally { await journal.close(); }
});
test("lifecycle admission failure means no spawn and no effect", timeout, async () => {
  const calls: string[] = [];
  const custody = new RecordingCustody();
  custody.admitResult = "fail";
  const lifecycle = new AppPilotTaskLifecycle<Client>({ host: lifecycleHost(calls), deadlineMs: 500, closeTimeoutMs: 100, custody });
  await assert.rejects(lifecycle.start({ path: "trusted-helper.exe", transportIdentity: "host-transport-v1" }), /custody/);
  assert.deepEqual(calls, ["preflight"]);
  assert.deepEqual(custody.calls, ["admit"]);
  assert.equal(lifecycle.status().phase, "blocked");
});

test("lifecycle clean drain publishes terminal then drain and never blocks the stop", timeout, async () => {
  const calls: string[] = [];
  const custody = new RecordingCustody();
  const lifecycle = new AppPilotTaskLifecycle<Client>({ host: lifecycleHost(calls), deadlineMs: 500, closeTimeoutMs: 100, custody });
  await lifecycle.start({ path: "trusted-helper.exe", transportIdentity: "host-transport-v1" });
  await lifecycle.stopAndDrain("shutdown");
  assert.deepEqual(calls, ["preflight", "start", "initialize", "host-fence"]);
  assert.deepEqual(custody.calls, ["admit", "fence:shutdown", "terminal:shutdown", "drain:drained"]);
});

test("a journal failure during drain keeps the stop bounded and retains custody without reporting clean", timeout, async () => {
  const calls: string[] = [];
  const custody = new RecordingCustody();
  custody.drainFailure = true;
  const lifecycle = new AppPilotTaskLifecycle<Client>({ host: lifecycleHost(calls), deadlineMs: 500, closeTimeoutMs: 100, custody });
  await lifecycle.start({ path: "trusted-helper.exe", transportIdentity: "host-transport-v1" });
  // The stop promise settles promptly instead of hanging, but it must not claim a clean
  // shutdown whose drain never reached the protected store.
  await assert.rejects(lifecycle.stopAndDrain("takeover"), /fixture drain failure/);
  assert.deepEqual(calls, ["preflight", "start", "initialize", "host-fence"]);
  assert.deepEqual(custody.calls, ["admit", "fence:takeover", "terminal:takeover", "drain:drained"]);
  assert.equal(lifecycle.status().phase, "blocked");
});

test("task-lifecycle keeps the hosted closure Node-free", async () => {
  const source = await readFile(path.join(ROOT, "task-lifecycle.ts"), "utf8");
  assert.doesNotMatch(source, /(?:from|import)\s*\(?\s*["'](?:\.\/execution-journal|node:)/);
});

test("beta narrows only the external qualification while keeping the win32 host and effect checks", async (t) => {
  const betaRoot = await tempRoot(t);
  const beta = new AppPilotExecutionJournal(betaRoot, { nativePort: qualifiedPort(), betaUnqualifiedEffects: true });
  try {
    const receipt = await beta.admitIntent({ run: "beta-run", attempt: "beta-attempt", binding: binding() });
    assert.equal(receipt.durable, false);
    assert.equal(receipt.qualified, false);
    assert.deepEqual(beta.effectDecision(receipt), { allowed: true, reason: "JOURNAL_BETA_UNQUALIFIED_EFFECT" });
    assert.deepEqual(beta.describe(), { port: "win32", qualified: false, writeThrough: true, noReplace: true, lockFilePersistent: true, ownerAclVerified: true });
  } finally { await beta.close(); }

  const portableRoot = await tempRoot(t);
  const portable = new AppPilotExecutionJournal(portableRoot, { nativePort: createNodeJournalNativePort({ staleLockMs: 50 }), betaUnqualifiedEffects: true });
  try {
    const receipt = await portable.admitIntent({ run: "beta-portable", attempt: "beta-portable", binding: binding() });
    assert.equal(receipt.qualified, false);
    assert.equal(portable.effectDecision(receipt).allowed, false);
  } finally { await portable.close(); }

  const productionRoot = await tempRoot(t);
  const production = new AppPilotExecutionJournal(productionRoot, { nativePort: qualifiedPort() });
  try {
    const receipt = await production.admitIntent({ run: "beta-off", attempt: "beta-off", binding: binding() });
    assert.equal(production.effectDecision(receipt).allowed, false);
    assert.equal(production.effectDecision(receipt).reason, "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY");
  } finally { await production.close(); }
});

test("beta still refuses fenced, expired and drained receipts", async (t) => {
  const fencedRoot = await tempRoot(t);
  const fenced = new AppPilotExecutionJournal(fencedRoot, { nativePort: qualifiedPort(), betaUnqualifiedEffects: true });
  try {
    const receipt = await fenced.admitIntent({ run: "beta-fenced", attempt: "beta-fenced", binding: binding() });
    fenced.fence("BETA_TEST");
    assert.equal(fenced.effectDecision(receipt).reason, "JOURNAL_FENCED");
  } finally { await fenced.close(); }

  const expiredRoot = await tempRoot(t);
  let now = 1_000;
  const expired = new AppPilotExecutionJournal(expiredRoot, { nativePort: qualifiedPort(), betaUnqualifiedEffects: true, now: () => now });
  try {
    const receipt = await expired.admitIntent({ run: "beta-expired", attempt: "beta-expired", binding: binding(), lifetimeMs: 1_000 });
    now = 2_000;
    assert.equal(expired.effectDecision(receipt).reason, "JOURNAL_INTENT_EXPIRED");
  } finally { await expired.close(); }

  const drainedRoot = await tempRoot(t);
  const drained = new AppPilotExecutionJournal(drainedRoot, { nativePort: qualifiedPort(), betaUnqualifiedEffects: true });
  try {
    const receipt = await drained.admitIntent({ run: "beta-drained", attempt: "beta-drained", binding: binding() });
    await drained.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "TERMINAL_OK" });
    await drained.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
    assert.equal(drained.effectDecision(receipt).reason, "JOURNAL_NO_DURABLE_INTENT");
  } finally { await drained.close(); }
});

test("beta custody acknowledgment keeps the old attempt held, allows only a fresh attempt, and never replays", async (t) => {
  const root = await tempRoot(t);
  const first = new AppPilotExecutionJournal(root, { nativePort: qualifiedPort(), betaUnqualifiedEffects: true });
  const receipt = await first.admitIntent({ run: "ack-run", attempt: "ack-attempt", binding: binding() });
  await rejectsCode(first.acknowledgeUnknownAttempt({ run: receipt.run, attempt: receipt.attempt, expectedRecordDigest: receipt.digest, confirmation: "WRONG" }), "JOURNAL_INVALID_RECORD");
  const ack = await first.acknowledgeUnknownAttempt({ run: receipt.run, attempt: receipt.attempt, expectedRecordDigest: receipt.digest, confirmation: `ACKNOWLEDGE UNKNOWN ${receipt.run}/${receipt.attempt}` });
  assert.equal(ack.acknowledged, true);
  const state = await first.inspect();
  assert.equal(state.attempts.length, 1);
  assert.equal(state.attempts[0]!.status, "open");
  assert.ok(state.holds.some((hold) => hold.code === "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN"));
  assert.equal(state.custody, "held");
  assert.equal(state.admission.blocked, false, "an acknowledged hold is not an admission barrier");
  const retained = await first.inspect();
  assert.equal(retained.attempts.length, 1, "the acknowledged attempt stays as audit evidence");
  assert.equal(first.effectDecision(receipt).allowed, false);
  assert.equal(first.effectDecision(receipt).reason, "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN");
  await rejectsCode(first.acknowledgeUnknownAttempt({ run: receipt.run, attempt: receipt.attempt, expectedRecordDigest: receipt.digest, confirmation: `ACKNOWLEDGE UNKNOWN ${receipt.run}/${receipt.attempt}` }), "JOURNAL_ACKNOWLEDGEMENT_REPLAY");
  await first.close();

  await first.close();

  // A fresh process with an unacknowledged attempt refuses new work until the human acknowledges it.
  const crashRoot = await tempRoot(t);
  const crashed = new AppPilotExecutionJournal(crashRoot, { nativePort: qualifiedPort(), betaUnqualifiedEffects: true });
  const held = await crashed.admitIntent({ run: "crash-run", attempt: "crash-attempt", binding: binding() });
  await crashed.close();
  const restarted = new AppPilotExecutionJournal(crashRoot, { nativePort: qualifiedPort(), betaUnqualifiedEffects: true });
  try {
    await rejectsCode(restarted.admitIntent({ run: "crash-run-2", attempt: "crash-attempt-2", binding: binding() }), "JOURNAL_CUSTODY_HELD");
    const restartedState = await restarted.inspect();
    assert.ok(restartedState.attempts.some((attempt) => attempt.run === held.run && attempt.status === "open"));
    assert.ok(restartedState.holds.some((hold) => hold.code === "JOURNAL_CUSTODY_HELD"));
    const ack2 = await restarted.acknowledgeUnknownAttempt({ run: held.run, attempt: held.attempt, expectedRecordDigest: held.digest, confirmation: `ACKNOWLEDGE UNKNOWN ${held.run}/${held.attempt}` });
    assert.equal(ack2.acknowledged, true);
    const next = await restarted.admitIntent({ run: "crash-run-2", attempt: "crash-attempt-2", binding: binding() });
    assert.ok(next.receiptId);
    const settledState = await restarted.inspect();
    assert.ok(settledState.holds.some((hold) => hold.code === "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN"));
    assert.ok(settledState.attempts.some((attempt) => attempt.run === held.run && attempt.status === "open"));
  } finally { await restarted.close(); }
});

test("a schema-2 acknowledgement is record-digest-bound and a drifted marker never clears admission", async (t) => {
  const root = await tempRoot(t);
  const first = new AppPilotExecutionJournal(root, { nativePort: qualifiedPort(), betaUnqualifiedEffects: true });
  const receipt = await first.admitIntent({ run: "bound-run", attempt: "bound-attempt", binding: binding() });
  const ack = await first.acknowledgeUnknownAttempt({ run: receipt.run, attempt: receipt.attempt, expectedRecordDigest: receipt.digest, confirmation: `ACKNOWLEDGE UNKNOWN ${receipt.run}/${receipt.attempt}` });
  assert.match(ack.recordDigest, /^[a-f0-9]{64}$/u);
  const state = await first.inspect();
  assert.ok(state.holds.some((hold) => hold.code === "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN"));
  await first.close();

  // Rewrite the marker with a self-consistent digest but a recordDigest that no longer
  // matches the attempt: this simulates drift and must never clear the hold.
  const markerDir = path.join(root, ".reconciliation");
  const [markerName] = await readdir(markerDir);
  const markerPath = path.join(markerDir, markerName!);
  const marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
  assert.equal(marker.schema, 2);
  const content = { schema: 2 as const, run: marker.run, attempt: marker.attempt, code: marker.code, createdAt: marker.createdAt, reservationBytes: marker.reservationBytes, sequence: marker.sequence, recordDigest: "0".repeat(64) };
  const digest = createHash("sha256").update(JSON.stringify(content)).digest("hex");
  await writeFile(markerPath, JSON.stringify({ ...content, digest }));

  const restarted = new AppPilotExecutionJournal(root, { nativePort: qualifiedPort(), betaUnqualifiedEffects: true });
  try {
    const drifted = await restarted.inspect();
    assert.equal(drifted.holds.some((hold) => hold.code === "JOURNAL_ATTEMPT_ACKNOWLEDGED_UNKNOWN"), false, "a drifted digest is not an acknowledgement");
    await rejectsCode(restarted.admitIntent({ run: "bound-run-2", attempt: "bound-attempt-2", binding: binding() }), "JOURNAL_CUSTODY_HELD");
    // Re-acknowledging cannot silently overwrite the existing marker and report success.
    await rejectsCode(restarted.acknowledgeUnknownAttempt({ run: receipt.run, attempt: receipt.attempt, expectedRecordDigest: receipt.digest, confirmation: `ACKNOWLEDGE UNKNOWN ${receipt.run}/${receipt.attempt}` }), "JOURNAL_ACKNOWLEDGEMENT_CONFLICT");
  } finally { await restarted.close(); }
});

test("a fresh store reports a clear admission barrier", async (t) => {
  const root = path.join(await tempRoot(t), "missing");
  const journal = new AppPilotExecutionJournal(root, { nativePort: qualifiedPort() });
  try {
    const state = await journal.inspect({ readOnly: true });
    assert.equal(state.storePresent, false);
    assert.equal(state.custody, "clear");
    assert.equal(state.admission.blocked, false);
    assert.deepEqual(state.admission.holds, []);
  } finally { await journal.close(); }
});

test("a failed writer unlock stays owned and the next admission refuses busy", async (t) => {
  const root = await tempRoot(t);
  const base = createNodeJournalNativePort();
  let unlocks = 0;
  const port: JournalNativePort = { ...base, async releaseWriterLock() { unlocks += 1; throw new Error("unlock timeout"); } };
  const journal = new AppPilotExecutionJournal(root, { nativePort: port });
  await journal.admitIntent({ run: "run-unlock", attempt: "attempt-unlock", binding: binding() });
  await rejectsCode(journal.admitIntent({ run: "run-unlock-2", attempt: "attempt-unlock-2", binding: binding() }), "JOURNAL_WRITER_BUSY");
  assert.ok(unlocks >= 1, "the failed unlock is never silently treated as a release");
  await journal.close().catch(() => {});
});
