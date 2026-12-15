/**
 * Workflow Extension — Supervisor durable store read-back.
 *
 * `pi.appendEntry` is void and the SDK's manager may buffer before the first
 * conversation entry. A successful call therefore does not by itself prove
 * that the Supervisor authority reached the selected branch. These helpers
 * classify one append as confirmed, memory-only or ambiguous from the active
 * manager (and, when it has a session file, the file bytes).
 *
 * They never invent authority: an unconfirmed append is reported, and the
 * runtime keeps its fence instead of adopting a record by revision.
 */

import * as fs from "node:fs";

import { selectNewestDirectorAuthority } from "./director-authority.ts";
import {
  restoreDirectorSupervisor,
  type DirectorSupervisorRecord,
} from "./director-supervisor.ts";

export interface SessionFileTail {
  entries: any[];
  /** The read started mid-file, so older entries were not inspected. */
  truncated: boolean;
  /** At least one line could not be parsed: torn bytes are not absence. */
  tornTail: boolean;
}

/** Parse the last complete JSONL entries of a session file, oldest first. */
export function readSessionFileTail(
  file: string,
  maxBytes = 1024 * 1024,
): SessionFileTail | undefined {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return undefined;
  }
  const start = Math.max(0, size - maxBytes);
  let text = "";
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      text = buffer.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const lines = text.split("\n");
  // When the read started mid-file its first line is partial.
  if (start > 0) lines.shift();
  const entries: any[] = [];
  let tornTail = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      tornTail = true;
    }
  }
  return { entries, truncated: start > 0, tornTail };
}

export type SupervisorAppendVerification =
  | { kind: "confirmed" }
  | { kind: "memory_only" | "ambiguous"; reason: string };

/**
 * Verify one append at the manager/file boundary.
 *
 * - `confirmed`: the manager exposes the exact entry and (when a session file
 *   is readable) the same entry id is durably in it.
 * - `memory_only`: the manager has it but the file does not.
 * - `ambiguous`: the manager view disagrees, or the file tail is torn or was
 *   only partially read.
 */
export function verifySupervisorAppend(
  manager: any,
  entryId: string,
  expected: unknown,
): SupervisorAppendVerification {
  const entry = manager?.getEntry?.(entryId);
  if (!entry) {
    return {
      kind: "ambiguous",
      reason: "the session manager does not expose the appended entry",
    };
  }
  if (
    entry.type !== "custom" ||
    entry.customType !== "workflow" ||
    JSON.stringify(entry.data?.directorRun) !== JSON.stringify(expected)
  ) {
    return {
      kind: "ambiguous",
      reason: "the appended entry is not this Supervisor authority",
    };
  }
  const file =
    typeof manager?.getSessionFile === "function"
      ? manager.getSessionFile()
      : undefined;
  if (!file) return { kind: "confirmed" };
  const tail = readSessionFileTail(file);
  // No readable file is the manager-only contract; it is not a failed write.
  if (tail === undefined) return { kind: "confirmed" };
  if (tail.entries.some((candidate) => candidate?.id === entryId)) {
    return { kind: "confirmed" };
  }
  if (tail.tornTail || tail.truncated) {
    return {
      kind: "ambiguous",
      reason: "the session file tail is torn or truncated; the append is not proven",
    };
  }
  return {
    kind: "memory_only",
    reason: "the entry is in the manager but not yet in the session file",
  };
}

/**
 * Newest Supervisor authority from the selected branch, else the session
 * file tail. The file is only a candidate source: the runtime adopts its
 * record solely on EXACT equality with the record it tried to commit.
 */
export function observeSupervisorAuthority(
  manager: any,
  sessionFile?: string,
): DirectorSupervisorRecord | undefined {
  const newest = (entries: any[] | undefined) => {
    if (!entries || entries.length === 0) return undefined;
    const authority = selectNewestDirectorAuthority(entries);
    if (authority.kind !== "supervisor") return undefined;
    const restored = restoreDirectorSupervisor(authority.envelope.record);
    return restored.kind === "restored" ? restored.record : undefined;
  };
  let branchEntries: any[] | undefined;
  try {
    if (typeof manager?.getBranch === "function") {
      branchEntries = manager.getBranch() as any[];
    }
  } catch {
    branchEntries = undefined;
  }
  if (branchEntries) {
    // Newest PRESENT authority decides: an unreadable, legacy or explicit
    // clear value never falls back to an older record, in memory or on disk.
    const authority = selectNewestDirectorAuthority(branchEntries);
    if (authority.kind !== "supervisor") return undefined;
    const restored = restoreDirectorSupervisor(authority.envelope.record);
    return restored.kind === "restored" ? restored.record : undefined;
  }
  // Only when the manager cannot report a branch: the file tail is a
  // candidate source and the runtime still requires EXACT equality.
  if (sessionFile) return newest(readSessionFileTail(sessionFile)?.entries);
  return undefined;
}

/** The manager's current leaf, or `undefined` when it cannot report one. */
export function readManagerLeaf(manager: any): string | null | undefined {
  if (typeof manager?.getLeafId !== "function") return undefined;
  try {
    return manager.getLeafId() ?? null;
  } catch {
    return undefined;
  }
}

/** True while `ancestorId` is still on the selected branch ending at `leafId`. */
export function isManagerAncestor(
  manager: any,
  ancestorId: string | null,
  leafId: string | null,
): boolean {
  if (ancestorId === null || leafId === null) return true;
  if (typeof manager?.getEntry !== "function") return true;
  let cursor: string | null = leafId;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor)) {
    if (cursor === ancestorId) return true;
    seen.add(cursor);
    cursor = manager.getEntry(cursor)?.parentId ?? null;
  }
  return false;
}
