# Verification — Director review recovery and shell deadlines (2026-12-10)

**Plan:** `.pi/plans/2026-12-10-0001-director-review-recovery.md`
**Source:** `feature/session-worktree` at `a3e0532` plus this change.

## What changed

- **Typed review outcomes.** `ReviewState.failure` (`provider`/`timeout`/
  `stalled`/`bootstrap`/`aborted`/`unknown`) and `reviewerModelSource` are
  carried into the Planner report as `reviewFailure`/`reviewModel` and into
  the single row-level `DirectorMilestone.review` record. A failed review is
  `failed`, not `rejected`; `rejected` is reserved for `revise`/`block`.
- **Run review entitlement.** `DirectorRun.reviewRequired` is captured at
  start and drives the Planner dispatch, the parent fallback and the
  `director_approve` mismatch check; a settings flip cannot make an honest
  child report `off`.
- **Progress-bounded review.** `ReviewModeConfig.idleTimeoutMs` (default
  180 s, 0 disables, clamped 30 s–900 s) arms a per-pass no-event watchdog.
  A silent provider fails as `stalled` with the last event/model/elapsed; an
  infrastructure failure no longer consumes the content-revision budget.
- **Exact-artifact Director re-review.** `director_review` (and
  `/director review`) adopts the bound `.pi/plans/` bytes once, runs the
  isolated reviewer in a no-write scope, and records exactly one counter
  (`reviewAttempts` for a content audit, `reviewRetries` for an infrastructure
  failure; `maxReviewAttempts=2`, `maxReviewRetries=3`). `planDelivered`
  resets both on a new body identity and clears stale `reviewedPlanArtifact`/
  `review`; `director_feedback` clears them too. A stale fence, custody
  blocker, live child, post-round byte change or pre-aborted round records
  nothing and spends no counter.
- **Verdict-aware transitions.** `director_approve` returns
  `review_failed`/`review_rejected`/`review_missing` (never an
  orchestrator-attempt check for a review). `director_retry` preflights the
  role cap before any custody release, refuses a failed review with
  `review_retry_requires_review`, and keeps a rejected artifact as
  `previousPlan`. `/director resume` without a paused child is non-destructive.
- **Inspection surface.** `director_status` shows the review verdict/failure,
  review attempts/retries, plan/artifact identity, reviewer model/source and
  the bounded findings summary; the plan_ready wake is verdict-shaped.
- **Reviewer provenance.** The reviewer model label names its source
  (`profile:<name>`, `role:reviewer`, `fallback:planner`); a profile shadow is
  announced once; Director children inherit the parent profile when they have
  no explicit choice.
- **Shell deadlines.** The persistent shell quarantine and its persisted/
  inherited state are removed. Every `bash`/`powershell`/`review_bash` call
  still receives a finite default (120 s) or capped explicit timeout. A
  request-scoped, in-memory budget pauses shell only after **3 native
  timeouts** and resets on a new user prompt or `/shell-guard reset`; a single
  timeout never blocks the next call. Empty-probe/invalid-timeout refusals are
  pre-launch and do not count. The row-level Orchestrator `shellQuarantine`
  contract is unchanged.

## Verification results

Run from `agent/extensions/workflow` unless noted.

| Command | Result |
|---|---|
| `npm run typecheck` | exit 0, clean |
| `npm run check:policy` | exit 0, **104/104** checks passed |
| `npm run check:read-policy` | exit 0, all read/folder checks passed |
| Focused suite (`review-recovery`, `review-runtime`, `planner-handoff`, `director-protocol`, `director-recovery`, `director-run`, `director-command`, `director-tool-runtime`, `director-tools`, `review-policy`, `profiles`, `roles`, `session-lineage`, `shell-guard`, `shell-guard-extension`, `shell-guard-config`, `shell-guard-process`, `director-review`) | **166/166 pass** |
| `npm test` | **2632/2632 pass**, 0 fail, 0 cancelled |
| `git diff --check` / `git diff --cached --check` (repo root) | exit 0 (CRLF notices only) |
| `npm run release:verify -- --pack-only --packages workflow` | 1/1 package passed, **132 files packed** |

## NOT RUN

- Live provider call, credential read, a real reviewer session, a real
  multi-child Windows Terminal walkthrough, and the `/director review`
  overlay in a real TUI. The review/status/timeout paths are covered by pure
  and in-process fakes; the quota/timeout fixture uses fakes and clocks.
- A real OS process-tree kill under the packaged host on Windows is covered
  by `shell-guard-process.test.ts` using local child processes, not a live
  TUI.
