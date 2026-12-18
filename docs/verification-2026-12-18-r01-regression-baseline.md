# R01 — Registered Workflow regression baseline

Date: 2026-12-18. Scope: reproduces the eight false Builder cancellations through the real `workflowExtension` registration, real controller, real acceptance service and worktree store. No live provider, no installed profile and no historical transcript was read or modified.

## Source identity

- Checkout: `C:/Users/Lenovo/Projects/pi-worktrees/session-worktree`
- Branch: `feature/session-worktree`
- HEAD: `921f97e` plus the five staged files recorded in the audit (unchanged blobs).
- Package: `@dieulc/workflow@0.21.0`
- SDK: local `@earendil-works/*@1.5.0`
- Node: `v24.22.2`
- Engine under test: ordinary Orchestrator in the registered extension with the worktree feature enabled (default `true`). The test factory forwards the production `onDispose` callback on session teardown, matching `createOrchestratorBuildChild`.

## Fixture

`agent/extensions/workflow/worktree-outcome-consistency.integration.test.ts`

- Disposable temp project and agent directory (`tmpProject()`), empty settings, synthetic commands and model label.
- One Orchestrator run with 8 rows and child TODO totals `5,4,3,3,5,4,4,5`, all reported complete.
- Each row: registered `orchestrator_dispatch` → scripted Builder settle → registered `orchestrator_accept` with the current run/attempt/revision.
- Worktree root derived from the synthetic session id `worktree-regression-root`; only Builder nodes under the disposable agent directory are read.

## Observed baseline (before repair)

Command:

```sh
node --experimental-transform-types --test --test-timeout=120000 agent/extensions/workflow/worktree-outcome-consistency.integration.test.ts
```

Result: exit `1` on the production-path case; all 6 synthetic detector controls passed (known-bad accepted/cancelled detected, known-good accepted passes, disconnected projection detected, wrong attempt detected, genuine abort stays cancelled, unaccepted/failed rows not accepted).

Production-path observation:

- Run phase: `completed`.
- Accepted rows: `8` (accepted revision `2`, committed row revision `3`, report revision `2`, attempt identities matched).
- Detector mismatches: `8`, all `reason: accepted_row_node_not_accepted`, `currentNodeStatus: cancelled`, one per row `1..8`.
- Ordered trace per row: child `starting` → `running` → `settling` → report persisted into row → `onSettled` same-attempt reconciliation calls `abort()` → controller `!live` branch releases/disposes → production `onDispose` calls `worktree.release("cancelled")` → node persisted `cancelled`, row stays accepted.

This matches the audit: the accepted row and native receipt succeed while the displayed node is cancelled, and `releaseForAcceptance` is skipped because the controller phase is already `disposed` (`ownsChild` false).

## Expected after R02–R03

The same registered run must pass with zero mismatches and every matching Builder node `accepted`; the detector remains in the normal package suite as the negative control.
