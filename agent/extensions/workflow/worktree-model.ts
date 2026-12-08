/**
 * Workflow Extension — session worktree model (v1).
 *
 * This module is pure: it owns the node/record shape, bounded validation and
 * the read-only tree projection. It never touches the filesystem, a session or
 * a host. The persisted store lives in `worktree-store.ts`; the session
 * bootstrap lives in `worktree-session.ts`.
 *
 * v1 ships only the two consumers that already exist:
 *   root (the interactive session) -> reviewer (Review Mode)
 *                                   -> builder  (Orchestrator Build child)
 *
 * The record carries `rootId`/`parentNodeId`, so a future Director can add
 * deeper roles without a schema change. No spawn/capability/budget policy is
 * defined here: there is no shipped caller for recursion yet.
 */

export const WORKTREE_SCHEMA_VERSION = 1 as const;

/** Bounds shared by the store, the view and the tests. */
export const WORKTREE_LIMITS = {
  maxIdChars: 96,
  maxTitleChars: 120,
  maxTaskChars: 2_000,
  maxCwdChars: 400,
  maxPathChars: 1_000,
  maxTreeRows: 40,
  maxWidgetLines: 3,
  maxActivityToolChars: 80,
  maxActivityStepChars: 200,
  maxActivityModelChars: 200,
  maxRefChars: 200,
} as const;

export type WorktreeRole = "root" | "reviewer" | "builder";

export type WorktreeNodeStatus =
  | "starting"
  | "running"
  | "paused"
  | "reported"
  | "accepted"
  | "failed"
  | "cancelled";

/** Terminal statuses are written by `worktree-session.release` only. */
export type WorktreeTerminalStatus = "accepted" | "failed" | "cancelled";

export const WORKTREE_ROLES: readonly WorktreeRole[] = [
  "root",
  "reviewer",
  "builder",
];

export const WORKTREE_STATUSES: readonly WorktreeNodeStatus[] = [
  "starting",
  "running",
  "paused",
  "reported",
  "accepted",
  "failed",
  "cancelled",
];

export interface WorktreeNodeRefs {
  runId?: string;
  rowRef?: string;
  attemptId?: string;
  planPath?: string;
  round?: number;
}

export interface WorktreeNodeActivity {
  tool?: string;
  step?: string;
  todos?: { done: number; total: number };
  lastAt: number;
  model?: string;
}

export interface WorktreeNodeRecord {
  version: typeof WORKTREE_SCHEMA_VERSION;
  rootId: string;
  /** `"root"` or `"<role>-<6hex>"`. */
  nodeId: string;
  parentNodeId?: string;
  role: WorktreeRole;
  title: string;
  /** Bounded, single-line task summary (newlines/tabs are normalized). */
  task: string;
  cwd: string;
  sessionId: string;
  sessionFile?: string;
  parentSessionFile?: string;
  status: WorktreeNodeStatus;
  activity?: WorktreeNodeActivity;
  refs?: WorktreeNodeRefs;
  createdAt: number;
  updatedAt: number;
}

export type WorktreeValidation<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

const CONTROL = /[\u0000-\u001f\u007f]/;
const SAFE_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const ROLE_PREFIX: Record<Exclude<WorktreeRole, "root">, RegExp> = {
  reviewer: /^reviewer-[A-Za-z0-9._-]{3,}$/,
  builder: /^builder-[A-Za-z0-9._-]{3,}$/,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function fail<T>(error: string): WorktreeValidation<T> {
  return { ok: false, error };
}

/**
 * A session id / node id / root id. The same alphabet the SDK accepts
 * (`[A-Za-z0-9._-]`, starting and ending alphanumeric) with the plan's bound.
 */
export function sanitizeWorktreeId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > WORKTREE_LIMITS.maxIdChars) {
    return undefined;
  }
  if (!SAFE_ID.test(trimmed)) return undefined;
  return trimmed;
}

/** Collapse whitespace so a task summary is one bounded line. */
export function normalizeWorktreeText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\t\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();
  if (text.length === 0 || text.length > max) return undefined;
  if (CONTROL.test(text)) return undefined;
  return text;
}

/** An absolute path, bounded and free of control characters. */
export function validateWorktreePath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > WORKTREE_LIMITS.maxPathChars) {
    return undefined;
  }
  if (CONTROL.test(trimmed)) return undefined;
  return /^[A-Za-z]:[\\/]|^\//.test(trimmed) ? trimmed : undefined;
}

function optionalText(
  raw: Record<string, unknown>,
  key: string,
  max: number,
): string | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) return undefined;
  if (CONTROL.test(trimmed)) return undefined;
  return trimmed;
}

function optionalFinite(raw: Record<string, unknown>, key: string): number | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function validateRefs(raw: unknown): WorktreeValidation<WorktreeNodeRefs | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isRecord(raw)) return fail("refs must be an object");
  const refs: WorktreeNodeRefs = {};
  for (const key of ["runId", "rowRef", "attemptId"] as const) {
    const value = optionalText(raw, key, WORKTREE_LIMITS.maxRefChars);
    if (raw[key] !== undefined && value === undefined) return fail(`invalid refs.${key}`);
    if (value !== undefined) refs[key] = value;
  }
  const planPath = optionalText(raw, "planPath", WORKTREE_LIMITS.maxPathChars);
  if (raw.planPath !== undefined && planPath === undefined) return fail("invalid refs.planPath");
  if (planPath !== undefined) refs.planPath = planPath;
  const round = optionalFinite(raw, "round");
  if (raw.round !== undefined && (round === undefined || round < 1)) {
    return fail("invalid refs.round");
  }
  if (round !== undefined) refs.round = Math.floor(round);
  return { ok: true, value: Object.keys(refs).length > 0 ? refs : undefined };
}

function validateActivity(
  raw: unknown,
): WorktreeValidation<WorktreeNodeActivity | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isRecord(raw)) return fail("activity must be an object");
  const activity: WorktreeNodeActivity = {
    lastAt: optionalFinite(raw, "lastAt") ?? 0,
  };
  const tool = optionalText(raw, "tool", WORKTREE_LIMITS.maxActivityToolChars);
  if (raw.tool !== undefined && tool === undefined) return fail("invalid activity.tool");
  if (tool !== undefined) activity.tool = tool;
  const step = optionalText(raw, "step", WORKTREE_LIMITS.maxActivityStepChars);
  if (raw.step !== undefined && step === undefined) return fail("invalid activity.step");
  if (step !== undefined) activity.step = step;
  const model = optionalText(raw, "model", WORKTREE_LIMITS.maxActivityModelChars);
  if (raw.model !== undefined && model === undefined) return fail("invalid activity.model");
  if (model !== undefined) activity.model = model;
  if (raw.todos !== undefined) {
    if (!isRecord(raw.todos)) return fail("invalid activity.todos");
    const done = raw.todos.done;
    const total = raw.todos.total;
    if (
      typeof done !== "number" ||
      typeof total !== "number" ||
      !Number.isFinite(done) ||
      !Number.isFinite(total) ||
      done < 0 ||
      total < 0 ||
      done > total
    ) {
      return fail("invalid activity.todos");
    }
    activity.todos = { done: Math.floor(done), total: Math.floor(total) };
  }
  return { ok: true, value: activity };
}

/**
 * Validate one persisted node record. A malformed record is rejected as a
 * whole: a partial record must never grant a worktree identity.
 */
export function validateNodeRecord(raw: unknown): WorktreeValidation<WorktreeNodeRecord> {
  if (!isRecord(raw)) return fail("node record must be an object");
  if (raw.version !== WORKTREE_SCHEMA_VERSION) {
    return fail(`unsupported node record version ${String(raw.version)}`);
  }
  const rootId = sanitizeWorktreeId(raw.rootId);
  if (!rootId) return fail("invalid rootId");
  const nodeId = sanitizeWorktreeId(raw.nodeId);
  if (!nodeId) return fail("invalid nodeId");
  const role = raw.role;
  if (typeof role !== "string" || !(WORKTREE_ROLES as readonly string[]).includes(role)) {
    return fail("invalid role");
  }
  const typedRole = role as WorktreeRole;
  const parentNodeId =
    raw.parentNodeId === undefined ? undefined : sanitizeWorktreeId(raw.parentNodeId);
  if (raw.parentNodeId !== undefined && !parentNodeId) return fail("invalid parentNodeId");
  if (typedRole === "root") {
    if (nodeId !== "root") return fail("root nodeId must be \"root\"");
    if (parentNodeId !== undefined) return fail("root node must not have a parent");
  } else {
    if (!parentNodeId) return fail(`${typedRole} node requires parentNodeId`);
    if (!ROLE_PREFIX[typedRole].test(nodeId)) {
      return fail(`invalid ${typedRole} node id`);
    }
  }
  const title = normalizeWorktreeText(raw.title, WORKTREE_LIMITS.maxTitleChars);
  if (!title) return fail("invalid title");
  const task = normalizeWorktreeText(raw.task, WORKTREE_LIMITS.maxTaskChars);
  if (!task) return fail("invalid task");
  const cwd = validateWorktreePath(raw.cwd);
  if (!cwd) return fail("invalid cwd");
  const sessionId = sanitizeWorktreeId(raw.sessionId);
  if (!sessionId) return fail("invalid sessionId");
  const sessionFile =
    raw.sessionFile === undefined ? undefined : validateWorktreePath(raw.sessionFile);
  if (raw.sessionFile !== undefined && !sessionFile) return fail("invalid sessionFile");
  const parentSessionFile =
    raw.parentSessionFile === undefined
      ? undefined
      : validateWorktreePath(raw.parentSessionFile);
  if (raw.parentSessionFile !== undefined && !parentSessionFile) {
    return fail("invalid parentSessionFile");
  }
  const status = raw.status;
  if (
    typeof status !== "string" ||
    !(WORKTREE_STATUSES as readonly string[]).includes(status)
  ) {
    return fail("invalid status");
  }
  const createdAt = raw.createdAt;
  const updatedAt = raw.updatedAt;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) {
    return fail("invalid createdAt");
  }
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) {
    return fail("invalid updatedAt");
  }
  const activity = validateActivity(raw.activity);
  if (!activity.ok) return activity;
  const refs = validateRefs(raw.refs);
  if (!refs.ok) return refs;

  return {
    ok: true,
    value: {
      version: WORKTREE_SCHEMA_VERSION,
      rootId,
      nodeId,
      ...(parentNodeId === undefined ? {} : { parentNodeId }),
      role: typedRole,
      title,
      task,
      cwd,
      sessionId,
      ...(sessionFile === undefined ? {} : { sessionFile }),
      ...(parentSessionFile === undefined ? {} : { parentSessionFile }),
      status: status as WorktreeNodeStatus,
      ...(activity.value === undefined ? {} : { activity: activity.value }),
      ...(refs.value === undefined ? {} : { refs: refs.value }),
      createdAt,
      updatedAt,
    },
  };
}

/** Terminal statuses close a node; `release` is first-wins over them. */
export function isTerminalStatus(status: WorktreeNodeStatus): boolean {
  return status === "accepted" || status === "failed" || status === "cancelled";
}

/** Statuses that keep the live widget/ticker mounted. */
export function isLiveStatus(status: WorktreeNodeStatus): boolean {
  return (
    status === "starting" ||
    status === "running" ||
    status === "paused" ||
    status === "reported"
  );
}

/** A compact, terminal-safe glyph for the tree and the widget. */
export function statusGlyph(status: WorktreeNodeStatus): string {
  switch (status) {
    case "starting":
      return "◌";
    case "running":
      return "◐";
    case "paused":
      return "⏸";
    case "reported":
      return "●";
    case "accepted":
      return "✓";
    case "failed":
      return "✗";
    case "cancelled":
      return "⊘";
    default:
      return "·";
  }
}

export function roleLabel(role: WorktreeRole): string {
  return role;
}

export interface WorktreeTreeRow {
  node: WorktreeNodeRecord;
  depth: number;
}

export interface WorktreeTreeProjection {
  rows: WorktreeTreeRow[];
  total: number;
  hidden: number;
  root?: WorktreeNodeRecord;
}

export interface WorktreeTreeOptions {
  /** Include this node's ancestors and subtree; omit for the whole tree. */
  viewNodeId?: string;
  maxRows?: number;
}

function byIdMap(nodes: readonly WorktreeNodeRecord[]): Map<string, WorktreeNodeRecord> {
  const map = new Map<string, WorktreeNodeRecord>();
  for (const node of nodes) map.set(node.nodeId, node);
  return map;
}

function compareNodes(a: WorktreeNodeRecord, b: WorktreeNodeRecord): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.nodeId.localeCompare(b.nodeId);
}

/**
 * Root + descendants in stable order (root first, then depth-first by
 * createdAt/nodeId). `viewNodeId` narrows the projection to that node's
 * ancestor chain and subtree; the depths are preserved. Orphans (a missing
 * parent) are omitted from the tree but remain readable by id.
 */
export function projectWorktreeTree(
  nodes: readonly WorktreeNodeRecord[],
  options: WorktreeTreeOptions = {},
): WorktreeTreeProjection {
  const byId = byIdMap(nodes);
  const root = nodes.find((node) => node.role === "root");
  const children = new Map<string, WorktreeNodeRecord[]>();
  for (const node of nodes) {
    if (node.role === "root") continue;
    const parent = node.parentNodeId;
    if (!parent || !byId.has(parent)) continue;
    const list = children.get(parent) ?? [];
    list.push(node);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort(compareNodes);

  const full: WorktreeTreeRow[] = [];
  const walk = (node: WorktreeNodeRecord, depth: number): void => {
    full.push({ node, depth });
    for (const child of children.get(node.nodeId) ?? []) walk(child, depth + 1);
  };
  if (root) walk(root, 0);

  let selected = full;
  if (options.viewNodeId) {
    const target = byId.get(options.viewNodeId);
    if (target) {
      const keep = new Set<string>();
      let cursor: WorktreeNodeRecord | undefined = target;
      while (cursor) {
        keep.add(cursor.nodeId);
        cursor = cursor.parentNodeId ? byId.get(cursor.parentNodeId) : undefined;
      }
      const addSubtree = (node: WorktreeNodeRecord): void => {
        keep.add(node.nodeId);
        for (const child of children.get(node.nodeId) ?? []) addSubtree(child);
      };
      addSubtree(target);
      selected = full.filter((row) => keep.has(row.node.nodeId));
    }
  }

  const maxRows = Math.max(
    1,
    Math.min(
      options.maxRows ?? WORKTREE_LIMITS.maxTreeRows,
      WORKTREE_LIMITS.maxTreeRows,
    ),
  );
  const rows = selected.slice(0, maxRows);
  return {
    rows,
    total: selected.length,
    hidden: Math.max(0, selected.length - rows.length),
    ...(root === undefined ? {} : { root }),
  };
}
