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

import {
  READ_ONLY_NOTE,
  renderWorktreeNodeDetail,
  type WorktreeView,
  type WorktreeViewRow,
} from "./worktree-view.ts";
import {
  availableTreeActions,
  nodeHeldByAny,
  resolveTreeAction,
  scopeAnchorMatches,
  scopeLabelsForAny,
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
  /** The real store node id, when the row has one. */
  nodeId?: string;
  /** The session id, used for identity-aware pause/hold lookup. */
  sessionId?: string;
  /** The matched store row, used by the detail pane. */
  stored?: WorktreeViewRow;
}

export interface OverlayRuntimeNode {
  key: string;
  role: NestedRunRole;
  phase: string;
  active: boolean;
  paused?: boolean;
  depth: number;
  sessionId?: string;
  nodeId?: string;
  parentSessionId?: string;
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
  /**
   * True only in the Director root session. It promotes the stored root row
   * from history to a real control target; a child session must never control
   * the root's Director-wide pause.
   */
  ownsRoot?: boolean;
}

/**
 * Compose the rows. Runtime nodes that are live and missing from the store are
 * appended so a nested pause/resume target is always reachable; historical
 * store rows stay visible but are historical. Ownership is identity-aware: a
 * depth-0 node matching an owned id/session id/role is direct, and every
 * runtime descendant of that node is nested. Rows are deduplicated across the
 * store node id, runtime key, session id and node id.
 */
export function buildOverlayRows(input: OverlayInput): OverlayRow[] {
  const ownedIds = new Set(input.ownedNodeIds ?? []);
  const ownedRoles = new Set<NestedRunRole>(input.ownedRoles ?? []);
  const runtimeByIdentity = new Map<string, OverlayRuntimeNode>();
  const runtimeBySession = new Map<string, OverlayRuntimeNode>();
  for (const node of input.runtime) {
    runtimeByIdentity.set(node.key, node);
    if (node.sessionId !== undefined) {
      runtimeByIdentity.set(node.sessionId, node);
      runtimeBySession.set(node.sessionId, node);
    }
    if (node.nodeId !== undefined) runtimeByIdentity.set(node.nodeId, node);
  }

  const isOwned = (node: OverlayRuntimeNode): boolean =>
    ownedIds.has(node.key) ||
    (node.sessionId !== undefined && ownedIds.has(node.sessionId)) ||
    (node.nodeId !== undefined && ownedIds.has(node.nodeId)) ||
    ownedRoles.has(node.role);

  const directKeys = new Set<string>();
  for (const node of input.runtime) {
    if (node.depth !== 0 || !isOwned(node)) continue;
    directKeys.add(node.key);
    if (node.sessionId !== undefined) directKeys.add(node.sessionId);
    if (node.nodeId !== undefined) directKeys.add(node.nodeId);
  }
  const hasOwnedDirect = directKeys.size > 0;

  const isUnderDirect = (node: OverlayRuntimeNode): boolean => {
    let cursor: OverlayRuntimeNode | undefined = node;
    const seen = new Set<string>();
    while (cursor !== undefined) {
      if (
        directKeys.has(cursor.key) ||
        (cursor.sessionId !== undefined && directKeys.has(cursor.sessionId)) ||
        (cursor.nodeId !== undefined && directKeys.has(cursor.nodeId))
      ) {
        return true;
      }
      const parentId = cursor.parentSessionId;
      if (parentId === undefined || seen.has(parentId)) return false;
      seen.add(parentId);
      cursor = runtimeBySession.get(parentId);
    }
    return false;
  };

  const kindFor = (
    node: OverlayRuntimeNode | undefined,
    stored: WorktreeViewRow | undefined,
  ): TreeRowKind => {
    // The root row is controllable only from the Director root itself.
    if (input.ownsRoot === true && stored?.node.role === "root") return "root";
    if (!node) return stored ? "historical" : "foreign";
    if (node.depth === 0) return isOwned(node) ? "direct" : "foreign";
    if (isUnderDirect(node)) return "nested";
    return hasOwnedDirect ? "nested" : "foreign";
  };

  const rows: OverlayRow[] = [];
  const seen = new Set<string>();

  const push = (
    id: string,
    kind: TreeRowKind,
    stored: WorktreeViewRow | undefined,
    node: OverlayRuntimeNode | undefined,
    depth: number,
  ): void => {
    const identities = [
      id,
      stored?.node.nodeId,
      stored?.node.sessionId,
      node?.key,
      node?.sessionId,
      node?.nodeId,
    ].filter((value): value is string => value !== undefined && value !== "");
    if (identities.some((value) => seen.has(value))) return;
    for (const value of identities) seen.add(value);
    const phase = node?.phase ?? stored?.node.status;
    const paused =
      node?.paused === true || phase === "paused" || phase === "pausing";
    const nodeId = node?.nodeId ?? stored?.node.nodeId;
    const sessionId = node?.sessionId ?? stored?.node.sessionId;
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
      heldBy: scopeLabelsForAny(input.control, [id, sessionId]),
      coordinator:
        node !== undefined &&
        (node.role === "planner" || node.role === "orchestrator"),
      settling: phase === "pausing" || phase === "settling",
      ...(nodeId === undefined ? {} : { nodeId }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(stored === undefined ? {} : { stored }),
    });
  };

  for (const row of input.view.rows) {
    const node =
      runtimeByIdentity.get(row.node.nodeId) ??
      runtimeByIdentity.get(row.node.sessionId);
    push(row.node.nodeId, kindFor(node, row), row, node, row.depth);
  }
  // Live runtime nodes with no store row (Worktree recording off/unavailable).
  for (const node of input.runtime) {
    push(node.key, kindFor(node, undefined), undefined, node, node.depth);
  }
  return rows;
}

export type OverlayKeyAction =
  | "up"
  | "down"
  | "details"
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
  if (data === "e") return "details";
  if (data === "p") return "pause";
  if (data === "r") return "resume";
  if (data === "a") return "abort";
  if (data === "s") return "steer";
  void opts;
  return undefined;
}

/** Which Director tree authority owns a row's pause key. */
export type OverlayPauseRoute = "global" | "subtree" | "nested";

/**
 * Route a pause by row kind, never by the matrix scope alone: a nested
 * coordinator resolves to `subtree` but must still pause through its owner
 * control, not the direct child.
 */
export function overlayPauseRoute(row: Pick<OverlayRow, "kind">): OverlayPauseRoute {
  if (row.kind === "root") return "global";
  if (row.kind === "direct") return "subtree";
  return "nested";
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
  action: Exclude<
    OverlayKeyAction,
    "up" | "down" | "details" | "close"
  >,
  row: OverlayRow,
  control: TreeControlState,
): OverlayDecision {
  const enclosing = nodeHeldByAny(control, [row.id, row.sessionId, row.nodeId]);
  // A global pause always encloses a nested row. A subtree pause encloses its
  // descendants, but its own anchor (matched by any row identity) is the exact
  // scope that may resume.
  const enclosingHold =
    enclosing !== undefined &&
    (enclosing.kind === "global" ||
      (enclosing.kind === "subtree" &&
        !scopeAnchorMatches(enclosing, [row.id, row.sessionId, row.nodeId])));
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
  // A child or nested row is inspection-only from the operator overlay.
  if (row.kind !== "root") return "";
  const enclosing = nodeHeldByAny(control, [row.id, row.sessionId, row.nodeId]);
  const actions = availableTreeActions({
    rowKind: row.kind,
    ...(row.phase === undefined ? {} : { phase: row.phase }),
    coordinator: row.coordinator,
    independentHold: row.heldBy.length > 0,
    enclosingHold:
      enclosing !== undefined &&
      (enclosing.kind === "global" ||
        (enclosing.kind === "subtree" &&
          !scopeAnchorMatches(enclosing, [row.id, row.sessionId, row.nodeId]))),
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
  opts: { muted?: boolean; selected?: boolean; preservePrefix?: boolean } = {},
): string {
  const budget = Math.max(1, Math.trunc(width));
  const clipped =
    text.length <= budget ? text : `${text.slice(0, Math.max(0, budget - 1))}…`;
  const padded = clipped.padEnd(budget, " ");
  const base = opts.preservePrefix
    ? padded
    : opts.selected
      ? `▶ ${padded.slice(2)}`
      : `  ${padded.slice(2)}`;
  const fit = base.length <= budget ? base : base.slice(0, budget);
  const final = fit.padEnd(budget, " ");
  try {
    if (typeof theme.style === "function") {
      return theme.style(final, {
        fg: opts.selected ? "warning" : opts.muted ? "muted" : "text",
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

export interface OverlayTarget {
  id: string;
  sessionId?: string;
  nodeId?: string;
  kind: TreeRowKind;
  role?: NestedRunRole;
  depth: number;
}

export interface OverlayRenderTheme {
  style?: (text: string, opts: Record<string, unknown>) => string;
  fg?: (token: string, text: string) => string;
  bg?: (token: string, text: string) => string;
}

export interface OverlayRenderInput {
  header: string;
  rows: OverlayRow[];
  selectedId?: string;
  control: TreeControlState;
  detailVisible?: boolean;
  width: number;
  maxListRows?: number;
  theme: OverlayRenderTheme;
}

function overlayDetailLines(row: OverlayRow | undefined): string[] {
  if (!row) return [];
  const base = row.stored
    ? renderWorktreeNodeDetail(row.stored.node).filter(
        (line) => line !== READ_ONLY_NOTE,
      )
    : [`node ${row.id}${row.sessionId ? ` · ${row.sessionId}` : ""}`];
  const overlay = [
    `kind ${row.kind}${row.role ? ` · ${row.role}` : ""}`,
    `phase ${row.phase ?? "unknown"}${row.active ? " · active" : ""}${row.paused ? " · paused" : ""}${row.settling ? " · settling" : ""}`,
    ...(row.heldBy.length > 0 ? [`held by ${row.heldBy.join(", ")}`] : []),
  ];
  return [...base, ...overlay].slice(0, 10);
}

function packHintSegments(segments: string[], width: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const segment of segments) {
    const next = current === "" ? segment : `${current} · ${segment}`;
    if (next.length <= width) {
      current = next;
      continue;
    }
    if (current !== "") lines.push(current);
    current = segment.length <= width ? segment : segment.slice(0, width);
  }
  if (current !== "") lines.push(current);
  return lines.length > 0 ? lines : [""];
}

/** Pure overlay renderer: header, selected-following rows, detail and hints. */
export function renderOverlayLines(input: OverlayRenderInput): string[] {
  const width = Math.max(1, Math.trunc(input.width));
  const { theme } = input;
  const lines = [
    paintOverlayLine(theme, input.header, width, {
      muted: true,
      preservePrefix: true,
    }),
  ];
  if (input.rows.length === 0) {
    lines.push(
      paintOverlayLine(theme, "No session worktree yet.", width, {
        muted: true,
        preservePrefix: true,
      }),
    );
    return lines;
  }
  const selectedIndex = Math.max(
    0,
    input.rows.findIndex((row) => row.id === input.selectedId),
  );
  const selected = input.rows[selectedIndex];
  const detail = input.detailVisible === true ? overlayDetailLines(selected) : [];
  const listRows = Math.max(
    3,
    Math.trunc(input.maxListRows ?? 24) - (detail.length > 0 ? detail.length + 1 : 0),
  );
  const window = visibleSlice(input.rows, selectedIndex, listRows);
  window.rows.forEach((row, index) => {
    const absolute = window.start + index;
    const label =
      `${"  ".repeat(row.depth)}${row.status} ${row.label}` +
      (row.heldBy.length > 0 ? ` · ${row.heldBy.join(", ")}` : "");
    lines.push(
      paintOverlayLine(theme, label, width, {
        selected: absolute === selectedIndex,
        muted: row.kind === "historical" || row.kind === "foreign",
      }),
    );
  });
  if (detail.length > 0) {
    lines.push(
      paintOverlayLine(theme, "─ detail ─", width, {
        muted: true,
        preservePrefix: true,
      }),
    );
    for (const line of detail) {
      lines.push(
        paintOverlayLine(theme, line, width, {
          muted: true,
          preservePrefix: true,
        }),
      );
    }
  }
  const hint = hintFor(selected ?? input.rows[0]!, input.control)
    .split(" · ")
    .filter(Boolean)
    .concat(["e expand", "Esc close"]);
  for (const line of packHintSegments(hint, width)) {
    lines.push(
      paintOverlayLine(theme, line, width, {
        muted: true,
        preservePrefix: true,
      }),
    );
  }
  return lines;
}

export interface OverlayActions {
  pause(
    target: OverlayTarget,
    scope: "global" | "subtree" | "leaf",
  ): Promise<string>;
  resume(target: OverlayTarget): Promise<string>;
  abort(target: OverlayTarget): Promise<string>;
  steer(target: OverlayTarget, text: string): Promise<string>;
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
  let detailVisible = false;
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
    setDetailVisible: (value: boolean): void => {
      detailVisible = value;
    },
    isDetailVisible: (): boolean => detailVisible,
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
      if (action === "details") {
        detailVisible = !detailVisible;
        return;
      }
      const row = rows.find((candidate) => candidate.id === selectedId);
      if (!row) return;
      // Downstream tree navigation is READ-ONLY: only the Director root
      // accepts pause, resume, abort or steer from the operator overlay. An
      // internal runtime still controls its own scoped work through its owner.
      if (row.kind !== "root") {
        input.ui.notify(
          "Downstream tree navigation is read-only. Only the Director root can pause, resume, abort or steer; use e to expand and Esc to close.",
          "warning",
        );
        return;
      }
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
      // A late callback re-check: after an awaited confirmation or editor the
      // tree may have moved on. The action is resolved again against the
      // CURRENT snapshot, so a stale UI callback can never pause, abort,
      // resume or steer work that already stopped.
      const revalidate = (
        currentAction: "pause" | "resume" | "abort" | "steer",
        id: string,
      ): string | undefined => {
        const current = rows.find((candidate) => candidate.id === id);
        if (!current) return "The selected session is no longer live.";
        const now = resolveOverlayAction(currentAction, current, control);
        return now.ok ? undefined : now.reason;
      };
      if (action === "pause") {
        const text = await input.actions.pause(
          {
            id: row.id,
            ...(row.sessionId === undefined ? {} : { sessionId: row.sessionId }),
            ...(row.nodeId === undefined ? {} : { nodeId: row.nodeId }),
            kind: row.kind,
            ...(row.role === undefined ? {} : { role: row.role }),
            depth: row.depth,
          },
          decision.scope ?? "leaf",
        );
        input.ui.notify(text, "info");
      } else if (action === "resume") {
        const text = await input.actions.resume({
          id: row.id,
          ...(row.sessionId === undefined ? {} : { sessionId: row.sessionId }),
          ...(row.nodeId === undefined ? {} : { nodeId: row.nodeId }),
          kind: row.kind,
          ...(row.role === undefined ? {} : { role: row.role }),
          depth: row.depth,
        });
        input.ui.notify(text, "info");
      } else if (action === "abort") {
        const confirmed = await input.ui.confirm(
          "Abort the Director run?",
          "This aborts the WHOLE Director run. The live child is drained and the run is marked interrupted. It never accepts a milestone.",
        );
        if (!confirmed) return;
        const stale = revalidate("abort", row.id);
        if (stale !== undefined) {
          input.ui.notify(stale, "warning");
          return;
        }
        const text = await input.actions.abort({
          id: row.id,
          ...(row.sessionId === undefined ? {} : { sessionId: row.sessionId }),
          ...(row.nodeId === undefined ? {} : { nodeId: row.nodeId }),
          kind: row.kind,
          ...(row.role === undefined ? {} : { role: row.role }),
          depth: row.depth,
        });
        input.ui.notify(text, "info");
      } else if (action === "steer") {
        const text = await input.ui.editor(
          "Steer the selected session",
          "",
        );
        if (typeof text === "string" && text.trim()) {
          const stale = revalidate("steer", row.id);
          if (stale !== undefined) {
            input.ui.notify(stale, "warning");
            return;
          }
          const delivered = await input.actions.steer(
            {
              id: row.id,
              ...(row.sessionId === undefined ? {} : { sessionId: row.sessionId }),
              ...(row.nodeId === undefined ? {} : { nodeId: row.nodeId }),
              kind: row.kind,
              ...(row.role === undefined ? {} : { role: row.role }),
              depth: row.depth,
            },
            text.trim(),
          );
          input.ui.notify(delivered, "info");
        }
      }
    },
    isClosed: (): boolean => closed,
  };
}
