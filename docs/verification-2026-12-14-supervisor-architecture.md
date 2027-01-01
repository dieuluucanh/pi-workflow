# Supervisor architecture inventory and guard — verification

Date: 2026-12-14 · Plan row 9: *Remove duplicate Supervisor-only lifecycle
machinery after credential-free parity* (`.pi/plans/2026-12-14-0503-workflow-supervisor-finalization.md`)
Baseline: `9b8c78faa60835bbb7924acb717a64662c79e99f` · Package: `@dieulc/workflow@0.19.0`
All changes in this report are uncommitted in `C:/Users/Lenovo/Projects/pi-worktrees/session-worktree`.

Companion records: `docs/verification-2026-12-14-supervisor-finalization.md`
(rows 1-8; not rewritten) and `docs/director-supervisor.md`.

Unrun checks are named **NOT RUN**. A static guard passing is not live acceptance.

## Scope and honest parity status

The parity-proof row (row 8) is **INCOMPLETE**: the two-milestone trace, the
packed-SDK test and the reducer generator pass, but targeted revision/native
re-review, the full failure matrix inside the acceptance loop, Terminal/PTY and
real-provider acceptance are NOT RUN (see the companion record).

Consequently this row applied the plan's own rule: *delete only when the
positive AND negative parity traces for that exact candidate pass; otherwise
retain and report why.* One fully-unreferenced Supervisor constant was deleted.
Every other Supervisor/legacy lifecycle owner was retained, because deleting a
reachable producer without a completed parity trace would be an unproven
behavior change, and deleting the legacy lane would break the isolated
rollback the plan requires.

## Pre/post writer and dependency inventory

Counts are from the current working tree (`grep` over
`agent/extensions/workflow/index.ts` unless noted).

### Authorities

| Fact / authority | Owner | Persistence | Reachable on the Supervisor lane |
| --- | --- | --- | --- |
| `directorRun` (derived run view) | `index.ts:1455`; written only by `commitDirectorRun` (`:1501`), the runtime store append (`:1669`) and passive restore (`:28370`, `:28372`) | via the canonical envelope | yes, but it is `record.run` while bound |
| `directorSupervisorRecord` (canonical logical record) | `index.ts:1457`; assigned only in `commitDirectorRun` (`:1515`), `supervisorRuntimeFor` (`:1668`), `applyDirectorBranchEntry` (`:28298`, `:28311`, `:28325`, `:28338`, `:28348`) and `enterDirectorRoute` (`:33792`) | one `persistState({directorRun: envelope})` at `index.ts:1652` | yes |
| `directorSupervisorRuntime` (serialized mutation boundary) | `index.ts:1463`; constructed once in `supervisorRuntimeFor` (`:1636`); disposed in `disposeDirectorSupervisorRuntime` (`:1546`), `advanceDirectorRuntimeGeneration` (`:1557`) and restore (`:28300`, `:28340`) | no persistence (the record is) | yes |
| `directorEngineBound` (pinned engine) | `index.ts:1461` | re-derived at restore | yes |
| Legacy engine selection / rollback | `index.ts:28358` restore branch | persisted mode/run entries | legacy lane only |

### Queues and timer owners

| Queue / timer | Owner | Notes |
| --- | --- | --- |
| Mutation serialization tail | `director-supervisor-runtime.ts` `tail` | one promise chain; no lock across an effect |
| Effect mailbox | `director-supervisor-runtime.ts` `effectTail` / `effectPending` | `dispatch` awaits; `commitSync` drains inline only when idle |
| Host-progression coalescer | `index.ts:1767-1768`, `:1858-1866` | one `queueMicrotask` drain; a signal during a tick is a recheck |
| Legacy settlement observer | `index.ts:3077` `directorContinuation`; created at `:2792` (`observeDirectorSettlement`), cancelled at `:2588`, `:2842`, `:3337`, `:15179`, `:22045`, `:22648`, `:26709`, `:29283` | SHARED by both lanes (nested-Orchestrator observation); not Supervisor-only |
| Stall watchdog | `stall-watch.ts:96` | shared |
| Child-turn timer | `director-turn.ts:218` | shared |
| Review flush timer | `index.ts:5913` | Review display, not Director lifecycle |

### Legacy wake / auto-stop / retry / counter producers

| Producer | Owner | Call sites | Supervisor-lane behavior |
| --- | --- | --- | --- |
| `wakeDirectorWithDecision` | `index.ts:2411` | 10 (`:1721`, `:2837`, `:2875`, `:2911`, `:2973`, `:3432`, `:3533`, `:23773`, `:25459`, `:26722`) | fenced at `:2426`; only `:1721` (`supervisorDelivery: true`, the committed delivery effect) may run |
| `directorWakeFence` / `directorWakeAllowed` | `index.ts:2096` / `:2103` | shared fence for wake and nudge | still the fence for the one legal delivery |
| `directorAutoStop` + `stopDirectorAutomaticRepetition` + `clearDirectorAutoStop` | `index.ts:3120`, `:3161`, `:3207` | 6 producers (`:2860`, `:2893`, `:2934`, `:3389`, `:25290`, `:26489`), 8 clears | **still reachable on the Supervisor lane** (memory-only display/recovery state) — retained, see below |
| `directorStallRecoveries` | `index.ts:3131` | one recovery per row per process | shared; memory-only |
| `directorFeedbackBaseline` | `index.ts:3133` | feedback loop baseline | shared |
| Attempt identity / retry counters | durable row (`attempts`, `currentAttemptId`) + reducer events `attempt_reset` (`director-supervisor.ts:865`), `attempt_outcome_recorded` (`:893`), `attempt_identity_recorded` (`:943`) | typed channel | yes |

### Status / TODO / overlay sources

| Projection | Source | Consumers |
| --- | --- | --- |
| Status | `updateStatusIfBound` (`index.ts:34142`, 88 call sites) + `directorRootStatus` (`director-run.ts:64`, called at `index.ts:6347`) | status line, tools, UI |
| TODO | `syncDirectorTodos` (`index.ts:23172`) reads `directorRun` | 5 call sites (`:24899`, `:26712`, `:26856`, `:26915`, `:26930`) |
| Situation brief | `situationBrief` (`director-recovery.ts:350`) | `index.ts:2867`, `:2903` (legacy failure brief) |
| Worktree overlay | `worktree-overlay.ts` | independent of the Director ledger |

### Corrections to earlier claims (history preserved)

`docs/director-supervisor.md`'s 2026-12-14 structural paragraph recorded
"14 `supervisorApply` call sites", "30 `directorEngineBound` gates" and "11
`wakeDirectorWithDecision` call sites". Re-measured on this tree:
**51** `supervisorApply(` call sites, **67** `directorEngineBound` occurrences,
**10** wake call sites, still **66** `commitDirectorRun(` call sites. The earlier
numbers are left in place as the historical record; these are the current ones.

## Deletions (positive + negative trace passed)

| Candidate | Positive trace | Negative trace | Result |
| --- | --- | --- | --- |
| `DIRECTOR_SUPERVISOR_MAX_DECISIONS` (`director-supervisor.ts`, exported, never read in any production or test file) | typecheck and the full Workflow suite pass after removal | `grep -rn DIRECTOR_SUPERVISOR_MAX_DECISIONS` over the package returns nothing | **deleted** |
| duplicate `director-recovery.test.ts` entry in the package `test` script | the suite runs the file once and passes | the test list now has no duplicate | **deduped** |

## Retentions (no completed parity trace)

| Retained | Reason |
| --- | --- |
| Legacy wake chain (`wakeDirectorWithDecision` + wake fence + continuity) | It is the isolated rollback lane and the shared nudge path; on the Supervisor lane it is already fenced. Deleting it would remove rollback, which the plan forbids, and there is no live parity to justify it. |
| `directorAutoStop` / `stopDirectorAutomaticRepetition` producers | Still reachable on the Supervisor lane and feeds status/overlay text. Gating them needs a positive trace (the typed decision/hold still surfaces the same failure) and a negative trace (legacy auto-stop cannot fire); the acceptance-loop matrix that would prove this is NOT RUN. |
| `directorContinuation` settlement observer | Shared by both lanes (nested Orchestrator observation); not a Supervisor duplicate. |
| `directorRun` derived view next to `directorSupervisorRecord` | `commitDirectorRun` already refuses a Supervisor-lane replacement and does not persist; the view is read by projections. Removing the variable needs the remaining writer families from row 3/7, which the companion record lists as incomplete. |
| `directorDisposition` (exported, used by the reducer tests as an oracle) | Test oracle, not lifecycle machinery; deleting it would remove an independent check. |
| Legacy engine and its timers | Required rollback lane; retirement is plan step 11, gated on live parity and operator authorization. |

## Architecture guard

New `agent/extensions/workflow/supervisor-architecture.test.ts` (registered in
the package test list) asserts from the production source and the reducer:

1. **Zero reachable reducer bypasses** — `directorRun` is assigned only in
   `commitDirectorRun`, `supervisorRuntimeFor` and `applyDirectorBranchEntry`;
   `directorSupervisorRecord` only in those plus `enterDirectorRoute`;
   `commitDirectorRun` never calls `persistState` and keeps the terminal-only
   clear guard.
2. **One durable decision channel** — exactly one `decision_recorded` producer
   in `index.ts`, inside `recordSupervisorDecision`; no other production module
   emits that event; the reducer refuses a second pending decision.
3. **No Runtime replacement per revision** — exactly one
   `createDirectorSupervisorRuntime(` call, inside `supervisorRuntimeFor`;
   runtime assignment/dispose only at the session/branch/mode fence and restore.
4. **No independent recovery driver** — `directorProgressNext` is called only
   from itself and `scheduleDirectorProgress`; the Supervisor gate precedes
   `coordinator.wake` in `wakeDirectorWithDecision`; `supervisorDelivery: true`
   appears exactly once, in the committed delivery effect.

Focused result: **4/4 pass** (`node --experimental-transform-types --test supervisor-architecture.test.ts`).

## Verification commands (this candidate)

| Command | Result |
| --- | --- |
| `npm --prefix agent/extensions/workflow run typecheck` | exit 0 |
| `npm --prefix agent/extensions/workflow run check:read-policy` | all read/folder policy checks passed |
| `npm --prefix agent/extensions/workflow run check:policy` | **100/104** (FAIL 2b, 3f, 13a, 13c: settings-persistence checks against the real user profile; same environment failures recorded in the companion report, unrelated to this row) |
| `npm --prefix agent/extensions/workflow test` | **2928 tests, 2927 pass, 0 fail, 1 todo** |
| `npm test` (root) | **223/223 pass** |
| `npm run verify -- --packages workflow` | **1/1 package passed** (153 files packed) |
| `npm run test:terminal-orchestrator` | static gate PASS; stock CLI probe **NOT RUN** (`spawnSync pi ENOENT`); live PTY/provider **NOT RUN** |
| `git diff --check` | exit 0 |

## NOT RUN

- Targeted revision + native re-review, the full failure matrix, dropped
  settle/wake, exhaustion/rearm, stale owner/tree/branch and unconfirmed-drain
  cases inside the acceptance loop: **NOT RUN** (row 8 partial).
- Real Terminal/PTY narrow-viewport run and real-provider Preview acceptance:
  **NOT RUN** (needs an authorized isolated Preview, disposable project state
  and an approved spend limit).
- Legacy-lane retirement: **NOT RUN / blocked** on live parity and operator
  authorization (plan step 11).

The engine remains opt-in, the rollback lane is intact, and no completion of the
finalization plan is claimed.

## Row 11 retirement inventory and rollback checklist (2026-12-15, read-only)

Status: **inventory only, zero deletions.** Retirement remains `policy_undone`:
live parity on the packed candidate is not established (A1–A13 are NOT RUN in
this session), the worktree has no committed baseline, and retirement needs a
separate operator-authorized plan. This section extends the inventory above; it
does not authorize deletion. Line numbers below are the ones already recorded in
that inventory, not a new measurement.

### Guards (non-negotiable)

- Never reinterpret an active v3 envelope as legacy. An old reader presents it
  as history; it never becomes execution authority again.
- Never run two engines over one authority.
- No deletion without BOTH a positive parity trace (the behavior still works
  through the typed channel) and a negative trace (the old path cannot fire).
- Rollback drains/blocks the candidate and starts fresh on the previous
  known-good package.

### Deletion candidates

Each row names the recorded owner, what it persists, whether it is reachable on
the Supervisor lane, and the two traces required before deletion. Status is
BLOCKED until both traces are recorded.

| Candidate | Owner (recorded) | Persistence | Reachable on Supervisor lane | Positive trace required | Negative trace required | Status |
| --- | --- | --- | --- | --- | --- | --- |
| Legacy wake chain | `wakeDirectorWithDecision` `index.ts:2411`; fence `:2096`/`:2103` | none (wake only) | only the committed delivery (`supervisorDelivery: true`) | the typed decision/hold surfaces the same failure text and status | the legacy wake cannot deliver or nudge while Supervisor-bound | BLOCKED |
| `directorAutoStop` producers | `index.ts:3120`, `:3161`, `:3207` (6 producers, 8 clears) | memory-only display/recovery | yes | the typed decision/hold surfaces the same operator-visible reason | a legacy auto-stop cannot fire or clear a Supervisor decision | BLOCKED |
| `directorRun` derived view | `index.ts:1455`; writers `commitDirectorRun` `:1501`, runtime `:1669`, restore `:28370` | via the canonical envelope | yes (read-only view) | every projection reads the same values from `record.run` | no Supervisor-lane writer assigns `directorRun` | BLOCKED (writer families remain) |
| Legacy timers / continuity | child-turn timer `director-turn.ts:218`; stall watchdog `stall-watch.ts:96`; continuity schedule | none | shared | host progression covers the same condition deterministically | the timer cannot admit, settle or nudge while bound | BLOCKED |
| Legacy engine + rollback lane | `index.ts` restore branch `:28358` | persisted mode/run entries | rollback only | ordinary Plan/Review/Direct Build/top-level Orchestrator unchanged | Supervisor never binds to a legacy-authority run | BLOCKED (rollback required) |
| Obsolete aliases | `DIRECTOR_SUPERVISOR_MAX_DECISIONS` (deleted); duplicate test-script entry (deduped) | n/a | n/a | the suite passes after removal | no production or test reference | DONE (see Deletions above) |

### Rollback checklist

1. Keep `workflow.director.engine` opt-in; never default-enable.
2. `directorEngineBound` is pinned per run; a run is never re-interpreted under
   the other engine.
3. Preserve the previous known-good package identity and the exact v3 envelope
   evidence.
4. On a failure/cap: stop, preserve custody and evidence, drain the candidate,
   and only then start a fresh session on the previous engine.
5. Remove disposable Preview settings only after evidence is archived.
6. Re-run the ordinary modes (Plan/Review/Direct Build/top-level Orchestrator)
   after any deletion, plus a live smoke with the operator.
7. Record every deletion with its two traces. An untracked file has no git
   restore path, so archive it before deletion in any future authorized plan.

### Retirement disposition

Row 11 is reported `policy_undone`, not accepted: live parity is not evidenced
in this session and there is no operator authorization for retirement. No source
file was deleted.
