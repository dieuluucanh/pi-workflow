# R02–R03 — Builder lifecycle and committed outcome projection

Date: 2026-12-18. Source: `feature/session-worktree` HEAD 921f97e plus the working delta (preserved staged files + R01–R03 repairs). Node v24.22.2, local SDK 1.5.0, package `@dieulc/workflow@0.21.0`.

## R02 changes

- `orchestrator-child-controller.ts`: `onSettled` persists the report only; `onReported` is delivered after the controller publishes `reported` for the same generation. A generation change fences both the transition and the wake. Normal phases are `starting → running → settling → reported` with zero aborts/disposals before the parent decision. Bounded report deadline and `report_timeout` failure path preserved.
- `index.ts`: removed the normal-settlement self-abort reconciliation from `onSettled`; wake delivery moved to `onReported`; generic `onDispose` no longer writes `cancelled` to the worktree (resource teardown only).
- `index.ts`: late callbacks are attempt-fenced when updating/releasing the prepared Builder node.

## R03 changes

- New `worktree-outcomes.ts`: single identity resolver (`rootId`, `runId`, `rowRef`, `attemptId`, `sessionId`), handle-as-accelerator validation, exact accepted-decision projection (report identity + accepted revision + decision validated revision/attempt + scoped authorization for human exceptions), terminal first-wins, idempotent write+readback, bounded diagnostics, and read-only historical diagnosis.
- Removed `acceptWorktreeNodeAfterCancel` unrestricted cancel→accept rewrite.
- `releaseForAcceptance` now performs custody release only; acceptance service commits and verifies durable persistence before publishing acceptance, then projects the outcome. Commit failure returns `commit_failed` and restores in-memory/TODO state; torn-write readback is checked.
- Node projection also handles failure, abort and undone/skipped dispositions; restore reprojects final outcomes idempotently; `/worktree status` appends a read-only diagnosis when the bound run disagrees with stored nodes.
- `worktree-model.ts`: versioned refs carry `reportRevision`, `acceptedRevision`, `decisionKind`, `decisionId` with validation.
- `worktree-view.ts`: reported history no longer keeps active selection or elapsed ticker alive without an explicit live owner.

## Verification evidence

- `node --experimental-transform-types --test --test-timeout=120000 agent/extensions/workflow/worktree-outcome-consistency.integration.test.ts`: 9/9 pass. The registered 8-row run now has `8 accepted rows`, `8 accepted Builder nodes`, zero mismatches; each node is `reported` before acceptance and `accepted` after, with exactly one child disposal for acceptance. Commit-failure control: `commit_failed`, row stays pending, TODO stays pending, retry succeeds.
- `... worktree-outcomes.test.ts`: 10/10 pass (known-bad/good projection, stale handle negative control, revision mutation, human-exception authorization, terminal first-wins, abort/failure/undone mapping, ambiguous resolver, read-only historical replay zero source-byte changes, failed write bounded diagnostic).
- `... worktree-session.test.ts orchestrator-accept-integration.test.ts orchestrator-accept.test.ts`: all pass (68 total in combined run).
- `... worktree-store.test.ts worktree-view.test.ts worktree-overlay.test.ts orchestrator-disposition.integration.test.ts orchestrator-commit-handoff.integration.test.ts`: all pass (66 total in combined run).
- `npm --prefix agent/extensions/workflow run typecheck`: exit 0.
- Negative controls: genuine cancelled/failed terminal nodes are not overwritten; accepted revision mismatch yields no accepted projection; dropped projection detected; failed durable commit prevents false acceptance.

## Remaining gaps

- Historical node-file repair for the confirmed eight-node incident requires separate authority; diagnosis is read-only and reports the pattern.
- `director-nested-custody.integration.test.ts` timings/fixtures are reviewed further in R05–R07.


Final batch-A boundary suite after package registration fix: 3378 pass / 0 fail (see R12 doc).
