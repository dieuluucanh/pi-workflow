# Director supervisor refactor — Step 1 baseline and characterization

Date: 2026-12-13 · Repository: `dieuluucanh/pi-workflow` · Worktree: isolated
session worktree (not the installed extension used by the executing Pi process)

## Environment

| Fact | Value |
| --- | --- |
| Git HEAD | `9e8838acd64f4155555b74305a4836b1e7a003e5` (reference snapshot) |
| Worktree state | clean at baseline (`git status --porcelain` empty) |
| Node | v24.22.2 (`engines.node >= 22.19.0`) |
| TypeScript | 5.5.4 |
| Pi SDK dev deps | `@earendil-works/pi-{agent-core,ai,coding-agent,tui}` 1.5.0 |
| Workflow package | `@dieulc/workflow@0.19.0` |
| `npm --prefix agent/extensions/workflow run typecheck` | exit 0, no output |
| Director-focused test subset | 188 tests, 188 pass, 0 fail (9.1 s) |

The focused subset was `director-run`, `director-protocol`,
`director-child-controller`, `director-recovery`,
`director-recovery-admission`, `director-resume`,
`director-loop-stabilization`, `director-reliability`,
`director-nested-custody.integration`, `director-nested-custody.sdk`,
`director-nested-run-port`, `director-tree-control`, `child-turn`,
`director-short-admission`, `director-authoring`.

Known failures at baseline: none in that subset. Full package suite, root
scripts suite and live provider/Terminal runs are recorded separately below
(`NOT RUN` until executed).

## Director writer / owner map (actual checkout)

`index.ts` is the extension factory (~34,969 lines). The complete assignment
map was audited by source anchors; the load-bearing owners are:

| State | Writers | Persistence |
| --- | --- | --- |
| `directorRun` (root logical ledger) | `setDirectorMode` 11278, `/director` route 13902/14189, admission 1865-1896 and 23703-24764, pause 2361/2463/2509, settlement 22686-23038, resume 21215-21386, custody 20711-20777, retry 23331-23536, accept/skip/abort 24926-24998, restore 26493/27277 | `persistState()` (11020) appends a `workflow` entry |
| `directorChild` / `directorChildSession` / `directorChildNodeId` | admission 23806/24733, release 20942-21072, restore/shutdown 27074 | live handles only |
| `directorContinuation` (retained observer) | admission 1957, cancel 1869/1985/1997/2388/20967/24927/24994/27074 | memory only |
| `directorContinuity` (nudge coordinator) | `directorContinuityFor` 1550-1600 via `wakeDirectorWithDecision` 1729-1807 | memory only |
| `directorAutoStop` / `directorAutoStopNotified` | 2242 / 2263 / 2281-2282 | memory only (explicitly non-persistent) |
| Custody fence | `setDirectorCustodyBlocker` 20676, `clearDirectorCustodyBlocker` 20729, `custodyFence` 1427 | row `custodyBlocker` via `persistState` |
| Attempt/turn identity | `launchDirectorChildTurn` 1875, `recordAttemptOutcome`, resume 21340 | row `currentAttemptId`/`currentTurnToken` |

Readers/derivations: status (`updateStatus` 4335), TODOs (`syncDirectorTodos`
22083), worktree projection (`refreshWorktreeWidget` 5398), admission
(`directorAdmissionFor` 23551), recovery text (`directorChildDiagnostic` 20600).

The same logical fact is therefore represented in at least: the durable row
(status/counters/attempt identity), the live controller (`state()`), the
retained observer, the nudge coordinator fingerprint and memory-only auto-stop.
This is the duplicate ownership the plan targets.

## Risk characterization (A01-A15)

Status: `confirmed` = current source shows the risk; `repaired` = historical
fix present and covered; `not reproduced` = static risk did not materialize in
the inspected path.

| ID | Status | Evidence |
| --- | --- | --- |
| A01 | repaired | Persistent child sessions + file-based settlement reader (`readDirectorChildSettlementFrom`, director-protocol.ts); `director-nested-custody.sdk.test.ts` green. |
| A02 | repaired / partial | Tool composition and review authority exist (`parent-tool-composition.ts`, review routing); no contradiction reproduced in the focused subset. |
| A03 | confirmed | Writer map above: logical phase/counters/attempt identity in row + live controller + continuity fingerprint + memory-only auto-stop. |
| A04 | confirmed | `wakeDirectorWithDecision` 1755-1786 builds the expected attempt/turn from the durable row (live first) but compares only against `directorChild?.state()`; after release the wake is dropped. |
| A05 | confirmed | Initial send guard (1774-1795) checks epoch/attempt/turn/ref; nudge send (1554-1577) checks only auto-stop/paused. `orchestrator-continuity.ts` 134/158 do not catch send throws; `onExhausted` only notifies (1507-1519, 1591-1600). |
| A06 | confirmed | `accept` (24900-24931), `skip` (24957-24969) and `abort` (24984-24998) `await releaseDirectorCustody(...)` but ignore its `drained` result and do not re-check run identity before closing. |
| A07 | confirmed | `nativeProof` has no producer (`buildWorkflowReport` input lacks it; `writeRunEndReport` never sets it) and `parseWorkflowReport` drops it. `reportRowsAllAccepted` (director-protocol.ts 620-626) trusts the supplied nonempty roster. |
| A08 | confirmed | `director-recovery-admission.ts` is a positive table but the live adapter (23551-23589) and runtime eligibility (23852-23889) add checks; absence of refusal is treated as admission. |
| A09 | confirmed | `director-resume.ts` can resolve `reopen` while the live handler re-admits (21252-21446); warm selection and review/custody state can diverge. |
| A10 | confirmed | `observeDirectorSettlement` (director-turn.ts 197-311) samples descendant activity without re-reading settlement on each sample. |
| A11 | confirmed | `session_start` resets and normalizes Director state (26179-26801); `session_tree` keeps prior-branch state, discards the decoded mode and does not release worktree nodes (27211-27363). |
| A12 | confirmed | `closeDirectorMilestone` (director-run.ts 1176-1215) treats `accepted OR skipped` as settled → `complete`; no production path sets `incomplete`. |
| A13 | repaired | Manager-stamped `Symbol.for` lease (`director-nested-run-port.ts`) with leaf-to-parent drain; integration tests green. |
| A14 | repaired / fixtures | Failure pause/resume, situation channel and reload recovery patches are present; they are reused as fixtures, not removed. |
| A15 | partial | `launchDirectorTurn` (director-turn.ts 74-152) binds before prompt and the outcome handler catches errors, but exceptions are swallowed silently. |

## Characterization fixture

The reproducible harness is the existing explicit-inventory tests plus new
cases added in `director-protocol.test.ts`, `director-run.test.ts` and
`director-supervisor.test.ts`. Every new case names the risk id it
characterizes and is registered in the package `scripts.test` inventory.
Traces identify actor, event, revision, attempt, turn, owner and stage.

## Metrics captured at baseline

| Metric | Baseline |
| --- | --- |
| Director-specific modules | 24 `director-*.ts` files (plus related child/worktree modules) |
| `index.ts` size | 34,969 lines |
| Independent logical-state owners | 5 (row, live controller, observer, continuity fingerprint, auto-stop) |
| Director lifecycle timers | retained observer + nudge coordinator + stall watch + worktree ticker |
| Focused Director tests | 188 passing |

Normal-mode baselines (interactive Plan/Review, Direct Build, top-level
Orchestrator, Director authoring/approval and two sequential milestones) are
covered by the existing suites; live two-milestone evidence is `NOT RUN` in
this environment and recorded in Step 10.
