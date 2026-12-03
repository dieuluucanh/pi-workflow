# Incident: dispatch prose silently banned shell on a row (2026-12-02)

**Status:** open in this branch until the fixes in the approval plan land.
**Scope:** standalone Workflow Orchestrator, in-process Build child.
**Evidence:** the user's session transcript is private; the line-anchored
timeline below is preserved without model reasoning, settings or command output.

## Summary

A dispatch instruction contained the scoped clause
`no shell search writes or sed/cat`. The same instruction required an unpiped
Node test batch, typecheck, package closure and `git diff --check`. Workflow
matched the two words `no shell` and applied a row-wide no-shell contract.

`setRowContract` then persisted that inferred contract as if the row had
declared it. The rest of the instruction still asked for shell verification, so
the child could not run its required checks. A corrected fresh retry inherited
the persisted ban; the row never ran a command.

## Timeline (line numbers from the session JSONL)

| Lines | Event |
| --- | --- |
| 201–203 | Run started with plain-string steps. Row contract was empty and the row had no machine checklist. |
| 2972–2975 | Round 1/5 dispatched. The instruction contained the scoped clause above **and** required shell verification. The first running snapshot already reported `shellQuarantine:true`. |
| 3121–3125 | First report: 5/6 child TODOs complete, verification cancelled, 0 commands. The wake reached the parent. |
| 3152–3155 | Round 2/5: one fresh retry with corrected instructions. The new child still inherited the persisted ban. |
| 3261–3266 | Second report: 10/12 complete, two verification steps cancelled, 0 commands. The second wake also reached the parent. |
| 3275–3284 | The parent traced the persisted restriction in the loaded extension, found 3 rounds left, and stopped to ask for permission. |
| 3288–3333 | The user switched to direct Build. The first executable test batch found a real slash-command classification bug; it was fixed and 85/85 focused tests passed. |

This was not a provider hang, an attempt-cap refusal, a dropped wake or a human
acceptance gate. The supported tools had no way to distinguish a mistaken
prose-derived ban from an intentional row restriction.

## Root cause

`dispatchOrchestratorRow` called `detectNoShellInstruction` on the whole
instruction and mapped a match through `applyNoShellContract`, then
`setRowContract` wrote the result into the persisted row. Retry and operator
paths reuse that contract, so a fresh child cannot regain shell.

## Distinctions preserved by the fix

| Concept | Purpose | Lifetime |
| --- | --- | --- |
| Row `shellQuarantine` / `forbiddenTools` | Intentional no-shell row permission | Declared row contract |
| Session shell guard | Stop shell after repeated timeouts/invalid deadlines | Current execution; user/new prompt resets |
| Shell command timeout | Bound one command | One tool call |
| Child round deadline | Bound one Build child turn | One round |

Tool permissions will come only from the row declaration supplied at
`orchestrator_start` (validated and intersected with host policy). Prose stays
advisory. A bare standalone `No shell.` line with no structured declaration is a
typed preflight refusal, never a silent permission change. Read-only, quoted,
fenced and log-marked examples are ordinary prose.
