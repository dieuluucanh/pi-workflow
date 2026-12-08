/**
 * Workflow Extension — the durable worktree identity entry.
 *
 * A child session carries one `worktree-node` custom entry, appended **before**
 * `createAgentSession`. It is the child's own proof of identity and is read in
 * `session_start` exactly as `readOrchestratorChildContext` reads its marker.
 *
 * There is deliberately no root entry: the root is `nodes/root.json` in the
 * store. There is no `workflow-managed-session` / `ORCHESTRATOR_CHILD_ENTRY`
 * mapping either: those old markers are handled (and demoted) by the existing
 * orchestrator child contract and must never grant a worktree role.
 *
 * The newest matching entry decides. A malformed entry returns `{ ok: false }`
 * rather than falling back to an older identity, so a damaged branch cannot
 * resurrect a role it no longer proves.
 */

import {
  normalizeWorktreeText,
  sanitizeWorktreeId,
  validateWorktreePath,
  WORKTREE_LIMITS,
  WORKTREE_ROLES,
  WORKTREE_SCHEMA_VERSION,
  WORKTREE_SCHEMA_VERSION_V1,
  type WorktreeRole,
} from "./worktree-model.ts";

export const WORKTREE_NODE_ENTRY = "worktree-node";

/** The immutable identity written before the child session starts. */
export interface WorktreeNodeIdentity {
  version: typeof WORKTREE_SCHEMA_VERSION;
  rootId: string;
  nodeId: string;
  parentNodeId?: string;
  role: WorktreeRole;
  title: string;
  task: string;
  cwd: string;
  sessionId: string;
  parentSessionFile?: string;
  createdAt: number;
}

export interface WorktreeLedgerWriter {
  appendCustomEntry(customType: string, data?: unknown): string;
}

export type WorktreeIdentityRead =
  | { ok: true; identity: WorktreeNodeIdentity }
  | { ok: false; reason: string };

interface BranchEntryLike {
  type?: unknown;
  customType?: unknown;
  data?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validateIdentity(raw: unknown): WorktreeIdentityRead {
  if (!isRecord(raw)) return { ok: false, reason: "identity must be an object" };
  const rawVersion = raw.version;
  if (
    rawVersion !== WORKTREE_SCHEMA_VERSION &&
    rawVersion !== WORKTREE_SCHEMA_VERSION_V1
  ) {
    return { ok: false, reason: `unsupported identity version ${String(raw.version)}` };
  }
  const rootId = sanitizeWorktreeId(raw.rootId);
  if (!rootId) return { ok: false, reason: "invalid rootId" };
  const nodeId = sanitizeWorktreeId(raw.nodeId);
  if (!nodeId) return { ok: false, reason: "invalid nodeId" };
  const parentNodeId =
    raw.parentNodeId === undefined ? undefined : sanitizeWorktreeId(raw.parentNodeId);
  if (raw.parentNodeId !== undefined && !parentNodeId) {
    return { ok: false, reason: "invalid parentNodeId" };
  }
  const role = raw.role;
  if (typeof role !== "string" || !(WORKTREE_ROLES as readonly string[]).includes(role)) {
    return { ok: false, reason: "invalid role" };
  }
  const typedRole = role as WorktreeRole;
  if (
    rawVersion === WORKTREE_SCHEMA_VERSION_V1 &&
    (typedRole === "planner" || typedRole === "orchestrator")
  ) {
    return { ok: false, reason: `v1 identity cannot carry role ${typedRole}` };
  }
  if (typedRole === "root") {
    if (nodeId !== "root") return { ok: false, reason: "root nodeId must be \"root\"" };
    if (parentNodeId !== undefined) {
      return { ok: false, reason: "root identity must not have a parent" };
    }
  } else {
    if (!parentNodeId) {
      return { ok: false, reason: `${typedRole} identity requires a parent` };
    }
    if (!nodeId.startsWith(`${typedRole}-`)) {
      return { ok: false, reason: `invalid ${typedRole} nodeId` };
    }
  }
  const title = normalizeWorktreeText(raw.title, WORKTREE_LIMITS.maxTitleChars);
  if (!title) return { ok: false, reason: "invalid title" };
  const task = normalizeWorktreeText(raw.task, WORKTREE_LIMITS.maxTaskChars);
  if (!task) return { ok: false, reason: "invalid task" };
  const cwd = validateWorktreePath(raw.cwd);
  if (!cwd) return { ok: false, reason: "invalid cwd" };
  const sessionId = sanitizeWorktreeId(raw.sessionId);
  if (!sessionId) return { ok: false, reason: "invalid sessionId" };
  const parentSessionFile =
    raw.parentSessionFile === undefined
      ? undefined
      : validateWorktreePath(raw.parentSessionFile);
  if (raw.parentSessionFile !== undefined && !parentSessionFile) {
    return { ok: false, reason: "invalid parentSessionFile" };
  }
  if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) {
    return { ok: false, reason: "invalid createdAt" };
  }
  return {
    ok: true,
    identity: {
      version: WORKTREE_SCHEMA_VERSION,
      rootId,
      nodeId,
      ...(parentNodeId === undefined ? {} : { parentNodeId }),
      role: typedRole,
      title,
      task,
      cwd,
      sessionId,
      ...(parentSessionFile === undefined ? {} : { parentSessionFile }),
      createdAt: raw.createdAt,
    },
  };
}

/** Append the immutable identity entry. Invalid input is refused, not written. */
export function writeNodeEntry(
  writer: WorktreeLedgerWriter,
  identity: WorktreeNodeIdentity,
): void {
  const validation = validateIdentity(identity);
  if (!validation.ok) throw new Error(validation.reason);
  writer.appendCustomEntry(WORKTREE_NODE_ENTRY, validation.identity);
}

/**
 * Read the newest `worktree-node` entry from a session branch. Returns
 * `undefined` when no such entry exists, `{ ok: false }` when the newest one is
 * malformed, and `{ ok: true }` only for a fully valid identity.
 */
export function readWorktreeIdentity(
  entries: readonly unknown[],
): WorktreeIdentityRead | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isRecord(entry)) continue;
    const candidate = entry as BranchEntryLike;
    if (candidate.type !== "custom" || candidate.customType !== WORKTREE_NODE_ENTRY) {
      continue;
    }
    return validateIdentity(candidate.data);
  }
  return undefined;
}
