# Verification — Director loop stabilization (2026-12-09)

**Scope:** the Terminal Director loop from Planner settlement through nested
Build acceptance and operator recovery, delivered in this Workflow checkout.
**Plan:** `.pi/plans/2026-12-09-1222-director-loop-stabilization.md`.
**Source baseline:** `feature/session-worktree` at `de10349`, plus this change.
**Test entry points:** `agent/extensions/workflow/package.json`
`scripts.test` (the only files `npm test` runs).

No provider, private profile, credential or live session file was read for this
verification. The original Director session and the Pi-Mobile repository were
not modified.

## What changed

- **Turn binding.** The parent writes a versioned
  `workflow-director-turn-binding` custom entry through the live child handle
  (`appendTurnBinding`) before every cold or warm prompt. The Planner
  question/plan and Orchestrator `run_end` producers resolve the newest binding
  from their own branch at emit time. A v2 record without a binding is its own
  `unbound` classification (never "legacy"), and a child that cannot record a
  binding is refused before the prompt without spending an attempt.
- **Warm turns.** `director_answer`/`director_feedback` consume the previous
  turn token; feedback invalidates the delivered plan authority before the
  round; resume mints a fresh turn token; the warm question cap is enforced.
- **Retained Orchestrator.** The Director Orchestrator is admitted as a
  retained print-mode child from its host-written lineage, and its run is
  observed across its own Build turns (`waitingFor`,
  `attempts[].outcome: "waiting"`) until one terminal `run_end`.
- **Transitions/recovery.** First-unresolved ordering, retry clears stale
  report/cursor/token/wait fields while preserving attempt history, accepted
  dispositions survive reload (`interruptRun` touches only live turns), and
  refused transitions leave the live child untouched.
- **Approval.** The approved roadmap is re-checked for every dispatch/approve;
  milestones must quote a distinct, ordered span of the approved body; plan
  paths are contained to `.pi/plans/`; the reviewed body hash is checked; the
  milestone gate fails closed without an approval UI; the decision is re-checked
  after the await.
- **Acceptance.** `director_accept` fences on the exact live attempt/turn/child
  receipt and never stages or commits. A legacy `commitRequests` payload is
  ignored with a bounded `director_commit_requests_ignored` note.
- **Continuity.** Real session-generation keys, cancellation on consumed
  decisions/shutdown, start and next-milestone wakes, and a superseded timer
  can no longer deliver a stale nudge.
- **Status/TODOs.** Accepted and UNDONE counts, next milestone/wait/attempt,
  and a bound TODO list mirroring accepted/cancelled rows.
- **Release hygiene.** `director-turn.ts`, `child-turn.ts`, `git-preflight.ts`
  and `orchestrator-host-admission.ts` are included in the packed package.

## Verification results

All commands run from `agent/extensions/workflow` unless noted.

| Command | Result |
|---|---|
| `npm run typecheck` (`tsc --noEmit`) | exit 0, clean |
| `npm run check:policy` | exit 0, **104/104** checks passed |
| `npm run check:read-policy` | exit 0, all checks passed |
| `npm test` | exit 0, **2615/2615 pass**, 0 fail, 0 cancelled |
| `git diff --check` (repo root) | exit 0 (CRLF notices only) |
| `npm run release:verify -- --pack-only --packages workflow` (repo root) | 1/1 package passed, **130 files packed** |

Deterministic coverage added in `director-loop-stabilization.test.ts`
(registered in `scripts.test`): turn-binding read/validation and newest-binding
precedence, `unbound`/`wrong_child`/`wrong_milestone`/`duplicate_turn`
classification, binding-before-prompt admission and the pre-change refusal,
retained nested observation across turns, warm answer/feedback/resume token
minting, retry/close/interrupt ledger behavior, roadmap quote/duplicate/reorder
refusal, retained-coordinator admission, continuity generation scoping, the
acceptance wording/no-batch-applier invariant, and the unreadable-index Git
blocker. Existing Director, Orchestrator, review and harness suites remain
green.

## NOT RUN

- **Real Windows Terminal walkthrough** (authoring → Review → approval → warm
  turns → nested Build → receipt-fenced acceptance → next milestone; overlay
  pause/skip/timeout/reload recovery). Requires a human at a real TUI.
- **Live-provider smoke** end to end. Requires the operator's approved account
  and target; no provider call was made here.
- **Real multi-Build nested run** against a live provider. The nested lifetime
  is covered deterministically, not with a live Orchestrator.
- **Visual confirmation of narrow-terminal/window sizing.** The height bound is
  code-checked, not rendered here.

These are readiness gaps, not passing results.

## Deferred work

- **Checkpoint/rewind policy.** `checkpoint.ts` still stages broadly and
  restores through internal Git outside the normal candidate policy; the prior
  names-only audit found harness/sensitive pathnames in a reachable shadow
  snapshot. This is the separately authorized checkpoint/rewind plan already
  described in `docs/verification-2026-12-09-director-session-reliability.md`.
  No checkpoint, rewind or history was touched here.
- **Director Git-write bridge.** Deferred and inactive. A future, separately
  authorized plan must cover authorized workspace and per-row receipt/path/
  content reconciliation (Windows, extra roots, baseline dirtiness),
  per-repository policy/index preflight (unreadable/conflicted probes,
  protected/excluded/outside/uncertain paths, `allow`/`ask`/`never`),
  HEAD/index/content races at staging/commit, truthful per-repository and mixed
  outcomes, and recovery from partial batches, staging/commit failure or
  interruption without overwriting user state or replaying a successful commit.
  No bridge activation or Git-write exercise happened here.

## Operator procedure for the affected session

Instructions only; this change did not modify that session, its children, its
repository or its history.

1. Keep `pi-mobile` private and do not push while retained copies exist; decide
   credential rotation with the owner (the audit read names, not contents).
2. Confirm the active refs still contain only `.gitignore` and the unchanged
   `DIRECTOR.md`, with `agent/` and `.pi/` ignored.
3. In a fresh session on the repaired runtime, inspect the preserved F0
   document as planning/review input. A matching fresh reviewed handoff and
   Director admission are required before any dispatch.
4. Do not replay the old unbound `plan_ready` record, do not reuse a stale
   attempt/turn, and do not edit caps or attempt counters.
5. H2 (human security decisions) and H1 (fixture review and the exact-candidate
   first product commit) remain human gates; H3 (remote setup) is optional and
   separately authorized.

## Residual notes

- The `workflow-child` marker stays v1; the turn binding is a separate v1 entry
  type, so a pre-change child is refused rather than reinterpreted.
- `none`/`legacy`/`unbound`/`unsupported`/`malformed` settlement states remain
  distinct; only a current bound record grants progress.
- Acceptance no longer performs any Git mutation; the root retains `/commit`.
