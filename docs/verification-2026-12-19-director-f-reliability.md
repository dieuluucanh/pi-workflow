# Verification — Director second-pass reliability repairs (F01–F11)

Date: 2026-12-19
Checkout: `C:/Users/Lenovo/Projects/pi-worktrees/session-worktree`
Branch: `feature/session-worktree`
Baseline: HEAD `e0ce0b1` plus preserved 8-file staged warm-attempt delta; no commit/stage/push.

## Source changes

- `agent/extensions/workflow/worktree-model.ts`, `worktree-overlay.ts`, `index.ts`: complete logical tree for overlay, persisted/runtime merge before viewport pagination, display-cell-aware clipping with reserved selection columns, scrolling/follow/selection preservation.
- `agent/extensions/workflow/orchestrator-run.ts`, `orchestrator-accept.ts`: structural restore vs executable availability split, unavailable diagnostic, malformed roster unreadable result, exact unavailable/review feedback.
- `agent/extensions/workflow/worktree-outcomes.ts`, `index.ts`: single final-ledger projection on restore, running latest-attempt projection with superseded fence, disposition node projection.
- `agent/extensions/workflow/index.ts`, `test-support.ts`: always-on exact durable acceptance readback + rollback, silent loss test fault.
- `agent/extensions/workflow/orchestrator-obligations.ts` (new, package-registered), `orchestrator-tool-runtime.ts`, `index.ts`: canonical versioned reviewed verification obligation contract, substitution/drop/exit/path detection, duplicate/reorder handling, plan digest binding, persistence across reload/reject, unavailable-tool blocker.
- `agent/extensions/workflow/director-delegation.ts`, `index.ts`: durable dispatchSequence/reservations/uncertain outcomes, reserved count/cost accounting, restore migration, launch readback verification.
- `agent/extensions/workflow/index.ts`, `director-supervisor.ts`: unified reviewed startup via `startDirectorRun`, stale waiting attempt/native-run fencing.
- `agent/extensions/workflow/director-memory.ts`, `index.ts`: producer/applies-to/dependency-aware memory scope, candidate/branch provenance, selective invalidation, committed fact recording.
- `agent/extensions/workflow/research-runtime.ts`, `researcher-leaf.ts`, `research-return.ts`, `index.ts`: durable research append readback, truthful admission refusal, explicit delegation-aware research authorization, qualified-transport-only retrieval, durable pending return action.
- `agent/extensions/workflow/project-evaluation.ts`, `director-run.ts`, `director-progression.ts`, `director-supervisor.ts`, `index.ts`: dirty-content candidate digest, persisted evaluation/history/corrective fields, `evaluation_recorded`, `evaluate_project` progression gate, false-completion refusal, bounded corrective add attempt.

## Commands and results

| Command | Result |
| --- | --- |
| `npx tsc --noEmit -p tsconfig.json` (in `agent/extensions/workflow`) | exit 0 |
| Focused F01–F10 test selection (20 files listed in progress doc) | 375 tests, 375 pass, 0 fail, 0 skipped, exit 0 (74.2s) |
| Isolated `npm --prefix agent/extensions/workflow test` (temp HOME/USERPROFILE/PI_CODING_AGENT_DIR, `{}` settings) | 3420 tests, 3420 pass, 0 fail, 0 skipped, exit 0 (129s) |
| `node scripts/verify-packages.mjs --pack-only --packages workflow` | 1 package ok (192 files), exit 0 |
| `git diff --check` | exit 0 |
| `git diff --cached --check` | exit 0 |

## Before/after defect evidence

- F01: old `paintOverlayLine` produced `▶ ccepted builder...` / missing first two chars; new test asserts `▶ ✓ accepted builder-2d2494` with exact 40-cell width; overlay rows preserve >40/500 stored rows and no duplicate fallback.
- F02: 11-row ledger with `python` absent PATH previously dropped rows; now restores all 11 with exact order/attempt/report/decision/evidence/deps and `unavailableReason`; malformed row makes run unreadable, never partial.
- F03: multi-entry branch with attempt 1 reported snapshot + attempt 2 running snapshot now restores one final running attempt-2 projection; superseded attempt write returns `superseded_attempt`; disposition `orchestrator_skip` projects node cancelled.
- F04: silent lost append now returns `commit_failed`, ledger pending, node reported, TODO pending; retry creates one receipt with unique receipt identity; throw-after-write confirms acceptance from readback.
- F05: `--bundle` invalid, removal, unsupported field, `node --version` substitution, exit-code/path change, duplicate removal all refused; canonical match→argv equivalent correction admits once; persistence port rejects after reload; independent plan resets and changed plan bytes require review.
- F06: restore preserves dispatchSequence; reconstructed dispatch IDs differ chronologically; persisted reservations become uncertain and stay accounted; count/cost caps refuse overlap/overspend; migration derives sequence.
- F07: startup creates revision-0 roadmap log and enforces cap; stale waiting old attempt/native id refused.
- F08: prior milestone outcome/receipt applies to dependent later milestone, unrelated sibling excluded, restore preserves producer/applies-to, candidate/branch invalidation selective.
- F09: lost/missing research append refuses enqueue/admission/settlement with zero wakes; production admission returns failure instead of false queued on invalid; policy no longer hardcoded false and remains delegation/transport gated.
- F10: explicit goal criteria trigger durable `evaluate_project` stage; incomplete evaluation refused terminal completion; history/attempt counters persisted.

## Honest status

COMPLETE: F01–F10. F09 production authorization/readback/delegation guard and leaf factory tests pass; F10 registered two-component integrated failure → bounded corrective work → fresh check pass journey passes with host-observed check evidence.
PARTIAL: F11. Automated PTY Director acceptance, extracted packed workflow smoke, write/read policy checks, full Workflow suite (3423), root suite (223), SDK focused suite (16) and package pack all pass; remaining: one unified all-stages scripted journey, matched workflow-level performance distributions, live-provider and live Orchestrator PTY qualification, and full R12 negative-control matrix.

No unsupported claim of full DIRECTOR.md/M01–M18/R12 release acceptance is made. Installed PiPreview profile, incident sessions and original FX project were not modified.

## Manual acceptance checklist for next real Director session

1. Start from a fresh disposable project/session; confirm root status names engine/authority and approved roadmap/roster identity.
2. Open `/worktree` on a >40-node run: scroll past row 40, verify accepted labels/indent/status glyphs and root-only controls; resize narrow terminal.
3. Reload during an active warm continuation: verify node stays on the latest attempt, not historical reported state; verify pending questions and pause/resume survive.
4. Inject/observe lost or throwing append: assert no false Accepted, node stays reported, retry commits exactly one receipt.
5. Reject an invalid worktree/command acceptance check, then confirm substitutions or removals are refused with a specific code; confirm review-only plan still works.
6. Restart/reconstruct delegation: verify no duplicate `-dN` dispatch ids and aggregate caps/costs hold.
7. Skip a reported Builder and verify node becomes cancelled and run ends incomplete.
8. Run integrated goal criteria: verify accepted local milestones do not claim delivery without fresh integrated evidence; verify corrective work/recheck or explicit blocked/incomplete outcome.
9. Activate research only with explicit delegation and qualified offline transport; confirm unavailable retrieval makes zero outbound calls.
10. Before release, execute R12 terminal PTY + extracted package qualification and record results separately.


## Automated qualification addendum (2026-12-19)

| Check | Result |
| --- | --- |
| Typecheck | exit 0 |
| Isolated full Workflow suite | 3423 tests, 3423 pass, 0 fail, 0 skipped, exit 0 |
| Root `npm test` (isolated) | 223 pass, 0 fail, exit 0 |
| `verify-packed-workflow.mjs` (pack + SDK smoke) | exit 0, restored |
| `verify-read-policy.mjs` | all passed, exit 0 |
| `verify-write-policy.mjs` (isolated HOME) | 104/104 passed, exit 0 |
| `terminal-director-acceptance.mjs` (real PTY, scripted provider) | PASS approval/status/pause/reload/resume, exit 0 |
| SDK focused (packed-loader, nested-custody sdk, supervisor-generated, researcher-leaf, research-runtime) | 16 pass, exit 0 |
| `eval-execution-recovery.mjs` / `eval-execution-performance.mjs` | exit 0 (offline; live-provider NOT RUN) |
| `test:terminal-orchestrator` | static pass; live PTY/provider NOT RUN |
| Package pack-only | 192 files ok, exit 0 |
| Diff checks | exit 0 |

F10 registered fixture: `director-nested-custody.integration.test.ts` `"F10: two-component integrated failure drives durable evaluation and corrective work"` — passes. F09 registered fixtures: `"F09: a silently lost research append refuses admission with zero launches"` and `"F09: a delegation without child-dispatch refuses research before launcher"` — pass.

## F11 automated continuation (2026-12-19, latest candidate)

Implemented and exercised remaining automated qualification surfaces:

- Unified credential-free journey fixture `director-nested-custody.integration.test.ts` `"F11: unified credential-free journey covers authoring review research revision corrective work and delivery"` passes: two milestones + Planner question/answer, failed review → named feedback → exact revised plan hash, human goal steering to revision 2, nested Orchestrator execution of 8+ accepted Builder rows, integrated failure → durable corrective milestone via Supervisor roadmap revision → fresh integrated evidence pass → truthful final status, and budgeted offline research admission/receipt. Whole `director-nested-custody.integration.test.ts`: 41 tests, 41 pass, exit 0.
- Live real-PTY Orchestrator acceptance in `scripts/terminal-orchestrator-acceptance.mjs`: `/orchestrator` start and dispatch through the real in-process Build child using the scripted credential-free provider (`PI_NODE_PTY`, `PI_TERMINAL_CLI`, disposable profile roles/models; root requests 4, child requests 1), exit 0.
- Real-clock matched-workload script `scripts/qualify-matched-workloads.mjs`: 8 samples each ordinary Orchestrator setup vs nested child dispatch, 10 samples each 400/401-file evidence scans, 400/401 coverage/truncation, concurrent-edit instability, stale-fingerprint rejection, cancellation latency; exit 0. Live planning/review/operator-wait/wake/token measurements explicitly recorded NOT RUN.
- Twenty offline research briefs `fixtures/research-briefs-offline.json` + `scripts/eval-research-briefs.mjs`: 20/20 contract cases pass (selection, budget clamping, evidence validation, fabricated/unsupported/version/outdated blockers, uncertainty retention, partial acceptance rationale); exit 0. Live-model research quality remains NOT RUN.
- Latest isolated full Workflow suite: 3424 tests, 3424 pass, 0 fail, 0 skipped, exit 0 (132.4s); typecheck exit 0; root `npm test` 223 pass, exit 0; `verify-packages.mjs --pack-only --packages workflow` 192 files pass, exit 0.
- `npm run test:terminal-director` real PTY packed candidate: PASS approval/status/pause/reload/resume, exit 0; `npm run test:terminal-orchestrator`: static + live PTY pass, exit 0.

F11 final verification caveat: the remaining plan verification bundle/full-package command was interrupted by an external shell-guard `unconfirmed-cleanup` restriction after an earlier aborted long-running shell command. Per operator policy the shell was not retried; the focused 5-file rerun, post-latest policy/packed/eval/profile reruns, full `verify-packages.mjs --packages workflow`, and final `git diff --check` remain pending independent reconciliation. All substantive implementation and major automated gates above passed before the restriction. Live-provider acceptance, real human gates, publication, releases/defaults, installed-profile mutation and other platforms remain outside the offline verdict.
