/** Host-side disposable journey coordinator; not a Director tool. */
import {
  BrowserJourneyAdapter,
  type BrowserJourneyResult,
} from "../../browser-journey.ts";
import {
  ACTOR_TEST_ACCOUNT,
  runReceiptActor,
  runReceiptLogin,
  type ActorRun,
} from "./actor.ts";
import {
  RECEIPT_FIXTURE_BUILD,
  startReceiptApp,
  type ReceiptAppHandle,
} from "./app.ts";
import {
  checkPersistedReceipt,
  type PersistedReceiptReport,
} from "./checker.ts";

export interface ReceiptJourneyReport {
  passed: boolean;
  actor: ActorRun;
  freshLogin: ActorRun;
  firstCheck: PersistedReceiptReport;
  restartCheck: PersistedReceiptReport;
  freshLoginVisible: boolean;
  cleanup: string[];
}

export interface ReceiptJourneyOptions {
  databasePath: string;
  createAdapter(input: {
    jobId: string;
    origin: string;
    expectedBuild: string;
  }): BrowserJourneyAdapter;
  startupTimeoutMs?: number;
  /** Test-only startup delay used to prove timeout cleanup. */
  startupDelayMs?: number;
}

async function readyWithin(ready: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      ready,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("startup_timeout")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function requireOk(result: BrowserJourneyResult, stage: string): void {
  if (!result.ok) throw new Error(`${stage}:${result.code}`);
}

async function disposeAdapter(adapter: BrowserJourneyAdapter, cleanup: string[]): Promise<void> {
  try {
    const stopped = await adapter.stop();
    if (!stopped.ok && !["not_prepared", "stopped"].includes(stopped.code)) {
      cleanup.push(`stop:${stopped.code}`);
    }
  } catch (error) {
    cleanup.push(`stop:${error instanceof Error ? error.message : "error"}`);
  }
  try {
    const disposed = await adapter.dispose();
    if (!disposed.ok) cleanup.push(`dispose:${disposed.code}`);
  } catch (error) {
    cleanup.push(`dispose:${error instanceof Error ? error.message : "error"}`);
  }
}

async function stopApp(app: ReceiptAppHandle | undefined, cleanup: string[]): Promise<void> {
  if (!app) return;
  try {
    await app.stop();
  } catch (error) {
    cleanup.push(`app-stop:${error instanceof Error ? error.message : "error"}`);
  }
}

/**
 * Run the single disposable example with an injected host browser adapter.
 * No browser is launched here; availability is a host decision.
 */
export async function runReceiptJourney(options: ReceiptJourneyOptions): Promise<ReceiptJourneyReport> {
  const cleanup: string[] = [];
  let firstApp: ReceiptAppHandle | undefined;
  let restartApp: ReceiptAppHandle | undefined;
  let firstAdapter: BrowserJourneyAdapter | undefined;
  let restartAdapter: BrowserJourneyAdapter | undefined;
  let actor: ActorRun | undefined;
  let freshLogin: ActorRun | undefined;
  let firstCheck: PersistedReceiptReport | undefined;
  let restartCheck: PersistedReceiptReport | undefined;
  const accounts = { [ACTOR_TEST_ACCOUNT.clerk]: ACTOR_TEST_ACCOUNT.password };

  try {
    firstApp = await startReceiptApp({
      databasePath: options.databasePath,
      accounts,
      startupDelayMs: options.startupDelayMs,
    });
    await readyWithin(firstApp.ready, options.startupTimeoutMs ?? 2_000);
    firstAdapter = options.createAdapter({
      jobId: "receipt-row8-first",
      origin: firstApp.origin,
      expectedBuild: RECEIPT_FIXTURE_BUILD,
    });
    requireOk(await firstAdapter.prepare({
      origin: firstApp.origin,
      expectedBuild: RECEIPT_FIXTURE_BUILD,
    }), "first-prepare");
    actor = await runReceiptActor(firstAdapter, firstApp.origin);
    firstCheck = checkPersistedReceipt({ databasePath: options.databasePath });

    // Stop only resources owned by this journey before restarting the app.
    // A failed cleanup is not permission to restart or discard the database.
    const browserCleanupBefore = cleanup.length;
    await disposeAdapter(firstAdapter, cleanup);
    if (cleanup.length > browserCleanupBefore) {
      throw new Error(`first-browser-cleanup:${cleanup.slice(browserCleanupBefore).join(",")}`);
    }
    firstAdapter = undefined;
    const appCleanupBefore = cleanup.length;
    await stopApp(firstApp, cleanup);
    if (cleanup.length > appCleanupBefore) {
      throw new Error(`first-app-cleanup:${cleanup.slice(appCleanupBefore).join(",")}`);
    }
    firstApp = undefined;

    restartApp = await startReceiptApp({
      databasePath: options.databasePath,
      accounts,
      startupDelayMs: options.startupDelayMs,
    });
    await readyWithin(restartApp.ready, options.startupTimeoutMs ?? 2_000);
    restartAdapter = options.createAdapter({
      jobId: "receipt-row8-restart",
      origin: restartApp.origin,
      expectedBuild: RECEIPT_FIXTURE_BUILD,
    });
    requireOk(await restartAdapter.prepare({
      origin: restartApp.origin,
      expectedBuild: RECEIPT_FIXTURE_BUILD,
    }), "restart-prepare");
    requireOk(await restartAdapter.reset({ freshContext: true }), "fresh-context-reset");
    freshLogin = await runReceiptLogin(restartAdapter, restartApp.origin);
    restartCheck = checkPersistedReceipt({ databasePath: options.databasePath });
  } finally {
    if (restartAdapter) await disposeAdapter(restartAdapter, cleanup);
    if (firstAdapter) await disposeAdapter(firstAdapter, cleanup);
    await stopApp(restartApp, cleanup);
    await stopApp(firstApp, cleanup);
  }

  if (!actor || !freshLogin || !firstCheck || !restartCheck) {
    throw new Error("journey did not produce complete evidence");
  }
  const visible = freshLogin.observations.at(-1)?.text ?? "";
  const stock = firstCheck.assertions.find((entry) => entry.id === "stock")?.actual;
  const remaining = firstCheck.assertions.find((entry) => entry.id === "remaining")?.actual;
  const freshLoginVisible = visible.includes("PO-104") &&
    visible.includes(String(stock)) && visible.includes(String(remaining)) &&
    visible.includes("Received 6 units") && visible.includes("Next shift:");
  return {
    passed: firstCheck.passed && restartCheck.passed && freshLoginVisible && cleanup.length === 0,
    actor,
    freshLogin,
    firstCheck,
    restartCheck,
    freshLoginVisible,
    cleanup,
  };
}
