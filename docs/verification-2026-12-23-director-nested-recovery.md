# Verification — Director nested incomplete recovery (2026-12-23 UTC)

Plan: `.pi/plans/2026-12-23-0933-director-nested-recovery.md`

## Repaired incident shape

An Orchestrator sealed `incomplete` with a mixed roster (accepted + disposed,
zero open) and published one `failed` report with `allAccepted=false`. Before
this change the root read every non-accepted wire status as live nested work,
waited through the full 20-minute silence window, replaced the cause with a
generic stall diagnostic, and left the controller `running`, so retry was
refused as `child_live`. Supervisor additionally left a failed row with an
unconsumed `result_assessment` decision after `attempt_reset`.

The regression traces now assert: one failure decision on the first settled
read/bounded sample on legacy and v3 Supervisor, no success receipt, zero stall
charge, no blind restart, unblocked retry, and an all-accepted control that
advances exactly once.

## Invariants implemented

1. **One native classification.** `classifyOrchestratorRun` in
   `orchestrator-run.ts` drives the nested-run port, settlement wait, report
   emission, acceptance proof and resume. Accepted and disposed rows are
   closed; only open/reported/held rows are outstanding.
2. **Verified incomplete outcome.** `validateNativeFailureProof` requires the
   current run/native id, exact independently observed roster, unique refs,
   terminal native evidence and `allAccepted=false`. Failed reports carry
   structured `nativeProof.disposed` detail from the authoritative run and
   never mint `nativeReceipt`.
3. **Atomic failure recording.** `failMilestone` records failure, classified
   cause, attempt outcome, consumed token and cursor together. `report` and
   `attempt_reset`/`milestone_closed` consume the exact pending decision and
   its owned hold atomically; stale or mismatched responses are refused without
   clearing the decision.
4. **Unified settlement/release.** Delivered failures mark the controller
   settled, drain through `releaseDirectorCustody`, and defer the release one
   microtask so an observer-discovered failure still finishes its `onSettled`
   decision. A waiting row, phase string, store node or ready report is never
   treated as proof of execution.
5. **Exact predecessor reconciliation.** `readSelectedSessionBranch` reduces a
   saved session file to one ancestry (fails closed on corrupt lines, missing
   parents, cycles and forks; malformed physical lines remain skippable for
   the legacy settlement reader). `reconcilePredecessorReport` runs before
   retry/reset/admission for `run_end`, verified `failed` reports and Planner
   `plan_ready` handoffs. Legacy and Supervisor record the result once without
   inventing a success receipt.
6. **Complete binding CAS and newest-attempt selectors.** Legacy and
   Supervisor custody compare attempt/turn/session/node; a released record is
   scoped to its attempt. `sessionIdentity`, `refsForId`,
   `directorCustodyBindingFor`, `directorAdmissionFor` and
   `directorRecoverySessionId` prefer the newest attempt and ignore stale mixed
   blocker/pause fields. Retry removes released provenance from the new owner.
7. **Native loops and retries.** Orchestrator continuity keys include session
   generation/run/row/attempt/revision/action, recheck ownership at delivery,
   suppress while a child is active, and publish exhaustion as a durable
   entry. Accept/skip next actions come from `selectNextAction`. Retry carries
   a bounded `recoveryBrief` through `performDirectorRetry` →
   `dispatchOrchestratorChild` → `orchestratorKickoffFor` →
   `buildDirectorOrchestratorKickoff`; kickoff/system wording makes the host
   the emitter of terminal reports. `recoveryRow`/`createSuccessorRunForRecovery`
   keep the source run identity and logical chain.
8. **Consistent root explanation.** Status rows show accepted/disposed/open
   counts and closed-disposition causes; paused roots with in-progress rows
   explain the hold; `agent_end` revival requires exact same-session,
   failure-like, non-terminal live-run evidence and preserves genuine terminal
   nodes otherwise.

## Checks actually run (this checkout)

| Command | Result |
| --- | --- |
| `node --experimental-transform-types --test director-loop-stabilization.test.ts director-nested-run-port.test.ts director-protocol.test.ts director-resume.test.ts director-stall.test.ts director-progression.test.ts director-supervisor.test.ts director-recovery-admission.test.ts` | **136 pass, 0 fail** |
| `node --experimental-transform-types --test director-nested-custody.integration.test.ts` (after final edits) | **59 pass, 0 fail** (includes five new 2026-12-23 incident/control/order traces and the saved-failed-predecessor resume trace) |
| `node --experimental-transform-types --test orchestrator-continuity.integration.test.ts orchestrator-disposition.integration.test.ts orchestrator-lifecycle-recovery.test.ts orchestrator-run.test.ts orchestrator-start.test.ts orchestrator-recovery-bridge.test.ts worktree-outcome-consistency.integration.test.ts worktree-outcomes.test.ts review-runtime.test.ts review-negotiation.test.ts planner-handoff.test.ts` | **163 pass, 0 fail** |
| `director-supervisor`, `director-run`, `director-recovery`, `director-protocol`, `director-resume`, `session-lineage`, `orchestrator-child-contract`, `orchestrator-child-continuation`, `orchestrator-tool-runtime`, `orchestrator-status`, `orchestrator-two-row-trace.integration`, `orchestrator-build-parity-loop.integration`, `director-reliability` focused batches | all pass (96, 103, 75, 31, etc.) |
| `npm run typecheck` (workflow package) | exit 0 |
| `npm test` (workflow package, full explicit list) | **3460 tests, 3460 pass, 0 fail** |
| `npm test` (repo root scripts) | **223 tests, 223 pass, 0 fail** |
| `npm run check:policy` (isolated HOME + `PI_CODING_AGENT_DIR` temp agent dir) | **104/104 checks passed** |
| `npm run check:read-policy` | all read/folder policy checks passed |
| `node scripts/verify-packages.mjs --pack-only --packages workflow` | **1/1 package passed (192 files packed)** |
| `git diff --check` / `git diff --cached --check` | clean |

Note (Environment): the first `check:policy` invocation inherited
`PI_CODING_AGENT_DIR` pointing at the PiPreview agent dir, while the script
reads/writes `$HOME/.pi/agent/settings.json`; the extension wrote the test
grant to the preview dir and the script failed its persistence assertion. The
authoritative rerun used a temporary HOME and agent dir and passed 104/104; the
repo and package contents were unaffected.

## Known limitations / NOT RUN

- No live Terminal/Preview run with a real provider was performed; the new
  coverage is deterministic factory/SDK-double integration, not live smoke.
- Live multi-milestone happy path, real provider failure/reload, and the
  Windows/POSIX path-alias matrix remain NOT RUN for this change.
- Pre-existing lint debt outside the changed lines was not made a CI gate
  (root `npm run lint` remains red on main; checks run typecheck + policy +
  tests).
