# Verification — Director review routing: roadmap review and child delegation (2026-12-11)

**Plan:** `.pi/plans/2026-12-11-0829-director-review-submit-deadlock.md`
**Source:** `agent/extensions/workflow` in `feature/session-worktree`, on top of the
staged idle-clock / profile-aware fallback / `directorChildIsLive` baseline.

## What changed

- **`/director review` is roadmap-only and writable.** `runRoadmapReview` targets
  `run.roadmapPath` when a run is bound, otherwise the authoring roadmap. It sets
  `currentPlanFile` and `lastPlanWritePath` to the roadmap before the round (and
  restores them only when the round did not leave a pause for that roadmap), calls
  `notePlanTargetForReviewCycle`, and runs the normal `executeReviewRound` with
  `planPathOverride`. The Reviewer Revisions are appended to the roadmap via the
  normal `applySubmittedPlan` path; there is no no-write scope or exact-artifact
  body guard. A completed bound-run review appends the revision heading and
  changes `planHash`, so the existing `roadmap_changed` blocker and fresh-session
  recovery apply. The approved `roadmapHash` / `roadmapArtifact` are never
  rewritten from a review.
- **Child-plan review is delegated.** New `director_delegate_review` and
  `/director delegate-review <milestone-ref>`. It targets the current retained
  `plan_ready` Planner child, captures the consumed turn token, drains a current
  settlement, mints with `directorChild.feedback()`, puts the row back into
  `planner` with the stale plan authority cleared, and calls
  `launchDirectorChildTurn({ ref, text: "/review", warm: true })`. The child runs
  its own `/review` (Planner → Reviewer) and its next `plan_ready` report is
  recorded on the target row. The child's automatic `agent_end` handoff remains
  the automatic review; `lastReviewedPlanHash` (set by the successful child
  round) short-circuits it to "already reviewed".
- **Removed the wrong child exact-artifact path.** The no-write `writePlan`
  Director branch, `readPlan`'s scope branch, `directorReviewScope`,
  `directorReviewOperation`, `directorReviewResumeAdmission`,
  `DirectorReviewOperation`, the two `/review resume` interceptions, the
  `runDirectorReview` body, the child admission/record helpers, and the child
  tool/port/handler wiring are gone. The normal `applySubmittedPlan` append is
  the only write path.
- **Surfaces/docs.** `/director review` has no child target; the old `[node-id]`
  review completion was removed. `/director delegate-review` completes
  plan-ready milestone refs. `director_review` is the roadmap review (no
  parameters); `director_delegate_review` requires `ref`. README,
  `docs/director.md`, CHANGELOG and the compat baseline were updated.
- **Tests.** Roadmap target/pause-safe restore/appendix invalidation/outcome,
  command grammar/completions, tool schema/validation/routing, the 13-tool
  surface, controller feedback, and the compat baseline.

## Verification results

Run from `agent/extensions/workflow` unless noted.

| Command | Result |
|---|---|
| `npm run typecheck` | exit 0, clean |
| Focused suite (`director-review`, `director-command`, `director-tool-runtime`, `director-tools`, `director-child-controller`, `child-session-control`, `review-runtime`, `review-command`, `planner-child`, `director-nested-custody.integration`) | **103/103 pass** |
| `compat-baseline.test.ts` + `no-legacy-engine.test.ts` | **14/14 pass** after the baseline gained `director_delegate_review` (13 tools) |
| `npm test` | **2745/2745 pass**, 0 fail, 0 cancelled |
| `npm run check:policy` | **104/104 checks passed** |
| `npm run check:read-policy` | all read/folder policy checks passed |
| `node ../../../scripts/verify-packages.mjs --pack-only --packages workflow` | 1/1 package passed, **141 files packed** |
| `git -C …/session-worktree diff --check` | exit 0 (CRLF notices only) |

## NOT RUN

- **Live provider/TUI probes.** No live provider or terminal UI was available in
  this execution, so these were not run:
  1. `/director review` on an authoring/pre-dispatch roadmap (reviewer append,
     roadmap edit, pre-dispatch re-approval path).
  2. `/director review` on a bound run with an approving review and a revise
     review (both must return `roadmap_changed`; run/rows unchanged).
  3. `/director delegate-review <ref>` on a live `plan_ready` child (child
     `/review`, child-plan appendix, next `plan_ready` recorded, automatic
     handoff deduped).
  4. A different/non-current target refusal and a real child review pause/abort.
- **Live child review timing.** The delegated `/review` and the child's
  `agent_end` handoff are covered by the deterministic controller/command/tool
  tests and the existing review runtime tests; the live model turn was not
  exercised here.

The deterministic gate above is the verification for this change. The live
probes must be recorded after a real provider/TUI run.
