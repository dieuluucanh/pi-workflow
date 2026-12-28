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
  LAUNCH_NEXT_ACTIONS,
  LaunchCreateUncertain,
  UNAVAILABLE_LAUNCH_IDENTITY_GUARD,
  UNAVAILABLE_LAUNCH_PROCESS_PORT,
  chooseLaunchWindow,
  launchApprovedCatalogEntry,
  launchRefusalFacts,
  requestLaunchApproval,
  selectAttachedTarget,
  stopOwnedLaunch,
  verifyAttachedTarget,
  type AttachSelection,
  type LaunchIdentityGuard,
  type LaunchProcessInspection,
  type LaunchRefusalDelivery,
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

/** The closed LifecycleStage vocabulary; a refusal stage must be one of these. */
const LIFECYCLE_STAGES: readonly string[] = ["preflight", "journal-admission", "worker-spawn", "handshake", "guardian", "grant-init", "operation", "drain"];
const CLOSED_NEXT_ACTIONS: ReadonlySet<string> = new Set(Object.values(LAUNCH_NEXT_ACTIONS));

/**
 * Every audited refusal path: closed stage/next-action facts plus no raw identity.
 * The app id and bounded codes are allowed model output; a pid, window handle,
 * start ticks or filesystem path is not.
 */
function assertBoundedRefusal(outcome: Readonly<{ ok: boolean; code?: string; error?: string; delivery?: LaunchRefusalDelivery }>, expected: Readonly<{ code?: string; delivery?: LaunchRefusalDelivery }> = {}): void {
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  const code = outcome.code!;
  if (expected.code) assert.equal(code, expected.code);
  if (expected.delivery) assert.equal(outcome.delivery, expected.delivery);
  const facts = launchRefusalFacts(code, outcome.delivery);
  assert.ok(facts, `${code} has closed refusal facts`);
  assert.ok(LIFECYCLE_STAGES.includes(facts.stage), `${code} stage ${facts.stage} is a LifecycleStage`);
  assert.ok(CLOSED_NEXT_ACTIONS.has(facts.nextAction), `${code} next action is a value of LAUNCH_NEXT_ACTIONS`);
  const error = outcome.error!;
  assert.doesNotMatch(error, /\bpid\s*[:=#]?\s*\d+/iu, "refusal text names no process id");
  assert.doesNotMatch(error, /\bhwnd\s*[:=#]?\s*\d+|window handle\s*\d/iu, "refusal text names no window handle");
  assert.doesNotMatch(error, /\b\d{3,}\b/u, "refusal text carries no raw process id, handle or lifetime number");
  assert.doesNotMatch(error, /\b\d{17,20}\b/u, "refusal text carries no start ticks");
  assert.doesNotMatch(error, /[A-Za-z]:\\/u, "refusal text carries no filesystem path");
  assert.equal(error.includes(String(PID)), false, "the created pid is not echoed");
  assert.equal(error.includes(TICKS), false, "the created start ticks are not echoed");
  assert.equal(error.includes(EXE), false, "the executable path is not echoed");
}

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
    assertBoundedRefusal(outcome, { code: "LAUNCH_CREATE_UNCERTAIN", delivery });
  }
});

test("create-uncertain and window-not-found guidance follows the delivery split", () => {
  const stopped = launchRefusalFacts("LAUNCH_CREATE_UNCERTAIN", "created-and-stopped");
  assert.ok(stopped);
  assert.match(stopped.nextAction, /app_pilot_select_target/u);
  assert.match(stopped.nextAction, /do not relaunch/iu);
  assert.doesNotMatch(stopped.nextAction, /(?:try|call|run).{0,24}launch.{0,24}again/iu, "a proved stop never asks for a relaunch");
  const uncertain = launchRefusalFacts("LAUNCH_CREATE_UNCERTAIN", "created-cleanup-uncertain");
  assert.ok(uncertain);
  assert.match(uncertain.nextAction, /do not retry/iu);
  assert.match(uncertain.nextAction, /inspect/iu);
  assert.match(uncertain.nextAction, /app_pilot_report/u);

  // The same delivery fallback applies to a second code with no code-specific row.
  const windowStopped = launchRefusalFacts("LAUNCH_WINDOW_NOT_FOUND", "created-and-stopped");
  assert.ok(windowStopped);
  assert.match(windowStopped.nextAction, /app_pilot_select_target/u);
  assert.match(windowStopped.nextAction, /do not relaunch/iu);
  const windowUncertain = launchRefusalFacts("LAUNCH_WINDOW_NOT_FOUND", "created-cleanup-uncertain");
  assert.ok(windowUncertain);
  assert.match(windowUncertain.nextAction, /do not retry/iu);
  assert.match(windowUncertain.nextAction, /inspect/iu);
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
  assertBoundedRefusal(handoff, { code: "LAUNCH_HANDOFF_REQUIRES_ATTACH" });
  assert.equal(withWindow.calls.created.length, 0, "no second instance is created");
  assert.equal(withWindow.calls.stops.length, 0, "the existing instance is never stopped");

  const second = approval(current);
  const noWindow = processPort({ running: { processId: 999, processStartUtcTicks: TICKS, windowCount: 0 } });
  const refused = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: second.receipt, ledger: second.ledger, identity: identityGuard(), process: noWindow.port });
  assert.equal(refused.ok, false);
  assertBoundedRefusal(refused, { code: "LAUNCH_APP_RUNNING_NO_WINDOW" });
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
  assertBoundedRefusal(duplicate, { code: "LAUNCH_WINDOW_AMBIGUOUS", delivery: "created-and-stopped" });
  assert.deepEqual(first.calls.stops, [[PID, TICKS]]);

  const second = approval(current);
  const hidden = processPort({ windows: [{ windowHandle: "1", visible: false, processId: PID, processStartUtcTicks: TICKS }] });
  const invisible = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: second.receipt, ledger: second.ledger, identity: identityGuard(), process: hidden.port });
  assertBoundedRefusal(invisible, { code: "LAUNCH_WINDOW_INVALID", delivery: "created-and-stopped" });

  const third = approval(current);
  const uncertain = processPort({ windows: [], proveStopped: false });
  const unproved = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: third.receipt, ledger: third.ledger, identity: identityGuard(), process: uncertain.port });
  assertBoundedRefusal(unproved, { code: "LAUNCH_WINDOW_NOT_FOUND", delivery: "created-cleanup-uncertain" });

  const fourth = approval(current);
  const probeFailed = processPort({ windowsError: "LAUNCH_WINDOW_PROBE_FAILED: TARGET_PROBE_UNAVAILABLE" });
  const unprobed = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: fourth.receipt, ledger: fourth.ledger, identity: identityGuard(), process: probeFailed.port });
  assertBoundedRefusal(unprobed, { code: "LAUNCH_WINDOW_PROBE_FAILED", delivery: "created-and-stopped" });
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
    assertBoundedRefusal(outcome, { code });
  }
});

test("stopOwnedLaunch refuses a reused pid and needs independent stop proof", async () => {
  const reused = processPort({ inspection: { processStartUtcTicks: "2" } });
  const refused = await stopOwnedLaunch({ process: reused.port, processId: PID, processStartUtcTicks: TICKS });
  assertBoundedRefusal(refused, { code: "LAUNCH_STOP_IDENTITY_MISMATCH" });
  assert.deepEqual(reused.calls.stops, []);
  const missingIdentity = await stopOwnedLaunch({ process: reused.port, processId: PID, processStartUtcTicks: "not-ticks" });
  assertBoundedRefusal(missingIdentity, { code: "LAUNCH_STOP_IDENTITY_MISMATCH" });
  const proved = processPort();
  assert.deepEqual(await stopOwnedLaunch({ process: proved.port, processId: PID, processStartUtcTicks: TICKS }), { ok: true, value: { stopped: true, proved: true } });
  const unproved = processPort({ proveStopped: false });
  const uncertain = await stopOwnedLaunch({ process: unproved.port, processId: PID, processStartUtcTicks: TICKS });
  assertBoundedRefusal(uncertain, { code: "LAUNCH_CLEANUP_UNCERTAIN" });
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
  assertBoundedRefusal(unavailable, { code: "LAUNCH_BACKEND_UNAVAILABLE", delivery: "not-created" });
  const throwing = processPort({ createThrows: true });
  const uncertain = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard(), process: throwing.port });
  assertBoundedRefusal(uncertain, { code: "LAUNCH_CREATE_UNCERTAIN", delivery: "created-cleanup-uncertain" });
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
  assertBoundedRefusal(outcome, { code: "LAUNCH_HANDOFF_REQUIRES_ATTACH", delivery: "created-and-stopped" });
  if (!outcome.ok) assert.match(outcome.error, /apps repair ledger-app/u);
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
  assertBoundedRefusal(outcome, { code: "LAUNCH_HANDOFF_REQUIRES_ATTACH" });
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
  assertBoundedRefusal(outcome, { code: "LAUNCH_CLEANUP_UNCERTAIN", delivery: "created-cleanup-uncertain" });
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
  assertBoundedRefusal(existing.outcome, { code: "LAUNCH_HANDOFF_REQUIRES_ATTACH" });
  assert.equal(existing.p.activations(), 0);
  assert.equal(existing.p.stops.length, 0);

  const zero = await run({ windows: [] });
  assertBoundedRefusal(zero.outcome, { code: "LAUNCH_WINDOW_NOT_FOUND", delivery: "created-and-stopped" });
  assert.deepEqual(zero.p.stops, [[PID, TICKS]]);

  const ambiguous = await run({ windows: [window, { ...window, windowHandle: "654321" }] });
  assertBoundedRefusal(ambiguous.outcome, { code: "LAUNCH_WINDOW_AMBIGUOUS" });

  const mismatch = await run({ inspection: { packageFamily: "Microsoft.Paint_8wekyb3d8bbwe" } });
  assertBoundedRefusal(mismatch.outcome, { code: "LAUNCH_PACKAGED_IDENTITY" });
  assert.deepEqual(mismatch.p.stops, [[PID, TICKS]]);

  const alias = await run({ inspection: { aliasForwarder: true } });
  assertBoundedRefusal(alias.outcome, { code: "LAUNCH_ALIAS_FORWARDER" });

  const elevated = await run({ inspection: { elevated: true } });
  assertBoundedRefusal(elevated.outcome, { code: "LAUNCH_PACKAGED_IDENTITY" });

  const unproved = await run({ windows: [], proveStopped: false });
  assertBoundedRefusal(unproved.outcome, { code: "LAUNCH_WINDOW_NOT_FOUND", delivery: "created-cleanup-uncertain" });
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
  assertBoundedRefusal(outcome, { code: "LAUNCH_HANDOFF_REQUIRES_ATTACH", delivery: "created-and-stopped" });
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
  assertBoundedRefusal(handoff, { code: "LAUNCH_HANDOFF_REQUIRES_ATTACH", delivery: "created-and-stopped" });
  const reused = await run({ activateError: "LAUNCH_HANDOFF_REQUIRES_ATTACH" });
  assertBoundedRefusal(reused, { code: "LAUNCH_HANDOFF_REQUIRES_ATTACH", delivery: "not-created" });
  const uncertain = await run({ activateError: "LAUNCH_CREATE_UNCERTAIN" });
  assertBoundedRefusal(uncertain, { code: "LAUNCH_CREATE_UNCERTAIN", delivery: "created-cleanup-uncertain" });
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
  assertBoundedRefusal(outcome, { code: "LAUNCH_HANDOFF_REQUIRES_ATTACH", delivery: "created-and-stopped" });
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
  assertBoundedRefusal(ambiguous, { code: "LAUNCH_WINDOW_AMBIGUOUS" });
  const createdOwned = chooseLaunchWindow(approved, created, [
    { ...base, windowHandle: "1", processId: 111, executable: EXE },
    { ...base, windowHandle: "2", executable: EXE },
  ]);
  assert.equal(createdOwned.ok, true);
  if (createdOwned.ok) assert.equal(createdOwned.value.windowHandle, "2", "the created lifetime wins the tie-break");
});

// Invariant: a window record proves an entry only by identity fields of the entry's own kind
// (packaged -> exact packageFamily + applicationUserModelId; classic -> normalized canonical
// executable). A record carrying only the other kind's identity has no identity for this entry:
// it may prove itself only as the exact created lifetime (same processId AND processStartUtcTicks)
// and is never eligible outside it. Both production callers pass the created process's own window
// inventory, so refusing the exact created lifetime would be a false negative, while a cross-kind
// record outside that lifetime proves nothing.
test("cross-kind window records prove only the exact created lifetime for packaged and classic entries (pre-change: guard only)", () => {
  const created = { processId: PID, processStartUtcTicks: TICKS };
  const window = (overrides: Partial<LaunchWindowRecord> = {}): LaunchWindowRecord => ({ windowHandle: "123456", visible: true, processId: PID, processStartUtcTicks: TICKS, ...overrides });

  const packaged = resolveLaunchCatalogEntry(packagedOnlyCatalog(), "notepad");
  if (!packaged.ok) throw new Error(packaged.error);
  assert.equal(packaged.ok, true);

  // An executable-only record carries no packaged identity, so it proves the packaged entry
  // only as the exact created lifetime.
  const executableOnly = window({ executable: EXE });
  assert.equal(chooseLaunchWindow(packaged.value, created, [executableOnly]).ok, true, "the exact created lifetime proves the packaged entry");
  const packagedOtherPidSameTicks = chooseLaunchWindow(packaged.value, created, [window({ executable: EXE, processId: PID + 1 })]);
  assert.equal(packagedOtherPidSameTicks.ok, false);
  if (!packagedOtherPidSameTicks.ok) assert.equal(packagedOtherPidSameTicks.code, "LAUNCH_WINDOW_NOT_FOUND", "a different processId is never the created lifetime");
  const packagedOtherPidOtherTicks = chooseLaunchWindow(packaged.value, created, [window({ executable: EXE, processId: PID + 1, processStartUtcTicks: "1" })]);
  assert.equal(packagedOtherPidOtherTicks.ok, false);
  if (!packagedOtherPidOtherTicks.ok) assert.equal(packagedOtherPidOtherTicks.code, "LAUNCH_WINDOW_NOT_FOUND", "a different processId and start ticks prove nothing");
  const packagedSamePidOtherTicks = chooseLaunchWindow(packaged.value, created, [window({ executable: EXE, processStartUtcTicks: "1" })]);
  assert.equal(packagedSamePidOtherTicks.ok, false);
  if (!packagedSamePidOtherTicks.ok) assert.equal(packagedSamePidOtherTicks.code, "LAUNCH_WINDOW_NOT_FOUND", "the same processId with different start ticks is not the created lifetime");

  // A packaged-only record carries no classic identity, so it proves the classic entry only as
  // the exact created lifetime.
  const classic = entry(catalog());
  const packagedOnly = window({ packageFamily: PACKAGED_FAMILY, applicationUserModelId: PACKAGED_AUMID });
  assert.equal(chooseLaunchWindow(classic, created, [packagedOnly]).ok, true, "the exact created lifetime proves the classic entry");
  const classicOtherPidSameTicks = chooseLaunchWindow(classic, created, [window({ packageFamily: PACKAGED_FAMILY, applicationUserModelId: PACKAGED_AUMID, processId: PID + 1 })]);
  assert.equal(classicOtherPidSameTicks.ok, false);
  if (!classicOtherPidSameTicks.ok) assert.equal(classicOtherPidSameTicks.code, "LAUNCH_WINDOW_NOT_FOUND", "a different processId is never the created lifetime");
  const classicSamePidOtherTicks = chooseLaunchWindow(classic, created, [window({ packageFamily: PACKAGED_FAMILY, applicationUserModelId: PACKAGED_AUMID, processStartUtcTicks: "1" })]);
  assert.equal(classicSamePidOtherTicks.ok, false);
  if (!classicSamePidOtherTicks.ok) assert.equal(classicSamePidOtherTicks.code, "LAUNCH_WINDOW_NOT_FOUND", "the same processId with different start ticks is not the created lifetime");
});

/* ------------------------------------------------------------------ P3 packaged no-window */

const PACKAGED_FAMILY = "Microsoft.WindowsNotepad_8wekyb3d8bbwe";
const PACKAGED_AUMID = `${PACKAGED_FAMILY}!App`;

function packagedOnlyCatalog(): AppPilotLaunchCatalog {
  return catalog({
    version: 2,
    revision: 1,
    entries: [{
      id: "notepad",
      revision: 1,
      identityKind: "packaged",
      descriptor: { appId: "notepad", kind: "registered-app", packageFamily: PACKAGED_FAMILY, applicationUserModelId: PACKAGED_AUMID, publisher: PUBLISHER, args: [] },
      packageIdentityDigest: sha("package-bytes"),
      signature: { mode: "authenticode", publisher: PUBLISHER, signer: SIGNER },
    }],
  });
}

function classicWithPackagedVariantCatalog(): AppPilotLaunchCatalog {
  const packagedRaw = {
    id: "ledger-app-store",
    revision: 1,
    identityKind: "packaged",
    descriptor: { appId: "ledger-app", kind: "registered-app", packageFamily: PACKAGED_FAMILY, applicationUserModelId: PACKAGED_AUMID, publisher: PUBLISHER, args: [] },
    packageIdentityDigest: "b".repeat(64),
    signature: { mode: "authenticode", publisher: PUBLISHER, signer: SIGNER },
  };
  return catalog({ version: 2, revision: 1, entries: [rawCatalog().entries[0], packagedRaw] });
}

function recordingPackagedPort(options: {
  runningSequence?: readonly (Readonly<{ processId: number; processStartUtcTicks: string }> | undefined)[];
  windowCount?: number | undefined;
  omitWindowCount?: boolean;
  inspection?: Partial<PackagedLaunchInspection>;
  proveStopped?: boolean;
} = {}) {
  const stops: (readonly [number, string])[] = [];
  let activations = 0;
  let runningCalls = 0;
  const inspection: PackagedLaunchInspection = {
    processId: PID,
    processStartUtcTicks: TICKS,
    packageFullName: "Microsoft.WindowsNotepad_11.0.0.0_x64__8wekyb3d8bbwe",
    packageFamily: PACKAGED_FAMILY,
    packagePublisher: PUBLISHER,
    authenticode: { valid: true, publisher: PUBLISHER, signer: SIGNER },
    sessionId: "session-1",
    contained: true,
    elevated: false,
    ...options.inspection,
  };
  const port: PackagedLaunchPort = {
    async running() {
      const sequence = options.runningSequence;
      if (!sequence) return { processId: 777, processStartUtcTicks: TICKS };
      return sequence[Math.min(runningCalls++, sequence.length - 1)];
    },
    ...(options.omitWindowCount ? {} : { async windowCount() { return options.windowCount; } }),
    async activate() { activations += 1; return { processId: PID, processStartUtcTicks: TICKS }; },
    async inspect() { return inspection; },
    async windows() { return [{ windowHandle: "123456", visible: true, processId: PID, processStartUtcTicks: TICKS }]; },
    async stop(processId, ticks) { stops.push([processId, ticks] as const); },
    async proveStopped() { return options.proveStopped ?? true; },
  };
  return { port, stops, activations: () => activations };
}

// Pre-change expectation (a): FAILS before this row - `windowCount` was not on PackagedLaunchPort
// (typecheck error) and at runtime a running packaged instance always returned
// LAUNCH_HANDOFF_REQUIRES_ATTACH, never LAUNCH_APP_RUNNING_NO_WINDOW.
test("a packaged instance with a proved zero window count refuses without activating or stopping; one or an unavailable count still hands off (pre-change: fails)", async () => {
  const current = packagedOnlyCatalog();
  const run = async (options: Parameters<typeof recordingPackagedPort>[0]) => {
    const p = recordingPackagedPort(options);
    const outcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "notepad", identity: UNAVAILABLE_LAUNCH_IDENTITY_GUARD, process: UNAVAILABLE_LAUNCH_PROCESS_PORT, packaged: p.port });
    return { outcome, p };
  };

  const zero = await run({ windowCount: 0 });
  assertBoundedRefusal(zero.outcome, { code: "LAUNCH_APP_RUNNING_NO_WINDOW", delivery: "not-created" });
  assert.equal(zero.p.activations(), 0, "the existing instance is never activated");
  assert.deepEqual(zero.p.stops, [], "the existing instance is never stopped");

  const one = await run({ windowCount: 1 });
  assertBoundedRefusal(one.outcome, { code: "LAUNCH_HANDOFF_REQUIRES_ATTACH", delivery: "not-created" });
  assert.equal(one.p.activations(), 0);
  assert.deepEqual(one.p.stops, []);

  const undefinedCount = await run({ windowCount: undefined });
  assertBoundedRefusal(undefinedCount.outcome, { code: "LAUNCH_HANDOFF_REQUIRES_ATTACH" });
  const absentCount = await run({ omitWindowCount: true });
  assertBoundedRefusal(absentCount.outcome, { code: "LAUNCH_HANDOFF_REQUIRES_ATTACH" });
});

// Pre-change expectation (b): FAILS before this row - the handoff returned
// LAUNCH_HANDOFF_REQUIRES_ATTACH; the created child is still stopped and proved.
test("a post-create handoff to a windowless existing instance reports the no-window fact with proved cleanup (pre-change: fails)", async () => {
  const current = catalog();
  const { ledger, receipt } = approval(current);
  const { port, calls } = processPort({
    createdExited: true,
    runningSequence: [undefined, { processId: 999, processStartUtcTicks: TICKS, windowCount: 0 }],
  });
  const outcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: receipt, ledger, identity: identityGuard(), process: port });
  assertBoundedRefusal(outcome, { code: "LAUNCH_APP_RUNNING_NO_WINDOW", delivery: "created-and-stopped" });
  assert.deepEqual(calls.stops, [[PID, TICKS]], "only the created lifetime is stopped, exactly once");
});

// Pre-change expectation (c): REGRESSION GUARD ONLY - current cleanup() already refuses to stop a
// changed lifetime, so this passes before and after. It is never claimed as fails-before.
test("a packaged pid reused after activation refuses corroboration as cleanup-uncertain and never stops the different lifetime (pre-change: guard only)", async () => {
  const current = packagedOnlyCatalog();
  const reused = recordingPackagedPort({
    runningSequence: [undefined, undefined],
    inspection: { processStartUtcTicks: "2" },
  });
  const outcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "notepad", identity: UNAVAILABLE_LAUNCH_IDENTITY_GUARD, process: UNAVAILABLE_LAUNCH_PROCESS_PORT, packaged: reused.port });
  assertBoundedRefusal(outcome, { code: "LAUNCH_CORROBORATION_FAILED", delivery: "created-cleanup-uncertain" });
  assert.deepEqual(reused.stops, [], "the different lifetime that now owns the pid is never stopped");
});

// Pre-change expectation (d): the no-window assertions FAIL before this row (they returned
// LAUNCH_HANDOFF_REQUIRES_ATTACH); the handoff-shape halves remain guards for the existing
// behaviour at launch-flow.test.ts:472 and :446.
test("classic-branch helper sites report a windowless packaged variant before launch, after an uncertain create, and at handoff (pre-change: no-window halves fail)", async () => {
  const current = classicWithPackagedVariantCatalog();

  // :594 - packaged variant already running with no window, before the classic create.
  const pre = approval(current);
  const prePort = recordingPackagedPort({ windowCount: 0 });
  const preProcess = processPort();
  const preOutcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: pre.receipt, ledger: pre.ledger, identity: identityGuard(), process: preProcess.port, packaged: prePort.port });
  assertBoundedRefusal(preOutcome, { code: "LAUNCH_APP_RUNNING_NO_WINDOW", delivery: "not-created" });
  assert.equal(prePort.activations(), 0);
  assert.deepEqual(prePort.stops, []);
  assert.equal(preProcess.calls.created.length, 0);

  // :643 - an uncertain classic create, then the windowless packaged variant is running.
  const uncertain = approval(current);
  const uncertainPort = recordingPackagedPort({ runningSequence: [undefined, { processId: 777, processStartUtcTicks: TICKS }], windowCount: 0 });
  const uncertainProcess = processPort({ createError: new LaunchCreateUncertain("created-and-stopped") });
  const uncertainOutcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: uncertain.receipt, ledger: uncertain.ledger, identity: identityGuard(), process: uncertainProcess.port, packaged: uncertainPort.port });
  assertBoundedRefusal(uncertainOutcome, { code: "LAUNCH_APP_RUNNING_NO_WINDOW", delivery: "created-and-stopped" });
  assert.equal(uncertainPort.activations(), 0);

  // :662 - the created classic child exited and the windowless packaged variant is found at handoff.
  const handoff = approval(current);
  const handoffPort = recordingPackagedPort({ runningSequence: [undefined, { processId: 777, processStartUtcTicks: TICKS }], windowCount: 0 });
  const handoffProcess = processPort({ createdExited: true });
  const handoffOutcome = await launchApprovedCatalogEntry({ catalog: current, entryId: "ledger-app", approvalReceipt: handoff.receipt, ledger: handoff.ledger, identity: identityGuard(), process: handoffProcess.port, packaged: handoffPort.port });
  assertBoundedRefusal(handoffOutcome, { code: "LAUNCH_APP_RUNNING_NO_WINDOW", delivery: "created-and-stopped" });
  assert.deepEqual(handoffProcess.calls.stops, [[PID, TICKS]], "the created classic lifetime is stopped exactly");
  assert.deepEqual(handoffPort.stops, [], "the existing packaged instance is never stopped");
});
