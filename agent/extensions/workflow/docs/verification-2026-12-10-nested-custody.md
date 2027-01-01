# Verification — Director nested custody across loader evaluations (2026-12-10)

**Plan:** `.pi/plans/2026-12-10-0623-director-nested-custody.md`
**Source:** `feature/session-worktree` plus this change.
**Scope:** Workflow host only. No live provider, no interactive Preview rollout,
no Pi-Mobile retry, no session-record edit, no commit/publish.

## What changed

- The nested-run reader and the child cleanup live on the lease stamped on the
  child's live SDK `SessionManager` (versioned `Symbol.for` key), not in
  module-local maps. `stampNestedRunLease` refuses a manager that cannot carry
  the slot; `createInProcessChildSession` refuses to create an unobservable
  child.
- The handle exposes its lease; the settlement reads the current admitted turn
  from the host-written turn binding instead of the creation-time lineage
  attempt id.
- A persisted `waitingFor` string is no longer liveness. A missing/revoked/
  mismatched projection is a typed `tracking_lost` failure with custody fenced.
- Every admission consumes the decision and replaces the previous observer;
  observer callbacks and queued wake sends are re-fenced by attempt/turn. The
  unused `terminal`/`activeChildren` port fields were removed.
- Custody release claims the lease's retained cleanup (single-flight), awaits
  Workflow-owned subprocess `close`/`exit` with a bound, sets `drained=false`
  when a nested owner has no claim, identity-scopes the blocker clear, and
  removes the evidence-free abort clear. `custodyBlocker` gains a non-blocking
  `released` phase with operator provenance; `/director abort|skip` can bind
  and confirm an orphaned scope after the operator verifies shutdown.
- `director_retry`/`/director retry` share one validated exact-plan path for
  `failed`/`interrupted` rows with a prior Orchestrator admission;
  `director_dispatch` no longer silently restarts them as a Planner.
  `director_approve` compares preserved provenance for a same-plan re-admission
  and refuses `legacy_provenance_missing`/`baseline_drift`; a new plan in the
  same run keeps first-admission capture.
- `WorkflowExtensionDeps.directorContinuity` adds a deterministic clock/
  scheduler seam (production defaults unchanged).

## Tests added / updated

| Case | File |
|---|---|
| Junction vs real path share one lease through the installed loader; same-path control; revoked lease cannot re-attach/read/claim | `director-nested-custody.sdk.test.ts` |
| Lease round-trip, frozen-manager refusal, compare-token attach/read/revoke, failed drain retained + single-flight, successor isolation | `director-nested-run-port.test.ts` |
| Retained Orchestrator dispatch records a wait and sends **no** Director decision wake while Build work runs; abort resolves the blocker to `released` | `director-nested-custody.integration.test.ts` |
| Failed Orchestrator row re-admits the same plan without a Planner; legacy same-plan row refuses; a Planner retry's new plan is a first admission | `director-run.test.ts` |

New test files are registered in `package.json` `scripts.test`
(`director-nested-custody.sdk.test.ts`, `director-nested-run-port.test.ts`).

## Run

- `npm run typecheck` — pass.
- `npm run check:policy` — 104/104 checks passed.
- `npm run check:read-policy` — all read/folder policy checks passed.
- `npm test` — 2642 tests, 2642 pass, 0 fail (~108 s).
- `git diff --check` and `git diff --cached --check` — clean (only Git's
  LF→CRLF notices; no whitespace errors).
- Scoped LSP diagnostics on the changed files — no confirmed findings;
  `index.ts` exceeds the LSP file-size limit, so `tsc` is the authoritative
  type check for it.

The real-loader alias case ran on this Windows host (junction created and
resolved to the same real path); POSIX directory-symlink behaviour is covered by
the same code path where the platform supports it.

## NOT RUN (honest boundaries)

- **Live provider / interactive Preview.** The full Director → Orchestrator →
  Build sequence with a real model was not executed; the fixtures use the real
  factory/loader and a controllable SDK double.
- **Real F0 recovery.** The Pi-Mobile row and its staged edits were not touched.
  Its `reviewedPlanArtifact`/`repoBaselines` were not re-validated against the
  current checkout, so recovery eligibility is unproven until an operator does
  that review.
- **Real stubborn subprocess.** The `close`/`exit` wait is bounded and covered by
  the settlement fixtures, but a child that ignores every signal was not run
  live; the timeout path keeps custody `unconfirmed`.
- **Cross-process isolation.** Only the in-process junction/real-path evaluation
  split was reproduced.
- **Interactive confirmation UI.** The bind/confirm/decline branches are
  implemented but were not driven through a real terminal overlay.

No private session content was copied into fixtures or docs.
