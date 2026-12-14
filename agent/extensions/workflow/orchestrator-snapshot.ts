/**
 * Workflow Extension — exact durable snapshot equality (pure).
 *
 * The workflow entry is a whole-state append, so an unchanged payload on the
 * same conversation branch is pure host overhead. The equality base is:
 *
 *   - an IMMUTABLE canonical payload string (one serialization, no second
 *     full-history scan and no mutable reference);
 *   - the branch/generation identity the payload was written on, so a tree
 *     navigation, reload or branch switch ALWAYS appends again;
 *   - advanced only by the caller AFTER the append returned without throwing.
 *     A failed or ambiguous append therefore never suppresses the retry.
 *
 * No timestamps and no raw objects are compared: two payloads are equal only
 * when their canonical strings are byte-identical.
 */

export interface SnapshotEqualityBase {
  /** Canonical serialization of the exact durable payload. */
  key: string;
  /** Conversation branch/generation the payload was written on. */
  identity: string;
}

/**
 * Canonical payload key. `JSON.stringify` preserves insertion order, and the
 * payload is built with a fixed field order, so the same state always produces
 * the same string. This is the ONLY serialization of the payload used for
 * equality and byte reporting.
 */
export function snapshotKey(payload: unknown): string {
  return JSON.stringify(payload);
}

/**
 * Identity of the selected conversation branch, excluding our own workflow
 * entries (an append itself must not change the identity, or dedupe would
 * never engage). A tree navigation, reload with a different branch, or a
 * branch switch changes it.
 */
export function branchIdentity(branch: unknown): string {
  if (!Array.isArray(branch)) return "unknown";
  const relevant = branch.filter((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const record = entry as Record<string, unknown>;
    return record.type !== "workflow" && record.customType !== "workflow";
  });
  const last = relevant[relevant.length - 1] as
    | Record<string, unknown>
    | undefined;
  const leaf =
    typeof last?.id === "string"
      ? last.id
      : typeof last?.entryId === "string"
        ? last.entryId
        : "";
  return `${relevant.length}:${leaf}`;
}

/**
 * True when the payload must be appended. An absent base, a different branch
 * identity or a different canonical payload all append.
 */
export function shouldAppendSnapshot(
  base: SnapshotEqualityBase | undefined,
  identity: string,
  key: string,
): boolean {
  if (!base) return true;
  return base.identity !== identity || base.key !== key;
}
