/**
 * Independent, read-only persisted outcome checker.
 *
 * There is intentionally no import from app.ts or actor.ts. Expected values and
 * actor credentials are not shared with this module. A browser success message
 * is observation input only and can never substitute for authoritative state.
 */
import { readFileSync } from "node:fs";

export interface CheckerObservation {
  status?: string;
  message?: string;
  evidenceRef?: string;
}

export interface ReceiptAssertion {
  id: string;
  expected: unknown;
  actual: unknown;
  passed: boolean;
  evidenceRef: string;
}

export interface PersistedReceiptReport {
  version: 1;
  passed: boolean;
  assertions: ReceiptAssertion[];
  /** The observation is deliberately not an authority for any assertion. */
  observationUsedForState: false;
}

interface StoredReceiptState {
  version: unknown;
  build: unknown;
  order: { id: unknown; orderedUnits: unknown; remaining: unknown; status: unknown };
  stock: unknown;
  receipts: Array<{ units?: unknown; clerk?: unknown; orderId?: unknown }>;
  shiftNotes: Array<{ text?: unknown; orderId?: unknown }>;
  history: Array<{ kind?: unknown; detail?: unknown; clerk?: unknown }>;
}

// This policy belongs only to the checker, not to the generic runner or actor.
const CHECKER_EXPECTATIONS = {
  build: "receipt-fixture-1",
  orderId: "PO-104",
  orderedUnits: 10,
  openingStock: 20,
  arrivingUnits: 6,
  finalStock: 26,
  remaining: 4,
  status: "open",
  receiptCount: 1,
  clerk: "clerk-row8",
  shiftNote: "Next shift: PO-104 has 4 units outstanding.",
} as const;

function readState(databasePath: string): StoredReceiptState {
  const raw: unknown = JSON.parse(readFileSync(databasePath, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid receipt state");
  const state = raw as Partial<StoredReceiptState>;
  if (!state.order || typeof state.order !== "object" || Array.isArray(state.order) ||
      !Array.isArray(state.receipts) || !Array.isArray(state.shiftNotes) || !Array.isArray(state.history) ||
      ![...state.receipts, ...state.shiftNotes, ...state.history].every((entry) =>
        entry && typeof entry === "object" && !Array.isArray(entry))) {
    throw new Error("incomplete receipt state");
  }
  return state as StoredReceiptState;
}

function assertion(id: string, expected: unknown, actual: unknown): ReceiptAssertion {
  return {
    id,
    expected,
    actual,
    passed: JSON.stringify(expected) === JSON.stringify(actual),
    evidenceRef: `receipt-db:${id}`,
  };
}

/**
 * Read and grade persistent state. The optional observation is accepted only
 * to model a failed observation boundary; it is never used as a pass shortcut.
 */
export function checkPersistedReceipt(input: {
  databasePath: string;
  observation?: CheckerObservation;
}): PersistedReceiptReport {
  void input.observation;
  let state: StoredReceiptState;
  try {
    state = readState(input.databasePath);
  } catch {
    return {
      version: 1,
      passed: false,
      observationUsedForState: false,
      assertions: [assertion("database", "readable", "unreadable")],
    };
  }
  const firstReceipt = state.receipts[0];
  const firstNote = state.shiftNotes[0];
  const assertions = [
    assertion("build", CHECKER_EXPECTATIONS.build, state.build),
    assertion("order-id", CHECKER_EXPECTATIONS.orderId, state.order.id),
    assertion("ordered-units", CHECKER_EXPECTATIONS.orderedUnits, state.order.orderedUnits),
    assertion("stock", CHECKER_EXPECTATIONS.finalStock, state.stock),
    assertion("remaining", CHECKER_EXPECTATIONS.remaining, state.order.remaining),
    assertion("order-status", CHECKER_EXPECTATIONS.status, state.order.status),
    assertion("receipt-count", CHECKER_EXPECTATIONS.receiptCount, state.receipts.length),
    assertion("receipt-order", CHECKER_EXPECTATIONS.orderId, firstReceipt?.orderId),
    assertion("receipt-units", CHECKER_EXPECTATIONS.arrivingUnits, firstReceipt?.units),
    assertion("receipt-clerk", CHECKER_EXPECTATIONS.clerk, firstReceipt?.clerk),
    assertion("shift-note", CHECKER_EXPECTATIONS.shiftNote, firstNote?.text),
    assertion(
      "history",
      ["receipt", "shift-note"],
      state.history.map((entry) => entry.kind),
    ),
    assertion(
      "history-clerk",
      [CHECKER_EXPECTATIONS.clerk, CHECKER_EXPECTATIONS.clerk],
      state.history.map((entry) => entry.clerk),
    ),
  ];
  return {
    version: 1,
    passed: assertions.every((entry) => entry.passed),
    assertions,
    observationUsedForState: false,
  };
}
