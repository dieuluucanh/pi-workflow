/**
 * Off-default-path experimental proof adapter for the cooperative fixture only.
 * LOCAL_APP_CAPABILITY_TABLE is NOT consulted by the runtime route authority,
 * status or tool gates; default local route support is derived from the verified
 * native bundle capabilities and native-platforms selector in route-qualification.ts.
 * These rows must never gate normal local AppPilot use.
 */
import { LocalUiaBackend, type LocalSemanticObservation, type LocalUiaExecutionPort, type LocalUiaResult } from "./local-uia-backend.ts";
import type { ExecutionRouteAuthority } from "./execution-route.ts";
import type { ReservationGrant, ReservationTarget, TargetReservation } from "./target-reservation.ts";
import type { LocalSemanticTarget } from "./local-protocol.ts";

export const LOCAL_APP_CAPABILITY_VERSION = 1 as const;
export type LocalCapabilityValue = "qualified" | "unqualified" | "unavailable" | "not-run";
export type LocalCapabilityColumn = "targetOnlyRead" | "exclusion" | "continuedProviderAccess" | "literalWrite" | "realTyping" | "finalVerification" | "recovery" | "unsavedIndicator";
export const LOCAL_CAPABILITY_COLUMNS: readonly LocalCapabilityColumn[] = Object.freeze(["targetOnlyRead", "exclusion", "continuedProviderAccess", "literalWrite", "realTyping", "finalVerification", "recovery", "unsavedIndicator"]);
export const LITERAL_TEXT_REQUIRED_COLUMNS: readonly LocalCapabilityColumn[] = Object.freeze(["targetOnlyRead", "exclusion", "continuedProviderAccess", "literalWrite", "finalVerification", "recovery"]);

export type LocalAppCapabilityRow = Readonly<{
  appId: string;
  version: string;
  status: "cooperative-fixture" | "qualified" | "experimental" | "unqualified" | "blocked";
  capabilities: Readonly<Record<LocalCapabilityColumn, LocalCapabilityValue>>;
  facilities: readonly string[];
  notes: readonly string[];
}>;

export const LOCAL_APP_CAPABILITY_TABLE: readonly LocalAppCapabilityRow[] = Object.freeze([
  Object.freeze({
    appId: "cooperative-fixture",
    version: "fixture-1",
    status: "cooperative-fixture",
    capabilities: Object.freeze({
      targetOnlyRead: "qualified", exclusion: "qualified", continuedProviderAccess: "qualified", literalWrite: "qualified",
      realTyping: "unavailable", finalVerification: "qualified", recovery: "qualified", unsavedIndicator: "qualified",
    }),
    facilities: Object.freeze(["uia-value-pattern", "cooperative-reservation-channel", "fixture-status-indicator"]),
    notes: Object.freeze(["Demonstrates the adapter contract only; never enables a third-party app.", "No target-addressed keyboard event facility exists in the fixture."]),
  }),
  Object.freeze({
    appId: "notepad",
    version: "windows-11-26300-packaged",
    status: "unqualified",
    capabilities: Object.freeze({
      targetOnlyRead: "not-run", exclusion: "not-run", continuedProviderAccess: "not-run", literalWrite: "not-run",
      realTyping: "unavailable", finalVerification: "not-run", recovery: "not-run", unsavedIndicator: "not-run",
    }),
    facilities: Object.freeze(["uia-candidate", "per-window-watchdog-candidate"]),
    notes: Object.freeze(["Requires an explicit disposable live trial; offline adapter success does not qualify Notepad."]),
  }),
  Object.freeze({
    appId: "notepad",
    version: "classic-win32",
    status: "blocked",
    capabilities: Object.freeze({
      targetOnlyRead: "unqualified", exclusion: "unqualified", continuedProviderAccess: "unqualified", literalWrite: "unqualified",
      realTyping: "unavailable", finalVerification: "unqualified", recovery: "unqualified", unsavedIndicator: "unqualified",
    }),
    facilities: Object.freeze(["ui-automation-provider-unverified"]),
    notes: Object.freeze(["No supported target-addressed keyboard facility; local stock Notepad remains blocked until live evidence."]),
  }),
]);

const FAILURE_CODES: Readonly<Record<LocalCapabilityColumn, string>> = Object.freeze({
  targetOnlyRead: "TARGET_ADDRESSED_READ_MISSING",
  exclusion: "LOCAL_EXCLUSION_UNQUALIFIED",
  continuedProviderAccess: "PROVIDER_UNAVAILABLE_WHILE_EXCLUDED",
  literalWrite: "TARGET_ADDRESSED_LITERAL_WRITE_MISSING",
  realTyping: "TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING",
  finalVerification: "FINAL_VERIFICATION_UNQUALIFIED",
  recovery: "RECOVERY_UNQUALIFIED",
  unsavedIndicator: "UNSAVED_INDICATOR_UNAVAILABLE",
});

export function capabilityTable(): readonly LocalAppCapabilityRow[] { return LOCAL_APP_CAPABILITY_TABLE; }

export function capabilityRowsFor(appId: string): readonly LocalAppCapabilityRow[] {
  return Object.freeze(LOCAL_APP_CAPABILITY_TABLE.filter((row) => row.appId === appId));
}

/** Only a row with every required column qualified can claim existing-window support. */
export function claimExistingWindowSupport(row: LocalAppCapabilityRow, columns: readonly LocalCapabilityColumn[] = LITERAL_TEXT_REQUIRED_COLUMNS): boolean {
  if (!row || row.status !== "qualified" && row.status !== "cooperative-fixture") return false;
  return columns.every((column) => row.capabilities[column] === "qualified");
}

export function describeMissingCapabilities(row: LocalAppCapabilityRow, columns: readonly LocalCapabilityColumn[] = LITERAL_TEXT_REQUIRED_COLUMNS): readonly Readonly<{ column: LocalCapabilityColumn; code: string; value: LocalCapabilityValue }>[] {
  return Object.freeze(columns.filter((column) => row.capabilities[column] !== "qualified").map((column) => Object.freeze({ column, code: FAILURE_CODES[column], value: row.capabilities[column] })));
}

/** The first failed predicate is actionable and names the exact missing capability. */
export function firstFailedPredicate(row: LocalAppCapabilityRow, columns: readonly LocalCapabilityColumn[] = LITERAL_TEXT_REQUIRED_COLUMNS): Readonly<{ column: LocalCapabilityColumn; code: string; availableFacilities: readonly string[] }> | null {
  const missing = describeMissingCapabilities(row, columns);
  if (!missing.length) return null;
  return Object.freeze({ column: missing[0]!.column, code: missing[0]!.code, availableFacilities: row.facilities });
}

/**
 * Cooperative fixture witness. It may report observable fixture state and
 * counters; it never sets the token or returns the expected result to Pi.
 */
export interface CooperativeFixtureWitness {
  readonly kind: "cooperative-fixture";
  snapshot(): Promise<Readonly<{
    open: boolean;
    selectedDocument: string;
    editors: readonly Readonly<{ name: string; value: string; unsaved: boolean }>[];
    operatorTargetEditsRejected: number;
    unrelatedAppEvents: number;
    unsavedIndicator: boolean | "unavailable";
    reservationActive: boolean;
  }>>;
  attemptOperatorEdit(text: string): Promise<Readonly<{ rejected: boolean; changed: boolean }>>;
}

export type LocalProofOutcome = Readonly<{
  appKind: "cooperative-fixture" | "notepad";
  status: "verified" | "unsupported" | "failed";
  code: string;
  delivery: "none" | "text-set";
  selectedDocument: string | null;
  textVerified: boolean;
  documentOpen: boolean;
  unsavedIndicator: boolean | "unavailable";
  otherEditorsUnchanged: boolean;
  operatorTargetEditBlocked: boolean;
  unrelatedAppUnaffected: boolean;
  releaseVerified: boolean;
  goalComplete: boolean;
  missingEvidence: readonly string[];
  released: boolean;
}>;

const failure = (appKind: "cooperative-fixture" | "notepad", code: string, extra: Partial<LocalProofOutcome> = {}): LocalProofOutcome => Object.freeze({
  appKind, status: "unsupported", code, delivery: "none", selectedDocument: null, textVerified: false, documentOpen: false,
  unsavedIndicator: "unavailable", otherEditorsUnchanged: false, operatorTargetEditBlocked: false, unrelatedAppUnaffected: false,
  releaseVerified: false, goalComplete: false, missingEvidence: Object.freeze([]), released: false, ...extra,
});

/** Reject actual-keyboard semantics rather than substituting a value assignment. */
export function refuseKeyboardSemantics(appKind: "cooperative-fixture" | "notepad"): LocalProofOutcome {
  return failure(appKind, "TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING", { missingEvidence: Object.freeze(["TARGET_ADDRESSED_KEYBOARD_EVENT_FACILITY"]) });
}

/** Compare identity observations before and after a tab switch; a changed document/control identity is ambiguous. */
export function compareTabSwitchIdentity(before: LocalSemanticObservation, after: LocalSemanticObservation): Readonly<{ stable: boolean; code: string }> {
  if (before.documentRef !== after.documentRef || before.controlRef !== after.controlRef) return Object.freeze({ stable: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED" });
  return Object.freeze({ stable: true, code: "DOCUMENT_IDENTITY_STABLE" });
}

export function nestedTextOccurrences(value: string, token: string): number {
  if (!token) return 0;
  let count = 0, index = 0;
  for (;;) {
    const found = value.indexOf(token, index);
    if (found < 0) break;
    count++; index = found + token.length;
  }
  return count;
}

export type LocalAppProofOptions = Readonly<{
  appKind: "cooperative-fixture" | "notepad";
  port: LocalUiaExecutionPort;
  route: ExecutionRouteAuthority;
  reservation?: TargetReservation;
  session: string;
  environment: string;
  now?: () => number;
  witness?: CooperativeFixtureWitness;
}>;

export type LocalProofRequest = Readonly<{
  target: LocalSemanticTarget;
  grant: ReservationGrant;
  reservationTarget: ReservationTarget;
  token: string;
  /** Whether the caller requested actual keyboard events instead of literal text setting. */
  semantics?: "set-empty-text" | "keystrokes";
  witnessBaseline?: Readonly<{ selectedDocument: string; editors: readonly Readonly<{ name: string; value: string }>[] }>;
}>;

export class LocalAppProofAdapter {
  readonly #options: LocalAppProofOptions;
  readonly #backend: LocalUiaBackend;

  constructor(options: LocalAppProofOptions) {
    if (!options?.port || !options.route) throw new TypeError("local app proof requires port and route");
    if (options.appKind === "notepad" && options.witness) throw new TypeError("a third-party app cannot use the cooperative fixture witness");
    this.#options = options;
    this.#backend = new LocalUiaBackend({ port: options.port, route: options.route, ...(options.reservation ? { reservation: options.reservation } : {}), session: options.session, environment: options.environment, ...(options.now ? { now: options.now } : {}) });
  }

  /** Experimental read-only probe: observation is still not qualification for a third-party app. */
  async probeSemanticRead(target: LocalSemanticTarget): Promise<LocalUiaResult<LocalSemanticObservation> & Readonly<{ qualified: boolean; capabilityRow: LocalAppCapabilityRow | undefined }>> {
    const row = capabilityRowsFor(this.#options.appKind === "cooperative-fixture" ? "cooperative-fixture" : "notepad")[0];
    const observed = await this.#backend.inspect(target, "discover", "discover");
    return Object.freeze({ ...observed, qualified: row ? claimExistingWindowSupport(row) : false, capabilityRow: row });
  }

  async runLiteralTextProof(request: LocalProofRequest): Promise<LocalProofOutcome> {
    const appKind = this.#options.appKind;
    if (request.semantics === "keystrokes") return refuseKeyboardSemantics(appKind);
    const row = capabilityRowsFor(appKind === "cooperative-fixture" ? "cooperative-fixture" : "notepad")[0];
    if (!row) return failure(appKind, "LOCAL_APP_CAPABILITY_UNKNOWN");
    if (appKind === "notepad") {
      // Never let a cooperative fixture or adapter contract qualify stock Notepad.
      const first = firstFailedPredicate(row);
      return failure(appKind, first?.code ?? "LOCAL_APP_NOT_QUALIFIED", { missingEvidence: describeMissingCapabilities(row).map((item) => item.column) });
    }
    if (!this.#options.witness) return failure(appKind, "COOPERATIVE_WITNESS_REQUIRED");
    const witness = this.#options.witness;
    const baseline = request.witnessBaseline ?? await witness.snapshot().then((snap) => ({ selectedDocument: snap.selectedDocument, editors: snap.editors.map((editor) => ({ name: editor.name, value: editor.value })) })).catch(() => undefined);
    if (!baseline) return failure(appKind, "BASELINE_UNAVAILABLE");
    if (nestedTextOccurrences(request.token, request.token) !== 1) return failure(appKind, "TOKEN_INVALID");
    // Discovery must resolve from the approved window root and report one eligible editor.
    const discovered = await this.#backend.inspect(request.target, "discover", "discover");
    if (!discovered.ok) return failure(appKind, discovered.code);
    if (!discovered.value.unique || discovered.value.password || discovered.value.modal || !discovered.value.writable) {
      return failure(appKind, discovered.value.password ? "LOCAL_EDITOR_PASSWORD_PROTECTED" : discovered.value.modal ? "LOCAL_MODAL_PRESENT" : !discovered.value.writable ? "LOCAL_EDITOR_NOT_WRITABLE" : "LOCAL_EDITOR_AMBIGUOUS", { selectedDocument: baseline.selectedDocument, documentOpen: true });
    }
    if (!discovered.value.empty || discovered.value.valueLength !== 0) return failure(appKind, "SET_TEXT_REQUIRES_CONFIRMED_EMPTY", { selectedDocument: baseline.selectedDocument, documentOpen: true });
    const documentRef = discovered.value.documentRef;
    const controlRef = discovered.value.controlRef;
    let reserved = false;
    let released = false;
    let textVerified = false;
    try {
      const reservedResult = await this.#backend.reserve(request.grant, request.reservationTarget, request.target, documentRef, controlRef, request.token);
      if (!reservedResult.ok) return failure(appKind, reservedResult.code, { selectedDocument: baseline.selectedDocument, documentOpen: true });
      reserved = true;
      const attack = await witness.attemptOperatorEdit(`${request.token}-operator`);
      const operatorBlocked = attack.rejected === true && attack.changed === false;
      if (!operatorBlocked) return failure(appKind, "LOCAL_OPERATOR_EDIT_NOT_BLOCKED", { selectedDocument: baseline.selectedDocument, documentOpen: true, operatorTargetEditBlocked: false });
      const acted = await this.#backend.setEmptyText({ target: request.target, documentRef, controlRef, text: request.token, expectedValue: "" });
      if (!acted.ok) return failure(appKind, acted.code, { selectedDocument: baseline.selectedDocument, documentOpen: true, operatorTargetEditBlocked: true, delivery: "none" });
      textVerified = acted.value.verified === true;
      const releasedResult = await this.#backend.release();
      released = releasedResult.ok && releasedResult.value.targetUsable === true;
      if (!released) return failure(appKind, releasedResult.ok ? "LOCAL_RELEASE_UNVERIFIED" : releasedResult.code, { selectedDocument: baseline.selectedDocument, documentOpen: true, operatorTargetEditBlocked: true, delivery: "text-set", textVerified });
      const snapshot = await witness.snapshot();
      const selected = snapshot.editors.find((editor) => editor.name === snapshot.selectedDocument) ?? snapshot.editors.find((editor) => editor.name === baseline.selectedDocument);
      const otherUnchanged = baseline.editors.filter((editor) => editor.name !== baseline.selectedDocument).every((before) => snapshot.editors.find((after) => after.name === before.name)?.value === before.value);
      const tokenCount = selected ? nestedTextOccurrences(selected.value, request.token) : 0;
      const exactSelected = selected !== undefined && selected.value === request.token && tokenCount === 1;
      const unsaved = snapshot.unsavedIndicator;
      const missingEvidence: string[] = [];
      if (unsaved === "unavailable") missingEvidence.push("UNSAVED_INDICATOR");
      const otherAppUnaffected = snapshot.unrelatedAppEvents === 0 && snapshot.operatorTargetEditsRejected >= 1;
      const goalComplete = textVerified && exactSelected && snapshot.open && snapshot.selectedDocument === baseline.selectedDocument && otherUnchanged && operatorBlocked && otherAppUnaffected && released === true && unsaved !== false;
      return Object.freeze({
        appKind, status: goalComplete ? "verified" : "failed", code: goalComplete ? "LOCAL_TEXT_GOAL_VERIFIED" : "LOCAL_TEXT_GOAL_INCOMPLETE",
        delivery: "text-set", selectedDocument: snapshot.selectedDocument, textVerified, documentOpen: snapshot.open, unsavedIndicator: unsaved,
        otherEditorsUnchanged: otherUnchanged, operatorTargetEditBlocked: operatorBlocked, unrelatedAppUnaffected: otherAppUnaffected,
        releaseVerified: released, goalComplete, missingEvidence: Object.freeze(missingEvidence), released,
      });
    } finally {
      if (reserved && !released) {
        const cleanup = await this.#backend.release().catch(() => undefined);
        if (!cleanup || !cleanup.ok) {
          // Preserve cleanup uncertainty; the caller sees released:false and must not retry blindly.
        }
      }
    }
  }
}

export function createLocalAppProofAdapter(options: LocalAppProofOptions): LocalAppProofAdapter {
  return new LocalAppProofAdapter(options);
}
