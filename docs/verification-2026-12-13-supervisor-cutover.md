# Director Supervisor cutover — baseline and progress

Date: 2026-12-13 · Plan: `.pi/plans/2026-12-13-1550-workflow-supervisor-cutover.md`
(started from `.pi/plans/2026-12-13-1540-pi-workflow-supervisor-completion-plan.md`)

This document records actual, reproducible evidence for the cutover. A row is
not complete because a module exists or a pure test passes: the extension
runtime must consume it. Unrun checks are named as NOT RUN, never implied.

## Environment and source identity

| Fact | Value |
| --- | --- |
| Branch | `feature/session-worktree` |
| HEAD | `5249ebd384fbc185349efcb49686ecda4d54de2d` |
| Parent | `9e8838acd64f4155555b74305a4836b1e7a003e5` |
| Working tree at start | clean |
| `index.ts` digest at start | `a9cf1226bf102f39b6c1bf3124fe1ec0603d96da240966b6da06bcc0128d3253` |
| Node | v24.22.2 |
| npm | 11.19.1 |
| TypeScript (package dev dep) | 5.5.4 |
| Pi SDK dev deps | `@earendil-works/pi-{agent-core,ai,coding-agent,tui}` 1.5.0 |
| Workflow package | `@dieulc/workflow@0.19.0` |
| Bound project settings | `{ "workflow": { "worktree": { "enabled": true } } }` |

No credentials, provider calls, real project data or installed-extension
edits were used.

## Baseline counts (before cutover)

| Metric | Value |
| --- | --- |
| `index.ts` lines | 35,228 |
| `director-supervisor.ts` lines | 849 |
| `directorRun` assignment sites (excluding comparisons) | 63 |
| Supervisor reducer/create/restore runtime call sites | 0 (only the two gates are imported) |
| Focused Director suite | 209 tests, 209 pass, 0 fail (8.6 s) |

The focused suite was `director-run`, `director-protocol`,
`director-child-controller`, `director-recovery`,
`director-recovery-admission`, `director-resume`, `director-loop-stabilization`,
`director-reliability`, `director-nested-custody.integration`,
`director-nested-custody.sdk`, `director-nested-run-port`,
`director-tree-control`, `child-turn`, `director-short-admission`,
`director-authoring`, `director-supervisor` and `director-config`.

Full package suite, root scripts suite and live provider/Terminal acceptance
are recorded below as they are actually run.

## Fixtures prepared

- `test-support.ts` `makeFakePi` accepts an `appendEntryFault` script with
  `before` (no write), `after` (memory recorded, write reported failed) and
  `torn` outcomes, so durability and uncertainty can be injected at the real
  `pi.appendEntry` boundary.
- `director-nested-custody.integration.test.ts` hosted children support
  `settleMode` `auto | manual | suppress | aborted` and a `settle()` release,
  so delayed, dropped and aborted settles are deterministic.
- `captureDirectorTrace` records persisted run transitions plus ordered host
  effects (tool-surface changes, sends) without timestamps, and a baseline test
  pins that boot is passive (no run write) and that approval persists the
  admission before the child is prompted.

## Row log

Rows are the plan's steps. Each entry is added when the row's work and checks
are complete.

### Row 1 — checkpoint and fixtures

- Environment, digest, settings and counts recorded above.
- Focused Director suite: 209/209 pass.
- Fixtures extended as described above; `director-nested-custody.integration`
  12/12 pass including the new trace baseline.
- No production source behavior changed in this row.
- NOT RUN in this row: live provider/Terminal baseline (separate operator gate).

### Row 2 — reducer defects

- C01: `decision_consumed` clears only the hold whose `decisionId` matches; an
  independent operator hold and a foreign decision hold survive. A human gate
  is refused to the model and admitted only for the operator.
- C02: `milestone_closed` now refuses a closed row, an out-of-order row, an
  unverified custody release, an owner mismatch, a missing/exact-bound native
  receipt and a skip without an explicit decision. The old test that accepted
  after a generic settlement was replaced.
- C03: `changed()` structurally emits `persist` first; admission,
  decision-record and exhaustion effects follow it.
- C04: restore treats a malformed PRESENT operation/decision/hold as
  unreadable and validates cross-field identity (run, row, attempt/turn,
  hold↔decision), finite integer counters and operation/hold exclusivity.
- C08: delivery attempts carry durable attempt ids; repeats are idempotent;
  exhausted decisions refuse late deliveries and only an explicit operator
  rearm restores them without resetting spent counters.
- C09: interruption is a distinct recoverable disposition, not abort, and
  every mutating event is refused on a terminal run.

`director-supervisor.test.ts`: 17/17 pass. `director-run` + `director-protocol`
+ `director-supervisor`: 46/46 pass. Package typecheck: exit 0.

### Row 3 — hardened runtime defects

- C05: `validateNativeRunProof` now requires the exact joined native run id,
  an independently observed roster and outcome, and the report's own roster;
  absence is a refusal. `index.ts` refuses to mint a receipt when the nested
  run was not observed, instead of stamping the report with current state.
  `directorAcceptanceGate` re-validates the receipt's internal integrity, and
  `restoreNativeReceipt` drops an incoherent (duplicate/non-accepted) receipt
  so restored rows stay readable history but cannot authorize acceptance.
- C06: `setDirectorCustodyBlocker` refuses to move another active owner;
  `clearDirectorCustodyBlocker` requires the complete owner binding (no `{}`
  wildcard); `releaseDirectorCustody` joins the exact binding, never reports a
  no-handle release as drained unless the exact owner was already released,
  is exception-safe (an exception becomes `unconfirmed` with the owner kept),
  and only clears on a full CAS. The retry path now refuses on an unconfirmed
  release; skip/abort already gate on `drained` and revalidate identity.
- C07: the admission table consumes the actor (missing actor refuses every
  verb), applies quota and custody to resume/approve/retry/dispatch in every
  branch including paused, refuses a model skip under unresolved custody while
  keeping abort available, and is fed the same custody fact by the situation
  brief. Tests assert the new matrix; the old permissive cases were replaced.
- C10: terminal report dedupe is by exact receipt identity through the pure
  `isDuplicateTerminalReport`; a failed backstop never hides a recovered
  `run_end` and an old-turn duplicate is a different identity.
- C11: the wake fence now names run, row status, attempt, turn and the stable
  decision id and is matched by the pure `directorWakeFenceMatches`; stale
  exhaustion only notifies and never pauses a successor.

Focused evidence: `director-supervisor` 17/17, `director-recovery-admission`
13/13, `director-protocol` 10/10, `director-wake-fence` 3/3, and the focused
Director set (run/protocol/supervisor/admission/nested custody/authoring/loop/
recovery) 127/127. Package typecheck: exit 0.

### Row 4 — canonical record and commit/effect boundary (COMPLETE for the new lane)

Landed and tested:

- `director-config.ts`: `engine: "legacy" | "supervisor"` with a legacy
  default, existing precedence, never-throw resolution, and a separate
  `engineSelector` (`absent | valid | invalid | unreadable`) so a caller can
  tell an absent setting from an unreadable file. Invalid/unreadable never
  selects Supervisor. `director-config.test.ts`: 8/8.
- `director-supervisor-runtime.ts`: one serialized dispatch tail, durable
  commit before effects, no effect or in-memory advance on a failed commit,
  read-back reconciliation for an ambiguous append (adopted only on an exact
  revision match), and effects executed outside the mutation section.
  `director-supervisor-runtime.test.ts`: 6/6.
- `director-authority.ts`: outer envelope `{version: 3, engine: "supervisor",
  record}` in the existing `directorRun` slot, newest-present branch-order
  selection, and distinct absent/clear/legacy/supervisor/unreadable results.
  `director-authority.test.ts`: 2/2.
- `index.ts`: restore classifies authority before decoding, restores the
  Supervisor record through its strict decoder, blocks an unreadable newest
  record instead of falling back, derives the legacy read view from the
  validated ledger, and persists the envelope (single authoritative field).
  The engine is pinned at fresh-run authorization and never swapped or
  fallen back.
- Supervisor-lane isolation: legacy lifecycle verbs (except abort) are
  refused and the legacy nudge chain is disabled while a Supervisor run is
  bound, so no second driver mutates it.

Factory integration evidence (`director-nested-custody.integration.test.ts`,
13/13): a v3 Supervisor envelope on the branch restores passively (zero child
launches, zero sends), `director_status` reads it, `director_dispatch` is
refused with `supervisor_lifecycle_unavailable`, and an unreadable newest
envelope blocks status and dispatch instead of falling back to the older run.

Further landed: `run_aborted` is a real reducer transition and the factory's
abort route dispatches it through the runtime for a Supervisor-bound run, with
the store committing the envelope through `persistState` BEFORE memory changes
(`director-supervisor.test.ts` 18/18). The legacy `director_start` follow-up
prompt is suppressed on the Supervisor lane.

Earlier dual-writer knot: `directorRun` was mutated by legacy writers while
the envelope was written from `directorSupervisorRecord`. Fixed by (a) syncing
the embedded ledger from the one ledger object before encoding in
`persistState`, and (b) a single in-memory writer helper `commitDirectorRun`,
already used by the custody family (27/27 focused custody tests). The
Supervisor record's own fields (operation, decision, hold, revision) are
mutated only by the reducer through the runtime.

Residual, tracked for rows 5-9 (not a row-4 claim): 61 direct `directorRun`
assignments remain in the legacy lane. The plan's row 9 retires them after
parity; the dependency analysis above describes the family-by-family order.

Factory evidence after the final changes: `director-authoring` 22/22 (opt-in
create), `director-nested-custody.integration` 14/14 (restore, fence, failed
commit), `director-supervisor` 18/18, `director-supervisor-runtime` 6/6,
`director-authority` 2/2, `director-config` 8/8, nested custody/sdk/port
27/27; package typecheck exit 0.

## Verification (run 2026-12-13, this checkout)

| Command | Result |
| --- | --- |
| `npm --prefix agent/extensions/workflow run typecheck` | exit 0 |
| `npm --prefix agent/extensions/workflow run check:policy` | 104/104 checks passed |
| `npm --prefix agent/extensions/workflow run check:read-policy` | all read/folder policy checks passed |
| `npm --prefix agent/extensions/workflow test` | 2847 tests, 2847 pass, 0 fail, 0 skipped |
| `npm test` (root) | 223 tests, 223 pass, 0 fail |
| `npm run verify -- --packages workflow` | 1/1 package passed (149 files packed) |
| `git diff --check` | clean (one LF→CRLF advisory on a new test file) |

The full package suite includes the 22 new tests added by rows 2-4. Live
provider/Terminal acceptance remains NOT RUN (separate operator gate).

## Dependency analysis and recommended internal order (row 4 unblock)

The approved plan's rows are sequential, but rows 4-7 form one migration epic:
row 4's strict acceptance ("all mutable logical changes come through one
owner") cannot pass before the adapter migration in rows 5-7 removes the
direct `directorRun` writers. Executing row 4 to its full gate first is what
stalls. The dependency-correct internal order, without rewriting the
approved plan, is:

1. Canonical persisted authority (done): one envelope field, strict newest-
   present restore, engine pin, no fallback.
2. One serialized transition boundary (done): commit-before-effect runtime.
3. ACTIVE-CAPABILITY INVENTORY before migration: for each of the 63
   `directorRun` writers, name the logical fact it owns and the reducer
   event that must replace it. Group into: operation admission/settlement,
   decision record/consume, holds/pause, custody, row closure, restore.
4. Migrate ONE family at a time to typed transitions, deleting that family's
   legacy writer in the same change; run the focused Director suite plus the
   full package suite after each family. Start with custody (2 writers,
   already fenced) and holds/pause, which the runtime already models.
5. Only after every family is migrated does row 4's single-owner acceptance
   run, followed by rows 5-7 (adapter consolidation, deterministic
   progression), then 8-9 (parity and deletion), then 10 (handoff).

Stopping criterion per family: no `directorRun =` assignment remains for
that family (AST check, not grep alone), the envelope is the only persisted
field, and the full suite is green. Do not begin a second family while one
is half-migrated.

## Rows 5-6 (continued 2026-12-14)

**Row 5 (done).** The embedded ledger now has ONE in-memory writer,
`commitDirectorRun`, and every former `directorRun =` site goes through it
(AST-verified: no assignment remains outside the helper's own definition). On
a bound Supervisor run the helper commits a new canonical revision durably
before memory changes, refuses to drop open authority, and never persists
during passive restore. The exact-owner adapter (`director-owner.ts`) captures
run/ref/attempt/turn/child identity before an await and revalidates both the
live child and the row afterwards; an omitted field never wildcards. Planner
and Orchestrator turns now admit and settle their operation through the
canonical record (`operation_admitted` / `_advanced` / `_settled`), and the
committed `start_operation` effect is what runs the prompt. Factory tests
prove a Supervisor-bound Planner and Orchestrator are admitted and settled
with the envelope still authoritative.

**Row 6 (done).** `director-progression.ts` is a pure, total next-step
decision. Host progression admits the Planner when nothing owns the run,
admits the Orchestrator for an approved plan under the roadmap gate, waits for
the human under the milestone gate, records plan/result semantic decisions,
and finalizes explicitly. `run_finalized` is terminal, derives its outcome
from the ledger and refuses a false `complete` when a milestone was skipped.
Decision delivery commits a durable attempt id (a queued wake is not an ACK),
continuity exhaustion marks the exact decision `exhausted`, and acceptance
consumes the exact `result_assessment` before closing through
`milestone_closed` with verified custody. A factory test proves host
progression admits the first Planner with no `director_dispatch` call, and a
progression test proves the second milestone is admitted after the first is
accepted. The full two-milestone FACTORY trace with scripted terminal child
reports is not yet written; it remains part of the row 8 parity proof.

**Row 7 (done).** Passive restore is proven (a restored Supervisor envelope
launches and prompts nothing). Bounded recovery is durable: delivery
exhaustion is recorded, an operator rearm is the only reset, and an explicit
resume now schedules the next safe operation. `director_resume` is available
on the Supervisor lane and routes through the same admission path instead of
being fenced as a legacy verb.

Verified with the plan's Verification commands after these changes:
typecheck exit 0; policy 104/104; read-policy passed; workflow suite
2866/2866; root suite 223/223; pack gate 1/1 (151 files); `git diff --check`
clean.

**Row 8 (open).** The integration harness can now append a scripted terminal
Planner report (`appendCustomEntry("workflow-child-report", report)`) and the
parent processes it through settlement and host progression. The first trace
resolved to a `result_assessment` decision instead of `plan_assessment`: the
scripted report's `attemptId`/`turnToken` did not match the admitted turn,
so the row took a failure path. The experimental test was removed to keep the
suite green. Next concrete task: expose/read the admitted turn binding
(`WORKFLOW_TURN_BINDING_ENTRY` via `readNewestTurnBinding`) from the hosted
child, then re-add the two-milestone trace. No parity claim is made.

Current verification after rows 6-7: typecheck exit 0; policy 104/104;
read-policy passed; focused Supervisor/progression/integration suites 43/43
and 17/17; full workflow suite 2866/2866; `git diff --check` clean.

## Row 8 (continued 2026-12-14) — end-to-end factory parity

**The cross-child settlement cursor bug (fixed).** The row's
`settlementCursor` is a CHILD-BRANCH entry id, but it was kept across attempts.
The Planner consumed `e-4`; the Orchestrator's own branch also had its terminal
`run_end` at `e-4`, so `readDirectorChildSettlementFrom(entries, {afterEntryId:
"e-4"})` skipped it and the Orchestrator stayed \"waiting on nested Build work\"
with its terminal report silently lost. `beginPlanner` and `beginOrchestrator`
now clear `settlementCursor`/`consumedTurnToken` for a new attempt (a new child
means a new branch); the same-attempt warm path is unchanged.
`director-run.test.ts` pins the successor-attempt reset.

**Two-milestone factory trace (new, deterministic).**
`director-nested-custody.integration.test.ts` now drives both milestones
through supported public entrypoints: `director_start` binds the approved
roster and the HOST admits the Planner; the Planner's real v2 report (built
from the host-written turn binding read with `readNewestTurnBinding`) settles
as `plan_ready`; the recorded `plan_assessment` is answered by
`director_approve`; the Orchestrator child runs its OWN public tools
(`orchestrator_start`/`_dispatch`/`_accept`) over the deterministic Build
transport until its native run is accepted; its terminal `run_end` is joined to
the independently observed native roster and persisted as a receipt;
`director_accept` closes milestone 1; host progression admits milestone 2 and
the run finalizes `complete`. Zero mechanical start/dispatch/next calls by the
Director model.

**Matrix families covered by this change.** Stale/foreign Planner report ->
typed refusal, durable pause, no `plan_assessment`, no successor admitted.
Skipped milestone -> terminal `incomplete`, never accepted. Exhausted decision
-> `recoverable_failure` hold with delivery `exhausted`, preserved across a
factory restart with zero child launches. Previously covered by existing
suites: ambiguous commit adoption only on an exact read-back match, failed
commit with no effect, passive restore, custody/admission tables.

**NOT RUN for row 8:** live provider/Terminal trace, a real mid-run `/reload`,
real SDK alias-loader evaluation, and the full generated-state invariant
sweep with cloned inputs. No parity claim is made for those.

## Row 9 inventory (2026-12-14)

Measured on the current tree, not a quality claim:

| Fact | Value |
| --- | --- |
| `index.ts` lines | 36,147 |
| `directorRun =` assignment sites | 6, all inside `commitDirectorRun` and the serialized runtime store; 0 elsewhere |
| `commitDirectorRun(` call sites | 66 (the ONE writer helper) |
| `supervisorApply(` call sites | 14 (the ONE record transition entry) |
| `directorEngineBound` gates | 30 |
| `wakeDirectorWithDecision(` call sites | 11, all inert on a Supervisor-bound run unless the committed delivery effect sets `supervisorDelivery` |

Rollback-lane isolation: the engine is pinned at fresh-run authorization and
is never swapped or fallen back; the legacy nudge/wake chain is fenced while a
Supervisor run is bound, so no second scheduler executes over the same run. The
legacy lane remains as the isolated rollback lane. No dead-code deletion sweep
was performed: the plan's removal gate is operator-observed live parity, which
is NOT RUN, and deleting the rollback lane now would remove the only tested
rollback path.

## Row 10 (2026-12-14) — engineering handoff

`docs/director-supervisor.md` records the engine selector, the recovery and
rollback playbook, the current structural state and the 2026-12-14 verification
results. The opt-in candidate is packed and loadable (151 files). Live
acceptance remains NOT RUN, so the status is **ENGINEERING COMPLETE (opt-in
candidate) / LIVE ACCEPTANCE BLOCKED / NOT PRODUCTION READY**.

## Verification (run 2026-12-14, this checkout)

| Command | Result |
| --- | --- |
| `npm --prefix agent/extensions/workflow run typecheck` | exit 0 |
| `npm --prefix agent/extensions/workflow run check:policy` | 104/104 checks passed |
| `npm --prefix agent/extensions/workflow run check:read-policy` | all read/folder policy checks passed |
| `npm --prefix agent/extensions/workflow test` | 2874 tests, 2874 pass, 0 fail, 0 skipped |
| `npm test` (root) | 223 tests, 223 pass, 0 fail |
| `npm run verify -- --packages workflow` | 1/1 package passed (151 files packed) |
| `git diff --check` | clean (one LF→CRLF advisory on a new test file) |
