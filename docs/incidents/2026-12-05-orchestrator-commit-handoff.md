# Incident: Orchestrator parent never takes Git custody on `ask`

**Date:** 2026-12-05
**Status:** fixed on `fix/orchestrator-commit-handoff` (base `dev` `f9805719ca4952b0c1419549e8c3ea1627fc1bb2`)
**Evidence:** parent session `01a24042-71ac-7223-b9ba-bd883cdf8abf`, run `run-mx91c48o-orchestrator-work` (JSONL line numbers cited below).

## What happened

Row 1 required an exact `dev` integration merge before any later work. The analyzed
run ended **incomplete**, with 0 of 17 rows accepted, after all five work rounds
were spent on row 1. Two separate defects produced that outcome.

| Round | Evidence and result |
| --- | --- |
| 1 | Dispatch (line 399). The child ran `git merge --no-ff --no-commit` (463–465). The 2,700 s child deadline expired during a test run (751, 759). |
| 2 | Fresh retry with staging/commit assigned to the parent (781–784). Another 2,700 s timeout after launching the broad Workflow suite (1069, 1077). |
| 3 | Bounded verification; the report settled with two open child steps (1097, 1212). |
| 4 | Warm continuation repaired an early managed second-dispatch refusal and recorded focused checks (1224, 1328, 1336). |
| 5 | Baseline comparison; the evaluator blocked review on one cancelled **optional** regression and one inspection command that exited 2 (1347, 1387, 1390). |

The parent never called `orchestrator_accept`, never released the reported child,
and never attempted a parent Git write. It observed `HEAD=42838f2`,
`MERGE_HEAD=f9805719` and 11 unmerged paths, recorded row 1 `unresolved`, and
marked rows 2–17 `dependency_blocked` (1395, 1407–1412, 1492–1494). The run
ended `incomplete`.

The effective commit mode was `ask` (user confirmation; no private settings were
inspected).

## Root cause

Two independent defects:

1. **No parent Git handoff.** The retained `reported` child owns the worktree
   (`EXCLUSIVE_CHILD_PHASES` includes `reported`), so parent mutations are
   refused. The only guided exits were continue/retry/accept/skip; none takes
   custody for parent-owned Git work without spending a round. The child Git
   classifier also omitted `merge`, so the child itself opened the merge even
   though the parent owns the index.
2. **Accepted-row commit policy ignored `ask`/`never`.** `index.ts::autoCommitAcceptedRow`
   reached its Git path only when `commitConfig.mode === "allow"` and returned
   `undefined` for `ask` and `never` before any prompt or note. The manual
   `commitPolicyGate` dialog is a separate path that extension-internal Git calls
   never traverse. Even a successful acceptance would have committed nothing and
   asked nothing.

Supporting defects: the acceptance evaluator treated a cancelled optional step
and an incidental failed probe as in-scope blockers; warm continuation kept the
local TODOs but cleared the policy-refusal facts that explained them.

## Reproduction (before the fix)

Run on the repair base against the unmodified modules:

```
== child git classifier ==
"git merge --no-ff --no-commit <dev>"  childGitHistoryHit=null
"git -C . merge --no-commit dev"       childGitHistoryHit=null
"env git merge dev"                    childGitHistoryHit=null
== parent/child exclusion ==
childPhase=reported toolName=write -> {"refuse":true}
childPhase=reported toolName=bash  -> {"refuse":true}
== accepted-row commit ==
autoCommitAcceptedRow returns undefined for ask/never before any Git action or prompt.
```

`gitCommitPolicyHit("git merge …")` also returned `null`, confirming the parent
shell path was ungated. The regression suite
(`agent/extensions/workflow/orchestrator-commit-handoff.integration.test.ts`)
pins these behaviours.

## Fix

Delivered on `fix/orchestrator-commit-handoff`; see the sections below as the
implementation lands. The intended contract:

- The child never commits or mutates the index/history in any mode; recognized
  `merge`/`rebase`/`cherry-pick`/… forms are refused at the child gate.
- The parent takes custody through `orchestrator_git_handoff` (release), which
  preserves the report/TODO/evidence and spends no work round.
- Ordinary accepted rows follow `allow`/`ask`/`never` after verification;
  `ask` prompts once, `never` advances without writing Git.
- A plan that requires a real Git artifact is tracked separately; `prepare` /
  `finalize` own it and only proven finalization completes the row.

## Verification and NOT RUN

The repair worktree (`pi-orchestrator-commit-handoff`, base `f980571`) passes
`npm --prefix agent/extensions/workflow run typecheck` and the focused suites
listed in the plan. The real-factory cases prove: the parent `git merge` is
refused under allow/ask/never with no HEAD/index change; `ask` commits after one
approval and leaves the row uncommitted on denial; `never` advances uncommitted;
a required merge prepares, verifies, finalizes with the exact two parents and
unblocks the next row. Live provider/CLI/Desktop execution, a real TUI approval,
and the untouched Director merge remain NOT RUN by design.

## Direct Build and intentional boundaries

Direct Build has no child, no retained-worktree custody and no row acceptance;
its `ask` dialog applies only to model-initiated Git commands. The equivalent
task under Direct Build can therefore use the normal manual Git workflow. The
Orchestrator custody/consent split is deliberate: one writer at a time, the
child never commits, and a required artifact is proved by the parent before the
row completes.

## Bounded Build parity audit (2026-12-05)

Time-boxed in the repair worktree. This cites the existing
`docs/incidents/2026-12-03-orchestrator-build-parity.md` and
`orchestrator-build-parity-loop.integration.test.ts` rather than repeating
verified coverage. Static comparison plus the focused factory tests above.

| Dimension | Direct Build | Ordinary Child Build | Hosted/managed Build |
| --- | --- | --- | --- |
| Callable tools | host active set (`workflow-mode.ts`) | parent callable surface + `workflow_todo`, minus `orchestrator_*`/parent-only | explicit trusted host `tools` |
| Hooks/extensions | all loaded host extensions | parent tool-source extensions; `noExtensions: true` otherwise | managed guards only |
| Skills/context/settings | full host | child cwd context + skills; inherited user settings (file) | `noContextFiles: true`, in-memory settings |
| Role/model/thinking | `activeRole ?? roleForMode` | effective Builder role, session fallback, live reconcile | explicit trusted `modelRef` |
| Workspace/trust/policy | session cwd + host trust | row root; `projectTrusted` only when root === parent cwd | host-supplied identity/trust |
| Git ownership | model-managed under commit policy | **never commits**; parent owns index/history | parent-owned, same boundary |
| Lifecycle/verification | in-memory continuation, no rows | warm retention, admission cap, evidence/accept gate | strict abort/dispose, no legacy shortcut |

Intentional boundaries (not gaps): no recursive orchestration in a child; row
contract narrowing (`shellQuarantine`, `forbiddenTools`, no-shell); parent-only
Git; managed least privilege; no prompt templates/themes in a child.

Demonstrated gaps fixed here: acceptance commit ignored `ask`/`never`; a
required merge had no parent custody route; the child Git classifier omitted
`merge` and other index writers; optional diagnostics vetoed whole-row review;
warm continue lost the policy basis of a carried cancellation. Cross-root trust
is still forced to `false` for a non-primary row root (unchanged; follow-up),
and non-tool extension hooks are not inherited by a child (recorded follow-up,
not needed for this repair).

NOT RUN: a live provider/CLI/Desktop child, a real TUI approval dialog,
multi-root dispatch on a real host, and the untouched Director merge.
