# M06 evidence — read-only session tree with recent activity

Current host-observed record, 2026-12-17. Brief:
`.pi/plans/2026-12-15-1742-m06-tree.md`.

## What was implemented in this session

| Piece | Where | Behavior |
| --- | --- | --- |
| Sanitized activity line | `agent/extensions/workflow/worktree-view.ts` | ANSI/control sequences stripped, credentials redacted, whitespace collapsed, length bounded by whole code points |
| Bounded preview | same | Most recent lines only, 20 lines / 2048 bytes by default, honest `truncated`/`omitted`/`bytes`, a single over-long line is shortened instead of dropped |
| Recent activity in the record | `worktree-model.ts` | `activity.recent` is bounded (20 lines, 240 chars each) and refuses control characters, so no escape sequence is ever persisted |
| Recent activity in the detail | `worktree-view.ts` | `/worktree show` renders the sanitized window with an explicit omission count |
| Producer | `director-protocol.ts` (`recentActivityLines`), `index.ts` (`syncDirectorChildRecent`) | Extracts only visible assistant text and tool NAMES from the already-authorized child branch (never arguments, tool output or hidden reasoning), strips CSI sequences, and mirrors the bounded window onto the Director child's node at settlement |

The rest of the tree surface already existed and is covered by its suite:
projection of parentage/role/status/progress/elapsed, active-node resolution,
compact rows, header and detail rendering, and the read-only overlay
(`worktree-view.ts`, `worktree-overlay.ts`, `worktree-store.ts`).

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test director-protocol.test.ts worktree-view.test.ts worktree-model.test.ts worktree-store.test.ts` | passes (46 in the final run without the store file) |

## Acceptance

The inspection surfaces are read-only by construction (no control is exported
from the view/overlay projection; controls live in `director-tree-control.ts`
and are routed by the root). The new tests prove redaction failure is bounded
(secrets never pass), long Unicode lines never split a code point, the preview
is bounded by both ceilings, and empty activity is reported honestly.

## Remaining gaps

- The producer mirrors the window when the settlement entries are read; it
  does not update on every message event, so the node can lag the live branch.
- Keyboard selection, resize/narrow handling and subscription cleanup exist in
  the overlay but were not extended or re-proved in this session beyond their
  existing suite.
- Rapid session turnover and unavailable child history are covered by the
  helper's honest-empty path, not by a live nested session.
