import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createExperimentalTestRouteAuthority } from "../execution-route.ts";
import { LocalAppProofAdapter, LOCAL_APP_CAPABILITY_TABLE, capabilityRowsFor, claimExistingWindowSupport, compareTabSwitchIdentity, createLocalAppProofAdapter, describeMissingCapabilities, firstFailedPredicate, refuseKeyboardSemantics, type CooperativeFixtureWitness } from "../local-notepad-proof.ts";
import { targetIdentityOf } from "../local-protocol.ts";
import type { LocalSemanticObservation, LocalUiaExecutionPort, LocalUiaPortRequest } from "../local-uia-backend.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = { app: "cooperative-fixture", processId: 42, processStartUtcTicks: "1234", windowHandle: "10" };
const identity = targetIdentityOf(target);
const docRef = "d".repeat(64);
const controlRef = "e".repeat(64);

function cooperativePort() {
  const state = { a: "", b: "", reserved: false, rejected: 0, calls: [] as string[] };
  const lease = { leaseId: "", leaseGeneration: 1, actionDigest: "", expiresAtMonoMs: 0 };
  const observe = (): LocalSemanticObservation => ({
    targetIdentity: identity, documentRef: docRef, controlRef, controlType: "ControlType.Edit", unique: true, writable: true,
    empty: state.a.length === 0, password: false, modal: false, valueLength: [...state.a].length,
    valueDigest: createHash("sha256").update(state.a).digest("hex"), ancestryDigest: "f".repeat(64),
    observedAtMonoMs: Date.now(), expiresAtMonoMs: Date.now() + 10_000,
  });
  const port: LocalUiaExecutionPort = {
    async hello() { return { method: "local-uia", version: 1, capabilities: {}, zeroGrant: true }; },
    async status() { return { grants: 0, method: "local-uia", supportedOperations: [] }; },
    async reserve(input: LocalUiaPortRequest) {
      state.calls.push("reserve");
      state.reserved = true;
      lease.leaseId = input.leaseId!; lease.leaseGeneration = input.leaseGeneration!; lease.actionDigest = input.actionDigest!; lease.expiresAtMonoMs = Date.now() + 10_000;
      return { ack: { leaseId: lease.leaseId, leaseGeneration: 1, targetIdentity: identity, documentRef: docRef, controlRef, expiresAtMonoMs: lease.expiresAtMonoMs, surfaces: ["window", "editor"], previousState: "enabled" } };
    },
    async inspect() { state.calls.push("inspect"); return observe(); },
    async actSetEmptyText(input) { state.calls.push("act"); state.a = input.text; return { dispatched: true, verified: true, valueDigest: createHash("sha256").update(state.a).digest("hex"), length: [...state.a].length, postcondition: "verified" as const }; },
    async compare(input) { state.calls.push("compare"); return { matches: state.a === input.compareValue, empty: state.a.length === 0, valueDigest: createHash("sha256").update(state.a).digest("hex"), length: [...state.a].length, documentRef: docRef, controlRef }; },
    async verify(input) { return { verified: state.a === input.expectedValue, matches: state.a === input.expectedValue, empty: state.a.length === 0, valueDigest: createHash("sha256").update(state.a).digest("hex"), length: [...state.a].length }; },
    async cancel() { return { cancelled: true }; },
    async release() { state.calls.push("release"); state.reserved = false; return { released: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async close() {},
  };
  const witness: CooperativeFixtureWitness = {
    kind: "cooperative-fixture",
    async snapshot() { return { open: true, selectedDocument: "document-a", editors: [{ name: "document-a", value: state.a, unsaved: state.a.length > 0 }, { name: "document-b", value: state.b, unsaved: false }], operatorTargetEditsRejected: state.rejected, unrelatedAppEvents: 0, unsavedIndicator: state.a.length > 0, reservationActive: state.reserved }; },
    async attemptOperatorEdit(text) { if (state.reserved) { state.rejected += 1; return { rejected: true, changed: false }; } state.a = text; return { rejected: false, changed: true }; },
  };
  return { port, state, witness, observe };
}

const grant = { taskId: "t", attemptId: "a", generation: "g-proof", routeRef: "route-proof", method: "local-uia" as const, evidenceRevision: "rev", environmentId: "env-proof", targetRef: identity, documentRef: docRef, controlRef };
const reservationTarget = { targetRef: identity, environmentId: "env-proof", documentRef: docRef, controlRef, surfaces: ["window", "editor"] };

test("capability table keeps cooperative fixture and real Notepad separate and never claims unsupported rows", () => {
  const cooperative = capabilityRowsFor("cooperative-fixture")[0]!;
  assert.equal(claimExistingWindowSupport(cooperative), true);
  const notepad = capabilityRowsFor("notepad");
  assert.ok(notepad.length >= 2);
  for (const row of notepad) {
    assert.equal(row.status === "qualified", false);
    assert.equal(claimExistingWindowSupport(row, [...["targetOnlyRead", "exclusion", "continuedProviderAccess", "literalWrite", "finalVerification", "recovery"] as const]), false);
    assert.ok(firstFailedPredicate(row));
    assert.ok(describeMissingCapabilities(row).length > 0);
  }
  assert.equal(LOCAL_APP_CAPABILITY_TABLE.every((row) => row.appId !== "notepad" || row.status !== "qualified"), true);
});

test("cooperative proof verifies seed text, isolation, open/unsaved state, other editor and release without enabling third-party apps", async () => {
  const fake = cooperativePort();
  const { authority } = createExperimentalTestRouteAuthority({ generation: "g-proof", facts: { environmentId: "env-proof" } });
  const adapter = createLocalAppProofAdapter({ appKind: "cooperative-fixture", port: fake.port, route: authority, session: "s", environment: "env-proof", witness: fake.witness });
  const outcome = await adapter.runLiteralTextProof({ target, grant, reservationTarget, token: "token-one", semantics: "set-empty-text" });
  assert.equal(outcome.status, "verified", outcome.code);
  assert.equal(outcome.goalComplete, true);
  assert.equal(outcome.textVerified, true);
  assert.equal(outcome.operatorTargetEditBlocked, true);
  assert.equal(outcome.otherEditorsUnchanged, true);
  assert.equal(outcome.documentOpen, true);
  assert.equal(outcome.unsavedIndicator, true);
  assert.equal(outcome.released, true);
  assert.deepEqual(outcome.missingEvidence, []);
  assert.equal(fake.state.a, "token-one");
  assert.equal(fake.state.b, "");
  assert.equal(fake.state.calls.includes("release"), true);

  const read = await adapter.probeSemanticRead(target);
  assert.equal(read.qualified, true, "cooperative fixture table can prove its adapter contract");
  assert.equal("pixels" in (read as object), false);
});

test("stock Notepad remains unqualified even with a cooperative-shaped port and reports the first missing predicate", async () => {
  const fake = cooperativePort();
  const { authority } = createExperimentalTestRouteAuthority({ generation: "g-proof", facts: { environmentId: "env-proof" } });
  const adapter = new LocalAppProofAdapter({ appKind: "notepad", port: fake.port, route: authority, session: "s", environment: "env-proof" });
  const outcome = await adapter.runLiteralTextProof({ target, grant, reservationTarget, token: "token-one" });
  assert.equal(outcome.status, "unsupported");
  assert.equal(outcome.delivery, "none");
  assert.equal(outcome.released, false);
  assert.equal(fake.state.a, "", "the local document is untouched");
  assert.equal(fake.state.calls.length, 0, "no worker dispatch for an unqualified third-party app");
  assert.equal(outcome.code, firstFailedPredicate(capabilityRowsFor("notepad")[0]!)!.code);
});

test("keyboard semantics, missing unsaved evidence and tab-switch identity changes each return actionable results", async () => {
  const denied = refuseKeyboardSemantics("cooperative-fixture");
  assert.equal(denied.status, "unsupported");
  assert.equal(denied.code, "TARGET_ADDRESSED_KEYBOARD_FACILITY_MISSING");
  assert.equal(denied.delivery, "none");

  const fake = cooperativePort();
  const { authority } = createExperimentalTestRouteAuthority({ generation: "g-proof", facts: { environmentId: "env-proof" } });
  const witness: CooperativeFixtureWitness = {
    kind: "cooperative-fixture",
    async snapshot() { return { open: true, selectedDocument: "document-a", editors: [{ name: "document-a", value: fake.state.a, unsaved: false }, { name: "document-b", value: fake.state.b, unsaved: false }], operatorTargetEditsRejected: fake.state.rejected, unrelatedAppEvents: 0, unsavedIndicator: "unavailable", reservationActive: false }; },
    attemptOperatorEdit: fake.witness.attemptOperatorEdit,
  };
  const adapter = createLocalAppProofAdapter({ appKind: "cooperative-fixture", port: fake.port, route: authority, session: "s", environment: "env-proof", witness });
  const outcome = await adapter.runLiteralTextProof({ target, grant, reservationTarget, token: "token-two" });
  assert.equal(outcome.textVerified, true);
  assert.equal(outcome.unsavedIndicator, "unavailable");
  assert.deepEqual(outcome.missingEvidence, ["UNSAVED_INDICATOR"]);

  const before = fake.observe();
  const after = { ...before, documentRef: "9".repeat(64) };
  assert.deepEqual(compareTabSwitchIdentity(before, after), { stable: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED" });
  assert.deepEqual(compareTabSwitchIdentity(before, before), { stable: true, code: "DOCUMENT_IDENTITY_STABLE" });
});

test("watchdog and cooperative fixture sources implement provider-preserving exclusion, counters and closed control channel", () => {
  const watchdog = readFileSync(path.join(ROOT, "native", "AppPilot.Helper", "ReservationWatchdog.cs"), "utf8");
  const exclusion = readFileSync(path.join(ROOT, "native", "AppPilot.Helper", "ReservationExclusion.cs"), "utf8");
  // M3 provider-preserving shield: the watchdog never toggles EnableWindow (which would
  // disable the UIA provider), and reports the exclusion method truthfully.
  assert.doesNotMatch(watchdog, /EnableWindow\s*\(/u, "the reservation watchdog must never call EnableWindow");
  assert.match(watchdog, /ENABLEWINDOW_EXCLUSION_FORBIDDEN/u);
  assert.match(watchdog, /ReservationExclusionPolicy\.Method/u);
  assert.match(watchdog, /enableWindowUsed = false/u, "reservation receipts state EnableWindow was not used");
  assert.match(watchdog, /PreviousEnabled/u);
  assert.match(exclusion, /internal const string Method = "provider-preserving-shield";/u);
  assert.match(exclusion, /internal const bool EnableWindowPreservesProvider = false;/u);
  assert.match(exclusion, /IsWindowEnabled\(handle\)/u, "actual enabled state is read but never mutated");
  assert.match(exclusion, /EnableWindowOnRestore\([^)]*\)\s*\{[^}]*return false;/u, "restoration never re-enables a target window");
  assert.match(exclusion, /MayAlterNewOwnerWindow\([^)]*\)\s*\{[^}]*return false;/u, "a replacement owner's window is never altered");
  const fixture = readFileSync(path.join(ROOT, "native", "Fixture.App", "Program.cs"), "utf8");
  for (const expected of ["fixture-document-a", "fixture-document-b", "fixture-selected-document", "fixture-status", "fixture-modal", "AppPilot Sibling Surface", "operator-rejected", "unrelated-events", "UNKNOWN_CONTROL_COMMAND"]) {
    assert.ok(fixture.includes(expected), `fixture missing ${expected}`);
  }
  assert.doesNotMatch(fixture, /new TextBox.*fixture-document-a.*Text\s*=/u);
});
