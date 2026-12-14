/**
 * Workflow Extension — Direct Build progress evidence (pure).
 *
 * The continuation controller used to treat "the DONE set did not change" as
 * stagnation. Real work inside one complex row (successive verified edits and
 * checks) was therefore misclassified as barren and the run paused after two
 * recoveries. This module is the host-free evidence ledger that distinguishes:
 *
 *   - activity          something ran,
 *   - meaningfulProgress independently observed net-new work,
 *   - verifiedCompletion an accepted stable TODO id closed,
 *   - blocked/unknown   no usable evidence (never counted as progress).
 *
 * It is deliberately small and bounded: no filesystem, no host, no timers and
 * no execution. `index.ts` observes real tool facts and feeds them here; the
 * ledger only remembers a bounded recent history so no-ops, repeated unchanged
 * checks and A/B/A oscillation cannot renew the run forever.
 */

export type EvidenceKind = "content" | "check" | "diagnosis" | "discovery";

/** One host-observed fact, already normalised by the caller. */
export interface EvidenceObservation {
  kind: EvidenceKind;
  /**
   * Stable identity within the row: a workspace-relative path for content,
   * the normalised command for a check, a diagnostic code, a read path.
   */
  key: string;
  /**
   * Versioned state: content digest, check outcome (`pass`/`fail`), diagnostic
   * signature. The same key with the same state is never new evidence.
   */
  state: string;
}

export interface ProgressInput {
  /** Active stable TODO id/ref, or null when unknown. */
  rowRef: string | null;
  /** Stable TODO ids accepted as complete since the previous observation. */
  completedIds?: string[];
  evidence?: EvidenceObservation[];
  /** Concrete reasons evidence could not be used (refusal, redaction, ...). */
  blocked?: string[];
  /** Coverage gaps: missing/stale/foreign events, unknown effects. */
  unknown?: string[];
}

export type ProgressReason =
  | "row-completed"
  | "implementation"
  | "verification"
  | "diagnosis"
  | "discovery";

export interface ProgressRecord {
  rowRef: string | null;
  /** At least one independent reason was observed at this boundary. */
  meaningful: boolean;
  reasons: ProgressReason[];
  /** Bounded, redacted identities that earned credit. */
  accepted: string[];
  /** Evidence seen before (no-op, repeated outcome, oscillation, churn). */
  repeated: string[];
  blocked: string[];
  unknown: string[];
}

export interface ProgressLedgerLimits {
  /** Paths remembered for one row. */
  maxPaths: number;
  /** Recent content states per path (oscillation detection). */
  pathHistory: number;
  /** Total evidence identities remembered per row. */
  maxIdentities: number;
  /** Read-only exploration allowance when no mutation is appropriate. */
  maxDiscoveryPerRow: number;
}

export const PROGRESS_LEDGER_LIMITS: ProgressLedgerLimits = Object.freeze({
  maxPaths: 64,
  pathHistory: 8,
  maxIdentities: 512,
  maxDiscoveryPerRow: 12,
});

export interface ProgressLedger {
  limits: ProgressLedgerLimits;
  /** Bind to a row; a different row starts a fresh bounded history. */
  beginRow(rowRef: string | null): void;
  observe(input: ProgressInput): ProgressRecord;
  snapshot(): {
    rowRef: string | null;
    accepted: number;
    paths: number;
    discovery: number;
  };
}

export function createProgressLedger(
  limits: Partial<ProgressLedgerLimits> = {},
): ProgressLedger {
  const resolved: ProgressLedgerLimits = { ...PROGRESS_LEDGER_LIMITS, ...limits };
  let rowRef: string | null = null;
  let identities = new Set<string>();
  const identityOrder: string[] = [];
  const pathHistory = new Map<string, string[]>();
  const checkStates = new Map<string, string>();
  let discovery = 0;
  // Bumped when the workspace changes: an identical check outcome on new
  // inputs is fresh evidence, the same outcome on unchanged inputs is not.
  let checkEpoch = 0;
  let checkSeq = 0;

  function beginRow(next: string | null): void {
    if (next === rowRef) return;
    rowRef = next;
    identities = new Set();
    identityOrder.length = 0;
    pathHistory.clear();
    checkStates.clear();
    discovery = 0;
    checkEpoch = 0;
  }

  function remember(identity: string): boolean {
    if (identities.has(identity)) return false;
    identities.add(identity);
    identityOrder.push(identity);
    if (identityOrder.length > resolved.maxIdentities) {
      const oldest = identityOrder.shift();
      if (oldest) identities.delete(oldest);
    }
    return true;
  }

  function rememberPath(key: string, state: string): boolean {
    const ring = pathHistory.get(key) ?? [];
    // Same state as the last write: no-op.
    if (ring.length > 0 && ring[ring.length - 1] === state) return false;
    // A state seen earlier in this row: A/B/A or a revert, not net-new work.
    if (ring.includes(state)) return false;
    ring.push(state);
    if (ring.length > resolved.pathHistory) ring.shift();
    pathHistory.delete(key);
    pathHistory.set(key, ring);
    while (pathHistory.size > resolved.maxPaths) {
      const oldest = pathHistory.keys().next().value;
      if (oldest === undefined) break;
      pathHistory.delete(oldest);
    }
    // The workspace changed: a later rerun of the same check is fresh again.
    checkStates.clear();
    checkEpoch += 1;
    return true;
  }

  return {
    limits: resolved,

    beginRow,

    observe(input: ProgressInput): ProgressRecord {
      beginRow(input.rowRef ?? null);
      const reasons = new Set<ProgressReason>();
      const accepted: string[] = [];
      const repeated: string[] = [];

      for (const id of input.completedIds ?? []) {
        if (!id) continue;
        reasons.add("row-completed");
        accepted.push(`row:${id}`);
      }

      for (const evidence of input.evidence ?? []) {
        const key = String(evidence.key ?? "").slice(0, 300);
        const state = String(evidence.state ?? "").slice(0, 200);
        if (!key || !state) continue;
        if (evidence.kind === "content") {
          if (!rememberPath(key, state)) {
            repeated.push(`content:${key}`);
            continue;
          }
          if (remember(`content:${key}:${state}`)) {
            reasons.add("implementation");
            accepted.push(`content:${key}`);
          }
        } else if (evidence.kind === "check") {
          const previous = checkStates.get(key);
          checkStates.set(key, state);
          if (previous === state) {
            repeated.push(`check:${key}`);
            continue;
          }
          checkSeq += 1;
          if (remember(`check:${key}:${state}:${checkEpoch}:${checkSeq}`)) {
            reasons.add(state === "pass" ? "verification" : "diagnosis");
            accepted.push(`check:${key}:${state}`);
          }
        } else if (evidence.kind === "diagnosis") {
          if (remember(`diagnosis:${key}:${state}`)) {
            reasons.add("diagnosis");
            accepted.push(`diagnosis:${key}`);
          } else {
            repeated.push(`diagnosis:${key}`);
          }
        } else {
          if (discovery >= resolved.maxDiscoveryPerRow) {
            repeated.push(`discovery:${key}`);
            continue;
          }
          if (remember(`discovery:${key}:${state}`)) {
            discovery += 1;
            reasons.add("discovery");
            accepted.push(`discovery:${key}`);
          } else {
            repeated.push(`discovery:${key}`);
          }
        }
      }

      return {
        rowRef,
        meaningful: reasons.size > 0,
        reasons: [...reasons],
        accepted,
        repeated,
        blocked: [...(input.blocked ?? [])].slice(0, 20),
        unknown: [...(input.unknown ?? [])].slice(0, 20),
      };
    },

    snapshot() {
      return {
        rowRef,
        accepted: identityOrder.length,
        paths: pathHistory.size,
        discovery,
      };
    },
  };
}
