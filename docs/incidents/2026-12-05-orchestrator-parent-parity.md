# 2026-12-05 — Orchestrator parent parity and the delegation-only dead end

## Why the task stalled

Session `01a24042-71ac-7223-b9ba-bd883cdf8abf` ran
`.pi/plans/2026-12-04-1117-director-workflow-readiness.md` as
`run-mx91c48o-orchestrator-work`.

- Row 1 was bound as plain text and spent all five child rounds; it was closed
  `unresolved` and rows 2–17 were recorded `dependency_blocked`, so the run
  ended terminal `incomplete`.
- The approved merge was left open on `feature/director-mode`
  (`HEAD=42838f2…`, `MERGE_HEAD=f980571…`, 11 unmerged paths).
- Every later repair kept treating the *delegation record* as the unit of work.
  `orchestrator_git_handoff` refused the terminal run (`code:"terminal"`, line
  1523). The 5d2f0f8 recovery tool was advertised (`line 1553`) and then refused
  `candidate_unreadable` before consent (`1559–1560`): the full-index preview
  exceeded the runner's 64,000-character bound on this checkout (734
  `ls-files --stage` lines / 74,497 bytes at the time of this audit).

The root cause is architectural, not a missing record: the parent `workflow_todo`
list doubled as the delegation ledger, the mission directed all work through
child rows, the Direct Build continuation only recognized Build mode, and an
Orchestrator-only merge veto blocked ordinary parent Git. The parent role is
already `full`/`canWrite`, so these were artificial restrictions rather than
permission differences.

## Contract chosen

One mode, two capabilities, in either order:

- the parent may do ordinary Builder work itself (including Git and work a child
  may not do) using the shared tools, folder/trust rules and commit policy;
- the parent may delegate a scoped row to a Child Builder, with the same
  contracts, capped rounds, evidence and acceptance as before;
- only one writer may own a worktree at a time; a finished child is released
  explicitly without charging a round;
- a sealed delegation run never blocks a human task in the same session, and
  never becomes a sixth delegated round or an acceptance of the old rows.

The two Git-specific tools and their state machines are retired. Their history
stays readable: v7/v8 `requiredGit`/`gitHandoff` are archival, `commitOutcome`
is still restored, and an unaccepted legacy Git-bearing row is held for
operator review instead of becoming ordinary accept-able work.

## Reproduced in the disposable fixture

`agent/extensions/workflow/orchestrator-parent-build.integration.test.ts`
builds the incident: a terminal `incomplete` run restored from a legacy
`workflow` snapshot, an open merge created with `--no-ff --no-commit`, the
approved source SHA recorded while the source ref moves past it, and 1,200
tracked files so `git ls-files --stage` exceeds 64,000 characters.

Before the parity change:

| Case | Orchestrator parent | Ordinary Build |
|---|---|---|
| `git merge --continue` under `never` | refused by the Orchestrator merge veto | **allowed** — merge commits were not classified |
| `git commit --no-edit` under `allow` with parent TODOs | refused (`active plan` rule) | refused, same rule |

After the change both modes must make the same, policy-correct decision:
implicit merge commits follow the shared gate; an explicitly directed
open-merge commit of a reviewed, resolved index is permitted under `allow`
without a model flag.

## Not tested live

Live provider, real TUI, multi-root host, the actual `feature/director-mode`
merge, and `/reload` of the original session. The original run, TODOs, budget
and the live worktree were not modified by this repair.
