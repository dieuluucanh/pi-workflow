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
  type OrchestratorChildContext,
  type OrchestratorChildContract,
} from "./orchestrator-child-contract.ts";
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
  /** The exact allowlist passed to the SDK session. */
  tools: string[];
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
  const tools = [
    ...new Set([
      ...ORCHESTRATOR_CHILD_REQUIRED_TOOLS,
      ORCHESTRATOR_CHILD_SUBAGENT_TOOL,
      ...(input?.extraTools ?? []),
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
  return resolved.selection.tools;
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
  /** Parent UI bridge; permission dialogs only. */
  uiContext?: unknown;
  /** Extra active tools from the parent session's non-Workflow set. */
  extraTools?: string[];
  providerRetries?: number;
  sessionId?: string;
  /** Child-extension teardown, run after `AgentSession.dispose()`. */
  onDispose?: () => void;
  loadSdk?: () => Promise<unknown>;
}

export interface CreateOrchestratorChildResult {
  ok: boolean;
  child?: InProcessChildSession;
  modelLabel?: string;
  error?: string;
}

/**
 * Create the child session. The caller sends the kickoff prompt after this
 * returns `ok: true`.
 */
export async function createOrchestratorBuildChild(
  input: CreateOrchestratorChildInput,
): Promise<CreateOrchestratorChildResult> {
  const contract = childContractFromContext(input.context);
  const policy = resolveOrchestratorChildToolPolicy({
    extraTools: input.extraTools,
    contract,
  });
  if (!policy.ok) {
    return {
      ok: false,
      error: `The row contract cannot produce a Build child: ${policy.error}. Nothing was dispatched.`,
    };
  }
  const tools = policy.selection.tools;

  const result = await createInProcessChildSession({
    cwd: input.cwd,
    agentDir: input.agentDir,
    modelRef: input.modelRef,
    findModel: input.findModel,
    parentProviders: input.parentProviders,
    providerRetries: input.providerRetries,
    noExtensions: true,
    additionalExtensionPaths: [input.selfExtensionPath],
    noPromptTemplates: true,
    noThemes: true,
    appendSystemPrompt: [
      buildOrchestratorChildSystemPrompt(input.context),
    ],
    tools,
    requiredTools: [...policy.selection.requiredTools],
    sessionManager: (sdk, sessionId) => {
      const manager = sdk.SessionManager.inMemory(input.cwd, {
        id: sessionId,
      }) as {
        appendCustomEntry?: (customType: string, data?: unknown) => unknown;
      };
      manager.appendCustomEntry?.(ORCHESTRATOR_CHILD_ENTRY, input.context);
      return manager;
    },
    sessionId: input.sessionId,
    sessionIdPrefix: "orch-child",
    bindMode: "print",
    uiContext: input.uiContext,
    onDispose: input.onDispose,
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
    validate: ({ extensionsResult }) => {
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
  };
}

/** Marker used by the child extension to detect its own identity. */
export { ORCHESTRATOR_CHILD_ENTRY, ORCHESTRATOR_CHILD_VERSION };
