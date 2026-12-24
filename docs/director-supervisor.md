# Director supervisor

Status: engineering preview. Deterministic and package gates are green; live
provider/Terminal acceptance is **NOT RUN** and the default-enable release gate
stays blocked (see [Live acceptance](#live-acceptance-not-run)).

## Ownership

```text
Operator / Director authoring LLM
  -> normal roadmap review + ONE explicit human approval
  -> Director root session (same session from approval to delivery)
       Director LLM  = semantic decisions only (plan fit, failure diagnosis,
                       replan/escalate, meaningful questions)
       Supervisor    = ONE serialized coordination owner
         | canonical root record: DirectorRun row (versioned, append-only)
         | pure core: director-supervisor.ts (operation/decision/hold)
         | admission: director-recovery-admission.ts (total table)
         | gates: directorAcceptanceGate + directorCustodyReleaseGate
         +-- Planner adapter    -> native Planner <-> Reviewer
         +-- Orchestrator adapter -> native Orchestrator <-> Builder
         +-- future Researcher adapter (NOT implemented)
       Projections = status, TODO, worktree overlay, situation brief
```

One fact has one authority:

| Fact | Authority | Never inferred from |
|---|---|---|
| Roadmap bytes, order, gate, entitlement | approval record + root run | prose, filename |
| Milestone stage, attempts, counters | root `DirectorRun` row | live handle, node label, TODO |
| One admitted operation | supervisor record (`run/ref/role/attempt/turn/operation`) | "no refusal" |
| One pending decision | row stage + report + decision id | a sent message |
| Live ownership, leases | runtime child + manager-stamped lease | stored `running` |
| Native roster, accepted rows | Orchestrator run record + `nativeProof` | model summary |
| Mutation custody | custody fence + verified drain | pause, missing handle |

The supervisor record (`director-supervisor.ts`) is the pure logical core. It
is versioned (`DIRECTOR_SUPERVISOR_VERSION = 1`), fail-closed on restore, and
holds at most one active operation, one pending decision and one hold. It never
holds live handles or timers.

## Legal transitions

`reduceDirectorSupervisor(record, event)` is total over:

| Event | Admitted only when | Produces |
|---|---|---|
| `run_replaced` | run is not terminal, no active operation, no pending decision | new run, persist |
| `operation_admitted` | no hold, no other active operation, run/row/attempt/turn match | active operation, start effect |
| `operation_advanced` | matching operation id, forward stage | stage update |
| `operation_settled` | matching operation id | operation cleared |
| `decision_recorded` | no pending decision (same id is a no-op), row exists, not hard-held | pending decision + model/human hold, deliver effect |
| `decision_delivered` | matching decision id | delivery attempt count |
| `decision_exhausted` | matching decision id | durable recoverable-failure hold + operator wake |
| `decision_consumed` | matching decision id | decision and its hold cleared |
| `hold_set` | no different hard hold | hold replaced |
| `hold_cleared` | exact expected kind, no pending decision | hold cleared |
| `milestone_closed` | no operation, no decision, allowed hold, row exists | closed run row |

A refused event returns `{ok:false, code, reason}` and leaves the record
byte-identical. A duplicate of the same operation/decision is a semantic no-op
with no revision bump. Terminal runs are absorbing. Disposition is derived
(`directorDisposition`), never stored twice.

## Decision contract

A decision is `{id, ref, kind, attemptId?, turnToken?, createdAt, delivery}` with
`kind` one of `question`, `plan_assessment`, `result_assessment`,
`review_failure`, `ambiguous_failure`, `human_gate`.

- The decision is recorded (and, in the runtime, the situation brief is built)
  **before** any send.
- Exactly one decision is pending at a time; a newer one never silently
  replaces an older unconsumed one.
- The initial wake and every nudge share one fence: session epoch, pause
  allowance, auto-stop allowance, exact attempt and turn. The durable row is the
  fallback when the live child was released; a missing handle is not a newer
  attempt.
- Acknowledgement is a committed matching transition, never a sent message, a
  render or a timestamp.
- A throwing send is one bounded failed delivery. Exhaustion pauses the run on
  the exact row with `decision_delivery_exhausted`; `/director resume` is the
  legal recovery.
- A paused scope receives no automatic wake. The recorded failure decision may
  be delivered with explicit pause/stop allowance, which still re-checks the
  fence.

## Failure matrix

| Condition | Default route |
|---|---|
| Transient transport/prompt failure before effect | bounded retry of the authorized operation; no replay of an applied effect |
| Provider failure after partial native work | reconcile native accepted rows + workspace first; native continuation on the exact plan, else fresh child only after drain |
| Review infrastructure failure | re-review the exact preserved plan via Planner/Reviewer; failed verdict kept as history |
| Review rejected / plan changed | targeted revision -> native review -> new exact artifact authorization |
| Question within authorized scope | Director answers with a recorded assumption |
| Materially ambiguous intent / irreversible action | human gate |
| Missing/invalid/stale report | typed recovery; reconcile exact child/turn/proof; never fall back to older authority |
| No fresh activity | observe exact receipt + owned descendants; safe drain; retry only with positive safe-replay evidence |
| Auth/quota/model unavailable | stop provider work, name the deepest failing route, ask the operator; no silent model switch. After the operator changes profile/role/model/thinking, the root selection reconciles every live owner and the next eligible request uses it; the same exhausted route stays blocked until the failing role's effective route actually changes |
| Git/index drift, unconfirmed custody, policy denial | no auto retry or mutation; show the exact authority/reconciliation needed |
| Explicit pause/abort | fence progression; abort leaves open work UNDONE and surfaces custody uncertainty |
| Budget exhaustion / impossible requirement | block with evidence; skip is explicit and the final run is `incomplete` |

## Operator playbook

1. **Inspect**: `/director status` is read-only and derives from the root record
   plus the exact child/native activity. It names the current reason, the next
   expected event and the legal actions.
2. **Pause**: root Escape or `/director pause` (or a scoped worktree pause).
   Pause is not a release of mutation custody; an enclosing hold blocks resume
   of its descendants.
3. **Resume** after the cause is fixed: `/director resume` (a saved failure
   re-admits the exact plan; a cold interruption is re-admitted, never claimed
   as the same session reopened).
4. **Retry** starts a fresh bounded attempt on the same plan when native
   continuation is unavailable.
5. **Skip** closes the milestone UNDONE. It is never success; dependants need a
   valid decision and the final run is `incomplete`.
6. **Abort** only after the owner is drained or you explicitly confirm the
   external shutdown. An abort request with an unconfirmed drain keeps the
   fence.
7. **Custody unconfirmed**: `/director abort` rechecks; an operator-only
   confirmation records verified external release. The model cannot grant it.
8. **Provider/quota**: switch profile/role/model/thinking yourself (`/profile`,
   `/role`, `/model`, thinking), then resume. The change propagates through the
   live tree without restarting sessions; the Director never switches silently,
   and a Director-only change cannot clear an unchanged exhausted worker route.

## Migration and rollback

- Director run records keep version 2. v1 records are read as history: closed
  rows keep their disposition; open rows become `interrupted` and are not
  executable. No history is rewritten.
- The supervisor record is versioned and fail-closed. An unreadable newest
  record is preserved and blocked; it is never replaced by an older valid one.
- Restore is passive: `session_start` and `session_tree` share one decoder,
  interrupt live runs, release dead worktree nodes and never launch work or
  auto-prompt.
- Rollback: finish or explicitly block the current run, drain it, then start a
  fresh session on the previous engine. Never run two engines over one run and
  never downgrade active authority. A v3 active run is not executable by the
  old reader; it is presented as history.
- Engine selection is opt-in: `workflow.director.engine` resolves as
  `"legacy" | "supervisor"` with the usual defaults < global < project
  precedence. Absent, invalid or unreadable settings select the hardened legacy
  lane for a FRESH run and emit one selector diagnostic; they never select the
  Supervisor and never create authorization. An already-bound Supervisor run
  keeps its engine: a changed selector governs fresh runs only, and invalid
  settings on a bound run block progression with a typed recovery reason
  instead of falling back or throwing. The engine is pinned at authorization
  and is never swapped mid-run.
- Legacy reports without `nativeReceipt` remain readable history but cannot be
  accepted; a fresh Orchestrator run or an explicit UNDONE close is required.

## Researcher-ready boundary (NOT implemented)

A future isolated read-only Researcher would be a typed child adapter, not a
second Director run:

- new operation kind with the same `DirectorOperationKey` identity fields
  (`run/ref/role/attempt/turn/operation`),
- a durable artifact/receipt validated by the same acceptance pattern,
- pause/cancel/drain through the same scoped custody owner,
- provider/usage accounting at the adapter boundary,
- pending semantic decisions through the same single decision channel,
- the same total admission table and reconciliation events.

Constraints: max session-worktree depth stays 2, one active Director-owned
execution chain at a time, no source-mutation tools inherited by a read-only
role, and no pre-approval authoring child unless an explicit authoring scope is
authorized. No research code, role, web call or special mode is added here.

## Verification results (2026-12-13, this checkout)

| Command | Result |
| --- | --- |
| `npm --prefix agent/extensions/workflow run typecheck` | exit 0 |
| `npm --prefix agent/extensions/workflow test` | **2825 tests, 2825 pass, 0 fail** |
| `npm test` (root scripts) | **223 tests, 223 pass, 0 fail** |
| `npm run verify -- --packages workflow` | **1/1 package passed** (146 files packed) |
| `git diff --check` | clean |

Structural measurements (not quality claims): baseline `index.ts` 34,969 lines
-> 35,228 lines (+259 net, including guards, receipts and the shared restore
decoder); one new pure module (`director-supervisor.ts`, 11 tests) and one new
TODO-independent admission table test set. *Superseded on 2026-12-14: see the
current structural state and verification below.*

Known limitations *(as of 2026-12-13; superseded by the 2026-12-14 record
below)*: the runtime still had several `directorRun` write sites in `index.ts`;
the supervisor record was the pure core and gate authority, not yet the only
persisted record; mechanical next-milestone auto-start still used a model wake.

## Live acceptance (NOT RUN)

No authorized isolated Terminal/Preview run with a real provider was executed in
this environment. The following are **NOT RUN**, not passed:

- fresh `/director` -> authored roadmap -> native review -> one approval ->
  two milestones (one Planner question + reviewer revision, two Build rows) ->
  final success;
- real transient provider failure, leaf/root pause/resume, user stop, reload
  with a failed review, profile change, native resume/re-admission, delayed
  terminal receipt;
- Windows/POSIX path alias and narrow Terminal layout.

Consequence: this code is ready for preview but is **not declared
production-ready**, and the fresh-run feature flag stays opt-in until those
checks are performed and recorded.

## Verification results (2026-12-14, this checkout)

| Command | Result |
| --- | --- |
| `npm --prefix agent/extensions/workflow run typecheck` | exit 0 |
| `npm --prefix agent/extensions/workflow run check:policy` | 104/104 checks passed |
| `npm --prefix agent/extensions/workflow run check:read-policy` | all read/folder policy checks passed |
| `npm --prefix agent/extensions/workflow test` | **2874 tests, 2874 pass, 0 fail, 0 skipped** |
| `npm test` (root scripts) | **223 tests, 223 pass, 0 fail** |
| `npm run verify -- --packages workflow` | **1/1 package passed** (151 files packed) |
| `git diff --check` | clean (one LF→CRLF advisory on a new test file) |

Current structural state (measured, not a quality claim): `index.ts` is 36,147
lines; the only `directorRun =` assignments are the ONE writer helper
(`commitDirectorRun`, 66 call sites) and the serialized runtime store; there
are 14 `supervisorApply` call sites and 30 `directorEngineBound` gates. The 11
`wakeDirectorWithDecision` call sites are inert on a Supervisor-bound run
unless the committed delivery effect sets `supervisorDelivery`, so no legacy
wake/retry path executes the same run and there is no second scheduler behind
the flag. The legacy lane remains as the isolated rollback lane; it is not
deleted while live parity is unproven.

Row 8 evidence (deterministic factory, not live): a two-milestone trace drives
`director_start` → host-admitted Planner → real v2 `plan_ready` → recorded
`plan_assessment` → `director_approve` → Orchestrator through its own native
tools to an accepted run → terminal `run_end` joined with an independently
observed roster → persisted receipt → `director_accept` → second milestone →
`complete`, with zero mechanical Director verbs. The trace exposed and fixed a
real cross-child bug: a successor child inherited the previous child's
settlement cursor, which could hide its own terminal report by entry-id
collision; a new attempt now starts at the beginning of its own branch.

Status of the engineering handoff: **ENGINEERING COMPLETE (opt-in candidate) /
LIVE ACCEPTANCE BLOCKED / NOT PRODUCTION READY**. The operator checklist above
is unchanged and NOT RUN.

## Row 9 architecture inventory (2026-12-14)

The Supervisor lane was re-inventoried against the legacy lane before any
deletion. Full table, owners and line anchors:
`docs/verification-2026-12-14-supervisor-architecture.md`.

- **One authority.** `directorSupervisorRecord` is the canonical record;
  `directorRun` is a derived view kept equal to `record.run` while bound.
  `commitDirectorRun` refuses a Supervisor-lane replacement and never persists;
  the only persistence is the runtime store append (`persistState` with the
  encoded envelope).
- **One queue.** The runtime serializes mutations on one tail and effects on
  one mailbox. Host progression is one coalesced microtask drain; a signal
  during a tick is a recheck, not a second driver.
- **One decision channel.** `recordSupervisorDecision` is the only producer of
  `decision_recorded`; the legacy wake chain is fenced on the Supervisor lane
  and only the committed delivery effect may bypass that fence.
- **Legacy producers retained.** `directorAutoStop` and
  `stopDirectorAutomaticRepetition` are still reachable on the Supervisor lane
  and feed status/overlay text. They were NOT gated or deleted: that needs a
  completed positive/negative parity trace, and the acceptance-loop matrix is
  still NOT RUN. The settlement observer (`directorContinuation`) is shared by
  both lanes, not a Supervisor duplicate.
- **Guard.** `supervisor-architecture.test.ts` proves the four invariants
  (zero reachable reducer bypasses, one durable decision channel, no Runtime
  replacement per revision, no independent recovery driver).
- **Correction, not rewrite.** The 2026-12-14 paragraph above says 14
  `supervisorApply` sites, 30 engine gates and 11 wake sites; the current tree
  measures 51, 67 and 10 (66 `commitDirectorRun` sites unchanged). The earlier
  figures remain as history.
- Only the never-read `DIRECTOR_SUPERVISOR_MAX_DECISIONS` export was deleted.
  The engine remains opt-in and the rollback lane intact.

## Sealed incomplete failure decisions (2026-12-23)

The Supervisor lane uses the same native classification for closure and
reporting. A sealed `incomplete` run whose roster is accepted plus disposed
(zero outstanding) is a delivered failure, not a wait. The verified failure is
recorded without a success receipt.

- The pending `result_assessment` for a failed row is consumed atomically by
  `attempt_reset` (retry) or `milestone_closed` (skip), including the
  `model_decision` hold owned by that exact decision. Stale, mismatched or
  unauthorized responses are refused before any mutation.
- `nextDirectorProgression` then admits the next step from the committed
  record; a refused automatic admission persists an explicit
  `operator_blocked` hold instead of leaving an idle run.
- `predecessor_failure_reconciled` and `predecessor_plan_reconciled` record a
  selected-branch predecessor handoff once without fabricating a success
  receipt; `predecessor_report_reconciled` remains the `run_end` success path.
- Custody blocker compare-and-set compares the complete owner binding
  including `nodeId`; a stale release or replacement is refused rather than
  clearing a successor's fence.

Verification: `docs/verification-2026-12-23-director-nested-recovery.md`.
