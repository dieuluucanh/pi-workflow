# Director mode (experimental)

Director is a **root-session** mode for a human-approved roadmap. The human
approves one roadmap; the Director session then dispatches a **Planner**
(depth 1, Plan mode) and an **Orchestrator** (depth 1, Orchestrator mode) per
milestone, reusing the existing `plan <> review` and `orchestrator <> build`
loops. The Director is **not** a child session: the human's session is the
Director root. Maximum worktree depth is 2
(`root → planner → reviewer`, `root → orchestrator → builder`).

## Entry and authoring

- `/director` sets `directorIntent` and enters Plan mode. Write the roadmap to
  `.pi/plans/<stamp>-director-<slug>.md`; the `-director-` filename is the
  routing convention.
- The ordinary plan handoff/review loop is unchanged. Approving the plan routes
  to `director-start` (instead of Orchestrator/direct Build) and the whole-file
  plan hash is re-checked. A non-`-director-` plan falls back to the ordinary
  execution chooser and the intent is cleared.
- After approval the run is created `ready`; `director_start` validates the
  roadmap file hash and binds one milestone per roadmap phase.

## Gates

`workflow.director.gate`:

- `roadmap` (default) — one human approval up front; milestones run without a
  second sheet.
- `milestone` — `director_approve` renders an Approve/Deny sheet per milestone
  before the Orchestrator is dispatched.

## Tools

The Director has the **full Build-equivalent** surface plus `/commit`, and ten
parent tools: `director_start`, `director_dispatch`, `director_answer`,
`director_feedback`, `director_approve`, `director_accept`, `director_status`,
`director_retry`, `director_skip`, `director_abort`. It has no
`plan_revision_done` and no `orchestrator_*`; accepted-row auto-commit remains
Orchestrator-only.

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
   Orchestrator never commits: it records bounded `DirectorCommitRequest`s on
   its rows and writes them in the `run_end` report.
6. `director_accept` applies those requests through the shared `row-commit.ts`
   helper (path-scoped, baseline-dirty paths excluded, HEAD must not have
   moved) and closes the milestone **accepted**. `director_skip` closes it
   **UNDONE**; it is never accepted.

## Caps, failure and recovery

`workflow.director` caps: `maxMilestones` 12, `maxPlannerAttempts` 3,
`maxOrchestratorAttempts` 2, `maxQuestionsPerMilestone` 12,
`maxPlanFeedbackRounds` 5, `plannerTimeoutMs` 1,800,000,
`orchestratorTimeoutMs` 5,400,000.

- A question that exceeds its phase timeout fails the milestone.
- An over-cap dispatch refuses before creating a child.
- An incomplete run retries once (`director_retry`); a second retry refuses.
- A reload marks a `running`/`paused` run `interrupted` (a live child cannot
  survive the reload), pauses its worktree nodes, and refuses to silently
  resume a child. `/director resume` resets the current milestone to `pending`.
- `/director abort` marks every open milestone `interrupted`; `/director skip`
  closes the current one `skipped`.

## Persistence

`directorIntent` and `directorRun` are persisted in the workflow state entry
and restored fail-closed. An unreadable record is discarded rather than
treated as a fresh run. The run record is versioned; the milestone status
machine, caps, TODO projection and restore codec live in `director-run.ts`
(no host/SDK dependency).

## Worktree

The session worktree is schema **v2** (v1 records remain readable): roles
`planner` and `orchestrator`, refs `planHash`/`verdict`/`questionId`/
`milestoneRef`, `WORKTREE_MAX_DEPTH = 2`, and parent/role/depth validation in
`prepareWorktreeNode`. The read-only tree renders `root → planner → reviewer`
and `root → orchestrator → builder`.

## Commit bridge

A nested Orchestrator does not touch Git. `row-commit.ts` is the one shared
accepted-row helper (Pi-free; injected Git executor); `director-commit.ts`
validates a `DirectorCommitRequest` (protocol + absolute/`..` path refusal)
before applying it. A failed commit leaves acceptance intact and `/commit`
remains the recovery; no second Git path and no widening of the accepted-row
auto-commit guard.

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
      "plannerTimeoutMs": 1800000,
      "orchestratorTimeoutMs": 5400000
    }
  }
}
```

Precedence is defaults < global `<agentDir>/settings.json` < project
`<cwd>/.pi/settings.json`. Invalid values keep the default and emit a
diagnostic.
