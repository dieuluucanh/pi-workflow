/**
 * M2 generic background UIA semantic action engine tests.
 *
 * Everything is synthetic/injected: no live desktop, helper process, real input,
 * screenshot or provider call is performed.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createExperimentalTestRouteAuthority } from "../execution-route.ts";
import { sealAppPilotPlan, APP_PILOT_CONTRACT_VERSION } from "../contracts.ts";
import { createAppPilotExtensionForTest } from "../index.ts";
import { LocalUiaBackend, type LocalSemanticNode, type LocalSemanticObservation, type LocalUiaExecutionPort, type LocalUiaPortRequest } from "../local-uia-backend.ts";
import { targetIdentityOf, type LocalSemanticTarget } from "../local-protocol.ts";
import type { ReservationDriver, ReservationGrant, ReservationTarget } from "../target-reservation.ts";

const TICKS = "639323863735457172";
const TARGET: LocalSemanticTarget = { app: "notepad", processId: 4242, processStartUtcTicks: TICKS, windowHandle: "77" };
const IDENTITY = targetIdentityOf(TARGET);
const DOC_REF = "d".repeat(64);
const CONTROL_REF = "e".repeat(64);
const SCENE_A = "a".repeat(64);
const SCENE_B = "b".repeat(64);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const ref = (name: string) => hash(`node:${name}`);

type MutableNode = {
  nodeRef: string; controlType: string; role: string; name: string; bounds: { x: number; y: number; width: number; height: number } | null;
  enabled: boolean; offscreen: boolean; focused: boolean; password: boolean; editable: boolean; readOnly: boolean;
  patterns: string[]; toggleState?: string; selectionState?: string; expandState?: string; modal: boolean; ownedDialog: boolean;
  documentRef: string; ancestryDigest: string; depth: number; value?: string; valueAccessible?: boolean; valueTruncated?: boolean;
  valueDigest: string; valueLength: number; valueRedacted?: boolean;
};

function makeNode(name: string, overrides: Partial<MutableNode> = {}): MutableNode {
  const nodeRef = overrides.nodeRef ?? ref(name);
  const value = overrides.value;
  return {
    nodeRef, controlType: "ControlType.Button", role: "button", name, bounds: { x: 10, y: 10, width: 80, height: 24 },
    enabled: true, offscreen: false, focused: false, password: false, editable: false, readOnly: true,
    patterns: ["invoke"], modal: false, ownedDialog: false, documentRef: DOC_REF, ancestryDigest: hash(`ancestry:${name}`), depth: 1,
    valueAccessible: false, valueTruncated: false, valueDigest: hash(value ?? ""), valueLength: [...(value ?? "")].length,
    ...overrides,
  };
}

function semanticPort() {
  const state = {
    sceneRevision: SCENE_A, nodes: [] as MutableNode[], calls: [] as string[], dispatched: 0,
    modalPresent: false, truncated: false, failTimeout: false, revertSetValue: false, duplicateSelect: false, noEffect: false,
    documentRef: DOC_REF, controlRef: CONTROL_REF, observedAt: Date.now(), expiresAt: Date.now() + 60_000,
    leaseId: "", leaseGeneration: 1, actionDigest: "",
  };
  const node = (name: string): MutableNode => {
    const found = state.nodes.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`missing fixture node ${name}`);
    return found;
  };
  const observe = (): LocalSemanticObservation => {
    const nodes: LocalSemanticNode[] = state.nodes.map((item) => Object.freeze({
      ...item,
      patterns: Object.freeze([...item.patterns]),
      ...(item.password ? { value: undefined, valueRedacted: true, valueAccessible: false } : {}),
      valueDigest: item.password ? hash("redacted-secret") : hash(item.value ?? ""),
      valueLength: item.password ? 0 : [...(item.value ?? "")].length,
    }));
    return Object.freeze({
      targetIdentity: IDENTITY, documentRef: state.documentRef, controlRef: state.controlRef, controlType: "ControlType.Window",
      unique: false, writable: false, empty: false, password: state.nodes.some((item) => item.password), modal: state.modalPresent,
      valueLength: 0, valueDigest: hash(""), ancestryDigest: hash("root"), observedAtMonoMs: state.observedAt, expiresAtMonoMs: state.expiresAt,
      sceneRevision: state.sceneRevision, nodes: Object.freeze(nodes), nodeCount: nodes.length, truncated: state.truncated,
      truncation: state.truncated ? ["node-limit"] : [], modalPresent: state.modalPresent,
      ...(state.modalPresent ? { modalRef: ref("modal") } : {}),
      limits: { maxNodes: 256, maxDepth: 12, maxTextChars: 80, maxResponseBytes: 256 * 1024, timeMs: 2000 },
    });
  };
  const port: LocalUiaExecutionPort = {
    async hello() { return { method: "local-uia", version: 2, capabilities: { inspect: true, semanticTree: true, invoke: true, toggle: true, select: true, expandCollapse: true, setValue: true, scroll: true, read: true, wait: true, keyboardFidelity: false, pointer: false, foreground: false, clipboard: false, screenshots: false }, zeroGrant: true as const }; },
    async status() { return { grants: 0 as const, method: "local-uia", supportedOperations: [] as readonly string[] }; },
    async reserve(input: LocalUiaPortRequest) {
      state.calls.push("reserve");
      state.leaseId = input.leaseId ?? ""; state.leaseGeneration = input.leaseGeneration ?? 1; state.actionDigest = input.actionDigest ?? "";
      return { ack: { leaseId: state.leaseId, leaseGeneration: state.leaseGeneration, targetIdentity: IDENTITY, documentRef: input.documentRef, controlRef: input.controlRef, expiresAtMonoMs: Date.now() + 10_000, surfaces: ["window", "semantic-tree"], previousState: "enabled" } };
    },
    async inspect() { state.calls.push("inspect"); return observe(); },
    async actSetEmptyText() { state.calls.push("act-set-empty-text"); return { dispatched: true, verified: true, valueDigest: hash(""), length: 0, postcondition: "verified" as const }; },
    async compare(_input) { state.calls.push("compare"); return { matches: true, empty: true, valueDigest: hash(""), length: 0, documentRef: state.documentRef, controlRef: state.controlRef }; },
    async verify(_input) { state.calls.push("verify"); return { verified: true, matches: true, empty: true, valueDigest: hash(""), length: 0 }; },
    async invoke(input) {
      state.calls.push("invoke"); state.dispatched += 1;
      const item = state.nodes.find((candidate) => candidate.nodeRef === input.nodeRef);
      if (!item) return { dispatched: false, verified: false, postcondition: "failed" as const, code: "LOCAL_NODE_STALE" };
      if (item.name === "Details expander") { const expanded = node("Details expander"); expanded.expandState = expanded.expandState === "expanded" ? "collapsed" : "expanded"; }
      if (!state.noEffect) state.sceneRevision = hash(state.sceneRevision + "invoke");
      return { dispatched: true, verified: true, postcondition: "verified" as const, nodeRef: input.nodeRef, sceneRevision: state.sceneRevision };
    },
    async toggle(input) {
      state.calls.push("toggle"); state.dispatched += 1;
      const item = state.nodes.find((candidate) => candidate.nodeRef === input.nodeRef);
      if (!item) return { dispatched: false, verified: false, postcondition: "failed" as const, code: "LOCAL_NODE_STALE" };
      item.toggleState = item.toggleState === "on" ? "off" : "on";
      state.sceneRevision = hash(state.sceneRevision + "toggle");
      return { dispatched: true, verified: true, postcondition: "verified" as const, nodeRef: input.nodeRef, sceneRevision: state.sceneRevision };
    },
    async select(input) {
      state.calls.push("select"); state.dispatched += 1;
      if (state.duplicateSelect) return { dispatched: false, verified: false, postcondition: "failed" as const, code: "LOCAL_SELECT_OPTION_AMBIGUOUS" };
      const item = state.nodes.find((candidate) => candidate.nodeRef === input.nodeRef);
      if (!item) return { dispatched: false, verified: false, postcondition: "failed" as const, code: "LOCAL_NODE_STALE" };
      item.selectionState = "selected";
      state.sceneRevision = hash(state.sceneRevision + "select");
      return { dispatched: true, verified: true, postcondition: "verified" as const, nodeRef: input.nodeRef, sceneRevision: state.sceneRevision };
    },
    async expandCollapse(input) {
      state.calls.push("expand-collapse"); state.dispatched += 1;
      const item = state.nodes.find((candidate) => candidate.nodeRef === input.nodeRef);
      if (!item) return { dispatched: false, verified: false, postcondition: "failed" as const, code: "LOCAL_NODE_STALE" };
      item.expandState = input.expandAction === "collapse" ? "collapsed" : "expanded";
      state.sceneRevision = hash(state.sceneRevision + "expand");
      return { dispatched: true, verified: true, postcondition: "verified" as const, nodeRef: input.nodeRef, sceneRevision: state.sceneRevision };
    },
    async setValue(input) {
      state.calls.push("set-value"); state.dispatched += 1;
      if (state.failTimeout) throw new Error("LOCAL_UI_TIMEOUT");
      const item = state.nodes.find((candidate) => candidate.nodeRef === input.nodeRef);
      if (!item) return { dispatched: false, verified: false, postcondition: "failed" as const, code: "LOCAL_NODE_STALE" };
      if (item.value !== input.expectedValue) return { dispatched: false, verified: false, postcondition: "failed" as const, code: "LOCAL_VALUE_BINDING_MISMATCH" };
      item.value = state.revertSetValue ? input.expectedValue : input.value;
      state.sceneRevision = hash(state.sceneRevision + "value");
      return { dispatched: true, verified: true, postcondition: "verified" as const, nodeRef: input.nodeRef, sceneRevision: state.sceneRevision, valueDigest: hash(item.value ?? ""), length: [...(item.value ?? "")].length };
    },
    async scroll(input) {
      state.calls.push("scroll"); state.dispatched += 1;
      state.sceneRevision = hash(state.sceneRevision + "scroll");
      return { dispatched: true, verified: true, postcondition: "verified" as const, nodeRef: input.nodeRef, sceneRevision: state.sceneRevision };
    },
    async read(input) { state.calls.push("read"); return { dispatched: false, verified: true, postcondition: "verified" as const, nodeRef: input.nodeRef, sceneRevision: state.sceneRevision }; },
    async wait(input) { state.calls.push("wait"); return { dispatched: false, verified: true, postcondition: "verified" as const, nodeRef: input.nodeRef, sceneRevision: state.sceneRevision }; },
    async cancel() { state.calls.push("cancel"); return { cancelled: true }; },
    async release() { state.calls.push("release"); return { released: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async close() { state.calls.push("close"); },
  };
  return { port, state, node, observe };
}

const grant: ReservationGrant = { taskId: "t", attemptId: "a", generation: "g", routeRef: "r", method: "local-uia", evidenceRevision: "rev", environmentId: "env1", targetRef: IDENTITY, documentRef: DOC_REF, controlRef: CONTROL_REF };
const reservationTarget: ReservationTarget = { targetRef: IDENTITY, environmentId: "env1", documentRef: DOC_REF, controlRef: CONTROL_REF, surfaces: ["window", "semantic-tree"] };

function seedFixture(state: ReturnType<typeof semanticPort>["state"]) {
  state.nodes.push(
    makeNode("Save", { patterns: ["invoke"] }),
    makeNode("Enable option", { controlType: "ControlType.CheckBox", role: "checkbox", patterns: ["toggle"], toggleState: "off" }),
    makeNode("Option combo", { controlType: "ControlType.ComboBox", role: "combobox", patterns: ["selection", "expand-collapse", "value"], expandState: "collapsed", value: "Alpha", valueAccessible: true, editable: false, readOnly: true }),
    makeNode("Option A", { controlType: "ControlType.RadioButton", role: "radiobutton", patterns: ["selection-item"], selectionState: "selected" }),
    makeNode("Details expander", { patterns: ["expand-collapse"], expandState: "collapsed" }),
    makeNode("Fixture single line", { controlType: "ControlType.Edit", role: "edit", patterns: ["value"], editable: true, readOnly: false, value: "old-value", valueAccessible: true, valueTruncated: false }),
    makeNode("Protected password", { controlType: "ControlType.Edit", role: "edit", patterns: ["value"], editable: true, readOnly: false, password: true, value: "fixture-secret", valueAccessible: false }),
    makeNode("Read only", { controlType: "ControlType.Edit", role: "edit", patterns: ["value"], editable: false, readOnly: true, value: "fixed", valueAccessible: true }),
    makeNode("Duplicate action", { nodeRef: ref("duplicate-a") }),
    makeNode("Duplicate action", { nodeRef: ref("duplicate-b") }),
    makeNode("Scrollable list", { controlType: "ControlType.List", role: "list", patterns: ["scroll", "selection"] }),
  );
  return state;
}

test("backend performs closed semantic actions by node ref with fresh read-back and full set-value verification", async () => {
  const fake = semanticPort();
  seedFixture(fake.state);
  const { authority } = createExperimentalTestRouteAuthority({ generation: "gen-m2", facts: { environmentId: "env1" } });
  const backend = new LocalUiaBackend({ port: fake.port, route: authority, session: "s1", environment: "env1" });
  const observed = await backend.inspect(TARGET, "discover", "discover");
  assert.equal(observed.ok, true, observed.ok ? "" : observed.code);
  if (!observed.ok) return;
  assert.equal(observed.value.sceneRevision, SCENE_A);
  assert.equal(observed.value.nodes?.length, 11);
  const password = observed.value.nodes?.find((node) => node.password);
  assert.ok(password);
  assert.equal(password?.value, undefined, "password value text is redacted/omitted");
  assert.equal(password?.valueRedacted, true);
  assert.equal(JSON.stringify(observed.value).includes("fixture-secret"), false);

  const reserved = await backend.reserveSemantic(grant, reservationTarget, TARGET, DOC_REF, CONTROL_REF, { sceneRevision: SCENE_A, nodeRef: ref("Save") });
  assert.equal(reserved.ok, true, reserved.ok ? "" : reserved.code);
  const invoked = await backend.invoke({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, nodeRef: ref("Save"), sceneRevision: BACKEND_SCENE(backend) });
  assert.equal(invoked.ok, true, invoked.ok ? "" : invoked.code);
  assert.equal(fake.state.dispatched, 1);
  await backend.release();

  // Toggle, select, expand/collapse and scroll each verify a fresh read-back state.
  const runAction = async (action: (backend: LocalUiaBackend, scene: string) => ReturnType<LocalUiaBackend["invoke"]>, nodeRef: string) => {
    const before = await backend.inspect(TARGET, "discover", "discover");
    assert.equal(before.ok, true);
    if (!before.ok) return { ok: false as const, code: "SETUP" };
    const scene = before.value.sceneRevision!;
    assert.equal((await backend.reserveSemantic(grant, reservationTarget, TARGET, DOC_REF, CONTROL_REF, { sceneRevision: scene, nodeRef })).ok, true);
    const result = await action(backend, scene);
    await backend.release();
    return result;
  };
  const toggled = await runAction((b, scene) => b.toggle({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, nodeRef: ref("Enable option"), sceneRevision: scene }), ref("Enable option"));
  assert.equal(toggled.ok, true, toggled.ok ? "" : toggled.code);
  if (toggled.ok) assert.equal(toggled.value.toggleState, "on");
  const selected = await runAction((b, scene) => b.select({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, nodeRef: ref("Option A"), sceneRevision: scene }), ref("Option A"));
  assert.equal(selected.ok, true, selected.ok ? "" : selected.code);
  if (selected.ok) assert.equal(selected.value.selectionState, "selected");
  const expanded = await runAction((b, scene) => b.expandCollapse({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, nodeRef: ref("Details expander"), sceneRevision: scene, expandAction: "expand" }), ref("Details expander"));
  assert.equal(expanded.ok, true, expanded.ok ? "" : expanded.code);
  if (expanded.ok) assert.equal(expanded.value.expandState, "expanded");
  const scrolled = await runAction((b, scene) => b.scrollNode({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, nodeRef: ref("Scrollable list"), sceneRevision: scene, amount: 120 }), ref("Scrollable list"));
  assert.equal(scrolled.ok, true, scrolled.ok ? "" : scrolled.code);

  // Generic set-value: binds exact old/new values and compares the complete value, not a prefix.
  const single = ref("Fixture single line");
  const beforeValue = await backend.inspect(TARGET, "discover", "discover");
  assert.equal(beforeValue.ok, true);
  if (beforeValue.ok) {
    const scene = beforeValue.value.sceneRevision!;
    assert.equal((await backend.reserveSemantic(grant, reservationTarget, TARGET, DOC_REF, CONTROL_REF, { sceneRevision: scene, nodeRef: single })).ok, true);
    const set = await backend.setValue({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, nodeRef: single, sceneRevision: scene, value: "updated-complete-value" });
    assert.equal(set.ok, true, set.ok ? "" : set.code);
    if (set.ok) {
      assert.equal(fake.node("Fixture single line").value, "updated-complete-value");
      assert.equal(set.value.valueDigest, hash("updated-complete-value"));
      assert.equal(set.value.length, [..."updated-complete-value"].length);
      assert.equal(set.value.oldValueDigest, hash("old-value"));
    }
    await backend.release();
  }
  assert.equal(fake.state.calls.filter((call) => call === "set-value").length, 1, "set-value never replays");
});

// Scene revision changes after every mutation; re-observe before the next action.
function BACKEND_SCENE(_backend: LocalUiaBackend): string { return SCENE_A; }

test("stale scenes, tab/identity changes, modal presence, duplicate labels, password/read-only and truncated readback refuse with zero mutation or replay", async () => {
  const fake = semanticPort();
  seedFixture(fake.state);
  const backend = new LocalUiaBackend({ port: fake.port, route: createExperimentalTestRouteAuthority({ generation: "gen-refuse", facts: { environmentId: "env1" } }).authority, session: "s2", environment: "env1" });
  const observed = await backend.inspect(TARGET, "discover", "discover");
  assert.equal(observed.ok, true);
  if (!observed.ok) return;
  // Stale scene refuses before dispatch.
  assert.equal((await backend.reserveSemantic(grant, reservationTarget, TARGET, DOC_REF, CONTROL_REF, { sceneRevision: SCENE_A, nodeRef: ref("Save") })).ok, true);
  const stale = await backend.invoke({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, nodeRef: ref("Save"), sceneRevision: SCENE_B });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.code, "LOCAL_SCENE_STALE");
  assert.equal(fake.state.dispatched, 0);
  await backend.release();

  // Modal presence refuses actions on nodes behind the modal.
  fake.state.modalPresent = true;
  const modalObserved = await backend.inspect(TARGET, "discover", "discover");
  assert.equal(modalObserved.ok, true);
  if (modalObserved.ok) {
    assert.equal((await backend.reserveSemantic(grant, reservationTarget, TARGET, DOC_REF, CONTROL_REF, { sceneRevision: modalObserved.value.sceneRevision!, nodeRef: ref("Save") })).ok, false);
    assert.equal(fake.state.dispatched, 0);
  }
  fake.state.modalPresent = false;

  // Password / read-only / truncated readback refuse before any write dispatch.
  {
    const fresh = await backend.inspect(TARGET, "discover", "discover");
    assert.equal(fresh.ok, true);
    if (fresh.ok) {
      const passwordReserved = await backend.reserveSemantic(grant, reservationTarget, TARGET, DOC_REF, CONTROL_REF, { sceneRevision: fresh.value.sceneRevision!, nodeRef: ref("Protected password") });
      assert.equal(passwordReserved.ok, false);
      if (!passwordReserved.ok) assert.equal(passwordReserved.code, "LOCAL_EDITOR_PASSWORD_PROTECTED");
    }
  }
  {
    const fresh = await backend.inspect(TARGET, "discover", "discover");
    assert.equal(fresh.ok, true);
    if (fresh.ok) {
      assert.equal((await backend.reserveSemantic(grant, reservationTarget, TARGET, DOC_REF, CONTROL_REF, { sceneRevision: fresh.value.sceneRevision!, nodeRef: ref("Read only") })).ok, true);
      const refused = await backend.setValue({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, nodeRef: ref("Read only"), sceneRevision: fresh.value.sceneRevision!, value: "mutate" });
      assert.equal(refused.ok, false, "Read only");
      if (!refused.ok) assert.equal(refused.code, "LOCAL_EDITOR_NOT_WRITABLE");
      assert.equal(fake.state.dispatched, 0, "Read only never dispatches");
      await backend.release();
    }
  }
  // Truncated value read-back refuses.
  fake.node("Fixture single line").valueTruncated = true;
  const truncObs = await backend.inspect(TARGET, "discover", "discover");
  assert.equal(truncObs.ok, true);
  if (truncObs.ok) {
    assert.equal((await backend.reserveSemantic(grant, reservationTarget, TARGET, DOC_REF, CONTROL_REF, { sceneRevision: truncObs.value.sceneRevision!, nodeRef: ref("Fixture single line") })).ok, true);
    const refused = await backend.setValue({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, nodeRef: ref("Fixture single line"), sceneRevision: truncObs.value.sceneRevision!, value: "x" });
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.code, "LOCAL_VALUE_READBACK_UNAVAILABLE");
    await backend.release();
  }
  fake.node("Fixture single line").valueTruncated = false;

  // Duplicate labels: exact nodeRef identifies one control, and an ambiguous option result refuses without retry.
  const dupObs = await backend.inspect(TARGET, "discover", "discover");
  assert.equal(dupObs.ok, true);
  if (dupObs.ok) {
    assert.equal((await backend.reserveSemantic(grant, reservationTarget, TARGET, DOC_REF, CONTROL_REF, { sceneRevision: dupObs.value.sceneRevision!, nodeRef: ref("duplicate-a") })).ok, true);
    fake.state.duplicateSelect = true;
    const ambiguous = await backend.select({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, nodeRef: ref("duplicate-a"), sceneRevision: dupObs.value.sceneRevision!, option: "same" });
    assert.equal(ambiguous.ok, false);
    if (!ambiguous.ok) assert.equal(ambiguous.code, "LOCAL_SELECT_OPTION_AMBIGUOUS");
    assert.equal(fake.state.calls.filter((call) => call === "select").length, 1, "ambiguous select never replays");
    await backend.release();
  }

  // Tab switch/document identity change invalidates observation binding before any dispatch.
  const tabObs = await backend.inspect(TARGET, "discover", "discover");
  assert.equal(tabObs.ok, true);
  fake.state.documentRef = "9".repeat(64);
  const dispatchedBeforeTabSwitch = fake.state.dispatched;
  const tabSwitch = await backend.reserveSemantic(grant, reservationTarget, TARGET, DOC_REF, CONTROL_REF, { sceneRevision: SCENE_A, nodeRef: ref("Save") });
  assert.equal(tabSwitch.ok, false);
  if (!tabSwitch.ok) assert.equal(tabSwitch.code, "LOCAL_DOCUMENT_IDENTITY_CHANGED");
  assert.equal(fake.state.dispatched, dispatchedBeforeTabSwitch);
});

test("invoke without an observable change stays uncertain and is never replayed", async () => {
  const fake = semanticPort();
  seedFixture(fake.state);
  fake.state.noEffect = true;
  const backend = new LocalUiaBackend({ port: fake.port, route: createExperimentalTestRouteAuthority({ generation: "gen-unchanged", facts: { environmentId: "env1" } }).authority, session: "s", environment: "env1" });
  const obs = await backend.inspect(TARGET, "discover", "discover");
  assert.ok(obs.ok);
  const sceneRevision = obs.value.sceneRevision!, nodeRef = ref("Save");
  assert.ok((await backend.reserveSemantic(grant, reservationTarget, TARGET, DOC_REF, CONTROL_REF, { sceneRevision, nodeRef })).ok);
  const invoked = await backend.invoke({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, sceneRevision, nodeRef });
  assert.ok(!invoked.ok);
  assert.equal(invoked.delivery, "uncertain");
  assert.equal(fake.state.dispatched, 1);
  await backend.release();
});

test("write timeout and reverted set-value never replay and report failure without success", async () => {
  for (const mode of ["timeout", "revert"] as const) {
    const fake = semanticPort();
    seedFixture(fake.state);
    const backend = new LocalUiaBackend({ port: fake.port, route: createExperimentalTestRouteAuthority({ generation: `gen-${mode}`, facts: { environmentId: "env1" } }).authority, session: "s", environment: "env1" });
    const obs = await backend.inspect(TARGET, "discover", "discover");
    assert.equal(obs.ok, true);
    if (!obs.ok) continue;
    const scene = obs.value.sceneRevision!;
    assert.equal((await backend.reserveSemantic(grant, reservationTarget, TARGET, DOC_REF, CONTROL_REF, { sceneRevision: scene, nodeRef: ref("Fixture single line") })).ok, true);
    if (mode === "timeout") fake.state.failTimeout = true; else fake.state.revertSetValue = true;
    const refused = await backend.setValue({ target: TARGET, documentRef: DOC_REF, controlRef: CONTROL_REF, nodeRef: ref("Fixture single line"), sceneRevision: scene, value: "new-value" });
    assert.equal(refused.ok, false, mode);
    if (!refused.ok) assert.equal(refused.code, mode === "timeout" ? "LOCAL_SEMANTIC_WORKER_UNAVAILABLE" : "LOCAL_TEXT_VERIFICATION_FAILED");
    assert.equal(fake.state.calls.filter((call) => call === "set-value").length, 1, `${mode} never replays`);
    await backend.release();
  }
  // Defense in depth: a worker observation that carries password value text is rejected as invalid.
  const fake = semanticPort();
  seedFixture(fake.state);
  const backend = new LocalUiaBackend({ port: fake.port, route: createExperimentalTestRouteAuthority({ generation: "gen-privacy", facts: { environmentId: "env1" } }).authority, session: "s", environment: "env1" });
  const original = backend.inspect.bind(backend);
  void original;
  const badPort: LocalUiaExecutionPort = { ...fake.port, async inspect() { const obs = fake.observe(); return { ...obs, nodes: obs.nodes!.map((node) => node.password ? { ...node, value: "leaked-secret" } : node) } as LocalSemanticObservation; } };
  const badBackend = new LocalUiaBackend({ port: badPort, route: createExperimentalTestRouteAuthority({ generation: "gen-privacy-2", facts: { environmentId: "env1" } }).authority, session: "s", environment: "env1" });
  const rejected = await badBackend.inspect(TARGET, "discover", "discover");
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.equal(rejected.code, "LOCAL_SEMANTIC_OBSERVATION_INVALID");
});

test("plan vocabulary admits background semantic actions only with observe and native-action ceilings", () => {
  const base = {
    contractVersion: APP_PILOT_CONTRACT_VERSION, planId: "plan-m2", revision: 1,
    target: { appId: "notepad", targetId: "notepad", executableDigest: "a".repeat(64), intent: "invoke the Save button" },
    destination: { provider: "provider-a", model: "vision-a", origin: null },
    steps: [{ stepId: "step-1", targetIntent: "Observe then invoke Save", expectedPostconditions: ["Save invoked"], actionCeiling: ["observe", "invoke", "toggle", "setValue"], effectCeiling: ["capture", "native-action"], timeCeilingMs: 30_000 }],
    timeCeilingMs: 60_000,
  };
  const accepted = sealAppPilotPlan(base);
  assert.equal(accepted.ok, true, accepted.ok ? "" : `${accepted.code} ${accepted.message}`);
  const missingObserve = sealAppPilotPlan({ ...base, planId: "plan-m2-b", steps: [{ ...base.steps[0]!, actionCeiling: ["invoke"], effectCeiling: ["native-action"] }] });
  assert.equal(missingObserve.ok, false);
  if (!missingObserve.ok) assert.equal(missingObserve.code, "PLAN_STEP_VIEW_SOURCE_MISSING");
});

/* ------------------------------------------------------------------ */
/* Model-facing tool surface: observe node refs + background actions   */
/* ------------------------------------------------------------------ */

function mockDriver(events: string[] = []): ReservationDriver {
  let ownedDescriptorId = "";
  return {
    exclusionMethod: "cooperative-fixture",
    crossProcess: {
      async acquire() { events.push("owner-acquire"); return { ok: true as const }; },
      async renew() { return true; },
      async release() { events.push("owner-release"); return { ok: true as const, verified: true as const }; },
      async inspect() { return ownedDescriptorId ? { owned: true, descriptorId: ownedDescriptorId } : { owned: false }; },
    },
    emergencyControlAvailable: () => true,
    async persistIntent(descriptor) { events.push("persist-intent"); ownedDescriptorId = descriptor.descriptorId; return true; },
    async reserve(input) {
      events.push("native-reserve");
      return { ok: true as const, ack: { leaseId: input.leaseId, generation: input.descriptor.generation, taskId: input.descriptor.taskId, attemptId: input.descriptor.attemptId, routeRef: input.descriptor.routeRef, routeMode: input.descriptor.routeMode, targetIdentity: input.descriptor.targetRef, environmentId: input.descriptor.environmentId, coveredSurfaces: input.surfaces, previousState: "enabled", ownedChanges: [], expiresAtMonoMs: input.deadlineMonoMs } };
    },
    async fence() { events.push("fence"); },
    async quiesce() { events.push("quiesce"); return { ok: true as const }; },
    async release() { events.push("native-release"); return { ok: true as const, targetUsable: true, heldInput: false as const, verified: true as const }; },
    async recover() { events.push("recover"); return { recovered: true }; },
  };
}

function setupHost() {
  const root = mkdtempSync(path.join(os.tmpdir(), "app-pilot-m2-"));
  const agentDir = path.join(root, "agent");
  const settingsPaths = { global: path.join(agentDir, "settings.json"), project: path.join(root, "project", ".pi", "settings.json") };
  const helperPath = path.join(root, "helper.exe");
  writeFileSync(helperPath, Buffer.from([0x4d, 0x5a, 0x00, 0x00]));
  const executable = path.join(root, "notepad.exe");
  writeFileSync(executable, "MZ fixture");
  const target = { processId: 4242, processStartTime: TICKS, processStartIso: new Date(Number(BigInt(TICKS) / 10_000n - 11644473600000n)).toISOString(), executable, elevated: false, windows: [{ windowHandle: "77", x: 0, y: 0, width: 100, height: 80, dpiX: 96, dpiY: 96 }] };
  const fake = semanticPort();
  seedFixture(fake.state);
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const counters = { spawns: 0, factories: 0 };
  const ctx: any = {
    hasUI: true, cwd: "C:/project", model: { provider: "provider-a", id: "vision-a", input: ["text", "image"] },
    modelRegistry: { getApiKeyForProvider: async () => "test-auth" }, signal: undefined,
    sessionManager: { getSessionId: () => "session-m2", getCwd: () => "C:/project", getBranchId: () => "branch-a", getRuntimeEpoch: () => "1", getEntries: () => [] },
    ui: { prompts: [] as any[], notices: [] as string[], async confirm(title: string, message: string) { this.prompts.push({ title, message }); return true; }, async select(_q: string, labels: string[]) { return labels[0]; }, notify(message: string) { this.notices.push(message); } },
  };
  const extension = createAppPilotExtensionForTest({
    settingsPaths, helperPath, executableDigest: "a".repeat(64), nativeAssetManifestDigest: "a".repeat(64),
    reservationDriver: mockDriver(),
    localSemanticPort: () => { counters.factories += 1; return fake.port; },
    spawnProcess: (() => { counters.spawns += 1; throw new Error("foreground helper must not spawn for background semantic actions"); }) as never,
    humanUI: { hasUI: true, async confirm(prompt: any) { return ctx.ui.confirm(prompt.title, prompt.message); } },
    attachProbe: async () => [target], targetProbe: async () => [target],
  });
  extension({ registerTool(tool: any) { tools[tool.name] = tool; }, registerCommand(name: string, value: any) { commands[name] = value; }, on() {}, appendEntry() {} } as never);
  return { root, tools, ctx, counters, fake, dispose() { rmSync(root, { recursive: true, force: true }); } };
}

test("model-facing observe returns node ids with bounded labels/states/patterns/scene revision and semantic actions bind to fresh view + target", async () => {
  const host = setupHost();
  try {
    assert.equal((await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx)).details.status, "ok");
    const observed = await host.tools.app_pilot_observe.execute("observe", { query: "save" }, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    const viewId = observed.details.viewId;
    const sceneRevision = observed.details.sceneRevision;
    assert.ok(typeof viewId === "string" && viewId.startsWith("lsv_"));
    assert.equal(sceneRevision, SCENE_A);
    assert.match(observed.content[0].text, new RegExp(ref("Save")));
    assert.match(observed.content[0].text, /Save/u);
    assert.match(observed.content[0].text, /patterns=invoke/u);
    assert.doesNotMatch(observed.content[0].text, /fixture-secret/u, "password values are never disclosed");
    assert.equal(observed.details.disclosure, "bounded-semantic-uia-redacted");

    // Raw coordinates and physical typing are refused on the background path.
    const raw = await host.tools.app_pilot_input.execute("input", { action: "invoke", viewId, nodeId: ref("Save"), x: 12, y: 12 }, undefined, undefined, host.ctx);
    assert.equal(raw.details.status, "blocked");
    assert.equal(raw.details.code, "RAW_COORDINATE_ACTION_NOT_ALLOWED");
    const missingNode = await host.tools.app_pilot_input.execute("input", { action: "invoke", viewId }, undefined, undefined, host.ctx);
    assert.equal(missingNode.details.code, "SEMANTIC_NODE_REQUIRED");
    // Physical typing is now a foreground-takeover action and requires a fresh model-seen view;
    // without one it refuses before any native spawn/input while the background fake is untouched.
    const typed = await host.tools.app_pilot_input.execute("input", { action: "type", text: "x" }, undefined, undefined, host.ctx);
    assert.equal(typed.details.status, "blocked");
    assert.equal(typed.details.code, "REFRESH_REQUIRED");
    assert.equal(host.fake.state.dispatched, 0);
    assert.equal(host.counters.spawns, 0);

    // Invoke binds node + scene + target and verifies via fresh read-back with verified release.
    const invoked = await host.tools.app_pilot_input.execute("input", { action: "invoke", viewId, nodeId: ref("Save") }, undefined, undefined, host.ctx);
    assert.equal(invoked.details.status, "ok", invoked.content[0].text);
    assert.equal(invoked.details.verified, true);
    assert.equal(invoked.details.method, "local-uia");
    assert.equal(invoked.details.mode, "background-uia");
    assert.equal(invoked.details.needsForegroundApproval, false);
    assert.equal(invoked.details.released, true);
    assert.equal(host.fake.state.calls.filter((call) => call === "invoke").length, 1);
    assert.equal(host.fake.state.calls.includes("reserve"), true);
    assert.equal(host.fake.state.calls.includes("release"), true);
    assert.equal(host.counters.spawns, 0, "no foreground helper/guardian/focus path");

    // Stale view after a scene change refuses without replay.
    const toggled = await host.tools.app_pilot_input.execute("input", { action: "toggle", viewId, nodeId: ref("Enable option") }, undefined, undefined, host.ctx);
    assert.equal(toggled.details.status, "blocked", "old view/scene cannot be reused");
    assert.match(String(toggled.details.code), /LOCAL_SCENE_STALE|LOCAL_SEMANTIC_OBSERVATION_REQUIRED/u);
    assert.equal(host.fake.state.calls.filter((call) => call === "toggle").length, 0);
    const nextView = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    const nextAction = await host.tools.app_pilot_input.execute("input", { action: "toggle", viewId: nextView.details.viewId, nodeId: ref("Enable option") }, undefined, undefined, host.ctx);
    assert.equal(nextAction.details.status, "ok", nextAction.content[0].text);
    assert.equal(nextAction.details.releaseVerified, true);
    assert.equal(host.fake.state.calls.filter(call => call === "reserve").length, 2);
    assert.equal(host.fake.state.calls.filter(call => call === "release").length, 2);
    assert.equal(host.counters.factories, 1, "use the live transport with a new reservation per action");

    // Raw action slices are rejected before reservation on this background path.
    const selectMissingOption = await host.tools.app_pilot_input.execute("input", { action: "scroll", viewId, nodeId: ref("Scrollable list"), amount: 0 }, undefined, undefined, host.ctx);
    assert.equal(selectMissingOption.details.status, "blocked");
    assert.equal(selectMissingOption.details.code, "INPUT_PROPOSAL_INVALID");
    assert.equal(host.counters.spawns, 0);
  } finally { host.dispose(); }
});

test("model-facing setValue verifies the full value and refuses password nodes without disclosure", async () => {
  const host = setupHost();
  try {
    assert.equal((await host.tools.app_pilot_select_target.execute("select", { app: "notepad" }, undefined, undefined, host.ctx)).details.status, "ok");
    const observed = await host.tools.app_pilot_observe.execute("observe", {}, undefined, undefined, host.ctx);
    assert.equal(observed.details.status, "ok", observed.content[0].text);
    const set = await host.tools.app_pilot_input.execute("input", { action: "setValue", viewId: observed.details.viewId, nodeId: ref("Fixture single line"), value: "model-set-full-value" }, undefined, undefined, host.ctx);
    assert.equal(set.details.status, "ok", set.content[0].text);
    assert.equal(set.details.verified, true);
    assert.equal(set.details.valueDigest, hash("model-set-full-value"));
    assert.equal(host.fake.node("Fixture single line").value, "model-set-full-value");
    const passwordRef = observed.details.observation.nodes.find((node: LocalSemanticNode) => node.password)?.nodeRef;
    assert.ok(passwordRef);
    assert.equal(JSON.stringify(observed).includes("fixture-secret"), false, "password value never appears in tool output/details");
    const passwordSet = await host.tools.app_pilot_input.execute("input", { action: "setValue", viewId: observed.details.viewId, nodeId: passwordRef, value: "nope" }, undefined, undefined, host.ctx);
    assert.equal(passwordSet.details.status, "blocked");
    assert.equal(passwordSet.details.code, "LOCAL_EDITOR_PASSWORD_PROTECTED");
    assert.equal(host.fake.state.calls.filter((call) => call === "set-value").length, 1, "refused password setValue never dispatches or replays");
    assert.equal(host.counters.spawns, 0);
  } finally { host.dispose(); }
});
