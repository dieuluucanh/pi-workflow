/**
 * Workflow Extension — prepare one durable session-worktree child.
 *
 * Two entry points share one body:
 *   - `prepareWorktreeNode` (store + session) is what the shipped loops use;
 *   - `prepareChildSession({ persistNode })` always creates the file-backed
 *     session and only writes `root.json` / `nodes/*.json` when `persistNode`
 *     is true.
 *
 * `prepareChildSession` invariants:
 *   (a) the session always lands in `<agentDir>/worktrees/<rootId>/sessions/`
 *       (never the default session dir), so `/resume` cannot open a second
 *       writer for the same child;
 *   (b) `persistNode: false` writes **no** store records, skips parent/depth
 *       validation, writes no `worktree-node` identity entry, and returns
 *       `finalize`/`release` as no-ops — the caller gets `sessionId` and the
 *       manager only, so its lineage carries `rootId`/`sessionId` and omits
 *       `nodeId` (a later child prepare therefore falls back to
 *       `parentNodeId: "root"` instead of failing `worktree_parent`);
 *   (c) `persistNode: true` is exactly the previous `prepareWorktreeNode`
 *       behaviour.
 *
 * The caller owns the child session: it passes `sessionManager` to
 * `createReviewSession` / `createOrchestratorBuildChild`, calls
 * `finalize(session.sessionFile)` once the session exists, and calls
 * `release(status)` only on a terminal disposition. `release` is first-wins, so
 * a generic dispose can never overwrite `accepted`/`failed`.
 *
 * No in-memory fallback lives here. When `enabled` is false the caller must use
 * the legacy path; when enabled, every failure is thrown so the caller can fail
 * closed with a reason.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  WORKTREE_CHILD_ROLES,
  WORKTREE_LIMITS,
  WORKTREE_MAX_DEPTH,
  WORKTREE_SCHEMA_VERSION,
  depthOf,
  isTerminalStatus,
  normalizeWorktreeText,
  sanitizeWorktreeId,
  validateWorktreePath,
  type WorktreeNodeActivity,
  type WorktreeNodeFailure,
  type WorktreeNodeRecord,
  type WorktreeNodeRefs,
  type WorktreeNodeStatus,
  type WorktreeRole,
  type WorktreeTerminalStatus,
} from "./worktree-model.ts";
import {
  ensureWorktreeRoot,
  listNodes,
  readNode,
  worktreeStorePaths,
  writeNode,
} from "./worktree-store.ts";
import { sanitizeActivityLine, boundedActivityPreview } from "./worktree-view.ts";
import {
  writeNodeEntry,
  type WorktreeNodeIdentity,
} from "./worktree-ledger.ts";

/** A child role; the root is created only by `ensureWorktreeRoot`. */
export type WorktreeChildRole = Exclude<WorktreeRole, "root">;

export interface PrepareWorktreeInput {
  rootId: string;
  cwd: string;
  agentDir: string;
  role: WorktreeChildRole;
  /** The owning node; defaults to `"root"`. */
  parentNodeId?: string;
  title: string;
  task: string;
  refs?: WorktreeNodeRefs;
  parentSessionFile?: string;
  rootSessionFile?: string;
  rootTitle?: string;
  enabled: boolean;
}

/** A prepare refusal the caller can report without parsing prose. */
export class WorktreePrepareError extends Error {
  readonly code: "worktree_parent" | "worktree_depth" | "worktree_disabled";
  constructor(
    message: string,
    code: "worktree_parent" | "worktree_depth" | "worktree_disabled",
  ) {
    super(message);
    this.name = "WorktreePrepareError";
    this.code = code;
  }
}

/** The minimal structural surface of an SDK `SessionManager` we use. */
export interface WorktreeSessionManager {
  appendSessionInfo?(name: string): string;
  appendCustomEntry?(customType: string, data?: unknown): string;
  getSessionFile?(): string | undefined;
  getSessionId?(): string;
}

export interface WorktreePrepared {
  /** The `starting` record. `nodeId` is stable for the session's lifetime. */
  node: WorktreeNodeRecord;
  /** The persisted manager factory to hand to the existing child factory. */
  sessionManager: (sdk: unknown, sessionId: string) => WorktreeSessionManager;
  /** Mark the node `running` once the child session exists. */
  finalize(sessionFile?: string): WorktreeNodeRecord;
  /** Terminal, first-wins: `accepted` on accept/handoff, `failed`, `cancelled`.
   * A bounded failure summary is written in the same terminal write. */
  release(status: WorktreeTerminalStatus, failure?: WorktreeNodeFailure): void;
}

export interface UpdateWorktreeNodeInput {
  agentDir: string;
  rootId: string;
  nodeId: string;
  patch: {
    /** Non-terminal only; terminal dispositions go through `release`. */
    status?: Exclude<WorktreeNodeStatus, WorktreeTerminalStatus>;
    activity?: WorktreeNodeActivity;
    refs?: WorktreeNodeRefs;
    sessionFile?: string;
  };
  now?: number;
}

function managerSessionFile(
  manager: WorktreeSessionManager | undefined,
): string | undefined {
  if (!manager?.getSessionFile) return undefined;
  try {
    const value = manager.getSessionFile();
    return typeof value === "string" && value.trim() ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Build the file-backed `SessionManager` for one child. The session directory
 * is always the worktree store's `sessions/` (never the default session dir),
 * so `/resume` can never open a second writer for the same child.
 */
export function createChildSessionManager(
  sdk: unknown,
  input: {
    cwd: string;
    sessionsDir: string;
    sessionId: string;
    parentSessionFile?: string;
  },
): WorktreeSessionManager {
  const holder = sdk as { SessionManager?: { create?: unknown } };
  const create = holder.SessionManager?.create;
  if (typeof create !== "function") {
    throw new Error("the SDK does not expose SessionManager.create");
  }
  const manager = (
    create as (
      cwd: string,
      sessionDir?: string,
      options?: { id?: string; parentSession?: string },
    ) => WorktreeSessionManager
  ).call(holder.SessionManager, input.cwd, input.sessionsDir, {
    id: input.sessionId,
    ...(input.parentSessionFile === undefined
      ? {}
      : { parentSession: input.parentSessionFile }),
  });
  if (!manager || typeof manager !== "object") {
    throw new Error("SessionManager.create returned no manager");
  }
  return manager;
}

function allocateNodeId(
  agentDir: string,
  rootId: string,
  role: WorktreeChildRole,
): string {
  const used = new Set(listNodes(agentDir, rootId).map((node) => node.nodeId));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const nodeId = `${role}-${randomBytes(3).toString("hex")}`;
    if (!used.has(nodeId)) return nodeId;
  }
  throw new Error(`could not allocate a ${role} node id`);
}

function sessionIdFor(rootId: string, nodeId: string): string {
  const rootPart =
    rootId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "root";
  const id = `wt-${rootPart}-${nodeId}`;
  if (!sanitizeWorktreeId(id)) {
    throw new Error(`invalid worktree session id: ${id}`);
  }
  return id;
}

export interface PrepareChildSessionInput {
  agentDir: string;
  rootId: string;
  cwd: string;
  role: WorktreeChildRole;
  title: string;
  task: string;
  refs?: WorktreeNodeRefs;
  parentNodeId?: string;
  parentSessionFile?: string;
  rootSessionFile?: string;
  rootTitle?: string;
  /** Write `root.json` + `nodes/*.json`. False ⇒ session file only. */
  persistNode: boolean;
}

export interface ChildSessionPrepared {
  /** The persisted session id (always allocated). */
  readonly sessionId: string;
  /** Present only when `persistNode` was true. */
  readonly node?: WorktreeNodeRecord;
  readonly nodeId?: string;
  readonly sessionManager: (
    sdk: unknown,
    sessionId: string,
  ) => WorktreeSessionManager;
  readonly finalize: (sessionFile?: string) => WorktreeNodeRecord | undefined;
  readonly release: (status: WorktreeTerminalStatus) => void;
}

/**
 * Prepare one child session. Throws on any failure so the caller can report a
 * closed failure and never silently fall back to an in-memory child.
 */
export function prepareChildSession(
  input: PrepareChildSessionInput,
): ChildSessionPrepared {
  const rootId = sanitizeWorktreeId(input.rootId);
  if (!rootId) throw new Error("invalid worktree root id");
  const cwd = validateWorktreePath(input.cwd);
  if (!cwd) throw new Error(`invalid worktree cwd: ${String(input.cwd)}`);
  const title = normalizeWorktreeText(input.title, WORKTREE_LIMITS.maxTitleChars);
  if (!title) throw new Error("invalid worktree title");
  const task = normalizeWorktreeText(input.task, WORKTREE_LIMITS.maxTaskChars);
  if (!task) throw new Error("invalid worktree task");
  const parentSessionFile =
    input.parentSessionFile === undefined
      ? undefined
      : validateWorktreePath(input.parentSessionFile);
  if (input.parentSessionFile !== undefined && !parentSessionFile) {
    throw new Error("invalid parentSessionFile");
  }

  // The session directory always exists, even without a store record: the
  // file-backed manager needs it, and it lives outside the default session dir.
  const storePaths = worktreeStorePaths(input.agentDir, rootId);
  fs.mkdirSync(storePaths.sessionsDir, { recursive: true });
  let sessionsDir = storePaths.sessionsDir;

  let parentNodeId: string | undefined;
  if (input.persistNode) {
    const parentId = sanitizeWorktreeId(input.parentNodeId ?? "root");
    if (!parentId) throw new Error("invalid worktree parent node id");
    parentNodeId = parentId;

    const ensured = ensureWorktreeRoot({
      agentDir: input.agentDir,
      rootId,
      cwd,
      ...(input.rootTitle === undefined ? {} : { rootTitle: input.rootTitle }),
      ...(input.rootSessionFile === undefined
        ? {}
        : { rootSessionFile: input.rootSessionFile }),
    });
    sessionsDir = ensured.paths.sessionsDir;

    const parent =
      parentId === "root"
        ? ensured.root
        : readNode(input.agentDir, rootId, parentId);
    if (!parent) {
      throw new WorktreePrepareError(
        `worktree parent ${parentId} does not exist in ${rootId}`,
        "worktree_parent",
      );
    }
    if (!WORKTREE_CHILD_ROLES[parent.role].includes(input.role)) {
      throw new WorktreePrepareError(
        `a ${parent.role} node cannot own a ${input.role} child`,
        "worktree_parent",
      );
    }
    const depth = depthOf(listNodes(input.agentDir, rootId), parentId) + 1;
    if (depth > WORKTREE_MAX_DEPTH) {
      throw new WorktreePrepareError(
        `worktree depth ${depth} exceeds the maximum ${WORKTREE_MAX_DEPTH}`,
        "worktree_depth",
      );
    }
  }

  const nodeId = allocateNodeId(input.agentDir, rootId, input.role);
  const sessionId = sessionIdFor(rootId, nodeId);
  const now = Date.now();
  const starting: WorktreeNodeRecord | undefined = input.persistNode
    ? {
        version: WORKTREE_SCHEMA_VERSION,
        rootId,
        nodeId,
        parentNodeId,
        role: input.role,
        title,
        task,
        cwd,
        sessionId,
        ...(parentSessionFile === undefined ? {} : { parentSessionFile }),
        status: "starting",
        ...(input.refs === undefined ? {} : { refs: input.refs }),
        createdAt: now,
        updatedAt: now,
      }
    : undefined;
  if (starting) writeNode(input.agentDir, rootId, starting);

  let createdManager: WorktreeSessionManager | undefined;
  const sessionManager = (
    sdk: unknown,
    managerSessionId: string,
  ): WorktreeSessionManager => {
    const manager = createChildSessionManager(sdk, {
      cwd,
      sessionsDir,
      sessionId: managerSessionId,
      ...(parentSessionFile === undefined ? {} : { parentSessionFile }),
    });
    createdManager = manager;
    if (typeof manager.appendSessionInfo === "function") {
      manager.appendSessionInfo(title);
    }
    if (!input.persistNode) return manager;
    const append = manager.appendCustomEntry;
    if (typeof append !== "function") {
      throw new Error("the child session manager cannot append the worktree identity");
    }
    const identity: WorktreeNodeIdentity = {
      version: WORKTREE_SCHEMA_VERSION,
      rootId,
      nodeId,
      parentNodeId,
      role: input.role,
      title,
      task,
      cwd,
      sessionId: managerSessionId,
      ...(parentSessionFile === undefined ? {} : { parentSessionFile }),
      createdAt: now,
    };
    writeNodeEntry(
      {
        appendCustomEntry(customType: string, data?: unknown): string {
          return append.call(manager, customType, data);
        },
      },
      identity,
    );
    return manager;
  };

  const finalize = (sessionFile?: string): WorktreeNodeRecord | undefined => {
    if (!starting) return undefined;
    const current = readNode(input.agentDir, rootId, nodeId) ?? starting;
    if (isTerminalStatus(current.status)) return current;
    const file = sessionFile ?? managerSessionFile(createdManager);
    const next: WorktreeNodeRecord = {
      ...current,
      status: "running",
      ...(file === undefined ? {} : { sessionFile: file }),
      updatedAt: Date.now(),
    };
    return writeNode(input.agentDir, rootId, next);
  };

  const release = (
    status: WorktreeTerminalStatus,
    failure?: WorktreeNodeFailure,
  ): void => {
    if (!starting) return;
    const current = readNode(input.agentDir, rootId, nodeId) ?? starting;
    if (isTerminalStatus(current.status)) return;
    writeNode(input.agentDir, rootId, {
      ...current,
      status,
      ...(failure === undefined ? {} : { failure }),
      updatedAt: Date.now(),
    });
  };

  return {
    sessionId,
    ...(starting === undefined ? {} : { node: starting }),
    ...(starting === undefined ? {} : { nodeId }),
    sessionManager,
    finalize,
    release,
  };
}

/** Store + session preparation (the shipped loops' entry point). */
export function prepareWorktreeNode(
  input: PrepareWorktreeInput,
): WorktreePrepared {
  if (!input.enabled) {
    throw new WorktreePrepareError(
      "worktree sessions are disabled; use the legacy child path",
      "worktree_disabled",
    );
  }
  const prepared = prepareChildSession({ ...input, persistNode: true });
  if (!prepared.node) {
    throw new Error("prepareChildSession returned no node record");
  }
  return {
    node: prepared.node,
    sessionManager: prepared.sessionManager,
    finalize: (sessionFile?: string) =>
      prepared.finalize(sessionFile) as WorktreeNodeRecord,
    release: prepared.release,
  };
}

/**
 * Update a non-terminal node's activity/refs/status. A terminal node is left
 * untouched (first-wins); this is how the existing `onState` callbacks mirror
 * `paused`/`running`/`reported` without a second disposition path.
 */
export function updateWorktreeNode(
  input: UpdateWorktreeNodeInput,
): WorktreeNodeRecord | undefined {
  const rootId = sanitizeWorktreeId(input.rootId);
  if (!rootId) return undefined;
  const current = readNode(input.agentDir, rootId, input.nodeId);
  if (!current || isTerminalStatus(current.status)) return current;
  const now = input.now ?? Date.now();
  const next: WorktreeNodeRecord = {
    ...current,
    ...(input.patch.status === undefined ? {} : { status: input.patch.status }),
    ...(input.patch.activity === undefined
      ? {}
      : {
          activity: {
            ...(current.activity ?? {}),
            ...input.patch.activity,
            lastAt: now,
          },
        }),
    ...(input.patch.refs === undefined ? {} : { refs: input.patch.refs }),
    ...(input.patch.sessionFile === undefined
      ? {}
      : { sessionFile: input.patch.sessionFile }),
    updatedAt: now,
  };
  return writeNode(input.agentDir, rootId, next);
}

/**
 * Advance a live Builder node's single current attempt identity for a warm
 * continuation on the SAME session. Identity-checked and terminal first-wins;
 * an already-advanced node is an idempotent no-op. Earlier attempts remain
 * authoritative in the native Orchestrator ledger.
 */
export function advanceWorktreeAttempt(input: {
  agentDir: string;
  rootId: string;
  nodeId: string;
  runId: string;
  rowRef: string;
  sessionId?: string;
  previousAttemptId?: string;
  attemptId: string;
  status?: "starting" | "running" | "paused" | "reported";
  now?: number;
}): WorktreeNodeRecord | undefined {
  const rootId = sanitizeWorktreeId(input.rootId);
  const nodeId = sanitizeWorktreeId(input.nodeId);
  const attemptId = sanitizeWorktreeId(input.attemptId);
  if (!rootId || !nodeId || !attemptId) return undefined;
  const current = readNode(input.agentDir, rootId, nodeId);
  if (!current || isTerminalStatus(current.status)) return current;
  if (current.role !== "builder") return undefined;
  if (current.refs?.runId !== input.runId) return undefined;
  if (current.refs?.rowRef !== input.rowRef) return undefined;
  if (input.sessionId !== undefined && current.sessionId !== input.sessionId) {
    return undefined;
  }
  const currentAttemptId = current.refs?.attemptId;
  if (currentAttemptId === attemptId) return current;
  if (
    input.previousAttemptId !== undefined &&
    currentAttemptId !== undefined &&
    currentAttemptId !== input.previousAttemptId
  ) {
    // A stale callback for an older attempt must never retarget a successor's
    // current attempt identity.
    return undefined;
  }
  const now = input.now ?? Date.now();
  return writeNode(input.agentDir, rootId, {
    ...current,
    ...(input.status === undefined ? {} : { status: input.status }),
    refs: { ...current.refs, attemptId },
    updatedAt: now,
  });
}

/** Append bounded, redacted visible lines to a live node's recent preview. */
export function appendWorktreeActivity(input: {
  agentDir: string;
  rootId: string;
  nodeId: string;
  lines: readonly string[];
  now?: number;
}): WorktreeNodeRecord | undefined {
  const rootId = sanitizeWorktreeId(input.rootId);
  if (!rootId) return undefined;
  const current = readNode(input.agentDir, rootId, input.nodeId);
  if (!current || isTerminalStatus(current.status)) return current;
  const incoming = input.lines
    .map((line) => sanitizeActivityLine(line))
    .filter(Boolean);
  if (incoming.length === 0) return current;
  const existing = current.activity?.recent ?? [];
  const preview = boundedActivityPreview([...existing, ...incoming], {
    maxLines: WORKTREE_LIMITS.maxActivityRecentLines,
  });
  return updateWorktreeNode({
    agentDir: input.agentDir,
    rootId,
    nodeId: input.nodeId,
    patch: {
      activity: {
        ...(current.activity ?? { lastAt: input.now ?? Date.now() }),
        recent: preview.lines,
        lastAt: input.now ?? Date.now(),
      },
    },
    ...(input.now === undefined ? {} : { now: input.now }),
  });
}

/**
 * Release a node terminal by id. A child can close its own node without a
 * `WorkTreePrepared` handle (reload/abort); first-wins like `release`.
 */
export function releaseWorktreeNode(input: {
  agentDir: string;
  rootId: string;
  nodeId: string;
  status: WorktreeTerminalStatus;
  failure?: WorktreeNodeFailure;
  now?: number;
}): WorktreeNodeRecord | undefined {
  const rootId = sanitizeWorktreeId(input.rootId);
  if (!rootId) return undefined;
  const current = readNode(input.agentDir, rootId, input.nodeId);
  if (!current || isTerminalStatus(current.status)) return current;
  return writeNode(input.agentDir, rootId, {
    ...current,
    status: input.status,
    ...(input.failure === undefined ? {} : { failure: input.failure }),
    updatedAt: input.now ?? Date.now(),
  });
}

/** Convenience wrapper for the `onState` activity mirror. */
export function recordWorktreeActivity(input: {
  agentDir: string;
  rootId: string;
  nodeId: string;
  tool?: string;
  step?: string;
  todos?: { done: number; total: number };
  model?: string;
  now?: number;
}): WorktreeNodeRecord | undefined {
  return updateWorktreeNode({
    agentDir: input.agentDir,
    rootId: input.rootId,
    nodeId: input.nodeId,
    patch: {
      activity: {
        ...(input.tool === undefined ? {} : { tool: input.tool }),
        ...(input.step === undefined ? {} : { step: input.step }),
        ...(input.todos === undefined ? {} : { todos: input.todos }),
        ...(input.model === undefined ? {} : { model: input.model }),
        lastAt: input.now ?? Date.now(),
      },
    },
    ...(input.now === undefined ? {} : { now: input.now }),
  });
}

/** A resume refusal the caller can report without parsing prose. */
export class WorktreeResumeError extends Error {
  readonly code:
    | "worktree_resume_path"
    | "worktree_resume_missing"
    | "worktree_resume_identity"
    | "worktree_resume_terminal";
  constructor(
    message: string,
    code:
      | "worktree_resume_path"
      | "worktree_resume_missing"
      | "worktree_resume_identity"
      | "worktree_resume_terminal",
  ) {
    super(message);
    this.name = "WorktreeResumeError";
    this.code = code;
  }
}

/**
 * Open the EXISTING file-backed manager for one child session.
 *
 * The file must live inside this root's `sessions/` directory, exist, and (once
 * opened) report the expected session id. A pre-open path check cannot know the
 * id, so ownership is verified on the opened manager.
 */
export function openChildSessionManager(
  sdk: unknown,
  input: {
    cwd: string;
    sessionsDir: string;
    sessionId: string;
    sessionFile: string;
  },
): WorktreeSessionManager {
  const holder = sdk as { SessionManager?: { open?: unknown } };
  const open = holder.SessionManager?.open;
  if (typeof open !== "function") {
    throw new Error("the SDK does not expose SessionManager.open");
  }
  const sessionsDir = path.resolve(input.sessionsDir);
  const sessionFile = path.resolve(input.sessionFile);
  const relative = path.relative(sessionsDir, sessionFile);
  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new WorktreeResumeError(
      `session file ${input.sessionFile} is outside ${input.sessionsDir}`,
      "worktree_resume_path",
    );
  }
  if (!fs.existsSync(sessionFile)) {
    throw new WorktreeResumeError(
      `session file ${input.sessionFile} does not exist`,
      "worktree_resume_missing",
    );
  }
  const manager = (
    open as (
      file: string,
      dir?: string,
      cwd?: string,
    ) => WorktreeSessionManager
  ).call(holder.SessionManager, sessionFile, sessionsDir, input.cwd);
  if (!manager || typeof manager !== "object") {
    throw new Error("SessionManager.open returned no manager");
  }
  const actual = manager.getSessionId?.();
  if (actual !== undefined && actual !== input.sessionId) {
    throw new WorktreeResumeError(
      `session file ${input.sessionFile} belongs to ${actual}, not ${input.sessionId}`,
      "worktree_resume_identity",
    );
  }
  return manager;
}

export interface PrepareResumedChildSessionInput {
  agentDir: string;
  rootId: string;
  cwd: string;
  nodeId: string;
  sessionFile: string;
  /**
   * Operator-authorized revival of a node released `failed`/`cancelled` (e.g.
   * the startup release). The revival is written only after the session opens,
   * and provenance is appended to the session ledger.
   */
  reviveTerminal?: boolean;
}

export interface ResumedChildSession {
  /** The node as read (still terminal until `finalize` revives it). */
  readonly node: WorktreeNodeRecord;
  readonly sessionId: string;
  readonly sessionManager: (
    sdk: unknown,
    sessionId: string,
  ) => WorktreeSessionManager;
  readonly finalize: (sessionFile?: string) => WorktreeNodeRecord;
  readonly release: (status: WorktreeTerminalStatus) => void;
}

/**
 * Prepare a handle that re-opens one persisted child session instead of
 * allocating a new node. The terminal disposition is first-wins by default:
 * `reviveTerminal` is the only way back, and it records why in the ledger.
 */
export function prepareResumedChildSession(
  input: PrepareResumedChildSessionInput,
): ResumedChildSession {
  const rootId = sanitizeWorktreeId(input.rootId);
  if (!rootId) throw new Error("invalid worktree root id");
  const cwd = validateWorktreePath(input.cwd);
  if (!cwd) throw new Error(`invalid worktree cwd: ${String(input.cwd)}`);
  const nodeId = sanitizeWorktreeId(input.nodeId);
  if (!nodeId) throw new Error("invalid worktree node id");
  const sessionFile = validateWorktreePath(input.sessionFile);
  if (!sessionFile) throw new Error("invalid session file");
  const node = readNode(input.agentDir, rootId, nodeId);
  if (!node) {
    throw new WorktreeResumeError(
      `worktree node ${nodeId} does not exist in ${rootId}`,
      "worktree_resume_missing",
    );
  }
  if (node.role === "root") {
    throw new WorktreeResumeError(
      `worktree node ${nodeId} is the root, not a child`,
      "worktree_resume_identity",
    );
  }
  const paths = worktreeStorePaths(input.agentDir, rootId);
  if (isTerminalStatus(node.status) && input.reviveTerminal !== true) {
    throw new WorktreeResumeError(
      `worktree node ${nodeId} is already ${node.status}; an operator resume must explicitly revive it`,
      "worktree_resume_terminal",
    );
  }
  let createdManager: WorktreeSessionManager | undefined;
  const sessionManager = (
    sdk: unknown,
    sessionId: string,
  ): WorktreeSessionManager => {
    const manager = openChildSessionManager(sdk, {
      cwd,
      sessionsDir: paths.sessionsDir,
      sessionId,
      sessionFile,
    });
    createdManager = manager;
    return manager;
  };
  const finalize = (file?: string): WorktreeNodeRecord => {
    const current = readNode(input.agentDir, rootId, nodeId) ?? node;
    const resolved = file ?? sessionFile;
    if (isTerminalStatus(current.status)) {
      if (input.reviveTerminal !== true) return current;
      try {
        createdManager?.appendCustomEntry?.("worktree-resume", {
          from: current.status,
          at: Date.now(),
          sessionFile: resolved,
        });
      } catch {
        /* provenance is best-effort; the status write still happens */
      }
    }
    return writeNode(input.agentDir, rootId, {
      ...current,
      status: "running",
      sessionFile: resolved,
      updatedAt: Date.now(),
    });
  };
  const release = (status: WorktreeTerminalStatus): void => {
    const current = readNode(input.agentDir, rootId, nodeId) ?? node;
    if (isTerminalStatus(current.status)) return;
    writeNode(input.agentDir, rootId, {
      ...current,
      status,
      updatedAt: Date.now(),
    });
  };
  return {
    node,
    sessionId: node.sessionId,
    sessionManager,
    finalize,
    release,
  };
}

export function setWorktreeNodeStatus(input: {
  agentDir: string;
  rootId: string;
  nodeId: string;
  status: Exclude<WorktreeNodeStatus, WorktreeTerminalStatus>;
  now?: number;
}): WorktreeNodeRecord | undefined {
  return updateWorktreeNode({
    agentDir: input.agentDir,
    rootId: input.rootId,
    nodeId: input.nodeId,
    patch: { status: input.status },
    ...(input.now === undefined ? {} : { now: input.now }),
  });
}
