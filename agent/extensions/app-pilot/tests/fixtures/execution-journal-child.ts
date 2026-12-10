/**
 * Cross-process journal fixture. Runs in a separate Node process so the protected
 * store writer lock / custody barrier is exercised across real processes, not just
 * two objects in one heap. Output is one bounded JSON line on stdout.
 */
import { AppPilotExecutionJournal, JOURNAL_LOCK_FILE, createNodeJournalNativePort, createWin32JournalNativePort, type JournalBinding, type JournalNativePort } from "../../execution-journal.ts";
import path from "node:path";

const [root, mode, run, attempt] = process.argv.slice(2);
if (!root || !mode || !run || !attempt) {
  process.stdout.write(`${JSON.stringify({ ok: false, code: "FIXTURE_ARGUMENTS" })}\n`);
  process.exit(0);
}
const binding: JournalBinding = {
  session: "cross-process-session",
  task: "cross-process-task",
  generation: "cross-process-generation",
  target: "C:/fixture/target",
  route: "fixture-provider/fixture-model",
  branch: "fixture-branch",
  descriptor: "fixture-descriptor",
};
const journal = new AppPilotExecutionJournal(root, { nativePort: createPort() });
function createPort(): JournalNativePort {
  const host = process.env.APP_PILOT_JOURNAL_HOST_EXE;
  return host ? createWin32JournalNativePort({ executable: host, root }) : createNodeJournalNativePort({ staleLockMs: 50 });
}
try {
  if (mode === "admit") {
    const receipt = await journal.admitIntent({ run, attempt, binding });
    process.stdout.write(`${JSON.stringify({ ok: true, receiptId: receipt.receiptId, durable: receipt.durable })}\n`);
  } else if (mode === "admit-settle") {
    const receipt = await journal.admitIntent({ run, attempt, binding });
    await journal.appendTerminal(receipt, { outcome: "completed", delivery: "delivered", code: "FIXTURE_DONE" });
    await journal.appendDrain(receipt, { ack: "drained", released: true, code: "CUSTODY_DRAINED" });
    process.stdout.write(`${JSON.stringify({ ok: true, receiptId: receipt.receiptId })}\n`);
  } else if (mode === "hold-lock") {
    const port = createPort();
    const handle = await port.acquireWriterLock(path.join(root, JOURNAL_LOCK_FILE));
    process.stdout.write(`${JSON.stringify({ ok: true, locked: true })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await port.releaseWriterLock(handle);
  } else if (mode === "inspect") {
    const state = await journal.inspect();
    process.stdout.write(`${JSON.stringify({ ok: true, custody: state.custody, blockers: state.blockers, attempts: state.attempts.map((entry) => entry.status) })}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({ ok: false, code: "FIXTURE_MODE_UNKNOWN" })}\n`);
  }
} catch (error) {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "FIXTURE_UNKNOWN";
  process.stdout.write(`${JSON.stringify({ ok: false, code })}\n`);
} finally {
  await journal.close();
}
