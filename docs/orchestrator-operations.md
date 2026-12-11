# Orchestrator operation, execution policy and compatibility

Current contract for the model-driven Orchestrator (2026-11-30). Orchestrator
remains **experimental**: automated verification is not real-provider or
visible-host acceptance. The
[package README](../agent/extensions/workflow/README.md#orchestrator-experimental)
is the detailed tool/command reference; legacy acceptance records are historical
evidence, not instructions for this release. See
[verification status](#verification-status) for what has actually been executed.

## Execution policy

These are rules about what a row *is* and who proves it. They are enforced by
the tools and reports below, not by prose the child may ignore.

- **One row is one independently verifiable deliverable.** A row names one
  repository root, one instruction and one acceptance decision. If a step needs
  a dozen unrelated source slices, that is several rows (or an explicitly
  user-authorized rescope) — never one row whose single "complete" signal hides
  them.
- **The child owns its row checks.** The child implements the row, runs the
  checks the row names, and states exactly what it ran with real exit status.
  Every check it could not run is reported as `NOT RUN` with the reason; it is
  never reported as passed.
- **The parent owns final-plan verification.** The parent reads the child's
  actual report and retained evidence, runs the plan's `## Verification` before
  the last row is accepted, and says exactly what it ran. The parent does not
  re-run the child's row checks and does not fix the code itself.
- **The parent is the row decision maker.** Routine acceptance needs no user
  confirmation. Machine-checkable criteria (`check`) are proved only from
  host-observed evidence; a criterion without a `check` takes the parent's own
  bounded `reviews` rationale; a row with no checklist is a whole-row review
  recorded in `evidenceSummary`. A parent rationale never waives a failed/unrun
  machine check or lost evidence — that needs repair/blockage or a genuine,
  host-recorded human exception.
- **A 100 % child TODO list is not row acceptance.** `Row acceptance: evaluated`
  appears only when every machine check is satisfied from host-observed
  evidence. A clean row that still needs the parent's judgment says
  `Row acceptance: review required`; an evidence/check problem says
  `Row acceptance: not evaluated`. A narrow slice that finished its own list
  reports `Child slice finished; row acceptance awaits the PARENT's review` or
  `... NOT evaluated` with the concrete reason.
- **Unavailable external gates are blocked, not retried.** Native/physical GUI
  interaction, provider authorization, missing dependencies and absent
  full-suite proof are **declared blocked and escalated to the user**. Authoring
  more source or more tests does not make such a gate available. Scripted, mock
  or recorded examples are not substitutes for an executed check or live
  acceptance.
- **Loops are for concrete defects, not a quality metric.** A continuation or a
  fresh retry is correct when it addresses a named, in-scope defect. Repeating
  work because a report looks unconvincing is what the cap and acceptance gate
  exist to stop.

## Entry and approval

- `/orchestrator` or the mode cycle enters the mode and launches nothing.
- Plan approval and execution destination are separate decisions. Every approved
  plan offers Direct Build, Orchestrator and Decide later, with no saved default
  or recommendation. Feedback returns to Plan.
- `/handoff continue <decision-id>` reopens a cancelled destination choice for
  an unchanged approved plan. Headless users approve with `/handoff approve <id>`
  and explicitly choose `/handoff execute <id> orchestrator|build`.
- `/orchestrator start [path]` records the approved plan and sends a kickoff.
  Without a path it uses the current/last plan or refuses with path guidance.
  The model calls `orchestrator_start` with one row per agreed step and declared
  roots. It then explicitly dispatches a row; start itself launches no child.
- Plans are ordinary markdown: there is no compiler, frozen contract, check
  preview or journal, and no plan-format check DSL. Row acceptance is a runtime
  gate (`orchestrator_accept`), and plan verification is ordinary bash. See
  [plan format](plan-format.md) and [migration](plan-migration.md).

## Parent and child responsibilities

1. The parent calls `orchestrator_dispatch` with the row's complete instruction,
   verification requirements and any corrections. Admission returns promptly;
   the parent ends its turn rather than polling status while the child runs.
2. One SDK Build child runs **inside the same Pi process**, with its own model,
   in-memory session, task-local TODOs and fresh Workflow extension instance.
   There is no child tab/window or external worker/IPC chain. Separately
   installed extensions do not load in the child.
3. The child owns implementation and the row's checks under the write, folder,
   read and shell policies. It does **not** own git history: the parent owns the
   index and commits. The child may not run `git add`/`commit`/`push`/`reset`/
   `restore`/`checkout`/`stash`/`clean`, and `/commit` is refused in a child.
   Declaring a root is not a grant. The parent may read, inspect and manage its
   TODOs, but cannot edit/write or use mutating shell while the child is
   starting, running, settling or reported.
4. A settle records a deterministic report (`Status:`, `Todos:`, `Cancelled:`,
   `Open:`, `Policy refusals:`, `Row acceptance:` and `Suggested:`), correlated
   with the run/row/attempt identity and the recorded row revision. The child
   then enters `reported`: it is retained warm for a bounded window instead of
   being released immediately. A report is not automatic acceptance.
5. The parent reads the report and the retained evidence. It either closes the
   row through `orchestrator_accept` (with `evidenceSummary`, machine-check
   proof where configured, and one `reviews` rationale per review-only
   criterion), repairs an in-scope gap with `orchestrator_continue` (same
   session, new attempt), or starts an explicitly fresh child with
   `orchestrator_retry`. Routine acceptance opens no user dialog; `overrideReason`
   is a genuine human exception only. It never marks a bound run row done
   through `workflow_todo`, and never dispatches the next row over an unreviewed
   report.
6. A concrete in-scope defect is repaired in the held window with
   `orchestrator_continue`; that keeps the child's context and TODOs. Explicit
   `orchestrator_retry` and `/orchestrator retry` are always **fresh** children.
   An external policy or user-only blocker is not retried: the row is reported
   incomplete with its reason, and the parent escalates.

A child cannot delegate further, accept the parent's row, or commit in any
mode. After the parent accepts a verified row, the effective commit policy
decides: `allow` commits the accepted attempt's eligible evidence-delta paths
(only when the delta is available, complete and HEAD is unchanged); `ask` asks
the user once through the host UI and commits only on approval; `never` writes
no Git state and advances. A moved HEAD, a sensitive/excluded candidate, a
denied/unavailable consent or a Git failure leaves the row accepted and records
an `uncommitted` outcome; `/commit` remains the recovery. Refused paths are
never committed as a subset.

A row whose approved outcome is a real Git artifact (for example an exact
integration merge) is different. The parent prepares it from clean, idle
custody with `orchestrator_git_handoff action:"prepare"`; a report-ready child
must be released first (`action:"release"`) and is never released inline. The
child resolves conflicts in the worktree. `orchestrator_accept` then records a
**verification-only** checkpoint (the row is not complete and its TODO is not
completed). `action:"finalize"` stages only the reviewed resolutions, refuses
while unmerged entries remain, re-checks policy/consent, and completes the row
only after host proof that HEAD's first parent is the approved base and its
second parent is the approved source. `never` or a denied `ask` leaves the
prepared state intact and stops for user instruction; it never creates merge
state speculatively. A raw `git merge` by the Orchestrator parent is refused.

## Tools and operator commands

Parent tools (`TOOLS_SCHEMA_VERSION` 8):

```
orchestrator_start       bind rows/roots from the approved plan (launches nothing)
orchestrator_dispatch    start one row in a fresh in-process child (one round)
orchestrator_continue    new work round on the SAME retained reported child
orchestrator_status      bounded status, or paged retained evidence for one row
orchestrator_retry       explicitly FRESH child for the row (releases a retained one)
orchestrator_abort       abort the live child; row stays retryable
orchestrator_accept      the row acceptance gate (see below)
orchestrator_git_handoff parent-only custody release and required-Git prepare/finalize
```

```text
/orchestrator                       # enter mode only
/orchestrator start [path]          # send kickoff for approved/agreed work
/orchestrator status                # run, progress, child and next row
/orchestrator inspect [rowRef]      # one row's root, instruction and last report
/orchestrator pause                 # pause live child; keep warm session
/orchestrator resume                # paused invocation, reported warm round, or fresh recovery
/orchestrator abort                 # release live child; row remains retryable
/orchestrator retry [rowRef]        # explicitly fresh child with stored instruction
/orchestrator stop                  # dispose child and cancel run
/orchestrator say <text>            # message running/paused child
/orchestrator view [child|parent|auto]
/orchestrator help [verb]
```

Three resume paths must not be confused:

| Situation | Route | Cost |
| --- | --- | --- |
| `paused` inside an unfinished invocation | `/orchestrator resume` → `resume(note)` | no new round |
| `reported` child still in its warm window | `orchestrator_continue`, or `/orchestrator resume` routed through the same continue admission | one new attempt on the same session |
| no retained child (expired, aborted, contract change) | `/orchestrator resume`'s explicitly labelled **fresh** recovery, or `orchestrator_retry` | one fresh round |

`orchestrator_continue` refuses a child that is not report-ready: `settling`
(report in flight), `paused` (use resume), `running` (wait) and a released child
(`child released — use orchestrator_retry (fresh)`). It never accepts a row. The
slash `retry` reuses the stored instruction; the tool's amended `instructions`
is stored for later retries.

The old hyphenated command family and
`preview|approve|refine|finalize|cancel` verbs are removed (`stop` replaces
`cancel`). `/review` also uses a verb grammar; review starts only in Plan.

## Execution limits (configuration)

Execution defaults live under `workflow.orchestrator` in the same two settings
files as the other workflow blocks:

```json
{
  "workflow": {
    "orchestrator": {
      "stallTimeoutMs": 1200000,
      "gitTimeoutMs": 60000,
      "maxAttemptsPerRow": 5,
      "continueGraceMs": 900000,
      "maxInstructionChars": 8000
    }
  }
}
```

- Files: global `~/.pi/agent/settings.json`, project `<cwd>/.pi/settings.json`.
- Precedence: defaults < global < project, merged **field by field**.
  `stallTimeoutMs` accepts 60000–7200000 ms and is raised to the session's
  effective shell cap plus 60 s; a Build turn is aborted only after that much
  silence, never on a total-turn budget. `gitTimeoutMs` clamps to the shell
  guard's hard cap; `maxAttemptsPerRow` accepts 1–100; `continueGraceMs`
  accepts 1–900000 ms (the 15-minute default is also the ceiling);
  `maxInstructionChars` accepts 1–1,000,000. `childTimeoutMs` is inert in
  existing files: the key round-trips without a diagnostic but nothing
  enforces it.
- A non-numeric or non-positive value is ignored **with a diagnostic** naming the
  key and the ignored value; it is never silently treated as the default.
- `workflow.orchestrator.verificationTimeoutSeconds` is removed and produces one
  deprecation diagnostic. Verification is ordinary bash bounded by the shell
  guard.

### `maxAttemptsPerRow` — total started rounds

`maxAttemptsPerRow` (default 5) is the **total number of started work rounds per
row, including the initial dispatch**. Fresh retries, post-report continues,
`/orchestrator retry`, `/orchestrator resume` after a report and the operator's
released-child recovery all draw from the same persisted history and the same
cap. A pause/resume inside an unfinished invocation starts no round and is not
charged. A preflight refusal (missing row, invalid contract, oversized kickoff)
consumes nothing; a launch/provider failure after the round started is a real
recorded round and is not rolled back.

At the cap the route refuses with `code: "attempt_cap"`, pauses the run with a
`blockedReason` naming the row, shows the remaining acceptance items and the
audit command, and asks the user to decide: accept with evidence, authorize
re-scoping, or explicitly raise the setting. There is no silent extra round, no
automatic plan edit and no forced acceptance. Switching tool names cannot reset
a budget, and reload restores the history.

A migrated pre-v2 row has **unknown** historical rounds. It is reported as
`unknown history` and fails closed; it is never rendered as 0/5, and raising the
limit does not repair it.

### `continueGraceMs` — warm retention window

`continueGraceMs` (default 900000 ms = 15 minutes, and the validated ceiling)
bounds how long a `reported` child is retained for `orchestrator_continue`. The
window covers the parent's review→repair gap. On expiry the child is released
exactly once, its recorded report is preserved, and a later continue refuses as
released. Expiry never accepts a row or completes the run.

### `maxInstructionChars` — advisory warning only

`maxInstructionChars` (default 8000) is an **advisory warning threshold**. It
never refuses, slices or clamps delivery. Above it, the tool result carries:

```
Instruction length {n} exceeds advisory threshold {threshold}; delivery is decided by the full 12000-character kickoff budget.
```

The warning is diagnostic text in the tool result, not part of the child prompt.
An instruction above the threshold whose assembled kickoff fits is delivered
unchanged. Raising or lowering the threshold changes warnings only.

## The authoritative kickoff bound

Kickoff assembly is the **single** prompt-size gate for every fresh, continue
and operator admission (`buildOrchestratorChildKickoff`). It renders the
sections in this order, then measures the entire assembled string including
delimiters:

`hardConstraints` → `identity` → `row` → `instruction` (omitted when empty) →
`workspace` → `protocol` → `repair`.

- `MAX_KICKOFF_CHARS = 12_000` counts all content **and** framing. Reported
  section sizes include the newline that separates each section, so they sum to
  the actual assembled length.
- A repair is complete or refused: `MAX_REPAIR_CHARS = 4_000`. It is never
  silently sliced.
- Overflow throws a typed `OrchestratorKickoffOverflowError` with
  `code: "instruction_too_long"`, the actual/allowed lengths and per-section
  sizes. Admission maps it to `{ok: false, code: "instruction_too_long"}`
  **before** child prompt submission or run/attempt mutation, so an oversized
  continue leaves the held child and report intact and consumes no round.
- Actual messages:

```
Assembled kickoff is {actual} characters; maximum is 12000. Section sizes: {sizes}. Shorten instructions/repair or split future work; nothing was dispatched.

Repair text is {actual} characters; maximum is 4000. Section sizes: {sizes}. Shorten the repair or split future work; nothing was dispatched.
```

Remedies are to shorten essential instructions/repair or split future work into
independently verifiable rows. There is **no `instructionFile` parameter** and no
file indirection: the plan adds no such reader.

## Per-row execution contract

`hardConstraints`, `forbiddenTools` and `shellQuarantine` are **per-row contract
fields**, not global settings. They restrict only the row that carries them,
cannot widen host policy, and are not alternatives to `orchestratorChildTools()`:
that function derives the child's effective allowlist/required set *from* the
row contract.

The supported start-row shape is the flattened `orchestrator_start.steps` object
(there is no nested `row.contract`):

```
{ text, workspace?, hardConstraints?, forbiddenTools?, shellQuarantine?, acceptance? }
```

- `hardConstraints`: up to 20 strings, rendered first in the kickoff. Advisory
  prose; it never widens host policy.
- `forbiddenTools`: up to 20 tool names removed from the child's effective
  allowlist and enforced at the execution gate. `workflow_todo` cannot be
  forbidden; the contract is refused if it tries.
- `shellQuarantine: true` (or `bash`/`powershell` inside `forbiddenTools`)
  normalizes to a no-shell contract: `bash` and `powershell` are removed from both the effective
  allowlist and the required set, and `explore` is removed from the allowlist so
  a no-shell row cannot launch a subagent that uses shell. `workflow_todo`
  remains mandatory and bootstrap still fails if a required tool is absent.
- **The declared row contract is the only permission source.** Dispatch,
  retry and repair prose is advisory and can never add or remove a tool. A bare
  standalone line `No shell` / `No shell.` with no matching structured
  restriction is a typed `unstructured_no_shell` preflight refusal: nothing is
  dispatched, the row contract is not written, and no round is charged. Scoped
  clauses (`no shell search writes`), negated sentences, quoted text, fenced or
  indented code and marked log/transcript lines are ordinary prose. Declare an
  intended ban at `orchestrator_start`; prose is never a permission channel.
- Restrictions are enforced at the child's execution gate even if a tool is
  later reactivated, and refusals are reported explicitly. A contract change
  after a child was created requires a fresh child; a warm reported child with a
  different `contractKey` is refused with `orchestrator_retry` guidance.

Independently versioned compatibility:

- Child context `ORCHESTRATOR_CHILD_VERSION` is 3 and must carry all three
  fields. The parser accepts **exactly** v2 and v3: v2 normalizes to the v3
  in-memory shape with legacy defaults (`hardConstraints: []`,
  `forbiddenTools: []`, `shellQuarantine: false`) without erasing a known
  persisted row contract. Malformed fields and unknown versions are refused in
  both the custom-entry and JSON-message forms.
- Run schema `ORCHESTRATOR_RUN_SCHEMA_VERSION` is set by the run module and
  bumped whenever the persisted row/disposition shape changes; supported legacy
  readers migrate explicitly (rows, phase and report text preserved, `revision`
  initialized, historical attempts marked unknown, legacy acceptance
  `not_evaluated`). Completed legacy rows stay completed, but an unaccepted
  legacy report cannot pass the acceptance gate without new evidence or a
  separately authorized override. Check `orchestrator-run.ts` for the current
  value rather than relying on a number in prose.

## Undone dispositions and continuity

`orchestrator_skip` closes ONE row as undone, never accepted: `policy_undone`
(a public policy forbids required work, e.g. `workflow.commitPolicy: never`),
`dependency_blocked` (an unmet declared prerequisite), or `unresolved`. It
requires the exact run/row revision (and latest attempt id when an attempt
exists), releases a report-ready child first, and never mints evidence or a
completion receipt. The bound TODO row is cancelled for presentation only.

Rows have optional `dependsOn` earlier refs. **Omitted means no declared
prerequisite**, so a plain-string run keeps running after an undone row; only
declared dependents are marked `dependency_blocked` transitively. When no
further row can run, the run ends terminal `incomplete`, naming accepted,
undone and not-run checks. A paused-at-cap run can still be closed this way;
review is never blocked by the cap.

Continuity is bounded: one pending decision is keyed by run/row/attempt/revision.
The extension sends one wake, then at most two nudges when the parent is idle
and made no progress. `sendMessage` is fire-and-forget, so delivery alone is
not progress; a changed fingerprint cancels the nudges. One-shot print/JSON
hosts refuse to bind a run because they exit before a report can arrive.

## Acceptance, revisions and completion

`orchestrator_accept` closes exactly one row. Required input:
`rowRef`, `expectedRunId`, `expectedAttemptId`, `expectedRevision`,
`evidenceSummary`; optional `overrideReason`.

- **`expectedRevision` is the ROW revision** (`OrchestratorRunRow.revision`), a
  non-negative safe integer from `orchestrator_status`. It increments once per
  authoritative attempt/report/failure/abort, acceptance and
  instruction/contract change.
- **`workflow_todo.expectedRevision` is the TODO-LIST revision.** The two are
  never aliased. A `workflow_todo` list change does not consume a row revision,
  and a row revision is not a TODO-list revision.
- The gate requires the current run/row, the latest attempt's own recorded
  report, an exact run/attempt/revision match, and either satisfied row
  acceptance checks derived from the latest attempt's evidence or a genuine
  host-authorized override. A stale revision/attempt, a missing or stale report
  and a report still in flight are refused.
- It refuses while the child is `starting|running|paused|settling`. A
  report-ready (`reported`) child is accepted only by first releasing it through
  the idempotent fenced release path; after that await the gate re-checks run id,
  attempt id, row revision, latest report and the captured TODO binding/revision,
  then commits acceptance and TODO completion with no owned child remaining.
  Acceptance is what releases a `reported` child; expiry never accepts.

### What counts as row acceptance evidence

A start-time `acceptance` criterion is either a string (advisory, always `NOT
EVALUATED`, so it cannot pass the normal gate) or an object with a machine
`check`. The evaluation uses host-observed evidence from **this attempt only**:

| `check` | Satisfied when |
| --- | --- |
| `{kind:"command", match, exitCode}` | an observed command containing `match` has a real exit status equal to `exitCode` |
| `{kind:"path", path}` | `path` (or a path under it) is in the attempt's changed paths |
| `{kind:"coverage"}` | baseline-to-final coverage is complete |

`evidenceSummary` is recorded for audit but is never proof. A model-supplied
override reason or `authorized: true` is never authorization: an override needs
a host-recorded user decision (`decisionId`, `authorizedAt`, `reason`) scoped to
that run/row/attempt/revision. `expectedAttemptId: null` is legal **only** for an
identity-less migrated legacy row with such a scoped authorization; an attempt id
is never synthesized to make a legacy report pass.

No other route closes a row: `workflow_todo` `done`, `update`, `toggle` and
list-rebinding refuse to complete or replace a bound, unaccepted run row.
Cancellation remains cancellation — it stops the row and leaves it unaccepted.
Ordinary non-orchestrator TODOs keep their existing behaviour.

## Inspection, retention and audit

### Status and paged evidence

`orchestrator_status` with no arguments is the bounded, read-only status: phase,
per-row round count against the cap, last attempt kind, last report
classification, run/attempt identity and row revision for acceptance,
instruction/assembled-kickoff delivery sizes, remaining acceptance items,
elapsed time, retained-child expiry and the next allowed action. For a row with
a recorded report it also prints the exact acceptance arguments to copy
(`expectedRunId`, `expectedAttemptId`, `expectedRevision` = that row's revision)
— the model does not have to guess or reuse a TODO-list revision.

A detail request is:

```
orchestrator_status({ rowRef, attemptId?, page?, pageSize? })
```

- `rowRef` is required for any detail request; an unknown ref is refused.
- `attemptId` omitted selects the latest recorded attempt explicitly; an unknown
  id is refused. The selector never falls back to another row or attempt.
- `page` is a 1-based integer (default 1). A page past the recorded evidence is
  refused instead of selecting different data.
- `pageSize` is an integer 1–50 (default 20). Every category prints its own
  `page X/Y, showing a-b of N` line.

Categories: baseline (kind, root, head, capture time/reason, fingerprint counts,
dirty entries with status codes and gaps), delta availability and pre-existing
dirty count, coverage counters and reasons, changed paths, committed paths,
commands with structural status/exit code, mutations, skipped checks with their
reasons, acceptance checklist items, and delivery sizes. Retention is reported
per collection as `retained` of `observed` with `omitted by retention
(truncated=…)`; a collection without omission metadata says so instead of
inventing a count. Detail text is bounded at 12,000 characters with a visible
truncation marker telling the caller to page.

`/orchestrator inspect [rowRef]` prints one row's root, text, stored instruction,
round history, acceptance status and remaining items, last report and child
line, and points at `orchestrator_status` for paged evidence. The operator verb
takes only the row ref: it supports **no** paging arguments, so do not pass
`page`/`pageSize` to it.

A reconstructed continue-round kickoff length is a **lower bound**: repair text
for a continue round is not persisted, so status marks the measurement `exact:
false`. Only a fresh dispatch's recomputed assembled length is exact.

### Report-ready ownership and next-action precedence

`reported` is a real owned phase, not a cosmetic label. While it is held, run
completion and parent worktree mutations are refused, and the child's report is
the row's current decision point. Status says "retention window elapsed; release
pending (not yet released)" until the release actually happens — it never claims
a release that has not run, and never claims a settled child is always released.

Next-action precedence: terminal → wait (running/settling) → paused operator
resume (no round charge) → reported (accept or continue, subject to evidence and
the cap) → an unreviewed report with no warm child (accept/retry, never continue)
→ cap or unknown history (escalate; never another repair) → dispatch the next
row. A row with a recorded report is always handled before "dispatch next row",
even when `currentRef` points elsewhere.

### Read-only audit script

```text
node scripts/audit-orchestrator-loops.mjs <session.jsonl> [--until <ISO>] [--baseline] [--json]
```

It reads a Pi session JSONL from disk only: it never instantiates a session or
provider and never writes to the audited file. Exit codes: `0` audit printed
(and baseline passed when requested), `1` baseline mismatch, `2` invalid
CLI/cutoff, `3` unreadable input/parse error.

`--baseline` asserts the fixed approved snapshot and requires exactly
`--until 2026-11-30T12:49:15.305Z`; it is never silently applied to the growing
file:

| Baseline item | Value |
| --- | --- |
| Rows attempted | 2 |
| Parent dispatch/repair calls | 2 `dispatch` + 15 `retry` = 17 |
| Instructions above 12,000 chars | 16 |
| Child reports | 16 (14 all-completed, 2 cancelled/no-open) |
| Rows accepted | 1 (inferred from recorded requests/results, not a live verdict) |

Scope caveats: the supplied-file baseline is a **~9-hour slice** of the reported
three-day task, not the whole 72 hours. Later appended events must be reported
separately from the cutoff. The cutoff may exclude a tool result, so the script
distinguishes requested parent calls, confirmed attempt identities from
tool-result details, and display-only transcript events. Instruction length in
the audit is the parent `instructions` argument only, not the assembled kickoff.
Historical acceptance outcomes are inferred. The measured pattern does **not**
prove every retry was caused by truncation: work complexity, prose-only
completion signals and cold-start retries all contributed.

## Ownership, recovery and completion

- Ownership follows execution phase, not the mere existence of a run record.
  Prose reaches a running child, queues for a paused child, and receives a wait
  notice while starting/settling. A `reported` child is owned until it is
  accepted, continued or released. Dormant records do not lock ordinary prompts.
- With no owned child, a list whose rows are all completed/cancelled transitions
  to `completed`. Run completion refuses while an owned/continue-eligible child
  exists, even if every TODO looks settled. A recorded failure or abort takes
  precedence and preserves an interrupted/paused outcome and reason.
- Completed/cancelled runs are sealed: dispatch, retry, continue and resume
  cannot revive them. A new start replaces a terminal or fully settled run once
  no child is live. Stop is the escape if the rows can no longer settle.
- Abort preserves an existing report and leaves the row retryable. A released or
  settled child reports nothing to abort instead of overwriting its report.
  Aborting a report-ready child releases it through the same fenced path without
  rewriting the recorded report.
- Reload restores the current run record (v1 snapshots migrate) but never
  auto-launches work. A running phase becomes interrupted because its child was
  lost; explicit retry starts a fresh child. An idle run between rows retains its
  report and can dispatch the next row. Old frozen snapshots/journals are not
  migrated.
- Edits remain after abort, stop or provider failure; none rolls back files.
  Shell quarantine persists across reload; use the explicit user-owned reset when
  appropriate, never claim an unavailable check passed.

## Panels and model switches

`/orchestrator view` selects the parent or child TODO panel and telemetry.
`auto` follows a current owned child, including a retained report, and returns
to the effective parent scope as soon as the child is released, disposed or
absent. A branch rewind detaches child TODO presentation even when the child
still runs and the same run/row is restored; custody, reports and routing are
unchanged, and a fresh launch follows again. Explicit `parent` stays pinned;
explicit `child` falls back to that parent scope while no child is eligible.
Historical child evidence remains available through `orchestrator_status`.
`/todos` and Terminal `Ctrl+Alt+O` target the effective panel. Child Auto/Show/
Collapse/Hide preference is independent and scoped to its run; parent preference
remains plan-scoped. `/todos clear` refuses in child view. Generic host action
groups expose the same choices, including empty/headerless states, and omit the
child TODO toggle while a live child is detached from presentation.

Profile/role changes switch live owners in place at the next provider request,
without aborting the current request. Each owner gets a durable model-switch
audit, while activation summaries use one info notice per command. A child-local
profile choice never changes the parent's launch model or global defaults.

## Multiple repositories and compatibility

A run declares at most eight repository roots. The session root is primary;
roots are resolved and duplicate, broad, missing or overlapping declarations
refused. A row names one root (`workspace` for a non-primary root); cross-repo
work uses multiple rows. Dispatch cwd must resolve within declared roots.

Generic contribution v1 remains additive: older hosts keep supported rows and
ignore unsupported kinds. Missing host capability must be reported honestly, not
inferred from status prose. Publishing npm Workflow does not stage a Pi Desktop
bundle; verify that repository's lock and artifact separately.

## Verification status

This documentation describes the current contract; it is not acceptance
evidence. The documentation work was performed on the unactivated branch
`fix/orchestrator-loop-efficiency`. No global install, package publish, reload,
release or live run was executed, and this branch must not be described as
released or live-verified.

- **Manual checks remain NOT RUN**: real provider/model turns, visible
  Terminal/Desktop child rendering, packaged Desktop E2E, live `/reload`, and
  native/physical GUI interaction. See
  [live acceptance](orchestrator-live-acceptance.md); its checklist is still
  NOT RUN, and historical engine checks there do not verify the current
  dispatcher.
- **The declared local dependencies are now installed for verification.** After
  explicit user authorization, a lock-respecting local
  `npm ci --include=dev --ignore-scripts` ran in the four extension package
  directories, creating ignored `node_modules` only; there were no manifest,
  lockfile or global changes. With that local toolchain, the workflow package
  typecheck (TypeScript 5.5.4, Workflow SDK 1.5.0) exited 0, all 117 registered
  workflow test files executed (2131 tests pass, 0 fail, 0 skip), root
  `npm test` was 223/223, and `npm run verify` passed 4/4 packages (`workflow`
  packed 104 files). Those are local dependency-backed results, not live
  acceptance. The current evidence record, including the parent-owned replay of
  the approved `## Verification` block, is
  [the loop-fix verification receipt](orchestrator-loop-fix-verification.md).
- **Repaired in the regression-closure row:** the active LSP run's current-fix
  `TS2345` at `agent/extensions/workflow/orchestrator-tool-runtime.ts:208`
  (`acceptance: unknown[]` not assignable to
  `readonly OrchestratorRunAcceptanceCriterion[]`) is fixed, not suppressed:
  `orchestrator-run.ts` now exports the single `parseAcceptanceCheck` decoder,
  the tool boundary narrows with it (`normalizeToolAcceptance` returns typed
  criteria) and `toolStepsInputError` refuses a malformed `check` before the run
  mutates instead of casting or silently dropping it. A targeted local
  diagnostic run shows that error gone and no new error in the touched modules.
  At the time of that LSP run, overall typecheck was **not** green and remained
  **blocked**: the declared `pi-*`, `typebox` and `@types/node` packages were
  absent from the workspace (the installed SDK build also shipped no
  `dist/index.d.ts`), so the remaining
  `orchestrator-child-view.ts:101,108` `TS7006` renderer parameters were
  unresolved-SDK contextual typing — the identical pattern exists unmodified at
  HEAD in `review-ui.ts`, and no silent LSP result is a clean project verdict.
  The later user-authorized local dependency installation removed that
  environmental blocker: the workflow package typecheck then exited 0. That is
  package-level compiler evidence for this checkout, not a claim that every
  editor/LSP surface, platform or host environment is type-clean. The earlier
  `evidence.ts` `TS2345` stayed repaired via `readStatus`'s discriminated
  union.
- Real-provider turns, Terminal/Desktop rendering, live reload and packaged
  Desktop behavior remain human acceptance work. The SDK event bus is not
  publisher authentication and extensions are trusted executable code, not an OS
  sandbox.

## 2026-12-03 — host Build composition and criterion identity

- **Ordinary Orchestrator execution uses the parent callable tool surface.**
  The child must have the same executable tools direct Build has. The default
  extension captures the parent's surface from the first `orchestrator_*` tool
  call, loads the parent's real extension files in the child, and shares
  `builtin:mcp`/inline/synthetic definitions. The child's active/callable sets
  and source identities are verified before the first provider request. Without
  a captured surface, `orchestrator_start`/dispatch/retry/continue refuse with
  `build_tools_unavailable` **before** a child is allocated or a round charged.
  Direct Build and all other modes are unaffected. A one-shot print/JSON host is
  refused with `build_tools_unsupported_host`.
- **Warm identity is explicit.** Each attempt records the parent surface
  generation it was created under; a continue under a changed surface is refused
  instead of refreshing the child.
, not substrings.** A `check` may use
  `argv` (preferred) or the legacy `match`, tokenized and compared at the
  executable boundary. A quoted `echo "npm test"` is not proof; a compound or
  piped invocation (`npm test | tail`) is `masked` and can never satisfy the
  check. The latest matching invocation decides, must exit the declared code
  (including a declared nonzero), and must be newer than the last observed
  mutation. Unrelated failing probes are reported as residual and do not veto a
  different proven criterion; a declared required check that fails still blocks.
- **Dispositions are terminal.** `orchestrator_skip` writes an authoritative
  undone disposition; a late report, failure or abort cannot mutate that row and
  acceptance is refused as `row_disposed`. A stale skip validates the attempt
  before releasing the warm child.
- **Host failures are typed and do not invite instruction rewrites.** Failed
  attempts carry `failureKind` (bootstrap, provider, execution timeout, tool
  budget, report timeout, policy, operator stop, unknown). The report tells the
  parent to remediate a host/infrastructure failure instead of starting another
  autonomous repair round. Provider backoff no longer counts as child execution
  time, and a continuity wake that lands while the parent is busy re-arms for
  the next idle boundary without consuming the delivery budget.
- **Persistence versions:** run schema 5 (v1–v4 readers retained), accept schema
  3, tools 7, adapter 8, mission 12; child marker stays v3 with its legacy
  reader.

## Recovering a merge left open by a terminal run

A terminal run (`incomplete`, `cancelled`, `completed`) cannot hand off Git work.
That is deliberate: the run's rounds, dispositions and TODOs are sealed.

If an approved merge is still open, use the separate parent-only recovery route:

1. `orchestrator_git_recovery` `action:"preview"` with the sealed
   `runId`/`rowRef`/`attemptId`/`revision` and the exact `branch`,
   `firstParent`, `source`. It is read-only and prints the branch, both parents,
   the candidate tree and every path it would commit. Unrelated staged or
   untracked paths, unresolved conflicts, a foreign sequencer operation and any
   inherited `GIT_DIR`/`GIT_INDEX_FILE`/config redirection are refused.
2. `action:"adopt"` with that `previewToken` and the same identity. It requires a
   real host decision and records a `workflow-git-recovery` session entry; it
   performs no Git write.
3. `action:"finalize"` re-verifies the exact candidate, applies
   `allow`/`ask`/`never`, and commits only the reviewed paths. It proves the
   exact two-parent commit, the candidate tree and cleared merge state, and
   records a Git receipt.

Recovery never reopens the run, accepts a row, charges a work round or
dispatches later rows. A proved artifact is not acceptance of the sealed row.
Under `never` stop for user instruction; under `ask` the user sees the exact
scope once. If the repository changes after the review or consent, the approval
is stale and nothing is written.

## Parent parity (2026-12-05)

In Orchestrator mode the parent has the same Builder tools and policy
decisions as Build. It can finish the task itself or delegate a row; only one
writer may own a worktree at a time.

- Use `orchestrator_release` to free a report-ready child before you edit or
  run Git. It spends no work round and keeps the report, TODOs and evidence.
- The parent TODO list is independent of the delegation list. A terminal run
  stays sealed: a normal user request is ordinary parent work with new TODOs,
  not a sixth delegated round and not acceptance of old rows.
- Git follows the shared gate: `never` blocks model Git, `ask` asks, `allow`
  permits normal work. The user's `/commit` is the only explicit `never`
  exception and is bound to one repo/HEAD/index/message.
- The typed Git tools were removed. A `requiredGit` step is rejected; archived
  v7/v8 rows with `requiredGit`/`gitHandoff` are readable but held from
  acceptance as `legacy_git_obligation`.

## Holds, stops and linked recovery (2026-12-05)

The run record is the authority for what may happen next. A settled TODO list,
an old report or a cancelled TODO is never proof that a row is closed.

### Holds versus dispositions

- `orchestrator_hold` writes a durable, nonterminal `hold` on one open row:
  `cause` (`custody`/`preflight`/`host`/`prerequisite`), bounded `outstanding`
  codes, the latest attempt id (or null) and the row revision at hold time.
  It creates no attempt, discards no report and spends no round.
- `orchestrator_resume_row` rechecks exactly that hold. Custody clears only when
  no parent reservation overlaps the worktree scope; a prerequisite clears only
  when every declared earlier row is **accepted**; host/preflight requires
  explicit verified evidence. A still-live or unevidenced blocker stays held.
  It starts no child and spends no round; dispatch/retry remains a separate,
  fenced action.
- `orchestrator_skip` is final and refuses a held row. A cap refusal or a
  temporary blocker is never a skip basis; caps stay enforced and the truthful
  wait is surfaced instead.

### Stops

`/orchestrator stop` persists `stopIntent` (run/session/child identity, source,
state `pending_drain`) before any awaited teardown. The stop is sealed
`cancelled` with a `stopReceipt` only when the proof-producing recheck reports
`no_child` or `drained` for the SAME intent (`orchestrator_abort {recheck:true,
intentId}` or a second `/orchestrator stop`). On timeout, refusal, crash or
reload the run stays `stopping` with `reconciliation_required`; status and the
composer render `Stopping — reconciliation required`, never `idle`, `cancelled`
or retry-ready. A terminal run is stopped idempotently without relabelling it.

### Linked recovery

`orchestrator_recover` appends a new open row linked to the closed one:
`lineage.logicalId`, the exact `source` (run/ref/attempt/revision/kind),
`observedRounds` and `unknownHistory` copied from the predecessor chain. The
closed row's report, acceptance and disposition are untouched. For a sealed run
it creates a successor run with `recoveredFrom` and one open recovery row.
Registration launches nothing and charges no round; the delegated TODO item is
appended at the new row's exact ref (`runTodos.replace`, duplicate-key and
ref-mismatch refusal with rollback). `resolveRowRoundBudget` adds the lineage
rounds, so a new ref never resets `maxAttemptsPerRow` and an unknown-history
source stays `unknown_history`.

### Schema and downgrade

The run schema is v9. v1–v8 records still restore; a v9 record read by a v8
build is rejected by design (it has no reader for the new fields). The new
reader distinguishes absent from unreadable: an unreadable or newer record
refuses start/dispatch with repair guidance instead of silently starting over
it. The Git-handoff legacy threshold is pinned to v8, so existing `proof` /
`prepared` handoffs stay actionable.
