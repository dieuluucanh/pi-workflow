import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Type } from "typebox";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_PILOT_CONTRACT_VERSION, APP_PILOT_MODEL_GUIDANCE, createAppPilotProviderDescriptor } from "./contracts.ts";
import { AppPilotSessionRuntime, parseConsentProposal, type AppPilotNativeInputExpectation, type RuntimeHost } from "./runtime.ts";
import { AppPilotStandaloneTaskService, type AppPilotStandaloneDiagnosticsInput } from "./standalone-task.ts";
import { ScreenshotProvenanceLedger } from "./screenshot-provenance.ts";
import { APP_PILOT_SCREENSHOT_PROVENANCE } from "./screenshot-provenance.ts";
import { APP_PILOT_EVIDENCE_TERMS } from "./evidence-store.ts";
import { appPilotSettingsPaths, readAppPilotConfig, type AppPilotSettingsPaths } from "./config.ts";
import { readJournalQualification } from "./journal-qualification.ts";
import { createVisionBroker } from "./vision-broker.ts";
import { resolveHostLiveRoleCeiling } from "./host-role-ceiling.ts";
import { windowsNativeHelperPath, canonicalWindowsInputPayload } from "./windows-backend.ts";
import { APP_PILOT_INPUT_VIEW_AUTHORIZATION_MAX_AGE_MS, APP_PILOT_WINDOWS_INPUT_POLICY, type AppPilotTargetView } from "./input-binding.ts";
import type { InputIntent } from "./input.ts";
import { attachSelectionDigest, selectAttachedTarget, verifyAttachedTarget, type AttachSelection, type HumanTargetSelectionUI, type LocalTargetInventoryPort } from "./launch-flow.ts";
import { buildAuthorizeScope, complementRegions, probeAttachCandidates, probeClientRectOnWindows, probeLocalTargets, resolveClientRect, resolveTargetIdentity, type ClientRectProbe, type TargetIdentityProbe } from "./target-identity.ts";
import {
  consumeHostChildGrant,
  hostScopeFromConsent,
  publishHostLiveScope,
  readHostChildGrant,
} from "./host-session-bridge.ts";

const HELPER_PATH = windowsNativeHelperPath(path.dirname(fileURLToPath(import.meta.url)));
const EXTENSION_ROOT = path.dirname(fileURLToPath(import.meta.url));
const JOURNAL_HOST_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "native", "artifacts", "win-x64", "AppPilot.JournalHost.exe");
type Grant = { handle: object; scope: ReturnType<typeof parseConsentProposal> & {}; };
/** Bounded executable-image read for the plan target digest; never executed. */
const MAX_EXECUTABLE_DIGEST_BYTES = 256 * 1024 * 1024;
/**
 * Concrete native-input arguments shared by propose/input. The canonical one-use action is
 * built from this exact object, so a proposal for text/coordinates A cannot deliver B.
 */
const NATIVE_INPUT_ARGUMENTS = {
  x: Type.Optional(Type.Integer({ minimum: -100000, maximum: 100000 })), y: Type.Optional(Type.Integer({ minimum: -100000, maximum: 100000 })),
  endX: Type.Optional(Type.Integer({ minimum: -100000, maximum: 100000 })), endY: Type.Optional(Type.Integer({ minimum: -100000, maximum: 100000 })),
  amount: Type.Optional(Type.Integer({ minimum: -10000, maximum: 10000 })), text: Type.Optional(Type.String({ maxLength: 512 })),
  chord: Type.Optional(Type.Array(Type.String({ maxLength: 32 }), { maxItems: 4 })), waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 30000 })),
} as const;
const nativeInputIntent = (params: any): InputIntent => ({
  action: (params.action ?? params.operation) as InputIntent["action"],
  ...(params.x === undefined ? {} : { point: { x: params.x, y: params.y ?? 0 } }),
  ...(params.endX === undefined ? {} : { end: { x: params.endX, y: params.endY ?? 0 } }),
  ...(params.amount === undefined ? {} : { amount: params.amount }),
  ...(params.text === undefined ? {} : { text: params.text }),
  ...(params.chord === undefined ? {} : { chord: params.chord }),
  ...(params.waitMs === undefined ? {} : { waitMs: params.waitMs }),
});

/** Plain-language refusal text for the human; the exact code is kept in details. */
const HUMAN_REFUSAL: Record<string, string> = Object.freeze({
  REFRESH_REQUIRED: "the screen changed since the capture; take a fresh capture — no input was sent",
  FOCUS_DRIFT: "the approved window is not in front; bring it forward and try again",
  FOREGROUND_REQUIRED: "bring the approved window to the front first",
  PRIVACY_COVERAGE_BLOCKED: "the privacy mask could not be verified, so nothing was read or sent",
  CAPTURE_FIDELITY_UNPROVEN: "the app's window did not paint a usable client area, so it is blocked rather than captured black",
  UIA_CONTENT_UNVERIFIED: "the app exposes no readable accessibility content, so it is blocked",
  VISION_UNCONFIGURED: "no vision broker is configured; the model cannot see the capture",
  JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY: "the execution journal is not qualified for native effects",
  APPROVAL_REQUIRED: "a human approval is required first",
  APPROVAL_ACTION_MISMATCH: "the proposed action does not match the approved one-use action",
});
const humanReason = (code: string | undefined, fallback: string): string => (code && HUMAN_REFUSAL[code]) || fallback;

/** Registration-only factory. Native helper startup is lazy and requires explicit live authorization. */
export type AppPilotTestDependencies = Readonly<{
  helperPath: string;
  settingsPaths?: AppPilotSettingsPaths;
  /** Test-owned evidence base so fenced/revoked cleanup can be observed without sharing os.tmpdir() with parallel suites. */
  evidenceDirectory?: string;
  /** Verified executable-image digest supplied by a trusted test host. */
  executableDigest?: string;
  /** Passive diagnostics supplied by a trusted test host. */
  diagnostics?: AppPilotStandaloneDiagnosticsInput;
  spawnProcess: NonNullable<Parameters<AppPilotSessionRuntime["startNativeHelper"]>[1]>["spawnProcess"];
  humanUI: Readonly<{ hasUI: true; confirm(prompt: Parameters<ConstructorParameters<typeof AppPilotSessionRuntime>[1]>[0]): Promise<boolean> }>;
  /** Trusted test probes for the bounded attach inventory and re-probe. */
  attachProbe?: TargetIdentityProbe;
  targetProbe?: TargetIdentityProbe;
  clientRectProbe?: ClientRectProbe;
}>;
/** Narrow deterministic test seam; production entrypoint always uses the packaged Windows helper. */
export function createAppPilotExtensionForTest(dependencies: AppPilotTestDependencies) {
  return (pi: ExtensionAPI): void => appPilotExtensionImpl(pi, dependencies);
}
export default function appPilotExtension(pi: ExtensionAPI): void { appPilotExtensionImpl(pi); }
function appPilotExtensionImpl(pi: ExtensionAPI, testDependencies?: AppPilotTestDependencies): void {
  let runtime: AppPilotSessionRuntime | undefined;
  let grant: Grant | undefined;
  let task: AppPilotStandaloneTaskService | undefined;
  let taskKey: string | undefined;
  /** Model-seen views from an approved capture; opacity IDs only, never authority. */
  const approvedViews = new Map<string, Readonly<{ view: AppPilotTargetView; runtime: AppPilotSessionRuntime; grant: Grant; createdAt: number }>>();
  /** Host-owned per-runtime broker disclosure consumption; survives per-call broker construction. */
  const brokerConsumed = new Set<string>();
  /** Human-selected exact attach identity (bounded metadata only; no contents). */
  let attachSelection: AttachSelection | undefined;
  const provenance = new ScreenshotProvenanceLedger();
  let provenanceSessionId: string | undefined;
  let configFingerprint: string | undefined;
  /** Unpublish handle for this instance's live-scope entry (never the opaque grant). */
  let unpublishHostLiveScope: (() => void) | undefined;
  /** Passive provenance for diagnostics: where the current target grant came from. */
  let grantSource: "standalone" | "host-handoff" = "standalone";
  const retire = () => {
    approvedViews.clear();
    brokerConsumed.clear();
    attachSelection = undefined;
    unpublishHostLiveScope?.();
    unpublishHostLiveScope = undefined;
    grantSource = "standalone";
    runtime?.invalidate();
    runtime = undefined;
    grant = undefined;
    task?.stop("runtime retired");
    task = undefined;
    taskKey = undefined;
    provenance.revoke();
  };
  const currentConfig = (ctx: any) => {
    const resolved = readAppPilotConfig(testDependencies?.settingsPaths ?? appPilotSettingsPaths(path.resolve(ctx?.cwd ?? process.cwd()), path.resolve(getAgentDir())));
    if (!resolved.ok) { retire(); return undefined; }
    const next = JSON.stringify(resolved.config.value);
    if (configFingerprint !== undefined && next !== configFingerprint) retire();
    configFingerprint = next;
    return resolved.config;
  };
  const enabled = (ctx: any): boolean => currentConfig(ctx)?.value.enabled === true;
  /** Broker-only capture is allowed when the operator configured a pinned destination and its key exists. */
  const visionBrokerReady = async (ctx: any): Promise<boolean> => {
    const vision = currentConfig(ctx)?.value.vision;
    if (!vision) return false;
    try { return !!(await ctx.modelRegistry.getApiKeyForProvider(vision.provider)); } catch { return false; }
  };
  const captureCapable = async (ctx: any): Promise<boolean> => {
    const model = ctx.model;
    if (model && Array.isArray(model.input) && model.input.includes("image")) {
      try { return !!(await ctx.modelRegistry.getApiKeyForProvider(model.provider)); } catch { return false; }
    }
    return visionBrokerReady(ctx);
  };
  const targetProbe = (): TargetIdentityProbe | undefined => testDependencies?.targetProbe;
  /** Host client-area probe. The deterministic test host supplies an inset rectangle; production uses the real probe. */
  const clientRectFor = async (identity: { windowHandle: string; bounds: { x: number; y: number; width: number; height: number; dpiX: number; dpiY: number } }) => {
    if (testDependencies?.clientRectProbe) return resolveClientRect(identity.windowHandle, testDependencies.clientRectProbe);
    if (testDependencies) return { ok: true as const, value: { x: identity.bounds.x + 8, y: identity.bounds.y + 8, width: Math.max(1, identity.bounds.width - 16), height: Math.max(1, identity.bounds.height - 16), dpiX: identity.bounds.dpiX, dpiY: identity.bounds.dpiY } };
    return resolveClientRect(identity.windowHandle, probeClientRectOnWindows);
  };
  /** One-use disclosure for the bounded title-strip fallback; only shown when the fallback was actually used. */
  const confirmTitleStripDisclosure = async (ctx: any, regions: readonly { x: number; y: number; width: number; height: number }[]): Promise<boolean> => {
    const message = `Nearly the whole client area will be visible to the model; only the title strip and UIA-protected fields are masked.\nMasked regions (physical px): ${regions.map((region) => `${region.x},${region.y} ${region.width}x${region.height}`).join("; ")}`;
    try {
      if (testDependencies?.humanUI) return await testDependencies.humanUI.confirm({ title: "AppPilot content surface disclosure", message } as never);
      if (typeof ctx?.ui?.confirm !== "function") return false;
      return await ctx.ui.confirm("AppPilot content surface disclosure", message);
    } catch { return false; }
  };
  /** Re-probe the attached identity before any effect; substitution clears the grant. */
  const verifyAttached = async (): Promise<boolean> => {
    if (!attachSelection) return true;
    const resolved = await resolveTargetIdentity({ processId: attachSelection.target.processId, windowHandle: attachSelection.target.windowHandle }, targetProbe() ? { probe: targetProbe() } : {});
    if (!resolved.ok) return false;
    return verifyAttachedTarget(attachSelection, {
      processId: resolved.identity.processId, processStartUtcTicks: resolved.identity.processStartTime,
      windowHandle: resolved.identity.windowHandle, appId: attachSelection.target.appId, elevated: attachSelection.target.elevated,
    }).ok;
  };
  const getRuntime = (ctx: any): AppPilotSessionRuntime => {
    if (!enabled(ctx)) throw new Error("AppPilot is disabled or its user-owned configuration is invalid");
    const host = { sessionManager: ctx.sessionManager, cwd: ctx.cwd, ...(testDependencies?.evidenceDirectory ? { evidenceDirectory: testDependencies.evidenceDirectory } : {}), ...(testDependencies ? {} : { journalDirectory: path.join(getAgentDir(), "runtime", "app-pilot", "journal"), ...(process.platform === "win32" && existsSync(JOURNAL_HOST_PATH) ? { journalHostPath: JOURNAL_HOST_PATH } : {}), journalQualification: readJournalQualification({ agentDir: getAgentDir(), artifactRoot: EXTENSION_ROOT }) }), get model() { return ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined; } } as RuntimeHost;
    if (!runtime?.isCurrent()) {
      retire();
      if (!(testDependencies?.humanUI?.hasUI ?? ctx.hasUI)) throw new Error("interactive AppPilot authorization UI is unavailable");
      const config = currentConfig(ctx);
      if (!config?.value.enabled) throw new Error("AppPilot is disabled or its user-owned configuration is invalid");
      runtime = new AppPilotSessionRuntime(host, async (prompt) => testDependencies?.humanUI ? testDependencies.humanUI.confirm(prompt) : !!ctx.hasUI && ctx.ui.confirm(prompt.title, prompt.message, { timeout: 60_000, signal: ctx.signal }), resolveHostLiveRoleCeiling(() => ctx.sessionManager?.getSessionId?.()), undefined, config.value);
    }
    return runtime;
  };
  const refreshProvenance = (ctx?: any, force = false) => {
    if (!ctx?.sessionManager) return;
    const sessionId = ctx.sessionManager.getSessionId();
    if (!force && provenanceSessionId === sessionId) return;
    provenance.restore(ctx.sessionManager.getEntries()); provenanceSessionId = sessionId;
  };
  /** Bounded, passive read used only when a human-approved plan target needs its image digest. */
  const executableDigestFor = async (executable: string): Promise<string | undefined> => {
    if (testDependencies?.executableDigest) return testDependencies.executableDigest;
    try {
      const info = await stat(executable);
      if (!info.isFile() || info.size < 1 || info.size > MAX_EXECUTABLE_DIGEST_BYTES) return undefined;
      return createHash("sha256").update(await readFile(executable)).digest("hex");
    } catch { return undefined; }
  };
  /** Adopt a one-use host handoff grant for this child session, if one exists. */
  const adoptHostChildGrant = async (ctx: any): Promise<boolean> => {
    const sessionId = typeof ctx.sessionManager?.getSessionId === "function" ? String(ctx.sessionManager.getSessionId()) : undefined;
    if (!sessionId) return false;
    const read = readHostChildGrant(sessionId);
    if (!read.ok) return false;
    const entry = read.entry;
    const model = ctx.model;
    if (!model || model.provider !== entry.destination.provider || model.id !== entry.destination.model) return false;
    // Consume before minting: a handoff binding is never reused, even on failure.
    if (!consumeHostChildGrant(entry)) return false;
    try {
      const owner = getRuntime(ctx);
      const adopted = await owner.adoptHostGrant({
        parentScope: entry.parentScope as never,
        destination: entry.destination,
        expiresAt: entry.expiresAt,
        approval: entry.approval,
      });
      if (!adopted.granted || !adopted.handle) return false;
      grant = { handle: adopted.handle, scope: entry.parentScope as never };
      grantSource = "host-handoff";
      task?.stop("new host handoff grant; previous plan revoked");
      task = undefined;
      taskKey = undefined;
      return true;
    } catch {
      return false;
    }
  };
  /** Lazily construct the shared task service over the current human-approved target and route. */
  const getTask = async (ctx: any): Promise<{ task: AppPilotStandaloneTaskService } | { error: string; message: string }> => {
    if (!enabled(ctx)) return { error: "APP_PILOT_DISABLED", message: "AppPilot is disabled or its user-owned configuration is invalid" };
    if (!grant) await adoptHostChildGrant(ctx);
    if (!grant) return { error: "TARGET_NOT_APPROVED", message: "no human-approved target/scope exists; confirm an exact target first with /app-pilot authorize" };
    const owner = getRuntime(ctx);
    const executableDigest = await executableDigestFor(grant.scope.executable);
    if (!executableDigest) return { error: "TARGET_DIGEST_UNVERIFIED", message: "the approved executable image digest could not be verified; no plan can bind this target" };
    const config = currentConfig(ctx);
    if (!config?.value.enabled || !ctx.model) return { error: "APP_PILOT_DISABLED", message: "AppPilot configuration or the active model is unavailable" };
    const target = Object.freeze({ appId: grant.scope.appId, targetId: grant.scope.appId, executable: grant.scope.executable, processId: grant.scope.processId, processStartTime: String(grant.scope.processStartTime) });
    const facts = {
      identity: owner.identity,
      branchId: (ctx.sessionManager?.getBranchId?.() as string | null | undefined) ?? null,
      generation: owner.generation,
      config: { contractVersion: APP_PILOT_CONTRACT_VERSION, enabled: config.value.enabled, maxActionsPerSession: config.value.maxActionsPerSession, evidenceRetentionDays: config.value.evidenceRetentionDays, evidenceMaxMiB: config.value.evidenceMaxMiB },
      beta: { mode: config.value.mode, approval: config.value.approval, sessionMinutes: config.value.beta.sessionMinutes, sessionActions: config.value.beta.sessionActions },
      role: "standalone",
      destination: { provider: ctx.model.provider, model: ctx.model.id, origin: null },
      target: () => Object.freeze({ target, executableDigest }),
    } as const;
    const key = JSON.stringify([owner.identity, target, executableDigest, facts.destination, facts.branchId, owner.generation]);
    if (!task || taskKey !== key) {
      task?.stop("task binding changed");
      task = new AppPilotStandaloneTaskService(facts, async (prompt) => testDependencies?.humanUI ? testDependencies.humanUI.confirm(prompt as never) : !!ctx.hasUI && ctx.ui.confirm(prompt.title, prompt.message, { timeout: 60_000, signal: ctx.signal }));
      taskKey = key;
    }
    return { task };
  };
  /** Passive platform/asset/route evidence; reads descriptors only, never starts a helper. */
  const passiveDiagnostics = (ctx: any): AppPilotStandaloneDiagnosticsInput => {
    const descriptor = runtime?.backendDescriptor();
    const platform = { os: process.platform, arch: process.arch, supported: descriptor?.available === true, detail: descriptor ? `${descriptor.platform}/${descriptor.arch} ${descriptor.code} protocol=${String(descriptor.protocol)}` : "no backend session resolved" };
    const assets = { present: !!descriptor?.assets, verified: descriptor?.available === true && !!descriptor?.assets, helper: descriptor?.assets?.helper ?? null, detail: descriptor?.assets ? `bundle=${descriptor.assets.bundle}` : "no verified native asset bundle was resolved" };
    const route = { provider: ctx?.model?.provider ?? "", model: ctx?.model?.id ?? "", origin: null as string | null, verified: !!runtime?.isCurrentFor(ctx?.model?.provider ?? "", ctx?.model?.id ?? "") && task?.routeBoundary(ctx?.model?.provider ?? "", ctx?.model?.id ?? "", null).ok === true, detail: "provider/model/origin must equal the approved plan destination" };
    const lifecycle = runtime?.lifecycleStatus();
    const journal = runtime?.journalStatus();
    const journalDetail = (j: Readonly<{ supplied: boolean; port: string; qualified: boolean; blocker: string | null }>): string => {
      if (j.qualified) return `journal port ${j.port} is qualified; the store is still re-checked at admission`;
      if (j.supplied) return `journal port ${j.port} is not qualified; native capture/input remain blocked (${j.blocker})`;
      return "no execution journal was supplied to this runtime; native capture/input remain blocked";
    };
    const journalInput = journal
      ? { supplied: journal.supplied, port: journal.port, qualified: journal.qualified, blocker: journal.blocker, detail: journalDetail(journal) }
      : { supplied: false, port: "none" as const, qualified: false, blocker: "JOURNAL_NOT_SUPPLIED", detail: "no AppPilot runtime/journal was resolved; native capture/input remain blocked" };
    let cleanup: { state: "clean" | "pending" | "uncertain"; detail: string } | undefined;
    if (lifecycle) {
      let state: "clean" | "pending" | "uncertain" = "pending";
      if (lifecycle.ownershipUncertain) state = "uncertain";
      else if (lifecycle.phase === "clean") state = "clean";
      cleanup = { state, detail: `lifecycle=${lifecycle.phase} pendingOperations=${lifecycle.pendingOperations} pendingHooks=${lifecycle.pendingHooks} failures=${lifecycle.failureCount}` };
    }
    return { platform, assets, route, journal: journalInput, ...(cleanup ? { cleanup } : undefined), ...(testDependencies?.diagnostics ?? {}) };
  };
  const taskText = (payload: unknown, code: string) => textResult(typeof payload === "string" ? payload : JSON.stringify(payload, null, 2), { code });
  /** Diagnostics remain available before any plan exists; they never take a grant or prompt. */
  const passiveSnapshot = (ctx: any) => {
    const input = passiveDiagnostics(ctx);
    const config = currentConfig(ctx)?.value;
    const beta = {
      mode: config?.mode ?? "off",
      approval: config?.approval ?? "per-action",
      sessionMinutes: config?.beta?.sessionMinutes ?? 0,
      sessionActions: config?.beta?.sessionActions ?? 0,
      label: config?.mode === "beta" ? "beta — non-durable" : "off",
      lastRefusal: runtime?.lastRefusalCode() ?? null,
    } as const;
    const snapshot = task?.diagnostics(input) ?? {
      version: 1 as const,
      status: { phase: "idle", reason: "no AppPilot plan has been proposed; no grant exists", planStatus: "none" as const },
      platform: input.platform!, assets: input.assets!, route: input.route!, journal: input.journal!,
      approval: { plan: false, scope: false, revisionPending: false, sensitivePending: [] as const, expiresInMs: null, detail: "no complete human plan/scope approval" },
      cooldown: { active: false, until: null, remainingMs: 0, reason: "" },
      cleanup: input.cleanup ?? { state: "clean" as const, detail: "no attempt has run" },
      actionable: ["approval: propose a plan, then obtain human plan and scope approval"],
    };
    return { ...snapshot, beta };
  };
  pi.on("session_start", (_event, ctx) => { retire(); provenanceSessionId = undefined; refreshProvenance(ctx); });
  pi.on("session_tree", (_event, ctx) => { refreshProvenance(ctx, true); });
  pi.on("session_shutdown", () => { retire(); });
  pi.on("model_select", () => { unpublishHostLiveScope?.(); unpublishHostLiveScope = undefined; grantSource = "standalone"; runtime?.revoke(); grant = undefined; provenance.revoke(); });
  const guardMessages = (messages: any[], ctx: any) => { refreshProvenance(ctx); return provenance.guard(messages, runtime?.identity.taskId ?? "standalone-app-pilot", ctx.sessionManager.getSessionId(), ctx.model?.provider ?? "", ctx.model?.id ?? "", () => !!runtime?.isCurrent()); };
  (pi.on as any)("context", (event: any, ctx: any) => ({ messages: guardMessages(event.messages, ctx) }));
  (pi.on as any)("context_with_system", (event: any, ctx: any) => ({ messages: guardMessages(event.messages, ctx) }));
  (pi.on as any)("before_provider_request", (event: any, ctx: any) => { refreshProvenance(ctx); return provenance.guardPayload(event.payload, runtime?.identity.taskId ?? "standalone-app-pilot", ctx.sessionManager.getSessionId(), ctx.model?.provider ?? "", ctx.model?.id ?? "", () => !!runtime?.isCurrent()); });

  const textResult = (text: string, details: unknown = {}) => ({ content: [{ type: "text" as const, text }], details });
  /** One plain next action for the human, derived only from passive facts. */
  const nextActionFor = (ctx: any): string => {
    const config = currentConfig(ctx)?.value;
    if (!config?.enabled) return "enable AppPilot: node scripts/app-pilot-profile-setup.mjs --setup --apply";
    if (config.mode !== "beta") return 'set workflow.appPilot.mode to "beta" in the global settings';
    if (!config.vision) return "configure workflow.appPilot.vision so the model can see a capture";
    const diagnostics = passiveDiagnostics(ctx);
    if (diagnostics.platform?.supported !== true) return "the Windows x64 native backend is unavailable; run node scripts/app-pilot-launch.mjs --check";
    if (diagnostics.assets?.present !== true) return "the packaged native helper is missing; run node scripts/app-pilot-launch.mjs --check";
    if (diagnostics.journal?.supplied !== true) return "the execution journal is not supplied; launch through scripts/app-pilot-launch.mjs";
    if (!attachSelection) return "call app_pilot_select_target to choose the open app window";
    return "describe the task in plain language; AppPilot asks before any action";
  };
  const statusTool = pi.registerTool({ name: "app_pilot_status", label: "AppPilot status", description: "Report trusted AppPilot capability availability and passive plan/approval diagnostics; performs no desktop access.", parameters: Type.Object({}, { additionalProperties: false }), executionMode: "sequential", annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, async execute(_id, _params, _signal, _update, ctx) { const descriptor = createAppPilotProviderDescriptor(); const diagnostics = passiveSnapshot(ctx); const nextAction = nextActionFor(ctx); return textResult(JSON.stringify({ ...descriptor, task: task?.status() ?? null, grantSource, nextAction, diagnostics }, null, 2), { descriptor, diagnostics, grantSource, nextAction }); } });
  void statusTool;
  /** Human-owned target selection. The model can open the picker but never names a pid, path, title or region. */
  pi.registerTool({ name: "app_pilot_select_target", label: "AppPilot select target", description: "Ask the human to choose one running app window and confirm the content area AppPilot may see. The model supplies no pid, path, title, coordinates or region. Requires an interactive session and a configured, credentialed vision broker.", parameters: Type.Object({}, { additionalProperties: false }), executionMode: "sequential", annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }, async execute(_id, _params, _signal, _update, ctx) {
    const blocked = (message: string, code: string) => textResult(`AppPilot select target blocked [${code}]: ${message}`, { status: "blocked", code });
    if (!enabled(ctx)) return blocked("AppPilot is disabled or its configuration is invalid.", "APP_PILOT_DISABLED");
    if (!(testDependencies?.humanUI?.hasUI ?? ctx.hasUI) || typeof (ctx.ui as any)?.select !== "function") return blocked("interactive human target selection is unavailable.", "ATTACH_UI_UNAVAILABLE");
    if (!await visionBrokerReady(ctx)) return blocked("configure workflow.appPilot.vision with a provider credential. A model that advertises image input still never receives pixels.", "VISION_UNCONFIGURED");
    // Build the passive runtime before the inventory so status/assets/journal are real. This mints
    // no grant, starts no helper and performs no desktop access; a refusal is reported as-is.
    try { getRuntime(ctx); } catch (error) { return blocked(error instanceof Error ? error.message : "the AppPilot runtime preflight failed; run scripts/app-pilot-launch.mjs --check.", "APP_PILOT_BACKEND_UNAVAILABLE"); }
    const inventory = await probeLocalTargets(testDependencies?.attachProbe);
    if (!inventory.ok) return blocked(inventory.message, inventory.code);
    const ui: HumanTargetSelectionUI = { async select(prompt, options) {
      const labels = options.map((option) => option.label);
      let choice: unknown;
      try { choice = await (ctx.ui as any).select(`${prompt.title}\n${prompt.message}`, labels); } catch { return undefined; }
      if (typeof choice !== "string") return undefined;
      const index = labels.indexOf(choice);
      return index >= 0 ? options[index]!.id : undefined;
    } };
    const selected = await selectAttachedTarget({ inventory: { list: async () => [...inventory.value] }, ui });
    if (!selected.ok) return blocked(selected.error, selected.code);
    const resolved = await resolveTargetIdentity({ processId: selected.value.target.processId, windowHandle: selected.value.target.windowHandle }, targetProbe() ? { probe: targetProbe() } : {});
    if (!resolved.ok) return blocked(resolved.message, resolved.code);
    const verified = verifyAttachedTarget(selected.value, { processId: resolved.identity.processId, processStartUtcTicks: resolved.identity.processStartTime, windowHandle: resolved.identity.windowHandle, appId: selected.value.target.appId, elevated: selected.value.target.elevated });
    if (!verified.ok) return blocked(verified.error, verified.code);
    const client = await clientRectFor(resolved.identity);
    if (!client.ok) return blocked("the window client area could not be verified; no grant was minted.", client.code);
    const masks = complementRegions(resolved.identity.bounds, client.value);
    if (!masks.ok) return blocked(masks.message, masks.code);
    if (masks.fallback === "title-strip" && !await confirmTitleStripDisclosure(ctx, masks.regions)) return blocked("the human did not confirm the content-surface disclosure; no grant was minted.", "ATTACH_DENIED");
    const scopeResult = buildAuthorizeScope(resolved.identity, { operations: ["observe", "capture", "click", "type"], regions: masks.regions, lifetimeMs: 15 * 60_000 });
    if (!scopeResult.ok) return blocked(scopeResult.message, scopeResult.code);
    attachSelection = selected.value;
    try {
      const owner = getRuntime(ctx);
      const result = await owner.requestHumanGrant(scopeResult.scope as Parameters<ReturnType<typeof getRuntime>["requestHumanGrant"]>[0]);
      if (!result.granted || !result.handle) { attachSelection = undefined; return blocked(`the human did not grant this target (${result.reason}).`, "ATTACH_DENIED"); }
      grant = { handle: result.handle, scope: scopeResult.scope as Grant["scope"] };
      grantSource = "standalone";
      task?.stop("new target selection; previous plan revoked"); task = undefined; taskKey = undefined;
      const approved = owner.approvedScope(result.handle), expiresAt = owner.grantLifetime(result.handle);
      const hostSessionId = typeof ctx.sessionManager?.getSessionId === "function" ? String(ctx.sessionManager.getSessionId()) : undefined;
      if (approved && expiresAt && hostSessionId) { unpublishHostLiveScope?.(); try { unpublishHostLiveScope = publishHostLiveScope({ sessionId: hostSessionId, scope: hostScopeFromConsent(approved), expiresAt, release: async () => { const captured = runtime; retire(); if (captured) await captured.stopAndDrain(); } }); } catch { unpublishHostLiveScope = undefined; } }
      ctx.ui.notify(`AppPilot attached ${selected.value.target.appId}. Only the approved content area is visible to AppPilot; the rest of the window stays masked.`, "info");
      return textResult(JSON.stringify({ status: "selected", appId: selected.value.target.appId, surface: "client-area", operations: ["observe", "capture", "click", "type"], lifetimeMinutes: 15, next: "propose a short plan; AppPilot asks before any action" }, null, 2), { status: "ok", appId: selected.value.target.appId });
    } catch { attachSelection = undefined; return blocked("trusted host identity or confirmation UI is unavailable.", "ATTACH_DENIED"); }
  } });
  // Shared step-5 model guidance is applied on this model surface through the tool guidelines of
  // every plan/step tool; Workflow reads the same exact block from this module namespace.
  pi.registerTool({ name: "app_pilot_plan", label: "AppPilot plan", description: "Seal a bounded AppPilot plan (or an ordered revision), then request the exact human target/scope and plan approval; omit plan with approve:true to approve and resume an already sealed plan without resealing it. A proposal alone grants nothing.", parameters: Type.Object({ plan: Type.Optional(Type.Any()), revision: Type.Optional(Type.Boolean()), approve: Type.Optional(Type.Boolean()) }, { additionalProperties: false }), executionMode: "sequential", promptGuidelines: [APP_PILOT_MODEL_GUIDANCE], annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }, async execute(_id, params: any, _signal, _update, ctx) {
    const obtained = await getTask(ctx); if ("error" in obtained) return taskText(obtained.message, obtained.error);
    // Approve/resume an already sealed plan. No plan is re-sealed, re-proposed or re-approval-replayed;
    // only the missing human decision(s) are requested and the approved plan is resumed.
    if (params.plan === undefined) {
      if (params.approve !== true) return taskText("AppPilot plan refused [PLAN_MISSING]: provide a plan to seal, or approve:true to approve and resume the sealed plan", "PLAN_MISSING");
      if (!obtained.task.plan) return taskText("AppPilot plan refused [PLAN_MISSING]: no sealed plan exists to approve", "PLAN_MISSING");
      const status = obtained.task.status();
      if (status.planStatus !== "approved" && status.planStatus !== "running" && status.planStatus !== "completed") {
        const approvals = obtained.task.report().approvals;
        const kinds: Array<"plan" | "scope" | "revision"> = [];
        if (obtained.task.diagnostics().approval.revisionPending) kinds.push("revision");
        else {
          if (!approvals.includes("scope")) kinds.push("scope");
          if (!approvals.includes("plan")) kinds.push("plan");
        }
        for (const kind of kinds) { const approved = await obtained.task.approve({ kind }); if (!approved.ok) return taskText(`AppPilot plan approval refused [${approved.code}]: ${approved.message}`, approved.code); }
      }
      if (obtained.task.status().phase === "approved") {
        const resumed = obtained.task.startStep();
        if (!resumed.ok) return taskText(`AppPilot plan resume refused [${resumed.code}]: ${resumed.message}`, resumed.code);
      }
      return taskText({ status: obtained.task.status(), report: obtained.task.report(), resumed: obtained.task.status().phase === "running" }, obtained.task.status().phase);
    }
    const sealed = params.revision === true ? obtained.task.revise(params.plan) : obtained.task.propose(params.plan);
    if (!sealed.ok) return taskText(`AppPilot plan refused [${sealed.code}]: ${sealed.message}`, sealed.code);
    if (params.approve === false) return taskText({ status: obtained.task.status(), plan: sealed.value.plan, progress: sealed.value.progress, requiresApproval: true }, "APPROVAL_REQUIRED");
    const kinds: Array<"plan" | "scope" | "revision"> = params.revision === true ? ["revision"] : ["scope", "plan"];
    for (const kind of kinds) { const approved = await obtained.task.approve({ kind }); if (!approved.ok) return taskText(`AppPilot plan approval refused [${approved.code}]: ${approved.message}`, approved.code); }
    return taskText(obtained.task.report(), obtained.task.status().phase);
  } });
  pi.registerTool({ name: "app_pilot_propose", label: "AppPilot effect proposal", description: "Propose one effect inside the active approved step. A sensitive input/disclosure effect requires an exact one-use human confirmation; native input must include the concrete text/coordinates/chord arguments so the exactAction can bind them. This never dispatches a native effect.", parameters: Type.Object({ effect: Type.Union([Type.Literal("status"), Type.Literal("safe-control"), Type.Literal("capture"), Type.Literal("native-action")]), operation: Type.String({ minLength: 1, maxLength: 64 }), stepId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })), exactAction: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })), ...NATIVE_INPUT_ARGUMENTS }, { additionalProperties: false }), executionMode: "sequential", promptGuidelines: [APP_PILOT_MODEL_GUIDANCE], annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }, async execute(_id, params: any, _signal, _update, ctx) {
    const obtained = await getTask(ctx); if ("error" in obtained) return taskText(obtained.message, obtained.error);
    const pendingInput = params.effect === "native-action" || params.effect === "safe-control" ? nativeInputIntent(params) : undefined;
    // The host derives the canonical one-use action from the concrete arguments; the model
    // never has to compute the SHA-256. A model-supplied value is still checked for equality.
    const stepId = params.stepId ?? obtained.task.progress?.activeStepId;
    const hostExactAction = pendingInput && stepId ? obtained.task.canonicalAction({ effect: params.effect, operation: params.operation, stepId, input: pendingInput }) : undefined;
    const exactAction = params.exactAction ?? hostExactAction;
    if (pendingInput && !exactAction) return taskText("AppPilot effect refused [APPROVAL_ACTION_REQUIRED]: the concrete input arguments do not match an approved step", "APPROVAL_ACTION_REQUIRED");
    const proposed = await obtained.task.proposeEffect({ effect: params.effect, operation: params.operation, ...(params.stepId ? { stepId: params.stepId } : {}), ...(exactAction ? { exactAction } : {}), ...(pendingInput ? { input: pendingInput } : {}) });
    if (!proposed.ok) return taskText(`AppPilot effect refused [${proposed.code}]: ${proposed.message}`, proposed.code);
    return taskText({ status: "proposed", receipt: proposed.value.receipt }, "EFFECT_PROPOSED");
  } });
  pi.registerTool({ name: "app_pilot_step", label: "AppPilot step", description: "Begin the approved next step or complete the active step only with a verified postcondition. The host owns advancement; a refusal or unknown postcondition is not completion.", parameters: Type.Object({ action: Type.Union([Type.Literal("start"), Type.Literal("complete")]), stepId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })) }, { additionalProperties: false }), executionMode: "sequential", promptGuidelines: [APP_PILOT_MODEL_GUIDANCE], annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }, async execute(_id, params: any, _signal, _update, ctx) {
    const obtained = await getTask(ctx); if ("error" in obtained) return taskText(obtained.message, obtained.error);
    const result = params.action === "complete"
      ? obtained.task.completeStep(params.stepId)
      : obtained.task.startStep(params.stepId);
    if (!result.ok) return taskText(`AppPilot step refused [${result.code}]: ${result.message}`, result.code);
    return taskText({ status: obtained.task.status(), progress: result.value }, obtained.task.status().phase);
  } });
  pi.registerTool({ name: "app_pilot_report", label: "AppPilot report", description: "Report bounded plan progress, remaining steps, receipts, approval state and passive diagnostics. Never claims a refused or uncertain effect as completion.", parameters: Type.Object({}, { additionalProperties: false }), executionMode: "sequential", promptGuidelines: [APP_PILOT_MODEL_GUIDANCE], annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, async execute(_id, _params, _signal, _update, ctx) { return taskText({ report: task?.report() ?? null, grantSource, diagnostics: passiveSnapshot(ctx) }, task?.status().phase ?? "idle"); } });
  pi.registerTool({ name: "app_pilot_stop", label: "AppPilot emergency stop", description: "Emergency human/model-independent stop: revoke the active plan/approval and request runtime cleanup. No approval dialog and no replay.", parameters: Type.Object({}, { additionalProperties: false }), executionMode: "sequential", annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }, async execute(_id, _params, _signal, _update, ctx) { const stopped = task?.stop("emergency stop tool") ?? { stopped: true as const, reason: "no task was active", cleanup: "clean" as const }; unpublishHostLiveScope?.(); unpublishHostLiveScope = undefined; grantSource = "standalone"; runtime?.revoke(); grant = undefined; provenance.revoke(); ctx?.ui?.notify?.("AppPilot stopped: plan authority revoked and runtime cleanup requested; no replay.", "warning"); return taskText(stopped, "STOPPED"); } });
  pi.registerTool({ name: "app_pilot_apps", label: "AppPilot approved targets", description: "List only the currently human-authorized target scope. This is not OS-observed application discovery.", parameters: Type.Object({}, { additionalProperties: false }), executionMode: "sequential", annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, async execute(_id, _params, _signal, _update, ctx) {
    if (!enabled(ctx)) return textResult("AppPilot is disabled or configuration is invalid.", { status: "blocked", code: "APP_PILOT_DISABLED" });
    if (!grant || !runtime?.isCurrent()) return textResult("AppPilot apps unavailable: no current authorized target scope; no applications were scanned.", { status: "unavailable", code: "NO_ACTIVE_TARGET_GRANT" });
    return textResult(JSON.stringify({ source: "human-authorized-scope-not-os-observation", targets: [{ appId: grant.scope.appId, executable: grant.scope.executable, processId: grant.scope.processId, processStartTime: String(grant.scope.processStartTime), data: grant.scope.data, origins: grant.scope.origins, operations: grant.scope.operations, capturePolicy: grant.scope.capturePolicy ? { bounds: grant.scope.capturePolicy.bounds } : null }] }), { status: "ok" });
  } });
  const captureTool = (name: "app_pilot_observe" | "app_pilot_capture") => pi.registerTool({ name, label: name === "app_pilot_observe" ? "AppPilot observe" : "AppPilot capture", description: "Capture the currently authorized target, mask helper-observed protected UIA rectangles before managed storage/provenance/disclosure, and send only sanitized bytes to the currently authorized vision model. Missing or uncertain required privacy metadata blocks capture.", parameters: Type.Object({}, { additionalProperties: false }), executionMode: "sequential", annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }, async execute(_id, _params, signal, _update, ctx) {
      const current = runtime, approved = grant;
      const block = (reason: string, status = "blocked", code = "CAPTURE_BLOCKED") => { current?.logRefusal(code); return textResult(`AppPilot ${name}: ${reason}`, { status, code }); };
      if (!enabled(ctx)) return block("AppPilot is disabled or configuration is invalid; no desktop access was attempted.");
      if (attachSelection && !(await verifyAttached())) { retire(); return block("the attached target identity changed or became unverifiable; reattach explicitly.", "blocked", "REFRESH_REQUIRED"); }
      if (!current || !approved || !current.isCurrent()) return block("no live human grant or runtime.");
      if (!(testDependencies?.humanUI?.hasUI ?? ctx.hasUI) || !ctx.model) return block("interactive UI or active model is unavailable.");
      if (!current.isCurrentFor(ctx.model.provider, ctx.model.id)) return block("active provider/model differs from the human-authorized runtime context.");
      if (!await captureCapable(ctx)) return block("capture needs an image-capable active model or a configured vision broker with credentials; no fallback was attempted.");
      if (signal?.aborted || !current.isCurrent()) return block("request was cancelled or runtime became stale.");
      const scope: any = approved.scope;
      if (!Array.isArray(scope.operations) || !scope.operations.includes("observe") || !scope.operations.includes("capture") || !scope.processStartTime || !Array.isArray(scope.data) || !scope.data.length) return block("grant does not contain a complete scoped observe/capture target.");
      // With an active plan, the shared task service owns step/effect authorization; without a
      // plan this stays the established human-grant path (`legacy: true`).
      let captureReceiptId: string | null = null;
      if (task) {
        const gate = task.gateEffect({ effect: "capture", operation: name === "app_pilot_observe" ? "observe" : "capture" });
        if (!gate.ok) return block(`plan/step authority refused [${gate.code}]: ${gate.message}`, "blocked", gate.code);
        captureReceiptId = gate.value.receipt?.receiptId ?? null;
      }
      try {
        if (signal?.aborted) { retire(); return block("request was cancelled; AppPilot evidence cleanup requested."); }
        ctx.ui?.notify?.("AppPilot: bring the approved window to the front now; waiting up to 10 seconds for it.", "info");
        await current.startNativeHelper(testDependencies?.helperPath ?? HELPER_PATH, testDependencies ? { platform: "win32", arch: "x64", spawnProcess: testDependencies.spawnProcess } : undefined);
        const context = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: scope.origins?.[0], data: scope.data };
        const result = await currentCapabilities(current).observeNative(approved.handle, context, "app-pilot-capture", async (image) => image, signal);
        if (signal?.aborted || !result.allowed || !result.delivered || !current.isCurrent() || runtime !== current || grant !== approved) {
          if (signal?.aborted || !result.allowed) { retire(); }
          return block(result.reason || (signal?.aborted ? "capture was cancelled; AppPilot evidence cleanup requested." : "capture was denied or became stale."), "blocked", result.reason?.startsWith("PRIVACY_COVERAGE_BLOCKED") ? "PRIVACY_COVERAGE_BLOCKED" : "CAPTURE_BLOCKED");
        }
        const image = result.delivered as { mimeType: string; bytes: string; frameId: string; capturedAtUtcTicks: string; width: number; height: number; bounds: unknown };
        if (signal?.aborted || !ctx.model || !current.isCurrentFor(ctx.model.provider, ctx.model.id)) return block("request context changed before disclosure.");
        const evidence = (image as any).evidence;
        if (!evidence || !/^ev_[a-f0-9]{32}$/.test(evidence.captureId) || !/^[a-f0-9]{64}$/.test(evidence.sha256) || !/^[a-f0-9]{64}$/.test(evidence.observedFrameId)) return block("verified redacted evidence storage is unavailable.");
        // Scene identity is the canonical raw-pixel digest computed before redaction; the
        // same representation is recomputed from the fresh pre-dispatch frame.
        const sceneDigest = (image as any).sceneDigest;
        if (typeof sceneDigest !== "string" || !/^[a-f0-9]{64}$/.test(sceneDigest)) return block("the authorized scene identity is unavailable.");
        const imageBounds = image.bounds as { x: number; y: number; width: number; height: number; dpiX: number; dpiY: number } | undefined;
        if (!imageBounds || ![imageBounds.x, imageBounds.y, imageBounds.width, imageBounds.height, imageBounds.dpiX, imageBounds.dpiY].every(Number.isSafeInteger) || imageBounds.width <= 0 || imageBounds.height <= 0) return block("capture geometry is unverifiable.", "unavailable");
        const record = provenance.record(image.bytes, current.identity.taskId, current.identity.sessionId, ctx.model.provider, ctx.model.id, APP_PILOT_EVIDENCE_TERMS, (type, data) => pi.appendEntry(type, data), evidence.captureId);
        if (!current.isCurrent() || runtime !== current || grant !== approved) { provenance.revoke(current.identity.taskId); return block("grant or runtime changed before disclosure."); }
        const view: AppPilotTargetView = Object.freeze({
          viewId: evidence.captureId, surface: "win32-window" as const, surfaceId: String(scope.processId), surfaceGeneration: String(scope.processStartTime),
          stepId: task?.report().plan?.activeStepId ?? "", frameId: sceneDigest, capturedAt: Date.now(), appId: scope.appId, targetId: scope.appId,
          processId: scope.processId, processStartTime: String(scope.processStartTime), origin: scope.origins?.[0] ?? null,
          contentRect: Object.freeze({ x: imageBounds.x, y: imageBounds.y, width: imageBounds.width, height: imageBounds.height }),
          dpiX: imageBounds.dpiX, dpiY: imageBounds.dpiY, containment: "unproven" as const,
        });
        approvedViews.set(evidence.captureId, Object.freeze({ view, runtime: current, grant: approved, createdAt: Date.now() }));
        task?.noteOutcome(captureReceiptId, "delivered", "CAPTURE_DELIVERED");
        // Deliberate removal of the legacy owned-image tool-output path: the redacted pixels live
        // only in the run-scoped evidence store (and, for an enabled lane, the verified guarded
        // vision route's permitted write). A tool result never carries them, so no provider
        // request can receive them through SDK history or a hook fallback.
        return { content: [{ type: "text" as const, text: `Authorized redacted screenshot ${record.captureId}; ${image.width}x${image.height}; ${image.mimeType}. Pixels are retained only in run-scoped redacted evidence and are not projected into tool output. View ${evidence.captureId} is bound to the active plan step; pass it as viewId for one click/type.` }], details: { status: "ok", captureId: record.captureId, viewId: evidence.captureId, sha256: record.sha256, frameId: image.frameId, observedFrameId: evidence.observedFrameId, actionId: evidence.actionId, termsRef: record.termsRef, bounds: image.bounds } };
      } catch (error) { task?.noteOutcome(captureReceiptId, "uncertain", "CAPTURE_UNCERTAIN"); if (runtime === current) retire(); else current.invalidate(); grant = undefined; return block(error instanceof Error && /missing|corrupt|incompatible/.test(error.message) ? "trusted packaged native helper is unavailable." : "trusted native capture is unavailable or uncertain; managed evidence cleanup requested.", "unavailable"); }
    } });
  captureTool("app_pilot_observe"); captureTool("app_pilot_capture");
  pi.registerTool({ name: "app_pilot_input", label: "AppPilot native input", description: "Perform one bounded human-path click or type action on the currently authorized exact target. With an active plan, the concrete arguments must match the approved canonical one-use action and a fresh model-seen viewId from app_pilot_capture/app_pilot_observe.", parameters: Type.Object({ action: Type.Union([Type.Literal("click"), Type.Literal("type")]), viewId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })), ...NATIVE_INPUT_ARGUMENTS }, { additionalProperties: false }), executionMode: "sequential", annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, async execute(_id, params: any, signal, _update, ctx) {
    const current = runtime, approved = grant, scope: any = approved?.scope;
    if (!enabled(ctx)) return textResult("AppPilot input blocked: AppPilot is disabled or configuration is invalid.", { status: "blocked" });
    if (attachSelection && !(await verifyAttached())) { retire(); return textResult("AppPilot input blocked: the attached target identity changed; reattach explicitly.", { status: "blocked", code: "REFRESH_REQUIRED" }); }
    if (!current || !approved || !ctx.hasUI || !ctx.model || !current.isCurrentFor(ctx.model.provider, ctx.model.id)) return textResult("AppPilot input blocked: no current interactive grant.", { status: "blocked" });
    if (signal?.aborted || !scope?.processStartTime || !scope.operations?.includes(params.action)) return textResult("AppPilot input blocked: action is not explicitly authorized or request was cancelled.", { status: "blocked" });
    const intent = nativeInputIntent(params);
    let inputReceiptId: string | null = null;
    let expected: AppPilotNativeInputExpectation | undefined;
    if (task) {
      // Production native input must bind the exact model-seen view to the active approved
      // step; without a fresh view it refuses instead of retargeting whatever is current.
      const entry = typeof params.viewId === "string" ? approvedViews.get(params.viewId) : undefined;
      const now = Date.now();
      if (!entry || entry.runtime !== current || entry.grant !== approved || now - entry.createdAt > APP_PILOT_INPUT_VIEW_AUTHORIZATION_MAX_AGE_MS || entry.view.stepId !== (task.report().plan?.activeStepId ?? "")) {
        return textResult("AppPilot input blocked: no fresh model-seen view for this target; observe/capture again and pass its viewId.", { status: "blocked", code: "REFRESH_REQUIRED" });
      }
      let payload: string;
      try { payload = canonicalWindowsInputPayload(intent); } catch { return textResult("AppPilot input blocked: invalid bounded input proposal.", { status: "blocked", code: "INPUT_PROPOSAL_INVALID" }); }
      const bound = task.bindNativeInput({ view: entry.view, intent, payload, now });
      if (!bound.ok) return textResult(`AppPilot input blocked [${bound.code}]: ${bound.message}`, { status: "blocked", code: bound.code });
      expected = { view: entry.view, policy: APP_PILOT_WINDOWS_INPUT_POLICY, payloadDigest: bound.value.proposal.payloadDigest };
      // The service recomputes the canonical action from these exact arguments and refuses drift.
      const gate = task.gateEffect({ effect: "native-action", operation: params.action, input: intent, exactAction: bound.value.proposal.exactAction });
      if (!gate.ok) return textResult(`AppPilot input blocked by plan/step authority [${gate.code}]: ${gate.message}`, { status: "blocked", code: gate.code });
      inputReceiptId = gate.value.receipt?.receiptId ?? null;
    }
    try {
      ctx.ui?.notify?.("AppPilot: bring the approved window to the front now; waiting up to 10 seconds for it.", "info");
      await current.startNativeHelper(testDependencies?.helperPath ?? HELPER_PATH, testDependencies ? { platform: "win32", arch: "x64", spawnProcess: testDependencies.spawnProcess } : undefined);
      const target = { appId: scope.appId, executable: scope.executable, processId: scope.processId, processStartTime: scope.processStartTime, origin: scope.origins?.[0], data: scope.data };
      const result = await currentCapabilities(current).actNative(approved.handle, target, "app-pilot-input", intent, expected);
      if (inputReceiptId && task && result.allowed && result.delivery === "delivered") { const stepId = task.progress?.activeStepId; if (stepId) task.notePostcondition(inputReceiptId, stepId, result.postcondition ?? "unverified"); }
      if (!result.allowed && result.reason) current.logRefusal(result.reason);
      let inputStatus = "blocked";
      if (result.allowed) inputStatus = "completed";
      else if (result.delivery === "uncertain") inputStatus = "uncertain; do not replay";
      if (inputReceiptId) {
        let outcome: "delivered" | "uncertain" | "blocked" = "blocked";
        if (result.allowed) outcome = "delivered";
        else if (result.delivery === "uncertain") outcome = "uncertain";
        task?.noteOutcome(inputReceiptId, outcome, result.reason);
      }
      let verifiedText = "";
      if (result.allowed && result.postcondition === "verified") verifiedText = " — the host read-back verified the edit.";
      else if (result.allowed && result.postcondition) verifiedText = " — I could not verify the edit; the step was not completed.";
      return textResult(`AppPilot input ${inputStatus}: ${humanReason(result.reason, result.reason)}${verifiedText}`, { ...result });
    } catch { task?.noteOutcome(inputReceiptId, "uncertain", "NATIVE_INPUT_UNCERTAIN"); return textResult("AppPilot input unavailable or uncertain; do not replay.", { status: "unavailable", delivery: "uncertain" }); }
  } });

  pi.registerTool({ name: "app_pilot_describe", label: "AppPilot vision broker", description: "Ask the separately configured vision broker to describe one current redacted capture. Returns bounded untrusted text only; pixels never enter tool output or history.", parameters: Type.Object({ captureId: Type.String({ minLength: 1, maxLength: 64 }), question: Type.Optional(Type.String({ maxLength: 512 })) }, { additionalProperties: false }), executionMode: "sequential", annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true }, async execute(_id, params: any, signal, _update, ctx) {
    const block = (message: string, code = "VISION_BLOCKED") => textResult(`AppPilot describe: ${message}`, { status: "blocked", code });
    if (!enabled(ctx)) return block("AppPilot is disabled or configuration is invalid.");
    const current = runtime, approved = grant, config = currentConfig(ctx);
    if (!current || !approved || !current.isCurrent() || !ctx.model || !current.isCurrentFor(ctx.model.provider, ctx.model.id)) return block("no current interactive grant/runtime.");
    const vision = config?.value.vision;
    if (!vision) return block("no operator-configured vision broker; configure workflow.appPilot.vision in global settings.", "VISION_UNCONFIGURED");
    if (typeof params.question === "string" && params.question.length > 512) return block("the broker question exceeds its bound.", "VISION_QUESTION_INVALID");
    let apiKey: string | undefined;
    try { apiKey = await ctx.modelRegistry.getApiKeyForProvider(vision.provider); } catch { apiKey = undefined; }
    const broker = createVisionBroker({
      config: vision, apiKey, consumed: brokerConsumed,
      capture: async (captureId: string) => {
        const context = { effect: "capture" as const, operation: "capture" as const, appId: approved.scope.appId, executable: approved.scope.executable, processId: approved.scope.processId, processStartTime: approved.scope.processStartTime, origin: approved.scope.origins?.[0], data: approved.scope.data };
        try {
          const evidence = await current.readEvidence(captureId, approved.handle, context);
          const mask = current.privacyMapFor(captureId);
          if (!mask) { evidence.bytes.fill(0); return undefined; }
          // The exact view-bound privacy map is rechecked immediately before provider use.
          if (!current.recheckPrivacyForProviderUse(captureId)) { evidence.bytes.fill(0); return undefined; }
          return Object.freeze({ bytes: evidence.bytes, sha256: evidence.metadata.sha256, frameId: evidence.metadata.frameId, observedFrameId: evidence.metadata.observedFrameId, bounds: evidence.metadata.bounds, privacyMaskTag: mask.maskTag });
        } catch { return undefined; }
      },
      consent: async (request) => {
        if (!(testDependencies?.humanUI?.hasUI ?? ctx.hasUI)) return false;
        const message = `Send this redacted capture to ${request.provider}/${request.model} at ${request.endpoint}? Terms ${request.terms}. Capture ${request.captureId}, frame ${request.frameId}, sha256 ${request.sha256}. Pixels leave AppPilot custody and the provider may retain them.`;
        try { return testDependencies?.humanUI ? await testDependencies.humanUI.confirm({ title: "AppPilot vision broker disclosure", message } as never) : await ctx.ui.confirm("AppPilot vision broker disclosure", message); } catch { return false; }
      },
      authorize: () => current.isCurrent() && runtime === current && grant === approved && approved.scope.operations.includes("capture") && current.recheckPrivacyForProviderUse(params.captureId),
      now: Date.now,
    });
    const result = await broker.describe({ captureId: params.captureId, ...(typeof params.question === "string" ? { question: params.question } : {}), ...(signal ? { signal } : {}) });
    if (!result.ok) return block(result.message, result.code);
    return textResult(result.text, { status: "ok", source: "vision-broker", receipt: result.receipt });
  } });

  pi.registerTool({ name: "app_pilot_evidence", label: "AppPilot evidence", description: "Read one run-local redacted evidence item by opaque capture ID only; requires the current matching grant/provider, and accepts no paths or URLs.", parameters: Type.Object({ captureId: Type.String({ minLength: 1, maxLength: 64 }) }, { additionalProperties: false }), executionMode: "sequential", annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, async execute(_id, params: { captureId: string }, _signal, _update, ctx) {
    if (!enabled(ctx)) return textResult("AppPilot evidence lookup blocked: AppPilot is disabled or configuration is invalid.", { status: "blocked" });
    const current = runtime, approved = grant;
    if (!current || !approved || !current.isCurrent() || !ctx.model || !current.isCurrentFor(ctx.model.provider, ctx.model.id)) return textResult("AppPilot evidence lookup blocked: no current scoped authority.", { status: "blocked" });
    try {
      const context = { effect: "capture" as const, operation: "capture" as const, appId: approved.scope.appId, executable: approved.scope.executable, processId: approved.scope.processId, processStartTime: approved.scope.processStartTime, origin: approved.scope.origins?.[0], data: approved.scope.data };
      const evidence = await current.readEvidence(params.captureId, approved.handle, context);
      if (runtime !== current || grant !== approved || !current.isCurrent()) { evidence.bytes.fill(0); return textResult("AppPilot evidence lookup blocked: runtime changed.", { status: "blocked" }); }
      const record = provenance.provenanceForCapture(evidence.metadata.captureId);
      if (!record || !provenance.authorize(record.sha256, current.identity.taskId, current.identity.sessionId, ctx.model.provider, ctx.model.id, () => current.isCurrent())) { evidence.bytes.fill(0); return textResult("AppPilot evidence lookup blocked: disclosure authority is absent.", { status: "blocked" }); }
      // Metadata-only lookup. The byte buffer is zeroed without being encoded: owned pixels are
      // never returned as tool output content, so no hook or SDK history can forward them.
      evidence.bytes.fill(0);
      return { content: [{ type: "text" as const, text: `Sanitized AppPilot evidence ${evidence.metadata.captureId}; ${evidence.metadata.width}x${evidence.metadata.height}; required protected UIA regions masked. Metadata only: pixels are not projected into provider-visible tool output.` }], details: { status: "ok", metadata: evidence.metadata, termsRef: APP_PILOT_EVIDENCE_TERMS } };
    } catch { return textResult("AppPilot evidence lookup blocked: unknown, expired, tampered, out-of-scope, or unsafe evidence.", { status: "blocked" }); }
  } });

  pi.registerCommand("app-pilot", {
    description: "AppPilot status, authorize, stop, revoke, or evidence controls.",
    handler: async (args, ctx) => {
      const command = args.trim();
      if (command === "revoke" || command === "stop") { retire(); provenance.revoke(); ctx.ui.notify("AppPilot grants revoked and screenshot replay suppressed. Previously sent/persisted transcript or provider copies are not erased; no secure erasure is promised.", "info"); return; }
      if (command === "evidence") { ctx.ui.notify("Use app_pilot_evidence with an opaque capture ID for current-grant-gated redacted metadata only; never use paths or URLs. Owned files have a bounded best-effort lifetime; SDK/renderer session JSONL, host transcript/export/spill and provider copies remain separate and are not erased.", "info"); return; }
      if (command === "journal" || command === "journal status") {
        let store: unknown = null;
        try { store = (await runtime?.journalStoreStatus()) ?? null; } catch { store = null; }
        ctx.ui.notify(JSON.stringify({ status: runtime?.journalStatus() ?? null, store }, null, 2), "info");
        return;
      }
      if (command.startsWith("journal acknowledge ")) {
        const parts = command.slice("journal acknowledge ".length).trim().split(/\s+/u);
        const [run, attempt, ...phrase] = parts;
        const confirmation = phrase.join(" ");
        if (!run || !attempt || !confirmation) { ctx.ui.notify("Usage: /app-pilot journal acknowledge <run> <attempt> ACKNOWLEDGE UNKNOWN <run>/<attempt>", "warning"); return; }
        if (!runtime) { ctx.ui.notify("AppPilot journal acknowledgment refused: no runtime.", "warning"); return; }
        const result = await runtime.acknowledgeUnknownCustody({ run, attempt, confirmation });
        if (!result.acknowledged) { ctx.ui.notify(`AppPilot journal acknowledgment refused (${result.reason}).`, "warning"); return; }
        retire();
        ctx.ui.notify("Custody acknowledged as an unknown outcome; the old attempt stays held and is never replayed. Reattach and obtain a fresh plan/grant before any new action.", "warning");
        return;
      }
      if (command.startsWith("attach ")) {
        if (!enabled(ctx)) { ctx.ui.notify("AppPilot attach denied: disabled or invalid user-owned configuration.", "warning"); return; }
        if (!(testDependencies?.humanUI?.hasUI ?? ctx.hasUI)) { ctx.ui.notify("AppPilot attach denied: interactive human UI is unavailable.", "warning"); return; }
        if (typeof (ctx.ui as any)?.select !== "function") { ctx.ui.notify("AppPilot attach denied: human target selection is unavailable.", "warning"); return; }
        const pid = Number(command.slice("attach ".length).trim());
        if (!Number.isSafeInteger(pid) || pid <= 0) { ctx.ui.notify("Usage: /app-pilot attach <pid> (one running target window).", "warning"); return; }
        const probed = await probeAttachCandidates({ processId: pid }, testDependencies?.attachProbe);
        if (!probed.ok) { ctx.ui.notify(`AppPilot attach refused [${probed.code}]: ${probed.message}`, "warning"); return; }
        const inventory: LocalTargetInventoryPort = { list: async () => [...probed.value] };
        const ui: HumanTargetSelectionUI = { async select(prompt, options) {
          const labels = options.map((option) => option.label);
          let choice: unknown;
          try { choice = await (ctx.ui as any).select(`${prompt.title}\n${prompt.message}`, labels); } catch { return undefined; }
          if (typeof choice !== "string") return undefined;
          const index = labels.indexOf(choice);
          return index >= 0 ? options[index]!.id : undefined;
        } };
        const selected = await selectAttachedTarget({ inventory, ui });
        if (!selected.ok) { ctx.ui.notify(`AppPilot attach refused [${selected.code}]: ${selected.error}`, "warning"); return; }
        const resolved = await resolveTargetIdentity({ processId: pid, windowHandle: selected.value.target.windowHandle }, targetProbe() ? { probe: targetProbe() } : {});
        if (!resolved.ok) { ctx.ui.notify(`AppPilot attach refused [${resolved.code}]: ${resolved.message}`, "warning"); return; }
        const verified = verifyAttachedTarget(selected.value, { processId: resolved.identity.processId, processStartUtcTicks: resolved.identity.processStartTime, windowHandle: resolved.identity.windowHandle, appId: selected.value.target.appId, elevated: selected.value.target.elevated });
        if (!verified.ok) { ctx.ui.notify(`AppPilot attach refused [${verified.code}]: ${verified.error}`, "warning"); return; }
        // Approve only the window's content area; the frame/rest of the window stays masked.
        const client = await clientRectFor(resolved.identity);
        if (!client.ok) { ctx.ui.notify(`AppPilot attach refused [${client.code}]: the window client area could not be verified.`, "warning"); return; }
        const masks = complementRegions(resolved.identity.bounds, client.value);
        if (!masks.ok) { ctx.ui.notify(`AppPilot attach refused [${masks.code}]: ${masks.message}`, "warning"); return; }
        if (masks.fallback === "title-strip" && !await confirmTitleStripDisclosure(ctx, masks.regions)) { ctx.ui.notify("AppPilot attach refused: the human did not confirm the content-surface disclosure; no grant was minted.", "warning"); return; }
        const scopeResult = buildAuthorizeScope(resolved.identity, { operations: ["observe", "capture", "click", "type"], regions: masks.regions });
        if (!scopeResult.ok) { ctx.ui.notify(`AppPilot attach refused [${scopeResult.code}]: ${scopeResult.message}`, "warning"); return; }
        if (!await captureCapable(ctx)) { ctx.ui.notify("AppPilot attach denied: capture needs an image-capable active model or a configured vision broker with credentials.", "warning"); return; }
        attachSelection = selected.value;
        try {
          const owner = getRuntime(ctx);
          const result = await owner.requestHumanGrant(scopeResult.scope as Parameters<ReturnType<typeof getRuntime>["requestHumanGrant"]>[0]);
          if (!result.granted || !result.handle) { attachSelection = undefined; ctx.ui.notify(`AppPilot attach denied (${result.reason}).`, "warning"); return; }
          grant = { handle: result.handle, scope: scopeResult.scope as Grant["scope"] }; grantSource = "standalone";
          task?.stop("new attach grant; previous plan revoked"); task = undefined; taskKey = undefined;
          const approved = owner.approvedScope(result.handle), expiresAt = owner.grantLifetime(result.handle);
          const hostSessionId = typeof ctx.sessionManager?.getSessionId === "function" ? String(ctx.sessionManager.getSessionId()) : undefined;
          if (approved && expiresAt && hostSessionId) { unpublishHostLiveScope?.(); try { unpublishHostLiveScope = publishHostLiveScope({ sessionId: hostSessionId, scope: hostScopeFromConsent(approved), expiresAt, release: async () => { const captured = runtime; retire(); if (captured) await captured.stopAndDrain(); } }); } catch { unpublishHostLiveScope = undefined; } }
          ctx.ui.notify(`Attached ${selected.value.target.appId} pid ${selected.value.target.processId} (${attachSelectionDigest(selected.value).slice(0, 16)}). The helper remains lazy.`, "info");
        } catch { attachSelection = undefined; ctx.ui.notify("AppPilot attach denied: trusted host identity or confirmation UI unavailable.", "warning"); }
        return;
      }

      if (command === "status" || command === "") { const descriptor = createAppPilotProviderDescriptor(); const config = currentConfig(ctx)?.value; const mode = config?.mode === "beta" ? "beta (non-durable)" : "off"; ctx.ui.notify(`AppPilot ${descriptor.version}: mode=${mode}; approval=${config?.approval ?? "per-action"}; session=${config?.beta?.sessionMinutes ?? 0}m/${config?.beta?.sessionActions ?? 0} actions; native helper starts only after an authorized tool call; no startup desktop access.${attachSelection ? ` Attached ${attachSelection.target.appId} (${attachSelectionDigest(attachSelection).slice(0, 16)}).` : " No target attached."}`, "info"); return; }
      if (command.startsWith("authorize ")) {
        if (!enabled(ctx)) { retire(); ctx.ui.notify("AppPilot authorization denied: disabled or invalid user-owned configuration.", "warning"); return; }
        if (!(testDependencies?.humanUI?.hasUI ?? ctx.hasUI)) { ctx.ui.notify("AppPilot authorization denied: interactive human UI is unavailable.", "warning"); return; }
        const proposal = parseConsentProposal(command.slice("authorize ".length));
        if (!proposal) { ctx.ui.notify("AppPilot authorization denied: provide a valid JSON scope proposal. Identity/provider fields are host-derived.", "warning"); return; }
        // The image-model and provider-key preflight is a capture/observe requirement only.
        // Plan-only authoring must work with a text model; the refusals below are unchanged
        // for any scope that includes capture/observe.
        if (proposal.operations.includes("observe") || proposal.operations.includes("capture")) {
          const current = ctx.model;
          if (!current || !Array.isArray(current.input) || !current.input.includes("image")) { ctx.ui.notify("AppPilot authorization denied: the active configured model does not advertise image input; no model/profile fallback is attempted.", "warning"); return; }
          try { if (!await ctx.modelRegistry.getApiKeyForProvider(current.provider)) { ctx.ui.notify("AppPilot authorization denied: active provider authentication is unavailable.", "warning"); return; } } catch { ctx.ui.notify("AppPilot authorization denied: active provider authentication could not be verified.", "warning"); return; }
        }
        try { const owner = getRuntime(ctx); const result = await owner.requestHumanGrant(proposal); if (result.granted && result.handle) { grant = { handle: result.handle, scope: proposal }; grantSource = "standalone"; task?.stop("new human target grant; previous plan revoked"); task = undefined; taskKey = undefined; const approved = owner.approvedScope(result.handle); const expiresAt = owner.grantLifetime(result.handle); const hostSessionId = typeof ctx.sessionManager?.getSessionId === "function" ? String(ctx.sessionManager.getSessionId()) : undefined; if (approved && expiresAt && hostSessionId) { unpublishHostLiveScope?.(); try { unpublishHostLiveScope = publishHostLiveScope({ sessionId: hostSessionId, scope: hostScopeFromConsent(approved), expiresAt, release: async () => { const captured = runtime; retire(); if (captured) await captured.stopAndDrain(); } }); } catch { unpublishHostLiveScope = undefined; } } ctx.ui.notify("Human authorization recorded for target/scope in private in-memory state only. Native helper remains lazy. Legacy effect tools stay guarded by this grant; propose the bounded plan with app_pilot_plan for plan/step authority.", "info"); } else ctx.ui.notify(`AppPilot authorization denied (${result.reason}).`, "warning"); } catch { ctx.ui.notify("AppPilot authorization denied: trusted host identity or confirmation UI unavailable.", "warning"); }
        return;
      }
      ctx.ui.notify("Usage: /app-pilot status|authorize {scope JSON}|stop|revoke|evidence.", "warning");
    },
  });
}

import { createAppPilotNodeCapabilityFactory } from "./runtime.ts";
function currentCapabilities(runtime: AppPilotSessionRuntime) { return createAppPilotNodeCapabilityFactory(runtime); }
export { AppPilotStandaloneTaskService, APP_PILOT_STANDALONE_SERVICE_VERSION, APP_PILOT_STANDALONE_TASK_TOOLS, APP_PILOT_STANDALONE_GUIDANCE, APP_PILOT_UNCERTAIN_COOLDOWN_MS } from "./standalone-task.ts";
export type { AppPilotStandaloneApprovalInput, AppPilotStandaloneDiagnostics, AppPilotStandaloneDiagnosticsInput, AppPilotStandaloneEffectProposal, AppPilotStandaloneHostFacts, AppPilotStandaloneReport, AppPilotStandaloneResult, AppPilotStandaloneTarget, AppPilotStandaloneTaskTool } from "./standalone-task.ts";
export { APP_PILOT_SCREENSHOT_PROVENANCE };
export * from "./contracts.ts";
export { AppPilotConsentAuthority, createAppPilotRoleCeiling, narrowConsentRequest, APP_PILOT_ROLE_CEILING_VERSION } from "./consent.ts";
export type { HumanConsentUI, ConsentRequest, ConsentPrompt, RoleCeilingRequest, LiveRoleCeiling } from "./consent.ts";
export { createAppPilotProviderGate, runGuardedAppPilotEffect } from "./enforcement.ts";
export type { AppPilotLiveContext, EffectCheck } from "./enforcement.ts";
export { APP_PILOT_RUNTIME_VERSION, AppPilotSessionRuntime, createAppPilotNodeCapabilityFactory, createTrustedAppPilotTaskRuntime, discoverTrustedAppPilotAdapter, parseConsentProposal } from "./runtime.ts";
export { APP_PILOT_SCREENSHOT_PROVENANCE as SCREENSHOT_PROVENANCE_TYPE, ScreenshotProvenanceLedger } from "./screenshot-provenance.ts";
export { AppPilotEvidenceStore, DEFAULT_EVIDENCE_POLICY, APP_PILOT_EVIDENCE_TERMS, APP_PILOT_RETENTION_LIMITS, redactAllPixelsToBlack, redactPngRegions, scavengeOwnedEvidenceOrphans } from "./evidence-store.ts";
export { AppPilotExecutionJournal, AppPilotJournalCustody, APP_PILOT_JOURNAL_CONTRACT, APP_PILOT_JOURNAL_SCHEMA, JOURNAL_LIMITS, JOURNAL_RESERVATION_BYTES, JOURNAL_SUPPORTED_TUPLE, JournalError, WIN32_JOURNAL_NATIVE_CONTRACT, createJournalCustody, createNodeJournalNativePort, createWin32JournalNativePort, validateJournalQualification } from "./execution-journal.ts";
export type { JournalAck, JournalAttemptState, JournalBinding, JournalBlockedCode, JournalCustodyBinding, JournalDelivery, JournalDrainInput, JournalIntentInput, JournalIntentReceipt, JournalNativePort, JournalOutcome, JournalQualification, JournalStoreState, JournalTerminalInput } from "./execution-journal.ts";
export type { EvidenceMetadata, EvidenceScope, EvidencePolicy, SafeActionLog } from "./evidence-store.ts";
export { APP_PILOT_PRIVACY_MAP_MAX_AGE_MS, APP_PILOT_PRIVACY_MAP_MAX_LIFETIME_MS, APP_PILOT_PRIVACY_MAP_VERSION, PRIVACY_MAP_FAILURES, createApprovedPrivacyMap, privacyMapAllows, privacyMaskRegions, privacyMaskTag, recheckPrivacyMap } from "./privacy-map.ts";
export type { ApprovedPrivacyMap, HumanPrivacyApproval, NativePrivacyMap, PrivacyBounds, PrivacyMapFailure, PrivacyMapResult, PrivacyRect, PrivacyViewIdentity } from "./privacy-map.ts";
export type { ScreenshotProvenance } from "./screenshot-provenance.ts";
export type { AppPilotGuardedAdapter, AppPilotNodeCapabilityFactory, RuntimeHost } from "./runtime.ts";
// Platform-neutral backend boundary and the Windows implementation behind it.
export { APP_PILOT_ACTION_LIMIT_DEFAULT, APP_PILOT_ACTION_LIMIT_MAX, APP_PILOT_BACKEND_CONTRACT_VERSION, APP_PILOT_BACKEND_EFFECTS, AppPilotBackendError, AppPilotSessionCapabilities, HOSTED_RUNTIME_BACKEND, capabilityForEffect, createUnavailableAppPilotBackend, effectsForCapabilities, isNativeCapability, openBackendSession, platformBackendDescriptor } from "./backend.ts";
export type { AppPilotBackend, AppPilotBackendAssetPlan, AppPilotBackendDescriptor, AppPilotBackendEffect, AppPilotBackendErrorCode, AppPilotBackendMode, AppPilotBackendSession, AppPilotBackendSessionInput, AppPilotCapabilityDecision, AppPilotSessionSnapshot } from "./backend.ts";
export { NATIVE_ASSET_LEGACY_SCHEMA, NATIVE_ASSET_SCHEMA, validateNativeBundle } from "./native-assets.ts";
export { NATIVE_CAPABILITIES, NATIVE_PLATFORM_MESSAGE, NATIVE_PLATFORM_TABLE, WINDOWS_X64_PLATFORM, hasDosMzHeader, isNativeCapability as isNativeCapabilityName, isPe32PlusAmd64, nativeBundleSegments, nativePlatformByKey, selectNativePlatform } from "./native-platforms.ts";
export type { NativeCapability, NativePlatformDescriptor, NativePlatformKey, NativePlatformQuery, NativePlatformRefusalCode, NativePlatformSelection } from "./native-platforms.ts";
export { WINDOWS_BACKEND_MODE, WINDOWS_HUMAN_INPUT_ACTIONS, canonicalWindowsInputPayload, createWindowsAppPilotBackend, createWindowsCleanupGuardian, evaluateWindowsInput, hasWindowsExecutableSignature, resolveWindowsObservedIdentity, stopWindowsCleanupGuardian, validateWindowsLaunchDescriptor, verifyWindowsHelperImage, windowsCaptureBlockReason, windowsFrameId, windowsHelperTransportIdentity, windowsHumanInputAction, windowsNativeHelperPath, windowsNativeTicks } from "./windows-backend.ts";
export type { WindowsAppIdentity, WindowsBackendOptions, WindowsIdentityLookup, WindowsLaunchDescriptor, WindowsObservationProbe, WindowsObservedTarget, WindowsProcessWindowIdentity, WindowsWindowGeometry } from "./windows-backend.ts";
export { HOSTED_RUNTIME_BACKEND_DESCRIPTOR } from "./hosted-runtime.ts";
export { HOST_LIVE_ROLE_CEILING_KEY, HOST_LIVE_ROLE_CEILING_VERSION, readHostLiveRoleCeilingRegistry, resolveHostLiveRoleCeiling } from "./host-role-ceiling.ts";
export type { HostLiveRoleCeilingRegistry, HostLiveRoleCeilingRegistryEntry } from "./host-role-ceiling.ts";
// Row 11 — the human-owned approved launch catalog, its revision interlock and the attach/launch flow.
export { APP_PILOT_LAUNCH_CATALOG_FIELD, APP_PILOT_LAUNCH_CATALOG_MAX_ENTRIES, APP_PILOT_LAUNCH_CATALOG_SOURCES, APP_PILOT_LAUNCH_CATALOG_VERSION, EMPTY_APP_PILOT_LAUNCH_CATALOG, createHumanLaunchCatalogEditor, isCanonicalWindowsLaunchPath, launchApprovalBinding, launchCatalogDigest, launchDescriptorDigest, normalizeWindowsLaunchPath, resolveAppPilotLaunchCatalog, resolveAppPilotLaunchCatalogUpdate, resolveLaunchCatalogEntry, sameLaunchApprovalBinding, verifyLaunchCatalogBinding } from "./launch-catalog.ts";
export type { AppPilotLaunchCatalog, AppPilotLaunchCatalogEntry, AppPilotLaunchCatalogRefusalCode, AppPilotLaunchCatalogSource, AppPilotLaunchSignature, LaunchApprovalBinding, LaunchCatalogResult, LaunchCatalogUpdateInput, LaunchObservedAuthenticode, LaunchObservedIdentity, LaunchVerificationOptions } from "./launch-catalog.ts";
export { APP_PILOT_LAUNCH_REVISION_MAX_GENERATION, APP_PILOT_LAUNCH_REVISION_VERSION, AppPilotLaunchRevisionInterlock, LaunchApprovalLedger, createLaunchRevisionPin, launchRevisionDigest } from "./launch-interlock.ts";
export type { LaunchBoundSession, LaunchRevisionActivation, LaunchRevisionAttempt, LaunchRevisionFileSystem, LaunchRevisionInterlockOptions, LaunchRevisionOperations, LaunchRevisionPin, LaunchRevisionRefusalCode, LaunchRevisionResult } from "./launch-interlock.ts";
export { UNAVAILABLE_LAUNCH_IDENTITY_GUARD, UNAVAILABLE_LAUNCH_PROCESS_PORT, attachSelectionDigest, launchApprovalLive, launchApprovedCatalogEntry, normalizeLaunchExecutable, requestLaunchApproval, selectAttachedTarget, stopOwnedLaunch, verifyAttachedTarget } from "./launch-flow.ts";
export type { AttachSelection, BoundedLaunchReceipt, BoundedLocalTarget, HumanTargetSelectionUI, LaunchApprovalUI, LaunchFlowRefusalCode, LaunchFlowResult, LaunchIdentityGuard, LaunchOutcome, LaunchProcessInspection, LaunchProcessPort, LaunchWindowRecord, LocalTargetInventoryPort } from "./launch-flow.ts";
// Row 12 — input binding to the approved step/model-seen view and the pinned Edge Stable target probe.
export { APP_PILOT_INPUT_BINDING_VERSION, APP_PILOT_INPUT_MAX_PAYLOAD_BYTES, APP_PILOT_INPUT_PROPOSAL_MAX_AGE_MS, APP_PILOT_INPUT_SURFACES, APP_PILOT_INPUT_VIEW_MAX_AGE_MS, AppPilotInputBinding, bindInputToApprovedStep, inputExactAction, recheckInputDelivery, validateInputIntent } from "./input-binding.ts";
export type { AppPilotInputBindingCode, AppPilotInputBindingPolicy, AppPilotInputBindingRefusal, AppPilotInputDeliveryOutcome, AppPilotInputDeliveryPorts, AppPilotInputDeliveryProbe, AppPilotInputProposal, AppPilotInputProposalResult, AppPilotInputRecheckExpectation, AppPilotInputSurface, AppPilotNativeDelivery, AppPilotPostconditionState, AppPilotTargetView } from "./input-binding.ts";
export { APP_PILOT_EDGE_TARGET_VERSION, EDGE_CONTAINMENT, EDGE_CONTAINMENT_STATUS, EDGE_STABLE_CHANNEL, EDGE_STABLE_EXECUTABLES, EDGE_STABLE_PRODUCT, EDGE_STABLE_SIGNER, buildIsolatedEdgeLaunchPlan, compareEdgeTargetDrift, createEdgeOriginPolicy, createWindowsEdgeTargetProbe, edgeSnapshotToInputView, parseLoopbackErpOrigin, readEdgeTargetSnapshot, verifyPinnedEdgeStable } from "./edge-target.ts";
export type { EdgeLaunchPlan, EdgeOriginPolicy, EdgeStableIdentity, EdgeTargetCode, EdgeTargetProbe, EdgeTargetProbePorts, EdgeTargetProbeStatus, EdgeTargetRefusal, EdgeTargetSnapshot, EdgeWindowObserver, TrustedChromeReader, TrustedChromeReading, VerifiedEdgeWindow, VerifiedEdgeWindowState } from "./edge-target.ts";
