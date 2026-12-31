/**
 * Browser actor for the disposable example. This module never reads the
 * database and never imports the independent checker or its expectations.
 */
import type {
  BrowserJourneyAdapter,
  BrowserJourneyObservation,
  BrowserJourneyResult,
} from "../../browser-journey.ts";

export const ACTOR_TASK = {
  orderId: "PO-104",
  arrivingUnits: 6,
} as const;

/** Disposable test-only login; the checker receives no credentials. */
export const ACTOR_TEST_ACCOUNT = {
  clerk: "clerk-row8",
  password: "disposable-row8",
} as const;

export interface ActorRun {
  readonly observations: Array<{
    readonly url: string;
    readonly text: string;
    readonly elementIds: readonly string[];
    readonly evidenceRef: string;
  }>;
  readonly actionRefs: readonly string[];
}

function value<T>(result: BrowserJourneyResult<T>): T {
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

function visibleText(observation: BrowserJourneyObservation, id: string): string {
  const element = observation.elements.find((entry) => entry.id === id);
  if (!element) throw new Error(`missing visible element ${id}`);
  return element.text;
}

function recordObservation(observation: BrowserJourneyObservation, index: number): ActorRun["observations"][number] {
  return {
    url: observation.url,
    text: observation.text,
    elementIds: observation.elements.map((element) => element.id),
    evidenceRef: `visible-observation:${index}`,
  };
}

/** Fresh-context login used after restart; it never writes receipt state. */
export async function runReceiptLogin(
  adapter: BrowserJourneyAdapter,
  origin: string,
): Promise<ActorRun> {
  const observations: ActorRun["observations"] = [];
  const actionRefs: string[] = [];
  async function act(action: Parameters<BrowserJourneyAdapter["act"]>[0], ref: string): Promise<void> {
    value(await adapter.act(action));
    actionRefs.push(ref);
  }
  async function observe(): Promise<BrowserJourneyObservation> {
    const observation = value(await adapter.observe());
    observations.push(recordObservation(observation, observations.length));
    return observation;
  }
  await act({ action: "navigate", url: origin }, "navigate:login");
  await observe();
  await act({ action: "fill", elementId: "login-clerk", value: ACTOR_TEST_ACCOUNT.clerk }, "fill:login-clerk");
  await act({ action: "fill", elementId: "login-password", value: ACTOR_TEST_ACCOUNT.password }, "fill:login-password");
  await act({ action: "click", elementId: "login-submit" }, "click:login-submit");
  const loggedIn = await observe();
  if (!loggedIn.text.includes(ACTOR_TASK.orderId)) throw new Error("order is not visible after fresh login");
  return { observations, actionRefs };
}

/** Drive only visible browser observations and actions; no persistent reads. */
export async function runReceiptActor(
  adapter: BrowserJourneyAdapter,
  origin: string,
): Promise<ActorRun> {
  const observations: ActorRun["observations"] = [];
  const actionRefs: string[] = [];
  async function act(action: Parameters<BrowserJourneyAdapter["act"]>[0], ref: string): Promise<void> {
    value(await adapter.act(action));
    actionRefs.push(ref);
  }
  async function observe(): Promise<BrowserJourneyObservation> {
    const observation = value(await adapter.observe());
    observations.push(recordObservation(observation, observations.length));
    return observation;
  }

  await act({ action: "navigate", url: origin }, "navigate:login");
  await observe();
  await act({ action: "fill", elementId: "login-clerk", value: ACTOR_TEST_ACCOUNT.clerk }, "fill:login-clerk");
  await act({ action: "fill", elementId: "login-password", value: ACTOR_TEST_ACCOUNT.password }, "fill:login-password");
  await act({ action: "click", elementId: "login-submit" }, "click:login-submit");
  const loggedIn = await observe();
  if (!loggedIn.text.includes(ACTOR_TASK.orderId)) throw new Error("order is not visible after login");

  await act({ action: "fill", elementId: "receipt-units", value: String(ACTOR_TASK.arrivingUnits) }, "fill:receipt-units");
  await act({ action: "click", elementId: "receipt-submit" }, "click:receipt-submit");
  const received = await observe();
  const outstanding = Number(visibleText(received, "remaining"));
  if (!Number.isSafeInteger(outstanding) || outstanding < 0) throw new Error("visible outstanding quantity is invalid");

  await act({
    action: "fill",
    elementId: "shift-note",
    value: `Next shift: ${ACTOR_TASK.orderId} has ${outstanding} units outstanding.`,
  }, "fill:shift-note");
  await act({ action: "click", elementId: "shift-note-submit" }, "click:shift-note-submit");
  await observe();
  return { observations, actionRefs };
}
