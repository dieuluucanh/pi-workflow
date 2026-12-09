# Incident — Director child reported `no_report` after a real run

**Date:** 2026-12-08
**Area:** `agent/extensions/workflow` — Director mode, session worktree
**Severity:** critical (Director mode unusable)

## What happened

In a real terminal Director session (`pi-mobile`), two `director_dispatch` calls
each spent 221–296 s in the Planner child and then returned:

```
The Planner settled without a question or plan_ready report (failed).
details: { ok: false, code: "no_report" }
```

`director_status` showed `child failed` and milestone F0 `[failed]`. `/worktree`
printed only `root` and one accepted reviewer, because Planner/Orchestrator
nodes were never created.

## Root cause

Director dispatches created the child with the default in-memory
`SessionManager` (`SessionManager.inMemory`, `persist = false`), so
`getSessionFile()` was `undefined`. The whole Director protocol reads the child
session **file** (`readDirectorChildSettlement`), which returns `undefined` for
an absent path. The Planner did write its plan and did append
`workflow-child-report` — into a manager that was never persisted.

The child Orchestrator had the same defect, with a worse symptom: its `run_end`
report was unreadable, so `director_accept` answered “has not reported run_end
yet” forever.

## What changed

- `prepareChildSession` (worktree-session.ts) always creates a durable session
  under `<agentDir>/worktrees/<rootId>/sessions/`; `persistNode` controls only
  the store records. Director dispatch/approve pass `rootId`/`nodeId`/
  `sessionId`/`sessionManager` and `finalize` the node.
- Milestone transitions are routed through `director-run.ts` (retry reset,
  `beginPlanner` node id, `planDelivered`, `approveMilestone`,
  `beginOrchestrator`, `runEnded`, `failMilestone` with an optional report), so
  attempts, caps and timeouts are enforced.
- Settlement consults the controller phase (timeout / paused / failed); the
  configured timeouts race the awaited turn; `markStarted()` runs before the
  await; a failure records the child's last assistant text, phase, attempts and
  session file.
- `director_accept` reads the same settlement instead of a stale `lastReport`.
- The session tree renders the real hierarchy with progress, an active marker
  and frozen terminal elapsed; `/worktree` opens a live overlay.
- `workflow.worktree.enabled` defaults to **true**; an explicit `false` remains
  the rollback, and a prepare failure degrades reviewer/Build children to the
  legacy in-memory path with one warning.

## Verification

- `npm run typecheck` (agent/extensions/workflow): clean.
- Focused `node --test` set for the changed modules (director run/protocol/command,
  worktree config/session/view/wiring/command, child-session control,
  review-runtime, compat baseline, no-legacy-engine, orchestrator parity):
  **138/138 pass**.
- Full `npm test` in `agent/extensions/workflow`: **2539/2539 pass**.
- Root `npm run verify`: **workflow ok (126 files packed)**. The gate also runs
  the three other packages, which fail in this checkout with
  `Cannot find type definition file for 'node'` / packed-load
  `ERR_MODULE_NOT_FOUND` inside the packed temp copies — an environment
  (`@types/node` not packed) failure unrelated to the workflow change and
  present before it.

## NOT RUN

- Manual terminal walkthrough (approve a roadmap, pause/resume/steer a live
  child, watch the pinned tree) — no interactive terminal was used.
- A live provider run of the new persisted Planner/Orchestrator path.
