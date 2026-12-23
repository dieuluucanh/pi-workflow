# Verification — Director nested liveness and predecessor reconciliation

Date: 2026-12-22 (UTC)

## Incident evidence

Root session `01a29b5b-70dc-745e-93a5-c97b536e6d36` (Director
`director-mxy1o4qb`) recorded three durable pauses with
`pause.kind = tracking_lost` and the reason
`the nested-run projection reports no owned work`:

- 02:10:03: row 6 was accepted at 02:10:00 and row 7 dispatched at 02:10:08.
- 02:28:07: row 10 was accepted at 02:28:05 and row 11 dispatched at 02:28:37.
- 03:35:21: row 3 was accepted at 03:35:16 and row 4 dispatched at 03:35:27.

At each sample the Orchestrator's native run was `idle` between its own turns
(`phase=idle` at 02:09:59, 03:35:16) and became `running` seconds later. The
root pause did not stop the tree: `orchestrator-545db8` wrote until 10:26 and
`orchestrator-c4f905` until 10:57, while `root.json` said `paused`. Both
Orchestrators finished 11/11 rows and produced `run_end`; neither report was
consumed. A resume at 03:26:45 reset the row and admitted `orchestrator-c4f905`
while `orchestrator-545db8` was still running, and the row kept the first run's
`nativeOrchestratorRunId` (`run-mxy1ze7j...`) although the successor's run was
`run-mxy5cp86...`.

## Invariants implemented

1. **Retained child is work.** `projectNestedRunState` counts the owner's live
   turn, a continuity decision parked for that turn, and a report-ready
   retained child as pending. A park caused by an owner pause is suspension,
   not progress. `projectNestedSelfPhase` lets a running Orchestrator run win
   over a released Build child's `idle`/`reported` phase.
2. **No loss from silence.** A negative, identity-matching projection is
   reconciled over a persisted window (default 90 s, at least three samples)
   before it becomes `tracking_lost`. A completely empty projection still
   fails immediately. The window is decided by the pure
   `nestedReconcileDecision`.
3. **No phantom pause.** A failure pause is not recorded while an owned
   descendant is executing or the retained child owns forward motion. The root
   worktree status also reports `running` while a descendant is active, even
   if an older durable phase says `paused`.
4. **Report before reset.** A saved predecessor's terminal `run_end` is
   cross-checked against that session's own run roster and consumed as the
   exact attempt's receipt before resume can retry or re-admit. A saved
   non-terminal Orchestrator run with open rows refuses re-admission with
   `predecessor_still_live`.
5. **No inherited native identity.** Retry and successor admission clear the
   predecessor's native run id, node id, receipt, last failure and waiting
   window.

## Checks run

- `npm run typecheck` (workflow package): pass.
- `director-nested-run-port.test.ts`, `director-run.test.ts`,
  `director-supervisor.test.ts`, `director-resume.test.ts`: 83 pass.
- `director-nested-custody.integration.test.ts` (full file): 53 pass,
  including the new report-handoff regression and the existing genuine
  `tracking_lost` regression (with the reconciliation window explicitly 0).
- Director loop/recovery/supervisor/tree/stall/continuity batch: 147 pass.
- Worktree model/store/session/view/overlay/outcome batch: 115 pass.
- Supervisor architecture, store, runtime and no-legacy guards: 32 pass.

## Follow-up evidence: three roots, three distinct causes

The three later sessions show the same user-visible shape (a paused Director
with mixed nested statuses) from different causes:

1. **`01a29c62-df97-7108-9844-b4c1c3bc234b` (root 063e5180)**: paused at
   07:44:48 with `no_report`. The row's current turn was `1-planner-1.3`,
   minted by `director_resume` at 07:44:48, while `consumedTurnToken` was
   `1-planner-1.1`. An observer armed for the older turn ran in the same
   instant and settled the successor turn before it could start. The Planner
   then produced `plan_ready` at 07:55:15 and its nested Reviewer reported, but
   the root was already paused. **Cause: the retained-turn observer was not
   fenced to its admitted attempt/turn.**
2. **`01a29c5f-83be-7514-816e-533a1befdf5e` (root 68318b)**: paused at
   07:38:43 and 08:12:20 with `tracking_lost` on Orchestrator
   `orchestrator-05c35f`. That child never created a native Orchestrator run:
   four `orchestrator_start` calls were rejected (invalid acceptance criterion;
   a machine check that disappeared after a rejected start). At 08:12:16/20
   its assistant turns ended with `stopReason: error`,
   `Connection error.: getaddrinfo ENOTFOUND opencode.ai`. The child session
   kept running, and a second Orchestrator (`orchestrator-6309f9`) was later
   admitted. **Cause: a provider error was reported as a lost nested run, and
   an empty native run was treated as proof of loss.**
3. **`01a29c5c-560f-7180-b94c-f53ba4b36fdb` (root f4359c)**: paused at
   08:12:21 with `stalled` on Orchestrator `orchestrator-29308f`. It had
   accepted rows 1 and 2 (Builders `096c98` at 07:57:53 and `019aaa` at
   07:59:39), then ended its turn without dispatching row 3. No descendant was
   active for the stall window, and the recovery decision said "the attempt
   produced no accepted nested work" even though two rows were accepted.
   **Cause: the Orchestrator did not re-arm its own continuation after the
   turn, and stall recovery read only the terminal settlement record.**

The observer fence, provider-error classification and stall-roster progress
were added after this evidence. The Orchestrator self-continuation gap (cause
3's first half) remains a design item: a turn that ends with open rows and no
active child currently has no bounded continuation owner.

## Residual limits

- The reconciliation sample count is memory-only; the window start is
  persisted on the row, so a reload can extend but not skip the window.
- A report that lands after a genuine hard-loss pause is consumed on the next
  resume; it does not auto-wake the paused root.
- Orphaned nested sessions are detected at resume/admission from their saved
  run record; there is no exhaustive startup sweep of every worktree node.
