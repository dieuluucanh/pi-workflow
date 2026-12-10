/**
 * Workflow Extension — `/worktree` overlay component.
 *
 * The overlay is a VIEW over two authorities that never merge:
 *   - the persisted node store (history: titles, ids, last known status), and
 *   - the owner-published runtime topology + the pause scope ledger (what is
 *     actually live, and which pause owns it).
 *
 * Every key resolves through `resolveTreeAction` — the same matrix `/director`
 * uses — so the overlay can never invent a permission. Effects are serialized
 * behind one queue and revalidate the selected node id after any await, so a
 * refresh/close during a confirm cannot retarget the action.
 *
 * Rendering is pure: callers pass a cached snapshot and the width. The panel
 * background is painted per cell (the SDK has no backdrop option), so the
 * overlay is visibly distinct without recoloring the terminal.
 */

import type { WorktreeView, WorktreeViewRow } from "./worktree-view.ts";
import {
  availableTreeActions,
  nodeHeldBy,
  resolveTreeAction,
  scopeLabelsFor,
  type TreeControlAction,
  type TreeControlState,
  type TreeRowKind,
} from "./director-tree-control.ts";
import type { NestedRunRole } from "./director-nested-run-port.ts";

/** One selectable overlay row. */
export interface OverlayRow {
  /** Stable identity: the node id (never the row index). */
  id: string;
  label: string;
  title?: string;
  depth: number;
  status: string;
  kind: TreeRowKind;
  role?: NestedRunRole;
  phase?: string;
  active: boolean;
  paused: boolean;
  /** The pause scopes that hold this row (display-only). */
  heldBy: string[];
  /** True when the selected row is a coordinator this session owns. */
  coordinator: boolean;
  /** True when the session is still settling a pause. */
  settling: boolean;
}

export interface OverlayRuntimeNode {
  key: string;
  role: NestedRunRole;
  phase: string;
  active: boolean;
  paused?: boolean;
  depth: number;
}

export interface OverlayInput {
  view: WorktreeView;
  /** Owner-published nodes, including descendants missing from the store. */
  runtime: readonly OverlayRuntimeNode[];
  /** The memory-only pause ledger. */
  control: TreeControlState;
  /** This session's direct child id, when it owns one. */
  ownedNodeIds?: readonly string[];
  /** Roles this session may act on. */
  ownedRoles?: readonly NestedRunRole[];
}

function runtimeKind(
  node: OverlayRuntimeNode | undefined,
  stored: WorktreeViewRow | undefined,
  owned: ReadonlySet<string>,
): TreeRowKind {
  if (!node) {
    return stored ? "historical" : "foreign";
  }
  if (owned.has(node.key)) {
    return node.depth === 0 ? "direct" : "nested";
  }
  return "foreign";
}

/**
 * Compose the rows. Runtime nodes that are live and missing from the store are
 * appended under their parent so a nested pause/resume target is always
 * reachable; historical store rows stay visible but are historical.
 */
export function buildOverlayRows(input: OverlayInput): OverlayRow[] {
  const owned = new Set(input.ownedNodeIds ?? []);
  const ownedRoles = new Set(input.ownedRoles ?? []);
  const runtimeByKey = new Map(input.runtime.map((node) => [node.key, node]));
  const rows: OverlayRow[] = [];
  const seen = new Set<string>();

  const push = (
    id: string,
    kind: TreeRowKind,
    stored: WorktreeViewRow | undefined,
    node: OverlayRuntimeNode | undefined,
    depth: number,
  ): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const phase = node?.phase ?? stored?.node.status;
    const paused =
      node?.paused === true || phase === "paused" || phase === "pausing";
    rows.push({
      id,
      label: stored?.label ?? id,
      ...(stored?.title ? { title: stored.title } : {}),
      depth: stored?.depth ?? depth,
      status: stored?.status ?? (phase ? `${phase}` : "unknown"),
      kind,
      ...(node?.role ? { role: node.role } : {}),
      ...(phase ? { phase } : {}),
      active: node?.active === true,
      paused,
      heldBy: scopeLabelsFor(input.control, id),
      coordinator:
        node !== undefined &&
        (node.role === "planner" || node.role === "orchestrator"),
      settling: phase === "pausing" || phase === "settling",
    });
  };

  for (const row of input.view.rows) {
    const id = row.node.nodeId;
    const node = runtimeByKey.get(id);
    const kind = runtimeKind(node, row, owned);
    push(id, kind, row, node, row.depth);
  }
  // Live runtime nodes with no store row (Worktree recording off/unavailable).
  for (const node of input.runtime) {
    if (seen.has(node.key)) continue;
    const owner = owned.has(node.key) || ownedRoles.has(node.role);
    push(
      node.key,
      owner ? (node.depth === 0 ? "direct" : "nested") : "foreign",
      undefined,
      node,
      node.depth,
    );
  }
  return rows;
}

export type OverlayKeyAction =
  | "up"
  | "down"
  | "toggle"
  | "pause"
  | "resume"
  | "abort"
  | "steer"
  | "close";

/** The key table. Pure so the mapping is testable without a TUI. */
export function overlayKeyAction(
  data: string,
  opts: { collapsed: boolean } = { collapsed: false },
): OverlayKeyAction | undefined {
  if (data === "\u001b" || data === "\u001b[27~") return "close";
  if (data === "\u001b[A" || data === "k") return "up";
  if (data === "\u001b[B" || data === "j") return "down";
  if (data === "e") return "toggle";
  if (data === "p") return "pause";
  if (data === "r") return "resume";
  if (data === "a") return "abort";
  if (data === "s") return "steer";
  void opts;
  return undefined;
}

export interface OverlayDecision {
  ok: boolean;
  /** The row id the decision applies to. */
  id: string;
  action: TreeControlAction;
  reason: string;
  scope?: "global" | "subtree" | "leaf";
}

/** Resolve a key against the selected row through the shared matrix. */
export function resolveOverlayAction(
  action: Exclude<OverlayKeyAction, "up" | "down" | "toggle" | "close">,
  row: OverlayRow,
  control: TreeControlState,
): OverlayDecision {
  const enclosing = nodeHeldBy(control, row.id);
  // A global pause always encloses a nested row. A subtree pause encloses its
  // descendants, but its own anchor is the exact scope that may resume.
  const enclosingHold =
    enclosing !== undefined &&
    (enclosing.kind === "global" ||
      (enclosing.kind === "subtree" && enclosing.anchor !== row.id));
  const decision = resolveTreeAction({
    action,
    rowKind: row.kind,
    ...(row.phase === undefined ? {} : { phase: row.phase }),
    coordinator: row.coordinator,
    independentHold: row.heldBy.length > 0,
    enclosingHold,
    settling: row.settling,
  });
  return {
    ok: decision.ok,
    id: row.id,
    action,
    reason: decision.reason,
    ...(decision.ok && decision.scope ? { scope: decision.scope } : {}),
  };
}

/** Keys the selected row currently accepts, for the hint line. */
export function hintFor(row: OverlayRow, control: TreeControlState): string {
  const enclosing = nodeHeldBy(control, row.id);
  const actions = availableTreeActions({
    rowKind: row.kind,
    ...(row.phase === undefined ? {} : { phase: row.phase }),
    coordinator: row.coordinator,
    independentHold: row.heldBy.length > 0,
    enclosingHold:
      enclosing !== undefined &&
      (enclosing.kind === "global" ||
        (enclosing.kind === "subtree" && enclosing.anchor !== row.id)),
    settling: row.settling,
  });
  if (actions.length === 0) return "no actions for this row";
  return actions
    .map((action) =>
      action === "pause"
        ? "p pause"
        : action === "resume"
          ? "r resume"
          : action === "abort"
            ? "a abort"
            : "s steer",
    )
    .join(" · ");
}

/**
 * Paint one overlay line to an exact display width with the panel background.
 * `theme.style` is used because there is no overlay backdrop option; a
 * distinct `userMessageBg` keeps the panel visible on light and dark themes.
 */
export function paintOverlayLine(
  theme: {
    style?: (text: string, opts: Record<string, unknown>) => string;
    fg?: (token: string, text: string) => string;
    bg?: (token: string, text: string) => string;
  },
  text: string,
  width: number,
  opts: { muted?: boolean; selected?: boolean } = {},
): string {
  const budget = Math.max(1, Math.trunc(width));
  const clipped =
    text.length <= budget ? text : `${text.slice(0, Math.max(0, budget - 1))}…`;
  const padded = clipped.padEnd(budget, " ");
  const base = opts.selected
    ? `▶ ${padded.slice(2)}`
    : `  ${padded.slice(2)}`;
  const fit = base.length <= budget ? base : base.slice(0, budget);
  const final = fit.padEnd(budget, " ");
  try {
    if (typeof theme.style === "function") {
      return theme.style(final, {
        fg: opts.muted ? "muted" : "text",
        bg: "userMessageBg",
        ...(opts.selected ? { bold: true } : {}),
      });
    }
    if (typeof theme.bg === "function") {
      return theme.bg("userMessageBg", final);
    }
  } catch {
    /* a theme refusal must never break the panel */
  }
  return final;
}

/** Visible window of rows around the selection, for small terminals. */
export function visibleSlice<T>(
  rows: readonly T[],
  selected: number,
  height: number,
): { rows: T[]; start: number } {
  const visible = Math.max(1, Math.trunc(height));
  if (rows.length <= visible) return { rows: [...rows], start: 0 };
  const half = Math.floor(visible / 2);
  const start = Math.min(
    Math.max(0, selected - half),
    Math.max(0, rows.length - visible),
  );
  return { rows: rows.slice(start, start + visible), start };
}

export interface OverlayActions {
  pause(id: string, scope: "global" | "subtree" | "leaf"): Promise<string>;
  resume(id: string): Promise<string>;
  abort(): Promise<string>;
  steer(id: string, text: string): Promise<string>;
}

export interface OverlayUi {
  confirm(title: string, message: string): Promise<boolean>;
  editor(title: string, initial: string): Promise<string | undefined>;
  notify(text: string, level?: "info" | "warning"): void;
}

/**
 * A testable controller: stable selection by id, one effect at a time, and a
 * snapshot the caller refreshes on events (never a store walk per render).
 */
export function createWorktreeOverlayController(input: {
  actions: OverlayActions;
  ui: OverlayUi;
}) {
  let rows: OverlayRow[] = [];
  let control: TreeControlState = { scopes: [], generation: 0 };
  let selectedId: string | undefined;
  let collapsed = false;
  let scrollStart = 0;
  let queue: Promise<void> = Promise.resolve();
  let closed = false;

  return {
    /** Replace the cached snapshot; selection survives by id. */
    refresh(next: { rows: OverlayRow[]; control: TreeControlState }): void {
      rows = next.rows;
      control = next.control;
      if (selectedId !== undefined && !rows.some((row) => row.id === selectedId)) {
        selectedId = undefined;
      }
      if (selectedId === undefined && rows.length > 0) {
        selectedId = rows[0]?.id;
      }
    },
    rows: (): OverlayRow[] => rows,
    selected: (): OverlayRow | undefined =>
      rows.find((row) => row.id === selectedId),
    setCollapsed: (value: boolean): void => {
      collapsed = value;
    },
    isCollapsed: (): boolean => collapsed,
    scrollStart: (): number => scrollStart,
    /** Synchronous key boundary: the effect is queued, never overlapped. */
    handleInput(data: string): void {
      if (closed) return;
      const action = overlayKeyAction(data);
      if (action === undefined) return;
      if (action === "close") {
        closed = true;
        return;
      }
      queue = queue.then(() => this.runAction(action)).catch(() => undefined);
    },
    async runAction(
      action: Exclude<OverlayKeyAction, "close">,
    ): Promise<void> {
      if (action === "up" || action === "down") {
        const index = rows.findIndex((row) => row.id === selectedId);
        const next = Math.min(
          Math.max(0, index < 0 ? 0 : index + (action === "up" ? -1 : 1)),
          Math.max(0, rows.length - 1),
        );
        selectedId = rows[next]?.id;
        return;
      }
      if (action === "toggle") {
        collapsed = !collapsed;
        return;
      }
      const row = rows.find((candidate) => candidate.id === selectedId);
      if (!row) return;
      const decision = resolveOverlayAction(action, row, control);
      if (!decision.ok) {
        input.ui.notify(decision.reason, "warning");
        return;
      }
      // Revalidate the SAME id after any awaited confirm/editor.
      const stillSelected = rows.find((candidate) => candidate.id === row.id);
      if (!stillSelected) {
        input.ui.notify("The selected session is no longer live.", "warning");
        return;
      }
      if (action === "pause") {
        const text = await input.actions.pause(
          row.id,
          decision.scope ?? "leaf",
        );
        input.ui.notify(text, "info");
      } else if (action === "resume") {
        const text = await input.actions.resume(row.id);
        input.ui.notify(text, "info");
      } else if (action === "abort") {
        const confirmed = await input.ui.confirm(
          "Abort the Director run?",
          "This aborts the WHOLE Director run, not the nested session. The live child is drained and the run is marked interrupted. It never accepts a milestone.",
        );
        if (!confirmed) return;
        const text = await input.actions.abort();
        input.ui.notify(text, "info");
      } else if (action === "steer") {
        const text = await input.ui.editor(
          "Steer the selected session",
          "",
        );
        if (typeof text === "string" && text.trim()) {
          const delivered = await input.actions.steer(row.id, text.trim());
          input.ui.notify(delivered, "info");
        }
      }
    },
    isClosed: (): boolean => closed,
  };
}
