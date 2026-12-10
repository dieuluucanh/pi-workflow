# Director mode (experimental)

Director is a **root-session** mode for a human-approved roadmap. The human
approves one roadmap; the Director session then dispatches a **Planner**
(depth 1, Plan mode) and an **Orchestrator** (depth 1, Orchestrator mode) per
milestone, reusing the existing `plan <> review` and `orchestrator <> build`
loops. The Director is **not** a child session: the human's session is the
Director root. Maximum worktree depth is 2
(`root → planner → reviewer`, `root → orchestrator → builder`).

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

The Director has the **full Build-equivalent** surface plus `/commit`, and
**twelve** parent tools: `director_start`, `director_dispatch`,
`director_answer`, `director_feedback`, `director_approve`, `director_accept`,
`director_status`, `director_review`, `director_retry`, `director_skip`,
`director_abort`, `director_steer`. `director_review` re-audits the exact bound
`.pi/plans/` bytes in a no-write reviewer scope; it never spends a
Planner/Orchestrator attempt and never dispatches. It has no
`plan_revision_done` and no `orchestrator_*`;
accepted-row auto-commit remains Orchestrator-only. `director_steer` delivers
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
   root keeps its own `/commit`). Any legacy `commitRequests` payload is ignored
   and recorded as a bounded `director_commit_requests_ignored` note.
   `director_skip` closes it **UNDONE**; it is never accepted.

## Caps, failure and recovery

`workflow.director` caps: `maxMilestones` 12, `maxPlannerAttempts` 3,
`maxOrchestratorAttempts` 2, `maxQuestionsPerMilestone` 12,
`maxPlanFeedbackRounds` 5, `maxReviewAttempts` 2, `maxReviewRetries` 3,
`plannerTimeoutMs` 1,800,000, `orchestratorTimeoutMs` 5,400,000.

- **Timeouts are enforced while the child runs.** The awaited turn races the
  configured `plannerTimeoutMs`/`orchestratorTimeoutMs`; a timeout aborts the
  child and settles the row `failed` with `code: "timeout"` (never
  `no_report`). The question/feedback waits use the same race.
- **Settlement consults the phase.** `timeout` → retryable failed row; `paused`
  → the row keeps its status and the warm child survives; `question_pending` /
  `plan_ready` → the recorded settlement; anything else → `failed` +
  `no_report` **plus** the diagnostic.
- **A failure carries evidence:** phase, attempts, node/last tool, the child's
  last assistant text and the absolute child session file (read from the
  persisted JSONL) appear in the tool text, `details` and `director_status`.
- **Attempts and caps are real.** Dispatch increments through `beginPlanner` /
  `beginOrchestrator`; the max-th attempt still runs and the (max+1)-th is
  refused. Dispatching a `failed`/`interrupted` milestone first applies the
  documented retry reset.
- An over-cap dispatch refuses before creating a child.
- A run closed with UNDONE work is terminal `incomplete`: `director_retry` and
  `/director retry` refuse with `director_run_incomplete` (never re-opened in
  place). Continue with a separately authorized new Director run and a fresh
  reviewed admission. A failed attempt on an otherwise OPEN milestone recovers
  under its existing role cap.
- Older bound v2 records that lack the required exact handoff/proof are readable
  history but not executable; when the role has no attempts left the tool
  returns `proof_required_attempt_cap` with the owner actions instead of a
  generic cap dead end.
- **Custody release is one lifecycle.** Every terminal path (timeout, refused or
  failed settlement, accept, abort, retry/skip, mode/rebind/shutdown) stops the
  coordinator turn, awaits its settle, claims the child's cleanup on the lease
  stamped on its live session manager (so independent extension evaluations see
  the same handshake), then disposes leaf→parent. A claim is retained: a failed,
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
  attempt/turn identity. A stale, missing or mismatched projection is a typed
  `tracking_lost` failure with custody fenced — never `no_report`. A persisted
  `waitingFor` string is display only and never a liveness claim. An
  intermediate turn that owns a live Build child is a recorded wait, and the
  root stays idle (no automatic turn, nudge or retry) until a current
  actionable result arrives.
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
  Orchestrator attempt budget). `director_review` re-audits the exact bound
  artifact with separate `maxReviewAttempts`/`maxReviewRetries`; a stale fence,
  custody blocker, live child, byte change or pre-abort records nothing.
  `director_retry` preflights the role cap before mutating, refuses a failed
  review with `review_retry_requires_review`, and keeps a rejected artifact as
  `previousPlan`. `/director resume` without a paused child is refused.
- `/director pause` is **recursive**: it suspends every active owned session at
  every managed level (Planner→Reviewer, Orchestrator→Builder) bottom-up, then
  keeps each warm session. It records one memory-only scope and the durable run
  phase `paused`; a `question_pending` pause keeps the open question without
  prompting it. A cooperative stop is bounded: an unacknowledged stop is
  `pausing` (with the blocking tools) and resume is refused until it settles.
  `/director resume` releases the Director-wide scope first, then a single
  independent pause; several independent pauses require `/director resume
  <node-id>` or the overlay's `r` on that anchor. Resume only restarts work the
  scope suspended and now free of every enclosing hold; a warm continuation is
  role-correct (an Orchestrator finishes its row report, a Planner finishes with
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
  matrix as the slash verbs: `p` pauses the selected coordinator and its
  subtree (or a leaf); `r` releases only that anchor and cannot bypass an
  enclosing hold; `a` aborts the whole Director run and is direct-child only;
  `s` routes through the owning parent (Review `say`, Orchestrator `say`, or
  Director steer) and never starts an idle turn. Refusals name their reason.
- A reload marks a `running`/`paused` run `interrupted` (a live child cannot
  survive the reload), releases its child nodes `cancelled`, and refuses to
  silently resume a child.
- `/director abort` marks every open milestone `interrupted`; `/director skip`
  closes the current one `skipped`.

## Persistence

`directorIntent` and `directorRun` are persisted in the workflow state entry
and restored fail-closed. An unreadable record is discarded rather than
treated as a fresh run. The run record is versioned; the milestone status
machine, caps, TODO projection and restore codec live in `director-run.ts`
(no host/SDK dependency).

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
authorized follow-up; the root keeps `/commit` for recovery.

## Configuration

```json
{
  "workflow": {
    "director": {
      "gate": "roadmap",
      "maxMilestones": 12,
      "maxPlannerAttempts": 3,
      "maxOrchestratorAttempts": 2,
      "maxQuestionsPerMilestone": 12,
      "maxPlanFeedbackRounds": 5,
      "maxReviewAttempts": 2,
      "maxReviewRetries": 3,
      "plannerTimeoutMs": 1800000,
      "orchestratorTimeoutMs": 5400000
    }
  }
}
```

Precedence is defaults < global `<agentDir>/settings.json` < project
`<cwd>/.pi/settings.json`. Invalid values keep the default and emit a
diagnostic.
