# Verification — Director stall recovery (2026-12-10)

Plan: `.pi/plans/2026-12-10-2331-director-stall-recovery.md`
Scope: replace wall-clock Director/Orchestrator attempt budgets with an activity
watchdog, add bounded progress-gated stall recovery, drain a current settlement
before a resume, derive a truthful blocked state, and surface the provider idle
bound.

No live Preview session or Pi-Mobile repository was modified. No provider call
was made by the test suite; the live terminal/provider smoke is listed as
NOT RUN below.

## Incident anchors

Session `01a25e0c-d5bf-769e-8aef-c77cd2eb5af1`, Director run
`director-mxh1kh70`, milestone 1 (F0).

| Time (UTC) | Observed event |
| --- | --- |
| 15:25:50 | `1-orchestrator-3` admitted with `deadlineAt = now + 5_400_000` |
| 16:24 / 16:31 / 16:39 | nested rows 5, 6, 7 accepted |
| 16:39:50 | row 8/11 dispatched; its Builder started `pnpm build` (shell-capped to 900 s) at 16:47:19 |
| 16:55:51 | the fixed 90-minute deadline fired while the Builder was working; row failed, custody released |
| 16:55:52 | session idle; no parent wake, no model turn, run still `phase: "running"`, row still `waitingFor: "nested Build work"` |

Earlier same-shape stalls: planner timeout 04:44; orchestrator 06:16
(`settled without a current report`, the duplicate-loader registry bug fixed in
`f0603c5`); a 67-minute silence after the row-5 Builder hit `ECONNRESET` /
`ENOTFOUND`; and the 11:23 `stale_attempt` where a resume stamped turn `.3`
after the `.2` report had already landed.

## Code locations

- `stall-watch.ts` — `effectiveStallTimeoutMs` (shell-cap floor) and
  `createStallWatch` (one-shot silence timer, optional warning, renewal,
  cancellation).
- `child-turn.ts` — `startChildTurn` feeds every child event into the watch and
  resolves a typed `stalled` outcome.
- `orchestrator-child-controller.ts` / `orchestrator-config.ts` — the same watch
  bounds one Build turn; `childTimeoutMs` is inert and `stallTimeoutMs` replaces
  it. The 75 % nudge is a one-shot warning inside the window.
- `director-turn.ts` — `observeDirectorSettlement` samples only depth>=1
  `starting`/`running`/`settling` descendants (never the retained self or
  `pendingWork`) and finishes `stalled` after a full silent window.
- `index.ts` — `launchDirectorChildTurn`, `handleDirectorStall`,
  `stopAndWakeDirectorStall`, `drainDirectorSettlementBeforeTurn`,
  `directorCurrentTerminalReport`, `directorStallWindow`,
  `directorHasActiveDescendant`, `maybeWarnProviderIdle`.
- `director-stall.ts` — pure recovery matrix (`decideDirectorStall`,
  `settlementHasAcceptedRows`).
- `director-recovery.ts` — pure read-time blocked projection.
- `provider-idle.ts` — read-only `httpIdleTimeoutMs` /
  `retry.provider.timeoutMs` and the advisory warning.
- `director-run.ts` — `failMilestone` clears `waitingFor`/`openQuestion`.
- `workflow-status.ts` / `worktree-view.ts` — blocked/verb in the footer and the
  no-store run summary.

## Commands and results

Run from the repository root.

| Command | Result |
| --- | --- |
| `npm --prefix agent/extensions/workflow run typecheck` | exit 0, no diagnostics |
| `npm --prefix agent/extensions/workflow test` | **2733 tests, 2733 pass, 0 fail** (~111 s) |
| `npm --prefix agent/extensions/workflow run check:policy` | **104/104 checks passed** |
| `npm --prefix agent/extensions/workflow run check:read-policy` | all read/folder policy checks passed |
| `npm test` | **223 tests, 223 pass, 0 fail** |
| `npm run verify -- --packages workflow` | **1/1 package passed** (140 files) |
| `git diff --check` | exit 0 (a trailing space in a new comment was fixed first) |
| `rg -n 'plannerTimeoutMs\|orchestratorTimeoutMs\|childTimeoutMs\|deadlineAt\|retained child missed its attempt deadline\|attempt deadline' agent/extensions/workflow docs` | `plannerTimeoutMs`/`orchestratorTimeoutMs` only in inert-key docs/CHANGELOG sentences; `childTimeoutMs` only in the inert config compatibility code and its tests; no `deadlineAt` or deadline wake text in source |
| `rg -n 'DEFAULT_DIRECTOR_PHASE_TIMEOUTS\|timeoutAt\(\|isHostFailureKind\|startChildTurn' agent/extensions/workflow --glob '!*.test.ts'` | `DEFAULT_DIRECTOR_PHASE_TIMEOUTS` and `timeoutAt(` are gone; `isHostFailureKind` is retained and classifies `stalled`; `startChildTurn` is used only by `director-turn.ts` |

The package gate initially failed because the four new modules were not in the
package `files` list; they were added to `agent/extensions/workflow/package.json`
and the gate was re-run to the result above. The full suite was run after the
behavior changes; the only later edits were documentation, the package `files`
list, and one comment whitespace fix.

## Provider inspection

The installed Pi SDK exposes provider-level settings, not a per-call timeout:
`retry.provider.timeoutMs` (default `httpIdleTimeoutMs`, default 300000 ms) and
`httpIdleTimeoutMs` (`0`/`"disabled"` allowed). The child prompt API used by the
extension (`s.prompt(text, { streamingBehavior })` / `s.abort()`) does not
accept a per-call timeout or abort signal.

**Per-call provider timeout: NOT AVAILABLE.** The extension reads the effective
host bound, warns once at `director_start` and in `director_status` when it is
disabled or wider than the stall window, and relies on the shared activity
watchdog as the backstop. No SDK or dependency change is made.

## NOT RUN

- Live terminal walkthrough (stall a child, observe one automatic retry, the
  blocked footer and `/director retry`).
- Live provider two-level stall/failure run.
- Any modification or recovery of the real Preview session `01a25e0c…` or the
  Pi-Mobile repository.
- Package publication.

These are deliberately recorded as not run rather than inferred from the unit
and integration fixtures.
