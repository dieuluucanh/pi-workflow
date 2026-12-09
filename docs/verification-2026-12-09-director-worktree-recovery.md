# Verification — Director nested custody and session-worktree ownership (2026-12-09)

**Plan:** `.pi/plans/2026-12-09-1422-director-worktree-audit-repair.md`
**Source:** `feature/session-worktree` at `de10349` plus this change.
**Scope:** the P0 settlement/custody repair and the P1/P2 corrections it depends on.

No live provider, private profile, credential or original session file was read
for this change. The original Director session and Pi-Mobile were not modified.

## What changed

- **Nested wait is child-owned.** A leased, memory-only port
  (`director-nested-run-port.ts`) is reserved by the parent, stamped on the
  retained child's live manager, attached by the child's own `session_start`,
  and closed over by the parent handle. The parent reads the child's native run
  id/phase/pending-work instead of its own `orchestratorRun`. Leases are
  compare-and-delete and reject foreign/expired/replaced ids.
- **Typed terminal observation.** A retained deadline yields `outcome: "timeout"`
  (not a text-only wake) and routes through the same terminal lifecycle.
  Diagnostics are captured before teardown.
- **One scoped custody release.** `releaseDirectorCustody` sets a durable
  `custodyBlocker` (`releasing`), aborts and awaits the coordinator settle,
  claims the child's registered drain (nested Build child stopped first), then
  disposes leaf→parent and releases the node. `unconfirmed` keeps dispatch, root
  mutation/Git preflight and acceptance fenced. The teardown registry preserves
  live entries, reports capacity instead of evicting, and supports awaitable
  drain and live-lifetime hooks. `waitForChildPauseSettlement` no longer accepts
  an unrelated settle.
- **Transactional warm turns.** The consumed token is captured before minting;
  refused answer/feedback/resume roll back BOTH the durable row and the
  controller phase (`reopenQuestion`/`reopenPlan`). A deferred reviewer
  `agent_end` fallback is bound to its pass generation and settle baseline.
- **Terminal recovery and wakes.** A run closed with UNDONE work is terminal
  `incomplete` (`director_run_incomplete`; the process-local retry latch is
  removed). Old proofs with no remaining role attempt return
  `proof_required_attempt_cap`. Wakes key on the admitted decision identity,
  never `updatedAt`.
- **Exact admission.** Canonical containment (symlinks/junctions resolved)
  happens before reading; relative paths resolve against the owner cwd. The
  reviewed plan binds exact SHA-256 whole-file/body digests and the approved
  roadmap binds its own digest. The admitted repository freezes HEAD + logical
  index fingerprint and acceptance refuses drift without Git mutation.
- **Native terminal proof.** Native completion follows row authority (not the
  TODO projection); terminal receipts dedupe per bound native run; machine
  coverage is truthful (`coverageObserved`, `coverageComplete` only when
  observed and nothing pending); `nativeProof` rows must be unique/complete and
  match the joined run. Acceptance performs no Git write.
- **Worktree projection.** Only the root owner writes root status/activity; a
  root outside Director is not forced `running`; the ticker honors the widget
  gate; the disabled gate covers the bare overlay; overlay abort confirms.

## Verification results

Run from the repository root unless noted. See the command table below.

| Command | Result |
|---|---|
| `cd agent/extensions/workflow && npm run typecheck` (`tsc --noEmit`) | exit 0, clean |
| `npm run check:policy` | exit 0, **104/104** checks passed |
| `npm run check:read-policy` | exit 0, all checks passed |
| `npm test` | exit 0, **2622/2622 pass**, 0 fail, 0 cancelled |
| `git diff --check` / `git diff --cached --check` | exit 0 (CRLF notices only) |
| `npm run release:verify -- --pack-only --packages workflow` | 1/1 package passed, **131 files packed** |

Deterministic coverage added or extended:

- `director-nested-custody.integration.test.ts` (registered in `scripts.test`):
  real root + retained Orchestrator + Build factory instances over a controllable
  SDK double; the root/child closures are independent; a retained Orchestrator
  that dispatched Build work is recorded as waiting instead of `no_report`; an
  abort drains the child and clears the blocker.
- `git-preflight.test.ts`: logical-index identity ignores order/stat churn,
  detects real drift, a failed listing is a blocker, and secondary roots are
  part of the frozen baseline scope.
- `director-recovery.test.ts`: exact artifact round trip and malformed-present
  proof grants nothing.
- `orchestrator-child-teardown.test.ts`: live-preserving capacity, drain claim,
  identity-scoped idempotent take/revoke.
- `orchestrator-accept.test.ts`: truthful `coverageObserved` provenance.

## NOT RUN

- **Real Windows Terminal walkthrough** (approved roadmap → revised Planner →
  nested multi-Build wait → exact receipt → next milestone → completion, plus
  abort/timeout/reload). Requires a human at a real TUI.
- **Live-provider smoke.** No provider was called.
- **Cross-process worktree isolation.** Unchanged by design: the store is
  process-local; two terminals sharing a checkout remain unsupported.

## Operator procedure for the affected session

1. Keep `pi-mobile` private while retained copies may exist; decide credential
   rotation with the owner (names-only evidence, no contents read).
2. Verify all descendants/processes stopped and the active refs still contain
   only `.gitignore` and the unchanged `DIRECTOR.md`.
3. Review the unaccepted work and the 19 staged candidate names; the owner
   decides reconciliation without erasing evidence or rewriting history.
4. The reviewed F0 document is planning input only: obtain a fresh matching
   handoff/admission. Do not replay the old unbound report or edit caps.
5. H2 (security decisions) and H1 (fixture review + exact-candidate first
   product commit) remain human requirements; H3 remote setup is separately
   authorized.

## Deferred

- Checkpoint/rewind policy, history retention and shadow-store cleanup
  (separately authorized; unchanged here).
- Director Git-write bridge activation (still inert; acceptance never stages or
  commits).
