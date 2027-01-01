/**
 * Workflow Extension — in-process Orchestrator Build child.
 *
 * One fresh Workflow extension instance per child gives the child the same
 * Build tools and policy gates as a normal Build session without spawning a
 * process, opening a window/tab or using a grant/IPC channel.
 */

import {
  createInProcessChildSession,
  type InProcessChildSession,
} from "./in-process-child.ts";
import type { PerfRecorder } from "./orchestrator-perf.ts";
import {
  buildParentToolComposition,
  parentToolNames,
  parentToolPolicyForRole,
  toolImportedFromParent,
  validateChildToolSurface,
  type ChildCompositionRole,
  type ParentToolCompositionPlan,
  type ParentToolCompositionResult,
  type ParentToolSurface,
} from "./parent-tool-composition.ts";
import { HOST_REFUSAL_CODES } from "./orchestrator-evidence.ts";
import {
  ORCHESTRATOR_CHILD_ENTRY,
  ORCHESTRATOR_CHILD_MANDATORY_TOOL,
  ORCHESTRATOR_CHILD_SUBAGENT_TOOL,
  ORCHESTRATOR_CHILD_VERSION,
  buildOrchestratorChildSystemPrompt,
  childContractFromContext,
  effectiveForbiddenTools,
  emptyOrchestratorChildContract,
  isNoShellContract,
  writeWorkflowChildEntry,
  type OrchestratorChildContext,
  type OrchestratorChildContract,
} from "./orchestrator-child-contract.ts";
import {
  buildWorkflowChildSystemPrompt,
  type WorkflowChildContext,
} from "./session-lineage.ts";
import {
  reserveNestedRunPort,
  revokeNestedRunPort,
  type NestedRunPortLease,
} from "./director-nested-run-port.ts";
import {
  writeDirectorSelectionEntry,
  type DirectorSelectionSnapshot,
} from "./director-selection.ts";
import { randomUUID } from "node:crypto";
import {
  checkReviewerProviderAuth,
  describeSeedResult,
} from "./review-providers.ts";

/**
 * Build tools the child needs by default. A row contract may remove one of
 * these (except `workflow_todo`) and thereby narrow the REQUIRED set too.
 */
export const ORCHESTRATOR_CHILD_REQUIRED_TOOLS = [
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "workflow_todo",
] as const;

/** A tool the effective policy removed, with why (for preflight/report facts). */
export interface OrchestratorChildDisabledToolFact {
  tool: string;
  code: string;
  source: "declared_contract" | "legacy_restriction";
  remediation: string;
}

/** The effective, contract-aware child tool sets. */
export interface OrchestratorChildToolSelection {
  /**
   * The exact initial tool selection, or `undefined` when the host Build
   * composition supplies its normal Build defaults (the parity path).
   */
  tools?: string[];
  /** Active direct names (parent tool surface mode). */
  activeDirect?: string[];
  /** Every callable name expected in the child (active + codemode/deferred). */
  callable?: string[];
  /** Tools removed from the child registry entirely (row restrictions). */
  excludeTools: string[];
  /** The subset bootstrap must fail on when absent. */
  requiredTools: string[];
  /** Effective forbidden names (no-shell normalized). */
  forbiddenTools: string[];
  /** True when the row may not execute shell at all. */
  shellQuarantine: boolean;
  /** Every tool the declared/no-shell policy removed, with reason codes. */
  disabledFacts: OrchestratorChildDisabledToolFact[];
}

export type OrchestratorChildToolResolution =
  | { ok: true; selection: OrchestratorChildToolSelection }
  | { ok: false; error: string };

/**
 * Derive the effective allowlist AND required set from the same validated row
 * contract.
 *
 * The base seed and the parent's extra tools are intersected with the row
 * restrictions; `questionnaire`/`orchestrator_*` stay unconditionally banned.
 * A no-shell row removes bash/powershell from both sets and `explore` from the
 * allowlist (it could launch an unrestricted subagent that uses shell).
 * `workflow_todo` is mandatory: a contract that excludes it is refused.
 */
export function resolveOrchestratorChildToolPolicy(input?: {
  extraTools?: readonly string[];
  contract?: OrchestratorChildContract | undefined;
  /**
   * True when the parent's captured tool surface supplies the real Build tool
   * set. The row contract narrows through `excludeTools` + the execution gate.
   */
  parentToolSurface?: boolean;
  /** Parent active direct names, when `parentToolSurface` is true. */
  activeDirect?: readonly string[];
  /** Parent callable names (codemode/deferred included). */
  callable?: readonly string[];
}): OrchestratorChildToolResolution {
  const contract = input?.contract ?? emptyOrchestratorChildContract();
  const forbidden = effectiveForbiddenTools(contract);
  const forbiddenSet = new Set(forbidden);
  if (forbiddenSet.has(ORCHESTRATOR_CHILD_MANDATORY_TOOL)) {
    return {
      ok: false,
      error: `the row contract forbids \`${ORCHESTRATOR_CHILD_MANDATORY_TOOL}\`, which every Build child must keep`,
    };
  }
  const noShell = isNoShellContract(contract);
  const blocked = (name: string): boolean =>
    name === "questionnaire" ||
    name.startsWith("orchestrator_") ||
    forbiddenSet.has(name.toLowerCase()) ||
    (noShell &&
      (name === "bash" ||
        name === "powershell" ||
        name === ORCHESTRATOR_CHILD_SUBAGENT_TOOL));
  const extra = input?.extraTools ?? [];
  if (input?.parentToolSurface === true) {
    // The parent surface supplies the real Build tool set. The row contract
    // only removes what it forbids; the child's own Workflow tools are added
    // explicitly and parent-only tools never cross the boundary.
    // One shared import rule: the child owns its Workflow tools, coordinator
    // surfaces never cross the boundary (including Director controls), and a
    // parent-only control name is never imported.
    const parentOwned = (name: string): boolean =>
      toolImportedFromParent("builder", name);
    const recursiveParent = parentOwned;
    const exclude = new Set<string>();
    for (const name of forbidden) {
      if (name !== ORCHESTRATOR_CHILD_MANDATORY_TOOL) exclude.add(name);
    }
    if (noShell) {
      for (const tool of ["bash", "powershell", ORCHESTRATOR_CHILD_SUBAGENT_TOOL]) {
        if (tool !== ORCHESTRATOR_CHILD_MANDATORY_TOOL) exclude.add(tool);
      }
    }
    const blocked = (name: string): boolean =>
      forbiddenSet.has(name.toLowerCase()) || exclude.has(name);
    const activeDirect = [...new Set(input.activeDirect ?? [])].filter(
      (name) => !parentOwned(name) && !blocked(name),
    );
    const childTools = [
      ORCHESTRATOR_CHILD_MANDATORY_TOOL,
      "questionnaire",
      ...(noShell ? [] : [ORCHESTRATOR_CHILD_SUBAGENT_TOOL]),
    ].filter((name) => !blocked(name));
    const tools = [...new Set([...activeDirect, ...childTools])];
    const callable = [
      ...new Set([
        ...tools,
        ...(input.callable ?? []).filter((name) => !recursiveParent(name)),
      ]),
    ].filter((name) => !blocked(name));
    const requiredTools = ORCHESTRATOR_CHILD_REQUIRED_TOOLS.filter(
      (name) =>
        !forbiddenSet.has(name) &&
        !(noShell && name === "bash") &&
        tools.includes(name),
    );
    if (!requiredTools.includes(ORCHESTRATOR_CHILD_MANDATORY_TOOL)) {
      return {
        ok: false,
        error: `\`${ORCHESTRATOR_CHILD_MANDATORY_TOOL}\` is mandatory and cannot be excluded by the row contract`,
      };
    }
    return {
      ok: true,
      selection: {
        tools,
        activeDirect,
        callable,
        excludeTools: [...exclude],
        requiredTools,
        forbiddenTools: forbidden,
        shellQuarantine: noShell,
        disabledFacts: disabledToolFacts({
          contract,
          forbidden,
          noShell,
          extraTools: extra,
        }),
      },
    };
  }
  const tools = [
    ...new Set([
      ...ORCHESTRATOR_CHILD_REQUIRED_TOOLS,
      ORCHESTRATOR_CHILD_SUBAGENT_TOOL,
      ...extra,
    ]),
  ].filter((name) => !blocked(name));
  const requiredTools = ORCHESTRATOR_CHILD_REQUIRED_TOOLS.filter(
    (name) => !forbiddenSet.has(name) && !(noShell && name === "bash"),
  );
  if (!requiredTools.includes(ORCHESTRATOR_CHILD_MANDATORY_TOOL)) {
    return {
      ok: false,
      error: `\`${ORCHESTRATOR_CHILD_MANDATORY_TOOL}\` is mandatory and cannot be excluded by the row contract`,
    };
  }
  const missingRequired = requiredTools.filter((name) => !tools.includes(name));
  if (missingRequired.length > 0) {
    return {
      ok: false,
      error: `effective required tools are not in the effective allowlist: ${missingRequired.join(", ")}`,
    };
  }
  return {
    ok: true,
    selection: {
      tools,
      excludeTools: [],
      requiredTools,
      forbiddenTools: forbidden,
      shellQuarantine: noShell,
      disabledFacts: disabledToolFacts({
        contract,
        forbidden,
        noShell,
        extraTools: input?.extraTools,
      }),
    },
  };
}

/**
 * Every tool this policy removed, with a stable code. The row contract is the
 * permission source, so a disabled bash is `declared_contract`; a no-shell row
 * also removes `explore` because it could reacquire shell.
 */
function disabledToolFacts(input: {
  contract: OrchestratorChildContract;
  forbidden: readonly string[];
  noShell: boolean;
  extraTools?: readonly string[];
}): OrchestratorChildDisabledToolFact[] {
  const facts: OrchestratorChildDisabledToolFact[] = [];
  const seen = new Set<string>();
  const explicitlyForbidden = new Set(
    input.contract.forbiddenTools.map((tool) => tool.trim().toLowerCase()),
  );
  for (const tool of input.forbidden) {
    if (tool === ORCHESTRATOR_CHILD_MANDATORY_TOOL) continue;
    seen.add(tool);
    const normalized = tool.toLowerCase();
    const implicitShell =
      input.noShell &&
      !explicitlyForbidden.has(normalized) &&
      (normalized === "bash" || normalized === "powershell");
    facts.push({
      tool,
      code: implicitShell
        ? HOST_REFUSAL_CODES.rowContractNoShell
        : HOST_REFUSAL_CODES.rowContractForbiddenTool,
      source: "declared_contract",
      remediation: implicitShell
        ? "This row is declared shell-free; use read/grep/find/ls/edit/write and report any required shell check as not run."
        : "The row contract forbids this tool; do not retry it and report the refusal.",
    });
  }
  if (input.noShell) {
    for (const tool of ["bash", "powershell"] as const) {
      if (seen.has(tool)) continue;
      seen.add(tool);
      facts.push({
        tool,
        code: HOST_REFUSAL_CODES.rowContractNoShell,
        source: "declared_contract",
        remediation:
          "This row is declared shell-free; use read/grep/find/ls/edit/write and report any required shell check as not run.",
      });
    }
    if (!seen.has(ORCHESTRATOR_CHILD_SUBAGENT_TOOL)) {
      facts.push({
        tool: ORCHESTRATOR_CHILD_SUBAGENT_TOOL,
        code: HOST_REFUSAL_CODES.rowContractNoShellExplore,
        source: "declared_contract",
        remediation:
          "A no-shell row may not launch a shell-capable subagent; do the work with the row's own tools.",
      });
    }
  }
  return facts;
}

/** Raised when a row contract cannot produce a runnable child toolset. */
export class OrchestratorChildContractError extends Error {
  readonly code = "contract_restriction" as const;
  constructor(message: string) {
    super(message);
    this.name = "OrchestratorChildContractError";
  }
}

/**
 * The exact in-process child tool allowlist.
 *
 * A child may never orchestrate (`orchestrator_*`) and may never arm the
 * parent's questionnaire/commit authority, no matter which tools the parent
 * session has active. A row contract can only narrow this list. Exported so
 * the boundary is testable without an SDK session and cannot silently drift
 * back to a plain union.
 */
export function orchestratorChildTools(
  extraTools: readonly string[] = [],
  contract?: OrchestratorChildContract | undefined,
): string[] {
  const resolved = resolveOrchestratorChildToolPolicy({ extraTools, contract });
  if (!resolved.ok) throw new OrchestratorChildContractError(resolved.error);
  return resolved.selection.tools ?? [];
}

export interface CreateOrchestratorChildInput {
  context: OrchestratorChildContext;
  cwd: string;
  agentDir: string;
  modelRef: { provider: string; id: string; thinking?: string };
  findModel: (provider: string, id: string) => unknown;
  parentProviders?: unknown;
  /** This extension's own file, loaded by the child's resource loader. */
  selfExtensionPath: string;
  /**
   * Captured parent tool surface for the row root. Required on the production
   * path: the child must have the same callable tools direct Build has.
   */
  parentToolSurface?: ParentToolSurface;
  /** Parent UI bridge; permission dialogs only. */
  uiContext?: unknown;
  /** Extra active tools from the parent session's non-Workflow set. */
  extraTools?: string[];
  providerRetries?: number;
  sessionId?: string;
  /**
   * Optional persisted manager factory from the session-worktree. When
   * present it already appended `WORKTREE_NODE_ENTRY`; this factory adds the
   * Orchestrator child marker on top and returns the same manager.
   */
  sessionManager?: (sdk: unknown, sessionId: string) => unknown;
  /**
   * Operator resume of an EXISTING child session: the manager already carries
   * the lineage/child markers, so this factory must not append them again.
   */
  resume?: { sessionId: string; nodeId: string; sessionFile: string };
  /** Child-extension teardown, run after `AgentSession.dispose()`. */
  onDispose?: () => void;
  loadSdk?: () => Promise<unknown>;
  /** Optional, default-off recorder forwarded to the child bootstrap only. */
  perf?: PerfRecorder;
  /** Root model/role selection inherited at launch. */
  selection?: DirectorSelectionSnapshot;
}

export interface CreateOrchestratorChildResult {
  ok: boolean;
  child?: InProcessChildSession;
  modelLabel?: string;
  generation?: string;
  composition?: ParentToolCompositionPlan;
  code?: string;
  error?: string;
}

/**
 * The single composition resolver used by both the parent admission check and
 * the child factory, so the warm-continuation generation cannot drift from the
 * child that was actually created.
 */
export function resolveParentToolComposition(input: {
  surface: ParentToolSurface;
  root: string;
  selfPath: string;
  contract: OrchestratorChildContract;
  modelRef: { provider: string; id: string; thinking?: string };
}): ParentToolCompositionResult {
  const names = parentToolNames(input.surface);
  const policy = resolveOrchestratorChildToolPolicy({
    contract: input.contract,
    parentToolSurface: true,
    activeDirect: names.activeDirect,
    callable: names.callable,
  });
  if (!policy.ok) {
    return {
      ok: false,
      code: "build_tools_incomplete",
      reason: policy.error,
    };
  }
  return buildParentToolComposition(input.surface, {
    role: "builder",
    root: input.root,
    selfPath: input.selfPath,
    allowNames: policy.selection.tools ?? [],
    allowCallable: policy.selection.callable ?? names.callable,
    excludeNames: policy.selection.excludeTools,
    requiredTools: policy.selection.requiredTools,
    modelRef: input.modelRef,
    contractKey: JSON.stringify(input.contract),
  });
}

/**
 * Create the child session. The caller sends the kickoff prompt after this
 * returns `ok: true`.
 */
export async function createOrchestratorBuildChild(
  input: CreateOrchestratorChildInput,
): Promise<CreateOrchestratorChildResult> {
  const surface = input.parentToolSurface;
  if (!surface) {
    return {
      ok: false,
      code: "build_tools_unavailable",
      error:
        "The parent callable tool surface is not captured in this session, so an Orchestrator child cannot be built with the same tools. Call orchestrator_start from the model and try again; nothing was dispatched.",
    };
  }
  const contract = childContractFromContext(input.context);
  const composition = resolveParentToolComposition({
    surface,
    root: input.cwd,
    selfPath: input.selfExtensionPath,
    contract,
    modelRef: input.modelRef,
  });
  if (!composition.ok) {
    return {
      ok: false,
      code: composition.code,
      error: composition.reason,
    };
  }
  const plan = composition.plan;

  // The Build child also publishes its cleanup on a lease, so its owning
  // Orchestrator can drain it across independent extension evaluations.
  const buildSessionId =
    input.sessionId ?? `orch-child-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const buildLease = reserveNestedRunPort(buildSessionId);

  const result = await createInProcessChildSession({
    ...(input.perf ? { perf: input.perf } : {}),
    cwd: input.cwd,
    agentDir: input.agentDir,
    modelRef: input.modelRef,
    findModel: input.findModel,
    parentProviders: input.parentProviders,
    providerRetries: input.providerRetries,
    noExtensions: true,
    additionalExtensionPaths: plan.extensionPaths,
    tools: plan.activeDirect,
    customTools: plan.customTools,
    excludeTools: plan.excludeTools,
    requiredTools: plan.requiredTools,
    projectTrusted: plan.projectTrusted,
    appendSystemPrompt: [
      buildOrchestratorChildSystemPrompt(input.context),
    ],
    sessionManager: (sdk, sessionId) => {
      const manager = input.sessionManager
        ? input.sessionManager(sdk, sessionId)
        : sdk.SessionManager.inMemory(input.cwd, { id: sessionId });
      if (input.resume === undefined) {
        (manager as {
          appendCustomEntry?: (customType: string, data?: unknown) => unknown;
        }).appendCustomEntry?.(ORCHESTRATOR_CHILD_ENTRY, input.context);
      }
      if (input.selection) {
        writeDirectorSelectionEntry(
          manager as {
            appendCustomEntry(customType: string, data?: unknown): string;
          },
          input.selection,
        );
      }
      return manager;
    },
    sessionId: buildSessionId,
    nestedRunLease: buildLease,
    sessionIdPrefix: "orch-child",
    bindMode: "print",
    uiContext: input.uiContext,
    onDispose: () => {
      revokeNestedRunPort(buildLease);
      input.onDispose?.();
    },
    missingModelError: (label) =>
      `Builder model ${label} is not in the model registry — set it with /role set builder <provider/model> or /profile.`,
    authCheck: async ({ modelRuntime, providerSeed }) => {
      const auth = await checkReviewerProviderAuth(
        modelRuntime,
        input.modelRef.provider,
      );
      if (auth.configured) return { ok: true };
      return {
        ok: false,
        error: `Builder provider ${input.modelRef.provider} is not configured: ${describeSeedResult(
          providerSeed,
        )}. Configure auth or choose another Builder model; nothing was dispatched.`,
      };
    },
    validate: ({ extensionsResult, activeTools, callableTools, session }) => {
      const loaded = Array.isArray(
        (extensionsResult as { extensions?: unknown[] } | undefined)
          ?.extensions,
      )
        ? (extensionsResult as { extensions: Array<Record<string, unknown>> })
            .extensions
        : [];
      const self = input.selfExtensionPath.replace(/\\/g, "/");
      const found = loaded.some((ext) => {
        const path = String(ext.path ?? ext.resolvedPath ?? "").replace(
          /\\/g,
          "/",
        );
        return path === self || path.endsWith("/workflow/index.ts");
      });
      if (!found) {
        return {
          ok: false,
          error:
            "the Workflow extension did not load in the child, so Build policies would be missing; refusing to run an unguarded child",
        };
      }
      // The mandatory row tool proves the child is a real Workflow Build
      // session, not a host session whose gates never bound.
      if (
        Array.isArray(activeTools) &&
        !activeTools.includes(ORCHESTRATOR_CHILD_MANDATORY_TOOL)
      ) {
        return {
          ok: false,
          error: `the Build child does not expose \`${ORCHESTRATOR_CHILD_MANDATORY_TOOL}\`, so row progress could not be tracked; refusing to run it`,
        };
      }
      const validated = validateChildToolSurface({
        plan,
        activeTools,
        callableTools,
        childInfo:
          typeof (session as { getAllTools?: unknown }).getAllTools === "function"
            ? (session as { getAllTools: () => never[] }).getAllTools()
            : undefined,
      });
      if (!validated.ok) {
        return { ok: false, error: validated.reason };
      }
      return { ok: true };
    },
    loadSdk: input.loadSdk,
  });

  if (!result.ok || !result.session) {
    return {
      ok: false,
      ...(result.modelLabel ? { modelLabel: result.modelLabel } : {}),
      error: result.error ?? "the child session could not be created",
    };
  }
  return {
    ok: true,
    child: result.session,
    modelLabel: result.modelLabel,
    generation: plan.generation,
    composition: plan,
  };
}

export interface CreateWorkflowChildInput {
  role: ChildCompositionRole;
  lineage: WorkflowChildContext;
  cwd: string;
  agentDir: string;
  modelRef: { provider: string; id: string; thinking?: string };
  findModel: (provider: string, id: string) => unknown;
  parentProviders?: unknown;
  selfExtensionPath: string;
  parentToolSurface?: ParentToolSurface;
  uiContext?: unknown;
  sessionId?: string;
  sessionManager?: (sdk: unknown, sessionId: string) => unknown;
  /** SDK same-model retries for this child (0–2). */
  providerRetries?: number;
  /** Operator resume of an existing child session (see CreateOrchestratorChildInput). */
  resume?: { sessionId: string; nodeId: string; sessionFile: string };
  onDispose?: () => void;
  loadSdk?: () => Promise<unknown>;
  /** Builder only: the validated row contract. */
  context?: OrchestratorChildContext;
  /** Root model/role selection inherited at launch/resume. */
  selection?: DirectorSelectionSnapshot;
}

/**
 * Create one Director-era child. A builder delegates to the existing row
 * factory (and keeps its v3 marker); a planner/orchestrator composes from the
 * parent surface and writes the v1 `workflow-child` lineage entry.
 */
export async function createWorkflowChild(
  input: CreateWorkflowChildInput,
): Promise<CreateOrchestratorChildResult> {
  if (input.role === "builder") {
    if (!input.context) {
      return {
        ok: false,
        code: "contract_missing",
        error: "a builder child requires its validated row contract",
      };
    }
    return createOrchestratorBuildChild({
      context: input.context,
      cwd: input.cwd,
      agentDir: input.agentDir,
      modelRef: input.modelRef,
      findModel: input.findModel,
      ...(input.parentProviders === undefined
        ? {}
        : { parentProviders: input.parentProviders }),
      selfExtensionPath: input.selfExtensionPath,
      ...(input.parentToolSurface === undefined
        ? {}
        : { parentToolSurface: input.parentToolSurface }),
      ...(input.uiContext === undefined ? {} : { uiContext: input.uiContext }),
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      ...(input.resume === undefined ? {} : { resume: input.resume }),
      ...(input.onDispose === undefined ? {} : { onDispose: input.onDispose }),
      ...(input.loadSdk === undefined ? {} : { loadSdk: input.loadSdk }),
      ...(input.selection === undefined
        ? {}
        : { selection: input.selection }),
      sessionManager: (sdk, sessionId) => {
        const manager = input.sessionManager
          ? input.sessionManager(sdk, sessionId)
          : (sdk as any).SessionManager.inMemory(input.cwd, {
              id: sessionId,
            });
        writeWorkflowChildEntry(
          manager as {
            appendCustomEntry(customType: string, data?: unknown): string;
          },
          input.lineage,
        );
        if (input.selection) {
          writeDirectorSelectionEntry(
            manager as {
              appendCustomEntry(customType: string, data?: unknown): string;
            },
            input.selection,
          );
        }
        return manager;
      },
    });
  }

  const surface = input.parentToolSurface;
  if (!surface) {
    return {
      ok: false,
      code: "build_tools_unavailable",
      error:
        "The parent callable tool surface is not captured in this session, so a child cannot be built with the same tools. Nothing was dispatched.",
    };
  }
  const policy = parentToolPolicyForRole(input.role, surface);
  const composition = buildParentToolComposition(surface, {
    role: input.role,
    root: input.cwd,
    selfPath: input.selfExtensionPath,
    allowNames: policy.activeDirect,
    allowCallable: policy.callable,
    requiredTools: policy.required,
    modelRef: input.modelRef,
    contractKey: `role:${input.role}`,
  });
  if (!composition.ok) {
    return { ok: false, code: composition.code, error: composition.reason };
  }
  const plan = composition.plan;
  const roleLabel = input.role === "planner" ? "Planner" : "Orchestrator";
  // A retained Planner/Orchestrator may own a native run or a Reviewer in its
  // OWN closure. Reserve a memory-only lease BEFORE bind and stamp it on the
  // live manager, so the child extension attaches its reader and the parent
  // handle can read/control it. Recursive pause traverses these leases.
  const sessionId =
    input.sessionId ??
    `${input.role === "planner" ? "planner-child" : "orch-child"}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const nestedRunLease: NestedRunPortLease | undefined = reserveNestedRunPort(
    sessionId,
  );
  const releaseNestedRunLease = (): void => {
    if (!nestedRunLease) return;
    revokeNestedRunPort(nestedRunLease);
  };
  const onDisposeWithLease =
    nestedRunLease === undefined
      ? input.onDispose
      : () => {
          releaseNestedRunLease();
          input.onDispose?.();
        };
  const result = await createInProcessChildSession({
    cwd: input.cwd,
    agentDir: input.agentDir,
    modelRef: input.modelRef,
    findModel: input.findModel,
    ...(input.parentProviders === undefined
      ? {}
      : { parentProviders: input.parentProviders }),
    noExtensions: true,
    additionalExtensionPaths: plan.extensionPaths,
    tools: plan.activeDirect,
    customTools: plan.customTools,
    excludeTools: plan.excludeTools,
    requiredTools: plan.requiredTools,
    projectTrusted: plan.projectTrusted,
    appendSystemPrompt: [buildWorkflowChildSystemPrompt(input.lineage)],
    sessionManager: (sdk, sessionId) => {
      const manager = input.sessionManager
        ? input.sessionManager(sdk, sessionId)
        : sdk.SessionManager.inMemory(input.cwd, { id: sessionId });
      if (input.resume === undefined) {
        writeWorkflowChildEntry(
          manager as {
            appendCustomEntry(customType: string, data?: unknown): string;
          },
          input.lineage,
        );
      }
      if (input.selection) {
        writeDirectorSelectionEntry(
          manager as {
            appendCustomEntry(customType: string, data?: unknown): string;
          },
          input.selection,
        );
      }
      return manager;
    },
    ...(input.providerRetries === undefined
      ? {}
      : { providerRetries: input.providerRetries }),
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    sessionId,
    ...(nestedRunLease === undefined ? {} : { nestedRunLease }),
    sessionIdPrefix: input.role === "planner" ? "planner-child" : "orch-child",
    bindMode: "print",
    ...(input.uiContext === undefined ? {} : { uiContext: input.uiContext }),
    ...(onDisposeWithLease === undefined
      ? {}
      : { onDispose: onDisposeWithLease }),
    missingModelError: (label) =>
      `${roleLabel} model ${label} is not in the model registry — set it with /role set ${input.role} <provider/model> or /profile.`,
    authCheck: async ({ modelRuntime, providerSeed }) => {
      const auth = await checkReviewerProviderAuth(
        modelRuntime,
        input.modelRef.provider,
      );
      if (auth.configured) return { ok: true };
      return {
        ok: false,
        error: `${roleLabel} provider ${input.modelRef.provider} is not configured: ${describeSeedResult(
          providerSeed,
        )}. Configure auth or choose another ${roleLabel} model; nothing was dispatched.`,
      };
    },
    validate: ({ extensionsResult, activeTools, callableTools, session }) => {
      const loaded = Array.isArray(
        (extensionsResult as { extensions?: unknown[] } | undefined)
          ?.extensions,
      )
        ? (extensionsResult as { extensions: Array<Record<string, unknown>> })
            .extensions
        : [];
      const self = input.selfExtensionPath.replace(/\\/g, "/");
      const found = loaded.some((ext) => {
        const path = String(ext.path ?? ext.resolvedPath ?? "").replace(
          /\\/g,
          "/",
        );
        return path === self || path.endsWith("/workflow/index.ts");
      });
      if (!found) {
        return {
          ok: false,
          error:
            "the Workflow extension did not load in the child, so its policies would be missing; refusing to run an unguarded child",
        };
      }
      if (
        Array.isArray(activeTools) &&
        !activeTools.includes(ORCHESTRATOR_CHILD_MANDATORY_TOOL)
      ) {
        return {
          ok: false,
          error: `the child does not expose \`${ORCHESTRATOR_CHILD_MANDATORY_TOOL}\`, so progress could not be tracked; refusing to run it`,
        };
      }
      const validated = validateChildToolSurface({
        plan,
        activeTools,
        callableTools,
        childInfo:
          typeof (session as { getAllTools?: unknown }).getAllTools === "function"
            ? (session as { getAllTools: () => never[] }).getAllTools()
            : undefined,
      });
      if (!validated.ok) return { ok: false, error: validated.reason };
      return { ok: true };
    },
    ...(input.loadSdk === undefined ? {} : { loadSdk: input.loadSdk }),
  });

  if (!result.ok || !result.session) {
    return {
      ok: false,
      ...(result.modelLabel ? { modelLabel: result.modelLabel } : {}),
      error: result.error ?? "the child session could not be created",
    };
  }
  return {
    ok: true,
    child: result.session,
    ...(result.modelLabel ? { modelLabel: result.modelLabel } : {}),
    generation: plan.generation,
    composition: plan,
  };
}

/** Marker used by the child extension to detect its own identity. */
export { ORCHESTRATOR_CHILD_ENTRY, ORCHESTRATOR_CHILD_VERSION };
