# Release assessment — Director autonomous delivery (M18)

Record, 2026-12-18. Brief: `.pi/plans/2026-12-15-1742-m18-qualification.md`.
Architecture: `DIRECTOR.md`. Harness source revision: `eb6ae66` (M07).

## Identity

| Item | Value |
| --- | --- |
| Target checkout | `session-worktree`, branch `feature/session-worktree`, base commit `f7008aa` plus this session's uncommitted work |
| Harness source | `eb6ae6651f498f63cae8c40eb44197728962f9d3` (M07 record) |
| Package | `@dieulc/workflow@0.21.0` |
| Packed artifact | 190 files; smoke log in the M18 command output |
| SDK | pinned 1.5.0 locally (1.9.1 not available on this host) |
| Platform | Windows 10.0.26300, Node v24.22.2 |

## Capability map

Each capability is mapped to its milestone evidence document. "Delivered" means
the production module and its tests exist and the listed checks pass in this
environment; residual gaps are in the evidence document and the section below.

| Milestone | Capability | Evidence | Outcome |
| --- | --- | --- | --- |
| M01 | lifecycle and acceptance baselines | `verification-2026-12-17-m01-baseline.md` | Delivered |
| M02 | product goal and delegated authority | `verification-2026-12-17-m02-goals.md` | Delivered |
| M03 | versioned roadmap changes and corrective milestones | `verification-2026-12-17-m03-roadmap.md` | Delivered |
| M04 | root steering as requirement changes | `verification-2026-12-17-m04-steering.md` | Delivered |
| M05 | Director as the sole user control surface | `verification-2026-12-17-m05-controls.md` | Delivered |
| M06 | read-only session tree with recent activity | `verification-2026-12-17-m06-tree.md` | Delivered |
| M07 | stable Harness V2 reconciled with Director | `verification-2026-12-17-m07-harness-base.md` | Delivered |
| M08 | shared recovery and performance in nested execution | `verification-2026-12-17-m08-harness-runtime.md` | Delivered with gaps |
| M09 | reusable approval templates | `verification-2026-12-17-m09-approvals.md` | Delivered |
| M10 | session-wide preauthorization and decision routing | `verification-2026-12-17-m10-delegation.md` | Delivered with gaps |
| M11 | project knowledge across milestones | `verification-2026-12-18-m11-memory.md` | Delivered with gaps |
| M12 | isolated read-only Researcher leaf | `verification-2026-12-18-m12-research-role.md` | Delivered with gaps |
| M13 | approved retrieval and verifiable artifacts | `verification-2026-12-18-m13-research-evidence.md` | Delivered with gaps |
| M14 | research lifecycle and recovery | `verification-2026-12-18-m14-research-runtime.md` | Delivered with gaps |
| M15 | research quality and Director assessment | `verification-2026-12-18-m15-research-quality.md` | Delivered with gaps |
| M16 | research during authoring, recovery and evaluation | `verification-2026-12-18-m16-research-use.md` | Delivered with gaps |
| M17 | integrated evaluation and corrective work | `verification-2026-12-18-m17-evaluation.md` | Delivered with gaps |
| M18 | qualification and release limits | this document | In progress (one blocker) |

## Offline qualification matrix (DIRECTOR.md)

| Surface | Evidence | Result |
| --- | --- | --- |
| Unit and integration | `npm run typecheck`; package registration test; the full registered suite through the package verifier; seeded read policy | **Pass** (typecheck exit 0; verifier `npm run test` pass; read-policy all pass) |
| Unit and integration: seeded write policy | `npm run check:policy` with a disposable HOME and empty settings | **Pass**: 104/104 after fixing the script to chain every registered handler per event (it assumed one handler per event; the extension registers several). The extension behavior was already correct. |
| SDK and packaging | `scripts/verify-packed-workflow.mjs` | **Pass**: packed 0.21.0, extracted tarball loaded, SDK 1.5.0, terminal review, RPC decline, headless, restart restored, downgrade `unknown-version`, perf default off, no checkout fallback |
| SDK and packaging | `node scripts/verify-packages.mjs --packages workflow` | **Pass**: `workflow @ 0.21.0 — ok (190 files packed)` |
| Terminal | `scripts/terminal-director-acceptance.mjs` | **Pass**: the real Pi TUI in a real PTY (node-pty), the real Workflow entry, a scripted credential-free provider: approval, status, pause, reload and resume all passed |
| Autonomy | scripted suites (`director-nested-custody.integration`, `execution-recovery-nested.integration`, `execution-recovery-modes.integration`, research suites, `project-evaluation`) | **Pass - scripted only**: multi-milestone progression, steering, nested pause/restore, research, delegation, evaluation and negative controls are covered by separate fixtures; no single end-to-end scripted project runs every listed scene |
| Performance | `scripts/eval-execution-recovery.mjs`, `scripts/eval-execution-performance.mjs`, `scripts/profile-evidence.mjs` | **Synthetic only**: offline gates met with one perf-fixture failure flag; fake-clock spans; 401-file scan with cancellation. No p50/p90 or live timing claim |
| Release | package verifier; rollback below | **Partial**: package verifies; write-policy blocker remains |

One native process-cancellation test file (`shell-guard-process.test.ts`) hangs
inside the sandbox because process termination is blocked there; it passes 6/6
outside the sandbox. That is an environment limit, not an extension outcome.

## Deliberately out of scope (not claimed)

- **Live-provider acceptance (A1-A13):** NOT RUN. It requires explicit
  authorization of provider, model, spending cap, environment and rollback.
- **Operator-only gates:** NOT RUN with a real human at a terminal.
- **Secondary platforms:** NOT RUN. Only Windows was exercised; Linux, macOS and
  Pi Desktop behavior is unverified here.
- **Legacy retirement and publication:** NOT DONE. Nothing was published,
  installed or retired on partial evidence.
- **AppPilot:** a future interface contract only (`APP_PILOT_FEEDBACK_CONTRACT`);
  no User runtime, desktop access or implementation.

## Rollback

- **Code:** return to the pre-integration Director baseline (`f7008aa`) or the
  last verified package; the packed artifact is disposable and nothing was
  published.
- **Shell/recovery state:** set `PI_WORKFLOW_RECOVERY_MODE=off` and keep pending
  privileged requests paused (they never auto-resume); `/shell-guard reset`
  clears only eligible recovery history and keeps hazards, authorization and
  inherited restrictions.
- **Director run:** a mid-run rollback is not supported. Abort, keep the durable
  record, restore the code, then start a new run; a restored run is history and
  is never resumed into new code.
- **Research artifacts:** they live under the agent data root (never in the
  repository) and are pruned by count/age.

## Verdict

**Offline qualification: pass.** Every offline matrix row that can run in this
environment is green: typecheck, the full registered suite (through the package
verifier), the fresh packed artifact smoke, seeded read and write policy
checks, and the synthetic evaluation scripts.

**Release is not fully qualified.** Live-provider A1-A13, operator-only gates
driven by a real human and secondary platforms were NOT RUN, so no claim of
full acceptance is made. Nothing was retired or published, and the artifact
stays a candidate until independent authorized evidence exists.
