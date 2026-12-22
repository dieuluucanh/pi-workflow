import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { AppPilotConsentAuthority, createAppPilotRoleCeiling, narrowChildConsentRequest, type ConfirmedGrantApproval, type ConsentPrompt, type ConsentRequest, type ConsentScope, type HumanCapturePolicy, type LiveRoleCeiling } from "./consent.ts";
import { createAppPilotProviderGate, runGuardedAppPilotEffect, type AppPilotIdentityKind, type AppPilotLiveContext } from "./enforcement.ts";
import { APP_PILOT_CONTRACT_VERSION, type AppPilotTaskIdentity } from "./contracts.ts";
import { AppPilotClient, NativeInputNotDispatched, markStartupFailure, type HelperOptions } from "./protocol.ts";
import { decodeDiscovery, decodeCapture, decodeInputFrameProbe, NATIVE_PRIVACY_COVERAGE, type ExactObservedTarget, type Response as NativeWireResponse } from "./native-wire.ts";
import { randomBytes } from "node:crypto";
import type { NativeGrantWire } from "./native-grant-wire.ts";
import type { InputIntent } from "./input.ts";
import { APP_PILOT_INPUT_SURFACE_WIN32, recheckInputDelivery, type AppPilotInputBindingPolicy, type AppPilotTargetView } from "./input-binding.ts";
import { AppPilotEvidenceStore, canonicalSceneDigest, redactPngRegions, type EvidenceMetadata, type SafeActionLog } from "./evidence-store.ts";
import { APP_PILOT_PRIVACY_MAP_MAX_LIFETIME_MS, createApprovedPrivacyMap, privacyMapAllows, privacyMaskRegions, recheckPrivacyMap, type ApprovedPrivacyMap, type HumanPrivacyApproval, type NativePrivacyMap, type PrivacyViewIdentity } from "./privacy-map.ts";
import { APP_PILOT_ACTION_LIMIT_DEFAULT, AppPilotBackendError, type AppPilotBackend, type AppPilotBackendSession } from "./backend.ts";
import { canonicalWindowsInputPayload, canonicalWireApp, canonicalWireIdentity, createWindowsAppPilotBackend, evaluateWindowsInput, windowsHelperTransportIdentity, windowsHumanInputAction, windowsNativeTicks, windowsTicksToEpochMs } from "./windows-backend.ts";
import type { AppPilotConfigValues } from "./config.ts";
import { DEFAULT_EVIDENCE_POLICY } from "./evidence-store.ts";
import { AppPilotTaskLifecycle, type LifecycleHost, type LifecycleStage, type TaskCustodyOutcome } from "./task-lifecycle.ts";
import { AppPilotExecutionJournal, createJournalCustody, createWin32JournalNativePort, openAppPilotExecutionJournal, type AppPilotJournalCustody, type JournalNativePort } from "./execution-journal.ts";
import { AppPilotSupportTrace, SupportDiagnosticsStore, type SupportTraceEventInput, type SupportTraceReport } from "./support-trace.ts";
import { ExecutionRouteAuthority, ExecutionRouteRefusal, type Decision as ExecutionRouteDecision, type ExecutionRouteLedger, type Need as ExecutionRouteNeed, type RouteFacts as ExecutionRouteFacts, type RouteMode, type Semantics as ExecutionRouteSemantics } from "./execution-route.ts";
import { localRouteForOperation, routeModeForSemantics } from "./local-route-mapping.ts";
import { FOREGROUND_INPUT_OPERATIONS, FOREGROUND_TAKEOVER_DEFAULT_MAX_ACTIONS, FOREGROUND_TAKEOVER_MAX_DURATION_MS, foregroundLeaseLive, foregroundTakeoverMessage, foregroundTakeoverPromptTitle, type ForegroundTakeoverScope } from "./foreground-lease.ts";
import { createProductionRouteAuthority, createRuntimeLocalRouteSupport, routeTargetRef, type LocalRouteSupportDiagnostics, type RouteQualificationDiagnostics } from "./route-qualification.ts";
import { LocalSemanticWorkerPort, createLocalSemanticWorkerPort, LocalUiaBackend, type LocalSemanticObservation, type LocalUiaExecutionPort, type LocalUiaResult } from "./local-uia-backend.ts";
import { targetIdentityOf, type LocalSemanticTarget } from "./local-protocol.ts";
import { TargetReservation, createUnavailableReservationDriver, type ReservationDriver, type ReservationGrant, type ReservationState, type ReservationTarget, type ReservationDescriptor } from "./target-reservation.ts";

/** The signed wire identity is the host-observed packaged id or the classic path. */
function wireAppFor(context: AppPilotLiveContext): { ok: true; app: string } | { ok: false; reason: string } {
  if (context.identityKind !== "packaged") return canonicalWireApp(context.executable);
  return canonicalWireIdentity({ kind: "packaged", lookupAvailable: true, ...(context.packageFullName ? { packageFullName: context.packageFullName } : {}), ...(context.packageFamily ? { packageFamily: context.packageFamily } : {}), ...(context.applicationUserModelId ? { applicationUserModelId: context.applicationUserModelId } : {}), ...(context.packagePublisher ? { packagePublisher: context.packagePublisher } : {}) });
}

/** The runtime seam is the public contract itself, not a second adapter version axis. */
export const APP_PILOT_RUNTIME_VERSION = APP_PILOT_CONTRACT_VERSION;
export type RuntimeHost = {
  sessionManager: { getSessionId(): string; getCwd(): string; getBranchId?(): string | null; getRuntimeEpoch?(): string | number };
  cwd: string;
  model?: { provider: string; id: string };
  /** Trusted host/test-owned storage base; never accepted through tool arguments. */
  evidenceDirectory?: string;
  /** Protected journal root supplied by the extension host only (<agentDir>/runtime/app-pilot/journal). */
  journalDirectory?: string;
  /** Native Win32 publication/lock provider. Absent => unqualified, and native effects stay blocked. */
  journalNativePort?: JournalNativePort;
  /** Packaged Win32 journal host executable; used only when no explicit port is supplied. */
  journalHostPath?: string;
  /** Externally proved publication/lock qualification. Never self-issued by the runtime. */
  journalQualification?: unknown;
  /** Host-owned opt-in local support trace; never model-visible. */
  supportTrace?: AppPilotSupportTrace;
  /** Optional bounded build identity recorded by the opt-in support trace. */
  buildId?: string;
  /** Host-owned strict execution-route authority. Absent => production default denies native dispatch. */
  executionRoute?: ExecutionRouteAuthority | ((generation: string) => ExecutionRouteAuthority);
  /** Host-owned isolated worker route authority (approved-worker place). Absent => worker requests refuse. */
  workerExecutionRoute?: ExecutionRouteAuthority | ((generation: string) => ExecutionRouteAuthority);
  /** Verified native asset manifest digest supplied by index.ts after bundle verification. */
  nativeAssetManifestDigest?: string;
  /** Capabilities returned by validateNativeBundle for the verified bundle; absent uses the selector descriptor. */
  nativeAssetCapabilities?: readonly string[];
  /** Host-supplied route facts (test seam only) merged into the default authority. */
  routeFacts?: Partial<ExecutionRouteFacts>;
  /** Explicit advanced/test ledger; absent => runtime-derived local capabilities from verified native assets. */
  routeLedger?: ExecutionRouteLedger;
  /** Dormant legacy qualification manifest diagnostics; never required by the default local path. */
  routeQualification?: RouteQualificationDiagnostics;
  /** Worker build identity used in route facts (test seam only). */
  workerBuild?: string;
  /** Host-owned reservation driver (cross-process owner, native exclusion, watchdog). */
  reservationDriver?: ReservationDriver;
  /** Reservation lifetime in monotonic ms. */
  reservationLifetimeMs?: number;
  /** Injectable monotonic clock for reservation tests. */
  reservationNow?: () => number;
  /** Injectable wall clock for deterministic lease/approval expiry tests. */
  now?: () => number;
  /** Verified installed helper executable used lazily for a qualified existing-local semantic worker. */
  semanticWorkerExecutable?: string;
  /** Trusted test-host local semantic port seam; never a production config/model/env bypass. */
  localSemanticPort?: LocalUiaExecutionPort | ((options: Readonly<{ executable: string; session: string; environment: string }>) => LocalUiaExecutionPort);
};
type Snapshot = { sessionId: string; cwd: string; model: string; provider: string; branch: string | null; epoch: string; generation: string };
export type AppPilotGuardedAdapter = Readonly<{
  run<T>(context: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle">, handle: NonNullable<AppPilotLiveContext["handle"]>, prepare: () => Promise<T>, act: (prepared: T, sequence: number) => Promise<void>, chunks?: number): Promise<{ allowed: boolean; reason: string }>;
  authorize(context: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle">, handle: NonNullable<AppPilotLiveContext["handle"]>): Promise<{ allowed: boolean; reason: string }>;
}>;

/** Runtime owner is created only by the extension host, never from tool/model identity fields. */
export class AppPilotSessionRuntime {
  readonly generation = randomUUID();
  readonly identity: AppPilotTaskIdentity;
  readonly authority: AppPilotConsentAuthority;
  readonly adapter: AppPilotGuardedAdapter;
  readonly #host: RuntimeHost;
  readonly #now: () => number;
  readonly #confirm: (prompt: ConsentPrompt) => Promise<boolean>;
  readonly #snapshot: Snapshot;
  readonly #handles = new Set<object>();
  #active = true;
  #nativeClient: AppPilotClient | undefined;
  #nativeSequence = 0;
  readonly #backend: AppPilotBackend;
  #capabilities: AppPilotBackendSession | undefined;
  #capabilityRefusal: string | undefined;
  #lifecycle!: AppPilotTaskLifecycle<AppPilotClient>;
  #lifecycleHost: LifecycleHost<AppPilotClient> | undefined;
  /** Journal custody attempt suffix; incremented when a proved pre-dispatch start is retried. */
  #custodyEpoch = 0;
  readonly #journal: AppPilotExecutionJournal | undefined;
  readonly #custody: AppPilotJournalCustody | undefined;
  #helperBinding: { path: string; executable?: string; spawnProcess?: HelperOptions["spawnProcess"]; platform?: HelperOptions["platform"]; arch?: string; cleanupGuardian?: HelperOptions["cleanupGuardian"]; transportIdentity: string } | undefined;
  readonly #evidence: AppPilotEvidenceStore;
  /** View-bound privacy maps for captures that are still live in this exact attempt. */
  readonly #privacyMaps = new Map<string, ApprovedPrivacyMap>();
  /** Construction-time beta policy; host handoff is refused while it is set. */
  readonly #betaEffects: boolean;
  /** Bounded, content-free stage of the most recent startup/effect attempt. */
  #startupStage: LifecycleStage = "preflight";
  /** Finer protocol stage (handshake/guardian/grant-init) for the current attempt. */
  #workerStage: LifecycleStage | undefined;
  /** Stage of the last logged refusal; diagnostics only, never authority. */
  #lastRefusalStage: LifecycleStage | null = null;
  /** Bounded last refusal code kept independently of the evidence store lifetime. */
  #lastRefusal: string | null = null;
  /** Bounded last startup failure facts, kept across a proved retry lifecycle replacement. */
  #lastStartupCode: string | null = null;
  #lastStartupOwnership: "no-spawn" | "closed" | "unproven" | null = null;
  #lastStartupRetryable: boolean | null = null;
  readonly #supportTrace: AppPilotSupportTrace | undefined;
  readonly #diagnosticsStore = new SupportDiagnosticsStore();
  #pendingInvalidationCause: string | undefined;
  readonly #executionRoute: ExecutionRouteAuthority;
  readonly #workerExecutionRoute: ExecutionRouteAuthority | undefined;
  readonly #routeQualification: RouteQualificationDiagnostics;
  readonly #localRouteSupport: LocalRouteSupportDiagnostics;
  #lastRouteMode: RouteMode | undefined;
  #firstRouteRefusal: Readonly<{ operation: string; semantics: string; place: "existing-local" | "approved-worker"; code: string; stage: string; detail?: string }> | undefined;
  #lastRouteRefusal: Readonly<{ operation: string; semantics: string; place: "existing-local" | "approved-worker"; code: string; stage: string; detail?: string }> | undefined;
  readonly #newReservation: () => TargetReservation;
  #reservation: TargetReservation;
  #reservationAcquired = false;
  #reservationReleased = false;
  #localSemanticPort: LocalUiaExecutionPort | undefined;
  #localSemanticBackend: LocalUiaBackend | undefined;
  #localSemanticObservation: Readonly<{ targetIdentity: string; observation: LocalSemanticObservation }> | undefined;

  constructor(host: RuntimeHost, confirm: (prompt: ConsentPrompt) => Promise<boolean>, roleCeiling?: LiveRoleCeiling, trustedTask?: AppPilotTaskIdentity, config?: AppPilotConfigValues, backend?: AppPilotBackend) {
    this.#host = host;
    this.#now = host.now ?? (() => Date.now());
    this.#confirm = confirm;
    this.#betaEffects = config?.mode === "beta" || config?.mode === "local";
    this.#snapshot = snapshot(host, this.generation);
    const identity = trustedTask ?? { rootId: this.generation, taskId: "standalone-app-pilot", attemptId: this.generation, sessionId: this.#snapshot.sessionId, environmentId: environmentId(this.#snapshot.cwd) };
    if (![identity.rootId, identity.taskId, identity.attemptId, identity.sessionId, identity.environmentId].every((value) => typeof value === "string" && value.length > 0 && value.length <= 128) || identity.sessionId !== this.#snapshot.sessionId) throw new TypeError("trusted AppPilot task identity must match the live host session");
    this.identity = Object.freeze({ ...identity });
    const suppliedRoute = typeof host.executionRoute === "function" ? host.executionRoute(this.generation) : host.executionRoute;
    if (suppliedRoute && suppliedRoute.generation !== this.generation) throw new TypeError("execution route authority generation must match the runtime");
    const reservationDriver = host.reservationDriver ?? createUnavailableReservationDriver();
    const runtimeLocalRouteSupport = createRuntimeLocalRouteSupport({
      ...(host.nativeAssetManifestDigest ? { manifestDigest: host.nativeAssetManifestDigest } : {}),
      ...(host.nativeAssetCapabilities ? { capabilities: host.nativeAssetCapabilities } : {}),
      os: `${process.platform}-${process.arch}`,
    });
    this.#localRouteSupport = runtimeLocalRouteSupport.diagnostics;
    this.#executionRoute = suppliedRoute ?? createProductionRouteAuthority({
      generation: this.generation,
      ...(host.nativeAssetManifestDigest ? { manifestDigest: host.nativeAssetManifestDigest } : {}),
      ledger: host.routeLedger ?? runtimeLocalRouteSupport.ledger,
      reservationDriver,
      os: `${process.platform}-${process.arch}`,
      environmentId: this.identity.environmentId,
      liveAuthority: false,
    });
    if (!suppliedRoute && host.routeFacts) this.#executionRoute.updateFacts(host.routeFacts);
    const suppliedWorkerRoute = typeof host.workerExecutionRoute === "function" ? host.workerExecutionRoute(this.generation) : host.workerExecutionRoute;
    if (suppliedWorkerRoute && suppliedWorkerRoute.generation !== this.generation) throw new TypeError("worker execution route authority generation must match the runtime");
    this.#workerExecutionRoute = suppliedWorkerRoute;
    this.#routeQualification = host.routeQualification ?? Object.freeze({ status: "missing" as const, reason: "ROUTE_QUALIFICATION_MISSING", entryCount: 0 });
    this.#newReservation = () => new TargetReservation({
      driver: reservationDriver,
      ...(host.reservationNow ? { now: host.reservationNow } : {}),
      ...(host.reservationLifetimeMs === undefined ? {} : { maxLifetimeMs: host.reservationLifetimeMs }),
    });
    this.#reservation = this.#newReservation();
    const envTrace = process.env.APP_PILOT_SUPPORT_TRACE === "1";
    const buildId = host.buildId && /^[A-Za-z0-9_.:-]{1,128}$/u.test(host.buildId) ? host.buildId : "unreported";
    this.#supportTrace = host.supportTrace ?? (envTrace ? new AppPilotSupportTrace({ enabled: true, runId: identity.taskId, attemptId: identity.attemptId, buildId }) : undefined);
    this.#supportTrace?.record({ category: "lifecycle", kind: "RUNTIME_CREATED", stage: "LIFECYCLE", role: "standalone" });
    // Resolve the platform backend once per session. An absent tuple, architecture or
    // protocol leaves every native effect refused while construction stays lazy: no
    // asset, PATH, process or network work happens here or on import.
    this.#backend = backend ?? createWindowsAppPilotBackend();
    try {
      this.#capabilities = this.#backend.openSession({ sessionId: this.identity.sessionId, generation: this.generation, maxActions: config?.maxActionsPerSession ?? APP_PILOT_ACTION_LIMIT_DEFAULT });
    } catch (error) {
      this.#capabilities = undefined;
      this.#capabilityRefusal = error instanceof AppPilotBackendError ? error.code : "APP_PILOT_BACKEND_UNAVAILABLE";
    }
    const evidencePolicy = config ? { retentionMs: Math.min(DEFAULT_EVIDENCE_POLICY.retentionMs, config.evidenceRetentionDays * 24 * 60 * 60 * 1000), maxBytes: Math.min(DEFAULT_EVIDENCE_POLICY.maxBytes, config.evidenceMaxMiB * 1024 * 1024) } : undefined;
    this.#evidence = new AppPilotEvidenceStore({ owner: this.identity.taskId, sessionId: this.identity.sessionId, attemptId: this.identity.attemptId }, { ...(host.evidenceDirectory ? { baseDirectory: host.evidenceDirectory } : {}), ...(evidencePolicy ? { policy: evidencePolicy } : {}) });
    // Passive until the first native attempt: opening the journal performs no I/O here.
    const journalDirectory = host.journalDirectory ? path.resolve(host.journalDirectory) : undefined;
    const nativePort = host.journalNativePort ?? (host.journalHostPath ? createWin32JournalNativePort({ executable: host.journalHostPath, root: journalDirectory }) : undefined);
    this.#journal = host.journalDirectory ? openAppPilotExecutionJournal({
      root: host.journalDirectory,
      ...(nativePort ? { nativePort } : {}),
      ...(host.journalQualification === undefined ? {} : { qualification: host.journalQualification }),
      betaUnqualifiedEffects: this.#betaEffects,
    }) : undefined;
    this.#custody = this.#journal ? createJournalCustody(this.#journal, () => ({
      run: this.identity.rootId,
      attempt: `${this.identity.attemptId}:${this.#custodyEpoch}`,
      session: this.identity.sessionId,
      task: this.identity.taskId,
      generation: this.generation,
      target: this.#snapshot.cwd,
      route: `${this.#snapshot.provider}/${this.#snapshot.model}`,
      branch: this.#snapshot.branch ?? "",
      descriptor: this.#helperBinding?.transportIdentity ?? "unbound",
    })) : undefined;
    const role = createAppPilotRoleCeiling(roleCeiling ?? (() => true));
    this.authority = new AppPilotConsentAuthority({ confirm }, role, this.#now);
    this.#lifecycleHost = {
      isLive: () => this.#active && sameSnapshot(this.#snapshot, snapshot(this.#host, this.generation)),
      fence: () => { this.#active = false; this.#executionRoute.updateFacts({ liveAuthority: false }); this.#executionRoute.invalidate(); this.authority.revoke(); this.#handles.clear(); this.#privacyMaps.clear(); this.#capabilities?.retire("SESSION_RETIRED"); },
      onStage: (stage) => {
        // Drain reports cleanup, not the failure boundary; keep the attempt stage.
        if (stage === "drain") return;
        this.#startupStage = stage;
        if (stage === "preflight" || stage === "journal-admission" || stage === "operation") this.#workerStage = undefined;
      },
      preflight: async (descriptor) => {
        if (!this.#helperBinding || descriptor.path !== this.#helperBinding.path) throw markStartupFailure(new Error("AppPilot helper binding changed"), "no-spawn");
        this.#helperBinding.executable = this.#helperBinding.spawnProcess ? descriptor.path : (await this.#backend.resolveAssets(descriptor.path)).executable;
      },
      start: (descriptor) => {
        const binding = this.#helperBinding;
        if (!binding || descriptor.path !== binding.path) throw markStartupFailure(new Error("AppPilot helper binding changed"), "no-spawn");
        if (!binding.executable) throw markStartupFailure(new Error("AppPilot helper preflight did not resolve an executable"), "no-spawn");
        return AppPilotClient.start({ executable: binding.executable, sessionId: this.identity.sessionId, ...(binding.spawnProcess ? { spawnProcess: binding.spawnProcess } : {}), ...(binding.platform ? { platform: binding.platform } : {}), ...(binding.arch ? { arch: binding.arch } : {}), ...(binding.cleanupGuardian ? { cleanupGuardian: binding.cleanupGuardian } : {}), onGuardianStop: () => { this.recordGuardianLost("GUARDIAN_LOST"); this.invalidate(); }, onStage: (stage) => { this.#workerStage = stage; this.#startupStage = stage; } });
      },
      initialize: async (client) => {
        await client.initializeGrantChannel(this.identity, this.generation);
        if (!this.#active || !sameSnapshot(this.#snapshot, snapshot(this.#host, this.generation))) throw new Error("AppPilot runtime identity changed during helper startup");
        this.#nativeClient = client;
      },
    };
    this.#lifecycle = this.#newLifecycle();
    // Cancel/release any active local semantic lease before target exclusion is
    // released; then release only target state this reservation owns and verify it.
    this.registerStopHook(async () => {
      const backend = this.#localSemanticBackend;
      if (!backend) return;
      const cancelled = await backend.cancel();
      if (!cancelled.ok) throw new Error(`LOCAL_SEMANTIC_CANCEL_UNCERTAIN:${cancelled.code}`);
      this.#localSemanticObservation = undefined;
    });
    // Registered before any acquisition can take effect: the lifecycle drains the worker
    // first, then releases only target state this reservation owns and verifies it.
    this.registerStopHook(async () => {
      const state = this.#reservation.state();
      if (state === "acquiring" || state === "reserved" || state === "acting" || state === "verifying" || state === "releasing" || state === "uncertain") {
        const released = await this.#reservation.releaseAndVerify("shutdown");
        if (!released.ok) throw new Error(`RESERVATION_RELEASE_UNCERTAIN:${released.code}`);
        this.#reservationReleased = true;
      }
    });
    this.registerStopHook(() => reservationDriver.close?.());
    this.registerStopHook(() => { this.#privacyMaps.clear(); });
    this.registerStopHook(() => this.#evidence.cleanup());
    this.registerStopHook(async () => {
      const port = this.#localSemanticPort;
      this.#localSemanticPort = undefined;
      this.#localSemanticBackend = undefined;
      if (port) await port.close().catch(() => {});
    });
    const gate = createAppPilotProviderGate(this.authority);
    const liveContext = (input: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle">): AppPilotLiveContext => ({ ...input, task: this.identity, provider: this.#host.model?.provider ?? "", model: this.#host.model?.id ?? "" });
    const check = async (input: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle">, handle: NonNullable<AppPilotLiveContext["handle"]>) => {
      if (!this.isCurrent()) return { allowed: false, reason: "STALE_RUNTIME_IDENTITY" };
      return gate({ ...liveContext(input), handle });
    };
    this.adapter = Object.freeze({
      authorize: check,
      run: async <T>(input: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle">, handle: NonNullable<AppPilotLiveContext["handle"]>, prepare: () => Promise<T>, act: (prepared: T, sequence: number) => Promise<void>, chunks = 1) => {
        if (!this.#handles.has(handle)) return { allowed: false, reason: "UNKNOWN_RUNTIME_HANDLE" };
        return this.#lifecycle.runOwned(() => runGuardedAppPilotEffect(() => check(input, handle), liveContext(input), prepare, act, chunks));
      },
    });
  }

  /** Union of automatic protected rectangles and the freshly human-approved app-specific policy.
   *  Every capture is bound to one fresh, human-approved, view-bound privacy map. Missing,
   *  stale, incomplete or unknown coverage fails closed before any durable store write, and
   *  the exact geometry/protected regions/mask are rechecked again at provider use. */
  async prepareRedactedCapture(image: { mimeType: string; bytes: string; frameId: string; capturedAtUtcTicks: string; width: number; height: number; bounds: { x: number; y: number; width: number; height: number; dpiX: number; dpiY: number }; privacyMap?: { version: 1; frameId: string; capturedAtUtcTicks: string; bounds: { x: number; y: number; width: number; height: number; dpiX: number; dpiY: number }; regions: readonly { x: number; y: number; width: number; height: number }[]; coverage?: "uia-only"; uncertainty?: "non-hwnd-overlay-and-custom-canvas-coverage-unknown" } }, observedFrameId: string, actionId?: string, signal?: AbortSignal, policy?: HumanCapturePolicy, view?: PrivacyViewIdentity): Promise<{ image: typeof image & { privacyMapTag: string }; evidence: EvidenceMetadata; privacyMap: ApprovedPrivacyMap; sceneDigest: string; maskedSceneDigest: string }> {
    if (signal?.aborted || !this.isCurrent() || image.mimeType !== "image/png") throw new Error("UNSAFE_CAPTURE_BLOCKED: stale or unsupported capture");
    const map = image.privacyMap;
    if (!map || map.version !== 1 || map.frameId !== image.frameId || map.capturedAtUtcTicks !== image.capturedAtUtcTicks || JSON.stringify(map.bounds) !== JSON.stringify(image.bounds) || !Array.isArray(map.regions)) throw new Error("UNSAFE_CAPTURE_BLOCKED: required native privacy map missing, stale or mismatched");
    if (!policy || policy.coverage !== "human-defined-app-regions" || JSON.stringify(policy.bounds) !== JSON.stringify(image.bounds) || !policy.regions.length) throw new Error("PRIVACY_COVERAGE_BLOCKED: fresh human-defined app-specific mask policy required; UIA does not establish overlay/custom-canvas coverage");
    const now = Date.now();
    const native: NativePrivacyMap = {
      version: 1, frameId: map.frameId, capturedAtUtcTicks: map.capturedAtUtcTicks, bounds: image.bounds,
      regions: map.regions, coverage: map.coverage as NativePrivacyMap["coverage"],
      uncertainty: map.uncertainty as NativePrivacyMap["uncertainty"], observedAt: now,
    };
    const approval: HumanPrivacyApproval = {
      approvalId: `hp_${createHash("sha256").update(JSON.stringify([policy.windowHandle, policy.bounds, policy.regions])).digest("hex").slice(0, 32)}`,
      windowHandle: policy.windowHandle, bounds: policy.bounds, regions: policy.regions,
      coverage: "human-defined-app-regions", approvedAt: now, expiresAt: now + APP_PILOT_PRIVACY_MAP_MAX_LIFETIME_MS,
      ...(view ? { view } : {}),
    };
    const created = createApprovedPrivacyMap({ native, approval, ...(view ? { view } : {}), now });
    if (!created.ok) throw new Error(`UNSAFE_CAPTURE_BLOCKED [${created.code}]: ${created.reason}`);
    // Recheck the freshly bound map right before the durable store write; a mask or geometry
    // change between approval and storage must never be persisted as if it were covered.
    const before = recheckPrivacyMap(created.map, { native, approval, ...(view ? { view } : {}), now });
    if (!before.ok) throw new Error(`UNSAFE_CAPTURE_BLOCKED [${before.code}]: ${before.reason}`);
    const regions = privacyMaskRegions(created.map);
    const original = Buffer.from(image.bytes, "base64");
    // Scene identity is taken from the raw pixels on both sides (capture and pre-dispatch
    // frame). A redacted re-encode is never compared to a raw capture.
    const sceneDigest = canonicalSceneDigest(original, image.width, image.height);
    try {
      const redacted = redactPngRegions(original, image.width, image.height, regions);
      original.fill(0);
      // What the model actually sees is the redacted frame; visible-change verification
      // compares this canonical masked digest, never encoded PNG bytes or raw masked pixels.
      const maskedSceneDigest = canonicalSceneDigest(redacted, image.width, image.height);
      const evidence = await this.#lifecycle.runOwned(() => this.#evidence.putRedacted({ bytes: redacted, width: image.width, height: image.height, frameId: image.frameId, observedFrameId, bounds: image.bounds, regions, actionId }));
      // Cancellation never awaits stop/cleanup from inside a tracked operation (self-deadlock) and never
      // deletes stored evidence before the owning lifecycle has drained its operations.
      if (signal?.aborted) { this.invalidate(); throw new Error("CAPTURE_CANCELLED: runtime retired; evidence cleanup is owned by the lifecycle drain"); }
      this.#privacyMaps.set(evidence.captureId, created.map);
      return { image: { ...image, bytes: redacted.toString("base64"), privacyMapTag: created.map.maskTag }, evidence, privacyMap: created.map, sceneDigest, maskedSceneDigest };
    } finally { original.fill(0); }
  }
  /**
   * Recheck the exact view-bound privacy map immediately before provider use. The caller
   * supplies only live host facts (never captured text/labels/pixels); an absent map, an
   * expired approval or any geometry/region/mask drift returns false. It never throws and
   * never restores authority.
   */
  recheckPrivacyForProviderUse(captureId: string, current: { view?: PrivacyViewIdentity; native?: NativePrivacyMap; approval?: HumanPrivacyApproval } = {}): boolean {
    if (!this.isCurrent()) return false;
    return privacyMapAllows(this.#privacyMaps.get(captureId), current);
  }
  privacyMapFor(captureId: string): ApprovedPrivacyMap | undefined { return this.#privacyMaps.get(captureId); }
  async readEvidence(captureId: string, handle: NonNullable<AppPilotLiveContext["handle"]>, input: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle">): Promise<{ metadata: EvidenceMetadata; bytes: Buffer }> {
    if (!this.isCurrent()) throw new Error("STALE_RUNTIME_IDENTITY");
    const context = { ...input, task: this.identity, provider: this.#host.model?.provider ?? "", model: this.#host.model?.id ?? "", handle };
    const allowed = await this.authority.authorize(handle, context);
    if (!allowed.allowed || !this.isCurrent()) throw new Error(allowed.reason);
    const record = await this.#lifecycle.runOwned(() => this.#evidence.get(captureId, { owner: this.identity.taskId, sessionId: this.identity.sessionId, attemptId: this.identity.attemptId }));
    // Authority or runtime identity may have been revoked while the read was in flight; bytes for a
    // revoked/stale context are zeroed and never returned to the caller.
    const afterRead = await this.authority.authorize(handle, context).catch(() => ({ allowed: false, reason: "AUTHORITY_RECHECK_FAILED" }));
    if (!this.isCurrent() || !afterRead.allowed) {
      record.bytes.fill(0);
      throw new Error("STALE_RUNTIME_IDENTITY");
    }
    return record;
  }
  listEvidence(): EvidenceMetadata[] { return this.#evidence.list({ owner: this.identity.taskId, sessionId: this.identity.sessionId, attemptId: this.identity.attemptId }); }
  /** Bounded, immutable action metadata for this runtime's fixed task/session scope only. */
  listActionEvidence(): readonly SafeActionLog[] {
    if (!this.#active || !this.isCurrent()) throw new Error("STALE_RUNTIME_IDENTITY");
    return Object.freeze(this.#evidence.logs.slice(0, 500).map((row) => Object.freeze({ actionId: row.actionId, frameId: row.frameId, action: row.action, outcome: row.outcome, createdAt: row.createdAt })));
  }
  async logAction(action: string, frameId: string, outcome: "captured" | "blocked" | "failed"): Promise<void> {
    let delivery: "delivered" | "uncertain" | "not-delivered" = "not-delivered";
    if (outcome === "captured") delivery = "delivered";
    else if (outcome === "failed") delivery = "uncertain";
    const safeAction = /^[A-Za-z0-9_.:-]{1,128}$/u.test(action) ? action : undefined;
    this.#supportTrace?.record({ category: "action", kind: "ACTION_LOGGED", stage: "ACTION", ...(safeAction ? { action: safeAction } : {}), handleKind: "frame", handleValue: frameId, delivery });
    await this.#lifecycle.runOwned(() => this.#evidence.logAction(action, frameId, outcome));
  }
  /** Bounded, content-free stage of the last startup/effect attempt for refusal details. */
  startupStage(): LifecycleStage {
    const failure = this.#lifecycle.status().failureStage;
    // Custody/preflight refusals precede the worker and are the most specific fact.
    if (failure === "preflight" || failure === "journal-admission") return failure;
    if (this.#workerStage) return this.#workerStage;
    return failure ?? this.#startupStage;
  }
  /** Bounded refusal code in the existing action log; never content or secrets. */
  logRefusal(code: string, stage?: LifecycleStage): void {
    if (stage) this.#lastRefusalStage = stage;
    const bounded = String(code).replace(/[^A-Za-z0-9_:.-]/gu, "_").slice(0, 64);
    if (!bounded) return;
    this.#lastRefusal = bounded;
    const stageCode = `STAGE_${String(stage ?? this.startupStage()).toUpperCase().replace(/[^A-Z0-9_]/gu, "_").slice(0, 58)}`;
    const traceCode = /^[A-Z][A-Z0-9_]{0,63}$/u.test(bounded.replace(/[^A-Za-z0-9_]/gu, "_")) ? bounded.replace(/[^A-Za-z0-9_]/gu, "_") : "REFUSAL";
    this.#supportTrace?.record({ category: "authority", kind: "REFUSAL_RECORDED", stage: stageCode, code: traceCode, authority: "denied", failed: true });
    if (!this.#active) return;
    // Persist to the existing action log only while the runtime/store is live; the
    // bounded field above keeps the refusal reportable after the store is closed.
    void this.#evidence.logAction(`refusal:${bounded}`, "none", "blocked").catch(() => {});
  }
  /** Last bounded refusal code, readable even after the runtime/store was fenced. */
  lastRefusalCode(): string | null { return this.#lastRefusal; }
  /** Host-only local support diagnostics; never returned from a model-facing tool. */
  supportTraceReport(requiredKinds: readonly string[] = []): SupportTraceReport | undefined { return this.#supportTrace?.report(requiredKinds); }
  /** Record one bounded, redacted support event. Raw text/titles/paths/images/credentials are never accepted by the trace. */
  traceSupport(input: SupportTraceEventInput): void { this.#supportTrace?.record(input); }
  recordGuardianLost(category = "GUARDIAN_LOST"): void {
    const bounded = /^[A-Z][A-Z0-9_]{0,63}$/u.test(category) ? category : "GUARDIAN_LOST";
    this.#pendingInvalidationCause ??= bounded;
    this.#supportTrace?.record({ category: "guardian", kind: "GUARDIAN_LOST", stage: "GUARDIAN", code: bounded, failed: true, workerExit: "lost" });
  }
  /** Human-only local diagnostics export; bounded retention and already-redacted events only. */
  exportSupportDiagnostics(): Readonly<{ schemaVersion: 2; localOnly: true; retainedReports: number; report: SupportTraceReport | null; enabled: boolean }> {
    const report = this.#supportTrace?.report();
    if (report) this.#diagnosticsStore.append(report);
    const exported = this.#diagnosticsStore.exportLast();
    return Object.freeze({ ...exported, enabled: report?.enabled === true });
  }
  /** Last refusal stage even after the runtime was fenced, or null. */
  lastRefusalStage(): LifecycleStage | null { return this.#lastRefusalStage; }
  lastStartupCode(): string | null { return this.#lastStartupCode; }
  lastStartupOwnership(): "no-spawn" | "closed" | "unproven" | null { return this.#lastStartupOwnership; }
  lastStartupRetryable(): boolean | null { return this.#lastStartupRetryable; }
  /** Own the whole composite pipeline as one tracked lifecycle operation, registered before its first await.
   *  A refused registration (already fenced/stopped/not-live) performs no work at all and is reported as a
   *  fail-closed denial instead of a detached rejection; the pipeline body never runs in that case. The
   *  refusal reason is resolved by the caller so that an already-revoked grant keeps its established
   *  grant/lifecycle reason instead of being relabelled as an identity fence. */
  runOwnedForLifecycle<T>(factory: () => Promise<T>, refused: () => T | Promise<T>): Promise<T> {
    return this.#lifecycle.runOwned(factory).catch(async (error: unknown) => {
      const message = error instanceof Error ? error.message : "";
      if (/fenced|no longer live/u.test(message)) return refused();
      throw error;
    });
  }
  /** Established external reason ordering for a call that arrives after retirement: a handle whose grant is
   *  itself dead (revoked, expired, or never issued) keeps the module's existing grant/lifecycle reason
   *  (NO_LIVE_GRANT), while a genuinely new fenced or never-started pipeline with no consultable dead grant
   *  still fails closed as STALE_RUNTIME_IDENTITY. This only reports a reason; it never revives authority. */
  /** Probes a (normally dead) grant only to recover its refusal reason; effect/operation never authorize anything here. */
  async retiredReason(handle: NonNullable<AppPilotLiveContext["handle"]> | undefined, input: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle" | "effect" | "operation"> & Partial<Pick<AppPilotLiveContext, "effect" | "operation">>): Promise<string> {
    if (!handle || typeof handle !== "object") return "STALE_RUNTIME_IDENTITY";
    // The probe reports only NO_LIVE_GRANT vs STALE_RUNTIME_IDENTITY; a live grant can never survive this fence.
    const probe = await this.authority.authorize(handle, { ...input, effect: input.effect ?? "capture", operation: input.operation ?? "capture", task: this.identity, provider: this.#host.model?.provider ?? "", model: this.#host.model?.id ?? "" }).catch(() => undefined);
    return probe && probe.allowed === false && probe.reason === "NO_LIVE_GRANT" ? "NO_LIVE_GRANT" : "STALE_RUNTIME_IDENTITY";
  }

  /** Strict route gate: one closed decision bound to environment, target, operation, semantics, place and generation. */
  #routeDecision(semantics: ExecutionRouteSemantics, operation: string, target?: Readonly<{ appId?: string; processId?: number; processStartTime?: number | string; windowHandle?: string }>, place: "existing-local" | "approved-worker" = "existing-local", environmentId?: string): ExecutionRouteDecision {
    const targetRef = target
      ? routeTargetRef(target)
      : place === "approved-worker"
        ? `worker:${environmentId ?? "unresolved"}:${this.identity.taskId}`
        : `runtime:${this.identity.environmentId}:${this.identity.taskId}`;
    const mapped = place === "existing-local" ? localRouteForOperation(operation) : undefined;
    const need: ExecutionRouteNeed = {
      place,
      operation: mapped?.operation ?? (/^[A-Za-z0-9_.:+-]{1,64}$/u.test(operation) ? operation : "operation"),
      semantics: mapped?.semantics ?? semantics,
      targetRef: /^[A-Za-z0-9_.:+/-]{1,160}$/u.test(targetRef) ? targetRef : "runtime:target",
      environmentId: place === "approved-worker" ? (environmentId ?? this.#workerExecutionRoute?.facts().environmentId ?? "worker:unresolved") : this.identity.environmentId,
      generation: this.generation,
      ...(mapped ? { mode: mapped.mode } : {}),
    };
    const mode = mapped?.mode ?? routeModeForSemantics(semantics);
    this.#lastRouteMode = mode;
    if (place === "approved-worker") {
      if (!this.#workerExecutionRoute) return { allowed: false, code: "WORKER_ENVIRONMENT_UNAVAILABLE", stage: "execution-route", mode };
      return this.#workerExecutionRoute.decide(need);
    }
    return this.#executionRoute.decide(need);
  }
  #recordRouteRefusal(operation: string, semantics: string, place: "existing-local" | "approved-worker", decision: Exclude<ExecutionRouteDecision, { allowed: true }>): void {
    const record = Object.freeze({ operation, semantics, place, code: decision.code, stage: decision.stage, ...(decision.detail === undefined ? {} : { detail: decision.detail }) });
    if (!this.#firstRouteRefusal) this.#firstRouteRefusal = record;
    this.#lastRouteRefusal = record;
  }
  /** Earliest host-observed route refusal in this runtime generation; passive diagnostics only. */
  firstRouteRefusal(): Readonly<{ operation: string; semantics: string; place: "existing-local" | "approved-worker"; code: string; stage: string; detail?: string }> | undefined { return this.#firstRouteRefusal; }
  lastRouteRefusal(): Readonly<{ operation: string; semantics: string; place: "existing-local" | "approved-worker"; code: string; stage: string; detail?: string }> | undefined { return this.#lastRouteRefusal; }
  /** Task-owned reservation: acquisition persists intent before exclusion and is cleaned by stopAndDrain. */
  reservationStatus(): Readonly<{ state: ReservationState; descriptor: ReservationDescriptor | undefined; recovery: ReturnType<TargetReservation["recoveryRecord"]>; lastCode: string | undefined; acquired: boolean; released: boolean }> {
    return Object.freeze({ state: this.#reservation.state(), descriptor: this.#reservation.descriptor(), recovery: this.#reservation.recoveryRecord(), lastCode: this.#reservation.lastCode(), acquired: this.#reservationAcquired, released: this.#reservationReleased });
  }
  /** Acquire one exclusive reservation for this runtime generation; returns a sanitized descriptor. */
  async acquireTargetReservation(grant: ReservationGrant, target: ReservationTarget) {
    if (!this.isCurrent()) return Object.freeze({ ok: false as const, code: "STALE_RUNTIME_IDENTITY", state: this.#reservation.state() });
    if (grant.generation !== this.generation) return Object.freeze({ ok: false as const, code: "RESERVATION_GENERATION_MISMATCH", state: this.#reservation.state() });
    if (grant.environmentId !== this.identity.environmentId) return Object.freeze({ ok: false as const, code: "RESERVATION_ENVIRONMENT_MISMATCH", state: this.#reservation.state() });
    const result = await this.#reservation.acquire(grant, target);
    if (result.ok) {
      this.#reservationAcquired = true;
      this.#reservationReleased = false;
      this.#supportTrace?.record({ category: "reservation", kind: "RESERVATION_RESERVED", stage: "RESERVATION", reservation: "reserved", code: "RESERVATION_RESERVED" });
    } else {
      this.#supportTrace?.record({ category: "reservation", kind: "RESERVATION_REFUSED", stage: "RESERVATION", reservation: result.state, code: result.code, failed: true });
    }
    return result;
  }
  async runReserved(expected: Parameters<TargetReservation["assertCurrent"]>[0], operation: Parameters<TargetReservation["runExclusive"]>[0], options?: Parameters<TargetReservation["runExclusive"]>[1]) {
    const result = await this.#reservation.runExclusive(operation, { ...(options ?? {}), ...(expected ? { expected } : {}) });
    if (result.ok) this.#supportTrace?.record({ category: "reservation", kind: "RESERVATION_ACTION_COMPLETED", stage: "RESERVATION", reservation: this.#reservation.state() });
    else this.#supportTrace?.record({ category: "reservation", kind: "RESERVATION_ACTION_REFUSED", stage: "RESERVATION", reservation: this.#reservation.state(), code: result.code, failed: true });
    return result;
  }
  async releaseTargetReservation(reason: Parameters<TargetReservation["releaseAndVerify"]>[0] = "release") {
    const result = await this.#reservation.releaseAndVerify(reason);
    if (result.ok) this.#reservationReleased = true;
    this.#supportTrace?.record({ category: "reservation", kind: result.ok ? "RESERVATION_RELEASED" : "RESERVATION_RELEASE_UNCERTAIN", stage: "RESERVATION", reservation: this.#reservation.state(), ...(result.ok ? {} : { code: result.code, failed: true }) });
    return result;
  }
  async reconcileTargetReservation(record?: Parameters<TargetReservation["recover"]>[0]) {
    const result = await this.#reservation.recover(record);
    if (result.ok) this.#reservationReleased = true;
    this.#supportTrace?.record({ category: "reservation", kind: result.ok ? "RESERVATION_RECOVERED" : "RESERVATION_RECOVERY_UNCERTAIN", stage: "RESERVATION", reservation: this.#reservation.state(), ...(result.ok ? {} : { code: result.code, failed: true }) });
    return result;
  }
  fenceTargetReservation(reason: Parameters<TargetReservation["fence"]>[0] = "cancel"): void { this.#reservation.fence(reason); }
  reservationInstance(): TargetReservation { return this.#reservation; }

  /** Host-only route inspection used by the registered tools before starting a helper. */
  executionRouteDecision(input: Readonly<{ operation: string; semantics?: ExecutionRouteSemantics; place?: "existing-local" | "approved-worker"; environmentId?: string; target?: Readonly<{ appId?: string; processId?: number; processStartTime?: number | string; windowHandle?: string }> }>): ExecutionRouteDecision {
    const place = input.place ?? "existing-local";
    const decision = this.#routeDecision(input.semantics ?? "inspect", input.operation, input.target, place, input.environmentId);
    if (!decision.allowed) this.#recordRouteRefusal(input.operation, input.semantics ?? "inspect", place, decision);
    return decision;
  }
  /** Passive route probe used by status/selection reporting; never records a refusal as an actual call. */
  peekExecutionRouteDecision(input: Readonly<{ operation: string; semantics?: ExecutionRouteSemantics; place?: "existing-local" | "approved-worker"; environmentId?: string; target?: Readonly<{ appId?: string; processId?: number; processStartTime?: number | string; windowHandle?: string }> }>): ExecutionRouteDecision {
    return this.#routeDecision(input.semantics ?? "inspect", input.operation, input.target, input.place ?? "existing-local", input.environmentId);
  }
  /** Host-internal place-aware route decision for worker dispatch; never exposed as a model capability claim. */
  decideRouteForPlace(input: Readonly<{ place: "existing-local" | "approved-worker"; operation: string; semantics: ExecutionRouteSemantics; targetRef: string; environmentId: string }>): ExecutionRouteDecision {
    const target = input.place === "existing-local" ? undefined : { appId: input.targetRef };
    const decision = this.#routeDecision(input.semantics, input.operation, input.place === "existing-local" ? undefined : target, input.place, input.environmentId);
    if (!decision.allowed) this.#recordRouteRefusal(input.operation, input.semantics, input.place, decision);
    return decision;
  }
  /** Host/tool path may add bounded facts after a target or environment change. */
  updateExecutionRouteFacts(partial: Partial<ExecutionRouteFacts>): void { this.#executionRoute.updateFacts(partial); }
  executionRouteFacts(): ExecutionRouteFacts { return this.#executionRoute.facts(); }
  /** Runtime-derived local capability/route readiness; no manifest or worker setup is involved. */
  localRouteSupportStatus(): LocalRouteSupportDiagnostics { return this.#localRouteSupport; }
  /** Last selected route mode for passive diagnostics; mode changes invalidate prior route handles. */
  lastRouteMode(): RouteMode | undefined { return this.#lastRouteMode; }
  /** Dormant legacy qualification manifest diagnostics; never the default local route gate. */
  routeQualificationStatus(): RouteQualificationDiagnostics { return this.#routeQualification; }
  #routeRefusal(semantics: ExecutionRouteSemantics, operation: string, target?: Readonly<{ appId?: string; processId?: number; processStartTime?: number | string; windowHandle?: string }>, place: "existing-local" | "approved-worker" = "existing-local"): ExecutionRouteDecision {
    const decision = this.#routeDecision(semantics, operation, target, place);
    if (!decision.allowed) {
      this.#recordRouteRefusal(operation, semantics, place, decision);
      this.#supportTrace?.record({ category: "authority", kind: "EXECUTION_ROUTE_REFUSED", stage: "EXECUTION_ROUTE", code: decision.code, authority: "denied", failed: true });
      this.#lastRefusal = decision.code;
      this.#lastRefusalStage = "operation";
    }
    return decision;
  }

  /** One native effect gate; the ledger owns both capability and per-session cap accounting. */
  #capability(capability: string): { allowed: boolean; reason: string } {
    if (!this.#capabilities) return { allowed: false, reason: this.#capabilityRefusal ?? "APP_PILOT_BACKEND_UNAVAILABLE" };
    return this.#capabilities.require(capability);
  }
  /** Settle one admitted effect after the wire sequence advanced; refusals consume nothing. */
  #settle(capability: string): void { this.#capabilities?.consume(capability); }

  /** Frozen platform/backend descriptor for this session; contains no live asset bytes. */
  backendDescriptor() { return this.#backend.describe(); }

  /** Per-session capability/cap accounting snapshot. It never grants authority. */
  capabilitySnapshot() { return this.#capabilities?.snapshot(); }

  /** Passive lifecycle snapshot for actionable diagnostics; never starts or stops anything. */
  lifecycleStatus() { return this.#lifecycle.status(); }

  /**
   * Passive journal qualification/port snapshot for diagnostics. It never opens,
   * scans or writes the store and never grants an effect; qualification remains a
   * host-supplied fact and the store clearance is re-checked at admission.
   */
  journalStatus() {
    if (!this.#journal) return Object.freeze({ supplied: false as const, port: "none" as const, qualified: false, betaEffects: false, hostPrimitives: false, writeThrough: false, noReplace: false, lockFilePersistent: false, ownerAclVerified: false, blocker: "JOURNAL_NOT_SUPPLIED" as const, detail: "no execution journal was supplied to this runtime; native capture/input remain blocked" });
    const described = this.#journal.describe();
    const betaEffects = this.#journal.betaEffectsEnabled;
    const hostPrimitives = described.port !== "portable" && described.writeThrough && described.noReplace && described.lockFilePersistent;
    const betaReady = betaEffects && hostPrimitives;
    const blocker = described.qualified || betaReady ? null : "JOURNAL_NATIVE_EFFECT_BLOCKED_UNQUALIFIED_DURABILITY" as const;
    let detail: string;
    if (described.qualified) detail = `journal port ${described.port} is qualified; the store is still re-checked at admission`;
    else if (betaReady) detail = "beta non-durable; owner ACL is proved at the first native admission";
    else detail = `journal port ${described.port} is not qualified; native capture/input remain blocked (${blocker})`;
    return Object.freeze({ supplied: true as const, ...described, betaEffects, hostPrimitives, blocker, detail });
  }

  /** Human-only custody inspection; never a model tool. */
  async journalStoreStatus() { return this.#journal ? this.#journal.inspect() : undefined; }

  /** Human-only acknowledgment that a held attempt's outcome is unknown. It never settles it or authorizes it. */
  async acknowledgeUnknownCustody(input: Readonly<{ run: string; attempt: string; expectedRecordDigest: string; confirmation: string }>): Promise<{ acknowledged: boolean; reason?: string; run?: string; attempt?: string }> {
    if (!this.#journal) return { acknowledged: false, reason: "JOURNAL_NOT_SUPPLIED" };
    if (this.#nativeClient) return { acknowledged: false, reason: "HELPER_LIVE" };
    const lifecycle = this.#lifecycle.status();
    if (lifecycle.phase === "running" || lifecycle.phase === "starting" || lifecycle.pendingOperations > 0) return { acknowledged: false, reason: "WORKER_LIVE" };
    try {
      const result = await this.#journal.acknowledgeUnknownAttempt(input);
      return { acknowledged: true, run: result.run, attempt: result.attempt };
    } catch (error) {
      const reason = error && typeof error === "object" && "code" in error ? String((error as { code: unknown }).code) : "ACKNOWLEDGEMENT_FAILED";
      return { acknowledged: false, reason };
    }
  }
  isCurrent(): boolean {
    if (!this.#active) return false;
    if (sameSnapshot(this.#snapshot, snapshot(this.#host, this.generation))) return true;
    this.invalidate();
    return false;
  }
  /** Bind disclosure/tool preflight to the SDK request's explicit active provider/model. */
  isCurrentFor(provider: string, model: string): boolean {
    return this.isCurrent() && this.#snapshot.provider === provider && this.#snapshot.model === model;
  }
  registerConnectedSession(token: Record<string, unknown>): void { this.authority.registerConnectedSession(token); }
  revokeConnectedSession(token: Record<string, unknown>): void { this.authority.revokeConnectedSession(token); }

  /** Adopt a target/scope record minted by the in-process connected-session authority. */
  async adoptConnectedGrant(
    proposal: Omit<ConsentRequest, "task" | "environmentId" | "provider" | "model">,
    approval: ConfirmedGrantApproval,
    token: Record<string, unknown>,
  ): Promise<{ granted: boolean; handle?: object; reason: string }> {
    if (!this.isCurrent() || !this.#host.model) return { granted: false, reason: "STALE_OR_MISSING_HOST_CONTEXT" };
    if (approval.authority !== "connected-session") return { granted: false, reason: "APPROVAL_INVALID" };
    const before = snapshot(this.#host, this.generation);
    const request: ConsentRequest = { ...proposal, task: this.identity, environmentId: this.identity.environmentId, provider: this.#host.model.provider, model: this.#host.model.id } as ConsentRequest;
    const result = this.authority.adoptConnectedGrant(request, approval, token);
    if (!result.granted || !result.handle) return result;
    if (!this.isCurrent() || !sameSnapshot(before, snapshot(this.#host, this.generation))) {
      this.authority.revoke(result.handle);
      return { granted: false, reason: "HOST_CONTEXT_CHANGED_DURING_CONFIRMATION" };
    }
    this.#handles.add(result.handle);
    return result;
  }

  async requestHumanGrant(proposal: Omit<ConsentRequest, "task" | "environmentId" | "provider" | "model">): Promise<{ granted: boolean; handle?: object; reason: string }> {
    if (!this.isCurrent() || !this.#host.model) return { granted: false, reason: "STALE_OR_MISSING_HOST_CONTEXT" };
    const before = snapshot(this.#host, this.generation);
    const request: ConsentRequest = { ...proposal, task: this.identity, environmentId: this.identity.environmentId, provider: this.#host.model.provider, model: this.#host.model.id } as ConsentRequest;
    const result = await this.authority.requestHumanGrant(request);
    if (!result.granted || !result.handle) return result;
    // A dialog may resolve after a session, task, environment, or model switch. Never keep that grant.
    if (!this.isCurrent() || !sameSnapshot(before, snapshot(this.#host, this.generation))) {
      this.authority.revoke(result.handle);
      return { granted: false, reason: "HOST_CONTEXT_CHANGED_DURING_CONFIRMATION" };
    }
    this.#handles.add(result.handle);
    return result;
  }

  /**
   * Adopts a host-published child grant without a second human dialog.
   *
   * The Workflow host already had the human confirm the parent target and the
   * handoff; this method rebuilds the child request from the human-approved
   * parent scope, rebases only the child task identity/destination, and narrows
   * with the same subset rules the human approved. A widening or an expired
   * envelope is refused. The resulting grant is bound to THIS runtime's identity.
   */
  async adoptHostGrant(binding: {
    parentScope: ConsentRequest;
    destination: Readonly<{ provider: string; model: string }>;
    expiresAt: number;
    approval: ConfirmedGrantApproval;
  }): Promise<{ granted: boolean; handle?: object; reason: string }> {
    if (this.#betaEffects && binding.approval?.authority !== "connected-session") return { granted: false, reason: "BETA_HOST_HANDOFF_REFUSED" };
    if (!binding.approval) return { granted: false, reason: "APPROVAL_INVALID" };
    if (!this.isCurrent() || !this.#host.model) {
      return { granted: false, reason: "STALE_OR_MISSING_HOST_CONTEXT" };
    }
    const model = this.#host.model;
    if (binding.destination.provider !== model.provider || binding.destination.model !== model.id) {
      return { granted: false, reason: "DESTINATION_MISMATCH" };
    }
    const now = Date.now();
    const remaining = Math.min(binding.expiresAt - now, 60 * 60_000);
    if (!Number.isFinite(remaining) || remaining < 1000) {
      return { granted: false, reason: "GRANT_EXPIRED" };
    }
    const parentLifetime = binding.parentScope.lifetimeMs ?? 15 * 60_000;
    const child: ConsentRequest = {
      ...binding.parentScope,
      task: { ...this.identity },
      environmentId: this.identity.environmentId,
      provider: binding.destination.provider,
      model: binding.destination.model,
      lifetimeMs: Math.min(parentLifetime, remaining),
    };
    const narrowed = narrowChildConsentRequest(binding.parentScope, child, {
      allowDestinationChange: true,
      allowIdentityRebase: true,
    });
    if (!narrowed) return { granted: false, reason: "SCOPE_WIDENED" };
    const result = binding.approval.authority === "connected-session"
      ? this.authority.adoptConnectedHostGrant(narrowed, binding.approval)
      : this.authority.adoptConfirmedGrant(narrowed, binding.approval);
    if (!result.granted || !result.handle) return result;
    this.#handles.add(result.handle);
    return result;
  }

  /**
   * Adopt a post-binding human launch confirmation. The receipt must match the exact resolved
   * scope (entry, catalog digest, file digest, pid/start, HWND); the beta host-handoff guard is
   * deliberately not used. The minted handle is registered before any effect can use it.
   */
  async adoptLaunchGrant(
    proposal: Omit<ConsentRequest, "task" | "environmentId" | "provider" | "model">,
    approval: ConfirmedGrantApproval,
    receipt: Readonly<{ entryId: string; catalogDigest: string; identityKind?: AppPilotIdentityKind; fileDigest?: string; packageIdentityDigest?: string; processId: number; processStartUtcTicks: string; windowHandle: string }>,
    expected: Readonly<{ entryId: string; catalogDigest: string; identityKind?: AppPilotIdentityKind; fileDigest?: string; packageIdentityDigest?: string; executable: string }>,
    connectedToken?: Record<string, unknown>,
  ): Promise<{ granted: boolean; handle?: object; reason: string }> {
    if (!this.isCurrent() || !this.#host.model) return { granted: false, reason: "STALE_OR_MISSING_HOST_CONTEXT" };
    const packaged = expected.identityKind === "packaged";
    const identityMatches = packaged
      ? receipt.identityKind === "packaged" && receipt.packageIdentityDigest === expected.packageIdentityDigest
      : receipt.identityKind !== "packaged" && receipt.fileDigest === expected.fileDigest;
    if (!proposal.capturePolicy || receipt.entryId !== expected.entryId || receipt.catalogDigest !== expected.catalogDigest || !identityMatches || receipt.processId !== proposal.processId || String(receipt.processStartUtcTicks) !== String(proposal.processStartTime) || receipt.windowHandle !== proposal.capturePolicy.windowHandle || proposal.executable !== expected.executable) {
      return { granted: false, reason: "LAUNCH_RECEIPT_MISMATCH" };
    }
    const request: ConsentRequest = { ...proposal, task: { ...this.identity }, environmentId: this.identity.environmentId, provider: this.#host.model.provider, model: this.#host.model.id } as ConsentRequest;
    if ((approval.authority !== "human" && approval.authority !== "connected-session") || approval.destinationChange.to.provider !== request.provider || approval.destinationChange.to.model !== request.model) return { granted: false, reason: "DESTINATION_MISMATCH" };
    let result: { granted: boolean; handle?: object; reason: string };
    if (approval.authority === "connected-session") {
      result = connectedToken ? this.authority.adoptConnectedGrant(request, approval, connectedToken) : { granted: false, reason: "CONNECTED_SESSION_TOKEN_REQUIRED" };
    } else {
      result = this.authority.adoptConfirmedGrant(request, approval);
    }
    if (!result.granted || !result.handle) return result;
    this.#handles.add(result.handle);
    return result;
  }

  /** Passive read of an existing handle's expiry; never mints authority. */
  grantLifetime(handle: NonNullable<AppPilotLiveContext["handle"]>): number | undefined {
    return this.authority.nativeLifetime(handle);
  }

  /** Passive read of the live approved scope for publishing a host handoff. */
  approvedScope(handle: NonNullable<AppPilotLiveContext["handle"]>): ConsentScope | undefined {
    return this.authority.scopeFor(handle);
  }
  /** Live task-scoped foreground-takeover lease, or undefined when absent/expired/revoked. */
  foregroundLeaseFor(handle: NonNullable<AppPilotLiveContext["handle"]>): ForegroundTakeoverScope | undefined {
    if (!this.isCurrent()) return undefined;
    return this.authority.foregroundTakeoverFor(handle);
  }
  foregroundRemaining(handle: NonNullable<AppPilotLiveContext["handle"]>): number {
    if (!this.isCurrent()) return 0;
    return this.authority.foregroundRemaining(handle);
  }
  /**
   * Request explicit Pi confirmation for a task-scoped foreground-takeover lease.
   * Declining, no UI, or context drift after the awaited dialog refuses with zero
   * focus/keyboard/pointer input. The lease is persisted on the live grant/task.
   */
  async requestForegroundTakeover(
    handle: NonNullable<AppPilotLiveContext["handle"]>,
    input: Readonly<{ operations: readonly string[]; maxActions?: number; windowHandle?: string }>,
  ): Promise<{ ok: true; lease: ForegroundTakeoverScope } | { ok: false; code: string }> {
    if (!this.isCurrent() || !this.#host.model) return { ok: false, code: "STALE_OR_MISSING_HOST_CONTEXT" };
    const scope = this.authority.scopeFor(handle);
    if (!scope) return { ok: false, code: "NO_LIVE_GRANT" };
    const requested = [...new Set(input?.operations ?? [])];
    if (requested.length === 0 || requested.some((operation) => !(FOREGROUND_INPUT_OPERATIONS as readonly string[]).includes(operation))) return { ok: false, code: "FOREGROUND_ACTION_NOT_APPROVED" };
    if (requested.some((operation) => !scope.operations.includes(operation as never))) return { ok: false, code: "FOREGROUND_ACTION_NOT_APPROVED" };
    const existing = this.authority.foregroundTakeoverFor(handle);
    if (existing && requested.every((operation) => existing.operations.includes(operation)) && this.authority.foregroundRemaining(handle) > 0) return { ok: true, lease: existing };
    const now = this.#now();
    const expiresAt = Math.min(now + FOREGROUND_TAKEOVER_MAX_DURATION_MS, this.authority.nativeLifetime(handle) ?? (now + FOREGROUND_TAKEOVER_MAX_DURATION_MS));
    const windowHandle = input.windowHandle ?? scope.capturePolicy?.windowHandle ?? "0";
    const maxActions = input.maxActions ?? FOREGROUND_TAKEOVER_DEFAULT_MAX_ACTIONS;
    const before = snapshot(this.#host, this.generation);
    const promptScope: ConsentScope = Object.freeze({
      ...scope,
      foregroundTakeover: Object.freeze({
        version: 1 as const, mode: "foreground-takeover" as const, appId: scope.appId, processId: scope.processId,
        processStartTime: String(scope.processStartTime), windowHandle, operations: Object.freeze(requested),
        maxActions, approvedAt: now, expiresAt, visibleBusyIndicator: true as const, exclusiveForegroundInput: true as const,
        stopChannels: Object.freeze(["app_pilot_stop", "/app-pilot stop", "Ctrl+Alt+Pause emergency hotkey"] as const),
      }),
    });
    let confirmed = false;
    try {
      confirmed = await this.#confirm(Object.freeze({ title: foregroundTakeoverPromptTitle(), scope: promptScope, message: foregroundTakeoverMessage({ appId: scope.appId, windowHandle, operations: requested, maxActions, approvedAt: now, expiresAt }) }));
    } catch { confirmed = false; }
    // Revalidate after the awaited dialog before persisting any lease.
    if (!confirmed) return { ok: false, code: "FOREGROUND_APPROVAL_DENIED" };
    if (!this.isCurrent() || !sameSnapshot(before, snapshot(this.#host, this.generation))) return { ok: false, code: "FOREGROUND_APPROVAL_STALE" };
    const liveScope = this.authority.scopeFor(handle);
    if (!liveScope || liveScope.appId !== scope.appId || liveScope.processId !== scope.processId || String(liveScope.processStartTime) !== String(scope.processStartTime)) return { ok: false, code: "FOREGROUND_APPROVAL_STALE" };
    const approved = this.authority.approveForegroundTakeover(handle, { operations: requested, maxActions, windowHandle });
    if (!approved.approved) return { ok: false, code: approved.reason };
    return { ok: true, lease: approved.scope };
  }
  /** Revalidate the live foreground lease immediately before a native foreground dispatch. */
  assertForegroundLease(handle: NonNullable<AppPilotLiveContext["handle"]>, operation: string, target?: Readonly<{ appId?: string; processId?: number; processStartTime?: number | string }>): { ok: true; lease: ForegroundTakeoverScope } | { ok: false; code: string } {
    if (!this.isCurrent()) return { ok: false, code: "STALE_RUNTIME_IDENTITY" };
    const scope = this.authority.scopeFor(handle);
    const lease = this.authority.foregroundTakeoverFor(handle);
    if (!scope || !lease) return { ok: false, code: "FOREGROUND_APPROVAL_REQUIRED" };
    if (target && !foregroundLeaseLive(lease, { appId: target.appId ?? scope.appId, processId: target.processId ?? scope.processId, processStartTime: target.processStartTime ?? scope.processStartTime }, this.#now())) return { ok: false, code: "FOREGROUND_TARGET_CHANGED" };
    if (!lease.operations.includes(operation)) return { ok: false, code: "FOREGROUND_ACTION_NOT_APPROVED" };
    if (this.authority.foregroundRemaining(handle) < 1) return { ok: false, code: "FOREGROUND_BUDGET_EXHAUSTED" };
    return { ok: true, lease };
  }
  /** True when this runtime was given a host-verified semantic worker executable or trusted test port. */
  localSemanticTransportAvailable(): boolean { return this.#host.localSemanticPort !== undefined || (typeof this.#host.semanticWorkerExecutable === "string" && this.#host.semanticWorkerExecutable.length > 0); }
  /** Same closed existing-local decision LocalUiaBackend applies, used before any lazy worker spawn. */
  #localSemanticRoute(operation: string, target: LocalSemanticTarget): ExecutionRouteDecision {
    const mapped = localRouteForOperation(operation);
    if (!mapped) return { allowed: false, code: "EXECUTION_ROUTE_NEED_INVALID", stage: "execution-route" };
    const need: ExecutionRouteNeed = {
      place: "existing-local",
      operation: mapped.operation,
      semantics: mapped.semantics,
      targetRef: routeTargetRef({ appId: target.app, processId: target.processId, processStartTime: target.processStartUtcTicks, windowHandle: target.windowHandle }),
      environmentId: this.identity.environmentId,
      generation: this.generation,
      mode: mapped.mode,
    };
    return this.#executionRoute.decide(need);
  }
  #localSemanticTarget(target: LocalSemanticTarget): LocalSemanticTarget | undefined {
    if (!target || typeof target !== "object") return undefined;
    const app = typeof target.app === "string" ? target.app : "";
    const processId = target.processId;
    const ticks = typeof target.processStartUtcTicks === "string" ? target.processStartUtcTicks : "";
    const handle = typeof target.windowHandle === "string" ? target.windowHandle : "";
    if (!app || app.length > 256 || !Number.isSafeInteger(processId) || processId <= 0 || !ticks || ticks.length > 64 || !handle || handle.length > 64) return undefined;
    return Object.freeze({ app, processId, processStartUtcTicks: ticks, windowHandle: handle });
  }
  #ensureLocalSemanticBackend(): LocalUiaBackend | undefined {
    if (this.#localSemanticBackend) return this.#localSemanticBackend;
    let port: LocalUiaExecutionPort | undefined = this.#localSemanticPort;
    if (!port) {
      const seam = this.#host.localSemanticPort;
      if (typeof seam === "function") {
        try { port = seam({ executable: this.#host.semanticWorkerExecutable ?? "", session: this.identity.sessionId, environment: this.identity.environmentId }); }
        catch { return undefined; }
      } else if (seam) port = seam;
      else {
        const executable = this.#host.semanticWorkerExecutable;
        if (typeof executable !== "string" || executable.length === 0 || executable.length > 1024) return undefined;
        try { port = createLocalSemanticWorkerPort({ executable, session: this.identity.sessionId, environment: this.identity.environmentId }); }
        catch { return undefined; }
      }
    }
    if (!port) return undefined;
    this.#localSemanticPort = port;
    this.#localSemanticBackend = new LocalUiaBackend({ port, route: this.#executionRoute, reservation: this.#reservation, session: this.identity.sessionId, environment: this.identity.environmentId });
    return this.#localSemanticBackend;
  }
  #localSemanticRefusal(decision: Exclude<ExecutionRouteDecision, { allowed: true }> | Readonly<{ code: string; stage: string }>): LocalUiaResult<never> {
    return { ok: false, code: decision.code, stage: decision.stage };
  }
  /** Carry the latest concrete observation forward; stale or changed references refuse before dispatch. */
  #localSemanticObservationRefusal(target: LocalSemanticTarget, documentRef: string, controlRef: string): LocalUiaResult<never> | undefined {
    const held = this.#localSemanticObservation;
    if (!held) return { ok: false, code: "LOCAL_SEMANTIC_OBSERVATION_REQUIRED", stage: "verification" };
    if (held.targetIdentity !== targetIdentityOf(target)) return { ok: false, code: "LOCAL_SEMANTIC_TARGET_MISMATCH", stage: "verification" };
    if (held.observation.expiresAtMonoMs <= Date.now()) return { ok: false, code: "LOCAL_SEMANTIC_OBSERVATION_STALE", stage: "verification" };
    if (held.observation.documentRef !== documentRef) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
    if (held.observation.controlRef !== controlRef) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
    return undefined;
  }
  /**
   * Qualified existing-local semantic inspect. Route and qualification gates are evaluated
   * before the lazy --semantic-worker process is ever created; no foreground helper,
   * guardian, shield, focus or fallback path exists here.
   */
  /** Latest qualified semantic observation held for reserve/setText binding; never an OS read. */
  localSemanticObservation(): Readonly<{ targetIdentity: string; observation: LocalSemanticObservation }> | undefined { return this.#localSemanticObservation; }
  async localSemanticInspect(target: LocalSemanticTarget, documentRef = "discover", controlRef = "discover"): Promise<LocalUiaResult<LocalSemanticObservation>> {
    if (!this.isCurrent()) return { ok: false, code: "STALE_RUNTIME_IDENTITY", stage: "preflight" };
    const semanticTarget = this.#localSemanticTarget(target);
    if (!semanticTarget) return { ok: false, code: "LOCAL_SEMANTIC_TARGET_INVALID", stage: "local-uia" };
    const decision = this.#localSemanticRoute("inspect", semanticTarget);
    if (!decision.allowed) return this.#localSemanticRefusal(decision);
    // A released reservation is permanently fenced. A fresh authorized observe
    // can start the next action with a new owner token, never the old lease.
    if (this.#reservation.state() === "released" && !this.#localSemanticBackend?.hasLease()) {
      this.#reservation = this.#newReservation();
      this.#reservationAcquired = false;
      this.#reservationReleased = false;
      this.#localSemanticObservation = undefined;
      this.#localSemanticBackend = undefined;
    }
    const backend = this.#ensureLocalSemanticBackend();
    if (!backend) return { ok: false, code: "LOCAL_SEMANTIC_WORKER_UNAVAILABLE", stage: "local-uia" };
    const result = await backend.inspect(semanticTarget, documentRef, controlRef);
    if (result.ok) {
      this.#localSemanticObservation = Object.freeze({ targetIdentity: result.value.targetIdentity, observation: result.value });
    } else {
      this.#localSemanticObservation = undefined;
      // A new explicit inspection may start a fresh transport. Never replay the failed call.
      if (!backend.hasLease() && this.#localSemanticPort instanceof LocalSemanticWorkerPort && this.#localSemanticPort.closed) {
        this.#localSemanticBackend = undefined;
        this.#localSemanticPort = undefined;
      }
    }
    return result;
  }
  /** Reserve the exact semantic editor through the runtime route authority and reservation driver. */
  async localSemanticReserve(input: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; text: string }>): Promise<LocalUiaResult<Readonly<{ leaseId: string; leaseGeneration: number; actionDigest: string; observation: LocalSemanticObservation }>>> {
    if (!this.isCurrent()) return { ok: false, code: "STALE_RUNTIME_IDENTITY", stage: "preflight" };
    const semanticTarget = this.#localSemanticTarget(input?.target);
    if (!semanticTarget) return { ok: false, code: "LOCAL_SEMANTIC_TARGET_INVALID", stage: "local-uia" };
    const decision = this.#localSemanticRoute("reserve", semanticTarget);
    if (!decision.allowed) return this.#localSemanticRefusal(decision);
    const observationRefusal = this.#localSemanticObservationRefusal(semanticTarget, input.documentRef, input.controlRef);
    if (observationRefusal) return observationRefusal;
    const backend = this.#ensureLocalSemanticBackend();
    if (!backend) return { ok: false, code: "LOCAL_SEMANTIC_WORKER_UNAVAILABLE", stage: "local-uia" };
    // The reservation driver binds the structured host target reference. The local semantic
    // protocol keeps its own opaque target-identity hash for port ack/observation checks.
    const targetRef = routeTargetRef({ appId: semanticTarget.app, processId: semanticTarget.processId, processStartTime: semanticTarget.processStartUtcTicks, windowHandle: semanticTarget.windowHandle });
    const grant: ReservationGrant = {
      taskId: this.identity.taskId, attemptId: this.identity.attemptId, generation: this.generation,
      routeRef: decision.routeRef, method: "local-uia", routeMode: decision.mode, evidenceRevision: decision.evidenceRevision,
      environmentId: this.identity.environmentId, targetRef, documentRef: input.documentRef, controlRef: input.controlRef,
    };
    const reservationTarget: ReservationTarget = {
      targetRef, environmentId: this.identity.environmentId, appId: semanticTarget.app, processId: semanticTarget.processId,
      processStartTime: semanticTarget.processStartUtcTicks, windowHandle: semanticTarget.windowHandle,
      documentRef: input.documentRef, controlRef: input.controlRef, surfaces: ["window", "editor"],
    };
    const result = await backend.reserve(grant, reservationTarget, semanticTarget, input.documentRef, input.controlRef, input.text);
    if (result.ok) { this.#reservationAcquired = true; this.#reservationReleased = false; }
    return result;
  }
  /** Qualified existing-local literal set-empty-text; requires an already reserved semantic lease. */
  async localSemanticSetEmptyText(input: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; text: string; expectedValue?: string }>): Promise<LocalUiaResult<Readonly<{ verified: true; valueDigest: string; length: number; documentRef: string; controlRef: string }>>> {
    if (!this.isCurrent()) return { ok: false, code: "STALE_RUNTIME_IDENTITY", stage: "preflight" };
    const semanticTarget = this.#localSemanticTarget(input?.target);
    if (!semanticTarget) return { ok: false, code: "LOCAL_SEMANTIC_TARGET_INVALID", stage: "local-uia" };
    const decision = this.#localSemanticRoute("act-set-empty-text", semanticTarget);
    if (!decision.allowed) return this.#localSemanticRefusal(decision);
    const backend = this.#localSemanticBackend;
    if (!backend) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_REQUIRED", stage: "acting" };
    const observationRefusal = this.#localSemanticObservationRefusal(semanticTarget, input.documentRef, input.controlRef);
    if (observationRefusal) return observationRefusal;
    return backend.setEmptyText({ target: semanticTarget, documentRef: input.documentRef, controlRef: input.controlRef, text: input.text, ...(input.expectedValue === undefined ? {} : { expectedValue: input.expectedValue }) });
  }
  async localSemanticCompare(target: LocalSemanticTarget, documentRef: string, controlRef: string, compareValue: string): Promise<LocalUiaResult<Readonly<{ matches: boolean; empty: boolean; valueDigest: string; length: number }>>> {
    if (!this.isCurrent()) return { ok: false, code: "STALE_RUNTIME_IDENTITY", stage: "preflight" };
    const semanticTarget = this.#localSemanticTarget(target);
    if (!semanticTarget) return { ok: false, code: "LOCAL_SEMANTIC_TARGET_INVALID", stage: "local-uia" };
    const decision = this.#localSemanticRoute("compare", semanticTarget);
    if (!decision.allowed) return this.#localSemanticRefusal(decision);
    const backend = this.#localSemanticBackend;
    if (!backend) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_REQUIRED", stage: "verification" };
    const observationRefusal = this.#localSemanticObservationRefusal(semanticTarget, documentRef, controlRef);
    if (observationRefusal) return observationRefusal;
    return backend.compare(semanticTarget, documentRef, controlRef, compareValue);
  }
  async localSemanticVerify(target: LocalSemanticTarget, documentRef: string, controlRef: string, expectedValue: string): Promise<LocalUiaResult<Readonly<{ verified: boolean; matches: boolean; empty: boolean; valueDigest: string; length: number }>>> {
    if (!this.isCurrent()) return { ok: false, code: "STALE_RUNTIME_IDENTITY", stage: "preflight" };
    const semanticTarget = this.#localSemanticTarget(target);
    if (!semanticTarget) return { ok: false, code: "LOCAL_SEMANTIC_TARGET_INVALID", stage: "local-uia" };
    const decision = this.#localSemanticRoute("verify", semanticTarget);
    if (!decision.allowed) return this.#localSemanticRefusal(decision);
    const backend = this.#localSemanticBackend;
    if (!backend) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_REQUIRED", stage: "verification" };
    const observationRefusal = this.#localSemanticObservationRefusal(semanticTarget, documentRef, controlRef);
    if (observationRefusal) return observationRefusal;
    return backend.verify(semanticTarget, documentRef, controlRef, expectedValue);
  }
  /** Reserve a document/scene scope for a closed background semantic action. */
  async localSemanticReserveSemantic(input: Readonly<{ target: LocalSemanticTarget; documentRef: string; controlRef: string; sceneRevision?: string; nodeRef?: string }>): Promise<LocalUiaResult<Readonly<{ leaseId: string; leaseGeneration: number; actionDigest: string; sceneRevision?: string; observation: LocalSemanticObservation }>>> {
    if (!this.isCurrent()) return { ok: false, code: "STALE_RUNTIME_IDENTITY", stage: "preflight" };
    const semanticTarget = this.#localSemanticTarget(input?.target);
    if (!semanticTarget) return { ok: false, code: "LOCAL_SEMANTIC_TARGET_INVALID", stage: "local-uia" };
    const decision = this.#localSemanticRoute("reserve", semanticTarget);
    if (!decision.allowed) return this.#localSemanticRefusal(decision);
    const held = this.#localSemanticObservation;
    if (!held) return { ok: false, code: "LOCAL_SEMANTIC_OBSERVATION_REQUIRED", stage: "verification" };
    if (held.targetIdentity !== targetIdentityOf(semanticTarget)) return { ok: false, code: "LOCAL_SEMANTIC_TARGET_MISMATCH", stage: "verification" };
    if (held.observation.expiresAtMonoMs <= Date.now()) return { ok: false, code: "LOCAL_SEMANTIC_OBSERVATION_STALE", stage: "verification" };
    if (input.documentRef !== held.observation.documentRef || input.controlRef !== held.observation.controlRef) return { ok: false, code: "LOCAL_DOCUMENT_IDENTITY_CHANGED", stage: "verification" };
    if (input.sceneRevision !== undefined && held.observation.sceneRevision !== undefined && input.sceneRevision !== held.observation.sceneRevision) return { ok: false, code: "LOCAL_SCENE_STALE", stage: "verification" };
    const backend = this.#ensureLocalSemanticBackend();
    if (!backend) return { ok: false, code: "LOCAL_SEMANTIC_WORKER_UNAVAILABLE", stage: "local-uia" };
    const targetRef = routeTargetRef({ appId: semanticTarget.app, processId: semanticTarget.processId, processStartTime: semanticTarget.processStartUtcTicks, windowHandle: semanticTarget.windowHandle });
    const grant: ReservationGrant = {
      taskId: this.identity.taskId, attemptId: this.identity.attemptId, generation: this.generation,
      routeRef: decision.routeRef, method: "local-uia", routeMode: decision.mode, evidenceRevision: decision.evidenceRevision,
      environmentId: this.identity.environmentId, targetRef, documentRef: input.documentRef, controlRef: input.controlRef,
    };
    const reservationTarget: ReservationTarget = {
      targetRef, environmentId: this.identity.environmentId, appId: semanticTarget.app, processId: semanticTarget.processId,
      processStartTime: semanticTarget.processStartUtcTicks, windowHandle: semanticTarget.windowHandle,
      documentRef: input.documentRef, controlRef: input.controlRef, surfaces: ["window", "semantic-tree"],
    };
    const result = await backend.reserveSemantic(grant, reservationTarget, semanticTarget, input.documentRef, input.controlRef, { ...(input.sceneRevision ? { sceneRevision: input.sceneRevision } : {}), ...(input.nodeRef ? { nodeRef: input.nodeRef } : {}) });
    if (result.ok) { this.#reservationAcquired = true; this.#reservationReleased = false; }
    return result;
  }
  /** Closed background UIA semantic action on an observed node bound to a fresh scene and target. */
  async localSemanticAction(input: Readonly<{
    target: LocalSemanticTarget; documentRef: string; controlRef: string; nodeRef: string; sceneRevision?: string;
    operation: "invoke" | "toggle" | "select" | "expand-collapse" | "set-value" | "act-scroll" | "act-wait" | "read";
    value?: string; expectedValue?: string; option?: string; amount?: number; expandAction?: "expand" | "collapse" | "toggle"; direction?: "vertical" | "horizontal"; waitMs?: number; compareValue?: string;
  }>): Promise<LocalUiaResult<any>> {
    if (!this.isCurrent()) return { ok: false, code: "STALE_RUNTIME_IDENTITY", stage: "preflight" };
    const semanticTarget = this.#localSemanticTarget(input?.target);
    if (!semanticTarget) return { ok: false, code: "LOCAL_SEMANTIC_TARGET_INVALID", stage: "local-uia" };
    const routeOperation = input.operation;
    const decision = this.#localSemanticRoute(routeOperation, semanticTarget);
    if (!decision.allowed) return this.#localSemanticRefusal(decision);
    const backend = this.#localSemanticBackend;
    if (!backend) return { ok: false, code: "LOCAL_SEMANTIC_LEASE_REQUIRED", stage: "acting" };
    const observationRefusal = this.#localSemanticObservationRefusal(semanticTarget, input.documentRef, input.controlRef);
    if (observationRefusal) return observationRefusal;
    const base = { target: semanticTarget, documentRef: input.documentRef, controlRef: input.controlRef, nodeRef: input.nodeRef, ...(input.sceneRevision ? { sceneRevision: input.sceneRevision } : {}) };
    switch (input.operation) {
      case "invoke": return backend.invoke(base);
      case "toggle": return backend.toggle(base);
      case "select": return backend.select({ ...base, ...(input.option === undefined ? {} : { option: input.option }), ...(input.value === undefined ? {} : { value: input.value }) });
      case "expand-collapse": return backend.expandCollapse({ ...base, expandAction: input.expandAction ?? "toggle" });
      case "set-value": return backend.setValue({ ...base, value: input.value ?? "", ...(input.expectedValue === undefined ? {} : { expectedValue: input.expectedValue }) });
      case "act-scroll": return backend.scrollNode({ ...base, amount: input.amount ?? 0, direction: input.direction ?? "vertical" });
      case "act-wait": return backend.waitNode({ ...base, ...(input.waitMs === undefined ? {} : { waitMs: input.waitMs }) });
      case "read": return backend.readNode({ ...base, ...(input.compareValue === undefined ? {} : { compareValue: input.compareValue }), ...(input.expectedValue === undefined ? {} : { expectedValue: input.expectedValue }) });
      default: return { ok: false, code: "EXECUTION_ROUTE_NEED_INVALID", stage: "execution-route" };
    }
  }
  async localSemanticRelease(): Promise<LocalUiaResult<Readonly<{ released: true; targetUsable: boolean; heldInput: false }>>> {
    const backend = this.#localSemanticBackend;
    if (!backend) return { ok: true, value: Object.freeze({ released: true as const, targetUsable: true as const, heldInput: false as const }) };
    const result = await backend.release();
    if (result.ok) this.#localSemanticObservation = undefined;
    return result;
  }
  async localSemanticCancel(): Promise<LocalUiaResult<{ cancelled: boolean }>> {
    const backend = this.#localSemanticBackend;
    if (!backend) return { ok: true, value: { cancelled: true } };
    const result = await backend.cancel();
    if (result.ok) this.#localSemanticObservation = undefined;
    return result;
  }
  /** Lazily launch the known helper only for an explicit runtime operation; never used by import/status/authorize. */
  async startNativeHelper(executable: string, testTransport?: Pick<HelperOptions, "spawnProcess" | "platform" | "arch" | "cleanupGuardian">, routeRequest?: Readonly<{ operation?: string; semantics?: ExecutionRouteSemantics; target?: Readonly<{ appId?: string; processId?: number; processStartTime?: number | string; windowHandle?: string }> }>): Promise<void> {
    if (!this.isCurrent()) throw new Error("AppPilot runtime is inactive");
    const route = this.#routeRefusal(routeRequest?.semantics ?? "lifecycle", routeRequest?.operation ?? "startNativeHelper", routeRequest?.target);
    if (!route.allowed) {
      if (testTransport) throw new ExecutionRouteRefusal(route);
      const descriptor = this.#backend.describe();
      if (!descriptor.available) throw new AppPilotBackendError(descriptor.code, `${descriptor.platform}/${descriptor.arch} exposes no verified AppPilot native assets`);
      await this.#backend.resolveAssets(executable);
      throw new ExecutionRouteRefusal(route);
    }
    const binding = { path: executable, ...testTransport, transportIdentity: windowsHelperTransportIdentity(testTransport) };
    if (this.#helperBinding) {
      if (this.#helperBinding.path !== binding.path || this.#helperBinding.transportIdentity !== binding.transportIdentity) throw new Error("AppPilot helper cannot be rebound");
    } else this.#helperBinding = binding;
    try { await this.#lifecycle.start({ path: executable, transportIdentity: binding.transportIdentity }); }
    catch (error) {
      const status = this.#lifecycle.status();
      this.#lastStartupCode = status.failureCode;
      this.#lastStartupOwnership = status.failureOwnership;
      this.#lastStartupRetryable = status.failureRetryable;
      const stage = status.failureStage;
      const preDispatch = stage !== null && stage !== "operation" && stage !== "drain";
      if (preDispatch) {
        // drainFailedStart itself proves a captured client closed (or that a no-client spawn
        // has no-spawn/closed ownership before it settles `blocked` and drains.
        const drained = await this.#lifecycle.drainFailedStart().catch(() => false);
        if (drained) { this.#restartLifecycle(); throw error; }
      }
      // An operation-stage failure or an unproved spawn keeps the existing fence.
      await this.stopAndDrain().catch(() => {});
      throw error;
    }
  }
  /** Build one lifecycle over the pinned host; a proved failed start may be replaced. */
  #newLifecycle(): AppPilotTaskLifecycle<AppPilotClient> {
    if (!this.#lifecycleHost) throw new Error("AppPilot lifecycle host is not initialized");
    return new AppPilotTaskLifecycle<AppPilotClient>({ deadlineMs: 10_000, closeTimeoutMs: 1_000, ...(this.#custody ? { custody: this.#custody } : {}), host: this.#lifecycleHost });
  }
  #restartLifecycle(): void {
    this.#custodyEpoch += 1;
    this.#nativeClient = undefined;
    this.#nativeSequence = 0;
    this.#workerStage = undefined;
    this.#lifecycle = this.#newLifecycle();
  }
  hasNativeClient(): boolean { return this.#nativeClient !== undefined; }
  async armTargetShield(target: Readonly<{ windowHandle: string; processId: number; processStartUtcTicks: string }>): Promise<boolean> {
    if (!this.isCurrent()) return false;
    const client = this.#nativeClient;
    if (!client) return false;
    // A test transport without an OS guardian has no physical input stream to tag; it is
    // admitted only inside an explicit experimental test host. Production requires a real guardian.
    if (!client.hasCleanupGuardian()) return this.#executionRoute.facts().experimental === true;
    return client.armShield(target);
  }
  async disarmTargetShield(): Promise<boolean> {
    const client = this.#nativeClient;
    if (!client) return false;
    if (!client.hasCleanupGuardian()) return this.#executionRoute.facts().experimental === true;
    return client.disarmShield();
  }
  async admitNativeInput(handle: NonNullable<AppPilotLiveContext["handle"]>, input: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle">, frame: string, target: ExactObservedTarget, intent: InputIntent): Promise<NativeInputOutcome> {
    const capability = this.#capability("input");
    if (!capability.allowed) return { allowed: false, reason: capability.reason, delivery: "not-delivered" };
    // No native effect may precede a durable intent ACK; a drain never restores this gate.
    const custodyDecision = this.#custody?.effectDecision();
    if (custodyDecision && !custodyDecision.allowed) return { allowed: false, reason: custodyDecision.reason, delivery: "not-delivered" };
    const client = this.#nativeClient;
    const action = intent.action;
    if (!client || !this.isCurrent() || input.effect !== "native-action" || input.operation !== action || !windowsHumanInputAction(action) || !isFrameLabel(frame)) return { allowed: false, reason: "NATIVE_CHANNEL_UNAVAILABLE", delivery: "not-delivered" };
    const route = this.#routeRefusal(localRouteForOperation(intent?.action ?? "type")?.semantics ?? "keystrokes", input?.operation ?? "input", {
      ...(input?.appId ? { appId: input.appId } : {}), ...(typeof input?.processId === "number" ? { processId: input.processId } : {}),
      ...(input?.processStartTime === undefined ? {} : { processStartTime: input.processStartTime }), ...(target?.windowHandle ? { windowHandle: target.windowHandle } : {}),
    });
    if (!route.allowed) return { allowed: false, reason: route.code, delivery: "not-delivered" };

    const context: AppPilotLiveContext = { ...input, task: this.identity, provider: this.#host.model?.provider ?? "", model: this.#host.model?.id ?? "", handle };
    const checked = await this.authority.authorize(handle, context);
    if (!checked.allowed || !this.isCurrent()) return { allowed: false, reason: this.isCurrent() ? checked.reason : "STALE_RUNTIME_IDENTITY", delivery: "not-delivered" };
    const expiresAt = this.authority.nativeLifetime(handle), now = Date.now();
    if (!expiresAt || expiresAt <= now) return { allowed: false, reason: "NO_LIVE_GRANT", delivery: "not-delivered" };
    let payload: string;
    try { payload = canonicalWindowsInputPayload(intent); }
    catch { return { allowed: false, reason: "INVALID_INPUT_PROPOSAL", delivery: "not-delivered" }; }
    const foregroundAction = (FOREGROUND_INPUT_OPERATIONS as readonly string[]).includes(action);
    if (foregroundAction) {
      const leaseGate = this.assertForegroundLease(handle, action, { appId: context.appId, processId: context.processId, processStartTime: context.processStartTime });
      if (!leaseGate.ok) return { allowed: false, reason: leaseGate.code, delivery: "not-delivered" };
    }
    const sequence = this.#nativeSequence + 1;
    const wireApp = wireAppFor(context);
    if (!wireApp.ok) return { allowed: false, reason: wireApp.reason, delivery: "not-delivered" };
    const message: NativeGrantWire = { version: 2, session: this.identity.sessionId, task: this.identity.taskId, attempt: this.identity.attemptId, environment: this.identity.environmentId, generation: this.generation, workerPid: client.processId!, workerStartUtcTicks: client.workerStartUtcTicks, app: wireApp.app, processId: context.processId, processStartUtcTicks: windowsNativeTicks(context.processStartTime), provider: context.provider, model: context.model, purpose: "input", operation: "input", windowHandle: target.windowHandle, frameId: target.frameId, frame, x: target.x, y: target.y, width: target.width, height: target.height, dpiX: target.dpiX, dpiY: target.dpiY, capturedAtUtcTicks: target.capturedAtUtcTicks, payload, payloadDigest: createHash("sha256").update(payload, "utf8").digest("hex"), nonce: randomBytes(16).toString("hex"), sequence, issuedAtMs: now, expiresAtMs: Math.min(expiresAt, now + 30_000) };
    if (message.expiresAtMs <= now) return { allowed: false, reason: "GRANT_EXPIRED", delivery: "not-delivered" };
    if (foregroundAction) {
      // Revalidate and consume the exact foreground budget unit immediately before dispatch.
      const live = this.assertForegroundLease(handle, action, { appId: context.appId, processId: context.processId, processStartTime: context.processStartTime });
      if (!live.ok) return { allowed: false, reason: live.code, delivery: "not-delivered" };
      const consumed = this.authority.consumeForegroundAction(handle, action);
      if (!consumed.allowed) return { allowed: false, reason: consumed.reason, delivery: "not-delivered" };
    }
    try {
      const result = await this.#lifecycle.runOwned(() => client.submitAuthenticatedGrant(message));
      const receipt = result.admission!;
      if (receipt.consumedSequence !== null) { this.#nativeSequence = receipt.consumedSequence; this.#settle("input"); }
      if (receipt.outcome === "refused" || receipt.outcome === "uncertain") {
        // Retirement does not convert a known pre-effect refusal into uncertain delivery,
        // nor does it prove independent cleanup after a potentially partial delivery.
        this.invalidate();
        return { allowed: false, reason: result.code, delivery: receipt.outcome === "refused" ? "not-delivered" : "uncertain" };
      }
      const after = await this.authority.authorize(handle, context).catch(() => ({ allowed: false, reason: "AUTHORITY_RECHECK_FAILED" }));
      const stillAllowed = this.isCurrent() && after.allowed;
      if (receipt.outcome === "no-input") return { allowed: stillAllowed, reason: stillAllowed ? result.code : "AUTHORITY_REVOKED_DURING_NATIVE_ADMISSION", delivery: "no-input" };
      if (!stillAllowed) return { allowed: false, reason: "AUTHORITY_REVOKED_DURING_NATIVE_ADMISSION", delivery: "uncertain" };
      return { allowed: true, reason: result.code, delivery: "delivered", postcondition: receipt.postcondition ?? "unverified" };
    } catch (error) {
      if (error instanceof NativeInputNotDispatched) { this.invalidate(); return { allowed: false, reason: "NATIVE_INPUT_NOT_DISPATCHED", delivery: "not-delivered" }; }
      if (!this.isCurrent()) return { allowed: false, reason: "STALE_RUNTIME_IDENTITY", delivery: "uncertain" };
      this.invalidate();
      return { allowed: false, reason: "NATIVE_INPUT_UNCERTAIN", delivery: "uncertain" };
    }
  }
  async admitNativeGrant(handle: NonNullable<AppPilotLiveContext["handle"]>, input: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle">, frame: string, observedTarget?: ExactObservedTarget): Promise<{ allowed: boolean; reason: string; observation?: unknown; truncated?: boolean }> {
    const capabilityName = observedTarget ? "capture" as const : "observe" as const;
    const capability = this.#capability(capabilityName);
    if (!capability.allowed) return { allowed: false, reason: capability.reason };
    // Never dispatch observation/capture without a durable, qualified intent ACK.
    const custodyDecision = this.#custody?.effectDecision();
    if (custodyDecision && !custodyDecision.allowed) return { allowed: false, reason: custodyDecision.reason };
    const client = this.#nativeClient;
    if (!client || !this.isCurrent() || input.effect !== "capture" || input.operation !== (observedTarget ? "capture" : "observe") || !isFrameLabel(frame)) return { allowed: false, reason: "NATIVE_CHANNEL_UNAVAILABLE" };
    const route = this.#routeRefusal("inspect", input?.operation ?? (observedTarget ? "capture" : "observe"), {
      ...(input?.appId ? { appId: input.appId } : {}), ...(typeof input?.processId === "number" ? { processId: input.processId } : {}),
      ...(input?.processStartTime === undefined ? {} : { processStartTime: input.processStartTime }), ...(observedTarget?.windowHandle ? { windowHandle: observedTarget.windowHandle } : typeof (input as any)?.windowHandle === "string" && (input as any).windowHandle ? { windowHandle: (input as any).windowHandle } : {}),
    });
    if (!route.allowed) return { allowed: false, reason: route.code };

    const context: AppPilotLiveContext = { ...input, task: this.identity, provider: this.#host.model?.provider ?? "", model: this.#host.model?.id ?? "", handle };
    const check = await this.adapter.authorize(input, handle);
    if (!check.allowed || !this.isCurrent()) return check.allowed ? { allowed: false, reason: "STALE_RUNTIME_IDENTITY" } : check;
    const expiresAt = this.authority.nativeLifetime(handle);
    if (!expiresAt) return { allowed: false, reason: "NO_LIVE_GRANT" };
    const now = Date.now(), issuedAtMs = now, expiresAtMs = Math.min(expiresAt, now + 30_000);
    if (expiresAtMs <= now) return { allowed: false, reason: "GRANT_EXPIRED" };
    const sequence = this.#nativeSequence + 1;
    const wireApp = wireAppFor(context);
    if (!wireApp.ok) return { allowed: false, reason: wireApp.reason };
    // A discovery grant carries the approved exact HWND; capture already carries its observed target.
    const approvedWindowHandle = observedTarget?.windowHandle ?? this.authority.approvedCapturePolicy(handle)?.windowHandle ?? "0";
    const payload = JSON.stringify({ operation: observedTarget ? "capture" : "observe", app: wireApp.app, processId: context.processId, ...(observedTarget ?? {}) });
    const purpose = observedTarget ? "observed-target" as const : "discovery" as const;
    const message: NativeGrantWire = { version: 2, session: this.identity.sessionId, task: this.identity.taskId, attempt: this.identity.attemptId, environment: this.identity.environmentId, generation: this.generation, workerPid: client.processId!, workerStartUtcTicks: client.workerStartUtcTicks, app: wireApp.app, processId: context.processId, processStartUtcTicks: windowsNativeTicks(context.processStartTime), provider: context.provider, model: context.model, purpose, operation: observedTarget ? "capture" : "observe", windowHandle: approvedWindowHandle, frameId: observedTarget?.frameId ?? "", frame, x: observedTarget?.x ?? 0, y: observedTarget?.y ?? 0, width: observedTarget?.width ?? 0, height: observedTarget?.height ?? 0, dpiX: observedTarget?.dpiX ?? 0, dpiY: observedTarget?.dpiY ?? 0, capturedAtUtcTicks: observedTarget?.capturedAtUtcTicks ?? "0", payload, payloadDigest: createHash("sha256").update(payload, "utf8").digest("hex"), nonce: randomBytes(16).toString("hex"), sequence, issuedAtMs, expiresAtMs };
    let admitted: NativeWireResponse;
    try { admitted = await this.#lifecycle.runOwned(() => client.submitAuthenticatedGrant(message)); }
    catch {
      const stillAllowed = await this.authority.authorize(handle, context).then(value => value.allowed).catch(() => false);
      if (stillAllowed) return { allowed: false, reason: this.isCurrent() ? "NATIVE_ADMISSION_TRANSPORT_FAILED" : "STALE_RUNTIME_IDENTITY" };
      // A grant revoked while the admission was in flight keeps its established revocation reason even
      // though the same revoke also fences the runtime: a dead grant is reported before the identity fence.
      return { allowed: false, reason: "AUTHORITY_REVOKED_DURING_NATIVE_ADMISSION" };
    }
    const after = await this.authority.authorize(handle, context).catch(() => ({ allowed: false, reason: "AUTHORITY_RECHECK_FAILED" }));
    if (!this.isCurrent() || !after.allowed) return { allowed: false, reason: "AUTHORITY_REVOKED_DURING_NATIVE_ADMISSION" };
    const receipt = admitted.admission!;
    if (receipt.consumedSequence === null) this.invalidate();
    else { this.#nativeSequence = receipt.consumedSequence; this.#settle(capabilityName); }
    if (receipt.outcome === "truncated" && !decodeDiscovery(admitted.payload, true, message)) {
      this.invalidate(); return { allowed: false, reason: "INVALID_NATIVE_DISCOVERY_REPLY" };
    }
    if (receipt.outcome === "observed" && !observedTarget && !decodeDiscovery(admitted.payload, false, message)) {
      this.invalidate(); return { allowed: false, reason: "INVALID_NATIVE_DISCOVERY_REPLY" };
    }
    if (receipt.outcome === "observed") return { allowed: true, reason: admitted.code, observation: admitted.payload };
    if (receipt.outcome === "truncated") return { allowed: true, reason: admitted.code, observation: admitted.payload, truncated: true };
    return { allowed: false, reason: admitted.code };
  }
  async admitNativeProbe(handle: NonNullable<AppPilotLiveContext["handle"]>, input: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle">, frame: string): Promise<{ allowed: boolean; reason: string; probe?: Readonly<{ target: ExactObservedTarget; foreground: boolean }> }> {
    const capability = this.#capability("observe");
    if (!capability.allowed) return { allowed: false, reason: capability.reason };
    const custodyDecision = this.#custody?.effectDecision();
    if (custodyDecision && !custodyDecision.allowed) return { allowed: false, reason: custodyDecision.reason };
    const client = this.#nativeClient;
    if (!client || !this.isCurrent() || input.effect !== "capture" || input.operation !== "observe" || !isFrameLabel(frame)) return { allowed: false, reason: "NATIVE_CHANNEL_UNAVAILABLE" };
    const route = this.#routeRefusal("inspect", "probe", {
      ...(input?.appId ? { appId: input.appId } : {}), ...(typeof input?.processId === "number" ? { processId: input.processId } : {}),
      ...(input?.processStartTime === undefined ? {} : { processStartTime: input.processStartTime }),
      ...(typeof (input as any)?.windowHandle === "string" && (input as any).windowHandle ? { windowHandle: (input as any).windowHandle } : {}),
    });
    if (!route.allowed) return { allowed: false, reason: route.code };

    const context: AppPilotLiveContext = { ...input, task: this.identity, provider: this.#host.model?.provider ?? "", model: this.#host.model?.id ?? "", handle };
    const check = await this.adapter.authorize(input, handle);
    if (!check.allowed || !this.isCurrent()) return { allowed: false, reason: check.allowed ? "STALE_RUNTIME_IDENTITY" : check.reason };
    const expiresAt = this.authority.nativeLifetime(handle);
    if (!expiresAt) return { allowed: false, reason: "NO_LIVE_GRANT" };
    const now = Date.now(), expiresAtMs = Math.min(expiresAt, now + 30_000);
    if (expiresAtMs <= now) return { allowed: false, reason: "GRANT_EXPIRED" };
    const sequence = this.#nativeSequence + 1;
    const wireApp = wireAppFor(context);
    if (!wireApp.ok) return { allowed: false, reason: wireApp.reason };
    const approvedWindowHandle = this.authority.approvedCapturePolicy(handle)?.windowHandle ?? "0";
    const payload = JSON.stringify({ operation: "probe", app: wireApp.app, processId: context.processId });
    const message: NativeGrantWire = { version: 2, session: this.identity.sessionId, task: this.identity.taskId, attempt: this.identity.attemptId, environment: this.identity.environmentId, generation: this.generation, workerPid: client.processId!, workerStartUtcTicks: client.workerStartUtcTicks, app: wireApp.app, processId: context.processId, processStartUtcTicks: windowsNativeTicks(context.processStartTime), provider: context.provider, model: context.model, purpose: "discovery", operation: "probe", windowHandle: approvedWindowHandle, frameId: "", frame, x: 0, y: 0, width: 0, height: 0, dpiX: 0, dpiY: 0, capturedAtUtcTicks: "0", payload, payloadDigest: createHash("sha256").update(payload, "utf8").digest("hex"), nonce: randomBytes(16).toString("hex"), sequence, issuedAtMs: now, expiresAtMs };
    let admitted: NativeWireResponse;
    try { admitted = await this.#lifecycle.runOwned(() => client.submitAuthenticatedGrant(message)); }
    catch {
      const stillAllowed = await this.authority.authorize(handle, context).then(value => value.allowed).catch(() => false);
      if (stillAllowed) return { allowed: false, reason: this.isCurrent() ? "NATIVE_PROBE_TRANSPORT_FAILED" : "STALE_RUNTIME_IDENTITY" };
      return { allowed: false, reason: "AUTHORITY_REVOKED_DURING_NATIVE_ADMISSION" };
    }
    const after = await this.authority.authorize(handle, context).catch(() => ({ allowed: false, reason: "AUTHORITY_RECHECK_FAILED" }));
    if (!this.isCurrent() || !after.allowed) return { allowed: false, reason: "AUTHORITY_REVOKED_DURING_NATIVE_ADMISSION" };
    const receipt = admitted.admission!;
    if (receipt.consumedSequence === null) { this.invalidate(); return { allowed: false, reason: admitted.code || "NATIVE_INPUT_FRAME_REFUSED" }; }
    this.#nativeSequence = receipt.consumedSequence;
    this.#settle("observe");
    if (receipt.outcome !== "observed" || admitted.code !== "NATIVE_INPUT_FRAME_READY") {
      // A signed pre-effect probe refusal (for example a missing or ambiguous target) consumes
      // no effect and mints no frame. Preserve the bounded cause instead of killing the live
      // grant; protocol violations still invalidate below.
      if (receipt.outcome !== "refused") this.invalidate();
      return { allowed: false, reason: admitted.code || "NATIVE_INPUT_FRAME_REFUSED" };
    }
    const probe = decodeInputFrameProbe(admitted.payload);
    if (!probe) { this.invalidate(); return { allowed: false, reason: "INVALID_INPUT_FRAME_REPLY" }; }
    return { allowed: true, reason: admitted.code, probe };
  }
  /**
   * Raise the exact approved window before an input that requires foreground. It mints a
   * host-owned probe frame (never the model's one-use view), then dispatches one bounded
   * focus action under the same live grant. No app content is read and no text/point is sent.
   */
  async focusTarget(handle: NonNullable<AppPilotLiveContext["handle"]>, input: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle" | "effect" | "operation">): Promise<{ ok: boolean; reason: string }> {
    if (!this.isCurrent()) return { ok: false, reason: "STALE_RUNTIME_IDENTITY" };
    const route = this.#routeRefusal("lifecycle", "focus", { ...(input?.appId ? { appId: input.appId } : {}), ...(typeof input?.processId === "number" ? { processId: input.processId } : {}), ...(input?.processStartTime === undefined ? {} : { processStartTime: input.processStartTime }), ...(typeof (input as any)?.windowHandle === "string" && (input as any).windowHandle ? { windowHandle: (input as any).windowHandle } : {}) });
    if (!route.allowed) return { ok: false, reason: route.code };
    const focusLease = this.authority.foregroundTakeoverFor(handle);
    if (!focusLease) return { ok: false, reason: "FOREGROUND_APPROVAL_REQUIRED" };
    if (!this.isCurrent() || !foregroundLeaseLive(focusLease, { appId: input?.appId ?? focusLease.appId, processId: input?.processId ?? focusLease.processId, processStartTime: input?.processStartTime ?? focusLease.processStartTime }, this.#now())) return { ok: false, reason: "FOREGROUND_TARGET_CHANGED" };
    const probe = await this.admitNativeProbe(handle, { ...input, effect: "capture", operation: "observe" }, "app-pilot-focus-probe");
    if (!probe.allowed || !probe.probe) return { ok: false, reason: probe.reason || "FOCUS_PROBE_DENIED" };
    if (probe.probe.foreground) return { ok: true, reason: "ALREADY_FOREGROUND" };
    const outcome = await this.admitNativeInput(handle, { ...input, effect: "native-action", operation: "focus" }, "app-pilot-focus", probe.probe.target, { action: "focus" });
    return { ok: outcome.allowed && outcome.delivery === "delivered", reason: outcome.reason || (outcome.allowed ? "FOCUSED" : "FOCUS_NOT_CONFIRMED") };
  }
  registerStopHook(hook: () => void | Promise<void>): () => void { return this.#lifecycle.registerCleanup(hook); }
  /** Strict, memoized shutdown owned by the task lifecycle. */
  stopAndDrain(reason: TaskCustodyOutcome = "shutdown"): Promise<void> {
    this.#supportTrace?.record({ category: "drain", kind: "DRAIN_STARTED", stage: "DRAIN", drain: "draining" });
    // Fence synchronously before any await so no late callback can dispatch during drain.
    this.#reservation.fence(reason === "shutdown" ? "shutdown" : "stop");
    void this.disarmTargetShield().catch(() => {});
    const stop = this.#lifecycle.stopAndDrain(reason);
    void stop.then(() => { this.#supportTrace?.record({ category: "drain", kind: "DRAIN_SETTLED", stage: "DRAIN", drain: "complete" }); }, () => { this.#supportTrace?.record({ category: "drain", kind: "DRAIN_SETTLED", stage: "DRAIN", drain: "uncertain", code: "DRAIN_UNCERTAIN", failed: true }); });
    const journal = this.#journal;
    if (journal) {
      const timer = setTimeout(() => { void journal.close().catch(() => {}); }, 5_000);
      void this.#lifecycle.custodySettled().then(() => { clearTimeout(timer); return journal.close(); }).catch(() => { clearTimeout(timer); return journal.close(); });
    }
    return stop;
  }
  revoke(handle?: NonNullable<AppPilotLiveContext["handle"]>, reason: TaskCustodyOutcome = "shutdown"): void {
    if (handle && !this.#handles.has(handle)) return;
    this.#supportTrace?.record({ category: "authority", kind: "GRANT_REVOKED", stage: "LIFECYCLE", reservation: "releasing" });
    this.#reservation.fence(reason === "shutdown" ? "shutdown" : "stop");
    this.authority.revoke(handle);
    this.#executionRoute.updateFacts({ liveAuthority: false });
    this.#executionRoute.invalidate();
    if (handle) this.#handles.delete(handle); else this.#handles.clear();
    void this.stopAndDrain(reason).catch(() => {});
  }
  invalidate(reason: TaskCustodyOutcome = "shutdown"): void {
    if (!this.#active) return;
    const cause = this.#pendingInvalidationCause ?? (String(reason).toUpperCase().replace(/[^A-Z0-9_]/gu, "_").slice(0, 64) || "SHUTDOWN");
    this.#pendingInvalidationCause = undefined;
    this.#supportTrace?.record({ category: "authority", kind: "RUNTIME_INVALIDATED", stage: "LIFECYCLE", reservation: "lost", invalidationCause: cause });
    this.#active = false;
    this.#reservation.fence("stop");
    this.#executionRoute.updateFacts({ liveAuthority: false });
    this.#executionRoute.invalidate();
    this.authority.revoke(); this.#handles.clear();
    this.#capabilities?.retire("SESSION_RETIRED");
    void this.stopAndDrain(reason).catch(() => {});
  }
}

/** Versioned trusted seam for later Workflow task factories. Do not call with model/tool JSON. */
export function createTrustedAppPilotTaskRuntime(version: typeof APP_PILOT_RUNTIME_VERSION, host: RuntimeHost, task: AppPilotTaskIdentity, confirm: (prompt: ConsentPrompt) => Promise<boolean>, roleCeiling: LiveRoleCeiling): AppPilotSessionRuntime {
  if (version !== APP_PILOT_RUNTIME_VERSION) throw new TypeError("unsupported AppPilot runtime factory version");
  return new AppPilotSessionRuntime(host, confirm, roleCeiling, task);
}

/** Explicit package-export discovery seam. A host injects trusted identity/consent/policy;
 * there is no global bus, Workflow import, model-controlled identity, or authority recovery. */
export function discoverTrustedAppPilotAdapter(version: typeof APP_PILOT_RUNTIME_VERSION, host: RuntimeHost, task: AppPilotTaskIdentity, confirm: (prompt: ConsentPrompt) => Promise<boolean>, roleCeiling: LiveRoleCeiling): Readonly<{ version: typeof APP_PILOT_RUNTIME_VERSION; runtime: AppPilotSessionRuntime; capabilities: AppPilotNodeCapabilityFactory }> {
  const runtime = createTrustedAppPilotTaskRuntime(version, host, task, confirm, roleCeiling);
  return Object.freeze({ version, runtime, capabilities: createAppPilotNodeCapabilityFactory(runtime) });
}

type NativeInputOutcome = { allowed: boolean; reason: string; delivery: "not-delivered" | "no-input" | "delivered" | "uncertain"; postcondition?: "verified" | "failed" | "unverified" };
export type AppPilotNativeInputExpectation = Readonly<{
  /** The exact model-seen view; for native windows `frameId` is the approved scene digest. */
  view: AppPilotTargetView;
  policy: AppPilotInputBindingPolicy;
  payloadDigest: string;
}>;
export type AppPilotNodeCapabilityFactory = Readonly<{
  observeNative(handle: NonNullable<AppPilotLiveContext["handle"]>, target: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle" | "effect" | "operation">, frame: string, deliver: (observation: unknown) => Promise<unknown>, signal?: AbortSignal): Promise<{ allowed: boolean; reason: string; delivered?: unknown }>;
  /** Non-pixel authenticated discovery over the existing guardian-bound worker; no capture or disclosure. */
  observeUi(handle: NonNullable<AppPilotLiveContext["handle"]>, target: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle" | "effect" | "operation">, frame: string): Promise<{ allowed: boolean; reason: string; discovery?: unknown }>;
  observe<T>(handle: NonNullable<AppPilotLiveContext["handle"]>, target: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle" | "effect" | "operation">, prepare: () => Promise<T>, deliver: (prepared: T) => Promise<void>): Promise<{ allowed: boolean; reason: string }>;
  disclose<T>(handle: NonNullable<AppPilotLiveContext["handle"]>, target: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle" | "effect" | "operation">, prepare: () => Promise<T>, deliver: (prepared: T) => Promise<void>): Promise<{ allowed: boolean; reason: string }>;
  act<T>(handle: NonNullable<AppPilotLiveContext["handle"]>, operation: AppPilotLiveContext["operation"], target: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle" | "effect" | "operation">, prepare: () => Promise<T>, perform: (prepared: T, sequence: number) => Promise<void>, chunks?: number): Promise<{ allowed: boolean; reason: string }>;
  /** Raise the exact approved window before an input that requires foreground. */
  focusTarget?(handle: NonNullable<AppPilotLiveContext["handle"]>, target: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle" | "effect" | "operation">): Promise<{ ok: boolean; reason: string }>;
  actNative(handle: NonNullable<AppPilotLiveContext["handle"]>, target: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle" | "effect" | "operation">, frame: string, intent: InputIntent, expected?: AppPilotNativeInputExpectation): Promise<NativeInputOutcome>;
  lookupEvidence(handle: NonNullable<AppPilotLiveContext["handle"]>, captureId: string, target: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle" | "effect" | "operation">): Promise<{ metadata: EvidenceMetadata; bytes: Buffer }>;
  parentSafeReference(metadata: EvidenceMetadata): Readonly<{ captureId: string; sha256: string; frameId: string; observedFrameId: string; actionId: string; outcome: EvidenceMetadata["outcome"]; width: number; height: number; bounds: EvidenceMetadata["bounds"]; createdAt: number }>;
}>;

/**
 * A human cannot type in Pi and keep another window in front at the same time. After the
 * tool tells the human to bring the approved window forward, discovery is retried for a
 * short bounded window. This never raises focus and never retargets: after the deadline the
 * normal foreground refusal applies.
 */
const HANDOFF_WAIT_MS = 10_000;
const HANDOFF_POLL_MS = 250;
function observationForeground(observation: unknown): boolean {
  return (observation as { window?: { foreground?: unknown } } | undefined)?.window?.foreground === true;
}

async function discoverWithHandoffWait(
  runtime: AppPilotSessionRuntime,
  handle: NonNullable<AppPilotLiveContext["handle"]>,
  target: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle" | "effect" | "operation">,
  frame: string,
  allowed: () => Promise<{ allowed: boolean; reason: string }>,
): Promise<{ ok: true; discovery: NonNullable<ReturnType<typeof decodeDiscovery>> } | { ok: false; reason: string }> {
  const deadline = Date.now() + HANDOFF_WAIT_MS;
  for (;;) {
    const decision = await allowed();
    if (!decision.allowed) return { ok: false, reason: decision.reason };
    const admitted = await runtime.admitNativeGrant(handle, { ...target, effect: "capture", operation: "observe" }, frame);
    if (!admitted.allowed || !admitted.observation) return { ok: false, reason: admitted.reason || "DISCOVERY_DENIED" };
    const discovery = decodeDiscovery(admitted.observation, false);
    if (!discovery?.target) return { ok: false, reason: "INVALID_NATIVE_DISCOVERY_REPLY" };
    if (observationForeground(discovery.observation) || Date.now() >= deadline) return { ok: true, discovery };
    await new Promise<void>((resolve) => { setTimeout(resolve, HANDOFF_POLL_MS); });
    if (!runtime.isCurrent()) return { ok: false, reason: "STALE_RUNTIME_IDENTITY" };
  }
}

async function probeWithHandoffWait(
  runtime: AppPilotSessionRuntime,
  handle: NonNullable<AppPilotLiveContext["handle"]>,
  target: Omit<AppPilotLiveContext, "task" | "provider" | "model" | "handle" | "effect" | "operation">,
  frame: string,
  allowed: () => Promise<{ allowed: boolean; reason: string }>,
  waitForForeground: boolean,
): Promise<{ ok: true; probe: Readonly<{ target: ExactObservedTarget; foreground: boolean }> } | { ok: false; reason: string }> {
  const deadline = Date.now() + HANDOFF_WAIT_MS;
  for (;;) {
    const decision = await allowed();
    if (!decision.allowed) return { ok: false, reason: decision.reason };
    const admitted = await runtime.admitNativeProbe(handle, { ...target, effect: "capture", operation: "observe" }, frame);
    if (!admitted.allowed || !admitted.probe) return { ok: false, reason: admitted.reason || "INPUT_PROBE_DENIED" };
    if (admitted.probe.foreground || !waitForForeground || Date.now() >= deadline) return { ok: true, probe: admitted.probe };
    await new Promise<void>((resolve) => { setTimeout(resolve, HANDOFF_POLL_MS); });
    if (!runtime.isCurrent()) return { ok: false, reason: "STALE_RUNTIME_IDENTITY" };
  }
}

/** Concrete Node composition for provider boundaries; effect classes are selected here, not from model claims. */
export function createAppPilotNodeCapabilityFactory(runtime: AppPilotSessionRuntime): AppPilotNodeCapabilityFactory {
  return Object.freeze({
    focusTarget: (handle, target) => runtime.focusTarget(handle, target),
    observeNative: (handle, target, frame, deliver, signal) => runtime.runOwnedForLifecycle<{ allowed: boolean; reason: string; delivered?: unknown }>(async () => {
      const route = runtime.executionRouteDecision({ operation: "capture", semantics: "inspect", target });
      if (!route.allowed) return { allowed: false, reason: route.code };
      const context = { ...target, effect: "capture" as const, operation: "capture" as const };
      const allowed = async () => {
        if (runtime.isCurrent()) return runtime.adapter.authorize(context, handle).catch(() => ({ allowed: false, reason: "AUTHORITY_RECHECK_FAILED" }));
        // A retired runtime keeps its handle's dead-grant reason instead of relabelling the refusal as an
        // identity fence; this only reports a reason and never revives authority.
        return { allowed: false, reason: await runtime.retiredReason(handle, target) };
      };
      try {
        if (signal?.aborted) { runtime.revoke(handle); return { allowed: false, reason: "CAPTURE_CANCELLED" }; }
        let decision = await allowed();
        if (!decision.allowed) return { allowed: false, reason: decision.reason };
        const handoff = await discoverWithHandoffWait(runtime, handle, target, frame, allowed);
        if (signal?.aborted) { runtime.revoke(handle); return { allowed: false, reason: "CAPTURE_CANCELLED" }; }
        if (!handoff.ok || !runtime.isCurrent()) {
          if (runtime.isCurrent()) runtime.invalidate();
          return { allowed: false, reason: handoff.ok ? "STALE_RUNTIME_IDENTITY" : handoff.reason };
        }
        const discovery = handoff.discovery;
        const observedTarget = discovery.target;
        if (!observedTarget) { runtime.invalidate(); return { allowed: false, reason: "INVALID_NATIVE_DISCOVERY_REPLY" }; }
        const captured = await runtime.admitNativeGrant(handle, { ...target, effect: "capture", operation: "capture" }, frame, observedTarget);
        if (signal?.aborted) { runtime.revoke(handle); return { allowed: false, reason: "CAPTURE_CANCELLED" }; }
        if (!captured.allowed || !captured.observation || !runtime.isCurrent()) {
          if (runtime.isCurrent()) runtime.invalidate();
          return { allowed: false, reason: captured.reason || "CAPTURE_DENIED" };
        }
        const image = decodeCapture(captured.observation, observedTarget);
        if (!image) { runtime.invalidate(); return { allowed: false, reason: "INVALID_NATIVE_CAPTURE_REPLY" }; }
        if (image.privacyCoverage !== NATIVE_PRIVACY_COVERAGE) return { allowed: false, reason: "PRIVACY_COVERAGE_BLOCKED: native inspection cannot establish non-HWND overlay/custom-canvas coverage" };
        const privacyPolicy = runtime.authority.approvedCapturePolicy(handle);
        if (!privacyPolicy || privacyPolicy.windowHandle !== observedTarget.windowHandle || JSON.stringify(privacyPolicy.bounds) !== JSON.stringify(image.bounds)) return { allowed: false, reason: "PRIVACY_COVERAGE_BLOCKED: approved target/window geometry or DPI changed; refresh human mask policy" };
        const prepared = await runtime.prepareRedactedCapture(image, observedTarget.frameId, undefined, signal, privacyPolicy, {
          appId: target.appId, processId: target.processId, processStartTime: String(target.processStartTime), windowHandle: observedTarget.windowHandle,
        });
        const redactedImage = { ...prepared.image, evidence: prepared.evidence, sceneDigest: prepared.sceneDigest, maskedSceneDigest: prepared.maskedSceneDigest };
        decision = await allowed(); // revalidate after redaction/storage and immediately before disclosure
        if (!decision.allowed || !runtime.isCurrent()) return { allowed: false, reason: decision.allowed ? "STALE_RUNTIME_IDENTITY" : decision.reason };
        if (signal?.aborted) { runtime.revoke(handle); return { allowed: false, reason: "CAPTURE_CANCELLED" }; }
        const delivered = await deliver(redactedImage);
        decision = await allowed(); // async delivery may overlap revoke, model switch, or branch replacement
        if (!decision.allowed) return { allowed: false, reason: decision.reason };
        if (!runtime.isCurrent()) return { allowed: false, reason: "STALE_RUNTIME_IDENTITY" };
        return { allowed: true, reason: "GUARDED_VISUAL_DELIVERY_COMPLETED", delivered };
      } catch (error) {
        if (error instanceof Error && error.message.includes("PRIVACY_COVERAGE_BLOCKED")) return { allowed: false, reason: "PRIVACY_COVERAGE_BLOCKED" };
        // A transport/protocol/shape uncertainty invalidates frame state and the worker;
        // it must never be converted into a retry or a model-visible fallback.
        runtime.invalidate();
        return { allowed: false, reason: "NATIVE_OBSERVATION_UNCERTAIN" };
      }
    }, async () => ({ allowed: false, reason: await runtime.retiredReason(handle, target) })),
    observeUi: (handle, target, frame) => runtime.runOwnedForLifecycle<{ allowed: boolean; reason: string; discovery?: unknown }>(async () => {
      const route = runtime.executionRouteDecision({ operation: "observe", semantics: "inspect", target });
      if (!route.allowed) return { allowed: false, reason: route.code };
      const context = { ...target, effect: "capture" as const, operation: "observe" as const };
      const authorize = async () => runtime.isCurrent()
        ? runtime.adapter.authorize(context, handle).catch(() => ({ allowed: false, reason: "AUTHORITY_RECHECK_FAILED" }))
        : { allowed: false, reason: await runtime.retiredReason(handle, target) };
      const decision = await authorize();
      if (!decision.allowed) return { allowed: false, reason: decision.reason };
      // Signed discovery only: no capture admission, evidence write or provider disclosure.
      const admitted = await runtime.admitNativeGrant(handle, context, frame);
      if (!admitted.allowed || !admitted.observation) return { allowed: false, reason: admitted.reason || "OBSERVATION_DENIED" };
      const discovery = decodeDiscovery(admitted.observation, admitted.truncated === true);
      if (!discovery) { runtime.invalidate(); return { allowed: false, reason: "INVALID_NATIVE_DISCOVERY_REPLY" }; }
      const after = await authorize();
      if (!after.allowed || !runtime.isCurrent()) return { allowed: false, reason: after.allowed ? "STALE_RUNTIME_IDENTITY" : after.reason };
      return { allowed: true, reason: admitted.reason, discovery };
    }, async () => ({ allowed: false, reason: await runtime.retiredReason(handle, target) })),
    observe: (handle, target, prepare, deliver) => runtime.adapter.run({ ...target, effect: "capture", operation: "observe" }, handle, prepare, async (prepared) => deliver(prepared)),
    disclose: (handle, target, prepare, deliver) => runtime.adapter.run({ ...target, effect: "capture", operation: "capture" }, handle, prepare, async (prepared) => deliver(prepared)),
    act: (handle, operation, target, prepare, perform, chunks = 1) => runtime.adapter.run({ ...target, effect: "native-action", operation }, handle, prepare, perform, chunks),
    lookupEvidence: (handle, captureId, target) => runtime.readEvidence(captureId, handle, { ...target, effect: "capture", operation: "capture" }),
    parentSafeReference: (metadata) => Object.freeze({ captureId: metadata.captureId, sha256: metadata.sha256, frameId: metadata.frameId, observedFrameId: metadata.observedFrameId, actionId: metadata.actionId, outcome: metadata.outcome, width: metadata.width, height: metadata.height, bounds: Object.freeze({ ...metadata.bounds }), createdAt: metadata.createdAt }),
    actNative: (handle, target, frame, intent, expected) => runtime.runOwnedForLifecycle<NativeInputOutcome>(async () => {
      const action = intent?.action;
      if (!windowsHumanInputAction(action)) return { allowed: false, reason: "INPUT_ACTION_UNSUPPORTED", delivery: "not-delivered" };
      const route = runtime.executionRouteDecision({ operation: action, target });
      if (!route.allowed) return { allowed: false, reason: route.code, delivery: "not-delivered" };
      const context = { ...target, effect: "native-action" as const, operation: action };
      const authorize = () => runtime.adapter.authorize(context, handle).catch(() => ({ allowed: false, reason: "AUTHORITY_RECHECK_FAILED" }));
      let decision = await authorize();
      if (!decision.allowed || !runtime.isCurrent()) return { allowed: false, reason: decision.allowed ? "STALE_RUNTIME_IDENTITY" : decision.reason, delivery: "not-delivered" };
      const uiaView = expected ? expected.view.surface === APP_PILOT_INPUT_SURFACE_WIN32 && expected.view.grounding === "uia" : true;
      if (uiaView) {
        const probed = await probeWithHandoffWait(runtime, handle, target, frame, authorize, action !== "focus" && action !== "detach");
        if (!probed.ok || !runtime.isCurrent()) return { allowed: false, reason: probed.ok ? "STALE_RUNTIME_IDENTITY" : probed.reason, delivery: "not-delivered" };
        const p = probed.probe;
        const capturedTarget = Object.freeze({ ...p.target });
        if (expected) {
          const capturedAtMs = windowsTicksToEpochMs(p.target.capturedAtUtcTicks);
          const probe = Object.freeze({
            observedAt: Date.now(), surface: expected.view.surface, surfaceId: expected.view.surfaceId, surfaceGeneration: expected.view.surfaceGeneration,
            tabId: null, frameId: p.target.frameId, frameCapturedAt: capturedAtMs, targetId: expected.view.targetId, processId: expected.view.processId,
            processStartTime: expected.view.processStartTime, origin: expected.view.origin,
            contentRect: { x: p.target.x, y: p.target.y, width: p.target.width, height: p.target.height }, dpiX: p.target.dpiX, dpiY: p.target.dpiY,
            foreground: p.foreground, modal: "approved-target" as const, backend: expected.policy.backend, guardian: expected.policy.guardian,
            containment: "unproven" as const, payloadDigest: expected.payloadDigest,
          });
          const drift = recheckInputDelivery(probe, { view: expected.view, operation: action, policy: expected.policy, payloadDigest: expected.payloadDigest, now: Date.now() });
          if (drift) return { allowed: false, reason: drift.requiresFreshObservation ? "REFRESH_REQUIRED" : drift.code, delivery: "not-delivered" };
        }
        const proposalCheck = evaluateWindowsInput(capturedTarget, intent);
        if (!proposalCheck.allowed) return { allowed: false, reason: proposalCheck.code, delivery: "not-delivered" };
        decision = await authorize();
        if (!decision.allowed || !runtime.isCurrent()) return { allowed: false, reason: decision.allowed ? "STALE_RUNTIME_IDENTITY" : decision.reason, delivery: "not-delivered" };
        const outcome = await runtime.admitNativeInput(handle, context, frame, capturedTarget, intent);
        if (outcome.delivery !== "no-input") await runtime.logAction(action, capturedTarget.frameId, actionOutcome(outcome.delivery)).catch(() => {});
        if (outcome.delivery !== "delivered") return outcome;
        const afterAction = await authorize();
        if (!afterAction.allowed || !runtime.isCurrent()) return { allowed: false, reason: "AUTHORITY_REVOKED_AFTER_ACTION", delivery: "uncertain" };
        return outcome;
      }
      // Discovery and pixel capture are independently authorized; neither is inferred from the action grant.
      const handoff = await discoverWithHandoffWait(runtime, handle, target, frame, authorize);
      if (!handoff.ok || !runtime.isCurrent()) return { allowed: false, reason: handoff.ok ? "STALE_RUNTIME_IDENTITY" : handoff.reason, delivery: "not-delivered" };
      const found = handoff.discovery;
      const observedTarget = found.target;
      if (!observedTarget) { runtime.invalidate(); return { allowed: false, reason: "INVALID_NATIVE_DISCOVERY_REPLY", delivery: "not-delivered" }; }
      const capture = await runtime.admitNativeGrant(handle, { ...target, effect: "capture", operation: "capture" }, frame, observedTarget);
      if (!capture.allowed || !capture.observation || !runtime.isCurrent()) return { allowed: false, reason: capture.reason || "CAPTURE_DENIED", delivery: "not-delivered" };
      const image = decodeCapture(capture.observation, observedTarget);
      if (!image || image.privacyCoverage !== NATIVE_PRIVACY_COVERAGE) { runtime.invalidate(); return { allowed: false, reason: "INVALID_NATIVE_CAPTURE_REPLY", delivery: "not-delivered" }; }
      // Input frame validation uses this capture only in bounded memory; it is neither stored nor disclosed.
      const capturedTarget = Object.freeze({ ...observedTarget, frameId: image.frameId, capturedAtUtcTicks: image.capturedAtUtcTicks });
      // Existing modules enforce the model-seen scene; v1 compares the fresh capture to the
      // approved scene digest exactly (no volatile carve-out) and refuses rather than retargeting.
      if (expected) {
        const uiaView = expected.view.grounding === "uia";
        const freshScene = canonicalSceneDigest(Buffer.from(image.bytes, "base64"), image.width, image.height);
        if (!uiaView && freshScene !== expected.view.frameId) return { allowed: false, reason: "REFRESH_REQUIRED", delivery: "not-delivered" };
        const capturedAtMs = windowsTicksToEpochMs(image.capturedAtUtcTicks);
        // The discovery snapshot is the host-owned observation; an absent or non-boolean
        // foreground fact fails closed rather than being assumed.
        const observedForeground = (found.observation as { window?: { foreground?: unknown } } | undefined)?.window?.foreground === true;
        const probe = Object.freeze({
          observedAt: Date.now(), surface: expected.view.surface, surfaceId: expected.view.surfaceId, surfaceGeneration: expected.view.surfaceGeneration,
          tabId: null, frameId: uiaView ? image.frameId : freshScene, frameCapturedAt: capturedAtMs, targetId: expected.view.targetId, processId: expected.view.processId,
          processStartTime: expected.view.processStartTime, origin: expected.view.origin, contentRect: image.bounds, dpiX: image.bounds.dpiX, dpiY: image.bounds.dpiY,
          foreground: observedForeground, modal: "approved-target" as const, backend: expected.policy.backend, guardian: expected.policy.guardian,
          containment: "unproven" as const, payloadDigest: expected.payloadDigest,
        });
        const drift = recheckInputDelivery(probe, { view: expected.view, operation: action, policy: expected.policy, payloadDigest: expected.payloadDigest, now: Date.now() });
        if (drift) return { allowed: false, reason: drift.requiresFreshObservation ? "REFRESH_REQUIRED" : drift.code, delivery: "not-delivered" };
      }
      // Fresh target/frame/DPI policy is evaluated by the Windows backend, never inline here.
      const proposalCheck = evaluateWindowsInput(capturedTarget, intent);
      if (!proposalCheck.allowed) return { allowed: false, reason: proposalCheck.code, delivery: "not-delivered" };
      decision = await authorize();
      if (!decision.allowed || !runtime.isCurrent()) return { allowed: false, reason: decision.allowed ? "STALE_RUNTIME_IDENTITY" : decision.reason, delivery: "not-delivered" };
      const outcome = await runtime.admitNativeInput(handle, context, frame, capturedTarget, intent);
      if (outcome.delivery !== "no-input") await runtime.logAction(action, capturedTarget.frameId, actionOutcome(outcome.delivery)).catch(() => {});
      // The input may have landed while authority or session identity changed underneath it:
      // that is uncertain delivery, never a clean pass and never a claimed clean rollback.
      if (outcome.delivery !== "delivered") return outcome;
      const afterAction = await authorize();
      if (!afterAction.allowed || !runtime.isCurrent()) return { allowed: false, reason: "AUTHORITY_REVOKED_AFTER_ACTION", delivery: "uncertain" };
      return outcome;
    }, async () => ({ allowed: false, reason: await runtime.retiredReason(handle, target), delivery: "not-delivered" as const })),
  });
}

/** Preserve the bounded native focus cause; only real permission failures become FOCUS_NOT_AUTHORIZED. */
export function focusRefusalCode(reason: string | undefined): string {
  if (!reason) return "FOCUS_UNAVAILABLE";
  if (reason === "FOCUS_NOT_CONFIRMED") return reason;
  if (reason === "NO_LIVE_GRANT" || reason === "GRANT_EXPIRED" || reason === "FOCUS_NOT_AUTHORIZED" || reason === "ROLE_CEILING_DENIED" || reason === "NO_LIVE_OBSERVATION_GRANT" || reason === "AUTHORITY_REVOKED_DURING_NATIVE_ADMISSION") return "FOCUS_NOT_AUTHORIZED";
  if (/^[A-Z0-9_]{1,64}$/u.test(reason)) return reason;
  return "FOCUS_FAILED";
}

export function parseConsentProposal(args: string): Omit<ConsentRequest, "task" | "environmentId" | "provider" | "model"> | undefined {
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    if (["task", "environmentId", "provider", "model", "approved", "grantId", "rootId", "taskId", "attemptId", "sessionId"].some((key) => Object.hasOwn(parsed, key))) return undefined;
    const proposal = parsed;
    if (Object.keys(proposal).some((key) => !["appId", "executable", "processId", "processStartTime", "data", "capturePolicy", "origins", "operations", "lifetimeMs", "exactAction"].includes(key))) return undefined;
    return proposal as Omit<ConsentRequest, "task" | "environmentId" | "provider" | "model">;
  } catch { return undefined; }
}
function snapshot(host: RuntimeHost, generation: string): Snapshot {
  return { sessionId: host.sessionManager.getSessionId(), cwd: host.sessionManager.getCwd() || host.cwd, model: host.model?.id ?? "", provider: host.model?.provider ?? "", branch: host.sessionManager.getBranchId?.() ?? null, epoch: String(host.sessionManager.getRuntimeEpoch?.() ?? "stable"), generation };
}
function sameSnapshot(a: Snapshot, b: Snapshot): boolean { return a.sessionId === b.sessionId && normalizePath(a.cwd) === normalizePath(b.cwd) && a.model === b.model && a.provider === b.provider && a.branch === b.branch && a.epoch === b.epoch && a.generation === b.generation; }
function actionOutcome(delivery: NativeInputOutcome["delivery"]): "captured" | "blocked" | "failed" {
  if (delivery === "delivered") return "captured";
  if (delivery === "uncertain") return "failed";
  return "blocked";
}
/** Bounded single-line frame label: no control code point is accepted. */
function isFrameLabel(value: string): boolean {
  if (typeof value !== "string" || value.length < 1 || value.length > 256) return false;
  for (const character of value) { const code = character.codePointAt(0) ?? 0; if (code < 0x20) return false; }
  return true;
}
function normalizePath(value: string): string { return value.replaceAll("\\", "/").replace(/\/$/u, "").toLowerCase(); }
function environmentId(cwd: string): string { return `standalone:${createHash("sha256").update(normalizePath(cwd)).digest("hex").slice(0, 24)}`; }
