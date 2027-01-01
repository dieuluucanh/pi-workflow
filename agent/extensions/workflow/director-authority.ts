/**
 * Workflow Extension — Director persisted authority envelope.
 *
 * The Director's authority lives in the `directorRun` slot of the `workflow`
 * entry. That slot carries two shapes over time:
 *
 * - legacy DirectorRun records (`version` 1/2) written by the row engine;
 * - the Supervisor envelope (`version` 3, `engine: "supervisor"`), which
 *   stores the Supervisor record once and is never dual-written with a
 *   readable legacy run.
 *
 * Newest PRESENT authority on the selected branch decides. An older entry is
 * never a fallback when the newest one is malformed or unsupported: that
 * would silently reauthorize superseded work. An explicit clear is different
 * from an absent field, and a legacy entry is history, not an implicit
 * reauthorization.
 */

export const DIRECTOR_AUTHORITY_VERSION = 3 as const;

export interface DirectorSupervisorEnvelope {
  version: typeof DIRECTOR_AUTHORITY_VERSION;
  engine: "supervisor";
  /** The canonical Supervisor record (validated by its own restore). */
  record: unknown;
}

export type DirectorAuthority =
  | { kind: "none" }
  | { kind: "clear" }
  | { kind: "legacy"; raw: unknown; version: number }
  | { kind: "supervisor"; envelope: DirectorSupervisorEnvelope }
  | { kind: "unreadable"; reason: string; version?: number; raw: unknown };

export function encodeDirectorSupervisorEnvelope(
  record: unknown,
): DirectorSupervisorEnvelope {
  return { version: DIRECTOR_AUTHORITY_VERSION, engine: "supervisor", record };
}

/**
 * Classify one present authority value. `undefined` is `none`; `null` is the
 * durable clear marker. Anything present but unrecognized is `unreadable`.
 */
export function classifyDirectorAuthority(raw: unknown): DirectorAuthority {
  if (raw === undefined) return { kind: "none" };
  if (raw === null) return { kind: "clear" };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      kind: "unreadable",
      reason: "Director authority is present but not an object",
      raw,
    };
  }
  const value = raw as Record<string, unknown>;
  const version = typeof value.version === "number" ? value.version : undefined;
  if (version === DIRECTOR_AUTHORITY_VERSION) {
    if (value.engine !== "supervisor" || value.record === undefined) {
      return {
        kind: "unreadable",
        reason: `Director authority version ${version} is not a Supervisor envelope (engine/record missing)`,
        version,
        raw,
      };
    }
    return {
      kind: "supervisor",
      envelope: {
        version: DIRECTOR_AUTHORITY_VERSION,
        engine: "supervisor",
        record: value.record,
      },
    };
  }
  if (version === 1 || version === 2) {
    return { kind: "legacy", raw, version };
  }
  return {
    kind: "unreadable",
    reason: `unsupported Director authority version ${String(value.version)}`,
    ...(version === undefined ? {} : { version }),
    raw,
  };
}

/**
 * Newest PRESENT authority wins. Branch order is authoritative (never a
 * timestamp), matching the session manager's leaf path.
 */
export function selectNewestDirectorAuthority(
  entries: readonly unknown[],
): DirectorAuthority {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as
      | { type?: string; customType?: string; data?: Record<string, unknown> }
      | undefined;
    if (entry?.type !== "custom" || entry.customType !== "workflow") continue;
    const data = entry.data;
    if (!data || !("directorRun" in data)) continue;
    return classifyDirectorAuthority(data.directorRun);
  }
  return { kind: "none" };
}
