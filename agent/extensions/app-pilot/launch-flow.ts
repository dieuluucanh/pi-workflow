/**
 * Row 11 — human-initiated attach and approved catalog launch.
 *
 * Attach: a human chooses one exact running target from bounded local metadata.
 * The inventory is never model-visible and nothing is disclosed before the
 * human decision. Launch: the model may ask only for an opaque approved-catalog
 * entry ID; the vetted fixed-argument `WindowsLaunchDescriptor` is reused.
 *
 * Every launch re-verifies the entry's canonical path, raw file digest and
 * Authenticode publisher/signer immediately before creation, holds a file
 * identity/replace-write exclusion across the creation boundary, consumes an
 * exact one-use human approval, creates the process without a shell, and then
 * independently corroborates the created image, process lifetime, session,
 * containment and a unique selected window. Failure after creation never
 * silently kills a user app: only the exact created pid/start-ticks pair is
 * stopped and must be independently proved stopped.
 */
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import {
  launchApprovalBinding,
  resolveLaunchCatalogEntry,
  verifyLaunchCatalogBinding,
  type AppPilotLaunchCatalog,
  type AppPilotLaunchCatalogEntry,
  type AppPilotLaunchCatalogRefusalCode,
  type LaunchObservedAuthenticode,
  type LaunchObservedIdentity,
} from "./launch-catalog.ts";
import { LaunchApprovalLedger, type AppPilotLaunchRevisionInterlock, type LaunchRevisionRefusalCode } from "./launch-interlock.ts";
import type { LifecycleStage } from "./task-lifecycle.ts";

export type LaunchFlowRefusalCode =
  | "ATTACH_INVENTORY_INVALID"
  | "ATTACH_INVENTORY_UNBOUNDED"
  | "ATTACH_UI_UNAVAILABLE"
  | "ATTACH_CANCELLED"
  | "ATTACH_SELECTION_INVALID"
  | "ATTACH_SUPERVISOR_TARGET"
  | "ATTACH_ELEVATION_REFUSED"
  | "ATTACH_TARGET_SUBSTITUTED"
  | "LAUNCH_BACKEND_UNAVAILABLE"
  | "LAUNCH_APPROVAL_REQUIRED"
  | "LAUNCH_APPROVAL_DENIED"
  | "LAUNCH_APPROVAL_CONSUMED"
  | "LAUNCH_APPROVAL_STALE_GENERATION"
  | "LAUNCH_APPROVAL_BINDING_CHANGED"
  | "LAUNCH_EXCLUSION_UNPROVABLE"
  | "LAUNCH_CREATE_FAILED"
  | "LAUNCH_CREATE_UNCERTAIN"
  | "LAUNCH_CORROBORATION_FAILED"
  | "LAUNCH_WINDOW_NOT_FOUND"
  | "LAUNCH_WINDOW_AMBIGUOUS"
  | "LAUNCH_WINDOW_INVALID"
  | "LAUNCH_WINDOW_PROBE_FAILED"
  | "LAUNCH_WINDOW_NOT_UNIQUE"
  | "LAUNCH_STOP_IDENTITY_MISMATCH"
  | "LAUNCH_CLEANUP_UNCERTAIN"
  | "LAUNCH_FIXTURE_NOT_AUTHORIZED"
  | "LAUNCH_FIXTURE_PUBLISHER_CLAIM"
  | "LAUNCH_ELEVATION_REFUSED"
  | "LAUNCH_TARGET_SUBSTITUTED"
  | "LAUNCH_DESCRIPTOR_MISMATCH"
  | "LAUNCH_DIGEST_MISMATCH"
  | "LAUNCH_SIGNER_MISMATCH"
  | "LAUNCH_SIGNATURE_INVALID"
  | "LAUNCH_PUBLISHER_UNVERIFIED"
  | "LAUNCH_SINGLE_INSTANCE_HANDOFF_UNPROVABLE"
  | "LAUNCH_ALIAS_FORWARDER"
  | "LAUNCH_PACKAGED_IDENTITY"
  | "LAUNCH_HANDOFF_REQUIRES_ATTACH"
  | "LAUNCH_APP_RUNNING_NO_WINDOW"
  | "LAUNCH_PACKAGE_QUERY_FAILED"
  | "APP_IDENTITY_MISMATCH"
  | "LAUNCH_FIXTURE_NOT_AUTHORIZED"
  | AppPilotLaunchCatalogRefusalCode
  | LaunchRevisionRefusalCode;

export type LaunchFlowResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: LaunchFlowRefusalCode; readonly error: string };
const fail = <T>(code: LaunchFlowRefusalCode, error: string): LaunchFlowResult<T> => Object.freeze({ ok: false as const, code, error });

/** A create that may have spawned a process; the port proves whether its lifetime is stopped. */
export class LaunchCreateUncertain extends Error {
  readonly delivery: "created-and-stopped" | "created-cleanup-uncertain";
  constructor(delivery: "created-and-stopped" | "created-cleanup-uncertain", message = "LAUNCH_CREATE_UNCERTAIN") {
    super(message);
    this.name = "LaunchCreateUncertain";
    this.delivery = delivery;
  }
}

/** Local attach inventory: bounded metadata only, never a model-facing list. */
export interface BoundedLocalTarget {
  readonly targetRef: string;
  readonly label: string;
  readonly appId: string;
  readonly kind: "win32" | "packaged";
  readonly processId: number;
  readonly processStartUtcTicks: string;
  readonly windowHandle: string;
  readonly elevated: boolean;
}

export interface LocalTargetInventoryPort {
  list(): Promise<readonly unknown[]>;
}

export interface HumanTargetSelectionUI {
  select(prompt: Readonly<{ title: string; message: string }>, options: readonly Readonly<{ id: string; label: string }>[]): Promise<string | undefined>;
}

export interface AttachSelection {
  readonly target: BoundedLocalTarget;
  readonly selectedAt: number;
}

const TEXT = /^[^\u0000-\u001f\u007f]{1,200}$/u;
const APP_ID = /^[A-Za-z0-9_.-]{1,128}$/u;
const TICKS = /^(?:0|[1-9][0-9]{0,19})$/u;
const HWND = /^(?:0|[1-9][0-9]{0,19})$/u;
const TARGET_REF = /^tg-[a-f0-9]{24}$/u;
const MAX_ATTACH_TARGETS = 64;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function targetRef(processId: number, ticks: string, hwnd: string): string {
  return `tg-${createHash("sha256").update(`${processId}|${ticks}|${hwnd}`).digest("hex").slice(0, 24)}`;
}

function supervisorTarget(appId: string, label: string): boolean {
  const id = appId.toLowerCase().replaceAll("_", "-");
  const text = label.toLowerCase();
  return id === "pi" || id.includes("pi-desktop") || id.includes("supervisor") || /(^|[^a-z])pi(-desktop)?([^a-z]|$)/u.test(text);
}

/**
 * Human-initiated local target selection. The caller obtains the inventory
 * privately, the human sees bounded labels, and only the selected bounded
 * identity is returned. No OS-wide inventory is exposed to the model.
 */
export async function selectAttachedTarget(input: {
  readonly inventory: LocalTargetInventoryPort;
  readonly ui?: HumanTargetSelectionUI;
  readonly now?: () => number;
}): Promise<LaunchFlowResult<AttachSelection>> {
  if (!input?.inventory || typeof input.inventory.list !== "function") return fail("ATTACH_INVENTORY_INVALID", "a local target inventory port is required");
  if (!input.ui || typeof input.ui.select !== "function") return fail("ATTACH_UI_UNAVAILABLE", "interactive human target selection is unavailable; nothing was scanned or disclosed");
  let raw: readonly unknown[];
  try {
    raw = await input.inventory.list();
  } catch {
    return fail("ATTACH_INVENTORY_INVALID", "the local target inventory could not be read");
  }
  if (!Array.isArray(raw) || raw.length > MAX_ATTACH_TARGETS) return fail("ATTACH_INVENTORY_UNBOUNDED", `the attach inventory must be a bounded list of at most ${MAX_ATTACH_TARGETS} targets`);
  if (raw.length === 0) return fail("ATTACH_INVENTORY_INVALID", "no attachable local target was found");
  const targets: BoundedLocalTarget[] = [];
  const seen = new Set<string>();
  for (const candidate of raw as readonly unknown[]) {
    if (!isRecord(candidate)) return fail("ATTACH_INVENTORY_INVALID", "every attach candidate must be a bounded metadata object");
    const value = candidate;
    const processId = value.processId;
    if (typeof value.label !== "string" || !TEXT.test(value.label) || typeof value.appId !== "string" || !APP_ID.test(value.appId)
      || (value.kind !== "win32" && value.kind !== "packaged")
      || !Number.isSafeInteger(processId) || (processId as number) < 1 || typeof value.processStartUtcTicks !== "string" || !TICKS.test(value.processStartUtcTicks) || value.processStartUtcTicks === "0"
      || typeof value.windowHandle !== "string" || !HWND.test(value.windowHandle) || typeof value.elevated !== "boolean") {
      return fail("ATTACH_INVENTORY_INVALID", "every attach candidate must carry bounded label/appId/kind/pid/start-ticks/hwnd/elevation metadata");
    }
    const hwnd = value.windowHandle;
    const ticks = value.processStartUtcTicks;
    const ref = targetRef(processId as number, ticks, hwnd);
    if (seen.has(ref)) return fail("ATTACH_INVENTORY_INVALID", "the attach inventory repeats one exact target identity");
    seen.add(ref);
    targets.push(Object.freeze({ targetRef: ref, label: value.label, appId: value.appId, kind: value.kind, processId: processId as number, processStartUtcTicks: ticks, windowHandle: hwnd, elevated: value.elevated }));
  }
  let selected: string | undefined;
  try {
    selected = await input.ui.select(
      { title: "AppPilot attach target", message: "Choose the exact running target. This list is local metadata; the model never receives it." },
      targets.map((target) => Object.freeze({ id: target.targetRef, label: target.label })),
    );
  } catch {
    return fail("ATTACH_UI_UNAVAILABLE", "human target selection failed or was cancelled");
  }
  if (selected === undefined || selected === null) return fail("ATTACH_CANCELLED", "the human did not select a target; nothing was attached");
  if (typeof selected !== "string" || !TARGET_REF.test(selected)) return fail("ATTACH_SELECTION_INVALID", "the selected target reference is not one bounded local identity");
  const target = targets.find((candidate) => candidate.targetRef === selected);
  if (!target) return fail("ATTACH_SELECTION_INVALID", "the selected target is not one of the bounded attach candidates");
  if (supervisorTarget(target.appId, target.label)) return fail("ATTACH_SUPERVISOR_TARGET", "Pi, Pi Desktop and supervisor surfaces can never be attached");
  if (target.elevated) return fail("ATTACH_ELEVATION_REFUSED", "an elevated target can never be attached");
  return { ok: true, value: Object.freeze({ target, selectedAt: (input.now ?? Date.now)() }) };
}

/** Re-check the exact attached identity before the first effect. */
export function verifyAttachedTarget(selection: AttachSelection, observed: Readonly<{
  readonly processId: number;
  readonly processStartUtcTicks: string;
  readonly windowHandle: string;
  readonly appId: string;
  readonly elevated: boolean;
}>): LaunchFlowResult<true> {
  const target = selection.target;
  if (observed.processId !== target.processId || observed.processStartUtcTicks !== target.processStartUtcTicks || observed.windowHandle !== target.windowHandle || observed.appId !== target.appId) {
    return fail("ATTACH_TARGET_SUBSTITUTED", "the attached target identity changed; reattach explicitly instead of retargeting");
  }
  if (observed.elevated) return fail("ATTACH_ELEVATION_REFUSED", "the attached target became elevated");
  return { ok: true, value: true };
}

/* ------------------------------------------------------------------ launch */

export interface LaunchIdentityGuard {
  /** Independent image identity for the exact entry, immediately before creation. */
  openIdentity(entry: AppPilotLaunchCatalogEntry): Promise<LaunchObservedIdentity>;
  /** Non-optional file identity/replace-write exclusion across creation. */
  holdExclusion(entry: AppPilotLaunchCatalogEntry): Promise<{ release(): Promise<void>; readonly proof: string } | undefined>;
}

export interface LaunchProcessInspection {
  readonly processId: number;
  readonly processStartUtcTicks: string;
  readonly imagePath: string;
  readonly fileDigest: string;
  readonly authenticode: LaunchObservedAuthenticode | null;
  readonly sessionId: string;
  readonly contained: boolean;
  readonly elevated: boolean;
}

export interface LaunchWindowRecord {
  readonly windowHandle: string;
  readonly visible: boolean;
  readonly processId: number;
  readonly processStartUtcTicks: string;
  /** Host-probed identity of the window-owning process; optional for injected test ports. */
  readonly executable?: string;
  readonly packageFamily?: string;
  readonly applicationUserModelId?: string;
}

/**
 * Pick the one window that proves the approved app identity. The exact predicate is:
 * packaged -> same package family and AUMID; classic -> same canonical executable path.
 * A record without identity fields may only prove itself when it is the created lifetime.
 * Tie-break: the created process's own window wins; otherwise the result is ambiguous.
 */
export function chooseLaunchWindow(entry: AppPilotLaunchCatalogEntry, created: Readonly<{ processId: number; processStartUtcTicks: string }>, windows: readonly LaunchWindowRecord[]): { ok: true; value: LaunchWindowRecord } | { ok: false; code: "LAUNCH_WINDOW_NOT_FOUND" | "LAUNCH_WINDOW_AMBIGUOUS"; error: string } {
  const sameLifetime = windows.filter((window) => typeof window.windowHandle === "string" && window.processStartUtcTicks === created.processStartUtcTicks);
  const identity = sameLifetime.filter((window) => {
    if (entry.identityKind === "packaged") {
      if (window.packageFamily === undefined && window.applicationUserModelId === undefined) return window.processId === created.processId;
      return window.packageFamily === entry.descriptor.packageFamily && window.applicationUserModelId === entry.descriptor.applicationUserModelId;
    }
    if (window.executable === undefined) return window.processId === created.processId;
    return entry.executable !== undefined && normalizeLaunchExecutable(window.executable) === normalizeLaunchExecutable(entry.executable);
  });
  if (identity.length === 0) return { ok: false, code: "LAUNCH_WINDOW_NOT_FOUND", error: "no eligible visible window proves the approved app identity" };
  if (identity.length === 1) return { ok: true, value: identity[0]! };
  const createdOwned = identity.filter((window) => window.processId === created.processId);
  if (createdOwned.length === 1) return { ok: true, value: createdOwned[0]! };
  return { ok: false, code: "LAUNCH_WINDOW_AMBIGUOUS", error: `more than one eligible window proves the approved identity (${identity.length} eligible windows)` };
}

export interface LaunchProcessPort {
  /** Create the exact fixed-argument image without a shell. */
  create(request: Readonly<{ executable: string; args: readonly string[]; appId: string; packageFamily?: string }>): Promise<Readonly<{ processId: number; processStartUtcTicks: string }>>;
  inspect(processId: number): Promise<LaunchProcessInspection | undefined>;
  windows(processId: number): Promise<readonly LaunchWindowRecord[]>;
  stop(processId: number, processStartUtcTicks: string): Promise<void>;
  proveStopped(processId: number, processStartUtcTicks: string): Promise<boolean>;
  /** Bounded running-instance probe for a classic entry; never returns a path. */
  running?(entry: AppPilotLaunchCatalogEntry): Promise<Readonly<{ processId: number; processStartUtcTicks: string; windowCount: number }> | undefined>;
}

export interface PackagedLaunchInspection {
  readonly processId: number;
  readonly processStartUtcTicks: string;
  readonly packageFullName: string;
  readonly packageFamily: string;
  readonly packagePublisher: string;
  readonly authenticode: LaunchObservedAuthenticode | null;
  readonly sessionId: string;
  readonly contained: boolean;
  readonly elevated: boolean;
  /** The activation resolved through the classic alias/forwarder instead of the package entry. */
  readonly aliasForwarder?: boolean;
}

export interface PackagedLaunchPort {
  /** Existing instance detection; never stop or restart this process. */
  running(entry: AppPilotLaunchCatalogEntry): Promise<Readonly<{ processId: number; processStartUtcTicks: string }> | undefined>;
  /**
   * Bounded, read-only window count for the exact existing lifetime. `undefined` means the
   * count is unproved (never zero); only a proved lifetime plus a usable inventory can say zero.
   * Implementations must never activate or stop the existing instance.
   */
  windowCount?(entry: AppPilotLaunchCatalogEntry, identity: Readonly<{ processId: number; processStartUtcTicks: string }>): Promise<number | undefined>;
  /** Activate only the catalog-pinned package AUMID. */
  activate(entry: AppPilotLaunchCatalogEntry): Promise<Readonly<{ processId: number; processStartUtcTicks: string }>>;
  inspect(entry: AppPilotLaunchCatalogEntry, processId: number): Promise<PackagedLaunchInspection | undefined>;
  windows(processId: number): Promise<readonly LaunchWindowRecord[]>;
  stop(processId: number, processStartUtcTicks: string): Promise<void>;
  proveStopped(processId: number, processStartUtcTicks: string): Promise<boolean>;
}

export interface LaunchApprovalUI {
  confirm(prompt: Readonly<{ title: string; message: string }>): Promise<boolean>;
}

export interface BoundedLaunchReceipt {
  readonly entryId: string;
  readonly catalogRevision: number;
  readonly catalogDigest: string;
  readonly descriptorDigest: string;
  readonly generation: number | null;
  readonly processId: number;
  readonly processStartUtcTicks: string;
  readonly windowHandle: string;
  readonly identityKind?: "win32" | "packaged";
  readonly fileDigest?: string;
  readonly packageFamily?: string;
  readonly applicationUserModelId?: string;
  readonly packageIdentityDigest?: string;
  readonly publisher: string | null;
  readonly signer: string | null;
  readonly startedAt: number;
}

type LaunchDelivery = "not-created" | "created-and-stopped" | "created-cleanup-uncertain";

/** The launch delivery vocabulary a bounded refusal can name. */
export type LaunchRefusalDelivery = LaunchDelivery;

export type LaunchOutcome =
  | { readonly ok: true; readonly launch: BoundedLaunchReceipt }
  | { readonly ok: false; readonly code: LaunchFlowRefusalCode; readonly error: string; readonly delivery: LaunchDelivery };

const LAUNCH_NEXT_ACTION_FALLBACK = "read the bounded code and app_pilot_status; never retry an uncertain native effect";

/**
 * Closed prose table for launch/attach refusals, keyed by `code:delivery`. A lookup tries the
 * exact key, then `code:any`, then `*:delivery`, then `*:any`. An omitted delivery is resolved as
 * `not-created`: no creation is proved. Values are bounded guidance, never identity or authority.
 */
export const LAUNCH_NEXT_ACTIONS: Readonly<Record<string, string>> = Object.freeze({
  "LAUNCH_APP_RUNNING_NO_WINDOW:any": "open a window in the running app, then call app_pilot_select_target",
  "LAUNCH_HANDOFF_REQUIRES_ATTACH:any": "call app_pilot_select_target for the same app; never launch it again",
  "LAUNCH_ENTRY_NEEDS_REPAIR:not-created": "open the app and call app_pilot_select_target, or call app_pilot_launch again with the exact app name",
  "LAUNCH_WINDOW_PROBE_FAILED:not-created": "retry once; if it persists open the app and call app_pilot_select_target",
  "*:created-and-stopped": "call app_pilot_select_target for the same app. Do not relaunch",
  "*:created-cleanup-uncertain": "inspect app_pilot_report and the window first. Do not retry the launch",
  "*:any": LAUNCH_NEXT_ACTION_FALLBACK,
});

/** Codes whose refusal is about cleanup or stop proof rather than the launch effect itself. */
const LAUNCH_DRAIN_CODES: ReadonlySet<string> = new Set(["LAUNCH_CLEANUP_UNCERTAIN", "LAUNCH_STOP_IDENTITY_MISMATCH"]);

/**
 * One shared bounded-refusal helper for `LAUNCH_*`/`ATTACH_*` codes: the existing lifecycle
 * stage plus a closed next-action prose value. Returns `undefined` for every other code so
 * callers keep their own mapping unchanged.
 */
export function launchRefusalFacts(code: string, delivery?: LaunchRefusalDelivery): Readonly<{ stage: LifecycleStage; nextAction: string }> | undefined {
  if (!/^(?:LAUNCH|ATTACH)_/u.test(code)) return undefined;
  const resolvedDelivery: LaunchRefusalDelivery = delivery ?? "not-created";
  const nextAction = LAUNCH_NEXT_ACTIONS[`${code}:${resolvedDelivery}`]
    ?? LAUNCH_NEXT_ACTIONS[`${code}:any`]
    ?? LAUNCH_NEXT_ACTIONS[`*:${resolvedDelivery}`]
    ?? LAUNCH_NEXT_ACTION_FALLBACK;
  let stage: LifecycleStage = "operation";
  if (LAUNCH_DRAIN_CODES.has(code)) stage = "drain";
  else if (resolvedDelivery === "not-created") stage = "preflight";
  return Object.freeze({ stage, nextAction });
}

/**
 * One decision for a pre-existing instance. The existing instance is never activated or
 * stopped. Precedence: cleanup uncertainty keeps the caller's existing code and delivery;
 * a proved zero window count reports the distinct no-window fact; an unproved count is
 * never treated as zero and keeps the existing handoff.
 */
function existingInstanceOutcome(input: {
  readonly appId: string;
  readonly running: Readonly<{ processId: number; processStartUtcTicks: string }>;
  readonly windowCount: number | undefined;
  readonly delivery: LaunchDelivery;
}): LaunchOutcome | undefined {
  // Cleanup uncertainty outranks the no-window hint: never override the existing code.
  if (input.delivery === "created-cleanup-uncertain") return undefined;
  // The app id is already approved for model output; the raw pid/lifetime is not.
  const target = input.appId;
  if (input.windowCount === 0) {
    return {
      ok: false,
      code: "LAUNCH_APP_RUNNING_NO_WINDOW",
      error: input.delivery === "created-and-stopped"
        ? `${target} is already running without a visible window; the created launch was stopped. Open a window and call app_pilot_select_target`
        : `${target} is already running without a visible window; open a window and call app_pilot_select_target`,
      delivery: input.delivery,
    };
  }
  return {
    ok: false,
    code: "LAUNCH_HANDOFF_REQUIRES_ATTACH",
    error: `${target} handed off to an existing instance; run /app-pilot apps repair ${input.appId} or attach with app_pilot_select_target`,
    delivery: input.delivery,
  };
}

/** Ask the packaged port for the exact lifetime's window count; absent or malformed is unproved. */
async function existingPackagedWindowCount(
  packaged: PackagedLaunchPort | undefined,
  entry: AppPilotLaunchCatalogEntry | undefined,
  identity: Readonly<{ processId: number; processStartUtcTicks: string }> | undefined,
): Promise<number | undefined> {
  if (!packaged || !entry || !identity || typeof packaged.windowCount !== "function") return undefined;
  try {
    const count = await packaged.windowCount(entry, identity);
    return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  } catch {
    return undefined;
  }
}

/** The default is unavailable: no packaged native launch/identity probe is qualified yet. */
export const UNAVAILABLE_LAUNCH_IDENTITY_GUARD: LaunchIdentityGuard = Object.freeze({
  async openIdentity(): Promise<LaunchObservedIdentity> { throw new Error("LAUNCH_BACKEND_UNAVAILABLE: no qualified Windows launch identity probe is provisioned"); },
  async holdExclusion(): Promise<undefined> { return undefined; },
});

export const UNAVAILABLE_LAUNCH_PROCESS_PORT: LaunchProcessPort = Object.freeze({
  async create(): Promise<never> { throw new Error("LAUNCH_BACKEND_UNAVAILABLE: no qualified Windows launch process port is provisioned"); },
  async inspect(): Promise<undefined> { return undefined; },
  async windows(): Promise<readonly LaunchWindowRecord[]> { return []; },
  async stop(): Promise<void> { throw new Error("LAUNCH_BACKEND_UNAVAILABLE"); },
  async proveStopped(): Promise<boolean> { return false; },
});

/** Request one exact, one-use human launch approval bound to the catalog entry. */
export async function requestLaunchApproval(input: {
  readonly catalog: AppPilotLaunchCatalog;
  readonly entryId: string;
  readonly generation: number;
  readonly ledger: LaunchApprovalLedger;
  readonly ui?: LaunchApprovalUI;
  readonly allowDigestOnlyFixture?: boolean;
  readonly timeoutMs?: number;
}): Promise<LaunchFlowResult<{ readonly receipt: object; readonly approvalId: string }>> {
  const resolved = resolveLaunchCatalogEntry(input.catalog, input.entryId);
  if (!resolved.ok) return fail("LAUNCH_ENTRY_UNKNOWN", resolved.error);
  const entry = resolved.value;
  if (entry.signature.mode === "digest-only-fixture" && input.allowDigestOnlyFixture !== true) return fail("LAUNCH_FIXTURE_NOT_AUTHORIZED", "a digest-only fixture entry requires explicit fixture authorization and is never a release publisher");
  if (!input.ui || typeof input.ui.confirm !== "function") return fail("LAUNCH_BACKEND_UNAVAILABLE", "no interactive human launch confirmation surface is available");
  const binding = launchApprovalBinding(entry, input.catalog);
  const signature = entry.signature.mode === "authenticode" ? `${entry.signature.publisher} / ${entry.signature.signer}` : "digest-only disposable fixture (not a release publisher)";
  const timeoutMs = Number.isSafeInteger(input.timeoutMs) && (input.timeoutMs as number) >= 1 && (input.timeoutMs as number) <= 300_000 ? (input.timeoutMs as number) : 60_000;
  let confirmed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    confirmed = await Promise.race([
      input.ui.confirm({
        title: "AppPilot launch confirmation",
        message: [
          "Confirm one exact launch of this approved local application. This approval is single-use and separate from capture/input permission.",
          `Entry: ${entry.id} (revision ${entry.revision}, catalog ${input.catalog.revision})`,
          `Executable: ${entry.executable}`,
          `File SHA-256: ${entry.fileDigest}`,
          `Publisher/signer: ${signature}`,
          `Descriptor: ${JSON.stringify(entry.descriptor)}`,
          `Generation: ${input.generation}`,
          "The model supplied no path, arguments, digest or signer. Cancel if any of these differ from what you provisioned.",
        ].join("\n"),
      }),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } catch {
    confirmed = false;
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!confirmed) return fail("LAUNCH_APPROVAL_DENIED", "the human did not confirm this exact launch");
  return { ok: true, value: input.ledger.issue({ generation: input.generation, binding }) };
}

function inspectionBinding(entry: AppPilotLaunchCatalogEntry, inspection: LaunchProcessInspection): LaunchObservedIdentity {
  return {
    descriptor: entry.descriptor,
    executable: inspection.imagePath,
    fileDigest: inspection.fileDigest,
    authenticode: inspection.authenticode,
    elevated: inspection.elevated,
    sessionId: inspection.sessionId,
  };
}

async function cleanupCreatedLaunch(input: {
  readonly process: LaunchProcessPort;
  readonly entry: AppPilotLaunchCatalogEntry;
  readonly created: Readonly<{ processId: number; processStartUtcTicks: string }>;
}): Promise<LaunchDelivery> {
  let current: LaunchProcessInspection | undefined;
  try {
    current = await input.process.inspect(input.created.processId);
  } catch {
    current = undefined;
  }
  if (current && (current.processStartUtcTicks !== input.created.processStartUtcTicks || current.processId !== input.created.processId)) {
    // A different lifetime now owns that pid: never kill it.
    return "created-cleanup-uncertain";
  }
  try {
    await input.process.stop(input.created.processId, input.created.processStartUtcTicks);
  } catch {
    // Stop may report an already-exited process; only independent proof decides.
  }
  const proved = await input.process.proveStopped(input.created.processId, input.created.processStartUtcTicks).catch(() => false);
  return proved ? "created-and-stopped" : "created-cleanup-uncertain";
}

async function launchPackagedApprovedCatalogEntry(input: {
  readonly catalog: AppPilotLaunchCatalog;
  readonly entryId: string;
  readonly approvalReceipt?: unknown;
  readonly ledger?: LaunchApprovalLedger;
  readonly packaged?: PackagedLaunchPort;
  readonly interlock?: Pick<AppPilotLaunchRevisionInterlock, "requirePinnedEntry" | "pin">;
  readonly now?: () => number;
}): Promise<LaunchOutcome> {
  const notCreated = (code: LaunchFlowRefusalCode, error: string): LaunchOutcome => ({ ok: false, code, error, delivery: "not-created" });
  const resolved = resolveLaunchCatalogEntry(input.catalog, input.entryId);
  if (!resolved.ok) return notCreated("LAUNCH_ENTRY_UNKNOWN", resolved.error);
  const entry = resolved.value;
  if (entry.identityKind !== "packaged") return notCreated("LAUNCH_PACKAGED_IDENTITY", "the catalog entry is not a packaged application");
  if (!input.packaged) return notCreated("LAUNCH_BACKEND_UNAVAILABLE", "no packaged activation port is qualified");
  let pinnedGeneration: number | undefined;
  if (input.interlock) {
    const gate = input.interlock.requirePinnedEntry(entry.id);
    if (!gate.ok) return notCreated(gate.code, gate.error);
    if (gate.value.catalogDigest !== input.catalog.digest || gate.value.catalogRevision !== input.catalog.revision) return notCreated("LAUNCH_APPROVAL_BINDING_CHANGED", "the supplied catalog is not the pinned running selection");
    pinnedGeneration = gate.value.generation;
  }
  if (input.ledger && input.approvalReceipt !== undefined) {
    const inspected = input.ledger.inspect(input.approvalReceipt);
    if (!inspected.live) return notCreated(inspected.code, inspected.error);
    if (pinnedGeneration !== undefined && inspected.generation !== pinnedGeneration) return notCreated("LAUNCH_APPROVAL_STALE_GENERATION", "the approval belongs to a prior generation; fresh admission and approval are required");
  }
  let running: Readonly<{ processId: number; processStartUtcTicks: string }> | undefined;
  try { running = await input.packaged.running(entry); }
  catch (error) { return notCreated("LAUNCH_PACKAGE_QUERY_FAILED", error instanceof Error ? error.message : "the installed package query failed"); }
  if (running) {
    const windowCount = await existingPackagedWindowCount(input.packaged, entry, running);
    return existingInstanceOutcome({ appId: entry.descriptor.appId, running, windowCount, delivery: "not-created" })
      ?? notCreated("LAUNCH_HANDOFF_REQUIRES_ATTACH", "an existing instance is already running; attach to it instead of restarting or stopping it");
  }
  const binding = launchApprovalBinding(entry, input.catalog);
  if (input.ledger && input.approvalReceipt !== undefined) {
    const consumed = input.ledger.consume(input.approvalReceipt, binding);
    if (!consumed.ok) return notCreated(consumed.code, consumed.error);
  }
  let created: Readonly<{ processId: number; processStartUtcTicks: string }>;
  try { created = await input.packaged.activate(entry); }
  catch (error) {
    const message = error instanceof Error ? error.message : "packaged activation failed";
    if (message === "LAUNCH_PACKAGED_IDENTITY") return notCreated("LAUNCH_PACKAGED_IDENTITY", "installed package or signing identity changed before activation");
    if (message === "LAUNCH_HANDOFF_REQUIRES_ATTACH") return notCreated("LAUNCH_HANDOFF_REQUIRES_ATTACH", "activation returned an existing lifetime. Attach to it without stopping it");
    // A COM activation that may have run is never downgraded to a proved no-create.
    if (message === "LAUNCH_CREATE_FAILED" || message.startsWith("LAUNCH_CREATE_FAILED:")) return { ok: false, code: "LAUNCH_CREATE_FAILED", error: message, delivery: "not-created" };
    return { ok: false, code: "LAUNCH_CREATE_UNCERTAIN", error: message, delivery: "created-cleanup-uncertain" };
  }
  if (!Number.isSafeInteger(created?.processId) || created.processId < 1 || typeof created.processStartUtcTicks !== "string" || !TICKS.test(created.processStartUtcTicks) || created.processStartUtcTicks === "0") {
    return { ok: false, code: "LAUNCH_CREATE_UNCERTAIN", error: "packaged activation returned no bounded process lifetime identity", delivery: "created-cleanup-uncertain" };
  }
  const cleanup = async (): Promise<LaunchDelivery> => {
    let current: PackagedLaunchInspection | undefined;
    try { current = await input.packaged!.inspect(entry, created.processId); } catch { current = undefined; }
    if (current && (current.processStartUtcTicks !== created.processStartUtcTicks || current.processId !== created.processId)) return "created-cleanup-uncertain";
    try { await input.packaged!.stop(created.processId, created.processStartUtcTicks); } catch { /* proof decides */ }
    const proved = await input.packaged!.proveStopped(created.processId, created.processStartUtcTicks).catch(() => false);
    return proved ? "created-and-stopped" : "created-cleanup-uncertain";
  };
  const inspection = await input.packaged.inspect(entry, created.processId).catch(() => undefined);
  if (!inspection || inspection.processStartUtcTicks !== created.processStartUtcTicks || inspection.processId !== created.processId) {
    const handoff = await input.packaged.running(entry).catch(() => undefined);
    const delivery = await cleanup();
    if (handoff && handoff.processId !== created.processId && delivery === "created-and-stopped") return { ok: false, code: "LAUNCH_HANDOFF_REQUIRES_ATTACH", error: `${entry.descriptor.appId} handed off to an existing instance; attach with app_pilot_select_target`, delivery };
    return { ok: false, code: "LAUNCH_CORROBORATION_FAILED", error: "the activated package process cannot be corroborated", delivery };
  }
  if (inspection.aliasForwarder) { const delivery = await cleanup(); return { ok: false, code: "LAUNCH_ALIAS_FORWARDER", error: "activation resolved through the classic alias/forwarder instead of the approved package identity", delivery }; }
  if (!inspection.contained || inspection.elevated || inspection.packageFamily !== entry.descriptor.packageFamily || inspection.packagePublisher !== entry.descriptor.publisher) {
    const delivery = await cleanup();
    return { ok: false, code: "LAUNCH_PACKAGED_IDENTITY", error: "the activated package identity is not the approved family/publisher", delivery };
  }
  let windows: readonly LaunchWindowRecord[];
  try { windows = await input.packaged.windows(created.processId); }
  catch (error) {
    const handoff = await input.packaged.running(entry).catch(() => undefined);
    const delivery = await cleanup();
    if (handoff && handoff.processId !== created.processId && delivery === "created-and-stopped") return { ok: false, code: "LAUNCH_HANDOFF_REQUIRES_ATTACH", error: `${entry.descriptor.appId} handed off to an existing instance; attach with app_pilot_select_target`, delivery };
    return { ok: false, code: "LAUNCH_WINDOW_PROBE_FAILED", error: error instanceof Error ? error.message : "the created window inventory could not be probed", delivery };
  }
  const chosen = chooseLaunchWindow(entry, created, windows);
  if (!chosen.ok && chosen.code === "LAUNCH_WINDOW_AMBIGUOUS") { const delivery = await cleanup(); return { ok: false, code: "LAUNCH_WINDOW_AMBIGUOUS", error: chosen.error, delivery }; }
  const matching = chosen.ok ? [chosen.value] : [];
  if (matching.length === 0) {
    const handoff = await input.packaged.running(entry).catch(() => undefined);
    const delivery = await cleanup();
    if (handoff && handoff.processId !== created.processId && delivery === "created-and-stopped") return { ok: false, code: "LAUNCH_HANDOFF_REQUIRES_ATTACH", error: `${entry.descriptor.appId} handed off to an existing instance; attach with app_pilot_select_target`, delivery };
    return { ok: false, code: "LAUNCH_WINDOW_NOT_FOUND", error: "the activated package owns no eligible visible window", delivery };
  }
  if (matching.length > 1) { const delivery = await cleanup(); return { ok: false, code: "LAUNCH_WINDOW_AMBIGUOUS", error: "the activated package owns more than one eligible visible window", delivery }; }
  if (!matching[0]!.visible || !/^[1-9][0-9]{0,19}$/u.test(matching[0]!.windowHandle)) { const delivery = await cleanup(); return { ok: false, code: "LAUNCH_WINDOW_INVALID", error: "the single owned window is not a valid visible window handle", delivery }; }
  return {
    ok: true,
    launch: Object.freeze({
      entryId: entry.id,
      catalogRevision: input.catalog.revision,
      catalogDigest: input.catalog.digest,
      descriptorDigest: binding.descriptorDigest,
      generation: pinnedGeneration ?? null,
      processId: created.processId,
      processStartUtcTicks: created.processStartUtcTicks,
      windowHandle: matching[0]!.windowHandle,
      identityKind: "packaged" as const,
      packageFamily: entry.descriptor.packageFamily,
      applicationUserModelId: entry.descriptor.applicationUserModelId,
      packageIdentityDigest: entry.packageIdentityDigest,
      publisher: entry.signature.mode === "authenticode" ? entry.signature.publisher : null,
      signer: entry.signature.mode === "authenticode" ? entry.signature.signer : null,
      startedAt: (input.now ?? Date.now)(),
    }),
  };
}

/**
 * Launch one approved catalog entry. The model-facing input is `entryId` only;
 * every path/argument/digest/signer decision comes from the pinned catalog.
 */
export async function launchApprovedCatalogEntry(input: {
  readonly catalog: AppPilotLaunchCatalog;
  readonly entryId: string;
  readonly approvalReceipt?: unknown;
  readonly ledger?: LaunchApprovalLedger;
  readonly identity: LaunchIdentityGuard;
  readonly process: LaunchProcessPort;
  readonly packaged?: PackagedLaunchPort;
  readonly interlock?: Pick<AppPilotLaunchRevisionInterlock, "requirePinnedEntry" | "pin">;
  readonly allowDigestOnlyFixture?: boolean;
  readonly now?: () => number;
}): Promise<LaunchOutcome> {
  const notCreated = (code: LaunchFlowRefusalCode, error: string): LaunchOutcome => ({ ok: false, code, error, delivery: "not-created" });
  const resolved = resolveLaunchCatalogEntry(input.catalog, input.entryId);
  if (!resolved.ok) return notCreated("LAUNCH_ENTRY_UNKNOWN", resolved.error);
  const entry = resolved.value;
  if (entry.identityKind === "packaged") return launchPackagedApprovedCatalogEntry({
    catalog: input.catalog,
    entryId: input.entryId,
    ...(input.approvalReceipt === undefined ? {} : { approvalReceipt: input.approvalReceipt }),
    ...(input.ledger ? { ledger: input.ledger } : {}),
    ...(input.packaged ? { packaged: input.packaged } : {}),
    ...(input.interlock ? { interlock: input.interlock } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  if (entry.signature.mode === "digest-only-fixture" && input.allowDigestOnlyFixture !== true) return notCreated("LAUNCH_FIXTURE_NOT_AUTHORIZED", "a digest-only fixture entry requires explicit fixture authorization and is never a release publisher");

  let pinnedGeneration: number | undefined;
  if (input.interlock) {
    const gate = input.interlock.requirePinnedEntry(entry.id);
    if (!gate.ok) return notCreated(gate.code, gate.error);
    if (gate.value.catalogDigest !== input.catalog.digest || gate.value.catalogRevision !== input.catalog.revision) {
      return notCreated("LAUNCH_APPROVAL_BINDING_CHANGED", "the supplied catalog is not the pinned running selection");
    }
    pinnedGeneration = gate.value.generation;
  }

  let inspectedApproval: ReturnType<LaunchApprovalLedger["inspect"]> | undefined;
  if (input.ledger && input.approvalReceipt !== undefined) {
    inspectedApproval = input.ledger.inspect(input.approvalReceipt);
    if (!inspectedApproval.live) return notCreated(inspectedApproval.code, inspectedApproval.error);
    if (pinnedGeneration !== undefined && inspectedApproval.generation !== pinnedGeneration) return notCreated("LAUNCH_APPROVAL_STALE_GENERATION", "the approval belongs to a prior generation; fresh admission and approval are required");
  }

  // 1. Re-verify path/digest/signer immediately before creation.
  let observed: LaunchObservedIdentity;
  try {
    observed = await input.identity.openIdentity(entry);
  } catch (error) {
    return notCreated("LAUNCH_BACKEND_UNAVAILABLE", error instanceof Error ? error.message : "launch identity probe unavailable");
  }
  const bindingCheck = verifyLaunchCatalogBinding(entry, observed, input.allowDigestOnlyFixture === true ? { allowDigestOnlyFixture: true } : {});
  if (!bindingCheck.ok) return notCreated(bindingCheck.code, bindingCheck.error);
  if (observed.aliasForwarder) return notCreated("LAUNCH_ALIAS_FORWARDER", "the approved executable is a registered app-execution alias; remove it and add the packaged app instead");

  const packagedVariant = input.catalog.entries.find((candidate) => candidate.identityKind === "packaged" && candidate.descriptor.appId === entry.descriptor.appId);
  if (packagedVariant && input.packaged) {
    const alreadyRunning = await input.packaged.running(packagedVariant).catch(() => undefined);
    if (alreadyRunning) {
      const windowCount = await existingPackagedWindowCount(input.packaged, packagedVariant, alreadyRunning);
      return existingInstanceOutcome({ appId: entry.descriptor.appId, running: alreadyRunning, windowCount, delivery: "not-created" })
        ?? notCreated("LAUNCH_HANDOFF_REQUIRES_ATTACH", `packaged ${packagedVariant.id} is already running; attach with app_pilot_select_target instead of launching the classic entry`);
    }
  }
  if (input.process.running) {
    const alreadyRunning = await input.process.running(entry).catch(() => undefined);
    if (alreadyRunning) {
      return existingInstanceOutcome({ appId: entry.descriptor.appId, running: alreadyRunning, windowCount: alreadyRunning.windowCount, delivery: "not-created" })
        ?? notCreated("LAUNCH_HANDOFF_REQUIRES_ATTACH", `${entry.descriptor.appId} is already running; call app_pilot_select_target with ${entry.descriptor.appId} instead of launching another instance`);
    }
  }

  // 2. Hold file identity / replace-write exclusion across the creation boundary.
  let hold: { release(): Promise<void>; readonly proof: string } | undefined;
  try {
    hold = await input.identity.holdExclusion(entry);
  } catch {
    hold = undefined;
  }
  if (!hold || typeof hold.release !== "function" || typeof hold.proof !== "string" || hold.proof.length < 1) {
    return notCreated("LAUNCH_EXCLUSION_UNPROVABLE", "a file identity/replace-write exclusion cannot be held across the launch boundary");
  }

  // 3. Consume the exact one-use approval after re-verification, before creation.
  const binding = launchApprovalBinding(entry, input.catalog);
  if (input.ledger && input.approvalReceipt !== undefined) {
    const consumed = input.ledger.consume(input.approvalReceipt, binding);
    if (!consumed.ok) {
      await hold.release().catch(() => {});
      return notCreated(consumed.code, consumed.error);
    }
  }

  // 4. Create without a shell. The port receives only the fixed descriptor.
  let created: Readonly<{ processId: number; processStartUtcTicks: string }>;
  try {
    created = await input.process.create({
      executable: entry.executable!,
      args: [...entry.descriptor.args],
      appId: entry.descriptor.appId,
      ...(entry.descriptor.packageFamily === undefined ? {} : { packageFamily: entry.descriptor.packageFamily }),
    });
  } catch (error) {
    await hold.release().catch(() => {});
    const message = error instanceof Error ? error.message : "launch creation failed";
    if (message === "LAUNCH_CREATE_FAILED" || message.startsWith("LAUNCH_CREATE_FAILED:")) {
      return { ok: false, code: "LAUNCH_CREATE_FAILED", error: message, delivery: "not-created" };
    }
    const delivery = error instanceof LaunchCreateUncertain ? error.delivery : "created-cleanup-uncertain";
    const packagedAfter = packagedVariant && input.packaged ? await input.packaged.running(packagedVariant).catch(() => undefined) : undefined;
    const classicAfter = packagedAfter ? undefined : await input.process.running?.(entry).catch(() => undefined);
    const running = packagedAfter ?? classicAfter;
    if (running && delivery === "created-and-stopped") {
      const windowCount = packagedAfter
        ? await existingPackagedWindowCount(input.packaged, packagedVariant, packagedAfter)
        : classicAfter?.windowCount;
      const existing = existingInstanceOutcome({ appId: entry.descriptor.appId, running, windowCount, delivery });
      if (existing) return existing;
    }
    return { ok: false, code: "LAUNCH_CREATE_UNCERTAIN", error: message, delivery };
  }
  if (!created || !Number.isSafeInteger(created.processId) || created.processId < 1 || typeof created.processStartUtcTicks !== "string" || !TICKS.test(created.processStartUtcTicks) || created.processStartUtcTicks === "0") {
    const delivery = await cleanupCreatedLaunch({ process: input.process, entry, created: { processId: created?.processId ?? 0, processStartUtcTicks: created?.processStartUtcTicks ?? "0" } });
    await hold.release().catch(() => {});
    return { ok: false, code: "LAUNCH_CREATE_UNCERTAIN", error: "process creation returned no bounded lifetime identity", delivery };
  }

  try {
    const handoffOutcome = async (createdExited: boolean): Promise<LaunchOutcome | undefined> => {
      const packagedAfter = packagedVariant && input.packaged ? await input.packaged.running(packagedVariant).catch(() => undefined) : undefined;
      const classicAfter = !packagedAfter && input.process.running ? await input.process.running(entry).catch(() => undefined) : undefined;
      const running = packagedAfter ?? classicAfter;
      if (!running) return undefined;
      // A live created process that is itself the running instance is not a handoff.
      if (!createdExited && running.processId === created.processId) return undefined;
      const stopped = await stopOwnedLaunch({ process: input.process, processId: created.processId, processStartUtcTicks: created.processStartUtcTicks }).catch(() => undefined);
      const delivery: LaunchDelivery = !stopped || !stopped.ok ? "created-cleanup-uncertain" : "created-and-stopped";
      const windowCount = delivery === "created-and-stopped"
        ? packagedAfter
          ? await existingPackagedWindowCount(input.packaged, packagedVariant, packagedAfter)
          : classicAfter?.windowCount
        : undefined;
      const existing = existingInstanceOutcome({ appId: entry.descriptor.appId, running, windowCount, delivery });
      if (existing) return existing;
      return { ok: false, code: "LAUNCH_CLEANUP_UNCERTAIN", error: "the launch handed off to an existing instance and the created lifetime stop is not proved", delivery: "created-cleanup-uncertain" };
    };
    // 5. Corroborate the created image, lifetime, session and containment.
    const inspection = await input.process.inspect(created.processId).catch(() => undefined);
    const corroboration = inspection
      ? verifyLaunchCatalogBinding(entry, inspectionBinding(entry, inspection), input.allowDigestOnlyFixture === true ? { allowDigestOnlyFixture: true } : {})
      : fail("LAUNCH_CORROBORATION_FAILED", "the created process cannot be independently inspected");
    if (!inspection || !corroboration.ok
      || inspection.processId !== created.processId
      || inspection.processStartUtcTicks !== created.processStartUtcTicks
      || !inspection.contained
      || inspection.sessionId !== observed.sessionId) {
      const handoff = await handoffOutcome(!inspection || inspection.processStartUtcTicks !== created.processStartUtcTicks);
      if (handoff) return handoff;
      const delivery = await cleanupCreatedLaunch({ process: input.process, entry, created });
      const detail = inspection === undefined ? "EXITED_BEFORE_IDENTITY" : "the created image/lifetime/session/containment is not the approved one";
      return { ok: false, code: "LAUNCH_CORROBORATION_FAILED", error: detail, delivery };
    }

    // 6. Require exactly one visible window for the created lifetime. A probe refusal,
    // no eligible window and multiple candidate windows are different facts.
    let windows: readonly LaunchWindowRecord[];
    try {
      windows = await input.process.windows(created.processId);
    } catch (error) {
      const createdStill = await input.process.inspect(created.processId).catch(() => undefined);
      const handoff = await handoffOutcome(!createdStill || createdStill.processStartUtcTicks !== created.processStartUtcTicks);
      if (handoff) return handoff;
      const delivery = await cleanupCreatedLaunch({ process: input.process, entry, created });
      return { ok: false, code: "LAUNCH_WINDOW_PROBE_FAILED", error: error instanceof Error ? error.message : "the created window inventory could not be probed", delivery };
    }
    const chosen = chooseLaunchWindow(entry, created, windows);
    if (!chosen.ok && chosen.code === "LAUNCH_WINDOW_AMBIGUOUS") { const delivery = await cleanupCreatedLaunch({ process: input.process, entry, created }); return { ok: false, code: "LAUNCH_WINDOW_AMBIGUOUS", error: chosen.error, delivery }; }
    const matching = chosen.ok ? [chosen.value] : [];
    if (matching.length === 0) {
      const createdStill = await input.process.inspect(created.processId).catch(() => undefined);
      const handoff = await handoffOutcome(!createdStill || createdStill.processStartUtcTicks !== created.processStartUtcTicks);
      if (handoff) return handoff;
      const delivery = await cleanupCreatedLaunch({ process: input.process, entry, created });
      return { ok: false, code: "LAUNCH_WINDOW_NOT_FOUND", error: "the created process owns no eligible visible window", delivery };
    }
    if (matching.length > 1) {
      const delivery = await cleanupCreatedLaunch({ process: input.process, entry, created });
      return { ok: false, code: "LAUNCH_WINDOW_AMBIGUOUS", error: "the created process owns more than one eligible visible window", delivery };
    }
    if (!matching[0]!.visible || typeof matching[0]!.windowHandle !== "string" || !HWND.test(matching[0]!.windowHandle)) {
      const delivery = await cleanupCreatedLaunch({ process: input.process, entry, created });
      return { ok: false, code: "LAUNCH_WINDOW_INVALID", error: "the single owned window is not a valid visible window handle", delivery };
    }

    return {
      ok: true,
      launch: Object.freeze({
        entryId: entry.id,
        catalogRevision: input.catalog.revision,
        catalogDigest: input.catalog.digest,
        descriptorDigest: binding.descriptorDigest,
        generation: pinnedGeneration ?? null,
        processId: created.processId,
        processStartUtcTicks: created.processStartUtcTicks,
        windowHandle: matching[0].windowHandle,
        fileDigest: entry.fileDigest!,
        publisher: entry.signature.mode === "authenticode" ? entry.signature.publisher : null,
        signer: entry.signature.mode === "authenticode" ? entry.signature.signer : null,
        startedAt: (input.now ?? Date.now)(),
      }),
    };
  } finally {
    await hold.release().catch(() => {});
  }
}

/**
 * The post-binding launch path used by `app_pilot_launch`: the same identity, exclusion,
 * no-shell creation, corroboration and unique-window checks, but no pre-create approval ledger
 * or single-entry revision interlock. The human confirmation is the post-binding grant dialog.
 */
export async function launchForConfirmation(input: {
  readonly catalog: AppPilotLaunchCatalog;
  readonly entryId: string;
  readonly identity: LaunchIdentityGuard;
  readonly process: LaunchProcessPort;
  readonly packaged?: PackagedLaunchPort;
  readonly allowDigestOnlyFixture?: boolean;
  readonly now?: () => number;
}): Promise<LaunchOutcome> {
  return launchApprovedCatalogEntry({
    catalog: input.catalog,
    entryId: input.entryId,
    identity: input.identity,
    process: input.process,
    ...(input.packaged === undefined ? {} : { packaged: input.packaged }),
    ...(input.allowDigestOnlyFixture === undefined ? {} : { allowDigestOnlyFixture: input.allowDigestOnlyFixture }),
    ...(input.now === undefined ? {} : { now: input.now }),
  });
}

/**
 * Stop only the exact launch this attempt created. A pid reused by a different
 * process lifetime is refused, never killed. Independent proof is mandatory.
 */
export async function stopOwnedLaunch(input: {
  readonly process: LaunchProcessPort;
  readonly processId: number;
  readonly processStartUtcTicks: string;
}): Promise<LaunchFlowResult<{ readonly stopped: boolean; readonly proved: boolean }>> {
  if (!isRecord(input) || !Number.isSafeInteger(input.processId) || input.processId < 1 || typeof input.processStartUtcTicks !== "string" || !TICKS.test(input.processStartUtcTicks)) {
    return fail("LAUNCH_STOP_IDENTITY_MISMATCH", "an exact pid and start-ticks pair is required to stop an owned launch");
  }
  const current = await input.process.inspect(input.processId).catch(() => undefined);
  if (current && (current.processId !== input.processId || current.processStartUtcTicks !== input.processStartUtcTicks)) {
    return fail("LAUNCH_STOP_IDENTITY_MISMATCH", "the pid now names a different process lifetime; it was not stopped");
  }
  let stopped = false;
  try {
    await input.process.stop(input.processId, input.processStartUtcTicks);
    stopped = true;
  } catch {
    stopped = false;
  }
  const proved = await input.process.proveStopped(input.processId, input.processStartUtcTicks).catch(() => false);
  if (!proved) return fail("LAUNCH_CLEANUP_UNCERTAIN", "the owned process stop is not independently proved");
  return { ok: true, value: Object.freeze({ stopped, proved }) };
}

/** Hash helper for a bounded attach selection reference (diagnostics only). */
export function attachSelectionDigest(selection: AttachSelection): string {
  return createHash("sha256").update(JSON.stringify({
    ref: selection.target.targetRef,
    appId: selection.target.appId,
    pid: selection.target.processId,
    ticks: selection.target.processStartUtcTicks,
    hwnd: selection.target.windowHandle,
  })).digest("hex");
}

/** Verify the approval receipt's generation/binding without consuming it. */
export function launchApprovalLive(ledger: LaunchApprovalLedger, receipt: unknown): boolean {
  return ledger.inspect(receipt).live;
}

/** Unused export guard: keep a stable random nonce helper for host receipts. */
export function launchReceiptNonce(): string {
  return randomBytes(8).toString("hex");
}

/** Normalize an entry executable for a bounded receipt comparison. */
export function normalizeLaunchExecutable(value: string): string {
  return path.resolve(value).replaceAll("/", "\\").toLowerCase();
}
