# Workflow Harness V2 - coverage matrix

Last audited: 2026-12-16, branch `fix/direct-build-autonomy`, baseline `465b697`.

Status legend: **verified** = production path exercised by a passing test;
**partial** = some real wiring or evidence with a named gap; **offline only** =
helper tested but no production caller; **not evidenced** = no artifact;
**accepted** = closed by an explicit decision with the shortfall recorded (the
plan allows documenting a miss and keeping safe defaults).

Counts: 3 verified, 3 accepted (decision), 42 partial, 0 offline only, 0 not
evidenced.

## Decisions (2026-12-16)

- **Step 12:** privileged launch is descoped; cost control is not required. The
  existing refusal of an unenforceable `$0` cap is retained as the safe default.
- **Steps 30-31:** the simpler path is accepted. The live behavior is owned by
  `orchestrator-continuity.ts` and dispatch/continue admission; the bridge
  route/continuity helpers remain reference-only and are not a second owner.
- **Step 39:** no optimization is retained. The only measured candidate
  (evidence-scan) was slower, so the production path is unchanged.
- **Matched evaluation (40/45):** waived. Only wiring and a working live smoke
  are required; no 30-repetition or matched-task claim is made.

| Step | Phase | Status | Production entry point | Evidence | Remaining gap |
| ---: | --- | --- | --- | --- | --- |
| 1 | 0 | partial | none | module classifications in EXECUTION-RECOVERY-REPORT.md | no complete per-feature inventory with dynamic registration audit |
| 2 | 0 | partial | index.ts through real SDK in *.sdk.test.ts | direct-build-continuation.sdk.test.ts, shell-guarantee-v2.sdk.test.ts, execution-recovery-runtime.sdk.test.ts | the recovery harness now boots a disposable Git project with the pinned SDK for one real failure path; settlement, user replies, reload and child reports are not all driven yet |
| 3 | 0 | partial | none | .evidence/execution-recovery/baseline-v2.json, row19/row22 fixtures | source identity now records 465b697 and the advanced HEAD; timing and resource numbers are carried from the prior recorded run, not re-measured |
| 4 | 0 | partial | none | EXECUTION-RECOVERY.md, EXECUTION-RECOVERY-REPORT.md, this matrix | live limits documented, no automated claim-to-path check |
| 5 | 1 | verified | index.ts recovery mode resolved once and passed to shell-recovery | execution-recovery-modes.integration.test.ts, recovery-policy.test.ts | none observed |
| 6 | 1 | partial | recovery-policy.ts incident identity | recovery-policy.test.ts, execution-recovery-binding.test.ts | identity has scope, obligation, family, stage, revision; not owner/run/workspace/row fields |
| 7 | 1 | verified | shell-recovery.ts structured outcomes and tracker | execution-recovery-binding.test.ts | none observed |
| 8 | 1 | partial | shell-recovery.ts attempt settlement, direct-build-continuation.ts | execution-recovery-phase3.test.ts (vetoed draft, aborted turn, useful diagnostic, two charged retries) | long productive work inside one tool loop is not explicitly exercised |
| 9 | 2 | partial | decision-runtime.ts request validation plus host material merge | decision-runtime.test.ts | request id and scope digest are still supplied by the request; host material now overrides model claims and forces re-review |
| 10 | 2 | verified | decision-runtime.ts routeDecisionReply | decision-runtime.test.ts | none observed |
| 11 | 2 | partial | index.ts pause path, presenter and /todos redisplay | decision-runtime.test.ts, execution-recovery-direct-build.test.ts | desktop surface untested; no dedicated decision settings editor |
| 12 | 2 | partial | decision-runtime.ts single-use authorization | decision-runtime.test.ts, execution-recovery-row22.test.ts | no real privileged launch; crash and reconcile are contract-level. User decision 2026-12-16: launch descoped and no cost control required; the unenforceable-cap refusal is retained as the safe default |
| 13 | 3 | partial | index.ts observers into recovery-runtime.ts | recovery-runtime.test.ts, execution-recovery-modes.integration.test.ts, execution-recovery-runtime.sdk.test.ts | provider retry and child report have no live hook; no separate nested-call e2e |
| 14 | 3 | partial | index.ts publishProjection on before_agent_start and turn_end | recovery-runtime.test.ts, task-projection.test.ts | no status surface consumes the projection |
| 15 | 3 | partial | index.ts restore on session_start and session_tree, incident mirror | recovery-runtime.test.ts, execution-recovery-modes.integration.test.ts | no compaction measurement; entry count grows with incident changes |
| 16 | 3 | partial | recovery-runtime.ts owns observation, projection and state | the same suites | policy and presentation remain separate; duplicate watchers not removed |
| 17 | 4 | partial | task-projection.ts intent via recovery-runtime.ts | task-projection.test.ts, recovery-runtime.test.ts | plan criteria, host decisions and steering are sourced distinctly and survive a direction change; no dedicated interactive no-plan e2e task |
| 18 | 4 | partial | direct-build-progress.ts, task-projection.ts | direct-build-progress.test.ts, task-projection.test.ts, recovery-runtime.test.ts | no full discovery-versus-proof milestone test; context compression not covered |
| 19 | 4 | partial | execution-context.ts via shell-recovery.ts | execution-context.test.ts | diagnostic briefing only, not the full goal/proven/assumption/blocker briefing |
| 20 | 4 | partial | task-projection.ts via recovery-runtime.ts | recovery-runtime.test.ts | one scripted row-complete but runtime-gap case; no full end-to-end task |
| 21 | 5 | partial | recovery-policy.ts classifyRecoveryFailure via shell-recovery.ts | recovery-policy.test.ts | host facts are available for only some categories; text is advisory |
| 22 | 5 | partial | execution-context.ts via shell-recovery.ts, recovery-policy.ts | execution-context.test.ts, execution-recovery-phase3.test.ts | hypothesis and experiment render on the second symptom; probe result and recheck are not yet populated by the shell path |
| 23 | 5 | partial | direct-build-continuation.ts, shell-recovery.ts | execution-recovery-phase3.test.ts | recurrence-quality strategy selection is not implemented |
| 24 | 5 | partial | fixtures/row19-harness.fake.json | execution-recovery-row19.test.ts | 9 scenarios; no Git baseline, compilation, dependency or permission case |
| 25 | 6 | partial | none | this matrix | no automated mapping from a promised runtime feature to its entry point |
| 26 | 6 | partial | execution-recovery-modes.integration.test.ts | the mode suite | no disconnect seam per feature |
| 27 | 6 | partial | orchestrator-accept.ts / direct-build-verification.ts | orchestrator-accept.test.ts, orchestrator-accept-integration.test.ts | incomplete evidence coverage is refused and review-only criteria survive; there is no automated mapping from a promised runtime feature to its entry point, so a helper test can still satisfy a command check |
| 28 | 6 | partial | regression tests for the baseline defects | EXECUTION-RECOVERY-REPORT.md addendum | no 465b697 fixture set covering all disconnected paths |
| 29 | 7 | partial | index.ts child settle appends workflow-child-recovery | orchestrator-recovery-bridge.test.ts, orchestrator-accept-integration.test.ts | only the recorded-report path is wired; admission, progress and parent question handling are not |
| 30 | 7 | accepted | orchestrator-continuity.ts and dispatch/continue admission own the live route | orchestrator-recovery-bridge.test.ts | decision 2026-12-16: simpler path accepted; the bridge route matrix stays reference-only |
| 31 | 7 | accepted | orchestrator-continuity.ts owns the live parent wake | orchestrator-recovery-bridge.test.ts | decision 2026-12-16: no second owner; the bridge continuity helper stays reference-only |
| 32 | 7 | partial | orchestrator-accept-integration.test.ts | one settled refusal produces exactly one bounded parent entry | busy parent, late/missing reports, warm expiry, reload and cancellation are not all covered |
| 33 | 8 | partial | execution-context.ts via shell-recovery.ts | context-overhead.test.ts | no provider-facing token instrumentation |
| 34 | 8 | partial | execution-context.ts advice dedupe | context-overhead.test.ts | no measured budget or per-verified-task token change |
| 35 | 8 | partial | execution-context.ts bounded rendering | context-overhead.test.ts | no large-output retrieval references |
| 36 | 8 | partial | none | context-overhead.test.ts | no before/after provider payload comparison |
| 37 | 9 | partial | index.ts Direct Build adapter and Orchestrator child bootstrap over the existing recorder | execution-perf.test.ts, orchestrator-perf-wiring.test.ts | accept, report-to-action, resume and decision-display milestones are unrecorded; no matched 30-repetition run |
| 38 | 9 | partial | evidence-scan.ts offline only | evidence-scan.test.ts, scripts/profile-evidence.mjs | measured 2026-12-16: optimized p50 259-313ms vs reference 251-269ms at 399-400 files, and 271ms vs 3.8ms at 401 files where the reference truncates; the production path was deliberately not switched |
| 39 | 9 | accepted | measured comparison in the coverage record | scripts/profile-evidence.mjs | decision 2026-12-16: no optimization retained; the measured candidate was slower |
| 40 | 9 | partial | live opencode-go request through the SDK 1.9.1 ModelRuntime | .evidence/execution-recovery/baseline-v2.json | one exploratory live sample only; the matched 30-repetition comparison was waived by decision |
| 41 | 10 | partial | existing workflow-status.ts and orchestrator-status.ts | workflow-status.test.ts, orchestrator-status.test.ts | no unified recovery status with objective, blocker and next action |
| 42 | 10 | partial | existing activity surfaces | orchestrator-activity.test.ts | no recovery-specific waiting UX |
| 43 | 10 | partial | decision-runtime.ts decision sheet | decision-runtime.test.ts | no on-demand redisplay of pending decisions |
| 44 | 10 | partial | clarification-presenter.ts | clarification-presenter.test.ts, decision-runtime.test.ts | no disposable PTY, resize or wide-layout run |
| 45 | 11 | partial | fixtures/recovery-heldout-cases.json, fixtures/recovery-development-cases.json | scripts/eval-execution-recovery.mjs | 14 frozen held-out cases plus an 18-case development split; no live or independently authored held-out expansion |
| 46 | 11 | partial | scripts/verify-packed-workflow.mjs | packed smoke output, 33/33 tests against SDK 1.9.1 in an isolated copy | no real child repair, scanner or recorder exercise; the 1.9.1 run is a 4-suite compatibility subset, not the full suite |
| 47 | 11 | partial | EXECUTION-RECOVERY.md | mode, restore, downgrade and rollback tests | release notes and CHANGELOG not updated; full migration matrix not exercised |
| 48 | 11 | partial | package.json registration | full suite 2616/2616, pack-only verifier 132 files, this matrix | many rows remain partial; full verifier has the known pre-existing prose-import failure; no final readiness sign-off |

## 2026-12-26 — shell-guard cleanup/recovery plan (`2026-12-26-0144-shell-guard-cleanup-recovery.md`)

Runtime: Node from `node --version` at verification time, Windows, `@earendil-works/pi-coding-agent` SDK as installed; workflow package 0.22.0, uncommitted working tree (host `workflow.commitPolicy: never`).

| Area | Outcome | Evidence | Known gaps |
| --- | --- | --- | --- |
| Incident reproduction (A poll-cancel, B foreground abort, C E2E abort) | done | shell-guard-incidents.test.ts, shell-guard-incidents-extension.sdk.test.ts (real SDK abort capture; pre-spawn vs mid-flight indistinguishable through the current backend) | real OS process supervisor not implemented (no trusted PID/tree API) |
| Cancellation / launch / cleanup / permission separation | done | shell-guarantee-v2.test.ts, incident suite (`guard-refused` outcome; program ENOENT no longer escalates to executor-health) | — |
| Independently resolvable hazards (unique ids, per-invocation binding) | done | incident suite step-3 tests (two concurrent cancellations → two hazards) | — |
| Durable v3 snapshot + out-of-band resolution store | done | shell-guarantee-v2-durable.test.ts, shell-guarantee-v2-persistence.test.ts (atomic tmp+rename, .bak fallback, post-write verify, capacity overflow blocks) | — |
| Operator recovery `/shell-guard status` / `reconcile <id>` | done | shell-guard-extension.test.ts | interactive attestation exercised via fakes, not a live TUI matrix |
| Per-invocation execution supervisor + attestation | partial | shell-exec-supervisor.test.ts (real local operations: settled-exit, pre-spawn-refusal, aborted-tree-UNPROVEN; auto-confirm OFF) | Windows Job Object / POSIX containment backend not built; nothing auto-confirms teardown yet |
| Coverage-aware input comparison (step 9) | done | direct-build-verification.test.ts IC1–IC6; index.ts binds armed checks to the policy-guarded git baseline (collectBaselineDelta) and a coverage-aware bounded fingerprint; null is no longer treated as change; `incomplete-coverage` is distinct from `mutating-inputs` and both fail closed | production-path benchmark in a >400-file live repo not re-measured; git path relies on the shared bounded git runner |
| Long-check observability (step 8) | done | refusal of detached verification wrappers before launch (8A/8B), foreground + finite recommended-timeout guidance in continuation drafts, row-gate refusals and reliability draft | progress heartbeat during a single long foreground command is still the host renderer's job |
| Last-row actionability (step 10) | done | manual/prose requirements are named in the gate refusal with the WAIVED plan-revision path; implementation vs verified completion stay separate (direct-build-continuation.test.ts) | no authenticated operator channel to record a human observation against a revision — the approved-plan-revision route is the shipped path |
