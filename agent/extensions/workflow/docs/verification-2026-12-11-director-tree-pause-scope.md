# Verification — Director tree pause scoping & root Esc pause (2026-12-11)

## What ran (ordinary tools, workflow package)

| Check | Command | Result |
| --- | --- | --- |
| Typecheck | `npx tsc --noEmit -p tsconfig.json` | clean |
| Focused suites | `node --experimental-transform-types --test director-tree-control.test.ts worktree-overlay.test.ts director-activity.test.ts` | 49/49 pass |
| Workflow suite | `npm test` | 2765/2765 pass, 0 fail, 0 skipped |

## Coverage added by this change

- `director-tree-control.test.ts` — `recordTreePauseResult` for
  settled/pausing/failed/noop, joined-scope merging, blocked-scope
  reconciliation, session-id anchor aliases, descendant targets never releasing
  an enclosing subtree, and the root identity on the Director-wide scope.
- `worktree-overlay.test.ts` — a subtree pause at the Orchestrator is resumable
  from that row while the Build stays enclosed; a session-id anchor matches its
  node-id row; a nested coordinator routes to its owner control (never the
  direct child); the stored root row is a control target only with `ownsRoot`.
- `director-activity.test.ts` (new) — every `DirectorChildPhase` line and Esc
  decision, `escAvailable` on/off, the run-paused override, `owned: false`,
  compact lines, and `composerPauseOwner` for Director/Orchestrator/other modes.
- `director-run.test.ts` — `directorRootStatus` never marks the root paused for
  a paused child.
- `director-nested-run-port.test.ts` — `nestedResumeBlocker` ignores a retained
  paused child but refuses active work, a registered wake or an owed receipt.

## Honest gaps (NOT run)

- **Live Pi TUI smoke** of the Director root composer border and Esc key
  routing (overlay background/contrast, real event loop, theme switch). The
  projection and Esc matrix are unit-tested; the rendered border is not.
- **Live provider two-level pause/resume** (Director → Orchestrator → Builder)
  against a real model. The scope lifecycle, owner controls and resume guards
  are tested with doubles; the end-to-end wake/report cadence is not.
- Package packing was not re-run for this change; `director-activity.ts` and its
  test are in `package.json` `files`/`scripts.test`, but the packed artifact was
  not inspected.

These are not implied by the passing suites.
