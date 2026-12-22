/**
 * Row 11 — human attach selection, one-use launch approval, re-verification and
 * exclusion across shell-free creation, and the corroboration/cleanup gates.
 * Hermetic: every process result is a recording double. No live process, window,
 * GUI, provider or native effect exists here.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  launchApprovalBinding,
  resolveAppPilotLaunchCatalog,
  resolveLaunchCatalogEntry,
  verifyLaunchCatalogBinding,
  type AppPilotLaunchCatalog,
  type AppPilotLaunchCatalogEntry,
  type LaunchObservedIdentity,
} from "../launch-catalog.ts";
import { LaunchApprovalLedger, type LaunchRevisionPin } from "../launch-interlock.ts";
import {
  LaunchCreateUncertain,
  UNAVAILABLE_LAUNCH_IDENTITY_GUARD,
  UNAVAILABLE_LAUNCH_PROCESS_PORT,
  chooseLaunchWindow,
  launchApprovedCatalogEntry,
  requestLaunchApproval,
  selectAttachedTarget,
  stopOwnedLaunch,
  verifyAttachedTarget,
  type AttachSelection,
  type LaunchIdentityGuard,
  type LaunchProcessInspection,
  type LaunchProcessPort,
  type LaunchWindowRecord,
  type PackagedLaunchInspection,
  type PackagedLaunchPort,
  type LocalTargetInventoryPort,
} from "../launch-flow.ts";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const EXE = "C:\\ApprovedApps\\Ledger\\ledger.exe";
const PUBLISHER = "CN=Approved Publisher, O=Example Corp";
const SIGNER = "0123456789ABCDEF";
const PID = 4_242;
const TICKS = "638000000000000000";

function rawCatalog(entryOverrides: Record<string, unknown> = {}): { version: number; revision: number; entries: readonly Record<string, unknown>[] } {
  return {
    version: 1,
    revision: 1,
    entries: [{
      id: "ledger-app",
      revision: 1,
      descriptor: { appId: "ledger-app", kind: "registered-app", executable: EXE, args: ["--profile", "approved"] },
      executable: EXE,
      fileDigest: sha("ledger-bytes"),
      signature: { mode: "authenticode", publisher: PUBLISHER, signer: SIGNER },
      ...entryOverrides,
    }],
  };
}

function catalog(raw: unknown = rawCatalog()): AppPilotLaunchCatalog {
  const result = resolveAppPilotLaunchCatalog(raw);
  assert.equal(result.ok, true, result.ok ? "" : `${result.code}: ${result.error}`);
  return (result as { value: AppPilotLaunchCatalog }).value;
}

function entry(current: AppPilotLaunchCatalog): AppPilotLaunchCatalogEntry {
  const found = resolveLaunchCatalogEntry(current, "ledger-app");
  assert.equal(found.ok, true);
  return (found as { value: AppPilotLaunchCatalogEntry }).value;
}

function observed(overrides: Partial<LaunchObservedIdentity> = {}): LaunchObservedIdentity {
  return {
    descriptor: entry(catalog()).descriptor,
    executable: EXE,
    fileDigest: sha("ledger-bytes"),
    authenticode: { valid: true, publisher: PUBLISHER, signer: SIGNER },
    elevated: false,
    sessionId: "session-1",
    ...overrides,
  };
}

function approval(current: AppPilotLaunchCatalog, generation = 3): { ledger: LaunchApprovalLedger; receipt: object } {
  const ledger = new LaunchApprovalLedger();
  return { ledger, receipt: ledger.issue({ generation, binding: launchApprovalBinding(entry(current), current) }).receipt };
}

function identityGuard(options: { observed?: Partial<LaunchObservedIdentity>; hold?: boolean } = {}): LaunchIdentityGuard & { released(): number } {
  let released = 0;
  return {
    released: () => released,
    async openIdentity() { return observed(options.observed); },
    async holdExclusion() {
      if (options.hold === false) return undefined;
      return { proof: "exclusive-replace-write-handle", async release() { released += 1; } };
    },
  };
}

interface RecordingProcess {
  readonly created: readonly Readonly<{ executable: string; args: readonly string[]; appId: string; shell?: unknown }>[];
  readonly stops: readonly (readonly [number, string])[];
}

function processPort(options: {
  windows?: readonly LaunchWindowRecord[];
  inspection?: Partial<LaunchProcessInspection>;
  inspectionMissing?: boolean;
  createdExited?: boolean;
  proveStopped?: boolean;
  createThrows?: boolean;
  createError?: Error;
  windowsError?: string;
  running?: Readonly<{ processId: number; processStartUtcTicks: string; windowCount: number }>;
  runningSequence?: readonly (Readonly<{ processId: number; processStartUtcTicks: string; windowCount: number }> | undefined)[];
} = {}): { port: LaunchProcessPort; calls: RecordingProcess } {
  const created: Readonly<{ executable: string; args: readonly string[]; appId: string; shell?: unknown }>[] = [];
  const stops: (readonly [number, string])[] = [];
  const inspection: LaunchProcessInspection = {
    processId: PID,
    processStartUtcTicks: TICKS,
    imagePath: EXE,
    fileDigest: sha("ledger-bytes"),
    authenticode: { valid: true, publisher: PUBLISHER, signer: SIGNER },
    sessionId: "session-1",
    contained: true,
    elevated: false,
    ...options.inspection,
  };
  const calls: RecordingProcess = { created, stops };
  let runningCalls = 0;
  return {
    calls,
    port: {
      async create(request) {
        if (options.createThrows) throw new Error("spawn refused");
        if (options.createError) throw options.createError;
        created.push(request);
        return { processId: PID, processStartUtcTicks: TICKS };
      },
      async inspect() { return options.inspectionMissing || (options.createdExited && created.length > 0) ? undefined : inspection; },
      async windows(): Promise<readonly LaunchWindowRecord[]> {
        if (options.windowsError) throw new Error(options.windowsError);
        return options.windows ?? [{ windowHandle: "123456", visible: true, processId: PID, processStartUtcTicks: TICKS }];
      },
      async stop(processId, ticks) { stops.push([processId, ticks] as const); },
      async proveStopped() { return options.proveStopped ?? true; },
      async running() { if (!options.runningSequence) return options.running; return options.runningSequence[Math.min(runningCalls++, options.runningSequence.length - 1)]; },
    },
  };
}

test("a create that may have spawned carries its proved delivery across the port boundary", async () => {
  for (const delivery of ["created-and-stopped", "created-cleanup-uncertain"] as const) {
    const current = catalog();
    const { ledger, receipt } = approval(current);
    const { port } = processPort({ createError: new LaunchCreateUncertain(delivery) });
    const outcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard(), process: port });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) { assert.equal(outcome.code, "LAUNCH_CREATE_UNCERTAIN"); assert.equal(outcome.delivery, delivery); }
  }
});

test("a classic launch that hands off to a running instance is stopped and reported for attach", async () => {
  const current = catalog();
  const first = approval(current);
  const port = processPort({ createdExited: true, runningSequence: [undefined, { processId: 999, processStartUtcTicks: TICKS, windowCount: 1 }] });
  const handoff = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: first.receipt, ledger: first.ledger, identity: identityGuard(), process: port.port });
  assert.equal(handoff.ok, false);
  if (!handoff.ok) assert.equal(handoff.code, "LAUNCH_HANDOFF_REQUIRES_ATTACH");
  assert.deepEqual(port.calls.stops, [[PID, TICKS]]);

  const second = approval(current);
  const unproved = processPort({ createdExited: true, proveStopped: false, runningSequence: [undefined, { processId: 999, processStartUtcTicks: TICKS, windowCount: 1 }] });
  const uncertain = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: second.receipt, ledger: second.ledger, identity: identityGuard(), process: unproved.port });
  assert.equal(uncertain.ok, false);
  if (!uncertain.ok) assert.equal(uncertain.code, "LAUNCH_CLEANUP_UNCERTAIN");
});

test("an already-running classic app is handed off for attach instead of relaunched", async () => {
  const current = catalog();
  const first = approval(current);
  const withWindow = processPort({ running: { processId: 999, processStartUtcTicks: TICKS, windowCount: 1 } });
  const handoff = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: first.receipt, ledger: first.ledger, identity: identityGuard(), process: withWindow.port });
  assert.equal(handoff.ok, false);
  if (!handoff.ok) assert.equal(handoff.code, "LAUNCH_HANDOFF_REQUIRES_ATTACH");
  assert.equal(withWindow.calls.created.length, 0, "no second instance is created");
  assert.equal(withWindow.calls.stops.length, 0, "the existing instance is never stopped");

  const second = approval(current);
  const noWindow = processPort({ running: { processId: 999, processStartUtcTicks: TICKS, windowCount: 0 } });
  const refused = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: second.receipt, ledger: second.ledger, identity: identityGuard(), process: noWindow.port });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "LAUNCH_APP_RUNNING_NO_WINDOW");
  assert.equal(noWindow.calls.created.length, 0);
});

const inventory = (targets: readonly unknown[]): LocalTargetInventoryPort => ({ async list() { return targets; } });
const target = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  label: "Ledger fixture",
  appId: "ledger-app",
  kind: "win32",
  processId: PID,
  processStartUtcTicks: TICKS,
  windowHandle: "123456",
  elevated: false,
  ...overrides,
});

test("human attach selection returns only the selected bounded target", async () => {
  const second = { ...target(), appId: "other-app", label: "Other fixture", windowHandle: "654321" };
  const selected = await selectAttachedTarget({
    inventory: inventory([target(), second]),
    ui: { async select(_prompt, options) { assert.equal(options.length, 2); return options[1].id; } },
    now: () => 7,
  });
  assert.equal(selected.ok, true);
  const value = (selected as { value: AttachSelection }).value;
  assert.equal(value.target.appId, "other-app");
  assert.equal(value.selectedAt, 7);
  assert.equal(Object.isFrozen(value.target), true);
  assert.equal("label" in value.target, true);
});

test("attach refusals cover cancellation, missing UI, unbounded inventory, elevation and supervisors", async () => {
  const ui = { async select() { return undefined; } };
  assert.equal((await selectAttachedTarget({ inventory: inventory([target()]), ui })).ok === false ? (await selectAttachedTarget({ inventory: inventory([target()]), ui }) as { code: string }).code : "", "ATTACH_CANCELLED");
  const noUi = await selectAttachedTarget({ inventory: inventory([target()]) });
  assert.equal(noUi.ok === false ? noUi.code : "ok", "ATTACH_UI_UNAVAILABLE");
  const many = Array.from({ length: 65 }, (_, index) => target({ windowHandle: String(1000 + index) }));
  const unbounded = await selectAttachedTarget({ inventory: inventory(many), ui });
  assert.equal(unbounded.ok === false ? unbounded.code : "ok", "ATTACH_INVENTORY_UNBOUNDED");
  const malformed = await selectAttachedTarget({ inventory: inventory([{ ...target(), processId: -1 }]), ui });
  assert.equal(malformed.ok === false ? malformed.code : "ok", "ATTACH_INVENTORY_INVALID");
  const elevated = await selectAttachedTarget({ inventory: inventory([target({ elevated: true })]), ui: { async select(_p, options) { return options[0].id; } } });
  assert.equal(elevated.ok === false ? elevated.code : "ok", "ATTACH_ELEVATION_REFUSED");
  const supervisor = await selectAttachedTarget({ inventory: inventory([target({ appId: "pi-desktop", label: "Pi Desktop" })]), ui: { async select(_p, options) { return options[0].id; } } });
  assert.equal(supervisor.ok === false ? supervisor.code : "ok", "ATTACH_SUPERVISOR_TARGET");
});

test("a selected target that changed identity is refused rather than retargeted", async () => {
  const selected = await selectAttachedTarget({ inventory: inventory([target()]), ui: { async select(_p, options) { return options[0].id; } } });
  assert.equal(selected.ok, true);
  const value = (selected as { value: AttachSelection }).value;
  assert.equal(verifyAttachedTarget(value, { processId: PID, processStartUtcTicks: TICKS, windowHandle: "123456", appId: "ledger-app", elevated: false }).ok, true);
  const substituted = verifyAttachedTarget(value, { processId: PID, processStartUtcTicks: "999", windowHandle: "123456", appId: "ledger-app", elevated: false });
  assert.equal(substituted.ok === false ? substituted.code : "ok", "ATTACH_TARGET_SUBSTITUTED");
  const elevated = verifyAttachedTarget(value, { processId: PID, processStartUtcTicks: TICKS, windowHandle: "123456", appId: "ledger-app", elevated: true });
  assert.equal(elevated.ok === false ? elevated.code : "ok", "ATTACH_ELEVATION_REFUSED");
});

test("one-use launch approval is exact, secret-free and refuses a digest-only fixture by default", async () => {
  const current = catalog();
  const accepted = await requestLaunchApproval({ catalog: current, entryId: "ledger-app", generation: 3, ledger: new LaunchApprovalLedger(), ui: { async confirm(prompt) { assert.match(prompt.message, /single-use/u); return true; } } });
  assert.equal(accepted.ok, true);
  const denied = await requestLaunchApproval({ catalog: current, entryId: "ledger-app", generation: 3, ledger: new LaunchApprovalLedger(), ui: { async confirm() { return false; } } });
  assert.equal(denied.ok === false ? denied.code : "ok", "LAUNCH_APPROVAL_DENIED");
  const noUi = await requestLaunchApproval({ catalog: current, entryId: "ledger-app", generation: 3, ledger: new LaunchApprovalLedger() });
  assert.equal(noUi.ok === false ? noUi.code : "ok", "LAUNCH_BACKEND_UNAVAILABLE");
  const fixture = catalog(rawCatalog({ signature: { mode: "digest-only-fixture" } }));
  const fixtureRefused = await requestLaunchApproval({ catalog: fixture, entryId: "ledger-app", generation: 3, ledger: new LaunchApprovalLedger(), ui: { async confirm() { return true; } } });
  assert.equal(fixtureRefused.ok === false ? fixtureRefused.code : "ok", "LAUNCH_FIXTURE_NOT_AUTHORIZED");
  const unknown = await requestLaunchApproval({ catalog: current, entryId: "C:\\evil.exe", generation: 3, ledger: new LaunchApprovalLedger(), ui: { async confirm() { return true; } } });
  assert.equal(unknown.ok === false ? unknown.code : "ok", "LAUNCH_ENTRY_UNKNOWN");
});

test("approved launch re-verifies, holds exclusion, creates without shell and corroborates a unique window", async () => {
  const current = catalog();
  const { ledger, receipt } = approval(current);
  const identity = identityGuard();
  const { port, calls } = processPort();
  const outcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity, process: port, now: () => 9 });
  assert.equal(outcome.ok, true, outcome.ok ? "" : `${outcome.code}: ${outcome.error}`);
  const launch = outcome.launch;
  assert.equal(launch.entryId, "ledger-app");
  assert.equal(launch.processId, PID);
  assert.equal(launch.processStartUtcTicks, TICKS);
  assert.equal(launch.windowHandle, "123456");
  assert.equal(launch.catalogDigest, current.digest);
  assert.equal(calls.created.length, 1);
  assert.deepEqual(calls.created[0].args, ["--profile", "approved"]);
  assert.equal(calls.created[0].executable, EXE);
  assert.equal(Object.hasOwn(calls.created[0], "shell"), false);
  assert.equal(identity.released(), 1);
  assert.equal(ledger.inspect(receipt).live, false);
});

test("a digest-only fixture launches only with explicit fixture authorization", async () => {
  const current = catalog(rawCatalog({ signature: { mode: "digest-only-fixture" } }));
  const { ledger, receipt } = approval(current);
  const identity = identityGuard({ observed: { authenticode: null } });
  const { port, calls } = processPort({ inspection: { authenticode: null } });
  const refused = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity, process: port });
  assert.equal(refused.ok === false ? refused.code : "ok", "LAUNCH_FIXTURE_NOT_AUTHORIZED");
  assert.equal(calls.created.length, 0);
  const allowed = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity, process: port, allowDigestOnlyFixture: true });
  assert.equal(allowed.ok, true, allowed.ok ? "" : `${allowed.code}: ${allowed.error}`);
  assert.equal(allowed.launch.publisher, null);
});

test("substitution after consent is refused before creation and leaves the approval live", async () => {
  const current = catalog();
  const { ledger, receipt } = approval(current);
  const { port, calls } = processPort();
  const substituted = await launchApprovedCatalogEntry({
    catalog: current,
    entryId: "ledger-app",
    approvalReceipt: receipt,
    ledger,
    identity: identityGuard({ observed: { executable: "C:\\Other\\ledger.exe" } }),
    process: port,
  });
  assert.equal(substituted.ok === false ? substituted.code : "ok", "LAUNCH_TARGET_SUBSTITUTED");
  assert.equal(calls.created.length, 0);
  assert.equal(ledger.inspect(receipt).live, true);
  const elevated = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard({ observed: { elevated: true } }), process: port });
  assert.equal(elevated.ok === false ? elevated.code : "ok", "LAUNCH_ELEVATION_REFUSED");
  const noHold = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard({ hold: false }), process: port });
  assert.equal(noHold.ok === false ? noHold.code : "ok", "LAUNCH_EXCLUSION_UNPROVABLE");
  assert.equal(calls.created.length, 0);
});

test("the approval is consumed exactly once; a replay creates no second process", async () => {
  const current = catalog();
  const { ledger, receipt } = approval(current);
  const identity = identityGuard();
  const { port, calls } = processPort();
  assert.equal((await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity, process: port })).ok, true);
  const replay = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity, process: port });
  assert.equal(replay.ok === false ? replay.code : "ok", "LAUNCH_APPROVAL_CONSUMED");
  assert.equal(calls.created.length, 1);
});

test("zero, multiple, invalid and unprobed windows are reported distinctly", async () => {
  const current = catalog();
  const two = [
    { windowHandle: "1", visible: true, processId: PID, processStartUtcTicks: TICKS },
    { windowHandle: "2", visible: true, processId: PID, processStartUtcTicks: TICKS },
  ];
  const { ledger, receipt } = approval(current);
  const first = processPort({ windows: two });
  const duplicate = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard(), process: first.port });
  assert.equal(duplicate.ok === false ? duplicate.code : "ok", "LAUNCH_WINDOW_AMBIGUOUS");
  assert.equal(duplicate.ok === false ? duplicate.delivery : "", "created-and-stopped");
  assert.deepEqual(first.calls.stops, [[PID, TICKS]]);

  const second = approval(current);
  const hidden = processPort({ windows: [{ windowHandle: "1", visible: false, processId: PID, processStartUtcTicks: TICKS }] });
  const invisible = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: second.receipt, ledger: second.ledger, identity: identityGuard(), process: hidden.port });
  assert.equal(invisible.ok === false ? invisible.code : "ok", "LAUNCH_WINDOW_INVALID");
  assert.equal(invisible.ok === false ? invisible.delivery : "", "created-and-stopped");

  const third = approval(current);
  const uncertain = processPort({ windows: [], proveStopped: false });
  const unproved = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: third.receipt, ledger: third.ledger, identity: identityGuard(), process: uncertain.port });
  assert.equal(unproved.ok === false ? unproved.code : "ok", "LAUNCH_WINDOW_NOT_FOUND");
  assert.equal(unproved.ok === false ? unproved.delivery : "", "created-cleanup-uncertain");

  const fourth = approval(current);
  const probeFailed = processPort({ windowsError: "LAUNCH_WINDOW_PROBE_FAILED: TARGET_PROBE_UNAVAILABLE" });
  const unprobed = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: fourth.receipt, ledger: fourth.ledger, identity: identityGuard(), process: probeFailed.port });
  assert.equal(unprobed.ok === false ? unprobed.code : "ok", "LAUNCH_WINDOW_PROBE_FAILED");
  assert.equal(unprobed.ok === false ? unprobed.delivery : "", "created-and-stopped");
});

test("corroboration mismatch, missing inspection and a pid reused after creation are never a pass", async () => {
  const current = catalog();
  const cases = [
    { port: processPort({ inspection: { fileDigest: sha("other") } }).port, code: "LAUNCH_CORROBORATION_FAILED" },
    { port: processPort({ inspection: { processStartUtcTicks: "1" } }).port, code: "LAUNCH_CORROBORATION_FAILED" },
    { port: processPort({ inspection: { contained: false } }).port, code: "LAUNCH_CORROBORATION_FAILED" },
    { port: processPort({ inspection: { sessionId: "other-session" } }).port, code: "LAUNCH_CORROBORATION_FAILED" },
    { port: processPort({ inspectionMissing: true }).port, code: "LAUNCH_CORROBORATION_FAILED" },
  ] as const;
  for (const { port, code } of cases) {
    const { ledger, receipt } = approval(current);
    const outcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard(), process: port });
    assert.equal(outcome.ok === false ? outcome.code : "ok", code);
  }
});

test("stopOwnedLaunch refuses a reused pid and needs independent stop proof", async () => {
  const reused = processPort({ inspection: { processStartUtcTicks: "2" } });
  const refused = await stopOwnedLaunch({ process: reused.port, processId: PID, processStartUtcTicks: TICKS });
  assert.equal(refused.ok === false ? refused.code : "ok", "LAUNCH_STOP_IDENTITY_MISMATCH");
  assert.deepEqual(reused.calls.stops, []);
  const missingIdentity = await stopOwnedLaunch({ process: reused.port, processId: PID, processStartUtcTicks: "not-ticks" });
  assert.equal(missingIdentity.ok === false ? missingIdentity.code : "ok", "LAUNCH_STOP_IDENTITY_MISMATCH");
  const proved = processPort();
  assert.deepEqual(await stopOwnedLaunch({ process: proved.port, processId: PID, processStartUtcTicks: TICKS }), { ok: true, value: { stopped: true, proved: true } });
  const unproved = processPort({ proveStopped: false });
  const uncertain = await stopOwnedLaunch({ process: unproved.port, processId: PID, processStartUtcTicks: TICKS });
  assert.equal(uncertain.ok === false ? uncertain.code : "ok", "LAUNCH_CLEANUP_UNCERTAIN");
});

test("the interlock refuses a prior-generation approval or a non-pinned entry", async () => {
  const current = catalog();
  const stale = approval(current, 3);
  const pin: LaunchRevisionPin = {
    version: 1,
    deploymentId: "deploy-row11",
    generation: 4,
    root: "C:\\protected-row11\\profile",
    entry: "C:\\protected-row11\\profile\\hosted-payload.cjs",
    entryId: "ledger-app",
    catalogRevision: current.revision,
    catalogDigest: current.digest,
    pinnedAt: 1,
  };
  const interlock = {
    requirePinnedEntry: (entryId: string) => entryId === "ledger-app"
      ? { ok: true as const, value: pin }
      : { ok: false as const, code: "LAUNCH_REVISION_ENTRY_MISMATCH" as const, error: "not pinned" },
    pin: () => pin,
  };
  const { port, calls } = processPort();
  const mismatch = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: stale.receipt, ledger: stale.ledger, identity: identityGuard(), process: port, interlock });
  assert.equal(mismatch.ok === false ? mismatch.code : "ok", "LAUNCH_APPROVAL_STALE_GENERATION");
  assert.equal(calls.created.length, 0);
  const fresh = approval(current, 4);
  const unknown = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: fresh.receipt, ledger: fresh.ledger, identity: identityGuard(), process: port, interlock: { ...interlock, requirePinnedEntry: () => ({ ok: false, code: "LAUNCH_REVISION_ENTRY_MISMATCH", error: "not pinned" }) } });
  assert.equal(unknown.ok === false ? unknown.code : "ok", "LAUNCH_REVISION_ENTRY_MISMATCH");
});

test("the unavailable production ports and an uncertain create never claim a launch", async () => {
  const current = catalog();
  const { ledger, receipt } = approval(current);
  const unavailable = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: UNAVAILABLE_LAUNCH_IDENTITY_GUARD, process: UNAVAILABLE_LAUNCH_PROCESS_PORT });
  assert.equal(unavailable.ok === false ? unavailable.code : "ok", "LAUNCH_BACKEND_UNAVAILABLE");
  assert.equal(unavailable.ok === false ? unavailable.delivery : "", "not-created");
  const throwing = processPort({ createThrows: true });
  const uncertain = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard(), process: throwing.port });
  assert.equal(uncertain.ok === false ? uncertain.code : "ok", "LAUNCH_CREATE_UNCERTAIN");
  assert.equal(uncertain.ok === false ? uncertain.delivery : "", "created-cleanup-uncertain");
});

test("binding preflight matches the catalog entry used by the flow", () => {
  const current = catalog();
  assert.equal(verifyLaunchCatalogBinding(entry(current), observed()).ok, true);
});

test("a classic launch that hands off to the packaged app is stopped and reported for attach", async () => {
  const family = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
  const aumid = `${family}!App`;
  const packagedRaw = { id: "ledger-app-store", revision: 1, identityKind: "packaged", descriptor: { appId: "ledger-app", kind: "registered-app", packageFamily: family, applicationUserModelId: aumid, publisher: PUBLISHER, args: [] }, packageIdentityDigest: "b".repeat(64), signature: { mode: "authenticode", publisher: PUBLISHER, signer: SIGNER } };
  const current = catalog({ version: 2, revision: 1, entries: [rawCatalog().entries[0], packagedRaw] });
  const { ledger, receipt } = approval(current);
  let runningCalls = 0;
  const packaged: PackagedLaunchPort = {
    async running() { runningCalls += 1; return runningCalls === 1 ? undefined : { processId: 777, processStartUtcTicks: TICKS }; },
    async activate() { throw new Error("unused"); },
    async inspect() { return undefined; },
    async windows() { return []; },
    async stop() {},
    async proveStopped() { return true; },
  };
  const { port, calls } = processPort({ windows: [], createdExited: true });
  const outcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard(), process: port, packaged });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.code, "LAUNCH_HANDOFF_REQUIRES_ATTACH");
    assert.equal(outcome.delivery, "created-and-stopped");
    assert.match(outcome.error, /apps repair ledger-app/u);
  }
  assert.deepEqual(calls.stops, [[PID, TICKS]]);
});

test("a pre-existing packaged instance is attached instead of relaunching the classic entry", async () => {
  const family = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
  const aumid = `${family}!App`;
  const packagedRaw = { id: "ledger-app-store", revision: 1, identityKind: "packaged", descriptor: { appId: "ledger-app", kind: "registered-app", packageFamily: family, applicationUserModelId: aumid, publisher: PUBLISHER, args: [] }, packageIdentityDigest: "b".repeat(64), signature: { mode: "authenticode", publisher: PUBLISHER, signer: SIGNER } };
  const current = catalog({ version: 2, revision: 1, entries: [rawCatalog().entries[0], packagedRaw] });
  const { ledger, receipt } = approval(current);
  const packaged: PackagedLaunchPort = {
    async running() { return { processId: 777, processStartUtcTicks: TICKS }; },
    async activate() { throw new Error("unused"); },
    async inspect() { return undefined; },
    async windows() { return []; },
    async stop() {},
    async proveStopped() { return true; },
  };
  const { port, calls } = processPort();
  const outcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard(), process: port, packaged });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) assert.equal(outcome.code, "LAUNCH_HANDOFF_REQUIRES_ATTACH");
  assert.equal(calls.created.length, 0);
});

test("an unproved classic handoff stop is reported as cleanup-uncertain", async () => {
  const family = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
  const aumid = `${family}!App`;
  const packagedRaw = { id: "ledger-app-store", revision: 1, identityKind: "packaged", descriptor: { appId: "ledger-app", kind: "registered-app", packageFamily: family, applicationUserModelId: aumid, publisher: PUBLISHER, args: [] }, packageIdentityDigest: "b".repeat(64), signature: { mode: "authenticode", publisher: PUBLISHER, signer: SIGNER } };
  const current = catalog({ version: 2, revision: 1, entries: [rawCatalog().entries[0], packagedRaw] });
  const { ledger, receipt } = approval(current);
  let runningCalls = 0;
  const packaged: PackagedLaunchPort = {
    async running() { runningCalls += 1; return runningCalls === 1 ? undefined : { processId: 777, processStartUtcTicks: TICKS }; },
    async activate() { throw new Error("unused"); },
    async inspect() { return undefined; },
    async windows() { return []; },
    async stop() {},
    async proveStopped() { return true; },
  };
  const { port } = processPort({ windows: [], createdExited: true, proveStopped: false });
  const outcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard(), process: port, packaged });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.code, "LAUNCH_CLEANUP_UNCERTAIN");
    assert.equal(outcome.delivery, "created-cleanup-uncertain");
  }
});

test("packaged activation uses the fixed package identity, never stops an existing instance, and cleans only the created process", async () => {
  const family = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
  const aumid = `${family}!App`;
  const packagedEntry = {
    id: "notepad",
    revision: 1,
    identityKind: "packaged",
    descriptor: { appId: "notepad", kind: "registered-app", packageFamily: family, applicationUserModelId: aumid, publisher: PUBLISHER, args: [] },
    packageIdentityDigest: sha("package-bytes"),
    signature: { mode: "authenticode", publisher: PUBLISHER, signer: SIGNER },
  };
  const current = catalog({ version: 2, revision: 1, entries: [packagedEntry] });
  const window: LaunchWindowRecord = { windowHandle: "123456", visible: true, processId: PID, processStartUtcTicks: TICKS };
  const baseInspection: PackagedLaunchInspection = {
    processId: PID,
    processStartUtcTicks: TICKS,
    packageFullName: "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe",
    packageFamily: family,
    packagePublisher: PUBLISHER,
    authenticode: { valid: true, publisher: PUBLISHER, signer: SIGNER },
    sessionId: "session-1",
    contained: true,
    elevated: false,
  };
  function packagedPort(options: { running?: Readonly<{ processId: number; processStartUtcTicks: string }>; windows?: readonly LaunchWindowRecord[]; inspection?: Partial<PackagedLaunchInspection>; proveStopped?: boolean } = {}) {
    let activations = 0;
    const stops: (readonly [number, string])[] = [];
    const port: PackagedLaunchPort = {
      async running() { return options.running; },
      async activate() { activations += 1; return { processId: PID, processStartUtcTicks: TICKS }; },
      async inspect() { return { ...baseInspection, ...options.inspection }; },
      async windows() { return options.windows ?? [window]; },
      async stop(processId, ticks) { stops.push([processId, ticks] as const); },
      async proveStopped() { return options.proveStopped ?? true; },
    };
    return { port, stops, activations: () => activations };
  }
  async function run(options: Parameters<typeof packagedPort>[0] = {}) {
    const p = packagedPort(options);
    const found = resolveLaunchCatalogEntry(current, "notepad");
    if (!found.ok) throw new Error(found.error);
    const ledger = new LaunchApprovalLedger();
    const receipt = ledger.issue({ generation: 3, binding: launchApprovalBinding(found.value, current) }).receipt;
    const outcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "notepad", approvalReceipt: receipt, ledger, identity: UNAVAILABLE_LAUNCH_IDENTITY_GUARD, process: UNAVAILABLE_LAUNCH_PROCESS_PORT, packaged: p.port, now: () => 9 });
    return { outcome, p };
  }

  const success = await run();
  assert.equal(success.outcome.ok, true, success.outcome.ok ? "" : success.outcome.code);
  if (success.outcome.ok) {
    assert.equal(success.outcome.launch.identityKind, "packaged");
    assert.equal(success.outcome.launch.packageFamily, family);
    assert.equal(success.outcome.launch.applicationUserModelId, aumid);
    assert.equal(success.outcome.launch.fileDigest, undefined);
  }
  assert.equal(success.p.activations(), 1);

  const existing = await run({ running: { processId: 777, processStartUtcTicks: TICKS } });
  assert.equal(existing.outcome.ok === false ? existing.outcome.code : "ok", "LAUNCH_HANDOFF_REQUIRES_ATTACH");
  assert.equal(existing.p.activations(), 0);
  assert.equal(existing.p.stops.length, 0);

  const zero = await run({ windows: [] });
  assert.equal(zero.outcome.ok === false ? zero.outcome.code : "ok", "LAUNCH_WINDOW_NOT_FOUND");
  assert.equal(zero.outcome.ok === false ? zero.outcome.delivery : "", "created-and-stopped");
  assert.deepEqual(zero.p.stops, [[PID, TICKS]]);

  const ambiguous = await run({ windows: [window, { ...window, windowHandle: "654321" }] });
  assert.equal(ambiguous.outcome.ok === false ? ambiguous.outcome.code : "ok", "LAUNCH_WINDOW_AMBIGUOUS");

  const mismatch = await run({ inspection: { packageFamily: "Microsoft.Paint_8wekyb3d8bbwe" } });
  assert.equal(mismatch.outcome.ok === false ? mismatch.outcome.code : "ok", "LAUNCH_PACKAGED_IDENTITY");
  assert.deepEqual(mismatch.p.stops, [[PID, TICKS]]);

  const alias = await run({ inspection: { aliasForwarder: true } });
  assert.equal(alias.outcome.ok === false ? alias.outcome.code : "ok", "LAUNCH_ALIAS_FORWARDER");

  const elevated = await run({ inspection: { elevated: true } });
  assert.equal(elevated.outcome.ok === false ? elevated.outcome.code : "ok", "LAUNCH_PACKAGED_IDENTITY");

  const unproved = await run({ windows: [], proveStopped: false });
  assert.equal(unproved.outcome.ok === false ? unproved.outcome.delivery : "", "created-cleanup-uncertain");
});

test("a window-probe throw after a handoff is reported for attach, not cleaned up as a failure", async () => {
  const current = catalog();
  const { ledger, receipt } = approval(current);
  const { port } = processPort({
    windowsError: "LAUNCH_WINDOW_PROBE_FAILED: TARGET_PROBE_INVALID",
    createdExited: true,
    runningSequence: [undefined, { processId: 999, processStartUtcTicks: TICKS, windowCount: 1 }],
  });
  const outcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard(), process: port });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) { assert.equal(outcome.code, "LAUNCH_HANDOFF_REQUIRES_ATTACH"); assert.equal(outcome.delivery, "created-and-stopped"); }
});

test("a packaged handoff is reported for attach and activation uncertainty is never a proved no-create", async () => {
  const family = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
  const aumid = `${family}!App`;
  const packagedEntry = {
    id: "notepad", revision: 1, identityKind: "packaged",
    descriptor: { appId: "notepad", kind: "registered-app", packageFamily: family, applicationUserModelId: aumid, publisher: PUBLISHER, args: [] },
    packageIdentityDigest: sha("package-bytes"),
    signature: { mode: "authenticode", publisher: PUBLISHER, signer: SIGNER },
  };
  const current = catalog({ version: 2, revision: 1, entries: [packagedEntry] });
  const window: LaunchWindowRecord = { windowHandle: "123456", visible: true, processId: PID, processStartUtcTicks: TICKS };
  const inspection: PackagedLaunchInspection = {
    processId: PID, processStartUtcTicks: TICKS,
    packageFullName: "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe", packageFamily: family, packagePublisher: PUBLISHER,
    authenticode: { valid: true, publisher: PUBLISHER, signer: SIGNER }, sessionId: "session-1", contained: true, elevated: false,
  };
  async function run(options: { running?: Readonly<{ processId: number; processStartUtcTicks: string }>; inspectionMissing?: boolean; activateError?: string }) {
    let runningCalls = 0;
    const port: PackagedLaunchPort = {
      async running() { runningCalls += 1; return runningCalls === 1 ? undefined : options.running; },
      async activate() { if (options.activateError) throw new Error(options.activateError); return { processId: PID, processStartUtcTicks: TICKS }; },
      async inspect() { return options.inspectionMissing ? undefined : inspection; },
      async windows() { return [window]; },
      async stop() {},
      async proveStopped() { return true; },
    };
    const found = resolveLaunchCatalogEntry(current, "notepad");
    if (!found.ok) throw new Error(found.error);
    const ledger = new LaunchApprovalLedger();
    const receipt = ledger.issue({ generation: 3, binding: launchApprovalBinding(found.value, current) }).receipt;
    return launchApprovedCatalogEntry({ catalog: current, entryId: "notepad", approvalReceipt: receipt, ledger, identity: UNAVAILABLE_LAUNCH_IDENTITY_GUARD, process: UNAVAILABLE_LAUNCH_PROCESS_PORT, packaged: port, now: () => 9 });
  }
  const handoff = await run({ inspectionMissing: true, running: { processId: 777, processStartUtcTicks: TICKS } });
  assert.equal(handoff.ok ? "ok" : handoff.code, "LAUNCH_HANDOFF_REQUIRES_ATTACH");
  assert.equal(handoff.ok ? "" : handoff.delivery, "created-and-stopped");
  const reused = await run({ activateError: "LAUNCH_HANDOFF_REQUIRES_ATTACH" });
  assert.equal(reused.ok ? "ok" : reused.code, "LAUNCH_HANDOFF_REQUIRES_ATTACH");
  assert.equal(reused.ok ? "" : reused.delivery, "not-created");
  const uncertain = await run({ activateError: "LAUNCH_CREATE_UNCERTAIN" });
  assert.equal(uncertain.ok ? "ok" : uncertain.code, "LAUNCH_CREATE_UNCERTAIN");
  assert.equal(uncertain.ok ? "" : uncertain.delivery, "created-cleanup-uncertain");
});

test("a classic create that exits before start ticks reports a handoff when the app is running", async () => {
  const current = catalog();
  const { ledger, receipt } = approval(current);
  const { port } = processPort({
    createError: new LaunchCreateUncertain("created-and-stopped"),
    runningSequence: [undefined, { processId: 999, processStartUtcTicks: TICKS, windowCount: 1 }],
  });
  const outcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard(), process: port });
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.code, "LAUNCH_HANDOFF_REQUIRES_ATTACH");
    assert.equal(outcome.delivery, "created-and-stopped");
  }
});

test("launch window selection uses the exact identity predicate and a deterministic tie-break", () => {
  const current = catalog();
  const approved = entry(current);
  const created = { processId: PID, processStartUtcTicks: TICKS };
  const base: LaunchWindowRecord = { windowHandle: "123456", visible: true, processId: PID, processStartUtcTicks: TICKS };
  assert.equal(chooseLaunchWindow(approved, created, [{ ...base, executable: "C:\\Other\\other.exe" }]).ok, false, "a different image never proves the approved entry");
  assert.equal(chooseLaunchWindow(approved, created, [{ ...base, executable: EXE }]).ok, true);
  const ambiguous = chooseLaunchWindow(approved, created, [
    { ...base, windowHandle: "1", processId: 111, executable: EXE },
    { ...base, windowHandle: "2", processId: 222, executable: EXE },
  ]);
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) assert.equal(ambiguous.code, "LAUNCH_WINDOW_AMBIGUOUS");
  const createdOwned = chooseLaunchWindow(approved, created, [
    { ...base, windowHandle: "1", processId: 111, executable: EXE },
    { ...base, windowHandle: "2", executable: EXE },
  ]);
  assert.equal(createdOwned.ok, true);
  if (createdOwned.ok) assert.equal(createdOwned.value.windowHandle, "2", "the created lifetime wins the tie-break");
});
