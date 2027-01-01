# Verification — Director tree pause & Worktree controls (2026-12-10)

## What ran (ordinary tools, repo root / workflow package)

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `npx tsc --noEmit -p tsconfig.json` (workflow) | clean |
| Write policy | `npm run check:policy` | 104/104 |
| Read/folder policy | `npm run check:read-policy` | all passed |
| Workflow suite | `npm test` (workflow) | 2692/2692 |
| Root suite | `npm test` (repo) | 223/223 |
| Package gate | `npm run verify -- --pack-only --packages workflow` | 136 files, ok |
| Whitespace | `git diff --check` | exit 0 (CRLF notices only) |

## Coverage added by this change

- `director-tree-control.test.ts` — one capability matrix (`p` subtree/leaf,
  `r` anchored/enclosing-hold, `a` direct-only, `s` active/paused), scope
  join/no-op, resume ordering (Director-wide → single independent → ambiguous
  anchors), and the automatic-wake predicate used at both the scheduling and
  send boundaries.
- `child-session-control.test.ts` — cooperative stop: subscribe-before-request,
  typed `settled`/`pausing`+blocking/`unconfirmed` evidence, bounded timeout,
  and one fenced late acknowledgement. A non-streaming child settles without
  displacing the owner's listener.
- `review-owner-control.test.ts` — Review pause/readmission admissions (warm vs
  fresh by pause-time file hash) and the exact-artifact Director audit
  descriptor (stale on changed bytes/row/run).
- `director-command.test.ts` — verb table, parser, help, typo hints and prefix
  completions; `director-command-lifecycle.test.ts` keeps the existing
  transition/controller/tool-input tests.
- `worktree-overlay.test.ts` — runtime liveness (not stored status), missing
  store rows, shared matrix, enclosing-hold refusal, key table, serialized
  effects with id revalidation, selection by node id, full-width background
  paint and viewport windowing.
- `worktree-view.test.ts` — compact projection keeps root/direct/live-nested
  (paused included) and excludes history before the cap.
- `director-nested-run-port.test.ts` — owner topology round-trip, hop-by-hop
  depth bound/cycle guard, and compare-token control registration.

## Honest gaps (NOT run)

- **Live Pi TUI smoke** on a real terminal (overlay background/contrast, focus
  and resize, key serialization under a real event loop, hint rendering,
  theme switch). Not run in this environment.
- **Live provider run** of a two-level pause (Director → Orchestrator → Builder
  and Director → Planner → Reviewer) against a real model. The pure and
  controller tests cover the decisions and the bounded stop; the end-to-end
  wake/report cadence on a real provider is not exercised here.
- **Windows junction / duplicate-loader evaluation** under the installed Pi
  loader: the lease-carried design is covered by the existing SDK test and the
  new topology test, but not re-run live in this change.
- The packing test proves the shipped artifact contains every new module; it
  does not prove runtime behavior.

These must be named as not run in any acceptance record; they are not implied by
the passing suite.
