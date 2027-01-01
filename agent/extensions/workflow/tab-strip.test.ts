import { test } from "node:test";
import assert from "node:assert/strict";

import { layoutTabStripPage } from "./tab-strip.ts";

function sum(widths: readonly number[], start: number, end: number): number {
  let total = 0;
  for (let i = start; i < end; i++) total += widths[i]!;
  return total;
}

test("tab strip: all chips fit without paging", () => {
  const widths = [4, 5, 6];
  const page = layoutTabStripPage(widths, 2, 30);
  assert.equal(page.start, 0);
  assert.equal(page.end, 3);
  assert.equal(page.hasPrevious, false);
  assert.equal(page.hasNext, false);
  assert.equal(page.truncateActive, false);
  assert.equal(page.chipBudget, 30);
});

test("tab strip: empty strip returns an empty page", () => {
  const page = layoutTabStripPage([], 0, 20);
  assert.equal(page.start, 0);
  assert.equal(page.end, 0);
  assert.equal(page.hasPrevious, false);
  assert.equal(page.hasNext, false);
  assert.equal(page.chipBudget, 20);
});

test("tab strip: active chip past the right edge flips to the next page", () => {
  // 6 chips of width 5 each need two pages in budget 18 (20 - 2 gutters).
  const widths = [5, 5, 5, 5, 5, 5];
  const first = layoutTabStripPage(widths, 0, 20);
  assert.equal(first.start, 0);
  assert.equal(first.end, 3);
  assert.equal(first.hasPrevious, false);
  assert.equal(first.hasNext, true);

  const next = layoutTabStripPage(widths, 3, 20);
  assert.equal(next.start, 3);
  assert.equal(next.end, 6);
  assert.equal(next.hasPrevious, true);
  assert.equal(next.hasNext, false);
  assert.ok(next.start <= 3 && 3 < next.end);
});

test("tab strip: active chip before the left edge flips back to the previous page", () => {
  const widths = [5, 5, 5, 5, 5, 5];
  const last = layoutTabStripPage(widths, 5, 20);
  assert.equal(last.start, 3);
  assert.equal(last.hasPrevious, true);
  assert.equal(last.hasNext, false);

  const back = layoutTabStripPage(widths, 1, 20);
  assert.equal(back.start, 0);
  assert.equal(back.end, 3);
  assert.equal(back.hasPrevious, false);
  assert.equal(back.hasNext, true);
});

test("tab strip: an oversized chip is isolated and flagged for truncation", () => {
  const widths = [4, 40, 4];
  const page = layoutTabStripPage(widths, 1, 20);
  assert.deepEqual(
    { start: page.start, end: page.end },
    { start: 1, end: 2 },
  );
  assert.equal(page.hasPrevious, true);
  assert.equal(page.hasNext, true);
  assert.equal(page.chipBudget, 18);
  assert.equal(page.truncateActive, true);
});

test("tab strip: every active index is covered and the chip budget fits", () => {
  const widths = [7, 3, 8, 4, 7, 5, 6, 4, 7];
  const maxWidth = 26;
  const budget = maxWidth - 2;
  for (let active = 0; active < widths.length; active++) {
    const page = layoutTabStripPage(widths, active, maxWidth);
    assert.ok(
      page.start <= active && active < page.end,
      `active ${active} must be inside [${page.start}, ${page.end})`,
    );
    assert.ok(
      sum(widths, page.start, page.end) <= page.chipBudget,
      "displayed chips must fit the page budget",
    );
    assert.equal(page.chipBudget, budget);
    assert.equal(page.hasPrevious, page.start > 0);
    assert.equal(page.hasNext, page.end < widths.length);
  }
});

test("tab strip: narrow widths stay within the width budget", () => {
  const widths = [5, 5, 5];
  for (const maxWidth of [1, 2, 3, 4]) {
    const page = layoutTabStripPage(widths, 1, maxWidth);
    assert.ok(page.start <= 1 && 1 < page.end);
    assert.ok(page.chipBudget <= maxWidth);
  }
});
