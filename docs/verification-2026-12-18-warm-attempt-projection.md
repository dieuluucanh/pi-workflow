# Verification — Warm-continuation attempt identity and worktree projection

Date: 2026-12-18. Plan: `.pi/plans/2026-12-18-1619-director-warm-attempt-projection.md`. Baseline: clean `feature/session-worktree` at HEAD `e0ce0b1`; this change is confined to `agent/extensions/workflow/{index.ts,worktree-outcomes.ts,worktree-session.ts}` and the associated existing test suites plus this evidence document. Node `v24.22.2`, local SDK `1.5.0`, package `@dieulc/workflow@0.21.0`.

## Observed incident and repair

Fresh Director session `01a289b4-bc0d-719f-b9d1-4a81dc7fbc86` had four Builder sessions accepted while three nodes displayed `reported`:

| Row | Node | Node current attempt before repair | Native accepted attempt | Node status before → after |
| --- | --- | --- | --- | --- |
| 1 | `builder-b4258d` | `row-1-attempt-mxt698rj-1` | `row-1-attempt-mxt698rj-1` | `accepted` → `accepted` |
| 2 | `builder-584ce3` | `row-2-attempt-mxt6d723-2` | `row-2-attempt-mxt6lw9u-4` | `reported` → `accepted` (`refs.attemptId` advanced to `-4`) |
| 3 | `builder-e59ad0` | `row-3-attempt-mxt6nbvn-5` | `row-3-attempt-mxt6pntl-6` | `reported` → `accepted` (`refs.attemptId` advanced to `-6`) |
| 4 | `builder-a765c9` | `row-4-attempt-mxt6qjf6-7` | `row-4-attempt-mxt6upp5-8` | `reported` → `accepted` (`refs.attemptId` advanced to `-8`) |

Cause: the worktree node is session-scoped and was created with only the initial `refs.attemptId`; `orchestrator_continue` reused the retained session with a new attempt id without advancing the node, and the projection resolver required exact attempt equality. The native ledger remained authoritative and correct throughout.

## M1–M3 implementation evidence

- **M1** (`worktree-session.ts`, `index.ts`):
  - Added `advanceWorktreeAttempt` (identity-checked by root/run/row/session, terminal first-wins, idempotent when already current).
  - Invoked only inside the authoritative continuation admission after `admitWorkRound` succeeds; refreshes the in-memory `WorktreePrepared.node` handle so the existing attempt-fenced status/activity/release/clear guards keep working for attempt N+1.
  - No schema version change and no new `WorktreeNodeRefs` field; `refs` stays scalar and earlier attempts remain in the native ledger and resolvable through the stable `sessionId`.
- **M2** (`worktree-outcomes.ts`, `index.ts`):
  - Resolver now joins by session identity (`rootId`, `runId`, `rowRef`, `sessionId`) with legacy exact-attempt fallback only when `sessionId` is absent; duplicate/foreign/ambiguous joins are refused.
  - Added `authoritativeFinal` to projections and the superseded-attempt fence: a session match only locates the node; writes are allowed only for the node's current attempt or the row's authoritative final outcome (accepted attempt, disposition attempt, or latest attempt). Older superseded attempt projections return `superseded_attempt` and write nothing.
  - Accepted projection updates the node's current `refs.attemptId` and revision/decision refs with durable readback; terminal cancelled/failed records remain first-wins.
- **M3** (`worktree-outcomes.ts`, `index.ts`):
  - Existing `projectRestoredRunOutcomes` restore path now works with the session-scoped resolver; also set `currentSessionCtx` at the start of `session_start` so restore-time root resolution is correct before the later bind block.
  - `diagnoseHistoricalWorktreeOutcomes` candidate join is session-scoped so a nonterminal `reported` node carrying an earlier attempt id is reported as a supported discrepancy instead of `missing_node`; existing `/worktree status` read-only rendering is reused.
  - Historical `01a2894d` cancelled nodes remain unresolved (`possible_false_cancellation_or_genuine_stop`) and are never auto-mutated.

## Tests added/updated

- `worktree-session.test.ts`: `advanceWorktreeAttempt` identity fencing, idempotence and terminal first-wins.
- `orchestrator-continue-admission.test.ts` (real extension fixture): warm continuation advances the single node attempt and keeps handle guards live; rejected continuation leaves node attempt/status unchanged.
- `worktree-outcomes.test.ts`: session-scoped legacy resolver, later-warm-attempt projection from a stale reported node, superseded-attempt refusal with zero writes, session-scoped historical diagnosis supported vs cancelled-unresolved with zero-byte replay.
- `worktree-outcome-consistency.integration.test.ts` (real registered extension): multi-attempt warm journey with zero accepted/node mismatches; restore reprojection of an accepted later attempt onto an earlier-attempt reported node with idempotent repeated restore; worktree-disabled acceptance path with no display records.

## Disposable verification of the incident fixtures

Installed-profile files were only read; all writes went to disposable temp copies.

- Live `01a289b4` disposable copy + actual run ledger: 8 accepted rows; 3 stale nodes changed; all 8 nodes `accepted` with `refs.attemptId` matching the accepted attempt. Rows 2–4 advanced from their old attempts to `row-2-attempt-mxt6lw9u-4`, `row-3-attempt-mxt6pntl-6`, `row-4-attempt-mxt6upp5-8`.
- Historical `01a2894d` disposable copy + actual run ledger: `changed: false`, `discrepancies: 0`, `unresolved: 8` all `possible_false_cancellation_or_genuine_stop`, every copied node file byte-identical before/after. No installed-profile file was modified.

## Commands and results

- `npm --prefix agent/extensions/workflow run typecheck` — exit 0.
- Focused suite command from the approved plan (`worktree-outcomes.test.ts`, `worktree-session.test.ts`, `worktree-store.test.ts`, `worktree-view.test.ts`, `worktree-overlay.test.ts`, `worktree-outcome-consistency.integration.test.ts`, `orchestrator-child-controller.test.ts`, `orchestrator-continue-admission.test.ts`, `orchestrator-lifecycle.test.ts`, `orchestrator-accept-integration.test.ts`) — **194 tests, 194 pass, 0 fail, 0 skipped, exit 0**.
- `npm --prefix agent/extensions/workflow test` — **3388 tests, 3388 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo, exit 0** (126.3s).
- `git diff --check` — exit 0.
- `git diff --cached --check` — exit 0.
- Disposable verification script (`verify-warm-attempt.mjs` in OS temp, run with `node --experimental-transform-types`): live `01a289b4` copy `changed: 3`, all 8 accepted nodes matched accepted attempts (`liveOk: true`); historical `01a2894d` copy `changed: false`, `discrepancies: 0`, `unresolved: 8` all `possible_false_cancellation_or_genuine_stop`, all node bytes unchanged, exit 0.

## Package registration

No new test or production module was added; all touched suites are already explicitly registered in `agent/extensions/workflow/package.json` (`worktree-outcomes.test.ts`, `worktree-session.test.ts`, `worktree-outcome-consistency.integration.test.ts`, `orchestrator-continue-admission.test.ts`, etc.). No package registration change was required.

## Outstanding limitations / not claimed

- Live-provider acceptance, real human approval gates, terminal PTY acceptance, installed-profile reload/repair (operator action on next reload), historical node-file mutation authority and platforms other than this Windows host were not executed.
- Legacy attempts with no `sessionId` whose node carries a different `refs.attemptId` remain `missing` with a diagnostic, as documented in the plan.
- The original `01a2894d` historical incident remains read-only evidence; no automatic mutation was added.
