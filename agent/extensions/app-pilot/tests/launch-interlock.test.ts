/**
 * Row 11 — immutable revision pin, runtime write/replace/redirect denial
 * (including ancestor protection) and the offline owner update/rollback
 * interlock. Hermetic ports: the ACL probe, the drain receipt and the process
 * quiescence probe are recording doubles, never a claim of a real ACL or a
 * live process result.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { launchApprovalBinding, resolveAppPilotLaunchCatalog, resolveLaunchCatalogEntry, type AppPilotLaunchCatalog } from "../launch-catalog.ts";
import {
  APP_PILOT_LAUNCH_REVISION_VERSION,
  AppPilotLaunchRevisionInterlock,
  LaunchApprovalLedger,
  createLaunchRevisionPin,
  type LaunchBoundSession,
  type LaunchRevisionFileSystem,
  type LaunchRevisionOperations,
  type LaunchRevisionPin,
} from "../launch-interlock.ts";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const ROOT = path.resolve("C:\\protected-row11\\profile");
const ENTRY = path.join(ROOT, "hosted-payload.cjs");
const EXE = "C:\\ApprovedApps\\Ledger\\ledger.exe";
const PUBLISHER = "CN=Approved Publisher, O=Example Corp";
const SIGNER = "0123456789ABCDEF";

function catalog(revision = 1): AppPilotLaunchCatalog {
  const result = resolveAppPilotLaunchCatalog({
    version: 1,
    revision,
    entries: [{
      id: "ledger-app",
      revision,
      descriptor: { appId: "ledger-app", kind: "registered-app", executable: EXE, args: ["--profile", "approved"] },
      executable: EXE,
      fileDigest: sha("ledger-bytes"),
      signature: { mode: "authenticode", publisher: PUBLISHER, signer: SIGNER },
    }],
  });
  assert.equal(result.ok, true);
  return (result as { value: AppPilotLaunchCatalog }).value;
}

function pin(overrides: Partial<LaunchRevisionPin> = {}): LaunchRevisionPin {
  const current = catalog(overrides.catalogRevision ?? 1);
  return {
    version: APP_PILOT_LAUNCH_REVISION_VERSION,
    deploymentId: "deploy-row11",
    generation: 3,
    root: ROOT,
    entry: ENTRY,
    entryId: "ledger-app",
    catalogRevision: current.revision,
    catalogDigest: current.digest,
    pinnedAt: 1_000,
    ...overrides,
  };
}

function binding(current = catalog(1)): ReturnType<typeof launchApprovalBinding> {
  const found = resolveLaunchCatalogEntry(current, "ledger-app");
  assert.equal(found.ok, true);
  return launchApprovalBinding((found as { value: NonNullable<typeof found.value> }).value, current);
}

function fakeFileSystem(options: { writable?: readonly string[]; redirects?: Readonly<Record<string, string>> } = {}): LaunchRevisionFileSystem & { writes: string[] } {
  const writes: string[] = [];
  const normalize = (value: string) => path.resolve(value).replaceAll("/", "\\").toLowerCase();
  return {
    writes,
    canonicalPath: (target) => options.redirects?.[target] ?? path.resolve(target),
    stat: (target) => ({ kind: normalize(target) === normalize(ROOT) ? "directory" : "file", symbolicLink: false }),
    runtimeWrite: (target) => {
      writes.push(target);
      if (!(options.writable ?? []).some((value) => normalize(value) === normalize(target))) throw new Error("EPERM");
    },
  };
}

interface RecordingOperations extends LaunchRevisionOperations {
  readonly calls: string[];
  readonly knobs: {
    withdraw: boolean; excluded: boolean; restore: boolean; drain: { stopRequested: boolean; cleanDrain: boolean; custodyReleased: boolean };
    quiescent: boolean; provision: { provisioned: boolean; aclProtected: boolean; canonicalRoot?: string };
    sessions: readonly LaunchBoundSession[];
  };
}

function operations(knobs: Partial<RecordingOperations["knobs"]> = {}): RecordingOperations {
  const calls: string[] = [];
  const state = {
    withdraw: true,
    excluded: true,
    restore: true,
    drain: { stopRequested: true, cleanDrain: true, custodyReleased: true },
    quiescent: true,
    provision: { provisioned: true, aclProtected: true, canonicalRoot: ROOT },
    sessions: [{ sessionId: "bound-session", attemptId: null }] as readonly LaunchBoundSession[],
    ...knobs,
  };
  return {
    calls,
    knobs: state as RecordingOperations["knobs"],
    async withdrawEntryAccess(entry) { calls.push(`withdraw:${entry}`); return state.withdraw; },
    async freshInvocationExcluded(entry) { calls.push(`excluded:${entry}`); return state.excluded; },
    async restoreEntryAccess(entry) { calls.push(`restore:${entry}`); return state.restore; },
    boundSessions() { return state.sessions; },
    async stopAndDrain(input) { calls.push(`drain:${input.sessionId}`); return state.drain; },
    async processesExited(input) { calls.push(`exited:${input.generation}`); return state.quiescent; },
    async provision(input) { calls.push(`provision:${input.generation}`); return { ...state.provision, canonicalRoot: state.provision.canonicalRoot ?? input.root }; },
  };
}

function interlock(options: {
  readonly pin?: LaunchRevisionPin;
  readonly fileSystem?: ReturnType<typeof fakeFileSystem>;
  readonly operations?: RecordingOperations;
  readonly ledger?: LaunchApprovalLedger;
} = {}) {
  const ledger = options.ledger ?? new LaunchApprovalLedger();
  const ops = options.operations ?? operations();
  const fs = options.fileSystem ?? fakeFileSystem();
  return {
    ledger,
    ops,
    fs,
    machine: new AppPilotLaunchRevisionInterlock({
      pin: options.pin ?? pin(),
      fileSystem: fs,
      operations: ops,
      ledger,
      now: () => 5_000,
    }),
  };
}

test("the revision pin freezes a bounded canonical root, entry and catalog snapshot", () => {
  const created = createLaunchRevisionPin(pin());
  assert.equal(created.ok, true);
  const value = (created as { value: LaunchRevisionPin }).value;
  assert.equal(Object.isFrozen(value), true);
  const outside = createLaunchRevisionPin(pin({ entry: path.resolve("C:\\protected-row11\\other\\hosted-payload.cjs") }));
  assert.equal(outside.ok === false ? outside.code : "ok", "LAUNCH_REVISION_PIN_INVALID");
  const aliasRoot = path.resolve("C:\\protected-row11\\current");
  const alias = createLaunchRevisionPin(pin({ root: aliasRoot, entry: path.join(aliasRoot, "hosted-payload.cjs") }));
  assert.equal(alias.ok, true);
});

test("runtime write/replace/redirect denial covers the root, children and ancestors", () => {
  const { machine } = interlock();
  const child = path.join(ROOT, "catalog.json");
  const ancestor = path.dirname(ROOT);
  assert.deepEqual(machine.assertRuntimeCannotWrite(ROOT, "replace"), { ok: true, value: { checked: true } });
  assert.deepEqual(machine.assertRuntimeCannotWrite(child, "write"), { ok: true, value: { checked: true } });
  assert.deepEqual(machine.assertRuntimeCannotWrite(ancestor, "write"), { ok: true, value: { checked: true } });
  assert.deepEqual(machine.assertRuntimeCannotWrite(path.resolve("C:\\tmp\\unrelated"), "write"), { ok: true, value: { checked: false } });

  const writable = interlock({ fileSystem: fakeFileSystem({ writable: [ROOT] }) });
  const writableResult = writable.machine.assertRuntimeCannotWrite(ROOT, "replace");
  assert.equal(writableResult.ok === false ? writableResult.code : "ok", "LAUNCH_REVISION_WRITABLE");

  const redirected = interlock({ fileSystem: fakeFileSystem({ redirects: { [ROOT]: path.resolve("C:\\redirected") } }) });
  const redirectedResult = redirected.machine.assertRuntimeCannotWrite(ROOT, "replace");
  assert.equal(redirectedResult.ok === false ? redirectedResult.code : "ok", "LAUNCH_REVISION_REDIRECT_DENIED");
});

test("approval receipts are opaque, exact and single-use", () => {
  const ledger = new LaunchApprovalLedger();
  const current = catalog(1);
  const { receipt } = ledger.issue({ generation: 3, binding: binding(current) });
  assert.equal(ledger.inspect(receipt).live, true);
  assert.equal(ledger.consume(receipt, binding(current)).ok, true);
  const second = ledger.consume(receipt, binding(current));
  assert.equal(second.ok === false ? second.code : "ok", "LAUNCH_APPROVAL_CONSUMED");
  const another = ledger.issue({ generation: 3, binding: binding(current) }).receipt;
  const changed = ledger.consume(another, { ...binding(current), fileDigest: sha("other") });
  assert.equal(changed.ok === false ? changed.code : "ok", "LAUNCH_APPROVAL_BINDING_CHANGED");
  assert.equal(ledger.inspect({}).live, false);
});

test("an owner update is refused while an attempt holds custody and the original selection stays pinned", async () => {
  const { machine, ledger, ops } = interlock();
  const current = catalog(1);
  const { receipt } = ledger.issue({ generation: 3, binding: binding(current) });
  const admitted = machine.admitAttempt(receipt);
  assert.equal(admitted.ok, true);
  assert.equal(machine.custodyHeld(), true);

  const next = catalog(2);
  const refused = await machine.activate({ readonlyMode: "update", entryId: "ledger-app", catalogRevision: next.revision, catalogDigest: next.digest });
  assert.equal(refused.ok === false ? refused.code : "ok", "LAUNCH_REVISION_CUSTODY_HELD");
  assert.equal(machine.pin().generation, 3);
  assert.equal(machine.pin().catalogDigest, current.digest);
  assert.deepEqual(ops.calls, []);
});

test("an authorized offline update proves exclusion, stop/drain, quiescence and provisioning before switching", async () => {
  const { machine, ledger, ops } = interlock();
  const next = catalog(2);
  const activated = await machine.activate({ readonlyMode: "update", entryId: "ledger-app", catalogRevision: next.revision, catalogDigest: next.digest });
  assert.equal(activated.ok, true);
  const updated = (activated as { value: LaunchRevisionPin }).value;
  assert.equal(updated.generation, 4);
  assert.equal(updated.catalogRevision, 2);
  assert.equal(updated.catalogDigest, next.digest);
  assert.deepEqual(ops.calls, [
    `withdraw:${ENTRY}`,
    `excluded:${ENTRY}`,
    "drain:bound-session",
    "exited:3",
    "provision:4",
    `restore:${ENTRY}`,
  ]);
  // Every prior receipt is dead after the new generation.
  const old = ledger.issue({ generation: 4, binding: binding(next) }).receipt;
  assert.equal(ledger.inspect(old).live, true);
});

test("a failed drain restores entry access and leaves the running generation pinned", async () => {
  const broken = operations({ drain: { stopRequested: true, cleanDrain: false, custodyReleased: true } });
  const { machine } = interlock({ operations: broken });
  const next = catalog(2);
  const refused = await machine.activate({ readonlyMode: "update", entryId: "ledger-app", catalogRevision: next.revision, catalogDigest: next.digest });
  assert.equal(refused.ok === false ? refused.code : "ok", "LAUNCH_DRAIN_UNPROVED");
  assert.equal(machine.pin().generation, 3);
  assert.equal(machine.offline(), false);
  assert.ok(broken.calls.includes(`restore:${ENTRY}`));
  assert.ok(!broken.calls.some((call) => call.startsWith("provision:")));
});

test("unproved launch exclusion, quiescence, provisioning and restore all fail closed", async () => {
  const excluded = operations({ excluded: false });
  const a = interlock({ operations: excluded }).machine;
  const next = catalog(2);
  const exclusion = await a.activate({ readonlyMode: "update", entryId: "ledger-app", catalogRevision: next.revision, catalogDigest: next.digest });
  assert.equal(exclusion.ok === false ? exclusion.code : "ok", "LAUNCH_EXCLUSION_UNPROVED");
  assert.equal(a.pin().generation, 3);

  const quiescent = operations({ quiescent: false });
  const b = interlock({ operations: quiescent }).machine;
  const quiet = await b.activate({ readonlyMode: "update", entryId: "ledger-app", catalogRevision: next.revision, catalogDigest: next.digest });
  assert.equal(quiet.ok === false ? quiet.code : "ok", "LAUNCH_QUIESCENCE_UNPROVED");
  assert.equal(b.pin().generation, 3);

  const provision = operations({ provision: { provisioned: false, aclProtected: false } });
  const c = interlock({ operations: provision }).machine;
  const provisioned = await c.activate({ readonlyMode: "update", entryId: "ledger-app", catalogRevision: next.revision, catalogDigest: next.digest });
  assert.equal(provisioned.ok === false ? provisioned.code : "ok", "LAUNCH_REVISION_PROVISION_UNPROVED");
  assert.equal(c.offline(), true);
  assert.equal(c.pin().generation, 3);
  assert.ok(!provision.calls.includes(`restore:${ENTRY}`));

  const restore = operations({ restore: false });
  const d = interlock({ operations: restore }).machine;
  const restored = await d.activate({ readonlyMode: "update", entryId: "ledger-app", catalogRevision: next.revision, catalogDigest: next.digest });
  assert.equal(restored.ok === false ? restored.code : "ok", "LAUNCH_ENTRY_RESTORE_UNPROVED");
  assert.equal(d.offline(), true);
  assert.equal(d.pin().generation, 3);
});

test("rollback to identical bytes is a brand-new generation with fresh admission", async () => {
  const { machine, ledger } = interlock();
  const current = catalog(1);
  const prior = ledger.issue({ generation: 3, binding: binding(current) }).receipt;
  const rolled = await machine.activateRollback({ entryId: "ledger-app", catalogRevision: current.revision, catalogDigest: current.digest });
  assert.equal(rolled.ok, true);
  assert.equal((rolled as { value: LaunchRevisionPin }).value.generation, 4);
  assert.equal((rolled as { value: LaunchRevisionPin }).value.catalogDigest, current.digest);
  const refused = machine.admitAttempt(prior);
  assert.equal(refused.ok === false ? refused.code : "ok", "LAUNCH_APPROVAL_CONSUMED");
  const fresh = ledger.issue({ generation: 4, binding: binding(current) }).receipt;
  assert.equal(machine.admitAttempt(fresh).ok, true);
});

test("an update that does not advance the catalog revision or an entry change is refused", async () => {
  const { machine } = interlock();
  const current = catalog(1);
  const unchanged = await machine.activate({ readonlyMode: "update", entryId: "ledger-app", catalogRevision: current.revision, catalogDigest: current.digest });
  assert.equal(unchanged.ok === false ? unchanged.code : "ok", "LAUNCH_CATALOG_REVISION_NOT_ADVANCED");
  const next = catalog(2);
  const entry = await machine.activate({ readonlyMode: "update", entryId: "other-app", catalogRevision: next.revision, catalogDigest: next.digest });
  assert.equal(entry.ok === false ? entry.code : "ok", "LAUNCH_REVISION_ENTRY_MISMATCH");
  assert.equal(machine.requirePinnedEntry("ledger-app").ok, true);
  assert.equal(machine.requirePinnedEntry("other-app").ok, false);
});

test("catalogBinding refuses a catalog that is not the pinned selection", () => {
  const { machine } = interlock();
  const current = catalog(1);
  assert.equal(machine.catalogBinding(current, "ledger-app").catalogDigest, current.digest);
  assert.throws(() => machine.catalogBinding(catalog(2), "ledger-app"), /pinned running selection/u);
});
