/**
 * Workflow Extension — read-only session-worktree rendering.
 *
 * The widget is a 1-3 line summary of the direct children (plus one parent line
 * inside a child). `/worktree` prints the full indented tree; the renderer is
 * depth-agnostic, so a grandparent can see a grandchild from the same
 * root-scoped store. Nothing here mutates a node or offers a control: the
 * existing domain tools remain the only accept/close/continue paths.
 */

import { formatElapsed } from "./child-stats.ts";
import {
  WORKTREE_LIMITS,
  isLiveStatus,
  projectWorktreeTree,
  roleLabel,
  statusGlyph,
  type WorktreeNodeRecord,
} from "./worktree-model.ts";

export const READ_ONLY_NOTE =
  "Read-only view; control stays with the direct parent session.";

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
}

function activityText(node: WorktreeNodeRecord): string | undefined {
  const activity = node.activity;
  if (!activity) return undefined;
  const parts: string[] = [];
  if (activity.tool) parts.push(activity.tool);
  if (activity.step) parts.push(activity.step);
  if (activity.todos) parts.push(`${activity.todos.done}/${activity.todos.total}`);
  if (activity.model) parts.push(activity.model);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function elapsedText(node: WorktreeNodeRecord, now: number): string | undefined {
  const elapsed = now - node.createdAt;
  return elapsed > 0 ? formatElapsed(elapsed) : undefined;
}

export function buildWorktreeView(
  nodes: readonly WorktreeNodeRecord[],
  options: WorktreeViewOptions = {},
): WorktreeView {
  const projection = projectWorktreeTree(nodes, options);
  const now = options.now ?? Date.now();
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const viewNode = options.viewNodeId
    ? byId.get(options.viewNodeId)
    : projection.root;
  const rows: WorktreeViewRow[] = projection.rows.map((row) => ({
    node: row.node,
    depth: row.depth,
    label: row.node.nodeId,
    title: row.node.title,
    status: `${statusGlyph(row.node.status)} ${row.node.status}`,
    ...(activityText(row.node) === undefined
      ? {}
      : { activity: activityText(row.node) }),
    ...(elapsedText(row.node, now) === undefined
      ? {}
      : { elapsed: elapsedText(row.node, now) }),
  }));
  return {
    rows,
    total: projection.total,
    hidden: projection.hidden,
    ...(projection.root === undefined ? {} : { root: projection.root }),
    ...(viewNode === undefined ? {} : { viewNode }),
  };
}

/**
 * A compact always-on widget: parent line (inside a child), summary, then up to
 * the remaining line budget of direct children. `+N more` handles overflow.
 */
export function renderWorktreeWidget(view: WorktreeView): string[] {
  const focus = view.viewNode ?? view.root;
  if (!focus) return [];
  const lines: string[] = [];
  const parent = focus.parentNodeId
    ? view.rows.find((row) => row.node.nodeId === focus.parentNodeId)?.node
    : undefined;
  if (parent) {
    lines.push(`↑ ${parent.nodeId} · ${statusGlyph(parent.status)} ${parent.status}`);
  }
  const focusDepth =
    view.rows.find((row) => row.node.nodeId === focus.nodeId)?.depth ?? 0;
  const descendants = view.rows.filter((row) => row.depth > focusDepth).length;
  const live = view.rows.filter((row) => isLiveStatus(row.node.status)).length;
  lines.push(
    `worktree · ${focus.title} · ${view.total} node${view.total === 1 ? "" : "s"} · ${live} live` +
      (descendants > 0 ? ` · +${descendants} desc` : "") +
      (view.hidden > 0 ? ` · ${view.hidden} hidden` : ""),
  );
  const children = view.rows.filter(
    (row) => row.node.parentNodeId === focus.nodeId,
  );
  const remaining = Math.max(0, WORKTREE_LIMITS.maxWidgetLines - lines.length);
  const overflow = children.length > remaining;
  const visible = overflow ? Math.max(0, remaining - 1) : remaining;
  for (const child of children.slice(0, visible)) {
    lines.push(
      `  ${child.status} ${child.label}` +
        (child.activity ? ` · ${child.activity}` : "") +
        (child.elapsed ? ` · ${child.elapsed}` : ""),
    );
  }
  if (children.length > visible) {
    lines.push(`  +${children.length - visible} more`);
  }
  return lines.slice(0, WORKTREE_LIMITS.maxWidgetLines);
}

/** The full indented tree, capped by the projection (40 rows by default). */
export function renderWorktreeTree(view: WorktreeView): string[] {
  const lines = view.rows.map((row) => {
    const indent = "  ".repeat(row.depth);
    const rootTitle = row.depth === 0 && row.title ? ` · ${row.title}` : "";
    return (
      `${indent}${row.status} ${row.label}${rootTitle}` +
      (row.activity ? ` · ${row.activity}` : "") +
      (row.elapsed ? ` · ${row.elapsed}` : "")
    );
  });
  if (view.hidden > 0) lines.push(`… ${view.hidden} more`);
  lines.push(READ_ONLY_NOTE);
  return lines;
}

/** Bounded detail for `/worktree show <nodeId>`. */
export function renderWorktreeNodeDetail(node: WorktreeNodeRecord): string[] {
  const lines: string[] = [
    `${statusGlyph(node.status)} ${node.title}`,
    `${roleLabel(node.role)} · ${node.nodeId} · ${node.status}`,
    `cwd: ${node.cwd}`,
    `session: ${node.sessionId}`,
    ...(node.sessionFile === undefined ? [] : [`file: ${node.sessionFile}`]),
    ...(node.parentSessionFile === undefined
      ? []
      : [`parent session: ${node.parentSessionFile}`]),
    ...(node.refs === undefined
      ? []
      : [
          `refs: ${Object.entries(node.refs)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => `${key}=${value}`)
            .join(" · ")}`,
        ]),
    ...(activityText(node) === undefined
      ? []
      : [`activity: ${activityText(node)}`]),
    `created ${new Date(node.createdAt).toISOString()} · updated ${new Date(
      node.updatedAt,
    ).toISOString()}`,
    READ_ONLY_NOTE,
  ];
  return lines;
}
