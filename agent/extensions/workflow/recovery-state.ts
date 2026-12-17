/**
 * Workflow Extension — bounded, versioned, branch-local recovery state.
 *
 * Persists small recovery records through Pi session custom entries. A record
 * is display/diagnostic history only: restore never returns executable
 * authority, never replays a command, approval or model turn, and unknown
 * versions require revalidation. Storage is bounded and secrets/raw output are
 * redacted before append.
 */

export const RECOVERY_STATE_ENTRY_TYPE = "workflow-recovery-state";
export const RECOVERY_STATE_VERSION = 1;

export const RECOVERY_STATE_LIMITS = Object.freeze({
  maxIncidents: 16,
  maxObservationsPerIncident: 4,
  maxStringChars: 240,
  maxLineage: 64,
});

export interface RecoveryStateLimits {
  maxIncidents: number;
  maxObservationsPerIncident: number;
  maxStringChars: number;
  maxLineage: number;
}

export interface RecoveryStateObservation {
  inputRevision: string;
  at: number | null;
  maskedExit: boolean;
  exitCode: number | null;
}

export interface RecoveryStateIncident {
  id: string;
  symptomKey: string;
  failureClass: string;
  assertion: string;
  stage: string;
  expectedOutcome: string;
  observations: RecoveryStateObservation[];
  nonDiscriminatingAttempts: number;
  status: "open" | "resolved";
  resolutionEvidence?: string;
}

export interface RecoveryStatePendingDisplay {
  id: string;
  scopeDigest: string;
  status: "pending" | "resolved" | "expired" | "declined" | "deferred";
  summary: string;
  missingFields: string[];
  createdAt: number | null;
  expiresAt: number | null;
  /** Restore always requires fresh host-observed authorization. */
  requiresFreshAuthorization: true;
}

export interface RecoveryStateRecord {
  version: typeof RECOVERY_STATE_VERSION;
  generation: number;
  branchId: string;
  lineage: string[];
  incidents: RecoveryStateIncident[];
  pendingDecision?: RecoveryStatePendingDisplay;
  updatedAt: number | null;
}

export interface RecoveryStateSinkEntry {
  type: string;
  customType?: string;
  data?: unknown;
}

export interface RecoveryStateStoreOptions {
  appendEntry?: (type: string, data: unknown) => void;
  now?: () => number;
  limits?: Partial<RecoveryStateLimits>;
}

export interface SaveResult {
  ok: boolean;
  unsaved?: boolean;
  reason?: string;
  entry?: { type: string; data: RecoveryStateRecord };
}

export interface LoadResult {
  status:
    | "restored"
    | "empty"
    | "unknown-version"
    | "malformed"
    | "branch-mismatch"
    | "stale-generation"
    | "unsaved";
  record?: RecoveryStateRecord;
  /** Restored state is never executable authority. */
  authority: "revalidate";
  requiresRevalidation: boolean;
  reason?: string;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{6,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bghp_[A-Za-z0-9]{10,}\b/g,
  /\bAKIA[0-9A-Z]{12,}\b/g,
];

/** Bounded display text; secret-like values and raw stack output are withheld. */
export function sanitizeRecoveryText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  let text = value.replace(/\x1b\[[0-9;]*m/g, "").replace(/[\x00-\x1f\x7f]+/g, " ");
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, "[redacted]");
  }
  // Keep only a compact single line; never persist transcripts or raw output.
  text = text.replace(/\s+/g, " ").trim();
  if (text.length > maxChars) text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  return text;
}

function resolveLimits(partial?: Partial<RecoveryStateLimits>): RecoveryStateLimits {
  const pick = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === "number" && Number.isFinite(value)
      ? Math.min(max, Math.max(min, Math.trunc(value)))
      : fallback;
  return {
    maxIncidents: pick(partial?.maxIncidents, RECOVERY_STATE_LIMITS.maxIncidents, 1, 64),
    maxObservationsPerIncident: pick(
      partial?.maxObservationsPerIncident,
      RECOVERY_STATE_LIMITS.maxObservationsPerIncident,
      1,
      16,
    ),
    maxStringChars: pick(
      partial?.maxStringChars,
      RECOVERY_STATE_LIMITS.maxStringChars,
      24,
      1000,
    ),
    maxLineage: pick(partial?.maxLineage, RECOVERY_STATE_LIMITS.maxLineage, 1, 128),
  };
}

/** Bound and redact a record before it is stored or restored. */
export function boundRecoveryRecord(
  record: RecoveryStateRecord,
  partial?: Partial<RecoveryStateLimits>,
): RecoveryStateRecord {
  const limits = resolveLimits(partial);
  const incidents = record.incidents.slice(-limits.maxIncidents).map((incident) => {
    const bounded: RecoveryStateIncident = {
      id: sanitizeRecoveryText(incident.id, 64),
      symptomKey: sanitizeRecoveryText(incident.symptomKey, limits.maxStringChars),
      failureClass: sanitizeRecoveryText(incident.failureClass, 80),
      assertion: sanitizeRecoveryText(incident.assertion, limits.maxStringChars),
      stage: sanitizeRecoveryText(incident.stage, 120),
      expectedOutcome: sanitizeRecoveryText(incident.expectedOutcome, 120),
      observations: incident.observations
        .slice(-limits.maxObservationsPerIncident)
        .map((observation) => ({
          inputRevision: sanitizeRecoveryText(observation.inputRevision, 100),
          at: typeof observation.at === "number" && Number.isFinite(observation.at) ? observation.at : null,
          maskedExit: observation.maskedExit === true,
          exitCode:
            typeof observation.exitCode === "number" && Number.isFinite(observation.exitCode)
              ? Math.trunc(observation.exitCode)
              : null,
        })),
      nonDiscriminatingAttempts:
        typeof incident.nonDiscriminatingAttempts === "number" &&
        Number.isFinite(incident.nonDiscriminatingAttempts) &&
        incident.nonDiscriminatingAttempts >= 0
          ? Math.trunc(incident.nonDiscriminatingAttempts)
          : 0,
      status: incident.status === "resolved" ? "resolved" : "open",
    };
    if (incident.resolutionEvidence !== undefined) {
      bounded.resolutionEvidence = sanitizeRecoveryText(
        incident.resolutionEvidence,
        limits.maxStringChars,
      );
    }
    return bounded;
  });
  const lineage = [...new Set(record.lineage.map((id) => sanitizeRecoveryText(id, 80)).filter(Boolean))].slice(
    -limits.maxLineage,
  );
  const bounded: RecoveryStateRecord = {
    version: RECOVERY_STATE_VERSION,
    generation:
      Number.isFinite(record.generation) && record.generation >= 0
        ? Math.trunc(record.generation)
        : 0,
    branchId: sanitizeRecoveryText(record.branchId, 80),
    lineage,
    incidents,
    updatedAt:
      typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt)
        ? record.updatedAt
        : null,
  };
  if (record.pendingDecision) {
    const pending = record.pendingDecision;
    bounded.pendingDecision = {
      id: sanitizeRecoveryText(pending.id, 64),
      scopeDigest: sanitizeRecoveryText(pending.scopeDigest, 128),
      status: ["pending", "resolved", "expired", "declined", "deferred"].includes(pending.status)
        ? pending.status
        : "expired",
      summary: sanitizeRecoveryText(pending.summary, limits.maxStringChars),
      missingFields: (pending.missingFields ?? [])
        .slice(0, 16)
        .map((field) => sanitizeRecoveryText(field, 64))
        .filter(Boolean),
      createdAt:
        typeof pending.createdAt === "number" && Number.isFinite(pending.createdAt)
          ? pending.createdAt
          : null,
      expiresAt:
        typeof pending.expiresAt === "number" && Number.isFinite(pending.expiresAt)
          ? pending.expiresAt
          : null,
      requiresFreshAuthorization: true,
    };
  }
  return bounded;
}

export function createRecoveryStateStore(options: RecoveryStateStoreOptions = {}) {
  const limits = resolveLimits(options.limits);
  const now = options.now ?? (() => Date.now());
  let unsaved = false;
  let unsavedReason: string | null = null;

  return {
    limits,
    unsaved: () => unsaved,
    canPrivilegedAction: () => !unsaved,
    save(record: RecoveryStateRecord): SaveResult {
      const bounded = boundRecoveryRecord(
        { ...record, updatedAt: record.updatedAt ?? now() },
        limits,
      );
      try {
        if (!options.appendEntry) throw new Error("no append sink");
        options.appendEntry(RECOVERY_STATE_ENTRY_TYPE, bounded);
        unsaved = false;
        unsavedReason = null;
        return { ok: true, entry: { type: RECOVERY_STATE_ENTRY_TYPE, data: bounded } };
      } catch (error) {
        unsaved = true;
        unsavedReason = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          unsaved: true,
          reason: `recovery state not saved: ${unsavedReason}`,
        };
      }
    },
    markUnsaved(reason: string): void {
      unsaved = true;
      unsavedReason = reason;
    },
    load(
      entries: readonly RecoveryStateSinkEntry[],
      context: { branchId: string; generation: number; lineage?: string[] },
    ): LoadResult {
      if (unsaved) {
        return {
          status: "unsaved",
          authority: "revalidate",
          requiresRevalidation: true,
          reason: unsavedReason ?? "unsaved recovery state",
        };
      }
      const relevant = entries.filter(
        (entry) =>
          entry &&
          entry.type === "custom" &&
          entry.customType === RECOVERY_STATE_ENTRY_TYPE,
      );
      if (relevant.length === 0) {
        return { status: "empty", authority: "revalidate", requiresRevalidation: true };
      }
      let unknownVersion = false;
      let malformed = false;
      for (let index = relevant.length - 1; index >= 0; index -= 1) {
        const data = relevant[index]!.data as Record<string, unknown> | undefined;
        if (!data || typeof data !== "object") {
          malformed = true;
          continue;
        }
        if (data.version !== RECOVERY_STATE_VERSION) {
          unknownVersion = true;
          continue;
        }
        const branchId = typeof data.branchId === "string" ? data.branchId : "";
        const lineage = Array.isArray(data.lineage)
          ? data.lineage.filter((item): item is string => typeof item === "string")
          : [];
        // A record belongs to its own branch or to an ancestor branch in the
        // current branch's lineage. A descendant/sibling branch never leaks
        // back after a rewind or switch.
        const ancestorBranches = new Set<string>([
          context.branchId,
          ...(context.lineage ?? []),
        ]);
        const isCurrentOrAncestor = ancestorBranches.has(branchId);
        if (!isCurrentOrAncestor) continue;
        if (
          typeof data.generation === "number" &&
          Number.isFinite(data.generation) &&
          data.generation > context.generation
        ) {
          return {
            status: "stale-generation",
            authority: "revalidate",
            requiresRevalidation: true,
            reason: "session entry was written by a newer runtime generation",
          };
        }
        const record = boundRecoveryRecord(
          {
            version: RECOVERY_STATE_VERSION,
            generation:
              typeof data.generation === "number" ? data.generation : 0,
            branchId: branchId || context.branchId,
            lineage: lineage.length > 0 ? lineage : [branchId || context.branchId],
            incidents: Array.isArray(data.incidents)
              ? (data.incidents as RecoveryStateIncident[])
              : [],
            ...(data.pendingDecision
              ? { pendingDecision: data.pendingDecision as RecoveryStatePendingDisplay }
              : {}),
            updatedAt:
              typeof data.updatedAt === "number" ? data.updatedAt : null,
          },
          limits,
        );
        return {
          status: "restored",
          record,
          authority: "revalidate",
          requiresRevalidation: true,
        };
      }
      if (unknownVersion) {
        return {
          status: "unknown-version",
          authority: "revalidate",
          requiresRevalidation: true,
          reason: "recovery state version is unknown",
        };
      }
      if (malformed) {
        return {
          status: "malformed",
          authority: "revalidate",
          requiresRevalidation: true,
          reason: "recovery state entry is malformed",
        };
      }
      return {
        status: "branch-mismatch",
        authority: "revalidate",
        requiresRevalidation: true,
        reason: "no recovery state belongs to this branch lineage",
      };
    },
  };
}

export type RecoveryStateStore = ReturnType<typeof createRecoveryStateStore>;

/** Build a fresh record for a branch (generation-fenced, no lineage ambiguity). */
export function createRecoveryRecord(input: {
  branchId: string;
  parentBranchId?: string;
  lineage?: string[];
  generation: number;
  updatedAt?: number | null;
}): RecoveryStateRecord {
  const lineage = input.lineage
    ? [...input.lineage]
    : input.parentBranchId
      ? [input.parentBranchId, input.branchId]
      : [input.branchId];
  if (!lineage.includes(input.branchId)) lineage.push(input.branchId);
  return {
    version: RECOVERY_STATE_VERSION,
    generation: input.generation,
    branchId: input.branchId,
    lineage,
    incidents: [],
    updatedAt: input.updatedAt ?? null,
  };
}
