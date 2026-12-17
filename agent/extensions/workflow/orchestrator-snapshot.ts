/**
 * Workflow Extension — exact durable snapshot equality (pure).
 *
 * The workflow entry is a whole-state append, so an unchanged payload on the
 * same conversation branch is pure host overhead. Equality is proved from:
 *
 *   - an immediate canonical payload string;
 *   - a branch identity that includes workflow entries' payloads (excluding
 *     volatile host ids/timestamps) so a workflow-only rewind/fork is a
 *     different branch;
 *   - an unknown/unprovable branch ALWAYS appends.
 *
 * The caller advances the base only after the append returns without throwing,
 * and uses the post-append predicted identity so a later identical persist
 * matches. A failed or ambiguous append therefore never suppresses retry.
 */

import { createHash } from "node:crypto";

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

function stableValue(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => key !== "id" && key !== "entryId" && key !== "timestamp" && key !== "at")
    .map((key) => `${JSON.stringify(key)}:${stableValue(record[key])}`)
    .join(",")}}`;
}

/**
 * Identity of the selected conversation branch, INCLUDING workflow entries.
 * Workflow entries are represented by their durable payload/data, ignoring
 * host ids and timestamps, so appending our own snapshot has a predictable
 * identity while a workflow-only rewind or sibling branch differs.
 *
 * An unknown/malformed branch returns "unknown"; callers always append then.
 */
export function branchIdentity(branch: unknown): string {
  if (!Array.isArray(branch)) return "unknown";
  const hash = createHash("sha256");
  for (const raw of branch) {
    if (!raw || typeof raw !== "object") return "unknown";
    const entry = raw as Record<string, unknown>;
    const isWorkflow =
      entry.type === "workflow" || entry.customType === "workflow";
    if (isWorkflow) {
      hash.update("workflow:");
      hash.update(
        stableValue(
          entry.data !== undefined
            ? entry.data
            : entry.content !== undefined
              ? entry.content
              : { customType: entry.customType ?? null },
        ),
      );
    } else {
      const id = entry.id ?? entry.entryId;
      if (typeof id !== "string" || !id) return "unknown";
      hash.update("entry:");
      hash.update(id);
    }
    hash.update("\n");
  }
  return `${branch.length}:${hash.digest("hex").slice(0, 24)}`;
}

/** Predicted identity after appending one workflow snapshot entry. */
export function branchIdentityAfterAppend(
  branch: unknown,
  payload: unknown,
): string {
  if (!Array.isArray(branch)) return "unknown";
  return branchIdentity([
    ...branch,
    { type: "workflow", customType: "workflow", data: payload },
  ]);
}

/**
 * True when the payload must be appended. An absent base, an unknown branch,
 * a different branch identity or a different canonical payload all append.
 */
export function shouldAppendSnapshot(
  base: SnapshotEqualityBase | undefined,
  identity: string,
  key: string,
): boolean {
  if (identity === "unknown") return true;
  if (!base) return true;
  return base.identity !== identity || base.key !== key;
}
