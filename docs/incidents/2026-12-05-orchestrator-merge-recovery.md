# 2026-12-05 — Recovery of a merge left open by a terminal Orchestrator run

## What happened

Session `01a24042-71ac-7223-b9ba-bd883cdf8abf` ran plan
`.pi/plans/2026-12-04-1117-director-workflow-readiness.md` as run
`run-mx91c48o-orchestrator-work`.

- Row 1 was bound as plain text. It had **no** typed `requiredGit` and no Git
  handoff state.
- Row 1 was closed `unresolved` after 5/5 work rounds; rows 2–17 were recorded
  `dependency_blocked`; the run ended terminal `incomplete`.
- The approved merge was nevertheless left open in the worktree:
  branch `feature/director-mode`, `HEAD=42838f2…`, `MERGE_HEAD=f980571…`,
  11 unmerged paths.
- After a reload, `orchestrator_git_handoff` `action:"finalize"` refused with
  `code:"terminal"`: *“a terminal run cannot hand off Git work”*.

That refusal is correct. `incomplete` is terminal, and the run-bound handoff
must not reopen it. What was missing was a **separate, explicitly authorized
recovery route** for the exact open merge.

## Why relaxing the terminal guard would have been wrong

`0784bd2` gates handoff tools on mode + a bound non-terminal run. Independent
defects made a simple guard removal unsafe:

1. `restoreRow` did not round-trip `requiredGit`, `gitHandoff` or
   `commitOutcome`, so a typed required-merge row became an ordinary
   accept-able row after a reload.
2. `finalizeRequiredMerge` staged reviewed paths and then committed the **whole
   index**, proving parents only after the commit. There was no binding of the
   consent to a reviewed tree, and no reload reconciliation.
3. The plain historical row had no typed obligation or verification checkpoint
   at all, so `prepare`/`finalize` could never have adopted it.

## What this repair changes

- **Run schema 8** round-trips `requiredGit`, the full `gitHandoff` state and
  `commitOutcome`. Unreconcilable records are held in `repair_needed` with a
  visible reason instead of being dropped (a dropped Git-bearing row is
  salvaged, never silently downgraded).
- **Handoff phases**: `prepare_intent`, `prepared`, `verified_pending_git`,
  `pending_consent`, `write_intent`, `artifact_verified`, `stopped`,
  `repair_needed`. Write intent is persisted before the first live Git write.
- **Reviewed candidate**: a scratch index (temp `GIT_INDEX_FILE`) builds the
  exact candidate tree without touching the live index. Every would-be staged
  path is shown; paths outside the two-parent merge are refused as unrelated.
- **Consent**: one host decision bound to the reviewed snapshot; identity,
  branch/HEAD/MERGE_HEAD, policy and tree are rechecked after the UI await and
  before any write. Drift invalidates the approval.
- **Bounded Git runner** gains an invocation-only `env` and
  `redirectingGitEnvKey`, so recovery reads refuse inherited `GIT_DIR`/
  `GIT_INDEX_FILE`/config redirection.
- **`orchestrator_git_recovery`** (parent-only, absent from the child surface)
  is a separate route: `preview` (read-only) → `adopt` (real host decision,
  own session entry `workflow-git-recovery` v1) → `finalize` (one exact
  two-parent commit, Git receipt only). It never reopens the run, accepts a
  row, charges a round or dispatches later rows.

## Verbatim incident call order (retained transcript)

Line numbers are from the original JSONL. 392 plain-string start row;
463–465 child opens the merge; 751/759 and 1069/1077 timeouts; 1212 attempt 3
settled with open TODOs; 1387/1390 final optional cancellation and exit-2
probe; 1412 unresolved disposition; 1492 terminal `incomplete`; 1518 restored
status; 1522 finalize; 1523 exact `code:"terminal"` refusal.

## Evidence

**Reproduced in disposable fixtures (green tests):**

- `orchestrator-git-recovery.test.ts` — codec, `repair_needed` fallbacks, preview
  refusal (branch/HEAD/source/foreign operation/unmerged/truncated), stage
  parsing, token drift, sealed identity binding.
- `orchestrator-git-recovery.integration.test.ts` — real factory: terminal
  refusal still refuses; preview is byte-for-byte read-only; stale token and
  denial write nothing; `ask` adopt+finalize creates exactly one two-parent
  commit with cleared merge state, unchanged sealed run/TODOs and no later
  dispatch; `never` leaves the merge open.
- `git-bounded.test.ts` — env injection never mutates `process.env`; every
  redirecting variable is refused before spawn.
- `orchestrator-run.test.ts` — v8 round-trip and v7 migration/recovery states.

**NOT RUN:** live provider, real TUI, a real multi-root host, and the actual
`feature/director-mode` merge. The original run, its TODOs, its 5/5 budget and
its blocked dependents were not read or modified by this repair.

## Supported operator path after this fix is merged and `/reload`-ed

1. `orchestrator_git_recovery` `action:"preview"` with the sealed
   run/row/attempt/revision and the exact `branch`, `firstParent`, `source`.
   Read-only; shows parents, tree and every path.
2. `action:"adopt"` with the returned `previewToken` and a real host decision.
   Records a recovery entry; no Git write.
3. `action:"finalize"`. Under `ask` it asks once; under `allow` it commits;
   under `never` it stops for user instruction. It proves the exact two-parent
   commit and clears the merge.
4. Report the Git receipt. Do **not** treat it as acceptance of the sealed row
   and do **not** auto-dispatch rows 2–17.
