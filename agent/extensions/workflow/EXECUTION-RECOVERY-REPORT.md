# Workflow execution, recovery and human decisions — implementation and verification report

Date: 2026-12-15
Scope: `agent/extensions/workflow/` only. No session-worktree, Director, upstream Pi, global settings, installed runtime profile, commit, push, publication or live-provider call was performed. The six pre-existing staged experimental changes were preserved and evolved.

## Deliverables mapped to plan rows

| Row | Deliverable / evidence |
| --- | --- |
| 1 | `.evidence/execution-recovery/baseline.json`: branch `fix/direct-build-autonomy`, HEAD `17563cb`, Node v24.22.2, SDK 1.5.0, OS win32 10.0.26300, dirty paths, hashes, verifier/typecheck baseline. |
| 2 | `fixtures/row19-harness.fake.json`, `execution-recovery-row19.test.ts`: masked exit, repeated timeout across edits, command echo, missing producer, inactive child, omitted assertion, Windows teardown, working and negative controls; no reduced scenario passes. |
| 3 | `fixtures/row22-approval.fake.json`, `execution-recovery-row22.test.ts`: local preflight with zero external calls, missing rollback/operator, decline, stale approval, changed cost limit; current gaps recorded without a permanently failing test. |
| 4 | `execution-perf.ts`, `execution-perf-eval.ts`, `fixtures/execution-perf-cases.fake.json`, `execution-perf.test.ts`, `scripts/eval-execution-performance.mjs`: matched Direct Build/Orchestrator fake-clock fixture, parent acceptance, evidence cost, first action, pause, verified completion, failures, missing spans, `## NOT RUN`. |
| 5 | `execution-events.ts`, `execution-events.test.ts`: typed adapters, call-ID correlation, nested/duplicate/missing/reversed/stale results, idempotent finalization, structured exit + partial effects, redaction withholding. |
| 6 | `task-projection.ts`, `task-projection.test.ts`: pure projection from TODO/plan/verification/child/decision state, admitted row binding, unplanned request scope, simultaneous rows, label change, scope switch, stale reports. |
| 7 | `recovery-state.ts`, `recovery-state.test.ts`: versioned bounded branch-local entries, lineage/rewind/sibling/compaction, generation fence, append failure unsaved, unknown version revalidation, redaction, display-only authority. |
| 8 | `recovery-policy.ts`, `recovery-policy.test.ts`: pure ordered disposition table, incident reducer, mode gating, redacted observe comparison with zero side effects. |
| 9 | `decision-runtime.ts` request/answer contracts; `decision-runtime.test.ts` malformed/oversized/missing-scope/secret-like, fallback, partial, material, expiry, unenforceable cap. |
| 10 | `decision-runtime.ts` reuses `clarification-presenter.ts`; terminal/RPC/headless, busy overlay, cancellation, no preselected approval; tests in `decision-runtime.test.ts`. |
| 11 | `routeDecisionReply` / `handleUserText` / runtime; explicit replies beat generic resume/child steering; untrusted origin, stale ID/scope, replay, reload, uncertain dispatch; tests in `decision-runtime.test.ts`. |
| 12 | `index.ts` `workflow_todo pause` optional validated `request`, durable pending entry, input routing and session restore; `execution-recovery-direct-build.test.ts` proves row 22 pause, malformed fallback, partial/explicit reply and zero automatic provider calls. |
| 13 | `recovery-policy.ts` incident grouping (16 incidents × 4 observations), normalization, expected-failure exclusion, relevant-pass-only clearing; `recovery-policy.test.ts`. |
| 14 | `direct-build-progress.ts` incident field, `direct-build-continuation.ts` recovery directive/suppression; `execution-recovery-phase3.test.ts` edited-but-still-failing, oscillation, productive continuation, useful pause. |
| 15 | `execution-context.ts`, `execution-context.test.ts`: first missing outcome, failed approach, required proof, one diagnostic objective, dedupe across tool results/continuations, steering preserved, no extra normal-pass context. |
| 16 | `shell-recovery.ts` adapter over unified incident/context modules; `execution-recovery-phase3.test.ts` full row 19 scripted scenario and fresh complete pass; shell recovery never masks Shell Guarantee guidance. |
| 17 | `orchestrator-recovery-bridge.ts` child event/report dedupe to typed failure refs + parent-owned questions; `orchestrator-recovery-bridge.test.ts` one parent question, no child UI, no parent mutation during custody. |
| 18 | `chooseChildRecoveryRoute` warm repair/fresh retry/operator decision matrix, packet identity, incident history without proof, current-attempt-only acceptance; tests in `orchestrator-recovery-bridge.test.ts`. |
| 19 | Continuity tests in `orchestrator-recovery-bridge.test.ts` (steering, reload, branch switch, retained child, abort, status informational only, coalesced notifications) plus existing Orchestrator suites. |
| 20 | `scripts/profile-evidence.mjs` and `.evidence/execution-recovery/evidence-profile.json`: sizes 50/399/400/401/5000, p50/p90, bytes, unknown, cancellation, reference parity. |
| 21 | `evidence-scan.ts`, `evidence-scan.test.ts`: explicit coverage, concurrent-write detection, untracked/deletion/hidden roots/policy changes/cancellation, reference comparison, no false pass on unknown. |
| 22 | `execution-context.ts` immutable policy cache, boundary preservation, display coalescer; `context-overhead.test.ts` cold/warm, token estimate, tool pairs/steering/review boundaries, warm child reuse/no duplicate wake. |
| 23 | `execution-recovery-eval.ts`, `fixtures/recovery-heldout-cases.json`, `scripts/eval-execution-recovery.mjs`, `execution-recovery-eval.test.ts`: offline disposition accuracy, approval class reported, confidence limits, explicit unmeasured/live targets. |
| 24 | `package.json` registers all production modules/tests/docs; `execution-recovery-package.test.ts`; `scripts/verify-packed-workflow.mjs` freshly packs/extracts and exercises terminal/RPC/headless/restart/downgrade against local SDK 1.5.0 in a disposable profile (1.9.1 not locally available; host-specific gap recorded). |
| 25 | `EXECUTION-RECOVERY.md` documents configuration/default `advise`, off/observe/advise/enforce isolation, fallback, limits, pending-decision authority, privacy, migration, downgrade and rollback; README/CHANGELOG linked. |
| 26 | Offline acceptance commands and final evidence recorded below; report written before final sweep. |

## Offline verification (final source state)

Commands are run from the repository root exactly as written. Logs are under `.evidence/execution-recovery/` (ignored generated artifacts).

- `npm --prefix agent/extensions/workflow run typecheck` — exit 0.
- `npm --prefix agent/extensions/workflow test` — see final workflow test log (all registered tests, including 16 new recovery suites).
- `npm test` — exit 0, 228/228.
- `node scripts/verify-packages.mjs --pack-only --packages workflow` — exit 0, package `@dieulc/workflow@0.21.0` packed (129 files).
- `git diff --check` — exit 0 (CRLF conversion warnings only).
- Policy checks with disposable HOME (`mktemp -d`, empty `.pi/agent/settings.json`, `HOME`/`USERPROFILE` overridden, `PI_CODING_AGENT_DIR` unset): `check:policy` 104/104 passed; `check:read-policy` all passed.
- Freshly extracted tarball smoke in disposable profile: version 0.21.0, SDK 1.5.0, terminal review, RPC decline, headless summary, restart pending restore, downgrade `unknown-version` revalidation, perf default off.
- Full package verifier (`node scripts/verify-packages.mjs --packages workflow`) - exit 1, sole error is the known pre-existing prose-import heuristic on untouched `orchestrator-run.ts` (`import "a run this build cannot read" is not declared in dependencies`), identical to baseline; 130 files packed, no new failures.

## Residual risks and explicit limitations

- Live-provider matched Direct Build vs Orchestrator benchmarking, real token savings, p90 speed targets, Preview activation and publication are **NOT RUN** and require separate explicit authorization, a spend cap and clean isolated profiles.
- Offline held-out recovery set is small (14 manually labeled cases); confidence interval is wide and approval cases are reported separately.
- The cloned `evidence-scan.ts` scanner is verified offline against the reference; the large production `index.ts` workspace fingerprint remains unchanged to preserve existing policy/security ordering, so the measured optimized scanner is available as a follow-up integration seam rather than a live hot-path replacement.
- SDK 1.9.1 was not locally installed in the disposable test environment; compatibility is verified by version-agnostic structural adapters and the pinned 1.5.0 suite only.
- Rollback: switch recovery mode to `off` while keeping pending privileged requests paused; never auto-resume them.

## V2 audit addendum (2026-12-15, baseline 465b697)

The earlier rows above are historical claims. A production-path audit found that several were only true of isolated helpers, not of the registered extension. This addendum records the measured corrections; it does not retroactively mark the earlier rows as verified.

### Defects reproduced and corrected

| Baseline observation | Evidence before | Correction and regression |
| --- | --- | --- |
| All four modes produced visible advice and the same suppression directive | `index.ts` never called `applyRecoveryMode`; `shell-recovery.ts` ignored mode entirely | Mode is resolved once at the extension boundary and applied in the adapter. `off` records/shows nothing, `observe` records a redacted entry only, `advise` shows guidance without a directive, `enforce` may pass a directive to the existing continuation gate. `execution-recovery-modes.integration.test.ts` drives the real extension for all four modes plus an unknown value. |
| An unrelated pass cleared an incident; a stale stop survived | Pass clearance used token overlap; the cached directive was never dropped | Clearance is bound to the structured exit-0 command family/obligation. Ambiguous failure text does not clear. A resolved incident drops the cached directive. `execution-recovery-binding.test.ts`. |
| Proposed continuations counted as failed diagnostic attempts | Every boundary draft called `noteRecoveryAttempt` | Attempts are proposed -> started -> settled; only a started, non-aborted settlement without new evidence or a changed revision is charged. `execution-recovery-phase3.test.ts`. |
| Questions and conditionals became authorization | `routeDecisionReply` matched an action verb plus the request ID anywhere in the text | Replies must be an exact action for the current request followed only by known field assignments. Questions, quotes, negations, conditions, multiple targets and unparsed suffixes are generic. `decision-runtime.test.ts`. |
| Model-supplied cost controls enabled privileged action | `hardCostControl` was read from request material | It is stripped from request material and read only from host context. `$0` without host evidence stays unenforceable. `decision-runtime.test.ts`. |
| Failed appends and changed requests were silently accepted | Append errors were swallowed; a changed request under the same ID was deduped | Append failure marks the decision unsaved and withholds approval. Conflicting IDs/scopes are rejected; material changes require re-review. `decision-runtime.test.ts`. |
| Presentation was never connected | The pause tool only notified a summary; `decisionRuntime.present` had no production caller | The pause path invokes the parent-owned presenter and feeds a supported UI selection back as one host-observed answer. Headless text is covered in `execution-recovery-direct-build.test.ts`. |

### Recovery runtime connected (steps 13-15; step 16 partial)

| Step | Production entry point | Test | Actual outcome | Remaining risk |
| --- | --- | --- | --- | --- |
| 13 | `index.ts` tool_call / tool_result / tool_execution_end / input / agent_settled observers into `recovery-runtime.ts` | `recovery-runtime.test.ts`; `execution-recovery-modes.integration.test.ts` | Admitted calls finalize once by call ID and generation; output is stored only as a digest and byte count; missing results flush at settlement; a clean execution appends nothing. | Provider retry and child-report observations have no live hook in this checkout; nested calls carry the parent ID but are not separately exercised through `index.ts`. |
| 14 | `index.ts` before_agent_start / turn_end calls `publishProjection` | `recovery-runtime.test.ts`; `task-projection.test.ts` | Projection is derived from TODO rows, verification dispositions, child state and pending decisions, and is appended only when its fingerprint changes. A clean first pass is silent. | It is a display record only; no Orchestrator status surface consumes it yet. |
| 15 | `index.ts` session_start / session_tree restore and incident mirror | `recovery-runtime.test.ts`; `execution-recovery-modes.integration.test.ts` | Branch-scoped records restore with `authority: revalidate`; sibling branches and newer generations are refused; open incidents and pending displays are mirrored; a failed append leaves state unsaved. | The record count grows one entry per changed incident set; no compaction policy beyond the per-record bounds has been measured. |
| 16 | `recovery-runtime.ts` owns observation, projection and state | the same suites | One passive owner replaces three independent call paths. | Policy and presentation still live outside it; duplicate watchers were not removed. |

### Still open (not verified)

- `orchestrator-recovery-bridge.ts` and `evidence-scan.ts` are not wired into `index.ts`; they remain offline utilities with unit tests only.
- No real privileged operation dispatch exists here, so single-use consumption, crash boundaries and reconciliation are proven at the runtime contract level, not against a launched effect.
- Host-owned IDs, scope and material are still largely supplied by the model request. The hard cost control and conflict checks are host-bound, but full host derivation is not implemented.
- No matched 30-repetition performance comparison, real-model evaluation or live-provider run was performed in this session. Token and speed targets are therefore **unmeasured**, not met.

### Commands used for this addendum

`npm --prefix agent/extensions/workflow run typecheck`; focused `node --experimental-transform-types --test` runs for `recovery-runtime`, `decision-runtime`, `execution-recovery-direct-build`, `execution-recovery-modes.integration`, `execution-recovery-binding`, `execution-recovery-phase3`, `execution-recovery-row19`, `execution-recovery-row22` and `recovery-policy`. See the final session report for the full-suite and package-verifier results.
