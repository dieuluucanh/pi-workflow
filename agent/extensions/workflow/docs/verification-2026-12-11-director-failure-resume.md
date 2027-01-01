# Verification — Director failure pause and session resume (2026-12-11)

Plan: `.pi/plans/2026-12-11-2339-director-failure-pause-resume.md`
Package: `agent/extensions/workflow`

## What changed

- `director-failure.ts` (new): pure failure classifier
  (`quota`/`auth`/`model_missing`/`host_bundle_stale`/`context_overflow`/
  `transient`/`protocol`/`unknown`), stale-host-bundle matcher and chunk naming.
- `director-resume.ts` (new): pure resume-target resolver (warm/reopen/readmit,
  explicit-id matching, ambiguity and ordering refusals) and the Director child
  model plan (`Planner` maps to the `builder` execution role, error text keeps
  `Planner`).
- `director-run.ts`: attempt identity (`sessionId`/`nodeId`/`sessionFile`/
  `model`/`failureKind`), durable `pause`/`lastFailure` row fields,
  `pauseMilestone`/`resumeMilestone`, restore validation. Retry clears `pause`.
- `director-child-controller.ts`: `markRecoveryPaused` (retains the failure text;
  `markResumed` mints the next turn token) and `providerRetries` threading.
- `index.ts`: `pauseDirectorAfterFailure` (durable pause, warm child retained,
  no custody release), failure settlement routes through it, stale-bundle watch
  on `message_end`, `/director resume` recovery path, model reconciliation on
  profile activation, corrected retry text.
- `worktree-session.ts`: `openChildSessionManager` (path + post-open owner
  validation) and `prepareResumedChildSession` (terminal node refused unless an
  operator `reviveTerminal` records provenance).
- `orchestrator-child-session.ts`: `resume` marker (skip re-appending lineage)
  and `providerRetries` forwarding.
- `director-config.ts`: `workflow.director.providerRetries` (0–2, default 1).
- Docs: `docs/director.md` ("Resume after failure", custody invariant),
  `agent/extensions/workflow/CHANGELOG.md`, package files/test inventory.

## Commands run

From `agent/extensions/workflow`:

```bash
npx tsc --noEmit -p tsconfig.json
node --experimental-transform-types --test director-failure.test.ts director-resume.test.ts director-run.test.ts director-recovery.test.ts director-command-lifecycle.test.ts director-child-controller.test.ts director-tree-control.test.ts director-nested-run-port.test.ts worktree-session.test.ts director-config.test.ts
node --experimental-transform-types --test director-nested-custody.integration.test.ts
npm test
```

## Results

- `tsc --noEmit`: **clean** (exit 0).
- Focused set: **105/105 pass**.
- `director-nested-custody.integration.test.ts`: **10/10 pass** after updating
  one pinned expectation. That test previously required a model
  `director_retry` after a failed settlement to return
  `operator_recovery_required`; the new contract pauses the run, so the model
  retry is fenced with `not_eligible` and the test now asserts the durable
  `paused` phase plus the recorded pause reason.
- `npm test`: **2790/2790 pass**. The first full run found the stale expectation
  above (1 failure); after the fix the full suite is green.

## NOT RUN / known gaps

- **Live TUI resume:** a real provider-limit failure, profile switch and warm
  resume of the same child in a terminal was not run.
- **Restart after a real Pi upgrade:** the stale-bundle message is detected and
  named, but a real restart/reopen against an upgraded install was not run.
- **Exact-session reopen admission:** the worktree layer can reopen a persisted
  session (`prepareResumedChildSession`) and the resolver can return `reopen`,
  but the `/director resume` handler currently re-admits on the recorded plan
  with an explicit note instead of wiring a reopened handle into admission.
- **Nested owner `recover` control:** deliberately deferred (Reviewer R8). An
  explicit nested id is routed to its owning child; resuming the owner continues
  the nested session. There is no direct nested `recover` method.
- **Profile-switch model reconcile:** the pure model-plan mapping is tested; the
  live `setModel` call on a retained Director child was not exercised by an
  integration test.
