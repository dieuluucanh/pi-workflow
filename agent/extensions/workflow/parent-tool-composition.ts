/**
 * Workflow Extension — parent tool-surface composition.
 *
 * An in-process Orchestrator Build child must have the same executable tools
 * direct Build has. The default extension has no host composition port, so the
 * parent's own callable surface is the source of truth:
 *
 *   - real extension file paths are loaded in the child (fresh instances);
 *   - core built-ins are created by the child itself;
 *   - `builtin:mcp` tools are shared as executable definitions and reuse the
 *     parent-owned MCP connection (parent-scoped lifecycle);
 *   - `<inline:N>` / `<sdk:*>` tools are shared through the adapted definition
 *     with the child's `ExtensionToolContext`.
 *
 * This module is pure apart from `captureParentToolSurface`: it never creates a
 * session, writes a file, or starts a provider request.
 */

import { createHash } from "node:crypto";

import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";

import { ORCHESTRATOR_TOOL_NAMES } from "./orchestrator-tools.ts";

/** Bump when the composition identity or adapter changes. */
export const PARENT_TOOL_COMPOSITION_VERSION = 1 as const;

/** Names the parent must never hand to an Orchestrator child. */
export const PARENT_ONLY_TOOL_NAMES = new Set([
  "plan_revision_done",
  "questionnaire",
  "workflow_todo",
  "explore",
]);

/** Core built-ins the child creates for itself. */
const CORE_BUILTIN_NAMES = new Set([
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "glob",
  "todo",
  "task",
  "web_fetch",
  "web_search",
]);

const MCP_BUILTIN_PATH = "builtin:mcp";

export interface ParentToolSurface {
  sessionId: string;
  cwd: string;
  model?: unknown;
  thinking?: string;
  hasUI: boolean;
  projectTrusted: boolean;
  /** Executable definitions from `ExtensionToolContext.tools`. */
  tools: readonly AgentTool[];
  /** Metadata/source identity from `pi.getAllTools()`. */
  info: readonly ToolInfo[];
  settings: Record<string, unknown>;
  activeTools: readonly string[];
  capturedAt: number;
}

export interface ParentToolNames {
  /** Active direct tools (declared to the parent model). */
  activeDirect: string[];
  /** Every callable tool: active direct plus codemode/deferred. */
  callable: string[];
}

/** The three child roles a parent can compose a tool policy for. */
export type ChildCompositionRole = "planner" | "orchestrator" | "builder";

/**
 * THE role tool contract.
 *
 * One declaration decides which coordinator/child tools each role owns — they
 * are registered by the child's own Workflow instance and must never be
 * imported from the parent — and which names the role must never receive.
 * `parentToolPolicyForRole`, `buildParentToolComposition` and
 * `validateChildToolSurface` all consume this; there is no second filter list.
 */
export interface RoleToolContract {
  /** Registered by the child's Workflow instance; excluded from parent import. */
  owned: readonly string[];
  /** Names that must never be active/callable for this role. */
  denied: readonly string[];
  /** Owned names that must be active after SDK bind. */
  required: readonly string[];
}

const BUILDER_OWNED = ["questionnaire", "workflow_todo", "explore"] as const;
const COORDINATOR_OWNED = [...ORCHESTRATOR_TOOL_NAMES, "workflow_todo"] as const;
const PLANNER_OWNED = [
  ...BUILDER_OWNED,
  "plan_revision_done",
] as const;

export function roleToolContract(role: ChildCompositionRole): RoleToolContract {
  if (role === "planner") {
    return {
      owned: PLANNER_OWNED,
      denied: [...ORCHESTRATOR_TOOL_NAMES],
      required: ["workflow_todo", "questionnaire", "plan_revision_done"],
    };
  }
  if (role === "orchestrator") {
    return {
      owned: COORDINATOR_OWNED,
      denied: ["plan_revision_done"],
      required: [...ORCHESTRATOR_TOOL_NAMES, "workflow_todo"],
    };
  }
  return {
    owned: BUILDER_OWNED,
    denied: [...ORCHESTRATOR_TOOL_NAMES, "plan_revision_done"],
    required: ["workflow_todo"],
  };
}

/** True when a name must never appear in this role's surface. */
export function toolDeniedForRole(
  role: ChildCompositionRole,
  name: string,
): boolean {
  if (isDirectorTool(name)) return true;
  if (name.startsWith("orchestrator_")) return role !== "orchestrator";
  if (name === "plan_revision_done") return role !== "planner";
  return false;
}

/** True when the child's own Workflow instance registers this name. */
export function toolOwnedByRole(
  role: ChildCompositionRole,
  name: string,
): boolean {
  return roleToolContract(role).owned.includes(name);
}

/**
 * True when a parent tool must NOT be imported for this role: the child owns
 * it, the role denies it, or it is a parent-only control surface.
 */
export function toolImportedFromParent(
  role: ChildCompositionRole,
  name: string,
): boolean {
  return (
    toolOwnedByRole(role, name) ||
    toolDeniedForRole(role, name) ||
    PARENT_ONLY_TOOL_NAMES.has(name)
  );
}

export interface ParentToolPolicy {
  role: ChildCompositionRole;
  /** The child's active direct set, derived from the parent surface. */
  activeDirect: string[];
  /** Every callable name the child should have. */
  callable: string[];
  /** Names that must be active after the child starts. */
  required: string[];
  /** Parent tools removed from this role (diagnostics + excludeTools). */
  excluded: string[];
}

/** True for a Director coordinator tool; never handed to a child. */
export function isDirectorTool(name: string): boolean {
  return name.startsWith("director_");
}

/**
 * Compose one child role from the parent's real callable surface.
 *
 * The parent surface is the source of truth: a third-party tool the parent has
 * survives into every child whose mode allows it. Only coordinator tools are
 * stripped (`director_*` everywhere, `orchestrator_*` outside an orchestrator
 * child, `plan_revision_done` outside a planner child), and the role's own
 * mandatory tools are added explicitly because the parent may not carry them.
 */
export function parentToolPolicyForRole(
  role: ChildCompositionRole,
  surface: ParentToolSurface,
): ParentToolPolicy {
  const names = parentToolNames(surface);
  const strip = (name: string): boolean => {
    if (isDirectorTool(name)) return true;
    if (name === "plan_revision_done") {
      return role === "orchestrator" || role === "builder";
    }
    if (name.startsWith("orchestrator_")) return role !== "orchestrator";
    return false;
  };
  const excluded = [
    ...new Set([...names.activeDirect, ...names.callable].filter(strip)),
  ];
  const keep = (name: string) => !strip(name);
  const activeDirect = names.activeDirect.filter(keep);
  const callable = names.callable.filter(keep);
  const ensure = (list: string[], name: string) => {
    if (!list.includes(name)) list.push(name);
  };

  if (role === "planner") {
    for (const name of [
      "read",
      "bash",
      "edit",
      "write",
      "grep",
      "find",
      "ls",
      "explore",
      "questionnaire",
      "workflow_todo",
      "plan_revision_done",
    ]) {
      if (names.callable.includes(name) || name === "plan_revision_done") {
        ensure(activeDirect, name);
      }
    }
    for (const name of [
      "plan_revision_done",
      "questionnaire",
      "workflow_todo",
      "explore",
    ]) {
      ensure(callable, name);
    }
  } else if (role === "orchestrator") {
    for (const name of ORCHESTRATOR_TOOL_NAMES) {
      ensure(activeDirect, name);
      ensure(callable, name);
    }
    ensure(activeDirect, "workflow_todo");
    ensure(callable, "workflow_todo");
  } else {
    for (const name of ["questionnaire", "workflow_todo", "explore"]) {
      ensure(activeDirect, name);
      ensure(callable, name);
    }
  }

  const required = [...roleToolContract(role).required];
  return { role, activeDirect, callable, required, excluded };
}

export interface ChildToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  execute: (...args: unknown[]) => unknown;
  exposure?: string;
  namespace?: string;
  defaultActive?: boolean;
}

export interface SharedToolExpectation {
  name: string;
  kind: "path" | "sdk";
  /** Expected sourceInfo.path for a path-loaded extension. */
  path?: string;
  /** Expected sourceInfo.source for a path-loaded extension. */
  source?: string;
}

export interface ParentToolCompositionPlan {
  source: "parent_tools";
  version: typeof PARENT_TOOL_COMPOSITION_VERSION;
  /** The child role this surface was composed for. */
  role: ChildCompositionRole;
  generation: string;
  /** Real extension files the child must load. */
  extensionPaths: string[];
  /** Executable definitions the child registers as custom tools. */
  customTools: ChildToolDefinition[];
  /** Active direct names for `createAgentSession({ tools })`. */
  activeDirect: string[];
  /** Every callable name expected in the child (active + codemode/deferred). */
  callable: string[];
  /** Names removed from the child registry by the row contract. */
  excludeTools: string[];
  /** Direct names that must be active after startup. */
  requiredTools: string[];
  projectTrusted: boolean;
  shared: SharedToolExpectation[];
}

export type ParentToolCompositionRefusalCode =
  | "build_tools_unavailable"
  | "build_tools_incomplete"
  | "build_tools_unsafe"
  | "build_tools_changed"
  | "build_tools_unsupported_host"
  | "build_tools_trust_unresolved"
  | "build_tools_unresolved";

export interface ParentToolCompositionRefusal {
  ok: false;
  code: ParentToolCompositionRefusalCode;
  reason: string;
}

export type ParentToolCompositionResult =
  | { ok: true; plan: ParentToolCompositionPlan }
  | ParentToolCompositionRefusal;

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sourcePath(info: ToolInfo | undefined): string | undefined {
  return clean((info?.sourceInfo as { path?: unknown } | undefined)?.path);
}

function sourceName(info: ToolInfo | undefined): string | undefined {
  return clean((info?.sourceInfo as { source?: unknown } | undefined)?.source);
}

function exposure(info: ToolInfo | undefined): string {
  return clean((info as { exposure?: unknown } | undefined)?.exposure) ?? "direct";
}

function isRealPath(value: string | undefined): value is string {
  return Boolean(
    value &&
      !value.startsWith("builtin:") &&
      !value.startsWith("<") &&
      !value.startsWith("sdk:") &&
      !value.startsWith("inline:"),
  );
}

function isSyntheticPath(value: string | undefined): boolean {
  return Boolean(
    value &&
      (value.startsWith("<") ||
        value.startsWith("builtin:") ||
        value.startsWith("sdk:") ||
        value.startsWith("inline:")),
  );
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+/g, "/");
}

/**
 * Capture the callable surface from a tool execution context. This is the only
 * non-pure function: it reads the live context and the extension API.
 */
export function captureParentToolSurface(
  ctx: unknown,
  pi: unknown,
): ParentToolSurface | undefined {
  if (!isRecord(ctx) || !isRecord(pi)) return undefined;
  const tools = (ctx as { tools?: unknown }).tools;
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const executable = tools.filter(
    (tool): tool is AgentTool =>
      isRecord(tool) && typeof (tool as { name?: unknown }).name === "string",
  );
  if (executable.length === 0) return undefined;
  const getAllTools = (pi as { getAllTools?: unknown }).getAllTools;
  const getSettings = (pi as { getSettings?: unknown }).getSettings;
  const getActiveTools = (pi as { getActiveTools?: unknown }).getActiveTools;
  const sessionManager = (ctx as { sessionManager?: unknown }).sessionManager;
  const sessionId =
    (isRecord(sessionManager) &&
      typeof (sessionManager as { getSessionId?: unknown }).getSessionId === "function"
      ? String((sessionManager as { getSessionId: () => unknown }).getSessionId())
      : undefined) ??
    clean((ctx as { sessionId?: unknown }).sessionId) ??
    "parent";
  return {
    sessionId,
    cwd: clean((ctx as { cwd?: unknown }).cwd) ?? process.cwd(),
    model: (ctx as { model?: unknown }).model,
    thinking: clean((ctx as { thinkingLevel?: unknown }).thinkingLevel),
    hasUI: (ctx as { hasUI?: unknown }).hasUI !== false,
    projectTrusted:
      typeof (ctx as { isProjectTrusted?: unknown }).isProjectTrusted === "function"
        ? Boolean((ctx as { isProjectTrusted: () => unknown }).isProjectTrusted())
        : true,
    tools: executable,
    info: typeof getAllTools === "function"
      ? (getAllTools as () => ToolInfo[]).call(pi) ?? []
      : [],
    settings:
      typeof getSettings === "function"
        ? ((getSettings as () => Record<string, unknown>).call(pi) ?? {})
        : {},
    activeTools:
      typeof getActiveTools === "function"
        ? (getActiveTools as () => string[]).call(pi) ?? []
        : executable.map((tool) => tool.name),
    capturedAt: Date.now(),
  };
}

/** Split the captured surface into active-direct and callable names. */
export function parentToolNames(surface: ParentToolSurface): ParentToolNames {
  const infoByName = new Map(surface.info.map((entry) => [entry.name, entry]));
  const active = new Set(surface.activeTools);
  const callable = surface.tools.map((tool) => tool.name);
  const activeDirect = callable.filter((name) => {
    const entry = infoByName.get(name);
    return exposure(entry) === "direct" && active.has(name);
  });
  return {
    activeDirect: [...new Set(activeDirect)],
    callable: [...new Set(callable)],
  };
}

/** Tools that are never imported from the parent, even when the role owns them. */
function isParentOnly(name: string): boolean {
  return (
    name.startsWith("orchestrator_") ||
    name.startsWith("director_") ||
    PARENT_ONLY_TOOL_NAMES.has(name)
  );
}

function supportsChildContext(tool: AgentTool): boolean {
  const fn = (tool as { execute?: unknown }).execute;
  return typeof fn === "function" && fn.length >= 5;
}

/**
 * Build the child composition from the captured parent surface. The caller
 * supplies the effective allow/exclude names (already narrowed by the row
 * contract) so this module stays independent of the policy module.
 */
export function buildParentToolComposition(
  surface: ParentToolSurface | undefined,
  options: {
    root: string;
    selfPath: string;
    allowNames: readonly string[];
    excludeNames?: readonly string[];
    allowCallable?: readonly string[];
    requiredTools?: readonly string[];
    /** The role this composition targets; defaults to `builder`. */
    role?: ChildCompositionRole;
    modelRef?: { provider: string; id: string; thinking?: string };
    contractKey?: string;
  },
): ParentToolCompositionResult {
  if (!surface) {
    return {
      ok: false,
      code: "build_tools_unavailable",
      reason:
        "The parent callable tool surface is not captured in this session, so an Orchestrator child cannot be built with the same tools. Call orchestrator_start from the model (that tool call captures the surface) and try again; nothing was dispatched.",
    };
  }
  if (surface.tools.length === 0) {
    return {
      ok: false,
      code: "build_tools_unavailable",
      reason:
        "The parent session exposes no callable tools, so an Orchestrator child cannot be built with the same tool surface. Nothing was dispatched.",
    };
  }
  const allow = new Set(options.allowNames);
  const allowCallable = new Set(options.allowCallable ?? options.allowNames);
  const exclude = new Set(options.excludeNames ?? []);
  const role = options.role ?? "builder";
  const infoByName = new Map(surface.info.map((entry) => [entry.name, entry]));
  const self = normalizePath(options.selfPath);
  const extensionPaths: string[] = [options.selfPath];
  const customTools: ChildToolDefinition[] = [];
  const shared: SharedToolExpectation[] = [];

  for (const tool of surface.tools) {
    const name = tool.name;
    if (isParentOnly(name) || exclude.has(name)) continue;
    if (!allow.has(name) && !allowCallable.has(name)) continue;
    const info = infoByName.get(name);
    const pathValue = sourcePath(info);
    const normalized = pathValue ? normalizePath(pathValue) : undefined;

    if (normalized && isRealPath(pathValue) && normalized !== self) {
      if (!extensionPaths.some((entry) => normalizePath(entry) === normalized)) {
        extensionPaths.push(pathValue as string);
      }
      shared.push({ name, kind: "path", path: pathValue, source: sourceName(info) });
      continue;
    }

    if (pathValue === MCP_BUILTIN_PATH) {
      if (!supportsChildContext(tool)) {
        return {
          ok: false,
          code: "build_tools_unsafe",
          reason: `The MCP tool \`${name}\` cannot receive the child's tool context (the runtime wrapper does not accept it). A host with MCP tools refuses rather than silently dropping them; nothing was dispatched.`,
        };
      }
      customTools.push(toChildToolDefinition(tool, info));
      shared.push({ name, kind: "sdk" });
      continue;
    }

    if (pathValue && pathValue.startsWith("builtin:")) {
      // Core built-ins are created by the child. Any other built-in is shared
      // as an executable definition so the child does not silently lack it.
      if (CORE_BUILTIN_NAMES.has(name)) continue;
      if (!supportsChildContext(tool)) {
        return {
          ok: false,
          code: "build_tools_unsafe",
          reason: `The built-in tool \`${name}\` cannot receive the child's tool context; nothing was dispatched.`,
        };
      }
      customTools.push(toChildToolDefinition(tool, info));
      shared.push({ name, kind: "sdk" });
      continue;
    }

    // Inline/synthetic tools are not path-loadable. Share only a definition
    // that can receive the child context; otherwise refuse rather than run it
    // against the parent's bound context.
    if (!supportsChildContext(tool)) {
      return {
        ok: false,
        code: "build_tools_unsafe",
        reason: `The tool \`${name}\` has no path-loadable source and cannot receive the child's tool context; nothing was dispatched.`,
      };
    }
    customTools.push(toChildToolDefinition(tool, info));
    shared.push({ name, kind: "sdk" });
  }

  const missingActive = [...allow].filter(
    (name) => !isParentOnly(name) && !exclude.has(name) && !surface.tools.some((tool) => tool.name === name),
  );
  if (missingActive.length > 0) {
    return {
      ok: false,
      code: "build_tools_incomplete",
      reason: `The parent surface does not expose the required tool(s): ${missingActive.join(", ")}. Nothing was dispatched.`,
    };
  }

  const activeDirect = [...new Set(options.allowNames)].filter(
    (name) =>
      !toolDeniedForRole(role, name) && !exclude.has(name),
  );
  const callable = [...new Set([...activeDirect, ...(options.allowCallable ?? [])])].filter(
    (name) => !toolDeniedForRole(role, name) && !exclude.has(name),
  );
  const requiredTools = [...new Set(options.requiredTools ?? [])].filter(
    (name) => !toolDeniedForRole(role, name) && !exclude.has(name),
  );
  // A required name must never disappear during filtering: the role contract
  // is authoritative, so a contract/allowlist disagreement refuses instead of
  // silently running a child that cannot finish its job.
  const contract = roleToolContract(role);
  const missingRequired = contract.required.filter(
    (name) => !requiredTools.includes(name),
  );
  if (missingRequired.length > 0) {
    return {
      ok: false,
      code: "build_tools_incomplete",
      reason: `The ${role} role requires the tool(s) ${missingRequired.join(
        ", ",
      )}, but the composed surface would not expose them. Nothing was dispatched.`,
    };
  }
  const generation = computeParentToolGeneration({
    surface,
    role,
    root: options.root,
    selfPath: options.selfPath,
    extensionPaths,
    customTools,
    activeDirect,
    callable,
    excludeTools: [...exclude],
    requiredTools,
    modelRef: options.modelRef,
    contractKey: options.contractKey,
  });

  return {
    ok: true,
    plan: {
      source: "parent_tools",
      version: PARENT_TOOL_COMPOSITION_VERSION,
      role,
      generation,
      extensionPaths: [...new Set(extensionPaths)],
      customTools,
      activeDirect,
      callable,
      excludeTools: [...exclude],
      requiredTools,
      projectTrusted:
        normalizePath(options.root).toLowerCase() === normalizePath(surface.cwd).toLowerCase()
          ? surface.projectTrusted
          : false,
      shared,
    },
  };
}

/** Adapt an `AgentTool` to the SDK `customTools` shape. */
export function toChildToolDefinition(
  agentTool: AgentTool,
  toolInfo: ToolInfo | undefined,
): ChildToolDefinition {
  const original = (agentTool as { execute: (...args: unknown[]) => unknown }).execute;
  const exposureValue = exposure(toolInfo);
  const namespace = clean((toolInfo as { namespace?: unknown } | undefined)?.namespace);
  return {
    name: agentTool.name,
    label: clean((agentTool as { label?: unknown }).label) ?? agentTool.name,
    description: clean((agentTool as { description?: unknown }).description) ?? agentTool.name,
    parameters: (agentTool as { parameters?: unknown }).parameters,
    execute: (toolCallId, params, signal, onUpdate, childCtx) =>
      original(toolCallId, params, signal, onUpdate, childCtx),
    exposure: exposureValue,
    ...(namespace ? { namespace } : {}),
    ...(exposureValue === "codemode" || exposureValue === "deferred"
      ? { defaultActive: false }
      : {}),
  };
}

function computeParentToolGeneration(input: {
  surface: ParentToolSurface;
  role: ChildCompositionRole;
  root: string;
  selfPath: string;
  extensionPaths: readonly string[];
  customTools: readonly ChildToolDefinition[];
  activeDirect: readonly string[];
  callable: readonly string[];
  excludeTools: readonly string[];
  requiredTools: readonly string[];
  modelRef?: { provider: string; id: string; thinking?: string };
  contractKey?: string;
}): string {
  const payload = {
    version: PARENT_TOOL_COMPOSITION_VERSION,
    role: input.role,
    root: normalizePath(input.root).toLowerCase(),
    selfPath: normalizePath(input.selfPath),
    extensionPaths: [...input.extensionPaths].map(normalizePath).sort(),
    customTools: [...input.customTools].map((tool) => ({
      name: tool.name,
      exposure: tool.exposure ?? "direct",
      namespace: tool.namespace ?? "",
    })).sort((a, b) => a.name.localeCompare(b.name)),
    activeDirect: [...input.activeDirect].sort(),
    callable: [...input.callable].sort(),
    excludeTools: [...input.excludeTools].sort(),
    requiredTools: [...input.requiredTools].sort(),
    model: input.modelRef
      ? `${input.modelRef.provider}/${input.modelRef.id}/${input.modelRef.thinking ?? ""}`
      : "",
    contractKey: input.contractKey ?? "",
    parentCwd: normalizePath(input.surface.cwd).toLowerCase(),
    projectTrusted: input.surface.projectTrusted,
    toolInfo: [...input.surface.info]
      .map((entry) => ({
        name: entry.name,
        path: normalizePath(sourcePath(entry) ?? ""),
        source: sourceName(entry) ?? "",
        exposure: exposure(entry),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/**
 * Validate the child's reported surface against the plan. Path-loaded tools are
 * matched by sourceInfo path/source; shared definitions are matched by the SDK
 * synthetic identity `<sdk:name>` / `source: "sdk"` (or by name when the child
 * cannot report metadata).
 */
export function validateChildToolSurface(input: {
  plan: ParentToolCompositionPlan;
  activeTools?: readonly string[];
  callableTools?: readonly string[];
  childInfo?: readonly ToolInfo[];
}): { ok: true } | { ok: false; reason: string } {
  const active = input.activeTools;
  const callable = input.callableTools;
  if (!active || !callable) {
    return {
      ok: false,
      reason: "The child session did not report its active/callable tool sets, so the parent tool surface cannot be verified; refusing to run it.",
    };
  }
  const activeSet = new Set(active);
  const callableSet = new Set(callable);
  const requiredNames = [
    ...new Set([
      ...input.plan.requiredTools,
      ...roleToolContract(input.plan.role).required,
    ]),
  ];
  const missingRequired = requiredNames.filter((name) => !activeSet.has(name));
  if (missingRequired.length > 0) {
    return {
      ok: false,
      reason: `The child is missing required active tool(s): ${missingRequired.join(", ")}. Nothing was dispatched.`,
    };
  }
  const missingCallable = input.plan.callable.filter((name) => !callableSet.has(name));
  if (missingCallable.length > 0) {
    return {
      ok: false,
      reason: `The child is missing parent callable tool(s): ${missingCallable.join(", ")}. Nothing was dispatched.`,
    };
  }
  const infoByName = new Map((input.childInfo ?? []).map((entry) => [entry.name, entry]));
  for (const expected of input.plan.shared) {
    const entry = infoByName.get(expected.name);
    if (!entry) continue; // name-only verification is acceptable when metadata is absent
    const pathValue = sourcePath(entry);
    const sourceValue = sourceName(entry);
    if (expected.kind === "path") {
      if (
        !pathValue ||
        !expected.path ||
        normalizePath(pathValue).toLowerCase() !== normalizePath(expected.path).toLowerCase()
      ) {
        return {
          ok: false,
          reason: `The child tool \`${expected.name}\` came from ${pathValue ?? "an unknown source"} instead of ${expected.path}. Nothing was dispatched.`,
        };
      }
      if (expected.source && sourceValue && sourceValue !== expected.source) {
        return {
          ok: false,
          reason: `The child tool \`${expected.name}\` has source ${sourceValue} instead of ${expected.source}. Nothing was dispatched.`,
        };
      }
    } else if (!isSyntheticPath(pathValue) && sourceValue !== "sdk") {
      return {
        ok: false,
        reason: `The child tool \`${expected.name}\` was not registered from the shared definition (path ${pathValue ?? "unknown"}). Nothing was dispatched.`,
      };
    }
  }
  return { ok: true };
}
