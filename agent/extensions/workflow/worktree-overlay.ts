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
  /** Canonical parent identity, when known. */
  parentId?: string;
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
  const identityKeysFor = (
    node: Pick<OverlayRuntimeNode, "key" | "sessionId" | "nodeId">,
  ): string[] =>
    [node.key, node.sessionId, node.nodeId].filter(
      (value): value is string =>
        typeof value === "string" && value.length > 0,
    );
  for (const node of input.runtime) {
    for (const identity of identityKeysFor(node)) {
      runtimeByIdentity.set(identity, node);
    }
    if (node.sessionId !== undefined) runtimeBySession.set(node.sessionId, node);
  }

  const isOwned = (node: OverlayRuntimeNode): boolean =>
    ownedIds.has(node.key) ||
    (node.sessionId !== undefined && ownedIds.has(node.sessionId)) ||
    (node.nodeId !== undefined && ownedIds.has(node.nodeId)) ||
    ownedRoles.has(node.role);

  const directKeys = new Set<string>();
  for (const node of input.runtime) {
    if (node.depth !== 0 || !isOwned(node)) continue;
    for (const identity of identityKeysFor(node)) directKeys.add(identity);
  }
  const hasOwnedDirect = directKeys.size > 0;

  const isUnderDirect = (node: OverlayRuntimeNode): boolean => {
    let cursor: OverlayRuntimeNode | undefined = node;
    const seen = new Set<string>();
    while (cursor !== undefined) {
      if (identityKeysFor(cursor).some((identity) => directKeys.has(identity))) {
        return true;
      }
      const parentId = cursor.parentSessionId;
      if (parentId === undefined || seen.has(parentId)) return false;
      seen.add(parentId);
      cursor = runtimeBySession.get(parentId);
    }
    return false;
  };

  const hasStoredRoot = input.view.rows.some(
    (row) => row.depth === 0 || row.node.role === "root",
  );
  const baseRuntimeDepth = hasStoredRoot ? 1 : 0;

  interface Entry {
    id: string;
    stored?: WorktreeViewRow;
    runtime?: OverlayRuntimeNode;
    runtimeOrder: number;
    parentId?: string;
    depth?: number;
  }

  const entries: Entry[] = [];
  const identityOwner = new Map<string, Entry>();
  const usedRuntime = new Set<OverlayRuntimeNode>();
  const addIdentities = (entry: Entry, identities: string[]): void => {
    for (const identity of identities) {
      if (identity.length > 0 && !identityOwner.has(identity)) {
        identityOwner.set(identity, entry);
      }
    }
  };
  const identitiesForStored = (row: WorktreeViewRow): string[] =>
    [row.node.nodeId, row.node.sessionId].filter(
      (value): value is string =>
        typeof value === "string" && value.length > 0,
    );
  const identitiesForRuntime = (node: OverlayRuntimeNode): string[] =>
    identityKeysFor(node);

  // Persisted rows come first and keep their stored order, canonical node id,
  // label, title, parentage and depth. Match their runtime identity before any
  // fallback row is created.
  for (const row of input.view.rows) {
    const node =
      runtimeByIdentity.get(row.node.nodeId) ??
      (row.node.sessionId === undefined
        ? undefined
        : runtimeByIdentity.get(row.node.sessionId));
    if (node) usedRuntime.add(node);
    const entry: Entry = {
      id: row.node.nodeId,
      stored: row,
      ...(node === undefined ? {} : { runtime: node }),
      runtimeOrder: -1,
      ...(row.node.parentNodeId === undefined
        ? {}
        : { parentId: row.node.parentNodeId }),
      depth: row.depth,
    };
    entries.push(entry);
    addIdentities(entry, [
      ...identitiesForStored(row),
      ...(node === undefined ? [] : identitiesForRuntime(node)),
    ]);
  }

  let runtimeOrder = 0;
  for (const node of input.runtime) {
    if (usedRuntime.has(node)) continue;
    const keys = identitiesForRuntime(node);
    if (keys.some((key) => identityOwner.has(key))) continue;
    usedRuntime.add(node);
    const id = node.nodeId ?? node.key;
    const entry: Entry = {
      id,
      runtime: node,
      runtimeOrder: runtimeOrder++,
    };
    entries.push(entry);
    addIdentities(entry, keys);
  }

  // Resolve runtime-only parentage into the merged logical tree.
  const entryByRuntime = new Map<OverlayRuntimeNode, Entry>();
  for (const entry of entries) {
    if (entry.runtime !== undefined) entryByRuntime.set(entry.runtime, entry);
  }
  for (const entry of entries) {
    if (entry.stored !== undefined) continue;
    const runtime = entry.runtime;
    if (runtime === undefined) continue;
    if (runtime.parentSessionId === undefined) continue;
    const owner = identityOwner.get(runtime.parentSessionId);
    const runtimeParent = runtimeBySession.get(runtime.parentSessionId);
    const parent =
      owner !== undefined && owner !== entry
        ? owner
        : runtimeParent === undefined
          ? undefined
          : entryByRuntime.get(runtimeParent);
    if (parent !== undefined && parent !== entry) entry.parentId = parent.id;
  }

  const depthCache = new Map<Entry, number>();
  const depthFor = (entry: Entry, seen = new Set<Entry>()): number => {
    if (entry.depth !== undefined) return entry.depth;
    const cached = depthCache.get(entry);
    if (cached !== undefined) return cached;
    if (seen.has(entry)) return baseRuntimeDepth;
    seen.add(entry);
    let depth = baseRuntimeDepth + (entry.runtime?.depth ?? 0);
    if (entry.parentId !== undefined) {
      const parent = identityOwner.get(entry.parentId);
      if (parent !== undefined && parent !== entry) {
        depth = depthFor(parent, seen) + 1;
      }
    }
    entry.depth = Math.max(0, depth);
    depthCache.set(entry, entry.depth);
    return entry.depth;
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

  const push = (entry: Entry): void => {
    const { runtime: node, stored } = entry;
    const id = entry.id;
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
    const nodeId = stored?.node.nodeId ?? node?.nodeId;
    const sessionId = stored?.node.sessionId ?? node?.sessionId;
    const depth = stored?.depth ?? depthFor(entry);
    rows.push({
      id,
      label: stored?.label ?? node?.nodeId ?? node?.key ?? id,
      ...(stored?.title ? { title: stored.title } : {}),
      depth,
      ...(entry.parentId === undefined ? {} : { parentId: entry.parentId }),
      status: stored?.status ?? (phase ? `${phase}` : "unknown"),
      kind: kindFor(node, stored),
      ...(node?.role ? { role: node.role } : {}),
      ...(phase ? { phase } : {}),
      active: node?.active === true || stored?.active === true,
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

  const storedEntries = entries.filter((entry) => entry.stored !== undefined);
  const runtimeOnly = entries.filter((entry) => entry.stored === undefined);
  const runtimeChildren = new Map<Entry, Entry[]>();
  const topRuntime: Entry[] = [];
  for (const entry of runtimeOnly) {
    const parent =
      entry.parentId === undefined
        ? undefined
        : identityOwner.get(entry.parentId);
    if (parent !== undefined && parent !== entry) {
      const list = runtimeChildren.get(parent) ?? [];
      list.push(entry);
      runtimeChildren.set(parent, list);
    } else {
      topRuntime.push(entry);
    }
  }
  const visitRuntime = (entry: Entry, seenEntries: Set<Entry>): void => {
    if (seenEntries.has(entry)) return;
    seenEntries.add(entry);
    push(entry);
    for (const child of runtimeChildren.get(entry) ?? []) {
      visitRuntime(child, seenEntries);
    }
  };
  const seenEntries = new Set<Entry>();
  for (const entry of storedEntries) {
    if (seenEntries.has(entry)) continue;
    seenEntries.add(entry);
    push(entry);
    for (const child of runtimeChildren.get(entry) ?? []) {
      visitRuntime(child, seenEntries);
    }
  }
  for (const entry of topRuntime) visitRuntime(entry, seenEntries);
  return rows;
}

export type OverlayKeyAction =
  | "up"
  | "down"
  | "pageup"
  | "pagedown"
  | "home"
  | "end"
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
  if (data === "\u001b[5~") return "pageup";
  if (data === "\u001b[6~") return "pagedown";
  if (data === "\u001b[H" || data === "\u001b[1~") return "home";
  if (data === "\u001b[F" || data === "\u001b[4~") return "end";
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
  action: "pause" | "resume" | "abort" | "steer",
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

/** Terminal display width of one code point (conservative wcwidth). */
function codePointCellWidth(codePoint: number): number {
  if (codePoint === 0) return 0;
  if (codePoint < 32 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x0483 && codePoint <= 0x0489) ||
    (codePoint >= 0x0591 && codePoint <= 0x05bd) ||
    (codePoint >= 0x0610 && codePoint <= 0x061a) ||
    (codePoint >= 0x064b && codePoint <= 0x065f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef) ||
    codePoint === 0x200b ||
    codePoint === 0x200c ||
    codePoint === 0x200d ||
    codePoint === 0xfeff
  ) {
    return 0;
  }
  if (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
      (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

/** Terminal display-cell width of a string (Unicode-aware, no ANSI). */
export function displayCellWidth(text: string): number {
  let width = 0;
  for (const char of Array.from(text)) {
    width += codePointCellWidth(char.codePointAt(0) ?? 0);
  }
  return width;
}

/** Clip a string to at most `maxCells` terminal cells without splitting units. */
export function clipToDisplayCells(text: string, maxCells: number): string {
  const budget = Math.max(0, Math.trunc(maxCells));
  if (budget === 0) return "";
  if (displayCellWidth(text) <= budget) return text;
  const limit = Math.max(0, budget - 1);
  let out = "";
  let width = 0;
  for (const char of Array.from(text)) {
    const widthOf = codePointCellWidth(char.codePointAt(0) ?? 0);
    if (widthOf === 0) {
      if (out.length > 0) out += char;
      continue;
    }
    if (width + widthOf > limit) break;
    out += char;
    width += widthOf;
  }
  return `${out}…`;
}

/** Pad a string to an exact terminal display width, clipping if needed. */
export function padToDisplayCells(text: string, cells: number): string {
  const budget = Math.max(0, Math.trunc(cells));
  const clipped =
    displayCellWidth(text) <= budget ? text : clipToDisplayCells(text, budget);
  const remaining = budget - displayCellWidth(clipped);
  return `${clipped}${" ".repeat(Math.max(0, remaining))}`;
}

/**
 * Paint one overlay line to an exact display width with the panel background.
 * Use terminal blue directly: `userMessageBg` can resolve to the terminal's
 * default black background, which makes the overlay indistinguishable from
 * the surrounding terminal.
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
  // Reserve selection-marker columns BEFORE clipping so the marker never
  // slices the first characters out of row content.
  const marker = opts.preservePrefix ? "" : opts.selected ? "▶ " : "  ";
  const markerCells = displayCellWidth(marker);
  const prefix = markerCells <= budget ? marker : "";
  const contentBudget = Math.max(0, budget - displayCellWidth(prefix));
  const content = padToDisplayCells(text, contentBudget);
  const final = padToDisplayCells(`${prefix}${content}`, budget);
  try {
    if (typeof theme.style === "function") {
      return theme.style(final, {
        fg: opts.selected ? "warning" : opts.muted ? "muted" : "text",
        // ANSI color index 4 is terminal blue. Unlike a theme token, this
        // cannot fall back to the terminal's default (often black) background.
        bg: { kind: "indexed", index: 4 },
        ...(opts.selected ? { bold: true } : {}),
      });
    }
    if (typeof theme.bg === "function") {
      // Theme.bg accepts tokens only; use the equivalent standard ANSI blue
      // directly when a host exposes no theme.style method.
      return `\u001b[44m${final}\u001b[49m`;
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
  /** Preserved manual scroll offset; when absent selection is centered. */
  scrollStart?: number;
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
  const separator = " · ";
  for (const segment of segments) {
    const next = current === "" ? segment : `${current}${separator}${segment}`;
    if (displayCellWidth(next) <= width) {
      current = next;
      continue;
    }
    if (current !== "") lines.push(current);
    current = clipToDisplayCells(segment, width);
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
  let windowRows: OverlayRow[];
  let windowStart: number;
  if (input.scrollStart !== undefined) {
    const maxStart = Math.max(0, input.rows.length - listRows);
    let start = Math.min(maxStart, Math.max(0, Math.trunc(input.scrollStart)));
    if (selectedIndex < start) start = selectedIndex;
    else if (selectedIndex >= start + listRows) {
      start = Math.min(maxStart, selectedIndex - listRows + 1);
    }
    windowStart = start;
    windowRows = input.rows.slice(start, start + listRows);
  } else {
    const window = visibleSlice(input.rows, selectedIndex, listRows);
    windowStart = window.start;
    windowRows = window.rows;
  }
  windowRows.forEach((row, index) => {
    const absolute = windowStart + index;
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
  let listHeight = 24;
  let manualNavigation = false;
  let queue: Promise<void> = Promise.resolve();
  let closed = false;

  const maxScrollStart = (): number => Math.max(0, rows.length - listHeight);
  const clampScroll = (): void => {
    scrollStart = Math.min(maxScrollStart(), Math.max(0, scrollStart));
  };
  const revealSelected = (): void => {
    const index = rows.findIndex((row) => row.id === selectedId);
    if (index < 0) {
      clampScroll();
      return;
    }
    if (index < scrollStart) scrollStart = index;
    else if (index >= scrollStart + listHeight) {
      scrollStart = index - listHeight + 1;
    }
    clampScroll();
  };
  const chooseDefaultSelection = (): void => {
    if (rows.length === 0) {
      selectedId = undefined;
      scrollStart = 0;
      return;
    }
    const activeIndex = rows.findIndex((row) => row.active);
    const chosen = activeIndex >= 0 ? activeIndex : 0;
    selectedId = rows[chosen]?.id;
    scrollStart = Math.max(0, Math.min(maxScrollStart(), chosen));
  };

  return {
    /** Replace the cached snapshot; selection survives by stable id. */
    refresh(next: { rows: OverlayRow[]; control: TreeControlState }): void {
      rows = next.rows;
      control = next.control;
      const activeIndex = rows.findIndex((row) => row.active);
      if (
        selectedId !== undefined &&
        !rows.some((row) => row.id === selectedId)
      ) {
        selectedId = undefined;
      }
      if (selectedId === undefined) {
        chooseDefaultSelection();
        manualNavigation = false;
      } else if (!manualNavigation && activeIndex >= 0) {
        // Automatic following keeps the active branch visible while the
        // operator has not deliberately navigated elsewhere.
        selectedId = rows[activeIndex]!.id;
      }
      if (manualNavigation) clampScroll();
      revealSelected();
    },
    rows: (): OverlayRow[] => rows,
    selected: (): OverlayRow | undefined =>
      rows.find((row) => row.id === selectedId),
    setDetailVisible: (value: boolean): void => {
      detailVisible = value;
    },
    isDetailVisible: (): boolean => detailVisible,
    scrollStart: (): number => scrollStart,
    /** Inform the controller how many rows the viewport currently shows. */
    setListHeight(height: number): void {
      listHeight = Math.max(1, Math.trunc(height));
      clampScroll();
    },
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
      if (
        action === "up" ||
        action === "down" ||
        action === "pageup" ||
        action === "pagedown" ||
        action === "home" ||
        action === "end"
      ) {
        const index = rows.findIndex((row) => row.id === selectedId);
        const current = index < 0 ? 0 : index;
        let next = current;
        if (action === "up") next = current - 1;
        else if (action === "down") next = current + 1;
        else if (action === "pageup") next = current - listHeight;
        else if (action === "pagedown") next = current + listHeight;
        else if (action === "home") next = 0;
        else next = rows.length - 1;
        next = Math.min(Math.max(0, next), Math.max(0, rows.length - 1));
        selectedId = rows[next]?.id;
        manualNavigation = true;
        revealSelected();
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
      if (
        action !== "pause" &&
        action !== "resume" &&
        action !== "abort" &&
        action !== "steer"
      ) {
        return;
      }
      const decision = resolveOverlayAction(action, row, control);
      if (!decision.ok) {
        input.ui.notify(decision.reason, "warning");
        return;
      }
      const stillSelected = rows.find((candidate) => candidate.id === row.id);
      if (!stillSelected) {
        input.ui.notify("The selected session is no longer live.", "warning");
        return;
      }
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
