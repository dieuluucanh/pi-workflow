# M05 evidence — Director as the sole user control surface

Current host-observed record, 2026-12-17. Brief:
`.pi/plans/2026-12-15-1742-m05-controls.md`.

## What exists and is verified

The control architecture was already implemented before this batch; this
session verified it against the brief instead of re-implementing it.

| Requirement | Where | Evidence |
| --- | --- | --- |
| One capability matrix for every control surface | `director-tree-control.ts` (`resolveTreeAction`, `planTreeResume`) | `director-tree-control.test.ts` |
| Pause fences new work; acknowledgement-gated resume | same (`shouldDeliverAutomaticWake`, `settleTreeScopeIfComplete`) | `director-tree-control.test.ts`, `director-wake-fence.test.ts` |
| Root verbs and idempotent repeats | `director-command.ts`, `index.ts` | `director-command-lifecycle.test.ts` |
| Retry selects the smallest legal recovery | `director-resume.ts`, `director-recovery-admission.ts` | `director-resume.test.ts` |
| Overlay actions route to the owner | `worktree-overlay.ts` | `worktree-command.test.ts`, `worktree-overlay.test.ts` |
| Late callbacks cannot restart stopped work | wake epoch fence | `director-wake-fence.test.ts` |
| Late UI confirmation/editor cannot act on a changed tree | `worktree-overlay.ts` (`revalidate` after every awaited confirm/editor) | `worktree-overlay.test.ts: a late confirmation or editor cannot act on a changed tree` |

## Commands and results

Run from `agent/extensions/workflow`.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node --experimental-transform-types --test director-tree-control.test.ts director-resume.test.ts worktree-command.test.ts director-wake-fence.test.ts director-command-lifecycle.test.ts` | pass (part of the 169-test focused run and the 2941-test package run) |

## Remaining gaps

- Abort drain uncertainty is recorded by the custody blocker; a live
  end-to-end abort was not exercised in this sandbox.
