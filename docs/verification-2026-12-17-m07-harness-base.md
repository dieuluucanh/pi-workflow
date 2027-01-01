# M07 evidence — reconcile a stable Harness V2 revision with Director

Current host-observed record, 2026-12-17. Brief:
`.pi/plans/2026-12-15-1742-m07-harness-base.md`. Architecture:
`DIRECTOR.md` (Harness V2 integration gate).

## Integration gate facts

| Item | Value |
| --- | --- |
| Accepted Harness V2 source | `eb6ae6651f498f63cae8c40eb44197728962f9d3` (`fix/direct-build-autonomy`, clean working tree) |
| Review baseline named by the source plan | `465b69705931c73f7a84517ad1b08a189f4c3ede` |
| Common base with this checkout | `a49d3d252b8fd6bf23de6dfd471cc828dd9315ae` |
| Director target at integration | `f7008aa` (`feature/session-worktree`, clean) |
| Source package | `@dieulc/workflow@0.21.0`, 321 files |
| Reconciled package | `@dieulc/workflow@0.21.0`, 180 files packed |
| Source delta (workflow pkg) | 106 paths: 76 added, 30 modified |

The sibling checkout was only read; nothing there was stashed, committed or
overwritten. Its `npm run typecheck` exits 0. Its full suite was not re-run in
that checkout; behavior is verified in this reconciled checkout instead.

## What was integrated

- Every new Harness V2 module and fixture (execution events, task projection,
  recovery state/policy/runtime, decision runtime, execution context, perf,
  evidence scan, snapshot, child continuation, orchestrator recovery bridge,
  Direct Build verification/progress/shell modules, Shell Guarantee V2).
- Shell Guarantee V2 in `shell-guard.ts`, `shell-guard-runtime.ts`,
  `shell-guard-config.ts`, `/shell-guard status|limits|reset` rendering and the
  persisted `shellGuardState` v2 restore path in `session_start`/`session_tree`.
- Structured shell observations, inherited restrictions, workspace-scoped
  operation identity and conservative mutating-operation blocking.
- Recovery runtime observers in `index.ts` (tool admission/result/end/settle),
  branch-scoped restore, live task projection publication and the
  `off|observe|advise|enforce` mode boundary.
- Performance recorder wiring: env gate, durable snapshot equality/append
  spans, Orchestrator child bootstrap span and bounded export.
- Orchestrator child contract/controller: bound acceptance rendering, warm
  reuse packet proof, machine-check protocol, deadline nudge composition,
  context proof port, provider retry spans and the "last mission only"
  context filter.
- Package registration for every new module, test and document.

## Commands and results

Run from `agent/extensions/workflow` unless noted.

| Command | Result |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `node scripts/verify-packages.mjs --pack-only --packages workflow` (repo root) | exit 0, `workflow @ 0.21.0 — ok (180 files packed)` |
| `git diff --check` (repo root) | exit 0 (CRLF advisories only) |
| `node --experimental-transform-types --test director-nested-custody.integration.test.ts director-supervisor-runtime.test.ts director-supervisor.test.ts director-continuity.test.ts director-roadmap.test.ts director-project.test.ts worktree-overlay.test.ts` | 107 tests, 107 pass |
| `node --experimental-transform-types --test execution-recovery-modes.integration.test.ts execution-recovery-package.test.ts` | all pass |
| `node --experimental-transform-types --test execution-recovery-runtime.sdk.test.ts` | 1 pass |
| `node --experimental-transform-types --test shell-guarantee-v2-persistence.test.ts` | 4 pass |
| `node --experimental-transform-types --test commit-policy-plan.test.ts` | 2 pass (real-worktree per-step commit; open plan blocks manual git, settled plan frees it) |
| `node --experimental-transform-types --test shell-guarantee-v2-parity.test.ts` | 4 pass |
| `node --experimental-transform-types --test shell-guarantee-v2.sdk.test.ts` | 5 pass |
| `node --experimental-transform-types --test direct-build-continuation.sdk.test.ts` | 4 pass |
| `node --experimental-transform-types --test orchestrator-accept-integration.test.ts` | 18 pass |
| Harness batch, 43 files (recovery, shell guarantee, perf, snapshots, projection, decision, child contract/controller, in-process child, compat baseline, no-legacy) | 359 tests, 359 pass |
| Remaining registered files, 189 files with `--test-force-exit` | 2709 tests, 2703 pass, 0 fail, 1 skipped, 5 cancelled |
| `shell-guard-process.test.ts` outside the sandbox | 6 pass |

## Final state

The remaining Harness V2 slice was then integrated in the same session:
Direct Build authorization binding (prompt digest, plan-path resolution,
one-time consumption), the approved-plan verification gate (obligations,
evidence capture, `workflow-build-verification-receipt`, row gate blockers,
bound-plan immutability, per-obligation continuation recovery), decision-reply
routing before child steering, decision-runtime restore, and the remaining
perf seams (`parent.accept`, `parent.commit`, `parent.wake`,
`direct.continuation`, snapshot append/serialize).

The only non-passing cases are the five native process-cancellation tests in
`shell-guard-process.test.ts`, which hang at their own deadline **inside this
sandbox** and pass 6/6 when run outside it; that is a sandbox
process-termination limitation, not an extension behavior. One test remains
skipped by its own platform guard.

Residual limitations: no live-provider run, no real terminal operator session
and no independent human-interaction acceptance were performed (they require
separate authorization and credentials). The full live acceptance matrix in
`DIRECTOR.md` therefore remains open for M18.
