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
 * It detects repeated content states, multi-step cycles, repeated equivalent
 * command outcomes (exit code + normalized output digest) and unchanged
 * diagnostic evidence. There is no per-path content-state count cap and no
 * per-command run cap: bounded memory only. Documentation content is reported
 * as `documentation` (progress for open docs rows, not implementation for
 * verification recovery); the classification is NOT used for receipt
 * invalidation. `index.ts` owns the host facts and feeds them here.
 */

export type EvidenceKind =
  | "content"
  | "documentation"
  | "check"
  | "diagnosis"
  | "discovery";

/** One host-observed fact, already normalised by the caller. */
export interface EvidenceObservation {
  kind: EvidenceKind;
  /**
   * Stable identity within the row: a workspace-relative path for content, an
   * obligation id or normalized command for a check, a diagnostic code, a read
   * path.
   */
  key: string;
  /**
   * Versioned state: content digest, check outcome (`pass`/`fail:<n>`),
   * diagnostic signature.
   */
  state: string;
  /** Normalized digest of the command output (for check/diagnosis identity). */
  outcomeDigest?: string;
  /** Workspace revision when the check ran (for pass freshness). */
  inputRevision?: string;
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
  /**
   * Scoped incident state. Activity credit is separate from resolution: an
   * edit or an unrelated PASS never clears an open incident.
   */
  incidents?: {
    openSymptoms: string[];
    recurring: boolean;
  };
}

export type ProgressReason =
  | "row-completed"
  | "implementation"
  | "documentation"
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
  /** Present only when incident state was supplied. */
  incidents?: {
    openSymptoms: string[];
    recurring: boolean;
    activityCreditsResolution: false;
  };
}

export interface ProgressLedgerLimits {
  /** Paths remembered for one row. */
  maxPaths: number;
  /** Recent content states per path (bounded memory for path bookkeeping). */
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

const DOC_EXTENSIONS = /\.(md|mdx|markdown|rst|adoc)$/i;

/**
 * Documentation classification for PROGRESS reporting only. Never use this to
 * exempt a write from receipt invalidation.
 */
export function isDocumentationPath(relPath: string): boolean {
  const rel = String(relPath ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!rel) return false;
  if (/(^|\/)(docs?|documentation|notes)\//i.test(rel)) return true;
  return DOC_EXTENSIONS.test(rel);
}

export function createProgressLedger(
  limits: Partial<ProgressLedgerLimits> = {},
): ProgressLedger {
  const resolved: ProgressLedgerLimits = { ...PROGRESS_LEDGER_LIMITS, ...limits };
  let rowRef: string | null = null;
  let identities = new Set<string>();
  const identityOrder: string[] = [];
  /** Completed stable row ids survive row changes: reopen/reclose is not progress. */
  const completedSeen = new Set<string>();
  const completedOrder: string[] = [];
  const pathHistory = new Map<string, string[]>();
  const boundarySignatures: string[] = [];
  let discovery = 0;

  function beginRow(next: string | null): void {
    if (next === rowRef) return;
    rowRef = next;
    identities = new Set();
    identityOrder.length = 0;
    pathHistory.clear();
    boundarySignatures.length = 0;
    discovery = 0;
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

  function rememberCompleted(id: string): boolean {
    if (completedSeen.has(id)) return false;
    completedSeen.add(id);
    completedOrder.push(id);
    if (completedOrder.length > resolved.maxIdentities) {
      const oldest = completedOrder.shift();
      if (oldest) completedSeen.delete(oldest);
    }
    return true;
  }

  function notePath(key: string, state: string): void {
    const ring = pathHistory.get(key) ?? [];
    ring.push(state);
    if (ring.length > resolved.pathHistory) ring.shift();
    pathHistory.delete(key);
    pathHistory.set(key, ring);
    while (pathHistory.size > resolved.maxPaths) {
      const oldest = pathHistory.keys().next().value;
      if (oldest === undefined) break;
      pathHistory.delete(oldest);
    }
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
        if (!rememberCompleted(id)) {
          repeated.push(`row:${id}`);
          continue;
        }
        reasons.add("row-completed");
        accepted.push(`row:${id}`);
      }

      const evidenceList = input.evidence ?? [];
      // Boundary-level cycle detection over content/documentation states.
      const contentItems = evidenceList.filter(
        (e) => e.kind === "content" || e.kind === "documentation",
      );
      let cycleRepeated = false;
      if (contentItems.length > 0) {
        const signature = contentItems
          .map((e) => `${String(e.key ?? "").slice(0, 300)}=${String(e.state ?? "").slice(0, 200)}`)
          .sort()
          .join("|");
        if (boundarySignatures.includes(signature)) {
          cycleRepeated = true;
        } else {
          boundarySignatures.push(signature);
          if (boundarySignatures.length > 16) boundarySignatures.shift();
        }
      }

      for (const evidence of evidenceList) {
        const key = String(evidence.key ?? "").slice(0, 300);
        const state = String(evidence.state ?? "").slice(0, 200);
        if (!key || !state) continue;
        if (evidence.kind === "content" || evidence.kind === "documentation") {
          const identity = `${evidence.kind}:${key}:${state}`;
          if (cycleRepeated || identities.has(identity)) {
            repeated.push(`content:${key}`);
            continue;
          }
          notePath(key, state);
          if (remember(identity)) {
            const reason: ProgressReason =
              evidence.kind === "documentation" ? "documentation" : "implementation";
            reasons.add(reason);
            accepted.push(`content:${key}`);
          }
        } else if (evidence.kind === "check") {
          const isPass = state === "pass";
          const digest = String(evidence.outcomeDigest ?? "no-digest").slice(0, 200);
          const revision = String(evidence.inputRevision ?? "no-revision").slice(0, 100);
          const identity = isPass
            ? `check:pass:${key}:${revision}`
            : `check:diag:${key}:${state}:${digest}`;
          if (!remember(identity)) {
            repeated.push(`check:${key}`);
            continue;
          }
          reasons.add(isPass ? "verification" : "diagnosis");
          accepted.push(isPass ? `check:${key}:pass` : `check:${key}:${state}`);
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
        ...(input.incidents
          ? {
              incidents: {
                openSymptoms: [...input.incidents.openSymptoms].slice(0, 16),
                recurring: input.incidents.recurring === true,
                activityCreditsResolution: false as const,
              },
            }
          : {}),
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
