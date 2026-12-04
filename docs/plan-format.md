# Plan format

> **Current (2026-11-24).** A plan is a normal markdown document. There is no
> schema, no compiler, no lint, no freeze gate and no executable-check block.
> In execution, the model supplies rows to `orchestrator_start` for Orchestrator
> or publishes one initial `workflow_todo` batch in direct Build, and runs
> `## Verification` commands as ordinary bash. Plan/Review only reads the
> execution TODO list; it cannot mutate it.

## Where a plan lives

`.pi/plans/<UTC-date>-<UTC-time>-<slug>.md`, where `<date>` is `YYYY-MM-DD`
(UTC), `<time>` is `HHmm` (UTC, minute resolution) and `<slug>` is kebab-case,
at most 40 characters (for example
`.pi/plans/2026-11-24-2130-export-endpoint.md`).

The time prefix gives same-day plans their creation order: a plain sort of the
directory lists them chronologically. Two plans with the same slug in the same
UTC minute map to the same file — the filename identifies a plan, not an
event, so distinct plans need distinct slugs.

**Existing files are never renamed.** A plan written before this convention —
`.pi/plans/<UTC-date>-<slug>.md` (for example
`.pi/plans/2026-11-20-export-endpoint.md`) — keeps that name forever, because
review entries, handoffs and links point at it. The rule is:

- an **existing** plan file → its path is left exactly as supplied;
- a **new** file → the extension fills or corrects the prefix
  (`utils.ts: getUtcPlanStamp` / `normalizePlanPath`). A same-day date-time
  prefix keeps its start time, a stale date-time or legacy date-only prefix is
  replaced, and an undated name is prefixed.

One ambiguity is accepted: a legacy slug that begins with four digits
(`2026-11-20-1234-fix.md`) is indistinguishable from a date-time name. It can
only affect a **new** path, and an existing file is never touched.

## Canonical headings

```markdown
# Plan: Add the export endpoint

## Context

Why this change is needed and what it touches.

## Steps

1. Add the route and its handler.
2. Cover the happy path and the validation error.

## Verification

- `npm run typecheck`
- `npm test`
```

Only `## Steps` (or `## Plan Steps`) is the human plan. `## Verification` is a
plain list of commands the model runs before the last row is marked done. The
model may also add `## Decisions`, `## Risks` or any other section it finds
useful; nothing parses or validates them.

Direct Build keeps that contract: rows are created by the model with
`workflow_todo`. The approved kickoff asks for **one atomic initial batch** (one
pending row per plan step); no title row is synthesized and the extension never
parses the plan. Until that batch is published, previous rows are prior work:
they cannot satisfy the Build edit gate or be advanced. An authorized Build run
continues through the remaining
rows after a routine stop. Verification commands are still ordinary tool calls
— the continuation never claims a command ran, and Build completion reflects
only the TODO list. `workflow_todo {action:"pause"}` records a genuine blocker
without changing a row.

## Reviewer appendix and the Planner loop

When Review Mode is on, the finished plan is audited by an independent
reviewer. That review does not produce a second plan: it appends one
`## Reviewer Revisions (round N)` section at the end of the same file. The file
therefore has two owners:

- **the Planner owns the body** — everything above the appendix, including
  `## Steps` and `## Verification`;
- **the Reviewer owns the appendix** — the findings changelog and the
  `### Required changes` list (`- **R2 · Step 3:** …`), with per-round `R<n>`
  ids. Omitted ids are assigned in submission order; explicit ids must match
  that grammar and be unique in the round.

Neither side writes the other's half. The reviewer has no tool that edits the
body, and a Planner revision turn that touches the appendix is refused.

### The loop

1. The Planner writes the body.
2. The reviewer appends `## Reviewer Revisions (round N)`.
3. If the appendix leaves required changes open and the `maxRevisions` budget
   (`0`–`5`, default `3`; `0` = one-shot) is not spent, the Planner gets one
   revision turn: it edits the body and records a disposition per note id
   through `plan_revision_done`:
   - `applied` — the body edit addressing that note is already saved; a
     claimed `applied` with an unchanged body is refused;
   - `rejected` — the note is declined, with a concrete reason (the evidence
     or requirement that makes it unnecessary);
   - `not_applicable` — the note does not describe this plan, with a reason.
   Every current note id needs exactly one disposition; unknown, duplicate or
   missing ids are refused.
4. The reviewer re-reviews the revised body with those dispositions, so a
   rejected note has to survive the Planner's reason instead of being repeated.
5. Repeat until the reviewer approves or the budget is spent, then hand off.

When the budget is spent with notes still open the loop stops without
converging: the handoff says so, **Approve** accepts the plan as written and
**Give feedback** continues the argument. The loop covers the automatic
post-Plan review and `/review` in Plan mode. Outside Plan, starting or resuming
a review refuses; status, pause and abort remain recovery controls.

### What downstream reads

The approved plan body wins on any conflict with the appendix. Rows are the
model's call — one plan step per row supplied to `orchestrator_start` (or
created directly in Build) — and a step that is not independently verifiable
should be split into several rows before dispatch rather than wrapped in one
"complete" signal. The Orchestrator and direct Build consume only
the plan's `## Steps`:

- the appendix is never parsed into rows, notes or requirements;
- no step/row count is computed from the file, so a long plan cannot trigger a
  false step-count warning;
- no note is bound to a row or a child, there is no child
  `## Review notes (advisory)` block and no mission section for unplaced notes.

The revision argument happens in Plan, before approval. If a plan still needs a
step change after approval, it goes back to Plan through the handoff's Feedback
path — never into a running child as a note.

## What changed

The former contract — `Acceptance:`, `Checks:`, `Files:`, `Workspaces:`,
typed gate/diagnostic/manual checks, a compiled check preview and a freeze at
approval — was removed. Old plans still read fine: those sections are prose.
A plan with indented headings, no `## Verification`, or prose-only verification
is approved and executed like any other plan.

## How rows and verification work

- The model supplies one step per TODO row to `orchestrator_start` (or creates
  the rows directly in Build). A row is one **independently verifiable
  deliverable** targeting one repository root — cross-repo or multi-purpose
  work is several rows, not one row with a single completion signal.
- **The child owns its row checks.** It runs the commands the row names and
  reports exactly what it ran and what it printed, including every check it
  could not run (`NOT RUN` with the reason). A finished child TODO list is not
  row acceptance and does not close the row.
- **Acceptance criteria are optional and two-dimensional.** A criterion with a
  machine `check` (`command`, `path`, `coverage`) is decided only by
  host-observed current-attempt evidence. A criterion without a `check` is
  review-only: the Orchestrator parent records one bounded rationale per item
  through `orchestrator_accept`'s `reviews`. A row with no acceptance list is a
  whole-row parent review recorded in `evidenceSummary`. Routine parent
  acceptance needs no user confirmation; an explicit human exception is a
  separate, host-recorded decision and never the normal path.
- **The parent owns final-plan verification.** It reads the child's actual
  report and retained evidence, runs the plan's `## Verification` as ordinary
  bash before the last row is accepted, and states exactly what it ran. The real
  command and its output are visible; there is no hidden gate, no check DSL and
  no compiled check list.
- An Orchestrator row closes through `orchestrator_accept` with the run id, latest
  attempt id and that row's revision, or else stays open for a bounded
  `orchestrator_continue` or an explicitly fresh `orchestrator_retry`.
  `workflow_todo` cannot complete a bound run row. See
  [operations: acceptance](orchestrator-operations.md#acceptance-revisions-and-completion).
- A check that needs something external and unavailable — a native/physical
  GUI, provider authorization, a missing dependency, a full suite this
  environment cannot run — is recorded as **blocked and escalated**, not
  retried by writing more source or more tests. A simulated or mock result is
  not an executed check.
- Reload never auto-launches work. Current run records can be recovered with
  explicit dispatch/retry; old frozen/journaled runs must restart from the
  approved plan.

See [`plan-template.md`](plan-template.md) for a skeleton and
[`plan-migration.md`](plan-migration.md) for the breaking-change note.
