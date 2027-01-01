/**
 * Horizontal paging for tabbed overlay editors.
 *
 * The profile editor and role picker render one row of tab chips. A terminal
 * cannot scroll an overlay line horizontally, so the renderer must choose a
 * page of chips that fits the available width and always includes the active
 * tab. This module is deliberately pure: no Pi or pi-tui imports. Callers
 * measure rendered chips (including ANSI styling) with `visibleWidth` and pass
 * those display-cell widths here.
 */

export interface TabStripPage {
  /** First displayed chip index (inclusive). */
  start: number;
  /** Last displayed chip index (exclusive). */
  end: number;
  /** True when chips exist before `start` (render a left hidden marker). */
  hasPrevious: boolean;
  /** True when chips exist after `end` (render a right hidden marker). */
  hasNext: boolean;
  /** Maximum display width available for the chips on this page. */
  chipBudget: number;
  /** True when the active chip is wider than `chipBudget` and must be truncated. */
  truncateActive: boolean;
}

const EMPTY_PAGE: TabStripPage = Object.freeze({
  start: 0,
  end: 0,
  hasPrevious: false,
  hasNext: false,
  chipBudget: 1,
  truncateActive: false,
});

/**
 * Choose the horizontal page that contains `activeIndex`.
 *
 * When every chip fits inside `maxWidth` no paging is needed. Otherwise one
 * cell is reserved on each side for the `‹`/`›` hidden-tab markers and chips
 * are grouped greedily into pages that fit the remaining budget. A single chip
 * wider than the budget gets its own page (`truncateActive` tells the caller
 * to truncate it to `chipBudget`).
 */
export function layoutTabStripPage(
  widths: readonly number[],
  activeIndex: number,
  maxWidth: number,
): TabStripPage {
  const count = widths.length;
  const safeMax = Math.max(1, Math.floor(Number.isFinite(maxWidth) ? maxWidth : 1));
  if (count === 0) return { ...EMPTY_PAGE, chipBudget: safeMax };

  const clean: number[] = new Array(count);
  let total = 0;
  for (let i = 0; i < count; i++) {
    const raw = widths[i];
    const w = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
    clean[i] = w;
    total += w;
  }
  const rawActive = Number.isFinite(activeIndex) ? Math.floor(activeIndex) : 0;
  const active = Math.min(count - 1, Math.max(0, rawActive));

  if (total <= safeMax) {
    return {
      start: 0,
      end: count,
      hasPrevious: false,
      hasNext: false,
      chipBudget: safeMax,
      truncateActive: clean[active] > safeMax,
    };
  }

  // Below three cells there is no room for a marker plus a chip; fall back to
  // a one-chip viewport with no gutters so the caller still stays in bounds.
  const budget = safeMax >= 3 ? Math.max(1, safeMax - 2) : safeMax;

  const pages: Array<{ start: number; end: number }> = [];
  let start = 0;
  while (start < count) {
    let end = start;
    let used = 0;
    while (end < count) {
      const next = clean[end];
      if (end > start && used + next > budget) break;
      used += next;
      end++;
    }
    pages.push({ start, end });
    start = end;
  }

  const page =
    pages.find((candidate) => active >= candidate.start && active < candidate.end) ??
    pages[pages.length - 1];
  return {
    start: page.start,
    end: page.end,
    hasPrevious: page.start > 0,
    hasNext: page.end < count,
    chipBudget: budget,
    truncateActive: clean[active] > budget,
  };
}
