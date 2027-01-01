# Director mode (experimental)

Director is a **root-session** mode for a human-approved roadmap. The human
approves one roadmap; the Director session then dispatches a **Planner**
(depth 1, Plan mode) and an **Orchestrator** (depth 1, Orchestrator mode) per
milestone, reusing the existing `plan <> review` and `orchestrator <> build`
loops. The Director is **not** a child session: the human's session is the
Director root. Maximum worktree depth is 2
(`root → planner → reviewer`, `root → orchestrator → builder`).

## Roles and the recovery invariant

| Layer | Decides | Escalates |
|---|---|---|
| Child (Planner/Builder) | its task, plan revisions, its tools | blockers, questions, failures with a report |
| Orchestrator | rows, retry/skip/hold, child repair | milestone acceptance, cap exhaustion, plan-level changes |
| Director | resume, retry, feedback, delegate-review, skip, abort | profile/model switch, Git, final acceptance proof |
| Operator | profile/model, credentials, Git, final approval | - |

The auto-stop after a typed failure is a **repetition fence**, not an
authorization fence: it prevents the harness from running the same thing again
automatically, but the Director's own deliberate recovery verb (or the
operator's) releases it. A recorded failure decision may wake a paused run; the
wake still checks the epoch, attempt and turn. The Director can never switch
profile or model - that is the operator's action - but it names the exhausted
model and blocking session and resumes the exact session once the operator has
switched. Recovery is bounded by the existing `plan <> reviewer` and
`orchestrator <> build` budgets, one resume per attempt and the feedback cap;
no new timeout or watchdog is added.

## Entry and authoring

- `/director` enters the **visible Director mode in its authoring phase**: the
  footer/badge says `🎬 director`, the Director role model applies, and the
  tool, shell and write authority is Plan's (only `.pi/plans/` writes,
  verification-only shell, read-only TODOs). Write the roadmap to
  `.pi/plans/<stamp>-director-<slug>.md`; the `-director-` filename is the
  routing convention.
- The ordinary Plan↔Review loop is reused verbatim: the reviewer audits the
  roadmap, may require revisions (`plan_revision_done`), and the session stays
  in Director mode throughout. Review still owns its own turn.
- **One approval starts the Director run — there is no execution chooser.**
  Approving the roadmap (native question, browser, or `/handoff approve`)
  records the Director origin, validates the `.pi/plans/` path and
  `-director-` basename, re-checks the whole-file hash, and starts the run in
  the SAME root session: the run is created `ready`, the execution tools are
  applied, and exactly one `director_start` follow-up is sent. The generic
  Orchestrator/Direct Build questionnaire is never opened for a Director
  roadmap.
- A misnamed or invalid roadmap, an edited-after-approval file, or an
  unproven legacy approval starts nothing: the decision is retired and you
  re-present the roadmap with `/review <path>` for a fresh approval.
- After approval `director_start` validates the roadmap file hash and binds
  one milestone per roadmap phase.

## Mode cycle and model pickers

- **Terminal** hosts cycle `Default → Director → Plan → Orchestrator → Build →
  Default` on Tab, `Ctrl+Alt+P` and `/workflow-cycle`. Director is first
  because a Terminal user drafts a roadmap before anything else.
- **Desktop** (and any non-Terminal host) keeps the four-mode ring
  `Default → Plan → Orchestrator → Build`; the published mode choices are
  unchanged.
- `/role` and `/profile` show **Director before Planner**, then the remaining
  roles in their existing order. Older `roles.json`/`profiles.json` files
  without a Director entry still get the built-in role and inherited profile
  slot; the files are not rewritten just to show the tab.
- A bound Director run keeps its execution tools in **every** phase
  (`ready`, `running`, `paused`, `complete`, `incomplete`, `interrupted`).
  Authoring another roadmap after a bound run needs a fresh session; there is
  no reset or implicit replacement. Leaving Director is refused while the run
  is `running`/`paused` or a child has exclusive custody; a settled run does
  not block Tab.

### Tree-wide selection change

An operator profile/role/model/thinking choice at a Director root is a
property of the whole managed tree, not just the root session. One bounded
selection snapshot (profile choice including explicit `none`, effective
provider/model/thinking per role, optional routing/thinking override,
monotonic revision) is resolved from the same base roles, profile overlay and
override for launch, preview, live change and recovery. The root owns it and
distributes it through the retained child's owner lease; that owner forwards it
to its own Builder (Orchestrator) or Reviewer (Planner).

- Profile activation/`none`, editing/renaming/deleting the active profile and
  provider retargeting refresh the tree; editing an inactive profile or only
  changing the future default leaves it alone. Explicit `none` survives reload
  even when a default profile is configured.
- `/role set` refreshes assignments (and explains when the active profile masks
  the edit); `/role use X` routes the tree to X's effective model and thinking;
  `/role use auto` clears forced routing.
- Explicit `/model`/picker/cycle preserves each role's thinking where supported
  and clamps it to the chosen model; explicit thinking applies the chosen level
  across the tree, clamped per model. SDK thinking events caused by a model
  switch are not operator intent.
- Same sessions, attempts, approvals, tools and pause state are retained. The
  in-flight provider request finishes; the next eligible request (including the
  first request after pause/resume or inside an ongoing tool loop) uses the new
  selection. A waiting coordinator is eligible; a settling child starts its
  successor on the latest revision. Rapid A → B → C changes are serialized by
  revision so stale completions cannot win.
- Refusals (registry miss, missing auth, unsupported SDK) name the affected
  session and retained route, keep the desired selection for later
  reconciliation, and never write a child choice to global defaults. One
  consolidated root notice plus per-owner `workflow-model-switch` audit entries
  carry previous/requested/applied model and level, revision and outcome.
- Older sessions and v1 lineage without a selection entry stay readable: the
  launch model/profile fallback remains, and no held work is auto-resumed.

## Terminal verification (preview)

`pi-preview "$HOME/Projects/pi-worktrees/session-worktree" "$HOME/Projects/pi-mobile"`
loads this checkout's extension sources into an isolated agent directory. With
no suggestion list or overlay open, tap Tab through the five footer states and
back to Default (Tab must still accept an open completion). Open `/role` and a
`/profile` editor and confirm Director precedes Planner (cancel without
saving). In a disposable workspace, run `/director`, author a `-director-`
roadmap, watch Review return to Director, and approve it once: there must be no
Orchestrator/Direct Build chooser, no new root session, and the same session
continues to the Director kickoff. Do not reseed the preview, copy auth, or
modify stable profiles just to see Director.

## Gates

`workflow.director.gate`:

- `roadmap` (default) — one human approval up front; milestones run without a
  second sheet.
- `milestone` — `director_approve` renders an Approve/Deny sheet per milestone
  before the Orchestrator is dispatched.

## Tools

During authoring, the Director uses Plan's tool/shell/write authority. Once a
run is bound, it has only bounded read-only inspection, questions and the
registered `director_*` controls; model-driven shell, file writes, Explorer
and unmanaged third-party tools are denied, and `/commit` is unavailable.
The parent tools are: `director_start`, `director_dispatch`,
`director_answer`, `director_feedback`, `director_approve`, `director_accept`,
`director_status`, `director_review`, `director_delegate_review`,
`director_retry`, `director_skip`, `director_abort`, `director_steer`.
`director_review` reviews the Director **roadmap/high-level plan** through the
normal writable review flow: Reviewer Revisions are appended to the roadmap and
the Director may revise the roadmap body. It never reviews a child plan. Any
completed review changes the roadmap hash (even an approve with no required
changes), so a bound run then refuses dispatch/approve with `roadmap_changed`
and requires a fresh session. `director_delegate_review <milestone-ref>` (and
`/director delegate-review <ref>`) delegates a manual `/review` to the retained
Planner child; the child's Reviewer appends revisions to the child plan and its
next `plan_ready` report records the result. The child's automatic `agent_end`
handoff remains the automatic review. `director_review` has no
`plan_revision_done`/`orchestrator_*`; accepted-row auto-commit remains
Orchestrator-only. `director_steer` delivers
one bounded instruction to the live child (queued while it is paused and
rendered as a `workflow-director-transcript` entry); `/director pause`,
`/director resume` and `/director steer <text>` expose the same controls.

## Loop

1. `director_dispatch` creates the Planner child and prompts the milestone
   kickoff (milestone text, roadmap path/excerpt, review required).
2. The Planner asks through `questionnaire`. The question is appended to its own
   session (`workflow-child-question`) and the worktree node pauses.
   `director_answer` answers from the roadmap and records the assumption in the
   milestone notes; routine implementation questions are not escalated to the
   human. A second open question is refused.
3. The Planner runs the Plan↔Review loop and writes a `plan_ready` report
   (`workflow-child-report`) carrying the whole-file `planHash` and
   `planHashBody`.
4. `director_approve` re-reads the plan and requires
   `planHash === row.planHash`; a changed plan dispatches nothing. It creates the
   Orchestrator child with `planPath`/`planHash`; a nested Orchestrator may not
   adopt another plan.
5. The Orchestrator runs the ordinary Orchestrator↔Build loop. A nested
   Orchestrator never commits. The deferred `DirectorCommitRequest` bridge is
   **inactive** in this version: no request is generated and no request is
   applied (see Commit bridge below).
6. `director_accept` consumes the validated `run_end` for the exact
   attempt/turn/child, closes the milestone **accepted**, and advances.
   Acceptance records verified completion; it does **not** stage or commit (the
   human operator can use `/commit` after the bound run is drained). Any legacy `commitRequests` payload is ignored
   and recorded as a bounded `director_commit_requests_ignored` note.
   `director_skip` closes it **UNDONE**; it is never accepted.

## Bounds, failure and recovery

`workflow.director` keeps structural/runtime bounds only: `maxMilestones` 12 and
`stallTimeoutMs` 1,200,000 (the silence window, 60000–7200000; raised to the
session's shell cap plus 60 s). There is **no wall-clock attempt deadline**:
`plannerTimeoutMs` and `orchestratorTimeoutMs` are inert in existing files. The
former per-milestone interaction ceilings (`maxPlannerAttempts`,
`maxOrchestratorAttempts`, `maxQuestionsPerMilestone`,
`maxPlanFeedbackRounds`, `maxReviewAttempts`, `maxReviewRetries`) were removed.
Counters are still recorded as observations and never gate a valid next step.
An old settings file that still contains those keys is inert: the reader reads
only known keys, emits no new diagnostic and writes nothing. The change is
recorded in this document and the Workflow CHANGELOG.

**Engine selector (opt-in).** `workflow.director.engine` is `"legacy"`
(default, hardened) or `"supervisor"`. The usual defaults < global < project
precedence applies; an absent, invalid or unreadable value selects the legacy
lane for a fresh run and never creates authorization. The engine is pinned when
a run is authorized: changing the setting affects fresh runs only, and an
already-bound Supervisor run keeps its engine (invalid settings there block
progression with a typed reason instead of falling back). Roll back by finishing
or explicitly blocking the run, draining it, then starting a fresh session on
the previous engine; never downgrade active authority and never run two engines
over one run.

- **Successful interactions are unlimited.** A Planner may take as many question
  batches and warm feedback rounds as the work needs; the root may launch
  further Planners/Orchestrators and re-audit the exact artifact without a
  lifetime ceiling. This is not permission to replay a failure: see the next
  rule.
- **Automatic repetition stops after a failure.** A typed launch or settlement
  failure, or a feedback round that returns the same unresolved plan body, stops
  automatic repetition for the current run/milestone/attempt/turn (or artifact).
  No decision wake or new audit is scheduled; one notification and
  `director_status` explain the blocker. Model `director_retry`/`director_review`
  and equivalent launch/feedback paths are refused until the matching operator
  verb is used: `/director retry` for coordinator recovery and `/director review`
  for the exact artifact. The retry resets the row once but never launches,
  approves or accepts. A later failure stops again; there is no lifetime retry
  limit. The stop is memory-only (like the pause epoch); a reload keeps the
  durable `failed`/`interrupted` status or review verdict but never resumes a
  child or wakes a model.
- **Attempt counters are observations.** `beginPlanner`/`beginOrchestrator`
  record a reservation before the prompt; a confirmed non-start (factory
  refusal, missing handle or a refused turn binding) restores the prior row
  status without refunding the attempt id, so an id is not recycled and history
  is not rewritten. A dispatched `failed`/`interrupted` row is never silently
  reset: `director_dispatch` refuses with `retry_required` and points at
  `director_retry`.
- **Activity bounds the child, not a total deadline.** `workflow.director.stallTimeoutMs`
  (default 20 minutes, 60000–7200000) is the silence window. Every child event
  renews it; the effective window is raised to the session's shell cap plus
  60 s, so a legitimate long command is not a stall. A paused child does not
  accumulate stall time. `plannerTimeoutMs`/`orchestratorTimeoutMs` are inert
  in existing files: a productive child may run as long as it keeps working.
- **Stall recovery is bounded.** When a retained child has no forward motion
  (no direct event and no depth≥1 node in `starting`/`running`/`settling`), the
  row is failed, custody is drained, and the runtime retries **once** in the
  same row only when the attempt left accepted nested work and the row is still
  the first unresolved row. Refusals, no progress, a second stall, and an
  unverified custody release all stop and deliver exactly one wake naming
  `/director retry`. The recovery starts a fresh Orchestrator on the same
  reviewed plan; it never accepts and its instructions say to verify existing
  work before redoing it.
- **Settlement consults the phase.** `paused` → the row keeps its status and
  the warm child survives; `question_pending` / `plan_ready` → the recorded
  settlement; anything else → `failed` + `no_report` **plus** the diagnostic.
  The reducer no longer invents a wall-clock `timeout`; a restored legacy
  `timeout` phase is still readable and retryable.
- **A current report is drained before a new turn.** `resume`, `answer` and
  `feedback` read and record a settlement that is already current for the
  paused attempt/turn before minting a new token. The incident's `.2` report is
  therefore recorded instead of being discarded as `stale_attempt` when a
  resume would have stamped `.3`.
- **Blocked is derived, never stored.** A durable `failed`/`interrupted` row
  with no live child (or the memory-only auto-stop) makes the footer,
  `/director status`, `director_status` and the worktree summary say `blocked`
  and name the exact verb. The incident's saved `phase: "running"` record is
  therefore honest after a reload without any write. `failMilestone` clears
  `waitingFor` and `openQuestion`.
- **A failure carries evidence:** phase, attempts, node/last tool, the child's
  last assistant text and the absolute child session file (read from the
  persisted JSONL) appear in the tool text, `details` and `director_status`.
- A run closed with UNDONE work is terminal `incomplete`: `director_retry` and
  `/director retry` refuse with `director_run_incomplete` (never re-opened in
  place). Continue with a separately authorized new Director run and a fresh
  reviewed admission.
- Older bound v2 records that lack the required exact handoff/proof are readable
  history but not executable; a same-plan recovery refuses with the exact
  provenance code (`legacy_provenance_missing`, `plan_changed`,
  `baseline_drift`) and names the legal operator action instead of a generic
  dead end.
- **Custody release is one lifecycle.** Every terminal path (timeout, failed
  settlement that cannot be resumed, accept, abort, retry/skip, mode/rebind/
  shutdown) stops the coordinator turn, awaits its settle, claims the child's
  cleanup on the lease stamped on its live session manager (so independent
  extension evaluations see the same handshake), then disposes leaf→parent. A
  **resumable** failure is not a terminal path: it keeps the warm child and its
  custody, records a durable pause, and the operator's `/director resume`
  continues or disposes it. Abort, mode exit and shutdown still dispose a
  retained child through this same lifecycle; a pause is never an orphan. A claim is retained: a failed,
  throwing or timed-out drain stays reachable for a later recheck and is never
  reported as success. Workflow-owned subprocesses are awaited through
  `close`/`exit` (bounded), not a kill request. The durable `custodyBlocker` is
  the only custody record: `releasing`/`unconfirmed` fence dispatch, root
  mutation/Git custody and acceptance; a verified drain or an operator
  confirmation resolves the SAME record to `released` (retained provenance, not
  an active fence). `director_status` renders only active `CUSTODY …` states.
  An unconfirmed hold is never cleared by a model tool, a retry, a node status
  or elapsed time.
- **Settlement follows the retained child's own run.** The parent never reads
  its own `orchestratorRun` for a nested child; the host-owned lease carries a
  read-only projection (native run id/phase/pending work) plus the exact
  attempt/turn identity. The projection counts the Orchestrator's own live
  turn, a continuity decision parked for that turn, a reported unaccepted row,
  live/retained owned work and a terminal report that the parent has not yet
  consumed as pending. Accepting every current row is not the end of the run:
  the Orchestrator may still finish its turn, append rows or hand off its
  report. A decision parked by an owner pause is suspension, not progress, and
  is never counted as forward motion. A stale, missing or mismatched projection
  is a typed `tracking_lost` failure with custody fenced — never `no_report` —
  but a single identity-matching sample with no visible work is reconciled
  over a bounded window (persisted start, several samples) before it is
  declared lost; a normal accept→dispatch gap is not a failure. A persisted
  `waitingFor` string is display only and never a liveness claim. An
  intermediate turn that owns live nested work is a recorded wait, and the
  root stays idle (no automatic turn, nudge or retry) until a current
  actionable result arrives. A retained-turn observer is fenced to the exact
  attempt/turn it was admitted for: a warm resume's successor turn is never
  settled or paused by the predecessor's check. A child turn that ended in a
  provider error is classified with the shared failure vocabulary (quota,
  auth, transient, ...), not reported as a lost nested run, and stall recovery
  counts accepted nested rows even when the child never wrote a terminal
  report. Continuity exhaustion is a hint to re-evaluate, never authority to
  pause: while the child is executing, owns forward motion or already produced
  a terminal report, the obsolete decision is dropped and the settlement
  observer continues. An Orchestrator's `failed` report is not terminal while
  its own roster has open rows or a live Build child, and a recoverable
  `interrupted` run never releases its node as `failed`.
- **Orphaned custody recheck.** When a reload left no live handle, `/director
  abort|skip` binds the exact source attempt/turn/child from the row's attempt
  history, `orchestratorNodeId`, native run id and the child record, shows that
  scope, and asks the operator to confirm the coordinator, its Build
  descendants and their commands have stopped. A missing/ambiguous binding,
  an active drain, a decline or a scope change leaves custody blocked and
  applies no transition. Confirmation resolves custody only.
- **Exact-plan recovery reuses `director_retry`.** A `failed`/`interrupted`
  milestone that already reached an Orchestrator is never silently restarted as
  a Planner. `director_retry` (and `/director retry`) reuse
  `retryDirectorRow({ role: 'orchestrator', preservePlan: true })` after
  rechecking resolved custody, the Orchestrator budget, the unchanged roadmap,
  the canonical plan bytes and the original frozen HEAD/index baseline. A row
  missing exact `reviewedPlanArtifact`/`repoBaselines` refuses with
  `legacy_provenance_missing`; it needs a separately authorized new run with a
  fresh reviewed admission. A same-run Planner retry that produces a NEW plan is
  a first admission and captures fresh provenance; only a SAME-PLAN re-admission
  compares the preserved proof. Recovery itself admits no child, wakes no
  model, spends no attempt and creates no acceptance; a separate
  `director_approve` charges exactly one Orchestrator attempt.
- **Admission binds exact artifacts.** Containment is canonicalised (symlinks and
  junctions resolved) before reading, relative paths resolve against the owner
  cwd, and the reviewed plan's exact SHA-256/body digest is rechecked at
  admission and after any awaited human gate. The approved roadmap binds its own
  exact digest at `director_start`.
- **Acceptance is native-proof-bound.** A terminal receipt is deduped per bound
  native run, machine coverage is truthful (`coverageObserved`, never a
  hardcoded `complete`), and unique/count-complete row proof is required.
  Acceptance still performs **no** Git mutation; legacy commit requests are
  ignored with a typed note.
- **Review verdicts are typed and re-auditable.** A review that cannot produce
  a verdict is `failed` with a bounded failure/model, not a content `rejected`;
  it is never executable. `director_approve` returns `review_failed`,
  `review_rejected` or `review_missing` (a review proof is never charged to the
  Orchestrator attempt budget). `/director review` reviews the roadmap, not a
  child plan; child-plan reviews are delegated to the retained Planner via
  `director_delegate_review` / `/director delegate-review <ref>`, which runs the
  child's own `/review` and Planner→Reviewer flow. A completed bound-run
  roadmap review appends a Reviewer Revisions section and changes `planHash`, so
  dispatch/approve then refuse with `roadmap_changed`; the approved
  `roadmapHash`/`roadmapArtifact` are never rewritten and a fresh session is the
  recovery. `director_retry` preflights custody, the ordered open row, the
  terminal phase, the exact plan/review and the HEAD/index baseline before
  mutating, routes a failed review through the admission table (in-place
  re-review when a Planner can be re-admitted, otherwise an explicit plan
  reset), and keeps a rejected artifact as `previousPlan`. `/director resume` with no pause scope resumes the
  first failed milestone instead of refusing (see "Resume after failure").
- **Reload-safe re-review: a persisted failed review is never a deadlock.**
  The pure admission table `directorRecoveryAdmission`
  (`director-recovery-admission.ts`) is the single authority for
  resume/retry/feedback/delegate-review/dispatch/approve/skip/abort/review; the
  tool runtime, the slash verbs and the situation brief all read it, and every
  refusal carries a code and the legal alternative. `director_resume` re-admits
  the Planner on the **same plan identity** (path, whole hash, body hash)
  through the shared `admitPlannerTurn` (the Planner admission extracted from
  `director_dispatch`), keeping the failed verdict and review as history in
  `previousPlan`; it never rewrites the plan body and never approves it.
  `director_review` stays roadmap-only and is never a child-plan hint.
  Re-review rounds spend the existing `reviewMode.maxRevisions` budget (shown
  with the active reviewer route/model and the row round cap in
  `/director status`); a round is charged only after the child turn is
  admitted, and the count is not refreshed by a plan-body change while the
  verdict is failed. When the budget is spent, `director_skip`/`director_abort`
  remain available.
- **Persisted vs rebuilt across a reload.** Persisted in the run record: rows
  and status, `planPath`/`planHash`/`planHashBody`, the review verdict and
  record, `previousPlan`, attempts (session id/file, node id, model, outcome
  when recorded), the recovery pause, counters and node ids. Rebuilt in memory:
  the retained child handles, the auto-stop, the continuity coordinator and the
  feedback baseline. A newest attempt that recorded only `nodeId` resolves its
  session from the durable worktree store at read time; an older attempt's
  session is never resumed in its place.

- **A Director-wide pause suspends the owned tree bottom-up.** It suspends
  every owned session at every managed level (Planner→Reviewer,
  Orchestrator→Builder) bottom-up, then keeps each warm session. It records one
  memory-only `global` scope and the durable run phase `paused`; a
  `question_pending` pause keeps the open question without prompting it. The
  overlay's `p` on the **direct child** is a **subtree** pause instead: it
  suspends that child and its running descendants but never the root or the run
  phase. The root row's `p`/`r` is available only in the Director root session.
  ESC in the Director root composer requests the same Director-wide pause as
  `/director pause`.
- **A failure pause never contradicts the tree.** A resumable failure records
  the durable pause only when no owned descendant is executing and the retained
  child owns no forward motion. Otherwise the failure is recorded as waiting
  and the root stays running until the nested work settles or a verified
  suspension exists; the root status projection also reports `running` while a
  descendant is active, even if an older durable phase says `paused`.
- **Nested pause/resume is owner-mediated and non-deadlocking.** The pause walks
  the tree through each owner's published control, including the retained
  Orchestrator's own lease-published control (the topology self deliberately
  carries no control). A pending continuity decision is parked with its exact
  key, fingerprint, nudge and attempt count retained; while parked, `pending()`
  reports undefined and the nested projection reports no `pendingWake`, so a
  pause taken with a genuine report decision pending cannot deadlock the resume
  that will re-arm it. We paused nested owners bottom-up and resume only the
  exact keys that scope suspended; a nested `pausePending` keeps the scope
  `pausing`, and an unavailable or refusing owner keeps the hold and returns
  `owner_resume_refused` with the owner key and reason. Owner resume re-arms a
  parked decision once without repeating its initial send.
- **A resumed waiting Orchestrator is not given a fabricated turn.** When live
  state shows an identity-matching Orchestrator projection with
  `activeWork === false` and a retained descendant in the resume targets, resume
  restores the exact paused attempt/turn binding, re-arms the settlement
  observer, and lets the resumed descendant's report drive the parent. It sends
  no redundant continuation prompt and mints no incompatible token. With no
  retained descendant in the resume targets, or a missing/mismatched/consumed
  projection or binding, resume uses the existing role-correct warm
  continuation.
- A cooperative stop is bounded: an unacknowledged stop is `pausing` (with the
  blocking tools) and resume is refused until it settles. `/director resume`
  releases the Director-wide scope first, then a single independent pause;
  several independent pauses require `/director resume <node-id>` or the
  overlay's `r` on that anchor. Resume restores **only** the sessions the
  released scope suspended (a child paused independently stays paused) and only
  when it is free of every enclosing hold; a warm continuation is role-correct
  (an Orchestrator finishes its row report, a Planner finishes with
  `plan_ready`). Resume from `question_pending` restores the question and does
  not prompt — answer it with `director_answer`.
- **No automatic wake while paused.** The guarantee starts at the synchronous
  pause fence: a queued Workflow callback that reaches its send boundary after
  it sends nothing, and both the Director nudge coordinator and the retained
  settlement observer are cancelled. A wake already handed to Pi *before* the
  fence cannot be recalled (there is no supported selective dequeue); the
  mutation fence (tool eligibility, Git, acceptance, mode exit) still prevents
  that already-started turn from advancing held work. Real reports produced at
  the boundary stay in the validated record path; resume settles/delivers the
  one current result before considering a fresh prompt.
- **Overlay parity.** The `/worktree` overlay consumes the same capability
  matrix as the slash verbs: `p` routes through the row's owner (root → the
  Director-wide pause, direct child → that child's subtree, nested row → its
  owner-published control as a leaf or subtree); `r` releases only that anchor
  and cannot bypass an enclosing hold; `a` aborts the whole Director run on the
  direct child and stops only the selected nested session/round on a nested
  row; `s` routes through the owning parent's published `control.deliver` and
  never starts an idle turn. `e` opens the selected row's detail pane; `Esc`
  closes. Refusals
  name their reason.
- A reload marks a `running`/`paused` run `interrupted` (a live child cannot
  survive the reload), releases its child nodes `cancelled`, and refuses to
  silently resume a child.
- `/director abort` marks every open milestone `interrupted`; `/director skip`
  closes the current one `skipped`.

## Resume after failure

A resumable child failure (provider quota/auth/model error, a stale host
bundle, or a settlement that produced no report) is recorded as a **durable
pause**, not a disposition: the row keeps its failure evidence, the run phase
becomes `paused`, and the warm child is retained when it still exists. The
operator can switch profile/role/model and then:

- ask the Director to continue, which resolves the first open milestone;
- run `/director resume` to resume the latest failed session;
- run `/director resume <session-id|node-id>` to address one recorded child.

Resume resolves the target from the row's pause record, released custody
provenance or attempt history. A retained child is continued in place after its
model is reconciled with the active tree selection (profile, role route,
explicit model/thinking override, including thinking-only changes). A saved session that already
produced a terminal Orchestrator report is reconciled first: the report is
cross-checked against that session's own run roster and consumed as the exact
attempt's receipt, so a resume at the pause boundary never resets the row and
discards the report. Only a predecessor with no unconsumed terminal report is
reopened from its worktree file; otherwise the milestone is re-admitted on its
reviewed plan (the same plan/provenance checks as retry). A successor admission
clears the predecessor's native run id, node id, receipt and waiting window. A
nested id is routed to its owning child, and resuming the owner continues the
nested session. `/director retry` stays reset-only and its text names
`/director resume` explicitly.

A `Cannot find module ... pi-coding-agent/dist/bundle/chunks/...` error means the
running process loaded an older bundle than the one on disk after an update.
No provider/model switch can repair that module graph: restart Pi, then
`/director resume` reopens or re-admits the preserved run.

## Persistence

`directorIntent`, `directorRun` and the bounded `directorSelection` snapshot are
persisted in the workflow state entry and restored fail-closed (children also
carry an inherited `workflow-director-selection` entry on their branch). An unreadable record is discarded rather than
treated as a fresh run. The run record is versioned; the milestone status
machine, structural bounds, TODO projection and restore codec live in
`director-run.ts` (no host/SDK dependency). Attempt history retains the newest
32 records per milestone (an observation window, not an admission limit); the
counters themselves are unbounded. Retained worktree node/session files can
grow over a long run and need a separate retention policy, not a retry ceiling
or an automatic deletion of evidence. Cold behavior is deliberate: a reload
marks a live run `interrupted`, keeps `failed`/`interrupted` rows and verdicts,
and never reattaches a child or wakes a model.

## Worktree

The session worktree is **on by default** (`workflow.worktree.enabled=false` is
the rollback) and schema **v2** (v1 records remain readable): roles `planner`
and `orchestrator`, refs `planHash`/`verdict`/`questionId`/`milestoneRef`,
`WORKTREE_MAX_DEPTH = 2`, and parent/role/depth validation in
`prepareWorktreeNode`. Director children always persist their session file (the
report is read from it); `persistNode` decides whether the store records are
written. The tree renders `root → planner → reviewer` and
`root → orchestrator → builder` with a progress bar per node; `/worktree` opens
the live overlay (pause/resume/abort/steer) and `/worktree status|tree|show`
stay read-only.

## Commit bridge

A nested Orchestrator does not touch Git. The deferred `DirectorCommitRequest`
bridge is **inactive** in this version: `director_accept` never stages or
commits, and a legacy request payload is ignored with a bounded typed note.
`row-commit.ts` remains the one shared accepted-row helper for the ordinary
Orchestrator path. Activating the Director bridge (per-repository candidate
policy, HEAD/index atomicity, partial-batch recovery) is a separately
authorized follow-up; the human operator can use `/commit` after the bound run is drained for recovery.

## Configuration

```json
{
  "workflow": {
    "director": {
      "gate": "roadmap",
      "maxMilestones": 12,
      "stallTimeoutMs": 1200000
    }
  }
}
```

Precedence is defaults < global `<agentDir>/settings.json` < project
`<cwd>/.pi/settings.json`. Invalid values keep the default and emit a
diagnostic. The six removed keys are accepted-but-inert in existing files: no
hidden default, parse rejection, diagnostic or settings write is added.

## Nested budgets and recovery scope

- **Nested budgets are untouched.** Review Mode keeps
  `workflow.reviewMode.maxRevisions` (Planner revisions in one negotiation, not
  a total Reviewer call count) and the Orchestrator keeps
  `workflow.orchestrator.maxAttemptsPerRow` (default 5; total started Build
  work rounds per native row, including the first dispatch). Neither is a
  Director interaction cap.
- **Recovery action is not admission or acceptance.** A successful
  `/director retry` only resets the row under preflight; `director_approve`
  admits exactly one new Orchestrator, and `director_accept` still requires the
  current `run_end` with every nested row accepted. No recovery step stages or
  commits.
- **Raising a removed setting is not the fix.** Those keys no longer gate
  anything; the cap-free path is the supported recovery.
- **The Pi-Mobile `director-mxh1kh70` incident remains a separate recovery.**
  Removing the Director ceiling does not reattach the old child, import its
  accepted native Build rows or prove the original HEAD/index/provenance. That
  run needs a separately authorized, reviewed recovery; do not edit its session
  records or replay accepted work.
- **Manual matrix (NOT RUN).** The disposable-terminal checks — repeating an
  operator recovery past the old cap, pausing/resuming nested work, reloading
  with a cold child and reading the named reason, and confirming nested-cap
  isolation — are recorded as NOT RUN in this change unless a separately
  authorized live run is performed. No install into a live profile and no
  package publication are part of this change.

## Supervisor ownership and exact settlement (2026-12-13)

The Director is being consolidated into one deterministic supervisor around
one root-session logical record. The pure core lives in
`director-supervisor.ts`; the runtime in `index.ts` executes its effects.

| Fact | Authority | Never inferred from |
|---|---|---|
| Roadmap bytes, ordered milestones, gate | approval record + root run | prose, a filename |
| Milestone stage, attempts, counters | root `DirectorRun` row | live handle, node label, TODO |
| One admitted operation | supervisor record (attempt/turn/operation id) | "no refusal" |
| One pending decision | row status + report + decision id | a sent message |
| Live ownership / leases | runtime child + manager-stamped lease | stored `running` |
| Native rows accepted | Orchestrator run record + `nativeProof` | a model summary |
| Mutation custody | custody fence + verified drain | pause, missing handle |

**Acceptance is exact.** `director_accept` requires a host-observed
`nativeReceipt` on the row, the same native run id, the exact attempt/turn, a
unique non-empty roster, every row `accepted`, and a report whose proof and
roster match. A legacy `run_end` without a receipt is history, not authority.

**Terminal is not delivered.** A run whose last milestone was skipped closes
`incomplete`; only all-accepted closes `complete`. Root status reports terminal
runs instead of painting them `running`.

**Custody is a precondition.** Accept/skip/abort refuse to close or advance
while the descendant drain is unconfirmed. Releases are joined by the exact
owner key and node release is compare-and-delete, so a successor is never
released or joined by an older cleanup.

**One wake fence.** The initial wake and every nudge share the same
eppoch/pause/stop/attempt/turn fence, with the durable row as the fallback when
the live child is gone. A throwing send is a bounded failure; delivery
exhaustion pauses the run on the exact row with a durable decision.

**Restore is passive.** `session_start` and `session_tree` share one branch
decoder: latest valid record wins, explicit clears win, an unreadable newest
record is preserved and blocked, live runs are interrupted, and no side effect
is launched. Cold resume re-admits; it never claims the saved session was
reopened.

Remaining manual/live checks (NOT RUN in this change): the disposable-terminal
two-milestone happy path, real provider failure and reload recovery, and the
Windows/POSIX path-alias matrix.

## Supervisor architecture guard (2026-12-14)

The Supervisor lane is one authority, one serialized queue and one decision
channel. `directorRun` is a derived view; the canonical record is
`directorSupervisorRecord`, persisted only through the runtime store. Host
progression is the only Supervisor scheduler; the legacy wake/auto-stop chain
is fenced and retained as the isolated rollback lane.

Legacy auto-stop producers are still reachable on the Supervisor lane (they
only affect displayed recovery state); they were not removed because the
positive/negative parity traces are not complete. The architecture guard
`agent/extensions/workflow/supervisor-architecture.test.ts` pins the four
invariants. Details and the full writer/dependency inventory:
`docs/verification-2026-12-14-supervisor-architecture.md`.

## Sealed incomplete nested recovery (2026-12-23)

A closed Orchestrator run with accepted and disposed rows (for example 11
accepted, 2 dependency-blocked, 0 open) is a delivered terminal handoff, never
a wait for nested work. The shared `classifyOrchestratorRun` classifies
closure, outstanding work and reporting identically in the native engine, the
nested-run port and settlement. Only open, reported or held rows are
outstanding; accepted and disposed rows are closed. The delivered `failed`
report keeps `allAccepted=false` and never mints an acceptance receipt.

- The failure validation path (`validateNativeFailureProof`) checks the
  current binding, native run id, exact independently observed roster and
  `allAccepted=false`; a closed failure is persisted atomically with its
  classified cause and attempt outcome. Accepted history and the native
  receipt remain untouched.
- Delivered failures settle the controller (`markFailed`) and drain through
  scoped `releaseDirectorCustody`; retry is no longer blocked by a stale
  `child_live` phase. The settlement observer is not cancelled before its
  decision is delivered.
- One actionable decision is delivered on both engines: legacy wakes the
director, Supervisor records a `result_assessment`; `director_retry` consumes
that exact decision and its hold atomically with `attempt_reset` and owns the
next admission. Retry/skip decisions preserve stable identity and delivery
budget on reload.
- Predecessor reconciliation uses one selected-branch reader
  (`readSelectedSessionBranch`) before any reset, turn replacement or
  re-admission. It consumes `run_end`, verified `failed` reports and Planner
  `plan_ready` handoffs once; corrupt/ambiguous branches fail closed. Custody
  compare-and-set includes the full attempt/turn/session/node binding, and
  released provenance is scoped to the attempt that owned it.
- Retry carries a bounded recovery brief (instructions, prior native identity,
  accepted/disposed rows, remaining checks, candidate identity and budget)
  into a fresh child, marked as untrusted prior evidence. Terminal reports are
  emitted by the host, not promised by model prose.

See `docs/verification-2026-12-23-director-nested-recovery.md`.
