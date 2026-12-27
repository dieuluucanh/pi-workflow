/**
 * Workflow Extension — read-only session-worktree rendering.
 *
 * One projection feeds every surface: the pinned widget, the transcript tree,
 * `/worktree status|tree|show` and the interactive overlay. The tree is
 * depth-agnostic, so a grandparent reads a grandchild from the same root-scoped
 * store. Nothing here mutates a node or offers a control: the existing domain
 * tools remain the only accept/close/continue paths.
 */

import { formatElapsed } from "./child-stats.ts";
import { isCompactLivePhase } from "./director-tree-control.ts";
import {
  WORKTREE_LIMITS,
  isLiveStatus,
  isTerminalStatus,
  projectWorktreeTree,
  roleLabel,
  statusGlyph,
  type WorktreeNodeRecord,
} from "./worktree-model.ts";

export const READ_ONLY_NOTE =
  "Read-only view; control stays with the direct parent session.";

/**
 * Bounded recent-activity preview (M06).
 *
 * The tree shows what an operator needs to understand a nested session
 * without disturbing it: a short window of recent visible lines, with tool
 * summaries sanitized. Hidden reasoning, credentials and untrusted control
 * sequences never reach the surface.
 */
export const ACTIVITY_PREVIEW_LIMITS = {
  maxLines: 20,
  maxBytes: 2_048,
  maxLineChars: 240,
} as const;

const ANSI_OR_CONTROL =
  // CSI/OSC sequences plus C0 controls other than tab.
  /(?:\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)|[\u0000-\u0008\u000b-\u001f\u007f])/g;

const SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-[REDACTED]"],
  [/\bAKIA[0-9A-Z]{12,}\b/g, "AKIA[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, "gh_[REDACTED]"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]"],
  [
    /\b(api[_-]?key|secret|token|password|passwd|authorization)\b\s*[:=]\s*("?)[^\s"',;]+\2/gi,
    "$1=[REDACTED]",
  ],
  [/\b[A-Fa-f0-9]{40,}\b/g, "[REDACTED]"],
];

/**
 * One visible line: controls stripped, secrets redacted, whitespace collapsed
 * and length bounded by whole code points (never a split surrogate pair).
 */
export function sanitizeActivityLine(
  raw: string,
  maxChars: number = ACTIVITY_PREVIEW_LIMITS.maxLineChars,
): string {
  let text = String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")[0]
    ?.replace(ANSI_OR_CONTROL, " ")
    .replace(/\t/g, " ") ?? "";
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  text = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(text);
  if (chars.length > maxChars) {
    return `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
  }
  return text;
}

export interface ActivityPreview {
  lines: string[];
  /** True when the window was cut by the line or byte ceiling. */
  truncated: boolean;
  /** How many older lines were left out. */
  omitted: number;
  bytes: number;
}

/**
 * The most recent lines that fit both ceilings. Lines are kept whole; a single
 * over-long line is shortened by code points so the byte ceiling always holds.
 */
export function boundedActivityPreview(
  lines: readonly string[],
  options: { maxLines?: number; maxBytes?: number } = {},
): ActivityPreview {
  const maxLines = Math.max(1, Math.trunc(options.maxLines ?? ACTIVITY_PREVIEW_LIMITS.maxLines));
  const maxBytes = Math.max(1, Math.trunc(options.maxBytes ?? ACTIVITY_PREVIEW_LIMITS.maxBytes));
  const sanitized = lines.map((line) => sanitizeActivityLine(line)).filter(Boolean);
  const window = sanitized.slice(-maxLines);
  const kept: string[] = [];
  let bytes = 0;
  for (let index = window.length - 1; index >= 0; index -= 1) {
    let line = window[index] as string;
    let size = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytes + size > maxBytes) {
      if (kept.length === 0) {
        // The newest line alone is over the ceiling: shorten it by code points.
        const chars = Array.from(line);
        while (
          chars.length > 1 &&
          Buffer.byteLength(chars.join(""), "utf8") + 3 > maxBytes
        ) {
          chars.pop();
        }
        line = `${chars.join("")}…`;
        size = Buffer.byteLength(line, "utf8");
        if (size <= maxBytes) {
          kept.unshift(line);
          bytes += size;
        }
      }
      break;
    }
    kept.unshift(line);
    bytes += size;
  }
  return {
    lines: kept,
    truncated: kept.length < sanitized.length,
    omitted: sanitized.length - kept.length,
    bytes,
  };
}

/**
 * How long a node's `activity.lastAt` stays "fresh". Used only as the fallback
 * active marker for nodes this session does not own; an explicit
 * `activeNodeId` always wins.
 */
export const ACTIVE_FRESHNESS_MS = 15_000;

export interface WorktreeViewProgress {
  done: number;
  total: number;
}

export interface WorktreeViewRow {
  node: WorktreeNodeRecord;
  depth: number;
  /** The node id (it already carries the role prefix). */
  label: string;
  /** The human title recorded on the node. */
  title: string;
  /** `glyph status`, e.g. `◐ running`. */
  status: string;
  activity?: string;
  elapsed?: string;
  /** The live, owned child (or the freshness fallback) for this frame. */
  active: boolean;
  progress?: WorktreeViewProgress;
  /** Rendered bar, e.g. `▓▓▓░░░░░ 3/7`. */
  progressBar?: string;
}

export interface WorktreeView {
  rows: WorktreeViewRow[];
  total: number;
  hidden: number;
  root?: WorktreeNodeRecord;
  viewNode?: WorktreeNodeRecord;
}

export interface WorktreeViewOptions {
  /** Include this node's ancestors and subtree; omit for the whole tree. */
  viewNodeId?: string;
  maxRows?: number;
  /** Deterministic elapsed in tests; defaults to `Date.now()`. */
  now?: number;
  /** The live, owned child's node id. Wins over the freshness fallback. */
  activeNodeId?: string;
  /** Render the bar with ASCII glyphs instead of blocks. */
  ascii?: boolean;
}

/** `▓▓▓░░░░░ 3/7`, width-bounded; `undefined` when there is no real total. */
export function formatWorktreeProgress(
  done: number,
  total: number,
  width = 8,
  ascii = false,
): string | undefined {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) {
    return undefined;
  }
  const safeTotal = Math.floor(total);
  const safeDone = Math.max(0, Math.min(safeTotal, Math.floor(done)));
  const cells = Math.max(1, Math.min(12, Math.floor(width)));
  const filled = Math.round((safeDone / safeTotal) * cells);
  const on = ascii ? "#" : "▓";
  const off = ascii ? "-" : "░";
  return `${on.repeat(filled)}${off.repeat(cells - filled)} ${safeDone}/${safeTotal}`;
}

// Activity is the RUNNING row/TODO state. The latest transcript line is a
// separate `recent` preview shown only in the detail, so the two never repeat
// the same information.
function activityText(node: WorktreeNodeRecord): string | undefined {
  const activity = node.activity;
  if (!activity) return undefined;
  const parts: string[] = [];
  if (activity.step) parts.push(activity.step);
  const todos = activity.todos;
  if (todos && todos.total > 0) parts.push(`${todos.done}/${todos.total} steps`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function elapsedText(node: WorktreeNodeRecord, now: number): string | undefined {
  // A terminal node's timeline is finished. A stored `reported` node is also
  // an outcome history row: its active work stopped at the last update, so its
  // elapsed time must not keep ticking while it awaits a decision/expiry.
  const end =
    isTerminalStatus(node.status) ||
    node.status === "reported" ||
    node.status === "waiting" ||
    node.status === "paused"
      ? node.updatedAt
      : now;
  const elapsed = end - node.createdAt;
  return elapsed > 0 ? formatElapsed(elapsed) : undefined;
}

function progressFor(
  node: WorktreeNodeRecord,
  ascii: boolean,
): { progress?: WorktreeViewProgress; bar?: string } {
  const todos = node.activity?.todos;
  if (!todos || todos.total <= 0) return {};
  return {
    progress: { done: todos.done, total: todos.total },
    bar: formatWorktreeProgress(todos.done, todos.total, 8, ascii),
  };
}

/**
 * Resolve the one active node.
 *
 * 1. the explicit `activeNodeId` (the live, owned child) always wins;
 * 2. otherwise the freshest live node whose `activity.lastAt` is within
 *    `ACTIVE_FRESHNESS_MS` — only meaningful for nodes this session does not
 *    own;
 * 3. a terminal node is never active.
 */
export function resolveActiveNodeId(
  nodes: readonly WorktreeNodeRecord[],
  requested: string | undefined,
  now: number,
): string | undefined {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  if (requested !== undefined) {
    const node = byId.get(requested);
    return node !== undefined && !isTerminalStatus(node.status)
      ? requested
      : undefined;
  }
  let best: string | undefined;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const node of nodes) {
    if (isTerminalStatus(node.status) || !isLiveStatus(node.status)) continue;
    // Historical `reported` children are outcomes awaiting a decision, not
    // live ownership; only an explicit owner activeNodeId can mark one active.
    if (node.status === "reported") continue;
    const at = node.activity?.lastAt ?? 0;
    if (now - at > ACTIVE_FRESHNESS_MS) continue;
    if (at > bestAt) {
      bestAt = at;
      best = node.nodeId;
    }
  }
  return best;
}

export function buildWorktreeView(
  nodes: readonly WorktreeNodeRecord[],
  options: WorktreeViewOptions = {},
): WorktreeView {
  const projection = projectWorktreeTree(nodes, options);
  const now = options.now ?? Date.now();
  const ascii = options.ascii === true;
  const activeNodeId = resolveActiveNodeId(
    nodes,
    options.activeNodeId,
    now,
  );
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const viewNode = options.viewNodeId
    ? byId.get(options.viewNodeId)
    : projection.root;
  const rows: WorktreeViewRow[] = projection.rows.map((row) => {
    const { progress, bar } = progressFor(row.node, ascii);
    const activity = activityText(row.node);
    const elapsed = elapsedText(row.node, now);
    return {
      node: row.node,
      depth: row.depth,
      label: row.node.nodeId,
      title: row.node.title,
      status: `${statusGlyph(row.node.status)} ${row.node.status}`,
      ...(activity === undefined ? {} : { activity }),
      ...(elapsed === undefined ? {} : { elapsed }),
      active: row.node.nodeId === activeNodeId,
      ...(progress === undefined ? {} : { progress }),
      ...(bar === undefined ? {} : { progressBar: bar }),
    };
  });
  return {
    rows,
    total: projection.total,
    hidden: projection.hidden,
    ...(projection.root === undefined ? {} : { root: projection.root }),
    ...(viewNode === undefined ? {} : { viewNode }),
  };
}

/** `◐ [wt] root · ▓▓░░░░░░ 2/7 · 1 live` — the root node is the only source. */
export function renderWorktreeHeader(view: WorktreeView): string | undefined {
  const root = view.root;
  if (!root) return undefined;
  const todos = root.activity?.todos;
  const bar =
    todos === undefined
      ? undefined
      : formatWorktreeProgress(todos.done, todos.total, 8);
  const live = view.rows.filter((row) => isLiveStatus(row.node.status)).length;
  return [
    `${statusGlyph(root.status)} ${root.title}`,
    ...(bar === undefined ? [] : [bar]),
    `${live} live`,
    ...(view.hidden > 0 ? [`+${view.hidden} more`] : []),
  ].join(" · ");
}

function rowLine(row: WorktreeViewRow): string {
  const indent = "  ".repeat(row.depth);
  const dot = row.active ? "● " : "";
  const rootTitle = row.depth === 0 && row.title ? ` · ${row.title}` : "";
  return (
    `${indent}${dot}${row.status} ${row.label}${rootTitle}` +
    (row.progressBar ? ` · ${row.progressBar}` : "") +
    (row.activity ? ` · ${row.activity}` : "") +
    (row.elapsed ? ` · ${row.elapsed}` : "")
  );
}

/** A live node the owner published (see the nested-run port). */
export interface CompactRuntimeNode {
  key: string;
  role: string;
  phase: string;
  active: boolean;
  paused?: boolean;
  depth: number;
  parentKey?: string;
  sessionId?: string;
  nodeId?: string;
}

export interface CompactWorktreeInput {
  view: WorktreeView;
  /** Owner-published runtime nodes; absent means "store only". */
  runtime?: readonly CompactRuntimeNode[];
  /** This instance's current direct child: kept even at an idle boundary. */
  keepNodeId?: string;
  maxRows?: number;
}

export interface CompactWorktreeResult {
  rows: WorktreeViewRow[];
  /** Rows omitted by the budget or because they are historical. */
  hidden: number;
  /** Live rows in the compact selection. */
  live: number;
}

/**
 * The compact projection every surface shares: the root, this instance's
 * current direct child, and only live nested sessions. Historical/terminal
 * nested rows are excluded and remain in the full tree/expanded overlay.
 *
 * Composition happens BEFORE the display cap, so a live row can never be
 * pushed out by history filling the budget. A child instance whose runtime
 * tree is empty also keeps its non-root view row, so its panel never collapses
 * to the root alone.
 */
export function buildCompactWorktreeRows(
  input: CompactWorktreeInput,
): CompactWorktreeResult {
  const runtimeNodes = input.runtime ?? [];
  const runtime = new Map<string, CompactRuntimeNode>();
  for (const node of runtimeNodes) {
    runtime.set(node.key, node);
    if (node.sessionId !== undefined) runtime.set(node.sessionId, node);
    if (node.nodeId !== undefined) runtime.set(node.nodeId, node);
  }
  const runtimeEmpty = runtimeNodes.length === 0;
  const rootId = input.view.root?.nodeId;
  const viewNodeId = input.view.viewNode?.nodeId;
  const keepViewNode =
    runtimeEmpty &&
    viewNodeId !== undefined &&
    viewNodeId !== rootId;
  const kept: WorktreeViewRow[] = [];
  let hidden = 0;
  let live = 0;
  for (const row of input.view.rows) {
    const node =
      runtime.get(row.node.nodeId) ?? runtime.get(row.node.sessionId);
    const isRoot = row.node.role === "root" || row.depth === 0;
    const keep =
      isRoot ||
      row.node.nodeId === input.keepNodeId ||
      (keepViewNode && row.node.nodeId === viewNodeId) ||
      (node !== undefined && isCompactLivePhase(node.phase));
    if (!keep) {
      hidden += 1;
      continue;
    }
    kept.push(row);
    if (!isRoot && (node?.active === true || node?.phase === "paused")) {
      live += 1;
    }
  }
  const budget = Math.max(
    2,
    Math.trunc(input.maxRows ?? WORKTREE_LIMITS.maxWidgetLines),
  );
  if (kept.length <= budget) {
    return { rows: kept, hidden: hidden + input.view.hidden, live };
  }
  return {
    rows: kept.slice(0, budget),
    hidden: hidden + input.view.hidden + (kept.length - budget),
    live,
  };
}

/**
 * The pinned widget: one header line plus either the full indented tree (idle)
 * or the active node's ancestor path (compact, while a child is live).
 */
export function renderWorktreeWidget(
  view: WorktreeView,
  compact?: CompactWorktreeResult,
): string[] {
  const header = renderWorktreeHeader(view);
  if (header === undefined) return [];
  const budget = WORKTREE_LIMITS.maxWidgetLines;
  // A runtime-aware compact projection wins: root + direct + live nested,
  // with history excluded before the cap. It never hides its own resume target.
  if (compact !== undefined) {
    const lines = [header, ...compact.rows.map(rowLine)];
    if (compact.hidden > 0) lines.push(`… ${compact.hidden} more`);
    if (lines.length <= budget) return lines;
    const shown = Math.max(0, budget - 2);
    return [
      header,
      ...compact.rows.slice(0, shown).map(rowLine),
      `… ${compact.hidden + (compact.rows.length - shown)} more`,
    ];
  }
  const active = view.rows.find((row) => row.active);
  const live = view.rows.some((row) => isLiveStatus(row.node.status));
  if (live && active !== undefined) {
    const byId = new Map(view.rows.map((row) => [row.node.nodeId, row]));
    const path: WorktreeViewRow[] = [];
    let cursor: WorktreeViewRow | undefined = active;
    const seen = new Set<string>();
    while (cursor !== undefined && !seen.has(cursor.node.nodeId)) {
      seen.add(cursor.node.nodeId);
      path.unshift(cursor);
      cursor = cursor.node.parentNodeId
        ? byId.get(cursor.node.parentNodeId)
        : undefined;
    }
    return [header, ...path.slice(-3).map(rowLine)].slice(0, 4);
  }
  const lines = [header, ...view.rows.map(rowLine)];
  if (view.hidden > 0) lines.push(`… ${view.hidden} more`);
  if (lines.length <= budget) return lines;
  const shown = Math.max(0, budget - 2);
  return [
    header,
    ...view.rows.slice(0, shown).map(rowLine),
    `… ${view.rows.length - shown} more`,
  ];
}

/**
 * `/worktree status`: the same header plus the active path when a child is
 * live, otherwise the full tree (never a one-shot plain-text dump).
 */
export function renderWorktreeStatus(view: WorktreeView): string[] {
  const header = renderWorktreeHeader(view);
  if (header === undefined) return [];
  const active = view.rows.find((row) => row.active);
  const live = view.rows.some((row) => isLiveStatus(row.node.status));
  if (!live || active === undefined) {
    return [header, ...view.rows.map(rowLine), READ_ONLY_NOTE];
  }
  const byId = new Map(view.rows.map((row) => [row.node.nodeId, row]));
  const path: WorktreeViewRow[] = [];
  let cursor: WorktreeViewRow | undefined = active;
  const seen = new Set<string>();
  while (cursor !== undefined && !seen.has(cursor.node.nodeId)) {
    seen.add(cursor.node.nodeId);
    path.unshift(cursor);
    cursor = cursor.node.parentNodeId
      ? byId.get(cursor.node.parentNodeId)
      : undefined;
  }
  return [header, ...path.map(rowLine), READ_ONLY_NOTE];
}

/** What the run-summary fallback line needs from the Director run. */
export interface WorktreeRunSummaryInput {
  phase: string;
  settled: number;
  total: number;
  currentRef?: string;
  childPhase?: string;
  /** Derived: a durable failed row with no live child. */
  blocked?: boolean;
  /** The exact operator verb, e.g. `/director retry`. */
  nextAction?: string;
}

/**
 * One plain line used when there is no node store to render (the worktree is
 * explicitly disabled): `◐ director · 2/7 accepted · milestone 3 · child running`.
 */
export function renderWorktreeRunSummary(
  input: WorktreeRunSummaryInput,
): string {
  const parts = [
    `◐ director · ${input.settled}/${input.total} settled`,
    ...(input.currentRef === undefined
      ? []
      : [`milestone ${input.currentRef}`]),
    ...(input.childPhase === undefined
      ? []
      : [`child ${input.childPhase}`]),
    `phase ${input.blocked ? "interrupted" : input.phase}`,
    ...(input.blocked && input.nextAction ? [input.nextAction] : []),
  ];
  return parts.join(" · ");
}

/** Rendered tree rows without the note (shared by the overlay). */
export function renderWorktreeRows(view: WorktreeView): string[] {
  return view.rows.map(rowLine);
}

/** The full indented tree for the transcript, capped by the projection. */
export function renderWorktreeTree(view: WorktreeView): string[] {
  const lines = view.rows.map(rowLine);
  if (view.hidden > 0) lines.push(`… ${view.hidden} more`);
  lines.push(READ_ONLY_NOTE);
  return lines;
}

/** Bounded detail for `/worktree show <nodeId>`. */
export function renderWorktreeNodeDetail(
  node: WorktreeNodeRecord,
  options: { ascii?: boolean } = {},
): string[] {
  const todos = node.activity?.todos;
  const bar =
    todos === undefined
      ? undefined
      : formatWorktreeProgress(todos.done, todos.total, 8, options.ascii === true);
  const lines: string[] = [
    `${statusGlyph(node.status)} ${node.title}`,
    `${roleLabel(node.role)} · ${node.nodeId} · ${node.status}`,
    `cwd: ${node.cwd}`,
    `session: ${node.sessionId}`,
    ...(node.sessionFile === undefined ? [] : [`file: ${node.sessionFile}`]),
    ...(node.parentSessionFile === undefined
      ? []
      : [`parent session: ${node.parentSessionFile}`]),
    ...(bar === undefined ? [] : [`progress: ${bar}`]),
    ...(node.refs === undefined
      ? []
      : [
          `refs: ${Object.entries(node.refs)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => `${key}=${value}`)
            .join(" · ")}`,
        ]),
    ...(node.activity?.step === undefined
      ? []
      : [`running: ${node.activity.step}`]),
    ...(node.activity?.tool === undefined && node.activity?.model === undefined
      ? []
      : [
          `last action: ${[node.activity?.tool, node.activity?.model]
            .filter(Boolean)
            .join(" · ")}`,
        ]),
    ...(node.activity?.recent === undefined
      ? []
      : (() => {
          const preview = boundedActivityPreview(node.activity.recent);
          return [
            `recent transcript line${preview.truncated ? ` (${preview.omitted} older omitted)` : ""}:`,
            ...preview.lines.map((line) => `  ${line}`),
          ];
        })()),
    `created ${new Date(node.createdAt).toISOString()} · updated ${new Date(
      node.updatedAt,
    ).toISOString()}`,
    READ_ONLY_NOTE,
  ];
  return lines;
}
