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
  `beginOrchestrator`, `runEnded`, `failMilestone` with an optional report).
  **Amended 2026-12-09:** this did *not* mean attempts, caps and timeouts were
  fully enforced. The 2026-12-09 audit found retry always resets a row to
  `pending`/Planner, the feedback budget reads a row counter only the in-memory
  controller increments, and Orchestrator pause/resume settlement reused the
  Planner path. See `docs/verification-2026-12-09-director-session-reliability.md`.
- Settlement consults the controller phase (timeout / paused / failed); the
  configured timeouts race the awaited turn; `markStarted()` runs before the
  await; a failure records the child's last assistant text, phase, attempts and
  session file. **Amended 2026-12-09:** the await still blocked for the whole
  child turn, so a nested run lasting longer than the fixed timeout was aborted
  while progressing, and the Orchestrator settle path did not check timeout or
  paused phases.
- `director_accept` reads the same settlement instead of a stale `lastReport`.
  **Amended 2026-12-09:** reading the settlement is not enough — acceptance
  trusted any `run_end` kind without validating the active run/attempt or
  terminal row authority, and the child-written report could contradict the
  Reviewer's verdict (documented below).
- The session tree renders the real hierarchy with progress, an active marker
  and frozen terminal elapsed; `/worktree` opens a live overlay.
- `workflow.worktree.enabled` defaults to **true**; an explicit `false` remains
  the rollback, and a prepare failure degrades reviewer/Build children to the
  legacy in-memory path with one warning.

## Verification

> Historical record. These results are preserved as reported on 2026-12-08 and
> are **not** re-verified claims after the 2026-12-09 audit.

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

## Audit addendum — 2026-12-09

A follow-up audit of a real Director session (`01a2562a…`, run
`director-mxeuy0cd`) confirmed the original in-memory failure and found the
repair incomplete. The full evidence record, including sanitized line anchors
and owner actions for the retained-data finding, is
`docs/verification-2026-12-09-director-session-reliability.md`.

- **Confirmed:** the in-memory manager explains the original unreadable
  settlement. Whether each historical child wrote a report that was then lost
  cannot be recovered from the root log; it is unobservable, not proven.
- **Not enforced as claimed:** retry is role-blind, the feedback cap reads a
  counter the durable record never increments, Orchestrator pause/resume used
  the Planner settlement path, and the nested Orchestrator settle path returned
  `ok` with no terminal report while its child was already idle.
- **Not sufficient for acceptance:** `run_end` kind alone was treated as
  authority, and the headless handoff dropped the Reviewer verdict while
  `director_approve` checked only the plan hash. A rejected durable report was
  dispatched.
- **Not a workflow conclusion:** forbidden shell syntax, shell quarantine, role
  restrictions and a provider billing error also appeared in the session. They
  are not causes of the missing child tool surfaces.
- The original “NOT RUN” section below remains accurate: no manual terminal
  walkthrough and no live-provider run of the repaired persisted path existed
  when this note was written.


- Manual terminal walkthrough (approve a roadmap, pause/resume/steer a live
  child, watch the pinned tree) — no interactive terminal was used.
- A live provider run of the new persisted Planner/Orchestrator path.
