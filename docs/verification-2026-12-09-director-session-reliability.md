# Verification — Director session reliability repair (2026-12-09)

**Scope:** audit and repair of Director review, delegation and recovery.
**Plan:** `.pi/plans/2026-12-09-0707-director-session-reliability.md`.
**Source baseline:** `agent/extensions/workflow` at `feature/session-worktree` /
`4bf32f8` (the implementation Preview actually ran), not `feature/director-mode`.

This record uses sanitized anchors only: session ids are shortened to the first
eight characters and no transcript line, profile path, credential value or Git
blob is reproduced. Evidence was read by name and line number.

## Confirmed findings

| Ref | Sanitized anchor | Finding |
|---|---|---|
| A1 | session `01a2562a…`, root JSONL lines 229–241 | Two Planner attempts (295.8 s, 220.9 s) returned `no_report` with persisted attempt count 0. |
| A2 | same session, lines 249–255, 272–302 | The failure was diagnosed through shell searches that hit legitimate deadlines; a later provider request failed with an unrelated HTTP 402 billing error, which is not the runtime cause. |
| A3 | same session, lines 311–395 | The nested Planner could not submit `plan_revision_done` (absent from its loadout) and the same question re-opened; the persisted question count reached 3. |
| A4 | same session, lines 394–398, 495–498 | The Reviewer recorded `approve`, the durable Planner report said `rejected`, and Director dispatched the milestone anyway. |
| A5 | same session, lines 498–501 | The nested Orchestrator lacked its own `orchestrator_*` tools, produced prose only, and Director still reported the child as running. |
| A6 | same session, lines 39, 401, 431–492 | An unborn repository with harness paths staged was not surfaced before execution; the first human commit included them, and the amend left the superseded commit reachable through the local reflog. |
| A7 | names-only inspection of the Preview checkpoint shadow repo | An independent shadow checkpoint (307 reachable checkpoint commits) still contains the `.pi/settings.json` and `agent/` pathnames, including the sensitive `agent/auth.json` name. File contents were not opened. |

## Owner actions for the retained data

These are recommendations for the repository/profile owner, **not** actions
taken by this repair:

1. Keep the repository private and do not push while the retained copies exist.
2. Assess credential rotation for anything that may have been captured in the
   old commit or the shadow checkpoint; the audit did not read the contents.
3. Decide what must be retained for the incident record before any local
   cleanup. Cleanup of the root reflog and the checkpoint history requires
   explicit authorization and a separate, reviewed procedure.
4. Do not rewrite or expire history, remove snapshots, or add sensitive-path
   exemptions merely to silence a guard.

This repair made no change to the root repository, its history, its reflog or
any checkpoint store.

## Checkpoint/rewind follow-up (documented, not implemented)

The audit confirmed that `checkpoint.ts` snapshots with a broad `git add -A`
and narrow static excludes, bypassing the resolved sensitive/folder/harness
policy, and that `/rewind` restores a tree through internal Git rather than the
normal write policy. The blank-history cap only runs GC and does not truncate
reachable history.

Resolving this is a **separate, separately authorized plan**. It must:

- reuse the same candidate-policy function and staging boundary introduced for
  Git writes here, not a second filter;
- use that function's non-staging path checks before restoring any historical
  tree in both `/rewind` and `/tree`;
- deliver, with synthetic fixtures only: unsafe legacy tree → message-only
  rewind; no snapshots on control-only turns or without custody; exact
  user/branch snapshot identity; a failed stage/commit never recorded as a
  fresh snapshot; truthful display versus physical history retention; and
  tests for untracked eligible paths, unsafe legacy restores, overlapping
  custody and failures.

No checkpoint, rewind or tree runtime behaviour changed in this repair.

## What the repair changed

- **Role tool contract (one declaration).** `parentToolPolicyForRole`,
  `buildParentToolComposition` and `validateChildToolSurface` now consume one
  role contract. Planner keeps `plan_revision_done`; a retained Orchestrator
  keeps its `orchestrator_*` tools; Builder keeps its row narrowing. A required
  tool that would be filtered away refuses before prompting.
- **Short admission + fenced settlement.** `child-turn.ts` and
  `director-turn.ts` launch a turn, return after admission, and settle once by
  attempt + turn token. Director dispatch/approve/answer/feedback/resume use
  the same shape; a recorded decision wakes the parent through
  `createOrchestratorContinuity`. The live child handle exposes a bounded,
  read-only branch accessor; settlement reads only entries after the consumed
  cursor.
- **Protocol v2.** `DIRECTOR_PROTOCOL_VERSION` 1 → 2 with attempt/turn binding.
  v1 is history only; an unknown active version surfaces
  `unsupported_protocol_version`, never `no_report`. An answered question is
  consumed once and does not replay.
- **Run v2.** `DIRECTOR_RUN_VERSION` 1 → 2 restores attempts, reports,
  questions and commit outcomes; v1 migrates to history (closed rows keep their
  disposition, open rows become interrupted) without replaying authority.
  Both restore routes share `restoreDirectorRunOutcome` and a
  `directorRunUnreadable` diagnostic that preserves the record.
- **Review verdict gate.** Headless and interactive handoff carry the same
  structured verdict; `director_approve` and `approveMilestone` require
  `approved` (or an explicitly recorded `off`). Missing/rejected/failed/stale is
  non-executable.
- **Git readiness + candidate policy.** `git-preflight.ts` owns the typed
  `unborn` / `head_unreadable` / `unmerged_index` / `protected_path` /
  `excluded_path` blockers and the one candidate-path policy. Preflight runs
  before an attempt is spent; deferred requests reconcile into one candidate
  per repository/baseline before any staging.
- **Acceptance is evidence-bound.** The nested Orchestrator emits `run_end`
  only when every row is accepted by the run record; `director_accept` consumes
  the recorded validated settlement and refuses a disposed/open row.
- **Custody + recovery.** Teardown entries for a live child survive the idle
  TTL; retry keeps a reviewed plan for an Orchestrator retry and otherwise
  restarts the Planner; every terminal transition releases the worktree node
  once; Director-bound milestones no longer print the Direct-Build
  `workflow_todo done` nudge.

## Verification results (2026-12-09)

Run from `agent/extensions/workflow` with the plan's commands:

| Command | Result |
|---|---|
| `npm run typecheck` | exit 0 (clean) |
| `npm run check:policy` | exit 0, 104/104 checks passed |
| `npm run check:read-policy` | exit 0, all checks passed |
| `npm test` | exit 0, **2593/2593 pass**, 0 fail, 0 cancelled |

Orchestrator parity subset (fast settle, continuity, pause/retain/release,
attempt cap, restore): `orchestrator-lifecycle`, `orchestrator-child-controller`,
`orchestrator-continuity`, `orchestrator-child-teardown`,
`orchestrator-same-session-restore.integration`,
`orchestrator-attempt-cap-integration` — **100/100 pass**, unchanged expected
behaviour.

New deterministic coverage (no provider, no live session):

- `director-reliability.test.ts` — sanitized reproduction matrix; v1/v2
  protocol; cursor replay; stale/duplicate/wrong-kind classification; run v1→v2
  migration; unknown-version refusal; verdict gate; all-accepted report.
- `child-turn.test.ts` — settle inside prompt, delayed settle, rejected prompt,
  timeout, explicit abort, Director adapter admission before prompt.
- `director-short-admission.test.ts` — dispatch returns while the child is live,
  one decision per settled turn, no duplicate accept, reload preserves the
  decision without starting a child.
- `git-preflight.test.ts` — unborn vs unreadable HEAD, conflicted index,
  policy-derived protected/excluded staged paths, candidate path refusals.
- `orchestrator-host-admission.test.ts` — root one-shot refusal, retained
  in-process Orchestrator admission, Planner/Builder refusal, no fake binding.

**Not run:** the manual terminal walkthrough (a human at a real TUI) and a live
provider run. Those were recorded as NOT RUN in the original incident and
remain unverified here; automated coverage above is the evidence for this
repair.

## Operator recovery for the original session (recommended, not executed)

The original Director session and its milestones are preserved. This repair did
**not** alter it, its repository, its history or any checkpoint.

1. Keep `pi-mobile` private and do not push while the retained copies exist.
   Decide credential rotation with the owner (the audit read names, not
   contents).
2. Verify the safe baseline: active refs contain only `.gitignore` and the
   unchanged `DIRECTOR.md`, and `agent/`/`.pi/` are ignored.
3. Correct the stale unborn/initial-commit assumptions in the *existing* F0
   plan only in a separately authorized planning turn. A fresh review is
   required: the old durable `plan_ready` report said `rejected`, so it is not
   execution authority.
4. Obtain a fresh matching review/handoff for the revised F0 plan, then retry
   F0 through the repaired runtime (short admission; do not poll).
5. H2 (human security decisions), H1 (fixture review and the exact-candidate
   first product commit) and optional H3 (authorized remote setup) remain
   human gates. This repair does not claim F0 complete and does not rerun it.
