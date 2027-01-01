# Verification — M19 Director recovery and verification audit (2026-12-28)

Architecture: `DIRECTOR.md`. Plan:
`.pi/plans/2026-12-28-director-recovery-and-verification-audit.md`.

## Implemented changes

- **Containment (M19.1).** Bound Director execution exposes only bounded
  inspection (`read/grep/find/ls/questionnaire`) and registered `director_*`
  controls. The execution gate refuses shell, writes, Explorer and unclassified
  third-party tools in every bound phase. Director admissions share the parent
  custody fence, `/commit` is refused during a bound run, and `DIRECTOR.md`
  records the rationale.
- **Acceptance manifest (M19.2).** `acceptance-manifest.ts` defines a versioned
  canonical companion binding exact plan SHA-256, optional legacy hashes,
  stable requirement IDs, exact step text, dependencies, trusted command/path/
  coverage/review checks and a canonical digest. Planner tool
  `plan_acceptance_manifest` supplies it; role-only and validated at handoff,
  lineage, orphan start, native-run creation/restore and row acceptance. Missing
  rows, duplicate IDs, substituted text, weakened checks and tampered digests
  refuse before launch; legacy runs without a companion stay readable history.
- **Settlement convergence (M19.3).** Late exact reports reconcile idempotently
  and revalidate native proof, Supervisor failure recording carries the exact
  turn/cursor, retry reconciles before live/custody guards, re-reads fresh
  authority after release, and preserves one decision/no success receipt.
- **Role and question ownership (M19.4).** Recovery briefs carry target role,
  destination attempt and plan hash, reach the matching Planner only, and are
  cleared when a plan is delivered. Answers append a durable answered question
  tombstone before parent consumption/prompting; readers fold tombstones;
  stale question IDs and failed receipts refuse before effect. Paused questions
  restore without minting a turn. Clean `length` stops expose zero-call terminal
  facts, classify as `output_limit`, and allow at most one persisted same-owner
  continuation when no calls/usage/pause/review/custody/context conflicts.
- **Scoped recovery and M17 (M19.5).** Linked recovery successors preserve the
  full original obligation roster with explicit verification-only rows for
  previously accepted obligations; acceptance validates full-roster coverage
  rather than the partial successor view. Existing M17 evaluation, corrective
  add/dedupe/budget/oscillation controls remain the integrated correction path.
- **Atomic Builder TODOs (M19.6).** `applyTodoUpdate` validates the complete
  transaction (unknown/duplicate/conflicting explicit IDs/refs, malformed
  entries, duplicate matches) before changing items or revision. Stale and
  refused updates leave the snapshot intact. Results include stable IDs,
  numeric refs and revision; explicit validated empty arrays still clear, while
  omitted/malformed snapshots never clear. Child workers publish explicit empty
  checklists; omitted/malformed snapshots are ignored.
- **Duplicate dispatch suppression (M19.7).** Identical in-flight Director tool
  calls coalesce into one admission receipt with no second prompt/budget
  charge; different instructions for the same in-flight tool return a typed
  `duplicate_conflict`. Existing legal-action table and wake fence remain the
  authority.
- **Persistence noise (M19.8).** Unchanged legacy wait samples no longer append
  full durable authority state; first wait/real transitions still persist
  immediately and Supervisor unchanged waits remain idempotent.

## Regression evidence

Run with an isolated temporary HOME/USERPROFILE/PI_CODING_AGENT_DIR and
`PI_OFFLINE=1`; no live provider, credentials, real profile or user transcript
was used.

- `npm run typecheck` — exit 0.
- `acceptance-manifest.test.ts` — manifest codec/digest/roster/native restore.
- `director-nested-custody.integration.test.ts` — December 23 incident cases
  and started suites plus retained-controller late ten-row reproduction on
  both engines (one failed, one settled failure decision, verified release,
  legal deliberate retry, unchanged dirty/staged inputs).
- `director-nested-custody.sdk.test.ts`, `director-nested-review.*` — pass.
- `director-protocol.test.ts`, `director-failure.test.ts`,
  `director-child-controller.test.ts`, `director-supervisor.test.ts`,
  `director-run.test.ts`, `questionnaire-planner.test.ts` — pass.
- `orchestrator-lifecycle-recovery.test.ts`, `project-evaluation.test.ts`,
  `orchestrator-run.test.ts`, `orchestrator-tool-runtime.test.ts` — pass.
- `utils.todo.test.ts`, `todo-service.test.ts`, `orchestrator-report.test.ts`,
  `orchestrator-child-controller.test.ts` — pass.
- `director-tool-runtime.test.ts`, `director-loop.test.ts`,
  `director-recovery-admission.test.ts`, `director-wake-fence.test.ts` — pass.
- `workflow-mode.test.ts`, `policy-runtime.test.ts`, `parent-exclusion.test.ts`,
  `director-start.test.ts` — pass.
- Final root commands: `npm run typecheck` exit 0; `npm test` **223/223 pass**;
  `git diff --check` clean.
- Final policy in disposable HOME with empty settings: `check:policy`
  **104/104**, `check:read-policy` all pass.
- Final focused batches: review/recovery **75/75 pass**; director/run/TODO/
  orchestrator **300/300 pass**.

## Pre-existing / disclosed limits

- Full `director-nested-custody.integration.test.ts` run before changes already
  showed `F11` timing out at 60 s and `F10` expecting `complete` but receiving
  `incomplete`; those unrelated cases remain disclosed separately, while all
  incident M19 controls pass.
- No live-provider or real Terminal UI acceptance was run; all evidence is
  deterministic offline/fake-provider or SDK-double integration.
- `node scripts/check-package-closure.mjs --packages workflow` could not run
  because that script is absent in this checkout; `verify-packages.mjs
  --packages workflow` timed out at 180 s with cleanup confirmed and was not
  replayed. Both are disclosed as not qualified, not claimed as passes.
- AppPilot, live sessions, global settings, installed SDKs and publishing were
  untouched. Package closure checker discrepancy reported in the M19 incident
  appendix remains a separate AppPilot decision for P5; M19 does not waive it.
- Rollback: finish or explicitly block/drain a bound run before starting a
  fresh session on the previous engine. New manifest/question/output-limit
  fields are versioned/optional on history; an absent manifest or receipt is
  unverified, never inferred. Unknown custody or newer formats stay blocked.
