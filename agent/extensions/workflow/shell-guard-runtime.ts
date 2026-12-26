/**
 * Workflow Extension — shell guard runtime adapter.
 *
 * Bridges the pure guard (`shell-guard.ts`) to Pi's tool lifecycle without
 * replacing the built-in bash/powershell tools:
 *
 *   tool_call            → supply/cap timeout, refuse empty probes, refuse
 *                          invalid timeouts, block only the affected exhausted
 *                          operation or an active capability restriction
 *   tool_result          → classify a structured outcome, emit a bounded fact,
 *                          record operation-local timeout recovery, append
 *                          actionable guidance
 *   tool_execution_end   → finalize calls that never reached tool_result
 *
 * Recovery is operation-scoped; ordinary timeouts and malformed invocations
 * never disable shell globally. Restrictions are separate from recovery
 * history and survive reset/restore/compaction.
 */

import { createHash, randomUUID } from "node:crypto";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  SHELL_GUARD_AUDIT_ENTRY,
  classifyShellOutcome,
  createShellGuardRecovery,
  detectEmptyInterpreterProbe,
  emptyProbeReason,
  isGuardedShellTool,
  normalizeShellTimeout,
  restoreLegacyShellQuarantine,
  shellCommandDigest,
  shellFailureGuidance,
  shellOperationKey,
  shellTextDigest,
  type CleanupState,
  type ShellExecutionFact,
  type ShellGuardFailureKind,
  type ShellGuardPersistedStateV3,
  type ShellHazardEvidence,
  type ShellHazardResolution,
  type ShellGuardRecovery,
  type ShellGuardToolName,
  type ShellLimits,
  type ShellOutcome,
  type ShellOutcomeClassification,
  type ShellRestriction,
  type ShellRestrictionProvenance,
} from "./shell-guard.ts";

/** SHA-256 of the exact command text; bounded audit key. */
export function shellCommandHash(command: string): string {
  return createHash("sha256").update(command, "utf8").digest("hex");
}

export interface PreparedShellCall {
  toolCallId: string;
  toolName: ShellGuardToolName;
  command: string;
  timeoutSeconds?: number;
  addedDefault: boolean;
  capped: boolean;
  /** The guard blocked this call before execution. */
  blocked?:
    | "empty-probe"
    | "invalid-timeout"
    | "operation-exhausted"
    | "restriction"
    | "policy-refused";
  blockedReason?: string;
  blockedOutcome?: ShellOutcome;
  executionId: string;
  operationId: string;
  operationKey: string;
  inputDigest: string;
  workspaceId: string;
  shellFamily: string;
  /** Conservative write-risk from admission-time mutation classification. */
  effectRisk?: "none" | "possible" | "unknown";
  startedAt: number;
  durationMs?: number;
  finalized?: boolean;
}

export interface ShellGuardResultEvent {
  toolName?: unknown;
  toolCallId?: unknown;
  input?: unknown;
  content?: unknown;
  isError?: unknown;
  durationMs?: unknown;
  structuredContent?: unknown;
  result?: unknown;
  aborted?: unknown;
  details?: unknown;
}

export interface ShellGuardPrepareMeta {
  operationKey?: string;
  inputDigest?: string;
  workspaceId?: string;
  shellFamily?: string;
  mutating?: boolean;
  /** Authorized execution/attempt lineage for operation identity. */
  lineage?: string;
}

export interface ShellGuardRuntimeDeps {
  limits: () => ShellLimits;
  notify?: (message: string, level?: "info" | "warning" | "error") => void;
  log?: (message: string, level?: "info" | "warning" | "error") => void;
  /** Persist a durable audit entry (never raw command text/output). */
  record?: (data: Record<string, unknown>) => void;
  /** Stop the current agent run without awaiting idle. */
  abort?: () => void;
  now?: () => number;
  /** Current canonical workspace identity. */
  workspaceId?: () => string;
  /** Optional operation identity for declared checks/bound obligations. */
  operationKeyFor?: (input: {
    event: { toolName?: unknown; toolCallId?: unknown; input?: unknown };
    toolName: ShellGuardToolName;
    command: string;
    shellFamily: string;
  }) => { operationKey?: string; inputDigest?: string; lineage?: string } | undefined;
  /** Conservative mutation classification for cleanup-hazard conflicts. */
  commandMayMutate?: (command: string, toolName: string) => boolean;
  /**
   * Trusted pre-launch refusal (recovery plan step 8): a policy that can
   * RELIABLY identify a shape that must never start — for example a detached
   * verification wrapper (`nohup … &`) around the armed plan's checks. A
   * refusal is a policy decision recorded before launch, never a receipt.
   */
  refuseCall?: (input: {
    command: string;
    toolName: ShellGuardToolName;
  }) => { reason: string } | undefined;
  /** Current session identity, recorded on hazards for durable ownership. */
  sessionId?: () => string;
}

export interface ShellGuardRuntime {
  /**
   * Normalize or block a tool call. Mutates `input.timeout` in place for an
   * allowed shell call, exactly as Pi documents for `tool_call` handlers.
   */
  prepare(
    event: { toolName?: unknown; toolCallId?: unknown; input?: unknown },
    meta?: ShellGuardPrepareMeta,
  ): { block: true; reason: string } | undefined;
  /** Result hook: classify a failure, append guidance, record recovery. */
  observeResult(
    event: ShellGuardResultEvent,
  ): { content?: unknown; isError?: boolean } | undefined;
  /** End hook: finalize calls that skipped `tool_result`. */
  observeEnd(event: ShellGuardResultEvent): void;
  reset(reason: string): void;
  /** Restore a persisted restriction without counting a new failure. */
  adoptQuarantine(input: {
    reason: string;
    commandHash?: string;
    at?: number;
    provenance?: ShellRestrictionProvenance;
    workspaceId?: string;
    migratableReliability?: boolean;
  }): void;
  adoptRestriction(input: {
    provenance: ShellRestrictionProvenance;
    reason: string;
    scope?: ShellRestriction["scope"];
    workspaceId?: string;
    shellFamily?: string;
    operationKey?: string;
    commandHash?: string;
    at?: number;
    invocationId?: string;
    executionId?: string;
    sessionId?: string;
    origin?: ShellRestriction["origin"];
    supervisorRef?: string;
  }): ShellRestriction;
  addRestriction(input: {
    provenance: ShellRestrictionProvenance;
    reason: string;
    scope?: ShellRestriction["scope"];
    workspaceId?: string;
    shellFamily?: string;
    operationKey?: string;
    commandHash?: string;
    at?: number;
    invocationId?: string;
    executionId?: string;
    sessionId?: string;
    origin?: ShellRestriction["origin"];
    supervisorRef?: string;
  }): ShellRestriction;
  resolveRestriction(id: string, evidence: string): boolean;
  /**
   * Independent cleanup proof for ONE invocation. A confirmed teardown of a
   * bound hazard retires exactly that hazard — never any other outstanding
   * hazard — and never rewrites the original invocation's outcome.
   * Returns "retired", "not-found" (unknown/legacy aggregate), or
   * "rejected" (missing proof).
   */
  recordCleanupConfirmed(input: {
    invocationId: string;
    evidence: string;
    supervisorRef?: string;
  }): { status: "retired" | "not-found"; retired?: ShellRestriction };
  restrictions(): ShellRestriction[];
  quarantineInfo(): { reason: string; commandHash?: string; at: number } | undefined;
  isStopped(): boolean;
  stoppedReason(): string | undefined;
  /** Bounded structured facts emitted by this runtime (one per invocation). */
  facts(): ShellExecutionFact[];
  lastFact(invocationId?: string): ShellExecutionFact | undefined;
  /** Last recovery decision reason code for diagnostics/tests. */
  lastDecision(): Record<string, unknown> | undefined;
  snapshot(): {
    failures: number;
    stopped: boolean;
    stoppedReason?: string;
    kinds: ShellGuardFailureKind[];
    operations: number;
    exhaustedOperations: string[];
    restrictions: number;
    cleanup: CleanupState[];
    limits: ShellLimits;
    pending: number;
    blocked: number;
  };
  exportState(workspaceId?: string, now?: number): ShellGuardPersistedStateV3;
  restoreState(state: unknown, workspaceId?: string): void;
  /** Validate and apply typed, single-use hazard evidence for one hazard. */
  resolveHazardWithEvidence(evidence: ShellHazardEvidence): {
    ok: boolean;
    reason?: string;
    retired?: ShellRestriction;
  };
  /** Durable resolution records (for display and out-of-band persistence). */
  resolutions(): ShellHazardResolution[];
  /** Adopt resolution records from the durable out-of-band store. */
  adoptResolutions(records: unknown): void;
  restoreLegacyQuarantine(input: {
    reason: string;
    commandHash?: string;
    at?: number;
    workspaceId?: string;
    provenance?: ShellRestrictionProvenance;
    migratableReliability?: boolean;
    cleanupReconciled?: boolean;
  }): { migrated: boolean; restriction?: ShellRestriction };
  stateVersion(): number;
  /** Bounded reliability facts for continuation/settlement consumers. */
  reliability(): {
    restrictions: ShellRestriction[];
    exhaustedOperations: string[];
    lastOutcome?: ShellOutcome;
    lastCleanup?: CleanupState;
    lastSuggestedTimeoutSeconds?: number;
  };
}

const MAX_PREPARED = 100;
const MAX_FACTS = 200;

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const text = (part as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function resultText(event: ShellGuardResultEvent): string {
  const direct = textOfContent(event.content);
  if (direct) return direct;
  const result = (event as { result?: unknown }).result;
  if (result && typeof result === "object") {
    const nested = textOfContent((result as { content?: unknown }).content);
    if (nested) return nested;
    const error = (result as { error?: unknown }).error;
    if (typeof error === "string") return error;
    if (error && typeof error === "object") {
      const message = (error as { message?: unknown }).message;
      if (typeof message === "string") return message;
    }
  }
  return "";
}

function structuredExitCode(event: ShellGuardResultEvent): number | undefined {
  const direct = event.structuredContent;
  const nested = event.result;
  for (const value of [direct, nested]) {
    if (!value || typeof value !== "object") continue;
    const code = (value as { exit_code?: unknown }).exit_code;
    if (typeof code === "number" && Number.isFinite(code)) return code;
    const inner = (value as { structuredContent?: unknown }).structuredContent;
    if (inner && typeof inner === "object") {
      const innerCode = (inner as { exit_code?: unknown }).exit_code;
      if (typeof innerCode === "number" && Number.isFinite(innerCode)) {
        return innerCode;
      }
    }
  }
  return undefined;
}

function resultIsError(event: ShellGuardResultEvent): boolean {
  if (event.isError === true) return true;
  const result = (event as { result?: unknown }).result;
  return Boolean(
    result &&
      typeof result === "object" &&
      (result as { isError?: unknown }).isError === true,
  );
}

function eventCommand(event: ShellGuardResultEvent): string {
  const input = (event as { input?: unknown }).input;
  if (!input || typeof input !== "object") return "";
  const command = (input as { command?: unknown }).command;
  return typeof command === "string" ? command : "";
}

/** Conservative fallback used only for cleanup-hazard conflict checks. */
function defaultCommandMayMutate(command: string): boolean {
  const text = String(command ?? "").trim();
  if (!text) return false;
  if (/[;|&`]|\$\(|<<|>>?/.test(text)) return true;
  const tokens = text.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i += 1;
  if (tokens[i] === "env") {
    i += 1;
    while (
      i < tokens.length &&
      (tokens[i]!.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!))
    ) {
      i += 1;
    }
  }
  const name = tokens[i];
  if (!name) return true;
  if (name === "echo" || name === "printf") return false;
  if (name === "find") {
    const args = tokens.slice(i + 1);
    return args.some((a) => /^-delete$|^-exec(dir)?$|^-ok(dir)?$/.test(a));
  }
  if (name === "git") {
    const sub = tokens.slice(i + 1).find((a) => !a.startsWith("-"));
    return !(
      sub &&
      ["status", "diff", "log", "show", "rev-parse", "ls-files", "branch"].includes(sub) &&
      (sub !== "branch" || tokens.includes("--show-current"))
    );
  }
  if (["ls", "cat", "rg", "grep", "head", "tail", "pwd", "stat", "wc"].includes(name)) {
    return false;
  }
  return true;
}

function textDigestForOutcome(text: string): string | undefined {
  if (!text) return undefined;
  return shellTextDigest(text);
}

/**
 * Create one extension-instance guard. `reset` clears eligible recovery
 * history; capability/hazard restrictions are preserved.
 */
export function createShellGuardRuntime(
  deps: ShellGuardRuntimeDeps,
): ShellGuardRuntime {
  const recovery: ShellGuardRecovery = createShellGuardRecovery();
  const executionId =
    typeof randomUUID === "function" ? `exec-${randomUUID()}` : `exec-${Date.now()}`;
  const prepared = new Map<string, PreparedShellCall>();
  const facts = new Map<string, ShellExecutionFact>();
  const decisionLog: Record<string, unknown>[] = [];
  const notified = new Set<string>();
  let version = 0;
  const now = () => deps.now?.() ?? Date.now();
  const workspaceId = () => deps.workspaceId?.() ?? "default";

  const bump = (): void => {
    version += 1;
  };

  const notify = (
    message: string,
    level: "info" | "warning" | "error" = "warning",
  ): void => {
    try {
      deps.notify?.(message, level);
    } catch {
      /* notifications are best-effort */
    }
  };

  const audit = (data: Record<string, unknown>): void => {
    try {
      deps.record?.({ entry: SHELL_GUARD_AUDIT_ENTRY, at: now(), ...data });
    } catch {
      /* audit is best-effort */
    }
  };

  const rememberFact = (fact: ShellExecutionFact): ShellExecutionFact => {
    facts.delete(fact.invocationId);
    facts.set(fact.invocationId, fact);
    while (facts.size > MAX_FACTS) {
      const oldest = facts.keys().next().value;
      if (oldest === undefined) break;
      facts.delete(oldest);
    }
    bump();
    const safe = { ...fact };
    audit({
      kind: "fact",
      fact: safe,
    });
    return safe;
  };

  const trimPrepared = (): void => {
    while (prepared.size > MAX_PREPARED) {
      const oldest = prepared.keys().next().value;
      if (oldest === undefined) break;
      prepared.delete(oldest);
    }
  };

  const nextPrepared = (
    event: { toolName?: unknown; toolCallId?: unknown; input?: unknown },
    toolName: ShellGuardToolName,
    command: string,
    meta?: ShellGuardPrepareMeta,
  ): PreparedShellCall => {
    const toolCallId =
      typeof event.toolCallId === "string" ? event.toolCallId : "";
    const shellFamily =
      meta?.shellFamily ??
      (toolName === "powershell" ? "powershell" : "bash");
    const resolved =
      deps.operationKeyFor?.({ event, toolName, command, shellFamily }) ?? {};
    const operationKey =
      meta?.operationKey ??
      resolved.operationKey ??
      shellOperationKey(toolName, command);
    const inputDigest =
      meta?.inputDigest ??
      resolved.inputDigest ??
      shellCommandDigest(command);
    const ws = meta?.workspaceId ?? workspaceId();
    const operationId = `op:${shellTextDigest(operationKey)}`;
    return {
      toolCallId,
      toolName,
      command,
      addedDefault: false,
      capped: false,
      executionId,
      operationId,
      operationKey,
      inputDigest,
      workspaceId: ws,
      shellFamily,
      startedAt: now(),
    };
  };

  const finalizeFact = (
    call: PreparedShellCall,
    observation: {
      exitCode?: number;
      isError?: boolean;
      text?: string;
      aborted?: boolean;
      via: "tool_result" | "tool_execution_end";
      durationMs?: number;
      outcomeOverride?: ShellOutcome;
      cleanupOverride?: CleanupState;
      partialEffectsOverride?: "none" | "possible" | "unknown";
      /** Trusted origin of an override (host adapter), never printed text. */
      evidenceSource?: "structured" | "event" | "text" | "host" | "none";
    },
  ): { fact: ShellExecutionFact; classification: ShellOutcomeClassification } => {
    const durationMs =
      typeof observation.durationMs === "number" && Number.isFinite(observation.durationMs)
        ? observation.durationMs
        : undefined;
    const classification = classifyShellOutcome({
      ...(observation.exitCode !== undefined ? { exitCode: observation.exitCode } : {}),
      isError: observation.isError,
      text: observation.text,
      aborted: observation.aborted,
      launched: true,
      // The native executor settles its promise only after process-tree
      // cancellation and child close. A missing/end-only event never claims
      // that positive cleanup evidence.
      nativeDeadline: observation.via === "tool_result",
    });
    let outcome = classification.outcome;
    let cleanup = classification.cleanup;
    let partialEffects = classification.partialEffects;
    if (observation.outcomeOverride) {
      outcome = observation.outcomeOverride;
      cleanup = observation.cleanupOverride ?? "not-launched";
      partialEffects = observation.partialEffectsOverride ?? "none";
    }
    if (observation.cleanupOverride) cleanup = observation.cleanupOverride;
    if (observation.partialEffectsOverride) partialEffects = observation.partialEffectsOverride;
    const fact: ShellExecutionFact = {
      executionId: call.executionId,
      operationId: call.operationId,
      invocationId: call.toolCallId || `inv-${now()}`,
      workspaceId: call.workspaceId,
      shellFamily: call.shellFamily,
      outcome,
      ...(observation.exitCode !== undefined ? { exitCode: observation.exitCode } : {}),
      ...(call.timeoutSeconds !== undefined ? { timeoutSeconds: call.timeoutSeconds } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      launched:
        outcome === "empty-probe" ||
        outcome === "invalid-arguments" ||
        outcome === "permission-denied" ||
        outcome === "guard-refused" ||
        outcome === "executor-unavailable"
          ? false
          : true,
      cancellationRequested: classification.cancellationRequested,
      ...(classification.cancellationSource
        ? { cancellationSource: classification.cancellationSource }
        : {}),
      evidenceSource:
        observation.evidenceSource ?? classification.source,
      ...(call.effectRisk ? { effectRisk: call.effectRisk } : {}),
      cleanup,
      partialEffects,
      ...(textDigestForOutcome(observation.text ?? "")
        ? { outcomeDigest: textDigestForOutcome(observation.text ?? "") }
        : {}),
    };
    const remembered = rememberFact(fact);
    return { fact: remembered, classification };
  };

  const finalizeBlocked = (
    call: PreparedShellCall,
    outcome: ShellOutcome,
    reasonCode: string,
  ): ShellExecutionFact => {
    if (call.finalized && facts.has(call.toolCallId)) {
      return facts.get(call.toolCallId)!;
    }
    call.finalized = true;
    // A pre-launch refusal never launches, so no result/end will ever arrive
    // to evict it: drop the prepared entry immediately. The finalized fact
    // stays memoized, so a late or duplicate end event cannot re-finalize.
    prepared.delete(call.toolCallId);
    const { fact } = finalizeFact(call, {
      via: "tool_execution_end",
      isError: true,
      outcomeOverride: outcome,
      cleanupOverride: "not-launched",
      partialEffectsOverride: "none",
      // The refusal is decided by the guard/host before any launch; it is
      // never derived from printed text.
      evidenceSource: "host",
      text: reasonCode,
    });
    return fact;
  };

  const addRestriction = (input: {
    provenance: ShellRestrictionProvenance;
    reason: string;
    scope?: ShellRestriction["scope"];
    workspaceId?: string;
    shellFamily?: string;
    operationKey?: string;
    commandHash?: string;
    at?: number;
    invocationId?: string;
    executionId?: string;
    sessionId?: string;
    origin?: ShellRestriction["origin"];
    supervisorRef?: string;
  }): ShellRestriction => {
    const restriction = recovery.addRestriction({
      ...input,
      workspaceId: input.workspaceId ?? workspaceId(),
    });
    bump();
    audit({
      kind: "restriction",
      restrictionId: restriction.id,
      provenance: restriction.provenance,
      scope: restriction.scope,
      reason: restriction.reason,
      workspaceId: restriction.workspaceId,
      shellFamily: restriction.shellFamily,
      operationKey: restriction.operationKey,
      commandHash: restriction.commandHash,
      ...(restriction.invocationId ? { invocationId: restriction.invocationId } : {}),
      ...(restriction.origin ? { origin: restriction.origin } : {}),
    });
    return restriction;
  };

  const ensureCleanupHazard = (
    call: PreparedShellCall,
    cleanup: CleanupState,
    outcome: ShellOutcome,
  ): void => {
    if (cleanup === "confirmed" || cleanup === "not-launched") return;
    // Unknown/unconfirmed cleanup restricts conflicting (mutating) operations
    // on the affected workspace; independent read-only diagnostics stay open.
    // EACH invocation gets its OWN bound hazard: proving one teardown retires
    // only that invocation, so two concurrent cancellations never collapse
    // into one record that could be cleared by proving the other.
    const reason = `unconfirmed cleanup after ${outcome}; conflicting operations are restricted until independently reconciled`;
    const added = addRestriction({
      provenance: "unconfirmed-cleanup",
      reason,
      scope: "workspace",
      workspaceId: call.workspaceId,
      shellFamily: call.shellFamily,
      operationKey: call.operationKey,
      invocationId: call.toolCallId || undefined,
      executionId: call.executionId,
      sessionId: deps.sessionId?.(),
      origin: "observed",
      at: now(),
    });
    // Notifications dedupe per workspace+family independently from hazard
    // identity: many hazards, one actionable notice per affected workspace.
    const key = `cleanup:${call.workspaceId}:${call.shellFamily}`;
    if (!notified.has(key)) {
      notified.add(key);
      notify(
        "Shell guard: command cleanup could not be confirmed. Mutating shell operations in this workspace are restricted until cleanup is independently reconciled; read-only diagnostics remain available. Use /shell-guard status and reconcile the listed hazard.",
        "warning",
      );
    }
    void added;
  };

  const recordTimedOutDecision = (
    call: PreparedShellCall,
    cleanup: CleanupState,
  ): ReturnType<ShellGuardRecovery["recordFailure"]> => {
    const limits = deps.limits();
    const decision = recovery.recordFailure({
      kind: "timeout",
      command: call.command,
      at: now(),
      tool: call.toolName,
      operationKey: call.operationKey,
      inputDigest: call.inputDigest,
      timeoutSeconds: call.timeoutSeconds,
      effectiveMax: limits.maxTimeoutSeconds,
      workspaceId: call.workspaceId,
      cleanup,
    });
    const summary = {
      decisionKind: "recovery-decision",
      scope: decision.scope,
      action: decision.action,
      operationKey: call.operationKey,
      operationId: call.operationId,
      invocationId: call.toolCallId,
      duplicate: "duplicate" in decision ? decision.duplicate : undefined,
      exhausted: decision.exhausted,
      reasonCode: decision.action === "stop" ? decision.reasonCode : undefined,
      suggestedTimeoutSeconds:
        decision.action === "continue" ? decision.suggestedTimeoutSeconds : undefined,
      timeoutSeconds:
        "timeoutSeconds" in decision ? decision.timeoutSeconds : undefined,
      cleanup,
      failures: decision.failures,
    };
    decisionLog.push(summary);
    while (decisionLog.length > 100) decisionLog.shift();
    bump();
    audit({ kind: "timeout", ...summary });
    // Capability-level cleanup hazard only for missing/uncertain cleanup.
    ensureCleanupHazard(call, cleanup, "timeout");
    // Operation exhaustion is local: no global restriction or latch.
    if (decision.action === "stop") {
      const key = `op-exhausted:${call.operationKey}`;
      if (!notified.has(key)) {
        notified.add(key);
        notify(
          `Shell guard: recovery for this shell operation is exhausted (${decision.reasonCode ?? decision.reason}). Independent shell commands remain available; do not repeat this unchanged operation.`,
          "warning",
        );
      }
    }
    return decision;
  };

  const handleOutcome = (
    call: PreparedShellCall,
    event: ShellGuardResultEvent,
    via: "tool_result" | "tool_execution_end",
  ): { fact: ShellExecutionFact; guidance?: string } => {
    const exitCode = structuredExitCode(event);
    const text = resultText(event);
    const isError = resultIsError(event);
    // Only the structured host flag attests a cancellation request. Printed
    // output can never flip a call to cancelled; the classify text fallback
    // stays behind the error-result gate.
    const aborted = (event as { aborted?: unknown }).aborted === true;
    const { fact } = finalizeFact(call, {
      ...(exitCode !== undefined ? { exitCode } : {}),
      isError,
      text,
      aborted,
      via,
      durationMs:
        typeof event.durationMs === "number" && Number.isFinite(event.durationMs)
          ? event.durationMs
          : undefined,
    });
    call.finalized = true;
    call.durationMs = fact.durationMs;

    if (fact.outcome === "timeout") {
      const decision = recordTimedOutDecision(call, fact.cleanup);
      return {
        fact,
        guidance: shellFailureGuidance("timeout", decision),
      };
    }
    if (fact.outcome === "user-cancelled") {
      // User cancellation is not a timeout recovery event; remain truthful
      // about cleanup uncertainty without consuming timeout budget.
      if (fact.cleanup !== "confirmed" && fact.cleanup !== "not-launched") {
        ensureCleanupHazard(call, fact.cleanup, "user-cancelled");
      }
      audit({
        kind: "cancelled",
        invocationId: call.toolCallId,
        operationId: call.operationId,
        cleanup: fact.cleanup,
      });
      return { fact };
    }
    if (fact.outcome === "invalid-arguments" || fact.outcome === "empty-probe") {
      const kind: ShellGuardFailureKind =
        fact.outcome === "empty-probe" ? "empty-probe" : "invalid-timeout";
      const decision = recovery.recordFailure({
        kind,
        command: call.command,
        at: now(),
        tool: call.toolName,
        operationKey: call.operationKey,
        inputDigest: call.inputDigest,
        workspaceId: call.workspaceId,
      });
      bump();
      audit({
        kind: "invocation-refused",
        invocationId: call.toolCallId,
        operationId: call.operationId,
        outcome: fact.outcome,
        decision: decision.action,
      });
      return {
        fact,
        guidance: shellFailureGuidance(kind, decision),
      };
    }
    if (fact.outcome === "executor-unavailable") {
      addRestriction({
        provenance: "executor-health",
        reason: "shell executor unavailable",
        scope: "workspace",
        workspaceId: call.workspaceId,
        shellFamily: call.shellFamily,
        at: now(),
      });
      notify(
        "Shell guard: the shell executor is unavailable. Shell operations in this workspace are restricted until the executor is restored.",
        "warning",
      );
      return { fact };
    }
    if (fact.outcome === "permission-denied") {
      audit({
        kind: "permission-denied",
        invocationId: call.toolCallId,
        operationId: call.operationId,
      });
    }
    // Nonzero exits remain ordinary diagnostic work, never a recovery trip.
    return { fact };
  };

  const appendGuidance = (
    event: ShellGuardResultEvent,
    guidance: string,
  ): { content?: unknown; isError?: boolean } => {
    let baseContent: unknown[] = [];
    if (Array.isArray(event.content)) {
      baseContent = event.content;
    } else if (typeof event.content === "string" && event.content) {
      baseContent = [{ type: "text", text: event.content }];
    }
    return {
      content: [...baseContent, { type: "text", text: guidance }],
      isError: true,
    };
  };

  const runtime: ShellGuardRuntime = {
    prepare(event, meta) {
      if (!isGuardedShellTool(event.toolName)) return undefined;
      const toolName = event.toolName;
      const toolCallId =
        typeof event.toolCallId === "string" ? event.toolCallId : "";
      if (!toolCallId) return undefined;
      const input = event.input;
      if (!input || typeof input !== "object") return undefined;
      const command =
        typeof (input as { command?: unknown }).command === "string"
          ? (input as { command: string }).command
          : "";
      if (!command.trim()) return undefined;

      const call = nextPrepared(event, toolName, command, meta);
      const mutating =
        meta?.mutating ?? deps.commandMayMutate?.(command, toolName) ?? defaultCommandMayMutate(command);
      call.effectRisk = mutating ? "possible" : "none";

      // An active capability/hazard restriction is authorization/operational
      // truth, not a timeout count. It blocks the affected scope only.
      const restriction = recovery.restrictionFor({
        workspaceId: call.workspaceId,
        shellFamily: call.shellFamily,
        operationKey: call.operationKey,
        mutating,
      });
      if (restriction) {
        call.blocked = "restriction";
        call.blockedReason = restriction.reason;
        // A guard restriction is a POLICY refusal decided before launch. It
        // is recorded as such; it never impersonates a broken executor.
        call.blockedOutcome =
          restriction.provenance === "authorization" ||
          restriction.provenance === "inherited-authorization" ||
          restriction.provenance === "legacy-unknown"
            ? "permission-denied"
            : "guard-refused";
        prepared.set(toolCallId, call);
        trimPrepared();
        finalizeBlocked(call, call.blockedOutcome, `restriction:${restriction.provenance}`);
        return {
          block: true,
          reason: [
            `shell guard: ${restriction.provenance} restriction blocks shell here — ${restriction.reason}.`,
            restriction.provenance === "authorization" ||
            restriction.provenance === "inherited-authorization"
              ? "Do not call shell tools; continue with permitted non-shell tools and do not mark a shell-dependent obligation passed."
              : "Conflicting shell operations are restricted until cleanup/executor health is independently reconciled. Independent permitted non-shell work may continue; do not treat a shell-dependent check as passed.",
          ].join(" "),
        };
      }

      // Exhausted operations are refused locally; independent commands stay
      // available and no retry budget is consumed twice.
      if (recovery.isOperationExhausted(call.operationKey, call.inputDigest)) {
        call.blocked = "operation-exhausted";
        call.blockedReason =
          "recovery for this unchanged shell operation is exhausted; independent shell commands remain available";
        call.blockedOutcome = "guard-refused";
        prepared.set(toolCallId, call);
        trimPrepared();
        finalizeBlocked(call, call.blockedOutcome, "operation-exhausted");
        audit({
          kind: "operation-blocked",
          invocationId: toolCallId,
          operationKey: call.operationKey,
          operationId: call.operationId,
        });
        return {
          block: true,
          reason:
            "shell guard: recovery for this unchanged shell operation is exhausted; independent shell commands remain available. Do not repeat this operation unchanged; inspect partial effects, change the approach/relevant input, or report the blocker. A refused shell operation is never a verification receipt.",
        };
      }

      const limits = deps.limits();
      // Reliably-identified detached verification wrappers are refused BEFORE
      // they start (step 8): a launch success, a log tail or a polling sleep
      // can never become a verification receipt, so the evasion path is shut
      // at admission instead of discovered after a cancelled background job.
      const refused = deps.refuseCall?.({ command, toolName });
      if (refused) {
        call.blocked = "policy-refused";
        call.blockedReason = refused.reason;
        call.blockedOutcome = "guard-refused";
        prepared.set(toolCallId, call);
        trimPrepared();
        finalizeBlocked(call, "guard-refused", "policy-refused");
        audit({
          kind: "invocation-refused",
          invocationId: toolCallId,
          operationId: call.operationId,
          outcome: "guard-refused",
          reason: "detached-or-refused-call",
        });
        return { block: true, reason: refused.reason };
      }

      const probe = detectEmptyInterpreterProbe(command);
      if (probe.kind === "empty-probe") {
        call.blocked = "empty-probe";
        call.blockedReason = "empty interpreter probe";
        call.blockedOutcome = "empty-probe";
        prepared.set(toolCallId, call);
        trimPrepared();
        const decision = recovery.recordFailure({
          kind: "empty-probe",
          command,
          at: now(),
          tool: toolName,
          operationKey: call.operationKey,
          inputDigest: call.inputDigest,
          workspaceId: call.workspaceId,
        });
        bump();
        finalizeBlocked(call, "empty-probe", "empty-probe");
        audit({
          kind: "invocation-refused",
          invocationId: toolCallId,
          operationId: call.operationId,
          outcome: "empty-probe",
          decision: decision.action,
        });
        return {
          block: true,
          reason: `${emptyProbeReason(probe)} ${shellFailureGuidance("empty-probe", decision)}`,
        };
      }

      const timeout = normalizeShellTimeout(input, limits, toolName);
      if (!timeout.ok) {
        call.blocked = "invalid-timeout";
        call.blockedReason = timeout.error;
        call.blockedOutcome = "invalid-arguments";
        prepared.set(toolCallId, call);
        trimPrepared();
        const decision = recovery.recordFailure({
          kind: "invalid-timeout",
          command,
          at: now(),
          tool: toolName,
          operationKey: call.operationKey,
          inputDigest: call.inputDigest,
          workspaceId: call.workspaceId,
        });
        bump();
        finalizeBlocked(call, "invalid-arguments", "invalid-timeout");
        audit({
          kind: "invocation-refused",
          invocationId: toolCallId,
          operationId: call.operationId,
          outcome: "invalid-arguments",
          decision: decision.action,
        });
        return {
          block: true,
          reason: `${timeout.error} ${shellFailureGuidance("invalid-timeout", decision)}`,
        };
      }

      const requestedTimeout = (input as { timeout?: unknown }).timeout;
      (input as { timeout?: number }).timeout = timeout.timeoutSeconds;
      call.timeoutSeconds = timeout.timeoutSeconds;
      call.addedDefault = timeout.source === "default";
      call.capped = timeout.capped;
      prepared.set(toolCallId, call);
      trimPrepared();
      if (timeout.capped) {
        audit({
          kind: "capped",
          invocationId: toolCallId,
          operationId: call.operationId,
          requested:
            typeof requestedTimeout === "number" || typeof requestedTimeout === "string"
              ? String(requestedTimeout).slice(0, 80)
              : undefined,
          timeoutSeconds: timeout.timeoutSeconds,
        });
      }
      return undefined;
    },

    observeResult(event) {
      if (!isGuardedShellTool(event.toolName)) return undefined;
      const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
      if (!id) return undefined;
      let call = prepared.get(id);
      // Out-of-order result without a prepared call: still finalize exactly
      // once from the authoritative event, never leaving an unobserved pass.
      if (!call) {
        if (facts.has(id)) {
          applyLateSettlementProof(id, event);
          return undefined;
        }
        const command = eventCommand(event);
        call = nextPrepared(
          {
            toolName: event.toolName,
            toolCallId: id,
            input: { command },
          },
          event.toolName,
          command,
        );
        call.startedAt = now();
        prepared.set(id, call);
        trimPrepared();
      }
      if (call.finalized) {
        // The invocation already settled once (possibly via an end-only
        // observation). A late authoritative settlement is independent
        // CLEANUP evidence: it may retire that invocation's hazard exactly
        // once; it never rewrites the original outcome and never emits a
        // second fact.
        applyLateSettlementProof(id, event);
        return undefined;
      }
      const { guidance } = handleOutcome(call, event, "tool_result");
      if (!guidance) return undefined;
      return appendGuidance(event, guidance);
    },

    observeEnd(event) {
      if (!isGuardedShellTool(event.toolName)) return;
      const id = typeof event.toolCallId === "string" ? event.toolCallId : "";
      if (!id) return;
      const call = prepared.get(id);
      if (!call) {
        // A call that disappeared between launch and observation may still
        // carry a hazard; an authoritative exit seen only at end time is
        // still independent cleanup evidence for an already-finalized
        // invocation.
        if (facts.has(id)) applyLateSettlementProof(id, event);
        return;
      }
      if (call.finalized) {
        applyLateSettlementProof(id, event);
        prepared.delete(id);
        return;
      }
      // Some calls skip tool_result (blocked earlier, abort, missing result).
      // Finalize once here with unknown cleanup rather than assuming success.
      const result = (event as { result?: unknown }).result;
      const hasResult = result !== undefined && result !== null;
      const text = resultText(event);
      const exitCode = structuredExitCode(event);
      const isError = resultIsError(event) || event.isError === true;
      if (!hasResult && !text && !isError) {
        call.finalized = true;
        finalizeFact(call, {
          via: "tool_execution_end",
          isError: true,
          text: "",
          outcomeOverride: "unknown",
          cleanupOverride: "unknown",
          partialEffectsOverride: "unknown",
        });
        prepareCleanupHazardForUnknown(call);
        audit({
          kind: "missing-result",
          invocationId: id,
          operationId: call.operationId,
          outcome: "unknown",
          cleanup: "unknown",
        });
        prepared.delete(id);
        return;
      }
      const outcome = handleOutcome(
        { ...call, finalized: false },
        { ...event, ...(hasResult && exitCode === undefined ? {} : {}) },
        "tool_execution_end",
      );
      // handleOutcome already recorded any timeout/cleanup hazard once.
      if (outcome.fact) {
        /* fact is finalized and idempotent */
      }
      prepared.delete(id);
    },

    reset(reason) {
      recovery.reset();
      prepared.clear();
      notified.clear();
      bump();
      audit({ kind: "reset", reason });
    },

    adoptQuarantine(input) {
      addRestriction({
        provenance: input.provenance ?? "legacy-unknown",
        reason: input.reason,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.commandHash ? { commandHash: input.commandHash } : {}),
        ...(typeof input.at === "number" ? { at: input.at } : {}),
      });
    },

    adoptRestriction(input) {
      return addRestriction(input);
    },

    addRestriction,

    resolveRestriction(id, evidence) {
      const ok = recovery.resolveRestriction(id, evidence);
      if (ok) {
        bump();
        audit({ kind: "restriction-resolved", restrictionId: id });
      }
      return ok;
    },

    recordCleanupConfirmed({ invocationId, evidence, supervisorRef }) {
      const retired = recovery.resolveCleanupForInvocation(invocationId, evidence);
      if (!retired) {
        audit({
          kind: "cleanup-proof-unmatched",
          invocationId,
          ...(supervisorRef ? { supervisorRef } : {}),
        });
        return { status: "not-found" as const };
      }
      bump();
      audit({
        kind: "restriction-resolved",
        restrictionId: retired.id,
        invocationId,
        byCleanupProof: true,
        ...(supervisorRef ? { supervisorRef } : {}),
        // The originating fact's outcome is deliberately NOT rewritten: a
        // cancelled call stays cancelled; only the hazard retires.
      });
      return { status: "retired" as const, retired };
    },

    restrictions: () => recovery.restrictions(),

    quarantineInfo() {
      const first = recovery.restrictions()[0];
      if (!first) return undefined;
      return {
        reason: first.reason,
        ...(first.commandHash ? { commandHash: first.commandHash } : {}),
        at: first.at,
      };
    },

    isStopped: () => recovery.isStopped(),
    stoppedReason: () => recovery.stoppedReason(),

    facts: () =>
      [...facts.values()].map((fact) => ({ ...fact })),

    lastFact(invocationId) {
      if (!invocationId) {
        const values = [...facts.values()];
        const last = values[values.length - 1];
        return last ? { ...last } : undefined;
      }
      const fact = facts.get(invocationId);
      return fact ? { ...fact } : undefined;
    },

    lastDecision() {
      const last = decisionLog[decisionLog.length - 1];
      return last ? { ...last } : undefined;
    },

    snapshot: () => ({
      ...recovery.snapshot(),
      limits: deps.limits(),
      pending: prepared.size,
      blocked: [...prepared.values()].filter((c) => c.blocked !== undefined).length,
    }),

    exportState(ws, at) {
      return recovery.exportState(ws ?? workspaceId(), at ?? now());
    },

    resolveHazardWithEvidence(evidence) {
      const result = recovery.resolveHazardWithEvidence(evidence);
      if (result.ok && result.retired) {
        bump();
        audit({
          kind: "restriction-resolved",
          restrictionId: result.retired.id,
          byTypedEvidence: true,
          evidenceKind: evidence.kind,
          ...(evidence.supervisorRef ? { supervisorRef: evidence.supervisorRef } : {}),
        });
      }
      return result;
    },

    resolutions: () => recovery.resolutions(),

    adoptResolutions(records) {
      const adopted = recovery.adoptResolutions(records);
      if (adopted > 0) {
        bump();
        audit({ kind: "resolutions-adopted", adopted });
      }
    },

    restoreState(state, ws) {
      const target = ws ?? workspaceId();
      recovery.restoreState(state, target);
      bump();
      audit({ kind: "restore", workspaceId: target });
    },

    restoreLegacyQuarantine(input) {
      const result = restoreLegacyShellQuarantine(recovery, {
        ...input,
        workspaceId: input.workspaceId ?? workspaceId(),
      });
      bump();
      audit({
        kind: "legacy-restore",
        migrated: result.migrated,
        provenance: result.restriction?.provenance,
      });
      return result;
    },

    stateVersion: () => version,

    reliability() {
      const ops = recovery.operations();
      const exhaustedOperations = ops
        .filter((op) => op.exhausted)
        .map((op) => op.key)
        .slice(0, 20);
      const lastDecision = decisionLog[decisionLog.length - 1];
      const latestFact = [...facts.values()].at(-1);
      const suggested =
        typeof lastDecision?.suggestedTimeoutSeconds === "number"
          ? lastDecision.suggestedTimeoutSeconds
          : undefined;
      const cleanup = latestFact?.cleanup;
      return {
        restrictions: recovery.restrictions(),
        exhaustedOperations,
        ...(latestFact ? { lastOutcome: latestFact.outcome } : {}),
        ...(cleanup ? { lastCleanup: cleanup } : {}),
        ...(suggested !== undefined
          ? { lastSuggestedTimeoutSeconds: suggested }
          : {}),
      };
    },
  };

  function prepareCleanupHazardForUnknown(call: PreparedShellCall): void {
    ensureCleanupHazard(call, "unknown", "unknown");
  }

  /**
   * Late settlement proof (recovery plan steps 2/6/7): if an invocation
   * already finalized (end-only, abort text, or a timeout whose cleanup was
   * unprovable) and the native executor NOW delivers an authoritative
   * structured exit for that same invocation, the executor settled its
   * promise only after process-tree cancellation and child close. That is
   * trusted cleanup evidence for exactly that invocation: retire its bound
   * hazard once. It never rewrites the original outcome, never emits a
   * second fact, never replays work and never advances a TODO.
   */
  function applyLateSettlementProof(
    invocationId: string,
    event: ShellGuardResultEvent,
  ): void {
    if (structuredExitCode(event) === undefined) return;
    const result = recovery.resolveCleanupForInvocation(
      invocationId,
      "late native executor settlement: structured exit observed after earlier unconfirmed cleanup",
    );
    if (!result) return;
    bump();
    audit({
      kind: "restriction-resolved",
      restrictionId: result.id,
      invocationId,
      byLateProof: true,
      supervisorRef: "native-executor-settlement",
      // The finalized fact intentionally remains unchanged.
    });
  }

  return runtime;
}

/** Convenience: notify target for the extension context (best-effort). */
export function notifyShellGuard(
  ctx: ExtensionContext | undefined,
  message: string,
  level: "info" | "warning" | "error" = "warning",
): void {
  try {
    (ctx as { ui?: { notify?: (m: string, l?: string) => void } } | undefined)
      ?.ui?.notify?.(message, level);
  } catch {
    /* best-effort */
  }
}
