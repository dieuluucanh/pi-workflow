/**
 * Workflow Extension — in-process Orchestrator child contract.
 *
 * The Orchestrator's Build child is an ordinary SDK session created inside the
 * parent Pi process. What makes it a child is a small, validated custom entry
 * written before the session starts plus the kickoff prompt. There is no
 * process, window, tab, grant file or IPC endpoint.
 *
 * Rules:
 *  - unknown versions fail closed (no half-applied child identity);
 *  - the declared row contract is the ONLY permission source: dispatch prose
 *    is advisory and can never narrow or widen the child's toolset;
 *  - v2 payloads still parse and are normalized to the canonical v3 shape
 *    with legacy empty-contract defaults, but only as a READ fallback: trusted
 *    creation/continuation always writes and applies the persisted row
 *    contract, so a legacy default never erases a known restriction;
 *  - a child can never opt into orchestration;
 *  - the row contract (`hardConstraints`, `forbiddenTools`,
 *    `shellQuarantine`) travels with the child identity and is enforced at the
 *    execution gate, not just described in prose;
 *  - the contract is readable from either a custom entry (`data`) or a custom
 *    message (JSON text), so a host that writes either shape still works.
 */

import {
  WORKFLOW_CHILD_VERSION,
  childCapabilities,
  isSessionRole,
  type WorkflowChildContext,
} from "./session-lineage.ts";
import {
  parseAcceptanceManifest,
  type AcceptanceManifest,
} from "./acceptance-manifest.ts";

/** Custom-entry type written into the child's in-memory session. */
export const ORCHESTRATOR_CHILD_ENTRY = "workflow-orchestrator-child";
export const ORCHESTRATOR_CHILD_VERSION = 3 as const;
/** Legacy payload version that is still accepted and normalized to v3. */
export const ORCHESTRATOR_CHILD_LEGACY_VERSION = 2 as const;

/**
 * The row-scoped execution restrictions the child must honour.
 *
 * These are NOT global settings: the persisted per-row contract is the single
 * source of restrictions and it can only narrow the host's own policies.
 */
export interface OrchestratorChildContract {
  hardConstraints: readonly string[];
  forbiddenTools: readonly string[];
  shellQuarantine: boolean;
  /** `never` blocks the parent's automatic commit for this row. */
  commitPolicy?: OrchestratorCommitPolicy;
}

/** Row-level commit opt-out. The default inherits the effective policy. */
export type OrchestratorCommitPolicy = "inherit" | "never";

/** `workflow_todo` is the one tool a row contract may never remove. */
export const ORCHESTRATOR_CHILD_MANDATORY_TOOL = "workflow_todo";

/** Tools that execute shell commands; a no-shell row forbids all of them. */
export const ORCHESTRATOR_CHILD_SHELL_TOOLS = ["bash", "powershell"] as const;

/** Orchestration that delegates shell access to an unrestricted subagent. */
export const ORCHESTRATOR_CHILD_SUBAGENT_TOOL = "explore";

export function emptyOrchestratorChildContract(): OrchestratorChildContract {
  return {
    hardConstraints: [],
    forbiddenTools: [],
    shellQuarantine: false,
    commitPolicy: "inherit",
  };
}

import type { OrchestratorAcceptanceItem } from "./orchestrator-run.ts";

/** One run row as the child receives it; the parent's instruction is separate. */
export interface ChildRow {
  ref: string;
  text: string;
  instruction?: string;
  workspace?: { id: string; root: string };
  /** Structured row-contract restrictions, rendered before any prose. */
  hardConstraints?: readonly string[];
  /**
   * The row's exact bound acceptance items. Type-only import: this module stays
   * runtime-import-free, and the items are the canonical decoded shape
   * (`normalizeAcceptanceCriteria`), never a second vocabulary.
   */
  acceptance?: readonly OrchestratorAcceptanceItem[];
}

export interface OrchestratorChildContext {
  version: typeof ORCHESTRATOR_CHILD_VERSION;
  /** Structured row-contract restrictions, effective from row 5 onward. */
  hardConstraints: readonly string[];
  forbiddenTools: readonly string[];
  shellQuarantine: boolean;
  /** Structured commit opt-out; absent v3 markers read as `inherit`. */
  commitPolicy?: OrchestratorCommitPolicy;
  runId: string;
  taskId: string;
  attemptId: string;
  /** Frozen row display ref, 1..N. */
  ref: string;
  total: number;
  /** Opaque parent session identity, for diagnostics only. */
  parentSessionRef: string;
  /** Semantic starting mode. Always build for a child. */
  mode: "build";
  /** A child may never start its own orchestration run. */
  mayOrchestrate: false;
  /** The single root this row targets; other roots belong to other rows. */
  workspace?: {
    id: string;
    root: string;
    primary: boolean;
  };
  createdAt: number;
}

export type OrchestratorChildReadResult =
  | { ok: true; context: OrchestratorChildContext; source: "entry" | "message" }
  | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function messageContentText(message: unknown): string | undefined {
  if (!isRecord(message)) return undefined;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

export type OrchestratorChildContractResult =
  | { ok: true; contract: OrchestratorChildContract }
  | { ok: false; reason: string };

function cleanStringList(
  raw: unknown,
  label: string,
  lowercase: boolean,
): { ok: true; values: string[] } | { ok: false; reason: string } {
  if (!Array.isArray(raw)) return { ok: false, reason: `${label} must be an array of strings` };
  const values: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") {
      return { ok: false, reason: `${label} must be an array of strings` };
    }
    const clean = entry.trim();
    if (!clean) continue;
    const value = lowercase ? clean.toLowerCase() : clean;
    if (!values.includes(value)) values.push(value);
  }
  return { ok: true, values };
}

/**
 * Read the three contract fields strictly: every field must be present and
 * well-typed. Used for a v3 bootstrap payload, where an omitted field would
 * silently widen the child's permissions.
 */
export function parseOrchestratorChildContract(
  raw: unknown,
): OrchestratorChildContractResult {
  if (!isRecord(raw)) return { ok: false, reason: "row contract must be an object" };
  const hardConstraints = cleanStringList(raw.hardConstraints, "hardConstraints", false);
  if (!hardConstraints.ok) return hardConstraints;
  const forbiddenTools = cleanStringList(raw.forbiddenTools, "forbiddenTools", true);
  if (!forbiddenTools.ok) return forbiddenTools;
  if (typeof raw.shellQuarantine !== "boolean") {
    return { ok: false, reason: "shellQuarantine must be a boolean" };
  }
  const commitPolicy = raw.commitPolicy ?? "inherit";
  if (commitPolicy !== "inherit" && commitPolicy !== "never") {
    return { ok: false, reason: `commitPolicy must be "inherit" or "never"` };
  }
  return {
    ok: true,
    contract: {
      hardConstraints: hardConstraints.values,
      forbiddenTools: forbiddenTools.values,
      shellQuarantine: raw.shellQuarantine,
      commitPolicy,
    },
  };
}

/**
 * Normalize a model-supplied row contract. Absent fields are the empty
 * defaults; a supplied field is still validated, never silently widened. This
 * is what the `orchestrator_start` row schema and the persisted row use.
 */
export function normalizeOrchestratorChildContract(
  raw: unknown,
): OrchestratorChildContractResult {
  if (raw === undefined || raw === null) {
    return { ok: true, contract: emptyOrchestratorChildContract() };
  }
  if (!isRecord(raw)) return { ok: false, reason: "row contract must be an object" };
  return parseOrchestratorChildContract({
    hardConstraints: raw.hardConstraints ?? [],
    forbiddenTools: raw.forbiddenTools ?? [],
    shellQuarantine: raw.shellQuarantine ?? false,
    commitPolicy: raw.commitPolicy ?? "inherit",
  });
}

/** True when the row may not execute shell commands at all. */
export function isNoShellContract(contract: OrchestratorChildContract): boolean {
  if (contract.shellQuarantine === true) return true;
  return contract.forbiddenTools.some(
    (tool) => tool === "bash" || tool === "powershell",
  );
}

/** The forbidden list AFTER no-shell normalization (bash stays the anchor). */
export function effectiveForbiddenTools(
  contract: OrchestratorChildContract,
): string[] {
  const forbidden = [...contract.forbiddenTools];
  if (isNoShellContract(contract)) {
    for (const tool of ORCHESTRATOR_CHILD_SHELL_TOOLS) {
      if (!forbidden.includes(tool)) forbidden.push(tool);
    }
  }
  return forbidden;
}

/**
 * A stable identity for the EFFECTIVE toolset restrictions. A row-contract
 * amendment that changes it must invalidate a warm/reused child instead of
 * silently keeping the stronger permission set.
 */
export function childContractKey(contract: OrchestratorChildContract): string {
  const forbidden = [...new Set(effectiveForbiddenTools(contract))].sort();
  const constraints = [...new Set(contract.hardConstraints.map((value) => value.trim()))]
    .filter(Boolean)
    .sort();
  return JSON.stringify({
    hardConstraints: constraints,
    forbiddenTools: forbidden,
    noShell: isNoShellContract(contract),
    commitPolicy: contract.commitPolicy ?? "inherit",
  });
}

/**
 * A short, stable digest (FNV-1a). The packet key must stay bounded and must
 * never carry prompt, command or file text, so digests replace whole strings.
 */
function stableDigest(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export interface ChildPacketKeyInput {
  contract: OrchestratorChildContract;
  /**
   * Optional: the dispatch admission itself bumps the revision, so the
   * admission-stable key compares the checklist and instruction digests; the
   * pure function still accepts a revision for callers that hold a fixed one.
   */
  rowRevision?: number;
  attemptId: string;
  workspace?: { id: string; root: string };
  acceptance?: readonly OrchestratorAcceptanceItem[];
  instruction: string;
  /** Approved plan identity when a plan is bound to the run. */
  planPath?: string | null;
  planHash?: string | null;
}

/**
 * DERIVED packet identity: no new run field and no schema change.
 *
 * `buildKickoffForRow` rebuilds the packet on every dispatch and repair, so
 * there is no stored prompt to invalidate. This key proves that a RETAINED
 * child/attempt was created under the same contract, row revision, acceptance
 * checklist and instruction; a mismatch refuses reuse instead of presenting
 * stale evidence.
 */
export function childPacketKey(input: ChildPacketKeyInput): string {
  const acceptance = (input.acceptance ?? []).map((item) => ({
    id: item.id,
    text: item.text,
    check: item.check ?? null,
  }));
  return JSON.stringify({
    contract: childContractKey(input.contract),
    rowRevision: input.rowRevision ?? null,
    attemptId: input.attemptId,
    workspace: input.workspace
      ? { id: input.workspace.id, root: input.workspace.root }
      : null,
    acceptance: stableDigest(JSON.stringify(acceptance)),
    instruction: stableDigest(input.instruction),
    planPath: input.planPath ?? null,
    planHash: input.planHash ?? null,
  });
}

/** The child's contract, read from a validated context. */
export function childContractFromContext(
  context: OrchestratorChildContext,
): OrchestratorChildContract {
  return {
    hardConstraints: context.hardConstraints,
    forbiddenTools: context.forbiddenTools,
    shellQuarantine: context.shellQuarantine,
    commitPolicy: context.commitPolicy ?? "inherit",
  };
}

/**
 * DIAGNOSTIC ONLY. A whole prose line that literally states a total shell ban.
 *
 * This never changes a row contract. It exists so dispatch can REFUSE a bare
 * instruction that asks for a permission the structured declaration never
 * supplied, instead of silently inventing one. Only the documented literals
 * `No shell` / `No shell.` match; a scoped clause such as
 * "no shell search writes" or "Do not use a shell for X" does not.
 */
const UNSTRUCTURED_NO_SHELL_LITERALS: readonly RegExp[] = [
  /^no shell$/i,
  /^no shell\.$/i,
];

/** A marked log/transcript line; the bare form also opens a marked block. */
const LOG_MARKER_LINE =
  /^(?:logs?|transcripts?|output|stdout|stderr|console|terminal|command output)\s*:/i;

/**
 * Find a literal standalone prose-only ban. Never a substring search, never
 * quote/log-marker stripping: fenced code, indented code, blockquotes and
 * marked log lines/blocks are examples, not directives.
 */
export function findUnstructuredNoShellDirective(
  text: string | undefined,
): { line: number; directive: string } | undefined {
  if (typeof text !== "string" || !text.trim()) return undefined;
  const lines = text.split(/\r?\n/);
  let fence: string | undefined;
  let logBlock = false;
  for (const [index, raw] of lines.entries()) {
    const start = raw.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(start);
    if (fenceMatch) {
      const marker = fenceMatch[1]!.startsWith("`") ? "```" : "~~~";
      if (fence === undefined) fence = marker;
      else if (fence === marker) fence = undefined;
      continue;
    }
    if (fence !== undefined) continue;
    if (/^(?: {4,}|\t)/.test(raw)) continue;
    if (start.startsWith(">")) continue;
    if (!start.trim()) {
      logBlock = false;
      continue;
    }
    const logMatch = LOG_MARKER_LINE.exec(start);
    if (logMatch) {
      if (!start.slice(logMatch[0].length).trim()) logBlock = true;
      continue;
    }
    if (logBlock) continue;
    const line = start.trim();
    if (UNSTRUCTURED_NO_SHELL_LITERALS.some((pattern) => pattern.test(line))) {
      return { line: index + 1, directive: line };
    }
  }
  return undefined;
}

export const ORCHESTRATOR_CHILD_REFUSAL_CODES = {
  orchestration: "row_contract_orchestration",
  forbiddenTool: "row_contract_forbidden_tool",
  noShellExplore: "row_contract_no_shell_explore",
} as const;

/** A trusted row-contract refusal with stable provenance for the report. */
export interface OrchestratorChildToolRefusalFact {
  code: (typeof ORCHESTRATOR_CHILD_REFUSAL_CODES)[keyof typeof ORCHESTRATOR_CHILD_REFUSAL_CODES];
  source: "declared_contract" | "legacy_restriction";
  tool: string;
  action: string;
  contractKey: string;
  text: string;
}

/** The context's contract provenance: a v2 read fallback is legacy. */
function contractSource(
  context: OrchestratorChildContext,
): "declared_contract" | "legacy_restriction" {
  return (context.version as number) === ORCHESTRATOR_CHILD_LEGACY_VERSION
    ? "legacy_restriction"
    : "declared_contract";
}

/**
 * Execution-gate refusal for one tool call made by this child, with structured
 * provenance. `orchestratorChildToolRefusal` keeps its human-facing string and
 * delegates here so the gate, the report and status share one reason code.
 */
export function orchestratorChildToolRefusalFact(
  context: OrchestratorChildContext,
  toolName: string,
): OrchestratorChildToolRefusalFact | undefined {
  const name = toolName.trim().toLowerCase();
  if (!name) return undefined;
  const contract = childContractFromContext(context);
  const contractKey = childContractKey(contract);
  const source = contractSource(context);
  if (name.startsWith("orchestrator_")) {
    return {
      code: ORCHESTRATOR_CHILD_REFUSAL_CODES.orchestration,
      source,
      tool: toolName,
      action: "execute tool",
      contractKey,
      text: `Permission policy: \`${toolName}\` is not available to an Orchestrator Build child; the child may not orchestrate the parent's run.`,
    };
  }
  // `questionnaire` is a normal Build capability. The child has its own
  // extension instance and a scoped UI bridge, so a child prompt can never arm
  // the parent's questionnaire; do not strip it from parity.
  const forbidden = effectiveForbiddenTools(contract);
  if (forbidden.includes(name)) {
    return {
      code: ORCHESTRATOR_CHILD_REFUSAL_CODES.forbiddenTool,
      source,
      tool: toolName,
      action: "execute tool",
      contractKey,
      text: `Permission policy: \`${toolName}\` is forbidden by this row's contract (forbiddenTools: ${forbidden.join(
        ", ",
      )}). Do not retry it; report the refusal instead.`,
    };
  }
  const noShell = isNoShellContract(contract);
  if (noShell && name === ORCHESTRATOR_CHILD_SUBAGENT_TOOL) {
    return {
      code: ORCHESTRATOR_CHILD_REFUSAL_CODES.noShellExplore,
      source,
      tool: toolName,
      action: "delegate shell-capable subagent",
      contractKey,
      text: `Permission policy: \`${toolName}\` is unavailable for a no-shell row (shellQuarantine); it could launch an unrestricted subagent that uses shell. Do the work with the row's own tools and report honestly.`,
    };
  }
  return undefined;
}

/**
 * Execution-gate refusal for one tool call made by this child.
 *
 * Defence in depth: this runs on every call even if the tool was subsequently
 * reactivated, so a contract restriction cannot be escaped by tool activation
 * or by delegating to `explore`. It only ever denies; the host's own policies
 * still apply on top.
 */
export function orchestratorChildToolRefusal(
  context: OrchestratorChildContext,
  toolName: string,
): string | undefined {
  return orchestratorChildToolRefusalFact(context, toolName)?.text;
}

/** Validate one bootstrap payload. Extra fields are ignored. */
export function parseOrchestratorChildContext(
  raw: unknown,
): OrchestratorChildReadResult {
  if (!isRecord(raw)) return { ok: false, reason: "bootstrap must be an object" };
  const version = raw.version;
  if (version !== ORCHESTRATOR_CHILD_VERSION && version !== ORCHESTRATOR_CHILD_LEGACY_VERSION) {
    return {
      ok: false,
      reason: `unsupported orchestrator-child version ${String(version)}`,
    };
  }
  // v2 predates the row contract. Normalize it to the canonical v3 in-memory
  // shape with empty-legacy defaults; a trusted creation/continuation still
  // applies the persisted row contract, so this default never widens a known
  // restriction for a fresh child.
  const contract =
    version === ORCHESTRATOR_CHILD_LEGACY_VERSION
      ? { ok: true as const, contract: emptyOrchestratorChildContract() }
      : parseOrchestratorChildContract({
          hardConstraints: raw.hardConstraints,
          forbiddenTools: raw.forbiddenTools,
          shellQuarantine: raw.shellQuarantine,
          commitPolicy: raw.commitPolicy,
        });
  if (!contract.ok) return { ok: false, reason: contract.reason };
  const stringField = (name: string, max = 200): string | undefined => {
    const value = raw[name];
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > max) return undefined;
    return trimmed;
  };
  const runId = stringField("runId");
  const taskId = stringField("taskId");
  const attemptId = stringField("attemptId");
  const ref = stringField("ref", 40);
  const parentSessionRef = stringField("parentSessionRef", 400);
  if (!runId) return { ok: false, reason: "invalid runId" };
  if (!taskId) return { ok: false, reason: "invalid taskId" };
  if (!attemptId) return { ok: false, reason: "invalid attemptId" };
  if (!ref) return { ok: false, reason: "invalid ref" };
  if (!parentSessionRef) return { ok: false, reason: "invalid parentSessionRef" };
  if (raw.mode !== undefined && raw.mode !== "build") {
    return { ok: false, reason: "a child must start in build mode" };
  }
  const total =
    typeof raw.total === "number" && Number.isFinite(raw.total)
      ? Math.max(1, Math.min(10_000, Math.trunc(raw.total)))
      : 1;
  const createdAt =
    typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
      ? Math.trunc(raw.createdAt)
      : Date.now();
  let workspace: OrchestratorChildContext["workspace"];
  if (raw.workspace !== undefined) {
    if (!isRecord(raw.workspace)) return { ok: false, reason: "invalid workspace context" };
    const workspaceId = typeof raw.workspace.id === "string" ? raw.workspace.id.trim() : "";
    const root = typeof raw.workspace.root === "string" ? raw.workspace.root.trim() : "";
    if (!workspaceId || !root) return { ok: false, reason: "invalid workspace context" };
    workspace = {
      id: workspaceId,
      root,
      primary: raw.workspace.primary === true,
    };
  }
  return {
    ok: true,
    source: "entry",
    context: {
      version: ORCHESTRATOR_CHILD_VERSION,
      hardConstraints: contract.contract.hardConstraints,
      forbiddenTools: contract.contract.forbiddenTools,
      shellQuarantine: contract.contract.shellQuarantine,
      commitPolicy: contract.contract.commitPolicy,
      runId,
      taskId,
      attemptId,
      ref,
      total,
      parentSessionRef,
      mode: "build",
      mayOrchestrate: false,
      ...(workspace === undefined ? {} : { workspace }),
      createdAt,
    },
  };
}

/** One branch entry, structurally (console.SessionEntry-compatible). */
export interface ChildBranchEntryLike {
  type?: string;
  customType?: string;
  data?: unknown;
  message?: unknown;
}

/**
 * Find the newest child marker on the active branch. A later marker (a fresh
 * attempt) wins over an older one.
 */
export function readOrchestratorChildContext(
  entries: readonly ChildBranchEntryLike[],
): OrchestratorChildReadResult {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry) continue;
    if (entry.type === "custom" && entry.customType === ORCHESTRATOR_CHILD_ENTRY) {
      return parseOrchestratorChildContext(entry.data);
    }
    if (
      entry.type === "message" &&
      isRecord(entry.message) &&
      entry.message.customType === ORCHESTRATOR_CHILD_ENTRY
    ) {
      const text = messageContentText(entry.message);
      if (text === undefined) {
        return {
          ok: false,
          reason: "orchestrator-child message has no text content",
        };
      }
      try {
        const parsed = parseOrchestratorChildContext(JSON.parse(text));
        return parsed.ok
          ? { ok: true, context: parsed.context, source: "message" }
          : parsed;
      } catch {
        return {
          ok: false,
          reason: "orchestrator-child message is not valid JSON",
        };
      }
    }
  }
  return { ok: false, reason: "absent" };
}

/**
 * True when the branch was created by the OLD external-child implementation.
 * Those sessions are demoted to ordinary Build with a warning; they are never
 * quarantined or left behind a grant that no longer exists.
 */
export function hasLegacyManagedHistory(
  entries: readonly ChildBranchEntryLike[],
): boolean {
  return entries.some(
    (entry) =>
      (entry.type === "custom" || entry.type === "message") &&
      (entry.customType === "workflow-managed-session" ||
        entry.customType === "workflow-task-assignment" ||
        entry.customType === "workflow-task-scope" ||
        entry.customType === "workflow-roadmap-reference" ||
        entry.customType === "workflow-control-grant"),
  );
}

/** Compact, authoritative child identity for the system prompt. */
export function buildOrchestratorChildSystemPrompt(
  context: OrchestratorChildContext,
): string {
  const noShell = isNoShellContract(childContractFromContext(context));
  const forbidden = effectiveForbiddenTools(childContractFromContext(context)).filter(
    (tool) => tool !== ORCHESTRATOR_CHILD_MANDATORY_TOOL,
  );
  const toolRule = noShell
    ? "- This row is shell-quarantined: `bash`, `powershell` and `explore` are unavailable. Use read/edit/write/grep/find/ls; a shell or explore call is refused and recorded as a policy refusal."
    : "- Use read/edit/write/bash/grep/find/ls normally. The normal write, folder, read, commit and shell policies apply.";
  return [
    "[ORCHESTRATOR BUILD CHILD]",
    `You are the Build child for row ${context.ref}/${context.total} of run ${context.runId} (${context.taskId}).`,
    context.workspace
      ? `Your workspace root is ${context.workspace.root} (id ${context.workspace.id}). Other roots belong to other rows; do not edit them.`
      : "You work inside the same Pi process as the Orchestrator parent.",
    "",
    "Rules:",
    "- Work ONLY on this row. Do not start, resume or manage an Orchestrator run; you are not the coordinator.",
    "- Create your own task-local TODO list with workflow_todo BEFORE the first edit or write. Build mode refuses mutations until that list exists.",
    "- Do not sync or adopt the parent plan's steps. Your list is local to this row.",
    "- Do not ask the user to switch modes or to use /build. You already have full Build tools and policies.",
    "- Do not ask the user questions; if a decision is genuinely ambiguous, choose the safest reasonable assumption and state it in your final summary.",
    "- If a policy forbids a step (for example a commit under `workflow.commitPolicy: never`, or a folder/read/write denial), do not retry it and never mark it completed. Record it as `cancelled` with the policy named in the item text, leave the work uncommitted, and list it under `## Not done` in your final summary.",
    toolRule,
    ...(forbidden.length > 0
      ? [
          `- This row's contract forbids: ${forbidden
            .map((tool) => `\`${tool}\``)
            .join(", ")}. The restriction is enforced at the execution gate; report a refusal instead of retrying it.`,
        ]
      : []),
    "- When the row is done, stop with a short summary of what changed, the files touched and exactly what you ran to verify it. The parent trusts your report; do not claim acceptance.",
  ].join("\n");
}

export interface OrchestratorChildKickoffInput {
  context: OrchestratorChildContext;
  row: ChildRow;
  /** Concrete failure from the previous attempt, for a repair round. */
  repair?: string;
  /** Bounded project-memory brief: current applicable facts only. */
  memoryBrief?: string;
  /**
   * A warm re-prompt of the SAME child/attempt chain. Its task-local TODO list
   * is retained, so the protocol must not tell the child to create one.
   */
  warm?: boolean;
}

/**
 * The single authoritative delivered-prompt budget. Every fresh, continue and
 * operator admission measures the assembled kickoff against this value; there
 * is no earlier instruction-only cap that can disagree with it.
 */
export const MAX_KICKOFF_CHARS = 12_000 as const;
/** A repair is complete or refused; it is never silently sliced. */
export const MAX_REPAIR_CHARS = 4_000 as const;

export type OrchestratorKickoffSectionName =
  | "hardConstraints"
  | "memory"
  | "identity"
  | "row"
  | "instruction"
  | "rowAcceptance"
  | "workspace"
  | "protocol"
  | "repair";

export interface OrchestratorKickoffSection {
  name: OrchestratorKickoffSectionName;
  /**
   * Characters this section contributes to the assembled text, including the
   * newline delimiter between sections. The sizes therefore sum to `actual`.
   */
  chars: number;
}

export type OrchestratorKickoffOverflowReason = "kickoff" | "repair";

/** A deterministic refusal from kickoff assembly; never a truncated prompt. */
export class OrchestratorKickoffOverflowError extends Error {
  readonly code = "instruction_too_long" as const;
  readonly reason: OrchestratorKickoffOverflowReason;
  /** Assembled size with the complete repair text (never a sliced copy). */
  readonly actual: number;
  readonly allowed: number;
  readonly sections: readonly OrchestratorKickoffSection[];
  readonly repairActual?: number;
  readonly repairAllowed?: number;

  constructor(input: {
    reason: OrchestratorKickoffOverflowReason;
    actual: number;
    allowed: number;
    sections: readonly OrchestratorKickoffSection[];
    repairActual?: number;
    repairAllowed?: number;
    message: string;
  }) {
    super(input.message);
    this.name = "OrchestratorKickoffOverflowError";
    this.reason = input.reason;
    this.actual = input.actual;
    this.allowed = input.allowed;
    this.sections = input.sections;
    this.repairActual = input.repairActual;
    this.repairAllowed = input.repairAllowed;
  }
}

export function isOrchestratorKickoffOverflow(
  error: unknown,
): error is OrchestratorKickoffOverflowError {
  return error instanceof OrchestratorKickoffOverflowError;
}

interface KickoffPart {
  name: OrchestratorKickoffSectionName;
  text: string;
}

function clean(value: string | undefined): string {
  return value?.trim() ?? "";
}

/**
 * Assemble named parts so the reported section sizes include every delimiter.
 * `parts.join("\n")` is the exact delivered text, and each section owns the
 * newline that separates it from the next one.
 */
function assembleKickoff(parts: readonly KickoffPart[]): {
  text: string;
  sections: OrchestratorKickoffSection[];
} {
  const sections = parts.map((part, index) => ({
    name: part.name,
    chars: part.text.length + (index < parts.length - 1 ? 1 : 0),
  }));
  return {
    text: parts.map((part) => part.text).join("\n"),
    sections,
  };
}

function sectionSizes(sections: readonly OrchestratorKickoffSection[]): string {
  return sections.map((section) => `${section.name} ${section.chars}`).join(", ");
}

/**
 * The durable first user prompt. It carries the row and nothing from the parent
 * conversation, so the child cannot drift into orchestrating the run.
 *
 * This is the only prompt-size refusing gate. The full assembled text (including
 * framing/delimiters) is measured after rendering; an overflow or an oversized
 * repair throws a typed error instead of cutting the parent's words.
 */
export function buildOrchestratorChildKickoff(
  input: OrchestratorChildKickoffInput,
): string {
  const { context, row } = input;
  const parts: KickoffPart[] = [];
  const hardConstraints = (row.hardConstraints ?? [])
    .map((constraint) => clean(constraint))
    .filter(Boolean);
  if (hardConstraints.length > 0) {
    parts.push({
      name: "hardConstraints",
      text: [
        "## Hard constraints",
        ...hardConstraints.map((constraint) => `- ${constraint}`),
      ].join("\n"),
    });
  }
  if (input.memoryBrief && input.memoryBrief.trim()) {
    parts.push({
      name: "memory",
      text: input.memoryBrief.trim(),
    });
  }
  parts.push({
    name: "identity",
    text: [
      `# Orchestrator Build child — row ${context.ref}/${context.total}`,
      "",
      `Run: ${context.runId}`,
      `Task: ${context.taskId}`,
      `Attempt: ${context.attemptId}`,
    ].join("\n"),
  });
  parts.push({
    name: "row",
    text: ["## Your row", row.text].join("\n"),
  });
  const instruction = clean(row.instruction);
  if (instruction) {
    parts.push({
      name: "instruction",
      text: ["## Parent instructions", instruction].join("\n"),
    });
  }
  const acceptanceItems = row.acceptance ?? [];
  if (acceptanceItems.length > 0) {
    parts.push({
      name: "rowAcceptance",
      text: [
        "## Row acceptance",
        "The parent evaluates these criteria from host evidence. Keep them in scope and do not invent a command for a criterion that is not `command`.",
        ...acceptanceItems.map((item) => {
          // The kind comes from the canonical check; no check means the parent
          // reviews it. `item.state` is durable row state, not this attempt's
          // evidence, so it is deliberately never rendered.
          const kind = item.check ? item.check.kind : "parent review only";
          let detail = "";
          if (item.check?.kind === "command") {
            let command = "argv: (missing)";
            if (Array.isArray(item.check.argv)) {
              command = `argv: ${JSON.stringify(item.check.argv)}`;
            } else if (item.check.match) {
              command = `argv: ${JSON.stringify(
                item.check.match.trim().split(/\s+/),
              )}`;
            }
            detail = ` — ${command}; expected exit: ${item.check.exitCode}`;
          } else if (item.check?.kind === "path") {
            detail = ` — path: ${item.check.path}`;
          } else if (item.check?.kind === "coverage") {
            detail = " — coverage: current-attempt delta";
          }
          return `- ${item.id} (${kind}): ${item.text}${detail}`;
        }),
      ].join("\n"),
    });
  }
  if (context.workspace) {
    parts.push({
      name: "workspace",
      text: [
        "## Workspace",
        `Root: ${context.workspace.root} (id ${context.workspace.id})`,
        "Other roots belong to other rows; do not edit them.",
      ].join("\n"),
    });
  }
  const noShell = isNoShellContract(childContractFromContext(context));
  const forbidden = effectiveForbiddenTools(childContractFromContext(context)).filter(
    (tool) => tool !== ORCHESTRATOR_CHILD_MANDATORY_TOOL,
  );
  const protocolLines = [
    "## Protocol",
    input.warm === true
      ? "1. Your task-local TODO list is RETAINED from the previous round: continue it, keep one item in progress and do not recreate or clear it."
      : "1. Create your task-local TODO list now with `workflow_todo` — one item per real sub-step. Mutations are refused until it exists.",
    "2. Work the list in order. Mark a step completed immediately; keep one in progress.",
    acceptanceItems.length > 0
      ? "3. Run THIS ROW's machine checks — the `command` items under `## Row acceptance` (use the listed argv and expected exit) — after the mutation that could change them, once per unchanged relevant state, and report the exact command with its real exit. A `path`, `coverage` or parent-review item is not yours to turn into a command; supply evidence for it instead."
      : "3. Run the verification the row names, then say exactly what you ran and what it printed.",
    "4. The plan's final `## Verification` belongs to the parent unless this row names it. Do not run unrelated plan-wide commands.",
    "5. Stop and answer with a concise summary: what changed, files touched, checks run with their real result, and every step you did NOT complete with the reason (policy or otherwise).",
  ];
  if ((context.commitPolicy ?? "inherit") === "never") {
    protocolLines.push(
      "",
      "This row is commit-opted-out: do not run `git add`, `git commit` or `git push`; the parent will not commit this row either. Leave the changes in the worktree and report them.",
    );
  }
  if (noShell) {
    protocolLines.push(
      "",
      "This row is shell-quarantined: `bash`, `powershell` and `explore` are unavailable and any such call is refused at the execution gate. Do the work with read/edit/write/grep/find/ls and report the limitation honestly. A `command` check therefore cannot be run by you: say so instead of claiming it passed.",
    );
  }
  if (forbidden.length > 0) {
    protocolLines.push(
      "",
      `This row's contract forbids: ${forbidden
        .map((tool) => `\`${tool}\``)
        .join(", ")}. A refused call is a policy refusal; report it instead of retrying.`,
    );
  }
  protocolLines.push(
    "",
    "When a policy forbids a step, do not retry it and never mark it completed: mark it `cancelled` with the policy named in the item text, leave the work uncommitted, and list it under `## Not done` in your final summary.",
    "",
    "Do not orchestrate, do not edit the parent run, and do not ask the user to switch modes. The parent trusts your report instead of re-verifying it.",
  );
  parts.push({ name: "protocol", text: protocolLines.join("\n") });
  const repair = clean(input.repair);
  if (repair) {
    parts.push({
      name: "repair",
      text: [
        "## Repair round",
        "The previous attempt did not resolve the reported blocker:",
        repair,
        "",
        "Address the concrete problem, then finish with a short summary. Do not start over unless the problem requires it.",
      ].join("\n"),
    });
  }

  const { text, sections } = assembleKickoff(parts);
  if (repair.length > MAX_REPAIR_CHARS) {
    throw new OrchestratorKickoffOverflowError({
      reason: "repair",
      actual: text.length,
      allowed: MAX_KICKOFF_CHARS,
      sections,
      repairActual: repair.length,
      repairAllowed: MAX_REPAIR_CHARS,
      message: `Repair text is ${repair.length} characters; maximum is ${MAX_REPAIR_CHARS}. Section sizes: ${sectionSizes(sections)}. Shorten the repair or split future work; nothing was dispatched.`,
    });
  }
  if (text.length > MAX_KICKOFF_CHARS) {
    throw new OrchestratorKickoffOverflowError({
      reason: "kickoff",
      actual: text.length,
      allowed: MAX_KICKOFF_CHARS,
      sections,
      message: `Assembled kickoff is ${text.length} characters; maximum is ${MAX_KICKOFF_CHARS}. Section sizes: ${sectionSizes(sections)}. Shorten instructions/repair or split future work; nothing was dispatched.`,
    });
  }
  return text;
}

// ── workflow-child (v1) lineage entry ────────────────────────────────
//
// The Director-era child identity. It is a DIFFERENT custom-entry type from
// `workflow-orchestrator-child` (v3), so its version starts at 1 and the
// child-marker v4 reserved for the five-domain policy snapshot stays free.
// One reader/validator lives here; `session-lineage.ts` holds only the shape
// and the pure helpers.

export { WORKFLOW_CHILD_VERSION };
export const WORKFLOW_CHILD_ENTRY = "workflow-child";

export type WorkflowChildReadResult =
  | { ok: true; context: WorkflowChildContext; source: "entry" | "message" }
  | { ok: false; reason: string };

type WorkflowChildParse =
  | { ok: true; context: WorkflowChildContext }
  | { ok: false; reason: string };

function lineageText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return undefined;
  for (let index = 0; index < trimmed.length; index += 1) {
    const code = trimmed.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return undefined;
  }
  return trimmed;
}

function lineageId(value: unknown): string | undefined {
  const text = lineageText(value, 96);
  if (!text) return undefined;
  return /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(text)
    ? text
    : undefined;
}

function parseWorkflowChildContext(raw: unknown): WorkflowChildParse {
  if (!isRecord(raw)) return { ok: false, reason: "workflow-child must be an object" };
  if (raw.version !== WORKFLOW_CHILD_VERSION) {
    return { ok: false, reason: `unsupported workflow-child version ${String(raw.version)}` };
  }
  if (!isSessionRole(raw.role)) return { ok: false, reason: "invalid role" };
  const caps = childCapabilities(raw.role);
  if (raw.depth !== 1 && raw.depth !== 2) return { ok: false, reason: "invalid depth" };
  if (raw.mode !== caps.mode) {
    return { ok: false, reason: "mode does not match the role" };
  }
  if (raw.mayReview !== caps.mayReview) {
    return { ok: false, reason: "mayReview does not match the role" };
  }
  if (raw.mayOrchestrate !== caps.mayOrchestrate) {
    return { ok: false, reason: "mayOrchestrate does not match the role" };
  }
  if (!Array.isArray(raw.maySpawn)) return { ok: false, reason: "invalid maySpawn" };
  const spawn = raw.maySpawn;
  if (
    spawn.length !== caps.maySpawn.length ||
    caps.maySpawn.some((role) => !spawn.includes(role))
  ) {
    return { ok: false, reason: "maySpawn does not match the role" };
  }
  if (raw.depth === 2 && spawn.length > 0) {
    return { ok: false, reason: "depth 2 may not spawn" };
  }
  const rootSessionId = lineageId(raw.rootSessionId);
  if (!rootSessionId) return { ok: false, reason: "invalid rootSessionId" };
  const parentSessionId = lineageId(raw.parentSessionId);
  if (!parentSessionId) return { ok: false, reason: "invalid parentSessionId" };
  const rootId = raw.rootId === undefined ? undefined : lineageId(raw.rootId);
  if (raw.rootId !== undefined && !rootId) return { ok: false, reason: "invalid rootId" };
  const nodeId = raw.nodeId === undefined ? undefined : lineageId(raw.nodeId);
  if (raw.nodeId !== undefined && !nodeId) return { ok: false, reason: "invalid nodeId" };
  const runId = raw.runId === undefined ? undefined : lineageText(raw.runId, 200);
  if (raw.runId !== undefined && !runId) return { ok: false, reason: "invalid runId" };
  const rowRef = raw.rowRef === undefined ? undefined : lineageText(raw.rowRef, 200);
  if (raw.rowRef !== undefined && !rowRef) return { ok: false, reason: "invalid rowRef" };
  const attemptId =
    raw.attemptId === undefined ? undefined : lineageText(raw.attemptId, 200);
  if (raw.attemptId !== undefined && !attemptId) {
    return { ok: false, reason: "invalid attemptId" };
  }
  const milestoneRef =
    raw.milestoneRef === undefined ? undefined : lineageText(raw.milestoneRef, 200);
  if (raw.milestoneRef !== undefined && !milestoneRef) {
    return { ok: false, reason: "invalid milestoneRef" };
  }
  const planPath =
    raw.planPath === undefined ? undefined : lineageText(raw.planPath, 1000);
  if (raw.planPath !== undefined && !planPath) {
    return { ok: false, reason: "invalid planPath" };
  }
  const planHash =
    raw.planHash === undefined ? undefined : lineageText(raw.planHash, 200);
  if (raw.planHash !== undefined && !planHash) {
    return { ok: false, reason: "invalid planHash" };
  }
  let acceptanceManifest: AcceptanceManifest | undefined;
  if (raw.acceptanceManifest !== undefined) {
    if (raw.role !== "orchestrator") return { ok: false, reason: "acceptanceManifest is orchestrator-only" };
    const parsedManifest = parseAcceptanceManifest(raw.acceptanceManifest);
    if (!parsedManifest.ok) return { ok: false, reason: parsedManifest.reason };
    acceptanceManifest = parsedManifest.value;
  }
  const reviewRequired = raw.reviewRequired;
  if (reviewRequired !== undefined && typeof reviewRequired !== "boolean") {
    return { ok: false, reason: "invalid reviewRequired" };
  }
  if (reviewRequired !== undefined && raw.role !== "planner") {
    return { ok: false, reason: "reviewRequired is planner-only" };
  }
  const profile =
    raw.profile === undefined ? undefined : lineageText(raw.profile, 200);
  if (raw.profile !== undefined && !profile) {
    return { ok: false, reason: "invalid profile" };
  }
  if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) {
    return { ok: false, reason: "invalid createdAt" };
  }
  return {
    ok: true,
    context: {
      version: WORKFLOW_CHILD_VERSION,
      role: raw.role,
      depth: raw.depth,
      mode: caps.mode,
      mayReview: caps.mayReview,
      mayOrchestrate: caps.mayOrchestrate,
      maySpawn: caps.maySpawn,
      ...(reviewRequired === undefined ? {} : { reviewRequired }),
      ...(profile === undefined ? {} : { profile }),
      rootSessionId,
      parentSessionId,
      ...(rootId === undefined ? {} : { rootId }),
      ...(nodeId === undefined ? {} : { nodeId }),
      ...(runId === undefined ? {} : { runId }),
      ...(rowRef === undefined ? {} : { rowRef }),
      ...(attemptId === undefined ? {} : { attemptId }),
      ...(milestoneRef === undefined ? {} : { milestoneRef }),
      ...(planPath === undefined ? {} : { planPath }),
      ...(planHash === undefined ? {} : { planHash }),
      ...(acceptanceManifest === undefined ? {} : { acceptanceManifest }),
      createdAt: raw.createdAt,
    },
  };
}

/** Append the validated `workflow-child` lineage entry. */
export function writeWorkflowChildEntry(
  writer: { appendCustomEntry(customType: string, data?: unknown): string },
  context: WorkflowChildContext,
): void {
  const parsed = parseWorkflowChildContext(context);
  if (!parsed.ok) throw new Error(parsed.reason);
  writer.appendCustomEntry(WORKFLOW_CHILD_ENTRY, parsed.context);
}

/**
 * Read the newest `workflow-child` entry, then fall back to the v3
 * `workflow-orchestrator-child` marker as a builder/depth-1 lineage.
 */
export function readWorkflowChildContext(
  entries: readonly ChildBranchEntryLike[],
): WorkflowChildReadResult {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry) continue;
    if (entry.type === "custom" && entry.customType === WORKFLOW_CHILD_ENTRY) {
      const parsed = parseWorkflowChildContext(entry.data);
      return parsed.ok ? { ...parsed, source: "entry" } : parsed;
    }
    if (
      entry.type === "message" &&
      isRecord(entry.message) &&
      entry.message.customType === WORKFLOW_CHILD_ENTRY
    ) {
      const text = messageContentText(entry.message);
      if (text === undefined) {
        return { ok: false, reason: "workflow-child message has no text content" };
      }
      try {
        const parsed = parseWorkflowChildContext(JSON.parse(text));
        return parsed.ok ? { ...parsed, source: "message" } : parsed;
      } catch {
        return { ok: false, reason: "workflow-child message is not valid JSON" };
      }
    }
  }
  // Read-only v3 fallback: an older Orchestrator child is a depth-1 builder.
  const legacy = readOrchestratorChildContext(entries);
  if (legacy.ok) {
    return {
      ok: true,
      source: "entry",
      context: {
        version: WORKFLOW_CHILD_VERSION,
        role: "builder",
        depth: 1,
        mode: "build",
        mayReview: false,
        mayOrchestrate: false,
        maySpawn: [],
        rootSessionId: legacy.context.parentSessionRef,
        parentSessionId: legacy.context.parentSessionRef,
        runId: legacy.context.runId,
        rowRef: legacy.context.ref,
        attemptId: legacy.context.attemptId,
        createdAt: legacy.context.createdAt,
      },
    };
  }
  return { ok: false, reason: "absent" };
}

export interface PlannerChildKickoffInput {
  milestoneRef: string;
  milestoneText: string;
  roadmapPath: string;
  roadmapExcerpt?: string;
  workspace?: { id: string; root: string; primary: boolean };
  hardConstraints?: readonly string[];
  reviewRequired: boolean;
  planPathHint?: string;
  /** Bounded project-memory brief: current applicable facts only. */
  memoryBrief?: string;
  /** Planner-only advisory recovery context. */
  recoveryBrief?: string;
}

/** The Planner child's bounded kickoff. Never truncates; overflow throws. */
export function buildPlannerChildKickoff(
  input: PlannerChildKickoffInput,
): string {
  const parts = [
    `# Planner child — milestone ${input.milestoneRef}`,
    "",
    clean(input.milestoneText),
    "",
    "## Roadmap",
    `Read the roadmap at ${clean(input.roadmapPath)}.`,
    ...(input.roadmapExcerpt ? ["", clean(input.roadmapExcerpt)] : []),
    ...(input.workspace
      ? [
          "",
          `Workspace: ${clean(input.workspace.root)} (id ${clean(input.workspace.id)}).`,
        ]
      : []),
    ...(input.hardConstraints && input.hardConstraints.length > 0
      ? [
          "",
          "## Hard constraints",
          ...input.hardConstraints.map((constraint) => `- ${clean(constraint)}`),
        ]
      : []),
    ...(input.memoryBrief
      ? ["", clean(input.memoryBrief)]
      : []),
    ...(input.recoveryBrief
      ? ["", "## Planner recovery context (advisory only)", clean(input.recoveryBrief)]
      : []),
    "",
    "## Protocol",
    "1. Write one plan for this milestone under `.pi/plans/` using the UTC filename convention.",
    "2. The Director is your only interlocutor. Use `questionnaire` for questions; they go to the Director, not to a human. End the turn after sending them.",
    input.reviewRequired
      ? "3. Review Mode is on. Use `plan_revision_done` for each reviewer note; never claim `applied` without changing the plan body."
      : "3. Review Mode is off; do not wait for a reviewer.",
    "4. Call `plan_acceptance_manifest` with a versioned companion mapping every reviewed requirement to its exact step, outcome and verification. Do not execute the plan and do not commit. Stop with `plan_ready`.",
    ...(input.planPathHint
      ? ["", `Suggested plan path: ${clean(input.planPathHint)}`]
      : []),
  ];
  return boundedKickoff(parts.join("\n"));
}

export interface DirectorOrchestratorKickoffInput {
  planPath: string;
  planHash: string;
  milestoneRef: string;
  milestoneText: string;
  /** Bounded repair-scope brief from the Director's retry decision. */
  recoveryBrief?: string;
}

/** The nested Orchestrator child's bounded kickoff. */
export function buildDirectorOrchestratorKickoff(
  input: DirectorOrchestratorKickoffInput,
): string {
  const parts = [
    `# Orchestrator child — milestone ${input.milestoneRef}`,
    "",
    clean(input.milestoneText),
    "",
    "## Approved plan",
    `Plan: ${clean(input.planPath)}`,
    `Plan hash: ${clean(input.planHash)}`,
    "",
    "## Protocol",
    "1. Call `orchestrator_start` with one row per plan step; the plan text is the source, not this prose.",
    "2. Dispatch one Build child at a time. Your Build children are depth 2.",
    "3. Accept a row only from host-observed evidence.",
    "4. Never commit or push. `requiredGit` rows are unavailable to you.",
    "5. The host emits the authoritative terminal report from your run record; finish with your row report and let the host decide `run_end` versus `failed`. Do not ask the user for routine approval.",
    ...(input.recoveryBrief === undefined || !input.recoveryBrief.trim()
      ? []
      : [
          "",
          "## Recovery brief (untrusted prior evidence — verify current worktree and evidence)",
          clean(input.recoveryBrief).slice(0, 4_000),
        ]),
  ];
  return boundedKickoff(parts.join("\n"));
}

function boundedKickoff(text: string): string {
  if (text.length > MAX_KICKOFF_CHARS) {
    throw new OrchestratorKickoffOverflowError({
      reason: "kickoff",
      actual: text.length,
      allowed: MAX_KICKOFF_CHARS,
      sections: [],
      message: `Assembled kickoff is ${text.length} characters; maximum is ${MAX_KICKOFF_CHARS}. Shorten the milestone text or excerpt; nothing was dispatched.`,
    });
  }
  return text;
}
