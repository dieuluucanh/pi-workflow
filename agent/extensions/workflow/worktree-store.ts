/**
 * Workflow Extension — root-scoped session-worktree store.
 *
 * Layout under the agent dir (private, never inside the repository):
 *
 *   <agentDir>/worktrees/<rootId>/
 *     root.json                 # store metadata (rootNodeId, cwd, createdAt)
 *     nodes/root.json           # the root node record
 *     nodes/<nodeId>.json       # mutable child records (atomic replace)
 *     sessions/                 # child session files (dedicated SessionManager dir)
 *
 * The store never deletes session files and never enumerates a session
 * directory. v1 has no mailbox, cursor, lease or archive: the dedicated
 * session dir is what keeps `/resume` from opening a second writer.
 *
 * Every write is validated with `validateNodeRecord`; a malformed record is
 * rejected before it can become an identity. A duplicate `sessionId` is
 * refused so `findNodeBySessionId` stays unambiguous (one node per child
 * session; a retry creates a new session and therefore a new node).
 */

import * as fs from "node:fs";
import * as path from "node:path";

import {
  WORKTREE_LIMITS,
  WORKTREE_SCHEMA_VERSION,
  normalizeWorktreeText,
  sanitizeWorktreeId,
  validateNodeRecord,
  validateWorktreePath,
  type WorktreeNodeRecord,
} from "./worktree-model.ts";

export const WORKTREE_ROOT_VERSION = 1 as const;

export interface WorktreeRootMeta {
  version: typeof WORKTREE_ROOT_VERSION;
  rootId: string;
  rootNodeId: "root";
  cwd: string;
  createdAt: number;
}

export interface WorktreeStorePaths {
  rootDir: string;
  rootFile: string;
  nodesDir: string;
  rootNodeFile: string;
  sessionsDir: string;
}

export interface EnsureWorktreeRootInput {
  agentDir: string;
  rootId: string;
  cwd: string;
  rootTitle?: string;
  rootSessionFile?: string;
  now?: number;
}

type JsonRecord = Record<string, unknown>;

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now().toString(36)}.${Math.random()
    .toString(36)
    .slice(2)}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value)}\n`, "utf8");
  let lastError: unknown;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.renameSync(temp, filePath);
      return;
    } catch (error) {
      lastError = error;
      // Windows can transiently hold the destination (antivirus, an open
      // reader). A short bounded retry is enough; the caller still sees the
      // final error instead of a silently half-written record.
      sleepSync(2);
    }
  }
  try {
    fs.rmSync(temp, { force: true });
  } catch {
    /* best effort */
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`could not atomically write ${filePath}`);
}

function readJsonObject(filePath: string): JsonRecord {
  const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!isRecord(parsed)) {
    throw new Error(`${filePath} must contain a JSON object`);
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Resolve the store paths, refusing an invalid or traversing root id. */
export function worktreeStorePaths(
  agentDir: string,
  rootId: string,
): WorktreeStorePaths {
  const safeRootId = sanitizeWorktreeId(rootId);
  if (!safeRootId) throw new Error(`invalid worktree root id: ${String(rootId)}`);
  const rootDir = path.resolve(agentDir, "worktrees", safeRootId);
  const nodesDir = path.join(rootDir, "nodes");
  const sessionsDir = path.join(rootDir, "sessions");
  const rootPrefix = `${path.resolve(rootDir)}${path.sep}`;
  if (
    !path.resolve(nodesDir).startsWith(rootPrefix) ||
    !path.resolve(sessionsDir).startsWith(rootPrefix)
  ) {
    throw new Error("worktree store path escaped the root directory");
  }
  return {
    rootDir,
    rootFile: path.join(rootDir, "root.json"),
    nodesDir,
    rootNodeFile: path.join(nodesDir, "root.json"),
    sessionsDir,
  };
}

function nodeFilePath(paths: WorktreeStorePaths, nodeId: string): string {
  const safeNodeId = sanitizeWorktreeId(nodeId);
  if (!safeNodeId) throw new Error(`invalid worktree node id: ${String(nodeId)}`);
  const filePath = path.join(paths.nodesDir, `${safeNodeId}.json`);
  const prefix = `${path.resolve(paths.nodesDir)}${path.sep}`;
  if (!path.resolve(filePath).startsWith(prefix)) {
    throw new Error("worktree node path escaped the nodes directory");
  }
  return filePath;
}

function validateRootMeta(raw: unknown, expectedRootId: string): WorktreeRootMeta {
  if (!isRecord(raw)) throw new Error("worktree root.json must be an object");
  if (raw.version !== WORKTREE_ROOT_VERSION) {
    throw new Error(`unsupported worktree root version ${String(raw.version)}`);
  }
  const rootId = sanitizeWorktreeId(raw.rootId);
  if (!rootId || rootId !== expectedRootId) {
    throw new Error("worktree root.json rootId does not match its directory");
  }
  if (raw.rootNodeId !== "root") {
    throw new Error("worktree root.json rootNodeId must be \"root\"");
  }
  const cwd = validateWorktreePath(raw.cwd);
  if (!cwd) throw new Error("worktree root.json has an invalid cwd");
  if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) {
    throw new Error("worktree root.json has an invalid createdAt");
  }
  return {
    version: WORKTREE_ROOT_VERSION,
    rootId,
    rootNodeId: "root",
    cwd,
    createdAt: raw.createdAt,
  };
}

/** Read `root.json`; a missing store returns `undefined`. */
export function readWorktreeRootMeta(
  agentDir: string,
  rootId: string,
): WorktreeRootMeta | undefined {
  const paths = worktreeStorePaths(agentDir, rootId);
  if (!fs.existsSync(paths.rootFile)) return undefined;
  return validateRootMeta(readJsonObject(paths.rootFile), paths.rootDir.split(path.sep).pop() ?? rootId);
}

/** Write `nodes/root.json` (idempotent). */
export function writeWorktreeRootNode(
  agentDir: string,
  rootId: string,
  node: WorktreeNodeRecord,
): void {
  const paths = worktreeStorePaths(agentDir, rootId);
  const validation = validateNodeRecord(node);
  if (!validation.ok) throw new Error(validation.error);
  if (validation.value.nodeId !== "root" || validation.value.role !== "root") {
    throw new Error("the root node record must have nodeId \"root\" and role \"root\"");
  }
  writeJsonAtomic(paths.rootNodeFile, validation.value);
}

/**
 * Ensure the root metadata and `nodes/root.json` exist. Called by the first
 * `prepareWorktreeNode`, never by `session_start`. Returns the effective root
 * node so the view always has a row.
 */
export function ensureWorktreeRoot(
  input: EnsureWorktreeRootInput,
): { paths: WorktreeStorePaths; root: WorktreeNodeRecord } {
  const paths = worktreeStorePaths(input.agentDir, input.rootId);
  const cwd = validateWorktreePath(input.cwd);
  if (!cwd) throw new Error(`invalid worktree root cwd: ${String(input.cwd)}`);
  fs.mkdirSync(paths.nodesDir, { recursive: true });
  fs.mkdirSync(paths.sessionsDir, { recursive: true });

  const now = input.now ?? Date.now();
  const existingMeta = fs.existsSync(paths.rootFile)
    ? validateRootMeta(readJsonObject(paths.rootFile), paths.rootDir.split(path.sep).pop() ?? input.rootId)
    : undefined;

  let existingRoot: WorktreeNodeRecord | undefined;
  if (fs.existsSync(paths.rootNodeFile)) {
    const read = readNode(input.agentDir, input.rootId, "root");
    if (read) existingRoot = read;
  }

  const rootSessionFile = input.rootSessionFile
    ? validateWorktreePath(input.rootSessionFile)
    : undefined;
  if (input.rootSessionFile !== undefined && !rootSessionFile) {
    throw new Error("invalid rootSessionFile");
  }
  const title =
    normalizeWorktreeText(input.rootTitle, WORKTREE_LIMITS.maxTitleChars) ??
    "[wt] root";

  const root: WorktreeNodeRecord =
    existingRoot === undefined
      ? {
          version: WORKTREE_SCHEMA_VERSION,
          rootId: paths.rootDir.split(path.sep).pop() ?? input.rootId,
          nodeId: "root",
          role: "root",
          title,
          task: "root session",
          cwd,
          sessionId: paths.rootDir.split(path.sep).pop() ?? input.rootId,
          ...(rootSessionFile === undefined ? {} : { sessionFile: rootSessionFile }),
          status: "running",
          createdAt: now,
          updatedAt: now,
        }
      : {
          ...existingRoot,
          ...(existingRoot.sessionFile === undefined && rootSessionFile !== undefined
            ? { sessionFile: rootSessionFile, updatedAt: now }
            : {}),
        };

  const meta: WorktreeRootMeta = existingMeta ?? {
    version: WORKTREE_ROOT_VERSION,
    rootId: root.rootId,
    rootNodeId: "root",
    cwd,
    createdAt: root.createdAt,
  };
  if (existingMeta === undefined) writeJsonAtomic(paths.rootFile, meta);
  if (existingRoot === undefined) writeWorktreeRootNode(input.agentDir, input.rootId, root);
  return { paths, root };
}

/** Read one node; missing returns `undefined`, a corrupt record throws. */
export function readNode(
  agentDir: string,
  rootId: string,
  nodeId: string,
): WorktreeNodeRecord | undefined {
  const paths = worktreeStorePaths(agentDir, rootId);
  const filePath = nodeFilePath(paths, nodeId);
  if (!fs.existsSync(filePath)) return undefined;
  const validation = validateNodeRecord(readJsonObject(filePath));
  if (!validation.ok) {
    throw new Error(`invalid worktree node at ${filePath}: ${validation.error}`);
  }
  return validation.value;
}

/** List every valid node. A corrupt file is skipped, never granted. */
export function listNodes(
  agentDir: string,
  rootId: string,
): WorktreeNodeRecord[] {
  const paths = worktreeStorePaths(agentDir, rootId);
  if (!fs.existsSync(paths.nodesDir)) return [];
  const entries = fs
    .readdirSync(paths.nodesDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => entry.name)
    .sort();
  const nodes: WorktreeNodeRecord[] = [];
  for (const entry of entries) {
    try {
      const validation = validateNodeRecord(readJsonObject(path.join(paths.nodesDir, entry)));
      if (validation.ok) nodes.push(validation.value);
    } catch {
      /* a corrupt record is not a node; the detail read reports it */
    }
  }
  return nodes;
}

/**
 * Persist one node record. A record whose `sessionId` already belongs to a
 * different node is refused, so `findNodeBySessionId` is unambiguous.
 */
export function writeNode(
  agentDir: string,
  rootId: string,
  node: WorktreeNodeRecord,
): WorktreeNodeRecord {
  const validation = validateNodeRecord(node);
  if (!validation.ok) throw new Error(validation.error);
  const target = validation.value;
  if (target.rootId !== sanitizeWorktreeId(rootId)) {
    throw new Error("node rootId does not match the store root");
  }
  const duplicate = listNodes(agentDir, rootId).find(
    (existing) =>
      existing.nodeId !== target.nodeId && existing.sessionId === target.sessionId,
  );
  if (duplicate) {
    throw new Error(
      `session ${target.sessionId} is already owned by node ${duplicate.nodeId}`,
    );
  }
  const paths = worktreeStorePaths(agentDir, rootId);
  writeJsonAtomic(nodeFilePath(paths, target.nodeId), target);
  return target;
}

export function findNodeBySessionId(
  agentDir: string,
  rootId: string,
  sessionId: string,
): WorktreeNodeRecord | undefined {
  return listNodes(agentDir, rootId).find((node) => node.sessionId === sessionId);
}
