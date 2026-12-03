/**
 * Workflow Extension — host Build-composition port.
 *
 * An in-process Orchestrator Build child must be the SAME Build the host would
 * start directly for that root: same executable tools, loaders, built-ins,
 * skills, trust, policy, model and execution services. The pinned SDK cannot
 * reconstruct the host's launch composition from `ExtensionContext`, and
 * guessing from the parent's active tool names would produce a child that looks
 * like Build but silently lacks capabilities (pi-lens, MCP, deferred tools).
 *
 * The host therefore attests and supplies the recipe. This module is pure: it
 * validates the port/plan and produces a typed refusal. It never creates a
 * session and never guesses a capability.
 */

export const BUILD_COMPOSITION_VERSION = 1 as const;

/** Host services a trustworthy in-process Build child needs. */
export interface BuildCompositionCapabilities {
  /** The host keeps a session alive long enough to receive a report. */
  persistentSession: boolean;
  /** Interactive permission dialogs can be scoped to the child's UI bridge. */
  interactivePermissionUi: boolean;
  /** Project trust can be resolved for the exact row root, not inherited. */
  perRootTrust: boolean;
  /** The host can report the real callable/active tool sets after startup. */
  toolVerification: boolean;
}

export type BuildCompositionRefusalCode =
  | "build_composition_missing"
  | "build_composition_incompatible"
  | "build_composition_unsupported_host"
  | "build_composition_incomplete"
  | "build_composition_unresolved"
  | "build_composition_trust_unresolved"
  | "build_composition_changed";

export interface BuildCompositionRefusal {
  ok: false;
  code: BuildCompositionRefusalCode;
  reason: string;
}

export interface BuildCompositionRequest {
  /** Absolute root the row works in; trust and cwd are resolved for it. */
  root: string;
  agentDir: string;
  /** The child session id, so a host can key fresh runtime state by attempt. */
  sessionId?: string;
  purpose: "orchestrator_child";
}

/**
 * A resolved recipe for one fresh child session. Every function must be safe to
 * call once per child; a host that can only return a shared mutable loader must
 * fail closed instead.
 */
export interface BuildCompositionPlan {
  version: typeof BUILD_COMPOSITION_VERSION;
  /** Opaque host identity for this composition (launch flags/profile/trust). */
  generation: string;
  capabilities: BuildCompositionCapabilities;
  /**
   * Whether the host's trust decision for this exact root permits project
   * resources. Never inferred from a different root.
   */
  projectTrusted: boolean;
  /** Executable custom tools direct Build registers (fresh instances are OK). */
  customTools?: unknown[];
  /** Initial active tools. Omitted means "the host's normal Build defaults". */
  initialTools?: string[];
  /** Tools direct Build removes from the registry entirely. */
  excludeTools?: string[];
  /** Create the resource loader direct Build would use for this root. */
  createResourceLoader: (input: {
    cwd: string;
    agentDir: string;
    settingsManager?: unknown;
    appendSystemPrompt?: string[];
  }) => unknown;
  /**
   * Shut down a child session through the host runtime (so extension
   * `session_shutdown` handlers, MCP connections and subprocesses are awaited),
   * not only `AgentSession.dispose()`. Optional: a host that cannot attest it
   * still runs, but cleanup is then the SDK`s own.
   */
  disposeSession?: (session: unknown) => void | Promise<void>;
  /** Model/thinking direct Build resolves, when it overrides the role default. */
  model?: { provider: string; id: string; thinking?: string };
}

export type BuildCompositionResolution =
  | { ok: true; plan: BuildCompositionPlan }
  | BuildCompositionRefusal;

/**
 * The host adapter contract. A host registers
 * `createWorkflowHostExtension({ buildComposition })`; the port is the only
 * production seam that can authorize ordinary Orchestrator execution.
 */
export interface BuildCompositionPort {
  version: number;
  /**
   * Affirmative attestation for THIS host. Returning undefined/partial data is
   * a refusal, never an implicit default.
   */
  describe: () =>
    | { host: string; capabilities?: Partial<BuildCompositionCapabilities> }
    | undefined;
  /**
   * Resolve the composition direct Build would use for the requested root now.
   * Must be side-effect-light: the child session is created later, once, by the
   * controller.
   */
  resolve: (
    input: BuildCompositionRequest,
  ) => Promise<BuildCompositionResolution> | BuildCompositionResolution;
}

/** The host facts the extension can observe for itself. */
export interface HostRuntimeFacts {
  /** False for a one-shot print/JSON host that exits after the prompt. */
  persistentSession: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeCapabilities(
  value: unknown,
): BuildCompositionCapabilities | undefined {
  if (!isRecord(value)) return undefined;
  const caps = value as Record<string, unknown>;
  if (
    caps.persistentSession !== true ||
    caps.interactivePermissionUi !== true ||
    caps.perRootTrust !== true ||
    caps.toolVerification !== true
  ) {
    return undefined;
  }
  return {
    persistentSession: true,
    interactivePermissionUi: true,
    perRootTrust: true,
    toolVerification: true,
  };
}

/** Validate a resolved plan, refusing anything unverifiable. */
export function validateBuildCompositionPlan(
  value: unknown,
): { ok: true; plan: BuildCompositionPlan } | BuildCompositionRefusal {
  if (!isRecord(value)) {
    return {
      ok: false,
      code: "build_composition_incomplete",
      reason: "the host returned no Build composition plan",
    };
  }
  if (value.version !== BUILD_COMPOSITION_VERSION) {
    return {
      ok: false,
      code: "build_composition_incompatible",
      reason: `the host Build composition is version ${String(
        value.version,
      )}; this extension requires ${BUILD_COMPOSITION_VERSION}`,
    };
  }
  if (!nonEmptyString(value.generation)) {
    return {
      ok: false,
      code: "build_composition_incomplete",
      reason:
        "the Build composition has no generation identity, so a stale composition could not be detected",
    };
  }
  const capabilities = normalizeCapabilities(value.capabilities);
  if (!capabilities) {
    return {
      ok: false,
      code: "build_composition_unsupported_host",
      reason:
        "this host cannot attest the persistent session, scoped permission UI, per-root trust and tool verification that a normal Build child needs",
    };
  }
  if (typeof value.projectTrusted !== "boolean") {
    return {
      ok: false,
      code: "build_composition_trust_unresolved",
      reason:
        "the host did not resolve project trust for this exact root; an inherited or default trust decision is not acceptable",
    };
  }
  if (typeof value.createResourceLoader !== "function") {
    return {
      ok: false,
      code: "build_composition_incomplete",
      reason:
        "the Build composition cannot create a fresh resource loader for the child",
    };
  }
  if (value.initialTools !== undefined) {
    if (
      !Array.isArray(value.initialTools) ||
      value.initialTools.some((tool) => !nonEmptyString(tool))
    ) {
      return {
        ok: false,
        code: "build_composition_incomplete",
        reason: "the Build composition initial tool set is malformed",
      };
    }
  }
  if (value.excludeTools !== undefined) {
    if (
      !Array.isArray(value.excludeTools) ||
      value.excludeTools.some((tool) => !nonEmptyString(tool))
    ) {
      return {
        ok: false,
        code: "build_composition_incomplete",
        reason: "the Build composition excluded tool set is malformed",
      };
    }
  }
  if (value.customTools !== undefined && !Array.isArray(value.customTools)) {
    return {
      ok: false,
      code: "build_composition_incomplete",
      reason: "the Build composition custom tool list is malformed",
    };
  }
  // SAFETY: every field read above is validated to the plan's shape (version,
  // generation, capabilities, trust, loader factory and optional lists), so the
  // remaining properties are carried through unchanged.
  return { ok: true, plan: value as unknown as BuildCompositionPlan };
}

/** Validate the port itself before any child allocation or round charge. */
export function validateBuildCompositionPort(
  port: unknown,
  host: HostRuntimeFacts,
): { ok: true; port: BuildCompositionPort } | BuildCompositionRefusal {
  if (!port) {
    return {
      ok: false,
      code: "build_composition_missing",
      reason:
        "this host registered the stock Workflow extension without a Build-composition port, so an Orchestrator child could not be a normal Build session. Direct Build is unaffected; the host must register `createWorkflowHostExtension({ buildComposition })`. Nothing was dispatched.",
    };
  }
  if (!isRecord(port) || typeof port.resolve !== "function") {
    return {
      ok: false,
      code: "build_composition_incompatible",
      reason:
        "the registered Build-composition port has no `resolve` function; nothing was dispatched.",
    };
  }
  if (port.version !== BUILD_COMPOSITION_VERSION) {
    return {
      ok: false,
      code: "build_composition_incompatible",
      reason: `the registered Build-composition port is version ${String(
        port.version,
      )}; this extension requires ${BUILD_COMPOSITION_VERSION}. Nothing was dispatched.`,
    };
  }
  if (typeof port.describe !== "function") {
    return {
      ok: false,
      code: "build_composition_incompatible",
      reason:
        "the registered Build-composition port cannot attest host capabilities; nothing was dispatched.",
    };
  }
  let described: ReturnType<BuildCompositionPort["describe"]>;
  try {
    described = port.describe();
  } catch (error: unknown) {
    return {
      ok: false,
      code: "build_composition_incompatible",
      reason: `the Build-composition port failed to attest the host: ${
        error instanceof Error ? error.message : String(error)
      }. Nothing was dispatched.`,
    };
  }
  if (!isRecord(described) || !nonEmptyString(described.host)) {
    return {
      ok: false,
      code: "build_composition_unsupported_host",
      reason:
        "the host did not identify itself as a Build-composition host; nothing was dispatched.",
    };
  }
  if (!normalizeCapabilities(described.capabilities)) {
    return {
      ok: false,
      code: "build_composition_unsupported_host",
      reason:
        "the host cannot attest the persistent session, scoped permission UI, per-root trust and tool verification that a normal Build child needs. Nothing was dispatched.",
    };
  }
  if (!host.persistentSession) {
    return {
      ok: false,
      code: "build_composition_unsupported_host",
      reason:
        "this one-shot host exits after the prompt and cannot receive a child report; direct Build remains available. Nothing was dispatched.",
    };
  }
  // SAFETY: the port's version, describe and resolve surface were validated
  // above; extra host fields are opaque and never read by this module.
  return { ok: true, port: port as unknown as BuildCompositionPort };
}

/**
 * Resolve and validate the plan for one row root. `generation` identifies the
 * authorization snapshot; a later recheck compares it.
 */
export async function resolveBuildComposition(input: {
  port: BuildCompositionPort;
  request: BuildCompositionRequest;
}): Promise<BuildCompositionResolution> {
  let resolved: BuildCompositionResolution;
  try {
    resolved = await input.port.resolve(input.request);
  } catch (error: unknown) {
    return {
      ok: false,
      code: "build_composition_unresolved",
      reason: `the host could not resolve its Build composition for ${
        input.request.root
      }: ${error instanceof Error ? error.message : String(error)}. Nothing was dispatched.`,
    };
  }
  if (!isRecord(resolved) || resolved.ok !== true) {
    const record: Record<string, unknown> = isRecord(resolved) ? resolved : {};
    return {
      ok: false,
      code:
        typeof record.code === "string"
          ? (record.code as BuildCompositionRefusalCode)
          : "build_composition_unresolved",
      reason:
        typeof record.reason === "string" && record.reason.trim()
          ? record.reason
          : "the host refused to resolve a Build composition for this root. Nothing was dispatched.",
    };
  }
  const validated = validateBuildCompositionPlan(
    (resolved as { plan?: unknown }).plan,
  );
  if (!validated.ok) return validated;
  return { ok: true, plan: validated.plan };
}

/** Bounded, actionable refusal text for a tool result/report. */
export function describeBuildCompositionRefusal(
  refusal: BuildCompositionRefusal,
): string {
  return `${refusal.reason} (${refusal.code})`;
}
