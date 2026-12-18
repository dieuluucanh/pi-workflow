/**
 * Platform-neutral AppPilot backend boundary.
 *
 * The shared core (runtime, hosted closure, contracts) depends only on this
 * interface and its capability ledger. Every OS-specific fact — Windows HWND /
 * PE / guardian / path / observation / input / cleanup — lives behind an
 * implementation such as `windows-backend.ts`. This module is pure: no
 * filesystem, PATH, registry, environment, shell, process or network access, so
 * it is also safe inside the bounded hosted payload.
 */
import {
  isNativeCapability,
  NATIVE_CAPABILITIES,
  selectNativePlatform,
  type NativeCapability,
  type NativeCapabilityList,
  type NativePlatformDescriptor,
  type NativePlatformSelection,
} from "./native-platforms.ts";

export const APP_PILOT_BACKEND_CONTRACT_VERSION = 1 as const;
export type AppPilotBackendMode = "standalone" | "managed" | "hosted";
export type AppPilotBackendEffect = "observation" | "capture" | "input" | "launch";
export const APP_PILOT_BACKEND_EFFECTS: readonly AppPilotBackendEffect[] = Object.freeze(["observation", "capture", "input", "launch"]);
export const APP_PILOT_ACTION_LIMIT_DEFAULT = 1000;
export const APP_PILOT_ACTION_LIMIT_MAX = 10_000;

export type AppPilotBackendAssetPlan = Readonly<{
  /** Exact trusted bundle directory; never resolved through PATH or a caller path. */
  root: string;
  executable: string;
  helper: string;
  protocol: number;
  /** True only when the raw bytes were hashed and the PE helper identity verified. */
  verified: boolean;
  source: "verified-package-bundle" | "injected-test-transport";
}>;

/** Honest per-operation execution support; missing proof is never permission. */
export type AppPilotExecutionSupport = Readonly<{
  localBackgroundControl: "qualified" | "unsupported";
  isolatedControl: "qualified" | "unsupported";
  targetOnlyObservation: "qualified" | "unverified" | "unsupported";
  keyboardFidelity: "qualified" | "unverified" | "unsupported";
}>;
const NO_EXECUTION_SUPPORT: AppPilotExecutionSupport = Object.freeze({
  localBackgroundControl: "unsupported",
  isolatedControl: "unsupported",
  targetOnlyObservation: "unsupported",
  keyboardFidelity: "unsupported",
});
const NATIVE_FOREGROUND_EXECUTION_SUPPORT: AppPilotExecutionSupport = Object.freeze({
  localBackgroundControl: "unsupported",
  isolatedControl: "unsupported",
  targetOnlyObservation: "unverified",
  keyboardFidelity: "unverified",
});

/** A route that cannot keep unrelated operator activity usable and reserve only the target must refuse first. */
export function concurrentUseRefusal(descriptor: Pick<AppPilotBackendDescriptor, "available" | "operationSupport">): "CONCURRENT_USE_UNSUPPORTED" | undefined {
  if (!descriptor.available) return "CONCURRENT_USE_UNSUPPORTED";
  return descriptor.operationSupport.localBackgroundControl === "qualified" || descriptor.operationSupport.isolatedControl === "qualified"
    ? undefined : "CONCURRENT_USE_UNSUPPORTED";
}

export type AppPilotBackendDescriptor = Readonly<{
  contract: typeof APP_PILOT_BACKEND_CONTRACT_VERSION;
  mode: AppPilotBackendMode;
  available: boolean;
  code: string;
  platform: string;
  arch: string;
  protocol: number | null;
  capabilities: NativeCapabilityList;
  unavailableCapabilities: readonly Readonly<{ capability: string; code: string }>[];
  effects: Readonly<Record<AppPilotBackendEffect, boolean>>;
  /** Per-operation execution support; verifies the concurrent-use contract rather than implying it. */
  operationSupport: AppPilotExecutionSupport;
  resolution: NativePlatformDescriptor["resolution"] | null;
  assets: Readonly<{ bundle: string; helper: string; executableFormat: string }> | null;
}>;

export type AppPilotCapabilityDecision = Readonly<{
  allowed: boolean;
  reason: string;
  capability?: string;
  used: number;
  remaining: number;
}>;

export type AppPilotBackendSessionInput = Readonly<{
  sessionId: string;
  generation: string;
  maxActions?: number;
  /** Capabilities this session will actually use; unimplemented ones refuse at open. */
  required?: readonly string[];
}>;

export type AppPilotSessionSnapshot = Readonly<{
  sessionId: string;
  generation: string;
  mode: AppPilotBackendMode;
  maxActions: number;
  used: number;
  remaining: number;
  retired: string | null;
  capabilities: NativeCapabilityList;
  byCapability: Readonly<Record<string, number>>;
}>;

export interface AppPilotBackendSession {
  readonly sessionId: string;
  readonly generation: string;
  capabilities(): NativeCapabilityList;
  require(capability: string): AppPilotCapabilityDecision;
  consume(capability: string): AppPilotCapabilityDecision;
  snapshot(): AppPilotSessionSnapshot;
  retire(reason?: string): string;
}

export interface AppPilotBackend {
  describe(): AppPilotBackendDescriptor;
  openSession(input: AppPilotBackendSessionInput): AppPilotBackendSession;
  resolveAssets(executable: string, options?: Readonly<{ trustTransport?: boolean }>): Promise<AppPilotBackendAssetPlan>;
}

export type AppPilotBackendErrorCode =
  | "APP_PILOT_BACKEND_UNAVAILABLE"
  | "APP_PILOT_BACKEND_SESSION_INVALID"
  | "NATIVE_PLATFORM_UNSUPPORTED"
  | "NATIVE_ARCHITECTURE_UNSUPPORTED"
  | "NATIVE_PROTOCOL_UNSUPPORTED"
  | "NATIVE_CAPABILITY_UNKNOWN"
  | "NATIVE_CAPABILITY_UNAVAILABLE";

export class AppPilotBackendError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(`${code}: ${message}`); this.code = code; this.name = "AppPilotBackendError"; }
}

const boundedText = (value: unknown, max = 128): value is string => typeof value === "string" && value.length > 0 && value.length <= max;
export { isNativeCapability } from "./native-platforms.ts";

const EFFECT_CAPABILITIES: Readonly<Record<AppPilotBackendEffect, NativeCapability>> = Object.freeze({ observation: "observe", capture: "capture", input: "input", launch: "launch" });
export const capabilityForEffect = (effect: AppPilotBackendEffect): NativeCapability => EFFECT_CAPABILITIES[effect];

export function effectsForCapabilities(capabilities: NativeCapabilityList): Readonly<Record<AppPilotBackendEffect, boolean>> {
  const has = (capability: NativeCapability) => capabilities.includes(capability);
  return Object.freeze({ observation: has("observe"), capture: has("capture"), input: has("input"), launch: has("launch") });
}

const unavailableEffects = (): Readonly<Record<AppPilotBackendEffect, boolean>> => Object.freeze({ observation: false, capture: false, input: false, launch: false });

/**
 * Build a descriptor for one selected table tuple. An unavailable selection
 * exposes no capability, no effect and no asset plan — an unqualified platform
 * can therefore never be treated as a degraded Windows backend.
 */
export function platformBackendDescriptor(
  mode: Exclude<AppPilotBackendMode, "hosted">,
  selection: NativePlatformSelection,
  effects?: Partial<Record<AppPilotBackendEffect, boolean>>,
): AppPilotBackendDescriptor {
  if (!selection.available) {
    return Object.freeze({
      contract: APP_PILOT_BACKEND_CONTRACT_VERSION,
      mode,
      available: false as const,
      code: selection.code,
      platform: selection.platform,
      arch: selection.arch,
      protocol: null,
      capabilities: Object.freeze([] as NativeCapability[]),
      unavailableCapabilities: Object.freeze(NATIVE_CAPABILITIES.map((capability) => Object.freeze({ capability, code: "NATIVE_PLATFORM_UNAVAILABLE" }))),
      effects: unavailableEffects(),
      operationSupport: NO_EXECUTION_SUPPORT,
      resolution: null,
      assets: null,
    });
  }
  const capabilities = Object.freeze([...selection.descriptor.capabilities]);
  const derived = effectsForCapabilities(capabilities);
  const resolvedEffects = Object.freeze({
    observation: effects?.observation ?? derived.observation,
    capture: effects?.capture ?? derived.capture,
    input: effects?.input ?? derived.input,
    launch: effects?.launch ?? derived.launch,
  });
  return Object.freeze({
    contract: APP_PILOT_BACKEND_CONTRACT_VERSION,
    mode,
    available: true as const,
    code: "NATIVE_BACKEND_AVAILABLE",
    platform: selection.descriptor.platform,
    arch: selection.descriptor.architecture,
    protocol: selection.descriptor.protocol,
    capabilities,
    unavailableCapabilities: Object.freeze(selection.descriptor.unavailableCapabilities.map((capability) => Object.freeze({ capability, code: "NATIVE_CAPABILITY_UNAVAILABLE" }))),
    effects: resolvedEffects,
    operationSupport: capabilities.length > 0 ? NATIVE_FOREGROUND_EXECUTION_SUPPORT : NO_EXECUTION_SUPPORT,
    resolution: selection.descriptor.resolution,
    assets: Object.freeze({ bundle: selection.descriptor.bundle, helper: selection.descriptor.helper, executableFormat: selection.descriptor.executableFormat }),
  });
}

/** Per-session capability ledger: the only place effect/cap accounting happens. */
export class AppPilotSessionCapabilities implements AppPilotBackendSession {
  readonly sessionId: string;
  readonly generation: string;
  readonly #mode: AppPilotBackendMode;
  readonly #capabilities: readonly NativeCapability[];
  readonly #maxActions: number;
  readonly #counts = new Map<NativeCapability, number>();
  #used = 0;
  #retired: string | undefined;

  constructor(input: AppPilotBackendSessionInput & Readonly<{ mode?: AppPilotBackendMode; capabilities?: readonly string[]; retired?: string }>) {
    if (!input || typeof input !== "object" || !boundedText(input.sessionId) || !boundedText(input.generation)) {
      throw new AppPilotBackendError("APP_PILOT_BACKEND_SESSION_INVALID", "backend session requires bounded sessionId and generation");
    }
    const maxActions = input.maxActions ?? APP_PILOT_ACTION_LIMIT_DEFAULT;
    if (!Number.isSafeInteger(maxActions) || maxActions < 1 || maxActions > APP_PILOT_ACTION_LIMIT_MAX) {
      throw new AppPilotBackendError("APP_PILOT_BACKEND_SESSION_INVALID", `maxActions must be 1..${APP_PILOT_ACTION_LIMIT_MAX}`);
    }
    const capabilities = input.capabilities ?? (NATIVE_CAPABILITIES as NativeCapabilityList);
    if (!Array.isArray(capabilities) || capabilities.length > NATIVE_CAPABILITIES.length || capabilities.some((capability) => !isNativeCapability(capability)) || new Set(capabilities).size !== capabilities.length) {
      throw new AppPilotBackendError("APP_PILOT_BACKEND_SESSION_INVALID", "session capabilities must be unique known native capabilities");
    }
    this.sessionId = input.sessionId;
    this.generation = input.generation;
    this.#mode = input.mode ?? "standalone";
    this.#capabilities = Object.freeze([...capabilities]);
    this.#maxActions = maxActions;
    if (input.retired !== undefined) this.#retired = boundedText(input.retired) ? input.retired : "SESSION_RETIRED";
  }

  capabilities(): NativeCapabilityList { return this.#capabilities; }

  #decision(allowed: boolean, reason: string, capability?: string): AppPilotCapabilityDecision {
    return Object.freeze({ allowed, reason, ...(capability === undefined ? {} : { capability }), used: this.#used, remaining: Math.max(0, this.#maxActions - this.#used) });
  }

  /** Does the session hold this capability and budget, without consuming anything. */
  require(capability: string): AppPilotCapabilityDecision {
    if (this.#retired) return this.#decision(false, "SESSION_CAPABILITIES_RETIRED", capability);
    if (!isNativeCapability(capability)) return this.#decision(false, "CAPABILITY_UNKNOWN", capability);
    if (!this.#capabilities.includes(capability)) return this.#decision(false, "CAPABILITY_UNAVAILABLE", capability);
    if (this.#used >= this.#maxActions) return this.#decision(false, "APP_PILOT_ACTION_LIMIT_REACHED", capability);
    return this.#decision(true, "CAPABILITY_AVAILABLE", capability);
  }

  /** Require then account exactly one effect of this capability. Refusals consume nothing. */
  consume(capability: string): AppPilotCapabilityDecision {
    const required = this.require(capability);
    if (!required.allowed) return required;
    const known = capability as NativeCapability;
    this.#used += 1;
    this.#counts.set(known, (this.#counts.get(known) ?? 0) + 1);
    return this.#decision(true, "CAPABILITY_GRANTED", capability);
  }

  snapshot(): AppPilotSessionSnapshot {
    const byCapability: Record<string, number> = {};
    for (const capability of this.#capabilities) byCapability[capability] = this.#counts.get(capability) ?? 0;
    return Object.freeze({
      sessionId: this.sessionId,
      generation: this.generation,
      mode: this.#mode,
      maxActions: this.#maxActions,
      used: this.#used,
      remaining: Math.max(0, this.#maxActions - this.#used),
      retired: this.#retired ?? null,
      capabilities: this.#capabilities,
      byCapability: Object.freeze(byCapability),
    });
  }

  /** Idempotent: the first bounded reason wins and no unpaid effect becomes available again. */
  retire(reason = "SESSION_RETIRED"): string {
    if (!this.#retired) this.#retired = boundedText(reason) ? reason : "SESSION_RETIRED";
    return this.#retired;
  }
}

/** A backend that explicitly exposes nothing (absent platform, hosted slice, refusal). */
export function createUnavailableAppPilotBackend(code: string, message: string, mode: AppPilotBackendMode = "standalone"): AppPilotBackend {
  const descriptor: AppPilotBackendDescriptor = Object.freeze({
    contract: APP_PILOT_BACKEND_CONTRACT_VERSION,
    mode,
    available: false,
    code,
    platform: "unknown",
    arch: "unknown",
    protocol: null,
    capabilities: Object.freeze([] as NativeCapability[]),
    unavailableCapabilities: Object.freeze(NATIVE_CAPABILITIES.map((capability) => Object.freeze({ capability, code }))),
    effects: unavailableEffects(),
    operationSupport: NO_EXECUTION_SUPPORT,
    resolution: null,
    assets: null,
  });
  const fail = (): never => { throw new AppPilotBackendError(code, message); };
  return Object.freeze({
    describe: () => descriptor,
    openSession: fail,
    async resolveAssets(): Promise<AppPilotBackendAssetPlan> { return fail(); },
  });
}

/** Hosted payload descriptor: the bounded hosted slice owns no native capability. */
export const HOSTED_RUNTIME_BACKEND: AppPilotBackendDescriptor = Object.freeze({
  contract: APP_PILOT_BACKEND_CONTRACT_VERSION,
  mode: "hosted",
  available: false,
  code: "HOSTED_PAYLOAD_HAS_NO_NATIVE_BACKEND",
  platform: "portable",
  arch: "portable",
  protocol: null,
  capabilities: Object.freeze([] as NativeCapability[]),
  unavailableCapabilities: Object.freeze(NATIVE_CAPABILITIES.map((capability) => Object.freeze({ capability, code: "HOSTED_PAYLOAD_HAS_NO_NATIVE_BACKEND" }))),
  effects: unavailableEffects(),
  operationSupport: NO_EXECUTION_SUPPORT,
  resolution: null,
  assets: null,
});

/** Resolve a session against a descriptor; unavailable descriptors refuse open. */
export function openBackendSession(descriptor: AppPilotBackendDescriptor, input: AppPilotBackendSessionInput): AppPilotBackendSession {
  if (!descriptor.available) throw new AppPilotBackendError(descriptor.code, `${descriptor.platform}/${descriptor.arch} exposes no AppPilot native backend`);
  if (input.required?.length) {
    const selection = selectNativePlatform({ platform: descriptor.platform, arch: descriptor.arch, protocol: descriptor.protocol ?? undefined, required: input.required });
    if (!selection.available) throw new AppPilotBackendError(selection.code, selection.message);
  }
  return new AppPilotSessionCapabilities({ ...input, mode: descriptor.mode, capabilities: descriptor.capabilities });
}
