/**
 * Workflow Extension — session worktree model (v2).
 *
 * This module is pure: it owns the node/record shape, bounded validation and
 * the read-only tree projection. It never touches the filesystem, a session or
 * a host. The persisted store lives in `worktree-store.ts`; the session
 * bootstrap lives in `worktree-session.ts`.
 *
 * v2 adds the Director-era roles (`planner`, `orchestrator`) and the refs the
 * Director reads (`planHash`, `verdict`, `questionId`, `milestoneRef`). The
 * record is still `rootId` + `parentNodeId`, so the tree stays depth-agnostic;
 * `WORKTREE_MAX_DEPTH` bounds the shipped topology at two levels below root.
 * A v1 record is still readable and normalizes to v2 on read.
 */

export const WORKTREE_SCHEMA_VERSION = 2 as const;
/** The previous schema. v1 records are read-only compatible and normalize to v2. */
export const WORKTREE_SCHEMA_VERSION_V1 = 1 as const;
/** Shipped topology: root -> planner/orchestrator -> reviewer/builder. */
export const WORKTREE_MAX_DEPTH = 2 as const;

/** Bounds shared by the store, the view and the tests. */
export const WORKTREE_LIMITS = {
  maxIdChars: 96,
  maxTitleChars: 120,
  maxTaskChars: 2_000,
  maxCwdChars: 400,
  maxPathChars: 1_000,
  maxTreeRows: 40,
  maxWidgetLines: 10,
  maxActivityToolChars: 80,
  maxActivityStepChars: 200,
  maxActivityModelChars: 200,
  maxActivityRecentLines: 20,
  maxActivityRecentChars: 240,
  maxRefChars: 200,
  maxFailureKindChars: 60,
  maxFailureReasonChars: 400,
} as const;

export type WorktreeRole =
  | "root"
  | "reviewer"
  | "builder"
  | "planner"
  | "orchestrator"
  | "researcher";

export type WorktreeNodeStatus =
  | "starting"
  | "running"
  | "paused"
  | "waiting"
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
  "planner",
  "orchestrator",
  "researcher",
];

/**
 * Which child role each parent may own. Kept explicit so a prepare call can
 * refuse a reviewer under a builder (or a builder under the Director root)
 * before any store write.
 */
export const WORKTREE_CHILD_ROLES: Record<WorktreeRole, readonly WorktreeRole[]> = {
  root: ["planner", "orchestrator", "reviewer", "builder", "researcher"],
  planner: ["reviewer"],
  orchestrator: ["builder"],
  reviewer: [],
  builder: [],
  researcher: [],
};

export const WORKTREE_STATUSES: readonly WorktreeNodeStatus[] = [
  "starting",
  "running",
  "paused",
  "waiting",
  "reported",
  "accepted",
  "failed",
  "cancelled",
];

export type WorktreeVerdict = "approved" | "rejected" | "off" | "failed";

export interface WorktreeNodeRefs {
  runId?: string;
  rowRef?: string;
  attemptId?: string;
  planPath?: string;
  round?: number;
  planHash?: string;
  verdict?: WorktreeVerdict;
  questionId?: string;
  milestoneRef?: string;
  /** Exact report revision the displayed outcome was projected from. */
  reportRevision?: number;
  /** Exact accepted revision from the native ledger, when accepted. */
  acceptedRevision?: number;
  /** Native decision provenance label. */
  decisionKind?: "parent_review" | "human_exception";
  /** Host authorization decision id for a human exception, when present. */
  decisionId?: string;
}

export interface WorktreeNodeActivity {
  tool?: string;
  step?: string;
  todos?: { done: number; total: number };
  lastAt: number;
  model?: string;
  /**
   * Bounded recent visible lines (assistant text / tool summaries). Stored
   * only after the producer sanitized them; validation here keeps the shape
   * bounded and refuses control characters so no escape sequence is persisted.
   */
  recent?: string[];
}

/**
 * Bounded failure summary the owning layer writes on its own node so an
 * ancestor can read the deepest cause even when its own model cannot run.
 * Diagnostic only: it never grants identity, status or authority.
 */
export interface WorktreeNodeFailure {
  kind: string;
  reason: string;
  at: number;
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
  failure?: WorktreeNodeFailure;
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
  planner: /^planner-[A-Za-z0-9._-]{3,}$/,
  orchestrator: /^orchestrator-[A-Za-z0-9._-]{3,}$/,
  researcher: /^researcher-[A-Za-z0-9._-]{3,}$/,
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
  for (const key of [
    "runId",
    "rowRef",
    "attemptId",
    "planHash",
    "questionId",
    "milestoneRef",
  ] as const) {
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
  for (const key of ["reportRevision", "acceptedRevision"] as const) {
    const value = optionalFinite(raw, key);
    if (raw[key] !== undefined && (value === undefined || value < 0)) {
      return fail(`invalid refs.${key}`);
    }
    if (value !== undefined) refs[key] = Math.floor(value);
  }
  if (raw.decisionKind !== undefined) {
    if (raw.decisionKind !== "parent_review" && raw.decisionKind !== "human_exception") {
      return fail("invalid refs.decisionKind");
    }
    refs.decisionKind = raw.decisionKind;
  }
  const decisionId = optionalText(raw, "decisionId", WORKTREE_LIMITS.maxRefChars);
  if (raw.decisionId !== undefined && decisionId === undefined) {
    return fail("invalid refs.decisionId");
  }
  if (decisionId !== undefined) refs.decisionId = decisionId;
  if (raw.verdict !== undefined) {
    if (
      raw.verdict !== "approved" &&
      raw.verdict !== "rejected" &&
      raw.verdict !== "off" &&
      raw.verdict !== "failed"
    ) {
      return fail("invalid refs.verdict");
    }
    refs.verdict = raw.verdict;
  }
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
  if (raw.recent !== undefined) {
    if (
      !Array.isArray(raw.recent) ||
      raw.recent.length > WORKTREE_LIMITS.maxActivityRecentLines
    ) {
      return fail("invalid activity.recent");
    }
    const recent: string[] = [];
    for (const entry of raw.recent) {
      if (typeof entry !== "string") return fail("invalid activity.recent");
      const line = entry.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
      if (!line || line.length > WORKTREE_LIMITS.maxActivityRecentChars) {
        return fail("invalid activity.recent");
      }
      // Untrusted control sequences never reach the persisted record.
      if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(line)) {
        return fail("invalid activity.recent");
      }
      recent.push(line);
    }
    if (recent.length > 0) activity.recent = recent;
  }
  return { ok: true, value: activity };
}

function validateFailure(
  raw: unknown,
): WorktreeValidation<WorktreeNodeFailure | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isRecord(raw)) return fail("failure must be an object");
  const kind = optionalText(raw, "kind", WORKTREE_LIMITS.maxFailureKindChars);
  if (raw.kind !== undefined && kind === undefined) return fail("invalid failure.kind");
  const reason = optionalText(raw, "reason", WORKTREE_LIMITS.maxFailureReasonChars);
  if (raw.reason !== undefined && reason === undefined) {
    return fail("invalid failure.reason");
  }
  const at = optionalFinite(raw, "at");
  if (raw.at !== undefined && at === undefined) return fail("invalid failure.at");
  // Diagnostic only: a malformed summary is dropped, never made fatal to the
  // node's identity/status (which are validated separately and strictly).
  if (kind === undefined || reason === undefined) return { ok: true, value: undefined };
  return { ok: true, value: { kind, reason, at: at ?? 0 } };
}

/**
 * Validate one persisted node record. A malformed record is rejected as a
 * whole: a partial record must never grant a worktree identity.
 */
export function validateNodeRecord(raw: unknown): WorktreeValidation<WorktreeNodeRecord> {
  if (!isRecord(raw)) return fail("node record must be an object");
  const rawVersion = raw.version;
  if (
    rawVersion !== WORKTREE_SCHEMA_VERSION &&
    rawVersion !== WORKTREE_SCHEMA_VERSION_V1
  ) {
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
  if (
    rawVersion === WORKTREE_SCHEMA_VERSION_V1 &&
    (typedRole === "planner" ||
      typedRole === "orchestrator" ||
      typedRole === "researcher")
  ) {
    return fail(`v1 node record cannot carry role ${typedRole}`);
  }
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
  const failure = validateFailure(raw.failure);
  if (!failure.ok) return failure;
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
      ...(failure.value === undefined ? {} : { failure: failure.value }),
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

/** A recoverable provider wait is neither terminal nor a busy/live clock. */
export function isRecoverableWaitStatus(status: WorktreeNodeStatus): boolean {
  return status === "waiting";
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
    case "waiting":
      return "◍";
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
  /**
   * Row budget. The default is the compact widget budget
   * (`WORKTREE_LIMITS.maxTreeRows`); pass `Number.POSITIVE_INFINITY` for the
   * complete logical tree used by the interactive overlay.
   */
  maxRows?: number;
}

function byIdMap(nodes: readonly WorktreeNodeRecord[]): Map<string, WorktreeNodeRecord> {
  const map = new Map<string, WorktreeNodeRecord>();
  for (const node of nodes) map.set(node.nodeId, node);
  return map;
}

/**
 * Distance from the root (root = 0). An unknown node, an orphan or a cycle
 * returns the depth reached before the walk stopped; callers that must refuse
 * a depth use `WORKTREE_MAX_DEPTH` together with a known node id.
 */
export function depthOf(
  nodes: readonly WorktreeNodeRecord[],
  node: WorktreeNodeRecord | string,
): number {
  const byId = byIdMap(nodes);
  let current = typeof node === "string" ? byId.get(node) : node;
  if (!current) return 0;
  let depth = 0;
  const seen = new Set<string>();
  while (current.parentNodeId) {
    if (seen.has(current.nodeId)) break;
    seen.add(current.nodeId);
    const parent = byId.get(current.parentNodeId);
    if (!parent) break;
    depth += 1;
    current = parent;
    if (depth > nodes.length) break;
  }
  return depth;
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

  const requested = options.maxRows ?? WORKTREE_LIMITS.maxTreeRows;
  const maxRows =
    requested === Number.POSITIVE_INFINITY
      ? selected.length
      : !Number.isFinite(requested)
        ? WORKTREE_LIMITS.maxTreeRows
        : Math.max(1, Math.trunc(requested));
  const rows =
    maxRows >= selected.length ? selected : selected.slice(0, maxRows);
  return {
    rows,
    total: selected.length,
    hidden: Math.max(0, selected.length - rows.length),
    ...(root === undefined ? {} : { root }),
  };
}
