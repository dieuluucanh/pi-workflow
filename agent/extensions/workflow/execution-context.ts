/**
 * Workflow Extension — minimal targeted recovery context.
 *
 * Renders only the unresolved question, relevant facts, the last failed
 * hypothesis and one discriminating next probe. Advice is deduplicated across
 * tool results and continuation messages; a normal first pass renders nothing
 * and never causes an extra model request. User steering and instructions are
 * preserved verbatim by the merge helper.
 */
import { createHash } from "node:crypto";
import { normalizeFailureText } from "./recovery-policy.ts";
import { sanitizeRecoveryText } from "./recovery-state.ts";

export interface ExecutionContextInput {
  /** First missing event/outcome that discriminates the failure. */
  firstMissingOutcome?: string | null;
  /** The approach that already failed; never repeated blindly. */
  previousApproach?: string | null;
  /** Exact proof required before the original incident can close. */
  requiredProof?: string | null;
  /** One new diagnostic objective (the only next step requested). */
  nextObjective?: string | null;
  unresolvedQuestion?: string | null;
  relevantFacts?: readonly string[];
  expectedOutcome?: string | null;
  observedOutcome?: string | null;
  /** Concise, falsifiable hypothesis for the next probe. */
  hypothesis?: string | null;
  /** One bounded discriminating experiment and how to read its result. */
  discriminatingExperiment?: string | null;
  /** Result of the previous probe, when it has been observed. */
  probeResult?: string | null;
  /** Check that must be repeated after the probe before the incident closes. */
  requiredRecheck?: string | null;
  requiredChecks?: readonly string[];
  maskedExit?: boolean;
  /** Normal first-pass calls omit all failure fields; no extra advice. */
  isFailure?: boolean;
}

const MAX_FIELD_CHARS = 240;

function clean(value: unknown): string {
  return sanitizeRecoveryText(value, MAX_FIELD_CHARS);
}

/**
 * Render a compact context block, or null when there is nothing to add.
 * A clean first pass (no failure/objective/checks) returns null.
 */
export function renderExecutionContext(input: ExecutionContextInput): string | null {
  const firstMissing = clean(input.firstMissingOutcome ?? "");
  const previous = clean(input.previousApproach ?? "");
  const proof = clean(input.requiredProof ?? "");
  const objective = clean(input.nextObjective ?? "");
  const question = clean(input.unresolvedQuestion ?? "");
  const expected = clean(input.expectedOutcome ?? "");
  const observed = clean(input.observedOutcome ?? "");
  const hypothesis = clean(input.hypothesis ?? "");
  const experiment = clean(input.discriminatingExperiment ?? "");
  const probeResult = clean(input.probeResult ?? "");
  const recheck = clean(input.requiredRecheck ?? "");
  const facts = (input.relevantFacts ?? []).map(clean).filter(Boolean).slice(0, 4);
  const checks = (input.requiredChecks ?? []).map(clean).filter(Boolean).slice(0, 6);
  const hasSignal =
    input.isFailure === true ||
    Boolean(
      firstMissing ||
        previous ||
        proof ||
        objective ||
        question ||
        expected ||
        observed ||
        hypothesis ||
        experiment ||
        probeResult ||
        recheck ||
        facts.length ||
        checks.length ||
        input.maskedExit,
    );
  if (!hasSignal) return null;
  const lines: string[] = ["[Workflow recovery context]"];
  if (question) lines.push(`Unresolved question: ${question}`);
  if (firstMissing) lines.push(`First missing outcome: ${firstMissing}`);
  if (expected || observed) {
    lines.push(
      `Expected vs observed: ${expected || "unknown expected outcome"} vs ${observed || "same symptom observed"}.`,
    );
  }
  if (hypothesis) lines.push(`Hypothesis: ${hypothesis}`);
  if (previous) lines.push(`Previous failed approach: ${previous} — do not repeat it unchanged.`);
  if (input.maskedExit) {
    lines.push(
      "Output reports a nonzero exit while the wrapper reported success. Preserve the underlying structured exit status and verify bounded teardown; never turn prose into a pass.",
    );
  }
  if (proof) lines.push(`Required proof: ${proof}`);
  if (experiment) lines.push(`Next discriminating experiment: ${experiment}`);
  if (probeResult) lines.push(`Previous probe result: ${probeResult}`);
  if (recheck) lines.push(`Recheck after the probe: ${recheck}`);
  if (checks.length) lines.push(`Required checks still open: ${checks.join(", ")}.`);
  if (facts.length) lines.push(`Relevant facts: ${facts.join("; ")}.`);
  if (objective) lines.push(`Next diagnostic objective: ${objective}`);
  else if (!firstMissing && !question) {
    lines.push("Next diagnostic objective: inspect the earliest divergence before another retry.");
  }
  return lines.join("\n");
}

export interface AdviceDeduplicator {
  /** Returns rendered advice only the first time this exact advice is seen. */
  renderOnce(input: ExecutionContextInput, scopeKey?: string): string | null;
  hasRendered(rendered: string, scopeKey?: string): boolean;
  markRendered(rendered: string, scopeKey?: string): void;
  reset(): void;
  size(): number;
}

function adviceKey(rendered: string, scopeKey?: string): string {
  const normalized = normalizeFailureText(rendered);
  return createHash("sha256")
    .update(`${scopeKey ?? "global"}|${normalized}`)
    .digest("hex");
}

/** Bounded, per-run advice deduplication shared by tool results and drafts. */
export function createAdviceDeduplicator(options: { maxEntries?: number } = {}): AdviceDeduplicator {
  const maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? 32));
  const seen = new Map<string, true>();
  const remember = (key: string) => {
    seen.set(key, true);
    while (seen.size > maxEntries) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  };
  return {
    renderOnce(input, scopeKey) {
      const rendered = renderExecutionContext(input);
      if (!rendered) return null;
      const key = adviceKey(rendered, scopeKey);
      if (seen.has(key)) return null;
      remember(key);
      return rendered;
    },
    hasRendered(rendered, scopeKey) {
      if (!rendered) return false;
      return seen.has(adviceKey(rendered, scopeKey));
    },
    markRendered(rendered, scopeKey) {
      if (!rendered) return;
      remember(adviceKey(rendered, scopeKey));
    },
    reset: () => seen.clear(),
    size: () => seen.size,
  };
}

/**
 * Append recovery context to an existing continuation/user message without
 * dropping or rewriting existing steering or instructions. Duplicate advice is
 * omitted.
 */
export function mergeRecoveryContext(
  existing: string,
  context: string | null | undefined,
  deduplicator?: AdviceDeduplicator,
  scopeKey?: string,
): string {
  if (!context) return existing;
  if (existing.includes(context)) return existing;
  if (deduplicator) {
    if (deduplicator.hasRendered(context, scopeKey)) return existing;
    deduplicator.markRendered(context, scopeKey);
  }
  const trimmed = existing.replace(/\s+$/, "");
  return trimmed ? `${trimmed}\n\n${context}` : context;
}

/** True when a normal first pass needs no additional model request/context. */
export function needsRecoveryContext(input: ExecutionContextInput): boolean {
  return renderExecutionContext(input) !== null;
}

// ── Policy-scoped immutable cache and overhead helpers ───────────────

export interface ImmutablePolicyCache<K, V> {
  getOrCompute(key: K, policyKey: string, build: () => V): { value: V; hit: boolean };
  invalidate(policyKey?: string): void;
  stats(): { hits: number; misses: number; entries: number };
}

/**
 * Cache only immutable, policy-scoped data. Mutable session state (transcript,
 * TODO rows, evidence receipts) is never accepted as cache input; a policy
 * change invalidates every entry before a lookup.
 */
export function createImmutablePolicyCache<K, V>(
  options: { maxEntries?: number } = {},
): ImmutablePolicyCache<K, V> {
  const maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? 8));
  const entries = new Map<string, { policyKey: string; value: V }>();
  let policyEpoch: string | null = null;
  let hits = 0;
  let misses = 0;
  return {
    getOrCompute(key, policyKey, build) {
      if (policyEpoch !== null && policyEpoch !== policyKey) {
        entries.clear();
      }
      policyEpoch = policyKey;
      const mapKey = `${policyKey}|${String(key)}`;
      if (entries.has(mapKey)) {
        hits += 1;
        const entry = entries.get(mapKey)!;
        entries.delete(mapKey);
        entries.set(mapKey, entry);
        return { value: entry.value, hit: true };
      }
      misses += 1;
      const value = build();
      entries.set(mapKey, { policyKey, value });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return { value, hit: false };
    },
    invalidate(policyKey) {
      if (policyKey === undefined) {
        entries.clear();
        policyEpoch = null;
        return;
      }
      for (const [key, entry] of entries) {
        if (entry.policyKey === policyKey) entries.delete(key);
      }
    },
    stats: () => ({ hits, misses, entries: entries.size }),
  };
}

/** Deterministic offline token estimate (chars/4); unavailable provider usage stays explicit. */
export function estimateContextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Preserve user steering, review boundaries and assistant/tool pairs while
 * dropping only duplicate extension-authored context blocks.
 */
export function preserveConversationBoundaries(
  messages: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const seenExtension = new Set<string>();
  const pendingToolCallIds = new Set<string>();
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const role = message.role;
    if (role === "toolResult") {
      const id = String(message.toolCallId ?? "");
      if (id && pendingToolCallIds.has(id)) {
        pendingToolCallIds.delete(id);
        out.push(message);
      }
      continue;
    }
    if (role === "assistant" && Array.isArray(message.content)) {
      out.push(message);
      for (const rawBlock of message.content as unknown[]) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === "toolCall" || block.type === "tool_use") {
          const id = String(block.id ?? "");
          if (id) pendingToolCallIds.add(id);
        }
      }
      continue;
    }
    if (role === "custom" && (message.customType === "workflow-build-context" || message.display === false)) {
      const key = `${String(message.customType ?? "custom")}:${String(message.content ?? "").slice(0, 120)}`;
      if (seenExtension.has(key)) continue;
      seenExtension.add(key);
      out.push(message);
      continue;
    }
    // User steering, review and ordinary messages are preserved intact.
    out.push(message);
  }
  return out;
}

/** Coalesce repeated display updates and return only changed keys. */
export function createDisplayChangeCoalescer(): {
  update(key: string, value: unknown): boolean;
  changes(): Array<{ key: string; value: unknown }>;
  reset(): void;
} {
  const current = new Map<string, unknown>();
  const pending = new Map<string, unknown>();
  return {
    update(key, value) {
      const serialized = JSON.stringify(value);
      if (current.has(key) && JSON.stringify(current.get(key)) === serialized) return false;
      current.set(key, value);
      pending.set(key, value);
      return true;
    },
    changes() {
      return [...pending.entries()].map(([key, value]) => ({ key, value }));
    },
    reset() {
      current.clear();
      pending.clear();
    },
  };
}
