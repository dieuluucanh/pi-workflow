# M08 evidence — shared recovery and performance in nested execution

Current host-observed record, 2026-12-17. Brief:
`.pi/plans/2026-12-15-1742-m08-harness-runtime.md`. Architecture:
`DIRECTOR.md`. Harness source revision: `eb6ae66` (recorded at M07).

## What was implemented in this session

| Piece | Where | Behavior |
| --- | --- | --- |
| Nested recovery correlation | `index.ts` recovery identity | A child instance's execution observations carry its own `rootSessionId`-scoped session ref, branch id, row ref, run id and attempt id from trusted lineage/child context - never the root's. |
| Nested instance isolation | `index.ts` recovery runtime | Each real factory call owns its own correlator, recovery state and projection; a sibling never receives another child's execution proof or incident.
| Mission deduplication in children | `index.ts` context filter | An Orchestrator child keeps exactly the newest `workflow-orchestrator-context` entry, so an accumulated mission never stays in provider input.
| Per-instance timing | `orchestrator-perf.ts` + `index.ts` | The recorder is instance-scoped, default off, and records true `startedAt`/`endedAt`/`ms` for the durable snapshot seam with no session/row text.
| Nested acceptance coverage | `execution-recovery-nested.integration.test.ts` | Ten production-boundary tests: one scoped observation, sibling isolation, mission dedupe, four recovery modes, masked exit + end-only finalization, same-attempt repair history, per-instance timing.

Every nested instance in the new suite is a real `workflowExtension` factory
call with a real `workflow-child` lineage entry in its own branch; only the SDK
boundary is the fake host.

## Commands and results

Run from the repository root unless noted.

| Command | Result |
| --- | --- |
| `npm --prefix agent/extensions/workflow run typecheck` | exit 0 |
| `node --experimental-transform-types --test agent/extensions/workflow/director-nested-custody.integration.test.ts agent/extensions/workflow/orchestrator-accept-integration.test.ts agent/extensions/workflow/director-stall.test.ts agent/extensions/workflow/execution-recovery-nested.integration.test.ts` | 65 tests, 65 pass |
| `node --experimental-transform-types --test execution-recovery-nested.integration.test.ts` (package dir) | 10 tests, 10 pass |
| `node scripts/verify-packages.mjs --pack-only --packages workflow` | exit 0, 180 files packed |
| `git diff --check` | exit 0 (CRLF advisories only) |

## Acceptance mapping

- **One scoped observation.** Admission, result, end and settlement are
  correlated by call id; a result+end pair finalizes exactly once and an
  end-only call is flushed once at settlement. Output is stored as a digest and
  byte count only; secrets and raw failure text never appear.
- **Failure history without transferred proof.** A sibling factory call starts
  with no incident and no execution proof, and the owner's history is unchanged
  by the sibling's later work.
- **Recovery modes in nested sessions.** All four modes resolve at the child
  boundary; a child never re-arms the parent's human shell hint (the hint path
  is parent-only by design), while the recovery observation is mode-independent
  and restrictions are inherited, never widened.
- **No extra retry owner or polling.** The nested instance adds no poll loop:
  observations are driven by host events only.
- **Timing separation.** Snapshot serialize/append spans are recorded with real
  timings on the instance's own recorder; another instance's recorder receives
  nothing.

## Remaining gaps

- The 400/401-file scan boundary is measured by
  `scripts/profile-evidence.mjs` rather than re-asserted in this nested suite;
  concurrent edits, cancellation and stale receipts are covered by the
  evidence/receipt SDK cases ported in M07 (`SG-T29`, `SG-T32`).
- Warm-reuse packet identity, bounded stats and stall-watch behavior in the
  nested Builder are covered by the existing custody/controller suites
  (`director-nested-custody.integration.test.ts`,
  `orchestrator-child-controller.test.ts`) rather than duplicated here.
- No live provider or real terminal session was used.
